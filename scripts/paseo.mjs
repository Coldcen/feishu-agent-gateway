#!/usr/bin/env node
/**
 * Paseo mapping contract: provider/model qualification, model catalogs, tool detail, permission and
 * question translation, plus the text-delta rule that keeps cumulative timeline snapshots from
 * duplicating the answer.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';

const models = await import('../dist/engines/paseo/models.js');
const probe = await import('../dist/engines/paseo/probe.js');

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok   ${name}`);
}

test('provider/model qualification preserves nested model ids', () => {
  assert.equal(models.qualifyModel('codex', 'oneai/gpt-6.1-sol'), 'codex/oneai/gpt-6.1-sol');
  assert.equal(models.qualifyModel('codex', 'codex/oneai/gpt-6.1-sol'), 'codex/oneai/gpt-6.1-sol');
  assert.deepEqual(models.splitProviderModel('codex/oneai/gpt-6.1-sol'), {
    provider: 'codex',
    model: 'oneai/gpt-6.1-sol',
  });
  assert.deepEqual(models.normalizeSelection('codex', 'oneai/gpt-6.1-sol'), {
    provider: 'codex',
    model: 'oneai/gpt-6.1-sol',
  });
  assert.deepEqual(models.selectionFromAgent({ provider: 'claude', model: 'claude-opus-5-5' }), {
    provider: 'claude',
    model: 'claude-opus-5-5',
  });
});

test('provider snapshots become gateway model groups with a usable default', () => {
  const catalog = models.modelCatalogFromSnapshot(
    {
      entries: [
        {
          provider: 'codex',
          status: 'ready',
          enabled: true,
          label: 'Codex',
          models: [
            {
              id: 'oneai/gpt-6.1-sol',
              label: 'GPT-6.1 Sol',
              isDefault: true,
              thinkingOptions: [
                { id: 'medium', label: '中' },
                { id: 'high', label: '高' },
              ],
              contextWindowMaxTokens: 400000,
            },
          ],
        },
        {
          provider: 'claude',
          status: 'ready',
          enabled: true,
          models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }],
        },
        {
          provider: 'broken',
          status: 'error',
          enabled: true,
          error: 'not logged in',
          models: [],
        },
      ],
    },
    {},
  );
  assert.equal(catalog.groups.length, 2);
  assert.equal(catalog.groups[0].id, 'codex');
  assert.equal(catalog.groups[0].models[0].reasoning.efforts.length, 2);
  assert.equal(catalog.groups[0].models[0].contextWindow, 400000);
  assert.deepEqual(catalog.default, { provider: 'codex', model: 'oneai/gpt-6.1-sol' });
  assert.equal(catalog.failures[0].provider, 'broken');
});

test('configured default wins when the provider and model exist', () => {
  const catalog = models.modelCatalogFromSnapshot(
    {
      entries: [
        {
          provider: 'codex',
          status: 'ready',
          enabled: true,
          models: [{ id: 'oneai/gpt-6.1-sol' }],
        },
        {
          provider: 'claude',
          status: 'ready',
          enabled: true,
          models: [{ id: 'claude-opus-5-5' }],
        },
      ],
    },
    { provider: 'claude', model: 'claude-opus-5-5' },
  );
  assert.deepEqual(catalog.default, { provider: 'claude', model: 'claude-opus-5-5' });
});

test('text deltas handle cumulative snapshots, repeats and fresh blocks', () => {
  assert.equal(models.incrementalDelta('', 'hello'), 'hello');
  assert.equal(models.incrementalDelta('hello', 'hello world'), ' world');
  assert.equal(models.incrementalDelta('hello world', 'hello'), '');
  assert.equal(models.incrementalDelta('hello world', 'hello world'), '');
  assert.equal(models.incrementalDelta('first message', 'second message'), 'second message');
});

test('plan approval selects the implement action; rejection denies the request', () => {
  assert.deepEqual(
    models.permissionResponseFromDecision('allowed-once', {
      kind: 'plan',
      actions: [
        { id: 'dismiss', intent: 'dismiss' },
        { id: 'implement', intent: 'implement' },
      ],
    }),
    { behavior: 'allow', selectedActionId: 'implement' },
  );
  assert.equal(models.permissionResponseFromDecision('allowed-once', { kind: 'tool' }).behavior, 'allow');
  assert.deepEqual(models.permissionResponseFromDecision('rejected'), {
    behavior: 'deny',
    message: '已拒绝',
  });
  assert.deepEqual(models.permissionResponseFromDecision('cancelled'), {
    behavior: 'deny',
    message: '已取消',
  });
});

test('question payloads are normalized and answered by header', () => {
  const questions = models.normalizeQuestions({
    questions: [
      {
        header: '部署环境',
        question: '要部署到哪个环境？',
        options: [{ label: '预发' }, { label: '生产' }],
      },
    ],
  });
  assert.equal(questions[0].header, '部署环境');
  assert.equal(questions[0].options[1].label, '生产');
  assert.deepEqual(
    models.answersFromQuestionResult(questions, {
      answers: [{ id: questions[0].id, selected: ['预发'] }],
    }),
    { 部署环境: '预发' },
  );
});

test('typed tool detail feeds approval arguments and result text', () => {
  assert.deepEqual(
    models.toolArguments({ detail: { type: 'shell', command: 'npm test', cwd: '/tmp/app' } }),
    { command: 'npm test', cwd: '/tmp/app' },
  );
  assert.deepEqual(models.toolArguments({ detail: { type: 'read', filePath: '/tmp/a.ts' } }), {
    file_path: '/tmp/a.ts',
  });
  assert.equal(
    models.toolResultText({ detail: { type: 'shell', output: 'ok\n' }, status: 'completed' }),
    'ok\n',
  );
  assert.equal(
    models.toolResultText({ status: 'failed', error: { message: 'boom' } }),
    'boom',
  );
});

test('probe finds the local credential file and defaults the daemon URL', () => {
  const home = mkdtempSync(join(tmpdir(), 'paseo-probe-'));
  mkdirSync(join(home, '.paseo'), { recursive: true });
  writeFileSync(join(home, '.paseo', 'local-credential'), 'secret');
  try {
    const env = { ...process.env, HOME: home, PASEO_HOME: '' };
    assert.equal(probe.inspectPaseoCredential({ env }).authenticated, true);
    assert.equal(probe.resolvePaseoUrl({}, env), 'ws://127.0.0.1:6767/ws');
    const status = probe.probePaseoAgent({ env });
    assert.equal(status.id, 'paseo');
    assert.equal(status.online, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('configured paseoHome drives credential, pid and URL resolution', () => {
  const home = mkdtempSync(join(tmpdir(), 'paseo-home-'));
  const otherHome = mkdtempSync(join(tmpdir(), 'paseo-other-'));
  mkdirSync(join(home, 'paseo'), { recursive: true });
  writeFileSync(join(home, 'paseo', 'local-credential'), 'custom-secret');
  writeFileSync(
    join(home, 'paseo', 'paseo.pid'),
    JSON.stringify({ pid: process.pid, listen: '127.0.0.1:7777', serverId: 'srv_custom' }),
  );
  try {
    const env = { ...process.env, HOME: otherHome, PASEO_HOME: '' };
    const config = { paseoHome: join(home, 'paseo') };
    assert.equal(probe.inspectPaseoCredential({ env, config }).authenticated, true);
    assert.equal(probe.resolvePaseoUrl(config, env), 'ws://127.0.0.1:7777/ws');
    const info = probe.readPaseoDaemonInfo(env, config.paseoHome);
    assert.equal(info.pid, process.pid);
    assert.equal(info.serverId, 'srv_custom');
    const status = probe.probePaseoAgent({ env, config });
    assert.equal(status.online, true);
    assert.equal(status.version, 'srv_custom');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(otherHome, { recursive: true, force: true });
  }
});

console.log(`${passed}/${passed} checks passed`);
