/**
 * Streaming replies: a Harness turn becomes one live, interactive Feishu card (`src/channels/feishu/bridge/reply/index.ts`).
 *
 * Coordinates:
 * - State & turn history lifecycle (`index.ts`)
 * - Card opening & incremental CardKit frame delivery (`delivery.ts`)
 * - Content deltas, tool rows, inline HITL & process panel updates (`frames.ts`)
 * - Turn finalization, overflow file attachment & teardown (`finalize.ts`)
 *
 * @module src/channels/feishu/bridge/reply/index
 */

import { sanitizeFeishuCardMarkdown } from '../../../../shared/render.js';
import { hitlHandedBackElements, hitlInline, hitlRetiredElements } from '../../cards/hitl.js';
import { ANSWER_ELEMENT_ID, PROGRESS_ELEMENT_ID, boundAnswer, finalizedCard, partialElementOf } from '../../cards/stream/index.js';
import { CONTEXT_ELEMENT_ID, contextElement } from '../../cards/stream/context.js';
import { planProgressElement } from '../../cards/stream/plan-progress.js';
import { BG_TASKS_ELEMENT_ID, bgTasksElement, isBgTaskRunning } from '../../cards/stream/bg-tasks.js';
import { engineOfSession } from '../../../../engines/catalog.js';
import { isPlaceholderTitle } from '../../../../shared/session-title.js';
import { sessionModeOf } from '../session/mode.js';
import { enrichEnvLine, flushEnvPlace, noteToolPlace, recentEnvRootOf } from '../session/env-line.js';
import { arm, dirty, seq } from './coalescer.js';
import { FeishuLiveCot } from './cot.js';
import { cardRouting, replyDeliveryMethods } from './delivery.js';
export { cardRouting };
import { replyFinalizeMethods } from './finalize.js';
import { replyFrameMethods } from './frames.js';
import { viewOf } from './render.js';
import { createReplyState } from './state.js';
import { markLatency } from './latency.js';

import { headUnits, tailUnits } from '../../../../shared/text.js';

/** Marks quoted reasoning so it is not read as the turn's answer. */
const THINKING_QUOTE_LABEL = '（以下是思考过程，尚未得出结论）';
const REPLY_MAX_MS = 30 * 60_000;
const VALVE_REFRESH_MS = REPLY_MAX_MS / 10;
const QUEUED_GRACE_MS = 120_000;
/**
 * How long a card waits for its background tasks once the main turn has said its piece. Past this it
 * closes as finished with 「后台 N 项仍在运行」, and the follow-up gets a card of its own when it comes.
 */
const BG_HOLD_MAX_MS = 10 * 60_000;
/** The line that opens the follow-up section on a card that waited for its background tasks. */
const BG_FOLLOW_HEADER = "<font color='sc_muted'>**后台续跑** · 后台任务完成后自动继续</font>";
const ADOPTED_GRACE_MS = 90_000;
const LIVE_ANSWER_LIMIT = 200_000;
const ADOPT_SEQUENCE_MARGIN = 50;
const HEARTBEAT_MS = 1_000;
const PUSH_INTERVAL_MS = 100;
const CARD_STORE_LIMIT = 60;
const TRIGGER_LIMIT = 500;
const LIVE_CONTEXT_LIMIT = 500;
const LIVE_TITLE_LIMIT = 200;

function boundedText(value: unknown, max: number): string | undefined {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text.slice(0, max) : undefined;
}

function visibleSessionTitle(value: unknown, sessionId?: string): string | undefined {
  const title = boundedText(value, LIVE_TITLE_LIMIT);
  if (!title || title === sessionId || isPlaceholderTitle(title)) return undefined;
  return title;
}

let replySeq = 0;


export class ReplyManager {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {ReturnType<import('../../../../shared/config.js').resolveConfig>} options.config
   * @param {ReturnType<import('../../../../shared/log.js').createLogger>} options.log
   * @param {import('../../client/connection.js').FeishuConnection} options.connection
   * @param {import('../session/router.js').SessionRouter} options.router
   * @param {import('../../client/cardkit.js').CardKitClient} options.cardkit
   * @param {{record: Function, recordAlways: Function, recordFailure: Function}} [options.trail]
   *   Bounded diagnostic trail; `lib/diagnostics.js` owns the three methods. Declaring only `record` here
   *   is what made `this.trail.record(...)` read as safe while `recordAlways` needed `?.` — and a gated
   *   `record` is exactly how `card.rollover` never reached the row built from it.
   * @param {import('../../client/cardkit.js').SpinnerUploader} [options.spinner]
   * @param {(sessionId: string) => object|undefined} [options.stats] The session's running totals,
   *   read synchronously — a terminal card cannot wait on a lookup, and the readable projections are
   *   already in memory.
   * @param {import('../session/workspace.js').SessionWorkspaces} [options.workspaces]
   * @param {Awaited<ReturnType<typeof import('./live.js').openLiveCards>>} [options.live]
   * @param {import('../artifacts.js').ArtifactSender} [options.artifacts]
   * @param {import('../../client/open-api/index.js').FeishuOpenApi} [options.openApi]
   * @param {{push?: number, heartbeat?: number}} [options.cadence]
   */
  constructor({ config, log, connection, router, cardkit, trail, spinner, workspaces, stats, live, feedPins, artifacts, openApi, cadence, contextIcons }: any) {
    this.config = config;
    /**
     * How long a burst of changes is coalesced before it goes out, and how often a card with nothing to
     * say still redraws itself.
     *
     * **A seam, and only for the tests.** Both are wall-clock waits, and every `await settle()` in the
     * suite pays them: at the shipped 100 ms / 1000 ms the one big suite spent 107 of its 119 seconds
     * asleep (267 fixed 400 ms sleeps — see `scripts/stream.mjs`). Nothing about the production cadence
     * changes here; a test that measures a burst of deltas simply asks for the same behaviour sooner.
     */
    this.pushIntervalMs = cadence?.push ?? PUSH_INTERVAL_MS;
    this.heartbeatMs = cadence?.heartbeat ?? HEARTBEAT_MS;
    this.log = log;
    this.connection = connection;
    this.router = router;
    this.cardkit = cardkit;
    // **The whole trail interface, not just `record`.** `lib/diagnostics.js` owns the three methods, and
    // this fallback is the no-op used when nothing supplies a trail — a second, partial definition of the
    // same interface is how `record` came to be called bare while `recordAlways` needed `?.`, which is the
    // asymmetry the gated `card.rollover` hid behind. All three no-op, so this changes no behaviour.
    this.trail = trail ?? { record() {}, recordAlways() {}, recordFailure() {} };
    this.spinner = spinner;
    /**
     * The header's inline glyphs — folder, git-branch — resolved per turn with the branch (see
     * `session/env-line.js`). Optional: without it the environment line renders words only.
     */
    this.contextIcons = contextIcons;
    /**
     * Sends bytes into the chat as a file (`lib/bridge/artifacts.js`). Optional: without it an answer
     * longer than a card can carry is only cut, with a note; with it the complete text follows as a
     * `.md` attachment, which is the one way a 40 KB answer actually reaches a phone.
     */
    this.artifacts = artifacts;
    /**
     * The on-disk record of which card each conversation is streaming into.
     *
     * Optional so the manager can be built without one (tests, and a Host with no writable state
     * directory), and used on every write: see `lib/bridge/live.js` for why a reload needs it.
     */
    this.live = live;
    /** Resolves which repository a session works in, for the label on the card. */
    this.workspaces = workspaces;
    /** The session's running totals for the finished card's tail; see `sessionTotals`. */
    this.stats = stats;
    this.active = new Map<any, any>();
    /**
     * The card currently pinned as the session's goal, per conversation: `{goalId, messageId}`.
     *
     * The pin has to move rather than stack — one goal, one card — and this is what remembers which
     * card to unpin when a new one takes its place. See `blocks/goal.js`.
     *
     * @type {Map<string, {goalId?: string, messageId: string}>}
     */
    this.goalPins = new Map();
    /**
     * States released from `active` by `finalize` whose terminal card has not been built yet.
     *
     * `finalize` releases the key immediately so the next turn can claim it, but the Host's
     * `workspace/changes` read can still be in its short retry when `turn/end` lands — and a change
     * summary that arrives in that window used to find no state and vanish. Kept here until `finish`
     * has read the state into the terminal card.
     *
     * @type {Map<string, object>}
     */
    this.bgOwners = new Map();
    this.closing = new Map<any, any>();
    /** Reply anchoring per conversation: the message a reply should hang off. */
    this.triggers = new Map<any, any>();
    /**
     * The model last resolved for each conversation.
     *
     * **Why it is remembered rather than re-resolved per turn.** The tail's model and its vendor icon
     * come from an async lookup that ends in an image upload, and the terminal card is written when the
     * turn ends — so a turn shorter than that lookup rendered its tail with no model on it at all. That
     * is the 「尾部的模型有时候有有时候没有」 report: it depended on whether the vendor's icon was
     * already uploaded, which a reload empties. Every card after the first in a conversation now starts
     * knowing the answer, and the first one waits for it (bounded) in `finish`.
     * @type {Map<string, {model: string, provider?: string, vendorIconKey?: string}>}
     */
    this.models = new Map<any, any>();
    /**
     * Attachments noted before their card existed.
     *
     * The order is unavoidable: a message's images are recorded when it arrives, and the card is opened
     * later — by the prompt's own `onSession`, or by `turn/start` for a queued message. Keeping them here
     * in between is what lets a retry resend an image instead of only its caption.
     *
     * @type {Map<string, {messageId: string, fileKeys: string[]}>}
     */
    this.pendingAttachments = new Map<any, any>();
    /**
     * Queued follow-up turns waiting behind a currently running turn (`conversationKey -> entry[]`).
     * Each entry records the inbound message's trigger, prompt, and attachments so when its own
     * `turn/start` begins, its reply card opens from zero anchored to that message.
     *
     * @type {Map<string, Array<{requestId?: string, sessionId?: string, prompt?: string, trigger?: object, attachments?: {messageId: string, fileKeys: string[]}}>>}
     */
    this.queuedTurnInputs = new Map<any, any>();
    /**
     * The last written card per `card_id`, so a click on a finished reply can update it.
     *
     * Without this the only way to change a sent card is to rebuild it from scratch, and a click
     * arrives with no state at all: the Harness may have restarted, or the turn may have ended an
     * hour ago. Bounded and insertion-ordered, so the oldest entry is the one dropped.
     */
    this.cards = new Map<any, any>();
    /** @type {Map<string, { conversationKey?: string, sessionId?: string, cardMessageId?: string, answer?: string, thinkingSummary?: string }>} */
    this.cotMessages = new Map<any, any>();
    /**
     * Ordered turn ledger per conversation (`conversationKey -> TurnLedgerEntry[]`).
     * Tracks user trigger `messageId`s and every bot `messageId` emitted during each turn
     * so recalling a user message in Feishu cascades to recall all subsequent bot messages
     * and rewind the session.
     *
     * @type {Map<string, Array<{ userMessageId: string, requestId?: string, sessionId?: string, prompt?: string, startedAt: number, botMessageIds: Set<string>, state?: ReplyState }>>}
     */
    this.turnHistory = new Map<any, any>();
    /** @type {Map<string, string>} Reverse index from `userMessageId` to `conversationKey`. */
    this.userMessageIndex = new Map<any, any>();
    /** @type {Set<string>} Recent bot message IDs to ignore self-recall events. */
    this.knownBotMessages = new Set<any>();
    if (this.live?.loadTurns) {
      const persistedTurns = this.live.loadTurns();
      if (persistedTurns && typeof persistedTurns === 'object') {
        for (const [convKey, list] of Object.entries((persistedTurns) as Record<string, any>)) {
          if (!convKey || !Array.isArray(list)) continue;
          const restored: any[] = [];
          for (const item of list) {
            if (!item?.userMessageId) continue;
            const botSet = new Set<any>(Array.isArray(item.botMessageIds) ? item.botMessageIds.filter(Boolean) : []);
            for (const bid of botSet) this.rememberBotMessageId(bid);
            const aliasSet = new Set<string>(
              Array.isArray(item.aliasMessageIds) ? item.aliasMessageIds.filter(Boolean) : [],
            );
            this.userMessageIndex.set(item.userMessageId, convKey);
            for (const aid of aliasSet) this.userMessageIndex.set(aid, convKey);
            restored.push({
              userMessageId: item.userMessageId,
              ...(aliasSet.size > 0 ? { aliasMessageIds: aliasSet } : {}),
              requestId: item.requestId,
              sessionId: item.sessionId,
              prompt: item.prompt,
              ...(item.cardMessageId ? { cardMessageId: item.cardMessageId } : {}),
              ...(item.cotMessageId ? { cotMessageId: item.cotMessageId } : {}),
              ...(item.answer ? { answer: item.answer } : {}),
              ...(item.thinkingSummary ? { thinkingSummary: item.thinkingSummary } : {}),
              startedAt: item.startedAt || Date.now(),
              botMessageIds: botSet,
            });
          }
          if (restored.length > 0) this.turnHistory.set(convKey, restored);
        }
      }
    }
    this.openApi = openApi;
    /**
     * Badges currently up, keyed `chatId|openId` — the badge is per-user (`user_ids`), so a
     * chat-wide key let one member's state stand for another's.
     * @type {Set<string>}
     */
    this.feedPinned = new Set<any>();
    /**
     * Record of which (chat, user) pairs the reader has taken over with the pin button. The
     * automatic pin/clear rules ask it before touching a badge; see `feed.js`. The Host injects the
     * durable store (survives restarts); without one — tests, a Host with no writable state
     * directory — an in-memory record of the same shape keeps the ownership rule for this process.
     */
    this.feedPins = feedPins ?? (() => {
      const owners = new Map<string, boolean>();
      return {
        isManual: (chatId, openId) => owners.has(`${chatId}|${openId}`),
        isPinned: (chatId, openId) => owners.get(`${chatId}|${openId}`) === true,
        set: (chatId, openId, pinned) => owners.set(`${chatId}|${openId}`, pinned === true),
        dispose: async () => {},
      };
    })();
    /**
     * Chats this process has already cleared, so an unknown badge costs one round trip, not one per
     * message. See `clearFeedTimeSensitive` in `frames.js` for why an unknown chat is cleared at all.
     *
     * @type {Set<string>}
     */
    this.feedCleared = new Set<any>();
    /** @type {Map<string, number>} When a chat whose clear failed may be asked again. */
    this.feedClearRetryAt = new Map<string, number>();
    /** Negative-cache deadline when `im:datasync.feed_card.time_sensitive:write` is missing (`99991672`). */
    this.feedDeniedUntil = 0;
    this.disposed = false;
  }

  // ── conversation plumbing ────────────────────────────────────────────────────────

  /** Remember which inbound message a conversation's next reply should quote. */
  noteTrigger(conversationKey, trigger) {
    // A new question starts clean: whatever the previous message carried belongs to the previous turn.
    this.pendingAttachments.delete(conversationKey);
    // Re-inserted rather than overwritten, so insertion order is last-used order and the eviction
    // below drops the coldest conversation rather than the oldest.
    this.triggers.delete(conversationKey);
    this.triggers.set(conversationKey, {
      chatId: trigger.chatId,
      messageId: trigger.messageId,
      threadId: trigger.threadId,
      // Needed to decide whether the reply is a reply at all; see `replyRouting`.
      chatType: trigger.chatType,
      senderId: trigger.senderId,
      ...(trigger.senderIsBot === true ? { senderIsBot: true } : {}),
      text: trigger.text,
      clientType: trigger.clientType,
      // When the message reached the plugin and when Feishu stamped it; `turn.latency` measures from these.
      ...(Number(trigger.receivedAt) > 0 ? { receivedAt: Number(trigger.receivedAt) } : {}),
      ...(Number(trigger.createTime) > 0 ? { createTime: Number(trigger.createTime) } : {}),
    });
    if (trigger.chatId) {
      // **Not gated on `feedPinned`.** That set is this process's memory, and the badge it describes
      // belongs to the chat rather than to us: a group pinned before a restart would never be cleared,
      // and a reader has no way to take it down themselves. `clearFeedTimeSensitive` decides how often
      // an unknown chat is worth asking about — and never touches a badge the reader owns by hand
      // (the durable `feedPins` record, per chat and user).
      void this.clearFeedTimeSensitive(trigger.chatId, trigger.senderId, trigger.chatType);
    }
    // **Bounded.** One entry per conversation key, each holding that message's text, and in
    // per-thread mode the key space grows with every new thread — a long-lived bot in a busy group
    // accumulated them forever. A trigger is only read while its own turn is being delivered.
    while (this.triggers.size > TRIGGER_LIMIT) {
      this.triggers.delete(this.triggers.keys().next().value);
    }
    if (trigger.messageId && conversationKey) {
      this.userMessageIndex.delete(trigger.messageId);
      this.userMessageIndex.set(trigger.messageId, conversationKey);
      while (this.userMessageIndex.size > 512) {
        this.userMessageIndex.delete(this.userMessageIndex.keys().next().value);
      }
    }
  }

  /**
   * Record a user turn in the conversation's turn ledger, or update an existing entry.
   *
   * @param {string} conversationKey
   * @param {{ userMessageId?: string, requestId?: string, sessionId?: string, prompt?: string, botMessageIds?: Iterable<string>, state?: ReplyState }} input
   */
  recordTurnEntry(conversationKey, { userMessageId, requestId, sessionId, prompt, botMessageIds, state }: any = {}) {
    const msgId = userMessageId || state?.trigger?.messageId;
    if (!conversationKey || !msgId) return undefined;
    this.userMessageIndex.delete(msgId);
    this.userMessageIndex.set(msgId, conversationKey);
    while (this.userMessageIndex.size > 512) {
      this.userMessageIndex.delete(this.userMessageIndex.keys().next().value);
    }
    let list = this.turnHistory.get(conversationKey);
    if (!list) {
      list = [];
      this.turnHistory.set(conversationKey, list);
    }
    let entry = list.find((item) => item.userMessageId === msgId);
    if (!entry) {
      entry = {
        userMessageId: msgId,
        requestId,
        sessionId: sessionId || state?.sessionId,
        prompt: prompt || state?.prompt,
        startedAt: Date.now(),
        botMessageIds: new Set<any>(),
        state,
      };
      list.push(entry);
      while (list.length > 50) {
        list.shift();
      }
    } else {
      if (requestId) entry.requestId = requestId;
      if (sessionId || state?.sessionId) entry.sessionId = sessionId || state?.sessionId;
      if (prompt || state?.prompt) entry.prompt = prompt || state?.prompt;
      if (state) entry.state = state;
    }
    if (botMessageIds) {
      for (const bid of botMessageIds) {
        if (bid) {
          entry.botMessageIds.add(bid);
          this.rememberBotMessageId(bid);
        }
      }
    }
    if (state?.messageId) {
      entry.botMessageIds.add(state.messageId);
      this.rememberBotMessageId(state.messageId);
    }
    if (state?.botMessageIds) {
      for (const bid of state.botMessageIds) {
        entry.botMessageIds.add(bid);
        this.rememberBotMessageId(bid);
      }
    }
    this.persistTurnHistory(conversationKey);
    return entry;
  }

  /**
   * Bind an additional inbound user `messageId` (e.g. the forwarded carrier merged ahead of a user's
   * trailing comment) onto the same turn entry so recalling either message rewinds 1 turn cleanly.
   */
  aliasTurnUserMessage(conversationKey: string, aliasMessageId: string, primaryMessageId: string) {
    if (!conversationKey || !aliasMessageId || !primaryMessageId || aliasMessageId === primaryMessageId) return;
    this.userMessageIndex.delete(aliasMessageId);
    this.userMessageIndex.set(aliasMessageId, conversationKey);
    while (this.userMessageIndex.size > 512) {
      this.userMessageIndex.delete(this.userMessageIndex.keys().next().value);
    }
    const list = this.turnHistory.get(conversationKey);
    const target = Array.isArray(list)
      ? list.find((item) => item?.userMessageId === primaryMessageId) ?? list[list.length - 1]
      : undefined;
    if (target) {
      if (!(target.aliasMessageIds instanceof Set)) target.aliasMessageIds = new Set<string>();
      target.aliasMessageIds.add(aliasMessageId);
    }
  }

  /** Persist a conversation's turn ledger to `live-cards.json` so recalls survive reloads. */
  persistTurnHistory(conversationKey) {
    if (!this.live?.recordTurns || !conversationKey) return;
    try {
      const list = this.turnHistory.get(conversationKey) ?? [];
      this.live.recordTurns(conversationKey, list);
    } catch {
      // Non-critical persistence.
    }
  }

  rememberBotMessageId(messageId) {
    if (!messageId) return;
    this.knownBotMessages.delete(messageId);
    this.knownBotMessages.add(messageId);
    while (this.knownBotMessages.size > 1024) {
      this.knownBotMessages.delete(this.knownBotMessages.values().next().value);
    }
  }

  /**
   * How one turn's answer is rendered into card markdown.
   *
   * A resolved `@姓名` is the readable name on the card, with no `@`. The real Feishu mention is one
   * companion reply under the finished card (`pingMentions`), so the card does not also look like an
   * @ and Feishu's quote of the card does not repeat one.
   */
  answerOptions(state): Record<string, any> {
    const resolveMention = this.mentionResolver(state);
    return {
      renderAllCitations: true,
      ...(resolveMention
        ? {
            resolveMention,
            renderMention: (name: string) => name,
          }
        : {}),
    };
  }

  /**
   * Roster lookup (`@姓名` / `@机器人名` → `open_id`) for outbound group mentions when enabled.
   */
  mentionResolver(state): ((name: string) => string | undefined) | undefined {
    const chatType = state?.trigger?.chatType ?? this.triggers?.get?.(state?.conversationKey)?.chatType;
    const chatId = state?.chatId;
    if (chatType === 'group' && chatId && this.config?.groupMentions !== false && typeof this.connection?.memberIdByName === 'function') {
      return (name: string) => this.connection.memberIdByName(chatId, name);
    }
    return undefined;
  }

  /**
   * Associate an outbound bot message ID (card, HITL prompt, image, file) with the current or latest
   * turn of a conversation so it will be cascaded on message recall.
   *
   * @param {string} conversationKey
   * @param {string} [messageId]
   */
  noteBotMessage(conversationKey, messageId) {
    if (!conversationKey || !messageId) return;
    this.rememberBotMessageId(messageId);
    const activeState = this.active.get(conversationKey) ?? this.closing.get(conversationKey);
    if (activeState?.botMessageIds) {
      activeState.botMessageIds.add(messageId);
    }
    const list = this.turnHistory.get(conversationKey);
    if (Array.isArray(list) && list.length > 0) {
      const target =
        (activeState?.trigger?.messageId &&
          list.find((item) => item.userMessageId === activeState.trigger.messageId)) ||
        list[list.length - 1];
      if (target) {
        target.botMessageIds.add(messageId);
        this.persistTurnHistory(conversationKey);
        return;
      }
    }
    if (activeState?.trigger?.messageId) {
      const entry = this.recordTurnEntry(conversationKey, {
        userMessageId: activeState.trigger.messageId,
        sessionId: activeState.sessionId,
        prompt: activeState.prompt,
        state: activeState,
      });
      entry?.botMessageIds?.add(messageId);
      this.persistTurnHistory(conversationKey);
    }
  }

  /**
   * Look up which conversation a recalled `messageId` belongs to.
   *
   * @param {string} messageId
   * @returns {string | undefined}
   */
  conversationForUserMessage(messageId) {
    if (!messageId) return undefined;
    const indexed = this.userMessageIndex.get(messageId);
    if (indexed) return indexed;
    for (const [convKey, list] of this.queuedTurnInputs.entries()) {
      if (Array.isArray(list) && list.some((item) => item?.trigger?.messageId === messageId)) {
        return convKey;
      }
    }
    for (const [convKey, list] of this.turnHistory.entries()) {
      if (
        Array.isArray(list) &&
        list.some((item) => item?.userMessageId === messageId || item?.aliasMessageIds?.has?.(messageId))
      ) {
        return convKey;
      }
    }
    for (const [convKey, state] of this.active.entries()) {
      if (state?.trigger?.messageId === messageId) return convKey;
    }
    return undefined;
  }

  /**
   * Immediately abort and discard the active/closing reply state for a conversation without writing
   * a terminal card (used when the turn itself is being recalled and its card deleted).
   *
   * @param {string} conversationKey
   * @returns {string[]} Bot message IDs collected from the discarded states.
   */
  abortAndDiscard(conversationKey) {
    const owner = this.bgOwners.get(conversationKey);
    this.bgOwners.delete(conversationKey);
    if (owner?.finished) this.refreshFinishedBg(owner);
    const collected = new Set<any>();
    const stopState = (state) => {
      if (!state) return;
      state.recalled = true;
      state.finished = true;
      state.finalizing = true;
      state.dirty = false;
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
      this.forgetLive(state);
      state.cot?.discard?.();
      if (state.messageId) collected.add(state.messageId);
      if (state.cotMessageId) collected.add(state.cotMessageId);
      if (state.botMessageIds) {
        for (const id of state.botMessageIds) collected.add(id);
      }
    };
    const activeState = this.active.get(conversationKey);
    if (activeState) {
      stopState(activeState);
      this.active.delete(conversationKey);
    }
    for (const [key, closingState] of [...this.closing.entries()]) {
      if (key === conversationKey || closingState?.conversationKey === conversationKey) {
        stopState(closingState);
        this.closing.delete(key);
      }
    }
    return [...collected];
  }

  /**
   * The message a conversation's next card should hang off.
   *
   * Exposed so the approval and question cards can be anchored the same way a reply card is: a card
   * that arrives as a reply to the message that caused it needs no sentence explaining what it is
   * about, and in a thread it stays in that thread.
   */
  triggerFor(conversationKey) {
    return this.active.get(conversationKey)?.trigger ?? this.triggers.get(conversationKey);
  }

  /** The chat behind a conversation key; chat ids contain no ':' so the split is safe. */
  chatIdOf(conversationKey) {
    const trigger = this.active.get(conversationKey)?.trigger ?? this.triggers.get(conversationKey);
    if (trigger) return trigger.chatId;
    const [chatId] = conversationKey.split(':');
    return chatId;
  }

  /** The prompt for this conversation's live card has just been handed to its engine. */
  noteAdmitted(conversationKey) {
    markLatency(this.active.get(conversationKey), 'admittedAt');
  }

  /** Whether this conversation already has a live card. */
  isActive(conversationKey) {
    return this.active.has(conversationKey);
  }

  /**
   * Whether this conversation has an active turn currently running on a live card.
   *
   * Dead adopted cards (from a previous process that never emitted frames) and idle cards whose
   * queued grace period is waiting with `turnsAhead === 0` are not considered running turns.
   */
  hasRunningTurn(conversationKey) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished || state.finalizing || state.stopping) return false;
    // Waiting on background tasks: no engine turn is running, so a new message starts its own.
    if (state.bgWait) return false;
    if (state.adoptedAt && !(state.adoptedFrames > 0) && !this.hasTurnInFlight(state)) return false;
    if (state.queuedGrace && (state.turnsAhead ?? 0) === 0 && !this.hasTurnInFlight(state)) return false;
    return true;
  }

  /**
   * Record a follow-up message that was queued behind a currently running turn so its own card
   * opens from zero with its own trigger, prompt, and attachments as soon as its `turn/start` fires.
   *
   * @param {string} conversationKey
   * @param {{requestId?: string, sessionId?: string, prompt?: string}} [input]
   */
  enqueueQueuedTurn(conversationKey, { requestId, sessionId, prompt }: any = {}) {
    if (!conversationKey) return;
    const trigger = this.triggers.get(conversationKey);
    const pending = this.pendingAttachments.get(conversationKey);
    const attachments =
      pending && trigger && pending.messageId === trigger.messageId ? pending : undefined;
    if (attachments) this.pendingAttachments.delete(conversationKey);
    let list = this.queuedTurnInputs.get(conversationKey);
    if (!list) {
      list = [];
      this.queuedTurnInputs.set(conversationKey, list);
    }
    list.push({
      requestId,
      sessionId,
      prompt: prompt || trigger?.text,
      trigger: trigger ? { ...trigger } : undefined,
      attachments,
    });
  }

  /** Remove a queued turn input when the user deletes it from the queue panel. */
  dropQueuedTurn(conversationKey, itemId) {
    if (!conversationKey) return;
    const list = this.queuedTurnInputs.get(conversationKey);
    if (!Array.isArray(list) || list.length === 0) return;
    if (!itemId) {
      list.shift();
    } else {
      const idx = list.findIndex((entry) => entry?.requestId === itemId);
      if (idx >= 0) list.splice(idx, 1);
    }
    if (list.length === 0) this.queuedTurnInputs.delete(conversationKey);
  }

  /** Update a queued turn's prompt text when the user edits it in the queue panel. */
  updateQueuedTurnPrompt(conversationKey, itemId, editedText) {
    if (!conversationKey || !editedText) return;
    const list = this.queuedTurnInputs.get(conversationKey);
    if (!Array.isArray(list) || list.length === 0) return;
    const target = itemId ? list.find((entry) => entry?.requestId === itemId) : list[0];
    if (target) {
      target.prompt = editedText;
      if (target.trigger) target.trigger = { ...target.trigger, text: editedText };
    }
  }

  /**
   * Close the conversation's live card because **the conversation itself moved on**.
   *
   * `/new`, `/resume` and archiving all repoint a conversation at a different session, and the card
   * left on screen belongs to the one it just walked away from. Relying on the retired turn's
   * `turn/end` to close it does not work: a card that superseded another one tolerates one turn end
   * (`turnsAhead`), so the retirement was absorbed as "the turn I was waiting behind ended" and the
   * card went on ticking — the report "切 /new 之后旧卡片还在更新，时间还在变". A finalize without
   * `turnEnd` is never tolerated, which is what makes this the one path that always closes it.
   *
   * @param {string} conversationKey
   * @param {{reason?: string}} [options] The outcome the card shows; `aborted` renders 「已停止生成」.
   * @returns {boolean} Whether a card was closed.
   */
  retire(conversationKey, { reason = 'aborted' }: any = {}) {
    this.queuedTurnInputs.delete(conversationKey);
    const state = this.active.get(conversationKey);
    if (!state) return false;
    // **A prompt left in the slot would be a button that no longer answers.** The wait behind it is
    // released with the turn this retirement aborts — see `HitlBridge` — but the harness's abort
    // reaches the bridge a moment later, by which time this card is closed and the settle has nowhere
    // to land. So the slot is settled here, on the card that still exists, and the terminal write
    // carries the trace instead of the controls (`finalizeActions` repairs it from `hitlFrame`).
    if (state.hitl?.onCard) this.queueHitl(state, hitlInline(hitlRetiredElements()));
    // Always recorded, not debug-gated: "the card kept updating after I switched conversations" is a
    // report with no other evidence on this side — the card simply stopped at some point.
    this.trail.recordAlways?.('card.retired', { conversationKey, reason });
    this.finalize(conversationKey, { reason });
    return true;
  }

  /** The accumulated answer text, used to decide whether a terminal update is needed. */
  currentText(conversationKey) {
    return this.active.get(conversationKey)?.answer ?? '';
  }

  /** Update every live card for this session when the Host emits `session/title`. */
  noteSessionTitle(sessionId, title) {
    if (!sessionId || this.disposed) return 0;
    const next = visibleSessionTitle(title, sessionId);
    let changed = 0;
    for (const state of this.active.values()) {
      if (state?.sessionId !== sessionId || state.finished || state.finalizing) continue;
      if (state.sessionTitle === next) continue;
      state.sessionTitle = next;
      state.sessionTitleVersion = (state.sessionTitleVersion ?? 0) + 1;
      dirty(this, state);
      changed += 1;
    }
    return changed;
  }

  /** Sync answer/thinking summary onto the persisted turn ledger so quoting survives hot reloads. */
  syncTurnHistoryOutcome(state) {
    const convKey = state?.conversationKey;
    if (!convKey) return;
    const list = this.turnHistory.get(convKey);
    if (!Array.isArray(list) || list.length === 0) return;
    const userMsgId = state?.trigger?.messageId;
    const target =
      (userMsgId && list.find((item) => item.userMessageId === userMsgId)) ||
      list.find(
        (item) =>
          (state?.messageId && item.botMessageIds?.has?.(state.messageId)) ||
          (state?.cotMessageId && item.botMessageIds?.has?.(state.cotMessageId)),
      ) ||
      list[list.length - 1];
    if (!target) return;
    let changed = false;
    if (state?.messageId && target.cardMessageId !== state.messageId) {
      target.cardMessageId = state.messageId;
      target.botMessageIds?.add?.(state.messageId);
      this.rememberBotMessageId(state.messageId);
      changed = true;
    }
    if (state?.cotMessageId && target.cotMessageId !== state.cotMessageId) {
      target.cotMessageId = state.cotMessageId;
      target.botMessageIds?.add?.(state.cotMessageId);
      this.rememberBotMessageId(state.cotMessageId);
      changed = true;
    }
    const answerText = state?.answer?.trim() ? String(state.answer).trim().slice(0, 1200) : '';
    if (answerText && target.answer !== answerText) {
      target.answer = answerText;
      changed = true;
    }
    const rawThinking = String(state?.thinkingText ?? '').replace(/\s+/g, ' ').trim();
    const thinkingSummary = rawThinking ? rawThinking.slice(0, 600) : '';
    if (thinkingSummary && target.thinkingSummary !== thinkingSummary) {
      target.thinkingSummary = thinkingSummary;
      changed = true;
    }
    if (changed) this.persistTurnHistory(convKey);
  }

  /** Record a native CoT message's associated answer and thinking summary so quoting or `/pin` resolves real context. */
  rememberCotTurn(state) {
    const cotMessageId = state?.cotMessageId;
    if (cotMessageId) {
      const prev = this.cotMessages.get(cotMessageId);
      const answerText = state?.answer?.trim() ? String(state.answer).trim().slice(0, 1200) : prev?.answer;
      const rawThinking = String(state?.thinkingText ?? '').replace(/\s+/g, ' ').trim();
      const thinkingSummary = rawThinking ? rawThinking.slice(0, 600) : prev?.thinkingSummary;
      this.cotMessages.delete(cotMessageId);
      this.cotMessages.set(cotMessageId, {
        conversationKey: state?.conversationKey ?? prev?.conversationKey,
        sessionId: state?.sessionId ?? prev?.sessionId,
        cardMessageId: state?.messageId ?? prev?.cardMessageId,
        ...(answerText ? { answer: answerText } : {}),
        ...(thinkingSummary ? { thinkingSummary } : {}),
      });
      while (this.cotMessages.size > CARD_STORE_LIMIT) {
        const oldest = this.cotMessages.keys().next().value;
        this.cotMessages.delete(oldest);
      }
    }
    this.syncTurnHistoryOutcome(state);
  }

  /** Remember a card so a later click can update it. */
  rememberCard(cardId, card, state) {
    if (!cardId) return;
    this.cards.delete(cardId);
    this.cards.set(cardId, {
      card,
      prompt: state?.prompt,
      sessionId: state?.sessionId,
      conversationKey: state?.conversationKey,
      messageId: state?.messageId,
      cotMessageId: state?.cotMessageId,
      answer: state?.answer ? String(state.answer).slice(0, 1200) : undefined,
      // The state itself, so a chat-wide feed-pin change can reach a finished card's button after
      // the turn left `active` and `closing`. Bounded with the store; never serialized.
      state,
    });
    while (this.cards.size > CARD_STORE_LIMIT) {
      const oldest = this.cards.keys().next().value;
      this.cards.delete(oldest);
    }
    this.rememberCotTurn(state);
  }

  /**
   * Look up the answer or thinking summary of a reply card or native CoT message by its Feishu `messageId`.
   *
   * When a user quotes a reply card or a native `message_cot` bubble in Feishu, `im/v1/messages/:id`
   * only sees a card envelope or the placeholder `"Completed"`. Reading from active/closing/remembered
   * stores (including persisted `turnHistory` across reloads) yields the exact conclusion or thinking context.
   *
   * @param {string} [messageId]
   * @returns {string | undefined}
   */
  answerForMessage(messageId) {
    if (!messageId) return undefined;
    // Thinking is offered only when the turn has no answer yet, and it is labelled: a reader (or a
    // peer agent quoting this card) must not take reasoning for the conclusion.
    const thinking = (text) => (text ? `${THINKING_QUOTE_LABEL}\n${text}` : undefined);
    for (const state of [...this.active.values(), ...this.closing.values()]) {
      if (state?.messageId === messageId && state.answer?.trim()) return state.answer;
      if (state?.cotMessageId === messageId) {
        const text = state.answer?.trim() || thinking(state.thinkingText?.trim());
        if (text) return text;
      }
    }
    for (const entry of this.cards.values()) {
      if ((entry?.messageId === messageId || entry?.cotMessageId === messageId) && entry.answer) {
        return entry.answer;
      }
    }
    const cotEntry = this.cotMessages.get(messageId);
    if (cotEntry && (cotEntry.answer || cotEntry.thinkingSummary)) {
      return cotEntry.answer || thinking(cotEntry.thinkingSummary);
    }
    for (const list of this.turnHistory.values()) {
      if (!Array.isArray(list)) continue;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const item = list[i];
        if (
          item &&
          (item.cardMessageId === messageId ||
            item.cotMessageId === messageId ||
            item.botMessageIds?.has?.(messageId))
        ) {
          const text = item.answer || thinking(item.thinkingSummary);
          if (text) return text;
        }
      }
    }
    return undefined;
  }

  /** Resolve the companion answer card `messageId` for a native CoT `messageId`, when one exists. */
  cardMessageForCot(messageId) {
    if (!messageId) return undefined;
    for (const state of [...this.active.values(), ...this.closing.values()]) {
      if (state?.cotMessageId === messageId && state.messageId) return state.messageId;
    }
    for (const entry of this.cards.values()) {
      if (entry?.cotMessageId === messageId && entry.messageId) return entry.messageId;
    }
    const fromMem = this.cotMessages.get(messageId)?.cardMessageId;
    if (fromMem) return fromMem;
    for (const list of this.turnHistory.values()) {
      if (!Array.isArray(list)) continue;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const item = list[i];
        if (item?.cotMessageId === messageId && item.cardMessageId) {
          return item.cardMessageId;
        }
      }
    }
    return undefined;
  }

  /**
   * Look up the latest remembered reply card for a conversation.
   *
   * @param {string} [conversationKey]
   * @returns {{messageId?: string, answer?: string, sessionId?: string} | undefined}
   */
  lastCardFor(conversationKey) {
    if (!conversationKey) return undefined;
    let found;
    for (const entry of this.cards.values()) {
      if (entry?.conversationKey === conversationKey && (entry.messageId || entry.answer)) {
        found = entry;
      }
    }
    if (found) return found;
    for (const [cotMsgId, cotEntry] of this.cotMessages.entries()) {
      if (cotEntry?.conversationKey === conversationKey && (cotEntry.answer || cotEntry.thinkingSummary)) {
        found = {
          messageId: cotEntry.cardMessageId || cotMsgId,
          answer: cotEntry.answer || cotEntry.thinkingSummary,
          sessionId: cotEntry.sessionId,
        };
      }
    }
    return found;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────────

  /** Whether native Feishu `message_cot` streaming is available for this reply manager. */
  canUseCot() {
    return Boolean(
      this.config?.streaming !== false &&
        typeof this.openApi?.createMessageCot === 'function' &&
        typeof this.openApi?.writeMessageCot === 'function',
    );
  }

  /** Whether this conversation currently has an active native CoT stream running. */
  hasLiveCot(conversationKey) {
    const state = this.active.get(conversationKey);
    return Boolean(state && !state.finished && !state.finalizing && state.cot && !state.cot.broken && !state.cot.finished);
  }

  /**
   * Seal any pre-question explanation card above an upcoming standalone HITL card in CoT mode,
   * then reset the state's card handle so the post-HITL final answer opens a fresh card *below* the prompt.
   */
  async sealCardBeforeHitl(conversationKey): Promise<boolean> {
    const state = this.active.get(conversationKey);
    if (!state || state.finished || state.finalizing || !state.cot) return false;
    if (state.cotCardOpenTimer) {
      clearTimeout(state.cotCardOpenTimer);
      state.cotCardOpenTimer = undefined;
    }
    const prose = String(state.answer ?? '').trim();
    if (!prose && !state.cardId && !state.opening) {
      state.cotDeferredCard = true;
      return false;
    }

    if (state.opening && state.openPromise) {
      await Promise.resolve(state.openPromise).catch(() => {});
    }

    if (state.cardId) {
      await this.settlePump(state, 1_500);
      if (state.bgTasksState !== 'absent') await this.dropElement(state, BG_TASKS_ELEMENT_ID);
      await this.cardkit
        .batchUpdate(
          state.cardId,
          [{ action: 'delete_elements', params: { element_ids: [PROGRESS_ELEMENT_ID] } }],
          seq(this, state),
        )
        .catch(() => {});
      await this.cardkit
        .finishStreaming(state.cardId, seq(this, state), headUnits(prose, 60) || '说明')
        .catch(() => {});
      this.rememberCard(state.cardId, undefined, state);
    } else if (prose && !state.plainReply && !state.cardFailed && this.cardkit?.ready !== false) {
      const rendered = boundAnswer(sanitizeFeishuCardMarkdown(state.answer, this.answerOptions(state)));
      const card = finalizedCard({
        ...viewOf(state),
        prefaceOnly: true,
        cotDelivered: true,
        changes: undefined,
        answer: rendered,
        running: false,
        outcome: 'success',
        summaryText: headUnits(rendered.trim(), 60) || '说明',
        tail: [],
      });
      try {
        const handle = await this.cardkit.open(
          card,
          state.chatId,
          this.replyRouting(state.trigger ?? this.triggers.get(conversationKey)),
        );
        if (handle?.messageId) {
          state.botMessageIds?.add?.(handle.messageId);
          this.noteBotMessage(conversationKey, handle.messageId);
        }
        if (handle?.cardId) {
          this.rememberCard(handle.cardId, card, { ...state, messageId: handle.messageId });
        }
      } catch (error) {
        this.log.debug('could not open pre-HITL preface card', {
          conversationKey,
          error: String(error?.message ?? error),
        });
      }
    }

    // Reset card slots so post-HITL output opens a fresh answer card below the HITL interaction.
    state.cardEpoch = (state.cardEpoch ?? 0) + 1;
    state.opening = false;
    state.openPromise = undefined;
    state.cardId = undefined;
    state.messageId = undefined;
    state.cotDeferredCard = true;
    state.sequence = 0;
    state.sequenceJump = 0;
    state.sequenceJumps = 0;
    state.answer = '';
    state.carriedAnswerLength = 0;
    state.renderedAnswer = undefined;
    state.answerBreakPending = false;
    state.answerOverflow = 0;
    state.overflowParts = undefined;
    state.answerState = 'absent';
    state.contextState = 'absent';
    state.codeState = 'absent';
    state.goalState = 'absent';
    state.queueState = 'absent';
    state.ringState = 'absent';
    state.bgTasksState = 'absent';
    state.hitl = undefined;
    state.hitlExtras = [];
    state.pushed = {};
    this.rememberLive(state);
    return true;
  }

  /** Seal any stale CoT handles dropped by `live-cards.json` (`> ADOPTABLE_MS`) on boot so they never stay stuck on RUNNING. */
  reapExpiredCots(expired: Array<{ conversationKey?: string; cotId?: string; cotMessageId?: string }>) {
    if (!Array.isArray(expired) || expired.length === 0 || typeof this.openApi?.completeMessageCot !== 'function') {
      return;
    }
    for (const item of expired) {
      if (!item?.cotId || !item?.cotMessageId) continue;
      const cot = new FeishuLiveCot({
        openApi: this.openApi,
        chatId: this.chatIdOf(item.conversationKey || ''),
        adoptedHandle: { cotId: item.cotId, messageId: item.cotMessageId },
        flushMs: 0,
        log: this.log,
      });
      cot.start();
      void cot
        .finish({ outcome: 'detached', elapsedMs: 0, hasAnswer: false })
        .then(() => {
          this.log.info('reaped expired orphaned CoT handle from previous process', {
            conversationKey: item.conversationKey,
            cotId: item.cotId,
          });
        })
        .catch(() => {});
    }
  }

  /** Start (or adopt) a native `message_cot` surface for one turn state. */
  startCotForState(state, trigger, adoptedHandle?: { cotId: string; messageId: string }) {
    if (!state || !this.canUseCot()) return undefined;
    const routing = this.replyRouting(trigger);
    const initialSpinnerKey = state.spinnerKey ?? this.spinner?.key;
    const cot = new FeishuLiveCot({
      openApi: this.openApi,
      chatId: state.chatId,
      replyTo: routing.replyTo,
      inThread: routing.replyInThread === true,
      cwd: state.cwd,
      spinnerKey: initialSpinnerKey,
      adoptedHandle,
      flushMs: this.pushIntervalMs <= 20 ? 0 : 140,
      translateThinking: this.config?.translateThinking === true,
      log: this.log,
      onOpened: (handle) => {
        state.cotId = handle.cotId;
        state.cotMessageId = handle.messageId;
        markLatency(state, 'feedbackAt');
        this.rememberCotTurn(state);
        if (handle.messageId) {
          state.botMessageIds?.add?.(handle.messageId);
          this.noteBotMessage(state.conversationKey, handle.messageId);
        }
        if (state.recalled) {
          cot.discard();
          if (handle.messageId && this.openApi?.deleteMessage) {
            void this.openApi.deleteMessage(handle.messageId).catch(() => {});
          }
          return;
        }
        this.trail.record('cot.open', {
          conversationKey: state.conversationKey,
          cotId: handle.cotId,
          messageId: handle.messageId,
        });
        this.rememberLive(state);
      },
      onFailure: (error) => {
        this.log.warn('native message_cot failed; falling back to streaming reply card', {
          conversationKey: state.conversationKey,
          cotId: state.cotId,
          error: String(error?.message ?? error),
        });
        this.trail.recordFailure?.('cot.failed', {
          conversationKey: state.conversationKey,
          cotId: state.cotId,
          error: String(error?.message ?? error),
        });
        // Clear state.cot ONLY when createMessageCot itself failed (no handle opened).
        // When a handle already exists in the chat, KEEP state.cot attached so finish() still calls completeMessageCot!
        if (state.cot === cot && !cot.handle) {
          state.cot = undefined;
        }
        if (state.cotDeferredCard && !state.cardId && !state.opening && !state.finished && !state.finalizing) {
          this.ensureAnswerCardOpen(state);
        }
      },
      onCompleteFailed: (error, handle) => {
        this.trail.recordFailure?.('cot.complete-failed', {
          conversationKey: state.conversationKey,
          cotId: handle?.cotId ?? state.cotId,
          error: String(error?.message ?? error),
        });
      },
      onCompleted: (summary) => {
        this.log.info('cot settled', {
          conversationKey: state.conversationKey,
          cotId: summary.cotId,
          outcome: summary.outcome,
          completedOk: summary.completedOk,
          ...(summary.recalled ? { recalled: true } : {}),
          thoughts: summary.thoughtCount,
          tools: summary.toolCount,
          events: summary.emittedEvents,
          bytes: summary.emittedBytes,
          degraded: summary.degraded,
          elapsedMs: summary.elapsedMs,
        });
        this.trail.recordAlways?.('cot.completed', {
          conversationKey: state.conversationKey,
          cotId: summary.cotId,
          outcome: summary.outcome,
          completedOk: summary.completedOk,
          ...(summary.recalled ? { recalled: true } : {}),
          thoughts: summary.thoughtCount,
          tools: summary.toolCount,
          events: summary.emittedEvents,
          bytes: summary.emittedBytes,
          degraded: summary.degraded,
        });
      },
    });
    state.cot = cot;
    if (!initialSpinnerKey && typeof this.spinner?.imageKey === 'function') {
      void Promise.resolve(this.spinner.imageKey())
        .then((key) => {
          if (key) {
            state.spinnerKey = key;
            if (state.cot === cot) cot.setSpinnerKey?.(key);
          }
        })
        .catch(() => {});
    }
    cot.start();
    return cot;
  }

  /** Promote a deferred answer card onto the screen once substantial final prose or controls arrive. */
  ensureAnswerCardOpen(state) {
    if (state?.cotCardOpenTimer) {
      clearTimeout(state.cotCardOpenTimer);
      state.cotCardOpenTimer = undefined;
    }
    if (
      !state ||
      !state.cotDeferredCard ||
      state.cardId ||
      state.opening ||
      state.finished ||
      state.finalizing ||
      state.plainReply
    ) {
      return;
    }
    state.cotDeferredCard = false;
    if (!this.cardkit.ready) {
      state.cardFailed = '没有可用的卡片连接';
      return;
    }
    state.opening = true;
    const p = this.open(state, state.trigger ?? this.triggers.get(state.conversationKey)).catch((error) => {
      state.cardFailed = String(error?.message ?? error);
      this.log.error('opening the reply card threw', {
        conversationKey: state.conversationKey,
        error: String(error?.message ?? error),
      });
    });
    state.openPromise = p;
    return p;
  }

  /**
   * Ensure a live card exists for a conversation, opening one if needed.
   *
   * Called both for an inbound message (immediate feedback, before the turn starts) and for a
   * `turn/start` (a queued message whose turn begins later than its own card).
   *
   * @param {{ conversationKey: string, sessionId: string, cwd?: string }} input
   */
  ensure({ conversationKey, sessionId, cwd }: any) {
    if (this.disposed) return undefined;
    const existing = this.active.get(conversationKey);
    if (existing) {
      if (cwd && !existing.cwd) {
        existing.cwd = cwd;
        existing.cot?.setCwd?.(cwd);
        if (!existing.workspace) {
          const base = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
          if (base) {
            existing.workspace = base;
            if (existing.cardId && !existing.finished && !existing.finalizing) dirty(this, existing);
          }
        }
      }
      return existing;
    }

    this.router?.rememberBinding?.(sessionId, conversationKey);

    const state = this.newState({ conversationKey, sessionId, cwd });

    // **The settings page's 「流式回复卡片」 switch.** Off means one plain message at the end of the
    // turn — the same delivery a missing card connection falls back to, minus the apology.
    if (this.config?.streaming === false) {
      state.plainReply = true;
      return state;
    }

    const trigger = state.trigger ?? this.triggers.get(conversationKey);
    if (this.canUseCot()) {
      state.cotDeferredCard = true;
      this.startCotForState(state, trigger);
      if (state.bgTasks.length) this.ensureAnswerCardOpen(state);
      return state;
    }

    if (!this.cardkit.ready) {
      // The connection is gone (or never came up). The state above still owns the turn, and
      // `cardFailed` is what makes `finish` deliver it as a plain message instead of losing it.
      this.log.warn('no live card connection; the turn will be delivered as a message', {
        conversationKey,
      });
      this.trail.recordFailure?.('card.skipped', {
        conversationKey,
        sessionId,
        reason: 'no live connection',
      });
      state.cardFailed = '没有可用的卡片连接';
      return state;
    }

    state.opening = true;
    const p = this.open(state, trigger).catch((error) => {
      state.cardFailed = String(error?.message ?? error);
      this.log.error('opening the reply card threw', {
        conversationKey,
        error: String(error?.message ?? error),
      });
    });
    state.openPromise = p;
    return state;
  }

  /**
   * Build one reply state and take ownership of its conversation.
   *
   * Separate from {@link ensure} because a card can also be **adopted** rather than opened: after a
   * plugin reload the card is already in the chat, and the state that continues it must be built
   * without creating another one.
   *
   * @param {{conversationKey: string, sessionId: string, cwd?: string}} input
   * @returns {ReplyState}
   */
  newState({ conversationKey, sessionId, cwd }: any) {
    replySeq += 1;
    const queuedList = this.queuedTurnInputs.get(conversationKey);
    const queued = Array.isArray(queuedList) && queuedList.length > 0 ? queuedList.shift() : undefined;
    if (queuedList && queuedList.length === 0) {
      this.queuedTurnInputs.delete(conversationKey);
    }
    const trigger = queued?.trigger ?? this.triggers.get(conversationKey);
    if (queued?.trigger) {
      this.triggers.delete(conversationKey);
      this.triggers.set(conversationKey, { ...queued.trigger });
    }
    // Claimed by message id, not by arrival: the pending entry and the trigger must describe the
    // same message, or a queued question's card would adopt whichever images were noted last.
    const pending = this.pendingAttachments.get(conversationKey);
    const attachments =
      queued?.attachments ??
      (pending && trigger && pending.messageId === trigger.messageId ? pending : undefined);
    if (!queued?.attachments && attachments) this.pendingAttachments.delete(conversationKey);

    const state = createReplyState({
      id: `r${replySeq}`,
      conversationKey,
      sessionId,
      chatId: trigger?.chatId ?? this.chatIdOf(conversationKey),
      spinnerKey: this.spinner?.key,
      prompt: queued?.prompt ?? trigger?.text,
      attachments,
      model: this.models.get(conversationKey),
      config: this.config,
      clientType: trigger?.clientType,
    });
    // Only the newest card owns live session work. Older cards must not keep a frozen spinner.
    const previous = this.bgOwners.get(conversationKey);
    state.bgTasks = this.runningBgTasks(sessionId, previous);
    this.bgOwners.delete(conversationKey);
    this.bgOwners.set(conversationKey, state);
    if (previous) this.refreshFinishedBg(previous);
    if (this.bgOwners.size > CARD_STORE_LIMIT) {
      for (const [key, owner] of this.bgOwners) {
        if (!this.active.has(key) && !owner.bgTasks.some(isBgTaskRunning)) {
          this.bgOwners.delete(key);
          break;
        }
      }
    }
    // The pin button opens in the state its viewer actually left behind: a durable manual decision
    // first (it survives restarts by design), else whatever badge this process set for the sender.
    const pinUser = trigger?.senderId;
    state.feedPinned =
      typeof pinUser === 'string' && this.feedPins?.isManual(state.chatId, pinUser)
        ? this.feedPins.isPinned(state.chatId, pinUser)
        : this.feedPinned.has(`${state.chatId}|${pinUser}`);
    if (cwd) {
      state.cwd = cwd;
      if (!state.workspace) {
        const cleanCwd = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
        const base = cleanCwd.split('/').pop();
        if (base) state.workspace = base;
      }
    }
    if (queued?.requestId) state.wakingRequestId = queued.requestId;
    this.resolveStateCwd(state);
    state.trigger = trigger ? { ...trigger } : undefined;
    if (trigger?.messageId) {
      this.recordTurnEntry(conversationKey, {
        userMessageId: trigger.messageId,
        requestId: queued?.requestId,
        sessionId,
        prompt: state.prompt,
        state,
      });
    }

    this.active.set(conversationKey, state);

    this.armValve(state);

    // A heartbeat, and the single cheapest thing that stops a card looking dead.
    //
    // A long tool call — a test suite, a build, an install — produces no events for minutes. The card
    // then shows whatever it last said, with an elapsed time frozen at the moment work began, and the
    // reader concludes it has hung. The elapsed counter only moves when the card is rewritten, so
    // something has to.
    state.heartbeat = setInterval(() => {
      if (state.finished || this.disposed) return;
      // Skip idle card ticks while the answer card is intentionally deferred behind native CoT.
      if (state.cotDeferredCard && !state.cardId) return;
      // Elapsed text is clock-derived, not a new application state revision. Keeping this write on
      // the existing revision also prevents a heartbeat from retrying an identical permanent refusal.
      state.dirty = true;
      arm(this, state);
    }, this.heartbeatMs);
    state.heartbeat.unref?.();

    return state;
  }

  /**
   * Arm the safety valve: close a card that has stopped making progress.
   *
   * The valve exists for the turn whose `turn/end` never arrives — a missed event, a Harness that went
   * away, a request nobody will ever answer — so the reader is not left with a card that looks live
   * forever. It is **re-armed by progress, not by the clock** ({@link touch}), because "no turn end for
   * thirty minutes" and "a turn that is still working" are not the same thing: without this, any turn
   * longer than half an hour had its card closed mid-sentence, the rest of the answer was dropped on
   * the floor (there is no live state left to append to), and the terminal card said **已完成** —
   * measured on this channel's own trail, where a card adopted at 19:49:48 stopped dead at 20:19:49
   * with its turn still stuck for another hour.
   */
  armValve(state, now = Date.now()) {
    if (state.timer) clearTimeout(state.timer);
    state.valveAt = now;
    state.timer = setTimeout(() => {
      if (state.finished || this.disposed || this.active.get(state.conversationKey) !== state) return;
      // If a silent long-running tool (e.g. a 45-minute test suite or build) is still legitimately active
      // inside a live engine subprocess, extend the valve instead of killing the turn mid-flight.
      const engineTurnAlive = Boolean(
        state.sessionId &&
          (this.isSessionTurnActive?.(state.sessionId) || this.hasTurnInFlight(state)) &&
          Date.now() - (state.startedAt ?? now) < 3 * 60 * 60_000,
      );
      if (engineTurnAlive) {
        this.armValve(state, Date.now());
        return;
      }
      this.log.warn('reply card saw no turn end and no progress; closing it', {
        conversationKey: state.conversationKey,
        sessionId: state.sessionId,
      });
      if (state.sessionId && this.router?.controller?.cancel) {
        try {
          void Promise.resolve(this.router.controller.cancel({ sessionId: state.sessionId })).catch(() => {});
        } catch {}
      }
      this.finalize(state.conversationKey, { reason: 'timeout' });
    }, REPLY_MAX_MS);
    state.timer.unref?.();
  }

  /**
   * Push the valve back while the turn is visibly working.
   *
   * Called from the paths that mean *something happened*: text arriving, reasoning arriving, a tool
   * starting or finishing, a plan, a round of human-in-the-loop. **Deliberately not from the
   * heartbeat**, which is the card's own liveness rather than the turn's — a stuck turn heartbeats
   * exactly like a busy one, and refreshing there would mean the valve could never fire at all.
   *
   * Throttled, because a per-token re-arm would be one timer per delta for no gain: the deadline only
   * has to move once it has moved enough to matter.
   */
  touch(state) {
    if (!state || state.finished || this.disposed) return;
    // **Any data-bearing event is also an adopted card's frame.** The grace below is stood down by
    // hearing from the Harness at all, and reasoning/status deltas are exactly that: a model that is
    // thinking or emitting a tool call is a turn that is running, even between tool results.
    if (state.adoptedAt) state.adoptedFrames += 1;
    if (!state.timer) return;
    const now = Date.now();
    if (now - (state.valveAt ?? 0) < VALVE_REFRESH_MS) return;
    this.armValve(state, now);
  }

  /**
   * Take over the cards a previous instance of this plugin was streaming into.
   *
   * **A reload is the one restart this channel cannot avoid.** Editing a file, toggling a setting or
   * updating the plugin disposes and re-applies it while a turn is running, and every in-memory reply
   * state goes with it. The next frame then found no card, opened a fresh placeholder, and the answer
   * that had already streamed stayed behind in the abandoned one: one turn left two or three cards in
   * the chat, none of them complete. Adopting the recorded card continues in place — the same message
   * in the same position, with the text it already carries.
   *
   * @param {Array<object>} entries Records from `lib/bridge/live.js`, newest first.
   * @returns {number} How many cards were adopted.
   */
  adopt(entries) {
    if (this.disposed) return 0;
    let adopted = 0;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const conversationKey = entry?.conversationKey;
      const hasCard = Boolean(entry?.cardId && entry?.messageId);
      const hasCot = Boolean(entry?.cotId && entry?.cotMessageId);
      if (!conversationKey || (!hasCard && !hasCot)) continue;
      if (this.active.has(conversationKey)) continue;
      // Adopted cards continue a turn this process has never seen, so the frames that keep it alive
      // are the only proof it is still running; without any, it is closed by {@link armAdoptedGrace}.
      const state = this.newState({
        conversationKey,
        sessionId: entry.sessionId,
        cwd: boundedText(entry.cwd, LIVE_CONTEXT_LIMIT),
      });
      if (hasCard) {
        state.cardId = entry.cardId;
        state.messageId = entry.messageId;
      }
      if (entry.clientType && !state.clientType) state.clientType = entry.clientType;
      state.workspace = boundedText(entry.workspace, LIVE_CONTEXT_LIMIT);
      // The branch the previous instance resolved rides along: an adopted card has its env line back
      // without waiting for a `git` spawn, and enrichment tops the icon keys up.
      if (entry.branch) state.branch = boundedText(entry.branch, 64);
      if (entry.workRoot) state.workRoot = boundedText(entry.workRoot, LIVE_CONTEXT_LIMIT);
      if (entry.worktree === true) state.worktree = true;
      // The whole worked-in set rides along, not just the last place: a reload mid-turn must keep
      // every repository this turn already touched.
      if (Array.isArray(entry.envPlaces)) {
        state.envPlaces = entry.envPlaces
          .filter((place: any) => place && typeof place.root === 'string')
          .slice(-8)
          .map((place: any) => ({
            root: boundedText(place.root, LIVE_CONTEXT_LIMIT),
            branch: boundedText(place.branch, 64),
            worktree: place.worktree === true,
            ...(typeof place.superproject === 'string'
              ? { superproject: boundedText(place.superproject, LIVE_CONTEXT_LIMIT) }
              : {}),
            ...(typeof place.superBranch === 'string' ? { superBranch: boundedText(place.superBranch, 64) } : {}),
          }));
      }
      if (typeof entry.envSessionRoot === 'string') {
        state.envSessionRoot = boundedText(entry.envSessionRoot, LIVE_CONTEXT_LIMIT);
      }
      if (typeof entry.envRecentRoot === 'string' && entry.envRecentRoot) {
        state.envRecentRoot = boundedText(entry.envRecentRoot, LIVE_CONTEXT_LIMIT);
      }
      // The last worked-in directory rides along too: the successor's carry-over map starts empty,
      // and without this the next turn after a reload would forget where the previous one worked.
      const lastWorked = state.envRecentRoot || (typeof entry.envProbeDir === 'string' ? entry.envProbeDir : '');
      if (lastWorked && entry.sessionId) {
        state.envProbeDir = boundedText(lastWorked, LIVE_CONTEXT_LIMIT);
        if (!this.envProbes) this.envProbes = new Map();
        this.envProbes.set(entry.sessionId, state.envProbeDir);
      }
      state.sessionTitle = visibleSessionTitle(entry.sessionTitle, entry.sessionId);
      state.mode = sessionModeOf(this.router?.ctx?.engineHub, entry.sessionId);
      this.noteEnvLine(state);
      const adoptedContext = contextElement(state);
      if (hasCard && entry.contextOnCard === true && adoptedContext) {
        state.contextState = 'present';
        state.pushed['context'] = JSON.stringify(adoptedContext);
      }
      if (entry.messageId) this.rememberBotMessageId(entry.messageId);
      if (Array.isArray(entry.botMessageIds)) {
        for (const bid of entry.botMessageIds) {
          if (typeof bid === 'string' && bid.trim()) {
            state.botMessageIds.add(bid.trim());
            this.rememberBotMessageId(bid.trim());
          }
        }
      }
      if (state.messageId) state.botMessageIds.add(state.messageId);
      if (entry.trigger && typeof entry.trigger === 'object') {
        state.trigger = entry.trigger;
      }
      if (typeof entry.prompt === 'string' && entry.prompt && !state.prompt) {
        state.prompt = entry.prompt;
      }
      if (hasCot) {
        state.cotId = entry.cotId;
        state.cotMessageId = entry.cotMessageId;
        state.botMessageIds.add(entry.cotMessageId);
        this.rememberBotMessageId(entry.cotMessageId);
        if (this.canUseCot()) {
          this.startCotForState(state, state.trigger, {
            cotId: entry.cotId,
            messageId: entry.cotMessageId,
          });
        }
        if (!hasCard) state.cotDeferredCard = true;
      }
      if (state.trigger?.messageId) {
        this.recordTurnEntry(conversationKey, {
          userMessageId: state.trigger.messageId,
          sessionId: state.sessionId,
          prompt: state.prompt,
          state,
        });
      }
      state.sequence = (Number(entry.sequence) || 0) + ADOPT_SEQUENCE_MARGIN;
      state.answer = typeof entry.answer === 'string' ? entry.answer : '';
      state.tools = Array.isArray(entry.tools) ? entry.tools : [];
      state.todos = Array.isArray(entry.todos) ? entry.todos : [];
      state.thoughts = Array.isArray(entry.thoughts) ? entry.thoughts : [];
      state.interactions = Array.isArray(entry.interactions) ? entry.interactions : [];
      state.activeTodo = Number.isFinite(entry.activeTodo) ? entry.activeTodo : -1;
      state.answerState = hasCard && state.answer ? 'present' : 'absent';
      state.panelState = 'absent';
      this.rebuildDetail(state);
      if (hasCard && state.answer) state.pushed[ANSWER_ELEMENT_ID] = state.answer;
      // `present` rather than `uncertain`: with its data restored the next frame either patches the
      // block or drops it, and a block that is in fact gone is re-inserted by the missing-element reset.
      if (entry.goalOnCard === true) {
        state.goal = entry.goal && typeof entry.goal === 'object' ? entry.goal : undefined;
        state.goalState = 'present';
      }
      if (entry.queueOnCard === true) {
        state.queue = Array.isArray(entry.queue) ? entry.queue : [];
        state.queueState = 'present';
      }
      // The progress bar is derived from the restored plan, so its presence is the record's word, and its
      // fingerprint is recomputed from the same todos — the next frame patches only real drift.
      if (entry.ringOnCard === true && state.todos.length > 0) {
        state.ringState = 'present';
        const ring = planProgressElement(state);
        if (ring) state.pushed['ring'] = JSON.stringify(ring);
      }
      // The background-task row follows the same rule: the record says it was on the card, the
      // restored registry decides whether it still has anything to draw.
      if (entry.bgTasksOnCard === true && Array.isArray(entry.bgTasks) && entry.bgTasks.length > 0) {
        state.bgTasks = entry.bgTasks;
        state.bgTasksState = 'present';
        const bgRow = bgTasksElement({ ...state, scope: { conversationKey: state.conversationKey } });
        if (bgRow) state.pushed['bgTasks'] = JSON.stringify(bgRow);
      }
      // **The prompt slot is on the card too.** Forgetting it is how the next round re-inserted
      // `hitl_prompt` and was refused as a duplicate (`300301`). A round the previous instance was
      // still waiting on was settled fail-closed when it unloaded — no later instance can answer a
      // request that is already inside the Harness waterfall — so its controls are replaced by a trace.
      if (entry.hitl?.element?.element_id) {
        const waiting = state.interactions.some((round) => round?.status === 'waiting');
        state.interactions = state.interactions.map((round) =>
          round?.status === 'waiting' ? { ...round, status: 'expired' } : round,
        );
        state.hitl = {
          ...(waiting ? hitlInline(hitlHandedBackElements()) : { element: entry.hitl.element, patch: {} }),
          extras: [],
          onCard: true,
          queued: waiting ? 'update' : undefined,
          attempts: 0,
        };
        state.hitlExtras = waiting && Array.isArray(entry.hitl.extras) ? entry.hitl.extras : [];
      }
      state.adoptedAt = Date.now();
      state.adoptedFrames = 0;
      this.router?.rememberBinding?.(entry.sessionId, conversationKey);
      this.armAdoptedGrace(state);
      adopted += 1;
      this.log.info('adopted the reply card a previous instance was streaming into', {
        conversationKey,
        cardId: state.cardId,
        chars: state.answer.length,
      });
      this.trail.recordAlways?.('card.adopted', {
        conversationKey,
        cardId: state.cardId,
        chars: state.answer.length,
      });
    }
    return adopted;
  }

  /**
   * Close an adopted card that never receives a frame **and shows no turn in flight**.
   *
   * Adoption assumes the turn is still running. When the reload landed *after* the turn ended — or the
   * session was cancelled while the plugin was down — no frame ever comes, and an adopted card left
   * alone would sit there until the half-hour valve. A short grace, cancelled by the first frame,
   * keeps that from looking like a hang.
   *
   * **A tool row still spinning is a frame, or rather the reason there will not be one.** A long tool
   * call produces no events for minutes, and the call usually *started before the reload* — so the
   * adopted state sees nothing at all while its row counts up. Closing it there is not tidying up a
   * dead card, it is throwing away a live answer: measured on this channel, an adopt at 00:14:29 was
   * grace-closed at 00:16:00 (mid-`bash`, nothing since the adoption) and the next frame opened a
   * **second, empty card** under the reader's question at 00:17:48 — the beginning of the reply
   * stranded in a card marked stopped. The half-hour valve, which counts progress rather than frames,
   * remains the backstop.
   *
   * @param {object} state
   * @param {number} [ms] The grace; a parameter so a test can drive this path instead of waiting.
   */
  armAdoptedGrace(state, ms = ADOPTED_GRACE_MS) {
    if (state.adoptedGrace) clearTimeout(state.adoptedGrace);
    state.adoptedGrace = setTimeout(() => {
      state.adoptedGrace = undefined;
      if (state.finished || this.active.get(state.conversationKey) !== state) return;
      if (state.adoptedFrames > 0) return;
      if (this.hasTurnInFlight(state) && !state.adoptionExtended) {
        state.adoptionExtended = true;
        this.trail.recordAlways?.('card.adoption-extended', {
          conversationKey: state.conversationKey,
          cardId: state.cardId,
        });
        this.armAdoptedGrace(state, ADOPTED_GRACE_MS);
        return;
      }
      this.log.warn('an adopted card produced no frames and shows no work; closing it', {
        conversationKey: state.conversationKey,
      });
      this.finalize(state.conversationKey, { reason: 'timeout' });
    }, ms);
    state.adoptedGrace.unref?.();
  }

  /**
   * Whether the card shows a turn that is still working: a tool row that has started and not returned.
   *
   * The one piece of liveness an adopted state carries without having seen a single event — the row is
   * in the record the previous instance wrote, and a result that never arrives leaves it running.
   */
  hasTurnInFlight(state) {
    return (state.tools ?? []).some((tool) => tool?.status === 'running');
  }

  /**
   * What a restarted instance needs to keep writing into this card.
   *
   * A snapshot, not a reference: it is serialized to disk right after this returns and the live state
   * keeps mutating. Bounded because it is written about once a second while a turn streams, and
   * because a card cannot render more than its own element limit anyway.
   */
  liveEntry(state) {
    const hasCard = Boolean(state?.cardId && state?.messageId);
    const hasCot = Boolean(state?.cotId && state?.cotMessageId);
    if (!hasCard && !hasCot) return undefined;
    const answer = typeof state.answer === 'string' ? state.answer : '';
    return {
      conversationKey: state.conversationKey,
      sessionId: state.sessionId,
      ...(state.cardId ? { cardId: state.cardId } : {}),
      ...(state.messageId ? { messageId: state.messageId } : {}),
      ...(state.cotId ? { cotId: state.cotId } : {}),
      ...(state.cotMessageId ? { cotMessageId: state.cotMessageId } : {}),
      botMessageIds: [...(state.botMessageIds ?? [])].slice(-20),
      trigger: state.trigger
        ? {
            chatId: state.trigger.chatId,
            messageId: state.trigger.messageId,
            threadId: state.trigger.threadId,
            chatType: state.trigger.chatType,
            senderId: state.trigger.senderId,
            text: typeof state.trigger.text === 'string' ? state.trigger.text.slice(0, 500) : undefined,
            clientType: state.trigger.clientType,
          }
        : undefined,
      prompt: typeof state.prompt === 'string' ? state.prompt.slice(0, 500) : undefined,
      clientType: state.clientType,
      workspace: boundedText(state.workspace, LIVE_CONTEXT_LIMIT),
      branch: boundedText(state.branch, 64),
      workRoot: boundedText(state.workRoot, LIVE_CONTEXT_LIMIT),
      worktree: state.worktree === true ? true : undefined,
      envPlaces: (Array.isArray(state.envPlaces) ? state.envPlaces : []).slice(-8).map((place: any) => ({
        root: boundedText(place.root, LIVE_CONTEXT_LIMIT),
        branch: boundedText(place.branch, 64),
        worktree: place.worktree === true,
        ...(place.superproject ? { superproject: boundedText(place.superproject, LIVE_CONTEXT_LIMIT) } : {}),
        ...(place.superBranch ? { superBranch: boundedText(place.superBranch, 64) } : {}),
      })),
      envSessionRoot: boundedText(state.envSessionRoot, LIVE_CONTEXT_LIMIT),
      envRecentRoot: boundedText(state.envRecentRoot, LIVE_CONTEXT_LIMIT),
      envProbeDir: boundedText(state.envProbeDir, LIVE_CONTEXT_LIMIT),
      sessionTitle: visibleSessionTitle(state.sessionTitle, state.sessionId),
      cwd: boundedText(state.cwd, LIVE_CONTEXT_LIMIT),
      // What was actually sent: after a desync every write carries the jump, and a successor that
      // restarted below it would be refused (`300317`) until it jumped again on its own.
      sequence: state.sequence + (state.sequenceJump ?? 0),
      hitl: state.hitl?.onCard ? { element: state.hitl.element, extras: [...(state.hitlExtras ?? [])] } : undefined,
      answer: tailUnits(answer, LIVE_ANSWER_LIMIT),
      tools: state.tools.slice(-40).map(({ args: _args, ...rest }: any) => rest),
      todos: state.todos.slice(-20),
      thoughts: (state.thoughts ?? []).slice(-40),
      interactions: state.interactions.slice(-20),
      activeTodo: state.activeTodo,
      // Which optional blocks the card carries, so a successor patches them instead of inserting a
      // second copy — Feishu refuses that batch whole (`300301 Duplicate ID`), answer text included.
      contextOnCard: state.contextState !== 'absent',
      goalOnCard: state.goalState !== 'absent',
      queueOnCard: state.queueState !== 'absent',
      ringOnCard: state.ringState !== 'absent',
      bgTasksOnCard: state.bgTasksState !== 'absent',
      bgTasks: (state.bgTasks ?? []).slice(-32),
      goal: state.goal,
      queue: (state.queue ?? []).slice(-20),
      at: Date.now(),
    };
  }

  /** Record that this card is live, so a reloaded instance adopts it instead of opening another. */
  rememberLive(state) {
    if (!this.live || !state) return;
    // A card that is already settling has nothing to hand over: `finalize` cleared the record, and a
    // write that lands after it must not put the finished card back.
    if (state.finalizing || state.finished) return;
    // An adopted card that has not received any new frame in this instance (`adoptedFrames === 0`)
    // must not refresh its `at` timestamp on every 1s heartbeat; otherwise a dead adopted card
    // stays immortal in `live-cards.json` across restarts.
    if (state.adoptedAt && !state.adoptedFrames) return;
    try {
      this.live.record(this.liveEntry(state));
    } catch (error) {
      // Bookkeeping for a future restart must never affect the card in front of the reader.
      this.log.debug('could not record the live card', { error: String(error?.message ?? error) });
    }
  }

  /** Stop a settled card from being adopted by a later instance; see `lib/bridge/live.js`. */
  forgetLive(state) {
    if (!this.live || !state?.conversationKey) return;
    try {
      this.live.forget(state.conversationKey);
    } catch (error) {
      this.log.debug('could not clear the live card record', {
        error: String(error?.message ?? error),
      });
    }
  }

  /** Continue the conversation in a new card, under the message that just arrived.
   *
   * **The reader's message is a boundary.** The card they were reading stops where it is, and
   * everything written after that point — the rest of the turn that was already running, and then
   * the queued turn — lands in a card *below* their message. Without this the answer kept streaming
   * into the card above the message that caused it: the newest thing on screen was never under the
   * newest question, and a reader who sent a follow-up had to scroll up to find what it produced,
   * which is the report "my message is not answered where I sent it".
   *
   * The new card carries the old one's content, because a card that starts empty loses the answer
   * the reader was in the middle of reading.
   *
   * @param {{ conversationKey: string, sessionId: string, prompt?: string }} input
   */
  rollover({ conversationKey, sessionId, prompt, requestId }: any) {
    const previous = this.active.get(conversationKey);
    if (!previous) {
      const state = this.ensure({ conversationKey, sessionId });
      if (state) {
        if (prompt) state.prompt = prompt;
        if (requestId) state.wakingRequestId = requestId;
      }
      return state;
    }

    const isDeadAdoptedCard = Boolean(previous.adoptedAt && !(previous.adoptedFrames > 0));
    // A card waiting on background tasks has no turn running: it is settled as finished (with its
    // tasks noted as still running), and the new message's card has nothing ahead of it.
    const isBgHeldCard = Boolean(previous.bgWait);
    const isIdleQueuedCard = isBgHeldCard || Boolean(previous.queuedGrace && (previous.turnsAhead ?? 0) === 0);
    const hasWaitingHitl =
      !isDeadAdoptedCard &&
      Boolean(
        previous.hitl?.element?.element_id &&
          (previous.interactions ?? []).some((round) => round?.status === 'waiting'),
      );
    // Every message turn owns its own card from zero: never copy the previous turn's answer body,
    // tools, thoughts, todos, or settled interactions into the new card.
    const carried = {
      answer: '',
      tools: [],
      thoughts: [],
      interactions: [],
      todos: [],
      activeTodo: -1,
      turnsAhead: isDeadAdoptedCard || isIdleQueuedCard ? 0 : (previous.turnsAhead ?? 0) + 1,
      queuedTurns: isDeadAdoptedCard || isIdleQueuedCard ? 1 : (previous.queuedTurns ?? 0) + 1,
      activity: isDeadAdoptedCard || isIdleQueuedCard ? undefined : previous.activity ? { ...previous.activity } : undefined,
      thinkingText: '',
      lastThoughtSnapshot: undefined,
      queue: isDeadAdoptedCard ? [] : Array.isArray(previous.queue) ? [...previous.queue] : [],
      steering: [],
      skills: undefined,
      model: previous.model,
      modelPending: previous.modelPending,
      hitlElement: hasWaitingHitl ? previous.hitl.element : undefined,
      hitlExtras: hasWaitingHitl
        ? Array.isArray(previous.hitlExtras)
          ? [...previous.hitlExtras]
          : []
        : undefined,
    };

    // Stopped **now**, not when the running turn happens to end: the new message is the moment the
    // old card stopped being the newest thing in the chat. An adopted card that never emitted a frame
    // in this process is settled as `timeout` rather than `continued`, since its turn died with the
    // previous process and nothing from it is carried into the new card.
    if (isBgHeldCard) this.releaseBackgroundHold(previous);
    this.finalize(conversationKey, { reason: isDeadAdoptedCard ? 'timeout' : isBgHeldCard ? 'completed' : 'continued' });

    // `ensure` sees no active card (the old one was just released) and opens a fresh one, anchored to
    // the trigger the inbound path recorded for *this* message.
    const state = this.ensure({ conversationKey, sessionId });
    if (!state) return undefined;
    state.answer = '';
    state.carriedAnswerLength = 0;
    state.answerBreakPending = false;
    state.tools = carried.tools;
    state.thoughts = carried.thoughts;
    state.interactions = carried.interactions;
    state.todos = carried.todos;
    state.activeTodo = carried.activeTodo;
    state.turnsAhead = carried.turnsAhead;
    state.queuedTurns = carried.queuedTurns;
    state.activity = carried.activity;
    state.thinkingText = carried.thinkingText;
    state.lastThoughtSnapshot = carried.lastThoughtSnapshot;
    state.queue = carried.queue;
    state.steering = carried.steering;
    if (carried.skills) state.skills = carried.skills;
    if (carried.model) state.model = carried.model;
    if (carried.modelPending) state.modelPending = carried.modelPending;
    state.awaitingTurn = true;
    this.advanceTimeline(state);
    this.rebuildDetail(state);
    if (carried.hitlElement) {
      state.hitl = {
        element: carried.hitlElement,
        patch: {},
        extras: [],
        onCard: false,
        queued: 'insert',
        attempts: 0,
      };
      state.hitlExtras = carried.hitlExtras ?? [];
    }
    if (prompt) state.prompt = prompt;
    if (requestId) state.wakingRequestId = requestId;
    if (state.turnsAhead === 0) state.awaitingTurn = false;
    // **Kept whether or not the trail is switched on**, like the other five events `/doctor`'s 最近交互
    // row is built from.
    this.trail.recordAlways?.('card.rollover', {
      conversationKey,
      turnsAhead: state.turnsAhead,
      carriedChars: 0,
    });
    return state;
  }

  /**
   * Resolve the header's environment line — branch and glyph keys — for a turn whose cwd is known.
   *
   * Once per state, fire-and-forget (a `git` spawn must never sit on the answer path); a card already
   * on the chat is dirtied when something lands, exactly the way a late cwd or mode does it.
   */
  noteEnvLine(state) {
    const redraw = () => {
      if (state.cardId && !state.finished && !state.finalizing) dirty(this, state);
    };
    const firstForCwd = state?.cwd && state.envLineResolved !== state.cwd;
    enrichEnvLine(state, this.contextIcons, redraw);
    // **Where the last turn worked carries over.** A session whose agent moved into a worktree keeps
    // working there next turn; a fresh card that said the session's own branch until the first tool
    // ran is exactly the 「还以为在原来的地方」 this line exists to prevent.
    // The freshest resolved root wins: the module-level memory updates on every successful probe,
    // while `envProbes` only carries what adoption restored — a stale restored value must not
    // shadow where the agent has since worked.
    const remembered = recentEnvRootOf(state?.sessionId) ?? (state?.sessionId ? this.envProbes?.get(state.sessionId) : undefined);
    if (firstForCwd && remembered && !state.envProbeDir) {
      state.envProbeDir = remembered;
      // Queue it: the refresh drains `envProbeDirs`, so the carry-over must go through the queue
      // like any tool-named directory. Only the last place carries — not the previous turn's set.
      const queue = Array.isArray(state.envProbeDirs) ? state.envProbeDirs : (state.envProbeDirs = []);
      if (!queue.includes(remembered)) queue.push(remembered);
      void flushEnvPlace(state, redraw).catch(() => {});
    }
  }

  /**
   * Follow the work: a tool call may say the agent is in another checkout (a worktree, usually), or
   * a finished command may have switched branches. Debounced, off the render path; see
   * `session/env-line.js`.
   */
  noteToolPlace(state, name, args) {
    noteToolPlace(state, name, args, () => {
      if (state.cardId && !state.finished && !state.finalizing) dirty(this, state);
    });
  }

  /**
   * The turn is ending: settle the placement now. The flush promise is parked on the state so
   * `finish` can wait for it (bounded) before building the terminal card; a probe that lands after
   * the card was written patches the context element onto the finished card.
   */
  settleEnvPlace(state) {
    if (!state?.envRefreshTimer && !state?.envFlushInFlight && !(state?.envProbeDirs?.length > 0)) return;
    const flush = flushEnvPlace(state).catch(() => false);
    state.envFlushPromise = flush;
    void flush.then((changed) => {
      if (state.envFlushPromise === flush) state.envFlushPromise = undefined;
      if (!changed || !state.finished || state.recalled || !state.cardId) return;
      // `patchFinishedContext` serializes and waits for the terminal write itself.
      if (typeof this.patchFinishedContext === 'function') this.patchFinishedContext(state);
    });
  }

  // A card can be the first observer of an already-running engine session.
  runningBgTasks(sessionId, previous?) {
    if (!sessionId) return [];
    const registry = this.router?.ctx?.engineHub?.driverForSession?.(sessionId)?.sessions?.get?.(sessionId)?.bgTasks;
    const tasks = previous?.sessionId === sessionId && previous ? previous.bgTasks
      : registry instanceof Map ? Array.from(registry, ([id, task]) => ({ ...task, id })) : [];
    return tasks.filter(isBgTaskRunning).map((task) => ({ ...task }));
  }

  // Recheck ownership after the terminal write; late updates and retirement share one queue.
  refreshFinishedBg(state, allowInsert = false) {
    const previous = state.bgPatch ?? Promise.resolve();
    state.bgPatch = previous.then(async () => {
      await state.finishPromise;
      if (this.disposed || state.recalled || !state.finished || !state.cardId) return;
      const row = this.bgOwners.get(state.conversationKey) === state && state.bgTasks.length
        ? bgTasksElement({ bgTasks: state.bgTasks, sessionId: state.sessionId, scope: { conversationKey: state.conversationKey } }) : undefined;
      if (!row) {
        if (state.bgTasksState === 'present' && await this.dropElement(state, BG_TASKS_ELEMENT_ID)) state.bgTasksState = 'absent';
      } else if (state.bgTasksState === 'absent') {
        if (!allowInsert) return;
        await this.cardkit.batchUpdate(state.cardId, [{ action: 'add_elements', params: { type: 'append', elements: [row] } }], seq(this, state));
        state.bgTasksState = 'present';
        state.pushed.bgTasks = JSON.stringify(row);
      } else if (JSON.stringify(row) !== state.pushed.bgTasks) {
        await this.cardkit.batchUpdate(state.cardId, [{ action: 'partial_update_element', params: {
          element_id: BG_TASKS_ELEMENT_ID, partial_element: partialElementOf(row),
        } }], seq(this, state));
        state.pushed.bgTasks = JSON.stringify(row);
      }
    }).catch((error) => this.log.debug('late background task update failed', { error: String(error) }));
  }

  /**
   * A placement that settled after the terminal write: patch the context element in place. The
   * finished card is otherwise immutable — `dirty` refuses it — but the header naming the wrong
   * checkout is exactly the misreading this line exists to prevent, so this one element is updated.
   */
  patchFinishedContext(state) {
    // Serialized: the finish tail and the late-flush callback can both arrive here; one patch at
    // a time, each comparing against what the previous one actually sent.
    const previous = state.envContextPatch ?? Promise.resolve();
    const task = previous.then(() => this.patchFinishedContextNow(state)).catch(() => {});
    state.envContextPatch = task;
    void task.finally(() => {
      if (state.envContextPatch === task) state.envContextPatch = undefined;
    });
  }

  async patchFinishedContextNow(state) {
    try {
      if (this.disposed || state.recalled || !state.cardId) return;
      // The terminal write may still be in flight: compare against what the reader will actually
      // get, not a view that is about to be superseded.
      await Promise.resolve(state.finishPromise).catch(() => {});
      if (this.disposed || state.recalled || !state.cardId) return;
      const element = contextElement(state);
      if (!element || !this.cardkit?.batchUpdate) return;
      const json = JSON.stringify(element);
      if (state.pushed?.['context'] === json) return;
      let actions;
      if (state.contextState === 'present' || state.contextState === 'uncertain') {
        actions = [{
          action: 'partial_update_element',
          params: { element_id: CONTEXT_ELEMENT_ID, partial_element: partialElementOf(element) },
        }];
      } else {
        // The slot bookkeeping says the header is not on the card. Insert above the answer when
        // that slot is known; with no known slot there is nothing safe to target — skip rather
        // than risk a duplicate append (the terminal write records its slots, so this is rare).
        if (state.answerState !== 'present') return;
        actions = [{
          action: 'add_elements',
          params: { type: 'insert_before', target_element_id: ANSWER_ELEMENT_ID, elements: [element] },
        }];
      }
      await this.cardkit.batchUpdate(state.cardId, actions, seq(this, state));
      // The fingerprint moves only after the write was accepted: a refused patch must be
      // retryable, not silently remembered as sent.
      state.pushed['context'] = json;
      state.contextState = 'present';
    } catch {
      // A header decoration cannot be allowed to disturb the reply it decorates.
    }
  }

  /** Resolve `state.cwd` and workspace/title context eagerly in the background even when the answer card is deferred in CoT mode. */
  resolveStateCwd(state) {
    if (!state || !state.sessionId) return;
    // Synchronous and read every turn: the header's mode tag must match what this turn runs in, and
    // the mode can change between turns (`/plan off`, an approved plan handing over to Agent).
    const mode = sessionModeOf(this.router?.ctx?.engineHub, state.sessionId);
    if (mode !== state.mode) {
      state.mode = mode;
      if (state.cardId && !state.finished && !state.finalizing) dirty(this, state);
    }
    if (state.cwd) this.noteEnvLine(state);
    if (!state.cwd && typeof this.router?.sessionCwd === 'function') {
      void Promise.resolve(this.router.sessionCwd(state.sessionId))
        .then((res) => {
          const resolved = typeof res === 'string' ? res : res?.cwd;
          if (resolved && !state.cwd) {
            state.cwd = resolved;
            state.cot?.setCwd?.(resolved);
            if (!state.workspace) {
              const base = String(resolved).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
              if (base) {
                state.workspace = base;
                if (state.cardId && !state.finished && !state.finalizing) dirty(this, state);
              }
            }
            this.noteEnvLine(state);
          }
        })
        .catch(() => {});
    }
    if (typeof this.workspaces?.describe === 'function') {
      const titleVer = state.sessionTitleVersion ?? 0;
      const p = Promise.resolve(this.workspaces.describe(state.sessionId))
        .then((ctx) => {
          if (ctx?.cwd && !state.cwd) {
            state.cwd = ctx.cwd;
            state.cot?.setCwd?.(ctx.cwd);
            this.noteEnvLine(state);
          }
          let changed = false;
          const sessionEngine =
            typeof state.sessionId === 'string' && state.sessionId.includes(':')
              ? engineOfSession(state.sessionId)
              : '';
          if (sessionEngine && state.engine !== sessionEngine) {
            state.engine = sessionEngine;
            changed = true;
          } else if (ctx?.engine && !state.engine) {
            state.engine = ctx.engine;
            changed = true;
          }
          if (ctx?.workspace && !state.workspace) {
            state.workspace = ctx.workspace;
            changed = true;
          }
          if (ctx?.title && (state.sessionTitleVersion ?? 0) === titleVer && !state.sessionTitle) {
            const cleanTitle = visibleSessionTitle(ctx.title, state.sessionId);
            if (cleanTitle) {
              state.sessionTitle = cleanTitle;
              changed = true;
            }
          }
          if (changed && state.cardId && !state.finished && !state.finalizing) {
            dirty(this, state);
          }
        })
        .catch(() => {});
      state.contextDescribePromise = p;
    }
  }

  /**
   * Hand a card opened before its prompt was composed what the prompt turned out to be: the session it
   * went to (a bound session can turn out gone), the text a retry resends, and the message's attachments.
   */
  claimPrompt(conversationKey, { sessionId, prompt, requestId }: any) {
    const state = this.active.get(conversationKey);
    if (!state) return;
    if (sessionId && state.sessionId !== sessionId) {
      state.bgTasks = this.runningBgTasks(sessionId);
      if (state.bgTasks.length && state.cotDeferredCard) this.ensureAnswerCardOpen(state);
      state.sessionId = sessionId;
      dirty(this, state);
      this.router?.rememberBinding?.(sessionId, conversationKey);
      this.resolveStateCwd(state);
    }
    if (prompt) state.prompt = prompt;
    if (requestId) state.wakingRequestId = requestId;
    const trigger = this.triggers.get(conversationKey);
    const pending = this.pendingAttachments.get(conversationKey);
    if (!state.attachments && pending && trigger && pending.messageId === trigger.messageId) {
      state.attachments = pending;
      this.pendingAttachments.delete(conversationKey);
    }
    const msgId = state.trigger?.messageId ?? trigger?.messageId;
    if (msgId) {
      this.recordTurnEntry(conversationKey, {
        userMessageId: msgId,
        sessionId: state.sessionId,
        prompt: state.prompt,
        state,
      });
    }
  }

  /**
   * Transition a rolled-over state across a preceding `turn/end` or into its own `turn/start`.
   *
   * Reuses an untouched empty CoT placeholder in-place instead of stranding an empty "已接续到下方"
   * bubble, and seals any pre-existing card so the upcoming turn's prose never writes above the new CoT.
   */
  cycleCotForQueuedTurn(conversationKey, state) {
    if (!state || !this.canUseCot()) return;
    if (state.cotCardOpenTimer) {
      clearTimeout(state.cotCardOpenTimer);
      state.cotCardOpenTimer = undefined;
    }
    if (state.cardId || state.opening) {
      const oldCardId = state.cardId;
      const hadBgRow = state.bgTasksState !== 'absent';
      const oldSeq = (state.sequence ?? 0) + (state.sequenceJump ?? 0) + 10;
      const prose = String(state.answer ?? '').trim();
      state.cardEpoch = (state.cardEpoch ?? 0) + 1;
      state.opening = false;
      state.cardId = undefined;
      state.messageId = undefined;
      state.openPromise = undefined;
      state.cotDeferredCard = true;
      state.sequence = 0;
      state.sequenceJump = 0;
      state.sequenceJumps = 0;
      state.answerState = 'absent';
      state.contextState = 'absent';
      state.codeState = 'absent';
      state.goalState = 'absent';
      state.queueState = 'absent';
      state.ringState = 'absent';
      state.bgTasksState = 'absent';
      state.pushed = {};
      if (oldCardId) {
        void (async () => {
          if (hadBgRow) await this.cardkit.deleteElement(oldCardId, BG_TASKS_ELEMENT_ID, oldSeq - 1).catch(() => {});
          await this.cardkit
            .batchUpdate(oldCardId, [{ action: 'delete_elements', params: { element_ids: [PROGRESS_ELEMENT_ID] } }], oldSeq)
            .catch(() => {});
          await this.cardkit
            .finishStreaming(oldCardId, oldSeq + 1, headUnits(prose, 60) || '已接续到下方')
            .catch(() => {});
        })();
      }
    } else {
      state.cotDeferredCard = true;
    }

    if (state.cot && !state.cot.broken && !state.cot.finished && state.cot.isEmptyPlaceholder?.()) {
      return;
    }
    if (state.cot) {
      void state.cot.finish({ outcome: 'continued', elapsedMs: Date.now() - (state.startedAt ?? Date.now()) }).catch(() => {});
      state.cot = undefined;
      state.cotId = undefined;
      state.cotMessageId = undefined;
    }
    this.startCotForState(state, state.trigger ?? this.triggers.get(conversationKey));
  }

  /** The card's own turn has begun: it is no longer waiting, and no longer outliving anything. */
  markTurnStarted(conversationKey) {
    const state = this.active.get(conversationKey);
    if (!state) return;
    if (state.queuedGrace) {
      clearTimeout(state.queuedGrace);
      state.queuedGrace = undefined;
    }
    const wasWaitingBehindTurn = Boolean(state.awaitingTurn || (state.turnsAhead ?? 0) > 0);
    state.awaitingTurn = false;
    state.turnStarted = true;
    if (typeof state.queuedTurns === 'number' && state.queuedTurns > 0) {
      state.queuedTurns -= 1;
      state.turnsAhead = Math.min(state.turnsAhead ?? 0, state.queuedTurns);
    }
    if (wasWaitingBehindTurn) {
      this.cycleCotForQueuedTurn(conversationKey, state);
      if (state.bgTasks.length && state.cotDeferredCard) this.ensureAnswerCardOpen(state);
      state.answer = '';
      state.renderedAnswer = undefined;
      state.answerOverflow = 0;
      state.overflowParts = undefined;
      state.tools = [];
      state.thoughts = [];
      state.interactions = [];
      state.todos = [];
      state.activeTodo = -1;
      state.steering = [];
      state.skills = undefined;
      state.activity = undefined;
      state.thinkingText = '';
      state.lastThoughtSnapshot = undefined;
      this.advanceTimeline(state);
      this.rebuildDetail(state);
      dirty(this, state);
    }
    state.carriedAnswerLength = 0;
    state.answerBreakPending = false;
  }

  // ── background tasks outliving the turn ─────────────────────────────────────────

  /**
   * The main turn has ended but background tasks it started are still running: keep the card open.
   *
   * Claude wakes up when they finish and carries on by itself. Closing the card here is what made it
   * say 「任务已完成」 and then let 25 more cards follow it (2026-11-24). Instead the card stays live,
   * says 「等后台任务」, keeps the task row open, and the follow-up is written into it
   * (`continueWithBackground`). Bounded by {@link BG_HOLD_MAX_MS}.
   *
   * @returns whether the card is now held; `false` leaves the caller to finalize as usual.
   */
  holdForBackground(conversationKey, { running = 0 }: any = {}) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished || state.finalizing || state.stopping || state.plainReply) return false;
    if (!(running > 0)) return false;
    const now = Date.now();
    state.bgWait = { since: now, running };
    // The turn's own activity is over; the status line now speaks for the tasks.
    state.activity = undefined;
    if (!state.bgFollow) state.mainTurnMs = Math.max(0, now - (state.startedAt ?? now));
    if (state.bgHoldTimer) clearTimeout(state.bgHoldTimer);
    state.bgHoldTimer = setTimeout(() => {
      state.bgHoldTimer = undefined;
      if (!state.bgWait || state.finished || this.active.get(conversationKey) !== state) return;
      this.log.info('background tasks outlived the wait; closing the card', { conversationKey });
      this.releaseBackgroundHold(state);
      this.finalize(conversationKey, { reason: 'completed' });
    }, BG_HOLD_MAX_MS);
    state.bgHoldTimer.unref?.();
    state.cot?.noteStatus?.(`等后台任务 · ${running} 项运行中`, `Waiting on ${running} background task(s)`);
    this.trail.record?.('card.bg-hold', { conversationKey, running });
    dirty(this, state);
    return true;
  }

  /**
   * End a hold without a follow-up: remember what was still running, so the closing line can say so.
   */
  releaseBackgroundHold(state) {
    if (!state?.bgWait) return;
    if (state.bgHoldTimer) clearTimeout(state.bgHoldTimer);
    state.bgHoldTimer = undefined;
    const running = (state.bgTasks ?? []).filter((t) => t?.state === 'running' || t?.state === 'stopping').length;
    state.bgStillRunning = running || state.bgWait.running || 0;
    state.bgWait = undefined;
  }

  /**
   * A background follow-up began: continue this conversation's card instead of opening another.
   *
   * Taken when the card is waiting on its tasks, and also when the follow-up starts while the main
   * turn is still settling (the adapter can begin the cycle before `session/prompt` resolves); the
   * main turn's `turn/end` that arrives afterwards is then swallowed (`bgFollow.mainEndPending`).
   *
   * @returns whether the follow-up continues here; `false` means it needs a card of its own.
   */
  continueWithBackground(conversationKey) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished || state.finalizing || state.stopping || state.plainReply) return false;
    const held = Boolean(state.bgWait);
    if (!held && !(state.turnStarted && (state.turnsAhead ?? 0) === 0 && !state.awaitingTurn)) return false;
    if (state.bgHoldTimer) clearTimeout(state.bgHoldTimer);
    state.bgHoldTimer = undefined;
    state.bgWait = undefined;
    const now = Date.now();
    if (state.mainTurnMs === undefined) state.mainTurnMs = Math.max(0, now - (state.startedAt ?? now));
    const first = !state.bgFollow;
    state.bgFollow = {
      startedAt: state.bgFollow?.startedAt ?? now,
      cycles: (state.bgFollow?.cycles ?? 0) + 1,
      answerStart: state.bgFollow?.answerStart,
      dividerAt: state.bgFollow?.dividerAt,
      toolsBefore: state.bgFollow?.toolsBefore,
      mainEndPending: (state.bgFollow?.mainEndPending ?? false) || !held,
    };
    if (first) {
      // One divider for the whole follow-up, however many times the tasks wake the model.
      const body = String(state.answer ?? '').replace(/\s+$/, '');
      state.bgFollow.dividerAt = body.length;
      state.bgFollow.toolsBefore = (state.tools ?? []).length;
      state.answer = body ? `${body}\n\n---\n\n${BG_FOLLOW_HEADER}\n\n` : `${BG_FOLLOW_HEADER}\n\n`;
      state.renderedAnswer = undefined;
      state.bgFollow.answerStart = state.answer.length;
    }
    state.cot?.noteStatus?.('后台任务完成，继续处理…', 'Background task done, continuing...');
    this.trail.record?.('card.bg-follow', { conversationKey, cycles: state.bgFollow.cycles, held });
    dirty(this, state);
    return true;
  }

  /**
   * Re-anchor the answer after `markTurnStarted`, which resets the segment base to zero. Without
   * this the first narration the follow-up demotes would take the main answer off the card with it.
   */
  anchorBackgroundFollow(conversationKey) {
    const state = this.active.get(conversationKey);
    if (!state?.bgFollow) return;
    state.carriedAnswerLength = state.answer.length;
    state.answerBreakPending = false;
  }

  /** Whether a main turn's `turn/end` belongs to a card already carrying its follow-up. */
  consumeMainTurnEnd(conversationKey) {
    const state = this.active.get(conversationKey);
    if (!state?.bgFollow?.mainEndPending) return false;
    state.bgFollow.mainEndPending = false;
    return true;
  }

  /** The ids of the background tasks a held card is waiting on, for its stop button. */
  heldBackgroundTasks(conversationKey) {
    const state = this.active.get(conversationKey);
    if (!state?.bgWait) return [];
    return (state.bgTasks ?? []).filter((t) => t?.state === 'running').map((t) => String(t.id ?? '')).filter(Boolean);
  }

  /**
   * Close a card whose turn never began.
   *
   * A tolerated turn end assumes another turn is behind it. When the message was steered into the
   * running turn instead of queued, or the queued turn was cancelled, that turn never comes — and a
   * card left waiting would sit there until the half-hour safety valve, looking hung.
   */
  armQueuedGrace(state) {
    if (state.queuedGrace) clearTimeout(state.queuedGrace);
    state.queuedGrace = setTimeout(() => {
      state.queuedGrace = undefined;
      if (state.finished || this.active.get(state.conversationKey) !== state) return;
      if (
        (typeof state.turnsAhead === 'number' && state.turnsAhead > 0) ||
        (state.interactions ?? []).some((round) => round?.status === 'waiting') ||
        this.hasTurnInFlight(state)
      ) {
        this.armQueuedGrace(state);
        return;
      }
      this.log.warn('a card waited for a turn that never began; closing it', {
        conversationKey: state.conversationKey,
      });
      this.finalize(state.conversationKey, { reason: 'timeout' });
    }, QUEUED_GRACE_MS);
    state.queuedGrace.unref?.();
  }
}

Object.assign(ReplyManager.prototype, replyDeliveryMethods, replyFrameMethods, replyFinalizeMethods);
