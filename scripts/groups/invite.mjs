/**
 * invite
 *
 * Part of the session-group suite; the runner is `scripts/groups.mjs` and the harness, with the fake
 * Feishu and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/groups.mjs --only "<a test name>"
 *
 * @module scripts/groups/invite
 */

import * as harness from './harness.mjs';

const { assert, createGroupFixture, test } = harness;

// ── nobody to invite: a group must be visible to at least one person ────────────────

await test('a group with nobody in it is refused, not created', async () => {
  const fixture = await createGroupFixture({ config: { defaultMembers: [] } });
  try {
    await assert.rejects(
      () => fixture.groups.provision({ sessionId: 'session-n1', groupName: '没人能看到我' }),
      /至少要拉一个人/,
      'the refusal explains itself',
    );
    assert.equal(fixture.fake.chats.size, 0, 'and nothing was created');
    assert.equal(fixture.state.sessionFor('session-n1'), undefined, 'nor bound');
  } finally {
    await fixture.cleanup();
  }
});

await test('the caller is invited, so a group is never invisible to whoever asked', async () => {
  const fixture = await createGroupFixture({ config: { defaultMembers: [] } });
  try {
    const result = await fixture.groups.provision({
      sessionId: 'session-n2',
      groupName: '有人的群',
      inviterId: 'ou_asker',
    });
    const call = fixture.fake.lastCall('POST', '/open-apis/im/v1/chats');
    assert.deepEqual(call.body.user_id_list, ['ou_asker'], 'the person who asked is in the group');
    assert.deepEqual(fixture.fake.chats.get(result.chatId).members, ['ou_asker']);
  } finally {
    await fixture.cleanup();
  }
});
