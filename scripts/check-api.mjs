#!/usr/bin/env node
/**
 * Compare a module's export surface against a recorded baseline.
 *
 * **Why this exists, and why it is stronger than the test suite.** A refactor that moves code is only safe
 * if nothing a caller can see has changed — and "the tests pass" is a weaker statement than it sounds,
 * because tests cover the paths someone thought to write. When `lib/cards/process.js` was split into five
 * files behind a barrel, the tests went green and that proved the paths they exercise; comparing the
 * export surface proved the *whole* API: 21 names before, 21 after, none added, none dropped.
 *
 * The failure it is aimed at is quiet. A barrel that re-exports with `export *` publishes every internal
 * helper the split created — `markOf`, `buildRows`, `boundWindow` — and nothing breaks. It just becomes
 * part of the module's contract, and the next caller may depend on it.
 *
 * Usage:
 *   node scripts/check-api.mjs --snapshot <module> [<module>...]   record the current surface
 *   node scripts/check-api.mjs [<module>...]                       compare (all recorded modules by default)
 *
 * The baseline is `scripts/api-baseline.json`, checked in on purpose: a deliberate API change is a
 * one-line diff there, which is exactly the review signal an accidental one deserves.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = resolve(ROOT, 'scripts/api-baseline.json');

const argv = process.argv.slice(2);
const snapshot = argv.includes('--snapshot');
const targets = argv.filter((a) => !a.startsWith('--'));

const MOVED_BASELINE_PATHS = {
  'src/channels/feishu/cards/process.js': 'dist/channels/feishu/cards/process/index.js',
  'src/channels/feishu/cards/picker.js': 'dist/channels/feishu/cards/picker/index.js',
  'src/channels/feishu/cards.js': 'dist/channels/feishu/cards/index.js',
  'src/channels/feishu/bridge/events.js': 'dist/channels/feishu/bridge/outbound.js',
  'src/channels/feishu/feishu-api.js': 'dist/channels/feishu/client/open-api/index.js',
};

/** Every name a module exports, sorted. `default` is included: it is a name a caller can use. */
async function surfaceOf(modulePath) {
  const mapped = MOVED_BASELINE_PATHS[modulePath];
  const runtimePath = mapped && existsSync(resolve(ROOT, mapped))
    ? mapped
    : modulePath.startsWith('src/') && existsSync(resolve(ROOT, 'dist'))
      ? modulePath.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js')
      : modulePath;
  const url = pathToFileURL(resolve(ROOT, runtimePath)).href;
  const mod = await import(url);
  return Object.keys(mod).sort();
}

const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
const wanted = targets.length > 0 ? targets : Object.keys(baseline);

if (wanted.length === 0) {
  console.error('nothing recorded yet — run with --snapshot <module> first');
  process.exit(2);
}

let changed = 0;
for (const modulePath of wanted) {
  let now;
  try {
    now = await surfaceOf(modulePath);
  } catch (error) {
    console.log(`${modulePath}\n  cannot load: ${String(error?.message ?? error).split('\n')[0]}`);
    changed += 1;
    continue;
  }

  if (snapshot) {
    baseline[modulePath] = now;
    console.log(`${modulePath}\n  recorded ${now.length} names`);
    continue;
  }

  const before = baseline[modulePath];
  if (!before) {
    console.log(`${modulePath}\n  not recorded (run --snapshot to start)`);
    continue;
  }

  const added = now.filter((n) => !before.includes(n));
  const dropped = before.filter((n) => !now.includes(n));
  if (added.length === 0 && dropped.length === 0) {
    console.log(`${modulePath}\n  unchanged (${now.length} names)`);
    continue;
  }
  changed += 1;
  console.log(`${modulePath}`);
  for (const n of added) console.log(`  + ${n}`);
  for (const n of dropped) console.log(`  - ${n}`);
}

if (snapshot) {
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`\nbaseline written to ${BASELINE.replace(ROOT + '/', '')}`);
  process.exit(0);
}

if (changed > 0) {
  console.log(`\n${changed} module(s) changed surface. A deliberate change updates the baseline; an accidental one is a bug.`);
  process.exit(1);
}
console.log('\nevery recorded surface is unchanged.');
