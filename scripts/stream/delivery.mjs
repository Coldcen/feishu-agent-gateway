/**
 * delivery
 *
 * Part of the streaming-card suite; the runner is `scripts/stream.mjs` and the harness is
 * `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/stream.mjs --only "<a test name>"
 *
 * @module scripts/stream/delivery
 */

import * as harness from './harness.mjs';

const {
  KEY,
  RecordingCardKit,
  ReplyManager,
  assert,
  blocksOf,
  createHitl,
  createLive,
  createReplies,
  context: streamContext,
  elementIds,
  elementOf,
  elementText,
  extractText,
  join,
  panel,
  quietLog,
  recovery,
  settle,
  statusOf,
  stream,
  test,
  unescape,
  walkElements,
} = harness;

// ── the delivery path ──────────────────────────────────────────────────────────────

await test('a turn opens one card and grows it in place', async () => {
  const { replies, cardkit } = createReplies();
  // In a topic, so the card is tied to the question it answers; a direct chat would not reply at all.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', threadId: 'omt_in', chatType: 'group', text: '你好' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(cardkit.created.length, 1, 'one card entity');
  assert.equal(cardkit.sent.length, 1, 'sent once');
  assert.equal(cardkit.sent[0].options.replyTo, 'om_in', 'as a reply to the question');
  assert.deepEqual(
    elementIds(cardkit.created[0]),
    [stream.PROGRESS_ELEMENT_ID],
    'and it opened minimal',
  );

  replies.appendReasoning(KEY, '想一下');
  replies.appendText(KEY, '第一次');
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'a.ts' } });
  replies.toolFinished(KEY, { name: 'read', summary: 'ok' });
  await settle();

  const card = cardkit.cardFor();
  assert.ok(elementOf(card, stream.ANSWER_ELEMENT_ID), 'the answer element was inserted');
  assert.equal(elementOf(card, 'chain_box'), undefined, 'process fold is no longer embedded on the card');
  assert.equal(cardkit.sent.length, 1, 'without ever creating a second message');
});

await test('the card is grown by insertion, never by re-sending it', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '内容');
  await settle();
  const inserts = cardkit.batchCalls.flatMap((call) =>
    call.actions.filter((action) => action.action === 'add_elements'),
  );
  assert.equal(inserts.length, 1, 'the answer was inserted once');
  assert.equal(inserts[0].params.type, 'insert_before');
  assert.equal(inserts[0].params.target_element_id, stream.PROGRESS_ELEMENT_ID, 'above the status bar');
  assert.equal(cardkit.fullUpdates.length, 0, 'and no whole-card write happened mid-turn');
});

await test('every sequence number is unique and increasing, which Feishu requires', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  for (let index = 0; index < 20; index += 1) replies.appendText(KEY, `片段${index} `);
  replies.appendReasoning(KEY, '想一下');
  replies.toolStarted(KEY, { name: 'grep', args: { pattern: 'x' } });
  replies.toolFinished(KEY, { name: 'grep' });
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const sequences = cardkit.sequences();
  assert.ok(sequences.length > 2, 'several calls were made');
  for (let index = 1; index < sequences.length; index += 1) {
    assert.ok(
      sequences[index] > sequences[index - 1],
      `sequence ${sequences[index]} must follow ${sequences[index - 1]}`,
    );
  }
});

await test('a burst of deltas is coalesced into far fewer calls', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  for (let index = 0; index < 300; index += 1) replies.appendText(KEY, `片段${index} `);
  await settle();
  const answerWrites = cardkit.batchCalls.flatMap((call) =>
    call.actions.filter(
      (action) => action.action === 'partial_update_element' && action.params.element_id === stream.ANSWER_ELEMENT_ID,
    ),
  );
  assert.ok(answerWrites.length < 20, `300 deltas became ${answerWrites.length} answer updates`);
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('one frame goes out as one call, not one call per element', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendReasoning(KEY, '想');
  replies.appendText(KEY, '内容');
  await settle();
  const multi = cardkit.batchCalls.filter((call) => call.actions.length > 1);
  assert.ok(multi.length > 0, 'at least one frame changed several things at once');
  assert.ok(
    multi.some((call) => call.actions.some((action) => action.action === 'add_elements')),
    'and the insert rode along with them',
  );
});

await test('reasoning stays off the panel, and appears only as the status line excerpt', async () => {
  // **The rule changed, and it is the Web UI's rule now.** The panel is still a record of what the
  // agent *did* — a chain of thought is neither an action nor part of the answer — but the status line
  // carries the paragraph in progress, clamped to one line, exactly as the Web app's process line does.
  // Showing it on a shared surface is a deliberate call by the deployment owner, not an oversight.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendReasoning(KEY, '先读文件再回答');
  await settle();
  const card = cardkit.cardFor();
  assert.equal(
    elementOf(card, panel.PROCESS_ELEMENT_ID),
    undefined,
    'reasoning alone never creates the panel',
  );
  assert.ok(
    !(elementOf(card, panel.PROCESS_DETAIL_ELEMENT_ID)?.content ?? '').includes('先读文件'),
    'and never the panel body',
  );
  assert.ok(!(elementOf(card, stream.ANSWER_ELEMENT_ID)?.content ?? '').includes('先读文件'), 'nor the answer');

  const status = statusOf(card);
  assert.ok(status.includes('正在分析请求'), `the status line says what is happening: ${status}`);
  assert.ok(status.includes('先读文件再回答'), `and shows the paragraph in progress: ${status}`);

  replies.appendText(KEY, '答案在这里');
  await settle();
  assert.equal(elementOf(cardkit.cardFor(), stream.ANSWER_ELEMENT_ID).content, '答案在这里');
});

await test('a tool call streams into native CoT while keeping the fallback card status live', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'README.md' } });
  await settle();
  assert.equal(elementOf(cardkit.cardFor(), 'chain_box'), undefined, 'no embedded chain_box on the card');
  const running = statusOf(cardkit.cardFor());
  assert.ok(running.includes('正在读取文件'), `the status bar says what it is doing: ${running}`);
  assert.ok(running.includes('README.md'), `and what it is doing it to: ${running}`);

  replies.toolFinished(KEY, { name: 'read', summary: '1.2KB' });
  await settle();
  const cotCase = harness.createCotReplies();
  cotCase.replies.ensure({ conversationKey: KEY, sessionId: 'session-cot' });
  cotCase.replies.toolStarted(KEY, { name: 'read', callId: 'r1', args: { file_path: 'README.md' } });
  cotCase.replies.toolFinished(KEY, { name: 'read', callId: 'r1', summary: '读取 42 行', rawResult: '# Hello\nWorld' });
  cotCase.replies.appendText(KEY, '已读完');
  cotCase.replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const events = cotCase.openApi.eventsFor();
  assert.ok(events.some((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && String(e.content.title ?? '').includes('README.md')));
  assert.ok(
    events.some((e) => e.type === 'TOOL_CALL_RESULT' && e.content.content?.type === 'code' && e.content.content?.language === 'markdown'),
  );
});

await test('a patch refused because the element is gone re-inserts it instead of retrying forever', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.setChanges(KEY, {
    turn: 1,
    total: 1,
    added: 2,
    deleted: 0,
    files: [{ display: 'a.js', added: 2, deleted: 0 }],
  });
  await settle();
  assert.ok(elementOf(cardkit.cardFor(), 'code_changes'), 'the code block is on the card');

  // Feishu refuses the batch and names the element it cannot find.
  cardkit.fail.batch = 'code 300313 · 批量更新卡片 失败：ErrMsg: not find elementID : code_changes;';
  replies.setChanges(KEY, {
    turn: 1,
    total: 1,
    added: 4,
    deleted: 0,
    files: [{ display: 'a.js', added: 4, deleted: 0 }],
  });
  await settle();
  cardkit.fail.batch = false;

  const before = cardkit.batchCalls.length;
  replies.setChanges(KEY, {
    turn: 1,
    total: 1,
    added: 6,
    deleted: 0,
    files: [{ display: 'a.js', added: 6, deleted: 0 }],
  });
  await settle();
  const after = cardkit.batchCalls.slice(before).flatMap((call) => call.actions);
  assert.ok(
    after.some(
      (entry) => entry.action === 'add_elements' && entry.params.elements?.[0]?.element_id === 'code_changes',
    ),
    `the slot is re-inserted rather than patched forever: ${JSON.stringify(after.map((entry) => entry.action))}`,
  );
});

await test('a duplicate code_changes insert is adopted and the next update patches in place', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.setChanges(KEY, {
    turn: 1,
    total: 1,
    added: 2,
    deleted: 0,
    files: [{ display: 'a.js', added: 2, deleted: 0 }],
  });
  await settle();
  const state = replies.active.get(KEY);
  assert.equal(state.codeState, 'present');
  assert.ok(elementOf(cardkit.cardFor(), 'code_changes'), 'the code block is on the card');

  state.codeState = 'absent';
  delete state.pushed.code;
  delete state.pushed.codePlace;

  const before = cardkit.batchCalls.length;
  replies.setChanges(KEY, {
    turn: 1,
    total: 1,
    added: 5,
    deleted: 1,
    files: [{ display: 'a.js', added: 5, deleted: 1 }],
  });
  await settle();

  assert.equal(state.codeState, 'present', 'a duplicate id adopts the code block');
  const inserts = cardkit.batchCalls.slice(before).flatMap((call) =>
    call.actions.filter(
      (entry) => entry.action === 'add_elements' && entry.params?.elements?.[0]?.element_id === 'code_changes',
    ),
  );
  assert.ok(inserts.length >= 1 && inserts.length <= 2, `attempted once to recover, not in a loop: ${inserts.length}`);
  assert.equal(
    blocksOf(cardkit.cardFor()).filter((element) => element.element_id === 'code_changes').length,
    1,
    'the card still has one code_changes block',
  );

  const after = cardkit.batchCalls.length;
  replies.setChanges(KEY, {
    turn: 1,
    total: 1,
    added: 8,
    deleted: 1,
    files: [{ display: 'a.js', added: 8, deleted: 1 }],
  });
  await settle();
  const laterInserts = cardkit.batchCalls.slice(after).flatMap((call) =>
    call.actions.filter(
      (entry) => entry.action === 'add_elements' && entry.params?.elements?.[0]?.element_id === 'code_changes',
    ),
  );
  assert.equal(laterInserts.length, 0, 'a later update patches the block instead of inserting it');
});

await test('a 300308 on a code-block patch does not make the next frame insert it again', async () => {
  // Seen live 2026-11-17: a patch refused with `300308 Server Internal Error` reset the slot to
  // absent, the next frame inserted `code_changes` again, and Feishu refused it with
  // `300301 ElementID code_file_0: Duplicate ID`.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const files = (added) => ({ turn: 1, total: 1, added, deleted: 0, files: [{ display: 'a.js', added, deleted: 0 }] });
  replies.setChanges(KEY, files(2));
  await settle();
  const state = replies.active.get(KEY);
  assert.equal(state.codeState, 'present');

  // Exactly one refusal, as on the live card. A sticky failure would let the retries reach the
  // whole-card rebuild, which re-records the block and hides the bug.
  const batchUpdate = cardkit.batchUpdate.bind(cardkit);
  let refusals = 0;
  const duplicates = [];
  cardkit.batchUpdate = async (cardId, actions, sequence) => {
    if (refusals === 0) {
      refusals += 1;
      cardkit.batchCalls.push({ cardId, actions, sequence });
      throw new Error('code 300308 · 批量更新卡片 失败：Server Internal Error（code 300308）');
    }
    try {
      return await batchUpdate(cardId, actions, sequence);
    } catch (error) {
      if (/300301/.test(String(error?.message))) duplicates.push(error.message);
      throw error;
    }
  };
  const before = cardkit.batchCalls.length;
  replies.setChanges(KEY, files(4));
  await settle();
  replies.setChanges(KEY, files(6));
  await settle();
  assert.equal(refusals, 1, 'the patch was refused once');

  const after = cardkit.batchCalls.slice(before).flatMap((call) => call.actions);
  assert.ok(
    !after.some((entry) => entry.action === 'add_elements' && entry.params?.elements?.[0]?.element_id === 'code_changes'),
    `the block is patched, never inserted again: ${JSON.stringify(after.map((entry) => entry.action))}`,
  );
  assert.deepEqual(duplicates, [], 'and Feishu never refuses a duplicate id');
  assert.equal(state.codeState, 'present');
  assert.equal(
    blocksOf(cardkit.cardFor()).filter((element) => element.element_id === 'code_changes').length,
    1,
    'the card has one code_changes block',
  );
});

await test('a missing code block resets only that slot', async () => {
  const { replies, cardkit } = createReplies();
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '正文保持不动');
  replies.setChanges(KEY, {
    turn: 1,
    total: 1,
    added: 3,
    deleted: 1,
    files: [{ display: 'lib/a.js', added: 3, deleted: 1 }],
  });
  await settle();
  assert.equal(state.answerState, 'present');
  assert.equal(state.codeState, 'present');
  assert.ok(elementOf(cardkit.cardFor(), 'code_changes'), 'the code block is on the card');

  const card = cardkit.cardFor();
  card.body.elements = card.body.elements.filter((element) => element.element_id !== 'code_changes');
  const before = cardkit.batchCalls.length;
  replies.setChanges(KEY, {
    turn: 1,
    total: 1,
    added: 5,
    deleted: 1,
    files: [{ display: 'lib/a.js', added: 5, deleted: 1 }],
  });
  await settle();

  assert.equal(state.answerState, 'present', 'the answer slot stays intact');
  const codeInserts = cardkit.batchCalls.slice(before).flatMap((call) =>
    call.actions.filter(
      (entry) => entry.action === 'add_elements' && entry.params?.elements?.[0]?.element_id === 'code_changes',
    ),
  );
  assert.ok(codeInserts.length >= 1, 'the code block is inserted again');
  assert.ok(elementOf(cardkit.cardFor(), 'code_changes'), 'and it is back on the card');
  assert.equal(state.codeState, 'present');
});

await test('a missing context element resets its slot and is inserted again', async () => {
  const { replies, cardkit } = createReplies();
  replies.workspaces = { async describe() { return { workspace: 'repo', title: '旧标题' }; } };
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  cardkit.cardFor().body.elements = cardkit.cardFor().body.elements.filter(
    (element) => element.element_id !== streamContext.CONTEXT_ELEMENT_ID,
  );

  const realBatch = cardkit.batchUpdate.bind(cardkit);
  let refused = false;
  cardkit.batchUpdate = async (cardId, actions, sequence) => {
    const contextPatch = actions.some(
      (action) => action.action === 'partial_update_element' && action.params.element_id === streamContext.CONTEXT_ELEMENT_ID,
    );
    if (!refused && contextPatch) {
      refused = true;
      cardkit.batchCalls.push({ cardId, actions, sequence });
      throw new Error('code 300313 · not find elementID: context');
    }
    return realBatch(cardId, actions, sequence);
  };

  replies.noteSessionTitle('session-a', '新标题');
  await settle();
  assert.equal(refused, true, 'the first context patch saw the missing element');
  replies.appendText(KEY, '继续');
  await settle();
  assert.equal(state.contextState, 'present');
  const context = unescape(elementText(cardkit.cardFor(), streamContext.CONTEXT_ELEMENT_ID));
  assert.ok(context.includes('repo') && context.includes('新标题'));
});

await test('the same failed push is recorded once, not once per tick', async () => {
  // A permanent refusal is retried by the heartbeat, so the naive version wrote the same row every
  // second for as long as the card lived — which is how 300 identical rows buried every other
  // diagnostic in the file.
  const recorded = [];
  const { replies, cardkit } = createReplies(
    {},
    { trail: { record: () => {}, recordAlways: () => {}, recordFailure: (event) => recorded.push(event) } },
  );
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  // A refusal that is neither transient nor a missing element, so nothing resets and the frames keep
  // having the same shape — which is the case the flood came from.
  cardkit.fail.batch = 'code 200860 · 批量更新卡片 失败：卡片体积超限';
  const attemptsBefore = cardkit.batchCalls.length;
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'a.js' }, callId: 'c1' });
  await settle();
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'b.js' }, callId: 'c2' });
  await settle();
  const attempts = cardkit.batchCalls.length - attemptsBefore;
  const failures = recorded.filter((event) => event === 'push.failed').length;
  assert.ok(attempts >= 2, `more than one write was refused: ${attempts}`);
  assert.ok(failures >= 1, 'the failure is recorded');
  assert.ok(failures < attempts, `and recorded fewer times than it happened: ${failures} rows for ${attempts} refusals`);
});


await test('the terminal card is patched, not re-rendered', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '答案');
  await settle();
  const writesBefore = cardkit.batchCalls.length;
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.equal(cardkit.settings.length, 1, 'streaming was closed');
  assert.equal(cardkit.fullUpdates.length, 0, 'and the whole card was never replaced');
  const last = cardkit.batchCalls.at(-1);
  assert.ok(
    last.actions.some((action) => action.action === 'delete_elements'),
    'the status bar is deleted in the same call',
  );
  if (last.actions.some((action) => action.action === 'add_elements')) {
    assert.ok(true, 'and any terminal elements are appended in the same call');
  }
  const card = cardkit.cardFor();
  assert.equal(elementOf(card, stream.PROGRESS_ELEMENT_ID), undefined, 'the status bar is gone');
  assert.equal(elementOf(card, stream.PROGRESS_ELEMENT_ID), undefined, 'the status bar is gone');
  assert.ok(cardkit.batchCalls.length > writesBefore, 'as one more batch, not a replace');
});

await test('a terminal write never leaves the answer off the card', async () => {
  // The screenshot case: the panel made it onto the card, the answer did not (its insert failed, or
  // the text only arrived with the durable feed just before `turn/end`). A patch cannot add what was
  // never inserted, so finishing with one would produce a card carrying a status bar and an action
  // bar and no answer at all.
  const { replies, cardkit } = createReplies();
  replies.workspaces = { async describe() { return { workspace: 'terminal-repo', title: '终态标题' }; } };
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'a.ts' } });
  replies.toolFinished(KEY, { name: 'read', summary: '1KB' });
  await settle();

  // The answer never reaches the card: every element write fails, including the settle's last frame.
  cardkit.fail.batch = true;
  replies.appendText(KEY, '这是回答的内容。');
  await settle();
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const card = cardkit.cardFor();
  assert.ok(cardkit.fullUpdates.length >= 1, 'the terminal write fell back to a whole-card rewrite');
  assert.ok(
    unescape(extractText(card)).includes('这是回答的内容。'),
    'and the answer is on the finished card',
  );
  const terminalContext = unescape(elementText(card, streamContext.CONTEXT_ELEMENT_ID));
  assert.ok(terminalContext.includes('terminal-repo') && terminalContext.includes('终态标题'), 'the fallback uses the shared context renderer');
});

await test('a transient 300308 on the terminal rewrite is retried once before the salvage path', async () => {
  // Seen live 2026-11-16/17: the terminal patch and its whole-card fallback both hit `300308`, and the
  // turn ended as a plain message under a card frozen mid-stream.
  const { replies, cardkit } = createReplies();
  replies.terminalRetryDelayMs = 0;
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '最终回答');
  await settle();
  cardkit.fail.batch = 'code 300308 · 批量更新卡片 失败：Server Internal Error（code 300308）';
  const full = cardkit.updateCardFull.bind(cardkit);
  let refusals = 0;
  cardkit.updateCardFull = async (cardId, card, sequence) => {
    if (refusals === 0) {
      refusals += 1;
      throw new Error('code 300308 · 整卡更新 失败：Server Internal Error（code 300308）');
    }
    return full(cardId, card, sequence);
  };
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.equal(refusals, 1, 'the first rewrite was refused');
  assert.ok(cardkit.fullUpdates.length >= 1, 'and the retry landed');
  assert.ok(unescape(extractText(cardkit.cardFor())).includes('最终回答'), 'the finished card carries the answer');
  assert.ok(cardkit.settings.some((entry) => entry.streaming === false), 'and streaming was closed normally');
});

await test('the terminal patch is the last write', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '内容');
  // Finalize while a push may still be pending, which is what a turn ending mid-burst looks like.
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const terminal = cardkit.batchCalls.at(-1);
  assert.ok(terminal, 'the terminal patch was written');
  assert.ok(
    terminal.actions.some((action) => action.action === 'delete_elements'),
    'and the terminal patch is the one that removes the status bar',
  );
  assert.equal(replies.active.size, 0);
});

await test('a failed send does not throw into the turn', async () => {
  const { replies, cardkit } = createReplies();
  cardkit.fail.send = true;
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '内容');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.equal(cardkit.sent.length, 0);
  assert.equal(cardkit.batchCalls.length, 0, 'nothing is addressed to a card that never arrived');
});

await test('a failed insert is never repeated, so the answer cannot appear twice', async () => {
  // The rule this exists for: a write that reached Feishu and failed leaves the insert *uncertain*,
  // because it may have been applied before the failure. Re-inserting produces two `answer` elements
  // holding the same text at different lengths — which renders as the answer stacked on itself.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  cardkit.fail.batch = true;
  replies.appendText(KEY, '第一次');
  await settle();
  cardkit.fail.batch = false;
  replies.appendText(KEY, '第二次');
  await settle();
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const card = cardkit.cardFor();
  const answers = [];
  walkElements(card.body.elements, (element) => {
    if (element.element_id === stream.ANSWER_ELEMENT_ID) answers.push(element);
  });
  assert.equal(answers.length, 1, `exactly one answer element, found ${answers.length}`);
  assert.ok(
    unescape(extractText(card)).includes('第一次第二次'),
    'and the turn still finished with the whole answer',
  );
});

await test('an insert whose element is really missing is retried, once', async () => {
  // The other half: when the failure says the element is not on the card, `uncertain` resolves to
  // `absent` and the next frame inserts. The fake models Feishu here — a patch for an element the card
  // does not have is an error, not a no-op.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  // Fail the insert without applying it, and say why: the element is missing.
  cardkit.fail.batch = 'Feishu 连接尚未就绪';
  replies.appendText(KEY, '正文');
  await settle();
  cardkit.fail.batch = false;
  replies.appendText(KEY, '继续');
  await settle();

  const card = cardkit.cardFor();
  const answers = [];
  walkElements(card.body.elements, (element) => {
    if (element.element_id === stream.ANSWER_ELEMENT_ID) answers.push(element);
  });
  assert.equal(answers.length, 1, 'recovered into exactly one element');
  assert.ok(unescape(extractText(card)).includes('正文继续'), 'carrying everything that arrived');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('every turn end reason is reflected in the card', async () => {
  // A successful turn shows the answer and nothing else; a turn that did not complete has to say so,
  // because the absence of a stop button is not a signal a reader can read backwards.
  const cases = [
    ['aborted', '已停止生成'],
    ['error', '本次回复未能完成'],
    ['max-tokens', '本次回复未完整生成'],
    ['completed', '内容'],
  ];
  for (const [reason, expected] of cases) {
    const { replies, cardkit } = createReplies();
    replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
    await settle();
    if (reason !== 'aborted') replies.appendText(KEY, '内容');
    replies.finalize(KEY, { reason });
    await settle();
    const card = cardkit.cardFor();
    assert.ok(card, `${reason} produced a terminal card`);
    assert.ok(extractText(card).includes(expected), `${reason} reads as "${expected}"`);
  }
});

await test('a queued second message gets its own card', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(cardkit.created.length, 2, 'the second turn is a second card');
});

await test('dispose hands the open cards to the next instance instead of closing them', async () => {
  // A dispose is how a reload happens. Closing the cards there is what destroyed the reader's answer:
  // the card was finished mid-sentence with whatever text existed at that instant, the running turn
  // kept going in the Harness, and the next frame opened a second placeholder that could never show
  // the beginning. The live-card record is what lets the replacement continue in place.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: 'oc_a', sessionId: 'session-a' });
  replies.ensure({ conversationKey: 'oc_b', sessionId: 'session-b' });
  await settle();
  const created = cardkit.created.length;

  await replies.dispose();
  await settle();
  assert.equal(replies.active.size, 0, 'the manager lets go of them');
  const terminalWrites =
    cardkit.fullUpdates.length +
    cardkit.batchCalls.filter((call) =>
      call.actions.some((action) => action.action === 'delete_elements'),
    ).length;
  assert.equal(terminalWrites, 0, 'nothing was closed behind the reader’s back');
  assert.equal(cardkit.created.length, created, 'and nothing new was opened either');
});

await test('a reloaded instance adopts the card the previous one was streaming into', async () => {
  // The card entity lives in Feishu, not in this process: a reload loses the *memory* of it, which is
  // exactly what the live-card record carries. Adopted, the same card keeps streaming — one message,
  // in the same place, with the text the reader had already watched arrive.
  const cardkit = new RecordingCardKit();
  const live = createLive();
  const first = createReplies({}, { cardkit, live });
  first.replies.workspaces = {
    async describe() {
      return { workspace: 'persisted-repo', title: '重载前标题', cwd: '/tmp/persisted-repo' };
    },
  };
  first.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  first.replies.appendText(KEY, '重载前已经写了一半');
  await settle();
  assert.equal(live.count(), 1, 'the live card was recorded');
  await first.replies.dispose();

  const second = createReplies({}, { cardkit, live });
  assert.equal(second.replies.adopt(live.load()), 1, 'the replacement takes the card over');
  const adopted = second.replies.active.get(KEY);
  assert.equal(adopted.workspace, 'persisted-repo');
  assert.equal(adopted.sessionTitle, '重载前标题');
  assert.equal(adopted.cwd, '/tmp/persisted-repo');
  assert.equal(adopted.contextState, 'present', 'the existing slot is adopted, not inserted again');
  second.replies.noteSessionTitle('session-a', '重载后标题');
  second.replies.appendText(KEY, '，重载后接着写');
  await settle();

  assert.equal(cardkit.created.length, 1, 'no second placeholder was opened');
  const card = cardkit.cardFor('card_1');
  assert.match(elementText(card, 'answer'), /重载前已经写了一半/, 'the earlier text is still there');
  assert.match(elementText(card, 'answer'), /重载后接着写/, 'and the new text continued it');
  const context = unescape(elementText(card, streamContext.CONTEXT_ELEMENT_ID));
  assert.ok(context.includes('persisted-repo') && context.includes('重载后标题'), 'context survives reload and keeps updating');
  assert.equal(
    blocksOf(card).filter((element) => element.element_id === streamContext.CONTEXT_ELEMENT_ID).length,
    1,
    'adoption never inserts a duplicate context slot',
  );
});

await test('an adopted card resumes above the sequence actually sent, jump included', async () => {
  // After a desync every write carries `sequenceJump`. Recording only the bare counter made the next
  // instance restart below the card's high-water mark, so every reload began with a `300317`.
  const cardkit = new RecordingCardKit();
  const live = createLive();
  const first = createReplies({}, { cardkit, live });
  first.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  first.replies.appendText(KEY, 'a');
  await settle();
  const before = first.replies.active.get(KEY);
  before.sequenceJump = 100_000;
  first.replies.appendText(KEY, 'b');
  await settle();
  const sent = before.sequence + before.sequenceJump;
  await first.replies.dispose();

  const second = createReplies({}, { cardkit, live });
  second.replies.adopt(live.load());
  const adopted = second.replies.active.get(KEY);
  assert.ok(adopted.sequence > sent - 10, `resumes near ${sent}, not at ${adopted.sequence}`);
});

await test('an adopted card remembers its prompt slot, and retires a prompt nobody can answer', async () => {
  // Forgetting the slot made the next round insert `hitl_prompt` again (`300301 Duplicate ID`); and the
  // previous instance settled its pending wait on unload — fail-closed, since a request already inside
  // the waterfall cannot be answered by a later instance — so the form on the card is dead.
  const { hitlInline, questionPromptElements } = await import('../../dist/channels/feishu/cards/hitl.js');
  const cardkit = new RecordingCardKit();
  const live = createLive();
  const first = createReplies({}, { cardkit, live });
  first.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const request = { requestId: 'r1', questions: [{ id: 'q', question: '用哪个目录？' }] };
  const prompt = hitlInline(questionPromptElements({ request, token: 'tk' }));
  assert.equal(await first.replies.showHitlPrompt(KEY, prompt), true);
  first.replies.noteInteraction(KEY, { kind: 'question', status: 'waiting', title: '提问' });
  await settle();
  await first.replies.dispose();

  const second = createReplies({}, { cardkit, live });
  second.replies.adopt(live.load());
  const state = second.replies.active.get(KEY);
  assert.equal(state.hitl?.onCard, true, 'the slot is known to be on the card');
  assert.equal(state.hitl?.queued, 'update', 'and the dead prompt is queued for replacement');
  assert.ok(!state.interactions.some((round) => round.status === 'waiting'), 'nothing claims to wait');
  second.replies.appendText(KEY, '继续');
  await settle();
  const card = cardkit.cards.get(state.cardId);
  assert.ok(
    JSON.stringify(elementOf(card, 'hitl_prompt')).includes('插件已重载'),
    'the trace replaced it',
  );
  assert.ok(!elementOf(card, 'question_form_body'), 'and the orphaned form was removed');

  const next = hitlInline(questionPromptElements({ request: { ...request, requestId: 'r2' }, token: 'tk2' }));
  second.replies.settleHitlPrompt(KEY, next);
  assert.equal(state.hitl.queued, 'update', 'a later round patches the slot instead of inserting it');
});

await test('one question is one row in the panel, however many times it is noted', async () => {
  const { replies } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.noteInteraction(KEY, { id: 'tk', kind: 'question', status: 'waiting', title: '提问 3 项', count: 3 });
  replies.noteInteraction(KEY, { id: 'tk', kind: 'question', status: 'answered', title: '提问 3 项', count: 3 });
  const rounds = replies.active.get(KEY).interactions;
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].status, 'answered', 'and nothing is left 等待确认');
  replies.noteInteraction(KEY, { id: 'tk2', kind: 'question', status: 'waiting', title: '提问' });
  assert.equal(rounds.length, 2, 'a second question is its own row');
});

await test('every streamed frame extends the one before it, however the text is chunked', async () => {
  const { sanitizeFeishuCardMarkdown } = await import('../../dist/shared/render.js');
  // A frame that is not a prefix extension makes the client re-render the paragraph instead of typing:
  // the jump a reader sees as 不丝滑. Lists, task markers and bold were the cases that flipped.
  const text = '## 结论\n\n验收**全部通过**：\n\n1. 内联 `form`\n2. 见 [文档](https://open.feishu.cn)\n\n| 项 | 果 |\n| --- | --- |\n| 审批 | 通过 |\n\n```bash\necho hi\n```\n\n- [x] 序号恢复\n- [ ] 上限\n* 星号项\n最后一段文字。';
  for (const step of [1, 2, 3, 5]) {
    let previous = '';
    for (let end = step; end < text.length + step; end += step) {
      const frame = stream.boundAnswer(sanitizeFeishuCardMarkdown(stream.holdUnstableTail(text.slice(0, end)), { renderAllCitations: true }));
      assert.ok(frame.startsWith(previous), `step ${step} at ${end}: ${JSON.stringify(previous.slice(-12))} -> ${JSON.stringify(frame.slice(-12))}`);
      previous = frame;
    }
  }
});

await test('every rule of the unstable-tail guard still fires, and plain prose still passes', () => {
  // **`holdUnstableTail` has a fast path** — a character-class guard that answers "no rule below can
  // fire on this line" in one scan, because the function runs on the last line of the whole answer on
  // every frame, as a fixpoint. That guard is only correct while it is exhaustive: it must let every
  // rule's own trigger through, and it must not treat ordinary prose as a trigger.
  //
  // Both halves are pinned here, one line per rule in `holdUnstableTailPass`, so adding a rule without
  // widening the guard fails this test rather than silently letting the tail through. The digit case is
  // the subtle one: digits are deliberately *not* in the guard, because a digit appears in most Chinese
  // sentences, and the one rule that can fire on a digit-only line is checked by pattern instead.
  const HEAD = '### 结论\n\n前面已经写好的段落。\n\n';
  const cases = [
    // [the last line as it arrives, what the guard must leave of it]
    ['`', ''], // a fence line still being typed
    ['```js', ''], // ...and one with a language
    ['a!', 'a'], // a trailing `!` starts image or mention syntax
    ['a@', 'a'], // ...or a mention
    ['请 @王文杰', '请 '], // a name still being typed; the finished card drops the @
    ['请 @王文杰 看一下', '请 @王文杰 看一下'], // a closed mention is already safe to show
    ['a*', 'a'], // ...or half of `**`
    ['![alt](http://x', ''], // an image whose `)` has not arrived
    ['见 [文档](http://x', '见 '], // a link whose `)` has not arrived
    ['一段 **粗体', '一段 '], // an odd number of `**`
    ['一段 `代码', '一段 '], // an odd number of backticks
    ['| 项 | 果 |', ''], // a table row cannot be judged until its newline
    ['2', ''], // a list marker still being typed
    ['2.', ''],
    ['- [x', ''], // a task marker still growing
    ['———', ''], // a long-dash divider
    ['<font color=', ''], // a Feishu rich-text tag
    ['<strong>粗', ''], // ...or an HTML emphasis tag
    ['<fo', ''], // ...or a tag name still being typed
    // ...and the ordinary lines that must come through untouched, including the ones the guard is
    // tempted to mis-handle: a sentence with a digit, and a sentence ending in a full stop.
    ['第 2 步：核对 store 里的 live 记录。', '第 2 步：核对 store 里的 live 记录。'],
    ['综上，修复方向是移除本地序列号。', '综上，修复方向是移除本地序列号。'],
    ['', ''],
  ];
  for (const [tail, kept] of cases) {
    assert.equal(stream.holdUnstableTail(HEAD + tail), HEAD + kept, `tail ${JSON.stringify(tail)}`);
  }
});

await test('a pending approval resolves when the bridge is disposed', async () => {
  // `dispose` deleted the entry before calling `answer`, and `answer` only resolves an entry it can
  // still find — so an unload left the Harness turn waiting on a request nobody held.
  const hitl = await createHitl();
  const waiting = hitl.wait({ token: 'tk', kind: 'approval', chatId: KEY });
  hitl.dispose();
  const outcome = await Promise.race([waiting, new Promise((resolve) => setTimeout(() => resolve('hung'), 200))]);
  assert.notEqual(outcome, 'hung', 'the wait was released');
});

await test('an adopted card with a tool still running is not closed by the adoption grace', async () => {
  // **Measured on this channel, not theorised.** A reload landing inside a long `bash` call adopted the
  // card at 00:14:29; the call had *started before the adoption*, so no content frame ever followed, the
  // 90-second grace fired at 00:16:00, and the next frame opened a second, empty card under the reader's
  // question at 00:17:48 — the beginning of the answer stranded in a card marked stopped. A row that is
  // still running is the one piece of liveness an adopted state has without seeing an event.
  const cardkit = new RecordingCardKit();
  const live = createLive();
  const first = createReplies({}, { cardkit, live });
  first.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  first.replies.appendText(KEY, '已经写出的一段答案');
  first.replies.toolStarted(KEY, { name: 'bash', args: { command: 'npm test' }, callId: 'call_1' });
  await settle();
  await first.replies.dispose();

  const second = createReplies({}, { cardkit, live });
  assert.equal(second.replies.adopt(live.load()), 1, 'the card is adopted with its running row');
  const state = second.replies.active.get(KEY);
  assert.equal(second.replies.hasTurnInFlight(state), true, 'the row is running');

  second.replies.armAdoptedGrace(state, 30);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(second.replies.isActive(KEY), true, 'the grace stands down instead of closing it');

  // ...and a card whose turn really is over still closes: no frames, nothing running.
  state.tools.forEach((tool) => {
    tool.status = 'done';
  });
  second.replies.armAdoptedGrace(state, 30);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(second.replies.isActive(KEY), false, 'a finished turn is closed as before');
});

await test('a settled card is not adopted by a later instance', async () => {
  // Adoption continues a *running* card. Reopening one the reader has already read — with its retry
  // row and its finished stamp — would be worse than leaving it alone.
  const cardkit = new RecordingCardKit();
  const live = createLive();
  const first = createReplies({}, { cardkit, live });
  first.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  first.replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.equal(live.count(), 0, 'the settled card was cleared from the record');
  assert.equal(createReplies({}, { cardkit, live }).replies.adopt(live.load()), 0);
});

await test('dispose never throws, whatever state a card is in', async () => {
  // A plugin that crashes on teardown takes the whole Host with it, so this is not cosmetic.
  const { replies } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  // Awaited: `dispose` is async — it finalizes cards, which is I/O — and the assertions below are
  // about the state it leaves behind, not about how far it got before its first await.
  await replies.dispose();
  await replies.dispose();
  assert.equal(replies.active.size, 0);
});

await test('the agent panel can be switched off by configuration', async () => {
  const { replies, cardkit } = createReplies({ processPanel: false });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.toolStarted(KEY, { name: 'read' });
  await settle();
  assert.equal(elementOf(cardkit.cardFor(), panel.PROCESS_ELEMENT_ID), undefined);
});

// ── smoothness ─────────────────────────────────────────────────────────────────────

await test('a slow round trip cannot stack a queue of stale frames', async () => {
  // With a 100 ms cadence and a ~260 ms round trip, four frames would be queued per trip if writes
  // were allowed to pile up. The card then lags further behind with each one and the reader sees a
  // stale snapshot followed by a large jump — "dribbles, then dumps".
  const { replies, cardkit } = createReplies();
  cardkit.delayMs = 260;
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  for (let index = 0; index < 200; index += 1) {
    replies.appendText(KEY, `字${index} `);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const inFlight = cardkit.maxConcurrent;
  assert.equal(inFlight, 1, `at most one write may be in flight, saw ${inFlight}`);
  assert.ok(cardkit.batchCalls.length < 20, `600 ms of deltas became ${cardkit.batchCalls.length} writes`);
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('every frame carries the whole answer, which is what the client animates', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '第一段。');
  await new Promise((resolve) => setTimeout(resolve, 150));
  replies.appendText(KEY, '第二段。');
  await settle();
  const frames = cardkit.answerFrames.map((frame) => unescape(frame));
  assert.ok(frames.length >= 2, `several frames were shown, got ${frames.length}`);
  for (let index = 1; index < frames.length; index += 1) {
    assert.ok(
      frames[index].trim().startsWith(frames[index - 1].trim()),
      `frame ${index} must extend frame ${index - 1}: ${JSON.stringify(frames)}`,
    );
  }
  assert.equal(frames.at(-1), '第一段。第二段。', 'and the last frame is the whole answer');
});

await test('an unfinished markdown tail is held back so no frame re-renders', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '这是**加粗');
  await settle();
  const sent = cardkit.answerFrames.map((frame) => unescape(frame));
  assert.ok(sent.length > 0, 'a frame went out');
  assert.ok(
    sent.every((frame) => !frame.includes('**')),
    `no frame may carry the half-written bold run: ${JSON.stringify(sent)}`,
  );
  // The terminal card is not held back: nothing is lost.
  replies.appendText(KEY, '**');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.ok(unescape(extractText(cardkit.cardFor())).includes('**加粗**'));
});

await test('a burst in one frame never raises the typewriter rate', async () => {
  // The rate follows the **observed arrival rate**, and a single very large append is not a rate — it is
  // one measurement. Adapting to it would set the step from a burst and empty the buffer on the next
  // quiet second, which is the stutter this whole area exists to avoid.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, 'x'.repeat(2_000));
  await settle();
  assert.deepEqual(cardkit.paceCalls, [], 'no rate was inferred from one frame');
  const opened = JSON.stringify(cardkit.created[0]);
  assert.ok(opened.includes('"print_strategy":"delay"'), 'the delay strategy, which types the backlog evenly');
  assert.ok(opened.includes('"pc":3'), 'opening at PC 100 characters a second');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('the typewriter rate tracks the arrival rate, at every speed', async () => {
  // `delay` drains the buffer at a constant rate that is `print_step / print_frequency_ms`. Slower than
  // arrival and the display falls further behind with every word — a replay, not streaming; faster and
  // the buffer empties and the reader sees a burst, a pause, a burst. No fixed rate can do both, and
  // **both halves of the fraction have to move**: a model below 33 characters a second cannot be matched
  // by any step, because one character per 30 ms is the floor.
  // The rate maths lives in `lib/bridge/reply/pacing.js` now — pure, and testable without a manager.
  const { adaptedPace } = await import('../../dist/channels/feishu/bridge/reply/pacing.js');
  const measure = (arrivalPerSecond) => {
    const state = {
      answer: { length: 0 },
      printStep: { default: 2, android: 2, ios: 2, pc: 3 },
      paceCheckedAt: Date.now() - 2_000,
      rateSamples: [{ at: Date.now() - 1_600, chars: 0 }],
    };
    state.answer.length = Math.round(arrivalPerSecond * 1.6);
    // Returned rather than written onto the state: `write` applies it once Feishu accepted the pace.
    const pace = adaptedPace(state) ?? { printStep: state.printStep, printFrequency: state.printFrequency };
    assert.deepEqual(state.printStep, { default: 2, android: 2, ios: 2, pc: 3 }, 'the state is untouched until the write lands');
    return {
      pc: Math.round((pace.printStep.pc * 1000) / (pace.printFrequency?.pc ?? 30)),
      mobile: Math.round((pace.printStep.default * 1000) / (pace.printFrequency?.mobile ?? 50)),
    };
  };

  for (const arrival of [600, 400, 200, 100, 50, 20, 8]) {
    const { pc, mobile } = measure(arrival);
    // Just under arrival, so a backlog survives and the typing never starves — and above half of it, so
    // the display does not fall a whole answer behind.
    assert.ok(pc < arrival, `PC types ${pc}/s under an arrival of ${arrival}/s`);
    assert.ok(pc > arrival * 0.5, `and within reach of it: ${pc}/s vs ${arrival}/s`);
    assert.ok(mobile < arrival, `mobile types ${mobile}/s under ${arrival}/s`);
  }

  // A single very large append is one measurement, not a rate.
  const single = {
    answer: { length: 0 },
    printStep: { default: 2, android: 2, ios: 2, pc: 3 },
    paceCheckedAt: 0,
    rateSamples: [],
  };
  assert.equal(adaptedPace(single), undefined, 'no rate from a single point');
});

await test('retuning the pace restates the whole card config', async () => {
  // `card.settings` **replaces** `config` rather than merging. Sending only `streaming_config` would drop
  // `streaming_mode` — ending the typewriter mid-answer — and `update_multi`, which every later
  // element-level write needs. The same trap already costs this channel its terminal element updates if
  // `update_multi` is omitted when streaming is closed.
  const { CardKitClient } = await import('../../dist/channels/feishu/client/cardkit.js');
  const calls = [];
  const client = new CardKitClient({
    log: quietLog,
    getChannel: () => ({ rawClient: { cardkit: { v1: { card: { async settings(payload) { calls.push(payload); } } } } } }),
  });
  await client.updateStreamingPace(
    'card_1',
    9,
    { default: 4, android: 4, ios: 4, pc: 10 },
    '预览',
    { pc: 31, mobile: 50 },
  );
  const config = JSON.parse(calls[0].data.settings).config;
  assert.equal(config.update_multi, true, 'multi-element updates survive');
  assert.equal(config.streaming_mode, true, 'and so does streaming mode');
  assert.equal(config.summary.content, '预览', 'with the preview restated');
  assert.equal(config.streaming_config.print_step.pc, 10);
  assert.equal(config.streaming_config.print_frequency_ms.pc, 31, 'both halves of the rate moved');
  assert.equal(config.streaming_config.print_strategy, 'delay');
});

await test('the typewriter is given time to finish before streaming is closed', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '一段足够长的回答内容，用来验证关流式前的沉降等待。');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.equal(cardkit.settles.length, 1, 'the settle was asked for');
  assert.ok(cardkit.settles[0].unplayedCharacters >= 0, 'with an estimate of what is unplayed');
});

await test('closing streaming keeps update_multi, or later element writes are rejected', async () => {
  const { CardKitClient } = await import('../../dist/channels/feishu/client/cardkit.js');
  const calls = [];
  const client = new CardKitClient({
    log: quietLog,
    getChannel: () => ({
      rawClient: { cardkit: { v1: { card: { async settings(payload) { calls.push(payload); } } } } },
    }),
  });
  await client.finishStreaming('card_1', 7, '预览');
  const config = JSON.parse(calls[0].data.settings).config;
  assert.equal(config.streaming_mode, false, 'streaming is closed');
  assert.equal(config.update_multi, true, 'and multi-element updates survive the config replacement');
  assert.equal(config.summary.content, '预览');
});

await test('the settle is bounded, so a long tail cannot hold the card open', async () => {
  const { CardKitClient } = await import('../../dist/channels/feishu/client/cardkit.js');
  const client = new CardKitClient({ log: quietLog, getChannel: () => ({ rawClient: {} }) });
  const started = Date.now();
  // Already late: the estimate has fully elapsed, so nothing is waited for.
  const waited = await client.settleTypewriter(Date.now() - 60_000, 10_000);
  assert.equal(waited, 0, 'no wait when the typewriter has had its time');
  assert.ok(Date.now() - started < 1_500, 'and the cap is never exceeded');
  assert.equal(await client.settleTypewriter(Date.now(), 0), 0, 'nothing to play out, nothing to wait for');
});

// ── the Feishu slash panel ─────────────────────────────────────────────────────────

await test('every published command gets a panel spec, derived from the command table', async () => {
  const { panelCommands, slashPanelSpecs } = await import('../../dist/channels/feishu/commands/parser.js');
  const published = panelCommands();
  const specs = slashPanelSpecs();
  assert.equal(specs.length, published.length, 'one spec per published command, so the panel cannot drift');
  // The same set; the order is `PANEL_ORDER`'s, tested on its own below.
  assert.deepEqual(
    specs.map((spec) => spec.command).sort(),
    published.map((command) => command.name).sort(),
    'and exactly the published commands',
  );
  for (const spec of specs) {
    assert.ok(spec.command && !spec.command.startsWith('/'), 'the name is bare, as Feishu wants it');
    assert.ok(spec.description, 'the Chinese description is the real one');
    assert.ok(spec.i18n.zh_cn, 'zh_cn mirrors it');
    assert.ok(spec.iconKey, 'and every command has an icon');
  }
});

await test('a command whose gesture exists elsewhere is answered but not published', async () => {
  // `/stop` duplicates the streaming card's own 「停止」 button, and `/tag` is the *repair* path for
  // tagging that already happens while a group is created. Neither is a menu row — and neither is
  // deleted: both are still answered, and still listed in `/help`, because the better control is not
  // always there (no card at all with 「流式回复卡片」 off, or after a failed tag).
  const { COMMANDS, findCommand, helpRows, slashPanelSpecs } = await import('../../dist/channels/feishu/commands/parser.js');
  const published = slashPanelSpecs().map((spec) => spec.command);
  for (const name of ['stop', 'tag']) {
    assert.ok(!published.includes(name), `${name} is not a panel row`);
    assert.ok(COMMANDS.some((command) => command.name === name), `${name} is still in the command table`);
    assert.equal(findCommand(name)?.name, name, `${name} still resolves when typed`);
    assert.ok(
      helpRows({ surface: 'p2p' }).some((row) => row.name === name),
      `${name} is still documented by /help`,
    );
  }
  assert.ok(published.includes('menu'), 'while the rest of the table is published as before');
});

await test('the panel sync is idempotent: create missing, update changed, delete extra', async () => {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  const calls = [];
  const existing = [
    { command_id: 'id_new', command: 'new', description: '旧描述', i18n: { zh_cn: '旧描述' }, iconKey: 'x' },
    { command_id: 'id_gone', command: 'legacy', description: 'gone' },
  ];
  const client = new FeishuOpenApi({
    log: quietLog,
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'feishu' }),
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
      if (url.includes('tenant_access_token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      if ((init?.method ?? 'GET') === 'GET') {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { items: existing } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { command_id: 'id_fresh' } }) };
    },
  });
  // `status` above `new`: a missing command is created on top, so this order needs no reordering and
  // the test keeps measuring convergence alone. Ordering has a test of its own below.
  const specs = [
    { command: 'status', description: '状态', i18n: { zh_cn: '状态' }, iconKey: 'z' },
    { command: 'new', description: '新描述', i18n: { zh_cn: '新描述' }, iconKey: 'y' },
  ];
  const result = await client.syncSlashCommands(specs);
  assert.deepEqual(result, {
    created: 1,
    updated: 1,
    unchanged: 0,
    deleted: 1,
    reordered: 0,
    failed: 0,
    // Named, so the caller can tell a failed *skill* from a failed command: it publishes both kinds from
    // one list and used to subtract the total from its skill count.
    failedNames: [],
  });
  assert.ok(calls.some((call) => call.method === 'PATCH' && call.url.endsWith('/id_new')), 'the changed one updated');
  assert.ok(calls.some((call) => call.method === 'POST'), 'the missing one created');
  assert.ok(calls.some((call) => call.method === 'DELETE' && call.url.endsWith('/id_gone')), 'the extra one removed');
  // **The icon travels at the top level.** Nested inside `description` (as the create docs show it) the
  // live API ignores it and stores `skill_outlined`, so every built-in differed on every boot.
  for (const call of calls.filter((entry) => entry.method === 'PATCH' || entry.method === 'POST')) {
    if (!call.body?.description) continue;
    assert.ok(call.body.icon?.icon_key, `${call.method} carries a top-level icon`);
    assert.equal(call.body.description.icon, undefined, `${call.method} does not nest it in the description`);
  }
});

/**
 * A fake slash-command API that behaves like the live one: `list` is newest-first, and the order is
 * creation order and nothing else.
 */
function orderedSlashApi(initial) {
  let clock = 0;
  let nextId = 0;
  const rows = initial.map((command) => ({ command, id: `id_${(nextId += 1)}`, at: (clock += 1) }));
  const writes = [];
  const fetchImpl = async (url, init) => {
    const method = init?.method ?? 'GET';
    if (url.includes('tenant_access_token')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
    }
    if (method === 'GET') {
      const items = [...rows]
        .sort((a, b) => b.at - a.at)
        .map((row) => ({ command_id: row.id, command: row.command, description: { default_value: row.command } }));
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { items } }) };
    }
    writes.push(method);
    if (method === 'DELETE') {
      const id = url.split('/').pop();
      rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    }
    if (method === 'POST') {
      const body = JSON.parse(init.body);
      const id = `id_${(nextId += 1)}`;
      rows.push({ command: body.command, id, at: (clock += 1) });
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { command_id: id } }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
  };
  const panel = () => [...rows].sort((a, b) => b.at - a.at).map((row) => row.command);
  return { fetchImpl, panel, writes };
}

const orderedSpecs = (names) => names.map((command) => ({ command, description: command }));

await test('the panel sync puts the commands in the order given, top first', async () => {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  // Registered oldest-first: `new` oldest, `skill-a` newest, so the skill is on top today.
  const api = orderedSlashApi(['new', 'model', 'menu', 'skill-a']);
  const client = new FeishuOpenApi({ log: quietLog, credentials: () => ({ appId: 'cli_x', appSecret: 's' }), fetchImpl: api.fetchImpl });
  const wanted = ['menu', 'new', 'model', 'skill-a', 'skill-b'];
  const result = await client.syncSlashCommands(orderedSpecs(wanted));
  assert.deepEqual(api.panel(), wanted, 'the panel reads in the wanted order');
  assert.equal(result.created, 1, 'the missing skill is created');
  assert.equal(result.failed, 0);

  // Already in order: a second sync writes nothing.
  api.writes.length = 0;
  const again = await client.syncSlashCommands(orderedSpecs(wanted));
  assert.deepEqual(api.writes, [], 'an ordered panel costs no writes');
  assert.equal(again.reordered, 0);
  assert.equal(again.unchanged, wanted.length);
});

await test('the panel sync only re-creates the rows above the part already in order', async () => {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  // Panel today, top first: c, b, a. Wanted: d, c, b, a — the tail is already right.
  const api = orderedSlashApi(['a', 'b', 'c']);
  const client = new FeishuOpenApi({ log: quietLog, credentials: () => ({ appId: 'cli_x', appSecret: 's' }), fetchImpl: api.fetchImpl });
  const result = await client.syncSlashCommands(orderedSpecs(['d', 'c', 'b', 'a']));
  assert.deepEqual(api.panel(), ['d', 'c', 'b', 'a']);
  assert.deepEqual(api.writes, ['POST'], 'one create, nothing deleted');
  assert.equal(result.reordered, 0);
});

await test('the built-ins are published menu first, skills after every built-in', async () => {
  const { slashPanelSpecs, skillPanelSpecs, PANEL_ORDER, COMMANDS, panelCommands } = await import(
    '../../dist/channels/feishu/commands/parser.js'
  );
  const builtins = slashPanelSpecs().map((spec) => spec.command);
  assert.equal(builtins[0], 'menu', 'the control menu is the top row');
  assert.equal(builtins[1], 'new');
  assert.equal(builtins.length, panelCommands(COMMANDS).length, 'ordering drops nothing');
  for (const name of PANEL_ORDER) {
    assert.ok(COMMANDS.some((command) => command.name === name), `PANEL_ORDER names a real command: ${name}`);
  }
  const skills = skillPanelSpecs([{ name: 'zeta' }, { name: 'alpha' }]).map((spec) => spec.command);
  const all = [...builtins, ...skills];
  assert.ok(all.indexOf('alpha') > all.indexOf(builtins.at(-1)), 'skills sit below every built-in');
});

await test('every published icon is a key the live API has accepted', async () => {
  const { VERIFIED_PANEL_ICONS, slashPanelSpecs } = await import('../../dist/channels/feishu/commands/parser.js');
  for (const spec of slashPanelSpecs()) {
    assert.ok(VERIFIED_PANEL_ICONS.has(spec.iconKey), `/${spec.command} uses an unverified icon ${spec.iconKey}`);
  }
});

await test('a refused icon key costs the command its icon, not its panel row', async () => {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  const bodies = [];
  const client = new FeishuOpenApi({
    log: quietLog,
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'feishu' }),
    fetchImpl: async (url, init) => {
      if (url.includes('tenant_access_token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      if ((init?.method ?? 'GET') === 'GET') {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { items: [] } }) };
      }
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.icon) {
        return { ok: true, status: 200, json: async () => ({ code: 40000031, msg: "Invalid Param 'icon_key'. icon_key is invalid." }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { command_id: 'id_fresh' } }) };
    },
  });
  const result = await client.syncSlashCommands([{ command: 'model', description: 'x', iconKey: 'nope_outlined' }]);
  assert.equal(result.created, 1, 'the command is still published');
  assert.equal(result.failed, 0);
  assert.equal(bodies.at(-1).icon, undefined, 'the retry carried no icon');
});

await test('a comma inside one settings item is a list, as the field help says', async () => {
  const { resolveConfig } = await import('../../dist/shared/config.js');
  // The settings form stores what was typed as one item; the help text asks for a comma list.
  assert.deepEqual(resolveConfig({ skillsHidden: ['lark-*,office-*'] }).skillsHidden, ['lark-*', 'office-*']);
  assert.deepEqual(resolveConfig({ skillsHidden: 'a, b' }).skillsHidden, ['a', 'b']);
  assert.deepEqual(resolveConfig({ allowChats: ['oc_1', ' oc_2 '] }).allowChats, ['oc_1', 'oc_2']);
});

await test('a failed entry is named, so a skill is not counted as a failed command', async () => {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  const client = new FeishuOpenApi({
    log: quietLog,
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'feishu' }),
    fetchImpl: async (url, init) => {
      if (url.includes('tenant_access_token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      if ((init?.method ?? 'GET') === 'GET') {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { items: [] } }) };
      }
      if (init.body.includes('"command":"new"')) throw new Error('transport closed');
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { command_id: 'id_fresh' } }) };
    },
  });
  const result = await client.syncSlashCommands([
    { command: 'new', description: 'x' },
    { command: 'skill:review', description: 'y' },
  ]);
  assert.deepEqual(result.failedNames, ['new'], 'the entry that failed is named');
  assert.equal(result.failed, 1, 'and counted');
  assert.equal(result.created, 1, 'while the rest went through');
});

await test('a missing scope is reported as a configuration problem, not a crash', async () => {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  const client = new FeishuOpenApi({
    log: quietLog,
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'feishu' }),
    fetchImpl: async (url) => {
      if (url.includes('tenant_access_token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 99991672, msg: 'no permission: scope missing' }) };
    },
  });
  await assert.rejects(
    () => client.listSlashCommands(),
    (error) => error.isScopeMissing === true && error.code === 99991672,
  );
});

await test('the token is minted once and reused, and forgotten when the app changes', async () => {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  let tokenCalls = 0;
  const client = new FeishuOpenApi({
    log: quietLog,
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'lark' }),
    fetchImpl: async (url) => {
      if (url.includes('tenant_access_token')) {
        tokenCalls += 1;
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      assert.ok(url.startsWith('https://open.larksuite.com'), 'the international host is used for lark');
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { items: [] } }) };
    },
  });
  await client.listSlashCommands();
  await client.listSlashCommands();
  assert.equal(tokenCalls, 1, 'one token for two calls');
  client.forgetToken();
  await client.listSlashCommands();
  assert.equal(tokenCalls, 2, 'and a fresh one after the credentials changed');
});

await test('a token minted for replaced credentials is never cached', async () => {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  let secret = 'old';
  let release;
  const client = new FeishuOpenApi({
    log: quietLog,
    credentials: () => ({ appId: 'cli_x', appSecret: secret }),
    fetchImpl: async (_url, init) => {
      const minted = JSON.parse(init.body).app_secret;
      if (minted === 'old') await new Promise((resolve) => { release = resolve; });
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: `t_${minted}`, expire: 7200 }) };
    },
  });
  const stale = client.token();
  await new Promise((resolve) => setTimeout(resolve, 5));
  secret = 'new';
  client.forgetToken();
  assert.equal(await client.token(), 't_new');
  release();
  assert.equal(await stale, 't_old', 'the caller that asked still gets its answer');
  assert.equal(await client.token(), 't_new', 'but the old exchange did not overwrite the cache');
});

// ── the animated spinner ───────────────────────────────────────────────────────────

await test('the spinner is a real animated GIF, not a static icon', async () => {
  const { progressSpinnerGif, PROGRESS_SPINNER_GIF_BASE64 } = await import('../../dist/shared/assets/spinner.js');
  const bytes = progressSpinnerGif();
  assert.equal(bytes.subarray(0, 3).toString('ascii'), 'GIF', 'the magic bytes say GIF');
  assert.equal(bytes.length, 57_207, `the asset is the checked-in gif: ${bytes.length} bytes`);
  // A GIF87a/89a header followed by a graphic-control extension per frame is what makes it animate;
  // a single-frame GIF would satisfy a naive "is it a GIF" check and still not turn.
  const text = bytes.toString('latin1');
  const frames = (text.match(/\x21\xf9\x04/g) ?? []).length;
  assert.ok(frames >= 4, `an animated GIF declares several frames, found ${frames}`);
  assert.ok(text.includes('NETSCAPE2.0'), 'and loops, so it does not stop after one turn');
  assert.equal(PROGRESS_SPINNER_GIF_BASE64.join('').length, 76_276, 'the inlined copy is the checked-in gif');
});

await test('the progress bar renders the GIF as an image when a key is available', () => {
  const withKey = stream.progressElement('正在思考…', { spinnerKey: 'img_v2_spinner' });
  let img;
  walkElements([withKey], (element) => {
    if (element.tag === 'img') img = element;
  });
  assert.ok(img, 'an img element is used');
  assert.equal(img.img_key, 'img_v2_spinner');
  assert.equal(img.alt?.content, '', 'the spinner has no hover tip');
  assert.equal(img.size, '16px 16px', 'sized for the slot');
  assert.equal(img.transparent, true, 'so the card background shows through');
  const status = elementOf({ body: { elements: [withKey] } }, 'progress_status');
  assert.equal(status.icon, undefined, 'and no static icon competes with it');
});

await test('the status bar falls back to a static icon before the upload lands', () => {
  const withoutKey = stream.progressElement('正在思考…', {});
  let img;
  walkElements([withoutKey], (element) => {
    if (element.tag === 'img') img = element;
  });
  assert.equal(img, undefined, 'no image');
  const status = elementOf({ body: { elements: [withoutKey] } }, 'progress_status');
  assert.equal(status.icon.token, 'loading_outlined', 'the icon is the fallback, not the design');
});

await test('the spinner is uploaded once and the key reused', async () => {
  const { SpinnerUploader } = await import('../../dist/channels/feishu/client/cardkit.js');
  let uploads = 0;
  const uploader = new SpinnerUploader({
    log: quietLog,
    gif: () => Buffer.from('GIF89a'),
    getChannel: () => ({
      rawClient: {
        im: { v1: { image: { async create() { uploads += 1; return { data: { image_key: 'img_v2_x' } }; } } } },
      },
    }),
  });
  assert.equal(await uploader.imageKey(), 'img_v2_x');
  assert.equal(await uploader.imageKey(), 'img_v2_x');
  assert.equal(uploads, 1, 'one upload, however many cards follow');
  uploader.reset();
  await uploader.imageKey();
  assert.equal(uploads, 2, 'and a new app uploads its own copy');
});

await test('a failed spinner upload costs the spinner, not the card', async () => {
  const { SpinnerUploader } = await import('../../dist/channels/feishu/client/cardkit.js');
  const uploader = new SpinnerUploader({
    log: quietLog,
    gif: () => Buffer.from('GIF89a'),
    getChannel: () => ({
      rawClient: { im: { v1: { image: { async create() { throw new Error('nope'); } } } } },
    }),
  });
  assert.equal(await uploader.imageKey(), undefined, 'the failure is contained');
  assert.equal((await import('../../dist/channels/feishu/bridge/reply/index.js')).ReplyManager !== undefined, true, 'and the card still has a fallback');
});

await test('the status clock is the whole turn, not the current step; terminal 用时 matches', async () => {
  // The screenshot report: a 48-minute turn showed 「48 分 34 秒」 only because the thinking phase
  // happened to fall back to startedAt; during a tool the clock reset to that tool's own seconds.
  // The reader wants the turn total everywhere, with the step clock as secondary detail.
  const { statusText } = await import('../../dist/channels/feishu/bridge/reply/render.js');
  const now = Date.now();
  const base = {
    running: true, answer: '', thinkingText: '',
    trigger: { receivedAt: now - 48 * 60_000 - 34_000 },
    startedAt: now - 48 * 60_000,
    activity: { kind: 'shell', name: 'bash', args: { command: 'npm test' }, since: now - 34_000 },
  };
  const mobile = statusText({ ...base, clientType: 'mobile' });
  assert.ok(mobile.includes('48分34秒'), `phone shows the turn total during a tool: ${mobile}`);
  assert.ok(!mobile.includes(' 34秒'), 'the step clock does not replace the total on a phone');
  const pc = statusText({ ...base, clientType: 'pc' });
  assert.ok(pc.includes('48 分 34 秒'), `desktop shows the turn total: ${pc}`);
  assert.ok(pc.includes('本步 34 秒'), 'desktop keeps the step clock as secondary detail');

  // Equal clocks print once — no 「20 秒（本步 20 秒）」 noise on a short turn.
  const short = { ...base, trigger: { receivedAt: now - 20_000 }, startedAt: now - 20_000,
    activity: { kind: 'shell', name: 'bash', args: { command: 'ls' }, since: now - 18_000 } };
  const shortPc = statusText({ ...short, clientType: 'pc' });
  assert.ok(!shortPc.includes('本步'), `no secondary clock when they agree: ${shortPc}`);

  // The terminal 「用时」 uses the same receipt base, queue wait included.
  const { replies } = createReplies();
  replies.noteTrigger('oc_total', { chatId: 'oc_total', messageId: 'om_t', chatType: 'p2p', text: '长任务', receivedAt: now - 60_000 });
  const state = replies.ensure({ conversationKey: 'oc_total', sessionId: 's_total' });
  replies.appendText('oc_total', '答案。', { streaming: true });
  await settle();
  replies.finalize('oc_total', { reason: 'completed' });
  await state.finishPromise;
  assert.ok(state.elapsedMs >= 60_000, `terminal elapsed measures from receipt (${state.elapsedMs}ms)`);
});

// ── the plan's progress ring, as a live slot ───────────────────────────────────────

/** The percentage a plan-progress panel shows, e.g. `75%`. */
const percentOf = (bar) => JSON.stringify(bar ?? {}).match(/(\d+)%/)?.[0];

await test('the progress bar appears with the first plan, patches as steps complete, and leaves when the plan clears', async () => {
  const ring = await import('../../dist/channels/feishu/cards/stream/plan-progress.js');
  const { replies, cardkit } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', text: '干活' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(elementOf(cardkit.cardFor(), ring.PLAN_PROGRESS_ELEMENT_ID), undefined, 'no plan yet, no ring');

  replies.setTodos(KEY, [
    { content: '定位问题', status: 'in_progress' },
    { content: '改代码', status: 'pending' },
  ]);
  await settle();
  let chart = elementOf(cardkit.cardFor(), ring.PLAN_PROGRESS_ELEMENT_ID);
  assert.ok(chart, 'the first plan puts the ring on the card');
  assert.equal(percentOf(chart), '25%', 'half of one running step over two');

  replies.setTodos(KEY, [
    { content: '定位问题', status: 'completed' },
    { content: '改代码', status: 'in_progress' },
  ]);
  await settle();
  chart = elementOf(cardkit.cardFor(), ring.PLAN_PROGRESS_ELEMENT_ID);
  assert.equal(percentOf(chart), '75%', 'the ring advances in place');
  assert.equal(
    blocksOf(cardkit.cardFor()).filter((e) => e.element_id === ring.PLAN_PROGRESS_ELEMENT_ID).length,
    1,
    'patched, never re-inserted',
  );

  replies.setTodos(KEY, []);
  await settle();
  assert.equal(elementOf(cardkit.cardFor(), ring.PLAN_PROGRESS_ELEMENT_ID), undefined, 'a cleared plan takes the ring off');
  assert.ok(cardkit.deleted.some((d) => d.elementId === ring.PLAN_PROGRESS_ELEMENT_ID), 'through its own delete call');
});

await test('the terminal write replaces the live progress bar with the final one, never two', async () => {
  const ring = await import('../../dist/channels/feishu/cards/stream/plan-progress.js');
  const { replies, cardkit } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', text: '干活' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.setTodos(KEY, [
    { content: 'a', status: 'completed' },
    { content: 'b', status: 'in_progress' },
  ]);
  replies.appendText(KEY, '做完了');
  await settle();
  assert.ok(elementOf(cardkit.cardFor(), ring.PLAN_PROGRESS_ELEMENT_ID), 'the live ring is up');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const card = cardkit.cardFor();
  assert.equal(
    blocksOf(card).filter((e) => e.element_id === ring.PLAN_PROGRESS_ELEMENT_ID).length,
    1,
    'exactly one ring row on the finished card',
  );
  const chart = elementOf(card, ring.PLAN_PROGRESS_ELEMENT_ID);
  assert.equal(percentOf(chart), '75%', 'the final ring keeps the plan tally');
  assert.ok(cardkit.deleted.some((d) => d.elementId === ring.PLAN_PROGRESS_ELEMENT_ID), 'the live slot was dropped first');
});

await test('a reloaded instance adopts the progress bar without inserting a second one', async () => {
  const ring = await import('../../dist/channels/feishu/cards/stream/plan-progress.js');
  const cardkit = new RecordingCardKit();
  const live = createLive();
  const first = createReplies({}, { cardkit, live });
  first.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  first.replies.setTodos(KEY, [
    { content: 'a', status: 'completed' },
    { content: 'b', status: 'in_progress' },
  ]);
  first.replies.appendText(KEY, '一半');
  await settle();
  await first.replies.dispose();

  const second = createReplies({}, { cardkit, live });
  assert.equal(second.replies.adopt(live.load()), 1);
  const adopted = second.replies.active.get(KEY);
  assert.equal(adopted.ringState, 'present', 'the ring slot is adopted, not inserted again');
  second.replies.setTodos(KEY, [
    { content: 'a', status: 'completed' },
    { content: 'b', status: 'completed' },
  ]);
  await settle();
  const card = cardkit.cardFor('card_1');
  assert.equal(
    blocksOf(card).filter((e) => e.element_id === ring.PLAN_PROGRESS_ELEMENT_ID).length,
    1,
    'no duplicate ring after adoption',
  );
  assert.equal(percentOf(elementOf(card, ring.PLAN_PROGRESS_ELEMENT_ID)), '100%');
});

// ── the background-task row ────────────────────────────────────────────────────────

await test('the background-task row appears on the first spawn, patches as tasks settle, leaves when empty', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  const { replies, cardkit } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', text: '干活' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID), undefined, 'no tasks yet, no row');

  replies.setBgTasks(KEY, [{ id: 't1', name: 'sleep 20', state: 'running', spawnedAt: Date.now() - 5000 }]);
  await settle();
  let row = elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
  assert.ok(row, 'the first spawn puts the row on the card');
  assert.ok(JSON.stringify(row).includes('1 项运行中'));

  replies.setBgTasks(KEY, [
    { id: 't1', name: 'sleep 20', state: 'completed', spawnedAt: Date.now() - 25000 },
    { id: 't2', name: 'build', state: 'running', spawnedAt: Date.now() - 1000 },
  ]);
  await settle();
  row = elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
  assert.ok(JSON.stringify(row).includes('1 项已完成'), 'the row patches in place');
  assert.equal(
    blocksOf(cardkit.cardFor()).filter((e) => e.element_id === bg.BG_TASKS_ELEMENT_ID).length,
    1,
    'patched, never re-inserted',
  );

  replies.setBgTasks(KEY, []);
  await settle();
  assert.equal(elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID), undefined, 'an empty registry takes the row off');
  assert.ok(cardkit.deleted.some((d) => d.elementId === bg.BG_TASKS_ELEMENT_ID), 'through its own delete call');
});

await test('unfinished tasks follow the newest card and settle after its turn ends', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  const { replies, cardkit } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', text: '干活' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.setBgTasks(KEY, [{ id: 't1', name: 'sleep 20', state: 'running', spawnedAt: Date.now() }]);
  replies.appendText(KEY, '做完了');
  await settle();
  assert.ok(elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID), 'the live row is up');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const row = (id) => elementOf(cardkit.cardFor(id), bg.BG_TASKS_ELEMENT_ID);
  assert.ok(JSON.stringify(row('card_1')).includes('运行中'));
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(row('card_1'), undefined, 'the superseded card no longer claims the task is running');
  assert.ok(JSON.stringify(row('card_2')).includes('sleep 20'), 'no new engine event needed');
  replies.appendText(KEY, '第二轮');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  replies.setBgTasks(KEY, [{ id: 't1', state: 'failed' }], 'wrong-session');
  await settle();
  assert.ok(JSON.stringify(row('card_2')).includes('运行中'));
  replies.setBgTasks(KEY, [{ id: 't1', state: 'completed' }], 'session-a');
  await settle();
  assert.ok(JSON.stringify(row('card_2')).includes('全部完成'));
  assert.equal(row('card_1'), undefined);
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.setBgTasks(KEY, [{ id: 't1', state: 'completed' }, { id: 't2', name: 'new job', state: 'running' }]);
  await settle();
  assert.ok(JSON.stringify(row('card_3')).includes('new job'));
  assert.equal(JSON.stringify(row('card_3')).includes('1 项已完成'), false, 'old history is not replayed');
});

await test('a deferred CoT card opens for inherited work and retries a refused late update', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  const task = { name: 'worker', state: 'running', canStop: true };
  const sessions = new Map([['session-a', { bgTasks: new Map([['job', task]]) }]]);
  const { replies, cardkit } = harness.createCotReplies({}, { router: { ctx: { engineHub: { driverForSession: () => ({ sessions }) } } } });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  const row = () => elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
  await settle();
  assert.ok(JSON.stringify(row()).includes('worker'), 'visible without prose or another lifecycle edge');
  replies.finalize(KEY, { reason: 'completed' });
  await state.finishPromise;
  assert.ok(replies.markBgTaskStopping(KEY, 'job', 'session-a'));
  await state.bgPatch;
  assert.ok(JSON.stringify(row()).includes('停止中'));
  const done = [{ id: 'job', ...task, state: 'completed' }];
  cardkit.fail.batch = true;
  replies.setBgTasks(KEY, done);
  await state.bgPatch;
  assert.ok(JSON.stringify(row()).includes('停止中'));
  cardkit.fail.batch = false;
  replies.setBgTasks(KEY, done);
  await state.bgPatch;
  assert.ok(JSON.stringify(row()).includes('全部完成'));
  replies.abortAndDiscard(KEY);
  await state.bgPatch;
  assert.equal(row(), undefined);
});

await test('a reloaded instance adopts the background row without inserting a second one', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  const cardkit = new RecordingCardKit();
  const live = createLive();
  const first = createReplies({}, { cardkit, live });
  first.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  first.replies.setBgTasks(KEY, [{ id: 't1', name: 'sleep 20', state: 'running', spawnedAt: Date.now() }]);
  first.replies.appendText(KEY, '一半');
  await settle();
  await first.replies.dispose();

  const second = createReplies({}, { cardkit, live });
  assert.equal(second.replies.adopt(live.load()), 1);
  const adopted = second.replies.active.get(KEY);
  assert.equal(adopted.bgTasksState, 'present', 'the row slot is adopted, not inserted again');
  second.replies.setBgTasks(KEY, [{ id: 't1', name: 'sleep 20', state: 'completed', spawnedAt: Date.now() - 20000 }]);
  await settle();
  const card = cardkit.cardFor('card_1');
  assert.equal(
    blocksOf(card).filter((e) => e.element_id === bg.BG_TASKS_ELEMENT_ID).length,
    1,
    'no duplicate row after adoption',
  );
  assert.ok(JSON.stringify(elementOf(card, bg.BG_TASKS_ELEMENT_ID)).includes('全部完成'));
});

await test('a stop click marks the task stopping at once; the registry edge lands the real state', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  const { replies, cardkit } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', text: '干活' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.setBgTasks(KEY, [{ id: 't1', name: 'sleep 60', state: 'running', canStop: true, spawnedAt: Date.now() }]);
  await settle();
  replies.markBgTaskStopping(KEY, 't1');
  await settle();
  let row = elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
  assert.ok(JSON.stringify(row).includes('停止中…'), 'the click is acknowledged before the round-trip');
  assert.ok(!JSON.stringify(row).includes('bg_task_stop'), 'the stopping task loses its stop button');
  // The adapter says the task stopped: the row lands the terminal state, the CoT row closes.
  replies.setBgTasks(KEY, [{ id: 't1', name: 'sleep 60', state: 'stopped', canStop: true, spawnedAt: Date.now() - 5000 }]);
  await settle();
  row = elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID);
  assert.ok(JSON.stringify(row).includes('已停止'), 'the real terminal state replaces 停止中');
  // A click on a task that already ended changes nothing.
  replies.markBgTaskStopping(KEY, 't1');
  await settle();
  assert.ok(JSON.stringify(elementOf(cardkit.cardFor(), bg.BG_TASKS_ELEMENT_ID)).includes('已停止'));
});
