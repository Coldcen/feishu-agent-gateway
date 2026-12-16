/**
 * The `/new <名字>` family of slash commands.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins rather than
 * free functions taking a registry.
 *
 * @module src/channels/feishu/commands/handlers/members
 */

import { sameFsPath } from '../../../../gateway/directory-browser.js';
import { errorCard, groupCreatedCard } from '../../cards/index.js';
import { plain } from '../../cards/design/primitives.js';
import { engineUsesBrowserLogin } from '../../../../engines/catalog.js';

export const membersHandlers = {
  /**
   * `/new 名字` in a direct chat: a new session in the same workspace, and a group of its own.
   *
   * The chat that asked is left where it is. Inside a group, `/new` rebinds that group instead and
   * never reaches here. The new session is created **detached** because its home is a group that
   * does not exist yet.
   */
  async doNewGroup(this: any, conversationKey, /** @type {{message?: any, title?: any, engine?: any}} */ { message, title, engine }: any = {}) {
    const name = String(title ?? '').trim();
    if (!name) {
      return errorCard(
        '需要会话名称',
        '在私聊里用 `/new 群名` 会新建一段会话和一个指定初始名称的群；会话标题独立生成。群内的 `/new` 只换本群绑定的会话，群名保持不变。',
      );
    }
    const record = this.state.groupFor?.(conversationKey) ?? {};
    const entry = this.state.entryFor?.(conversationKey) ?? {};
    const previous = this.boundSession(conversationKey);
    const sessions = await this.harness.listSessions(this.archivedFilter()).catch(() => []);
    const cwd = sessions.find((item) => item.sessionId === previous)?.cwd;
    let workspaceId = record.workspaceId ?? entry.workspaceId;
    const listed = (workspaceId || cwd)
      ? await this.harness.listWorkspaces({ sessions }).catch(() => [])
      : [];
    let workspace = workspaceId ? listed.find((item) => item.id === workspaceId) : undefined;
    if (cwd) {
      // **The bound session's directory outranks a stored id that merely resolves.** A stale id — the
      // one `SESSION_SWITCH` used to leave behind — still resolves to *a* workspace, so "found it,
      // done" would start the new group in the workspace the reader had already left. `cwd` is where
      // this conversation actually is, so it decides whenever it names a registered workspace.
      const byCwd = listed.find((item) => sameFsPath(item.path, cwd));
      if (byCwd) {
        workspace = byCwd;
        workspaceId = byCwd.id;
      }
    }

    const targetEngine = engine ?? this.activeEngineFor?.(conversationKey);
    let created;
    try {
      created = await this.router.createDetached({
        workspaceId,
        cwd: workspace?.path ?? cwd,
        ...(targetEngine ? { engine: targetEngine } : {}),
      });
    } catch (error) {
      return errorCard('没能创建新会话', String(error?.message ?? error));
    }

    try {
      const provisioned = await this.groups.provision({
        sessionId: created.sessionId,
        groupName: name,
        workspaceId: workspace?.id ?? workspaceId,
        workspaceTitle: workspace?.title,
        workspacePath: workspace?.path ?? cwd,
        inviterId: message?.senderId,
        reason: 'new',
        roster: false,
      });
      if (engineUsesBrowserLogin(targetEngine)) {
        void this.router?.ctx?.engineHub?.ensureInteractiveLogin?.(targetEngine)?.catch?.(() => {});
      }
      this.harness.invalidateTitles?.();
      return groupCreatedCard({
        name: provisioned.name ?? name,
        chatId: provisioned.chatId,
        appLink: provisioned.appLink,
        sessionId: created.sessionId,
        created: true,
        workspace: workspace?.title,
        note: '当前这段对话没有改动。名称只用于新群；会话标题独立生成。已配置自动项目头像时，头像会在后台完成。',
      });
    } catch (error) {
      return errorCard(
        '新会话已创建，但建群失败',
        `${String(error?.message ?? error)}\n会话 ${plain(created.sessionId, 40)} 已经存在，可以稍后再试。`,
      );
    }
  },
};
