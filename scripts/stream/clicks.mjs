/**
 * clicks
 *
 * Part of the streaming-card suite; the runner is `scripts/stream.mjs` and the harness is
 * `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/stream.mjs --only "<a test name>"
 *
 * @module scripts/stream/clicks
 */

import * as harness from './harness.mjs';

const {
  ACTION_STOP,
  assert,
  KEY,
  REAL_CADENCE,
  actionValues,
  createReplies,
  createRouter,
  elementOf,
  readAction,
  recovery,
  settle,
  settleReal,
  stateOf,
  stream,
  test,
  valuesOf,
} = harness;

// ── clicks ─────────────────────────────────────────────────────────────────────────



await test('a click is honoured only in the chat its card came from', async () => {
  // A card click carries a `cid`, and the conversation it addresses is derived from the event rather
  // than read out of that value — a card forwarded to another chat must not be able to address a
  // conversation it does not belong to. A conversation key is the chat id, so the rule is one
  // comparison: the card's chat has to be the click's chat.
  const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
  const holder = { config: { mapping: 'group-per-session' } };
  const router = {
    conversationKey: (event) => SessionRouter.prototype.conversationKey.call(holder, event),
  };
  const seen = [];
  const { router: actions } = createRouter({
    router,
    commands: { handleAction: async (request) => { seen.push(request.conversationKey); return null; } },
  });

  const click = (value, event) => actions.onCommand(value, { chatId: 'oc_1', operator: { openId: 'ou_a' }, ...event });

  click({ action: 'status', cid: 'oc_1' });
  // Keys written by an older release — `oc_1:u:ou_a` from the per-person mode, `oc_1:th_9` from the
  // per-topic one — are refused instead of honoured: neither names this chat, and the feature that
  // produced them is gone. A card from another chat is refused by the same comparison.
  const staleKeys = [
    click({ action: 'status', cid: 'oc_1:u:ou_a' }),
    click({ action: 'status', cid: 'oc_1:th_9' }),
  ];
  const foreign = click({ action: 'status', cid: 'oc_other' });

  assert.deepEqual(seen, ['oc_1'], 'only the card that names this chat reaches the registry');
  for (const response of [...staleKeys, foreign]) {
    assert.match(JSON.stringify(response), /不属于你当前的对话/);
  }
});

await test('a retry resubmits the original question into the same session', async () => {
  const { replies } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', text: '帮我看看 README' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const { router, prompts } = createRouter({ replies });
  const response = router.dispatch({
    chatId: KEY,
    action: { value: { action: recovery.ACTION_RETRY, cid: 'card_1' } },
  });
  assert.equal(response.toast.type, 'success');
  await settle();
  assert.equal(prompts.length, 1, 'one prompt was submitted');
  assert.equal(prompts[0].sessionId, 'session-a', 'into the same conversation');
  assert.equal(prompts[0].content[0].text, '帮我看看 README', 'with the original question');
});

await test('a retry of an image question resends the image, not just its caption', async () => {
  // The bytes are never kept on the card; what travels is the identity, and the retry fetches them
  // again. Without this the button would be offered on a card whose question cannot be resent at all.
  const { replies } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_img', text: '看下这张图' });
  // Noted **before** the card exists, which is the real order: the prompt is submitted after the
  // attachment identity is recorded, and the card is opened by the prompt's own `onSession`.
  replies.noteAttachments(KEY, { messageId: 'om_img', fileKeys: ['img_v2_a', 'img_v2_b'] });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  // The retry row only exists on a turn that produced nothing usable, which is the only place an
  // image-bearing retry can be pressed.
  replies.finalize(KEY, { reason: 'error', errorText: '模型返回了 429' });
  await settle();

  const requested = [];
  const { router, prompts } = createRouter({
    replies,
    downloadImages: async (attachments) => {
      requested.push(attachments);
      return [{ type: 'image', data: 'AAAA', mediaType: 'image/png', name: 'feishu-a' }];
    },
  });
  // The value taken from the **rendered card**, not written out by hand: the identity has to survive
  // the card's own assembly, and a hand-written value would pass even when it does not.
  const [cardId, recorded] = [...replies.cards.entries()][0];
  const retry = actionValues(recorded.card).find((value) => readAction(value)?.action === recovery.ACTION_RETRY);
  assert.deepEqual(retry?.ik, ['img_v2_a', 'img_v2_b'], 'the card carries the image keys');
  const response = router.dispatch({ chatId: KEY, action: { value: retry } });
  assert.equal(response.toast.type, 'success');
  await settle();

  assert.deepEqual(requested, [{ messageId: 'om_img', fileKeys: ['img_v2_a', 'img_v2_b'] }]);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].content[0].type, 'text');
  assert.equal(prompts[0].content[1].type, 'image', 'the picture is resent with the text');
});

await test('an image-only retry has no caption to lean on, and still works', async () => {
  const { replies } = createReplies();
  // Trigger first, as the inbound path does: the attachment identity is claimed by matching the
  // trigger's own message id, so a card can only adopt the images of the question it is answering.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_img', text: '' });
  replies.noteAttachments(KEY, { messageId: 'om_img', fileKeys: ['img_v2_a'] });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.finalize(KEY, { reason: 'error', errorText: '模型返回了 429' });
  await settle();

  const { router, prompts } = createRouter({
    replies,
    downloadImages: async () => [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }],
  });
  const recorded = [...replies.cards.values()][0];
  const retry = actionValues(recorded.card).find((value) => readAction(value)?.action === recovery.ACTION_RETRY);
  // `q` is empty because the question was only a picture; the identity is what makes it retryable.
  assert.equal(readAction(retry)?.q, '', 'no caption to carry');
  assert.deepEqual(retry?.ik, ['img_v2_a']);
  const response = router.dispatch({ chatId: KEY, action: { value: retry } });
  assert.equal(response.toast.type, 'success', 'an empty caption is not a reason to refuse');
  await settle();
  assert.equal(prompts[0].content.length, 1, 'and no empty text part is invented for it');
  assert.equal(prompts[0].content[0].type, 'image');
});

await test('a queued turn opens its own card while the previous one is still closing', async () => {
  // Ending a turn takes seconds — settle the pump, write the terminal card, let the client's
  // typewriter finish — and in queue mode the next turn's `turn/start` lands inside that window.
  // While the dying state stayed in `active`, `ensure` handed the new turn the finished card: its
  // deltas were dropped (or appended to the closed answer) and its own finalize was a no-op, so a
  // whole reply vanished without a trace. The slot has to be free the moment `finalize` is called.
  const { replies, cardkit } = createReplies({}, { cadence: REAL_CADENCE });
  cardkit.delayMs = 150; // make the terminal write take long enough for the race window to be real
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_1', text: '第一问' });
  const first = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settleReal();
  replies.appendText(KEY, '第一轮答案');
  replies.finalize(KEY, { reason: 'completed' });

  // turn/start for the queued message arrives immediately — no settle in between.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_2', text: '第二问' });
  const second = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  assert.ok(second, 'the queued turn gets a state at all');
  assert.notEqual(second, first, 'and it is its own, not the dying one');
  replies.appendText(KEY, '第二轮答案');
  await settleReal();
  await settleReal();
  assert.equal(second.answer, '第二轮答案', 'its deltas accumulate instead of being dropped');
  assert.ok(second.cardId, 'and it opened its own card');
  assert.notEqual(second.cardId, first.cardId, 'a new card, not the finished one');

  // A second finalize on the already-closing first turn is a no-op, not a second terminal write.
  replies.finalize(KEY, { reason: 'completed' });
  await settleReal();
  const finished = [...replies.cards.values()];
  assert.equal(finished.length >= 1, true);
  cardkit.delayMs = 0;
});

await test('a queued message’s images never attach to the turn already streaming', async () => {
  // Inbound order while turn0 streams: noteTrigger(msg1) → noteAttachments(msg1) → prompt. Writing
  // msg1's image keys onto turn0's live card meant turn0's retry resent *its* question with *msg1's*
  // pictures. The identity now waits for its own card and is claimed by message id.
  const { replies } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_0', text: '第一问' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  // msg1 arrives with a picture while turn0 is still live.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_1', text: '看这张图' });
  replies.noteAttachments(KEY, { messageId: 'om_1', fileKeys: ['img_msg1'] });

  replies.finalize(KEY, { reason: 'error', errorText: 'turn0 失败' });
  await settle();
  const turn0 = [...replies.cards.values()][0];
  const retry0 = actionValues(turn0.card).find((value) => readAction(value)?.action === 'retry');
  assert.equal(retry0.ik, undefined, 'turn0 的重试不携带 msg1 的图');

  // turn1 opens for msg1 and fails too: its card is the one that owns the picture.
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.finalize(KEY, { reason: 'error', errorText: 'turn1 失败' });
  await settle();
  const turn1 = [...replies.cards.values()][1];
  const retry1 = actionValues(turn1.card).find((value) => readAction(value)?.action === 'retry');
  assert.deepEqual(retry1?.ik, ['img_msg1'], 'msg1 的图跟着 msg1 自己的卡');
});

await test('a failure card forwarded to another chat cannot retry anything', async () => {
  // Everything a retry acts on — the session, the question, the image keys — travels inside the card,
  // so a forwarded card used to hand its new reader a button that cancelled the original
  // conversation's running turn and injected a prompt into it. The click's own chat has to be the
  // one that owns the session.
  const { replies } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_1', text: '问一句' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.finalize(KEY, { reason: 'error', errorText: '模型返回了 429' });
  await settle();

  const { router, prompts } = createRouter({
    replies,
    router: {
      controller: { cancel() {}, prompt: async (request) => prompts.push(request) },
      conversationKey: () => 'oc_other',
      conversationFor: () => KEY,
    },
  });
  const recorded = [...replies.cards.values()][0];
  const retry = actionValues(recorded.card).find((value) => readAction(value)?.action === 'retry');
  assert.ok(retry, 'the card offers a retry');

  const response = router.dispatch({ chatId: 'oc_other', action: { value: retry } });
  assert.equal(response.toast.type, 'info', 'and it is refused, not honoured');
  await settle();
  assert.equal(prompts.length, 0, 'nothing was submitted to the session');
});

await test('an old card’s retry steps aside while a newer turn is streaming', async () => {
  // Otherwise the retry cancels the turn that is running right now in order to re-ask an old question.
  const { replies } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_1', text: '问一句' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.finalize(KEY, { reason: 'error', errorText: '模型返回了 429' });
  await settle();
  // A new turn is live for the same conversation.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_2', text: '再问一句' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  const { router, prompts } = createRouter({ replies });
  const recorded = [...replies.cards.values()][0];
  const retry = actionValues(recorded.card).find((value) => readAction(value)?.action === 'retry');
  const response = router.dispatch({ chatId: KEY, action: { value: retry } });
  assert.equal(response.toast.type, 'info');
  assert.match(response.toast.content, /正在生成/);
  await settle();
  assert.equal(prompts.length, 0, 'the running turn was left alone');
});

await test('a retry with nothing to retry says so instead of doing nothing', () => {
  const { replies } = createReplies();
  const { router } = createRouter({ replies });
  const response = router.dispatch({
    chatId: KEY,
    action: { value: { action: recovery.ACTION_RETRY, cid: 'card_gone' } },
  });
  assert.equal(response.toast.type, 'info');
});

await test('an approval click is handed to the HITL bridge, not to the command router', () => {
  let seen;
  const { router } = createRouter({
    hitl: {
      handleAction: (event) => {
        seen = event;
        return { toast: { type: 'success', content: 'ok' } };
      },
    },
    commands: { handleAction: async () => { throw new Error('must not be called'); } },
  });
  const response = router.dispatch({ chatId: KEY, action: { value: { action: 'approve', t: 'tok' } } });
  assert.ok(seen, 'the bridge received the click');
  assert.equal(response.toast.content, 'ok');
});

await test('an unreadable callback value is ignored rather than throwing', () => {
  const { router } = createRouter();
  assert.equal(router.dispatch({ action: { value: undefined } }), undefined);
  assert.equal(router.dispatch({ action: { value: { nothing: true } } }), undefined);
});

await test('the stop button is present while running and gone once finished', () => {
  const running = stream.streamingCard(stateOf());
  const values = valuesOf(running).filter((value) => value.action === ACTION_STOP);
  assert.equal(values.length, 1, 'one stop control');
  assert.equal(values[0].ck, KEY, 'addressed to the conversation');

  const done = stream.finalizedCard(stateOf({ running: false, outcome: 'success' }));
  assert.equal(elementOf(done, 'stop_button'), undefined);
});
