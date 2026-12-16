/**
 * The reply card's statistics line: what the session has cost so far.
 *
 * The numbers and their formatting are **the Harness's own**, taken from the three session
 * projections the Web UI's composer reads, so a card and the GUI never disagree about the same
 * session:
 *
 *  | Field | Projection | The GUI's own rendering |
 *  |---|---|---|
 *  | `N 轮 M 步` | `sessionStats.turns` / `.steps` | `stats.counts` |
 *  | `N tok/s` | `sessionStats.decodeTokens / decodeMs` | `message.tokensPerSecond` |
 *  | `N tok` | `tokenUsage` (all four buckets) | the usage pill |
 *  | `缓存命中 N%` | `tokenUsage.cacheReadTokens / billed input` | `stats.cacheHit` |
 *  | `上下文 N%` | `contextPressure.projectedTokens ?? pressureTokens / contextWindow` | the composer ring |
 *
 * Two rules make those numbers mean what they say, and both are ported rather than invented:
 *
 *  - **Decode speed excludes the wait for the first token.** `decodeMs` spans first token →
 *    assembled message, so a slow, long prompt does not depress the rate. It is a session average,
 *    which is the only figure a session-scoped projection can give.
 *  - **A cache hit is never rounded up to a perfect 100%.** The denominator is the *billed input*
 *    — uncached + cache-read + cache-write — not the whole usage, because output tokens can never be
 *    cached and counting them would flatter every number. When the true ratio rounds to 100 but some
 *    input still missed, one decimal is shown instead: `100%` is reserved for an exact hit.
 *
 * Nothing here is invented when it is missing: a session with no provider usage yet renders no token
 * figure at all rather than `0 tok`, and a phone reading a one-line tail should not have to skip past
 * placeholders.
 *
 * @module src/channels/feishu/cards/stream/stats
 */

/** A finite, non-negative number, or undefined. Everything from a projection goes through this. */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Billed prompt-side tokens: the three disjoint buckets, without the output. */
export function billedInputTokens(usage: any = {}) {
  return (
    (count(usage.uncachedInputTokens) ?? 0) +
    (count(usage.cacheReadTokens) ?? 0) +
    (count(usage.cacheWriteTokens) ?? 0)
  );
}

/**
 * Decode speed in tokens per second, or undefined when it cannot be known.
 *
 * The GUI's own rounding: `>= 10` is an integer, below that one decimal — `9.4 tok/s` and
 * `293 tok/s` both read as measurements, and neither grows a spurious digit.
 */
export function formatRate(decodeTokens, decodeMs) {
  const tokens = count(decodeTokens);
  const ms = count(decodeMs);
  if (tokens === undefined || ms === undefined) return undefined;
  const tps = tokens / (ms / 1_000);
  if (!Number.isFinite(tps) || tps <= 0) return undefined;
  return tps >= 10 ? String(Math.round(tps)) : String(Math.round(tps * 10) / 10);
}

/**
 * Cache-hit percentage as a string, or undefined when there is no prompt-side usage.
 *
 * `100` only when nothing missed; otherwise the integer percentage, and — when that integer would
 * itself read as 100 — one decimal below it, so `99.96%` shows as `99.9%` instead of claiming a
 * perfect hit.
 */
export function cacheHitPercent(cacheReadTokens, promptTokens) {
  const read = count(cacheReadTokens) ?? 0;
  const prompt = count(promptTokens);
  if (prompt === undefined) return undefined;
  if (read >= prompt) return '100';
  const percent = (read / prompt) * 100;
  const rounded = Math.round(percent);
  if (rounded < 100) return String(rounded);
  return (Math.floor(percent * 10) / 10).toFixed(1);
}

/** Context occupancy as a whole percentage, capped at 100 — the composer ring's own rule. */
export function contextPercent(usedTokens, contextWindow) {
  if (count(contextWindow) === undefined) return undefined;
  const used = typeof usedTokens === 'number' && Number.isFinite(usedTokens) ? Math.max(0, usedTokens) : undefined;
  if (used === undefined) return undefined;
  return Math.min(100, Math.round((used / contextWindow) * 100));
}

/**
 * The finished card's statistics line, or `''` when the session has nothing to report.
 *
 * **Three figures, not five.** The turn and step counts and the session's cumulative token total were
 * dropped: they grow monotonically and say nothing about *this* reply, while the tail has one line and
 * a reader is looking at it after reading an answer. What is left is what a reader can act on — how
 * fast it produced, how much of the prompt came from cache, and how full the context is (the one
 * figure that is about what happens next rather than what happened).
 *
 * @param {object} [totals] A merged `sessionStats` + `tokenUsage` + `contextPressure` snapshot.
 * @returns {string} `293 tok/s · 缓存命中 99% · 上下文 45%`
 */
export function replyStatsLine(totals, options: any = {}) {
  if (!totals) return '';
  const isMobile = options?.clientType === 'mobile';
  const parts: any[] = [];

  const rate = formatRate(totals.decodeTokens, totals.decodeMs);
  if (rate !== undefined && !isMobile) parts.push(`${rate} tok/s`);

  const hit = cacheHitPercent(totals.cacheReadTokens, billedInputTokens(totals));
  if (hit !== undefined && !isMobile) parts.push(`缓存命中 ${hit}%`);

  if (typeof totals.credits === 'number' && Number.isFinite(totals.credits) && totals.credits > 0) {
    const formattedCredits =
      totals.credits >= 10
        ? String(Math.round(totals.credits * 10) / 10)
        : String(Math.round(totals.credits * 100) / 100 || totals.credits.toFixed(3));
    parts.push(`消耗 ${formattedCredits} credits`);
  }

  const percent = contextPercent(totals.contextTokens, totals.contextWindow);
  if (percent !== undefined) parts.push(isMobile ? `Ctx ${percent}%` : `上下文 ${percent}%`);

  if (isMobile && parts.length === 0 && rate !== undefined) {
    parts.push(`${rate} tok/s`);
  }

  return parts.join(' · ');
}
