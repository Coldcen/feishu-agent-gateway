#!/usr/bin/env node
/**
 * Kiro ACP engine checks: V3/v2 fallback, SESSION_LOCKED recovery, tool normalization,
 * image-only prompt guard, _session/steer, model/effortLevel/mode switching, context_usage,
 * compaction, rewind, and AcpClient per-session prompt timer isolation.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const root = mkdtempSync(join(tmpdir(), 'feishu-kiro-'));
const kiroHome = join(root, '.kiro');
const sessionsDir = join(kiroHome, 'sessions', 'cli');
const settingsDir = join(kiroHome, 'settings');
const agentsDir = join(kiroHome, 'agents');
mkdirSync(sessionsDir, { recursive: true });
mkdirSync(settingsDir, { recursive: true });
mkdirSync(agentsDir, { recursive: true });

writeFileSync(
  join(settingsDir, 'cli.json'),
  JSON.stringify({
    chat: {
      defaultModel: 'claude-sonnet-4.6',
      modelDefaults: {
        'claude-sonnet-4.6': { effortLevel: 'max' },
      },
    },
  }),
);

writeFileSync(
  join(agentsDir, 'security-auditor.md'),
  '---\nname: security-auditor\ndescription: 安全审计专属 Agent\nmodel: claude-opus-4.6\n---\nPlease audit security.\n',
);

writeFileSync(
  join(sessionsDir, '22222222-2222-2222-2222-222222222222.json'),
  JSON.stringify({
    sessionId: '22222222-2222-2222-2222-222222222222',
    cwd: '/work/kiro-proj',
    title: 'Kiro 终端历史会话',
    updatedAt: Date.now() - 5000,
  }),
);

const {
  KiroEngine,
  scanKiroLocalSessions,
  scanKiroCustomAgents,
  inspectKiroWorkspaceGovernance,
  readKiroCliPreferences,
  kiroSetupSteps,
  kiroLoginCommand,
  parseKiroDeviceLogin,
  formatKiroSetup,
} = await import('../dist/engines/kiro/index.js');
const { engineOfSession, sessionEngineMatches, ENGINE_IDS, ENGINE_ALIASES } = await import('../dist/engines/catalog.js');
const { normalizeAcpToolCall, extractAcpToolResult, AcpClient } = await import('../dist/engines/acp/client.js');
const { vendorOf } = await import('../dist/channels/feishu/cards/design/vendor.js');
const { vendorIconPng } = await import('../dist/shared/assets/vendor-icons.js');
const { toolLabelOf, activityOf } = await import('../dist/channels/feishu/cards/stream/toolview.js');
const { replyStatsLine } = await import('../dist/channels/feishu/cards/stream/stats.js');
const { tailElements } = await import('../dist/channels/feishu/bridge/reply/tail.js');
const { presetCard } = await import('../dist/channels/feishu/cards/picker/preset.js');
const { questionCard } = await import('../dist/channels/feishu/cards/hitl.js');

assert.ok(ENGINE_IDS.includes('kiro'), 'ENGINE_IDS includes kiro');
assert.equal(ENGINE_ALIASES.kilo, 'kiro', 'supports voice dictation alias kilo -> kiro');
assert.equal(toolLabelOf('knowledge'), '知识库检索');
assert.equal(toolLabelOf('introspect'), '文档自省');
assert.equal(activityOf('knowledge'), 'search');
assert.equal(engineOfSession('kiro:abc-123'), 'kiro');
assert.equal(sessionEngineMatches('kiro', 'kiro:abc-123'), true);
assert.equal(sessionEngineMatches('cursor', 'kiro:abc-123'), false);
assert.equal(vendorOf('auto', 'kiro'), 'kiro');
assert.ok((vendorIconPng('kiro')?.length ?? 0) > 100, 'kiro vendor icon PNG is embedded');
assert.match(kiroSetupSteps('missing_cli', 'darwin')[0].command, /cli\.kiro\.dev\/install/);
assert.match(formatKiroSetup({ installed: true, detail: '未登录' }), /kiro-cli login/);
const orgLogin = kiroSetupSteps('unauthenticated', 'darwin', { HOME: root })[0].command;
assert.match(orgLogin, /--identity-provider https:\/\/d-906664a3ca\.awsapps\.com\/start/);
assert.match(orgLogin, /--region us-east-1/);
assert.match(orgLogin, /--use-device-flow/);
assert.doesNotMatch(orgLogin, /--license/, 'license flag is what makes Kiro wait for two Enters');
assert.equal(
  kiroLoginCommand({ KIRO_IDENTITY_PROVIDER: 'https://example.awsapps.com/start', KIRO_IDENTITY_REGION: 'eu-west-1' }),
  'kiro-cli login --identity-provider https://example.awsapps.com/start --region eu-west-1 --use-device-flow',
);
assert.deepEqual(
  parseKiroDeviceLogin('Code: ABCD-EFGH\nOpen this URL: https://example.awsapps.com/start/#/device?user_code=ABCD-EFGH\n'),
  { url: 'https://example.awsapps.com/start/#/device?user_code=ABCD-EFGH', code: 'ABCD-EFGH' },
);

const testEnv = { ...process.env, HOME: root, KIRO_HOME: kiroHome, FEISHU_CHANNEL_DIR: join(root, 'state') };
const prefs = readKiroCliPreferences(testEnv);
assert.equal(prefs.defaultModel, 'claude-sonnet-4.6');
const customAgents = scanKiroCustomAgents(root, testEnv);
assert.ok(customAgents.some((a) => a.id === 'security-auditor'), 'discovers custom Kiro agent from .md');
const localSessions = scanKiroLocalSessions(sessionsDir, { env: testEnv });
assert.equal(localSessions.length, 1);
assert.equal(localSessions[0].cwd, '/work/kiro-proj');
assert.equal(localSessions[0].title, 'Kiro 终端历史会话');

// Kiro CLI V3 structured sessions are scanned only when no explicit rootDir is given.
const v3WsDir = join(kiroHome, 'sessions', 'wshash1');
mkdirSync(join(v3WsDir, 'sess_v3main'), { recursive: true });
writeFileSync(
  join(v3WsDir, 'sess_v3main', 'session.json'),
  JSON.stringify({ id: 'sess_v3main', rootPaths: ['/work/kiro-v3'], title: 'Kiro V3 会话' }),
);
writeFileSync(join(v3WsDir, 'sess_v3main', 'messages.jsonl'), '');
mkdirSync(join(v3WsDir, 'sess_v3sub'), { recursive: true });
writeFileSync(
  join(v3WsDir, 'sess_v3sub', 'session.json'),
  JSON.stringify({ id: 'sess_v3sub', cwd: '/work/kiro-v3', parentSessionId: 'sess_v3main' }),
);
writeFileSync(join(v3WsDir, 'sess_v3sub', 'messages.jsonl'), '');
mkdirSync(join(v3WsDir, 'sess_v3nomsg'), { recursive: true });
writeFileSync(
  join(v3WsDir, 'sess_v3nomsg', 'session.json'),
  JSON.stringify({ id: 'sess_v3nomsg', cwd: '/work/kiro-v3' }),
);
const defaultSessions = scanKiroLocalSessions(undefined, { env: testEnv });
const v3Row = defaultSessions.find((s) => s.sessionId === 'sess_v3main');
assert.ok(v3Row, 'finds the V3 session under ~/.kiro/sessions/<hash>/sess_*');
assert.equal(v3Row.cwd, '/work/kiro-v3');
assert.equal(v3Row.title, 'Kiro V3 会话');
assert.equal(v3Row.titleSource, 'model');
assert.ok(!defaultSessions.some((s) => s.sessionId === 'sess_v3sub'), 'skips subagent sessions');
assert.ok(!defaultSessions.some((s) => s.sessionId === 'sess_v3nomsg'), 'skips sessions without messages.jsonl');
assert.ok(defaultSessions.some((s) => s.cwd === '/work/kiro-proj'), 'still includes the v2 cli sessions');
assert.equal(scanKiroLocalSessions(sessionsDir, { env: testEnv }).length, 1, 'explicit rootDir skips the V3 tree');

// Tool normalizer checks for Kiro tools & _meta.kiro.failureReason
assert.equal(normalizeAcpToolCall({ title: 'fs_read', rawInput: { path: '/a.ts' } }).name, 'read');
assert.equal(normalizeAcpToolCall({ title: 'write', rawInput: { command: 'create', path: '/b.ts' } }).name, 'write');
assert.equal(normalizeAcpToolCall({ title: 'write', rawInput: { command: 'str_replace', path: '/b.ts' } }).name, 'edit');
assert.equal(normalizeAcpToolCall({ title: 'execute_bash', rawInput: { command: 'npm test' } }).name, 'bash');
assert.equal(
  extractAcpToolResult({ status: 'completed', _meta: { kiro: { failureReason: 'denied' } } }).isError,
  true,
);

// Verify AcpClient per-session prompt timer isolation (Bug 1 fix)
{
  const client = new AcpClient({ name: 'cursor', command: 'echo' });
  let refreshedA = 0;
  let refreshedB = 0;
  client.pending.set(1, {
    method: 'session/prompt',
    sessionId: 'sess-A',
    refreshTimer: () => {
      refreshedA += 1;
    },
  });
  client.pending.set(2, {
    method: 'session/prompt',
    sessionId: 'sess-B',
    refreshTimer: () => {
      refreshedB += 1;
    },
  });
  client.touchPendingPrompts('sess-B');
  assert.equal(refreshedA, 0, 'session B activity must NOT refresh session A timer');
  assert.equal(refreshedB, 1, 'session B activity refreshes session B timer');
}

// Mock Kiro ACP server testing V3->v2 fallback, SESSION_LOCKED recovery, streaming, image guard, steer & compact
const spawnedArgs = [];
const rpcReceived = [];
const lockPath = join(sessionsDir, 'locked-session-1.lock');
const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
assert.equal(exited.status, 0);
writeFileSync(lockPath, JSON.stringify({ pid: exited.pid, started_at: new Date().toISOString() }));
const liveLockPath = join(sessionsDir, 'locked-live.lock');
writeFileSync(liveLockPath, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
let loadAttempts = 0;

function mockKiroSpawn(cmd, args) {
  spawnedArgs.push(args);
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

  if (args[0] === 'whoami') {
    setImmediate(() => {
      proc.stdout.write('Logged in\n');
      proc.exitCode = 0;
      proc.emit('close', 0, null);
    });
    return proc;
  }

  // First ACP spawn with --agent-engine=v3 simulates older kiro-cli rejecting the V3 flag
  const v3Spawns = spawnedArgs.filter((item) => item.includes('--agent-engine=v3')).length;
  if (args.includes('--agent-engine=v3') && v3Spawns === 1) {
    setImmediate(() => {
      proc.stderr.write("error: unexpected argument '--agent-engine=v3' found\n");
      proc.exitCode = 2;
      proc.emit('close', 2, null);
    });
    return proc;
  }

  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      rpcReceived.push(msg);
      const send = (out) => proc.stdout.write(`${JSON.stringify(out)}\n`);

      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              _meta: { kiro: { extensionMethods: ['_session/steer', '_kiro/session/compact'] } },
            },
          },
        });
        continue;
      }
      if (msg.method === 'session/load') {
        if (msg.params.sessionId === 'locked-live' || msg.params.sessionId === 'lost-history') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: msg.params.sessionId === 'locked-live' ? 'SESSION_LOCKED' : 'Session not found' },
          });
          continue;
        }
        loadAttempts += 1;
        if (loadAttempts === 1 && existsSync(lockPath)) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'SESSION_LOCKED: Sessions can only be active in one process at a time' },
          });
          continue;
        }
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: msg.params.sessionId,
            configOptions: [
              { id: 'model', currentValue: 'claude-sonnet-4.6', options: [{ value: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6' }] },
              { id: 'effortLevel', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
            ],
          },
        });
        continue;
      }
      if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode' || msg.method === 'session/set_model') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        continue;
      }
      if (msg.method === '_kiro/session/compact') {
        send({ jsonrpc: '2.0', id: msg.id, result: { compacted: true } });
        continue;
      }
      if (msg.method === 'session/prompt') {
        const reqText = msg.params.prompt?.find((b) => b.type === 'text')?.text ?? '';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: 'session_info_update',
              ...(reqText.includes('架构重构') ? { title: '架构重构方案' } : {}),
              _meta: { kiro: { kind: 'context_usage', usagePercentage: 25, credits: 0.15 } },
            },
          },
        });
        const replyMsg = reqText.includes('架构重构')
          ? '# Kiro 架构重构计划\n\n- [ ] 第一步：初始化模块并完成接口定义\n- [ ] 第二步：编写单元测试并验证通过'
          : 'Kiro 响应成功';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyMsg } },
          },
        });
        setTimeout(() => {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 15);
      }
    }
  });
  return proc;
}

const events = [];
const engine = new KiroEngine({
  log: { info() {}, warn() {}, debug() {}, error() {} },
  env: testEnv,
  probe: () => ({ online: true, installed: true, authenticated: true }),
  getConfig: () => ({ approvalMode: 'auto', defaultWorkspace: root, kiroMaxLiveSessions: 4 }),
  emitStream: () => {},
  emitSessionEvent: (_s, ev) => events.push(ev),
  spawnImpl: mockKiroSpawn,
});

const created = await engine.create({ cwd: root, resumeSessionId: 'locked-session-1', title: 'Kiro 会话' });
assert.equal(created.sessionId, 'kiro:locked-session-1');

// Prompt with image-only input to verify automatic text block synthesis + V3->v2 fallback + SESSION_LOCKED recovery
const turn = await engine.prompt({
  sessionId: created.sessionId,
  images: [{ data: Buffer.from('fake-png').toString('base64'), mediaType: 'image/png' }],
});
const done = await turn.done;
assert.equal(done.status, 'completed');
assert.match(done.replyText, /Kiro 响应成功/);
assert.equal(
  spawnedArgs.filter((args) => args[0] === 'acp').length,
  2,
  'fell back from V3 args to v2 args after flag rejection',
);
assert.equal(loadAttempts, 2, 'retried session/load after clearing stale SESSION_LOCKED file');
assert.equal(existsSync(lockPath), false, 'stale lock file was removed');

for (const [rawId, message] of [['locked-live', /正被本机进程占用/], ['lost-history', /\/workspace/]]) {
  const history = await engine.create({ cwd: root, resumeSessionId: rawId });
  const before = rpcReceived.length;
  const retry = await engine.prompt({ sessionId: history.sessionId, text: '继续历史会话' });
  const outcome = await retry.done;
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error, message);
  assert.equal(engine.sessions.get(history.sessionId).adapterSessionId, rawId);
  const historyRequests = rpcReceived.slice(before).filter((request) => /^session\/(?:load|new|prompt)$/u.test(request.method));
  assert.deepEqual(historyRequests.map((request) => request.method), ['session/load']);
}
assert.ok(existsSync(liveLockPath), 'a running process keeps its session lock');

const promptReq = rpcReceived.find((m) => m.method === 'session/prompt');
assert.ok(promptReq.params.prompt.some((b) => b.type === 'text' && b.text.includes('请查看并分析这张图片')));
assert.equal(engine.sessions.get(created.sessionId).title, 'Kiro 会话', 'image-only input leaves the placeholder replaceable');
assert.equal(events.some((event) => event.type === 'session/title'), false);

const totals = engine.sessionTotals(created.sessionId);
assert.equal(totals?.contextTokens, 50_000, '25% of 200k context window calculated from context_usage');
assert.equal(totals?.credits, 0.15, 'tracks Kiro credits usage in sessionTotals');
assert.match(replyStatsLine(totals), /消耗 0\.15 credits · 上下文 25%/, 'replyStatsLine renders Kiro credits alongside context percentage');

const compacted = await engine.compactSession(created.sessionId);
assert.ok(compacted?.shadowedSeqs?.length >= 1, 'compacted via _kiro/session/compact');

// Verify Plan mode markdown plan synthesis -> plan/created event -> approval auto-switches to agent mode
await engine.selectMode(created.sessionId, 'plan');
assert.equal(engine.sessions.get(created.sessionId).mode, 'plan');
const planTurn = await engine.prompt({
  sessionId: created.sessionId,
  text: '请输出架构重构方案',
});
await planTurn.done;
assert.equal(engine.sessions.get(created.sessionId).title, '架构重构方案');
assert.ok(
  events.some(
    (event) => event.type === 'session/title' && event.data?.title === '架构重构方案' && event.data?.source === 'model',
  ),
  'the Kiro model title replaces the engine placeholder',
);
assert.ok(events.some((ev) => ev?.type === 'plan/created'), 'emits plan/created when markdown plan is produced in plan mode');
assert.ok(engine.sessions.get(created.sessionId).pendingPlan?.filePath, 'persists pendingPlan in kiro-plans');

const execTurn = await engine.prompt({
  sessionId: created.sessionId,
  text: '同意，按这个计划开始执行',
});
await execTurn.done;
assert.equal(engine.sessions.get(created.sessionId).mode, 'agent', 'auto-switches from plan to agent mode upon plan approval');
assert.equal(engine.sessions.get(created.sessionId).pendingPlan, undefined, 'clears pendingPlan after execution starts');

// A model title may replace a placeholder, but never a title pinned by manual rename.
const upstreamNamed = await engine.create({ cwd: root, resumeSessionId: 'upstream-title-test', title: '飞书对话' });
engine.handleUpdate(
  { sessionId: 'upstream-title-test', update: { sessionUpdate: 'session_info_update', title: '上游自动标题' } },
  upstreamNamed.sessionId,
);
assert.equal(engine.sessions.get(upstreamNamed.sessionId).title, '上游自动标题');
assert.ok(
  events.some((event) => event.type === 'session/title' && event.data?.title === '上游自动标题' && event.data?.source === 'model'),
  'an unpinned placeholder adopts the Kiro model title',
);
await engine.rename(upstreamNamed.sessionId, '手工固定标题');
engine.handleUpdate(
  { sessionId: 'upstream-title-test', update: { sessionUpdate: 'session_info_update', title: '不应覆盖的上游标题' } },
  upstreamNamed.sessionId,
);
assert.equal(engine.sessions.get(upstreamNamed.sessionId).title, '手工固定标题', 'pinned manual rename wins');

// Verify Kiro Spec Mode 3-stage workflow, Steering & Hooks governance scanner, and Feishu card controls
const wsKiro = join(root, '.kiro');
mkdirSync(join(wsKiro, 'steering'), { recursive: true });
mkdirSync(join(wsKiro, 'hooks'), { recursive: true });
const specDir = join(wsKiro, 'specs', 'auth-refactor');
mkdirSync(specDir, { recursive: true });

writeFileSync(
  join(wsKiro, 'steering', 'api-rules.md'),
  '---\ninclusion: fileMatch\nfileMatchPattern: "src/api/**/*.ts"\n---\nAlways validate input schemas.\n',
);
writeFileSync(
  join(wsKiro, 'hooks', 'lint-on-save.json'),
  JSON.stringify({ name: 'lint-on-save', when: { type: 'PostToolUse' } }),
);
writeFileSync(join(specDir, 'requirements.md'), '# Requirements\n- WHEN user logs in THE SYSTEM SHALL issue JWT.\n');
writeFileSync(join(specDir, 'design.md'), '# Design\n- Use RS256 JWT.\n');
writeFileSync(
  join(specDir, 'tasks.md'),
  '# Tasks\n- [x] 1. 定义 JWT 接口与密钥配置\n- [ ] 2. 实现登录签发与中间件校验\n- [ ] 3. 编写鉴权单元测试\n',
);

const gov = inspectKiroWorkspaceGovernance(root, testEnv);
assert.equal(gov.steering.length, 1);
assert.equal(gov.steering[0].inclusion, 'fileMatch');
assert.equal(gov.hooks.length, 1);
assert.equal(gov.hooks[0].event, 'PostToolUse');
assert.equal(gov.specs.length, 1);
assert.equal(gov.specs[0].stage, 'tasks');
assert.equal(gov.specs[0].totalTasks, 3);
assert.equal(gov.specs[0].completedTasks, 1);
assert.match(gov.specs[0].nextPendingTask ?? '', /实现登录签发/);

await engine.selectMode(created.sessionId, 'spec');
events.length = 0;
const specTurn = await engine.prompt({
  sessionId: created.sessionId,
  text: '检查当前 Spec 进度',
});
await specTurn.done;

const specTodoEvent = events.find((ev) => ev?.type === 'tool/call' && ev?.data?.name === 'todo_write');
assert.equal(specTodoEvent?.data?.arguments?.todos?.length, 3, 'syncs tasks.md checklist to Feishu process panel todos');
const specPlanEvent = events.find((ev) => ev?.type === 'plan/created' && ev?.data?.actionLabel === '执行下一项 Spec 任务');
assert.ok(specPlanEvent, 'emits plan/created with Spec stage actionLabel and actionPrompt');

const tail = JSON.stringify(
  tailElements({
    model: { model: 'claude-sonnet-4.6', provider: 'anthropic' },
    stats: totals,
    planArtifact: specPlanEvent.data,
    scope: { conversationKey: 'oc_test', sessionId: created.sessionId },
  }),
);
assert.match(tail, /执行下一项 Spec 任务/, 'card tail renders custom Spec stage action button');
assert.match(tail, /发送 tasks\.md/, 'card tail renders send button for Spec tasks.md');

const modeCardJson = JSON.stringify(
  presetCard({
    presets: engine.modeCatalog(root),
    active: 'spec',
    appliesNow: true,
    approvalMode: 'auto',
    kiroGovernance: gov,
    scope: { conversationKey: 'oc_test', sessionId: created.sessionId },
  }),
);
assert.match(modeCardJson, /Kiro 独有项目治理/, '/mode card renders Kiro governance panel');
assert.match(modeCardJson, /api-rules\.md/, '/mode card lists .kiro/steering files');
assert.match(modeCardJson, /lint-on-save/, '/mode card lists .kiro/hooks');
assert.match(modeCardJson, /auth-refactor/, '/mode card lists .kiro/specs progress');

const oauthCardJson = JSON.stringify(
  questionCard({
    token: 'tok_oauth',
    request: {
      requestId: 'req_1',
      questions: [
        {
          id: 'kiro_url_auth',
          header: 'Kiro 外部授权确认',
          authUrl: 'https://kiro.dev/oauth/authorize?code=123',
          question: '请完成授权',
          options: [{ id: 'done', label: '已完成授权' }],
        },
      ],
    },
  }),
);
assert.match(oauthCardJson, /打开授权页面/, 'OAuth question card renders native open_url button');
assert.match(oauthCardJson, /https:\/\/kiro\.dev\/oauth\/authorize\?code=123/);

const fresh = await engine.create({ cwd: root, model: 'claude-sonnet-4.6', title: '新会话' });
const freshRec = engine.sessions.get(fresh.sessionId);
const kiroEfforts = {
  configOptions: [
    {
      id: 'effortLevel',
      currentValue: 'max',
      options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }],
    },
  ],
};
engine.ingestSessionMetadata(kiroEfforts, freshRec);
assert.equal(freshRec.reasoningEffort, 'high', 'a new Kiro session does not inherit 最高');
engine.ingestSessionMetadata(
  {
    configOptions: [
      {
        id: 'effortLevel',
        currentValue: 'medium',
        options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }],
      },
    ],
  },
  freshRec,
);
assert.equal(freshRec.reasoningEffort, 'medium', 'a non-expensive Kiro default stays where it is');
const resumedRec = { external: true, reasoningEffort: 'low' };
engine.ingestSessionMetadata(kiroEfforts, resumedRec);
assert.equal(resumedRec.reasoningEffort, 'max', 'a resumed Kiro session keeps the effort it already had');
const chosenRec = { reasoningEffort: 'max', _feishuModelSelectedAt: 1 };
engine.ingestSessionMetadata(
  {
    configOptions: [
      {
        id: 'effortLevel',
        currentValue: 'medium',
        options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }],
      },
    ],
  },
  chosenRec,
);
assert.equal(chosenRec.reasoningEffort, 'max', 'an explicit Kiro 最高 selection is left in place');

const bareClient = engine.buildClient('kiro:bare', root, 'v2');
assert.equal(bareClient.env.HTTPS_PROXY, testEnv.HTTPS_PROXY, 'no proxy file leaves the Kiro process environment unchanged');
bareClient.dispose();

const proxyHome = join(root, 'proxy-home');
mkdirSync(join(proxyHome, '.config', 'kiro-cli'), { recursive: true });
const proxyUrl = 'http://kiro:secret@127.0.0.1:9';
writeFileSync(join(proxyHome, '.config', 'kiro-cli', 'proxy.url'), `  '${proxyUrl}'\n`);
const proxied = new KiroEngine({
  log: { info() {}, warn() {}, debug() {}, error() {} },
  env: { ...testEnv, HOME: proxyHome, HTTPS_PROXY: 'http://ignored.example' },
  probe: () => ({ online: true, installed: true, authenticated: true }),
  getConfig: () => ({}),
  emitStream: () => {},
  emitSessionEvent: () => {},
  spawnImpl: () => {
    throw new Error('proxy check must not spawn');
  },
});
const proxiedClient = proxied.buildClient('kiro:proxy', root, 'v2');
assert.equal(proxiedClient.env.HTTPS_PROXY, proxyUrl);
assert.equal(proxiedClient.env.HTTP_PROXY, proxyUrl);
assert.equal(proxiedClient.env.http_proxy, proxyUrl);
assert.equal(proxiedClient.env.https_proxy, proxyUrl);
proxiedClient.dispose();
proxied.dispose();

const fallback = new KiroEngine({
  log: { info() {}, warn() {}, debug() {}, error() {} },
  env: { ...testEnv, HOME: join(root, 'no-proxy-home'), KIRO_PROXY: proxyUrl },
  probe: () => ({ online: true, installed: true, authenticated: true }),
  getConfig: () => ({}),
  emitStream: () => {},
  emitSessionEvent: () => {},
  spawnImpl: () => {
    throw new Error('proxy check must not spawn');
  },
});
const fallbackClient = fallback.buildClient('kiro:proxy-env', root, 'v2');
assert.equal(fallbackClient.env.HTTPS_PROXY, proxyUrl, 'KIRO_PROXY is used when proxy.url is absent');
fallbackClient.dispose();
fallback.dispose();

{
  const loginArgs = [];
  const openedBrowserUrls = [];
  const authCompletedEvents = [];
  let loginChildRef;
  const loggedOut = new KiroEngine({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    env: testEnv,
    probe: () => ({ online: true, installed: true, authenticated: true }),
    getConfig: () => ({ defaultWorkspace: root }),
    emitStream: () => {},
    emitSessionEvent: () => {},
    onBrowserOpen: (url) => openedBrowserUrls.push(url),
    onAuthCompleted: (payload) => authCompletedEvents.push(payload),
    spawnImpl: (_cmd, args) => {
      loginArgs.push(args);
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.killed = false;
      proc.exitCode = null;
      proc.kill = () => {
        proc.killed = true;
        proc.exitCode = 1;
        proc.emit('close', 1);
        return true;
      };
      setImmediate(() => {
        if (args[0] === 'whoami') {
          proc.stdout.write('Not logged in\n');
          proc.exitCode = 1;
          proc.emit('close', 1);
          return;
        }
        if (args[0] === 'login') {
          loginChildRef = proc;
          proc.stdout.write(
            'Code: ABCD-EFGH\nOpen this URL: https://d-906664a3ca.awsapps.com/start/#/device?user_code=ABCD-EFGH\n',
          );
        }
      });
      return proc;
    },
  });
  const created = await loggedOut.create({ cwd: root, title: '需要登录' });
  const first = await loggedOut.prompt({ sessionId: created.sessionId, text: 'hi' });
  assert.match(first.replyText, /https:\/\/d-906664a3ca\.awsapps\.com\/start\/#\/device\?user_code=ABCD-EFGH/);
  assert.match(first.replyText, /ABCD-EFGH/);
  assert.deepEqual(
    openedBrowserUrls,
    ['https://d-906664a3ca.awsapps.com/start/#/device?user_code=ABCD-EFGH'],
    'auto-opens system browser once for Kiro device login',
  );
  assert.deepEqual(
    loginArgs.find((args) => args[0] === 'login'),
    ['login', '--identity-provider', 'https://d-906664a3ca.awsapps.com/start', '--region', 'us-east-1', '--use-device-flow'],
  );
  const second = await loggedOut.prompt({ sessionId: created.sessionId, text: 'hi again' });
  assert.match(second.replyText, /user_code=ABCD-EFGH/);
  assert.equal(loginArgs.filter((args) => args[0] === 'login').length, 1, 'reuses the open device login');
  assert.equal(openedBrowserUrls.length, 1, 'does not pop up duplicate browser windows while waiting');

  // Simulate user completing Kiro login in browser -> emits onAuthCompleted with latest pending prompt
  loginChildRef.exitCode = 0;
  loginChildRef.emit('close', 0);
  assert.equal(authCompletedEvents.length, 1, 'completing Kiro login triggers auto-resume callback');
  assert.equal(authCompletedEvents[0].sessionId, created.sessionId);
  assert.equal(authCompletedEvents[0].prompt, 'hi again');
  loggedOut.dispose();

  // Verify SQLite `auth.idc.start-url` discovery and empty `auth_kv` unauthenticated detection
  // Only a missing node:sqlite skips this; an assertion failure inside must still fail the suite
  const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
  if (DatabaseSync) {
    const sqliteHome = join(root, 'sqlite-user');
    const dbDir =
      process.platform === 'darwin'
        ? join(sqliteHome, 'Library', 'Application Support', 'kiro-cli')
        : process.platform === 'win32'
          ? join(sqliteHome, 'AppData', 'Local', 'kiro-cli')
          : join(sqliteHome, '.local', 'share', 'kiro-cli');
    mkdirSync(dbDir, { recursive: true });
    const dbFile = join(dbDir, 'data.sqlite3');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT);');
    // An address left by a login that never finished (here the wrong default older gateways used)
    db.prepare('INSERT INTO state (key, value) VALUES (?, ?)').run('auth.idc.start-url', '"https://d-90660d3a3e.awsapps.com/start"');
    db.prepare('INSERT INTO state (key, value) VALUES (?, ?)').run('auth.idc.region', '"eu-west-1"');
    db.close();

    const sqliteEnv = { HOME: sqliteHome, USERPROFILE: sqliteHome, LOCALAPPDATA: join(sqliteHome, 'AppData', 'Local'), XDG_DATA_HOME: join(sqliteHome, '.local', 'share') };
    assert.equal(
      kiroLoginCommand(sqliteEnv),
      'kiro-cli login --identity-provider https://d-906664a3ca.awsapps.com/start --region us-east-1 --use-device-flow',
      'an address stored without a token is not reused: the organization default is',
    );
    const { inspectKiroCredentials } = await import('../dist/engines/kiro/probe.js');
    assert.equal(inspectKiroCredentials({ env: sqliteEnv }).authenticated, false, 'empty auth_kv in SQLite reports unauthenticated');

    // An address that did produce a login (a token is stored) is reused
    const db2 = new DatabaseSync(dbFile);
    db2.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run(
      'kirocli:odic:token',
      JSON.stringify({ access_token: 'a', refresh_token: 'r', start_url: 'https://d-other.awsapps.com/start', region: 'eu-west-1' }),
    );
    db2.close();
    // The probe caches by mtime; on a coarse-mtime filesystem (CI) both writes can share one, while a
    // real login finishes seconds after it starts. Move the mtime on so the second read is fresh.
    const later = new Date(Date.now() + 5_000);
    utimesSync(dbFile, later, later);
    assert.equal(
      kiroLoginCommand(sqliteEnv),
      'kiro-cli login --identity-provider https://d-other.awsapps.com/start --region eu-west-1 --use-device-flow',
      'kiroLoginCommand reuses the organization of a login that worked',
    );
  }
}

{
  // Seen 2026-11-17: the picker showed the last session's list (or the built-in placeholder) until a
  // message had opened a session. `--list-models` answers without one, with real context windows.
  const listArgs = [];
  const listing = new KiroEngine({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    env: { ...testEnv, FEISHU_CHANNEL_DIR: join(root, 'state-catalog') },
    probe: () => ({ online: true, installed: true, authenticated: true }),
    getConfig: () => ({ defaultWorkspace: root }),
    emitStream: () => {},
    emitSessionEvent: () => {},
    spawnImpl: (_cmd, args) => {
      listArgs.push(args);
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => true;
      setImmediate(() => {
        proc.stdout.write(
          JSON.stringify({
            models: [
              { model_name: 'auto', model_id: 'auto', description: 'Models chosen by task', context_window_tokens: 1000000, rate_multiplier: 1 },
              { model_name: 'gpt-5.6-sol', model_id: 'gpt-5.6-sol', description: 'OpenAI GPT 5.6 Sol', context_window_tokens: 986000, rate_multiplier: 4.4 },
              { model_name: 'brand-new-model', model_id: 'brand-new-model', context_window_tokens: 256000, rate_multiplier: 0.5 },
            ],
            default_model: 'auto',
          }),
        );
        proc.emit('close', 0);
      });
      return proc;
    },
  });
  const catalog = await listing.fetchModelCatalog();
  const models = catalog.groups[0].models;
  assert.deepEqual(listArgs[0], ['chat', '--list-models', '--format', 'json'], 'listed without opening a session');
  assert.deepEqual(models.map((m) => m.id), ['auto', 'gpt-5.6-sol', 'brand-new-model'], 'a model Kiro just added is offered');
  assert.equal(models.find((m) => m.id === 'gpt-5.6-sol').contextWindow, 986000, 'the window is the one Kiro reports, not a Cursor variant');
  assert.equal(models.find((m) => m.id === 'gpt-5.6-sol').context, undefined, 'and no Cursor context options are attached');
  assert.equal(models.find((m) => m.id === 'gpt-5.6-sol').creditMultiplier, 4.4);
  assert.equal(listing.catalogIncomplete(), false);
  await listing.fetchModelCatalog();
  assert.equal(listArgs.length, 1, 'listed once per process, not on every /model');
  listing.dispose();
}

engine.dispose();
rmSync(root, { recursive: true, force: true });
console.log('kiro engine checks passed');
