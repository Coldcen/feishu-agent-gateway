/**
 * The `/workspace` and the directory a session runs in family of slash commands.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins rather than
 * free functions taking a registry.
 *
 * @module src/channels/feishu/commands/handlers/workspace
 */

import { chatIdOf } from '../../bridge/session/router.js';
import { errorCard } from '../../cards/index.js';
import { shortenPath } from '../../cards/design/format.js';
import { isAbsolute } from 'node:path';
import { checkSystemRootSafety, expandHomePath, sameFsPath } from '../../../../gateway/directory-browser.js';

export const workspaceHandlers = {
  /** Register a directory and move the conversation into it. */
  async doChangeDirectory(this: any, conversationKey, rawPath, /** @type {{message?: any}} */ { message }: any = {}) {
    if (!rawPath) {
      return this.viewWorkspaces(conversationKey, { message });
    }
    const targetPath = rawPath.startsWith('~') ? expandHomePath(rawPath) : rawPath;
    const safety = checkSystemRootSafety(targetPath);
    if (safety.blocked) {
      return errorCard('无法进入该目录', safety.reason ?? '禁止直接绑定系统根目录。');
    }
    let workspace;
    try {
      workspace = await this.harness.openWorkspace(targetPath);
    } catch (error) {
      return errorCard('无法进入该目录', `${String(error?.message ?? error)}\n请确认路径存在且是绝对路径。`);
    }
    const card = await this.switchWorkspace(conversationKey, workspace.id, { message });
    return card;
  },
  /**
   * Move the conversation to a workspace.
   *
   * A session's working directory cannot change, so this binds the chat to the workspace's most
   * recent session, or creates one when the workspace has none. The session being left is neither
   * archived nor deleted — it is simply no longer the one this chat talks to.
   *
   * @param {string} conversationKey
   * @param {string} workspaceId
   * @param {object} [options]
   * @param {object} [options.message]
   * @param {string} [options.note] A caller-supplied headline, for a command with something more
   *   specific to say than 「已进入」 — `/set` has just created the directory and names it.
   */
  async switchWorkspace(this: any, conversationKey, workspaceId, { message, note }: any = {}) {
    if (this.router.isSessionGroup?.(conversationKey)) {
      return errorCard('这里不能切换工作区', '请在与机器人的私聊里 /workspace 切换。当前群仍绑定原来的会话。');
    }
    const activeEngine = this.activeEngineFor?.(conversationKey);
    // One session listing serves both the workspace table and the "most recent session here" pick,
    // scoped to the conversation's active engine so switching workspace never hijacks the engine.
    const sessions = await this.harness.listSessions(this.archivedFilter(), { engine: activeEngine });
    const workspaces = await this.harness.listWorkspaces({ sessions });
    let workspace = workspaces.find(
      (item) => item.id === workspaceId || sameFsPath(item.path, workspaceId),
    );
    if (!workspace) {
      // **A directory that was never registered is still a place the reader asked for.** `viewSessions`
      // synthesises an entry for any session whose `cwd` is not in the registry and uses the path as
      // its id, so a click on that panel arrives here naming a path. Refusing it — "这个工作区已经
      // 不存在了" — made the one workspace the card had just shown the reader the one they could not
      // enter. The registry has no record to name it, which is exactly what a directory-only entry
      // is for: no id, so the create request carries `cwd` alone. `isAbsolute` rather than a leading
      // slash, so a deployment on Windows recognises `C:\…` too.
      const looksLikePath = typeof workspaceId === 'string' && isAbsolute(workspaceId);
      workspace = looksLikePath
        ? { id: undefined, title: shortenPath(workspaceId, 40), path: workspaceId }
        : undefined;
    }
    if (!workspace) {
      return this.viewWorkspaces(conversationKey, { note: '这个工作区已经不存在了。', noteTone: 'error', message });
    }

    const chatId = chatIdOf(conversationKey);
    const currentSession = this.state.sessionFor?.(conversationKey);
    if (currentSession) {
      const prevWsId =
        this.state.entryFor?.(conversationKey)?.workspaceId ??
        this.state.workspaceFor?.(conversationKey);
      const prevCwd = sessions.find((item) => item.sessionId === currentSession)?.cwd;
      await this.state.setEngineSession?.(chatId, activeEngine ?? 'dsh', currentSession, prevWsId, prevCwd);
    }

    const inWorkspace = sessions
      .filter((item) => sameFsPath(item.cwd, workspace.path))
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const rememberedInWs = this.state.engineSessionFor?.(
      chatId,
      activeEngine ?? 'dsh',
      workspace.id,
      workspace.path,
    );
    const lockedTarget = rememberedInWs
      ? inWorkspace.find((item) => item.sessionId === rememberedInWs)
      : undefined;
    const target = lockedTarget ?? inWorkspace[0];

    // Same rule as `/resume`: a card still streaming for the session being left must be closed here,
    // because after the rebind its frames no longer resolve to this conversation.
    if (!target || currentSession !== target.sessionId) {
      this.replies?.retire?.(conversationKey, { reason: 'timeout' });
    }
    if (target) {
      await this.router.bindExisting(conversationKey, target.sessionId, {
        workspaceId: workspace.id,
        cwd: workspace.path,
      });
      this.noteModelChanged?.(target.sessionId, chatId);
      void this.syncPanel?.({ sessionId: target.sessionId }).catch(() => {});
    } else {
      const created = await this.router.createSession(conversationKey, {
        // **`workspace.id`, never the id the click carried.** For a directory-only entry the two
        // differ, and using the raw value sent the path as `workspaceId` — which the Host answers with
        // a refused create, because it is not an id it knows.
        workspaceId: workspace.id,
        cwd: workspace.path,
        ...(activeEngine ? { engine: activeEngine } : {}),
      });
      this.noteModelChanged?.(created.sessionId, chatId);
      void this.syncPanel?.({ sessionId: created.sessionId }).catch(() => {});
    }
    this.harness.invalidateTitles();

    return this.viewWorkspaces(conversationKey, {
      wid: workspace.id,
      message,
      note:
        note ??
        (target
          ? `已进入「${workspace.title}」，接续它最近的会话。`
          : `已进入「${workspace.title}」，这是一个新工作区，下一条消息会开启新会话。`),
    });
  },

  /**
   * Remove a workspace from the workspace registry.
   * Does not delete any files or folders on disk. If the removed workspace was the current
   * active workspace for this conversation, automatically switches to the next available
   * workspace (or unbinds if none remain).
   *
   * @param {string} conversationKey
   * @param {string} workspaceId
   * @param {object} [options]
   * @param {object} [options.message]
   */
  async removeWorkspace(this: any, conversationKey, workspaceId, { message }: any = {}) {
    if (this.router.isSessionGroup?.(conversationKey)) {
      return errorCard('这里不能移除工作区', '请在与机器人的私聊里 /workspace 管理工作区。');
    }
    const activeEngine = this.activeEngineFor?.(conversationKey);
    const sessions = await this.harness.listSessions(this.archivedFilter(), { engine: activeEngine }).catch(() => []);
    const workspaces = await this.harness.listWorkspaces({ sessions }).catch(() => []);
    const targetWs = workspaces.find((w) => w.id === workspaceId || sameFsPath(w.path, workspaceId));
    if (!targetWs) {
      return this.viewWorkspaces(conversationKey, {
        note: '该工作区不在列表中，列表已刷新。',
        noteTone: 'warning',
        message,
      });
    }

    const chatId = chatIdOf(conversationKey);
    const boundSid = this.state.sessionFor?.(conversationKey);
    let boundCwd = sessions.find((s) => s.sessionId === boundSid)?.cwd;
    if (!boundCwd && boundSid && this.router?.sessionCwd) {
      const cwdRes = await this.router.sessionCwd(boundSid).catch(() => undefined);
      boundCwd =
        typeof cwdRes === 'string' ? cwdRes : cwdRes && 'cwd' in cwdRes ? cwdRes.cwd : undefined;
    }
    const boundEntryWsId =
      this.state.entryFor?.(conversationKey)?.workspaceId ??
      this.state.workspaceFor?.(conversationKey) ??
      this.state.workspaceFor?.(chatId);
    const isRemovingCurrent =
      (boundCwd && sameFsPath(boundCwd, targetWs.path)) ||
      boundEntryWsId === targetWs.id ||
      sameFsPath(boundEntryWsId, targetWs.path);

    let removed;
    try {
      removed = await this.harness.removeWorkspace(targetWs.id);
    } catch (error) {
      return this.viewWorkspaces(conversationKey, {
        note: String(error?.message ?? error),
        noteTone: 'error',
        message,
      });
    }

    const allSessionsInWs = sessions
      .filter((s) => sameFsPath(s.cwd, targetWs.path))
      .map((s) => s.sessionId);
    await this.state.clearWorkspaceSessions?.(
      chatId,
      [targetWs.id, targetWs.path],
      [...(isRemovingCurrent && boundSid ? [boundSid] : []), ...allSessionsInWs],
    );

    const removedTitle = removed?.title ?? targetWs.title;
    const remaining = workspaces.filter((w) => w.id !== targetWs.id && !sameFsPath(w.path, targetWs.path));

    if (isRemovingCurrent) {
      if (remaining.length > 0) {
        return this.switchWorkspace(conversationKey, remaining[0].id, {
          message,
          note: `已移除工作区「${removedTitle}」（本地文件未删除），并切换到「${remaining[0].title}」。`,
        });
      }
      await this.state.unbind?.(conversationKey);
      this.replies?.retire?.(conversationKey, { reason: 'timeout' });
    }

    return this.viewWorkspaces(conversationKey, {
      wid: remaining[0]?.id,
      message,
      note: `已从列表移除工作区「${removedTitle}」（本地磁盘文件未删除）。`,
    });
  },
};
