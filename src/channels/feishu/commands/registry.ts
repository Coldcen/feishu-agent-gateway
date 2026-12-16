/**
 * The slash-command layer: parsing, routing, and the interactive card actions behind it.
 *
 * This is what makes the channel feel like a client rather than a message pipe. Every command is
 * answered with a card that either performs the action or offers it as a chip, so switching model,
 * conversation or workspace never requires remembering a syntax.
 *
 * ## Two entry points, one state machine
 *
 *  - {@link CommandRegistry.handleText} — a typed message. Returns either a card to send, or
 *    `null` meaning "not a command, admit it as a prompt".
 *  - {@link CommandRegistry.handleAction} — a button click. Re-renders the card the button belongs
 *    to, with a feedback band saying what just happened.
 *
 * Both funnel into the same `view*` renderers, which is why a click and a typed command produce
 * the identical card: there is only one implementation of each view.
 *
 * ## Falling through is a feature
 *
 * A message that merely *looks* like a command must reach the model in two cases, and both are
 * ported from the runtime because both are user-visible:
 *
 *  - an unknown `/name`, which may well be part of the user's own text;
 *  - a known zero-argument command with trailing text (`/new 这个命令有什么用`), which is a
 *    question *about* the command. Executing it would archive a conversation to answer a question.
 *
 * @module src/channels/feishu/commands/registry
 */

import { ACTION_BG_TASK_STOP, ACTION_BIND, ACTION_CLI, ACTION_DISBAND, ACTION_ENGINE, ACTION_ENV, ENV_INSTALL, ENV_VIEW, ACTION_EXECUTE_PLAN, ACTION_MODEL, ACTION_GOAL, ACTION_PRESET, ACTION_QUEUE, ACTION_REPLY, ACTION_SEND_FILE, ACTION_SESSION, ACTION_SETTINGS, ACTION_SKILL, SETTINGS_FORM, SETTINGS_LINK, SETTINGS_SET, SETTINGS_VIEW, ACTION_STATUS, ACTION_STOP, ACTION_UPDATE, ACTION_WORKSPACE, BIND_CONFIRM, BIND_DIR_BROWSE, BIND_DIR_MKDIR, BIND_DIR_NATIVE, BIND_DIR_SELECT, BIND_AUTO, BIND_DEFAULT, BIND_QUICK_NEW, CLI_BIND, CLI_LOGIN, CLI_PERMS, CLI_REFRESH, CLI_VERIFY, CLI_VIEW, DISBAND_CONFIRM, DISBAND_DESTROY_ASK, DISBAND_RELEASE, ENGINE_DEFAULT, ENGINE_SELECT, GOAL_PAUSE, GOAL_RESUME, MODEL_RESET, MODEL_SELECT, PRESET_SELECT, PRESET_YOLO, QUEUE_EDIT, QUEUE_EDIT_STEER, QUEUE_EDIT_SUBMIT, QUEUE_REMOVE, QUEUE_STEER, REPLY_SELECT, SESSION_ARCHIVE, SESSION_DIR_BROWSE, SESSION_DIR_MKDIR, SESSION_DIR_NATIVE, SESSION_DIR_SELECT, SESSION_ENGINE, SESSION_NEW, SESSION_SWITCH, SKILL_SYNC, STATUS_COMPACT, STATUS_DOCTOR, ACTION_UNARCHIVE, UNARCHIVE_RESTORE, UNBIND_ASK, UNBIND_CONFIRM, UPDATE_AUTO, UPDATE_PERMS, UPDATE_RUN, WORKSPACE_REMOVE, WORKSPACE_SWITCH, readAction } from '../cards/design/actions.js';

import { chatIdOf } from '../bridge/session/router.js';
import { errorCard, helpCard, infoCard, presetCard, unsupportedCommandCard, groupNoticeCard } from '../cards/index.js';
import { engineOfSession } from '../../../engines/catalog.js';
import { canHostOpenNativeDialog, resolveClientProfile } from '../client/profile.js';

import { plain } from '../cards/design/primitives.js';

import { presetHandlers } from './handlers/preset.js';
import { skillsHandlers } from './handlers/skills.js';
import { sessionsHandlers } from './handlers/sessions.js';
import { modelHandlers } from './handlers/model.js';
import { workspaceHandlers } from './handlers/workspace.js';
import { groupsHandlers } from './handlers/groups.js';
import { membersHandlers } from './handlers/members.js';
import { adminHandlers } from './handlers/admin.js';
import { replyHandlers } from './handlers/reply.js';
import { turnHandlers } from './handlers/turn.js';
import { engineHandlers } from './handlers/engine.js';
import { avatarHandlers } from './handlers/avatar.js';
import { settingsHandlers } from './handlers/settings.js';
import { cliHandlers } from './handlers/cli.js';
import { envHandlers } from './handlers/env.js';
import { commandAvailableOn, findCommand, helpRows, parseCommand, yieldsToEngine } from './parser.js';

/**
 * The card buttons that rewrite or discard conversation state and are therefore owner-gated in groups,
 * as `<action>:<op>` pairs.
 *
 * Both entry points run the same handlers, so both must be gated: a rule that only the typed path
 * enforces is not a rule about the conversation, it is a rule about typing.
 */
const DESTRUCTIVE_ACTIONS = new Set<any>([
  `${ACTION_STATUS}:${STATUS_COMPACT}`,
  `${ACTION_STATUS}:${STATUS_DOCTOR}`,
  `${ACTION_SESSION}:${SESSION_NEW}`,
  `${ACTION_SESSION}:${SESSION_ARCHIVE}`,
  // Switching the mode changes the composition every member's next conversation runs in — the same
  // class of change as `/new`, so it is gated the same way.
  `${ACTION_PRESET}:${PRESET_SELECT}`,
  `${ACTION_MODEL}:${MODEL_SELECT}`,
  `${ACTION_MODEL}:${MODEL_RESET}`,
  // The click forms of `/resume` and `/cd`: rebinding the chat to another session or repository is
  // the same change as typing them.
  `${ACTION_SESSION}:${SESSION_SWITCH}`,
  `${ACTION_SESSION}:${SESSION_ENGINE}`,
  `${ACTION_SESSION}:${SESSION_DIR_BROWSE}`,
  `${ACTION_SESSION}:${SESSION_DIR_NATIVE}`,
  `${ACTION_SESSION}:${SESSION_DIR_MKDIR}`,
  `${ACTION_SESSION}:${SESSION_DIR_SELECT}`,
  `${ACTION_WORKSPACE}:${WORKSPACE_SWITCH}`,
  `${ACTION_WORKSPACE}:${WORKSPACE_REMOVE}`,
  // The bind ceremony's two real decisions: the confirmation that binds a group to a session, and the
  // one that lets it go. The earlier steps only navigate, so they are not gated — being shown a
  // workspace list is not a change to the conversation.
  `${ACTION_BIND}:${BIND_CONFIRM}`,
  `${ACTION_BIND}:${BIND_QUICK_NEW}`,
  `${ACTION_BIND}:${BIND_DEFAULT}`,
  `${ACTION_BIND}:${BIND_DIR_BROWSE}`,
  `${ACTION_BIND}:${BIND_DIR_NATIVE}`,
  `${ACTION_BIND}:${BIND_DIR_MKDIR}`,
  `${ACTION_BIND}:${BIND_DIR_SELECT}`,
  `${ACTION_BIND}:${UNBIND_ASK}`,
  `${ACTION_BIND}:${UNBIND_CONFIRM}`,
  // The card's restore button is `/unarchive`, which is owner-gated as a command; the click must be
  // gated identically, or a card button would be a second door into the same act.
  `${ACTION_UNARCHIVE}:${UNARCHIVE_RESTORE}`,
  // Disbanding destroys a chat. The typed `/q` is gated by its `destructive` flag; this is the same act
  // behind a button, and a rule only one of the two doors enforces is not a rule about the conversation.
  `${ACTION_DISBAND}:${DISBAND_CONFIRM}`,
  `${ACTION_DISBAND}:${DISBAND_DESTROY_ASK}`,
  // Archiving the session ends the conversation for everyone in the room — the same class as `/new`.
  `${ACTION_DISBAND}:${DISBAND_RELEASE}`,
  // **The queue's two chips are owner-gated.** Deleting the message somebody queued discards words they
  // wrote, and steering one changes what the run in flight is doing — in a group both of those are the
  // conversation owner's call, like every other act that rewrites the conversation (see the README).
  `${ACTION_QUEUE}:${QUEUE_STEER}`,
  `${ACTION_QUEUE}:${QUEUE_REMOVE}`,
  `${ACTION_QUEUE}:${QUEUE_EDIT}`,
  `${ACTION_QUEUE}:${QUEUE_EDIT_SUBMIT}`,
  `${ACTION_QUEUE}:${QUEUE_EDIT_STEER}`,
  // The goal's chip is gated for the same reason as the rest: pausing or resuming decides whether this
  // session keeps working on its own, and that outlives the turn that happens to be running.
  `${ACTION_GOAL}:${GOAL_PAUSE}`,
  `${ACTION_GOAL}:${GOAL_RESUME}`,
  // **The reply switch's two rows.** It decides whether every message in the group becomes a prompt, which
  // is a change to the room rather than a preference of whoever clicked — the same class as `/new`, and
  // gated identically. The typed `/reply` is gated by its own `destructive` flag.
  `${ACTION_REPLY}:${REPLY_SELECT}`,
  `${ACTION_ENGINE}:${ENGINE_SELECT}`,
  `${ACTION_ENGINE}:${ENGINE_DEFAULT}`,
  `${ACTION_SKILL}:${SKILL_SYNC}`,
  `${ACTION_UPDATE}:${UPDATE_RUN}`,
  `${ACTION_UPDATE}:${UPDATE_AUTO}`,
  `${ACTION_UPDATE}:${UPDATE_PERMS}`,
  `${ACTION_CLI}:${CLI_PERMS}`,
  `${ACTION_SETTINGS}:${SETTINGS_SET}`,
  `${ACTION_SETTINGS}:${SETTINGS_FORM}`,
]);

/**
 * Actions that only a **system administrator (Owner)** — never a per-group temporary administrator
 * (`/admin -add`) — is permitted to perform.
 */
const OWNER_ONLY_ACTIONS = new Set<any>([
  `${ACTION_DISBAND}:${DISBAND_CONFIRM}`,
  `${ACTION_DISBAND}:${DISBAND_DESTROY_ASK}`,
  `${ACTION_BIND}:${UNBIND_ASK}`,
  `${ACTION_BIND}:${UNBIND_CONFIRM}`,
  `${ACTION_BIND}:${BIND_DIR_BROWSE}`,
  `${ACTION_BIND}:${BIND_DIR_NATIVE}`,
  `${ACTION_BIND}:${BIND_DIR_MKDIR}`,
  `${ACTION_BIND}:${BIND_DIR_SELECT}`,
  // A deployment-wide switch: only the system owner may turn automatic binding on or off.
  `${ACTION_BIND}:${BIND_AUTO}`,
  `${ACTION_ENGINE}:${ENGINE_DEFAULT}`,
  `${ACTION_SKILL}:${SKILL_SYNC}`,
  // The old 渠道自检 button, still on menu cards in chat history; it opens the 环境与自检 card now.
  `${ACTION_STATUS}:${STATUS_DOCTOR}`,
  // 环境与自检 names paths and whether credentials are configured, as the self-check always did.
  `${ACTION_ENV}:${ENV_VIEW}`,
  // YOLO is a global gateway setting: only the system owner may flip it, same as `/yolo`.
  `${ACTION_PRESET}:${PRESET_YOLO}`,
  `${ACTION_UPDATE}:${UPDATE_RUN}`,
  `${ACTION_UPDATE}:${UPDATE_AUTO}`,
  `${ACTION_UPDATE}:${UPDATE_PERMS}`,
  `${ACTION_CLI}:${CLI_VIEW}`,
  `${ACTION_CLI}:${CLI_BIND}`,
  `${ACTION_CLI}:${CLI_LOGIN}`,
  `${ACTION_CLI}:${CLI_VERIFY}`,
  `${ACTION_CLI}:${CLI_REFRESH}`,
  `${ACTION_CLI}:${CLI_PERMS}`,
  // Runs an install command on the gateway host. Also refused while no owner is bound, in the handler.
  `${ACTION_ENV}:${ENV_INSTALL}`,
  // Deployment-wide settings, every one of them: reading the card names paths and whether keys are set.
  `${ACTION_SETTINGS}:${SETTINGS_VIEW}`,
  `${ACTION_SETTINGS}:${SETTINGS_SET}`,
  `${ACTION_SETTINGS}:${SETTINGS_FORM}`,
  `${ACTION_SETTINGS}:${SETTINGS_LINK}`,
]);

/**
 * An empty class at runtime; typed as the handler families attached to the prototype at the end of this
 * file, which is the only way a checked JS class can see its mixins.
 *
 * @type {new () => typeof presetHandlers & typeof skillsHandlers & typeof sessionsHandlers & typeof modelHandlers & typeof workspaceHandlers & typeof groupsHandlers & typeof membersHandlers & typeof adminHandlers & typeof replyHandlers & typeof turnHandlers & typeof engineHandlers & typeof avatarHandlers & typeof cliHandlers & typeof envHandlers & typeof settingsHandlers}
 */
const RegistryMixins = /** @type {any} */ (class {});

export class CommandRegistry extends RegistryMixins {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {import('./harness.js').HarnessAdapter} options.harness
   * @param {import('../bridge/session/router.js').SessionRouter} options.router
   * @param {object} options.state
   * @param {ReturnType<import('../../../shared/config.js').resolveConfig>} options.config
   * @param {{info: Function, warn: Function, debug: Function, error: Function}} options.log
   * @param {() => object} [options.connectionSnapshot]
   * @param {(input: {sessionId?: string}) => Promise<{synced: number}>} [options.syncPanel] Publishes
   *   the built-in commands **and** a session's skills into Feishu's `/` panel.
   * @param {import('../bridge/reply/index.js').ReplyManager} [options.replies] The live reply cards, so a
   *   command that repoints the conversation can close the card belonging to the session it left.
   * @param {object} [options.trail]
   * @param {() => Promise<object>} [options.doctor]
   * @param {object} [options.icons]
   * @param {object} [options.artifacts]
   * @param {object} [options.groups]
   * @param {object} [options.members]
   * @param {(chatId: string, card: object, message?: object) => Promise<void>} [options.notify]
   */
  constructor({ harness, router, state, config, log, connectionSnapshot, trail, doctor, icons, syncPanel, replies, artifacts, groups, members, notify, notifyCliOwner }: any) {
    super();
    this.harness = harness;
    this.router = router;
    this.state = state;
    this.config = config;
    this.log = log;
    /**
     * `(chatId, card, message?) => Promise<void>`, used for asynchronous command results and background notices.
     * Pass the initiating message to preserve its recipient when other people open group panels.
     *
     * Injected because this class owns no channel.
     */
    this.notify = notify;
    this.notifyCliOwner = notifyCliOwner;
    /** The session-group lifecycle. Optional: absent on a deployment with no OpenAPI client. */
    this.groups = groups;
    /** The administration list, for `/member` and the owner gate. */
    this.members = members;
    /**
     * Which chat is mid-ceremony, and whether it is a rebind.
     *
     * In memory on purpose (see `doBind`): it is a property of one card flow, and a process that died
     * mid-ceremony must not leave the next `/bind` believing it was asked to replace something.
     * @type {Map<string, {rebind: boolean}>}
     */
    this.bindCeremony = new Map<any, any>();
    this.connectionSnapshot = connectionSnapshot ?? (() => ({}));
    this.trail = trail;
    /** Runs the self-check probes shown on the `/env` card; injected so the registry does not reach into the connection. */
    this.doctor = doctor;
    /** Uploads and caches vendor badges; undefined when no card can show images. */
    this.icons = icons;
    /** Re-publishes the `/` panel; injected because the app-level panel is not the registry's. */
    this.syncPanel = syncPanel;
    /**
     * Optional, and only ever used to *close* something: a command that leaves a conversation for
     * another session must not leave the old session's card ticking in the chat.
     */
    this.replies = replies;
    /** Optional: HITL bridge, so `/stop` can cancel any pending question or approval wait immediately. */
    this.hitl = undefined;
    /** Optional: outbound uploads, for `/send`. Absent on a Host with no OpenAPI client. */
    this.artifacts = artifacts;
    /** Render scope per conversation, so a card action can rebuild the card it came from. */
    this.scopes = new Map<any, any>();
  }

  dispose() {
    this.scopes.clear();
  }

  // ── scope ────────────────────────────────────────────────────────────────────────

  clientProfileFor(conversationKey, message?, action?) {
    return resolveClientProfile({
      message,
      action,
      state: this.state,
      conversationKey,
    });
  }

  /**
   * The identity a card is rendered for: which conversation, and which session it was about.
   *
   * Remembered per conversation so a click can rebuild the card without the card having to carry
   * the whole scope in every button value. What refuses a stale click is **not** a `sid` comparison —
   * nothing performs one — but the chat check in the action path (a click carries the chat it happened
   * in) together with the pending entry a settled request no longer has: an old card's button finds
   * nothing to decide and says so.
   *
   * @param {string} conversationKey
   * @param {string|undefined} sessionId
   * @param {{isGroup?: boolean, message?: object, action?: object, clientType?: 'pc'|'mobile', canOpenNativeDialog?: boolean, openerId?: string}} [meta] Chat shape, needed when a later click has no message.
   */
  scopeFor(conversationKey, sessionId, meta: any = {}) {
    const previous = this.scopes.get(conversationKey);
    const profile = this.clientProfileFor(conversationKey, meta.message, meta.action);
    const explicitOverride = meta.action?.v === 'pc' || meta.action?.v === 'mobile' ? meta.action.v : undefined;
    const preservePrevious =
      !meta.clientType &&
      !explicitOverride &&
      profile.source === 'default' &&
      previous?.clientType;
    const resolvedClientType =
      meta.clientType ??
      explicitOverride ??
      (preservePrevious ? previous.clientType : profile.clientType) ??
      previous?.clientType ??
      'pc';
    const openerId =
      meta.openerId ??
      meta.action?.uid ??
      meta.message?.senderId ??
      meta.message?.operator?.openId ??
      previous?.openerId;
    const isGroup = meta.isGroup ?? previous?.isGroup ?? false;
    const scope = {
      conversationKey,
      // Remembered across calls: an early recording (made before any session exists) must not erase
      // the session a later render attached.
      sessionId: sessionId ?? previous?.sessionId,
      isGroup,
      clientType: resolvedClientType,
      canOpenNativeDialog:
        meta.canOpenNativeDialog ?? profile.canOpenNativeDialog ?? canHostOpenNativeDialog(),
      // Only attach `openerId` inside group chats: in a direct (P2P) chat there is only one user,
      // and omitting `uid` from P2P buttons saves bytes on dense session/model pickers.
      ...(isGroup && openerId ? { openerId } : {}),
    };
    this.scopes.set(conversationKey, scope);
    return scope;
  }

  scopeOf(conversationKey) {
    return this.scopes.get(conversationKey) ?? {
      conversationKey,
      isGroup: false,
      clientType: this.clientProfileFor(conversationKey)?.clientType ?? 'pc',
      canOpenNativeDialog: this.clientProfileFor(conversationKey)?.canOpenNativeDialog ?? true,
    };
  }

  /**
   * The chat behind a conversation key.
   *
   * Chat ids contain no `:`, so the prefix is exact — and it is load-bearing: everything remembered
   * *about a chat* (its scope choice, its owner, its mode for the next conversation) is keyed by the
   * chat, while everything addressed to a *conversation* is keyed by the full key. Storing a chat-level
   * choice under the conversation key is a silent no-op in 每人独立 mode, because the reader asks for
   * the chat.
   */
  /**
   * Whether this sender owns the conversation.
   *
   * Ownership is claimed by the first person to address the bot in a group and kept until the chat
   * binding is dropped. With no owner recorded — or no sender id to compare — the answer is `true`:
   * locking a group out of `/new` because the roster is unknown would be a worse failure than
   * letting its starter use it.
   */
  isOwner(message) {
    if (!message?.senderId) return true;
    // **An administrator is an owner, by definition.** The original rule was "whoever spoke first owns
    // the group", which is the only defensible default when the Harness has no roster to consult. A
    // session group has a roster — the configured administration list — and gating the destructive
    // commands on "who happened to type first" would refuse the very people a deployment named.
    // The chat id is what lets `/add-admin` count too, without making one group's grant an owner of
    // every group in the tenant.
    if (this.members?.isAdmin?.(message.senderId, message.chatId)) return true;
    const owner = this.state.ownerOf?.(message.chatId);
    if (!owner) return true;
    return owner === message.senderId;
  }

  /**
   * Whether `sender` is a **system administrator (Owner)** — never a per-group temporary administrator
   * granted via `/admin -add`.
   *
   * Used for high-privilege / irreversible operations that temporary collaborators must not perform:
   * disbanding a group (`/q`), planning/creating a new session group (`/new <name>`), rebinding or
   * unbinding a group (`/bind -r/-u`), browsing/creating host directories in `/bind`, changing the
   * global default engine, running gateway self-updates (`/update`), or operating someone else's panel.
   *
   * @param {{chatId?: string, senderId?: string}} [sender]
   */
  isSystemOwner(sender) {
    const senderId = sender?.senderId;
    if (!senderId) return true;
    const chatId = sender?.chatId;
    // A per-group temporary administrator (`/admin -add`) is a collaborator, never the system owner.
    if (chatId && this.members?.isTempAdmin?.(chatId, senderId)) {
      return Boolean(this.members?.isSystemAdmin?.(senderId));
    }
    if (this.members?.isSystemAdmin?.(senderId)) {
      return true;
    }
    const owner = chatId ? this.state.ownerOf?.(chatId) : undefined;
    if (!owner) return true;
    return owner === senderId;
  }

  /**
   * Whether `senderId` is recorded as a temporary administrator in any group.
   */
  isAnyTempAdmin(senderId) {
    if (!senderId) return false;
    const allGroups = this.state.allGroups?.() ?? {};
    for (const chatId of Object.keys(allGroups)) {
      if (this.members?.isTempAdmin?.(chatId, senderId)) return true;
    }
    return false;
  }

  /**
   * Whether `conversationKey` / `chatId` is a group chat.
   */
  isGroupChat(conversationKey, message) {
    if (message?.chatType === 'group') return true;
    if (message?.chatType === 'p2p') return false;
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    if (this.scopes.get(conversationKey)?.isGroup === true) return true;
    if (this.router?.isSessionGroup?.(conversationKey)) return true;
    if (chatId && this.state.groupFor?.(chatId)) return true;
    return false;
  }

  /**
   * Check whether a card click or panel close is permitted for the clicking user.
   *
   * Enforces four boundaries:
   *  1. **P2P lock**: in a direct chat, if system admins are configured, only a system admin may click.
   *  2. **Ordinary group member block**: in a group with `adminsOnlyInGroups` (or an explicit owner),
   *     ordinary members (neither system admin nor temp admin) cannot operate or close any card.
   *  3. **Panel opener lock (`uid`)**: a control panel card carries the `uid` of whoever opened it;
   *     another collaborator (temp admin) cannot click or close someone else's panel — only the opener
   *     themselves or a system Owner can.
   *  4. **System-owner-only actions**: high-privilege actions (`DISBAND_CONFIRM`, `UNBIND_*`,
   *     `BIND_DIR_*`, `ENGINE_DEFAULT`, `UPDATE_*`, `SKILL_SYNC`, `STATUS_DOCTOR`) require `isSystemOwner`.
   *
   * @param {object} [input]
   * @param {Record<string, any>} [input.action]
   * @param {string} [input.conversationKey]
   * @param {object} [input.message]
   * @returns {{ allowed: boolean, reason?: string }}
   */
  checkCardAccess({ action = {}, conversationKey = '', message }: any = {}) {
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    const senderId = message?.operator?.openId ?? message?.senderId;
    const isGroup = this.isGroupChat(conversationKey, message);
    const kind = action?.op ? `${action.action}:${action.op}` : `${action?.action ?? ''}`;

    // A click nobody can be named for cannot pass a gate that asks who clicked: refuse it wherever a
    // gate below would have asked, rather than waving it through all of them.
    if (!senderId) {
      const gated =
        OWNER_ONLY_ACTIONS.has(kind) ||
        DESTRUCTIVE_ACTIONS.has(kind) ||
        (isGroup && this.config.ownerOnlyCommands !== false);
      return gated ? { allowed: false, reason: '无法识别操作人，这个操作已被拒绝。' } : { allowed: true };
    }

    // 1. P2P lock: only system administrators may operate P2P cards when `boundOwnerOpenId` is configured
    //    or when the clicker is a temporary administrator of some group trying to use P2P.
    if (
      !isGroup &&
      this.members?.enforcesAdmins?.() === true &&
      this.members?.hasSystemAdmins?.() === true &&
      !this.members.isSystemAdmin(senderId) &&
      (Boolean(this.config?.boundOwnerOpenId) || this.isAnyTempAdmin(senderId))
    ) {
      return {
        allowed: false,
        reason: '私聊控制台仅对系统管理员（Owner）开放',
      };
    }

    // 2. Ordinary group member gate: non-admins cannot operate panels, approvals, retry, or stop buttons.
    if (isGroup && this.config.ownerOnlyCommands !== false) {
      if (!this.isOwner({ chatId, senderId })) {
        return {
          allowed: false,
          reason: '仅管理员可操作控制面板，只有发起对话的人或本群管理员可以执行。',
        };
      }
    }

    // 3. System-owner-only action gate (blocks temporary group admins from high-privilege actions).
    if (OWNER_ONLY_ACTIONS.has(kind) && !this.isSystemOwner({ chatId, senderId })) {
      return {
        allowed: false,
        reason:
          action?.action === ACTION_DISBAND
            ? '只有系统管理员（Owner）可以解散群聊，临时管理员无权执行此操作。'
            : '该高危或全局规划操作仅限系统管理员（Owner）执行，群临时管理员无此权限。',
      };
    }

    // 4. Destructive action gate (applies regardless of whether `isGroup` was resolved on the click).
    if (DESTRUCTIVE_ACTIONS.has(kind) && this.ownerGateRefuses(kind, conversationKey, { chatId, senderId })) {
      return {
        allowed: false,
        reason: '这个操作会改变本群会话，只有发起对话的人可以执行。',
      };
    }

    // 4. Panel opener lock: prevent other temp admins from hijacking or closing a panel someone else opened.
    const openerId = typeof action?.uid === 'string' && action.uid ? action.uid : undefined;
    if (openerId && openerId !== senderId && !this.isSystemOwner({ chatId, senderId })) {
      return {
        allowed: false,
        reason: '这是他人唤起的控制面板，请自己发送指令打开面板操作',
      };
    }

    return { allowed: true };
  }

  /**
   * Whether an owner-only change must be refused for this sender.
   *
   * **Not conditioned on the chat being a group.** That shape was read from the message, and a card
   * click carries none: one 「刷新」 by any member re-recorded the group as a direct chat and switched
   * the gate off for every button, and a reply in a topic (`threadId` set) skipped it outright. A
   * direct chat needs no exemption — its only speaker is its owner.
   *
   * @param {string} kind A command name or an `<action>:<op>` pair.
   * @param {string} conversationKey
   * @param {{chatId?: string, senderId?: string}} sender
   */
  ownerGateRefuses(_kind, _conversationKey, sender) {
    if (this.config.ownerOnlyCommands === false) return false;
    return !this.isOwner(sender);
  }

  // ── text entry ───────────────────────────────────────────────────────────────────

  /**
   * Route one typed message.
   *
   * @param {object} input
   * @param {string} input.text The message body, with the bot's mention already stripped.
   * @param {string} input.conversationKey
   * @param {object} input.message The normalised inbound message, for sender and chat identity.
   * @returns {Promise<object|null>} A card to send, or `null` to admit the text as a prompt.
   */
  async handleText({ text, conversationKey, message }: any) {
    const parsed = parseCommand(text);
    if (!parsed) return null;
    const spec = findCommand(parsed.name);
    if (!spec) return null;
    // An alias the session's engine also answers (`/status` on Codex, `/doctor` on Claude Code) is the
    // engine's: it is admitted as a prompt and sent as typed. See `yieldsToEngine`.
    const engineNames = this.engineCommandNames(conversationKey);
    if (yieldsToEngine(parsed, engineNames)) return null;
    // A published engine command (`/goal`) goes to an engine that has it, or before the engine has said
    // what it has (a cold session). One that has said, and lacks it, is told so in a sentence.
    if (spec.passthrough) {
      if (engineNames.size === 0 || engineNames.has(spec.name)) return null;
      return infoCard(`当前引擎没有 /${spec.name}`, `这个会话的引擎不支持 /${spec.name}。发送 /help 可以看到它自带的命令，切换引擎用 /engine。`);
    }

    // Trailing text on a command that takes none is a question about the command.
    if (parsed.args.length > 0 && !spec.acceptsArgs) {
      this.log.debug('a zero-argument command with trailing text goes to the model', {
        command: parsed.name,
      });
      return null;
    }

    // **Which surface this is, and whether the command exists on it.** A group *is* a session, so the
    // control plane's commands (workspaces, directories, session switching) have no landing place in
    // one; a refusal is a card and not silence, because a command that vanishes without a word is the
    // failure this channel keeps designing against.
    const surface = this.surfaceFor(message);
    if (!commandAvailableOn(spec, { surface })) {
      return errorCard('这个指令在这里不可用', this.surfaceRefusal(spec, surface));
    }

    // The first person to talk to the bot in a group owns the conversation's destructive commands.
    // The Harness has no chat roster to consult, so "whoever started it" is the only defensible
    // rule — and it is recorded here, not only on the prompt path, so a group that opens with
    // `/status` still has an owner.
    await this.state.setOwner?.(message.chatId, message.senderId);

    // **A topic group is a group.** The thread exclusion made `/help` (which never applied it) and the
    // recorded scope disagree about the same chat, so one printed 仅管理员 while the other used the
    // direct-message copy. The owner gate does not consult this at all — it keys off who was recorded.
    const isGroup = message.chatType === 'group';

    // Direct-chat (P2P) owner lock for slash commands as well.
    if (
      !isGroup &&
      this.members?.enforcesAdmins?.() === true &&
      this.members?.hasSystemAdmins?.() === true &&
      !this.members.isSystemAdmin(message.senderId) &&
      (Boolean(this.config?.boundOwnerOpenId) || this.isAnyTempAdmin(message.senderId))
    ) {
      return errorCard(
        '无法执行',
        '当前飞书机器人为专属实例，私聊控制台仅对系统管理员（Owner）开放。',
      );
    }

    // In a group, ordinary members (not the chat owner and not an administrator) cannot open control
    // panels or run destructive commands. `/admin` and `/bind` run their own explicit permission cards.
    if (
      isGroup &&
      spec.name !== 'help' &&
      spec.name !== 'admin' &&
      spec.name !== 'bind' &&
      this.ownerGateRefuses(spec.name, conversationKey, message)
    ) {
      return errorCard('无法执行', '这个指令会改变本群会话，只有发起对话的人可以执行。');
    }

    // System-owner-only commands: temporary group administrators (`/admin -add`) are collaborators
    // inside their bound group, so they cannot disband the group (`/q`), plan/create a new session
    // group (`/new`), rebind/unbind the group (`/bind -r/-u`), or run global system commands
    // (`/update`, `/env`, `/debug`, `/tag`).
    const isSystemOwnerOnlyCmd =
      spec.name === 'q' ||
      spec.name === 'update' ||
      spec.name === 'yolo' ||
      spec.name === 'debug' ||
      spec.name === 'tag' ||
      spec.name === 'cli' ||
      spec.name === 'env' ||
      spec.name === 'settings' ||
      (spec.name === 'new' && (isGroup || parsed.args.length > 0)) ||
      (spec.name === 'bind' && parsed.args.length > 0) ||
      (spec.name === 'skills' && parsed.args.length > 0) ||
      (spec.name === 'engine' && /^(?:default|默认)\b/i.test(parsed.args.join(' ').trim()));
    if (isSystemOwnerOnlyCmd && !this.isSystemOwner(message)) {
      return errorCard(
        '无法执行',
        spec.name === 'q'
          ? '只有系统管理员（Owner）可以解散群聊，群临时管理员无权执行 `/q`。'
          : spec.name === 'new'
            ? '只有系统管理员（Owner）可以新建规划与创建新会话群，群临时管理员仅可在当前群内协作。'
            : '该指令属于系统级或全局规划操作，只有系统管理员（Owner）可以执行，群临时管理员无此权限。',
      );
    }

    // Recorded **here**, after permission checks pass, so a refused command from an ordinary member
    // or another collaborator never overwrites the conversation's active panel `openerId`.
    this.scopeFor(conversationKey, undefined, {
      isGroup,
      message,
      openerId: message?.senderId,
    });

    try {
      return await this.dispatch(spec.name, parsed.args, { conversationKey, message });
    } catch (error) {
      this.log.warn('slash command failed', {
        command: spec.name,
        error: String(error?.message ?? error),
      });
      return errorCard('指令执行失败', String(error?.message ?? error));
    }
  }

  /**
   * Which surface a typed command came from.
   *
   * The `unbound` answer (a group the bot was added to and this channel does not manage yet) is what
   * the bind ceremony is for — until then a group is a group.
   *
   * @param {object} message
   * @returns {'p2p'|'group'|'unbound'}
   */
  surfaceFor(message) {
    if (message?.chatType !== 'group') return 'p2p';
    const state = this.state.groupState?.(message.chatId, 'group');
    return state === 'unbound' ? 'unbound' : 'group';
  }

  /**
   * Why a command is not answered here, in the reader's words.
   *
   * The distinction that has to survive into the message: these commands are not broken and not
   * removed — they belong to the **control plane**, which is the direct chat with the bot. A session
   * group is one session with one directory, fixed when it was created, so "go to another directory"
   * has nowhere to land; the honest answer says where it does land.
   */
  surfaceRefusal(spec, surface) {
    const name = `/${spec.name}`;
    if (surface === 'unbound') {
      return '这不是会话群，消息不会进入任何会话。请发送 /bind 绑定当前群，或在私聊里用 /new 会话名称 创建。';
    }
    return (
      `\`${name}\` 只在与机器人的私聊里有效。\n` +
      `这个群绑定的会话在创建时就固定了，这里不能切换工作区或会话。\n` +
      `要换工作区，请在私聊里 /workspace 或 /cd。要开新的会话群，用 /new 会话名称。`
    );
  }

  /** The commands the conversation's engine advertised, as it last advertised them. */
  engineCommandsFor(conversationKey) {
    const sessionId = this.boundSession(conversationKey);
    if (!sessionId) return [];
    try {
      const list = this.router?.ctx?.engineHub?.driverForSession?.(sessionId)?.engineCommands?.(sessionId);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  /** Lower-cased names of {@link engineCommandsFor}, for the alias rule. */
  engineCommandNames(conversationKey) {
    return new Set<string>(this.engineCommandsFor(conversationKey).map((c: any) => String(c.name).toLowerCase()));
  }

  /**
   * The engine's own commands, without the skills it also advertises.
   *
   * A skill is a directory on disk, and the Host's skill catalog lists the same ones the `/` panel
   * publishes; Codex prefixes them with `$`. What is left is what the engine itself implements.
   */
  async engineBuiltinCommands(conversationKey) {
    const list = this.engineCommandsFor(conversationKey);
    if (list.length === 0) return [];
    const sessionId = this.boundSession(conversationKey);
    const catalog = await this.harness?.skillCatalog?.(sessionId).catch(() => []);
    const skills = new Set<string>((Array.isArray(catalog) ? catalog : []).map((skill: any) => String(skill?.name ?? '').toLowerCase()));
    // A plugin skill is advertised as `plugin:skill`, and Claude Code's `mcp:` rows are MCP prompts: both
    // are listed by the Host's catalog or by `/skills`, not here.
    return list.filter((c: any) => {
      const name = String(c.name).toLowerCase();
      return !name.startsWith('$') && !name.includes(':') && !skills.has(name);
    });
  }

  /** @param {string} name @param {string[]} args */
  async dispatch(name, args, { conversationKey, message }: any) {
    switch (name) {
      case 'help': {
        const surface = this.surfaceFor(message);
        const scope = this.scopeFor(conversationKey, undefined, { isGroup: message?.chatType === 'group', message });
        return helpCard({
          commands: helpRows({ isGroup: message.chatType === 'group', surface }),
          // What the session's engine itself answers, as it last advertised it. Typed as they are, they
          // go to the engine; skills are left out, the `/` panel already lists them.
          engineCommands: await this.engineBuiltinCommands(conversationKey),
          scope,
          // **The rule is printed here because this is where the question is asked.** In a group switched
          // to 「被@才回复」, "it ignored us" has exactly one answer, and the person reading the command
          // list is the person who needs it. Shown in a group only: a direct chat has no switch.
          ...(surface === 'group' ? { subtitle: this.replyHelpSubtitle(conversationKey, message) } : {}),
        });
      }
      case 'menu':
        return this.viewStatus(conversationKey, { message });
      case 'new':
        return this.doNew(conversationKey, { message, title: args.join(' ').trim() });
      case 'model':
        return this.viewModel(conversationKey, { query: args.join(' ').trim() });
      case 'engine':
        return this.viewEngine(conversationKey, { query: args.join(' ').trim(), message });
      case 'workspace':
        return this.viewWorkspaces(conversationKey, { message, refreshHistory: true });
      case 'mode':
        return this.viewPreset(conversationKey, { query: args.join(' ').trim() });
      case 'plan':
        return this.handlePlanCommand(conversationKey, args, { message });
      case 'q':
        return this.doDisbandAsk(conversationKey, { message });
      case 'bind':
        return this.handleBindCommand(conversationKey, args, { message });
      case 'tag':
        return this.handleTagCommand(conversationKey, args, { message });
      case 'admin':
        return this.handleAdminCommand(conversationKey, args, { message });
      case 'reply':
        // The group reply switch: 被@才回复 / 任何消息都回复, per group. Same entry point as every other
        // command — the handler holds the group-only guard, because the refusal it owes a direct chat is
        // about *this* command rather than about the control plane `surfaceRefusal` speaks for.
        return this.handleReplyCommand(conversationKey, args, { message });
      case 'skills':
        // No argument: the catalog is read live on every render, so there is nothing to refresh into.
        // `hide`/`show`/`all` are handled here; **anything else is a question about the command** and
        // returns null, which is the fall-through the zero-argument rule always gave it.
        return this.handleSkillsCommand(conversationKey, args);
      case 'cd':
        return this.doChangeDirectory(conversationKey, args.join(' ').trim(), { message });
      case 'stop':
        return this.doStop(conversationKey);
      case 'btw':
        return this.doSideQuestion(conversationKey, args.join(' ').trim());
      case 'pin':
        return this.doPin(conversationKey, args.join(' ').trim(), { message });
      case 'avatar':
        return this.doAvatar(conversationKey, args.join(' ').trim(), { message });
      case 'compact':
        return this.doCompact(conversationKey);
      case 'history':
        return this.viewHistory(conversationKey, args, { message });
      case 'debug':
        return this.doDebug(args[0]);
      case 'update':
        return this.handleUpdateCommand(conversationKey, args, { message });
      case 'yolo':
        return this.handleYoloCommand(conversationKey, args);
      case 'cli':
        return this.handleCliCommand(conversationKey, { message });
      case 'env':
        return this.handleEnvCommand(conversationKey, { message });
      case 'settings':
        return this.viewSettings(conversationKey, { message });
      default:
        return unsupportedCommandCard({ name });
    }
  }

  // ── action entry ─────────────────────────────────────────────────────────────────

  /**
   * Route one button click.
   *
   * The `cid` in the value identifies the conversation the card belonged to; when it is present and
   * does not match the chat the click came from, the click is refused. That is the only thing
   * standing between a forwarded screenshot of a card and a stranger's ability to act on it.
   *
   * @param {object} input
   * @param {unknown} input.value `CardActionEvent.action.value`.
   * @param {string} input.conversationKey
   * @param {object} input.message
   * @param {(card: object) => Promise<void>} [input.replaceCard]
   * @returns {Promise<object|null>} A replacement card, or `null` when the click was not ours.
   */
  async handleAction({ value, conversationKey, message, replaceCard }: any) {
    const rawAction = readAction(value);
    if (!rawAction) return null;
    const action = {
      ...rawAction,
      ...(typeof message?.action?.option === 'string' ? { option: message.action.option } : {}),
      ...(message?.action?.formValue && typeof message.action?.formValue === 'object'
        ? { formValue: message.action.formValue }
        : {}),
      ...(typeof replaceCard === 'function' ? { replaceCard } : {}),
    };
    if (action.cid && !String(action.cid).startsWith('ou_') && action.cid !== conversationKey) {
      this.log.debug('refused a card action from another conversation', { action: action.action });
      return null;
    }

    // **A card is a second door into the same destructive commands.** `/new` typed by someone who
    // did not start the conversation is refused above; 「新对话」 *clicked* on the `/status` card used
    // to be honoured for anyone who could see the card, which is the same conversation archived by a
    // different route. The click carries the operator, so the same rule applies here.
    const kind = `${action.action}:${action.op}`;
    const senderId = message?.operator?.openId ?? message?.senderId;
    if (DESTRUCTIVE_ACTIONS.has(kind) && this.ownerGateRefuses(kind, conversationKey, { chatId: message?.chatId, senderId })) {
      return errorCard('无法执行', '这个操作会改变本群会话，只有发起对话的人可以执行。');
    }
    const access = this.checkCardAccess({ action, conversationKey, message });
    if (!access.allowed) {
      return errorCard('无法执行', access.reason);
    }

    this.scopeFor(conversationKey, undefined, { message, action });

    try {
      switch (action.action) {
        case ACTION_STATUS:
          return await this.onStatusAction(action, conversationKey, message);
        case ACTION_SESSION:
          return await this.onSessionAction(action, conversationKey, message);
        case ACTION_MODEL:
          return await this.onModelAction(action, conversationKey);
        case ACTION_WORKSPACE:
          return await this.onWorkspaceAction(action, conversationKey, message);
        case ACTION_PRESET:
          return await this.onPresetAction(action, conversationKey, message);
        case ACTION_ENGINE:
          return await this.onEngineAction(action, conversationKey, message);
        case ACTION_SKILL:
          return await this.onSkillAction(action, conversationKey);
        case ACTION_REPLY:
          return await this.onReplyAction(action, conversationKey, message);
        case ACTION_BIND:
          return await this.onBindAction(action, conversationKey, message);
        case ACTION_DISBAND:
          return await this.onDisbandAction(action, conversationKey, message);
        case ACTION_QUEUE:
          return await this.onQueueAction(action, conversationKey, message);
        case ACTION_GOAL:
          return await this.onGoalAction(action, conversationKey, message);
        case ACTION_UPDATE:
          return await this.onUpdateAction(action, conversationKey, message);
        case ACTION_CLI:
          return await this.onCliAction(action, conversationKey, message);
        case ACTION_ENV:
          return await this.onEnvAction(action, conversationKey, message);
        case ACTION_SETTINGS:
          return await this.onSettingsAction(action, conversationKey, message);
        case ACTION_UNARCHIVE:
          // The card's 「恢复会话」 button, which is the handle for a reader who is looking at the
          // archived group rather than at a command list.
          return await this.doUnarchive(conversationKey, { message });
        case ACTION_STOP: {
          // The stop button lives inside the streaming card. That card closes itself on `turn/end`,
          // so this only cancels the turn: replacing the user's own reply card with a confirmation
          // would destroy the answer they are trying to keep.
          // The card names its own conversation (`ck`); the click cannot be relied on to rebuild it — it
          // carries no thread id, and in 每人独立 mode it would name the clicker's conversation instead.
          // Trusted only within the chat the click came from, so a forwarded card stops nothing.
          const own = typeof action.ck === 'string' && chatIdOf(action.ck) === message?.chatId;
          this.cancelTurn(own ? action.ck : conversationKey);
          return null;
        }
        case ACTION_BG_TASK_STOP: {
          // One background task, not the turn. Same trust rule as the turn's stop: the card names
          // its own conversation, and a forwarded card stops nothing. The panel patches itself to
          // 「停止中…」 at once (feedback before the round-trip); the adapter's terminal update then
          // lands the real state through the ordinary event path. `stopped:false` means the task
          // had already ended — the registry edge shows that, so no error card either way.
          const own = typeof action.ck === 'string' && chatIdOf(action.ck) === message?.chatId;
          if (!own) return null;
          const targetKey = action.ck;
          const taskId = typeof action.tid === 'string' ? action.tid.trim() : '';
          const sessionId = this.boundSession(targetKey);
          if (!taskId || !sessionId || (action.sid && action.sid !== sessionId)) return null;
          if (!this.replies?.markBgTaskStopping?.(targetKey, taskId, sessionId)) return null;
          const driver = this.router?.ctx?.engineHub?.driverForSession?.(sessionId);
          void Promise.resolve(driver?.stopBackgroundTask?.(sessionId, taskId) ?? { stopped: false }).catch((error) => {
            this.log.warn('background task stop failed', {
              conversationKey: targetKey,
              asyncTaskId: taskId,
              error: String(error?.message ?? error),
            });
          });
          return null;
        }
        case ACTION_SEND_FILE: {
          // The artifact chip lives inside the finished reply card, so returning a card here would
          // replace the reply itself. Send the file as a standalone message and keep the reply intact;
          // if sending fails, notify the chat with the error card instead of failing silently.
          if (typeof action.ck === 'string' && chatIdOf(action.ck) !== message?.chatId) {
            return null;
          }
          const targetKey = typeof action.ck === 'string' ? action.ck : conversationKey;
          const targetPath = typeof action.p === 'string' ? action.p.trim() : '';
          if (targetPath) {
            const outcome = await this.doSend(targetKey, targetPath, { message, replyToCard: true });
            const summary = String(outcome?.config?.summary?.content ?? '');
            if (outcome && !summary.startsWith('已发送')) {
              await this.notify?.(targetKey, outcome, message).catch((error) => {
                this.log.warn('could not notify chat of send_file failure', {
                  chatId: chatIdOf(targetKey),
                  error: String(error?.message ?? error),
                });
              });
            }
          }
          return null;
        }
        case ACTION_EXECUTE_PLAN: {
          if (typeof action.ck === 'string' && chatIdOf(action.ck) !== message?.chatId) {
            return null;
          }
          const targetKey = typeof action.ck === 'string' ? action.ck : conversationKey;
          await this.doExecutePlan(targetKey, {
            message,
            sessionId: action.sid,
            customPrompt: typeof action.sp === 'string' ? action.sp : undefined,
          });
          return null;
        }
        default:
          return null;
      }
    } catch (error) {
      const why = String(error?.message ?? error);
      this.log.warn('card action failed', {
        action: action.action,
        error: why,
      });
      if (
        action.action === ACTION_STOP ||
        action.action === ACTION_SEND_FILE ||
        action.action === ACTION_EXECUTE_PLAN
      ) {
        // The conversation key, not just the chat: a topic's failure is reported inside that topic.
        const targetChat = typeof action.ck === 'string' ? action.ck : conversationKey;
        if (targetChat) {
          void this.notify?.(targetChat, errorCard('操作失败', why), message).catch(() => {});
        }
        return null;
      }
      return errorCard('操作失败', why);
    }
  }

  // ── /mode: the Agent preset picker ───────────────────────────────────────────────

  /**
   * The `/mode` card.
   *
   * A preset is chosen when a session is created, so this card answers two questions at once: what the
   * bound conversation runs, and what the chat's **next** conversation will run. A `query` switches
   * directly, on the same three-way rule `/model` uses.
   */
  async viewPreset(conversationKey, /** @type {{query?: any, note?: any, noteTone?: any, catalog?: any, fromAction?: boolean}} */ { query, note, noteTone, catalog: knownCatalog, fromAction }: any = {}) {
    const chatId = chatIdOf(conversationKey);
    const sessionId = this.boundSession(conversationKey);
    const engine = sessionId
      ? engineOfSession(sessionId)
      : (this.state.engineFor?.(chatId) ?? this.config.defaultEngine ?? 'dsh');
    const wanted = (query ?? '').trim();
    if (wanted) {
      const q = wanted.toLowerCase().replace(/^approval\s+/, '');
      if (['auto-approve', '免审批', '全部同意', '自动同意'].includes(q) || /^approval\s+auto$/i.test(wanted)) {
        return this.applyApprovalMode(conversationKey, 'auto', { catalog: knownCatalog });
      }
      if (['risk', 'risk-approve', '仅高危', '按情况审批', '高危审批'].includes(q) || /^approval\s+risk$/i.test(wanted)) {
        return this.applyApprovalMode(conversationKey, 'risk', { catalog: knownCatalog });
      }
      if (['manual', 'manual-approve', '每次审批', '人工审批', '逐次审批'].includes(q) || /^approval\s+manual$/i.test(wanted)) {
        return this.applyApprovalMode(conversationKey, 'manual', { catalog: knownCatalog });
      }
      if (engine === 'dsh') {
        if (['plan', '规划', '规划模式'].includes(q)) {
          return this.applyDshPlanMode(conversationKey, true, { catalog: knownCatalog });
        }
        if (['plan-off', '退出规划', '关闭规划'].includes(q)) {
          return this.applyDshPlanMode(conversationKey, false, { catalog: knownCatalog });
        }
      }
    }
    const scope = this.scopeFor(conversationKey, sessionId);
    // **Read-only inside a DSH session group.** The DSH preset is fixed when a session is created —
    // the Harness refuses to rebind one that has run a turn — whereas Cursor ACP supports live mode
    // switching (`agent` / `plan` / `ask`) at any time.
    if (this.router.isSessionGroup(conversationKey) && engine === 'dsh') {
      const catalog = knownCatalog ?? (await this.harness.presetCatalog(engine).catch(() => ({ presets: [] })));
      const fallback = catalog.presets.find((preset) => preset.isDefault);
      return groupNoticeCard({
        title: '会话群里的模式是只读的',
        text:
          '模式在会话创建时就固定了，之后无法更改。本部署的默认模式是「' +
          `${fallback?.name ?? fallback?.id ?? '未声明'}」。\n` +
          '而在群=会话的映射下，"下一个会话"是另一个群，所以这里没有可改的对象。\n' +
          '要换模式：在私聊里用 /mode 选好，再用 /new 创建新会话群；若需切换只读规划模式，可发送 /plan 或 /plan off。',
        tone: 'info',
        scope,
        noActions: !fromAction,
      });
    }
    const catalog = knownCatalog ?? (await this.harness.presetCatalog(engine, sessionId));
    const rawPending = this.state.presetFor?.(chatId);
    if (sessionId && engine !== 'dsh' && rawPending) {
      void this.state.setPreset?.(chatId, undefined);
    }
    const pending =
      sessionId && engine !== 'dsh'
        ? undefined
        : rawPending && catalog.presets.some((p) => p.id === rawPending)
          ? rawPending
          : undefined;

    if (wanted && catalog.presets.length > 0) {
      const q = wanted.toLowerCase();
      const exact = catalog.presets.find(
        (preset) => preset.id.toLowerCase() === q || (preset.name ?? '').toLowerCase() === q,
      );
      const matches = exact
        ? [exact]
        : catalog.presets.filter(
            (preset) =>
              preset.id.toLowerCase().includes(q) || (preset.name ?? '').toLowerCase().includes(q),
          );
      if (matches.length === 1) return this.applyPreset(conversationKey, matches[0].id, { catalog });
      if (matches.length === 0) {
        return this.viewPreset(conversationKey, {
          note: `没有找到「${plain(wanted, 24)}」`,
          noteTone: 'warning',
          catalog,
        });
      }
    }

    // The session's own preset, which is what the log says it runs — not what someone last clicked.
    const active = sessionId
      ? (this.harness.sessionPreset(sessionId) ?? (await this.harness.storedPreset(sessionId))) ??
        catalog.defaultId
      : catalog.defaultId;
    const kiroGovernance =
      engine === 'kiro'
        ? this.router?.ctx?.engineHub?.kiro?.workspaceGovernance?.(sessionId)
        : undefined;
    const dshDriver = engine === 'dsh' ? this.router?.ctx?.engineHub?.dsh : undefined;
    const dshPlanMode =
      dshDriver && typeof dshDriver.getPlanMode === 'function'
        ? // `getPlanMode` returns a boolean; reading `.active` off it made the toggle always show 「未开启」.
          { active: Boolean(sessionId && dshDriver.getPlanMode(sessionId) === true) }
        : undefined;
    return presetCard({
      presets: catalog.presets,
      active,
      pending,
      defaultId: catalog.defaultId,
      broken: catalog.broken,
      // Unknown counts as "not started": the select call is the authority, and it reports the lock.
      // Cursor ACP supports switching modes (`agent` / `plan` / `ask`) live at any point in a session.
      appliesNow: sessionId
        ? engine !== 'dsh' || this.harness.sessionStarted(sessionId) !== true
        : false,
      approvalMode: this.config.approvalMode ?? 'auto',
      ...(kiroGovernance ? { kiroGovernance } : {}),
      ...(dshPlanMode ? { dshPlanMode } : {}),
      ...(engine === 'codex'
        ? { codexYolo: { active: this.config.codexYolo === true } }
        : {}),
      scope,
      note,
      noteTone,
    });
  }
}

/**
 * The per-command families, attached as mixins.
 *
 * **Why a mixin and not free functions.** A call-graph reading of this class says its methods are one
 * connected component — `handleText` reaches 45 of them and `handleAction` 50, with heavy overlap — so
 * converting them to free functions would mean rewriting ~200 `this.` call sites to pass a registry: a
 * behaviour change with no structural payoff. Attaching an object of methods to the prototype moves the
 * code and nothing else.
 *
 * The cost is discoverability, so this list is the index: each file below is one command family.
 */
Object.assign(
  CommandRegistry.prototype,
  presetHandlers,
  skillsHandlers,
  sessionsHandlers,
  modelHandlers,
  workspaceHandlers,
  groupsHandlers,
  membersHandlers,
  adminHandlers,
  replyHandlers,
  turnHandlers,
  engineHandlers,
  avatarHandlers,
  cliHandlers,
  envHandlers,
  settingsHandlers,
);
