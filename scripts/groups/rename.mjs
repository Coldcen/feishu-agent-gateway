/**
 * Reverse protections for user-managed group names.
 *
 * Part of the session-group suite; run with `node scripts/groups.mjs`.
 *
 * @module scripts/groups/rename
 */

import * as harness from './harness.mjs';

const { assert, createGroupFixture, test } = harness;

await test('group management exposes no session-title-to-name synchronization', async () => {
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({
      sessionId: 'session-title',
      groupName: '用户的群名',
    });

    assert.equal(fixture.groups.noteTitle, undefined, 'the title-sync entry point is removed');
    assert.equal(fixture.fake.chats.get(chatId).name, '用户的群名');
    assert.equal(fixture.state.groupFor(chatId).groupName, '用户的群名');
  } finally {
    await fixture.cleanup();
  }
});

await test('a Feishu rename updates only the group record', async () => {
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({
      sessionId: 'session-feishu-rename',
      groupName: '改名前',
    });
    fixture.fake.chats.get(chatId).name = '  用户逐字命名  ';

    const result = await fixture.groups.onChatUpdated({
      chat_id: chatId,
      before_change: { name: '改名前' },
      after_change: {
        name: '  用户逐字命名  ',
        edit_permission: 'all_members',
        group_message_type: 'chat',
      },
    });

    assert.equal(result.updated, true);
    assert.equal(fixture.state.groupFor(chatId).groupName, '  用户逐字命名  ', 'event text is preserved verbatim');
    assert.equal(fixture.state.groupFor(chatId).editPermission, 'all_members');
    assert.ok(fixture.trailEntries.some((entry) => entry.event === 'group.renamed-in-feishu'));
  } finally {
    await fixture.cleanup();
  }
});

await test('provision uses only an explicit groupName and otherwise a stable placeholder', async () => {
  const fixture = await createGroupFixture();
  try {
    const explicit = await fixture.groups.provision({
      sessionId: 'session-explicit',
      groupName: '明确群名',
      workspaceTitle: '项目A',
    });
    assert.equal(fixture.fake.chats.get(explicit.chatId).name, '明确群名');
    assert.equal(fixture.state.groupFor(explicit.chatId).syncedTitle, undefined);

    const placeholder = await fixture.groups.provision({
      sessionId: 'session-placeholder',
      title: '不应作为群名的会话标题',
      workspaceTitle: '项目A',
    });
    assert.equal(fixture.fake.chats.get(placeholder.chatId).name, '新会话 · 项目A');
    assert.equal(fixture.state.groupFor(placeholder.chatId).syncedTitle, undefined);
  } finally {
    await fixture.cleanup();
  }
});

await test('archive and restore change state but preserve the group name byte for byte', async () => {
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({
      sessionId: 'session-archive',
      groupName: '  用户保留的群名  ',
    });
    const original = fixture.fake.chats.get(chatId).name;
    const writesBefore = fixture.fake.callsTo('PUT', '/open-apis/im/v1/chats/').length;

    await fixture.state.markArchived('session-archive');
    await fixture.groups.markArchived(chatId);
    assert.ok(fixture.state.groupFor(chatId).archivedAt);
    assert.equal(fixture.fake.chats.get(chatId).name, original);

    await fixture.state.unarchive('session-archive');
    await fixture.groups.clearArchived(chatId);
    assert.equal(fixture.state.groupFor(chatId).archivedAt, undefined);
    assert.equal(fixture.fake.chats.get(chatId).name, original);
    assert.equal(fixture.fake.callsTo('PUT', '/open-apis/im/v1/chats/').length, writesBefore);
  } finally {
    await fixture.cleanup();
  }
});

await test('archive reconciliation never reconciles names', async () => {
  const fixture = await createGroupFixture({ registryArchived: ['session-sweep'] });
  try {
    const { chatId } = await fixture.groups.provision({
      sessionId: 'session-sweep',
      groupName: '用户群名',
    });
    const writesBefore = fixture.fake.callsTo('PUT', '/open-apis/im/v1/chats/').length;
    const result = await fixture.groups.reconcileArchives();

    assert.equal(result.archived, 1);
    assert.ok(fixture.state.groupFor(chatId).archivedAt);
    assert.equal(fixture.fake.chats.get(chatId).name, '用户群名');
    assert.equal(fixture.fake.callsTo('PUT', '/open-apis/im/v1/chats/').length, writesBefore);
    assert.equal(fixture.groups.reconcileNames, undefined, 'name reconciliation is removed');
  } finally {
    await fixture.cleanup();
  }
});
