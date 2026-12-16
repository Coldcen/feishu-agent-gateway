/**
 * Per-turn latency milestones, measured from the moment a Feishu message reached the plugin.
 *
 * Nothing in the channel used to say how long a reader waited. `elapsedMs` counts from the reply
 * state's creation, which is after the burst wait, and the engines' own logs start at the adapter. So
 * every claim about "how fast is it" was an estimate. Each turn that began with a Feishu message now
 * records one `turn.latency` entry with the points a reader can actually see:
 *
 * - `feishuLagMs`   Feishu's own delivery delay: the message's `create_time` to our receipt.
 * - `feedbackMs`    The first thing the bot put in the chat for this message (CoT bubble or card).
 * - `admittedMs`    The prompt was handed to the engine.
 * - `firstOutputMs` The engine's first reasoning or answer delta.
 * - `firstTextMs`   The first answer text on screen.
 * - `totalMs`       The terminal card was written.
 *
 * A mark is set once and never moved: the first time is the one a reader felt.
 *
 * @module src/channels/feishu/bridge/reply/latency
 */

export type LatencyMark = 'feedbackAt' | 'admittedAt' | 'firstOutputAt' | 'firstTextAt';

/** Record `mark` on `state` unless it is already set. */
export function markLatency(state: any, mark: LatencyMark, at = Date.now()): void {
  if (!state || state.finished) return;
  const latency = (state.latency ??= {});
  if (!latency[mark]) latency[mark] = at;
}

/**
 * The milestones as offsets from receipt, or `undefined` for a turn that did not start from a message
 * (a retry button, an approved plan, a post-login resume), which has no receipt to measure from.
 */
export function latencyReport(state: any, now = Date.now()): Record<string, any> | undefined {
  const base = Number(state?.trigger?.receivedAt);
  if (!(base > 0)) return undefined;
  const latency = state.latency ?? {};
  const since = (at: unknown) => (Number(at) > 0 ? Math.max(0, Number(at) - base) : undefined);
  const created = Number(state.trigger?.createTime);
  const report: Record<string, any> = {
    feishuLagMs: created > 0 ? Math.max(0, base - created) : undefined,
    feedbackMs: since(latency.feedbackAt),
    admittedMs: since(latency.admittedAt),
    firstOutputMs: since(latency.firstOutputAt),
    firstTextMs: since(latency.firstTextAt),
    totalMs: Math.max(0, now - base),
  };
  for (const key of Object.keys(report)) if (report[key] === undefined) delete report[key];
  return report;
}
