#!/usr/bin/env node
/**
 * Antigravity ACP engine checks: catalog routing, credential probe, SQLite conversation history
 * import, per-model `thought_level` config options, model/mode switching, `session/resume` &
 * `session/close`, `/compact`, permission approval, catalog probing, and auth error guidance.
 *
 * The fake agent replays what `agy acp` 1.5.20 was observed to send.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'feishu-antigravity-'));
const agyHome = join(root, '.gemini', 'antigravity-cli');
const dbPath = join(agyHome, 'conversation_summaries.db');

const {
  AntigravityEngine,
  scanAntigravitySessions,
  normalizeAntigravityMode,
  ANTIGRAVITY_MODES,
  enrichAntigravityModel,
  antigravityHomeDir,
  antigravityConversationsDb,
  inspectAntigravityCredentials,
  probeAntigravityAgent,
  antigravitySetupSteps,
  formatAntigravitySetup,
} = await import('../dist/engines/antigravity/index.js');
const { engineOfSession, ENGINE_ALIASES, engineMeta } = await import('../dist/engines/catalog.js');
const { normalizeAcpToolCall } = await import('../dist/engines/acp/client.js');
const { formatEngineError } = await import('../dist/engines/diagnostics.js');
const { vendorOf } = await import('../dist/channels/feishu/cards/design/vendor.js');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok   ${name}`);
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

const env = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  ANTIGRAVITY_HOME: agyHome,
  GEMINI_API_KEY: '',
  GOOGLE_CLOUD_PROJECT: '',
  FEISHU_CHANNEL_DIR: join(root, 'state'),
};

await test('catalog: antigravity: ids route to Antigravity, aliases and copy are present', () => {
  assert.equal(engineOfSession('antigravity:abc'), 'antigravity');
  assert.equal(ENGINE_ALIASES.antigravity, 'antigravity');
  assert.equal(ENGINE_ALIASES.agy, 'antigravity');
  assert.equal(ENGINE_ALIASES['agy-cli'], 'antigravity');
  assert.equal(engineMeta('antigravity').vendorKey, 'google');
  assert.match(
    formatEngineError(new Error('Authentication required: Please run agy acp --login'), { engine: 'antigravity' }),
    /agy acp --login/,
  );
});

await test('modes & vendor logos: Feishu aliases map onto Antigravity modes and real model vendors', () => {
  assert.equal(normalizeAntigravityMode('default'), 'default');
  assert.equal(normalizeAntigravityMode('accept-edits'), 'accept-edits');
  assert.equal(normalizeAntigravityMode('acceptEdits'), 'accept-edits');
  assert.equal(normalizeAntigravityMode('accept_edits'), 'accept-edits');
  assert.equal(normalizeAntigravityMode('auto'), 'auto');
  assert.equal(normalizeAntigravityMode('full'), 'auto');
  assert.equal(normalizeAntigravityMode('plan'), 'plan');
  assert.equal(normalizeAntigravityMode('ask'), 'plan');
  assert.equal(normalizeAntigravityMode('nonsense'), 'default');
  assert.equal(ANTIGRAVITY_MODES.length, 4);

  assert.equal(vendorOf('gemini-4-neon', 'antigravity'), 'google');
  assert.equal(vendorOf('gemini-pro-orchestrator-neon', 'antigravity'), 'google');
  assert.equal(vendorOf('claude-opus-5-5', 'antigravity'), 'anthropic');
  assert.equal(vendorOf('custom-unknown', 'antigravity'), 'google');

  const enriched = enrichAntigravityModel(
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    [
      { id: 'low', name: '低' },
      { id: 'high', name: '高' },
      { id: 'xhigh', name: '超高' },
    ],
  );
  assert.equal(enriched.reasoning.paramId, 'thought_level');
  assert.equal(enriched.reasoning.defaultEffort, 'high');
});

await test('probe: missing binary, api-key, gcp, local marker, and live auth override without leaking secrets', () => {
  mkdirSync(agyHome, { recursive: true });
  assert.equal(antigravityHomeDir(env), agyHome);
  assert.equal(antigravityConversationsDb(env), dbPath);
  assert.equal(inspectAntigravityCredentials({ env }).authenticated, false);

  const apiKeyCred = inspectAntigravityCredentials({ env: { ...env, GEMINI_API_KEY: 'AIza-secret-value' } });
  assert.equal(apiKeyCred.authenticated, true);
  assert.equal(apiKeyCred.kind, 'api-key');
  assert.equal(JSON.stringify(apiKeyCred).includes('AIza-secret-value'), false);

  const gcpCred = inspectAntigravityCredentials({ env: { ...env, GOOGLE_CLOUD_PROJECT: 'my-proj' } });
  assert.equal(gcpCred.authenticated, true);
  assert.equal(gcpCred.kind, 'gcp');

  writeFileSync(join(agyHome, 'jetski_state.pbtxt'), 'post_onboarding: true\n');
  assert.equal(inspectAntigravityCredentials({ env }).authenticated, true);

  const missing = probeAntigravityAgent({ bin: join(root, 'no-agy'), env });
  assert.equal(missing.online, false);
  assert.equal(missing.problem, 'binary');
  assert.match(antigravitySetupSteps('binary', 'linux')[0].command, /antigravity\.google\/cli\/install\.sh/);
  assert.match(antigravitySetupSteps('binary', 'win32')[0].command, /install\.ps1/);
  assert.match(formatAntigravitySetup({ detail: '未登录', setupSteps: antigravitySetupSteps('auth') }), /agy acp --login/);

  const liveOut = probeAntigravityAgent({
    env: { ...env, PATH: '' },
    bin: process.execPath,
    liveAuthStatus: { authenticated: false, detail: '登录已过期' },
  });
  assert.equal(liveOut.online, true);
  assert.equal(liveOut.authenticated, false);
  assert.equal(liveOut.problem, 'auth');
});

await test('history: SQLite conversation_summaries imports CLI threads, strips gateway hints, skips subagents & blanks', () => {
  const localRequire = createRequire(import.meta.url);
  const { DatabaseSync } = localRequire('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      not_fully_idle numeric NOT NULL DEFAULT false,
      app_data_dir text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0
    );
  `);
  const wsUri = JSON.stringify([pathToFileURL('/work/repo').href]);
  const oldTs = '2026-11-30 01:00:00.123456789+00:00';
  const ins = db.prepare(
    `INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, not_fully_idle, app_data_dir, parent_conversation_id, nesting_depth)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  ins.run('sess-1', 'Fix ACP Driver', 'orig prompt', 8, oldTs, wsUri, 0, 'antigravity-cli', '', 0);
  ins.run(
    'sess-2',
    '',
    '帮我看看编译报错\n\n<system-reminder>\n当前对话运行在飞书渠道\n</system-reminder>',
    2,
    oldTs,
    wsUri,
    1,
    'antigravity-cli',
    '',
    0,
  );
  ins.run('sess-empty', '', '', 0, '0001-01-01 00:00:00+00:00', wsUri, 0, 'antigravity-cli', '', 0);
  ins.run('sess-child', 'Subagent Run', 'sub', 4, oldTs, wsUri, 0, 'antigravity-cli', 'sess-1', 1);
  ins.run('sess-ide', 'Desktop Only', 'ide', 5, oldTs, wsUri, 0, 'antigravity', '', 0);
  db.close();

  const rows = scanAntigravitySessions(dbPath, { now: Date.parse('2026-12-01T00:00:00Z') });
  assert.equal(rows.length, 2);
  const s1 = rows.find((r) => r.sessionId === 'sess-1');
  const s2 = rows.find((r) => r.sessionId === 'sess-2');
  assert.equal(s1.title, 'Fix ACP Driver');
  assert.equal(s1.titleSource, 'model');
  assert.equal(s1.cwd, '/work/repo');
  assert.equal(s1.externalBusy, false);
  assert.equal(s2.title, '帮我看看编译报错');
  assert.equal(s2.titleSource, 'fallback');
  assert.equal(s2.externalBusy, true);
});

await test('tool-normalizer: extracts _meta.antigravity.toolName', () => {
  const norm = normalizeAcpToolCall({
    toolCallId: 'tc-1',
    title: 'Run shell',
    _meta: { antigravity: { toolName: 'execute_command' } },
    rawInput: { command: 'ls -la' },
  });
  assert.equal(norm.name, 'bash');
});

/** Build a fake `agy acp` child process speaking ACP JSON-RPC over stdio. */
function makeFakeAgySpawn(behavior = {}) {
  const calls = [];
  const spawnImpl = (cmd, args) => {
    calls.push({ cmd, args });
    const proc = new EventEmitter();
    proc.pid = 4242;
    proc.exitCode = null;
    proc.killed = false;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {
      proc.killed = true;
      proc.exitCode = 0;
      proc.emit('close', 0, null);
    };

    const send = (obj) => proc.stdout.write(`${JSON.stringify(obj)}\n`);
    const modelEfforts = {
      'gemini-4-neon': [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
      'claude-opus-5-5': [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
      'gemini-pro-orchestrator-neon': [],
    };
    let currentModel = behavior.initialModel || 'gemini-4-neon';
    let currentThought = behavior.initialThought || 'xhigh';
    let currentMode = 'default';
    let deferredPrompt = null;
    let deferredSettled = false;

    const configOptions = () => {
      const opts = [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: currentModel,
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          ],
        },
      ];
      const efforts = modelEfforts[currentModel] ?? [];
      if (efforts.length > 0) {
        if (!efforts.some((e) => e.value === currentThought)) currentThought = efforts[0].value;
        opts.push({
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: currentThought,
          options: efforts,
        });
      }
      opts.push({
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: currentMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
        ],
      });
      return opts;
    };

    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let idx; (idx = buf.indexOf('\n')) !== -1; ) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        calls.push({ method: msg.method, params: msg.params });

        if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
              },
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
            },
          });
        } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
          if (behavior.authError) {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: 'Authentication required' },
            });
            continue;
          }
          const sessionId = msg.params?.sessionId || 'agy-raw-1';
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId, configOptions: configOptions() },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [
                  { name: 'goal', description: 'Run autonomous goal' },
                  { name: 'compact', description: 'Compact context' },
                ],
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: { sessionUpdate: 'usage_update', used: 0, size: 1_048_576 },
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          const { configId, value } = msg.params ?? {};
          if (configId === 'model') currentModel = value;
          else if (configId === 'thought_level') currentThought = value;
          else if (configId === 'mode') currentMode = value;
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { configOptions: configOptions() },
          });
        } else if (msg.method === 'session/prompt') {
          const sid = msg.params?.sessionId;
          const text = msg.params?.prompt?.[0]?.text ?? '';
          if (text === '/compact') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn', usage: { outputTokens: 2048 } },
            });
            continue;
          }
          if (behavior.deferPrompt && !deferredPrompt && !deferredSettled) {
            deferredPrompt = { id: msg.id };
            continue;
          }
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'session_info_update', title: 'Smoke Title' } },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG from AGY' } },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 4096, size: 1_048_576 } },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              stopReason: 'end_turn',
              usage: { inputTokens: 4000, outputTokens: 96, totalTokens: behavior.promptTotalTokens ?? 4096 },
            },
          });
        } else if (msg.method === 'session/cancel') {
          if (deferredPrompt) {
            const pending = deferredPrompt;
            deferredPrompt = null;
            deferredSettled = true;
            send({ jsonrpc: '2.0', id: pending.id, result: { stopReason: 'cancelled' } });
          }
        } else if (msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }
    });
    return proc;
  };
  return { spawnImpl, calls };
}

await test('driver: full turn, thought_level clamping, model/mode switch, catalog probe, resume & /compact', async () => {
  const { spawnImpl, calls } = makeFakeAgySpawn({ initialThought: 'xhigh' });
  const events = [];
  const chunks = [];
  const engine = new AntigravityEngine({
    env,
    spawnImpl,
    historyRoot: join(root, 'missing.db'),
    getConfig: () => ({ antigravityBin: process.execPath }),
    emitSessionEvent: (_s, ev) => events.push(ev),
    emitStream: (p) => chunks.push(p),
  });
  engine.probeCatalogInTests = true;

  try {
    // 1. Pre-turn catalog probe discovers all models and per-model thought_level lists
    const catalog = await engine.fetchModelCatalog();
    assert.equal(catalog.groups[0].models.length, 3);
    const neon = catalog.groups[0].models.find((m) => m.id === 'gemini-4-neon');
    const opus = catalog.groups[0].models.find((m) => m.id === 'claude-opus-5-5');
    const orch = catalog.groups[0].models.find((m) => m.id === 'gemini-pro-orchestrator-neon');
    assert.deepEqual(
      neon.reasoning.efforts.map((e) => e.id),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      opus.reasoning.efforts.map((e) => e.id),
      ['low', 'medium', 'high'],
    );
    assert.equal(orch.reasoning, undefined, 'orchestrator models have no thought_level');
    assert.ok(calls.some((c) => c.method === 'session/close'), 'catalog probe closes throwaway session');

    // 2. Create session, run prompt — verify xhigh is clamped to high on fresh session
    const { sessionId } = await engine.create({ cwd: root });
    assert.ok(sessionId.startsWith('antigravity:'));
    const admission = await engine.prompt({ sessionId, text: 'ping' });
    const res = await admission.done;
    assert.equal(res.status, 'completed');
    assert.equal(res.replyText, 'PONG from AGY');
    assert.ok(
      calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'thought_level' && c.params.value === 'high'),
      'clamps inherited xhigh down to high on fresh session',
    );
    assert.ok(chunks.some((c) => c.frame?.chunk?.type === 'reasoning-delta'));
    assert.equal(engine.sessions.get(sessionId).title, 'Smoke Title');
    assert.equal(engine.sessions.get(sessionId).contextUsedTokens, 4096);
    assert.deepEqual(
      engine.engineCommands(sessionId).map((c) => c.name),
      ['goal', 'compact'],
    );

    // 3. Switch mode & model live
    await engine.selectMode(sessionId, 'plan');
    assert.ok(calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'mode' && c.params.value === 'plan'));
    await engine.selectModel(sessionId, { model: 'claude-opus-5-5', reasoningEffort: 'medium' });
    assert.ok(calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'model' && c.params.value === 'claude-opus-5-5'));
    assert.ok(calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'thought_level' && c.params.value === 'medium'));

    // 4. Compact uses /compact and shrinks context
    const compacted = await engine.compactSession(sessionId);
    assert.ok(compacted && compacted.shadowedTokenCount > 0);
    assert.equal(engine.sessions.get(sessionId).contextUsedTokens, 2048);

    // 5. Close live client and send another prompt — verify session/resume is preferred over session/load
    await engine.closeLive(sessionId);
    const resumeCallsBefore = calls.filter((c) => c.method === 'session/resume').length;
    const second = await engine.prompt({ sessionId, text: 'again' });
    await second.done;
    assert.equal(calls.filter((c) => c.method === 'session/resume').length, resumeCallsBefore + 1);
  } finally {
    engine.dispose();
  }
});

await test('driver: auth failure updates live auth status and formats agy login instructions', async () => {
  const { spawnImpl } = makeFakeAgySpawn({ authError: true });
  let lastAuth;
  const engine = new AntigravityEngine({
    env,
    spawnImpl,
    historyRoot: join(root, 'missing.db'),
    getConfig: () => ({ antigravityBin: process.execPath }),
    onAuthStatus: (s) => {
      lastAuth = s;
    },
  });
  try {
    const { sessionId } = await engine.create({ cwd: root });
    const admission = await engine.prompt({ sessionId, text: 'hello' });
    const res = await admission.done;
    assert.equal(res.status, 'error');
    assert.match(res.replyText, /agy acp --login/);
    assert.equal(lastAuth?.authenticated, false);
  } finally {
    engine.dispose();
  }
});

await test('driver: cumulative prompt totalTokens does not clobber active context, and transcript self-heals on load', async () => {
  // 1. Without a transcript file, `usage_update` (4096) wins over cumulative `result.usage.totalTokens` (1.5M).
  const stateDir = join(root, 'state-ctx');
  const agyHome = join(root, 'agy-home-ctx');
  const ctxEnv = { ...env, FEISHU_CHANNEL_DIR: stateDir, ANTIGRAVITY_HOME: agyHome };
  const { spawnImpl } = makeFakeAgySpawn({ promptTotalTokens: 1_500_000 });
  const engine = new AntigravityEngine({
    env: ctxEnv,
    spawnImpl,
    historyRoot: join(root, 'missing.db'),
    getConfig: () => ({ antigravityBin: process.execPath }),
  });
  let sessionId;
  let adapterId;
  try {
    ({ sessionId } = await engine.create({ cwd: root }));
    const turn = await (await engine.prompt({ sessionId, text: 'hello' })).done;
    assert.equal(turn.status, 'completed');
    assert.equal(
      engine.sessions.get(sessionId).contextUsedTokens,
      4096,
      'cumulative result.usage.totalTokens must not overwrite usage_update',
    );
    adapterId = engine.sessions.get(sessionId).adapterSessionId;

    // 2. When agy's transcript.jsonl exists, the last PLANNER_RESPONSE is authoritative over both
    //    usage_update and cumulative totalTokens.
    const logDir = join(agyHome, 'brain', adapterId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 180_000, cache_read_tokens: 0, output_tokens: 500 }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 3064, cache_read_tokens: 236_611, output_tokens: 1119 }),
      ].join('\n') + '\n',
    );
    const second = await (await engine.prompt({ sessionId, text: 'second' })).done;
    assert.equal(second.status, 'completed');
    assert.equal(engine.sessions.get(sessionId).contextUsedTokens, 3064 + 236_611 + 1119);
  } finally {
    engine.dispose();
  }

  // 3. Reloading a state file poisoned by an earlier build (2.8M cumulative tokens) self-heals on load.
  const stateFile = join(stateDir, 'antigravity-sessions.json');
  const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
  persisted.sessions[sessionId].contextUsedTokens = 2_840_153;
  writeFileSync(stateFile, JSON.stringify(persisted));

  const reloaded = new AntigravityEngine({
    env: ctxEnv,
    spawnImpl,
    historyRoot: join(root, 'missing.db'),
    getConfig: () => ({ antigravityBin: process.execPath }),
  });
  try {
    await reloaded.ensureLoaded();
    assert.equal(
      reloaded.sessions.get(sessionId).contextUsedTokens,
      3064 + 236_611 + 1119,
      'afterLoad replaces stale cumulative usage with the real transcript occupancy',
    );
  } finally {
    reloaded.dispose();
  }
});

await test('queue: manual steer on a non-steering engine interrupts the turn and keeps the queue', async () => {
  const { spawnImpl, calls } = makeFakeAgySpawn({ deferPrompt: true });
  const events = [];
  const engine = new AntigravityEngine({
    env,
    spawnImpl,
    historyRoot: join(root, 'missing.db'),
    getConfig: () => ({ antigravityBin: process.execPath }),
    emitSessionEvent: (_s, ev) => events.push(ev),
  });
  try {
    const { sessionId } = await engine.create({ cwd: root });
    const first = await engine.prompt({ sessionId, text: 'long running turn', requestId: 'turn-1' });
    await waitFor(() => calls.some((c) => c.method === 'session/prompt'));
    assert.equal(engine.canNativeSteer(engine.sessions.get(sessionId)), false);

    // autoSteer never interrupts an engine that cannot steer natively; it just queues.
    const queued = await engine.prompt({ sessionId, text: 'queued turn', requestId: 'turn-2', autoSteer: true });
    assert.equal(engine.queuedMessages(sessionId).length, 1);
    assert.equal(calls.some((c) => c.method === 'session/cancel'), false, 'autoSteer must not cancel the run');
    assert.equal(events.filter((e) => e.type === 'turn/end').length, 0, 'the running turn is untouched');

    // The reader's explicit 「插话」 click soft-interrupts and keeps the queued turn.
    const result = await engine.updateQueue({ sessionId, itemId: 'turn-2', action: 'steer' });
    assert.equal(result.steering, 'interrupted');
    assert.deepEqual(result.prompts.map((p) => p.id), ['turn-2'], 'the queued turn survives the interruption');
    assert.ok(calls.some((c) => c.method === 'session/cancel'), 'session/cancel was sent');

    const firstDone = await first.done;
    assert.equal(firstDone.status, 'aborted');
    const abortedEnd = events.find((e) => e.type === 'turn/end' && e.data?.reason?.kind === 'aborted');
    assert.ok(abortedEnd, 'Turn 1 ends aborted');
    assert.equal(abortedEnd.data.reason.preserveQueue, true, 'the FE card keeps its queue');

    const secondDone = await queued.done;
    assert.equal(secondDone.status, 'completed', 'the queued Turn 2 runs right after the interruption');
    assert.equal(secondDone.replyText, 'PONG from AGY');
    const ends = events.filter((e) => e.type === 'turn/end');
    assert.equal(ends[ends.length - 1].data.reason.kind, 'completed');
    assert.equal(calls.filter((c) => c.method === 'session/prompt').length, 2);
  } finally {
    engine.dispose();
  }
});

rmSync(root, { recursive: true, force: true });
console.log(`${passed}/${passed} checks passed`);
process.exit(0);
