/**
 * Shared formatting helpers for card text.
 *
 * Ported from `agent-runtime-be`'s `feishu/cards/theme/format.ts` and the token formatter in
 * `feishu/cards/common.ts`. Kept free of any Feishu or Harness import so a card builder stays a
 * pure function of its input.
 *
 * @module src/channels/feishu/cards/design/format
 */

import { tailUnits } from '../../../../shared/text.js';

/** Default display time zone for every timestamp shown on a card. */
const DEFAULT_TZ = 'Asia/Shanghai';

/**
 * One `Intl.DateTimeFormat` per (shape, locale, time zone).
 *
 * **Constructing a formatter costs more than formatting with it.** Measured on this machine: ~0.033 ms
 * to construct, ~0.001 ms to `format()`. Every timestamp on every card was building a fresh one — a
 * 10-row session card asks for eleven — which measured **1.01 ms for a card that should cost 0.1 ms**,
 * and it was the largest single item inside the session picker's own render. The instances are
 * immutable and `format` holds no state, so sharing one is safe; the key set is three shapes × the one
 * zone in configuration.
 *
 * @param {string} shape The option shape's name — see the three callers below.
 * @param {string} locale
 * @param {string} timeZone Resolved by the caller, so this never sees `undefined`.
 * @param {Intl.DateTimeFormatOptions} options
 */
const formatterCache = new Map<any, any>();
function formatterFor(shape, locale, timeZone, options) {
  const key = `${shape}\u0000${locale}\u0000${timeZone}`;
  let cached = formatterCache.get(key);
  if (cached === undefined) {
    cached = new Intl.DateTimeFormat(locale, { timeZone, ...options });
    formatterCache.set(key, cached);
  }
  return cached;
}

/**
 * Compact token count: `0`, `999`, `94K`, `1M`.
 *
 * Rounding to K can cross the next unit boundary (999,500 → 1000K), which reads as a broken
 * number, so anything at or past 999,500 is promoted to M. The M form keeps one decimal and
 * drops a trailing zero (`1M`, `1.2M`).
 */
export function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1_000) return String(Math.round(n));
  const k = Math.round(n / 1_000);
  if (k < 1_000) return `${k}K`;
  return `${Math.round(n / 100_000) / 10}M`;
}

function dayKey(ms, timeZone) {
  return formatterFor('day', 'en-CA', timeZone, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

/** The `HH:mm` shape, shared by {@link formatWhen} and {@link formatClock}. */
const clockText = (date, timeZone) =>
  formatterFor('clock', 'zh-CN', timeZone, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);

/**
 * A human timestamp: `今天 10:00` / `昨天 14:54` / `09/16 14:54`.
 *
 * The relative form is only used when the caller passes `nowMs`, so a render is reproducible in
 * a test and a stale card cannot re-interpret "today" at read time.
 *
 * @param {string|number|undefined} value ISO string or epoch ms.
 */
export function formatWhen(value, options: any = {}) {
  if (value === undefined || value === null || value === '') return '—';
  const date = new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return '—';
  const timeZone = options.timeZone || DEFAULT_TZ;
  const clock = clockText(date, timeZone);

  if (options.nowMs !== undefined) {
    const key = dayKey(ms, timeZone);
    const day = 24 * 60 * 60 * 1000;
    if (key === dayKey(options.nowMs, timeZone)) return `今天 ${clock}`;
    if (key === dayKey(options.nowMs - day, timeZone)) return `昨天 ${clock}`;
    if (key === dayKey(options.nowMs + day, timeZone)) return `明天 ${clock}`;
  }

  const md = formatterFor('md', 'zh-CN', timeZone, { month: '2-digit', day: '2-digit' }).format(date);
  return `${md} ${clock}`;
}

/** `HH:mm` only — for a card footer's "updated at" line. */
export function formatClock(ms, timeZone = DEFAULT_TZ) {
  return clockText(new Date(ms), timeZone || DEFAULT_TZ);
}


/** Shorten a path for a card, keeping the tail (the part that identifies it). */
export function shortenPath(path, max = 48) {
  const text = String(path ?? '').replace(/\\/g, '/');
  if (text.length <= max) return text;
  return `…${tailUnits(text, max - 1)}`;
}

/** Hover tip for every refresh control, so the wording is defined once. */
export const REFRESH_TIP = '重新读取最新状态';
