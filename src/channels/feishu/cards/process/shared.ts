/**
 * What every part of the panel shares: the element ids, the window arithmetic, and the marks.
 *
 * One part of the process panel; the entry point is `../process.js`, which re-exports the public names
 * and nothing else — the split is an implementation detail, not a wider API.
 *
 * @module src/channels/feishu/cards/process/shared
 */

import { escapeMarkdown, tone } from '../design/primitives.js';
import { toolLabelOf } from '../stream/toolview.js';

/**
 * What the box is called.
 *
 * One name, used by the collapsed header's lead and by any fuller title. It replaced the runtime's
 * 「思考过程」: the panel shows what the agent **did** — which files it read, what it ran, how long each
 * took — and the chain of thought is deliberately not in it, so a name promising 「思考」 would send a
 * reader looking for something that is not there.
 */
export const PROCESS_LEAD = '过程详情';

export const PROCESS_ELEMENT_ID = 'process';

export const PROCESS_TIMING_ELEMENT_ID = 'process_timing';

export const PROCESS_THINKING_ELEMENT_ID = 'process_thinking';

export const PROCESS_DETAIL_ELEMENT_ID = 'process_detail';

/** Rough CJK characters per line in a phone bubble; used only to budget the window. */
const CHARS_PER_LINE = 22;

/** How many rendered lines of work log are kept. */
export const WINDOW_LINES = 50;

/**
 * How many of a task's own rows are kept when the work log does not fit.
 *
 * The ceiling is tried from this value down to one, so the largest allowance that fits wins. The tasks
 * themselves are never part of that arithmetic — see {@link boundWindow}.
 */
export const DETAIL_ROWS_PER_TASK = 3;

/**
 * Per-client layout budgets for the process panel (`pc` wide vs `mobile` compact).
 * When `clientType` is omitted, `default` preserves legacy phone-first metrics.
 */
export const LAYOUT_PROFILE = {
  pc: {
    charsPerLine: 52,
    lineColumns: 132,
    detailRowsPerTask: 6,
    windowLines: 38,
    maxDetailChars: 118,
    maxSummaryChars: 56,
    maxThoughtChars: 124,
    maxTodoChars: 96,
    liveStatusColumns: 136,
    liveToolColumns: 120,
    collapsePreviewCount: 4,
    maxChangedFiles: 12,
    maxChangePathChars: 110,
    maxContextTitleChars: 84,
    maxEnvWorkspaceChars: 28,
    maxEnvBranchChars: 28,
  },
  mobile: {
    charsPerLine: 22,
    lineColumns: 42,
    detailRowsPerTask: 3,
    windowLines: 45,
    maxDetailChars: 46,
    maxSummaryChars: 30,
    maxThoughtChars: 56,
    maxTodoChars: 34,
    liveStatusColumns: 28,
    liveToolColumns: 26,
    collapsePreviewCount: 2,
    maxChangedFiles: 4,
    maxChangePathChars: 28,
    maxContextTitleChars: 18,
    maxEnvWorkspaceChars: 18,
    maxEnvBranchChars: 14,
  },
  default: {
    charsPerLine: CHARS_PER_LINE,
    lineColumns: 44,
    detailRowsPerTask: DETAIL_ROWS_PER_TASK,
    windowLines: WINDOW_LINES,
    maxDetailChars: 80,
    maxSummaryChars: 44,
    maxThoughtChars: 96,
    maxTodoChars: 60,
    liveStatusColumns: 64,
    liveToolColumns: 48,
    collapsePreviewCount: 2,
    maxChangedFiles: 6,
    maxChangePathChars: 48,
    maxContextTitleChars: 42,
    maxEnvWorkspaceChars: 18,
    maxEnvBranchChars: 14,
  },
};

/**
 * Resolve layout budget profile for a given `clientType` (`'pc' | 'mobile' | undefined`).
 *
 * @param {'pc' | 'mobile' | string | undefined} [clientType]
 */
export function layoutProfileFor(clientType) {
  if (clientType === 'pc') return LAYOUT_PROFILE.pc;
  if (clientType === 'mobile') return LAYOUT_PROFILE.mobile;
  return LAYOUT_PROFILE.default;
}

/** Display columns one string occupies: 2 for East Asian wide / emoji glyphs, 1 for ASCII. */
export function displayColumnsOf(text) {
  let columns = 0;
  for (const char of String(text ?? '')) {
    const code = char.codePointAt(0);
    columns +=
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f64f) ||
      (code >= 0x1f900 && code <= 0x1f9ff)
        ? 2
        : 1;
  }
  return columns;
}

/**
 * Clamp a single-line string to `maxColumns` display columns, preserving the right-hand filename
 * (`…/dir/file.ext`) when the string is a file path, or truncating at the right (`prefix…`) otherwise.
 */
export function clampToColumns(raw, maxColumns) {
  const clean = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || maxColumns <= 0) return '';
  if (displayColumnsOf(clean) <= maxColumns) return clean;
  const budget = Math.max(2, maxColumns - 1);
  if (clean.includes('/') && !clean.includes(' ')) {
    const chars: any[] = [...clean];
    let kept = '';
    let used = 0;
    for (let i = chars.length - 1; i >= 0; i -= 1) {
      const w = displayColumnsOf(chars[i]);
      if (used + w > budget) break;
      kept = chars[i] + kept;
      used += w;
    }
    const slashIdx = kept.indexOf('/');
    if (slashIdx > 0 && displayColumnsOf(kept.slice(slashIdx)) >= Math.floor(budget * 0.5)) {
      kept = kept.slice(slashIdx);
    }
    return `…${kept}`;
  }
  let kept = '';
  let used = 0;
  for (const char of clean) {
    const w = displayColumnsOf(char);
    if (used + w > budget) break;
    kept += char;
    used += w;
  }
  return `${kept}…`;
}

/** Strip the quoting, markdown escapes, and colour runs, leaving what the reader sees. */
export function visible(line) {
  return line
    .replace(/^> /u, '')
    .replace(/<[^>]+>/gu, '')
    .replace(/&nbsp;/gu, ' ')
    .replace(/\*\*/gu, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!~|])/gu, '$1');
}

/** How many rendered lines one source line occupies (at least one). */
function lineHeight(line, charsPerLine = CHARS_PER_LINE) {
  if (!line.trim()) return 1;
  if (charsPerLine >= 40) {
    const maxCols = charsPerLine === LAYOUT_PROFILE.pc.charsPerLine ? LAYOUT_PROFILE.pc.lineColumns : charsPerLine * 2;
    return Math.max(1, Math.ceil(displayColumnsOf(visible(line)) / maxCols));
  }
  return Math.max(1, Math.ceil([...visible(line)].length / charsPerLine));
}

/** Total rendered lines. */
export function visualLines(text, charsPerLine = CHARS_PER_LINE) {
  if (!text) return 0;
  const width =
    typeof charsPerLine === 'string' ? layoutProfileFor(charsPerLine).charsPerLine : charsPerLine;
  return text.split('\n').reduce((sum, line) => sum + lineHeight(line, width), 0);
}

export const duration = (ms) => {
  if (ms === undefined || ms < 0) return '';
  // `0.0s` is not a duration, it is a rounding artefact — a 40 ms call reads as nothing at all.
  if (ms < 100) return '<0.1s';
  const sec = ms / 1000;
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
};

/**
 * A clock a person can read: `12 秒`, `1 分 9 秒`, `1 小时 2 分`.
 * Zero units are left out. Under a second there is nothing to show.
 */
export function formatElapsed(ms) {
  if (ms == null || ms < 1000) return '';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts = [];
  if (hours) parts.push(`${hours} 小时`);
  if (minutes) parts.push(`${minutes} 分`);
  if (seconds) parts.push(`${seconds} 秒`);
  return parts.join(' ');
}

/**
 * The same clock, packed for the phone status bar.
 *
 * `已用时 1 分 20 秒` is what wraps the line beside the stop button. This keeps the units and
 * drops the label and the spaces: `1分20秒`.
 */
export function formatElapsedCompact(ms) {
  if (ms == null || ms < 1000) return '';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return minutes ? `${hours}小时${minutes}分` : `${hours}小时`;
  if (minutes) return seconds ? `${minutes}分${seconds}秒` : `${minutes}分`;
  return `${seconds}秒`;
}

/** Whether one tool earns its own row regardless of what surrounds it. */
function toolIsNotable(tool) {
  if (tool?.status === 'error') return true;
  return MUTATING_TOOLS.has(String(tool?.name ?? ''));
}

/**
 * Collapse consecutive runs of look-only tools into one row.
 *
 * `读取 5 个文件 · lib/a.ts, lib/b.ts 等` reads as one fact; five rows read as five, none of which
 * matters. A run of one is left alone, because a single read is a real event and the row is honest.
 */
export function collapseRuns(tools, thoughtBoundaries, clientType) {
  const profile = layoutProfileFor(clientType);
  const previewCount = profile.collapsePreviewCount ?? 2;
  const lineCols = profile.lineColumns ?? 100;
  const compactCollapseItem = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    if (clientType === 'mobile' && s.includes('/') && !s.includes(' ')) {
      const parts = s.split('/').filter(Boolean);
      const base = parts[parts.length - 1] || s;
      return [...base].length <= 22 ? base : `${[...base].slice(0, 21).join('')}…`;
    }
    if (clientType === 'pc' && s.includes('/') && !s.includes(' ')) {
      const parts = s.split('/').filter(Boolean);
      const base = parts[parts.length - 1] || s;
      const parent = parts.length > 1 ? parts[parts.length - 2] : '';
      const short = parent ? `${parent}/${base}` : base;
      return displayColumnsOf(s) <= 28 ? s : short;
    }
    return s;
  };
  const out: any[] = [];
  let run: any[] = [];
  const flush = () => {
    if (run.length === 0) return;
    if (run.length === 1) {
      out.push(run[0]);
    } else {
      const names: any[] = [...new Set<any>(run.map((tool) => toolLabelOf(tool.name)))];
      const details = run.map((tool) => compactCollapseItem(tool.detail)).filter(Boolean);
      const tagLabel = `${names.join('/')} ×${run.length}`;
      const moreSuffix = details.length > previewCount ? ` 等 ${details.length} 项` : '';
      let shown = details.slice(0, previewCount).join('、');
      if (clientType === 'pc') {
        const budget = Math.max(20, lineCols - 5 - displayColumnsOf(tagLabel) - displayColumnsOf(moreSuffix));
        shown = clampToColumns(shown, budget);
      }
      out.push({
        collapsed: true,
        count: run.length,
        name: run[0].name,
        todoIndex: run[0].todoIndex,
        toolIndex: run[0].toolIndex,
        endToolIndex: run[run.length - 1].toolIndex,
        durationMs: run.reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0),
        line: `${markOf('done')} <text_tag color='neutral'>${escapeMarkdown(tagLabel)}</text_tag> <font color='sc_muted'>${escapeMarkdown(`${shown}${moreSuffix}`)}</font>`,
      });
    }
    run = [];
  };
  for (const tool of tools) {
    if (run.length > 0 && thoughtBoundaries?.has(tool.toolIndex)) {
      flush();
    }
    if (toolIsNotable(tool) || tool.status === 'running') {
      flush();
      out.push(tool);
    } else {
      run.push(tool);
    }
  }
  flush();
  return out;
}

/**
 * The state marks a row can begin with — **and the one place that knows how to take one off again.**
 *
 * They are private markup (`<font color='…_ink'>✓</font>`), and the code that *strips* a mark — so a
 * nested child does not repeat the tick its step already carries — has to agree with the code that writes
 * it, character for character. That agreement used to live in two regexes with different subsets, so
 * changing a mark meant finding three places and getting all of them right.
 */
const MARK_STYLE = {
  done: { colour: 'sc_green', glyph: '✓' },
  running: { colour: 'sc_blue', glyph: '●' },
  cancelled: { colour: 'sc_faint', glyph: '⊘' },
  failed: { colour: 'sc_red', glyph: '✕' },
};

/** One state mark, as markup. */
export const markOf = (kind) => tone(MARK_STYLE[kind].colour, MARK_STYLE[kind].glyph);

/**
 * A row line without its leading state mark.
 *
 * **A failure keeps its ✕**, and that is the whole reason the list is not "every mark": the step above
 * may say 完成 while the call beneath it failed, and the ✕ is what makes that visible.
 */
const STRIPPABLE = ['done', 'running', 'cancelled'].map((kind) => markOf(kind));

export function stripMark(line) {
  const text = String(line ?? '');
  for (const mark of STRIPPABLE) {
    if (text.startsWith(mark)) return text.slice(mark.length).replace(/^\s+/, '');
  }
  return text;
}

/**
 * Tools that changed something, or failed, and tools that only looked.
 *
 * **The filter is "would I act on this?"**, and it is the difference between a status report and a log.
 * A turn that reads twenty files to answer one question should not print twenty rows: the reader cannot
 * act on "read a.ts" and does not learn anything from the nineteenth. What they *can* act on is what
 * changed — an edit, a command and whether it passed, a failure — and those are never collapsed away.
 *
 * A read on its own is still worth a row when it is the only thing that happened; it is the *run* of
 * them that is noise.
 */
const MUTATING_TOOLS = new Set<any>([
  'bash',
  'edit',
  'write',
  'multi_edit',
  'notebook_edit',
  'present',
  'spawn_teammate',
  'send_message',
  'team_task_create',
  'team_task_update',
  'create_goal',
  'update_goal',
  'schedule_create',
  'schedule_delete',
  'interrupt_agent',
  'job_kill',
  'ask_user_question',
  'todo_write',
]);
