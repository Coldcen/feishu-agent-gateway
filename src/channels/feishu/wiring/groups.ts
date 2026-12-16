/**
 * The session-group events, and the one proactive card they produce.
 *
 * **`groups.*` decides what each event means; this side only has to reach a channel to speak.** The split
 * is deliberate: every handler is idempotent inside `GroupManager`, because raw handlers run outside the
 * SDK's safety pipeline and Feishu redelivers. Keeping the speaking half here is what makes that promise
 * checkable — nothing in this file decides *whether* to act, only *how to say it*.
 *
 * The pinned header is best-effort by design: a group that exists without its introduction is a
 * smaller failure than a group that does not exist because decoration threw.
 *
 * @module src/channels/feishu/wiring/groups
 */

import { channelFor } from '../client/connection.js';
import { groupInfoCard } from '../cards/index.js';
import { vendorOf } from '../cards/design/vendor.js';

/**
 * @param {object} deps
 * @param {object} deps.ctx The plugin context, for the workspace registry.
 * @param {object} deps.connection
 * @param {object} deps.groups The group lifecycle; it owns every decision.
 * @param {object} deps.harness
 * @param {object} deps.icons Vendor badge uploader.
 * @param {object} deps.openApi
 * @param {object} deps.log
 * @returns {{handlers: object, sendGroupHeader: Function}}
 */
export function createGroupEvents({ ctx, connection, groups, harness, icons, openApi, log }: any) {
// ── the group events ───────────────────────────────────────────────────────────────
//
// `groups.*` decides what each event means. Every handler is idempotent inside `GroupManager`,
// because raw handlers run outside the SDK's safety pipeline and Feishu redelivers.

const onBotAdded = (event) => groups.onBotAdded(event);
const onChatUpdated = (raw) => groups.onChatUpdated(raw);
const onBotRemoved = (raw) => groups.onBotRemoved(raw);
const onChatDisbanded = (raw) => groups.onChatDisbanded(raw);

/**
 * Post a session group's header card and pin it. Returns whether it landed.
 *
 * Best effort, and detached on purpose: a group that exists without a pinned header is a smaller failure
 * than a group that does not exist because its decoration threw. The pin is what makes the card findable
 * later — Feishu keeps pinned messages in a fixed place in the chat, the one part of a group that does
 * not scroll away.
 *
 * Called for every group this channel creates. The header gives the group its first message and a pinned
 * description, which also helps invited members find it in their chat list.
 */
const sendGroupHeader = async (chatId, /** @type {{sessionId?: any, name?: any, workspaceId?: any}} */ { sessionId, name, workspaceId }: any = {}) => {
  try {
    const channel = await channelFor(connection);
    if (!channel) return false;
    const selection = await harness.sessionModel?.(sessionId).catch(() => undefined);
    const workspace = workspaceId ? ctx.get('workspaceRegistry')?.get?.(workspaceId)?.title : undefined;
    const vendor = selection?.model ? vendorOf(selection.model, selection.provider) : undefined;
    const vendorIconKey = vendor ? (await icons.keysFor([vendor]).catch(() => ({})))[vendor] : undefined;
    const card = groupInfoCard({
      name,
      sessionId,
      model: selection?.model,
      vendorIconKey,
      workspace,
      appLink: groups.appLink(chatId),
      // **How to reach this bot, true under either reply mode.** The header is written once and pinned.
      // Naming the bot is what keeps a command from landing on every other copy of this gateway in the
      // same group; 「任何消息都回复」 still accepts a bare command, but the pinned line does not have to
      // advertise that.
      commands: '@机器人 后再发指令：/menu /model /workspace /new /reply /help',
    });
    const sent = await channel.send(chatId, { card }, {});
    if (sent?.messageId) {
      await openApi.pinMessage(sent.messageId).catch((error) => {
        log.debug('the session-group header could not be pinned', {
          chatId,
          error: String(error?.message ?? error),
        });
      });
    }
    return true;
  } catch (error) {
    log.warn('could not post the session-group header', {
      chatId,
      error: String(error?.message ?? error),
    });
    return false;
  }
};

  return {
    handlers: { onBotAdded, onChatUpdated, onBotRemoved, onChatDisbanded },
    sendGroupHeader,
  };
}
