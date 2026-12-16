/**
 * The `/tag`, `/bind`, `ACTION_UNARCHIVE` and the group lifecycle family of slash commands.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins rather than
 * free functions taking a registry.
 *
 * @module src/channels/feishu/commands/handlers/groups
 */

import { chatIdOf } from '../../bridge/session/router.js';
import { bindConfirmCard, bindDoneCard, bindEngineCard, bindSessionCard, bindWorkspaceCard, disbandAsk, disbandDestroyAsk, errorCard, infoCard, queueEditCard, successCard, unbindAsk, warningCard } from '../../cards/index.js';
import { ACTION_BIND, BIND_AUTO, BIND_BACK, BIND_CONFIRM, BIND_DEFAULT, BIND_DIR_BROWSE, BIND_DIR_MKDIR, BIND_DIR_NATIVE, BIND_DIR_SELECT, BIND_ENGINE, BIND_NEW, BIND_QUICK_NEW, BIND_SESSION, BIND_WORKSPACE, DISBAND_CANCEL, DISBAND_CONFIRM, DISBAND_DESTROY_ASK, DISBAND_RELEASE, GOAL_PAUSE, GOAL_RESUME, QUEUE_EDIT, QUEUE_EDIT_STEER, QUEUE_EDIT_SUBMIT, QUEUE_REMOVE, QUEUE_STEER, UNBIND_ASK, UNBIND_CONFIRM } from '../../cards/design/actions.js';
import { plain } from '../../cards/design/primitives.js';
import { scopeGrantLink } from '../../client/open-api/errors.js';
import { ENGINE_CATALOG, ENGINE_IDS, engineOfSession, engineUsesBrowserLogin } from '../../../../engines/catalog.js';
import { checkSystemRootSafety, createSubdirectory, expandHomePath, sameFsPath } from '../../../../gateway/directory-browser.js';
import { byRecent } from '../harness.js';
import { clampPage } from './shared.js';
import { WORKSPACE_PAGE_SIZE } from '../../cards/picker/shared.js';

const GROUP_WORKSPACES_PER_PAGE = WORKSPACE_PAGE_SIZE;
const GROUP_SESSIONS_PER_PAGE = 8;

function availableToGroup(state, sessionId, chatId) {
  const owner = state.chatForSession?.(sessionId);
  return !owner || owner === chatId;
}

/**
 * One failure, as the reader can act on it.
 *
 * **The reason used to be collected and then dropped.** `/tag sync` gathers `{chatId, why}` for every
 * group it could not tag and the summary printed the chat ids plus a guess at the cause — so a tenant
 * missing a scope was told 「多数是缺少 im:tag:write…」 and left to find the console page itself. Feishu's
 * scope failure is a paragraph whose actionable half is a URL at the very end, and every surface that
 * truncated it (the summary, the diagnostic row) deleted exactly that half; see `scopeGrantLink`.
 *
 * @param {string} why
 * @returns {string[]} Lines to append: the reason, and the console link when there is one.
 */
function failureLines(why) {
  const text = String(why ?? '').trim();
  if (!text) return [];
  const link = scopeGrantLink(text);
  // Everything after the link is boilerplate about the troubleshooting page; everything before it is the
  // sentence that names the missing scope.
  const reason = (link ? text.slice(0, text.indexOf(link)) : text).trim().replace(/[：:，,。;；]+$/, '');
  const shown = reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
  return [`原因：${shown}`, ...(link ? [`申请权限：${link}`] : [])];
}

export const groupsHandlers = {
  /**
   * `/tag`: the one group tag, its status, and the explicit backfill.
   *
   * The card says out loud what the documentation does not: **whether an ordinary member sees these tags
   * in the client is unverified**. It is the one feature in this channel whose value cannot be confirmed
   * from inside the code, so the card states that limitation next to the switch. A configured
   * `groupNamePrefix` can label newly created groups, but later names remain user-managed.
   */
  async handleTagCommand(this: any, conversationKey, args, /** @type {{message?: any}} */ { message }: any = {}) {
    const refused = this.bindRequiresAdmin(message);
    if (refused) return refused;
    this.groups?.resetTagScopeAvailability?.();
    const sub = String(args[0] ?? 'status').toLowerCase();
    await this.groups.refreshGroupOwnership?.().catch(() => undefined);
    const status = this.groups.tagStatus();
    if (sub === 'sync') return this.startTagSync(conversationKey, status, message);
    if (sub !== 'status') {
      return errorCard('用法', '`/tag` 查看状态\n`/tag sync` 为 /new 创建的会话群补齐标签');
    }
    const knownTagEntries = Object.entries((this.state.allTagIds?.() ?? {}) as Record<string, any>);
    const knownTagsLine =
      knownTagEntries.length > 0
        ? `已缓存标签：${knownTagEntries.map(([name, id]: any) => `${name} (${id})`).join('、')}`
        : undefined;
    const lines = [
      '标签范围：/new 创建的会话群，按当前引擎和模型打标签',
      `开关：${status.enabled ? '已打开' : '关闭中（插件设置里的「给会话群打标签」）'}`,
      `已打标签的群：${status.withTag}`,
      `还缺标签的群：${status.withoutTag}`,
      knownTagsLine,
      '所需权限（清单外群标签权限）：`im:tag:read`、`im:tag:write`、`im:biz_entity_tag_relation:read`、`im:biz_entity_tag_relation:write`（可发送 `/cli` 点击「检测机器人权限」查看开通状态）',
      status.lastError ? `最近一次失败：\n${failureLines(status.lastError).join('\n')}` : undefined,
      status.enabled
        ? '存量群不会被自动改动；需要时用 /tag sync 补。注意：客户端对普通成员的可见性官方没有说明，请用成员账号确认一次；看不到时请改用群名前缀。'
        : '打开开关需要 im:tag:write 与 im:biz_entity_tag_relation:write 权限。',
    ].filter(Boolean);
    return infoCard('会话群标签', lines.join('\n'));
  },
  /** Backfill asynchronously because it is a burst of writes at 5 QPS. */
  async startTagSync(this: any, conversationKey, status, message?) {
    if (!status.enabled) {
      return errorCard('开关是关的', '先在插件设置里打开「给会话群打标签」，再用 /tag sync。');
    }
    if (status.withoutTag === 0) {
      return successCard('无需同步', '/new 创建的会话群当前没有待补的标签。');
    }
    this.trail?.recordAlways?.('group.tag-sync-started', { count: status.withoutTag });
    void this.groups
      .syncGroupTags()
      .then((result) => this.reportTagSync(conversationKey, result, message))
      .catch((error) => {
        this.log.warn('the group-tag sync failed outright', { error: String(error?.message ?? error) });
      });
    return successCard('已开始', `将为 ${status.withoutTag} 个 /new 创建的会话群补齐标签，完成后在这里汇报。`);
  },
  async reportTagSync(this: any, conversationKey, result, message?) {
    const failures = result.failed ?? [];
    // Distinct reasons, not one line per group: ten groups failing the same way is one problem.
    const reasons = [...new Set<any>(failures.map((entry) => entry.why))].filter(Boolean).slice(0, 2);
    const failedNote = failures.length
      ? `\n失败 ${failures.length} 个：${failures
          .slice(0, 3)
          .map((entry) => entry.chatId)
          .join('、')}${failures.length > 3 ? ' 等' : ''}` +
        reasons.flatMap((why) => failureLines(why)).map((line) => `\n${line}`).join('')
      : '';
    const card = successCard(
      '标签同步完成',
      `共处理 ${result.total} 个会话群，成功 ${result.tagged} 个。${failedNote}${result.error ? `\n${failureLines(result.error).join('\n')}` : ''}`,
    );
    if (!this.notify) return;
    await this.notify(conversationKey, card, message).catch((error) => {
      this.log.warn('could not report the tag sync result', { error: String(error?.message ?? error) });
    });
  },
  /**
   * `/bind [-r | -u]`: unified group session bind, rebind (`-r`), and unbind (`-u`) command.
   */
  async handleBindCommand(this: any, conversationKey, args, /** @type {{message?: any}} */ { message }: any = {}) {
    const rawFlag = String(args?.[0] ?? '')
      .trim()
      .toLowerCase()
      .replace(/^[-\u2014]+/, '');
    if (!rawFlag) {
      return this.doBind(conversationKey, { message, rebind: false });
    }
    if (rawFlag === 'r' || rawFlag === 'rebind') {
      return this.doBind(conversationKey, { message, rebind: true });
    }
    if (rawFlag === 'u' || rawFlag === 'unbind') {
      return this.doUnbindAsk(conversationKey, { message });
    }
    return errorCard(
      '用法',
      '`/bind` 绑定工作区会话到本群\n`/bind -r` 更换本群绑定的会话\n`/bind -u` 解除本群与会话的绑定',
    );
  },
  /**
   * `/bind` and `/bind -r`: the ceremony, as a card flow with a real confirmation at the end.
   *
   * The flow exists because the reader cannot answer the question from inside the group: a group is a
   * room, not a directory, and this channel's sessions are keyed to one. So it asks — workspace, then
   * session, then confirm — and every step is a card that replaces the last.
   *
   * **Rebind is remembered in memory, not in the state file.** It is a property of one card flow
   * ("the reader asked to replace"), not of the group; a crash mid-ceremony should leave the group as it
   * was, and the next `/bind` must not inherit the previous reader's intent.
   */
  async doBind(this: any, conversationKey, /** @type {{message?: any, rebind?: any}} */ { message, rebind = false }: any = {}) {
    const chatId = message?.chatId ?? conversationKey;
    // In a topic group the ceremony runs per topic (a topic can be pointed at another workspace).
    const boundKey = this.state.isTopicGroup?.(chatIdOf(conversationKey)) ? conversationKey : chatId;
    if (!rebind && this.state.sessionFor?.(boundKey) && boundKey === chatId) {
      return errorCard('本群已经绑定了一个会话', '要换会话请用 /bind -r，要解除绑定请用 /bind -u。');
    }
    const refusal = this.bindRequiresAdmin(message);
    if (refusal) return refusal;
    if (rebind) this.bindCeremony.set(conversationKey, { rebind: true });
    else this.bindCeremony.delete(conversationKey);
    return this.bindStepEngines(conversationKey, { message });
  },
  /**
   * Who may run the ceremony.
   *
   * Administrators, with one deliberate escape: an **empty** list would otherwise make the feature
   * unusable in a fresh deployment, and the person hitting that wall is the one who has to be told how
   * to fix it rather than refused by a rule they cannot satisfy.
   */
  bindRequiresAdmin(this: any, message) {
    if (!this.members?.enforcesAdmins?.()) return undefined;
    const chatId = message?.chatId;
    // The **effective** roster of this chat, not just the global one: a group whose only authority
    // comes from `/admin -add` still has administrators, and the empty-list escape below must not
    // switch itself back on because the WebUI list happens to be empty.
    const ids = this.members.adminsFor ? this.members.adminsFor(chatId).ids : this.members.ids();
    if (ids.length === 0) return undefined;
    const senderId = message?.operator?.openId ?? message?.senderId;
    if (this.members.isAdmin(senderId, chatId)) return undefined;
    return errorCard(
      '只有管理员可以绑定',
      '绑定决定这个群代表哪段会话，所以只有管理员名单里的成员可以操作。\n' +
        `当前名单：${ids.join('、')}\n` +
        '加人：系统管理员在 WebUI 的插件设置「默认参与人」里配置；群里可以执行 /admin -add @某人 授予本群临时管理员。',
    );
  },
  /**
   * `/workspace` in a session group: switch this group to another workspace (or another session).
   *
   * The new-session action defaults to the group's engine. Existing sessions carry their own engine,
   * and the previous session stays available after committing a switch.
   */
  async doSwitchWorkspace(this: any, conversationKey, { message, refreshHistory }: any = {}) {
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    const refusal = this.bindRequiresAdmin(message);
    if (refusal) return refusal;
    this.bindCeremony.set(conversationKey, { rebind: true, switching: true });
    const engine = this.activeEngineFor(conversationKey);
    return this.bindStepWorkspaces(conversationKey, {
      engine,
      message,
      note: '选一个工作区，本群会切到它的会话；当前会话保留，不会归档。',
      current: this.state.entryFor?.(conversationKey)?.workspaceId ?? this.state.groupFor?.(chatId)?.workspaceId,
      refreshHistory,
    });
  },
  /** Step 1 — which backend engine. */
  async bindStepEngines(this: any, conversationKey, /** @type {{note?: any, message?: any}} */ { note, message }: any = {}) {
    const activeEngine = this.activeEngineFor?.(conversationKey) ?? this.config?.defaultEngine ?? 'dsh';
    const engineStatuses = this.router?.ctx?.engineHub?.engineStatuses?.() ?? {};
    const scope = this.scopeFor?.(conversationKey, undefined, { message }) ?? { conversationKey };
    return bindEngineCard({
      engines: ENGINE_CATALOG,
      activeEngine,
      engineStatuses,
      scope,
      note,
      defaults: this.bindDefaults(),
    });
  },
  /** What 「一键绑定」 would use, for the card's shortcut row. */
  bindDefaults(this: any) {
    const engine = this.config?.defaultEngine;
    const workspace = String(this.config?.defaultWorkspace ?? '').trim();
    return {
      engine,
      engineName: ENGINE_CATALOG.find((item) => item.id === engine)?.name,
      workspace: workspace || undefined,
      autoBind: this.config?.autoBindOnBotAdded === true,
    };
  },
  /**
   * Persist `autoBindOnBotAdded` the way `/engine` persists `defaultEngine`: in memory now (the group
   * lifecycle reads the same config object), then through the settings service to the config file.
   */
  async setAutoBind(this: any, next: boolean) {
    this.config.autoBindOnBotAdded = next;
    const settings = this.router?.ctx?.get?.('settings') ?? this.harness?.ctx?.get?.('settings');
    if (typeof settings?.mutate !== 'function') return;
    const ops = [{ op: 'set', path: ['autoBindOnBotAdded'], value: next }];
    await settings
      .mutate('feishu-gateway', ops)
      .catch(() => settings.mutate('channel-feishu', ops))
      .catch((error) => this.log?.warn?.('could not persist autoBindOnBotAdded', { error: String(error?.message ?? error) }));
  },
  async listBindableHistory(this: any, conversationKey, { engine, refreshHistory }: any = {}) {
    const chatId = chatIdOf(conversationKey);
    const current = this.state.sessionFor?.(conversationKey);
    const switching = this.bindCeremony.get(conversationKey)?.switching === true;
    const sessions = await this.harness.listSessions(this.archivedFilter(), {
      engine: switching ? undefined : engine,
      refreshHistory,
    });
    return sessions.filter((item) =>
      (!item.blank || item.running || item.sessionId === current) &&
      availableToGroup(this.state, item.sessionId, chatId),
    );
  },
  /** Step 2 — which workspace. */
  async bindStepWorkspaces(this: any, conversationKey, { engine, note, message, current, refreshHistory, page }: any = {}) {
    const chosenEngine = engine ?? this.state.engineFor?.(chatIdOf(conversationKey));
    const scope = this.scopeFor?.(conversationKey, undefined, { message }) ?? { conversationKey };
    const sessions = await this.listBindableHistory(conversationKey, { engine: chosenEngine, refreshHistory }).catch(() => undefined);
    const listed = await this.harness
      .listWorkspaces(sessions ? { sessions } : {})
      .catch(() => []);
    const switching = this.bindCeremony.get(conversationKey)?.switching === true;
    const currentId = current ?? (switching
      ? this.state.entryFor?.(conversationKey)?.workspaceId ?? this.state.groupFor?.(chatIdOf(conversationKey))?.workspaceId
      : undefined);
    const counted = Array.isArray(sessions)
      ? listed.map((workspace) => ({
          ...workspace,
          sessionCount: sessions.filter((item) => sameFsPath(item.cwd, workspace.path)).length,
        }))
      : listed;
    // The group's own workspace first and marked, so "which one am I in" is answered before "which next".
    const workspaces = currentId
      ? [...counted]
          .map((workspace) => (workspace.id === currentId ? { ...workspace, current: true } : workspace))
          .sort((left, right) => Number(Boolean(right.current)) - Number(Boolean(left.current)))
      : counted;
    const pages = Math.max(1, Math.ceil(workspaces.length / GROUP_WORKSPACES_PER_PAGE));
    const currentPage = clampPage(page, pages);
    const offset = (currentPage - 1) * GROUP_WORKSPACES_PER_PAGE;
    return bindWorkspaceCard({
      workspaces: workspaces.slice(offset, offset + GROUP_WORKSPACES_PER_PAGE),
      total: workspaces.length,
      page: currentPage,
      pages,
      engine: chosenEngine,
      scope,
      note,
      ...(switching ? { subtitle: `切换工作区 · 共 ${workspaces.length} 个`, switching: true } : {}),
    });
  },
  /** Step 3 — which session in that workspace, or a new one. */
  async bindStepSessions(this: any, conversationKey, workspaceId, { engine, note, message, page, refreshHistory }: any = {}) {
    const chosenEngine = engine ?? this.state.engineFor?.(chatIdOf(conversationKey));
    const scope = this.scopeFor?.(conversationKey, undefined, { message }) ?? { conversationKey };
    const workspace = await this.harness.findWorkspace(workspaceId).catch(() => undefined);
    if (!workspace) {
      return this.bindStepWorkspaces(conversationKey, {
        engine: chosenEngine,
        note: '这个工作区已经不存在了，请重新选择。',
        message,
      });
    }
    const sessions = (await this.listBindableHistory(conversationKey, { engine: chosenEngine, refreshHistory }).catch(() => []))
      .filter((item) => sameFsPath(item.cwd, workspace.path))
      .sort(byRecent);
    const pages = Math.max(1, Math.ceil(sessions.length / GROUP_SESSIONS_PER_PAGE));
    const currentPage = clampPage(page, pages);
    const offset = (currentPage - 1) * GROUP_SESSIONS_PER_PAGE;
    const visible = sessions.slice(offset, offset + GROUP_SESSIONS_PER_PAGE);
    const titles = await this.harness.titlesFor(visible.map((item) => item.sessionId)).catch(() => undefined);
    const current = this.state.sessionFor?.(conversationKey);
    const rows = visible.map(({ sessionId }) => ({
      sessionId,
      title: titles?.get?.(sessionId),
      engine: engineOfSession(sessionId),
      current: sessionId === current,
    }));
    const switching = this.bindCeremony.get(conversationKey)?.switching === true;
    return bindSessionCard({
      workspace, sessions: rows, engine: chosenEngine, scope, note, switching, page: currentPage, pages,
    });
  },
  /** Confirm step — where the rename promise is checked before it is made. */
  async bindStepConfirm(this: any, conversationKey, { workspaceId, sessionId, engine, creating = false, message, page }: any = {}) {
    const chosenEngine = engine ?? this.state.engineFor?.(chatIdOf(conversationKey));
    const workspace = await this.harness.findWorkspace(workspaceId).catch(() => undefined);
    if (!workspace) {
      return this.bindStepWorkspaces(conversationKey, {
        engine: chosenEngine,
        note: '这个工作区已经不存在了，请重新选择。',
        message,
      });
    }
    let session;
    if (!creating) {
      const sessions = await this.listBindableHistory(conversationKey, { engine: chosenEngine }).catch(() => []);
      const found = sessions.find((item) => item.sessionId === sessionId && sameFsPath(item.cwd, workspace.path));
      if (!found) {
        return this.bindStepSessions(conversationKey, workspaceId, {
          engine: chosenEngine,
          note: '该会话已不在可切换列表中，请重新选择。',
          page,
          message,
        });
      }
      const titles = await this.harness.titlesFor([sessionId]).catch(() => undefined);
      session = { sessionId, title: titles?.get?.(sessionId), cwd: found.cwd };
    }
    const scope = this.scopeFor?.(conversationKey, sessionId, { message }) ?? { conversationKey };
    return bindConfirmCard({
      workspace,
      session,
      engine: creating ? chosenEngine : engineOfSession(sessionId),
      scope,
      creating,
      back: { wid: workspace.id, e: chosenEngine, sp: page },
    });
  },
  /**
   * Commit a bind without changing either side's name.
   *
   * The selected session is attached, archived state is mirrored, and the completion card refreshes
   * the real Feishu group name. Session titles remain owned by the session lifecycle.
   */
  async bindCommit(this: any, conversationKey, /** @type {{workspaceId?: any, sessionId?: any, engine?: any, creating?: any, byUserId?: any}} */ { workspaceId, sessionId, engine, creating = false, byUserId }: any = {}) {
    const workspace = await this.harness.findWorkspace(workspaceId).catch(() => undefined);
    if (!workspace) return errorCard('工作区不存在', '这个工作区已经不在注册表里了，请重新 /bind。');
    const topicChat = chatIdOf(conversationKey);
    if (!creating && !availableToGroup(this.state, sessionId, topicChat)) {
      return errorCard('会话已绑定', '该会话已绑定到其他群，请重新选择。');
    }
    if (this.state.isTopicGroup?.(topicChat)) {
      return this.bindTopicCommit(conversationKey, { workspace, sessionId, engine, creating, byUserId });
    }
    const replacing = this.bindCeremony.get(conversationKey)?.rebind === true;
    const previous = this.state.sessionFor?.(conversationKey);
    if (previous && !replacing) {
      return errorCard('没能绑定', '这个群已经绑定了一个会话。要换会话，请用 /bind -r（会二次确认）。');
    }

    const chosenEngine = engine ?? this.state.engineFor?.(chatIdOf(conversationKey));

    let targetId = sessionId;
    if (creating) {
      const created = await this.router.createSession(conversationKey, {
        workspaceId: workspace.id,
        cwd: workspace.path,
        ...(chosenEngine ? { engine: chosenEngine } : {}),
      });
      targetId = created.sessionId;
    } else if (!(await this.router.sessionExists(targetId))) {
      return errorCard('会话不存在', '这段会话已经没有了，请重新选择或新建一段。');
    }

    try {
      await this.groups.attachToGroup(conversationKey, {
        sessionId: targetId,
        workspaceId: workspace.id,
        byUserId,
        replace: replacing || creating,
        resumeExisting: !creating,
      });
    } catch (error) {
      return errorCard('没能绑定', String(error?.message ?? error));
    }

    if (previous && previous !== targetId) {
      this.replies?.retire?.(conversationKey);
      this.router?.retire?.(previous);
    }
    const sessionEngine = engineOfSession(targetId);
    await this.state.setEngine?.(conversationKey, sessionEngine);
    await this.state.setEngineSession?.(conversationKey, sessionEngine, targetId, workspace?.id, workspace?.path);
    this.router?.rememberBinding?.(targetId, conversationKey);
    if (engineUsesBrowserLogin(sessionEngine)) {
      void this.router?.ctx?.engineHub?.ensureInteractiveLogin?.(sessionEngine)?.catch?.(() => {});
    }

    const switched = this.bindCeremony.get(conversationKey)?.switching === true;
    const previousWorkspace = this.state.groupFor?.(conversationKey)?.workspaceId;
    this.bindCeremony.delete(conversationKey);
    // The pinned header names the workspace; a switch makes it wrong, so post a fresh one.
    if (replacing && previous !== targetId) {
      await this.state.markGroup?.(conversationKey, { headerSentAt: null });
      await this.groups.sayHello?.(conversationKey, {
        sessionId: targetId,
        name: this.state.groupFor?.(conversationKey)?.groupName,
        workspaceId: workspace.id,
      });
    }
    if (this.state.isArchived?.(targetId)) {
      await this.groups.markArchived(conversationKey).catch(() => undefined);
    }
    this.harness.invalidateTitles?.();
    await this.groups.refreshGroupName?.(conversationKey);
    const record = this.state.groupFor?.(conversationKey) ?? {};
    return bindDoneCard({
      name: record.groupName,
      workspace,
      sessionId: targetId,
      appLink: this.groups.appLink?.(conversationKey),
      note:
        (switched && previous
          ? `原会话 ${plain(previous, 40)} 已保留（未归档），私聊的 /workspace 里能找到。\n`
          : '') +
        (creating
          ? '群名保持不变；会话标题会在第一条实际需求后独立生成。'
          : '群名保持不变；已有会话标题也会独立保留。') +
        (switched && previousWorkspace && previousWorkspace !== workspace.id ? '\n群头像不会自动更换，需要时用 /avatar 重新生成。' : ''),
    });
  },
  /** `/unbind` typed: the same confirmation card the button path uses. */
  async doUnbindAsk(this: any, conversationKey, /** @type {{message?: any}} */ { message }: any = {}) {
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    const sessionId = this.state.sessionFor?.(conversationKey);
    if (!sessionId) return errorCard(conversationKey === chatId ? '本群没有绑定会话' : '本话题没有绑定会话', '用 /bind 选择一个工作区和会话。');
    const refusal = this.bindRequiresAdmin(message);
    if (refusal) return refusal;
    const record = this.state.groupFor?.(chatId) ?? {};
    const scope = this.scopeFor?.(conversationKey, sessionId, { message }) ?? { conversationKey };
    return unbindAsk(scope, { name: record.groupName ?? sessionId, sessionId });
  },
  /**
   * The bind ceremony's end in a topic-mode group (话题群).
   *
   * The group gets a workspace and an engine, and every topic works there. The topic the ceremony ran
   * in is bound right away — to the chosen session, or a new one — so it can be talked to at once; the
   * group's first bind sets the default for all the others, and a later `/bind` in one topic moves only
   * that topic. Nothing is posted at the top level.
   */
  async bindTopicCommit(this: any, conversationKey, { workspace, sessionId, engine, creating, byUserId }: any) {
    const chatId = chatIdOf(conversationKey);
    const chosenEngine = engine ?? this.state.engineFor?.(chatId) ?? this.config?.defaultEngine;
    const groupBound = Boolean(this.state.groupFor?.(chatId)?.boundAt);
    if (!groupBound) {
      await this.groups.attachTopicGroup(chatId, { workspaceId: workspace.id, engine: chosenEngine, byUserId });
    }
    const inTopic = conversationKey !== chatId;
    let targetId = sessionId;
    if (inTopic) {
      if (creating || !targetId) {
        const created = await this.router.createSession(conversationKey, {
          workspaceId: workspace.id,
          cwd: workspace.path,
          ...(chosenEngine ? { engine: chosenEngine } : {}),
        });
        targetId = created.sessionId;
      } else {
        if (!(await this.router.sessionExists(targetId))) {
          return errorCard('会话不存在', '这段会话已经没有了，请重新选择或新建一段。');
        }
        await this.router.bindExisting(conversationKey, targetId, { workspaceId: workspace.id, allowRebind: true });
      }
    }
    this.bindCeremony.delete(conversationKey);
    return successCard(
      groupBound ? '本话题已绑定' : '话题群已绑定',
      (groupBound ? '' : `本群的工作区是「${workspace.title}」，以后每个话题都是一段独立会话，在这里工作。\n`) +
        (inTopic ? '这个话题已经有了自己的会话，直接发消息即可。' : '在任意话题里 @ 机器人即可开始。') +
        '\n要让某个话题换工作区，在那个话题里发送 /bind。',
    );
  },
  /** The card path of the ceremony. */
  async onBindAction(this: any, action, conversationKey, message) {
    const chatId = message?.chatId ?? conversationKey;
    const byUserId = message?.operator?.openId ?? message?.senderId;
    switch (action.op) {
      case BIND_ENGINE: {
        const engine = ENGINE_IDS.includes(action.e) ? action.e : 'dsh';
        if (!this.bindCeremony.get(conversationKey)?.switching) {
          await this.state.setEngine?.(chatIdOf(conversationKey), engine);
        }
        return this.bindStepWorkspaces(conversationKey, { engine, message });
      }
      case BIND_WORKSPACE: {
        const wid =
          typeof action.option === 'string' && action.option.trim()
            ? action.option.trim()
            : action.wid;
        return this.bindStepSessions(conversationKey, wid, {
          engine: action.e, message, page: action.sp, refreshHistory: action.refresh === '1',
        });
      }
      case BIND_DIR_BROWSE: {
        const targetPath =
          typeof action.option === 'string' && action.option.trim()
            ? action.option.trim()
            : typeof action.p === 'string'
              ? action.p.trim()
              : undefined;
        return this.viewDirectoryBrowser(conversationKey, {
          targetPath,
          actionName: ACTION_BIND,
          extraValue: action.e ? { e: action.e } : {},
          message,
        });
      }
      case BIND_DIR_NATIVE: {
        return this.triggerNativeDirectoryDialog(conversationKey, {
          defaultPath: typeof action.p === 'string' ? action.p.trim() : undefined,
          actionName: ACTION_BIND,
          extraValue: action.e ? { e: action.e } : {},
          replaceCard: action.replaceCard,
          message,
        });
      }
      case BIND_DIR_MKDIR: {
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
            actionName: ACTION_BIND,
            extraValue: action.e ? { e: action.e } : {},
            note: res.error,
            noteTone: 'error',
            message,
          });
        }
        return this.viewDirectoryBrowser(conversationKey, {
          targetPath: res.createdPath,
          actionName: ACTION_BIND,
          extraValue: action.e ? { e: action.e } : {},
          note: res.alreadyExisted
            ? `目录「${res.folderName}」已存在，已进入预览。`
            : `已新建目录「${res.folderName}」，可点击下方按钮立即新建会话并绑定本群。`,
          noteTone: 'success',
          message,
        });
      }
      case BIND_DIR_SELECT: {
        const rawPath =
          typeof action.p === 'string' && action.p.trim()
            ? action.p.trim()
            : typeof action.option === 'string'
              ? action.option.trim()
              : '';
        if (!rawPath) {
          return this.bindStepWorkspaces(conversationKey, { engine: action.e, message });
        }
        const resolved = rawPath.startsWith('~') ? expandHomePath(rawPath) : rawPath;
        const safety = checkSystemRootSafety(resolved);
        if (safety.blocked) {
          return this.viewDirectoryBrowser(conversationKey, {
            targetPath: resolved,
            actionName: ACTION_BIND,
            extraValue: action.e ? { e: action.e } : {},
            note: safety.reason,
            noteTone: 'error',
            message,
          });
        }
        let workspace;
        try {
          workspace = await this.harness.openWorkspace(resolved);
        } catch (error) {
          return this.viewDirectoryBrowser(conversationKey, {
            targetPath: resolved,
            actionName: ACTION_BIND,
            extraValue: action.e ? { e: action.e } : {},
            note: `无法打开目录：${String(error?.message ?? error)}`,
            noteTone: 'error',
            message,
          });
        }
        return this.bindStepSessions(conversationKey, workspace.id, {
          engine: action.e,
          note: `已选定目录「${workspace.title}」`,
          message,
        });
      }
      case BIND_QUICK_NEW: {
        const refusal = this.bindRequiresAdmin({ chatId, senderId: byUserId });
        if (refusal) return refusal;
        let workspaceId = action.wid;
        if (!workspaceId && typeof action.p === 'string' && action.p.trim()) {
          const resolved = action.p.trim().startsWith('~') ? expandHomePath(action.p.trim()) : action.p.trim();
          const safety = checkSystemRootSafety(resolved);
          if (safety.blocked) {
            return this.viewDirectoryBrowser(conversationKey, {
              targetPath: resolved,
              actionName: ACTION_BIND,
              extraValue: action.e ? { e: action.e } : {},
              note: safety.reason,
              noteTone: 'error',
              message,
            });
          }
          try {
            const ws = await this.harness.openWorkspace(resolved);
            workspaceId = ws.id;
          } catch (error) {
            return errorCard('无法打开该目录', String(error?.message ?? error));
          }
        }
        return this.bindCommit(conversationKey, {
          workspaceId,
          engine: action.e,
          creating: true,
          byUserId,
        });
      }
      case BIND_DEFAULT: {
        const refusal = this.bindRequiresAdmin({ chatId, senderId: byUserId });
        if (refusal) return refusal;
        const result = await this.groups?.bindWithDefaults?.(chatId, { operatorId: byUserId });
        if (result?.autoBound) {
          return successCard('已用默认设置绑定', this.state.isTopicGroup?.(chatId)
            ? '本话题群已绑定默认引擎和工作区。在任意话题里首次 @ 机器人发消息时，会为该话题创建独立会话。'
            : '本群已经有了自己的会话，向机器人发消息即可开始。需要换绑时发送 /bind -r。');
        }
        if (result?.skipped === 'known') {
          return successCard('本群已经绑定', '可以向机器人发消息继续对话。');
        }
        return this.bindStepEngines(conversationKey, {
          note: `默认绑定没有完成：${result?.autoBindError ?? '原因未知'}。请在下面手动选择。`,
          message,
        });
      }
      case BIND_AUTO: {
        const next = action.on === 1 || action.on === '1';
        await this.setAutoBind(next);
        return this.bindStepEngines(conversationKey, {
          note: next
            ? '已开启首次对话自动绑定。在未绑定的普通群里首次向机器人发消息时，会用默认设置建会话。现在也可以在下方手动绑定本群。'
            : '已关闭首次对话自动绑定。在未绑定的普通群里首次向机器人发消息时，会提示手动绑定。',
          message,
        });
      }
      case BIND_SESSION:
        return this.bindStepConfirm(conversationKey, {
          workspaceId: action.wid,
          sessionId: action.sid,
          engine: action.e,
          page: action.sp,
          message,
        });
      case BIND_NEW:
        return this.bindStepConfirm(conversationKey, {
          workspaceId: action.wid,
          engine: action.e,
          creating: true,
          message,
        });
      case BIND_BACK: {
        const refusal = this.bindRequiresAdmin({ chatId, senderId: byUserId });
        if (refusal) return refusal;
        if (action.step === 'ws') {
          return this.bindStepWorkspaces(conversationKey, { engine: action.e, message, page: action.wp });
        }
        if (action.step === 'engine' && this.bindCeremony.get(conversationKey)?.switching) {
          return this.bindStepEngines(conversationKey, { message, note: '选择新建会话使用的引擎。' });
        }
        const wasMidCeremony = this.bindCeremony.has(conversationKey);
        this.bindCeremony.delete(conversationKey);
        return this.bindStepEngines(
          conversationKey,
          wasMidCeremony ? { note: '已取消重新选择。', message } : { message },
        );
      }
      case BIND_CONFIRM: {
        const refusal = this.bindRequiresAdmin({ chatId, senderId: byUserId });
        if (refusal) return refusal;
        return this.bindCommit(conversationKey, {
          workspaceId: action.wid,
          sessionId: action.sid,
          engine: action.e,
          creating: action.new === '1',
          byUserId,
        });
      }
      case UNBIND_ASK:
        return this.doUnbindAsk(conversationKey, { message });
      case UNBIND_CONFIRM: {
        const refusal = this.bindRequiresAdmin({ chatId, senderId: byUserId });
        if (refusal) return refusal;
        if (conversationKey !== chatId) {
          // In a topic: release this topic's session; the group and its other topics stay as they are.
          const topicSession = this.state.sessionFor?.(conversationKey);
          await this.state.unbind?.(conversationKey);
          return successCard(
            '已解绑本话题',
            `${topicSession ? `会话 ${plain(topicSession, 40)} 留了下来，没有归档也没有删除。\n` : ''}在这个话题里再发消息，会在群的工作区里开一段新会话。`,
          );
        }
        const sessionId = this.state.sessionFor?.(chatId);
        await this.groups.detach(chatId, { reason: 'manual' });
        return successCard(
          '已解绑',
          `${sessionId ? `会话 ${plain(sessionId, 40)} 留了下来，没有归档也没有删除。\n` : ''}这个群现在不再对应任何会话；用 /bind 可以重新绑定。`,
        );
      }
      default:
        return null;
    }
  },
  /**
   * `/q`: end this group's session.
   *
   * Answers with a choice rather than acting, because the command is one keystroke. The default keeps
   * the group: a room people share outlives any one session in it. Destroying the chat is offered only
   * for a group this channel created, and only behind a second card (see `disbandAsk`).
   */
  async doDisbandAsk(this: any, conversationKey, /** @type {{message?: any}} */ { message }: any = {}) {
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    const record = this.state.groupFor?.(chatId) ?? {};
    // The record's own id, not only the live binding: a group whose session was archived has no
    // binding left, and that is a group `/q` should still be able to clear away.
    const sessionId = this.boundSession(conversationKey) ?? record.sessionId;
    const scope = this.scopeFor(conversationKey, sessionId);
    const origin =
      typeof this.groups?.disband === 'function' ? await this.groups.groupOrigin?.(chatId).catch(() => 'shared') : 'shared';
    return disbandAsk(scope, { name: record.groupName ?? sessionId ?? chatId, sessionId, origin: origin ?? 'shared' });
  },
  /** The card path of `/q`. */
  async onDisbandAction(this: any, action, conversationKey, message) {
    if (action.op === DISBAND_CANCEL) {
      return successCard('已取消', '这个群还在，什么都没有改变。');
    }
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    const record = this.state.groupFor?.(chatId) ?? {};
    const sessionId = this.boundSession(conversationKey) ?? record.sessionId;

    if (action.op === DISBAND_RELEASE) {
      try {
        await this.groups.releaseGroup(chatId);
      } catch (error) {
        return errorCard(
          '没有归档',
          `会话没能归档：${String(error?.message ?? error)}\n如果这个会话正在回复，请先 /stop，然后再试一次。`,
        );
      }
      if (sessionId) {
        this.replies?.retire?.(conversationKey);
        this.router?.retire?.(sessionId);
      }
      await this.groups?.tagGroup?.(chatId, { force: true }).catch(() => undefined);
      return successCard(
        '已结束会话，群保留',
        `${sessionId ? `会话 ${plain(sessionId, 40)} 已归档（Web 端仍可查看）。\n` : ''}` +
          '群和聊天记录都在。用 /workspace 选一个工作区接新会话，或 /bind 绑定已有会话。',
      );
    }

    // Everything below destroys a chat, so it re-checks what the card was drawn from: a stale card, or
    // a group whose owner changed since, must not be able to reach the disband call.
    if (action.op === DISBAND_DESTROY_ASK || action.op === DISBAND_CONFIRM) {
      const origin = await this.groups?.groupOrigin?.(chatId).catch(() => 'shared');
      if (origin !== 'bot' || typeof this.groups?.disband !== 'function') {
        return errorCard(
          '共用群不能被机器人解散',
          '这个群不是机器人建的。要结束会话请用 /q 里的「归档会话」；要解散群，请由群主在飞书里操作。',
        );
      }
      if (action.op === DISBAND_DESTROY_ASK) {
        return disbandDestroyAsk(this.scopeFor(conversationKey, sessionId), {
          name: record.groupName ?? sessionId ?? chatId,
          sessionId,
        });
      }
    }
    if (action.op !== DISBAND_CONFIRM) return null;

    try {
      // **Archive first, and it is `disband` that enforces the order** — see the note there. The
      // failure that can happen lands here, with the chat still standing, which is the only reason
      // this card is able to report it at all.
      await this.groups.disband(chatId, { reason: 'command' });
    } catch (error) {
      return errorCard(
        '没有解散',
        `解散前要先归档会话，而这一步没有成功：${String(error?.message ?? error)}\n` +
          '如果这个会话正在回复，请先 /stop，然后再试一次。',
      );
    }

    // **Nothing is returned on purpose, and no P2P receipt is sent.** The card this click came from
    // lived in the group, and the group no longer exists: answering it would either fail at Feishu or
    // briefly resurrect a chat that was just destroyed, and sending a DM receipt clutters the direct chat.
    return null;
  },
  /**
   * The goal strip's chip: pause the session's goal, or resume it.
   *
   * **Returns nothing, like the queue's chips and for the same reason.** The strip lives inside the
   * streaming reply card, and answering a click on that card replaces it — which would destroy the
   * answer the reader is still reading. The card re-renders from the re-read goal instead, so a paused
   * goal turns into 「已暂停的目标」 with the chip now offering the other verb.
   *
   * The three refusals a reader can actually cause get different words:
   *
   * - **A stale revision** — somebody else moved the goal between the render and the click. The
   *   compare-and-set is the whole point of shipping the ref in the value, and the re-read is the fix.
   * - **No live agent** — the session is not running, so there is nothing to mutate. Not an error the
   *   reader did anything about.
   * - **No goal service** — a deployment that did not mount the goal domain. Rare, and worth naming
   *   rather than reporting as a failure of the goal.
   */
  async onGoalAction(this: any, action, conversationKey, message) {
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    const sessionId =
      this.boundSession(conversationKey) ?? (conversationKey === chatId ? this.state.sessionFor?.(chatId) : undefined);
    const op = action.op === GOAL_PAUSE ? 'pause' : action.op === GOAL_RESUME ? 'resume' : undefined;
    if (!sessionId || !op || !action.id) return null;
    const ref = { id: String(action.id), revision: Number(action.rev) };
    try {
      await this.router.actOnGoal({ sessionId, ref, action: op });
      this.trail?.recordAlways?.('goal.acted', { sessionId, id: ref.id, revision: ref.revision, action: op });
    } catch (error) {
      this.trail?.recordFailure?.('goal.action-failed', {
        sessionId,
        id: ref.id,
        revision: ref.revision,
        action: op,
        code: error?.code ?? null,
        error: String(error?.message ?? error),
      });
      this.log.debug('a goal action was refused', { sessionId, action: op, error: String(error?.message ?? error) });
    }
    // Re-read rather than patch by hand: the Host is the authority on the phase, the revision and the
    // round count, and this is the same read the `goal/change` event kicks off.
    const view = await this.router.goalView(sessionId);
    if (view) this.replies?.setGoal?.(conversationKey, view);
    return null;
  },
  /**
   * A chip on the queue block: take one queued message back, or steer it into the running turn.
   *
   * **Returns nothing, on purpose.** These chips live inside the *streaming reply card*, and answering
   * a click on that card replaces it — which would destroy the answer the reader is still reading. The
   * card re-renders itself from the re-read queue instead, exactly as the stop button relies on
   * `turn/end` to close its own card.
   *
   * Nothing here is a silent success or a silent failure: the re-read is what the reader sees. A row
   * that was claimed between the render and the click disappears; a turn that stopped accepting
   * steering leaves a block whose chips have become the reason they cannot be used.
   */
  async onQueueAction(this: any, action, conversationKey, message) {
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    // A topic acts on its own session only; falling back to the group's would touch another session.
    const sessionId =
      this.boundSession(conversationKey) ?? (conversationKey === chatId ? this.state.sessionFor?.(chatId) : undefined);
    if (!sessionId || !action.id) return null;
    const isStandalone = Boolean(action.standalone);
    const running = Boolean(this.replies?.isLive?.(conversationKey));

    if (action.op === QUEUE_EDIT) {
      const rows = (await this.router.queuedMessages(sessionId)) ?? [];
      const item = rows.find((r) => r?.id === action.id);
      const card = queueEditCard({
        item,
        rows,
        running,
        scope: { conversationKey, sessionId },
        ...(item ? {} : { notice: '该排队消息已开始执行或不存在。', noticeTone: 'warn' }),
      });
      if (isStandalone) return card;
      const openApi = this.openApi ?? this.groups?.openApi ?? this.replies?.openApi;
      if (chatId) {
        try {
          if (typeof this.notify === 'function') {
            await this.notify(conversationKey || chatId, card, message);
          } else if (typeof openApi?.sendCard === 'function') {
            await openApi.sendCard(chatId, card, message?.threadId ? { threadId: message.threadId } : {});
          } else if (message?.threadId && message?.messageId && typeof openApi?.replyMessage === 'function') {
            await openApi.replyMessage(message.messageId, {
              msgType: 'interactive',
              content: card,
              inThread: true,
            });
          } else if (typeof openApi?.sendMessage === 'function') {
            await openApi.sendMessage(chatId, { msgType: 'interactive', content: card });
          }
        } catch (error) {
          this.log.warn('could not send queue edit card', {
            chatId,
            error: String(error?.message ?? error),
          });
        }
      }
      return null;
    }

    const editedText =
      typeof action.formValue?.queue_text === 'string'
        ? action.formValue.queue_text.trim()
        : typeof action.text === 'string'
          ? action.text.trim()
          : '';
    const op =
      action.op === QUEUE_STEER || action.op === QUEUE_EDIT_STEER
        ? 'steer'
        : action.op === QUEUE_REMOVE
          ? 'remove'
          : action.op === QUEUE_EDIT_SUBMIT
            ? 'edit'
            : undefined;
    if (!op) return null;

    if (op === 'edit' && !editedText) {
      const rows = (await this.router.queuedMessages(sessionId)) ?? [];
      const currentItem = rows.find((r) => r?.id === action.id) ?? rows[0];
      return isStandalone
        ? queueEditCard({
            item: currentItem,
            rows,
            running,
            scope: { conversationKey, sessionId },
            notice: '修改内容不能为空；若无需发送请点击「删除此条」。',
            noticeTone: 'warn',
          })
        : null;
    }

    let actionNotice =
      op === 'edit'
        ? '✅ 已保存修改，主回复卡片队列已实时同步。'
        : op === 'steer'
          ? '⚡ 插话已送达。'
          : '🗑️ 已从排队队列中撤回该消息。';
    let noticeTone = /** @type {'success'|'info'|'warn'} */ ('success');
    let removedOk = false;
    let actionExecuted = false;
    let steering;

    try {
      const result = await this.router.actOnQueued({
        sessionId,
        itemId: action.id,
        action: op,
        ...(editedText ? { text: editedText } : {}),
      });
      steering = result?.steering;
      if (steering === 'declined') {
        actionNotice = '该消息按队列顺序执行。';
        noticeTone = 'info';
      } else if (steering === 'unconfirmed') {
        actionNotice = '插话送达未确认。请先查看当前回复，再决定是否重发。';
        noticeTone = 'warn';
      } else if (steering === 'started') {
        actionNotice = 'Agent 已接收消息并启动轮次。';
      } else if (steering === 'interrupted') {
        actionNotice = '⚡ 已打断当前轮次，即将立即执行此消息。';
        this.hitl?.cancelForConversation?.(conversationKey);
        this.replies?.markStopping?.(conversationKey, { preserveQueue: true });
      }
      actionExecuted = true;
      if (op === 'remove') removedOk = true;
      this.trail?.recordAlways?.('queue.acted', { sessionId, itemId: action.id, action: op });
    } catch (error) {
      if (error?.code === 'session/steer-pending') {
        actionNotice = '正在确认插话是否送达。';
      } else if (error?.code === 'session/steer-unavailable') {
        actionNotice = '当前轮次已结束。';
      } else {
        actionNotice = '该排队消息已开始执行或已被移除。';
      }
      noticeTone = 'warn';
      this.trail?.recordFailure?.('queue.action-failed', {
        sessionId,
        itemId: action.id,
        action: op,
        code: error?.code ?? null,
      });
      this.log.debug('a queue action was refused', {
        sessionId,
        action: op,
        error: String(error?.message ?? error),
      });
    }
    const rows = await this.router.queuedMessages(sessionId);
    const itemStillQueued = Array.isArray(rows) && rows.some((r) => r?.id === action.id);
    this.replies?.setQueue?.(conversationKey, rows, {
      removed: removedOk || (actionExecuted && op === 'steer' && !itemStillQueued),
      ...(actionExecuted && op === 'remove' ? { removedItemId: action.id } : {}),
      ...(actionExecuted && (op === 'edit' || op === 'steer') && editedText
        ? { editedItemId: action.id, editedText }
        : {}),
    });
    if (isStandalone) {
      const updatedRows = Array.isArray(rows) ? rows : [];
      const currentItem = op === 'edit' ? updatedRows.find((r) => r?.id === action.id) : updatedRows[0];
      return queueEditCard({
        item: currentItem,
        rows: updatedRows,
        running: Boolean(this.replies?.isLive?.(conversationKey)),
        scope: { conversationKey, sessionId },
        notice: actionNotice,
        noticeTone,
      });
    }
    if (steering === 'unconfirmed') {
      await this.notify?.(conversationKey, warningCard('插话送达未确认', '请先查看当前回复，再决定是否重发。'), message);
    }
    return null;
  },
  /**
   * `/unarchive`: bring this group's session back from the archive.
   *
   * **Both archive sets, and both are needed.** This channel keeps its own retirement list (what `/new`
   * wrote) and the Harness keeps a registry-global one (what the Web UI's archive button writes, and
   * what a group's 「已归档」 marker is derived from). Clearing only one leaves the group marked while
   * the session looks live, or the reverse.
   */
  async doUnarchive(this: any, conversationKey, /** @type {{message?: any}} */ _opts: any = {}) {
    const chatId = chatIdOf(conversationKey);
    const record = this.state.groupFor?.(chatId) ?? {};
    // **The binding is usually gone, and that is not an error.** Archiving a session releases the
    // binding — the same act that used to leave the group unmarkable — so `boundSession` answers
    // nothing for exactly the groups this command exists to restore. The record remembers which session
    // the group mirrors, which is what makes the id survive the unbind.
    const sessionId = this.boundSession(conversationKey) ?? record.sessionId;
    if (!sessionId) {
      return errorCard('没有会话', '这个群还没有绑定会话，先 /bind，或者在私聊里用 /workspace 选一个。');
    }
    const wasRetired = this.state.isArchived?.(sessionId) === true;

    // **Put the conversation back on the group before restoring it.** Without the binding, the restored
    // session has no way back in: outbound frames route by it, so its answers would reach nobody, and
    // the next message in this group would create a *different* session rather than continue the one
    // the reader just recovered. `bindExisting` also un-retires the session in this channel's own set.
    if (!this.boundSession(conversationKey)) {
      try {
        await this.router.bindExisting(conversationKey, sessionId, {
          workspaceId: record.workspaceId,
          // A session group refuses a rebind by default, because "the group *is* the session". Here the
          // group is being pointed back at the very session it mirrors, which is the one case the rule
          // was never about.
          allowRebind: true,
        });
      } catch (error) {
        return errorCard('没能恢复', String(error?.message ?? error));
      }
    }

    await this.state.unarchive?.(sessionId);

    let registryRestored = true;
    try {
      await this.harness.unarchiveSession(sessionId);
    } catch (error) {
      registryRestored = false;
      this.log.warn('the session could not be un-archived in the Harness', {
        sessionId,
        error: String(error?.message ?? error),
      });
    }

    await this.groups?.clearArchived?.(conversationKey).catch(() => undefined);
    return successCard(
      '已恢复会话',
      (wasRetired ? '这个会话被本渠道归档过，现在恢复了。' : '已尝试把这个会话从归档里恢复。') +
        '\n群名保持不变。' +
        '\n直接发消息即可继续。' +
        (registryRestored ? '' : '\n（Harness 侧的归档状态没能改成功，稍后再试一次。）'),
    );
  },
};
