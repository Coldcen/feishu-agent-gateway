#!/usr/bin/env node
/**
 * Performance bench for the Feishu channel's hot paths.
 *
 * Every number here is measured around the real functions — never a mock of them — and the scenarios
 * are the ones a live turn actually runs: a delta stream through the reply manager, the five-pass
 * markdown sanitizer, the store's flush, and the module import cost the app pays at startup.
 *
 * Two clocks, deliberately:
 *
 *  - **cpu** is `process.cpuUsage()` — the main thread's own work. It is the number that decides
 *    whether a turn makes the app stutter, and unlike wall time it is not inflated by the sleeps a
 *    realistic delta stream has to take.
 *  - **wall** is the honest end-to-end latency, timers included. Reported only where the timer is the
 *    thing being measured.
 *
 * Card writes are reported beside the turn timings because on this channel a write is an HTTP round
 * trip, not a local call: a change that halves the CPU but doubles the writes is a loss.
 *
 * Run: node scripts/perf/bench.mjs [--json <path>] [--only <substring>]
 */

import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const ONLY = [];
let JSON_OUT;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--only') ONLY.push(argv[++i]);
  else if (argv[i].startsWith('--only=')) ONLY.push(argv[i].slice(7));
  else if (argv[i] === '--json') JSON_OUT = argv[++i];
}

const results = [];

function selected(name) {
  return ONLY.length === 0 || ONLY.some((needle) => name.toLowerCase().includes(needle.toLowerCase()));
}

const median = (samples) => {
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
};

/**
 * Run `fn` `runs` times and report the median CPU milliseconds it costs.
 *
 * `fn` may return a value; the last one is handed back so a caller can report a side-channel metric
 * (card writes, allocations) next to the time.
 */
async function benchCpu(name, runs, fn) {
  if (!selected(name)) return undefined;
  const samples = [];
  let last;
  for (let i = 0; i < runs; i += 1) {
    const before = process.cpuUsage();
    last = await fn(i);
    const used = process.cpuUsage(before);
    samples.push((used.user + used.system) / 1000);
  }
  const value = median(samples);
  results.push({ name, unit: 'cpu ms', median: value });
  console.log(`  ${value.toFixed(3).padStart(9)} cpu ms  ${name}`);
  return last;
}

/** Same, but on the wall clock — for the paths where a timer *is* the work. */
async function benchWall(name, runs, fn) {
  if (!selected(name)) return undefined;
  const samples = [];
  let last;
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    last = await fn(i);
    samples.push(performance.now() - t0);
  }
  const value = median(samples);
  results.push({ name, unit: 'wall ms', median: value });
  console.log(`  ${value.toFixed(3).padStart(9)} wall ms ${name}`);
  return last;
}

/** A single sample outside this process, for costs a module cache would otherwise hide. */
function benchInChild(name, code) {
  if (!selected(name)) return;
  const value = Number(
    execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' }).trim(),
  );
  results.push({ name, unit: 'once ms', median: value });
  console.log(`  ${value.toFixed(1).padStart(9)} once ms ${name}`);
}

// ── fixtures ───────────────────────────────────────────────────────────────────────

/** A realistic Chinese answer: prose, a list, a table, a fenced block, bold, a divider. */
function answerFixture(paragraphs) {
  const block = [
    '## 诊断结论',
    '',
    '问题出在**卡片序列号**上：`sequence` 是一个高水位标记，任何一次失败的重试都会让它前进。',
    '',
    '1. 先读 `lib/bridge/reply/index.js` 的 `pushFrame`',
    '2. 再看 `lib/cardkit.js` 的 `batchUpdate`',
    '3. 最后核对 store 里的 live 记录',
    '',
    '| 字段 | 含义 | 取值 |',
    '| --- | --- | --- |',
    '| cardId | 卡片实体 | card_123 |',
    '| messageId | 消息实体 | om_456 |',
    '',
    '```js',
    'const seq = ++state.sequence;',
    'await cardkit.batchUpdate(cardId, actions, seq);',
    '```',
    '',
    '———',
    '',
    '综上，修复方向是把序列号从本地状态里彻底移除，改为每次写入前重新协商。',
  ].join('\n');
  return Array.from({ length: paragraphs }, (_, i) => `### 第 ${i + 1} 段\n\n${block}`).join('\n\n');
}

const SMALL_ANSWER = answerFixture(2);
const LARGE_ANSWER = answerFixture(12);

const REPO = new URL('../..', import.meta.url).pathname;

console.log('feishu channel bench\n');

// ── 1. markdown sanitizer ──────────────────────────────────────────────────────────
{
  const { sanitizeFeishuCardMarkdown } = await import('../../dist/shared/render.js');
  await benchCpu(`sanitize · 2 paragraphs (${(SMALL_ANSWER.length / 1024).toFixed(1)} KB)`, 200, () =>
    sanitizeFeishuCardMarkdown(SMALL_ANSWER, { renderAllCitations: true }),
  );
  await benchCpu(`sanitize · 12 paragraphs (${(LARGE_ANSWER.length / 1024).toFixed(1)} KB)`, 50, () =>
    sanitizeFeishuCardMarkdown(LARGE_ANSWER, { renderAllCitations: true }),
  );
}

// ── 2. a whole streamed turn through the reply manager ─────────────────────────────
{
  const { createReplies } = await import('../stream/harness.mjs');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Feed `text` in `chunk`-character deltas, letting the real coalescing timers fire.
   *
   * `ensure` opens the card asynchronously, so the loop yields to the event loop every few deltas —
   * the interleaving a live turn has. A short real sleep between bursts keeps the coalescer honest
   * without turning the bench into a latency test.
   *
   * Returns the last turn's CardKit call log: **on this channel a write is an HTTP round trip**, so the
   * breakdown below is a latency measurement, not a bookkeeping one.
   */
  async function runTurn({ text, chunk }) {
    const { replies, cardkit } = createReplies();
    const key = 'feishu:oc_perf';
    replies.ensure({ conversationKey: key, sessionId: 's_perf' });
    await sleep(15);
    for (let i = 0; i < text.length; i += chunk) {
      replies.appendText(key, text.slice(i, i + chunk));
      if (i % (chunk * 16) === 0) await sleep(4);
    }
    await replies.finalize(key, { reason: 'done' });
    replies.dispose();
    return cardkit;
  }

  /** `batch · 13, element · 10, settings · 1` — the shape of one turn's traffic to Feishu. */
  function callBreakdown(cardkit) {
    const kinds = {};
    for (const entry of cardkit.callLog) kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
    const parts = Object.entries(kinds).map(([kind, count]) => `${kind} · ${count}`);
    if (cardkit.settles.length > 0) parts.push(`settle · ${cardkit.settles.length}`);
    return `${parts.join(', ')} (${cardkit.callLog.length + cardkit.settles.length} round trips)`;
  }

  let last = await benchCpu('turn · 12 paragraphs, 16-char deltas', 7, () =>
    runTurn({ text: LARGE_ANSWER, chunk: 16 }),
  );
  if (last) console.log(`              ↳ ${callBreakdown(last)}`);
  last = await benchCpu('turn · 2 paragraphs, 8-char deltas', 7, () =>
    runTurn({ text: SMALL_ANSWER, chunk: 8 }),
  );
  if (last) console.log(`              ↳ ${callBreakdown(last)}`);

  /**
   * The steady-state frame: a busy panel, a long answer, and the answer frozen.
   *
   * This is what a turn spends its time on *between* deltas — the heartbeat and the panel-only frames
   * — and it is the case a per-frame cache has to be judged on: nothing on the card has changed, so
   * ideally almost nothing is rebuilt. The panel is the load-bearing part: 40 tool calls make it the
   * biggest element on the card, and `syncSlot` decides "unchanged" by re-serialising it.
   */
  const FRAMES = 20;
  async function busyFrames() {
    const { replies } = createReplies();
    const key = 'feishu:oc_frame';
    const state = replies.ensure({ conversationKey: key, sessionId: 's_frame' });
    await sleep(15);
    for (let i = 0; i < 40; i += 1) {
      replies.toolStarted(key, { name: 'read', args: { file_path: `lib/module-${i}.js` }, callId: `c${i}` });
      replies.toolFinished(key, { name: 'read', callId: `c${i}`, summary: `读完 ${i}` });
    }
    replies.appendText(key, LARGE_ANSWER);
    await replies.push(state);
    return async () => {
      for (let i = 0; i < FRAMES; i += 1) await replies.push(state);
      return FRAMES;
    };
  }

  await benchCpu(`frame · 40-tool panel, ${FRAMES} unchanged frames`, 9, await busyFrames());
  const frameMedian = results.find((entry) => entry.name.startsWith('frame ·'))?.median;
  if (frameMedian !== undefined) {
    console.log(`              ↳ ${(frameMedian / FRAMES).toFixed(4)} cpu ms per unchanged frame`);
  }
}

// ── 3. store ───────────────────────────────────────────────────────────────────────
{
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openState } = await import('../../dist/shared/store.js');
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const dir = mkdtempSync(join(tmpdir(), 'feishu-perf-'));
  const state = await openState({ log: quiet, env: { DSH_PROFILE_DIR: dir } });
  await benchWall('store · one group write, flush awaited', 100, () =>
    state.markGroup('oc_demo', { groupName: 'perf', workspaceId: 'ws_perf' }),
  );
  state.dispose?.();
}

// ── 4. the live-card record: the one file rewritten on a clock ─────────────────────
{
  const { mkdtempSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openLiveCards } = await import('../../dist/channels/feishu/bridge/reply/live.js');
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const dir = mkdtempSync(join(tmpdir(), 'feishu-perf-live-'));

  /**
   * One record exactly as `ReplyManager#liveEntry` builds it: the answer at the buffer's own cap
   * (`ANSWER_MAX_CHARS`), 40 tool rows, 20 todos. `dispose` forces the flush, so what is measured is
   * the write a streaming turn performs once a second.
   */
  const answerAtCap = LARGE_ANSWER.repeat(6).slice(0, 24_000);
  const entry = {
    conversationKey: 'feishu:oc_perf',
    sessionId: 's_perf',
    cardId: 'card_1',
    messageId: 'om_1',
    sequence: 42,
    answer: answerAtCap,
    tools: Array.from({ length: 40 }, (_, i) => ({ name: 'read', status: 'done', detail: `lib/module-${i}.js` })),
    todos: Array.from({ length: 20 }, (_, i) => ({ content: `第 ${i + 1} 步：修改模块`, status: 'pending' })),
    interactions: [],
    at: Date.now(),
  };
  let written = 0;
  await benchWall('live record · one flush at the answer cap', 20, async () => {
    const live = await openLiveCards({ dir, log: quiet });
    live.record(entry);
    await live.dispose();
    written = statSync(join(dir, 'live-cards.json')).size;
  });
  console.log(`              ↳ ${(written / 1024).toFixed(1)} KB written per second while a turn streams`);}

// ── 4. startup import cost ─────────────────────────────────────────────────────────
{
  // In a child, because either module is already in *this* process's cache — an in-process import
  // would time a hash lookup and report ~0.06 ms for 130 ms of real startup work.
  benchInChild(
    'import · index.js (what the app pays at startup)',
    `const t=process.hrtime.bigint();await import(${JSON.stringify(REPO + 'index.js')});console.log(Number(process.hrtime.bigint()-t)/1e6)`,
  );
  benchInChild(
    'import · dist/channels/feishu/client/connection.js (the vendored Feishu SDK)',
    `const t=process.hrtime.bigint();await import(${JSON.stringify(REPO + 'dist/channels/feishu/client/connection.js')});console.log(Number(process.hrtime.bigint()-t)/1e6)`,
  );
}

if (JSON_OUT) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(JSON_OUT, JSON.stringify({ results }, null, 2));
}
console.log(`\n${results.length} benchmarks`);
