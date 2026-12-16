/**
 * Who may drive a session group, and who gets invited to it.
 *
 * Two jobs that look separate and are not: the **invite list** of every group this channel creates, and
 * the **admission list** for prompts and commands inside those groups. They are the same people because
 * the alternative is a group where the only person who can ask the agent anything is not in the group
 * — and because a second list would be a second thing to keep in sync with no source of truth.
 *
 * The list itself has the same shape as `skillsHidden`: the configured `defaultMembers` is the default,
 * and `/member` writes an explicit decision beside the bindings. `undefined` means "follow the
 * configuration"; an array — including an empty one — is a decision.
 *
 * **Since `/add-admin` there are two lists, and the chat id is the only thing that tells them apart.**
 * The installation-wide list answers "who runs this deployment" and is configured in the WebUI. The
 * per-chat table (`state.tempAdmins`) answers "who was vouched for inside *this* group" and is granted
 * from the group itself. A temporary grant must never leak into the global list, or one group's
 * administrator becomes every group's — see {@link MemberDirectory#addTemp}.
 *
 * **Identifiers are open ids.** An open id is what every Feishu event already carries (`senderId`,
 * `mentions[].openId`, a chat roster), so the whole feature works without the contact-directory scope
 * and its review. Resolving an email or a bare name would mean `contact:user.id:readonly` plus an
 * approved data scope, which is why that path is deliberately absent rather than half-built.
 *
 * @module src/channels/feishu/bridge/session/members
 */

/** See the module note: this is the shape every Feishu event speaks. */
const OPEN_ID = /^ou_[A-Za-z0-9_-]{4,}$/;

/**
 * Turn whatever the configuration holds into a usable list.
 *
 * A configured value is typed by a human, so it may carry whitespace, a duplicate, or a value in the
 * wrong space entirely. Dropping the unusable ones is right, but it must be *visible*: the reasons are
 * returned so `/member list` and the bind card can say which entry is being ignored and why, instead
 * of silently admitting nobody.
 *
 * @param {unknown} raw
 * @returns {{ids: string[], rejected: string[]}}
 */
function normalizeMemberList(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' && raw.trim() ? raw.split(',') : [];
  const ids: any[] = [];
  const rejected: any[] = [];
  for (const item of list) {
    const value = typeof item === 'string' ? item.trim() : '';
    if (!value) continue;
    if (OPEN_ID.test(value)) {
      if (!ids.includes(value)) ids.push(value);
      continue;
    }
    if (!rejected.includes(value)) rejected.push(value);
  }
  return { ids, rejected };
}

export class MemberDirectory {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {ReturnType<import('../../../../shared/config.js').resolveConfig>} options.config
   * @param {Record<string, any>} options.state The channel store (see `lib/store.js`).
   * @param {{info: Function, warn: Function, debug: Function}} options.log
   */
  constructor({ config, state, log }: any) {
    this.config = config;
    this.state = state;
    this.log = log;
  }

  /** The effective list, and what the configuration got wrong. */
  current() {
    const ownerId =
      typeof this.config?.boundOwnerOpenId === 'string' && OPEN_ID.test(this.config.boundOwnerOpenId.trim())
        ? this.config.boundOwnerOpenId.trim()
        : undefined;
    const override = this.state.admins?.();
    if (override !== undefined) {
      const merged = ownerId && !override.includes(ownerId) ? [ownerId, ...override] : override;
      return { ids: merged, rejected: [], source: 'command' };
    }
    const { ids, rejected } = normalizeMemberList(this.config.defaultMembers);
    const merged = ownerId && !ids.includes(ownerId) ? [ownerId, ...ids] : ids;
    return { ids: merged, rejected, source: 'config' };
  }

  /** Just the ids, for the hot path. */
  ids() {
    return this.current().ids;
  }

  /**
   * Whether `senderId` is a system administrator (bound owner or global `defaultMembers`).
   *
   * Unlike {@link isAdmin}, this never includes per-chat temporary administrators (`tempAdmins`).
   * Used for owner-only acts: P2P admission, disbanding a group (`/q`), system updates (`/update`),
   * global default engine settings, and operating someone else's control panel card.
   *
   * @param {string | undefined} senderId
   */
  isSystemAdmin(senderId) {
    if (!senderId) return false;
    return this.ids().includes(senderId);
  }

  /** Whether any system administrator is configured on this deployment. */
  hasSystemAdmins() {
    return this.ids().length > 0;
  }

  /** The temporary administrators granted inside one chat. Empty when the chat has none. */
  tempFor(chatId) {
    return chatId ? this.state.tempAdmins?.(chatId) ?? [] : [];
  }

  /**
   * Whether one sender may drive a session group.
   *
   * **Two lists, one answer, and the chat id is what keeps them apart.** The configured
   * `defaultMembers` (or the `/member` override) is installation-wide; `/add-admin` grants are scoped
   * to the chat they were made in. A caller that omits `chatId` deliberately asks only the global
   * question — which is the shape every caller had before per-chat grants existed.
   *
   * @param {string} senderId
   * @param {string} [chatId] Include this chat's temporary administrators.
   */
  isAdmin(senderId, chatId) {
    if (!senderId) return false;
    if (this.ids().includes(senderId)) return true;
    return Boolean(chatId) && this.tempFor(chatId).includes(senderId);
  }

  /** Whether this id is a temporary administrator of this chat specifically. */
  isTempAdmin(chatId, id) {
    return Boolean(chatId) && Boolean(id) && this.tempFor(chatId).includes(id);
  }

  /**
   * The effective administrators of one chat, split by where they came from.
   *
   * The split is the renderer's, not the gate's: `/admin list` has to say *why* someone is in it,
   * because "remove" only works on the half this channel owns and the other half lives in the WebUI.
   */
  adminsFor(chatId) {
    const global = this.current();
    const temp = this.tempFor(chatId);
    return { global, temp, ids: [...new Set<any>([...global.ids, ...temp])] };
  }

  /**
   * Grant one id temporary administration of one chat.
   *
   * **Never writes the installation-wide list.** That separation is the feature: the global list is
   * the WebUI's, and a command run inside one group must not promote someone into every other group.
   */
  async addTemp(chatId, id) {
    return this.state.addTempAdmin(chatId, id);
  }

  /** Revoke one temporary grant. Returns the list now in force. */
  async removeTemp(chatId, id) {
    return this.state.removeTempAdmin(chatId, id);
  }

  /**
   * Whether group messages must come from an admin at all.
   *
   * `adminsOnlyInGroups: false` turns the gate off without emptying the list — the list still decides
   * who is invited, which is the half that has nothing to do with permissions.
   */
  enforcesAdmins() {
    return this.config.adminsOnlyInGroups !== false;
  }

  /** Add one id (already resolved). Returns the list that is now in force. */
  async add(id) {
    if (!OPEN_ID.test(String(id ?? ''))) throw new Error(`not an open id: ${String(id)}`);
    const { ids } = this.current();
    if (ids.includes(id)) return ids;
    const next: any[] = [...ids, id];
    await this.state.setAdmins(next);
    this.log.info('an admin was added', { id, total: next.length });
    return next;
  }

  /** Remove one id. Returns the list that is now in force. */
  async remove(id) {
    const { ids } = this.current();
    const next = ids.filter((candidate) => candidate !== id);
    if (next.length === ids.length) return ids;
    await this.state.setAdmins(next);
    this.log.info('an admin was removed', { id, total: next.length });
    return next;
  }

  /**
   * Resolve one typed token to an open id.
   *
   * Three spellings, in the order a person actually uses them: the id itself (pasted from somewhere),
   * `@someone` from the message being answered, and a bare name that matches one of that message's
   * mentions. **Nothing is guessed.** A name that matches no mention is refused with the reason and the
   * way to fix it, because the alternative — admitting a different person with a similar name — is a
   * permission decision made by string similarity.
   *
   * @param {string} input
   * @param {{mentions?: Array<{openId?: string, name?: string}>}} [context]
   * @returns {{id: string, name?: string} | {why: string}}
   */
  resolve(input, /** @type {{mentions?: any, senderId?: any}} */ { mentions = [], senderId }: any = {}) {
    const token = String(input ?? '').trim();
    if (!token) return { why: '用法：/admin -add @某人、/admin -remove @某人，或直接填 ou_ 开头的 open_id。' };
    if (OPEN_ID.test(token)) return { id: token };

    // **`me` is the one identifier nobody has to look up.** The sender's own open id is already on the
    // message being answered, and the situation where it matters most is a deployment with an empty
    // administration list — where the person setting it up is exactly the person who cannot see the groups
    // that were created without them.
    if (/^(me|我|自己|本人)$/i.test(token)) {
      return senderId
        ? { id: senderId, name: '你' }
        : { why: '这条消息没有带发送者信息，无法解析「me」；请直接填 ou_ 开头的 open_id。' };
    }

    const wanted = token.replace(/^@/, '').trim();
    const candidates = Array.isArray(mentions) ? mentions.filter((mention) => mention?.openId) : [];
    const hit =
      candidates.find((mention) => mention.name && mention.name === wanted) ??
      (candidates.length === 1 && (token.startsWith('@') || wanted === '') ? candidates[0] : undefined);
    if (hit) return { id: hit.openId, ...(hit.name ? { name: hit.name } : {}) };

    if (candidates.length > 0) {
      const names = candidates.map((mention) => mention.name).filter(Boolean);
      return {
        why: `没认出「${token}」。这条消息里 @ 到的人只有：${names.join('、') || '（无）'}。请直接 @ 要添加的人再发一次。`,
      };
    }
    return {
      why:
        `没认出「${token}」。\n` +
        '两种做法：在群里 @ 一下要授权的人再发 `/admin -add @某人`；或者直接填 open_id（`ou_` 开头）。\n' +
        '（按邮箱或姓名从通讯录解析需要额外的通讯录权限，本渠道没有申请。）',
    };
  }
}