/**
 * Model markdown -> the dialect Feishu CardKit's markdown element actually renders.
 *
 * Ported from `packages/channels/src/feishu/codec/markdown.ts` in agent-runtime-be
 * (`sanitizeFeishuCardMarkdown` and its helpers). The card component accepts almost all
 * of CommonMark, but a handful of differences are hard failures or visible corruption,
 * and those are exactly what this module repairs:
 *
 *  - `![alt](src)` only accepts a Feishu `img_key`. An external URL makes CardKit reject the
 *    whole update (`200570 invalid image keys`), so such images degrade to links.
 *  - A code fence indented by leading spaces can fail to render.
 *  - A GFM table without its separator row renders as literal pipes.
 *  - CardKit allows at most 4 tables per markdown element and 5 per card; exceeding it
 *    rejects the entire card (`230099` / ErrCode 11310) deterministically, so overflow
 *    tables degrade to key-value lists rather than retrying forever.
 *  - A whole line of em-dashes is the model's habit for a divider, but only `---` is one.
 *  - `<b>`/`<i>`/`<s>` are not in CardKit's HTML allowlist and would show as literal tags.
 *  - CommonMark's right-flanking rule means `**【x】**文字` cannot close its bold run; models
 *    write this constantly with CJK punctuation.
 *  - `<br>` is not rendered by cards; it must become a real newline (except inside table
 *    rows, where a literal `<br>` is the legal in-cell line break).
 *  - Inline code spans render literally, so Component tags must never be injected into them.
 *
 * Deliberately NOT ported (documented divergence, see README):
 *  - the `@id` / person-mention rendering and its identity whitelists. This channel has no
 *    identity directory to resolve against yet, so mentions stay plain text.
 *
 * @module src/shared/render
 */

/** A line that opens or closes a fenced code block: three or more backticks or tildes. */
const FENCE_LINE = /^\s*(```|~~~)/;

/**
 * What "inside a fenced code block" means, in one place.
 *
 * **Five copies of this state machine used to live in this file** — one in each pass-through rewrite
 * (`hardenSoftBreaks`, `normalizeMarkdownTables`, `degradeOverflowTables`, `normalizeDividerLines`) and
 * one in the card entry point — and five copies of a rule is where a rule drifts. This file already has
 * the scar: the image handling had two regexes for one syntax, and they disagreed about `<…>`, so a
 * picture the model wrote in the CommonMark form was never sent.
 *
 * The rule is small but not obvious, which is exactly why it belongs in one place:
 *
 *  - `~~~` opens a fence that only `~~~` closes (` ``` ` inside it is content);
 *  - a fence line seen while already inside a fence is only a delimiter when the marker matches;
 *  - leading indentation on a fence line is not part of the fence (the entry point strips it);
 *  - a delimiter is never content, so every caller pushes it verbatim and skips its own rewriting.
 */
function fenceTracker() {
  let marker = '';
  return {
    /**
     * Feed one line, and learn whether it is a fence delimiter.
     *
     * Returns `true` for the opening *and* the closing line, having already updated the state.
     */
    see(line) {
      const match = FENCE_LINE.exec(line);
      if (!match) return false;
      if (!marker) marker = match[1];
      else if (match[1] === marker) marker = '';
      return true;
    },
    /** Whether the line just fed was fence *content* (as opposed to a delimiter or plain prose). */
    get inside() {
      return marker !== '';
    },
  };
}

/**
 * Turn a single newline between two prose lines into a paragraph break.
 *
 * **Markdown renders a single newline as a space.** A model that writes
 *
 * ```
 * 第一步：读代码
 * 第二步：改代码
 * ```
 *
 * is asking for three lines and gets one, with the words run together — which reads as the card losing
 * the breaks rather than as a rendering rule. The model is not writing CommonMark; it is writing lines.
 *
 * Only prose is touched. Inside a fence a newline is the content, a table row's newline is the row, and
 * between two list items the break already happens — hardening any of those would corrupt the structure
 * to fix something that was not broken.
 */
function hardenSoftBreaks(text) {
  if (!text || !text.includes('\n')) return text;
  const lines = text.split('\n');
  const out: any[] = [];
  const fences = fenceTracker();
  /**
   * What the previous line was, which decides whether the next one needs a break before it.
   *
   *  - `prose` needs a break before more prose, or the two join.
   *  - `breakable` (a list item, a heading) needs one before prose, or the prose is swallowed into the
   *    last list item.
   *  - `opaque` (a table row) must not be separated from its neighbours at all.
   */
  let previousKind = 'blank';

  for (const line of lines) {
    if (fences.see(line)) {
      out.push(line);
      // A closing fence ends a block, so prose after it starts a new one; an opening fence does not.
      previousKind = fences.inside ? 'opaque' : 'breakable';
      continue;
    }

    const blank = line.trim() === '';
    const kind = fences.inside
      ? 'opaque'
      : blank
        ? 'blank'
        : isTableRow(line)
          ? 'opaque'
          : isListOrHeading(line)
            ? 'breakable'
            : 'prose';

    // Prose after prose, or after a block that ended — a paragraph break, which every Markdown
    // renderer honours. A list or heading after prose is the same case seen from the other side: the
    // break is cheap and makes the structure explicit rather than relying on it interrupting cleanly.
    const needsBreak =
      (kind === 'prose' && (previousKind === 'prose' || previousKind === 'breakable')) ||
      (kind === 'breakable' && previousKind === 'prose');
    if (needsBreak) out.push('');
    out.push(line);
    previousKind = kind;
  }
  return out.join('\n');
}

/** A line whose own leading marker already produces a break: a list item, a heading, a divider. */
function isListOrHeading(line) {
  return /^\s*([-*+]\s|\d+[.)]\s|#{1,6}\s)/.test(line) || /^\s*([-*_]\s*){3,}$/.test(line.trim());
}

/** Feishu image key shape (as returned by the upload APIs): `img_v2_x`, `img_v3_x`, ... */
const IMG_KEY_RE = /^img_[a-z0-9_-]+$/i;

/**
 * CardKit renders at most four tables in one markdown element, and five in one card.
 *
 * Only the per-element limit is enforced *here*, and the card-level one is an arithmetic consequence
 * rather than a counter: the answer is the only markdown element this sanitizer ever runs on — the
 * process panel's two elements are built from escaped values (`plain`, `escapeMarkdown`) and from
 * collapsed one-line summaries, where a `|` arrives as `\|` and a row cannot be formed at all — so a
 * card carries at most one degraded element's worth of tables. A card-level counter used to live
 * here and was never passed by any caller: dead plumbing that implied a guarantee it did not
 * provide. `scripts/stream.mjs` pins the property against a composed card instead.
 */
const MAX_TABLES_PER_MARKDOWN_COMPONENT = 4;
/** CardKit's card-level ceiling. Not counted here — asserted on the assembled card in the suite. */
export const MAX_TABLES_PER_CARD = 5;

/**
 * @typedef {object} SanitizeOptions
 * @property {ReadonlyMap<number, string | undefined>} [citationLinks] Citation index -> source URL.
 * @property {boolean} [renderAllCitations] Render every standalone `[N]` as a badge, clickable when known.
 * @property {(name: string) => string | undefined} [resolveMention] A group's roster: `@姓名` whose name
 *   resolves to one open_id becomes a Feishu `<at>`. Absent (a direct chat, the switch off) leaves text as is.
 * @property {(name: string, openId: string) => string} [renderMention] Replacement for a resolved
 *   mention. When omitted, resolved mentions use Feishu's `<at>` markup. Answer cards pass a renderer
 *   that keeps the readable name and leaves the real `@` to a separate message.
 */

// ── leaked tool-call markup ────────────────────────────────────────────────────────

/**
 * Models sometimes emit their tool-call protocol as literal XML. Feishu would happily show
 * it, so it is stripped before any other rewrite can treat it as prose.
 *
 * Simplified relative to the source's `stripLeakedToolCallMarkup`: it removes balanced
 * `<tool_call>` / `<tool_calls>` / `<function_call>` blocks and stray unclosed openers.
 */
function stripLeakedToolCallMarkup(text) {
  if (!text || !text.includes('<')) return text;
  return text
    .replace(/<tool_calls?>[\s\S]*?<\/tool_calls?>/gi, '')
    .replace(/<function_call>[\s\S]*?<\/function_call>/gi, '')
    .replace(/<\/?tool_calls?>/gi, '')
    .replace(/<\/?function_call>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── tables ─────────────────────────────────────────────────────────────────────────

/** Only rows that start with `|` are table candidates: this repo's goldens all lead with a pipe. */
function isTableRow(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.length > 1;
}

function splitTableCells(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|');
}

/** A GFM separator row: each cell is one or more `-`, optionally wrapped in `:`. */
function isTableSeparatorRow(line) {
  const cells = splitTableCells(line);
  return cells.length > 0 && cells.every((cell) => /^\s*:?-{1,}:?\s*$/.test(cell));
}

function buildTableSeparatorRow(headerLine) {
  const cellCount = Math.max(splitTableCells(headerLine).length, 1);
  return `| ${Array(cellCount).fill('---').join(' | ')} |`;
}

/**
 * Insert a missing separator row after a table header.
 *
 * A model that omits it makes Feishu render the whole block as plain pipe text. Only the
 * header line (a table row whose predecessor is not a table row) is inspected, so a table
 * body is never mistaken for a second header. Fenced code is skipped.
 */
function normalizeMarkdownTables(text) {
  if (!text.includes('|')) return text;
  const lines = text.split('\n');
  const out: any[] = [];
  const fences = fenceTracker();
  let inTable = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fences.see(line)) {
      inTable = false;
      out.push(line);
      continue;
    }
    if (fences.inside || !isTableRow(line)) {
      inTable = false;
      out.push(line);
      continue;
    }
    out.push(line);
    if (!inTable) {
      const next = lines[i + 1];
      if (next === undefined || !isTableRow(next) || !isTableSeparatorRow(next)) {
        out.push(buildTableSeparatorRow(line));
      }
      inTable = true;
    }
  }
  return out.join('\n');
}

/** Turn an over-budget table into a key-value list, losing no content. */
function tableToListLines(block) {
  const headers = splitTableCells(block[0]).map((cell) => cell.trim());
  const out: any[] = [];
  for (const row of block.slice(2)) {
    if (isTableSeparatorRow(row)) continue;
    const cells = splitTableCells(row).map((cell) => cell.trim());
    const pairs = cells
      .map((cell, index) => {
        if (!cell) return '';
        const key = headers[index];
        return key ? `${key}：${cell}` : cell;
      })
      .filter(Boolean);
    out.push(`- ${pairs.join('　')}`);
  }
  return out;
}

/**
 * Degrade tables beyond Feishu's limit. Must run after {@link normalizeMarkdownTables},
 * which guarantees each table's second line is a separator row.
 */
function degradeOverflowTables(text, _options: any = {}) {
  if (!text.includes('|')) return text;
  let allowance = MAX_TABLES_PER_MARKDOWN_COMPONENT;
  const lines = text.split('\n');
  const out: any[] = [];
  const fences = fenceTracker();
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (fences.see(line)) {
      out.push(line);
      i += 1;
      continue;
    }
    if (fences.inside || !isTableRow(line)) {
      out.push(line);
      i += 1;
      continue;
    }

    let j = i;
    while (j < lines.length && isTableRow(lines[j])) j += 1;
    const block = lines.slice(i, j);
    i = j;

    if (block.length < 2 || !isTableSeparatorRow(block[1])) {
      out.push(...block);
      continue;
    }
    if (allowance > 0) {
      allowance -= 1;
      out.push(...block);
      continue;
    }
    out.push(...tableToListLines(block));
  }
  return out.join('\n');
}

// ── dividers ───────────────────────────────────────────────────────────────────────

/** A line made only of 3+ em-dash / horizontal-bar / box-drawing horizontal characters. */
const CJK_DIVIDER_LINE = /^\s*[\u2014\u2015\u2500\u2501]{3,}\s*$/;

/**
 * Rewrite whole-line em-dash dividers to `---`, keeping a blank line before it: a `---`
 * glued to a paragraph is a setext heading in CommonMark, not a divider.
 */
function normalizeDividerLines(text) {
  if (!/[\u2014\u2015\u2500\u2501]/.test(text)) return text;
  const out: any[] = [];
  const fences = fenceTracker();

  for (const line of text.split('\n')) {
    if (fences.see(line)) {
      out.push(line);
      continue;
    }
    if (!fences.inside && CJK_DIVIDER_LINE.test(line)) {
      if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('');
      out.push('---');
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

// ── emphasis ───────────────────────────────────────────────────────────────────────

function isPunctChar(ch) {
  return !!ch && /[\p{P}\p{S}]/u.test(ch);
}

function isWordChar(ch) {
  return !!ch && !/\s/.test(ch) && !isPunctChar(ch);
}

/**
 * Repair bold runs that CommonMark cannot close: a closing `**` whose inner edge is
 * punctuation while the outer edge touches a word fails the right-flanking rule, which is
 * exactly `**【x】**说明` — very common model output, rendered literally by Feishu.
 *
 * The fix moves inner padding outside the markers and pads the side that fails flanking.
 * Triple-star (`***x***`) constructs are left alone by the surrounding lookarounds.
 */
function fixBoldFlanking(segment) {
  if (!segment.includes('**')) return segment;
  return segment.replace(
    /(?<!\*)\*\*(?!\*)([^*\n]+?)(?<!\*)\*\*(?!\*)/g,
    (match, inner, offset, whole) => {
      const trimmed = inner.trim();
      if (!trimmed) return match;
      const lead = inner !== inner.trimStart() ? ' ' : '';
      const trail = inner !== inner.trimEnd() ? ' ' : '';
      const prevChar = offset > 0 ? whole[offset - 1] : undefined;
      const nextChar = whole[offset + match.length];
      const openSpace = !lead && isPunctChar(trimmed[0]) && isWordChar(prevChar) ? ' ' : '';
      const closeSpace =
        !trail && isPunctChar(trimmed[trimmed.length - 1]) && isWordChar(nextChar) ? ' ' : '';
      const fixed = `${openSpace}${lead}**${trimmed}**${trail}${closeSpace}`;
      return fixed === match ? match : fixed;
    },
  );
}

/**
 * CardKit's HTML allowlist has no `<b>`/`<strong>`/`<i>`/`<em>`/`<s>`/`<strike>`/`<del>`;
 * unstyled HTML renders literally. Fold them into CommonMark, collapsing runs of 4+ stars
 * (which the docs call malformed) back to `**` while leaving a `*`-only divider line alone.
 */
function rewriteUnsupportedHtmlEmphasis(text) {
  if (!text.includes('<')) return text;
  const rewritten = text
    .replace(/<\/?(?:b|strong)\b[^>]*>/gi, '**')
    .replace(/<\/?(?:i|em)\b[^>]*>/gi, '*')
    .replace(/<\/?(?:s|strike|del)\b[^>]*>/gi, '~~');
  if (/^\s*\*+\s*$/.test(rewritten)) return rewritten;
  return rewritten.replace(/\*{4,}/g, '**').replace(/~{3,}/g, '~~');
}

/**
 * Apply `transform` only outside inline-code spans.
 *
 * A code span opens and closes with the same number of backticks, and Feishu renders its
 * content literally — injecting a component tag there shows the raw tag to the user.
 */
function applyOutsideInlineCode(line, transform) {
  if (!line.includes('`')) return transform(line);
  const codeSpan = /(`+)[\s\S]*?\1/g;
  let result = '';
  let lastIndex = 0;
  for (const match of line.matchAll(codeSpan)) {
    const start = match.index ?? 0;
    result += transform(line.slice(lastIndex, start));
    result += match[0];
    lastIndex = start + match[0].length;
  }
  result += transform(line.slice(lastIndex));
  return result;
}

// ── citations ──────────────────────────────────────────────────────────────────────

function safeAttrUrl(url) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return url.replace(/'/g, '%27').replace(/"/g, '%22').replace(/\s/g, '%20');
  } catch {
    return undefined;
  }
}

/**
 * Replace standalone `[N]` citation markers with Feishu's native round number badge.
 *
 * The lookbehind rejects word characters so array indexing (`arr[1]`) survives, and the
 * lookahead rejects `(` so a markdown link label (`[text](url)`) is not touched. `]` is
 * deliberately allowed on the left: models write `[16][19]` for one sentence with several
 * sources, and rejecting `]` would drop every badge after the first.
 */
function renderCitationTags(line, opts: any = {}) {
  const { links, all } = opts;
  if (!line || !line.includes('[')) return line;
  if (!all && !links?.size) return line;
  return line.replace(/(?<!\w)\[(\d{1,2})\](?!\()/g, (full, num) => {
    const n = Number(num);
    if (!all && !links?.has(n)) return full;
    const safe = safeAttrUrl(links?.get(n));
    const urlAttr = safe ? ` url='${safe}' pc_url='${safe}'` : '';
    return `<number_tag background_color='grey-100' font_color='grey-700'${urlAttr}>${n}</number_tag>`;
  });
}

// ── images ─────────────────────────────────────────────────────────────────────────

/**
 * A markdown image, with the destination **unwrapped from its angle brackets**.
 *
 * CommonMark lets a destination be wrapped in `<…>` — the form for a path that contains a space, and the
 * form a model reaches for whenever it wants to be unambiguous. The brackets are punctuation around the
 * destination, not part of it: `![](</Users/me/shot.png>)` names `/Users/me/shot.png`.
 *
 * **One definition, because two modules read this syntax and they used to disagree.** The sanitizer below
 * downgrades an image to a link when its source is not a Feishu `img_key`; `lib/bridge/reply/images.js`
 * resolves the file and sends it as a real picture. Each carried its own bare-only pattern, so an
 * angle-wrapped destination was captured *with* its brackets: the file was looked up as a relative path
 * beginning with `<` (「找不到这个文件」, at debug level and nowhere else), the send never happened, and the
 * reader got `[侧栏菜单与会话列表](</Users/…/04-menu.png>)` — a link whose target points nowhere. A
 * screenshot the Web GUI drew inline arrived in Feishu as a dead link.
 *
 * Groups: `1` = alt text, `2` = an angle-wrapped destination, `3` = a bare one.
 */
const IMAGE_REFERENCE_SOURCE =
  String.raw`!\[([^\]]*)\]\(\s*(?:<([^>\n]*)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)`;

/** The line-at-a-time form, built once: {@link rewriteImages} runs on every line of an answer. */
const IMAGE_REFERENCE = new RegExp(IMAGE_REFERENCE_SOURCE, 'g');

/**
 * Every markdown image in a string, as `matchAll`-shaped matches whose destination is
 * {@link imageTarget}.
 *
 * The cold path (`lib/bridge/reply/images.js`, once per answer) builds its own regex from the same source
 * rather than sharing the stateful one above: a `lastIndex` carried between two readers is exactly the
 * kind of coupling that turns a match into a silent skip.
 *
 * @param {unknown} text
 * @returns {RegExpMatchArray[]}
 */
export function imageReferences(text) {
  return [...String(text ?? '').matchAll(new RegExp(IMAGE_REFERENCE_SOURCE, 'g'))];
}

/** The destination of one {@link imageReferences} match, brackets already gone. */
export function imageTarget(match) {
  return match?.[2] ?? match?.[3] ?? '';
}

/** Downgrade any image whose source is not a Feishu image key to a plain link. */
function rewriteImages(line) {
  // **Guarded, because this is per line and most lines have no image at all.** An unguarded `replace`
  // still walks the line and runs the alternation for every `!` it finds; the guard turns the common
  // case into one `indexOf`. Measured on a 4.9 KB answer this pass alone was ~8% of the sanitizer.
  if (!line.includes('![')) return line;
  return line.replace(IMAGE_REFERENCE, (_full, alt, angle, bare) => {
    const src = angle ?? bare ?? '';
    // **An image key stays an image, in the bare form the card's markdown takes.** The angle form is
    // accepted here too, so `![](<img_v2_x>)` renders a picture rather than degrading to a link.
    if (IMG_KEY_RE.test(src)) return `![${alt}](${src})`;
    const label = alt.trim() || '图片';
    // **Re-wrapped when the destination holds a space**, because that is the only reason the brackets
    // were there: a link whose destination is a raw space is not a link at all, and the reader would get
    // the markup instead of something clickable. No space — the common case — goes out bare.
    return /\s/.test(src) ? `[${label}](<${src}>)` : `[${label}](${src})`;
  });
}



// ── @ mentions ─────────────────────────────────────────────────────────────────────

/** Names that would page the whole group; never turned into a mention from model text. */
const MENTION_ALL = new Set(['所有人', '全体成员', 'all', 'everyone', 'here']);
const MAX_MENTION_CHARS = 32;
/** A name ends at whitespace or punctuation; Chinese text runs straight on (「@张三看一下」), so the
 *  candidate is shortened until the roster knows it. */
const MENTION_STOP = /[\s,，。.、;；:：!！?？()（）\[\]【】<>《》"'“”‘’`*_~|/\\@]/;

/**
 * Rewrite `@姓名` into `<at id=ou_xxx></at>` when the name resolves to exactly one member, or into the
 * caller's replacement when the real notification is sent separately.
 *
 * Longest match first, so `@张三丰` is not read as `@张三`. Unknown and ambiguous names stay as typed: a
 * wrong person paged is worse than nobody. An `@` glued to an ASCII word or address (`a@b.com`) is
 * not a mention.
 */
export function resolveTextMentions(
  text: string,
  resolve: (name: string) => string | undefined,
  renderMention?: (name: string, openId: string) => string,
): string {
  if (!text.includes('@')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf('@', i);
    if (at < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, at);
    i = at + 1;
    if (at > 0 && /[A-Za-z0-9._%+-]/.test(text[at - 1])) {
      out += '@';
      continue;
    }
    let end = i;
    while (end < text.length && end - i < MAX_MENTION_CHARS && !MENTION_STOP.test(text[end])) end += 1;
    let matched = 0;
    let openId: string | undefined;
    for (let length = end - i; length > 0; length -= 1) {
      const name = text.slice(i, i + length);
      if (MENTION_ALL.has(name.toLowerCase())) break;
      const id = resolve(name);
      if (typeof id === 'string' && /^ou_[A-Za-z0-9_-]+$/.test(id)) {
        matched = length;
        openId = id;
        break;
      }
    }
    if (openId) {
      out += renderMention ? renderMention(text.slice(i, i + matched), openId) : `<at id=${openId}></at>`;
      i += matched;
    } else {
      out += '@';
    }
  }
  return out;
}

/** The open_ids a rendered answer mentions, in order, each once. */
export function mentionedOpenIds(text: unknown): string[] {
  return [...new Set([...String(text ?? '').matchAll(/<at id=(ou_[A-Za-z0-9_-]+)><\/at>/g)].map((m) => m[1]))];
}

// ── entry point ────────────────────────────────────────────────────────────────────

/**
 * Clean model markdown into what a Feishu card markdown element can render.
 *
 * @param {string} text
 * @param {SanitizeOptions} [options]
 * @returns {string}
 */
export function sanitizeFeishuCardMarkdown(text, options: any = {}) {
  if (!text) return text;
  let result = stripLeakedToolCallMarkup(text);
  if (!result) return result;

  result = normalizeMarkdownTables(result);
  result = degradeOverflowTables(result, options);
  result = normalizeDividerLines(result);
  // Last of the structural rules, so table detection has already run and its rows can be left alone.
  result = hardenSoftBreaks(result);

  const out: any[] = [];
  const fences = fenceTracker();

  for (let line of result.split('\n')) {
    if (fences.see(line)) {
      // Official requirement: no leading indentation on a fence line.
      out.push(line.replace(/^\s+/, ''));
      continue;
    }

    if (!fences.inside) {
      // A literal `<br>` inside a table row is the legal in-cell break; converting it to a
      // real newline here would split the row and destroy the table.
      const isRowLine = isTableRow(line);
      line = rewriteImages(line);
      // Guarded like `rewriteImages`, and for the same reason: this is one regex per line over the
      // whole answer, and a checkbox only ever appears on a line that carries `[`.
      if (line.includes('[')) {
        line = line.replace(/^(\s*[-*+]\s+)\[( |x|X)\]\s+/, (_m, prefix, mark) =>
          `${prefix}${mark === ' ' ? '☐' : '☑'} `,
        );
      }
      line = applyOutsideInlineCode(line, (segment) => {
        let seg = rewriteUnsupportedHtmlEmphasis(segment);
        seg = fixBoldFlanking(seg);
        if (!isRowLine && seg.includes('<')) seg = seg.replace(/<br\s*\/?>/gi, '\n');
        if (options.resolveMention) seg = resolveTextMentions(seg, options.resolveMention, options.renderMention);
        if (options.renderAllCitations || options.citationLinks?.size) {
          seg = renderCitationTags(seg, {
            links: options.citationLinks,
            all: options.renderAllCitations,
          });
        }
        return seg;
      });
    }
    out.push(line);
  }
  return out.join('\n');
}
