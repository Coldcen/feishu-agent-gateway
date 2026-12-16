/**
 * Recent messages of one group or one topic, as short lines a model can read (`feishu-gateway context`).
 *
 * The gateway does not store group messages: in a mention-only group it never receives the ones that
 * do not @ the bot. The model reads the discussion from Feishu, through the user's own lark-cli on the
 * gateway's profile. lark-cli already resolves sender names, renders cards and pages; this adds the one
 * thing it cannot know, which is which messages are this channel's own noise:
 *
 * - the `Working` / `Completed` posts that stand in for a native CoT bubble;
 * - this bot's streaming reply cards (`<card>…`), which the session already has;
 * - the `上面有内容需要你看一下` @-notice that follows a card;
 * - recalled messages and system notices.
 *
 * A topic is read on its own (`+threads-messages-list`); a plain group by chat.
 *
 * @module src/channels/feishu/context/read
 */

const CHAT_ID = /^oc_[A-Za-z0-9_-]{4,80}$/;
const THREAD_ID = /^omt_[A-Za-z0-9_-]{4,80}$/;
const COT_PLACEHOLDERS = new Set(['Working', 'Completed']);
const NOTICE = /^(?:@\S+\s*)*(?:上面有内容需要你看一下|上面的回复提到了你|在上方回复中 @ 了你)\s*$/;
const MAX_LINE_CHARS = 600;

export interface ContextLine {
  at: string;
  sender: string;
  kind: 'user' | 'bot';
  text: string;
}

/** The lark-cli arguments for the most recent `limit` messages, newest first. */
export function contextArgs({ chatId, threadId, limit = 30 }: { chatId?: string; threadId?: string; limit?: number }): string[] {
  const size = String(Math.max(1, Math.min(50, Math.floor(Number(limit) || 30))));
  if (threadId) {
    if (!THREAD_ID.test(threadId)) throw new Error('thread_id 格式不对，应为 omt_ 开头');
    return ['im', '+threads-messages-list', '--thread', threadId, '--as', 'bot', '--order', 'desc', '--page-size', size, '--no-reactions', '--format', 'json'];
  }
  if (!chatId || !CHAT_ID.test(chatId)) throw new Error('chat_id 格式不对，应为 oc_ 开头');
  return ['im', '+chat-messages-list', '--chat-id', chatId, '--as', 'bot', '--order', 'desc', '--page-size', size, '--no-reactions', '--format', 'json'];
}

/**
 * Turn lark-cli's messages into readable lines, oldest first.
 *
 * `selfAppId` drops this bot's own cards, which repeat what the session already knows; other bots'
 * cards stay, because a peer agent's answer often lives in one.
 */
export function toLines(messages: any[], { selfAppId = '' } = {}): ContextLine[] {
  const lines: ContextLine[] = [];
  for (const item of Array.isArray(messages) ? messages : []) {
    if (!item || item.deleted === true || item.msg_type === 'system') continue;
    const kind = item.sender?.sender_type === 'app' ? 'bot' : 'user';
    let text = String(item.content ?? '').trim();
    if (!text || text === '[nonsupport]') continue;
    if (kind === 'bot') {
      if (COT_PLACEHOLDERS.has(text)) continue;
      if (item.msg_type === 'interactive' && item.sender?.id === selfAppId) continue;
    }
    if (NOTICE.test(text)) continue;
    // lark-cli renders attachments as tags; a reader needs the kind and the name, not the key.
    text = text
      .replace(/<file\b[^>]*\bname="([^"]*)"[^>]*\/>/g, '[文件 $1]')
      .replace(/<image\b[^>]*\/>|🖼️ Image\([^)]*\)/g, '[图片]');
    text = text.replace(/\s*\n+\s*/g, ' / ');
    if (text.length > MAX_LINE_CHARS) text = `${text.slice(0, MAX_LINE_CHARS)}…`;
    const sender = String(item.sender?.name ?? '').trim() || (kind === 'bot' ? '机器人' : '成员');
    lines.push({ at: String(item.create_time ?? ''), sender, kind, text });
  }
  return lines.sort((a, b) => a.at.localeCompare(b.at));
}

/** One line per message: `2026-12-04 09:30 王文杰：…`, a bot marked `[机器人]`. */
export function formatLines(lines: ContextLine[]): string {
  return lines.map((line) => `${line.at} ${line.sender}${line.kind === 'bot' ? '[机器人]' : ''}：${line.text}`).join('\n');
}
