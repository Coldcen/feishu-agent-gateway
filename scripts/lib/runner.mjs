/**
 * The test runner every suite shares: `test`, `--only`, `--list`, and the summary.
 *
 * **One definition, because there were seven.** Each entry file and each suite harness carried its own
 * copy — the same forty lines, and the tails had already drifted: `scripts/groups/harness.mjs` exited on
 * a failure *before* checking whether `--only` matched anything while `scripts/stream/harness.mjs` did it
 * after; some files ended with `process.exitCode = 1` and others with `process.exit`, and the number of
 * lines of a failure message echoed under its name was 4, 5, 6 or 8 depending on the file. None of that
 * ever changed an outcome, and all of it is the kind of difference that only matters on the day someone
 * reads a failing run and wonders why the detail stops after four lines.
 *
 * A suite runner is the last place duplication can be afforded, because it is where the verification for
 * every other change in this repository comes from: a fix to failure attribution, or a new flag, would
 * have to be made seven times and trusted seven times.
 *
 * **`console` is captured at import time on purpose.** `scripts/integration.mjs` replaces
 * **`console`'s functions are captured at import time on purpose — the object is not.** Reading
 * `console.log` at call time would follow `scripts/integration.mjs`, which replaces `console.log`/
 * `warn`/`error` with a capture function to observe the plugin's own logging; holding the *object* is no
 * better, because that reassignment mutates the same object and the runner's own output is swallowed with
 * it. That is not hypothetical: this file first said `const out = console`, and the whole integration
 * suite printed nothing while still exiting 0 — the byte-for-byte comparison against the previous output
 * is what caught it. Binding the two methods here means a suite can replace `console` freely and still
 * get its `ok` lines and summary.
 *
 * `test` awaits every body in file order, which is what makes a rejection attributable to the test that
 * caused it — and what every copy already did.
 *
 * **`scripts/smoke.mjs` and `scripts/qr.mjs` keep their own small runners on purpose.** Both start every
 * body eagerly and collect the promises (`await Promise.all(pending)`), so folding them in would change
 * their execution model from concurrent to sequential — a behaviour change no test asked for, in the two
 * suites whose subject is pure computation and whose own runners are twenty lines. They are the only
 * copies left, and they are deliberately not identical to this one.
 *
 * @module scripts/lib/runner
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Paseo is a daemon engine with a real `~/.paseo` by default. A suite that lists sessions would
 * otherwise connect to the developer's live daemon and leave the websocket open, which both leaks
 * a connection and can make a finished suite hang forever. Keep every runner-backed suite on a
 * credential-free home; the Paseo probe is then offline and the driver never dials out.
 */
process.env.PASEO_HOME = mkdtempSync(join(tmpdir(), 'paseo-test-home-'));

/** Held from module load: the real functions, before any suite replaces them on `console`. */
const out = {
  log: console.log.bind(console),
  error: console.error.bind(console),
};

/** How many lines of a failure's message are echoed under its name. */
const ERROR_LINES = 6;

let checks = 0;
let failures = 0;
/** Tests skipped by `--only`, so the summary says so instead of looking like a shortened suite. */
let skipped = 0;

/** `--only <substring>`, repeatable; `--only=<substring>` also works. */
const ONLY = (() => {
  const wanted = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--only' && argv[i + 1]) wanted.push(argv[i + 1]);
    else if (argv[i].startsWith('--only=')) wanted.push(argv[i].slice('--only='.length));
  }
  return wanted;
})();

/** `--list` prints every test name and exits, so a name can be found without running anything. */
const LIST = process.argv.includes('--list');

/** Every name registered, in file order — the order the suites were written in. */
const NAMES = [];

/**
 * Register one case and run it.
 *
 * A body that throws fails its own test and nothing else; the suite carries on, which is what makes one
 * broken assertion readable instead of hiding every later one behind it.
 */
export async function test(name, fn) {
  NAMES.push(name);
  if (LIST) return;
  if (ONLY.length > 0 && !ONLY.some((needle) => name.toLowerCase().includes(needle.toLowerCase()))) {
    skipped += 1;
    return;
  }
  checks += 1;
  try {
    await fn();
    out.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    out.error(`  FAIL ${name}`);
    out.error(
      String(error?.message ?? error)
        .split('\n')
        .slice(0, ERROR_LINES)
        .map((line) => `       ${line}`)
        .join('\n'),
    );
  }
}

/**
 * Print what the run came to, and set the exit status. Called once, after the last suite import.
 *
 * `immediate` is for the suites that hold open handles — a websocket, a timer, a loaded module table —
 * and would otherwise sit there after the summary; those called `process.exit` themselves. The rest set
 * `exitCode` and let stdout drain, because `process.exit` can truncate a pipe, which is the one failure
 * mode that would hide the evidence of a failing run.
 *
 * **The exit status is not a formality.** One copy of this ended with `console.exit(0)` — a function that
 * does not exist, so `--list` threw — and had no failure branch at all, which meant a failing run exited
 * 0 and the `&&` chain in `npm test` walked straight past it. A suite that cannot fail is not a suite;
 * that is the one behaviour here worth writing down twice.
 */
export function finish({ immediate = false } = {}) {
  if (LIST) {
    // One per line, in file order, so `--only` can be aimed without reading the file.
    for (const name of NAMES) out.log(name);
    process.exit(0);
  }

  out.log(`\n${checks - failures}/${checks} checks passed` + (skipped > 0 ? ` · ${skipped} skipped` : ''));

  // Checked before the exit status: running a filter that matches nothing is not a passing run, and a
  // suite that silently ran no tests is the one result that must never look like success.
  if (ONLY.length > 0 && checks === 0) {
    out.error(`\nno test matched --only ${ONLY.map((n) => `"${n}"`).join(' ')}`);
    process.exit(1);
  }
  if (immediate) process.exit(failures > 0 ? 1 : 0);
  if (failures > 0) process.exitCode = 1;
}
