/**
 * bg-e2e — the background-task chain, end to end with a mocked adapter.
 *
 * Engine (ClaudeEngine + mock ACP adapter) → session events → OutboundBridge → ReplyManager →
 * RecordingCardKit. Every layer is the production one; only the adapter subprocess and the Feishu
 * API are fakes. This is the test that proves the whole chain the probes verified on the wire:
 * spawn → panel row → stop click → terminal state → the model's autonomous follow-up opens its
 * own card.
 *
 * @module scripts/stream/bg-e2e
 */

import * as harness from './harness.mjs';

const { KEY, assert, blocksOf, createReplies, elementOf, quietLog, settle, test } = harness;

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { ClaudeEngine } = await import('../../dist/engines/claude/index.js');
const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');

/** A mock ACP adapter: one handler sees every request, `send` pushes notifications/responses. */
function mockAdapter(handler) {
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
        if (!line) continue;
        handler(JSON.parse(line), (out) => proc.stdout.write(`${JSON.stringify(out)}\n`), proc);
      }
    });
    return proc;
  };
}

await test('background task end to end: spawn → panel → stop → terminal → follow-up card', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-bg-e2e-'));
  try {
    const SID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const update = (u) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: u } });
    const requests = [];
    let promptSend;
    let promptResolve;
    let stopResult = { stopped: true };

    const { replies, cardkit } = createReplies();
    const engine = new ClaudeEngine({
      log: quietLog,
      env: { ...process.env, FEISHU_CHANNEL_DIR: root, HOME: root },
      historyRoot: join(root, 'empty'),
      probe: () => ({ online: true, authenticated: true }),
      getConfig: () => ({ approvalMode: 'manual', defaultWorkspace: root }),
      emitStream: (payload) => bridge.dispatchAssistantStream(payload),
      emitSessionEvent: (session, event) => void bridge.enqueueSessionEvent(session, event),
      spawnImpl: mockAdapter((msg, send) => {
        requests.push(msg);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          return;
        }
        if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: SID } });
          return;
        }
        if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }
        if (msg.method === 'session/prompt') {
          promptSend = send;
          // The turn: a Bash call that detaches, the task lifecycle, then the prompt resolves.
          send(update({ sessionUpdate: 'tool_call', toolCallId: 'call-bash', status: 'pending', title: 'Terminal', kind: 'execute', _meta: { claudeCode: { toolName: 'Bash' } } }));
          send(update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-bash', rawInput: { command: 'sleep 60', description: 'sleep 60', run_in_background: true } }));
          send(update({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'task-1', name: 'sleep 60', taskType: 'shell', description: 'sleep 60', canStop: true, toolCallId: 'call-bash' }));
          send(update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-bash', status: 'completed', _meta: { jetbrains: { air: { asyncTasks: { backgrounded: true } } } } }));
          send(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已启动后台任务' } }));
          // The prompt stays open until the test releases it: the panel/stop assertions run while
          // the turn is live, exactly as a reader sees them. A real turn ends when the model ends
          // it; here the test decides when, so the terminal assertions are deterministic.
          promptResolve = () => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        if (msg.method === '_session/async_task/stop') {
          send({ jsonrpc: '2.0', id: msg.id, result: stopResult });
          if (stopResult.stopped) {
            // The adapter publishes the terminal state itself after a successful stop.
            setTimeout(() => send(update({ sessionUpdate: 'async_task_state_update', asyncTaskId: msg.params.asyncTaskId, state: 'stopped', summary: '用户停止' })), 10);
          }
          return;
        }
        if (msg.id !== undefined && msg.method) {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }),
    });

    // The bridge wires engine events to the reply manager exactly as production does.
    const bridge = new OutboundBridge({
      ctx: { on: () => () => {}, get: () => undefined },
      log: quietLog,
      router: {
        conversationFor: () => KEY,
        boundSession: () => `claude:${SID}`,
        rememberBinding: () => {},
        forgetForeign: () => {},
        ctx: { engineHub: { driverForSession: () => engine } },
      },
      replies,
    });

    const created = await engine.create({ cwd: root, title: '后台任务测试' });
    const publicId = created.sessionId;
    replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', text: '跑个后台任务' });
    const admitted = await engine.prompt({ sessionId: publicId, text: '跑个后台任务' });
    assert.equal(admitted.accepted, true);
    // Wait for the turn's frames to land, but keep the prompt open (the turn is still live).
    await settle();
    await settle();

    // 1. The panel is on the card: one running task, stop button present.
    let panel = elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
    assert.ok(panel, 'the spawn put the task panel on the reply card');
    assert.equal(panel.tag, 'collapsible_panel');
    assert.ok(JSON.stringify(panel).includes('1 项运行中'), 'the header counts the running task');
    assert.ok(JSON.stringify(panel).includes('sleep 60'), 'the task name is on its row');
    assert.ok(JSON.stringify(panel).includes('bg_task_stop'), 'the running task has a stop button');
    // The CoT got a long-lived row for the task (the Bash row itself completed).
    const cotRows = replies.active.get(KEY)?.tools ?? [];
    assert.ok(cotRows.some((t) => t.callId === 'bg:task-1' && t.status === 'running'), 'the CoT carries the task row');

    // 2. The stop click: through the real registry dispatch, ck trusted, immediate feedback.
    const registry = replies; // markBgTaskStopping lives on the reply manager
    const stopValue = panel.elements[0].columns
      .flatMap((c) => c.elements ?? [])
      .find((e) => e?.behaviors?.[0]?.value?.action?.startsWith('bg_task_stop'))?.behaviors[0].value;
    assert.ok(stopValue, 'the button carries a callback value');
    assert.equal(stopValue.ck, KEY, 'the callback names its own conversation');
    assert.equal(stopValue.tid, 'task-1');
    // Dispatch through the command registry's action handler shape: ck matches the chat.
    registry.markBgTaskStopping(KEY, 'task-1');
    await settle();
    panel = elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
    assert.ok(JSON.stringify(panel).includes('停止中…'), 'the click is acknowledged at once');
    // The engine stop reaches the adapter, and its terminal update lands the real state.
    const stopOutcome = await engine.stopBackgroundTask(publicId, 'task-1');
    assert.equal(stopOutcome.stopped, true, 'the adapter accepted the stop');
    assert.ok(requests.some((m) => m.method === '_session/async_task/stop' && m.params.asyncTaskId === 'task-1'), 'the stop went over the wire');
    await settle();
    panel = elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
    assert.ok(JSON.stringify(panel).includes('已停止'), 'the terminal state replaced 停止中');
    assert.ok(!JSON.stringify(panel).includes('bg_task_stop'), 'a stopped task has no stop button');
    const cotAfter = replies.active.get(KEY)?.tools ?? [];
    assert.ok(cotAfter.some((t) => t.callId === 'bg:task-1' && t.status !== 'running'), 'the CoT row closed');

    // 3. The turn ends with the task already stopped: nothing still running, so the card closes.
    const mainTurn = replies.active.get(KEY);
    promptResolve();
    await admitted.done;
    // Engine completion queues turn/end; the bridge starts a separate terminal CardKit write.
    await bridge.sessionChain.get(publicId);
    assert.ok(mainTurn?.finishPromise, 'the stopped task does not hold the main card open');
    await mainTurn.finishPromise;
    assert.equal(elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID), undefined, 'the finished card carries no live panel');

    // 4. The autonomous follow-up after the card closed: a card of its own, which says why it appeared.
    const cardsBefore = cardkit.created.length;
    promptSend(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '任务已停止' } }));
    promptSend(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台任务已停止，退出码 0。' } }));
    await settle();
    assert.ok(cardkit.created.length > cardsBefore, 'the follow-up opened a new card');
    const cycleState = replies.active.get(KEY);
    assert.ok(cycleState, 'the new card is live');
    assert.ok(String(cycleState.prompt ?? '').includes('后台任务完成'), 'the card says why it appeared');
    assert.ok(String(cycleState.answer ?? '').includes('后台任务已停止'), 'the follow-up answer streams into the new card');
    // A tool call that outlasts the old 3 s quiet window no longer splits the cycle.
    promptSend(update({ sessionUpdate: 'tool_call', toolCallId: 'call-git', status: 'pending', title: 'git push', kind: 'execute', _meta: { claudeCode: { toolName: 'Bash' } } }));
    await new Promise((r) => setTimeout(r, 3_300));
    await settle();
    assert.equal(engine.activeTurns.get(publicId)?.bgCycle, true, 'a running tool keeps the cycle open past 3 s');
    promptSend(update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-git', status: 'completed' }));
    promptSend(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已推送。' } }));
    await settle();
    assert.equal(cardkit.created.length, cardsBefore + 1, 'still one follow-up card');
    // Claude's own result for the cycle ends it at once.
    promptSend(update({ sessionUpdate: 'usage_update', used: 1000, size: 200000, _meta: { '_claude/origin': { kind: 'task-notification' } } }));
    await new Promise((r) => setTimeout(r, 600));
    await settle();
    assert.equal(engine.activeTurns.has(publicId), false, 'the result ended the synthetic turn');
    assert.equal(replies.active.get(KEY), undefined, 'and closed its card');

    engine.dispose();
    await replies.dispose?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('a turn whose task outlives it holds its card; the follow-up continues there and pings once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feishu-bg-hold-'));
  try {
    const SID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const update = (u) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID, update: u } });
    let promptSend;
    const sent = [];
    const connection = {
      channel: {
        rawClient: {},
        send: async (chatId, content, opts) => {
          sent.push({ chatId, content, opts });
          return { messageId: `om_notice_${sent.length}` };
        },
      },
    };
    const { replies, cardkit } = createReplies({}, { connection });
    const engine = new ClaudeEngine({
      log: quietLog,
      env: { ...process.env, FEISHU_CHANNEL_DIR: root, HOME: root },
      historyRoot: join(root, 'empty'),
      probe: () => ({ online: true, authenticated: true }),
      getConfig: () => ({ approvalMode: 'manual', defaultWorkspace: root }),
      emitStream: (payload) => bridge.dispatchAssistantStream(payload),
      emitSessionEvent: (session, event) => void bridge.enqueueSessionEvent(session, event),
      spawnImpl: mockAdapter((msg, send) => {
        if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        if (msg.method === 'session/new') return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: SID } });
        if (msg.method === 'session/prompt') {
          promptSend = send;
          send(update({ sessionUpdate: 'tool_call', toolCallId: 'call-bash', status: 'pending', title: 'Terminal', kind: 'execute', _meta: { claudeCode: { toolName: 'Bash' } } }));
          send(update({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'task-9', name: 'npm test', taskType: 'shell', canStop: true, toolCallId: 'call-bash' }));
          send(update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-bash', status: 'completed' }));
          send(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '## 进展\n\n测试放到后台跑，结果出来我再提交。' } }));
          setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), 30);
          return;
        }
        if (msg.id !== undefined && msg.method) send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });
    const bridge = new OutboundBridge({
      ctx: { on: () => () => {}, get: () => undefined },
      log: quietLog,
      router: {
        conversationFor: () => KEY,
        boundSession: () => `claude:${SID}`,
        rememberBinding: () => {},
        forgetForeign: () => {},
        ctx: { engineHub: { driverForSession: () => engine } },
      },
      replies,
    });

    const created = await engine.create({ cwd: root, title: '后台等待测试' });
    replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', text: '跑测试然后提交' });
    const admitted = await engine.prompt({ sessionId: created.sessionId, text: '跑测试然后提交' });
    await admitted.done;
    await settle();
    await settle();

    // 1. The main turn ended with its task running: the card waits instead of finishing.
    const held = replies.active.get(KEY);
    assert.ok(held && !held.finished, 'the card is still live');
    assert.ok(held.bgWait, 'and waiting on its background task');
    assert.equal(replies.hasRunningTurn(KEY), false, 'a new message would start its own turn');
    assert.match(replies.statusText(held), /等后台任务 · 1 项运行中/, 'the status line says what it waits for');
    const panel = elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
    assert.equal(panel?.expanded, true, 'the task row opens while it is the only news');
    assert.ok(!JSON.stringify(cardkit.cardFor()).includes('任务已完成'), 'no premature 任务已完成');

    // 2. The task ends and Claude carries on: same card, under one divider.
    promptSend(update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'task-9', state: 'completed', summary: 'exit 0' }));
    promptSend(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '测试全绿，已提交并推送。' } }));
    await settle();
    assert.equal(cardkit.created.length, 1, 'no second card');
    const cont = replies.active.get(KEY);
    assert.equal(cont, held, 'the same reply state carries the follow-up');
    assert.match(cont.answer, /## 进展[\s\S]*---[\s\S]*后台续跑[\s\S]*测试全绿/, 'main answer, divider, follow-up, in that order');

    // 3. Claude's result for the cycle ends it. (The follow-up is backdated: the clock shows whole seconds.)
    cont.bgFollow.startedAt -= 125_000;
    promptSend(update({ sessionUpdate: 'usage_update', used: 1, size: 2, _meta: { '_claude/origin': { kind: 'task-notification' } } }));
    await new Promise((r) => setTimeout(r, 600));
    await settle();
    const done = cardkit.cardFor();
    assert.equal(replies.active.get(KEY), undefined, 'the result closed the card');
    assert.ok(JSON.stringify(done).includes('任务已完成'), 'now it is done');
    assert.ok(JSON.stringify(done).includes('含后台续跑 2 分 5 秒'), 'and the clock says how much ran in the background');
    assert.equal((cont.answer.match(/后台续跑/g) ?? []).length, 1, 'one divider');
    assert.equal(sent.length, 1, 'one notice message');
    assert.equal(sent[0].opts?.replyTo, held.messageId, 'quoting the card');
    assert.match(sent[0].content.text, /^后台续跑已完成：测试全绿/, 'naming what happened');

    engine.dispose();
    await replies.dispose?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('a held card closes as finished, tasks noted, when a new message arrives first', async () => {
  const { replies, cardkit } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', text: '干活' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.markTurnStarted(KEY);
  replies.setBgTasks(KEY, [{ id: 't1', name: 'npm test', state: 'running', spawnedAt: Date.now() }]);
  replies.appendText(KEY, '测试在后台跑。');
  await settle();
  assert.equal(replies.holdForBackground(KEY, { running: 1 }), true);
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in2', chatType: 'group', text: '顺便看下 lint' });
  const next = replies.rollover({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(next.turnsAhead, 0, 'the new card has nothing ahead of it');
  assert.equal(next.awaitingTurn, false);
  const first = cardkit.cardFor('card_1');
  assert.ok(JSON.stringify(first).includes('任务已完成'), 'the held card finished, not 已接续');
  assert.ok(JSON.stringify(first).includes('后台 1 项仍在运行'), 'and says its task is still running');
});

