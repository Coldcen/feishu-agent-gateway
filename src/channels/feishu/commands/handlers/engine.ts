/**
 * The `/engine` command family: switch or hot-swap among DeepSeek Harness, Cursor, Claude Code, Kiro, and Codex.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins rather
 * than free functions taking a registry.
 *
 * @module src/channels/feishu/commands/handlers/engine
 */

import { chatIdOf } from '../../bridge/session/router.js';
import { ENGINE_DEFAULT, ENGINE_SELECT, ENGINE_VIEW } from '../../cards/design/actions.js';
import { engineCard, plain } from '../../cards/index.js';
import {
  ENGINE_ALIASES,
  ENGINE_CATALOG,
  ENGINE_IDS,
  engineIdChoices,
  engineOfSession,
  engineRequiresOnline,
  engineUsesBrowserLogin,
  engineVendorKeys,
} from '../../../../engines/catalog.js';
import { sameFsPath } from '../../../../gateway/directory-browser.js';

function resolveEngineTarget(raw) {
  const wanted = String(raw ?? '').trim().toLowerCase();
  if (!wanted) return undefined;
  return (
    ENGINE_ALIASES[wanted] ??
    ENGINE_CATALOG.find(
      (item) => item.id.toLowerCase() === wanted || item.name.toLowerCase().includes(wanted),
    )?.id
  );
}

export const engineHandlers = {
  /**
   * Resolve the conversation's active workspace (`{ id, title, path }`) across both engines.
   *
   * **Workspace belongs to the conversation, not to the engine.** Switching engines must stay
   * inside the conversation's current workspace while isolating sessions per engine.
   *
   * @param {string} conversationKey
   * @param {{ currentSession?: string, preferredWorkspaceId?: string }} [options]
   * @returns {Promise<{ workspaceId?: string, cwd?: string, title?: string, workspaces: object[] }>}
   */
  async resolveConversationWorkspace(this: any, conversationKey, { currentSession, preferredWorkspaceId }: any = {}) {
    const chatId = chatIdOf(conversationKey);
    const sid = currentSession !== undefined ? currentSession : this.boundSession(conversationKey);
    const chatEntry = this.state.entryFor?.(conversationKey);
    const groupRecord = this.state.groupFor?.(chatId);
    const storedWsId =
      preferredWorkspaceId ??
      groupRecord?.workspaceId ??
      chatEntry?.workspaceId ??
      this.state.workspaceFor?.(conversationKey) ??
      this.state.workspaceFor?.(chatId);

    let sessionCwd;
    if (sid) {
      const cwdResult = await this.router.sessionCwd(sid).catch(() => undefined);
      sessionCwd =
        typeof cwdResult === 'string'
          ? cwdResult
          : cwdResult && 'cwd' in cwdResult
            ? cwdResult.cwd
            : undefined;
    }

    const workspaces = await this.harness.listWorkspaces({ sessions: [] }).catch(() => []);
    if (!sessionCwd && sid) {
      const allSessions = await this.harness.listSessions(this.archivedFilter()).catch(() => []);
      sessionCwd = allSessions.find((item) => item.sessionId === sid)?.cwd;
    }

    const byPreferred = preferredWorkspaceId
      ? workspaces.find(
          (ws) => ws.id === preferredWorkspaceId || sameFsPath(ws.path, preferredWorkspaceId),
        )
      : undefined;
    const byPath = sessionCwd
      ? workspaces.find((ws) => sameFsPath(ws.path, sessionCwd))
      : undefined;
    const byId = storedWsId
      ? workspaces.find((ws) => ws.id === storedWsId || sameFsPath(ws.path, storedWsId))
      : undefined;

    const matched = byPreferred ?? byPath ?? byId;
    const cwd =
      (byPreferred ? byPreferred.path : undefined) ??
      sessionCwd ??
      matched?.path ??
      this.router?.startup?.path ??
      this.config?.defaultWorkspace;
    const workspaceId =
      matched?.id ??
      (sessionCwd && !byPreferred ? undefined : storedWsId ?? this.router?.startup?.id);
    const title = matched?.title;

    return { workspaceId, cwd, title, workspaces };
  },

  /**
   * `/engine [dsh|cursor|claude|default <id>]`: render the engine picker card or switch directly.
   *
   * @param {string} conversationKey
   * @param {{ query?: string, note?: string, noteTone?: 'success'|'warning'|'error', message?: any }} [options]
   */
  async viewEngine(this: any, conversationKey, { query, note, noteTone, message }: any = {}) {
    // Same repair as `/model`: the engine card is where the reader compares engines for *this*
    // session, so the workspace it names must be the one the session runs in.
    await this.router?.refreshBinding?.(conversationKey, { reason: 'engine' }).catch(() => {});
    const rawQuery = String(query ?? '').trim();
    if (rawQuery) {
      const defaultMatch = rawQuery.match(/^(?:default|默认)\s+(.+)$/i);
      if (defaultMatch) {
        const target = resolveEngineTarget(defaultMatch[1]);
        if (!target) {
          return this.viewEngine(conversationKey, {
            note: `未识别的默认引擎「${plain(defaultMatch[1], 24)}」，可选：${engineIdChoices()}。`,
            noteTone: 'warning',
            message,
          });
        }
        return this.applyDefaultEngine(conversationKey, target, { message });
      }

      const target = resolveEngineTarget(rawQuery);
      if (!target) {
        return this.viewEngine(conversationKey, {
          note: `未识别的引擎「${plain(rawQuery, 24)}」，可选：${engineIdChoices()}。`,
          noteTone: 'warning',
          message,
        });
      }
      return this.applyEngine(conversationKey, target, { message });
    }

    const chatId = chatIdOf(conversationKey);
    const sessionId = this.boundSession(conversationKey);
    const scope = this.scopeFor(conversationKey, sessionId, { message });
    const active = sessionId
      ? engineOfSession(sessionId)
      : (this.state.engineFor?.(chatId) ?? this.config.defaultEngine ?? 'dsh');
    const isGroup = this.router.isSessionGroup(conversationKey);

    const { workspaceId: resolvedWsId, cwd: currentCwd } = await this.resolveConversationWorkspace(
      conversationKey,
      {
        currentSession: sessionId,
      },
    );

    let cachedSessions;
    const loadSessions = async () => {
      if (!cachedSessions) {
        cachedSessions = await this.harness.listSessions(this.archivedFilter()).catch(() => []);
      }
      return cachedSessions;
    };

    const engineSessions: Record<string, any> = {};
    for (const eng of ENGINE_IDS) {
      if (sessionId && engineOfSession(sessionId) === eng) {
        engineSessions[eng] = sessionId;
        continue;
      }
      const rem = this.state.engineSessionFor?.(chatId, eng, resolvedWsId, currentCwd);
      if (rem && this.state.isArchived?.(rem) !== true) {
        if (isGroup || !currentCwd || resolvedWsId) {
          engineSessions[eng] = rem;
          continue;
        }
        const remCwdRes = await this.router.sessionCwd(rem).catch(() => undefined);
        let remCwd =
          typeof remCwdRes === 'string'
            ? remCwdRes
            : remCwdRes && 'cwd' in remCwdRes
              ? remCwdRes.cwd
              : undefined;
        if (!remCwd) {
          const all = await loadSessions();
          remCwd = all.find((item) => item.sessionId === rem)?.cwd;
        }
        if (remCwd && sameFsPath(remCwd, currentCwd)) {
          engineSessions[eng] = rem;
          continue;
        }
      }
      if (!isGroup && currentCwd) {
        const all = await loadSessions();
        const fallbackInWs = all
          .filter((item) => engineOfSession(item.sessionId) === eng && sameFsPath(item.cwd, currentCwd))
          .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0];
        if (fallbackInWs?.sessionId) {
          engineSessions[eng] = fallbackInWs.sessionId;
        }
      }
    }

    const engineHub = this.router?.ctx?.engineHub;
    for (const id of ENGINE_IDS) engineHub?.refreshEngineStatus?.(id);
    const engineStatuses = engineHub?.engineStatuses?.() ?? {};
    const iconKeys = await Promise.resolve(
      this.icons?.keysFor?.(engineVendorKeys()),
    ).catch(() => ({}));

    const installs = Object.fromEntries(
      this.envEngineRows(engineStatuses).map((row) => [row.id, { installable: row.installable, manual: row.manual }]),
    );
    return engineCard({
      engines: ENGINE_CATALOG,
      active,
      defaultId: this.config.defaultEngine ?? 'dsh',
      isGroup,
      engineSessions,
      engineStatuses,
      iconKeys,
      installs,
      installing: this._envInstalling?.finished ? undefined : this._envInstalling?.id,
      canInstall: this.mayInstall(message),
      scope,
      note,
      noteTone,
    });
  },

  /**
   * Update the global default engine for new conversations.
   *
   * @param {string} conversationKey
   * @param {'dsh'|'cursor'|'claude'} engineId
   * @param {{ message?: any }} [options]
   */
  async applyDefaultEngine(this: any, conversationKey, engineId, { message }: any = {}) {
    const entryMeta = ENGINE_CATALOG.find((item) => item.id === engineId);
    if (!entryMeta) {
      return this.viewEngine(conversationKey, {
        note: '不支持该后端引擎。',
        noteTone: 'error',
        message,
      });
    }

    this.config.defaultEngine = engineId;
    const settings = this.router?.ctx?.get?.('settings');
    if (typeof settings?.mutate === 'function') {
      await settings
        .mutate('feishu-gateway', [{ op: 'set', path: ['defaultEngine'], value: engineId }])
        .catch(() =>
          settings
            .mutate('channel-feishu', [{ op: 'set', path: ['defaultEngine'], value: engineId }])
            .catch(() => {}),
        );
    }

    const readiness =
      engineId !== 'dsh' ? this.router?.ctx?.engineHub?.refreshEngineStatus?.(engineId) : undefined;
    if (engineUsesBrowserLogin(engineId)) {
      void this.router?.ctx?.engineHub?.ensureInteractiveLogin?.(engineId)?.catch?.(() => {});
    }
    // The picker should be complete the first time it is opened, not after the first message.
    this.router?.ctx?.engineHub?.refreshCatalog?.(engineId);
    const notReady = readiness?.online === false || readiness?.authenticated === false;
    return this.viewEngine(conversationKey, {
      note: notReady
        ? `已将全局默认引擎设为 ${entryMeta.name}，但它当前还不能用（${readiness.detail || '环境未就绪'}），请先按下方步骤处理。`
        : `已将全局默认引擎设为 ${entryMeta.name}（新对话默认使用该引擎）。`,
      noteTone: notReady ? 'warning' : 'success',
      message,
    });
  },

  /**
   * Core engine switch routine shared by `/engine` (`applyEngine`) and `/workspace` (`SESSION_ENGINE`).
   *
   * Enforces the invariant:
   * - **Workspaces are shared across engines and fixed to the conversation** (switching engines never jumps workspace).
   * - **Sessions are isolated per engine inside each workspace**:
   *   1. Remembers the current session under its engine (`state.engineSessions[chatId]`).
   *   2. Resolves the conversation's current workspace (`workspaceId` + `cwd`).
   *   3. Rebinds to the remembered session on `engineId` **only if** it lives in the same workspace (`cwd`)
   *      (or in a session group).
   *   4. Otherwise, looks for the most recent non-archived session on `engineId` inside the current workspace (`cwd`).
   *   5. If the current workspace has no session on `engineId` yet and a session was bound (or a workspace is active),
   *      creates a sibling session on `engineId` inside the current workspace (`cwd`) and binds it.
   *
   * @param {string} conversationKey
   * @param {EngineId} engineId
   * @param {{ preferredWorkspaceId?: string }} [options]
   * @returns {Promise<{ ok: boolean, note: string, noteTone: 'success'|'warning'|'error', sessionId?: string, workspaceId?: string }>}
   */
  async switchConversationEngine(this: any, conversationKey, engineId, { preferredWorkspaceId }: any = {}) {
    const entryMeta = ENGINE_CATALOG.find((item) => item.id === engineId);
    if (!entryMeta) {
      return {
        ok: false,
        note: '不支持该后端引擎。',
        noteTone: 'error',
      };
    }

    const readiness = engineRequiresOnline(engineId)
      ? this.router?.ctx?.engineHub?.refreshEngineStatus?.(engineId)
      : undefined;
    if (readiness?.online === false) {
      return {
        ok: false,
        note: `${entryMeta.name} 暂不可用（${readiness.detail || '环境未就绪'}），未切换。安装步骤见下方 ${entryMeta.name} 一栏。`,
        noteTone: 'warning',
      };
    }
    const cursorReadiness =
      engineId === 'cursor' ? this.router?.ctx?.engineHub?.refreshEngineStatus?.('cursor') : undefined;
    if (cursorReadiness?.online === false) {
      const configuredBin = String(this.config?.cursorBin ?? '').trim();
      // Allow test harnesses that stub `cursorBin: 'false'` without a real Cursor CLI to switch freely,
      // while blocking real deployments where `cursor-agent` is missing or broken.
      if (configuredBin !== 'false') {
        return {
          ok: false,
          note: `${entryMeta.name} 暂不可用（${cursorReadiness.detail || '未检测到 cursor-agent CLI'}），未切换。安装步骤见下方 ${entryMeta.name} 一栏。`,
          noteTone: 'warning',
        };
      }
    }
    const effectiveReadiness = readiness ?? cursorReadiness;
    const result = await this.switchEngineSession(conversationKey, engineId, entryMeta, { preferredWorkspaceId });
    if (result.ok && engineUsesBrowserLogin(engineId) && effectiveReadiness?.online !== false) {
      void this.router?.ctx?.engineHub?.ensureInteractiveLogin?.(engineId)?.catch?.(() => {});
    }
    if (result.ok) this.router?.ctx?.engineHub?.refreshCatalog?.(engineId);
    if (result.ok && effectiveReadiness?.authenticated === false && effectiveReadiness?.online !== false) {
      return {
        ...result,
        note:
          engineUsesBrowserLogin(engineId)
            ? `${result.note} 检测到 ${entryMeta.name} 尚未登录，正在运行网关的电脑上自动打开浏览器登录页（也可直接发消息获取登录链接）。`
            : `${result.note} 但未检测到 ${entryMeta.name} 登录或凭据配置，按下方步骤配置后再发消息。`,
        noteTone: 'warning',
      };
    }
    return result;
  },

  /**
   * @param {string} conversationKey
   * @param {'dsh'|'cursor'|'claude'} engineId
   * @param {{ name: string }} entryMeta
   * @param {{ preferredWorkspaceId?: string }} [options]
   * @returns {Promise<{ ok: boolean, note: string, noteTone: 'success'|'warning'|'error', sessionId?: string, workspaceId?: string }>}
   */
  async switchEngineSession(this: any, conversationKey, engineId, entryMeta, { preferredWorkspaceId }: any = {}) {
    const chatId = chatIdOf(conversationKey);
    await this.state.setEngine?.(chatId, engineId);
    void this.router?.ctx?.engineHub?.warmup?.(engineId);

    const currentSession = this.boundSession(conversationKey);
    const currentEngine = currentSession ? engineOfSession(currentSession) : undefined;
    const isGroup = this.router.isSessionGroup(conversationKey);
    const {
      workspaceId: resolvedWsId,
      cwd: currentCwd,
    } = await this.resolveConversationWorkspace(conversationKey, {
      currentSession,
      preferredWorkspaceId,
    });

    if (currentSession && currentEngine) {
      const currentWs = preferredWorkspaceId
        ? await this.resolveConversationWorkspace(conversationKey, { currentSession })
        : { workspaceId: resolvedWsId, cwd: currentCwd };
      await this.state.setEngineSession?.(
        chatId,
        currentEngine,
        currentSession,
        currentWs.workspaceId,
        currentWs.cwd,
      );
    }

    if (resolvedWsId) {
      await this.state.setWorkspace?.(conversationKey, resolvedWsId);
    }

    if (currentSession && currentEngine === engineId && (!preferredWorkspaceId || !resolvedWsId)) {
      return {
        ok: true,
        sessionId: currentSession,
        workspaceId: resolvedWsId,
        note: `当前已是 ${entryMeta.name}。`,
        noteTone: 'success',
      };
    }

    let engineSessionsList;
    const loadEngineSessions = async () => {
      if (!engineSessionsList) {
        engineSessionsList = await this.harness
          .listSessions(this.archivedFilter(), { engine: engineId })
          .catch(() => []);
      }
      return engineSessionsList;
    };

    if (currentSession && currentEngine === engineId && currentCwd) {
      const curCwdRes = await this.router.sessionCwd(currentSession).catch(() => undefined);
      let curCwd =
        typeof curCwdRes === 'string'
          ? curCwdRes
          : curCwdRes && 'cwd' in curCwdRes
            ? curCwdRes.cwd
            : undefined;
      if (!curCwd) {
        const list = await loadEngineSessions();
        curCwd = list.find((item) => item.sessionId === currentSession)?.cwd;
      }
      if (curCwd && sameFsPath(curCwd, currentCwd)) {
        return {
          ok: true,
          sessionId: currentSession,
          workspaceId: resolvedWsId,
          note: `当前已是 ${entryMeta.name}。`,
          noteTone: 'success',
        };
      }
    }

    const remembered = this.state.engineSessionFor?.(chatId, engineId, resolvedWsId, currentCwd);
    let targetSessionId;
    if (
      remembered &&
      engineOfSession(remembered) === engineId &&
      this.state.isArchived?.(remembered) !== true &&
      (await this.router.sessionExists(remembered))
    ) {
      if (isGroup || !currentCwd) {
        targetSessionId = remembered;
      } else {
        const remCwdResult = await this.router.sessionCwd(remembered).catch(() => undefined);
        let remCwd =
          typeof remCwdResult === 'string'
            ? remCwdResult
            : remCwdResult && 'cwd' in remCwdResult
              ? remCwdResult.cwd
              : undefined;
        if (!remCwd) {
          const list = await loadEngineSessions();
          remCwd = list.find((item) => item.sessionId === remembered)?.cwd;
        }
        if (remCwd && sameFsPath(remCwd, currentCwd)) {
          targetSessionId = remembered;
        }
      }
    }

    if (!targetSessionId && currentCwd && !isGroup) {
      const engineSessions = await loadEngineSessions();
      const existingInCwd = engineSessions
        .filter((item) => sameFsPath(item.cwd, currentCwd))
        .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0];
      if (existingInCwd?.sessionId && (await this.router.sessionExists(existingInCwd.sessionId))) {
        targetSessionId = existingInCwd.sessionId;
      }
    }

    if (targetSessionId) {
      if (currentSession && currentSession !== targetSessionId) {
        this.replies?.retire?.(conversationKey, { reason: 'timeout' });
      }
      const chatEntry = this.state.entryFor?.(conversationKey);
      const workspaceId =
        resolvedWsId ??
        (await this.workspaceIdForSession?.(targetSessionId, {
          fallback: chatEntry?.workspaceId,
        }));
      await this.router.bindExisting(conversationKey, targetSessionId, {
        workspaceId: workspaceId ?? chatEntry?.workspaceId,
        cwd: currentCwd,
        allowRebind: true,
      });
      if (isGroup) {
        await this.state.markGroup?.(chatId, { sessionId: targetSessionId });
      }
      this.noteModelChanged?.(targetSessionId, chatId);
      void this.syncPanel?.({ sessionId: targetSessionId }).catch(() => {});
      this.log.info('switched conversation to engine session in current workspace', {
        conversationKey,
        engineId,
        sessionId: targetSessionId,
        workspaceId,
      });
      return {
        ok: true,
        sessionId: targetSessionId,
        workspaceId,
        note: `已切换到 ${entryMeta.name} 会话（${plain(targetSessionId, 32)}）。`,
        noteTone: 'success',
      };
    }

    if (currentSession || resolvedWsId || currentCwd) {
      const chatEntry = this.state.entryFor?.(conversationKey);
      const groupRecord = this.state.groupFor?.(chatId);
      const workspaceId = resolvedWsId ?? groupRecord?.workspaceId ?? chatEntry?.workspaceId;

      if (!currentSession && !isGroup && !preferredWorkspaceId) {
        this.noteModelChanged?.(undefined, chatId);
        return {
          ok: true,
          workspaceId,
          note: `已切换为 ${entryMeta.name}：下一条消息将使用该引擎开启会话。`,
          noteTone: 'success',
        };
      }

      try {
        if (currentSession) {
          this.replies?.retire?.(conversationKey, { reason: 'timeout' });
        }
        const created = await this.router.createDetached({
          engine: engineId,
          workspaceId,
          cwd: currentCwd,
        });
        await this.router.bindExisting(conversationKey, created.sessionId, {
          workspaceId,
          cwd: currentCwd,
          allowRebind: true,
        });
        if (isGroup) {
          await this.state.markGroup?.(chatId, { sessionId: created.sessionId });
        }
        this.noteModelChanged?.(created.sessionId, chatId);
        void this.syncPanel?.({ sessionId: created.sessionId }).catch(() => {});
        this.harness.invalidateTitles?.();
        return {
          ok: true,
          sessionId: created.sessionId,
          workspaceId,
          note: `已切换到 ${entryMeta.name}（当前工作区新建会话 ${plain(created.sessionId, 32)}，原引擎会话已保留）。`,
          noteTone: 'success',
        };
      } catch (error) {
        return {
          ok: false,
          workspaceId,
          note: `已将引擎设为 ${entryMeta.name}，但创建会话失败：${String(error?.message ?? error)}`,
          noteTone: 'warning',
        };
      }
    }

    this.noteModelChanged?.(undefined, chatId);
    return {
      ok: true,
      note: `已切换为 ${entryMeta.name}：下一条消息将使用该引擎开启会话。`,
      noteTone: 'success',
    };
  },

  /**
   * Switch a chat or session group to the chosen engine (`'dsh' | 'cursor'`) and render `/engine`.
   *
   * @param {string} conversationKey
   * @param {'dsh'|'cursor'|'claude'} engineId
   * @param {{ message?: any }} [options]
   */
  async applyEngine(this: any, conversationKey, engineId, { message }: any = {}) {
    const res = await this.switchConversationEngine(conversationKey, engineId);
    return this.viewEngine(conversationKey, {
      note: res.note,
      noteTone: res.noteTone,
      message,
    });
  },

  async onEngineAction(this: any, action, conversationKey, message) {
    switch (action.op) {
      case ENGINE_VIEW:
        return this.viewEngine(conversationKey, { message });
      case ENGINE_SELECT:
        return this.applyEngine(conversationKey, action.e ?? '', { message });
      case ENGINE_DEFAULT:
        return this.applyDefaultEngine(conversationKey, action.e ?? '', { message });
      default:
        return null;
    }
  },
};
