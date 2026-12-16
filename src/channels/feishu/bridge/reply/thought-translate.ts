/**
 * Translate streamed chain-of-thought into Chinese before it is written to Feishu `message_cot`.
 *
 * Only reasoning text goes through here. The answer card and every tool row stay in the language the
 * model produced. The translator sits on the reasoning path of `FeishuLiveCot` and nowhere else.
 *
 * What the real API does, measured against `POST /open-apis/translation/v1/text/translate`, and what
 * each rule below is for:
 *
 *  - **Placeholders must look like `{0}`.** `⟦0⟧` was dropped 12 times out of 16 (`我应该在0左右检查1`);
 *    `{0}` survived 16 of 16. A glossary entry mapping a placeholder to itself changes nothing.
 *  - **Markdown structure is not preserved.** `**Title**` loses its asterisks, `- item` becomes
 *    `-第一项`, `1. Open` becomes `1.打开`. Line prefixes and whole-line bold are therefore taken off
 *    locally, only the words are sent, and the structure is put back from what was sent. The API does
 *    keep one output line per input line, which is what makes that possible.
 *  - **Relative paths, identifiers and Chinese runs get translated.** `scripts/x.mjs` came back as
 *    `脚本/x.mjs`, `budget.run()` as `budget.run（）`, and a sentence that mixes Chinese and English
 *    came back untouched. All three are masked.
 *  - **Fragments translate badly.** `Actually, the gate` → `实际上，大门`. A pause ships text only up to
 *    a sentence or clause boundary; a bare fragment waits up to `MAX_HOLD_MS` before it is sent.
 *  - **The glossary matches substrings and the service caches by text.** A term is sent only when every
 *    occurrence of it is a whole word, so `card` never rewrites `discard`.
 *
 * Speed: segments are translated concurrently and committed in order, so a reader sees Chinese in
 * the order the model thought it. Each segment has a deadline, and `settle` bounds how long the end of a
 * turn waits; anything late is shown in the original language.
 *
 * Safety is fail-open. The tenant shares 20 QPS across every app (`translation:text`, 1,000
 * characters per call). A local budget stays under that ceiling. Rate limits, missing scope, timeouts
 * and a translation that is not actually Chinese all publish the original span instead, and a circuit
 * breaker stops calling until the platform is likely to accept one again. A thought is never dropped
 * and a turn never waits on a dead translator.
 *
 * @module src/channels/feishu/bridge/reply/thought-translate
 */

/** The API refuses more than 1,000 characters. Raw segments stay under this before masking. */
const MAX_SEGMENT_CHARS = 900;
const API_TEXT_LIMIT = 1_000;
/** Prefer a sentence boundary once a chunk is about this long, so one call carries real context. */
const SOFT_SEGMENT_CHARS = 420;
/** Don't spend a call on a fragment shorter than this while more text is still arriving. */
const MIN_SEGMENT_CHARS = 48;
/** On a pause, a clause shorter than this is not worth sending alone. */
const MIN_IDLE_CLAUSE_CHARS = 24;
/** A pause in the token stream is itself a boundary: show complete sentences rather than sit on them. */
const DEFAULT_IDLE_MS = 600;
/** The longest a fragment without any boundary waits before it is sent as it is. */
const MAX_HOLD_MS = 2_500;
/** Tenant ceiling is 20 QPS shared by every app. Leave headroom. */
const MAX_CALLS_PER_SECOND = 8;
const MAX_IN_FLIGHT = 4;
const ACQUIRE_WAIT_MS = 1_200;
/** From the moment a segment is cut to the moment it is shown, translated or not. */
const SEGMENT_DEADLINE_MS = 4_000;
/** How long the end of a turn waits for translations still in flight. */
const FINISH_GRACE_MS = 3_000;
const RATE_COOLDOWN_MS = 8_000;
const ERROR_COOLDOWN_MS = 20_000;
const SCOPE_COOLDOWN_MS = 15 * 60_000;
const FAILURES_BEFORE_COOLDOWN = 3;
/** More placeholders than this and the sentence is mostly code: show it as it is. */
const MAX_TOKENS = 60;
const CACHE_LIMIT = 400;
const GLOSSARY_LIMIT = 128;

/**
 * Developer terms the API gets wrong in reasoning text (`sanitizer` → 消毒剂, `race condition` → 比赛条件,
 * `hot path` → 热门赛道, `throttle` → 限制). Each base form also matches its capitalised and plural form.
 * Only terms with one sensible translation belong here: the glossary is applied as a substring rule.
 */
const TERMS: Array<[string, string]> = [
  ['Feishu', '飞书'],
  ['feishu', '飞书'],
  ['Lark', '飞书'],
  ['chain of thought', '思维链'],
  ['chain-of-thought', '思维链'],
  ['circuit breaker', '熔断器'],
  ['hot path', '热路径'],
  ['race condition', '竞态条件'],
  ['edge case', '边界情况'],
  ['sanitizer', '清洗函数'],
  ['debounce', '防抖'],
  ['throttle', '节流'],
  ['rate limit', '限流'],
  ['rate limited', '被限流'],
  ['tool call', '工具调用'],
  ['system prompt', '系统提示词'],
  ['context window', '上下文窗口'],
  ['card', '卡片'],
  // A bare `turn` is a verb as often as a noun (`turn off`), so only the phrases that are always the
  // conversational turn are pinned. Without them the API writes 弯道 and 圈.
  ['this turn', '这一回合'],
  ['each turn', '每个回合'],
  ['next turn', '下一回合'],
  ['previous turn', '上一回合'],
  ['live turn', '进行中的回合'],
  ['two turns', '两个回合'],
];

const GLOSSARY = (() => {
  const seen = new Map<string, string>();
  for (const [from, to] of TERMS) {
    const variants = [from];
    if (/^[a-z]/.test(from)) variants.push(from[0].toUpperCase() + from.slice(1));
    if (/^[a-z][a-z -]*[a-z]$/.test(from) && !from.endsWith('ed')) {
      for (const base of [...variants]) variants.push(`${base}s`);
    }
    for (const variant of variants) if (!seen.has(variant)) seen.set(variant, to);
  }
  // Longest first, so `rate limited` is considered before `rate limit`.
  return [...seen.entries()].sort((a, b) => b[0].length - a[0].length).map(([from, to]) => ({ from, to }));
})();

const FILE_EXT = '(?:tsx|ts|jsx|js|mjs|cjs|json|md|py|go|rs|java|kt|swift|rb|php|c|h|cpp|hpp|cs|yml|yaml|toml|ini|env|lock|css|scss|html|vue|svelte|sh|zsh|sql|txt|log|xml|csv)';

/** Applied in order. A later pattern never sees text an earlier one already replaced. */
const MASK_PATTERNS: RegExp[] = [
  // First: a literal `{3}` in the source would be mistaken for a placeholder on the way back, and run
  // later it would re-mask the placeholders the patterns before it produced.
  /[{｛]\s*\d+\s*[}｝]/g,
  /```[\s\S]*?```/g,
  /```[\s\S]*$/g,
  /`[^`\n]{1,180}`/g,
  /https?:\/\/[^\s<>)）\]}]+/g,
  /\b[A-Za-z]:\\(?:[^\s\\]+\\)*[^\s\\]+/g,
  /(?<![\w.])(?:(?:~|\.{1,2})(?:\/[\w.@~+-]+)+|(?:\/[\w.@~+-]+){2,})\/?/g,
  new RegExp(`\\b(?:[\\w.@~+-]+\\/)*[\\w.-]*\\w\\.${FILE_EXT}\\b`, 'g'),
  /\b[\w.@~+-]+(?:\/[\w.@~+-]+){2,}\/?/g,
  /\b[A-Za-z_$][\w$]+(?:\.[A-Za-z_$][\w$]+)+(?:\(\))?/g,
  /\b[A-Za-z_$][\w$]*\(\)/g,
  /\b[a-z]+(?:[A-Z][a-z0-9]*)+\b/g,
  /\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/g,
  /\b[A-Za-z][A-Za-z0-9]*_\w+\b/g,
  /(?<![\w-])--[a-z][\w-]*/g,
  /\$[A-Z_][A-Z0-9_]*\b/g,
  /\*\*/g,
];

/** Chinese text inside an English span. Sent as-is it makes the API return the whole span untouched. */
const CJK_RUN = /[　-〿㐀-䶿一-鿿＀-￯]+/g;

/** Indent, list marker, heading, quote, task box: everything before a line's first word. */
const LINE_PREFIX = /^[ \t]*(?:(?:>[ \t]?)|(?:[-*+•][ \t]+(?:\[[ xX]\][ \t]+)?)|(?:\d{1,3}[.)、][ \t]+)|(?:#{1,6}[ \t]+))*/;

const PLACEHOLDER = /[{｛]\s*(\d+)\s*[}｝]/g;

export interface ThoughtTranslateRequest {
  sourceLanguage: string;
  targetLanguage: 'zh';
  text: string;
  glossary?: Array<{ from: string; to: string }>;
}

type FailureKind = 'scope' | 'rate' | 'invalid' | 'retry' | 'timeout' | 'busy' | 'other';
/** Why a span was shown in its original language. `skip` is not a failure: nothing needed translating. */
type Via = 'translated' | 'cached' | 'skip' | 'paused' | 'mask' | 'quality' | 'deadline' | 'expired' | FailureKind;

interface Outcome {
  text: string;
  via: Via;
  ms?: number;
}

class TranslateBusy extends Error {
  passthrough = true;
  constructor(message = 'translate budget unavailable') {
    super(message);
    this.name = 'TranslateBusy';
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function count(text: string, pattern: RegExp) {
  return text.match(pattern)?.length ?? 0;
}

function latinWords(text: string) {
  return count(text, /[A-Za-z]{2,}/g);
}

/**
 * The source language to send, or `null` when the span should be shown as-is.
 *
 * The API requires an explicit source language. Model thoughts are English often enough that Latin
 * text defaults to `en`. A span that is mostly Chinese is shown as-is unless it carries a real English
 * clause; the Chinese part of such a span is masked before it is sent.
 */
export function shouldTranslateThought(text: string): string | null {
  const sample = String(text ?? '');
  const cjk = count(sample, /[一-鿿]/g);
  const kana = count(sample, /[぀-ヿ]/g);
  const hangul = count(sample, /[가-힯]/g);
  const cyrillic = count(sample, /[Ѐ-ӿ]/g);
  const latin = count(sample, /[A-Za-z]/g);
  const letters = cjk + kana + hangul + cyrillic + latin;
  if (letters < 1) return null;
  if (kana >= 4 || (kana >= 2 && kana >= latin && kana >= cjk / 4)) return 'ja';
  if (hangul >= 4 || hangul / letters >= 0.3) return 'ko';
  if (cyrillic >= 4 || cyrillic / letters >= 0.3) return 'ru';
  if (latin < 1) return null;
  // Chinese with a few names in it (`先看一下 cot.ts 里的 flush 逻辑`) is already Chinese.
  const words = latinWords(sample.replace(CJK_RUN, ' '));
  if (cjk >= 4 && words < 4) return null;
  if (cjk / letters < 0.45) return 'en';
  // Mostly Chinese. Worth a call only for a real English clause, not a name or two.
  return words >= 4 && latin >= 20 ? 'en' : null;
}

function boundaryIsSafe(text: string, index: number) {
  if (text[index] !== '.') return true;
  const prev = text[index - 1] ?? '';
  const next = text[index + 1] ?? '';
  if (/\d/.test(prev) && /\d/.test(next)) return false;
  if (/[A-Za-z0-9]/.test(prev) && /^[A-Za-z0-9]{1,6}(?:\s|$)/.test(text.slice(index + 1))) return false;
  if (/(?:^|\s)[A-Za-z]$/.test(text.slice(0, index))) return false;
  if (/(?:^|\s)(?:e\.g|i\.e|etc|vs|Mr|Dr|cf)$/i.test(text.slice(0, index))) return false;
  return true;
}

/** Closed fenced blocks as `[start, end)`, and where an unclosed one starts (`-1` if none). */
function fences(text: string) {
  const ranges: Array<[number, number]> = [];
  let open = -1;
  const re = /```/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (open < 0) open = match.index;
    else {
      ranges.push([open, match.index + 3]);
      open = -1;
    }
  }
  return { ranges, open };
}

function insideFence(ranges: Array<[number, number]>, at: number) {
  return ranges.find(([start, end]) => at > start && at < end);
}

function lastCut(text: string, pattern: RegExp, guardDots: boolean, ranges: Array<[number, number]>) {
  const re = new RegExp(pattern.source, 'g');
  let cut = -1;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (guardDots && !boundaryIsSafe(text, match.index)) continue;
    const at = match.index + match[0].length;
    if (at > 0 && !insideFence(ranges, at)) cut = at;
  }
  return cut;
}

/** A hard cut that lands neither inside a surrogate pair, a word, nor a fenced block. */
function hardCut(text: string, max: number, ranges: Array<[number, number]>) {
  if (text.length <= max) return text.length;
  let cut = max;
  const prev = text.charCodeAt(cut - 1);
  const next = text.charCodeAt(cut);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1;
  const space = text.lastIndexOf(' ', cut);
  if (space > cut - 40 && space > 0) cut = space + 1;
  const fence = insideFence(ranges, cut);
  if (fence) cut = fence[0] > 0 ? fence[0] : fence[1];
  return Math.max(1, cut);
}

type SegmentMode = 'ready' | 'idle' | 'force';

/**
 * The next span worth a translation call.
 *
 * - `ready`: text is still arriving. Cut at a sentence, paragraph, or (for a long run) a clause.
 * - `idle`: the stream paused. Ship complete sentences and long clauses, keep a bare fragment back.
 * - `force`: the thought ended or a fragment waited long enough. Ship everything, still under the
 *   API ceiling.
 *
 * Never cuts inside a fenced code block while it can still close.
 */
export function takeThoughtSegment(
  text: string,
  mode: SegmentMode | boolean = 'ready',
): { segment: string; rest: string } | null {
  const how: SegmentMode = mode === true ? 'force' : mode === false ? 'ready' : mode;
  const raw = String(text ?? '');
  if (!raw.trim()) return null;
  const { ranges, open } = fences(raw);
  const limit = open >= 0 && how !== 'force' ? open : raw.length;
  const usable = raw.slice(0, limit);
  const cut = (at: number) => {
    const segment = raw.slice(0, at);
    return segment.trim() ? { segment, rest: raw.slice(at) } : null;
  };
  if (!usable.trim()) return null;

  // A code block on its own goes out as one span: there is nothing to translate inside it.
  const leading = /^\s*/.exec(usable)?.[0].length ?? 0;
  const first = ranges.find(([start]) => start === leading);
  if (first && first[1] <= usable.length) return cut(first[1]);

  const window = usable.slice(0, MAX_SEGMENT_CHARS);
  const minimum = how === 'ready' ? MIN_SEGMENT_CHARS : 1;
  // While text is arriving, a period at the very end may be `3.` of `3.14` or the `e.` of `e.g.`.
  const sentencePattern = how === 'ready' ? /[.!?。！？]["”’')\]]*\s+/g : /[.!?。！？]["”’')\]]*(?:\s+|$)/g;
  const sentence = lastCut(window, sentencePattern, true, ranges);
  if (sentence >= minimum) return cut(sentence);
  const paragraph = lastCut(window, /\n[ \t]*\n\s*/g, false, ranges);
  if (paragraph >= minimum) return cut(paragraph);

  if (how === 'ready') {
    if (window.length < SOFT_SEGMENT_CHARS && usable.length < MAX_SEGMENT_CHARS) return null;
    const clause = lastCut(window, /[,;:，；、](?:\s+|$)/g, false, ranges);
    return cut(clause >= MIN_SEGMENT_CHARS ? clause : hardCut(window, Math.min(window.length, SOFT_SEGMENT_CHARS), ranges));
  }

  // Text before a code block that has not closed yet is a complete unit.
  if (open >= 0 && how === 'idle' && usable.length <= MAX_SEGMENT_CHARS) return cut(usable.length);
  const clause = lastCut(window, /[,;:，；、](?:\s+|$)/g, false, ranges);
  if (how === 'idle') return clause >= MIN_IDLE_CLAUSE_CHARS ? cut(clause) : null;
  if (usable.length <= MAX_SEGMENT_CHARS) return cut(usable.length);
  return cut(clause >= MIN_SEGMENT_CHARS ? clause : hardCut(window, window.length, ranges));
}

/** Replace code, paths, identifiers and markup with `{n}`, and (for English) Chinese runs too. */
export function maskThoughtSpans(text: string, { cjk = false }: { cjk?: boolean } = {}): { masked: string; tokens: string[] } {
  const tokens: string[] = [];
  const put = (match: string) => {
    tokens.push(match);
    return `{${tokens.length - 1}}`;
  };
  let masked = String(text ?? '');
  for (const pattern of MASK_PATTERNS) masked = masked.replace(new RegExp(pattern.source, pattern.flags), put);
  if (cjk) masked = masked.replace(new RegExp(CJK_RUN.source, 'g'), put);
  return { masked, tokens };
}

/** Put the masked spans back, or `null` when the translation lost or invented one. */
export function restoreThoughtSpans(text: string, tokens: string[]): string | null {
  const seen = new Set<number>();
  let invalid = false;
  const out = String(text ?? '').replace(new RegExp(PLACEHOLDER.source, 'g'), (match, digits) => {
    const index = Number(digits);
    if (!(index < tokens.length)) {
      invalid = true;
      return match;
    }
    seen.add(index);
    return tokens[index];
  });
  if (invalid || seen.size !== tokens.length) return null;
  return out;
}

function boundedEverywhere(text: string, term: string) {
  let at = text.indexOf(term);
  if (at < 0) return false;
  while (at >= 0) {
    const before = text[at - 1] ?? '';
    const after = text[at + term.length] ?? '';
    if (/[A-Za-z0-9_]/.test(before) || /[A-Za-z0-9_]/.test(after)) return false;
    at = text.indexOf(term, at + 1);
  }
  return true;
}

function glossaryFor(text: string) {
  const terms: Array<{ from: string; to: string }> = [];
  for (const term of GLOSSARY) {
    if (terms.length >= GLOSSARY_LIMIT) break;
    if (boundedEverywhere(text, term.from)) terms.push(term);
  }
  return terms;
}

interface PreparedLine {
  /** The line exactly as masked, used when it is not sent. */
  masked: string;
  prefix: string;
  suffix: string;
  sent: boolean;
}

export interface PreparedThought {
  request: ThoughtTranslateRequest;
  lines: PreparedLine[];
  tokens: string[];
  lead: string;
  trail: string;
}

/**
 * What to send for one segment, or `null` when nothing in it needs translating.
 *
 * Only the words of each line are sent, one line per line. List markers, headings, quotes, indentation,
 * whole-line bold and lines without English stay here and are put back by `assembleThoughtTranslation`.
 */
export function prepareThoughtRequest(segment: string): PreparedThought | null {
  const source = String(segment ?? '');
  const lead = /^\s*/.exec(source)?.[0] ?? '';
  const core = source.slice(lead.length).replace(/\s+$/, '');
  const trail = source.slice(lead.length + core.length);
  if (!core) return null;
  const sourceLanguage = shouldTranslateThought(core);
  if (!sourceLanguage) return null;
  const { masked, tokens } = maskThoughtSpans(core, { cjk: sourceLanguage === 'en' });
  if (tokens.length > MAX_TOKENS) return null;
  const bold = new Set(tokens.flatMap((token, index) => (token === '**' ? [`{${index}}`] : [])));

  const lines: PreparedLine[] = masked.split('\n').map((line) => {
    let prefix = LINE_PREFIX.exec(line)?.[0] ?? '';
    let body = line.slice(prefix.length);
    let suffix = /\s*$/.exec(body)?.[0] ?? '';
    body = body.slice(0, body.length - suffix.length);
    // Bold around the whole line is structure, not something the API has to keep in place.
    for (;;) {
      const head = /^\{\d+\}\s*/.exec(body);
      if (!head || !bold.has(head[0].trim())) break;
      prefix += head[0];
      body = body.slice(head[0].length);
    }
    for (;;) {
      const tail = /\s*\{\d+\}$/.exec(body);
      if (!tail || !bold.has(tail[0].trim())) break;
      suffix = tail[0] + suffix;
      body = body.slice(0, body.length - tail[0].length);
    }
    const words = body.replace(new RegExp(PLACEHOLDER.source, 'g'), ' ');
    const sent = /[A-Za-z぀-ヿ가-힯Ѐ-ӿ]{2,}/.test(words) && shouldTranslateThought(words) != null;
    return sent ? { masked: body, prefix, suffix, sent } : { masked: line, prefix: '', suffix: '', sent };
  });
  const bodies = lines.filter((line) => line.sent).map((line) => line.masked);
  if (bodies.length === 0) return null;
  const text = bodies.join('\n');
  if (text.length > API_TEXT_LIMIT) return null;
  return {
    request: { sourceLanguage, targetLanguage: 'zh', text, glossary: glossaryFor(text) },
    lines,
    tokens,
    lead,
    trail,
  };
}

/**
 * A usable Chinese thought, not an English echo or a placeholder the API ate.
 * Length is a backstop: machine translation into Chinese stays in a wide but finite band.
 */
export function acceptThoughtTranslation(source: string, translated: string): boolean {
  const strip = (text: string) => String(text ?? '').replace(new RegExp(PLACEHOLDER.source, 'g'), ' ').trim();
  const from = strip(source);
  const text = strip(translated);
  if (!text) return false;
  const latinIn = count(from, /[A-Za-z]/g);
  const latinOut = count(text, /[A-Za-z]/g);
  const cjk = count(text, /[一-鿿]/g);
  if (latinIn >= 12 && cjk < 2) return false;
  // Half translated: most of the English came back as it went in.
  if (latinIn >= 20 && latinOut >= latinIn * 0.6) return false;
  if (from.length > 40) {
    const ratio = text.length / from.length;
    if (ratio < 0.12 || ratio > 6) return false;
  }
  return true;
}

function assemble(prepared: PreparedThought, translated: string): { text: string } | { reason: 'mask' | 'quality' } {
  const out = String(translated ?? '').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '').split('\n');
  const sent = prepared.lines.filter((line) => line.sent);
  if (out.length !== sent.length) return { reason: 'mask' };
  let next = 0;
  const lines = prepared.lines.map((line) => {
    if (!line.sent) return line.masked;
    const body = out[next++].trim();
    return `${line.prefix}${body}${line.suffix}`;
  });
  const restored = restoreThoughtSpans(lines.join('\n'), prepared.tokens);
  if (restored == null) return { reason: 'mask' };
  if (!acceptThoughtTranslation(prepared.request.text, out.join('\n'))) return { reason: 'quality' };
  // English separates sentences with a space; after `。` it reads as a stray gap.
  const trail = /[。！？；：，、）」』”]$/.test(restored) && /^[ \t]+$/.test(prepared.trail) ? '' : prepared.trail;
  return { text: `${prepared.lead}${restored}${trail}` };
}

/** Rebuild the segment from the API's lines, or `null` when they cannot be mapped back. */
export function assembleThoughtTranslation(prepared: PreparedThought, translated: string): string | null {
  const result = assemble(prepared, translated);
  return 'text' in result ? result.text : null;
}

function failureKind(error: any): FailureKind {
  if (error instanceof TranslateBusy || error?.passthrough === true) return 'busy';
  const code = Number(error?.code);
  const status = Number(error?.status);
  const message = String(error?.message ?? error?.name ?? '');
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timeout|aborted/i.test(message)) return 'timeout';
  if (
    code === 99991672 ||
    code === 99991663 ||
    error?.isScopeMissing === true ||
    /permission|scope|forbidden|access denied|尚未开通|免费版|free edition|quota exceeded|付费/i.test(message)
  ) {
    return 'scope';
  }
  if (code === 99991400 || code === 99991402 || status === 429 || error?.isRateLimited === true || /frequency limit|rate limit/i.test(message)) {
    return 'rate';
  }
  if (code === 1140101) return 'invalid';
  if (code === 1140102 || (status >= 500 && status <= 599)) return 'retry';
  return 'other';
}

/**
 * Process-wide budget. The 20 QPS ceiling is per tenant, not per chat, so live turns share it.
 */
class ThoughtTranslateBudget {
  starts: number[] = [];
  inFlight = 0;
  circuitUntil = 0;
  circuitKind: FailureKind | '' = '';
  consecutive = 0;
  warnedKind: FailureKind | '' = '';

  reset() {
    this.starts = [];
    this.inFlight = 0;
    this.circuitUntil = 0;
    this.circuitKind = '';
    this.consecutive = 0;
    this.warnedKind = '';
  }

  blocked() {
    return this.circuitUntil > Date.now();
  }

  private open(kind: FailureKind, ms: number, log?: { warn?: Function }) {
    this.circuitKind = kind;
    this.circuitUntil = Date.now() + ms;
    if (this.warnedKind === kind) return;
    this.warnedKind = kind;
    log?.warn?.('thought translation paused; showing the original reasoning until the cooldown ends', {
      reason: kind,
      cooldownMs: ms,
      scope: kind === 'scope' ? 'translation:text' : undefined,
    });
  }

  note(error: any, log?: { warn?: Function }) {
    const kind = failureKind(error);
    if (kind === 'busy') return;
    this.consecutive += 1;
    if (kind === 'scope') {
      this.open('scope', SCOPE_COOLDOWN_MS, log);
      return;
    }
    if (kind === 'rate') {
      this.open('rate', RATE_COOLDOWN_MS, log);
      return;
    }
    if (this.consecutive >= FAILURES_BEFORE_COOLDOWN) {
      this.open(kind === 'invalid' ? 'invalid' : 'other', ERROR_COOLDOWN_MS, log);
    }
  }

  private async acquire() {
    if (this.blocked()) throw new TranslateBusy(this.circuitKind || 'circuit');
    const started = Date.now();
    for (;;) {
      const now = Date.now();
      this.starts = this.starts.filter((at) => now - at < 1_000);
      if (this.inFlight < MAX_IN_FLIGHT && this.starts.length < MAX_CALLS_PER_SECOND) {
        this.inFlight += 1;
        this.starts.push(now);
        return;
      }
      if (now - started >= ACQUIRE_WAIT_MS || this.blocked()) throw new TranslateBusy('budget');
      await delay(40);
    }
  }

  async run<T>(task: () => Promise<T>, log?: { warn?: Function }): Promise<T> {
    await this.acquire();
    try {
      const value = await task();
      this.consecutive = 0;
      if (!this.blocked()) this.warnedKind = '';
      return value;
    } catch (error) {
      this.note(error, log);
      throw error;
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }
}

const budget = new ThoughtTranslateBudget();

/** Masked request text → masked translation. Reasoning repeats itself more than one would think. */
const cache = new Map<string, string>();

function cacheKey(request: ThoughtTranslateRequest) {
  return `${request.sourceLanguage}\u0000${request.text}`;
}

function remember(key: string, value: string) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
}

/** Since the process started, for `/doctor`. */
const totals = { segments: 0, translated: 0, cached: 0, skipped: 0, fallback: 0, reasons: {} as Record<string, number> };

/** Test isolation: the budget, cache and totals are process-wide on purpose, so a suite has to put them back. */
export function resetThoughtTranslationBudgetForTests() {
  budget.reset();
  cache.clear();
  totals.segments = 0;
  totals.translated = 0;
  totals.cached = 0;
  totals.skipped = 0;
  totals.fallback = 0;
  totals.reasons = {};
}

/** What `/doctor` shows: whether calls are paused and why, and how this process has fared. */
export function thoughtTranslationStatus() {
  const paused = budget.blocked();
  return {
    paused,
    reason: paused ? budget.circuitKind : '',
    resumeInMs: paused ? Math.max(0, budget.circuitUntil - Date.now()) : 0,
    segments: totals.segments,
    translated: totals.translated + totals.cached,
    fallback: totals.fallback,
    reasons: { ...totals.reasons },
  };
}

async function callTranslate(
  translate: (request: ThoughtTranslateRequest) => Promise<string>,
  request: ThoughtTranslateRequest,
) {
  try {
    return await translate(request);
  } catch (error) {
    if (failureKind(error) !== 'retry') throw error;
    await delay(200);
    return translate(request);
  }
}

/**
 * The translator for a single CoT message.
 *
 * Segments are translated concurrently and committed one after another, so the Chinese a reader sees
 * cannot swap places with itself. Events that happen while a thought is closing (the tool row that
 * ended it) wait on an anchor inside that CoT and are released after the thought's
 * `REASONING_MESSAGE_END`.
 */
export class ThoughtTranslator {
  cot: any;
  translate: (request: ThoughtTranslateRequest) => Promise<string>;
  log: { info?: Function; warn?: Function; debug?: Function } | undefined;
  idleMs: number;
  maxHoldMs: number;
  segmentDeadlineMs: number;
  queue: Promise<void> = Promise.resolve();
  /** Segments cut but not yet committed. While any exist, nothing may skip ahead of them. */
  outstanding = 0;
  cancelled = false;
  expired = false;
  expiry: Promise<void>;
  private release!: () => void;
  stats = { segments: 0, translated: 0, cached: 0, skipped: 0, reasons: {} as Record<string, number>, ms: [] as number[] };

  constructor({
    cot,
    translate,
    log,
    idleMs = DEFAULT_IDLE_MS,
    maxHoldMs = MAX_HOLD_MS,
    segmentDeadlineMs = SEGMENT_DEADLINE_MS,
  }: {
    cot: any;
    translate: (request: ThoughtTranslateRequest) => Promise<string>;
    log?: { info?: Function; warn?: Function; debug?: Function };
    idleMs?: number;
    maxHoldMs?: number;
    segmentDeadlineMs?: number;
  }) {
    this.cot = cot;
    this.translate = translate;
    this.log = log;
    this.idleMs = idleMs;
    this.maxHoldMs = Math.max(idleMs, maxHoldMs);
    this.segmentDeadlineMs = segmentDeadlineMs;
    this.expiry = new Promise((resolve) => {
      this.release = resolve;
    });
  }

  /**
   * Wait for every committed segment, at most `graceMs`. Whatever is still in flight after that is
   * shown in the original language, so the end of a turn is never held hostage by the translator.
   */
  async settle(graceMs = FINISH_GRACE_MS) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), graceMs);
    });
    const winner = await Promise.race([this.queue.then(() => 'done' as const), timeout]);
    if (timer) clearTimeout(timer);
    if (winner === 'late') {
      this.expire();
      await this.queue;
    }
  }

  /** One line per turn: how much was translated, and why the rest was not. */
  report() {
    const { segments, translated, cached, skipped, reasons, ms } = this.stats;
    if (segments === 0) return;
    const sorted = [...ms].sort((a, b) => a - b);
    this.log?.info?.('thought translation', {
      segments,
      translated: translated + cached,
      cached,
      skipped,
      fallback: Object.keys(reasons).length > 0 ? reasons : undefined,
      p50Ms: sorted.length ? sorted[sorted.length >> 1] : undefined,
      maxMs: sorted.length ? sorted[sorted.length - 1] : undefined,
    });
  }

  cancel() {
    this.cancelled = true;
    this.expire();
  }

  private expire() {
    this.expired = true;
    this.release();
  }

  push(thought: any, text: string) {
    if (!text || this.cancelled || thought?.sealed || thought?.dropped) return;
    if (this.canPassthrough(thought, text)) {
      this.commit(thought, text);
      return;
    }
    if (!String(thought.pending ?? '').trim()) thought.pendingSince = Date.now();
    thought.pending = `${thought.pending ?? ''}${text}`;
    this.drain(thought, 'ready');
    this.arm(thought);
  }

  seal(thought: any, terminal = false) {
    if (!thought || thought.sealed) return;
    if (thought.idle) {
      clearTimeout(thought.idle);
      thought.idle = undefined;
    }
    if (!this.cancelled && !this.cot.discarded) this.drain(thought, 'force');
    thought.sealed = true;
    const anchor = { kind: 'anchor', thought, terminal: terminal === true };
    thought.anchor = anchor;
    this.cot.heldEvents.push(anchor);
    this.cot.gateDepth += 1;
    this.queue = this.queue.then(() => {
      this.cot.gateDepth = Math.max(0, this.cot.gateDepth - 1);
      if (this.cot.gateDepth === 0 && !this.cot.discarded && !this.cancelled) this.cot.releaseHeldEvents();
    });
  }

  private canPassthrough(thought: any, text: string) {
    if (this.outstanding > 0) return false;
    if (String(thought.pending ?? '')) return false;
    if (thought.anchor || thought.sealed) return false;
    if ((this.cot.gateDepth ?? 0) > 0) return false;
    return shouldTranslateThought(text) == null;
  }

  private drain(thought: any, mode: SegmentMode) {
    for (let guard = 0; guard < 64; guard += 1) {
      const taken = takeThoughtSegment(String(thought.pending ?? ''), mode);
      if (!taken) break;
      thought.pending = taken.rest;
      thought.pendingSince = Date.now();
      this.schedule(thought, taken.segment);
    }
    if (!String(thought.pending ?? '').trim() && mode === 'force') thought.pending = '';
  }

  private arm(thought: any) {
    if (thought.idle) clearTimeout(thought.idle);
    thought.idle = undefined;
    if (!String(thought.pending ?? '').trim()) return;
    const held = Date.now() - (thought.pendingSince || Date.now());
    const wait = Math.max(0, Math.min(this.idleMs, this.maxHoldMs - held));
    const timer = setTimeout(() => {
      thought.idle = undefined;
      if (thought.sealed || thought.dropped || this.cancelled || this.cot.discarded) return;
      if (!String(thought.pending ?? '').trim()) return;
      const overdue = Date.now() - (thought.pendingSince || 0) >= this.maxHoldMs;
      this.drain(thought, 'idle');
      // After a pause this long the last word is complete; holding it back would only translate it
      // later on its own, without the sentence around it.
      if (overdue) this.drain(thought, 'force');
      this.arm(thought);
    }, wait);
    timer.unref?.();
    thought.idle = timer;
  }

  private schedule(thought: any, segment: string) {
    this.stats.segments += 1;
    totals.segments += 1;
    this.outstanding += 1;
    const result = this.translateSegment(segment);
    this.queue = this.queue
      .then(async () => {
        const outcome = await result;
        this.record(outcome);
        this.commit(thought, outcome.text);
      })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.outstanding = Math.max(0, this.outstanding - 1);
      });
  }

  private record(outcome: Outcome) {
    if (outcome.via === 'translated') {
      this.stats.translated += 1;
      totals.translated += 1;
      if (outcome.ms != null) this.stats.ms.push(outcome.ms);
      return;
    }
    if (outcome.via === 'cached') {
      this.stats.cached += 1;
      totals.cached += 1;
      return;
    }
    if (outcome.via === 'skip') {
      this.stats.skipped += 1;
      totals.skipped += 1;
      return;
    }
    this.stats.reasons[outcome.via] = (this.stats.reasons[outcome.via] ?? 0) + 1;
    totals.fallback += 1;
    totals.reasons[outcome.via] = (totals.reasons[outcome.via] ?? 0) + 1;
  }

  /** Starts at once; resolves to the text to show. Never rejects. */
  private async translateSegment(segment: string): Promise<Outcome> {
    const prepared = prepareThoughtRequest(segment);
    if (!prepared) return { text: segment, via: 'skip' };
    if (this.expired) return { text: segment, via: 'expired' };
    if (budget.blocked()) return { text: segment, via: 'paused' };
    const key = cacheKey(prepared.request);
    const hit = cache.get(key);
    if (hit != null) {
      const text = assembleThoughtTranslation(prepared, hit);
      if (text != null) return { text, via: 'cached' };
    }

    const started = Date.now();
    const work: Promise<Outcome> = budget
      .run(() => callTranslate(this.translate, prepared.request), this.log)
      .then((translated) => {
        const result = assemble(prepared, translated);
        if ('reason' in result) {
          this.log?.debug?.('thought translation rejected; showing the original span', { reason: result.reason });
          return { text: segment, via: result.reason } as Outcome;
        }
        remember(key, translated);
        return { text: result.text, via: 'translated', ms: Date.now() - started } as Outcome;
      })
      .catch((error) => ({ text: segment, via: failureKind(error) }) as Outcome);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<Outcome>((resolve) => {
      timer = setTimeout(() => resolve({ text: segment, via: 'deadline' }), this.segmentDeadlineMs);
    });
    const expired = this.expiry.then(() => ({ text: segment, via: 'expired' }) as Outcome);
    try {
      return await Promise.race([work, deadline, expired]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private commit(thought: any, text: string) {
    if (!text || this.cancelled || this.cot.discarded || thought.dropped) return;
    thought.display = `${thought.display ?? ''}${text}`;
    const gated = (this.cot.gateDepth ?? 0) > 0;
    if (gated) this.cot.routeToHeld = thought.anchor ?? 'end';
    try {
      this.cot.flushThoughtDisplay(thought, false);
    } finally {
      this.cot.routeToHeld = undefined;
    }
    if (!gated && !this.cot.finishing && !this.cot.finished && !this.cot.discarded) {
      this.cot.scheduleFlush(0);
    }
  }
}
