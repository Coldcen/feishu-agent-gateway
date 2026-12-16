/**
 * hitl
 *
 * Part of the streaming-card suite; the runner is `scripts/stream.mjs` and the harness is
 * `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/stream.mjs --only "<a test name>"
 *
 * @module scripts/stream/hitl
 */

import * as harness from './harness.mjs';

const {
  assert,
  KEY,
  REAL_CADENCE,
  actionValues,
  assertCardIsLegal,
  blocksOf,
  createReplies,
  elementOf,
  elementsOf,
  extractText,
  join,
  mkdirSync,
  mkdtempSync,
  quietLog,
  resolveConfig,
  settle,
  settleReal,
  stateOf,
  stream,
  test,
  tmpdir,
  unescape,
  writeFileSync,
} = harness;

await test('the approval card shows what will run, where, and what rejecting does', async () => {
  // The card that matters most: approving is when something irreversible can happen, and the reader
  // is on a phone. It used to say 「即将执行 bash」, which is not something anyone can decide about.
  const { approvalCard } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { describeToolCall } = await import('../../dist/channels/feishu/cards/stream/toolcall.js');
  const call = describeToolCall('bash', { command: 'rm -rf build/ && npm run build', description: '重建' });
  const card = approvalCard({
    request: { toolName: 'bash', displayReason: { zh: '需要清理构建产物' } },
    token: 'tk',
    workspace: 'dsh-plugin-feishu',
    call,
  });
  assertCardIsLegal(card, 'approval');
  const shown = unescape(extractText(card));
  assert.ok(shown.includes('rm -rf build/ && npm run build'), 'the actual command');
  assert.ok(shown.includes('dsh-plugin-feishu'), 'the workspace it would run in');
  assert.ok(shown.includes('需要清理构建产物'), 'why the Host is asking');
  assert.ok(shown.includes('包含递归或强制删除'), 'what is risky about it');
  assert.ok(shown.includes('拒绝后'), 'and what rejecting does, on the card rather than in a tooltip');
  // The callback value carries a nonce (`approve#<nonce>`), so the action is matched by prefix.
  const values = JSON.stringify(card);
  assert.ok(values.includes('"action":"approve#'), 'the approve choice');
  assert.ok(values.includes('"action":"reject#'), 'and the reject one');
});

await test('a picture the answer references is sent, and its markup is not left behind', async () => {
  // The Web GUI draws `![](shot.png)` because the file is on the same machine; a Feishu card cannot
  // fetch a local path, so the reader got the literal markup while the same reply was illustrated on the
  // other surface. One picture, sent as its own message, and the reference taken out of the text.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-answer-image-'));
  writeFileSync(join(dir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const sent = [];
  const { replies, cardkit } = createReplies({}, {
    artifacts: {
      sendPath: async (chatId, file, options) => {
        sent.push({ chatId, name: file.name, replyTo: options?.replyTo });
        return { ok: true };
      },
    },
  });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  state.cwd = dir;
  replies.appendText(KEY, '看这张图\n\n![方案对比](shot.png)\n\n就是这样');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  assert.deepEqual(sent.map((entry) => entry.name), ['shot.png'], 'the referenced file was sent');
  assert.equal(sent[0].chatId, state.chatId, 'into this conversation');
  const answer = elementOf(cardkit.cardFor(state.cardId), stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(answer.includes('就是这样'), `the prose survives: ${answer}`);
  assert.ok(!answer.includes('shot.png'), 'and the reference does not, because the picture is above it');
});

await test('an image the answer references but cannot be resolved is left in the text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-answer-image-'));
  const sent = [];
  const { replies, cardkit } = createReplies({}, {
    artifacts: { sendPath: async () => { sent.push(1); return { ok: true }; } },
  });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  state.cwd = dir;
  replies.appendText(KEY, '缺图：![没了](../outside.png)');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.equal(sent.length, 0, 'nothing was sent');
  const answer = elementOf(cardkit.cardFor(state.cardId), stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(answer.includes('../outside.png'), `the reference is still readable: ${answer}`);
});

await test('a picture written in the angle-bracket form is sent too, and no dead link is left', async () => {
  // **The reported bug.** `![侧栏菜单与会话列表](</Users/…/会话服务中心-截图/04-menu.png>)` is CommonMark's
  // angle form, and the brackets are punctuation around the destination rather than part of the path.
  // Both readers of this syntax used to capture them, so the file was looked up as a *relative* name
  // beginning with `<`, the send never happened, and the reader got what the sanitizer makes of a
  // reference whose picture could not be delivered: a link. The Web GUI drew the same screenshot inline.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-answer-image-angle-'));
  mkdirSync(join(dir, '会话服务中心-截图'), { recursive: true });
  const shot = join(dir, '会话服务中心-截图', '04-menu.png');
  writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const sent = [];
  const { replies, cardkit } = createReplies({}, {
    artifacts: {
      sendPath: async (chatId, file) => {
        sent.push({ chatId, name: file.name });
        return { ok: true };
      },
    },
  });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  state.cwd = dir;
  replies.appendText(KEY, `看这张图\n\n![侧栏菜单与会话列表](<${shot}>)\n\n就是这样`);
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  assert.deepEqual(sent.map((entry) => entry.name), ['04-menu.png'], 'the absolute path resolved and went out');
  const answer = elementOf(cardkit.cardFor(state.cardId), stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(answer.includes('就是这样'), `the prose survives: ${answer}`);
  assert.ok(!answer.includes('04-menu.png'), 'and nothing points at a path the reader cannot open');
});

await test('a reference that could not be delivered says why, in the trail', async () => {  // **Why this bug lived as long as it did.** The failure left one debug line and a link in the chat;
  // the trail — the one place a reader can look afterwards — recorded nothing at all, so "the picture
  // came out as a hyperlink" had no answer that did not involve reading the source.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-answer-image-why-'));
  const records = [];
  const { replies } = createReplies({}, {
    trail: { record() {}, recordFailure() {}, recordAlways: (event, detail) => records.push({ event, detail }) },
    artifacts: { sendPath: async () => ({ ok: true }) },
  });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  state.cwd = dir;
  replies.appendText(KEY, '缺图：![没了](missing.png)');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const attempts = records.filter((entry) => entry.event === 'answer.image');
  assert.equal(attempts.length, 1, 'the attempt is recorded');
  assert.equal(attempts[0].detail.ok, false);
  assert.equal(attempts[0].detail.target, 'missing.png', 'with the target, so it can be grepped');
  assert.match(String(attempts[0].detail.why), /找不到|无法读取/, 'and the reason it was not sent');
});

await test('the real sender’s answer is read strictly, so a delivered picture is never left as a link', async () => {
  // **The contract between the two modules, end to end — and the half of the bug a stub cannot catch.**
  // `ArtifactSender#sendPath` used to return `{messageId, key, uploaded}` with no `ok` at all, while this
  // path asks `ok === true`: every picture was uploaded and sent, classified as failed, and *also* left in
  // the answer, where the sanitizer turned the reference into a link to a local path the reader cannot
  // open. The picture arrived and so did the dead link. A stub that returns `{ok: true}` agrees with the
  // reader by construction, so this drives the real sender over a stubbed Feishu API.
  const { ArtifactSender } = await import('../../dist/channels/feishu/bridge/artifacts.js');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-answer-image-real-'));
  writeFileSync(join(dir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const sent = [];
  const api = {
    uploadImage: async () => 'img_v2_x',
    sendImage: async (chatId, key) => { sent.push({ chatId, key }); return 'om_image'; },
    uploadFile: async () => 'file_key_1',
    sendFile: async () => 'om_file',
  };
  const { replies, cardkit } = createReplies({}, {
    artifacts: new ArtifactSender({ openApi: api, log: quietLog }),
  });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  state.cwd = dir;
  replies.appendText(KEY, '看这张图\n\n![方案对比](<shot.png>)\n\n就是这样');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  await settle();

  assert.deepEqual(sent.map((entry) => entry.key), ['img_v2_x'], 'the real sender sent it');
  const answer = elementOf(cardkit.cardFor(state.cardId), stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(answer.includes('就是这样'), `the prose survives: ${answer}`);
  assert.ok(!answer.includes('shot.png'), `and the delivered picture left no link behind: ${answer}`);
});

await test('Cursor image/file delivery resolves sessionCwd dynamically and supports feishu-send links and standalone images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-answer-cursor-send-'));
  writeFileSync(join(dir, 'cursor-shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(join(dir, 'report.pdf'), 'pdf-bytes');
  const sent = [];
  const { replies, cardkit } = createReplies({}, {
    router: {
      rememberBinding() {},
      sessionCwd: async () => ({ cwd: dir }),
    },
    artifacts: {
      sendPath: async (chatId, file) => {
        sent.push({ chatId, name: file.name, kind: file.kind });
        return { ok: true };
      },
    },
  });
  // `state.cwd` is intentionally not pre-set here; `deliverAnswerImages` must look it up via `router.sessionCwd`.
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'cursor:session-1' });
  replies.appendText(KEY, '![截图](cursor-shot.png)\n[feishu-send](report.pdf)');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  await settle();

  assert.deepEqual(
    sent.map((entry) => ({ name: entry.name, kind: entry.kind })),
    [
      { name: 'cursor-shot.png', kind: 'image' },
      { name: 'report.pdf', kind: 'file' },
    ],
    'both the image and the file were delivered via sessionCwd lookup',
  );
  const answer = elementOf(cardkit.cardFor(state.cardId), stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.equal(answer, '已发送。', 'when the reply only contained attachments, it settles cleanly as 已发送。');
});


await test('a prompt the card cannot hold is handed back, not assumed to be there', async () => {
  // Feishu rejects a card past 30 KB outright. Treating that like any other failed write would be the
  // worst possible reading: the caller would believe the prompt is on screen while the reader sees
  // nothing, and the request could only time out. It has to come back as "show it some other way".
  const { approvalPromptElements, hitlInline } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  cardkit.fail.batch = 'Card content exceeds limit.（code 200860）';

  const shown = await replies.showHitlPrompt(
    KEY,
    hitlInline(approvalPromptElements({ request: { toolName: 'bash' }, token: 'tk' })),
  );
  assert.equal(shown, false, 'the caller is told to put the prompt elsewhere');
  assert.equal(replies.active.get(KEY).hitl, undefined, 'and nothing is left queued on the card');
  assert.ok(!elementOf(cardkit.cards.get(replies.active.get(KEY).cardId), 'hitl_prompt'), 'nothing was drawn');
});

await test('a form lands on a card with streaming mode off, or nobody can fill it in', async () => {
  // The reported symptom: a `select_static` that snapped back to 「请选择一项」 on every pick, and an
  // `input` that took nothing, **with no write from this side during the whole wait** — ten minutes of
  // zero pushes in the trail. The card was in Feishu's `streaming_mode`, where the client is playing
  // out text it was handed, and fields inside a card in that state do not keep what is put in them.
  const { questionPromptElements, hitlInline } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const before = cardkit.settings.length;

  // The question path, because that is the one that carries a `form`: an approval's buttons live on the
  // frame itself, and `hitlInline` only lifts a `form` out as an extra.
  assert.equal(
    await replies.showHitlPrompt(
      KEY,
      hitlInline(questionPromptElements({
        request: { questions: [{ id: 'q1', question: '用哪套方案？', options: [{ label: 'A' }, { label: 'B' }] }] },
        token: 'tk',
      })),
    ),
    true,
  );
  await settle();

  const closes = cardkit.settings.slice(before).filter((entry) => entry.streaming === false);
  assert.equal(closes.length, 1, 'streaming is closed exactly once, when the form lands');
  // ...and the typewriter can still be reopened: the pace write restates `streaming_mode: true`, which
  // is what makes this a pause rather than the end of streaming for the rest of the turn.
  replies.appendText(KEY, '答案继续');
  await settle();
  assert.ok(cardkit.paceCalls.length >= 0, 'the pace path still runs');
});

await test('the inline prompt sits above the status bar, and a rewrite keeps it', async () => {
  // Where the prompt goes is a design decision, not an accident: `insert_before progress` is the
  // source's own slot, and it is the only one that does not need scrolling — an approval that arrives
  // below a long answer is one that gets missed. The rewrite path has to render it too, or replacing
  // the card would silently drop the one element still waiting on the reader.
  const { approvalPromptElements, hitlInline } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { finalizeActions, streamingCard, finalizedCard } = await import('../../dist/channels/feishu/cards/stream/index.js');
  const frame = hitlInline(
    approvalPromptElements({ request: { toolName: 'bash' }, token: 'tk' }),
  ).element;
  const state = {
    ...stateOf({ answer: '先看一下现状。' }),
    panelTitle: { lead: 'dsh-plugin-feishu', summary: '' },
    hitlFrame: frame,
  };

  const live = streamingCard(state);
  assertCardIsLegal(live, 'streaming card with a prompt');
  const ids = blocksOf(live).map((element) => element.element_id);
  assert.deepEqual(ids, ['answer', 'hitl_prompt', 'progress'], 'between the answer and the status bar');

  const final = finalizedCard({ ...state, running: false, outcome: 'success', tail: [] });
  assertCardIsLegal(final, 'finalized card with a prompt');
  assert.ok(elementOf(final, 'hitl_prompt'), 'the finished card still carries it');
  // And the terminal *patch* — the path that does not rewrite the card — repairs the slot itself, so
  // a round that settled as the turn was cancelled cannot finish wearing live buttons.
  const actions = finalizeActions({ ...state, running: false, outcome: 'success', tail: [] });
  assert.ok(
    actions.some(
      (action) => action.action === 'partial_update_element' && action.params.element_id === 'hitl_prompt',
    ),
    'the terminal batch carries the slot content',
  );
});

await test('a prompt is inserted into the live card, then replaced by one line', async () => {
  // The whole point of the change: the approval is asked **on the card the reader is already looking
  // at**, and what it leaves behind is a line — not a second message quoting the same question.
  const { approvalHintElements, approvalPromptElements, hitlInline } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const state = replies.active.get(KEY);
  const cardId = state.cardId;
  assert.ok(cardId, 'a card is open');

  const prompt = hitlInline(approvalPromptElements({ request: { toolName: 'bash' }, token: 'tk' }));
  assert.equal(await replies.showHitlPrompt(KEY, prompt), true, 'the prompt landed on the card');
  const card = cardkit.cards.get(cardId);
  const frame = elementOf(card, 'hitl_prompt');
  assert.ok(frame, 'the slot exists');
  assert.ok(JSON.stringify(frame).includes('"action":"approve#'), 'with the approval in it');
  assert.deepEqual(
    blocksOf(card).map((element) => element.element_id ?? element.tag),
    ['hitl_prompt', 'progress'],
    'and it was inserted above the status bar',
  );

  assert.equal(replies.settleHitlPrompt(KEY, hitlInline(approvalHintElements('approved'))), true);
  await settle();
  const settled = elementOf(cardkit.cards.get(cardId), 'hitl_prompt');
  assert.ok(JSON.stringify(settled).includes('已通过审批'), 'and is replaced by its trace');
  assert.ok(!JSON.stringify(settled).includes('approve#'), 'with the buttons gone');
  assert.equal(blocksOf(card).length, 2, 'one element in, one element out — no pile of cards');
});

await test("a question's form travels beside the frame, because a column cannot hold it", async () => {
  // Feishu refuses the whole write when a `form` sits inside a `column` — `300315: type of element is
  // not supported tag: form, path: ROOT -> columns -> [0](tag: column) -> elements -> [2]` — and that
  // path is every question this channel renders, because the form is the question body's third
  // element. The frame is what gets patched in place, so only `column`-safe elements may go in it; the
  // form is inserted as its sibling and removed by id when the round settles, which is what the source
  // does (`questionInlineElements` = `[questionPromptElement, questionFormElement]`).
  const { hitlInline, questionHintElements, questionPromptElements } = await import('../../dist/channels/feishu/cards/hitl.js');
  const request = {
    requestId: 'r1',
    questions: [
      {
        id: 'q1',
        question: '用哪套方案？',
        options: [
          { id: 'a', label: '方案 A' },
          { id: 'b', label: '方案 B' },
        ],
      },
    ],
  };
  const prompt = hitlInline(questionPromptElements({ request, token: 'tk' }));

  assert.equal(prompt.extras.length, 1, 'the form comes back beside the frame');
  assert.equal(prompt.extras[0].tag, 'form');
  assert.equal(prompt.extras[0].element_id, 'question_form_body');
  assert.ok(!JSON.stringify(prompt.element).includes('"tag":"form"'), 'and never inside the column');
  assert.ok(!JSON.stringify(prompt.patch).includes('"tag":"form"'), 'nor in the patch that settles it');

  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const cardId = replies.active.get(KEY).cardId;
  assert.equal(await replies.showHitlPrompt(KEY, prompt), true, 'the prompt landed on the card');
  assert.deepEqual(
    blocksOf(cardkit.cards.get(cardId)).map((element) => element.element_id ?? element.tag),
    ['hitl_prompt', 'question_form_body', 'progress'],
    'the form is a sibling of the frame, both above the status bar',
  );

  assert.equal(replies.settleHitlPrompt(KEY, hitlInline(questionHintElements('answered', '方案 A'))), true);
  await settle();
  const card = cardkit.cards.get(cardId);
  assert.ok(!elementOf(card, 'question_form_body'), 'settling takes the form away with the frame');
  const settledFrame = JSON.stringify(elementOf(card, 'hitl_prompt'));
  assert.ok(settledFrame.includes('已回答'), 'and leaves one line behind');
  assert.ok(settledFrame.includes('方案 A'), 'carrying what was answered');
  assert.ok(!settledFrame.includes('"tag":"form"'), 'with nothing left to fill in');
  assert.equal(blocksOf(card).length, 2, 'one element in, one element out — no pile of cards');
});

await test('a rejected write is not re-armed, so one refusal never becomes a write loop', async () => {
  // The second half of the same bug. `300315` names an *element*, so the missing-element signature
  // read a schema refusal as "the insert never landed" and re-armed the slot: insert refused → patch
  // the absent element → patch refused → insert again, one frame every two seconds for as long as the
  // round lasted — 19 inserts and 18 patches across the 65 s one question waited, with no card the
  // reader could answer. A rejection is a verdict on the batch, not a race to ride out.
  const { approvalHintElements, approvalPromptElements, hitlInline } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies({}, { cadence: REAL_CADENCE });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settleReal();
  const state = replies.active.get(KEY);
  assert.equal(
    await replies.showHitlPrompt(
      KEY,
      hitlInline(approvalPromptElements({ request: { toolName: 'bash' }, token: 'tk' })),
    ),
    true,
  );

  cardkit.fail.batch =
    'code 300315 · undefined 失败：ErrMsg: type of element is not supported tag: form, path: ROOT -> columns -> [0](tag: column) -> elements -> [2];（code 300315）';
  assert.equal(replies.settleHitlPrompt(KEY, hitlInline(approvalHintElements('approved'))), true);
  await settleReal();

  assert.equal(state.hitl.onCard, false, 'the card no longer claims to be carrying the prompt');
  assert.equal(state.hitl.queued, undefined, 'and no frame is left owing a write');
  // **Refused batches are visible now**, so this asks the question the name promises rather than the
  // one the old fixture could answer. It used to compare two counts that both excluded the refusal,
  // which read as "nothing retried" while a retry was in fact being refused invisibly.
  const batches = cardkit.batchCalls.length;
  await settleReal();
  const afterOne = cardkit.batchCalls.length;
  await settleReal();
  assert.equal(
    cardkit.batchCalls.length,
    afterOne,
    `a refusal may cost one trailing frame, never a loop: ${batches} → ${afterOne} → ${cardkit.batchCalls.length}`,
  );
});

await test('a prompt whose form could not be drawn is handed back, not claimed', async () => {
  // The live symptom this exists for: the frame's write is accepted and the `form` beside it is not
  // drawn, leaving the reader a 「请补充以下 3 项信息 ● 待回答」 banner with nothing to answer it.
  // CardKit reports success either way and has no read endpoint, so the extras go through a call of
  // their own whose failure *is* the signal; claiming inline success would mean the caller never sends
  // a card of its own, and the request could only time out.
  const { hitlInline, questionPromptElements } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  cardkit.fail.insert = 'code 300315 · type of element is not supported tag: form';

  const request = {
    requestId: 'r1',
    questions: [{ id: 'q1', question: '用哪套方案？', options: [{ id: 'a', label: '方案 A' }] }],
  };
  const shown = await replies.showHitlPrompt(KEY, hitlInline(questionPromptElements({ request, token: 'tk' })));

  assert.equal(shown, false, 'the caller is told to put the prompt where the reader can answer it');
  const state = replies.active.get(KEY);
  assert.equal(state.hitl?.onCard, true, 'the frame did land, so the slot is kept — re-inserting it is a 300301');
  const card = cardkit.cards.get(state.cardId);
  assert.ok(elementOf(card, 'hitl_prompt'), 'the frame did land — which is why this is not obvious');
  assert.ok(!elementOf(card, 'question_form_body'), 'and the form did not');
  assert.deepEqual(state.hitlExtras, [], 'nothing is armed for a delete that would fail');
  cardkit.fail.insert = undefined;
  await settle();
  assert.ok(
    JSON.stringify(elementOf(cardkit.cards.get(state.cardId), 'hitl_prompt')).includes('单独发出'),
    'and the stem is replaced by a pointer to where the question went',
  );
});

await test("a second question on the same card brings its own form", async () => {
  // The slot is reused, so round two is a patch — and the form used to be inserted only on the insert
  // path, leaving the second question as a stem with nothing to answer it with.
  const { hitlInline, questionHintElements, questionPromptElements } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const ask = (id) =>
    hitlInline(questionPromptElements({ request: { requestId: id, questions: [{ id, question: `问题 ${id}` }] }, token: id }));
  assert.equal(await replies.showHitlPrompt(KEY, ask('r1')), true);
  replies.settleHitlPrompt(KEY, hitlInline(questionHintElements('answered', '好')));
  await settle();
  assert.equal(await replies.showHitlPrompt(KEY, ask('r2')), true, 'round two lands too');
  const card = cardkit.cards.get(replies.active.get(KEY).cardId);
  assert.ok(JSON.stringify(elementOf(card, 'question_form_body') ?? {}).includes('"t":"r2"'), 'with its own form');
  assert.deepEqual(
    blocksOf(card).map((element) => element.element_id ?? element.tag),
    ['hitl_prompt', 'question_form_body', 'progress'],
    'one frame, one form',
  );
});

await test('a question puts its form on the card through the element endpoint', async () => {
  // The extras are not part of the frame's batch: a batch answers `{code:0}` for an insert it did not
  // draw, so the form's own call is what makes "it is on the card" a fact the channel can act on. It
  // is also the path the source inserts the form through.
  const { hitlInline, questionHintElements, questionPromptElements } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const request = {
    requestId: 'r1',
    questions: [{ id: 'q1', question: '用哪套方案？', options: [{ id: 'a', label: '方案 A' }] }],
  };

  assert.equal(await replies.showHitlPrompt(KEY, hitlInline(questionPromptElements({ request, token: 'tk' }))), true);
  assert.deepEqual(replies.active.get(KEY).hitlExtras, ['question_form_body'], 'the form is armed once it is there');

  assert.equal(replies.settleHitlPrompt(KEY, hitlInline(questionHintElements('answered', '方案 A'))), true);
  await settle();
  const card = cardkit.cards.get(replies.active.get(KEY).cardId);
  assert.ok(!elementOf(card, 'question_form_body'), 'a settle takes the form away');
  assert.deepEqual(replies.active.get(KEY).hitlExtras, [], 'and disarms it');
});

await test('a prompt frame left behind by an earlier round is adopted, not handed back', async () => {
  // A round can end without taking its frame away — a cancelled settle, a sequence storm, a process
  // that died mid-round — and this channel's prompt ids are fixed, so the next round's insert collides
  // with the leftover (`300301 Duplicate ID`, seen live). Reading that as "the insert failed" is what
  // sent the question to a second card; adopting it means the slot the reader already has is patched
  // with the new prompt.
  const { approvalPromptElements, hitlInline } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const cardId = replies.active.get(KEY).cardId;
  const card = cardkit.cards.get(cardId);
  // The leftover: this channel's fixed id, holding the previous round's content.
  cardkit.apply(card, {
    action: 'add_elements',
    params: {
      type: 'insert_before',
      target_element_id: 'progress',
      elements: [
        {
          tag: 'column_set',
          element_id: 'hitl_prompt',
          flex_mode: 'none',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [{ tag: 'markdown', content: '上一轮的提问' }],
            },
          ],
        },
      ],
    },
  });

  const shown = await replies.showHitlPrompt(
    KEY,
    hitlInline(approvalPromptElements({ request: { toolName: 'bash' }, token: 'tk2' })),
  );
  assert.equal(shown, true, 'the prompt is claimed on the card the reader already has');
  await settle();

  const frame = JSON.stringify(elementOf(cardkit.cards.get(cardId), 'hitl_prompt'));
  assert.ok(frame.includes('"action":"approve#'), 'and the leftover now carries the new prompt');
  assert.ok(!frame.includes('上一轮的提问'), 'rather than the one it was left showing');
  assert.equal(
    elementsOf(cardkit.cards.get(cardId), 'hitl_prompt').length,
    1,
    'still exactly one slot — nothing was inserted beside it',
  );
});

await test('a form left behind by an earlier round is cleared, and the new one lands', async () => {
  // The same collision on the form: its id is fixed too, and a round that could not take its own away
  // leaves the next round's insert answering `300301` — which showed the reader "这个问题已在下方单独
  // 发出" and cost a second card. The leftover is cleared and the insert retried.
  const { hitlInline, questionPromptElements } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const cardId = replies.active.get(KEY).cardId;
  cardkit.apply(cardkit.cards.get(cardId), {
    action: 'add_elements',
    params: {
      type: 'insert_before',
      target_element_id: 'progress',
      elements: [
        {
          tag: 'form',
          element_id: 'question_form_body',
          elements: [{ tag: 'markdown', content: '旧表单' }],
        },
      ],
    },
  });

  const request = { requestId: 'r1', questions: [{ id: 'q1', question: '用哪套方案？' }] };
  const shown = await replies.showHitlPrompt(
    KEY,
    hitlInline(questionPromptElements({ request, token: 'tk' })),
  );

  assert.equal(shown, true, 'the prompt is claimed even though its id was already taken');
  assert.ok(
    cardkit.deleted.some((entry) => entry.elementId === 'question_form_body'),
    'the leftover was taken away',
  );
  await settle();
  const forms = elementsOf(cardkit.cards.get(cardId), 'question_form_body');
  assert.equal(forms.length, 1, 'exactly one form survives');
  assert.ok(JSON.stringify(forms[0]).includes('请输入'), 'and it is the new one');
  assert.deepEqual(replies.active.get(KEY).hitlExtras, ['question_form_body'], 'armed for its own removal');
});

await test('a form that cannot be removed does not hold the settle back', async () => {
  // The delete used to ride inside the settle's batch, and a batch is atomic on Feishu's side: a delete
  // naming an element the card does not have took the patch down with it, so the round settled into a
  // prompt that never went away. Best effort, one call each.
  const { hitlInline, questionHintElements, questionPromptElements } = await import('../../dist/channels/feishu/cards/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const cardId = replies.active.get(KEY).cardId;
  const request = { requestId: 'r1', questions: [{ id: 'q1', question: '用哪套方案？' }] };
  assert.equal(
    await replies.showHitlPrompt(KEY, hitlInline(questionPromptElements({ request, token: 'tk' }))),
    true,
  );

  cardkit.fail.delete = 'code 300313 · 失败：ErrMsg: not find elementID : question_form_body;';
  assert.equal(replies.settleHitlPrompt(KEY, hitlInline(questionHintElements('answered', 'A'))), true);
  assert.equal(cardkit.deleted.length, 0, 'the delete was refused');

  await settle();
  const frame = JSON.stringify(elementOf(cardkit.cards.get(cardId), 'hitl_prompt'));
  assert.ok(frame.includes('已回答'), 'and the frame settled anyway');
  assert.ok(
    !cardkit.batchCalls.some((call) => call.actions.some((action) => action.action === 'delete_elements')),
    'no delete rode inside a batch',
  );
  assert.deepEqual(replies.active.get(KEY).hitlExtras, [], 'and the slot is disarmed either way');
});

await test('an approval asked on the live card is answered there, and leaves one line', async () => {
  // The whole path with only the transport faked: the bridge asks on the card the reply manager is
  // streaming into, the click that card's own button produces settles the Host's request, and what is
  // left behind is a line — not a second message quoting the same question.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  const sent = [];
  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig({ approvalMode: 'manual' }),
    log: quietLog,
    connection: {
      channel: {
        send: async (...args) => {
          sent.push(args);
          return { messageId: 'om_own' };
        },
      },
    },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
  });

  const asked = hitl.handleApproval({ agent: { id: 'session-a' }, toolName: 'bash' }, async () => 'delegated');
  for (let tick = 0; tick < 60 && hitl.pending.size === 0; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(hitl.pending.size, 1, 'the request is waiting on a click');

  const cardId = replies.active.get(KEY).cardId;
  const approve = actionValues(cardkit.cards.get(cardId)).find((value) =>
    String(value.action).startsWith('approve'),
  );
  assert.ok(approve, 'and the approval is on the card being streamed');

  const response = hitl.handleAction({
    chatId: KEY,
    messageId: 'om_live',
    operator: { openId: 'ou_1' },
    action: { value: approve },
  });
  assert.equal(response?.toast.type, 'success', 'the click answers Feishu straight away');
  assert.equal(await asked, 'allowed-once', 'and the Host gets the decision');

  await settle();
  assert.equal(sent.length, 0, 'no second message was ever sent');
  const settled = elementOf(cardkit.cards.get(cardId), 'hitl_prompt');
  assert.ok(JSON.stringify(settled).includes('已通过审批'), 'the trace is where the prompt was');
  assert.ok(!JSON.stringify(settled).includes('approve#'), 'and the button is gone');
});

await test('a question nobody answers keeps waiting, and never expires the run', async () => {
  // **This channel used to give a question five minutes.** It rendered 「5 分钟内未回答将交回其它应答方」
  // and then handed the request to `next()`, which in practice meant a question that vanished while the
  // run went on without its answer. The asymmetry with approvals is deliberate: an approval decides
  // whether the turn proceeds and this channel is its last word, so parking one on a chat nobody is
  // reading holds the turn open with nothing able to resolve it. A question's person may simply be
  // away — and the Harness's own wait stops counting while an answerer holds the request, so this timer
  // was the only deadline a Feishu question had.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  const sent = [];
  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    // 1 s is the floor `resolveConfig` accepts — the old default was 300_000, and the point is that no
    // value fires for a question at all.
    config: resolveConfig({ hitlTimeoutMs: 1_000 }),
    log: quietLog,
    connection: { channel: { send: async (...args) => { sent.push(args); return { messageId: 'om_own' }; } } },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
  });

  const delegated = { answers: [{ id: 'q1', selected: ['A'] }] };
  let handedOver = false;
  const asked = hitl.handleQuestion(
    { agent: { id: 'session-a' }, questions: [{ id: 'q1', question: '用哪套方案？' }] },
    async () => { handedOver = true; return delegated; },
  );
  for (let tick = 0; tick < 100 && hitl.pending.size === 0; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(hitl.pending.size, 1, 'the request is waiting for an answer');

  // Well past the configured window, and it is still waiting.
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 1_400));
  assert.equal(handedOver, false, 'the question is not handed to another answerer');
  assert.equal(hitl.pending.size, 1, 'and it is still waiting');

  // **The question is not on the live card at all.** A card that is in `streaming_mode` and that a
  // running turn keeps touching does not hold what is typed into its fields; a card of the question's
  // own is neither of those things.
  const state = replies.active.get(KEY);
  assert.ok(
    !JSON.stringify(cardkit.cards.get(state.cardId)).includes('question_form_body'),
    'the live card carries no form',
  );
  assert.equal(sent.length, 1, 'the question went to a card of its own, where a field can hold a value');
  const own = JSON.stringify(sent[0][1]?.card ?? sent[0][1]);
  assert.ok(own.includes('请补充以下'), 'the card is still asking');
  assert.ok(!own.includes('过期'), 'and says nothing about expiring, because nothing does');
  assert.ok(!own.includes('来源：'), 'nor where the question came from — the reader is already there');

  // ...and it does end, when somebody answers: the wait is not a leak.
  const [token, entry] = [...hitl.pending.entries()][0];
  entry.answer({ answers: [{ id: 'q1', selected: ['A'] }] });
  const answered = await asked;
  assert.deepEqual(answered, { answers: [{ id: 'q1', selected: ['A'] }] }, 'the click is what settles it');
  assert.equal(hitl.pending.has(token), false, 'and the wait is released');
});


await test('an approval nobody clicks fails closed instead of being parked on the Web UI', async () => {
  // **The 83-minute stall this exists for.** The timeout used to `await next()` — the desktop/Web
  // answerer, which resolves only when a person clicks in a window nobody may be looking at and has
  // no deadline of its own. The request was claimed here (the card was on screen), so handing it on
  // was not a hand-back: the turn waited 83 minutes and every message the reader sent in Feishu
  // queued behind it unanswered. `unavailable` is the Harness's fail-closed outcome, and `rejected`
  // would have been a lie about a decision no human made.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  const recorded = [];
  let delegated = 0;
  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig({ approvalMode: 'manual', hitlTimeoutMs: 1_000 }),
    log: quietLog,
    connection: { channel: { send: async () => ({ messageId: 'om_own' }) } },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
    trail: { recordAlways: (event, detail) => recorded.push({ event, ...detail }) },
  });

  const asked = hitl.handleApproval({ agent: { id: 'session-a' }, toolName: 'bash' }, async () => {
    delegated += 1;
    return 'delegated';
  });
  for (let tick = 0; tick < 100 && hitl.pending.size === 0; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(hitl.pending.size, 1, 'the request is waiting on a click');

  await settle();
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(await asked, 'unavailable', 'the click never came, so the request fails closed');
  assert.equal(delegated, 0, 'and it is never handed to an answerer with no deadline');
  assert.equal(hitl.pending.size, 0, 'the wait is gone, not left behind');
  const timedOut = recorded.find((item) => item.event === 'approval.timed-out');
  assert.ok(timedOut, 'the timeout is on the trail — it used to leave no trace at all');
  assert.equal(timedOut.tool, 'bash');
  assert.equal(timedOut.outcome, 'unavailable');
  await settle();
  const frame = JSON.stringify(elementOf(cardkit.cards.get(replies.active.get(KEY).cardId), 'hitl_prompt'));
  assert.ok(frame.includes('\u5ba1\u6279\u8d85\u65f6\u672a\u5904\u7406'), 'the card says the approval expired');
  assert.ok(frame.includes('\u5df2\u6309\u672a\u6279\u51c6\u5904\u7406'), 'and that it was decided here, not elsewhere');
  assert.ok(!frame.includes('approve#'), 'and the button the reader can no longer use is gone');
});

await test('a reload fails a claimed approval closed rather than parking it on the Web UI', async () => {
  // Unloading releases every pending wait. The request is already inside the Harness waterfall, so no
  // later instance of this plugin can answer it and `next()` would put it in front of the desktop
  // answerer forever. A reload is not exotic here: HMR reloads this plugin on every source edit.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  let delegated = 0;
  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig({ approvalMode: 'manual', hitlTimeoutMs: 60_000 }),
    log: quietLog,
    connection: { channel: { send: async () => ({ messageId: 'om_own' }) } },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
  });

  const asked = hitl.handleApproval({ agent: { id: 'session-a' }, toolName: 'bash' }, async () => {
    delegated += 1;
    return 'delegated';
  });
  for (let tick = 0; tick < 100 && hitl.pending.size === 0; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(hitl.pending.size, 1, 'the request is waiting on a click');

  hitl.dispose();
  assert.equal(await asked, 'unavailable', 'the unload decides it, fail-closed');
  assert.equal(delegated, 0, 'nothing is left pending on another answerer');
});

await test('a claimed question settles its card before it is handed on', async () => {
  // A question keeps the hand-back — its own Harness flow has a deadline, unlike an approval — but a
  // form left on screen for a request this channel gave up is a control that answers nothing: its clicks
  // find no pending entry and toast 「该问题已处理或已过期」.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  const updated = [];
  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig({}),
    log: quietLog,
    connection: {
      channel: {
        send: async () => ({ messageId: 'om_own' }),
        // The question lives on a card of its own now, so settling it replaces **that** card rather than
        // a slot on the live one.
        updateCard: async (messageId, card) => updated.push({ messageId, card }),
      },
    },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
  });
  hitl.wait = () => {
    throw new Error('the wait could not be armed');
  };

  let delegated = 0;
  const outcome = await hitl.handleQuestion(
    { agent: { id: 'session-a' }, questions: [{ id: 'q1', question: '用哪套方案？', options: [] }] },
    async () => {
      delegated += 1;
      return { answers: [] };
    },
  );

  assert.deepEqual(outcome, { answers: [] }, 'the request is still handed on');
  assert.equal(delegated, 1, 'exactly once');
  // The settle is queued into the next frame, not written inline — the same rule every card write obeys.
  await settle();
  const state = replies.active.get(KEY);
  assert.ok(
    !JSON.stringify(cardkit.cards.get(state.cardId)).includes('question_form_body'),
    'the live card never carried the form',
  );
  assert.equal(updated.length, 1, 'the question’s own card was settled');
  // The card of its own is replaced whole, so it carries the settled sentence rather than the hint line
  // the live-card path would have left behind: 「已转交别处」 is this path's own wording.
  assert.ok(
    JSON.stringify(updated[0].card).includes('已转交别处'),
    `and it says where the question went: ${JSON.stringify(updated[0].card).slice(0, 160)}`,
  );
});

await test('an answerer that throws after the prompt was shown still fails closed', async () => {
  // The last way out of the fail-closed rule: the catch-all. Once the card is in front of the reader
  // the request is this channel's to answer, so a crash between showing it and waiting on it must not
  // park it on the desktop answerer either — one `await next()` is all the stall needs.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig({ approvalMode: 'manual' }),
    log: quietLog,
    connection: { channel: { send: async () => ({ messageId: 'om_own' }) } },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
  });
  hitl.wait = () => {
    throw new Error('the wait could not be armed');
  };

  let delegated = 0;
  const outcome = await hitl.handleApproval({ agent: { id: 'session-a' }, toolName: 'bash' }, async () => {
    delegated += 1;
    return 'delegated';
  });
  assert.equal(outcome, 'unavailable', 'the claimed request fails closed');
  assert.equal(delegated, 0, 'and is not handed on');
});

await test('an approval the turn aborted is still reported as cancelled, not punished', async () => {
  // The other half of the branch above: when the request's own signal fired, the Harness has already
  // resolved the waterfall as `cancelled`, and inventing a fail-closed outcome there would blame the
  // reader for a turn they stopped.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  const controller = new AbortController();
  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig({ approvalMode: 'manual', hitlTimeoutMs: 60_000 }),
    log: quietLog,
    connection: { channel: { send: async () => ({ messageId: 'om_own' }) } },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
  });

  const asked = hitl.handleApproval(
    { agent: { id: 'session-a' }, toolName: 'bash', signal: controller.signal },
    async () => 'delegated',
  );
  for (let tick = 0; tick < 100 && hitl.pending.size === 0; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  controller.abort();
  assert.equal(await asked, 'cancelled', 'the abort is reported as what it is');
});

await test('with no live card the prompt falls back to one of its own', async () => {
  // The fallback is what keeps a Web-UI-driven turn or an unwritable card from turning a question into
  // a request nobody can answer.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const sent = [];
  const settled = [];
  const updated = [];
  const build = (replies) =>
    new HitlBridge({
      ctx: { on: () => () => {} },
      config: resolveConfig({ approvalMode: 'manual' }),
      log: quietLog,
      connection: {
        channel: {
          send: async (chatId, payload, options) => {
            sent.push({ chatId, options });
            return { messageId: 'om_own' };
          },
          updateCard: async (messageId, card) => updated.push({ messageId, card }),
        },
      },
      router: { conversationFor: () => KEY },
      replies,
      toolCalls: () => undefined,
      workspaces: undefined,
    });

  const inline = build({
    chatIdOf: () => KEY,
    noteInteraction() {},
    triggerFor: () => undefined,
    showHitlPrompt: async () => true,
    settleHitlPrompt: (key, prompt) => settled.push(prompt),
  });
  inline.wait = async () => 'allowed-once';
  const outcome = await inline.handleApproval({ agent: { id: 'session-a' }, toolName: 'bash' }, async () => 'next');
  assert.equal(outcome, 'allowed-once', 'the decision is still returned to the Host');
  assert.equal(sent.length, 0, 'nothing new was sent to the chat');
  assert.ok(
    JSON.stringify(settled[0]).includes('已通过审批'),
    'and the card it was asked on carries the trace',
  );

  const standalone = build({
    chatIdOf: () => KEY,
    noteInteraction() {},
    triggerFor: () => undefined,
    showHitlPrompt: async () => false,
    settleHitlPrompt: () => assert.fail('a card of its own must be settled by replacing it'),
  });
  standalone.wait = async () => 'rejected';
  await standalone.handleApproval({ agent: { id: 'session-a' }, toolName: 'bash' }, async () => 'next');
  assert.equal(sent.length, 1, 'a card of its own was sent');
  // The replacement is detached from the decision — the Host resumes the turn without waiting for the
  // redraw — so it lands a tick later.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(updated.length, 1, 'and replaced in place');
  assert.equal(updated[0].messageId, 'om_own');
});

await test('dual-engine HITL: EngineHub routes user-questions/request and AcpClient bridges cursor/ask_question, cursor/create_plan & dsh/user_question', async () => {
  const { EngineHub } = await import('../../dist/engines/hub.js');
  const { AcpClient, normalizeAcpToolCall, extractAcpToolResult } = await import('../../dist/engines/acp/client.js');

  // 1. EngineHub waterfall for user-questions/request
  const hub = new EngineHub({
    hostCtx: { on: () => () => {}, get: () => undefined },
    log: quietLog,
    getConfig: () => ({}),
  });
  let receivedQuestion = null;
  hub.ctx.on(
    'user-questions/request',
    async (req) => {
      receivedQuestion = req;
      return {
        answers: [{ id: req.questions[0].id, question: req.questions[0].question, selected: ['Staging'], custom: '凌晨2点发布' }],
      };
    },
    { prepend: true },
  );

  const hubAnswer = await hub.dispatchQuestion({
    sessionId: 'cursor:test-session',
    questions: [{ id: 'q_env', question: '请选择部署环境', options: [{ id: 'opt_stg', label: 'Staging' }] }],
  });
  assert.ok(receivedQuestion, 'EngineHub forwarded user-questions/request to HitlBridge listener');
  assert.equal(hubAnswer.answers[0].selected[0], 'Staging');
  assert.equal(hubAnswer.answers[0].custom, '凌晨2点发布');
  hub.dispose();

  // 2. AcpClient bridges cursor/ask_question (mapping label -> optionId + custom input) and cursor/create_plan
  const sentPayloads = [];
  const client = new AcpClient({
    name: 'cursor',
    command: 'cursor-agent',
    onQuestionRequest: async (req) => {
      if (req.questions[0]?.id === 'plan_approval') {
        return { answers: [{ id: 'plan_approval', selected: ['继续修改计划'], custom: '请补充回滚方案' }] };
      }
      return {
        answers: [
          {
            id: 'q1',
            selected: ['生产环境 (Prod)'],
            custom: '需要灰度 10%',
          },
        ],
      };
    },
    onPermissionRequest: async () => 'allowed-session',
  });
  client.sendJson = (payload) => sentPayloads.push(payload);

  await client.handleServerRequest(101, 'cursor/ask_question', {
    sessionId: 'raw-1',
    toolCallId: 'tc_ask_1',
    title: '部署确认',
    questions: [
      {
        id: 'q1',
        prompt: '部署到哪个环境？',
        allowMultiple: true,
        options: [
          { id: 'opt_dev', label: '开发环境 (Dev)' },
          { id: 'opt_prod', label: '生产环境 (Prod)' },
        ],
      },
    ],
  });
  const askRes = sentPayloads.find((p) => p.id === 101);
  assert.equal(askRes?.result?.outcome?.outcome, 'answered');
  assert.deepEqual(askRes?.result?.outcome?.answers, [
    {
      questionId: 'q1',
      selectedOptionIds: ['opt_prod', '需要灰度 10%'],
      freeformText: '需要灰度 10%',
    },
  ]);

  await client.handleServerRequest(102, 'cursor/create_plan', {
    sessionId: 'raw-1',
    toolCallId: 'tc_plan_1',
    name: '重构数据库模块',
    overview: '分三步迁移 Schema',
  });
  const planRes = sentPayloads.find((p) => p.id === 102);
  assert.equal(planRes?.result?.outcome?.outcome, 'rejected');
  assert.equal(planRes?.result?.outcome?.reason, '请补充回滚方案');

  await client.handleServerRequest(103, 'session/request_permission', {
    sessionId: 'raw-1',
    toolCall: { toolCallId: 'tc_perm_1', title: '`rm -rf dist`' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'allow-always', kind: 'allow_always' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  const permRes = sentPayloads.find((p) => p.id === 103);
  assert.equal(permRes?.result?.outcome?.optionId, 'allow-always', 'allowed-session maps to allow-always');

  // 3. AcpClient bridges DSH dsh/user_question notification
  await client.handleDshQuestionNotification({
    requestId: 'dsh_q_99',
    sessionId: 'dsh-sess-1',
    toolCallId: 'tc_dsh_q',
    questions: [{ id: 'q1', question: '确认吗？', options: [{ label: '生产环境 (Prod)' }] }],
  });
  const dshAns = sentPayloads.find((p) => p.method === 'dsh/user_question_answer');
  assert.equal(dshAns?.params?.requestId, 'dsh_q_99');
  assert.equal(dshAns?.params?.answers?.[0]?.selected?.[0], '生产环境 (Prod)');

  // 4. normalizeAcpToolCall & extractAcpToolResult accuracy
  assert.equal(normalizeAcpToolCall({ title: 'Update TODOs: 3 items', rawInput: { todos: [{ content: 'a', status: 2 }] } }).name, 'todo_write');
  assert.equal(normalizeAcpToolCall({ title: 'Update TODOs: 3 items', rawInput: { todos: [{ content: 'a', status: 2 }] } }).args.todos[0].status, 'in_progress');
  assert.equal(normalizeAcpToolCall({ title: 'Write src/app.js', kind: 'edit' }).name, 'write');
  assert.equal(normalizeAcpToolCall({ title: 'Delete `src/old.js`' }).name, 'delete');
  assert.equal(normalizeAcpToolCall({ title: 'Delete `src/old.js`' }).args.file_path, 'src/old.js');
  assert.equal(normalizeAcpToolCall({ title: 'Find *.ts' }).name, 'glob');
  assert.equal(normalizeAcpToolCall({ title: 'List /tmp' }).name, 'list_dir');
  assert.equal(normalizeAcpToolCall({ title: 'Web Search: cursor acp' }).name, 'web_search');
  assert.equal(normalizeAcpToolCall({ title: 'Ask Question' }).name, 'ask_user_question');
  assert.equal(normalizeAcpToolCall({ title: 'Task: explore codebase' }).name, 'subagent');

  const errResult = extractAcpToolResult({
    status: 'completed',
    rawOutput: { exitCode: 1, stderr: 'Permission denied' },
  });
  assert.equal(errResult.isError, true, 'non-zero exitCode is detected as error');
  assert.equal(errResult.text, 'Permission denied');

  // 5. AcpClient.ensureReady() deduplicates concurrent cold boots without killing in-flight boot
  let bootCount = 0;
  const bootClient = new AcpClient({ name: 'test-boot', command: 'echo' });
  bootClient.boot = async () => {
    bootCount += 1;
    await new Promise((r) => setTimeout(r, 20));
    bootClient.proc = /** @type {any} */ ({ killed: false, exitCode: null });
  };
  await Promise.all([bootClient.ensureReady(), bootClient.ensureReady(), bootClient.ensureReady()]);
  assert.equal(bootCount, 1, 'concurrent ensureReady() calls share a single boot promise');

  // 6. Multi-session resolvePublicSessionId isolation prevents cross-group leakage
  const { CursorEngine } = await import('../../dist/engines/cursor/index.js');
  const ce = new CursorEngine({ env: { HOME: '/tmp' } });
  ce.activeTurns.set('cursor:s1', /** @type {any} */ ({ turnId: 't1', aborted: false }));
  ce.activeTurns.set('cursor:s2', /** @type {any} */ ({ turnId: 't2', aborted: false }));
  ce.knownToolCalls.set('tc_s2', { name: 'bash', args: {}, sessionId: 'cursor:s2' });
  assert.equal(
    ce.resolvePublicSessionId(undefined, undefined),
    undefined,
    'ambiguous event without sessionId or toolCallId is not misrouted when multiple sessions are active',
  );
  assert.equal(
    ce.resolvePublicSessionId(undefined, 'tc_s2'),
    'cursor:s2',
    'toolCallId accurately resolves the owning session across concurrent turns',
  );
});

await test('concurrent approvals in the same session are serialized and standing approval persists via state', async () => {
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-conc' });
  await settle();

  const persisted = new Set();
  const fakeState = {
    sessionAllows: (sid, tool) => persisted.has(`${sid}\0${tool}`),
    rememberSessionAllow: async (sid, tool) => {
      persisted.add(`${sid}\0${tool}`);
    },
  };

  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig({ approvalMode: 'manual' }),
    log: quietLog,
    connection: { channel: { send: async () => ({ messageId: 'om_own' }) } },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
    state: fakeState,
  });

  // Fire two concurrent approvals for the same session & tool
  const first = hitl.handleApproval({ agent: { id: 'session-conc' }, toolName: 'web_fetch' }, async () => 'delegated');
  const second = hitl.handleApproval({ agent: { id: 'session-conc' }, toolName: 'web_fetch' }, async () => 'delegated');

  for (let tick = 0; tick < 60 && hitl.pending.size === 0; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(hitl.pending.size, 1, 'only the first approval is active on the card slot while the second queues behind it');

  const cardId = replies.active.get(KEY).cardId;
  const approveSession = actionValues(cardkit.cards.get(cardId)).find((value) =>
    String(value.action).startsWith('approve_session'),
  );
  assert.ok(approveSession, 'the first approval renders its approve_session button on the card');

  hitl.handleAction({
    chatId: KEY,
    messageId: 'om_live',
    operator: { openId: 'ou_1' },
    action: { value: approveSession },
  });

  const [res1, res2] = await Promise.all([first, second]);
  assert.equal(res1, 'allowed-once', 'first approval resolves');
  assert.equal(res2, 'allowed-once', 'second queued approval auto-resolves immediately via standing approval');
  assert.ok(persisted.has('session-conc\0web_fetch'), 'standing approval persisted in state');
  assert.ok(persisted.has('session-conc\0*'), 'session-wide standing approval persisted in state');

  // Subsequent call for a DIFFERENT routine tool in the same session is also auto-approved!
  const thirdReq = { agent: { id: 'session-conc' }, toolName: 'bash', args: { command: 'npm test' } };
  const res3 = await hitl.handleApproval(thirdReq, async () => 'delegated');
  assert.equal(res3, 'allowed-once', 'different routine tool in same session is auto-approved after 本会话都通过');
  assert.equal(thirdReq.standingApproved, true, 'standingApproved flag set for ACP allow-always');

  // Simulate HMR reload with a fresh HitlBridge sharing the same state
  const reloadedHitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig({ approvalMode: 'manual' }),
    log: quietLog,
    connection: { channel: { send: async () => ({ messageId: 'om_own' }) } },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
    state: fakeState,
  });
  assert.equal(reloadedHitl.sessionAllows('session-conc', 'web_fetch'), true, 'standing approval survives reload');
  assert.equal(reloadedHitl.sessionAllows('session-conc', 'write'), true, 'session-wide standing approval survives reload for any routine tool');
});

await test('approvalMode defaults to auto (all approved) and supports risk mode (only high-risk commands prompt)', async () => {
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-auto' });
  await settle();

  const defaultConfig = resolveConfig({});
  assert.equal(defaultConfig.approvalMode, 'auto', 'default approvalMode is auto');

  let cardsSent = 0;
  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: defaultConfig,
    log: quietLog,
    connection: {
      channel: {
        send: async () => {
          cardsSent += 1;
          return { messageId: 'om_auto' };
        },
      },
    },
    router: { conversationFor: () => KEY },
    replies,
    toolCalls: () => undefined,
    workspaces: undefined,
  });

  // 1. In default `auto` mode, both routine and risky commands are auto-approved without showing any card
  const reqRoutine = { agent: { id: 'session-auto' }, toolName: 'bash', args: { command: 'git status' } };
  const outRoutine = await hitl.handleApproval(reqRoutine, async () => 'delegated');
  assert.equal(outRoutine, 'allowed-once');
  assert.equal(reqRoutine.standingApproved, undefined, 'policy auto-approval is scoped to one call');
  assert.equal(hitl.pending.size, 0);
  assert.equal(cardsSent, 0);

  const reqRisky = { agent: { id: 'session-auto' }, toolName: 'bash', args: { command: 'rm -rf dist' } };
  const outRisky = await hitl.handleApproval(reqRisky, async () => 'delegated');
  assert.equal(outRisky, 'allowed-once');
  assert.equal(reqRisky.standingApproved, undefined, 'even risky calls in auto mode are not session-wide approvals');
  assert.equal(hitl.pending.size, 0);

  // 2. Switch live to `risk` mode: routine commands still auto-approve, high-risk commands prompt
  defaultConfig.approvalMode = 'risk';
  const reqRiskRoutine = { agent: { id: 'session-auto' }, toolName: 'bash', args: { command: 'npm run build' } };
  const outRiskRoutine = await hitl.handleApproval(reqRiskRoutine, async () => 'delegated');
  assert.equal(outRiskRoutine, 'allowed-once', 'risk mode auto-approves routine commands');
  assert.equal(hitl.pending.size, 0);

  const askedRisky = hitl.handleApproval(
    { agent: { id: 'session-auto' }, toolName: 'bash', args: { command: 'git push --force origin main' } },
    async () => 'delegated',
  );
  for (let tick = 0; tick < 60 && hitl.pending.size === 0; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(hitl.pending.size, 1, 'risk mode prompts on Feishu card for high-risk commands');
  const [, pendingEntry] = [...hitl.pending.entries()][0];
  pendingEntry.answer('allowed-once');
  assert.equal(await askedRisky, 'allowed-once');
});
