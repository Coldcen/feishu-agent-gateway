/**
 * The `/sessions` and `/status` family: what this conversation is attached to, and what it is doing.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins rather than
 * free functions.
 *
 * @module src/channels/feishu/commands/handlers/sessions
 */

import { chatIdOf } from '../../bridge/session/router.js';
import { appLinkFor } from '../../bridge/groups/names.js';
import { MOBILE_SESSION_PAGE_SIZE, SESSION_PAGE_SIZE, dirBrowserCard, focusedWorkspace, groupJumpListCard, infoCard, renderPlaceCard, sessionHistoryCard, statusCard, successCard } from '../../cards/index.js';
import { SESSION_ARCHIVE, SESSION_DIR_BROWSE, SESSION_DIR_MKDIR, SESSION_DIR_NATIVE, SESSION_DIR_SELECT, SESSION_ENGINE, SESSION_HISTORY, SESSION_NEW, SESSION_OPEN, SESSION_REFRESH, SESSION_SWITCH, STATUS_COMPACT, STATUS_DOCTOR, STATUS_MODEL, STATUS_REFRESH, WORKSPACE_REFRESH, WORKSPACE_REMOVE, WORKSPACE_SWITCH } from '../../cards/design/actions.js';
import { formatTokens, formatWhen, shortenPath } from '../../cards/design/format.js';
import {
  cleanModelDisplayName,
  extractModelContext,
  extractModelEffort,
  formatContextLabel,
  formatEffortLabel,
} from '../../cards/picker/model.js';
import { plain } from '../../cards/design/primitives.js';
import { vendorOf } from '../../cards/design/vendor.js';
import { clampPage } from './shared.js';
import { byRecent } from '../harness.js';
import { ENGINE_ALIASES, ENGINE_CATALOG, ENGINE_IDS, engineOfSession, engineUsesBrowserLogin } from '../../../../engines/catalog.js';
import {
  checkSystemRootSafety,
  createSubdirectory,
  discoverLocalProjects,
  inspectDirectory,
  isNativeFolderDialogOpen,
  normalizeFsPath,
  openNativeFolderDialog,
  sameFsPath,
} from '../../../../gateway/directory-browser.js';

/** `/new -<flag>` engine flags: every engine id plus short spoken aliases `cc`, `kilo`, and `agy`. */
const NEW_FLAG_ENGINES: Record<string, string> = Object.fromEntries([
  ...ENGINE_IDS.map((id) => [id, id]),
  ['cc', ENGINE_ALIASES.cc],
  ['kilo', ENGINE_ALIASES.kilo],
  ['agy', ENGINE_ALIASES.agy],
]);
const NEW_ENGINE_FLAG = new RegExp(`^(?:-|—|--)(${Object.keys(NEW_FLAG_ENGINES).join('|')})(?:\\s+(.*))?$`, 'i');

export const sessionsHandlers = {
  async onStatusAction(this: any, action, conversationKey, message) {
    switch (action.op) {
      case STATUS_REFRESH:
        return this.viewStatus(conversationKey, { message });
      case STATUS_MODEL:
        return this.viewModel(conversationKey, {});
      case STATUS_COMPACT:
        return this.doCompact(conversationKey, { fromMenu: true, message });
      case STATUS_DOCTOR:
        // The 渠道自检 button on menu cards drawn before it merged into 环境与自检
        return this.viewEnv(conversationKey, { message });
      default:
        return null;
    }
  },

  async onSessionAction(this: any, action, conversationKey, message) {
    // The page the card was on. Every row button carries it, so acting on a row redraws that page
    // instead of jumping back to the first one.
    const view = { wid: action.wid, wp: action.wp, so: action.so, sp: action.sp, message };
    switch (action.op) {
      case SESSION_REFRESH:
        return this.viewSessions(conversationKey, { ...view, refreshHistory: true, ...(action.jump ? { jump: true } : {}) });
      case SESSION_OPEN:
        if (action.ws_jump && typeof action.option === 'string' && action.option.trim()) {
          return this.switchWorkspace(conversationKey, action.option.trim(), { message });
        }
        return this.viewSessions(conversationKey, view);
      case SESSION_DIR_BROWSE: {
        const targetPath =
          typeof action.option === 'string' && action.option.trim()
            ? action.option.trim()
            : typeof action.p === 'string'
              ? action.p.trim()
              : undefined;
        return this.viewDirectoryBrowser(conversationKey, { targetPath, message });
      }
      case SESSION_DIR_NATIVE: {
        return this.triggerNativeDirectoryDialog(conversationKey, {
          defaultPath: typeof action.p === 'string' ? action.p.trim() : undefined,
          replaceCard: action.replaceCard,
          message,
        });
      }
      case SESSION_DIR_MKDIR: {
        const parentPath = typeof action.p === 'string' ? action.p.trim() : undefined;
        const folderName =
          typeof action.formValue?.folder_name === 'string'
            ? action.formValue.folder_name
            : typeof action.name === 'string'
              ? action.name
              : '';
        const res = createSubdirectory(parentPath, folderName);
        if (!res.ok) {
          return this.viewDirectoryBrowser(conversationKey, {
            targetPath: parentPath,
            note: res.error,
            noteTone: 'error',
            message,
          });
        }
        return this.viewDirectoryBrowser(conversationKey, {
          targetPath: res.createdPath,
          note: res.alreadyExisted
            ? `目录「${res.folderName}」已存在，已进入预览。`
            : `已新建目录「${res.folderName}」，确认下方预览后可点击「选定此目录并进入工作区」。`,
          noteTone: 'success',
          message,
        });
      }
      case SESSION_DIR_SELECT: {
        const chosenPath =
          typeof action.p === 'string' && action.p.trim()
            ? action.p.trim()
            : typeof action.option === 'string'
              ? action.option.trim()
              : '';
        if (!chosenPath) return this.viewDirectoryBrowser(conversationKey, { message });
        const safety = checkSystemRootSafety(chosenPath);
        if (safety.blocked) {
          return this.viewDirectoryBrowser(conversationKey, {
            targetPath: chosenPath,
            note: safety.reason,
            noteTone: 'error',
            message,
          });
        }
        return this.doChangeDirectory(conversationKey, chosenPath, { message });
      }
      case SESSION_SWITCH: {
        if (!action.sid) return this.viewSessions(conversationKey, view);
        if (!(await this.router.sessionExists(action.sid))) {
          return this.viewSessions(conversationKey, { ...view, note: '这条会话已经不存在了，列表已刷新。', noteTone: 'error' });
        }
        // The card on screen belongs to the session being left. Its turn keeps running in the Harness,
        // but after the rebind no frame of it can resolve to this conversation, so the card would sit
        // on 「正在思考…」 until the thirty-minute valve — or worse, be reused by the new session's turn.
        if (this.state.sessionFor?.(conversationKey) !== action.sid) {
          this.replies?.retire?.(conversationKey, { reason: 'timeout' });
        }
        try {
          // **The workspace comes from the session being entered, never from the one being left.**
          //
          // This used to write `entryFor(conversationKey)?.workspaceId` — the workspace of the
          // conversation *before* the click. Clicking a session inside workspace B while sitting in
          // workspace A therefore stored A's id against the now-bound B session, and the card drew
          // 「● 当前」 on A while the answers came from B. The damage only showed later: `/new` reads
          // that stored id to decide where the fresh conversation belongs, so it went back to A, and
          // from then on the reader could only ever browse A's sessions.
          const sessions = await this.harness.listSessions(this.archivedFilter()).catch(() => []);
          const targetSession = sessions.find((item) => item.sessionId === action.sid);
          await this.router.bindExisting(conversationKey, action.sid, {
            cwd: targetSession?.cwd,
            workspaceId: await this.workspaceIdForSession(action.sid, {
              sessions,
              // The panel the row was drawn under, then the stored id: both are only hints, and the
              // session's own directory above outranks them.
              fallback:
                action.wid ??
                this.state.entryFor?.(conversationKey)?.workspaceId ??
                this.state.workspaceFor?.(conversationKey),
            }),
          });
          this.noteModelChanged?.(action.sid, chatIdOf(conversationKey));
          void this.syncPanel?.({ sessionId: action.sid }).catch(() => {});
        } catch (error) {
          // The one refusal this call produces on purpose: a session group's session is fixed, because
          // the group *is* that session. Reported as a note on the refreshed card, not a thrown toast.
          return this.viewSessions(conversationKey, {
            ...view,
            note: String(error?.message ?? error),
            noteTone: 'error',
          });
        }
        return this.viewSessions(conversationKey, {
          ...view,
          note: '已切换到该会话，直接发消息即可继续。',
        });
      }
      case SESSION_ARCHIVE: {
        if (!action.sid) return this.viewSessions(conversationKey, view);
        // **Idempotent, like the switch branch above.** One session can be bound to several
        // conversations, so a drawer left open in a second chat still offers 归档 for a session the
        // first chat already retired — and the second click re-archived a retired session, with an
        // outcome that depended entirely on what the Host does with that.
        if (this.state.isArchived?.(action.sid) === true) {
          return this.viewSessions(conversationKey, { ...view, note: '这条会话已经归档了，列表已刷新。' });
        }
        if (!(await this.router.sessionExists(action.sid))) {
          return this.viewSessions(conversationKey, {
            ...view,
            note: '这条会话已经不存在了，列表已刷新。',
            noteTone: 'error',
          });
        }
        const bound = this.state.sessionFor(conversationKey);
        const entryBeforeArchive = this.state.entryFor?.(conversationKey);
        let preservedWsId =
          action.wid ??
          entryBeforeArchive?.workspaceId ??
          this.state.workspaceFor?.(conversationKey) ??
          this.state.workspaceFor?.(chatIdOf(conversationKey));
        if (!preservedWsId && bound === action.sid) {
          preservedWsId = await this.workspaceIdForSession(action.sid).catch(() => undefined);
        }
        await this.harness.archiveSession(action.sid);
        // The registry keeps its archive set private, so nothing else can tell `/resume` that this
        // session is gone. Without this the row stays exactly where it was and clicking it opens a
        // conversation that no longer exists.
        await this.state.markArchived?.(action.sid);
        this.harness.invalidateTitles();
        // Archiving the conversation the chat is currently bound to would leave the binding dead,
        // so the chat is pointed at a live one immediately rather than failing on the next message.
        if (bound === action.sid) {
          await this.state.unbind(conversationKey);
          if (preservedWsId) {
            await this.state.setWorkspace?.(conversationKey, preservedWsId);
          }
          // The running card went with that session: closed here rather than left ticking, and
          // retired in the router so its abort cannot be mistaken for the *next* card's turn end.
          // Guarded by `bound === action.sid` — archiving some other session from the drawer must
          // not close a reply this conversation is still streaming.
          this.replies?.retire?.(conversationKey);
        }
        this.router?.retire?.(action.sid);
        // And every *other* conversation bound to it is released too — a group left pointing at a
        // retired session answers nothing at all, which is the report "the bot stopped replying here".
        // Their cards are closed with them, for the same reason as in `/new`.
        const released = (await this.state.unbindSession?.(action.sid)) ?? [];
        for (const key of released) this.replies?.retire?.(key);
        // `/new` retires a session exactly like this button does, so every group that referenced it
        // receives the same archived state while the released conversation keys are still known.
        // Archive state never changes the user-managed group name.
        await this.markGroupsArchived(action.sid, [conversationKey, ...released], entryBeforeArchive?.title);
        return this.viewSessions(conversationKey, {
          ...view,
          wid: action.wid ?? preservedWsId,
          note: '已归档该会话（历史日志仍保留）。',
        });
      }
      case SESSION_NEW:
        return this.doNew(conversationKey, { message, note: '已开启新对话，之前的会话已归档。' });
      case SESSION_HISTORY: {
        const limit = Number.isFinite(Number(action.n)) ? Number(action.n) : 5;
        return this.viewHistory(conversationKey, [String(limit)], {
          message,
          sessionId: typeof action.sid === 'string' && action.sid ? action.sid : undefined,
        });
      }
      case SESSION_ENGINE: {
        const targetEngine = ENGINE_IDS.includes(action.e) ? action.e : 'dsh';
        const res = await this.switchConversationEngine(conversationKey, targetEngine, {
          preferredWorkspaceId: action.wid,
        });
        return this.viewSessions(conversationKey, {
          wid: res.workspaceId ?? action.wid,
          note: res.note,
          noteTone: res.noteTone,
          message,
        });
      }
      default:
        return null;
    }
  },

  async onWorkspaceAction(this: any, action, conversationKey, message) {
    switch (action.op) {
      case WORKSPACE_REFRESH:
        return this.viewWorkspaces(conversationKey, { message, refreshHistory: true });
      case WORKSPACE_SWITCH: {
        const wid =
          typeof action.option === 'string' && action.option.trim()
            ? action.option.trim()
            : action.wid;
        if (!wid) return this.viewWorkspaces(conversationKey, { message });
        return this.switchWorkspace(conversationKey, wid, { message });
      }
      case WORKSPACE_REMOVE: {
        const wid = action.wid;
        if (!wid) return this.viewWorkspaces(conversationKey, { message });
        return this.removeWorkspace(conversationKey, wid, { message });
      }
      default:
        return null;
    }
  },

  // ── views ────────────────────────────────────────────────────────────────────────

  /** The bound session, or undefined. */
  boundSession(this: any, conversationKey) {
    return this.state.sessionFor(conversationKey);
  },

  /** The active engine for this conversation (`'dsh'` | `'cursor'`). */
  activeEngineFor(this: any, conversationKey) {
    const sid = this.boundSession(conversationKey);
    if (sid) return engineOfSession(sid);
    return this.state.engineFor?.(chatIdOf(conversationKey)) ?? this.config.defaultEngine ?? 'dsh';
  },

  /**
   * Mark every session group that mirrors a session this channel has just retired.
   *
   * **Why this cannot be left to `reconcileArchives`.** That sweep finds a group's session through the
   * binding, and retiring a session releases the binding — so from the moment of the archive the group
   * is invisible to it and its name keeps saying the conversation is live. (The record's own
   * `sessionId` closes that hole on the next sweep, but a person who just archived a session should
   * not have to wait up to 25 seconds, nor depend on a timer to see the group renamed at all.)
   *
   * `markArchived` answers `skipped: 'unmanaged'` for a chat this channel does not manage, which is
   * why this can be handed every conversation the retirement released without a group check first.
   *
   * @param {string} sessionId The session that was just retired.
   * @param {(string|undefined)[]} keys Conversation keys the retirement released, suffixed or not.
   */
  async markGroupsArchived(this: any, sessionId, keys) {
    if (!this.groups?.markArchived) return;
    const targets = new Set<any>((keys ?? []).filter(Boolean).map((key) => chatIdOf(key)));
    // **The session's own group, whether or not a binding still points at it.** `chatForSession`
    // answers from the record's remembered id when the live binding is gone, which is the only way to
    // reach a group that was already orphaned — the released keys cannot name it, because it was not
    // among them.
    const ownChat = sessionId ? this.state.chatForSession?.(sessionId) : undefined;
    if (ownChat) targets.add(ownChat);
    for (const chatId of targets) {
      try {
        const result = await this.groups.markArchived(chatId);
        if (result && result.skipped !== 'unmanaged') {
          this.trail?.recordAlways?.('group.archived', { chatId, sessionId, ...result });
        }
      } catch (error) {
        // Archive-state bookkeeping must never block session retirement or alter the group name.
        this.log.warn('could not mark a retired session’s group as archived', {
          chatId,
          error: String(error?.message ?? error),
        });
      }
    }
  },

  /**
   * The workspace a session actually lives in, or the hint when nothing can be resolved.
   *
   * **A session's own `cwd` is the authority** — the stored `workspaceId` on a binding is display
   * metadata, and the comment on it says so. Every path that rebinds a conversation and wants to
   * record which workspace it moved to has to ask the session, not the entry it is replacing;
   * trusting the entry is what made `/new` walk back to the previous workspace.
   *
   * @param {string} sessionId
   * @param {{sessions?: object[], fallback?: string}} [options] `sessions` when the caller already
   *   holds the listing, so the whole corpus is not read twice.
   * @returns {Promise<string|undefined>}
   */
  async workspaceIdForSession(this: any, sessionId, { sessions, fallback }: any = {}) {
    if (!sessionId) return fallback;
    const list = sessions ?? (await this.harness.listSessions(this.archivedFilter()).catch(() => []));
    let cwd = list.find((item) => item.sessionId === sessionId)?.cwd;
    if (!cwd && this.router?.sessionCwd) {
      const cwdRes = await this.router.sessionCwd(sessionId).catch(() => undefined);
      cwd = typeof cwdRes === 'string' ? cwdRes : cwdRes && 'cwd' in cwdRes ? cwdRes.cwd : undefined;
    }
    if (!cwd) return fallback;
    const workspaces = await this.harness.listWorkspaces({ sessions: list }).catch(() => []);
    // An unregistered directory resolves to nothing, and the caller's hint is a better answer than
    // nothing at all — the card still names a workspace the reader recognises.
    return workspaces.find((workspace) => sameFsPath(workspace.path, cwd))?.id ?? fallback;
  },

  /**
   * The `/status` card.
   *
   * Composed from four independent reads, each allowed to fail on its own: a missing model catalog
   * or workspace registry should cost a line on the card, never the whole card.
   */
  async viewStatus(this: any, conversationKey, /** @type {{message?: any, note?: any, noteTone?: any}} */ { message, note, noteTone }: any = {}) {
    const cached = this.scopes.get(conversationKey);
    // A card click carries no `chatType`; reading one from it recorded every group as a direct chat.
    const isGroup = message?.chatType ? message.chatType === 'group' : cached?.isGroup === true;
    const groupSuffix = isGroup ? '，影响群内所有成员' : '';
    const sessionId = this.boundSession(conversationKey);
    const connection = this.connectionSnapshot();
    const scope = this.scopeFor(conversationKey, sessionId, { isGroup });

    if (!sessionId) {
      const hub = this.router?.ctx?.engineHub;
      return statusCard({
        scope,
        sessionId: undefined,
        isGroup,
        groupSuffix,
        botName: connection?.bot?.name,
        engines: hub?.engineStatuses?.(),
        defaultEngine: this.state?.engineFor?.(conversationKey) ?? this.config?.defaultEngine,
        defaultWorkspace: this.router?.startup?.path ?? this.config?.defaultWorkspace,
        subtitle: '这个对话还没有会话',
        note,
        noteTone,
      });
    }

    const [modelInfo, usage, sessions, modeLine] = await Promise.all([
      this.harness.sessionModel(sessionId).catch(() => ({})),
      this.harness.contextUsage(sessionId).catch(() => ({})),
      this.harness.listSessions(this.archivedFilter()).catch(() => []),
      this.describePreset(sessionId, conversationKey).catch(() => undefined),
    ]);
    const defaults = this.harness.defaultModel(sessionId);
    const defaultModel = defaults ? `${defaults.model}` : undefined;
    const effectiveModel = modelInfo.model ?? defaultModel;
    const effectiveProvider = modelInfo.provider ?? defaults?.provider;
    const [workspaces, vendorIconKey] = await Promise.all([
      this.harness.listWorkspaces({ sessions }).catch(() => []),
      this.vendorIconFor(effectiveModel, effectiveProvider),
    ]);

    const entry = this.state.entryFor?.(conversationKey);
    const session = sessions.find((item) => item.sessionId === sessionId);
    const cwd = session?.cwd;
    const workspace = cwd ? workspaces.find((item) => sameFsPath(item.path, cwd)) : undefined;
    const engineId = engineOfSession(sessionId);
    const engineMeta = ENGINE_CATALOG.find((item) => item.id === engineId);
    const engineStatus = this.router?.ctx?.engineHub?.engineStatuses?.()?.[engineId];
    const engineLabel = engineMeta
      ? `${engineMeta.name}${engineStatus ? (engineStatus.online ? ' (在线)' : ' (离线)') : ''}`
      : engineId;

    const stats = [
      usage.messageCount > 0 ? `${usage.messageCount} 条消息` : undefined,
      session ? `最近活跃 ${formatWhen(session.updatedAt, { nowMs: Date.now() })}` : undefined,
      usage.usedTokens > 0 ? `${formatTokens(usage.usedTokens)} tokens` : undefined,
    ]
      .filter(Boolean)
      .join(' · ');

    const connectionLabel =
      connection.state === 'connected'
        ? '飞书已连接'
        : connection.state === 'connecting'
          ? '飞书连接中'
          : undefined;

    const cleanModel =
      (modelInfo.model && modelInfo.model === effectiveModel ? modelInfo.modelName : undefined) ??
      (effectiveModel ? cleanModelDisplayName(effectiveModel) : undefined);
    const effortLabel = formatEffortLabel(
      modelInfo.reasoningEffort ?? extractModelEffort(effectiveModel),
    );
    const contextLabel = formatContextLabel(
      modelInfo.contextOption ?? extractModelContext(effectiveModel),
    );
    const kiroGov =
      engineId === 'kiro'
        ? this.router?.ctx?.engineHub?.kiro?.workspaceGovernance?.(cwd || sessionId)
        : undefined;
    const kiroSummaryParts: string[] = [];
    if (kiroGov) {
      if (kiroGov.steering?.length > 0) kiroSummaryParts.push(`Steering ${kiroGov.steering.length} 项`);
      if (kiroGov.hooks?.length > 0) kiroSummaryParts.push(`Hooks ${kiroGov.hooks.length} 个`);
      if (kiroGov.specs?.length > 0) {
        const sp = kiroGov.specs[0];
        kiroSummaryParts.push(
          sp.totalTasks > 0
            ? `Spec「${plain(sp.name, 16)}」(${sp.completedTasks}/${sp.totalTasks})`
            : `Spec「${plain(sp.name, 16)}」(${sp.stage})`,
        );
      }
    }
    const combinedModeLine =
      [
        modeLine,
        effortLabel ? `思考强度：${effortLabel}` : undefined,
        contextLabel ? `窗口档位：${contextLabel}` : undefined,
        kiroSummaryParts.length > 0 ? kiroSummaryParts.join(' · ') : undefined,
      ]
        .filter(Boolean)
        .join(' · ') || undefined;

    return statusCard({
      scope,
      sessionId,
      engine: engineLabel,
      running: session?.running === true,
      model: cleanModel ?? '未选择',
      vendorIconKey,
      usedTokens: usage.usedTokens,
      // The card already knows how to say 「约」 for a heuristic figure; it was never told which one
      // it had, so a measured occupancy and an estimate rendered identically.
      usedEstimated: usage.usedEstimated,
      contextWindow: usage.contextWindow ?? modelInfo.contextWindow,
      usageRatio: usage.usageRatio,
      statsLine: stats || undefined,
      workspace: workspace ? workspace.title : cwd ? shortenPath(cwd, 44) : entry?.workspaceId,
      // The mode is part of "what will run the next reply" — the other half of the model line — so a
      // reader should not have to open `/mode` to find out which composition is in force.
      modeLine: combinedModeLine,
      isGroup,
      groupSuffix,
      subtitle: [
        workspace ? `工作区 ${plain(workspace.title, 32)}` : cwd ? `目录 ${shortenPath(cwd, 32)}` : undefined,
        engineMeta ? plain(engineLabel, 28) : undefined,
        connectionLabel,
      ]
        .filter(Boolean)
        .join(' · '),
      note,
      noteTone,
    });
  },

  /**
   * The mode line for `/status`: what the bound conversation runs, and what the next one will.
   *
   * `undefined` when the Host serves no presets, so the card simply has one row fewer.
   */
  async describePreset(this: any, sessionId, conversationKey) {
    const engine = sessionId ? engineOfSession(sessionId) : this.activeEngineFor(conversationKey);
    const catalog = await this.harness.presetCatalog(engine, sessionId);
    if (catalog.presets.length === 0) return undefined;
    const nameOf = (id) => catalog.presets.find((preset) => preset.id === id)?.name ?? id;
    const active = sessionId
      ? (this.harness.sessionPreset(sessionId) ?? (await this.harness.storedPreset(sessionId)))
      : undefined;
    const rawPending = this.state.presetFor?.(chatIdOf(conversationKey)) ?? undefined;
    const pending =
      sessionId && engine !== 'dsh'
        ? undefined
        : rawPending && catalog.presets.some((p) => p.id === rawPending)
          ? rawPending
          : undefined;
    const parts: any[] = [`模式 ${plain(nameOf(active ?? catalog.defaultId ?? '未知'), 24)}`];
    // DSH Plan is a switch on top of the preset, so the preset alone reads 「标准」 while planning.
    if (engine === 'dsh' && sessionId && this.router?.ctx?.engineHub?.dsh?.getPlanMode?.(sessionId) === true) {
      parts.push('Plan 规划中');
    }
    if (pending && pending !== active) parts.push(`下次 ${plain(nameOf(pending), 24)}`);
    return parts.join(' · ');
  },

  /**
   * The merged workspace + session card. `/workspace` lands here too.
   *
   * A session group cannot switch, so `/resume` there stays a jump list of the sibling groups.
   * Everywhere else each workspace is a collapsible panel. The current one starts open, on the page
   * that contains the bound session. Switching a session is what enters a workspace.
   */
  async viewSessions(this: any, conversationKey, { note, noteTone, wid, so, sp, message, jump, refreshHistory }: any = {}) {
    if (this.router.isSessionGroup(conversationKey)) {
      // A session group is a room that can change what it works on: `/workspace` switches. The old
      // "look and jump" list is still one button away (`jump`), and a card refresh lands there too.
      if (jump || note) return this.viewSiblingGroups(conversationKey, { note, noteTone, message });
      return this.doSwitchWorkspace(conversationKey, { message, refreshHistory });
    }
    const sessionId = this.boundSession(conversationKey);
    const activeEngine = this.activeEngineFor(conversationKey);
    const scope = this.scopeFor(conversationKey, sessionId, { message });
    const isArchived = this.archivedFilter();
    const rawSessions = await this.harness.listSessions(isArchived, { engine: activeEngine, refreshHistory });
    const sessions = rawSessions.filter(
      (item) =>
        !item.blank ||
        item.running ||
        item.sessionId === sessionId ||
        Boolean(this.state.chatForSession?.(item.sessionId)),
    );
    const current = sessions.find((item) => item.sessionId === sessionId);
    const listed = await this.harness.listWorkspaces({ sessions });

    let activePath = current?.cwd;
    if (!activePath && sessionId && this.router?.sessionCwd) {
      const cwdRes = await this.router.sessionCwd(sessionId).catch(() => undefined);
      activePath =
        typeof cwdRes === 'string' ? cwdRes : cwdRes && 'cwd' in cwdRes ? cwdRes.cwd : undefined;
    }
    if (!activePath) {
      const entryWsId =
        this.state.entryFor?.(conversationKey)?.workspaceId ??
        this.state.workspaceFor?.(conversationKey) ??
        this.state.workspaceFor?.(chatIdOf(conversationKey)) ??
        this.state.groupFor?.(chatIdOf(conversationKey))?.workspaceId;
      if (entryWsId) {
        activePath = listed.find((ws) => ws.id === entryWsId || sameFsPath(ws.path, entryWsId))?.path;
      }
    }

    const counts = new Map<any, any>();
    for (const item of sessions) {
      if (!item.cwd) continue;
      const key = normalizeFsPath(item.cwd) || item.cwd;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const workspaces = listed.map((workspace) => {
      const key = normalizeFsPath(workspace.path) || workspace.path;
      return {
        ...workspace,
        sessionCount: counts.get(key) ?? 0,
        current: sameFsPath(workspace.path, activePath),
      };
    });
    if (activePath && !workspaces.some((workspace) => sameFsPath(workspace.path, activePath))) {
      const key = normalizeFsPath(activePath) || activePath;
      workspaces.unshift({
        id: activePath,
        title: shortenPath(activePath, 40),
        path: activePath,
        sessionCount: counts.get(key) ?? 0,
        lastUsedAt: current?.updatedAt,
        current: true,
      });
    }
    workspaces.sort((left, right) => {
      if (left.current !== right.current) return left.current ? -1 : 1;
      return (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0);
    });

    const defaultLimit = scope?.clientType === 'mobile' ? MOBILE_SESSION_PAGE_SIZE : SESSION_PAGE_SIZE;
    const sessionPageSize = Math.min(
      Math.max(1, Number(this.config.sessionListLimit) || defaultLimit),
      SESSION_PAGE_SIZE,
    );
    const wanted =
      wid && workspaces.some((workspace) => workspace.id === wid || sameFsPath(workspace.path, wid))
        ? workspaces.find((workspace) => workspace.id === wid || sameFsPath(workspace.path, wid))?.id
        : undefined;
    const focusId = focusedWorkspace(workspaces, wanted);
    const focusWorkspace = workspaces.find((workspace) => workspace.id === focusId);

    if (focusWorkspace) {
      const inWorkspace = sessions
        .filter((item) => sameFsPath(item.cwd, focusWorkspace.path))
        .sort(byRecent);
      let offset = 0;
      const totalPages = Math.max(1, Math.ceil(inWorkspace.length / sessionPageSize));
      const asked =
        so != null && so !== ''
          ? Number(so)
          : sp != null && sp !== ''
            ? (clampPage(sp, totalPages) - 1) * sessionPageSize
            : NaN;
      if (Number.isFinite(asked)) {
        offset = asked;
      } else if (focusWorkspace.current && sessionId) {
        const index = inWorkspace.findIndex((item) => item.sessionId === sessionId);
        if (index >= 0) offset = Math.floor(index / sessionPageSize) * sessionPageSize;
      }
      offset = Math.max(0, Math.floor(offset));
      if (offset >= inWorkspace.length) {
        offset = Math.max(0, Math.floor((inWorkspace.length - 1) / sessionPageSize) * sessionPageSize);
      }
      const rows = inWorkspace.length
        ? await this.harness.sessionRows({
            cwd: focusWorkspace.path,
            limit: sessionPageSize,
            offset,
            isArchived,
            engine: activeEngine,
            sessions,
          })
        : [];
      const readerId = this.state.ownerOf?.(chatIdOf(conversationKey));
      await Promise.all(
        rows.map(async (row) => {
          const chatId = this.state.chatForSession?.(row.sessionId);
          if (chatId) row.groupLink = await this.groups?.appLinkIfMember?.(chatId, readerId);
        }),
      );
      await this.badgeSessionRows(rows);
      focusWorkspace.sessions = rows;
      focusWorkspace.sessionTotal = inWorkspace.length;
      focusWorkspace.sessionOffset = offset;
    }

    const hasDualEngines = Boolean(this.router?.ctx?.engineHub);

    return renderPlaceCard({
      workspaces,
      expandedId: focusId,
      activeId: sessionId,
      activeEngine: hasDualEngines ? activeEngine : undefined,
      scope,
      note,
      noteTone,
      sessionPageSize,
    });
  },

  /** Vendor icons for the session rows, the same badges the reply tail uses. */

  async badgeSessionRows(this: any, rows) {
    if (!this.icons || !rows.length) return;
    try {
      const vendors = rows.map((row) => (row.model ? vendorOf(row.model, row.provider) : undefined));
      const keys = await this.icons.keysFor(vendors.filter(Boolean));
      for (const row of rows) {
        if (!row.model) continue;
        row.vendorIconKey = keys[vendorOf(row.model, row.provider)];
      }
    } catch (error) {
      this.log.debug('could not resolve session model badges', { error: String(error?.message ?? error) });
    }
  },






  /** Old `workspace` card actions land here; a session group gets its jump list. */
  async viewWorkspaces(this: any, conversationKey, options: any = {}) {
    return this.viewSessions(conversationKey, options);
  },

  /**
   * Render the interactive in-card Local Directory Browser + New Folder + Preview card.
   */
  async viewDirectoryBrowser(this: any, 
    conversationKey,
    /** @type {{targetPath?: string, actionName?: string, extraValue?: object, waitingNativeDialog?: boolean, note?: string, noteTone?: 'success'|'warning'|'error', message?: any}} */ {
      targetPath,
      actionName,
      extraValue = {},
      waitingNativeDialog = false,
      note,
      noteTone,
      message,
    }: any = {},
  ) {
    const sessionId = this.boundSession(conversationKey);
    const activeEngine = this.activeEngineFor(conversationKey);
    const scope = this.scopeFor(conversationKey, sessionId, { message });
    const sessions = await this.harness.listSessions(this.archivedFilter(), { engine: activeEngine }).catch(() => []);
    const workspaces = await this.harness.listWorkspaces({ sessions }).catch(() => []);
    const registeredPaths = workspaces.map((w) => w.path).filter(Boolean);
    const currentSession = sessions.find((s) => s.sessionId === sessionId);
    const initialPath =
      targetPath ||
      currentSession?.cwd ||
      workspaces[0]?.path ||
      this.config?.defaultWorkspace ||
      undefined;

    const inspection = inspectDirectory(initialPath, { registeredPaths });
    const discoveredProjects = discoverLocalProjects({ registeredPaths });

    return dirBrowserCard({
      inspection,
      discoveredProjects,
      scope,
      ...(actionName ? { actionName } : {}),
      extraValue,
      waitingNativeDialog,
      note,
      noteTone,
    });
  },

  /**
   * Trigger a native OS folder selection dialog on the gateway host desktop (`macOS` / `Windows` / `Linux`).
   * Returns a "waiting" preview card within <10ms so Feishu's 3s callback budget succeeds, then replaces
   * the card in-place as soon as the user selects or creates a folder in the OS dialog.
   */
  async triggerNativeDirectoryDialog(this: any, 
    conversationKey,
    /** @type {{defaultPath?: string, actionName?: string, extraValue?: object, replaceCard?: (card: object) => Promise<void>, message?: any}} */ {
      defaultPath,
      actionName,
      extraValue = {},
      replaceCard,
      message,
    }: any = {},
  ) {
    if (isNativeFolderDialogOpen()) {
      return this.viewDirectoryBrowser(conversationKey, {
        targetPath: defaultPath,
        actionName,
        extraValue,
        waitingNativeDialog: true,
        note: '电脑端已有一个文件夹选择窗口正在等待操作，请先在电脑屏幕完成或取消选择。',
        noteTone: 'warning',
        message,
      });
    }

    const dialogPromise = openNativeFolderDialog({ defaultPath });
    void dialogPromise
      .then(async (result: any) => {
        if (!replaceCard) return;
        if (result.status === 'selected' && result.path) {
          const card = await this.viewDirectoryBrowser(conversationKey, {
            targetPath: result.path,
            actionName,
            extraValue,
            note: `已在电脑弹窗选定目录「${shortenPath(result.path, 48)}」，确认下方预览后可一键进入或绑定。`,
            noteTone: 'success',
            message,
          });
          await replaceCard(card);
        } else if (result.status === 'cancelled') {
          const card = await this.viewDirectoryBrowser(conversationKey, {
            targetPath: defaultPath,
            actionName,
            extraValue,
            note: '已取消电脑弹窗选择，可继续在卡片内浏览或新建目录。',
            noteTone: 'warning',
            message,
          });
          await replaceCard(card);
        } else if (result.error) {
          const card = await this.viewDirectoryBrowser(conversationKey, {
            targetPath: defaultPath,
            actionName,
            extraValue,
            note: result.error,
            noteTone: 'warning',
            message,
          });
          await replaceCard(card);
        }
      })
      .catch((err) => {
        this.log?.warn?.('native directory dialog callback failed', { error: String(err?.message ?? err) });
      });

    return this.viewDirectoryBrowser(conversationKey, {
      targetPath: defaultPath,
      actionName,
      extraValue,
      waitingNativeDialog: true,
      message,
    });
  },

  // ── actions ──────────────────────────────────────────────────────────────────────

  /**
   * Start a fresh conversation.
   *
   * The old session is archived rather than abandoned: it stays in `/resume`, which is what makes
   * this safe to press. Archived with `stopActivity`, so a running turn cannot keep writing into a
   * conversation the user has walked away from.
   */
  async doNew(this: any, conversationKey, /** @type {{note?: any, message?: any, title?: any, engine?: any}} */ { note, message, title, engine }: any = {}) {
    let rawTitle = String(title ?? '').trim();
    let explicitEngine = engine;
    const flagMatch = NEW_ENGINE_FLAG.exec(rawTitle);
    if (flagMatch) {
      explicitEngine = NEW_FLAG_ENGINES[flagMatch[1].toLowerCase()];
      rawTitle = String(flagMatch[2] ?? '').trim();
    }
    const chatId = chatIdOf(conversationKey);
    if (explicitEngine) {
      await this.state.setEngine?.(chatId, explicitEngine);
    }
    const targetEngine = explicitEngine ?? this.activeEngineFor(conversationKey);
    const name = rawTitle;
    const isGroup = this.router.isSessionGroup(conversationKey);
    // A name in a direct chat still opens a new session group. Inside a group, `/new` keeps this
    // chat and only swaps the session it is bound to.
    if (name && !isGroup) {
      return this.doNewGroup(conversationKey, { message, title: name, engine: targetEngine });
    }
    const groupRecord = isGroup ? this.state.groupFor?.(chatId) : undefined;
    const previous = this.boundSession(conversationKey) ?? groupRecord?.sessionId;
    const entry = this.state.entryFor?.(conversationKey);

    // Resolve the workspace *before* anything is archived: `listSessions()` reads the live and
    // persisted corpus, and an archive that lands first can take the previous session out of it,
    // which would silently move the new conversation to the Harness default directory.
    //
    // **The session being retired outranks the stored id.** The entry's `workspaceId` is display
    // metadata that one careless rebind can leave stale (see `SESSION_SWITCH`), and it is what
    // `createRequestFor` consults first — so a stale id silently dragged the new conversation back to
    // the workspace the reader had just left. The previous session's own directory is a fact about
    // where the work happened, so it decides; the entry is only the fallback when no session is bound.
    let workspaceId = groupRecord?.workspaceId ?? entry?.workspaceId;
    let cwd = entry?.cwd;
    const sessions = await this.harness.listSessions(this.archivedFilter()).catch(() => []);
    if (previous) {
      const current = sessions.find((item) => item.sessionId === previous);
      cwd = current?.cwd ?? cwd;
      if (!cwd && this.router?.sessionCwd) {
        const cwdRes = await this.router.sessionCwd(previous).catch(() => undefined);
        cwd = typeof cwdRes === 'string' ? cwdRes : cwdRes && 'cwd' in cwdRes ? cwdRes.cwd : undefined;
      }
      if (cwd) {
        const workspaces = await this.harness.listWorkspaces({ sessions }).catch(() => []);
        const found = workspaces.find((workspace) => sameFsPath(workspace.path, cwd));
        // A registered directory names a workspace; an unregistered one names itself, and `cwd` is
        // then the request's only field — passing both would make the Host reject the create.
        workspaceId = found?.id;
      }
    }
    if (!cwd && workspaceId) {
      const workspaces = await this.harness.listWorkspaces({ sessions }).catch(() => []);
      cwd = workspaces.find((workspace) => workspace.id === workspaceId)?.path;
    }

    if (previous) {
      // Close the card before the new session is bound. The archive is what ends the retired turn,
      // and a card that superseded another one tolerates one turn end — so the retirement was read
      // as "the turn I was queued behind has ended" and the card kept ticking.
      this.replies?.retire?.(conversationKey);
      this.router?.retire?.(previous);
    }

    const created = await this.router.createSession(conversationKey, {
      workspaceId,
      cwd,
      ...(targetEngine ? { engine: targetEngine } : {}),
    });
    if (engineUsesBrowserLogin(targetEngine)) {
      void this.router?.ctx?.engineHub?.ensureInteractiveLogin?.(targetEngine)?.catch?.(() => {});
    }
    if (isGroup) {
      await this.state.markGroup?.(chatId, {
        sessionId: created.sessionId,
        ...(workspaceId ? { workspaceId } : {}),
        archivedAt: null,
      });
    }

    if (previous && (await this.router.sessionExists(previous))) {
      await this.harness.archiveSession(previous).catch((error) => {
        this.log.warn('archiving the previous session failed', {
          sessionId: previous,
          error: String(error?.message ?? error),
        });
      });
      await this.state.markArchived?.(previous);
      // The group already points at the new session, so this only releases the other chats that
      // were still on the old one. It does not rename this group to 「已归档」.
      const released = (await this.state.unbindSession?.(previous)) ?? [];
      const others = released.filter((key) => chatIdOf(key) !== chatId);
      if (others.length > 0) {
        this.log.info('released conversations bound to the retired session', {
          sessionId: previous,
          released: others,
        });
      }
      for (const key of others) this.replies?.retire?.(key);
      if (!isGroup) {
        await this.markGroupsArchived(previous, [conversationKey, ...released], entry?.title);
      } else if (others.length > 0) {
        await this.markGroupsArchived(previous, others, entry?.title);
      }
    }
    this.noteModelChanged?.(created.sessionId, chatId);
    this.harness.invalidateTitles();
    const newScope = this.scopeFor(conversationKey, created.sessionId, { message });
    const lines = [];
    if (previous) {
      lines.push(isGroup ? '之前的会话已从本群解绑并归档。' : '之前的会话已归档，可在 /workspace 里切回。');
    }
    if (isGroup) {
      lines.push('群名保持不变；会话标题会在第一条实际需求后独立生成。');
    } else {
      lines.push('直接发消息即可开始。');
    }
    lines.push(`会话 ${plain(created.sessionId, 40)}`);
    return successCard(note ?? (isGroup ? '已换上新会话' : '已开启新对话'), lines.join('\n'), newScope);
  },

  /**
   * The sibling session groups of this workspace, with their jump links.
   *
   * Scoped to the current workspace because that is what the direct chat's `/resume` does too — a
   * drawer that mixes projects makes "which conversation was I in" harder, not easier. Sessions of this
   * workspace that have no group yet are listed as plain rows. The list stays read-only, so browsing it
   * cannot create a group as a side effect.
   */
  async viewSiblingGroups(this: any, conversationKey, /** @type {{note?: any, noteTone?: any, message?: any}} */ { note, noteTone, message }: any = {}) {
    const currentChatId = chatIdOf(conversationKey);
    const sessionId = this.boundSession(conversationKey) ?? this.state.groupFor?.(currentChatId)?.sessionId;
    const isArchived = this.archivedFilter();
    const rawSessions = await this.harness.listSessions(isArchived);
    const sessions = rawSessions.filter(
      (item) =>
        !item.blank ||
        item.running ||
        item.sessionId === sessionId ||
        Boolean(this.state.chatForSession?.(item.sessionId)),
    );
    const workspaces = await this.harness.listWorkspaces({ sessions }).catch(() => []);
    const wsById = new Map<any, any>(workspaces.map((ws) => [ws.id, ws]));
    const wsByPath = new Map<any, any>(workspaces.map((ws) => [normalizeFsPath(ws.path), ws]));

    const currentGroup = this.state.groupFor?.(currentChatId);
    const currentEntry = this.state.entryFor?.(conversationKey);
    const currentSession = sessions.find((item) => item.sessionId === sessionId);
    const currentWsId =
      currentGroup?.workspaceId ??
      currentEntry?.workspaceId ??
      (currentSession?.cwd ? (wsByPath.get(normalizeFsPath(currentSession.cwd)) as any)?.id : undefined);
    const currentCwd = currentSession?.cwd ?? (currentWsId ? (wsById.get(currentWsId) as any)?.path : undefined);

    // 1. Sessions in the current workspace (across all engines).
    const sameWsRows = await this.harness.sessionRows({
      cwd: currentCwd,
      limit: 10,
      isArchived,
      sessions,
    });

    const rowBySession = new Map<any, any>();
    for (const item of sameWsRows) {
      rowBySession.set(item.sessionId, item);
    }

    // 2. Also include active session groups in this same workspace tracked in state.allGroups()
    //    whose session is not in harness.listSessions() (e.g. Desktop DSH session groups).
    const allGroups = this.state.allGroups?.() ?? {};
    for (const [groupChatId, record] of Object.entries((allGroups) as Record<string, any>)) {
      if (!record?.boundAt || record?.detachedAt || record?.archivedAt) continue;
      const groupSid = this.state.sessionFor?.(groupChatId) ?? record.sessionId;
      if (!groupSid || isArchived(groupSid)) continue;
      if (rowBySession.has(groupSid)) continue;
      const ws: any = record.workspaceId ? wsById.get(record.workspaceId) : undefined;
      const matchesCurrentWs =
        groupChatId === currentChatId ||
        (!currentWsId && !currentCwd) ||
        (currentWsId && record.workspaceId === currentWsId) ||
        (currentCwd && sameFsPath(ws?.path, currentCwd));
      if (!matchesCurrentWs) continue;
      const rawTitle = record.groupName || groupSid;
      const cleanTitle = String(rawTitle).replace(/^\[[^\]]+\]\s*/, '').trim() || rawTitle;
      rowBySession.set(groupSid, {
        sessionId: groupSid,
        title: cleanTitle,
        cwd: ws?.path ?? currentCwd,
        workspaceId: record.workspaceId ?? currentWsId,
        updatedAt: record.boundAt,
        metaLine: record.boundAt ? formatWhen(record.boundAt) : undefined,
      });
    }

    // Same rule as the direct chat's drawer: a sibling group's jump link is only drawn for a reader who
    // is still in it.
    const readerId =
      message?.senderId ??
      message?.operator?.openId ??
      this.state.ownerOf?.(currentChatId);

    const allBindings = this.state.all?.() ?? {};
    const findDirectChatFor = (sid) => {
      for (const [cid, entry] of Object.entries((allBindings) as Record<string, any>)) {
        const plainCid = chatIdOf(cid);
        if (!plainCid || plainCid === currentChatId || this.state.groupFor?.(plainCid)) continue;
        if (entry?.sessionId === sid) return plainCid;
      }
      for (const [cid] of Object.entries((allBindings) as Record<string, any>)) {
        const plainCid = chatIdOf(cid);
        if (!plainCid || plainCid === currentChatId || this.state.groupFor?.(plainCid)) continue;
        if (!readerId || !this.state.ownerOf?.(plainCid) || this.state.ownerOf?.(plainCid) === readerId) {
          return plainCid;
        }
      }
      return undefined;
    };

    const resolveGroupLink = async (targetChatId) => {
      if (!targetChatId) return undefined;
      if (this.groups?.appLinkIfMember) {
        return this.groups.appLinkIfMember(targetChatId, readerId);
      }
      return this.groups?.appLink?.(targetChatId) ?? appLinkFor(targetChatId, this.config?.domain);
    };

    const resolveDirectLink = (targetChatId) => {
      if (!targetChatId) return undefined;
      return this.groups?.appLink?.(targetChatId) ?? appLinkFor(targetChatId, this.config?.domain);
    };

    const directChatId = findDirectChatFor(sessionId);
    const directAppLink = resolveDirectLink(directChatId);

    const listed: any[] = [...rowBySession.values()];
    const rows = await Promise.all(
      listed.map(async (item) => {
        const groupChatId =
          this.state.chatForSession?.(item.sessionId) ??
          (item.sessionId === sessionId ? currentChatId : undefined);
        const p2pChatId = !groupChatId ? findDirectChatFor(item.sessionId) : undefined;
        const appLink = groupChatId
          ? await resolveGroupLink(groupChatId)
          : resolveDirectLink(p2pChatId);
        const linkLabel = groupChatId ? '打开群聊' : '打开私聊';
        return {
          ...item,
          name: item.title ?? item.sessionId,
          appLink,
          linkLabel,
          hasGroup: Boolean(groupChatId),
          current: item.sessionId === sessionId || groupChatId === currentChatId,
          subtitle: [
            item.model ? plain(String(item.model).split('/').pop(), 28) : undefined,
            item.metaLine,
            groupChatId ? undefined : '私聊',
          ]
            .filter(Boolean)
            .join(' · '),
        };
      }),
    );
    rows.sort((left, right) => {
      if (Boolean(right.current) !== Boolean(left.current)) {
        return Number(Boolean(right.current)) - Number(Boolean(left.current));
      }
      if (Boolean(right.hasGroup) !== Boolean(left.hasGroup)) {
        return Number(Boolean(right.hasGroup)) - Number(Boolean(left.hasGroup));
      }
      return (right.updatedAt ?? 0) - (left.updatedAt ?? 0);
    });
    const cappedRows = rows.slice(0, 10);
    await this.badgeSessionRows(cappedRows);
    const scope = this.scopeFor(conversationKey, sessionId, { isGroup: true });
    return groupJumpListCard({
      rows: cappedRows,
      note: note ?? '这里查看和跳转。要让本群换工作区或换会话，发 /workspace。',
      noteTone,
      directAppLink,
      scope,
      subtitle: currentCwd ? `当前工作区 ${shortenPath(currentCwd, 36)}` : '当前工作区的会话',
    });
  },

  /**
   * Render the manual history summary card for `/history [N]` or the 「历史」 chip on a session row.
   */
  async viewHistory(
    this: any,
    conversationKey: string,
    args: string[] = [],
    { message, sessionId: explicitSessionId }: { message?: any; sessionId?: string } = {},
  ) {
    const targetSessionId = explicitSessionId || this.boundSession(conversationKey);
    const scope = this.scopeFor(conversationKey, targetSessionId, { message });
    if (!targetSessionId) {
      return infoCard('还没有绑定的会话', '当前聊天尚未绑定会话，发一条消息或用 /workspace 选择会话后再查看历史。', scope);
    }
    const rawLimit = Number.parseInt(String(args?.[0] ?? ''), 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(20, rawLimit) : 5;
    const driver = this.router?.ctx?.engineHub?.driverForSession?.(targetSessionId);
    if (typeof driver?.getSessionHistory !== 'function') {
      return infoCard(
        '当前引擎暂不支持历史摘要',
        '目前仅 Codex 会话支持从本机历史库按需读取最近对话摘要。',
        scope,
      );
    }
    const history = await Promise.resolve(driver.getSessionHistory(targetSessionId, { limit })).catch(() => ({
      totalTurns: 0,
      turns: [],
    }));
    const sessions = await this.harness?.listSessions?.(this.archivedFilter()).catch(() => []) ?? [];
    const matched = sessions.find((item: any) => item.sessionId === targetSessionId);
    const title = matched?.title || this.state.entryFor?.(conversationKey)?.title || targetSessionId;
    const cwd = matched?.cwd || this.state.entryFor?.(conversationKey)?.cwd;
    return sessionHistoryCard({
      title,
      sessionId: targetSessionId,
      cwd,
      turns: Array.isArray(history?.turns) ? history.turns : [],
      totalTurns: Number(history?.totalTurns ?? 0),
      limit,
      scope,
    });
  },
};
