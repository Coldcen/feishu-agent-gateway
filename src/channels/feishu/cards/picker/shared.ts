/**
 * What every picker card shares: the callback scope, the small tag, and the page sizes.
 *
 * The sizes live here because they are a **contract with Feishu**, not a layout preference: a card has a
 * byte ceiling, and each picker's page size is chosen to stay under it with the worst realistic content.
 * `MODEL_CARD_SAFE_BYTES` and `cardByteLength` exist because that ceiling is in *bytes* — 24 000
 * characters is ~24 KB of English and ~72 KB of Chinese, which is how the model card blew the limit the
 * first time.
 *
 * @module src/channels/feishu/cards/picker/shared
 */

import { ACTION_PANEL_CLOSE, ACTION_STATUS, STATUS_REFRESH, withNonce } from '../design/actions.js';
import { callbackChip, plain, textTag } from '../design/primitives.js';

export const MODEL_PAGE_SIZE = 6;
/**
 * Searchable workspaces per group picker page. Preview rows shrink independently,
 * so a typical registry of thirty-something projects fits in one dropdown.
 */
export const WORKSPACE_PAGE_SIZE = 36;
/** The focused workspace's session page. The others show what is left of the card. */
export const SESSION_PAGE_SIZE = 6;
/**
 * Past this the card risks Feishu's per-message size ceiling, so the page shrinks first.
 *
 * **Bytes, not characters.** `JSON.stringify(x).length` counts UTF-16 code units, and this card is
 * mostly Chinese: a vendor name, a description and 「共 N 个模型」 are three bytes each in UTF-8, so
 * the guard let a card through at close to three times the ceiling it was written to enforce — and
 * the failure mode it exists to prevent is the whole update being rejected.
 */
export const MODEL_CARD_SAFE_BYTES = 28 * 1024;

/** The rendered size of a card, in the bytes the API actually counts. */
export const cardByteLength = (card) => Buffer.byteLength(JSON.stringify(card), 'utf8');
/** The widest tab row that still fits one line on a desktop client. */
export const TAB_ROW_MAX_PX = 520;

// ── scope ──────────────────────────────────────────────────────────────────────────

/**
 * The fields every callback value carries.
 *
 * Deliberately minimal: the chat and thread are taken from the click event, never from the value,
 * so a value that somehow travelled between chats still acts on the chat it was clicked in. What
 * the value does carry is the identity needed to rebuild the *card* — which conversation the card was
 * about. A stale click in another chat is refused by the chat check in the action path; one in the same
 * chat is refused by the pending entry it no longer matches.
 */
export const scopeOf = (scope: any = {}) => ({
  cid: scope?.conversationKey,
  // `tok` used to ride here too and was never set by anything: dead bytes in a value that is explicitly
  // byte-budgeted. `sid` stays because the drawer's own rows carry it.
  ...(scope?.sessionId ? { sid: scope.sessionId } : {}),
  ...(scope?.openerId ? { uid: scope.openerId } : {}),
});

/** Return to the interactive `/menu` home card from any sub-page card. */
export const menuBackChip = (scope?: any) =>
  callbackChip(
    '‹ 菜单',
    withNonce({ action: ACTION_STATUS, op: STATUS_REFRESH, ...scopeOf(scope) }),
    { variant: 'ghost', hoverTip: '返回控制台主菜单' },
  );

/** Close and remove a control panel card from the chat window. */
export const panelCloseChip = (scope?: any) =>
  callbackChip(
    '关闭',
    withNonce({ action: ACTION_PANEL_CLOSE, ...scopeOf(scope) }),
    { variant: 'ghost', hoverTip: '关闭并移除此控制面板卡片' },
  );

export const tag = (content: any, color?: any) => textTag(plain(content, 16), color);
