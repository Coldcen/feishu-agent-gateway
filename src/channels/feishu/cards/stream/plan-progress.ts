/**
 * The plan's progress on the reply card, as a segmented bar.
 *
 * **Why on the reply card at all.** The plan already streams into the CoT as a step checklist, but
 * the CoT is a separate message a reader has to open. The reply card itself had no glanceable "how
 * far along is this": the status bar says *what* is happening, never *how much is left*.
 *
 * **Why segments and not a ring.** The first version was a VChart `circularProgress` ring in a
 * weighted column with `aspect_ratio: '1:1'`. A chart has no intrinsic width, so its size followed
 * the column, and on a `width_mode: fill` card in a wide desktop window the ring grew to ~400px
 * square. A segmented bar is plain layout (one tinted cell per step), so its height is fixed by the
 * text size on every client, and it tells the reader *how many* steps there are, which a percentage
 * ring did not.
 *
 * **Layout.** One panel, three rows:
 *
 *   计划进度 2 / 5 步                    50%
 *   ▬▬ ▬▬ ▬▬ ▬▬ ▬▬      (done blue · current purple · pending grey)
 *   ● 进行中 · 第 3 步 · 测试、门禁与端到端验证
 *
 * At most {@link MAX_SEGMENTS} cells: a longer plan maps each cell onto a range of steps, so a
 * 60-step plan does not shrink its cells to slivers on a phone. The exact numbers are always in the
 * text rows, so the cells only have to show the shape.
 *
 * **The data is the model's plan, not a guess.** `done / total` counts the todos the model itself
 * wrote (`todo_write` / plan events); an `in_progress` step counts as half, so the bar advances when
 * work starts rather than only when it finishes. No plan → no bar: a fabricated denominator would be
 * a progress bar that lies.
 *
 * @module src/channels/feishu/cards/stream/plan-progress
 */

import { clampToColumns } from '../process/shared.js';
import { escapeMarkdown, faint, md, muted } from '../design/primitives.js';
import { COLOR_FILL } from '../design/tokens.js';

/** The panel's element id; the one slot the streaming card inserts, patches and drops. */
export const PLAN_PROGRESS_ELEMENT_ID = 'plan_progress_row';

/** The most cells the bar draws. Beyond this each cell covers a range of steps. */
export const MAX_SEGMENTS = 20;

/** Columns the current step's name may take on the caption row. */
const ACTIVE_NAME_COLUMNS = 40;

const DONE_FILL = 'sc_blue';
const ACTIVE_FILL = 'sc_purple';
const PENDING_FILL = COLOR_FILL;

/** A todo's status, lower-cased, `pending` when missing. */
function statusOf(todo: any): string {
  return String(todo?.status ?? 'pending').toLowerCase();
}

const isDone = (status: string) => status === 'completed' || status === 'done';

/**
 * The plan's completion, as `{ done, total, active, activeIndex, ratio, percent }`, or `undefined`
 * without a plan.
 *
 * Statuses follow the engines' todo vocabulary (`pending` / `in_progress` / `completed`); anything
 * else counts as not-done, which is the conservative reading. `cancelled` steps stay in the
 * denominator: the plan the reader saw had them, and shrinking the total mid-run would make the bar
 * jump backwards for work that was dropped, not finished.
 */
export function planProgressOf(todos: any) {
  if (!Array.isArray(todos) || todos.length === 0) return undefined;
  let done = 0;
  let active = 0;
  let activeIndex = -1;
  todos.forEach((todo, index) => {
    const status = statusOf(todo);
    if (isDone(status)) done += 1;
    else if (status === 'in_progress') {
      active += 1;
      if (activeIndex < 0) activeIndex = index;
    }
  });
  const total = todos.length;
  const ratio = Math.min(1, (done + active * 0.5) / total);
  return { done, total, active, activeIndex, ratio, percent: Math.round(ratio * 100) };
}

/**
 * The fill of each cell, at most {@link MAX_SEGMENTS} of them.
 *
 * With one cell per step the cell takes its step's colour. With fewer cells than steps, cell `c`
 * covers steps `[floor(c·n/k), floor((c+1)·n/k))`: it is done when every step in it is done, current
 * when it holds an `in_progress` step, and pending otherwise. So the bar never claims a range is
 * finished while part of it is still open.
 */
export function segmentFills(todos: any): string[] {
  const n = Array.isArray(todos) ? todos.length : 0;
  if (n === 0) return [];
  const cells = Math.min(n, MAX_SEGMENTS);
  const fills: string[] = [];
  for (let c = 0; c < cells; c += 1) {
    const from = Math.floor((c * n) / cells);
    const to = Math.max(from + 1, Math.floor(((c + 1) * n) / cells));
    const statuses = todos.slice(from, to).map(statusOf);
    if (statuses.every(isDone)) fills.push(DONE_FILL);
    else if (statuses.includes('in_progress')) fills.push(ACTIVE_FILL);
    else fills.push(PENDING_FILL);
  }
  return fills;
}

/** One cell: a short, rounded, tinted block. The space keeps CardKit from rejecting empty content. */
function segmentCell(fill: string) {
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    elements: [
      {
        tag: 'interactive_container',
        width: 'fill',
        height: 'auto',
        corner_radius: '3px',
        has_border: false,
        background_style: fill,
        padding: '2px 0px 2px 0px',
        behaviors: [],
        elements: [md(' ', { size: 'notation' })],
      },
    ],
  };
}

/**
 * The progress panel for a reply state, or `undefined` when there is no plan to draw.
 *
 * One builder for the streaming slot and every whole-card render, byte for byte, so the fingerprint
 * comparison never repaints a bar that did not change.
 */
export function planProgressElement(state: any = {}) {
  const todos = state.todos;
  const progress = planProgressOf(todos);
  if (!progress) return undefined;
  const { done, total, activeIndex, percent } = progress;
  const finished = state.running === false;
  const fills = segmentFills(todos);

  const header = finished
    ? `**<font color='sc_ink'>计划</font>** ${muted(`${total} 步 · 完成 ${done} 步`)}`
    : `**<font color='sc_ink'>计划进度</font>** ${muted(`${done} / ${total} 步`)}`;

  let caption = '';
  if (!finished && activeIndex >= 0) {
    const name = escapeMarkdown(
      clampToColumns(String(todos[activeIndex]?.content ?? '').replace(/\s+/g, ' ').trim(), ACTIVE_NAME_COLUMNS),
    );
    caption = `<font color='sc_purple_ink'>●</font> ${muted(`进行中 · 第 ${activeIndex + 1} 步${name ? ` · ${name}` : ''}`)}`;
  } else if (finished && done < total) {
    caption = faint(`其余 ${total - done} 步未执行`);
  }

  return {
    tag: 'interactive_container',
    element_id: PLAN_PROGRESS_ELEMENT_ID,
    width: 'fill',
    height: 'auto',
    corner_radius: '10px',
    has_border: false,
    background_style: 'sc_panel',
    padding: '10px 12px 10px 12px',
    direction: 'vertical',
    vertical_spacing: '6px',
    margin: '4px 0px 0px 0px',
    behaviors: [],
    elements: [
      {
        tag: 'column_set',
        flex_mode: 'none',
        columns: [
          { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [md(header, { size: 'notation' })] },
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [md(`**<font color='sc_blue_ink'>${percent}%</font>**`, { size: 'notation' })],
          },
        ],
      },
      {
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: fills.length > 12 ? '2px' : '4px',
        columns: fills.map(segmentCell),
      },
      ...(caption ? [md(caption, { size: 'notation' })] : []),
    ],
  };
}
