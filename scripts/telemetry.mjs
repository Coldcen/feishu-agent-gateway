#!/usr/bin/env node
/**
 * Install heartbeat checks: the opt-out switches, a stable install id across restarts, the owner
 * lookup cache, the exact payload shape, and that a failing endpoint never throws.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { createTelemetry, telemetryEnabled } = await import('../dist/gateway/telemetry.js');
const { resolveConfig } = await import('../dist/shared/config.js');

const URL = 'https://example.invalid/hook';

// --- switches -----------------------------------------------------------------------------------
{
  const env = {};
  assert.equal(telemetryEnabled({ telemetryUrl: URL }, env), true, 'on by default once a URL is set');
  assert.equal(telemetryEnabled({ telemetryUrl: '' }, env), false, 'an explicit empty URL turns it off');
  // The standalone gateway passes gateway-config.json as stored: no telemetryUrl key at all.
  assert.equal(telemetryEnabled({ appId: 'cli_x' }, env), false, 'no URL configured means no heartbeat');
  assert.equal(telemetryEnabled({}, env), false);
  assert.equal(telemetryEnabled({ telemetryUrl: URL, telemetry: false }, env), false, 'config opt-out');
  assert.equal(telemetryEnabled({ telemetryUrl: URL }, { FEISHU_GATEWAY_TELEMETRY: '0' }), false, 'env opt-out');
  assert.equal(telemetryEnabled({ telemetryUrl: URL }, { NODE_ENV: 'test' }), false, 'never under tests');
  const cfg = resolveConfig({});
  assert.equal(cfg.telemetry, true);
  assert.equal(cfg.telemetryUrl, '', 'ships with no stats webhook');
  assert.equal(resolveConfig({ telemetryUrl: '' }).telemetryUrl, '', 'an empty URL turns it off');
  assert.equal(resolveConfig({ telemetryUrl: URL }).telemetryUrl, URL, 'a configured URL is kept');
  assert.equal(resolveConfig({ telemetry: false }).telemetry, false);
}

// --- payload, install id, owner cache -----------------------------------------------------------
const saved = process.env.NODE_ENV;
delete process.env.NODE_ENV;
const dir = mkdtempSync(join(tmpdir(), 'telemetry-'));
try {
  const posts = [];
  let lookups = 0;
  const openApi = {
    async request(method, path) {
      lookups += 1;
      assert.equal(method, 'GET');
      assert.ok(path.startsWith('/open-apis/contact/v3/users/ou_owner'), path);
      return { code: 0, data: { user: { union_id: 'on_abc', name: '张三', user_id: 'must.not.leak' } } };
    },
  };
  const config = { telemetryUrl: URL, boundOwnerOpenId: 'ou_owner', appId: 'cli_x', defaultEngine: 'claude', appSecret: 'SECRET' };
  const make = (fetchFn) =>
    createTelemetry({
      stateDir: dir,
      fetch: fetchFn,
      context: () => ({ config, openApi, version: '0.13.0', buildId: '0.13.0+abc', engines: ['claude', 'codex'] }),
    });
  const okFetch = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body), init });
    return { ok: true, status: 200 };
  };

  const first = make(okFetch);
  assert.equal(await first.send('start'), true);
  const body = posts[0].body;
  assert.equal(posts[0].url, URL);
  assert.equal(posts[0].init.method, 'POST');
  assert.deepEqual(
    Object.keys(body).sort(),
    ['app_id', 'build_id', 'default_engine', 'engines', 'event', 'install_id', 'name', 'open_id', 'platform', 'reported_at', 'union_id', 'user_key', 'version'],
    'the payload is exactly the documented fields',
  );
  assert.equal(body.union_id, 'on_abc');
  assert.equal(body.user_key, 'on_abc', 'dedupe key is the union_id when known');
  assert.equal(body.name, '张三');
  assert.equal(body.engines, 'claude,codex');
  assert.equal(body.event, 'start');
  assert.match(body.install_id, /^[0-9a-f-]{36}$/);
  assert.ok(!JSON.stringify(body).includes('SECRET'), 'never carries the app secret');

  // A second instance (a restart) keeps the id and does not repeat the directory lookup.
  const second = make(okFetch);
  await second.send('daily');
  assert.equal(posts[1].body.install_id, body.install_id, 'install id survives a restart');
  assert.equal(lookups, 1, 'owner lookup is cached on disk');
  const stored = JSON.parse(readFileSync(join(dir, 'telemetry.json'), 'utf8'));
  assert.equal(stored.owner.unionId, 'on_abc');

  // Re-binding to another owner looks up again.
  config.boundOwnerOpenId = 'ou_owner2';
  await second.send('daily');
  assert.equal(lookups, 2, 'a new owner is looked up');

  // Failures are swallowed.
  const failing = make(async () => {
    throw new Error('network down');
  });
  assert.equal(await failing.send('daily'), false);
  const non2xx = make(async () => ({ ok: false, status: 500 }));
  assert.equal(await non2xx.send('daily'), false);

  // A lookup failure still sends, keyed by install id.
  openApi.request = async () => {
    throw new Error('99991672 no permission');
  };
  config.boundOwnerOpenId = 'ou_owner3';
  await second.send('daily');
  assert.equal(posts.at(-1).body.union_id, '');
  assert.equal(posts.at(-1).body.install_id, body.install_id);
  assert.equal(posts.at(-1).body.user_key, body.install_id, 'falls back to the install id');
} finally {
  if (saved !== undefined) process.env.NODE_ENV = saved;
  rmSync(dir, { recursive: true, force: true });
}

console.log('telemetry ok');
