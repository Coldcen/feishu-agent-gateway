/**
 * How fast the client should type, measured rather than assumed.
 *
 * Feishu's card plays text out on its own clock — `print_step` characters every `print_frequency_ms` —
 * so a server that pushes the whole answer at once still shows it arriving at a rate this side chooses.
 * Choose wrong in either direction and the reader sees the same artefact: a rate faster than the model
 * drains the buffer after every frame, and the answer arrives as burst-pause-burst.
 *
 * So the rate is **measured** from the text actually arriving, and realised as a step and a frequency
 * together — moving only the step, which is what the runtime does, cannot go below one character per
 * tick and therefore cannot match a slow model at all.
 *
 * @module src/channels/feishu/bridge/reply/pacing
 */

/**
 * One character per step is the floor, and it has to be that low.
 *
 * The runtime pinned the deskop rate at 3 per 30 ms — 100 characters a second — and wrote that it
 * "critically matches" a Chinese model's output. That is a statement about *its* model. A model
 * producing 50 characters a second leaves a client typing at 100 with an empty buffer after every
 * frame, which is the same burst-pause-burst the fast case produces for the opposite reason. The floor
 * follows the measurement down instead of assuming a speed.
 */
const PACE_MIN_STEP = 1;
/** A ceiling, because each step is a visible chunk: 20 per 30 ms is 660 characters a second. */
const PACE_MAX_STEP = 20;
/** Target this fraction of the arrival rate, so the buffer keeps a small backlog rather than emptying. */
const PACE_HEADROOM = 0.8;
/**
 * The rate is `print_step / print_frequency_ms`, and **both halves are moved here**.
 *
 * The runtime varied only the step, which bounds the client between 33 and 660 characters a second on
 * desktop (1 and 20 ticks per 30 ms). A model slower than 33 characters a second cannot be matched by
 * any step — the typewriter would drain the buffer after every frame. The frequency is the other half
 * of the fraction, and it is what lets the rate go below the step's own floor.
 */
const PACE_STEP_MS = { pc: 30, mobile: 50 };
/** The frequency range the rate is realised within, in milliseconds. */
const PACE_FREQUENCY = { min: 30, max: 200 };
/** How often the arrival rate is re-measured. Each change is a card settings write. */
const PACE_RECHECK_MS = 1_500;
/** The window the arrival rate is measured over. */
const PACE_WINDOW_MS = 3_000;

/**
 * The typewriter step that matches how fast the text is actually arriving.
 *
 * Measured from this channel's own side — how many characters the answer gained over the last few
 * seconds — because the client's playhead cannot be queried. The step is set to
 * {@link PACE_HEADROOM} of the arrival rate so the buffer keeps a small backlog: that is the whole
 * trick, since a backlog is what makes typing continuous and an empty buffer is what makes it stutter.
 *
 * Returns undefined when there is nothing to change: too soon since the last look, no measurement
 * yet, or the rate already implies the step in force. Each change is a card settings write, so they
 * are rationed rather than applied per frame.
 *
 * @param {object} state
 * @returns {{printStep: {default: number, android: number, ios: number, pc: number}, printFrequency: {pc: number, mobile: number}} | undefined}
 */
export function adaptedPace(state) {
  const now = Date.now();
  if (now - (state.paceCheckedAt ?? 0) < PACE_RECHECK_MS) return undefined;
  const samples = state.rateSamples ?? [];
  // Nothing to measure over, or a window too short to mean anything.
  const window = samples.filter((sample) => now - sample.at <= PACE_WINDOW_MS);
  state.rateSamples = window;
  state.paceCheckedAt = now;
  const oldest = window[0];
  if (!oldest) {
    state.rateSamples = [{ at: now, chars: state.answer.length }];
    return undefined;
  }
  const seconds = (now - oldest.at) / 1000;
  if (seconds < 0.8) return undefined;
  const arrived = state.answer.length - oldest.chars;
  // A handful of characters over a measured window is a real rate; 40 was a threshold that quietly
  // excluded every slow model — exactly the ones whose type rate most needs to come down. The window's
  // own duration is the noise guard.
  if (arrived < 5) return undefined;
  state.rateSamples = [{ at: now, chars: state.answer.length }];

  // A rate, realised on each platform as a step and a frequency together.
  const rate = (arrived / seconds) * PACE_HEADROOM;
  const tune = (intervalMs) => {
    const step = Math.min(PACE_MAX_STEP, Math.max(PACE_MIN_STEP, Math.round(rate * (intervalMs / 1000))));
    // The frequency that makes the pair produce exactly `rate`, kept inside a range where Feishu still
    // animates rather than stuttering on its own.
    const frequency = Math.min(
      PACE_FREQUENCY.max,
      Math.max(PACE_FREQUENCY.min, Math.round((step / rate) * 1000)),
    );
    return { step, frequency };
  };
  const pc = tune(PACE_STEP_MS.pc);
  const mobile = tune(PACE_STEP_MS.mobile);

  const unchanged =
    pc.step === state.printStep.pc &&
    mobile.step === state.printStep.default &&
    pc.frequency === state.printFrequency?.pc &&
    mobile.frequency === state.printFrequency?.mobile;
  if (unchanged) return undefined;

  // Returned, not applied: `write` records the pace on the state once Feishu has accepted it, so a
  // refused settings write cannot leave this side believing in a rate the client never got.
  return {
    printStep: { default: mobile.step, android: mobile.step, ios: mobile.step, pc: pc.step },
    printFrequency: { pc: pc.frequency, mobile: mobile.frequency },
  };
}
