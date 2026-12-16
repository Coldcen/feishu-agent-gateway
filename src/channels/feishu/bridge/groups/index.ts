/**
 * One Feishu group per Harness session: creating it, tracking lifecycle state, and knowing when it
 * went away.
 *
 * Group names belong exclusively to Feishu users. Session titles, bind operations, and archive state
 * never write them; Feishu rename events only refresh `GroupRecord.groupName`.
 *
 * @module src/channels/feishu/bridge/groups/index
 */

export { GROUP_TAG_NAME } from './tags.js';
import { tagsHandlers } from './tags.js';
import { reconcileHandlers } from './reconcile.js';
import { namingHandlers } from './naming.js';
import { membersHandlers } from './members.js';
import { lifecycleHandlers } from './lifecycle.js';
import { avatarHandlers } from './avatar.js';

/**
 * How long a group may sit with nobody but the bot in it before it is disbanded.
 *
 * **The delay is the feature, not a precaution.** Leaving a session group is one tap and usually
 * reversible — someone tidies their chat list, switches device, or leaves to re-read the pinned card —
 * while disbanding it destroys the chat and its history for everyone. The two are not symmetric, so
 * the sweep records when it first saw the room empty and acts only if it is *still* empty a day later.
 *
 * A day is chosen to be longer than every honest reason to be away (a working day, a night, a
 * weekend's worth of not looking) and short enough that the litter this exists to clear does not
 * accumulate: the person who actually finished with the conversation disbanded it themselves with
 * `/q`, and this only catches the ones who left without saying so.
 */
const ORPHAN_GRACE_MS = 24 * 60 * 60_000;

/**
 * The naming rules live in their own module — pure functions, and the one part of a session group a
 * member sees without opening anything. Re-exported here because this module is what callers import.
 */
export {
  GROUP_NAME_MAX,
  appLinkFor,
  composeGroupName,
  placeholderGroupName,
} from './names.js';

/**
 * An empty class at runtime; typed as the families attached to the prototype at the end of this file,
 * which is the only way a checked JS class can see its mixins.
 *
 * @type {new () => typeof tagsHandlers & typeof reconcileHandlers & typeof namingHandlers & typeof membersHandlers & typeof lifecycleHandlers & typeof avatarHandlers}
 */
const GroupMixins = /** @type {any} */ (class {});

export class GroupManager extends GroupMixins {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {Record<string, any>} options.ctx Cordis context of the plugin.
   * @param {ReturnType<import('../../../../shared/config.js').resolveConfig>} options.config
   * @param {Record<string, any>} options.state The channel store.
   * @param {import('../session/members.js').MemberDirectory} options.members
   * @param {import('../../client/open-api/index.js').FeishuOpenApi} options.openApi
   * @param {object} options.harness The Harness adapter used for session lifecycle operations.
   * @param {import('../session/router.js').SessionRouter} [options.router]
   * @param {{info: Function, warn: Function, debug: Function, error: Function}} options.log
   * @param {{recordAlways?: Function, record?: Function}} [options.trail]
   * @param {() => number} [options.now]
   * @param {(chatId: string, details: object) => Promise<unknown>} [options.sendHeader]
   * @param {() => string | undefined} [options.botId]
   * @param {number} [options.orphanGraceMs]
   */
  constructor({ ctx, config, state, members, openApi, harness, router, log, trail, sendHeader, botId, orphanGraceMs = ORPHAN_GRACE_MS, now = () => Date.now() }: any) {
    super();
    this.ctx = ctx;
    this.config = config;
    this.state = state;
    this.members = members;
    this.openApi = openApi;
    this.harness = harness;
    this.router = router;
    this.log = log;
    this.trail = trail;
    /**
     * `() => string | undefined` — the bot's own open_id, which the channel already resolves.
     *
     * Needed by exactly one question: **is anybody in this group?** The bot is a member of every group
     * it owns, so a roster that counted it would answer "yes" about an empty room and the orphan sweep
     * would never fire. Late-bound for the same reason `sendHeader` is: the identity belongs to the
     * connection, which is established after this object.
     */
    this.botId = botId;
    this.orphanGraceMs = orphanGraceMs;
    /**
     * `(chatId, {sessionId, name, workspaceId}) => Promise<boolean>` — post and pin the group's header.
     *
     * Injected because sending a card is the channel's job, not this module's; and called for **every**
     * group this channel creates, because a freshly created group with no messages is a group that may not
     * appear in a member's chat list at all.
     */
    this.sendHeader = sendHeader;
    this.now = now;
    /**
     * Who is in a group, cached per chat.
     *
     * Read only to decide whether a 「打开群聊」 is worth drawing — an AppLink does nothing for someone
     * who has left the chat. Membership changes rarely and a reader notices within a refresh, so a
     * generous TTL costs nothing; a *failed* lookup is cached far more briefly, because caching "cannot
     * ask" for ten minutes would hide a legitimate link long after the API came back.
     * @type {Map<string, {ids: Set<string>|undefined, at: number}>}
     */
    this.memberCache = new Map<any, any>();
    /** In-flight member reads, so a card with ten rows in one group asks once. */
    this.memberReads = new Map<any, any>();
    /**
     * The tenant tag this channel puts on its session groups, resolved once per process.
     *
     * Kept as the resolved id rather than a map because there is one tag for the whole deployment; the
     * state file is the durable copy, and `resolveGroupTag` explains the order it is found in.
     */
    this.groupTagId = undefined;
    /** The resolution in flight, so ten groups created at once cost one lookup instead of ten creates. */
    this.groupTagPending = undefined;
    this.tagIdsByName = new Map<any, any>();
    this.tagPendingByName = new Map<any, any>();
    /**
     * One tag write at a time per chat.
     *
     * Two switches that overlap used to each read the same previous ids, then each bind its own model.
     * Bind does not replace, so the one that finished second left the earlier model tag in place and
     * forgot its id. The chain makes the second switch see the first switch's result.
     * @type {Map<string, Promise<unknown>>}
     */
    this.tagChatChain = new Map<any, any>();
    /** Why the last tag attempt failed, so `/tag status` can say it rather than showing nothing. */
    this.lastTagError = undefined;
    /** Last group description synced per chat, to avoid redundant `updateChat` calls. */
    this.syncedDescriptions = new Map<any, any>();
    /** One visible avatar operation per chat, preventing duplicate paid generations. */
    this.avatarJobs = new Map<any, any>();
    /** Shared generated assets per project, so concurrently created sibling groups pay once. */
    this.avatarAssetJobs = new Map<any, any>();
  }

  get prefix() {
    return this.config.groupNamePrefix ?? '';
  }

  /** Whether the deployment asked for the group tag at all. */
  get taggingEnabled() {
    return this.config.tagSessionGroups === true;
  }
}

/**
 * The per-concern families, attached as mixins.
 *
 * **Why a mixin.** Every call inside this class is a `this.` call, and the families are not independent —
 * the reconcile sweeps call the naming code, the lifecycle calls both. Converting them to free functions
 * would mean rewriting every call site to pass the manager: a behaviour change with no structural payoff.
 * Attaching an object of methods to the prototype moves the code and nothing else.
 *
 * The cost is discoverability, so this list is the index: each file below is one concern.
 */
Object.assign(
  GroupManager.prototype,
  tagsHandlers,
  reconcileHandlers,
  namingHandlers,
  membersHandlers,
  lifecycleHandlers,
  avatarHandlers,
);
