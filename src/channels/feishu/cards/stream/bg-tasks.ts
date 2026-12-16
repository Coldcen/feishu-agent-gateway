/**
 * The session's background tasks, as one glanceable row on the reply card.
 *
 * **What a background task is.** The model can hand a shell command to the runtime and keep
 * working (`run_in_background`); the tool call returns at once while the command runs on for
 * minutes. Without this row the card says the tool *completed* and the reader has no way to know
 * work is still in flight — the exact lie the plan-progress doc comment warns about, one level
 * down. The Claude adapter publishes the task lifecycle over ACP (`async_task_spawned /
 * progress / state_update`, AIR `asyncTasks`); the engine keeps it on `record.bgTasks` and the
 * reply state mirrors it here.
 *
 * **One atomic line, not a bare count.** 「后台 2 项运行中 · 最久 3 分」 says how many, what
 * state, and the one health signal a glance needs — the oldest running task's age, because
 * "is it stuck?" is the only question a reader has about work they cannot see. Icon and text
 * carry the state together (spinner while running, check when all done), never colour alone.
 *
 * **No plan, no row.** Like the progress bar: an empty 「后台 0 项」 on every reply would be noise.
 * Terminal tasks stay on the row until the turn ends, so 「1 项运行中 · 1 项已完成」 does not
 * flicker back to nothing the moment a task finishes.
 *
 * @module src/channels/feishu/cards/stream/bg-tasks
 */

import { formatElapsed } from '../process/shared.js';
import { escapeMarkdown, md, muted } from '../design/primitives.js';
import { ACTION_BG_TASK_STOP, withNonce } from '../design/actions.js';
import { processHeader } from '../process/summary.js';
import { COLOR_FILL } from '../design/tokens.js';

/** The row's element id (letters first, ≤20 chars — Feishu's element rule). */
export const BG_TASKS_ELEMENT_ID = 'bg_tasks_row';

/** A task is running until the adapter says otherwise; anything terminal counts as settled. */
export const isBgTaskRunning = (task: any) => String(task?.state ?? '') === 'running' || String(task?.state ?? '') === 'stopping';

/**
 * The background-task row for a reply state, or `undefined` when there is nothing to show.
 *
 * One builder for the streaming slot and every whole-card render, byte for byte — the same rule
 * the progress bar follows, so the fingerprint comparison never repaints a row that did not change.
 * Elapsed time is computed from `spawnedAt` against `state.now` when the caller provides a clock
 * (the frame push does), else `Date.now()`; the fingerprint then changes at most once a second
 * because the rendered text only has minute/second granularity.
 */
export function bgTasksElement(state: any = {}) {
  // Only the latest finished card can retain unfinished session work, until a successor takes ownership.
  if (state.running === false && !state.keepBgTasks) return undefined;
  const tasks: any[] = Array.isArray(state.bgTasks) ? state.bgTasks : [];
  if (tasks.length === 0) return undefined;
  const running = tasks.filter(isBgTaskRunning);
  const done = tasks.length - running.length;
  const failed = tasks.filter((t) => String(t?.state ?? '') === 'failed').length;
  const now = Number(state.now) || Date.now();

  let text: string;
  if (running.length > 0) {
    const oldest = Math.max(...running.map((t) => now - (Number(t?.spawnedAt) || now)));
    const age = formatElapsed(oldest);
    text = `${running.length} 项运行中${done > 0 ? ` · ${done} 项已完成` : ''}${age ? ` · 最久 ${age}` : ''}`;
  } else if (failed > 0) {
    text = `${tasks.length} 项已结束 · ${failed} 项失败`;
  } else {
    text = `${tasks.length} 项全部完成`;
  }

  return {
    tag: 'collapsible_panel',
    element_id: BG_TASKS_ELEMENT_ID,
    // While the card waits on its tasks they are the only thing happening, so the row opens.
    expanded: Boolean(state.bgWait),
    background_color: COLOR_FILL,
    header: processHeader({ lead: '后台任务', summary: text }),
    vertical_spacing: '2px',
    padding: '6px 8px 6px 8px',
    margin: '4px 0px 0px 0px',
    elements: tasks.map((task) => taskRow(task, now, { ...state.scope, sessionId: state.sessionId })),
  };
}

/** One task inside the panel: state glyph + name + age, and a stop control while it runs. */
function taskRow(task: any, now: number, scope: any) {
  const running = isBgTaskRunning(task);
  const name = escapeMarkdown(String(task?.name ?? task?.description ?? '').trim() || '后台任务');
  const state = String(task?.state ?? '');
  const age = running ? formatElapsed(now - (Number(task?.spawnedAt) || now)) : '';
  const stateText = running
    ? task?.state === 'stopping'
      ? '停止中…'
      : `运行中${age ? ` · ${age}` : ''}`
    : state === 'completed'
      ? '已完成'
      : state === 'stopped'
        ? '已停止'
        : state === 'failed'
          ? '失败'
          : state || '未知';
  // **The glyph is the markdown element's own `icon` property.** CardKit rejects a bare
  // `standard_icon` as a column child (300315, verified live: the first real panel insert failed
  // on it and every retry after). A markdown element carries its icon natively — the same shape
  // the outcome row uses — so the state glyph needs no extra column and no unverified syntax.
  const glyph = running
    ? { tag: 'standard_icon', token: 'loading_outlined', color: 'blue' }
    : state === 'failed'
      ? { tag: 'standard_icon', token: 'warning_filled', color: 'orange' }
      : state === 'completed'
        ? { tag: 'standard_icon', token: 'succeed_filled', color: 'green' }
        : { tag: 'standard_icon', token: 'info_outlined', color: 'grey' };
  const columns: any[] = [
    {
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      elements: [md(`${name} ${muted(`· ${stateText}`)}`, { size: 'notation', margin: '0px', icon: glyph })],
    },
  ];
  // The stop control only while the task runs (not already stopping) and the adapter said it can
  // be stopped. The click is trusted only within its own chat (`ck`), like the turn's stop button;
  // the task id rides the value so one panel can stop any of its tasks.
  if (running && task?.state !== 'stopping' && task?.canStop && scope?.conversationKey) {
    columns.push({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [
        {
          tag: 'button',
          type: 'text',
          size: 'small',
          width: 'default',
          text: { tag: 'plain_text', content: '停止' },
          hover_tips: { tag: 'plain_text', content: '停止这个后台任务' },
          behaviors: [
            {
              type: 'callback',
              value: withNonce({ action: ACTION_BG_TASK_STOP, ck: scope.conversationKey, ...(scope.sessionId ? { sid: scope.sessionId } : {}), tid: String(task.id ?? '') }),
            },
          ],
        },
      ],
    });
  }
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    margin: '2px 0px 0px 0px',
    columns,
  };
}