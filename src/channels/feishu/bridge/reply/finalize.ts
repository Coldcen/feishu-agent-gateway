/**
 * Turn Finalization, Overflow `.md` Delivery, Terminal Salvage & Teardown (`src/channels/feishu/bridge/reply/finalize.ts`).
 *
 * @module src/channels/feishu/bridge/reply/finalize
 */

import { mentionedOpenIds, sanitizeFeishuCardMarkdown } from '../../../../shared/render.js';
import { MENTION_PING_BATCH, PING_MENTION_TEXT, mentionRequests, unresolvedProseMentions } from '../mention-ping.js';
import { hitlInline, hitlRetiredElements } from '../../cards/hitl.js';
import { duration } from '../../cards/process/index.js';
import { ANSWER_ELEMENT_ID, boundAnswer, finalizeActions, finalizedCard, hasPanelContent, PROGRESS_ELEMENT_ID } from '../../cards/stream/index.js';
import { CONTEXT_ELEMENT_ID } from '../../cards/stream/context.js';
import { PLAN_PROGRESS_ELEMENT_ID } from '../../cards/stream/plan-progress.js';
import { BG_TASKS_ELEMENT_ID, isBgTaskRunning } from '../../cards/stream/bg-tasks.js';
import { channelFor } from '../../client/connection.js';
import { arm, dirty, seq } from './coalescer.js';
import { deliverAnswerImages, prepareAnswerImages, sendPreparedAnswerImages, stripAnswerImages } from './images.js';
import { finishCodeBlockPatches } from './chain.js';
import { cardContext, statusText, viewOf } from './render.js';
import { deliverableFiles, tailElements } from './tail.js';
import { latencyReport } from './latency.js';
import { engineOfSession } from '../../../../engines/catalog.js';
import { isServerInternalError } from './outcome.js';

/**
 * How long the terminal write waits before its one retry after a `300308 Server Internal Error`.
 *
 * Seen live (2026-11-16/17): the whole-card fallback hit the same transient `300308` straight after the
 * patch did, and the turn ended as a plain message under a card frozen mid-stream. A second try a
 * moment later is cheap; the salvage path is still there if that fails too.
 */
const TERMINAL_RETRY_DELAY_MS = 1_500;

const OUTCOME_BY_REASON: Record<string, string> = {
  continued: 'continued',
  aborted: 'stopped',
  error: 'error',
  blocked: 'error',
  'max-tokens': 'truncated',
  timeout: 'detached',
};

export const replyFinalizeMethods = {
  // ── ending a turn ────────────────────────────────────────────────────────────────

  /**
   * The turn is over: settle the writes, then write the terminal card.
   *
   * `finished` is set by {@link finish}, after the pump has caught up. Setting it here would freeze
   * the answer mid-sentence — a turn that produced 295 characters in 529 ms would have rendered only
   * a third of them by `turn/end`, and the terminal card would then reveal the rest in one jump,
   * which is exactly the "no streaming" behaviour the pump exists to remove.
   */
  finalize(this: any, conversationKey, /** @type {{reason?: any, errorText?: any, turnEnd?: any, preserveQueue?: boolean}} */ { reason, errorText, turnEnd, preserveQueue = false }: any = {}) {
    const state = this.active.get(conversationKey);
    if (!state) return;
    // **The end of a turn this card does not own is not its end.** A card opened under a message that
    // arrived mid-turn is waiting for its own turn; the turn that was already running ends first, and
    // closing the card there would end the reader's new card before their message was even answered.
    // Only `turn/end` may be tolerated — a safety timer or a failure must always be able to close it.
    if (turnEnd && (state.turnsAhead ?? 0) > 0) {
      this.cycleCotForQueuedTurn?.(conversationKey, state);
      state.turnsAhead -= 1;
      state.answer = '';
      state.renderedAnswer = undefined;
      state.answerOverflow = 0;
      state.overflowParts = undefined;
      state.carriedAnswerLength = 0;
      state.answerBreakPending = false;
      state.tools = [];
      state.thoughts = [];
      state.interactions = [];
      state.todos = [];
      state.activeTodo = -1;
      // Same physical card: keep its slot bookkeeping and carry only unfinished work.
      state.bgTasks = state.bgTasks.filter(isBgTaskRunning);
      state.steering = [];
      state.skills = undefined;
      state.activity = undefined;
      state.thinkingText = '';
      state.lastThoughtSnapshot = undefined;
      state.hitl = state.hitl?.onCard ? { onCard: true } : undefined;
      state.hitlExtras = [];
      state.awaitingTurn = true;
      this.advanceTimeline(state);
      this.rebuildDetail(state);
      this.armQueuedGrace(state);
      dirty(this, state);
      return;
    }
    if (reason === 'aborted' && !preserveQueue) {
      this.queuedTurnInputs.delete(conversationKey);
    } else if ((this.queuedTurnInputs.get(conversationKey)?.length ?? 0) > 0 || reason === 'continued') {
      // Queued messages are moving to the next turn's fresh card; do not leave stale queue buttons
      // on the finished card of the turn that just completed.
      state.queue = [];
    }
    if (reason === 'continued' && state.hitl?.onCard) {
      // When rolling over to a new card while a prompt was on screen, replace the old card's
      // buttons with a settled trace so no stale clickable buttons remain on the superseded card.
      this.queueHitl(state, hitlInline(hitlRetiredElements()));
    }
    // Four callers can race to end the same turn — `turn/end`, the 30-minute safety timer, a failed
    // prompt submission, and `dispose` — and a second `finish` would append a second outcome row and a
    // second tail to the terminal card. First one in wins; the rest return to a turn already ending.
    if (state.finalizing) return;
    state.finalizing = true;
    // The terminal card must name where the work landed: kick the placement refresh now. `finish`
    // waits (bounded) for this same promise before it builds the card; one that lands even later
    // patches the header in place (`patchFinishedContext`).
    this.settleEnvPlace?.(state);
    // The card is being settled, so a later instance must not adopt it: adoption continues a *running*
    // card, and continuing a finished one would reopen a reply the reader has already read.
    this.forgetLive(state);

    // **A tool still marked running when the turn ends never finished.** Its result was lost, or the turn
    // was stopped while it ran. Left alone it keeps a counter climbing past every real duration, and slows
    // only at the safety valve half an hour later — which reads as a hung agent long after it stopped.
    for (const tool of state.tools) {
      if (tool.status !== 'running') continue;
      // **Cancelled is not failed.** Marking these `error` put 「N 个命令失败」 in the fold underneath a
      // card whose outcome line says 「已停止生成」 — the call did not fail, the reader stopped it, and
      // the verdict counts failures.
      tool.status = reason === 'aborted' ? 'aborted' : 'done';
      tool.durationMs = tool.startedAt ? Date.now() - tool.startedAt : undefined;
      if (!tool.summary) tool.summary = reason === 'aborted' ? '已中断' : '未返回结果';
    }
    // The rows have to be rebuilt from the settled tools: the work log is rendered from them, so without
    // this the panel keeps showing a row as running for as long as the card is on screen.
    this.advanceTimeline(state);
    // **Release the conversation now, not when the terminal card lands.** Writing that card takes
    // seconds (settle the pump, two HTTP calls, let the client's typewriter finish), and in queue mode
    // the next turn's `turn/start` arrives inside that window. While this state stayed in `active`,
    // `ensure` handed the new turn this dying card: its deltas were appended to the finished answer or
    // silently dropped, and its own `finalize` became a no-op — a whole reply lost, invisibly.
    this.active.delete(conversationKey);
    const closingKey = state.id || `${conversationKey}#${Date.now()}`;
    state.closingKey = closingKey;
    this.closing.set(closingKey, state);
    if (errorText) state.errorText = String(errorText).slice(0, 900);
    if (state.pushTimer) {
      clearTimeout(state.pushTimer);
      state.pushTimer = undefined;
    }
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (state.heartbeat) {
      clearInterval(state.heartbeat);
      state.heartbeat = undefined;
    }
    if (state.queuedGrace) {
      clearTimeout(state.queuedGrace);
      state.queuedGrace = undefined;
    }
    if (state.stopGrace) {
      clearTimeout(state.stopGrace);
      state.stopGrace = undefined;
    }
    if (state.adoptedGrace) {
      clearTimeout(state.adoptedGrace);
      state.adoptedGrace = undefined;
    }
    if (state.cotCardOpenTimer) {
      clearTimeout(state.cotCardOpenTimer);
      state.cotCardOpenTimer = undefined;
    }
    state.running = false;
    if (state.answer.trim()) state.panelExpanded = false;
    // What the turn cost, for the closing line of the terminal card: without one a finished reply just
    // stops, and the model tail underneath reads like a stray string. Measured from the message's
    // receipt when there is one — the same base `turn.latency.totalMs` uses — so 「用时」 is the whole
    // turn (queue wait included), not just the time since this card opened.
    const turnBase = Number(state.trigger?.receivedAt) > 0 ? Number(state.trigger.receivedAt) : (state.startedAt ?? Date.now());
    state.elapsedMs = Math.max(0, Date.now() - turnBase);
    if (state.bgHoldTimer) {
      clearTimeout(state.bgHoldTimer);
      state.bgHoldTimer = undefined;
    }
    if (state.bgWait) this.releaseBackgroundHold?.(state);
    if (state.bgFollow) {
      state.bgFollowMs = Math.max(0, Date.now() - state.bgFollow.startedAt);
      // The total covers the follow-up, whatever base the turn's clock started from.
      state.elapsedMs = Math.max(state.elapsedMs, state.bgFollowMs + (state.mainTurnMs ?? 0));
    }
    // The card's own working time, kept separate: the auto feed pin's 30-second rule is about work
    // the agent did, not a message that sat 20 minutes in the queue behind another turn.
    state.runMs = Math.max(0, Date.now() - (state.startedAt ?? Date.now()));
    state.outcome = OUTCOME_BY_REASON[reason] ?? 'success';
    // A stopped turn that produced nothing is said **once**. Writing 「（已停止生成）」 into the answer
    // as well put the same sentence on the card twice — once as the answer, once as the outcome —
    // and the answer element is not where a status belongs.

    // Read once, here, rather than in `finish`: the terminal card is written after the pump has
    // caught up, and a figure read then would describe a session the reader has already moved past.
    // Synchronous by contract — a card update cannot await.
    state.stats = this.sessionStats(state);

    this.rebuildDetail(state, { final: true });
    // **The card may not exist yet.** Creating it is two round trips, and a turn that ends in
    // milliseconds (a refused prompt, a retired session) wins that race. Writing the terminal state
    // now would take `finish`'s `!state.cardId` path — delivering the turn as a plain message, or
    // nothing at all — and the card that opens a moment later would show 「正在思考…」 with a Stop
    // button forever. `open` is told to finish it instead, once the handle exists.
    if (state.opening) {
      state.finalizeQueued = true;
      return;
    }
    void this.finish(state).catch((error) => {
      // A terminal write that fails must not take the process with it; the active slot was already
      // released at the top of `finalize`, so there is no bookkeeping left to undo.
      this.log.warn('finishing the reply card failed', {
        conversationKey,
        error: String(error?.message ?? error),
      });
    });
  },

  /**
   * Write the terminal card, then close streaming mode.
   *
   * Patches rather than replaces **only when the card is known to be in the shape the patch assumes**.
   * A patch cannot add what was never inserted, so a turn whose answer or panel never made it onto the
   * card would finish as a status bar, an action bar and no answer at all. The terminal write is the
   * one place correctness beats a saved re-render, so the shape is checked and a mismatch falls back
   * to writing the whole card.
   */
  async finish(this: any, state) {
    if (state.recalled) return;
    if (state.finishPromise) return state.finishPromise;
    const p = (async () => {
      try {
        await this.settleModel(state);
        // The terminal card is built after this: give the placement refresh `finalize` kicked a
        // bounded moment to land, so the card shows where the work landed rather than a
        // debounce-old placement. The bound only fires when git probes are actually pending —
        // an idle turn pays nothing. A probe that lands later patches the finished card's header.
        if (state.envFlushPromise) {
          await Promise.race([
            Promise.resolve(state.envFlushPromise).catch(() => false),
            new Promise((r) => setTimeout(r, 250).unref?.()),
          ]);
        }
        if (state.contextDescribePromise && (!state.workspace || !state.cwd)) {
          await Promise.race([
            state.contextDescribePromise,
            new Promise<any>((r) => setTimeout(r, 300).unref?.()),
          ]);
        }
        if (!state.cwd && state.sessionId && typeof this.router?.sessionCwd === 'function') {
          const lookedUp = await Promise.resolve(this.router.sessionCwd(state.sessionId)).catch(() => undefined);
          if (lookedUp?.cwd) {
            state.cwd = lookedUp.cwd;
            if (!state.workspace) {
              const base = String(lookedUp.cwd).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
              if (base) state.workspace = base;
            }
          }
        }
        // Before the terminal card is built: a picture the answer references has to be sent, and the
        // reference it leaves behind has to be part of the text that is written, not a second write on a
        // card that is already final.
        const deferImagesAfterCard = Boolean(
          state.cotDeferredCard && !state.cardId && !state.plainReply && !state.cardFailed && this.cardkit?.ready !== false,
        );
        let deferredPendingImages: any[] = [];
        if (deferImagesAfterCard) {
          const prepared = await prepareAnswerImages(this, state).catch((error) => {
            this.log.debug('could not prepare the images the answer referenced', {
              conversationKey: state.conversationKey,
              error: String(error?.message ?? error),
            });
            return { pending: [], stripRefs: [] };
          });
          deferredPendingImages = prepared.pending;
          for (const item of deferredPendingImages) {
            state.imagesSent ??= new Set<any>();
            state.imagesSent.add(item.file.path);
          }
          stripAnswerImages(state, prepared.stripRefs);
        } else {
          const images = await deliverAnswerImages(this, state).catch((error) => {
            this.log.debug('could not deliver the images the answer referenced', {
              conversationKey: state.conversationKey,
              error: String(error?.message ?? error),
            });
            return { refs: [] };
          });
          stripAnswerImages(state, images.refs);
        }
        await this.finishInner(state);
        const latency = latencyReport(state);
        if (latency) {
          this.trail.recordAlways?.('turn.latency', {
            conversationKey: state.conversationKey,
            engine: state.engine ?? engineOfSession(state.sessionId),
            outcome: state.outcome,
            answerChars: state.answer?.length ?? 0,
            ...latency,
          });
          this.log.info('turn latency', { conversationKey: state.conversationKey, ...latency });
        }
        if (deferredPendingImages.length > 0) {
          await sendPreparedAnswerImages(this, state, deferredPendingImages).catch((error) => {
            this.log.debug('could not deliver deferred images after opening answer card', {
              conversationKey: state.conversationKey,
              error: String(error?.message ?? error),
            });
          });
        }
        if (state.deferredCardOpened) {
          void this.pingMentions(state, state.answer).catch(() => {});
        }
        const chatId = state.trigger?.chatId || String(state.conversationKey ?? '').split(':')[0];
        void Promise.resolve(this.onTurnSettled?.({ conversationKey: state.conversationKey, chatId })).catch((error) => {
          this.log?.debug?.('the turn settle hook failed', { error: String(error?.message ?? error) });
        });
        if (
          state.outcome !== 'stopped' &&
          (state.outcome === 'error' || (state.runMs ?? state.elapsedMs ?? 0) >= 30_000)
        ) {
          void this.setFeedTimeSensitive(state.conversationKey, true, state.trigger);
        }
      } finally {
        state.terminalBuilt = true;
        // The placement flush may have landed between the terminal view being built and the card
        // being marked finished — too late for the view, too early for the late-probe callback.
        // Compare once more here so the finished card's header cannot keep a stale placement.
        if (state.finished && !state.recalled && state.cardId && typeof this.patchFinishedContext === 'function') {
          this.patchFinishedContext(state);
        }
        if (state.closingKey) this.closing.delete(state.closingKey);
        if (this.closing.get(state.conversationKey) === state) this.closing.delete(state.conversationKey);
      }
    })();
    state.finishPromise = p;
    return p;
  },

  async finishInner(this: any, state) {
    if (state.recalled) return;
    // Live frames may have painted `@姓名` before the roster was warm. Load it before the terminal
    // text is built, and read the member list once more if a name still misses, so the card shows
    // that name with no `@`. The companion reply does the real mention.
    if (typeof state.answer === 'string' && state.answer.includes('@') && this.mentionResolver?.(state)) {
      const ensureMentionRoster = this.connection?.ensureMentionRoster ?? this.connection?.ensureBotRoster;
      if (typeof ensureMentionRoster === 'function') {
        await Promise.resolve(ensureMentionRoster.call(this.connection, state.chatId)).catch(() => {});
        const resolveMention = this.mentionResolver(state);
        const stillMissing = unresolvedProseMentions(
          sanitizeFeishuCardMarkdown(state.answer, { resolveMention }),
        );
        if (stillMissing.length > 0) {
          await Promise.resolve(ensureMentionRoster.call(this.connection, state.chatId, true)).catch(() => {});
        }
      }
      state.mentionRosterReady = true;
      state.renderedAnswer = undefined;
    }
    if (state.cot) {
      const changedFiles = Number(state.changes?.total ?? state.changes?.totalFiles ?? state.changes?.files?.length ?? 0);
      const cotOutcome = await state.cot
        .finish({
          outcome: state.outcome,
          elapsedMs: state.elapsedMs,
          errorText: state.errorText,
          hasAnswer: Boolean(state.answer?.trim()),
          changedFiles: Number.isFinite(changedFiles) && changedFiles > 0 ? changedFiles : 0,
        })
        .catch(() => ({ delivered: false, recalled: false }));
      state.cotDelivered = cotOutcome.delivered === true;
    }

    const sanitized = sanitizeFeishuCardMarkdown(state.answer, this.answerOptions(state));
    const answer = boundAnswer(sanitized);
    /** Whether the card shows less than the turn produced — by the byte budget, or by the buffer cap. */
    const answerCut = answer !== sanitized || (state.answerOverflow ?? 0) > 0;

    if (!state.cardId) {
      this.rememberCotTurn?.(state);
      if (state.cotDeferredCard && !state.plainReply && !state.cardFailed && this.cardkit?.ready !== false) {
        const hasDeliverables = Boolean(state.changes?.files?.length || state.planArtifact);
        if (state.outcome === 'stopped' && !answer.trim() && !hasDeliverables) {
          state.finished = true;
          return;
        }
        const hasBody = Boolean(
          answer.trim() || state.bgTasks.length > 0 ||
            hasDeliverables ||
            state.outcome === 'error' ||
            state.outcome === 'truncated',
        );
        if (!hasBody) {
          state.finished = true;
          return;
        }
        const view = viewOf(state);
        state.terminalBuilt = true;
        const terminal: any = {
          ...view,
          keepBgTasks: this.bgOwners.get(state.conversationKey) === state && state.bgTasks.some(isBgTaskRunning),
          cotDelivered: state.cotDelivered === true,
          answer,
          running: false,
          outcome: state.outcome,
          elapsed: duration(state.elapsedMs),
          elapsedMs: state.elapsedMs,
          errorText: state.errorText,
          statusText: statusText(state),
          summaryText: answer.trim() ? answer.trim().slice(0, 60) : '回复',
          recovery: cardContext(state),
          answerPatch: undefined,
          panelPatches: undefined,
          tail: tailElements({
            model: state.model,
            stats: state.stats,
            footer: String(this.config?.replyFooter ?? '').trim(),
            files: state.outcome === 'success' ? deliverableFiles(state.changes, state.imagesSent, state.cwd) : undefined,
            planArtifact: state.outcome === 'success' ? state.planArtifact : undefined,
            scope: { conversationKey: state.conversationKey, sessionId: state.sessionId },
            clientType: state.clientType,
          }),
        };
        const card = finalizedCard(terminal);
        try {
          const handle = await this.cardkit.open(
            card,
            state.chatId,
            this.replyRouting(state.trigger ?? this.triggers.get(state.conversationKey)),
          );
          state.cardId = handle.cardId;
          state.messageId = handle.messageId;
          // A live goal moves its pin to the card the reader is now looking at — the finished one —
          // rather than leaving it on a card that has been superseded.
          if (state.goal) this.pinGoalCard?.(state);
          if (handle.messageId) {
            state.botMessageIds?.add?.(handle.messageId);
            this.noteBotMessage(state.conversationKey, handle.messageId);
          }
          this.rememberCard(state.cardId, card, state);
          this.noteTerminalSlots(state, card);
          state.deferredCardOpened = true;
          if (answerCut) await this.deliverOverflow(state).catch(() => {});
          state.finished = true;
          return;
        } catch (error) {
          state.cardFailed = String(error?.message ?? error);
          this.log.warn('sending finalized answer card failed; falling back to plain message', {
            conversationKey: state.conversationKey,
            error: String(error?.message ?? error),
          });
        }
      }
      // No card was ever created: deliver the turn the only way left, then close it out.
      await this.deliverWithoutCard(state);
      state.finished = true;
      return;
    }
    await this.settlePump(state);
    // Only now: a write that started before the terminal card would land after it.
    state.finished = true;
    await this.drain(state);

    const liveSanitized = sanitizeFeishuCardMarkdown(state.answer, this.answerOptions(state));
    const liveAnswer = boundAnswer(liveSanitized);
    const liveAnswerCut = liveAnswer !== liveSanitized || (state.answerOverflow ?? 0) > 0;
    const view = viewOf(state);
    // From here the terminal card is fixed; a change summary arriving later has nowhere to go.
    state.terminalBuilt = true;
    const terminal = {
      ...view,
      keepBgTasks: this.bgOwners.get(state.conversationKey) === state && state.bgTasks.some(isBgTaskRunning),
      cotDelivered: state.cotDelivered === true,
      answer: liveAnswer,
      running: false,
      outcome: state.outcome,
      elapsed: duration(state.elapsedMs),
      elapsedMs: state.elapsedMs,
      bgFollowMs: state.bgFollowMs,
      bgStillRunning: state.bgStillRunning,
      errorText: state.errorText,
      statusText: statusText(state),
      summaryText: liveAnswer.trim() ? liveAnswer.trim().slice(0, 60) : '回复',
      recovery: cardContext(state),
      answerPatch: liveAnswer && state.pushed[ANSWER_ELEMENT_ID] !== liveAnswer ? liveAnswer : undefined,
      panelPatches: undefined,
      tail: undefined,
    };
    terminal.tail = tailElements({
      model: state.model,
      stats: state.stats,
      footer: String(this.config?.replyFooter ?? '').trim(),
      files: state.outcome === 'success' ? deliverableFiles(state.changes, state.imagesSent, state.cwd) : undefined,
      planArtifact: state.outcome === 'success' ? state.planArtifact : undefined,
      scope: { conversationKey: state.conversationKey, sessionId: state.sessionId },
      clientType: state.clientType,
    });
    const card = finalizedCard(terminal);

    this.rememberCard(state.cardId, card, state);
    let terminalWritten = false;
    try {
      const complete =
        !terminal.keepBgTasks &&
        !state.answerReplaced &&
        (!view.answer || state.answerState === 'present') &&
        (!hasPanelContent(view) || state.panelState === 'present') &&
        (state.queueState !== 'present' || Boolean(terminal.queueElement)) &&
        (state.goalState !== 'present' || Boolean(terminal.goalElement));
      if (complete) {
        terminal.panelPatches = finishCodeBlockPatches(state);
        // The live ring slot comes off as its own best-effort call, before the batch: the terminal
        // render appends its own final ring, and a delete inside the atomic batch would take the
        // whole terminal write down if the element was already gone. `uncertain` counts too — the
        // insert may have landed, and a second ring on the finished card is the visible failure.
        // A failed drop falls through to the full-card rewrite, which replaces everything.
        let ringDropped = true;
        if (state.ringState !== 'absent') {
          ringDropped = Boolean(await this.dropElement(state, PLAN_PROGRESS_ELEMENT_ID).catch(() => false));
          if (ringDropped) state.ringState = 'absent';
        }
        // The background-task row comes off the same way. Unlike the progress bar there is no terminal
        // re-append: a finished turn's tasks are history, and the next turn's registry edge
        // brings the row back if work is still in flight.
        let bgTasksDropped = true;
        if (state.bgTasksState !== 'absent') {
          bgTasksDropped = Boolean(await this.dropElement(state, BG_TASKS_ELEMENT_ID).catch(() => false));
          if (bgTasksDropped) state.bgTasksState = 'absent';
        }
        const terminalWrite = ringDropped && bgTasksDropped
          ? this.cardkit
              .batchUpdate(state.cardId, finalizeActions(terminal), seq(this, state))
              .catch(async (error) => {
                this.log.debug('patching the terminal card failed; replacing it instead', {
                  error: String(error?.message ?? error),
                });
                await this.writeTerminalFull(state, card);
              })
          : this.writeTerminalFull(state, card);
        await terminalWrite;
      } else {
        await this.writeTerminalFull(state, card);
      }
      terminalWritten = true;
      // The card shows a resolved name with no `@`. The real Feishu mention is one companion reply
      // quoting the card (after any overflow `.md` file so peer bots receive attachments in the same turn).
      if (liveAnswerCut) {
        void this.deliverOverflow(state)
          .catch(() => {})
          .finally(() => {
            void this.pingMentions(state, state.answer).catch(() => {});
          });
      } else {
        void this.pingMentions(state, state.answer).catch(() => {});
      }
      // Work finished in the background, on a card the reader has likely scrolled past: one short
      // reply under it, so the chat shows something new. Card edits never notify.
      if (state.bgFollow && state.outcome === 'success') void this.notifyBackgroundDone(state).catch(() => {});

      // The prompt's form goes with the turn, one best-effort call each — see `dropElement`. Armed ids
      // only: those are the ones the card is known to carry, so nothing here can fail on an element
      // that is already gone. Executed sequentially to avoid `300317` sequence collisions.
      if (state.hitlExtras?.length > 0) {
        for (const id of state.hitlExtras) {
          await this.dropElement(state, id);
        }
      }
      state.hitlExtras = [];

      // Let the client finish typing before streaming mode is closed. `closeStreaming` ends the
      // playback immediately and flushes whatever has not been printed in one block, which reads as
      // "it streams, and then the whole ending appears at once". The playhead cannot be queried, so the
      // wait is estimated from the characters the last frame did not carry, capped so a long tail
      // cannot hold the card open.
      const writtenAt = state.lastWrittenAt ?? Date.now();
      const unplayed = Math.max(
        state.lastFrameDeltaChars ?? 0,
        liveAnswer.length - (state.lastWrittenChars ?? 0),
      );
      await this.cardkit.settleTypewriter(writtenAt, unplayed, state.printStep, state.printFrequency);
      await this.cardkit.finishStreaming(
        state.cardId,
        seq(this, state),
        liveAnswer.trim() ? liveAnswer.trim().slice(0, 60) : '回复',
      );
    } catch (error) {
      this.log.warn('writing the terminal card failed', {
        conversationKey: state.conversationKey,
        error: String(error?.message ?? error),
      });
      this.trail.recordFailure?.('card.finish-failed', {
        conversationKey: state.conversationKey,
        error: String(error?.message ?? error),
      });
      if (!terminalWritten) await this.salvageTerminal(state, liveAnswer);
    }
  },

  /**
   * Replace the card with its terminal render, retrying once after a transient `300308`.
   *
   * Each attempt takes a fresh sequence, so the retry cannot collide with the one that failed.
   */
  async writeTerminalFull(this: any, state, card) {
    try {
      await this.cardkit.updateCardFull(state.cardId, card, seq(this, state));
    } catch (error) {
      if (!isServerInternalError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, this.terminalRetryDelayMs ?? TERMINAL_RETRY_DELAY_MS));
      await this.cardkit.updateCardFull(state.cardId, card, seq(this, state));
    }
    this.noteTerminalSlots(state, card);
  },

  /**
   * Record what a whole-card terminal write actually put on the card. Without this the slot
   * tri-states and pushed fingerprints still describe the last streaming frame, and a late
   * placement patch would re-insert a context element the finished card already carries
   * (`300301 Duplicate ID`).
   */
  noteTerminalSlots(this: any, state, card) {
    try {
      const elements = card?.body?.elements ?? [];
      const findById = (id: string) => elements.find((element: any) => element?.element_id === id);
      const context = findById(CONTEXT_ELEMENT_ID);
      const answer = findById(ANSWER_ELEMENT_ID);
      const ring = findById(PLAN_PROGRESS_ELEMENT_ID);
      const bgRow = findById(BG_TASKS_ELEMENT_ID);
      state.contextState = context ? 'present' : 'absent';
      state.answerState = answer ? 'present' : 'absent';
      state.ringState = ring ? 'present' : 'absent';
      state.bgTasksState = bgRow ? 'present' : 'absent';
      state.pushed = state.pushed ?? {};
      if (context) state.pushed['context'] = JSON.stringify(context);
      else delete state.pushed['context'];
      if (answer) state.pushed[ANSWER_ELEMENT_ID] = answer.content;
      if (ring) state.pushed['ring'] = JSON.stringify(ring);
      else delete state.pushed['ring'];
      if (bgRow) state.pushed['bgTasks'] = JSON.stringify(bgRow);
      else delete state.pushed['bgTasks'];
    } catch {
      // Bookkeeping for a late header patch; never the terminal write's failure path.
    }
  },

  /**
   * Send the complete answer as a `.md` file when the card could only show part of it.
   *
   * Two ways an answer is cut: `boundAnswer` trimmed the rendered text to the card's byte budget, or
   * `appendText` stopped accumulating past its character cap. Either way the reader was told 「完整内容
   * 在 Harness 会话里」 — on a phone, away from that session. The file is sent as a reply to the card's
   * own message, so it sits under the answer it completes, in the same topic.
   *
   * **And when the file cannot be sent, the reader is told that too.** The card they are looking at ends
   * with 「完整内容随后以文件发出」, so a silent failure leaves a promise standing with nothing behind it —
   * the shape this channel keeps fixing. Every way out below reports; see {@link noteMissingOverflow}.
   *
   * @param {ReplyState} state
   */
  /**
   * Notify everyone an answer `@`-mentions, including the person who asked, with a real text mention.
   *
   * A card shows a resolved name with no `@`. A plain message keeps `@姓名` as text. Neither is a
   * Feishu mention event, so the notification is this reply: `上面有内容需要你看一下` plus structured
   * `mentions`, quoting `state.messageId`. The asker is included — a reply notification is not an @.
   * This bot's own open_id is skipped. More than {@link MENTION_PING_BATCH} people go out as further
   * replies of the same shape. A name that misses the warm roster is looked up once more against a
   * fresh member list; a name that still matches nobody, or two people, is left as text and logged.
   */
  async pingMentions(this: any, state, rawText: string) {
    if (state.recalled || state.mentionsPinged || state.mentionsPinging || !state.messageId) return;
    if (typeof rawText !== 'string' || !rawText.includes('@')) return;
    const resolveMention = this.mentionResolver?.(state);
    if (!resolveMention) return;
    state.mentionsPinging = true;
    try {
      const ensure = this.connection?.ensureMentionRoster ?? this.connection?.ensureBotRoster;
      // `finishInner` already warmed the roster for the card. A second forced read would page the
      // member API again for the same turn.
      if (!state.mentionRosterReady && typeof ensure === 'function') {
        await Promise.resolve(ensure.call(this.connection, state.chatId)).catch(() => {});
      }
      const botId = this.connection?.channel?.botIdentity?.openId;
      const trigger = state.trigger ?? this.triggers?.get?.(state.conversationKey);
      const resolveIds = () =>
        mentionedOpenIds(sanitizeFeishuCardMarkdown(rawText, { resolveMention })).filter((id) => id !== botId);
      let resolved = sanitizeFeishuCardMarkdown(rawText, { resolveMention });
      let ids = mentionedOpenIds(resolved).filter((id) => id !== botId);
      let missed = unresolvedProseMentions(resolved);
      if (!state.mentionRosterReady && missed.length > 0 && typeof this.connection?.ensureMentionRoster === 'function') {
        await this.connection.ensureMentionRoster(state.chatId, true).catch(() => {});
        resolved = sanitizeFeishuCardMarkdown(rawText, { resolveMention });
        ids = resolveIds();
        missed = unresolvedProseMentions(resolved);
      }
      if (missed.length > 0) {
        this.log.warn('some @ names did not match a single group member', {
          conversationKey: state.conversationKey,
          names: missed.slice(0, 8),
        });
      }
      if (ids.length === 0) return;
      const channel = await channelFor(this.connection);
      if (!channel?.send) return;
      const routing = this.replyRouting(trigger);
      const batchSize = MENTION_PING_BATCH;
      // Each request line becomes its own @ message, in the model's words; see `mentionRequests`.
      // Anyone the lines miss (a name the resolver needed a fresh roster for) gets the plain notice.
      const wanted = new Set(ids);
      const groups = mentionRequests(rawText, (name) => {
        const id = resolveMention(name);
        return id && wanted.has(id) ? id : undefined;
      });
      const covered = new Set(groups.flatMap((group) => group.ids));
      const leftover = ids.filter((id) => !covered.has(id));
      if (leftover.length > 0) groups.push({ text: PING_MENTION_TEXT, ids: leftover });
      let sentAny = false;
      outer: for (const group of groups) {
        for (let offset = 0; offset < group.ids.length; offset += batchSize) {
          const slice = group.ids.slice(offset, offset + batchSize);
          const mentions = slice.map((openId) => ({
            openId,
            name: this.connection?.memberNameById?.(state.chatId, openId) ?? '',
          }));
          try {
            const sent = await this.sendMentionPing(channel, state, routing, mentions, group.text);
            sentAny = true;
            if (sent?.messageId) {
              state.botMessageIds?.add?.(sent.messageId);
              this.noteBotMessage(state.conversationKey, sent.messageId);
            }
          } catch (error) {
            this.log.warn('could not send the mention notice', {
              conversationKey: state.conversationKey,
              error: String(error?.message ?? error),
              offset,
              count: slice.length,
            });
            break outer;
          }
        }
      }
      if (sentAny) {
        state.mentionsPinged = true;
        this.trail.record?.('answer.mentions', { conversationKey: state.conversationKey, count: ids.length });
      }
    } finally {
      state.mentionsPinging = false;
    }
  },

  /** One text mention. A failed send is tried once more; the second failure rejects. */
  async sendMentionPing(this: any, channel, state, routing, mentions, text = PING_MENTION_TEXT) {
    const send = () =>
      channel.send(
        state.chatId,
        { text },
        { ...routing, replyTo: state.messageId, mentions },
      );
    try {
      return await send();
    } catch (error) {
      const wait = this.mentionPingRetryMs ?? 400;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        return await send();
      } catch (retryError) {
        throw retryError ?? error;
      }
    }
  },

  /**
   * The one message a background follow-up sends: a reply quoting the card, saying it is done.
   *
   * Text, not a card, and short: the card above is the record, this is only the notification. It names
   * the follow-up's first line so the chat list preview says what happened, not just that something did.
   */
  async notifyBackgroundDone(this: any, state) {
    if (state.recalled || state.bgDoneNotified || !state.messageId) return;
    state.bgDoneNotified = true;
    const channel = await channelFor(this.connection);
    if (!channel?.send) return;
    const routing = this.replyRouting(state.trigger ?? this.triggers?.get?.(state.conversationKey));
    const text = backgroundDoneText(state);
    try {
      const sent = await channel.send(state.chatId, { text }, { ...routing, replyTo: state.messageId });
      if (sent?.messageId) {
        state.botMessageIds?.add?.(sent.messageId);
        this.noteBotMessage(state.conversationKey, sent.messageId);
      }
      this.trail.record?.('answer.bg-done', { conversationKey: state.conversationKey });
    } catch (error) {
      this.log.debug('could not send the background-done notice', { error: String(error?.message ?? error) });
    }
  },

  async deliverOverflow(this: any, state) {
    const full = `${state.answer ?? ''}${(state.overflowParts ?? []).join('')}`;
    if (!full.trim()) return;
    if (!this.artifacts?.sendBytes) return this.noteMissingOverflow(state, '本渠道没有配置文件发送');
    const name = `回复-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.md`;
    try {
      const sent = await this.artifacts.sendBytes(state.chatId, { bytes: Buffer.from(full, 'utf8'), name }, {
        replyTo: state.messageId,
        inThread: Boolean((state.trigger ?? this.triggers.get(state.conversationKey))?.threadId),
      });
      if (sent?.ok === false) return this.noteMissingOverflow(state, sent.why ?? '发送被拒绝');
      if (sent?.messageId) {
        state.botMessageIds?.add?.(sent.messageId);
        this.noteBotMessage(state.conversationKey, sent.messageId);
      }
      this.trail.record('answer.file', { conversationKey: state.conversationKey, chars: full.length });
    } catch (error) {
      return this.noteMissingOverflow(state, String(error?.message ?? error));
    }
  },

  /**
   * The card promised a file and there is none: say so in the chat, once, and record the failure.
   *
   * Two audiences, because the failure is invisible from both ends otherwise. The **reader** is told in
   * one line, on the same plain-text path the no-card fallback uses, so the truncation notice above it is
   * not left promising something that will never arrive. **Whoever has to diagnose it** gets a trail row
   * with the API's own reason — recorded whether or not the diagnostic switch is on, like every other
   * failure, which is what makes it show up in `/doctor`'s 最近异常 row.
   *
   * Best-effort throughout: this runs detached, after the card is already finished, and a channel that
   * cannot say "the file is missing" must not also throw.
   */
  async noteMissingOverflow(this: any, state, why) {
    const reason = String(why ?? '').trim().slice(0, 120) || '原因未知';
    this.trail.recordFailure?.('answer.file-failed', { conversationKey: state.conversationKey, why: reason });
    this.log.warn('the full answer could not be sent as a file', {
      conversationKey: state.conversationKey,
      why: reason,
    });
    try {
      const channel = await channelFor(this.connection);
      if (!channel?.send) return;
      await channel.send(
        state.chatId,
        {
          markdown: `完整回复没能作为文件发出（${reason}）。卡片只显示到上限，其余内容请在 Harness 会话里查看。`,
        },
        this.replyRouting(state.trigger ?? this.triggers.get(state.conversationKey)),
      );
    } catch (error) {
      this.log.debug('could not report the missing overflow file in the chat', {
        conversationKey: state.conversationKey,
        error: String(error?.message ?? error),
      });
    }
  },

  /**
   * The terminal card could not be written at all: without this the card spins on 生成中 forever and
   * whatever the last frame missed of the answer is lost. Stop the typing, and if the card does not
   * already show the whole answer, send it as a plain message.
   */
  async salvageTerminal(this: any, state, answer) {
    await this.dropElement(state, PROGRESS_ELEMENT_ID).catch(() => {});
    await this.cardkit.finishStreaming(state.cardId, seq(this, state)).catch(() => {});
    if (!answer.trim() || state.pushed[ANSWER_ELEMENT_ID] === answer) return;
    state.cardFailed ??= '卡片收尾失败';
    await this.deliverWithoutCard(state);
  },

  /**
   * Wait for the write in flight, then send one last frame carrying everything.
   *
   * Bounded: a very long answer is not worth blocking the terminal write indefinitely.
   */
  async settlePump(this: any, state, maxMs = 4_000) {
    if (state.pushTimer) {
      clearTimeout(state.pushTimer);
      state.pushTimer = undefined;
    }
    const deadline = Date.now() + maxMs;
    while (state.writeInFlight && Date.now() < deadline) {
      await new Promise<any>((resolve) => setTimeout(resolve, 20));
    }
    // One last frame with everything, so the streaming content and the terminal content agree.
    state.dirty = true;
    if (!state.writeInFlight && this.cardkit.ready !== false) {
      // Claimed like any other write: a timer frame sent alongside this one races it to CardKit, and
      // whichever sequence lands second is refused (`300317`).
      state.writeInFlight = true;
      try {
        const prevWrittenChars = state.lastWrittenChars ?? 0;
        await this.push(state);
        state.lastFrameDeltaChars = Math.max(0, state.answer.length - prevWrittenChars);
        state.lastWrittenAt = Date.now();
        state.lastWrittenChars = state.answer.length;
      } catch {
        // Logged where it happened; the terminal card carries the whole answer regardless.
      } finally {
        state.writeInFlight = false;
        if (state.dirty && !state.finished && !state.finalizing) arm(this, state);
      }
    }
  },

  /**
   * Stop writing and let the in-flight write land.
   *
   * The terminal card is written only after this: a write that started before it would land after and
   * restore a shorter prefix — or the streaming card itself — over the finished reply.
   */
  async drain(this: any, state) {
    if (state.pushTimer) {
      clearTimeout(state.pushTimer);
      state.pushTimer = undefined;
    }
    state.dirty = false;
    const deadline = Date.now() + 2_000;
    while (state.writeInFlight && Date.now() < deadline) {
      await new Promise<any>((resolve) => setTimeout(resolve, 20));
    }
  },

  /** The question a card was answering, for a retry. */
  promptForRetry(this: any, cardId) {
    return this.cards.get(cardId)?.prompt;
  },

  /** The session a card belongs to, for a retry. */
  sessionForRetry(this: any, cardId) {
    return this.cards.get(cardId)?.sessionId;
  },

  /**
   * Stop every timer and release every card — **without writing a terminal state**.
   *
   * A dispose is how a reload happens: the plugin is torn down while a turn is still streaming, and
   * the replacement instance adopts the live card from `lib/bridge/live.js`. Writing the terminal card
   * here is what made a reload destroy the reader's answer: the card was closed mid-sentence with
   * whatever text existed at that instant, the running turn kept going in the Harness, and the next
   * frame opened a second placeholder that could never show the beginning.
   *
   * The record is deliberately left behind, so the instance that comes back continues in place. A card
   * whose turn really did end has nothing to adopt (the record is cleared by `finalize`), and an
   * adopted card that never receives a frame closes itself after a short grace.
   */
  async dispose(this: any) {
    // Allow any cards already in `this.closing` (whose turn has finished and `finalize()` was called)
    // to complete writing their terminal card and closing streaming mode BEFORE setting `this.disposed = true`.
    // Otherwise `settlePump` / `push` would abort mid-flight after `forgetLive` already removed the card.
    if (this.closing.size > 0) {
      const pending = [...this.closing.values()]
        .map((state) => state.finishPromise)
        .filter(Boolean);
      if (pending.length > 0) {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<any>((resolve) => setTimeout(resolve, 4_500)),
        ]);
      }
    }
    this.disposed = true;
    // Flush any manual pin decision still inside the store's coalescing window — the next instance
    // must see the ownership the reader just claimed, or its first blind clear takes the badge down.
    await this.feedPins?.dispose?.();
    for (const state of [...this.active.values()]) {
      if (state.timer) clearTimeout(state.timer);
      if (state.heartbeat) clearInterval(state.heartbeat);
      if (state.pushTimer) clearTimeout(state.pushTimer);
      if (state.queuedGrace) clearTimeout(state.queuedGrace);
      if (state.adoptedGrace) clearTimeout(state.adoptedGrace);
      if (state.stopGrace) clearTimeout(state.stopGrace);
      if (state.cotCardOpenTimer) clearTimeout(state.cotCardOpenTimer);
      state.cot?.clearFlushTimer?.();
      state.cot?.clearAllToolTimers?.();
    }
    this.active.clear();
    this.closing.clear();
    this.bgOwners.clear();
  },

};

/**
 * 「后台续跑已完成：<first line of the follow-up>」, or the bare phrase when the follow-up wrote nothing.
 * Markdown is stripped: this is a plain text message and the chat list shows it raw.
 */
function backgroundDoneText(state: any): string {
  const start = Number(state?.bgFollow?.answerStart) || 0;
  const tail = String(state?.answer ?? '').slice(start);
  const first = tail
    .split(/\n+/)
    .map((line) => line.replace(/<[^>]+>/g, '').replace(/[*_`#>]/g, '').replace(/^\s*[-+]\s+|^\s*\d+\.\s+/, '').trim())
    .find(Boolean);
  if (!first) return '后台续跑已完成，结果在上方卡片。';
  const clipped = [...first].length > 60 ? `${[...first].slice(0, 59).join('')}…` : first;
  return `后台续跑已完成：${clipped}`;
}
