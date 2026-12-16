/**
 * Native Feishu Chain-of-Thought (`message_cot`) stream driver (`src/channels/feishu/bridge/reply/cot.ts`).
 *
 * Translates unified multi-engine session events (Cursor, Codex, Claude, DeepSeek Harness, Kiro)
 * into Feishu's native AG-UI `message_cot` (`AppendCOTEvents`) stream:
 *  - Mainstream Phase-Grouped CoT Hierarchy: streams incremental `REASONING_MESSAGE_*` / `TEXT_MESSAGE_*`
 *    phase blocks so Feishu's native `tool_call_group` automatically nests each phase's consecutive
 *    tools (`已调用 K 次工具`) directly underneath its thought
 *  - Single-drawer head+tail tool summaries (zero flat `-part-2..N` pseudo-tool sprawl)
 *  - Cross-platform Syntax Highlighting (Mobile + Desktop): wraps source files (`read` / `write`),
 *    unified `diff`s, `bash` terminal outputs, and JSON payloads in collision-safe fenced Markdown
 *    code blocks so both Feishu Mobile (`mdbox`) and Desktop (`PrismCodeBlockHighlighter`) render
 *    full token colors, language headers, and copy buttons
 *  - Exact UTF-8 + JSON-escape byte budgeting (`Buffer.byteLength(content, 'utf8') <= 4096`)
 *  - Adaptive 3-tier long-turn pacing + decoupled `streamDegraded` vs guaranteed `completeMessageCot` retry
 *  - Optional Chinese reasoning: `translateThinking` runs only `REASONING_MESSAGE_*` text through Feishu
 *    machine translation. Tool rows and the answer card are never sent.
 *
 * @module src/channels/feishu/bridge/reply/cot
 */

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { formatElapsed, formatElapsedCompact } from '../../cards/process/shared.js';
import { formatWorkspacePath, toolCallDetail, toolLabelOf } from '../../cards/stream/toolview.js';
import { ThoughtTranslator } from './thought-translate.js';

/** Hard server limits verified against Feishu `AppendCOTEvents`. */
export const MAX_EVENT_UTF8_BYTES = 4_096;
export const COT_TODO_DONE_ICON = 'succeed_colorful';
export const COT_TODO_RUNNING_FALLBACK_ICON = 'ongoing_colorful';
export const COT_TOOL_ERROR_ICON = 'error_colorful';
const SAFE_EVENT_UTF8_BYTES = 4_020;
const SAFE_TOOL_VOLUME_BODY_BYTES = 3_620;
const SAFE_CODE_VOLUME_BODY_BYTES = 3_560;
const SAFE_TOOL_ARGS_BODY_BYTES = 3_500;
const MAX_EVENTS_PER_WRITE = 50;

/** Per-turn cumulative safety watermarks (verified server ceiling > 5,000 events / > 19 MB). */
const MAX_TURN_COT_EVENTS = 4_800;
const MAX_TURN_COT_BYTES = 16 * 1024 * 1024;
const COMPACT_WATERMARK_RATIO = 0.75;
const RESERVED_TERMINAL_EVENTS = 32;
const RESERVED_TERMINAL_BYTES = 64 * 1024;

/** Maximum volumes when `cotToolResultVolumes` is called directly with `compact: false`. */
const MAX_SHELL_VOLUMES = 12;
const MAX_SUBAGENT_VOLUMES = 12;
const MAX_DIFF_VOLUMES = 10;
const MAX_READ_SEARCH_VOLUMES = 8;
const MAX_GENERIC_VOLUMES = 8;
const LOCAL_READ_FALLBACK_MAX_BYTES = 96 * 1024;

const DEFAULT_FLUSH_MS = 150;
const MEDIUM_TURN_MS = 3 * 60_000;
const LONG_TURN_MS = 15 * 60_000;
const TOPIC_SPLIT_MIN_CHARS = 420;

const ANSI_ESCAPE = /\x1B\[[0-9;?]*[A-Za-z]|\x1B\][^\x07]*(?:\x07|\x1B\\)/g;
const CARD_ONLY_TAGS = /<\/?(?:font|lark-tag|text_tag|number_tag|person)(?:\s[^>]*)?>/gi;
const OUTER_CONSOLE_FENCE = /^```(?:console|bash|sh|zsh|shell|powershell|ps1|cmd|text|plaintext)?\r?\n([\s\S]*?)\r?\n```\s*$/i;

const GENERIC_THOUGHT_HEADERS = /^(?:thinking(?:\s+process)?|thought(?:\s+process)?|analyze\s+the\s+request|analyzing\s+the\s+request|analysis|plan|planning|reasoning|step\s*\d+|思考(?:过程)?|推理(?:过程)?|分析(?:请求|问题)?)\s*[:：.]?$/i;

const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'jsx',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  pyw: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  cs: 'csharp',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  c: 'c',
  h: 'c',
  hpp: 'cpp',
  sql: 'sql',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  conf: 'ini',
  env: 'bash',
  xml: 'markup',
  html: 'markup',
  htm: 'markup',
  svg: 'markup',
  vue: 'markup',
  svelte: 'markup',
  css: 'css',
  scss: 'scss',
  sass: 'sass',
  less: 'less',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  diff: 'diff',
  patch: 'diff',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  mk: 'makefile',
  proto: 'protobuf',
  graphql: 'graphql',
  gql: 'graphql',
  lua: 'lua',
  dart: 'dart',
  scala: 'scala',
  r: 'r',
  zig: 'zig',
  sol: 'solidity',
};

const EDIT_TOOLS = new Set(['edit', 'write', 'multi_edit', 'notebook_edit', 'apply_patch']);
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'exec_command', 'run_code', 'job_output']);
const SUBAGENT_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow']);
/**
 * Internal `think`-kind operations (`kind:"think"` on the wire). They render as rows so the reader
 * sees the system working, but like `todo-plan` they never count as tool work: 「已调用 N 次工具」
 * must stay a measure of what the agent *did*, not of housekeeping.
 */
const THINK_KIND_TOOLS = new Set(['context_compaction', 'guardian_review', 'think']);

/**
 * Read-only tool kinds eligible for the batch rollup row. Edits, writes, subagents, HITL and
 * housekeeping never roll: their drawers are the deliverable, not noise.
 */
const ROLLUP_KIND_TOOLS = new Set(['read', 'grep', 'glob', 'list_dir', 'search', 'codebase_search', 'web_fetch']);
/** A bash command rolls only when it is plainly read-only. One conservative prefix check, no parsing. */
const ROLLUP_SHELL_PREFIX = /^\s*(?:grep|rg|sed -n|cat|head|tail|ls|find|wc|file|stat|du|pwd|echo|which|git (?:status|log|diff|show|branch|remote|rev-parse))\b/;
/** Rollup engages only on busy turns; a short turn keeps every tool's own drawer. */
const ROLLUP_MIN_TOOLS = 40;
/** How many recent commands the group drawer keeps. */
const ROLLUP_DRAWER_TAIL = 10;
/**
 * Phase separators: the client folds EVERY consecutive tool block into one 「已调用 N 次工具」
 * group, broken only by a non-tool block. A long tool run with no thoughts and no plan (Claude's
 * omitted thinking, a codex turn that never calls update_plan) became one 100-tool blob. Every
 * PHASE_SPLIT_TOOLS tools a lightweight activity row names the stretch and splits the group.
 */
const PHASE_SPLIT_TOOLS = 25;
/** Minimum wall time between phase rows, so a millisecond-tool burst cannot spam separators. */
const PHASE_SPLIT_MIN_GAP_MS = 20_000;
/**
 * Repeat-run folding: consecutive calls to the SAME tool share one row with a ×N counter, whatever
 * the tool does — twenty identical `mcp…call_tool → steroid_execute_code` rows said nothing twenty
 * times. Unlike the read rollup this needs no read-only proof (each call still happened and is
 * counted) and no busy-turn threshold: the second identical call is already noise. A different
 * tool, a thought or an error closes the run; failures always keep their own row.
 */
const REPEAT_MIN_CALLS = 2;
/** How many settled calls the repeat row's drawer keeps. */
const REPEAT_DRAWER_TAIL = 10;
const CAPSULE_FILE_TOOLS = new Set(['glob', 'list_dir']);
const WEB_TOOLS = new Set(['web_search', 'web_fetch']);

let lastCotTimestamp = 0;

function nextTimestamp(): string {
  lastCotTimestamp = Math.max(Date.now(), lastCotTimestamp + 1);
  return String(lastCotTimestamp);
}

/** Exact UTF-8 byte width of one Unicode code point *after* `JSON.stringify` escaping. */
function jsonEscapedCodePointBytes(cp: number): number {
  if (cp === 0x22 || cp === 0x5c || cp === 0x08 || cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d) {
    return 2;
  }
  if (cp < 0x20) return 6;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/** Strip Feishu Card-only tags (`<font>`, `<number_tag>`, etc.) and terminal ANSI escapes. */
function cleanCotMarkdown(raw: unknown): string {
  return String(raw ?? '')
    .replace(ANSI_ESCAPE, '')
    .replace(/\r\n/g, '\n')
    .replace(CARD_ONLY_TAGS, '');
}

/**
 * Wrap source/diff/terminal code in a collision-safe CommonMark fenced code block so both
 * Feishu Mobile (`mdbox`) and Desktop (`PrismCodeBlockHighlighter`) render full syntax highlighting.
 */
export function fencedCodeMarkdown(code: string, language = 'plaintext'): string {
  const body = String(code ?? '').replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
  let maxBackticks = 2;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxBackticks) maxBackticks = match[0].length;
  }
  const fence = '`'.repeat(maxBackticks + 1);
  const lang = String(language ?? '').trim().toLowerCase() || 'plaintext';
  return `${fence}${lang}\n${body}\n${fence}`;
}

/**
 * Split arbitrary UTF-16 text into chunks whose JSON-escaped UTF-8 byte length is strictly `<= maxBodyBytes`,
 * preferring clean `\n` line boundaries whenever possible and never splitting surrogate pairs.
 */
export function splitTextByJsonByteBudget(text: string, maxBodyBytes = SAFE_TOOL_VOLUME_BODY_BYTES): string[] {
  const source = String(text ?? '');
  if (!source) return [];
  const budget = Math.max(64, maxBodyBytes);
  const chunks: string[] = [];
  let start = 0;

  while (start < source.length) {
    let used = 0;
    let cursor = start;
    let lastNewlineEnd = -1;
    let bytesAtLastNewline = 0;

    while (cursor < source.length) {
      const cp = source.codePointAt(cursor)!;
      const charLen = cp >= 0x10000 ? 2 : 1;
      const cost = jsonEscapedCodePointBytes(cp);
      if (used + cost > budget) break;
      used += cost;
      cursor += charLen;
      if (cp === 0x0a) {
        lastNewlineEnd = cursor;
        bytesAtLastNewline = used;
      }
    }

    if (cursor >= source.length) {
      chunks.push(source.slice(start));
      break;
    }

    if (lastNewlineEnd > start && bytesAtLastNewline >= Math.floor(budget * 0.55)) {
      chunks.push(source.slice(start, lastNewlineEnd));
      start = lastNewlineEnd;
    } else {
      if (cursor === start) {
        const cp = source.codePointAt(start)!;
        cursor = start + (cp >= 0x10000 ? 2 : 1);
      }
      chunks.push(source.slice(start, cursor));
      start = cursor;
    }
  }

  return chunks;
}

/** Trim a string so its JSON-escaped UTF-8 byte size stays `<= maxBodyBytes`, appending `…` when cut. */
function clipByJsonByteBudget(text: string, maxBodyBytes: number): string {
  const source = String(text ?? '');
  if (!source) return '';
  const suffix = '…';
  const suffixBytes = 3;
  let used = 0;
  let cursor = 0;
  let safeBeforeSuffix = 0;

  while (cursor < source.length) {
    const cp = source.codePointAt(cursor)!;
    const charLen = cp >= 0x10000 ? 2 : 1;
    const cost = jsonEscapedCodePointBytes(cp);
    if (used + cost + suffixBytes <= maxBodyBytes) {
      safeBeforeSuffix = cursor + charLen;
    }
    if (used + cost > maxBodyBytes) {
      return `${source.slice(0, safeBeforeSuffix)}${suffix}`;
    }
    used += cost;
    cursor += charLen;
  }
  return source;
}

/** Trim inline Markdown title cleanly without leaving an unclosed single backtick. */
function clampInlineMarkdownTitle(raw: string, maxChars = 54): string {
  const compact = raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return '';
  const codePoints = [...compact];
  if (codePoints.length <= maxChars) {
    const ticks = (compact.match(/`/g) ?? []).length;
    return ticks % 2 === 1 ? `${compact}\`` : compact;
  }
  let sliced = codePoints.slice(0, maxChars - 1).join('').trimEnd();
  const ticks = (sliced.match(/`/g) ?? []).length;
  if (ticks % 2 === 1) {
    const lastTick = sliced.lastIndexOf('`');
    if (lastTick >= Math.floor(sliced.length * 0.6)) {
      sliced = sliced.slice(0, lastTick).trimEnd();
    } else {
      sliced += '`';
    }
  }
  return `${sliced}…`;
}

/**
 * Distil an IDE-style concise thinking title from raw streaming reasoning Markdown.
 *
 * Prefers explicit section headings (`### ...` / `**...**`), skips boilerplate meta-headers
 * (`Thinking Process:`, `Analyze the Request:`), and preserves inline `` `code` `` identifiers.
 */
export function extractThinkingTitle(raw: string): string {
  const withoutFences = String(raw ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/```[\s\S]*$/g, ' ');
  const lines = withoutFences.split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine
      .trim()
      .replace(/^>\s*/, '')
      .replace(/^(?:[-*+•]|\d+[.)、])\s+/, '')
      .trim();
    if (!line) continue;

    // Markdown `# Heading`
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(line);
    if (headingMatch) {
      const h = headingMatch[1].replace(/[*#]/g, '').trim();
      if (h && !GENERIC_THOUGHT_HEADERS.test(h)) {
        return clampInlineMarkdownTitle(h, 54);
      }
      continue;
    }

    // Standalone `**Bold Header**` or `**Bold Prefix**: detail`
    const boldPrefix = /^\*\*([^*]{2,64})\*\*\s*[:：—–-]?\s*(.*)$/.exec(line);
    if (boldPrefix) {
      const head = boldPrefix[1].trim();
      const tail = boldPrefix[2].trim();
      if (!GENERIC_THOUGHT_HEADERS.test(head)) {
        const combined = head.length < 14 && tail ? `${head} · ${tail}` : head;
        return clampInlineMarkdownTitle(combined, 54);
      }
      if (tail && !GENERIC_THOUGHT_HEADERS.test(tail)) {
        line = tail;
      } else {
        continue;
      }
    }

    if (GENERIC_THOUGHT_HEADERS.test(line.replace(/\*\*/g, ''))) continue;

    // Strip pure conversational interjections at the very start of English thoughts
    line = line
      .replace(/^(?:wait(?:\s+a\s+(?:second|minute|moment))?|hold\s+on|okay|alright|hmm+|aha+|oh+)[!,.:\s—–-]*/i, '')
      .trim();
    if (!line || GENERIC_THOUGHT_HEADERS.test(line)) continue;

    // Take up to the first sentence boundary
    const sentenceMatch = /^(.+?)(?:[。！？；]|(?:\.\s+)|$)/.exec(line);
    const clause = (sentenceMatch ? sentenceMatch[1] : line).replace(/[:：,，;；.]+$/, '').trim();
    if (clause) return clampInlineMarkdownTitle(clause, 54);
  }

  return '';
}

function formatThoughtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 800) return '';
  if (ms >= 60_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1_000);
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const sec = ms / 1000;
  return sec >= 10 ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`;
}

/**
 * Guarantee that `JSON.stringify(payload)` is strictly `<= MAX_EVENT_UTF8_BYTES` (4,096 UTF-8 bytes).
 */
export function boundedEventContent(payload: Record<string, any>): string {
  const encoded = JSON.stringify(payload);
  if (Buffer.byteLength(encoded, 'utf8') <= MAX_EVENT_UTF8_BYTES) return encoded;

  const clone: Record<string, any> = structuredClone(payload);
  const fits = () => Buffer.byteLength(JSON.stringify(clone), 'utf8') <= SAFE_EVENT_UTF8_BYTES;

  const shrinkField = (holder: Record<string, any>, key: string) => {
    if (typeof holder[key] !== 'string') return;
    let hi = Buffer.byteLength(holder[key], 'utf8');
    let lo = 0;
    const orig = holder[key];
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      holder[key] = clipByJsonByteBudget(orig, mid);
      if (fits()) lo = mid;
      else hi = mid - 1;
    }
    holder[key] = clipByJsonByteBudget(orig, lo);
  };

  if (typeof clone.delta === 'string') {
    clone.truncated = true;
    shrinkField(clone, 'delta');
  } else if (typeof clone.message === 'string') {
    clone.truncated = true;
    shrinkField(clone, 'message');
  } else if (typeof clone.content === 'string') {
    shrinkField(clone, 'content');
  } else if (clone.content && typeof clone.content === 'object' && !Array.isArray(clone.content)) {
    if (Array.isArray(clone.content.items)) {
      while (clone.content.items.length > 1 && !fits()) {
        clone.content.items.pop();
      }
      if (!fits() && clone.content.items[0]) {
        shrinkField(clone.content.items[0], 'text');
      }
    }
    if (!fits()) shrinkField(clone.content, 'code');
    if (!fits()) shrinkField(clone.content, 'text');
  } else if (Array.isArray(clone.content)) {
    while (clone.content.length > 1 && !fits()) {
      const last = clone.content[clone.content.length - 1];
      if (last && typeof last === 'object' && typeof last.text === 'string' && last.text.length > 120) {
        shrinkField(last, 'text');
        if (fits()) break;
      }
      if (last && typeof last === 'object' && typeof last.code === 'string' && last.code.length > 120) {
        shrinkField(last, 'code');
        if (fits()) break;
      }
      clone.content.pop();
    }
    const first = clone.content[0];
    if (!fits() && first && typeof first === 'object') {
      if (Array.isArray(first.items)) {
        while (first.items.length > 1 && !fits()) first.items.pop();
      }
      if (!fits()) shrinkField(first, 'code');
      if (!fits()) shrinkField(first, 'text');
    }
  }

  const finalEncoded = JSON.stringify(clone);
  if (Buffer.byteLength(finalEncoded, 'utf8') <= MAX_EVENT_UTF8_BYTES) return finalEncoded;
  return JSON.stringify({
    ...(clone.toolCallId ? { toolCallId: String(clone.toolCallId).slice(0, 120) } : {}),
    ...(clone.messageId ? { messageId: String(clone.messageId).slice(0, 120) } : {}),
    truncated: true,
  });
}

function cotEvent(eventType: string, payload: Record<string, any>) {
  return {
    event_type: eventType,
    content: boundedEventContent(payload),
    timestamp: nextTimestamp(),
  };
}

function normalizeCotCallId(raw: unknown): string {
  return String(raw ?? '').trim().replace(/[\x00-\x1f\x7f\s]+/g, '_');
}

function inlineCodeSafe(value: unknown, maxBytes = 140): string {
  const clean = String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/`/g, "'")
    .trim();
  if (!clean) return '';
  return clipByJsonByteBudget(clean, maxBytes);
}

/** Clamp text to display columns (CJK = 2 cols, ASCII = 1 col) for Feishu's 584px single-line CoT header. */
function clampDisplayColumns(value: unknown, maxCols: number): string {
  const clean = String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/`/g, "'")
    .trim();
  if (!clean) return '';
  let cols = 0;
  for (const ch of clean) {
    cols += (ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1;
  }
  if (cols <= maxCols) return clean;
  let used = 0;
  let out = '';
  for (const ch of clean) {
    const w = (ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1;
    if (used + w > maxCols - 1) break;
    out += ch;
    used += w;
  }
  return `${out.trimEnd()}…`;
}

/** Preserve filename and trailing parent directories when compacting deep paths for 584px CoT titles. */
function compactTitleTarget(value: unknown, maxCols = 44): string {
  const clean = String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/`/g, "'")
    .trim();
  if (!clean) return '';
  let totalCols = 0;
  for (const ch of clean) {
    totalCols += (ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1;
  }
  if (totalCols <= maxCols) return clean;

  // Preserve trailing line-range suffix like ` (120-180)` when compacting file paths
  const rangeMatch = /^(.*?)(\s+\([^()]+\))$/.exec(clean);
  const pathPart = (rangeMatch ? rangeMatch[1] : clean).replace(/\\/g, '/');
  const suffixPart = rangeMatch ? rangeMatch[2] : '';
  if (pathPart.includes('/')) {
    const segments = pathPart.split('/').filter(Boolean);
    if (segments.length >= 2) {
      const tail2 = `…/${segments.slice(-2).join('/')}${suffixPart}`;
      const tail1 = `…/${segments.at(-1)}${suffixPart}`;
      const colsOf = (s: string) => [...s].reduce((acc, c) => acc + ((c.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1), 0);
      if (colsOf(tail2) <= maxCols) return tail2;
      if (colsOf(tail1) <= maxCols) return tail1;
    }
  }
  return clampDisplayColumns(clean, maxCols);
}

function languageForPath(filePath: unknown): string | undefined {
  const raw = String(filePath ?? '')
    .trim()
    .replace(/\s+\((?:\d+\s*-\s*\d+|from\s+line\s+\d+)\)\s*$/i, '')
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\\/g, '/');
  if (!raw) return undefined;
  const base = (raw.split('/').pop() ?? '').trim();
  if (!base) return undefined;
  const lowerBase = base.toLowerCase();
  if (lowerBase === 'dockerfile' || lowerBase.startsWith('dockerfile.')) return 'dockerfile';
  if (lowerBase === 'makefile' || lowerBase === 'gnumakefile') return 'makefile';
  const dot = base.lastIndexOf('.');
  if (dot < 0 || dot === base.length - 1) return undefined;
  const ext = base.slice(dot + 1).toLowerCase();
  return LANGUAGE_BY_EXT[ext];
}

function detectCodeLanguageFallback(code: string): string {
  const head = code.slice(0, 1_200);
  if (/^\s*(?:import\s+[\s\S]*?\s+from\s+['"]|export\s+(?:default\s+|async\s+)?(?:function|const|let|class|interface|type)\b)/m.test(head)) {
    return 'typescript';
  }
  if (/^\s*(?:def\s+\w+\s*\(|from\s+[\w.]+\s+import\s+|import\s+[\w.]+\s*$)/m.test(head)) {
    return 'python';
  }
  if (/^\s*package\s+\w+\s*$/m.test(head) && /\bfunc\s+/.test(head)) {
    return 'go';
  }
  if (/^\s*(?:use\s+\w+::|fn\s+\w+\s*\(|pub\s+(?:fn|struct|enum)\s+)/m.test(head)) {
    return 'rust';
  }
  if (/^\s*#!\/.*\b(?:bash|sh|zsh)\b/.test(head)) {
    return 'bash';
  }
  if (/^\s*#{1,6}\s+\S+/m.test(head)) {
    return 'markdown';
  }
  return 'plaintext';
}

function targetPathOf(args: any): string {
  if (!args || typeof args !== 'object') return '';
  return String(
    args.file_path ?? args.path ?? args.filePath ?? args.target_file ?? args.notebook_path ?? '',
  ).trim();
}

/** Build a complete unified diff for single or multi-file edit tools. */
function buildFullToolDiff(args: any): { added: number; deleted: number; diff: string; isPureWrite: boolean } | undefined {
  if (!args || typeof args !== 'object') return undefined;

  const pairDiff = (oldRaw: unknown, newRaw: unknown) => {
    const oldLines = typeof oldRaw === 'string' && oldRaw.length > 0 ? oldRaw.split(/\r?\n/) : [];
    const newLines = typeof newRaw === 'string' && newRaw.length > 0 ? newRaw.split(/\r?\n/) : [];
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const ctxTop = Math.max(0, prefix - 2);
    const ctxBottom = Math.min(oldLines.length, oldLines.length - suffix + 2);
    const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
    const newMid = newLines.slice(prefix, newLines.length - suffix);
    const m = oldMid.length;
    const n = newMid.length;
    const out: string[] = [];
    for (let k = ctxTop; k < prefix; k += 1) out.push(` ${oldLines[k]}`);

    let added = 0;
    let deleted = 0;
    if (m > 0 && n > 0 && m * n <= 40_000) {
      const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
      for (let i = m - 1; i >= 0; i -= 1) {
        for (let j = n - 1; j >= 0; j -= 1) {
          dp[i][j] = oldMid[i] === newMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < m || j < n) {
        if (i < m && j < n && oldMid[i] === newMid[j]) {
          out.push(` ${oldMid[i]}`);
          i += 1;
          j += 1;
        } else if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) {
          deleted += 1;
          out.push(`-${oldMid[i]}`);
          i += 1;
        } else {
          added += 1;
          out.push(`+${newMid[j]}`);
          j += 1;
        }
      }
    } else {
      for (const l of oldMid) out.push(`-${l}`);
      for (const l of newMid) out.push(`+${l}`);
      added = newMid.length;
      deleted = oldMid.length;
    }

    for (let k = oldLines.length - suffix; k < ctxBottom; k += 1) out.push(` ${oldLines[k]}`);
    return { added, deleted, lines: out };
  };

  if (Array.isArray(args.edits) && args.edits.length > 0) {
    let added = 0;
    let deleted = 0;
    const lines: string[] = [];
    const topPath = targetPathOf(args);
    let lastHeaderPath = '';
    for (const edit of args.edits) {
      if (!edit || typeof edit !== 'object') continue;
      const o = edit.old_string ?? edit.oldText ?? edit.old_str;
      const n = edit.new_string ?? edit.newText ?? edit.new_str;
      if (typeof o !== 'string' && typeof n !== 'string') continue;
      const itemPath = String(edit.path ?? edit.file_path ?? topPath ?? '').trim();
      if (itemPath && itemPath !== lastHeaderPath && args.edits.length > 1) {
        if (lines.length > 0) lines.push('');
        lines.push(`--- a/${itemPath}`, `+++ b/${itemPath}`);
        lastHeaderPath = itemPath;
      } else if (lines.length > 0) {
        lines.push('@@');
      }
      const part = pairDiff(o, n);
      added += part.added;
      deleted += part.deleted;
      lines.push(...part.lines);
    }
    if (added === 0 && deleted === 0 && lines.length === 0) return undefined;
    return { added, deleted, diff: lines.join('\n'), isPureWrite: false };
  }

  const rawPatch = typeof args.patch === 'string' ? args.patch : typeof args.diff === 'string' ? args.diff : undefined;
  const oldRaw = args.old_string ?? args.oldText ?? args.old_str;
  const newRaw = args.new_string ?? args.newText ?? args.new_str ?? args.content ?? args.contents ?? args.file_text;
  if (typeof oldRaw !== 'string' && typeof newRaw !== 'string') {
    if (typeof rawPatch === 'string' && rawPatch.trim()) {
      let added = 0;
      let deleted = 0;
      for (const line of rawPatch.split(/\r?\n/)) {
        if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
        else if (line.startsWith('-') && !line.startsWith('---')) deleted += 1;
      }
      return { added, deleted, diff: rawPatch.trim(), isPureWrite: false };
    }
    return undefined;
  }

  const isPureWrite = typeof oldRaw !== 'string' && typeof newRaw === 'string';
  const res = pairDiff(oldRaw, newRaw);
  if (res.added === 0 && res.deleted === 0 && res.lines.length === 0) return undefined;
  return {
    added: res.added,
    deleted: res.deleted,
    diff: isPureWrite ? String(newRaw) : res.lines.join('\n'),
    isPureWrite,
  };
}

/**
 * Select the native Feishu CoT / Universe Design icon for a tool call.
 */
export function cotToolIcon(name: unknown, args?: any): string {
  const lower = String(name ?? '').trim().toLowerCase();
  if (SHELL_TOOLS.has(lower)) {
    const cmd = String(args?.command ?? args?.cmd ?? '').toLowerCase();
    if (cmd.includes('lark-cli')) {
      if (/\b(docs|wiki|drive|sheets|base|markdown|slides|whiteboard)\b/.test(cmd)) return 'doc';
      if (/\bcalendar\b/.test(cmd)) return 'calendar';
      if (/\b(vc|minutes)\b/.test(cmd)) return 'meeting';
      if (/\btask\b/.test(cmd)) return 'task';
    }
    return 'bash';
  }
  if (lower === 'read') return 'read';
  if (lower === 'read_image' || lower === 'generate_image') return 'image_outlined';
  if (lower === 'write' || lower === 'present') return 'write';
  if (EDIT_TOOLS.has(lower)) return 'edit';
  if (lower === 'delete') return 'delete-trash_outlined';
  if (lower === 'list_dir') return 'folder_outlined';
  if (lower === 'grep' || lower === 'glob' || lower === 'knowledge' || lower === 'lsp' || lower === 'introspect') {
    return 'search';
  }
  if (WEB_TOOLS.has(lower)) return 'global_outlined';
  if (SUBAGENT_TOOLS.has(lower)) return 'robot_outlined';
  if (lower === 'wait_subagents' || lower === 'close_subagents') return 'robot_outlined';
  if (lower === 'context_compaction') return 'doc';
  if (lower === 'skill' || lower === 'skills') return 'skill_outlined';
  if (lower === 'ask_user_question') return 'chat_outlined';
  if (lower === 'background_task') return 'bash';
  if (lower === 'exit_plan_mode' || lower === 'create_goal' || lower === 'update_goal') return 'task';
  return 'code_outlined';
}

function simplifyShellCommandForTitle(rawCmd: unknown, cwd?: string): string {
  let cmd = String(rawCmd ?? '').replace(/\s+/g, ' ').trim();
  if (!cmd) return '';
  const ws = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (ws) {
    const escaped = ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cmd = cmd.replace(new RegExp(`^cd\\s+(?:"${escaped}"|'${escaped}'|${escaped})\\s*(?:&&|;)\\s*`, 'i'), '');
    cmd = cmd.replace(new RegExp(`${escaped}/`, 'g'), '');
  }
  return cmd;
}

/**
 * The downstream target of an MCP proxy call, prettified for a title. MCPHub wraps every call as
 * `mcp__mcphub__call_tool` with `arguments.toolName = "mcp-steroid-steroid_execute_code"`; the
 * reader needs 「steroid · execute_code」, not the wrapper's name repeated twenty times. Handles
 * both the dash spelling (`mcp-<server>-<server>_<tool>`) and direct `server__tool` names.
 */
function mcpTargetOf(rawName: string, args?: any): string {
  const target = String(args?.toolName ?? args?.tool_name ?? '').trim();
  let pretty = (target || rawName).replace(/^mcp__/, '').replace(/^mcp[:-]/, '');
  if (/^(?:call_tool|describe_tool|search_tools)$/.test(pretty)) {
    // A discovery/proxy call's own subject (the query / tool being described) is the useful detail.
    const subject = String(args?.query ?? '').trim();
    return subject ? clampDisplayColumns(subject, 44) : '';
  }
  // `steroid-steroid_execute_code`: the server name is doubled by the hub's naming; collapse it.
  const dash = /^([a-z0-9-]+?)-\1_([a-z0-9_]+)$/i.exec(pretty);
  if (dash) pretty = `${dash[1]} · ${dash[2]}`;
  else if (pretty.includes('__')) pretty = pretty.replace(/__/g, ' · ');
  else if (!target) pretty = pretty.replace(/-/g, ' · ');
  return clampDisplayColumns(pretty, 44);
}

/**
 * Format a concise single-line Markdown title for `TOOL_CALL_START` (rendered with Feishu inline Markdown).
 */
export function cotToolTitle(
  name: unknown,
  args?: any,
  meta?: { error?: boolean; summary?: string; volumes?: number; durationMs?: number; cwd?: string },
): string {
  const rawName = String(name ?? '').trim() || 'tool';
  const lower = rawName.toLowerCase();
  const label = toolLabelOf(rawName);
  const cwd = meta?.cwd;
  const rawDetail =
    args && typeof args === 'object' ? toolCallDetail(rawName, args, { maxColumns: 76, cwd }) : undefined;

  let head = label;
  if (SHELL_TOOLS.has(lower)) {
    const desc = clampDisplayColumns(args?.description ?? args?.command_description, 26);
    const strippedCmd = simplifyShellCommandForTitle(args?.command ?? args?.cmd ?? rawDetail, cwd);
    const cmd = clampDisplayColumns(strippedCmd, desc ? 34 : 52);
    if (desc && cmd) head = `${label} · ${desc} \`${cmd}\``;
    else if (cmd) head = `${label} \`${cmd}\``;
  } else if (SUBAGENT_TOOLS.has(lower)) {
    const desc = clampDisplayColumns(args?.description ?? args?.name ?? rawDetail, 38);
    const agentType = inlineCodeSafe(args?.subagent_type ?? args?.agent_type ?? '', 28);
    if (desc && agentType) head = `${label} · ${desc} \`${agentType}\``;
    else if (desc) head = `${label} · ${desc}`;
    else if (agentType) head = `${label} \`${agentType}\``;
  } else if (lower === 'wait_subagents' || lower === 'close_subagents') {
    // Addressed-agent count, never the internal thread ids the adapter also sends.
    const receivers = Array.isArray(args?.receiverThreadIds) ? args.receiverThreadIds.filter(Boolean) : [];
    const states = args?.agentsStates && typeof args.agentsStates === 'object' ? Object.keys(args.agentsStates) : [];
    const count = Math.max(receivers.length, states.length);
    head = count > 0 ? `${label} · ${count} 个` : label;
  } else if (lower === 'guardian_review' || lower === 'context_compaction') {
    // The adapter's bookkeeping ids (reviewId) are not detail a reader can use.
    head = label;
  } else if (lower === 'background_task') {
    // The task's own description is the whole story; there is no command to re-show (the Bash
    // row that detached already carries it).
    const desc = clampDisplayColumns(args?.description ?? rawDetail, 46);
    head = desc ? `${label} · ${desc}` : label;
  } else if (EDIT_TOOLS.has(lower)) {
    const fileCount =
      Array.isArray(args?.edits) && args.edits.length > 1
        ? new Set(args.edits.map((e: any) => e?.path ?? e?.file_path).filter(Boolean)).size
        : 0;
    const rawPath = targetPathOf(args) || rawDetail || '';
    const formattedFile =
      formatWorkspacePath(rawPath, { cwd, maxColumns: fileCount > 1 ? 32 : 42 }) ||
      compactTitleTarget(rawPath, fileCount > 1 ? 32 : 42);
    const diff = buildFullToolDiff(args);
    const statParts: string[] = [];
    if (diff?.added) statParts.push(`+${diff.added}`);
    if (diff?.deleted) statParts.push(`-${diff.deleted}`);
    const stat = statParts.length > 0 ? ` (${statParts.join(' ')})` : '';
    if (fileCount > 1) {
      head = `${label} \`${formattedFile || `${fileCount} 个文件`}\` 等 ${fileCount} 个文件${stat}`;
    } else {
      head = formattedFile ? `${label} \`${formattedFile}\`${stat}` : `${label}${stat}`;
    }
  } else if (lower === 'read' && (targetPathOf(args) || rawDetail)) {
    let basePath = targetPathOf(args) || rawDetail || '';
    const startLine = Number(args?.offset ?? args?.start_line);
    const limitLines = Number(args?.limit);
    if (
      Number.isFinite(startLine) &&
      startLine > 0 &&
      !/:\d+|\(\d+/.test(basePath)
    ) {
      const range =
        Number.isFinite(limitLines) && limitLines > 0
          ? `:${startLine}-${startLine + limitLines - 1}`
          : `:${startLine}+`;
      basePath = `${basePath}${range}`;
    }
    const formatted =
      formatWorkspacePath(basePath, { cwd, maxColumns: 52 }) || compactTitleTarget(basePath, 52);
    head = formatted ? `${label} \`${formatted}\`` : label;
  } else if (rawName.includes('__') || rawName.startsWith('mcp:') || rawName.includes('/')) {
    // The transport plumbing (`mcp__mcphub__call_tool`) is not the tool — the downstream target in
    // the args is. `mcp-steroid-steroid_execute_code` reads as 「steroid · execute_code」; the raw
    // name only prefixes when the args carry no target at all. This runs BEFORE the generic
    // detail branch: the hub's `toolName` arg would otherwise win as the "detail".
    const mcp = mcpTargetOf(rawName, args);
    head = mcp ? `调用工具 \`${mcp}\`` : `调用工具 \`${clampDisplayColumns(rawName.replace(/^mcp:/, '').replace(/__/g, ' · '), 44)}\``;
  } else if (rawDetail) {
    head = `${label} \`${compactTitleTarget(rawDetail, 46)}\``;
  }

  const suffixes: string[] = [];
  if (meta?.error) {
    suffixes.push('失败');
  } else {
    const summary = String(meta?.summary ?? '').trim();
    if (summary && /^(?:读取|匹配|共)\s*\d+/.test(summary)) {
      suffixes.push(summary);
    }
  }
  if (typeof meta?.durationMs === 'number' && meta.durationMs >= 1_000) {
    const spent = formatThoughtDuration(meta.durationMs);
    if (spent) suffixes.push(spent);
  }
  if (meta?.volumes && meta.volumes > 1) {
    suffixes.push(`1/${meta.volumes}`);
  }
  return suffixes.length > 0 ? `${head} · ${suffixes.join(' · ')}` : head;
}

/**
 * Strip `... N lines not shown ...` banners and line-number prefixes (`     1|`, `     1→`, `     1\t`)
 * emitted by Cursor, Claude Code, Codex, and DSH `Read` tools so syntax highlighters parse pure code.
 */
function stripReadLinePrefixes(text: string): string {
  const rawLines = text
    .split(/\r?\n/)
    .filter((line) => !/^\.\.\.\s+\d+\s+lines?\s+not\s+shown\s+\.\.\.\s*$/i.test(line.trim()));
  if (rawLines.length === 0) return '';

  const nonEmpty = rawLines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return '';

  const sample = nonEmpty.slice(0, Math.min(12, nonEmpty.length));
  const fullPrefixRe = /^\s*\d+(?:\||→|\t)/;
  const matchedFull = sample.filter((l) => fullPrefixRe.test(l)).length;
  if (matchedFull >= Math.ceil(sample.length * 0.6)) {
    return rawLines.map((line) => line.replace(fullPrefixRe, '')).join('\n');
  }

  // Sparse 10-line markers (`    10|code`)
  return rawLines.map((line) => line.replace(/^\s{2,6}\d+\|/, '')).join('\n');
}

function stripWorkspaceXmlEnvelope(text: string): string {
  return text
    .replace(/^<workspace_result[^>]*>\r?\n?/gm, '')
    .replace(/\r?\n?<\/workspace_result>\s*$/gm, '')
    .trim();
}

function unwrapConsoleFence(text: string): string {
  const trimmed = text.trim();
  const m = OUTER_CONSOLE_FENCE.exec(trimmed);
  return m ? m[1] : text;
}

function compactCapsuleFile(raw: string, cwd?: string): string {
  const clean = raw.trim().replace(/^[-*•]\s+/, '').replace(/\\/g, '/');
  const isDir = clean.endsWith('/') && clean.length > 1;
  const base = isDir ? clean.replace(/\/+$/, '') : clean;
  const formatted = formatWorkspacePath(base, { cwd, maxColumns: 42 }) ?? base;
  return isDir && !formatted.endsWith('/') ? `${formatted}/` : formatted;
}

/** Extract per-file change capsules for multi-file edit or patch operations (`>= 2` files). */
function extractMultiEditCapsules(args: any, cwd?: string): Array<{ text: string; icon: string }> {
  if (!args || typeof args !== 'object') return [];
  const byFile = new Map<string, { added: number; deleted: number }>();

  const countSimplePair = (oldRaw: unknown, newRaw: unknown) => {
    const oLines = typeof oldRaw === 'string' && oldRaw.length > 0 ? oldRaw.split(/\r?\n/) : [];
    const nLines = typeof newRaw === 'string' && newRaw.length > 0 ? newRaw.split(/\r?\n/) : [];
    let pre = 0;
    while (pre < oLines.length && pre < nLines.length && oLines[pre] === nLines[pre]) pre += 1;
    let suf = 0;
    while (
      suf < oLines.length - pre &&
      suf < nLines.length - pre &&
      oLines[oLines.length - 1 - suf] === nLines[nLines.length - 1 - suf]
    ) {
      suf += 1;
    }
    return {
      added: Math.max(0, nLines.length - pre - suf),
      deleted: Math.max(0, oLines.length - pre - suf),
    };
  };

  const topPath = targetPathOf(args);
  if (Array.isArray(args.edits) && args.edits.length > 1) {
    for (const edit of args.edits) {
      if (!edit || typeof edit !== 'object') continue;
      const p = String(edit.path ?? edit.file_path ?? topPath ?? '').trim();
      if (!p) continue;
      const disp = compactCapsuleFile(p, cwd);
      const cur = byFile.get(disp) ?? { added: 0, deleted: 0 };
      const delta = countSimplePair(
        edit.old_string ?? edit.oldText ?? edit.old_str,
        edit.new_string ?? edit.newText ?? edit.new_str,
      );
      cur.added += delta.added;
      cur.deleted += delta.deleted;
      byFile.set(disp, cur);
    }
  } else {
    const rawPatch = typeof args.patch === 'string' ? args.patch : typeof args.diff === 'string' ? args.diff : '';
    if (rawPatch) {
      let currentFile = '';
      for (const line of rawPatch.split(/\r?\n/)) {
        const headerMatch = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(line.trim());
        if (headerMatch && headerMatch[1] !== '/dev/null') {
          currentFile = compactCapsuleFile(headerMatch[1].trim(), cwd);
          if (!byFile.has(currentFile)) byFile.set(currentFile, { added: 0, deleted: 0 });
          continue;
        }
        if (!currentFile) continue;
        const cur = byFile.get(currentFile)!;
        if (line.startsWith('+') && !line.startsWith('+++')) cur.added += 1;
        else if (line.startsWith('-') && !line.startsWith('---')) cur.deleted += 1;
      }
    }
  }

  if (byFile.size < 2) return [];
  return [...byFile.entries()].slice(0, 24).map(([file, stat]) => {
    const marks: string[] = [];
    if (stat.added > 0) marks.push(`+${stat.added}`);
    if (stat.deleted > 0) marks.push(`-${stat.deleted}`);
    return {
      text: marks.length > 0 ? `${file} (${marks.join(' ')})` : file,
      icon: 'edit',
    };
  });
}

/** Extract matched file capsules from `grep` output (supports ripgrep grouped, `file:line:`, and `files_with_matches`). */
function extractGrepCapsules(
  body: string,
  cwd?: string,
): { pureList: boolean; items: Array<{ text: string; icon: string }> } {
  const lines = body
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^Result of search/i.test(l.trim()) && !/^\.\.\.\s*\d+\s+more/i.test(l.trim()));
  if (lines.length === 0) return { pureList: false, items: [] };

  const counts = new Map<string, number>();
  let hasMatchContent = false;
  let currentGroupFile = '';

  const looksLikeFilePath = (candidate: string): boolean => {
    const s = candidate.trim();
    if (!s || s.length > 240 || /\s{2,}/.test(s) || /^[[\]{}<>|#;-]/.test(s)) return false;
    if (/[\\/]/.test(s)) return !/\s/.test(s) || /^[A-Za-z]:\\/.test(s) || s.startsWith('/');
    return /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}$/.test(s);
  };

  for (const rawLine of lines) {
    if (rawLine === '--') continue;
    // Indented ripgrep group match line (`  120:code` or `  120-code`)
    if (/^\s+\d+[:|-]/.test(rawLine) && currentGroupFile) {
      hasMatchContent = true;
      counts.set(currentGroupFile, (counts.get(currentGroupFile) ?? 0) + 1);
      continue;
    }
    // Inline `path/to/file.ts:120:content` or `path/to/file.ts:12` (count mode)
    const inlineMatch = /^((?:[A-Za-z]:)?[^\s:]+):(\d+)(?:([:|-])(.*))?$/.exec(rawLine);
    if (inlineMatch && looksLikeFilePath(inlineMatch[1])) {
      const disp = compactCapsuleFile(inlineMatch[1], cwd);
      if (inlineMatch[3]) {
        hasMatchContent = true;
        counts.set(disp, (counts.get(disp) ?? 0) + 1);
      } else {
        counts.set(disp, (counts.get(disp) ?? 0) + Math.max(1, Number(inlineMatch[2]) || 1));
      }
      currentGroupFile = '';
      continue;
    }
    const trimmed = rawLine.trim();
    if (looksLikeFilePath(trimmed)) {
      const disp = compactCapsuleFile(trimmed, cwd);
      currentGroupFile = disp;
      if (!counts.has(disp)) counts.set(disp, 0);
      continue;
    }
    hasMatchContent = true;
  }

  if (counts.size === 0) return { pureList: false, items: [] };
  const items = [...counts.entries()].slice(0, 30).map(([file, count]) => ({
    text: count > 1 ? `${file} (${count})` : file,
    icon: file.endsWith('/') ? 'folder_outlined' : 'doc',
  }));
  return { pureList: !hasMatchContent, items };
}

function extractCapsuleLinks(text: string): Array<{ text: string; icon: string; link: string }> {
  const seen = new Set<string>();
  const items: Array<{ text: string; icon: string; link: string }> = [];
  for (const match of text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
    const label = match[1].replace(/\s+/g, ' ').trim();
    const url = match[2].trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    items.push({
      text: clipByJsonByteBudget(label || url, 90),
      icon: capsuleLinkIcon(url),
      link: url,
    });
    if (items.length >= 16) return items;
  }
  if (items.length === 0) {
    for (const match of text.matchAll(/https?:\/\/[^\s)>\]"'，。；]+/g)) {
      const url = match[0].trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      items.push({
        text: clipByJsonByteBudget(capsuleLinkLabel(url), 90),
        icon: capsuleLinkIcon(url),
        link: url,
      });
      if (items.length >= 16) break;
    }
  }
  return items;
}

/**
 * A capsule's icon by what the link points at: a doc, a task dashboard, or the open web.
 * A docs/wiki path reads as a doc even on a host the gateway does not know by name.
 */
function capsuleLinkIcon(url: string): string {
  if (/feishu\.cn|larksuite\.com/i.test(url)) return 'doc';
  if (/\/(docs?|wiki)\//i.test(url)) return 'doc';
  if (/dataflow|ray|grafana|victoria|dashboard/i.test(url)) return 'task';
  return 'global_outlined';
}

/**
 * A bare URL's capsule label: the host plus the identifying part of the path — a task id, a
 * submission id, the last meaningful segment — not the whole query string. The reader should
 * recognise *which* task the capsule opens without hovering.
 */
function capsuleLinkLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '');
    const segments = parsed.pathname.split('/').filter(Boolean);
    // An id-bearing segment (task/submission/job ids are long hex or numeric) names the resource.
    const idSeg = segments.find((seg) => /^[0-9a-f]{8,}$/i.test(seg) || /^\d{3,}$/.test(seg));
    const tail = idSeg ?? segments.at(-1);
    if (!tail || parsed.pathname === '/') return host;
    const short = tail.length > 24 ? `${tail.slice(0, 12)}…${tail.slice(-8)}` : tail;
    return `${host} · ${short}`;
  } catch {
    return url;
  }
}

/**
 * Links worth a capsule row above a terminal drawer: task dashboards, docs, PRs — the places a
 * reader would actually go next. Bare noise (package registries, localhost probes, the command's
 * own curl targets echoed back) is filtered so a `curl`-heavy investigation turn does not grow a
 * wall of meaningless buttons. Only http(s) survives — the client's own sanitizer allows
 * http/https/ftp/lark/mailto, but a tool result has no business opening a local scheme.
 */
function extractTerminalCapsuleLinks(text: string): Array<{ text: string; icon: string; link: string }> {
  const all = extractCapsuleLinks(text);
  const worthy = all.filter((item) => {
    let url: URL;
    try {
      url = new URL(item.link);
    } catch {
      return false;
    }
    if (!/^https?:$/.test(url.protocol)) return false;
    if (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(url.hostname)) return false;
    if (/registry\.npmjs|npmjs\.com|pypi\.org/.test(url.hostname)) return false;
    // A dashboard/doc/task link is worth a tap; anything else needs a recognisable resource path.
    if (/feishu\.cn|larksuite\.com|dataflow|ray|grafana|github\.com|gitlab/i.test(url.hostname)) return true;
    if (/\/(docs?|wiki)\//i.test(url.pathname)) return true;
    return /\/(task|tasks|job|jobs|submission|submissions|dashboard|d)\//i.test(url.pathname);
  });
  return worthy.slice(0, 6);
}

function formatOmissionComment(language: string | undefined, totalLines: number, omittedKb: number, unitLabel: string): string {
  const lang = String(language ?? '').toLowerCase();
  const linePart = totalLines > 0 ? `共 ${totalLines} 行，` : '';
  const body = `… ${linePart}中间省略约 ${omittedKb} KB ${unitLabel}，已保留首尾关键内容 …`;
  if (['bash', 'sh', 'zsh', 'python', 'yaml', 'toml', 'dockerfile', 'makefile', 'ruby', 'powershell', 'r', 'ini'].includes(lang)) {
    return `\n# ${body}\n`;
  }
  if (['markup', 'xml', 'html', 'svg'].includes(lang)) {
    return `\n<!-- ${body} -->\n`;
  }
  if (['sql', 'lua'].includes(lang)) {
    return `\n-- ${body}\n`;
  }
  if (
    [
      'typescript',
      'tsx',
      'javascript',
      'jsx',
      'go',
      'rust',
      'java',
      'kotlin',
      'swift',
      'csharp',
      'cpp',
      'c',
      'php',
      'protobuf',
      'scala',
      'dart',
      'zig',
      'solidity',
      'scss',
      'less',
      'json',
    ].includes(lang)
  ) {
    return `\n// ${body}\n`;
  }
  return `\n… [${linePart}中间省略约 ${omittedKb} KB ${unitLabel}，已保留首尾上下文] …\n`;
}

function capVolumesHeadTail(
  chunks: string[],
  maxVolumes: number,
  unitLabel = '输出',
  byteBudget = SAFE_TOOL_VOLUME_BODY_BYTES,
  language?: string,
): string[] {
  if (chunks.length <= maxVolumes) return chunks;
  if (maxVolumes <= 1) {
    const full = chunks.join('');
    const totalBytes = Buffer.byteLength(full, 'utf8');
    const totalLines = full.split(/\r?\n/).length;
    const omittedKb = Math.max(1, Math.round(Math.max(0, totalBytes - byteBudget) / 1024));
    const notice = formatOmissionComment(language, totalLines, omittedKb, unitLabel);
    const noticeBytes = Buffer.byteLength(JSON.stringify(notice), 'utf8');
    const remainBudget = Math.max(256, byteBudget - noticeBytes - 32);
    const headBudget = Math.floor(remainBudget * 0.56);
    const tailBudget = Math.max(128, remainBudget - headBudget);
    const headPart = splitTextByJsonByteBudget(full, headBudget)[0] ?? '';
    const restText = full.slice(headPart.length);
    const tailSplits = splitTextByJsonByteBudget(restText, tailBudget);
    const tailPart = tailSplits.at(-1) ?? '';
    if (!tailPart || restText.length <= tailPart.length) {
      return [clipByJsonByteBudget(full, byteBudget)];
    }
    return [`${headPart.trimEnd()}${notice}${tailPart.trimStart()}`];
  }
  const headCount = Math.ceil(maxVolumes / 2);
  const tailCount = Math.max(1, maxVolumes - headCount);
  const omittedChunks = chunks.slice(headCount, chunks.length - tailCount);
  const omittedBytes = omittedChunks.reduce((sum, c) => sum + Buffer.byteLength(c, 'utf8'), 0);
  const omittedKb = Math.max(1, Math.round(omittedBytes / 1024));
  const notice = formatOmissionComment(language, 0, omittedKb, unitLabel);
  const head = chunks.slice(0, headCount);
  const tail = [...chunks.slice(chunks.length - tailCount)];
  const mergedFirstTail = `${notice}${tail[0]}`;
  const resplitFirstTail = splitTextByJsonByteBudget(mergedFirstTail, byteBudget);
  tail.splice(0, 1, ...resplitFirstTail);
  return [...head, ...tail].slice(0, maxVolumes + 1);
}

/** Build syntax-highlighted fenced Markdown volumes that highlight identically on Mobile & Desktop. */
function buildHighlightedCodeVolumes(
  code: string,
  language: string,
  maxVolumes: number,
  unitLabel: string,
  firstVolumeOverheadBytes = 0,
): Array<{ type: 'code'; code: string; language: string }> {
  // Native `{type:'code'}` blocks, not markdown fences: the client renders them through its own
  // PrismCodeBlockHighlighter with a language header and copy button, and no fence characters
  // spend the byte budget. (Verified in the desktop client's tool-result renderer.)
  if (maxVolumes <= 1) {
    const budget = Math.max(900, SAFE_CODE_VOLUME_BODY_BYTES - firstVolumeOverheadBytes);
    const rawChunks = splitTextByJsonByteBudget(code, budget);
    const capped = capVolumesHeadTail(rawChunks, 1, unitLabel, budget, language);
    return capped.map((chunk) => ({ type: 'code', code: chunk, language }));
  }
  let rawChunks: string[];
  if (firstVolumeOverheadBytes > 0 && code) {
    const firstBudget = Math.max(900, SAFE_CODE_VOLUME_BODY_BYTES - firstVolumeOverheadBytes);
    const firstSplit = splitTextByJsonByteBudget(code, firstBudget);
    if (firstSplit.length <= 1) {
      rawChunks = firstSplit;
    } else {
      const headChunk = firstSplit[0];
      const restCode = code.slice(headChunk.length);
      rawChunks = [headChunk, ...splitTextByJsonByteBudget(restCode, SAFE_CODE_VOLUME_BODY_BYTES)];
    }
  } else {
    rawChunks = splitTextByJsonByteBudget(code, SAFE_CODE_VOLUME_BODY_BYTES);
  }
  const capped = capVolumesHeadTail(rawChunks, maxVolumes, unitLabel, SAFE_CODE_VOLUME_BODY_BYTES, language);
  return capped.map((chunk) => ({ type: 'code', code: chunk, language }));
}

/**
 * Safely read a local workspace file slice when an engine (such as Codex ACP or truncated Read)
 * omits the file body on `tool/result`, ensuring `读取文件` drawers always show real source code.
 */
function readWorkspaceFileFallback(
  args: any,
  cwd?: string,
): { kind: 'code'; code: string; summary: string } | { kind: 'dir'; entries: string[]; summary: string } | { kind: 'status'; text: string; summary?: string } | undefined {
  const rawTarget =
    targetPathOf(args) ||
    (Array.isArray(args?.file_paths) && typeof args.file_paths[0] === 'string' ? args.file_paths[0].trim() : '') ||
    (Array.isArray(args?.paths) && typeof args.paths[0] === 'string' ? args.paths[0].trim() : '');
  if (!rawTarget) return undefined;

  let cleanPath = rawTarget;
  let parsedStart = Number(args?.offset ?? args?.start_line ?? args?.startLine);
  let parsedLimit = Number(args?.limit);

  const parenMatch = /^(.*?)\s+\((?:lines?\s+)?(\d+)\s*-\s*(\d+)\)\s*$/i.exec(cleanPath);
  if (parenMatch) {
    cleanPath = parenMatch[1].trim();
    if (!Number.isFinite(parsedStart) || parsedStart <= 0) parsedStart = Number(parenMatch[2]);
    const endNum = Number(parenMatch[3]);
    if ((!Number.isFinite(parsedLimit) || parsedLimit <= 0) && Number.isFinite(endNum) && endNum >= parsedStart) {
      parsedLimit = endNum - parsedStart + 1;
    }
  } else {
    const colonMatch = /^(.+?):(\d+)(?:-(\d+))?\+?\s*$/.exec(cleanPath);
    if (colonMatch && !/^[A-Za-z]:\d/.test(cleanPath)) {
      cleanPath = colonMatch[1].trim();
      if (!Number.isFinite(parsedStart) || parsedStart <= 0) parsedStart = Number(colonMatch[2]);
      const endNum = colonMatch[3] ? Number(colonMatch[3]) : NaN;
      if ((!Number.isFinite(parsedLimit) || parsedLimit <= 0) && Number.isFinite(endNum) && endNum >= parsedStart) {
        parsedLimit = endNum - parsedStart + 1;
      }
    }
  }

  const fullPath = isAbsolute(cleanPath) ? cleanPath : cwd ? resolve(cwd, cleanPath) : '';
  if (!fullPath || !existsSync(fullPath)) return undefined;

  let st;
  try {
    st = statSync(fullPath);
  } catch {
    return undefined;
  }
  if (st.isDirectory()) {
    try {
      const entries = readdirSync(fullPath, { withFileTypes: true })
        .slice(0, 60)
        .map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
      return { kind: 'dir', entries, summary: `共 ${entries.length} 项` };
    } catch {
      return undefined;
    }
  }
  if (!st.isFile()) return undefined;
  if (st.size === 0) {
    return { kind: 'status', text: '（文件为空 · 0 字节）', summary: '空文件' };
  }

  const readBytes = Math.min(st.size, 256 * 1024);
  let buf: Buffer;
  let fd: number | undefined;
  try {
    fd = openSync(fullPath, 'r');
    buf = Buffer.allocUnsafe(readBytes);
    const bytesRead = readSync(fd, buf, 0, readBytes, 0);
    buf = buf.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  const probeLen = Math.min(buf.length, 4_096);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) {
      const kb = Math.max(1, Math.round(st.size / 1024));
      return { kind: 'status', text: `（二进制/媒体文件 · ${kb} KB）` };
    }
  }

  let text = buf.toString('utf8');
  const hasRange = Number.isFinite(parsedStart) && parsedStart > 0;
  if (hasRange) {
    const allLines = text.split(/\r?\n/);
    const startIdx = Math.max(0, Math.floor(parsedStart) - 1);
    const endIdx =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(allLines.length, startIdx + Math.floor(parsedLimit))
        : allLines.length;
    const sliced = allLines.slice(startIdx, endIdx);
    if (sliced.length === 0) {
      return { kind: 'status', text: `（指定行范围 ${parsedStart}+ 超出文件总行数 ${allLines.length}）` };
    }
    const joined = sliced.join('\n');
    const finalCode =
      Buffer.byteLength(joined, 'utf8') > LOCAL_READ_FALLBACK_MAX_BYTES
        ? clipByJsonByteBudget(joined, LOCAL_READ_FALLBACK_MAX_BYTES)
        : joined;
    return { kind: 'code', code: finalCode, summary: `读取 ${sliced.length} 行` };
  }

  if (Buffer.byteLength(text, 'utf8') > LOCAL_READ_FALLBACK_MAX_BYTES) {
    text = clipByJsonByteBudget(text, LOCAL_READ_FALLBACK_MAX_BYTES);
  }
  const lineCount = text.split(/\r?\n/).filter((l) => l.length > 0).length || 1;
  return { kind: 'code', code: text, summary: `读取 ${lineCount} 行` };
}

/**
 * Build an immediate expandable body while a tool is still running (`toolStarted`),
 * before its final `tool/result` arrives, ensuring every running tool row is expandable.
 */
function cotRunningPreviewContent(name: unknown, args: any, cwd?: string): any {
  const rawName = String(name ?? '').trim() || 'tool';
  const lower = rawName.toLowerCase();
  if (SHELL_TOOLS.has(lower)) {
    const cmd = cleanCotMarkdown(args?.command ?? args?.cmd ?? '').trim();
    const preview = clipByJsonByteBudget(
      cmd ? `$ ${cmd}\n# 正在执行…` : '# 正在执行命令…',
      SAFE_CODE_VOLUME_BODY_BYTES,
    );
    return { type: 'code', code: preview, language: 'bash' };
  }
  if (SUBAGENT_TOOLS.has(lower)) {
    const prompt = cleanCotMarkdown(args?.prompt ?? args?.task ?? args?.description ?? '').trim();
    const preview = clipByJsonByteBudget(
      prompt ? `> **子任务指令**\n\n${prompt}` : '> 正在协调子任务…',
      SAFE_TOOL_VOLUME_BODY_BYTES,
    );
    return { type: 'text', text: preview };
  }
  // Internal `think`-kind operations carry bookkeeping in their args (guardian events carry the whole
  // review object), which must never be dumped as a JSON preview. Say what the system is doing.
  if (lower === 'context_compaction') {
    return { type: 'text', text: '> 上下文接近上限，正在把早期对话归档为摘要…' };
  }
  if (lower === 'guardian_review') {
    return { type: 'text', text: '> 正在自动审查本次操作是否符合审批策略…' };
  }
  if (lower === 'think') {
    return { type: 'text', text: '> 正在深度思考…' };
  }
  if (EDIT_TOOLS.has(lower)) {
    const fullDiff = buildFullToolDiff(args);
    if (fullDiff?.diff) {
      const lang =
        fullDiff.isPureWrite ? (languageForPath(targetPathOf(args)) ?? detectCodeLanguageFallback(fullDiff.diff)) : 'diff';
      const preview = clipByJsonByteBudget(fullDiff.diff, SAFE_CODE_VOLUME_BODY_BYTES);
      return { type: 'code', code: preview, language: lang };
    }
    const target = formatWorkspacePath(targetPathOf(args), { cwd, maxColumns: 72 }) || targetPathOf(args);
    return { type: 'text', text: target ? `正在修改 \`${target}\` …` : '正在修改文件…' };
  }
  if (lower === 'read' || lower === 'read_image') {
    const rawTarget = targetPathOf(args);
    const formatted = formatWorkspacePath(rawTarget, { cwd, maxColumns: 72 }) || rawTarget;
    const startLine = Number(args?.offset ?? args?.start_line);
    const limitLines = Number(args?.limit);
    const range =
      Number.isFinite(startLine) && startLine > 0
        ? Number.isFinite(limitLines) && limitLines > 0
          ? ` (第 ${startLine}-${startLine + limitLines - 1} 行)`
          : ` (第 ${startLine} 行起)`
        : '';
    return {
      type: 'text',
      text: formatted ? `正在读取 \`${formatted}\`${range} …` : `正在${toolLabelOf(rawName)}…`,
    };
  }
  const detail = args && typeof args === 'object' ? toolCallDetail(rawName, args, { maxColumns: 96, cwd }) : '';
  if (detail) {
    return {
      type: 'text',
      text: `正在${toolLabelOf(rawName)} · \`${inlineCodeSafe(detail, 240)}\` …`,
    };
  }
  if (args && typeof args === 'object' && Object.keys(args).length > 0) {
    const jsonArgs = clipByJsonByteBudget(JSON.stringify(args, null, 2), SAFE_CODE_VOLUME_BODY_BYTES);
    return { type: 'code', code: jsonArgs, language: 'json' };
  }
  return { type: 'text', text: `正在执行 ${toolLabelOf(rawName)} …` };
}

/**
 * Build one or more collapsible volume payloads for a finished tool call.
 *
 * Uses fenced Markdown code blocks (`type: 'text'` with ```` ```lang ````) so syntax highlighting,
 * language headers, and copy buttons render consistently on both Feishu Mobile and Desktop.
 * Guarantees at least 1 expandable volume for every tool call across all engines.
 */
export function cotToolResultVolumes(
  name: unknown,
  args: any,
  rawResult?: string,
  summary?: string,
  isError = false,
  options?: { compact?: boolean; cwd?: string },
): any[] {
  const rawName = String(name ?? '').trim() || 'tool';
  const lower = rawName.toLowerCase();
  const cleanedRaw = cleanCotMarkdown(rawResult ?? '').trim();
  const compact = options?.compact === true;
  const cwd = options?.cwd;

  const fallbackSingleVolume = (): any[] => {
    const sumClean = cleanCotMarkdown(summary ?? '').trim();
    if (sumClean) return [{ type: 'text', text: sumClean }];
    const detail = args && typeof args === 'object' ? toolCallDetail(rawName, args, { maxColumns: 120, cwd }) : '';
    if (detail) {
      return [
        {
          type: 'text',
          text: `${isError ? '执行失败' : '已完成'} · \`${inlineCodeSafe(detail, 300)}\``,
        },
      ];
    }
    if (args && typeof args === 'object' && Object.keys(args).length > 0) {
      const prettyArgs = clipByJsonByteBudget(JSON.stringify(args, null, 2), SAFE_CODE_VOLUME_BODY_BYTES);
      return [{ type: 'code', code: prettyArgs, language: 'json' }];
    }
    return [{ type: 'text', text: isError ? '执行失败' : '执行完成' }];
  };

  if (EDIT_TOOLS.has(lower)) {
    const fullDiff = buildFullToolDiff(args);
    if (fullDiff?.diff) {
      const lang =
        fullDiff.isPureWrite
          ? (languageForPath(targetPathOf(args)) ?? detectCodeLanguageFallback(fullDiff.diff))
          : 'diff';
      const fileCapsules = !fullDiff.isPureWrite ? extractMultiEditCapsules(args, cwd) : [];
      const listBlock = fileCapsules.length >= 2 ? { type: 'list', items: fileCapsules } : undefined;
      const overhead = listBlock ? Buffer.byteLength(JSON.stringify(listBlock), 'utf8') + 80 : 0;
      const codeVolumes = buildHighlightedCodeVolumes(
        fullDiff.diff,
        lang,
        compact ? 1 : MAX_DIFF_VOLUMES,
        '代码变更',
        overhead,
      );
      const volumes: any[] =
        listBlock && codeVolumes.length > 0
          ? [[listBlock, codeVolumes[0]], ...codeVolumes.slice(1)]
          : [...codeVolumes];
      if (isError && cleanedRaw) {
        volumes.push({
          type: 'text',
          text: clipByJsonByteBudget(cleanedRaw, SAFE_TOOL_VOLUME_BODY_BYTES),
        });
      }
      return volumes.length > 0 ? volumes : fallbackSingleVolume();
    }
  }

  if (SHELL_TOOLS.has(lower)) {
    const cmd = cleanCotMarkdown(args?.command ?? args?.cmd ?? '').trim();
    const unwrapped = unwrapConsoleFence(cleanedRaw);
    const header = cmd ? `$ ${cmd}\n` : '';
    const body = unwrapped || summary || (isError ? '命令执行失败' : '(无终端输出)');
    const fullTerminal = `${header}${body}`.trimEnd();
    // Task dashboards and docs the output names become tappable capsules above the terminal
    // block — the client renders a list item's `link` as a button (window.open, sanitized).
    const links = extractTerminalCapsuleLinks(cleanedRaw);
    const overhead = links.length > 0 ? Buffer.byteLength(JSON.stringify({ type: 'list', items: links }), 'utf8') + 80 : 0;
    const codeVolumes = buildHighlightedCodeVolumes(
      fullTerminal,
      'bash',
      compact ? 1 : MAX_SHELL_VOLUMES,
      '终端输出',
      overhead,
    );
    if (links.length > 0 && codeVolumes.length > 0) {
      return [[{ type: 'list', items: links }, codeVolumes[0]], ...codeVolumes.slice(1)];
    }
    return codeVolumes;
  }

  if (SUBAGENT_TOOLS.has(lower)) {
    const prompt = cleanCotMarkdown(args?.prompt ?? '').trim();
    const promptQuote = prompt
      ? `> **子任务**：${clipByJsonByteBudget(prompt.replace(/\n+/g, ' '), 420)}\n\n`
      : '';
    const reportBody = cleanedRaw || summary || (isError ? '子任务未完成' : '已完成');
    const combined = `${promptQuote}${reportBody}`.trim();
    const rawChunks = splitTextByJsonByteBudget(combined, SAFE_TOOL_VOLUME_BODY_BYTES);
    const capped = capVolumesHeadTail(rawChunks, compact ? 1 : MAX_SUBAGENT_VOLUMES, '子任务报告');
    return capped.map((text) => ({ type: 'text', text }));
  }

  if (lower === 'wait_subagents' || lower === 'close_subagents') {
    const count = Array.isArray(args?.receiverThreadIds)
      ? args.receiverThreadIds.filter(Boolean).length
      : 0;
    const scope = count > 0 ? `${count} 个子任务` : '全部子任务';
    const body = cleanedRaw || summary || (isError ? '子任务未返回' : '已返回');
    return [{ type: 'text', text: `**${scope}** · ${body}`.slice(0, SAFE_TOOL_VOLUME_BODY_BYTES) }];
  }

  if (lower === 'context_compaction') {
    // The adapter reports compaction with no result text of its own; the effect (token drop) is
    // visible in the context usage the card already tracks, so the row states what happened.
    return [
      {
        type: 'text',
        text: cleanedRaw?.trim() || (isError ? '压缩未完成，上下文保持原样。' : '早期对话已归档为摘要，当前任务继续，上下文占用已下降。'),
      },
    ];
  }

  if (lower === 'guardian_review') {
    // `cleanedRaw` carries the adapter's verdict text ("Status: approved …") when present.
    return [
      {
        type: 'text',
        text: cleanedRaw?.trim() || (isError ? '审查未通过，操作已按策略拦截。' : '符合自动审批策略，无需人工确认。'),
      },
    ];
  }

  if (lower === 'read') {
    const body = stripReadLinePrefixes(cleanedRaw);
    if (body) {
      if (isError || /^\([^()\n]{2,80}\)$|^（[^（）\n]{2,80}）$/.test(body.trim())) {
        return [{ type: 'text', text: body.trim() }];
      }
      const lang = languageForPath(targetPathOf(args)) ?? detectCodeLanguageFallback(body);
      return buildHighlightedCodeVolumes(
        body,
        lang,
        compact ? 1 : MAX_READ_SEARCH_VOLUMES,
        '文件内容',
      );
    }
    if (!isError) {
      const localFallback = readWorkspaceFileFallback(args, cwd);
      if (localFallback?.kind === 'code') {
        const lang = languageForPath(targetPathOf(args)) ?? detectCodeLanguageFallback(localFallback.code);
        return buildHighlightedCodeVolumes(
          localFallback.code,
          lang,
          compact ? 1 : MAX_READ_SEARCH_VOLUMES,
          '文件内容',
        );
      }
      if (localFallback?.kind === 'dir' && localFallback.entries.length > 0) {
        return [
          {
            type: 'list',
            items: localFallback.entries.slice(0, 36).map((entry) => ({
              text: compactCapsuleFile(entry, cwd),
              icon: entry.endsWith('/') ? 'folder_outlined' : 'doc',
            })),
          },
        ];
      }
      if (localFallback?.kind === 'status') {
        return [{ type: 'text', text: localFallback.text }];
      }
    }
    return fallbackSingleVolume();
  }

  if (CAPSULE_FILE_TOOLS.has(lower) && cleanedRaw) {
    const lines = stripWorkspaceXmlEnvelope(cleanedRaw)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^Result of search/i.test(l) && !/^\.\.\.\s*\d+\s+more/i.test(l));
    if (lines.length === 1 && /^\([^()\n]+\)$|^（[^（）\n]+）$/.test(lines[0])) {
      return [{ type: 'text', text: lines[0] }];
    }
    const pathItems = lines
      .map((l) => l.replace(/^[-*•]\s+/, '').trim())
      .filter((l) => l && !l.startsWith('[') && l.length <= 260);
    if (pathItems.length > 0) {
      return [
        {
          type: 'list',
          items: pathItems.slice(0, 36).map((entry) => ({
            text: compactCapsuleFile(entry, cwd),
            icon: entry.endsWith('/') ? 'folder_outlined' : 'doc',
          })),
        },
      ];
    }
  }

  if (WEB_TOOLS.has(lower) && cleanedRaw) {
    const links = extractCapsuleLinks(cleanedRaw);
    const rawChunks = splitTextByJsonByteBudget(
      cleanedRaw,
      SAFE_TOOL_VOLUME_BODY_BYTES - (links.length > 0 ? 1_200 : 0),
    );
    const capped = capVolumesHeadTail(rawChunks, compact ? 1 : 8, '网页内容');
    if (links.length > 0 && capped[0]?.trim()) {
      const firstVol = [{ type: 'list', items: links }, { type: 'text', text: capped[0] }];
      const restVols = capped.slice(1).map((text) => ({ type: 'text', text }));
      return [firstVol, ...restVols];
    }
    return capped.map((text) => ({ type: 'text', text }));
  }

  if (lower === 'grep' && cleanedRaw) {
    const body = stripWorkspaceXmlEnvelope(cleanedRaw);
    if (!body) return fallbackSingleVolume();
    if (/^\([^()\n]+\)$|^（[^（）\n]+）$/.test(body.trim())) {
      return [{ type: 'text', text: body.trim() }];
    }
    const grepCapsules = extractGrepCapsules(body, cwd);
    if (grepCapsules.pureList && grepCapsules.items.length > 0) {
      return [{ type: 'list', items: grepCapsules.items }];
    }
    const listBlock =
      grepCapsules.items.length > 0 ? { type: 'list', items: grepCapsules.items.slice(0, 18) } : undefined;
    const overhead = listBlock ? Buffer.byteLength(JSON.stringify(listBlock), 'utf8') + 80 : 0;
    const codeVolumes = buildHighlightedCodeVolumes(
      body,
      'plaintext',
      compact ? 1 : MAX_READ_SEARCH_VOLUMES,
      '搜索结果',
      overhead,
    );
    if (listBlock && codeVolumes.length > 0) {
      return [[listBlock, codeVolumes[0]], ...codeVolumes.slice(1)];
    }
    return codeVolumes.length > 0 ? codeVolumes : fallbackSingleVolume();
  }

  if (!cleanedRaw) {
    return fallbackSingleVolume();
  }

  if (/^[{[]/.test(cleanedRaw)) {
    try {
      const parsed = JSON.parse(cleanedRaw);
      const pretty = JSON.stringify(parsed, null, 2);
      return buildHighlightedCodeVolumes(
        pretty,
        'json',
        compact ? 1 : MAX_GENERIC_VOLUMES,
        'JSON 数据',
      );
    } catch {
      // Fall through as Markdown text
    }
  }

  const rawChunks = splitTextByJsonByteBudget(cleanedRaw, SAFE_TOOL_VOLUME_BODY_BYTES);
  const capped = capVolumesHeadTail(rawChunks, compact ? 1 : MAX_GENERIC_VOLUMES, '结果内容');
  const mapped = capped.map((text) => ({ type: 'text', text }));
  return mapped.length > 0 ? mapped : fallbackSingleVolume();
}

/** Single-volume convenience wrapper retained for unit tests and single-block callers. */
export function cotToolResultContent(
  name: unknown,
  args: any,
  rawResult?: string,
  summary?: string,
  isError = false,
  options?: { compact?: boolean; cwd?: string },
): any {
  return cotToolResultVolumes(name, args, rawResult, summary, isError, options)[0];
}

/**
 * A failure that says nothing about whether Feishu applied the write: the request may have landed
 * and only its answer been lost. `AppendCOTEvents` has no idempotency key, so resending such a batch
 * can show the same thought or tool step twice; it is retried once, not three times.
 */
function isAmbiguousCotError(error: any): boolean {
  const status = Number(error?.status ?? error?.response?.status ?? 0);
  if (status) return false;
  const msg = `${String(error?.message ?? '')} ${String(error?.cause?.message ?? '')}`;
  return /timeout|timed out|ECONNRESET|ETIMEDOUT|socket hang up|aborted/i.test(msg);
}

function isTransientCotError(error: any): boolean {
  const status = Number(error?.status ?? error?.response?.status ?? 0);
  const code = Number(error?.code ?? error?.response?.data?.code ?? 0);
  const msg = `${String(error?.message ?? '')} ${String(error?.cause?.message ?? '')}`;
  if (status === 429 || status >= 500) return true;
  if (code === 230020 || code === 99991400 || code === 99991402) return true;
  return /timeout|timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|fetch failed|rate.?limit|frequency.?limit|request is processing|please retry|too many requests|aborted/i.test(
    msg,
  );
}


interface ActiveThoughtState {
  id: string;
  startedAt: number;
  raw: string;
  opened: boolean;
  counted: boolean;
  pushedRawOffset: number;
  /** Chinese (or passthrough) text actually written into `REASONING_MESSAGE_*`. */
  display: string;
  pushedDisplayOffset: number;
  /** How much of `raw` has been handed to the translator. */
  fed: number;
  pending: string;
  pendingSince?: number;
  sealed?: boolean;
  dropped?: boolean;
  anchor?: { kind: 'anchor'; thought: ActiveThoughtState; terminal: boolean };
  idle?: ReturnType<typeof setTimeout>;
  lastTickerTitle: string;
  lastTickerAt: number;
}

export class FeishuLiveCot {
  [key: string]: any;

  constructor({
    openApi,
    chatId,
    replyTo,
    inThread = false,
    hidden = false,
    cwd,
    spinnerKey,
    adoptedHandle,
    flushMs = DEFAULT_FLUSH_MS,
    maxTurnBytes = MAX_TURN_COT_BYTES,
    maxTurnEvents = MAX_TURN_COT_EVENTS,
    log,
    onOpened,
    onFailure,
    onCompleteFailed,
    onCompleted,
    translateThinking = false,
  }: any) {
    this.openApi = openApi;
    this.chatId = chatId;
    this.replyTo = replyTo;
    this.inThread = inThread === true;
    this.hidden = hidden === true;
    this.cwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : undefined;
    this.spinnerKey = typeof spinnerKey === "string" && spinnerKey.trim() ? spinnerKey.trim() : undefined;
    this.flushMs = Number.isFinite(flushMs) ? Math.max(0, flushMs) : DEFAULT_FLUSH_MS;
    this.maxTurnBytes = Number.isFinite(maxTurnBytes) && maxTurnBytes > 65_536 ? maxTurnBytes : MAX_TURN_COT_BYTES;
    this.maxTurnEvents = Number.isFinite(maxTurnEvents) && maxTurnEvents > 32 ? maxTurnEvents : MAX_TURN_COT_EVENTS;
    this.log = log;
    this.onOpened = onOpened;
    this.onFailure = onFailure;
    this.onCompleteFailed = onCompleteFailed;
    this.onCompleted = onCompleted;
    this.gateDepth = 0;
    this.heldEvents = [];
    this.gateBypass = false;
    this.finishing = false;
    this.translator =
      translateThinking === true && typeof this.openApi?.translateText === 'function'
        ? new ThoughtTranslator({
            cot: this,
            translate: (request) => this.openApi.translateText(request),
            log: this.log,
          })
        : undefined;

    this.createdAt = Date.now();
    this.runId = `turn-${this.createdAt.toString(36)}`;
    this.handle = adoptedHandle?.cotId && adoptedHandle?.messageId ? adoptedHandle : undefined;
    this.opening = undefined;
    this.broken = false;
    this.createFailed = false;
    this.streamDegraded = false;
    this.discarded = false;
    this.finished = false;
    this.hasVisibleEvents = Boolean(this.handle);
    this.thoughtSeq = 0;
    this.thoughtCount = 0;
    this.toolCount = 0;
    this.noteCount = 0;
    this.emittedEvents = 0;
    this.emittedBytes = 0;
    this.budgetNoticeSent = false;

    this.activeThought = undefined as ActiveThoughtState | undefined;
    this.activityIndex = 0;

    this.knownTools = new Map<
      string,
      {
        name: string;
        argsJson: string;
        args?: any;
        title: string;
        icon: string;
        startedAt: number;
        settled?: boolean;
        liveOutput?: string;
        lastProgressAt?: number;
        progressCount?: number;
        progressTimer?: any;
        beatBaseTitle?: string;
        lastBeatTitleAt?: number;
        rolled?: boolean;
        /** This call shares the open repeat row (its own id owns no separate timeline block). */
        repeated?: boolean;
      }
    >();
    this.latestTodos = [] as Array<{ name: string; status: "done" | "in_progress" | "pending" }>;
    this.todoPlanOpened = false;
    this.lastTodoFingerprint = "";
    /** Per-row last-emitted status/name, so only real transitions spend step events. */
    this.lastTodoStatuses = undefined as Array<string> | undefined;
    this.lastTodoNames = undefined as Array<string> | undefined;
    this.knownHitlRounds = new Set<string>();
    /** Live-output snapshots spent this turn, so progress can never eat the real events' budget. */
    this.liveSnapshotEvents = 0;
    /** The open batch-rollup group, if any: consecutive read-only tools share one row. */
    this.rollupGroup = undefined as
      | { id: string; count: number; completed: number; nextSlot: number; tail: Array<{ slot: number; title: string; summary: string; error?: boolean }>; lastTitleWriteAt: number; pendingTitle?: string }
      | undefined;
    this.rollupSeq = 0;
    /** The open repeat-run row: consecutive calls to the same tool share one ×N row. */
    this.repeatGroup = undefined as
      | {
          id: string;
          name: string;
          count: number;
          errors: number;
          tail: Array<{ title: string; summary: string; error?: boolean }>;
          lastTitleWriteAt: number;
          pendingTitle?: string;
          icon: string;
          firstTitle: string;
          /** callId -> drawer slot, fixed at start so out-of-order finishes keep call order. */
          slots: Map<string, number>;
          /** Settled calls so far — the last one's title write is never throttled away. */
          settledCount: number;
        }
      | undefined;
    this.repeatSeq = 0;
    /** Closed to new calls, but still awaiting one or more results at turn end. */
    this.pendingClosedRepeats = new Set<NonNullable<typeof this.repeatGroup>>();
    /** The repeat run a phase separator just closed, so the phase body can name it. */
    this.lastPhaseRepeat = undefined as { label: string; target: string; count: number } | undefined;
    /** Tools since the last phase separator (any engine); resets on thoughts/notes/plan rows too. */
    this.toolsSincePhase = 0;
    // Backdated one gap: the first separator is owed as soon as PHASE_SPLIT_TOOLS tools land;
    // the wall-clock floor only spaces subsequent separators apart.
    this.lastPhaseAt = Date.now() - PHASE_SPLIT_MIN_GAP_MS;
    this.phaseSeq = 0;
    /** The last phase row's activityType, so a repeated stretch updates in place, not appends. */
    this.lastPhaseLabel = "";
    this.stoppingNoted = false;
    this.pendingEvents = [];
    this.flushTimer = undefined;
    this.draining = false;
    this.lastWriteCompletedAt = 0;
    this.chain = Promise.resolve();
  }

  /**
   * Adaptive 3-tier pacing based on turn age and cumulative event volume.
   *
   * **Tier 2 means "quieter", never "silent".** It used to also switch off live tool output and
   * the thinking ticker entirely, so a 20-minute turn with a long-running tool showed a CoT that
   * simply stopped moving — the 「工具在跑却没动静」 report. The tier now only lengthens the
   * intervals; every visible signal keeps flowing at a bounded rate, and the per-turn budget
   * watermark (`isNearBudget`) remains the one hard stop.
   */
  turnTier(): 0 | 1 | 2 {
    const age = Date.now() - this.createdAt;
    if (age >= LONG_TURN_MS || this.emittedEvents >= 1_800 || this.isNearBudget()) return 2;
    if (age >= MEDIUM_TURN_MS || this.emittedEvents >= 720) return 1;
    return 0;
  }

  effectiveFlushMs(): number {
    if (this.flushMs === 0) return 0;
    const tier = this.turnTier();
    if (tier === 2) return Math.max(this.flushMs, 550);
    if (tier === 1) return Math.max(this.flushMs, 320);
    return this.flushMs;
  }

  /** Return the animated blue inner-ring GIF key when uploaded and below safety watermark, or a static fallback icon. */
  runningIcon(fallbackIcon: string): string {
    if (!this.spinnerKey || this.emittedEvents >= this.maxTurnEvents * 0.55 || this.streamDegraded) {
      return fallbackIcon;
    }
    return this.spinnerKey;
  }

  /** Dynamically attach or update the session workspace cwd and refresh any in-flight tool titles. */
  setCwd(cwd?: string) {
    const clean = typeof cwd === "string" ? cwd.trim() : "";
    if (!clean || clean === this.cwd) return;
    this.cwd = clean;
    if (this.streamDegraded || this.broken || this.finished) return;
    let updated = false;
    for (const [id, entry] of this.knownTools.entries()) {
      if (entry.settled || entry.rolled || entry.repeated) continue;
      const nextTitle = cotToolTitle(entry.name, entry.args, { cwd: this.cwd });
      if (nextTitle !== entry.title) {
        entry.title = nextTitle;
        this.enqueueEvent(
          cotEvent("TOOL_CALL_START", {
            toolCallId: id,
            icon: entry.icon,
            title: nextTitle,
            toolCallName: entry.name,
          }),
        );
        updated = true;
      }
    }
    if (updated) this.scheduleFlush(0);
  }

  /** Dynamically attach the uploaded spinner.gif img_key and upgrade any running icons in place. */
  setSpinnerKey(key?: string) {
    const clean = typeof key === "string" ? key.trim() : "";
    if (!clean || clean === this.spinnerKey) return;
    this.spinnerKey = clean;
    if (this.streamDegraded || this.broken || this.finished) return;
    if (this.emittedEvents >= this.maxTurnEvents * 0.55) return;
    let updated = false;
    for (const [id, entry] of this.knownTools.entries()) {
      if (entry.settled || entry.rolled || entry.repeated || entry.icon === clean) continue;
      entry.icon = clean;
      this.enqueueEvent(
        cotEvent("TOOL_CALL_START", {
          toolCallId: id,
          icon: clean,
          title: entry.title,
          toolCallName: entry.name,
        }),
      );
      updated = true;
    }
    if (updated) this.scheduleFlush(0);
  }

  /** Whether this CoT message has emitted zero visible thinking/tool/note events so far. */
  isEmptyPlaceholder(): boolean {
    return !this.hasVisibleEvents && !this.activeThought?.raw.trim();
  }

  isNearBudget(): boolean {
    return (
      this.emittedBytes >= this.maxTurnBytes * COMPACT_WATERMARK_RATIO ||
      this.emittedEvents >= this.maxTurnEvents * COMPACT_WATERMARK_RATIO
    );
  }

  canAcceptEvent(byteLen: number, terminal = false): boolean {
    if (terminal) return true;
    const reserveBytes = Math.min(RESERVED_TERMINAL_BYTES, Math.floor(this.maxTurnBytes * 0.25));
    const reserveEvents = Math.min(RESERVED_TERMINAL_EVENTS, Math.max(4, Math.floor(this.maxTurnEvents * 0.25)));
    const maxBytes = this.maxTurnBytes - reserveBytes;
    const maxEvents = this.maxTurnEvents - reserveEvents;
    return this.emittedBytes + byteLen <= maxBytes && this.emittedEvents + 1 <= maxEvents;
  }

  /** Start opening the native CoT message immediately (or adopt an existing handle). */
  start() {
    if (this.createFailed || this.discarded || this.finished) return;
    if (!this.opening) {
      if (this.handle) {
        this.opening = Promise.resolve(this.handle);
      } else {
        this.opening = Promise.resolve()
          .then(() =>
            this.openApi.createMessageCot(this.chatId, {
              ...(this.replyTo ? { replyTo: this.replyTo } : {}),
              inThread: this.inThread,
              hidden: this.hidden,
              enableBadge: false,
              updateFeedRank: false,
            }),
          )
          .then((handle) => {
            this.handle = handle;
            if (!this.discarded && !this.createFailed) {
              this.onOpened?.(handle);
            }
            return handle;
          })
          .catch((error) => {
            this.createFailed = true;
            this.broken = true;
            this.streamDegraded = true;
            this.clearFlushTimer();
            this.pendingEvents.length = 0;
            this.onFailure?.(error);
            return null;
          });
        this.enqueueEvent(
          cotEvent("RUN_STARTED", {
            threadId: this.chatId,
            runId: this.runId,
            input: {
              statusText: {
                running: { zh_cn: "正在分析请求…", en_us: "Analyzing..." },
                thinking: { zh_cn: "正在深度思考…", en_us: "Thinking..." },
                paused: { zh_cn: "等待确认…", en_us: "Awaiting confirmation..." },
                interrupted: { zh_cn: "已停止生成", en_us: "Stopped" },
                error: { zh_cn: "执行未完成", en_us: "Execution failed" },
              },
            },
          }),
          true,
        );
        this.scheduleFlush(0);
      }
    }
  }

  clearFlushTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  enqueueEvent(event: { event_type: string; content: string; timestamp: string }, terminal = false): boolean {
    if (this.discarded || this.createFailed) return false;
    if ((this.streamDegraded || this.finished) && !terminal) return false;
    // A thought is still being translated. Park whatever follows it (usually the tool that closed
    // it) until `REASONING_MESSAGE_END` is in front of them. Reasoning spans for that thought insert
    // themselves before its anchor; everything else keeps arrival order.
    if (!this.gateBypass && this.gateDepth > 0) {
      const item = { event, terminal };
      const anchor = this.routeToHeld;
      if (anchor && anchor !== 'end') {
        const index = this.heldEvents.indexOf(anchor);
        if (index >= 0) this.heldEvents.splice(index, 0, item);
        else this.heldEvents.push(item);
      } else {
        this.heldEvents.push(item);
      }
      return true;
    }
    const bytes = Buffer.byteLength(event.content, "utf8");
    // **Overwrite-semantics events coalesce while still queued.** A tool's START (title/icon) and
    // RESULT (drawer panel) are replace-in-place on the client: when args stream in, one tool sends
    // 2–3 START refinements and several RESULT rewrites inside a single flush window, and every
    // superseded copy is an event the reader never sees but the turn budget and the client's replay
    // both pay for. Replace the queued copy instead of appending. Append-semantics events
    // (REASONING/TEXT content, ARGS deltas) must NEVER be deduped — their deltas concatenate.
    if (!terminal && (event.event_type === "TOOL_CALL_START" || event.event_type === "TOOL_CALL_CHUNK" || event.event_type === "TOOL_CALL_RESULT")) {
      let key: string | undefined;
      try {
        const parsed = JSON.parse(event.content);
        const id = event.event_type === "TOOL_CALL_RESULT" ? parsed?.messageId : parsed?.toolCallId;
        if (typeof id === "string" && id) key = `${event.event_type}|${id}`;
      } catch {
        // Unparseable content is pushed as-is; the server will say what it thinks.
      }
      if (key) {
        for (let i = this.pendingEvents.length - 1; i >= 0; i -= 1) {
          const queued = this.pendingEvents[i];
          if (queued.event_type !== event.event_type) continue;
          try {
            const parsed = JSON.parse(queued.content);
            const qid = queued.event_type === "TOOL_CALL_RESULT" ? parsed?.messageId : parsed?.toolCallId;
            if (`${queued.event_type}|${qid}` === key) {
              // A CHUNK's delta APPENDS on the client (it expands to START+ARGS+END), so two
              // queued chunks for one tool are not replaceable — only a delta-free refinement
              // (title/icon refresh) may overwrite a delta-free predecessor. Anything else keeps
              // append order.
              if (event.event_type === "TOOL_CALL_CHUNK") {
                const queuedHasDelta = typeof parsed?.delta === "string" && parsed.delta.length > 0;
                const eventHasDelta = (() => {
                  try {
                    const p = JSON.parse(event.content);
                    return typeof p?.delta === "string" && p.delta.length > 0;
                  } catch {
                    return true;
                  }
                })();
                if (queuedHasDelta || eventHasDelta) continue;
              }
              const delta = bytes - Buffer.byteLength(queued.content, "utf8");
              // A growing replacement still answers to the budget: check the difference, so a
              // RESULT that keeps gaining text cannot walk past the watermark unchecked.
              if (delta > 0 && !this.canAcceptEvent(delta, false)) return false;
              this.emittedBytes += delta;
              this.pendingEvents[i] = event;
              return true;
            }
          } catch {
            // Skip an unparseable queued row rather than guess at its identity.
          }
        }
      }
    }
    if (!this.canAcceptEvent(bytes, terminal)) {
      if (!this.budgetNoticeSent) {
        this.budgetNoticeSent = true;
        this.log?.warn?.("CoT reached per-turn safety budget watermark; shedding intermediate events", {
          chatId: this.chatId,
          cotId: this.handle?.cotId,
          emittedEvents: this.emittedEvents,
          emittedBytes: this.emittedBytes,
        });
        const notice = cotEvent("ACTIVITY_SNAPSHOT", {
          messageId: "act-budget-cap",
          activityType: "思维链体积保护",
          content: "本轮思考与工具输出已达安全容量上限，后续过程已精简以确保消息稳定送达。",
        });
        this.emittedEvents += 1;
        this.emittedBytes += Buffer.byteLength(notice.content, "utf8");
        this.pendingEvents.push(notice);
      }
      return false;
    }
    this.emittedEvents += 1;
    this.emittedBytes += bytes;
    this.pendingEvents.push(event);
    return true;
  }

  /**
   * Emit a complete reasoning block outside tool groups (concatenates across 4KB frames losslessly).
   * A single-frame block goes out as one `REASONING_MESSAGE_CHUNK` — the client expands it into
   * start+content+end itself, so a short phase heading costs one event instead of three.
   */
  emitReasoningBlock(messageId: string, text: string, terminal = false): boolean {
    const parts = splitTextByJsonByteBudget(text, SAFE_TOOL_VOLUME_BODY_BYTES);
    if (parts.length === 0) return false;
    if (parts.length === 1) {
      return this.enqueueEvent(
        cotEvent("REASONING_MESSAGE_CHUNK", {
          messageId,
          role: "reasoning",
          delta: parts[0],
        }),
        terminal,
      );
    }
    if (
      !this.enqueueEvent(
        cotEvent("REASONING_MESSAGE_START", {
          messageId,
          role: "reasoning",
        }),
        terminal,
      )
    ) {
      return false;
    }
    for (const part of parts) {
      if (
        !this.enqueueEvent(
          cotEvent("REASONING_MESSAGE_CONTENT", {
            messageId,
            delta: part,
          }),
          terminal,
        )
      ) {
        break;
      }
    }
    this.enqueueEvent(cotEvent("REASONING_MESSAGE_END", { messageId }), terminal);
    return true;
  }

  /**
   * Stream thinking deltas directly into `REASONING_MESSAGE_*` OUTSIDE tool groups with zero truncation.
   * Feishu's client reducer concatenates `REASONING_MESSAGE_CONTENT` (`+=`) under the same `messageId`
   * seamlessly across any number of 3.6KB frames, and subsequent `TOOL_CALL_*` items automatically
   * fold into a clean `已调用 N 次工具` group right beneath this thought block.
   */
  flushActiveThoughtDelta(terminal = false) {
    const thought = this.activeThought;
    if (!thought) return;
    this.flushThoughtDisplay(thought, terminal);
  }

  /**
   * Push whatever of this thought is allowed on the wire.
   *
   * Without a translator that is the original reasoning. With one, it is only the Chinese (or the
   * original span we deliberately passed through). Untranslated English stays in `pending` and must
   * not leak into `REASONING_MESSAGE_CONTENT`.
   */
  flushThoughtDisplay(thought: ActiveThoughtState, terminal = false) {
    if (!thought) return;
    const translated = Boolean(this.translator);
    const source = translated ? thought.display : thought.raw;
    if (!source?.trim()) return;

    if (!thought.opened) {
      if (
        !this.enqueueEvent(
          cotEvent("REASONING_MESSAGE_START", {
            messageId: thought.id,
            role: "reasoning",
          }),
          terminal,
        )
      ) {
        return;
      }
      thought.opened = true;
      if (!thought.counted) {
        thought.counted = true;
        this.thoughtCount += 1;
      }
    }

    const offset = translated ? thought.pushedDisplayOffset : thought.pushedRawOffset;
    if (source.length > offset) {
      const slice = source.slice(offset);
      if (translated) thought.pushedDisplayOffset = source.length;
      else thought.pushedRawOffset = source.length;
      if (slice) {
        const parts = splitTextByJsonByteBudget(slice, SAFE_TOOL_VOLUME_BODY_BYTES);
        for (const part of parts) {
          if (
            !this.enqueueEvent(
              cotEvent("REASONING_MESSAGE_CONTENT", {
                messageId: thought.id,
                delta: part,
              }),
              terminal,
            )
          ) {
            break;
          }
        }
      }
    }

    // Dynamically update collapsed CoT top-bar `statusText.thinking` with the live extracted thought
    // topic (`正在思考 · <topic>`) so the reader sees real-time progress without expanding CoT!
    // Tier 2 slows the ticker rather than stopping it — a silent collapsed header on a long turn is
    // indistinguishable from a stuck one.
    if (!terminal && !this.finished) {
      const now = Date.now();
      const tickerGapMs = this.turnTier() >= 2 ? 4_000 : 1_200;
      if (!thought.lastTickerAt || now - thought.lastTickerAt >= tickerGapMs) {
        const rawTitle = extractThinkingTitle(source);
        const cleanTopic = clampDisplayColumns(
          rawTitle.replace(/[`*_~[\]()]/g, "").trim(),
          44,
        );
        if (cleanTopic && cleanTopic !== thought.lastTickerTitle) {
          thought.lastTickerTitle = cleanTopic;
          thought.lastTickerAt = now;
          this.enqueueEvent(
            cotEvent("RUN_STARTED", {
              threadId: this.chatId,
              runId: this.runId,
              input: {
                statusText: {
                  thinking: {
                    zh_cn: `正在思考 · ${cleanTopic}`,
                    en_us: `Thinking · ${cleanTopic}`,
                  },
                },
              },
            }),
            false,
          );
        }
      }
    }
  }

  /** Close the active reasoning block cleanly so the tools that follow group together underneath it. */
  closeActiveThought(terminal = false) {
    const thought = this.activeThought;
    if (!thought) return;
    if (!thought.raw.trim() && !thought.display?.trim()) {
      this.activeThought = undefined;
      return;
    }
    if (this.translator) {
      this.feedThought(thought);
      this.activeThought = undefined;
      this.translator.seal(thought, terminal);
      return;
    }
    if (!thought.raw.trim()) {
      this.activeThought = undefined;
      return;
    }

    this.flushActiveThoughtDelta(terminal);
    if (thought.opened) {
      this.enqueueEvent(
        cotEvent("REASONING_MESSAGE_END", {
          messageId: thought.id,
        }),
        terminal,
      );
    }
    this.activeThought = undefined;
  }

  hasUnpushedThoughtDelta(): boolean {
    const t = this.activeThought;
    if (!t) return false;
    if (this.translator) {
      if (!t.display?.trim()) return false;
      if (!t.opened) return true;
      return t.pushedDisplayOffset < t.display.length;
    }
    if (!t.raw.trim()) return false;
    if (!t.opened) return true;
    return t.pushedRawOffset < t.raw.length;
  }

  /**
   * Move events that waited out a thought translation onto the real queue, anchors first becoming
   * `REASONING_MESSAGE_END`. Called only once the gate depth is back to zero, so every sealed thought
   * in this burst is already in order.
   */
  releaseHeldEvents() {
    const items = this.heldEvents.splice(0);
    this.gateBypass = true;
    try {
      for (const item of items) {
        if (item?.kind === 'anchor') {
          const thought = item.thought as ActiveThoughtState | undefined;
          if (thought?.opened) {
            this.enqueueEvent(cotEvent('REASONING_MESSAGE_END', { messageId: thought.id }), item.terminal === true);
          }
          continue;
        }
        this.enqueueEvent(item.event, item.terminal === true);
      }
    } finally {
      this.gateBypass = false;
    }
    if (!this.finishing && !this.finished && !this.discarded && !this.streamDegraded) this.scheduleFlush(0);
  }

  /** Hand the source characters `appendReasoning` just committed to the translator, if one is on. */
  feedThought(thought: ActiveThoughtState | undefined) {
    if (!this.translator || !thought) return;
    if (thought.fed > thought.raw.length) thought.fed = thought.raw.length;
    const fresh = thought.raw.slice(thought.fed);
    if (!fresh) return;
    thought.fed = thought.raw.length;
    this.translator.push(thought, fresh);
  }

  scheduleFlush(delayMs?: number) {
    if (this.streamDegraded || this.broken || this.finished) return;
    let waitMs = delayMs !== undefined ? delayMs : this.effectiveFlushMs();
    // Enforce minimum spacing between consecutive AppendCOTEvents PUTs in live mode (`flushMs > 0`)
    // so parallel tool bursts coalesce into one batch instead of triggering Feishu's per-cot_id lock
    // ("This operation triggers the frequency limit, ext=AppendCOTEvents: request is processing, please retry").
    if (this.flushMs > 0 && this.lastWriteCompletedAt > 0 && !(delayMs === 0 && this.stoppingNoted)) {
      const minGapMs = Math.max(260, this.effectiveFlushMs());
      const sinceLast = Date.now() - this.lastWriteCompletedAt;
      if (sinceLast < minGapMs) {
        waitMs = Math.max(waitMs, minGapMs - sinceLast);
      }
    }
    if (waitMs <= 0) {
      this.clearFlushTimer();
      this.startDrainLoop();
      return;
    }
    if (this.flushTimer || this.draining) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.startDrainLoop();
    }, waitMs);
    this.flushTimer.unref?.();
  }

  async writeBatchWithRetry(handle: { cotId: string; messageId: string }, batch: any[], maxRetries = 3) {
    const backoffs = [500, 1_300, 3_000];
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.openApi.writeMessageCot({
          cotId: handle.cotId,
          messageId: handle.messageId,
          events: batch,
        });
        this.lastWriteCompletedAt = Date.now();
        return;
      } catch (error) {
        const ambiguous = isAmbiguousCotError(error);
        if (this.discarded || attempt >= maxRetries || !isTransientCotError(error) || (ambiguous && attempt >= 1)) {
          // Already resent once after a write whose outcome was unknown: drop it rather than risk
          // a third copy. The drain loop must not put it back either (`cotAmbiguous`).
          if (ambiguous && attempt >= 1) (error as any).cotAmbiguous = true;
          throw error;
        }
        await new Promise((r) => setTimeout(r, backoffs[attempt] ?? 3_000));
        if (this.discarded) return;
      }
    }
  }

  async completeWithRetry(handle: { cotId: string; messageId: string }, reason: "done" | "error" | "timeout"): Promise<boolean> {
    if (typeof this.openApi?.completeMessageCot !== "function") return true;
    const backoffs = [400, 1_200, 3_000, 6_000];
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.openApi.completeMessageCot({
          cotId: handle.cotId,
          messageId: handle.messageId,
          reason,
        });
        return true;
      } catch (error) {
        if (this.discarded) return false;
        if (attempt >= backoffs.length || !isTransientCotError(error)) {
          this.log?.warn?.("completeMessageCot failed permanently", {
            chatId: this.chatId,
            cotId: handle.cotId,
            messageId: handle.messageId,
            reason,
            attempts: attempt + 1,
            error: String((error as any)?.message ?? error),
          });
          this.onCompleteFailed?.(error, handle);
          return false;
        }
        await new Promise((r) => setTimeout(r, backoffs[attempt]));
      }
    }
  }

  startDrainLoop() {
    if (this.streamDegraded || this.broken || this.draining) return;
    this.draining = true;
    this.chain = this.chain
      .then(async () => {
        let drainFailed = false;
        try {
          const handle = await this.opening;
          if (!handle || this.createFailed || this.streamDegraded) {
            this.pendingEvents.length = 0;
            return;
          }
          while (!this.streamDegraded && !this.discarded) {
            if (!this.finished) {
              this.flushActiveThoughtDelta(false);
            }
            if (this.pendingEvents.length === 0) break;
            const batch = this.pendingEvents.splice(0, MAX_EVENTS_PER_WRITE);
            try {
              await this.writeBatchWithRetry(handle, batch);
            } catch (batchErr) {
              drainFailed = true;
              if (!this.discarded && !this.finished && isTransientCotError(batchErr) && !(batchErr as any)?.cotAmbiguous) {
                this.pendingEvents.unshift(...batch);
              }
              throw batchErr;
            }
          }
        } finally {
          this.draining = false;
          if (
            !drainFailed &&
            !this.streamDegraded &&
            !this.broken &&
            !this.finished &&
            (this.pendingEvents.length > 0 || this.hasUnpushedThoughtDelta())
          ) {
            this.scheduleFlush(this.effectiveFlushMs());
          }
        }
      })
      .catch((error) => {
        this.draining = false;
        if (!this.discarded && !this.finished && isTransientCotError(error)) {
          // A prolonged Wi-Fi / DNS outage (e.g. 25s ENOTFOUND) or transient server lock must NOT
          // permanently kill a 90-minute turn's CoT: back off and resume once connectivity returns.
          this.scheduleFlush(3_000);
          return;
        }
        this.streamDegraded = true;
        this.broken = !this.handle;
        this.clearFlushTimer();
        this.pendingEvents.length = 0;
        this.log?.warn?.("mid-turn CoT event write failed; degrading live stream while retaining handle for terminal close", {
          chatId: this.chatId,
          cotId: this.handle?.cotId,
          error: String((error as any)?.message ?? error),
        });
        this.onFailure?.(error);
      });
  }

  ensureActiveThought(): ActiveThoughtState {
    if (!this.activeThought) {
      this.thoughtSeq += 1;
      this.activeThought = {
        id: `think-${this.thoughtSeq}`,
        startedAt: Date.now(),
        raw: "",
        opened: false,
        counted: false,
        pushedRawOffset: 0,
        display: "",
        pushedDisplayOffset: 0,
        fed: 0,
        pending: "",
        lastTickerTitle: "",
        lastTickerAt: 0,
      };
    }
    return this.activeThought;
  }

  appendReasoning(delta: string, breakParagraph = false) {
    if (this.streamDegraded || this.broken || this.finished || this.finishing || !delta) return;
    const cleaned = cleanCotMarkdown(delta);
    if (!cleaned) return;
    // A thought ends the read-only run: the group settles before the reasoning block opens.
    this.closeRollupGroup();
    this.closeRepeatGroup();
    this.resetPhaseCount();
    this.start();
    if (!this.activeThought && !cleaned.trim()) return;
    this.hasVisibleEvents = true;

    if (breakParagraph && this.activeThought) {
      this.closeActiveThought();
    }

    const current = this.ensureActiveThought();
    const prevLen = current.raw.length;
    current.raw += cleaned;

    if (current.raw.length >= TOPIC_SPLIT_MIN_CHARS) {
      const scanFrom = Math.max(TOPIC_SPLIT_MIN_CHARS - 32, prevLen - 4);
      const tailSlice = current.raw.slice(scanFrom);
      const headingBreak = /\n(?=#{1,4}\s+\S|\*\*[^*\n]{4,56}\*\*\s*\n)/.exec(tailSlice);
      if (headingBreak && headingBreak.index >= 0) {
        const splitAt = scanFrom + headingBreak.index;
        const nextSection = current.raw.slice(splitAt + 1);
        if (nextSection.trim().length > 0 && extractThinkingTitle(nextSection)) {
          current.raw = current.raw.slice(0, splitAt);
          this.feedThought(current);
          this.closeActiveThought();
          const next = this.ensureActiveThought();
          next.raw = nextSection;
          this.feedThought(next);
          if (!this.translator) this.scheduleFlush(0);
          return;
        }
      }
    }

    this.feedThought(current);
    if (!this.translator) this.scheduleFlush();
  }

  noteAnswering() {
    if (this.streamDegraded || this.broken || this.finished) return;
    const hadThought = Boolean(this.activeThought);
    if (hadThought) {
      this.closeActiveThought();
    }
    if (this.isEmptyPlaceholder()) {
      return;
    }
    if (!this.answeringNoted) {
      this.answeringNoted = true;
      this.enqueueEvent(
        cotEvent("RUN_STARTED", {
          threadId: this.chatId,
          runId: this.runId,
          input: {
            statusText: {
              running: { zh_cn: "正在整理回复…", en_us: "Composing reply..." },
              thinking: { zh_cn: "正在整理回复…", en_us: "Composing reply..." },
            },
          },
        }),
        false,
      );
      this.scheduleFlush(0);
      return;
    }
    if (hadThought) {
      this.scheduleFlush(0);
    }
  }

  appendIntermediateText(markdown: string) {
    if (this.streamDegraded || this.broken || this.finished) return;
    const cleaned = cleanCotMarkdown(markdown).trim();
    if (!cleaned) return;
    this.closeRollupGroup();
    this.closeRepeatGroup();
    this.resetPhaseCount();
    this.start();
    this.hasVisibleEvents = true;
    this.closeActiveThought();

    this.noteCount += 1;
    const id = `note-${this.noteCount}`;
    if (this.emitReasoningBlock(id, cleaned, false)) {
      this.scheduleFlush(0);
    }
  }

  /**
   * The plan as the client's native step checklist: one `step` block whose rows update in place
   * (`✓ done` / `● running`), fed by STEP_STARTED / STEP_FINISHED keyed by `stepId`. Compared with
   * the old pseudo-tool row this costs one event per status change (no RESULT rewrite, no spinner
   * repaint), never counts toward 「已调用 N 次工具」, and splits a long tool run into readable
   * phases. The checklist block keeps its first-seen position; rows inside it re-render on every
   * step event.
   */
  emitTodoPlan(_allowSpinning = true, terminal = false): boolean {
    const items = this.latestTodos;
    if (!Array.isArray(items) || items.length === 0) return false;

    const fingerprint = JSON.stringify(items.map((item) => [item.name, item.status]));
    if (fingerprint === this.lastTodoFingerprint) return false;
    const previous = this.lastTodoStatuses;
    this.lastTodoFingerprint = fingerprint;
    this.lastTodoStatuses = items.map((item) => item.status);
    this.todoPlanOpened = true;

    let emitted = false;
    for (const [index, item] of items.entries()) {
      const stepId = `plan-${index + 1}`;
      const name = clampDisplayColumns(item.name, 46);
      const was = previous?.[index];
      // Re-emitting an unchanged row is free on the client but spends our event budget; only a
      // status transition (or the first sight of a row) is worth an event. A renamed row re-states
      // its current status so the checklist text stays honest.
      const renamed = this.lastTodoNames?.[index] !== name;
      if (item.status === "done") {
        if (was === "done" && !renamed) continue;
        emitted =
          this.enqueueEvent(cotEvent("STEP_FINISHED", { stepId, stepName: name }), terminal) || emitted;
      } else {
        if (was === item.status && !renamed) continue;
        emitted =
          this.enqueueEvent(cotEvent("STEP_STARTED", { stepId, stepName: name }), terminal) || emitted;
      }
    }
    this.lastTodoNames = items.map((item) => clampDisplayColumns(item.name, 46));
    return emitted;
  }

  syncTodos(todos: Array<{ content?: string; status?: string }>) {
    if (this.streamDegraded || this.broken || this.finished || !Array.isArray(todos) || todos.length === 0) return;
    const normalized: Array<{ name: string; status: "done" | "in_progress" | "pending" }> = [];
    for (const todo of todos) {
      const name = cleanCotMarkdown(todo?.content ?? "").replace(/\s+/g, " ").trim();
      if (!name) continue;
      const rawStatus = String(todo?.status ?? "pending").toLowerCase();
      if (rawStatus === "cancelled") continue;
      const status =
        rawStatus === "completed" || rawStatus === "done"
          ? "done"
          : rawStatus === "in_progress" || rawStatus === "running"
            ? "in_progress"
            : "pending";
      normalized.push({ name, status });
    }
    if (normalized.length === 0) return;

    this.start();
    this.closeActiveThought();
    this.latestTodos = normalized;
    if (this.emitTodoPlan(true, false)) {
      this.closeRepeatGroup();
      this.resetPhaseCount();
      this.hasVisibleEvents = true;
      this.scheduleFlush(0);
    }
  }

  /**
   * Whether a tool may fold into the batch rollup row. Kind-based, decided at start — duration is
   * unknowable up front. Only plainly read-only work rolls; everything else keeps its own row.
   */
  isRollableTool(name: string, args?: any): boolean {
    const lower = name.toLowerCase();
    if (ROLLUP_KIND_TOOLS.has(lower)) return true;
    if (SHELL_TOOLS.has(lower)) {
      const cmd = String(args?.command ?? args?.cmd ?? "");
      // Command chains, substitutions and redirects may hide a write behind a read-only head.
      if (/[;&>]|\$\(|`/.test(cmd)) return false;
      // A plain pipeline rolls only when EVERY stage is read-only (grep … | head -10 is the shape
      // hundreds of these turns actually send).
      return cmd.split("|").every((stage) => ROLLUP_SHELL_PREFIX.test(stage));
    }
    return false;
  }

  /** Close the open rollup group: a thought, a non-rollable tool or an error ends the run. */
  closeRollupGroup(terminal = false) {
    const group = this.rollupGroup;
    if (!group) return;
    this.rollupGroup = undefined;
    this.publishRollupClose(group, terminal);
  }

  publishRollupClose(group: NonNullable<typeof this.rollupGroup>, terminal = false) {
    if (!group.count) return;
    const title = group.count === 1 ? group.pendingTitle : `批量查看 · 已执行 ${group.count} 次`;
    this.enqueueEvent(
      cotEvent("TOOL_CALL_START", {
        toolCallId: group.id,
        icon: "folder_outlined",
        title,
        toolCallName: "batch_read",
      }),
      terminal,
    );
    if (!group.completed) return;
    this.enqueueEvent(
      cotEvent("TOOL_CALL_RESULT", {
        messageId: `result-${group.id}`,
        toolCallId: group.id,
        role: "tool",
        content: this.rollupDrawerContent(group),
      }),
      terminal,
    );
  }

  /**
   * Count one tool toward the phase separator. The client's folding rule is purely positional —
   * consecutive tool_call blocks merge, any other block breaks — so a periodic activity row is
   * enough to keep a 100-tool run readable even when the engine streams no thoughts (Claude's
   * omitted thinking) and the model never writes a plan. The row names what the stretch was
   * (dominant tool kind + where), updates in place while the stretch continues, and never counts
   * as tool work. Real phase signals (a thought, a note, a plan row) reset the counter: they
   * already split the group, so a separator right after them would be noise.
   */
  notePhaseTool(name: string, args?: any) {
    this.toolsSincePhase += 1;
    const lower = name.toLowerCase();
    if (THINK_KIND_TOOLS.has(lower)) return;
    if (this.toolsSincePhase < PHASE_SPLIT_TOOLS) return;
    const now = Date.now();
    if (now - this.lastPhaseAt < PHASE_SPLIT_MIN_GAP_MS) return;
    if (this.isNearBudget()) return;
    this.toolsSincePhase = 0;
    this.lastPhaseAt = now;
    this.phaseSeq += 1;
    // Close any open fold group first: the activity row must land BETWEEN tool blocks, and the
    // group's settled title/drawer is the honest summary of the stretch it names.
    this.closeRollupGroup();
    const closedRepeat = this.repeatGroup;
    if (closedRepeat) {
      this.lastPhaseRepeat = {
        label: toolLabelOf(closedRepeat.name),
        target: mcpTargetOf(closedRepeat.name, this.knownTools.get(closedRepeat.id)?.args),
        count: closedRepeat.count,
      };
    }
    this.closeRepeatGroup();
    const label = toolLabelOf(name);
    const place = this.phasePlaceOf(args);
    const activityType = place ? `阶段 · ${label} · ${place}` : `阶段 · ${label}`;
    this.lastPhaseLabel = activityType;
    this.enqueueEvent(
      cotEvent("ACTIVITY_SNAPSHOT", {
        messageId: `phase-${this.phaseSeq}`,
        activityType,
        content: this.phaseContent(),
      }),
    );
    this.scheduleFlush(0);
  }

  /**
   * The phase row's body names what the stretch actually was, not the mechanism. A run of one
   * repeated tool says so with its count and target (the ×N row above already collapsed the
   * noise); a mixed stretch needs only the activity title.
   */
  phaseContent(): string {
    const repeated = this.lastPhaseRepeat;
    this.lastPhaseRepeat = undefined;
    if (repeated && repeated.count >= 5) {
      const subject = repeated.target ? `${repeated.label} \`${repeated.target}\`` : repeated.label;
      return `连续调用 ${subject} ${repeated.count} 次。`;
    }
    return "";
  }

  /** Where the stretch works: the tool's own cwd (codex commands carry it), else the session cwd. */
  phasePlaceOf(args?: any): string {
    const raw = String(args?.cwd ?? this.cwd ?? "").trim();
    if (!raw) return "";
    const seg = raw.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
    return clampDisplayColumns(seg, 24);
  }

  /** A real phase signal landed (thought/note/plan): it splits the group itself; restart the count. */
  resetPhaseCount() {
    this.toolsSincePhase = 0;
    this.lastPhaseRepeat = undefined;
  }

  /**
   * One drawer line for a folded call. The title is Markdown with inline code spans; clamping it
   * for length can cut a span in half, and an unbalanced backtick then swallows the NEXT line's
   * text as code (verified live: 17 greps rendered as one merged run-on paragraph). Strip the
   * markup instead — the drawer is a plain-text ledger, monospace styling buys nothing here.
   */
  foldDrawerLine(title: string, summary: string, error?: boolean): { title: string; summary: string; error?: boolean } {
    const plain = (raw: string) => cleanCotMarkdown(String(raw ?? '')).replace(/`/g, '').replace(/\s+/g, ' ').trim();
    return { title: clampDisplayColumns(plain(title), 72), summary: clampDisplayColumns(plain(summary), 40), ...(error ? { error: true } : {}) };
  }

  /**
   * The group drawer: the last few commands as a fenced plain-text block — one call per line,
   * hard line breaks on every client. Plain `type:"text"` Markdown collapses single newlines into
   * spaces (the run-on wall the first live ×N drawer showed); a fence keeps the ledger shape and
   * gives desktop/mobile the copy button for free.
   */
  foldDrawerText(omitted: number, tail: Array<{ title: string; summary: string; error?: boolean }>, emptyText: string): any {
    const shown = tail.length > REPEAT_DRAWER_TAIL ? tail.slice(-REPEAT_DRAWER_TAIL) : tail;
    const lines = shown.map((row) => `${row.error ? "✗" : "·"} ${row.title}${row.summary ? ` — ${row.summary}` : ""}`);
    const head = omitted > 0 ? `… 前 ${omitted} 次已省略 …\n` : "";
    const body = cleanCotMarkdown(`${head}${lines.join("\n")}`);
    if (!body) return { type: "text", text: emptyText };
    return { type: "text", text: fencedCodeMarkdown(body, 'plaintext') };
  }

  /** The group drawer: the last few commands, one line each — the run's shape at a glance. */
  rollupDrawerContent(group: { completed: number; tail: Array<{ title: string; summary: string; error?: boolean }> }): any {
    return this.foldDrawerText(group.completed - group.tail.length, group.tail, '批量查看完成');
  }

  /**
   * Close the open repeat run: a different tool, a thought, an error or the turn's end settles the
   * ×N row with its final count and the tail drawer. The first call's own row IS the group row, so
   * closing only rewrites the title — no second row ever appears for the same run.
   */
  closeRepeatGroup(terminal = false) {
    const group = this.repeatGroup;
    if (!group) return;
    this.repeatGroup = undefined;
    if (!terminal && group.count > 1 && group.settledCount < group.count) this.pendingClosedRepeats.add(group);
    this.publishRepeatClose(group, terminal);
  }

  publishRepeatClose(group: NonNullable<typeof this.repeatGroup>, terminal = false, turnEnded = terminal) {
    const base = group.firstTitle;
    const errSuffix = group.errors > 0 ? ` · ${group.errors} 次失败` : '';
    // A singleton run keeps exactly the title a plain tool row would have — folding must not be
    // visible until the second call actually lands.
    const title = group.count >= REPEAT_MIN_CALLS ? `${base} · ×${group.count}${errSuffix}` : base;
    // The run's root entry mirrors the row, so a late finish/refinement comparing against it sees
    // the counted title and does not strip the ×N back off.
    const root = this.knownTools.get(group.id);
    if (root) root.title = title;
    this.enqueueEvent(
      cotEvent("TOOL_CALL_START", {
        toolCallId: group.id,
        icon: group.icon,
        title,
        toolCallName: group.name,
      }),
      terminal,
    );
    if (group.count >= REPEAT_MIN_CALLS) {
      // A slot still holding the running placeholder at close means the call never reported back
      // (turn ended mid-call). Say so — a frozen 「运行中」 on a settled row is a lie.
      if (turnEnded) for (const row of group.tail) {
        if (row.pending) {
          row.summary = '未返回（回合已结束）';
          row.pending = false;
        }
      }
      this.enqueueEvent(
        cotEvent("TOOL_CALL_RESULT", {
          messageId: `repeat-${group.id}`,
          toolCallId: group.id,
          role: "tool",
          content: this.repeatDrawerContent(group),
        }),
        terminal,
      );
    }
  }

  /** The repeat drawer: one line per settled call (duration + summary), in call order. */
  repeatDrawerContent(group: { settledCount: number; tail: Array<{ title: string; summary: string; error?: boolean; pending?: boolean }> }): any {
    const entries = group.tail.filter(row => !row.pending);
    const shown = entries.slice(-REPEAT_DRAWER_TAIL);
    const omitted = entries.length - shown.length;
    return this.foldDrawerText(omitted, shown, '执行完成');
  }

  /** The running title for a repeat row: the latest call's own title plus the ×N counter. */
  repeatRunningTitle(group: { count: number; pendingTitle?: string; name: string }): string {
    const base = clampInlineMarkdownTitle(group.pendingTitle ?? toolLabelOf(group.name), 56);
    return group.count >= REPEAT_MIN_CALLS ? `${base} · ×${group.count}` : base;
  }

  /** Fold one read-only tool into the open group (or open one). Emits at most one throttled title write. */
  rollToolIntoGroup(id: string, name: string, args: any, title: string) {
    if (!this.rollupGroup) {
      this.rollupSeq += 1;
      this.rollupGroup = { id: `rollup-${this.rollupSeq}`, count: 0, completed: 0, nextSlot: 0, tail: [], lastTitleWriteAt: 0 };
    }
    const group = this.rollupGroup;
    this.knownTools.set(id, {
      name,
      argsJson: "",
      args,
      title,
      icon: "folder_outlined",
      startedAt: Date.now(),
      settled: false,
      rolled: true,
      batch: group,
      slot: group.nextSlot++,
      progressCount: 0,
    });
    if (this.isRollableTool(name, args)) this.confirmRollup(group, title);
  }

  confirmRollup(group: NonNullable<typeof this.rollupGroup>, title: string) {
    group.count += 1;
    group.pendingTitle = title;
    const now = Date.now();
    if (group.count === 1 || now - group.lastTitleWriteAt >= 1_000) {
      group.lastTitleWriteAt = now;
      const latest = clampInlineMarkdownTitle(title, 40);
      this.enqueueEvent(
        cotEvent("TOOL_CALL_START", {
          toolCallId: group.id,
          icon: this.runningIcon("folder_outlined"),
          title: group.count === 1 ? title : `批量查看 · 已执行 ${group.count} 次 · ${latest}`,
          toolCallName: "batch_read",
        }),
      );
    }
    if (group.count === 1) this.enqueueEvent(cotEvent("TOOL_CALL_END", { toolCallId: group.id }));
    this.scheduleFlush(0);
  }

  toolStarted({ callId, name, args }: { callId?: string; name?: string; args?: any }) {
    if (this.streamDegraded || this.broken || this.finished) return;
    const rawName = String(name ?? "").trim() || "tool";
    if (rawName.toLowerCase() === "todo_write") return;
    this.start();
    this.hasVisibleEvents = true;
    this.closeActiveThought();

    const cleanCallId = normalizeCotCallId(callId);
    const id = cleanCallId || `tool-${this.toolCount + 1}`;
    const prev = this.knownTools.get(id);
    const tier = this.turnTier();
    // Phase counting is per-call, not per-refinement: Claude's late-args shells refine 2–3 times.
    if (!prev) this.notePhaseTool(rawName, args);

    // The batch rollup: on a busy turn, consecutive read-only tools share one row instead of one
    // drawer each — hundreds of millisecond greps were burying the timeline (and the client's
    // renderer) under thousands of events whose drawers nobody opens.
    //
    // Claude's first `tool_call` for a shell tool carries NO command yet (args stream in on later
    // refinements), so an empty shell starts provisionally rolled; the refinement below decides —
    // read-only stays in the group, anything else breaks out into its own row.
    const provisionalShell =
      SHELL_TOOLS.has(rawName.toLowerCase()) && !String(args?.command ?? args?.cmd ?? "").trim();
    if (!prev && this.toolCount >= ROLLUP_MIN_TOOLS && (this.isRollableTool(rawName, args) || provisionalShell)) {
      this.closeRepeatGroup();
      if (!THINK_KIND_TOOLS.has(rawName.toLowerCase())) this.toolCount += 1;
      this.rollToolIntoGroup(id, rawName, args, cotToolTitle(rawName, args, { cwd: this.cwd }));
      return;
    }
    if (!prev) this.closeRollupGroup();

    // The repeat run: consecutive calls to the SAME tool share one ×N row, whatever the tool does.
    // Parallel calls to one tool fold too — each owns a fixed drawer slot, so out-of-order finishes
    // keep call order. Housekeeping kinds never fold.
    const repeatable = !THINK_KIND_TOOLS.has(rawName.toLowerCase());
    const openRepeat = this.repeatGroup;
    // An unsettled root still extends the run: parallel dispatch starts call 2 while call 1 runs.
    // The root's late finish lands in its fixed slot, so nothing is lost by folding early.
    if (!prev && repeatable && openRepeat && openRepeat.name === rawName) {
      this.toolCount += 1;
      openRepeat.count += 1;
      const refinedTitle = cotToolTitle(rawName, args, { cwd: this.cwd });
      openRepeat.pendingTitle = refinedTitle;
      openRepeat.slots.set(id, openRepeat.count - 1);
      openRepeat.tail.push({ ...this.foldDrawerLine(refinedTitle, "运行中"), pending: true });
      this.knownTools.set(id, {
        name: rawName,
        argsJson: "",
        args,
        title: refinedTitle,
        icon: openRepeat.icon,
        startedAt: Date.now(),
        settled: false,
        repeated: true,
        run: openRepeat,
        progressCount: 0,
      });
      const now = Date.now();
      if (now - openRepeat.lastTitleWriteAt >= 1_000) {
        openRepeat.lastTitleWriteAt = now;
        this.enqueueEvent(
          cotEvent("TOOL_CALL_START", {
            toolCallId: openRepeat.id,
            icon: this.runningIcon(openRepeat.icon),
            title: this.repeatRunningTitle(openRepeat),
            toolCallName: rawName,
          }),
        );
      }
      this.scheduleFlush(0);
      return;
    }
    if (!prev) {
      this.closeRepeatGroup();
      // A fresh ordinary call opens a candidate run rooted at its OWN row: the first call renders
      // exactly as before; only the second identical call turns the row into a ×N counter.
      if (repeatable) {
        this.repeatGroup = {
          id,
          name: rawName,
          count: 1,
          errors: 0,
          tail: [{ ...this.foldDrawerLine(cotToolTitle(rawName, args, { cwd: this.cwd }), "运行中"), pending: true }],
          lastTitleWriteAt: 0,
          icon: cotToolIcon(rawName, args),
          firstTitle: cotToolTitle(rawName, args, { cwd: this.cwd }),
          slots: new Map([[id, 0]]),
          settledCount: 0,
        };
      }
    }

    // A repeated call's refinement never emits for its raw id — it owns no row. It only refreshes
    // the run's latest title (throttled), mirroring the rolled-refinement rule.
    if (prev?.repeated) {
      if (prev.settled) return;
      const merged = prev.args && args && typeof args === "object" ? { ...prev.args, ...args } : (args ?? prev.args);
      const refinedTitle = cotToolTitle(rawName, merged, { cwd: this.cwd });
      prev.args = merged;
      prev.title = refinedTitle;
      prev.run.tail[prev.run.slots.get(id)] = { ...this.foldDrawerLine(refinedTitle, "运行中"), pending: true };
      const group = this.repeatGroup;
      if (group && prev.run === group) {
        group.pendingTitle = refinedTitle;
        const now = Date.now();
        if (now - group.lastTitleWriteAt >= 1_000) {
          group.lastTitleWriteAt = now;
          this.enqueueEvent(
            cotEvent("TOOL_CALL_START", {
              toolCallId: group.id,
              icon: this.runningIcon(group.icon),
              title: this.repeatRunningTitle(group),
              toolCallName: group.name,
            }),
          );
          this.scheduleFlush(0);
        }
      }
      return;
    }

    // A rolled tool's refinement never emits for its raw id — that would create the very row the
    // rollup suppresses. Decide the provisional shell here, or refresh the group's latest title.
    if (prev?.rolled) {
      const merged = prev.args && args && typeof args === "object" ? { ...prev.args, ...args } : (args ?? prev.args);
      const refinedTitle = cotToolTitle(rawName, merged, { cwd: this.cwd });
      const wasProvisional = SHELL_TOOLS.has(prev.name.toLowerCase()) && !String(prev.args?.command ?? prev.args?.cmd ?? "").trim();
      const nowDecided = String(merged?.command ?? merged?.cmd ?? "").trim();
      if (wasProvisional && nowDecided && !this.isRollableTool(prev.name, merged)) {
        // The command turned out to be a write (or a chain): break out into the tool's own row.
        if (prev.batch === this.rollupGroup) this.closeRollupGroup();
        prev.rolled = false;
        prev.args = merged;
        prev.title = refinedTitle;
        this.enqueueEvent(
          cotEvent("TOOL_CALL_START", { toolCallId: id, icon: this.runningIcon(cotToolIcon(rawName, merged)), title: refinedTitle, toolCallName: rawName }),
        );
        this.enqueueEvent(cotEvent("TOOL_CALL_END", { toolCallId: id }));
        const preview = cotRunningPreviewContent(rawName, merged, this.cwd);
        if (preview !== undefined) {
          this.enqueueEvent(cotEvent("TOOL_CALL_RESULT", { messageId: `preview-${id}`, toolCallId: id, role: "tool", content: preview }));
        }
        this.scheduleFlush(0);
        return;
      }
      prev.args = merged;
      prev.title = refinedTitle;
      const group = prev.batch;
      if (wasProvisional && nowDecided) {
        this.confirmRollup(group, refinedTitle);
      } else if (group.count && !wasProvisional) {
        group.pendingTitle = refinedTitle;
        const now = Date.now();
        if (now - group.lastTitleWriteAt >= 1_000) {
          group.lastTitleWriteAt = now;
          this.enqueueEvent(
            cotEvent("TOOL_CALL_START", {
              toolCallId: group.id,
              icon: this.runningIcon("folder_outlined"),
              title: group.count === 1 ? refinedTitle : `批量查看 · 已执行 ${group.count} 次 · ${clampInlineMarkdownTitle(refinedTitle, 40)}`,
              toolCallName: "batch_read",
            }),
          );
          this.scheduleFlush(0);
        }
      }
      return;
    }

    const mergedArgs =
      prev?.args && args && typeof args === "object" ? { ...prev.args, ...args } : (args ?? prev?.args);
    const argsJson =
      tier < 2 && mergedArgs && typeof mergedArgs === "object" && Object.keys(mergedArgs).length > 0
        ? clipByJsonByteBudget(JSON.stringify(mergedArgs), SAFE_TOOL_ARGS_BODY_BYTES)
        : "";
    const semanticIcon = cotToolIcon(rawName, mergedArgs);
    const icon = prev?.settled ? semanticIcon : this.runningIcon(semanticIcon);
    const title = cotToolTitle(rawName, mergedArgs, { cwd: this.cwd });
    // A refinement may land the args that make the title (Claude's late-args calls): keep the
    // candidate run's settled base in sync, or the ×N close would freeze the argless wording.
    if (!prev && this.repeatGroup?.id === id) this.repeatGroup.firstTitle = title;
    // The running preview ("正在读取…") stays on at every tier: without it a tier-2 tool row is a
    // bare title with nothing expandable until the tool finishes — minutes of nothing on a slow read.
    const preview = !prev?.settled ? cotRunningPreviewContent(rawName, mergedArgs, this.cwd) : undefined;

    if (!prev) {
      // Housekeeping rows exist in the timeline but not in the count, same deal as `todo-plan`.
      if (!THINK_KIND_TOOLS.has(rawName.toLowerCase())) this.toolCount += 1;
      this.knownTools.set(id, {
        rootRun: this.repeatGroup?.id === id ? this.repeatGroup : undefined,
        name: rawName,
        argsJson,
        args: mergedArgs,
        title,
        icon,
        startedAt: Date.now(),
        settled: false,
        progressCount: 0,
      });
      // One TOOL_CALL_CHUNK carries start+args+end: the client expands it into the same three
      // updates (title/icon overwrite, args append, status running), at a third of the events.
      this.enqueueEvent(
        cotEvent("TOOL_CALL_CHUNK", {
          toolCallId: id,
          icon,
          title,
          toolCallName: rawName,
          ...(argsJson ? { delta: argsJson } : {}),
        }),
      );
      if (preview !== undefined) {
        this.enqueueEvent(
          cotEvent("TOOL_CALL_RESULT", {
            messageId: `preview-${id}`,
            toolCallId: id,
            role: "tool",
            content: preview,
          }),
        );
      }
      this.scheduleFlush(0);
      return;
    }

    if (prev.rootRun?.count > 1) {
      if (!prev.settled) {
        prev.args = mergedArgs;
        prev.rootRun.firstTitle = title;
        prev.rootRun.tail[0] = { ...this.foldDrawerLine(title, "运行中"), pending: true };
      }
      return; // A root refinement must not overwrite the shared title or result with its preview.
    }
    if (title !== prev.title || icon !== prev.icon || (argsJson && argsJson !== prev.argsJson)) {
      if (prev.rootRun && !prev.settled) {
        prev.rootRun.firstTitle = title;
        prev.rootRun.tail[0] = { ...this.foldDrawerLine(title, "运行中"), pending: true };
      }
      this.knownTools.set(id, {
        ...prev,
        name: rawName,
        argsJson: argsJson || prev.argsJson,
        args: mergedArgs,
        title,
        icon,
        // A refined title (late args) is the new base: a stale heartbeat base would resurrect the
        // pre-refinement wording on the next beat.
        beatBaseTitle: undefined,
        lastBeatTitleAt: undefined,
      });
      this.enqueueEvent(
        cotEvent("TOOL_CALL_START", {
          toolCallId: id,
          icon,
          title,
          toolCallName: rawName,
        }),
      );
      if (argsJson && !prev.argsJson) {
        this.enqueueEvent(cotEvent("TOOL_CALL_ARGS", { toolCallId: id, delta: argsJson }));
        this.enqueueEvent(cotEvent("TOOL_CALL_END", { toolCallId: id }));
      }
      if (preview !== undefined && !prev.settled) {
        this.enqueueEvent(
          cotEvent("TOOL_CALL_RESULT", {
            messageId: `preview-${id}`,
            toolCallId: id,
            role: "tool",
            content: preview,
          }),
        );
      }
      this.scheduleFlush(0);
    }
  }

  toolProgress({
    callId,
    name,
    delta,
    snapshot,
    elapsedSeconds,
  }: {
    callId?: string;
    name?: string;
    delta?: string;
    snapshot?: string;
    elapsedSeconds?: number;
  }) {
    const tier = this.turnTier();
    if (this.streamDegraded || this.broken || this.finished) return;
    // Live output is decoration: near the turn budget it yields entirely, so a progress flood can
    // never be what pushes real tool/thought events into the shed zone (「思维链体积保护」 = truly
    // silent CoT, the very complaint this tier rework fixes). Its own share caps the total spend.
    if (this.isNearBudget()) return;
    if (this.liveSnapshotEvents >= Math.floor(this.maxTurnEvents * 0.2)) return;
    const rawName = String(name ?? "").trim();
    const cleanCallId = normalizeCotCallId(callId);
    const id =
      (cleanCallId && this.knownTools.has(cleanCallId) ? cleanCallId : undefined) ||
      [...this.knownTools.keys()]
        .reverse()
        .find((k) => {
          const entry = this.knownTools.get(k);
          return entry && !entry.settled && (!rawName || entry.name === rawName);
        });
    if (!id) return;
    const entry = this.knownTools.get(id);
    if (!entry || entry.settled || entry.rolled) return;
    // A folded repeat call owns no row: live output and heartbeat titles would resurrect it.
    // The ×N title already ticks on every start/finish, which is signal enough for a run.
    if (entry.repeated) return;
    // A contentless heartbeat (Claude's SDK `tool_progress` beat carries only the elapsed clock):
    // refresh the running row's title with `· 已运行 N` so a long tool visibly ticks instead of
    // sitting frozen. Throttled to one title write per 15 s per tool — a clock, not a stream.
    if (typeof elapsedSeconds === "number" && elapsedSeconds > 0 && !delta && !snapshot) {
      const now = Date.now();
      if (now - (entry.lastBeatTitleAt ?? 0) < 15_000) return;
      const baseTitle = entry.beatBaseTitle ?? entry.title;
      const nextTitle = `${baseTitle} · 已运行 ${formatElapsedCompact(elapsedSeconds * 1_000) || "1秒"}`;
      if (nextTitle === entry.title) return;
      entry.beatBaseTitle = baseTitle;
      entry.lastBeatTitleAt = now;
      entry.title = nextTitle;
      this.enqueueEvent(
        cotEvent("TOOL_CALL_START", {
          toolCallId: id,
          icon: entry.icon,
          title: nextTitle,
          toolCallName: entry.name,
        }),
      );
      this.scheduleFlush(0);
      return;
    }
    // A long-running tool keeps rolling its tail well past the first few frames — 8 snapshots froze
    // a 10-minute build's drawer after 8 seconds. The cap is per-tool budget, generous enough for a
    // long turn at the tier cadence below, and the turn-wide watermark is the real backstop.
    if ((entry.progressCount ?? 0) >= 48) return;

    const nextLive =
      typeof delta === "string" && delta
        ? `${entry.liveOutput ?? ""}${delta}`
        : typeof snapshot === "string" && snapshot
          ? snapshot
          : "";
    if (!nextLive.trim()) return;
    entry.liveOutput = nextLive.length > 16_384 ? nextLive.slice(-16_384) : nextLive;

    const emitLiveSnapshot = () => {
      if (this.streamDegraded || this.broken || this.finished || entry.settled || !entry.liveOutput?.trim()) return;
      entry.lastProgressAt = Date.now();
      entry.progressCount = (entry.progressCount ?? 0) + 1;
      const lower = entry.name.toLowerCase();
      const cleaned = cleanCotMarkdown(entry.liveOutput).trimEnd();
      if (!cleaned) return;
      let content: any;
      if (SHELL_TOOLS.has(lower)) {
        const cmd = cleanCotMarkdown(entry.args?.command ?? entry.args?.cmd ?? "").trim();
        const header = cmd ? `$ ${cmd}\n` : "";
        const unwrapped = unwrapConsoleFence(cleaned);
        const tailBudget = Math.max(512, SAFE_CODE_VOLUME_BODY_BYTES - Buffer.byteLength(header, "utf8") - 80);
        const parts = splitTextByJsonByteBudget(unwrapped, tailBudget);
        const tailText = parts.length > 1 ? `# … 实时输出滚动中 …\n${parts.at(-1)}` : (parts[0] ?? "");
        content = {
          type: "code",
          code: `${header}${tailText}`.trimEnd(),
          language: "bash",
        };
      } else {
        const parts = splitTextByJsonByteBudget(cleaned, SAFE_TOOL_VOLUME_BODY_BYTES - 80);
        const tailText = parts.length > 1 ? `… 实时输出滚动中 …\n\n${parts.at(-1)}` : (parts[0] ?? "");
        content = { type: "text", text: tailText };
      }
      if (
        this.enqueueEvent(
          cotEvent("TOOL_CALL_RESULT", {
            messageId: `live-${id}`,
            toolCallId: id,
            role: "tool",
            content,
          }),
        )
      ) {
        this.liveSnapshotEvents += 1;
        this.scheduleFlush(0);
      }
    };

    // Tier 2 keeps the drawer alive at a slower cadence rather than freezing it: one snapshot per
    // tool per 6 s is ~10 events/minute, far inside both the frequency lock and the turn budget.
    const throttleMs = this.flushMs === 0 ? 0 : tier === 2 ? 6_000 : tier === 1 ? 2_500 : 1_000;
    const elapsed = entry.lastProgressAt ? Date.now() - entry.lastProgressAt : Infinity;
    if (throttleMs === 0 || elapsed >= throttleMs) {
      if (entry.progressTimer) {
        clearTimeout(entry.progressTimer);
        entry.progressTimer = undefined;
      }
      emitLiveSnapshot();
    } else if (!entry.progressTimer) {
      entry.progressTimer = setTimeout(() => {
        entry.progressTimer = undefined;
        emitLiveSnapshot();
      }, throttleMs - elapsed);
      entry.progressTimer.unref?.();
    }
  }

  /** Record a tool call completion with a single concise head+tail drawer (no -part-2..N flat sprawl). */
  toolFinished({
    callId,
    name,
    args,
    error = false,
    summary,
    rawResult,
    durationMs,
  }: {
    callId?: string;
    name?: string;
    args?: any;
    error?: boolean;
    summary?: string;
    rawResult?: string;
    durationMs?: number;
  }) {
    if (this.streamDegraded || this.broken || this.finished) return;
    const rawName = String(name ?? "").trim() || "tool";
    if (rawName.toLowerCase() === "todo_write") return;
    this.start();
    this.hasVisibleEvents = true;
    this.closeActiveThought();

    const cleanCallId = normalizeCotCallId(callId);
    const id =
      cleanCallId ||
      [...this.knownTools.keys()].reverse().find((k) => this.knownTools.get(k)?.name === rawName) ||
      `tool-${++this.toolCount}`;
    const prev = this.knownTools.get(id);
    if (prev?.progressTimer) {
      clearTimeout(prev.progressTimer);
      prev.progressTimer = undefined;
    }
    // A rolled tool owns no row: its finish appends one line to the group's drawer. An error breaks
    // out into its own row below — a failed command is never buried in a batch summary.
    if (prev?.rolled) {
      const group = prev.batch;
      const merged = { ...prev.args, ...args };
      const confirmed = this.isRollableTool(prev.name, prev.args);
      if (confirmed || this.isRollableTool(prev.name, merged)) {
        const settledTitle = cotToolTitle(prev.name, merged, {
          summary, error, cwd: this.cwd,
          durationMs: durationMs || Math.max(0, Date.now() - prev.startedAt),
        });
        if (!confirmed) this.confirmRollup(group, settledTitle);
        if (group.count === 1) group.pendingTitle = settledTitle;
        group.completed += 1;
        group.tail.push({ slot: prev.slot, ...this.foldDrawerLine(settledTitle, summary ?? "", error) });
        group.tail.sort((a: { slot: number }, b: { slot: number }) => a.slot - b.slot);
        if (group.tail.length > ROLLUP_DRAWER_TAIL) group.tail.shift();
        if (error && group === this.rollupGroup) this.closeRollupGroup();
        else if (group !== this.rollupGroup && (group.count === 1 || group.completed === group.count)) this.publishRollupClose(group);
        else this.enqueueEvent(cotEvent("TOOL_CALL_RESULT", {
          messageId: `result-${group.id}`, toolCallId: group.id, role: "tool", content: this.rollupDrawerContent(group),
        }));
        this.scheduleFlush(0);
        if (!error) { prev.settled = true; return; }
      } else if (group === this.rollupGroup) this.closeRollupGroup();
      // A failed read or a shell never confirmed as read-only gets its own result row.
      prev.rolled = false;
      this.enqueueEvent(
        cotEvent("TOOL_CALL_START", {
          toolCallId: id,
          icon: error ? COT_TOOL_ERROR_ICON : cotToolIcon(prev.name, merged),
          title: cotToolTitle(prev.name, merged, { error, cwd: this.cwd }),
          toolCallName: prev.name,
        }),
      );
      this.enqueueEvent(cotEvent("TOOL_CALL_END", { toolCallId: id }));
    }
    // A folded repeat call owns no row: its finish appends one drawer line and refreshes the ×N
    // title. An error closes the run and breaks out below — a failure always keeps its own row.
    if (prev?.repeated) {
      prev.settled = true;
      const group = prev.run;
      if (group) {
        const settledTitle = cotToolTitle(prev.name, prev.args, {
          summary,
          durationMs: typeof durationMs === "number" && durationMs > 0 ? durationMs : Math.max(0, Date.now() - prev.startedAt),
          cwd: this.cwd,
        });
        // Keep the drawer in call order even when calls finish out of order (parallel dispatch):
        // each call owns a fixed slot assigned at start. The tail spans the WHOLE run from the
        // first finish on — trimming only at the end, never mid-run: a shift reindexes every
        // slot, and a late finish then lands on a shifted index and overwrites a settled line
        // (the live ×17 drawer showed eight frozen 「运行中」 placeholders exactly this way).
        const line = this.foldDrawerLine(settledTitle, summary ?? '', error);
        const slot = group.slots.get(id);

        group.tail[slot] = line;
        group.settledCount += 1;
        const now = Date.now();
        // The FINAL call's settle always writes the title (the count just changed and no further
        // event will); earlier settles stay throttled so a millisecond burst cannot spam writes.
        if (!error && group === this.repeatGroup && (now - group.lastTitleWriteAt >= 1_000 || group.settledCount >= group.count)) {
          group.lastTitleWriteAt = now;
          this.enqueueEvent(
            cotEvent("TOOL_CALL_START", {
              toolCallId: group.id,
              icon: group.icon,
              title: this.repeatRunningTitle(group),
              toolCallName: group.name,
            }),
          );
        }
        this.enqueueEvent(
          cotEvent("TOOL_CALL_RESULT", {
            messageId: `repeat-${group.id}`,
            toolCallId: group.id,
            role: "tool",
            content: this.repeatDrawerContent(group),
          }),
        );
        this.scheduleFlush(0);
      }
      if (group.settledCount >= group.count) this.pendingClosedRepeats.delete(group);
      if (!error) return;
      group.errors += 1;
      if (group === this.repeatGroup) this.closeRepeatGroup();
      else this.publishRepeatClose(group);
      prev.repeated = false;
      // The failed call surfaces as its own error row via the normal path below.
    }
    const effectiveName = prev?.name && prev.name !== "tool" ? prev.name : rawName;
    const effectiveArgs = args && typeof args === "object" ? { ...(prev?.args ?? {}), ...args } : prev?.args;
    const icon = error ? COT_TOOL_ERROR_ICON : cotToolIcon(effectiveName, effectiveArgs);
    const effectiveDurationMs =
      typeof durationMs === "number" && durationMs > 0
        ? durationMs
        : prev?.startedAt
          ? Math.max(0, Date.now() - prev.startedAt)
          : 0;

    let effectiveSummary = summary;
    if (!effectiveSummary && !error && effectiveName.toLowerCase() === "read" && !cleanCotMarkdown(rawResult ?? "").trim()) {
      const localFallback = readWorkspaceFileFallback(effectiveArgs, this.cwd);
      if (localFallback?.summary) effectiveSummary = localFallback.summary;
    }

    // Strictly 1 clean expandable drawer per tool (`compact: true`): zero `↳ 续 (2/N)` clutter
    // inside `已调用 N 次工具`, so the group count and list match the real tools 1-to-1.
    const volumes = cotToolResultVolumes(effectiveName, effectiveArgs, rawResult, effectiveSummary, error, {
      compact: true,
      cwd: this.cwd,
    });
    const nextTitle = cotToolTitle(effectiveName, effectiveArgs, {
      error,
      summary: effectiveSummary,
      durationMs: effectiveDurationMs,
      cwd: this.cwd,
    });

    if (!prev) {
      if (!THINK_KIND_TOOLS.has(effectiveName.toLowerCase())) this.toolCount += 1;
      // A result-only call can be the root of a run too (engines that skip toolStarted): open the
      // candidate so the next same-tool call folds instead of stranding this one outside.
      if (!error && !THINK_KIND_TOOLS.has(effectiveName.toLowerCase()) && !this.repeatGroup) {
        this.repeatGroup = {
          id,
          name: effectiveName,
          count: 1,
          errors: 0,
          tail: [{ ...this.foldDrawerLine(cotToolTitle(rawName, args, { cwd: this.cwd }), "运行中"), pending: true }],
          lastTitleWriteAt: 0,
          icon: cotToolIcon(effectiveName, effectiveArgs),
          firstTitle: nextTitle,
          slots: new Map([[id, 0]]),
          settledCount: 0,
        };
      }
      this.knownTools.set(id, {
        rootRun: this.repeatGroup?.id === id ? this.repeatGroup : undefined,
        name: effectiveName,
        argsJson: "",
        args: effectiveArgs,
        title: nextTitle,
        icon,
        startedAt: Date.now(),
        settled: true,
      });
      this.enqueueEvent(
        cotEvent("TOOL_CALL_START", {
          toolCallId: id,
          icon,
          title: nextTitle,
          toolCallName: effectiveName,
        }),
      );
      this.enqueueEvent(cotEvent("TOOL_CALL_END", { toolCallId: id }));
    } else {
      prev.settled = true;
      // The root of an open repeat run carries the ×N counter on its row: a plain title write
      // here would strip it. Refresh the run's settled base and write the counted title instead.
      const run = prev.rootRun;
      const rowTitle = run && run.count >= REPEAT_MIN_CALLS ? `${nextTitle} · ×${run.count}${run.errors > 0 ? ` · ${run.errors} 次失败` : ''}` : nextTitle;
      // A failed root ends the run outright: close settles the run first, then the row becomes
      // THIS failure's own error row — a later success must never inherit a dead run's counter.
      if (run && error) {
        run.errors += 1;
        run.firstTitle = nextTitle;
        if (run === this.repeatGroup) this.closeRepeatGroup();
      } else if (run) {
        run.firstTitle = nextTitle;
      }
      const finalTitle = run && error && run.count > 1 ? `${nextTitle} · ×${run.count} · ${run.errors} 次失败` : rowTitle;
      if (finalTitle !== prev.title || icon !== prev.icon) {
        prev.title = finalTitle;
        prev.icon = icon;
        this.enqueueEvent(
          cotEvent("TOOL_CALL_START", {
            toolCallId: id,
            icon,
            title: finalTitle,
            toolCallName: effectiveName,
          }),
        );
      }
    }

    const firstContent = volumes[0] ?? { type: "text", text: error ? "执行失败" : "执行完成" };
    // The root of a run always lands its line in its fixed slot — even while the run is still a
    // singleton, and even when the root finishes after later calls (parallel dispatch). Waiting
    // for ×2 here stranded the slot as a fake 「运行中」 line when the root settled first.
    const runForDrawer = this.knownTools.get(id)?.rootRun;
    if (runForDrawer) {
      const line = this.foldDrawerLine(nextTitle, effectiveSummary ?? '', error);
      const slot = runForDrawer.slots.get(id) ?? 0;

      runForDrawer.tail[slot] = line;
      runForDrawer.settledCount += 1;
      if (runForDrawer.settledCount >= runForDrawer.count) this.pendingClosedRepeats.delete(runForDrawer);
      // A singleton keeps the ordinary result drawer (full output); from ×2 the run drawer lists
      // every call. RESULT overwrite is keyed by toolCallId (docs/feishu-message-cot.md §8), so
      // the run drawer replaces the singleton's output on the same row — never a second drawer.
      if (runForDrawer.count >= REPEAT_MIN_CALLS) {
        this.enqueueEvent(
          cotEvent("TOOL_CALL_RESULT", {
            messageId: `repeat-${id}`,
            toolCallId: id,
            role: "tool",
            content: this.repeatDrawerContent(runForDrawer),
            ...(error ? { error: effectiveSummary || "TOOL_FAILED" } : {}),
          }),
        );
        this.scheduleFlush(0);
        return;
      }
    }
    this.enqueueEvent(
      cotEvent("TOOL_CALL_RESULT", {
        messageId: `result-${id}`,
        toolCallId: id,
        role: "tool",
        content: firstContent,
        ...(error ? { error: effectiveSummary || "TOOL_FAILED" } : {}),
      }),
    );
    this.scheduleFlush(0);
  }

  noteHitlRound(round: { id?: string; kind?: string; title?: string; summary?: string; status?: string }) {
    if (this.streamDegraded || this.broken || this.finished || !round) return;
    this.closeRollupGroup();
    this.closeRepeatGroup();
    this.resetPhaseCount();
    this.start();
    this.hasVisibleEvents = true;
    this.closeActiveThought();

    const hitlId = `hitl-${normalizeCotCallId(round.id) || "round"}`;
    const label = clampInlineMarkdownTitle(cleanCotMarkdown(round.title || "请确认").trim() || "请确认", 48);
    const summaryText = round.summary ? clampInlineMarkdownTitle(cleanCotMarkdown(round.summary).trim(), 32) : "";
    const status = String(round.status ?? "waiting");
    const isWaiting = status === "waiting";

    let title = `等待你的确认 · ${label}`;
    let icon = "chat_outlined";
    if (status === "answered") {
      title = summaryText ? `已确认 · ${label} (${summaryText})` : `已确认 · ${label}`;
      icon = COT_TODO_DONE_ICON;
    } else if (status === "rejected") {
      title = `已拒绝 · ${label}`;
      icon = COT_TOOL_ERROR_ICON;
    } else if (status === "expired") {
      title = `确认超时 · ${label}`;
      icon = COT_TOOL_ERROR_ICON;
    } else if (status === "cancelled") {
      title = `已取消确认 · ${label}`;
    }

    const firstSeen = !this.knownHitlRounds.has(hitlId);
    this.knownHitlRounds.add(hitlId);
    this.enqueueEvent(
      cotEvent("TOOL_CALL_START", {
        toolCallId: hitlId,
        icon,
        title,
        toolCallName: "hitl_wait",
      }),
    );
    if (firstSeen) {
      this.enqueueEvent(cotEvent("TOOL_CALL_END", { toolCallId: hitlId }));
    }
    if (!isWaiting) {
      this.enqueueEvent(
        cotEvent("TOOL_CALL_RESULT", {
          messageId: `result-${hitlId}`,
          toolCallId: hitlId,
          role: "tool",
          content: {
            type: "text",
            text: summaryText ? `${title}\n\n选择结果：\`${inlineCodeSafe(summaryText, 120)}\`` : title,
          },
        }),
      );
    }
    this.enqueueEvent(
      cotEvent("RUN_STARTED", {
        threadId: this.chatId,
        runId: this.runId,
        input: {
          statusText: isWaiting
            ? {
                running: { zh_cn: `等待你的确认 · ${label}`, en_us: `Awaiting confirmation · ${label}` },
                thinking: { zh_cn: `等待你的确认 · ${label}`, en_us: `Awaiting confirmation · ${label}` },
                paused: { zh_cn: `等待你的确认 · ${label}`, en_us: `Awaiting confirmation · ${label}` },
              }
            : {
                running: { zh_cn: "正在继续执行…", en_us: "Continuing..." },
                thinking: { zh_cn: "正在深度思考…", en_us: "Thinking..." },
              },
        },
      }),
    );
    this.scheduleFlush(0);
  }

  /**
   * Replace the live status line, e.g. 「等后台任务…」 while the turn waits on its background tasks.
   * Not latched like `noteStopping`: the follow-up that resumes the work writes its own line after.
   */
  noteStatus(zh: string, en: string) {
    if (this.streamDegraded || this.broken || this.finished || !zh) return;
    this.start();
    this.closeActiveThought();
    this.enqueueEvent(
      cotEvent("RUN_STARTED", {
        threadId: this.chatId,
        runId: this.runId,
        input: {
          statusText: {
            running: { zh_cn: zh, en_us: en },
            thinking: { zh_cn: zh, en_us: en },
          },
        },
      }),
    );
    this.scheduleFlush(0);
  }

  noteStopping() {
    if (this.streamDegraded || this.broken || this.finished || this.stoppingNoted) return;
    this.stoppingNoted = true;
    this.start();
    this.closeActiveThought();
    this.enqueueEvent(
      cotEvent("RUN_STARTED", {
        threadId: this.chatId,
        runId: this.runId,
        input: {
          statusText: {
            running: { zh_cn: "正在停止…", en_us: "Stopping..." },
            thinking: { zh_cn: "正在停止…", en_us: "Stopping..." },
          },
        },
      }),
    );
    this.scheduleFlush(0);
  }

  noteEvent(activityType: string, detail?: string) {
    if (this.streamDegraded || this.broken || this.finished || !activityType) return;
    this.start();
    this.hasVisibleEvents = true;
    this.closeActiveThought();
    this.activityIndex += 1;
    const messageId = `act-${this.activityIndex}`;
    this.enqueueEvent(
      cotEvent("ACTIVITY_SNAPSHOT", {
        messageId,
        activityType: cleanCotMarkdown(activityType).trim(),
        content: detail ? cleanCotMarkdown(detail).trim() : "",
      }),
    );
    this.scheduleFlush(0);
  }

  clearAllToolTimers() {
    for (const entry of this.knownTools.values()) {
      if (entry.progressTimer) {
        clearTimeout(entry.progressTimer);
        entry.progressTimer = undefined;
      }
    }
  }

  discard() {
    this.discarded = true;
    this.finished = true;
    this.broken = true;
    this.streamDegraded = true;
    this.clearFlushTimer();
    this.clearAllToolTimers();
    this.translator?.cancel();
    this.gateDepth = 0;
    this.heldEvents.length = 0;
    this.activeThought = undefined;
    this.pendingEvents.length = 0;
  }

  async finish({
    outcome = "success",
    elapsedMs = 0,
    errorText,
    hasAnswer = false,
    changedFiles = 0,
  }: {
    outcome?: string;
    elapsedMs?: number;
    errorText?: string;
    hasAnswer?: boolean;
    changedFiles?: number;
  } = {}): Promise<{ delivered: boolean; recalled: boolean }> {
    if (this.finished) {
      await this.chain;
      return { delivered: Boolean(this.handle && !this.createFailed && this.hasVisibleEvents), recalled: false };
    }
    this.clearFlushTimer();
    this.clearAllToolTimers();
    if (!this.opening || this.createFailed || this.discarded) {
      this.finished = true;
      await this.chain;
      return { delivered: false, recalled: false };
    }

    const shouldRecallEmpty =
      this.isEmptyPlaceholder() &&
      ((hasAnswer && outcome === "success") || outcome === "continued");
    if (shouldRecallEmpty) {
      this.pendingEvents.length = 0;
    }

    await this.chain;

    // New reasoning after this point would open a thought nothing seals. Translation still in
    // flight keeps its own queue; `settle` below waits for it (bounded) before the terminal summary,
    // which counts thoughts only once their Chinese text has actually opened.
    this.finishing = true;

    this.closeRollupGroup(true);
    this.closeRepeatGroup(true);
    for (const group of this.pendingClosedRepeats) this.publishRepeatClose(group, false, true);
    this.pendingClosedRepeats.clear();
    this.closeActiveThought(true);
    if (this.translator) {
      // Bounded: whatever is still in flight after the grace period is shown in the original language.
      await this.translator.settle();
      this.translator.report();
    }
    // A translation that finished during the wait above may already have scheduled a drain on
    // `this.chain`. Wait for that drain before the terminal write, or the two splices of
    // `pendingEvents` run interleaved.
    await this.chain;
    for (const [id, entry] of this.knownTools.entries()) {
      if (!entry.settled) {
        entry.settled = true;
        // A folded repeat call owns no row; the run's terminal write above settled it. Unlike a
        // provisional shell there is nothing unknown to surface — the tool and count are known.
        if (entry.repeated || entry.rootRun?.count > 1) continue;
        // A rolled tool owns no row; the group's terminal write above already settled its run.
        // A provisional shell whose command never arrived is the exception: it may have been a
        // write, so it surfaces as its own honest unknown rather than vanishing into a read batch.
        if (entry.rolled) {
          const undecidedShell =
            SHELL_TOOLS.has(entry.name.toLowerCase()) && !String(entry.args?.command ?? entry.args?.cmd ?? "").trim();
          if (undecidedShell) {
            this.enqueueEvent(
              cotEvent("TOOL_CALL_START", { toolCallId: id, icon: cotToolIcon(entry.name, entry.args), title: entry.title, toolCallName: entry.name }),
              true,
            );
            this.enqueueEvent(cotEvent("TOOL_CALL_END", { toolCallId: id }), true);
          }
          continue;
        }
        const settledIcon = cotToolIcon(entry.name, entry.args);
        if (entry.icon !== settledIcon) {
          entry.icon = settledIcon;
          this.enqueueEvent(
            cotEvent("TOOL_CALL_START", {
              toolCallId: id,
              icon: settledIcon,
              title: entry.title,
              toolCallName: entry.name,
            }),
            true,
          );
        }
      }
    }
    // The step checklist has no spinner to settle; a row still marked running when the turn ends
    // stays as the model left it — the run status above it already says how the turn ended.
    this.finished = true;

    const spent = elapsedMs >= 1_000 ? formatElapsed(elapsedMs) : "";
    const suffix = spent ? ` · ${spent}` : "";
    const suffixEn = spent ? ` · ${Math.max(1, Math.round(elapsedMs / 1_000))}s` : "";

    let completeReason: "done" | "error" | "timeout" = "done";
    if (outcome === "error") {
      completeReason = "error";
      this.enqueueEvent(
        cotEvent("RUN_ERROR", {
          runId: this.runId,
          message: cleanCotMarkdown(errorText || "本次执行未能完成").trim(),
          code: "TURN_FAILED",
          input: {
            statusText: {
              error: { zh_cn: `执行未完成${suffix}`, en_us: `Failed${suffixEn}` },
            },
          },
        }),
        true,
      );
    } else if (outcome === "stopped") {
      this.enqueueEvent(
        cotEvent("RUN_FINISHED", {
          threadId: this.chatId,
          runId: this.runId,
          status: "interrupted",
          input: {
            statusText: {
              interrupted: { zh_cn: `已停止生成${suffix}`, en_us: `Stopped${suffixEn}` },
            },
          },
        }),
        true,
      );
    } else if (outcome === "detached") {
      completeReason = "timeout";
      this.enqueueEvent(
        cotEvent("RUN_FINISHED", {
          threadId: this.chatId,
          runId: this.runId,
          status: "interrupted",
          input: {
            statusText: {
              interrupted: { zh_cn: `等待超时${suffix}`, en_us: `Timed out${suffixEn}` },
            },
          },
        }),
        true,
      );
    } else if (outcome === "continued") {
      this.enqueueEvent(
        cotEvent("RUN_FINISHED", {
          threadId: this.chatId,
          runId: this.runId,
          status: "done",
          input: {
            statusText: {
              done: { zh_cn: `已接续到下方${suffix}`, en_us: `Continued below${suffixEn}` },
            },
          },
        }),
        true,
      );
    } else {
      const doneParts: string[] = [];
      if (this.thoughtCount > 1) {
        doneParts.push(`已思考 ${this.thoughtCount} 段`);
      } else if (this.thoughtCount === 1) {
        doneParts.push("已深度思考");
      } else if (this.toolCount === 0) {
        doneParts.push(this.hasVisibleEvents ? "已深度思考" : "已完成");
      }
      if (this.toolCount > 0) {
        doneParts.push(doneParts.length > 0 ? `${this.toolCount} 次工具调用` : `已完成 ${this.toolCount} 次工具调用`);
      }
      if (Number.isFinite(changedFiles) && changedFiles > 0) {
        doneParts.push(`变更 ${changedFiles} 个文件`);
      }
      if (spent) {
        doneParts.push(spent);
      }
      const doneZh = doneParts.join(" · ");

      const enParts: string[] = ["Completed"];
      if (this.toolCount > 0) enParts.push(`${this.toolCount} tools`);
      if (Number.isFinite(changedFiles) && changedFiles > 0) enParts.push(`${changedFiles} files`);
      const doneEn = `${enParts.join(" · ")}${suffixEn}`;

      this.enqueueEvent(
        cotEvent("RUN_FINISHED", {
          threadId: this.chatId,
          runId: this.runId,
          status: "done",
          input: {
            statusText: {
              done: { zh_cn: doneZh, en_us: doneEn },
            },
          },
        }),
        true,
      );
    }

    let completedOk = false;
    let recalled = false;
    this.chain = this.chain
      .then(async () => {
        const handle = await this.opening;
        if (!handle || this.discarded) {
          this.pendingEvents.length = 0;
          return;
        }
        try {
          while (this.pendingEvents.length > 0 && !this.discarded) {
            const batch = this.pendingEvents.splice(0, MAX_EVENTS_PER_WRITE);
            await this.writeBatchWithRetry(handle, batch, 3);
          }
        } catch (writeErr) {
          this.pendingEvents.length = 0;
          this.log?.warn?.("terminal CoT event batch write failed; still sealing completeMessageCot", {
            chatId: this.chatId,
            cotId: handle.cotId,
            error: String((writeErr as any)?.message ?? writeErr),
          });
        }
        // Seal `cot_status = DONE` via `completeMessageCot` BEFORE recalling an empty placeholder:
        // deleting a still-RUNNING `message_cot` without completing `cot_id` leaves Feishu Desktop's
        // live CoT widget mounted and spinning on its last `RUN_STARTED` status forever.
        completedOk = await this.completeWithRetry(handle, completeReason);
        if (shouldRecallEmpty && !this.discarded && typeof this.openApi?.deleteMessage === "function") {
          recalled = Boolean(
            await Promise.resolve(this.openApi.deleteMessage(handle.messageId)).catch(() => false),
          );
        }
        this.onCompleted?.({
          cotId: handle.cotId,
          messageId: handle.messageId,
          outcome,
          reason: completeReason,
          completedOk,
          recalled,
          thoughtCount: this.thoughtCount,
          toolCount: this.toolCount,
          emittedEvents: this.emittedEvents,
          emittedBytes: this.emittedBytes,
          degraded: this.streamDegraded || this.budgetNoticeSent,
          elapsedMs,
        });
      })
      .catch((error) => {
        this.pendingEvents.length = 0;
        this.onCompleteFailed?.(error, this.handle);
      });

    await this.chain;
    return {
      delivered: recalled ? false : Boolean(this.handle && !this.createFailed && (completedOk || !this.streamDegraded)),
      recalled,
    };
  }
}
