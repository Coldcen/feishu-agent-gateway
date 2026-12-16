#!/usr/bin/env node
/**
 * `npm test`: compile once, then run every suite as its own process, several at a time.
 *
 * The suites used to run one after another in an `&&` chain, about a minute end to end, and most of
 * that was the streaming suite waiting on real timers (retry back-offs, grace windows). Waiting costs
 * no CPU, so running the suites side by side takes about as long as the slowest file instead of the
 * sum. The streaming suite is the long one, so it is split into its domain files (`--domain`), each
 * of which already stood on its own.
 *
 * Each job's output is buffered and printed whole when it ends, so the log reads suite by suite as
 * before. A failing job's output is printed again at the end, next to the summary, where it is found.
 *
 * The compile step is `tsc -p tsconfig.json`: it type-checks with the same settings `scripts/
 * typecheck.mjs` uses and fails on any error, so a separate `--noEmit` pass is not run here.
 *
 *   node scripts/test.mjs              # everything
 *   node scripts/test.mjs -j 1         # one at a time, for a timing-sensitive investigation
 *   TEST_JOBS=4 node scripts/test.mjs
 *
 * @module scripts/test
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PASEO_TEST_HOME = mkdtempSync(join(tmpdir(), 'paseo-test-home-'));

/**
 * Every streaming domain file, read from the directory so a new one cannot be left out of the run
 * (`scripts/stream.mjs` rejects a name it does not list, so a file added there only fails loudly).
 * The slow ones lead.
 */
const SLOW_FIRST = ['delivery', 'hitl', 'content', 'tail', 'events'];
const STREAM_DOMAINS = readdirSync(join(ROOT, 'scripts', 'stream'))
  .filter((file) => file.endsWith('.mjs') && file !== 'harness.mjs')
  .map((file) => file.slice(0, -'.mjs'.length))
  .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
function rank(name) {
  const at = SLOW_FIRST.indexOf(name);
  return at < 0 ? SLOW_FIRST.length : at;
}

/** Longest first, so the slow ones are not left to start last. */
const JOBS = [
  // The release runs it too and refuses to publish on a finding; failing here catches it on the MR.
  // CI runs it as a job of its own beside this one (`SKIP_AUDIT=1`): it is CPU-bound and needs no install.
  ...(process.env.SKIP_AUDIT === '1' ? [] : [{ name: 'audit', args: ['scripts/audit.mjs'] }]),
  { name: 'check-api', args: ['scripts/check-api.mjs'] },
  { name: 'integration', args: ['scripts/integration.mjs'] },
  ...STREAM_DOMAINS.map((domain) => ({ name: `stream:${domain}`, args: ['scripts/stream.mjs', '--domain', domain] })),
  { name: 'commands', args: ['scripts/commands.mjs'] },
  { name: 'redact', args: ['scripts/redact.mjs'] },
  { name: 'cot', args: ['scripts/cot.mjs'] },
  { name: 'thought-translate', args: ['scripts/thought-translate.mjs'] },
  ...[
    'smoke',
    'daemon-name',
    'inbound',
    'panels',
    'groups',
    'dsh-queue',
    'dsh-models',
    'upload',
    'qr',
    'cli-lark',
    'claude',
    'passthrough',
    'chat-context',
    'installer',
    'updater',
    'environment',
    'kiro',
    'codex',
    'qoder',
    'antigravity',
    'paseo',
    'engine-catalog',
    'telemetry',
    'log-triage',
  ].map((name) => ({ name, args: [`scripts/${name}.mjs`] })),
];

function parallelism() {
  const flag = process.argv.indexOf('-j');
  const wanted = Number(flag >= 0 ? process.argv[flag + 1] : process.env.TEST_JOBS);
  if (Number.isInteger(wanted) && wanted > 0) return wanted;
  // Mostly waiting on timers, so more jobs than cores is fine; capped so a small runner is not swamped
  return Math.min(8, Math.max(2, availableParallelism() * 2));
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function compile() {
  const started = Date.now();
  const tsc = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  const run = spawnSync(process.execPath, [tsc, '-p', join(ROOT, 'tsconfig.json')], { cwd: ROOT, encoding: 'utf8' });
  if (run.status !== 0) {
    process.stderr.write(run.stdout || '');
    process.stderr.write(run.stderr || '');
    console.error('build failed: fix the TypeScript errors above.');
    process.exit(1);
  }
  console.log(`build ok (${seconds(Date.now() - started)})`);
}

function runJob(job) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, job.args, {
      cwd: ROOT,
      env: { ...process.env, PASEO_HOME: PASEO_TEST_HOME },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('close', (code, signal) => {
      resolve({ ...job, code: code ?? 1, signal, output, ms: Date.now() - started });
    });
  });
}

async function main() {
  const started = Date.now();
  compile();

  const width = parallelism();
  const queue = [...JOBS];
  const results = [];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const result = await runJob(job);
      results.push(result);
      const status = result.code === 0 ? 'ok  ' : 'FAIL';
      process.stdout.write(`\n── ${status} ${result.name} (${seconds(result.ms)})\n${result.output.trimEnd()}\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, JOBS.length) }, worker));

  const failed = results.filter((result) => result.code !== 0);
  const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 3);
  console.log(
    `\n${results.length - failed.length}/${results.length} suites passed in ${seconds(Date.now() - started)}` +
      ` (${width} at a time; slowest: ${slowest.map((r) => `${r.name} ${seconds(r.ms)}`).join(', ')})`,
  );
  if (failed.length) {
    for (const result of failed) {
      console.error(`\n══ FAIL ${result.name}${result.signal ? ` (${result.signal})` : ` (exit ${result.code})`}`);
      console.error(result.output.trimEnd().split('\n').slice(-40).join('\n'));
    }
    process.exit(1);
  }
}

await main();
