/**
 * api
 *
 * Part of the session-group suite; the runner is `scripts/groups.mjs` and the harness, with the fake
 * Feishu and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/groups.mjs --only "<a test name>"
 *
 * @module scripts/groups/api
 */

import * as harness from './harness.mjs';

const {
  FeishuApiError,
  assert,
  clientAnswering,
  createFakeFeishu,
  openFakeApi,
  test,
} = harness;

// ── provisioning a group ─────────────────────────────────────────────────────────────

await test('createChat sends the fields that decide the group, and never the ones that break it', async () => {
  const fake = createFakeFeishu();
  const api = await openFakeApi(fake);
  const created = await api.createChat({
    name: '修复登录',
    userIds: ['ou_admin'],
    uuid: 'session-42',
    groupMessageType: 'chat',
  });

  const call = fake.lastCall('POST', '/open-apis/im/v1/chats');
  assert.equal(call.query.uuid, 'session-42', 'the session id is the idempotency key');
  assert.equal(call.query.user_id_type, 'open_id', 'ids travel as open_id by default');
  assert.equal(call.body.group_message_type, 'chat', 'the message form is explicit');
  assert.equal(call.body.chat_type, 'private', 'private by default: names need not be unique');
  assert.deepEqual(call.body.user_id_list, ['ou_admin'], 'the admin is invited, or the group is invisible');
  assert.equal(call.body.chat_mode, undefined, 'chat_mode is never sent: only `group` is accepted');
  assert.equal(call.body.owner_id, undefined, 'no owner_id: the creating bot must own the group');
  assert.equal(created.chatId, 'oc_fake_1', 'the chat id comes back');
  assert.equal(created.groupMessageType, 'chat');
});

await test('a thread-form group is asked for with group_message_type, not chat_mode', async () => {
  // The distinction that rescues the whole design: `chat_mode: topic` groups cannot be created by the
  // OpenAPI and cannot be renamed afterwards, while a `group_message_type: thread` group is the same
  // product surface and stays editable.
  const fake = createFakeFeishu();
  const api = await openFakeApi(fake);
  await api.createChat({ name: '话题形式', groupMessageType: 'thread' });
  const call = fake.lastCall('POST', '/open-apis/im/v1/chats');
  assert.equal(call.body.group_message_type, 'thread');
  assert.equal(call.body.chat_mode, undefined);
  assert.equal(fake.chats.get('oc_fake_1').groupMessageType, 'thread');
});

await test('the same uuid returns the same group, so a retry cannot leave two behind', async () => {
  const fake = createFakeFeishu();
  const api = await openFakeApi(fake);
  const first = await api.createChat({ name: 'A', uuid: 'session-7' });
  const second = await api.createChat({ name: 'A again', uuid: 'session-7' });
  assert.equal(second.chatId, first.chatId, 'the retry adopts the group that exists');
  assert.equal(fake.chats.size, 1, 'and no second group was created');
});

await test('a create that returns no chat id is an error, not an undefined binding', async () => {
  const api = clientAnswering(async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) }));
  await assert.rejects(() => api.createChat({ name: 'x' }), (error) => {
    assert.equal(error.name, 'FeishuApiError');
    assert.equal(error.code, 'bad_response');
    return true;
  });
});

// ── rename and read ──────────────────────────────────────────────────────────────────

await test('updateChat sends only what is being changed', async () => {
  const fake = createFakeFeishu({ chats: { oc_1: { name: '旧名字' } } });
  const api = await openFakeApi(fake);
  await api.updateChat('oc_1', { name: '新名字' });
  const call = fake.lastCall('PUT', '/open-apis/im/v1/chats/oc_1');
  assert.deepEqual(Object.keys(call.body), ['name'], 'an unset field must not travel: it would overwrite');
  assert.equal(fake.chats.get('oc_1').name, '新名字');
});

await test('getChat reads the permission facts a rename decision depends on', async () => {
  const fake = createFakeFeishu({ chats: { oc_1: { name: 'G', editPermission: 'only_owner', groupMessageType: 'thread' } } });
  const api = await openFakeApi(fake);
  const chat = await api.getChat('oc_1');
  assert.equal(chat.edit_permission, 'only_owner');
  assert.equal(chat.group_message_type, 'thread');
  assert.equal(chat.owner_id, undefined, 'the platform omits owner_id for a bot-owned group; tolerate it');
});

// ── pins ─────────────────────────────────────────────────────────────────────────────

await test('pinMessage pins the message it was given', async () => {
  const fake = createFakeFeishu();
  const api = await openFakeApi(fake);
  await api.pinMessage('om_card_1');
  assert.deepEqual(fake.pins, ['om_card_1']);
});
