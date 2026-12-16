/**
 * tag-recovery
 *
 * Part of the session-group suite; the runner is `scripts/groups.mjs` and the harness, with the fake
 * Feishu and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/groups.mjs --only "<a test name>"
 *
 * @module scripts/groups/tag-recovery
 */

import * as harness from './harness.mjs';

const {
  GROUP_TAG_NAME,
  assert,
  createGroupFixture,
  test,
} = harness;

// ── the one group tag ───────────────────────────────────────────────────────────────

await test('the group tag is off unless a deployment asks for it', async () => {
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-t1', workspaceId: 'ws_1', workspaceTitle: '项目A' });
    assert.equal(fixture.state.groupFor(chatId).tagId, undefined);
    assert.equal(fixture.fake.callsTo('POST', '/open-apis/im/v2/tags').length, 0, 'and nothing was written');
    assert.equal(fixture.groups.tagStatus().enabled, false);
  } finally {
    await fixture.cleanup();
  }
});

await test('with the switch on, one tag is created once and bound to every group', async () => {
  const fixture = await createGroupFixture({ config: { tagSessionGroups: true } });
  try {
    const first = await fixture.groups.provision({ sessionId: 'session-t2', workspaceId: 'ws_1', workspaceTitle: '项目A' });
    const second = await fixture.groups.provision({ sessionId: 'session-t3', workspaceId: 'ws_1', workspaceTitle: '项目A' });
    const other = await fixture.groups.provision({ sessionId: 'session-t4', workspaceId: 'ws_2', workspaceTitle: '项目B' });

    assert.equal(fixture.fake.callsTo('POST', '/open-apis/im/v2/tags').length, 1, 'one tag for the whole deployment');
    const tagOf = (chatId) => fixture.state.groupFor(chatId).tagId;
    assert.equal(tagOf(second.chatId), tagOf(first.chatId), 'groups of one workspace share it');
    assert.equal(tagOf(other.chatId), tagOf(first.chatId), 'and so do groups of another — that is the point');
    const bound = await fixture.openApi.chatTags(other.chatId);
    assert.equal(bound.length, 1, 'bound in Feishu, not only in our record');
    assert.equal(bound[0].name, GROUP_TAG_NAME);
    assert.deepEqual(fixture.groups.tagStatus(), {
      enabled: true,
      tag: GROUP_TAG_NAME,
      tagId: tagOf(first.chatId),
      withTag: 3,
      withoutTag: 0,
      lastError: undefined,
    });
  } finally {
    await fixture.cleanup();
  }
});

await test('a missing tag scope costs a label, never the group', async () => {
  // The rule the whole feature is built on: `im:tag:write` may well be absent on an install that never
  // asked for tags. A failed decoration must not take the session group with it.
  const fixture = await createGroupFixture({ config: { tagSessionGroups: true } });
  try {
    fixture.fake.failNext({
      code: 99991672,
      msg: 'permission denied: im:tag:write',
      when: (method, path) => method === 'POST' && path.includes('/im/v2/tags'),
    });
    const result = await fixture.groups.provision({ sessionId: 'session-t5', workspaceId: 'ws_1', workspaceTitle: '项目A' });
    assert.equal(result.created, true, 'the group exists');
    assert.equal(fixture.state.sessionFor(result.chatId), 'session-t5', 'and is bound');
    assert.equal(fixture.state.groupFor(result.chatId).tagId, undefined, 'while the tag is missing');
    const status = fixture.groups.tagStatus();
    assert.equal(status.withoutTag, 1, 'and the shortfall is visible');
    assert.ok(status.lastError.includes('permission'), 'with the platform’s own words');
  } finally {
    await fixture.cleanup();
  }
});

await test('the tag backfill only touches groups that lack the one tag', async () => {
  const fixture = await createGroupFixture({ config: { tagSessionGroups: true } });
  try {
    const withTag = await fixture.groups.provision({ sessionId: 'session-t6', workspaceId: 'ws_1' });
    const tagBefore = fixture.state.groupFor(withTag.chatId).tagId;
    // A group provisioned before the switch was turned on, and one carrying a per-workspace tag from an
    // older release: both are short of the one tag, and the backfill is what brings them over.
    const plain = await fixture.groups.provision({ sessionId: 'session-t7', workspaceId: 'ws_2' });
    await fixture.state.markGroup(plain.chatId, { tagId: null });
    const older = await fixture.groups.provision({ sessionId: 'session-t8', workspaceId: 'ws_3' });
    await fixture.state.markGroup(older.chatId, { tagId: 'tag_from_an_older_release' });
    assert.equal(fixture.groups.tagStatus().withoutTag, 2, 'both are short of the one tag');

    const result = await fixture.groups.syncGroupTags({ delayMs: 0 });
    assert.equal(result.total, 2, 'only the groups without this tag are targets');
    assert.equal(result.tagged, 2);
    const tagOf = (chatId) => fixture.state.groupFor(chatId).tagId;
    assert.equal(tagOf(plain.chatId), tagBefore, 'the plain group is brought over');
    assert.equal(tagOf(older.chatId), tagBefore, 'and so is the one an older release tagged differently');
    assert.equal(tagOf(withTag.chatId), tagBefore, 'while the group that already had it was not re-bound');
  } finally {
    await fixture.cleanup();
  }
});
