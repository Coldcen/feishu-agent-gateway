/**
 * The session's goal, as a row on the reply card, and how it is recorded.
 *
 * **Why the row exists.** A goal is the one piece of session state that outlives the turn — it keeps
 * working across turns, resume and restart — and in Feishu there was nowhere to see it, so a reader
 * could not tell a session chasing a completion objective from one that simply answered a question. It
 * sits above the queue block because both are state about the work in flight rather than an address,
 * and the two rows a reader acts on next belong next to each other.
 *
 * The builder is the one place the element is computed, so the streaming batch and every whole-card
 * render agree on it byte for byte — two builders would make the fingerprint comparison flap and
 * repaint the row on every frame.
 *
 * @module src/channels/feishu/bridge/reply/blocks/goal
 */

import { goalPhaseOf, goalStripElement } from '../../../cards/stream/goal.js';
import { dirty } from '../coalescer.js';

/**
 * The goal strip for this card's state, or `undefined` when the session has no goal to pin.
 *
 * One builder, for the same reason the queue has one: the streaming batch and the whole-card render
 * must agree byte for byte, or the fingerprint comparison repaints the row on every frame.
 */
export function goalElement(state) {
  return goalStripElement({
    view: state.goal,
    scope: { conversationKey: state.conversationKey, sessionId: state.sessionId },
  });
}

/**
 * Record the session's goal.
 *
 * **`undefined` clears it, and that is not the same as "could not read it".** A goal really can be
 * cleared, completed, or replaced — the Host writes a tombstone for the first and a new revision for
 * the last — so the caller may pass nothing. A *read* that failed is the caller's business to swallow
 * before calling, exactly as `setQueue` requires: silently clearing a row the reader was about to
 * press is worse than leaving a stale one up for one frame.
 *
 * @param {string} conversationKey
 * @param {object|undefined} view The Host's goal view, or nothing when there is no goal.
 */
export function setGoal(manager, conversationKey, view) {
  const state = manager.active.get(conversationKey);
  if (!state || state.finished) return;
  // Two changes that must not repaint: the same goal at the same revision (a re-read after the click
  // that paused it will differ in `phase`, so this only drops true no-ops), and nothing at all.
  const before = JSON.stringify(state.goal ?? null);
  const after = JSON.stringify(view ?? null);
  if (before === after) return;
  state.goal = view ?? undefined;
  dirty(manager, state);
  syncGoalPin(manager, state);
}

/**
 * Put the card that carries this goal into the chat's pin tray, and on a group's top notice banner.
 *
 * **Why the card and not a notice of its own.** A goal is the one row that says what the session is
 * doing for hours at a time, and until now it lived only inside whichever card happened to render it:
 * scroll up two turns and it is gone. `/pin` could reach it, but nobody types a command to find
 * something they did not know they had lost.
 *
 * **One pinned goal card per conversation, and the pin moves.** Every new message opens a new card
 * (`rollover`), and each of them draws the same strip, so pinning every one would fill the tray with
 * one goal repeated. The previous card is unpinned only after the new one is accepted, so there is
 * never a window with nothing pinned. A *finished* goal keeps its pin: that is precisely the "where
 * was that thing?" case, and clearing it on completion would delete the answer.
 *
 * **Only a goal that is actually running is pinned** — `phase: 'active'` with `activation: 'armed'`,
 * the one state that draws the pause chip. The strip also appears for a goal that is merely *there*:
 * every `turn/start` and every adopted card re-reads the Host's goal, so a session with an unfinished
 * goal draws 「未运行 / 已暂停 / 受阻的目标」 on each new card. Those are real goals, but nothing is
 * driving them, and moving the pin onto every such card would make it track "a card was opened"
 * rather than "the agent is working towards a goal". They keep the strip and leave the pin alone.
 *
 * **Everything here is best effort.** Pinning needs `im:message.pins:write_only` and a chat whose
 * settings let the bot pin (Feishu answers `230046` otherwise); a top notice is group-only. None of
 * those is a reason to lose a frame of the card, so failures are logged and the pin is retried on the
 * goal's next change rather than thrown.
 */
export function syncGoalPin(manager, state) {
  const view = state?.goal;
  // Anything but a running goal leaves the pin where it is: complete or cleared (the last card stays
  // findable), and paused, blocked, disarmed or not-yet-known (`activation` arrives with the Host's
  // read, a frame later) — a goal nobody is driving does not earn a new pin.
  if (!view || goalPhaseOf(view) !== 'active' || view.activation !== 'armed') {
    state.goalPinPending = false;
    return;
  }
  const messageId = state.messageId;
  if (!messageId) {
    // A goal can be created as the first thing a turn does, before the card has a message id. The
    // open path calls back here once the card has one.
    state.goalPinPending = true;
    return;
  }
  const key = state.conversationKey;
  const previous = manager.goalPins?.get?.(key);
  if (previous?.messageId === messageId) {
    state.goalPinPending = false;
    return;
  }
  manager.goalPins?.set?.(key, { goalId: view.id, messageId });
  state.goalPinPending = false;
  const chatId = state.chatId;
  const isGroup = String(state.trigger?.chatType ?? '') === 'group';
  void (async () => {
    const openApi = manager.openApi;
    if (!openApi?.pinMessage) return;
    try {
      await openApi.pinMessage(messageId);
    } catch (error) {
      // This card was not pinned, so put the record back to the card that still is: deleting it would
      // forget a pinned card, and the next change would never unpin it.
      if (previous) manager.goalPins?.set?.(key, previous);
      else manager.goalPins?.delete?.(key);
      manager.log?.debug?.('could not pin the goal card', {
        conversationKey: key,
        messageId,
        error: String(error?.message ?? error),
      });
      return;
    }
    if (isGroup && openApi.putChatTopNotice && chatId) {
      await Promise.resolve(openApi.putChatTopNotice(chatId, messageId)).catch((error) => {
        manager.log?.debug?.('could not put the goal card on the top notice', {
          chatId,
          messageId,
          error: String(error?.message ?? error),
        });
      });
    }
    if (previous?.messageId && previous.messageId !== messageId && openApi.removePin) {
      await Promise.resolve(openApi.removePin(previous.messageId)).catch((error) => {
        manager.log?.debug?.('could not unpin the previous goal card', {
          messageId: previous.messageId,
          error: String(error?.message ?? error),
        });
      });
    }
    manager.trail?.recordAlways?.('goal.card-pinned', {
      conversationKey: key,
      goalId: view.id ?? null,
      messageId,
      chatId: chatId ?? null,
      topNotice: isGroup,
      replaced: previous?.messageId ?? null,
    });
  })();
}
