/**
 * The Feishu long connection: construct, connect, supervise, tear down.
 *
 * Everything Feishu-specific about *transport* lives here. Policy (which chats may talk to
 * the bot) is delegated to the SDK's own `policy` block rather than re-implemented, because the
 * SDK runs it before our handler and emits `reject` with a reason — that is a strictly better
 * place for it than post-hoc filtering. **The one policy deliberately left out is the mention
 * requirement**: it lives in `mentionGate` so a drop can be recorded, and so a group can change
 * the switch without rebuilding the websocket. Slash commands follow that same gate.
 *
 * Facts this module encodes, taken from `@larksuite/channel@0.7.1`'s own types/implementation:
 *  - `transport: 'webhook'` is declared but not wired in 0.7.1 (no public dispatcher accessor),
 *    so the long connection is the only usable transport.
 *  - `on()` is SINGLE-SLOT per event: registering a second `message` handler silently replaces
 *    the first. All dispatch therefore happens inside one composed handler set.
 *  - Inbound text is batched by a 600 ms debounce by default, which would add perceptible
 *    latency and would hide "one message = one prompt" semantics. It is disabled here.
 *  - `cardActions: 'separate'` is required as soon as anything waits on a click: under the
 *    default `'same'`, a click queues behind the chat's in-flight message handler and the
 *    user's 3-second callback budget is spent waiting rather than being answered.
 *  - The bot's own mention is already stripped from `content` by the normalizer, and whether it
 *    was mentioned at all is reported as `mentionedBot` — which is what the channel's own reply
 *    switch reads.
 *
 * @module src/channels/feishu/client/connection
 */

import { formatLogValue, sanitizeLogText } from '../../../shared/log.js';

/**
 * The vendored SDK, **loaded on demand rather than at import time**.
 *
 * The static import this replaced was the whole cost of this module: `lark.js` imported in ~136 ms
 * against ~5 ms for everything else this plugin loads, because the SDK pulls in axios, ws, protobufjs
 * and their transitive closure. The entry module measured 166–172 ms against 33 ms without it — the app
 * paid that on the main thread at startup, before any window was drawn.
 *
 * **Nothing needs it until a connection is actually built.** The plugin is deliberately resident with
 * no credentials ([`Config`](./schema.js) is where they come from), and a plugin with no credentials
 * never reaches `build()`: `start()` returns at its `hasCredentials` guard. So the expensive import
 * moves to the first connect, which is already asynchronous and already has its own timeout — the
 * 136 ms is invisible there and was pure startup latency here.
 *
 * @returns {Promise<Function>} The SDK's `createLarkChannel`.
 */
let sdkLoad;
function loadChannelFactory() {
  // The promise is what is cached, not the module: two connections can be built in the same tick (a
  // settings reconcile and a retry), and caching only the settled value would let both start a load.
  sdkLoad ??= import('@larksuite/channel').then((module) => module.createLarkChannel);
  return sdkLoad;
}

/** Backoff schedule for reconnect attempts, in ms; the last value repeats. */
const RECONNECT_BACKOFF_MS: any[] = [2_000, 5_000, 15_000, 30_000, 60_000];

/** How long a teardown waits for an in-flight handshake before closing what it has. */
const TEARDOWN_HANDSHAKE_WAIT_MS = 3_000;

/**
 * Active WebSocket liveness defaults.
 *
 * Feishu's server sets `PingInterval` to 90–120s and `WSClient.getConnectionStatus()` reports
 * `'connected'` whenever `ws.readyState === OPEN` — which stays true across half-open TCP drops
 * (NAT/VPN timeouts, silent server resets). Sending an active ping after 30s of complete frame
 * silence and checking for a pong within 10s heals silent-dead sockets within ~40s instead of
 * waiting minutes (or indefinitely when `wsConfig.pingTimeout` is unset).
 */
const LIVENESS_CHECK_INTERVAL_MS = 15_000;
const LIVENESS_IDLE_THRESHOLD_MS = 30_000;
const LIVENESS_PONG_TIMEOUT_MS = 10_000;
const LIVENESS_HTTP_PROBE_TIMEOUT_MS = 5_000;
const WS_READY_STATE_OPEN = 1;

async function defaultHttpProbe(domain) {
  const target = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), LIVENESS_HTTP_PROBE_TIMEOUT_MS);
    timer.unref?.();
    try {
      const res = await fetch(target, { method: 'HEAD', signal: ctrl.signal });
      return res.status > 0;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

/** Close one channel, treating a failure as already closed. */
async function disconnectQuietly(channel, log) {
  try {
    await channel?.disconnect?.();
  } catch (error) {
    log?.debug?.('connection did not close cleanly', { error: String(error?.message ?? error) });
  }
}

/** Map our log level onto node-sdk's numeric `LoggerLevel` (fatal=0 … trace=5). */
const SDK_LOG_LEVEL = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

/**
 * Format arguments passed by `@larksuite/channel` / `@larksuiteoapi/node-sdk` `LoggerProxy`.
 * `LoggerProxy` wraps its arguments in a single inner array (`logger.info([msg, meta])`), which
 * `args.map(String)` previously turned into `"msg,[object Object]"`.
 */
function formatSdkLogArgs(args) {
  const flat = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  return flat
    .map((item) => {
      // Axios errors inherit from Error, so identify their shape first. Its request/response objects
      // can include credentials and complete HTTP bodies; only transport diagnostics are useful here.
      if (item && typeof item === 'object' && (item.isAxiosError || (item.config && (item.message || item.code)))) {
        return formatLogValue({
          ...(item.code ? { code: item.code } : {}),
          ...(item.message ? { message: item.message } : {}),
          ...(item.response?.status ? { status: item.response.status } : {}),
          ...(item.response?.data?.code !== undefined ? { apiCode: item.response.data.code } : {}),
          ...(item.response?.data?.msg ? { apiMessage: item.response.data.msg } : {}),
          ...(item.config?.method ? { method: item.config.method } : {}),
          ...(item.config?.url ? { url: item.config.url } : {}),
        });
      }
      if (typeof item === 'string') return sanitizeLogText(item);
      if (item instanceof Error || (item && typeof item === 'object')) return formatLogValue(item);
      return String(item);
    })
    .join(' ');
}

/**
 * Owns one Feishu app's long connection.
 *
 * The SDK's `WSClient` already auto-reconnects, so this supervisor only handles the cases the
 * SDK gives up on: an initial connect that never succeeded, and the keepalive watchdog's
 * `onUnrecoverable`. Both are retried on a backoff schedule until the plugin is disposed.
 */
export class FeishuConnection {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {ReturnType<import('../../../shared/config.js').resolveConfig>} options.config
   * @param {ReturnType<import('../../../shared/log.js').createLogger>} options.log
   * @param {{ onMessage: Function, onCardAction: Function, onReject?: Function, onBotAdded?: Function, onChatEntered?: Function, onMessageRecalled?: Function }} options.handlers
   * @param {(options: object) => any} [options.channelFactory] Test seam; see `this.channelFactory`.
   */
  constructor({ config, log, handlers, channelFactory, liveness }: any) {
    this.config = config;
    this.log = log;
    this.handlers = handlers;
    /** Test seam only: the suite proves reconnect semantics against a channel it controls. */
    this.channelFactory = channelFactory;
    this.livenessConfig = {
      checkIntervalMs: Number(liveness?.checkIntervalMs) > 0 ? Number(liveness.checkIntervalMs) : LIVENESS_CHECK_INTERVAL_MS,
      idleThresholdMs: Number(liveness?.idleThresholdMs) > 0 ? Number(liveness.idleThresholdMs) : LIVENESS_IDLE_THRESHOLD_MS,
      pongTimeoutMs: Number(liveness?.pongTimeoutMs) > 0 ? Number(liveness.pongTimeoutMs) : LIVENESS_PONG_TIMEOUT_MS,
      httpProbe: typeof liveness?.httpProbe === 'function' ? liveness.httpProbe : undefined,
    };
    this.channel = undefined;
    /**
     * Disposers for the raw event subscriptions of the current build.
     *
     * Held so a rebuild can release them: the SDK's `onRawEvent` returns a remover that only knows the
     * handler set it came from, so losing the reference leaks a handler into a client that is gone.
     * @type {Array<() => void>}
     */
    this.rawOff = [];
    this.state = 'idle';
    this.attempts = 0;
    this.connectedAt = undefined;
    this.lastError = undefined;
    /** Connection-relevant config the live channel was built with; see {@link configKey}. */
    this.builtKey = undefined;
    this.retryTimer = undefined;
    /** Set once by {@link stop}: the plugin is going away and must not reconnect. */
    this.disposed = false;
    /** The handshake in flight, so a teardown can close the channel it belongs to; see {@link start}. */
    this.connecting = undefined;
    this.livenessTimer = undefined;
    this.livenessPongTimer = undefined;
    this.observedWsInstance = undefined;
    this.observedWsCleanup = undefined;
    this.lastWsFrameAt = 0;
    this.livenessProbeSentAt = 0;
    this.forcingReconnect = false;
    this.networkDownLogged = false;
  }

  /**
   * Count the merge-forward expansions the SDK has in flight.
   *
   * A forwarded bundle is normalised by fetching its sub-messages first, so the comment a reader leaves
   * with it can reach the bridge before the bundle does. That race is the only reason a plain text
   * message ever needs to wait before it is answered; with this count the bridge waits only while an
   * expansion is actually running, instead of holding every message for 450 ms in case one is.
   *
   * The SDK reaches the method through `this`, so wrapping it on the instance is enough; a build that no
   * longer has it simply never reports an expansion and the bridge falls back to answering at once.
   */
  trackForwardExpansion(channel) {
    this.keepRosterOffInboundPath(channel);
    this.expansionsInFlight = 0;
    const original = channel?.fetchMessageItemsWithRetry;
    if (typeof original !== 'function') return;
    channel.fetchMessageItemsWithRetry = (messageId) => {
      this.expansionsInFlight += 1;
      return Promise.resolve()
        .then(() => original.call(channel, messageId))
        .finally(() => {
          this.expansionsInFlight = Math.max(0, this.expansionsInFlight - 1);
          this.lastExpansionAt = Date.now();
        });
    };
  }

  /**
   * Keep the roster fetch off the inbound path.
   *
   * With `resolveSenderNames` the SDK awaits `chatMembers.get` (up to ten pages) **before** it
   * normalises a message, every time a chat's five-minute roster cache has lapsed, so the first message
   * after a quiet spell paid one or more OpenAPI round trips before the bridge even saw it. The name is
   * only used to prefix group prompts with the speaker. Now a stale roster is refreshed in the
   * background and the message goes through at once: a known speaker keeps their name from the
   * previous roster, and the first message from a brand-new chat goes out unnamed rather than late.
   */
  keepRosterOffInboundPath(channel) {
    const original = channel?.warmChatRoster;
    if (typeof original !== 'function') return;
    // The SDK drops a whole roster once it expires, so the name a speaker had a minute ago would be gone
    // exactly when the background refresh is still running. Names seen are kept here (bounded, oldest
    // chat evicted first) and answer when the live roster cannot.
    const cache = channel.chatMemberCache;
    if (cache && typeof cache.setMembers === 'function' && typeof cache.resolveName === 'function') {
      const known = new Map<string, Map<string, string>>();
      const rememberEntries = (chatId: string, entries: any) => {
        if (!chatId || !Array.isArray(entries)) return;
        const names = known.get(chatId) ?? new Map<string, string>();
        known.delete(chatId);
        for (const entry of entries) if (entry?.id && entry?.name) names.set(entry.id, entry.name);
        while (names.size > 1_000) names.delete(names.keys().next().value as string);
        known.set(chatId, names);
        while (known.size > 500) known.delete(known.keys().next().value as string);
      };
      const setMembers = cache.setMembers.bind(cache);
      const setBots = typeof cache.setBots === 'function' ? cache.setBots.bind(cache) : undefined;
      const resolveName = cache.resolveName.bind(cache);
      cache.setMembers = (chatId, members, source) => {
        setMembers(chatId, members, source);
        rememberEntries(chatId, members);
      };
      if (setBots) {
        cache.setBots = (chatId, bots) => {
          setBots(chatId, bots);
          rememberEntries(chatId, bots);
        };
      }
      cache.resolveName = (chatId, openId) => resolveName(chatId, openId) ?? known.get(chatId)?.get(openId);
      this.knownMemberName = (chatId: string, openId: string) => known.get(chatId)?.get(openId);
      // The same memory answers the other direction, for turning `@姓名` / `@机器人名` in a reply into a mention.
      // A name two members share resolves to nobody: paging the wrong person is worse than paging none.
      this.knownMemberId = (chatId, name) => {
        let found: string | undefined;
        for (const [id, known_] of known.get(chatId) ?? []) {
          if (known_ !== name) continue;
          if (found && found !== id) return undefined;
          found = id;
        }
        return found;
      };
    }
    const refreshing = new Set<string>();
    channel.warmChatRoster = async (chatId) => {
      if (!chatId || refreshing.has(chatId)) return;
      refreshing.add(chatId);
      void Promise.allSettled([
        Promise.resolve().then(() => original.call(channel, chatId)),
        typeof channel.getChatBots === 'function'
          ? Promise.resolve().then(() => channel.getChatBots(chatId))
          : Promise.resolve(),
      ]).finally(() => refreshing.delete(chatId));
    };
  }

  /**
   * `@姓名` / `@机器人名` → open_id for one group, from the roster the inbound path keeps warm; undefined
   * when the name is unknown or shared by two members. Synchronous on purpose: it runs inside the card renderer.
   */
  memberIdByName(chatId: string, name: string): string | undefined {
    if (!chatId || !name) return undefined;
    const live = this.channel?.chatMemberCache?.resolveOpenId?.(chatId, name);
    if (typeof live === 'string') return live;
    return this.knownMemberId?.(chatId, name);
  }

  /**
   * `open_id` → display name (user or bot) for one group from the warm roster, or `undefined` when unknown.
   */
  memberNameById(chatId: string, openId: string): string | undefined {
    if (!chatId || !openId) return undefined;
    const live = this.channel?.chatMemberCache?.resolveName?.(chatId, openId);
    if (typeof live === 'string' && live) return live;
    return this.knownMemberName?.(chatId, openId);
  }

  /**
   * Ensure the group's bot roster (`GET /open-apis/im/v1/chats/:chat_id/members/bots`) is warm in
   * `chatMemberCache` so inbound bot messages carry `senderName` and outbound `@机器人名` resolves on cold start.
   */
  async ensureBotRoster(chatId: string, force = false): Promise<Array<{ id: string; name?: string }>> {
    if (!chatId || typeof this.channel?.getChatBots !== 'function') return [];
    try {
      const bots = await this.channel.getChatBots(chatId, force ? { force: true } : undefined);
      return Array.isArray(bots) ? bots : [];
    } catch {
      return [];
    }
  }

  /**
   * Ensure both human and bot members are in the roster before an outbound `@姓名` is resolved.
   *
   * Inbound traffic warms this cache in the background, so a cold first turn can finish before either
   * list has arrived. `force` bypasses the cache when a name missed and a stale list is the likely cause.
   * A name shared by two members still resolves to nobody.
   */
  async ensureMentionRoster(chatId: string, force = false): Promise<void> {
    if (!chatId) return;
    const options = force ? { force: true } : undefined;
    await Promise.allSettled([
      typeof this.channel?.getChatMembers === 'function'
        ? this.channel.getChatMembers(chatId, options)
        : Promise.resolve(),
      typeof this.channel?.getChatBots === 'function'
        ? this.channel.getChatBots(chatId, options)
        : Promise.resolve(),
    ]);
  }

  /** Whether the credentials the SDK requires are present. */
  hasCredentials() {
    return Boolean(this.config.appId && this.config.appSecret);
  }

  /**
   * Return the live channel, waiting up to `timeoutMs` for a reconnect that is in progress.
   *
   * `this.channel` is `undefined` from `teardown()` until `start()` has built its successor — the
   * length of the old socket's `disconnect()`, usually well under a second, during a rebuild. Any
   * outbound call that runs in that window would silently fail if it only checked `this.channel`
   * synchronously. This helper polls at 200 ms rather than burning a fixed delay: it returns as soon
   * as the channel is back, and gives up cleanly when no reconnect is underway.
   *
   * @param {number} [timeoutMs=5000]
   * @returns {Promise<import('@larksuite/channel').LarkChannel | undefined>}
   */
  async awaitChannel(timeoutMs = 5_000) {
    if (this.channel) return this.channel;
    if (this.disposed) return undefined;
    const deadline = Date.now() + timeoutMs;
    const POLL_MS = 200;
    while (Date.now() < deadline) {
      await new Promise<any>((resolve) => setTimeout(resolve, POLL_MS));
      if (this.channel) return this.channel;
      if (this.disposed) return undefined;
      // Only worth waiting for if a reconnect is actually underway or scheduled.
      const reconnecting =
        this.state === 'connecting' ||
        this.state === 'reconnecting' ||
        Boolean(this.retryTimer || this.rebuildBeforeRetry);
      if (!reconnecting) return undefined;
    }
    return undefined;
  }

  /** Human-readable status for logs and the status surface. */
  snapshot() {
    const sdk = this.channel?.getConnectionStatus?.();
    return {
      state: this.state,
      sdkState: sdk?.state,
      reconnectAttempts: this.attempts,
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      bot: this.channel?.botIdentity
        ? { name: this.channel.botIdentity.name, openId: this.channel.botIdentity.openId }
        : undefined,
    };
  }

  /**
   * The connection-relevant slice of the configuration.
   *
   * A settings write lands in place on a volatile field, so nothing remounts this plugin and
   * nothing reconnects on its own. Comparing this key before and after such a write is how a
   * credential change is noticed; everything outside the key (toggles, the HITL timeout, the log
   * level) is read per use and needs no reconnect.
   *
   * The test for membership is therefore precise: **a field belongs here iff {@link build} consumes
   * it.** Anything else forces a reconnect for a setting the live connection would have picked up
   * anyway.
   */
  configKey() {
    return JSON.stringify([
      this.config.appId,
      this.config.appSecret,
      this.config.domain,
      [...(this.config.allowChats ?? [])].sort(),
    ]);
  }

  /**
   * Build the SDK channel. Separate from {@link start} so a construction error (a bad option
   * shape) is distinguishable from a connection failure.
   *
   * **Deliberately synchronous, and that is load-bearing.** `start()` sets `this.channel` here, and a
   * competing `start()` — two settings reconciles can overlap, since the debounce only collapses a
   * burst — relies on finding it set. An `await` inside this method would open a window in which the
   * field is still `undefined` and a second build would be made, i.e. two websockets on one app, which
   * is the failure the vendor documents as splitting Feishu's delivery between them. The one await
   * this needs (the vendored SDK's own module is loaded on demand — see {@link loadChannelFactory}) is
   * therefore taken in `start()`, *before* the check, and the check is made again after it.
   *
   * @param {Function} [factory] The SDK's `createLarkChannel`, resolved by `start()`. A test injects
   *   its own through the constructor; a direct call falls back to that.
   * @returns {import('@larksuite/channel').LarkChannel}
   */
  build(factory = this.channelFactory) {
    const { config, log } = this;
    this.builtKey = this.configKey();
    /**
     * The channel this build produces. Every callback below compares it with `this.channel` before
     * acting: a channel torn down by a config change keeps firing keepalive and socket events for a
     * moment, and one of those scheduling a reconnect used to rebuild the *new* healthy connection.
     * @type {import('@larksuite/channel').LarkChannel | undefined}
     */
    let channel;
    const current = () => channel !== undefined && this.channel === channel;
    const options: any = {
      appId: config.appId,
      appSecret: config.appSecret,
      transport: 'websocket',
      // Route SDK logs through this plugin's prefixed logger.
      logger: {
        error: (...args) => log.error(`sdk: ${formatSdkLogArgs(args)}`),
        warn: (...args) => log.warn(`sdk: ${formatSdkLogArgs(args)}`),
        info: (...args) => {
          const text = formatSdkLogArgs(args);
          if (
            text.startsWith('channel: keepalive wake-up') ||
            text.includes('receive events or callbacks through persistent connection only available in self-build')
          ) {
            log.debug(`sdk: ${text.replace(/\s+/g, ' ').trim()}`);
            return;
          }
          log.info(`sdk: ${text}`);
        },
        debug: (...args) => log.debug(`sdk: ${formatSdkLogArgs(args)}`),
      },
      loggerLevel: SDK_LOG_LEVEL[config.logLevel] ?? SDK_LOG_LEVEL.info,
      // Give each event its raw body so `event_id` is available for prompt idempotency.
      includeRawEvent: true,
      // Display name in the card header is worth one cached roster lookup per chat.
      resolveSenderNames: true,
      // **`resolveChatMode` is deliberately not enabled.** It buys exactly one field — `msg.chatMode`,
      // a p2p/group/topic classification — and this channel never reads it: the conversation key is
      // built from `chatId`, `threadId` and `senderId`, and `threadId` comes straight off the raw
      // event (`msg.thread_id`), so `per-thread` mode never depended on it. What it costs is a
      // `getChatMode` API call per chat *on the inbound path*, inside the SDK's message handler —
      // where a failure is caught, reported as a channel error, and the user's message is dropped
      // instead of answered. A setting that can only lose messages is not worth a field nobody reads.
      connectTimeoutMs: 20_000,
      handshakeTimeoutMs: 15_000,
      httpTimeoutMs: 30_000,
      wsConfig: {
        pingTimeout: 10,
      },
      keepalive: {
        enabled: true,
        onUnrecoverable: (error) => {
          if (!current()) return;
          this.lastError = String(error?.message ?? error);
          // Said now, not when the retry timer fires: `/status` and `/doctor` read this field, and
          // 「已连接」 for up to a minute after the socket died is the wrong answer to the only question
          // they are asked.
          this.state = 'failed';
          log.error('feishu connection unrecoverable; scheduling reconnect', { error: this.lastError });
          this.scheduleReconnect('keepalive-unrecoverable');
        },
      },
      policy: {
        // **Never mention-filtered here, whatever the reply switch says.** Whether a group message has to
        // @ the bot — including a slash command — is decided by `mentionGate`. This policy runs before
        // every handler, so turning it on would drop the message before the trail can record why. DM
        // policy stays open: the bot is not discoverable in a DM unless the user already has it.
        requireMention: false,
        dmMode: 'open',
        respondToMentionAll: false,
        // Transport-level safety net against runaway bot-to-bot @ storms; `InboundBridge` enforces the
        // finer 8-turn conversational relay limit with a human-facing pause card first.
        botLoopGuard: {
          enabled: true,
          windowMs: 120_000,
          maxBotMentions: 20,
          scope: 'chat',
          onTrip: 'reject',
        },
        ...(config.allowChats.length > 0 ? { groupAllowlist: config.allowChats } : {}),
      },
      safety: {
        // Deliver each message immediately: batching would merge distinct user turns and add
        // latency to every reply.
        batch: { text: { delayMs: 0 } },
        chatQueue: {
          // Disabled at the SDK layer so slash commands (`/status`, `/stop`, `/mode`, `/model`, etc.)
          // can be handled concurrently without waiting behind a running turn or attachment download;
          // non-command prompt admissions are serialized per chat inside `InboundBridge`.
          enabled: false,
          // Card clicks must never wait behind a message handler.
          cardActions: 'separate',
          // Off: a merged batch keeps only the **last** message's sender, thread and id, so in a group
          // B's words were attributed to C, and `/status` + a question became one prompt. Messages
          // still arrive in order, one at a time.
          mergeWhileBusy: false,
        },
      },
      outbound: {
        // Per-element limit is Feishu's; the controller splits into a follow-up card past it.
        streamMaxElementChars: 30_000,
        streamThrottleMs: 120,
        streamThrottleChars: 24,
        streamInitialText: '',
        retry: { maxAttempts: 3, baseDelayMs: 500 },
        ssrfGuard: true,
      },
    };

    if (this.config.domain === 'lark') options.domain = 1; // Domain.Lark

    channel = factory(/** @type {any} */ (options));
    this.channel = channel;
    this.trackForwardExpansion(channel);
    channel.on({
      message: (message) => this.handlers.onMessage(message),
      cardAction: (event) => this.handlers.onCardAction(event),
      reject: (event) => {
        this.log.debug('inbound rejected by policy', {
          reason: event.reason,
          chatId: event.chatId,
        });
        this.handlers.onReject?.(event);
      },
      error: (error) => {
        if (!current()) return;
        this.lastError = String(error?.message ?? error);
        this.log.warn('feishu channel error', { code: error?.code, error: this.lastError });
      },
      reconnecting: () => {
        if (!current()) return;
        this.state = 'reconnecting';
        this.livenessProbeSentAt = 0;
        if (this.livenessPongTimer) {
          clearTimeout(this.livenessPongTimer);
          this.livenessPongTimer = undefined;
        }
        this.log.warn('feishu websocket reconnecting');
      },
      reconnected: () => {
        if (!current()) return;
        this.state = 'connected';
        this.connectedAt = Date.now();
        this.attempts = 0;
        this.lastError = undefined;
        this.lastWsFrameAt = Date.now();
        this.livenessProbeSentAt = 0;
        this.syncObservedSocket(channel);
        this.log.info('feishu websocket reconnected');
      },
      // The SDK wraps this event. Record the invitation so the group can bind on first contact.
      botAdded: (event) => {
        if (!current()) return;
        if (event?.chatId) void this.ensureBotRoster(event.chatId, true).catch(() => {});
        void Promise.resolve(this.handlers.onBotAdded?.(event)).catch((error) => {
          log.warn('the bot-added event could not be handled', { error: String(error?.message ?? error) });
        });
      },
    });

    /**
     * The three group events the SDK does not wrap.
     *
     * **`onRawEvent`, not a second connection.** The vendor documents the reason at the method: for one
     * app, a second long connection makes Feishu split delivery between them, and the channel's own IM
     * traffic starts disappearing. A raw subscription rides the connection this channel already has.
     *
     * Two consequences worth knowing. These handlers run **outside** the SDK's safety pipeline (no
     * dedup, no per-chat lock, no loop guard), so each one must be idempotent — all three here are,
     * because every one of them either compares against recorded state or writes a fact twice the same
     * way. And the app must actually subscribe to the event in the developer console: an unsubscribed
     * type simply never arrives, with no error anywhere, which is what `/doctor` is for.
     */
    this.rawOff = [];
    const watchRaw = (eventType, handlerName) => {
      if (typeof channel.onRawEvent !== 'function') return;
      const off = channel.onRawEvent(eventType, (raw) => {
        if (!current()) return;
        void Promise.resolve(this.handlers[handlerName]?.(raw)).catch((error) => {
          log.warn(`${eventType} could not be handled`, { error: String(error?.message ?? error) });
        });
      });
      if (typeof off === 'function') this.rawOff.push(off);
    };
    watchRaw('im.chat.updated_v1', 'onChatUpdated');
    watchRaw('im.chat.member.bot.deleted_v1', 'onBotRemoved');
    watchRaw('im.chat.disbanded_v1', 'onChatDisbanded');
    watchRaw('im.chat.access_event.bot_p2p_chat_entered_v1', 'onChatEntered');
    watchRaw('im.message.recalled_v1', 'onMessageRecalled');
    watchRaw('application.bot.menu_v6', 'onBotMenu');

    return channel;
  }

  /** Connect, retrying on the backoff schedule until it succeeds or the plugin is disposed. */
  async start() {
    if (this.disposed) return;
    if (!this.hasCredentials()) {
      // No credentials is a legitimate resident state: the UI form is where they come from.
      this.state = 'idle';
      return;
    }
    if (this.rebuildBeforeRetry) {
      // A retry after an unrecoverable socket: tear the old channel down first, so `build()` gives a
      // genuinely new client instead of one whose `connect()` is already resolved (see above).
      // `teardown` resets the attempt counter (it is also the config-change path, where starting the
      // backoff over is right); a retry chain must keep its place in the schedule instead.
      this.rebuildBeforeRetry = false;
      this.state = 'reconnecting';
      const attempts = this.attempts;
      await this.teardown();
      this.attempts = attempts;
    }
    // **The SDK is loaded here, before any state is read, and the state is checked again after it.**
    // A static import at the top of this file put the vendored tree (axios, ws, protobufjs — 136 ms of
    // this machine's startup) on the app's boot path for a connection that a plugin without credentials
    // never makes. This is the one suspension point it moved to, and it is the reason `build()` itself
    // stays synchronous: `this.channel` is set there, and a competing `start()` — two settings
    // reconciles can overlap — has to find it set rather than race a second websocket into existence.
    const factory = this.channelFactory ?? (await loadChannelFactory());
    // Re-checked, because a dispose or a teardown can land inside that load: `stop()` clears
    // `this.channel`, and building anyway would install a channel nobody is holding.
    if (this.disposed) return;
    const channel = this.channel ?? this.build(factory);
    this.state = 'connecting';
    this.log.debug('connecting to feishu', {
      domain: this.config.domain,
      appId: `${this.config.appId.slice(0, 8)}…`,
    });
    try {
      const handshake =
        this.connecting?.channel === channel ? this.connecting.handshake : channel.connect();
      this.connecting = { channel, handshake };
      try {
        await handshake;
      } finally {
        if (this.connecting?.channel === channel) this.connecting = undefined;
      }
      // Torn down while the handshake was in flight (a config change, `stop`, an HMR reload): this
      // result belongs to a channel that no longer exists, and reporting it — or scheduling a retry for
      // it — would act on whatever replaced it. **It is also closed here.** The SDK's `disconnect()` is
      // a no-op until `connect()` has resolved, so the teardown that superseded it closed nothing, and
      // the socket that opens now would stay up with the old instance's handlers: Feishu splits event
      // delivery across every live connection of one app, and whatever lands on this one is lost.
      if (this.channel !== channel || this.disposed) {
        await disconnectQuietly(channel, this.log);
        return;
      }
      this.state = 'connected';
      this.connectedAt = Date.now();
      this.attempts = 0;
      this.lastError = undefined;
      this.lastWsFrameAt = Date.now();
      this.livenessProbeSentAt = 0;
      this.networkDownLogged = false;
      this.startLivenessWatchdog(channel);
      this.log.info('feishu channel connected', {
        bot: channel.botIdentity?.name,
        appId: `${this.config.appId.slice(0, 8)}…`,
        streaming: this.config.streaming,
      });
    } catch (error) {
      if (this.channel !== channel) return;
      const errMsg = String(error?.message ?? error);
      const errCode = String(error?.code ?? error?.cause?.code ?? '');
      if (
        process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' &&
        (/UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT/i.test(
          errCode,
        ) ||
          /unable to verify the first certificate|unable to get local issuer certificate|self[- ]signed certificate|--use-system-ca/i.test(
            errMsg,
          ))
      ) {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        this.log.warn('检测到企业内网/系统代理证书链校验限制，已自动启用证书兼容模式并重连飞书通道', {
          code: errCode || undefined,
          error: errMsg,
        });
        this.rebuildBeforeRetry = true;
        await this.start();
        return;
      }
      this.state = 'failed';
      this.lastError = errMsg;
      this.log.error('feishu channel connect failed', { error: this.lastError });
      this.scheduleReconnect('connect-failed');
    }
  }

  /** One pending retry at a time, with capped exponential backoff. */
  scheduleReconnect(reason) {
    if (this.disposed || this.retryTimer) return;
    // **The old channel is dropped before the retry, not reused.** The SDK's `connect()` returns its
    // cached `connectPromise` once the first handshake resolved and never clears it, so calling it
    // again on the same channel resolves instantly and reports success while the socket stays dead —
    // the supervisor's own recovery was a no-op that looked like a reconnect. Only an unrecoverable
    // socket reaches here, so rebuilding is both safe and the point.
    const delay = RECONNECT_BACKOFF_MS[Math.min(this.attempts, RECONNECT_BACKOFF_MS.length - 1)];
    this.attempts += 1;
    this.log.warn('retrying feishu connection', { reason, attempt: this.attempts, delayMs: delay });
    this.rebuildBeforeRetry = true;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      // A reconnect attempt that throws must not become an unhandled rejection: this runs from a
      // timer, and Node ends the process on those.
      void this.start().catch((error) => {
        this.lastError = String(error?.message ?? error);
        this.log.error('feishu reconnect attempt failed', { error: this.lastError });
        this.scheduleReconnect('reconnect-threw');
      });
    }, delay);
    // Do not hold the Host's event loop open for a retry.
    this.retryTimer.unref?.();
  }

  /**
   * Reconcile the live connection with the current configuration.
   *
   * The single entry point for both startup and a settings write, because a volatile field updates
   * in place and nothing else would notice. Returns what it did, so the caller can log a reason
   * instead of silently reconnecting.
   *
   * @returns {Promise<'unchanged' | 'started' | 'restarted' | 'stopped' | 'idle' | 'disposed'>}
   */
  async applyConfig() {
    if (this.disposed) return 'disposed';

    if (!this.hasCredentials()) {
      // Configured-but-empty is a normal state: the plugin stays resident so the user can fill the
      // credentials in from the UI, which is the only order that lets them do so.
      if (this.channel || this.retryTimer) {
        this.log.warn('credentials removed; feishu channel is idle');
        await this.teardown();
        this.state = 'idle';
        return 'stopped';
      }
      this.state = 'idle';
      return 'idle';
    }

    if (this.configKey() === this.builtKey) return 'unchanged';

    const wasConnected = Boolean(this.channel);
    await this.teardown();
    await this.start();
    return wasConnected ? 'restarted' : 'started';
  }

  /**
   * Drop the live connection and any pending retry, without marking the plugin disposed.
   *
   * @returns {Promise<void>}
   */
  async teardown() {
    this.stopLivenessWatchdog();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    // **Before the early return below.** A channel that was never built still has to release the raw
    // subscriptions the previous build registered, or a config change would leave handlers attached to
    // a client nothing points at — which is exactly the kind of leak that only shows up as duplicate
    // group renames hours later.
    for (const off of this.rawOff ?? []) {
      try {
        off();
      } catch {
        // Removing a handler from a dead client is best effort.
      }
    }
    this.rawOff = [];
    const previous = this.channel;
    const connecting = previous && this.connecting?.channel === previous ? this.connecting.handshake : undefined;
    this.channel = undefined;
    this.builtKey = undefined;
    this.attempts = 0;
    this.connectedAt = undefined;
    if (!previous) return;
    // A handshake still in flight has to settle before `disconnect()` can close anything (see `start`).
    // Bounded, because an unload must not wait on a network: `start` closes it itself if it lands later.
    if (connecting) {
      await Promise.race([
        connecting.catch(() => undefined),
        new Promise<any>((resolve) => setTimeout(resolve, TEARDOWN_HANDSHAKE_WAIT_MS).unref?.()),
      ]);
    }
    await disconnectQuietly(previous, this.log);
  }

  /**
   * Observe inbound WebSocket frames (`message` and RFC 6455 `pong`) on the active underlying
   * socket so `lastWsFrameAt` advances on every packet or server pong, and rebinds automatically
   * whenever `WSClient` or `forceReconnect()` replaces the socket.
   */
  syncObservedSocket(channel = this.channel) {
    const ws = channel?.rawWsClient?.wsConfig?.getWSInstance?.();
    if (ws === this.observedWsInstance) return ws;
    if (this.observedWsCleanup) {
      try {
        this.observedWsCleanup();
      } catch {}
      this.observedWsCleanup = undefined;
    }
    this.observedWsInstance = ws;
    if (!ws || typeof ws.on !== 'function') return ws;

    const markAlive = () => {
      this.lastWsFrameAt = Date.now();
      this.livenessProbeSentAt = 0;
      this.networkDownLogged = false;
      if (this.livenessPongTimer) {
        clearTimeout(this.livenessPongTimer);
        this.livenessPongTimer = undefined;
      }
    };
    ws.on('message', markAlive);
    ws.on('pong', markAlive);
    this.observedWsCleanup = () => {
      if (typeof ws.off === 'function') {
        ws.off('message', markAlive);
        ws.off('pong', markAlive);
      } else if (typeof ws.removeListener === 'function') {
        ws.removeListener('message', markAlive);
        ws.removeListener('pong', markAlive);
      }
    };
    this.lastWsFrameAt = Date.now();
    this.livenessProbeSentAt = 0;
    return ws;
  }

  startLivenessWatchdog(channel = this.channel) {
    this.stopLivenessWatchdog();
    const rawWs = channel?.rawWsClient;
    const ws = this.syncObservedSocket(channel);
    if (!rawWs && !ws) return;

    this.lastWsFrameAt = Date.now();
    this.livenessProbeSentAt = 0;
    this.livenessTimer = setInterval(() => {
      void this.checkWsLiveness(channel);
    }, this.livenessConfig.checkIntervalMs);
    this.livenessTimer.unref?.();
  }

  stopLivenessWatchdog() {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = undefined;
    }
    if (this.livenessPongTimer) {
      clearTimeout(this.livenessPongTimer);
      this.livenessPongTimer = undefined;
    }
    if (this.observedWsCleanup) {
      try {
        this.observedWsCleanup();
      } catch {}
      this.observedWsCleanup = undefined;
    }
    this.observedWsInstance = undefined;
    this.livenessProbeSentAt = 0;
  }

  sendActivePing(rawWs, ws) {
    let sent = false;
    if (typeof rawWs?.sendMessage === 'function') {
      const serviceId = Number(rawWs?.wsConfig?.getWS?.('serviceId') ?? 0);
      rawWs.sendMessage({
        headers: [{ key: 'type', value: 'ping' }],
        service: Number.isFinite(serviceId) ? serviceId : 0,
        method: 0,
        SeqID: 0,
        LogID: 0,
      });
      sent = true;
    }
    if (typeof ws?.ping === 'function') {
      ws.ping();
      sent = true;
    }
    return sent;
  }

  async checkWsLiveness(channel = this.channel) {
    if (this.disposed || this.channel !== channel || this.state !== 'connected' || this.forcingReconnect) {
      return;
    }
    const rawWs = channel?.rawWsClient;
    const ws = this.syncObservedSocket(channel);
    if (!rawWs || !ws) return;
    if (ws.readyState !== WS_READY_STATE_OPEN) return;

    const now = Date.now();
    const { idleThresholdMs, pongTimeoutMs } = this.livenessConfig;

    if (this.livenessProbeSentAt > 0) {
      if (this.lastWsFrameAt >= this.livenessProbeSentAt) {
        this.livenessProbeSentAt = 0;
        return;
      }
      if (now - this.livenessProbeSentAt < pongTimeoutMs) return;

      this.livenessProbeSentAt = 0;
      if (this.livenessPongTimer) {
        clearTimeout(this.livenessPongTimer);
        this.livenessPongTimer = undefined;
      }
      await this.handleMissingPong(channel);
      return;
    }

    if (now - this.lastWsFrameAt < idleThresholdMs) return;

    this.livenessProbeSentAt = now;
    try {
      const sent = this.sendActivePing(rawWs, ws);
      if (!sent) {
        this.livenessProbeSentAt = 0;
        return;
      }
    } catch (error) {
      this.livenessProbeSentAt = 0;
      this.log.warn('feishu websocket active ping failed; checking connection', {
        error: String((error as any)?.message ?? error),
      });
      await this.handleMissingPong(channel);
      return;
    }

    if (this.livenessPongTimer) clearTimeout(this.livenessPongTimer);
    this.livenessPongTimer = setTimeout(() => {
      this.livenessPongTimer = undefined;
      void this.checkWsLiveness(channel);
    }, pongTimeoutMs + 50);
    this.livenessPongTimer.unref?.();
  }

  async handleMissingPong(channel) {
    if (this.disposed || this.channel !== channel || this.state !== 'connected' || this.forcingReconnect) {
      return;
    }
    const probe = this.livenessConfig.httpProbe ?? (() => defaultHttpProbe(this.config.domain));
    const reachable = await probe().catch(() => false);
    if (this.disposed || this.channel !== channel) return;
    if (!reachable) {
      if (!this.networkDownLogged) {
        this.networkDownLogged = true;
        this.log.warn('feishu websocket ping timed out and network is unreachable; waiting for network recovery');
      }
      return;
    }
    this.networkDownLogged = false;
    await this.recoverSilentDeadConnection(channel);
  }

  async recoverSilentDeadConnection(channel) {
    if (this.disposed || this.channel !== channel || this.forcingReconnect) return;
    this.forcingReconnect = true;
    const idleMs = this.lastWsFrameAt > 0 ? Date.now() - this.lastWsFrameAt : undefined;
    this.log.warn('feishu websocket silent-dead (no pong within timeout); forcing reconnect', {
      idleMs,
    });
    this.state = 'reconnecting';
    try {
      if (typeof channel?.forceReconnect === 'function') {
        await channel.forceReconnect();
        if (this.channel === channel && !this.disposed) {
          this.state = 'connected';
          this.connectedAt = Date.now();
          this.attempts = 0;
          this.lastError = undefined;
          this.lastWsFrameAt = Date.now();
          this.livenessProbeSentAt = 0;
          this.syncObservedSocket(channel);
          this.log.info('feishu websocket recovered via active liveness reconnect');
        }
        return;
      }
      throw new Error('channel.forceReconnect is unavailable');
    } catch (error) {
      if (this.channel === channel && !this.disposed) {
        this.lastError = String((error as any)?.message ?? error);
        this.state = 'failed';
        this.log.error('feishu active liveness force-reconnect failed; scheduling rebuild', {
          error: this.lastError,
        });
        this.scheduleReconnect('liveness-unrecoverable');
      }
    } finally {
      this.forcingReconnect = false;
    }
  }

  /** Disconnect and stop retrying for good. Safe to call twice. */
  async stop() {
    this.disposed = true;
    this.state = 'idle';
    await this.teardown();
    this.log.info('feishu channel stopped');
  }
}

/**
 * The channel behind a connection, waiting out a reconnect when the connection can.
 *
 * **Every outbound caller must go through this rather than reading `.channel`.** `FeishuConnection`
 * sets `this.channel = undefined` for the whole of a keepalive-triggered rebuild — a 1–5 second
 * window — and a caller that only reads the field drops its card there, silently, because there is
 * nothing to throw. `awaitChannel` polls through that window instead.
 *
 * The fallback is for a connection that offers no waiting (a test double, or another
 * implementation): reading `.channel` is then the whole of the behaviour available, and it is
 * exactly what this code did before waiting existed. Callers keep their own `if (!channel)` guard,
 * so an absent channel is still a handled case rather than an exception.
 *
 * @param {{channel?: object, awaitChannel?: (ms?: number) => Promise<object|undefined>}} connection
 * @param {number} [timeoutMs]
 * @returns {Promise<object | undefined>}
 */
export async function channelFor(connection, timeoutMs?) {
  if (!connection) return undefined;
  if (typeof connection.awaitChannel === 'function') return connection.awaitChannel(timeoutMs);
  return connection.channel;
}
