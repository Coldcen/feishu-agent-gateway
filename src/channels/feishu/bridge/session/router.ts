/**
 * Chat <-> DSH session routing: the seam every other channel module goes through.
 *
 * A Feishu chat is a conversation; a DSH Session is a conversation. This module owns the
 * binding between them and nothing else, so inbound messages, streaming replies and HITL
 * cards all agree on which session they are talking about.
 *
 * All Host access goes through `ctx.sessionController`, the same service the Web UI uses, so
 * channel-created sessions are ordinary sessions: they appear in the session list, resume
 * after a restart, and compact like any other.
 *
 * @module src/channels/feishu/bridge/session/router
 */

import { engineOfSession } from '../../../../engines/catalog.js';
import { historyResumeError } from '../../../../engines/diagnostics.js';

/** Feishu messages are redelivered; prompts carrying the same request id are idempotent. */
const PROMPT_TIMEOUT_MS = 30_000;

/** How many foreign-session misses are remembered before the cache is simply emptied. */
const FOREIGN_CACHE_LIMIT = 512;

/**
 * How often one session may write an `outbound.dropped` line.
 *
 * A dropped frame is dropped on *every* frame of the turn, and a turn is thousands of them. The
 * first one is the diagnosis; the rest are noise that would push the real history out of the ring.
 */
const DROPPED_RECORD_MS = 60_000;

/**
 * The chat behind a conversation key.
 *
 * **One chat is one conversation**, so a key *is* its chat id and this is where that is stated. It stays
 * a function because it is the seam the reply side normalizes through — a card, a click and an outbound
 * frame all name a conversation differently, and every one of them has to end up at the chat a Feishu
 * API call takes. The split also keeps a stale key from a previous release (`oc_x:u:<openId>`, written
 * when a chat could be split per person) from being sent to Feishu as a chat id.
 */
export const chatIdOf = (conversationKey) => String(conversationKey ?? '').split(':')[0];

/** The infix of a topic conversation's key: `oc_x:t:<threadId>`. */
const TOPIC_INFIX = ':t:';

/** The conversation key of one topic in a group. */
const topicKeyOf = (chatId, threadId) => `${chatId}${TOPIC_INFIX}${threadId}`;

/**
 * @typedef {object} SessionRouterOptions
 * @property {Record<string, any>} ctx Cordis context of the plugin.
 * @property {ReturnType<import('../../../../shared/config.js').resolveConfig>} config
 * @property {Awaited<ReturnType<typeof import('../../../../shared/store.js').openState>>} state
 * @property {{ info: Function, warn: Function, error: Function, debug: Function }} log
 * @property {{ recordAlways?: Function, record?: Function, recordFailure?: Function }} [trail]
 */

export class SessionRouter {
  [key: string]: any;
  /** @param {SessionRouterOptions} options */
  constructor({ ctx, config, state, log, trail }: any) {
    this.ctx = ctx;
    this.config = config;
    this.state = state;
    this.log = log;
    /**
     * Failure trail, optional so the router can be built without one in tests.
     *
     * The events recorded here are the ones that answer "why did nothing arrive?" when no call
     * throws: a message admitted into a retired session, a frame dropped because a session resolved
     * to no conversation. Both used to be invisible from every side.
     */
    this.trail = trail;
    /** Reverse index for outbound routing: session id -> conversation key. */
    this.bySession = new Map<any, any>();
    /** Sessions proven not to belong to this channel, so the scan happens once and not per frame. */
    this.foreignSessions = new Set<any>();
    /**
     * Sessions this channel has ever owned.
     *
     * The negative cache above is only trusted for sessions that were never ours. A session that
     * *was* ours and whose binding later went missing from the reverse index is looked up again
     * instead of being written off for the rest of the process — which is what silently swallowed a
     * whole turn's frames: the answer existed in the Harness and never reached the chat.
     */
    this.everOwned = new Set<any>();
    /**
     * Sessions this channel retired with no binding left — `/new`, archive. Their last frames (the
     * abort, the `turn/end`) used to scan the whole binding table each, because an owned session's
     * negative entry is deliberately not trusted; a retirement is a positive fact, and
     * {@link rememberBinding} clears it the moment the session is chosen again.
     * @type {Set<string>}
     */
    this.retiredSessions = new Set<any>();
    /** Last time a dropped-frame diagnostic was written, per session, so the trail stays bounded. */
    this.droppedAt = new Map<any, any>();
    /**
     * The workspace new conversations start in, resolved once during startup.
     *
     * Held here rather than read from configuration per call because resolving it is asynchronous
     * and has a side effect: registering a path creates the workspace record the Harness sidebar
     * shows. `undefined` means "let the Harness decide", which is the correct fallback when the
     * configured value matched nothing.
     */
    this.startup = undefined;
  }

  /** Record the resolved default workspace. Called once, from the plugin's startup path. */
  setStartupWorkspace(workspace) {
    this.startup = workspace;
  }

  /**
   * Whether this conversation is a **session group**: a chat this channel provisioned for exactly one
   * session.
   *
   * The test is the group record's `boundAt`, not the presence of a binding: an unbound group (the bot
   * was added to a stranger's chat) also has a record, and it has no session to protect yet.
   *
   * @param {string} conversationKey
   */
  isSessionGroup(conversationKey) {
    const record = this.state.groupFor?.(chatIdOf(conversationKey));
    return Boolean(record?.boundAt);
  }

  /** The controller is required; without it nothing here can work. */
  get controller() {
    const controller = this.ctx.get('sessionController');
    if (!controller) throw new Error('sessionController service is unavailable in this Host');
    return controller;
  }

  /**
   * The conversation key for one inbound event.
   *
   * **The chat id, or the chat id plus a topic.** A direct chat is one conversation, and so is a
   * chat-mode group's main stream. A topic is its own conversation (`oc_x:t:<threadId>`): in a
   * topic-mode group every topic is one, and in a chat-mode group a topic someone starts from their own
   * message is one too. A topic started from the bot's reply is the main conversation continuing, and
   * the caller says so with `topicIsMain`.
   *
   * A topic inherits its group's workspace and engine (`createSession` reads both by chat id), and
   * gets its own session the first time it speaks. `chatIdOf` still recovers the chat from any key.
   *
   * @param {{ chatId: string, threadId?: string, chatType?: string, topicIsMain?: boolean }} event
   */
  conversationKey({ chatId, threadId, chatType, topicIsMain }: any = {}) {
    if (!chatId) return chatId;
    // A direct chat is always one conversation. In a group, a topic is a conversation of its own —
    // except a topic hanging off the bot's own reply in a chat-mode group (`topicIsMain`), which is a
    // follow-up to the main conversation and stays in it.
    if (chatType === 'p2p' || !threadId || topicIsMain === true) return chatId;
    return topicKeyOf(chatId, threadId);
  }

  /** The session a conversation is bound to and may still talk to, read from memory with no round trip. */
  boundSession(conversationKey) {
    const id = this.state.sessionFor(conversationKey);
    return id && this.state.isArchived?.(id) !== true ? id : undefined;
  }

  /**
   * Bind a conversation to a session, creating one when needed.
   *
   * A missing automatically assigned session can be replaced. A deliberate session switch
   * keeps its binding so a follow-up cannot silently be sent with an empty history.
   *
   * @param {string} conversationKey
   * @param {{ title?: string }} [meta]
   * @returns {Promise<{ sessionId: string, created: boolean }>}
   */
  async ensureSession(conversationKey, meta: any = {}) {
    const existing = this.state.sessionFor(conversationKey);
    const exists = existing && (await this.checkSessionExists(existing));
    if (existing && this.state.sessionFor(conversationKey) !== existing) {
      return this.ensureSession(conversationKey, meta);
    }
    if (exists) {
      // **A session this channel archived is not a session it can talk to.** `/new` retires the
      // previous session, and the Harness then refuses every turn admitted into it: the turn starts
      // and ends as `blocked` in a few milliseconds, so the reader's message is answered by nothing
      // at all. An archived session still *exists*, which is why the existence check above is not
      // enough — the archive set is this channel's own memory of retiring it, and a retired session
      // is exactly what a new message must not be routed into.
      if (this.state.isArchived?.(existing) === true) {
        this.log.warn('bound session was retired by this channel; starting a new conversation', {
          conversationKey,
          sessionId: existing,
        });
        this.trail?.recordAlways?.('session.retired', { conversationKey, sessionId: existing });
        await this.state.unbind(conversationKey);
        this.bySession.delete(existing);
        return this.createSession(conversationKey, meta);
      }
      this.rememberBinding(existing, conversationKey);
      return { sessionId: existing, created: false };
    }
    if (existing) {
      if (this.state.entryFor?.(conversationKey)?.resumeExisting && this.state.isArchived?.(existing) !== true) {
        throw historyResumeError();
      }
      this.log.warn('bound session no longer exists; creating a new one', {
        conversationKey,
        sessionId: existing,
      });
      await this.state.unbind(conversationKey);
      this.bySession.delete(existing);
    }
    return this.createSession(conversationKey, meta);
  }

  /** Bind a session this channel just adopted, and stop calling it foreign. */
  rememberBinding(sessionId, conversationKey) {
    if (!sessionId) return;
    this.bySession.set(sessionId, conversationKey);
    this.foreignSessions.delete(sessionId);
    this.retiredSessions.delete(sessionId);
    // Bounded, and never trusted as an authority: it only decides whether a *negative* lookup is
    // worth re-checking. An evicted entry costs one binding-table scan, never a lost reply.
    this.everOwned.add(sessionId);
    if (this.everOwned.size > 512) {
      const oldest = this.everOwned.values().next().value;
      this.everOwned.delete(oldest);
    }
  }

  /**
   * Create a session for a conversation and bind it.
   *
   * @param {string} conversationKey
   * @param {{ title?: string, workspaceId?: string, cwd?: string, agentPreset?: string, engine?: string }} [meta]
   *   `workspaceId` and `cwd` are alternatives: the registry-backed id is preferred because the
   *   Harness then files the session under that workspace's sidebar entry, while `cwd` is the
   *   path-only form a profile without a workspace registry can still use.
   */
  async createSession(conversationKey, meta: any = {}) {
    const chatId = chatIdOf(conversationKey);
    // The Agent preset — 「模式」 — is resolved here, at creation, and never rebindable afterwards, so this
    // is the one place a chat's `/mode` choice is spent. Precedence: an explicit request, then the chat's
    // own choice, then the configured default.
    const engine = meta.engine ?? this.state.engineFor?.(chatId) ?? this.config.defaultEngine;
    const storedPreset = this.state.presetFor?.(chatId);
    const isCursorOrClaudeMode =
      storedPreset === 'plan' || storedPreset === 'ask' || storedPreset === 'agent' || storedPreset === 'spec';
    const effectiveStoredPreset =
      engine && engine !== 'dsh'
        ? undefined
        : isCursorOrClaudeMode
          ? undefined
          : storedPreset;
    if (storedPreset && (!effectiveStoredPreset || engine !== 'dsh')) {
      await this.state.setPreset?.(chatId, undefined);
    }
    const preset = meta.agentPreset ?? effectiveStoredPreset ?? this.config.agentPreset;
    let effectiveMeta = meta;
    if (!meta.workspaceId && !meta.cwd) {
      const rememberedWsId = this.state.workspaceFor?.(conversationKey) ?? this.state.workspaceFor?.(chatId);
      if (rememberedWsId) {
        const wsRegistry = this.ctx?.get?.('workspaceRegistry');
        const ws = typeof wsRegistry?.get === 'function' ? wsRegistry.get(rememberedWsId) : undefined;
        if (ws?.id) {
          effectiveMeta = { ...meta, workspaceId: ws.id };
        } else {
          effectiveMeta = { ...meta, workspaceId: rememberedWsId };
        }
      }
    }
    const request = this.createRequestFor(effectiveMeta, { preset, engine });
    const workspaceId = request.workspaceId;
    const wsRegistry = this.ctx?.get?.('workspaceRegistry');
    const resolvedCwd =
      effectiveMeta.cwd ??
      request.cwd ??
      (workspaceId && typeof wsRegistry?.get === 'function' ? wsRegistry.get(workspaceId)?.path : undefined);

    const created = await this.controller.create(request);
    const sessionId = created?.sessionId;
    if (!sessionId) throw new Error('sessionController.create returned no session id');

    const sessionEngine = engineOfSession(sessionId);
    await this.state.bind(conversationKey, sessionId, {
      title: meta.title,
      workspaceId,
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    });
    await this.state.setEngine?.(chatId, sessionEngine);
    await this.state.setEngineSession?.(chatId, sessionEngine, sessionId, workspaceId, resolvedCwd);
    this.rememberBinding(sessionId, conversationKey);
    this.log.info('session created for conversation', { conversationKey, sessionId, workspaceId });
    return { sessionId, created: true };
  }

  /**
   * The Host's create request for one session.
   *
   * Extracted because two flows build it and they must not drift: `/new` in a chat (which then binds that
   * chat) and `/new` inside a session group (which must **not** bind the group it was typed in, because
   * the new session's home is a group that does not exist yet).
   *
   * @param {{workspaceId?: string, cwd?: string, agentPreset?: string, engine?: string, title?: string}} [meta]
   * @param {{preset?: string, engine?: string}} [options] An already-resolved preset, when the caller has a chat's own
   *   choice to spend.
   * @returns {{workspaceId?: string, cwd?: string, agentPreset?: string, engine?: string, title?: string}}
   */
  createRequestFor(meta: any = {}, { preset, engine }: any = {}) {
    // The configured (or workspace-picker chosen) workspace is the default for a new conversation; an
    // explicit `meta` wins, so `/cd` and the workspace chip can override it per chat. An explicit
    // `meta.cwd` suppresses the startup workspace id: `/new` in a conversation that worked in an
    // unregistered directory must stay there rather than snap back to the configured default — and the
    // two together are rejected outright by the Host (see below).
    const workspaceId = meta.workspaceId ?? (meta.cwd ? undefined : this.startup?.id);
    const cwd = meta.cwd ?? this.startup?.path ?? this.config.defaultWorkspace;
    const request: Record<string, any> = {};
    // **Never both.** `sessionController.create` rejects a request that names a workspace *and* a
    // directory ("session.create accepts workspaceId or cwd, not both"), and the id already resolves to
    // the same place: the Host reads `cwd` back off the workspace. Sending both — which every path with a
    // configured workspace did — made new-conversation creation fail outright.
    if (workspaceId) request.workspaceId = workspaceId;
    else if (cwd) request.cwd = cwd;
    const agentPreset = preset ?? meta.agentPreset ?? this.config.agentPreset;
    if (agentPreset) request.agentPreset = agentPreset;
    const resolvedEngine = engine ?? meta.engine ?? this.config.defaultEngine;
    if (resolvedEngine === 'cursor' || Boolean(engine ?? meta.engine) || Boolean(this.ctx?.engineHub)) {
      if (resolvedEngine) request.engine = resolvedEngine;
    }
    if (meta.title) request.title = meta.title;
    return request;
  }

  /**
   * Create a session with no conversation bound to it.
   *
   * For `/new <name>` in a direct chat: the new session belongs to a new group, so binding it here would
   * move the direct chat away from its current conversation.
   */
  async createDetached(meta: any = {}) {
    const created = await this.controller.create(this.createRequestFor(meta));
    const sessionId = created?.sessionId;
    if (!sessionId) throw new Error('sessionController.create returned no session id');
    this.log.info('session created without a conversation', { sessionId, workspaceId: meta.workspaceId });
    return { sessionId };
  }

  /**
   * Point a conversation at a session that already exists.
   *
   * Used by `/resume` and by workspace switching. The previous binding is not archived: the whole
   * point of a conversation drawer is that the old thread stays reachable.
   *
   * @param {string} conversationKey
   * @param {string} sessionId
   * @param {{ title?: string, workspaceId?: string, cwd?: string, allowRebind?: boolean }} [meta] `allowRebind` lets a
   *   caller that already proved the move is intended past the session-group invariant.
   */
  async bindExisting(conversationKey, sessionId, meta: any = {}) {
    // **A session group cannot change its session.** The point of a session group is that the chat
    // *is* the session — its name is the session's title, its history is the session's history — so a
    // rebind would leave a group whose name and content disagree with the session it now points at.
    // The invariant is enforced here, at the one place bindings are written, rather than trusted to the
    // command layer: `/resume`, the workspace picker and the session drawer all end up in this call.
    if (meta.allowRebind !== true && this.isSessionGroup(conversationKey)) {
      this.log.warn('refused to rebind a session group', { conversationKey, sessionId });
      this.trail?.recordAlways?.('session.rebind-refused', { conversationKey, sessionId });
      throw new Error(
        '会话群绑定的会话不可更换：群就是这段会话。\n要换会话，请在私聊里用 /workspace，或开一个新的会话群。',
      );
    }
    const previous = this.state.sessionFor(conversationKey);
    if (previous && previous !== sessionId) this.bySession.delete(previous);
    // **Choosing a session un-retires it.** `/resume` and the workspace picker are the user saying
    // "this one, deliberately", and a session left in the archive set would refuse the very turns
    // they just asked for.
    const chatId = chatIdOf(conversationKey);
    const sessionEngine = engineOfSession(sessionId);
    const wsRegistry = this.ctx?.get?.('workspaceRegistry');
    // **The workspace comes from the session being entered.** The `allowRebind` callers (`/engine`, a
    // rewind, a group restore) pass neither cwd nor workspace, and falling back to the entry stored for
    // the conversation kept the *old* workspace: `/menu` then drew 「当前」 on the wrong workspace and
    // `/new` started there. The session's own directory is the authority; the stored id is only a hint
    // for a directory that resolves to no registered workspace.
    const sessionCwd = meta.cwd
      ? undefined
      : await this.sessionCwd(sessionId)
          .then((res: any) => (typeof res === 'string' ? res : res?.cwd))
          .catch(() => undefined);
    const resolvedCwd =
      meta.cwd ??
      sessionCwd ??
      (typeof wsRegistry?.get === 'function' && meta.workspaceId ? wsRegistry.get(meta.workspaceId)?.path : undefined);
    const workspaceId =
      meta.workspaceId ??
      (await this.workspaceIdForCwd(resolvedCwd)) ??
      this.state.entryFor?.(conversationKey)?.workspaceId ??
      this.state.workspaceFor?.(conversationKey) ??
      this.state.workspaceFor?.(chatId);
    await this.state.unarchive?.(sessionId);
    await this.state.bind(conversationKey, sessionId, {
      ...meta,
      resumeExisting: true,
      ...(workspaceId ? { workspaceId } : {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    });
    await this.state.setEngine?.(chatId, sessionEngine);
    await this.state.setEngineSession?.(chatId, sessionEngine, sessionId, workspaceId, resolvedCwd);
    if (sessionEngine !== 'dsh' && this.state.presetFor?.(chatId)) {
      await this.state.setPreset?.(chatId, undefined);
    }
    // **The group record names the session too, and `state.bind` never wrote it.** `/menu` reads the
    // group's own `workspaceId` first, and the group's title is the session's — a rebind that left both
    // behind is how a group kept advertising the workspace it no longer ran in. Only an existing group:
    // `markGroup` creates the record it patches, and a direct chat must not turn into a phantom group.
    if (this.state.groupFor?.(chatId)) {
      await this.state
        .markGroup?.(chatId, {
          sessionId,
          ...(workspaceId ? { workspaceId } : {}),
        })
        .catch?.(() => {});
    }
    this.rememberBinding(sessionId, conversationKey);
    this.log.info('conversation rebound to an existing session', { conversationKey, sessionId });
    return { sessionId };
  }

  /** The registered workspace whose path is `cwd`, or undefined (an unregistered directory). */
  async workspaceIdForCwd(cwd) {
    if (!cwd) return undefined;
    const registry = this.ctx?.get?.('workspaceRegistry');
    if (!registry) return undefined;
    const norm = (value) => String(registry.normalizePath?.(value) ?? value ?? '').replace(/[\\/]+$/, '');
    const target = norm(cwd);
    if (!target) return undefined;
    try {
      // Two shapes: a Host service lists, the standalone registry holds a map. Both name a workspace
      // with `{ id, path }`, which is all this needs.
      const items = typeof registry.list === 'function'
        ? await registry.list()
        : [...(registry.workspaces?.values?.() ?? [])];
      for (const workspace of items ?? []) {
        if (workspace?.path && norm(workspace.path) === target) return workspace.id;
      }
    } catch {
      // A registry that cannot be read costs the repair, never the binding.
    }
    return undefined;
  }

  /**
   * Repair this conversation's workspace from the session it is bound to.
   *
   * `/model` and `/engine` are where a stale binding becomes visible — both are per-session facts, and
   * the header's environment row, `/menu`'s 「当前工作区」 and where `/new` would land all read the
   * stored workspace. Re-resolving here means asking the model or the engine for the session heals the
   * label instead of requiring a brand-new conversation.
   *
   * Never throws: a repair that fails must cost the label, not the command.
   */
  async refreshBinding(conversationKey, { reason }: any = {}) {
    try {
      const sessionId = this.state.sessionFor(conversationKey);
      if (!sessionId) return { changed: false };
      const res = await this.sessionCwd(sessionId).catch(() => undefined);
      const cwd = typeof res === 'string' ? res : res?.cwd;
      if (!cwd) return { changed: false };
      const workspaceId = await this.workspaceIdForCwd(cwd);
      if (!workspaceId) return { changed: false };
      const chatId = chatIdOf(conversationKey);
      const entry = this.state.entryFor?.(conversationKey);
      const group = this.state.groupFor?.(chatId);
      if (entry?.workspaceId === workspaceId && (!group || group.workspaceId === workspaceId)) {
        return { changed: false };
      }
      await this.state.bind(conversationKey, sessionId, { workspaceId, cwd });
      if (group) await this.state.markGroup?.(chatId, { workspaceId, sessionId });
      this.log.info('re-resolved the conversation workspace from its session', {
        conversationKey,
        sessionId,
        workspaceId,
        reason,
      });
      return { changed: true, workspaceId, cwd };
    } catch (error: any) {
      this.log.debug('binding refresh skipped', { conversationKey, reason, error: String(error?.message ?? error) });
      return { changed: false };
    }
  }

  /**
   * Start the existence check for a bound session ahead of the prompt.
   *
   * The inbound path prepares attachments (downloads, the quoted message, a forwarded bundle) and only
   * then calls {@link prompt}, whose first step is this check — another engine or Host round trip, done
   * after the downloads instead of beside them. Starting it here lets the two overlap; the result is
   * kept for a few seconds and consumed once, so a later prompt never reads a stale answer.
   */
  precheckSession(sessionId) {
    if (!sessionId) return;
    const result = Promise.resolve()
      .then(() => this.sessionExists(sessionId))
      .catch(() => true);
    const prechecked = (this.prechecked ??= new Map<string, { at: number; result: Promise<boolean> }>());
    prechecked.set(sessionId, { at: Date.now(), result });
    while (prechecked.size > 64) prechecked.delete(prechecked.keys().next().value);
  }

  /** {@link sessionExists}, using a check {@link precheckSession} already started for this session. */
  checkSessionExists(sessionId) {
    const pre = this.prechecked?.get(sessionId);
    if (pre) {
      this.prechecked.delete(sessionId);
      if (Date.now() - pre.at < 10_000) return pre.result;
    }
    return this.sessionExists(sessionId);
  }

  /**
   * Whether a session is known to the Harness, live or persisted.
   *
   * **Without reading its log.** `sessionController.inspect` is a complete observation plus
   * `[...events]`, and this runs on the binding path of every message — a chat bound to a month-old
   * session paid for the whole history to answer a yes/no question. An observation lease with no
   * event access answers it from the header alone.
   */
  async sessionExists(sessionId) {
    const owner = engineOfSession(sessionId);
    const foreignEng =
      owner !== 'dsh'
        ? (this.ctx?.engineHub?.driverForSession?.(sessionId) ??
          (owner === 'cursor' ? this.ctx?.cursorEngine : undefined))
        : undefined;
    const query = foreignEng ?? this.ctx?.get?.('sessionQuery');
    if (typeof query?.observeSession === 'function') {
      let observation;
      try {
        observation = await query.observeSession(sessionId, { projectionMode: 'none' });
        // `header.cwd` is the query service's own "this session is real" marker; `inspect` uses the
        // same test, because a prepared session always has one.
        return observation?.header?.cwd !== undefined;
      } catch (error) {
        // **"Could not read it" is not "it is gone".** Both used to return `false`, and the caller unbinds
        // on `false` (`bind`): one failed observation was enough to drop the reader's conversation and
        // start a fresh one — silently, with their context gone and no card saying so. Only a not-found
        // answers the question that was actually asked.
        const why = String(error?.code ?? error?.message ?? '');
        if (/not[-_ ]?found|不存在|not exist/i.test(why)) {
          this.log.debug('the session is gone', { sessionId, error: why });
          return false;
        }
        this.log.warn('could not observe the session; keeping the binding', { sessionId, error: why });
        return true;
      } finally {
        try {
          observation?.[Symbol.dispose]?.();
        } catch {
          // Releasing a lease is best effort.
        }
      }
    }

    try {
      await this.controller.inspect(sessionId);
      return true;
    } catch (error) {
      this.log.debug('session inspect failed', { sessionId, error: String(error?.message ?? error) });
      return false;
    }
  }

  /**
   * The working directory of a session, for a path the reader typed.
   *
   * `/send docs/card-preview.html` has to resolve against *this conversation's* directory and no other
   * — the same header read `sessionExists` already does, with no event access.
   *
   * Returns `{ cwd }` or `{ why }` — **the reason is part of the answer** — because the reader is shown
   * it: "no conversation is bound yet", "this Host has no query service" and "the observation failed"
   * all used to collapse into one message that only fitted the first.
   *
   * @param {string} sessionId
   * @returns {Promise<{cwd: string} | {why: string}>}
   */
  async sessionCwd(sessionId) {
    const owner = engineOfSession(sessionId);
    const foreignEng =
      owner !== 'dsh'
        ? (this.ctx?.engineHub?.driverForSession?.(sessionId) ??
          (owner === 'cursor' ? this.ctx?.cursorEngine : undefined))
        : undefined;
    if (foreignEng && owner !== 'dsh') {
      try {
        const obs = await foreignEng.observeSession(sessionId);
        const cwd = obs?.header?.cwd ?? obs?.session?.cwd ?? obs?.cwd;
        return cwd ? { cwd } : { why: '这个会话还没有工作目录。' };
      } catch {
        return { why: '读取会话信息失败，稍后再试一次。' };
      }
    }
    const query = this.ctx?.get?.('sessionQuery');
    if (!sessionId) return { why: '这个对话还没有绑定会话，先发一条消息让它开始。' };
    if (typeof query?.observeSession === 'function') {
      let observation;
      try {
        observation = await query.observeSession(sessionId, { projectionMode: 'none' });
        const cwd = observation?.header?.cwd ?? observation?.session?.cwd ?? observation?.meta?.cwd ?? observation?.cwd;
        return cwd ? { cwd } : { why: '这个会话还没有工作目录。' };
      } catch (error) {
        this.log.debug('session cwd lookup failed', { sessionId, error: String(error?.message ?? error) });
        return { why: '读取会话信息失败，稍后再试一次。' };
      } finally {
        try {
          observation?.[Symbol.dispose]?.();
        } catch {
          // Releasing a lease is best effort.
        }
      }
    }
    const controller = this.ctx?.get?.('sessionController');
    if (typeof controller?.inspect === 'function') {
      try {
        const inspected = await controller.inspect(sessionId);
        const cwd = inspected?.header?.cwd ?? inspected?.session?.cwd ?? inspected?.meta?.cwd ?? inspected?.cwd;
        return cwd ? { cwd } : { why: '这个会话还没有工作目录。' };
      } catch {
        return { why: '读取会话信息失败，稍后再试一次。' };
      }
    }
    return { why: '这个 Host 没有提供会话查询接口，无法确定工作目录。' };
  }

  /**
   * The messages waiting behind a session's running turn.
   *
   * **The Host's own inbox, read rather than inferred.** A message sent while a turn is running is
   * accepted into `next-turn` by `prompt({mode:'queue'})` — this channel has been doing that all along
   * — but nothing here ever asked what was in it, so the reader got no list and no way to change their
   * mind. The projection is the same one the Web UI's queue dock renders.
   *
   * `inbox['next-step']` is deliberately **not** included: those messages have already been taken into
   * the running turn and are on their way to the model. Showing them beside the cancellable ones would
   * offer a delete button for something already decided.
   *
   * @param {string} sessionId
   * @returns {Promise<object[]|undefined>} Oldest first; `undefined` when the inbox could not be read,
   *   which the caller must not render as 「没有排队」.
   */
  async queuedMessages(sessionId) {
    if (!sessionId) return undefined;
    try {
      const snapshot = await this.controller.projections({ sessionId });
      const list = snapshot?.values?.inbox?.['next-turn'];
      return Array.isArray(list) ? list : [];
    } catch (error) {
      this.log.debug('could not read a session’s inbox', {
        sessionId,
        error: String(error?.message ?? error),
      });
      return undefined;
    }
  }

  /**
   * Cancel, steer, or edit one queued message.
   *
   * Throws with the Host's own code, which the caller needs: `session/queue-item-not-found` means the
   * message was claimed between the render and the click (the card is stale, not broken), and
   * `session/steer-unavailable` means the turn stopped accepting steering.
   *
   * @param {{sessionId: string, itemId: string, action: 'remove'|'steer'|'edit', text?: string}} input
   */
  async actOnQueued({ sessionId, itemId, action, text }: any) {
    if (!sessionId || !itemId) throw new Error('缺少会话或队列条目');
    if (action !== 'remove' && action !== 'steer' && action !== 'edit') {
      throw new Error(`不支持的队列操作：${action}`);
    }
    return this.controller.updateQueue({
      sessionId,
      itemId,
      action: { kind: action, ...(typeof text === 'string' && text.trim() ? { text: text.trim() } : {}) },
    });
  }

  /**
   * Abort any running turn in the conversation's bound session.
   *
   * @param {string} conversationKey
   */
  async abort(conversationKey) {
    const sessionId = this.state.sessionFor(conversationKey);
    if (!sessionId) return { cancelled: false };
    if (typeof this.controller?.cancel === 'function') {
      return await this.controller.cancel({ sessionId });
    }
    return { cancelled: false };
  }

  /**
   * Rewind a conversation's bound session by `steps` turns (or to `targetTurnIndex`) and restore
   * workspace files. If the engine returns a forked child session ID, rebinds the conversation
   * to the forked session transparently.
   *
   * @param {string} conversationKey
   * @param {{ sessionId?: string, steps?: number, targetTurnIndex?: number, restoreFiles?: boolean }} [options]
   */
  async rewindSession(conversationKey, { sessionId: explicitSessionId, steps = 1, targetTurnIndex, restoreFiles = true }: any = {}) {
    const sessionId = explicitSessionId || this.state.sessionFor(conversationKey);
    if (!sessionId) return { rewound: false };
    const hub = this.ctx?.engineHub ?? this.ctx?.get?.('engineHub');
    if (typeof hub?.rewindSession === 'function') {
      const res = await hub.rewindSession(sessionId, {
        steps,
        targetTurnIndex,
        restoreFiles,
      });
      if (res?.sessionId && res.sessionId !== sessionId && conversationKey) {
        await this.bindExisting(conversationKey, res.sessionId, { allowRebind: true });
      }
      return res;
    }
    return { rewound: false, sessionId };
  }

  /**
   * The session's goal, as the Host's own view of it.
   *
   * **Two sources, and this is the second one.** The durable `goal/change` event carries the objective,
   * the phase and the round count — everything except `activation`, which is process-local by design and
   * never persisted ("A fresh cache and every `agent/created` edge disarm continuation"). The chip has to
   * know it: `pause` and `resume` are each refused in the other's state. So the event gives the strip
   * immediately, and this read fills in the one field it could not.
   *
   * `undefined` means "no goal, or could not find out" — the caller must not read it as a clear.
   *
   * @param {string} sessionId
   * @returns {Promise<object|undefined>}
   */
  async goalView(sessionId) {
    const goals = this.ctx.get('goals');
    if (!goals || typeof goals.get !== 'function' || !sessionId) return undefined;
    const agent = await this.agentFor(sessionId);
    if (!agent) return undefined;
    try {
      const view = await goals.get(agent);
      return view ? { ...view } : undefined;
    } catch (error) {
      // A deployment that mounts the goal domain but not its projection, an agent that went away
      // between the two awaits, a replayed log the strict fold refused — all the same to the reader,
      // and all invisible without this line.
      this.log.debug('could not read the goal', { sessionId, error: String(error?.message ?? error) });
      return undefined;
    }
  }

  /**
   * Pause an active session goal on `/stop` when the session is not already handled by `EngineHub`.
   */
  async pauseActiveGoal(sessionId) {
    if (!sessionId) return undefined;
    const goals = this.ctx.get('goals');
    if (!goals || typeof goals.get !== 'function' || typeof goals.pause !== 'function') return undefined;
    const agent = await this.agentFor(sessionId);
    if (!agent) return undefined;
    try {
      const cur = await goals.get(agent);
      if (cur && cur.phase === 'active' && cur.id && Number.isSafeInteger(cur.revision)) {
        return await goals.pause(agent, { id: cur.id, revision: cur.revision });
      }
    } catch (error) {
      this.log.debug('could not pause the active goal on stop', {
        sessionId,
        error: String(error?.message ?? error),
      });
    }
    return undefined;
  }

  /**
   * Pause or resume a goal.
   *
   * Throws rather than returning a flag: the three refusals a reader can actually cause — no goal
   * service, no live agent, a stale revision — need different words on the card, and the caller is the
   * only place that knows which one it got.
   *
   * @param {{sessionId: string, ref: {id: string, revision: number}, action: 'pause'|'resume'}} input
   */
  async actOnGoal({ sessionId, ref, action }: any) {
    if (action !== 'pause' && action !== 'resume') throw new Error(`不支持的目标操作：${action}`);
    const goals = this.ctx.get('goals');
    if (!goals || typeof goals[action] !== 'function') throw new Error('这个部署没有启用目标服务');
    // The service refuses an agent that is not live under its id, and `agentFor` is the only place
    // that knows how a session id becomes one.
    const agent = await this.agentFor(sessionId);
    if (!agent) throw new Error('会话当前不在运行，无法改动目标');
    if (!ref?.id || !Number.isSafeInteger(ref.revision)) throw new Error('缺少目标版本');
    return goals[action](agent, { id: ref.id, revision: ref.revision });
  }

  /**
   * Admit one user message into the conversation's session.
   *
   * `requestId` is derived from the Feishu event id on purpose: Feishu redelivers an event
   * when the handler is slow or the socket reconnects, and the controller returns the original
   * acceptance for an already-queued `requestId` instead of appending a duplicate message.
   *
   * @param {object} input
   * @param {string} input.conversationKey
   * @param {string} input.text
   * @param {string} input.requestId
   * @param {string} [input.title]
   * @param {object[]} [input.images] Pictures taken off the message, sent beside the text.
   * @param {(sessionId: string, created: boolean) => void} [input.onSession] Called once the session
   *   exists and before the prompt is submitted, so the reply card can be opened first.
   * @param {(sessionId: string, queued?: boolean) => void} [input.onPromptTurn] Prepares a reply when
   *   the engine admits a normal prompt, before a queued or immediate turn can start.
   * @returns {Promise<{ sessionId: string, created: boolean }>}
   */
  async prompt({ conversationKey, text, images, requestId, title, onSession, onPromptTurn, autoSteer }: any) {
    const { sessionId, created } = await this.ensureSession(conversationKey, { title });
    // Opening the reply card is two HTTP round-trips (create the entity, send the message), and a
    // fast model finishes its whole answer in less time than that — measured on a real turn: 295
    // characters in 529 ms. So the card is opened *before* the prompt is submitted; opening it
    // afterwards shows the answer complete and never streaming.
    if (onSession) {
      try {
        onSession(sessionId, created);
      } catch (error) {
        // Cosmetic with respect to admission: a failure here must not cost the user their message.
        this.log.warn('the reply card could not be opened before the prompt', {
          error: String(error?.message ?? error),
        });
      }
    }
    // One content list: what the person typed, then what they attached. An image-only message sends no
    // text part at all — the Host admits a prompt that carries an attachment, and an empty text part
    // would add nothing a model can use.
    const content: any[] = [
      ...(text ? [{ type: 'text', text }] : []),
      ...(Array.isArray(images) ? images : []),
    ];
    // `autoSteer` asks the engine to join a running turn before falling back to the queue.
    const request = {
      requestId,
      sessionId,
      mode: 'queue',
      content,
      // Read after `onSession`: whether this message opened a card of its own is decided there.
      ...((typeof autoSteer === 'function' ? autoSteer() : autoSteer) ? { autoSteer: true } : {}),
    };
    const controller = this.controller;
    const signal = AbortSignal.timeout(PROMPT_TIMEOUT_MS);
    const preparePromptTurn = typeof onPromptTurn === 'function' ? (queued?: boolean) => {
      try {
        onPromptTurn(sessionId, queued);
      } catch (error) {
        this.log.warn('the reply card could not be prepared for a prompt', { error: String(error?.message ?? error) });
      }
    } : undefined;
    let admitted: any;
    if (preparePromptTurn && typeof controller.promptWithTurnHook === 'function') {
      admitted = await controller.promptWithTurnHook(request, signal, preparePromptTurn);
    } else {
      preparePromptTurn?.();
      admitted = await controller.prompt(request, signal);
    }
    await this.state.touch(conversationKey);
    return {
      sessionId,
      created,
      steered: admitted?.steered === true,
      ...(admitted?.steering ? { steering: admitted.steering } : {}),
    };
  }

  /**
   * The live agent for a session, needed by the HITL answerers.
   *
   * @param {string} sessionId
   * @returns {Promise<object | undefined>}
   */
  async agentFor(sessionId) {
    try {
      const resolved = await this.controller.resolveAgent(sessionId);
      return resolved?.agent;
    } catch (error) {
      this.log.debug('resolveAgent failed', { sessionId, error: String(error?.message ?? error) });
      return undefined;
    }
  }

  /**
   * Resolve the conversation behind an outbound event.
   *
   * Events carry the session object, not our key, so maintain the reverse index and fall back
   * to the persisted bindings — an event for a session bound in a previous process life still
   * routes correctly (for example a turn that keeps running while the connection reconnects).
   *
   * @param {string} sessionId
   * @returns {string | undefined}
   */
  conversationFor(sessionId) {
    const known = this.bySession.get(sessionId);
    if (known) return known;
    // **A miss is remembered too.** This runs on every outbound frame — every token of every session
    // the Host is running, including the ones started from the Web UI, which this channel will never
    // own — and a miss fell through to copying and scanning the whole binding table each time. A
    // session that is not ours stays not-ours until a turn ends or a binding changes, and both of
    // those clear this set.
    // Bounded and correctable: a miss is remembered so the binding table is not copied on every
    // outbound frame, but the entry is dropped whenever the session turns out to be ours
    // ({@link rememberBinding}) and at the end of every turn ({@link forgetForeign}). The first is
    // what fixes the deadlock; the second honours what this cache always claimed to do.
    //
    // **It is not trusted for a session this channel has owned.** A negative entry outliving the
    // conditions that produced it is the failure this cache keeps producing: the frames for a whole
    // turn were dropped, the answer stayed in the Harness, and the reader's card sat at
    // 「正在思考…」 until they gave up. For an owned session the lookup therefore falls through to the
    // binding table again — one scan, on the frame path of a session that is ours, and only while the
    // reverse index has no answer.
    if (this.foreignSessions.has(sessionId) && !this.everOwned.has(sessionId)) return undefined;
    if (this.retiredSessions.has(sessionId)) return undefined;
    for (const [chatId, entry] of Object.entries((this.state.all()) as Record<string, any>)) {
      if (entry.sessionId === sessionId) {
        this.rememberBinding(sessionId, chatId);
        return chatId;
      }
    }
    if (this.everOwned.has(sessionId)) this.noteDropped(sessionId);
    this.foreignSessions.add(sessionId);
    // Bounded: a Host running many foreign sessions must not grow this without limit.
    if (this.foreignSessions.size > FOREIGN_CACHE_LIMIT) {
      this.foreignSessions.clear();
    }
    return undefined;
  }

  /** Forget a negative lookup, e.g. because a session was just bound to this channel. */
  forgetForeign(sessionId) {
    if (sessionId) {
      this.foreignSessions.delete(sessionId);
      this.droppedAt.delete(sessionId);
    }
  }

  /**
   * Stop routing a session this channel has retired (`/new`, archiving).
   *
   * **The reverse index outlives the binding, and that is a bug with two faces.** `unbind` releases
   * the conversation but nothing removed the session from `bySession`, so frames from a session the
   * reader had already walked away from still resolved to *its* conversation key — and by then that
   * conversation belongs to the new session. A retired turn's `turn/end` then closed the new card, or
   * was absorbed by its `turnsAhead` and never closed anything, and a retired turn's deltas were
   * appended to the new card's answer.
   *
   * Dropping the entry is enough: {@link conversationFor} only trusts this map as a cache and falls
   * back to the binding table, so a session that is still bound (any live conversation) re-resolves
   * on the next frame, while a retired one resolves to nothing — which is the truth, and is recorded
   * by {@link noteDropped}.
   *
   * @param {string} sessionId
   */
  retire(sessionId) {
    if (!sessionId) return;
    this.bySession.delete(sessionId);
    // Only a session nothing is bound to any more is a closed case; one still bound elsewhere (a
    // session shared by a chat and a topic) keeps re-resolving through the table, as before.
    const stillBound = Object.values((this.state.all()) as Record<string, any>).some((entry: any) => entry?.sessionId === sessionId);
    if (!stillBound) {
      this.retiredSessions.add(sessionId);
      if (this.retiredSessions.size > 256) this.retiredSessions.delete(this.retiredSessions.values().next().value);
    }
    // The rate limit is per session and about to matter again, since the retired turn may still be
    // emitting its last frames.
    this.droppedAt.delete(sessionId);
    this.log.info('session retired; its frames no longer route to a conversation', { sessionId });
  }

  /**
   * Record that frames for a session this channel has owned resolved to no conversation.
   *
   * This is the one moment where a reply is lost without anything throwing: no card is opened, no
   * send is attempted, and the turn still completes normally in the Harness. Rate-limited to one line
   * per session per minute because the condition holds for every frame of the turn.
   */
  noteDropped(sessionId) {
    const now = Date.now();
    if (now - (this.droppedAt.get(sessionId) ?? 0) < DROPPED_RECORD_MS) return;
    this.droppedAt.set(sessionId, now);
    if (this.droppedAt.size > 256) this.droppedAt.clear();
    this.log.warn('outbound frames for an owned session resolved to no conversation', { sessionId });
    this.trail?.recordAlways?.('outbound.dropped', { sessionId, reason: 'no binding' });
  }
}
