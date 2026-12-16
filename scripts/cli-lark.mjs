#!/usr/bin/env node
/**
 * Feishu CLI binding: one app, card login URL, user-token check.
 *
 * The real binary is not invoked. A stub records every argv and the stdin secret.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const {
  BASE_LOGIN_DOMAINS,
  BASE_LOGIN_EXCLUDED_SCOPES,
  LarkCli,
  baseLoginScopes,
  extractLoginTicket,
  interpretAuthStatus,
} = await import('../dist/channels/feishu/cli/client.js');
const { cliCard } = await import('../dist/channels/feishu/cards/cli.js');
const { readAction } = await import('../dist/channels/feishu/cards/design/actions.js');
const { summarizeScopes } = await import('../dist/channels/feishu/cli/guard.js');
const { IS_WIN } = await import('../dist/engines/contract.js');
const env = await import('../dist/channels/feishu/cli/env.js');
const { findLarkCli } = await import('../dist/channels/feishu/cli/profile.js');
const { contextArgs, toLines, formatLines } = await import('../dist/channels/feishu/context/read.js');

const cleared = interpretAuthStatus({
  appId: 'cli_app',
  identity: 'bot',
  userName: '王文杰',
  userOpenId: 'ou_1',
  note: 'Token does not exist or has been cleared. Only bot (tenant) identity is available.',
});
assert.equal(cleared.loggedIn, false, 'a remembered name is not a user token');

const signedIn = interpretAuthStatus({
  appId: 'cli_app',
  identity: 'user',
  userName: '王文杰',
  userOpenId: 'ou_1',
});
assert.equal(signedIn.loggedIn, true);
assert.equal(interpretAuthStatus({
  identity: 'user',
  identities: { user: { available: true, status: 'needs_refresh', openId: 'ou_1', userName: '测试用户' } },
}).loggedIn, true, 'current CLI stores the identity and refreshable token status under identities.user');
assert.equal(interpretAuthStatus({
  identity: 'auto',
  userOpenId: 'ou_1',
  identities: { user: { available: false } },
}).loggedIn, false, 'the current CLI can explicitly mark a remembered user unavailable');

const ticket = extractLoginTicket(
  'banner\n' +
    JSON.stringify({
      verification_url: 'https://accounts.feishu.cn/oauth/v1/device',
      device_code: 'dev-123',
    }),
);
assert.equal(ticket.url, 'https://accounts.feishu.cn/oauth/v1/device');
assert.equal(ticket.deviceCode, 'dev-123');

function scripted(responses) {
  const calls = [];
  const run = async (args, opts) => {
    calls.push({ args: [...args], input: opts?.input, profile: opts?.profile });
    const key = args.join(' ');
    const found = responses.find((item) => key.includes(item.match));
    if (!found) return { code: 1, stdout: '', stderr: `unexpected ${key}` };
    return found.answer;
  };
  return { calls, cli: new LarkCli({ run }) };
}

{
  const base = Promise.withResolvers();
  const scoped = Promise.withResolvers();
  const requests = [];
  const waits = [];
  const cli = new LarkCli({
    run(args) {
      if (args.includes('--no-wait')) {
        requests.push(args);
        return args.includes('--scope') ? scoped.promise : base.promise;
      }
      waits.push(args);
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    },
  });
  const answer = (deviceCode) => ({
    code: 0,
    stdout: JSON.stringify({
      verification_url: 'https://accounts.feishu.cn/oauth/v1/' + deviceCode,
      device_code: deviceCode,
    }),
    stderr: '',
  });
  const first = cli.startLogin({ base: true }, { enabledScopes: [] });
  const repeated = cli.startLogin({ base: true }, { enabledScopes: [] });
  const staleFirst = assert.rejects(first, { code: 'login_superseded' });
  const staleRepeated = assert.rejects(repeated, { code: 'login_superseded' });
  await Promise.resolve();
  assert.equal(requests.length, 1, 'two card refreshes share one base ticket request');
  const newer = cli.startLogin({ scopes: ['calendar:calendar:readonly'] });
  scoped.resolve(answer('scoped'));
  assert.match((await newer).url, /\/scoped$/);
  base.resolve(answer('base'));
  await Promise.all([staleFirst, staleRepeated]);
  assert.match(cli.pendingView().url, /\/scoped$/, 'a slow response cannot replace the latest ticket');
  assert.equal(waits.length, 1, 'only the current ticket starts a background waiter');
  assert.ok(waits[0].includes('scoped'));
}

{
  const { calls, cli } = scripted([
    { match: 'profile list', answer: { code: 0, stdout: '[]', stderr: '' } },
    { match: 'profile add', answer: { code: 0, stdout: '', stderr: '' } },
  ]);
  const bound = await cli.bindApp({ appId: 'cli_gateway', appSecret: 'super-secret', brand: 'feishu' });
  assert.equal(bound.profile, 'feishu-gateway');
  assert.equal(bound.created, true);
  const add = calls.find((call) => call.args.includes('add'));
  assert.ok(add, 'creates the named profile');
  assert.equal(add.input, 'super-secret');
  assert.equal(add.profile, false, 'binding does not require the profile to exist yet');
  assert.ok(!add.args.includes('super-secret'));
  assert.ok(!add.args.includes('--new'));
  assert.ok(!add.args.includes('--use'));
}

{
  const { calls, cli } = scripted([
    {
      match: 'profile list',
      answer: {
        code: 0,
        stdout: JSON.stringify([{ name: 'cli_gateway', appId: 'cli_gateway', brand: 'feishu' }]),
        stderr: '',
      },
    },
  ]);
  const bound = await cli.bindApp({ appId: 'cli_gateway', appSecret: 'super-secret' });
  assert.equal(bound.created, false);
  assert.equal(bound.profile, 'cli_gateway');
  assert.ok(!calls.some((call) => call.args.includes('add')), 'an existing profile for this app is reused');
}

{
  const { calls, cli } = scripted([
    { match: 'profile list', answer: { code: 0, stdout: '[{"name":"feishu-gateway","appId":"cli_old","brand":"feishu"}]', stderr: '' } },
    { match: 'profile add', answer: { code: 0, stdout: '', stderr: '' } },
  ]);
  const credentials = { appId: 'cli_new', appSecret: 'super-secret' };
  const [first, second] = await Promise.all([cli.bindApp(credentials), cli.bindApp(credentials)]);
  assert.equal(first.profile, 'feishu-gateway-cli_new');
  assert.deepEqual(second, first);
  assert.equal(calls.filter((call) => call.args.includes('add')).length, 1, 'overlapping binds create just one profile');
  assert.ok(!calls.some((call) => call.args.includes('init')), 'a different application keeps its named profile');
}

{
  const firstList = Promise.withResolvers();
  const routes = [];
  let reads = 0;
  const cli = new LarkCli({
    publishBinding: (route) => routes.push(route),
    run: async () => ++reads === 1
      ? firstList.promise
      : { code: 0, stdout: '[{"name":"replacement","appId":"cli_new","brand":"lark"}]', stderr: '' },
  });
  const previous = cli.configureApp('cli_old', 'feishu');
  const stale = assert.rejects(cli.resolveAppProfile(previous), { code: 'app_changed' });
  cli.pending = { state: 'waiting', url: 'https://accounts.feishu.cn/old' };
  const current = cli.configureApp('cli_new', 'lark');
  assert.equal(cli.pendingView(), null, 'an authorization link belongs to its original application');
  assert.equal(routes.at(-1).profile, undefined, 'changing apps first disables the previous route');
  assert.equal(await cli.resolveAppProfile(current), 'replacement');
  firstList.resolve({ code: 0, stdout: '[{"name":"old","appId":"cli_old"}]', stderr: '' });
  await stale;
  assert.deepEqual(routes.at(-1), { appId: 'cli_new', brand: 'lark', profile: 'replacement' });
}

{
  const oldList = Promise.withResolvers();
  const routes = [];
  let reads = 0;
  const cli = new LarkCli({
    publishBinding: (route) => routes.push(route),
    run: async (args) => {
      if (args[0] === 'profile' && args[1] === 'list' && ++reads === 1) return oldList.promise;
      return { code: 0, stdout: '[]', stderr: '' };
    },
  });
  const app = cli.configureApp('cli_race', 'feishu');
  const lookup = cli.resolveAppProfile(app);
  const overlapping = cli.resolveAppProfile(app);
  assert.equal(reads, 1, 'concurrent cards share the profile list subprocess');
  const bound = await cli.bindApp({ ...app, appSecret: 'fixture-secret' }, app);
  oldList.resolve({ code: 0, stdout: '[]', stderr: '' });
  assert.deepEqual(await Promise.all([lookup, overlapping]), [bound.profile, bound.profile]);
  assert.equal(routes.at(-1).profile, bound.profile, 'a stale listing cannot clear the successful bind');

  const retiredList = Promise.withResolvers();
  cli.run = () => retiredList.promise;
  const retired = assert.rejects(cli.resolveAppProfile(app), { code: 'app_changed' });
  cli.dispose();
  retiredList.resolve({ code: 0, stdout: '[{"name":"retired","appId":"cli_race"}]', stderr: '' });
  await retired;
  assert.equal(routes.at(-1).profile, bound.profile, 'a retired gateway cannot replace the binding after a reload');
}

{
  const { calls, cli } = scripted([
    {
      match: '--no-wait',
      answer: {
        code: 0,
        stdout: JSON.stringify({
          verification_url: 'https://accounts.feishu.cn/oauth/v1/device',
          device_code: 'dev-123',
        }),
        stderr: '',
      },
    },
    { match: '--device-code', answer: { code: 0, stdout: '{"ok":true}', stderr: '' } },
  ]);
  cli.profile = 'feishu-gateway';
  let settled;
  cli.onSettled = (view) => {
    settled = view;
  };
  const pending = await cli.startLogin(BASE_LOGIN_DOMAINS);
  assert.equal(pending.url, 'https://accounts.feishu.cn/oauth/v1/device');
  assert.equal(pending.deviceCode, undefined, 'the card view does not carry the device code');
  const login = calls.find((call) => call.args.includes('--no-wait'));
  assert.equal(login.profile, 'feishu-gateway');
  assert.ok(login.args.includes('im,contact'));
  await new Promise((resolve) => setImmediate(resolve));
  const wait = calls.find((call) => call.args.includes('--device-code'));
  assert.equal(wait.args[wait.args.indexOf('--device-code') + 1], 'dev-123');
  assert.equal(cli.pending.state, 'done');
  assert.equal(settled?.state, 'done', 'a finished login asks the card to refresh itself');
}

{
  const { calls, cli } = scripted([
    {
      match: '--scope',
      answer: {
        code: 0,
        stdout: JSON.stringify({ verification_url: 'https://accounts.feishu.cn/oauth/v1/one', device_code: 'dev-one' }),
        stderr: '',
      },
    },
    { match: '--device-code', answer: { code: 0, stdout: '{}', stderr: '' } },
  ]);
  const pending = await cli.startLogin({ scopes: ['calendar:calendar:readonly'] });
  const login = calls.find((call) => call.args.includes('--scope'));
  assert.equal(pending.scopes[0], 'calendar:calendar:readonly');
  assert.ok(login.args.includes('calendar:calendar:readonly'));
  assert.ok(!login.args.includes('--domain'));
  cli.stopLoginWait();
}

assert.deepEqual(
  baseLoginScopes([
    'im:message',
    'im:message.send_as_user',
    'im:message:recall',
    'im:chat:create_by_user',
    'im.chat:read',
    'contact:user.base:readonly',
    'docs:doc:readonly',
    'imaginary:scope',
    'im:message',
  ]),
  ['im:message', 'im.chat:read', 'contact:user.base:readonly'],
  'base login keeps im/contact and drops the approval-gated scopes',
);
assert.deepEqual([...BASE_LOGIN_EXCLUDED_SCOPES].sort(), ['im:chat:create_by_user', 'im:message.send_as_user', 'im:message:recall']);

{
  const { calls, cli } = scripted([
    {
      match: 'auth scopes',
      answer: {
        code: 0,
        stdout: JSON.stringify({ userScopes: ['im:message', 'im:message:recall', 'contact:user.id:readonly', 'docs:doc'] }),
        stderr: '',
      },
    },
    {
      match: '--no-wait',
      answer: {
        code: 0,
        stdout: JSON.stringify({ verification_url: 'https://accounts.feishu.cn/oauth/v1/base', device_code: 'dev-base', expires_in: 600 }),
        stderr: '',
      },
    },
  ]);
  // The user has not confirmed yet: the background waiter stays open.
  const run = cli.run;
  cli.run = (args, opts) => (args.includes('--device-code') ? new Promise(() => {}) : run(args, opts));
  const pending = await cli.startLogin({ base: true });
  const login = calls.find((call) => call.args.includes('--no-wait'));
  const requested = login.args[login.args.indexOf('--scope') + 1].split(' ');
  assert.deepEqual(requested, ['im:message', 'contact:user.id:readonly']);
  assert.ok(!login.args.includes('--domain'));
  assert.equal(pending.base, true);
  assert.equal(pending.live, true);
  assert.equal(cli.hasFreshBaseLogin(), true);
  assert.equal(cli.hasFreshBaseLogin(Date.now() + 590_000), false, 'a link about to expire is regenerated');
  cli.stopLoginWait();
}

{
  const { calls, cli } = scripted([
    { match: 'auth scopes', answer: { code: 1, stdout: '', stderr: 'no token' } },
    {
      match: '--no-wait',
      answer: { code: 0, stdout: JSON.stringify({ verification_url: 'https://accounts.feishu.cn/oauth/v1/d', device_code: 'dev-d' }), stderr: '' },
    },
    { match: '--device-code', answer: { code: 0, stdout: '{}', stderr: '' } },
  ]);
  await cli.startLogin({ base: true });
  const login = calls.find((call) => call.args.includes('--no-wait'));
  assert.ok(login.args.includes('im,contact'), 'falls back to the domain set when enabled scopes are unknown');
  cli.stopLoginWait();
}

const card = cliCard({
  scope: { conversationKey: 'oc_chat' },
  appId: 'cli_gateway',
  installed: true,
  profile: 'feishu-gateway',
  bound: true,
  loggedIn: false,
  pending: { url: 'https://accounts.feishu.cn/oauth/v1/device', state: 'waiting', base: true, live: true },
});
const encoded = JSON.stringify(card);
assert.ok(encoded.includes('https://accounts.feishu.cn/oauth/v1/device'));
assert.ok(encoded.includes('open_url'));
assert.ok(!encoded.includes('dev-123'));
assert.ok(!encoded.includes('super-secret'));

const buttons = [];
const walk = (value) => {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walk(item);
    return;
  }
  if (value.type === 'callback' && value.value) buttons.push(readAction(value.value));
  for (const child of Object.values(value)) walk(child);
};
walk(card);
assert.ok(!buttons.some((button) => button.op === 'verify'), 'no separate verify button');
assert.ok(!buttons.some((button) => button.op === 'login'), 'a live base link is a direct jump, not a callback');
assert.ok(!encoded.includes('打开授权页'), 'no second jump button');
assert.ok(!encoded.includes('验证登录'));
assert.ok(!buttons.some((button) => button.d === 'office'), 'office is not requested as one bundle');
const pillRow = JSON.stringify(card).indexOf('‹ 菜单');
assert.ok(pillRow >= 0 && pillRow < JSON.stringify(card).indexOf('网关应用'), 'menu sits in the header row');
assert.ok(JSON.stringify(card).indexOf('刷新') < JSON.stringify(card).indexOf('网关应用'), 'refresh sits in the header row');
assert.ok(JSON.stringify(card).indexOf('关闭') < JSON.stringify(card).indexOf('网关应用'), 'close sits in the header row');
assert.ok(buttons.some((button) => button.op === 'refresh'));
assert.ok(buttons.some((button) => button.action === 'cli' && button.op === 'perms'), 'the bot permission check lives on this card');

const stale = cliCard({
  scope: { conversationKey: 'oc_chat' },
  appId: 'cli_gateway',
  installed: true,
  bound: true,
  pending: { url: 'https://accounts.feishu.cn/oauth/v1/old', state: 'waiting', base: true, live: false },
});
const staleButtons = [];
JSON.stringify(stale, (key, value) => {
  if (value && value.type === 'callback' && value.value) staleButtons.push(readAction(value.value));
  return value;
});
assert.ok(!JSON.stringify(stale).includes('oauth/v1/old'), 'an expired link is not offered');
assert.ok(staleButtons.some((button) => button.op === 'login' && button.d === 'base'), 'falls back to regenerating');

const scoped = cliCard({
  scope: { conversationKey: 'oc_chat' },
  appId: 'cli_gateway',
  installed: true,
  bound: true,
  scopes: ['im:message', 'im:chat', 'docs:doc:readonly', 'calendar:calendar:readonly', 'drive:file', 'wiki:node', 'task:task', 'sheets:sheet'],
  pending: {
    url: 'https://accounts.feishu.cn/oauth/v1/one',
    consoleUrl: 'https://open.feishu.cn/app/cli_gateway/auth',
    state: 'waiting',
    scopes: ['calendar:calendar:readonly'],
  },
});
const scopedButtons = [];
const walkScoped = (value) => {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walkScoped(item);
    return;
  }
  if (value.type === 'callback' && value.value) scopedButtons.push(readAction(value.value));
  for (const child of Object.values(value)) walkScoped(child);
};
walkScoped(scoped);
const scopedText = JSON.stringify(scoped);
assert.ok(scopedText.includes('授权 calendar:calendar:readonly'));
assert.ok(scopedText.includes('https://accounts.feishu.cn/oauth/v1/one'), 'the missing-scope button jumps straight to its link');
assert.ok(!scopedButtons.some((button) => button.op === 'login' && button.s), 'no callback round-trip for a live link');
assert.ok(scopedButtons.some((button) => button.op === 'login' && button.d === 'base'), 'base login still regenerates its own link');
assert.ok(scopedText.includes('open.feishu.cn/app/cli_gateway/auth'));
assert.ok(scopedText.includes('im 2'));
assert.ok(scopedText.includes('另有'));
assert.ok(!scopedText.includes('dev-must-not-be-stored'));

const summary = summarizeScopes(['im:message', 'im:chat', 'docs:doc']);
assert.equal(summary.total, 3);
assert.equal(summary.groups[0][0], 'im');
assert.equal(summary.groups[0][1], 2);

// ── agents use the user's own lark-cli, on the gateway's profile ─────────────────────────────
assert.equal(env.larkCliSupported('1.0.100'), true);
assert.equal(env.larkCliSupported('1.0.84'), true, 'LARKSUITE_CLI_PROFILE arrived in 1.0.84');
assert.equal(env.larkCliSupported('1.0.83'), false);
assert.equal(env.larkCliSupported('1.0.10'), false, 'the April npm copy ignores the variable');
assert.equal(env.parseLarkVersion('lark-cli version 1.0.100'), '1.0.100');

env.setGatewayLarkProfile('feishu-gateway-x', 'cli_gateway');
const childEnv = env.larkChildEnv({ PATH: '/usr/bin', HOME: tmpdir(), FEISHU_NO_BINARY_SCAN: '1' });
assert.equal(childEnv.LARKSUITE_CLI_PROFILE, 'feishu-gateway-x', 'an engine child runs lark-cli on the gateway profile');
assert.equal(childEnv.FEISHU_GATEWAY_APP_ID, 'cli_gateway');
env.setGatewayLarkProfile(undefined);
assert.equal(env.larkChildEnv({ PATH: '/usr/bin', FEISHU_NO_BINARY_SCAN: '1' }).LARKSUITE_CLI_PROFILE, 'feishu-gateway');

{
  // Older releases left a wrapper and auth files behind; they are removed so they cannot shadow the CLI.
  const state = mkdtempSync(join(tmpdir(), 'feishu-legacy-shim-'));
  try {
    mkdirSync(join(state, 'bin'));
    writeFileSync(join(state, 'bin', 'lark-cli'), '#!/bin/sh\nexport FEISHU_LARK_SHIM_DIR=x\nexec node lark-profile.mjs\n');
    writeFileSync(join(state, 'lark-profile.json'), '{}');
    mkdirSync(join(state, 'lark-auth-requests'));
    assert.equal(env.removeLegacyLarkShim(state), true);
    assert.equal(existsSync(join(state, 'bin', 'lark-cli')), false);
    assert.equal(existsSync(join(state, 'lark-profile.json')), false);
    assert.equal(existsSync(join(state, 'lark-auth-requests')), false);
    assert.equal(env.removeLegacyLarkShim(state), false, 'idempotent');
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

if (!IS_WIN) {
  // The CLI is the one the user's PATH finds first, and an old gateway wrapper is never chosen.
  const root = mkdtempSync(join(tmpdir(), 'feishu-find-cli-'));
  try {
    const wrapperDir = join(root, 'wrapper');
    const realDir = join(root, 'real');
    mkdirSync(wrapperDir);
    mkdirSync(realDir);
    writeFileSync(join(wrapperDir, 'lark-cli'), '#!/bin/sh\nexport FEISHU_LARK_SHIM_DIR=x\nexec node lark-profile.mjs "$@"\n', { mode: 0o755 });
    writeFileSync(join(realDir, 'lark-cli'), '#!/bin/sh\necho lark-cli version 1.0.100\n', { mode: 0o755 });
    const found = findLarkCli('', undefined, { PATH: [wrapperDir, realDir].join(delimiter), FEISHU_NO_BINARY_SCAN: '1' });
    assert.equal(found, join(realDir, 'lark-cli'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── feishu-gateway context ─────────────────────────────────────────────────────────────────────
assert.deepEqual(contextArgs({ chatId: 'oc_abcdef', threadId: 'omt_123456', limit: 80 }).slice(0, 4), ['im', '+threads-messages-list', '--thread', 'omt_123456']);
assert.ok(contextArgs({ chatId: 'oc_abcdef', threadId: 'omt_123456', limit: 80 }).includes('50'), 'page size is capped at 50');
assert.deepEqual(contextArgs({ chatId: 'oc_abcdef' }).slice(0, 4), ['im', '+chat-messages-list', '--chat-id', 'oc_abcdef']);
assert.throws(() => contextArgs({ chatId: 'oc_x; rm -rf /' }), /chat_id/);
assert.throws(() => contextArgs({ chatId: 'oc_abcdef', threadId: '--as' }), /thread_id/);
const raw = [
  { create_time: '2026-12-04 09:05', msg_type: 'interactive', content: '<card>Coding 回复</card>', sender: { sender_type: 'app', id: 'cli_gateway', name: 'Coding' } },
  { create_time: '2026-12-04 09:04', msg_type: 'post', content: 'Working', sender: { sender_type: 'app', id: 'cli_gateway', name: 'Coding' } },
  { create_time: '2026-12-04 09:03', msg_type: 'text', content: '@Coding 上面有内容需要你看一下', sender: { sender_type: 'app', id: 'cli_peer', name: '多啦C梦' } },
  { create_time: '2026-12-04 09:02', msg_type: 'interactive', content: '<card>复测通过</card>', sender: { sender_type: 'app', id: 'cli_peer', name: '多啦C梦' } },
  { create_time: '2026-12-04 09:01', msg_type: 'text', content: '撤回的', deleted: true, sender: { sender_type: 'user', name: '张三' } },
  { create_time: '2026-12-04 09:00', msg_type: 'file', content: '<file key="file_v3_x" name="方案.md"/>', sender: { sender_type: 'user', name: '张三' } },
  { create_time: '2026-12-04 08:59', msg_type: 'text', content: '登录接口先上 Redis\n过期 2 小时', sender: { sender_type: 'user', name: '张三' } },
];
const lines = toLines(raw, { selfAppId: 'cli_gateway' });
assert.deepEqual(formatLines(lines).split('\n'), [
  '2026-12-04 08:59 张三：登录接口先上 Redis / 过期 2 小时',
  '2026-12-04 09:00 张三：[文件 方案.md]',
  '2026-12-04 09:02 多啦C梦[机器人]：<card>复测通过</card>',
], 'oldest first; own cards, CoT placeholders, @-notices and recalled messages are dropped; peer cards stay');

console.log('cli-lark ok');
