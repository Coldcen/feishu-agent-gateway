/**
 * The queue of messages waiting behind a running turn, and how it is recorded.
 *
 * A message sent mid-turn is accepted into the session's inbox and runs when the turn ends — which was
 * always true, and was never *shown*, so the reader's only evidence was silence and the only way to undo
 * a mistyped follow-up was `/stop`. The block makes the waiting visible and gives each row the two
 * gestures that can change it.
 *
 * The builder is the one place the element is computed, for the same reason the goal's is.
 *
 * @module src/channels/feishu/bridge/reply/blocks/queue
 */

import { queuePanelElement, queuedText } from '../../../cards/stream/queue.js';
import { arm } from '../coalescer.js';

/**
 * The queue block for this card's state, or `undefined` when nothing is waiting.
 *
 * One place computes it, so the streaming batch and every whole-card render agree on the element
 * byte for byte — two builders would make the fingerprint comparison flap and repaint the block on
 * every frame.
 */
export function queueElement(state) {
  return queuePanelElement({
    // `running` comes from the card's own state, not from the caller: the chips are only offered
    // while the turn can still take a steered message, and the card is the one object that knows
    // whether the turn is over.
    running: state.running && !state.finished,
    rows: state.queue,
    scope: { conversationKey: state.conversationKey, sessionId: state.sessionId },
    ...(state.clientType ? { clientType: state.clientType } : {}),
  });
}

/**
 * Record the messages waiting behind this turn.
 *
 * **The read is the caller's job, on purpose.** `undefined` means "could not read the inbox" and is
 * ignored rather than rendered as empty: a failure that cleared the block would take away the
 * buttons the reader was reaching for, every time the Host hiccuped.
 *
 * @param {string} conversationKey
 * @param {object[]|undefined} rows Oldest first, or `undefined` when the read failed.
 */
export function setQueue(manager, conversationKey, rows, options: any = {}) {
  if (options?.removedItemId) {
    manager.dropQueuedTurn?.(conversationKey, options.removedItemId);
  }
  if (options?.editedItemId && options?.editedText) {
    manager.updateQueuedTurnPrompt?.(conversationKey, options.editedItemId, options.editedText);
  }
  if (rows === undefined) return;
  const state = manager.active.get(conversationKey);
  if (!state || state.finished) return;
  const next = Array.isArray(rows) ? rows : [];
  if (options?.removed) {
    if ((state.queuedTurns ?? 0) > 0) state.queuedTurns -= 1;
    if ((state.turnsAhead ?? 0) > 0) state.turnsAhead -= 1;
    if ((state.turnsAhead ?? 0) === 0 && next.length === 0) {
      state.awaitingTurn = false;
    }
  }
  // Compared on the ids and rendered text: a re-read hands back new object identities for messages
  // that did not change, while an edited message keeps its id and changes its text.
  if (
    !options?.removed &&
    next.length === state.queue.length &&
    next.every(
      (row, index) =>
        row?.id === state.queue[index]?.id && queuedText(row, 200) === queuedText(state.queue[index], 200),
    )
  ) {
    return;
  }
  state.queue = next;
  arm(manager, state);
}
