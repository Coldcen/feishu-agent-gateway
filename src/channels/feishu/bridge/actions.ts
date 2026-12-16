/**
 * The card-action router: one click, one toast, at most one card update.
 *
 * Feishu's card callback expects an answer within a few seconds, and the SDK only writes that answer
 * after the handler returns — so a handler that awaits a model call has already lost. The README is
 * explicit about the consequence: "A slow handler therefore delays the response past Feishu's
 * callback timeout — for heavy work, prefer detaching it and reflecting progress via a card update."
 *
 * So this router splits every click in two:
 *
 *  1. **Decide, synchronously.** Which handler owns this action, and is it even valid? A stale or
 *     foreign click is answered with a toast saying so, which is much better than a card that
 *     silently does nothing.
 *  2. **Act, detached.** The card update is fired without being awaited. The user has already been
 *     told the click landed; the card catching up a moment later is the expected behaviour.
 *
 * The return value is the SDK's own `CardActionResponse` shape, so it goes back to Feishu verbatim.
 *
 * @module src/channels/feishu/bridge/actions
 */

import { ACTION_RETRY } from '../cards/stream/recovery.js';
import { engineOfSession } from '../../../engines/catalog.js';
import { formatEngineError } from '../../../engines/diagnostics.js';
import {
  ACTION_APPROVE,
  ACTION_APPROVE_SESSION,
  ACTION_ENV,
  ACTION_EXECUTE_PLAN,
  ACTION_FEED_PIN,
  ACTION_PANEL_CLOSE,
  ACTION_QUESTION_SUBMIT,
  ACTION_REJECT,
  ACTION_SEND_FILE,
  ACTION_STOP,
  ENV_INSTALL,
  readAction,
} from '../cards/design/actions.js';
import { closedPanelCard } from '../cards/notice.js';
import { chatIdOf } from './session/router.js';

/** A toast, in the SDK's vocabulary. */
const toast = (type, content) => ({ toast: { type, content } });

/** The actions that belong to the human-in-the-loop bridge. */
const HITL_ACTIONS = new Set<any>([ACTION_APPROVE, ACTION_APPROVE_SESSION, ACTION_REJECT, ACTION_QUESTION_SUBMIT]);
/**
 * The one action a reply card can carry: retry, on the card of a turn that produced nothing usable.
 *
 * The rating and copy buttons are gone — see `lib/cards/recovery.js`.
 */
const RECOVERY_ACTIONS = new Set<any>([ACTION_RETRY]);

export class CardActionRouter {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {import('./hitl.js').HitlBridge} options.hitl
   * @param {import('../commands/registry.js').CommandRegistry} options.commands
   * @param {import('./reply/index.js').ReplyManager} options.replies
   * @param {object} options.router The session router, for a retry and the click's conversation.
   * @param {(event: object, card: object) => Promise<void>} options.replaceCard Replaces the card a
   *   button was clicked on, in place.
   * @param {(event: object) => Promise<void>} [options.closeCard] Recalls/deletes a control panel card
   *   when the user clicks "✕ 关闭", falling back to collapsing it in place.
   * @param {{info: Function, warn: Function, debug: Function, error: Function}} options.log
   * @param {(input: {messageId?: string, fileKeys?: string[]}) => Promise<object[]>} [options.downloadImages]
   *   Re-fetches the images a retried question carried; injected because the downloader owns the
   *   credentials, not this router.
   * @param {import('../../../shared/diagnostics.js').Trail} [options.trail]
   */
  constructor({ hitl, commands, replies, router, replaceCard, closeCard, log, downloadImages, trail, panels }: any) {
    this.hitl = hitl;
    this.commands = commands;
    this.replies = replies;
    this.router = router;
    this.replaceCard = replaceCard;
    this.closeCard = closeCard;
    this.log = log;
    /** Re-fetches the images a retried question carried; undefined when nothing can download. */
    this.downloadImages = downloadImages;
    /**
     * Failure trail, optional so the router can be built without one in tests.
     *
     * **Every click is recorded here, whatever it does.** A card action that is refused, or that
     * carries a value the reader cannot parse, returns cleanly and leaves no other trace: the person
     * sees a button that does nothing, and the operator sees a channel that looks idle. Two diagnoses
     * in one day were spent on exactly that, so the click itself is now an event.
     */
    this.trail = trail;
    this.panels = panels;
  }

  /**
   * Route one click.
   *
   * Returns the response for Feishu; every card update it triggers is detached.
   *
   * @param {object} event The SDK's `CardActionEvent`.
   * @returns {Promise<object|undefined>|object|undefined}
   */
  dispatch(event) {
    if (this.panels) {
      const resolved = this.panels.resolve(event);
      if (resolved.reason) return toast('warning', resolved.reason);
      event = resolved.event;
    }
    const value = readAction(event?.action?.value);
    /** Where the click came from — the only part of this that is never in the card's own value. */
    const where = {
      chatId: event?.chatId ?? null,
      messageId: event?.messageId ?? null,
      operator: event?.operator?.openId ?? null,
    };
    if (!value) {
      this.log.warn('a card action carried no readable value', where);
      this.trail?.recordAlways?.('card.action', { ...where, action: null, outcome: 'unreadable' });
      return undefined;
    }

    if (HITL_ACTIONS.has(value.action)) {
      const access = this.commands?.checkCardAccess?.({
        action: value,
        conversationKey: this.conversationKeyFor(event),
        message: event,
      });
      if (access && !access.allowed) {
        this.trail?.recordAlways?.('card.action', {
          ...where,
          action: value.action,
          kind: 'hitl',
          outcome: 'forbidden',
        });
        return toast('warning', access.reason);
      }
      // The HITL bridge owns its own toasts and settles the waiting request itself; it is one card
      // update, which fits comfortably inside the callback budget.
      this.trail?.recordAlways?.('card.action', {
        ...where,
        action: value.action,
        kind: 'hitl',
        outcome: 'dispatched',
      });
      return this.hitl.handleAction(event);
    }

    if (RECOVERY_ACTIONS.has(value.action)) {
      this.trail?.recordAlways?.('card.action', {
        ...where,
        action: value.action,
        kind: 'recovery',
        outcome: 'dispatched',
      });
      return this.onRetry(value, event);
    }

    if (value.action === ACTION_PANEL_CLOSE) {
      this.trail?.recordAlways?.('card.action', {
        ...where,
        action: value.action,
        kind: 'panel_close',
        outcome: 'dispatched',
      });
      return this.onPanelClose(value, event);
    }

    if (value.action === ACTION_FEED_PIN) {
      this.trail?.recordAlways?.('card.action', {
        ...where,
        action: value.action,
        kind: 'feed_pin',
        outcome: 'dispatched',
      });
      return this.onFeedPin(value, event);
    }

    this.trail?.recordAlways?.('card.action', {
      ...where,
      action: value.action,
      op: typeof value.op === 'string' ? value.op : undefined,
      kind: 'command',
      outcome: 'dispatched',
    });
    return this.onCommand(value, event);
  }

  /**
   * The reader's own feed-pin toggle. The badge is per-user (`user_ids`), so any member of the
   * chat may pin or unpin their own view — no admin gate. The API call and the button's redraw
   * are detached: the callback budget is a few seconds, and a PATCH plus a card write must not
   * sit inside it.
   */
  onFeedPin(value, event) {
    const conversationKey =
      (typeof value.ck === 'string' && value.ck) || this.conversationKeyFor(event);
    const openId = event?.operator?.openId;
    // A card click carries no chat type (the SDK's card action has none), so it is not guessed here:
    // `toggleFeedPin` resolves it from what is known about the chat, asking Feishu as a last resort.
    const chatType = event?.chatType === 'group' || event?.chatType === 'p2p' ? event.chatType : undefined;
    if (!conversationKey || typeof openId !== 'string') {
      return toast('info', '无法识别这次点击的来源');
    }
    const wantPin = value.on === 1;
    // The clicked button's `on` decides the direction: it was rendered from the clicker's own
    // view, while the process only remembers the last auto pin (scoped to the turn's sender).
    const want = value.on === 1 ? 1 : value.on === 0 ? 0 : undefined;
    void Promise.resolve(this.replies?.toggleFeedPin?.(conversationKey, openId, chatType, want))
      .then((pinned) => {
        // The toast above is immediate (callback budget); the trail row records what the detached
        // API call actually did, so a silent no-op is diagnosable without debug logging.
        this.trail?.recordAlways?.('feed.pin', {
          chatId: event?.chatId ?? null,
          conversationKey,
          operator: openId,
          chatType,
          want,
          outcome: pinned === undefined ? 'unavailable' : pinned ? 'pinned' : 'unpinned',
        });
        if (pinned === undefined) {
          // Logged at warn: this is the failure a reader sees as "the pin will not come down".
          this.log.warn('feed pin toggle unavailable', { conversationKey, wantPin, chatType });
        }
      })
      .catch((error) => {
        this.trail?.recordAlways?.('feed.pin', {
          chatId: event?.chatId ?? null,
          conversationKey,
          operator: openId,
          chatType,
          want,
          outcome: 'error',
          error: String(error?.message ?? error),
        });
        this.log.warn('feed pin toggle failed', { conversationKey, error: String(error?.message ?? error) });
      });
    // Worded as a request, not a result: the API call runs after the callback answers, and the
    // button's own colour is what reports whether it took.
    return toast('info', wantPin ? '正在置顶到消息列表…' : '正在取消置顶…');
  }

  /**
   * Re-run the prompt that produced a reply.
   *
   * A retry is a new turn in the same session, resubmitted from the card's own record of the
   * question, so the conversation keeps its history instead of starting over.
   */
  onRetry(value, event) {
    const cardId = value.cid;
    const prompt = this.replies.promptForRetry(cardId) ?? value.q;
    const sessionId = this.replies.sessionForRetry(cardId) ?? value.sid;
    // An image-only question has no text at all, so the attachment identity is what makes it
    // retryable: without it the button would be offered on a card it cannot act on.
    const attachments = {
      messageId: value.mid,
      fileKeys: Array.isArray(value.ik) ? value.ik : [],
    };
    if ((!prompt && attachments.fileKeys.length === 0) || !sessionId) {
      return toast('info', '这条回复已经不在可重试的范围内了');
    }

    // **The click must come from the chat that owns the session.** Everything else in the value —
    // `sid`, `q`, the image keys — is data a forwarded card carries with it, and data is not
    // authority: without this check, forwarding a failure card into another chat handed its reader a
    // button that cancels the original conversation's running turn and injects a prompt into it. The
    // command actions already refuse foreign clicks; the recovery action skipped that gate entirely.
    const boundKey = this.router.conversationFor?.(sessionId);
    if (!boundKey || !event?.chatId || chatIdOf(boundKey) !== event.chatId) {
      return toast('info', '这张卡片不属于当前聊天，无法在这里重试');
    }
    const access = this.commands?.checkCardAccess?.({
      action: value,
      conversationKey: boundKey,
      message: event,
    });
    if (access && !access.allowed) {
      return toast('warning', access.reason);
    }
    // A retry replaces a turn that **failed**. When a newer turn is already streaming, the cancel
    // below would kill it to re-ask an old question — so an old card's retry steps aside instead.
    if (this.replies.isActive(boundKey)) {
      return toast('info', '正在生成新的回复，等它结束后再重试');
    }

    void (async () => {
      let opened = false;
      try {
        const controller = this.router.controller;
        // Cancel anything still running first, so a retry cannot end up queued behind the turn it is
        // meant to replace.
        try {
          await Promise.resolve(controller.cancel({ sessionId }));
        } catch {
          // Nothing running is the normal case.
        }
        // Re-fetched, not remembered: the durable copy of an image is the one in Feishu.
        const images = this.downloadImages ? await this.downloadImages(attachments) : [];
        if (!prompt && images.length === 0) {
          this.log.warn('a retry had nothing left to send', { cardId });
          return;
        }
        this.replies?.noteTrigger?.(boundKey, {
          chatId: event?.chatId ?? chatIdOf(boundKey),
          messageId: attachments.messageId || event?.messageId,
          senderId: event?.operator?.openId,
          text: prompt,
        });
        if (attachments.fileKeys.length > 0 && attachments.messageId) {
          this.replies?.noteAttachments?.(boundKey, attachments);
        }
        if (typeof this.replies?.rollover === 'function') {
          this.replies.rollover({ conversationKey: boundKey, sessionId, prompt });
          opened = true;
        }
        await controller.prompt(
          {
            requestId: `feishu-retry:${cardId}:${Date.now()}`,
            sessionId,
            mode: 'queue',
            content: [...(prompt ? [{ type: 'text', text: prompt }] : []), ...images],
          },
          AbortSignal.timeout(30_000),
        );
      } catch (error) {
        this.log.warn('retry failed', { error: String(error?.message ?? error) });
        if (opened) {
          this.replies?.finalize?.(boundKey, {
            reason: 'error',
            errorText: formatEngineError(error, { engine: engineOfSession(sessionId) }),
          });
        }
      }
    })();

    return toast('success', '正在重新生成…');
  }

  /**
   * The conversation a click belongs to.
   *
   * **Derived from the event, not read out of the button value.** A value that travelled between chats
   * must not be able to address a conversation it does not belong to, so the key is the chat the click
   * arrived in; the card's own `cid` is then compared against it by the caller and a mismatch is
   * refused with a word. Deriving it used to be harder — a card could name a per-person or per-topic
   * conversation, and neither the operator nor the (absent) thread id could always rebuild it — and
   * that whole fallback is gone with the feature: one chat is one conversation.
   */
  conversationKeyFor(event) {
    const chatKey = this.router.conversationKey({ chatId: event?.chatId });
    // **A card in a topic belongs to that topic's conversation.** The click carries only the chat, so
    // the card's own `cid` / `ck` names the topic — trusted only when it is a topic *of this chat*,
    // which keeps a forwarded card from steering another chat's session.
    const value = readAction(event?.action?.value) ?? event?.action?.value;
    const named = [value?.cid, value?.ck].find((key) => typeof key === 'string' && key);
    if (named && event?.chatId && chatIdOf(named) === event.chatId && named.startsWith(`${event.chatId}:t:`)) {
      return named;
    }
    return chatKey;
  }

  /**
   * Dismiss and remove a control panel card when the user clicks "✕ 关闭".
   */
  onPanelClose(value, event) {
    const conversationKey = this.conversationKeyFor(event);
    if (
      typeof value.cid === 'string' &&
      value.cid &&
      !value.cid.startsWith('ou_') &&
      value.cid !== conversationKey
    ) {
      return toast('info', '这张卡片不属于你当前的对话，无法在这里关闭');
    }
    const access = this.commands?.checkCardAccess?.({
      action: value,
      conversationKey,
      message: event,
    });
    if (access && !access.allowed) {
      return toast('warning', access.reason);
    }
    const dismiss = this.closeCard
      ? () => this.closeCard(event)
      : () => this.replaceCard(event, closedPanelCard());
    void Promise.resolve()
      .then(() => dismiss())
      .catch((error) => {
        this.log.warn('failed to close panel card', {
          messageId: event?.messageId,
          error: String(error?.message ?? error),
        });
      });
    return toast('info', '面板已关闭');
  }

  /**
   * A click on one of the control cards.
   *
   * The registry renders the replacement card; the click is acknowledged before that lands.
   */
  onCommand(value, event) {
    const conversationKey = this.conversationKeyFor(event);
    // The registry refuses this click without a word, so the toast must not claim it landed.
    if (
      typeof value.cid === 'string' &&
      value.cid &&
      !value.cid.startsWith('ou_') &&
      value.cid !== conversationKey
    ) {
      return toast('info', '这张卡片不属于你当前的对话，请自己发送指令打开');
    }
    const access = this.commands?.checkCardAccess?.({
      action: value,
      conversationKey,
      message: event,
    });
    if (access && !access.allowed) {
      return toast('warning', access.reason);
    }
    let resolveInitialInstallCard: (() => void) | undefined;
    const initialInstallCard = value.action === ACTION_ENV && value.op === ENV_INSTALL
      ? new Promise<void>((resolve) => { resolveInitialInstallCard = resolve; })
      : undefined;
    void this.commands
      .handleAction({
        value: event?.action?.value,
        conversationKey,
        message: event,
        replaceCard: async (card) => {
          // Installer output can arrive before Feishu accepts the first card update.
          if (initialInstallCard) await initialInstallCard;
          return this.replaceCard(event, card);
        },
      })
      .then((card) => {
        if (!card) return undefined;
        // The card the button sits on is replaced in place, which is what makes a picker feel like a
        // control rather than a form submission.
        return this.replaceCard(event, card);
      })
      .catch((error) => {
        const why = String(error?.message ?? error);
        // **Both ends were silent.** A `replaceCard` failure left the user with a button that did
        // nothing — no toast, no card change — and the operator with no trail record to explain why.
        // Now the failure is always in the trail so "I pressed the button and nothing happened" can
        // be answered with a fact rather than a guess.
        this.trail?.recordFailure?.('card.action.update-failed', {
          chatId: event?.chatId,
          messageId: event?.messageId,
          operator: event?.operator?.openId,
          action: value.action,
          error: why,
        });
        this.log.warn('a card action produced no update', {
          action: value.action,
          error: why,
        });
      })
      .finally(() => resolveInitialInstallCard?.());
    return toast(
      'success',
      value.action === ACTION_STOP
        ? '正在停止…'
        : value.action === ACTION_SEND_FILE
          ? '正在发送文件…'
          : value.action === ACTION_EXECUTE_PLAN
            ? '已开始执行计划…'
            : value.action === 'update' && value.op === 'run'
              ? '正在启动更新…'
              : (value.action === 'update' || value.action === 'cli') && value.op === 'perms'
                ? '正在检测权限…'
                : value.action === 'status' && value.op === 'compact'
                  ? '正在压缩上下文…'
              : (value.action === 'status' && value.op === 'doctor') || (value.action === 'env' && value.op === 'view')
                ? '正在执行自检…'
                : value.action === 'cli' && value.op === 'login'
                  ? '正在发起授权…'
                  : value.action === 'cli' && value.op === 'verify'
                    ? '正在验证登录…'
                    : value.action === 'cli' && value.op === 'bind'
                      ? '正在绑定应用…'
                    : value.action === 'session' && value.op === 'dir_native'
                      ? '正在打开电脑文件夹选择窗…'
                      : '已收到',
    );
  }
}
