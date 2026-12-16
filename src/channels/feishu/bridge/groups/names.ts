/**
 * Initial names and AppLinks for session groups.
 *
 * Group names belong exclusively to Feishu users after creation. These helpers only normalize an
 * explicitly requested initial name or create the stable placeholder used when no name was supplied.
 *
 * @module src/channels/feishu/bridge/groups/names
 */

export const GROUP_NAME_MAX = 60;

/** The stable initial name used when the creator did not provide one. */
const PLACEHOLDER = '新会话';

/**
 * The AppLink that opens one chat.
 *
 * Documented as `client/chat/open?openChatId=`; the user must already be a member of the chat, which is
 * why a session group is always created with its administration list invited.
 *
 * @param {string} chatId
 * @param {string} [domain] `lark` uses the international AppLink host.
 */
export function appLinkFor(chatId, domain = 'feishu') {
  const host = domain === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn';
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
}

/**
 * Normalize a creator-supplied initial group name for Feishu's one-line name field.
 *
 * This helper is never applied to a later user rename. Rename events are stored byte for byte and do
 * not affect the session title.
 */
export function composeGroupName(title, prefix = '') {
  const body = String(title ?? '').replace(/\s+/g, ' ').trim() || PLACEHOLDER;
  const full = prefix ? `${prefix} ${body}` : body;
  return full.length > GROUP_NAME_MAX ? `${full.slice(0, GROUP_NAME_MAX - 1)}…` : full;
}

/** The initial name used when no explicit group name was supplied. */
export function placeholderGroupName(/** @type {{prefix?: string, workspaceTitle?: string}} */ { prefix = '', workspaceTitle }: any = {}) {
  const label = workspaceTitle ? `${PLACEHOLDER} · ${workspaceTitle}` : PLACEHOLDER;
  return composeGroupName(label, prefix);
}
