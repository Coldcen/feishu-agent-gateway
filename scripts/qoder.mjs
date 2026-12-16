#!/usr/bin/env node
/**
 * Qoder ACP engine checks: catalog routing, offline credential probe, transcript import, the
 * per-model `reasoning_effort`, model ids vs display names, permission routing, native `/rewind`
 * and `/compact`, and the login / no-model error copy.
 *
 * The fake agent replays what `qodercli --acp` 1.1.89 was observed to send.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const root = mkdtempSync(join(tmpdir(), 'feishu-qoder-'));
const qoderHome = join(root, '.qoder');
const projects = join(qoderHome, 'projects');

const {
  QoderEngine,
  qoderProjectSlug,
  scanQoderSessions,
  normalizeQoderMode,
  qoderCreditMultiplier,
  inspectQoderCredentials,
  probeQoderAgent,
  qoderSetupSteps,
  formatQoderSetup,
} = await import('../dist/engines/qoder/index.js');
const { engineOfSession, ENGINE_ALIASES, engineMeta } = await import('../dist/engines/catalog.js');
const { normalizeAcpToolCall } = await import('../dist/engines/acp/client.js');
const { formatEngineError } = await import('../dist/engines/diagnostics.js');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok   ${name}`);
}

const env = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  QODER_CONFIG_DIR: qoderHome,
  QODER_PERSONAL_ACCESS_TOKEN: '',
  FEISHU_CHANNEL_DIR: join(root, 'state'),
};

await test('catalog: qoder: ids route to Qoder, aliases and copy are present', () => {
  assert.equal(engineOfSession('qoder:abc'), 'qoder');
  assert.equal(ENGINE_ALIASES.qodercli, 'qoder');
  assert.equal(engineMeta('qoder').vendorKey, 'qoder');
  assert.match(formatEngineError(new Error('Authentication required: Authentication is required.'), { engine: 'qoder' }), /qodercli login/);
});

await test('modes: Feishu mode names map onto Qoder permission modes', () => {
  assert.equal(normalizeQoderMode('default'), 'default');
  assert.equal(normalizeQoderMode('acceptEdits'), 'acceptEdits');
  assert.equal(normalizeQoderMode('accept_edits'), 'acceptEdits');
  assert.equal(normalizeQoderMode('plan'), 'dontAsk', 'read-only stand-in: Qoder has no plan mode over ACP');
  assert.equal(normalizeQoderMode('full'), 'yolo');
  assert.equal(normalizeQoderMode('nonsense'), 'default');
  assert.equal(qoderCreditMultiplier('Reasoning · Vision · 2.00x Credit'), 2);
  assert.equal(qoderCreditMultiplier('Vision · 0.00x Credit'), 0);
  assert.equal(qoderCreditMultiplier('no price'), undefined);
});

await test('probe: logged out, logged in, and token login, without echoing secrets', () => {
  mkdirSync(qoderHome, { recursive: true });
  assert.equal(inspectQoderCredentials({ env }).authenticated, false);
  mkdirSync(join(qoderHome, '.auth'), { recursive: true });
  writeFileSync(join(qoderHome, '.auth', 'user'), 'ZW5jcnlwdGVkLXNlY3JldA==');
  writeFileSync(join(qoderHome, 'state.json'), JSON.stringify({ lastLoginMethod: 'browser' }));
  const cred = inspectQoderCredentials({ env });
  assert.equal(cred.authenticated, true);
  assert.match(cred.detail, /browser/);
  assert.equal(JSON.stringify(cred).includes('ZW5jcnlwdGVk'), false);
  const token = inspectQoderCredentials({ env: { ...env, QODER_PERSONAL_ACCESS_TOKEN: 'pat-secret' } });
  assert.equal(token.kind, 'token');
  assert.equal(JSON.stringify(token).includes('pat-secret'), false);

  const missing = probeQoderAgent({ bin: join(root, 'no-qodercli'), env });
  assert.equal(missing.online, false);
  assert.equal(missing.problem, 'binary');
  assert.match(qoderSetupSteps('binary', 'darwin')[0].command, /@qoder-ai\/qodercli/);
  assert.match(formatQoderSetup({ detail: '未登录', setupSteps: qoderSetupSteps('auth') }), /qodercli login/);
  const liveOut = probeQoderAgent({ env: { ...env, PATH: '' }, bin: process.execPath, liveAuthStatus: { authenticated: false, detail: 'x' } });
  assert.equal(liveOut.authenticated, false, 'a failed `qodercli status` overrides the login file');
});

await test('history: transcripts import with cwd, first prompt and /rename title; sidechains and empties skipped', () => {
  assert.equal(qoderProjectSlug('/private/tmp/qoder-ws'), '-private-tmp-qoder-ws');
  const dir = join(projects, qoderProjectSlug('/work/repo'));
  mkdirSync(dir, { recursive: true });
  const row = (o) => JSON.stringify(o);
  writeFileSync(
    join(dir, 'sess-a.jsonl'),
    [
      row({ type: 'workspace-directories', sessionId: 'sess-a', directories: ['/work/repo'] }),
      row({ type: 'attachment', attachment: { content: 'x'.repeat(80_000) } }),
      row({ type: 'user', sessionId: 'sess-a', cwd: '/work/repo', isSidechain: false, origin: { kind: 'human' }, humanInput: { text: '帮我修一下登录 bug\n\n<system-reminder>\n当前对话运行在飞书渠道\n</system-reminder>' }, message: { role: 'user', content: [{ type: 'text', text: '帮我修一下登录 bug' }] } }),
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(dir, 'sess-b.jsonl'),
    [
      row({ type: 'user', sessionId: 'sess-b', cwd: '/work/repo', origin: { kind: 'human' }, humanInput: { text: 'first' } }),
      row({ type: 'custom-title', sessionId: 'sess-b', customTitle: '重命名后的标题' }),
    ].join('\n') + '\n',
  );
  writeFileSync(join(dir, 'sess-empty.jsonl'), row({ type: 'runtime-config', sessionId: 'sess-empty', model: 'auto' }) + '\n');
  // Idle for an hour, so none of them reads as open in a terminal right now.
  const idle = new Date(Date.now() - 3_600_000);
  for (const name of ['sess-a', 'sess-b', 'sess-empty']) utimesSync(join(dir, `${name}.jsonl`), idle, idle);
  const rows = scanQoderSessions(projects);
  const a = rows.find((r) => r.sessionId === 'sess-a');
  const b = rows.find((r) => r.sessionId === 'sess-b');
  assert.ok(a, 'a transcript whose first prompt sits past a large attachment is still found');
  assert.equal(a.cwd, '/work/repo');
  assert.equal(a.title, '帮我修一下登录 bug', 'the injected Feishu hint is not part of the title');
  assert.equal(a.titleSource, 'fallback');
  assert.equal(b.title, '重命名后的标题');
  assert.equal(b.titleSource, 'model');
  assert.equal(rows.some((r) => r.sessionId === 'sess-empty'), false, 'a session with no prompt is not offered');
  assert.equal(a.externalBusy, false);
  writeFileSync(join(dir, 'sess-live.jsonl'), row({ type: 'user', sessionId: 'sess-live', cwd: '/work/repo', origin: { kind: 'human' }, humanInput: { text: 'live' } }) + '\n');
  assert.equal(scanQoderSessions(projects).find((r) => r.sessionId === 'sess-live').externalBusy, true, 'a transcript written just now may be open in a terminal');
  rmSync(join(dir, 'sess-live.jsonl'));
});

await test('logos: every Qoder model gets its real vendor, from the catalog row and from a bare id', async () => {
  const { vendorOf } = await import('../dist/channels/feishu/cards/design/vendor.js');
  const { HarnessAdapter } = await import('../dist/channels/feishu/commands/harness.js');
  const { enrichQoderModel } = await import('../dist/engines/qoder/models.js');
  const expected = {
    auto: 'qoder', ultimate: 'qoder', fast: 'qoder', efficient: 'qoder', smodel: 'qoder', cmodel: 'qoder',
    qmodel_latest: 'qwen', qmodel_38max: 'qwen', qfmodel: 'qwen',
    kmodel_latest: 'moonshot', kmodel: 'moonshot',
    gmodel: 'zhipu', gfmodel: 'zhipu',
    dmodel: 'deepseek', dfmodel: 'deepseek',
    mmodel: 'minimax',
  };
  const names = { qmodel_latest: 'Qwen4-Max', kmodel_latest: 'Kimi-K3.1-Pro', gmodel: 'GLM-5.3', dmodel: 'DeepSeek-V4-Pro', mmodel: 'MiniMax-M3.1-Flash' };
  // The `/model` list goes through the harness, which names the vendor hint after the group.
  const controller = {
    modelCatalog: async () => ({
      groups: [{ id: 'qoder', name: 'Qoder', models: Object.keys(expected).map((id) => enrichQoderModel({ id, name: names[id] ?? id })) }],
    }),
  };
  const harness = new HarnessAdapter({
    ctx: { get: (name) => (name === 'sessionController' ? controller : undefined) },
    state: {},
    config: {},
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  const { models } = await harness.modelCatalog('qoder:x');
  for (const model of models) {
    assert.equal(vendorOf(model.id, model.providerName ?? model.provider), expected[model.id], `list logo for ${model.id}`);
    // The card header and stream tail only know the selected id and the engine's provider.
    assert.equal(vendorOf(model.id, 'qoder'), expected[model.id], `header logo for ${model.id}`);
  }
});

await test('/menu: the header names a Qoder model by its display name, not its code id', async () => {
  // Seen 2026-11-18: /model said Kimi-K3.1-Pro while /menu and the group tag said kmodel_latest.
  const { HarnessAdapter } = await import('../dist/channels/feishu/commands/harness.js');
  const catalog = [{ id: 'kmodel_latest', name: 'Kimi-K3.1-Pro' }, { id: 'efficient', name: 'Efficient' }];
  const harness = new HarnessAdapter({
    ctx: {
      engineHub: { driverForSession: () => ({ modelCatalog: () => catalog }) },
      get: (name) => (name === 'sessionController' ? { inspect: async () => ({}) } : undefined),
    },
    state: {},
    config: {},
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  harness.modelSelection = () => ({ provider: 'qoder', model: 'kmodel_latest' });
  const info = await harness.sessionModel('qoder:x');
  assert.equal(info.model, 'kmodel_latest', 'the id stays what drives the engine');
  assert.equal(info.modelName, 'Kimi-K3.1-Pro');
  harness.modelSelection = () => ({ provider: 'qoder', model: 'not-listed' });
  assert.equal((await harness.sessionModel('qoder:x')).modelName, undefined, 'an unknown id is shown as is');
});

await test('tools: _meta.qoder.toolName names the tool', () => {
  assert.equal(
    normalizeAcpToolCall({ kind: 'edit', title: 'Edit hello.txt', rawInput: { file_path: 'a', content: 'b' }, _meta: { qoder: { toolName: 'Write' } } }).name,
    'write',
  );
  assert.equal(normalizeAcpToolCall({ kind: 'execute', rawInput: { command: 'ls' }, _meta: { qoder: { toolName: 'Bash' } } }).name, 'bash');
});

// --- fake `qodercli --acp` --------------------------------------------------------------------

const MODEL_OPTIONS = [
  { value: 'auto', name: 'Auto (default)', description: 'Vision · 0.50x Credit' },
  { value: 'ultimate', name: 'Ultimate', description: 'Reasoning · Vision · 2.00x Credit' },
  { value: 'efficient', name: 'Efficient', description: 'Vision · 0.00x Credit' },
  { value: 'dmodel', name: 'DeepSeek-V4-Pro', description: 'Reasoning · Vision · New · 0.50x Credit' },
];
const EFFORTS = {
  ultimate: ['xhigh', 'high', 'low', 'max', 'medium', 'none'],
  dmodel: ['high', 'max', 'none'],
};
const EFFORT_DEFAULT = { ultimate: 'xhigh', dmodel: 'high' };

/** Windows each fake model honours; any other `--context-window` silently keeps the default. */
const WINDOWS = { ultimate: [200_000, 1_000_000], dmodel: [200_000, 1_000_000], efficient: [200_000], auto: [200_000] };

const rpc = [];
const launches = [];
let loggedIn = true;
let noModels = false;
let messageSeq = 0;
const taskStore = [];
let newSessionSeq = 0;
function configOptions(model) {
  const out = [
    { type: 'select', id: 'mode', currentValue: 'default', options: ['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo'].map((value) => ({ value, name: value })) },
    { type: 'select', id: 'model', currentValue: model, options: noModels ? [] : MODEL_OPTIONS },
  ];
  if (EFFORTS[model]) {
    out.push({ type: 'select', id: 'reasoning_effort', currentValue: EFFORT_DEFAULT[model], options: EFFORTS[model].map((value) => ({ value, name: value })) });
  }
  return out;
}
function mockSpawn(_command, args, options = {}) {
  assert.equal(args[0], '--acp', 'qodercli is launched as an ACP agent, no adapter');
  let launchModel;
  let window;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--model') {
      launchModel = args[++i];
    } else if (args[i] === '--context-window') {
      window = Number(args[++i]);
    } else {
      assert.fail(`unexpected qodercli launch flag: ${args.join(' ')}`);
    }
  }
  launches.push({ model: launchModel ?? null, window: window ?? null });
  const cwd = options.cwd;
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = () => {
    proc.killed = true;
    proc.exitCode = 0;
    proc.emit('close', 0, null);
    return true;
  };
  let model = launchModel || 'auto';
  // Real qodercli 1.1.90 clears `--context-window` back to default whenever `set_config_option`
  // switches to a different model mid-process; setting the same model keeps it.
  let activeWindow = window;
  let buf = '';
  let pendingPrompt;
  const send = (out) => proc.stdout.write(`${JSON.stringify(out)}\n`);
  const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      rpc.push(msg);
      if (msg.id === 7001 && msg.method === undefined) {
        // Permission answered: finish the write, then the turn.
        const allowed = msg.result?.outcome?.optionId === 'proceed_once';
        update(pendingPrompt.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call_w', status: allowed ? 'completed' : 'failed' });
        update(pendingPrompt.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? '已写入 hello.txt' : '被拒绝' } });
        send({ jsonrpc: '2.0', id: pendingPrompt.id, result: { stopReason: 'end_turn', userMessageId: `msg-${++messageSeq}`, usage: { inputTokens: 0, outputTokens: 0 } } });
        continue;
      }
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'qodercli-login', name: 'Use qodercli login' }], agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, fork: {}, close: {} }, _meta: { qoder: { promptQueueing: true } } } } });
        continue;
      }
      if (msg.method === 'authenticate') {
        // qodercli 1.1.89 never answers this once logged in; the engine must not send it.
        continue;
      }
      if (msg.method === 'session/new' || msg.method === 'session/load') {
        if (!loggedIn) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required: Authentication is required.' } });
          continue;
        }
        const sessionId = msg.params.sessionId || `qs-${++newSessionSeq}`;
        update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'quest' }, { name: 'rewind' }] });
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: configOptions(model) } });
        continue;
      }
      if (msg.method === 'session/set_config_option') {
        const { configId, value } = msg.params;
        if (configId === 'model') {
          if (!MODEL_OPTIONS.some((o) => o.value === value)) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Invalid params: Invalid value for config option model: ${value}` } });
            continue;
          }
          if (value !== model) activeWindow = undefined;
          model = value;
        }
        if (configId === 'reasoning_effort' && !(EFFORTS[model] ?? []).includes(value)) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Invalid params: Invalid value for config option reasoning_effort: ${value}` } });
          continue;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions(model) } });
        continue;
      }
      if (msg.method === 'session/delete') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        continue;
      }
      if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        continue;
      }
      if (msg.method === 'session/prompt') {
        const sessionId = msg.params.sessionId;
        if (cwd && sessionId) {
          // What qodercli 1.1.89 records per turn: the explicit window in force, null for the default.
          const dir = join(projects, qoderProjectSlug(cwd));
          mkdirSync(dir, { recursive: true });
          const took = activeWindow && (WINDOWS[model] ?? []).includes(activeWindow) ? activeWindow : null;
          appendFileSync(join(dir, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'runtime-config', sessionId, model, contextWindow: took })}\n`);
        }
        const text = msg.params.prompt?.filter((b) => b.type === 'text').map((b) => b.text).join('') ?? '';
        if (noModels) {
          update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[Error] main model "auto" is unavailable.' } });
          send({ jsonrpc: '2.0', id: msg.id, error: { code: 500, message: 'main model "auto" is unavailable.' } });
          continue;
        }
        if (text.startsWith('/rewind ')) {
          update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Rewound to before message ${text.slice(8)}. Restored 1 file.` } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          continue;
        }
        if (text.trim() === '/compact') {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 28381, outputTokens: 857 } } });
          continue;
        }
        if (/写文件/.test(text)) {
          pendingPrompt = { id: msg.id, sessionId };
          update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先写文件' } });
          update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call_w', status: 'pending', title: 'Write hello.txt', kind: 'edit', rawInput: { file_path: `${root}/hello.txt`, content: 'hi\n' }, _meta: { qoder: { toolName: 'Write' } } });
          send({
            jsonrpc: '2.0',
            id: 7001,
            method: 'session/request_permission',
            params: {
              sessionId,
              options: [
                { optionId: 'proceed_always', name: 'Allow for this session', kind: 'allow_always' },
                { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
                { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
              ],
              toolCall: { toolCallId: 'call_w', status: 'pending', title: 'Edit hello.txt', kind: 'edit', rawInput: { file_path: `${root}/hello.txt`, content: 'hi\n' }, _meta: { qoder: { toolName: 'Write' } } },
            },
          });
          continue;
        }
        if (/^建任务 /.test(text)) {
          // What qodercli 1.1.89 does after every TaskCreate/TaskUpdate: list the session's whole
          // task store, earlier turns' finished tasks included, as `#id subject`.
          const subjects = text.split('\n')[0].slice(4).split('、');
          for (const subject of subjects) {
            taskStore.push({ id: taskStore.length + 1, subject, status: 'pending' });
          }
          const plan = () =>
            update(sessionId, {
              sessionUpdate: 'plan',
              entries: taskStore.map((task) => ({ content: `#${task.id} ${task.subject}`, priority: 'medium', status: task.status })),
            });
          plan();
          for (const task of taskStore.filter((t) => subjects.includes(t.subject))) {
            task.status = 'completed';
            plan();
          }
          update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', userMessageId: `msg-${++messageSeq}`, usage: { inputTokens: 0, outputTokens: 0 } } });
          continue;
        }
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG' } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', userMessageId: `msg-${++messageSeq}`, usage: { inputTokens: 0, outputTokens: 0 } } });
      }
    }
  });
  return proc;
}

const approvals = [];
const events = [];
const log = { info() {}, warn() {}, debug() {}, error() {} };
const engine = new QoderEngine({
  log,
  env,
  historyRoot: projects,
  probe: () => ({ online: true, installed: true, authenticated: true }),
  getConfig: () => ({ approvalMode: 'manual', defaultWorkspace: root, qoderMaxLiveSessions: 2 }),
  emitStream: () => {},
  emitSessionEvent: (_session, event) => events.push(event),
  requestApproval: async (req) => {
    approvals.push(req);
    return 'allowed-once';
  },
  spawnImpl: mockSpawn,
});

await test('history rows become resumable qoder: sessions', async () => {
  const listed = await engine.projections();
  assert.ok(listed.some((row) => row.sessionId === 'qoder:sess-a' && row.title === '帮我修一下登录 bug'));
  assert.ok(listed.some((row) => row.sessionId === 'qoder:sess-b' && row.title === '重命名后的标题'));
});

let sid;
await test('a turn reuses the CLI login without `authenticate`, streams the answer and keeps the message anchor', async () => {
  const created = await engine.create({ cwd: root, title: 'Qoder 会话' });
  sid = created.sessionId;
  assert.match(sid, /^qoder:/);
  const turn = await (await engine.prompt({ sessionId: sid, text: '回复 PONG' })).done;
  assert.equal(turn.status, 'completed');
  assert.match(turn.replyText, /PONG/);
  assert.equal(rpc.some((m) => m.method === 'authenticate'), false, 'authenticate hangs on a logged-in qodercli');
  assert.deepEqual(engine.sessions.get(sid).turnAnchors, ['msg-1']);
  assert.ok(events.some((e) => e.type === 'turn/start' && e.data?.engine === 'qoder'));
});

await test('a write asks for approval on Feishu and answers Qoder with its own option id', async () => {
  const turn = await (await engine.prompt({ sessionId: sid, text: '写文件 hello.txt' })).done;
  assert.equal(turn.status, 'completed');
  assert.match(turn.replyText, /已写入/);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].toolName, 'write');
  const answer = rpc.find((m) => m.id === 7001 && m.method === undefined);
  assert.equal(answer.result.outcome.optionId, 'proceed_once', 'allow-once maps to proceed_once, never proceed_always');
});

await test('plan: a turn shows only its own tasks, not the ones earlier turns finished', async () => {
  const planSid = (await engine.create({ cwd: root, title: 'Qoder 计划' })).sessionId;
  const lastPlan = () => {
    const writes = events.filter((e) => e.type === 'tool/call' && e.data?.name === 'todo_write');
    return writes.at(-1)?.data.arguments.todos.map((t) => `${t.content}:${t.status}`);
  };
  const first = await (await engine.prompt({ sessionId: planSid, text: '建任务 定位问题、改代码' })).done;
  assert.equal(first.status, 'completed');
  assert.deepEqual(lastPlan(), ['#1 定位问题:completed', '#2 改代码:completed']);

  const before = events.length;
  const second = await (await engine.prompt({ sessionId: planSid, text: '建任务 补测试' })).done;
  assert.equal(second.status, 'completed');
  const secondPlans = events
    .slice(before)
    .filter((e) => e.type === 'tool/call' && e.data?.name === 'todo_write')
    .map((e) => e.data.arguments.todos.map((t) => t.content));
  assert.ok(secondPlans.length > 0, 'the second turn still shows its plan');
  for (const plan of secondPlans) {
    assert.deepEqual(plan, ['#3 补测试'], 'tasks the first turn finished stay out of the second turn');
  }
  assert.deepEqual(engine.sessions.get(planSid).settledPlanSteps, ['#1 定位问题', '#2 改代码', '#3 补测试']);
});

await test('models: ids from configOptions, credit multipliers, display names resolved to ids', async () => {
  const catalog = await engine.fetchModelCatalog();
  const models = catalog.groups[0].models;
  assert.deepEqual(models.map((m) => m.id), ['auto', 'ultimate', 'efficient', 'dmodel']);
  assert.equal(models.find((m) => m.id === 'ultimate').creditMultiplier, 2);
  assert.equal(models.find((m) => m.id === 'dmodel').providerName, 'qoder', 'the logo is read from the code id, not the group');
  await engine.selectModel(sid, { model: 'Efficient' });
  assert.ok(rpc.some((m) => m.method === 'session/set_config_option' && m.params.configId === 'model' && m.params.value === 'efficient'));
  assert.equal(rpc.some((m) => m.method === 'session/set_config_option' && m.params.value === 'Efficient'), false);
  assert.equal(engine.sessions.get(sid).model, 'efficient');
});

await test('effort: learned per model, only sent when that model offers it', async () => {
  await engine.selectModel(sid, { model: 'ultimate' });
  const ultimate = (await engine.fetchModelCatalog()).groups[0].models.find((m) => m.id === 'ultimate');
  assert.deepEqual(ultimate.reasoning.efforts.map((e) => e.id), ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(ultimate.reasoning.defaultEffort, 'high', 'the picker default is not the expensive xhigh Qoder starts on');
  await engine.selectModel(sid, { model: 'dmodel', reasoningEffort: 'max' });
  assert.ok(rpc.some((m) => m.method === 'session/set_config_option' && m.params.configId === 'reasoning_effort' && m.params.value === 'max'));
  const before = rpc.length;
  await engine.selectModel(sid, { model: 'efficient', reasoningEffort: 'low' });
  assert.equal(
    rpc.slice(before).some((m) => m.params?.configId === 'reasoning_effort'),
    false,
    'efficient has no effort knob, so none is sent',
  );
  await engine.selectModel(sid, { model: 'not-a-model' });
  assert.equal(rpc.some((m) => m.params?.value === 'not-a-model'), false);
  assert.equal(engine.sessions.get(sid).model, 'efficient');
});

await test('catalog: a fresh login shows every model and its efforts before the first message', async () => {
  // Seen 2026-11-17: after `qodercli login` the picker showed `Auto` alone, and an effort list only for
  // models someone had already switched to, until a message opened a session.
  const fresh = new QoderEngine({
    log,
    env: { ...env, FEISHU_CHANNEL_DIR: join(root, 'state-fresh') },
    historyRoot: projects,
    probe: () => ({ online: true, installed: true, authenticated: true }),
    getConfig: () => ({ defaultWorkspace: root }),
    emitStream: () => {},
    emitSessionEvent: () => {},
    spawnImpl: mockSpawn,
  });
  fresh.probeCatalogInTests = true;
  const before = rpc.length;
  const models = (await fresh.fetchModelCatalog()).groups[0].models;
  assert.deepEqual(models.map((m) => m.id), ['auto', 'ultimate', 'efficient', 'dmodel'], 'the first /model waits for the probe');
  assert.deepEqual(models.find((m) => m.id === 'ultimate').reasoning.efforts.map((e) => e.id), ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(models.find((m) => m.id === 'dmodel').reasoning.efforts.map((e) => e.id), ['none', 'high', 'max']);
  assert.equal(models.find((m) => m.id === 'efficient').reasoning, undefined, 'a model without an effort knob shows none');
  assert.equal(fresh.catalogIncomplete(), false);
  assert.equal(fresh.liveModel, 'auto', 'stepping through models does not change what the CLI was left on');
  const probe = rpc.slice(before);
  assert.equal(probe.filter((m) => m.method === 'session/new').length, 1, 'one throwaway session');
  assert.ok(probe.some((m) => m.method === 'session/delete'), 'and it is deleted, so it never shows up in qodercli history');
  assert.equal(probe.some((m) => m.method === 'session/prompt'), false, 'no turn is spent on it');
  assert.equal(fresh.sessions.size, 0, 'and it is not a Feishu session');

  const again = rpc.length;
  await fresh.fetchModelCatalog();
  assert.equal(rpc.length, again, 'a complete catalog does not probe again');
});

await test('modes: /mode presets are the five permission modes and reach Qoder', async () => {
  assert.deepEqual(engine.modeCatalog().map((m) => m.id), ['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']);
  await engine.selectMode(sid, 'acceptEdits');
  assert.ok(rpc.some((m) => m.method === 'session/set_config_option' && m.params.configId === 'mode' && m.params.value === 'acceptEdits'));
});

await test('rewind: native /rewind on the anchor of the turn being dropped, files restored by Qoder', async () => {
  const res = await engine.rewindSession(sid, { steps: 1 });
  assert.equal(res.rewound, true);
  assert.equal(res.sessionId, sid, 'same session, nothing to re-bind');
  assert.equal(res.restoredFiles, 1);
  assert.equal(res.nativeFileRestore, true);
  assert.ok(rpc.some((m) => m.method === 'session/prompt' && m.params.prompt?.[0]?.text === '/rewind msg-2'));
  assert.deepEqual(engine.sessions.get(sid).turnAnchors, ['msg-1']);
  const none = await engine.rewindSession('qoder:sess-a', { steps: 1 });
  assert.equal(none.rewound, false, 'a terminal-only session has no Feishu anchors to rewind by');
});

await test('compact: /compact succeeds on end_turn and resets the measured context to the summary', async () => {
  const session = engine.sessions.get(sid);
  session.contextUsedTokens = 30_000;
  session.events = [{ type: 'user/message', text: 'x' }];
  const res = await engine.compactSession(sid);
  assert.ok(res?.shadowedSeqs?.length >= 1);
  assert.equal(engine.sessions.get(sid).contextUsedTokens, 857);
  assert.deepEqual(engine.sessions.get(sid).events, []);
});

await test('context: a window relaunches the adapter with --context-window, and a refused one is dropped', async () => {
  // Seen 2026-11-18: /menu showed 窗口 200K for every Qoder model and nothing could change it. ACP has
  // no option for it; the launch flag is the only way in.
  const models = (await engine.fetchModelCatalog()).groups[0].models;
  assert.deepEqual(models.find((m) => m.id === 'dmodel').context.options.map((o) => o.id), ['200k', '1m']);
  assert.equal(models.find((m) => m.id === 'dmodel').contextWindow, 200_000);

  await engine.selectModel(sid, { model: 'dmodel', contextOption: '1m' });
  const before = launches.length;
  const turn = await (await engine.prompt({ sessionId: sid, text: '回复 PONG' })).done;
  assert.equal(turn.status, 'completed');
  assert.deepEqual(launches.slice(before), [{ model: 'dmodel', window: 1_000_000 }], 'one relaunch, with model and window');
  const session = engine.sessions.get(sid);
  assert.ok(rpc.some((m) => m.method === 'session/load' && m.params.sessionId === session.adapterSessionId), 'the same Qoder session is reopened');
  const summary = engine.resolveSessionModelSummary(session);
  assert.equal(summary.contextWindow, 1_000_000);
  assert.equal(summary.contextOption, '1m');
  assert.equal(summary.selObj.modelName, 'DeepSeek-V4-Pro', 'cards get the display name, not the id');

  const again = launches.length;
  await (await engine.prompt({ sessionId: sid, text: '回复 PONG' })).done;
  assert.equal(launches.length, again, 'an unchanged window and model keeps the running adapter');

  // Switching models while 1M is active must relaunch with `--model` so qodercli does not wipe 1M.
  const beforeSwitch = launches.length;
  await engine.selectModel(sid, { model: 'ultimate' });
  await (await engine.prompt({ sessionId: sid, text: '回复 PONG' })).done;
  assert.deepEqual(launches.slice(beforeSwitch), [{ model: 'ultimate', window: 1_000_000 }]);
  assert.equal(engine.resolveSessionModelSummary(engine.sessions.get(sid)).contextWindow, 1_000_000);

  // Switching away and back before the next turn still wiped the live process's window, so relaunch.
  const beforeBounce = launches.length;
  await engine.selectModel(sid, { model: 'dmodel' });
  await engine.selectModel(sid, { model: 'ultimate' });
  await (await engine.prompt({ sessionId: sid, text: '回复 PONG' })).done;
  assert.deepEqual(launches.slice(beforeBounce), [{ model: 'ultimate', window: 1_000_000 }]);
  assert.equal(engine.resolveSessionModelSummary(engine.sessions.get(sid)).contextWindow, 1_000_000);

  // A brand-new session that picks a model + 1M before turn 1 passes `--model` on first spawn, so
  // `session/new` starts on that model with 1M instead of booting on `auto` and losing 1M on switch.
  const coldSid = (await engine.create({ cwd: root, title: 'Cold 1M' })).sessionId;
  await engine.selectModel(coldSid, { model: 'dmodel', contextOption: '1m' });
  const beforeCold = launches.length;
  const coldTurn = await (await engine.prompt({ sessionId: coldSid, text: '回复 PONG' })).done;
  assert.equal(coldTurn.status, 'completed');
  assert.deepEqual(launches.slice(beforeCold), [{ model: 'dmodel', window: 1_000_000 }]);
  assert.equal(engine.resolveSessionModelSummary(engine.sessions.get(coldSid)).contextWindow, 1_000_000);
  assert.equal(engine.refusedWindows.has('dmodel'), false, 'dmodel keeps 1M and is not falsely blacklisted');

  // efficient only runs 200K: it keeps 1M as a request, Qoder ignores it, and the picker learns.
  events.length = 0;
  await engine.selectModel(sid, { model: 'efficient' });
  assert.equal(engine.sessions.get(sid).contextOption, '1m', 'not yet known to be refused');
  await (await engine.prompt({ sessionId: sid, text: '回复 PONG' })).done;
  assert.equal(engine.sessions.get(sid).contextOption, undefined, 'the refused window is dropped');
  assert.equal(engine.resolveSessionModelSummary(engine.sessions.get(sid)).contextWindow, 200_000, 'and the card shows what ran');
  assert.ok(events.some((e) => e.type === 'model/apply-failed' && /context window 1M/.test(e.data.message)));
  const efficient = (await engine.fetchModelCatalog()).groups[0].models.find((m) => m.id === 'efficient');
  assert.equal(efficient.context, undefined, 'no window picker left for a model with one window');
  await engine.selectModel(sid, { contextOption: '1m' });
  assert.equal(engine.sessions.get(sid).contextOption, undefined, 'and it is not offered again');
  assert.equal(engine.persistedState().refusedWindowsVersion, 2);
});

await test('context: legacy unversioned refusedWindows from earlier builds are ignored on restore', async () => {
  const upgraded = new QoderEngine({
    log,
    env: { ...env, FEISHU_CHANNEL_DIR: join(root, 'state-upgrade') },
    historyRoot: projects,
    probe: () => ({ online: true, installed: true, authenticated: true }),
    getConfig: () => ({ defaultWorkspace: root }),
    emitStream: () => {},
    emitSessionEvent: () => {},
    spawnImpl: mockSpawn,
  });
  upgraded.restoreState({
    models: MODEL_OPTIONS.map((o) => ({ id: o.value, name: o.name, provider: 'qoder', description: o.description })),
    refusedWindows: { dmodel: [1_000_000] },
  });
  const dmodel = upgraded.modelCatalog().find((m) => m.id === 'dmodel');
  assert.deepEqual(dmodel.context.options.map((o) => o.id), ['200k', '1m'], 'poisoned legacy blacklist is cleared');
  assert.equal(upgraded.refusedWindows.size, 0);
  upgraded.restoreState({
    models: MODEL_OPTIONS.map((o) => ({ id: o.value, name: o.name, provider: 'qoder', description: o.description })),
    refusedWindowsVersion: 2,
    refusedWindows: { efficient: [1_000_000] },
  });
  assert.equal(upgraded.modelCatalog().find((m) => m.id === 'efficient').context, undefined, 'v2 blacklist is kept');
  upgraded.dispose();
});

await test('an account without models gets the plan hint, not the raw 500', async () => {
  noModels = true;
  try {
    const fresh = await engine.create({ cwd: root });
    const turn = await (await engine.prompt({ sessionId: fresh.sessionId, text: 'hi' })).done;
    assert.equal(turn.status, 'error');
    assert.match(turn.replyText, /没有可用模型/);
  } finally {
    noModels = false;
  }
});

await test('a logged-out CLI is refused before spawning, with the login steps', async () => {
  const blocked = new QoderEngine({
    log,
    env,
    probe: () => ({ online: true, authenticated: false, detail: '未登录', setupSteps: qoderSetupSteps('auth') }),
    getConfig: () => ({ defaultWorkspace: root }),
    emitStream: () => {},
    emitSessionEvent: () => {},
    spawnImpl: () => {
      throw new Error('a logged-out Qoder must not spawn');
    },
  });
  const notice = await blocked.prompt({ text: 'hello qoder' });
  assert.match(notice.replyText, /qodercli login/);
  blocked.dispose();
});

await test('a login that expires mid-session turns into the login steps', async () => {
  loggedIn = false;
  try {
    const fresh = await engine.create({ cwd: root });
    const turn = await (await engine.prompt({ sessionId: fresh.sessionId, text: 'hi' })).done;
    assert.match(turn.replyText, /qodercli login/);
  } finally {
    loggedIn = true;
  }
});

engine.dispose();
rmSync(root, { recursive: true, force: true });
console.log(`${passed}/${passed} checks passed`);
process.exit(0);
