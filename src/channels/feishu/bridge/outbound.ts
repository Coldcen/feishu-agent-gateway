/**
 * Outbound: Harness session events become live card updates.
 *
 * Three feeds carry everything the card needs, and each is used for exactly one thing:
 *
 *  - **`agent/assistant-stream`** — the process-local token feed. Text deltas extend the answer;
 *    reasoning deltas only mark that thinking is happening; tool-call deltas name the tool that is
 *    about to run, which is what makes the agent panel useful while a long command executes.
 *  - **`session/event`** — the durable, post-commit feed. `turn/start` opens a card for a turn
 *    whose message was queued earlier, `tool/call` and `tool/result` bracket each tool, and
 *    `turn/end` closes the card with the reason it actually ended.
 *  - **`assistant/message`** (also on the durable feed) — the safety net for a turn whose stream
 *    frames were missed, such as a listener that attached mid-turn or a resumed session.
 *
 * Renderables are waited on, not polled: `turn/end` is durable, and `agent/status` is deliberately
 * not used as a completion signal — it flips to idle between steps, which would close the card in
 * the middle of a multi-step turn.
 *
 * @module src/channels/feishu/bridge/outbound
 */

import { engineOfSession } from '../../../engines/catalog.js';
import { formatEngineError, formatModelApplyWarning } from '../../../engines/diagnostics.js';
import { vendorOf } from '../cards/design/vendor.js';
// The one tool-label table, shared with the process panel's rows and the card's status line.
import { activityOf } from '../cards/stream/toolview.js';

/**
 * How many tool calls are remembered per session, and how many sessions at once.
 *
 * The second bound is the one that is easy to forget: an approval always belongs to the turn that is
 * running *now*, so the arguments of anything older are of no use to anyone.
 */
const TOOL_CALLS_PER_SESSION = 256;

/** Tools whose preceding prose is user-facing context rather than disposable pre-tool narration. */
function preservesPreToolProse(name) {
  const lower = String(name ?? '').trim().toLowerCase();
  return (
    lower === 'todo_write' ||
    lower === 'present' ||
    lower === 'ask_user_question' ||
    lower === 'askquestion' ||
    lower === 'ask_question' ||
    lower === 'request_user_input' ||
    lower === 'exit_plan_mode' ||
    lower === 'create_plan' ||
    lower === 'createplan'
  );
}

/** Whether a tool call opens a human question or plan round where preceding prose should be locked in place. */
function isQuestionTool(name) {
  const lower = String(name ?? '').trim().toLowerCase();
  return (
    lower === 'ask_user_question' ||
    lower === 'askquestion' ||
    lower === 'ask_question' ||
    lower === 'request_user_input' ||
    lower === 'exit_plan_mode' ||
    lower === 'create_plan' ||
    lower === 'createplan'
  );
}
const CHANGES_RETRY_MS = 250;
const TOOL_CALL_SESSIONS = 32;

export class OutboundBridge {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {Record<string, any>} options.ctx
   * @param {ReturnType<import('../../../shared/log.js').createLogger>} options.log
   * @param {import('./session/router.js').SessionRouter} options.router
   * @param {import('./reply/index.js').ReplyManager} options.replies
   * @param {import('../../../shared/diagnostics.js').Trail} [options.trail]
   * @param {(sessionId: string) => Promise<object|undefined>} [options.models] The model a session runs.
   * @param {import('../client/cardkit.js').IconUploader} [options.icons] The vendor badges, uploaded once.
   * @param {(session: object) => void} [options.onTurnStart]
   * @param {(session: object, data: object) => void} [options.onGoalChange]
   * @param {(sessionId: string) => void} [options.onTitle]
   */
  constructor({ ctx, log, router, replies, trail, models, icons, onTurnStart, onGoalChange, onTitle }: any) {
    this.ctx = ctx;
    this.log = log;
    this.router = router;
    this.replies = replies;
    this.trail = trail ?? { record() {} };
    /** `(sessionId) => { provider, model }`, for the tail line. */
    this.models = models;
    /** Uploads and caches vendor icons, for the tail's badge. */
    this.icons = icons;
    this.onTurnStart = onTurnStart;
    this.onGoalChange = onGoalChange;
    this.onTitle = onTitle;
    /**
     * Deltas seen per conversation in the current turn.
     *
     * The single most useful number when a reply does not stream: zero here means the token feed
     * never reached the channel and the fault is upstream, non-zero means it did and the fault is in
     * the card. Without it those two look identical from the outside.
     */
    this.deltas = new Map<any, any>();
    this.disposers = [];
    /** Attempt currently feeding each conversation, so a retry resets the buffer. */
    this.attempts = new Map<any, any>();
    /**
     * Which `turn:step` the current attempt belongs to, per conversation.
     *
     * A new attempt id is either a **new step** (a new paragraph, so the answer needs a break) or the
     * **same step retried** (the abandoned text is replaced, so it must not). The attempt id alone
     * cannot tell them apart; this can.
     */
    this.steps = new Map<any, any>();
    /**
     * Tool-call id to tool name, per conversation.
     *
     * The durable feed carries the id on `tool/result` but the name only on `tool/call`, and the
     * streaming feed carries the id on its delta before the name is known. This is the join.
     */
    this.toolNames = new Map<any, any>();
    /** @type {Map<string, Map<string, {name: string, args: object}>>} Session and call to arguments. */
    this.toolArgs = new Map<any, any>();
    this.demotedCalls = new Map<any, any>();
    /**
     * One in-flight promise chain per session, so the ordered feed is handled in order.
     *
     * **The feed is a log, and this is what makes the plugin read it as one.** `ctx.on` hands each
     * event to a fresh call and drops the returned promise, so two events dispatched in the same tick
     * were handled *concurrently* — and because this handler's one `await` is on the change summary,
     * the shorter handler won. The Host appends `workspace/changes` immediately before `turn/end`
     * (sequence 967 and 968 on a real turn), so `turn/end` finished the card first and the summary
     * resolved into a card that was already terminal, where `setChanges` drops it by design.
     *
     * The retry inside `changesSummary` was written for a different race — the record not being
     * readable in the same tick — and it only ever helped when the two events happened to arrive in
     * separate macrotasks. Chaining makes the order the feed already has the order we process it in.
     * @type {Map<string, Promise<void>>}
     */
    this.sessionChain = new Map<any, any>();
  }

  /** Subscribe to both feeds. Returns a disposer. */
  register() {
    this.disposers.push(
      this.ctx.on('agent/assistant-stream', (payload) => this.dispatchAssistantStream(payload)),
      this.ctx.on('session/event', (session, event) => this.enqueueSessionEvent(session, event)),
    );
    const hub = this.ctx?.engineHub;
    if (hub?.authCompletedListeners instanceof Set) {
      const onAuth = (payload) => this.onEngineAuthCompleted(payload);
      hub.authCompletedListeners.add(onAuth);
      this.disposers.push(() => hub.authCompletedListeners.delete(onAuth));
    }
    return () => this.dispose();
  }

  /**
   * Automatically resume a user turn in any chat (P2P or group) once the browser OAuth / device login
   * for `cursor` or `kiro` finishes successfully.
   */
  onEngineAuthCompleted(payload: any) {
    const sessionId = payload?.sessionId;
    const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
    const images = Array.isArray(payload?.images) ? payload.images : [];
    if (!sessionId || (!prompt && images.length === 0)) return;
    const conversationKey = this.conversationFor(sessionId);
    if (!conversationKey) return;
    const currentBound = this.router?.boundSession?.(conversationKey);
    if (currentBound && currentBound !== sessionId) return;
    if (this.replies?.isActive?.(conversationKey)) return;
    const controller = this.router?.controller;
    if (typeof controller?.prompt !== 'function') return;

    void (async () => {
      let opened = false;
      try {
        if (typeof this.replies?.rollover === 'function') {
          this.replies.rollover({ conversationKey, sessionId, prompt });
          opened = true;
        }
        await controller.prompt({
          requestId: `feishu-auth-resume:${sessionId}:${Date.now()}`,
          sessionId,
          mode: 'queue',
          text: prompt,
          images,
          content: [...(prompt ? [{ type: 'text', text: prompt }] : []), ...images],
        });
      } catch (error) {
        this.log?.warn?.('post-login auto-resume failed', {
          sessionId,
          error: String(error?.message ?? error),
        });
        if (opened) {
          this.replies?.finalize?.(conversationKey, {
            reason: 'error',
            errorText: formatEngineError(error, { engine: payload?.engine ?? engineOfSession(sessionId) }),
          });
        }
      }
    })();
  }

  /**
   * Dispatch one streaming frame, serializing behind `this.sessionChain` only when a durable
   * session event (such as `turn/start` or `workspace/changes` -> `turn/end`) is currently in
   * flight for the same session.
   *
   * @param {{ agent?: {id: string}, frame?: object }} payload
   */
  dispatchAssistantStream(payload) {
    const key = payload?.agent?.id ?? '';
    const pending = key ? this.sessionChain.get(key) : undefined;
    if (!pending) {
      this.onAssistantStream(payload);
      return;
    }
    const next = pending
      .then(() => {
        this.onAssistantStream(payload);
      })
      .catch((error) => {
        this.log.warn('an assistant stream frame could not be handled', {
          sessionId: key,
          error: String(error?.message ?? error),
        });
      });
    this.sessionChain.set(key, next);
    void next.then(() => {
      if (this.sessionChain.get(key) === next) this.sessionChain.delete(key);
    });
  }

  /**
   * Queue one session event behind every earlier event of the same session.
   *
   * Sessions are chained separately: they are independent logs, and one session's change-summary read
   * must not hold up another session's turn.
   *
   * @param {{id?: string}} session
   * @param {{type: string, data?: object}} event
   * @returns {Promise<void>} Resolves when this event — and everything before it — has been handled.
   */
  enqueueSessionEvent(session, event) {
    const key = session?.id ?? '';
    const previous = this.sessionChain.get(key) ?? Promise.resolve();
    const next = previous
      .then(() => this.onSessionEvent(session, event))
      .catch((error) => {
        // **The listener's promise used to be dropped unhandled**, so a throw here became an
        // unhandled rejection rather than a line anyone would read.
        this.log.warn('a session event could not be handled', {
          sessionId: session?.id,
          type: event?.type,
          error: String(error?.message ?? error),
        });
      });
    this.sessionChain.set(key, next);
    void next.then(() => {
      // Only if nothing newer was queued behind it; otherwise this would drop the chain's tail and the
      // next event would start a second, concurrent chain.
      if (this.sessionChain.get(key) === next) this.sessionChain.delete(key);
    });
    return next;
  }

  /**
   * Record which model is answering this turn, with its vendor icon.
   *
   * Detached on purpose: the card must not wait on a vendor upload, and by the second turn the key is
   * already cached. A failure leaves the tail with no icon rather than no line.
   */
  noteModel(conversationKey, sessionId) {
    // **Handed over rather than awaited.** The lookup ends in an image upload, and a short turn can
    // finish first — which is why the tail's model and icon appeared only sometimes. `trackModel` keeps
    // the promise so the terminal card can wait for it (bounded) and remembers the answer for every
    // card after this one; see its note.
    const task = (async () => {
      const selection = await this.models?.(sessionId);
      if (!selection?.model) return undefined;
      const vendor = vendorOf(selection.model, selection.provider);
      const vendorIconKey = await this.icons?.keyFor(vendor);
      return {
        model: selection.model,
        provider: selection.provider,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        vendorIconKey,
      };
    })();
    const track = this.replies.trackModel;
    // A replies object without `trackModel` — a minimal wiring, or a test double — still gets the
    // lookup; it just does not get the waiting, which is the only thing `trackModel` adds.
    if (typeof track !== 'function') return task.catch(() => undefined);
    return track.call(this.replies, conversationKey, task);
  }

  /**
   * The change summary a `workspace/changes` event announced.
   *
   * Read back by `(sessionId, seq)` rather than taken from the event payload, which is how the Host
   * serves it — the event carries the announcement, not the data. A Host without the service, or one
   * that never recorded this turn, yields nothing and the card simply has no 改动 section.
   */
  async changesSummary(session, event) {
    const service = this.ctx.get('workspaceChanges');
    // **Three ways to get nothing, and each says so.** They used to be one silent `undefined`, which is
    // indistinguishable from "this turn changed nothing" — and that is the report a missing 改动 section
    // produces. One line per turn, recording which of the three it was.
    if (!service || !session?.id) {
      this.noteChangesSkipped(session, event, 'no workspaceChanges service');
      return undefined;
    }
    const seq = Number(event?.seq);
    if (!Number.isFinite(seq)) {
      this.noteChangesSkipped(session, event, 'the event carries no seq');
      return undefined;
    }
    const read = () => {
      try {
        return service.summary(session.id, seq) ?? undefined;
      } catch (error) {
        this.log.debug('could not read the workspace change summary', {
          error: String(error?.message ?? error),
        });
        return undefined;
      }
    };
    const first = read();
    if (first) return first;
    // **The summary is registered *with* the event, not necessarily before a listener sees it.** The
    // Host's recorder appends `workspace/changes` and keeps the summary under the same sequence; a read
    // that races that store finds nothing. That is exactly what the trail recorded — `no record for seq`
    // on every turn, while the Web UI showed the same turn's changed files — and it is why the fold had
    // no 改动 even though the work had changed files. One short retry closes a race, not a bug.
    await new Promise<any>((resolve) => setTimeout(resolve, CHANGES_RETRY_MS));
    const second = read();
    if (second) return second;
    this.noteChangesSkipped(session, event, `no record for seq ${seq}`);
    return undefined;
  }

  /**
   * Re-read a session's inbox into its reply card.
   *
   * Called at the two moments the queue can have changed from this side: a message was spliced into it,
   * and a turn began (which is when the Host takes one out). Everything else — a delete, a steer — goes
   * through a click, and the click re-reads on its way out.
   *
   * **A read that fails changes nothing.** `queuedMessages` answers `undefined` rather than `[]` for
   * that, and `setQueue` ignores it: clearing the block on a hiccup would take the buttons away from a
   * reader who is at that moment trying to press one.
   */
  async refreshQueue(session, conversationKey = this.conversationFor(session?.id)) {
    if (!conversationKey || typeof this.router?.queuedMessages !== 'function') return;
    const rows = await this.router.queuedMessages(session?.id);
    if (!Array.isArray(rows)) {
      this.replies.setQueue?.(conversationKey, rows);
      return;
    }
    // Filter out the waking user message that started THIS active card's own turn (`turn/start`
    // fires BEFORE `ReactLoopInbox.claim('next-turn')` in `preStep`), so a single normal message
    // never flashes 「排队 1 条」 before step 1 begins.
    const state = this.replies.active?.get?.(conversationKey);
    const activeRequestId = state?.wakingRequestId;
    const activePrompt = typeof state?.prompt === 'string' ? state.prompt.trim() : '';
    const filtered = rows.filter((row: any, index: number) => {
      const rpcId = row?.source?.rpcId ?? row?.requestId;
      if (activeRequestId && (rpcId === activeRequestId || row?.id === activeRequestId)) {
        return false;
      }
      if (
        index === 0 &&
        rows.length === 1 &&
        (state?.queuedTurns ?? 0) === 0 &&
        activePrompt
      ) {
        const rowText = (Array.isArray(row?.content) ? row.content : [])
          .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
          .map((b: any) => b.text)
          .join('\n')
          .trim();
        if (rowText && rowText === activePrompt) return false;
      }
      return true;
    });
    this.replies.setQueue?.(conversationKey, filtered);
  }

  /**
   * Re-read the session's goal from the Host.
   *
   * **Only ever sets, never clears.** A goal really can be cleared, and that arrives as a tombstone on
   * the durable feed — where this channel can act on it at the moment it happens. A failed or
   * unavailable read looks identical from here, and treating one as a clear would take the row away
   * from a session that still has a goal.
   */
  async refreshGoal(session, conversationKey = this.conversationFor(session?.id)) {
    if (!conversationKey || typeof this.router?.goalView !== 'function') return;
    const view = await this.router.goalView(session?.id);
    if (view) this.replies.setGoal?.(conversationKey, view);
  }

  /**
   * Apply a durable `goal/change` to the card.
   *
   * **The snapshot is enough for everything the strip prints except one field.** The event carries the
   * complete post-mutation goal — objective, phase, round cap, round count, blocker reason — and the
   * Host appends it on every mutation, so the strip appears and changes at the speed of the log rather
   * than of an HTTP read. `activation` is the exception: it is process-local and never persisted, so it
   * is the one thing the read in `refreshGoal` is for.
   *
   * A `clear` operation carries a tombstone instead of a snapshot, and that is the one case where the
   * strip really does come off the card.
   */
  applyGoalChange(session, conversationKey, data) {
    this.onGoalChange?.(session, data);
    const snapshot = data?.goal;
    if (!snapshot || typeof snapshot !== 'object') {
      this.replies.setGoal?.(conversationKey, undefined);
      return;
    }
    this.replies.setGoal?.(conversationKey, {
      id: snapshot.id,
      revision: snapshot.revision,
      objective: snapshot.objective,
      phase: snapshot.phase,
      maxGoalRounds: snapshot.maxGoalRounds,
      ...(snapshot.blockedReason ? { blockedReason: snapshot.blockedReason } : {}),
      ...(Number.isFinite(data?.roundsStarted) ? { roundsStarted: data.roundsStarted } : {}),
    });
    void this.refreshGoal(session, conversationKey);
  }

  /** Record — once per turn — that a change summary was announced and could not be read, and why. */
  noteChangesSkipped(session, event, why) {
    const seq = Number(event?.seq);
    if (this.changesSkippedAt === seq && this.changesSkippedFor === session?.id) return;
    this.changesSkippedAt = seq;
    this.changesSkippedFor = session?.id;
    this.trail?.recordAlways?.('changes.skipped', { sessionId: session?.id ?? null, seq: Number.isFinite(seq) ? seq : null, why });
  }

  /** The conversation a session belongs to, or undefined when this channel does not own it. */
  conversationFor(sessionId) {
    return this.router.conversationFor(sessionId);
  }

  /** Remember which tool a call id refers to. */
  /**
   * Remember what a tool call is actually going to do.
   *
   * `approval/request` carries a `toolName` and a `callId` and deliberately no arguments, so a card
   * built from the event alone can only say 「即将执行 bash」. The arguments arrive on the `tool/call`
   * session event, which this bridge already reads, so they are kept here and looked up by `callId`
   * when an approval for that call comes in.
   *
   * **Bounded in both directions.** Per session, because a long session accumulates calls forever and
   * an approval always names a call recent enough to still be here; and in the number of sessions,
   * because the per-session map is dropped by `turn/end` — which a *retired* session never sends any
   * more (its frames stop resolving to a conversation once the router forgets it). Without the second
   * bound every `/new` left one session's worth of remembered arguments behind for the life of the
   * process, and tool arguments can be large: a `write` call carries the file it wrote.
   */
  rememberToolCall(sessionId, callId, entry) {
    if (!sessionId || !callId) return;
    let map = this.toolArgs.get(sessionId);
    if (!map) {
      map = new Map<any, any>();
    } else {
      // Re-inserted, so the map's own order is *least recently active first* and the eviction below
      // drops a session nobody is calling tools in rather than whichever one happens to be oldest.
      this.toolArgs.delete(sessionId);
    }
    this.toolArgs.set(sessionId, map);
    const prev = map.get(callId);
    const mergedName =
      entry?.name && entry.name !== 'tool' ? entry.name : (prev?.name ?? entry?.name);
    const mergedArgs =
      prev?.args && Object.keys(prev.args).length > 0
        ? { ...prev.args, ...(entry?.args ?? {}) }
        : (entry?.args ?? prev?.args);
    map.set(callId, { name: mergedName, args: mergedArgs });
    // Bounded: a long session accumulates calls forever otherwise.
    if (map.size > TOOL_CALLS_PER_SESSION) map.delete(map.keys().next().value);
    while (this.toolArgs.size > TOOL_CALL_SESSIONS) {
      this.toolArgs.delete(this.toolArgs.keys().next().value);
    }
  }

  /** The recorded call for an approval, or undefined when it was never seen. */
  toolCall(sessionId, callId) {
    if (!sessionId || !callId) return undefined;
    return this.toolArgs.get(sessionId)?.get(callId);
  }

  nameTool(conversationKey, callId, name) {
    if (!callId || !name) return name;
    let map = this.toolNames.get(conversationKey);
    if (!map) {
      map = new Map<any, any>();
      this.toolNames.set(conversationKey, map);
    }
    map.set(callId, name);
    // A long turn can accumulate thousands of calls; the cap keeps the map bounded without ever
    // dropping a name a still-running call could ask for.
    if (map.size > 512) map.delete(map.keys().next().value);
    return name;
  }

  /** @param {{ agent?: {id: string}, frame?: object }} payload */
  onAssistantStream(payload) {
    const sessionId = payload?.agent?.id;
    const frame = payload?.frame;
    if (!sessionId || !frame) return;
    const conversationKey = this.conversationFor(sessionId);
    if (!conversationKey) return;

    switch (frame.type) {
      case 'start': {
        // A retried attempt restarts the text from scratch, so the buffer must not keep the
        // abandoned attempt's tokens or the card would show the answer twice.
        const previous = this.attempts.get(conversationKey);
        if (previous !== frame.attemptId) {
          // **One attempt is one model step, and a step is a paragraph.** The answer body is a plain
          // concatenation of every `assistant/message` in the turn (`state.answer += delta`), and no
          // message ends with a newline — so without a separator here, one step's last line is welded
          // to the next step's first (`…定位差异：诊断清楚了。…`) and the card reads as one wall of
          // text. `turn:step` identifies the step; a retry re-runs the **same** one under a new attempt
          // id and must not add a break, or a retried step would open with a blank gap.
          const scope = `${frame.turn ?? ''}:${frame.step ?? ''}`;
          const sameStep = this.steps.get(conversationKey) === scope;
          this.attempts.set(conversationKey, frame.attemptId);
          this.steps.set(conversationKey, scope);
          const current = this.replies.currentText(conversationKey);
          if (!sameStep && current && current.trim() && !current.endsWith('\n\n')) {
            // `\n\n`, not `\n`: a single break directly after a table row is swallowed by the renderer,
            // which would glue the next paragraph into the table instead of separating it.
            this.replies.appendText(conversationKey, '\n\n', { streaming: true });
          }
          if (sameStep || !this.deltas.has(conversationKey)) {
            this.deltas.set(conversationKey, 0);
          }
        } else if (!this.deltas.has(conversationKey)) {
          this.deltas.set(conversationKey, 0);
        }
        this.trail.record('stream.start', { conversationKey, sessionId, attempt: frame.attemptId });
        this.replies.ensure({ conversationKey, sessionId });
        return;
      }
      case 'chunk': {
        this.applyChunk(conversationKey, sessionId, frame.chunk);
        return;
      }
      case 'end':
      default:
        return;
    }
  }

  /** @param {object} chunk A `StreamChunk` as it appears on the wire. */
  applyChunk(conversationKey, sessionId, chunk) {
    if (!chunk || typeof chunk !== 'object') return;
    switch (chunk.type) {
      case 'text-delta': {
        const seen = (this.deltas.get(conversationKey) ?? 0) + 1;
        this.deltas.set(conversationKey, seen);
        if (seen === 1) this.trail.record('stream.first-delta', { conversationKey, sessionId });
        this.replies.appendText(conversationKey, chunk.text ?? '', { streaming: true });
        return;
      }
      case 'reasoning-delta':
        // Reasoning *is* shown now — as the status line's one-line excerpt, which is the Web UI's own
        // treatment. The paragraph in progress is the only thing that says a turn in the model's hands
        // is still moving, and the three fixed sentences that used to stand in for it read as a freeze.
        this.deltas.set(conversationKey, (this.deltas.get(conversationKey) ?? 0) + 1);
        this.replies.appendReasoning(conversationKey, chunk.text ?? '');
        return;
      case 'tool-call-delta':
        this.deltas.set(conversationKey, (this.deltas.get(conversationKey) ?? 0) + 1);
        if (chunk.id && chunk.name) {
          this.nameTool(conversationKey, chunk.id, chunk.name);
        }
        return;
      case 'block-end':
        this.deltas.set(conversationKey, (this.deltas.get(conversationKey) ?? 0) + 1);
        // **The model has decided what to call, and nothing has run yet.** That is the Web UI's
        // `preparing` tense, and this stream block is the only place it exists: the durable feed's
        // `tool/call` (below) is the one that means "it is running now".
        if (chunk.block?.type === 'tool-call' && chunk.block.name) {
          this.nameTool(conversationKey, chunk.block.id, chunk.block.name);
          if (isQuestionTool(chunk.block.name)) {
            this.replies.preserveAnswerBeforeQuestion?.(conversationKey);
          } else if (!preservesPreToolProse(chunk.block.name)) {
            if (chunk.block.id) {
              let set = this.demotedCalls?.get(conversationKey);
              if (!set) {
                this.demotedCalls ??= new Map<any, any>();
                set = new Set<any>();
                this.demotedCalls.set(conversationKey, set);
              }
              set.add(chunk.block.id);
            }
            this.replies.demoteAnswerToThought?.(conversationKey);
          }
          this.replies.noteActivity(conversationKey, {
            kind: activityOf(chunk.block.name),
            preparing: true,
            name: chunk.block.name,
          });
        }
        return;
      default:
        return;
    }
  }

  /** @param {object} session @param {{type: string, data: object}} event */
  /**
   * One Session event. **`async` because one case waits** on the Host's change summary (see
   * `changesSummary`); the listener ignores the returned promise, so nothing downstream changes.
   */
  async onSessionEvent(session, event) {
    const sessionId = session?.id;
    if (!sessionId || !event) return;
    // Before the ownership lookup: title events update any live card by session id, including an
    // adopted card whose reverse routing cache has not yet been rebuilt.
    if (event.type === 'session/title') {
      this.onTitle?.(sessionId);
      this.replies.noteSessionTitle?.(sessionId, event.data?.title);
      return;
    }
    // Turn-start side effects run before ownership lookup because avatar and tag sync can target a
    // managed session even when the reverse routing cache has not been rebuilt yet.
    if (event.type === 'turn/start') {
      await this.onTurnStart?.(session);
      this.router?.forgetForeign?.(sessionId);
    }
    const conversationKey = this.conversationFor(sessionId);
    if (!conversationKey) return;

    switch (event.type) {
      case 'turn/start': {
        // If an earlier turn's card is still in `active` with `turnStarted === true` and `turnsAhead === 0`
        // (e.g. its `turn/end` never arrived), close it first so the new turn opens its own card from zero.
        // **A background follow-up continues the card that was waiting for it.** The main turn said its
        // piece, its tasks ran on, and Claude woke up to finish the job: that is still the reader's one
        // request, so it lands in the same card under a 「后台续跑」 divider, not in a card of its own.
        if (event.data?.bgCycle && this.replies.continueWithBackground?.(conversationKey)) {
          this.replies.markTurnStarted?.(conversationKey);
          this.replies.anchorBackgroundFollow?.(conversationKey);
          void this.noteModel(conversationKey, sessionId).catch(() => {});
          return;
        }
        const existing = this.replies.active?.get?.(conversationKey);
        if (existing && !existing.finished && existing.turnStarted && (existing.turnsAhead ?? 0) === 0) {
          if (existing.bgWait) this.replies.releaseBackgroundHold?.(existing);
          this.replies.finalize(conversationKey, { reason: 'completed' });
        }
        // Also covers a queued message: its card opens when its turn actually begins.
        this.replies.ensure({ conversationKey, sessionId, cwd: session?.cwd });
        // A background task's follow-up cycle has no user message. The card opened with the last
        // trigger's text (ensure reads the conversation's trigger); replace it so the reader knows
        // why a reply appeared on its own, instead of seeing their old question repeated.
        if (event.data?.bgCycle) {
          const cycleState = this.replies.active?.get?.(conversationKey);
          if (cycleState) cycleState.prompt = '后台任务完成 · 模型自动跟进';
        }
        // The card's own turn has begun, so the end of the turn it was rolled over from is no longer
        // something it has to survive — see `rollover`. Marked BEFORE `refreshQueue` so `hasTurnStarted`
        // knows this turn is already running when deciding whether an inbox row is still waiting.
        this.replies.markTurnStarted?.(conversationKey);
        // The turn that just began may have taken a queued message with it, so the block is re-read
        // rather than carried over from the previous card.
        void this.refreshQueue(session, conversationKey);
        // The goal is re-read for the same reason, and for one of its own: `activation` is disarmed by
        // every session-start edge, so this is where 「进行中的目标」 becomes 「未运行的目标」.
        void this.refreshGoal(session, conversationKey);
        // Started here, at the earliest moment the answering model can be known — and followed by the
        // reply manager, which is what waits for it when the turn turns out to be shorter than the
        // lookup. Caught: this is a bare call from an event handler, and an unhandled rejection from
        // one ends the Host process.
        void this.noteModel(conversationKey, sessionId).catch((error) => {
          this.log.debug('could not resolve the answering model', {
            error: String(error?.message ?? error),
          });
        });
        return;
      }
      case 'turn/end': {
        const kind = event.data?.reason?.kind;
        // A failed turn's own message, so the card can say what went wrong instead of the generic
        // 「本次回复未能完成」. `TurnEndReason.error` carries an `LlmFailure`.
        const failure = event.data?.reason?.error;
        const errorText =
          kind === 'error'
            ? failure?.message ?? failure?.code ?? (typeof failure === 'string' ? failure : undefined)
            : kind === 'blocked'
              ? '当前会话已在宿主端归档或被拒绝执行，已为您自动解绑该归档会话；请再次发送消息自动开启新会话，或使用 /workspace 切换其他会话'
              : undefined;
        if (kind === 'blocked' && sessionId) {
          this.router?.state?.archive?.(sessionId);
          void this.router?.state?.unbindSession?.(sessionId)?.catch?.(() => {});
        }
        const deltas = this.deltas.get(conversationKey) ?? 0;
        // Zero deltas on a turn that produced an answer means the token feed never reached this
        // channel — the fault is upstream of the card, not in it.
        this.trail.record('turn.end', {
          conversationKey,
          sessionId,
          reason: kind,
          deltas,
          event: event.type,
        });
        if (deltas === 0 && kind === 'completed') {
          this.log.warn('a completed turn produced no streaming frames; the answer came from the durable feed', {
            conversationKey,
            sessionId,
          });
        }
        this.deltas.delete(conversationKey);
        this.attempts.delete(conversationKey);
        this.steps.delete(conversationKey);
        this.toolNames.delete(conversationKey);
        this.demotedCalls?.delete(conversationKey);
        this.toolArgs.delete(sessionId);
        // A turn boundary is when a session's ownership can reasonably have changed — a `/new`, a
        // `/resume`, a binding written while frames were already arriving. Dropping the negative entry
        // costs one binding-table scan on the next frame and removes any chance of a permanent wrong
        // answer, which is what this cache silently produced.
        this.router?.forgetForeign?.(sessionId);
        // The main turn ended after its follow-up had already taken the card over: nothing to close.
        if (!event.data?.bgCycle && this.replies.consumeMainTurnEnd?.(conversationKey)) return;
        // Background tasks still running: the work is not over, so the card waits for them.
        const bgRunning = Number(event.data?.bgRunning) || 0;
        if (kind === 'completed' && bgRunning > 0 && this.replies.holdForBackground?.(conversationKey, { running: bgRunning })) {
          return;
        }
        this.replies.finalize(conversationKey, {
          reason: kind,
          errorText,
          turnEnd: true,
          preserveQueue: Boolean(event.data?.reason?.preserveQueue),
        });
        return;
      }
      case 'agent/inbox/spliced': {
        // **Only a `next-step` splice is an interjection.** A splice is how *every* user message enters
        // the agent's inbox, not evidence that one arrived mid-turn: the first message of a session is
        // spliced with `target:'next-turn', start:0` before any turn exists, a message that simply
        // starts the next turn is spliced the same way right before `turn/start`, and the harness then
        // removes and re-inserts the same text. Treating all of it as "the reader interrupted" put
        // 「⚡ 你补充了「…」，排队在下一轮」 under a message that was never queued behind anything — and
        // it only stayed invisible at session start because no card existed to carry the notice yet.
        // `next-step` is the one that was genuinely taken into a running turn.
        const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : [];
        if (event.data?.consumedInFlight) {
          for (const entry of inserted) {
            if (entry?.id) this.replies.dropQueuedTurn?.(conversationKey, entry.id);
          }
        }
        const text = inserted
          .flatMap((entry) => (Array.isArray(entry?.content) ? entry.content : []))
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (text && event.data?.target === 'next-step') {
          this.replies.noteSteering(conversationKey, { text, queued: false });
        }
        // In DSH's ReactLoopInbox, EVERY user message (even on an idle session) first emits
        // `agent/inbox/spliced` (`target: 'next-turn', inserted: [msg]`), then emits `turn/start`,
        // and only claims (`removedCount: 1`) inside `preStep`! Reading `next-turn` before `turn/start`
        // has even fired (or right at `turn/start` before `preStep` claims that waking message)
        // spuriously displays the user's sole message as 「排队 1 条」 when nothing was ever queued!
        const liveState = this.replies.active?.get?.(conversationKey);
        const turnAlreadyRunning = liveState ? Boolean(liveState.turnStarted) : Boolean(this.replies.isLive?.(conversationKey));
        if (event.data?.target === 'next-turn' && inserted.length > 0 && !turnAlreadyRunning) {
          return;
        }
        void this.refreshQueue(session, conversationKey);
        return;
      }
      case 'step/start': {
        const liveState = this.replies.active?.get?.(conversationKey);
        if (liveState?.queue?.length > 0) {
          void this.refreshQueue(session, conversationKey);
        }
        return;
      }
      case 'model/apply-failed': {
        // The turn still runs on whatever model the process already had. The card has to say so;
        // the gateway log is not where the reader is looking.
        const message = typeof event.data?.message === 'string' ? event.data.message.trim() : '';
        if (message) {
          const formatted = formatModelApplyWarning(message, {
            engine: engineOfSession(sessionId),
            model: typeof event.data?.model === 'string' ? event.data.model : undefined,
          });
          this.replies.noteModelApply?.(conversationKey, formatted);
        }
        return;
      }
      case 'assistant/attempt': {
        // A model attempt that failed and is being retried. This is the explanation for a pause that
        // otherwise looks exactly like a hang.
        const failure = (event.data?.stream ?? [])
          .map((frame) => frame?.chunk)
          .find((chunk) => chunk?.type === 'finish' && chunk.reason?.kind === 'error')?.reason?.failure;
        if (failure) this.replies.noteRetry(conversationKey, failure.message ?? failure.code);
        return;
      }
      case 'compaction/prune': {
        // Context folded away mid-turn. Without a line for it, the model quietly becomes less aware of
        // earlier work and the reader has no way to know why.
        const tokens = Number(event.data?.shadowedTokenCount);
        if (tokens > 0) this.replies.noteCompaction(conversationKey, tokens);
        return;
      }
      case 'goal/change': {
        // At the speed of the log, not of a read: the Host appends this on every goal mutation.
        this.applyGoalChange(session, conversationKey, event.data);
        return;
      }
      case 'workspace/changes': {
        // The Host records what the turn changed on disk and announces it as a session event; the
        // summary itself is served by `workspaceChanges`. This is the one piece of the reply that is
        // about *code* rather than conversation, and nothing in a chat-shaped card has a place for it.
        const summary = await this.changesSummary(session, event);
        if (summary) this.replies.setChanges(conversationKey, summary);
        else this.replies.setChanges?.(conversationKey, undefined);
        return;
      }
      case 'plan/created': {
        this.replies.setPlanArtifact?.(conversationKey, event.data);
        return;
      }
      case 'todo/write': {
        if (Array.isArray(event.data?.todos)) {
          this.replies.setTodos(conversationKey, event.data.todos);
        }
        return;
      }
      case 'bg_tasks/update': {
        if (Array.isArray(event.data?.tasks)) {
          this.replies.setBgTasks(conversationKey, event.data.tasks, sessionId);
        }
        return;
      }
      case 'deliverables/presented': {
        const files = Array.isArray(event.data?.files) ? event.data.files : [];
        if (files.length === 0) return;
        const sessionCalls = this.toolArgs.get(sessionId);
        let existingCallId =
          event.data?.callId && sessionCalls?.has(String(event.data.callId))
            ? String(event.data.callId)
            : undefined;
        if (!existingCallId && sessionCalls) {
          for (const [cid, entry] of [...sessionCalls.entries()].reverse()) {
            if (entry?.name === 'present') {
              existingCallId = cid;
              break;
            }
          }
        }
        if (existingCallId) {
          const prevArgs = sessionCalls?.get(existingCallId)?.args ?? {};
          const prevFiles = Array.isArray(prevArgs.files) ? prevArgs.files : [];
          const prevPaths = new Set(
            prevFiles.map((f: any) => (typeof f === 'string' ? f : String(f?.path ?? '')).trim()).filter(Boolean),
          );
          const missing = files.filter((f: any) => {
            const p = (typeof f === 'string' ? f : String(f?.path ?? '')).trim();
            return p && !prevPaths.has(p);
          });
          if (missing.length > 0) {
            const mergedArgs = { ...prevArgs, files: [...prevFiles, ...missing] };
            this.rememberToolCall(sessionId, existingCallId, { name: 'present', args: mergedArgs });
            this.replies.toolStarted(conversationKey, { name: 'present', args: mergedArgs, callId: existingCallId });
          }
          return;
        }
        const callId = String(event.data?.callId || `present_${event.seq ?? Date.now()}`);
        const args = { files };
        this.nameTool(conversationKey, callId, 'present');
        this.rememberToolCall(sessionId, callId, { name: 'present', args });
        this.replies.toolStarted(conversationKey, { name: 'present', args, callId });
        this.replies.toolFinished(conversationKey, {
          name: 'present',
          callId,
          args,
          error: false,
          summary: files
            .map((f: any) => String(typeof f === 'string' ? f : f?.path ?? '').split('/').pop())
            .filter(Boolean)
            .join('、'),
        });
        return;
      }
      case 'tool/call': {
        const { callId, name, arguments: rawArgs } = event.data ?? {};
        if (!name) return;
        const alreadyKnown = Boolean(callId && this.toolCall(sessionId, callId));
        this.nameTool(conversationKey, callId, name);
        const args = this.parseArgs(rawArgs);
        this.rememberToolCall(sessionId, callId, { name, args });
        const remembered = this.toolCall(sessionId, callId);
        const effectiveName = remembered?.name ?? name;
        const effectiveArgs = remembered?.args ?? args;
        const alreadyDemoted = Boolean(callId && this.demotedCalls?.get(conversationKey)?.has(callId));
        if (isQuestionTool(effectiveName)) {
          this.replies.preserveAnswerBeforeQuestion?.(conversationKey);
        } else if (
          !alreadyDemoted &&
          !alreadyKnown &&
          !preservesPreToolProse(effectiveName)
        ) {
          if (callId) {
            this.demotedCalls ??= new Map<any, any>();
            let set = this.demotedCalls.get(conversationKey);
            if (!set) {
              set = new Set<any>();
              this.demotedCalls.set(conversationKey, set);
            }
            set.add(callId);
          }
          this.replies.demoteAnswerToThought?.(conversationKey);
        }
        this.replies.toolStarted(conversationKey, { name: effectiveName, args: effectiveArgs, callId });
        // **Now it is running**, which is the other tense: the stream's `block-end` already said
        // 「准备…」, and this says 「正在… · <what it is doing>」. The detail comes from the call's own
        // arguments, so the line changes as the work moves instead of sitting on one label.
        this.replies.noteActivity(conversationKey, {
          kind: activityOf(effectiveName),
          name: effectiveName,
          args: effectiveArgs,
        });
        // The model's own plan is written through a tool, so the panel's plan section is fed from
        // the call rather than from a projection that does not exist in this Host.
        if (effectiveName === 'todo_write' && Array.isArray(effectiveArgs?.todos)) {
          this.replies.setTodos(conversationKey, effectiveArgs.todos);
        }
        if (effectiveName === 'skill' || effectiveName === 'skills') {
          const skillName =
            effectiveArgs?.name ?? effectiveArgs?.skill ?? effectiveArgs?.id ?? '';
          if (skillName) this.replies.noteSkill?.(conversationKey, String(skillName));
        }
        return;
      }
      case 'tool/progress': {
        const callId = event.data?.callId;
        const remembered = callId ? this.toolCall(sessionId, callId) : undefined;
        const name =
          this.toolNames.get(conversationKey)?.get(callId) ??
          remembered?.name ??
          event.data?.name ??
          '工具';
        this.replies.toolProgress?.(conversationKey, {
          callId,
          name,
          delta: event.data?.delta,
          snapshot: event.data?.snapshot,
          elapsedSeconds: event.data?.elapsedSeconds,
        });
        return;
      }
      case 'tool/result': {
        const callId = event.data?.message?.toolCallId ?? event.data?.callId;
        const remembered = callId ? this.toolCall(sessionId, callId) : undefined;
        const name =
          this.toolNames.get(conversationKey)?.get(callId) ??
          remembered?.name ??
          event.data?.name ??
          '工具';
        this.replies.toolFinished(conversationKey, {
          name,
          callId,
          args: remembered?.args,
          error: Boolean(event.data?.error),
          // The timeline row's result summary: the first text block of the tool's own message,
          // collapsed and short. Full raw text travels alongside for native CoT expandable results.
          summary: summarizeResult(event.data?.message, name),
          rawResult: extractText(event.data?.message),
        });
        return;
      }
      case 'assistant/message': {
        const text = extractText(event.data?.message);
        if (event.data?.replace) {
          if (text) this.replies.replaceText?.(conversationKey, text);
          return;
        }
        // Safety net: only used when nothing was streamed (a resumed turn, or a listener that
        // attached after the tokens had already flown).
        if (this.replies.currentText(conversationKey)) return;
        if (text) this.replies.setText(conversationKey, text);
        return;
      }
      default:
        return;
    }
  }

  /** Tool arguments arrive as a JSON string on the event; the card wants an object. */
  parseArgs(raw) {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return { input: raw };
    }
  }

  dispose() {
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // Best effort.
      }
    }
    this.attempts.clear();
    this.steps.clear();
    this.toolNames.clear();
    this.deltas.clear();
    // Every other per-conversation map is dropped here; this one was not, so a recorded tool call —
    // including a command line and the arguments it would run with — outlived the plugin that owned
    // it, and an approval arriving after a reload would be described by the previous instance.
    this.toolArgs.clear();
    // A reload replaces the handler, so nothing may still be queued behind the old one.
    this.sessionChain.clear();
  }
}

/**
 * A one-line result summary for a timeline row.
 *
 * The first text block only: a tool result is often a multi-line dump, and the row has space for a
 * phrase. Collapsed, and handed over raw — the renderer escapes it.
 */
function summarizeResult(message, toolName) {
  const blocks = message?.content;
  if (!Array.isArray(blocks)) return undefined;
  const text = blocks.find((block) => block?.type === 'text' && typeof block.text === 'string')?.text;
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  // **A JSON body is not a summary.** Tools whose result is structured data — `ask_user_question`
  // returns `{"answers":[...]}`, and many others return their own envelope — were rendered as their
  // raw serialization, which is a wall of braces that says nothing a reader can use. The answer is
  // reported by the tool call's own row, so the honest summary is none.
  if (/^[{[]/.test(collapsed)) return structuredSummary(collapsed, toolName);
  if (text.includes('\n')) {
    const lineCount = text.split('\n').filter((line) => line.trim()).length;
    if (lineCount > 0) {
      if (toolName === 'read') return `读取 ${lineCount} 行`;
      if (toolName === 'grep') return `匹配 ${lineCount} 行`;
      if (toolName === 'glob' || toolName === 'list_dir') return `共 ${lineCount} 项`;
    }
  }
  // The same column budget as the detail line: 60 characters of Chinese is three lines on a phone.
  return clampColumns(collapsed, 40);
}

/** A short human summary of a structured tool result, or nothing. */
function structuredSummary(text, toolName) {
  try {
    const parsed = JSON.parse(text);
    if (toolName === 'ask_user_question') {
      const answers = Array.isArray(parsed?.answers) ? parsed.answers : [];
      const answered = answers.filter((answer) => Array.isArray(answer?.selected) && answer.selected.length);
      if (answers.length === 0) return undefined;
      if (answered.length === 0) return '未作答';
      return `已作答 ${answered.length} 题`;
    }
  } catch {
    // Not JSON after all — a line that merely starts with a brace reads as prose.
    return clampColumns(text, 40);
  }
  return undefined;
}

/** Trim to a column budget, counting CJK as two columns. */
function clampColumns(text, limit) {
  const width = (value) => {
    let columns = 0;
    for (const char of value) columns += char.codePointAt(0) > 0x2e80 ? 2 : 1;
    return columns;
  };
  if (width(text) <= limit) return text;
  let kept = '';
  let used = 0;
  for (const char of text) {
    const columns = char.codePointAt(0) > 0x2e80 ? 2 : 1;
    if (used + columns > limit - 1) break;
    kept += char;
    used += columns;
  }
  return `${kept}…`;
}

/** Concatenate the text blocks of a message, ignoring everything else. */
function extractText(message) {
  const blocks = message?.content;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}
