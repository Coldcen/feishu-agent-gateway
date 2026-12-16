/**
 * Who is in a group, and the links that reach it.
 *
 * One of the families of `GroupManager`; see `lib/bridge/groups/tags.js` for why these are mixins rather
 * than free functions taking the manager.
 *
 * @module src/channels/feishu/bridge/groups/members
 */

import { appLinkFor } from './names.js';

/** How long a group's membership is trusted before it is read again. */
const MEMBER_CACHE_MS = 10 * 60_000;
/** How long "the membership could not be read" is trusted. Short, so a blip does not hide a link. */
const MEMBER_FAILURE_MS = 60_000;
/** How many groups' memberships are remembered; a deployment with hundreds of groups must stay bounded. */
const MEMBER_CACHE_MAX = 256;

export const membersHandlers = {
  /**
   * The group a session owns, if it has one. */
  groupOfSession(this: any, sessionId) {
    return this.state.chatForSession(sessionId);
  },
  /**
   * The create call's idempotency key for a session that is being given a group.
   *
   * The bare session id is right the first time and wrong the second: Feishu answers a repeated
   * `uuid` with the group it made before, which after a disbandment or a removal is a group this
   * channel can no longer use. A previous detachment is recorded with the session it belonged to
   * (`detachedSession`), and its timestamp is what makes the retry a different request.
   */
  freshUuid(this: any, sessionId) {
    for (const record of Object.values((this.allGroupRecords()) as Record<string, any>)) {
      if (record?.detachedSession === sessionId && record?.detachedAt) return `${sessionId}:${record.detachedAt}`;
    }
    return sessionId;
  },
  /** The jump link for one group, in the deployment's own AppLink flavour. */
  appLink(this: any, chatId) {
    return appLinkFor(chatId, this.config.domain);
  },
  /**
   * The jump link for one group **only when the reader can actually use it**.
   *
   * Feishu's AppLink opens a chat the reader is already in, and does nothing for anyone else. That
   * makes a link offered to a non-member a button that silently does nothing — which is what a reader
   * who has left the group sees, and what 「点了没反应」 describes. This is the fix: ask who is in the
   * group, and offer the link only to someone who is.
   *
   * The three answers are deliberately different:
   *  - the reader is in the group → the link;
   *  - the reader is **positively known not to be** in it → nothing;
   *  - the membership could not be read → the link, recorded. Absence of knowledge is not evidence
   *    that someone left, and a missing scope or one timed-out call must not silently delete a control
   *    from every card. The trail line is what makes the failure findable instead.
   *
   * An unknown reader keeps the link too: nothing is being gated on a guess.
   *
   * @param {string} chatId
   * @param {string|undefined} readerId The open_id the card is drawn for.
   * @returns {Promise<string|undefined>}
   */
  async appLinkIfMember(this: any, chatId, readerId) {
    if (!chatId) return undefined;
    if (!readerId) return this.appLink(chatId);
    const ids = await this.memberIdsOf(chatId);
    if (!ids || ids.size === 0) {
      this.trail?.recordAlways?.('group.members-unreadable', { chatId, readerId });
      return this.appLink(chatId);
    }
    if (!ids.has(readerId)) {
      this.trail?.record('group.link-withheld', { chatId, readerId });
      return undefined;
    }
    return this.appLink(chatId);
  },
  /**
   * Seed the member cache from a roster read made elsewhere (such as {@link reconcileOrphans}), so a
   * card drawn right after a sweep does not spend a second API call asking the same question.
   *
   * @param {string} chatId
   * @param {Array<{id?: string}>} members
   */
  rememberMembers(this: any, chatId, members) {
    if (!chatId || !Array.isArray(members)) return;
    const ids = new Set<any>(members.map((member) => member?.id).filter((id) => typeof id === 'string' && id));
    this.memberCache.set(chatId, { ids, at: this.now() });
    while (this.memberCache.size > MEMBER_CACHE_MAX) {
      this.memberCache.delete(this.memberCache.keys().next().value);
    }
  },
  /**
   * The open_ids in one group, cached; `undefined` when the question could not be answered.
   *
   * Single-flight per group, because the caller is a card with several rows and every row would
   * otherwise ask separately.
   */
  async memberIdsOf(this: any, chatId) {
    const cached = this.memberCache.get(chatId);
    if (cached && this.now() - cached.at < (cached.ids ? MEMBER_CACHE_MS : MEMBER_FAILURE_MS)) {
      return cached.ids;
    }
    const inFlight = this.memberReads.get(chatId);
    if (inFlight) return inFlight;
    const read = (async () => {
      try {
        const ids = await this.openApi.listChatMemberIds(chatId);
        return new Set<any>(ids);
      } catch (error) {
        this.log.debug('could not read a group’s members', {
          chatId,
          error: String(error?.message ?? error),
        });
        return undefined;
      } finally {
        this.memberReads.delete(chatId);
      }
    })();
    this.memberReads.set(chatId, read);
    const ids = await read;
    this.memberCache.set(chatId, { ids, at: this.now() });
    while (this.memberCache.size > MEMBER_CACHE_MAX) {
      this.memberCache.delete(this.memberCache.keys().next().value);
    }
    return ids;
  },
};
