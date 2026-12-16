/**
 * A bounded diagnostic trail for a channel you can only reach through a chat app.
 *
 * ## Why this exists
 *
 * Everything this plugin does is invisible from the Host's perspective: it answers in Feishu, and
 * the only local evidence is a `console` line that nobody is watching. When a reply does not stream,
 * the two possible causes — the model never sent deltas, or the channel failed to deliver them —
 * look identical from outside, and the delivery failures were logged at `debug`, which the default
 * `logLevel` never prints.
 *
 * So the channel keeps its own ring: the last {@link MAX_ENTRIES} lifecycle events, written to
 * `diagnostics.jsonl` beside the chat bindings. It answers "what did this channel actually do for
 * that message" with facts, and it is bounded so leaving it on costs a few kilobytes.
 *
 * Enabled by `logLevel: debug`, because that is the switch a user already reaches for when something
 * is wrong — and off by default, because a channel should not write a log nobody asked for.
 *
 * @module src/shared/diagnostics
 */

import { readFile } from 'node:fs/promises';

import { join } from 'node:path';
import { writeAtomically, instanceToken } from './atomic-write.js';

/** How many events are kept. A few KB, and enough to cover several turns. */
const MAX_ENTRIES = 300;

/**
 * The trail's on-disk format: one JSON object per line.
 *
 * **Defined here, and read through here, because two callers parse this file** — `openTrail`, which
 * continues an existing ring, and `/env` (`shared/doctor.ts`), which reports from it. They differ in
 * everything around the parse (async vs sync read, how much of the tail they keep) and agree on exactly
 * one thing: a line that does not parse is dropped rather than fatal, because a truncated final line is
 * the expected shape of a process that died mid-write. That rule lived in both files; a fix to it would
 * have had to be made twice, and the second copy is the one that gets forgotten.
 *
 * @param {string} text
 * @returns {object[]}
 */
export function parseTrailLines(text) {
  return String(text)
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
}

/**
 * The entries already in the file, or an empty list.
 *
 * The ring **appends**; it does not restart. An earlier version began each process with an empty array
 * and wrote that array whole, so a restart silently erased every failure that had been kept precisely
 * because nobody was watching when they happened.
 *
 * **Asynchronous, because this is on the plugin's load path.** It was `readFileSync`, which blocks the
 * Host's event loop for the whole read while `apply()` is still mounting — the one place a synchronous
 * call has nothing to hide behind. `openTrail` is awaited by `apply` anyway, so the promise costs
 * nothing and the read now overlaps the two other files that `apply` opens.
 */
async function readExisting(file) {
  try {
    return parseTrailLines(await readFile(file, 'utf8')).slice(-MAX_ENTRIES);
  } catch {
    // No file yet is the normal first run.
    return [];
  }
}
/** At most one write per interval, so a fast turn cannot thrash the disk. */
const FLUSH_INTERVAL_MS = 1_000;
/** Collapse identical always-on lifecycle noise while preserving its frequency and time span. */
const ALWAYS_AGGREGATE_WINDOW_MS = 5_000;

function stableDiagnosticJson(value) {
  const normalize = (item) => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, normalize(item[key])]));
    }
    return item;
  };
  try {
    return JSON.stringify(normalize(value));
  } catch {
    return undefined;
  }
}

/**
 * The trail as its consumers hold it. Every method is optional on purpose: a component built without a
 * trail (the tests, a degraded boot) calls through `?.` and loses only the record.
 *
 * @typedef {object} Trail
 * @property {(kind: string, data?: object) => void} [record] Gated on the diagnostics switch.
 * @property {(kind: string, data?: object) => void} [recordAlways] Written whatever the switch says.
 * @property {(kind: string, data?: object) => void} [recordFailure]
 */

/**
 * @param {object} options
 * @param {string} options.dir The state directory (shared with the chat bindings).
 * @param {() => boolean} options.isEnabled Read **per record**, not once: a settings write mutates
 *   the plugin's config in place and remounts nothing, so a switch that turned the trail on would
 *   otherwise need a restart — which is exactly when a diagnostic is least useful.
 * @param {{warn: Function, debug: Function, info: Function}} options.log
 */
export async function openTrail({ dir, isEnabled, log }: any) {
  const file = join(dir, 'diagnostics.jsonl');
  let forcedFlag;
  const enabled = () => {
    if (forcedFlag !== undefined) return forcedFlag;
    try {
      return isEnabled() === true;
    } catch {
      return false;
    }
  };
  // Always return a live object: the configuration — or `/debug` from the chat — can turn recording
  // on later, and failures are recorded regardless.

  /**
   * Carry on from what is already on disk.
   *
   * The ring **appends**; it does not restart. An earlier version began each process with an empty
   * array and wrote that array whole, so a restart silently erased every failure that had been kept
   * precisely because nobody was watching when they happened.
   */
  const entries = await readExisting(file);
  let dirty = false;
  let timer;
  let chain = Promise.resolve();
  let closed = false;
  /** A per-open token: two instances in one process must never share a temp path. */
  const token = instanceToken();
  /** Signature -> most recent recordAlways entry; bounded with the persisted ring. */
  const repeatedAlways = new Map();

  const flush = () => {
    if (!dirty || closed) return chain;
    dirty = false;
    const snapshot = entries.slice();
    chain = chain
      .then(async () => {
        await writeAtomically(file, `${snapshot.map((entry) => JSON.stringify(entry)).join('\n')}\n`, token);
      })
      .catch((error) => {
        // Diagnostics must never affect the channel; a failed write is reported once and dropped.
        log.warn('could not write the diagnostic trail', { file, error: String(error?.message ?? error) });
      });
    return chain;
  };

  const schedule = () => {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, FLUSH_INTERVAL_MS);
    timer.unref?.();
  };

  return {
    file,
    /** The path the trail writes to, once it has been enabled at least once. */
    get path() {
      return file;
    },
    /** Whether events are currently being recorded. */
    get active() {
      return enabled();
    },
    /** Turn recording on or off from the chat, overriding the configuration until unload. */
    force(on) {
      forcedFlag = on === true;
      return forcedFlag;
    },
    /**
     * Mark the start of this process's trail.
     *
     * Always recorded, like a failure, because it is what makes a failure legible: without it the trail
     * is a flat list, and `/doctor` shows an error from six hours and two restarts ago as though it were
     * happening now. That is exactly the confusion this marker removes.
     */
    boot(detail: any = {}) {
      if (closed) return;
      entries.push({ t: new Date().toISOString(), event: 'boot', ...detail });
      while (entries.length > MAX_ENTRIES) entries.shift();
      dirty = true;
      schedule();
    },
    /**
     * Record a failure **whether or not the trail is switched on**.
     *
     * The switch exists to keep the channel from writing a log nobody asked for, and that is right for
     * the ordinary flow. It is wrong for a failure: a card that never updated is invisible from both
     * ends — the reader sees a stalled card and the operator sees nothing — so the events that explain
     * it are kept regardless. They are rare, and the ring stays bounded.
     *
     * **`failure: true` is what makes them findable, and it is not decoration.** `/doctor` had to guess
     * from the event's *name* (anything containing `fail`), so three events that were recorded here on
     * purpose — `push.threw`, `card.unreachable`, `model.tail-missing` — never appeared in its 最近异常
     * row at all: a failure that is written down and still invisible is the shape this channel keeps
     * fixing. The name convention is still honoured when reading, because the file outlives a version.
     */
    recordFailure(event, detail: any = {}) {
      if (closed) return;
      entries.push({ t: new Date().toISOString(), event, ...detail, failure: true });
      while (entries.length > MAX_ENTRIES) entries.shift();
      dirty = true;
      schedule();
    },
    /**
     * Record one event **whether or not the trail is switched on**.
     *
     * For the events that answer "why did this go wrong?" when nothing actually threw — a request that
     * was delegated, a listener that was never reached. A failure that returns cleanly leaves no trace
     * anywhere, and a diagnostic switch that has to be turned on *before* the problem is not a
     * diagnostic.
     */
    recordAlways(event, detail: any = {}) {
      if (closed) return;
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const callId = detail?.callId;
      const isNoisyGroupDrop =
        event === 'message.dropped' &&
        (detail?.reason === 'no-mention' ||
          detail?.reason === 'bot-sender' ||
          detail?.reason === 'self-bot' ||
          detail?.reason === 'bot-no-mention' ||
          detail?.reason === 'foreign-group');
      const aggregatable =
        isNoisyGroupDrop ||
        (callId !== undefined &&
          callId !== null &&
          Object.prototype.hasOwnProperty.call(detail, 'sessionId') &&
          Object.prototype.hasOwnProperty.call(detail, 'tool'));
      const signature = isNoisyGroupDrop
        ? stableDiagnosticJson([event, detail?.chatId ?? '', detail?.reason ?? ''])
        : aggregatable
          ? stableDiagnosticJson([event, detail])
          : undefined;
      const aggWindowMs = isNoisyGroupDrop ? 10 * 60_000 : ALWAYS_AGGREGATE_WINDOW_MS;
      const previous = signature ? repeatedAlways.get(signature) : undefined;
      if (
        previous &&
        nowMs - previous.lastAtMs <= aggWindowMs &&
        entries.includes(previous.entry)
      ) {
        previous.entry.count = Number(previous.entry.count ?? 1) + 1;
        previous.entry.firstAt = previous.entry.firstAt ?? previous.entry.t;
        previous.entry.lastAt = now;
        previous.lastAtMs = nowMs;
        dirty = true;
        schedule();
        return;
      }

      const entry = { t: now, event, ...detail };
      entries.push(entry);
      while (entries.length > MAX_ENTRIES) entries.shift();
      if (signature) {
        repeatedAlways.delete(signature);
        while (repeatedAlways.size >= MAX_ENTRIES) {
          const oldest = repeatedAlways.keys().next().value;
          if (oldest === undefined) break;
          repeatedAlways.delete(oldest);
        }
        repeatedAlways.set(signature, { entry, lastAtMs: nowMs });
      }
      dirty = true;
      schedule();
    },
    /**
     * Record one event.
     *
     * `event` is a stable short name (`card.open`, `push.failed`) so the trail can be grepped; the
     * rest is whatever identifies the occurrence — a session id, an element id, an error message.
     */
    record(event, detail: any = {}) {
      if (closed || !enabled()) return;
      entries.push({ t: new Date().toISOString(), event, ...detail });
      while (entries.length > MAX_ENTRIES) entries.shift();
      dirty = true;
      schedule();
    },
    /**
     * A copy of the in-memory ring, so `/doctor` can inspect this run's events without a synchronous
     * disk read on the message-dispatch thread.
     *
     * @returns {object[]}
     */
    snapshot() {
      return entries.slice();
    },
    /** Write what is buffered and stop. Called on unload, so the last events are not lost. */
    async dispose() {
      if (closed) return;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      await flush();
      closed = true;
    },
  };
}
