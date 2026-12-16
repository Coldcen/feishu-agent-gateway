#!/usr/bin/env node
/**
 * Claude Code engine checks: history scan, cancel-as-notification, allow_once, and a mocked prompt.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const root = mkdtempSync(join(tmpdir(), 'feishu-claude-'));
const projects = join(root, 'projects');
const encoded = join(projects, '-Users-example-Desktop-projects---');
mkdirSync(encoded, { recursive: true });
writeFileSync(
  join(encoded, 'agent-side.jsonl'),
  `${JSON.stringify({ type: 'user', cwd: '/should/skip', sessionId: 'agent', message: { content: 'nope' } })}\n`,
);
writeFileSync(
  join(encoded, 'side.jsonl'),
  `${JSON.stringify({ type: 'user', isSidechain: true, cwd: '/side', sessionId: 'side', message: { content: 'side' } })}\n`,
);
writeFileSync(
  join(encoded, 'real.jsonl'),
  [
    JSON.stringify({
      type: 'user',
      cwd: '/work/real',
      sessionId: '11111111-1111-1111-1111-111111111111',
      message: { role: 'user', content: '看看登录配置' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'asst-1',
      message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: '好' }] },
    }),
  ].join('\n') + '\n',
);

const { scanClaudeProjectSessions, assistantAnchorBeforeTurn, claudeModeForApproval, exitPlanOrderFor, ClaudeEngine } =
  await import('../dist/engines/claude/index.js');
assert.equal(exitPlanOrderFor('manual')[0], 'exit-plan-default');
assert.equal(exitPlanOrderFor('risk')[0], 'exit-plan-accept-edits');
assert.ok(!exitPlanOrderFor('manual').includes('exit-plan-bypass'));
assert.ok(!exitPlanOrderFor('risk').includes('exit-plan-bypass'));
const { engineOfSession, sessionEngineMatches } = await import('../dist/engines/catalog.js');
const { claudeSetupSteps, formatClaudeSetup } = await import('../dist/engines/detector.js');
const { engineCard } = await import('../dist/channels/feishu/cards/picker/engine.js');

assert.match(claudeSetupSteps('node', 'win32')[0].command, /winget/);
assert.match(claudeSetupSteps('node', 'win32')[1].command, /install\.ps1 \| iex/);
assert.match(claudeSetupSteps('node', 'linux')[0].command, /nvm install 22/);
// claude.ai is blocked in mainland China: the hint installs the npm package from the mirror instead
for (const platform of ['darwin', 'linux', 'win32']) {
  const command = claudeSetupSteps('binary', platform)[0].command;
  assert.match(command, /npm install -g @anthropic-ai\/claude-code --registry=https:\/\/registry\.npmmirror\.com/);
  assert.doesNotMatch(command, /claude\.ai/);
}
assert.match(formatClaudeSetup({ detail: '未登录', setupSteps: claudeSetupSteps('auth') }), /ANTHROPIC_BASE_URL/);

const offlineCard = JSON.stringify(
  engineCard({
    engines: [
      { id: 'dsh', name: 'DeepSeek Harness' },
      { id: 'claude', name: 'Claude Code' },
    ],
    active: 'dsh',
    engineStatuses: {
      claude: { online: false, detail: '未检测到 Claude Code 命令行', setupSteps: claudeSetupSteps('binary', 'darwin') },
    },
  }),
);
assert.match(offlineCard, /npm install -g @anthropic-ai\/claude-code/, 'offline card shows the install command');
assert.ok(!offlineCard.includes('切换到 Claude Code'), 'offline Claude has no switch button');

const { checkForUpdate, performUpdate } = await import('../dist/gateway/updater.js');
const { updateCard } = await import('../dist/channels/feishu/cards/picker/status.js');
const futureRelease = async () => ({
  ok: true,
  status: 200,
  json: async () => ({ version: '99.0.0', buildId: '99.0.0+abc', minNode: '99.0.0', tarball: 'feishu-gateway.tar.gz' }),
});
const tarballApp = join(root, 'tarball-app');
mkdirSync(tarballApp, { recursive: true });
writeFileSync(join(tarballApp, 'package.json'), JSON.stringify({ version: '1.0.0' }));
writeFileSync(join(tarballApp, '.release-meta.json'), JSON.stringify({ version: '1.0.0', buildId: '1.0.0' }));
const blockedCheck = await checkForUpdate({ releaseBaseUrl: 'https://example.invalid', appDir: tarballApp, fetchImpl: futureRelease });
assert.equal(blockedCheck.hasUpdate, false, 'a release needing newer Node is not offered as an update');
assert.equal(blockedCheck.blockedByNode, true);
assert.equal(blockedCheck.latestBuildId, '99.0.0+abc', 'the blocked release is still named');
assert.ok(blockedCheck.upgradeSteps.length >= 2);
await assert.rejects(
  performUpdate({ releaseBaseUrl: 'https://example.invalid', appDir: tarballApp, fetchImpl: futureRelease, force: true }),
  /需要 Node\.js 99\.0\.0/,
);
const blockedCard = JSON.stringify(updateCard({ ...blockedCheck }));
assert.match(blockedCard, /需要 Node\.js 99\.0\.0 以上/);
assert.match(blockedCard, /install\.(sh \| bash|ps1 \| iex)/);
assert.ok(!blockedCard.includes('立即更新') && !blockedCard.includes('重新拉取并热重载'), 'no update button that would fail');
assert.ok(blockedCard.includes('‹ 菜单'), 'updateCard always includes the back-to-menu button even without scope');

// Releases publish one package for every platform as the top-level `tarball`; `targets` is only on
// manifests published before that, and is still honoured for them.
const plat = `${process.platform}-${process.arch}`;
const checkWith = (manifest) =>
  checkForUpdate({
    releaseBaseUrl: 'https://example.invalid',
    appDir: tarballApp,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: '1.1.0', commit: 'abc1234', buildId: '1.1.0+abc1234', ...manifest }),
    }),
  });
const universal = await checkWith({
  tarball: 'feishu-gateway.tar.gz',
  sha256: 'one-sha-111',
  lite: { tarball: 'feishu-gateway.tar.gz', sha256: 'one-sha-111' },
});
assert.equal(universal.hasUpdate, true);
assert.equal(universal.tarballUrl, 'https://example.invalid/feishu-gateway.tar.gz', 'one package for every platform');
assert.equal(universal.sha256, 'one-sha-111', 'and its digest is checked');
const perPlatform = await checkWith({
  tarball: 'feishu-gateway.tar.gz',
  sha256: 'one-sha-111',
  targets: [{ os: process.platform, cpu: process.arch, tarball: `feishu-gateway-${plat}.tar.gz`, sha256: 'heavy-sha-222' }],
});
assert.equal(perPlatform.tarballUrl, `https://example.invalid/feishu-gateway-${plat}.tar.gz`, 'an older per-platform manifest still works');
assert.equal(perPlatform.sha256, 'heavy-sha-222');
await assert.rejects(
  performUpdate({
    releaseBaseUrl: 'https://example.invalid',
    appDir: tarballApp,
    force: true,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ version: '1.1.0', commit: 'abc1234', targets: [] }) }),
  }),
  /没有 .* 平台的安装包/,
  'a manifest with nothing to download is refused, not half-applied',
);

const scanned = scanClaudeProjectSessions(projects);
assert.equal(scanned.length, 1);
assert.equal(scanned[0].cwd, '/work/real');
assert.equal(scanned[0].sessionId, '11111111-1111-1111-1111-111111111111');
assert.equal(scanned[0].title, '看看登录配置', 'a terminal session without ai-title falls back to its first prompt');
assert.equal(scanned[0].titleSource, 'fallback', 'the prompt title stays replaceable by a model title');

// Slash-command rows, caveats, tool results and the Feishu speaker prefix never become the fallback title.
{
  const cmdProjects = join(root, 'cmd-projects');
  const cmdDir = join(cmdProjects, '-work-cmd');
  mkdirSync(cmdDir, { recursive: true });
  const base = { type: 'user', cwd: '/work/cmd', sessionId: '33333333-3333-3333-3333-333333333333' };
  writeFileSync(
    join(cmdDir, 'cmd.jsonl'),
    [
      { ...base, isMeta: true, message: { role: 'user', content: '<local-command-caveat>Caveat</local-command-caveat>' } },
      { ...base, message: { role: 'user', content: '<command-name>/model</command-name>' } },
      { ...base, message: { role: 'user', content: '<local-command-stdout>Set model</local-command-stdout>' } },
      { ...base, message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
      { ...base, message: { role: 'user', content: [{ type: 'text', text: '王文杰：排查网关日志\n<system-reminder>hint</system-reminder>' }] } },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const cmdScan = scanClaudeProjectSessions(cmdProjects);
  assert.equal(cmdScan[0].title, '排查网关日志');
  assert.equal(cmdScan[0].titleSource, 'fallback');
}

// A transcript whose first main-thread user row sits past the first 64 KB (a huge pasted preamble) and
// before the last 64 KB (a long reply) is still listed: the head scan keeps reading, and a multi-byte character split across chunks survives.
{
  const longProjects = join(root, 'long-projects');
  const longDir = join(longProjects, '-work-long');
  mkdirSync(longDir, { recursive: true });
  const preamble = JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: '前'.repeat(70_000) } });
  writeFileSync(
    join(longDir, 'long.jsonl'),
    [
      preamble,
      JSON.stringify({
        type: 'user',
        cwd: '/work/long',
        sessionId: '22222222-2222-2222-2222-222222222222',
        message: { role: 'user', content: '长首条消息之后的真实提问' },
      }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: '答'.repeat(40_000) } }),
      JSON.stringify({ type: 'ai-title', aiTitle: '长会话标题' }),
    ].join('\n'),
  );
  const longScan = scanClaudeProjectSessions(longProjects);
  assert.equal(longScan.length, 1, 'a main thread past the first 64 KB is still found');
  assert.equal(longScan[0].cwd, '/work/long');
  assert.equal(longScan[0].sessionId, '22222222-2222-2222-2222-222222222222');
  assert.equal(longScan[0].title, '长会话标题', 'the title still comes from the tail');
  assert.equal(longScan[0].titleSource, 'model', 'an ai-title outranks the first prompt');
}
assert.equal(assistantAnchorBeforeTurn(join(encoded, 'real.jsonl'), 1), 'msg-1');
assert.equal(claudeModeForApproval('risk'), 'acceptEdits');
assert.equal(claudeModeForApproval('manual'), 'default');
assert.equal(engineOfSession('claude:abc'), 'claude');
assert.equal(sessionEngineMatches('claude', 'claude:abc'), true);
assert.equal(sessionEngineMatches('dsh', 'claude:abc'), false);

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
        if (!line) continue;
        handler(JSON.parse(line), (out) => proc.stdout.write(`${JSON.stringify(out)}\n`), proc);
      }
    });
    return proc;
  };
}

const stateDir = join(root, 'state');
mkdirSync(stateDir, { recursive: true });
/** @type {object[]} */
const sent = [];
const frames = [];
const sessionEvents = [];
let permissionChoice = '';
/** @type {Record<string, any>} */
let probeResult = { online: false, detail: '需要升级 Node.js >= 22（当前 v20.0.0）', setupSteps: claudeSetupSteps('node', 'darwin') };
/** @type {any[]} */
const approvalRequests = [];
const engine = new ClaudeEngine({
  log: { info() {}, warn() {}, debug() {}, error() {} },
  env: { ...process.env, FEISHU_CHANNEL_DIR: stateDir, HOME: root },
  historyRoot: join(root, 'empty-history'),
  probe: () => probeResult,
  getConfig: () => ({ approvalMode: 'manual', defaultWorkspace: root, claudeMaxLiveSessions: 2 }),
  emitStream: (frame) => frames.push(frame),
  emitSessionEvent: (_session, event) => sessionEvents.push(event),
  requestApproval: async (req) => {
    approvalRequests.push(req);
    return 'allowed-session';
  },
  spawnImpl: mockSpawn((msg, send) => {
    sent.push(msg);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      return;
    }
    if (msg.method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          configOptions: [
            {
              id: 'model',
              options: [
                { value: 'claude-sonnet', name: 'Sonnet' },
                { value: 'claude-opus[1m]', name: 'Opus 1M' },
              ],
            },
          ],
        },
      });
      return;
    }
    if (msg.method === 'session/set_config_option') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'session/prompt') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          update: { sessionUpdate: 'session_info_update', title: '本地安装日志审计' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已收到' } },
        },
      });
      send({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          toolCall: { toolCallId: 'call-1', _meta: { claudeCode: { toolName: 'Bash' } }, rawInput: { command: 'ls' } },
          options: [
            { optionId: 'allow_always', kind: 'allow_always' },
            { optionId: 'allow_once', kind: 'allow_once' },
            { optionId: 'reject', kind: 'reject_once' },
          ],
        },
      });
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 30);
      return;
    }
    if (msg.id !== undefined && msg.method === undefined && msg.result?.outcome) {
      permissionChoice = msg.result.outcome.optionId;
    }
  }),
});

const created = await engine.create({ cwd: root, title: '飞书私聊' });
assert.match(created.sessionId, /^claude:/);
assert.equal(engine.clients.size, 0, 'cold create does not spawn');

const blocked = await engine.prompt({ sessionId: created.sessionId, text: '你好' });
assert.equal(engine.clients.size, 0, 'an unavailable setup never spawns the adapter');
assert.match(blocked.replyText, /Node\.js >= 22/);
assert.match(blocked.replyText, /brew install node@22/);
assert.match(blocked.replyText, /install\.sh \| bash/);
probeResult = { online: true, authenticated: true };

const admitted = await engine.prompt({ sessionId: created.sessionId, text: '整体审计下项目我本地安装相关的日志，看看有哪些问题' });
assert.equal(admitted.accepted, true, 'prompt resolves on admission, so the chat chain is not held for the whole turn');
const result = await admitted.done;
assert.equal(result.status, 'completed');
assert.equal(engine.sessions.get(created.sessionId).title, '本地安装日志审计');
assert.deepEqual(
  sessionEvents.filter((event) => event.type === 'session/title').map((event) => event.data),
  [{ title: '本地安装日志审计', source: 'model' }],
  'the Claude adapter model title replaces the placeholder once',
);
assert.match(result.replyText, /已收到/);
assert.equal(permissionChoice, 'allow_once');
assert.equal(approvalRequests.length, 1);
assert.equal(approvalRequests[0].sessionId, created.sessionId, 'approval routes by public claude: id');
assert.equal(approvalRequests[0].agent.id, created.sessionId);
assert.equal(approvalRequests[0].toolName, 'bash');
assert.equal(approvalRequests[0].callId, 'call-1');
assert.ok(approvalRequests[0].signal, 'approval carries the turn abort signal');
assert.equal(await engine.handlePermission({ sessionId: 'unknown-raw-id', toolCall: {} }), 'denied');
const cancel = sent.find((msg) => msg.method === 'session/cancel');
assert.equal(cancel, undefined, 'prompt itself does not cancel');
engine.abort(created.sessionId);
await new Promise((resolve) => setTimeout(resolve, 20));
const cancelNote = sent.find((msg) => msg.method === 'session/cancel');
assert.ok(cancelNote && cancelNote.id === undefined, 'session/cancel is a notification');
const modelSets = sent.filter((msg) => msg.method === 'session/set_config_option' && msg.params?.configId === 'model');
assert.equal(modelSets.length, 0, 'does not invent a model id before the user picks one');

await engine.selectModel(created.sessionId, { model: 'not-a-real-model' });
const rejected = sent.filter(
  (msg) => msg.method === 'session/set_config_option' && msg.params?.value === 'not-a-real-model',
);
assert.equal(rejected.length, 0);
await engine.selectModel(created.sessionId, { model: 'claude-opus[1m]', reasoningEffort: 'max', contextOption: '1m' });
assert.ok(
  sent.some(
    (msg) => msg.method === 'session/set_config_option' && msg.params?.value === 'claude-opus[1m]',
  ),
);
const observed = await engine.observeSession(created.sessionId);
assert.equal(observed.projections.values.modelSelection.next.model, 'claude-opus[1m]');
assert.equal(observed.projections.values.modelSelection.next.reasoningEffort, 'max');
assert.equal(observed.projections.values.modelSelection.next.contextOption, '1m');
assert.equal(observed.projections.values.contextPressure.contextWindow, 1_000_000);

// Verify multi-config model discovery across ~/.claude/settings.json & ~/.claude.backup/settings.json
mkdirSync(join(root, '.claude'), { recursive: true });
mkdirSync(join(root, '.claude.backup'), { recursive: true });
writeFileSync(
  join(root, '.claude', 'settings.json'),
  JSON.stringify({
    env: {
      ANTHROPIC_MODEL: 'claude-opus-5[1M]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5[1M]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5',
    },
  }),
);
writeFileSync(
  join(root, '.claude.backup', 'settings.json'),
  JSON.stringify({
    env: {
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'ofox/anthropic/claude-opus-4.6',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'ofox/anthropic/claude-sonnet-4.6',
    },
  }),
);
const catalog = await engine.fetchModelCatalog();
const backupGroup = catalog.groups.find((g) => g.id === 'backup');
assert.ok(backupGroup, 'backup config is its own group');
const opusModel = backupGroup.models.find(
  (m) => m.wireModel === 'ofox/anthropic/claude-opus-4.6' || String(m.id).endsWith('ofox/anthropic/claude-opus-4.6'),
);
assert.ok(opusModel, 'discovers models from secondary backup config');
assert.ok(Array.isArray(opusModel?.reasoning?.efforts) && opusModel.reasoning.efforts.length >= 5, 'populates reasoning.efforts');
assert.ok(Array.isArray(opusModel?.context?.options) && opusModel.context.options.length === 2, 'populates context.options (200K/1M)');
assert.equal(opusModel?.contextWindow, 200_000, 'populates contextWindow');
const primaryGroup = catalog.groups.find((g) => g.id === 'default');
assert.ok(primaryGroup, 'the live settings.json stays in its own group');
assert.ok(
  primaryGroup.models.some((m) => String(m.wireModel || m.id).includes('claude-sonnet-5')),
  'primary group keeps its own sonnet',
);
assert.ok(
  !primaryGroup.models.some((m) => String(m.wireModel || '').includes('ofox/')),
  'backup models are not mixed into the live config',
);

{
  const { scanLocalClaudeModels } = await import('../dist/engines/claude/models.js');
  const profileHome = join(root, 'profile-home');
  const profileClaude = join(profileHome, '.claude');
  mkdirSync(profileClaude, { recursive: true });
  writeFileSync(
    join(profileClaude, 'settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'kiro-local',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
        ANTHROPIC_MODEL: 'claude-opus-5-5[1m]',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5[1m]',
        ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'Claude Opus 5.5',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'Claude Sonnet 5.5',
      },
    }),
  );
  writeFileSync(
    join(profileClaude, 'settings.thirdparty.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'https://gateway.example.com/gw',
        ANTHROPIC_MODEL: 'claude-opus-5-5',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
        ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'Claude Opus 5.5',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2',
        ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: 'Claude Fable 5.2',
      },
    }),
  );
  const scanned = await scanLocalClaudeModels({ env: { HOME: profileHome } });
  const kiro = scanned.profiles.find((profile) => profile.id === 'kiro');
  const third = scanned.profiles.find((profile) => profile.id === 'thirdparty');
  assert.equal(kiro?.label, 'Kiro');
  assert.equal(kiro?.isDefault, true);
  assert.equal(third?.label, 'THIRDPARTY');
  assert.equal(kiro?.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3456');
  assert.equal(third?.env.ANTHROPIC_BASE_URL, 'https://gateway.example.com/gw');
  const kiroOpus = kiro.models.find((model) => model.wireModel === 'claude-opus-5-5');
  const thirdOpus = third.models.find((model) => model.wireModel === 'claude-opus-5-5');
  const thirdFable = third.models.find((model) => model.wireModel === 'claude-fable-5-2');
  assert.ok(kiroOpus && thirdOpus && kiroOpus.id !== thirdOpus.id, 'the same model id stays distinct per config');
  assert.equal(kiroOpus.name, 'Claude Opus 5.5');
  assert.equal(thirdFable?.name, 'Claude Fable 5.2');
  assert.equal(scanned.profileEnvsByModel.get(thirdOpus.id.toLowerCase())?.ANTHROPIC_BASE_URL, 'https://gateway.example.com/gw');
  assert.equal(scanned.profileEnvsByModel.get('claude-opus-5-5')?.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3456');
}

const rewind = await engine.rewindSession(created.sessionId, { steps: 1 });
assert.equal(rewind.rewound, false);
assert.match(rewind.reason, /JSONL/);

engine.ingestConfigOptions([
  {
    id: 'effort',
    currentValue: 'max',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }],
  },
  { id: 'fast', currentValue: 'true', options: [{ value: 'true' }, { value: 'false' }] },
]);
const unsetClaude = {};
engine.settleNewSessionDefaults(unsetClaude);
assert.equal(unsetClaude.reasoningEffort, 'high');
assert.equal(unsetClaude.fastMode, 'off');
const chosenClaude = { reasoningEffort: 'max', fastMode: 'on' };
engine.settleNewSessionDefaults(chosenClaude);
assert.equal(chosenClaude.reasoningEffort, 'max');
assert.equal(chosenClaude.fastMode, 'on');

engine.handleUpdate({
  sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  update: {
    sessionUpdate: 'usage_update',
    used: 64_000,
    size: 200_000,
    _meta: { '_claude/model': 'claude-opus-5-5[1m]' },
  },
});
const claudeTotals = engine.sessionTotals(created.sessionId);
assert.equal(claudeTotals?.contextTokens, 64_000, 'Claude sessionTotals reports measured contextTokens for reply footer');
assert.equal(engine.sessions.get(created.sessionId).liveModel, 'claude-opus-5-5[1m]', 'tracks live model from usage_update _meta');

// Verify subagent isolation (_meta.claudeCode.parentToolUseId), heartbeat name preservation, compaction tool call, and queue->steer
const { mergeClaudeCatalogModels } = await import('../dist/engines/claude/models.js');
const dedupedModels = mergeClaudeCatalogModels(
  [
    { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6' },
    { id: 'claude-sonnet-4-6[1m]', name: 'Sonnet 4.6 (1M context)' },
    { id: 'claude-sonnet-4.6', name: 'claude-sonnet-4.6' },
  ],
  [{ id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6' }],
);
assert.equal(dedupedModels.length, 1, 'deduplicates dotted/hyphenated/[1m] model variants cleanly');
assert.equal(dedupedModels[0].context?.defaultContext, '1m', 'preserves 1m default context from [1m] variant');

const subFrames = [];
const subEvents = [];
const subRpc = [];
let finishFirstPrompt;
const subEngine = new ClaudeEngine({
  log: { info() {}, warn() {}, debug() {}, error() {} },
  env: { ...process.env, FEISHU_CHANNEL_DIR: stateDir, HOME: root },
  historyRoot: join(root, 'empty-history'),
  probe: () => ({ online: true, authenticated: true }),
  getConfig: () => ({ approvalMode: 'auto', defaultWorkspace: root }),
  emitStream: (f) => subFrames.push(f),
  emitSessionEvent: (_s, ev) => subEvents.push(ev),
  spawnImpl: mockSpawn((msg, send) => {
    subRpc.push(msg);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, _meta: { steering: { supported: true } } } });
      return;
    }
    if (msg.method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
          configOptions: [
            { id: 'model', currentValue: 'default', options: [{ value: 'default', name: 'Default', description: 'claude-opus-5-5[1m]' }, { value: 'claude-opus-4.8', name: 'Opus 4.8' }, { value: 'claude-opus-4-8[1m]', name: 'Opus 4.8 1M' }] },
            { id: 'effort', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
          ],
        },
      });
      return;
    }
    if (msg.method === 'session/set_config_option') {
      if (msg.params?.configId === 'model' && msg.params?.value === 'claude-opus-4.8[1m]') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'hyphenated 1m required' } });
        return;
      }
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === '_session/steering') {
      send({ jsonrpc: '2.0', id: msg.id, result: { outcome: 'steered' } });
      return;
    }
    if (msg.method === 'session/prompt') {
      const sid = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      if (!finishFirstPrompt) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'agent-call-1',
              title: 'Explore codebase',
              _meta: { claudeCode: { toolName: 'Agent' } },
              rawInput: { description: 'Explore codebase' },
              status: 'pending',
            },
          },
        });
        // Heartbeat with child toolName ('Bash') on the parent Agent call must NOT overwrite 'subagent'
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'agent-call-1',
              status: 'in_progress',
              _meta: { claudeCode: { toolName: 'Bash', toolResponse: { elapsedTimeSeconds: 5 } } },
            },
          },
        });
        // Subagent internal thought & message chunks must stream into tool/progress, NOT top-level reply text
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg_subagent_internal',
              _meta: { claudeCode: { parentToolUseId: 'agent-call-1' } },
              content: { type: 'text', text: 'SUBAGENT_INTERNAL_TEXT_SHOULD_NOT_LEAK' },
            },
          },
        });
        // Compaction tool call updates contextUsedTokens and emits compaction/prune
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'compact-1',
              status: 'completed',
              _meta: { claudeCode: { toolName: 'compact' } },
              rawOutput: { preTokens: 120_000, postTokens: 30_000 },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'agent-call-1',
              status: 'completed',
              _meta: { claudeCode: { toolName: 'Agent' } },
              content: [{ type: 'content', content: { type: 'text', text: '子代理最终报告' } }],
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg_root_final',
              content: { type: 'text', text: '主代理最终结论' },
            },
          },
        });
        finishFirstPrompt = () => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
    }
  }),
});

const subCreated = await subEngine.create({ cwd: root, title: 'Claude 子代理测试' });
const p1 = subEngine.prompt({ sessionId: subCreated.sessionId, text: '排查架构', requestId: 'req-1' });
await new Promise((r) => setTimeout(r, 30));

// Default effort='default' from ACP is promoted to 'high' so UI '思考：高' matches actual SDK effort
assert.ok(
  subRpc.some((m) => m.method === 'session/set_config_option' && m.params?.configId === 'effort' && m.params?.value === 'high'),
  'applies effort=high when ACP reports unpinned default effort',
);

// Mid-turn prompt queues cleanly into queuedTurns instead of silently auto-steering without queue cleanup
const p2 = subEngine.prompt({ sessionId: subCreated.sessionId, text: '顺便看下日志', requestId: 'req-2' });
// The first turn is still running (its `session/prompt` is held until `finishFirstPrompt`), and the
// second message is admitted anyway: the Feishu chat chain is no longer held for a whole turn.
const admittedSecond = await Promise.race([p2, new Promise((r) => setTimeout(() => r('held'), 200))]);
assert.notEqual(admittedSecond, 'held', 'a mid-turn message is admitted without waiting for the running turn');
assert.equal(admittedSecond.accepted, true);
await new Promise((r) => setTimeout(r, 15));
assert.equal(subEngine.queuedMessages(subCreated.sessionId).length, 1, 'mid-turn prompt enters queuedTurns');
assert.ok(
  subEvents.some((e) => e.type === 'agent/inbox/spliced' && e.data?.target === 'next-turn'),
  'emits next-turn inbox splice for Feishu queue panel',
);
await subEngine.updateQueue({ sessionId: subCreated.sessionId, itemId: 'req-2', action: 'steer' });
assert.ok(subRpc.some((m) => m.method === '_session/steering'), 'clicking steer invokes _session/steering');
assert.ok(
  subEvents.some((e) => e.type === 'agent/inbox/spliced' && e.data?.target === 'next-step' && e.data?.consumedInFlight === true),
  'steer emits next-step splice with consumedInFlight=true',
);

finishFirstPrompt();
const [res1, res2] = await Promise.all([p1.then((t) => t.done), p2.then((t) => t.done)]);
assert.equal(res1.replyText, '主代理最终结论', 'subagent internal text never leaks into final replyText');
assert.equal(res2.status, 'steered');
assert.equal(
  subFrames.some((f) => f.frame?.chunk?.type === 'text-delta' && String(f.frame.chunk.text).includes('SUBAGENT_INTERNAL_TEXT')),
  false,
  'subagent internal text never streams as top-level text-delta',
);
assert.ok(
  subEvents.some((e) => e.type === 'tool/progress' && e.data?.callId === 'agent-call-1' && e.data?.delta?.includes('SUBAGENT_INTERNAL_TEXT')),
  'subagent internal chunks stream as tool/progress on parent Agent call',
);
assert.equal(
  subEvents.some((e) => e.type === 'tool/call' && e.data?.callId === 'agent-call-1' && e.data?.name === 'bash'),
  false,
  'heartbeat progress beat never overwrites parent subagent tool name with bash',
);
assert.ok(
  subEvents.some((e) => e.type === 'tool/progress' && e.data?.callId === 'agent-call-1' && e.data?.elapsedSeconds === 5),
  'a contentless heartbeat surfaces as tool/progress carrying the elapsed clock',
);
assert.ok(
  subEvents.some((e) => e.type === 'compaction/prune' && e.data?.shadowedTokenCount === 90_000),
  'Claude compact tool call emits compaction/prune with exact saved tokens',
);
assert.deepEqual(
  subEngine.sessions.get(subCreated.sessionId).turnAnchors,
  ['msg_root_final'],
  'turnAnchors records root messageId, ignoring subagent messageId',
);

// Dotted model ID ('claude-opus-4.8') + 1M context automatically falls back to hyphenated 'claude-opus-4-8[1m]'
await subEngine.selectModel(subCreated.sessionId, { model: 'claude-opus-4.8', contextOption: '1m' });
await new Promise((r) => setTimeout(r, 20));
assert.ok(
  subRpc.some((m) => m.method === 'session/set_config_option' && m.params?.configId === 'model' && m.params?.value === 'claude-opus-4-8[1m]'),
  'switches dotted model to hyphenated [1m] wire ID accepted by adapter',
);
subEngine.dispose();

await engine.rename(created.sessionId, '重命名后的 Claude 会话');
assert.ok(
  sessionEvents.some((e) => e.type === 'session/title' && e.data?.title === '重命名后的 Claude 会话' && e.data?.source === 'manual'),
  'Claude rename emits manual session/title event',
);

engine.dispose();

// Local-history sessions register their directory as a workspace so `/resume` can list them,
// except for temp/gone directories and workspaces the user removed.
{
  const { EngineHub } = await import('../dist/engines/hub.js');
  const lasting = process.cwd();
  const removed = join(lasting, 'scripts');
  const ensured = [];
  const registry = {
    ensurePath: (path) => (path === removed ? undefined : ensured.push(path)),
    list: () => ensured.map((path) => ({ id: path, path, sessionIds: [] })),
  };
  const sessions = new Map([
    ['claude-a', { sessionId: 'claude-a', cwd: lasting, external: true }],
    ['claude-b', { sessionId: 'claude-b', cwd: root, external: true }],
    ['claude-c', { sessionId: 'claude-c', cwd: '/definitely/not/here', external: true }],
    ['claude-d', { sessionId: 'claude-d', cwd: removed, external: true }],
    ['claude-e', { sessionId: 'claude-e', cwd: '/also/missing', external: true, touched: true }],
  ]);
  const fakeHub = { engines: new Map([['claude', { sessions }]]), dsh: { hasNativeHost: () => false } };
  const listed = EngineHub.prototype.wrapWorkspaceRegistry.call(fakeHub, registry).list();
  assert.deepEqual(ensured.sort(), ['/also/missing', lasting].sort(), 'external sessions surface lasting dirs only');
  assert.deepEqual(listed.find((ws) => ws.path === lasting).sessionIds, ['claude-a'], 'workspace lists the synced session');
}

// The listing and resume use the original project, even after a terminal turn changed directory.
{
  const historyRoot = mkdtempSync(join(tmpdir(), 'feishu-claude-order-'));
  const profile = join(historyRoot, 'claude-profile');
  const dir = join(profile, 'projects', '-work-order');
  const cwd = process.cwd();
  const laterCwd = join(cwd, 'scripts');
  mkdirSync(dir, { recursive: true });
  const rawId = '44444444-4444-4444-4444-444444444444';
  const transcript = join(dir, `${rawId}.jsonl`);
  writeFileSync(
    transcript,
    [
      { type: 'user', cwd, sessionId: rawId, message: { content: '排序检查' } },
      { type: 'assistant', cwd: laterCwd, sessionId: rawId, message: { content: 'x'.repeat(70_000) } },
      { type: 'user', cwd: laterCwd, sessionId: rawId, message: { content: '从子目录跟进' } },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n',
  );
  const closedAt = new Date(Date.now() - 5 * 60_000);
  utimesSync(transcript, closedAt, closedAt);
  const wire = [];
  const log = { info() {}, warn() {}, debug() {}, error() {} };
  const orderEngine = new ClaudeEngine({
    log,
    env: { ...process.env, FEISHU_CHANNEL_DIR: historyRoot, HOME: historyRoot },
    getConfig: () => ({ claudeEnv: [`CLAUDE_CONFIG_DIR=${profile}`] }),
    probe: () => ({ online: true, authenticated: true }),
    spawnImpl: mockSpawn((message, send) => {
      wire.push(message);
      if (!message.method || message.id === undefined) return;
      const result = message.method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} }
        : message.method === 'session/resume' ? { sessionId: rawId }
        : message.method === 'session/prompt' ? { stopReason: 'end_turn' }
        : {};
      send({ jsonrpc: '2.0', id: message.id, result });
    }),
  });
  orderEngine.loaded = true;
  orderEngine.importHistory();
  const sessionId = `claude:${rawId}`;
  const rec = orderEngine.sessions.get(sessionId);
  assert.ok(rec, 'imports from the same CLAUDE_CONFIG_DIR the adapter receives');
  assert.equal(rec.cwd, cwd, 'the original project owns the transcript');
  rec.cwd = laterCwd;
  rec.touched = true;
  rec.updatedAt = 1000;
  const { EngineHub } = await import('../dist/engines/hub.js');
  const { HarnessAdapter } = await import('../dist/channels/feishu/commands/harness.js');
  const { SessionRouter } = await import('../dist/channels/feishu/bridge/session/router.js');
  const { openState } = await import('../dist/shared/store.js');
  const hub = { dsh: { hasNativeHost: () => false }, engines: new Map([['claude', orderEngine]]), driverForSession: () => orderEngine };
  const controller = EngineHub.prototype.wrapController.call(hub, { isStandalone: true });
  const ctx = { get: (service) => service === 'sessionController' ? controller : undefined };
  const harness = new HarnessAdapter({ ctx, log });
  const state = await openState({ log, env: { DSH_PROFILE_DIR: join(historyRoot, 'feishu') } });
  try {
    const [listed] = await harness.listSessions(undefined, { engine: 'claude', refreshHistory: true });
    assert.equal(listed.sessionId, sessionId);
    assert.equal(listed.cwd, cwd, 'picker refresh repairs the previously imported project');
    assert.ok(rec.updatedAt > 1000, 'touched session follows transcript mtime');
    const before = rec.updatedAt;
    rec.title = '未命名会话';
    orderEngine.adoptModelTitle(rec.sessionId, rec, '后台生成的标题', true);
    assert.equal(rec.title, '后台生成的标题');
    assert.equal(rec.updatedAt, before, 'title adoption keeps ordering');

    const router = new SessionRouter({ ctx, state, config: {}, log });
    await router.bindExisting('oc_history', listed.sessionId, { cwd: listed.cwd });
    await router.prompt({ conversationKey: 'oc_history', text: '从手机继续', requestId: 'history-followup' });
    await orderEngine.turnChains.get(sessionId);
    const resumed = wire.find((message) => message.method === 'session/resume');
    assert.equal(resumed?.params?.sessionId, rawId);
    assert.equal(resumed.params.cwd, cwd);
    assert.ok(wire.some((message) => message.method === 'session/prompt' && message.params.sessionId === rawId));
    assert.ok(!wire.some((message) => message.method === 'session/new'), 'continuation does not create a different session');
  } finally {
    orderEngine.dispose();
    await state.dispose();
    rmSync(historyRoot, { recursive: true, force: true });
  }
}

// --- AIR asyncTasks: capability declaration, meta shim, background registry, Read compensation ---
{
  const { AirMetaShim } = await import('../dist/engines/acp/air-meta-shim.js');
  const shim = new AirMetaShim();
  // First frame carries the name; later frames are stripped by the adapter's ChangedMetaFilter.
  const first = shim.apply({
    sessionUpdate: 'tool_call', toolCallId: 't1', status: 'pending',
    _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: 'parent-1' } },
  });
  assert.equal(first._meta.claudeCode.toolName, 'Bash', 'first frame keeps its meta');
  const stripped = shim.apply({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' });
  assert.equal(stripped._meta.claudeCode.toolName, 'Bash', 'stripped update gets the name back');
  assert.equal(stripped._meta.claudeCode.parentToolUseId, 'parent-1', 'subagent parent survives the strip');
  // A new air key merges without losing the old ones; terminal data passes through untouched.
  const withAir = shim.apply({
    sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed',
    _meta: { jetbrains: { air: { asyncTasks: { backgrounded: true } } }, terminal_exit: { terminal_id: 't1', exit_code: 0 } },
  });
  assert.equal(withAir._meta.claudeCode.toolName, 'Bash', 'claudeCode survives an air-only frame');
  assert.equal(withAir._meta.jetbrains.air.asyncTasks.backgrounded, true, 'air key kept');
  assert.equal(withAir._meta.terminal_exit.exit_code, 0, 'terminal data untouched');
  // A changed value wins over the held one.
  const renamed = shim.apply({ sessionUpdate: 'tool_call_update', toolCallId: 't1', _meta: { claudeCode: { toolName: 'Read' } } });
  assert.equal(renamed._meta.claudeCode.toolName, 'Read', 'latest value wins');
  assert.equal(renamed._meta.claudeCode.parentToolUseId, 'parent-1', 'unchanged sibling still re-stamped');
  // Non-tool frames pass through; reset forgets everything (adapter respawn).
  const chunk = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } };
  assert.equal(shim.apply(chunk), chunk, 'non-tool frame untouched');
  shim.reset();
  const afterReset = shim.apply({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
  assert.equal(afterReset._meta, undefined, 'reset drops held meta');

  // The driver declares asyncTasks and tracks the lifecycle on the session record.
  const bgRoot = mkdtempSync(join(tmpdir(), 'feishu-claude-bg-'));
  const sampleFile = join(bgRoot, 'sample.txt');
  writeFileSync(sampleFile, 'alpha\nbeta\ngamma\n');
  const bgEngine = new ClaudeEngine({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    env: { ...process.env, FEISHU_CHANNEL_DIR: bgRoot, HOME: bgRoot },
    historyRoot: join(bgRoot, 'empty'),
    probe: () => ({ online: true, authenticated: true }),
    getConfig: () => ({ approvalMode: 'manual', defaultWorkspace: bgRoot }),
    emitStream: () => {},
    emitSessionEvent: () => {},
  });
  const caps = bgEngine.buildClient('claude:bg-test', bgRoot).customClientCapabilities;
  assert.deepEqual(caps._meta.jetbrains.air, { version: 1, capabilities: ['asyncTasks'] }, 'driver declares AIR asyncTasks');

  // Restore the legacy Map serialized as {} before the first spawn of a resumed session.
  const sid = 'claude:bg-test';
  writeFileSync(bgEngine.file, JSON.stringify({ sessions: { [sid]: { sessionId: sid, bgTasks: {} } } }));
  await bgEngine.ensureLoaded();
  const rec = bgEngine.sessions.get(sid);
  assert.equal(rec.bgTasks, undefined, 'restart discards the dead adapter registry');
  bgEngine.trackBackgroundTask(rec, 'async_task_spawned', {
    asyncTaskId: 'task-1', name: 'sleep 20', taskType: 'shell', description: 'sleep 20',
    toolCallId: 'call-9', canStop: true,
  });
  assert.equal(rec.bgTasks.get('task-1').state, 'running', 'spawn registers a running task');
  bgEngine.trackBackgroundTask(rec, 'async_task_progress', { asyncTaskId: 'task-1', outputFilePath: '/tmp/out.log' });
  assert.equal(rec.bgTasks.get('task-1').outputFilePath, '/tmp/out.log', 'progress merges the output path');
  assert.equal(rec.bgTasks.get('task-1').name, 'sleep 20', 'progress keeps the name');
  bgEngine.trackBackgroundTask(rec, 'async_task_state_update', { asyncTaskId: 'task-1', state: 'completed', summary: 'exit 0' });
  assert.equal(rec.bgTasks.get('task-1').state, 'completed', 'terminal state recorded');
  assert.equal(rec.bgTasks.get('task-1').summary, 'exit 0', 'summary recorded');
  // Unknown task ids are ignored, never crash.
  bgEngine.trackBackgroundTask(rec, 'async_task_state_update', { asyncTaskId: 'ghost', state: 'completed' });
  assert.equal(rec.bgTasks.size, 1, 'unknown id ignored');

  await bgEngine.persist();
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(bgEngine.file, 'utf8')).sessions[sid], 'bgTasks'), false, 'runtime registry never reaches disk');
  assert.equal(rec.bgTasks.size, 1, 'persist leaves the live registry intact');

  // Read compensation: a stripped terminal Read frame gets its numbered text rebuilt from disk.
  const prev = { name: 'read', args: { file_path: sampleFile } };
  const strippedRead = { sessionUpdate: 'tool_call_update', toolCallId: 'call-r', status: 'completed', content: [], locations: [{ path: sampleFile }] };
  const enriched = bgEngine.enrichToolUpdate('claude:bg-test', strippedRead, prev);
  const text = enriched.content[0].content.text;
  assert.match(text, /1\talpha/, 'rebuilt Read text is line-numbered');
  assert.match(text, /3\tgamma/, 'all lines present');
  // offset/limit are honored; a frame that already has text is left alone.
  const sliced = bgEngine.enrichToolUpdate('claude:bg-test', { ...strippedRead }, { name: 'read', args: { file_path: sampleFile, offset: 2, limit: 1 } });
  assert.equal(sliced.content[0].content.text, '2\tbeta', 'offset/limit slice honored');
  const withText = { ...strippedRead, content: [{ type: 'content', content: { type: 'text', text: 'kept' } }] };
  assert.equal(bgEngine.enrichToolUpdate('claude:bg-test', withText, prev), withText, 'existing text untouched');
  const missing = bgEngine.enrichToolUpdate('claude:bg-test', { ...strippedRead, locations: [{ path: join(bgRoot, 'gone.txt') }] }, { name: 'read', args: {} });
  assert.equal(missing.content.length, 0, 'unreadable file leaves the frame unchanged');
  const bashFrame = { sessionUpdate: 'tool_call_update', toolCallId: 'call-b', status: 'completed', content: [] };
  assert.equal(bgEngine.enrichToolUpdate('claude:bg-test', bashFrame, { name: 'bash', args: {} }), bashFrame, 'non-Read untouched');
  // The registry is process state: never written to disk, and a stale `{}` from an older build
  // (a JSON'd Map) is replaced on the next lookup instead of throwing `tasks.get is not a function`.
  const stale = { sessionId: 'claude:bg-stale', bgTasks: {} };
  bgEngine.trackBackgroundTask(stale, 'async_task_spawned', { asyncTaskId: 'x', name: 'n', taskType: 'shell' });
  assert.ok(stale.bgTasks instanceof Map && stale.bgTasks.get('x').state === 'running', 'a stale {} registry is replaced');
  bgEngine.sessions.set('claude:bg-test', { ...rec, sessionId: 'claude:bg-test', touched: true });
  await bgEngine.persist();
  const onDisk = JSON.parse(readFileSync(bgEngine.file, 'utf8'));
  assert.equal('bgTasks' in (onDisk.sessions['claude:bg-test'] ?? {}), false, 'the registry is not persisted');
  assert.ok(bgEngine.sessions.get('claude:bg-test').bgTasks instanceof Map, 'the live record keeps its Map');
  const reloaded = new ClaudeEngine({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    env: { ...process.env, FEISHU_CHANNEL_DIR: bgRoot, HOME: bgRoot },
    historyRoot: join(bgRoot, 'empty'),
    probe: () => ({ online: true, authenticated: true }),
    getConfig: () => ({ approvalMode: 'manual', defaultWorkspace: bgRoot }),
  });
  writeFileSync(bgEngine.file, JSON.stringify({ sessions: { 'claude:bg-old': { sessionId: 'claude:bg-old', bgTasks: {} } } }));
  await reloaded.ensureLoaded();
  assert.equal(reloaded.sessions.get('claude:bg-old').bgTasks, undefined, 'an old {} is dropped on load');
  reloaded.dispose();
  bgEngine.dispose();
  rmSync(bgRoot, { recursive: true, force: true });
}

// --- the background follow-up cycle: a synthetic turn for post-task model output ---
{
  const cycleRoot = mkdtempSync(join(tmpdir(), 'feishu-claude-cycle-'));
  const events = [];
  const frames = [];
  const cycleEngine = new ClaudeEngine({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    env: { ...process.env, FEISHU_CHANNEL_DIR: cycleRoot, HOME: cycleRoot },
    historyRoot: join(cycleRoot, 'empty'),
    probe: () => ({ online: true, authenticated: true }),
    getConfig: () => ({ approvalMode: 'manual', defaultWorkspace: cycleRoot }),
    emitStream: (frame) => frames.push(frame),
    emitSessionEvent: (_session, event) => events.push(event),
  });
  const sid = 'claude:cycle-test';
  const rec = { sessionId: sid, cwd: cycleRoot };
  cycleEngine.sessions.set(sid, rec);
  const chunk = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台命令已完成' } };

  // No background tasks → no synthetic turn: an idle session's stray chunk stays dropped.
  cycleEngine.beforeSessionUpdate(sid, rec, 'agent_message_chunk', chunk);
  assert.equal(events.length, 0, 'no tasks, no cycle');

  // A running user prompt owns its chunks: promptInFlight true → no cycle.
  cycleEngine.trackBackgroundTask(rec, 'async_task_spawned', { asyncTaskId: 't1', name: 'sleep', taskType: 'shell' });
  events.length = 0;
  cycleEngine.activeTurns.set(sid, { promptInFlight: true, aborted: false });
  cycleEngine.beforeSessionUpdate(sid, rec, 'agent_message_chunk', chunk);
  assert.equal(events.length, 0, 'a running prompt keeps its chunks');
  cycleEngine.activeTurns.delete(sid);

  // No active turn + tasks present → the cycle opens: turn/start + stream start.
  cycleEngine.beforeSessionUpdate(sid, rec, 'agent_message_chunk', chunk);
  assert.ok(events.some((e) => e.type === 'turn/start' && e.data?.bgCycle === true), 'the cycle opens a turn of its own');
  assert.ok(frames.some((f) => f.frame?.type === 'start'), 'the stream starts for the new card');
  assert.ok(cycleEngine.activeTurns.get(sid)?.bgCycle === true, 'the synthetic turn is marked');
  // A second chunk re-arms the quiet window, never opens a second turn.
  cycleEngine.beforeSessionUpdate(sid, rec, 'agent_message_chunk', chunk);
  assert.equal(events.filter((e) => e.type === 'turn/start').length, 1, 'one cycle, not one per chunk');
  // A real user turn preempts the cycle: turn/end for the synthetic, then the user's own start.
  cycleEngine.onTurnStart(sid, {});
  assert.ok(events.some((e) => e.type === 'turn/end'), 'the cycle ends when a real turn starts');
  assert.equal(cycleEngine.activeTurns.has(sid), false, 'no synthetic turn left behind');
  // The settling window (prompt resolved, turn not yet deleted) also opens a cycle.
  cycleEngine.activeTurns.set(sid, { promptInFlight: false, aborted: false });
  events.length = 0;
  cycleEngine.beforeSessionUpdate(sid, rec, 'agent_message_chunk', chunk);
  assert.ok(events.some((e) => e.type === 'turn/start' && e.data?.bgCycle === true), 'the settling window opens a cycle too');
  // Subagent chunks never open a cycle.
  cycleEngine.onTurnStart(sid, {});
  events.length = 0;
  cycleEngine.beforeSessionUpdate(sid, rec, 'agent_message_chunk', { ...chunk, _meta: { claudeCode: { parentToolUseId: 'p1' } } });
  assert.equal(events.length, 0, 'a subagent chunk is not the follow-up');
  cycleEngine.dispose();
  rmSync(cycleRoot, { recursive: true, force: true });
}

// Exercise the bundled renderer, not a mock: end_turn checks the emitted IDs left in this set.
{
  const { register } = await import('node:module');
  const url = import.meta.resolve('@agentclientprotocol/claude-agent-acp/dist/acp-agent.js');
  register(new URL('../dist/engines/claude/advisor-result-loader.js', import.meta.url), { data: url });
  const { toAcpNotifications } = await import(url);
  const cache = {};
  const emittedToolCalls = new Set();
  const render = (blocks) => toAcpNotifications(blocks, 'assistant', 'test', cache, {}, console, { emittedToolCalls, registerHooks: false });
  for (const id of ['plain', 'redacted', 'failed', 'missing']) {
    render([{ type: 'server_tool_use', id, name: 'advisor', input: {} }]);
    assert.ok(emittedToolCalls.has(id));
  }
  for (const [id, type] of [['redacted', 'advisor_redacted_result'], ['plain', 'advisor_result'], ['failed', 'advisor_tool_result_error']]) {
    const content = id === 'plain' ? { type, text: 'plain advice' } : id === 'redacted' ? { type, encrypted_content: 'opaque-test-data' } : { type, error_code: 'unavailable' };
    const events = render([{ type: 'advisor_tool_result', tool_use_id: id, content }]);
    assert.ok(events.some(({ update }) => update.toolCallId === id && update.status === (id === 'failed' ? 'failed' : 'completed')));
    assert.ok(JSON.stringify(events).includes(id === 'plain' ? 'plain advice' : id === 'redacted' ? 'opaque-test-data' : 'unavailable'));
  }
  assert.deepEqual([...emittedToolCalls], ['missing']);
}

rmSync(root, { recursive: true, force: true });
console.log('claude engine checks passed');
