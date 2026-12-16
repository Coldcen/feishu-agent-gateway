/**
 * `/reply`: the group reply switch, one group at a time.
 *
 * The deployment configures a default (`groupReplyMode`, 任何消息都回复 unless changed), and a group can
 * disagree with it. That is the whole feature: a session group is shared, so whether every line in it
 * becomes a prompt is a property of *that* group — the group with an audience switches to 被@才回复
 * without touching a deployment-wide setting, and a group whose default was changed by hand can go back.
 *
 * **The override is stored per chat and defaults to absent.** `undefined` means "follow the deployment",
 * not "a third mode": it is what `/reply default` writes, and it is the state every group was already in
 * before this command existed — so a change to the configured default moves exactly the groups that never
 * spoke for themselves.
 *
 * @module src/channels/feishu/commands/handlers/reply
 */

import { errorCard, infoCard, replyModeCard, REPLY_MODE_LABEL } from '../../cards/index.js';
import { REPLY_VIEW } from '../../cards/design/actions.js';
import { contextReadsFor, replyModeFor } from '../../../../shared/config.js';
import { chatIdOf } from '../../bridge/session/router.js';

/**
 * What a typed argument means, in both languages and in the spellings people actually use.
 *
 * `default` (and its aliases) is the third state and not a mode: it clears the override so the group
 * follows the deployment again.
 */
const REPLY_CHOICE = {
  mention: 'mention',
  at: 'mention',
  '@': 'mention',
  '被@': 'mention',
  '仅@': 'mention',
  all: 'all',
  any: 'all',
  every: 'all',
  '任何': 'all',
  '全部': 'all',
  '所有': 'all',
  default: undefined,
  reset: undefined,
  follow: undefined,
  '默认': undefined,
  '跟随': undefined,
};

export const replyHandlers = {
  /**
   * `/reply [mention|all|default]` — with no argument, the card that shows and changes the switch.
   *
   * @param {string} conversationKey
   * @param {string[]} args
   * @param {{message?: object}} [input]
   */
  async handleReplyCommand(this: any, conversationKey, args: any = [], { message }: any = {}) {
    const chatId = this.replyChatId(conversationKey, message);
    const guard = this.replySurfaceGuard(chatId, message);
    if (guard) return guard;
    const wanted = String(args[0] ?? '').trim().toLowerCase();
    if (!wanted) return this.viewReplyMode(conversationKey, { message });
    // `undefined` is a legitimate answer here (「跟随全局设置」), so membership is tested with `in` rather
    // than with a truthiness check that could not tell "clear it" from "not a choice".
    if (!(wanted in REPLY_CHOICE)) {
      return this.viewReplyMode(conversationKey, {
        message,
        note: `没有认出「${wanted}」，可以填 mention、all 或 default。`,
        noteTone: 'warning',
      });
    }

    const mode = REPLY_CHOICE[wanted];
    const note = await this.applyReplyMode(chatId, mode, 'typed');
    return this.viewReplyMode(conversationKey, { message, note, noteTone: 'success' });
  },

  /**
   * The click behind each row of the `/reply` card.
   *
   * `v: 'default'` clears the override; anything else is one of the two modes. The value is read back
   * through `readAction`, so a card from another conversation has already been refused by the chat check
   * in `CommandRegistry#handleAction`.
   *
   * @param {{v?: string, [key: string]: unknown}} action
   * @param {string} conversationKey
   * @param {object} message
   */
  async onReplyAction(this: any, action, conversationKey, message) {
    const chatId = this.replyChatId(conversationKey, message);
    // **No shape guard here, and that is deliberate.** A `card.action.trigger` event carries no
    // `chatType` at all (see `normalizeCardAction` in the vendored SDK), so a guard that read one would
    // refuse every real click while passing a hand-built test message. It is not needed either: this card
    // is rendered by `handleReplyCommand`, which refuses a direct chat, and the value's `cid` has already
    // been checked against the chat the click came from — so a card whose buttons are reachable here can
    // only have come from a group.
    if (!chatId) return errorCard('无法确定聊天', '这次点击没有带 chat_id，无法确定要修改哪个群。');

    if (action?.op === REPLY_VIEW) {
      return this.viewReplyMode(conversationKey, { message });
    }

    if (typeof action?.ctx === 'string') {
      const value = action.ctx === 'on' ? true : action.ctx === 'off' ? false : action.ctx === 'default' ? undefined : null;
      if (value === null) return errorCard('无法识别这个选项', '这张卡片已经过期，请重新发送 `/reply`。');
      await this.state.setContextReads?.(chatId, value);
      this.log?.info?.('the group context switch was changed', { chatId, value: value ?? 'default' });
      const on = contextReadsFor({ config: this.config, state: this.state, chatId });
      return this.viewReplyMode(conversationKey, {
        message,
        note: value === undefined ? `群聊上下文已回到全局设置（当前：${on ? '开' : '关'}）。` : `本群群聊上下文已${on ? '开启' : '关闭'}。`,
        noteTone: 'success',
      });
    }

    // A value with no `v` is not "clear it" — it is a card this handler cannot read, and the honest
    // answer is the stale-card refusal rather than a write nobody asked for.
    const wanted = typeof action?.v === 'string' ? action.v : '';
    const mode = wanted === 'default' ? undefined : REPLY_CHOICE[wanted];
    if (wanted !== 'default' && mode === undefined) {
      return errorCard('无法识别这个选项', '这张卡片已经过期，请重新发送 `/reply`。');
    }
    await this.applyReplyMode(chatId, mode, 'card');
    return this.viewReplyMode(conversationKey, {
      message,
      note: this.replyNote(mode),
      noteTone: 'success',
    });
  },

  /**
   * Write the choice and answer with the line that confirms it.
   *
   * **One place, because both entry points change the same fact** — the typed command and the card's rows
   * run the identical write and the identical confirmation, so the two can never drift into saying
   * different things about the same state. `via` lands in the log, where a switch that changed without
   * anyone remembering clicking is worth being able to tell apart.
   *
   * **Who may run it is the registry's rule, not a new one here.** `/reply` is `destructive`, so
   * `ownerOnlyCommands` plus the owner-or-administrator test gate the typed path, and
   * `REPLY_SELECT` is listed in the registry's `DESTRUCTIVE_ACTIONS` so a click is gated identically.
   * Adding an `isAdmin` check *here* would make this switch stricter than `/new` or `/q`, which any group
   * owner may run — and the difference between the two doors is the inbound gate's, not this command's:
   * a card click never passes it (see the note in {@link replyHandlers.onReplyAction}).
   *
   * @param {string} chatId
   * @param {'mention'|'all'|undefined} mode `undefined` clears the override.
   * @param {'typed'|'card'} via
   * @returns {Promise<string>} The confirmation line for {@link replyHandlers.viewReplyMode}.
   */
  async applyReplyMode(this: any, chatId, mode, via) {
    await this.state.setReplyMode?.(chatId, mode);
    this.log?.info?.('the group reply switch was changed', { chatId, mode: mode ?? 'default', via });
    return this.replyNote(mode);
  },

  /** What the reader is told after the switch moved. */
  replyNote(this: any, mode) {
    return mode === undefined
      ? `本群已回到全局设置（当前：${REPLY_MODE_LABEL[this.config.groupReplyMode] ?? '任何消息都回复'}）。`
      : `本群已改为「${REPLY_MODE_LABEL[mode] ?? mode}」。`;
  },

  /**
   * `/help`'s subtitle inside a group: what the reply switch is doing right now.
   *
   * It rides the cheat sheet rather than a card of its own because the reader who needs it is the one
   * asking what this group can do — and because the alternative is a reader concluding that a bot which
   * stayed quiet is a bot that is broken.
   *
   * @param {string} conversationKey
   * @param {object} message
   */
  replyHelpSubtitle(this: any, conversationKey, message) {
    const chatId = this.replyChatId(conversationKey, message);
    const mode = replyModeFor({ config: this.config, state: this.state, chatId });
    const override = this.state.replyModeFor?.(chatId);
    return (
      `本群当前：${REPLY_MODE_LABEL[mode] ?? '任何消息都回复'}` +
      `${override ? '（本群单独设置）' : '（跟随全局默认）'} · 用 /reply 修改 · 被@才回复时命令也要 @本机器人`
    );
  },

  /**
   * Render the switch as it stands.
   *
   * @param {string} conversationKey
   * @param {{message?: object, note?: string, noteTone?: 'success'|'warning'|'error'}} [input]
   */
  viewReplyMode(this: any, conversationKey, { message, note, noteTone }: any = {}) {
    const chatId = this.replyChatId(conversationKey, message);
    const override = this.state.replyModeFor?.(chatId);
    const scope = this.scopeFor(conversationKey, this.boundSession?.(conversationKey));
    return replyModeCard({
      // The same resolver the inbound gate uses, so the card can never promise a rule the gate is not
      // applying — the two used to be the same disagreement as `/help`'s 仅管理员 versus the actual gate.
      effective: replyModeFor({ config: this.config, state: this.state, chatId }),
      override,
      global: this.config.groupReplyMode,
      scope,
      note,
      noteTone,
      context: {
        effective: contextReadsFor({ config: this.config, state: this.state, chatId }),
        override: this.state.contextReadsFor?.(chatId),
        global: this.config.groupContext !== false,
      },
    });
  },

  /**
   * The chat the switch belongs to.
   *
   * `message.chatId` first, because that is what the inbound gate reads; the conversation key is the
   * fallback for a card click that somehow carries no chat (a key's prefix is the chat id).
   */
  replyChatId(conversationKey, message) {
    return message?.chatId ?? chatIdOf(conversationKey);
  },

  /**
   * **A direct chat has no group switch.** The guard for the **typed** path, where the chat's shape is
   * known from the message.
   *
   * Accepting the command in a direct chat would store an override for a chat the gate never consults,
   * which looks exactly like success until someone checks. The refusal says what the command is and where
   * it lands, the same shape `/add-admin` uses for a grant with no group to apply to.
   *
   * A click is guarded differently and by construction — see {@link
   * replyHandlers.onReplyAction}: the event carries no `chatType`.
   *
   * @returns {object|undefined} A refusal card, or `undefined` to proceed.
   */
  replySurfaceGuard(chatId, message) {
    if (!chatId) return errorCard('无法确定聊天', '这条消息没有带 chat_id，无法确定要修改哪个群。');
    if (message?.chatType !== 'group') {
      return infoCard(
        '只在会话群里有效',
        '群回复开关是**群维度**的：被@才回复 / 任何消息都回复，每个会话群各自决定。\n' +
          '私聊里没有需要开关的对象——机器人对私聊永远回复。\n' +
          '要改整个部署的默认值，请在 WebUI 的插件设置里改「群回复开关」。',
      );
    }
    return undefined;
  },
};
