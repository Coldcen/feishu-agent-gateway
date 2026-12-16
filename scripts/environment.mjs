#!/usr/bin/env node
/**
 * Environment checks: the base-dependency manifest, the private toolchain's PATH order, and that the
 * gateway runs only the engines the user installed: no engine installs, no bundled fallback, and the
 * copies older releases left are cleaned up. A test HOME keeps the machine's own installs out of the way.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(join(tmpdir(), 'feishu-env-'));
const home = join(root, 'home');
mkdirSync(home, { recursive: true });
// The probes' default candidate lists are built from homedir() at import time
process.env.HOME = home;
process.env.USERPROFILE = home;

const deps = await import('../dist/shared/dependencies.js');
const toolchain = await import('../dist/shared/toolchain.js');
const { removeEngineLeftovers } = await import('../dist/shared/engine-leftovers.js');

const IS_WIN = process.platform === 'win32';

// --- manifest -------------------------------------------------------------------------------------

const ids = deps.DEPENDENCIES.map((d) => d.id);
assert.deepEqual(
  deps.DEPENDENCIES.filter((d) => d.kind === 'base').map((d) => d.id),
  ['git', 'lark-cli'],
  'base environment is Git and lark-cli (Node is bootstrapped by the installer)',
);
for (const engine of ['claude', 'codex', 'cursor', 'kiro', 'qoder', 'antigravity', 'dsh']) {
  assert.ok(!ids.includes(engine), `${engine} is not installed by the gateway: the user's own install runs`);
}

// Every base dependency has an install on all three platforms
for (const dep of deps.DEPENDENCIES) {
  for (const platform of ['darwin', 'linux', 'win32']) {
    assert.ok(deps.installMethod(dep, platform), `${dep.id} installs on ${platform}`);
    assert.ok(deps.manualInstallCommand(dep, platform), `${dep.id} has a manual command on ${platform}`);
  }
}

// npm installs go to the private prefix with the gateway's own Node, never a global prefix
const env = { ...process.env, FEISHU_GATEWAY_STATE_DIR: join(root, 'state') };
const npmInstall = deps.installInvocation(deps.dependency('lark-cli'), process.platform, env);
assert.ok(npmInstall.args.includes('--prefix'), 'npm install uses --prefix');
assert.equal(npmInstall.args[npmInstall.args.indexOf('--prefix') + 1], toolchain.toolsPrefix(env));
assert.ok(npmInstall.args.includes('@larksuite/cli'));

// A Linux Git install never waits on a sudo password prompt a background service cannot answer
assert.match(deps.installInvocation(deps.dependency('git'), 'linux', env).args.at(-1), /sudo -n/);

// A base dependency that exists but does not run is not installed (macOS's /usr/bin/git stub)
{
  const fakeBin = join(root, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  const broken = join(fakeBin, IS_WIN ? 'lark-cli.cmd' : 'lark-cli');
  writeFileSync(broken, IS_WIN ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const brokenEnv = { ...env, PATH: fakeBin };
  const located = await deps.locateDependency(deps.dependency('lark-cli'), brokenEnv);
  assert.notEqual(located, broken, 'a lark-cli that fails --version does not count');

  const slow = join(fakeBin, IS_WIN ? 'slow-version.cmd' : 'slow-version');
  writeFileSync(slow, IS_WIN ? '@ping -n 2 127.0.0.1 >nul\r\n@exit /b 0\r\n' : '#!/bin/sh\n/bin/sleep 0.2\n', { mode: 0o755 });
  const pending = deps.locateDependency({ kind: 'base', candidates: () => [slow] });
  const first = await Promise.race([
    pending.then(() => 'version'),
    new Promise((resolve) => setTimeout(resolve, 0, 'timer')),
  ]);
  assert.equal(first, 'timer', 'an external version probe leaves the event loop free');
  assert.equal(await pending, slow);
}

// --- toolchain PATH -------------------------------------------------------------------------------

// A service PATH misses what the user's terminal adds (nvm, a custom npm prefix, the login shell's
// PATH): a bare name still resolves through the binary scan. POSIX only (fake programs are scripts).
if (!IS_WIN) {
  const scan = await import('../dist/shared/binary-scan.js');
  const { resolveExecutable } = await import('../dist/engines/contract.js');
  const shellHome = join(root, 'shell-home');
  const fake = (dir, name) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  };
  const nvmBin = join(shellHome, '.nvm', 'versions', 'node', 'v22.3.0', 'bin');
  fake(nvmBin, 'claude');
  const npmrcBin = join(shellHome, 'my-npm', 'bin');
  fake(npmrcBin, 'qodercli');
  writeFileSync(join(shellHome, '.npmrc'), 'registry=https://registry.npmmirror.com\nprefix=~/my-npm\n');
  // Only the login shell knows this one: the rc file adds it, the service PATH does not
  const rcOnly = join(shellHome, 'rc-only');
  fake(rcOnly, 'kiro-cli');
  writeFileSync(join(shellHome, '.profile'), `PATH="${rcOnly}:$PATH"\necho noisy rc output\n`);
  const shellEnv = { HOME: shellHome, SHELL: '/bin/sh', ENV: join(shellHome, '.profile'), PATH: '/usr/bin:/bin' };
  scan.resetBinaryScan();
  assert.equal(resolveExecutable(['claude'], shellEnv), join(nvmBin, 'claude'), 'nvm-installed claude is found');
  assert.equal(resolveExecutable(['qodercli'], shellEnv), join(npmrcBin, 'qodercli'), '~/.npmrc prefix is scanned');
  assert.equal(resolveExecutable(['kiro-cli'], shellEnv), join(rcOnly, 'kiro-cli'), "the login shell's PATH is used");
  assert.equal(resolveExecutable(['claude'], { ...shellEnv, FEISHU_NO_BINARY_SCAN: '1' }), undefined, 'the scan can be turned off');
  // PATH still wins over the scan
  const onPath = join(root, 'on-path');
  fake(onPath, 'claude');
  assert.equal(resolveExecutable(['claude'], { ...shellEnv, PATH: `${onPath}:/usr/bin` }), join(onPath, 'claude'));
  scan.resetBinaryScan();
}

const withPath = toolchain.withToolchainPath(`/a${delimiter}/b`, env).split(delimiter);
assert.equal(withPath.at(-1), toolchain.toolsBinDir(env), 'the tool prefix trails PATH: it never shadows an engine the user installed');
assert.ok(!withPath.includes(join(env.FEISHU_GATEWAY_STATE_DIR, 'bin')), 'no lark-cli wrapper directory: agents use the user\'s own CLI');
assert.ok(withPath.includes(dirname(process.execPath)), "the gateway's own Node is on PATH for npm launchers");
assert.deepEqual(withPath.slice(-3, -1), ['/a', '/b'], 'the existing PATH follows, in order');
assert.equal(
  toolchain.withToolchainPath(`${toolchain.toolsBinDir(env)}${delimiter}/a`, env).split(delimiter).at(-1),
  toolchain.toolsBinDir(env),
  'a PATH that already led with the tool prefix has it moved to the end',
);
assert.equal(
  new Set(toolchain.withToolchainPath(toolchain.withToolchainPath('/a', env), env).split(delimiter)).size,
  toolchain.withToolchainPath('/a', env).split(delimiter).length,
  'applying twice adds no duplicates',
);
assert.equal(
  toolchain.toolsBinDir(env),
  IS_WIN ? toolchain.toolsPrefix(env) : join(toolchain.toolsPrefix(env), 'bin'),
  "npm's per-platform prefix layout",
);

// --- the engines older releases supplied are removed ----------------------------------------------

{
  const { codexHomeDir } = await import('../dist/engines/codex/probe.js');
  const leftRoot = join(root, 'left');
  const leftHome = join(leftRoot, 'home');
  const leftEnv = { HOME: leftHome, USERPROFILE: leftHome, FEISHU_GATEWAY_STATE_DIR: join(leftRoot, 'state') };
  const toolsBin = toolchain.toolsBinDir(leftEnv);
  const modules = toolchain.toolsModulesDir(leftEnv);
  const put = (file, text = 'x') => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { mode: 0o755 });
  };
  const codexBin = join(toolsBin, IS_WIN ? 'codex.cmd' : 'codex');
  const claudeBin = join(toolsBin, IS_WIN ? 'claude.exe' : 'claude');
  const larkBin = join(toolsBin, IS_WIN ? 'lark-cli.cmd' : 'lark-cli');
  put(codexBin);
  put(claudeBin);
  put(larkBin);
  put(join(modules, '@openai', 'codex', 'package.json'), '{}');
  put(join(modules, '@larksuite', 'cli', 'package.json'), '{}');
  // A terminal launcher an older release wrote, and one the user owns
  const termDir = IS_WIN ? join(leftEnv.FEISHU_GATEWAY_STATE_DIR, 'bin') : join(leftHome, '.local', 'bin');
  const ours = join(termDir, IS_WIN ? 'codex.cmd' : 'codex');
  const mine = join(termDir, IS_WIN ? 'qodercli.cmd' : 'qodercli');
  put(ours, '#!/bin/sh\n# feishu-gateway terminal command: runs the copy the gateway installed\n');
  put(mine, '#!/bin/sh\necho mine\n');
  put(join(codexHomeDir(leftEnv), 'auth.json'), '{}');

  const first = removeEngineLeftovers(leftEnv);
  assert.deepEqual(first.failed, []);
  assert.ok(!existsSync(codexBin) && !existsSync(claudeBin), 'engine launchers in the tool prefix are removed');
  assert.ok(!existsSync(join(modules, '@openai', 'codex')), 'and the engine packages behind them');
  assert.ok(!existsSync(ours), "the gateway's terminal launcher is removed");
  assert.ok(existsSync(mine), "a file the user put there stays");
  assert.ok(existsSync(larkBin) && existsSync(join(modules, '@larksuite', 'cli')), 'base tools in the prefix stay');
  assert.ok(existsSync(join(codexHomeDir(leftEnv), 'auth.json')), "the engine's config and login are untouched");
  assert.deepEqual(removeEngineLeftovers(leftEnv), { removed: [], failed: [] }, 'second start: nothing to do');
}

// --- engines resolve only to the user's own install ---------------------------------------------

{
  const { probeCodexAgent } = await import('../dist/engines/codex/probe.js');
  const { probeClaudeAgent } = await import('../dist/engines/claude/probe.js');
  const bare = { ...env, HOME: home, USERPROFILE: home, FEISHU_NO_BINARY_SCAN: '1', PATH: IS_WIN ? process.env.SystemRoot || 'C:\\Windows' : '/usr/bin:/bin' };
  // The candidate lists name only the user's install locations, never the gateway's own directories
  const { DEFAULT_CODEX_BINS } = await import('../dist/engines/codex/probe.js');
  const { DEFAULT_CLAUDE_BINS } = await import('../dist/engines/claude/probe.js');
  const { DEFAULT_QODER_BINS } = await import('../dist/engines/qoder/probe.js');
  for (const [name, bins] of [['codex', DEFAULT_CODEX_BINS], ['claude', DEFAULT_CLAUDE_BINS], ['qodercli', DEFAULT_QODER_BINS]]) {
    assert.ok(!bins.some((bin) => bin.includes('.feishu-channel') || bin.includes('node_modules')), `${name}: no gateway-supplied candidate`);
  }
  // A machine with none of its own reports the engine missing rather than falling back to a package copy
  const missing = join(root, 'no-such-codex');
  assert.equal(probeCodexAgent({ bin: missing, env: bare }).installed, false, 'no bundled codex fallback');
  assert.equal(probeClaudeAgent({ bin: join(root, 'no-such-claude'), env: bare }).installed, false, 'no bundled claude fallback');
}

rmSync(root, { recursive: true, force: true });
console.log('environment checks passed');
