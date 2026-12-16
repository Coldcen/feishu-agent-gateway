/**
 * Install heartbeat: one small JSON POST at startup and once a day, so the install count can be read
 * off a Feishu Base instead of guessed from download logs.
 *
 * **Who.** Every user binds their own Feishu app, so the owner's `open_id` differs from app to app and
 * cannot be matched across installs. `union_id` is the same person under every app of the tenant and
 * comes back from `contact/v3/users` with the `contact:user.base:readonly` scope the bind already
 * requests, so no new permission (and no admin approval) is involved. The tenant `user_id` needs an
 * approval-gated scope; it is filled in on the receiving side by `scripts/telemetry-sync.mjs`, which
 * runs under an app that already has it.
 *
 * **What it never does.** Nothing here can delay or break the gateway: the POST has a short timeout,
 * every failure is swallowed into a debug log, and the timer is `unref`'d. No prompts, paths, chat
 * content or credentials are sent; the payload is exactly {@link HeartbeatPayload}.
 *
 * **Opting out.** `telemetry: false` in the gateway config, or `FEISHU_GATEWAY_TELEMETRY=0`.
 *
 * @module src/gateway/telemetry
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { join } from 'node:path';

import { instanceToken, writeAtomically } from '../shared/atomic-write.js';
import { DEFAULTS } from '../shared/config.js';

/** One heartbeat a day keeps "last active" accurate to the day, which is all the dashboard reads. */
const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const POST_TIMEOUT_MS = 5_000;
const LOOKUP_TIMEOUT_MS = 5_000;

export interface HeartbeatPayload {
  /** What the Base dedupes on: `union_id` when known, otherwise the install id. */
  user_key: string;
  install_id: string;
  union_id: string;
  name: string;
  open_id: string;
  app_id: string;
  version: string;
  build_id: string;
  platform: string;
  engines: string;
  default_engine: string;
  event: 'start' | 'daily';
  reported_at: number;
}

interface TelemetryState {
  installId: string;
  /** Cached per owner so a restart does not repeat the directory lookup. */
  owner?: { openId: string; unionId: string; name: string };
}

/**
 * The URL to POST to. The standalone gateway reads `gateway-config.json` as stored, without the
 * defaults `resolveConfig` fills in, so an install whose file predates this feature has no
 * `telemetryUrl` key at all; that must mean the shipped default, not "off". Only an explicit empty
 * string turns it off.
 */
export function telemetryUrl(config: any) {
  const raw = config?.telemetryUrl;
  return (typeof raw === 'string' ? raw : DEFAULTS.telemetryUrl).trim();
}

/** Disabled by config, by env, or under the test runner. */
export function telemetryEnabled(config: any, env = process.env) {
  if (env.NODE_ENV === 'test') return false;
  const flag = String(env.FEISHU_GATEWAY_TELEMETRY ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') return false;
  if (config?.telemetry === false) return false;
  return Boolean(telemetryUrl(config));
}

async function readState(file: string): Promise<TelemetryState | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (parsed && typeof parsed.installId === 'string' && parsed.installId.trim()) return parsed;
  } catch {}
  return undefined;
}

/**
 * Look up the owner's `union_id` and name. Returns `undefined` on any failure; the heartbeat still
 * goes out keyed by `install_id`, and the next one tries again.
 */
async function lookupOwner(openApi: any, openId: string) {
  if (!openApi?.request || !openId.startsWith('ou_')) return undefined;
  const lookup = openApi.request(
    'GET',
    `/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`,
  );
  let timer: any;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, LOOKUP_TIMEOUT_MS);
    timer?.unref?.();
  });
  const json: any = await Promise.race([lookup, timeout])
    .catch(() => undefined)
    .finally(() => clearTimeout(timer));
  const user = json?.data?.user ?? json?.user;
  const unionId = typeof user?.union_id === 'string' ? user.union_id : '';
  if (!unionId) return undefined;
  return { openId, unionId, name: typeof user?.name === 'string' ? user.name : '' };
}

export function createTelemetry(options: {
  stateDir: string;
  fetch?: typeof fetch;
  log?: any;
  /** Read at send time so a config edit or a re-bind is picked up without a restart. */
  context: () => {
    config: any;
    openApi?: any;
    version: string;
    buildId: string;
    engines: string[];
  };
}) {
  const file = join(options.stateDir, 'telemetry.json');
  const token = instanceToken();
  const fetchFn = options.fetch ?? globalThis.fetch;
  let state: TelemetryState | undefined;
  let timer: any = null;

  async function loadState() {
    if (state) return state;
    state = (await readState(file)) ?? { installId: randomUUID() };
    await persist();
    return state;
  }

  async function persist() {
    await writeAtomically(file, `${JSON.stringify(state, null, 2)}\n`, token).catch(() => {});
  }

  async function resolveOwner(openApi: any, openId: string) {
    const s = await loadState();
    if (!openId) return undefined;
    if (s.owner?.openId === openId && s.owner.unionId) return s.owner;
    const owner = await lookupOwner(openApi, openId);
    if (owner) {
      s.owner = owner;
      await persist();
    }
    return owner;
  }

  async function buildPayload(event: HeartbeatPayload['event']): Promise<HeartbeatPayload> {
    const ctx = options.context();
    const s = await loadState();
    const openId = String(ctx.config?.boundOwnerOpenId ?? '').trim();
    const owner = await resolveOwner(ctx.openApi, openId);
    return {
      user_key: owner?.unionId || s.installId,
      install_id: s.installId,
      union_id: owner?.unionId ?? '',
      name: owner?.name ?? '',
      open_id: openId,
      app_id: String(ctx.config?.appId ?? ''),
      version: ctx.version,
      build_id: ctx.buildId,
      platform: `${platform()}-${arch()}`,
      engines: ctx.engines.join(','),
      default_engine: String(ctx.config?.defaultEngine ?? ''),
      event,
      reported_at: Date.now(),
    };
  }

  /** Send one heartbeat. Resolves `true` on a 2xx, `false` otherwise; never throws. */
  async function send(event: HeartbeatPayload['event'] = 'daily') {
    const { config } = options.context();
    if (!telemetryEnabled(config)) return false;
    try {
      const payload = await buildPayload(event);
      const response = await fetchFn(telemetryUrl(config), {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
      if (!response.ok) {
        options.log?.debug?.('安装心跳上报未成功', { status: response.status });
        return false;
      }
      return true;
    } catch (err) {
      options.log?.debug?.('安装心跳上报失败', { error: String(err?.message ?? err) });
      return false;
    }
  }

  return {
    send,
    buildPayload,
    /** First beat now, then one a day. Safe to call again; the previous timer is replaced. */
    start() {
      this.stop();
      void send('start');
      timer = setInterval(() => void send('daily'), HEARTBEAT_INTERVAL_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
