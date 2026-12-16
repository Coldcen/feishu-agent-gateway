/**
 * What the card shows, derived from a reply state.
 *
 * Every function here is **pure**: a state in, elements or strings out. That is deliberate — it is what
 * makes the rendering rules testable without a card, a network or a manager, and what let the status
 * line's vocabulary (fourteen activities × three tenses) be pinned by a test that builds a state by hand.
 *
 * It holds the two things a reader judges the card by: the **status line** — the most-read element, and
 * the one that has to answer "is it alive?" — and the **view** every whole-card render is built from, so
 * a rebuild can never disagree with the frame that was streaming a moment ago.
 *
 * @module src/channels/feishu/bridge/reply/render
 */

import { activityPhrase, clampLine, toolCallDetail } from '../../cards/stream/toolview.js';
import { initialCard } from '../../cards/stream/index.js';
import { chainStepCount, layoutProfileFor, panelLead, processSummary } from '../../cards/process/index.js';
import { buildChainSteps } from '../../cards/process/worklog.js';
import { clampToColumns, displayColumnsOf, formatElapsed, formatElapsedCompact } from '../../cards/process/shared.js';
import { goalElement } from './blocks/goal.js';
import { queueElement } from './blocks/queue.js';

/** How many columns of the current call's own arguments the status line carries (fallback default). */
const LIVE_DETAIL_COLUMNS = 64;

/** How long a call runs before the status line starts counting its seconds. A zero would flash. */
const ACTIVITY_CLOCK_AFTER_S = 1;

/**
 * Display columns the phone status line may use.
 *
 * The row is the spinner, this text, and the stop button. A line past this budget wraps under
 * the button. 30 columns is the text that still fits beside those two on a narrow phone.
 */
const MOBILE_STATUS_COLUMNS = 30;

/**
 * The whole turn's elapsed seconds — what the reader means by 「这轮跑了多久」.
 *
 * Measured from the message's receipt (`trigger.receivedAt`, the same base `turn.latency.totalMs`
 * uses), falling back to the card's own start for turns with no receipt (a retry, an approved plan).
 * The per-activity clock (`activity.since`) answers a different question — how long THIS call has
 * run — and resets on every tool; showing only that made a 48-minute turn look like a 34-second one.
 */
function turnSeconds(state) {
  const base = Number(state?.trigger?.receivedAt) > 0 ? Number(state.trigger.receivedAt) : state?.startedAt;
  return typeof base === 'number' ? Math.max(0, Math.round((Date.now() - base) / 1000)) : 0;
}

/** Two-tier silent-wait escalation before any tool, reasoning, or answer arrives. */
const WAIT_TIER_1_MS = 8_000;
const WAIT_TIER_2_MS = 20_000;

/**
 * One desktop status row, beside the spinner and the stop button.
 *
 * 72 columns ended the sentence while a long blank still sat before 停止. 120 fills that
 * gap. 136 was the width that wrapped under the button, so this stays short of it.
 */
const DESKTOP_STATUS_COLUMNS = 120;

/**
 * `正在运行命令 · 12 秒 · npm test`
 *
 * The phrase says what kind of work this is, the clock is the proof it is still moving, and the detail
 * is the call itself — the command or the file — rather than a second copy of the thought.
 *
 * A trailing `...` read as a sentence cut off in the middle. The pieces are labels, joined with a
 * dot, and the whole row is cut at the end only when it would wrap under the stop button.
 *
 * On a phone the same sentence is `正在运行命令 12秒 npm test`. The long clock is what wrapped the
 * line beside the stop button, so the detail is whatever still fits after the phrase and the clock.
 */
function liveStatusLine(phrase, detail, seconds, compact = false, totalSeconds = seconds) {
  // The turn total leads; the activity clock follows in parentheses only when it says something
  // different (a long call inside a longer turn). Equal clocks print once — no `48分 (48分)`.
  const total = totalSeconds >= ACTIVITY_CLOCK_AFTER_S ? formatElapsed(totalSeconds * 1000) : '';
  const act = seconds >= ACTIVITY_CLOCK_AFTER_S && Math.abs(totalSeconds - seconds) >= 5 ? formatElapsed(seconds * 1000) : '';
  if (!compact) {
    const parts = [phrase];
    if (total) parts.push(act ? `${total}（本步 ${act}）` : total);
    if (detail) parts.push(detail);
    return clampToColumns(parts.join(' · '), DESKTOP_STATUS_COLUMNS);
  }
  const clock = totalSeconds >= ACTIVITY_CLOCK_AFTER_S ? formatElapsedCompact(totalSeconds * 1000) : '';
  const clockPart = clock ? ` ${clock}` : '';
  const phraseFit = clampToColumns(phrase, Math.max(4, MOBILE_STATUS_COLUMNS - displayColumnsOf(clockPart)));
  const head = `${phraseFit}${clockPart}`;
  const room = MOBILE_STATUS_COLUMNS - displayColumnsOf(head) - 1;
  if (!detail || room < 8) return head;
  const clipped = clampToColumns(detail, room);
  return clipped ? `${head} ${clipped}` : head;
}

/**
 * The status line, in the Web UI's shape: a phrase, then the one-line detail behind it.
 *
 * **What this replaced.** The line used to be one of four fixed sentences — 「正在思考…」,
 * 「正在推理…」, 「正在生成…」, or 「<工具名>中… 12s」 — which is why a working turn looked frozen: the
 * phrase changed once per tool and never said *what* the tool was doing. The Web UI's process line
 * says both: a tense-carrying phrase (准备 / 正在 / 已) plus a truncated excerpt of the call's own
 * arguments, and the reader can see the work move.
 *
 * The states that are not activity keep their own copy: waiting on a person, a queued follow-up, a
 * stopped or detached card. Those are not things the agent is *doing*, and dressing them in an
 * activity phrase would say the wrong thing.
 */
function activityStatus(state) {
  if (state.stopping) return '正在停止…';
  // **Waiting on a person outranks everything.** The turn is blocked until someone clicks, and a
  // reader who does not notice has stalled their own work. It is the one state worth interrupting for.
  if (state.interactions?.some((round) => round.status === 'waiting')) return '等待你的确认…';
  // The turn has said its piece and only its background tasks are left. Not 「已完成」: Claude picks
  // the work up again when they end, and the reader should know the card is still going to change.
  if (state.bgWait) {
    const running = (state.bgTasks ?? []).filter((t) => t?.state === 'running' || t?.state === 'stopping').length || state.bgWait.running;
    const waited = turnSeconds(state);
    const clock = waited >= ACTIVITY_CLOCK_AFTER_S ? ` · ${formatElapsed(waited * 1000)}` : '';
    return `等后台任务 · ${running} 项运行中${clock}`;
  }
  // Between turns: this card belongs to a message whose turn has not begun yet, which is what a
  // queued follow-up looks like from the reader's side once the preceding turn has finished. While an
  // earlier turn is still actively running (`turnsAhead > 0`), its live tool calls and reasoning must
  // continue updating on the rolled-over card instead of freezing on 「已排队，等待新一轮开始…」.
  const hasPrecedingTurnRunning = (state.turnsAhead ?? 0) > 0;
  if (state.awaitingTurn && !hasPrecedingTurnRunning) return '已排队，等待新一轮开始…';

  const activity = state.activity;
  if (state.modelApply && !state.answer && !activity?.kind) {
    const profile = layoutProfileFor(state.clientType);
    const reason = excerptOf(String(state.modelApply), profile.liveStatusColumns ?? LIVE_DETAIL_COLUMNS);
    return reason ? `模型未切换 · ${reason}` : '模型未切换，本轮沿用上一模型';
  }
  if (activity?.kind) {
    const profile = layoutProfileFor(state.clientType);
    const maxColumns = profile.liveToolColumns ?? 48;
    const phrase = activityPhrase(activity.kind, activity.preparing ? 'preparing' : 'doing');
    // **The moving number stays.** A long call produces no events for minutes, and an elapsed count
    // is the cheapest proof the card is alive; it is redrawn by the heartbeat. It sits after the
    // phrase, and on a phone the detail is cut so the whole line stays beside the stop button.
    const seconds = Math.max(0, Math.round((Date.now() - (activity.since ?? Date.now())) / 1000));
    const compact = state.clientType === 'mobile';
    const detailBudget = compact
      ? 16
      : state.clientType === 'pc' && seconds >= ACTIVITY_CLOCK_AFTER_S
        ? Math.max(36, maxColumns - 12)
        : maxColumns;
    const detail = activity.preparing ? '' : toolCallDetail(activity.name, activity.args, { maxColumns: detailBudget, cwd: state.cwd });
    // A state with neither receipt nor card start (previews, older callers) still shows the call's
    // own clock rather than none at all.
    return liveStatusLine(phrase, detail, seconds, compact, turnSeconds(state) || seconds);
  }
  // Nothing is running a tool, so the turn is in the model's hands. Its reasoning is the only thing
  // that says the work is moving — see `reasoningExcerpt` for what is and is not shown.
  const excerpt = reasoningExcerpt(state);
  const phrase = activityPhrase('thinking', 'doing');
  if (excerpt) {
    const total = turnSeconds(state);
    return liveStatusLine(phrase, excerpt, total, state.clientType === 'mobile', total);
  }
  if (!state.answer && (!state.tools || state.tools.length === 0) && typeof state.startedAt === 'number') {
    const waitedMs = Date.now() - state.startedAt;
    if (waitedMs >= WAIT_TIER_2_MS) return '问题较复杂，仍在努力生成，请再等一下…';
    if (waitedMs >= WAIT_TIER_1_MS) return '仍在连接模型…';
  }
  return phrase;
}

/**
 * The last paragraph break at or before `limit`, as `{start, end}`, or `undefined`.
 *
 * The rule is `/\r?\n[\t ]*\r?\n/` — a blank line, possibly with spaces or tabs on it, CRLF or LF —
 * and it is matched **backwards**, one line ending at a time, so the caller never has to look at the
 * text before the paragraph it is about to return. **The order of the two steps is the rule's own
 * order read backwards**: the optional `\r` sits immediately before the second newline, and the
 * spaces and tabs sit before *it*. Skipping them the other way round silently loses the break in
 * `\n\t \r\n`, and a differential test against the split-based version is what found that.
 */
function lastBreakBefore(text, limit) {
  let second = text.lastIndexOf('\n', limit - 1);
  while (second > 0) {
    let first = second - 1;
    if (first >= 0 && text[first] === '\r') first -= 1;
    while (first >= 0 && (text[first] === ' ' || text[first] === '\t')) first -= 1;
    if (first >= 0 && text[first] === '\n') return { start: first, end: second + 1 };
    second = text.lastIndexOf('\n', second - 1);
  }
  return undefined;
}

/**
 * The tail of the model's reasoning, as one clamped line.
 *
 * **The last paragraph only.** Reasoning arrives as prose with paragraph breaks, and the last one is
 * the sentence the model is working on right now; the whole text would be a wall on a status line.
 *
 * This reverses an earlier decision in this channel, which counted reasoning and never showed it.
 * The replacement rule is the Web UI's: the same line a reader sees there. It applies in groups as
 * well as in the direct chat — a deliberate choice by the deployment's owner, not an oversight.
 *
 * **Read backwards rather than split.** This runs from `statusText`, which every frame of a turn
 * calls, over a buffer that only ever grows — a long chain-of-thought turn accumulates hundreds of
 * thousands of characters, and `split()` scanned and allocated all of them for every frame to keep one
 * line. Measured on this machine: 21 µs per frame with no reasoning, 537 µs at 400 K characters. The
 * backwards walk costs the distance to the last paragraph and nothing else. Emptiness is still judged
 * on the **stripped** text — a paragraph of nothing but `**` is skipped, not shown as blank — so the
 * paragraph boundaries have to be exact, which is what the differential test in
 * `scripts/stream/delivery.mjs` pins.
 */
function reasoningExcerpt(state) {
  const text = String(state.thinkingText ?? '');
  if (!text) return '';
  const maxCols = layoutProfileFor(state.clientType).liveStatusColumns ?? LIVE_DETAIL_COLUMNS;
  const normalize = (paragraph) =>
    String(paragraph ?? '').replaceAll('**', '').replace(/\s+/g, ' ').trim();

  let end = text.length;
  for (;;) {
    const broken = lastBreakBefore(text, end);
    if (!broken) return excerptOf(normalize(text.slice(0, end)), maxCols);
    const line = excerptOf(normalize(text.slice(broken.end, end)), maxCols);
    if (line) return line;
    end = broken.start;
  }
}

/** The clamped status-line form of a paragraph, or `''` when it has nothing to show. */
function excerptOf(line, maxCols = LIVE_DETAIL_COLUMNS) {
  return line ? clampLine(line, maxCols) : '';
}

/**
 * The status line as the reader sees it.
 *
 * A finished turn answers a different question — did it work, and what did it touch — so it keeps its
 * own vocabulary and does not go through the activity phrases.
 */
export function statusText(state) {
  if (!state.running) {
    // A card that was continued below says so, rather than looking like a turn that simply stopped:
    // the rest of this reply is in the next card, and a reader who does not know that reads the
    // truncated answer as a failure.
    if (state.outcome === 'continued') return '已接续到下方新卡片';
    if (state.outcome === 'stopped') return '已停止生成';
    // Not 「已完成」: the card gave up waiting for a turn that was still running (or never began).
    // The reply may well continue in the Harness; this card just stops being the place it lands.
    if (state.outcome === 'detached') return '已停止跟随本轮';
    if (state.outcome === 'error') return '运行出错，请重试';
    if (state.outcome === 'truncated') return '已达输出上限，回复不完整';
    return state.answer.trim() ? '已完成' : '（没有内容）';
  }
  const activity = activityStatus(state);
  // The status bar is the line a reader watches while a turn runs. In Plan mode it says so, so a
  // reader expecting edits sees before the answer lands that this turn only produces a plan.
  const prefix = LIVE_MODE_PREFIX[state.mode];
  return prefix && !state.stopping ? `${prefix} · ${activity}` : activity;
}

/** Status-bar prefix for the modes in which a turn will not edit code. */
const LIVE_MODE_PREFIX: Record<string, string> = {
  plan: '规划中',
  spec: 'Spec',
  ask: '只问答',
  'read-only': '只读',
};

/**
 * Blue is work in progress. Orange is the row the reader has to act on: a question waiting,
 * or a stop that has been asked for and has not landed yet. The same blue for both is how a
 * blocked turn looks like it is still reading a file.
 */
export function statusColor(state) {
  if (!state?.running) return 'grey';
  if (state.stopping) return 'orange';
  if (state.interactions?.some((round) => round.status === 'waiting')) return 'orange';
  return 'blue';
}

/** The panel-and-answer view of the state, shared by the live and terminal renders. */
export function viewOf(state) {
  return {
    spinnerKey: state.spinnerKey,
    sessionId: state.sessionId,
    engine: state.engine,
    workspace: state.workspace,
    branch: state.branch,
    workRoot: state.workRoot,
    worktree: state.worktree,
    envPlaces: state.envPlaces,
    envSessionRoot: state.envSessionRoot,
    feedPinned: state.feedPinned === true,
    conversationKey: state.conversationKey,
    iconKeys: state.iconKeys,
    sessionTitle: state.sessionTitle,
    mode: state.mode,
    cwd: state.cwd,
    clientType: state.clientType,
    // The live card is a reply, so Feishu's own quote is the only one shown.
    prompt: undefined,
    showPanel: state.showPanel,
    panelExpanded: state.panelExpanded,
    cotDelivered: Boolean(state.cot || state.cotDelivered),
    answer: state.answer,
    thinkingWindow: state.window,
    detailMarkdown: state.detail,
    timingMarkdown: state.timing,
    changes: state.changes,
    // Steps stay open on the current one while the turn is running. The terminal card
    // (`running === false`) collapses every step. Omitted in CoT mode where no legacy panel renders.
    chainSteps:
      state.showPanel === false || state.cot || state.cotDelivered
        ? []
        : buildChainSteps({
            tools: state.tools ?? [],
            todos: state.todos ?? [],
            thoughts: state.thoughts ?? [],
            clientType: state.clientType,
            collapseAll: state.running === false,
          }),
    // Rendered for the whole-card paths too, so a rebuild never silently drops the one block on the
    // card that still has buttons the reader can press.
    goalElement: goalElement(state),
    queueElement: queueElement(state),
    // The plan and whether the turn is still running: the progress bar's data and its live/final caption
    // both come from these, and a whole-card rewrite must draw the same ring the slot streamed.
    todos: state.todos ?? [],
    running: state.running !== false,
    // The background-task registry: the row's data, projected for the whole-card paths too so a
    // rebuild draws the same row the slot streamed.
    bgTasks: state.bgTasks ?? [],
    // Waiting on the tasks: their row is the news, so it opens.
    bgWait: Boolean(state.bgWait),
    // The closing line's facts about work that outlived the main turn.
    bgFollowMs: state.bgFollowMs,
    bgStillRunning: state.bgStillRunning,
    // The stop buttons inside the task panel name their own conversation, like the turn's stop.
    scope: { conversationKey: state.conversationKey },
    // Read from the one place that computes it, never rebuilt inline.
    panelTitle: panelTitle(state),
    // The prompt the card is carrying, so a rewrite renders the same card the reader is looking at.
    hitlFrame: state.hitl?.element,
    // ...including the part of it that cannot live in the frame (a question's form). Without it a
    // rewrite would silently drop the only control the reader can answer with.
    hitlExtra: state.hitl?.extras ?? [],
  };
}

/** The card as it is created: a status bar and a stop button, nothing else. */
export function renderInitial(state) {
  return initialCard({
    sessionId: state.prefaceOnly ? undefined : state.sessionId,
    engine: state.prefaceOnly ? undefined : state.engine,
    workspace: state.prefaceOnly ? undefined : state.workspace,
    branch: state.prefaceOnly ? undefined : state.branch,
    workRoot: state.prefaceOnly ? undefined : state.workRoot,
    worktree: state.prefaceOnly ? undefined : state.worktree,
    envPlaces: state.prefaceOnly ? undefined : state.envPlaces,
    envSessionRoot: state.prefaceOnly ? undefined : state.envSessionRoot,
    feedPinned: state.prefaceOnly ? undefined : state.feedPinned === true,
    conversationKey: state.prefaceOnly ? undefined : state.conversationKey,
    iconKeys: state.prefaceOnly ? undefined : state.iconKeys,
    sessionTitle: state.prefaceOnly ? undefined : state.sessionTitle,
    mode: state.prefaceOnly ? undefined : state.mode,
    clientType: state.clientType,
    statusText: statusText(state),
    statusColor: statusColor(state),
    summaryText: '正在思考…',
    scope: { conversationKey: state.conversationKey },
    spinnerKey: state.spinnerKey,
  });
}

/**
 * The panel's header — the one line a reader sees without opening anything.
 *
 * Two parts, because they are rendered two ways: the **lead** (a fixed 「过程详情」 label, since the
 * card's own header already names the workspace and the conversation) and the summary: how many steps,
 * how many calls, what failed. **No duration** — the closing line on the card carries the turn's time,
 * and printing it here as well was the duplication a reader noticed.
 *
 * **The single source for it.** It used to exist twice, once here and once inline in `view()`, and
 * the two drifted the moment a field was added to one of them.
 *
 * @returns {{lead: string, summary: string}}
 */
export function panelTitle(state) {
  const changedFiles = state.changes?.total ?? state.changes?.files?.length ?? 0;
  return {
    // A fixed label: the card's header above already names the workspace and the conversation.
    lead: panelLead(),
    summary: processSummary({
      // **Failures lead the summary.** A collapsed panel that hides a failed tool is hiding the one
      // thing a reader would have opened it to find.
      failed: state.tools.filter((tool) => tool.status === 'error').length,
      stepCount: chainStepCount({ tools: state.tools, todos: state.todos ?? [], thoughts: state.thoughts ?? [] }),
      toolCount: state.tools.length,
      changedFiles,
      added: state.changes?.added,
      deleted: state.changes?.deleted,
      skillCount: state.skills?.used?.length,
      interactionCount: state.interactions.length,
      waiting: state.interactions.some((round) => round.status === 'waiting'),
      clientType: state.clientType,
    }),
  };
}

/**
 * The identity a card callback carries, so a click can act with no local state.
 *
 * Only the panel toggle and the retry in a failure card use it now, but the identity is the same
 * one the HITL cards carry: a click may arrive long after the turn ended, or after a restart.
 */
export function cardContext(state) {
  return {
    cardId: state.cardId,
    messageId: state.messageId,
    sessionId: state.sessionId,
    conversationKey: state.conversationKey,
    prompt: state.prompt,
    traceId: state.sessionId,
    ...(state.attachments ? { attachments: state.attachments } : {}),
  };
}
