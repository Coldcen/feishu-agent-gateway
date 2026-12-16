import { ENGINE_CATALOG } from '../engines/catalog.js';

const PLACEHOLDERS = new Set([
  '飞书群聊',
  '飞书私聊',
  '飞书对话',
  '新会话',
  '新对话',
  '未命名会话',
  '未命名对话',
  '默认会话',
  '会话',
  'cursor 会话',
  '[cursor] 会话',
  'cursor session',
  'new agent',
  'claude 会话',
  'claude code 会话',
  'claude session',
  'chat session',
  'kiro 会话',
  '[kiro] 会话',
  'kiro session',
  'codex 会话',
  'codex session',
  'dsh 会话',
  'deepseek 会话',
  'deepseek harness 会话',
  'untitled',
  'untitled chat',
  'new chat',
  'new conversation',
  'new session',
]);

// Engine-prefixed raw ids (`claude:<uuid>`, …) are placeholders too; the prefixes come from the catalog.
const ENGINE_ID_PREFIXES = ENGINE_CATALOG.map((item) => item.prefix).filter(Boolean).join('|');
const RAW_SESSION_ID_TITLE = new RegExp(
  `^(?:(?:dsh-|sess_|${ENGINE_ID_PREFIXES})?[0-9a-f]{8}|(?:session-|dsh-|sess_|${ENGINE_ID_PREFIXES})?[0-9a-f]{8}-[0-9a-f-]{27,})$`,
  'iu',
);

function stripInjectedSystemReminders(text) {
  return String(text ?? '')
    .replace(/<system[-_]reminder\b[^>]*>[\s\S]*?(?:<\/system[-_]reminder>|$)/giu, ' ')
    .replace(/<system[-_]reminder\b[^>]*$/giu, ' ')
    .replace(/<\/system[-_]reminder>/giu, ' ');
}

/** True when the engine may still replace the display label with its model-generated title. */
export function isPlaceholderTitle(title) {
  const text = stripInjectedSystemReminders(title)
    .trim()
    .replace(/（可能被终端占用）$/u, '')
    .trim();
  if (!text) return true;
  if (PLACEHOLDERS.has(text.toLowerCase())) return true;
  if (/^session\s+[0-9a-f]{6,}$/iu.test(text)) return true;
  return RAW_SESSION_ID_TITLE.test(text);
}

/**
 * Give an engine's asynchronous title event a short chance to land before the first card is finalized.
 *
 * No title is produced here. The wait runs once, only after a substantive prompt, and ends early when
 * the engine publishes a model title, the user pins a title, or the turn is cancelled.
 *
 * **Bounded at 800 ms, down from 2.5 s.** For Claude, Codex and Qoder it runs *before* the answer is
 * released, so it was up to 2.5 s added to the first turn of every session. A title that lands later
 * is not lost: the group is still renamed from `session/title`, and the next card carries it.
 */
export async function waitForModelSessionTitle(record, promptText, signal, timeoutMs = 800) {
  const substantiveLength = [...String(promptText ?? '').replace(/\s+/g, '')].length;
  if (
    substantiveLength < 10 ||
    record?.titleModelWaited ||
    record?.pinned ||
    !isPlaceholderTitle(record?.title) ||
    signal?.aborted
  ) {
    return record?.title;
  }
  record.titleModelWaited = true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !signal?.aborted && isPlaceholderTitle(record?.title)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return record?.title;
}

/**
 * Validate and normalize a title produced by an engine's model-backed title generator.
 *
 * This function never derives a title from the user prompt. It only removes protocol/Markdown
 * wrappers, rejects placeholders, and enforces the compact one-line display budget.
 */
export function sanitizeModelSessionTitle(value) {
  let text = stripInjectedSystemReminders(value).replace(/\r/g, '').trim();
  if (!text) return '';

  const tagged = /<session_title>\s*([\s\S]*?)\s*<\/session_title>/iu.exec(text)?.[1];
  if (tagged) text = tagged;
  text = text
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) ?? '';
  text = text
    .replace(/^\s*\[archived\]\s+/iu, '')
    .replace(/^#{1,6}\s*/u, '')
    .replace(/^(?:会话标题|标题|session\s+title)\s*[:：-]\s*/iu, '')
    .replace(/^[`'"“‘《「『]+|[`'"”’》」』]+$/gu, '')
    .replace(/\s+/g, ' ')
    .replace(/[。.!！]+$/u, '')
    .trim();
  if (!text || isPlaceholderTitle(text)) return '';
  return clipToDisplayWidth(text, /[\u3400-\u9fff]/u.test(text) ? 48 : 40);
}

function clipToDisplayWidth(text, max) {
  if (displayWidth(text) <= max) return text;
  let width = 0;
  let result = '';
  for (const char of [...text]) {
    const next = isWide(char) ? 2 : 1;
    if (width + next > max - 2) break;
    result += char;
    width += next;
  }
  return `${result.trim()}…`;
}

function displayWidth(text) {
  let width = 0;
  for (const char of [...String(text ?? '')]) width += isWide(char) ? 2 : 1;
  return width;
}

function isWide(char) {
  return /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/u.test(char);
}
