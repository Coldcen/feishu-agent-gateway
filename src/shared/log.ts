/**
 * Leveled logger for the channel (`src/shared/log.ts`).
 *
 * The Harness does not hand a plugin a logger through `ctx`, and this package must not import one
 * (zero external dependencies beyond the vendored SDK), so the plugin owns a tiny leveled writer.
 * Every line is timestamped and prefixed so channel output is greppable in the Host's stdout/stderr.
 *
 * The level is mutable because it is a GUI-editable setting: a volatile field updates in place and
 * nothing remounts the plugin, so {@link Logger.setLevel} is how a `logLevel` change takes effect.
 * Scoped loggers share one threshold holder, so setting the level on the root reaches them all.
 *
 * @module src/shared/log
 */

import { createHash } from 'node:crypto';

import type { LogLevel } from '../types/config.js';
import type { Logger } from '../types/engine.js';

const LEVELS: Record<LogLevel, number> = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };
const PREFIX = '[channel-feishu]';
const OMIT = Symbol('omit-log-field');

/** Fields whose values must never reach stdout, including through nested SDK payloads. */
const SECRET_KEYS = new Set([
  'authorization',
  'body',
  'cookie',
  'cookies',
  'credentials',
  'data',
  'headers',
  'httpagent',
  'httpsagent',
  'proxyauthorization',
  'requestbody',
  'responsebody',
  'setcookie',
]);

/** Identifiers that remain useful for correlation after their original value is hidden. */
const STABLE_ID_KEYS = new Set([
  'appid',
  'chatid',
  'openid',
  'sessionid',
  'requestid',
  'messageid',
  'eventid',
  'callid',
  'workspaceid',
]);

const normalizedKey = (key: string): string => key.replace(/[^a-z0-9]/gi, '').toLowerCase();

function isSecretKey(key: string): boolean {
  const normalized = normalizedKey(key);
  return (
    SECRET_KEYS.has(normalized) ||
    /(?:secret|password|passwd|authorization|cookie|apikey|privatekey)/.test(normalized) ||
    /token$/.test(normalized) ||
    /^(?:request|response|payload|raw)(?:body|data)$/.test(normalized)
  );
}

function isStableIdKey(key: string): boolean {
  return STABLE_ID_KEYS.has(normalizedKey(key));
}

/** Hide an identifier while preserving a deterministic value for log correlation. */
function maskLogIdentifier(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const digest = createHash('sha256').update(`channel-feishu:${text}`).digest('hex').slice(0, 10);
  return `[id:${digest}]`;
}

/**
 * Last-resort protection for messages already flattened by an SDK or an error library.
 * Structured payloads should use {@link sanitizeLogValue}; this catches the common serialized forms.
 */
export function sanitizeLogText(input: unknown): string {
  const original = String(input ?? '');
  const trimmed = original.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.stringify(sanitizeLogValue(JSON.parse(trimmed)));
    } catch {
      // It only looked like JSON. Continue with conservative text redaction.
    }
  }

  let text = original;
  text = text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]');
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/_=-]+/gi, 'Basic [redacted]');
  text = text.replace(/\b(?:Digest|Negotiate|NTLM)\s+[^\r\n]+/gi, (match) => `${match.split(/\s+/, 1)[0]} [redacted]`);

  const idNames = 'app(?:lication)?|chat|open|session|request|message|event|call|workspace';
  text = text.replace(
    new RegExp(`((?:["']?)(?:${idNames})[_-]?id(?:["']?)\\s*[:=]\\s*)(["']?)([^\\s,;}\\]"']+)\\2`, 'gi'),
    (_match, lead, quote, value) => `${lead}${quote}${maskLogIdentifier(value)}${quote}`,
  );
  text = text.replace(/\b(?:cli|oc|ou|om)_[A-Za-z0-9_-]+\b/g, (value) => maskLogIdentifier(value));

  // Scalar secret fields in query strings, key=value text, and serialized object fragments.
  text = text.replace(
    /((?:["']?)(?:(?:app|client)?secret|password|passwd|(?:access|refresh|verification|tenant)?token|apiKey|authorization|cookie)(?:["']?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
    '$1[redacted]',
  );
  // body/data may contain an arbitrary nested object. Once unstructured, dropping the remainder is
  // safer than attempting to parse balanced braces with a regular expression.
  text = text.replace(/((?:["']?)(?:body|data)(?:["']?)\s*[:=]\s*).*$/gi, '$1[redacted]');
  return text;
}

function sanitized(value: unknown, seen: WeakSet<object>, key?: string, depth = 0): unknown | typeof OMIT {
  if (key && isSecretKey(key)) return OMIT;
  if (key && isStableIdKey(key) && value !== undefined && value !== null) {
    return maskLogIdentifier(value);
  }
  if (typeof value === 'string') return sanitizeLogText(value);
  if (typeof value === 'bigint') return String(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (depth >= 12) return '[max depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();

  if (value instanceof Error) {
    const result: Record<string, unknown> = {
      name: value.name,
      message: sanitizeLogText(value.message),
    };
    for (const field of ['code', 'status', 'method', 'url']) {
      try {
        const next = sanitized((value as any)[field], seen, field, depth + 1);
        if (next !== OMIT && next !== undefined) result[field] = next;
      } catch {}
    }
    const responseData = (value as any)?.response?.data;
    if (responseData && typeof responseData === 'object') {
      if (responseData.code !== undefined) result.apiCode = responseData.code;
      if (responseData.msg !== undefined) result.apiMessage = sanitizeLogText(responseData.msg);
    }
    return result;
  }

  if (Array.isArray(value)) {
    return value.map((item) => {
      const next = sanitized(item, seen, undefined, depth + 1);
      return next === OMIT ? undefined : next;
    });
  }

  const result: Record<string, unknown> = {};
  let entries: [string, unknown][];
  try {
    entries = Object.entries(value);
  } catch {
    return '[unreadable object]';
  }
  for (const [entryKey, entryValue] of entries) {
    try {
      const next = sanitized(entryValue, seen, entryKey, depth + 1);
      if (next !== OMIT && next !== undefined) result[entryKey] = next;
    } catch {
      result[entryKey] = '[unreadable value]';
    }
  }
  return result;
}

/** Recursively remove secrets and stably mask operational identifiers. */
function sanitizeLogValue(value: unknown): unknown {
  const next = sanitized(value, new WeakSet<object>());
  return next === OMIT ? undefined : next;
}

/** Render one value with the same sanitizer used by the root logger and SDK adapter. */
export function formatLogValue(value: unknown): string {
  if (typeof value === 'string') return sanitizeLogText(value);
  try {
    return JSON.stringify(sanitizeLogValue(value));
  } catch {
    return '[unserializable value]';
  }
}

/**
 * The build this process runs, stamped on every line as `[0.13.0+09157b7]`.
 *
 * `gateway.log` spans every hot update, so a warning from before a fix reads exactly like one from
 * after it. With the build on the line, `feishu-gateway logs triage` (`src/gateway/log-triage.ts`)
 * can say which problems the running build still has and which stopped at a given release.
 */
let buildTag = '';

/** Set once at startup by the gateway worker; an empty id removes the tag. */
export function setLogBuild(buildId?: string): void {
  const id = String(buildId ?? '').trim().replace(/[\s\]]/g, '');
  buildTag = id ? `[${id}] ` : '';
}

/** Only warn and error carry a level word; info lines keep their old shape. */
const LEVEL_TAG: Record<number, string> = { 1: 'ERROR ', 2: 'WARN ' };

export interface LogState {
  threshold: number;
  level: LogLevel | string;
}

export function createLogger(level: LogLevel | string = 'info', shared?: LogState): Logger {
  const state: LogState = shared ?? {
    threshold: LEVELS[level as LogLevel] ?? LEVELS.info,
    level,
  };

  /** Render one structured payload without letting a cycle or a throw break logging. */
  const render = (meta: unknown): string => {
    if (meta === undefined) return '';
    try {
      return ` ${JSON.stringify(sanitizeLogValue(meta))}`;
    } catch {
      return ' [unserializable meta]';
    }
  };

  const emit = (
    write: (...args: any[]) => void,
    min: number,
    message: string,
    meta?: unknown,
  ): void => {
    if (state.threshold < min) return;
    write(`${new Date().toISOString()} ${PREFIX} ${buildTag}${LEVEL_TAG[min] ?? ''}${sanitizeLogText(message)}${render(meta)}`);
  };

  return {
    get level() {
      return state.level;
    },
    setLevel(next: LogLevel | string) {
      state.level = next;
      state.threshold = LEVELS[next as LogLevel] ?? LEVELS.info;
      return state.level;
    },
    error: (message: string, meta?: unknown) => emit(console.error, LEVELS.error, message, meta),
    warn: (message: string, meta?: unknown) => emit(console.warn, LEVELS.warn, message, meta),
    info: (message: string, meta?: unknown) => emit(console.log, LEVELS.info, message, meta),
    debug: (message: string, meta?: unknown) => emit(console.log, LEVELS.debug, message, meta),
    scope: (name: string): Logger => {
      const inner = createLogger(level, state);
      const tag = (message: string) => `${name}: ${message}`;
      return {
        get level() {
          return inner.level;
        },
        setLevel: (next: LogLevel | string) => inner.setLevel(next),
        error: (message: string, meta?: unknown) => inner.error(tag(message), meta),
        warn: (message: string, meta?: unknown) => inner.warn(tag(message), meta),
        info: (message: string, meta?: unknown) => inner.info(tag(message), meta),
        debug: (message: string, meta?: unknown) => inner.debug(tag(message), meta),
        scope: (child: string) => inner.scope(`${name}:${child}`),
      };
    },
  };
}
