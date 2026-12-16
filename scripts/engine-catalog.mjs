#!/usr/bin/env node
/**
 * Engine catalog contract: every engine is described once in `ENGINE_CATALOG`, and the places that
 * used to list engines by hand now read it. A new engine that misses a field, a driver, a probe or
 * a vendor logo fails here instead of rendering as DSH somewhere in a card.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
const stateDir = mkdtempSync(join(tmpdir(), 'feishu-engine-catalog-'));
process.env.FEISHU_STATE_DIR = stateDir;
const isolatedEnv = { ...process.env, HOME: stateDir, PATH: '', FEISHU_STATE_DIR: stateDir };

const catalog = await import('../dist/engines/catalog.js');
const { ENGINE_CATALOG, ENGINE_IDS, ENGINE_ALIASES } = catalog;
const { ENGINES } = await import('../dist/shared/schema.js');
const { AgentDetector } = await import('../dist/engines/detector.js');
const { versionCache, warmVersionAsync } = await import('../dist/engines/contract.js');
const { EngineHub } = await import('../dist/engines/hub.js');
const { vendorIconNames } = await import('../dist/shared/assets/vendor-icons.js');
const { isPlaceholderTitle } = await import('../dist/shared/session-title.js');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok   ${name}`);
}

await test('ENGINE_IDS, the catalog rows and the config schema list the same engines in the same order', () => {
  assert.deepEqual(ENGINE_CATALOG.map((item) => item.id), [...ENGINE_IDS]);
  assert.deepEqual(ENGINES, [...ENGINE_IDS]);
});

await test('every catalog row fills the fields cards and diagnostics read', () => {
  for (const item of ENGINE_CATALOG) {
    for (const field of ['name', 'description', 'shortName', 'vendorKey', 'pillColor', 'tagColor']) {
      assert.ok(typeof item[field] === 'string' && item[field], `${item.id}.${field}`);
    }
    assert.equal(item.prefix === '', item.id === 'dsh', `${item.id}: only DSH has no session prefix`);
    if (item.prefix) assert.ok(item.prefix.endsWith(':'), `${item.id}.prefix ends with a colon`);
    for (const id of item.skillAffinity ?? []) assert.ok(ENGINE_IDS.includes(id), `${item.id}.skillAffinity: ${id}`);
  }
  const prefixes = ENGINE_CATALOG.map((item) => item.prefix).filter(Boolean);
  assert.equal(new Set(prefixes).size, prefixes.length, 'session prefixes are unique');
});

await test('a session id routes back to the engine whose prefix it carries', () => {
  for (const item of ENGINE_CATALOG) {
    const sid = `${item.prefix}0123abcd-0123-4567-89ab-0123456789ab`;
    assert.equal(catalog.engineOfSession(sid), item.id);
    assert.ok(catalog.sessionEngineMatches(item.id, sid));
    assert.ok(isPlaceholderTitle(sid), `${sid} counts as an untitled session`);
    assert.equal(ENGINE_ALIASES[item.id], item.id, `${item.id} is its own alias`);
  }
});

await test('lookups fall back to DSH for an unknown engine, as the old ternaries did', () => {
  assert.equal(catalog.engineVendorKey('nope'), 'dsh');
  assert.equal(catalog.enginePillColor('nope'), 'sc_blue');
  assert.equal(catalog.engineDisplayName('nope'), 'DeepSeek Harness');
  assert.equal(catalog.engineTagColor('nope'), undefined);
  assert.equal(catalog.engineUsesBrowserLogin('nope'), false);
  assert.deepEqual(catalog.engineSkillOrder('nope'), [...ENGINE_IDS]);
});

await test('skill search order starts with the engine, then its affinity, then catalog order', () => {
  assert.deepEqual(catalog.engineSkillOrder('kiro'), ['kiro', 'claude', 'dsh', 'cursor', 'codex', 'qoder', 'antigravity', 'paseo']);
  assert.deepEqual(catalog.engineSkillOrder('codex'), ['codex', 'dsh', 'cursor', 'claude', 'kiro', 'qoder', 'antigravity', 'paseo']);
  assert.deepEqual(catalog.engineSkillOrder('qoder'), ['qoder', 'claude', 'dsh', 'cursor', 'kiro', 'codex', 'antigravity', 'paseo']);
  assert.deepEqual(catalog.engineSkillOrder('antigravity'), ['antigravity', 'claude', 'dsh', 'cursor', 'kiro', 'codex', 'qoder', 'paseo']);
  for (const id of ENGINE_IDS) assert.equal(catalog.engineSkillOrder(id).length, ENGINE_IDS.length);
});

await test('the detector probes every catalog engine', () => {
  const detector = new AgentDetector({ getConfig: () => ({}), env: isolatedEnv });
  const snapshot = detector.probeAll();
  assert.deepEqual(Object.keys(snapshot), [...ENGINE_IDS]);
  for (const id of ENGINE_IDS) assert.ok(snapshot[id], `${id} has a status`);
});

await test('Claude and Codex report the selected CLI version separately from their ACP adapters', async () => {
  const previous = versionCache.get(process.execPath);
  versionCache.delete(process.execPath);
  // Node supplies a real, harmless --version command with a version distinct from the adapter.
  const config = Object.fromEntries(ENGINE_IDS.map((id) => [`${id}Bin`, process.execPath]));
  const detector = new AgentDetector({ getConfig: () => config, env: isolatedEnv });
  try {
    const cold = ['claude', 'codex'].map((id) => [id, detector.probeOne(id)]);
    for (const [id, initial] of cold) {
      assert.equal(initial.binary, process.execPath, id);
      assert.equal(initial.version, undefined, id + ': an unprobed CLI must not inherit the adapter version');
      assert.match(initial.adapterVersion, /^\d+\.\d+\.\d+/);
    }
    const warmup = warmVersionAsync(process.execPath, isolatedEnv);
    assert.equal(warmVersionAsync(process.execPath, isolatedEnv), warmup, 'overlapping probes share one process');
    const statuses = await detector.probeAllAsync();
    for (const [id, initial] of cold) {
      assert.equal(statuses[id].binary, process.execPath);
      assert.equal(statuses[id].version, process.versions.node, 'read --version from the configured executable');
      assert.equal(statuses[id].adapterVersion, initial.adapterVersion);
      assert.notEqual(statuses[id].version, statuses[id].adapterVersion);
      const missing = new AgentDetector({
        getConfig: () => ({ [id + 'Bin']: join(stateDir, 'missing-' + id) }),
        env: isolatedEnv,
      }).probeOne(id);
      assert.equal(missing.version, undefined, 'a missing pinned CLI must not report another install or adapter version');
      assert.equal(missing.online, false);
    }
  } finally {
    if (previous === undefined) versionCache.delete(process.execPath);
    else versionCache.set(process.execPath, previous);
  }
});

await test('the hub registers one driver per catalog engine and wires its auth status into the detector', () => {
  const hub = new EngineHub({ getConfig: () => ({}), env: isolatedEnv });
  try {
    assert.deepEqual([...hub.engines.keys()], [...ENGINE_IDS]);
    for (const id of ENGINE_IDS) {
      assert.equal(hub[id], hub.engines.get(id), `hub.${id}`);
      assert.equal(hub.ctx[`${id}Engine`], hub.engines.get(id), `ctx.${id}Engine`);
      assert.equal(hub.ctx.get(`${id}Engine`), hub.engines.get(id), `ctx.get('${id}Engine')`);
      if (id !== 'dsh') assert.equal(typeof hub.engines.get(id).onAuthStatus, 'function', `${id}.onAuthStatus`);
    }
    hub.engines.get('kiro').onAuthStatus({ authenticated: true });
    assert.deepEqual(hub.detector.liveAuth.get('kiro'), { authenticated: true });
  } finally {
    for (const driver of hub.engines.values()) driver?.dispose?.();
  }
});

await test('every vendor logo the catalog names is bundled', () => {
  const bundled = new Set(vendorIconNames());
  for (const key of catalog.engineVendorKeys()) assert.ok(bundled.has(key), `logo for ${key}`);
});

rmSync(stateDir, { recursive: true, force: true });
console.log(`${passed}/${passed} checks passed`);
process.exit(0);
