#!/usr/bin/env node
/**
 * `feishu-gateway logs triage`: build tags on log lines, and grouping warnings by whether the running
 * build still writes them.
 */
import assert from 'node:assert/strict';

const { createLogger, setLogBuild } = await import('../dist/shared/log.js');
const { triageLog, signatureOf, parseWindow, formatTriage } = await import('../dist/gateway/log-triage.js');

// --- the logger stamps build and level -------------------------------------------------------------

{
  const lines = [];
  const real = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (line) => lines.push(line);
  try {
    setLogBuild('0.13.0+abc1234');
    const log = createLogger('info').scope('reply');
    log.info('cot settled', { outcome: 'success' });
    log.warn('card update failed', { error: 'code 300308' });
    log.error('boom');
    setLogBuild('');
    log.info('untagged');
  } finally {
    Object.assign(console, real);
  }
  assert.match(lines[0], /^\S+ \[channel-feishu\] \[0\.13\.0\+abc1234\] reply: cot settled \{/, 'info carries the build, no level word');
  assert.match(lines[1], /\[channel-feishu\] \[0\.13\.0\+abc1234\] WARN reply: card update failed/, 'warn carries WARN');
  assert.match(lines[2], /\[channel-feishu\] \[0\.13\.0\+abc1234\] ERROR reply: boom/, 'error carries ERROR');
  assert.match(lines[3], /^\S+ \[channel-feishu\] reply: untagged$/, 'an empty build removes the tag');
}

// --- triage ---------------------------------------------------------------------------------------

const log = [
  // Old, untagged lines: the build comes from the last update marker.
  '2026-11-17T15:08:40.000Z [channel-feishu] reply: card update failed {"error":"code 300301 · Duplicate ID"}',
  '2026-11-17T15:08:44.000Z [channel-feishu] reply: card update failed {"error":"code 300308 · Server Internal Error"}',
  '2026-11-18T01:00:00.000Z [channel-feishu] 已回写飞书热更新完成卡片 {"messageId":"[id:1]","buildId":"0.13.0+fix1"}',
  '2026-11-18T02:00:00.000Z [channel-feishu] reply: card update failed {"error":"code 300308 · Server Internal Error"}',
  '2026-11-18T02:00:01.000Z [channel-feishu] lark: sdk: [ws] ws client ready',
  '2026-11-18T02:00:02.000Z [channel-feishu] reply: cot settled {"outcome":"success"}',
  // New, tagged lines.
  '2026-11-21T13:25:10.000Z [channel-feishu] [0.13.0+now] lark: feishu channel connected',
  '2026-11-21T14:00:00.000Z [channel-feishu] [0.13.0+now] WARN command: file delivery refused or failed {"why":"只能发送当前工作目录里的文件。"}',
  '2026-11-21T15:00:00.000Z [channel-feishu] [0.13.0+now] WARN command: file delivery refused or failed {"why":"只能发送当前工作目录里的文件。"}',
  'a stray continuation line from a stack trace',
].join('\n');

{
  const report = triageLog(log, { currentBuild: '0.13.0+now' });
  assert.equal(report.currentSince, '2026-11-21T13:25:10.000Z', 'the current build starts at its first line');
  assert.deepEqual(
    report.still.map((g) => [g.signature, g.inCurrent, g.level]),
    [['command: file delivery refused or failed', 2, 'warn']],
    'only what the current build wrote is "still"',
  );
  const quiet = Object.fromEntries(report.quiet.map((g) => [g.signature, g]));
  assert.ok(quiet['reply: card update failed · 300301'], 'a provider code splits a signature');
  assert.deepEqual(quiet['reply: card update failed · 300308'].builds, ['unknown', '0.13.0+fix1'], 'untagged lines take the last marker');
  assert.equal(quiet['reply: card update failed · 300308'].count, 2);
  assert.ok(!report.quiet.some((g) => g.signature.includes('ws client ready')), 'routine SDK lines are not problems');
  assert.ok(!report.quiet.some((g) => g.signature.includes('cot settled')), 'info lines without problem words are not problems');

  const text = formatTriage(report, new Date('2026-11-21T16:00:00.000Z'));
  assert.ok(text.includes('当前版本仍在出现（1 类）'));
  assert.ok(text.includes('当前版本未再出现（2 类'));
}

{
  const report = triageLog(log, { currentBuild: '0.13.0+now', since: new Date('2026-11-18T00:00:00.000Z') });
  assert.equal(report.quiet.find((g) => g.signature.endsWith('300308'))?.count, 1, 'the window drops older lines');
  assert.deepEqual(report.quiet.find((g) => g.signature.endsWith('300308'))?.builds, ['0.13.0+fix1'], 'but markers before it still name the build');
}

{
  const report = triageLog(log, {});
  assert.equal(report.currentBuild, '0.13.0+now', 'without a build, the newest one in the log is current');
  assert.equal(report.still.length, 1);
}

assert.equal(
  signatureOf('lark: sdk: [{"message":"Request failed with status code 400","config":{"url":"https://x"}},{"code":230099,"msg":"..."}]'),
  'lark: sdk: Request failed with status code N · 230099',
  'an SDK error dump folds to its message and code',
);
assert.equal(signatureOf('session: rebound {"conversationKey":"[id:ab12]"}'), 'session: rebound');
assert.equal(parseWindow('7d'), 7 * 86_400_000);
assert.equal(parseWindow('36h'), 36 * 3_600_000);
assert.equal(parseWindow('soon'), undefined);

console.log('log-triage: ok');
