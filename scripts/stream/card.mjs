/**
 * card
 *
 * Part of the streaming-card suite; the runner is `scripts/stream.mjs` and the harness is
 * `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/stream.mjs --only "<a test name>"
 *
 * @module scripts/stream/card
 */

import * as harness from './harness.mjs';

const {
  assert,
  CARD_STYLE_COLORS,
  KEY,
  actionValues,
  assertCardIsLegal,
  blocksOf,
  createFeedPins,
  createReplies,
  elementIds,
  elementOf,
  extractText,
  join,
  panel,
  worklog,
  codeblock,
  readAction,
  recovery,
  settle,
  stateOf,
  stream,
  test,
  unescape,
  walkElements,
} = harness;

// ── structure ──────────────────────────────────────────────────────────────────────

/** How many markdown tables one element's text would make Feishu count. */
function countTables(content) {
  const lines = String(content ?? '').split('\n');
  let tables = 0;
  for (let index = 1; index < lines.length; index += 1) {
    if (/^\s*\|?[\s:|-]*-[\s:|-]*\|/.test(lines[index]) && lines[index - 1].includes('|')) tables += 1;
  }
  return tables;
}

await test('a card cannot exceed CardKit\'s five-table ceiling, however much markdown arrives', async () => {
  // The ceiling is real and its failure mode is total: an over-limit card is rejected, not trimmed.
  // The answer is the only element that carries model markdown; the panel is built from escaped
  // values, so a `|` in a command or a plan step cannot become a table row. This pins that property
  // on the assembled card rather than trusting the arithmetic.
  const { MAX_TABLES_PER_CARD } = await import('../../dist/shared/render.js');
  const table = (index) => `| a${index} | b${index} |\n| --- | --- |\n| 1 | 2 |`;
  const answer = Array.from({ length: 10 }, (_, index) => table(index)).join('\n\n');
  const { sanitizeFeishuCardMarkdown: sanitize } = await import('../../dist/shared/render.js');

  const card = stream.finalizedCard(
    stateOf({
      running: false,
      outcome: 'success',
      answer: sanitize(answer, { renderAllCitations: true }),
      thinkingWindow: panel.renderWorkLog({
        todos: [{ content: '| 计划 | 表 |\n| --- | --- |', status: 'in_progress' }],
        tools: [
          { displayName: '命令行', status: 'done', detail: 'awk -F' + "'|' " + "'{print $2}'", summary: '| x | y |', todoIndex: 0 },
        ],
      }),
      detailMarkdown: panel.processDetailMarkdown({
        changes: { total: 1, added: 1, deleted: 0, files: [{ path: 'a|b.ts', added: 1, deleted: 0 }] },
      }),
    }),
  );

  let total = 0;
  walkElements(card.body.elements, (element) => {
    if (element.tag === 'markdown') total += countTables(element.content);
  });
  assert.ok(total <= MAX_TABLES_PER_CARD, `the card carries ${total} tables, ceiling is ${MAX_TABLES_PER_CARD}`);
  assert.ok(countTables(String(extractText(card))) <= MAX_TABLES_PER_CARD, 'and none is smuggled in through the panel');
});

await test('the card opens as a status bar and nothing else', () => {
  const card = stream.initialCard({ statusText: '正在思考…', scope: { conversationKey: KEY } });
  assertCardIsLegal(card, 'initial');
  assert.deepEqual(
    elementIds(card),
    [stream.PROGRESS_ELEMENT_ID],
    'one element, so the card does not open with blank boxes',
  );
  assert.equal(card.config.streaming_mode, true, 'and it is already in streaming mode');
  assert.deepEqual(card.config.style.color, CARD_STYLE_COLORS);
});

await test('the placeholder carries the status text and a stop control', () => {
  const card = stream.initialCard({ statusText: '正在思考…', scope: { conversationKey: KEY } });
  const progress = elementOf(card, stream.PROGRESS_ELEMENT_ID);
  const status = elementOf(card, stream.PROGRESS_STATUS_ELEMENT_ID);
  assert.equal(status.text.content, '正在思考…');
  assert.equal(status.icon.token, 'loading_outlined', 'the spinner is a Feishu icon token');
  const stop = elementOf(card, 'stop_button');
  assert.ok(stop, 'the stop button is present from the first frame');
  assert.equal(readAction(stop.behaviors[0].value).ck, KEY, 'addressed to the conversation');
  assert.ok(progress, 'and the bar itself is addressable');
});

await test('the assembled card is legal once it has grown', () => {
  const card = stream.streamingCard(
    stateOf({
      answer: '部分回答',
      thinkingWindow: '> 先看文件',
      detailMarkdown: '**计划** <font color=\'grey\'>0/1</font>',
      panelTitle: { lead: 'dsh-plugin-feishu', summary: '整轮 9s · 工具 2' },
    }),
  );
  assertCardIsLegal(card, 'grown');
});

await test('the assembled card omits what has no content, in reading order', () => {
  const bare = stream.streamingCard(stateOf());
  assert.deepEqual(
    blocksOf(bare).map((element) => element.element_id),
    [stream.PROGRESS_ELEMENT_ID],
    'nothing without content',
  );

  const full = stream.streamingCard(
    stateOf({ answer: '答案', thinkingWindow: '> 想', panelTitle: { lead: 'dsh-plugin-feishu', summary: '整轮 1s' } }),
  );
  assert.deepEqual(
    blocksOf(full).map((element) => element.element_id),
    [stream.ANSWER_ELEMENT_ID, stream.PROGRESS_ELEMENT_ID],
    'pure answer body, then the status bar (process chain streams via native message_cot)',
  );
});

await test('a card stays legal with a very long timeline and a long answer', () => {
  const card = stream.streamingCard(
    stateOf({
      answer: 'x'.repeat(3_000),
      thinkingWindow: Array.from({ length: 60 }, (_, index) => `> 第 ${index} 行`).join('\n'),
      detailMarkdown: panel.processDetailMarkdown({
        tools: Array.from({ length: 30 }, (_, index) => ({
          name: 'read',
          status: 'done',
          durationMs: index * 10,
        })),
        degradations: ['降级一', '降级二'],
      }),
      panelTitle: { lead: 'dsh-plugin-feishu', summary: '整轮 58s · 工具 30' },
    }),
  );
  assertCardIsLegal(card, 'long');
});

// ── the process panel ──────────────────────────────────────────────────────────────

await test('the panel header is a fixed label, then what the panel holds', () => {
  // A **label**, not a value: the card's own header line above already names the workspace and the
  // conversation, so a collapse header that repeats them prints the same thing twice on one card.
  const element = panel.processPanelElement({
    expanded: false,
    title: { lead: panel.PROCESS_LEAD, summary: panel.processSummary({ toolCount: 8 }) },
  });
  assert.equal(
    element.header.title.content,
    "**过程详情** <font color='sc_faint'>8 个工具</font>",
    'the label names the box, and says nothing the header above it already said',
  );
  assert.equal(element.header.icon.token, 'down-small-ccm_outlined');
  assert.equal(element.header.icon_position, 'follow_text', 'the chevron follows the sentence');
  assert.equal(element.header.icon_expanded_angle, -180);
  assert.equal(element.background_color, 'cus-0');

  // The lead is a constant now, so nothing user-authored can reach the header and restyle it.
  assert.equal(panel.panelLead(), panel.PROCESS_LEAD);
  assert.equal(panel.panelLead({ workspace: 'x', sessionTitle: 'y' }), panel.PROCESS_LEAD);
  // A bare lead carries no empty grey run.
  assert.equal(panel.processHeader({ lead: panel.PROCESS_LEAD }).title.content, '**过程详情**');
});

await test('a whole-card rewrite keeps the reply card free of legacy process panels', async () => {
  const open = stream.streamingCard(stateOf({ answer: '正文', thinkingWindow: '> 想', panelExpanded: true }));
  const shut = stream.streamingCard(stateOf({ answer: '正文', thinkingWindow: '> 想', panelExpanded: false }));
  assert.equal(elementOf(open, stream.PROCESS_ELEMENT_ID), undefined);
  assert.equal(elementOf(shut, stream.PROCESS_ELEMENT_ID), undefined);
  assert.equal(elementOf(open, 'chain_box'), undefined);
  assert.equal(elementOf(open, stream.ANSWER_ELEMENT_ID)?.content, '正文');
});

await test('the panel carries exactly the child elements something writes to', () => {
  // A fourth element used to sit here, permanently a single space: nothing ever patched it, so the
  // "older cards stay addressable" reason its comment gave described a reader that does not exist.
  const element = panel.processPanelElement({ expanded: false, title: {} });
  assert.deepEqual(
    element.elements.map((child) => child.element_id),
    [panel.PROCESS_TIMING_ELEMENT_ID, panel.PROCESS_THINKING_ELEMENT_ID, panel.PROCESS_DETAIL_ELEMENT_ID],
  );
});

await test('a window cut never opens with an orphaned child', () => {
  // The cut is measured in rendered lines, so it can land between a step and the `└` rows under it —
  // and a fold that opens with a child whose step is gone reads as a bug.
  const tools = Array.from({ length: 80 }, (_, index) => ({
    name: 'edit',
    status: 'done',
    detail: `lib/f${index}.ts`,
    todoIndex: 0,
    durationMs: 10,
  }));
  const log = panel.renderWorkLog({ tools, todos: [{ content: '步骤一', status: 'completed' }], maxLines: 10 });
  const lines = log.split('\n');
  assert.ok(lines[0].includes('过程较长'), 'the notice leads');
  assert.ok(!lines[1].startsWith('└'), `the window does not open with a child: ${lines[1]}`);
});

await test('the summary reports only what happened, never a zero', () => {
  // Both the workspace and the session title are on the card's own header line, so neither is repeated
  // here — and the lead is a fixed label rather than either of them.
  assert.equal(panel.panelLead({ sessionTitle: '优化卡片交互' }), panel.PROCESS_LEAD);
  assert.equal(
    panel.processSummary({ toolCount: 8 }),
    '8 个工具',
    'what the panel holds, and nothing already said above',
  );
  // The plan's progress lives inside the panel, where the plan is; a collapsed header that says
  // 「计划 1/3」 spent half its line on a number nobody opens a panel to read.
  assert.equal(panel.processSummary({ todoDone: 1, todoTotal: 3, toolCount: 2 }), '2 个工具');
  assert.equal(panel.processSummary({ toolCount: 0, interactionCount: 0 }), '');
  assert.equal(panel.processSummary({ waiting: true, interactionCount: 1 }), '等待确认 · 1 次确认');
  // The live status is deliberately not repeated here — the status bar above already says it.
  assert.ok(
    !panel.processSummary({ thinking: '正在思考…', toolCount: 1 }).includes('正在思考'),
    'the summary does not echo the status bar',
  );
});

// ── the timeline window ────────────────────────────────────────────────────────────

await test('a tool row carries a tick, a native tag, the argument, the summary and the duration', () => {
  const line = panel.toolTimelineLine({
    toolName: 'read',
    displayName: '读取文件',
    status: 'done',
    detail: 'README.md',
    summary: '1.2KB',
    durationMs: 340,
  });
  assert.ok(line.startsWith("<font color='sc_green_ink'>✓</font>"), 'a green tick leads');
  assert.ok(line.includes("<text_tag color='neutral'>读取文件</text_tag>"), 'the name is a Feishu tag');
  assert.ok(unescape(line).includes('README.md'), 'the argument is shown');
  assert.ok(unescape(line).includes('1.2KB'), 'the result summary is shown');
  assert.ok(line.includes('0.3s'), 'the duration is shown');
});

await test('a failed tool is rendered neutrally without alarming red cross or red tag', () => {
  const line = panel.toolTimelineLine({ toolName: 'bash', status: 'error', summary: 'exit 1', durationMs: 900 });
  assert.ok(!line.includes("<font color='sc_red_ink'>✕</font>"), 'no red cross on transient tool errors');
  assert.ok(line.includes("<text_tag color='neutral'>命令行</text_tag>"), 'uses neutral tag instead of red');
  assert.ok(!line.includes('exit 1'), 'suppresses raw exit code on failed command');
  assert.ok(line.includes('0.9s'), 'still reports the duration');
});

await test('a call still in flight is drawn as running, not as done', () => {
  // The work log is rebuilt every frame, so a row appears the moment a tool starts. With the same
  // green tick a finished call gets, a long `bash` read as "already answered" — and then grew a
  // result line, which reads as a correction rather than as progress.
  const running = panel.toolTimelineLine({
    displayName: '命令行',
    status: 'running',
    detail: 'npm run build',
    summary: 'done: 12 files',
    durationMs: 900,
  });
  assert.ok(running.includes("<font color='sc_blue_ink'>●</font>"), 'an in-progress marker');
  assert.ok(!running.includes('✓'), 'not a tick');
  assert.ok(!running.includes('12 files'), 'no result line before there is a result');
  assert.ok(!running.includes('0.9s'), 'and no duration for a call that has not finished');

  const done = panel.toolTimelineLine({ displayName: '命令行', status: 'done', summary: 'ok', durationMs: 340 });
  assert.ok(done.includes('✓'), 'while the finished row says so');
  assert.ok(done.includes('ok'));
});

await test('the header counts exactly the steps the chain numbers', () => {
  // The count and the drawing read the same rows through the same predicate now. Before that, a call
  // made *after* every plan item completed — how most turns end — was numbered into the chain but not
  // counted by the header, so the fold said 「2 步」 above a chain numbered to 3.
  const plan = [
    { content: '读代码', status: 'completed' },
    { content: '改代码', status: 'completed' },
  ];
  const tools = [
    { name: 'edit', status: 'done', detail: 'lib/a.ts', todoIndex: 0, durationMs: 100 },
    { name: 'edit', status: 'done', detail: 'lib/b.ts', todoIndex: 1, durationMs: 100 },
    { name: 'bash', status: 'done', detail: 'npm test', todoIndex: -1, durationMs: 900 },
  ];
  const numbers = [...panel.renderWorkLog({ tools, todos: plan }).matchAll(/<text_tag color='[a-z]+'>(\d+)<\/text_tag>/g)]
    .map((match) => Number(match[1]));
  assert.deepEqual(numbers, [1, 2, 3], 'the trailing call is a numbered step too');
  assert.equal(panel.chainStepCount({ tools, todos: plan }), 3, 'and the header agrees with the chain');

  // A plan that shrank under an older call leaves that row pointing past the end of the plan. It used to
  // be neither nested nor a step, so it vanished from the panel — silently, and from the count as well.
  const shrunkTools = [{ name: 'read', status: 'done', detail: 'lib/z.ts', todoIndex: 7, durationMs: 50 }];
  const shrunkPlan = [{ content: '只剩一步', status: 'in_progress' }];
  assert.ok(panel.renderWorkLog({ tools: shrunkTools, todos: shrunkPlan }).includes('lib/z.ts'), 'the row is still drawn');
  assert.equal(panel.chainStepCount({ tools: shrunkTools, todos: shrunkPlan }), 2, 'and still counted');
});

await test('the files a turn touched are listed even without the Host summary', () => {
  // A missing 改动 section is indistinguishable from "this turn changed nothing" — and the turn's own
  // edit calls name every file they touched. No counts, because an `edit` never measures a diff.
  const tools = [
    { name: 'edit', status: 'done', detail: 'lib/a.js', durationMs: 100 },
    { name: 'edit', status: 'done', detail: 'lib/a.js', durationMs: 100 },
    { name: 'write', status: 'done', detail: 'docs/out.md → 新建', durationMs: 100 },
    { name: 'read', status: 'done', detail: 'lib/c.js', durationMs: 100 },
  ];
  const observed = panel.observedChanges(tools);
  assert.deepEqual(observed.files.map((file) => file.path), ['lib/a.js', 'docs/out.md'], 'deduped, in order');
  assert.equal(observed.total, 2);
  const rendered = panel.changesSection(observed);
  assert.ok(rendered.includes('2 个文件'), 'the section is drawn');
  assert.ok(!rendered.includes('+0'), 'and prints no count it never measured');
  assert.equal(panel.observedChanges([{ name: 'read', status: 'done', detail: 'x' }]), undefined, 'reads are not changes');
});

await test('a card with no Host summary still shows what changed', async () => {
  const { replies, cardkit } = createReplies();
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'edit', args: { file_path: 'lib/a.js' }, callId: 'c1' });
  replies.toolFinished(KEY, { name: 'edit', callId: 'c1', summary: '替换 2 处' });
  await settle();
  const code = JSON.stringify(elementOf(cardkit.cardFor(state.cardId), 'code_changes') ?? {});
  assert.ok(code.includes('编辑了') && code.includes('个文件'), `the code block is on the card: ${code.slice(0, 160)}`);
  assert.ok(code.includes('lib/a.js'), 'naming the file');
  assert.ok(!code.includes('**改动**'), 'the old process section is not how files are shown');
});

await test('calls made before the plan was written are numbered into the chain', () => {
  // The chain is the sequence of the work, and its first entries happen before a plan exists. Left as
  // raw rows they were the only unnumbered lines in a numbered fold — which is exactly the shape this
  // change exists to make uniform.
  const log = panel.renderWorkLog({
    todos: [{ content: '按计划改', status: 'in_progress' }],
    tools: [
      { name: 'read', status: 'done', detail: 'lib/a.ts', todoIndex: -1, durationMs: 300 },
      { name: 'edit', status: 'done', detail: 'lib/a.ts', todoIndex: 0, durationMs: 900 },
    ],
  });
  const lines = log.split('\n');
  assert.ok(lines[0].includes("<text_tag color='green'>1</text_tag>"), 'the pre-plan call is step 1');
  assert.ok(lines[1].includes("<text_tag color='blue'>2</text_tag>"), 'and the plan starts at 2');
  assert.ok(lines[1].includes('按计划改'), 'with its own text');
  assert.ok(lines[2].startsWith('└'), 'and its call nested under it');
  assert.equal(panel.chainStepCount({ todos: [{ content: '按计划改' }], tools: [] }), 1);
});

await test('the first answer keeps the card pure while native CoT tracks steps and tools', async () => {
  const { replies, cardkit, openApi } = harness.createCotReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.setTodos(KEY, [{ content: '先做这一步', status: 'in_progress' }]);
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'lib/a.ts' }, callId: 'c1' });
  replies.toolFinished(KEY, { name: 'read', callId: 'c1', summary: '1KB', rawResult: 'const x = 1;' });
  replies.appendText(KEY, '开始回答了');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const events = openApi.eventsFor();
  assert.ok(
    events.some(
      (e) =>
        (e.type === 'STEP_STARTED' || e.type === 'STEP_FINISHED') &&
        String(e.content.stepName ?? '').includes('先做这一步'),
    ),
  );
  assert.ok(events.some((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && String(e.content.title ?? '').includes('lib/a.ts')));
  const card = cardkit.cardFor();
  assert.equal(elementOf(card, 'chain_box'), undefined, 'no legacy chain_box on answer card');
  assert.equal(elementOf(card, stream.PROCESS_ELEMENT_ID), undefined, 'no legacy process panel on answer card');
  assert.ok(elementOf(card, stream.ANSWER_ELEMENT_ID)?.content.includes('开始回答了'), 'the pure answer is on the card');
});

await test('a chain without a plan groups the calls into phases', () => {
  // A flat list of numbered calls is not a chain: nothing is nested, so the shape of the work is
  // invisible — which is exactly how "1 命令行 / 2 修改文件 / 3 命令行…" reads in a real chat. Grouping
  // consecutive calls by what they were gives every step children, and needs no plan to do it.
  const tools = [
    { name: 'read', status: 'done', detail: 'lib/a.ts', todoIndex: -1, durationMs: 300 },
    { name: 'edit', status: 'done', detail: 'lib/a.ts', todoIndex: -1, durationMs: 900 },
    { name: 'bash', status: 'running', detail: 'npm test', todoIndex: -1 },
  ];
  const log = panel.renderWorkLog({ tools, todos: [] });
  const lines = log.split('\n');
  assert.equal(lines.length, 6, `three phases, each with its call beneath it, saw ${lines.length}`);
  assert.ok(lines[0].includes('**探路**'), 'the first phase is what the work started with');
  assert.ok(lines[0].includes('查阅 1 次'), 'and says how much it holds');
  assert.ok(lines[1].startsWith('└'), 'with its call hanging under it');
  assert.ok(lines[2].includes('**改代码**') && lines[3].startsWith('└'), 'then the change and its call');
  assert.ok(lines[4].includes('**运行**') && lines[5].startsWith('└'), 'then the run and its call');
  assert.ok(!/^ {2,}/.test(log), 'nothing is indented with spaces — that is a code block in markdown');
  assert.equal(panel.chainStepCount({ tools, todos: [] }), 3, 'the header counts the phases');

  // Consecutive calls of one kind are one phase; the collapse of look-only runs does the rest.
  assert.equal(
    panel.chainStepCount({ tools: [{ name: 'read', status: 'done' }, { name: 'read', status: 'done' }], todos: [] }),
    1,
    'two reads in a row are one phase',
  );
  assert.equal(
    panel.chainStepCount({ tools: [], todos: [{ content: 'a' }] }),
    1,
    'and a plan is a step even with no calls yet',
  );
  assert.equal(
    panel.chainStepCount({
      tools: [{ name: 'edit', status: 'done', todoIndex: 0 }, { name: 'edit', status: 'done', todoIndex: 1 }],
      todos: [{ content: 'a' }, { content: 'b' }],
    }),
    2,
    'children of a step are not steps of their own',
  );
  assert.equal(
    panel.chainStepCount({ tools: [{ name: 'edit', status: 'done', todoIndex: -1 }], todos: [{ content: 'a' }] }),
    2,
    'but a call that belongs to no step is one, because the chain numbers it',
  );
});

await test('the header counts exactly the steps the chain numbers', () => {
  // The count and the drawing read the same rows through the same predicate now. Before that, a call
  // made *after* every plan item completed — how most turns end — was numbered into the chain but not
  // counted by the header, so the fold said 「2 步」 above a chain numbered to 3.
  const plan = [
    { content: '读代码', status: 'completed' },
    { content: '改代码', status: 'completed' },
  ];
  const tools = [
    { name: 'edit', status: 'done', detail: 'lib/a.ts', todoIndex: 0, durationMs: 100 },
    { name: 'edit', status: 'done', detail: 'lib/b.ts', todoIndex: 1, durationMs: 100 },
    { name: 'bash', status: 'done', detail: 'npm test', todoIndex: -1, durationMs: 900 },
  ];
  const numbers = [...panel.renderWorkLog({ tools, todos: plan }).matchAll(/<text_tag color='[a-z]+'>(\d+)<\/text_tag>/g)]
    .map((match) => Number(match[1]));
  assert.deepEqual(numbers, [1, 2, 3], 'the trailing call is a numbered step too');
  assert.equal(panel.chainStepCount({ tools, todos: plan }), 3, 'and the header agrees with the chain');

  // A plan that shrank under an older call leaves that row pointing past the end of the plan. It used to
  // be neither nested nor a step, so it vanished from the panel — silently, and from the count as well.
  const shrunkTools = [{ name: 'read', status: 'done', detail: 'lib/z.ts', todoIndex: 7, durationMs: 50 }];
  const shrunkPlan = [{ content: '只剩一步', status: 'in_progress' }];
  assert.ok(panel.renderWorkLog({ tools: shrunkTools, todos: shrunkPlan }).includes('lib/z.ts'), 'the row is still drawn');
  assert.equal(panel.chainStepCount({ tools: shrunkTools, todos: shrunkPlan }), 2, 'and still counted');
});

await test('the files a turn touched are listed even without the Host summary', () => {
  // A missing 改动 section is indistinguishable from "this turn changed nothing" — and the turn's own
  // edit calls name every file they touched. No counts, because an `edit` never measures a diff.
  const tools = [
    { name: 'edit', status: 'done', detail: 'lib/a.js', durationMs: 100 },
    { name: 'edit', status: 'done', detail: 'lib/a.js', durationMs: 100 },
    { name: 'write', status: 'done', detail: 'docs/out.md → 新建', durationMs: 100 },
    { name: 'read', status: 'done', detail: 'lib/c.js', durationMs: 100 },
  ];
  const observed = panel.observedChanges(tools);
  assert.deepEqual(observed.files.map((file) => file.path), ['lib/a.js', 'docs/out.md'], 'deduped, in order');
  assert.equal(observed.total, 2);
  const rendered = panel.changesSection(observed);
  assert.ok(rendered.includes('2 个文件'), 'the section is drawn');
  assert.ok(!rendered.includes('+0'), 'and prints no count it never measured');
  assert.equal(panel.observedChanges([{ name: 'read', status: 'done', detail: 'x' }]), undefined, 'reads are not changes');
});

await test('a card with no Host summary still shows what changed', async () => {
  const { replies, cardkit } = createReplies();
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'edit', args: { file_path: 'lib/a.js' }, callId: 'c1' });
  replies.toolFinished(KEY, { name: 'edit', callId: 'c1', summary: '替换 2 处' });
  await settle();
  const code = JSON.stringify(elementOf(cardkit.cardFor(state.cardId), 'code_changes') ?? {});
  assert.ok(code.includes('编辑了') && code.includes('个文件'), `the code block is on the card: ${code.slice(0, 160)}`);
  assert.ok(code.includes('lib/a.js'), 'naming the file');
  assert.ok(!code.includes('**改动**'), 'the old process section is not how files are shown');
});

// ── the queue of messages waiting behind a turn ──────────────────────────────────────

await test('the queue block is absent when nothing waits, and one row per message when something does', async () => {
  const queue = await import('../../dist/channels/feishu/cards/stream/queue.js');
  assert.equal(queue.queuePanelElement({ rows: [] }), undefined, 'an empty queue is no block at all');
  assert.equal(queue.queuePanelElement({}), undefined, 'and neither is a missing one');

  const block = queue.queuePanelElement({
    rows: [
      { id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] },
      { id: 'm2', content: [{ type: 'text', text: '还有两处没改' }] },
    ],
    running: true,
    scope: { conversationKey: KEY },
  });
  assert.equal(block.tag, 'collapsible_panel');
  assert.equal(block.element_id, queue.QUEUE_ELEMENT_ID);
  assert.equal(block.expanded, true, 'a queue the reader has to unfold to find is a queue nobody finds');
  const values = [];
  (function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    for (const behavior of node.behaviors ?? []) values.push(behavior.value);
    visit(node.elements);
    for (const column of node.columns ?? []) visit(column.elements);
  })(block.elements);
  assert.deepEqual(
    values.map((value) => readAction(value).op),
    ['steer', 'edit', 'remove', 'steer', 'edit', 'remove'],
    'each row carries the three gestures (steer, edit, remove), in order',
  );
  assert.ok(JSON.stringify(block).includes('顺便跑下 lint'), 'and the message it is about');

  const editCard = queue.queueEditCard({
    item: { id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] },
    rows: [{ id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] }],
    running: true,
    scope: { conversationKey: KEY },
  });
  assert.ok(JSON.stringify(editCard).includes('queue_edit_form'), 'standalone edit card includes form');
  assert.ok(JSON.stringify(editCard).includes('顺便跑下 lint'), 'standalone edit card pre-fills text');
});

await test('a queue that cannot be steered offers the reason instead of a button that would fail', async () => {
  // `steer` is refused by the Host unless the turn is still running (`session/steer-unavailable`), so a
  // chip drawn anyway is a button whose only outcome is an error — in the one place the reader has no
  // other move to make.
  const queue = await import('../../dist/channels/feishu/cards/stream/queue.js');
  const block = queue.queuePanelElement({
    rows: [{ id: 'm1', content: [{ type: 'text', text: 'x' }] }],
    running: false,
    scope: { conversationKey: KEY },
  });
  const text = JSON.stringify(block);
  assert.ok(text.includes('仅运行中可插话发送'), 'the reason is on the card');
  assert.ok(!text.includes('"steer"'), 'and no steer chip is');
  assert.ok(text.includes('"remove"'), 'but taking the message back always works');
});

await test('a queue longer than the block shows is counted, and the cap is high enough to act on', async () => {
  // Every row past the cap becomes 「还有 N 条」, and a counted message is one **nobody can steer or
  // delete from this channel at all**. Four was low enough that a busy group hit it.
  const queue = await import('../../dist/channels/feishu/cards/stream/queue.js');
  assert.equal(queue.QUEUE_MAX_ROWS, 8);
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, content: [{ type: 'text', text: `第 ${i + 1} 条` }] }));
  const full = JSON.stringify(queue.queuePanelElement({ rows: rows(8), running: true, scope: { conversationKey: KEY } }));
  assert.ok(full.includes('第 8 条'), 'the eighth message is still reachable');
  assert.ok(!full.includes('还有'), 'and nothing is hidden at the cap');

  const over = JSON.stringify(queue.queuePanelElement({ rows: rows(11), running: true, scope: { conversationKey: KEY } }));
  assert.ok(over.includes('还有 3 条'), `what is left over is counted rather than dropped: ${over.slice(0, 80)}`);
  assert.ok(!over.includes('第 9 条'), 'and only what is over the cap is counted');
});


await test('queuedText answers for a message with no text at all', async () => {
  const queue = await import('../../dist/channels/feishu/cards/stream/queue.js');
  assert.equal(queue.queuedText({ content: [{ type: 'text', text: '  a   b ' }] }), 'a b', 'collapsed to one line');
  assert.equal(queue.queuedText({ content: [{ type: 'image', key: 'k' }] }), '（图片或文件）');
  assert.equal(queue.queuedText({ content: [] }), '（空消息）');
  assert.ok(queue.queuedText({ content: [{ type: 'text', text: 'x'.repeat(200) }] }).length <= 60);
});


await test('the queue block lands on the reply card, and leaves when the queue drains', async () => {
  const { replies, cardkit } = createReplies();
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  const queue = await import('../../dist/channels/feishu/cards/stream/queue.js');
  await settle();
  assert.equal(
    elementOf(cardkit.cardFor(state.cardId), queue.QUEUE_ELEMENT_ID),
    undefined,
    'a turn with nothing queued has no block',
  );

  replies.setQueue(KEY, [{ id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] }]);
  await settle();
  const block = elementOf(cardkit.cardFor(state.cardId), queue.QUEUE_ELEMENT_ID);
  assert.ok(block, 'the block is on the card');
  assert.ok(JSON.stringify(block).includes('顺便跑下 lint'), 'naming the queued message');
  assert.equal(block.expanded, true, 'and open, so its chips are reachable');

  replies.setQueue(KEY, []);
  await settle();
  assert.equal(
    elementOf(cardkit.cardFor(state.cardId), queue.QUEUE_ELEMENT_ID),
    undefined,
    'and it comes off the card when the queue drains — 「排队 0 条」 must never be a thing',
  );
});

await test('a queue read that failed keeps the block rather than clearing it', async () => {
  // `undefined` is "could not read", not "nothing queued". Clearing on a hiccup would take the buttons
  // away from a reader who is, at that moment, reaching for one.
  const { replies, cardkit } = createReplies();
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  const queue = await import('../../dist/channels/feishu/cards/stream/queue.js');
  await settle();
  replies.setQueue(KEY, [{ id: 'm1', content: [{ type: 'text', text: '还有两处没改' }] }]);
  await settle();
  assert.ok(elementOf(cardkit.cardFor(state.cardId), queue.QUEUE_ELEMENT_ID), 'the block is up');

  replies.setQueue(KEY, undefined);
  await settle();
  assert.ok(
    elementOf(cardkit.cardFor(state.cardId), queue.QUEUE_ELEMENT_ID),
    'and survives a failed read',
  );
});


// ── the session's goal, pinned above the queue ───────────────────────────────────────

await test('the goal strip says the phase in the Web GUI’s own words, and the chip follows it', async () => {
  const goal = await import('../../dist/channels/feishu/cards/stream/goal.js');
  const base = { id: 'g1', revision: 3, objective: '把飞书渠道的卡片做到和 Web 一致', maxGoalRounds: 16 };

  assert.equal(goal.goalPhaseOf({ ...base, phase: 'active', activation: 'armed' }), 'active');
  assert.equal(
    goal.goalPhaseOf({ ...base, phase: 'active', activation: 'disarmed' }),
    'active.disarmed',
    'a reopened session disarms continuation, and that is not the same as running',
  );
  assert.equal(goal.goalPhaseOf({ ...base, phase: 'paused' }), 'paused');
  assert.equal(goal.goalPhaseOf({ ...base, phase: 'blocked', blockedReason: '连续三轮无进展' }), 'blocked');
  assert.equal(goal.goalPhaseOf({ ...base, phase: 'complete' }), undefined, 'a completed goal needs no strip');

  // **The chip follows the phase, not the existence of a goal.** `pause` is refused on a disarmed goal
  // and `resume` on an armed one, so the wrong chip is a button whose only outcome is a refusal.
  assert.equal(goal.goalChipOf({ ...base, phase: 'active', activation: 'armed' }), 'pause');
  assert.equal(goal.goalChipOf({ ...base, phase: 'active', activation: 'disarmed' }), 'resume');
  assert.equal(goal.goalChipOf({ ...base, phase: 'paused' }), 'resume');
  assert.equal(goal.goalChipOf({ ...base, phase: 'blocked' }), 'resume', 'blocked is resumable');
  assert.equal(
    goal.goalChipOf({ ...base, phase: 'active' }),
    undefined,
    'activation is process-local: with it unknown there is no chip that cannot be refused',
  );

  assert.equal(goal.goalRoundsText({ ...base, roundsStarted: 0 }), '', 'no round has run yet');
  assert.equal(goal.goalRoundsText({ ...base, roundsStarted: 3 }), '第 3/16 轮');
});

await test('the goal strip renders one row, with the objective uncut', async () => {
  const goal = await import('../../dist/channels/feishu/cards/stream/goal.js');
  assert.equal(goal.goalStripElement({}), undefined, 'no goal is no row at all');
  assert.equal(goal.goalStripElement({ view: { phase: 'complete' } }), undefined);

  const strip = goal.goalStripElement({
    view: {
      id: 'g1',
      revision: 3,
      phase: 'active',
      activation: 'armed',
      objective: '把飞书渠道的卡片做到和 Web 一致',
      roundsStarted: 3,
      maxGoalRounds: 16,
    },
    scope: { conversationKey: KEY, sessionId: 'session-a' },
  });
  const text = JSON.stringify(strip);
  assert.ok(text.includes('进行中的目标'), `the phase label is the Web GUI’s: ${text}`);
  assert.ok(text.includes('第 3/16 轮'), 'with the continuation progress, which has no other home');
  assert.ok(text.includes('把飞书渠道的卡片做到和 Web 一致'), 'and the objective, in full');
  const values = [];
  (function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    for (const behavior of node.behaviors ?? []) values.push(behavior.value);
    visit(node.elements);
    for (const column of node.columns ?? []) visit(column.elements);
  })(strip.columns ?? [strip]);
  const action = readAction(values[0] ?? {});
  assert.equal(action.op, 'pause');
  assert.equal(action.id, 'g1', 'the ref travels in the value');
  assert.equal(action.rev, 3, 'and it is a pair, because the Host compares and sets on both');
  assert.equal(action.cid, KEY);
});

await test('the goal strip is inserted above the queue, whichever of the two arrives second', async () => {
  // Both rows anchor on the status bar. Anchoring both there makes their order whatever arrived first,
  // which for a goal created after messages were queued puts the goal *under* the queue.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const insertsFor = (id) =>
    cardkit.batchCalls
      .flatMap((call) => call.actions)
      .filter((entry) => entry.action === 'add_elements' && entry.params.elements?.[0]?.element_id === id)
      .map((entry) => entry.params.target_element_id);

  replies.setQueue(KEY, [{ id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] }]);
  await settle();
  replies.setGoal(KEY, { id: 'g1', revision: 1, phase: 'active', activation: 'armed', objective: '做到和 Web 一致' });
  await settle();
  assert.deepEqual(insertsFor('queue_panel'), ['progress'], 'the queue anchors on the status bar');
  assert.deepEqual(
    insertsFor('goal_strip'),
    ['queue_panel'],
    'and the goal anchors on the queue, so the order is a fact rather than an arrival order',
  );
});

await test('the goal strip lands on the card, and comes off when the goal is cleared', async () => {
  const { replies, cardkit } = createReplies();
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  const goal = await import('../../dist/channels/feishu/cards/stream/goal.js');
  await settle();
  assert.equal(elementOf(cardkit.cardFor(state.cardId), goal.GOAL_ELEMENT_ID), undefined);

  replies.setGoal(KEY, { id: 'g1', revision: 1, phase: 'active', activation: 'armed', objective: '做到和 Web 一致' });
  await settle();
  assert.ok(elementOf(cardkit.cardFor(state.cardId), goal.GOAL_ELEMENT_ID), 'the strip is on the card');

  // A `clear` tombstone is the one case where a goal really does go away.
  replies.setGoal(KEY, undefined);
  await settle();
  assert.equal(
    elementOf(cardkit.cardFor(state.cardId), goal.GOAL_ELEMENT_ID),
    undefined,
    'and it comes off when the Host says the goal is gone',
  );
});


await test('a goal pins its card and puts it on the group top notice, and the pin follows the newest card', async () => {
  // The row is worth nothing if it cannot be found again: a goal runs for hours, and the card that
  // carries it scrolls away with the turn. Pinning is the answer `/pin` already had — this checks it
  // happens without anybody typing it, and that it does not pile up one pinned card per turn.
  const pins = [];
  const unpins = [];
  const notices = [];
  const { replies, cardkit } = createReplies({}, {
    openApi: {
      pinMessage: async (messageId) => {
        pins.push(messageId);
        return {};
      },
      removePin: async (messageId) => {
        unpins.push(messageId);
        return {};
      },
      putChatTopNotice: async (chatId, messageId) => {
        notices.push({ chatId, messageId });
        return {};
      },
    },
  });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', text: '帮我盯住这个目标', chatType: 'group' });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const firstCard = state.messageId;
  assert.ok(firstCard, 'the card has a message id to pin');

  replies.setGoal(KEY, { id: 'g1', revision: 1, phase: 'active', activation: 'armed', objective: '把巡检改成每小时一次' });
  await settle();
  assert.deepEqual(pins, [firstCard], 'the card carrying 「进行中的目标」 is pinned');
  assert.deepEqual(notices, [{ chatId: KEY, messageId: firstCard }], 'and it is the group top notice');

  // A new message opens a new card, and that card draws the same strip: the pin moves rather than
  // adding a second copy of one goal to the tray.
  replies.rollover({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const secondCard = replies.active.get(KEY)?.messageId;
  assert.ok(secondCard && secondCard !== firstCard, 'rollover opened a second card');
  replies.setGoal(KEY, { id: 'g1', revision: 2, phase: 'active', activation: 'armed', roundsStarted: 1, objective: '把巡检改成每小时一次' });
  await settle();
  assert.deepEqual(pins, [firstCard, secondCard], 'the new card is pinned');
  assert.deepEqual(unpins, [firstCard], 'and the old one is released, so one goal is one pin');
  assert.deepEqual(notices.at(-1), { chatId: KEY, messageId: secondCard }, 'the top notice moves with it');

  // Completion keeps the pin — that is the case the pin is for, finding the work afterwards — and a
  // later goal starts the cycle again on its own card.
  const before = pins.length;
  replies.setGoal(KEY, { id: 'g1', revision: 3, phase: 'complete', objective: '把巡检改成每小时一次' });
  await settle();
  assert.equal(pins.length, before, 'a finished goal pins nothing new');
  assert.deepEqual(unpins, [firstCard], 'and nothing is unpinned on completion');
});

await test('a goal card whose pin fails keeps the previous pinned card on record, so it is still unpinned later', async () => {
  // The record for the new card is written before the pin is accepted. Dropping the whole record on a
  // failed pin forgot the card that *is* pinned, so the next move never released it and pins piled up.
  const pins = [];
  const unpins = [];
  let failNext = false;
  const { replies } = createReplies({}, {
    openApi: {
      pinMessage: async (messageId) => {
        if (failNext) {
          failNext = false;
          throw new Error('230046 bot cannot pin in this chat');
        }
        pins.push(messageId);
        return {};
      },
      removePin: async (messageId) => {
        unpins.push(messageId);
        return {};
      },
    },
  });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', text: '盯住目标', chatType: 'p2p' });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const firstCard = state.messageId;
  replies.setGoal(KEY, { id: 'g1', revision: 1, phase: 'active', activation: 'armed', objective: 'x' });
  await settle();
  assert.deepEqual(pins, [firstCard]);

  // The second card's pin is refused
  replies.rollover({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  failNext = true;
  replies.setGoal(KEY, { id: 'g1', revision: 2, phase: 'active', activation: 'armed', objective: 'x' });
  await settle();
  assert.equal(replies.goalPins.get(KEY)?.messageId, firstCard, 'the record points back at the card still pinned');
  assert.deepEqual(unpins, [], 'nothing was unpinned for a pin that did not land');

  // The third card pins, and releases the first one rather than leaving it stranded
  replies.rollover({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const thirdCard = replies.active.get(KEY)?.messageId;
  replies.setGoal(KEY, { id: 'g1', revision: 3, phase: 'active', activation: 'armed', objective: 'x' });
  await settle();
  assert.deepEqual(pins, [firstCard, thirdCard]);
  assert.deepEqual(unpins, [firstCard], 'the first card is released once a later pin lands');
});

await test('a pinned goal needs the id, so a goal that arrives first is pinned when the card opens', async () => {
  // A goal can be created as the first thing a turn does, before the card has been sent. Without the
  // call-back from the open path the row would appear on a card nobody ever pins.
  const pins = [];
  const { replies } = createReplies({}, {
    openApi: {
      pinMessage: async (messageId) => {
        pins.push(messageId);
        return {};
      },
    },
  });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  // The card's own send is still in flight, so the goal lands before there is an id to pin.
  replies.setGoal(KEY, { id: 'g9', revision: 1, phase: 'active', activation: 'armed', objective: '先建目标再开卡' });
  assert.equal(state.messageId, undefined, 'the card has not been sent yet');
  assert.equal(state.goalPinPending, true, 'the pin is owed, not dropped');
  await settle();
  assert.deepEqual(pins, [state.messageId], 'the open path pays the debt');
  assert.equal(state.goalPinPending, false);
});

await test('only a running goal pins: a goal re-read onto a new card, paused, blocked or disarmed leaves the pin alone', async () => {
  // Every `turn/start` and every adopted card re-reads the Host's goal, so a session that merely *has*
  // an unfinished goal draws the strip on each new card. Pinning there would make the pin follow "a
  // card was opened" instead of "the agent is driving a goal" — the pin is for the second.
  const pins = [];
  const unpins = [];
  const notices = [];
  const { replies } = createReplies({}, {
    openApi: {
      pinMessage: async (messageId) => {
        pins.push(messageId);
        return {};
      },
      removePin: async (messageId) => {
        unpins.push(messageId);
        return {};
      },
      putChatTopNotice: async (chatId, messageId) => {
        notices.push({ chatId, messageId });
        return {};
      },
    },
  });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', text: '继续', chatType: 'group' });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  const base = { id: 'g1', objective: '把巡检改成每小时一次', maxGoalRounds: 16 };

  // `activation` is not known yet: the durable event cannot carry it, and the Host's read lands a
  // frame later. Neither `pause` nor `resume` can be offered, and nothing is pinned.
  replies.setGoal(KEY, { ...base, revision: 1, phase: 'active' });
  await settle();
  // A session reopen disarms the goal: the strip says 「未运行的目标」.
  replies.setGoal(KEY, { ...base, revision: 1, phase: 'active', activation: 'disarmed' });
  await settle();
  replies.setGoal(KEY, { ...base, revision: 2, phase: 'paused' });
  await settle();
  replies.setGoal(KEY, { ...base, revision: 3, phase: 'blocked', blockedReason: '连续三轮无进展' });
  await settle();
  assert.deepEqual(pins, [], 'a goal nobody is driving pins nothing');
  assert.deepEqual(notices, [], 'and puts nothing on the top notice');
  assert.equal(state.goalPinPending, false, 'and owes nothing to the open path either');

  // Resumed: now it runs, and now it is pinned.
  replies.setGoal(KEY, { ...base, revision: 4, phase: 'active', activation: 'armed' });
  await settle();
  assert.deepEqual(pins, [state.messageId], 'the running goal is pinned');

  // Paused again on the same card: the pin stays where it is. Taking it down would lose the one card
  // that carries the resume chip.
  replies.setGoal(KEY, { ...base, revision: 5, phase: 'paused' });
  await settle();
  assert.deepEqual(unpins, [], 'pausing does not unpin');

  // A new card opened under the paused goal draws the strip, but the pin does not move onto it.
  replies.rollover({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.setGoal(KEY, { ...base, revision: 5, phase: 'paused', roundsStarted: 2 });
  await settle();
  assert.deepEqual(pins, [state.messageId], 'a re-read paused goal on a new card is not pinned');
  assert.deepEqual(unpins, [], 'and the running card keeps its pin');
});


await test('the change section says the counts are missing rather than showing nothing', () => {
  // **The fallback list and the Host's summary used to render identically.** A reader looking at
  // 「改动 5 个文件」 with no `+N −M` had no way to tell 「这一轮只改了几行」 from 「行数没取到」 — the one
  // question this section exists to answer — so silence was read as zero. The header now carries the
  // admission, and a summary that *did* measure the lines still prints them.
  const observed = panel.changesSection(panel.observedChanges([{ name: 'edit', status: 'done', detail: 'lib/a.js' }]));
  assert.ok(observed.includes('行数未取到'), `the miss is stated: ${observed}`);

  const counted = panel.changesSection({
    total: 1,
    added: 4,
    deleted: 2,
    files: [{ path: 'lib/a.js', added: 4, deleted: 2 }],
  });
  assert.ok(counted.includes('+4'), 'a measured summary still shows its counts');
  assert.ok(counted.includes('−2'), 'both of them');
  assert.ok(!counted.includes('行数未取到'), 'and does not claim otherwise');
});


await test('calls made before the plan was written are numbered into the chain', () => {
  // The chain is the sequence of the work, and its first entries happen before a plan exists. Left as
  // raw rows they were the only unnumbered lines in a numbered fold — which is exactly the shape this
  // change exists to make uniform.
  const log = panel.renderWorkLog({
    todos: [{ content: '按计划改', status: 'in_progress' }],
    tools: [
      { name: 'read', status: 'done', detail: 'lib/a.ts', todoIndex: -1, durationMs: 300 },
      { name: 'edit', status: 'done', detail: 'lib/a.ts', todoIndex: 0, durationMs: 900 },
    ],
  });
  const lines = log.split('\n');
  assert.ok(lines[0].includes("<text_tag color='green'>1</text_tag>"), 'the pre-plan call is step 1');
  assert.ok(lines[1].includes("<text_tag color='blue'>2</text_tag>"), 'and the plan starts at 2');
  assert.ok(lines[1].includes('按计划改'), 'with its own text');
  assert.ok(lines[2].startsWith('└'), 'and its call nested under it');
  assert.equal(panel.chainStepCount({ todos: [{ content: '按计划改' }], tools: [] }), 1);
});

await test('the first answer keeps the card pure while native CoT tracks steps and tools', async () => {
  const { replies, cardkit, openApi } = harness.createCotReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.setTodos(KEY, [{ content: '先做这一步', status: 'in_progress' }]);
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'lib/a.ts' }, callId: 'c1' });
  replies.toolFinished(KEY, { name: 'read', callId: 'c1', summary: '1KB', rawResult: 'const x = 1;' });
  replies.appendText(KEY, '开始回答了');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  const events = openApi.eventsFor();
  assert.ok(
    events.some(
      (e) =>
        (e.type === 'STEP_STARTED' || e.type === 'STEP_FINISHED') &&
        String(e.content.stepName ?? '').includes('先做这一步'),
    ),
  );
  assert.ok(events.some((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && String(e.content.title ?? '').includes('lib/a.ts')));
  const card = cardkit.cardFor();
  assert.equal(elementOf(card, 'chain_box'), undefined, 'no legacy chain_box on answer card');
  assert.equal(elementOf(card, stream.PROCESS_ELEMENT_ID), undefined, 'no legacy process panel on answer card');
  assert.ok(elementOf(card, stream.ANSWER_ELEMENT_ID)?.content.includes('开始回答了'), 'the pure answer is on the card');
});

await test('the work log shows what a reader could act on, and folds the rest', () => {
  // **The filter is "would I act on this?"** A turn that reads twenty files to answer one question
  // should not print twenty rows: nobody can act on "read a.ts" and the nineteenth teaches nothing.
  // What they *can* act on is what changed, and what failed.
  const log = panel.renderWorkLog({
    tools: [
      { name: 'read', status: 'done', detail: 'a.ts', todoIndex: -1 },
      { name: 'grep', status: 'done', detail: 'foo', todoIndex: -1 },
      { name: 'read', status: 'done', detail: 'b.ts', todoIndex: -1 },
      { name: 'edit', status: 'done', detail: 'a.ts', todoIndex: -1 },
      { name: 'bash', status: 'error', detail: 'npm test', todoIndex: -1 },
    ],
  });
  const lines = log.split('\n');
  const steps = lines.filter((line) => !line.startsWith('└'));
  const children = lines.filter((line) => line.startsWith('└'));
  assert.equal(steps.length, 3, `three phases from five calls, saw ${steps.length}`);
  assert.ok(children[0].includes('×3'), 'the three look-only calls are one row, under the phase that looked');
  assert.ok(children[0].includes('读取文件') && children[0].includes('搜索内容'), 'naming what they were');
  assert.ok(children.some((line) => line.includes('修改文件')), 'a change keeps its own row');
  assert.ok(children.some((line) => line.includes('命令行')), 'and a command keeps its own row');

  // A single look-only call is a real event and is left alone; it is the *run* that is noise.
  const single = panel.renderWorkLog({ tools: [{ name: 'read', status: 'done', detail: 'a.ts', todoIndex: -1 }] });
  assert.ok(single.includes('a.ts'), 'a lone read is shown');
  assert.ok(!single.includes('×1'), 'and is not labelled as a run of one');
});

await test('the window trims a task’s rows, never the task', () => {
  // The bound the module has always claimed and never applied: a plan rewritten two hundred times, or
  // forty long commands, produced a panel of unbounded height — and a card past CardKit's ceiling is
  // rejected outright, so the reader would see a reply that never updated again.
  // Commands, not reads: a run of look-only calls collapses to one row, so only tools that keep their own
  // row can exercise the window.
  const tools = Array.from({ length: 200 }, (_, index) => ({
    name: 'bash',
    status: 'done',
    detail: `npm run step-${index}`,
    summary: 'ok',
    durationMs: 120,
    todoIndex: -1,
  }));
  const log = panel.renderWorkLog({ tools });
  assert.ok(panel.visualLines(log) <= panel.WINDOW_LINES, `bounded: ${panel.visualLines(log)}`);
  assert.ok(log.includes('只显示最近的部分'), 'and it says that it is showing the tail');
  assert.match(log.trimEnd(), /0\.1s<\/font>$/, 'ending on the newest row, whole');
  // ...and the window still opens on a step, not on an orphaned child: a phase of two hundred calls has
  // its step line far above the cut, and dropping the children instead left a notice and a blank line.
  // **Every** step is kept, not only the last one's.
  const steps = log.split('\n').filter((line) => !line.startsWith('└') && !line.includes('只显示最近'));
  assert.ok(steps.some((line) => line.includes('**运行**')), `the newest phase survived: ${JSON.stringify(steps)}`);
  assert.ok(steps.length >= 2, `and so did the earlier ones: ${JSON.stringify(steps)}`);
  assert.ok(log.includes('还有'), 'and the rows that did not fit are counted rather than dropped');

  // A short log is untouched: no marker, no trimming.
  const short = panel.renderWorkLog({ tools: [{ name: 'read', displayName: '读取文件', status: 'done', todoIndex: -1 }] });
  assert.ok(!short.includes('只显示最近的部分'), 'a short log is not labelled as a tail');
  assert.equal(short.split('\n').length, 2, 'it is a step and its call');
});

await test('a long plan keeps every task, and trims the rows under them', () => {
  // 「任务不要滚动，每个任务内的细节允许截断」 — and it matters more than it looks: `renderDetail`
  // refuses to list the plan anywhere else, so a step line the window drops is a task the reader cannot
  // find on the card at all. The old tail-cut showed steps 2..8 of an eight-step plan and no marker that
  // named the hole.
  const todos = Array.from({ length: 12 }, (_, index) => ({
    content: `第 ${index + 1} 项任务`,
    status: index < 6 ? 'completed' : 'pending',
  }));
  const tools = [];
  let call = 0;
  for (let index = 0; index < 12; index += 1) {
    for (let n = 0; n < 6; n += 1) {
      tools.push({
        name: 'bash',
        status: 'done',
        detail: `npm run ${index}-${n}`,
        summary: 'ok',
        durationMs: 100,
        todoIndex: index,
        callId: `c${call++}`,
      });
    }
  }
  const log = panel.renderWorkLog({ tools, todos });
  assert.ok(panel.visualLines(log) <= panel.WINDOW_LINES, `still bounded: ${panel.visualLines(log)}`);
  for (let index = 1; index <= 12; index += 1) {
    assert.ok(log.includes(`第 ${index} 项任务`), `task ${index} is on the card`);
  }
  assert.ok(log.includes('还有'), 'while the rows under them are counted');
  assert.ok(!log.includes('各任务下的细节已省略'), 'and never drops every task down to a bare header');
});

await test('a ten-phase run with long paths and interleaved thoughts expands details under every phase and merges repeated edits', () => {
  const tools = [];
  for (let i = 0; i < 190; i += 1) {
    tools.push({ name: 'read', status: 'done', detail: `old/f${i}.js`, durationMs: 50, todoIndex: -1 });
  }
  // 10 alternating phases with realistic long paths, repeated edits to the same file, and a failed command
  for (let i = 0; i < 6; i += 1) {
    tools.push({ name: 'read', status: 'done', detail: `src/channels/feishu/bridge/reply/file_${i}.js`, summary: '读取 80 行', durationMs: 480, todoIndex: -1 });
  }
  for (let i = 0; i < 12; i += 1) {
    tools.push({ name: 'edit', status: 'done', detail: `src/channels/feishu/cards/process/detail_${Math.floor(i / 3)}.js`, summary: '+12 −4 行', durationMs: 3750, todoIndex: -1 });
  }
  tools.push({ name: 'read', status: 'done', detail: 'src/gateway/supervisor.js', summary: '读取 60 行', durationMs: 200, todoIndex: -1 });
  tools.push({ name: 'edit', status: 'done', detail: 'src/gateway/supervisor.js', summary: '+2 −6 行', durationMs: 4900, todoIndex: -1 });
  tools.push({ name: 'edit', status: 'done', detail: 'src/gateway/services.js', summary: '+15 −3 行', durationMs: 4900, todoIndex: -1 });
  tools.push({ name: 'bash', status: 'done', detail: 'node scripts/audit.mjs && node scripts/typecheck.mjs', summary: 'exit 0', durationMs: 30000, todoIndex: -1 });
  tools.push({ name: 'read', status: 'done', detail: 'scripts/stream/tail.mjs', summary: '读取 45 行', durationMs: 200, todoIndex: -1 });
  tools.push({ name: 'bash', status: 'error', detail: 'node scripts/stream.mjs --only artifact', summary: 'exit 1', durationMs: 800, todoIndex: -1 });
  for (let i = 0; i < 3; i += 1) {
    tools.push({ name: 'grep', status: 'done', detail: `DELIVERABLE_EXT_${i}`, summary: '匹配 3 行', durationMs: 1960, todoIndex: -1 });
  }
  for (let i = 0; i < 3; i += 1) {
    tools.push({ name: 'edit', status: 'done', detail: `scripts/stream/tail_${i}.mjs`, summary: '+8 −2 行', durationMs: 3660, todoIndex: -1 });
  }
  tools.push({ name: 'bash', status: 'done', detail: 'node scripts/audit.mjs && node bin/gateway.js --verify', summary: '[HMR-VERIFY] OK', durationMs: 18000, todoIndex: -1 });

  const thoughts = tools.slice(190).map((_, idx) => ({
    text: `思考步骤 ${idx}：分析并处理对应的模块逻辑与边界条件`,
    toolIndex: 190 + idx,
  }));
  const log = panel.renderWorkLog({ tools, thoughts });
  assert.ok(panel.visualLines(log) <= panel.WINDOW_LINES, `bounded within ${panel.WINDOW_LINES}: ${panel.visualLines(log)}`);
  assert.ok(!log.includes('各任务下的细节已省略'), 'never degrades to bare phase headers without details');
  assert.ok(log.includes('修改文件 ×3'), 'repeated edits on the same file are merged with ×N');
  assert.ok(log.includes('node scripts/stream.mjs --only artifact'), 'the command row under step 7 stays visible');

  // Verify every numbered phase step (1..10) is immediately followed by at least one `└  ` detail row
  const lines = log.split('\n');
  for (let stepNum = 1; stepNum <= 10; stepNum += 1) {
    const stepIdx = lines.findIndex((line) => line.includes(`>${stepNum}</text_tag>`));
    assert.ok(stepIdx >= 0, `phase ${stepNum} is present`);
    let hasDetailUnderStep = false;
    for (let j = stepIdx + 1; j < lines.length && lines[j].includes('└'); j += 1) {
      if (lines[j].startsWith('└  ')) hasDetailUnderStep = true;
    }
    assert.ok(hasDetailUnderStep, `phase ${stepNum} expands at least one concrete detail row`);
  }
});

await test('the plan is the spine of the work log, with each call nested under its step', () => {
  const log = panel.renderWorkLog({
    todos: [
      { content: '读代码', status: 'completed' },
      { content: '改 bug', status: 'in_progress' },
      { content: '跑测试', status: 'pending' },
    ],
    tools: [
      { name: 'read', status: 'done', detail: 'a.ts', todoIndex: 0, durationMs: 1_200 },
      { name: 'edit', status: 'done', detail: 'a.ts', todoIndex: 1 },
    ],
  });
  const lines = log.split('\n');
  assert.ok(lines[0].includes('读代码'), 'the first step leads');
  assert.ok(lines[0].includes("<text_tag color='green'>1</text_tag>"), 'a finished step is a green number');
  assert.ok(lines[2].includes("<text_tag color='blue'>2</text_tag>"), 'the one in progress is a blue number');
  assert.ok(lines[0].includes('1.2s'), 'a finished step carries how long it took');
  // `└`, not four spaces: a markdown line starting with four spaces is a **code block**, so the nested
  // rows were drawn as a monospace slab bolted under a sentence.
  assert.ok(lines[1].startsWith('└'), 'and the call that served it is nested under it');
  assert.ok(!lines[1].includes("<font color='sc_green_ink'>✓</font>"), 'the step above already carries the tick');
  assert.ok(lines[1].includes('读取文件'), 'named by the shared tool vocabulary');
  assert.ok(lines[2].includes('改 bug'), 'then the step in progress');
  assert.ok(lines[3].includes('修改文件'));
  assert.ok(lines[4].includes('跑测试'));
  assert.ok(lines[4].includes("<text_tag color='neutral'>3</text_tag>"), 'a step not started is a neutral number');
});

await test('a human-in-the-loop round is shown with how it settled, collapsing identical rounds into a multiplier without bullets', () => {
  const repeated = Array.from({ length: 10 }, () => ({
    kind: 'approval',
    status: 'answered',
    title: '审批 bash · 本会话已放行',
  }));
  const markdown = panel.processDetailMarkdown({
    tools: [],
    degradations: [],
    interactions: [
      { kind: 'approval', status: 'answered', title: '执行 bash', count: 1 },
      { kind: 'question', status: 'waiting', title: '选择方案' },
      ...repeated,
    ],
  });
  assert.ok(markdown.includes('**人机协作**'));
  assert.ok(markdown.includes("<text_tag color='green'>已回答</text_tag>"));
  assert.ok(markdown.includes("<text_tag color='orange'>等待确认</text_tag>"));
  assert.ok(markdown.includes('· 1 项'), 'a round reports how many items it asked about');
  assert.ok(markdown.includes('×10'), `ten identical rounds collapse to ×10: ${markdown}`);
  assert.ok(!markdown.includes('- <text_tag'), 'no bullet prefix on interaction rows');
  assert.ok(/\*\*人机协作\*\* <font color='sc_faint'>12<\/font>/.test(markdown), 'and the section counts the total rounds');
});

await test('the overview line appears only when something did not finish', () => {
  // The panel header already prints the tool count and the turn's duration, so a 「执行概览」 block
  // restating them was one line of duplication under a heading. What is left is the part a reader
  // cannot infer from the header: a call that failed, or one that never came back.
  const base = [
    { name: 'read', status: 'done', durationMs: 300 },
    { name: 'grep', status: 'error', durationMs: 100 },
  ];
  assert.ok(
    !panel.processDetailMarkdown({ tools: base, degradations: [] }).includes('失败'),
    'not while the turn is still running',
  );
  const withFailure = panel.processDetailMarkdown(
    { tools: base, degradations: [], verdict: panel.verdictLine({ tools: base }) },
    { final: true },
  );
  assert.ok(!withFailure.includes('个命令失败'), 'transient tool failures are not flagged in the verdict');
  assert.ok(!withFailure.includes('已搜索代码'), 'the activity summary is not repeated under the fold');
  assert.ok(
    !withFailure.includes('个工具 ·'),
    'and the overview does not report the same failure a second time',
  );
  const both = [
    { name: 'grep', status: 'error', durationMs: 100 },
    { name: 'bash', status: 'running', durationMs: 10 },
  ];
  const ordered = panel.processDetailMarkdown(
    { tools: both, degradations: [], verdict: panel.verdictLine({ tools: both }) },
    { final: true },
  );
  assert.ok(!ordered.includes('已搜索代码'), 'a finished call is not summarized again');
  assert.ok(ordered.includes('1 个未完成'), 'an unfinished call is still reported');

  // A call that never returned is what earns this line now.
  const withRunning = panel.processDetailMarkdown(
    { tools: [{ name: 'read', status: 'done' }, { name: 'bash', status: 'running', durationMs: 100 }], degradations: [] },
    { final: true },
  );
  assert.ok(withRunning.includes('1 个未完成'), 'an unfinished call is reported');
  assert.ok(withRunning.includes('2 个工具'), 'with the run it belongs to');

  const allDone = panel.processDetailMarkdown(
    { tools: base.map((tool) => ({ ...tool, status: 'done' })), degradations: [] },
    { final: true },
  );
  assert.ok(!allDone.includes('个工具'), 'a clean run adds no line at all');
});

await test('a single tool does not get an overview, because the row already says it', () => {
  const one = panel.processDetailMarkdown(
    { tools: [{ name: 'read', status: 'done' }], degradations: [] },
    { final: true },
  );
  assert.equal(one, '');
});

await test('the detail sections keep a stable order, and the plan is not one of them', () => {
  const markdown = panel.processDetailMarkdown({
    todos: [{ content: 'a', status: 'pending' }],
    changes: { total: 1, added: 2, deleted: 1, files: [{ display: 'a.js', added: 2, deleted: 1 }] },
    interactions: [{ kind: 'approval', status: 'answered', title: 'x' }],
    skills: { used: ['pdf'] },
    degradations: ['沙箱降级'],
    tools: [],
  });
  const order = ['**人机协作**', '**使用技能**', '**降级说明**'].map((heading) => markdown.indexOf(heading));
  assert.ok(order.every((index) => index >= 0), `every section is present: ${markdown.slice(0, 180)}`);
  assert.deepEqual(order, [...order].sort((left, right) => left - right), 'and in that order');
  assert.ok(!markdown.includes('**改动**'), 'files render in the code block, not in this note');
  // The plan is the spine of the work log; repeating it here would print it twice on one card.
  assert.ok(!markdown.includes('**计划**'), 'the plan is not duplicated as a detail section');
});

// ── the action bar ─────────────────────────────────────────────────────────────────






await test('a failed turn reports the reason in red and still offers a retry', () => {
  const card = stream.finalizedCard(
    stateOf({
      running: false,
      outcome: 'error',
      errorText: '模型返回了 429',
      recovery: { cardId: 'c1', sessionId: 's1' },
    }),
  );
  assertCardIsLegal(card, 'error');
  const serialized = JSON.stringify(card.body);
  assert.ok(serialized.includes('429'), 'the reason is on the card');
  assert.ok(serialized.includes('重试'), 'retry is available');
  // Nonce-bearing, like every other control: the SDK deduplicates clicks on the serialized value, so
  // a bare `retry` on a card retried twice was swallowed before the plugin saw the second one.
  assert.ok(serialized.includes(`"action":"${recovery.ACTION_RETRY}#`), 'and it is a retry callback');
  assert.ok(
    actionValues(card).some((value) => readAction(value)?.action === recovery.ACTION_RETRY),
    'which `readAction` normalises back to the bare action',
  );
  assert.ok(!serialized.includes('thumbsup'), 'there is nothing to rate');
});

await test('a finished desktop card keeps the model beside the result', () => {
  const card = stream.finalizedCard(
    stateOf({
      running: false,
      outcome: 'success',
      elapsedMs: 321_000,
      clientType: 'pc',
      tail: stream.modelTailElements({
        model: 'grok-4.7',
        reasoningEffort: 'high',
        meta: '上下文 42%',
      }),
    }),
  );
  assertCardIsLegal(card, 'finish-bar');
  const bar = elementOf(card, 'finish_bar');
  assert.ok(bar, 'the result and the model share one footer');
  assert.equal(bar.horizontal_align, 'left');
  assert.equal(bar.columns.length, 2);
  assert.ok(
    bar.columns.every((column) => column.width === 'auto'),
    'neither side is pushed to the far edge',
  );
  assert.equal(bar.columns[0].elements[0].text_size, 'notation', 'the result matches the model line');
  const shown = unescape(extractText(card));
  assert.ok(shown.includes('任务已完成') && shown.includes('用时 5 分 21 秒'));
  assert.ok(shown.includes('grok-4.7') && shown.includes('上下文 42%'));
});

await test('an opened chain keeps the recent calls and shortens their paths', () => {
  const tools = Array.from({ length: 20 }, (_, index) => ({
    name: index % 2 === 0 ? 'read' : 'grep',
    status: 'done',
    detail:
      index % 2 === 0
        ? '/Users/example/Desktop/projects/agent-run/dsh-plugin-feishu/src/channels/feishu/bridge/inbound.ts'
        : 'sanitizeModelSessionTitle',
  }));
  const chain = worklog.buildChainSteps({
    tools,
    clientType: 'pc',
    thoughts: tools.map((_, index) => ({ text: `第 ${index} 句说明这轮在找什么，后面还有很长的补充。`, toolIndex: index })),
  });
  assert.ok(chain.steps.length > 0 && chain.steps.length <= 13, `recent window: ${chain.steps.length}`);
  assert.match(chain.omitText, /^较早的 \d+ 次调用已省略$/);
  const shown = JSON.stringify(chain.steps);
  assert.ok(shown.includes('…/bridge/inbound.ts'), shown.slice(0, 240));
  assert.ok(!shown.includes('/Users/example/Desktop'));
});

await test('a finalized card closes streaming mode and drops the stop control', () => {
  const card = stream.finalizedCard(stateOf({ running: false, outcome: 'success', statusText: '已完成', elapsedMs: 130_000 }));
  assert.equal(card.config.streaming_mode, false, 'streaming is closed');
  const serialized = JSON.stringify(card);
  assert.ok(!serialized.includes('stop_button'), 'and the stop control is gone');
  assert.ok(serialized.includes('任务已完成'), 'the tail says the task is done');
  assert.ok(serialized.includes('succeed_filled'), 'the green check is the line under the answer');
  assert.ok(serialized.includes('用时 2 分 10 秒'), 'the clock is in minutes and seconds');
  assert.ok(!serialized.includes('● 已完成'), 'the old completion line is gone');
});

await test('workspace and deep file paths preserve filenames in tool details and changesSection, and ACP diff counts strip unchanged context', async () => {
  const { toolCallDetail } = await import('../../dist/channels/feishu/cards/stream/toolview.js');
  const { extractAcpToolResult } = await import('../../dist/engines/acp/client.js');
  const cwd = process.cwd();
  const absP1 = `${cwd}/src/channels/feishu/cards/process/worklog.js`;
  const absP2 = `${cwd}/src/channels/feishu/bridge/reply/tail.js`;
  const deepExternal = '/Users/other/workspace/deep/nested/directory/structure/packages/core/src/components/Button.tsx';

  assert.equal(toolCallDetail('edit', { file_path: absP1 }), 'src/channels/feishu/cards/process/worklog.js');
  assert.equal(toolCallDetail('read', { file_path: absP2 }), 'src/channels/feishu/bridge/reply/tail.js');
  assert.ok(toolCallDetail('edit', { file_path: deepExternal }).endsWith('Button.tsx'));

  const obs = panel.observedChanges([
    { name: 'edit', status: 'done', args: { file_path: absP1, old_string: 'a', new_string: 'b\nc' } },
    { name: 'edit', status: 'done', detail: 'src/channels/feishu/cards/process/worklog.js', args: { file_path: 'src/channels/feishu/cards/process/worklog.js', old_string: 'c', new_string: 'd' } },
    { name: 'edit', status: 'done', args: { file_path: deepExternal, old_string: '1', new_string: '2' } },
  ]);
  assert.equal(obs?.total, 2, 'relative and cwd-absolute paths to the same file deduplicate');
  const renderedChanges = panel.changesSection(obs);
  assert.ok(renderedChanges.includes('worklog.js'), 'workspace filename is visible in changesSection');
  assert.ok(renderedChanges.includes('Button.tsx'), 'deep external filename is preserved via left-truncation');

  const diffResult = extractAcpToolResult({
    status: 'completed',
    content: [
      {
        type: 'diff',
        oldText: Array.from({ length: 40 }, (_, i) => `ctx ${i}`).join('\n'),
        newText: [...Array.from({ length: 40 }, (_, i) => `ctx ${i}`), 'added 1', 'added 2'].join('\n'),
      },
    ],
  });
  assert.equal(diffResult.text, '+2 −0 行', 'unchanged context lines are excluded from ACP diff summary');
});

await test('dual-mode renderWorkLog adapts line width budget and detail expansion between PC and mobile', async () => {
  const todos = [
    { content: '第一阶段检查与深度分析工作区代码结构以及跨模块依赖关系确保完整覆盖', status: 'completed' },
    { content: '第二阶段实现多端差异化流式输出与移动端紧凑卡片体验优化', status: 'in_progress' },
  ];
  const tools = Array.from({ length: 10 }, (_, idx) => ({
    name: 'bash',
    status: 'done',
    detail: `/Users/developer/workspace/project/packages/module-a/src/very-long-file-name-${idx}.js`,
    summary: '执行通过，共处理 12 个子项并输出结果',
    durationMs: 350,
    todoIndex: idx < 5 ? 0 : 1,
  }));

  const pcLog = panel.renderWorkLog({ tools, todos, clientType: 'pc' });
  const mobileLog = panel.renderWorkLog({ tools, todos, clientType: 'mobile' });

  assert.ok(
    panel.visualLines(pcLog, 'pc') <= panel.LAYOUT_PROFILE.pc.windowLines,
    'PC worklog fits within PC windowLines budget',
  );
  assert.ok(
    panel.visualLines(mobileLog, 'mobile') <= panel.LAYOUT_PROFILE.mobile.windowLines,
    'Mobile worklog fits within mobile windowLines budget',
  );
  // PC allows up to 6 detail rows per task, so all 5 bash calls under each task fit without folding
  assert.ok(!pcLog.includes('还有'), 'PC wide mode expands all 5 rows under each task without folding');
  // Mobile compact mode truncates long paths while preserving basename (`…/src/very-long-file-name-0.js`)
  assert.ok(
    mobileLog.includes('very-long-file-name-'),
    'Mobile compact mode preserves file basename on long paths',
  );

  // Process summary adapts between PC full detail and mobile compact header
  const summaryInput = {
    stepCount: 3,
    toolCount: 8,
    changedFiles: 4,
    added: 32,
    deleted: 10,
    skillCount: 1,
    interactionCount: 1,
  };
  const pcSummary = panel.processSummary({ ...summaryInput, clientType: 'pc' });
  const mobileSummary = panel.processSummary({ ...summaryInput, clientType: 'mobile' });
  assert.ok(pcSummary.includes('(+32 −10)') && pcSummary.includes('1 个技能'), 'PC summary shows full diff counts and secondary counters');
  assert.equal(mobileSummary, '3 步 · 8 工具 · 改 4 文件', 'Mobile summary stays compact to prevent header wrapping');

  // Detail markdown (changesSection) adapts file count and path length between PC and mobile
  const changeSummary = {
    total: 7,
    added: 120,
    deleted: 30,
    files: Array.from({ length: 7 }, (_, i) => ({
      path: `packages/deep-subpackage/src/components/feature-${i}/LongComponentName${i}.tsx`,
      added: 15,
      deleted: 4,
    })),
  };
  const pcCode = JSON.stringify(codeblock.codeChangesElement(changeSummary, { clientType: 'pc' }));
  const mobileCode = JSON.stringify(codeblock.codeChangesElement(changeSummary, { clientType: 'mobile' }));
  assert.ok(pcCode.includes('LongComponentName6.tsx') && !pcCode.includes('另有'), 'PC code block shows all 7 changed files without folding');
  assert.ok(mobileCode.includes('另有 3 个文件'), 'Mobile code block folds changed files beyond 4 to stay compact');

  // Context header, live status bar, and tail stats adapt between PC and mobile
  const { contextElements } = await import('../../dist/channels/feishu/cards/stream/index.js');
  const { statusText } = await import('../../dist/channels/feishu/bridge/reply/render.js');
  const { replyStatsLine } = await import('../../dist/channels/feishu/cards/stream/stats.js');
  const longTitle = '这是一个非常长的会话标题用于测试在移动端和桌面端顶栏的截断表现差异';
  const headerText = (element) => harness.headerLines(element).join('\n');
  const pcCtx = headerText(contextElements({ workspace: 'dsh-plugin-feishu', sessionTitle: longTitle, clientType: 'pc' })[0]);
  const mobileCtx = headerText(contextElements({ workspace: 'dsh-plugin-feishu', sessionTitle: longTitle, clientType: 'mobile' })[0]);
  assert.ok(pcCtx.includes('dsh-plugin-feishu') && pcCtx.includes('这是一个非常长的会话标题'), 'PC keeps a wider session title');
  assert.ok(mobileCtx.includes('dsh-plugin-feishu') && !mobileCtx.includes('用于测试'), 'mobile clips the title sooner while preserving workspace');
  assert.notEqual(pcCtx, mobileCtx, 'the title budget follows the client profile');

  const longThinking = '正在深入分析跨平台卡片布局下思维链文本、工具调用参数与底部统计栏在不同屏幕宽度下的最佳展示策略';
  const pcStatus = statusText({ running: true, thinkingText: longThinking, clientType: 'pc' });
  const mobileStatus = statusText({ running: true, thinkingText: longThinking, clientType: 'mobile' });
  assert.ok(pcStatus.length > mobileStatus.length, 'PC status bar shows a wider reasoning excerpt than mobile');

  // Run mode stays visible on every reply card: a header tag for non-default modes, a status prefix while running
  const planCtx = headerText(contextElements({ workspace: 'repo', sessionId: 'cursor:abc', mode: 'plan' })[0]);
  const agentCtx = headerText(contextElements({ workspace: 'repo', sessionId: 'cursor:abc' })[0]);
  assert.ok(planCtx.includes("<text_tag color='orange'>Plan</text_tag>"), 'plan mode adds an orange Plan tag to the header');
  assert.ok(planCtx.indexOf('Cursor') < planCtx.indexOf('>Plan<'), 'the mode tag sits after the engine tag');
  assert.ok(!agentCtx.includes('Plan') && !agentCtx.includes('Ask'), 'the default mode adds no tag');
  assert.ok(statusText({ running: true, mode: 'plan', clientType: 'pc' }).startsWith('规划中 · '), 'running plan turn prefixes the status bar');
  assert.ok(!statusText({ running: true, clientType: 'pc' }).includes('规划中'), 'agent mode keeps the status bar unprefixed');
  assert.ok(!statusText({ running: false, mode: 'plan', answer: 'x' }).includes('规划中'), 'a finished card keeps its own vocabulary');

  const statsTotals = { decodeTokens: 586, decodeMs: 2000, cacheReadTokens: 9900, uncachedInputTokens: 100, contextTokens: 45000, contextWindow: 100000 };
  assert.equal(replyStatsLine(statsTotals, { clientType: 'pc' }), '293 tok/s · 缓存命中 99% · 上下文 45%');
  assert.equal(replyStatsLine(statsTotals, { clientType: 'mobile' }), 'Ctx 45%');

  // 8-step plan with many tools under each step: PC keeps all 8 plan titles, filters out todo_write rows,
  // caps each step's details, and keeps total worklog within PC windowLines without wrapping
  const eightTodos = Array.from({ length: 8 }, (_, idx) => ({
    content: `计划步骤 ${idx + 1}：优化飞书卡片在桌面端的单行容量与折叠区高度控制策略`,
    status: idx < 7 ? 'completed' : 'in_progress',
  }));
  const manyPlanTools = [];
  for (let s = 0; s < 8; s += 1) {
    manyPlanTools.push({ name: 'todo_write', status: 'done', detail: '8 项', todoIndex: s, durationMs: 20 });
    for (let k = 0; k < 5; k += 1) {
      manyPlanTools.push({
        name: k % 2 === 0 ? 'edit' : 'bash',
        status: 'done',
        detail: `/Users/example/Desktop/projects/agent-run/dsh-plugin-feishu/src/channels/feishu/cards/process/module-${s}-${k}.ts`,
        args: {
          file_path: `/Users/example/Desktop/projects/agent-run/dsh-plugin-feishu/src/channels/feishu/cards/process/module-${s}-${k}.ts`,
        },
        summary: k % 2 === 0 ? '+18 −4 行' : 'exit 0',
        durationMs: 420,
        todoIndex: s,
      });
    }
  }
  const eightPlanLog = panel.renderWorkLog({ tools: manyPlanTools, todos: eightTodos, maxLines: 18, clientType: 'pc' });
  assert.ok(!eightPlanLog.includes('更新计划'), 'todo_write rows are excluded from plan worklog spine');
  for (let s = 1; s <= 8; s += 1) {
    assert.ok(eightPlanLog.includes(`计划步骤 ${s}`), `plan step ${s} title is preserved`);
  }
  assert.ok(
    panel.visualLines(eightPlanLog, 'pc') <= 18,
    `8-step plan worklog fits within maxLines (${panel.visualLines(eightPlanLog, 'pc')} <= 18)`,
  );
});


await test('a 即时提醒 clear that fails is not retried on every message', async () => {
  // A Feishu outage used to cost one API call per incoming message in that chat, because a failed
  // blind clear left the chat unknown. It now waits before asking again.
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async () => {
      calls.push(Date.now());
      throw new Error('500 internal error');
    },
  };
  const { replies } = createReplies({}, { openApi });
  for (const id of ['om_1', 'om_2', 'om_3']) {
    replies.noteTrigger(KEY, { chatId: KEY, messageId: id, chatType: 'group', senderId: 'ou_1', text: '继续' });
    await settle();
  }
  assert.equal(calls.length, 1, 'three messages during an outage cost one call');
  // Once the wait is over the chat is asked again
  replies.feedClearRetryAt.set(KEY, Date.now() - 1);
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_4', chatType: 'group', senderId: 'ou_1', text: '继续' });
  await settle();
  assert.equal(calls.length, 2, 'and retried after the wait');
});

await test('a group 即时提醒 badge that outlived the process is still cleared, and an unknown chat costs one call', async () => {
  // The badge lives on the chat, not on this process: a group pinned by the previous process is
  // invisible to `feedPinned` after a restart, and the reader has no UI to dismiss it — a chat feed
  // card belongs to the app. Gating the clear on "we remember pinning it" is what left groups stuck
  // at the top of the message list.
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive, options) => {
      calls.push({ chatId, userIds, timeSensitive, chatType: options?.chatType });
      return {};
    },
  };
  const { replies } = createReplies({}, { openApi });
  const message = (messageId) =>
    replies.noteTrigger(KEY, {
      chatId: KEY,
      messageId,
      chatType: 'group',
      senderId: 'ou_1',
      text: '继续',
    });

  message('om_1');
  await settle();
  assert.deepEqual(
    calls.map((call) => [call.chatId, call.timeSensitive, call.chatType]),
    [[KEY, false, 'group']],
    'an unknown chat is cleared, and with the group endpoint',
  );

  // One blind round trip is the budget: a chat nothing has pinned since does not ask again.
  message('om_2');
  await settle();
  assert.equal(calls.length, 1, 'the blind clear is not repeated on every message');

  // A badge this process does set is cleared as soon as the reader speaks.
  assert.equal(await replies.setFeedTimeSensitive(KEY, true), true);
  assert.equal(calls.at(-1).timeSensitive, true, 'the pin went up');
  message('om_3');
  await settle();
  assert.equal(calls.at(-1).timeSensitive, false, 'and comes down on the next message');
  assert.equal(calls.at(-1).chatType, 'group', 'still through the group endpoint');
});

// ── the reader's own feed-pin toggle ───────────────────────────────────────────────

await test('the header pin button toggles the feed badge and mirrors onto every live card', async () => {
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive, options) => {
      calls.push({ chatId, userIds, timeSensitive, chatType: options?.chatType });
      return {};
    },
  };
  const { replies, cardkit } = createReplies({}, { openApi });
  replies.workspaces = { async describe() { return { workspace: 'repo', title: '置顶测试' }; } };
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_pin', chatType: 'group', senderId: 'ou_1', text: '任务' });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-pin' });
  replies.appendText(KEY, '正文内容足够长，让卡片在流式期间打开。'.repeat(4), { streaming: true });
  for (let i = 0; i < 50 && !state.cardId; i++) await settle();
  assert.ok(state.cardId, 'the live card is open');

  // The button is on the header, unpinned, and its value names the conversation.
  const header = elementOf(cardkit.cardFor(), 'context');
  const buttons = [];
  walkElements([header], (el) => { if (el.tag === 'button') buttons.push(el); });
  assert.equal(buttons.length, 1, 'one pin button on the header');
  assert.equal(buttons[0].icon.token, 'pin_outlined', 'unpin state is the grey outline');
  const value = readAction(buttons[0].behaviors[0].value);
  assert.equal(value.action, 'feedpin');
  assert.equal(value.ck, KEY);
  assert.equal(value.on, 1, 'an unpinned button asks to pin');

  // Click it through the real action router: the badge goes up, the button turns filled blue.
  const { createRouter } = harness;
  const { router } = createRouter({ replies });
  const response = router.dispatch({
    chatId: KEY,
    chatType: 'group',
    operator: { openId: 'ou_1' },
    action: { value: buttons[0].behaviors[0].value },
  });
  assert.equal(response?.toast?.type, 'info');
  await settle(); await settle();
  assert.equal(calls.at(-1).timeSensitive, true, 'the badge went up');
  assert.deepEqual(calls.at(-1).userIds, ['ou_1'], 'scoped to the clicker');
  assert.equal(state.feedPinned, true, 'the state mirrors the badge');
  const pinnedHeader = elementOf(cardkit.cardFor(), 'context');
  const pinnedButtons = [];
  walkElements([pinnedHeader], (el) => { if (el.tag === 'button') pinnedButtons.push(el); });
  assert.equal(pinnedButtons[0].icon.token, 'pin_filled', 'pinned state is the filled pin');
  assert.equal(pinnedButtons[0].icon.color, 'blue');
  assert.equal(readAction(pinnedButtons[0].behaviors[0].value).on, 0, 'a pinned button asks to unpin');

  // Click again: the badge comes down even though the blind-clear dedupe already saw this chat.
  const response2 = router.dispatch({
    chatId: KEY,
    chatType: 'group',
    operator: { openId: 'ou_1' },
    action: { value: pinnedButtons[0].behaviors[0].value },
  });
  assert.equal(response2?.toast?.type, 'info');
  await settle(); await settle();
  assert.equal(calls.at(-1).timeSensitive, false, 'the manual unpin went through');
  assert.equal(state.feedPinned, false);
});

await test('a click in a group unpins through the group endpoint, for the clicker', async () => {
  // The card click carries no chat type, and the old fallback guessed it from a colon in the
  // conversation key — which keys no longer have. Every group click was sent to the p2p endpoint, so
  // the group's pin never came down.
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive, options) => {
      calls.push({ chatId, userIds, timeSensitive, chatType: options?.chatType });
      return {};
    },
  };
  const { replies } = createReplies({}, { openApi });
  // The last message came from someone else: the pin must still be the clicker's.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_g', chatType: 'group', senderId: 'ou_other', text: 'hi' });
  const { createRouter } = harness;
  const { router } = createRouter({ replies });
  const click = (on) =>
    router.dispatch({
      chatId: KEY,
      operator: { openId: 'ou_clicker' },
      action: { value: { action: 'feedpin', ck: KEY, on } },
    });

  click(1);
  await settle(); await settle();
  assert.deepEqual(calls.at(-1), { chatId: KEY, userIds: ['ou_clicker'], timeSensitive: true, chatType: 'group' });

  // The pin is manual, so the reader's next message does not take it down.
  const before = calls.length;
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_g2', chatType: 'group', senderId: 'ou_clicker', text: '继续' });
  await settle();
  assert.equal(calls.length, before, 'a manual pin survives the next message');

  click(0);
  await settle(); await settle();
  assert.deepEqual(calls.at(-1), { chatId: KEY, userIds: ['ou_clicker'], timeSensitive: false, chatType: 'group' });
});

await test('a chat nothing local knows asks Feishu for its type before unpinning', async () => {
  const calls = [];
  const openApi = {
    getChat: async () => ({ chat_mode: 'group' }),
    setChatTimeSensitive: async (chatId, userIds, timeSensitive, options) => {
      calls.push({ timeSensitive, chatType: options?.chatType });
      return {};
    },
  };
  const { replies } = createReplies({}, { openApi });
  // The badge is up for this user (a previous process pinned it); the button asks to unpin (`on: 0`)
  // — the direction comes from the click, and the chat type from Feishu when nothing local knows it.
  replies.feedPinned.add('oc_unknown|ou_1');
  assert.equal(await replies.toggleFeedPin('oc_unknown', 'ou_1', undefined, 0), false);
  assert.deepEqual(calls.at(-1), { timeSensitive: false, chatType: 'group' });
});

await test('an auto pin lights the header button, and a finished card is patched too', async () => {
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive) => {
      calls.push(timeSensitive);
      return {};
    },
  };
  const { replies, cardkit } = createReplies({}, { openApi });
  replies.workspaces = { async describe() { return { workspace: 'repo', title: '自动置顶' }; } };
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_auto', chatType: 'group', senderId: 'ou_1', text: '长任务' });
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-auto' });
  replies.appendText(KEY, '正文内容足够长，让卡片在流式期间打开。'.repeat(4), { streaming: true });
  for (let i = 0; i < 50 && !state.cardId; i++) await settle();
  assert.ok(state.cardId);

  // The auto rule (long turn / error / waiting prompt) goes through the same setter.
  assert.equal(await replies.setFeedTimeSensitive(KEY, true), true);
  await settle();
  assert.equal(state.feedPinned, true, 'the live state mirrors the auto pin');
  const buttons = [];
  walkElements([elementOf(cardkit.cardFor(), 'context')], (el) => { if (el.tag === 'button') buttons.push(el); });
  assert.equal(buttons[0].icon.token, 'pin_filled', 'the auto pin lit the button');

  // Finish the turn, then clear: the finished card's button must dim through the late-patch path.
  replies.finalize(KEY, { reason: 'completed' });
  await state.finishPromise;
  await settle();
  assert.equal(await replies.clearFeedTimeSensitive(KEY, 'ou_1', 'group'), true);
  await settle(); await settle();
  const finishedButtons = [];
  walkElements([elementOf(cardkit.cardFor(), 'context')], (el) => { if (el.tag === 'button') finishedButtons.push(el); });
  assert.equal(finishedButtons[0].icon.token, 'pin_outlined', 'the finished card button dimmed after the clear');
});

await test('a filled pin button clears the badge even when the process never pinned it', async () => {
  // The reported bug: the button rendered filled (badge up from a previous process, or pinned for
  // another member), the clicker asked to unpin (`on: 0`), but the toggle decided from the
  // process-wide `feedPinned` set — empty — and PINNED AGAIN. The toast said 「已取消置顶」 while
  // the badge went up. The button's `on` must decide the direction.
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive, options) => {
      calls.push({ chatId, userIds, timeSensitive, chatType: options?.chatType });
      return {};
    },
  };
  const { replies } = createReplies({}, { openApi });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_x', chatType: 'group', senderId: 'ou_other', text: '任务' });
  await settle();
  // The blind clear on the trigger names ou_other, not the clicker.
  assert.deepEqual(calls.at(-1).userIds, ['ou_other']);
  assert.equal(replies.feedPinned.has(`${KEY}|ou_1`), false, 'the process never pinned this chat for the clicker');

  // The clicker's button says pinned (on: 0 = asks to unpin). It must CLEAR, for the clicker.
  const result = await replies.toggleFeedPin(KEY, 'ou_1', 'group', 0);
  assert.equal(result, false, 'the toggle reports unpinned');
  assert.equal(calls.at(-1).timeSensitive, false, 'the API call cleared, not pinned again');
  assert.deepEqual(calls.at(-1).userIds, ['ou_1'], 'scoped to the clicker, not the turn sender');

  // And an explicit pin (on: 1) goes to the clicker too, not the turn's sender.
  const result2 = await replies.toggleFeedPin(KEY, 'ou_1', 'group', 1);
  assert.equal(result2, true);
  assert.equal(calls.at(-1).timeSensitive, true);
  assert.deepEqual(calls.at(-1).userIds, ['ou_1'], 'the manual pin names the clicker');
});

await test('one member clearing does not swallow another member\'s blind clear', async () => {
  // The dedupe used to be keyed by chat alone: member A's message cleared A's badge and marked the
  // whole chat "cleared", so member B — whose per-user badge was still up — never got a clear call.
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive) => {
      calls.push({ userIds, timeSensitive });
      return {};
    },
  };
  const { replies } = createReplies({}, { openApi });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_a', chatType: 'group', senderId: 'ou_a', text: '问题' });
  await settle();
  assert.deepEqual(calls.at(-1), { userIds: ['ou_a'], timeSensitive: false });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_b', chatType: 'group', senderId: 'ou_b', text: '问题' });
  await settle();
  assert.deepEqual(calls.at(-1), { userIds: ['ou_b'], timeSensitive: false }, 'B gets their own clear');
  // Still one blind call per (chat, user): A speaking again does not re-ask.
  const before = calls.length;
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_a2', chatType: 'group', senderId: 'ou_a', text: '继续' });
  await settle();
  assert.equal(calls.length, before, 'A is not asked twice');
});

await test('a group pin click without event.chatType still goes to the group endpoint', async () => {
  // The SDK's CardActionEvent has no chatType, and a plain group conversation key is the bare
  // `oc_...` id — the ':' heuristic sent every group click down the p2p endpoint, pinning the
  // bot's private chat instead of the group. The trigger's chatType (or the oc_ prefix) decides.
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive, options) => {
      calls.push({ chatId, userIds, timeSensitive, chatType: options?.chatType });
      return {};
    },
  };
  const { replies } = createReplies({}, { openApi });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_g', chatType: 'group', senderId: 'ou_1', text: '任务' });
  await settle();
  const { createRouter } = harness;
  const { router } = createRouter({ replies });
  // No chatType on the event — exactly what the SDK delivers.
  const response = router.dispatch({
    chatId: KEY,
    operator: { openId: 'ou_1' },
    action: { value: { action: 'feedpin', ck: KEY, on: 1 } },
  });
  assert.equal(response?.toast?.type, 'info');
  await settle(); await settle();
  assert.equal(calls.at(-1).timeSensitive, true, 'the pin went up');
  assert.equal(calls.at(-1).chatType, 'group', 'through the group endpoint, not p2p');
  assert.deepEqual(calls.at(-1).userIds, ['ou_1']);
});

// ── manual ownership: the button hands the badge to the reader, permanently ────────

await test('a manual pin survives every automatic clear and pin', async () => {
  // The reported bug: the reader pins by hand, then their next message's blind clear (or a HITL
  // settle) takes the badge straight down. Once the button has been pressed, the (chat, user) pair
  // belongs to the reader — no automatic rule may move their badge, in either direction.
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive) => {
      calls.push({ userIds, timeSensitive });
      return {};
    },
  };
  const feedPins = createFeedPins();
  const { replies } = createReplies({}, { openApi, feedPins });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_m1', chatType: 'group', senderId: 'ou_1', text: '任务' });
  await settle();
  assert.equal(await replies.toggleFeedPin(KEY, 'ou_1', 'group', 1), true);
  assert.equal(feedPins.isManual(KEY, 'ou_1'), true, 'the successful click recorded ownership');
  const pinnedCalls = calls.length;

  // The reader speaks again: the blind clear must not touch their badge.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_m2', chatType: 'group', senderId: 'ou_1', text: '继续' });
  await settle();
  // A prompt settles (the HITL clear path) and a long turn ends (the auto pin path).
  assert.equal(await replies.setFeedTimeSensitive(KEY, false), false);
  assert.equal(await replies.setFeedTimeSensitive(KEY, true), false);
  assert.equal(await replies.clearFeedTimeSensitive(KEY, 'ou_1', 'group'), false);
  assert.equal(calls.length, pinnedCalls, 'no automatic rule made an API call for the manual owner');

  // Another member's badge is untouched by this ownership: their auto clear still goes out.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_b1', chatType: 'group', senderId: 'ou_b', text: '问题' });
  await settle();
  assert.deepEqual(calls.at(-1), { userIds: ['ou_b'], timeSensitive: false }, 'B keeps the automatic rules');
});

await test('a manual unpin is permanent too: the auto rules never pin the badge again', async () => {
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive) => {
      calls.push({ userIds, timeSensitive });
      return {};
    },
  };
  const feedPins = createFeedPins();
  const { replies } = createReplies({}, { openApi, feedPins });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_u1', chatType: 'group', senderId: 'ou_1', text: '任务' });
  await settle();
  // The button rendered filled (a badge from a previous process); the reader asks to unpin.
  assert.equal(await replies.toggleFeedPin(KEY, 'ou_1', 'group', 0), false);
  assert.equal(feedPins.isManual(KEY, 'ou_1'), true);
  assert.equal(feedPins.isPinned(KEY, 'ou_1'), false);
  const after = calls.length;
  // Long turn / error / waiting prompt: the auto pin must not bring the badge back.
  assert.equal(await replies.setFeedTimeSensitive(KEY, true), false);
  assert.equal(calls.length, after, 'the auto pin stays away from a manual owner');
  // Only the button can pin it again.
  assert.equal(await replies.toggleFeedPin(KEY, 'ou_1', 'group', 1), true);
  assert.equal(calls.at(-1).timeSensitive, true);
});

await test('a failed manual click does not claim ownership', async () => {
  const openApi = {
    setChatTimeSensitive: async () => {
      throw new Error('500 internal error');
    },
  };
  const feedPins = createFeedPins();
  const { replies } = createReplies({}, { openApi, feedPins });
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_f1', chatType: 'group', senderId: 'ou_1', text: '任务' });
  await settle();
  assert.equal(await replies.toggleFeedPin(KEY, 'ou_1', 'group', 1), undefined);
  assert.equal(feedPins.isManual(KEY, 'ou_1'), false, 'a failed click leaves the pair with the auto rules');
});

await test('manual ownership survives a restart: no blind clear, button opens filled', async () => {
  // The blind clear exists to reach badges that outlived their process — with in-memory ownership
  // the first message after a reload would take down the reader's manual pin. The durable record
  // is what makes the ownership rule hold across the restart.
  const calls = [];
  const openApi = {
    setChatTimeSensitive: async (chatId, userIds, timeSensitive) => {
      calls.push({ userIds, timeSensitive });
      return {};
    },
  };
  const feedPins = createFeedPins();
  const first = createReplies({}, { openApi, feedPins });
  first.replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_r1', chatType: 'group', senderId: 'ou_1', text: '任务' });
  await settle();
  assert.equal(await first.replies.toggleFeedPin(KEY, 'ou_1', 'group', 1), true);

  // A new instance over the same durable record — exactly what a reload builds.
  const reloaded = createFeedPins(feedPins.rows());
  const second = createReplies({}, { openApi, feedPins: reloaded });
  const before = calls.length;
  second.replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_r2', chatType: 'group', senderId: 'ou_1', text: '继续' });
  await settle();
  assert.equal(calls.length, before, 'the post-restart blind clear leaves the manual pin alone');
  const state = second.replies.ensure({ conversationKey: KEY, sessionId: 'session-reload' });
  assert.equal(state.feedPinned, true, 'the new card button opens filled from the durable decision');
});

await test('the durable feed-pin record round-trips through disk', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { openFeedPins } = await import('../../dist/channels/feishu/bridge/reply/feed.js');
  const dir = mkdtempSync(join(tmpdir(), 'feishu-feed-pins-'));
  try {
    const store = await openFeedPins({ dir });
    assert.equal(store.isManual(KEY, 'ou_1'), false);
    store.set(KEY, 'ou_1', true);
    store.set(KEY, 'ou_2', false);
    await store.dispose();
    const reopened = await openFeedPins({ dir });
    assert.equal(reopened.isManual(KEY, 'ou_1'), true);
    assert.equal(reopened.isPinned(KEY, 'ou_1'), true, 'a manual pin reads back pinned');
    assert.equal(reopened.isManual(KEY, 'ou_2'), true);
    assert.equal(reopened.isPinned(KEY, 'ou_2'), false, 'a manual unpin is ownership too');
    assert.equal(reopened.isManual(KEY, 'ou_3'), false);
    await reopened.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── the plan's progress bar ────────────────────────────────────────────────────────

await test('plan progress counts the model\'s own steps, half credit for the one in progress', async () => {
  const progress = await import('../../dist/channels/feishu/cards/stream/plan-progress.js');
  assert.equal(progress.planProgressOf([]), undefined, 'no plan, no bar: a fabricated denominator would lie');
  assert.equal(progress.planProgressOf(undefined), undefined);
  const p = progress.planProgressOf([
    { content: 'a', status: 'completed' },
    { content: 'b', status: 'in_progress' },
    { content: 'c', status: 'pending' },
    { content: 'd', status: 'pending' },
  ]);
  assert.equal(p.done, 1);
  assert.equal(p.total, 4);
  assert.equal(p.activeIndex, 1);
  assert.equal(p.ratio, 0.375, 'one done plus half of the one running, over four');
  assert.equal(p.percent, 38);
  const all = progress.planProgressOf([{ status: 'completed' }, { status: 'completed' }]);
  assert.equal(all.ratio, 1);
  assert.equal(all.percent, 100);
});

await test('plan progress draws one cell per step, and caps a long plan at twenty ranged cells', async () => {
  const progress = await import('../../dist/channels/feishu/cards/stream/plan-progress.js');
  const plan = (n, done) =>
    Array.from({ length: n }, (_, i) => ({ content: `s${i}`, status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending' }));
  assert.deepEqual(progress.segmentFills(plan(5, 2)), ['sc_blue', 'sc_blue', 'sc_purple', 'cus-0', 'cus-0']);
  const long = progress.segmentFills(plan(61, 54));
  assert.equal(long.length, progress.MAX_SEGMENTS, 'a 61-step plan still draws twenty cells');
  assert.equal(long.filter((f) => f === 'sc_purple').length, 1, 'exactly one cell holds the current step');
  assert.ok(long.indexOf('sc_purple') > long.lastIndexOf('sc_blue'), 'done cells come before the current one');
  // A range is done only when every step in it is: 3 steps over 2 cells, the first two done.
  assert.deepEqual(progress.segmentFills(plan(3, 2)), ['sc_blue', 'sc_blue', 'sc_purple']);
});

await test('the progress bar is a fixed-height panel on a legal card, no chart', async () => {
  const progress = await import('../../dist/channels/feishu/cards/stream/plan-progress.js');
  const card = stream.streamingCard(
    stateOf({
      answer: '正文',
      todos: [
        { content: '定位问题', status: 'completed' },
        { content: '改代码', status: 'in_progress' },
        { content: '补测试', status: 'pending' },
      ],
    }),
  );
  assertCardIsLegal(card, 'progress bar card');
  const bar = elementOf(card, progress.PLAN_PROGRESS_ELEMENT_ID);
  assert.ok(bar, 'the bar is on the card');
  assert.equal(bar.tag, 'interactive_container');
  const json = JSON.stringify(bar);
  assert.ok(!json.includes('"chart"'), 'no chart: its size followed the card width');
  assert.ok(!json.includes('aspect_ratio'), 'nothing in it scales with the card width');
  assert.ok(json.includes('计划进度'), 'the header names it');
  assert.ok(json.includes('1 / 3 步'), 'and counts the steps');
  assert.ok(json.includes('50%'), '1 done + 0.5 running over 3');
  assert.ok(json.includes('第 2 步 · 改代码'), 'the caption names the step being worked on');
  // No plan → no bar at all.
  const bare = stream.streamingCard(stateOf({ answer: '正文' }));
  assert.equal(elementOf(bare, progress.PLAN_PROGRESS_ELEMENT_ID), undefined);
});

await test('the finished card keeps the bar as a summary, not a live readout', async () => {
  const progress = await import('../../dist/channels/feishu/cards/stream/plan-progress.js');
  const card = stream.finalizedCard(
    stateOf({
      running: false,
      outcome: 'success',
      answer: '完成了',
      todos: [
        { content: 'a', status: 'completed' },
        { content: 'b', status: 'completed' },
        { content: 'c', status: 'pending' },
      ],
    }),
  );
  assertCardIsLegal(card, 'finished progress card');
  const bar = elementOf(card, progress.PLAN_PROGRESS_ELEMENT_ID);
  assert.ok(bar, 'the final bar is on the finished card');
  const json = JSON.stringify(bar);
  assert.ok(json.includes('67%'));
  assert.ok(json.includes('3 步 · 完成 2 步'), 'the header switches to the final tally');
  assert.ok(json.includes('其余 1 步未执行'));
  assert.ok(!json.includes('进行中'), 'nothing is in progress on a finished card');
  assert.equal(
    blocksOf(card).filter((element) => element.element_id === progress.PLAN_PROGRESS_ELEMENT_ID).length,
    1,
    'exactly one progress row',
  );
});

// ── the background-task row ────────────────────────────────────────────────────────

await test('the background-task row is one atomic line: count, state, oldest age', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  assert.equal(bg.bgTasksElement({ bgTasks: [] }), undefined, 'no tasks, no row — 「后台 0 项」 would be noise');
  assert.equal(bg.bgTasksElement({}), undefined);
  const now = 1_000_000;
  const running = bg.bgTasksElement({
    now,
    bgTasks: [
      { id: 'a', name: 'build', state: 'running', spawnedAt: now - 185_000 },
      { id: 'b', name: 'tail', state: 'running', spawnedAt: now - 60_000 },
      { id: 'c', name: 'migrate', state: 'completed', spawnedAt: now - 300_000 },
    ],
  });
  const text = JSON.stringify(running);
  assert.ok(text.includes('2 项运行中'), 'the running count leads');
  assert.ok(text.includes('1 项已完成'), 'settled tasks are acknowledged, not hidden');
  assert.ok(text.includes('最久 3 分'), 'the oldest running age is the health signal');
  // All settled: the row switches to the terminal wording, never a spinner.
  const done = bg.bgTasksElement({ now, bgTasks: [{ id: 'a', state: 'completed', spawnedAt: now - 1000 }] });
  assert.ok(JSON.stringify(done).includes('1 项全部完成'));
  const failed = bg.bgTasksElement({ now, bgTasks: [{ id: 'a', state: 'failed', spawnedAt: now - 1000 }] });
  assert.ok(JSON.stringify(failed).includes('1 项失败'), 'failure is named, not colour-only');
});

await test('the background-task row rides the streaming card in the live-state group', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  const card = stream.streamingCard(
    stateOf({
      answer: '正文',
      bgTasks: [{ id: 'a', name: 'sleep 20', state: 'running', spawnedAt: Date.now() - 5000 }],
    }),
  );
  assertCardIsLegal(card, 'background task card');
  const row = elementOf(card, bg.BG_TASKS_ELEMENT_ID);
  assert.ok(row, 'the row is on the card');
  assert.ok(JSON.stringify(row).includes('1 项运行中'));
  // Order: ring (when present) → bg tasks → goal → queue → status bar.
  const withRing = stream.streamingCard(
    stateOf({
      answer: '正文',
      todos: [{ content: 'a', status: 'in_progress' }],
      bgTasks: [{ id: 'a', state: 'running', spawnedAt: Date.now() }],
    }),
  );
  const ids = blocksOf(withRing).map((element) => element.element_id).filter(Boolean);
  assert.ok(
    ids.indexOf('plan_progress_ring') < ids.indexOf(bg.BG_TASKS_ELEMENT_ID),
    'the ring stays above the background row',
  );
  // No tasks → no row at all.
  const bare = stream.streamingCard(stateOf({ answer: '正文' }));
  assert.equal(elementOf(bare, bg.BG_TASKS_ELEMENT_ID), undefined);
});

await test('the task panel carries one row per task with a stop control only while stoppable', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  const now = 1_000_000;
  const panel = bg.bgTasksElement({
    now,
    scope: { conversationKey: 'ck-test' },
    bgTasks: [
      { id: 'a', name: 'build', state: 'running', canStop: true, spawnedAt: now - 60_000 },
      { id: 'b', name: 'monitor', state: 'running', canStop: false, spawnedAt: now - 30_000 },
      { id: 'c', name: 'migrate', state: 'completed', spawnedAt: now - 300_000 },
      { id: 'd', name: 'stopping one', state: 'stopping', canStop: true, spawnedAt: now - 10_000 },
    ],
  });
  assert.equal(panel.tag, 'collapsible_panel');
  assert.equal(panel.expanded, false, 'collapsed by default — the header is the glance');
  assert.equal(panel.elements.length, 4, 'one row per task');
  const json = JSON.stringify(panel);
  const stops = (json.match(/bg_task_stop/g) ?? []).length;
  assert.equal(stops, 1, 'only the running, stoppable, not-yet-stopping task gets a stop button');
  assert.ok(json.includes('停止中…'), 'the stopping task says so');
  assert.ok(json.includes('已完成'), 'the settled task keeps its state');
  // The callback names its own conversation and task.
  const button = panel.elements[0].columns.find((c) => JSON.stringify(c).includes('bg_task_stop'));
  const value = button.elements[0].behaviors[0].value;
  assert.equal(value.ck, 'ck-test');
  assert.equal(value.tid, 'a');
  // No scope (a whole-card render without one) → no buttons, never a dead control.
  const noScope = bg.bgTasksElement({ now, bgTasks: [{ id: 'a', state: 'running', canStop: true, spawnedAt: now }] });
  assert.ok(!JSON.stringify(noScope).includes('bg_task_stop'));
});

await test('no bare standard_icon element anywhere in the task panel — CardKit rejects it (300315)', async () => {
  const bg = await import('../../dist/channels/feishu/cards/stream/bg-tasks.js');
  const panel = bg.bgTasksElement({
    now: 1_000_000,
    scope: { conversationKey: 'ck' },
    bgTasks: [
      { id: 'a', name: 'build', state: 'running', canStop: true, spawnedAt: 940_000 },
      { id: 'b', name: 'done', state: 'completed', spawnedAt: 900_000 },
      { id: 'c', name: 'bad', state: 'failed', spawnedAt: 900_000 },
    ],
  });
  // Walk every element: a standard_icon may only appear as an `icon` property, never as a tagged
  // element in an elements/columns array. The live API rejected exactly that shape (300315).
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'standard_icon') throw new Error('bare standard_icon element: ' + JSON.stringify(node));
    for (const [key, value] of Object.entries(node)) {
      if (key === 'icon') continue; // the legal property slot
      walk(value);
    }
  };
  walk(panel);
  // The state glyphs still exist — as markdown icon properties.
  const json = JSON.stringify(panel);
  assert.ok(json.includes('loading_outlined'), 'running glyph present');
  assert.ok(json.includes('succeed_filled'), 'completed glyph present');
  assert.ok(json.includes('warning_filled'), 'failed glyph present');
});
