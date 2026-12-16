/**
 * When a card gets written, and how often.
 *
 * A streaming turn produces deltas far faster than a card can be rewritten — a 152-chunk burst against a
 * ~100 ms cadence — so something has to decide which of them become HTTP calls. That decision is here,
 * and it is the difference between a card that streams and a card that "dribbles at first and then dumps
 * everything".
 *
 * Two rules carry it:
 *
 *  - **Leading edge plus trailing edge.** Deltas inside one window arm a single timer, so a burst is one
 *    call; whatever arrived during the call collapses into `dirty` and is read fresh when it finishes.
 *  - **Depth at most two** — one in flight, one pending. Every frame carries the *whole* answer, so a
 *    second frame queued behind the first is already obsolete: a deeper queue is how the card falls
 *    further behind with each round trip, and the reader eventually sees a stale snapshot and a jump.
 *
 * @module src/channels/feishu/bridge/reply/coalescer
 */

/** Next sequence number for this card. Feishu rejects a stale one, so it only ever increases. */
export function seq(_manager, state) {
  state.sequence += 1;
  // Non-zero only after a desync: CardKit accepts any number above its high-water mark, so a
  // one-way offset is the whole recovery available to a counter that cannot read the mark.
  return state.sequence + (state.sequenceJump ?? 0);
}

/** Mark something as changed and arm a write. */
export function dirty(manager, state) {
  if (state.finished || manager.disposed) return;
  state.revision = (state.revision ?? 0) + 1;
  state.dirty = true;
  arm(manager, state);
}

/**
 * Arm one write, leading-edge plus trailing-edge.
 *
 * Idempotent: many deltas in the same window arm one timer, not one each. That is what keeps a
 * 152-chunk burst from becoming 152 HTTP calls.
 */
export function arm(manager, state, minDelayMs = 0) {
  // The in-flight write schedules the next frame after it knows whether Feishu asked us to back off.
  if (state.finished || manager.disposed || !state.cardId || state.pushTimer || state.writeInFlight) return;
  const since = Date.now() - state.lastPushAt;
  const interval = manager.pushIntervalMs;
  const delay = Math.max(minDelayMs, interval - since);
  state.pushTimer = setTimeout(() => {
    state.pushTimer = undefined;
    // Caught here as well as inside `push`: this is a bare timer callback, and an unhandled
    // rejection from it is what ends the process.
    void write(manager, state).catch((error) => {
      manager.log.error('card write failed outside its own guard', {
        conversationKey: state.conversationKey,
        error: String(error?.message ?? error),
      });
    });
  }, delay);
  state.pushTimer.unref?.();
}

/**
 * Write the current state, or defer to the write already in flight.
 *
 * **The depth is what matters here.** Every frame carries the whole answer, so a second frame
 * queued behind the first is already obsolete by the time it is sent. Letting the queue grow is
 * how a card ends up "dribbling at first and then dumping everything": with a 100 ms cadence and a
 * 260 ms round trip, four frames are queued per trip, the card lags further behind with each one,
 * and the reader eventually sees a stale snapshot followed by a large jump.
 *
 * So a write in flight wins, and everything that arrives meanwhile collapses into `dirty` — read
 * fresh when that write finishes. Depth is at most two: one in flight, one pending.
 */
export async function write(manager, state) {
  if (state.finished || !state.cardId) return;
  // Nothing to write *to*. A disconnected channel cannot accept a frame, so an attempt is a
  // guaranteed failure — and when the message stream keeps arriving through the durable feed, it is
  // a failure that repeats on every tick and buries the log. Staying dirty is the whole retry: the
  // next tick after the connection returns carries the newest content, which is all the reader
  // needs, because every frame is the full text anyway.
  if (manager.cardkit.ready === false) {
    state.dirty = true;
    // This counts as an attempt: without moving `lastPushAt`, `arm` computes a zero delay and the
    // pair spins at setTimeout(0) rate — measured at ~780 wakeups a second — for as long as the
    // connection is down, which is exactly when the process has nothing useful to do.
    state.lastPushAt = Date.now();
    arm(manager, state);
    return;
  }
  if (state.writeInFlight) {
    state.dirty = true;
    return;
  }
  state.writeInFlight = true;
  state.dirty = false;
  state.lastPushAt = Date.now();
  try {
    await manager.push(state);
    state.lastWrittenAt = Date.now();
    state.lastWrittenChars = state.answer.length;
  } catch (error) {
    // `push` guards itself; this is the second net, because a rejected promise here has no caller
    // that awaits it. The state stays dirty, so the next tick retries with the newest text.
    manager.log.error('card write rejected', {
      conversationKey: state.conversationKey,
      error: String(error?.message ?? error),
    });
    state.dirty = true;
  } finally {
    state.writeInFlight = false;
    if (state.dirty && !state.finished) arm(manager, state, state.pushBackoffMs ?? 0);
  }
}
