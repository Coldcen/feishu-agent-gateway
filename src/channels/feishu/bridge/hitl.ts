/**
 * Human-in-the-loop: Harness approval and question requests rendered as Feishu cards.
 *
 * Both seams are Cordis waterfalls, which is what makes this bridge possible without touching
 * the Harness: an `approval/request` listener returns an outcome (`'allowed-once' | 'rejected' |
 * 'cancelled' | 'unavailable'`) and a `user-questions/request` listener returns
 * `{ answers: [{ id, selected, custom? }] }`. A listener that will not answer calls `next()`.
 *
 * Three rules shape the implementation:
 *
 *  - **Answer within 3 seconds.** Feishu fails a card callback it does not get an answer to
 *    (error 200341). Every click therefore resolves the waiting promise synchronously, returns a
 *    toast, and lets the card update happen detached.
 *  - **Never hang the agent.** A prompt that is never clicked must not block the turn forever, so
 *    each wait races the click against `hitlTimeoutMs` and against the request's own abort signal.
 *    What happens next depends on whether this listener **claimed** the request, and the difference
 *    is the whole reason this channel became a black hole:
 *
 *      - **Never claimed** (no Feishu conversation, approvals switched off, the prompt could not be
 *        shown): `next()` — the other answerers own it and this channel has no opinion.
 *      - **Claimed** (the card was shown, so this channel *is* the answerer): the request is
 *        resolved here, fail-closed. `next()` is the desktop/Web answerer, it answers only when a
 *        person clicks in a window nobody may be looking at, and it has **no deadline** — handing a
 *        claimed request to it is not a hand-back, it is a stall. Measured once: a five-minute
 *        approval timeout left the turn waiting 83 minutes, during which every message the reader
 *        sent in Feishu was queued behind it and never answered.
 *  - **Ask on the card that is already on screen.** The reply card carries the prompt
 *    (`ReplyManager.showHitlPrompt` → one `column_set` above the status bar), and settling it
 *    patches that element into a single line; a card of its own is the fallback for when there is
 *    no live card, or when the live one will not take the write. See the README, "Where an
 *    approval or a question appears".
 *
 * Any member of the chat may click: the card is already only visible to that chat, and
 * restricting to the original sender would deadlock whenever that person is away. The operator
 * is logged for every decision.
 *
 * @module src/channels/feishu/bridge/hitl
 */

import { describeToolCall } from '../cards/stream/toolcall.js';
import { readAction } from '../cards/design/actions.js';
// The one way to reach the live channel: it waits out a keepalive-triggered reconnect instead of
// dropping the card into the window where `connection.channel` is undefined.
import { channelFor } from '../client/connection.js';
import {
  ACTION_APPROVE,
  ACTION_APPROVE_SESSION,
  ACTION_QUESTION_SUBMIT,
  ACTION_REJECT,
  approvalCard,
  approvalExpiredCard,
  approvalHintElements,
  approvalPromptElements,
  approvalSettledCard,
  decodeQuestionFormValue,
  hitlInline,
  questionAnsweredCard,
  questionCard,
  questionExpiredCard,
  questionHintElements,
  questionPromptElements,
} from '../cards/index.js';

/** Result returned by {@link HitlBridge.wait} when nobody clicked in time. */
const TIMEOUT = Symbol('hitl.timeout');
/** Result returned when the request itself was cancelled (turn aborted). */
const ABORTED = Symbol('hitl.aborted');

let tokenSeq = 0;
function newToken() {
  tokenSeq = (tokenSeq + 1) % 1_000_000;
  return `t${Date.now().toString(36)}${tokenSeq.toString(36)}`;
}

export class HitlBridge {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {Record<string, any>} options.ctx
   * @param {ReturnType<import('../../../shared/config.js').resolveConfig>} options.config
   * @param {ReturnType<import('../../../shared/log.js').createLogger>} options.log
   * @param {import('../client/connection.js').FeishuConnection} options.connection
   * @param {import('./session/router.js').SessionRouter} options.router
   * @param {import('./reply/index.js').ReplyManager} options.replies
   * @param {import('./artifacts.js').ArtifactSender} [options.artifacts]
   * @param {(sessionId: string, callId: string) => object|undefined} [options.toolCalls] The tool call a
   *   prompt is about, as the outbound bridge recorded it.
   * @param {import('./session/workspace.js').SessionWorkspaces} [options.workspaces]
   * @param {import('../../../shared/diagnostics.js').Trail} [options.trail]
   * @param {object} [options.state]
   */
  constructor({ ctx, config, log, connection, router, replies, artifacts, toolCalls, workspaces, trail, state }: any) {
    this.ctx = ctx;
    this.config = config;
    this.log = log;
    this.connection = connection;
    this.router = router;
    this.replies = replies;
    this.artifacts = artifacts;
    this.state = state;
    /**
     * Records why a request was handed to the next answerer.
     *
     * A delegation is not an error — the handler returns cleanly — so it leaves no trace anywhere, and
     * the only symptom is a question card that appears in the wrong window while the channel waits. The
     * trail is the one place that can say which check declined it.
     */
    this.trail = trail;
    /**
     * `(sessionId, callId) => { name, args } | undefined`, from the outbound bridge.
     *
     * Injected rather than imported: the approval card needs what a tool call is about to do, and the
     * only reader of that is the session-event feed.
     */
    this.toolCalls = toolCalls;
    /** Resolves a session's workspace, so the card can say where the command would run. */
    this.workspaces = workspaces;
    this.pending = new Map<any, any>();
    /**
     * Tools a reader approved 「本会话都通过」 for, as `sessionId\0toolName`.
     *
     * Also persisted in `state.standingApprovals` when `state` is provided so HMR hot-reloads and
     * gateway restarts within the same session do not forget already-granted standing approvals.
     * Flagged calls are never auto-allowed.
     * @type {Set<string>}
     */
    this.sessionAllowed = new Set<any>();
    /**
     * Per-session approval serialization chain so concurrent tool calls in one turn do not
     * overwrite the single `hitl_prompt` slot on the live streaming card.
     * @type {Map<string, Promise<unknown>>}
     */
    this.approvalChains = new Map<any, any>();
    this.disposers = [];
  }

  /** @param {string | undefined} sessionId @param {string | undefined} toolName */
  sessionAllows(sessionId, toolName) {
    if (!sessionId || !toolName) return false;
    return (
      this.sessionAllowed.has(`${sessionId}\0${toolName}`) ||
      this.sessionAllowed.has(`${sessionId}\0*`) ||
      Boolean(this.state?.sessionAllows?.(sessionId, toolName)) ||
      Boolean(this.state?.sessionAllows?.(sessionId, '*'))
    );
  }

  rememberSessionAllow(sessionId, toolName) {
    if (!sessionId || !toolName) return;
    // ponytail: bounded by dropping the oldest; a session that approves >512 distinct tools is not real.
    if (this.sessionAllowed.size >= 512) this.sessionAllowed.delete(this.sessionAllowed.values().next().value);
    this.sessionAllowed.add(`${sessionId}\0${toolName}`);
    void this.state?.rememberSessionAllow?.(sessionId, toolName);
    this.log.info('standing approval remembered', { sessionId, tool: toolName });
  }

  /**
   * Register both waterfall listeners. Each is an owned effect of this plugin.
   *
   * **Subscribed unconditionally, gated per request.** Registering only the enabled ones made the
   * two settings page toggles a lie: a config write applies in place (the plugin is not remounted),
   * so switching 审批 off left the listener attached and the cards kept coming, and switching it on
   * could never attach one. The flags are read live inside the handlers instead, where they are the
   * same shared object the settings write mutates.
   */
  register() {
    // **`prepend`, because both events are waterfalls and the first listener to return a value wins.**
    //
    // The desktop UI registers an answerer of its own, and it registers while the application boots —
    // before this plugin loads. Without `prepend` it answers every request first and this listener is
    // never called at all: the question card appeared in the desktop window while the Feishu side sat
    // watching a status bar that said 「询问用户中…」, which is exactly what a listener that never runs
    // looks like from the outside.
    //
    // Running first is safe because the handlers delegate: they claim a request only when the session is
    // bound to a Feishu conversation, and hand everything else straight to `next()`.
    const first = { prepend: true };
    this.disposers.push(
      this.ctx.on('approval/request', (request, next) => this.handleApproval(request, next), first),
      this.ctx.on('user-questions/request', (request, next) => this.handleQuestion(request, next), first),
    );
    this.log.info('hitl answerers registered', {
      approval: this.config.hitlApproval,
      questions: this.config.hitlQuestions,
      timeoutMs: this.config.hitlTimeoutMs,
    });
    return () => {
      this.dispose();
    };
  }

  /** @param {string} sessionId */
  agentLabel(sessionId) {
    const conversationKey = this.router.conversationFor(sessionId);
    const chatId = conversationKey ? this.replies.chatIdOf(conversationKey) : undefined;
    return chatId ? `飞书 ${chatId.slice(-6)}` : '飞书';
  }

  /**
   * Where a session's cards should be sent, or undefined when this channel does not own it.
   *
   * A session driven from the Web UI has no Feishu binding, so it must fall through to the other
   * answerers instead of waiting for a click that can never come.
   */
  chatForSession(sessionId) {
    if (!sessionId) return undefined;
    const conversationKey = this.router.conversationFor(sessionId);
    if (!conversationKey) return undefined;
    return { conversationKey, chatId: this.replies.chatIdOf(conversationKey) };
  }

  /** Send an interactive card, anchored to the conversation's last trigger when there is one. */
  async sendCard(chatId, card, conversationKey) {
    const channel = await channelFor(this.connection);
    if (!channel) return undefined;
    // Anchored, as this method has always claimed: the approval card is a *reply* to the message
    // that started the turn, so in a busy group it is obvious which request it belongs to — and in a
    // thread it stays in that thread. Without it the card was a free-floating message whose subject
    // had to be reconstructed from its own text.
    const trigger = conversationKey ? this.replies?.triggerFor?.(conversationKey) : undefined;
    try {
      const sent = await channel.send(chatId, { card }, {
        ...(trigger?.messageId ? { replyTo: trigger.messageId } : {}),
        ...(trigger?.threadId ? { replyInThread: true } : {}),
      });
      this.log.debug('hitl card sent', { chatId, messageId: sent?.messageId });
      return sent;
    } catch (error) {
      this.log.warn('failed to send hitl card', { chatId, error: String(error?.message ?? error) });
      return undefined;
    }
  }

  /**
   * Tell the reply card that this turn waited on a person.
   *
   * The process panel lists these rounds, which is how a long turn reads as "it asked me something
   * and I answered" rather than as a gap in the timeline.
   */
  noteRound(conversationKey, round) {
    if (!conversationKey) return;
    try {
      this.replies.noteInteraction?.(conversationKey, round);
    } catch (error) {
      // A cosmetic panel entry must never affect the decision itself.
      this.log.debug('could not note a hitl round', { error: String(error?.message ?? error) });
    }
  }

  /**
   * Put a prompt in front of the reader.
   *
   * **The live reply card first.** A turn that is already streaming a card is the thing the reader is
   * looking at, and the request belongs on it: the source renders both HITL prompts inline
   * (`questionInlineElements` / `approvalInlineElements`, inserted before the status bar), and a card
   * of its own per round is what leaves three messages quoting one question.
   *
   * A card of its own is the **fallback**, for the case the inline path cannot serve: no live card
   * (the turn is being driven from the Web UI, or the card is gone), or a card that would not accept
   * the write. That is the difference between "the prompt is somewhere the reader can answer it" and
   * "the prompt is nowhere".
   *
   * @param {{conversationKey: string, chatId: string}} located
   * @param {object[]} inner The prompt's elements, from `lib/cards/hitl.js`.
   * @param {() => object} buildCard Builds the standalone card, called only when it is needed.
   * @returns {Promise<{inline: boolean, messageId?: string} | undefined>}
   */
  async present(located, inner, buildCard, options: any = {}) {
    const reply = this.replies;
    // **A prompt that needs typed input does not go on the live card.** That card is in Feishu's
    // `streaming_mode` — the client is playing out text it was handed — and it is also the one element
    // on screen that a running turn keeps touching. A `select_static` on it snapped back to 「请选择一项」
    // on every pick and its `input` took nothing, with **no write from this channel during the whole
    // ten-minute wait** (the trail recorded zero pushes), so whatever resets those fields is on the
    // client's side of a card that is re-rendering by design. A card of the question's own is not in
    // streaming mode, carries nothing else, and nothing writes to it until it is answered — that
    // removes every condition rather than betting on which one is to blame.
    //
    // Approvals keep the live card: their prompt is buttons, not fields, so none of this applies to them,
    // and the reading position is worth keeping where it is not the thing that breaks.
    const inline = options.inline !== false;
    const liveState = reply?.active?.get?.(located.conversationKey);
    if (inline && liveState?.opening && liveState.openPromise) {
      await Promise.resolve(liveState.openPromise).catch(() => {});
    }
    if (inline && typeof reply?.showHitlPrompt === 'function') {
      try {
        if ((await reply.showHitlPrompt(located.conversationKey, hitlInline(inner))) === true) {
          void reply?.setFeedTimeSensitive?.(located.conversationKey, true);
          return { inline: true };
        }
      } catch (error) {
        this.log.warn('could not put the prompt on the live card', {
          conversationKey: located.conversationKey,
          error: String(error?.message ?? error),
        });
      }
    }
    if (liveState?.cot && (liveState.cardId || liveState.opening || liveState.answer?.trim())) {
      await reply?.sealCardBeforeHitl?.(located.conversationKey);
    }
    const sent = await this.sendCard(located.chatId, buildCard(), located.conversationKey);
    if (sent?.messageId) {
      this.replies?.noteBotMessage?.(located.conversationKey, sent.messageId);
      void reply?.setFeedTimeSensitive?.(located.conversationKey, true);
      return { inline: false, messageId: sent.messageId };
    }
    return undefined;
  }

  /**
   * Settle a prompt: the live card's slot becomes one line, or the card of its own is replaced.
   *
   * Detached on **both** paths. The click's callback has a three-second budget, and the decision this
   * settles is what the Harness is waiting on to resume the turn — an HTTP round trip to redraw the
   * card is not something the agent should wait behind. `updateCard` swallows its own failures, so
   * nothing here can reject; the card catching up a moment later is the expected behaviour.
   */
  async settle(located, presented, inner, card) {
    void this.replies?.setFeedTimeSensitive?.(located.conversationKey, false);
    if (presented.recalled) return;
    if (presented.inline) {
      try {
        this.replies?.settleHitlPrompt?.(located.conversationKey, hitlInline(inner));
      } catch (error) {
        this.log.debug('could not settle the inline prompt', { error: String(error?.message ?? error) });
      }
      return;
    }
    void this.updateCard(presented.messageId, card);
  }

  /** Replace a card in place once its question is settled. */
  async updateCard(messageId, card) {
    const channel = await channelFor(this.connection);
    if (!channel || !messageId) return;
    try {
      await channel.updateCard(messageId, card);
    } catch (error) {
      // A failed cosmetic update must never affect the decision itself.
      this.log.debug('failed to update hitl card', {
        messageId,
        error: String(error?.message ?? error),
      });
    }
  }

  /**
   * Wait for one click.
   *
   * @param {object} input
   * @param {string} input.token
   * @param {'approval' | 'question'} input.kind
   * @param {string} input.chatId
   * @param {string} [input.conversationKey]
   * @param {Array<Record<string, any>>} [input.questions]
   * @param {string | undefined} input.messageId
   * @param {{ inline?: boolean, messageId?: string, recalled?: boolean }} [input.presented]
   * @param {AbortSignal | undefined} input.signal
   */
  wait({ token, kind, chatId, conversationKey, questions, messageId, presented, signal }: any) {
    return new Promise<any>((resolve) => {
      if (signal?.aborted) {
        resolve(ABORTED);
        return;
      }

      const finish = (value) => {
        const entry = this.pending.get(token);
        if (!entry) return;
        this.pending.delete(token);
        clearTimeout(entry.timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };

      const onAbort = () => {
        this.log.info('hitl request cancelled before an answer', { kind, token });
        finish(ABORTED);
      };

      // **A question has no deadline of this channel's making, an approval does.**
      //
      // The asymmetry is the point. An approval decides whether the turn proceeds, and this channel is
      // its last word: parking one on a chat nobody is reading leaves the turn held open with nothing
      // able to resolve it, so it expires and fails closed. A question is different in kind — the person
      // it addresses may simply be away, and the Harness's own wait **stops counting while an answerer
      // holds the request** (`dsh-user-questions`: `if (this.claims.size > 0) return`), which means this
      // timer was the only deadline a Feishu question had. Five minutes is not a long time to be away
      // from a chat, and what it produced was a question that vanished and a run that went on without
      // its answer.
      //
      // The wait still ends when it should: `/stop` and any other cancellation abort the request, which
      // is what `onAbort` above handles.
      const timer = kind === 'question'
        ? undefined
        : setTimeout(() => {
            this.log.info('hitl request expired unanswered', { kind, token, chatId });
            finish(TIMEOUT);
          }, this.config.hitlTimeoutMs);
      timer?.unref?.();

      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(token, {
        kind,
        chatId,
        conversationKey,
        questions,
        messageId,
        presented,
        timer,
        createdAt: Date.now(),
        // Answer shape is resolved by handleAction; `finish` owns the bookkeeping.
        answer: (value) => finish(value),
      });
    });
  }

  /**
   * Cancel all pending HITL waits for a conversation (e.g. when the user recalls the message that
   * triggered the turn). Collects any standalone HITL card messageIds so the caller can recall them.
   *
   * @param {string} conversationKey
   * @param {{ recalled?: boolean }} [options]
   * @returns {string[]} Standalone HITL card message IDs to recall.
   */
  cancelForConversation(conversationKey, { recalled = false }: any = {}) {
    if (!conversationKey) return [];
    const targetChatId = this.replies?.chatIdOf?.(conversationKey);
    const messageIds: any[] = [];
    for (const [, entry] of [...this.pending.entries()]) {
      if (
        entry.conversationKey !== conversationKey &&
        (!targetChatId || entry.chatId !== targetChatId)
      ) {
        continue;
      }
      if (recalled && entry.presented) {
        entry.presented.recalled = true;
      }
      if (entry.messageId) {
        messageIds.push(entry.messageId);
      }
      entry.answer(ABORTED);
    }
    return messageIds;
  }

  /**
   * Resolve a waiting `question` prompt when the reader types an answer directly into the chat
   * instead of submitting the standalone question card form.
   *
   * @param {string} conversationKey
   * @param {string} text
   * @returns {boolean} True when a pending question was matched and resolved.
   */
  resolvePendingQuestionByText(conversationKey, text) {
    const trimmed = String(text ?? '').trim();
    if (!conversationKey || !trimmed) return false;
    const targetChatId = this.replies?.chatIdOf?.(conversationKey);
    for (const [, entry] of this.pending.entries()) {
      if (entry.kind !== 'question') continue;
      if (
        entry.conversationKey !== conversationKey &&
        (!targetChatId || entry.chatId !== targetChatId)
      ) {
        continue;
      }
      const questions =
        Array.isArray(entry.questions) && entry.questions.length > 0
          ? entry.questions
          : [{ id: 'q_1' }];
      const answers = questions.map((q, idx) => {
        const qId = String(q?.id ?? `q_${idx + 1}`);
        const options = Array.isArray(q?.options) ? q.options : [];
        if (qId === 'plan_approval' || qId === 'plan-review') {
          const isApprove =
            /^(同意|确认|通过|批准|开始|执行|可以|好|好的|没问题|ok|okay|yes|y|go|approve|approved|lgtm|1)(\b|[，,。.!！：:\s]|$)/i.test(
              trimmed,
            );
          if (isApprove) {
            const note = trimmed
              .replace(
                /^(同意|确认|通过|批准|开始|执行|可以|好|好的|没问题|ok|okay|yes|y|go|approve|approved|lgtm|1)[，,。.!！：:\s]*/i,
                '',
              )
              .trim();
            return {
              id: qId,
              selected: ['同意并开始执行'],
              ...(note ? { custom: note } : {}),
            };
          }
          return {
            id: qId,
            selected: ['继续修改计划'],
            custom: trimmed,
          };
        }
        let matchedOpt = options.find(
          (opt) =>
            String(opt?.label ?? '').trim().toLowerCase() === trimmed.toLowerCase() ||
            String(opt?.id ?? '').trim().toLowerCase() === trimmed.toLowerCase(),
        );
        if (!matchedOpt && options.length > 0) {
          const numMatch = /^(?:选项\s*)?(\d+)(?:[.)、，,：:\s]+(.*))?$/i.exec(trimmed);
          if (numMatch) {
            const idx = Number(numMatch[1]) - 1;
            if (idx >= 0 && idx < options.length) {
              matchedOpt = options[idx];
              const extraNote = (numMatch[2] ?? '').trim();
              if (extraNote) {
                return {
                  id: qId,
                  selected: [String(matchedOpt.label ?? matchedOpt.id)],
                  custom: extraNote,
                };
              }
            }
          }
        }
        if (matchedOpt) {
          return {
            id: qId,
            selected: [String(matchedOpt.label ?? matchedOpt.id)],
          };
        }
        return {
          id: qId,
          selected: [],
          custom: trimmed,
        };
      });
      this.log.info('question answered via chat text', {
        conversationKey,
        chatId: entry.chatId,
        answers: answers.length,
      });
      this.trail?.recordAlways?.('hitl.text_answer', {
        conversationKey,
        chatId: entry.chatId ?? null,
        outcome: 'answered',
      });
      entry.answer({ answers });
      return true;
    }
    return false;
  }

  /**
   * `approval/request` answerer.
   *
   * Serialized per `sessionId` so two concurrent tool calls in one turn do not overwrite the single
   * `hitl_prompt` slot on the live streaming card (which would leave the first token's buttons gone
   * from the screen and stuck until the 5-minute timeout), and so clicking 「本会话不再询问」 on the
   * first prompt automatically satisfies any queued sibling requests for the same tool.
   *
   * @param {{ agent?: {id: string}, toolName: string, callId?: string, args?: Record<string, any>, reason?: string, displayReason?: object, signal?: AbortSignal }} request
   * @param {() => Promise<string>} next
   */
  async handleApproval(request, next) {
    const sessionId = request?.agent?.id;
    if (!sessionId) return await this.runApproval(request, next);
    const prev = this.approvalChains.get(sessionId) ?? Promise.resolve();
    const task = prev.catch(() => {}).then(() => this.runApproval(request, next));
    this.approvalChains.set(sessionId, task);
    try {
      return await task;
    } finally {
      if (this.approvalChains.get(sessionId) === task) {
        this.approvalChains.delete(sessionId);
      }
    }
  }

  /**
   * Execute a single approval flow.
   *
   * @param {{ agent?: {id: string}, toolName: string, callId?: string, args?: Record<string, any>, reason?: string, displayReason?: object, standingApproved?: boolean, signal?: AbortSignal }} request
   * @param {() => Promise<string>} next
   */
  async runApproval(request, next) {
    const sessionId = request?.agent?.id;
    const callId = request?.callId ?? null;
    let requestRecorded = false;
    const recordRequest = (tool = request?.toolName) => {
      if (requestRecorded) return;
      requestRecorded = true;
      this.trail?.recordAlways?.('approval.request', {
        sessionId: sessionId ?? null,
        tool: tool ?? null,
        callId,
        known: Boolean(sessionId && this.router.conversationFor(sessionId)),
        enabled: this.config.hitlApproval !== false,
        mode: this.config.approvalMode ?? 'auto',
      });
    };
    // Every branch either claims the request or hands it on, and which one it was is the diagnosis.
    const decline = async (why) => {
      recordRequest();
      this.trail?.recordAlways?.('approval.delegated', {
        why,
        sessionId: sessionId ?? null,
        tool: request?.toolName ?? null,
        callId,
      });
      return await next();
    };
    // Read live: the settings page mutates the shared config object in place, so the flag here is
    // always the current one. `next()` hands the request to the Harness's own answerer, which is
    // exactly what "approval cards off" has to mean.
    if (this.config.hitlApproval === false) return await decline('approvals disabled in settings');
    // Whether this listener promised to answer. Set once the prompt is in front of the reader, and the
    // one thing the catch below has to know: a claimed request must not be delegated, because the
    // answerer behind this one answers only when a person clicks and has **no deadline**.
    let claimed = false;
    try {
      const located = this.chatForSession(sessionId);
      if (!located) return await decline('the session is not bound to a Feishu conversation');

      const token = newToken();
      // The arguments are read back by `callId`: the approval event itself carries none, and a card
      // that cannot show the command is not something anyone can decide about.
      const recorded = this.toolCalls?.(sessionId, request.callId);
      const effectiveArgs =
        recorded?.args && Object.keys(recorded.args).length > 0
          ? recorded.args
          : (request.args ?? recorded?.args);
      const effectiveName =
        recorded?.name && recorded.name !== 'tool'
          ? recorded.name
          : (request.toolName ?? recorded?.name);
      const call =
        recorded || effectiveArgs
          ? describeToolCall(effectiveName, effectiveArgs)
          : undefined;
      const hasRisks = Boolean(call?.risks?.length > 0);
      const approvalMode = this.config.approvalMode ?? 'auto';

      // Policy gate (`approvalMode`):
      // - `auto` (default): all tool calls in Feishu sessions are automatically approved without interrupting the user.
      // - `risk`: routine tool calls are automatically approved; only high-risk commands (`hasRisks`) prompt on Feishu.
      // - `manual`: every tool call prompts until 「本会话都通过」 is clicked.
      if (approvalMode === 'auto' || (approvalMode === 'risk' && !hasRisks)) {
        // Policy automation grants only this call. Session standing is reserved for explicit user intent.
        this.trail?.recordAlways?.('approval.auto', {
          sessionId: sessionId ?? null,
          tool: effectiveName ?? request.toolName ?? null,
          callId,
          mode: approvalMode,
        });
        return 'allowed-once';
      }

      recordRequest(effectiveName);
      // `?.` short-circuits the whole chain, so an absent workspace service skips `.catch` too and
      // leaves `workspace` undefined — the card simply does not name a repository.
      const workspace = await this.workspaces?.shortName(sessionId).catch(() => undefined);
      // **「本会话都通过」 remembered.** The reader already decided for this session; asking
      // again is the question they asked not to be asked. A flagged command (`risks`) is still asked —
      // the standing approval is for routine calls, and the risk note is the point at which it ends.
      const standing =
        (this.sessionAllows(sessionId, effectiveName) || this.sessionAllows(sessionId, request.toolName)) &&
        !hasRisks;
      if (standing) {
        if (request && typeof request === 'object') request.standingApproved = true;
        this.noteRound(located.conversationKey, {
          id: newToken(),
          kind: 'approval',
          status: 'answered',
          title: `审批 ${effectiveName ?? request.toolName ?? '工具调用'} · 本会话已放行`,
        });
        this.trail?.recordAlways?.('approval.standing', {
          sessionId: sessionId ?? null,
          tool: effectiveName ?? request.toolName ?? null,
          callId,
        });
        return 'allowed-once';
      }

      const body = {
        request,
        token,
        agentLabel: this.agentLabel(sessionId),
        sessionId,
        call,
        workspace,
        timeoutMs: this.config.hitlTimeoutMs,
      };
      const presented = await this.present(located, approvalPromptElements(body), () => approvalCard(body));
      if (!presented) return await decline('the prompt could not be shown in the chat');
      claimed = true;

      this.log.info('approval requested via feishu', {
        tool: request.toolName,
        chatId: located.chatId,
        token,
        inline: presented.inline,
      });

      this.noteRound(located.conversationKey, {
        id: token,
        kind: 'approval',
        status: 'waiting',
        title: `审批 ${request.toolName ?? '工具调用'}`,
      });

      const outcome = await this.wait({
        token,
        kind: 'approval',
        chatId: located.chatId,
        conversationKey: located.conversationKey,
        messageId: presented.messageId,
        presented,
        signal: request.signal,
      });

      if (outcome === TIMEOUT) {
        this.noteRound(located.conversationKey, {
        id: token, kind: 'approval', status: 'expired', title: '审批超时' });
        await this.settle(located, presented, approvalHintElements('expired'), approvalExpiredCard());
        // **The request is answered here, not handed on.** It was claimed when the card was shown, so
        // the only way to keep the turn honest is fail-closed: `next()` is the desktop/Web answerer,
        // it waits for a click with no deadline, and a claimed request parked there stalled a whole
        // conversation for 83 minutes (every later message queued behind it). `'unavailable'` rather
        // than `'rejected'` because nobody rejected anything — the Harness turns it into "requires
        // approval, but no approval channel is available", which is exactly what happened.
        this.trail?.recordAlways?.('approval.timed-out', {
          sessionId: sessionId ?? null,
          token,
          tool: request.toolName ?? null,
          callId,
          timeoutMs: this.config.hitlTimeoutMs,
          outcome: 'unavailable',
        });
        return 'unavailable';
      }
      if (outcome === ABORTED) {
        this.noteRound(located.conversationKey, { id: token, kind: 'approval', status: 'cancelled', title: `审批 ${request.toolName ?? '工具调用'}` });
        // The turn is going away, so the prompt must stop being clickable: nothing is waiting for it
        // any more, and a live button on a card about to finish is the one a reader would press.
        await this.settle(
          located,
          presented,
          approvalHintElements('cancelled'),
          approvalExpiredCard('已取消：这一轮已经结束。'),
        );
        // **Two different aborts share this branch, and only one of them is a decision.** When the
        // request's own signal fired, the Harness has already resolved the waterfall as `cancelled`;
        // when the plugin was unloaded ({@link dispose}), nothing holds the request at all and the
        // same "no deadline" problem applies — fail closed instead of parking it on the Web UI.
        if (request.signal?.aborted) return 'cancelled';
        this.trail?.recordAlways?.('approval.timed-out', {
          sessionId: sessionId ?? null,
          token,
          tool: request.toolName ?? null,
          callId,
          outcome: 'unavailable',
          why: 'the plugin unloaded while the prompt waited',
        });
        return 'unavailable';
      }

      // `allowed-session` is this channel's own vocabulary: the Host gets `allowed-once`, and the
      // standing approval lives here, keyed by session (both tool-specific and session-wide `*` so
      // clicking 「本会话都通过」 once covers all subsequent routine tools in the session).
      const forSession = outcome === 'allowed-session';
      if (forSession) {
        if (effectiveName) this.rememberSessionAllow(sessionId, effectiveName);
        if (request.toolName && request.toolName !== effectiveName) {
          this.rememberSessionAllow(sessionId, request.toolName);
        }
        this.rememberSessionAllow(sessionId, '*');
        if (request && typeof request === 'object') request.standingApproved = true;
      }
      const approved = forSession || outcome === 'allowed-once';
      this.noteRound(located.conversationKey, {
        id: token,
        kind: 'approval',
        status: approved ? 'answered' : 'rejected',
        title: `审批 ${request.toolName ?? '工具调用'}${forSession ? ' · 本会话不再询问' : ''}`,
      });
      await this.settle(
        located,
        presented,
        approvalHintElements(approved ? 'approved' : 'rejected'),
        approvalSettledCard(approved ? 'approve' : 'reject'),
      );
      return approved ? 'allowed-once' : outcome;
    } catch (error) {
      this.log.error('approval answerer failed', {
        error: String(error?.message ?? error),
        claimed,
      });
      this.trail?.recordFailure?.('approval.failed', {
        sessionId: sessionId ?? null,
        tool: request?.toolName ?? null,
        callId,
        claimed,
        error: String(error?.message ?? error),
      });
      // A failure **before** the prompt was shown claims nothing, so the other answerers still own the
      // request. A failure after it does: the card is on screen and this channel is the answerer, so
      // the same "never park it on an answerer with no deadline" rule applies.
      return claimed ? 'unavailable' : await next();
    }
  }

  /**
   * Deliver a `.plan.md` artifact into the Feishu chat right before presenting a plan review card.
   *
   * @param {{ conversationKey: string, chatId: string } | undefined} located
   * @param {{ fileName?: string, filePath?: string, markdown?: string, delivered?: boolean } | undefined} planFile
   */
  async deliverPlanFile(located, planFile) {
    if (!located || !planFile || planFile.delivered) return;
    const text = typeof planFile.markdown === 'string' ? planFile.markdown : '';
    if (!text.trim() || typeof this.artifacts?.sendBytes !== 'function') return;
    const name = planFile.fileName || 'plan.md';
    const trigger = this.replies?.triggerFor?.(located.conversationKey);
    const liveState = this.replies?.active?.get?.(located.conversationKey);
    try {
      const sent = await this.artifacts.sendBytes(
        located.chatId,
        { bytes: Buffer.from(text, 'utf8'), name },
        {
          replyTo: liveState?.messageId ?? trigger?.messageId,
          inThread: Boolean(trigger?.threadId),
        },
      );
      if (sent?.ok !== false) {
        if (sent?.messageId) {
          this.replies?.noteBotMessage?.(located.conversationKey, sent.messageId);
        }
        planFile.delivered = true;
        if (planFile.filePath) /** @type {any} */ (liveState)?.imagesSent?.add?.(planFile.filePath);
        this.trail?.record?.('plan.file', {
          conversationKey: located.conversationKey,
          fileName: name,
          chars: text.length,
        });
      }
    } catch (error) {
      this.log.warn('failed to deliver plan markdown file', {
        chatId: located.chatId,
        fileName: name,
        error: String(error?.message ?? error),
      });
    }
  }

  /**
   * `user-questions/request` answerer.
   *
   * @param {{ questions: Array<object>, agent?: {id: string}, sessionId?: string, planFile?: Record<string, any>, contextText?: string, signal?: AbortSignal }} request
   * @param {() => Promise<{answers: Array<{id: string, selected: string[], custom?: string}>}>} next
   */
  async handleQuestion(request, next) {
    // Every branch below either claims the request or hands it on, and **which one it was is the whole
    // diagnosis**. Recorded before anything can throw.
    const sessionId = request?.agent?.id ?? request?.sessionId;
    const decline = async (why) => {
      this.trail?.recordAlways?.('question.delegated', { why, sessionId: sessionId ?? null });
      return await next();
    };
    this.trail?.recordAlways?.('question.request', {
      sessionId: sessionId ?? null,
      questions: Array.isArray(request?.questions) ? request.questions.length : 0,
      known: Boolean(sessionId && this.router.conversationFor(sessionId)),
      enabled: this.config.hitlQuestions !== false,
    });
    // Whether a form of ours is on screen, and what the catch below needs to know about it. **Unlike an
    // approval, a claimed question still hands the request on** when it fails: the Harness's own question
    // flow has a deadline (see the timeout branch below) and a late answer from the Web UI is still a
    // real answer. What must not be left behind is a live form for a request this channel has already
    // given up — its clicks find no pending entry and toast 「该问题已处理或已过期」, which is exactly how
    // this was reported.
    let located;
    let presented;
    let claimed = false;
    try {
      located = this.chatForSession(sessionId);
      if (located) {
        this.replies?.preserveAnswerBeforeQuestion?.(located.conversationKey);
        await this.replies?.sealCardBeforeHitl?.(located.conversationKey);
      }
      if (located && request?.planFile) {
        await this.deliverPlanFile(located, request.planFile);
      }
      if (this.config.hitlQuestions === false) return await decline('questions disabled in settings');
      if (!located) return await decline('the session is not bound to a Feishu conversation');
      if (!Array.isArray(request?.questions) || request.questions.length === 0) {
        return await decline('the request carried no questions');
      }

      const token = newToken();
      const body = {
        request,
        token,
        agentLabel: this.agentLabel(sessionId),
        timeoutMs: this.config.hitlTimeoutMs,
      };
      presented = await this.present(located, questionPromptElements(body), () => questionCard(body), {
        inline: false,
      });
      // Routed through `decline` like every other hand-back: this was the one path that returned
      // `next()` directly, so "the prompt could not be shown" — the delegation reason a maintainer most
      // needs — was the only one with no `question.delegated` entry.
      if (!presented) return await decline('the prompt could not be shown on the card');
      claimed = true;

      this.log.info('question asked via feishu', {
        chatId: located.chatId,
        token,
        questions: request.questions.length,
        inline: presented.inline,
      });

      const title = request.questions.length > 1 ? `提问 ${request.questions.length} 项` : '提问';
      this.noteRound(located.conversationKey, {
        id: token,
        kind: 'question',
        status: 'waiting',
        title,
        count: request.questions.length,
      });

      const outcome: any = await this.wait({
        token,
        kind: 'question',
        chatId: located.chatId,
        conversationKey: located.conversationKey,
        questions: request.questions,
        messageId: presented.messageId,
        presented,
        signal: request.signal,
      });

      if (outcome === TIMEOUT) {
        this.noteRound(located.conversationKey, {
        id: token, kind: 'question', status: 'expired', title });
        await this.settle(located, presented, questionHintElements('expired'), questionExpiredCard());
        // **Questions keep the hand-back, and the asymmetry with approvals is deliberate.** A question
        // answerer is not the last word: the Harness's own question flow has a deadline and a
        // "pending" degradation (`ASK_TIMED_OUT` → a pending call the model continues past), and a
        // late answer from the Web UI is a real answer the agent still receives. An approval has no
        // such path — whichever answerer holds it decides the turn.
        this.trail?.recordAlways?.('question.timed-out', {
          sessionId: sessionId ?? null,
          token,
          questions: request.questions.length,
          timeoutMs: this.config.hitlTimeoutMs,
          outcome: 'delegated',
        });
        return await next();
      }
      if (outcome === ABORTED) {
        this.noteRound(located.conversationKey, { id: token, kind: 'question', status: 'cancelled', title, count: request.questions.length });
        await this.settle(
          located,
          presented,
          questionHintElements('cancelled'),
          questionExpiredCard('已取消：这一轮已经结束。'),
        );
        if (request.signal?.aborted) {
          this.trail?.recordAlways?.('question.cancelled', {
            sessionId: sessionId ?? null,
            token,
            why: 'the request signal was aborted',
          });
          return { cancelled: true, answers: [] };
        }
        return await decline('the request was cancelled while the prompt waited');
      }

      const summary = (outcome.answers ?? [])
        .map((answer) => answer.custom || answer.selected?.join('/') || '')
        .filter(Boolean)
        .join(' · ');
      this.noteRound(located.conversationKey, {
        id: token,
        kind: 'question',
        status: 'answered',
        title,
        count: request.questions.length,
      });
      await this.settle(
        located,
        presented,
        questionHintElements('answered', summary),
        questionAnsweredCard(summary),
      );
      return outcome;
    } catch (error) {
      this.log.error('question answerer failed; delegating', {
        error: String(error?.message ?? error),
        claimed,
      });
      // **Settle before handing on.** Once the form is in front of the reader, a failure here leaves a
      // control that answers nothing; the card says where the question went instead.
      if (claimed) {
        try {
          await this.settle(
            located,
            presented,
            questionHintElements('cancelled'),
            questionExpiredCard('已转交别处，请以那边的回答为准。'),
          );
        } catch (settleError) {
          this.log.debug('could not settle the question prompt', {
            error: String(settleError?.message ?? settleError),
          });
        }
      }
      return await decline('the answerer failed after the prompt was shown');
    }
  }

  /**
   * Handle a card click or form submit.
   *
   * Called by the SDK's `cardAction` handler (`index.js`, which registers one for the whole plugin).
   * Must answer Feishu within three seconds, so the
   * decision is applied and the toast returned synchronously; card updates are detached.
   *
   * @param {import('@larksuite/channel').CardActionEvent} event
   * @returns {Record<string, unknown> | undefined}
   */
  handleAction(event) {
    // **`readAction`, not the raw value.** Every button in `cards/hitl.js` carries its callback value
    // through `withNonce`, so what arrives here is `approve#<nonce>` — comparing that against
    // `ACTION_APPROVE` never matched, every approval and every answer fell through to `undefined`,
    // and the waiting request could only settle by timing out. The nonce is stripped by the same
    // helper the command router uses; the two halves of one protocol must not disagree about it.
    const value = readAction(event?.action?.value);
    /** Enough to find this click in the trail, and nothing more. */
    const where = {
      chatId: event?.chatId ?? null,
      messageId: event?.messageId ?? null,
      operator: event?.operator?.openId ?? null,
    };
    if (!value) {
      this.log.warn('a human-in-the-loop click carried no readable value', where);
      this.trail?.recordAlways?.('hitl.action', { ...where, outcome: 'unreadable' });
      // A click always answers. Returning `undefined` leaves the client showing nothing at all, which
      // is the report "I pressed submit and nothing happened" with no way to tell it from a click
      // that never arrived.
      return { toast: { type: 'info', content: '这张卡片的按钮无法识别，请重新发送消息' } };
    }
    const action = value.action;

    /**
     * The pending wait a click names, or a refusal.
     *
     * The token is unguessable and the card is only ever sent to the chat the request came from —
     * but a card can be forwarded, and an approval is the one decision in this channel that cannot
     * be taken back. So the chat the wait was created in is checked against the chat the click
     * arrived from, which is the difference between "the person in that conversation decided" and
     * "anyone holding a screenshot decided".
     */
    const claimed = (kind, missing) => {
      const entry = this.pending.get(value.t);
      if (!entry || entry.kind !== kind) return { missing };
      if (entry.chatId && event?.chatId && entry.chatId !== event.chatId) {
        this.log.warn('refused a card action from another chat', {
          kind,
          chatId: event.chatId,
        });
        return { refused: { toast: { type: 'info', content: '这张卡片不属于当前会话' } } };
      }
      return { entry };
    };

    if (action === ACTION_APPROVE || action === ACTION_APPROVE_SESSION || action === ACTION_REJECT) {
      const { entry, missing, refused } = claimed('approval', '该审批已处理或已过期');
      if (refused) {
        this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'refused' });
        return refused;
      }
      if (!entry) {
        this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'missing' });
        return { toast: { type: 'info', content: missing } };
      }
      const decision =
        action === ACTION_APPROVE ? 'allowed-once' : action === ACTION_APPROVE_SESSION ? 'allowed-session' : 'rejected';
      this.log.info('approval answered via feishu', {
        decision,
        operator: event.operator?.openId,
        chatId: event.chatId,
      });
      this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'answered' });
      entry.answer(decision);
      const toast = {
        'allowed-once': '已通过，正在继续',
        'allowed-session': '已通过，本会话内不再询问',
        rejected: '已拒绝',
      }[decision];
      return { toast: { type: 'success', content: toast } };
    }

    if (action === ACTION_QUESTION_SUBMIT) {
      const { entry, missing, refused } = claimed('question', '该问题已处理或已过期');
      if (refused) {
        this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'refused' });
        return refused;
      }
      if (!entry) {
        this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'missing' });
        return { toast: { type: 'info', content: missing } };
      }
      const answer = decodeQuestionFormValue(value, event.action?.formValue ?? {});
      if (!answer || answer.answers.length === 0) {
        this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'undecodable' });
        return { toast: { type: 'warning', content: '没有读到你的回答，请重新提交' } };
      }
      // **An empty submission is not an answer.** A single-select question whose pick never arrived
      // used to be submitted as `selected: []`, which the model then read as "the user chose nothing"
      // and answered anyway. Asking again is the only honest response, and it is what the reader
      // expects from a form: nothing filled in, nothing sent.
      const answered = answer.answers.some(
        (item) => (Array.isArray(item.selected) && item.selected.length > 0) || String(item.custom ?? '').trim(),
      );
      if (!answered) {
        this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'empty' });
        return { toast: { type: 'warning', content: '请先完成必填项再提交' } };
      }
      this.log.info('question answered via feishu', {
        operator: event.operator?.openId,
        chatId: event.chatId,
        answers: answer.answers.length,
      });
      this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'answered' });
      entry.answer(answer);
      return { toast: { type: 'success', content: '已提交，正在继续' } };
    }

    this.trail?.recordAlways?.('hitl.action', { ...where, action, outcome: 'unknown' });
    return { toast: { type: 'info', content: '这张卡片上的操作已经失效了' } };
  }

  /**
   * Drop every pending wait (plugin unload). Card updates stop; a request this bridge had claimed is
   * settled **fail-closed** rather than handed to another answerer — see {@link handleApproval}, and
   * note that a reload is not rare here: HMR reloads this plugin on every source edit.
   */
  dispose() {
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // Listener disposal is best effort.
      }
    }
    // `answer` is `finish`, which only resolves an entry it can still find — so the entry must not be
    // deleted first, or the wait never resolves and the Harness turn hangs on a request nobody holds.
    for (const entry of [...this.pending.values()]) entry.answer(ABORTED);
    this.pending.clear();
  }
}

export { ABORTED, TIMEOUT };
