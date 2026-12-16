#!/usr/bin/env node
/**
 * User-journey latency: one Feishu message, end to end, through the real channel.
 *
 * `bench.mjs` measures CPU on the hot paths, and it says (correctly) that the channel's own work is
 * under a millisecond a frame. What a reader waits for is something else: the fixed timers, the
 * serial round trips and the order of the awaits between a message arriving and text appearing. This
 * replays one turn through the real `InboundBridge`, `SessionRouter`, `ReplyManager` and
 * `OutboundBridge`, with every Feishu call costing a simulated round trip and a fake engine that
 * thinks for a while and then streams. Nothing on the channel's side is mocked.
 *
 * It prints, in milliseconds from the message's arrival:
 *
 *   promptSubmitted     the prompt reached the engine
 *   cotBubble           the first thing the reader sees (the native CoT bubble)
 *   answerCardSent      the answer card exists in the chat
 *   answerTextOnScreen  the first answer text is written to it
 *   engineDone          the engine finished streaming
 *   finalCard           the terminal card is written and streaming mode closed
 *
 * Run against another build to compare, e.g. a worktree of main:
 *
 *   node scripts/perf/latency.mjs                     # this tree's dist/
 *   node scripts/perf/latency.mjs --dist /tmp/main/dist
 *   RTT=260 THINK=1500 REPS=10 node scripts/perf/latency.mjs
 *
 * `RTT` is one Feishu round trip (120 ms measured from this office, 260 ms in `docs/performance.md`),
 * `THINK` the model's time to first token, `REPS` the answer's length in sentences.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const distArg = argv.indexOf('--dist');
const DIST = resolve(distArg >= 0 ? argv[distArg + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist'));
const RUNS = Number(argv[argv.indexOf('--runs') + 1]) > 0 && argv.includes('--runs') ? Number(argv[argv.indexOf('--runs') + 1]) : 3;
const RTT = Number(process.env.RTT ?? 120);
const THINK = Number(process.env.THINK ?? 800);
const REPS = Number(process.env.REPS ?? 3);

const load = (path) => import(pathToFileURL(join(DIST, path)).href);
const { InboundBridge } = await load('channels/feishu/bridge/inbound.js');
const { SessionRouter } = await load('channels/feishu/bridge/session/router.js');
const { ReplyManager } = await load('channels/feishu/bridge/reply/index.js');
const { OutboundBridge } = await load('channels/feishu/bridge/outbound.js');
const { openState } = await load('shared/store.js');
const { resolveConfig } = await load('shared/config.js');

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const quiet = { info() {}, warn() {}, error() {}, debug() {}, scope() { return this; }, setLevel() {} };
const trail = { record() {}, recordAlways() {}, recordFailure() {} };

async function runOnce() {
  const startedAt = Date.now();
  const marks = {};
  const mark = (key) => {
    if (marks[key] === undefined) marks[key] = Date.now() - startedAt;
  };
  const hop = () => sleep(RTT);

  const cardkit = {
    ready: true,
    async open() { await hop(); await hop(); mark('answerCardSent'); return { cardId: 'card', messageId: 'om_card' }; },
    async batchUpdate(_cardId, actions) {
      await hop();
      if (JSON.stringify(actions ?? []).includes('"answer"')) mark('answerTextOnScreen');
    },
    async setElement(_cardId, _elementId, content) { await hop(); if (content) mark('answerTextOnScreen'); },
    async updateStreamingPace() { await hop(); },
    async updateCardFull() { await hop(); },
    async finishStreaming() { await hop(); mark('finalCard'); },
    async settleTypewriter() { return 0; },
    async deleteElement() { await hop(); },
    async updateCardSettings() { await hop(); },
  };
  const openApi = {
    async createMessageCot() { await hop(); mark('cotBubble'); return { cotId: 'cot', messageId: 'om_cot' }; },
    async writeMessageCot() { await hop(); },
    async completeMessageCot() { await hop(); },
    async deleteMessage() { await hop(); return true; },
    async downloadMessageResource() { await hop(); return { bytes: new Uint8Array(8), mediaType: 'image/png' }; },
    async getMessage() { await hop(); return undefined; },
  };

  const state = await openState({ log: quiet, env: { DSH_PROFILE_DIR: mkdtempSync(join(tmpdir(), 'latency-')) } });
  await state.bind('oc_latency', 'claude:latency');
  const config = resolveConfig({});
  let outbound;
  const sentence = '好的，这个问题我来解释一下：飞书网关的首字延迟主要由三段组成。';
  const controller = {
    inspect: async () => { await sleep(RTT / 2); return { header: { cwd: tmpdir() } }; },
    observeSession: async () => { await sleep(RTT / 2); return { header: { cwd: tmpdir() } }; },
    prompt: async (request) => {
      mark('promptSubmitted');
      const done = (async () => {
        await sleep(THINK);
        const agent = { id: request.sessionId };
        outbound.onAssistantStream({ agent, frame: { type: 'start', attemptId: 'a', turn: 1, step: 1 } });
        const text = sentence.repeat(REPS);
        for (let i = 0; i < text.length; i += 6) {
          outbound.onAssistantStream({ agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: text.slice(i, i + 6) } } });
          await sleep(25);
        }
        mark('engineDone');
        await outbound.onSessionEvent({ id: request.sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      })();
      return { accepted: true, done };
    },
  };
  const router = new SessionRouter({
    ctx: { get: (name) => (name === 'sessionController' ? controller : undefined) },
    config,
    state,
    log: quiet,
  });
  const replies = new ReplyManager({ config, log: quiet, connection: { channel: { rawClient: {} } }, router, cardkit, openApi, trail });
  outbound = new OutboundBridge({ ctx: { on: () => () => {} }, log: quiet, router, replies, trail });
  const inbound = new InboundBridge({
    config,
    log: quiet,
    groups: {},
    connection: { channel: {} },
    router,
    replies,
    commands: { handleText: async () => null },
    trail,
    state,
    openApi,
  });

  await inbound.dispatch({
    chatId: 'oc_latency',
    chatType: 'p2p',
    senderId: 'ou_reader',
    messageId: 'om_question',
    content: '首字延迟是怎么组成的？',
    resources: [],
    mentionedBot: false,
    createTime: Date.now(),
    raw: { event_id: 'evt_question' },
  });
  const deadline = Date.now() + 30_000;
  while (marks.finalCard === undefined && Date.now() < deadline) await sleep(20);
  replies.dispose?.();
  return marks;
}

const order = ['promptSubmitted', 'cotBubble', 'answerCardSent', 'answerTextOnScreen', 'engineDone', 'finalCard'];
const runs = [];
for (let i = 0; i < RUNS; i += 1) runs.push(await runOnce());
console.log(`user-journey latency · ${DIST}\n  RTT ${RTT} ms · first token after ${THINK} ms · ${REPS} sentences · median of ${RUNS}\n`);
for (const key of order) {
  const values = runs.map((run) => run[key]).filter((value) => value !== undefined).sort((a, b) => a - b);
  const median = values.length ? values[Math.floor(values.length / 2)] : undefined;
  console.log(`  ${String(median ?? '—').padStart(6)} ms  ${key}`);
}
process.exit(0);
