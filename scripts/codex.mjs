#!/usr/bin/env node
/**
 * Codex ACP engine checks: catalog routing, credential probe without a live CLI,
 * rollout import, tool names, mode/model config, permission routing, and /compact.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const root = mkdtempSync(join(tmpdir(), 'feishu-codex-'));
const sessionsDir = join(root, 'sessions', '2026', '10', '29');
mkdirSync(sessionsDir, { recursive: true });
writeFileSync(
  join(sessionsDir, 'rollout-demo.jsonl'),
  `${JSON.stringify({
    type: 'session_meta',
    payload: { id: 'thread-hist', cwd: '/work/codex', title: '历史线程' },
  })}\n`,
);

// A rollout whose `session_meta` line embeds a ~24 KB base-instructions prompt: longer than the
// old fixed 16 KB head window, which used to make the JSON unparseable and the session invisible.
writeFileSync(
  join(sessionsDir, 'rollout-big.jsonl'),
  [
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'thread-big', cwd: '/work/big', instructions: 'x'.repeat(24 * 1024) },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '帮我优化 Ray 集群的吞吐' }],
      },
    }),
  ].join('\n') + '\n',
);
// A rollout with no title anywhere except its first real user prompt.
writeFileSync(
  join(sessionsDir, 'rollout-plain.jsonl'),
  [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread-plain', cwd: '/work/plain' } }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\n仓库规范\n</INSTRUCTIONS>' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '这是一个没有索引标题的会话' }],
      },
    }),
  ].join('\n') + '\n',
);
// Codex Desktop writes an empty rollout the moment a chat tab opens; it must not become a session.
writeFileSync(
  join(sessionsDir, 'rollout-draft.jsonl'),
  `${JSON.stringify({ type: 'session_meta', payload: { id: 'thread-draft', cwd: '/work/draft' } })}\n`,
);
// One thread, two rollout files (a resumed copy beside the original): the fresher file wins.
writeFileSync(
  join(sessionsDir, 'rollout-dup-old.jsonl'),
  [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread-dup', cwd: '/work/old', title: '旧副本标题' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧副本的提问' }] } }),
  ].join('\n') + '\n',
);
writeFileSync(
  join(sessionsDir, 'rollout-dup-new.jsonl'),
  [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread-dup', cwd: '/work/new' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '新副本的提问' }] } }),
  ].join('\n') + '\n',
);
utimesSync(join(sessionsDir, 'rollout-dup-old.jsonl'), new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'));
utimesSync(join(sessionsDir, 'rollout-dup-new.jsonl'), new Date('2026-10-02T00:00:00Z'), new Date('2026-10-02T00:00:00Z'));
// The CLI's own title index. Append-only: the most recent entry for one id wins.
writeFileSync(
  join(root, 'session_index.jsonl'),
  [
    JSON.stringify({ id: 'thread-big', thread_name: '旧标题', updated_at: '2026-10-29T00:00:00Z' }),
    JSON.stringify({ id: 'thread-big', thread_name: '索引标题 thread-big', updated_at: '2026-10-30T00:00:00Z' }),
    '', // half-written tail line from the writing process must be tolerated
  ].join('\n'),
);

const {
  CodexEngine,
  codexDaemonSocketPath,
  connectUnixWebSocket,
  codexDaemonStale,
  isAppServerStdioArgs,
  maybeInjectYoloParams,
  readCodexThreadHistory,
  scanCodexRollouts,
  codexCatalogFromDebugModels,
  codexSetupSteps,
  formatCodexModelName,
  formatCodexSetup,
  inspectCodexCredentials,
  probeCodexAgent,
  normalizeCodexMode,
} = await import('../dist/engines/codex/index.js');
const { engineOfSession, sessionEngineMatches, ENGINE_IDS, ENGINE_ALIASES } = await import('../dist/engines/catalog.js');
const { normalizeAcpToolCall } = await import('../dist/engines/acp/client.js');

assert.ok(ENGINE_IDS.includes('codex'), 'ENGINE_IDS includes codex');
assert.equal(ENGINE_ALIASES['codex-cli'], 'codex');
assert.equal(engineOfSession('codex:abc-123'), 'codex');
assert.equal(sessionEngineMatches('codex', 'codex:abc-123'), true);
assert.equal(sessionEngineMatches('claude', 'codex:abc-123'), false);
assert.equal(normalizeCodexMode('plan'), 'read-only');
assert.equal(normalizeCodexMode('full'), 'agent-full-access');
assert.equal(normalizeCodexMode('workspace-write'), 'workspace-write');
assert.match(codexSetupSteps('auth', 'darwin')[0].command, /codex login/);
assert.match(codexSetupSteps('binary', 'win32')[0].command, /npm install -g @openai\/codex/);
assert.match(formatCodexSetup({ detail: '未登录', setupSteps: codexSetupSteps('auth') }), /codex login/);

const emptyEnv = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  CODEX_HOME: join(root, 'empty-codex'),
  CODEX_API_KEY: '',
  OPENAI_API_KEY: '',
};
mkdirSync(emptyEnv.CODEX_HOME, { recursive: true });
assert.equal(inspectCodexCredentials({ env: emptyEnv }).authenticated, false);
writeFileSync(
  join(emptyEnv.CODEX_HOME, 'auth.json'),
  JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'secret-token', refresh_token: 'secret-refresh' } }),
);
const loggedIn = inspectCodexCredentials({ env: emptyEnv });
assert.equal(loggedIn.authenticated, true);
assert.equal(loggedIn.kind, 'account');
assert.equal(JSON.stringify(loggedIn).includes('secret-token'), false, 'probe must not echo tokens');
writeFileSync(
  join(emptyEnv.CODEX_HOME, 'auth.json'),
  JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'id-secret-token' } }),
);
const idOnly = inspectCodexCredentials({ env: emptyEnv });
assert.equal(idOnly.authenticated, true);
assert.equal(idOnly.kind, 'account');
assert.equal(JSON.stringify(idOnly).includes('id-secret-token'), false, 'probe must not echo id tokens');
writeFileSync(join(emptyEnv.CODEX_HOME, 'auth.json'), JSON.stringify({ openai_api_key: 'sk-file-secret' }));
const apiFile = inspectCodexCredentials({ env: emptyEnv });
assert.equal(apiFile.authenticated, true);
assert.equal(apiFile.kind, 'api_key');
assert.equal(JSON.stringify(apiFile).includes('sk-file-secret'), false, 'probe must not echo api keys');
writeFileSync(join(emptyEnv.CODEX_HOME, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-1' } }));
assert.equal(inspectCodexCredentials({ env: emptyEnv }).authenticated, false);
assert.equal(
  inspectCodexCredentials({ env: { ...emptyEnv, CODEX_API_KEY: 'sk-test' } }).kind,
  'api_key',
);

const missingBin = probeCodexAgent({
  bin: join(root, 'no-such-codex'),
  env: { ...emptyEnv, CODEX_API_KEY: '', OPENAI_API_KEY: '' },
});
assert.equal(missingBin.online, false);
assert.ok(missingBin.problem === 'binary' || missingBin.problem === 'adapter');
assert.ok(Array.isArray(missingBin.setupSteps) && missingBin.setupSteps.length > 0);

const rows = scanCodexRollouts(join(root, 'sessions'));
assert.equal(rows.length, 4);
assert.equal(new Set(rows.map((row) => row.sessionId)).size, 4, 'one row per thread id, resumed copies deduped');
const hist = rows.find((row) => row.sessionId === 'thread-hist');
assert.ok(hist, 'the rollout with a payload title is discovered');
assert.equal(hist.cwd, '/work/codex');
assert.equal(hist.title, '历史线程');
assert.ok(
  !rows.some((row) => row.sessionId === 'thread-draft'),
  'an empty Codex Desktop draft rollout is never offered as a session',
);
const dup = rows.find((row) => row.sessionId === 'thread-dup');
assert.ok(dup, 'a thread with two rollout files is discovered once');
assert.equal(dup.cwd, '/work/new', 'the fresher rollout file wins for a duplicated thread');
const big = rows.find((row) => row.sessionId === 'thread-big');
assert.ok(big, 'a rollout whose session_meta line exceeds the old 16 KB head window is still discovered');
assert.equal(big.title, '索引标题 thread-big', 'the session index title wins over the rollout payload');
const plain = rows.find((row) => row.sessionId === 'thread-plain');
assert.ok(plain, 'a rollout without any index entry is still discovered');
assert.equal(
  plain.title,
  '这是一个没有索引标题的会话',
  'the first real user prompt becomes the title when Codex wrote no thread name',
);

assert.equal(normalizeAcpToolCall({ name: 'apply_patch', rawInput: { path: 'a.ts' } }).name, 'edit');
assert.equal(
  normalizeAcpToolCall({ _meta: { codex: { toolName: 'shell_command' } }, rawInput: { command: 'ls' } }).name,
  'bash',
);

const rpc = [];
let promptId;
let compactCalls = 0;
function mockSpawn() {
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
  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      rpc.push(msg);
      const send = (out) => proc.stdout.write(`${JSON.stringify(out)}\n`);
      if (msg.id === 9001 && msg.method === undefined) {
        send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
        continue;
      }
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
        continue;
      }
      if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'thread-1',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gpt-6.2-astra',
                options: [
                  { value: 'gpt-5.4', name: 'GPT-5.4' },
                  { value: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
                  { value: 'reject-me', name: 'Reject' },
                ],
              },
              {
                id: 'reasoning_effort',
                options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
              },
              { id: 'fast-mode', type: 'select', currentValue: 'off' },
            ],
          },
        });
        continue;
      }
      if (msg.method === 'session/load') {
        // A recycled adapter answers the reload the real one does: same session id, same options.
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: msg.params.sessionId,
            configOptions: [
              {
                id: 'model',
                currentValue: 'gpt-6.2-astra',
                options: [
                  { value: 'gpt-5.4', name: 'GPT-5.4' },
                  { value: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
                  { value: 'reject-me', name: 'Reject' },
                ],
              },
              {
                id: 'reasoning_effort',
                options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
              },
              { id: 'fast-mode', type: 'select', currentValue: 'off' },
            ],
          },
        });
        continue;
      }
      if (msg.method === 'session/set_config_option') {
        if (msg.params?.configId === 'model' && msg.params?.value === 'reject-me') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown model' } });
          continue;
        }
        if (msg.params?.configId === 'fast-mode' && msg.params?.value === false) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'rejected speed' } });
          continue;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        continue;
      }
      if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        continue;
      }
      if (msg.method === 'session/prompt') {
        const text = msg.params.prompt?.find((block) => block.type === 'text')?.text ?? '';
        if (text.includes('/compact')) {
          compactCalls += 1;
          if (compactCalls === 1) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' },
              },
            });
          }
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          continue;
        }
        promptId = msg.id;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Codex 已收到' } },
          },
        });
        send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'session/request_permission',
          params: {
            sessionId: msg.params.sessionId,
            toolCall: {
              toolCallId: 'call-1',
              name: 'shell_command',
              title: 'run tests',
              kind: 'execute',
              rawInput: { command: 'npm test' },
            },
          },
        });
      }
    }
  });
  return proc;
}

const approvals = [];
const events = [];
const testEnv = {
  ...emptyEnv,
  FEISHU_CHANNEL_DIR: join(root, 'state'),
  CODEX_API_KEY: 'sk-test',
};
const engine = new CodexEngine({
  log: { info() {}, warn() {}, debug() {}, error() {} },
  env: testEnv,
  historyRoot: join(root, 'sessions'),
  probe: () => ({ online: true, installed: true, authenticated: true }),
  getConfig: () => ({ approvalMode: 'manual', defaultWorkspace: root, codexMaxLiveSessions: 2 }),
  emitStream: () => {},
  emitSessionEvent: (_session, event) => events.push(event),
  requestApproval: async (req) => {
    approvals.push(req);
    return 'allowed-once';
  },
  spawnImpl: mockSpawn,
});

const listed = await engine.projections();
assert.ok(
  listed.some((row) => row.sessionId === 'codex:thread-hist' && String(row.title).includes('历史线程')),
  'imports a Codex rollout as a resumable session',
);
assert.ok(
  listed.some((row) => row.sessionId === 'codex:thread-big' && String(row.title).startsWith('索引标题 thread-big')),
  'imports rollouts with oversized session_meta lines and their index titles',
);
const titleSnapshots = await engine.readTitleSnapshots(['codex:thread-big', 'codex:thread-plain', 'codex:missing']);
assert.equal(titleSnapshots.length, 2, 'snapshots are returned only for known sessions');
assert.ok(String(titleSnapshots[0].value.title.title).startsWith('索引标题 thread-big'));
assert.ok(String(titleSnapshots[1].value.title.title).startsWith('这是一个没有索引标题的会话'));
// A session whose rollout file disappeared (deleted or archived by Codex) leaves the list.
rmSync(join(sessionsDir, 'rollout-dup-new.jsonl'));
rmSync(join(sessionsDir, 'rollout-dup-old.jsonl'));
engine.historyScannedAt = 0;
const afterGone = await engine.projections();
assert.ok(
  !afterGone.some((row) => row.sessionId === 'codex:thread-dup'),
  'an imported session whose rollout vanished is pruned instead of failing to resume later',
);

const blocked = new CodexEngine({
  log: { info() {}, warn() {}, debug() {}, error() {} },
  env: testEnv,
  probe: () => ({
    online: true,
    authenticated: false,
    detail: '未登录',
    setupSteps: codexSetupSteps('auth'),
  }),
  getConfig: () => ({ defaultWorkspace: root }),
  emitStream: () => {},
  emitSessionEvent: () => {},
  spawnImpl: () => {
    throw new Error('unauthenticated codex must not spawn');
  },
});
const notice = await blocked.prompt({ text: 'hello codex' });
assert.equal(notice.status, 'occupied');
assert.match(notice.replyText, /codex login/);
blocked.dispose();

const coldCatalog = await engine.fetchModelCatalog();
assert.equal(coldCatalog.default.model, 'default');
assert.equal(
  coldCatalog.groups[0].models.some((model) => model.id === 'gpt-5.4'),
  false,
  'does not invent gpt-5.4 before the adapter reports a catalog',
);

// `codex debug models` is the same catalog the adapter publishes on a handshake. Reading it lets a
// model added to Codex config show up in `/model` without waiting for the next session.
assert.equal(formatCodexModelName('GPT-6.2-Sol'), 'GPT-6.2 Sol');
assert.equal(formatCodexModelName('6.2 Sol', 'gpt-6.2-sol'), 'GPT-6.2 Sol');
assert.equal(formatCodexModelName('Coder 3 · routing group'), 'Coder 3 · routing group');
const parsedCatalog = codexCatalogFromDebugModels({
  models: [
    {
      slug: 'gpt-6.2-sol',
      display_name: 'GPT-6.2-Sol',
      description: 'Fast model',
      additional_speed_tiers: ['fast'],
      priority: 2,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      visibility: 'list',
    },
    {
      slug: 'gpt-6.2-astra',
      display_name: 'GPT-6.2-Astra',
      priority: 1,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
      visibility: 'list',
    },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide' },
  ],
});
assert.deepEqual(
  parsedCatalog.models.map((model) => model.id),
  ['gpt-6.2-sol', 'gpt-6.2-astra'],
  'hidden internal models are left out, exactly like app-server model/list',
);
assert.equal(parsedCatalog.models[0].name, 'GPT-6.2 Sol');
assert.equal(parsedCatalog.models[0].fast.supported, true);
assert.equal(parsedCatalog.models[1].fast, undefined);
assert.equal(parsedCatalog.models[1].isDefault, true);
assert.deepEqual(
  parsedCatalog.models[0].reasoning.efforts.map((effort) => effort.id),
  ['low', 'medium', 'high'],
);
assert.equal(parsedCatalog.models[0].reasoning.defaultEffort, 'medium');
assert.equal(
  parsedCatalog.models[1].reasoning.defaultEffort,
  'high',
  'a model without medium falls back the way enrichCodexModel does',
);

const cliStateDir = join(root, 'state-cli');
const cliEngine = new CodexEngine({
  log: { info() {}, warn() {}, debug() {}, error() {} },
  env: { ...testEnv, FEISHU_CHANNEL_DIR: cliStateDir },
  probe: () => ({ online: true, installed: true, authenticated: true }),
  getConfig: () => ({ defaultWorkspace: root }),
  emitStream: () => {},
  emitSessionEvent: () => {},
  spawnImpl: mockSpawn,
  modelCatalogRunner: async () => ({
    models: [
      {
        slug: 'gpt-6.2-sol',
        display_name: 'GPT-6.2-Sol',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      },
      { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide' },
    ],
  }),
});
// The recycle is the point: a live adapter caches its catalog at app-server boot, so a changed list
// must come with a client recycle or the next handshake re-ingests the stale one.
let cliRecycles = 0;
const realRecycle = cliEngine.recycleClients.bind(cliEngine);
cliEngine.recycleClients = () => {
  cliRecycles += 1;
  return realRecycle();
};
const cliCatalog = await cliEngine.fetchModelCatalog();
assert.deepEqual(
  cliCatalog.groups[0].models.map((model) => model.id),
  ['gpt-6.2-sol'],
  'fetchModelCatalog reads the CLI catalog before answering, so a new model is visible on this open',
);
assert.equal(cliCatalog.default.model, 'gpt-6.2-sol');
assert.equal(cliCatalog.recommendedModel, 'gpt-6.2-sol');
assert.equal(cliRecycles, 1, 'a changed catalog recycles the live ACP clients with it');
await cliEngine.fetchModelCatalog();
assert.equal(cliRecycles, 1, 'an unchanged catalog within the throttle window recycles nothing');
const persistedCli = JSON.parse(readFileSync(join(cliStateDir, 'codex-sessions.json'), 'utf8'));
assert.ok(
  persistedCli.models.some((model) => model.id === 'gpt-6.2-sol'),
  'the refreshed catalog is persisted, so a restart does not fall back to the stale list',
);
cliEngine.dispose();

const created = await engine.create({ cwd: root, title: 'Codex 会话' });
assert.match(created.sessionId, /^codex:/);
const turn = await (await engine.prompt({ sessionId: created.sessionId, text: '请跑一下测试' })).done;
assert.equal(turn.status, 'completed');
assert.match(turn.replyText, /Codex 已收到/);
assert.equal(approvals.length, 1);
assert.equal(approvals[0].sessionId, created.sessionId);
assert.equal(approvals[0].toolName, 'bash');
assert.equal(events.some((event) => event.type === 'turn/start' && event.data?.engine === 'codex'), true);

const fastSelection = await engine.selectModel(created.sessionId, { model: 'gpt-5.4', reasoningEffort: 'high', fast: true });
assert.equal(fastSelection.selected.fast, 'on');
const fastRecord = engine.sessions.get(created.sessionId);
engine.ingestConfigOptions([{ id: 'fast-mode', type: 'boolean', currentValue: true }], fastRecord);
const rejectedFast = await engine.selectModel(created.sessionId, { model: 'gpt-5.4', fast: 'off' });
assert.ok(rpc.some((msg) => msg.params?.configId === 'fast-mode' && msg.params?.value === false));
assert.equal(rejectedFast.selected.fast, 'on', 'a rejected Fast switch leaves the effective selection unchanged');
await engine.selectMode(created.sessionId, 'read-only');
assert.equal(engine.sessions.get(created.sessionId).fastMode, 'on');
await engine.selectModel(created.sessionId, { model: 'not-listed' });
await engine.selectModel(created.sessionId, { model: 'reject-me' });
assert.equal(engine.sessions.get(created.sessionId).model, 'gpt-5.4');
assert.equal(
  rpc.some((msg) => msg.method === 'session/set_config_option' && msg.params?.value === 'not-listed'),
  false,
);
assert.equal(engine.sessions.get(created.sessionId).mode, 'read-only');
assert.ok(
  rpc.some(
    (msg) =>
      msg.method === 'session/set_config_option' &&
      msg.params?.configId === 'model' &&
      msg.params?.value === 'gpt-5.4',
  ),
);
assert.ok(
  rpc.some(
    (msg) =>
      msg.method === 'session/set_config_option' &&
      msg.params?.configId === 'reasoning_effort' &&
      msg.params?.value === 'high',
  ),
);
assert.ok(
  rpc.some(
    (msg) =>
      msg.method === 'session/set_config_option' && msg.params?.configId === 'mode' && msg.params?.value === 'read-only',
  ),
);
assert.ok(
  rpc.some(
    (msg) =>
      msg.method === 'session/set_config_option' &&
      msg.params?.configId === 'fast-mode' &&
      msg.params?.value === 'on',
  ),
);

// A recycled adapter must never fast-path as "same boot": the next prompt re-opens the session
// (session/load) instead of prompting an adapter that never loaded it — the failure loop behind
// "Task failed" after a YOLO toggle or a catalog-refresh recycle.
const loadsBeforeRecycle = rpc.filter((msg) => msg.method === 'session/load').length;
engine.recycleClients();
const rpcAfterRecycle = rpc.length;
const nextModel = 'gpt-6.2-astra';
const coldSelection = await engine.selectModel(created.sessionId, { model: nextModel, fast: 'off' });
assert.equal(coldSelection.selected.model, nextModel, 'the picker immediately reports the model chosen after recycling');
assert.equal(coldSelection.selected.fast, 'off', 'the cold picker uses the chosen model’s catalog support');
const savedSession = JSON.parse(readFileSync(engine.file, 'utf8')).sessions[created.sessionId];
assert.equal(savedSession.fastMode, 'off');
assert.equal(savedSession.model, nextModel);
assert.equal(savedSession.pendingModel, nextModel, 'retain the choice for the next adapter boot');
assert.equal(rpc.length, rpcAfterRecycle, 'a cold selection does not start a new adapter');
const recycledTurn = await (await engine.prompt({ sessionId: created.sessionId, text: '回收之后再跑一轮' })).done;
const resumedRpc = rpc.slice(rpcAfterRecycle);
const loadAt = resumedRpc.findIndex((msg) => msg.method === 'session/load');
const applyAt = resumedRpc.findIndex(
  (msg) => msg.method === 'session/set_config_option' && msg.params.configId === 'model' && msg.params.value === nextModel,
);
const fastAt = resumedRpc.findIndex((msg) => msg.params?.configId === 'fast-mode' && msg.params.value === 'off');
const promptAt = resumedRpc.findIndex((msg) => msg.method === 'session/prompt');
assert.ok(
  loadAt >= 0 && loadAt < applyAt && applyAt < fastAt && fastAt < promptAt,
  'resume applies the displayed model and Fast setting in order before sending the next prompt',
);
assert.equal(engine.sessions.get(created.sessionId).pendingModel, undefined);
assert.equal(recycledTurn.status, 'completed', 'a prompt after a recycle still completes');
assert.equal(
  rpc.filter((msg) => msg.method === 'session/load').length,
  loadsBeforeRecycle + 1,
  'a prompt after a recycle reloads the adapter session instead of fast-pathing on a stale bootId',
);

// A child can exit on its own, leaving its client slot and the last handshake's ready flag behind.
const client = engine.liveClient(created.sessionId);
client.proc.kill();
const rpcAfterExit = rpc.length;
const afterExit = await engine.selectModel(created.sessionId, { model: 'gpt-5.4' });
assert.equal(afterExit.selected.model, 'gpt-5.4');
assert.equal(fastRecord.pendingModel, 'gpt-5.4');
assert.equal(afterExit.selected.fast, undefined, 'a dead child cannot advertise Fast on the newly picked model');
const sessionModelRow = async (model) =>
  (await engine.fetchModelCatalog(created.sessionId)).groups[0].models.find((row) => row.id === model);
assert.equal((await sessionModelRow('gpt-5.4')).fast, undefined);
assert.equal(rpc.length, rpcAfterExit, 'opening or changing the picker does not respawn a dead child');

// A live process is not enough either: initialize does not load the session into the new boot.
await client.ensureReady();
assert.notEqual(client.bootId, fastRecord.acpBootId);
const rpcAfterBoot = rpc.length;
assert.equal((await sessionModelRow('gpt-5.4')).fast, undefined, 'a new boot cannot reuse the old Fast capability');
const beforeLoad = await engine.selectModel(created.sessionId, { model: nextModel, fast: 'on' });
assert.equal(beforeLoad.selected.fast, 'on', 'report the cold choice, not the old boot’s off value');
assert.equal(fastRecord.pendingModel, nextModel);
assert.equal(rpc.length, rpcAfterBoot, 'no session RPC is sent before session/load');
// Even after load, a generation that did not return configOptions has no confirmed Fast control.
const originalLoad = client.sessionLoad.bind(client);
client.sessionLoad = async (params) => ({ sessionId: (await originalLoad(params)).sessionId });
await engine.ensureAdapterSession(fastRecord);
assert.equal(fastRecord.pendingModel, undefined);
assert.equal(fastRecord.acpBootId, client.bootId);
assert.ok(!rpc.slice(rpcAfterBoot).some((msg) => msg.params?.configId === 'fast-mode'), 'do not replay a stale Fast control');
assert.equal(engine.resolveSessionModelSummary(fastRecord).selObj.fast, 'on', 'no Fast report means catalog fallback');
client.sessionLoad = originalLoad;

const catalog = await engine.fetchModelCatalog();
assert.equal(catalog.groups[0].id, 'openai');
assert.ok(catalog.groups[0].models.some((model) => model.id === 'gpt-5.4'));
assert.equal(engine.modeCatalog().length, 4);

const session = engine.sessions.get(created.sessionId);
session.events = [{ type: 'user/message', text: 'keep me' }];
const compacted = await engine.compactSession(created.sessionId);
assert.ok(compacted?.shadowedSeqs?.length >= 1);
assert.deepEqual(engine.sessions.get(created.sessionId).events, []);

engine.sessions.get(created.sessionId).events = [{ type: 'user/message', text: 'keep me' }];
const missed = await engine.compactSession(created.sessionId);
assert.equal(missed, null);
assert.equal(engine.sessions.get(created.sessionId).events.length, 1);

const rewind = await engine.rewindSession(created.sessionId, { steps: 1 });
assert.equal(rewind.rewound, false);
assert.notEqual(engine.sessions.get(created.sessionId).archived, true);
assert.match(rewind.reason, /安全回退/);

const unsetCodex = {};
const chosenCodex = { reasoningEffort: 'xhigh', fastMode: 'on' };
for (const record of [unsetCodex, chosenCodex]) engine.ingestConfigOptions([
  {
    id: 'reasoning_effort',
    currentValue: 'xhigh',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
  },
  { id: 'fast-mode', currentValue: 'on', options: [{ value: 'on' }, { value: 'off' }] },
], record);
engine.settleNewSessionDefaults(unsetCodex);
assert.equal(unsetCodex.reasoningEffort, 'high');
assert.equal(unsetCodex.fastMode, 'off');
engine.settleNewSessionDefaults(chosenCodex);
assert.equal(chosenCodex.reasoningEffort, 'xhigh');
assert.equal(chosenCodex.fastMode, 'on');
engine.ingestConfigOptions([
  {
    id: 'reasoning_effort',
    currentValue: 'medium',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
  },
]);
const mediumCodex = {};
engine.settleNewSessionDefaults(mediumCodex);
assert.equal(mediumCodex.reasoningEffort, undefined);
assert.equal(mediumCodex.fastMode, undefined);

const codexRec = engine.sessions.get(created.sessionId);
engine.handleUpdate({
  sessionId: codexRec.adapterSessionId,
  update: { sessionUpdate: 'usage_update', used: 54_400, size: 272_000 },
});
const codexTotals = engine.sessionTotals(created.sessionId);
assert.equal(codexTotals?.contextTokens, 54_400, 'Codex sessionTotals reports measured contextTokens for reply footer');
assert.equal(codexTotals?.contextWindow, 272_000);
await engine.rename(created.sessionId, '重命名后的 Codex 会话');
assert.ok(
  events.some((e) => e.type === 'session/title' && e.data?.title === '重命名后的 Codex 会话' && e.data?.source === 'manual'),
  'Codex rename emits manual session/title event',
);

// Verify Codex fallback-prompt title -> AI model title upgrade, session_index.jsonl enrichment, and guardian subagent filtering
{
  const titleSandbox = join(root, 'codex-title-check');
  const titleSessDir = join(titleSandbox, 'sessions', '2026', '11', '01');
  mkdirSync(titleSessDir, { recursive: true });
  writeFileSync(
    join(titleSandbox, 'session_index.jsonl'),
    `${JSON.stringify({ id: 'thread-idx-1', thread_name: '从索引读取的真实标题' })}\n`,
  );
  writeFileSync(
    join(titleSessDir, 'rollout-idx.jsonl'),
    `${JSON.stringify({ type: 'session_meta', payload: { id: 'thread-idx-1', cwd: '/work/codex' } })}\n`,
  );
  writeFileSync(
    join(titleSessDir, 'rollout-guardian.jsonl'),
    `${JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'thread-guardian-1',
        cwd: '/work/codex',
        thread_source: 'guardian_review',
        source: '{"subagent":{"other":"guardian"}}',
      },
    })}\n`,
  );
  const idxRows = scanCodexRollouts(join(titleSandbox, 'sessions'), {
    env: { ...testEnv, CODEX_HOME: titleSandbox },
  });
  assert.equal(idxRows.length, 1, 'filters out guardian_review subagent rollouts');
  assert.equal(idxRows[0].sessionId, 'thread-idx-1');
  assert.equal(idxRows[0].title, '从索引读取的真实标题', 'reads AI title from session_index.jsonl');

  // Verify two-stage Codex title: first prompt echo fallback is upgraded when AI title arrives
  const twoStage = await engine.create({ cwd: root });
  const twoRec = engine.sessions.get(twoStage.sessionId);
  twoRec.adapterSessionId = 'thread-twostage';
  twoRec._firstPromptHead = '帮我排查网关连接超时的原因';
  engine.rawToPublicId.set('thread-twostage', twoStage.sessionId);
  engine.handleUpdate({
    sessionId: 'thread-twostage',
    update: {
      sessionUpdate: 'session_info_update',
      title: '帮我排查网关连接超时的原因\n\n<system-reminder>\n当前对话运行在飞书渠道\n</system-reminder>',
    },
  });
  assert.equal(twoRec.title, '帮我排查网关连接超时的原因', 'strips system-reminder from prompt fallback');
  assert.equal(twoRec.titleSource, 'fallback');
  engine.handleUpdate({
    sessionId: 'thread-twostage',
    update: { sessionUpdate: 'session_info_update', title: '排查网关连接超时' },
  });
  assert.equal(twoRec.title, '排查网关连接超时', 'AI-generated title upgrades earlier prompt-echo fallback');
  assert.equal(twoRec.titleSource, 'model');
}

// ── YOLO (`codexYolo`) ──────────────────────────────────────────────────────────────
{
  const yoloRoot = mkdtempSync(join(tmpdir(), 'codex-yolo-'));
  mkdirSync(join(yoloRoot, 'state'), { recursive: true });
  const fakeBin = join(yoloRoot, "it's codex");
  writeFileSync(fakeBin, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  let yoloOn = true;
  const yolo = new CodexEngine({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    env: { ...emptyEnv, FEISHU_CHANNEL_DIR: join(yoloRoot, 'state') },
    probe: () => ({ online: true, installed: true, authenticated: true }),
    getConfig: () => ({ codexBin: fakeBin, codexYolo: yoloOn }),
    spawnImpl: mockSpawn,
  });

  if (process.platform === 'win32') {
    assert.ok(yolo.yoloUnavailableReason(), 'Windows reports YOLO as unavailable instead of writing a sh shim');
  } else {
    assert.equal(yolo.yoloUnavailableReason(), '', 'YOLO applies when a codex binary resolves');
    const spec = yolo.launchSpec();
    assert.notEqual(spec.env.CODEX_PATH, fakeBin, 'CODEX_PATH points at the shim while YOLO is on');
    const { readFileSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    assert.ok(readFileSync(spec.env.CODEX_PATH, 'utf8').includes("'\\''"), 'a quote in the path is shell-escaped');
    // The shim runs the real binary, adding the override only to app-server
    assert.equal(
      execFileSync(spec.env.CODEX_PATH, ['app-server', '--x'], { encoding: 'utf8' }).trim(),
      'app-server -c approvals_reviewer=user --x',
    );
    assert.equal(execFileSync(spec.env.CODEX_PATH, ['login'], { encoding: 'utf8' }).trim(), 'login');
    yoloOn = false;
    assert.equal(yolo.launchSpec().env.CODEX_PATH, fakeBin, 'turning YOLO off spawns the real binary');
  }

  // A toggle recycles idle clients at once and leaves a running answer alone until it settles
  const disposed = [];
  const busyRecord = { acpReady: true };
  yolo.sessions.set('busy', busyRecord);
  yolo.clients.set('idle', { client: { dispose: () => disposed.push('idle') } });
  yolo.clients.set('busy', { client: { dispose: () => disposed.push('busy') } });
  yolo.activeTurns.set('busy', {});
  assert.equal(yolo.recycleClients(), 1, 'only the idle client is recycled now');
  assert.deepEqual(disposed, ['idle']);
  assert.ok(yolo.clients.has('busy'), 'the busy client keeps answering');
  assert.equal(busyRecord.acpReady, true);
  yolo.activeTurns.delete('busy');
  yolo.onTurnSettled('busy', {});
  assert.deepEqual(disposed, ['idle', 'busy'], 'the busy client is recycled when its turn settles');
  assert.ok(!yolo.clients.has('busy'));
  assert.equal(busyRecord.acpReady, false, 'a deferred recycle marks the session cold only after the turn settles');
  yolo.onTurnSettled('busy', {});
  assert.equal(disposed.length, 2, 'a later turn does not recycle again');
  rmSync(yoloRoot, { recursive: true, force: true });
}

// --- codex-acp 2.12: standard subagent sessions, permission profiles, the live model ---------------
{
  const { normalizeCodexMode } = await import('../dist/engines/codex/models.js');
  assert.equal(normalizeCodexMode('permission-profile:Reviewer'), 'permission-profile:Reviewer', 'a profile id is kept as the user wrote it');
  assert.equal(normalizeCodexMode('permission-profile:'), 'agent', 'an empty profile id is not a mode');
  assert.equal(normalizeCodexMode('yolo'), 'agent-full-access');

  const subRoot = mkdtempSync(join(tmpdir(), 'codex-sub-'));
  const subEvents = [];
  const sub = new CodexEngine({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    env: { ...testEnv, FEISHU_CHANNEL_DIR: join(subRoot, 'state') },
    probe: () => ({ online: true, installed: true, authenticated: true }),
    getConfig: () => ({ defaultWorkspace: subRoot }),
    emitStream: () => {},
    emitSessionEvent: (_s, event) => subEvents.push(event),
    spawnImpl: mockSpawn,
  });
  // The client declares the standard subagent contract and no AIR meta
  const built = sub.buildClient('codex:probe', subRoot);
  assert.deepEqual(built.customClientCapabilities.subagents, {}, 'standard subagent sessions are declared');
  assert.equal(built.customClientCapabilities._meta, undefined, 'no AIR declaration: it would change the tool wire');
  sub.clients.delete('codex:probe');

  // A session whose adapter reported config.toml's model and a user-defined permission profile
  const { sessionId } = await sub.create({ cwd: subRoot });
  const record = sub.sessions.get(sessionId);
  record.adapterSessionId = 'root-1';
  sub.rawToPublicId.set('root-1', sessionId);
  sub.ingestConfigOptions(
    [
      { id: 'model', currentValue: 'gpt-6.1-terra', options: [{ value: 'gpt-6.2-sol' }, { value: 'gpt-6.1-terra' }] },
      {
        id: 'mode',
        currentValue: 'agent',
        options: [
          { name: 'Sandbox Modes', options: [{ value: 'read-only' }, { value: 'agent' }] },
          { name: 'Permission Profiles', options: [{ value: 'permission-profile:reviewer', name: 'reviewer', description: '只读审查' }] },
        ],
      },
    ],
    record,
  );
  assert.equal(record.liveModel, 'gpt-6.1-terra');
  assert.equal(sub.resolveSessionModelSummary(record).modelId, 'gpt-6.1-terra', "the card names config.toml's model, not the first in the list");
  const modes = sub.modeCatalog();
  assert.ok(modes.some((m) => m.id === 'agent'), 'built-in modes stay');
  const profile = modes.find((m) => m.id === 'permission-profile:reviewer');
  assert.ok(profile, 'a profile from config.toml becomes a mode');
  assert.match(profile.name, /reviewer/);
  assert.equal(profile.description, '只读审查');
  assert.equal(sub.launchSpec('permission-profile:reviewer').env.INITIAL_AGENT_MODE, 'permission-profile:reviewer', 'a chosen profile reaches the adapter');
  assert.ok(sub.persistedState().profileModes.length === 1, 'profiles survive a restart');
  {
    // The reply card's header names the profile the session runs under
    const { sessionModeOf } = await import('../dist/channels/feishu/bridge/session/mode.js');
    const { contextElement } = await import('../dist/channels/feishu/cards/stream/context.js');
    await sub.selectMode(sessionId, 'permission-profile:reviewer');
    const hub = { engines: new Map([['codex', sub]]) };
    assert.equal(sessionModeOf(hub, sessionId), 'permission-profile:reviewer');
    assert.ok(
      JSON.stringify(contextElement({ workspace: 'repo', sessionId, mode: sessionModeOf(hub, sessionId) })).includes('权限 · reviewer</text_tag>'),
      'the header tags the permission profile',
    );
    await sub.selectMode(sessionId, 'agent');
    assert.equal(sessionModeOf(hub, sessionId), undefined, 'the default mode carries no tag');
  }

  // A live turn: the child session's updates route to the root's turn as one subagent row
  const active = {
    turnId: 't1', step: 1, attemptId: 'a1', fullText: '', stepText: '', aborted: false,
    abortController: new AbortController(), hadToolCalls: false, touchedFiles: new Set(),
  };
  sub.activeTurns.set(sessionId, active);
  const child = 'root-1:subagent:kid-1';
  const send = (sid, update) => sub.handleUpdate({ sessionId: sid, update }, sessionId);
  send('root-1', { sessionUpdate: 'subagent_update', sessionId: child, capabilities: {}, title: 'Readme' });
  send('root-1', { sessionUpdate: 'subagent_update', sessionId: child, state: { state: 'running' } });
  send(child, { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'child-model', options: [{ value: 'child-model' }] }] });
  send(child, { sessionUpdate: 'usage_update', used: 999999, size: 1 });
  send(child, { sessionUpdate: 'tool_call', toolCallId: 'exec-1', name: 'exec_command', kind: 'read', title: 'Read README.md', status: 'in_progress' });
  send(child, { sessionUpdate: 'tool_call_update', toolCallId: 'exec-1', status: 'completed', _meta: { terminal_output_delta: { data: '# demo\n' } } });
  send(child, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '内容是 ' } });
  send(child, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '# demo' } });
  send('root-1', { sessionUpdate: 'subagent_update', sessionId: child, state: { state: 'idle', stopReason: 'end_turn' } });

  const rowId = `codex-subagent:${child}`;
  const rowCalls = subEvents.filter((e) => e.type === 'tool/call' && e.data.callId === rowId);
  assert.equal(rowCalls[0]?.data.name, 'subagent', 'the child opens one subagent row');
  assert.equal(rowCalls.at(-1)?.data.arguments.description, 'Readme', 'titled after the child');
  const progress = subEvents.filter((e) => e.type === 'tool/progress' && e.data.callId === rowId).map((e) => e.data.delta).join('');
  assert.equal(progress, '内容是 # demo', "the child's message streams into its row, not the answer");
  assert.equal(active.fullText, '', 'nothing of the child leaks into the parent answer');
  const childTool = subEvents.find((e) => e.type === 'tool/call' && e.data.callId === 'exec-1');
  assert.ok(childTool, "the child's tool call is shown");
  assert.equal(sub.knownToolCalls.has('exec-1'), false, 'and settled');
  const rowResult = subEvents.find((e) => e.type === 'tool/result' && e.data.callId === rowId);
  assert.ok(rowResult, 'the row settles when the child goes idle');
  assert.equal(rowResult.data.error, false);
  assert.equal(rowResult.data.message.content[0].text, '内容是 # demo', 'with the report as its result');
  assert.equal(record.liveModel, 'gpt-6.1-terra', "a child's config does not overwrite the parent's model");
  assert.notEqual(record.contextUsedTokens, 999999, "a child's usage is not the parent's context");
  assert.equal(sub.resolvePublicId(child), sessionId, 'a child id resolves to its root session');

  // A child still running when the turn ends is closed with it, never left spinning
  send('root-1', { sessionUpdate: 'subagent_update', sessionId: 'root-1:subagent:kid-2', title: 'Slow' });
  await sub.afterPromptResult(record, active, {}, { id: sessionId });
  assert.ok(subEvents.some((e) => e.type === 'tool/result' && e.data.callId === 'codex-subagent:root-1:subagent:kid-2'));
  sub.onTurnSettled(sessionId, active);
  assert.equal(sub.subagents.has(sessionId), false, 'the registry is per turn');
  sub.activeTurns.delete(sessionId);

  // A lost child (observability gone) settles as failed
  sub.activeTurns.set(sessionId, active);
  send('root-1', { sessionUpdate: 'subagent_update', sessionId: 'root-1:subagent:kid-3', title: 'Lost' });
  send('root-1', { sessionUpdate: 'subagent_update', sessionId: 'root-1:subagent:kid-3', state: { state: 'unknown' } });
  assert.equal(subEvents.find((e) => e.type === 'tool/result' && e.data.callId === 'codex-subagent:root-1:subagent:kid-3')?.data.error, true);
  sub.activeTurns.delete(sessionId);
  sub.dispose();
  rmSync(subRoot, { recursive: true, force: true });
}

// ── Shared daemon bridge & local history summary ─────────────────────────────────────
{
  assert.equal(isAppServerStdioArgs(['app-server']), true);
  assert.equal(isAppServerStdioArgs(['app-server', '--analytics-default-enabled']), true);
  assert.equal(isAppServerStdioArgs(['-c', 'features.code_mode_host=true', 'app-server', '--analytics-default-enabled']), true);
  assert.equal(isAppServerStdioArgs(['app-server', '--print-startup-config', '--startup-client-info', '{}']), false);
  assert.equal(isAppServerStdioArgs(['app-server', '--listen', 'unix://']), false);
  assert.equal(isAppServerStdioArgs(['app-server', 'daemon', 'start']), false);
  assert.equal(isAppServerStdioArgs(['-c', 'foo=bar', 'app-server', 'proxy']), false);
  assert.equal(isAppServerStdioArgs(['app-server', 'proxy']), false);
  assert.equal(isAppServerStdioArgs(['login']), false);
  assert.ok(codexDaemonSocketPath('/tmp/cx').endsWith('app-server-control.sock'));

  // A daemon older than the CLI is not shared: its model catalog lacks newer models
  assert.equal(codexDaemonStale({ version: '0.158.0-alpha.2.1', cliVersion: '0.177.4' }), true);
  assert.equal(codexDaemonStale({ version: '0.177.4', cliVersion: '0.177.4' }), false);
  assert.equal(codexDaemonStale({ version: '0.178.0', cliVersion: '0.177.4' }), false);
  assert.equal(codexDaemonStale({ version: undefined, cliVersion: '0.177.4' }), false, 'unknown is not stale');

  // The private fallback must not hand codex a non-blocking stdout: with a slow reader, codex's writes
  // failed with EAGAIN and the turn streamed nothing. 4 MB through a reader that waits 1.5 s.
  if (process.platform !== 'win32') {
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const fbRoot = mkdtempSync(join(tmpdir(), 'codex-fallback-'));
    const fake = join(fbRoot, 'codex');
    writeFileSync(fake, [
      '#!/usr/bin/env python3',
      'import os, sys',
      'chunk = ("x" * 1000 + "\\n").encode()',
      'try:',
      '    for _ in range(4000): os.write(1, chunk)',
      'except BlockingIOError:',
      '    sys.exit(3)',
      '',
    ].join('\n'), { mode: 0o755 });
    const bridge = fileURLToPath(new URL('../dist/engines/codex/daemon-bridge.js', import.meta.url));
    const child = spawn(process.execPath, [bridge, 'app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, CODEX_BRIDGE_REAL_BIN: fake, CODEX_HOME: join(fbRoot, 'home') },
    });
    let got = 0;
    child.stdout.pause();
    setTimeout(() => {
      child.stdout.on('data', (d) => (got += d.length));
      child.stdout.resume();
    }, 1_500);
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, 'codex never hit EAGAIN writing to the bridge');
    assert.equal(got, 4_004_000, 'every byte reached the adapter');
    rmSync(fbRoot, { recursive: true, force: true });
  }

  const startReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/start', params: { cwd: '/tmp' } });
  const injected = JSON.parse(maybeInjectYoloParams(startReq, true));
  assert.equal(injected.params.approvalsReviewer, 'user', 'YOLO injects approvalsReviewer on thread/start');
  assert.equal(maybeInjectYoloParams(startReq, false), startReq, 'no-op when YOLO is off');
  const otherReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/list', params: {} });
  assert.equal(maybeInjectYoloParams(otherReq, true), otherReq, 'non-thread-start/resume requests untouched');

  if (process.platform !== 'win32') {
    const { createServer } = await import('node:http');
    const { createHash } = await import('node:crypto');
    const wsRoot = mkdtempSync(join(tmpdir(), 'codex-ws-'));
    const sock = join(wsRoot, 'daemon.sock');
    const server = createServer();
    const serverSockets = new Set();
    server.on('upgrade', (req, socket) => {
      serverSockets.add(socket);
      socket.on('close', () => serverSockets.delete(socket));
      const key = req.headers['sec-websocket-key'];
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 6) {
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          }
          if (buf.length < off + 4 + len) return;
          const mask = buf.subarray(off, off + 4);
          const payload = Buffer.alloc(len);
          for (let i = 0; i < len; i += 1) payload[i] = buf[off + 4 + i] ^ mask[i & 3];
          buf = buf.subarray(off + 4 + len);
          // Echo back unmasked text frame
          const hdr =
            len < 126
              ? Buffer.from([0x81, len])
              : Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]);
          socket.write(Buffer.concat([hdr, payload]));
        }
      });
    });
    await new Promise((resolve) => server.listen(sock, resolve));
    try {
      const ws = await connectUnixWebSocket(sock, '/rpc');
      const received = [];
      const gotBoth = new Promise((resolve) => {
        ws.onMessage((text) => {
          received.push(text);
          if (received.length === 2) resolve();
        });
      });
      const bigMsg = JSON.stringify({ ok: true, pad: 'a'.repeat(300) });
      ws.send('{"ping":1}');
      ws.send(bigMsg);
      await gotBoth;
      assert.deepEqual(received, ['{"ping":1}', bigMsg], 'Unix WebSocket client frames short and >126-byte messages');
      ws.close();
    } finally {
      for (const s of serverSockets) s.destroy();
      server.close();
      rmSync(wsRoot, { recursive: true, force: true });
    }

    // Shared daemon launchSpec & busy-window bypass
    const sharedRoot = mkdtempSync(join(tmpdir(), 'codex-shared-'));
    mkdirSync(join(sharedRoot, 'state'), { recursive: true });
    const sharedEngine = new CodexEngine({
      env: { ...emptyEnv, FEISHU_CHANNEL_DIR: join(sharedRoot, 'state') },
      getConfig: () => ({ codexBin: '/usr/bin/codex', codexSharedDaemon: true, codexYolo: true }),
    });
    const spec = sharedEngine.launchSpec();
    assert.ok(spec.env.CODEX_PATH.endsWith('codex-daemon-wrapper.sh'), 'shared daemon mode points CODEX_PATH at bridge shim');
    const shimBody = readFileSync(spec.env.CODEX_PATH, 'utf8');
    assert.ok(shimBody.includes("CODEX_BRIDGE_REAL_BIN='/usr/bin/codex'"));
    assert.ok(shimBody.includes("CODEX_BRIDGE_YOLO='1'"));
    assert.equal(sharedEngine.transcriptBusy({ externalBusy: true }), false, 'shared daemon clears external busy gate');
    assert.deepEqual(
      sharedEngine.systemPromptArg({ capabilities: { systemPrompt: true } }, { adapterSessionId: 'thr-existing' }),
      {},
      'shared daemon omits systemPrompt when resuming an existing thread',
    );
    sharedEngine.dispose();
    rmSync(sharedRoot, { recursive: true, force: true });
  }

  // SQLite thread_history_1.sqlite reader
  const histRoot = mkdtempSync(join(tmpdir(), 'codex-hist-'));
  try {
    const sqlite = await import('node:sqlite');
    const db = new sqlite.DatabaseSync(join(histRoot, 'thread_history_1.sqlite'));
    db.exec(`
      CREATE TABLE thread_turns (
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        rollout_ordinal INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        first_user_item_id TEXT,
        final_agent_item_id TEXT,
        PRIMARY KEY (thread_id, turn_id)
      );
      CREATE TABLE thread_items (
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        rollout_ordinal INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        item_json TEXT NOT NULL,
        item_type TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (thread_id, turn_id, item_id)
      );
    `);
    db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'thr-1', 't-1', 1, 'completed', 1700000000, 1700000005, 'u-1', 'a-2',
    );
    db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'thr-1', 't-1', 'u-1', 1, 1700000000000, JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '第一个问题' }] }), 'userMessage',
    );
    db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'thr-1', 't-1', 'a-1', 2, 1700000002000, JSON.stringify({ type: 'agentMessage', phase: 'commentary', text: '思考中间态' }), 'agentMessage',
    );
    db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'thr-1', 't-1', 'a-2', 3, 1700000005000, JSON.stringify({ type: 'agentMessage', text: '最终结论答案' }), 'agentMessage',
    );
    db.close();
    const res = readCodexThreadHistory(histRoot, 'thr-1', 5);
    assert.equal(res.totalTurns, 1);
    assert.equal(res.turns.length, 1);
    assert.equal(res.turns[0].userText, '第一个问题');
    assert.equal(res.turns[0].assistantText, '最终结论答案');

    const { sessionHistoryCard } = await import('../dist/channels/feishu/cards/index.js');
    const card = sessionHistoryCard({
      title: '测试会话',
      sessionId: 'codex:thr-1',
      cwd: '/tmp/demo',
      turns: res.turns,
      totalTurns: res.totalTurns,
      limit: 5,
    });
    assert.equal(card.schema, '2.0');
    assert.ok(JSON.stringify(card).includes('最终结论答案'), 'sessionHistoryCard renders turn excerpts cleanly');
  } finally {
    rmSync(histRoot, { recursive: true, force: true });
  }
}

engine.dispose();
rmSync(root, { recursive: true, force: true });
console.log('codex engine checks passed');
