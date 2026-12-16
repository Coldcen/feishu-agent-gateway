/** Private control cards in ordinary groups, with legacy public delivery as the fallback. */
import { randomBytes } from 'node:crypto';
import { readAction } from '../cards/design/actions.js';
import { closedPanelCard } from '../cards/notice.js';
import { channelFor } from '../client/connection.js';
import { cardRouting } from './reply/delivery.js';

type PanelRoute = {
  message: any;
  recipient: string;
  messageId?: string;
  publicMessageId?: string;
  expiresAt: number;
};
const PANEL_TTL_MS = 30 * 60_000;
const MAX_PANELS = 500;

export class PanelDelivery {
  routes = new Map<string, PanelRoute>();
  /** Answers whether a chat is a topic-mode group (话题群), where every card stays public in its topic. */
  isTopicGroup?: (chatId: string) => boolean;
  constructor(public connection: any, public openApi: any, public log: any) {}

  private prune() {
    for (const [key, route] of this.routes) {
      if (route.expiresAt <= Date.now()) this.routes.delete(key);
    }
    while (this.routes.size >= MAX_PANELS) this.routes.delete(this.routes.keys().next().value!);
  }

  private async channel() {
    const channel = await channelFor(this.connection);
    if (!channel) throw new Error('the Feishu connection is not available');
    return channel;
  }

  /** Each callback carries an opaque handle; conversation authority stays in this process. */
  private cardFor(card: any, key: string, recipient: string) {
    const copy = structuredClone(card);
    const stamp = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node.value && typeof node.value === 'object' && typeof node.value.action === 'string') {
        node.value = { ...node.value, pd: key, uid: recipient };
      }
      for (const child of Object.values(node)) stamp(child);
    };
    stamp(copy);
    if (copy.header) {
      const previous = copy.header.subtitle?.content;
      copy.header.subtitle = { tag: 'plain_text', content: previous && !previous.includes('仅你可见') ? `${previous} · 仅你可见` : previous || '仅你可见' };
    }
    return copy;
  }

  private async sendPublic(message: any, card: object) {
    return (await this.channel()).send(message.chatId, { card }, cardRouting(message));
  }

  private async sendPrivate(message: any, recipient: string, card: object) {
    this.prune();
    const key = randomBytes(9).toString('base64url');
    const route: PanelRoute = { message: { ...message }, recipient, expiresAt: Date.now() + PANEL_TTL_MS };
    this.routes.set(key, route);
    try {
      route.messageId = await this.openApi.sendEphemeralCard(
        message.chatId, recipient, this.cardFor(card, key, recipient),
      );
      return { messageId: route.messageId, private: true, panelKey: key };
    } catch (error) {
      this.routes.delete(key);
      throw error;
    }
  }

  async send(message: any, card: object, { allowPublicFallback = true } = {}) {
    const recipient = message.senderId ?? message.operator?.openId;
    const senderIsBot =
      message.senderIsBot === true || message.senderType === 'bot' || message.senderType === 'app';
    if (message.chatType !== 'group' || senderIsBot || message.threadId || message.chatMode === 'topic' ||
        this.isTopicGroup?.(message.chatId) === true) {
      return this.sendPublic(message, card);
    }
    if (!recipient || !this.openApi?.sendEphemeralCard) {
      if (!allowPublicFallback) throw new Error('private group card delivery is unavailable');
      return this.sendPublic(message, card);
    }
    try {
      return await this.sendPrivate(message, recipient, card);
    } catch (error) {
      if (!allowPublicFallback) throw error;
      this.log?.debug?.('private group card is falling back to public delivery', {
        chatId: message.chatId, error: String(error?.message ?? error),
      });
      return this.sendPublic(message, card);
    }
  }

  /** Complete a command card without relying on a click to supply a callback token. */
  async updateSent(message: any, sent: { messageId: string; panelKey?: string; private?: boolean }, card: object) {
    const key = sent.panelKey;
    const route = key ? this.routes.get(key) : undefined;
    // Feishu rejects message-ID patches for cards sent through the ephemeral endpoint.
    if (!sent.private) {
      try {
        if (this.openApi?.patchMessageCard) {
          await this.openApi.patchMessageCard(sent.messageId, card);
        } else {
          await (await this.channel()).updateCard(sent.messageId, card);
        }
        return;
      } catch (error) {
        this.log?.debug?.('command card update failed; sending a replacement', {
          messageId: sent.messageId, error: String(error?.message ?? error),
        });
      }
    }
    // Deliver the result before removing the placeholder. Use the original visibility and routing.
    const replacement = sent.private
      ? await this.sendPrivate(message, route?.recipient ?? message.senderId ?? message.operator?.openId, card)
      : await this.sendPublic(message, card);
    try {
      if (sent.private) {
        await this.openApi.deleteEphemeralCard(sent.messageId);
        if (key) this.routes.delete(key);
      } else {
        await this.openApi.deleteMessage(sent.messageId);
      }
    } catch (error) {
      this.log?.debug?.('could not remove the replaced command card', {
        messageId: sent.messageId, error: String(error?.message ?? error),
      });
    }
    return replacement;
  }

  /** Keep the original conversation and thread routing for delivery errors. */
  async sendError(message: any, text: string) {
    return (await this.channel()).send(message.chatId, { text }, cardRouting(message));
  }

  /** Only the recipient of the issued private card may operate it. */
  resolve(event: any): { event?: any; reason?: string } {
    const action = readAction(event?.action?.value);
    if (!action?.pd) return { event };
    const route = this.routes.get(action.pd);
    if (!route || route.expiresAt <= Date.now()) {
      this.routes.delete(action.pd);
      return { reason: '卡片已失效，请在原群重新发送指令打开' };
    }
    if (route.recipient !== event?.operator?.openId || route.messageId !== event?.messageId ||
        event.chatId !== route.message.chatId) {
      return { reason: '这张卡片仅供发起人操作，请在群里自行发送指令打开' };
    }
    return { event: { ...event, panelDelivery: action.pd, panelUpdateAfter: Date.now() + 600 } };
  }

  /** True when this event addresses an issued private card, including an expired handle. */
  owns(event: any) {
    return Boolean(event?.panelDelivery || readAction(event?.action?.value)?.pd);
  }

  async replace(event: any, card: object) {
    const key = event?.panelDelivery ?? readAction(event?.action?.value)?.pd;
    const route = this.routes.get(key);
    if (!route || route.expiresAt <= Date.now()) return;
    if (route.publicMessageId) {
      try {
        await (await this.channel()).updateCard(route.publicMessageId, card);
        return;
      } catch (error) {
        if (!/status code 400|invalid|expired|cannot update/i.test(String(error?.message ?? error))) throw error;
        const sent = await this.sendPublic(route.message, card);
        route.publicMessageId = sent?.messageId;
        return;
      }
    }
    const token = event?.token ?? event?.raw?.token ?? event?.raw?.event?.token;
    if (token && this.openApi?.updateCardByToken) {
      // Let Feishu apply the callback response before the delayed token update, as in the source flow.
      const waitMs = Math.max(0, (event.panelUpdateAfter ?? 0) - Date.now());
      if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
      if (this.routes.get(key) !== route || route.expiresAt <= Date.now()) return;
      try {
        await this.openApi.updateCardByToken(token, this.cardFor(card, key, route.recipient));
        return;
      } catch (error) {
        this.log?.debug?.('callback-token card update failed', { error: String(error?.message ?? error) });
      }
    }
    const sent = await this.sendPublic(route.message, card);
    // Async commands may draw again after this fallback; keep updating the public replacement.
    route.publicMessageId = sent?.messageId;
  }

  async close(event: any) {
    const key = event?.panelDelivery ?? readAction(event?.action?.value)?.pd;
    const route = this.routes.get(key);
    if (!route) return;
    try {
      await this.openApi.deleteEphemeralCard(route.messageId);
      this.routes.delete(key);
    } catch {
      await this.replace(event, closedPanelCard());
    }
  }

  dispose() { this.routes.clear(); }
}
