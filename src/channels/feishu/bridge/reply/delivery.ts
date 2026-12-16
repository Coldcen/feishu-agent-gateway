/**
 * Streaming Card Opening, Frame Delivery (`push` / `pushFrame`), Backoff & Fallback (`src/channels/feishu/bridge/reply/delivery.ts`).
 *
 * @module src/channels/feishu/bridge/reply/delivery
 */

import { sanitizeFeishuCardMarkdown } from '../../../../shared/render.js';
import { GOAL_ELEMENT_ID } from '../../cards/stream/goal.js';
import { CODE_CHANGES_ELEMENT_ID } from '../../cards/process/codeblock.js';
import { ANSWER_ELEMENT_ID, answerElement, boundAnswer, failureCard, holdUnstableTail, PROGRESS_ELEMENT_ID, PROGRESS_STATUS_ELEMENT_ID, progressStatusPatch, streamingCard } from '../../cards/stream/index.js';
import { CONTEXT_ELEMENT_ID, contextElement } from '../../cards/stream/context.js';
import { QUEUE_ELEMENT_ID } from '../../cards/stream/queue.js';
import { planProgressElement, PLAN_PROGRESS_ELEMENT_ID } from '../../cards/stream/plan-progress.js';
import { bgTasksElement, BG_TASKS_ELEMENT_ID } from '../../cards/stream/bg-tasks.js';
import { recoveryElements } from '../../cards/stream/recovery.js';
import { describeFeishuError } from '../../client/cardkit.js';
import { channelFor } from '../../client/connection.js';
import { goalElement } from './blocks/goal.js';
import { queueElement } from './blocks/queue.js';
import { arm, dirty, seq } from './coalescer.js';
import { adoptDuplicateSlots, feishuErrorText, isDuplicateId, isMissingElement, isMissingSkeleton, isRejected, isSequenceDesync, isServerInternalError, isStreamingClosed, isTransient, markHitlWritten, markInsertOutcome, missingElementName, resetMissingElement } from './outcome.js';
import { adaptedPace } from './pacing.js';
import { answerInsertTarget, rememberCodeBlock, syncCodeBlock } from './chain.js';
import { cardContext, renderInitial, statusColor, statusText, viewOf } from './render.js';
import { syncSlot } from './slots.js';
import { sessionModeOf } from '../session/mode.js';
import { markLatency } from './latency.js';

const SEQUENCE_DESYNC_STEP = 100_000;
const SEQUENCE_DESYNC_JUMPS = 3;
const SKELETON_REBUILDS = 2;
const INTERNAL_ERROR_LIMIT = 12;
const INTERNAL_ERROR_WINDOW_MS = 60_000;
/** How long the first card waits for its header context. A late answer is patched in by the next frame. */
const HEADER_WAIT_MS = 150;
const PUSH_BACKOFF_MAX_MS = 2_000;

function nextPushBackoff(baseMs: number, state: any): number {
  const previous = state.pushBackoffMs ?? 0;
  if (previous <= 0) return baseMs;
  return Math.min(PUSH_BACKOFF_MAX_MS, previous * 2);
}

/** The first element already on the card, so a late context row is inserted at the very top. */
function contextInsertTarget(state: any): string {
  if (state.answerState === 'present') return ANSWER_ELEMENT_ID;
  if (state.codeState === 'present') return CODE_CHANGES_ELEMENT_ID;
  if (state.hitl?.onCard && state.hitl.element?.element_id) return state.hitl.element.element_id;
  if (state.goalState === 'present') return GOAL_ELEMENT_ID;
  if (state.queueState === 'present') return QUEUE_ELEMENT_ID;
  return PROGRESS_ELEMENT_ID;
}

export function cardRouting(trigger?: { messageId?: string; threadId?: string; chatType?: string }) {
  if (trigger?.chatType === 'p2p') return { replyInThread: false };
  if (!trigger?.threadId) return { replyInThread: false };
  return { replyTo: trigger.messageId, replyInThread: true };
}

export const replyDeliveryMethods = {
  /** Send the initial card. Failure is contained: a turn must not die because a card did not send. */
  /**
   * How this conversation's card is delivered. See {@link cardRouting}, which owns the rule and is
   * shared with the slash-command path.
   *
   * @param {{messageId?: string, threadId?: string, chatType?: string}} [trigger]
   */
  replyRouting(this: any, trigger) {
    return cardRouting(trigger);
  },

  async open(this: any, state, trigger) {
    const openEpoch = state.cardEpoch ?? 0;
    try {
      // Resolved before the card is created, because the element is part of the first frame. Uploaded
      // once per process and cached, so only the very first card of a session can wait for it.
      // Both halves of the header are resolved before the card exists too: a context line that arrives
      // a second later is one the reader has already scrolled past. The two reads are independent, so
      // they overlap rather than queue — this is the latency between the question and the first frame.
      // **Bounded.** `describe` is a full session listing plus a title read; on a busy Host that held the
      // placeholder back until the answer was already streaming. A late answer still lands on the state,
      // and the next frame carries it.
      const describeTitleVersion = state.sessionTitleVersion ?? 0;
      const described = Promise.resolve(this.workspaces?.describe(state.sessionId))
        .catch(() => /** @type {{workspace?: string, title?: string, cwd?: string}} */ ({}))
        .then((context) => {
          const workspace = context?.workspace ?? state.workspace;
          const sessionTitle =
            state.sessionTitleVersion === describeTitleVersion
              ? context?.title ?? state.sessionTitle
              : state.sessionTitle;
          const contextChanged = workspace !== state.workspace || sessionTitle !== state.sessionTitle;
          state.workspace = workspace;
          state.sessionTitle = sessionTitle;
          state.cwd = context?.cwd ?? state.cwd;
          if (state.cwd) state.cot?.setCwd?.(state.cwd);
          this.noteEnvLine(state);
          // If the bounded wait expired, the card may already exist. A state assignment alone cannot
          // add a missing element or patch an old one, so schedule the normal slot synchronizer.
          if (contextChanged && state.cardId && !state.finished && !state.finalizing) dirty(this, state);
        });
      const [spinnerKey] = await Promise.all([
        Promise.resolve(this.spinner?.imageKey()).catch(() => undefined),
        Promise.race([described, new Promise<any>((resolve) => setTimeout(resolve, HEADER_WAIT_MS).unref?.())]),
      ]);
      state.spinnerKey = spinnerKey ?? state.spinnerKey;
      const initialStatus = `${statusColor(state)}\0${statusText(state)}`;
      const initial = renderInitial(state);
      const initialContext = initial.body?.elements?.find(
        (element) => element?.element_id === CONTEXT_ELEMENT_ID,
      );
      const handle = await this.cardkit.open(initial, state.chatId, this.replyRouting(trigger));
      if ((state.cardEpoch ?? 0) !== openEpoch) {
        if (handle.messageId) {
          state.botMessageIds?.add?.(handle.messageId);
          this.noteBotMessage(state.conversationKey, handle.messageId);
        }
        if (handle.messageId && this.openApi?.deleteMessage) {
          const deleted = await Promise.resolve(this.openApi.deleteMessage(handle.messageId)).catch(() => false);
          if (deleted) return;
        }
        await this.cardkit
          .batchUpdate(handle.cardId, [{ action: 'delete_elements', params: { element_ids: [PROGRESS_ELEMENT_ID] } }], 1)
          .catch(() => {});
        await this.cardkit.finishStreaming(handle.cardId, 2, '已接续到下方').catch(() => {});
        return;
      }
      state.cardId = handle.cardId;
      state.messageId = handle.messageId;
      markLatency(state, 'feedbackAt');
      // A goal that arrived before this card had an id is owed its pin; and a card opened *under* a
      // live goal moves the pin onto itself. See `blocks/goal.js`.
      if (state.goal) this.pinGoalCard?.(state);
      state.sequence = 0;
      state.pushed.status = initialStatus;
      state.contextState = initialContext ? 'present' : 'absent';
      if (initialContext) state.pushed.context = JSON.stringify(initialContext);
      else delete state.pushed.context;
      if (handle.messageId) {
        state.botMessageIds?.add?.(handle.messageId);
        this.noteBotMessage(state.conversationKey, handle.messageId);
      }
      if (state.recalled) {
        this.forgetLive(state);
        if (handle.messageId && this.openApi?.deleteMessage) {
          void this.openApi.deleteMessage(handle.messageId).catch(() => {});
        }
        return;
      }
      this.log.debug('reply card opened', {
        conversationKey: state.conversationKey,
        cardId: state.cardId,
        messageId: state.messageId,
      });
      this.trail.record('card.open', {
        conversationKey: state.conversationKey,
        cardId: state.cardId,
        messageId: state.messageId,
      });
      // The card is live from here: a reload has to be able to pick it back up rather than leaving it
      // stranded while it opens a second placeholder under the same question.
      this.rememberLive(state);
      // **A turn can be over before its card exists.** A retired session, a refused prompt or an
      // instantly-failed turn ends in milliseconds, while creating a card takes two round trips.
      // `finalize` used to write the terminal state during that window — into a card that did not
      // exist yet — and the card that opened a moment later kept the initial 「正在思考…」 frame and
      // its 停止 button forever. That frozen placeholder is the report "the card is stuck", so the
      // queued end is honoured here, on the card that now exists.
      if (state.finalizeQueued || state.finalizing) {
        state.dirty = false;
        await this.finish(state);
        return;
      }
      // Whatever arrived while the card was being created is pushed now; until this assignment any
      // `schedule` call had nowhere to send to, and it left `dirty` set for exactly this.
      state.dirty = true;
      dirty(this, state);
    } catch (error) {
      // Warn, not debug: a card that never opened means the user gets no streaming at all, and the
      // symptom from their side is indistinguishable from a model that produced no deltas.
      this.log.warn('opening the reply card failed', {
        conversationKey: state.conversationKey,
        error: describeFeishuError(error),
      });
      this.trail.recordFailure?.('card.open-failed', {
        conversationKey: state.conversationKey,
        // The API's own words. `error.message` on an axios rejection is "Request failed with status code
        // 400", which names no cause at all — and the cause is the whole point of recording a failure.
        error: describeFeishuError(error),
      });
      // Remembered so the turn can still be delivered: `cardId` stays undefined, every push is a
      // no-op, and without this the answer would exist only in the Harness while the person who asked
      // waits in Feishu for a reply that never comes.
      state.cardFailed = String(error?.message ?? error);
      // A turn that already ended has no later chance to be delivered, so this is where a queued end
      // is honoured: the card never opened, and `finish` sends the answer as a plain message.
      if (state.finalizeQueued) await this.finish(state);
    } finally {
      if ((state.cardEpoch ?? 0) === openEpoch) {
        state.opening = false;
      }
    }
  },

  /**
   * Deliver a turn whose card never opened, as a plain message.
   *
   * The last line of defence for the one failure the reader cannot see: card creation is two API
   * round trips, and when it fails the turn runs to completion with nowhere to put its output. The
   * answer is sent as markdown instead, with a line saying why it arrived this way — a channel that
   * answers in the wrong shape is worth a great deal more than one that does not answer.
   *
   * A turn that failed with no text gets the failure card instead, which is what that card was
   * written for: the reader needs to know the turn did not work, and that retrying is possible.
   * A stopped turn with no text sends nothing — there is no answer to rescue, and the reader is the
   * one who stopped it.
   */
  async deliverWithoutCard(this: any, state) {
    if (state.recalled) return;
    const channel = await channelFor(this.connection);
    if (!channel?.send) return;
    const answer = String(state.answer ?? '').trim();
    const why = state.cardFailed ? `（${state.cardFailed}）` : '';
    const routing = this.replyRouting(state.trigger ?? this.triggers?.get?.(state.conversationKey));
    try {
      if (answer) {
        const markdown =
          state.plainReply || state.cotDelivered || !state.cardFailed
            ? answer
            : `${answer}\n\n---\n_这一轮没能显示成流式卡片${why}，正文已在上方送达。_`;
        // A post `md` element paints `<at user_id>` as a name and Feishu does not emit a mention
        // event for it. Keep `@姓名` as text here; `pingMentions` sends the real text mention.
        const sent = await channel.send(state.chatId, { markdown }, routing);
        if (sent?.messageId) {
          state.messageId ??= sent.messageId;
          state.botMessageIds?.add?.(sent.messageId);
          this.noteBotMessage(state.conversationKey, sent.messageId);
          this.rememberCotTurn?.(state);
        }
        await this.pingMentions(state, state.answer);
        this.log.info('delivered a turn without its card', {
          conversationKey: state.conversationKey,
          chars: answer.length,
        });
        return;
      }
      if (state.outcome === 'error') {
        // The failure card is assembled here rather than reused from the streaming path, because that
        // path appends its retry row onto a card it already owns — and this one never got that far.
        // The retry control rides along so the reader can try again without retyping the question.
        const card = failureCard({
          title: '这次回复没能完成',
          text: `${state.errorText ?? '本轮运行失败'}${why ? ` · 卡片未能打开${why}` : ''}`,
          prompt: state.prompt,
        });
        card.body.elements.push(...recoveryElements(cardContext(state)));
        const sent = await channel.send(state.chatId, { card }, routing);
        if (sent?.messageId) {
          state.messageId ??= sent.messageId;
          state.botMessageIds?.add?.(sent.messageId);
          this.noteBotMessage(state.conversationKey, sent.messageId);
          this.rememberCotTurn?.(state);
        }
        this.log.info('reported a failed turn without its card', {
          conversationKey: state.conversationKey,
        });
      }
    } catch (error) {
      this.log.warn('could not deliver a turn whose card never opened', {
        conversationKey: state.conversationKey,
        error: String(error?.message ?? error),
      });
    }
  },


  // ── content updates ──────────────────────────────────────────────────────────────




  /**
   * Send whatever changed, as one batch of CardKit operations.
   *
   * ## The card grows
   *
   * The card is created as a status bar alone, and the panel and the answer are **inserted** the
   * first time they have something to say. That ordering matters twice over: a card that pre-created
   * both would open with two empty boxes (and an empty markdown element has to be padded with a
   * space, because CardKit rejects empty content), and inserting an element later does not disturb
   * the client's typewriter the way replacing the whole card does.
   *
   * ## One call per frame
   *
   * Everything that changed in a tick goes out as a single `batchUpdate`: the answer prefix, the
   * panel insert, the process detail and the status line. Separate calls would multiply the request
   * count for no benefit.
   */
  /**
   * Send one frame, with **every** failure contained.
   *
   * The body is `pushFrame`; this wrapper exists because of how the failure path is reached. A write
   * runs from a timer, through `write`, into here, and nothing above it awaits the result — so one
   * throw anywhere inside — including inside the *failure handler* — becomes an unhandled rejection,
   * and Node ends the process on those. That is not a theoretical: a missing helper in the recovery
   * branch below took the whole Host down with `fatal load failure`.
   *
   * A card write is the least important thing this plugin does. It may fail, it may fail while
   * failing, and the process must not care.
   */
  async push(this: any, state) {
    try {
      await this.pushFrame(state);
    } catch (error) {
      this.log.error('card write threw; the frame was dropped', {
        conversationKey: state?.conversationKey,
        error: String(error?.message ?? error),
      });
      try {
        this.trail.recordFailure?.('push.threw', {
          conversationKey: state?.conversationKey,
          error: String(error?.message ?? error),
        });
      } catch {
        // A diagnostic that throws must not become the failure it was recording.
      }
    }
  },

  async pushFrame(this: any, state) {
    if (state.finished || !state.cardId || state.unreachable) return;
    const pushEpoch = state.cardEpoch ?? 0;
    const pushCardId = state.cardId;
    const frameRevision = state.revision ?? 0;
    // Permanent schema/content refusals are deterministic for one application state. Heartbeats may
    // refresh elapsed text, but they must not replay the same rejected frame until real state changes.
    if (!state.finalizing && state.permanentFailureRevision === frameRevision) return;
    state.dirty = false;
    state.lastPushAt = Date.now();
    // Refreshed on every write, so what a reloaded instance adopts is never more than one write
    // behind the card the reader can already see. The record coalesces its own disk writes — and a
    // *settling* card is never recorded: `finalize` clears it, and the terminal drain that follows is
    // still a write, which would otherwise put the finished card straight back into the record.
    if (!state.finalizing) this.rememberLive(state);

    // Re-read per frame (a map lookup): an engine can leave Plan mid-turn — a chat-approved plan
    // switches the session to Agent as its turn starts — and the header must follow it.
    if (!state.prefaceOnly) state.mode = sessionModeOf(this.router?.ctx?.engineHub, state.sessionId);

    const actions: any[] = [];
    // The context is a real slot, not opening-card decoration: workspace/title can resolve after the
    // 400 ms opening budget or change on the first session/title event. Keeping it first in this batch
    // also keeps it first when other elements are inserted in the same frame.
    const contextDrop =
      syncSlot(actions, state, {
        id: CONTEXT_ELEMENT_ID,
        stateField: 'contextState',
        pushed: 'context',
        element: state.prefaceOnly ? undefined : contextElement(state),
        target: contextInsertTarget(state),
      }) === 'drop';
    /** Whether the queue block has to come off the card after this batch. See the queue leg below. */
    // Both are computed by their `syncSlot` calls below, in this order: the goal anchors above the
    // queue, so the goal's insert target is decided before the queue's slot is brought into line.

    // The whole answer, not a paced prefix: the client animates the difference, and holding text
    // back here would double-throttle the typewriter. `holdUnstableTail` trims anything mid-syntax
    // so each frame is still a clean prefix extension of the last.
    // The terminal frame carries everything: a held tail is only safe to hold while more text can
    // still arrive, and an answer that ends on a table row has no newline coming to release it.
    //
    // **Cached on the answer's own length.** Sanitising is five passes over the whole text and
    // bounding measures every code point of it — measured at ~1.1 ms for a 24 KB answer, spent again
    // identically on every heartbeat and every panel-only frame, of which a turn has many. The answer
    // is append-only (`appendText`; `setText` delegates to it; `rollover` and `adopt` build a *new*
    // state), so the rendered result is a pure function of `answer.length` and `finalizing`.
    const answerKey = `${state.finalizing ? 'final' : 'live'}:${state.answer.length}`;
    let answer;
    if (state.renderedAnswer?.key === answerKey) {
      answer = state.renderedAnswer.text;
    } else {
      const stable = state.finalizing ? state.answer : holdUnstableTail(state.answer);
      answer = boundAnswer(sanitizeFeishuCardMarkdown(stable, this.answerOptions(state)));
      state.renderedAnswer = { key: answerKey, text: answer };
    }
    // Hold back brief single-paragraph pre-tool narrations during live agent streaming when a tool
    // is running/preparing or the process panel is already expanded on the card, so the card does
    // not prematurely insert `answer`, collapse `process`, and then 500ms later delete `answer`
    // and re-expand `process` when the tool call arrives.
    const baseLen = state.carriedAnswerLength ?? 0;
    // Hold a short narration only while a tool is actually starting. The chain stays open
    // beside the answer, so an expanded step must not keep the answer off the card.
    const holdPreToolNarration =
      state.streamingText === true &&
      !state.finalizing &&
      baseLen === 0 &&
      state.answerState === 'absent' &&
      (state.tools.some((tool) => tool.status === 'running') || Boolean(state.activity?.preparing));
    if (holdPreToolNarration) {
      answer = '';
    }
    /**
     * The answer text to write through the **typewriter** endpoint rather than as a batch action.
     *
     * `cardElement.content` is the call that animates: when the new text extends the old, the client
     * types the difference instead of re-rendering the element. A `partial_update_element` sets the
     * same field but is a general element patch, and the client treats it as a replacement — which is
     * what made streaming arrive in patches (「一片一片」) rather than as typing.
     *
     * The runtime streams its answer through exactly this endpoint (`updateElementContent`) and keeps
     * `batchUpdate` for everything else, so this channel does the same. It costs no extra round trip in
     * the common case: the panel and status line change far less often than the answer, so most ticks
     * have an empty batch and send only this.
     */
    let typewritten;
    const answerDrop = !answer && state.answerState !== 'absent';
    if (answerDrop) {
      state.answerState = 'absent';
      delete state.pushed[ANSWER_ELEMENT_ID];
    }
    if (answer && state.codeState === 'present' && state.pushed?.codePlace === 'before-progress') {
      const ok = await this.dropElement(state, CODE_CHANGES_ELEMENT_ID);
      if (ok) {
        state.codeState = 'absent';
        delete state.pushed.code;
        delete state.pushed.codePlace;
      }
    }
    if (answer) {
      if (state.answerState === 'uncertain') {
        // The insert may or may not have landed. **A content write is the only safe frame**: if the
        // element is there it is corrected in place, and if it is not the API rejects it, which is
        // how `markAbsent` learns to insert next time. Re-inserting blindly is what put two `answer`
        // elements on one card — the older one still holding the older text, both rendered, stacked.
        typewritten = answer;
      } else if (state.answerState === 'absent') {
        state.answerState = 'present';
        actions.push({
          action: 'add_elements',
          params: {
            ...answerInsertTarget(state),
            elements: [answerElement(answer)],
          },
        });
        // The chain stays up. The current step collapses only when the next step starts,
        // and the last step collapses when the turn ends — not when the answer appears.
      } else if (state.pushed[ANSWER_ELEMENT_ID] !== answer) {
        typewritten = answer;
      }
      state.pushed[ANSWER_ELEMENT_ID] = answer;
    }

    const codePlan = await syncCodeBlock(this, state, actions);

    // ── the plan's progress bar, above the goal/queue group ─────────────────────────
    //
    // Same slot shape as the goal: appears when the model writes its first plan, patches as steps
    // complete, and comes off when the plan is cleared. It anchors on the goal when the goal is
    // there (the bar is the first of the live-state rows), on the queue next, on the status bar
    // otherwise — the same order `streamingCard` renders, so a rebuild never moves it.
    const ringDrop =
      syncSlot(actions, state, {
        id: PLAN_PROGRESS_ELEMENT_ID,
        stateField: 'ringState',
        pushed: 'ring',
        element: planProgressElement(state),
        target:
          state.goalState === 'present'
            ? GOAL_ELEMENT_ID
            : state.queueState === 'present'
              ? QUEUE_ELEMENT_ID
              : PROGRESS_ELEMENT_ID,
      }) === 'drop';

    // ── the session's background tasks, below the progress bar and above the goal ─────────────
    //
    // Same slot shape as the progress bar: appears when the model backgrounds its first command, patches
    // as tasks finish, and comes off when the registry empties. It anchors on the goal/queue group
    // like the progress bar does, so the live-state rows keep one order across streaming and rebuilds.
    const bgTasksDrop =
      syncSlot(actions, state, {
        id: BG_TASKS_ELEMENT_ID,
        stateField: 'bgTasksState',
        pushed: 'bgTasks',
        element: bgTasksElement({ ...state, scope: { conversationKey: state.conversationKey } }),
        // The header IS the live readout (count + oldest age); a collapsed-panel patch freeze
        // would stop the count the reader glances at. The body is bounded by the registry cap,
        // so the height-lock risk the freeze guards against does not apply here.
        patchCollapsed: true,
        target:
          state.goalState === 'present'
            ? GOAL_ELEMENT_ID
            : state.queueState === 'present'
              ? QUEUE_ELEMENT_ID
              : PROGRESS_ELEMENT_ID,
      }) === 'drop';

    // ── the session's goal, pinned above the queue ────────────────────────────────
    //
    // **The insert target is the queue when the queue is there.** Both rows anchor on the status bar,
    // and anchoring both on it puts them in whatever order they happened to arrive — a goal created
    // after messages were already queued would land *under* the queue. Anchoring on the row that must
    // stay below it is what makes the order a fact rather than a race.
    const goalDrop =
      syncSlot(actions, state, {
        id: GOAL_ELEMENT_ID,
        stateField: 'goalState',
        pushed: 'goal',
        element: goalElement(state),
        target: state.queueState === 'present' ? QUEUE_ELEMENT_ID : PROGRESS_ELEMENT_ID,
      }) === 'drop';

    // ── the queue of messages waiting behind this turn ────────────────────────────
    //
    // Same one-slot/two-writes shape as the prompt, and for the same reason: the block appears when
    // the first message is queued, changes as more arrive or some are taken back, and has to *go away*
    // when the queue drains — an always-present block would put 「排队 0 条」 on every reply this
    // channel ever sends. `queueState` is what makes the insert happen once.
    const queueDrop =
      syncSlot(actions, state, {
        id: QUEUE_ELEMENT_ID,
        stateField: 'queueState',
        pushed: 'queue',
        element: queueElement(state),
        target: PROGRESS_ELEMENT_ID,
      }) === 'drop';

    const status = statusText(state);
    const color = statusColor(state);
    const statusMark = `${color}\0${status}`;
    if (state.pushed.status !== statusMark) {
      actions.push({
        action: 'partial_update_element',
        params: { element_id: PROGRESS_STATUS_ELEMENT_ID, partial_element: progressStatusPatch(status, color) },
      });
      state.pushed.status = statusMark;
    }

    // ── the human-in-the-loop prompt ─────────────────────────────────────────────
    //
    // One slot, two possible writes: the insert that puts it on the card, and the patch that swaps its
    // content (a prompt becoming its own trace). The patch is idempotent, which is why a failed one is
    // retried below while a failed insert is not — see `markInsertOutcome`.
    const hitl = state.hitl;
    const hitlQueued = hitl?.queued;
    // The prompt's extras (a question's `form`) sit at the body's top level because a `column` cannot
    // hold them, so the patch that settles the round cannot take them away: they are removed one call
    // at a time **after** the batch below, best effort — see {@link dropElement}. Sending the delete
    // inside this batch instead made the whole frame's patch hinge on an element that may already be
    // gone, and a batch is atomic on Feishu's side.
    const hitlDrop = hitlQueued === 'update' ? (state.hitlExtras ?? []) : [];
    if (hitlQueued === 'insert') {
      actions.push({
        action: 'add_elements',
        params: {
          type: 'insert_before',
          target_element_id: PROGRESS_ELEMENT_ID,
          elements: [hitl.element],
        },
      });
    } else if (hitlQueued === 'update') {
      actions.push({
        action: 'partial_update_element',
        params: { element_id: hitl.element.element_id, partial_element: hitl.patch },
      });
    }

    // Keep the client's typing rate near the rate the text is arriving, so the display does not fall
    // behind a fast model and does not stutter on a slow one. This is a settings write of its own — it
    // restates the whole card config — so it is not a batch action.
    const pace = adaptedPace(state);
    const stopDrop = Boolean(state.stopDropPending);

    // A tick that only advances the answer still has to go out — and it goes out through the
    // typewriter endpoint, so it is not an empty tick just because the batch is empty.
    // The queue's delete is the one action that lives outside the batch, so a frame that only has to
    // take the block away is still a frame worth sending.
    if (actions.length === 0 && typewritten === undefined && !pace && !contextDrop && !queueDrop && !goalDrop && !ringDrop && !bgTasksDrop && !stopDrop && !answerDrop) return;

    // If `insertHitlExtras` paused `streaming_mode` while a question form was up, re-open it
    // before any batchUpdate or setElement once the form is settled so Feishu does not reject
    // the frame with `300309 (streaming mode is closed)` and force a full-card rebuild.
    const reopenPausedStream =
      Boolean(state.streamingPausedForHitl) &&
      !(hitl && !hitlQueued && (state.hitlExtras?.length ?? 0) > 0) &&
      !(hitlQueued === 'insert' && (hitl?.extras?.length ?? 0) > 0);
    if (reopenPausedStream) {
      state.streamingPausedForHitl = false;
      await this.cardkit
        .updateStreamingPace(
          state.cardId,
          seq(this, state),
          state.printStep ?? { default: 2, android: 2, ios: 2, pc: 3 },
          state.summaryText || statusText(state),
          state.printFrequency ?? { pc: 30, mobile: 50 },
        )
        .catch(() => {});
    }

    const sequence = actions.length > 0 ? seq(this, state) : state.sequence + 1 + (state.sequenceJump ?? 0);
    this.trail.record('push', {
      conversationKey: state.conversationKey,
      sequence,
      actions: [...actions.map((entry) => entry.action), ...(typewritten === undefined ? [] : ['content'])],
      chars: state.answer.length,
    });
    /** Whether the batch itself was accepted — a later call failing must not unwind what it inserted. */
    let batchLanded = actions.length === 0;
    /** Element endpoint currently awaiting a response, used when the API omits the id from 300313. */
    let writeTarget;
    try {
      // Structure first: an element has to exist before its content can be written, and the insert is
      // what puts it there.
      if (actions.length > 0) {
        await this.cardkit.batchUpdate(state.cardId, actions, sequence);
        batchLanded = true;
        codePlan?.commit();
        state.duplicateRecovered = false;
        state.duplicateAdopted = false;
        // An insert changes what a successor must not insert again; the frame-start record predates it.
        if (!state.finalizing && actions.some((entry) => entry.action === 'add_elements')) this.rememberLive(state);
        // **A batch that got through clears the failure record** — and it has to be *this* call. The
        // whole-card path does not answer for the batch path: it is a different endpoint, so a
        // whole-card rewrite that succeeded said nothing about whether the batch refusal was over, and
        // clearing there re-filed the same failure on the very next tick.
        state.pushFailureKey = undefined;
        if (hitlQueued) markHitlWritten(state, hitl, hitlQueued, hitlDrop);
      }
      // A settled prompt's form goes with it, one best-effort call each. After the batch, because the
      // patch is what makes the round look settled and no stale element may hold it back.
      //
      // Executed sequentially rather than with `Promise.all` so each deletion increments `seq(this, state)`
      // in strict wire order and never triggers Feishu `300317 (sequence number compare failed)`.
      // Kept outside `if (actions.length > 0)` so a frame whose only job is dropping the
      // drained queue block, cleared goal strip, or stop button still executes its deletions.
      if (hitlDrop.length > 0) {
        for (const id of hitlDrop) {
          await this.dropElement(state, id);
        }
        state.hitlExtras = [];
      }
      // Optional blocks leave through one-element calls so a stale/missing id cannot reject the batch.
      if (contextDrop) {
        const ok = await this.dropElement(state, CONTEXT_ELEMENT_ID);
        if (ok) state.contextState = 'absent';
        else state.answerReplaced = true;
      }
      // The queue block leaving is its own best-effort call, for the same reason the prompt's extras
      // are: a delete inside the batch would make the whole frame hinge on an element that may
      // already be gone, and a batch is atomic on Feishu's side.
      if (queueDrop) {
        const ok = await this.dropElement(state, QUEUE_ELEMENT_ID);
        if (ok) state.queueState = 'absent';
      }
      // The goal strip is dropped the same way.
      if (goalDrop) {
        const ok = await this.dropElement(state, GOAL_ELEMENT_ID);
        if (ok) state.goalState = 'absent';
      }
      // ...and the progress bar, when the plan it drew was cleared.
      if (ringDrop) {
        const ok = await this.dropElement(state, PLAN_PROGRESS_ELEMENT_ID);
        if (ok) state.ringState = 'absent';
      }
      // ...and the background-task row, when the registry it drew emptied.
      if (bgTasksDrop) {
        const ok = await this.dropElement(state, BG_TASKS_ELEMENT_ID);
        if (ok) state.bgTasksState = 'absent';
      }
      if (stopDrop) {
        state.stopDropPending = false;
        await this.dropElement(state, 'stop_button');
      }
      if (answerDrop) {
        const dropped = await this.dropElement(state, ANSWER_ELEMENT_ID);
        if (!dropped) {
          state.answerState = 'uncertain';
        }
      }
      if (typewritten !== undefined) {
        writeTarget = ANSWER_ELEMENT_ID;
        await this.cardkit.setElement(state.cardId, ANSWER_ELEMENT_ID, typewritten, seq(this, state));
        writeTarget = undefined;
      }
      if (pace && !(hitlQueued && hitl.extras?.length > 0)) {
        await this.cardkit.updateStreamingPace(
          state.cardId,
          seq(this, state),
          pace.printStep,
          state.summaryText || statusText(state),
          pace.printFrequency,
        );
        state.printStep = pace.printStep;
        state.printFrequency = pace.printFrequency;
      }
      // The prompt's extras go on **after** the frame and any typewriter/pace writes in this frame,
      // because `insertHitlExtras` closes `streaming_mode` once the form lands so interactive fields
      // do not reset while the reader types into them.
      if (actions.length > 0 && hitlQueued && hitl.extras?.length > 0) {
        await this.insertHitlExtras(state, hitl);
      }
      // The record above was taken before the prompt landed; a reload in between must still see it.
      if (hitlQueued && !state.finalizing) this.rememberLive(state);
      if (state.pushed[ANSWER_ELEMENT_ID]) markLatency(state, 'firstTextAt');
      // The desync budget is for consecutive refusals; a card that accepted a write has recovered.
      state.sequenceJumps = 0;
      state.pushBackoffMs = 0;
      state.skeletonRebuilds = 0;
      state.internalErrors = 0;
      state.permanentFailureRevision = undefined;
    } catch (error) {
      // Whatever went wrong, the bookkeeping for anything this batch claimed to have inserted has to
      // be undone — otherwise the next frame patches an element that was never created, and every
      // frame after it fails the same way. This applies to the disconnected case too: a write that
      // never reached the API inserted nothing.
      // A disconnected channel never sent anything, so its inserts are genuinely absent. Anything
      // else reached Feishu and failed there, which leaves the outcome unknown.
      const offline = /连接尚未就绪/.test(String(error?.message ?? ''));
      // A write refused over its sequence, rate limit, or uuid was not applied at all, so what it
      // inserted is absent — reading it as "maybe landed" left the answer `uncertain` and re-sent every frame.
      const notApplied =
        offline || isSequenceDesync(error) || /200770|200400|99991400|frequency limit/i.test(feishuErrorText(error));
      if (!batchLanded) {
        const contextWrite = actions.some(
          (entry) =>
            entry.params?.element_id === CONTEXT_ELEMENT_ID ||
            entry.params?.elements?.some?.((element) => element?.element_id === CONTEXT_ELEMENT_ID),
        );
        const contextInsert = actions.some(
          (entry) =>
            entry.action === 'add_elements' &&
            entry.params?.elements?.some?.((element) => element?.element_id === CONTEXT_ELEMENT_ID),
        );
        markInsertOutcome(state, actions, !notApplied, error);
        if (contextWrite && !isDuplicateId(error)) {
          // `finishInner` uses this existing flag to select its whole-card fallback. A rejected
          // context write must not let the terminal patch preserve a missing or stale header.
          state.answerReplaced = true;
        }
        if (answerDrop) state.answerState = 'present';
        // Old live-card records did not say whether their already-rendered context slot existed.
        // A duplicate insert is proof that it does; adopt it, then patch the desired bytes next frame.
        if (contextInsert && isDuplicateId(error)) {
          state.contextState = 'present';
          delete state.pushed.context;
          state.dirty = true;
          arm(this, state);
          return;
        }
      } else if (writeTarget === ANSWER_ELEMENT_ID && isMissingElement(error)) {
        // setElement is itself the target when a bare 300313 omits the id. This applies even when
        // local bookkeeping said `present`; Feishu's response is authoritative and next frame inserts.
        resetMissingElement(state, missingElementName(error) ?? ANSWER_ELEMENT_ID);
      } else {
        const namedMissing = missingElementName(error);
        if (namedMissing) resetMissingElement(state, namedMissing);
      }
      // **The fingerprints were taken before sending, so a frame that did not land must not count as
      // sent** — or the next one sees "no change" and the reader never gets it. Cleared *before* the
      // duplicate-id return below, which is a `return` too: leaving them set there claimed the new
      // answer text had been written by a `setElement` that never ran, so every later frame computed
      // "nothing changed", and the terminal patch compared against the same stale fingerprint and
      // skipped the repair as well. The card kept an older text with no truncation notice.
      delete state.pushed[ANSWER_ELEMENT_ID];
      // A duplicate id is already on the card. A named missing element is the only slot that left.
      // Resetting every fold to absent makes the next frame insert them again, and Feishu rejects
      // that batch — the same ids, about once a second, for the rest of the turn. Transient
      // failures still retry the insert: that write may never have reached the card.
      if (!batchLanded && isDuplicateId(error)) {
        delete state.pushed.status;
        if (adoptDuplicateSlots(state, error)) state.duplicateAdopted = true;
      } else if (!batchLanded && isMissingElement(error)) {
        delete state.pushed.status;
      } else if (!batchLanded && !isRejected(error)) {
        delete state.pushed.status;
        // Only a batch that *inserted* the code block can have left it absent. A batch that merely
        // patched it (`300308` on a `partial_update_element`) says nothing about the block being gone:
        // resetting it there made the next frame insert it again, Feishu refused that as
        // `300301 Duplicate ID`, the adoption patched it, the next `300308` reset it — a loop that
        // lasted the rest of the turn. Dropping the fingerprint is enough for the next frame to re-patch.
        const insertedCode = actions.some(
          (entry) =>
            entry.action === 'add_elements' &&
            entry.params?.elements?.some?.((element) => element?.element_id === CODE_CHANGES_ELEMENT_ID),
        );
        if (insertedCode) {
          state.codeState = 'absent';
          delete state.pushed.codePlace;
        }
        delete state.pushed.code;
      }
      if (
        state.finished ||
        state.finalizing ||
        this.disposed ||
        !state.cardId ||
        (state.cardEpoch ?? 0) !== pushEpoch ||
        state.cardId !== pushCardId
      ) {
        return;
      }
      // **A duplicate is adopted, not failed.** The card already carries the prompt's slot, so what it
      // owes now is a patch with this round's content — and nothing else will ask for a frame until the
      // answer changes. Without this the slot sits there showing the previous round's prompt.
      if (isDuplicateId(error) && state.hitl?.queued === 'update') {
        state.dirty = true;
        arm(this, state);
        // ...and it is not a failed update: the next frame is the patch this write was for.
        this.trail.record?.('push.adopted', {
          conversationKey: state.conversationKey,
          elementId: state.hitl?.element?.element_id,
        });
        return;
      }
      // The chain or the code block is already on the card. One follow-up patches it. A second
      // identical refusal is a real failure — arming it again is the retry storm this branch exists
      // to stop. The flag clears when a batch lands.
      if (state.duplicateAdopted && !state.duplicateRecovered) {
        state.duplicateRecovered = true;
        state.duplicateAdopted = false;
        state.dirty = true;
        arm(this, state);
        this.trail.record?.('push.adopted', {
          conversationKey: state.conversationKey,
          elementId: CODE_CHANGES_ELEMENT_ID,
        });
        return;
      }

      // **A card whose streaming mode is closed can still be written — by replacing it.** Feishu
      // rejects every element write and every pace update once streaming is off (`300309`), and that
      // is exactly what a card looks like when the instance that closed it went away mid-turn, or
      // when an adopted card had already been settled once. Every frame fails from then on and the
      // answer never appears again, so the card is rebuilt whole: `updateCardFull` needs no streaming
      // mode, and re-opens it.
      //
      // **A card missing its own status bar is the same case.** `progress`/`progress_status` are part of
      // the skeleton every streaming card is opened with, so a patch refused because one is gone means
      // another writer already settled this card — and no later frame can succeed (a crash log held 229
      // identical refusals). Rebuilding restores the skeleton; it is bounded, because a card that loses
      // it again straight away is one this instance does not own.
      const skeletonGone = isMissingSkeleton(error);
      const internalErr = isServerInternalError(error);
      if (internalErr) {
        state.internalErrors = (state.internalErrors ?? 0) + 1;
        const now = Date.now();
        state.internalErrorTimes = (state.internalErrorTimes ?? [])
          .filter((at) => Number.isFinite(at) && now - at <= INTERNAL_ERROR_WINDOW_MS);
        state.internalErrorTimes.push(now);
        // Intermittent failures hours apart must not eventually kill a healthy long-running card.
        // A dense burst is still bounded, even when an occasional request happens to get through.
        if (state.internalErrorTimes.length >= INTERNAL_ERROR_LIMIT) {
          if (!state.unreachable) {
            state.unreachable = true;
            this.log.warn('card stopped accepting writes after repeated internal errors', {
              conversationKey: state.conversationKey,
              internalErrors: state.internalErrorTimes.length,
              windowMs: INTERNAL_ERROR_WINDOW_MS,
            });
            this.trail.recordFailure?.('card.unreachable', {
              conversationKey: state.conversationKey,
              error: describeFeishuError(error),
            });
          }
          return;
        }
      }
      const rebuildForInternalError =
        internalErr && state.internalErrors % 3 === 0 && (state.skeletonRebuilds ?? 0) < SKELETON_REBUILDS;
      if ((skeletonGone || (internalErr && state.internalErrors >= 6)) && (state.skeletonRebuilds ?? 0) >= SKELETON_REBUILDS) {
        if (!state.unreachable) {
          state.unreachable = true;
          this.log.warn('card stopped accepting writes: its skeleton is gone and rebuilding did not hold', {
            conversationKey: state.conversationKey,
          });
          this.trail.recordFailure?.('card.unreachable', {
            conversationKey: state.conversationKey,
            error: describeFeishuError(error),
          });
        }
        return;
      }
      if (skeletonGone || rebuildForInternalError) state.skeletonRebuilds = (state.skeletonRebuilds ?? 0) + 1;
      if (isStreamingClosed(error) || skeletonGone || rebuildForInternalError) {
        try {
          if (!state.cardId || (state.cardEpoch ?? 0) !== pushEpoch || state.cardId !== pushCardId) {
            return;
          }
          // Everything below this point describes one immutable rebuild snapshot. If state changes
          // while the request is in flight, its newer revision is re-armed after this snapshot lands.
          const rebuildRevision = state.revision ?? 0;
          const rebuiltHitl = state.hitl;
          const view = viewOf(state);
          const rebuiltContext = state.prefaceOnly ? undefined : contextElement(view);
          const rebuiltAnswer = boundAnswer(sanitizeFeishuCardMarkdown(state.answer, this.answerOptions(state)));
          const rebuiltStatusText = statusText(state);
          const rebuiltStatusColor = statusColor(state);
          await this.cardkit.updateCardFull(
            pushCardId,
            streamingCard({
              ...view,
              running: true,
              answer: rebuiltAnswer,
              statusText: rebuiltStatusText,
              statusColor: rebuiltStatusColor,
              summaryText: rebuiltStatusText,
              scope: { conversationKey: state.conversationKey },
            }),
            seq(this, state),
          );
          if ((state.cardEpoch ?? 0) !== pushEpoch || state.cardId !== pushCardId) return;
          state.answerState = rebuiltAnswer ? 'present' : 'absent';
          state.contextState = rebuiltContext ? 'present' : 'absent';
          state.goalState = view.goalElement ? 'present' : 'absent';
          state.queueState = view.queueElement ? 'present' : 'absent';
          const rebuiltRing = planProgressElement(view);
          state.ringState = rebuiltRing ? 'present' : 'absent';
          const rebuiltBgTasks = bgTasksElement(view);
          state.bgTasksState = rebuiltBgTasks ? 'present' : 'absent';
          state.pushed = {
            status: `${rebuiltStatusColor}\0${rebuiltStatusText}`,
            ...(rebuiltContext ? { context: JSON.stringify(rebuiltContext) } : {}),
            ...(rebuiltAnswer ? { [ANSWER_ELEMENT_ID]: rebuiltAnswer } : {}),
            ...(rebuiltRing ? { ring: JSON.stringify(rebuiltRing) } : {}),
            ...(rebuiltBgTasks ? { bgTasks: JSON.stringify(rebuiltBgTasks) } : {}),
          };
          rememberCodeBlock(state, view.changes, Boolean(rebuiltAnswer));
          // The rebuild rendered the whole card from `view`, prompt included — so whatever write the
          // batch owed is settled now, and the next frame has nothing to insert.
          if (state.hitl && state.hitl === rebuiltHitl) {
            state.hitl.onCard = Boolean(view.hitlFrame);
            state.hitl.queued = undefined;
          }
          // A full rebuild is a successful recovery boundary for consecutive and burst failures.
          state.internalErrors = 0;
          state.internalErrorTimes = [];
          state.pushBackoffMs = 0;
          state.permanentFailureRevision = undefined;
          state.duplicateRecovered = false;
          state.duplicateAdopted = false;
          state.dirty = (state.revision ?? 0) !== rebuildRevision;
          if (state.dirty) arm(this, state);
          this.log.info('the card was rebuilt after Feishu closed its streaming mode', {
            conversationKey: state.conversationKey,
          });
          this.trail.recordAlways?.('card.reopened', {
            conversationKey: state.conversationKey,
            error: describeFeishuError(error),
          });
          return;
        } catch (reopenError) {
          this.log.warn('could not rebuild the card after its streaming mode closed', {
            conversationKey: state.conversationKey,
            error: describeFeishuError(reopenError),
          });
        }
      }

      // The offline case is not a card failure: the next tick retries it. Logging it would repeat on
      // every tick and bury the log.
      if (offline) {
        state.dirty = true;
        state.pushBackoffMs = nextPushBackoff(this.pushIntervalMs, state);
        return;
      }

      // **A sequence desync is not about this batch.** See {@link isSequenceDesync}: the card's
      // high-water mark was moved by someone else, so the counter jumps past it and the write is
      // retried. Bounded — a card resequenced three times without a single accepted write is one this
      // process cannot reach, and a warning per tick forever is how that stops being diagnosable.
      if (isSequenceDesync(error)) {
        const jumps = (state.sequenceJumps ?? 0) + 1;
        state.sequenceJumps = jumps;
        if (jumps <= SEQUENCE_DESYNC_JUMPS) {
          state.sequenceJump = (state.sequenceJump ?? 0) + SEQUENCE_DESYNC_STEP;
          state.dirty = true;
          arm(this, state);
          this.trail.record?.('push.resequenced', {
            conversationKey: state.conversationKey,
            jumps,
            jumpTo: state.sequenceJump,
            error: describeFeishuError(error),
          });
        } else if (jumps === SEQUENCE_DESYNC_JUMPS + 1) {
          this.log.warn('card stopped accepting writes: another writer owns its sequence', {
            conversationKey: state.conversationKey,
            jumpTo: state.sequenceJump,
          });
          this.trail.recordFailure?.('card.unreachable', {
            conversationKey: state.conversationKey,
            error: describeFeishuError(error),
          });
        }
        return;
      }

      // A timeout or a reset says nothing about the card, so it is retried rather than reported as a
      // failed update once per tick — and **retried on the same growing delay as everything else**: a
      // network that is timing out must not be asked ten times a second.
      if (isTransient(error)) {
        state.dirty = true;
        state.pushBackoffMs = nextPushBackoff(this.pushIntervalMs, state);
        this.trail.record?.('push.retry', {
          conversationKey: state.conversationKey,
          error: describeFeishuError(error),
        });
        return;
      }

      // **Recorded and logged once per distinct failure.** A permanent refusal is held at the
      // application revision that produced it, so the heartbeat cannot replay it forever; a new
      // revision may try again and a different failure still gets its own diagnostic row.
      const summary = {
        conversationKey: state.conversationKey,
        actions: actions.map((entry) => entry.action),
        error: describeFeishuError(error),
      };
      // **Keyed on the error, not on the frame.** While the same refusal keeps coming back it is the
      // same problem, and the message is the diagnosis — the actions are incidental (they change as
      // content changes, which is why keying on them wrote a fresh row per tick). Cleared by a push
      // that gets through, so a problem that returns after a good frame is filed again.
      const key = `${state.conversationKey}\u0000${summary.error}`;
      if (state.pushFailureKey !== key) {
        state.pushFailureKey = key;
        this.log.warn('card update failed', summary);
        this.trail.recordFailure?.('push.failed', summary);
      }
      if (isRejected(error)) {
        // The same schema/content fingerprint cannot heal by waiting. Record the revision that made
        // it, and let only a real state change (or terminal finalize) attempt a different frame.
        state.permanentFailureRevision = frameRevision;
        return;
      }
      // **And the retry slows down here too.** This is the branch a frequency limit or a 5xx lands
      // in — trying again immediately is at best useless and at worst keeps the limit in force.
      state.dirty = true;
      state.pushBackoffMs = nextPushBackoff(this.pushIntervalMs, state);
    }
  },


};
