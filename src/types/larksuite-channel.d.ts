/**
 * Ambient module declarations for `@larksuite/channel` and `@deepseek-ai/schemastery`.
 */

declare module '@larksuite/channel' {
  export interface NormalizedMessage {
    messageId: string;
    chatId: string;
    chatType?: string;
    senderId?: string;
    senderName?: string;
    senderType?: string;
    senderIsBot?: boolean;
    content: string;
    rawContentType?: string;
    resources?: Array<{ type: string; fileKey?: string; fileName?: string }>;
    mentions?: unknown[];
    mentionAll?: boolean;
    mentionedBot?: boolean;
    rootId?: string;
    threadId?: string;
    replyToMessageId?: string;
    createTime?: number;
    raw?: any;
    [key: string]: any;
  }

  export interface CardActionEvent {
    messageId?: string;
    chatId?: string;
    operator?: { openId?: string; [key: string]: any };
    action?: { value?: unknown; [key: string]: any };
    [key: string]: any;
  }

  export interface LarkChannel {
    botIdentity?: { name?: string; openId?: string; [key: string]: any };
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    on(handlers: Record<string, (...args: any[]) => unknown>): void;
    onRawEvent?(eventType: string, handler: (raw: any) => unknown): (() => void) | void;
    send(to: string, payload: object, options?: object): Promise<{ messageId?: string; [key: string]: any }>;
    updateCard(messageId: string, card: object): Promise<unknown>;
    getConnectionStatus?(): { state?: string; [key: string]: any } | undefined;
    [key: string]: any;
  }

  export class LarkChannelError extends Error {
    code?: string | number;
    [key: string]: any;
  }

  export function createLarkChannel(options: Record<string, unknown>): LarkChannel;
  export function registerApp(options: Record<string, unknown>): Promise<any>;
}

declare module '@deepseek-ai/schemastery' {
  const Schema: any;
  export default Schema;
}
