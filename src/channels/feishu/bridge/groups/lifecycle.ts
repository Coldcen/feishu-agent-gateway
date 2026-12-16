/**
 * Creating, joining and ending a session group.
 *
 * One of the families of `GroupManager`; see `lib/bridge/groups/tags.js` for why these are mixins rather
 * than free functions taking the manager.
 *
 * @module src/channels/feishu/bridge/groups/lifecycle
 */

import { composeGroupName, placeholderGroupName } from './names.js';
import { engineOfSession } from '../../../../engines/catalog.js';

/** Start the optional project decoration without making group creation wait for image generation. */
function scheduleProjectAvatar(manager: any, chatId: string, details: any) {
  const job = manager.startProjectAvatar?.(chatId, { ...details, automatic: true });
  void job?.promise?.catch(() => {});
}

/** Both ordinary and topic groups can be bound, and archived groups keep that association. */
function isGroupBound(manager: any, chatId: string) {
  const state = manager.state.groupState(chatId, 'group');
  return state === 'bound' || state === 'archived';
}

async function createDefaultBinding(manager: any, chatId: string, operatorId?: string) {
  let sessionId: string | undefined;
  try {
    const workspace = await manager.harness.startupWorkspace();
    if (!workspace) throw new Error('默认工作区未配置或不可用，请检查 defaultWorkspace。');
    const engine = manager.config.defaultEngine;
    const status = manager.ctx?.engineHub?.engineStatuses?.()?.[engine];
    if (status && !status.online) throw new Error(`默认引擎 ${engine} 未就绪，请检查 /env。`);
    if (isGroupBound(manager, chatId)) return { skipped: 'known' };
    if (manager.state.isTopicGroup(chatId)) {
      await manager.attachTopicGroup(chatId, { workspaceId: workspace.id, engine, byUserId: operatorId });
      return { autoBound: true, workspaceId: workspace.id };
    }
    const created = await manager.router.createDetached({ workspaceId: workspace.id, engine });
    sessionId = created.sessionId;
    await manager.attachToGroup(chatId, { sessionId, workspaceId: workspace.id, byUserId: operatorId });
    const sessionEngine = engineOfSession(sessionId);
    await manager.state.setEngine(chatId, sessionEngine);
    await manager.state.setEngineSession(chatId, sessionEngine, sessionId, workspace.id, workspace.path);
    manager.trail?.recordAlways?.('group.auto-bound', { chatId, sessionId, workspaceId: workspace.id, engine: sessionEngine });
    return { autoBound: true, sessionId };
  } catch (error) {
    // A manual bind may win while create is in flight. Never overwrite it or leave our unused
    // session in the drawer, and never offer a bind picker for a group that is already bound.
    if (sessionId && manager.state.sessionFor(chatId) !== sessionId) {
      await manager.harness.archiveSession(sessionId).catch((cleanupError) => {
        manager.log.warn('unused auto-bind session could not be archived', {
          chatId, sessionId, error: String(cleanupError?.message ?? cleanupError),
        });
      });
    }
    if (isGroupBound(manager, chatId)) return { skipped: 'known' };
    const autoBindError = String(error?.message ?? error);
    manager.log.warn('automatic group binding failed', { chatId, error: autoBindError });
    manager.trail?.recordFailure?.('group.auto-bind-failed', { chatId, error: autoBindError });
    return { autoBindError };
  }
}

export const lifecycleHandlers = {
  /**
   * Post the group's pinned header, and remember that it was sent.
   *
   * `headerSentAt` records that the group introduced itself, so creation and adoption paths do not
   * post duplicate headers.
   *
   * @returns {Promise<boolean>} Whether the card landed.
   */
  async sayHello(this: any, chatId, /** @type {{sessionId?: any, name?: any, workspaceId?: any}} */ { sessionId, name, workspaceId }: any = {}) {
    const record = this.state.groupFor(chatId);
    if (record?.createdByBot !== true || record.groupMessageType === 'thread') return false;
    if (typeof this.sendHeader !== 'function') return false;
    let sent = false;
    try {
      sent = (await this.sendHeader(chatId, { sessionId, name, workspaceId })) === true;
    } catch (error) {
      this.log.warn('the session-group header could not be posted', {
        chatId,
        error: String(error?.message ?? error),
      });
    }
    if (sent) await this.state.markGroup(chatId, { headerSentAt: this.now() });
    return sent;
  },
  /**
   * Record group configuration changes from Feishu.
   *
   * A user rename updates only `GroupRecord.groupName`. Group names and session titles are independent,
   * so this event never calls the Harness session rename API.
   *
   * @param {Record<string, any>} raw The platform event body.
   */
  async onChatUpdated(this: any, raw) {
    const chatId = raw?.chat_id ?? raw?.chatId ?? raw?.raw?.chat_id;
    if (!chatId) return { skipped: 'no-chat' };
    if (!this.state.groupFor(chatId)) return { skipped: 'unmanaged' };
    const before = raw?.before_change ?? {};
    const after = raw?.after_change ?? {};

    const patch: Record<string, any> = {};
    if (typeof after.group_message_type === 'string') patch.groupMessageType = after.group_message_type;
    if (typeof after.edit_permission === 'string') patch.editPermission = after.edit_permission;
    const name = typeof after.name === 'string' ? after.name : undefined;
    if (name && name !== before.name) patch.groupName = name;
    if (Object.keys(patch).length > 0) await this.state.markGroup(chatId, patch);

    if (!name || name === before.name) {
      this.trail?.record?.('group.updated-ignored', { chatId, why: name ? 'no-name-change' : 'no-name' });
      return { skipped: 'no-name-change' };
    }
    this.trail?.recordAlways?.('group.renamed-in-feishu', {
      chatId,
      from: typeof before.name === 'string' ? before.name : null,
      to: name,
    });
    return { updated: true, name };
  },
  /**
   * The bot was added to a group.
   *
   * **A group this channel created also fires this**, because the create call puts the bot in it — so
   * the first check is whether the chat is already bound. Only a chat nobody here made is a stranger,
   * and an invitation simply records that binding can begin when someone addresses the bot.
   *
   * `@larksuite/channel` normalizes `im.chat.member.bot.added_v1` into `{ chatId, operator: { openId }, botName, raw }`,
   * whereas direct callers and raw subscriptions pass `{ chat_id, name, i18n_names, operator_id }`.
   * Both shapes are accepted here.
   */
  async onBotAdded(this: any, raw) {
    const chatId = raw?.chatId ?? raw?.chat_id ?? raw?.raw?.chat_id;
    if (!chatId) return { skipped: 'no-chat' };
    if (this.inFlightProvisions?.size > 0) {
      await Promise.allSettled([...this.inFlightProvisions]);
    }
    if (isGroupBound(this, chatId)) return { skipped: 'known' };
    // Feishu can redeliver while the first handler is reading the group shape.
    this.inFlightInvitations ??= new Map();
    const pending = this.inFlightInvitations.get(chatId);
    if (pending) {
      await pending;
      return { skipped: 'duplicate' };
    }
    const rawEvent = raw?.raw ?? raw;
    const name =
      rawEvent?.name ??
      rawEvent?.i18n_names?.zh_cn ??
      rawEvent?.i18n_names?.en_us ??
      raw?.name ??
      raw?.botName;
    const operatorId =
      raw?.operator?.openId ??
      rawEvent?.operator_id?.open_id ??
      raw?.operator_id?.open_id;
    const job = this.noteInvitation(chatId, { name });
    this.inFlightInvitations.set(chatId, job);
    try {
      const invited = await job;
      return { invited, chatId, name, operatorId };
    } finally {
      this.inFlightInvitations.delete(chatId);
    }
  },
  /** The invited group's message form (`chat` or `thread`), read from Feishu; empty when unknown. */
  async readInvitedShape(this: any, chatId) {
    if (typeof this.openApi?.getChat !== 'function') return {};
    try {
      const chat = await this.openApi.getChat(chatId);
      const type = chat?.group_message_type;
      return type === 'thread' || type === 'chat' ? { groupMessageType: type } : {};
    } catch (error) {
      this.log.debug('could not read the invited group shape', { chatId, error: String(error?.message ?? error) });
      return {};
    }
  },
  /** Bind with the defaults on the first addressed message or an explicit 「一键绑定」. */
  async bindWithDefaults(this: any, chatId, { operatorId }: any = {}) {
    if (isGroupBound(this, chatId)) return { skipped: 'known' };
    const admins = this.members.adminsFor(chatId).ids;
    if (this.members.enforcesAdmins() && admins.length > 0 && !this.members.isAdmin(operatorId, chatId)) {
      return { autoBindError: '只有管理员可以自动绑定，请管理员发送 /bind。' };
    }
    this.inFlightDefaultBindings ??= new Map();
    const pending = this.inFlightDefaultBindings.get(chatId);
    if (pending) return pending;
    const job = createDefaultBinding(this, chatId, operatorId);
    this.inFlightDefaultBindings.set(chatId, job);
    try {
      return await job;
    } finally {
      this.inFlightDefaultBindings.delete(chatId);
    }
  },
  /**
   * The bot was removed from a group.
   *
   * The session is **not** archived — see {@link detach}. Someone tidying their chat list is not a
   * statement about the work, and a session retired because its group was tidied would take its history
   * out of the direct chat's drawer too.
   */
  async onBotRemoved(this: any, raw) {
    const chatId = raw?.chat_id ?? raw?.chatId ?? raw?.raw?.chat_id;
    if (!chatId) return { skipped: 'no-chat' };
    const record = this.state.groupFor(chatId);
    if (!record?.boundAt) return { skipped: 'unmanaged' };
    if (record.detachedAt) return { skipped: 'already-detached', chatId };
    await this.detach(chatId, { reason: 'removed' });
    return { detached: true, chatId };
  },
  /**
   * The group was disbanded — by `/q`, or by a person clicking 解散群 in Feishu. Both archive the
   * session; this is the half that learns about it from the platform.
   *
   * That is the user's decision recorded in the plan: archiving a session keeps its group (marked
   * 「已归档」), while disbanding the group is someone saying "I am done with this conversation". The
   * Harness has no session deletion, so archiving is the strongest true statement available.
   *
   * **The event is the slow half of one path, not a path of its own.** `/q` disbands the chat itself
   * and then the platform tells us so; a person clicking 解散群 in Feishu's own UI reaches this without
   * any command having run. Both must land in the same state, so both call {@link disband} — this
   * handler passing the two things that are true only here: the chat is already gone, and an archive
   * that fails must not turn into an exception thrown at an event handler with nothing to report to.
   */
  async onChatDisbanded(this: any, raw) {
    const chatId = raw?.chat_id ?? raw?.chatId ?? raw?.raw?.chat_id;
    if (!chatId) return { skipped: 'no-chat' };
    // **`/q` already did this.** The command disbands the chat itself and detaches, and the platform
    // then delivers the very event this handler exists for. Running the archive a second time would
    // add nothing but a line in the trail claiming the session could not be archived — a false failure
    // on the normal path, which is worse than no line at all.
    const record = this.state.groupFor(chatId);
    if (record?.detachedAt && record?.detachedReason === 'disbanded') {
      return { skipped: 'already-detached', chatId };
    }
    const { archived, sessionId } = await this.disband(chatId, {
      reason: 'disbanded',
      gone: true,
      tolerant: true,
    });
    return { archived: Boolean(sessionId) && archived, chatId };
  },
  /**
   * End one session group: archive the session, then destroy the chat.
   *
   * **The order is the design.** Two facts have to become true and they fail differently. Archiving is
   * reversible and can be refused — the Harness declines to archive a session with work in flight — so
   * it goes first, and when it fails the caller is told while the group is still standing and the
   * reader can still act on the reason (`/stop`). Disbanding is irreversible and cannot fail for a
   * reason the reader could do anything about. Doing it the other way round is how a session ends up
   * outliving its group with the failure discovered after the chat it should have been reported in has
   * been destroyed.
   *
   * @param {string} chatId
   * @param {object} [options]
   * @param {string} [options.reason] Audit label for the detachment: `command` / `disbanded` / `orphaned`.
   * @param {boolean} [options.gone] The chat is already gone (the platform said so): skip the call.
   * @param {boolean} [options.tolerant] Report an archive failure instead of throwing. Only for the
   *   event path, which has nobody to throw at.
   * @returns {Promise<{archived: boolean, chatId: string, sessionId?: string}>}
   */
  async disband(this: any, chatId, { reason = 'command', gone = false, tolerant = false }: any = {}) {
    if (!chatId) return { archived: false, chatId };
    const record = this.state.groupFor(chatId) ?? {};
    // The live binding first, then the id remembered past it: an archived group has no binding, and
    // that is exactly the state a second `/q` (or a replayed event) arrives in.
    const sessionId = this.state.sessionFor(chatId) ?? record.sessionId;

    let archived = false;
    if (sessionId) {
      try {
        // **The call that can refuse goes first, and nothing is written before it.** The Harness
        // declines to archive a session with work in flight; marking the session retired in this
        // channel's own set first would leave the group refusing messages (`groupState` reads that set)
        // after a `/q` that reported failure and changed nothing. Absent adapters are a no-op, not a
        // failure: a deployment with no Harness still retires the session in this channel's own set.
        await this.harness.archiveSession?.(sessionId);
        await this.state.markArchived?.(sessionId);
        archived = true;
      } catch (error) {
        const why = String(error?.message ?? error);
        // **The reason travels with the record.** `/doctor`'s 最近异常 row prints this entry, and a
        // failure whose only facts are *which* chat and session it happened to is indistinguishable from
        // every other one; the log line that carried the cause scrolls away, the trail does not.
        this.trail?.recordFailure?.('group.disband-archive-failed', { chatId, sessionId, error: why });
        if (!tolerant) throw error;
        this.log.warn('the disbanded group’s session could not be archived', {
          chatId,
          sessionId,
          error: why,
        });
      }
    }

    if (!gone) {
      try {
        // Absent only on a deployment with no OpenAPI client, where no group was ever created either.
        await this.openApi?.disbandChat?.(chatId);
      } catch (error) {
        // `232006 invalid chat_id` means somebody else got there first — the postcondition holds, and
        // treating it as a failure would leave this channel believing in a group Feishu no longer has.
        const alreadyGone = Number(error?.code) === 232006;
        if (!alreadyGone) {
          this.trail?.recordFailure?.('group.disband-failed', {
            chatId,
            reason,
            code: error?.code ?? null,
          });
          throw error;
        }
      }
    }

    if (this.state.groupFor(chatId)) await this.detach(chatId, { reason: 'disbanded' });
    return { archived, chatId, sessionId };
  },
  /**
   * Give a session its own group, or adopt the one it already has.
   *
   * **Idempotent by construction, not by convention**: the session id travels as the create call's
   * `uuid`, so a retry after a timeout adopts the group Feishu already made instead of creating a
   * second one, and the reverse lookup catches the case where the first attempt succeeded and only the
   * bind was lost.
   *
   * `owner_id` is deliberately not sent, so the bot becomes the group owner. This keeps lifecycle and
   * membership management predictable without requiring a human promotion.
   *
   * @param {object} input
   * @param {string} input.sessionId
   * @param {string} [input.groupName] Explicit initial group name chosen by the user.
   * @param {string} [input.workspaceId]
   * @param {string} [input.workspaceTitle] Shown in the placeholder name and project avatar context.
   * @param {string} [input.workspacePath] Read-only project source for the generated avatar.
   * @param {string} [input.inviterId] The open id that asked for the group; invited as well.
   * @param {string} [input.reason] Caller-supplied trail label; defaults to `manual`.
   * @param {string} [input.uuid] The create call's idempotency key; defaults to the session id.
   * @param {boolean} [input.allowEmptyMembers] Create even with nobody to invite (the tests' fixture).
   * @param {boolean} [input.roster] `false` invites only `inviterId`, not the administration list.
   * @returns {Promise<{chatId: string, appLink: string, created: boolean, name: string, workspaceId?: string}>}
   */
  async provision(this: any, { sessionId, groupName, workspaceId, workspaceTitle, workspacePath, inviterId, reason = 'manual', uuid, allowEmptyMembers = false, roster = true }: any) {
    if (!sessionId) throw new Error('a group needs a session id');
    const adopted = this.state.chatForSession(sessionId);
    if (adopted) {
      // A retry may know the workspace even when the first successful call did not. Fill that durable
      // association before returning the existing group.
      if (workspaceId && !this.record(adopted)?.workspaceId) {
        await this.state.markGroup(adopted, { workspaceId });
      }
      scheduleProjectAvatar(this, adopted, {
        sessionId,
        workspaceId,
        workspaceTitle,
        workspacePath,
      });
      return {
        chatId: adopted,
        appLink: this.appLink(adopted),
        created: false,
        name: this.record(adopted)?.groupName,
        workspaceId,
      };
    }

    const attendees: any[] = [
      ...new Set<any>([...(inviterId ? [inviterId] : []), ...(roster === false ? [] : this.members.ids())]),
    ];
    // **A group with nobody in it is not a group.** It is invisible in every member's chat list, and the
    // AppLink that is supposed to open it does nothing because the platform only opens a chat the reader
    // has already joined. Creating one costs a real chat slot in the tenant and delivers nothing.
    //
    // Callers with a person at hand pass `inviterId`; programmatic callers may use the configured roster.
    if (attendees.length === 0 && allowEmptyMembers !== true) {
      throw new Error(
        '建群至少要拉一个人：只有机器人的群你在聊天列表里看不到，卡片里的「打开群」也打不开。\n' +
          '先设置插件设置里的「默认参与人」（系统管理员在 WebUI 配置），或者从私聊里用 /new 群名 建群。',
      );
    }
    const name = groupName
      ? composeGroupName(groupName, this.prefix)
      : placeholderGroupName({ prefix: this.prefix, workspaceTitle });

    if (!this.inFlightProvisions) this.inFlightProvisions = new Set<any>();
    let resolveInFlight: (...args: any[]) => void = () => {};
    const inFlight = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    this.inFlightProvisions.add(inFlight);
    let created;
    let chatId;
    try {
      created = await this.openApi.createChat({
        name,
        userIds: attendees,
        // **One session id is not enough after a rehome.** The platform dedups on `uuid` + owner for ten
        // hours, so asking with the bare session id after the previous group went away would hand back
        // the dead group. The detachment timestamp is what makes the second attempt a different request.
        uuid: uuid ?? this.freshUuid(sessionId),
        // A session group is a *message* group. The topic form exists and is supported, but a session is
        // one conversation, not many — and the message form keeps every card, quote and link behaving the
        // way this channel already sends them.
        groupMessageType: 'chat',
      });
      chatId = created.chatId;

      await this.state.bind(chatId, sessionId, { workspaceId });
      this.router?.rememberBinding?.(sessionId, chatId);
      await this.state.markGroup(chatId, {
        workspaceId,
        // **The association outlives the binding.** A retirement deletes the binding in `chats`, and every
        // group-side sweep used to find its session through exactly that — so an archived session's group
        // went invisible and kept a name that said it was live. See `GroupRecord.sessionId`.
        sessionId,
        groupName: created.name ?? name,
        boundAt: this.now(),
        ...(inviterId ? { boundBy: inviterId } : {}),
        // A group created here is bound from birth; the ceremony is for groups this channel did not make.
        pendingBindAt: null,
        createdByBot: true,
        detachedAt: null,
        detachedReason: null,
      });
    } finally {
      resolveInFlight();
      this.inFlightProvisions.delete(inFlight);
    }
    this.log.info('session group provisioned', { chatId, sessionId, workspaceId, invited: attendees.length, reason });
    this.trail?.recordAlways?.('group.provisioned', { chatId, sessionId, reason, invited: attendees.length });
    scheduleProjectAvatar(this, chatId, {
      sessionId,
      workspaceId,
      workspaceTitle,
      workspacePath,
    });
    // **Speak once, before anything else.** The header is what turns a just-created, mute group into a
    // place with a pinned description — and, practically, what makes it surface for the people who were
    // added to it. Best effort: a group without a header is better than no group.
    // Best effort, and only when the deployment turned the feature on: `tagGroup` swallows its own
    // failures, because a missing tag scope must never cost a session group.
    await Promise.all([
      this.sayHello(chatId, { sessionId, name: created.name ?? name, workspaceId }),
      this.tagGroup(chatId),
    ]);
    return { chatId, appLink: this.appLink(chatId), created: true, name: created.name ?? name };
  },
  /**
   * Bind an existing group to a session — the bind ceremony's commit, and the rehome path.
   *
   * The **1:1 invariant** is enforced here rather than in the caller: a session that already has a
   * group, or a group that already has a session, is refused with the reason. Both halves matter.
   *
   * @param {string} chatId
   * @param {{sessionId: string, workspaceId?: string, byUserId?: string, replace?: boolean}} input
   *   `replace` lets a group already bound to another session take this one — the confirmed `/rebind`.
   */
  /**
   * Bind a topic-mode group to a workspace (and engine), with no session of its own.
   *
   * Each topic becomes a session the first time it speaks, created in this workspace. Nothing is
   * posted: in a topic group a top-level message would open a topic of its own.
   */
  async attachTopicGroup(this: any, chatId, { workspaceId, engine, byUserId }: any) {
    if (!chatId || !workspaceId) throw new Error('a topic group needs a workspace');
    await this.state.setWorkspace?.(chatId, workspaceId);
    if (engine) await this.state.setEngine?.(chatId, engine);
    await this.state.markGroup(chatId, {
      workspaceId,
      boundAt: this.now(),
      ...(byUserId ? { boundBy: byUserId } : {}),
      pendingBindAt: null,
      detachedAt: null,
      detachedReason: null,
    });
    this.log.info('topic group bound to a workspace', { chatId, workspaceId, byUserId });
    this.trail?.recordAlways?.('group.topic-bound', { chatId, workspaceId, byUserId });
    return { chatId, workspaceId };
  },
  async attachToGroup(this: any, chatId, { sessionId, workspaceId, byUserId, replace = false, resumeExisting }: any) {
    if (!chatId || !sessionId) throw new Error('binding needs both a chat and a session');
    const otherGroup = this.state.chatForSession(sessionId);
    if (otherGroup && otherGroup !== chatId) {
      throw new Error(`这个会话已经有一个群了（${otherGroup}）。一个会话只能对应一个群。`);
    }
    const bound = this.state.sessionFor(chatId);
    if (bound && bound !== sessionId && replace !== true) {
      throw new Error('这个群已经绑定了一个会话。要换会话，请用 /bind -r（会二次确认）。');
    }
    await this.state.bind(chatId, sessionId, { workspaceId, resumeExisting });
    this.router?.rememberBinding?.(sessionId, chatId);
    await this.state.markGroup(chatId, {
      workspaceId,
      // Kept past the binding, for the same reason `provision` keeps it: the archive sweep must still
      // be able to ask "is this group's session gone?" after the binding itself has been released.
      sessionId,
      boundAt: this.now(),
      ...(byUserId ? { boundBy: byUserId } : {}),
      pendingBindAt: null,
      detachedAt: null,
      detachedReason: null,
    });
    this.log.info('group bound to a session', { chatId, sessionId, byUserId });
    this.trail?.recordAlways?.('group.bound', { chatId, sessionId, byUserId });
    const record = this.state.groupFor(chatId);
    // Tags follow group ownership, which `tagGroup` reads from Feishu; the header stays with groups
    // this gateway created.
    await Promise.all([
      record?.createdByBot === true && !record.headerSentAt
        ? this.sayHello(chatId, { sessionId, name: record.groupName, workspaceId })
        : undefined,
      this.tagGroup?.(chatId),
    ]);
    return { chatId, sessionId };
  },
  /**
   * The group went away: disbanded, or the bot was removed.
   *
   * **The session is not archived.** The group was one way of talking to it, not the session itself,
   * and archiving here would silently retire work because someone tidied their chat list. What is
   * recorded is the positive fact that the group is gone, so a later message in a re-created group can
   * tell "never bound" from "was bound, came back".
   */
  async detach(this: any, chatId, { reason = 'unknown' }: any = {}) {
    const existing = this.state.groupFor(chatId);
    const alreadyDetached = Boolean(existing?.detachedAt);
    const sessionId = this.state.sessionFor(chatId) ?? existing?.detachedSession ?? existing?.sessionId;
    await this.state.markGroup(chatId, {
      detachedAt: existing?.detachedAt ?? this.now(),
      pendingBindAt: null,
      detachedReason: reason,
      // Recorded **before** the binding goes, so a rehome can tell that this session's previous `uuid`
      // is spent (`freshUuid`).
      ...(sessionId ? { detachedSession: sessionId } : {}),
    });
    await this.state.unbind(chatId);
    // **A detached group takes its per-chat grants with it.** `/add-admin` authority is scoped to a
    // session group; once the group is not one any more, the row is a roster nothing can look up.
    await this.state.clearTempAdmins?.(chatId);
    if (!alreadyDetached || existing?.detachedReason !== reason) {
      this.log.info('session group detached', { chatId, sessionId, reason });
      this.trail?.recordAlways?.('group.detached', { chatId, sessionId, reason });
    }
  },
  /**
   * Whether this channel created the group, which is the only kind `/q` may disband.
   *
   * A group the bot was merely added to is somebody's room: disbanding it would destroy a shared chat
   * and its history because one person wanted the session to end. Older records lack creation
   * metadata. For /q, a missing owner_id on a group indicates bot ownership. It does not identify
   * the bot that created the group, so only a human owner can settle the persisted origin here.
   *
   * @returns {Promise<'bot'|'shared'>}
   */
  async groupOrigin(this: any, chatId) {
    const record = this.state.groupFor(chatId) ?? {};
    if (record.createdByBot === true) return 'bot';
    if (record.createdByBot === false) return 'shared';
    if (typeof this.openApi?.getChat !== 'function') return 'shared';
    try {
      const chat = await this.openApi.getChat(chatId);
      const botOwned = Boolean(chat) && !chat.owner_id && chat.chat_mode !== 'p2p';
      if (chat?.owner_id) await this.state.markGroup(chatId, { createdByBot: false });
      return botOwned ? 'bot' : 'shared';
    } catch (error) {
      this.log.debug('could not read who owns the group; treating it as shared', {
        chatId,
        error: String(error?.message ?? error),
      });
      return 'shared';
    }
  },
  /**
   * End this group's session and keep the group: archive the session, release the binding.
   *
   * The `/q` for a shared group, and the default `/q` for every group. Same archive-first order as
   * `disband`, for the same reason: the call that can refuse runs before anything is written.
   */
  async releaseGroup(this: any, chatId) {
    const record = this.state.groupFor(chatId) ?? {};
    const sessionId = this.state.sessionFor(chatId) ?? record.sessionId;
    if (sessionId) {
      await this.harness.archiveSession?.(sessionId);
      await this.state.markArchived?.(sessionId);
    }
    // **Not `detach`.** That records the group as gone and drops its temporary administrators; this
    // group is still standing, keeps its people, and is offered the bind ceremony again.
    await this.state.unbind(chatId);
    // `boundAt` cleared: the archive sweep and `/workspace` treat a group with it as a live session
    // group. `sessionId` stays, as everywhere else, so the group still knows what it once held.
    await this.state.markGroup(chatId, { pendingBindAt: this.now(), detachedAt: null, boundAt: null, archivedAt: null });
    this.log.info('session group released; the group stays', { chatId, sessionId });
    this.trail?.recordAlways?.('group.released', { chatId, sessionId });
    return { chatId, sessionId };
  },
  /** The bot was added to a group this channel does not manage: it owes a bind ceremony. */
  async noteInvitation(this: any, chatId, /** @type {{name?: any}} */ { name }: any = {}) {
    const record = this.state.groupFor(chatId);
    if (isGroupBound(this, chatId) || (record?.pendingBindAt && !record.detachedAt)) return false;
    // A group someone brought the bot into is theirs: its name and avatar are left alone
    // (`createdByBot: false` keeps the automatic avatar off), and its message form decides whether each
    // topic is a conversation of its own. One round trip, once per invitation.
    const shape = record?.createdByBot === true ? {} : await this.readInvitedShape(chatId);
    // An invitation can arrive alongside the first message or a manual binding while getChat runs.
    const latest = this.state.groupFor(chatId);
    if (isGroupBound(this, chatId) || (latest?.pendingBindAt && !latest.detachedAt)) return false;
    const shared = latest?.createdByBot !== true;
    // Both store setters update memory immediately. Apply the reply mode alongside the invitation
    // so unrelated chatter arriving during the disk flush cannot trigger a first-message bind.
    await Promise.all([
      shared && !this.state.replyModeFor?.(chatId) ? this.state.setReplyMode?.(chatId, 'mention') : undefined,
      this.state.markGroup(chatId, {
        pendingBindAt: this.now(),
        detachedAt: null,
        ...(name ? { groupName: name } : {}),
        ...(shared ? { createdByBot: false, ...shape } : {}),
      }),
    ]);
    this.log.info('the bot was added to a group; a bind ceremony is owed', { chatId, name });
    this.trail?.recordAlways?.('group.invited', { chatId, name });
    return true;
  },
};
