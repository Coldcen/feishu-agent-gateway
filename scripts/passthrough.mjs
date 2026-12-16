#!/usr/bin/env node
/**
 * Mid-turn messages, engine slash-command passthrough and `/btw` side questions.
 *
 *  - A message sent while a turn runs joins that turn when the adapter can steer, and queues otherwise.
 *  - Steer params carry both wire shapes: `prompt` (Claude Code, Codex) and `message` (Kiro).
 *  - A slash command is sent exactly as typed: no speaker prefix, no quote, no Feishu hint after it,
 *    and never steered into a running turn.
 *  - `/btw` answers through Claude's side question, a fork, or a fresh session, and the side session's
 *    frames never reach the main conversation.
 *
 * Fake adapters only; `scripts/acp-probe` style checks against real CLIs are run by hand.
 *
 * @module scripts/passthrough
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const { ClaudeEngine } = await import('../dist/engines/claude/index.js');
const { CodexEngine } = await import('../dist/engines/codex/index.js');
const { EngineHub } = await import('../dist/engines/hub.js');
const { steerLanded, advertisedCommandsOf } = await import('../dist/engines/acp/session-engine.js');
const { isSlashCommandText } = await import('../dist/engines/acp/prompt.js');
const { enginePassthrough, findCommand, slashPanelSpecs, yieldsToEngine } = await import('../dist/channels/feishu/commands/parser.js');
const { helpCard } = await import('../dist/channels/feishu/cards/notice.js');
const { recentExchangesText } = await import('../dist/engines/shared/side-question.js');

const root = mkdtempSync(join(tmpdir(), 'feishu-passthrough-'));
const stateDir = join(root, 'state');
mkdirSync(stateDir, { recursive: true });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

function mockSpawn(handler) {
  return () => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => {
      proc.killed = true;
      proc.emit('close', 0, null);
      return true;
    };
    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) handler(JSON.parse(line), (out) => proc.stdout.write(`${JSON.stringify(out)}\n`));
      }
    });
    return proc;
  };
}

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}\n${error?.stack ?? error}`);
  }
}

/**
 * A fake adapter that holds the first prompt open until `release()`, so a second message arrives
 * mid-turn. `steer` decides what `_session/steering` answers.
 */
function heldAdapter({ steer = { outcome: 'injected' }, steeringSupported = true, fork = false, rawId = 'raw-1' } = {}) {
  const rpc = [];
  const firstPrompt = Promise.withResolvers();
  let release;
  let sideReplies = 0;
  const spawnImpl = mockSpawn((msg, send) => {
    rpc.push(msg);
    const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize':
        reply({
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { ...(fork ? { fork: {} } : {}), delete: {} } },
          ...(steeringSupported ? { _meta: { steering: { supported: true } } } : {}),
        });
        return;
      case 'session/new':
        reply({ sessionId: sideReplies === 0 && !rpc.some((m) => m.method === 'session/prompt') ? rawId : `side-${++sideReplies}` });
        return;
      case 'session/fork':
        reply({ sessionId: 'fork-1' });
        return;
      case '_session/steering':
        if (typeof steer === 'function') {
          steer(reply, (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } }));
        } else {
          reply(steer);
        }
        return;
      case '_session/side_question':
        reply({ response: '项目代号是青鸟。' });
        return;
      case 'session/prompt': {
        const sid = msg.params.sessionId;
        if (sid !== rawId) {
          // A side session answers at once, and asks for a permission it must not get.
          send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: sid, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }], toolCall: { toolCallId: 't1' } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '旁路答案' } } } });
          reply({ stopReason: 'end_turn' });
          return;
        }
        if (!release) {
          release = () => {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: rawId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '主线答案' } } } });
            reply({ stopReason: 'end_turn' });
          };
          firstPrompt.resolve();
          return;
        }
        reply({ stopReason: 'end_turn' });
        return;
      }
      default:
        if (msg.id !== undefined && msg.method) reply({});
    }
  });
  return { rpc, spawnImpl, firstPrompt: firstPrompt.promise, release: () => release?.() };
}

function engineWith(Engine, adapter, config = {}) {
  const frames = [];
  const events = [];
  const engine = new Engine({
    log: quiet,
    env: { ...process.env, FEISHU_CHANNEL_DIR: stateDir, HOME: root, CODEX_HOME: join(root, 'codex') },
    historyRoot: join(root, 'no-history'),
    modelCatalogRunner: async () => ({ models: [] }),
    probe: () => ({ online: true, authenticated: true }),
    getConfig: () => ({ approvalMode: 'auto', defaultWorkspace: root, ...config }),
    emitStream: (f) => frames.push(f),
    emitSessionEvent: (_s, e) => events.push(e),
    requestApproval: async () => {
      throw new Error('a side session must never reach the approval card');
    },
    spawnImpl: adapter.spawnImpl,
  });
  return { engine, frames, events };
}

const claudeWith = (adapter, config) => engineWith(ClaudeEngine, adapter, config);

console.log('mid-turn steering, slash passthrough, /btw');

await test('steer outcomes: injected and queued land, promptRequired and failed do not', () => {
  assert.equal(steerLanded({ outcome: 'injected' }), true);
  assert.equal(steerLanded({ queued: true, messageId: 'steer-1' }), true, 'Kiro answers {queued:true}');
  assert.equal(steerLanded({ outcome: 'promptRequired' }), false);
  assert.equal(steerLanded({ outcome: 'failed' }), false);
  assert.equal(steerLanded({ outcome: 'startedNewTurn' }), false, 'a detached new turn is not joining this one');
  assert.equal(steerLanded({}), true, 'an older adapter answering {} is taken at its word, as the steer button always did');
});

await test('a message sent mid-turn joins the running turn and gets no turn of its own', async () => {
  const received = Promise.withResolvers();
  const adapter = heldAdapter({ steer: (reply) => received.resolve(reply) });
  const { engine, events } = claudeWith(adapter);
  try {
    const { sessionId } = await engine.create({ cwd: root });
    const first = await engine.prompt({ sessionId, text: '数到一百', requestId: 'r1', autoSteer: true });
    await adapter.firstPrompt;
    let normalTurns = 0;
    const controller = EngineHub.prototype.wrapController.call({ driverForSession: () => engine }, {});
    const submitting = controller.promptWithTurnHook({ sessionId, text: '顺便说下法国首都', requestId: 'r2', autoSteer: true }, undefined, () => {
      normalTurns += 1;
    });
    const reply = await received.promise;
    const queuedWhileSteering = engine.queuedTurns.get(sessionId)?.size ?? 0;
    reply({ outcome: 'injected' });
    const second = await submitting;
    assert.equal(queuedWhileSteering, 0, 'auto steer never creates a queue entry, even before its reply');
    assert.equal(normalTurns, 0, 'the next-turn card is never prepared');
    assert.equal(second.steered, true, 'the second message reports it was steered');
    assert.equal(second.turnId, first.turnId, 'a steer belongs to the existing turn');
    const steer = adapter.rpc.find((m) => m.method === '_session/steering');
    assert.ok(steer, 'it went out as _session/steering');
    assert.equal(steer.params.prompt[0].text, '顺便说下法国首都', 'prompt blocks carry the text');
    assert.equal(steer.params.message, '顺便说下法国首都', 'the plain message is there for Kiro');
    assert.equal(steer.params._meta?.steering?.idleBehavior, 'promptRequired', 'no detached turn when nothing is running');
    assert.ok(
      events.some((e) => e.type === 'agent/inbox/spliced' && e.data?.target === 'next-step' && e.data?.auto && !e.data?.consumedInFlight),
      'the bridge is told a direct message joined the running turn',
    );
    adapter.release();
    await first.done;
    assert.equal(adapter.rpc.filter((m) => m.method === 'session/prompt').length, 1, 'only one adapter turn ran');
  } finally {
    adapter.release();
    engine.dispose();
  }
});

await test('after the old turn ends, a refused steer starts one immediate turn or honours stop', async () => {
  for (const stop of [false, true]) {
    const received = Promise.withResolvers();
    const adapter = heldAdapter({ steer: (reply) => received.resolve(reply) });
    const { engine } = engineWith(CodexEngine, adapter);
    try {
      const { sessionId } = await engine.create({ cwd: root });
      const first = await engine.prompt({ sessionId, text: '第一条', requestId: 'original' });
      await adapter.firstPrompt;
      const prepared = [];
      const second = engine.prompt({ sessionId, text: '补充一点', autoSteer: true }, undefined, (queued) => prepared.push(queued));
      const reply = await received.promise;
      adapter.release();
      await first.done;
      assert.equal(engine.queuedTurns.has(sessionId), false);
      if (stop) assert.equal(engine.abort(sessionId), true, 'stop also cancels delivery still awaiting a reply');
      reply({ outcome: 'promptRequired' });
      const done = await (await second).done;
      assert.equal(done.status, stop ? 'aborted' : 'completed');
      assert.deepEqual(prepared, stop ? [] : [false]);
      assert.equal(adapter.rpc.filter((msg) => msg.method === 'session/prompt').length, stop ? 1 : 2);
    } finally {
      adapter.release();
      engine.dispose();
    }
  }
});

for (const [name, Engine] of [['Claude Code', ClaudeEngine], ['Codex', CodexEngine]]) {
  await test(`${name}: queued messages wait for a manual steer reply, even when the first turn ends`, async () => {
    const received = Promise.withResolvers();
    const ack = Promise.withResolvers();
    const adapter = heldAdapter({ steer(reply) {
      received.resolve();
      void ack.promise.then(() => reply({ outcome: 'injected' }));
    } });
    const { engine, events } = engineWith(Engine, adapter);
    try {
      const { sessionId } = await engine.create({ cwd: root });
      const first = await engine.prompt({ sessionId, text: '第一条', requestId: 'held' });
      await adapter.firstPrompt;
      const queued = await engine.prompt({ sessionId, text: '排队消息', requestId: 'queued' });
      const request = { sessionId, itemId: 'queued', action: 'steer' };
      const firstClick = engine.updateQueue(request);
      await received.promise;
      const clicks = Promise.all([firstClick, engine.updateQueue(request)]);
      await assert.rejects(engine.updateQueue({ ...request, action: 'remove' }), { code: 'session/steer-pending' });
      adapter.release();
      await first.done;
      await tick();
      const startsBeforeReply = events.filter((e) => e.type === 'turn/start').length;
      ack.resolve();
      await clicks;
      const done = await queued.done;
      assert.equal(startsBeforeReply, 1, 'the queued message must wait while the steer is in flight');
      assert.equal(adapter.rpc.filter((m) => m.method === '_session/steering').length, 1, 'two clicks share the same steer');
      assert.equal(adapter.rpc.filter((m) => m.method === 'session/prompt').length, 1, 'the message was not sent as a second prompt');
      assert.equal(done.status, 'steered');
      assert.ok(events.some((e) => e.type === 'agent/inbox/spliced' && e.data?.consumedInFlight && !e.data?.target), 'a late reply clears the queue without annotating another turn');
    } finally {
      ack.resolve();
      adapter.release();
      engine.dispose();
    }
  });
}

await test('automatic steering is not replayed when an adapter already started the turn or lost its reply', async () => {
  for (const [label, steer, status] of [
    ['legacy auto-start', { outcome: 'startedNewTurn' }, 'steer-started'],
    ['timeout', () => {}, 'steer-unconfirmed'],
    ['RPC error after send', (_reply, fail) => fail(-32603, 'unsupported update while publishing goal'), 'steer-unconfirmed'],
  ]) {
    const adapter = heldAdapter({ steer });
    const { engine } = claudeWith(adapter);
    try {
      const { sessionId } = await engine.create({ cwd: root });
      const first = await engine.prompt({ sessionId, text: '第一条', requestId: 'held' });
      await adapter.firstPrompt;
      if (label === 'timeout') {
        const client = engine.clientFor(sessionId);
        const request = client.request.bind(client);
        client.request = (method, params, timeout, signal) => request(method, params, method === '_session/steering' ? 30 : timeout, signal);
      }
      const second = await engine.prompt({ sessionId, text: '补充消息', requestId: 'steer', autoSteer: true });
      adapter.release();
      await first.done;
      const done = await second.done;
      assert.equal(adapter.rpc.filter((m) => m.method === 'session/prompt').length, 1, `${label}: do not replay the steer`);
      assert.equal(adapter.rpc.filter((m) => m.method === '_session/steer').length, 0, `${label}: do not resend through another method`);
      assert.equal(done.status, status);
    } finally {
      adapter.release();
      engine.dispose();
    }
  }
});

await test('without the opt-in, or with autoSteer off, a mid-turn message still queues', async () => {
  for (const [label, config, autoSteer] of [
    ['no opt-in', {}, false],
    ['autoSteer: false', { autoSteer: false }, true],
  ]) {
    const adapter = heldAdapter();
    const { engine } = claudeWith(adapter, config);
    const { sessionId } = await engine.create({ cwd: root });
    const first = await engine.prompt({ sessionId, text: '第一条', requestId: 'q1' });
    await tick(40);
    const second = await engine.prompt({ sessionId, text: '第二条', requestId: 'q2', autoSteer });
    assert.notEqual(second.steered, true, `${label}: not steered`);
    assert.equal(engine.queuedMessages(sessionId).length, 1, `${label}: queued`);
    assert.equal(adapter.rpc.some((m) => m.method === '_session/steering'), false, `${label}: no steer sent`);
    adapter.release();
    await first.done;
    engine.dispose();
  }
});

await test('an adapter that cannot steer, or refuses this steer, falls back to the queue', async () => {
  for (const [label, opts] of [
    ['no steering capability', { steeringSupported: false }],
    ['promptRequired', { steer: { outcome: 'promptRequired', reason: 'noRunningTurn' } }],
  ]) {
    const adapter = heldAdapter(opts);
    const { engine } = claudeWith(adapter);
    const { sessionId } = await engine.create({ cwd: root });
    const first = await engine.prompt({ sessionId, text: '第一条', requestId: 'f1' });
    await tick(40);
    const second = await engine.prompt({ sessionId, text: '第二条', requestId: 'f2', autoSteer: true });
    assert.notEqual(second.steered, true, `${label}: not steered`);
    assert.equal(engine.queuedMessages(sessionId).length, 1, `${label}: queued for the next turn`);
    adapter.release();
    await first.done;
    assert.equal((await second.done).status, 'completed');
    assert.equal(adapter.rpc.filter((m) => m.method === 'session/prompt').length, 2, `${label}: exactly one follow-up prompt`);
    engine.dispose();
  }
});

await test('an explicit refusal leaves the manually steered message and its attachment queued', async () => {
  const adapter = heldAdapter({ steer: { outcome: 'promptRequired' } });
  const { engine } = claudeWith(adapter);
  const image = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  try {
    const { sessionId } = await engine.create({ cwd: root });
    const first = await engine.prompt({ sessionId, text: '第一条' });
    await adapter.firstPrompt;
    const queued = await engine.prompt({ sessionId, text: '看图', images: [image], requestId: 'image' });
    const result = await engine.updateQueue({ sessionId, itemId: 'image', action: 'steer' });
    assert.equal(result.steering, 'declined');
    assert.deepEqual(result.prompts.map((entry) => entry.id), ['image']);
    adapter.release();
    await first.done;
    assert.equal((await queued.done).status, 'completed');
    const prompts = adapter.rpc.filter((m) => m.method === 'session/prompt');
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts[1].params.prompt, [{ type: 'text', text: '看图' }, image]);
  } finally {
    adapter.release();
    engine.dispose();
  }
});

await test('a slash command is sent as typed: no Feishu hint after it', async () => {
  const adapter = heldAdapter();
  const { engine } = claudeWith(adapter);
  const { sessionId } = await engine.create({ cwd: root });
  const turn = await engine.prompt({ sessionId, text: '/review src/main.ts', requestId: 's1' });
  await tick(40);
  const sent = adapter.rpc.find((m) => m.method === 'session/prompt');
  assert.equal(sent.params.prompt[0].text, '/review src/main.ts', 'nothing appended to the arguments');
  adapter.release();
  await turn.done;
  assert.notEqual(engine.sessions.get(sessionId).feishuHintSent, true, 'the hint waits for the first ordinary message');
  engine.dispose();
});

await test('passthrough grammar: full-width slash, paths are not commands', () => {
  assert.deepEqual(enginePassthrough('／review'), { text: '/review', name: 'review' });
  assert.deepEqual(enginePassthrough('/mcp:github:list_prs'), { text: '/mcp:github:list_prs', name: 'mcp:github:list_prs' });
  assert.equal(enginePassthrough('//compact'), null, 'no escape syntax');
  assert.equal(enginePassthrough('/usr/local/bin/node 报错'), null, 'a pasted path is a question');
  assert.equal(enginePassthrough('、review'), null, '、 is punctuation, not a slash, for the engine');
  assert.equal(enginePassthrough('看一下 /review'), null, 'only at the start');
  assert.equal(isSlashCommandText('/init'), true);
  assert.equal(isSlashCommandText('/usr/bin 报错'), false);
});

await test('a channel alias or /debug without on/off yields to an engine that has the name', () => {
  const codex = new Set(['status', 'review', 'compact']);
  const claude = new Set(['doctor', 'debug', 'compact', 'model']);
  assert.equal(yieldsToEngine({ name: 'status', args: [] }, codex), true, '/status is Codex’s own');
  assert.equal(yieldsToEngine({ name: 'status', args: [] }, claude), false, 'Claude has no /status: the channel menu');
  assert.equal(yieldsToEngine({ name: 'doctor', args: [] }, claude), true, '/doctor is Claude Code’s');
  assert.equal(yieldsToEngine({ name: 'menu', args: [] }, new Set(['menu'])), false, 'a canonical name stays the channel’s');
  assert.equal(yieldsToEngine({ name: 'compact', args: [] }, claude), false, '/compact is the channel’s, which runs the engine’s');
  assert.equal(yieldsToEngine({ name: 'debug', args: ['on'] }, claude), false, '/debug on is the channel switch');
  assert.equal(yieldsToEngine({ name: 'debug', args: ['登录报错'] }, claude), true, 'any other /debug is the skill');
  assert.equal(yieldsToEngine({ name: 'debug', args: [] }, new Set()), false, 'no engine debug: the channel');
});

await test('/btw is a channel command in the panel; the escape is not', () => {
  assert.equal(findCommand('btw')?.name, 'btw');
  assert.equal(findCommand('顺便问')?.name, 'btw');
  assert.ok(slashPanelSpecs().some((s) => s.command === 'btw'), '/btw is published');
});

await test('engine commands are recorded per session and listed in /help', () => {
  const commands = advertisedCommandsOf({
    availableCommands: [
      { name: 'review', description: 'Review the current changes', input: { hint: '[path]' } },
      { name: 'compact', description: 'Compact context' },
      { name: '' },
    ],
  });
  assert.deepEqual(commands.map((c) => c.name), ['review', 'compact']);
  const card = JSON.stringify(helpCard({ commands: [], engineCommands: commands }));
  assert.ok(card.includes('/review [path]'));
  assert.equal(card.includes('//'), false, 'no escape syntax anywhere');
  const empty = JSON.stringify(helpCard({ commands: [], engineCommands: [] }));
  assert.ok(empty.includes('还没有上报命令列表'), 'says so when the engine has not advertised any');
});

await test('/btw on Claude uses the native side question and leaves the main turn alone', async () => {
  const adapter = heldAdapter();
  const { engine, frames } = claudeWith(adapter);
  const { sessionId } = await engine.create({ cwd: root });
  const turn = await engine.prompt({ sessionId, text: '长任务', requestId: 'b1' });
  await tick(40);
  const side = await engine.sideQuestion(sessionId, '项目代号是什么？');
  assert.deepEqual(side, { answer: '项目代号是青鸟。', route: 'native' });
  assert.equal(adapter.rpc.find((m) => m.method === '_session/side_question').params.question, '项目代号是什么？');
  adapter.release();
  await turn.done;
  const text = frames.filter((f) => f.frame?.chunk?.type === 'text-delta').map((f) => f.frame.chunk.text).join('');
  assert.equal(text, '主线答案', 'the main stream has only the main answer');
  engine.dispose();
});

await test('/btw on an engine that forks: answer from the fork, refuse its permissions, delete it', async () => {
  const adapter = heldAdapter({ fork: true });
  const frames = [];
  const engine = new CodexEngine({
    log: quiet,
    env: { ...process.env, FEISHU_CHANNEL_DIR: stateDir, HOME: root, CODEX_HOME: join(root, 'codex') },
    probe: () => ({ online: true, authenticated: true }),
    getConfig: () => ({ approvalMode: 'auto', defaultWorkspace: root }),
    emitStream: (f) => frames.push(f),
    emitSessionEvent: () => {},
    requestApproval: async () => {
      throw new Error('a side session must never reach the approval card');
    },
    spawnImpl: adapter.spawnImpl,
    modelCatalogRunner: async () => ({ models: [] }),
  });
  const { sessionId } = await engine.create({ cwd: root });
  const turn = await engine.prompt({ sessionId, text: '长任务', requestId: 'c1' });
  await tick(60);
  const side = await engine.sideQuestion(sessionId, '刚才那个报错是什么？');
  assert.equal(side.route, 'fork');
  assert.equal(side.answer, '旁路答案');
  const sidePrompt = adapter.rpc.find((m) => m.method === 'session/prompt' && m.params.sessionId === 'fork-1');
  assert.ok(sidePrompt.params.prompt[0].text.endsWith('刚才那个报错是什么？'));
  await tick(20);
  const permissionReply = adapter.rpc.find((m) => m.id === 9001 && !m.method);
  assert.equal(permissionReply?.result?.outcome?.optionId, 'no', 'the side session’s permission was refused');
  assert.ok(adapter.rpc.some((m) => m.method === 'session/delete' && m.params.sessionId === 'fork-1'), 'the fork is deleted');
  adapter.release();
  await turn.done;
  const text = frames.filter((f) => f.frame?.chunk?.type === 'text-delta').map((f) => f.frame.chunk.text).join('');
  assert.equal(text.includes('旁路答案'), false, 'the side answer never streamed into the main card');
  engine.dispose();
});

await test('a fresh side session is handed the recent exchanges', () => {
  const text = recentExchangesText([
    { type: 'user/message', data: { content: [{ type: 'text', text: '记住代号青鸟' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好' }] } } },
    { type: 'tool/call', data: {} },
  ]);
  assert.equal(text, '用户：记住代号青鸟\n\n助手：好');
});

rmSync(root, { recursive: true, force: true });
if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\npassthrough checks passed');
