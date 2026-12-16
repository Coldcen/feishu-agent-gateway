/**
 * Chats and their members.
 *
 * One family of `FeishuOpenApi`; see `./core.ts` for why these are mixins rather than free
 * functions taking the client.
 *
 * @module src/channels/feishu/client/open-api/chats
 */

import { FeishuApiError } from './errors.js';

export const chatsMethods = {
  /**
   * Create a group chat.
   *
   * @param {object} input
   * @param {string} [input.name] Group name. Suggested ≤60 characters; a public group needs ≥2.
   * @param {string} [input.description]
   * @param {string[]} [input.userIds] Who to invite — **without one, nobody but the bot can see the
   *   group**, and an AppLink into it will not open for them.
   * @param {string[]} [input.botIds]
   * @param {string} [input.avatarKey] An `image_type: 'avatar'` key for a pre-generated project identity.
   * @param {string} [input.uuid] Idempotency key; pass the session id.
   * @param {'chat'|'thread'} [input.groupMessageType] `thread` makes it a 话题形式群.
   * @param {'private'|'public'} [input.chatType]
   * @param {'open_id'|'union_id'|'user_id'} [input.userIdType]
   * @returns {Promise<{chatId: string, name?: string, groupMessageType?: string, editPermission?: string}>}
   */
  async createChat(this: any, {
    name,
    description,
    userIds = [],
    botIds = [],
    avatarKey,
    uuid,
    groupMessageType = 'chat',
    chatType = 'private',
    userIdType = 'open_id',
  }: any = {}) {
    const query = new URLSearchParams({ user_id_type: userIdType });
    if (uuid) query.set('uuid', uuid);
    const json = await this.request('POST', `/open-apis/im/v1/chats?${query}`, {
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      ...(userIds.length > 0 ? { user_id_list: userIds } : {}),
      ...(botIds.length > 0 ? { bot_id_list: botIds } : {}),
      ...(avatarKey ? { avatar: avatarKey } : {}),
      group_message_type: groupMessageType,
      chat_type: chatType,
    });
    const chatId = json?.data?.chat_id;
    if (!chatId) throw new FeishuApiError('create chat returned no chat id', { code: 'bad_response' });
    return {
      chatId,
      ...(json.data.name ? { name: json.data.name } : {}),
      ...(json.data.group_message_type ? { groupMessageType: json.data.group_message_type } : {}),
      ...(json.data.edit_permission ? { editPermission: json.data.edit_permission } : {}),
    };
  },
  /**
   * Update a group's information.
   *
   * Only `chat_mode=group` chats accept this call, which is the reason the channel creates
   * `group_message_type: thread` groups rather than `chat_mode: topic` ones: the latter cannot even be
   * renamed. Unset fields are left alone by the API, so the caller sends only what it means to change.
   *
   * @param {string} chatId
   * @param {{name?: string, description?: string, avatar?: string, editPermission?: 'only_owner'|'all_members',
   *   groupMessageType?: 'chat'|'thread', ownerId?: string}} patch
   */
  async updateChat(this: any, chatId, patch: any = {}) {
    if (!chatId) throw new FeishuApiError('missing chat id', { code: 'bad_request' });
    const body = {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
      ...(patch.editPermission !== undefined ? { edit_permission: patch.editPermission } : {}),
      ...(patch.groupMessageType !== undefined ? { group_message_type: patch.groupMessageType } : {}),
      ...(patch.ownerId !== undefined ? { owner_id: patch.ownerId } : {}),
    };
    const json = await this.request('PUT', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, body);
    return json?.data ?? {};
  },
  /**
   * One group's information.
   *
   * Read before the first rename rather than after a failure: `edit_permission` says whether *any*
   * member may edit group information, which is the one case where a bot that is neither owner nor
   * admin can still rename. It is also how a caller learns a chat is not a `group`-mode chat at all.
   *
   * @param {string} chatId
   * @returns {Promise<Record<string, any>>}
   */
  async getChat(this: any, chatId) {
    if (!chatId) throw new FeishuApiError('missing chat id', { code: 'bad_request' });
    const json = await this.request('GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    return json?.data ?? {};
  },
  /**
   * List group chats that the bot is currently a member of (`GET /open-apis/im/v1/chats`).
   *
   * Used to recover existing tenant tag IDs (`402 duplicate name in tenant`) from historical groups
   * when local `state.json` was reset or migrated.
   *
   * @param {{pageSize?: number, maxPages?: number}} [options]
   * @returns {Promise<Array<{chatId: string, name?: string}>>}
   */
  async listChats(this: any, { pageSize = 100, maxPages = 50 }: any = {}) {
    const items: any[] = [];
    const seen = new Set<any>();
    const seenTokens = new Set<string>();
    let pageToken;
    for (let page = 0; ; page += 1) {
      if (page >= maxPages) {
        // Say so: a silent cut leaves the older groups' tags unrecoverable with nothing in the log.
        this.log?.warn?.('listChats stopped at the page limit; later groups were not read', {
          pages: maxPages,
          chats: items.length,
        });
        break;
      }
      const query = new URLSearchParams({
        page_size: String(pageSize),
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      const json = await this.request('GET', `/open-apis/im/v1/chats?${query}`);
      for (const item of json?.data?.items ?? []) {
        const chatId = item?.chat_id;
        if (typeof chatId !== 'string' || !chatId || seen.has(chatId)) continue;
        seen.add(chatId);
        items.push({
          chatId,
          ...(typeof item?.name === 'string' ? { name: item.name } : {}),
        });
      }
      const next = json?.data?.page_token;
      if (json?.data?.has_more !== true || !next || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    }
    return items;
  },
  /**
   * Disband a group.
   *
   * **The only irreversible call in this module.** Feishu destroys the chat and its history: the
   * vendor's own note is 「通过 API 解散群组后，群聊天记录将不会保存」. Nothing here can undo it, so
   * the caller owns the confirmation — this method answers "did Feishu accept it", nothing more.
   *
   * Tenant credentials are enough because **the creating bot is the group owner**: `createChat`
   * deliberately omits `owner_id`. A group this channel did not create is a different matter — the
   * bot is a member there, not an owner, and Feishu refuses (the caller gets `232002`).
   *
   * @param {string} chatId
   * @returns {Promise<Record<string, any>>}
   */
  async disbandChat(this: any, chatId) {
    if (!chatId) throw new FeishuApiError('missing chat id', { code: 'bad_request' });
    const json = await this.request('DELETE', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    return json?.data ?? {};
  },
  /**
   * The members of one group, as membership only — no names, no profile.
   *
   * Two callers, and they ask different questions. A card asks **can the person this is drawn for
   * actually open the group?** — an AppLink is inert for anyone who has left the chat, so a
   * 「打开群聊」 offered to a non-member is a button that does nothing, which is the whole of the
   * report 「点了没反应」. The orphan sweep asks **is anyone still in here at all?** — and for that
   * the *kind* of each member matters, because the bot is a member of its own groups and a roster
   * that counts it would answer "yes, someone is here" about an empty room.
   *
   * `member_id_type` is therefore reported rather than dropped. **Only `app_id` is read as a bot.**
   * Every other value, and every absent one, is left for the caller to judge: the sweep's safe
   * failure is to believe a person is present (and keep a group that should have gone), never to
   * believe the room is empty (and destroy a chat someone was using), so an id it cannot classify
   * must not be classified as a bot here.
   *
   * `page_size` at the API's cap keeps this to one call for any group a session could plausibly
   * have; the page walk is a guard, not the normal path.
   *
   * @param {string} chatId
   * @param {{pageSize?: number, maxPages?: number}} [options]
   * @returns {Promise<Array<{id: string, idType?: string}>>} Throws on failure, so the caller can
   *   tell "not a member" from "could not ask".
   */
  async listChatMembers(this: any, chatId, { pageSize = 100, maxPages = 5 }: any = {}) {
    if (!chatId) throw new FeishuApiError('missing chat id', { code: 'bad_request' });
    const members: any[] = [];
    let pageToken;
    for (let page = 0; page < maxPages; page += 1) {
      const query = new URLSearchParams({
        member_id_type: 'open_id',
        page_size: String(pageSize),
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      const json = await this.request(
        'GET',
        `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?${query}`,
      );
      for (const item of json?.data?.items ?? []) {
        const id = item?.member_id ?? item?.open_id;
        if (typeof id !== 'string' || !id) continue;
        members.push({
          id,
          ...(typeof item?.member_id_type === 'string' ? { idType: item.member_id_type } : {}),
        });
      }
      pageToken = json?.data?.page_token;
      if (!pageToken || json?.data?.has_more !== true) break;
    }
    return members;
  },
  /**
   * The open_ids in one group, for the caller that only needs "is this reader a member?".
   *
   * Kept as the narrow answer rather than making every caller unpack {@link listChatMembers}: the
   * link check reads this on a card path and has no use for member kinds.
   *
   * @param {string} chatId
   * @param {{pageSize?: number, maxPages?: number}} [options]
   * @returns {Promise<string[]>}
   */
  async listChatMemberIds(this: any, chatId, options) {
    const members = await this.listChatMembers(chatId, options);
    return members.map((member) => member.id);
  },
  /**
   * List the bots in one group (`GET /open-apis/im/v1/chats/:chat_id/members/bots`).
   *
   * Feishu omits bots from `im/v1/chats/:chat_id/members`; this companion endpoint returns each bot's
   * app-scoped `open_id` (`bot_id`) and display name (`bot_name`), enabling Agent @Agent discovery and
   * solo-group detection.
   *
   * @param {string} chatId
   * @param {{pageSize?: number, maxPages?: number}} [options]
   * @returns {Promise<Array<{id: string, name: string}>>}
   */
  async listChatBots(this: any, chatId, { pageSize = 100, maxPages = 5 }: any = {}) {
    if (!chatId) throw new FeishuApiError('missing chat id', { code: 'bad_request' });
    const bots: Array<{ id: string; name: string }> = [];
    const seen = new Set<string>();
    let pageToken;
    for (let page = 0; page < maxPages; page += 1) {
      const query = new URLSearchParams({
        page_size: String(pageSize),
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      const json = await this.request(
        'GET',
        `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/bots?${query}`,
      );
      for (const item of json?.data?.items ?? []) {
        const id = typeof item?.bot_id === 'string' ? item.bot_id.trim() : '';
        const name = typeof item?.bot_name === 'string' ? item.bot_name.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        bots.push({ id, name });
      }
      pageToken = json?.data?.page_token;
      if (!pageToken || json?.data?.has_more !== true) break;
    }
    return bots;
  },
};
