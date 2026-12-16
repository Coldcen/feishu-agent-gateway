/**
 * The work log: what the agent did, in the order it did it, bounded to what fits.
 *
 * One part of the process panel; the entry point is `../process.js`, which re-exports the public names
 * and nothing else — the split is an implementation detail, not a wider API.
 *
 * @module src/channels/feishu/cards/process/worklog
 */

import { escapeMarkdown, plain } from '../design/primitives.js';
import { toolCallDetail, toolLabelOf } from '../stream/toolview.js';

import { faintLine } from './detail.js';
import {
  DETAIL_ROWS_PER_TASK,
  LAYOUT_PROFILE,
  clampToColumns,
  collapseRuns,
  displayColumnsOf,
  duration,
  layoutProfileFor,
  stripMark,
  visualLines,
} from './shared.js';
import { toolTimelineLine } from './timeline.js';

/**
 * The phases a chain falls back to **when the model wrote no plan**.
 *
 * A flat list of numbered calls is not a chain: nothing is nested, so the reader cannot see the shape of
 * the work — which is exactly how "1 命令行 / 2 修改文件 / 3 命令行…" reads. Grouping the calls by what
 * they *were* gives every step children, and needs no cooperation from the model.
 *
 * Consecutive only: a turn that looks, then runs, then looks again gets two 探路 steps rather than one
 * that has been hoisted out of order. The sequence is the point of a chain.
 */
const PHASES: any[] = [
  {
    key: 'look',
    label: '探路',
    match: new Set<any>([
      'read',
      'grep',
      'glob',
      'web_search',
      'web_fetch',
      'list_dir',
      'read_image',
      'lsp',
      'cordis_inspect_query',
      'cordis_inspect_list',
    ]),
    summary: (count) => `查阅 ${count} 次`,
  },
  {
    key: 'change',
    label: '改代码',
    match: new Set<any>([
      'edit',
      'write',
      'delete',
      'multi_edit',
      'notebook_edit',
      'apply_patch',
      'present',
      'generate_image',
    ]),
    summary: (count) => `修改 ${count} 次`,
  },
  {
    key: 'run',
    label: '运行',
    match: new Set<any>([
      'bash',
      'pwsh',
      'exec_command',
      'run_code',
      'subagent',
      'subagent_fork',
      'workflow',
      'job_list',
      'job_output',
      'job_kill',
    ]),
    summary: (count) => `执行 ${count} 条`,
  },
  { key: 'other', label: '其它', match: new Set<any>(), summary: (count) => `${count} 次调用` },
];

const phaseOf = (name) =>
  PHASES.find((phase) => phase.match.has(String(name ?? ''))) ?? PHASES[PHASES.length - 1];

/** The rows of a plan-less chain, grouped into consecutive phases. */
function groupPhases(rows) {
  const groups: any[] = [];
  for (const row of rows) {
    // Plan bookkeeping is not a phase: a `todo_write` between two reads split one 探路 step into
    // 探路 · 其它 · 探路, and in a plan-less chain the plan it wrote is not shown anyway.
    if (row.name === 'todo_write') continue;
    const phase = phaseOf(row.name);
    const last = groups[groups.length - 1];
    if (last && last.phase.key === phase.key) {
      last.rows.push(row);
      last.endToolIndex = Math.max(last.endToolIndex, row.endToolIndex ?? row.toolIndex ?? 0);
    } else {
      groups.push({
        phase,
        rows: [row],
        startToolIndex: row.toolIndex ?? 0,
        endToolIndex: row.endToolIndex ?? row.toolIndex ?? 0,
      });
    }
  }
  return groups;
}

/** One phase: a numbered step, its label, and how much it holds. */
function phaseStepLine(group, index) {
  const running = group.rows.some((row) => row.status === 'running');
  const colour = running ? 'blue' : 'green';
  const spent = group.rows.reduce((sum, row) => sum + (row.durationMs ?? 0), 0);
  const callCount = group.rows.reduce((sum, row) => sum + (row.count ?? 1), 0);
  const body = `<text_tag color='${colour}'>${index + 1}</text_tag> **${group.phase.label}**  <font color='sc_muted'>${group.phase.summary(callCount)}</font>`;
  return spent > 0 ? `${body}  <font color='sc_faint'>${duration(spent)}</font>` : body;
}

/**
 * How many steps the chain will draw — the plan's, or one per row when there is no plan.
 *
 * The header prints this number, so it has to be counted exactly as {@link renderWorkLog} counts it;
 * reading `todos.length` alone said 「0 步」 above a chain of numbered rows.
 */
export function chainStepCount({ tools = [], todos = [], thoughts = [], maxTools = 40 }: any = {}) {
  const rows = buildRows(tools, maxTools, thoughts).rows;
  if (!todos.length) {
    const count = groupPhases(rows).length;
    return count === 0 && thoughts.length > 0 ? 1 : count;
  }
  const { steps } = classifyRows(rows, todos.length);
  return todos.length + steps.length;
}

/** The rows a fold draws: notable calls and collapsed runs, with the oldest dropped past the cap. */
function buildRows(tools, maxTools, thoughts: any = [], clientType = undefined) {
  const offset = Math.max(0, tools.length - maxTools);
  const shown = tools.slice(-maxTools).map((tool, idx) => ({
    ...tool,
    toolIndex: Number.isInteger(tool.toolIndex) ? tool.toolIndex : offset + idx,
  }));
  const thoughtBoundaries = new Set<any>(
    thoughts.filter((t) => t?.text && Number.isInteger(t.toolIndex)).map((t) => t.toolIndex),
  );
  return {
    rows: collapseRuns(shown, thoughtBoundaries, clientType).map((tool) => ({
      name: tool.name,
      count: tool.count ?? 1,
      detail: tool.detail ?? '',
      args: tool.args,
      summary: tool.summary ?? '',
      line: tool.line ?? toolTimelineLine(tool, { clientType }),
      index: Number.isInteger(tool.todoIndex) ? tool.todoIndex : -1,
      toolIndex: tool.toolIndex ?? 0,
      endToolIndex: tool.endToolIndex ?? tool.toolIndex ?? 0,
      status: tool.status ?? 'done',
      durationMs: tool.durationMs ?? 0,
    })),
    hidden: tools.length - shown.length,
  };
}

/** One compact thought line inside a step or phase. */
function thoughtLine(text, maxChars = 96, clientType = undefined) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').replace(/[<>`]/g, '').trim();
  if (clientType === 'pc') {
    const maxCols = (layoutProfileFor('pc').lineColumns ?? 100) - 6;
    return `└  💭 <font color='sc_muted'>${escapeMarkdown(clampToColumns(raw, maxCols))}</font>`;
  }
  const cleaned = plain(raw, maxChars).replace(/[<>`]/g, '');
  return `└  💭 <font color='sc_muted'>${cleaned}</font>`;
}

const MERGEABLE_EDIT_TOOLS = new Set<any>(['edit', 'multi_edit', 'write', 'notebook_edit', 'apply_patch']);

function rowTargetPath(row, maxColumns?: number) {
  const detailPath = String(row?.detail ?? '')
    .split(' · ')[0]
    .split(' → ')[0]
    .trim();
  if (row?.args && typeof row.args === 'object' && (!detailPath || detailPath.startsWith('…') || detailPath.endsWith('…'))) {
    const recomputed = toolCallDetail(row.name, row.args, { maxColumns: maxColumns ?? 96 });
    if (recomputed) return recomputed.split(' · ')[0].split(' → ')[0].trim();
  }
  return detailPath;
}

function sumDiffSummaries(summaries) {
  let totalAdd = 0;
  let totalDel = 0;
  let matched = 0;
  for (const s of summaries) {
    const m = String(s ?? '').trim().match(/^\+(\d+)\s*[−-](\d+)\s*行$/u);
    if (m) {
      totalAdd += Number(m[1]) || 0;
      totalDel += Number(m[2]) || 0;
      matched += 1;
    }
  }
  return matched > 0 ? `+${totalAdd} −${totalDel} 行` : '';
}

function parseDurationTokenMs(token) {
  const s = String(token ?? '').trim();
  const minSec = s.match(/^(\d+)m(?:\s*(\d+)s)?$/u);
  if (minSec) return (Number(minSec[1]) * 60 + Number(minSec[2] || 0)) * 1000;
  const sec = s.match(/^(\d+(?:\.\d+)?)s$/u);
  if (sec) return Math.round(Number(sec[1]) * 1000);
  const ms = s.match(/^(\d+)ms$/u);
  if (ms) return Number(ms[1]);
  return 0;
}

function formatMergedEditRow(run, clientType) {
  if (run.length === 1) return childLine(run[0].line);
  const profile = layoutProfileFor(clientType);
  const first = run[0];
  const last = run[run.length - 1];
  const totalCount = run.reduce((sum, r) => sum + (r.count ?? 1), 0);
  const totalMs = run.reduce((sum, r) => sum + (r.durationMs ?? 0), 0);
  const label = plain(toolLabelOf(first.name), 24).replace(/[<>`]/g, '');
  const summedDiff = sumDiffSummaries(run.map((r) => r.summary));
  const lastSummary =
    summedDiff ||
    plain(String(last.summary ?? '').trim(), profile.maxSummaryChars ?? 44).replace(/[<>`]/g, '');
  const validSummary = lastSummary && !/^[{[]/.test(lastSummary) ? lastSummary : '';
  const elapsed = duration(totalMs);

  let rawPath = rowTargetPath(first, profile.liveToolColumns ?? 96);
  let target = '';
  if (clientType === 'mobile' && rawPath.includes('/') && [...rawPath].length > profile.maxDetailChars) {
    const parts = rawPath.split('/').filter(Boolean);
    const base = parts[parts.length - 1] || rawPath;
    const parent = parts.length > 1 ? parts[parts.length - 2] : '';
    const short = parent ? `…/${parent}/${base}` : `…/${base}`;
    rawPath = [...short].length <= profile.maxDetailChars ? short : `…/${base}`;
    target = plain(rawPath, profile.maxDetailChars ?? 80);
  } else if (clientType === 'pc') {
    const lineCols = profile.lineColumns ?? 100;
    const prefixCols = 5 + displayColumnsOf(`${label} ×${totalCount}`);
    const summaryCols = validSummary ? 3 + displayColumnsOf(validSummary) : 0;
    const elapsedCols = elapsed ? 3 + displayColumnsOf(elapsed) : 0;
    const budgetCols = Math.max(24, lineCols - prefixCols - summaryCols - elapsedCols);
    target = escapeMarkdown(clampToColumns(rawPath, budgetCols));
  } else {
    target = plain(rawPath, profile.maxDetailChars ?? 80);
  }

  const tail: any[] = [];
  if (target) tail.push(target);
  if (validSummary) tail.push(validSummary);
  if (elapsed) tail.push(elapsed);
  const suffix = tail.length ? ` <font color='sc_muted'>${tail.join(' · ')}</font>` : '';
  return `└  <text_tag color='neutral'>${label} ×${totalCount}</text_tag>${suffix}`;
}

/**
 * Interleave thought items and tool rows in chronological `toolIndex` order so each thought sits
 * directly above the tool call it triggered rather than piling up at the top of a phase/step,
 * while collapsing consecutive same-file edits into a single `×N` row.
 */
function interleaveThoughtsAndRows(thoughts, rows, maxThoughtChars = 96, clientType = undefined) {
  const out: any[] = [];
  let tIdx = 0;
  let editRun: any[] = [];
  const flushEditRun = () => {
    if (editRun.length === 0) return;
    out.push(formatMergedEditRow(editRun, clientType));
    editRun = [];
  };

  for (const row of rows) {
    const rowEnd = row.endToolIndex ?? row.toolIndex ?? 0;
    let emittedThought = false;
    while (tIdx < thoughts.length) {
      const ti = Number.isInteger(thoughts[tIdx].toolIndex) ? thoughts[tIdx].toolIndex : 0;
      if (ti <= rowEnd) {
        flushEditRun();
        out.push(thoughtLine(thoughts[tIdx].text, maxThoughtChars, clientType));
        tIdx += 1;
        emittedThought = true;
      } else {
        break;
      }
    }
    const target = rowTargetPath(row);
    const canMergeEdit =
      MERGEABLE_EDIT_TOOLS.has(String(row.name ?? '')) &&
      row.status === 'done' &&
      Boolean(target);
    if (
      !emittedThought &&
      canMergeEdit &&
      editRun.length > 0 &&
      editRun[0].name === row.name &&
      rowTargetPath(editRun[0]) === target
    ) {
      editRun.push(row);
    } else {
      flushEditRun();
      if (canMergeEdit) {
        editRun.push(row);
      } else {
        out.push(childLine(row.line));
      }
    }
  }
  flushEditRun();
  while (tIdx < thoughts.length) {
    out.push(thoughtLine(thoughts[tIdx].text, maxThoughtChars, clientType));
    tIdx += 1;
  }
  return out;
}

/**
 * Split the rows into the ones that belong to a step and the ones that are steps themselves.
 *
 * **One predicate, used by the drawing and by the count.** A call belongs to a step only while that step
 * still exists: a `todo_write` that replaces a five-item plan with three leaves the older rows pointing
 * at indexes 3 and 4, and treating "not in the current plan" as neither nested nor a step dropped the
 * row out of the panel entirely. The same off-by-one made the header say 「2 步」 above a chain numbered
 * to 3 whenever a call ran after every plan item was completed — which is how most turns end.
 */
function classifyRows(rows, todoCount) {
  const nested = new Map<any, any>();
  const steps: any[] = [];
  for (const row of rows) {
    // Plan bookkeeping (`todo_write`) is already represented by the numbered todo spine itself;
    // drawing `更新计划 N 项` as separate top-level steps or child rows clutters the chain.
    if (row.name === 'todo_write') continue;
    if (row.index >= 0 && row.index < todoCount) {
      nested.set(row.index, [...(nested.get(row.index) ?? []), row]);
    } else {
      steps.push(row);
    }
  }
  return { nested, steps };
}

/**
 * The panel body: the plan, with the work nested under the step it served.
 *
 * A flat scroll of tool rows is a blur on a long turn — twenty calls read as twenty lines with no
 * shape, and the reader cannot tell a phase boundary from a retry. The plan is the model's own
 * statement of what it is doing, so it makes the better spine: each step, and beneath it the calls
 * that step actually took.
 *
 * Which step a call served is inferred from the plan itself — the tool ran while that step was
 * `in_progress`. It is an approximation, and a good one: the model rewrites its plan as it learns, and
 * the step in progress at the time is exactly what it believed it was doing.
 *
 * **With no plan the channel groups the calls into phases instead** (探路 / 改代码 / 运行), so every
 * step has children either way: a plan changes what the chain says, not what it looks like.
 *
 * @param {object} input
 * @param {object[]} [input.tools]
 * @param {object[]} [input.todos]
 * @param {Array<{text: string, todoIndex?: number, toolIndex?: number}>} [input.thoughts]
 * @param {number} [input.maxTools] Rows kept, newest last.
 * @param {number} [input.maxLines] Rendered lines kept, counted the way the client wraps them.
 * @param {'pc' | 'mobile'} [input.clientType] PC wide vs mobile compact layout budget.
 */
export function renderWorkLog({
  tools = [],
  todos = [],
  thoughts = [],
  maxTools = 40,
  maxLines,
  clientType,
}: any = {}) {
  const profile = layoutProfileFor(clientType);
  const effectiveMaxLines = maxLines ?? profile.windowLines;
  const maxThoughtChars = profile.maxThoughtChars ?? 96;
  const { rows, hidden } = buildRows(tools, maxTools, thoughts, clientType);
  const lines: any[] = [];
  // The note belongs to the cap, not to one of the groups: a plan with no pre-plan calls used to drop
  // `maxTools`-overflow rows without a word.
  if (hidden > 0) lines.push(faintLine(`（前 ${hidden} 条已省略）`));

  // **No plan: phases, so there is still a chain.** Every step here has children, which is the shape the
  // reader recognised in the preview and did not get from a flat numbered list.
  if (!todos.length) {
    const groups = groupPhases(rows);
    if (!groups.length) {
      if (thoughts.length) {
        lines.push(`<text_tag color='blue'>1</text_tag> **思考**`);
        for (const item of thoughts) {
          if (item?.text) lines.push(thoughtLine(item.text, maxThoughtChars, clientType));
        }
      }
      return boundWindow(lines, effectiveMaxLines, profile, { hasPlan: false });
    }
    let minToolIdx = -Infinity;
    groups.forEach((group, index) => {
      const isLast = index === groups.length - 1;
      const nextStart = isLast ? Infinity : (groups[index + 1].startToolIndex ?? Infinity);
      const groupThoughts = thoughts.filter((item) => {
        if (!item?.text) return false;
        const ti = Number.isInteger(item.toolIndex) ? item.toolIndex : 0;
        return ti >= minToolIdx && (isLast ? true : ti < nextStart);
      });
      minToolIdx = nextStart;
      lines.push(phaseStepLine(group, index));
      lines.push(...interleaveThoughtsAndRows(groupThoughts, group.rows, maxThoughtChars, clientType));
    });
    return boundWindow(lines, effectiveMaxLines, profile, { hasPlan: false });
  }

  const { nested, steps } = classifyRows(rows, todos.length);
  const prePlanThoughts = thoughts.filter(
    (item) => item?.text && (!Number.isInteger(item.todoIndex) || item.todoIndex < 0 || item.todoIndex >= todos.length),
  );
  // **Calls that ran before the model wrote a plan are steps too.** The chain is the sequence of the
  // work, and the first entries of it happened before there was a plan — so they are numbered like any
  // other and the plan's numbering continues after them. Leaving them as raw rows put unnumbered lines
  // above a numbered chain, which is the one thing this shape exists to stop happening.
  if (steps.length) {
    lines.push(...steps.map((row, index) => syntheticStepLine(row.line, row.status, index)));
    for (const item of prePlanThoughts) {
      lines.push(thoughtLine(item.text, maxThoughtChars, clientType));
    }
  }
  const offset = steps.length;
  const maxTodoChars = profile.maxTodoChars ?? 60;
  todos.forEach((todo, index) => {
    // Grouped once, not filtered twice per todo: the step's time and its children are the same list.
    const children = nested.get(index) ?? [];
    const stepThoughts: any[] = [
      ...(index === 0 && !steps.length ? prePlanThoughts : []),
      ...thoughts.filter((item) => item?.text && item.todoIndex === index),
    ];
    lines.push(
      todoStepLine(
        todo,
        index + offset,
        children.reduce((sum, row) => sum + (row.durationMs ?? 0), 0),
        maxTodoChars,
        clientType,
      ),
    );
    lines.push(...interleaveThoughtsAndRows(stepThoughts, children, maxThoughtChars, clientType));
  });
  return boundWindow(lines, effectiveMaxLines, profile, { hasPlan: true });
}

/**
 * The tail of a work log that fits the window.
 *
 * This is the bound the module's contract has always claimed and never applied: a plan the model
 * rewrites two hundred times, or forty long commands, produced a panel element of unbounded height —
 * and a card past CardKit's size limit is not truncated, it is **rejected**, so the reader would see
 * a reply that simply never updated again. Measuring in *rendered* lines rather than source lines is
 * what makes the number mean what it says: one `bash` command wraps to three lines on a phone.
 *
 * The marker is deliberate: silently dropping the front of a work log reads as "the agent did
 * nothing", which is the one thing this panel exists to disprove.
 */
function boundWindow(lines, maxLines, profile = LAYOUT_PROFILE.default, options: any = {}) {
  const charsPerLine = profile.charsPerLine ?? 22;
  const detailRowsPerTask = profile.detailRowsPerTask ?? DETAIL_ROWS_PER_TASK;
  const text = lines.join('\n');
  if (!text || maxLines <= 0) return text;
  // When a multi-step plan (`hasPlan && >= 3 steps`) has many child rows, cap each task to
  // `detailRowsPerTask` so an 8-step plan keeps every plan title intact without dumping 40 child lines.
  const groups = groupBySpine(lines);
  const maxChildrenInAnyGroup = groups.reduce((max, g) => Math.max(max, g.children.length), 0);
  const exceedsPerTaskCap = Boolean(options?.hasPlan) && groups.length >= 3 && maxChildrenInAnyGroup > detailRowsPerTask;
  if (!exceedsPerTaskCap && visualLines(text, charsPerLine) <= maxLines) return text;
  for (let allowance = detailRowsPerTask; allowance >= 2; allowance -= 1) {
    const uniform = groups.map((g) => (g.children.length > 0 ? allowance : 0));
    const candidate = composeWithAllowances(groups, uniform, 0, false);
    if (visualLines(candidate, charsPerLine) <= maxLines) {
      return upgradeGroupAllowances(groups, uniform, maxLines, 0, false, allowance + 1, profile);
    }
  }

  // Try giving EVERY step with children at least 1 expanded detail row, progressively compacting
  // child line lengths before falling back to bottom-up allocation.
  const singleLineChars = charsPerLine >= 40 ? Math.min(80, Math.round(charsPerLine * 1.4)) : Math.min(22, charsPerLine);
  const doubleLineChars = charsPerLine >= 40 ? Math.min(120, charsPerLine * 2) : Math.min(42, charsPerLine * 2);
  const specs: any[] = [
    { maxChildChars: 0, foldMore: false },
    { maxChildChars: 0, foldMore: true },
    { maxChildChars: doubleLineChars, foldMore: false },
    { maxChildChars: doubleLineChars, foldMore: true },
    { maxChildChars: singleLineChars, foldMore: false },
    { maxChildChars: singleLineChars, foldMore: true },
  ];
  for (const { maxChildChars, foldMore } of specs) {
    const baseAllowances = groups.map((g) => (g.children.length > 0 ? 1 : 0));
    const candidate = composeWithAllowances(groups, baseAllowances, maxChildChars, foldMore);
    if (visualLines(candidate, charsPerLine) <= maxLines) {
      return upgradeGroupAllowances(groups, baseAllowances, maxLines, maxChildChars, foldMore, 2, profile);
    }
  }

  // When `maxLines` is smaller than the number of groups, allocate detail rows bottom-up from the
  // newest groups so the bottom of the chain always displays its full details.
  const partialAllowances = groups.map(() => 0);
  return upgradeGroupAllowances(groups, partialAllowances, maxLines, singleLineChars, true, 1, profile);
}

/**
 * Greedily increase per-step child row allowances from `startTarget` up to `DETAIL_ROWS_PER_TASK`,
 * prioritizing failed steps first and then newest steps to oldest.
 */
function upgradeGroupAllowances(
  groups,
  allowances,
  maxLines,
  maxChildChars,
  foldMore,
  startTarget = 2,
  profile = LAYOUT_PROFILE.default,
) {
  const charsPerLine = profile.charsPerLine ?? 22;
  const detailRowsPerTask = profile.detailRowsPerTask ?? DETAIL_ROWS_PER_TASK;
  const countTools = (group) => group.children.filter((c) => !c.includes('💭')).length;
  const buildPriority = (requireUnshownTools) => {
    const order: any[] = [];
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      if (groups[i].children.length === 0) continue;
      if (requireUnshownTools && countTools(groups[i]) <= 1 && startTarget > 1) continue;
      const isFailed =
        groups[i].header.includes("color='red'") ||
        groups[i].children.some((c) => c.includes('✕'));
      if (isFailed) order.push(i);
    }
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      if (groups[i].children.length === 0) continue;
      if (requireUnshownTools && countTools(groups[i]) <= 1 && startTarget > 1) continue;
      if (!order.includes(i)) order.push(i);
    }
    return order;
  };

  const current: any[] = [...allowances];
  // Pass 1: upgrade steps that still have unshown tool rows (so multi-tool phases get 2-3 tool rows
  // before single-tool phases spend budget on extra `💭` thought rows).
  const toolPriority = buildPriority(true);
  for (let target = startTarget; target <= detailRowsPerTask; target += 1) {
    for (const idx of toolPriority) {
      const maxUseful = Math.max(countTools(groups[idx]), startTarget === 1 ? 1 : 0);
      if (maxUseful < target || current[idx] >= target) continue;
      const prev = current[idx];
      current[idx] = target;
      const candidate = composeWithAllowances(groups, current, maxChildChars, foldMore);
      if (visualLines(candidate, charsPerLine) > maxLines) {
        current[idx] = prev;
      }
    }
  }

  // Pass 2: use any remaining line budget to include thought lines (`💭`) up to `detailRowsPerTask`.
  const allPriority = buildPriority(false);
  for (let target = startTarget; target <= detailRowsPerTask; target += 1) {
    for (const idx of allPriority) {
      if (groups[idx].children.length < target || current[idx] >= target) continue;
      const prev = current[idx];
      current[idx] = target;
      const candidate = composeWithAllowances(groups, current, maxChildChars, foldMore);
      if (visualLines(candidate, charsPerLine) > maxLines) {
        current[idx] = prev;
      }
    }
  }
  return composeWithAllowances(groups, current, maxChildChars, foldMore);
}

/**
 * Pick the `allowance` most informative child lines from a group's `children`,
 * ensuring tool execution rows (especially failed `✕` rows and distinct file/command targets)
 * are never crowded out by `💭` thought lines.
 */
function selectGroupChildren(children, allowance, isLastGroup = false) {
  if (allowance <= 0 || children.length === 0) {
    return { kept: [], omitted: children.length };
  }
  const toolIndices: any[] = [];
  for (let i = 0; i < children.length; i += 1) {
    if (!children[i].includes('💭')) toolIndices.push(i);
  }
  if (allowance >= children.length) {
    return { kept: children, omitted: 0 };
  }

  const extractTargetKey = (line) => {
    const tagMatch = line.match(/<text_tag[^>]*>([^<]*)<\/text_tag>/u);
    const fontMatch = line.match(/<font color='sc_muted'>([^·<]*)/u);
    const tag = (tagMatch?.[1] ?? '').replace(/\s*×\d+$/u, '').trim();
    const target = (fontMatch?.[1] ?? '').trim();
    return target ? `${tag}\0${target}` : '';
  };

  const rowStepCount = (line) => {
    const tagMatch = line.match(/<text_tag[^>]*>[^<]*×(\d+)<\/text_tag>/u);
    return tagMatch ? Number(tagMatch[1]) || 1 : 1;
  };

  // Count how many times each distinct `(tool, target)` appears in this group so repeated edits
  // on the same file separated by thoughts still display `×N` (with summed diff & duration) when collapsed.
  const targetCounts = new Map<any, any>();
  const targetStats = new Map<any, any>();
  let totalToolCalls = 0;
  for (const idx of toolIndices) {
    const line = children[idx];
    const stepCount = rowStepCount(line);
    totalToolCalls += stepCount;
    const key = extractTargetKey(line);
    if (!key) continue;
    targetCounts.set(key, (targetCounts.get(key) ?? 0) + stepCount);
    const stat = targetStats.get(key) ?? { add: 0, del: 0, hasDiff: false, ms: 0 };
    const fontInner = line.match(/<font color='sc_muted'>([^<]*)<\/font>/u)?.[1] ?? '';
    for (const part of fontInner.split(' · ').slice(1)) {
      const dm = part.trim().match(/^\+(\d+)\s*[−-](\d+)\s*行$/u);
      if (dm) {
        stat.add += Number(dm[1]) || 0;
        stat.del += Number(dm[2]) || 0;
        stat.hasDiff = true;
      } else {
        const ms = parseDurationTokenMs(part);
        if (ms > 0) stat.ms += ms;
      }
    }
    targetStats.set(key, stat);
  }

  const chosen = new Set<any>();
  if (isLastGroup && toolIndices.length > 0) {
    chosen.add(toolIndices[toolIndices.length - 1]);
  }
  for (let i = children.length - 1; i >= 0 && chosen.size < allowance; i -= 1) {
    if (children[i].includes('✕')) chosen.add(i);
  }

  const seenTargets = new Set<any>(
    [...chosen].map((idx) => extractTargetKey(children[idx])).filter(Boolean),
  );

  for (let t = toolIndices.length - 1; t >= 0 && chosen.size < allowance; t -= 1) {
    const idx = toolIndices[t];
    if (chosen.has(idx)) continue;
    const key = extractTargetKey(children[idx]);
    if (!key || !seenTargets.has(key)) {
      if (key) seenTargets.add(key);
      chosen.add(idx);
    }
  }
  for (let t = toolIndices.length - 1; t >= 0 && chosen.size < allowance; t -= 1) {
    const idx = toolIndices[t];
    if (!chosen.has(idx)) chosen.add(idx);
  }
  for (let i = children.length - 1; i >= 0 && chosen.size < allowance; i -= 1) {
    if (!chosen.has(i)) chosen.add(i);
  }

  const sortedIndices = [...chosen].sort((a, b) => a - b);
  // Count how many chosen rows share each targetKey so we only roll up `×N` when a single row
  // stands in for all `N` occurrences of that target in the group.
  const chosenKeyCounts = new Map<any, any>();
  for (const idx of sortedIndices) {
    if (children[idx].includes('💭')) continue;
    const key = extractTargetKey(children[idx]);
    if (key) chosenKeyCounts.set(key, (chosenKeyCounts.get(key) ?? 0) + 1);
  }

  let coveredToolCalls = 0;
  const kept = sortedIndices.map((idx) => {
    const line = children[idx];
    if (line.includes('💭')) return line;
    const key = extractTargetKey(line);
    const totalForKey = key ? (targetCounts.get(key) ?? 1) : 1;
    if (key && totalForKey > 1 && chosenKeyCounts.get(key) === 1 && !/<text_tag[^>]*>[^<]*×\d+<\/text_tag>/u.test(line)) {
      coveredToolCalls += totalForKey;
      let rolled = line.replace(/(<text_tag[^>]*>[^<]*)(<\/text_tag>)/u, `$1 ×${totalForKey}$2`);
      const stat = targetStats.get(key);
      if (stat) {
        if (stat.hasDiff) {
          rolled = rolled.replace(/\+\d+\s*[−-]\d+\s*行/u, `+${stat.add} −${stat.del} 行`);
        }
        if (stat.ms > 0) {
          const totalDur = duration(stat.ms);
          if (totalDur) {
            rolled = rolled.replace(/(\s·\s)(?:\d+m(?:\s*\d+s)?|\d+(?:\.\d+)?s|\d+ms)(<\/font>)/u, `$1${totalDur}$2`);
          }
        }
      }
      return rolled;
    }
    coveredToolCalls += rowStepCount(line);
    return line;
  });

  const omitted =
    toolIndices.length > 0
      ? Math.max(0, totalToolCalls - coveredToolCalls)
      : children.length - kept.length;
  return { kept, omitted };
}

/**
 * Compact a child line (`└ ...`) so its visible character count does not exceed `maxVisibleChars`,
 * preserving `<text_tag>`, file basenames, and trailing duration/summary tokens.
 */
function compactChildLine(line, maxVisibleChars) {
  if (!maxVisibleChars || visualLines(line) <= Math.ceil(maxVisibleChars / 22)) return line;
  const fontMatch = line.match(/^(.*?)<font color='sc_muted'>([^<]*)<\/font>\s*$/u);
  if (!fontMatch) return line;
  const [, prefix, inner] = fontMatch;
  const prefixVisible = prefix
    .replace(/^> /u, '')
    .replace(/<[^>]+>/gu, '')
    .replace(/&nbsp;/gu, ' ');
  const prefixLen = [...prefixVisible].length;
  const budget = Math.max(6, maxVisibleChars - prefixLen);
  const parts = inner
    .split(' · ')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return line;

  const clipSegment = (seg, maxLen) => {
    const raw = seg.replace(/\\([\\`*_{}[\]()#+\-.!~|])/gu, '$1');
    const chars: any[] = [...raw];
    if (chars.length <= maxLen) return seg;
    if (maxLen <= 1) return escapeMarkdown(chars.slice(0, Math.max(1, maxLen)).join(''));
    if (raw.includes('/') && !raw.includes(' ')) {
      const base = raw.split('/').pop() || raw;
      const baseChars: any[] = [...base];
      if (baseChars.length <= maxLen && maxLen < baseChars.length + 2) {
        return escapeMarkdown(base);
      }
      return `…${escapeMarkdown(chars.slice(-(maxLen - 1)).join(''))}`;
    }
    return `${escapeMarkdown(chars.slice(0, maxLen - 1).join(''))}…`;
  };

  if (parts.length === 1) {
    return `${prefix}<font color='sc_muted'>${clipSegment(parts[0], budget)}</font>`;
  }

  const firstRaw = parts[0].replace(/\\([\\`*_{}[\]()#+\-.!~|])/gu, '$1');
  const firstBaseLen =
    firstRaw.includes('/') && !firstRaw.includes(' ')
      ? [...(firstRaw.split('/').pop() || firstRaw)].length
      : 0;

  const lastPart = parts[parts.length - 1];
  const lastLen = [...lastPart].length;
  if (lastLen + 3 < budget) {
    const headBudget = budget - lastLen - 3;
    if (firstBaseLen > 0 && headBudget < Math.min(firstBaseLen, 10)) {
      return `${prefix}<font color='sc_muted'>${clipSegment(parts[0], budget)}</font>`;
    }
    if (parts.length >= 3) {
      const midPart = parts[parts.length - 2];
      const midLen = [...midPart].length;
      if (midLen + 3 + 8 <= headBudget) {
        const detailBudget = headBudget - midLen - 3;
        return `${prefix}<font color='sc_muted'>${clipSegment(parts[0], detailBudget)} · ${midPart} · ${lastPart}</font>`;
      }
    }
    return `${prefix}<font color='sc_muted'>${clipSegment(parts[0], headBudget)} · ${lastPart}</font>`;
  }
  return `${prefix}<font color='sc_muted'>${clipSegment(inner, budget)}</font>`;
}

/**
 * The lines grouped by the step they belong to.
 *
 * A step is any line that is not one of its own `└` rows — the numbered spine, a phase heading, and the
 * 「前 N 条已省略」 preamble all lead a group, which is what keeps each of them attached to what follows.
 */
function groupBySpine(lines) {
  const groups: any[] = [];
  for (const line of lines) {
    if (line.startsWith('└') && groups.length > 0) groups[groups.length - 1].children.push(line);
    else groups.push({ header: line, children: [] });
  }
  return groups;
}

/**
 * Render the grouped spine with per-group child row allowances.
 */
function composeWithAllowances(groups, allowances, maxChildChars = 0, foldMore = false) {
  const out: any[] = [faintLine('（过程较长，只显示最近的部分）')];
  let lastChildGroupIdx = -1;
  let lastOmittedGroupIdx = -1;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    if (lastChildGroupIdx < 0 && groups[i].children.length > 0) {
      lastChildGroupIdx = i;
    }
    if (
      lastOmittedGroupIdx < 0 &&
      groups[i].children.length > 0 &&
      (allowances[i] ?? 0) > 0 &&
      groups[i].children.length > (allowances[i] ?? 0)
    ) {
      lastOmittedGroupIdx = i;
    }
  }

  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i];
    const allowance = allowances[i] ?? 0;
    out.push(group.header);
    if (group.children.length === 0 || allowance <= 0) continue;
    const { kept, omitted } = selectGroupChildren(
      group.children,
      allowance,
      i === lastChildGroupIdx,
    );
    if (omitted > 0 && (!foldMore || i === lastOmittedGroupIdx)) {
      out.push(faintLine(`└ … 还有 ${omitted} 条`));
    }
    for (const child of kept) {
      out.push(maxChildChars > 0 ? compactChildLine(child, maxChildChars) : child);
    }
  }
  return out.join('\n');
}

/**
 * A plan step: the **numbered spine** of the work log.
 *
 * The number is a Feishu `text_tag`, not a typed `①`. The tag is a native component with its own
 * rounded background, and **its colour carries the state** — green done, blue running, neutral pending
 * — so one element answers both "which step is this" and "how far did it get". It is also the only
 * option here: CardKit rejects `standard_icon` outside a button or a panel header, and a panel header
 * has exactly one icon.
 *
 * The step's text is the model's own plan line, verbatim. When that line is written as
 * "做什么，为什么", the reader gets the reasoning for free — which is what makes this a chain of
 * thought rather than a task list. Nothing here invents a reason to fill the space.
 */
function todoStepLine(todo, index, childMs = 0, maxTodoChars = 60, clientType = undefined) {
  const status = todo?.status;
  const colour = status === 'completed' ? 'green' : status === 'in_progress' ? 'blue' : 'neutral';
  // **A step's time is its children's.** A `todo_write` item carries text and status and nothing else —
  // no clock — so reading `todo.durationMs` (which this used to do) always found `undefined` and every
  // finished step printed no time at all in production. The calls underneath it do carry one. The test
  // that covered this passed only because its fixture invented the field.
  // **Zero is not a duration.** A completed step with no finished call under it has no clock at all, and
  // `duration(0)` printed `<0.1s` — a measurement the panel never took.
  const spentMs = Number.isFinite(todo?.durationMs) ? todo.durationMs : childMs;
  const spent = status === 'completed' && spentMs > 0 ? duration(spentMs) : '';
  let contentText = '';
  if (clientType === 'pc') {
    const lineCols = layoutProfileFor('pc').lineColumns ?? 100;
    const spentCols = spent ? 2 + displayColumnsOf(spent) : 0;
    const budgetCols = Math.max(24, lineCols - 5 - spentCols);
    contentText = escapeMarkdown(clampToColumns(todo?.content, budgetCols));
  } else {
    contentText = plain(todo?.content, maxTodoChars);
  }
  const body = `<text_tag color='${colour}'>${index + 1}</text_tag> **${contentText}**`;
  return spent ? `${body}  <font color='sc_faint'>${spent}</font>` : body;
}

/**
 * A call, sitting under the step it belongs to.
 *
 * **`└`, not the four spaces this used to indent with.** A markdown line that starts with four spaces
 * *is a code block*, so every nested row was drawn as monospace grey slab bolted under a sentence —
 * the most likely single source of the "uncoordinated" look this fold had, and invisible in any test
 * because the string itself was still correct.
 *
 * The tick goes too: the step above already carries a green tag, so a second green tick on every child
 * is noise. A failure keeps its ✕ — the one row state that must stay visible wherever it appears.
 */
function childLine(line) {
  return `└  ${stripMark(line)}`;
}

/**
 * A row with no plan to belong to, numbered the same way a step is.
 *
 * A model that never wrote a plan produced a flat log — and a flat log is the shape this fold exists to
 * stop being. Numbering the rows keeps the chain's skeleton identical either way: **whether a plan
 * exists changes what the chain says, never what it looks like.**
 */
function syntheticStepLine(line, status, index) {
  const colour = status === 'running' ? 'blue' : 'green';
  return `<text_tag color='${colour}'>${index + 1}</text_tag> ${stripMark(line)}`;
}

/**
 * How many step rows a fold will carry. Older rows collapse into one omission line.
 *
 * A third less than the last window. Twenty steps, each with a sentence and a call, was still
 * a wall after the reader opened the fold. What remains is the recent screenful.
 */
function chainStepCap(clientType) {
  if (clientType === 'mobile') return 8;
  return 13;
}

/** How many tool calls are drawn before the rest become 「较早的 N 次调用已省略」. */
const CHAIN_TOOL_CAP = 13;

function clipText(text, max) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > max ? `${normalized.slice(0, Math.max(1, max - 1))}…` : normalized;
}

/**
 * One line of a thought, in display columns.
 *
 * The sentence introduces the calls under it. A second line is what made an opened fold a
 * wall of paragraphs. The cut stays on a word boundary.
 */
function thoughtColumns(clientType) {
  if (clientType === 'mobile') return 42;
  if (clientType === 'pc') return 96;
  return 64;
}

function clipThought(text, maxColumns) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized || displayColumnsOf(normalized) <= maxColumns) return normalized;
  const chars = [...normalized];
  const budget = Math.max(4, maxColumns - 1);
  let used = 0;
  let end = 0;
  for (; end < chars.length; end += 1) {
    const width = displayColumnsOf(chars[end]);
    if (used + width > budget) break;
    used += width;
  }
  let cut = end;
  // The cut sits on the last column. Only an ASCII word is stepped back, and only when that
  // word is a short tail — a long token stays cut at the column rather than emptying the line.
  if (end < chars.length && /[A-Za-z0-9]/.test(chars[end]) && /[A-Za-z0-9]/.test(chars[end - 1] ?? '')) {
    let index = end;
    while (index > 0 && /[A-Za-z0-9]/.test(chars[index - 1])) index -= 1;
    if (index > Math.floor(end * 0.75)) cut = index;
  }
  const kept = chars.slice(0, Math.max(1, cut)).join('').trimEnd();
  return `${kept}…`;
}

/** The sentence the engine spoke, as one block the row can wrap. No mid-word break. */
function thoughtDisplay(spoken, clientType) {
  const flat = String(spoken || '').replace(/\s+/g, ' ').trim();
  return clipThought(flat, thoughtColumns(clientType));
}

/** A tool result that is a JSON envelope is not something to print on the step. */
function readableBit(text, max) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  if (/^[{[]/.test(raw)) {
    try {
      const parsed = JSON.parse(raw);
      const answers = Array.isArray(parsed?.answers) ? parsed.answers : undefined;
      if (answers) {
        const answered = answers.filter((answer) => Array.isArray(answer?.selected) && answer.selected.length);
        return answered.length ? `已作答 ${answered.length} 题` : '未作答';
      }
    } catch {
      // A line that only starts with a brace is still prose.
    }
    return '';
  }
  return clipText(raw, max);
}

/** Every sentence the engine actually spoke for this step, in order, without a phase label. */
function chainSpoken(items, clientType) {
  const maxChars = Math.max(layoutProfileFor(clientType).maxThoughtChars ?? 96, 480);
  const lines = [];
  for (const item of items ?? []) {
    const text = clipText(item?.text, maxChars);
    if (text && lines.at(-1) !== text) lines.push(text);
  }
  return lines.join('\n');
}


function chainTitle(tool, _clientType?) {
  const label = clipText(toolLabelOf(tool?.name), 16);
  const raw = String(tool?.detail || '').split(' · ')[0].split(' → ')[0].trim();
  const detail = chainDetail(raw);
  if (label && detail) return `${label} ${detail}`;
  return label || detail || '进行中';
}

/** A fold row names the file, not the absolute path that wrapped every line. */
function chainDetail(raw) {
  const text = readableBit(raw, 240);
  if (!text) return '';
  if (isPathDetail(text)) return shortenChainPath(text);
  return readableBit(raw, 64);
}

function isPathDetail(text) {
  if (/\s/u.test(text) && !text.startsWith('/')) return false;
  return text.includes('/') && text.split('/').filter(Boolean).length >= 3;
}

function shortenChainPath(text) {
  const clean = String(text).replace(/\\/g, '/');
  const marker = clean.lastIndexOf('/src/');
  const body = marker >= 0 ? clean.slice(marker + 1) : clean.replace(/^\/+/u, '');
  const parts = body.split('/').filter(Boolean);
  if (parts.length <= 2) return body;
  return `…/${parts.slice(-2).join('/')}`;
}

function chainResultLine(tool, clientType) {
  const profile = layoutProfileFor(clientType);
  const summary = readableBit(tool?.summary, Math.max(profile.maxSummaryChars ?? 44, 80));
  const interrupted = tool?.status === 'aborted' && summary !== '已中断' ? '已中断' : '';
  return [summary, interrupted].filter(Boolean).join(' · ');
}

function toolIcon(tool) {
  const name = String(tool?.name ?? '').toLowerCase();
  if (/bash|shell|pwsh|exec|command/.test(name)) return 'command_outlined';
  if (/edit|write|patch|delete/.test(name)) return 'edit_outlined';
  if (/grep|glob|search|find|knowledge|introspect|inspect/.test(name)) return 'search-outline_outlined';
  if (/read|list_dir/.test(name)) return 'file-link-text_outlined';
  return 'code_outlined';
}

function burstKey(tool) {
  const name = String(tool?.name ?? '').toLowerCase();
  if (/grep|glob|search|find|knowledge|introspect|inspect|read|list_dir/.test(name)) return 'look';
  if (/edit|write|patch|delete|bash|shell|pwsh|exec|command/.test(name)) return 'change';
  return name || 'tool';
}

function callLine(tool, clientType) {
  const action = chainTitle(tool, clientType);
  const result = chainResultLine(tool, clientType);
  return [action, result].filter(Boolean).join(' · ');
}

function applyExpanded(steps, _collapseAll) {
  return steps.map((step) => ({ ...step, expanded: false }));
}

/**
 * The chain as a few sentences, not a row per tool call.
 *
 * Consecutive lookups stay on the sentence that introduced them. A new sentence, or a switch
 * from reading to editing, starts the next row. The header is that sentence. The body is the
 * calls, so opening the row shows what actually ran. Phase names such as 探路 / 编辑 / 运行
 * are not used.
 *
 * @returns {{omitText: string, steps: object[]}}
 */
export function buildChainSteps({
  tools = [],
  todos = [],
  thoughts = [],
  maxTools = CHAIN_TOOL_CAP,
  clientType,
  collapseAll = false,
}: any = {}) {
  const plan = (todos ?? [])
    .filter((todo) => String(todo?.content ?? '').trim())
    .map((todo) => ({
      content: String(todo.content).trim(),
      status: todo.status === 'completed' || todo.status === 'in_progress' ? todo.status : 'pending',
    }));
  const offset = Math.max(0, tools.length - maxTools);
  const shown = tools.slice(offset);
  const groups = [];
  for (let i = 0; i < shown.length; i += 1) {
    const index = offset + i;
    const tool = shown[i];
    if (String(tool?.name ?? '').toLowerCase() === 'todo_write') continue;
    const related = (thoughts ?? []).filter((item) => item?.text && (item.toolIndex ?? 0) === index);
    const spoken = chainSpoken(related, clientType);
    const key = burstKey(tool);
    const last = groups.at(-1);
    const newWords = Boolean(spoken) && spoken !== last?.spoken;
    if (!last || newWords || last.key !== key) {
      groups.push({ key, spoken: spoken || '', tools: [tool], running: tool?.status === 'running' });
    } else {
      last.tools.push(tool);
      if (tool?.status === 'running') last.running = true;
    }
  }
  const records = groups.map((group, index) => {
    const calls = group.tools
      .map((tool) => ({ text: callLine(tool, clientType), icon: toolIcon(tool) }))
      .filter((call) => call.text);
    const lines = calls.map((call) => call.text);
    const only = group.tools.length === 1 ? lines[0] : '';
    const spoken = group.spoken;
    let title = '';
    let sentence = '';
    let toolLine = '';
    if (spoken) {
      title = thoughtDisplay(spoken, clientType) || only || '';
      sentence = '';
      toolLine = lines.filter((line) => line && line !== title).join('\n');
    } else if (group.tools.length === 1) {
      title = only || '进行中';
    } else {
      title = '';
      toolLine = lines.join('\n');
    }
    return {
      title,
      sentence,
      thought: Boolean(spoken && title),
      toolLine,
      calls,
      running: group.running,
      pending: false,
      id: `step_${index}`,
      bodyId: `step_${index}_md`,
    };
  });
  const trailing = (thoughts ?? []).filter((item) => item?.text && (item.toolIndex ?? 0) >= tools.length);
  if (trailing.length) {
    const index = records.length;
    const title = thoughtDisplay(chainSpoken(trailing, clientType), clientType);
    records.push({
      title,
      sentence: '',
      thought: Boolean(title),
      toolLine: '',
      calls: [],
      running: !records.some((record) => record.running),
      pending: false,
      id: `step_${index}`,
      bodyId: `step_${index}_md`,
    });
  }
  const hidden = offset;

  const cap = chainStepCap(clientType);
  let start = 0;
  if (records.length > cap) {
    const runningAt = records.findIndex((record) => record.running);
    if (runningAt >= 0) start = Math.max(0, Math.min(records.length - cap, Math.max(0, runningAt - 1)));
    else if (records[0]?.pending && records[records.length - 1]?.pending) start = 0;
    else start = records.length - cap;
  }
  const steps = applyExpanded(records.slice(start), collapseAll);
  const droppedCalls = records
    .slice(0, start)
    .reduce((count, record) => count + (Array.isArray(record.calls) ? record.calls.length : 0), 0);
  const omitted = hidden + droppedCalls;
  const omitText = omitted > 0 ? `较早的 ${omitted} 次调用已省略` : '';
  return { omitText, steps, todos: plan };
}
