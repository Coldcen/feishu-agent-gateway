/**
 * Prompt content shared by every engine (`src/engines/acp/prompt.ts`).
 *
 * The Feishu hint tells the model how to hand a file back to the chat. It is the same text for every
 * engine: appended to the first prompt of a session, or sent once as the session `systemPrompt` when the
 * adapter declares that capability.
 *
 * @module src/engines/acp/prompt
 */

import { existsSync, readFileSync } from 'node:fs';

/**
 * What every engine is told once per session: it is on Feishu, how to hand a file back, and how its
 * Feishu CLI is set up. This replaces the `feishu-gateway-*` skills older releases linked into the
 * engines' global folders, which the user's own terminal clients also loaded. The group's own facts
 * (which chat, who is who, how to @) are added per group, see `channels/feishu/bridge/chat-context.ts`.
 */
export const FEISHU_SEND_HINT = `<system-reminder>
当前对话运行在飞书（Feishu）渠道，你是这个飞书机器人。
- 发图片或文件：在最终回复正文里写 \`![说明](文件路径)\`，网关会把文件上传成飞书消息并去掉这个标记。路径含空格或中文时写成 \`![说明](</路径/文件 名.png>)\`。图片上限 10 MB，其他文件 30 MB。不要自己用 lark-cli 上传，也不要回答「无法发送文件」。
- 飞书 CLI：直接运行 \`lark-cli\`，已经指向这个机器人的应用，不要加 \`--profile\`，不要运行 \`config init\` 或 \`profile\` 子命令。群消息、机器人所在的群用 \`--as bot\`；日历、邮箱、个人云空间、以用户名义建文档用 \`--as user\`。
- 缺权限或用户没登录：照实说缺哪项权限，请管理员在与机器人的私聊里发 \`/cli\` 授权，不要改 App ID。
- 不要运行 \`lark-cli event consume\`：收消息由网关负责，另开连接会把消息分走。
- open_id 按应用区分，不要把别的应用拿到的 open_id 用在这里。
</system-reminder>`;

/** ACP `systemPrompt` payload carrying the Feishu hint, for adapters that accept one. */
export const FEISHU_SYSTEM_PROMPT = {
  mode: 'append' as const,
  content: [{ type: 'text' as const, text: FEISHU_SEND_HINT }],
};

/**
 * Whether prompt text is an engine slash command (`/review`, `/compact focus on tests`).
 *
 * The same grammar as Feishu's command names, so a pasted path (`/usr/local/bin 报错`) is not one: its
 * first token contains another slash.
 */
export function isSlashCommandText(text: unknown): boolean {
  return /^\/[A-Za-z0-9][\w:.-]{0,63}(?:\s|$)/.test(String(text ?? '').trimStart());
}

/** The typed text of a prompt request: `text`, or its text content parts joined. */
export function promptTextOf(request: Record<string, any>): string {
  if (typeof request.text === 'string' && request.text.trim()) return request.text;
  const content = Array.isArray(request.content) ? request.content : [];
  return content
    .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('\n');
}

/**
 * ACP prompt blocks for a request: the text, then every attached image as base64.
 *
 * @param imageOnlyText Text to put in front when the message carries only images. Some adapters reject a
 *   prompt with no text block.
 */
export async function promptBlocksOf(
  request: Record<string, any>,
  text: string,
  { imageOnlyText }: { imageOnlyText?: string } = {},
): Promise<any[]> {
  const blocks: any[] = [];
  if (text.trim()) blocks.push({ type: 'text', text });
  const content = Array.isArray(request.content) ? request.content : [];
  const images: any[] = [
    ...(Array.isArray(request.images) ? request.images : []),
    ...content.filter((part: any) => part?.type === 'image' || part?.path || part?.data),
  ];
  for (const image of images) {
    if (image?.type === 'text') continue;
    let data = typeof image?.data === 'string' ? image.data : '';
    const mimeType = String(image?.mimeType || image?.mediaType || 'image/png');
    if (!data && image?.path && existsSync(image.path)) {
      try {
        data = readFileSync(image.path).toString('base64');
      } catch {
        // An attachment that vanished is dropped, not fatal to the prompt.
      }
    }
    if (data) blocks.push({ type: 'image', data, mimeType });
  }
  if (imageOnlyText && blocks.length > 0 && !blocks.some((block) => block.type === 'text')) {
    blocks.unshift({ type: 'text', text: imageOnlyText });
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '请继续' });
  return blocks;
}

/** A copy of `blocks` with the Feishu hint appended to the first text block. */
export function withHint(blocks: Array<Record<string, any>>): Array<Record<string, any>> {
  const copy = blocks.map((block) => ({ ...block }));
  const text = copy.find((block) => block.type === 'text');
  if (text) text.text = `${text.text}\n\n${FEISHU_SEND_HINT}`;
  else copy.unshift({ type: 'text', text: FEISHU_SEND_HINT });
  return copy;
}
