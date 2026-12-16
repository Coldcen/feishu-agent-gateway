/**
 * header
 *
 * Part of the session-group suite; the runner is `scripts/groups.mjs` and the harness, with the fake
 * Feishu and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/groups.mjs --only "<a test name>"
 *
 * @module scripts/groups/header
 */

import * as harness from './harness.mjs';

const { assert, createGroupFixture, test } = harness;

// ── the header card: a group that never speaks may not surface at all ───────────────

await test('every group this channel creates says hello exactly once', async () => {
  const fixture = await createGroupFixture();
  try {
    const { chatId } = await fixture.groups.provision({ sessionId: 'session-h1', groupName: '会说一句' });
    assert.equal(fixture.headers.length, 1, 'the group got its header');
    assert.equal(fixture.headers[0].chatId, chatId);
    assert.equal(fixture.headers[0].sessionId, 'session-h1');
    assert.ok(fixture.state.groupFor(chatId).headerSentAt, 'and the record says so');

    // Re-running does not post it twice.
    await fixture.groups.sayHello(chatId, { sessionId: 'session-h1', name: '会说一句' });
    assert.equal(fixture.headers.length, 2, 'an explicit call still posts (the caller asked)');
    await fixture.groups.provision({ sessionId: 'session-h1', groupName: '会说一句' });
    assert.equal(fixture.headers.length, 2, 'but adopting an existing group does not');
  } finally {
    await fixture.cleanup();
  }
});

await test('binding and rebinding an invited group never posts or pins a header', async () => {
  const fixture = await createGroupFixture();
  try {
    const chatId = 'oc_shared';
    await fixture.groups.noteInvitation(chatId);
    await fixture.groups.attachToGroup(chatId, { sessionId: 'session-first' });
    await fixture.groups.attachToGroup(chatId, { sessionId: 'session-second', replace: true });
    assert.equal(await fixture.groups.sayHello(chatId, { sessionId: 'session-second' }), false);
    assert.equal(fixture.headers.length, 0);
    assert.equal(fixture.state.groupFor(chatId).headerSentAt, undefined);
  } finally {
    await fixture.cleanup();
  }
});
