/**
 * content
 *
 * Part of the streaming-card suite; the runner is `scripts/stream.mjs` and the harness is
 * `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/stream.mjs --only "<a test name>"
 *
 * @module scripts/stream/content
 */

import * as harness from './harness.mjs';

const {
  assert,
  KEY,
  cardTextish,
  createReplies,
  elementOf,
  extractText,
  homedir,
  join,
  mkdtempSync,
  panel,
  quietLog,
  recovery,
  settle,
  statusOf,
  stream,
  test,
  tmpdir,
  unescape,
  writeFileSync,
} = harness;

// ── robustness ─────────────────────────────────────────────────────────────────────

await test('a card entity that is not visible yet is retried, not dropped', async () => {
  const { CardKitClient, isCardIdNotVisible } = await import('../../dist/channels/feishu/client/cardkit.js');
  const notVisible = () => {
    const error = new Error('Request failed with status code 400');
    error.response = { status: 400, data: { code: 230099, msg: 'cardid is invalid' } };
    return error;
  };
  assert.equal(isCardIdNotVisible(notVisible()), true, 'the transient condition is recognised');
  const genuine = new Error('bad request');
  assert.equal(isCardIdNotVisible(genuine), false);
  const otherCode = new Error('nope');
  otherCode.response = { status: 400, data: { code: 12345, msg: 'cardid is invalid' } };
  assert.equal(isCardIdNotVisible(otherCode), false, 'a different failure is not retried as this one');

  let attempts = 0;
  const reported = [];
  const client = new CardKitClient({
    log: quietLog,
    onRetry: (reason) => reported.push(reason),
    getChannel: () => ({
      rawClient: {
        im: {
          v1: {
            message: {
              async reply() {
                attempts += 1;
                if (attempts < 3) throw notVisible();
                return { data: { message_id: 'om_ok' } };
              },
            },
          },
        },
      },
    }),
  });
  const messageId = await client.sendByReference('oc_x', 'card_1', { replyTo: 'om_in' });
  assert.equal(messageId, 'om_ok', 'the send eventually succeeded');
  assert.equal(attempts, 3, 'after two retries');
  // The retry is reported as its own reason, not lumped in with the other transient one, so `/doctor`
  // can tell "the tenant is slow to create groups" apart from "the card entity was not visible yet".
  assert.deepEqual(reported, ['cardNotVisible', 'cardNotVisible']);
});

await test('a genuinely bad send is not retried', async () => {
  const { CardKitClient } = await import('../../dist/channels/feishu/client/cardkit.js');
  let attempts = 0;
  const client = new CardKitClient({
    log: quietLog,
    getChannel: () => ({
      rawClient: {
        im: {
          v1: {
            message: {
              async create() {
                attempts += 1;
                throw new Error('forbidden');
              },
            },
          },
        },
      },
    }),
  });
  await assert.rejects(() => client.sendByReference('oc_x', 'card_1', {}));
  assert.equal(attempts, 1, 'one attempt, no delay');
});

await test('a card sent into a group that is still being created is retried, not dropped', async () => {
  // The other reason this exact send is refused, and the common one right after a session group is made:
  // the group exists, the greeting card is posted immediately, and Feishu answers `232068` until the chat
  // is ready. The two conditions share the retry loop and the schedule.
  const { CardKitClient, isCardIdNotVisible } = await import('../../dist/channels/feishu/client/cardkit.js');
  const { isGroupBeingCreated } = await import('../../dist/channels/feishu/client/open-api/errors.js');
  const stillCreating = () => {
    const error = new Error('Request failed with status code 400');
    error.response = { status: 400, data: { code: 232068, msg: 'the group is being created' } };
    return error;
  };
  assert.equal(isGroupBeingCreated(stillCreating()), true, 'the SDK-shaped answer is recognised');
  assert.equal(isGroupBeingCreated({ isBeingCreated: true }), true, 'and so is this client’s own');
  assert.equal(isGroupBeingCreated(new Error('bad request')), false, 'a plain failure is not this one');
  assert.equal(isCardIdNotVisible(stillCreating()), false, 'and the two are told apart');

  let attempts = 0;
  const reported = [];
  const client = new CardKitClient({
    log: quietLog,
    onRetry: (reason) => reported.push(reason),
    getChannel: () => ({
      rawClient: {
        im: {
          v1: {
            message: {
              async create() {
                attempts += 1;
                if (attempts < 3) throw stillCreating();
                return { data: { message_id: 'om_ok' } };
              },
            },
          },
        },
      },
    }),
  });
  const messageId = await client.sendByReference('oc_new', 'card_1', {});
  assert.equal(messageId, 'om_ok', 'the greeting eventually went out');
  assert.equal(attempts, 3, 'after two retries');
  // The two paths report through one callback, because the wiring counts them together for `/doctor`.
  assert.deepEqual(reported, ['groupReady', 'groupReady'], 'and each retry is reported with its reason');
});


await test('the diagnostic trail is bounded and off unless asked for', async () => {
  const { openTrail } = await import('../../dist/shared/diagnostics.js');
  const { mkdtempSync, readFileSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'dsh-trail-'));
  let enabled = false;
  const trail = await openTrail({ dir, isEnabled: () => enabled, log: quietLog });
  assert.equal(trail.active, false, 'off unless the configuration asks for it');
  trail.record('ignored');

  // It has to open later, without a restart: the switch is flipped either by a settings write or by
  // `/debug` in the chat, and both happen while the plugin is already running.
  const path = join(dir, 'diagnostics.jsonl');
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(existsSync(path), false, 'and nothing is written while it is off');
  assert.equal(trail.force(true), true, '/debug can turn it on');
  assert.equal(trail.active, true);
  for (let index = 0; index < 400; index += 1) trail.record('push', { index });
  await trail.dispose();
  assert.ok(existsSync(path), 'the trail was written once opened');
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  assert.ok(lines.length <= 300, `kept ${lines.length} entries, which must stay bounded`);
  assert.equal(JSON.parse(lines.at(-1)).index, 399, 'and the newest entry survives');
  assert.ok(JSON.parse(lines.at(-1)).t, 'each entry is timestamped');
  rmSync(dir, { recursive: true, force: true });
});

await test('a change summary that lands a moment late is still picked up', async () => {
  // The Host appends `workspace/changes` and keeps the summary under the same sequence; a listener that
  // reads it in the same tick finds nothing. That is what the trail recorded on every turn — `no record
  // for seq …`, four times on one afternoon — while the Web UI showed the same turn's changed files, and
  // it is why the fold had no 改动 for work that had changed files.
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const changes = [];
  let calls = 0;
  const service = {
    summary() {
      calls += 1;
      return calls === 1
        ? undefined
        : { files: [{ path: 'lib/a.js', added: 18, deleted: 9 }], total: 1, added: 18, deleted: 9 };
    },
  };
  const bridge = new OutboundBridge({
    ctx: {
      on() {
        return () => {};
      },
      get: (name) => (name === 'workspaceChanges' ? service : undefined),
    },
    log: quietLog,
    router: { conversationFor: () => KEY },
    replies: { ensure() {}, setChanges: (key, summary) => changes.push(summary) },
    trail: { record() {}, recordAlways() {} },
  });

  await bridge.onSessionEvent({ id: 's1' }, { type: 'workspace/changes', seq: 42 });
  assert.equal(calls, 2, 'the read is retried once, not abandoned');
  assert.equal(changes[0]?.total, 1, 'and the summary reaches the card');

  // An announcement the Host never recorded still says so, after the retry.
  calls = 0;
  service.summary = () => {
    calls += 1;
    return undefined;
  };
  const skipped = [];
  bridge.trail = { record() {}, recordAlways: (event, detail) => skipped.push({ event, detail }) };
  await bridge.onSessionEvent({ id: 's1' }, { type: 'workspace/changes', seq: 43 });
  assert.equal(calls, 2, 'the retry happens either way');
  assert.equal(skipped[0]?.event, 'changes.skipped', 'and the miss is recorded with its reason');
  assert.ok(String(skipped[0]?.detail?.why).includes('43'), JSON.stringify(skipped[0]));
});

await test('the change summary is handled before turn/end, because the feed is ordered', async () => {
  // **The ordering behind the report 「改动文件大多数时候没有加减行数」.** A real session log puts
  // `workspace/changes` at seq 967 and `turn/end` at seq 968, dispatched back to back — and `ctx.on`
  // drops the listener's promise, so the two were handled *concurrently*. `turn/end` finished the card
  // first; `setChanges` then found `terminalBuilt` already true and dropped the summary by design, and
  // the panel kept the count-less list `observedChanges` had latched. It worked only when the two
  // events happened to arrive in separate macrotasks, which is why it looked intermittent.
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const listeners = new Map();
  const order = [];
  let calls = 0;
  const service = {
    summary() {
      calls += 1;
      // Not readable in the tick the event is dispatched — the race the retry already existed for.
      return calls === 1
        ? undefined
        : { files: [{ path: 'lib/a.js', added: 18, deleted: 9 }], total: 1, added: 18, deleted: 9 };
    },
  };
  const bridge = new OutboundBridge({
    ctx: {
      on(event, listener) {
        listeners.set(event, listener);
        return () => {};
      },
      get: (name) => (name === 'workspaceChanges' ? service : undefined),
    },
    log: quietLog,
    router: { conversationFor: () => KEY, forgetForeign() {} },
    replies: {
      ensure() {},
      setChanges: (key, summary) => order.push(`changes:${summary?.total ?? 'none'}`),
      finalize: () => order.push('finalize'),
    },
    trail: { record() {}, recordAlways() {} },
  });
  bridge.register();
  const feed = listeners.get('session/event');
  assert.ok(feed, 'the durable feed is subscribed');

  // No await between them: one dispatch, two events, exactly as the Host delivers them.
  feed({ id: 's1' }, { type: 'workspace/changes', seq: 967 });
  feed({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });

  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(order, ['changes:1', 'finalize'], 'the summary lands on the card before it is finished');
});

await test('one session’s slow summary does not hold up another session', async () => {
  // Sessions are separate logs. Chaining them together would make one session's change-summary read
  // (up to the retry budget) delay every other conversation's turn — a fix that costs more than the bug.
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const listeners = new Map();
  const order = [];
  let calls = 0;
  const service = {
    summary() {
      calls += 1;
      return calls === 1 ? undefined : { files: [], total: 0, added: 0, deleted: 0 };
    },
  };
  const bridge = new OutboundBridge({
    ctx: {
      on(event, listener) {
        listeners.set(event, listener);
        return () => {};
      },
      get: (name) => (name === 'workspaceChanges' ? service : undefined),
    },
    log: quietLog,
    router: { conversationFor: (id) => `chat-${id}`, forgetForeign() {} },
    replies: {
      ensure() {},
      setChanges: (key) => order.push(`changes:${key}`),
      finalize: (key) => order.push(`finalize:${key}`),
    },
    trail: { record() {}, recordAlways() {} },
  });
  bridge.register();
  const feed = listeners.get('session/event');

  feed({ id: 'slow' }, { type: 'workspace/changes', seq: 1 });
  feed({ id: 'other' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(order, ['finalize:chat-other'], 'the other session was not queued behind the read');
});

await test('the token feed is counted, so a silent turn is distinguishable', async () => {
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const records = [];
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: { conversationFor: () => KEY },
    replies: { ensure() {}, appendText() {}, setText() {}, finalize() {}, currentText: () => '' },
    trail: { record: (event, detail) => records.push({ event, detail }) },
  });
  bridge.onAssistantStream({
    agent: { id: 's1' },
    frame: { type: 'start', attemptId: 'a1' },
  });
  bridge.onAssistantStream({
    agent: { id: 's1' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: '你' } },
  });
  bridge.onAssistantStream({
    agent: { id: 's1' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: '好' } },
  });
  bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });

  assert.ok(records.some((entry) => entry.event === 'stream.start'), 'the attempt start was noted');
  assert.equal(
    records.filter((entry) => entry.event === 'stream.first-delta').length,
    1,
    'the first delta is noted once, not once per delta',
  );
  const ended = records.find((entry) => entry.event === 'turn.end');
  assert.equal(ended.detail.deltas, 2, 'and the turn records how many deltas arrived');
});


await test('a new model step starts a new paragraph, and a retry of one does not', async () => {
  // The answer body is a plain concatenation of every assistant message in the turn — one per model
  // step — and no message ends with a newline. Without a separator here the card renders one step's
  // last line welded to the next step's first (「…定位差异：诊断清楚了。看这段：…」), which reads as a
  // single wall of text. A retried attempt re-runs the SAME step, so it must not open with a gap.
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const appended = [];
  let text = '';
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: { conversationFor: () => KEY },
    replies: {
      ensure() {},
      setText() {},
      finalize() {},
      appendText(_key, delta) {
        appended.push(delta);
        text += delta;
      },
      currentText: () => text,
    },
    trail: { record() {} },
  });
  const start = (attemptId, turn, step) => ({
    agent: { id: 's1' },
    frame: { type: 'start', attemptId, turn, step },
  });
  const delta = (chunk) => ({
    agent: { id: 's1' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: chunk } },
  });

  bridge.onAssistantStream(start('a1', 1, 1));
  bridge.onAssistantStream(delta('第一段。'));
  bridge.onAssistantStream(start('a2', 1, 1)); // the same step, retried
  bridge.onAssistantStream(delta('第二段。'));
  bridge.onAssistantStream(start('a3', 1, 2)); // the next step
  bridge.onAssistantStream(delta('第三段。'));
  bridge.onAssistantStream(start('a4', 2, 1)); // the next turn on this card

  assert.deepEqual(
    appended,
    ['第一段。', '第二段。', '\n\n', '第三段。', '\n\n'],
    'one break per new step, none for a retry',
  );
});

await test('a rolled-over card starts from zero without repeating the previous turn answer', async () => {
  const written = [];
  const trail = {
    record: (event, detail) => written.push({ via: 'record', event, ...detail }),
    recordAlways: (event, detail) => written.push({ via: 'recordAlways', event, ...detail }),
    recordFailure: (event, detail) => written.push({ via: 'recordFailure', event, ...detail }),
  };
  const { replies } = createReplies({}, { trail });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '上一轮的答案。');
  await settle();

  const rolled = replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '新问题' });
  assert.equal(rolled.answer, '', 'the new card starts from zero without repeating the previous turn');
  assert.equal(rolled.answerBreakPending, false, 'no break needed on an empty card');

  const entry = written.find((item) => item.event === 'card.rollover');
  assert.ok(entry, 'the rollover is on the trail');
  assert.equal(entry.via, 'recordAlways', 'kept whether or not the diagnostic switch was on when it happened');
  assert.equal(entry.carriedChars, 0, 'zero characters carried over');

  replies.appendText(KEY, '这一轮的答案。');
  assert.equal(rolled.answer, '这一轮的答案。');
  assert.equal(rolled.answerBreakPending, false);
});

await test('a partial element never carries its tag or id', () => {  // Feishu rejects a partial update that tries to change them, and a rejected call fails the WHOLE
  // batch — silently taking the answer frame down with it.
  const panel = { tag: 'collapsible_panel', element_id: 'process', expanded: true, header: {}, elements: [] };
  const partial = stream.partialElementOf(panel);
  assert.equal(partial.tag, undefined, 'no tag');
  assert.equal(partial.element_id, undefined, 'no id');
  assert.equal(partial.expanded, true, 'but the mutable fields survive');
  assert.deepEqual(partial.elements, []);
  assert.deepEqual(Object.keys(stream.partialElementOf(undefined)), [], 'and undefined is handled');
});

await test('only a message taken into a running turn is announced as an interjection', async () => {
  // A splice is how *every* user message reaches the agent's inbox, not evidence that one arrived
  // mid-turn: the first message of a session is spliced `next-turn` before any turn exists, and a
  // message that simply starts the next turn is spliced the same way right before `turn/start`.
  // Announcing those put 「⚡ 你补充了「…」，排队在下一轮」 under a message that was never queued.
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const noted = [];
  const dropped = [];
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: { conversationFor: () => KEY },
    replies: {
      ensure() {},
      appendText() {},
      setText() {},
      finalize() {},
      currentText: () => '',
      noteSteering: (_key, entry) => noted.push(entry),
      dropQueuedTurn: (_key, id) => dropped.push(id),
    },
    trail: { record() {} },
  });
  const splice = (target, text, extra = {}) => ({
    type: 'agent/inbox/spliced',
    data: { target, inserted: text ? [{ content: [{ type: 'text', text }] }] : [], ...extra },
  });

  bridge.onSessionEvent({ id: 's1' }, splice('next-turn', '我要开始一个新任务'));
  assert.equal(noted.length, 0, 'a message that starts the next turn is not an interjection');

  bridge.onSessionEvent({ id: 's1' }, splice('next-turn', '我要开始一个新任务', { removedCount: 1, inserted: [] }));
  assert.equal(noted.length, 0, 'nor is the removal the harness follows it with');

  await bridge.onSessionEvent({ id: 's1' }, splice(undefined, '', {
    consumedInFlight: true,
    inserted: [{ id: 'late-steer', content: [{ type: 'text', text: '刚才发的补充' }] }],
  }));
  assert.deepEqual(dropped, ['late-steer'], 'a late acknowledgement clears the queued card input');
  assert.equal(noted.length, 0, 'it does not annotate another turn');

  bridge.onSessionEvent({ id: 's1' }, splice('next-step', '顺便跑下 lint'));
  assert.deepEqual(
    noted,
    [{ text: '顺便跑下 lint', queued: false }],
    'the one the running turn actually took in is announced as such',
  );
});

await test('a goal/change puts the strip up at the speed of the log, and a tombstone takes it down', async () => {
  // The durable event carries the **complete post-mutation snapshot**, so the row appears without
  // waiting for an HTTP read. `activation` is the one field it cannot carry — it is process-local — and
  // that is what `refreshGoal` is for.
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const set = [];
  let reads = 0;
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: {
      conversationFor: () => KEY,
      goalView: async () => { reads += 1; return { id: 'g1', revision: 2, phase: 'active', activation: 'armed', objective: '做到一致' }; },
    },
    replies: {
      ensure() {}, appendText() {}, setText() {}, finalize() {}, currentText: () => '',
      setGoal: (_key, view) => set.push(view),
    },
    trail: { record() {} },
  });

  bridge.onSessionEvent({ id: 's1' }, {
    type: 'goal/change',
    data: {
      kind: 'goal/change',
      version: 1,
      operation: 'create',
      goal: { id: 'g1', revision: 1, objective: '把飞书渠道的卡片做到和 Web 一致', phase: 'active', maxGoalRounds: 16 },
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  });
  assert.equal(set[0]?.id, 'g1', 'the snapshot reaches the card immediately');
  assert.equal(set[0]?.objective, '把飞书渠道的卡片做到和 Web 一致');
  assert.equal(set[0]?.maxGoalRounds, 16, 'the cap comes with it, for 第 N/M 轮');
  assert.equal(set[0]?.activation, undefined, 'and activation does not, because the log cannot carry it');

  // …and the read that fills it in runs off the same event.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(reads, 1, 'the Host was asked for the one field the log could not give');
  assert.equal(set.at(-1)?.activation, 'armed');

  // A `clear` writes a revisioned tombstone instead of a snapshot: the one case where the row is gone
  // for real, as opposed to a read that failed.
  bridge.onSessionEvent({ id: 's1' }, {
    type: 'goal/change',
    data: { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'g1', revision: 2 }, clearedAt: 9 },
  });
  assert.equal(set.at(-1), undefined, 'the strip comes off when the Host says the goal is gone');
});


await test('a message queued behind a live turn is announced as queued, and read into the block', async () => {
  // The copy for this was already on the panel — 「排队在下一轮」 — with nothing calling it, which is
  // exactly the 「排队了但什么都看不到」 this block exists to fix. It fires only while a turn is in
  // flight; the session's own first message arrives through the same target with no card open.
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const noted = [];
  const handed = [];
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: {
      conversationFor: () => KEY,
      queuedMessages: async () => [{ id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] }],
    },
    replies: {
      ensure() {}, appendText() {}, setText() {}, finalize() {}, currentText: () => '',
      isLive: () => true,
      noteSteering: (_key, entry) => noted.push(entry),
      setQueue: (_key, rows) => handed.push(rows),
    },
    trail: { record() {} },
  });

  await bridge.onSessionEvent(
    { id: 's1' },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ content: [{ type: 'text', text: '顺便跑下 lint' }] }] } },
  );
  assert.deepEqual(noted, [], 'queued messages live in the dedicated queue block, not duplicated into the thinking process');
  assert.equal(handed.length, 1, 'and the card is handed the queue');
  assert.equal(handed[0][0].id, 'm1', 'the Host’s own rows, not the notice reworded');

  // A read that fails is passed through as `undefined` rather than as an empty list: see `setQueue`.
  bridge.router.queuedMessages = async () => undefined;
  await bridge.onSessionEvent({ id: 's1' }, { type: 'turn/start' });
  assert.equal(handed.at(-1), undefined, 'a failed read is not an empty queue');
});

await test('DSH ReactLoopInbox waking message (spliced -> turn/start -> removedCount:1) never falsely renders as queued', async () => {
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const { DshEngine } = await import('../../dist/engines/dsh/index.js');
  const { replies, cardkit } = createReplies();

  // 1. Verify DSH Desktop mux uses `removedCount` (not `deleteCount`) and ignores stale idle desktopInboxNextTurn
  const dsh = new DshEngine({
    hostCtx: {},
    log: quietLog,
    getConfig: () => ({}),
    emitStream() {},
    emitSessionEvent() {},
    env: { ...process.env, DSH_DISABLE_DESKTOP_BRIDGE: '1' },
  });
  dsh.sessions.set('s-dsh', {
    sessionId: 's-dsh',
    desktopBacked: true,
    cwd: '/repo',
    desktopInboxNextTurn: [],
    events: [],
  });
  dsh.desktopMuxConnected = true;
  dsh.handleDesktopMuxItem('follow:s-dsh', {
    type: 'event',
    event: {
      type: 'agent/inbox/spliced',
      seq: 1,
      data: {
        target: 'next-turn',
        start: 0,
        inserted: [{ id: 'msg-wake-1', source: { kind: 'user', rpcId: 'feishu:ev_1' }, content: [{ type: 'text', text: '你好 DSH' }] }],
      },
    },
  });
  assert.deepEqual(
    dsh.queuedMessages('s-dsh'),
    [],
    'before turn/start (idle session), desktopInboxNextTurn is NOT reported as queued',
  );
  dsh.handleDesktopMuxItem('follow:s-dsh', {
    type: 'event',
    event: { type: 'turn/start', seq: 2, data: { turn: 1 } },
  });
  assert.equal(dsh.sessions.get('s-dsh').desktopInboxNextTurn.length, 1);
  // ReactLoopInbox.claim('next-turn') emits `removedCount: 1` (NOT `deleteCount`)!
  dsh.handleDesktopMuxItem('follow:s-dsh', {
    type: 'event',
    event: {
      type: 'agent/inbox/spliced',
      seq: 3,
      data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
    },
  });
  assert.deepEqual(
    dsh.sessions.get('s-dsh').desktopInboxNextTurn,
    [],
    'removedCount: 1 cleanly splices out the claimed message instead of accumulating forever',
  );
  assert.deepEqual(dsh.queuedMessages('s-dsh'), []);
  dsh.dispose();

  // 2. Verify OutboundBridge suppresses waking message queue flash across pre-opened card -> spliced -> turn/start -> claim
  let hostInbox = [{ id: 'msg-wake-1', source: { kind: 'user', rpcId: 'feishu:ev_1' }, content: [{ type: 'text', text: '你好 DSH' }] }];
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: {
      conversationFor: () => KEY,
      queuedMessages: async () => [...hostInbox],
    },
    replies,
    trail: { record() {}, recordAlways() {}, recordFailure() {} },
  });

  // Inbound pre-opens placeholder card (`turnStarted === false`, `wakingRequestId = 'feishu:ev_1'`)
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_wake_1', text: '你好 DSH' });
  replies.rollover({ conversationKey: KEY, sessionId: 's-dsh', prompt: '你好 DSH', requestId: 'feishu:ev_1' });
  await settle();

  // Step A: DSH appends `agent/inbox/spliced` (`target: 'next-turn'`) BEFORE `turn/start`
  await bridge.onSessionEvent(
    { id: 's-dsh' },
    {
      type: 'agent/inbox/spliced',
      seq: 1,
      data: { target: 'next-turn', start: 0, inserted: hostInbox },
    },
  );
  await settle();
  assert.equal(replies.active.get(KEY)?.queue?.length ?? 0, 0, 'pre-turn/start inbox splice does NOT mark the waking message as queued');
  assert.equal(elementOf(cardkit.cardFor(), 'queue_panel'), undefined, 'no queue_panel rendered for waking message');

  // Step B: DSH appends `turn/start` BEFORE `preStep` claims `hostInbox[0]`
  await bridge.onSessionEvent({ id: 's-dsh' }, { type: 'turn/start', seq: 2 });
  await settle();
  assert.equal(replies.active.get(KEY)?.queue?.length ?? 0, 0, 'turn/start filters out its own waking message by requestId/prompt');
  assert.equal(elementOf(cardkit.cardFor(), 'queue_panel'), undefined);

  // Step C: Genuine second message arrives while Turn 1 IS running -> MUST show up in queue_panel!
  const genuineQueued = { id: 'msg-q-2', source: { kind: 'user', rpcId: 'feishu:ev_2' }, content: [{ type: 'text', text: '第二条真排队消息' }] };
  hostInbox = [genuineQueued];
  await bridge.onSessionEvent(
    { id: 's-dsh' },
    {
      type: 'agent/inbox/spliced',
      seq: 4,
      data: { target: 'next-turn', start: 0, inserted: [genuineQueued] },
    },
  );
  await settle();
  assert.equal(replies.active.get(KEY)?.queue?.length, 1, 'genuinely queued follow-up mid-turn IS shown in queue');
  assert.ok(elementOf(cardkit.cardFor(), 'queue_panel'), 'queue_panel appears when a real follow-up is waiting');

  replies.finalize(KEY, { reason: 'completed', turnEnd: true });
  await settle();
});


await test('every partial update the reply sends is tag-free', async () => {

  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendReasoning(KEY, '想一下');
  replies.appendText(KEY, '答案');
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'a.ts' } });
  replies.toolFinished(KEY, { name: 'read' });
  await settle();
  const partials = cardkit.batchCalls
    .flatMap((call) => call.actions)
    .filter((action) => action.action === 'partial_update_element')
    .map((action) => action.params.partial_element);
  assert.ok(partials.length > 0, 'partial updates were sent');
  for (const partial of partials) {
    assert.equal(partial.tag, undefined, `a partial carried tag=${partial.tag}`);
    assert.equal(partial.element_id, undefined, 'and an id');
  }
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('a failure is recorded even when the trail is switched off', async () => {
  const { openTrail } = await import('../../dist/shared/diagnostics.js');
  const { mkdtempSync, readFileSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-fail-'));
  const trail = await openTrail({ dir, isEnabled: () => false, log: quietLog });
  trail.record('push', { ignored: true });
  trail.recordFailure('push.failed', { error: 'card update failed' });
  await trail.dispose();
  const path = join(dir, 'diagnostics.jsonl');
  assert.ok(existsSync(path), 'a failure always writes');
  const lines = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'and only the failure is kept');
  assert.equal(JSON.parse(lines[0]).event, 'push.failed');
  rmSync(dir, { recursive: true, force: true });
});

await test('a finished reply carries no controls beyond the stop button', async () => {
  // The like / dislike / copy / retry row is gone. This is a working channel: the only control a
  // normal reply needs is the one that stops a runaway answer.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const card = cardkit.cardFor();
  const serialized = JSON.stringify(card);
  for (const gone of ['thumbsup', 'thumbdown', 'fb_up', 'fb_down', 'fb_submit', 'lark://client/core/copy']) {
    assert.ok(!serialized.includes(gone), `${gone} must not appear on a finished reply`);
  }
  assert.ok(!serialized.includes('stop_button'), 'and the stop control is gone too');
  assert.ok(cardTextish(card).includes('答案'), 'only the answer and the panel remain');
});

await test('only a turn that produced nothing usable offers a retry', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '部分内容');
  replies.finalize(KEY, { reason: 'error', errorText: '模型返回了 429' });
  await settle();
  const card = cardkit.cardFor();
  const serialized = JSON.stringify(card);
  assert.ok(
    serialized.includes(`"action":"${recovery.ACTION_RETRY}#`),
    'a failed turn can be retried without retyping',
  );
  assert.ok(serialized.includes(`"q":"`), 'and the retry carries the question it should resubmit');
  assert.ok(extractText(card).includes('429'), 'and the reason is on the card');
});

await test('a long turn streams consecutive tool calls into native CoT without writing chain panels onto the card', async () => {
  const { replies, cardkit, openApi } = harness.createCotReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'read', callId: 'r1', args: { file_path: 'a.ts' } });
  replies.toolFinished(KEY, { name: 'read', callId: 'r1', summary: '读取 10 行', rawResult: 'export const a = 1;' });
  replies.toolStarted(KEY, { name: 'read', callId: 'r2', args: { file_path: 'b.ts' } });
  replies.toolFinished(KEY, { name: 'read', callId: 'r2', summary: '读取 20 行', rawResult: 'export const b = 2;' });
  await settle();

  assert.equal(cardkit.created.length, 0, 'answer card stays deferred while tools stream in CoT');
  const events = openApi.eventsFor();
  const starts = events.filter((e) => e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK');
  // Two consecutive reads fold into one ×2 row rooted at the first call: the latest title names
  // b.ts, the drawer keeps both files. Neither call owns a second timeline block.
  assert.ok(starts.some((e) => e.content.title.includes('b.ts') && e.content.title.includes('×2') && e.content.icon === 'read'));
  const drawer = events.filter((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'repeat-r1').at(-1);
  assert.ok(drawer && drawer.content.content.text.includes('a.ts') && drawer.content.content.text.includes('b.ts'), 'the run drawer lists both reads');

  replies.appendText(KEY, '分析完成');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const card = cardkit.cardFor();
  assert.equal(elementOf(card, 'chain_box'), undefined);
  assert.equal(elementOf(card, stream.ANSWER_ELEMENT_ID)?.content, '分析完成');
});

await test('a model that cannot be applied is explained on the card', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.noteModelApply(KEY, 'Invalid model value: gemini-4-argon');
  await settle();
  const text = extractText(cardkit.cardFor());
  assert.ok(text.includes('模型未切换'), 'the card says the model was not applied');
  assert.ok(text.includes('gemini-4-argon'), 'and the reason is on the card');
  assert.ok(statusOf(cardkit.cardFor()).includes('模型未切换'), 'the status line says so before any tool runs');
});

await test('long answers stream live on the pure answer card while CoT finishes with tool counts', async () => {
  const { replies, cardkit, openApi } = harness.createCotReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'read', callId: 'r1', args: { file_path: 'a.ts' } });
  replies.toolFinished(KEY, { name: 'read', callId: 'r1', summary: '1KB', rawResult: 'const a = 1;' });
  await settle();
  assert.equal(cardkit.created.length, 0, 'card has not opened yet during pure tool phase');

  const longAnswer = '这是一段很长的正式正文回复，用于验证长文本在超过阈值后会立即打开纯净的正文卡片并流式打字展示。'.repeat(7);
  replies.appendText(KEY, longAnswer, { streaming: true });
  await settle();
  assert.equal(cardkit.created.length, 1, 'long streaming answer promotes the pure answer card live');
  assert.equal(elementOf(cardkit.cardFor(), 'chain_box'), undefined, 'no chain_box on the live answer card');
  assert.ok(elementOf(cardkit.cardFor(), stream.ANSWER_ELEMENT_ID), 'the answer is on the card');
  const ids = cardkit.cardFor().body.elements.map((element) => element.element_id);
  assert.ok(ids.indexOf('answer') < ids.indexOf('progress'), 'the answer stays above the status bar');

  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const terminalCot = openApi.eventsFor().at(-1);
  assert.equal(terminalCot.type, 'RUN_FINISHED');
  assert.equal(terminalCot.content.status, 'done');
  assert.ok(terminalCot.content.input.statusText.done.zh_cn.includes('1 次工具调用'));
});

await test('what the turn changed on disk goes on the card', async () => {
  // The one thing on a reply that is about *code* rather than conversation, and the thing no
  // chat-shaped card has a place for. The Host records it per turn; the card reports it.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'edit', args: { file_path: 'lib/a.js' } });
  replies.toolFinished(KEY, { name: 'edit', summary: 'ok' });
  replies.setChanges(KEY, {
    turn: 1,
    total: 2,
    added: 42,
    deleted: 8,
    files: [
      { display: 'lib/cards/stream.js', added: 30, deleted: 6 },
      { display: 'lib/bridge/reply/index.js', added: 12, deleted: 2 },
    ],
  });
  await settle();
  const shown = unescape(extractText(cardkit.cardFor()));
  assert.ok(elementOf(cardkit.cardFor(), 'code_changes'), 'the code block is its own element');
  assert.ok(shown.includes('编辑了 2 个文件'), 'the section is there');
  assert.ok(shown.includes('+42') && shown.includes('-8'), 'the title carries the turn totals');
  assert.ok(shown.includes('+30') && shown.includes('-6'), 'each file carries its own green and red counts');
  assert.ok(shown.includes('lib/cards/stream.js'), 'and the filenames');
  assert.ok(!shown.includes('**改动**'), 'the process note does not repeat the file list');
  assert.ok(!shown.includes('\\.js'), `a filename must not be escaped: ${shown.slice(0, 240)}`);
  replies.appendText(KEY, '改完了。');
  await settle();
  const after = cardkit.cardFor().body.elements.map((element) => element.element_id);
  assert.ok(after.indexOf('answer') < after.indexOf('code_changes'), `the code block sits under the answer: ${after.join(',')}`);
  assert.equal(after.filter((id) => id === 'code_changes').length, 1, 'moving it does not leave a second copy');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.ok(unescape(extractText(cardkit.cardFor())).includes('编辑了 2 个文件'), 'and it survives the terminal card');
});

await test('a turn that changed nothing gets no 改动 section', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.setChanges(KEY, { turn: 1, total: 0, added: 0, deleted: 0, files: [] });
  replies.appendText(KEY, '只是回答问题，没有改文件。');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const finished = unescape(extractText(cardkit.cardFor()));
  assert.ok(!finished.includes('编辑了'), 'an empty summary adds nothing');
  assert.equal(elementOf(cardkit.cardFor(), 'code_changes'), undefined, 'and no code block');
});

await test('the state directory is found even when the Host exports nothing', async () => {
  // The crash log said it plainly: `neither DSH_PROFILE_DIR nor DSH_HOME is set; chat bindings will
  // not survive a restart`, and the directory it fell back to was under the temp folder. Every
  // binding, group owner, archived id and conversation mode was discarded on each restart.
  const { resolveStateDir } = await import('../../dist/shared/store.js');
  const bare = { ...process.env };
  delete bare.DSH_PROFILE_DIR;
  delete bare.DSH_HOME;
  delete bare.DSH_PROFILE;

  const resolved = resolveStateDir(bare);
  assert.equal(resolved.ephemeral, false, 'a real location is found without any environment help');
  assert.ok(
    resolved.dir.startsWith(join(homedir(), '.feishu-channel')),
    `it lives under user home, not a temp folder: ${resolved.dir}`,
  );
  assert.ok(!resolved.dir.includes('dsh-feishu-channel-'), 'and is not the temp fallback');

  // The explicit variables still win, because they are the Host telling us directly.
  assert.equal(resolveStateDir({ DSH_HOME: '/tmp/home' }).dir, join('/tmp/home', 'feishu-channel'));
  assert.equal(
    resolveStateDir({ DSH_PROFILE: 'web' }).dir,
    join(homedir(), '.dsh', 'profiles', 'web', 'feishu-channel'),
  );
  // `DSH_PROFILE_DIR` is the profile directory itself, not a harness home.
  assert.equal(
    resolveStateDir({ DSH_PROFILE_DIR: '/tmp/profile' }).dir,
    join('/tmp/profile', 'feishu-channel'),
  );
});

await test('cuts never split an emoji into half a surrogate pair', async () => {
  const { headUnits, tailUnits } = await import('../../dist/shared/text.js');
  const text = `${'a'.repeat(59)}😀tail`;
  assert.equal(headUnits(text, 60), 'a'.repeat(59), 'a cut through 😀 drops it whole');
  assert.equal(headUnits(text, 61), `${'a'.repeat(59)}😀`);
  assert.equal(headUnits('short', 60), 'short');
  const tail = `head😀${'b'.repeat(9)}`;
  assert.equal(tailUnits(tail, 10), 'b'.repeat(9), 'a tail cut through 😀 drops it whole');
  assert.equal(tailUnits(tail, 11), `😀${'b'.repeat(9)}`);
  for (const out of [headUnits(text, 60), tailUnits(tail, 10)]) {
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), false);
  }
});

await test('bindings left in the old temp directory are adopted, once', async () => {
  // The fix that moved the state file into the profile would otherwise look, to the one person with
  // a conversation bound, exactly like data loss.
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'dsh-adopt-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const legacy = join(root, 'legacy', 'state.json');
  mkdirSync(join(root, 'legacy'), { recursive: true });
  writeFileSync(
    legacy,
    JSON.stringify({
      version: 1,
      chats: { oc_x: { sessionId: 'session-abc', createdAt: 1, updatedAt: 2, ownerId: 'ou_1' } },
      owners: { oc_x: 'ou_1' },
      archived: ['session-old'],
      // A table the removed conversation-scope feature used to own: still readable, and simply not part
      // of the state any more (the loader keeps the fields it knows and this is not one of them).
      modes: { oc_x: 'per-user' },
    }),
  );

  const { openState } = await import('../../dist/shared/store.js');
  const env = { HOME: home };
  const first = await openState({ log: quietLog, env, legacyFile: legacy });
  assert.equal(first.dir, join(home, '.feishu-channel'), 'the right directory');
  assert.equal(first.sessionFor('oc_x'), 'session-abc', 'the binding came across');
  assert.equal(first.isArchived('session-old'), true, 'and the archive list');

  // Written straight away, so the legacy file is no longer the only copy.
  const written = JSON.parse(readFileSync(join(first.dir, 'state.json'), 'utf8'));
  assert.equal(written.chats.oc_x.sessionId, 'session-abc');

  // And the next start reads the profile rather than adopting again.
  const second = await openState({ log: quietLog, env, legacyFile: legacy });
  assert.equal(second.sessionFor('oc_x'), 'session-abc');

  // The legacy file is retired once adopted: deleting state.json to reset must not bring it back.
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(legacy), false, 'the adopted legacy file is moved aside');
  assert.equal(existsSync(`${legacy}.adopted`), true, 'and kept as .adopted, not deleted');
  rmSync(join(first.dir, 'state.json'));
  const reset = await openState({ log: quietLog, env, legacyFile: legacy });
  assert.equal(reset.sessionFor('oc_x'), undefined, 'a reset starts empty instead of re-adopting');
  rmSync(root, { recursive: true, force: true });
});

await test('a state write that fails does not stop every later write', async () => {
  // The chain carried the *rejection*, not the write: `chain = chain.then(...)` left a rejected
  // promise in place, every later `.then` skipped its body, and one transient disk error turned into
  // "this channel never persists again" — silently, while the comment promised a retry on the next
  // change. The failure here is a real one: the state directory's name is taken by a file.
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'dsh-store-'));
  const dir = join(root, 'feishu-channel');
  mkdirSync(dir);

  const failures = [];
  const log = { ...quietLog, error: (message, detail) => failures.push(String(detail?.error ?? message)) };
  const { openState } = await import('../../dist/shared/store.js');
  const state = await openState({ log, env: { DSH_PROFILE_DIR: root }, legacyFile: join(root, 'none.json') });

  // A file in the directory's place, not a read-only mode: root (as on CI runners) ignores modes.
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, '');
  await state.bind('oc_fail', 'session-fail');
  assert.equal(failures.length, 1, 'the write failed and said so');

  // The disk problem is over; the next write has to actually happen.
  rmSync(dir, { force: true });
  mkdirSync(dir);
  await state.bind('oc_ok', 'session-ok');
  const written = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  assert.equal(written.chats.oc_ok.sessionId, 'session-ok', 'the later write landed');
  assert.equal(
    written.chats.oc_fail.sessionId,
    'session-fail',
    'and carried the binding whose own write had failed — the retry the comment promises',
  );
  rmSync(root, { recursive: true, force: true });
});
