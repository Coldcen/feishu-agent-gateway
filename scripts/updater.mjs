#!/usr/bin/env node
/**
 * Updater swap checks with a real tarball. The gateway runs the user's own Claude / Codex, so an update
 * does not carry the engine binaries an older package installed over to the new app; a swap that fails
 * puts the old app back as it was, binaries included.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const { checkForUpdate, confirmPendingPackageUpdate, performUpdate, readPendingPackageUpdate } = await import('../dist/gateway/updater.js');
const { ReloadSupervisor } = await import('../dist/gateway/supervisor.js');
const plat = `${process.platform}-${process.arch}`;
const root = mkdtempSync(join(tmpdir(), 'swap-'));
const mkApp = (dir, ver, entry = 'process.exit(0)\n') => {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: ver }));
  writeFileSync(join(dir, 'bin', 'gateway.js'), entry);
};
const app = join(root, 'app');
mkApp(app, '1.0.0');
writeFileSync(join(app, '.release-meta.json'), JSON.stringify({ version: '1.0.0', buildId: '1.0.0' }));
for (const [scope, name, v] of [['@anthropic-ai', `claude-agent-sdk-${plat}`, '0.3.303'], ['@openai', `codex-${plat}`, `0.164.0-${plat}`]]) {
  const d = join(app, 'node_modules', scope, name); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'package.json'), JSON.stringify({ version: v })); writeFileSync(join(d, 'bin'), 'x');
}
const pkg = join(root, 'pkg'); mkApp(pkg, '1.1.0');
const tgz = join(root, 'pkg.tar.gz'); execFileSync('tar', ['-czf', tgz, '-C', pkg, '.']);
const buf = readFileSync(tgz); const sha = createHash('sha256').update(buf).digest('hex');
const manifest = { version: '1.1.0', commit: 'abc1234', tarball: 'feishu-gateway.tar.gz', sha256: sha };
const fetchImpl = async (url) => ({ ok: true, status: 200, json: async () => manifest, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) });
const stateDir = join(root, 'state');

const bothDownloading = Promise.withResolvers();
let downloads = 0;
const simultaneousFetch = async (url) => {
  if (url.includes('latest.json')) return fetchImpl(url);
  if (++downloads === 2) bothDownloading.resolve();
  await bothDownloading.promise;
  return fetchImpl(url);
};
const opts = { releaseBaseUrl: 'https://x.invalid', appDir: app, stateDir, fetchImpl: simultaneousFetch, force: true };
const attempts = await Promise.allSettled([performUpdate(opts), performUpdate(opts)]);
const accepted = attempts.filter((attempt) => attempt.status === 'fulfilled');
assert.equal(accepted.length, 1, 'two simultaneous calls can only install once');
assert.equal(accepted[0].value.updated, true);
assert.match(String(attempts.find((attempt) => attempt.status === 'rejected').reason), /等待启动确认/);
assert.equal(JSON.parse(readFileSync(join(app, 'package.json'))).version, '1.1.0', 'new code installed');
assert.ok(!existsSync(join(app, 'node_modules/@anthropic-ai', `claude-agent-sdk-${plat}`)), 'no bundled claude carried: the user\'s own runs');
assert.ok(!existsSync(join(app, 'node_modules/@openai', `codex-${plat}`)), 'no bundled codex carried: the user\'s own runs');
assert.ok(existsSync(join(`${app}.bak`, 'node_modules/@openai', `codex-${plat}`, 'bin')), 'the backup retains its codex binary');
assert.ok(existsSync(join(`${app}.bak`, 'node_modules/@anthropic-ai', `claude-agent-sdk-${plat}`, 'bin')), 'the backup retains its claude binary');
const awaitingBoot = readPendingPackageUpdate(app);
assert.ok(awaitingBoot, 'activation is pending until the worker proves it can boot');
await assert.rejects(performUpdate({ releaseBaseUrl: 'https://x.invalid', appDir: app, stateDir, fetchImpl, force: true }), /等待启动确认/);
assert.equal(confirmPendingPackageUpdate(app, awaitingBoot), true);
console.log('swap ok');

// Forced failure: make the app's parent read-only so both rename and cp fall over
if (process.getuid?.() !== 0) {
  writeFileSync(join(app, '.release-meta.json'), JSON.stringify({ version: '1.0.0', buildId: '1.0.0' }));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  writeFileSync(join(app, 'bin', 'keep.txt'), 'old app');
  chmodSync(join(app, 'bin'), 0o500);
  chmodSync(root, 0o500);
  await assert.rejects(performUpdate({ releaseBaseUrl: 'https://x.invalid', appDir: app, stateDir, fetchImpl, force: true }));
  chmodSync(root, 0o700); chmodSync(join(app, 'bin'), 0o700);
  assert.equal(readFileSync(join(app, 'bin', 'keep.txt'), 'utf8'), 'old app', 'the old app is left as it was after a failed swap');
  console.log('rollback ok');
}
async function waitFor(check, message, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function packageFixture(dir, version) {
  const archive = `${dir}.tar.gz`;
  execFileSync('tar', ['-czf', archive, '-C', dir, '.']);
  const data = readFileSync(archive);
  const pkgManifest = {
    version,
    tarball: 'gateway.tar.gz',
    sha256: createHash('sha256').update(data).digest('hex'),
  };
  return async () => ({
    ok: true,
    json: async () => pkgManifest,
    arrayBuffer: async () => data,
  });
}

const releaseBaseUrl = 'https://x.invalid';
{
  const incomplete = join(root, 'incomplete');
  mkdirSync(incomplete, { recursive: true });
  writeFileSync(join(incomplete, 'package.json'), JSON.stringify({ version: '3.0.0' }));
  const entryBefore = readFileSync(join(app, 'bin', 'gateway.js'), 'utf8');
  await assert.rejects(performUpdate({ releaseBaseUrl, appDir: app, stateDir, fetchImpl: packageFixture(incomplete, '3.0.0') }), /bin\/gateway\.js/);
  assert.equal(readFileSync(join(app, 'bin', 'gateway.js'), 'utf8'), entryBefore);
  assert.equal(readPendingPackageUpdate(app), undefined);
}

{
  const stall = (signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const keepAlive = setTimeout(() => {}, 500);
  try {
    const checked = await checkForUpdate({
      releaseBaseUrl, appDir: app, timeoutMs: 25,
      fetchImpl: async (_url, { signal }) => ({ ok: true, json: () => stall(signal) }),
    });
    assert.equal(checked.ok, false, 'a stalled manifest body times out');
    const stalledDownload = async (url, { signal }) => url.includes('latest.json')
      ? fetchImpl(url)
      : { ok: true, arrayBuffer: () => stall(signal) };
    await assert.rejects(performUpdate({
      releaseBaseUrl, appDir: app, stateDir, fetchImpl: stalledDownload, force: true, downloadTimeoutMs: 25,
    }), { name: 'TimeoutError' });
    assert.equal(readPendingPackageUpdate(app), undefined, 'a stalled download never starts an app swap');
  } finally {
    clearTimeout(keepAlive);
  }
}

// Keep IPC open without handling gateway:ready, like a supervisor predating package journals.
// The CLI follows its normal worker startup path, with the network startup stubbed out.
{
  const install = join(root, 'legacy-supervisor');
  const runtimeApp = join(install, 'app');
  const journal = runtimeApp + '.update-pending.json';
  mkApp(runtimeApp, '2.0.0', [
    "import { GatewayServer, startGatewayCli } from '../dist/gateway/server.js';",
    'GatewayServer.prototype.start = async function () { return this; };',
    'GatewayServer.prototype.stop = async function () {};',
    "await startGatewayCli(['--worker']);",
  ].join('\n'));
  cpSync(fileURLToPath(new URL('../dist', import.meta.url)), join(runtimeApp, 'dist'), { recursive: true });
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(runtimeApp, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(runtimeApp, 'package.json'), JSON.stringify({ version: '2.0.0', type: 'module' }));
  const toSha256 = 'b'.repeat(64);
  writeFileSync(join(runtimeApp, '.release-meta.json'), JSON.stringify({ buildId: '2.0.0', sha256: toSha256 }));
  writeFileSync(journal, JSON.stringify({
    id: randomUUID(), ownerPid: process.pid, fromBuildId: '1.0.0', fromSha256: 'a'.repeat(64), toSha256,
  }));
  const worker = fork(join(runtimeApp, 'bin', 'gateway.js'), [], {
    cwd: runtimeApp,
    env: { ...process.env, DSH_PROFILE_DIR: install, FEISHU_GATEWAY_SUPERVISED: '1', FEISHU_GATEWAY_SUPERVISOR_CONFIRMS_UPDATES: '' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    execArgv: [],
  });
  const exited = once(worker, 'exit');
  let ready = false;
  worker.on('message', (msg) => { if (msg?.type === 'gateway:ready') ready = true; });
  try {
    await waitFor(() => ready, 'the worker started under the legacy supervisor');
    assert.ok(readPendingPackageUpdate(runtimeApp), 'ready alone must not confirm a package');
    await waitFor(() => !existsSync(journal), 'the stable worker cleared its own pending update', 10_000);
  } finally {
    worker.kill();
    await exited;
  }
}

// The original release can only boot with its own dependency. The new release passes preflight,
// then crashes in worker mode. The ordinary source snapshot links to the dependency in app/.
{
  const install = join(root, 'runtime-crash');
  const runtimeApp = join(install, 'app');
  const nextApp = join(install, 'next');
  const bootLog = join(install, 'boots.log');
  const log = { info() {}, warn() {}, error() {} };
  const supervisor = new ReloadSupervisor({ rootDir: runtimeApp, log });
  const events = () => existsSync(bootLog) ? readFileSync(bootLog, 'utf8').trim().split('\n') : [];
  const entry = (version, crash) => `
    const { appendFileSync } = require('node:fs');
    const dep = require('../node_modules/fixture-dependency/value.cjs');
    if (process.argv.some((arg) => arg.startsWith('--verify'))) process.exit(dep === ${JSON.stringify(version)} ? 0 : 1);
    if (process.env.FEISHU_GATEWAY_SUPERVISOR_CONFIRMS_UPDATES !== '1') process.exit(1);
    appendFileSync(${JSON.stringify(bootLog)}, ${JSON.stringify(`${version}:`)} + dep + '\\n');
    if (dep !== ${JSON.stringify(version)}) process.exit(1);
    if (${crash}) {
      setTimeout(() => process.exit(1), 5150);
      return;
    }
    process.on('message', (msg) => {
      if (msg.type === 'gateway:query-busy') process.send({ type: 'gateway:busy-status', busy: false });
      if (msg.type === 'gateway:prepare-reload') process.exit(0);
    });
    process.send({ type: 'gateway:ready' });
  `;
  for (const [dir, version, crash] of [[runtimeApp, '1.0.0', false], [nextApp, '2.0.0', true]]) {
    mkApp(dir, version, entry(version, crash));
    const dep = join(dir, 'node_modules', 'fixture-dependency');
    mkdirSync(dep, { recursive: true });
    writeFileSync(join(dep, 'value.cjs'), `module.exports = ${JSON.stringify(version)};`);
  }
  try {
    await supervisor.start();
    await waitFor(() => events().includes('1.0.0:1.0.0'), 'the original worker started');
    assert.equal(supervisor.saveSnapshot(), true);
    supervisor.updatingInFlight = true;
    const next = await performUpdate({
      releaseBaseUrl: 'https://x.invalid',
      appDir: runtimeApp,
      stateDir: install,
      fetchImpl: packageFixture(nextApp, '2.0.0'),
    });
    assert.equal(next.updated, true);
    await supervisor.reloadOnSelfUpdate();
    await waitFor(() => events().includes('2.0.0:2.0.0'), 'the candidate actually tried to boot');
    await waitFor(() => events().filter((event) => event === '1.0.0:1.0.0').length === 2,
      'the supervisor reopened the old worker with the old dependency after a slow boot failure', 10_000);
    assert.equal(JSON.parse(readFileSync(join(runtimeApp, 'package.json'))).version, '1.0.0');
    assert.equal(readPendingPackageUpdate(runtimeApp), undefined, 'rollback releases the installer for the next update');
    console.log('startup rollback restored the previous worker and dependencies');

    mkApp(nextApp, '2.1.0', entry('2.1.0', false));
    writeFileSync(join(nextApp, 'node_modules', 'fixture-dependency', 'value.cjs'), `module.exports = '2.1.0';`);
    supervisor.updatingInFlight = true;
    await performUpdate({ releaseBaseUrl, appDir: runtimeApp, stateDir: install, fetchImpl: packageFixture(nextApp, '2.1.0') });
    await supervisor.reloadOnSelfUpdate();
    await waitFor(() => events().includes('2.1.0:2.1.0'), 'the healthy release started');
    assert.ok(readPendingPackageUpdate(runtimeApp), 'ready still needs the stability window');
    await waitFor(() => !readPendingPackageUpdate(runtimeApp), 'the stable release was confirmed', 10_000);
    assert.equal(JSON.parse(readFileSync(join(runtimeApp, 'package.json'))).version, '2.1.0');
  } finally {
    await supervisor.stop();
    rmSync(supervisor.lkgSnapshotDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}
console.log('updater swap checks passed');
