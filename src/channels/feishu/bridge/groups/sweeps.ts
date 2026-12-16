/**
 * The background sweeps: one pass at a time, on a clock.
 *
 * Two intervals in `index.ts` maintain state the plugin cannot observe synchronously: the archive
 * sweep mirrors the Host registry's archive set in memory, and the orphan sweep checks whether a
 * group has remained without a human member. Both are idempotent and may involve external services.
 *
 * A bare interval assumes a pass always finishes inside its own period. The guard here skips a tick
 * while the prior pass is still running instead of piling duplicate work on top of it. Skipping is
 * correct because the next pass reads newer live state than any queued duplicate would.
 *
 * **`unref` by default**, because a live interval would hold open a process this plugin does not own.
 *
 * @module src/channels/feishu/bridge/groups/sweeps
 */

/**
 * Start one sweep.
 *
 * @param {object} options
 * @param {number} options.everyMs The period.
 * @param {string} options.label The sweep's name, for logs.
 * @param {string} options.warn The message a failed pass is reported with.
 * @param {() => boolean} [options.skip] Consulted before every pass — the disconnected-channel guard.
 *   A pass skipped here costs nothing at all, which is the point: it is checked before the pass's own
 *   pacing, not inside it.
 * @param {() => Promise<unknown>|unknown} options.pass The work.
 * @param {{debug?: Function, warn?: Function}} [options.log]
 * @returns {() => void} Stops the sweep. Idempotent.
 */
export function startSweep({ everyMs, label, warn, skip, pass, log }: any) {
  let inFlight = false;
  let startedAt = 0;
  const timer = setInterval(() => {
    if (skip?.() === true) return;
    if (inFlight) {
      log?.debug?.('a sweep is still running; this pass was skipped', {
        sweep: label,
        runningMs: Date.now() - startedAt,
      });
      return;
    }
    inFlight = true;
    startedAt = Date.now();
    void Promise.resolve()
      .then(() => pass())
      .catch((error) => {
        // A failed pass is reported and forgotten: the next tick is a fresh attempt against fresh state.
        log?.warn?.(warn, { error: String(error?.message ?? error) });
      })
      .finally(() => {
        inFlight = false;
      });
  }, everyMs);
  // A live interval would keep the Host's process alive for a sweep it does not need at exit.
  timer.unref?.();
  return () => clearInterval(timer);
}
