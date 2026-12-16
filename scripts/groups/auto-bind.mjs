/** Silent group invitations and user-triggered binding, over the real store, router and workspace adapter. */
import { realpath, stat } from 'node:fs/promises';
import { HarnessAdapter } from '../../dist/channels/feishu/commands/harness.js';
import { createGroupEvents } from '../../dist/channels/feishu/wiring/groups.js';
import { resolveConfig } from '../../dist/shared/config.js';
import { assert, createGroupFixture, quietLog, test } from './harness.mjs';

async function fixtureFor(config = {}, extra = {}) {
  const fixture = await createGroupFixture({ ...extra, config: { autoBindOnBotAdded: true, defaultEngine: 'codex', ...config } });
  fixture.config.defaultWorkspace ||= fixture.dir;
  const workspace = { id: 'ws_default', title: 'aladingshendeng', path: await realpath(fixture.dir), sessionIds: [] };
  fixture.ctx.get('workspaceRegistry').create = async (path) => {
    assert.equal(await realpath(path), workspace.path);
    assert.equal((await stat(path)).isDirectory(), true);
    return workspace;
  };
  fixture.ctx.get('workspaceRegistry').list = () => [workspace];
  const creates = [];
  const controller = fixture.ctx.get('sessionController');
  controller.create = async (request) => {
    creates.push(request);
    return { sessionId: `codex:auto-${creates.length}` };
  };
  fixture.ctx.get('workspaceRegistry').archiveSession = async (sessionId) => fixture.archives.push({ op: 'archive', sessionId });
  const harness = new HarnessAdapter({ ...fixture, log: quietLog });
  fixture.groups.harness = harness;
  fixture.groups.router = fixture.router;
  const cards = [];
  const events = createGroupEvents({
    ...fixture, harness, log: quietLog,
    connection: { channel: { send: async (chatId, payload) => cards.push({ chatId, ...payload }) } },
  });
  const bindDefaults = (chatId = 'oc_handmade', operatorId = 'ou_operator') =>
    fixture.groups.bindWithDefaults(chatId, { operatorId });
  return { ...fixture, creates, cards, events, bindDefaults };
}

const invitation = (chatId = 'oc_handmade') => ({
  chatId, operator: { openId: 'ou_operator' }, raw: { chat_id: chatId, name: '原来的群名' },
});

await test('auto-bind is opt-in and its boolean configuration survives resolution', async () => {
  assert.equal(resolveConfig({}).autoBindOnBotAdded, false);
  assert.equal(resolveConfig({ autoBindOnBotAdded: 'on' }).autoBindOnBotAdded, true);
  assert.equal(resolveConfig({ autoBindOnBotAdded: false }).autoBindOnBotAdded, false);
});

await test('a first interaction can bind with the configured defaults without posting a group header', async () => {
  const f = await fixtureFor({ agentPreset: 'agent' });
  try {
    await f.events.handlers.onBotAdded(invitation());
    assert.equal(f.creates.length, 0);
    const res = await f.bindDefaults();
    assert.equal(res.autoBound, true);
    assert.deepEqual(f.creates, [{ workspaceId: 'ws_default', engine: 'codex', agentPreset: 'agent' }]);
    assert.equal(f.state.sessionFor('oc_handmade'), 'codex:auto-1');
    assert.equal(f.router.conversationFor('codex:auto-1'), 'oc_handmade');
    assert.equal(f.state.engineFor('oc_handmade'), 'codex');
    assert.equal(f.state.workspaceFor('oc_handmade'), 'ws_default');
    assert.equal(f.state.engineSessionFor('oc_handmade', 'codex'), 'codex:auto-1');
    assert.equal(f.state.groupFor('oc_handmade').groupName, '原来的群名');
    assert.equal(f.state.groupFor('oc_handmade').boundBy, 'ou_operator');
    assert.equal(f.state.groupFor('oc_handmade').pendingBindAt, undefined);
    assert.equal(f.headers.length, 0, 'no pinned card in a shared group');
    assert.equal(f.cards.length, 0, 'no manual binding picker after success');
    assert.equal(f.fake.calls.some((call) => call.method === 'PATCH'), false, 'the group is not renamed');
  } finally { await f.cleanup(); }
});

for (const autoBindOnBotAdded of [false, true]) {
  await test(`an invitation stays silent with first-message auto-bind ${autoBindOnBotAdded ? 'on' : 'off'}`, async () => {
    const f = await fixtureFor({ autoBindOnBotAdded });
    try {
      const res = await f.events.handlers.onBotAdded(invitation());
      assert.equal(res.invited, true);
      assert.equal(f.creates.length, 0);
      assert.equal(f.cards.length, 0);
      assert.equal(f.headers.length, 0);
      assert.equal(f.state.groupState('oc_handmade', 'group'), 'unbound');
      assert.equal(f.state.engineFor('oc_handmade'), undefined);
      assert.equal(f.state.workspaceFor('oc_handmade'), undefined);
    } finally { await f.cleanup(); }
  });
}

await test('auto-bind accepts raw Feishu invitations and isolates sessions across groups', async () => {
  const f = await fixtureFor();
  try {
    await f.groups.onBotAdded({ chat_id: 'oc_first', operator_id: { open_id: 'ou_operator' }, name: '第一群' });
    await f.groups.onBotAdded(invitation('oc_second'));
    assert.equal(f.creates.length, 0);
    await Promise.all([f.bindDefaults('oc_first'), f.bindDefaults('oc_second')]);
    assert.equal(f.creates.length, 2);
    assert.notEqual(f.state.sessionFor('oc_first'), f.state.sessionFor('oc_second'));
    assert.equal(f.state.groupFor('oc_first').groupName, '第一群');
  } finally { await f.cleanup(); }
});

await test('replayed invitations stay silent and concurrent bindings create a single session', async () => {
  const f = await fixtureFor();
  try {
    await Promise.all(Array.from({ length: 5 }, () => f.events.handlers.onBotAdded(invitation())));
    await f.events.handlers.onBotAdded(invitation());
    assert.equal(f.creates.length, 0);
    const results = await Promise.all(Array.from({ length: 5 }, () => f.bindDefaults()));
    assert.ok(results.every((result) => result.sessionId === 'codex:auto-1'));
    assert.equal(f.creates.length, 1);
    assert.equal(f.headers.length, 0);
    assert.equal(f.cards.length, 0);
  } finally { await f.cleanup(); }
});

await test('auto-bind preserves existing bindings and creates a fresh session after removal', async () => {
  const f = await fixtureFor();
  try {
    await f.events.handlers.onBotAdded(invitation());
    await f.bindDefaults();
    f.config.defaultEngine = 'claude';
    await f.events.handlers.onBotAdded(invitation());
    assert.equal(f.creates.length, 1);
    assert.equal(f.state.sessionFor('oc_handmade'), 'codex:auto-1');
    f.config.defaultEngine = 'codex';
    await f.groups.onBotRemoved({ chat_id: 'oc_handmade' });
    await f.events.handlers.onBotAdded(invitation());
    assert.equal(f.state.sessionFor('oc_handmade'), undefined);
    await f.bindDefaults();
    assert.equal(f.state.sessionFor('oc_handmade'), 'codex:auto-2');
    assert.equal(f.archives.length, 0, 'removal leaves the previous history available');
  } finally { await f.cleanup(); }
});

await test('auto-bind respects the existing group administrator gate', async () => {
  const f = await fixtureFor();
  try {
    await f.events.handlers.onBotAdded(invitation());
    const stranger = await f.bindDefaults('oc_handmade', 'ou_stranger');
    const unknown = await f.groups.bindWithDefaults('oc_handmade', {});
    assert.match(stranger.autoBindError, /管理员/);
    assert.match(unknown.autoBindError, /管理员/);
    assert.equal(f.creates.length, 0);
    assert.equal(f.cards.length, 0);
    assert.equal(f.state.groupState('oc_handmade', 'group'), 'unbound');
  } finally { await f.cleanup(); }
});

await test('auto-bind follows an explicitly disabled administrator gate', async () => {
  const f = await fixtureFor({ adminsOnlyInGroups: false });
  try {
    await f.events.handlers.onBotAdded(invitation());
    await f.bindDefaults('oc_handmade', 'ou_stranger');
    assert.equal(f.creates.length, 1);
    assert.equal(f.state.groupFor('oc_handmade').boundBy, 'ou_stranger');
  } finally { await f.cleanup(); }
});

await test('auto-bind resolves an existing default workspace by title or id', async () => {
  const f = await fixtureFor();
  try {
    for (const value of ['aladingshendeng', 'ws_default']) {
      f.config.defaultWorkspace = value;
      const res = await f.bindDefaults(`oc_${value}`);
      assert.equal(res.autoBound, true);
    }
    assert.equal(f.creates.length, 2);
  } finally { await f.cleanup(); }
});

await test('auto-bind unavailable default engine keeps the manual binding flow', async () => {
  const f = await fixtureFor();
  try {
    f.ctx.engineHub = { engineStatuses: () => ({ codex: { online: false } }) };
    const res = await f.bindDefaults();
    assert.equal(f.creates.length, 0);
    assert.match(res.autoBindError, /codex 未就绪/);
  } finally { await f.cleanup(); }
});

await test('auto-bind waits for a gateway-created group to finish binding', async () => {
  const f = await fixtureFor();
  try {
    let finishProvision;
    f.groups.inFlightProvisions = new Set([new Promise((resolve) => { finishProvision = resolve; })]);
    const added = f.events.handlers.onBotAdded(invitation());
    await f.groups.attachToGroup('oc_handmade', { sessionId: 'codex:provisioned', workspaceId: 'ws_default' });
    finishProvision();
    const res = await added;
    assert.equal(res.skipped, 'known');
    assert.equal(f.creates.length, 0);
    assert.equal(f.cards.length, 0);
  } finally { await f.cleanup(); }
});

await test('an invitation being read cannot overwrite a group that finished binding', async () => {
  const f = await fixtureFor();
  try {
    let finishRead;
    f.groups.readInvitedShape = () => new Promise((resolve) => { finishRead = resolve; });
    const added = f.events.handlers.onBotAdded(invitation());
    await f.state.markGroup('oc_handmade', { createdByBot: true, groupName: '专属会话' });
    await f.groups.attachToGroup('oc_handmade', { sessionId: 'codex:provisioned' });
    finishRead({ groupMessageType: 'thread' });
    const result = await added;
    assert.equal(result.invited, false);
    const record = f.state.groupFor('oc_handmade');
    assert.equal(record.pendingBindAt, undefined);
    assert.equal(record.createdByBot, true);
    assert.equal(record.groupName, '专属会话');
    assert.equal(f.state.replyModeFor('oc_handmade'), undefined);
  } finally { await f.cleanup(); }
});

await test('auto-bind reports a missing or invalid default workspace', async () => {
  const f = await fixtureFor();
  try {
    f.config.defaultWorkspace = '';
    const missing = await f.bindDefaults();
    f.config.defaultWorkspace = `${f.dir}/missing`;
    const invalid = await f.bindDefaults('oc_invalid');
    assert.equal(f.creates.length, 0, 'never silently bind to another directory');
    assert.ok(missing.autoBindError);
    assert.ok(invalid.autoBindError);
  } finally { await f.cleanup(); }
});

await test('auto-bind failed session creation reports the cause and leaves manual binding usable', async () => {
  const f = await fixtureFor();
  try {
    f.ctx.get('sessionController').create = async () => { throw new Error('Codex adapter unavailable'); };
    const res = await f.bindDefaults();
    assert.equal(f.state.sessionFor('oc_handmade'), undefined);
    assert.match(res.autoBindError, /Codex adapter unavailable/);
    assert.ok(f.trailEntries.some((entry) => entry.event === 'group.auto-bind-failed' && entry.failure));
  } finally { await f.cleanup(); }
});

await test('auto-bind does not replace a concurrent manual binding and retires the unused session', async () => {
  const f = await fixtureFor();
  try {
    const create = f.ctx.get('sessionController').create;
    f.ctx.get('sessionController').create = async (request) => {
      await f.groups.attachToGroup('oc_handmade', { sessionId: 'codex:manual', workspaceId: 'ws_other' });
      return create(request);
    };
    const res = await f.bindDefaults();
    assert.equal(res.skipped, 'known');
    assert.equal(f.state.sessionFor('oc_handmade'), 'codex:manual');
    assert.deepEqual(f.archives, [{ op: 'archive', sessionId: 'codex:auto-1' }]);
    assert.equal(f.cards.length, 0, 'a bound group needs no binding picker');
  } finally { await f.cleanup(); }
});

// ── groups a user brings the bot into ───────────────────────────────────────────────

await test('an invited topic group stays silent, is marked a topic group, and answers only when @-ed', async () => {
  const f = await fixtureFor({ autoBindOnBotAdded: false }, { chats: { oc_topics: { name: '话题群', groupMessageType: 'thread' } } });
  try {
    const res = await f.events.handlers.onBotAdded(invitation('oc_topics'));
    assert.equal(res.invited, true);
    assert.equal(f.cards.length, 0);
    const record = f.state.groupFor('oc_topics');
    assert.equal(record.groupMessageType, 'thread');
    assert.equal(record.createdByBot, false, 'a group someone brought the bot into');
    assert.equal(f.state.replyModeFor('oc_topics'), 'mention', 'answers only when addressed by default');
  } finally { await f.cleanup(); }
});

await test('an invited chat-mode group keeps its avatar and description, and defaults to mention-only', async () => {
  const f = await fixtureFor({ autoBindOnBotAdded: false, autoProjectAvatar: true });
  try {
    await f.events.handlers.onBotAdded(invitation());
    assert.equal(f.state.replyModeFor('oc_handmade'), 'mention');
    assert.equal(f.state.groupFor('oc_handmade').createdByBot, false);
    const avatar = f.groups.startProjectAvatar('oc_handmade', { automatic: true, workspaceTitle: 'x' });
    assert.equal(avatar.skipped, 'user-group', 'no automatic avatar on a user group');
    await f.state.bind('oc_handmade', 'codex:s1');
    f.groups.groupOfSession = () => 'oc_handmade';
    const goal = await f.groups.syncGoalNotice({ id: 'codex:s1' }, { goal: { objective: '做完', phase: 'active' } });
    assert.equal(goal.skipped, 'user-group', 'the goal does not rewrite a user group description');
    // A choice the group already made survives a re-invite.
    await f.state.setReplyMode('oc_handmade', 'all');
    await f.state.markGroup('oc_handmade', { pendingBindAt: null });
    await f.groups.noteInvitation('oc_handmade');
    assert.equal(f.state.replyModeFor('oc_handmade'), 'all');
  } finally { await f.cleanup(); }
});

await test('one-click binding a topic group sets its workspace, even after a replayed invitation', async () => {
  const f = await fixtureFor({ autoBindOnBotAdded: false });
  try {
    await f.state.markGroup('oc_tg', { groupMessageType: 'thread', pendingBindAt: Date.now(), createdByBot: false });
    const binding = await f.bindDefaults('oc_tg');
    assert.equal(binding.autoBound, true);
    const replay = await f.events.handlers.onBotAdded(invitation('oc_tg'));
    assert.equal(replay.skipped, 'known');
    assert.equal(f.state.groupFor('oc_tg').pendingBindAt, undefined);
    assert.equal(f.creates.length, 0);
    assert.equal(f.state.groupState('oc_tg', 'group'), 'bound', 'bound by its workspace');
    assert.equal(f.state.sessionFor('oc_tg'), undefined, 'no group-level session');
    assert.equal(f.state.workspaceFor('oc_tg'), 'ws_default');
    assert.equal(f.state.engineFor('oc_tg'), 'codex');
    assert.equal(f.headers.length, 0, 'no top-level header in a topic group');
  } finally { await f.cleanup(); }
});
