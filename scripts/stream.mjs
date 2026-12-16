#!/usr/bin/env node
/**
 * The streaming-card test suite.
 *
 * **One file per domain, one runner.** This was a single 6 400-line script: every change paid for all
 * 220 tests, and finding the fixture for one card behaviour meant searching a file nobody could hold in
 * their head. The harness and the fakes live in `./stream/harness.mjs`; each domain file registers its
 * own tests as it is imported, and they run in the order listed below — which is the order they were in
 * before the split, so the output still reads the same way.
 *
 * `--only <substring>` (repeatable) and `--list` still work, and still across the whole suite;
 * `--domain <file>` (repeatable) narrows the run to some of the files below:
 *
 *   node scripts/stream.mjs --list
 *   node scripts/stream.mjs --only "the queue block"
 *   node scripts/stream.mjs --domain delivery --domain hitl
 *
 * @module scripts/stream
 */

import * as harness from './stream/harness.mjs';

/** The domain files, in file order. `scripts/test.mjs` runs each as its own process, in parallel. */
const DOMAINS = ['card', 'delivery', 'content', 'hitl', 'tail', 'events', 'clicks', 'invisible', 'bg-e2e'];

// `--domain <name>` (repeatable) runs only those files; each file stands on its own.
const wanted = process.argv.flatMap((arg, i, argv) => (arg === '--domain' && argv[i + 1] ? [argv[i + 1]] : []));
const unknown = wanted.filter((name) => !DOMAINS.includes(name));
if (unknown.length) {
  console.error(`unknown --domain ${unknown.join(', ')}; known: ${DOMAINS.join(', ')}`);
  process.exit(1);
}

// In file order. Each import evaluates a domain's tests; nothing is exported back.
for (const name of wanted.length ? DOMAINS.filter((d) => wanted.includes(d)) : DOMAINS) {
  await import(`./stream/${name}.mjs`);
}

harness.finish();
