#!/usr/bin/env node
/**
 * Zero-tolerance TypeScript type check (`tsc --noEmit`).
 *
 * @module scripts/typecheck
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

if (!existsSync(tsc)) {
  console.log('typecheck skipped: typescript is not installed (npm install to enable it)');
  process.exit(0);
}

const run = spawnSync(process.execPath, [tsc, '--noEmit', '-p', join(root, 'tsconfig.json')], {
  cwd: root,
  encoding: 'utf8',
});

if (run.status !== 0) {
  if (run.stdout) process.stderr.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  console.error('typecheck failed: fix TypeScript errors reported above.');
  process.exit(1);
}

console.log('typecheck ok: 0 errors');
