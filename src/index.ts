/**
 * Feishu channel for DeepSeek Harness.
 *
 * Wires a Feishu app's long connection to the Harness's own session services, so an agent can be
 * used from Feishu without the Web UI being open:
 *
 *   Feishu message ──► SessionRouter ──► sessionController.prompt
 *   agent/assistant-stream ──► ReplyManager ──► CardKit streaming card
 *   approval/request + user-questions/request ──► HitlBridge ──► interactive cards
 *
 * The plugin talks to the Harness exclusively through `ctx` services and events. It declares no
 * package dependencies: the Feishu SDK is vendored under `vendor/` (see `scripts/sync-vendor.mjs`),
 * which is what lets this profile install it with no network access. The one import of a
 * Harness-shipped package is `@deepseek-ai/schemastery` for the declared `Config` schema, which the
 * Loader resolves from the dsh installation rather than from this package.
 *
 * ## Configuration, and why it is not read once
 *
 * `Config` (see `lib/schema.js`) projects this row into a settings namespace, which is what gives
 * the row a form in the Plugin Manager and a place for its writes to land. Every field is
 * `.volatile()`, and a volatile write applies **in place** — the plugin is not remounted. So this
 * module keeps one mutable `config` object that every collaborator shares, re-resolves it on
 * `settings/document-updated`, and reconciles the connection itself. Nothing else will.
 *
 * The plugin also stays resident with no credentials at all: that is the only ordering in which the
 * form that fills them in can be reached.
 *
 * @module dsh-plugin-feishu
 */

import { dirname, join } from 'node:path';
import { resolveConfig } from './shared/config.js';
import { createLogger } from './shared/log.js';
import { openState } from './shared/store.js';
import { openTrail } from './shared/diagnostics.js';
import { FeishuOpenApi } from './channels/feishu/client/open-api/index.js';
import { SessionWorkspaces } from './channels/feishu/bridge/session/workspace.js';
import { diagnose } from './shared/doctor.js';
import { createPanelPublisher } from './channels/feishu/wiring/panel.js';
import { createGroupEvents } from './channels/feishu/wiring/groups.js';
import { createReconciler } from './channels/feishu/wiring/lifecycle.js';
import { FeishuConnection, channelFor } from './channels/feishu/client/connection.js';
import { CardKitClient, IconUploader, SpinnerUploader } from './channels/feishu/client/cardkit.js';
import { progressSpinnerGif } from './shared/assets/spinner.js';
import { vendorIconPng } from './shared/assets/vendor-icons.js';
import { contextIconPng } from './shared/assets/context-icons.js';
import { SessionRouter } from './channels/feishu/bridge/session/router.js';
import { MemberDirectory } from './channels/feishu/bridge/session/members.js';
import { GroupManager } from './channels/feishu/bridge/groups/index.js';
import { startSweep } from './channels/feishu/bridge/groups/sweeps.js';
import { ReplyManager } from './channels/feishu/bridge/reply/index.js';
import { ArtifactSender } from './channels/feishu/bridge/artifacts.js';
import { openLiveCards } from './channels/feishu/bridge/reply/live.js';
import { openFeedPins } from './channels/feishu/bridge/reply/feed.js';
import { InboundBridge } from './channels/feishu/bridge/inbound.js';
import { OutboundBridge } from './channels/feishu/bridge/outbound.js';
import { HitlBridge } from './channels/feishu/bridge/hitl.js';
import { CardActionRouter } from './channels/feishu/bridge/actions.js';
import { PanelDelivery } from './channels/feishu/bridge/panels.js';
import { closedPanelCard } from './channels/feishu/cards/notice.js';
import { HarnessAdapter } from './channels/feishu/commands/harness.js';
import { CommandRegistry } from './channels/feishu/commands/registry.js';
import { Config, ENTRY_ID } from './shared/schema.js';
import { BindSession } from './channels/feishu/bind/session.js';
import { registerBindRoutes } from './channels/feishu/bind/routes.js';
import { EngineHub } from './engines/hub.js';
import { ChatContext } from './channels/feishu/bridge/chat-context.js';
import { removeGatewaySkills } from './shared/skill-install.js';
import { removeLegacyLarkShim } from './channels/feishu/cli/env.js';

export const name = 'channel-feishu';

/** The declared configuration schema; also what makes this row appear as a form in the GUI. */
export { Config };

/**
 * No hard dependencies: `sessionController` is reported as a failure at first use when absent, and
 * everything else is reached with `ctx.get(...)`. Declaring one as a hard `inject` would keep the
 * plugin inactive in a profile without it, which is a worse failure than a clear runtime message.
 */
export const inject = [];

/** Settings namespace ids that address this plugin's config row. */
const OWN_NAMESPACES = new Set<any>([ENTRY_ID, 'dsh-plugin-feishu']);

/**
 * @param {import('@deepseek-ai/cordis').Context} hostCtx
 * @param {Record<string, unknown>} rawConfig The bundle patch row's `config` block.
 */
export async function apply(hostCtx, rawConfig) {
  // One object, shared by every collaborator, mutated in place when settings change. Replacing it
  // would leave the bridges holding the old values.
  const config = resolveConfig(rawConfig);
  const log = createLogger(config.logLevel);
  const hostRoot = hostCtx?.root ?? hostCtx;
  let engineHub = hostRoot?.__feishuEngineHub;
  if (engineHub) {
    delete hostRoot.__feishuEngineHub;
    if (engineHub.__orphanTimer) {
      clearTimeout(engineHub.__orphanTimer);
      engineHub.__orphanTimer = undefined;
    }
    engineHub.rebind({
      hostCtx,
      log: log.scope('engine'),
      getConfig: () => config,
    });
  } else {
    engineHub = new EngineHub({
      hostCtx,
      log: log.scope('engine'),
      getConfig: () => config,
    });
    engineHub.detector.start();
  }
  const ctx = engineHub.ctx;

  for (const problem of config.problems) log.warn(problem);

  const state = await openState({ log });
  // Agents use the user's own lark-cli on the gateway's profile (`cli/env.ts`), and learn the
  // channel from the session's instructions (`engines/acp/prompt.ts`). What older releases put on
  // the machine for this — a lark-cli wrapper and links in the engines' global skill folders — is
  // removed, so the user's own CLI and clients go back to exactly what they installed.
  try {
    const shimRemoved = removeLegacyLarkShim(state.dir);
    const skillsRemoved = removeGatewaySkills();
    if (shimRemoved || skillsRemoved.length > 0) {
      log.info('removed what older releases installed for the feishu cli', { shim: shimRemoved, skills: skillsRemoved });
    }
  } catch (error) {
    log.warn('could not remove the old feishu cli wrapper or skills', { error: String(error?.message ?? error) });
  }
  if (state.ephemeral) {
    log.warn('chat bindings are not durable in this environment', { dir: state.dir });
  }

  // The channel's own trail. Everything this plugin does is invisible locally — it answers in
  // Feishu — so when a reply does not stream there is otherwise no way to tell a model that sent no
  // deltas from a channel that failed to deliver them. Enabled by `logLevel: debug` because that is
  // the switch someone already reaches for when something is wrong.
  //
  // **Opened before the connection rather than after it.** The read is asynchronous (see
  // `readExisting`), so starting it here lets it overlap the synchronous construction below instead of
  // serialising behind it; nothing between these two lines needs the trail object. The live-card
  // record is started the same way, and for the same reason — all three files live in one directory
  // and only `state.dir` is needed to open them.
  const trailPromise = openTrail({
    dir: state.dir,
    // Read per record, so turning `logLevel` to `debug` starts recording immediately instead of at
    // the next restart — which is when someone is trying to catch a problem that just happened.
    isEnabled: () => config.logLevel === 'debug',
    log,
  });
  const livePromise = openLiveCards({ dir: state.dir, log: log.scope('live') });
  // The durable feed-pin ownership record: which (chat, user) pairs the reader controls by hand,
  // so a restart's blind clear cannot take down a manual pin. Same directory, same open-early shape.
  const feedPinsPromise = openFeedPins({ dir: state.dir, log: log.scope('feed') });

  const connection = new FeishuConnection({
    config,
    log: log.scope('lark'),
    handlers: {
      // Replaced below, once the bridges exist. Resolved at dispatch time, so a message arriving
      // during construction still routes correctly.
      onMessage: () => undefined,
      onCardAction: () => undefined,
      onReject: (event) => log.debug('inbound rejected', { reason: event.reason }),
    },
  });
  hostCtx.connection = connection;
  ctx.connection = connection;

  const trail = await trailPromise;

  // The run marker first, so anything that fails while starting up is attributable to this run and
  // `/doctor` never shows a failure from a previous one.
  trail.boot({ pid: process.pid });

  /**
   * Sends that Feishu refused while something they depend on was still propagating, and that went out on
   * a later attempt.
   *
   * **Counted here rather than on either client, because both of them retry.** The card message goes
   * through the SDK (`cardkit`, which already retried "the card entity is not visible yet"), everything
   * else through this plugin's own OpenAPI calls — the group's first reply, images, files, the pinned
   * information card. A counter kept on one would report half of what actually happened, and this is not
   * a number that only matters when it is zero: a deployment whose groups are slow to become ready would
   * otherwise look exactly like one that never sees the window.
   *
   * The trail gets one row per retry, so the *timing* is answerable from the trail file and not just the
   * total from `/doctor`.
   */
  const sendRetries = new Map<any, any>();
  const noteSendRetry = (reason) => {
    sendRetries.set(reason, (sendRetries.get(reason) ?? 0) + 1);
    trail.recordAlways('send.retry', { reason });
  };

  /**
   * The OpenAPI calls the vendored SDK does not expose.
   *
   * `credentials` is read live rather than captured: a settings write replaces them in place and
   * remounts nothing, so a captured copy would keep minting tokens with the old app.
   */
  const openApi = new FeishuOpenApi({
    credentials: () => ({ appId: config.appId, appSecret: config.appSecret, domain: config.domain }),
    log: log.scope('openapi'),
    onRetry: noteSendRetry,
    // Read live for the same reason `credentials` is: a settings edit masks the next message, not
    // the next remount.
    redactKeywords: () => (config as any).redactKeywords ?? [],
  });
  hostCtx.openApi = openApi;
  ctx.openApi = openApi;

  const router = new SessionRouter({ ctx, config, state, log: log.scope('session'), trail });
  /** Outbound uploads: a file or an image from the workspace, sent into the chat (`/send`). */
  const artifacts = new ArtifactSender({ openApi, log: log.scope('artifact') });
  const cardkit = new CardKitClient({
    getChannel: () => connection.channel,
    log: log.scope('cardkit'),
    onRetry: noteSendRetry,
    redactKeywords: () => (config as any).redactKeywords ?? [],
  });
  /**
   * Vendor badges for the model picker.
   *
   * Uploaded lazily and cached per app, exactly like the spinner — the same `im.image.create` call,
   * the same "a failure costs the picture, never the card" rule.
   */
  const imageKeysCacheFile =
    typeof state?.file === 'string' && state.file
      ? join(dirname(state.file), 'feishu-image-keys.json')
      : undefined;
  const getTenantKey = () => (config?.appId ? `${config.domain || 'feishu'}:${config.appId}` : '');
  const icons = new IconUploader({
    getChannel: () => connection.channel,
    log: log.scope('icons'),
    png: vendorIconPng,
    cacheFile: imageKeysCacheFile,
    getTenantKey,
  });
  // Keep a separate cache file: independent uploaders hold independent in-memory snapshots.
  const contextIcons = new IconUploader({
    getChannel: () => connection.channel,
    log: log.scope('icons'),
    png: contextIconPng,
    cacheFile: imageKeysCacheFile ? join(dirname(imageKeysCacheFile), 'feishu-context-image-keys.json') : undefined,
    getTenantKey,
  });
  const spinner = new SpinnerUploader({
    getChannel: () => connection.channel,
    log: log.scope('spinner'),
    gif: progressSpinnerGif,
    cacheFile: imageKeysCacheFile,
    getTenantKey,
  });
  /**
   * Which repository a session works in.
   *
   * Shared by the reply card (a label on every answer) and the approval card (where a command would
   * run), so both read the same cached listing rather than each listing separately. Declared before
   * its first consumer: a `const` read earlier in the same scope is a dead-zone error, not undefined.
   */
  const workspaces = new SessionWorkspaces({
    ctx,
    log: log.scope('workspace'),
    // A title lives in the session's own log, which the list projection does not read.
    titles: (ids) => harness.titlesFor(ids),
  });
  // Where a reload remembers which card each conversation is streaming into. Opened before the reply
  // manager so the cards a previous instance left behind can be adopted rather than re-opened — and
  // started back at the top of `apply`, so its read overlapped the construction in between.
  const live = await livePromise;
  const feedPins = await feedPinsPromise;
  const replies = new ReplyManager({
    config,
    log: log.scope('reply'),
    connection,
    router,
    cardkit,
    trail,
    spinner,
    workspaces,
    live,
    feedPins,
    // A cut answer is followed by the complete one as a `.md` file; see `ReplyManager.deliverOverflow`.
    artifacts,
    openApi,
    // The finished card's tail statistics: the same session projections the Web UI's composer reads,
    // so a card and the GUI never quote different numbers for one session. Read synchronously — the
    // terminal card is assembled in one pass. Resolved lazily, exactly as `models` below is:
    // `harness` is declared after this object, and the call only happens once a turn ends.
    stats: (sessionId) => harness.sessionTotals(sessionId),
    contextIcons,
  });
  replies.isSessionTurnActive = (sessionId) => Boolean(ctx.engineHub?.isTurnActive?.(sessionId));
  hostCtx.replies = replies;
  ctx.replies = replies;
  // **Pick up where a previous instance left off.** A reload disposes this plugin while turns are
  // running; the cards it was streaming into are still in the chat, and opening replacements is what
  // left one turn wearing two or three placeholders. Adopted cards continue in place, and one that
  // never receives a frame closes itself after a short grace.
  /** The records the previous instance left behind; replayed once the bridge exists, below. */
  const liveRecords = live.load();
  const adopted = replies.adopt(liveRecords);
  if (adopted > 0) {
    log.info('adopted live reply cards from a previous instance', { adopted });
  }
  const expiredCots = live.takeExpiredCots?.() ?? [];
  if (expiredCots.length > 0) {
    void channelFor(connection, 15_000)
      .then(() => replies.reapExpiredCots(expiredCots))
      .catch(() => {});
  }
  const harness = new HarnessAdapter({ ctx, state, config, log: log.scope('harness') });
  /**
   * Session groups: one Feishu group per session.
   *
   * Built unconditionally. There is one arrangement — a chat *is* a conversation, and a session group
   * *is* its session — so this is not a mode that can be switched off, and every path that asks "does
   * this chat have a group" asks about a fact rather than about a setting.
   */
  const members = new MemberDirectory({ config, state, log: log.scope('member') });
  const groups = new GroupManager({
    ctx,
    config,
    state,
    members,
    openApi,
    harness,
    router,
    log: log.scope('group'),
    trail,
    // **Every group this channel makes speaks once.** The header card gives a freshly created group a
    // pinned summary and a jump back. A group with no messages may not surface in a member's chat list at
    // all. Late-bound because `sendGroupHeader` is declared further down this same scope.
    sendHeader: (chatId, details) => groupEvents.sendGroupHeader(chatId, details),
    // **The bot is a member of its own groups**, so the orphan sweep cannot ask "is anybody here?"
    // without knowing which member is itself. Read from the connection at call time rather than
    // captured: the identity arrives with the websocket handshake, which happens after this object
    // exists, and a value captured here would be `undefined` for the life of the process.
    botId: () => connection.snapshot()?.bot?.openId,
  });

  const panels = new PanelDelivery(connection, openApi, log.scope('panel'));
  // A topic group keeps every card public inside its topic; the store knows which groups those are.
  panels.isTopicGroup = (chatId) => state.isTopicGroup?.(chatId) === true;
  const commands = new CommandRegistry({
    harness,
    router,
    state,
    config,
    log: log.scope('command'),
    connectionSnapshot: () => connection.snapshot(),
    trail,
    // Injected rather than reached for: the registry knows the command table, not the connection, the
    // app credentials or the spinner.
    icons,
    // A command that repoints the conversation at another session (`/new`, archiving the bound one)
    // must close the card the session it left was streaming into. Nothing else can: the retired
    // turn's own `turn/end` is precisely what a card waiting for its own turn tolerates.
    replies,
    artifacts,
    // One group per session: the lifecycle, not the policy — the registry decides who may promote a
    // session, this object knows how a group is made, renamed and retired.
    groups,
    // Who may drive a session group, and who `/member` edits.
    members,
    /**
     * Post a card into a chat for asynchronous command results and background notices.
     */
    notify: async (target, card, message) => {
      // With the message that asked, the card follows the panel rule: private to the asker in an
      // ordinary group, public inside the topic otherwise (see `PanelDelivery`).
      if (message) {
        await panels.send({ ...message, chatId: String(target ?? '').split(':')[0] || message.chatId }, card);
        return;
      }
      const channel = await channelFor(connection);
      if (!channel) throw new Error('the Feishu connection is not available');
      // `target` is a chat id or a conversation key. A key that names a topic answers *inside* it, as
      // a reply to the message that asked: in a topic-mode group a top-level card opens a new topic.
      const key = String(target ?? '');
      const chatId = key.split(':')[0];
      const trigger = key.includes(':t:') ? replies.triggerFor?.(key) : undefined;
      const inTopicGroup = state.isTopicGroup?.(chatId) === true;
      if (inTopicGroup && !trigger?.messageId) {
        log.warn('a notice for a topic group had no topic to answer in; not posted at the top level', { chatId });
        return;
      }
      await channel.send(
        chatId,
        { card },
        trigger?.messageId ? { replyTo: trigger.messageId, ...(trigger.threadId ? { replyInThread: true } : {}) } : {},
      );
    },
    // The panel is application-level and lives on this side; the registry only asks for it.
    syncPanel: (input) => syncSlashPanel({ force: true, sessionId: input?.sessionId }),
    notifyCliOwner: (openId, card, uuid) => openApi.sendMessage(openId, {
      receiveIdType: 'open_id',
      msgType: 'interactive',
      content: card,
      uuid,
    }),
    doctor: () =>
      diagnose({
        credentials: () => ({ appId: config.appId, appSecret: config.appSecret, domain: config.domain }),
        openApi,
        connection: () => connection.snapshot(),
        spinner,
        state,
        trail,
        cardkit,
        // Local state only, not a network probe: the two things worth probing (a member-visible tag,
        // renaming a hand-made group) each need a real chat and a real person.
        sessionGroups: () => ({
          tagSwitch: config.tagSessionGroups === true,
          groups: Object.values((state.allGroups?.() ?? {}) as Record<string, any>).filter((record: any) => record?.boundAt && !record?.detachedAt)
            .length,
        }),
        // The retries this process has made, as a plain object: the report reads a snapshot rather than
        // reaching into the wiring's state, so nothing shifts under it while the card is rendered.
        sendRetries: () => Object.fromEntries(sendRetries),
        engines: () => engineHub.engineStatuses(),
        translateThinking: () => config.translateThinking === true,
      }),
  });
  hostCtx.commands = commands;
  ctx.commands = commands;

  const inbound = new InboundBridge({
    panels,
    config,
    log: log.scope('inbound'),
    // Downloads message images: the bytes come back through this app's own authenticated call, so the
    // bridge is handed the client rather than reaching for credentials.
    openApi,
    connection,
    router,
    replies,
    commands,
    state,
    trail,
    // The group gate and its administration list: the bridge decides what a group is, and who may
    // speak in it, before anything reaches a command or the Harness.
    groups,
    members,
  });
  // A group session's facts (chat, topic, speakers, @, peer bots, whether it hears everything); see `bridge/chat-context.ts`.
  inbound.chatContext = new ChatContext({ config, state, openApi, connection, members });
  hostCtx.inbound = inbound;
  ctx.inbound = inbound;
  const outbound = new OutboundBridge({
    ctx,
    log: log.scope('outbound'),
    router,
    replies,
    trail,
    models: (sessionId) => harness.sessionModel(sessionId),
    icons,
    onTurnStart: (session) => {
      void groups.syncSessionTags?.(session?.id);
    },
    onGoalChange: (session, data) => {
      void groups.syncGoalNotice(session, data).catch((error) => {
        log.debug('could not sync goal notice to session group', {
          sessionId: session?.id,
          error: String(error?.message ?? error),
        });
      });
    },
    onTitle: (sessionId) => harness.invalidateTitles(sessionId),
  });
  hostCtx.outbound = outbound;
  ctx.outbound = outbound;
  // **An adopted card gets its goal back, and nothing else would do it.** Every other row on a live
  // card is written by a frame of the turn, so it repaints itself; the goal strip is *state* that
  // outlives the turn, and an adopted card would sit without it until the next turn began — which for a
  // long-running goal is exactly when the reader most wants to see it. Bounded and silent: a missing
  // goal service is not a reason to fail a boot.
  for (const record of liveRecords) {
    if (record?.sessionId && record?.conversationKey) {
      void outbound.refreshGoal({ id: record.sessionId }, record.conversationKey).catch(() => {});
    }
  }
  const hitl = new HitlBridge({
    ctx,
    config,
    log: log.scope('hitl'),
    connection,
    router,
    replies,
    artifacts,
    toolCalls: (sessionId, callId) => outbound.toolCall(sessionId, callId),
    workspaces,
    // The trail is how a request that was **delegated rather than failed** becomes visible. Nothing
    // throws on that path, so without recording it the only symptom is a card that waits forever.
    trail,
    state,
  });
  inbound.hitl = hitl;
  commands.hitl = hitl;
  hostCtx.hitl = hitl;
  ctx.hitl = hitl;

  connection.handlers.onMessage = (message) => inbound.onMessage(message);
  connection.handlers.onMessageRecalled = (raw) => inbound.onMessageRecalled(raw);
  connection.handlers.onBotMenu = (raw) => inbound.onBotMenu(raw);
  connection.handlers.onChatEntered = (raw) => {
    const ev = raw?.event ?? raw;
    const chatId = typeof ev?.chat_id === 'string' ? ev.chat_id : '';
    const openId =
      typeof ev?.operator_id?.open_id === 'string' ? ev.operator_id.open_id : '';
    if (chatId && openId) {
      // The manual-ownership check lives inside the clear itself (durable, per chat and user).
      void replies.clearFeedTimeSensitive(chatId, openId, 'p2p');
    }
  };

  /**
   * Replace the card a button was clicked on, in place.
   *
   * The click carries the message id, so no lookup is needed — and a picker that answers a click by
   * posting a second card would leave the old one lying around as a stale copy.
   */
  const replaceCard = async (event, card) => {
    if (panels.owns(event)) return panels.replace(event, card);
    const messageId = event?.messageId;
    if (!messageId) return;
    // Poll via channelFor() so a click that lands during a keepalive-triggered reconnect
    // (the 1-5 s window where this.channel is undefined) waits for the socket to come back.
    const channel = await channelFor(connection);
    if (!channel) {
      trail.recordFailure?.('card.update-failed', {
        messageId,
        error: 'channel unavailable after reconnect wait',
      });
      log.warn('replaceCard: channel still unavailable after reconnect wait; update dropped', {
        messageId,
      });
      return;
    }
    try {
      await channel.updateCard(messageId, card);
    } catch (error) {
      const errMsg = String(error?.message ?? error);
      if (event?.chatId && /status code 400|invalid|expired|cannot update/i.test(errMsg)) {
        try {
          // A reply to the card that could not be updated, kept in its topic: `replyTo` is the option
          // the SDK reads (`replyToMessageId` was ignored, so this landed at the top level).
          // `replyInThread` only in a topic group: in a chat-mode group it would turn the main stream's
          // card into a topic of its own.
          const inThread = state.isTopicGroup?.(event.chatId) === true;
          await channel.send(
            event.chatId,
            { card },
            event.messageId ? { replyTo: event.messageId, ...(inThread ? { replyInThread: true } : {}) } : {},
          );
          return;
        } catch {
          // Fall through to warn log below if fallback send also fails.
        }
      }
      log.warn('failed to update the card a button was clicked on', {
        error: errMsg,
      });
    }
  };

  /**
   * Recall/delete a control panel card when the user clicks "✕ 关闭", or collapse it to a 1-line stub
   * if Feishu's recall window has expired.
   */
  const closeCard = async (event) => {
    if (panels.owns(event)) return panels.close(event);
    const messageId = event?.messageId;
    if (!messageId) return;
    try {
      await openApi.deleteMessage(messageId);
    } catch (error) {
      log.debug('deleteMessage failed on panel close, falling back to collapsed card', {
        messageId,
        error: String(error?.message ?? error),
      });
      await replaceCard(event, closedPanelCard());
    }
  };

  /**
   * The single card-action entry point.
   *
   * The SDK writes its response to Feishu only after this returns, and Feishu gives a callback a few
   * seconds, so the router answers immediately and detaches the card update — see
   * `lib/bridge/actions.js` for why that split is the whole design.
   */
  const actions = new CardActionRouter({
    panels,
    hitl,
    commands,
    replies,
    router,
    replaceCard,
    closeCard,
    log: log.scope('action'),
    // A click that changes nothing is invisible from both ends. The trail is where "I pressed submit
    // and nothing happened" gets an answer.
    trail,
    // A retried question re-reads its images from Feishu through the same authenticated call the
    // first attempt used; `inbound` owns that path.
    downloadImages: (attachments) => inbound.imagePartsFor(attachments),
  });

  connection.handlers.onCardAction = (event) => {
    try {
      return actions.dispatch(event);
    } catch (error) {
      log.error('card action failed', { error: String(error?.message ?? error) });
      return { toast: { type: 'error', content: '操作失败，请重试' } };
    }
  };

  // Fiber-owned: unloading the plugin removes both subscriptions, and the explicit disposers keep
  // teardown ordered with the connection below.
  outbound.register();
  hitl.register();

  // ── the group events, and the one proactive card they produce ──────────────────────
  //
  // `groups.*` decides what each event means; this side only has to reach a channel to speak. See
  // `lib/wiring/groups.js`.
  const groupEvents = createGroupEvents({
    ctx,
    connection,
    groups,
    harness,
    icons,
    openApi,
    log,
  });
  Object.assign(connection.handlers, groupEvents.handlers);

  /**
   * Mirror the Host's archive set into the channel's group state.
   *
   * A timer rather than an event is required because the Web UI can archive or restore a session
   * without emitting an event this channel receives. The pass only updates `archivedAt`; user-managed
   * group names are never read or changed.
   */
  const stopArchiveSweep = startSweep({
    everyMs: 25_000,
    label: 'archive',
    warn: 'could not reconcile session-group archive state',
    pass: () => groups?.reconcileArchives?.(),
    log,
  });

  /**
   * Disband session groups nobody is in any more.
   *
   * Why a sweep and not the member-left event: `im.chat.member.user.deleted_v1` is not even subscribed
   * here, an unsubscribed event is silent rather than an error, and — more to the point — the question
   * worth asking is not "did someone leave" but "is the room empty now", which only a fresh read can
   * answer. Leaving a session group is one tap and usually reversible; disbanding it destroys the chat,
   * so `reconcileOrphans` records the first sighting and acts only a grace period later.
   *
   * The orphan interval is longer because it spends a roster read per group and is the only sweep
   * read per group *and* the only one that destroys something. Ten minutes is far finer than a 24-hour
   * grace period needs. Skipped while the channel is down: a read without a connection cannot succeed,
   * and a sweep that failed every pass would only fill the log.
   */
  const stopOrphanSweep = startSweep({
    everyMs: 10 * 60_000,
    label: 'orphans',
    warn: 'could not reconcile session-group orphans',
    skip: () => connection.snapshot().state !== 'connected',
    pass: () => groups?.reconcileOrphans?.({ delayMs: 150 }),
    log,
  });


  /**
   * The `/` panel publisher. See `lib/wiring/panel.js` for why the serialization is load-bearing: a
   * forced caller queues behind the run in flight, a boot caller joins it.
   */
  const { syncSlashPanel, resetPublished } = createPanelPublisher({
    harness,
    openApi,
    log,
    trail,
    // Read live, never captured: `/skills hide` may have changed the rules a moment ago, and the list
    // this publishes is a function of them.
    hiddenRules: () => state.hiddenSkills?.() ?? config.skillsHidden ?? [],
  });

  /**
   * Settings changes: re-read the config, drop the tenant-scoped caches, reconnect, republish the panel.
   * See `lib/wiring/lifecycle.js`.
   */
  const { reconcile, offSettings } = createReconciler({
    ctx,
    config,
    rawConfig,
    log,
    connection,
    openApi,
    spinner,
    icons,
    artifacts,
    contextIcons,
    ownNamespaces: OWN_NAMESPACES,
    entryId: ENTRY_ID,
    resetPublished,
    syncSlashPanel,
    onLarkAppChanged: () => { void commands.refreshLarkBinding(); },
  });



  // Scan-to-bind needs two things beyond the channel itself: the browser carrier, to hand the page a
  // QR, and the settings service, to write the credentials the flow obtains. Both are optional for a
  // working channel, so this is a soft injection — a profile without a web carrier simply has no
  // bind button, and nothing else changes.
  ctx.inject(['webServer', 'settings'], (child) => {
    const session = new BindSession({
      getConfig: () => config,
      settings: child.settings,
      namespace: ENTRY_ID,
      log,
    });
    child.effect(() => {
      let offRoutes = () => undefined;
      try {
        offRoutes = registerBindRoutes({ webServer: child.webServer, session, log });
      } catch (error) {
        // A route collision, or a carrier that refuses the registration, must not take the channel
        // down with it: the channel, the cards and the configuration page all work without the bind
        // button, whereas a failed fiber here would make the page unreachable too.
        log.warn('scan-to-bind routes are unavailable', {
          error: String(error?.message ?? error),
        });
      }
      return () => {
        offRoutes();
        session.dispose();
      };
    });
  });

  // This channel ships its own configuration page (see `client.js`), so tell the settings service
  // not to also derive one. Absent a settings service this child never runs, and the channel works
  // exactly the same with its file-based configuration.
  ctx.inject(['settings'], (child) => {
    child.effect(() => {
      try {
        return child.settings.configure({ auto: false }, child.fiber);
      } catch (error) {
        log.warn('could not opt out of schema-derived settings pages', {
          error: String(error?.message ?? error),
        });
        return () => undefined;
      }
    });
  });

  ctx.effect(() => {
    log.info('feishu channel starting', {
      appId: config.appId ? `${config.appId.slice(0, 8)}…` : '(none)',
      domain: config.domain,
      allowChats: config.allowChats.length || 'all',
      stateFile: state.file,
    });

    // Resolve the configured default workspace once, in the background. It registers a directory
    // when one is configured, which is a durable side effect, so it must not run per message.
    void harness
      .startupWorkspace()
      .then((workspace) => {
        router.setStartupWorkspace(workspace);
        if (workspace) {
          log.info('new conversations will start in the configured workspace', {
            title: workspace.title,
            path: workspace.path,
          });
        }
      })
      .catch((error) => {
        log.warn('resolving the configured workspace failed', {
          error: String(error?.message ?? error),
        });
      });

    // Not awaited: activation must not block the profile's boot on a network handshake, and with no
    // credentials there is nothing to await at all. A failed attempt retries inside the supervisor.
    void reconcile('startup').catch((error) => {
      log.error('startup reconcile failed', { error: String(error?.message ?? error) });
    });

    return async () => {
      log.info('feishu channel stopping');
      // **`connection.stop()` runs whatever happens above it.** A step that throws used to skip it, and
      // a socket left open after an unload keeps receiving this app's events into handlers that are
      // gone — Feishu splits delivery across every live connection, so the successor misses them.
      try {
        // Stop accepting work first, then release anything still waiting on a card, so no request is
        // left holding a promise that can never be answered.
        offSettings();
        stopArchiveSweep();
        stopOrphanSweep();
        commands._lark?.dispose();
        hitl.dispose();
        outbound.dispose();
        // Awaited, and **bounded**. `dispose` releases the live cards without writing a terminal state —
        // a reload is expected to adopt them — so the await is only about the timers, and a teardown
        // that cannot finish must not hold the Host's unload open forever.
        await Promise.race([
          replies.dispose(),
          new Promise<any>((resolve) => {
            setTimeout(resolve, 5_000).unref?.();
          }),
        ]);
        commands.dispose();
        panels.dispose();
        if (
          !hostCtx?.shuttingDown &&
          !hostRoot?.shuttingDown &&
          engineHub.hasActiveTurns?.() &&
          hostRoot &&
          typeof hostRoot === 'object'
        ) {
          engineHub.detector.stop();
          hostRoot.__feishuEngineHub = engineHub;
          engineHub.__orphanTimer = setTimeout(() => {
            if (hostRoot.__feishuEngineHub === engineHub) {
              delete hostRoot.__feishuEngineHub;
              engineHub.dispose();
            }
          }, 10 * 60_000);
          engineHub.__orphanTimer.unref?.();
        } else {
          engineHub.dispose();
        }
        // Flushed **after** the reply manager: this is the record the next instance adopts from, and it
        // has to describe the cards as they were when the plugin went down.
        await live.dispose();
        await trail.dispose();
        // Awaited: a state write can still be in flight (a bind, an archive), and a reload re-applies
        // this plugin in the same process — an unawaited rename can land on top of the successor's
        // file. See `store.dispose`.
        await state.dispose();
      } finally {
        await connection.stop();
      }
    };
  });
}
