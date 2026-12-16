/**
 * failures
 *
 * Part of the session-group suite; the runner is `scripts/groups.mjs` and the harness, with the fake
 * Feishu and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/groups.mjs --only "<a test name>"
 *
 * @module scripts/groups/failures
 */

import * as harness from './harness.mjs';

const {
  FEISHU_CODES,
  FeishuApiError,
  assert,
  clientAnswering,
  createFakeFeishu,
  openFakeApi,
  test,
} = harness;

// ── the failure vocabulary the lifecycle branches on ─────────────────────────────────

await test('each group failure is named, so the caller branches on a meaning and not a number', async () => {
  const fake = createFakeFeishu();
  const api = await openFakeApi(fake);
  const cases = [
    [FEISHU_CODES.NAME_REJECTED, 'isNameRejected'],
    [FEISHU_CODES.NAME_TAKEN, 'isNameTaken'],
    [FEISHU_CODES.BEING_CREATED, 'isBeingCreated'],
    [FEISHU_CODES.NOT_OWNER, 'isRenameForbidden'],
    [FEISHU_CODES.NOT_ADMIN, 'isRenameForbidden'],
    [FEISHU_CODES.NOT_IN_CHAT, 'isNotInChat'],
    [FEISHU_CODES.RATE_LIMITED, 'isRateLimited'],
  ];
  for (const [code, getter] of cases) {
    fake.failNext({ code, msg: `code ${code}` });
    const error = await api.createChat({ name: 'x' }).then(
      () => undefined,
      (thrown) => thrown,
    );
    assert.ok(error instanceof FeishuApiError, `code ${code} must surface as a FeishuApiError`);
    assert.equal(error[getter], true, `code ${code} must read as ${getter}`);
  }
});

await test('an HTTP 429 with no business code is still a rate limit', async () => {
  const api = clientAnswering(async () => ({ ok: false, status: 429, json: async () => ({ msg: 'too many requests' }) }));
  const error = await api.getChat('oc_1').then(
    () => undefined,
    (thrown) => thrown,
  );
  assert.equal(error.isRateLimited, true, 'the transport status is part of the vocabulary');
  assert.equal(error.isRenameForbidden, false, 'and it is not a permission answer');
});

await test('a rename the app may not perform is distinguishable from a bad name', async () => {
  const fake = createFakeFeishu({ chats: { oc_locked: { name: 'G', renameForbidden: true } } });
  const api = await openFakeApi(fake);
  const error = await api.updateChat('oc_locked', { name: '新' }).then(
    () => undefined,
    (thrown) => thrown,
  );
  assert.equal(error.isRenameForbidden, true, 'the caller downgrades to a one-way sync');
  assert.equal(error.isNameRejected, false, 'rather than retrying a name the platform refused');
});

// ── the window right after a group is created ────────────────────────────────────────
//
// `232068` is not a failure of the call: the group exists and is not ready to receive yet, so the same
// call succeeds moments later. The channel walks into that window by design — a session group is created
// and greeted immediately — and until this retry existed the classification was written down, tested, and
// called by nobody, which is why the first answer in a brand-new group could simply not arrive.

await test('a send into a group that is still being created is retried, not lost', async () => {
  const fake = createFakeFeishu();
  fake.failNext({ code: FEISHU_CODES.BEING_CREATED, msg: 'group is being created' });
  const reported = [];
  const api = await openFakeApi(fake, { onRetry: (reason) => reported.push(reason) });

  const messageId = await api.sendMessage('oc_new', { msgType: 'text', content: { text: '在吗' } });
  assert.equal(messageId, 'om_fake_1', 'the second attempt is the one that got through');
  assert.equal(fake.callsTo('POST', '/open-apis/im/v1/messages').length, 2, 'one failure, one retry');
  // **And it is reported, not just survived.** A retry that works leaves no error anywhere, so without
  // this the deployment that hits the window on every new session is indistinguishable from one that
  // never does; the wiring counts it and `/doctor` shows the count.
  assert.deepEqual(reported, ['groupReady'], 'the reason travels with the retry');
});

await test('the retry covers a reply and a pin too, because they share the window', async () => {
  const fake = createFakeFeishu();
  const api = await openFakeApi(fake);

  // A reply into a topic of the group that was just created.
  fake.failNext({ code: FEISHU_CODES.BEING_CREATED });
  const replyId = await api.replyMessage('om_in', { msgType: 'interactive', content: {} });
  assert.equal(replyId, 'om_fake_1', 'the reply got through on the retry');
  assert.equal(fake.callsTo('POST', '/reply').length, 2, 'and it took exactly one');

  // The pinned information card, which is pinned to the group seconds after that group exists.
  fake.failNext({ code: FEISHU_CODES.BEING_CREATED });
  await api.pinMessage('om_card');
  assert.deepEqual(fake.pins, ['om_card'], 'the pin landed');
  assert.equal(fake.callsTo('POST', '/open-apis/im/v1/pins').length, 2);
});

await test('a group that never becomes ready fails after the schedule ends, with its code intact', async () => {
  const fake = createFakeFeishu();
  for (let attempt = 0; attempt < 3; attempt += 1) fake.failNext({ code: FEISHU_CODES.BEING_CREATED });
  const api = await openFakeApi(fake);

  const error = await api.sendMessage('oc_new', { msgType: 'text', content: { text: 'x' } }).then(
    () => undefined,
    (thrown) => thrown,
  );
  assert.equal(error?.isBeingCreated, true, 'the caller still branches on the same code');
  assert.equal(
    fake.callsTo('POST', '/open-apis/im/v1/messages').length,
    3,
    'three attempts — the initial one and two retries, both bounded',
  );
});

await test('only that code is retried: a rate limit is not a group that is not ready', async () => {
  const fake = createFakeFeishu();
  fake.failNext({ code: FEISHU_CODES.RATE_LIMITED });
  const api = await openFakeApi(fake);

  const error = await api.sendMessage('oc_new', { msgType: 'text', content: { text: 'x' } }).then(
    () => undefined,
    (thrown) => thrown,
  );
  assert.equal(error?.isRateLimited, true, 'the failure is reported as what it is');
  assert.equal(fake.callsTo('POST', '/open-apis/im/v1/messages').length, 1, 'and not sent twice into a limit');
});
