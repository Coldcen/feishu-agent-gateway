/**
 * One tool-call row, and the summary text inside it.
 *
 * One part of the process panel; the entry point is `../process.js`, which re-exports the public names
 * and nothing else — the split is an implementation detail, not a wider API.
 *
 * @module src/channels/feishu/cards/process/timeline
 */

import { escapeMarkdown, plain } from '../design/primitives.js';
import { toolCallDetail, toolLabelOf } from '../stream/toolview.js';

import { clampToColumns, displayColumnsOf, duration, layoutProfileFor, markOf } from './shared.js';

const SOURCE_LABELS = { mcp: 'MCP', sandbox: '沙箱', system: '系统', knowledge: '知识库' };

/** Result summaries are forced short: a long one wraps and destroys the row rhythm. */
const MAX_SUMMARY_CHARS = 44;

const MAX_CHIP_CHARS = 24;

const MAX_DETAIL_CHARS = 80;

/**
 * Format tool detail argument, dynamically budgeting against the remaining single-line column width
 * on PC so each row fills the available horizontal space without wrapping to a second line.
 */
function formatDetailText(detail, maxDetailChars, clientType, remainingColumns?: number) {
  const text = String(detail ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (
    clientType === 'mobile' &&
    text.includes('/') &&
    !text.includes(' ') &&
    [...text].length > maxDetailChars
  ) {
    const parts = text.split('/').filter(Boolean);
    const base = parts[parts.length - 1] || text;
    const parent = parts.length > 1 ? parts[parts.length - 2] : '';
    const short = parent ? `…/${parent}/${base}` : `…/${base}`;
    return plain([...short].length <= maxDetailChars ? short : `…/${base}`, maxDetailChars);
  }
  if (typeof remainingColumns === 'number' && remainingColumns > 0) {
    return escapeMarkdown(clampToColumns(text, remainingColumns));
  }
  return plain(text, maxDetailChars);
}

/**
 * A tool result as one readable run of text, or nothing.
 *
 * **A JSON body is not a summary.** Several tools return their own envelope — `ask_user_question`
 * returns `{"answers":[...]}` — and rendering it serialized puts a wall of braces where a reader wanted
 * a word. The guard lives here, at the row, rather than only where the summary is produced: the bridge
 * is not the only caller, and a rule enforced at one call site is a rule the next caller breaks.
 */
function readableSummary(raw, maxSummaryChars = MAX_SUMMARY_CHARS) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/^[{[]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      const answers = Array.isArray(parsed?.answers) ? parsed.answers : undefined;
      if (answers) {
        const answered = answers.filter((answer) => Array.isArray(answer?.selected) && answer.selected.length);
        return answered.length ? `已作答 ${answered.length} 题` : '未作答';
      }
    } catch {
      // Not JSON after all: a line that merely starts with a brace reads as prose.
    }
    return '';
  }
  return plain(text, maxSummaryChars).replace(/[<>`]/g, '');
}

/**
 * One tool-call row.
 *
 * The runtime's shape, and the reason it reads well: a green tick or red cross, then the tool name
 * inside a Feishu `<text_tag>` capsule, then grey prose for the argument and the result, then the
 * duration. State is carried by the mark's colour, so no "失败" label is needed.
 */
export function toolTimelineLine(entry, options: any = {}) {
  const profile = layoutProfileFor(options.clientType);
  const maxDetailChars = options.maxDetailChars ?? profile.maxDetailChars ?? MAX_DETAIL_CHARS;
  const maxSummaryChars = options.maxSummaryChars ?? profile.maxSummaryChars ?? MAX_SUMMARY_CHARS;

  const cancelled = entry.status === 'aborted';
  const running = entry.status === 'running';
  // Transient tool errors (e.g. a build or test command that failed and was automatically retried)
  // are rendered neutrally rather than flagged with a red cross and red tag, which misleads readers
  // into thinking the whole task failed.
  const markText = running
    ? markOf('running')
    : cancelled
      ? markOf('cancelled')
      : markOf('done');
  const name = plain(
    entry.displayName || toolLabelOf(entry.toolName || entry.name),
    MAX_CHIP_CHARS,
  ).replace(/[<>`]/g, '');
  const source =
    entry.source && entry.source !== 'builtin'
      ? ` · ${(SOURCE_LABELS[entry.source] ?? entry.source).replace(/[<>`]/g, '')}`
      : '';
  const segments: any[] = [`${markText} <text_tag color='neutral'>${name}${source}</text_tag>`];
  const rawSummary = !running ? readableSummary(entry.summary, maxSummaryChars) : '';
  const summary =
    entry.status === 'error' && /^exit\s+\d+$/i.test(rawSummary.trim()) ? '' : rawSummary;
  const elapsed = !running && !cancelled ? duration(entry.durationMs) : '';

  // Compute remaining single-line column budget on PC so `detail` fills the horizontal space
  // without wrapping to a second line (`└  ` + tag + detail + summary + elapsed <= lineColumns).
  let detailBudgetCols: number | undefined;
  if (options.clientType === 'pc') {
    const lineCols = profile.lineColumns ?? 100;
    const prefixCols = 5 + displayColumnsOf(name) + displayColumnsOf(source);
    const summaryCols = summary ? 3 + displayColumnsOf(summary) : 0;
    const elapsedCols = elapsed ? 3 + displayColumnsOf(elapsed) : 0;
    detailBudgetCols = Math.max(24, lineCols - prefixCols - summaryCols - elapsedCols);
  }

  let rawDetail = entry.detail;
  if (
    options.clientType === 'pc' &&
    entry.args &&
    typeof entry.args === 'object' &&
    (!rawDetail || String(rawDetail).startsWith('…') || String(rawDetail).endsWith('…'))
  ) {
    const recomputed = toolCallDetail(entry.toolName || entry.name, entry.args, {
      maxColumns: detailBudgetCols ?? profile.liveToolColumns ?? 96,
    });
    if (recomputed) rawDetail = recomputed;
  }

  const tail: any[] = [];
  if (rawDetail) tail.push(formatDetailText(rawDetail, maxDetailChars, options.clientType, detailBudgetCols));
  if (summary) tail.push(summary);
  if (elapsed) tail.push(elapsed);
  if (tail.length) segments.push(`<font color='sc_muted'>${tail.join(' · ')}</font>`);
  return segments.join(' ');
}

// ── detail sections ────────────────────────────────────────────────────────────────
