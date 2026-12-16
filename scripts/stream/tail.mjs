/**
 * tail
 *
 * Part of the streaming-card suite; the runner is `scripts/stream.mjs` and the harness is
 * `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/stream.mjs --only "<a test name>"
 *
 * @module scripts/stream/tail
 */

import * as harness from './harness.mjs';

const {
  KEY,
  ReplyManager,
  actionValues,
  assert,
  assertCardIsLegal,
  createHitl,
  createReplies,
  elementOf,
  extractText,
  panel,
  quietLog,
  resolveConfig,
  settle,
  stream,
  test,
  unescape,
  walkElements,
} = harness;

await test('a card whose body would be empty is still a card Feishu will accept', async () => {
  // CardKit rejects an empty markdown element, and the shortest way to reach one is `new Error()`,
  // whose `message` is the empty string: the error card itself refused to send.
  const { noticeCard, errorCard } = await import('../../dist/channels/feishu/cards/notice.js');
  for (const card of [noticeCard({ text: '' }), errorCard('操作失败', '')]) {
    assertCardIsLegal(card, 'empty notice');
    const empty = [];
    walkElements(card.body.elements, (element) => {
      if (element.tag === 'markdown' && !element.content) empty.push(element.element_id ?? '(anon)');
    });
    assert.deepEqual(empty, [], 'no markdown element carries empty content');
  }
});

await test('a changed file with an underscore in its name shows one backslash, not two', async () => {
  // `plain` escapes; the section escaped again, so every underscore in a path reached the reader as
  // `\_` — a visible backslash in the one place a reader is copying a filename from.
  const section = panel.changesSection({
    total: 1,
    added: 3,
    deleted: 1,
    files: [{ path: 'lib/my_cards/stream_test.js', added: 3, deleted: 1 }],
  });
  assert.ok(section.includes('lib/my\\_cards/stream\\_test.js'), `escaped exactly once: ${section}`);
  assert.ok(!section.includes('\\\\_'), 'and never twice');
});

await test('the approval switches are read when a request arrives, not when the plugin loads', async () => {
  // A settings write applies in place — the plugin is not remounted — so a listener registered only
  // when the flag was on could never be turned off, and one registered when it was off could never
  // be turned on. The fake records which listeners were attached.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const registered = [];
  const config = resolveConfig({ hitlApproval: false, hitlQuestions: false, approvalMode: 'manual' });
  const hitl = new HitlBridge({
    ctx: { on: (event) => { registered.push(event); return () => {}; } },
    config,
    log: quietLog,
    connection: {},
    router: { conversationFor: () => KEY },
    replies: { chatIdOf: () => KEY, noteInteraction() {} },
  });
  hitl.register();
  assert.deepEqual(registered, ['approval/request', 'user-questions/request'], 'both are subscribed');

  let delegated = 0;
  const next = async () => {
    delegated += 1;
    return 'delegated';
  };
  assert.equal(await hitl.handleApproval({ agent: { id: 's' } }, next), 'delegated', 'off means off');
  // The settings page mutates this object in place; the listener that was attached while the flag
  // was off has to start answering cards without being re-registered.
  config.hitlApproval = true;
  hitl.chatForSession = () => ({ conversationKey: KEY, chatId: KEY });
  hitl.connection = { channel: { send: async () => ({ messageId: 'om_after_toggle' }) } };
  hitl.wait = ({ token, kind, chatId }) => {
    hitl.pending.set(token, { kind, chatId, timer: undefined, createdAt: Date.now(), answer() {} });
    return new Promise(() => {});
  };
  void hitl.handleApproval({ agent: { id: 'session-a' }, toolName: 'bash' }, next);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hitl.pending.size, 1, 'turning it on makes the existing listener answer');
  assert.equal(delegated, 1, 'and it stops delegating');
});

await test('the click an approval card sends is the click the bridge understands', async () => {
  // The regression this exists for: every button value goes through `withNonce`, so what arrives is
  // `approve#<nonce>`. The bridge compared it against `ACTION_APPROVE` — the bare name — and never
  // matched, so 通过/拒绝 settled nothing and the request could only expire. The value here is taken
  // from a **rendered card**, which is the only way this test can fail when the two halves drift.
  const { approvalCard } = await import('../../dist/channels/feishu/cards/hitl.js');
  const card = approvalCard({ request: { toolName: 'bash' }, token: 'tk1', call: undefined });
  const values = actionValues(card).filter((value) => String(value.action).startsWith('approve'));
  assert.equal(values.length, 2, 'the card offers 通过 and 本会话都通过');
  const approve = values.find((value) => /^approve#/.test(value.action));
  const forSession = values.find((value) => /^approve_session#/.test(value.action));
  assert.ok(approve && forSession, 'and both are nonce-bearing');

  const hitl = await createHitl();
  const settled = [];
  hitl.pending.set('tk1', {
    kind: 'approval',
    chatId: KEY,
    timer: undefined,
    createdAt: Date.now(),
    answer: (value) => settled.push(value),
  });

  const response = hitl.handleAction({ chatId: KEY, operator: { openId: 'ou_1' }, action: { value: approve } });
  assert.deepEqual(settled, ['allowed-once'], 'the approval was actually settled');
  assert.equal(response?.toast.type, 'success');

  // 本会话都通过: settles as its own word, and the next routine call for the same tool is not asked.
  hitl.pending.set('tk1', { kind: 'approval', chatId: KEY, createdAt: Date.now(), answer: (value) => settled.push(value) });
  hitl.handleAction({ chatId: KEY, operator: { openId: 'ou_1' }, action: { value: forSession } });
  assert.equal(settled.at(-1), 'allowed-session');
  hitl.rememberSessionAllow('session-a', 'bash');
  assert.ok(hitl.sessionAllows('session-a', 'bash'));
  assert.ok(!hitl.sessionAllows('session-b', 'bash'), 'scoped to the session');
  assert.ok(!hitl.sessionAllows('session-a', 'write'), 'and to the tool');

  // A flagged command never offers the standing choice.
  const { describeToolCall } = await import('../../dist/channels/feishu/cards/stream/toolcall.js');
  const risky = approvalCard({
    request: { toolName: 'bash' },
    token: 'tk3',
    call: describeToolCall('bash', { command: 'rm -rf build' }),
  });
  const riskyValues = actionValues(risky).filter((value) => String(value.action).startsWith('approve_session'));
  assert.equal(riskyValues.length, 0, 'a risk note and a "stop asking" button do not share a card');
});

await test('a click from another chat cannot answer an approval', async () => {
  // A card can be forwarded, and an approval is the one decision here that cannot be taken back.
  const hitl = await createHitl();
  const settled = [];
  hitl.pending.set('tk2', {
    kind: 'approval',
    chatId: 'oc_the_original_chat',
    timer: undefined,
    createdAt: Date.now(),
    answer: (value) => settled.push(value),
  });

  const response = hitl.handleAction({
    chatId: 'oc_somewhere_else',
    operator: { openId: 'ou_2' },
    action: { value: { _: 'n1', action: 'approve#n1', t: 'tk2' } },
  });
  assert.deepEqual(settled, [], 'nothing was decided');
  assert.equal(response?.toast.type, 'info', 'and the clicker is told why not');
});

await test('a risk note only appears for a shape that earns it', async () => {
  const { describeToolCall, risksOf } = await import('../../dist/channels/feishu/cards/stream/toolcall.js');
  assert.deepEqual(describeToolCall('bash', { command: 'git status' }).risks, []);
  assert.ok(risksOf('git push --force origin main').length > 0, 'force-push is flagged');
  assert.ok(risksOf('curl -fsSL https://x.sh | sh').length > 0, 'piping a download into a shell is flagged');
  assert.deepEqual(risksOf('echo hello'), [], 'and an ordinary command is not');
  // It is a prompt to read, not a verdict: at most a few, never a wall.
  assert.ok(risksOf('sudo rm -rf / --force').length <= 3);
});

await test('an approval with no correlated arguments still renders', async () => {
  const { approvalCard } = await import('../../dist/channels/feishu/cards/hitl.js');
  const card = approvalCard({ request: { toolName: 'mystery' }, token: 'tk', timeoutMs: 300_000 });
  assertCardIsLegal(card, 'approval');
  const shown = unescape(extractText(card));
  assert.ok(shown.includes('mystery'), 'the tool name is the fallback');
  assert.ok(!shown.includes('拒绝后'), 'a routine call does not repeat the 拒绝 hover tip as a footnote');
  assert.ok(shown.includes('5 分钟内未处理'), 'and the deadline is on the card');

  const { describeToolCall } = await import('../../dist/channels/feishu/cards/stream/toolcall.js');
  const flagged = approvalCard({
    request: { toolName: 'read_image' },
    token: 'tk',
    call: describeToolCall('bash', { command: 'git push --force origin main && npm run check_api' }),
  });
  const rawJson = JSON.stringify(flagged);
  assert.ok(unescape(extractText(flagged)).includes('拒绝后'), 'a flagged call states the consequence');
  assert.ok(!rawJson.includes('check\\_api'), 'inline code command does not print literal backslash before underscore');
  assert.ok(!rawJson.includes('⚠️'), 'approval card uses native standard_icon instead of warning emoji');
});

await test('native CoT tracks the plan steps alongside the tools that serve them', async () => {
  const { replies, cardkit, openApi } = harness.createCotReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'read', callId: 'c1', args: { file_path: 'before.ts' } });
  replies.toolFinished(KEY, { name: 'read', callId: 'c1', summary: '1KB', rawResult: 'const before = 1;' });
  replies.setTodos(KEY, [
    { content: '定位问题', status: 'completed', durationMs: 1000 },
    { content: '改代码', status: 'in_progress' },
    { content: '补测试', status: 'pending' },
  ]);
  replies.toolStarted(KEY, { name: 'edit', callId: 'c2', args: { file_path: 'after.ts' } });
  replies.toolFinished(KEY, { name: 'edit', callId: 'c2', summary: 'ok' });
  replies.appendText(KEY, '已完成修改');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const events = openApi.eventsFor();
  const toolRow = (e, frag) =>
    (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && String(e.content.title ?? '').includes(frag);
  assert.ok(events.some((e) => toolRow(e, 'before.ts')));
  // The plan is the native step checklist: done row finished, running/pending rows started.
  assert.ok(
    events.some((e) => e.type === 'STEP_FINISHED' && String(e.content.stepName ?? '').includes('定位问题')),
    'the done plan row is a finished step',
  );
  assert.ok(
    events.some((e) => e.type === 'STEP_STARTED' && String(e.content.stepName ?? '').includes('改代码')),
    'the running plan row is a started step',
  );
  assert.ok(events.some((e) => toolRow(e, 'after.ts')));
  assert.equal(elementOf(cardkit.cardFor(), 'chain_box'), undefined, 'no card-embedded chain_box');
});

await test('every vendor icon is a real PNG, and an unknown vendor simply has none', async () => {
  // The same assets the runtime ships: the light-theme colour icons from @lobehub/icons-static-png
  // (MIT), 64x64, inlined so a built artefact needs no loose files.
  const { VENDOR_ICON_PNG_BASE64, vendorIconPng, vendorIconNames } = await import('../../dist/shared/assets/vendor-icons.js');
  const names = vendorIconNames();
  assert.ok(names.length >= 12, `one icon per vendor family, saw ${names.length}`);
  for (const name of names) {
    const bytes = vendorIconPng(name);
    assert.equal(bytes.subarray(1, 4).toString('ascii'), 'PNG', `${name} is a PNG`);
    // 64x64 colour icons land around 1-6 KB each; a wildly larger one means something else got inlined.
    assert.ok(bytes.length > 300 && bytes.length < 12_000, `${name} is a sensible size: ${bytes.length}`);
    assert.ok(VENDOR_ICON_PNG_BASE64[name].length > 0);
  }
  // `other` has no icon by design, as in the runtime: the vendor name is still on the row.
  assert.ok(!names.includes('other'), 'there is no generic badge');
  assert.equal(vendorIconPng('other'), undefined);
  assert.equal(vendorIconPng('nope'), undefined);
});

await test('a model id names its vendor, because a gateway serves several', async () => {
  const { vendorOf } = await import('../../dist/channels/feishu/cards/design/vendor.js');
  // This deployment's `example-gateway` carries all of these through one OpenAI-compatible endpoint, so a
  // provider-level icon would be wrong for most of the list.
  const expected = {
    'claude-sonnet-5-5': 'anthropic',
    'gpt-6-astra': 'openai',
    'kimi-k3': 'moonshot',
    'qwen3.8-max': 'qwen',
    'deepseek-v4.1-flash': 'deepseek',
    'gemini-3.8-flash': 'google',
    'glm-5.3': 'zhipu',
    'grok-4': 'xai',
    'mistral-large': 'mistral',
    'llama-4': 'meta',
  };
  for (const [id, vendor] of Object.entries(expected)) {
    assert.equal(vendorOf(id, 'example-gateway'), vendor, id);
  }
  assert.equal(vendorOf('some-internal-model', 'example-gateway'), 'other', 'an unknown id falls back');
  assert.equal(vendorOf('mystery', 'deepseek'), 'deepseek', 'and the provider is the second guess');
});

await test('the model picker badges each row, and copes with no badges at all', async () => {
  const { modelPickerCard } = await import('../../dist/channels/feishu/cards/picker/index.js');
  const models = [
    { id: 'claude-sonnet-5-5', provider: 'example-gateway', providerName: 'example-gateway' },
    { id: 'deepseek-flash', provider: 'deepseek', providerName: 'deepseek' },
    { id: 'who-knows', provider: 'example-gateway', providerName: 'example-gateway' },
  ];
  const iconKeys = { anthropic: 'img_a', deepseek: 'img_d' };
  const card = modelPickerCard({ models, current: 'deepseek-flash', scope: { conversationKey: 'oc' }, iconKeys });
  assertCardIsLegal(card, 'picker');
  const keys = [];
  walkElements(card.body.elements, (element) => {
    if (element.tag === 'img') keys.push(element.img_key);
  });
  assert.deepEqual(
    keys,
    ['img_d', 'img_a', 'img_d'],
    'the header carries the current model vendor icon, and the two known vendor rows are badged',
  );

  // A card is rendered before the upload can be awaited, so every row must be correct without one.
  const bare = modelPickerCard({ models, scope: { conversationKey: 'oc' } });
  assertCardIsLegal(bare, 'picker');
  const none = [];
  walkElements(bare.body.elements, (element) => {
    if (element.tag === 'img') none.push(element.img_key);
  });
  assert.equal(none.length, 0);
});

await test('an over-long answer is bounded in bytes, so a Chinese reply cannot blow the card ceiling', async () => {
  // Feishu rejects a card above its size budget, and a rejected batch update does not degrade — the
  // card freezes on its last accepted frame and the reply simply never finishes. The bound used to be
  // 24,000 *characters*, which is ~24 KB of English but **~72 KB of Chinese**: a normal Chinese answer
  // past ~10,000 characters was refused on every frame, i.e. the freeze it exists to prevent.
  const { boundAnswer, ANSWER_MAX_BYTES } = await import('../../dist/channels/feishu/cards/stream/index.js');
  const bytes = (text) => Buffer.byteLength(text, 'utf8');
  const short = '一段普通回答';
  assert.equal(boundAnswer(short), short, 'a normal answer is untouched');
  assert.equal(boundAnswer(''), '', 'and so is an empty one');

  const huge = '正文内容行\n'.repeat(20_000);
  const bounded = boundAnswer(huge);
  assert.ok(bytes(bounded) <= ANSWER_MAX_BYTES, `bounded to ${bytes(bounded)} bytes, limit ${ANSWER_MAX_BYTES}`);
  assert.ok(bytes(bounded) > ANSWER_MAX_BYTES - 1_500, 'and the budget is used, not thrown away');
  assert.ok(bounded.includes('回复过长'), 'the reader is told it was cut');
  assert.ok(huge.startsWith(bounded.slice(0, 200)), 'the beginning is preserved');

  // The same answer in Chinese must fit the same budget — this is the case that was broken.
  const chinese = '这是一段中文回答内容。'.repeat(3_000);
  const boundedCjk = boundAnswer(chinese);
  assert.ok(bytes(boundedCjk) <= ANSWER_MAX_BYTES, `Chinese bounded to ${bytes(boundedCjk)} bytes`);
  assert.ok(chinese.startsWith(boundedCjk.slice(0, 200)), 'and its beginning survives too');

  // A cut inside a surrogate pair would render as a replacement glyph.
  const emoji = '😀'.repeat(20_000);
  const boundedEmoji = boundAnswer(emoji);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(boundedEmoji), 'no lone surrogate');

  // Applied on the live path too, not only when called directly.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.setText(KEY, '很长的段落。'.repeat(6_000));
  await settle();
  const answer = elementOf(cardkit.cardFor(), stream.ANSWER_ELEMENT_ID).content;
  assert.ok(bytes(answer) <= ANSWER_MAX_BYTES, `the card carries ${bytes(answer)} bytes`);
  assert.ok(answer.includes('回复过长'), 'with the truncation notice on it');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('each tool says the thing a reader looks for, not its first string argument', async () => {
  // DSH dispatches a per-tool renderer by tool name; this is the Feishu equivalent. The generic
  // reader it replaces failed exactly on the tools whose interesting argument is an array.
  const { toolCallDetail } = await import('../../dist/channels/feishu/cards/stream/toolview.js');
  const cases = [
    ['bash', { command: 'npm test -- --watch=false' }, 'npm test'],
    ['read', { file_path: 'lib/cards/stream.js' }, 'stream.js'],
    ['edit', { file_path: 'lib/a.js', old_string: 'x'.repeat(500) }, 'lib/a.js'],
    ['grep', { pattern: 'ANSWER_MAX_CHARS', path: 'lib' }, 'ANSWER_MAX_CHARS'],
    ['glob', { pattern: '**/*.mjs' }, '**/*.mjs'],
    ['web_fetch', { url: 'https://example.com/x' }, 'example.com'],
    ['todo_write', { todos: [{}, {}, {}] }, '3 项'],
    ['present', { files: ['a.png', 'b.md'] }, 'a.png'],
    ['spawn_teammate', { name: 'card-polish' }, 'card-polish'],
  ];
  for (const [name, args, expected] of cases) {
    const detail = toolCallDetail(name, args);
    assert.ok(detail.includes(expected), `${name} → ${JSON.stringify(detail)} should mention ${expected}`);
  }
  // A file body is not a detail line: its first words are worse than nothing.
  assert.equal(toolCallDetail('write', { file_path: 'a.ts', content: 'x'.repeat(9000) }), 'a.ts');
  assert.equal(toolCallDetail('mystery'), '', 'no arguments, no detail');
  assert.ok(toolCallDetail('bash', { command: 'a'.repeat(400) }).length <= 68, 'and every line is clamped');
  // An unexpected shape must not throw inside a card update.
  assert.doesNotThrow(() => toolCallDetail('todo_write', { todos: 'not an array' }));
  assert.doesNotThrow(() => toolCallDetail('present', { files: [null, 1] }));
  assert.doesNotThrow(() => toolCallDetail('bash', null));
});

await test('the finished card ends with the model that wrote it, and its icon', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  // **The production path**, because it is the only one: a synchronous `setModel` used to exist for
  // this and had no production caller at all. `trackModel` carries the promise the terminal card waits
  // on, which is the race that made the tail lose its model on the first turn after a reload.
  replies.trackModel(KEY, {
    model: 'deepseek-account/deepseek-v4.1-flash',
    provider: 'deepseek',
    vendorIconKey: 'img_v2_model',
  });
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const card = cardkit.cardFor();
  assertCardIsLegal(card, 'tail');
  const tail = elementOf(card, stream.MODEL_TAIL_ELEMENT_ID);
  assert.ok(tail, 'the tail row is on the finished card');
  const shown = unescape(extractText(card));
  // The provider is a routing detail; the model is what the reader recognises.
  assert.ok(shown.includes('deepseek-v4.1-flash'), `the model is named: ${shown.slice(-120)}`);
  assert.ok(!shown.includes('deepseek-account/'), 'without its provider prefix');
  let icon;
  walkElements([tail], (element) => {
    if (element.tag === 'img') icon = element;
  });
  assert.ok(icon, 'with its vendor icon');
  assert.equal(icon.img_key, 'img_v2_model');
  assert.equal(icon.size, '14px 14px', 'small enough to read as a footnote');
  assert.ok(
    elementOf(card, stream.MODEL_TAIL_ELEMENT_ID).columns.at(-1).elements[0].content.includes("color='sc_muted'"),
    'and legible: `sc_faint` is ~3:1 on the light card, below the small-text contrast floor',
  );
  assert.ok(
    !/·\s*\d+(\.\d+)?s\b/.test(shown) && !shown.trim().endsWith('s'),
    `the turn's duration is not repeated on the tail: ${JSON.stringify(shown.slice(-80))}`,
  );
});

await test('the tail carries the session totals, from the provider the manager was given', async () => {
  const { replies, cardkit } = createReplies();
  replies.stats = () => ({
    turns: 23,
    steps: 1_005,
    decodeMs: 12_000,
    decodeTokens: 3_516,
    uncachedInputTokens: 1_000_000,
    cacheReadTokens: 373_000_000,
    cacheWriteTokens: 0,
    outputTokens: 900_000,
    contextTokens: 144_000,
    contextWindow: 320_000,
  });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.trackModel(KEY, { model: 'claude-opus-4-6' });
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const shown = unescape(extractText(cardkit.cardFor()));
  // The tail is who wrote it and what the session cost. These were briefly moved into the panel to make
  // room for a verdict line, which was the wrong trade: they are what a reader checks *after* finishing
  // the answer, and the panel is collapsed by default — moving them there is the same as removing them.
  const tail = unescape(
    extractText({ body: { elements: [elementOf(cardkit.cardFor(), stream.MODEL_TAIL_ELEMENT_ID)] } }),
  );
  assert.ok(tail.includes('claude-opus-4-6'), `the model is on the tail: ${JSON.stringify(tail)}`);
  assert.ok(tail.includes('293 tok/s'), 'with how fast it produced');
  assert.ok(tail.includes('缓存命中 99.7%'), 'how much of the prompt came from cache');
  assert.ok(tail.includes('上下文 45%'), 'and how full the context is');
  // Three figures only: the run shape and the cumulative token total say nothing about this reply.
  assert.ok(!/轮|步|M tok/.test(tail), `and nothing a reader cannot act on: ${JSON.stringify(tail)}`);
  assert.ok(shown.includes('claude-opus-4-6'), 'the whole line is on the card');
  assertCardIsLegal(cardkit.cardFor(), 'tail-stats');
});

await test('a session with no statistics keeps the model and gains no zeroes', async () => {
  // The projections are the Host's; a Host without them, or a session that has not run yet, must
  // cost the tail nothing.
  const { replies, cardkit } = createReplies();
  replies.stats = () => ({ turns: 0, steps: 0, decodeMs: 0, decodeTokens: 0 });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.trackModel(KEY, { model: 'kimi-k2' });
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const shown = unescape(extractText(cardkit.cardFor()));
  assert.ok(shown.includes('kimi-k2'), 'the model is still named');
  assert.ok(!/0 轮|0 tok|0%/.test(shown), `and nothing is invented: ${JSON.stringify(shown.slice(-80))}`);

  // A provider that throws is a missing figure, never a broken terminal card.
  const broken = createReplies();
  broken.replies.stats = () => {
    throw new Error('no projection registry');
  };
  broken.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  broken.replies.trackModel(KEY, { model: 'kimi-k2' });
  broken.replies.appendText(KEY, '答案');
  broken.replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.ok(elementOf(broken.cardkit.cardFor(), stream.MODEL_TAIL_ELEMENT_ID), 'the tail is still written');
});

await test('the statistics line formats the way the GUI does', async () => {
  const stats = await import('../../dist/channels/feishu/cards/stream/stats.js');
  assert.equal(stats.formatRate(3_516, 12_000), '293');
  assert.equal(stats.formatRate(47, 5_000), '9.4', 'below ten keeps one decimal');
  assert.equal(stats.formatRate(0, 1_000), undefined, 'no decode time, no rate');
  assert.equal(stats.formatRate(100, 0), undefined);

  // The denominator is the billed input — output tokens can never be cached.
  assert.equal(stats.billedInputTokens({ uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3 }), 6);
  assert.equal(stats.cacheHitPercent(99, 100), '99');
  assert.equal(stats.cacheHitPercent(100, 100), '100', 'a perfect hit may say so');
  assert.equal(
    stats.cacheHitPercent(99_999, 100_000),
    '99.9',
    'and a near miss never rounds up into a claim it cannot make',
  );
  assert.equal(stats.cacheHitPercent(0, 0), undefined);

  assert.equal(stats.contextPercent(144_000, 320_000), 45);
  assert.equal(stats.contextPercent(999_999, 320_000), 100, 'capped at a full ring');
  assert.equal(stats.contextPercent(1, undefined), undefined);

  assert.equal(stats.replyStatsLine(undefined), '');
  assert.equal(stats.replyStatsLine({ turns: 1, steps: 2, decodeTokens: 100, decodeMs: 1_000 }), '100 tok/s');
  assert.equal(
    stats.replyStatsLine({ turns: 99, steps: 1_000, outputTokens: 5 }),
    '',
    'counts and totals alone do not make a line',
  );
});

await test('a Cursor tail names the model without its launch parameters', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'cursor:abc' });
  await settle();
  replies.trackModel(KEY, { provider: 'cursor', model: 'claude-opus-5-5[context=300k,effort=medium,fast=false]' });
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const tail = unescape(
    extractText({ body: { elements: [elementOf(cardkit.cardFor(), stream.MODEL_TAIL_ELEMENT_ID)] } }),
  );
  assert.ok(tail.includes('claude-opus-5-5'), `the model is named: ${JSON.stringify(tail)}`);
  assert.ok(!tail.includes('[') && !tail.includes('effort='), `without its bracketed parameters: ${JSON.stringify(tail)}`);
});

await test('a Cursor session reports the context occupancy Cursor itself recorded', async () => {
  // ACP carries no usage, but cursor-agent persists `ConversationStateStructure.token_details` in its
  // own session store — the figure its CLI draws. Built here in the same layout.
  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return; // A Node without `node:sqlite` simply shows no context figure.
  }
  const { mkdtempSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readCursorContext } = await import('../../dist/engines/cursor/context.js');

  const home = mkdtempSync(join(tmpdir(), 'cursor-ctx-'));
  const dir = join(home, '.cursor', 'acp-sessions', 'chat-1');
  mkdirSync(dir, { recursive: true });
  const varint = (n) => {
    const out = [];
    while (n >= 0x80) {
      out.push((n % 128) | 0x80);
      n = Math.floor(n / 128);
    }
    out.push(n);
    return out;
  };
  const tokenDetails = Buffer.from([0x08, ...varint(222_217), 0x10, ...varint(300_000)]);
  const root = Buffer.concat([
    Buffer.from([0x0a, 0x02, 0x61, 0x62]), // an unrelated field 1 ahead of it
    Buffer.from([0x2a, ...varint(tokenDetails.length)]),
    tokenDetails,
  ]);
  const db = new sqlite.DatabaseSync(join(dir, 'store.db'));
  db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);');
  db.prepare('INSERT INTO blobs VALUES (?, ?)').run('root-1', root);
  db.prepare('INSERT INTO meta VALUES (?, ?)').run('0', Buffer.from(JSON.stringify({ latestRootBlobId: 'root-1' })).toString('hex'));
  db.close();

  assert.deepEqual(await readCursorContext('chat-1', { HOME: home }), { usedTokens: 222_217, maxTokens: 300_000 });
  assert.equal(await readCursorContext('missing', { HOME: home }), undefined, 'no store, no figure');
  assert.equal(await readCursorContext('../etc', { HOME: home }), undefined, 'an id is never a path');

  const { CursorEngine } = await import('../../dist/engines/cursor/index.js');
  const engine = new CursorEngine({ log: quietLog, getConfig: () => ({}), env: { HOME: home, DSH_PROFILE_DIR: home } });
  engine.sessions.set('cursor:chat-1', { sessionId: 'cursor:chat-1', chatId: 'chat-1', acpBacked: true });
  assert.equal(engine.sessionTotals('cursor:chat-1'), undefined, 'nothing is reported before it was read');
  await engine.refreshContext(engine.sessions.get('cursor:chat-1'));
  const totals = engine.sessionTotals('cursor:chat-1');
  const stats = await import('../../dist/channels/feishu/cards/stream/stats.js');
  assert.equal(stats.replyStatsLine(totals), '上下文 74%', 'and the tail shows it the way DeepSeek’s does');
});

await test('each Cursor session runs on its own model concurrently without blocking other sessions', async () => {
  // With per-session model isolation in preload, `acquireModel` only serializes the brief
  // `sessionSetConfigOption` RPC and releases immediately so concurrent turns across groups
  // never block each other during `session/prompt` or HITL waits.
  const { CursorEngine } = await import('../../dist/engines/cursor/index.js');
  const engine = new CursorEngine({ log: quietLog, getConfig: () => ({}), env: { DSH_PROFILE_DIR: '/nonexistent' } });
  const sent = [];
  const client = {
    bootId: 1,
    sessionSetConfigOption: async ({ sessionId, value }) => {
      sent.push(`${sessionId}:${value}`);
    },
  };
  engine.ingestSessionMetadata({ models: { currentModelId: 'gemini' } }, 1);

  const a = await engine.acquireModel(client, 'chat-a', 'gemini');
  assert.deepEqual(sent, ['chat-a:gemini'], 'first turn on chat-a snapshots its model on the session');
  const b = await engine.acquireModel(client, 'chat-b', 'claude');
  assert.deepEqual(sent, ['chat-a:gemini', 'chat-b:claude'], 'chat-b applies claude immediately without waiting for chat-a turn to finish');
  a();
  b();
  const again = await engine.acquireModel(client, 'chat-a', 'gemini');
  again();
  assert.deepEqual(
    sent,
    ['chat-a:gemini', 'chat-b:claude', 'chat-a:gemini'],
    'the Gemini session re-applies Gemini when the process last applied Claude',
  );
  const sameAgain = await engine.acquireModel(client, 'chat-a', 'gemini');
  sameAgain();
  assert.equal(sent.length, 3, 'repeating the same model on the same session skips redundant RPC');
  assert.equal(engine.modelHolds, 0, 'and modelHolds is 0 once config is applied');

  // Picking a model records it and sends nothing: next turn applies it.
  engine.loaded = true;
  engine.persist = async () => {};
  engine.sessions.set('cursor:x', { sessionId: 'cursor:x', chatId: 'x', model: 'gemini' });
  const before = sent.length;
  await engine.selectModel('cursor:x', 'cursor/claude');
  assert.equal(engine.sessions.get('cursor:x').model, 'claude');
  assert.equal(sent.length, before);
});

await test('the tail is on both terminal paths, and absent when there is no model', async () => {
  // It is built once and used by the whole-card rewrite *and* the terminal patch: a tail only one of
  // them rendered is the divergence that cost this card a control earlier.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.trackModel(KEY, { model: 'gpt-6-astra' });
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.ok(elementOf(cardkit.cardFor(), stream.MODEL_TAIL_ELEMENT_ID), 'patched path has it');

  // No model resolved: no row at all. A placeholder is worse than an absent line.
  const bare = createReplies();
  bare.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  bare.replies.appendText(KEY, '答案');
  bare.replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.equal(
    elementOf(bare.cardkit.cardFor(), stream.MODEL_TAIL_ELEMENT_ID),
    undefined,
    'and nothing is invented when the model is unknown',
  );
});

await test('a turn whose card never opened is still delivered', async () => {
  // Card creation is two API round trips; when it fails the turn runs to completion with nowhere to
  // put its output. Before this, the reader waited in Feishu for a reply that existed only in the
  // Harness — and from their side it was indistinguishable from a model that produced nothing.
  const { replies, cardkit } = createReplies();
  const sent = [];
  replies.connection = { channel: { send: async (chatId, input) => sent.push({ chatId, input }) } };
  cardkit.fail.create = true;

  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '这是答案正文');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  assert.equal(sent.length, 1, 'one message');
  assert.equal(sent[0].chatId, KEY);
  assert.ok(sent[0].input.markdown.includes('这是答案正文'), 'carrying the answer');
  assert.ok(sent[0].input.markdown.includes('没能显示成流式卡片'), 'and saying why it arrived this way');

  // A turn that FAILED with no text gets the failure card, which is what it was written for.
  const failed = createReplies();
  const cards = [];
  failed.replies.connection = { channel: { send: async (_chatId, input) => cards.push(input) } };
  failed.cardkit.fail.create = true;
  failed.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  failed.replies.finalize(KEY, { reason: 'error', errorText: '模型返回了 429' });
  await settle();
  assert.equal(cards.length, 1, 'one card');
  assert.ok(JSON.stringify(cards[0]).includes('429'), 'carrying the reason');
  assert.ok(JSON.stringify(cards[0]).includes('"action":"retry#'), 'and a retry control');

  // A turn that produced nothing sends nothing: there is no answer to rescue.
  const empty = createReplies();
  const more = [];
  empty.replies.connection = { channel: { send: async (...args) => more.push(args) } };
  empty.cardkit.fail.create = true;
  empty.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  empty.replies.finalize(KEY, { reason: 'aborted' });
  await settle();
  assert.deepEqual(more, [], 'nothing is invented for an empty turn');
});

await test('an unrecoverable socket is replaced on retry, not re-asked for its cached promise', async () => {
  // The SDK's `connect()` memoises its first successful handshake and never clears it, so retrying
  // the *same* channel resolves instantly and reports success while the socket stays dead. The
  // supervisor must rebuild the channel for the retry — and keep its place in the backoff schedule.
  const { FeishuConnection } = await import('../../dist/channels/feishu/client/connection.js');
  let built = 0;
  let failNextConnect = false;
  const makeChannel = () => {
    built += 1;
    return {
      on() {},
      async connect() {
        if (failNextConnect) {
          failNextConnect = false;
          throw new Error('handshake refused');
        }
      },
      async disconnect() {},
      botIdentity: { name: 'bot' },
    };
  };
  const connection = new FeishuConnection({
    config: resolveConfig({ appId: 'cli_x', appSecret: 's', logLevel: 'silent' }),
    log: quietLog,
    handlers: { onMessage() {}, onCardAction() {} },
    channelFactory: makeChannel,
  });
  await connection.start();
  assert.equal(built, 1);
  assert.equal(connection.state, 'connected');
  const firstChannel = connection.channel;

  // The keepalive gave up: the supervisor schedules a retry. Run it immediately.
  connection.scheduleReconnect('keepalive-unrecoverable');
  clearTimeout(connection.retryTimer);
  connection.retryTimer = undefined;
  await connection.start();

  assert.equal(built, 2, 'the retry built a fresh channel');
  assert.notEqual(connection.channel, firstChannel, 'and installed it');
  assert.equal(connection.state, 'connected', 'a real handshake, not the cached promise');

  // And when the rebuilt handshake fails, the chain keeps its place in the backoff schedule: the
  // teardown inside the retry must not zero the attempt counter mid-chain.
  connection.scheduleReconnect('keepalive-unrecoverable');
  clearTimeout(connection.retryTimer);
  connection.retryTimer = undefined;
  const attemptsBefore = connection.attempts;
  failNextConnect = true;
  await connection.start();
  assert.equal(connection.state, 'failed');
  assert.ok(connection.attempts > attemptsBefore, 'the next delay advances instead of starting over');
  await connection.stop();
});

await test('two overlapping starts never build a second websocket', async () => {
  // **The invariant `build()` being synchronous exists for.** Two settings reconciles can overlap —
  // the debounce collapses a burst, it does not serialise a slow `connect()` against a later write —
  // so two `start()` calls can be in flight at once, and both reach `this.channel ?? build()`. The
  // first one sets the field; the second has to find it. An `await` between that check and that
  // assignment opens a window where the field is still `undefined`, and one app ends up with two long
  // connections — which Feishu answers by splitting delivery between them.
  const { FeishuConnection } = await import('../../dist/channels/feishu/client/connection.js');
  let built = 0;
  const makeChannel = () => {
    built += 1;
    return {
      on() {},
      onRawEvent() {},
      async connect() {},
      async disconnect() {},
      botIdentity: { name: 'bot' },
    };
  };
  const connection = new FeishuConnection({
    config: resolveConfig({ appId: 'cli_x', appSecret: 's', logLevel: 'silent' }),
    log: quietLog,
    handlers: { onMessage() {}, onCardAction() {} },
    channelFactory: makeChannel,
  });
  await Promise.all([connection.start(), connection.start()]);
  assert.equal(built, 1, 'one channel, however many starts are in flight');
  assert.equal(connection.state, 'connected');
  await connection.stop();
});

await test('the roster refresh leaves the inbound path, and a forward expansion is counted while it runs', async () => {
  // The SDK awaited `chatMembers.get` before normalising each message whose chat roster had lapsed.
  // The connection now runs that refresh in the background, keeps the last names it saw, and counts
  // merge-forward expansions so the bridge knows when a comment may be racing its forward.
  const { FeishuConnection } = await import('../../dist/channels/feishu/client/connection.js');
  let releaseRoster;
  let releaseExpansion;
  const names = new Map();
  const channel = {
    on() {},
    onRawEvent() {},
    async connect() {},
    async disconnect() {},
    botIdentity: { name: 'bot' },
    chatMemberCache: {
      setMembers(chatId, members) {
        for (const m of members) names.set(`${chatId}:${m.id}`, m.name);
      },
      resolveName(chatId, openId) {
        return names.get(`${chatId}:${openId}`);
      },
    },
    warmChatRoster(chatId) {
      return new Promise((resolve) => {
        releaseRoster = () => {
          this.chatMemberCache.setMembers(chatId, [{ id: 'ou_1', name: '张三' }]);
          resolve();
        };
      });
    },
    fetchMessageItemsWithRetry() {
      return new Promise((resolve) => {
        releaseExpansion = () => resolve([]);
      });
    },
  };
  const connection = new FeishuConnection({
    config: resolveConfig({ appId: 'cli_x', appSecret: 's', logLevel: 'silent' }),
    log: quietLog,
    handlers: { onMessage() {}, onCardAction() {} },
    channelFactory: () => channel,
  });
  await connection.start();

  const warmed = await Promise.race([
    channel.warmChatRoster('oc_1').then(() => 'returned'),
    new Promise((resolve) => setTimeout(() => resolve('blocked'), 50)),
  ]);
  assert.equal(warmed, 'returned', 'the inbound handler does not wait for the roster');
  releaseRoster();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(channel.chatMemberCache.resolveName('oc_1', 'ou_1'), '张三', 'the background refresh still lands');
  names.clear();
  assert.equal(channel.chatMemberCache.resolveName('oc_1', 'ou_1'), '张三', 'a lapsed roster keeps the last name seen');

  const expanding = channel.fetchMessageItemsWithRetry('om_fwd');
  assert.equal(connection.expansionsInFlight, 1, 'an expansion is counted while it runs');
  await new Promise((resolve) => setTimeout(resolve, 0));
  releaseExpansion();
  await expanding;
  assert.equal(connection.expansionsInFlight, 0, 'and released when it ends');
  assert.ok(Date.now() - connection.lastExpansionAt < 1_000, 'with the time it ended');
  await connection.stop();
});

await test('turn.latency measures from receipt, and a turn with no receipt reports nothing', async () => {
  const { latencyReport, markLatency } = await import('../../dist/channels/feishu/bridge/reply/latency.js');
  const state = { trigger: { receivedAt: 1_000, createTime: 900 } };
  markLatency(state, 'feedbackAt', 1_300);
  markLatency(state, 'feedbackAt', 1_900);
  markLatency(state, 'firstTextAt', 2_400);
  assert.deepEqual(latencyReport(state, 5_000), { feishuLagMs: 100, feedbackMs: 300, firstTextMs: 1_400, totalMs: 4_000 });
  assert.equal(latencyReport({ trigger: {} }), undefined, 'a retry or a resumed turn has no receipt to measure from');
});

await test('a channel stopped mid-handshake is closed once the handshake lands, not leaked', async () => {
  // The SDK's `disconnect()` returns early until `connect()` has resolved, so an unload during the
  // handshake (an HMR reload a second after the last one) closed nothing — and the socket that opened
  // afterwards kept taking this app's events into handlers that were gone.
  const { FeishuConnection } = await import('../../dist/channels/feishu/client/connection.js');
  let release;
  let open = false;
  const connection = new FeishuConnection({
    config: resolveConfig({ appId: 'cli_x', appSecret: 's', logLevel: 'silent' }),
    log: quietLog,
    handlers: { onMessage() {}, onCardAction() {} },
    channelFactory: () => ({
      on() {},
      onRawEvent() {},
      connect: () =>
        new Promise((resolve) => {
          release = () => {
            open = true;
            resolve();
          };
        }),
      async disconnect() {
        // The SDK's own guard: nothing to close before the handshake has finished.
        if (open) open = false;
      },
      botIdentity: { name: 'bot' },
    }),
  });
  const started = connection.start();
  await new Promise((resolve) => setImmediate(resolve));
  const stopped = connection.stop();
  release();
  await Promise.all([started, stopped]);
  assert.equal(open, false, 'the socket that opened after the stop was closed');
});

await test('an outbound caller waits out the reconnect window instead of dropping its card', async () => {
  // `connection.channel` is `undefined` for the whole of a keepalive-triggered rebuild — a 1–5 second
  // window — and a caller that only reads the field drops its card there, silently: nothing throws,
  // nothing is recorded. `channelFor` is the one accessor every bridge goes through, so both of its
  // branches are pinned here.
  const { FeishuConnection, channelFor } = await import('../../dist/channels/feishu/client/connection.js');

  // **The real connection must still offer the wait.** If `awaitChannel` were renamed, the fallback
  // below would take over for the real object too and every bridge would silently revert to
  // dropping its work in the window — with every other test still green.
  assert.equal(
    typeof FeishuConnection.prototype.awaitChannel,
    'function',
    'the connection still offers the reconnect wait the bridges rely on',
  );

  const connection = new FeishuConnection({
    config: resolveConfig({ appId: 'cli_x', appSecret: 's', logLevel: 'silent' }),
    log: quietLog,
    handlers: { onMessage() {}, onCardAction() {} },
  });

  // The window itself: no channel, a rebuild under way.
  connection.channel = undefined;
  connection.state = 'connecting';
  const sentinel = { send: async () => ({ messageId: 'om_after_reconnect' }), updateCard: async () => {} };
  const pending = channelFor(connection, 2_000);
  const handBack = setTimeout(() => {
    connection.channel = sentinel;
    connection.state = 'connected';
  }, 220);
  assert.equal(await pending, sentinel, 'it waited for the channel instead of returning undefined');
  clearTimeout(handBack);

  // A connection that offers no wait — a test double, or another implementation: reading the field
  // is the whole of the behaviour available, which is what this code did before waiting existed.
  assert.equal(await channelFor({ channel: sentinel }), sentinel, 'the fallback reads .channel');
  assert.equal(await channelFor(undefined), undefined, 'and a missing connection is not a throw');
});

await test('a runaway answer stops growing once past what the card can show', async () => {
  // The card shows at most ANSWER_MAX_CHARS and every frame carries the whole answer, so text past
  // that point is never rendered — but it used to be accumulated and re-sanitised on every tick, and
  // the full text stayed resident for as long as the card was addressable. Past the cap only the
  // fact that more arrived is kept.
  const { replies, cardkit } = createReplies();
  const { ANSWER_MAX_CHARS } = await import('../../dist/channels/feishu/cards/stream/index.js');
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  const chunk = 'x'.repeat(4_000);
  for (let index = 0; index < 20; index += 1) replies.appendText(KEY, chunk);

  assert.equal(state.answer.length, ANSWER_MAX_CHARS, 'the answer stops at the cap');
  assert.ok(state.answerOverflow > 0, 'and the overflow is counted rather than kept');
  assert.equal(
    state.answer.length + state.answerOverflow,
    4_000 * 20,
    'nothing is silently lost from the accounting',
  );
  // What the reader sees is still the truncated answer with its notice.
  await settle();
  const shown = extractText(cardkit.cardFor(state.cardId)) ?? '';
  assert.ok(shown.includes('已截断') || shown.length > 0, 'the card still renders');
});

await test('a cut answer is completed by a .md file, replied under the card', async () => {
  // **The file is the whole point of the truncation notice.** A 40 KB answer that only exists in the
  // Harness session on another device is not delivered; the `.md` attachment under the card is how it
  // reaches a phone. The notice has been tested for years; that the file is actually sent was not tested
  // at all, and an unwired promise is the exact defect this channel keeps finding in itself.
  const files = [];
  const { replies } = createReplies({}, {
    artifacts: {
      async sendBytes(chatId, file, options) {
        files.push({ chatId, name: file.name, text: file.bytes.toString('utf8'), options });
        return { ok: true, name: file.name };
      },
    },
  });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', text: '帮我写个长分析' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  const chunk = 'x'.repeat(4_000);
  for (let index = 0; index < 20; index += 1) replies.appendText(KEY, chunk);
  await settle();
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  assert.equal(files.length, 1, 'exactly one file, on a turn whose answer really was cut');
  assert.match(files[0].name, /\.md$/, 'a markdown file, named for the moment it was sent');
  assert.equal(files[0].text.length, 80_000, 'carrying the whole answer, not the part the card showed');
  assert.ok(files[0].options.replyTo, 'anchored under the card it completes, not loose in the chat');
});

await test('a file that could not be sent is reported to the reader, not left as a promise', async () => {
  // The card ends with 「完整内容随后以文件发出」. When the upload is refused, that sentence is the only
  // thing left standing — the reader waits for a file that is never coming, and nothing anywhere says so.
  // Both audiences get told: the chat in one line, the trail as a **failure** (so `/doctor`'s 最近异常
  // row shows it, whether or not diagnostics is switched on).
  const notes = [];
  const failures = [];
  const connection = {
    channel: {
      rawClient: {},
      async send(chatId, payload) {
        notes.push({ chatId, ...payload });
      },
    },
  };
  const trail = { record() {}, recordAlways() {}, recordFailure: (event, detail) => failures.push({ event, detail }) };

  /** One cut turn through one artifacts answer, returning what the reader was told. */
  const turn = async (artifacts) => {
    const { replies } = createReplies({}, { trail, connection, ...(artifacts ? { artifacts } : {}) });
    replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', text: '帮我写个长分析' });
    replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
    const chunk = 'x'.repeat(4_000);
    for (let index = 0; index < 20; index += 1) replies.appendText(KEY, chunk);
    await settle();
    replies.finalize(KEY, { reason: 'completed' });
    await settle();
  };

  await turn({ async sendBytes() { return { ok: false, why: '文件太大' }; } });

  // And the same honesty when there is no sender at all — a deployment fact, not a network one.
  await turn(undefined);

  assert.equal(notes.length, 2, 'each failed delivery is reported once, in the chat');
  assert.match(notes[0].markdown, /没能作为文件发出/, 'told in the terms the card already used');
  assert.match(notes[0].markdown, /文件太大/, 'with the API’s own reason');
  assert.match(notes[1].markdown, /没有配置文件发送/, 'and a deployment with no sender says that instead');
  assert.deepEqual(
    failures.map((entry) => entry.event),
    ['answer.file-failed', 'answer.file-failed'],
    'both are failures, not notes — `/doctor` reads failures',
  );
});

await test('a disconnected channel does not spin the event loop', async () => {
  // The retry is "stay dirty and try again on the next tick", which is right — but a tick that never
  // counts as an attempt recomputes a zero delay, and the pair then runs at setTimeout(0) rate for as
  // long as the connection is down. Measured before the fix: ~780 wakeups a second, per live card.
  let readyChecks = 0;
  const state = {
    conversationKey: KEY,
    chatId: KEY,
    cardId: 'card_1',
    finished: false,
    dirty: false,
    writeInFlight: false,
    lastPushAt: 0,
    pushed: {},
    answer: 'x',
    tools: [],
    todos: [],
    interactions: [],
    degradations: [],
    sequence: 0,
  };
  const replies = new ReplyManager({
    config: resolveConfig({}),
    log: quietLog,
    connection: { channel: {} },
    router: {},
    cardkit: {
      get ready() {
        readyChecks += 1;
        return false;
      },
      async batchUpdate() {},
    },
  });
  replies.active.set(KEY, state);
  replies.dirty(state);
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (state.pushTimer) clearTimeout(state.pushTimer);
  assert.ok(readyChecks < 30, `at most a few attempts in 300ms, saw ${readyChecks}`);
});

await test('deltas arriving in a slow write respect the backoff it receives', async () => {
  const { arm, dirty, write } = await import('../../dist/channels/feishu/bridge/reply/coalescer.js');
  const state = { cardId: 'card', answer: 'x', lastPushAt: 0 };
  const inFlight = Promise.withResolvers();
  const manager = {
    pushIntervalMs: 10,
    cardkit: { ready: true },
    async push() {
      await inFlight.promise;
      state.pushBackoffMs = 300;
      state.dirty = true;
      arm(manager, state);
    },
  };
  const first = write(manager, state);
  try {
    dirty(manager, state);
    assert.equal(state.pushTimer, undefined, 'the next frame waits for the in-flight write outcome');
    inFlight.resolve();
    await first;
    const scheduledRetry = state.pushTimer;
    assert.ok(scheduledRetry, 'a retry is scheduled once the write finishes');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(state.pushTimer, scheduledRetry, 'new data cannot bypass the retry delay');
  } finally {
    inFlight.resolve();
    await first;
    clearTimeout(state.pushTimer);
  }
});

await test('a refused card slows its retries down, and the first accepted write puts them back', async () => {
  // **The frame cadence is driven by content, and content does not know the API is refusing.** Every
  // delta arms a write 100 ms out, so while a card is being refused the channel kept making ten HTTP
  // attempts a second at the very endpoint that was refusing it: against a frequency limit
  // (`99991400`) each refusal counted towards the limit that caused it, and against a network that was
  // timing out it was a fresh doomed request every tick. Measured before this: **30 attempts in 3 s**
  // at the production cadence, for a rate limit, a 500 and an `ETIMEDOUT` alike.
  //
  // The three classes are exercised through one signature here (the generic refusal, which is what a
  // 99991400 looks like) because the schedule is shared; the point of the test is the shape — fewer
  // attempts while refused, and no lingering delay once one gets through.
  const { replies, cardkit } = createReplies({}, { cadence: { push: 100, heartbeat: 1_000 } });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const state = replies.active.get(KEY);
  assert.ok(state?.cardId, 'the card opened before the refusals started');

  cardkit.fail.batch = 'code 99991400 · frequency limit';
  cardkit.fail.element = 'code 99991400 · frequency limit';
  const refusedFrom = cardkit.batchCalls.length + cardkit.elementWrites.length;
  const started = Date.now();
  while (Date.now() - started < 1_200) {
    replies.appendText(KEY, '还在继续生成的一段文字。');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const refused = cardkit.batchCalls.length + cardkit.elementWrites.length - refusedFrom;
  // Cleared the way `drain` clears it — the timer *and* the handle. Leaving the dead handle behind
  // makes every later `arm` return early, which is how the first version of this test proved nothing.
  clearTimeout(state.pushTimer);
  state.pushTimer = undefined;
  assert.ok(
    refused <= 7,
    `a refused card must back off, not retry per frame: ${refused} attempts in 1.2 s`,
  );
  // The delay grows from the cadence rather than settling at some fixed polite interval. The exact
  // step depends on how many attempts fit the window (the schedule doubles *after* each one), so what
  // is asserted is the shape: it has moved well past the 100 ms cadence.
  assert.ok(state.pushBackoffMs > 100, `the delay is growing, saw ${state.pushBackoffMs} ms`);

  // The outage ends. **The pending backoff is dropped the way `drain` drops it** rather than waited
  // out: what is under test here is that the first write after a recovery lands and clears the
  // schedule, not that a timer fires — and the ceiling above is what pins the delay's length.
  cardkit.fail.batch = undefined;
  cardkit.fail.element = undefined;
  const beforeRecovery = cardkit.batchCalls.length + cardkit.elementWrites.length;
  replies.appendText(KEY, '恢复之后的一段文字。');
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.ok(
    cardkit.batchCalls.length + cardkit.elementWrites.length > beforeRecovery,
    'the frame lands once the API accepts again',
  );
  assert.equal(state.pushBackoffMs, 0, 'and the cadence is back to normal');
});

await test('a disconnected channel skips the write instead of failing on every tick', async () => {
  // The log filled with `card update failed {"error":"Feishu 连接尚未就绪"}` — one per pump tick. A write
  // that never reaches the API inserted nothing either, so the bookkeeping has to be undone or every
  // later frame patches an element that does not exist.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const before = cardkit.batchCalls.length;
  cardkit.ready = false;
  const warnings = [];
  const originalWarn = replies.log.warn;
  replies.log.warn = (message, detail) => warnings.push({ message, detail });

  replies.appendText(KEY, '断线期间的正文');
  await settle();
  replies.log.warn = originalWarn;

  assert.equal(cardkit.batchCalls.length, before, 'nothing was attempted against the API');
  assert.deepEqual(warnings, [], 'and nothing was reported as a card failure');

  // Reconnecting resumes with the newest content, because every frame is the full text anyway.
  cardkit.ready = true;
  replies.appendText(KEY, '，恢复后继续。');
  await settle();
  assert.ok(cardkit.batchCalls.length > before, 'the next tick after reconnect writes');
  const answer = elementOf(cardkit.cardFor(), stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(answer.includes('断线期间的正文'), 'and carries what arrived while it was down');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('a Feishu business error names itself instead of a missing field', async () => {
  // Feishu answers HTTP 200 with a non-zero `code` for most failures. Reading `data.card_id` off that
  // yields undefined, and reporting *that* throws away the only thing that says why — which is how a
  // permission failure arrived as "cardkit.card.create returned no card_id".
  const { checked, CardKitClient } = await import('../../dist/channels/feishu/client/cardkit.js');
  assert.equal(checked({ code: 0, data: { card_id: 'x' } }).data.card_id, 'x', 'a success passes through');

  let error;
  try {
    checked({ code: 99991672, msg: 'no permission: cardkit:card:write' }, '创建卡片');
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error, 'a business failure throws');
  assert.equal(error.code, 99991672, 'the code survives');
  assert.ok(error.message.includes('cardkit:card:write'), `and Feishu's own words: ${error.message}`);
  assert.ok(error.message.includes('创建卡片'), 'named by what the channel was doing');

  // The card-create path reports the real reason rather than "no card_id".
  const client = new CardKitClient({
    log: quietLog,
    getChannel: () => ({
      rawClient: {
        cardkit: { v1: { card: { async create() { return { code: 99991672, msg: 'no permission: cardkit' }; } } } },
      },
    }),
  });
  await assert.rejects(
    () => client.createEntity({ schema: '2.0', body: { elements: [] } }),
    (thrown) => /no permission: cardkit/.test(thrown.message),
  );
});

await test('the card probe reports what the channel would actually hit', async () => {
  const { CardKitClient } = await import('../../dist/channels/feishu/client/cardkit.js');
  let sent;
  const client = new CardKitClient({
    log: quietLog,
    getChannel: () => ({
      rawClient: {
        cardkit: {
          v1: {
            card: {
              async create(payload) {
                sent = payload;
                return { code: 0, data: { card_id: 'card_probe' } };
              },
            },
          },
        },
      },
    }),
  });
  assert.equal(await client.probe(), 'card_probe', 'the probe returns the id');
  // It must be a real card create, not an approximation: a probe on a different path answers a
  // different question than the one that matters.
  const body = JSON.parse(sent.data.data);
  assert.equal(sent.data.type, 'card_json');
  assert.equal(body.schema, '2.0');
  assert.ok(Array.isArray(body.body.elements), 'and a legal card body');
});

await test('a finished reply offers one-tap send buttons for deliverable files', async () => {
  const { deliverableFiles } = await import('../../dist/channels/feishu/bridge/reply/tail.js');
  const picked = deliverableFiles(
    {
      files: [
        { path: 'lib/bridge/reply/index.js' },
        { path: 'package.json', added: 2, deleted: 2 },
        { path: 'scripts/api-baseline.json', added: 5, deleted: 0 },
        { path: 'docs/goal-strip-study.html', added: 0, deleted: 850 },
        { path: 'docs/removed.md', removed: true },
        { path: '/repo/docs/report.md' },
        { path: 'exports/summary.csv' },
        { path: 'charts/plot.png' },
        { path: 'dist/bundle.zip' },
        { path: 'extra/ignored.pdf' },
      ],
    },
    new Set(['charts/plot.png']),
    '/repo',
  );
  assert.deepEqual(
    picked,
    ['docs/report.md', 'exports/summary.csv', 'dist/bundle.zip'],
    'delivers non-code artifacts, excludes json/deleted files, skips inline-sent images, and caps at three chips',
  );

  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.setChanges(KEY, {
    files: [{ path: 'docs/report.md', added: 20, deleted: 0 }, { path: 'src/index.js', added: 5, deleted: 1 }],
    total: 2,
  });
  replies.appendText(KEY, '报告已生成。');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const card = cardkit.cardFor();
  assertCardIsLegal(card, 'artifact-chips');
  const row = elementOf(card, 'reply_artifacts');
  assert.ok(row, 'the artifact button row is on the finished card');
  assert.equal(row.columns.length, 1, 'only the deliverable file gets a chip');
  const btn = row.columns[0].elements[0];
  assert.equal(btn.text.content, '发送 report.md');
});

await test('silent-dead websocket (OPEN but no pong) triggers active liveness forceReconnect', async () => {
  const { EventEmitter } = await import('node:events');
  const { FeishuConnection } = await import('../../dist/channels/feishu/client/connection.js');

  let capturedOptions;
  let forceReconnects = 0;
  let pingsSent = 0;
  let networkReachable = true;

  const createSocket = () => {
    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.ping = () => {
      pingsSent += 1;
    };
    return ws;
  };

  let activeSocket = createSocket();
  const channel = {
    on() {},
    onRawEvent() {},
    async connect() {},
    async disconnect() {},
    botIdentity: { name: 'bot' },
    rawWsClient: {
      wsConfig: {
        getWS: () => 42,
        getWSInstance: () => activeSocket,
      },
      sendMessage() {
        pingsSent += 1;
      },
    },
    async forceReconnect() {
      forceReconnects += 1;
      activeSocket = createSocket();
    },
  };

  const connection = new FeishuConnection({
    config: resolveConfig({ appId: 'cli_x', appSecret: 's', logLevel: 'silent' }),
    log: quietLog,
    handlers: { onMessage() {}, onCardAction() {} },
    channelFactory: (opts) => {
      capturedOptions = opts;
      return channel;
    },
    liveness: {
      checkIntervalMs: 25,
      idleThresholdMs: 30,
      pongTimeoutMs: 40,
      httpProbe: async () => networkReachable,
    },
  });

  await connection.start();
  assert.equal(capturedOptions.wsConfig?.pingTimeout, 10, 'enables SDK pong watchdog');
  assert.equal(capturedOptions.handshakeTimeoutMs, 15_000, 'sets handshake timeout');
  assert.equal(connection.state, 'connected');

  // When network is unreachable, silent pong timeout does not thrash forceReconnect.
  networkReachable = false;
  await new Promise((r) => setTimeout(r, 110));
  assert.ok(pingsSent >= 1, 'sent active ping after idle threshold');
  assert.equal(forceReconnects, 0, 'does not forceReconnect while network is unreachable');

  // Once network is reachable and socket still ignores pings, forceReconnect heals it.
  networkReachable = true;
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(forceReconnects >= 1, 'forces reconnect on silent-dead OPEN socket');
  assert.equal(connection.state, 'connected', 'returns to connected after forceReconnect');

  // If the new socket answers with a pong/message frame, it is not force-reconnected again.
  const countAfterHeal = forceReconnects;
  const keepAliveTimer = setInterval(() => {
    activeSocket.emit('pong');
  }, 15);
  await new Promise((r) => setTimeout(r, 100));
  clearInterval(keepAliveTimer);
  assert.equal(forceReconnects, countAfterHeal, 'healthy socket answering pong stays connected');

  await connection.stop();
});


await test('in a group, a resolved @姓名 is the name on the card and one bare-@ reply under the card (bouncing back to bot askers)', async () => {
  const sends = [];
  const roster = new Map([
    ['张三', 'ou_zhang'],
    ['李四', 'ou_li'],
    ['提问人', 'ou_human_asker'],
    ['多啦C梦', 'ou_peer_bot'],
  ]);
  const namesById = new Map([...roster.entries()].map(([name, id]) => [id, name]));
  const connection = {
    channel: {
      rawClient: {},
      botIdentity: { openId: 'ou_bot' },
      async send(to, input, options) {
        sends.push({ to, input, options });
        return { messageId: `om_ping_${sends.length}` };
      },
    },
    memberIdByName: (chatId, name) => (chatId === KEY ? roster.get(name) : undefined),
    memberNameById: (chatId, id) => (chatId === KEY ? namesById.get(id) : undefined),
  };
  const { replies, cardkit } = createReplies({}, { connection });
  replies.noteTrigger(KEY, {
    chatId: KEY,
    messageId: 'om_in',
    chatType: 'group',
    senderId: 'ou_human_asker',
    senderIsBot: false,
    text: '谁来看',
  });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '请 @张三 和 @提问人 看一下，@王五 不在群里，邮件 a@张三.com，代码 `@李四` 不动。');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const answer = elementOf(cardkit.cardFor(), stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(answer.includes('请 张三 和 提问人 看一下'), answer);
  assert.equal(answer.includes('请 @张三'), false, 'a resolved name is not an @ on the card');
  assert.equal(answer.includes('@提问人'), false, 'a resolved name is not an @ on the card');
  assert.ok(!answer.includes('<at'), 'card never embeds <at id=...> markup (no duplicate events or quote-preview raw XML)');
  assert.ok(answer.includes('@王五'), 'an unknown name stays as typed');
  assert.ok(answer.includes('a@张三.com'), 'an address is not a mention');
  assert.ok(answer.includes('`@李四`'), 'inline code is left alone');
  const pings = sends.filter((s) => s.options?.mentions?.length);
  assert.equal(pings.length, 1, 'one text mention under the card');
  assert.equal(pings[0].input.text, '上面有内容需要你看一下', 'the notice under the @, quoting the card');
  assert.deepEqual(
    pings[0].options.mentions,
    [
      { openId: 'ou_zhang', name: '张三' },
      { openId: 'ou_human_asker', name: '提问人' },
    ],
    'the asker is paged when the answer @-mentions them',
  );
  assert.equal(pings[0].options.replyTo, cardkit.sent[0]?.messageId ?? pings[0].options.replyTo, 'under the card');

  // When the asker is a peer bot (`senderIsBot: true`), `@多啦C梦` MUST still emit the bare-@ reply so Bot A ↔ Bot B relays bounce back.
  sends.length = 0;
  replies.noteTrigger(KEY, {
    chatId: KEY,
    messageId: 'om_bot_in',
    chatType: 'group',
    senderId: 'ou_peer_bot',
    senderIsBot: true,
    text: '',
  });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '@多啦C梦 场景三已修好，请复测。');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const botBouncePings = sends.filter((s) => s.options?.mentions?.length);
  assert.equal(botBouncePings.length, 1, 'bot asker is paged back when explicitly @-mentioned');
  assert.equal(botBouncePings[0].input.text, '场景三已修好，请复测。', 'a line addressed to someone carries its own request');
  assert.deepEqual(botBouncePings[0].options.mentions, [{ openId: 'ou_peer_bot', name: '多啦C梦' }]);
});

await test('a plain reply @-mentions with a text message, not an at tag painted into the post', async () => {
  const sends = [];
  const roster = new Map([['张三', 'ou_zhang']]);
  const connection = {
    channel: {
      rawClient: {},
      botIdentity: { openId: 'ou_bot' },
      async send(to, input, options) {
        sends.push({ to, input, options });
        return { messageId: `om_plain_${sends.length}` };
      },
    },
    memberIdByName: (chatId, name) => (chatId === KEY ? roster.get(name) : undefined),
    memberNameById: () => '张三',
  };
  const { replies } = createReplies({ streaming: false }, { connection });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', senderId: 'ou_asker', text: '谁来看' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '请 @张三 看一下，邮件 a@张三.com');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const body = sends.find((s) => s.input?.markdown);
  assert.ok(body, 'the answer goes out as one plain message');
  assert.equal(body.options?.resolveMentionsInText, undefined, 'the post must not rewrite @ into a painted name');
  assert.ok(body.input.markdown.includes('@张三'), body.input.markdown);
  assert.ok(!body.input.markdown.includes('<at'), 'the post body has no mention markup');
  const pings = sends.filter((s) => s.options?.mentions?.length);
  assert.equal(pings.length, 1);
  assert.equal(pings[0].input.text, '上面有内容需要你看一下');
  assert.deepEqual(pings[0].options.mentions, [{ openId: 'ou_zhang', name: '张三' }]);
  assert.equal(pings[0].options.replyTo, 'om_plain_1');
});

await test('a missed @姓名 is resolved after one fresh roster read, and extra people spill into another reply', async () => {
  const sends = [];
  let fresh = false;
  const forces = [];
  const roster = new Map([['张三', 'ou_zhang']]);
  for (let i = 0; i < 20; i += 1) roster.set(`成员${i}`, `ou_m${i}`);
  const connection = {
    channel: {
      rawClient: {},
      botIdentity: { openId: 'ou_bot' },
      async send(to, input, options) {
        sends.push({ to, input, options });
        return { messageId: `om_batch_${sends.length}` };
      },
    },
    async ensureMentionRoster(_chatId, force = false) {
      forces.push(Boolean(force));
      if (force) fresh = true;
    },
    memberIdByName: (chatId, name) => {
      if (chatId !== KEY) return undefined;
      if (name === '张三' && !fresh) return undefined;
      return roster.get(name);
    },
    memberNameById: (_chatId, id) => {
      for (const [name, openId] of roster) if (openId === id) return name;
      return '';
    },
  };
  const warnings = [];
  const { replies } = createReplies({ streaming: false }, { connection });
  replies.log.warn = (message, fields) => warnings.push({ message, fields });
  replies.mentionPingRetryMs = 0;
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', senderId: 'ou_asker', text: 'x' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  const names = ['张三', ...Array.from({ length: 20 }, (_, i) => `成员${i}`)];
  replies.appendText(KEY, `${names.map((name) => `@${name}`).join(' ')} @王五`);
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  assert.deepEqual(forces, [false, true], 'a miss refreshes the roster once');
  const pings = sends.filter((s) => s.options?.mentions?.length);
  assert.equal(pings.length, 2, '21 people take two text mentions');
  assert.equal(pings[0].options.mentions.length, 20);
  assert.equal(pings[1].options.mentions.length, 1);
  assert.equal(pings[0].options.mentions[0].openId, 'ou_zhang', '张三 resolves on the fresh read');
  assert.equal(pings.every((ping) => ping.input.text === '上面有内容需要你看一下'), true, 'a line of names only carries the plain notice');
  assert.equal(pings.some((ping) => ping.options.mentions.some((m) => m.name === '王五')), false);
  assert.ok(warnings.some((warning) => warning.fields?.names?.includes('王五')));
});

await test('a mention notice is sent again when the first attempt fails', async () => {
  let attempts = 0;
  const connection = {
    channel: {
      rawClient: {},
      botIdentity: { openId: 'ou_bot' },
      async send(_to, input) {
        if (input?.text === '看一下') {
          attempts += 1;
          if (attempts === 1) throw new Error('timeout');
        }
        return { messageId: 'om_retry' };
      },
    },
    memberIdByName: () => 'ou_zhang',
    memberNameById: () => '张三',
  };
  const { replies } = createReplies({ streaming: false }, { connection });
  replies.mentionPingRetryMs = 0;
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'group', senderId: 'ou_asker', text: 'x' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '@张三 看一下');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.equal(attempts, 2, 'one retry after the first send fails');
});

await test('in a direct chat, or with the switch off, @姓名 stays plain text', async () => {
  for (const [config, chatType] of [[{}, 'p2p'], [{ groupMentions: false }, 'group']]) {
    const sends = [];
    const connection = {
      channel: { rawClient: {}, async send(...args) { sends.push(args); return {}; } },
      memberIdByName: () => 'ou_zhang',
    };
    const { replies, cardkit } = createReplies(config, { connection });
    replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType, text: 'x' });
    replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
    await settle();
    replies.appendText(KEY, '请 @张三 看一下');
    replies.finalize(KEY, { reason: 'completed' });
    await settle();
    const answer = elementOf(cardkit.cardFor(), stream.ANSWER_ELEMENT_ID)?.content ?? '';
    assert.ok(!answer.includes('<at'), `${chatType}/${JSON.stringify(config)}: ${answer}`);
    assert.equal(sends.length, 0, 'nobody is paged');
  }
});
