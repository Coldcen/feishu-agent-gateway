/**
 * Inbound messages: a Feishu message becomes either a card or a Harness prompt.
 *
 * The routing rule is: **a known command is answered by the channel, everything else is admitted
 * to the conversation's session verbatim.** The agent therefore sees what the person actually
 * typed rather than a channel-shaped paraphrase, and the two cases never overlap because
 * `CommandRegistry` returns `null` for anything it does not claim — including text that merely
 * looks like a command.
 *
 * Two gates stand in front of that rule, and they answer different questions. {@link
 * InboundBridge#mentionGate} answers "is the bot being addressed?" — the reply switch, which a
 * deployment sets and one group can override with `/reply`. {@link InboundBridge#groupGate} answers
 * "is this a conversation of ours, and may this person drive it?" — the structural gate. A message
 * has to pass both, and the mention gate runs first so that a line which never addressed the bot
 * cannot make the channel speak (or worse, consume its refusal hint).
 *
 * @module src/channels/feishu/bridge/inbound
 */

import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { closedPanelCard, groupNoticeCard, warningCard } from '../cards/index.js';
import { PanelDelivery } from './panels.js';
import { COMMAND_PREFIX, enginePassthrough, findCommand, parseCommand } from '../commands/parser.js';
import { replyModeFor } from '../../../shared/config.js';
import { resolveClientProfile } from '../client/profile.js';
// The actionable half of a Feishu permission failure, pulled out before anything shortens the message.
import { scopeGrantLink } from '../client/open-api/errors.js';
import { formatEngineError } from '../../../engines/diagnostics.js';
import { isMentionPingText } from './mention-ping.js';

/**
 * How often one person may be told, in one chat, that they are not the one who drives it.
 *
 * A shared session group where only two people are admins means everyone else's messages are refused;
 * saying so on every message is how the bot becomes the loudest member of the group. The first refusal
 * is the useful one, and the second within a minute tells nobody anything new.
 */
const HINT_MIN_MS = 60_000;
/** How long a delivered message id is remembered to recognise Feishu redelivering it. */
const DEDUP_WINDOW_MS = 120_000;
const DEDUP_PRUNE_AT = 512;
const DEDUP_HARD_CAP = 20_000;

/** Delete the entries of a timestamp map that are older than `cutoff` (maps iterate in insertion order). */
function pruneOlderThan(map: Map<any, number>, cutoff: number) {
  for (const [key, at] of map) {
    if (at >= cutoff) break;
    map.delete(key);
  }
}

/**
 * Resource kinds that become a note instead of an attachment, and what to call them.
 *
 * Images are **not** here: they are downloaded and admitted as real image parts, so the model sees
 * them rather than being told about them. Everything else still has no path into a prompt, and saying
 * so is better than silence.
 */
const RESOURCE_LABEL = {
  file: '文件',
  audio: '语音',
  video: '视频',
  sticker: '表情',
  folder: '文件夹',
};

/** How many images from one message are worth fetching; the Host caps the batch again on its side. */
const MAX_PROMPT_IMAGES = 4;

/** How many non-image file attachments from one message are downloaded to disk per turn. */
const MAX_PROMPT_FILES = 4;

/** Resource types that can be downloaded via Feishu's `im/v1/messages/:id/resources/:key?type=file`. */
const DOWNLOADABLE_RESOURCE_TYPES = new Set<any>(['file', 'audio', 'video']);

/** How much of a quoted message travels into the prompt; the rest is cut and said so. */
const QUOTE_MAX_CHARS = 600;

/** Expanded quote cap when another bot wakes this bot via `pingMentions` (`replyTo` a streaming reply card). */
const BOT_QUOTE_MAX_CHARS = 8_000;

/** Default cap on consecutive bot-to-bot @ turns without an intervening human message in the same conversation. */
const MAX_BOT_RELAY_TURNS = 8;

/** Window (ms) to pair a bot's preceding unmentioned file/image attachment with its trailing `@bot` ping. */
const BOT_ATTACHMENT_BUFFER_MS = 8_000;

/** How much of a quoted `merge_forward` transcript travels into the prompt before truncation. */
const MERGE_FORWARD_MAX_CHARS = 4_000;

/** Default instruction appended when a user forwards a merged chat history without extra text. */
const MERGE_FORWARD_DEFAULT_INSTRUCTION =
  '请梳理并总结以上合并转发的聊天记录，提炼核心结论、关键需求与待办事项。';

/**
 * The SDK's placeholder for a non-text message.
 *
 * `![image](img_v2_x)` is what an image message normalises to. The image itself now travels as an
 * attachment, so leaving the placeholder in the prompt would hand the model a Feishu asset key it
 * cannot resolve and that reads as prose it should act on.
 */
const RESOURCE_PLACEHOLDER = /!\[image\]\([^)]*\)|<(?:file|folder|audio|video|sticker)\b[^>]*\/?>/g;

function isForwardedCarrierMessage(message: any, text: string): boolean {
  const rawType = String(message?.rawContentType ?? message?.msgType ?? '');
  return (
    rawType === 'merge_forward' ||
    rawType === 'interactive' ||
    /<forwarded_messages[\s/>]/.test(String(text ?? ''))
  );
}

/**
 * Whether the normalised text is nothing but the SDK's stand-in for a card.
 *
 * `@larksuite/channel` cannot read the card an event carries, so a forwarded card arrives as
 * `[interactive card]` (its own `[卡片消息]` is the same idea). That placeholder is what the model
 * was handed: a forwarded requirement card came through with no title, no description and no link,
 * so it could not plan against it. The text is recoverable — `getMessage` returns the card's raw JSON
 * — but only when the placeholder is recognised here.
 */
const CARD_PLACEHOLDER = /^\[(?:interactive card|卡片消息)\]$/;

function isCardPlaceholderText(message: any, text: string): boolean {
  const rawType = String(message?.rawContentType ?? message?.msgType ?? '');
  if (rawType !== 'interactive') return false;
  const stripped = String(text ?? '').replace(RESOURCE_PLACEHOLDER, ' ').trim();
  return stripped.length === 0 || CARD_PLACEHOLDER.test(stripped);
}

function isPlainCommentMessage(message: any, text: string): boolean {
  if (isForwardedCarrierMessage(message, text)) return false;
  if ((message?.resources?.length ?? 0) > 0) return false;
  const stripped = String(text ?? '').replace(RESOURCE_PLACEHOLDER, ' ').trim();
  return stripped.length > 0 && !COMMAND_PREFIX.test(stripped);
}

function isBotMessage(message: any): boolean {
  return (
    message?.senderIsBot === true ||
    message?.senderType === 'bot' ||
    message?.senderType === 'app'
  );
}

/**
 * Strip `@name` / `@_user_N` left by a mention ping, then collapse a bare @ or the sentence an
 * older build still sends, so both take the relay path.
 */
function stripInboundMentionTokens(message: any, text: string): string {
  let rest = String(text ?? '').replace(RESOURCE_PLACEHOLDER, ' ');
  for (const m of Array.isArray(message?.mentions) ? message.mentions : []) {
    const name = typeof m?.name === 'string' ? m.name.trim() : '';
    if (name) rest = rest.split(`@${name}`).join(' ');
    const key = typeof m?.key === 'string' ? m.key.trim() : '';
    if (key) rest = rest.split(key).join(' ');
  }
  rest = rest.replace(/@_user_\d+\b/g, ' ').trim();
  if (isMentionPingText(rest)) return '';
  return rest;
}

function isBotPingMentionRelay(message: any, text: string): boolean {
  return (
    isBotMessage(message) &&
    Boolean(message?.replyToMessageId) &&
    stripInboundMentionTokens(message, text) === ''
  );
}

function normalizeQuotedText(raw: unknown, multiline: boolean): string {
  const str = String(raw ?? '');
  if (!multiline) return str.replace(/\s+/g, ' ').trim();
  return str
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Whether a message parses as a slash command rather than a pasted path.
 *
 * Used when a group this channel does not manage can still be woken by `/bind`. It has to be generous,
 * because `/code-review …` is a skill the Host resolves from a name this plugin has never heard of. So
 * the test is "parses as a command", not "is a command I know".
 *
 * **One narrowing, and it earns its place.** `parseCommand` splits on whitespace, so a path pasted at the
 * start of a line — `/usr/local/bin/node 报错` — parses as a command whose *name* contains a slash. No
 * command or skill has one (Feishu's own naming grammar is `[a-z0-9][a-z0-9_-]*`), so that shape is a
 * pasted path rather than an invocation.
 *
 * @param {string} text
 * @returns {boolean}
 */
function isCommandLike(text) {
  const parsed = parseCommand(text);
  return parsed !== null && !parsed.name.includes('/');
}

/**
 * The commands a refusing gate still lets through, by verdict.
 *
 * Each one is the way *out* of that verdict, and the refusal card names it: an unbound group is told
 * about the bind ceremony, an archived one about `/unarchive`. Refusing them with the same card made
 * the card's own instruction a loop — and, past the one-hint-a-minute limit, silence.
 */
const GATE_COMMANDS = {
  unbound: new Set<any>(['bind', 'help', 'engine']),
  archived: new Set<any>(['help', 'new']),
};

/** Whether a refused chat may still run this text as a command. */
function gateAdmitsCommand(gate, text) {
  const allowed = GATE_COMMANDS[gate];
  if (!allowed) return false;
  const spec = findCommand(parseCommand(text)?.name);
  return Boolean(spec && allowed.has(spec.name));
}

/**
 * Turn a Host refusal into something the person in Feishu can act on.
 *
 * The two that matter are the ones a user causes by accident: sending an image to a model that cannot
 * see, and sending one the deployment will not store. Echoing the raw RPC error would name a reason
 * code and leave the reader to guess which button fixes it.
 */
function describePromptFailure(error, engine?: string) {
  return formatEngineError(error, { engine });
}

export class InboundBridge {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {ReturnType<import('../../../shared/config.js').resolveConfig>} options.config
   * @param {ReturnType<import('../../../shared/log.js').createLogger>} options.log
   * @param {import('../client/connection.js').FeishuConnection} options.connection
   * @param {import('./session/router.js').SessionRouter} options.router
   * @param {import('./reply/index.js').ReplyManager} options.replies
   * @param {import('../commands/registry.js').CommandRegistry} options.commands
   * @param {object} options.state The channel store, for recording the conversation's owner.
   * @param {import('../client/open-api/index.js').FeishuOpenApi} [options.openApi]
   * @param {import('../../../shared/diagnostics.js').Trail} [options.trail]
   * @param {import('./groups/index.js').GroupManager} [options.groups]
   * @param {import('./session/members.js').MemberDirectory} [options.members]
   * @param {import('./hitl.js').HitlBridge} [options.hitl]
   */
  constructor({
    config,
    log,
    connection,
    router,
    replies,
    commands,
    state,
    openApi,
    trail,
    groups,
    members,
    hitl,
    forwardWaitMs,
    burstWaitMs,
    maxBotRelayTurns,
    panels,
  }: any) {
    this.config = config;
    /** Downloads message resources; injected so this module owns no credentials. */
    this.openApi = openApi;
    this.log = log;
    /** The diagnostic trail, so a failure is readable after the fact and not only on stdout. */
    this.trail = trail;
    this.connection = connection;
    this.panels = panels ?? new PanelDelivery(connection, openApi, log);
    this.router = router;
    this.replies = replies;
    this.commands = commands;
    this.state = state;
    /**
     * The session-group gate, and the administration list it consults.
     *
     * Optional so the bridge can be built without them (the tests, a Host with no OpenAPI client);
     * when either is absent the gate opens and the channel behaves exactly as it did before.
     */
    this.groups = groups;
    this.members = members;
    this.hitl = hitl;
    this.forwardWaitMsOverride = Number.isFinite(forwardWaitMs) ? Math.max(0, Number(forwardWaitMs)) : undefined;
    this.burstWaitMsOverride = Number.isFinite(burstWaitMs) ? Math.max(0, Number(burstWaitMs)) : undefined;
    this.maxBotRelayTurns =
      Number.isFinite(maxBotRelayTurns) && Number(maxBotRelayTurns) > 0
        ? Math.floor(Number(maxBotRelayTurns))
        : MAX_BOT_RELAY_TURNS;
    /** `chatId:senderId` → the last refusal hint, so the gate cannot become the loudest member. */
    this.hintedAt = new Map<any, any>();
    /** Per-chat serialization chain for non-command prompt admissions, allowing slash commands to run concurrently. */
    this.chatPromptChains = new Map<any, any>();
    /** Deduplication cache for redelivered Feishu events (`chatId:messageId:eventId:text` -> timestamp). */
    this.recentMessages = new Map<any, any>();
    /** Short-lived coalescing buckets for Feishu "forward + leave a comment" multi-message bursts. */
    this.pendingBursts = new Map<string, any>();
    /** Recent unmentioned messages per `chatId:senderId` so forwarding + `@bot <comment>` in mention-mode groups keeps the forwarded context. */
    this.recentUnmentionedBySender = new Map<string, Array<{ message: any; text: string; at: number }>>();
    /** Consecutive bot-to-bot @ turns per `conversationKey`, reset whenever a human speaks in that conversation. */
    this.botRelayCounts = new Map<string, number>();
  }

  /**
   * Serialize non-command prompt admissions within the same chat while letting slash commands execute concurrently.
   *
   * @param {string} chatId
   * @param {() => Promise<void>} task
   */
  async enqueueChatPrompt(chatId, task) {
    const key = String(chatId ?? '');
    if (!key) return task();
    const prev = this.chatPromptChains.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tracked = next.finally(() => {
      if (this.chatPromptChains.get(key) === tracked) {
        this.chatPromptChains.delete(key);
      }
    });
    this.chatPromptChains.set(key, tracked);
    return next;
  }

  /**
   * Whether this message addresses the bot at all: the reply switch.
   *
   * Ships as `all`: every message the next gate admits becomes a prompt, which is what a session group
   * usually wants — one person, their agent, and no reason to @ it in its own group. With `mention` in
   * force — what a group **with other members** switches to, so that people talking to each other do not
   * each become a turn — a group message must @ the bot to become a prompt. Slash commands follow the
   * same rule: Feishu delivers a group message to every bot in the chat, so a bare `/stop` would
   * otherwise be executed by every copy of this gateway. An unbound group can start with a bare
   * /bind when the roster confirms this is the only bot.
   *
   * **The gate is the channel's, not the SDK's `policy.requireMention`.** Keeping the decision here lets
   * the drop be recorded in the trail and lets the setting change take effect without rebuilding the
   * websocket. Addressing this bot means `mentionedBot`: a command picked from the `/` panel still has
   * to name it, because that panel sends the same unmentioned text every bot in the group receives.
   *
   * **A group, not a direct chat.** A direct chat has exactly one speaker and they opened it to talk to
   * the bot: filtering there would be the channel inventing a way to be unreachable.
   *
   * @param {object} message
   * @param {string} text
   * @returns {'open'|'no-mention'}
   */
  mentionGate(message, _text) {
    if (message?.chatType !== 'group') return 'open';
    const mode = replyModeFor({ config: this.config, state: this.state, chatId: message.chatId });
    if (mode !== 'mention') return 'open';
    // The normalizer always answers this with a boolean, and `@all` is not it: the SDK rejects a
    // mention-all before this handler (see `lib/lark.js`), so this is strictly "the bot, by name".
    if (message.mentionedBot === true) return 'open';
    return 'no-mention';
  }

  /**
   * What this chat is, and whether this sender may speak in it.
   *
   * Two questions, and both are about *not* answering:
   *
   *  - **A group this channel does not manage is ignored.** The SDK's
   *    mention requirement is off — an admin should not have to @ the bot inside the group that *is*
   *    their session, and whether an @ is needed at all is the reply switch's decision, taken by
   *    {@link InboundBridge#mentionGate} above. This gate is the structural one: a chat answers only
   *    when it is a session group of this channel, or is on the configured allowlist.
   *  - **Only the administration list drives a session group.** Everyone else gets one rate-limited
   *    sentence rather than silence, because silence in a shared group reads as "the bot is broken".
   *
   * `/help` sits outside the sender gate on purpose: the person who may not drive the group is exactly
   * the person who needs to be told what it is and why.
   *
   * @param {object} message
   * @param {string} text
   * @returns {'open'|'ignore'|'unbound'|'archived'|'not-admin'}
   */
  groupGate(message, text) {
    if (message?.chatType !== 'group') return 'open';
    const state = this.state.groupState?.(message.chatId, message.chatType) ?? 'foreign';
    if (state === 'unbound') return 'unbound';
    const allowlist = Array.isArray(this.config.allowChats) ? this.config.allowChats : [];
    if (allowlist.includes(message.chatId)) return 'open';
    if (state === 'foreign') return 'ignore';
    if (state === 'archived') return 'archived';
    // **The chat id matters here.** `/add-admin` grants administration of *one* group; asking only the
    // global question would refuse the very person a group just vouched for. The scope is what keeps
    // the grant inside the group it was made in.
    if (this.members?.enforcesAdmins?.() === true && !this.members.isAdmin(message.senderId, message.chatId)) {
      const line = String(text ?? '').trim().toLowerCase();
      if (COMMAND_PREFIX.test(line) && /^[/／、]help\b/.test(line)) return 'open';
      return 'not-admin';
    }
    return 'open';
  }

  /** A bare /bind can address this bot unambiguously when it is the only bot in the chat. */
  async isOnlyBot(chatId) {
    try {
      const bots = await this.openApi?.listChatBots?.(chatId, { maxPages: 1 });
      const self = this.connection?.channel?.botIdentity?.openId ?? this.connection?.snapshot?.()?.bot?.openId;
      return bots?.length === 1 && Boolean(bots[0]?.id) && (!self || bots[0].id === self);
    } catch {
      return false;
    }
  }

  /**
   * The conversation one inbound message belongs to.
   *
   *  - A direct chat, and a group's main stream: the chat.
   *  - A topic-mode group (话题群): every topic is its own conversation.
   *  - A chat-mode group: a topic is its own conversation when someone started it from their own
   *    message; started from the bot's reply, it is a follow-up and stays in the main conversation.
   */
  async conversationKeyOf(message) {
    const threadId = message?.threadId;
    if (message?.chatType !== 'group' || !threadId) {
      return this.router.conversationKey({ chatId: message?.chatId });
    }
    const topicGroup = this.state.isTopicGroup?.(message.chatId) === true;
    const topicIsMain = !topicGroup && (await this.topicStartedByBot(message));
    return this.router.conversationKey({
      chatId: message.chatId,
      threadId,
      chatType: message.chatType,
      topicIsMain,
    });
  }

  /**
   * Whether a chat-mode topic grew out of one of the bot's own messages.
   *
   * The topic's root is its first message. A root this process sent is known from memory; otherwise
   * Feishu is asked once and the answer is kept, because a topic's root never changes.
   */
  async topicStartedByBot(message) {
    const rootId = message?.rootId;
    if (!rootId) return false;
    if (this.replies?.knownBotMessages?.has?.(rootId)) return true;
    this.topicRoots ??= new Map<string, boolean>();
    const cached = this.topicRoots.get(rootId);
    if (cached !== undefined) return cached;
    let byBot = false;
    try {
      const root = await this.openApi?.getMessageSender?.(rootId);
      byBot = root?.senderType === 'app';
    } catch (error) {
      this.log.debug('could not read a topic root; treating the topic as its own conversation', {
        rootId,
        error: String(error?.message ?? error),
      });
    }
    this.topicRoots.set(rootId, byBot);
    if (this.topicRoots.size > 2_048) this.topicRoots.delete(this.topicRoots.keys().next().value);
    return byBot;
  }

  /** Whether this sender may be told again, right now. */
  hintAllowed(message) {
    const key = `${message?.chatId}:${message?.senderId}`;
    const now = Date.now();
    if (now - (this.hintedAt.get(key) ?? 0) < HINT_MIN_MS) return false;
    this.hintedAt.delete(key);
    this.hintedAt.set(key, now);
    // Drop only entries whose quiet minute is over; clearing the table re-hinted everyone at once.
    if (this.hintedAt.size > 512) pruneOlderThan(this.hintedAt, now - HINT_MIN_MS);
    return true;
  }

  /**
   * Note one delivery for redelivery dedup.
   *
   * Expired by age, not by count: a count cap evicted ids still inside the 120s window whenever more
   * than 512 messages arrived in it, and Feishu's redelivery of an evicted one was answered twice.
   * The hard cap only guards memory under a flood and is far above any real two-minute volume.
   */
  rememberDelivery(dedupKey, now = Date.now()) {
    // Delete first so a re-seen key moves to the end and the map stays ordered by time.
    this.recentMessages.delete(dedupKey);
    this.recentMessages.set(dedupKey, now);
    if (this.recentMessages.size > DEDUP_PRUNE_AT) {
      pruneOlderThan(this.recentMessages, now - DEDUP_WINDOW_MS);
      while (this.recentMessages.size > DEDUP_HARD_CAP) {
        const firstKey = this.recentMessages.keys().next().value;
        if (firstKey === undefined) break;
        this.recentMessages.delete(firstKey);
      }
    }
  }

  /** Say why nothing is happening, at most once a minute per person per chat. */
  async hintRefusal(message, card) {
    if (!this.hintAllowed(message)) {
      this.trail?.recordAlways?.('group.hint-suppressed', { chatId: message?.chatId, senderId: message?.senderId });
      return;
    }
    await this.sendCard(message, card);
  }

  /**
   * Entry point registered as the SDK's `message` handler.
   *
   * The SDK already applied its own policy gate (mention requirement, group allowlist, DM mode,
   * dedup, staleness), so anything arriving here is a message the bot is meant to answer.
   *
   * @param {import('@larksuite/channel').NormalizedMessage} message
   */
  async onMessage(message) {
    try {
      await this.dispatch(message);
    } catch (error) {
      // Handler errors surface through the SDK's `error` event; logging here keeps the Feishu
      // text and the stack together.
      this.log.error('inbound handling failed', {
        chatId: message?.chatId,
        messageId: message?.messageId,
        error: String(error?.message ?? error),
      });
    }
  }

  /** @param {import('@larksuite/channel').NormalizedMessage} message */
  async dispatch(message) {
    if (!message?.chatId) return;
    const receivedAt = Date.now();

    // **The first thing recorded, before any early return.** Without this, a message that passed
    // the SDK's policy gate but was later dropped by a channel-side guard left no trace at all —
    // indistinguishable from a message that never arrived at the plugin.
    this.trail?.recordAlways?.('message.received', {
      chatId: message.chatId,
      messageId: message.messageId ?? null,
      msgType: message.rawContentType ?? message.msgType ?? null,
    });

    const fromBot = isBotMessage(message);
    const text = (message.content ?? '').trim();

    if (fromBot) {
      const selfOpenId =
        this.connection?.channel?.botIdentity?.openId ?? this.connection?.snapshot?.()?.bot?.openId;
      const isSelf =
        (Boolean(selfOpenId) && Boolean(message.senderId) && message.senderId === selfOpenId) ||
        Boolean(message.messageId && this.replies?.knownBotMessages?.has?.(message.messageId));
      if (isSelf) {
        this.log.debug('ignoring own bot-authored message', { chatId: message.chatId });
        this.trail?.recordAlways?.('message.dropped', {
          chatId: message.chatId,
          messageId: message.messageId ?? null,
          reason: 'self-bot',
        });
        return;
      }
      if (message.chatType !== 'group') {
        this.log.debug('ignoring non-group bot message', { chatId: message.chatId });
        this.trail?.recordAlways?.('message.dropped', {
          chatId: message.chatId,
          messageId: message.messageId ?? null,
          reason: 'bot-sender',
        });
        return;
      }
      // **Agent @Agent requires an explicit @mention of THIS bot, regardless of `groupReplyMode`.**
      // Without this rule, `groupReplyMode: 'all'` would ingest peer bots' `Working` posts, streaming
      // cards, and pause notices as prompts. The sole side effect kept for an unmentioned peer-bot
      // message is buffering file/image attachments sent moments before `pingMentions` (`上面有内容需要你看一下`).
      if (message.mentionedBot !== true) {
        if (
          (message.resources?.length ?? 0) > 0 &&
          message.senderId &&
          this.groupGate(message, text) === 'open'
        ) {
          const senderKey = `${message.chatId}:${message.senderId}`;
          const now = Date.now();
          const prev = (this.recentUnmentionedBySender.get(senderKey) ?? []).filter(
            (item) =>
              now - item.at <= BOT_ATTACHMENT_BUFFER_MS &&
              (item.message?.threadId ?? '') === (message.threadId ?? ''),
          );
          prev.push({ message, text, at: now });
          this.recentUnmentionedBySender.set(senderKey, prev.slice(-4));
          if (this.recentUnmentionedBySender.size > 256) {
            const oldest = this.recentUnmentionedBySender.keys().next().value;
            if (oldest !== undefined) this.recentUnmentionedBySender.delete(oldest);
          }
        }
        this.log.debug('ignoring peer-bot message that did not mention this bot', { chatId: message.chatId });
        this.trail?.recordAlways?.('message.dropped', {
          chatId: message.chatId,
          messageId: message.messageId ?? null,
          reason: 'bot-no-mention',
        });
        return;
      }
    }

    // A bare "@bot" (its mention stripped by the normalizer) carries no instruction.
    // A reply that only quotes something is a message like any other: the quote is its content, and the
    // guard that drops an empty message must not drop that one.
    if (!text && (message.resources?.length ?? 0) === 0 && !message.replyToMessageId) {
      this.log.debug('ignoring empty message', { chatId: message.chatId });
      this.trail?.recordAlways?.('message.dropped', {
        chatId: message.chatId,
        messageId: message.messageId ?? null,
        reason: 'empty',
      });
      return;
    }

    // **Direct-chat (P2P) owner lock.** Even if the Feishu app's visibility scope is accidentally
    // opened to more people in the tenant, only a configured system administrator (`boundOwnerOpenId`
    // or `defaultMembers`) may drive the bot in P2P. A temporary group administrator granted via
    // `/admin -add` inside a group is deliberately excluded from P2P.
    if (
      message.chatType !== 'group' &&
      this.members?.enforcesAdmins?.() === true &&
      this.members?.hasSystemAdmins?.() === true &&
      !this.members.isSystemAdmin(message.senderId)
    ) {
      await this.hintRefusal(
        message,
        groupNoticeCard({
          title: '私聊仅限系统管理员使用',
          text:
            '当前飞书机器人为专属实例，私聊控制台仅对系统管理员（Owner）开放。\n' +
            '如您已在某个协作群中被授予群临时管理员，请直接在该会话群内与机器人协作。',
          tone: 'warning',
        }),
      );
      return;
    }

    // **The structural verdict is taken first, because one of its answers is "this chat is not ours".**
    // `groupGate` is a pure read of the stored state and the roster — deciding *what to do* about each
    // verdict is still the order below, and that order is the point: a group this channel does not manage
    // is dropped without a word and **without consulting the reply switch**, so the trail names the fact
    // that actually explains the silence (`foreign-group`) rather than a switch that would not have
    // changed the outcome.
    let gate = this.groupGate(message, text);
    const bareBind = (gate === 'ignore' || gate === 'unbound') && !fromBot &&
      !message.mentionedBot && !message.mentions?.length && /^[/／、]bind$/i.test(text) &&
      await this.isOnlyBot(message.chatId);
    if (gate === 'ignore') {
      const mentionOnly =
        replyModeFor({ config: this.config, state: this.state, chatId: message.chatId }) === 'mention';
      const addressed = !mentionOnly || message.mentionedBot === true || bareBind;
      const explicitGateCmd = addressed && gateAdmitsCommand('unbound', text);
      const canAwaken =
        !fromBot &&
        (explicitGateCmd ||
          (typeof this.groups?.noteInvitation === 'function' &&
            (message.mentionedBot === true ||
              (addressed && isCommandLike(text)) ||
              Boolean(this.members?.isAdmin?.(message.senderId, message.chatId)))));
      if (canAwaken) {
        if (typeof this.groups?.noteInvitation === 'function') {
          await this.groups.noteInvitation(message.chatId);
        } else {
          await this.state.markGroup?.(message.chatId, { pendingBindAt: Date.now(), detachedAt: null });
        }
        gate = this.groupGate(message, text);
      } else {
        this.log.debug('ignoring a group this channel does not manage', { chatId: message.chatId });
        this.trail?.recordAlways?.('message.dropped', {
          chatId: message.chatId,
          messageId: message.messageId ?? null,
          reason: 'foreign-group',
        });
        return;
      }
    }

    // **Then the reply switch, before the gate that explains things.** A group message that does
    // not address the bot is dropped without a card and *without spending the refusal hint*: with 「被@才
    // 回复」 in force, hearing nothing back is the feature — that is what lets people talk in a session
    // group. Because silence is the intended outcome here, it is recorded in the trail rather than in the
    // chat: "why did the bot ignore me?" is answered there, and by `/reply`.
    if (this.mentionGate(message, text) !== 'open' && !(gate === 'unbound' && bareBind)) {
      if (gate === 'open' && message.senderId) {
        const senderKey = `${message.chatId}:${message.senderId}`;
        const now = Date.now();
        const prev = (this.recentUnmentionedBySender.get(senderKey) ?? []).filter(
          (item) => now - item.at <= 3_000 && (item.message?.threadId ?? '') === (message.threadId ?? ''),
        );
        prev.push({ message, text, at: now });
        this.recentUnmentionedBySender.set(senderKey, prev.slice(-6));
        if (this.recentUnmentionedBySender.size > 256) {
          const oldest = this.recentUnmentionedBySender.keys().next().value;
          if (oldest !== undefined) this.recentUnmentionedBySender.delete(oldest);
        }
      }
      this.log.debug('ignoring a group message that does not address the bot', { chatId: message.chatId });
      this.trail?.recordAlways?.('message.dropped', {
        chatId: message.chatId,
        messageId: message.messageId ?? null,
        reason: 'no-mention',
      });
      return;
    }

    // Explicit commands keep their own flow, especially /bind, which lets the sender choose.
    if (gate === 'unbound' && !fromBot && !isCommandLike(text) &&
        this.config.autoBindOnBotAdded && this.state.groupFor?.(message.chatId)?.createdByBot === false &&
        !this.state.isTopicGroup?.(message.chatId) && message.chatMode !== 'topic') {
      const result = await this.groups?.bindWithDefaults?.(message.chatId, { operatorId: message.senderId });
      if (result?.autoBindError) {
        await this.hintRefusal(message, groupNoticeCard({
          title: '默认绑定未完成',
          text: result.autoBindError,
          bind: message.chatId,
        }));
        return;
      }
      // The first prompt goes through the same sender and session checks as subsequent prompts.
      gate = this.groupGate(message, text);
    }

    // What is left of the gate: a group that is not bound yet, is archived, or was spoken in by someone
    // who is not an administrator gets one rate-limited explanation. Only an `open` chat reaches the
    // router, so no later path has to know that session groups exist. The one exception is the command
    // that leaves the verdict (see `GATE_COMMANDS`); it is answered below and never becomes a prompt.
    const gateCommand = !fromBot && gate !== 'open' && gateAdmitsCommand(gate, text);
    if (gate !== 'open' && !gateCommand) {
      if (fromBot) {
        this.trail?.recordAlways?.('message.dropped', {
          chatId: message.chatId,
          messageId: message.messageId ?? null,
          reason: `bot-${gate}`,
        });
        if (gate === 'not-admin') {
          const botLabel =
            message.senderName ||
            this.connection?.memberNameById?.(message.chatId, message.senderId) ||
            '该机器人';
          await this.hintRefusal(
            message,
            groupNoticeCard({
              title: '未授权的机器人协作请求',
              text:
                `机器人「${botLabel}」尝试 @ 唤醒本机器人，但本群当前仅允许管理员驱动。\n` +
                '如需允许它在本群与本机器人协作，请本群管理员发送 `/admin -add @对方机器人` 授予本群临时管理员权限。',
              tone: 'info',
            }),
          );
        }
        return;
      }
      if (gate === 'unbound') {
        // **A topic group is bound from inside a topic**, with the bind card itself: the bot stayed
        // silent when it was added, and this @ is the first place it may speak.
        if (this.state.isTopicGroup?.(message.chatId) && message.threadId && this.commands?.handleText) {
          const card = await this.commands
            .handleText({ text: '/bind', conversationKey: await this.conversationKeyOf(message), message })
            .catch(() => undefined);
          if (card) {
            await this.sendCard(message, card);
            return;
          }
        }
        await this.hintRefusal(
          message,
          groupNoticeCard({
            title: '这不是会话群',
            text:
              '本群尚未绑定工作区与会话。请点击下方「绑定工作区与会话」按钮或发送 /bind 绑定当前群聊；' +
              '也可在与机器人的私聊里发送 /new 会话名称 创建全新的专属会话群。',
            tone: 'info',
            bind: message.chatId,
          }),
        );
        return;
      } else if (gate === 'archived') {
        const record = this.state.groupFor?.(message.chatId);
        await this.hintRefusal(
          message,
          groupNoticeCard({
            title: `已归档：${record?.groupName ?? '这个会话'}`,
            text:
              '这个群对应的会话已经归档，群内暂时只读。\n' +
              '点下面的「恢复会话」按钮即可把它恢复回来。',
            tone: 'warning',
            // **The one handle on an archived conversation.** An archived session is filtered out of
            // every session list — the drawer and the workspace card both hide it — so this group is
            // where it can still be reached, and the button belongs on the card that says so rather
            // than in the reader's memory of a command.
            restore: message.chatId,
          }),
        );
        return;
      } else {
        // 'not-admin': one sentence, once a minute per person — see HINT_MIN_MS.
        await this.hintRefusal(
          message,
          groupNoticeCard({
            title: '本群只有管理员可以驱动',
            text:
              '这个会话群绑定了一段共享的会话，只有管理员才能驱动。\n' +
              '系统管理员（全局）在插件设置的「默认参与人」里配置；本群的临时管理员由本群管理员执行 `/admin -add @某人` 添加。\n' +
              '发送 `/help` 可以看到本群可用的指令。',
            tone: 'info',
          }),
        );
        return;
      }
    }

    // **A topic is a conversation of its own**, except one hanging off the bot's reply in a chat-mode
    // group, which continues the main conversation. `senderId` decides ownership, never the session.
    const conversationKey = await this.conversationKeyOf(message);
    const clientProfile = resolveClientProfile({
      message,
      state: this.state,
      conversationKey,
    });

    // Who is speaking matters for the group-owner check on destructive commands; recording it as a
    // side effect of talking means the first speaker owns the conversation, which is the only
    // sensible default when the Harness has no chat roster to consult.
    //
    // **Keyed by the chat.** Ownership is a fact about the *group*, and the reader
    // (`CommandRegistry.isOwner`) looks it up by `message.chatId`; a record written under any other key
    // was never read at all, and the first person to type a command claimed the group instead.
    if (!fromBot) {
      await this.state.setOwner?.(message.chatId, message.senderId);
    }

    const dedupKey = message.messageId
      ? `${message.chatId}:${message.messageId}:${message.raw?.event_id ?? message.raw?.header?.event_id ?? ''}:${text}:${(message.resources ?? []).map((r) => r?.fileKey ?? r?.type ?? '').join(',')}:${message.replyToMessageId ?? ''}`
      : '';
    if (dedupKey) {
      const prevTs = this.recentMessages.get(dedupKey);
      if (prevTs && Date.now() - prevTs < DEDUP_WINDOW_MS) {
        this.log.info('ignoring duplicate inbound message delivery', {
          chatId: message.chatId,
          messageId: message.messageId,
        });
        this.trail?.recordAlways?.('message.dropped', {
          chatId: message.chatId,
          messageId: message.messageId,
          reason: 'duplicate',
        });
        return;
      }
      this.rememberDelivery(dedupKey);
    }

    // Peer bots may collaborate in natural language, never invoke gateway or engine slash commands.
    if (fromBot && COMMAND_PREFIX.test(text)) {
      this.log.info('ignoring slash command sent by peer bot', {
        chatId: message.chatId,
        command: text.split(/\s+/)[0],
      });
      this.trail?.recordAlways?.('message.dropped', {
        chatId: message.chatId,
        messageId: message.messageId ?? null,
        reason: 'bot-command',
      });
      return;
    }

    if (!fromBot) {
      this.botRelayCounts.delete(conversationKey);
    }

    if (COMMAND_PREFIX.test(text)) {
      if (/^[/／、]stop(?:\s|$)/i.test(text.trim())) {
        this.cancelPendingBurstsForConversation(conversationKey);
      }
      let card;
      try {
        card = await this.commands.handleText({ text, conversationKey, message });
      } catch (error) {
        // The second way to get silence: a command that throws. Nothing was sent, nothing was said, and
        // the reader typed `/skills` into what looked like a dead channel.
        const why = String(error?.message ?? error);
        // **The reason is what gets shortened; the link that fixes it never is.** Feishu's scope failure
        // is a sentence plus a URL at the very end, so slicing the whole message cut *into* the link —
        // the real one is 234 characters, and 200 of them end mid-`token_type`, which is not a link
        // anybody can click. `/env` and `/tag` keep it whole (see `shortFailure` in `shared/doctor.ts`);
        // this card is the third surface that has to, and the only one a reader sees without asking.
        const link = scopeGrantLink(why);
        const reason = (link ? why.slice(0, why.indexOf(link)) : why).trim();
        const shown = link
          ? `${reason.length > 200 ? `${reason.slice(0, 200)}…` : reason}${reason ? '\n' : ''}申请权限：${link}`
          : why.slice(0, 200);
        this.trail?.recordFailure?.('command.failed', { text: text.slice(0, 40), error: shown });
        this.log.error('a command handler threw', { command: text.split(/\s+/)[0], error: why });
        await this.sendCard(
          message,
          warningCard('这个指令没能执行', `原因：${shown}`),
        );
        return;
      }
      if (card) {
        if (card.__silentHandled === true) {
          this.trail?.recordAlways?.('command.answered', {
            command: String(text).split(/\s+/)[0],
            bytes: 0,
            silent: true,
          });
          return;
        }
        // **The three points a command can disappear between.** "Received" is this line, "answered" is
        // the card existing, "sent" is `sendCard` getting a message id back — and a `/status` that
        // reached the handler, produced its card, and left no message anywhere had no way to be told
        // apart from one that never arrived.
        this.trail?.recordAlways?.('command.answered', {
          command: String(text).split(/\s+/)[0],
          bytes: JSON.stringify(card.pendingCard ?? card).length,
        });
        await this.sendCard(message, card);
        return;
      }
      // A gated chat has no session to admit text to: a command that produced no card ends here.
      if (gateCommand) return;
      // Falls through: not a command, or a question about one.
    }

    const burstResult = this.coalesceInboundBurst(conversationKey, message, text);
    const coalescedBatch = Array.isArray(burstResult) ? burstResult : await burstResult;
    if (!coalescedBatch || coalescedBatch.length === 0) return;

    // Serialized per conversation: two topics of one group are two sessions and must not wait on each other.
    await this.enqueueChatPrompt(conversationKey, async () => {
      let relayTurn = 0;
      if (fromBot) {
        const nextTurn = (this.botRelayCounts.get(conversationKey) ?? 0) + 1;
        if (nextTurn > this.maxBotRelayTurns) {
          this.log.warn('bot-to-bot relay limit reached; pausing until human message', {
            chatId: message.chatId,
            conversationKey,
            turns: nextTurn - 1,
            limit: this.maxBotRelayTurns,
          });
          this.trail?.recordAlways?.('message.dropped', {
            chatId: message.chatId,
            messageId: message.messageId ?? null,
            reason: 'bot-relay-limit',
            limit: this.maxBotRelayTurns,
          });
          await this.sendCard(
            message,
            warningCard(
              `机器人连续协作已达 ${this.maxBotRelayTurns} 轮上限`,
              '为防止多个机器人无限互 @ 循环，当前会话已自动暂停接力。\n' +
                '如需继续，请群内成员直接发一条消息（例如 `@本机器人 继续`）即可重置计数并恢复协作。',
            ),
          );
          return;
        }
        this.botRelayCounts.set(conversationKey, nextTurn);
        relayTurn = nextTurn;
        if (this.botRelayCounts.size > 1_024) {
          const oldestKey = this.botRelayCounts.keys().next().value;
          if (oldestKey !== undefined) this.botRelayCounts.delete(oldestKey);
        }
      } else {
        this.botRelayCounts.delete(conversationKey);
      }

      if (
        !fromBot &&
        coalescedBatch.length === 1 &&
        text &&
        !COMMAND_PREFIX.test(text) &&
        (message.resources?.length ?? 0) === 0 &&
        typeof this.hitl?.resolvePendingQuestionByText === 'function'
      ) {
        const consumed = await this.hitl.resolvePendingQuestionByText(conversationKey, text);
        if (consumed) {
          if (message.messageId) {
            this.replies?.recordTurnEntry?.(conversationKey, {
              userMessageId: message.messageId,
              sessionId: this.state?.sessionFor?.(conversationKey),
              prompt: text,
            });
          }
          this.log.info('inbound text consumed as answer to pending HITL question', {
            chatId: message.chatId,
            conversationKey,
          });
          return;
        }
      }

      const anchorEntry = coalescedBatch[coalescedBatch.length - 1];
      const anchorMessage = anchorEntry.message;

      this.replies.noteTrigger(conversationKey, {
        chatId: anchorMessage.chatId,
        messageId: anchorMessage.messageId,
        threadId: anchorMessage.threadId,
        chatType: anchorMessage.chatType,
        senderId: anchorMessage.senderId,
        senderIsBot: isBotMessage(anchorMessage),
        text: anchorEntry.text || text,
        clientType: clientProfile.clientType,
        receivedAt,
        createTime: Number(message.createTime) || undefined,
      });

      // **The card opens now when the chat already has a session.** Image downloads, the quoted message
      // and the session check below are each a round trip, and on a busy Host they added up to a wait
      // long enough that the first sign of life was the answer itself.
      const bound = this.router.boundSession?.(conversationKey);
      // The engine starts, and the router's session check runs, while the attachments below download.
      if (bound) {
        this.router.ctx?.engineHub?.prewarmSession?.(bound);
        this.router.precheckSession?.(bound);
      }
      /** Whether this message got a card of its own; a failure before that has no card to close. */
      let opened = false;
      let openedCard;
      const runningTurn = (sessionId: string) => this.replies.hasRunningTurn?.(conversationKey)
        || this.router.ctx?.engineHub?.isTurnActive?.(sessionId);
      if (bound && !runningTurn(bound)) {
        openedCard = this.replies.rollover({ conversationKey, sessionId: bound });
        opened = true;
      }

      const prepared = await this.prepareCoalescedPrompt(coalescedBatch);
      const currentBound = this.router.boundSession?.(conversationKey);
      if (
        (bound && currentBound !== bound) ||
        (openedCard &&
          (openedCard.stopping ||
            openedCard.finished ||
            (this.replies?.active instanceof Map && this.replies.active.get(conversationKey) !== openedCard)))
      ) {
        this.log.info('prompt aborted during attachment download due to stop or session change', {
          chatId: anchorMessage.chatId,
          conversationKey,
        });
        if (openedCard && !openedCard.finished && (!bound || currentBound === bound)) {
          this.replies.finalize(conversationKey, { reason: 'aborted' });
        }
        return;
      }

      const { attached } = prepared;
      // **The group's facts, once per session.** Which chat and topic this is, who speaks, how to @ and
      // whether the model hears everything; the how-to lives in the gateway's skills. Never in front of
      // an engine command, which has to stay exactly as typed. See `chat-context.ts`.
      const facts = enginePassthrough(prepared.prompt)
        ? ''
        : ((await this.chatContext?.factsFor?.(anchorMessage, this.router.boundSession?.(conversationKey))) ?? '');
      const prompt = facts && prepared.prompt.trim() ? `${facts}\n${prepared.prompt}` : prepared.prompt;
      // Nothing survived: a sticker-only message, or an image whose placeholder carried no key. The
      // Host would refuse an empty prompt with an English gateway error; answering here keeps the
      // explanation in the reader's language and skips a doomed round trip.
      if (!prompt.trim() && attached.parts.length === 0) {
        if (opened) {
          this.replies.finalize(conversationKey, {
            reason: 'error',
            errorText: '这条消息没有文字，附件也无法读取。请补一句文字说明。',
          });
          return;
        }
        await this.sendCard(
          anchorMessage,
          warningCard('没有可以回答的内容', '这条消息没有文字，附件也无法读取。请补一句文字说明。'),
        );
        return;
      }
      const requestId = this.requestIdOf(anchorMessage);
      let admitted;
      const passthrough = Boolean(enginePassthrough(prompt));
      const autoSteer = () => !opened && !passthrough;
      const preparePromptCard = (sessionId: string, queued = false) => {
        // Keep the attachment identities with the reply so a retry can download them again.
        if (attached.fileKeys.length > 0) {
          this.replies.noteAttachments?.(conversationKey, {
            messageId: anchorMessage.messageId,
            fileKeys: attached.fileKeys,
            ...(attached.fileOwners && Object.keys(attached.fileOwners).length > 0
              ? { fileOwners: attached.fileOwners }
              : {}),
          });
        }
        if (opened) return this.replies.claimPrompt?.(conversationKey, { sessionId, prompt, requestId });
        if (queued) return this.replies.enqueueQueuedTurn?.(conversationKey, { requestId, sessionId, prompt });
        opened = true;
        return this.replies.rollover({ conversationKey, sessionId, prompt, requestId });
      };
      try {
        admitted = await this.router.prompt({
          conversationKey,
          text: prompt,
          images: attached.parts,
          requestId,
          autoSteer,
          onSession: (id) => {
            if (opened || !runningTurn(id)) preparePromptCard(id);
          },
          // The engine calls this only when the message needs its own reply.
          onPromptTurn: (id, queued) => {
            if (!opened) preparePromptCard(id, queued || this.replies.hasRunningTurn?.(conversationKey));
          },
        });
      } catch (error) {
        // The card was already opened by `onSession`, so a submission that never reached the Harness
        // left it saying 「正在思考…」 until the reply manager's own 30-minute safety valve fired. The
        // reader waited half an hour for a turn that had not started. Closing it as an error is the
        // honest ending, and it is what the retry button is for.
        this.log.warn('prompt submission failed', {
          chatId: anchorMessage.chatId,
          requestId,
          error: String(error?.message ?? error),
        });
        // Failed before a card opened (the session could not be found or created): closing "the active
        // card" here would end the *previous* turn's card with this error, or say nothing at all.
        if (!opened) {
          await this.sendCard(anchorMessage, warningCard('这条消息没能交给 Agent', describePromptFailure(error)));
          return;
        }
        this.replies.finalize(conversationKey, {
          reason: 'error',
          errorText: describePromptFailure(error),
        });
        return;
      }
      const { sessionId, created, steered, steering } = admitted;
      if (facts) this.chatContext?.noteTold?.(sessionId, facts);
      if (opened) this.replies.noteAdmitted?.(conversationKey);
      if (coalescedBatch.length > 1) {
        for (const item of coalescedBatch.slice(0, -1)) {
          if (item.message?.messageId && item.message.messageId !== anchorMessage.messageId) {
            this.replies?.aliasTurnUserMessage?.(
              conversationKey,
              item.message.messageId,
              anchorMessage.messageId,
            );
          }
        }
      }
      if (steering === 'unconfirmed') {
        await this.sendCard(anchorMessage, warningCard('插话送达未确认', '请先查看当前回复，再决定是否重发。'));
      }

      this.log.info('prompt admitted', {
        chatId: anchorMessage.chatId,
        chatType: anchorMessage.chatType,
        sessionId,
        requestId,
        chars: prompt.length,
        ...(coalescedBatch.length > 1 ? { mergedMessages: coalescedBatch.length } : {}),
        newSession: created,
        // Agent @Agent: which peer bot handed over, which message it answered, and the relay count
        // toward the limit — enough to follow one A→B→A chain through the log.
        ...(relayTurn > 0
          ? {
              fromBot: anchorMessage.senderId ?? true,
              relayTurn,
              relayLimit: this.maxBotRelayTurns,
              ...(anchorMessage.replyToMessageId ? { replyToMessageId: anchorMessage.replyToMessageId } : {}),
            }
          : {}),
        ...(steered ? { steered: true } : {}),
        ...(steering ? { steering } : {}),
      });
    });
  }

  cancelPendingBurstsForConversation(conversationKey: string) {
    const prefix = `${conversationKey}:`;
    for (const [key, bucket] of this.pendingBursts.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (bucket.timer) clearTimeout(bucket.timer);
      this.pendingBursts.delete(key);
      bucket.resolveLeader([]);
      for (const resolveFollower of bucket.followers) resolveFollower(null);
    }
  }

  /**
   * Coalesce Feishu's "forward + leave a comment" (and multi-select one-by-one forward) bursts into
   * a single ordered batch per `(conversationKey, senderId, threadId)`.
   *
   * When a user forwards message(s) in Feishu and fills in the "给对方留言" input box, the Feishu
   * client emits two (or K+1) separate IM messages back-to-back: first the forwarded item(s), then
   * the user's comment text. If the user did NOT leave a comment, the window expires cleanly and the
   * forwarded message proceeds alone as a single context turn.
   */
  coalesceInboundBurst(
    conversationKey: string,
    message: any,
    text: string,
  ): Promise<Array<{ message: any; text: string; seq: number }> | null> | Array<{ message: any; text: string; seq: number }> {
    const bucketKey = `${conversationKey}:${message?.senderId ?? ''}:${message?.threadId ?? ''}`;
    const existing = this.pendingBursts.get(bucketKey);
    const isForward = isForwardedCarrierMessage(message, text);

    if (existing) {
      existing.entries.push({ message, text, seq: existing.entries.length });
      if (isForward) existing.hasForwardCarrier = true;
      const elapsed = Date.now() - existing.startedAt;
      const remainingCap = Math.max(0, existing.maxWaitMs - elapsed);
      const nextDelay =
        existing.hasForwardCarrier && isPlainCommentMessage(message, text)
          ? Math.min(existing.commentSettleMs, remainingCap)
          : Math.min(existing.slideMs, remainingCap);
      if (existing.timer) clearTimeout(existing.timer);
      if (nextDelay <= 0) {
        this.pendingBursts.delete(bucketKey);
        const settled = this.sortBurstEntries(existing.entries);
        existing.resolveLeader(settled);
        for (const fn of existing.followers) fn(null);
        return Promise.resolve(null);
      }
      existing.timer = setTimeout(() => {
        this.pendingBursts.delete(bucketKey);
        const settled = this.sortBurstEntries(existing.entries);
        existing.resolveLeader(settled);
        for (const fn of existing.followers) fn(null);
      }, nextDelay);
      return new Promise((resolve) => {
        existing.followers.push(resolve);
      });
    }

    // Recover any forwarded/context message sent by the same person moments earlier in a mention-gated group
    // (where the forwarded payload carried no `@bot`, and the trailing comment carried `@bot`), or a peer
    // bot's attachment message sent right before `pingMentions` (`上面有内容需要你看一下`).
    const prepended: Array<{ message: any; text: string; seq: number }> = [];
    if (message?.chatType === 'group' && message?.senderId) {
      const senderKey = `${message.chatId}:${message.senderId}`;
      const buffered = this.recentUnmentionedBySender.get(senderKey);
      if (buffered?.length) {
        this.recentUnmentionedBySender.delete(senderKey);
        const now = Date.now();
        const curCreate = Number(message.createTime) || 0;
        const fromBot = isBotMessage(message);
        const maxAgeMs = fromBot ? BOT_ATTACHMENT_BUFFER_MS : 3_000;
        for (const item of buffered) {
          if (now - item.at > maxAgeMs) continue;
          if ((item.message?.threadId ?? '') !== (message.threadId ?? '')) continue;
          const prevCreate = Number(item.message?.createTime) || 0;
          const sameReplyParent =
            Boolean(message.replyToMessageId) &&
            item.message?.replyToMessageId === message.replyToMessageId;
          const closeInTime =
            isForwardedCarrierMessage(item.message, item.text) ||
            (fromBot && (sameReplyParent || (item.message?.resources?.length ?? 0) > 0)) ||
            (curCreate > 0 && prevCreate > 0 ? Math.abs(curCreate - prevCreate) <= 2_500 : now - item.at <= 1_800);
          if (closeInTime) {
            prepended.push({ message: item.message, text: item.text, seq: prepended.length });
          }
        }
      }
    }

    const hasLiveTimestamp = Number(message?.createTime) > 0;
    // **A plain message waits only while a forward is being expanded.** The 450 ms window exists for one
    // race: a forward's comment arriving before the forward, because the SDK is still fetching the
    // bundle's sub-messages. Holding every message for it put 450 ms in front of all feedback, and in
    // 19 days of logs it merged one burst. The connection counts expansions in flight, so the window
    // opens exactly when that race is possible (or just was: the bundle may be a few ms from dispatch).
    const forwardMayFollow =
      Number(this.connection?.expansionsInFlight) > 0 ||
      Date.now() - Number(this.connection?.lastExpansionAt ?? 0) < 200;
    const initialWaitMs = isForward
      ? (this.forwardWaitMsOverride ?? (hasLiveTimestamp ? 950 : 0))
      : (this.burstWaitMsOverride ?? (hasLiveTimestamp && forwardMayFollow ? 450 : 0));

    if (initialWaitMs <= 0) {
      const all = [...prepended, { message, text, seq: prepended.length }];
      return this.sortBurstEntries(all);
    }

    return new Promise((resolveLeader) => {
      const entries = [...prepended, { message, text, seq: prepended.length }];
      const bucket: any = {
        startedAt: Date.now(),
        maxWaitMs: Math.max(initialWaitMs + 600, 1_800),
        slideMs: Math.min(280, Math.max(40, Math.floor(initialWaitMs * 0.6))),
        commentSettleMs: Math.min(140, Math.max(20, Math.floor(initialWaitMs * 0.25))),
        hasForwardCarrier: entries.some((e) => isForwardedCarrierMessage(e.message, e.text)),
        entries,
        resolveLeader,
        followers: [] as Array<(v: null) => void>,
        timer: undefined as any,
      };
      bucket.timer = setTimeout(() => {
        this.pendingBursts.delete(bucketKey);
        const settled = this.sortBurstEntries(bucket.entries);
        bucket.resolveLeader(settled);
        for (const fn of bucket.followers) fn(null);
      }, initialWaitMs);
      this.pendingBursts.set(bucketKey, bucket);
    });
  }

  sortBurstEntries(entries: Array<{ message: any; text: string; seq: number }>) {
    if (entries.length <= 1) return entries;
    return [...entries].sort((a, b) => {
      const ta = Number(a.message?.createTime) || 0;
      const tb = Number(b.message?.createTime) || 0;
      if (ta > 0 && tb > 0 && ta !== tb) return ta - tb;
      return a.seq - b.seq;
    });
  }

  async ensureSenderName(message: any): Promise<void> {
    if (!message || message.chatType !== 'group' || message.senderName || !message.senderId || !message.chatId) {
      return;
    }
    const cached = this.connection?.memberNameById?.(message.chatId, message.senderId);
    if (cached) {
      message.senderName = cached;
      return;
    }
    if (!isBotMessage(message)) return;
    if (typeof this.connection?.ensureBotRoster === 'function') {
      const bots = await this.connection.ensureBotRoster(message.chatId);
      const matched = bots.find((b) => b?.id === message.senderId)?.name ??
        this.connection?.memberNameById?.(message.chatId, message.senderId);
      if (matched) {
        message.senderName = matched;
        return;
      }
    }
    if (typeof this.openApi?.listChatBots === 'function') {
      try {
        const bots = await this.openApi.listChatBots(message.chatId);
        const matched = bots.find((b) => b?.id === message.senderId)?.name;
        if (matched) message.senderName = matched;
      } catch {
        // Best-effort name lookup; prompt proceeds even if unavailable.
      }
    }
  }

  async prepareCoalescedPrompt(batch: Array<{ message: any; text: string; seq: number }>) {
    if (batch.length === 1) {
      const { message, text } = batch[0];
      const quotedImages: any[] = [];
      const [attached, quoted, resolvedText] = await Promise.all([
        this.collectImages(message),
        this.quotedContext(message, quotedImages),
        this.resolveForwardedText(message, text),
        this.ensureSenderName(message),
      ]);
      if (quotedImages.length > 0 && attached.parts.length < MAX_PROMPT_IMAGES) {
        const remaining = MAX_PROMPT_IMAGES - attached.parts.length;
        const added = quotedImages.slice(0, remaining);
        attached.parts.push(...added);
        attached.images = attached.parts.length;
      }
      const prompt = this.composePrompt(message, resolvedText, attached, quoted);
      return { prompt, attached };
    }

    const seenReplyTargets = new Set<string>();
    const lastReplyTarget = batch[batch.length - 1]?.message?.replyToMessageId;
    if (lastReplyTarget) seenReplyTargets.add(lastReplyTarget);

    const resolvedItems = await Promise.all(
      batch.map(async (entry, idx) => {
        const isLast = idx === batch.length - 1;
        const replyTarget = entry.message?.replyToMessageId;
        let skipDuplicateQuote = false;
        if (!isLast && replyTarget) {
          if (seenReplyTargets.has(replyTarget)) {
            skipDuplicateQuote = true;
          } else {
            seenReplyTargets.add(replyTarget);
          }
        }
        const quotedImages: any[] = [];
        const [attached, quoted, resolvedText] = await Promise.all([
          this.collectImages(entry.message),
          skipDuplicateQuote ? Promise.resolve(undefined) : this.quotedContext(entry.message, quotedImages),
          this.resolveForwardedText(entry.message, entry.text),
          this.ensureSenderName(entry.message),
        ]);
        return { message: entry.message, resolvedText, attached, quoted, quotedImages };
      }),
    );

    const mergedParts: any[] = [];
    const mergedFileKeys: string[] = [];
    const mergedFileOwners: Record<string, string> = {};
    const mergedNotes: string[] = [];
    let totalFiles = 0;
    let droppedImages = 0;

    for (const item of resolvedItems) {
      const itemParts = [...item.attached.parts, ...item.quotedImages];
      for (const p of itemParts) {
        if (mergedParts.length < MAX_PROMPT_IMAGES) mergedParts.push(p);
        else droppedImages += 1;
      }
      for (const fk of item.attached.fileKeys ?? []) {
        if (mergedFileKeys.length >= MAX_PROMPT_IMAGES) break;
        mergedFileKeys.push(fk);
        const owner = item.attached.fileOwners?.[fk] || item.message?.messageId;
        if (owner) mergedFileOwners[fk] = owner;
      }
      totalFiles += item.attached.files ?? 0;
      if (item.attached.note) mergedNotes.push(item.attached.note);
    }
    if (droppedImages > 0) {
      mergedNotes.push(`（合并消息中另有 ${droppedImages} 张超出单轮上限的图片已省略）`);
    }

    const last = resolvedItems[resolvedItems.length - 1];
    const isBotRelay = isBotPingMentionRelay(last.message, last.resolvedText) && Boolean(last.quoted);
    const hasTrailingComment = isPlainCommentMessage(last.message, last.resolvedText);
    const contextItems = isBotRelay || hasTrailingComment ? resolvedItems.slice(0, -1) : resolvedItems;

    const formatContextItem = (item: any) => {
      const raw = String(item.resolvedText ?? '').replace(RESOURCE_PLACEHOLDER, ' ');
      const hasFwd = /<forwarded_messages>[\s\S]*<\/forwarded_messages>/.test(raw);
      const cleanBody = hasFwd ? raw.trim() : raw.replace(/[ \t]+/g, ' ').trim();
      const pieces: string[] = [];
      if (item.quoted) pieces.push(`【引用】${item.quoted}`);
      if (cleanBody) pieces.push(cleanBody);
      else if (item.attached.images > 0) pieces.push(`（转发图片 ${item.attached.images} 张）`);
      else if ((item.attached.files ?? 0) > 0) pieces.push(`（转发附件 ${item.attached.files} 个）`);
      return pieces.join('\n');
    };

    const contextBlocks = contextItems.map(formatContextItem).filter(Boolean);
    const anchorMsg = last.message;
    const sender = anchorMsg?.chatType === 'group' && anchorMsg?.senderName ? anchorMsg.senderName : '';
    const sections: string[] = [];

    if (isBotRelay) {
      const quoteHeader = sender ? `【引用（${sender} 的回复）】` : '【引用】';
      sections.push(`${quoteHeader}\n${last.quoted}`);
      const proseContextBlocks = contextItems
        .map((item) => {
          const raw = String(item.resolvedText ?? '').replace(RESOURCE_PLACEHOLDER, ' ').trim();
          const pieces = [item.quoted ? `【引用】${item.quoted}` : '', raw].filter(Boolean);
          return pieces.join('\n');
        })
        .filter(Boolean);
      if (proseContextBlocks.length > 0) {
        sections.push(`【同轮补充上下文】\n${proseContextBlocks.join('\n\n')}`);
      }
      sections.push(
        sender
          ? `${sender}：（在上方回复中 @ 了你，请结合引用内容与附件继续处理）`
          : '协作机器人已在上方回复中 @ 了你，请结合引用内容与附件继续处理。',
      );
    } else if (hasTrailingComment) {
      const rawComment = String(last.resolvedText ?? '').replace(RESOURCE_PLACEHOLDER, ' ').replace(/[ \t]+/g, ' ').trim();
      const commentLines: string[] = [];
      if (last.quoted) commentLines.push(`【引用】${last.quoted}`);
      if (rawComment) commentLines.push(sender ? `${sender}：${rawComment}` : rawComment);
      if (contextBlocks.length > 0) {
        sections.push(`【转发上下文】\n${contextBlocks.join('\n\n')}`);
      }
      if (commentLines.length > 0) {
        sections.push(`【留言备注】\n${commentLines.join('\n')}`);
      }
    } else if (contextBlocks.length > 0) {
      const joinedContext = contextBlocks.join('\n\n');
      const bodyWithDefault = `${joinedContext}\n${MERGE_FORWARD_DEFAULT_INSTRUCTION}`;
      sections.push(sender ? `${sender}：\n${bodyWithDefault}` : bodyWithDefault);
    }

    if (mergedNotes.length > 0) sections.push(mergedNotes.join('\n'));
    const prompt = sections.filter(Boolean).join('\n\n');

    return {
      prompt,
      attached: {
        parts: mergedParts,
        images: mergedParts.length,
        files: totalFiles,
        fileKeys: mergedFileKeys,
        ...(Object.keys(mergedFileOwners).length > 0 ? { fileOwners: mergedFileOwners } : {}),
        ...(mergedNotes.length > 0 ? { note: mergedNotes.join('\n') } : {}),
      },
    };
  }

  /**
   * Build the text admitted as the user message.
   *
   * A group chat maps to ONE session, so the sender's name is prefixed — without it the agent
   * cannot tell several people apart inside one conversation. Direct messages need no prefix.
   *
   * @param {object} message
   * @param {string} text The normalised content, which may still carry placeholders.
   * @param {{parts: object[], note?: string, images: number, files?: number}} [attached] From {@link collectImages}.
   * @param {string} [quoted] What the message replied to, from {@link quotedContext}.
   */
  composePrompt(message, text, attached: any = { parts: [], images: 0, files: 0 }, quoted) {
    // **An engine slash command is sent exactly as typed.** The engine recognises one only when the
    // prompt starts with `/name`, so the speaker prefix (`王文杰：/review`) and a quoted message in front
    // of it turned every command typed in a group into an ordinary question. Attachments still travel.
    const passthrough = enginePassthrough(String(text ?? '').replace(RESOURCE_PLACEHOLDER, ' '));
    if (passthrough) return attached.note ? `${passthrough.text}\n${attached.note}` : passthrough.text;
    // Placeholders first: what is left is what the person actually typed.
    const raw = String(text ?? '').replace(RESOURCE_PLACEHOLDER, ' ');
    const hasForwardedBlock = /<forwarded_messages>[\s\S]*<\/forwarded_messages>/.test(raw);
    let body = hasForwardedBlock
      ? raw.trim()
      : raw.replace(/[ \t]+/g, ' ').trim();
    if (
      hasForwardedBlock &&
      !quoted &&
      /^<forwarded_messages>[\s\S]*<\/forwarded_messages>$/.test(body)
    ) {
      body = `${body}\n${MERGE_FORWARD_DEFAULT_INSTRUCTION}`;
    }
    const sender = message.chatType === 'group' && message.senderName ? message.senderName : '';
    const parts: any[] = [];
    if (isBotPingMentionRelay(message, text) && quoted) {
      const quoteHeader = sender ? `【引用（${sender} 的回复）】` : '【引用】';
      parts.push(`${quoteHeader}\n${quoted}`);
      parts.push(
        sender
          ? `${sender}：（在上方回复中 @ 了你，请结合引用内容继续处理）`
          : '协作机器人已在上方回复中 @ 了你，请结合引用内容继续处理。',
      );
      if (attached.note) parts.push(attached.note);
      return parts.filter(Boolean).join('\n');
    }
    // **The quote leads, because it is the context the sentence is about.** Without it a reply like
    // 「这个也改一下」 arrives with no antecedent at all — the id the platform sent was the only trace
    // of it, and nothing read that.
    if (quoted) parts.push(isBotMessage(message) && quoted.includes('\n') ? `【引用】\n${quoted}` : `【引用】${quoted}`);
    if (body) parts.push(sender ? `${sender}：${body}` : body);
    else if (attached.images > 0) parts.push(sender ? `${sender} 发来 ${attached.images} 张图片` : '');
    else if (attached.files > 0) parts.push(sender ? `${sender} 发来 ${attached.files} 个附件` : '');
    if (attached.note) parts.push(attached.note);
    return parts.filter(Boolean).join('\n');
  }

  /**
   * Recover a `<forwarded_messages/>` or `<forwarded_messages status="fetch_failed"/>` placeholder via
   * `openApi.getMessage` when the SDK's own `convertMergeForward` did not expand the child items.
   *
   * @param {{messageId?: string}} message
   * @param {string} text
   * @returns {Promise<string>}
   */
  async fetchMergeForwardMessage(message) {
    if (!message?.messageId || !this.openApi?.getMessage) return undefined;
    if (!message._mergeForwardDetailPromise) {
      message._mergeForwardDetailPromise = Promise.resolve(this.openApi.getMessage(message.messageId)).catch((err) => {
        delete message._mergeForwardDetailPromise;
        throw err;
      });
    }
    return message._mergeForwardDetailPromise;
  }

  /**
   * The card behind a `[interactive card]` placeholder, fetched once per message.
   *
   * @param {{messageId?: string}} message
   * @returns {Promise<{msgType?: string, text?: string} | undefined>}
   */
  async fetchCardMessage(message) {
    if (!message?.messageId || !this.openApi?.getMessage) return undefined;
    if (!message._cardDetailPromise) {
      message._cardDetailPromise = Promise.resolve(this.openApi.getMessage(message.messageId)).catch((err) => {
        delete message._cardDetailPromise;
        throw err;
      });
    }
    return message._cardDetailPromise;
  }

  /**
   * Recover a `<forwarded_messages/>` placeholder, or a card that arrived as `[interactive card]`, from
   * the message itself.
   *
   * Both are the same story one level apart: the event's payload is not the content. A merged forward
   * carries only its root until the child items are fetched, and a card carries a degraded body whose
   * only prose is 「请升级至最新版本客户端」. Each therefore has its own fetch, and each keeps the raw
   * text on failure — a message that cannot be enriched must still reach the model.
   *
   * @param {{messageId?: string}} message
   * @param {string} text
   * @returns {Promise<string>}
   */
  async resolveForwardedText(message, text) {
    const raw = String(text ?? '');
    const mergePlaceholder = /<forwarded_messages(?:\s+status="fetch_failed")?\s*\/>/;
    if (mergePlaceholder.test(raw)) {
      if (!message?.messageId || !this.openApi?.getMessage) return raw;
      try {
        const fetched = await this.fetchMergeForwardMessage(message);
        if (fetched?.msgType === 'merge_forward' && fetched.text) {
          return raw.replace(mergePlaceholder, fetched.text);
        }
      } catch (error) {
        this.log.warn('could not expand forwarded messages', {
          messageId: message.messageId,
          error: String(error?.message ?? error),
        });
      }
      return raw;
    }
    if (!isCardPlaceholderText(message, raw)) return raw;
    if (!message?.messageId || !this.openApi?.getMessage) return raw;
    try {
      const fetched = await this.fetchCardMessage(message);
      if (fetched?.msgType === 'interactive' && fetched.text) return fetched.text;
    } catch (error) {
      this.log.warn('could not read the forwarded card', {
        messageId: message.messageId,
        error: String(error?.message ?? error),
      });
    }
    return raw;
  }

  /**
   * What the reader replied to, as one line of prompt text.
   *
   * The normaliser gives a reply only `replyToMessageId`; Feishu will hand back the quoted message's own
   * content for one authenticated call. Bounded and best-effort on purpose: a quote that cannot be
   * fetched (deleted, too old, a rate limit) must not cost the reader their turn — the message goes
   * through with a line saying what could not be read, exactly as an unreadable image does.
   *
   * @param {{replyToMessageId?: string, messageId?: string}} message
   * @param {object[]} [quotedImageParts] Optional collector for image parts downloaded from the quoted message.
   * @returns {Promise<string | undefined>}
   */
  async quotedContext(message, quotedImageParts) {
    const id = message?.replyToMessageId;
    if (!id) return undefined;
    const multiline = isBotMessage(message);
    const maxChars = multiline ? BOT_QUOTE_MAX_CHARS : QUOTE_MAX_CHARS;
    const remembered = normalizeQuotedText(this.replies?.answerForMessage?.(id), multiline);
    if (remembered) {
      return remembered.length > maxChars
        ? `${remembered.slice(0, maxChars)}…（引用已截断）`
        : remembered;
    }
    if (!this.openApi?.getMessage) return undefined;
    try {
      const quoted = await this.openApi.getMessage(id);
      if (quoted?.msgType === 'merge_forward') {
        const forwarded = String(quoted?.text ?? '').trim();
        let fwdAttachmentNote = '';
        if (Array.isArray(quoted?.resources) && quoted.resources.length > 0) {
          const quotedAttached = await this.collectImages({
            messageId: id,
            msgType: 'merge_forward',
            resources: quoted.resources,
          });
          if (Array.isArray(quotedImageParts) && quotedAttached.parts.length > 0) {
            quotedImageParts.push(...quotedAttached.parts);
          }
          const pieces: string[] = [];
          if (quotedAttached.images > 0) pieces.push(`已附带被引用的 ${quotedAttached.images} 张图片`);
          if (quotedAttached.note) pieces.push(quotedAttached.note);
          fwdAttachmentNote = pieces.join(' ');
        }
        if (!forwarded && !fwdAttachmentNote) return '（被引用的合并转发记录无法读取）';
        const fwdMax = Math.max(MERGE_FORWARD_MAX_CHARS, maxChars);
        const clippedFwd =
          forwarded.length > fwdMax
            ? `${forwarded.slice(0, fwdMax)}…（引用已截断）`
            : forwarded;
        return [clippedFwd, fwdAttachmentNote].filter(Boolean).join('\n');
      }
      let attachmentSummary = '';
      if (Array.isArray(quoted?.resources) && quoted.resources.length > 0) {
        const quotedAttached = await this.collectImages({
          messageId: id,
          resources: quoted.resources,
        });
        if (Array.isArray(quotedImageParts) && quotedAttached.parts.length > 0) {
          quotedImageParts.push(...quotedAttached.parts);
        }
        const pieces: any[] = [];
        if (quotedAttached.images > 0) pieces.push(`已附带被引用的 ${quotedAttached.images} 张图片`);
        if (quotedAttached.note) pieces.push(quotedAttached.note);
        attachmentSummary = pieces.join(' ');
      }
      const rawText = normalizeQuotedText(quoted?.text, multiline);
      const isCotPlaceholder = quoted?.msgType === 'post' && (rawText === 'Working' || rawText === 'Completed');
      const text = isCotPlaceholder ? '' : rawText;
      const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}…（引用已截断）` : text;
      if (clipped && attachmentSummary) return multiline ? `${clipped}\n${attachmentSummary}` : `${clipped} ${attachmentSummary}`;
      if (clipped) return clipped;
      if (attachmentSummary) return attachmentSummary;
      if (isCotPlaceholder) return '（被引用的是一条历史思考过程消息）';
      if (quoted?.msgType === 'interactive') return '（被引用的是一条历史交互卡片消息）';
      // Capped: a quote is context, not the question, and a long pasted document must not become the
      // whole prompt. What was cut is said, so the model can ask for it.
      return '（被引用的是一条卡片或附件，无法作为文字读取）';
    } catch (error) {
      this.log.warn('could not read the quoted message', {
        messageId: message?.messageId,
        quoted: id,
        error: String(error?.message ?? error),
      });
      return '（被引用的消息没能读取）';
    }
  }

  /**
   * Fetch the images and downloadable files attached to a message.
   *
   * Images become prompt parts (`{type: 'image', data, mediaType, name}`), while downloadable files
   * (`file`, `audio`, `video`) are saved to a local inbox directory so the Agent (`dsh` or `cursor`)
   * can inspect them directly with its file/shell tools. Anything that cannot be fetched is reported
   * in the prompt instead of being silently dropped.
   *
   * @returns {Promise<{parts: object[], images: number, files?: number, note?: string, fileKeys: string[]}>}
   */
  async collectImages(message) {
    const rawType = String(message?.rawContentType ?? message?.msgType ?? '');
    const isMergeForward =
      rawType === 'merge_forward' || /<forwarded_messages[\s/>]/.test(String(message?.content ?? ''));
    let rawResources: any[] = Array.isArray(message?.resources) ? message.resources : [];
    // `@larksuite/channel` flattens child resources inside a `merge_forward` without recording each
    // child's `message_id` and mixes in Card 2.0 fallback icons (`spinner.gif`). Resolve the child map
    // via `getMessage` so real images/files download under their child `message_id` instead of failing
    // with `File not in msg.`.
    if (
      isMergeForward &&
      rawResources.length > 0 &&
      rawResources.some((r) => !r?.messageId) &&
      message?.messageId &&
      this.openApi?.getMessage
    ) {
      try {
        const detail = await this.fetchMergeForwardMessage(message);
        if (detail?.msgType === 'merge_forward') {
          rawResources = Array.isArray(detail.resources) ? detail.resources : [];
        }
      } catch {
        // Keep original resources on lookup failure.
      }
    }

    const resources = rawResources.filter(
      (resource) => resource?.type === 'image' && resource.fileKey,
    );
    const downloadableFiles = rawResources.filter(
      (resource) => DOWNLOADABLE_RESOURCE_TYPES.has(resource?.type) && resource.fileKey,
    );
    const others = rawResources.filter(
      (resource) =>
        resource?.type !== 'image' &&
        !(DOWNLOADABLE_RESOURCE_TYPES.has(resource?.type) && resource.fileKey) &&
        RESOURCE_LABEL[resource.type],
    );
    const notes: any[] = [];
    const fileOwners: Record<string, string> = {};

    const chosen = resources.slice(0, MAX_PROMPT_IMAGES);
    if (resources.length > chosen.length) {
      notes.push(`（本条消息共 ${resources.length} 张图片，只取了前 ${chosen.length} 张）`);
    }

    const parts: any[] = [];
    const keptFileKeys: string[] = [];
    if (chosen.length > 0 && this.openApi?.downloadMessageResource) {
      // **In parallel, never one after another.** The SDK dispatches a chat's messages serially, so
      // this download runs *inside* the chat's queue: every second spent here is a second during
      // which that chat's next message — including a typed /stop — sits waiting. Parallel fetches
      // bound the worst case at one download's timeout instead of four of them end to end.
      const fetched = await Promise.all(
        chosen.map(async (resource) => {
          const targetMsgId = resource.messageId || message.messageId;
          try {
            const part = await this.fetchImagePart(targetMsgId, resource.fileKey);
            return { part, fileKey: String(resource.fileKey), ownerId: targetMsgId };
          } catch (error) {
            const errMsg = String(error?.message ?? error);
            if (isMergeForward && /File not in msg/i.test(errMsg)) {
              this.log.debug('skipping non-message card asset inside merge_forward', {
                messageId: targetMsgId,
                fileKey: resource.fileKey,
              });
              return { skipped: true };
            }
            this.log.warn('could not fetch an image from feishu', {
              messageId: targetMsgId,
              error: errMsg,
            });
            return { note: `（有 1 张图片没能取回：${errMsg}）`, fileKey: String(resource.fileKey), ownerId: targetMsgId };
          }
        }),
      );
      // `Promise.all` preserves order, so the pictures stay in the order they were sent.
      for (const entry of fetched) {
        if (entry.skipped) continue;
        if (entry.fileKey) {
          keptFileKeys.push(entry.fileKey);
          if (entry.ownerId && entry.ownerId !== message.messageId) {
            fileOwners[entry.fileKey] = entry.ownerId;
          }
        }
        if (entry.part) parts.push(entry.part);
        else if (entry.note) notes.push(entry.note);
      }
    } else if (chosen.length > 0) {
      for (const r of chosen) keptFileKeys.push(String(r.fileKey));
      notes.push('（本渠道无法下载图片）');
    }

    const chosenFiles = downloadableFiles.slice(0, MAX_PROMPT_FILES);
    if (downloadableFiles.length > chosenFiles.length) {
      notes.push(`（本条消息共 ${downloadableFiles.length} 个文件附件，只取了前 ${chosenFiles.length} 个）`);
    }
    let savedFilesCount = 0;
    if (chosenFiles.length > 0 && this.openApi?.downloadMessageResource) {
      const fetchedFiles = await Promise.all(
        chosenFiles.map(async (resource) => {
          const label = RESOURCE_LABEL[resource.type] ?? '文件';
          const targetMsgId = resource.messageId || message.messageId;
          try {
            const saved = await this.fetchFileAttachment(targetMsgId, resource);
            return {
              ok: true,
              note: `（本条消息附带${label} ${saved.name}，已下载至本地路径：${saved.path}，可直接读取处理。）`,
            };
          } catch (error) {
            const errMsg = String(error?.message ?? error);
            if (isMergeForward && /File not in msg/i.test(errMsg)) {
              return { skipped: true };
            }
            this.log.warn('could not fetch a file resource from feishu', {
              messageId: targetMsgId,
              fileKey: resource.fileKey,
              error: errMsg,
            });
            const named = resource.fileName ? ` ${resource.fileName}` : '';
            return {
              ok: false,
              note: `（本条消息附带：${label}${named}，未能自动下载（${errMsg}）。如需处理请把文件放到工作区，或直接粘贴文本。）`,
            };
          }
        }),
      );
      for (const entry of fetchedFiles) {
        if ((entry as any).skipped) continue;
        if (entry.ok) savedFilesCount += 1;
        if (entry.note) notes.push(entry.note);
      }
    } else if (chosenFiles.length > 0) {
      const described = chosenFiles.map((resource) => RESOURCE_LABEL[resource.type]).join('、');
      const names = chosenFiles
        .map((resource) => resource.fileName)
        .filter((name) => typeof name === 'string' && name)
        .slice(0, 3)
        .join('、');
      notes.push(
        `（本条消息附带：${described}${names ? ` ${names}` : ''}。文件内容尚未接入本渠道，` +
          '如需处理请把文件放到工作区，或让用户粘贴文本。）',
      );
    }

    if (others.length > 0) {
      const described = others.map((resource) => RESOURCE_LABEL[resource.type]).join('、');
      const names = others
        .map((resource) => resource.fileName)
        .filter((name) => typeof name === 'string' && name)
        .slice(0, 3)
        .join('、');
      notes.push(
        `（本条消息附带：${described}${names ? ` ${names}` : ''}。文件内容尚未接入本渠道，` +
          '如需处理请把文件放到工作区，或让用户粘贴文本。）',
      );
    }

    return {
      parts,
      images: parts.length,
      files: savedFilesCount,
      fileKeys: keptFileKeys,
      ...(Object.keys(fileOwners).length > 0 ? { fileOwners } : {}),
      ...(notes.length ? { note: notes.join('\n') } : {}),
    };
  }

  /**
   * The image parts for a message that was answered before, for a retry.
   *
   * Re-downloaded rather than remembered: the only durable copy is the one in Feishu, and holding a
   * base64 body per finished card would cost megabytes of memory for a button that is rarely pressed.
   *
   * @param {{messageId?: string, fileKeys?: string[], fileOwners?: Record<string, string>}} [attachments]
   * @returns {Promise<object[]>} Prompt parts; empty when nothing can be fetched, never a throw.
   */
  async imagePartsFor(attachments: any = {}) {
    const fileKeys = (Array.isArray(attachments.fileKeys) ? attachments.fileKeys : []).slice(
      0,
      MAX_PROMPT_IMAGES,
    );
    if (!attachments.messageId || fileKeys.length === 0 || !this.openApi?.downloadMessageResource) {
      return [];
    }
    // Parallel for the same reason `collectImages` is: the worst case must be one timeout, not four.
    const fetched = await Promise.all(
      fileKeys.map(async (fileKey) => {
        const ownerMsgId = attachments.fileOwners?.[fileKey] || attachments.messageId;
        try {
          return await this.fetchImagePart(ownerMsgId, fileKey);
        } catch (error) {
          this.log.warn('could not re-fetch an image for a retry', {
            messageId: ownerMsgId,
            error: String(error?.message ?? error),
          });
          return undefined;
        }
      }),
    );
    return fetched.filter(Boolean);
  }

  /**
   * Download one image and shape it as a prompt part.
   *
   * The single place the wire form is built — `{type, data, mediaType, name}` with canonical base64 —
   * so the first attempt and a retry cannot disagree about it, and a change to the shape is one edit.
   *
   * @param {string} messageId
   * @param {string} fileKey
   * @returns {Promise<object>} A prompt content part.
   */
  async fetchImagePart(messageId, fileKey) {
    const { bytes, mediaType } = await this.openApi.downloadMessageResource({
      messageId,
      fileKey,
      type: 'image',
    });
    return {
      type: 'image',
      // The Host validates canonical base64, so this is the exact wire form it accepts.
      data: Buffer.from(bytes).toString('base64'),
      mediaType,
      name: `feishu-${String(fileKey).slice(-12)}`,
    };
  }

  /**
   * Download one non-image message resource (`file`, `audio`, `video`) and save it into the local
   * inbox directory so the Agent can inspect it directly via its file/shell tools.
   *
   * @param {string} messageId
   * @param {{type?: string, fileKey: string, fileName?: string}} resource
   * @returns {Promise<{name: string, path: string, size: number}>}
   */
  async fetchFileAttachment(messageId, resource) {
    const { bytes } = await this.openApi.downloadMessageResource({
      messageId,
      fileKey: resource.fileKey,
      type: 'file',
    });
    const shortKey = String(resource.fileKey).replace(/[^a-zA-Z0-9_-]/g, '').slice(-12) || 'attachment';
    const rawName = typeof resource.fileName === 'string' ? basename(resource.fileName.trim()) : '';
    const fallbackExt = resource.type === 'audio' ? '.opus' : resource.type === 'video' ? '.mp4' : '.bin';
    const safeName =
      rawName.replace(/[\x00-\x1f/\\:*?"<>|]/g, '_').replace(/^\.+/, '') ||
      `feishu-${resource.type || 'file'}-${shortKey}${fallbackExt}`;
    const safeMsgId = String(messageId || 'msg').replace(/[^a-zA-Z0-9_-]/g, '').slice(-24) || 'msg';
    const inboxRoot = join(tmpdir(), 'dsh-feishu-inbox');
    const dir = join(inboxRoot, `${safeMsgId}-${shortKey}`);
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, safeName);
    await writeFile(filePath, bytes);
    void readdir(inboxRoot)
      .then(async (names) => {
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        for (const name of names.slice(0, 64)) {
          if (name === `${safeMsgId}-${shortKey}`) continue;
          const p = join(inboxRoot, name);
          const st = await stat(p).catch(() => null);
          if (st && st.mtimeMs < cutoff && st.ctimeMs < cutoff) {
            await rm(p, { recursive: true, force: true }).catch(() => {});
          }
        }
      })
      .catch(() => {});
    return { name: safeName, path: filePath, size: bytes.byteLength };
  }

  /**
   * Prompt idempotency key.
   *
   * Feishu redelivers an event when the socket reconnects or the handler is slow. Deriving the
   * id from the platform's own `event_id` makes the Harness drop the duplicate instead of
   * appending the same message twice.
   */
  requestIdOf(message) {
    const eventId = message.raw?.event_id ?? message.raw?.header?.event_id;
    if (typeof eventId === 'string' && eventId) return `feishu:${eventId}`;
    return `feishu:${message.messageId}`;
  }

  /**
   * Handle Feishu's `im.message.recalled_v1` event.
   *
   * When a user recalls a message in Feishu:
   * - If the message is still waiting in the follow-up queue, removes it from the queue without
   *   affecting the currently running turn.
   * - If the message started the currently running turn or a completed historical turn, cascades:
   *   1. Aborts the running turn (if any) and cancels pending HITL approvals/questions;
   *   2. Recalls (deletes) all bot messages sent from that turn onwards so the chat stays clean;
   *   3. Rewinds the Agent session context to the state before that message and restores workspace
   *      file modifications made during the recalled turns.
   *
   * @param {Record<string, any>} raw
   */
  async onMessageRecalled(raw) {
    const ev = raw?.event ?? raw?.data ?? raw;
    const messageId =
      typeof ev?.message_id === 'string'
        ? ev.message_id.trim()
        : typeof ev?.messageId === 'string'
          ? ev.messageId.trim()
          : '';
    const chatId =
      typeof ev?.chat_id === 'string'
        ? ev.chat_id.trim()
        : typeof ev?.chatId === 'string'
          ? ev.chatId.trim()
          : '';
    if (!messageId) return;

    // Ignore recall events triggered by the bot deleting its own messages.
    if (this.replies?.knownBotMessages?.has?.(messageId)) return;

    this.log.info('received im.message.recalled_v1 event', {
      messageId,
      chatId: chatId || null,
    });
    this.trail?.recordAlways?.('message.recall_received', {
      messageId,
      chatId: chatId || null,
    });

    // Only a message this bot actually accepted. Feishu broadcasts `im.message.recalled_v1` to every
    // bot in the group — a recall or a panel-close delete aimed at another bot of this same gateway
    // must not abort this one. Falling back to the chat id used to rewind whatever turn was latest.
    const conversationKey = this.replies?.conversationForUserMessage?.(messageId);
    if (!conversationKey) return;

    const sessionId = this.state?.sessionFor?.(conversationKey);

    // Case A: The recalled message is still waiting in `queuedTurnInputs` and hasn't been claimed yet.
    const queue = this.replies?.queuedTurnInputs?.get?.(conversationKey);
    if (Array.isArray(queue) && queue.length > 0) {
      const qIdx = queue.findIndex((item) => item?.trigger?.messageId === messageId);
      if (qIdx >= 0) {
        const [removed] = queue.splice(qIdx, 1);
        if (queue.length === 0) this.replies.queuedTurnInputs.delete(conversationKey);
        if (sessionId && removed?.requestId) {
          await this.router
            ?.actOnQueued?.({ sessionId, itemId: removed.requestId, action: 'remove' })
            .catch(() => {});
        }
        const activeState = this.replies?.active?.get?.(conversationKey);
        if (activeState?.sessionId) {
          this.replies?.setQueue?.(
            conversationKey,
            queue.map((q) => ({ id: q.requestId || '', text: q.prompt || '' })),
          );
        }
        this.trail?.recordAlways?.('turn.recalled-queued', {
          conversationKey,
          sessionId: sessionId ?? null,
          userMessageId: messageId,
        });
        return;
      }
    }

    // Case 0: The recalled message is still buffered in `pendingBursts` before submission.
    for (const [bKey, bucket] of this.pendingBursts.entries()) {
      const idx = bucket.entries.findIndex((e: any) => e?.message?.messageId === messageId);
      if (idx >= 0) {
        bucket.entries.splice(idx, 1);
        if (bucket.entries.length === 0) {
          if (bucket.timer) clearTimeout(bucket.timer);
          this.pendingBursts.delete(bKey);
          bucket.resolveLeader([]);
          for (const fn of bucket.followers) fn(null);
        }
        return;
      }
    }

    // Case B: The recalled message belongs to a running or completed turn in `turnHistory`.
    const history = this.replies?.turnHistory?.get?.(conversationKey) ?? [];
    const activeState = this.replies?.active?.get?.(conversationKey);
    const closingState = this.replies?.closing?.get?.(conversationKey);
    const currentTrigger = this.replies?.triggers?.get?.(conversationKey);
    let histIdx = history.findIndex(
      (entry) => entry?.userMessageId === messageId || entry?.aliasMessageIds?.has?.(messageId),
    );
    const isActiveMatch =
      activeState?.trigger?.messageId === messageId ||
      closingState?.trigger?.messageId === messageId ||
      currentTrigger?.messageId === messageId;

    // The id resolved to this conversation, but it is not the active turn and not in history. Do not
    // guess "the latest turn" — that guess is what a sibling bot's recall used to rewind.
    if (histIdx < 0 && !isActiveMatch) return;

    const targetTurnIndex = histIdx >= 0 ? histIdx : Math.max(0, history.length - 1);
    const recalledEntries = histIdx >= 0 ? history.splice(histIdx) : [];
    const steps = Math.max(1, recalledEntries.length);

    if (histIdx >= 0) {
      for (const entry of recalledEntries) {
        if (entry?.userMessageId) {
          this.replies?.userMessageIndex?.delete?.(entry.userMessageId);
        }
      }
      this.replies?.persistTurnHistory?.(conversationKey);
    }

    const botMsgIdsToDelete = new Set<any>();
    for (const entry of recalledEntries) {
      for (const id of entry?.botMessageIds ?? []) {
        if (id) botMsgIdsToDelete.add(id);
      }
    }

    // Also clear any queued follow-up messages that were sent after the recalled turn.
    const leftoverQueue = this.replies?.queuedTurnInputs?.get?.(conversationKey);
    if (Array.isArray(leftoverQueue) && leftoverQueue.length > 0) {
      this.replies.queuedTurnInputs.delete(conversationKey);
      if (sessionId) {
        for (const item of leftoverQueue) {
          if (item?.requestId) {
            await this.router
              ?.actOnQueued?.({ sessionId, itemId: item.requestId, action: 'remove' })
              .catch(() => {});
          }
        }
      }
    }

    // Cancel any pending HITL cards and abort the active turn if one is running.
    const hitlIds = this.hitl?.cancelForConversation?.(conversationKey, { recalled: true }) ?? [];
    for (const id of hitlIds) {
      if (id) botMsgIdsToDelete.add(id);
    }

    if (activeState || closingState) {
      await this.router?.abort?.(conversationKey).catch(() => {});
      const discardedIds = this.replies?.abortAndDiscard?.(conversationKey) ?? [];
      for (const id of discardedIds) {
        if (id) botMsgIdsToDelete.add(id);
      }
    }

    // Delete all bot messages from the recalled turns in parallel.
    const ids: any[] = [...botMsgIdsToDelete];
    await Promise.all(
      ids.map(async (botMsgId) => {
        this.replies?.rememberBotMessageId?.(botMsgId);
        try {
          if (typeof this.openApi?.deleteMessage === 'function') {
            await this.openApi.deleteMessage(botMsgId);
            return;
          }
        } catch (error) {
          this.log?.debug?.('could not delete recalled bot message, falling back to closed card', {
            botMsgId,
            error: String(error?.message ?? error),
          });
        }
        try {
          const ch = this.connection?.channel;
          if (ch?.updateCard) {
            await ch.updateCard(botMsgId, closedPanelCard());
          }
        } catch {}
      }),
    );

    // Rewind the engine session and restore modified workspace files.
    const effectiveSessionId =
      sessionId ||
      recalledEntries.find((e) => e?.sessionId)?.sessionId ||
      activeState?.sessionId;
    let rewindResult = null;
    if (effectiveSessionId && typeof this.router?.rewindSession === 'function') {
      try {
        rewindResult = await this.router.rewindSession(conversationKey, {
          sessionId: effectiveSessionId,
          steps,
          targetTurnIndex,
          restoreFiles: true,
        });
      } catch (error) {
        this.log?.warn?.('failed to rewind session after message recall', {
          conversationKey,
          sessionId: effectiveSessionId,
          steps,
          error: String(error?.message ?? error),
        });
      }
    }

    this.trail?.recordAlways?.('turn.recalled', {
      conversationKey,
      sessionId: effectiveSessionId ?? null,
      userMessageId: messageId,
      steps,
      targetTurnIndex,
      deletedBotMessages: ids.length,
      rewound: Boolean(rewindResult?.rewound),
      restoredFiles: Number(rewindResult?.restoredFiles ?? 0),
    });
  }

  /**
   * Handle `application.bot.menu_v6` (Feishu Bot Custom Menu click in P2P direct chat).
   *
   * Maps the menu item's `event_key` (e.g. `menu`, `new`, `workspace`, `engine`, `model`, `mode`,
   * `skills`, `diff`, `compact`, `doctor`, `update`, `help`, or any custom `/<cmd>` string) to the
   * corresponding slash command and delivers the interactive card into the user's P2P chat.
   */
  async onBotMenu(raw) {
    const ev = raw?.event ?? raw;
    const rawKey = String(ev?.event_key ?? '').trim();
    const openId = String(
      ev?.operator?.operator_id?.open_id ??
        ev?.operator_id?.open_id ??
        ev?.operator?.open_id ??
        '',
    ).trim();
    if (!rawKey || !openId) return;

    const eventId = String(raw?.header?.event_id ?? ev?.event_id ?? `${openId}:${rawKey}:${ev?.timestamp ?? ''}`);
    const now = Date.now();
    if (eventId) {
      const dedupKey = `bot_menu:${eventId}`;
      const seenAt = this.recentMessages.get(dedupKey);
      if (seenAt && now - seenAt < 60_000) return;
      this.rememberDelivery(dedupKey, now);
    }

    const cleanKey = rawKey
      .replace(/^(?:cmd:|menu_|sub_|slash:)/i, '')
      .replace(/^\/+/, '')
      .trim()
      .toLowerCase();
    const commandText = rawKey.startsWith('/') ? rawKey : `/${cleanKey || 'menu'}`;
    const p2pChatId = this.state?.p2pChatForOwner?.(openId);
    const targetChatId = p2pChatId || openId;
    const syntheticMessage = {
      messageId: `om_bot_menu_${Date.now()}`,
      chatId: targetChatId,
      chatType: 'p2p',
      senderId: openId,
      senderName: typeof ev?.operator?.operator_name === 'string' ? ev.operator.operator_name : undefined,
      content: commandText,
    };
    const conversationKey = this.router?.conversationKey?.(syntheticMessage) ?? targetChatId;

    this.trail?.recordAlways?.('bot_menu.clicked', {
      openId,
      eventKey: rawKey,
      command: commandText,
      chatId: p2pChatId ?? null,
    });

    try {
      const card = await this.commands.handleText({
        text: commandText,
        conversationKey,
        message: syntheticMessage,
      });
      if (!card) return;
      if (p2pChatId) {
        await this.sendCard(syntheticMessage, card);
      } else if (typeof this.openApi?.sendMessage === 'function') {
        const sentId = await this.openApi.sendMessage(openId, {
          msgType: 'interactive',
          content: card.pendingCard ? await card.completion : card,
          receiveIdType: 'open_id',
        });
        if (sentId) this.replies?.rememberBotMessageId?.(sentId);
      }
    } catch (error) {
      this.log?.warn?.('failed to handle bot custom menu click', {
        openId,
        eventKey: rawKey,
        error: String(error?.message ?? error),
      });
    }
  }

  /**
   * Ordinary group control cards are private; topics and send failures use legacy public delivery.
   */
  async sendCard(message, card, { allowPublicFallback = true } = {}) {
    if (card.pendingCard) {
      const sent = await this.sendCard(message, card.pendingCard, { allowPublicFallback: false });
      void card.completion.then(async (result) => {
        if (!sent?.messageId) {
          await this.sendCard(message, result, { allowPublicFallback: false });
          return;
        }
        const replacement = await this.panels.updateSent(message, sent, result);
        if (replacement?.messageId && !replacement.private) {
          this.replies?.rememberBotMessageId?.(replacement.messageId);
        }
      }).catch((error) => {
        const why = String(error?.message ?? error);
        this.trail?.recordFailure?.('btw.delivery-failed', { error: why });
        this.log.warn('could not deliver a side-question answer', { error: why });
      });
      return;
    }
    try {
      const sent = await this.panels.send(message, card, { allowPublicFallback });
      if (sent?.messageId && !sent.private) {
        this.replies?.rememberBotMessageId?.(sent.messageId);
        if (message?.messageId && message?.chatId) {
          const convKey = await this.conversationKeyOf(message);
          if (convKey) {
            this.replies?.recordTurnEntry?.(convKey, {
              userMessageId: message.messageId,
              botMessageIds: [sent.messageId],
            });
          }
        }
      }
      this.trail?.recordAlways?.('card.sent', {
        messageId: sent?.messageId ?? null,
        private: sent?.private === true,
        bytes: JSON.stringify(card).length,
      });
      return sent;
    } catch (error) {
      const why = String(error?.message ?? error);
      // **Never silent.** A card that fails to send used to leave the reader with nothing at all —
      // indistinguishable from the bot being offline, and invisible afterwards because the only record
      // was a stdout line. It goes to the trail, and the same thing lands as plain text, which is the one
      // shape that still arrives when the card path is what broke.
      this.trail?.recordFailure?.('card.send-failed', {
        card: card?.header?.title?.content ?? '',
        error: why,
      });
      this.log.warn('failed to send command card', { error: why });
      if (!allowPublicFallback) return;
      try {
        await this.panels.sendError(message, `卡片没有发出去：${why}`);
      } catch (fallbackError) {
        this.log.error('the text fallback could not be sent either', {
          error: String(fallbackError?.message ?? fallbackError),
        });
      }
    }
  }
}
