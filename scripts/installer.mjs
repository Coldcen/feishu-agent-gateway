import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

if (process.platform === 'win32') {
  console.log('POSIX installer checks skipped on Windows');
  process.exit(0);
}

const root = mkdtempSync(join(tmpdir(), 'feishu-installer-'));
try {
  const home = join(root, '模拟 Home');
  const state = join(home, '.feishu-channel');
  const wrapper = join(home, '.local', 'bin', 'feishu-gateway');
  const rc = join(home, '.bashrc');
  const commands = join(root, 'commands');
  const release = join(root, 'release');
  const pkg = join(root, 'pkg');
  for (const dir of [home, commands, release, join(pkg, 'bin')]) mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, join(commands, 'node'));
  for (const cmd of ['git', 'ln', 'launchctl']) {
    writeFileSync(join(commands, cmd), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  writeFileSync(join(commands, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: home,
    SHELL: '/bin/bash',
    PATH: [commands, process.env.PATH].join(delimiter),
    FEISHU_GATEWAY_STATE_DIR: state,
    FEISHU_GATEWAY_RELEASE_URL: `file://${release}`,
  };

  const publish = (version) => {
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version }));
    // A minimal setup entry records stdin and writes the CLI wrapper without touching local services.
    writeFileSync(join(pkg, 'bin/gateway.js'), `
      const fs = require('fs');
      const path = require('path');
      const wrapper = path.join(process.env.HOME, '.local/bin/feishu-gateway');
      fs.writeFileSync(wrapper, ${JSON.stringify(version)});
      fs.writeFileSync(path.join(process.env.FEISHU_GATEWAY_STATE_DIR, 'gateway-config.json'), ${JSON.stringify(version)});
      fs.appendFileSync(path.join(process.env.HOME, 'setup.log'), fs.readFileSync(0, 'utf8'));
      if (process.argv.includes('--fail-test-setup')) process.exit(1);
    `);
    const tarball = 'gateway.tar.gz';
    const archive = join(release, tarball);
    execFileSync('tar', ['-czf', archive, '-C', pkg, '.']);
    const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
    writeFileSync(join(release, 'latest.json'), JSON.stringify({ version, tarball, sha256 }));
  };

  const run = (args = []) => {
    const result = spawnSync('bash', ['install.sh', ...args], {
      detached: true, env, input: 'headless setup input\n', encoding: 'utf8', timeout: 15_000,
    });
    if (result.error) throw result.error;
    return result;
  };

  publish('1.0.0');
  const install = run();
  assert.equal(install.status, 0, install.stderr);
  assert.equal(readFileSync(wrapper, 'utf8'), '1.0.0');
  assert.equal(readFileSync(join(home, 'setup.log'), 'utf8'), 'headless setup input\n');

  const reinstall = run();
  assert.equal(reinstall.status, 0, reinstall.stderr);
  assert.equal(readFileSync(rc, 'utf8').match(/export PATH=/g)?.length, 1);

  publish('1.1.0');
  const previousDaemon = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const previousExit = new Promise((resolve) => previousDaemon.once('exit', () => resolve(true)));
  try {
    writeFileSync(join(state, 'gateway.pid'), `${previousDaemon.pid}\n`);
    const failed = run(['--fail-test-setup']);
    assert.equal(failed.status, 1, failed.stdout);
    assert.match(failed.stderr, /setup 执行失败/);
    assert.equal(JSON.parse(readFileSync(join(state, 'app/package.json'), 'utf8')).version, '1.0.0');
    assert.equal(readFileSync(wrapper, 'utf8'), '1.0.0');
    assert.equal(readFileSync(join(state, 'gateway-config.json'), 'utf8'), '1.0.0');
    const stopped = await Promise.race([previousExit, new Promise((resolve) => setTimeout(resolve, 60, false))]);
    assert.equal(stopped, false, 'failed setup preserves the background process it inherited');
  } finally {
    previousDaemon.kill();
    await previousExit;
  }
  console.log('headless install, repeat install, and setup rollback passed');

  const customState = join(home, "自定义 '$state'");
  const customApp = join(customState, 'app');
  mkdirSync(join(customApp, 'bin'), { recursive: true });
  writeFileSync(join(customApp, 'bin/gateway.js'), 'console.log(process.env.FEISHU_GATEWAY_STATE_DIR)\n');
  const daemon = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { installDaemon } from './dist/gateway/daemon.js';
      const [stateDir, appDir, nodeBin] = process.argv.slice(1);
      const options = { stateDir, appDir, nodeBin, platform: 'linux' };
      await assert.rejects(installDaemon({ ...options, nodeBin: nodeBin + '-missing' }), { code: 'ENOENT' });
      const result = await installDaemon(options);
      assert.equal(result.mode, 'detached-pid');
      assert.ok(result.pid > 0);
  `, customState, customApp, process.execPath], { env, encoding: 'utf8', timeout: 10_000 });
  if (daemon.error) throw daemon.error;
  assert.equal(daemon.status, 0, daemon.stderr);
  assert.equal(execFileSync(wrapper, { env, encoding: 'utf8' }).trimEnd(), customState);
  const log = join(customState, 'logs/gateway.log');
  for (let i = 0; i < 30 && !readFileSync(log, 'utf8').trim(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(readFileSync(log, 'utf8').trimEnd(), customState);
  console.log('detached startup errors and custom CLI/daemon state directory passed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
