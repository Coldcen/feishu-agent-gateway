/**
 * invisible
 *
 * Part of the streaming-card suite; the runner is `scripts/stream.mjs` and the harness is
 * `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/stream.mjs --only "<a test name>"
 *
 * @module scripts/stream/invisible
 */

import * as harness from './harness.mjs';

const {
  CardActionRouter,
  KEY,
  REAL_CADENCE,
  RecordingCardKit,
  ReplyManager,
  assert,
  createHitl,
  createReplies,
  context: streamContext,
  elementOf,
  elementText,
  join,
  mkdtempSync,
  quietLog,
  recovery,
  resolveConfig,
  settle,
  settleReal,
  stream,
  test,
  tmpdir,
} = harness;

// ── the failures that are invisible from both ends ──────────────────────────────────
//
// Every case below was reported from the chat as "nothing happened": no error, no failed API call,
// nothing in the log. That is what makes them worth a regression each — the only symptom is a reader
// waiting for a reply that is not coming.

await test('a session this channel retired is not routed into again', async () => {
  // `/new` retires the previous session, and the Harness refuses every turn admitted into a retired
  // one: it starts and ends as `blocked` in a few milliseconds, so the message is answered by
  // nothing at all. A retired session still *exists*, which is why the existence check is not the
  // test — the channel's own archive set is.
  const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
  const bindings = { oc_chat_1: { sessionId: 'session-old' } };
  const recorded = [];
  const state = {
    all: () => bindings,
    sessionFor: (key) => bindings[key]?.sessionId,
    entryFor: (key) => bindings[key],
    isArchived: (sessionId) => sessionId === 'session-old',
    unbind: async (key) => {
      delete bindings[key];
    },
    bind: async (key, sessionId) => {
      bindings[key] = { sessionId };
    },
    setOwner: async () => {},
  };
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return { create: async () => ({ sessionId: 'session-new' }) };
      if (name === 'sessionQuery') {
        return {
          observeSession: async () => ({ header: { cwd: '/tmp' }, [Symbol.dispose]: () => {} }),
        };
      }
      return undefined;
    },
  };
  const router = new SessionRouter({
    ctx,
    config: resolveConfig({}),
    state,
    log: quietLog,
    trail: { recordAlways: (event, detail) => recorded.push({ event, ...detail }) },
  });

  const result = await router.ensureSession('oc_chat_1');
  assert.equal(result.created, true, 'a fresh conversation answers the next message');
  assert.equal(result.sessionId, 'session-new');
  assert.equal(bindings.oc_chat_1.sessionId, 'session-new', 'and the chat is bound to it');
  assert.ok(
    recorded.some((entry) => entry.event === 'session.retired'),
    'the retirement that caused it is recorded',
  );
});

await test('frames for a session this channel once owned are never written off', async () => {
  // The negative cache is what makes outbound routing cheap: a session that is not ours is not looked
  // up again. It was also permanent — a session whose binding appeared a moment later stayed "not
  // ours" for the rest of the process, the whole turn's frames were dropped, the reply card never
  // opened, and the answer stayed in the Harness. A session this channel has owned is looked up again.
  const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
  const bindings = {};
  const recorded = [];
  const state = {
    all: () => bindings,
    sessionFor: () => undefined,
    entryFor: () => undefined,
    setOwner: async () => {},
  };
  const router = new SessionRouter({
    ctx: { get: () => undefined },
    config: resolveConfig({}),
    state,
    log: quietLog,
    trail: { recordAlways: (event, detail) => recorded.push({ event, ...detail }) },
  });

  router.rememberBinding('session-x', 'oc_chat_1');
  router.bySession.delete('session-x');
  assert.equal(router.conversationFor('session-x'), undefined, 'the binding really is gone');
  assert.ok(
    recorded.some((entry) => entry.event === 'outbound.dropped'),
    'and the dropped frame is recorded, not silently swallowed',
  );

  bindings.oc_chat_1 = { sessionId: 'session-x' };
  assert.equal(router.conversationFor('session-x'), 'oc_chat_1', 'a binding that lands late is found');
});

await test('switching back to a retired session un-retires it', async () => {
  // The archive set is the channel's memory of retiring a session, and it is what the next message is
  // checked against. `/resume` handing a chat back to a session the channel retired must clear it, or
  // the conversation the reader deliberately chose refuses every turn they send it.
  const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
  const unarchived = [];
  const bound = [];
  const state = {
    sessionFor: () => undefined,
    bind: async (key, sessionId) => bound.push([key, sessionId]),
    unarchive: async (sessionId) => unarchived.push(sessionId),
  };
  const router = new SessionRouter({
    ctx: { get: () => undefined },
    config: resolveConfig({}),
    state,
    log: quietLog,
  });

  await router.bindExisting('oc_chat_1', 'session-old');
  assert.deepEqual(unarchived, ['session-old'], 'choosing it clears the retirement');
  assert.deepEqual(bound, [['oc_chat_1', 'session-old']], 'and the binding is written');
});

await test('retiring a session releases every conversation bound to it', async () => {
  // One session can serve a direct chat, a group and a topic at once. `/new` used to unbind only the
  // chat it was typed in, so the others kept pointing at a retired session — and every message there
  // was answered with nothing.
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { openState } = await import('../../dist/shared/store.js');
  const home = mkdtempSync(join(tmpdir(), 'dsh-feishu-state-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const store = await openState({ log: silent });
    await store.bind('oc_direct', 'session-old');
    await store.bind('oc_group', 'session-old');
    await store.bind('oc_other', 'session-keep');

    const released = await store.unbindSession('session-old');
    assert.deepEqual([...released].sort(), ['oc_direct', 'oc_group'], 'both conversations released');
    assert.equal(store.sessionFor('oc_group'), undefined, 'including the one that did not ask');
    assert.equal(store.sessionFor('oc_other'), 'session-keep', 'unrelated bindings are untouched');

    await store.markArchived('session-old');
    assert.equal(store.isArchived('session-old'), true);
    await store.unarchive('session-old');
    assert.equal(store.isArchived('session-old'), false, 'and an archive can be cleared');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

await test('a turn that ends before its card opens still settles that card', async () => {
  // Creating a card is two round trips; a turn that ends in milliseconds — a refused prompt, a retired
  // session — wins that race. The terminal write used to land inside it, into a card that did not
  // exist yet, and the card that opened a moment later kept 「正在思考…」 and a 停止 button forever.
  // That frozen placeholder is exactly the report "the card is stuck".
  const { replies, cardkit } = createReplies({}, { cadence: REAL_CADENCE });
  const open = cardkit.open.bind(cardkit);
  cardkit.open = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return open(...args);
  };

  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.finalize(KEY, { reason: 'completed' });
  await settleReal();

  const card = cardkit.cardFor(state.cardId ?? 'card_1');
  assert.ok(card, 'the card was created');
  // The two things a frozen placeholder leaves behind: the running status row, and its stop button.
  // Asserted on the body rather than the whole card: the chat-list summary is a separate field the
  // real client sets through `finishStreaming`, and the simulator records that call instead of
  // rewriting it.
  assert.equal(elementOf(card, 'progress'), undefined, 'the running status row is gone');
  assert.equal(elementOf(card, 'stop_button'), undefined, 'and the stop button is gone');
});

await test('a turn with no card connection is delivered as a message instead of vanishing', async () => {
  // The card is the only thing that carries an answer, so a connection that is not ready used to drop
  // the whole turn: no card, no message, and a reader waiting for a reply that had nowhere to go.
  const cardkit = new RecordingCardKit();
  cardkit.ready = false;
  const sent = [];
  const replies = new ReplyManager({
    config: resolveConfig({}),
    log: quietLog,
    connection: { channel: { send: async (chatId, message) => sent.push({ chatId, message }) } },
    router: {},
    cardkit,
  });

  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '这就是答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  assert.equal(sent.length, 1, 'the turn was delivered once');
  assert.match(sent[0].message.markdown, /这就是答案/);
});

await test('a question submission always answers, and an empty one is refused', async () => {
  // Both halves of this were broken reports. A click that carried nothing readable returned
  // `undefined`, so the client showed no toast at all — "I pressed submit and nothing happened". And
  // a single-select question whose pick never arrived was submitted as `selected: []`, which the
  // model read as "the user chose nothing" and answered anyway.
  const hitl = await createHitl();
  const settled = [];
  const arm = () =>
    hitl.pending.set('tk_q', {
      kind: 'question',
      chatId: KEY,
      timer: undefined,
      createdAt: Date.now(),
      answer: (value) => settled.push(value),
    });
  const submit = (value, formValue, nonce) => ({
    chatId: KEY,
    operator: { openId: 'ou_1' },
    action: { value: { _: nonce, action: `qsubmit#${nonce}`, t: 'tk_q', ...value }, formValue },
  });
  const questions = { qs: [{ i: 'q1', k: 'choice', o: ['甲', '乙'], m: false }] };

  arm();
  const empty = hitl.handleAction(submit(questions, {}, 'n1'));
  assert.deepEqual(settled, [], 'an empty form decides nothing');
  assert.equal(empty?.toast.type, 'warning', 'and the reader is told why');

  const answered = hitl.handleAction(submit(questions, { q_0: '乙' }, 'n2'));
  assert.equal(settled.length, 1, 'a filled form settles the wait');
  assert.deepEqual(settled[0], { answers: [{ id: 'q1', selected: ['乙'] }] });
  assert.equal(answered?.toast.type, 'success');

  const unreadable = hitl.handleAction({ chatId: KEY, operator: { openId: 'ou_1' }, action: { value: undefined } });
  assert.ok(unreadable?.toast, 'a click nobody can read still produces a response');
});

await test('every card click is recorded, whatever it does', async () => {
  // "I pressed it and nothing happened" had no diagnosis: a refused click returns cleanly and leaves
  // no trace on either side. The click itself is now an event, with the outcome.
  const recorded = [];
  const clicks = [];
  const router = new CardActionRouter({
    hitl: {
      handleAction: (event) => {
        clicks.push(event);
        return { toast: { type: 'success', content: 'ok' } };
      },
    },
    commands: { handleAction: async () => undefined },
    replies: {},
    router: { conversationKey: () => KEY, conversationFor: () => KEY },
    replaceCard: async () => {},
    log: quietLog,
    trail: { recordAlways: (event, detail) => recorded.push({ event, ...detail }) },
  });

  router.dispatch({
    chatId: KEY,
    messageId: 'om_1',
    operator: { openId: 'ou_1' },
    action: { value: { _: 'n1', action: 'qsubmit#n1', t: 'tk' } },
  });
  assert.equal(clicks.length, 1, 'the HITL bridge still owns the click');
  const entry = recorded.find((item) => item.event === 'card.action');
  assert.equal(entry.action, 'qsubmit', 'the action is named');
  assert.equal(entry.kind, 'hitl');
  assert.equal(entry.chatId, KEY, 'and the click is placed in a chat');

  router.dispatch({ action: { value: undefined } });
  assert.equal(recorded.at(-1).outcome, 'unreadable', 'a value nobody can read is recorded too');
});

await test('a message sent mid-turn rolls the card over, and the new card starts from zero', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '第一段的答案');
  await settle();
  assert.match(elementText(cardkit.cardFor('card_1'), 'answer'), /第一段/, 'the first card has it');

  const rolled = replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '第二个问题' });
  assert.equal(rolled.turnsAhead, 1, 'the new card outlives the turn already running');
  assert.equal(rolled.answer, '', 'and it starts from zero without copying the first card answer');
  replies.noteActivity(KEY, { kind: 'commands', name: 'bash', args: { command: 'npm test' } });
  assert.match(
    replies.statusText(rolled),
    /正在运行命令/,
    'while the preceding turn is still running (turnsAhead > 0), status continues updating live activity instead of freezing at 已排队',
  );
  await settle();

  const first = cardkit.cardFor('card_1');
  assert.equal(elementOf(first, 'stop_button'), undefined, 'the old card stops being live');
  assert.match(JSON.stringify(first), /已接续到下方新卡片/, 'and says where the rest went');

  // The turn that was already running ends. That is not this card's turn.
  replies.finalize(KEY, { reason: 'completed', turnEnd: true });
  await settle();
  assert.equal(replies.isActive(KEY), true, 'the new card is still open for its own turn');
  assert.match(
    replies.statusText(rolled),
    /已排队，等待新一轮开始/,
    'between turns (turnsAhead === 0, awaitingTurn === true), status shows 已排队，等待新一轮开始…',
  );

  // Its own turn runs and ends.
  replies.markTurnStarted(KEY);
  replies.appendText(KEY, '第二段的答案');
  replies.finalize(KEY, { reason: 'completed', turnEnd: true });
  await settle();
  assert.equal(replies.isActive(KEY), false, 'its own turn end closes it');
  assert.match(elementText(cardkit.cardFor('card_2'), 'answer'), /第二段的答案/);
  assert.doesNotMatch(elementText(cardkit.cardFor('card_2'), 'answer'), /第一段/, 'never repeats the previous turn answer');
});

await test('queued messages behind a running turn each open their own card from zero when their turn starts', async () => {
  const { replies, cardkit } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_1', text: '问题 1' });
  const card1 = replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '问题 1' });
  replies.markTurnStarted(KEY);
  replies.appendText(KEY, '这是问题 1 的完整回答。');
  await settle();

  // While turn 1 is running (`hasRunningTurn(KEY) === true`), two follow-up messages arrive in the queue.
  assert.equal(replies.hasRunningTurn(KEY), true, 'turn 1 is currently running');
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_2', text: '问题 2' });
  replies.enqueueQueuedTurn(KEY, { requestId: 'req_2', sessionId: 'session-a', prompt: '问题 2' });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_3', text: '问题 3' });
  replies.enqueueQueuedTurn(KEY, { requestId: 'req_3', sessionId: 'session-a', prompt: '问题 3' });

  // Card 1 stays active until Turn 1 finishes.
  assert.equal(replies.active.get(KEY), card1, 'card 1 continues running turn 1 without being cut off');
  replies.finalize(KEY, { reason: 'completed', turnEnd: true });
  await settle();
  assert.equal(replies.isActive(KEY), false, 'card 1 closes cleanly when turn 1 ends');
  assert.equal(card1.answer, '这是问题 1 的完整回答。');

  // Turn 2 starts from the queue -> opens Card 2 from zero anchored to om_2.
  const card2 = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.markTurnStarted(KEY);
  assert.notEqual(card2.cardId, card1.cardId, 'turn 2 gets a brand-new card');
  assert.equal(card2.prompt, '问题 2', 'card 2 carries message 2 prompt');
  assert.equal(card2.trigger?.messageId, 'om_2', 'card 2 quotes message 2');
  assert.equal(card2.answer, '', 'card 2 starts from zero');
  replies.appendText(KEY, '这是问题 2 的独立回答。');
  replies.finalize(KEY, { reason: 'completed', turnEnd: true });
  await settle();
  assert.equal(card2.answer, '这是问题 2 的独立回答。', 'card 2 only has turn 2 answer');
  assert.doesNotMatch(elementText(cardkit.cardFor(card2.cardId), 'answer'), /问题 1 的完整回答/);

  // Turn 3 starts from the queue -> opens Card 3 from zero anchored to om_3.
  const card3 = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.markTurnStarted(KEY);
  assert.notEqual(card3.cardId, card2.cardId, 'turn 3 gets a brand-new card');
  assert.equal(card3.prompt, '问题 3', 'card 3 carries message 3 prompt');
  assert.equal(card3.trigger?.messageId, 'om_3', 'card 3 quotes message 3');
  assert.equal(card3.answer, '', 'card 3 starts from zero');
  replies.appendText(KEY, '这是问题 3 的独立回答。');
  replies.finalize(KEY, { reason: 'completed', turnEnd: true });
  await settle();
  assert.equal(card3.answer, '这是问题 3 的独立回答。', 'card 3 only has turn 3 answer');
});

await test('a card waiting for a turn that never comes is not left hanging', async () => {
  // A rolled-over card waits for the next turn. A message that was *steered* into the running turn
  // never starts one, so the card would wait until the half-hour safety valve — long enough to read
  // as hung. A timer closes it instead, and any non-turn-end finalize is never tolerated.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '插一句话' });
  await settle();

  replies.finalize(KEY, { reason: 'timeout' });
  await settle();
  assert.equal(replies.isActive(KEY), false, 'the safety close is honoured, not tolerated');
  assert.ok(cardkit.cardFor('card_2'), 'and the waiting card was the one closed');
});

await test('retiring a conversation closes the card a queued message left waiting', async () => {
  // **The report "切 /new 之后旧卡片还在更新，时间还在变".** `/new` walks away from the session the
  // card belongs to, and the only thing that used to close it was that session's `turn/end` — which a
  // card that superseded another one *tolerates* (`turnsAhead`), so the retirement was absorbed as
  // "the turn I was queued behind ended" and the card went on ticking, its counter climbing, under a
  // message whose turn was never going to run.
  const { replies } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '第一轮');
  await settle();
  replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '第二个问题' });
  replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '第三个问题' });
  await settle();
  const waiting = replies.active.get(KEY);
  assert.equal(waiting.turnsAhead, 2, 'the newest card is waiting behind two turn ends');
  assert.equal(waiting.awaitingTurn, true);

  // What the retired session's own turn end does: tolerated, and the card stays live.
  replies.finalize(KEY, { reason: 'aborted', turnEnd: true });
  await settle();
  assert.equal(replies.isActive(KEY), true, 'a turn end alone is absorbed, which is the bug');

  assert.equal(replies.retire(KEY), true, 'the conversation moved on, so the card is closed');
  await settle();
  assert.equal(replies.isActive(KEY), false, 'and it is closed on the spot');
  assert.equal(replies.retire(KEY), false, 'retiring an empty conversation is a no-op');
});

await test('a prompt on a retired card is settled, not left as a button that answers nothing', async () => {
  // "/new while I was being asked to approve something" leaves the request to be aborted by the same
  // command — but the abort reaches the bridge after the card is closed, so the settle would have
  // nowhere to land and the finished card would keep an approval button. A finished reply never
  // carries a live control, so the retirement settles the slot itself.
  const { replies, cardkit } = createReplies();
  const { approvalPromptElements, hitlInline } = await import('../../dist/channels/feishu/cards/hitl.js');
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(
    await replies.showHitlPrompt(KEY, hitlInline(approvalPromptElements({ request: { toolName: 'bash' }, token: 'tk' }))),
    true,
    'the approval is on the card',
  );
  await settle();

  replies.retire(KEY, { reason: 'aborted' });
  await settle();
  const card = cardkit.cardFor('card_1');
  const slot = JSON.stringify(elementOf(card, 'hitl_prompt'));
  assert.ok(slot.includes('会话已归档'), `the slot says what happened: ${slot.slice(0, 120)}`);
  assert.ok(!slot.includes('approve#'), 'and the approval button is gone');
});

await test('a duplicate-id refusal does not claim the answer was written', async () => {
  // The duplicate-id branch returns early, and the fingerprint invalidation used to sit *after* it: the
  // batch was refused, `setElement` never ran, yet `pushed.answer` claimed the new text had been sent.
  // Every later frame then computed "nothing changed", and the terminal patch compared against the same
  // stale value and skipped its repair too — the last chunk of an answer, silently missing.
  //
  // The reachable form of that frame is the prompt **insert**: the card already carries the slot (a
  // round that ended without taking its own element away), this instance believes it does not, and
  // Feishu refuses the insert as a duplicate while the same frame also carries new answer text.
  const recorded = [];
  const { replies, cardkit } = createReplies(
    {},
    { trail: { record: (event, detail) => recorded.push({ event, ...detail }), recordAlways() {}, recordFailure() {} } },
  );
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const { approvalHintElements, approvalPromptElements, hitlInline } = await import('../../dist/channels/feishu/cards/hitl.js');
  await replies.showHitlPrompt(
    KEY,
    hitlInline(approvalPromptElements({ request: { toolName: 'bash' }, token: 'tk' })),
  );
  await settle();
  assert.equal(state.hitl.onCard, true, 'the slot is on the card');
  replies.appendText(KEY, '前一段');
  await settle();

  // A new round: the slot is queued as an insert (the local belief), the card already has it.
  state.hitl.onCard = false;
  replies.settleHitlPrompt(KEY, hitlInline(approvalHintElements('approved')));
  assert.equal(state.hitl.queued, 'insert', 'queued as an insert, which is the frame that gets refused');
  cardkit.fail.batch = '300301 duplicate id';
  replies.appendText(KEY, '，后一段');
  await settle();
  assert.ok(
    recorded.some((entry) => entry.event === 'push.adopted'),
    `the duplicate-id branch is the one that ran: ${JSON.stringify(recorded.map((e) => e.event))}`,
  );
  assert.equal(state.pushed[stream.ANSWER_ELEMENT_ID], undefined, 'the refused frame is not counted as sent');

  // The failure clears, and the next frame — which owes a patch, not another insert — writes the text.
  cardkit.fail.batch = undefined;
  state.hitl.onCard = false;
  replies.settleHitlPrompt(KEY, hitlInline(approvalHintElements('approved')));
  replies.appendText(KEY, '。');
  await settle();
  const answer = elementOf(cardkit.cardFor(state.cardId), stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(answer.includes('后一段'), `the refused text is written on a later frame: ${answer.slice(-30)}`);
});

await test('a card write never rejects, however its failure path fails', async () => {
  // **The crash this exists for.** A recovery branch referenced a helper that did not exist. The write
  // runs from a timer, nobody awaits it, so the throw became an unhandled rejection and Node ended the
  // whole Host: `dsh: fatal load failure`. A card update is the least important thing this plugin
  // does — it may fail, and it may fail while failing.
  const { replies, cardkit } = createReplies();
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  const closed = new Error('失败：ErrMsg: streaming mode is closed');
  closed.code = 300309;
  cardkit.batchUpdate = async () => {
    throw closed;
  };
  cardkit.updateCardFull = async () => {
    throw new Error('rebuild refused');
  };
  // Even a diagnostic that throws must not become the failure it was recording.
  replies.trail = {
    record() {},
    recordAlways() {},
    recordFailure() {
      throw new Error('the trail itself is broken');
    },
  };

  await replies.push(state);
  replies.appendText(KEY, '写不出去的一帧');
  await settle();
  assert.ok(state.cardId, 'the card still exists, and the process is still here');
});

await test('a card whose streaming mode was closed is rebuilt instead of going silent', async () => {
  // Feishu answers `300309` to every element write once streaming is off — what an adopted card looks
  // like when the instance that closed it went away. Left alone, every frame fails from then on and
  // the reader's answer never appears again. A full update needs no streaming mode, and re-opens it.
  const { replies, cardkit } = createReplies();
  replies.workspaces = { async describe() { return { workspace: 'rebuild-repo', title: '重建标题' }; } };
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '半句答案');
  await settle();
  const created = cardkit.created.length;

  const closed = new Error('失败：ErrMsg: streaming mode is closed');
  closed.code = 300309;
  // Both write paths: an answer tick goes through the typewriter endpoint, a status tick through the
  // batch — and Feishu rejects each of them with the same code once streaming is off.
  cardkit.batchUpdate = async () => {
    throw closed;
  };
  const realSetElement = cardkit.setElement.bind(cardkit);
  cardkit.setElement = async (cardId, elementId, content, sequence) => {
    throw closed;
  };
  const realFull = cardkit.updateCardFull.bind(cardkit);
  let rebuilt = 0;
  cardkit.updateCardFull = async (...args) => {
    rebuilt += 1;
    return realFull(...args);
  };

  replies.appendText(KEY, '，继续写');
  await settle();
  assert.ok(rebuilt > 0, 'the card was rebuilt whole');
  assert.equal(cardkit.created.length, created, 'without opening a second one');
  assert.match(elementText(cardkit.cardFor(), 'answer'), /半句答案/, 'and it carries the answer');
  const rebuiltContext = unescape(elementText(cardkit.cardFor(), streamContext.CONTEXT_ELEMENT_ID));
  assert.ok(rebuiltContext.includes('rebuild-repo') && rebuiltContext.includes('重建标题'), 'and preserves both context fields');
  assert.equal(state.contextState, 'present');
  assert.equal(state.pushed.context, JSON.stringify(streamContext.contextElement(state)), 'the rebuild synchronizes its fingerprint');
  assert.ok(state.cardId);
  void realSetElement;
});

await test('a card that lost its status bar is rebuilt a bounded number of times, then left alone', async () => {
  // Another writer settled the card, so `progress_status` is gone and every patch is refused — a crash
  // log held 229 of these in a row. A rebuild restores it; a card that keeps losing it is not ours.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '答案');
  await settle();

  const gone = new Error('批量更新卡片 失败：ErrMsg: not find elementID : progress_status;');
  gone.code = 300313;
  let batches = 0;
  cardkit.batchUpdate = async () => {
    batches += 1;
    throw gone;
  };
  cardkit.setElement = async () => {
    throw gone;
  };
  let rebuilt = 0;
  cardkit.updateCardFull = async () => {
    rebuilt += 1;
  };
  for (let round = 0; round < 6; round += 1) {
    replies.noteActivity?.(KEY, { kind: 'tool', name: `t${round}` });
    replies.appendText(KEY, `${round}`);
    await settle();
  }
  assert.ok(rebuilt >= 1 && rebuilt <= 2, `rebuilt ${rebuilt} times`);
  const settled = batches;
  replies.appendText(KEY, '还在写');
  await settle();
  assert.equal(batches, settled, 'an unreachable card is not written again');
});

await test('a timeout is retried, not reported as a failed update', async () => {
  // A timeout says nothing about the card. Reporting it once per tick buries every other line in the
  // log, and giving up on the frame loses the text.
  const recorded = [];
  const { replies, cardkit } = createReplies(
    {},
    { trail: { record: (event, detail) => recorded.push({ event, ...detail }), recordFailure() {}, recordAlways() {} } },
  );
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '一帧');
  await settle();
  recorded.length = 0;

  const timeout = new Error('read ETIMEDOUT');
  timeout.code = 'ETIMEDOUT';
  cardkit.batchUpdate = async () => {
    throw timeout;
  };
  cardkit.setElement = async () => {
    throw timeout;
  };
  replies.appendText(KEY, '又一帧');
  await settle();

  assert.equal(
    recorded.filter((entry) => entry.event === 'push.failed').length,
    0,
    'not reported as a card failure',
  );
  assert.ok(
    recorded.some((entry) => entry.event === 'push.retry'),
    'and the next tick is allowed to retry it',
  );
});

await test('a configured footer is appended to a finished reply, and an empty one adds nothing', async () => {
  // The field promised "a line appended to every finished reply" and nothing read it: it was in the
  // schema, the settings page and the summary contract, and inert. Empty stays empty — that is why
  // nobody noticed, and it is also why enabling it cannot change any existing chat.
  const { replies, cardkit } = createReplies({ replyFooter: '由 DSH 发送 · example.com' });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '好了。');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const card = cardkit.cardFor(state.cardId);
  assert.ok(JSON.stringify(card).includes('由 DSH 发送 · example.com'), 'the footer is on the finished card');

  const { replies: plain, cardkit: plainKit } = createReplies();
  const plainState = plain.ensure({ conversationKey: KEY, sessionId: 'session-b' });
  await settle();
  plain.appendText(KEY, '好了。');
  plain.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.ok(
    !JSON.stringify(plainKit.cardFor(plainState.cardId)).includes('reply_footer'),
    'and nothing is added when it is unset',
  );
});

await test('a rolled-over card whose predecessor never emitted turn/end still closes on its own turn/end, and /stop clears queued turnsAhead', async () => {
  const { replies } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  // Suppose the previous turn died without emitting `turn/end`, and a new message rolls the card over.
  const rolled = replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '可以了吗' });
  assert.equal(rolled.turnsAhead, 1);
  assert.equal(rolled.queuedTurns, 1);

  // When the new turn's own `turn/start` arrives (`markTurnStarted`), `turnsAhead` clamps to `queuedTurns` (0)
  // so this turn's own `turn/end` will not be swallowed as if it were the dead predecessor's.
  replies.markTurnStarted(KEY);
  assert.equal(rolled.turnsAhead, 0, 'markTurnStarted reconciles stale turnsAhead when the new turn starts');
  replies.appendText(KEY, '已经好了。');
  replies.finalize(KEY, { reason: 'completed', turnEnd: true });
  await settle();
  assert.equal(replies.isActive(KEY), false, 'the card closes on its own turn/end instead of hanging');

  // If multiple messages rolled over (`turnsAhead > 0`) and the user clicks Stop (`markStopping`),
  // `turnsAhead` is cleared immediately so the first `turn/end` closes the card.
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '继续 1' });
  const multiRolled = replies.rollover({ conversationKey: KEY, sessionId: 'session-a', prompt: '继续 2' });
  assert.equal(multiRolled.turnsAhead, 2);
  replies.markStopping(KEY);
  assert.equal(multiRolled.turnsAhead, 0, 'markStopping clears queued turnsAhead');
  replies.finalize(KEY, { reason: 'aborted', turnEnd: true });
  await settle();
  assert.equal(replies.isActive(KEY), false, 'the card closes immediately after Stop');
});


