/**
 * disband
 *
 * Part of the session-group suite; the runner is `scripts/groups.mjs` and the harness, with the fake
 * Feishu and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/groups.mjs --only "<a test name>"
 *
 * @module scripts/groups/disband
 */

import * as harness from './harness.mjs';

const {
  FEISHU_CODES,
  assert,
  createFakeFeishu,
  createGroupFixture,
  join,
  mkdtempSync,
  openFakeApi,
  quietLog,
  rmSync,
  test,
  tmpdir,
} = harness;

// ── disbanding: `/q`, and the sweep behind it ────────────────────────────────────────

await test('disbandChat destroys the chat, and a chat that is already gone is not a second failure', async () => {
  const fake = createFakeFeishu({ chats: { oc_1: { name: 'G', members: ['ou_a'] } } });
  const api = await openFakeApi(fake);
  await api.disbandChat('oc_1');
  assert.equal(fake.lastCall('DELETE', '/open-apis/im/v1/chats/oc_1').method, 'DELETE');
  assert.equal(fake.chats.has('oc_1'), false, 'the fake destroys it, as Feishu does');

  await assert.rejects(() => api.disbandChat('oc_1'), (error) => error.code === FEISHU_CODES.CHAT_GONE);
});

await test('disband archives the session, then destroys the group', async () => {
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-q', groupName: '用完就散' });
    const result = await fixture.groups.disband(chatId, { reason: 'command' });

    assert.equal(result.archived, true);
    assert.deepEqual(fixture.archives, [{ op: 'archive', sessionId: 'session-q' }], 'the session is archived');
    assert.equal(fixture.state.isArchived('session-q'), true, 'in both sets, not just the Harness');
    assert.equal(fixture.fake.chats.has(chatId), false, 'and the chat is gone');
    assert.equal(fixture.state.sessionFor(chatId), undefined, 'the binding is released');
    assert.equal(fixture.state.groupFor(chatId).detachedReason, 'disbanded');
    assert.equal(
      fixture.state.groupFor(chatId).detachedSession,
      'session-q',
      'remembered past the binding, so a rehome makes a new group rather than asking for this one',
    );
    assert.equal(fixture.state.groupState(chatId, 'group'), 'foreign', 'a destroyed chat is not this channel’s');
  } finally {
    await fixture.cleanup();
  }
});

await test('the platform’s disbanded event, arriving after /q already ended the group, is a no-op', async () => {
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-qq', groupName: '先散后报' });
    await fixture.groups.disband(chatId, { reason: 'command' });
    const archivesAfterTheCommand = fixture.archives.length;

    // The command disbanded the chat, so the platform is about to deliver this.
    const result = await fixture.groups.onChatDisbanded({ chat_id: chatId });
    assert.equal(result.skipped, 'already-detached');
    assert.equal(fixture.archives.length, archivesAfterTheCommand, 'the session is not archived a second time');
    assert.equal(
      fixture.trailEntries.some((entry) => entry.event === 'group.disband-archive-failed'),
      false,
      'and the normal path does not grow a false 「归档失败」 line',
    );
    // Feishu also delivers `im.chat.member.bot.deleted_v1` (`onBotRemoved`) after disbandment;
    // it must be a no-op and must not overwrite `detachedReason: 'disbanded'` with `'removed'`.
    const detachedCountBefore = fixture.trailEntries.filter((entry) => entry.event === 'group.detached').length;
    const removedAfterDisband = await fixture.groups.onBotRemoved({ chat_id: chatId });
    assert.equal(removedAfterDisband.skipped, 'already-detached');
    assert.equal(fixture.state.groupFor(chatId).detachedReason, 'disbanded');
    assert.equal(
      fixture.trailEntries.filter((entry) => entry.event === 'group.detached').length,
      detachedCountBefore,
      'no duplicate group.detached trail entry after /q',
    );
  } finally {
    await fixture.cleanup();
  }
});

await test('a session that refuses to be archived is not destroyed along with its group', async () => {
  const fixture = await createGroupFixture({ archiveFails: true });
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-busy', groupName: '正在忙' });
    await assert.rejects(
      () => fixture.groups.disband(chatId, { reason: 'command' }),
      /正在回复/,
      'the refusal reaches the caller, which is the only party that can report it in the chat',
    );

    assert.equal(fixture.fake.chats.has(chatId), true, 'the group survives a failed /q');
    assert.equal(fixture.state.sessionFor(chatId), 'session-busy', 'still bound');
    assert.equal(fixture.state.groupFor(chatId).detachedAt, undefined);
    // **And it is not left half-retired.** Marking the session archived in this channel's own set
    // before the Harness agreed would have made the group refuse every message while `/q` reported
    // failure — a command that did nothing and broke the chat on its way out.
    assert.equal(fixture.state.isArchived('session-busy'), false);
    assert.equal(fixture.state.groupState(chatId, 'group'), 'bound', 'the group still works');
  } finally {
    await fixture.cleanup();
  }
});

await test('the disbanded event archives the session and tolerates a Harness that refuses', async () => {
  const fixture = await createGroupFixture({ archiveFails: true });
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-ev', groupName: '人来人往' });
    // The platform destroyed the chat; from here on the group is gone whatever this channel does.
    fixture.fake.chats.delete(chatId);
    const result = await fixture.groups.onChatDisbanded({ chat_id: chatId });

    assert.equal(result.archived, false, 'the archive failed, and the event handler says so in its answer');
    assert.equal(fixture.state.isArchived('session-ev'), false, 'nothing was half-written');
    assert.equal(fixture.state.groupFor(chatId).detachedReason, 'disbanded', 'but the group is still released');
    assert.equal(fixture.state.sessionFor(chatId), undefined);
    assert.ok(
      fixture.trailEntries.some((entry) => entry.event === 'group.disband-archive-failed'),
      'the failure is on the trail rather than thrown at an event nobody is listening to',
    );
    // Recorded **as a failure**: `/doctor`'s 最近异常 row is built from that mark, and the name-based
    // path it also accepts exists only for trail files an older version wrote.
    const entry = fixture.trailEntries.find((item) => item.event === 'group.disband-archive-failed');
    assert.equal(entry?.failure, true, 'and it is marked as one');
    // **And it carries the reason.** The row prints this entry; a record of *which* chat it happened to,
    // with no cause, is a line an operator can only look at. The Harness's own refusal is the cause.
    assert.match(entry?.error ?? '', /正在回复/, 'with the refusal it was refused by');
  } finally {
    await fixture.cleanup();
  }
});

await test('the orphan sweep reads the roster and leaves a group somebody is in alone', async () => {
  const fixture = await createGroupFixture({ botId: 'ou_bot', orphanGraceMs: 0 });
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-live', groupName: '有人' });
    const pass = await fixture.groups.reconcileOrphans();
    assert.equal(pass.checked, 1);
    assert.equal(pass.reaped, 0);
    assert.equal(fixture.state.groupFor(chatId).orphanSince, undefined, 'no clock starts while somebody is here');
    assert.equal(fixture.fake.chats.has(chatId), true);
  } finally {
    await fixture.cleanup();
  }
});

await test('the bot is not a person: an empty room is recognised through its own open_id', async () => {
  const fixture = await createGroupFixture({ botId: 'ou_bot', orphanGraceMs: 0 });
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-empty', groupName: '只剩机器人' });
    // What the platform reports for a group the last person left: the bot, and nobody else. Its own id
    // is the only thing that separates "an empty room" from "a room with one occupant".
    const chat = fixture.fake.chats.get(chatId);
    chat.members = ['ou_bot'];
    chat.bots = [];

    const first = await fixture.groups.reconcileOrphans();
    assert.equal(first.reaped, 0, 'the first sighting only starts the clock');
    assert.ok(fixture.state.groupFor(chatId).orphanSince > 0);
    assert.equal(fixture.fake.chats.has(chatId), true, 'nothing is destroyed on the strength of one read');

    const second = await fixture.groups.reconcileOrphans();
    assert.equal(second.reaped, 1);
    assert.equal(fixture.fake.chats.has(chatId), false, 'the second read agrees, so the group goes');
    assert.equal(fixture.state.isArchived('session-empty'), true, 'and its session was archived, not deleted');
  } finally {
    await fixture.cleanup();
  }
});

await test('a group is kept while the grace period has not passed, and the clock is cleared when somebody returns', async () => {
  const fixture = await createGroupFixture({ botId: 'ou_bot', orphanGraceMs: 60 * 60_000 });
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-back', groupName: '回来了' });
    const chat = fixture.fake.chats.get(chatId);
    chat.members = [];
    chat.bots = ['cli_bot'];

    await fixture.groups.reconcileOrphans();
    const since = fixture.state.groupFor(chatId).orphanSince;
    assert.ok(since > 0, 'the empty room is noted');
    assert.equal(fixture.fake.chats.has(chatId), true, 'but an hour has not passed');

    // Somebody comes back — the exact case the grace period exists for.
    chat.members = ['ou_person'];
    chat.bots = [];
    const pass = await fixture.groups.reconcileOrphans();
    assert.equal(pass.reaped, 0);
    assert.equal(fixture.state.groupFor(chatId).orphanSince, undefined, 'the clock is cleared, not merely ignored');
    assert.equal(fixture.fake.chats.has(chatId), true);
  } finally {
    await fixture.cleanup();
  }
});

await test('a roster that cannot be read is not evidence that the room is empty', async () => {
  const fixture = await createGroupFixture({ botId: 'ou_bot', orphanGraceMs: 0 });
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-blip', groupName: '读不到' });
    fixture.fake.failNext({
      code: FEISHU_CODES.NOT_IN_CHAT,
      when: (method, path) => method === 'GET' && path.endsWith('/members'),
    });

    const pass = await fixture.groups.reconcileOrphans();
    assert.equal(pass.checked, 1, 'it was looked at');
    assert.equal(pass.reaped, 0, 'and the failure was not read as an empty room');
    assert.equal(fixture.state.groupFor(chatId).orphanSince, undefined, 'no clock starts on an unreadable roster');
    assert.equal(fixture.fake.chats.has(chatId), true);
    assert.ok(
      fixture.trailEntries.some((entry) => entry.event === 'group.orphan-unreadable'),
      'the gap is recorded, so "never swept" is distinguishable from "swept and skipped"',
    );
  } finally {
    await fixture.cleanup();
  }
});

await test('a group this channel never bound is not the sweep’s to destroy', async () => {
  const fixture = await createGroupFixture({
    botId: 'ou_bot',
    orphanGraceMs: 0,
    chats: { oc_theirs: { name: '别人的群', members: [], bots: ['cli_other'] } },
  });
  try {
    await fixture.groups.noteInvitation('oc_theirs', { name: '别人的群' });
    const pass = await fixture.groups.reconcileOrphans();
    assert.equal(pass.checked, 0, 'a group the bot was merely added to is not even read');
    assert.equal(fixture.fake.chats.has('oc_theirs'), true, 'and certainly not destroyed');
  } finally {
    await fixture.cleanup();
  }
});

await test('the sweep skips a group that already went away', async () => {
  const fixture = await createGroupFixture({ botId: 'ou_bot', orphanGraceMs: 0 });
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-gone', groupName: '已解散' });
    await fixture.groups.detach(chatId, { reason: 'removed' });
    const pass = await fixture.groups.reconcileOrphans();
    assert.equal(pass.checked, 0);
    assert.equal(pass.reaped, 0);
  } finally {
    await fixture.cleanup();
  }
});

await test('a stranger’s group owes exactly one bind ceremony', async () => {
  const fixture = await createGroupFixture();
  try {
    assert.equal(await fixture.groups.noteInvitation('oc_handmade', { name: '别人的群' }), true, 'the first time');
    assert.equal(fixture.state.groupState('oc_handmade', 'group'), 'unbound');
    assert.equal(await fixture.groups.noteInvitation('oc_handmade'), false, 'and not again');

    await fixture.groups.attachToGroup('oc_handmade', { sessionId: 'session-11', byUserId: 'ou_admin' });
    assert.equal(fixture.state.groupState('oc_handmade', 'group'), 'bound', 'binding settles it');
    assert.equal(fixture.state.groupFor('oc_handmade').boundBy, 'ou_admin');
  } finally {
    await fixture.cleanup();
  }
});

await test('onBotAdded accepts the @larksuite/channel normalized BotAddedEvent shape', async () => {
  const fixture = await createGroupFixture();
  try {
    const res = await fixture.groups.onBotAdded({
      chatId: 'oc_invited_norm',
      operator: { openId: 'ou_admin', userId: 'u_admin' },
      botName: '数据大师',
      external: false,
      raw: { chat_id: 'oc_invited_norm', name: '临时外部群' },
    });
    assert.equal(res.invited, true, 'normalized camelCase chatId is recognized');
    assert.equal(res.chatId, 'oc_invited_norm');
    assert.equal(fixture.state.groupState('oc_invited_norm', 'group'), 'unbound');
    assert.equal(fixture.state.groupFor('oc_invited_norm').groupName, '临时外部群');
  } finally {
    await fixture.cleanup();
  }
});

await test('a group main stream is one conversation, whoever speaks; a topic is its own', async () => {
  // The group's main stream is one conversation whoever speaks. A topic is a conversation of its own
  // (`oc_x:t:<threadId>`), unless it hangs off the bot's own reply (`topicIsMain`).
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-13', groupName: '一个群一段会话' });
    for (const event of [{ chatId, senderId: 'ou_b', chatType: 'group' }, { chatId }]) {
      assert.equal(fixture.router.conversationKey(event), chatId, `the group key, for ${JSON.stringify(event)}`);
    }
    assert.equal(fixture.router.conversationKey({ chatId, chatType: 'group', threadId: 'omt_1' }), `${chatId}:t:omt_1`);
    assert.equal(
      fixture.router.conversationKey({ chatId, chatType: 'group', threadId: 'omt_1', topicIsMain: true }),
      chatId,
      'a topic off the bot reply stays in the main conversation',
    );
    // A direct chat is always one conversation.
    assert.equal(fixture.router.conversationKey({ chatId: 'oc_other', chatType: 'p2p', threadId: 'omt_2' }), 'oc_other');
  } finally {
    await fixture.cleanup();
  }
});

// ── the invariant, at the layer that writes bindings ─────────────────────────────────

await test('the router refuses to rebind a session group, and allows it only on request', async () => {
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-12', groupName: '绑定的' });
    await assert.rejects(
      () => fixture.router.bindExisting(chatId, 'session-other'),
      /不可更换/,
      'the group is the session: a rebind would make its name a lie',
    );
    assert.equal(fixture.state.sessionFor(chatId), 'session-12', 'nothing changed');

    // The escape hatch exists for an explicit, audited operation (the bind ceremony's rebind step).
    await fixture.router.bindExisting(chatId, 'session-other', { allowRebind: true });
    assert.equal(fixture.state.sessionFor(chatId), 'session-other');
  } finally {
    await fixture.cleanup();
  }
});

await test('the reconciler runs unconditionally and reports what it checked', async () => {
  // There is one arrangement now, so "is the feature on?" is not a question this pass asks: it walks
  // the records it has and says how many it looked at.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-feishu-groups-reconcile-'));
  process.env.DSH_HOME = dir;
  process.env.DSH_PROFILE_DIR = dir;
  try {
    const { openState } = await import('../../dist/shared/store.js');
    const { GroupManager } = await import('../../dist/channels/feishu/bridge/groups/index.js');
    const { MemberDirectory } = await import('../../dist/channels/feishu/bridge/session/members.js');
    const { resolveConfig } = await import('../../dist/shared/config.js');
    const state = await openState({ log: quietLog });
    const config = resolveConfig({});
    const members = new MemberDirectory({ config, state, log: quietLog });
    const groups = new GroupManager({
      ctx: { get: () => undefined },
      config,
      state,
      members,
      openApi: {},
      harness: {},
      log: quietLog,
    });
    const result = await groups.reconcileArchives();
    assert.deepEqual(result, { archived: 0, restored: 0, checked: 0 }, 'nothing to reconcile, and it says so');
    await state.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('rebinding is a separate, explicit permission on the group layer', async () => {
  // The 1:1 rule refuses a quiet replacement; `/rebind` passes `replace: true` after its own confirmation.
  const fixture = await createGroupFixture();
  try {
    await fixture.groups.provision({ sessionId: 'session-r1', groupName: 'A' });
    const chatId = fixture.state.chatForSession('session-r1');
    await assert.rejects(
      () => fixture.groups.attachToGroup(chatId, { sessionId: 'session-r2' }),
      /已经绑定了一个会话/,
    );
    await fixture.groups.attachToGroup(chatId, { sessionId: 'session-r2', replace: true });
    assert.equal(fixture.state.sessionFor(chatId), 'session-r2', 'an explicit replace does move it');
  } finally {
    await fixture.cleanup();
  }
});
