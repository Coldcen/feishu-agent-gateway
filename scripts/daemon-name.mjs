#!/usr/bin/env node
/**
 * The friendly-name launcher: the login item must say「feishu-gateway」, not「node」.
 *
 * macOS only: the named node copy (rpath fix + ad-hoc re-sign + prove-it-runs) and the plist that
 * points at it. On other platforms the suite is a no-op pass.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.platform !== 'darwin') {
  console.log('daemon-name: not macOS, skipped');
  process.exit(0);
}

const { ensureNamedNodeBinary } = await import('../dist/gateway/daemon.js');
const { execFileSync } = await import('node:child_process');

const dir = mkdtempSync(join(tmpdir(), 'feishu-daemon-name-'));
try {
  const paths = {
    platform: 'darwin',
    nodeBin: process.execPath,
    binDir: dir,
    namedNodePath: join(dir, 'feishu-gateway'),
  };
  const launchNode = await ensureNamedNodeBinary(paths);
  assert.equal(launchNode, paths.namedNodePath, 'the named copy is chosen over bare node');
  assert.ok(existsSync(paths.namedNodePath), 'the copy exists');
  // It must actually run — a Homebrew thin launcher needs its rpath pointed at the original lib.
  const version = execFileSync(launchNode, ['--version'], { encoding: 'utf8', timeout: 10_000 });
  assert.match(version, /^v\d+\./, 'the named copy executes');
  // process.title renames the running process for ps / Activity Monitor.
  const titled = execFileSync(launchNode, ['-e', 'process.title="feishu-gateway"; console.log(process.title)'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(titled.trim(), 'feishu-gateway');
  // Second call is a cache hit (same source marker), not a re-copy.
  const marker = readFileSync(`${paths.namedNodePath}.source`, 'utf8').trim();
  assert.ok(marker.length > 0, 'the source marker records which node was copied');
  const again = await ensureNamedNodeBinary(paths);
  assert.equal(again, paths.namedNodePath);
  // A broken nodeBin falls back to the plain path instead of failing the install.
  const fallback = await ensureNamedNodeBinary({ ...paths, nodeBin: join(dir, 'no-such-node'), namedNodePath: join(dir, 'fb-gateway') });
  assert.equal(fallback, join(dir, 'no-such-node'), 'failure falls back to the plain node path');
  console.log('daemon-name checks passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// Upgrade safety: the copy must resolve libnode through the version-stable opt path, so a
// `brew upgrade` + cleanup that deletes the old Cellar dir cannot kill the login item.
{
  const { execFileSync: exec2 } = await import('node:child_process');
  const dir2 = mkdtempSync(join(tmpdir(), 'feishu-daemon-upgrade-'));
  try {
    const paths = {
      platform: 'darwin',
      nodeBin: '/opt/homebrew/bin/node',
      binDir: dir2,
      namedNodePath: join(dir2, 'feishu-gateway'),
    };
    const launchNode = await ensureNamedNodeBinary(paths);
    if (launchNode === paths.namedNodePath) {
      const rpaths = exec2('otool', ['-l', launchNode], { encoding: 'utf8' })
        .split('LC_RPATH').slice(1)
        .map((chunk) => chunk.match(/path (\S+)/)?.[1])
        .filter(Boolean);
      const stable = rpaths.find((p) => /\/opt\/node\/lib$/.test(p));
      assert.ok(stable, `a version-stable opt rpath is present (${rpaths.join(', ')})`);
      // The stable path must actually carry the dylib the launcher asks for.
      const dylibs = exec2('ls', [stable], { encoding: 'utf8' });
      assert.match(dylibs, /libnode\.\d+\.dylib/, 'the stable opt lib dir carries libnode');
    }
    console.log('daemon-name upgrade-safety checks passed');
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
}
