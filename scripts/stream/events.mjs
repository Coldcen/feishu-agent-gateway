/**
 * events
 *
 * Part of the streaming-card suite; the runner is `scripts/stream.mjs` and the harness is
 * `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/stream.mjs --only "<a test name>"
 *
 * @module scripts/stream/events
 */

import * as harness from './harness.mjs';

await harness.test('prose split: one-line transitional narration demotes, intermediate replies stay in the body', async () => {
  const { isIntermediateReplyProse } = await import('../../dist/shared/prose.js');
  const { default: assert } = await import('node:assert/strict');
  const narration = [
    '我先查看一下配置文件。',
    '接下来我修改代码',
    '先读取回复管理器并运行验证脚本',
    '先看 A，再看 B，最后跑测试。',
    '现在我修改 src/hub.js。',
  ];
  const reply = [
    '问题出在 frames.ts 的 demote 逻辑上，我已经定位到了。',
    '已经修复完成，测试全部通过。',
    '结论：网关把正文降级进了 CoT。',
    '结果如下：三个用例全部失败。',
    '### 报告\n- a\n- b',
    '我先查看一下配置文件和路由定义，确认事件流转逻辑。\n```js\nconst debug = true;\n```',
    '这是一段很长的中途解释，讲述模型当前对问题的分析判断和理解。它超过了一百六十个汉字，无论如何都应该保留在正文里面，因为它显然不是一句过渡性的操作说明，而是模型对用户的正式回答的一部分，需要被用户看到，而不是被折叠进思维链。为了让长度真正越过门槛，这里再补充几句：网关按显示宽度计算长度，一个汉字算两列，所以三百二十列大约等于一百六十个汉字，英文则大约是三百二十个字母。',
  ];
  // **The work log a long Claude turn writes between tool calls (2026-11-23, MR !55 turn).** Each is
  // two or three sentences, some with a colon, one opening with `!50`. They sat at the top of the
  // answer body ahead of the real reply; they belong in the thinking chain.
  const workLog = [
    'Got it: the file only has to be written before `start`. Simplest is to upload it together with the Manifest in `startBootstrap`, so it lands before every start, including on old sandboxes. Checking the upload path and permissions:',
    '!50 is merged. Starting the change on a new branch from develop.',
    'I kept the file minimal: just `{"sandboxId": "..."}`. The owner key and `sharedSandboxId` are already in metadata, so there\'s no second copy to drift. Updating the tests and the contract next.',
    'Before bumping the version, I\'ll check whether the E2B adapter restricts which paths the file API can write to. The env-var allowlist already tripped us up once.',
    '我先看一下配置文件。然后改代码。',
    '所以我再查一下路由定义。',
    'The old branch was abandoned, so I am rebasing onto develop.',
  ];
  for (const text of workLog) {
    assert.equal(isIntermediateReplyProse(text), false, `work-log narration demotes: ${text.slice(0, 32)}`);
  }
  for (const text of narration) {
    assert.equal(isIntermediateReplyProse(text), false, `narration demotes: ${text}`);
  }
  for (const text of reply) {
    assert.equal(isIntermediateReplyProse(text), true, `intermediate reply stays in body: ${text.slice(0, 24)}`);
  }
});

const {
  assert,
  KEY,
  blocksOf,
  createReplies,
  context: streamContext,
  elementOf,
  extractText,
  join,
  mkdtempSync,
  panel,
  quietLog,
  resolveConfig,
  settle,
  stream,
  test,
  tmpdir,
  unescape,
  writeFileSync,
} = harness;

await test('model-generated session titles are cleaned but never derived from prompt text', async () => {
  const titles = await import('../../dist/shared/session-title.js');
  const { sanitizeModelSessionTitle, isPlaceholderTitle } = titles;

  assert.equal(titles.polishSessionTitle, undefined, 'the local prompt-to-title generator is removed');
  assert.equal(sanitizeModelSessionTitle('### 会话标题：本地安装日志审计。'), '本地安装日志审计');
  assert.equal(sanitizeModelSessionTitle('<session_title>飞书 Codem 交互差距</session_title>'), '飞书 Codem 交互差距');
  assert.equal(sanitizeModelSessionTitle('“折叠区频繁展开”'), '折叠区频繁展开');
  assert.equal(sanitizeModelSessionTitle('OAuth callback HTTP 401\n这行是模型的解释'), 'OAuth callback HTTP 401');
  assert.equal(
    sanitizeModelSessionTitle('你好呀\n\n<system-reminder>\n当前对话运行在飞书（Feishu）渠道\n</system-reminder>'),
    '你好呀',
    'strips injected <system-reminder> blocks from fallback titles',
  );
  assert.equal(sanitizeModelSessionTitle('新会话'), '', 'a model placeholder is not accepted as a real title');
  assert.equal(sanitizeModelSessionTitle('Chat session'), '', 'Claude SDK generic Chat session is treated as placeholder');
  assert.equal(sanitizeModelSessionTitle('New Agent'), '', 'Cursor generic New Agent is treated as placeholder');
  assert.equal(sanitizeModelSessionTitle(''), '');

  for (const placeholder of [
    undefined,
    '',
    '飞书群聊',
    '飞书私聊',
    '飞书对话',
    '新会话',
    'Cursor 会话',
    '[Cursor] 会话',
    'New Agent',
    'Claude 会话',
    'Chat session',
    'Kiro 会话',
    '[Kiro] 会话',
    'DeepSeek 会话',
    'Untitled Chat',
    'a1b2c3d4',
    'dsh-11111111-2222-3333-4444-555555555555',
    'sess_11111111-2222-3333-4444-555555555555',
  ]) {
    assert.equal(isPlaceholderTitle(placeholder), true, String(placeholder));
  }
  assert.equal(isPlaceholderTitle('飞书 Codem 交互差距'), false);

  const longTitle = sanitizeModelSessionTitle(
    'Authentication middleware request timeout while refreshing OAuth callback HTTP 401',
  );
  assert.ok(longTitle.length <= 41, `ASCII model title stays near 40 columns: ${longTitle}`);
  assert.match(longTitle, /…$/, 'an over-long model title is visibly clipped');
});

await test('the card opens with where you are and what this conversation is', async () => {
  // The reader's first question about a reply is where it came from and what it belongs to. A context
  // line under the answer arrives after they have read it; the panel header is a collapse control.
  const { replies, cardkit } = createReplies();
  replies.workspaces = { async describe() { return { workspace: 'dsh-plugin-feishu', title: '优化卡片交互' }; } };
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  // On the **placeholder**, before any work: the wait is when "where am I" is loudest.
  const opened = blocksOf(cardkit.created[0]).map((element) => element.element_id);
  assert.deepEqual(opened, ['context', stream.PROGRESS_ELEMENT_ID], 'header, then the status bar');
  const header = unescape(extractText(cardkit.cardFor()));
  assert.ok(header.includes('dsh-plugin-feishu'), `the workspace: ${header.slice(0, 80)}`);
  assert.ok(header.includes('优化卡片交互'), `the session title: ${header.slice(0, 80)}`);
  // The identity row now carries the pin button beside the title, so the hover tip's text sits
  // between title and workspace in a flat text walk; the order is what matters, not adjacency.
  assert.ok(/优化卡片交互[\s\S]*dsh-plugin-feishu/.test(header), 'the environment sits below the identity row');

  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  // It survives to the finished card, and it is not repeated in the panel header.
  const finished = unescape(extractText(cardkit.cardFor()));
  assert.ok(finished.includes('dsh-plugin-feishu'), 'the workspace stays on the finished card');
  assert.ok(finished.includes('优化卡片交互'), 'the title stays on the finished card');
  const panelTitle = unescape(
    elementOf(cardkit.cardFor(), panel.PROCESS_ELEMENT_ID)?.header?.title?.content ?? '',
  );
  assert.ok(!panelTitle.includes('dsh-plugin-feishu'), 'and not said twice');
});

await test('workspace-only and title-only contexts render, while two empty values do not', () => {
  assert.equal(stream.contextElements({}).length, 0);
  const onlyWorkspace = stream.contextElements({ workspace: 'repo_[x]' });
  const onlyTitle = stream.contextElements({ sessionTitle: '会话_[y]' });
  const workspaceText = unescape(extractText({ body: { elements: onlyWorkspace } }));
  const titleText = unescape(extractText({ body: { elements: onlyTitle } }));
  assert.equal(onlyWorkspace.length, 1);
  assert.equal(onlyTitle.length, 1);
  assert.ok(workspaceText.includes('repo_[x]'));
  assert.ok(titleText.includes('会话_[y]'));
  assert.ok(!`${workspaceText}${titleText}`.includes('undefined'));
  assert.ok(!workspaceText.includes(' · ') && !titleText.includes(' · '), 'no orphan separator');
});

await test('session/title patches the live context slot without going through conversation routing', async () => {
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const { replies, cardkit } = createReplies();
  replies.workspaces = { async describe() { return { workspace: 'repo' }; } };
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  cardkit.batchCalls.length = 0;

  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: { conversationFor() { throw new Error('title must not route by conversation'); } },
    replies,
    trail: { record() {} },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'session/title', data: { title: '首轮动态标题' } },
  );
  await settle();

  const contextWrites = cardkit.batchCalls.flatMap((call) => call.actions).filter(
    (action) => action.action === 'partial_update_element' && action.params.element_id === streamContext.CONTEXT_ELEMENT_ID,
  );
  assert.equal(contextWrites.length, 1, 'the existing context element is patched once');
  const text = unescape(harness.headerLines(elementOf(cardkit.cardFor(), streamContext.CONTEXT_ELEMENT_ID)).join('\n'));
  assert.ok(text.includes('repo') && text.includes('首轮动态标题'));
});

await test('context that resolves after the 400ms opening budget is inserted at the top', async () => {
  let resolveDescribe;
  const described = new Promise((resolve) => { resolveDescribe = resolve; });
  const { replies, cardkit } = createReplies();
  replies.workspaces = { describe: () => described };
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await new Promise((resolve) => setTimeout(resolve, 430));
  assert.equal(cardkit.created.length, 1, 'the unresolved context does not hold the placeholder indefinitely');

  resolveDescribe({ workspace: 'late-repo', title: '晚到标题' });
  await settle();
  const ids = blocksOf(cardkit.cardFor()).map((element) => element.element_id);
  assert.equal(ids[0], streamContext.CONTEXT_ELEMENT_ID, 'the late slot is inserted before existing content');
  const text = unescape(harness.headerLines(elementOf(cardkit.cardFor(), streamContext.CONTEXT_ELEMENT_ID)).join('\n'));
  assert.ok(text.includes('late-repo') && text.includes('晚到标题'));
});

await test('workspace describe suppresses session ids and placeholder titles', async () => {
  const { SessionWorkspaces } = await import('../../dist/channels/feishu/bridge/session/workspace.js');
  const titleById = new Map([
    ['session-id', 'session-id'],
    ['placeholder', '飞书对话'],
    ['named', '真实会话'],
  ]);
  const workspaces = new SessionWorkspaces({
    ctx: { get: () => ({ list: async () => ({ items: [] }) }) },
    log: quietLog,
    titles: async (ids) => new Map(ids.map((id) => [id, titleById.get(id)])),
  });
  assert.equal((await workspaces.describe('session-id')).title, undefined);
  assert.equal((await workspaces.describe('placeholder')).title, undefined);
  assert.equal((await workspaces.describe('named')).title, '真实会话');
});

await test('a failure is scoped to the run that produced it', async () => {
  // Without a boot marker the trail is a flat list, and an error from six hours and two restarts ago
  // reads exactly like one happening now — which is how a single transient failure kept looking live.
  const { openTrail } = await import('../../dist/shared/diagnostics.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-boot-'));

  const first = await openTrail({ dir, isEnabled: () => false, log: quietLog });
  first.boot({ run: 1 });
  first.recordFailure('card.open-failed', { error: '上一次运行的错误' });
  await first.dispose();

  const second = await openTrail({ dir, isEnabled: () => false, log: quietLog });
  // The ring appends: a restart must not erase the failures kept precisely because nobody was watching.
  second.boot({ run: 2 });
  await second.dispose();

  const { diagnose } = await import('../../dist/shared/doctor.js');
  const report = await diagnose({
    credentials: () => ({}),
    openApi: { async token() { throw new Error('x'); } },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file: join(dir, 'diagnostics.jsonl') },
    cardkit: { ready: false },
  });
  const row = report.rows.find((entry) => entry.label === '最近异常');
  assert.equal(row.detail, '没有记录到失败', 'the previous run\'s failure is not reported as current');
  rmSync(dir, { recursive: true, force: true });
});

await test('a failure recorded in the same millisecond as the next boot is still the previous run', async () => {
  // The trail keeps a boot marker and reports only what follows it. Scoping that by timestamp looks
  // right until two entries share one — a restart on a fast machine does it readily — and then the
  // previous run's failure is reported as live: the flake this pins down.
  const { diagnose } = await import('../../dist/shared/doctor.js');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-boot-same-ms-'));
  const stamp = '2026-01-01T00:00:00.000Z';
  writeFileSync(
    join(dir, 'diagnostics.jsonl'),
    [
      { t: stamp, event: 'boot', run: 1 },
      { t: stamp, event: 'card.open-failed', error: '上一次运行的错误' },
      { t: stamp, event: 'boot', run: 2 },
      { t: stamp, event: 'card.action', action: 'approve', outcome: 'answered' },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n',
  );

  const report = await diagnose({
    credentials: () => ({}),
    openApi: { async token() { throw new Error('x'); } },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file: join(dir, 'diagnostics.jsonl') },
    cardkit: { ready: false },
  });
  const failures = report.rows.find((entry) => entry.label === '最近异常');
  assert.equal(failures.detail, '没有记录到失败', 'the earlier run stays earlier');
  // And the current run is still read: the fix must not scope everything away.
  const interactions = report.rows.find((entry) => entry.label === '最近交互');
  assert.ok(interactions.detail.includes('card.action'), 'what this run recorded is reported');
  rmSync(dir, { recursive: true, force: true });
});

await test('a truncated trail line does not hide the rest of the run', async () => {
  // **The file format's one defensive rule**, and the reason it is parsed in one place rather than in
  // each reader: a process that dies mid-write leaves a truncated final line, and every entry before it
  // is exactly what someone is opening the file to find. A parse that threw would turn the last, most
  // interesting run into an empty report.
  const { diagnose } = await import('../../dist/shared/doctor.js');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-truncated-'));
  writeFileSync(
    join(dir, 'diagnostics.jsonl'),
    [
      { t: '2026-01-01T00:00:00.000Z', event: 'boot', run: 1 },
      { t: '2026-01-01T00:00:01.000Z', event: 'card.open-failed', error: '上一次运行的错误' },
      { t: '2026-01-01T00:00:02.000Z', event: 'boot', run: 2 },
      '{"t":"2026-01-01T00:00:03.000Z","event":"push.fail', // killed mid-write
      { t: '2026-01-01T00:00:04.000Z', event: 'push.failed', error: '这一轮的错误' },
    ]
      .map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
      .join('\n') + '\n',
  );

  const report = await diagnose({
    credentials: () => ({}),
    openApi: { async token() { throw new Error('x'); } },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file: join(dir, 'diagnostics.jsonl') },
    cardkit: { ready: false },
  });
  const row = report.rows.find((entry) => entry.label === '最近异常');
  assert.match(row.detail, /这一轮的错误/, 'the entry after the truncated line is still reported');
  assert.doesNotMatch(row.detail, /上一次运行的错误/, 'and the run before the boot marker still is not');
  rmSync(dir, { recursive: true, force: true });
});

await test('a failure is reported by its mark, not by the luck of its name', async () => {
  // **The defect this pins.** `/doctor`'s 最近异常 row could only recognise a failure whose event *name*
  // contained `fail`, so three events recorded through `recordFailure` on purpose — `push.threw`,
  // `card.unreachable`, `model.tail-missing` — never appeared there at all. `recordFailure` now stamps the
  // entry, and the name is kept as a fallback for lines an older version appended.
  const { openTrail } = await import('../../dist/shared/diagnostics.js');
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-failure-mark-'));
  const file = join(dir, 'diagnostics.jsonl');
  const trail = await openTrail({ dir, isEnabled: () => false, log: quietLog });
  trail.boot({ run: 1 });
  trail.recordFailure('push.threw', { conversationKey: 'oc_1', error: 'socket hang up' });
  trail.recordFailure('card.unreachable', { conversationKey: 'oc_1', error: 'sequence moved' });
  trail.record('answer.file', { conversationKey: 'oc_1', chars: 12 }); // not a failure
  await trail.dispose();

  // A line an *older* version wrote: it carries no mark and is still a failure by name.
  writeFileSync(file, readFileSync(file, 'utf8') + `${JSON.stringify({ t: '2026-01-01T00:00:05.000Z', event: 'card.open-failed', error: '老的失败' })}\n`);

  const { diagnose } = await import('../../dist/shared/doctor.js');
  const report = await diagnose({
    credentials: () => ({}),
    openApi: { async token() { throw new Error('x'); } },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file },
    cardkit: { ready: false },
  });
  const row = report.rows.find((entry) => entry.label === '最近异常');
  assert.match(row.detail, /push\.threw/, 'a failure named without "fail" is reported');
  assert.match(row.detail, /card\.unreachable/, 'and so is the next one');
  assert.match(row.detail, /card\.open-failed/, 'while a mark-less line from an older version still is');
  assert.equal(row.detail.includes('answer.file'), false, 'and a non-failure is not');
  rmSync(dir, { recursive: true, force: true });
});

await test('a failure whose remedy is a link keeps the link, whole', async () => {
  // Feishu's scope failure is a paragraph and its actionable half is a URL at the very end, so the
  // 100-character slice this row applies used to delete exactly that half. `/tag` prints the same link;
  // an operator reading `/doctor` first should not have to run a second command to find it.
  const { openTrail } = await import('../../dist/shared/diagnostics.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-scope-link-'));
  const trail = await openTrail({ dir, isEnabled: () => false, log: quietLog });
  trail.boot({ run: 1 });
  trail.recordFailure('group.tag-failed', {
    chatId: 'oc_1',
    error:
      'Access denied. One of the following scopes is required: [im:biz_entity_tag_relation:write].' +
      '应用尚未开通所需的应用身份权限，点击链接申请并开通任一权限即可：' +
      'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=im:biz_entity_tag_relation:write&op_from=openapi&token_type=tenant',
  });
  await trail.dispose();

  const { diagnose } = await import('../../dist/shared/doctor.js');
  const report = await diagnose({
    credentials: () => ({}),
    openApi: { async token() { throw new Error('x'); } },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file: join(dir, 'diagnostics.jsonl') },
    cardkit: { ready: false },
  });
  const row = report.rows.find((entry) => entry.label === '最近异常');
  assert.match(row.detail, /group\.tag-failed/, 'the event is named');
  assert.ok(
    row.detail.includes(
      'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=im:biz_entity_tag_relation:write&op_from=openapi&token_type=tenant',
    ),
    `the link survives whole: ${row.detail}`,
  );
  assert.match(row.detail, /Access denied/, 'and the reason around it is still shown');
  rmSync(dir, { recursive: true, force: true });
});

await test('a scope failure keeps its link on every row of the card, not only 最近异常', async () => {
  // **The row that exists for a missing scope was the one throwing the link away.** `/doctor`'s `/` panel
  // probe reports the failure it is built to catch with a canned sentence naming the scopes — friendlier
  // than Feishu's paragraph, and without the console page that grants them, so the operator still has to
  // find the app by hand. The other rows sliced the paragraph at 160 or 200 characters, and the URL in the
  // live body starts at 162: half an app id and no `?q=` is not a link anybody can click.
  const { diagnose } = await import('../../dist/shared/doctor.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  // The body the live API answered with when an app lacked a scope (see scripts/groups/tags.mjs).
  const denial =
    'Access denied. One of the following scopes is required: [application:app_slash_command:read].' +
    '应用尚未开通所需的应用身份权限：[application:app_slash_command:read]，点击链接申请并开通任一权限即可：' +
    'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=application:app_slash_command:read&op_from=openapi&token_type=tenant';
  const link =
    'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=application:app_slash_command:read&op_from=openapi&token_type=tenant';
  assert.ok(denial.indexOf('https://') > 160, 'the URL really is past the slice that was applied');

  const deps = (overrides) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-scope-rows-'));
    return {
      dir,
      deps: {
        credentials: () => ({ appId: 'cli_x', appSecret: 's' }),
        openApi: {
          async token() {
            if (overrides.token) throw overrides.token;
            return 't';
          },
          async listSlashCommands() {
            if (overrides.panel) throw overrides.panel;
            return [];
          },
          async forgetToken() {},
        },
        connection: () => ({ state: 'connected' }),
        spinner: {},
        state: { dir, ephemeral: false, count: () => 0 },
        trail: { file: join(dir, 'diagnostics.jsonl') },
        cardkit: overrides.cardkit ?? { ready: true, probe: async () => 'c_1' },
      },
    };
  };
  const rowOf = async (label, overrides) => {
    const { dir, deps: input } = deps(overrides);
    const rows = (await diagnose(input)).rows;
    rmSync(dir, { recursive: true, force: true });
    return rows.find((entry) => entry.label === label);
  };

  const scope = () => Object.assign(new Error(denial), { isScopeMissing: true });
  const panel = await rowOf('/ 面板', { panel: scope() });
  assert.ok(panel.detail.includes(link), `the page that grants it is one click: ${panel.detail}`);
  assert.match(panel.detail, /缺少 application:app_slash_command:read\/write 权限/, 'and which scopes it needs');
  const token = await rowOf('tenant token', { token: scope() });
  assert.ok(token.detail.includes(link), `the whole link survives the 160-character slice: ${token.detail}`);

  // The other half of the rule: a failure with no link is shortened exactly as it was.
  const card = await rowOf('卡片创建', {
    cardkit: { ready: true, probe: async () => { throw new Error('card.create failed: "code": 200860'); } },
  });
  assert.equal(card.detail, 'card.create failed: "code": 200860', 'no link, no change');
});

await test('the failure row says how many failures it is not showing', async () => {
  // **A window that does not say it is one reads as the whole list.** The row echoes `TRAIL_TAIL` (5)
  // entries; a stuck path writes dozens between two glances, and the ones it drops are the oldest — the
  // ones that explain where the trouble started. The count and the file are both named, because the file
  // is the next step a reader can actually take.
  const { openTrail } = await import('../../dist/shared/diagnostics.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { diagnose } = await import('../../dist/shared/doctor.js');
  /** The stub every `/doctor` test in this suite drives; one shape, so the row is the only variable. */
  const deps = (dir) => ({
    credentials: () => ({}),
    openApi: {
      async token() { throw new Error('x'); },
      async listSlashCommands() { return []; },
      async forgetToken() {},
    },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file: join(dir, 'diagnostics.jsonl') },
    cardkit: { ready: false },
  });
  const dir = mkdtempSync(join(tmpdir(), 'dsh-failure-window-'));
  const trail = await openTrail({ dir, isEnabled: () => false, log: quietLog });
  trail.boot({ run: 1 });
  for (let index = 0; index < 8; index += 1) {
    trail.recordFailure('push.failed', { conversationKey: 'oc_1', error: `refusal ${index}` });
  }
  await trail.dispose();

  const report = await diagnose(deps(dir));
  const row = report.rows.find((entry) => entry.label === '最近异常');
  assert.match(row.detail, /更早还有 3 条/, `eight failures, five shown: ${row.detail}`);
  assert.ok(row.detail.includes(join(dir, 'diagnostics.jsonl')), 'and where the rest are');
  assert.match(row.detail, /refusal 7/, 'the newest is the one kept');
  assert.doesNotMatch(row.detail, /refusal 2$|refusal 2\n/, 'and the window really is a window');
  rmSync(dir, { recursive: true, force: true });

  // Fewer than the window: no note at all, byte for byte what it always was.
  const small = mkdtempSync(join(tmpdir(), 'dsh-failure-small-'));
  const fewTrail = await openTrail({ dir: small, isEnabled: () => false, log: quietLog });
  fewTrail.boot({ run: 1 });
  fewTrail.recordFailure('push.failed', { conversationKey: 'oc_1', error: 'only one' });
  await fewTrail.dispose();
  const smallReport = await diagnose(deps(small));
  const smallDetail = smallReport.rows.find((entry) => entry.label === '最近异常').detail;
  assert.match(smallDetail, /^· \d\d:\d\d:\d\d push\.failed only one$/, 'one failure is a complete list');
  assert.doesNotMatch(smallDetail, /更早还有/, 'not a window, so no note');
  rmSync(small, { recursive: true, force: true });
});

await test('a failure that records its reason under another key is still reported', async () => {
  // **The defect this pins.** The reader took `error` (or `actions`) and nothing else, so seven of the
  // twenty-three failure shapes this tree records reached `/doctor` as a bare event name: `answer.file-failed`
  // records `why` — which the README prints as the shape of that very entry — `card.skipped` records
  // `reason`, `model.tail-missing` the wait it gave up after, `queue.action-failed` the business code.
  // A failure written down and then dropped between the file and the screen is the same defect as never
  // writing it, which is the one this channel keeps having to fix.
  const { openTrail } = await import('../../dist/shared/diagnostics.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-failure-payload-'));
  // Long enough that printing the handles first would push the reason past the row's 100-character slice.
  const key = `feishu:oc_${'a'.repeat(48)}`;
  const trail = await openTrail({ dir, isEnabled: () => false, log: quietLog });
  trail.boot({ run: 1 });
  trail.recordFailure('answer.file-failed', { conversationKey: key, why: '发送被拒绝：file size exceeded' });
  trail.recordFailure('card.skipped', { conversationKey: key, sessionId: 'session-9f2', reason: 'no live connection' });
  trail.recordFailure('model.tail-missing', { conversationKey: key, sessionId: 'session-9f2', waitedMs: 15_000 });
  trail.recordFailure('queue.action-failed', { sessionId: 'session-9f2', itemId: 'q-7', action: 'steer', code: 'queue-item-not-found' });
  await trail.dispose();

  const { diagnose } = await import('../../dist/shared/doctor.js');
  const report = await diagnose({
    credentials: () => ({}),
    openApi: { async token() { throw new Error('x'); } },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file: join(dir, 'diagnostics.jsonl') },
    cardkit: { ready: false },
  });
  const row = report.rows.find((entry) => entry.label === '最近异常');
  assert.match(row.detail, /why=发送被拒绝：file size exceeded/, 'the explanation survives the key it chose');
  assert.match(row.detail, /reason=no live connection/, 'and the reason the card was never written');
  assert.match(row.detail, /waitedMs=15000/, 'and the fact that explains a model line that never came');
  assert.match(row.detail, /code=queue-item-not-found/, 'and the business code a click was refused with');
  // The general shape: no line may be an event name with nothing after it. That is what "recorded and
  // still invisible" looks like, and it is the whole class of defect, not these four events.
  const bare = row.detail.split('\n').filter((line) => /^· \d\d:\d\d:\d\d \S+$/.test(line.trim()));
  assert.deepEqual(bare, [], `every failure says something about itself: ${row.detail}`);
  rmSync(dir, { recursive: true, force: true });
});

await test('the send retries are reported, including when there are none', async () => {
  // **A retry that succeeded leaves nothing behind**: no error row, no card, no log line unless debug is
  // on. So the count is reported either way — a deployment whose groups are slow to become ready takes
  // this path on every new session, and the only symptom is an answer arriving a second later.
  const { diagnose } = await import('../../dist/shared/doctor.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-retries-'));
  const deps = {
    credentials: () => ({}),
    openApi: { async token() { throw new Error('x'); } },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file: join(dir, 'diagnostics.jsonl') },
    cardkit: { ready: false },
  };

  const quiet = (await diagnose(deps)).rows.find((entry) => entry.label === '发送重试');
  assert.equal(quiet.status, 'ok', 'never having retried is a fact worth stating, not a gap');
  assert.match(quiet.detail, /没有重试过/);

  const busy = (await diagnose({ ...deps, sendRetries: () => ({ groupReady: 2, cardNotVisible: 1 }) })).rows.find(
    (entry) => entry.label === '发送重试',
  );
  // Informational by nature: everything recovered, and the summary should not cry wolf about it.
  assert.equal(busy.status, 'warn', 'retries are worth confirming, not a failure');
  assert.match(busy.detail, /共 3 次/);
  assert.match(busy.detail, /群未就绪 2/);
  assert.match(busy.detail, /卡片未生效 1/);
  rmSync(dir, { recursive: true, force: true });
});

await test('a click that changed nothing is visible in /doctor', async () => {
  // Every one of these returns cleanly — a refused click, a dropped frame, a conversation moved off a
  // retired session — so "I pressed it and nothing happened" had nothing to point at. They are kept
  // whether or not the trail is switched on, and this row is where they can be read without opening
  // the file.
  const { openTrail } = await import('../../dist/shared/diagnostics.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-interactions-'));
  const trail = await openTrail({ dir, isEnabled: () => false, log: quietLog });
  trail.boot({ run: 1 });
  trail.recordAlways('card.action', { action: 'qsubmit', outcome: 'dispatched', chatId: 'oc_x' });
  trail.recordAlways('hitl.action', { action: 'qsubmit', outcome: 'empty', chatId: 'oc_x' });
  trail.recordAlways('outbound.dropped', { sessionId: 'session-abcdefgh', reason: 'no binding' });
  // **The entry the row listed and could not show.** `card.rollover` records the turn it carried under
  // names the row's field projection does not know (`turnsAhead`, `carriedChars`), so it printed as a
  // bare event name — see the fallback in `readRecentInteractions`.
  trail.recordAlways('card.rollover', { conversationKey: 'oc_x', turnsAhead: 2, carriedChars: 4096 });
  await trail.dispose();

  const { diagnose } = await import('../../dist/shared/doctor.js');
  const report = await diagnose({
    credentials: () => ({}),
    openApi: { async token() { throw new Error('x'); } },
    connection: () => ({}),
    spinner: {},
    state: { dir, ephemeral: false, count: () => 0 },
    trail: { file: join(dir, 'diagnostics.jsonl') },
    cardkit: { ready: false },
  });

  const row = report.rows.find((entry) => entry.label === '最近交互');
  assert.match(row.detail, /qsubmit/, 'the click is named');
  assert.match(row.detail, /empty/, 'and how it settled');
  assert.match(row.detail, /outbound\.dropped/, 'a dropped frame is named too');
  assert.match(row.detail, /turnsAhead=2 carriedChars=4096/, 'a rollover says what it carried');
  // The general shape, for this row as for the failure one: every entry on the list says something about
  // itself. "It is in the list" was never the same as "it can be read".
  const bare = row.detail.split('\n').filter((line) => /^· \d\d:\d\d:\d\d \S+\s*$/.test(line.trimEnd()));
  assert.deepEqual(bare, [], `no interaction is printed as a name with nothing after it: ${row.detail}`);
  assert.equal(
    report.rows.find((entry) => entry.label === '最近异常').detail,
    '没有记录到失败',
    'and none of it is reported as a failure',
  );
  rmSync(dir, { recursive: true, force: true });
});

await test('a session that missed once is still resolvable after it is bound', async () => {
  // The deadlock this exists for: `conversationFor` caches a miss so it does not copy the binding table
  // on every outbound frame — but a miss happens naturally *before* a chat is bound, because frames for
  // a fresh session arrive while its binding is still being written. Nothing ever cleared the entry,
  // and the lookup short-circuits before it can learn otherwise, so the session stayed "not ours"
  // forever. Human-in-the-loop questions and approvals were then silently delegated to another
  // answerer and never reached Feishu at all.
  const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
  const { resolveConfig } = await import('../../dist/shared/config.js');
  const bindings = { oc: { sessionId: 'session-x' } };
  const state = {
    all: () => bindings,
    sessionFor: (key) => bindings[key]?.sessionId,
    entryFor: (key) => bindings[key],
    setOwner: async () => {},
  };
  const router = new SessionRouter({ ctx: { get: () => undefined }, config: resolveConfig({}), state, log: quietLog });

  // Asked before the binding is in the table: a miss, and a remembered one.
  delete bindings.oc;
  assert.equal(router.conversationFor('session-x'), undefined, 'not ours yet');
  assert.equal(router.conversationFor('session-x'), undefined, 'and the miss is remembered');

  // Now the chat binds to it — which is exactly the order the inbound path produces.
  bindings.oc = { sessionId: 'session-x' };
  router.rememberBinding('session-x', 'oc');
  assert.equal(router.conversationFor('session-x'), 'oc', 'the binding wins over the stale miss');

  // And a turn boundary clears it too, so a wrong answer can never be permanent.
  router.forgetForeign('session-x');
  assert.equal(router.conversationFor('session-x'), 'oc');
});

await test('opening a card proves the binding, clearing any stale miss', async () => {
  const { replies } = createReplies();
  const cleared = [];
  replies.router = {
    conversationFor: () => undefined,
    rememberBinding: (sessionId, conversationKey) => cleared.push([sessionId, conversationKey]),
  };
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.deepEqual(cleared, [['session-a', KEY]], 'the card open is the proof, and it clears the cache');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('a structured tool result is never dumped as raw JSON', async () => {
  // `ask_user_question` returns `{"answers":[{...}]}`, and the card summarised it as the serialization
  // itself — a wall of braces where a reader wanted one word.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'ask_user_question', args: { questions: [{ question: '选一个' }] } });
  replies.toolFinished(KEY, {
    name: 'ask_user_question',
    summary: '{"answers":[{"id":"a","selected":["x"]}]}',
  });
  await settle();
  const text = unescape(extractText(cardkit.cardFor()));
  assert.ok(!text.includes('{"answers"'), `no raw JSON on the card: ${text.slice(0, 200)}`);
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('a detail line is budgeted in columns, not characters', async () => {
  // A CJK glyph is two columns wide, so a character limit is one line of English and three lines of
  // Chinese — which is how a single tool row came to dominate the panel.
  const { toolCallDetail } = await import('../../dist/channels/feishu/cards/stream/toolview.js');
  const columns = (value) => {
    let total = 0;
    for (const char of value) total += char.codePointAt(0) > 0x2e80 ? 2 : 1;
    return total;
  };
  const chinese = toolCallDetail('grep', { pattern: '现在卡片上还有哪些地方不满意？（可多选）'.repeat(3) });
  assert.ok(columns(chinese) <= 48, `CJK detail is ${columns(chinese)} columns, budget 48`);
  assert.ok(chinese.length < 28, `so it is far fewer characters: ${chinese.length}`);
  const english = toolCallDetail('read', { file_path: 'lib/cards/stream.js' });
  assert.equal(english, 'lib/cards/stream.js', 'a short value is untouched');
  const longEnglish = toolCallDetail('read', { file_path: 'a/very/long/path/that/keeps/going/and/going/and/going/file.ts' });
  assert.ok(columns(longEnglish) <= 48, 'and an English one gets the same budget');
});

await test('a direct chat and a normal group get a plain message, not a quoted reply', async () => {
  // Ported from the runtime: `if (conversation.kind === 'p2p') return { replyInThread: false }`, and a
  // normal group takes the same path. The quote repeats the question above every answer and makes the
  // card taller for no information; only a topic earns a reply, because there the thread is the context.
  const { replies, cardkit } = createReplies();
  const routing = (trigger) => replies.replyRouting(trigger);
  assert.deepEqual(routing({ chatType: 'p2p', messageId: 'om_1' }), { replyInThread: false }, 'direct');
  assert.deepEqual(routing({ chatType: 'group', messageId: 'om_1' }), { replyInThread: false }, 'group');
  assert.deepEqual(routing(undefined), { replyInThread: false }, 'nothing known');
  assert.deepEqual(
    routing({ chatType: 'group', messageId: 'om_1', threadId: 'omt_1' }),
    { replyTo: 'om_1', replyInThread: true },
    'a topic replies into the thread',
  );

  // And the delivery follows it: nothing is replied to, so the card is a message of its own.
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_in', chatType: 'p2p', text: '你好' });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(cardkit.sent[0].options.replyTo, undefined, 'no replyTo in a direct chat');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  // A topic still ties the card to its question.
  const inTopic = createReplies();
  inTopic.replies.noteTrigger(KEY, {
    chatId: KEY,
    messageId: 'om_in',
    threadId: 'omt_1',
    chatType: 'group',
    text: '你好',
  });
  inTopic.replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  assert.equal(inTopic.cardkit.sent[0].options.replyTo, 'om_in', 'a topic replies to the message');
  assert.equal(inTopic.cardkit.sent[0].options.replyInThread, true);
  inTopic.replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('the answer streams through the typewriter endpoint, not an element patch', async () => {
  // `cardElement.content` is the call that animates: the client types the difference when the new text
  // extends the old. A `partial_update_element` sets the same field but is a general element patch, and
  // the client treats it as a replacement — which is what made streaming arrive in patches rather than
  // as typing. The runtime streams its answer through `updateElementContent` for exactly this reason.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.appendText(KEY, '第一段');
  await settle();
  replies.appendText(KEY, '，第二段');
  await settle();
  replies.appendText(KEY, '，第三段');
  await settle();

  // The **first** frame rides on the insert — the element does not exist yet, so there is nothing to
  // animate. Every frame after it takes the typewriter path.
  const writes = cardkit.elementWrites.filter((write) => write.elementId === stream.ANSWER_ELEMENT_ID);
  assert.ok(writes.length >= 2, `the answer took the typewriter path ${writes.length} times`);
  assert.ok(
    writes.at(-1).content.includes('第一段，第二段，第三段'),
    'carrying the whole answer, since the client animates the difference',
  );
  // Whatever the batch did, it never patched the answer's content.
  const answerPatches = cardkit.batchCalls
    .flatMap((call) => call.actions)
    .filter(
      (action) =>
        action.action === 'partial_update_element' && action.params.element_id === stream.ANSWER_ELEMENT_ID,
    );
  assert.deepEqual(answerPatches, [], 'and nothing set the answer as a batch action');

  // Structure stays on the batch: the insert is what puts the element there for the content to land on.
  const inserts = cardkit.batchCalls
    .flatMap((call) => call.actions)
    .filter((action) => action.action === 'add_elements' && action.params.elements?.[0]?.element_id === 'answer');
  assert.equal(inserts.length, 1, 'one insert, on the structural path');
  assert.ok(
    cardkit.callLog.some((entry) => entry.kind === 'element'),
    'and the typewriter calls are recorded in order',
  );
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('the activity vocabulary is the Web UI’s, phrase for phrase', async () => {
  // Mirrored from `dsh-client-ui-chat`'s `message.stepProcess.*` dictionaries — that package is a
  // bundled browser client this plugin cannot import, so the table is copied and pinned here. A change
  // there that is not made here shows up as this test failing, which is the point.
  const view = await import('../../dist/channels/feishu/cards/stream/toolview.js');
  assert.equal(view.activityOf('read'), 'read');
  assert.equal(view.activityOf('read_image'), 'readImage');
  assert.equal(view.activityOf('grep'), 'search');
  assert.equal(view.activityOf('glob'), 'search');
  assert.equal(view.activityOf('bash'), 'commands');
  assert.equal(view.activityOf('write_stdin'), 'commands');
  assert.equal(view.activityOf('terminal_open'), 'commands');
  assert.equal(view.activityOf('apply_patch'), 'edit');
  assert.equal(view.activityOf('subagent_fork'), 'subagents');
  assert.equal(view.activityOf('todo_write'), 'plan');
  assert.equal(view.activityOf('ask_user_question'), 'questions');
  assert.equal(view.activityOf('something_new'), 'tools', 'unknown is a true statement, not a guess');
  assert.deepEqual(
    view.activityCounts([{ name: 'read' }, { name: 'read' }, { name: 'grep' }]),
    [{ kind: 'read', count: 2 }, { kind: 'search', count: 1 }],
  );

  assert.equal(view.activityPhrase('commands', 'done'), '执行了命令');
  assert.equal(view.activityPhrase('edit', 'preparing'), '准备编辑文件');
  assert.equal(view.activityPhrase('thinking', 'preparing'), '准备调用工具', 'the Web UI’s one asymmetry');

  assert.equal(
    view.activitySummary([
      { kind: 'edit', count: 3 },
      { kind: 'read', count: 2 },
      { kind: 'write', count: 1 },
      { kind: 'commands', count: 1 },
    ]),
    '修改了文件，读取文件，写入文件等',
    'the shared 已 is folded and a fourth category earns 等',
  );
  assert.equal(
    view.activitySummary([{ kind: 'read', count: 1 }, { kind: 'write', count: 1 }]),
    '已读取文件并写入文件',
    'two are joined with 并, as the Web UI’s joinTwo does',
  );
  assert.equal(view.activitySummary([]), '', 'nothing ran, nothing to say');
});

await test('a model lookup that lands after the turn still reaches the tail', async () => {
  // The report: 「尾部的模型标示和模型图标有时候有有时候没有」. The lookup ends in the vendor icon being
  // **uploaded**, and a turn shorter than that upload finished first — `setModel` drops a card that has
  // already been released, so the tail was written with no model on it. `finish` now waits for it.
  const seen = [];
  const { replies, cardkit } = createReplies(
    {},
    // A **complete** trail double: `record` is called on the card-open success path without optional
    // chaining, so a stub that only implements `recordFailure` turns a successful open into a
    // `card.open-failed` record — which is exactly how this test first failed.
    { trail: { record: () => {}, recordAlways: () => {}, recordFailure: (event, detail) => seen.push([event, detail]) } },
  );
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '答案');
  let land;
  replies.trackModel(KEY, new Promise((resolve) => { land = resolve; }));
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  // **Resolved after the turn ended** — the losing half of the race.
  land({ model: 'deepseek-v4.1-flash', provider: 'deepseek', vendorIconKey: 'img_v2_icon' });
  await settle();
  const tail = JSON.stringify(elementOf(cardkit.cardFor(), stream.MODEL_TAIL_ELEMENT_ID));
  assert.ok(tail.includes('deepseek-v4.1-flash'), `the model reached the tail: ${tail}`);
  assert.ok(tail.includes('img_v2_icon'), 'and so did its icon, which is the upload that made it slow');
  assert.deepEqual(seen, [], 'and nothing had to be reported as missing');
});

await test('the next card of a session has the model before its own lookup runs', async () => {
  // The cache is what makes this rare in practice: only a session's *first* turn can lose the race at
  // all, because every card after it is seeded from what the first resolved.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.trackModel(KEY, Promise.resolve({ model: 'deepseek-v4.1-flash', vendorIconKey: 'img_v2_icon' }));
  await settle();
  replies.appendText(KEY, '第一轮');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();

  // A second turn whose own lookup has not run — and never needs to.
  const second = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.appendText(KEY, '第二轮');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const tail = JSON.stringify(elementOf(cardkit.cardFor(second.cardId), stream.MODEL_TAIL_ELEMENT_ID));
  assert.ok(tail.includes('deepseek-v4.1-flash'), `the tail never lost it: ${tail}`);
  assert.ok(tail.includes('img_v2_icon'), 'nor the icon');
});

await test('a model lookup that failed says so, rather than just being absent', async () => {
  // "no model on the tail" and "the lookup never resolved" are the same picture from the outside, and
  // telling them apart is what made this report hard to place. One of them is now on the trail.
  const seen = [];
  const { replies } = createReplies(
    {},
    // A **complete** trail double: `record` is called on the card-open success path without optional
    // chaining, so a stub that only implements `recordFailure` turns a successful open into a
    // `card.open-failed` record — which is exactly how this test first failed.
    { trail: { record: () => {}, recordAlways: () => {}, recordFailure: (event, detail) => seen.push([event, detail]) } },
  );
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  replies.trackModel(KEY, Promise.reject(new Error('boom')));
  await settle();
  assert.equal(seen[0]?.[0], 'model.lookup-failed', `recorded: ${JSON.stringify(seen)}`);
  assert.ok(String(seen[0]?.[1]?.error).includes('boom'), 'with what went wrong');
});


await test('the status line carries the tense and the call’s own detail', () => {
  // **What the reader was missing.** The line used to be one of four fixed sentences, so a working turn
  // looked frozen: 「正在使用 修改文件…」 says neither which tense nor what file. The stream block gives
  // the tense (the model has decided), the durable call gives the detail (what it is doing it to).
  const { replies } = createReplies();
  const base = { running: true, tools: [], interactions: [], answer: '', thinkingText: '' };
  assert.equal(
    replies.statusText({ ...base, activity: { kind: 'edit', preparing: true, name: 'edit', since: Date.now() } }),
    '准备编辑文件',
    'the model has decided to edit, and nothing has run yet',
  );
  assert.equal(
    replies.statusText({
      ...base,
      activity: { kind: 'edit', name: 'edit', args: { file_path: 'lib/cards/queue.js' }, since: Date.now() },
    }),
    '正在编辑文件 · lib/cards/queue.js',
    'and now it is doing it, to a named file',
  );
});


await test('the reasoning excerpt is the last paragraph, and only the last one', () => {
  // `reasoningExcerpt` reads the buffer **backwards** rather than `split`-ing it: the buffer only ever
  // grows, and the old version scanned and allocated all of it on every frame to keep one clamped line
  // (537 µs a frame at 400 K characters). The backwards walk has to agree with the split-based rule
  // exactly, and the rule is not just `\n\n` — a blank line may carry spaces or tabs and may be CRLF,
  // and **a paragraph of nothing but `**` counts as empty**, so the boundaries have to be found on the
  // stripped text rather than on the raw one. Each case below is one of those.
  const { replies } = createReplies();
  const shown = (thinkingText) => {
    const status = replies.statusText({ running: true, tools: [], interactions: [], thinkingText });
    const mark = '正在分析请求 · ';
    return status.startsWith(mark) ? status.slice(mark.length) : '';
  };
  assert.equal(shown('第一段。\n\n第二段正在写'), '第二段正在写', 'the last paragraph wins');
  assert.equal(shown('第一段。\n\n第二段。\n\n'), '第二段。', 'a trailing break adds no empty paragraph');
  assert.equal(shown('第一段。\n\n**'), '第一段。', 'a paragraph of markers alone is empty, so the one before it shows');
  assert.equal(shown('第一段。\n\n \n\n第二段。'), '第二段。', 'a blank line carrying a space still separates');
  assert.equal(shown('第一段。\n\t\n第二段。'), '第二段。', 'and one carrying a tab');
  assert.equal(shown('第一段。\r\n\r\n第二段。'), '第二段。', 'CRLF separates too');
  assert.equal(shown('第一段。\n\t \r\n第二段。'), '第二段。', 'even with the carriage return after the whitespace');
  assert.equal(shown('**一段全是标记的话**'), '一段全是标记的话', 'markers are stripped from the shown line');
  assert.equal(shown(''), '', 'no reasoning, no excerpt');
});


await test('the status bar proves the card is alive, with a moving number', async () => {
  // The most-read line on the card, and the one that has to answer "is it dead?". A command that runs
  // for a minute used to leave the card completely still for a minute.
  const { replies } = createReplies();
  const base = { running: true, tools: [], interactions: [], answer: '', thinkingText: '', status: '' };
  assert.equal(replies.statusText({ ...base }), '正在分析请求', 'nothing happening yet, in the Web UI\u2019s words');

  // The clock is the thing that proves the card is alive, so it has to survive the new vocabulary: a
  // call that has been running for a while carries its own seconds, and a just-started one does not
  // flash a zero.
  const long = replies.statusText({
    ...base,
    activity: { kind: 'commands', name: 'bash', args: { command: 'npm test' }, since: Date.now() - 40_000 },
  });
  assert.ok(long.includes('正在运行命令'), `the phrase carries the tense: ${long}`);
  assert.ok(long.includes('npm test'), `the detail says what it is doing: ${long}`);
  assert.ok(long.includes('40 秒'), `and the clock is moving: ${long}`);
  const { displayColumnsOf } = await import('../../dist/channels/feishu/cards/process/shared.js');
  const mobile = replies.statusText({
    ...base,
    clientType: 'mobile',
    activity: {
      kind: 'commands',
      name: 'bash',
      args: { command: 'npm test scripts/stream.mjs --only something-very-long' },
      since: Date.now() - 40_000,
    },
  });
  assert.ok(mobile.startsWith('正在运行命令'), `the phone line still says what is running: ${mobile}`);
  assert.ok(mobile.includes('40秒') && !mobile.includes('已用时'), `the phone clock is the short form: ${mobile}`);
  assert.ok(
    displayColumnsOf(mobile) <= 30,
    `the phone line stays on one row beside the stop button: ${mobile} (${displayColumnsOf(mobile)})`,
  );
  const fresh = replies.statusText({ ...base, activity: { kind: 'commands', name: 'bash', args: {}, since: Date.now() } });
  assert.ok(!/\ds\b/.test(fresh), `a just-started call does not flash a zero: ${fresh}`);

  // **Waiting on a person outranks everything.** The turn is blocked until someone clicks.
  const waiting = replies.statusText({
    ...base,
    interactions: [{ status: 'waiting' }],
    activity: { kind: 'commands', name: 'bash', args: {}, since: Date.now() - 40_000 },
  });
  assert.ok(waiting.includes('等待'), `waiting beats a running tool: ${waiting}`);

  // Clicking stop immediately shows "正在停止…" before turn/end arrives.
  assert.equal(replies.statusText({ ...base, stopping: true }), '正在停止…');

  // Silent-wait escalation (8s and 20s) when no tool, reasoning, or answer has arrived yet.
  assert.equal(
    replies.statusText({ ...base, startedAt: Date.now() - 9_000 }),
    '仍在连接模型…',
  );
  assert.equal(
    replies.statusText({ ...base, startedAt: Date.now() - 21_000 }),
    '问题较复杂，仍在努力生成，请再等一下…',
  );
});

await test('a pause is explained in native CoT: a follow-up, a retry, a context fold', async () => {
  const { replies, openApi } = harness.createCotReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.noteSteering(KEY, { text: '改用 b 方案', queued: false });
  replies.noteSteering(KEY, { text: '顺便跑下 lint', queued: true });
  replies.noteRetry(KEY, '429 rate limited');
  replies.noteCompaction(KEY, 7_137);
  await settle();

  const activities = openApi.eventsFor().filter((e) => e.type === 'ACTIVITY_SNAPSHOT');
  assert.ok(activities.some((e) => e.content.activityType === '补充指令' && e.content.content.includes('改用 b 方案')));
  assert.ok(!activities.some((e) => String(e.content.content ?? '').includes('顺便跑下 lint')), 'queued messages are not duplicated as steering');
  assert.ok(activities.some((e) => e.content.activityType === '模型重试' && e.content.content.includes('429')));
  assert.ok(activities.some((e) => e.content.activityType === '压缩上下文' && e.content.content.includes('7K')));
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
});

await test('the turn ends with a verdict rather than leaving it to be inferred', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.trackModel(KEY, { model: 'deepseek-flash' });
  replies.toolStarted(KEY, { name: 'bash', args: { command: 'npm test' } });
  replies.toolFinished(KEY, { name: 'bash', summary: '216 passed' });
  replies.setChanges(KEY, { total: 2, added: 42, deleted: 8, files: [{ display: 'a.js', added: 42, deleted: 8 }] });
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const tail = unescape(extractText({ body: { elements: [elementOf(cardkit.cardFor(), stream.MODEL_TAIL_ELEMENT_ID)] } }));
  assert.ok(tail.includes('deepseek-flash'), 'who wrote it');
  // The verdict leads the panel rather than the tail: the tail carries the session's figures, and the
  // panel is where someone opens the card to see what the turn actually did.
  const notes = unescape(elementOf(cardkit.cardFor(), 'chain_notes')?.content ?? '');
  const code = unescape(extractText({ body: { elements: [elementOf(cardkit.cardFor(), 'code_changes')] } }));
  assert.ok(code.includes('编辑了 2 个文件'), `and what it changed: ${JSON.stringify(code)}`);
  // The fold lists the call and the code block lists the files. A second sentence under the fold
  // （执行了命令 / 已读取文件，搜索代码，调用工具等） only repeated them.
  assert.ok(!notes.includes('执行了命令'), `no activity sentence under the fold: ${JSON.stringify(notes)}`);
  assert.ok(!notes.includes('已读取文件'), 'and not the generic activity summary');
  assert.ok(!tail.includes('执行了命令'), 'and not on the tail, which has the figures');
});

await test('a failed tool inside a turn still produces a clean activity verdict without alarming failure warnings', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'bash', args: { command: 'npm test' } });
  replies.toolFinished(KEY, { name: 'bash', error: true, summary: '2 failed' });
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  const notes = unescape(elementOf(cardkit.cardFor(), 'chain_notes')?.content ?? '');
  assert.ok(
    !notes.includes('执行了命令') && !notes.includes('个命令失败'),
    `the fold does not add an activity or failure sentence: ${JSON.stringify(notes)}`,
  );
});

await test('a rejected call reports what Feishu said, not what axios said', async () => {
  // The trail recorded `card.open-failed: Request failed with status code 400` — an axios message that
  // names no cause at all, for a rejection that is entirely diagnosable from its body.
  const { describeFeishuError } = await import('../../dist/channels/feishu/client/cardkit.js');
  const rejected = Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: { code: 230099, msg: 'cardid is invalid' } },
  });
  const described = describeFeishuError(rejected);
  assert.ok(described.includes('230099'), `the business code: ${described}`);
  assert.ok(described.includes('cardid is invalid'), 'and the reason');
  assert.ok(described.includes('HTTP 400'), 'and the transport status');
  assert.equal(describeFeishuError(new Error('boom')), 'boom', 'a plain error passes through');
  assert.ok(describeFeishuError({ code: 99991672, message: 'no permission' }).includes('99991672'));
});

await test('a tool result finds its own call, and a lost one cannot spin forever', async () => {
  // Two calls to one tool, results out of order: matching by name alone updates the wrong row and leaves
  // the other running forever, with a counter climbing past every real duration.
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'bash', callId: 'call_a', args: { command: 'first' } });
  replies.toolStarted(KEY, { name: 'bash', callId: 'call_b', args: { command: 'second' } });
  await settle();
  // The second finishes first.
  replies.toolFinished(KEY, { name: 'bash', callId: 'call_b', summary: 'b done' });
  await settle();
  const tools = replies.active.get(KEY).tools;
  assert.equal(tools.find((tool) => tool.callId === 'call_a').status, 'running', 'the other is untouched');
  assert.equal(tools.find((tool) => tool.callId === 'call_b').status, 'done', 'and the right one settled');
  assert.equal(tools.find((tool) => tool.callId === 'call_b').summary, 'b done');

  // A result that never arrives must not leave a row spinning: the turn ending settles it.
  replies.appendText(KEY, '答案');
  replies.finalize(KEY, { reason: 'completed' });
  await settle();
  assert.notEqual(
    replies.active.get(KEY)?.tools?.find((tool) => tool.callId === 'call_a')?.status,
    'running',
    'the lost result was settled when the turn ended',
  );
});

await test('a stopped turn settles native CoT as interrupted and marks running tools aborted', async () => {
  const { replies, cardkit, openApi } = harness.createCotReplies();
  const state = replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, { name: 'bash', callId: 'call_x', args: { command: 'npm test' } });
  await settle();
  replies.finalize(KEY, { reason: 'aborted' });
  await settle();
  assert.equal(state.tools[0].status, 'aborted');
  assert.equal(state.tools[0].summary, '已中断');
  assert.equal(cardkit.created.length, 0, 'stopped empty-answer turn sends no redundant blank card under CoT');
  const terminal = openApi.eventsFor().at(-1);
  assert.equal(terminal.type, 'RUN_FINISHED');
  assert.equal(terminal.content.status, 'interrupted');
  assert.ok(terminal.content.input.statusText.interrupted.zh_cn.includes('已停止生成'));
});

await test('both answerers run ahead of the desktop UI, and say when they decline', async () => {
  // Both events are **waterfalls**, and the first listener to return a value wins. The desktop UI
  // registers its own answerer while the application boots, before this plugin loads, so without
  // `prepend` it answers every request first and this listener is never called at all: the question card
  // appeared in the desktop window while the Feishu side sat watching 「询问用户中…」.
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const registered = [];
  const ctx = { on: (event, listener, options) => { registered.push({ event, options }); return () => {}; } };
  const bridge = new HitlBridge({
    ctx,
    config: { hitlApproval: true, hitlQuestions: true },
    log: quietLog,
    connection: {},
    router: { conversationFor: () => undefined },
    replies: {},
  });
  bridge.register();
  assert.deepEqual(
    registered.map((entry) => entry.event),
    ['approval/request', 'user-questions/request'],
    'both requests are answered here',
  );
  for (const entry of registered) {
    assert.equal(entry.options?.prepend, true, `${entry.event} runs first, or it never runs`);
  }

  // And a request for a session this channel does not own is handed on, with the reason recorded —
  // a delegation returns cleanly, so nothing else would ever show it.
  const recorded = [];
  const declining = new HitlBridge({
    ctx,
    config: { hitlApproval: true, hitlQuestions: true },
    log: quietLog,
    connection: {},
    router: { conversationFor: () => undefined },
    replies: {},
    trail: { recordAlways: (event, detail) => recorded.push({ event, ...detail }) },
  });
  let delegated = false;
  const answer = await declining.handleQuestion(
    { agent: { id: 'session-other' }, questions: [{ id: 'q', question: '?' }] },
    async () => {
      delegated = true;
      return { answers: [] };
    },
  );
  assert.ok(delegated, 'the request reached the next answerer');
  assert.deepEqual(answer, { answers: [] }, 'and its answer is passed back unchanged');
  const delegation = recorded.find((entry) => entry.event === 'question.delegated');
  assert.ok(delegation, `the delegation was recorded: ${JSON.stringify(recorded)}`);
  assert.ok(
    delegation.why.includes('not bound'),
    `with the reason, which is the whole diagnosis: ${delegation.why}`,
  );
  assert.equal(delegation.sessionId, 'session-other', 'and which session asked');
});

await test('thinking chain: deduplicates repeated toolStarted for same callId, accumulates multiple file edits, records skills, and resets question status after answer', async () => {
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();

  // 1. Partial tool call followed by enriched tool call (same callId) must not duplicate the row
  replies.toolStarted(KEY, { name: 'tool', args: {}, callId: 'call_dup_1' });
  replies.toolStarted(KEY, { name: 'edit', args: { file_path: 'src/first.js' }, callId: 'call_dup_1' });
  replies.toolFinished(KEY, { name: 'edit', callId: 'call_dup_1', summary: '替换 1 处' });

  // 2. Second file edit must also be accumulated into observedChanges (not stuck on the first file)
  replies.toolStarted(KEY, { name: 'write', args: { file_path: 'src/second.js' }, callId: 'call_dup_2' });
  replies.toolFinished(KEY, { name: 'write', callId: 'call_dup_2', summary: '写入 20 行' });

  // 3. Skill invocation is surfaced in the process panel
  replies.noteSkill(KEY, 'lark-doc');

  // 4. Question status bar clears back to thinking once interaction is answered
  replies.toolStarted(KEY, {
    name: 'ask_user_question',
    args: { questions: [{ question: '继续吗？' }] },
    callId: 'call_q_1',
  });
  replies.noteInteraction(KEY, { id: 'tok_q1', kind: 'question', status: 'waiting', title: '问答 · 继续吗？' });
  assert.ok(replies.statusText(replies.active.get(KEY)).includes('等待'), 'waiting while question is open');
  replies.noteInteraction(KEY, { id: 'tok_q1', kind: 'question', status: 'answered', title: '问答 · 继续吗？' });
  replies.toolFinished(KEY, { name: 'ask_user_question', callId: 'call_q_1', summary: '已确认' });
  assert.ok(!replies.statusText(replies.active.get(KEY)).includes('等待'), 'status bar leaves waiting state once answered');

  // 5. Reasoning across tool steps automatically starts a new paragraph so status excerpt updates
  replies.appendReasoning(KEY, '第一步思考内容');
  replies.toolStarted(KEY, { name: 'read', args: { file_path: 'README.md' }, callId: 'call_r_1' });
  replies.toolFinished(KEY, { name: 'read', callId: 'call_r_1', summary: '10 行' });
  replies.appendReasoning(KEY, '第二步全新思考');
  assert.ok(
    replies.statusText(replies.active.get(KEY)).includes('第二步全新思考'),
    `status line updates to latest step reasoning: ${replies.statusText(replies.active.get(KEY))}`,
  );

  await settle();
  const state = replies.active.get(KEY);
  assert.equal(state.tools.filter((t) => t.callId === 'call_dup_1').length, 1, 'no duplicate tool entry for same callId');
  assert.equal(state.changes?.files?.length, 2, 'both edited files are tracked in observedChanges');
  const paths = (state.changes?.files ?? []).map((file) => file.path || file.display || '').join('\n');
  assert.ok(paths.includes('first.js') && paths.includes('second.js'), 'both files are tracked for the code block');
  assert.ok(state.detail.includes('使用技能') && state.detail.includes('lark-doc'), 'used skill is rendered in process detail');
});

await test('thinking chain split: one-line pre-tool narration streams into native CoT while intermediate replies stay in the answer body', async () => {
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const { replies, cardkit, openApi } = harness.createCotReplies();
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: { conversationFor: () => KEY },
    replies,
    trail: { record() {}, recordAlways() {}, recordFailure() {} },
  });

  await bridge.onSessionEvent({ id: 'session-a' }, { type: 'turn/start' });
  await settle();

  // Step 1: Agent outputs a structured intermediate reply BEFORE calling `read`.
  // Multi-line text with a code fence is the model speaking to the user (`agent_message_chunk`),
  // so it must stay in the answer body, never fold into the thinking chain.
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'start', attemptId: 'att-1', turn: 1, step: 1 },
  });
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: {
      type: 'chunk',
      chunk: {
        type: 'text-delta',
        text: '我先查看一下配置文件和路由定义，确认事件流转逻辑。\n```js\nconst debug = true;\n```',
      },
    },
  });
  await settle();

  await bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'tool/call', data: { callId: 'c_read_1', name: 'read', arguments: { file_path: 'src/config.js' } } },
  );
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/result',
      data: {
        callId: 'c_read_1',
        name: 'read',
        message: { content: [{ type: 'text', text: 'line 1\nline 2\nline 3\n' }] },
      },
    },
  );
  await settle();

  assert.equal(cardkit.created.length, 0, 'answer card stays deferred while the tool runs');
  const midEvents = openApi.eventsFor();
  assert.ok(
    !midEvents.some(
      (e) =>
        (e.type === 'REASONING_MESSAGE_CONTENT' || e.type === 'REASONING_MESSAGE_CHUNK') &&
        String(e.content.delta ?? '').includes('我先查看一下配置文件和路由定义'),
    ),
    'a structured intermediate reply is NOT duplicated into the thinking chain',
  );
  assert.ok(
    midEvents.some((e) => e.type === 'TOOL_CALL_START' && e.content.title.includes('读取 3 行')),
    'the tool title carries the read summary',
  );
  assert.ok(
    (replies.active.get(KEY)?.answer ?? '').includes('const debug = true'),
    'the structured intermediate reply is still held in the answer body buffer',
  );

  // Step 2: Agent outputs a short transitional one-liner BEFORE calling `edit`.
  // That one line is disposable narration and belongs in the collapsible thinking chain.
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'start', attemptId: 'att-2', turn: 1, step: 2 },
  });
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: '现在我修改 src/hub.js。' } },
  });
  await settle();
  await bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'tool/call', data: { callId: 'c_edit_1', name: 'edit', arguments: { file_path: 'src/hub.js' } } },
  );
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/result',
      data: {
        callId: 'c_edit_1',
        name: 'edit',
        message: { content: [{ type: 'text', text: '替换 1 处' }] },
      },
    },
  );

  // Step 3: All tools done -> Agent outputs the real final answer
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'start', attemptId: 'att-3', turn: 1, step: 3 },
  });
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: '修复已完成，总结如下：已修复路由绑定逻辑。' } },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  );
  await settle();

  const finalCard = cardkit.cardFor();
  const finalAnswer = elementOf(finalCard, stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(
    finalAnswer.includes('修复已完成，总结如下：已修复路由绑定逻辑。'),
    'the post-tool output closes the answer body',
  );
  assert.ok(
    finalAnswer.includes('const debug = true'),
    'the intermediate reply stays in the answer body next to the final output',
  );
  assert.ok(!finalAnswer.includes('现在我修改 src/hub.js'), 'the one-line narration never reaches the answer body');
  assert.equal(elementOf(finalCard, 'chain_box'), undefined, 'no legacy chain_box on final answer card');
  assert.equal(elementOf(finalCard, stream.PROCESS_ELEMENT_ID), undefined, 'no legacy process panel on final answer card');
  const allCotEvents = openApi.eventsFor();
  assert.ok(
    allCotEvents.some(
      (e) => (e.type === 'REASONING_MESSAGE_CONTENT' || e.type === 'REASONING_MESSAGE_CHUNK') && String(e.content.delta ?? '').includes('现在我修改 src/hub.js'),
    ),
    'short single-line pre-tool narration emits a reasoning chunk to split tool groups',
  );
  assert.ok(
    !allCotEvents.some(
      (e) => (e.type === 'REASONING_MESSAGE_CONTENT' || e.type === 'REASONING_MESSAGE_CHUNK') && String(e.content.delta ?? '').includes('const debug = true'),
    ),
    'intermediate replies are never duplicated inside CoT',
  );
  assert.ok(!JSON.stringify(allCotEvents).includes('修复已完成，总结如下'), 'final answer is NOT duplicated inside CoT');
});

await test('Cursor & DSH thinking chain interleaves thoughts with tools, renders inline code diffs, and enriches completed tool_call_update', async () => {
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const { replies, cardkit, openApi } = harness.createCotReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_diff_test', chatType: 'group', text: '优化代码并展示 diff' });
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: { conversationFor: () => KEY },
    replies,
    trail: { record() {}, recordAlways() {}, recordFailure() {} },
  });

  await bridge.onSessionEvent({ id: 'session-a' }, { type: 'turn/start' });
  await settle();

  // Step 1: Two consecutive read/search calls, each preceded by its own thought
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: {
      type: 'chunk',
      chunk: {
        type: 'reasoning-delta',
        text: '用户希望优化思维链与代码 diff。\n\n首先我需要读取 src/engines/cursor.js 了解 ACP 事件处理。',
      },
    },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'tool/call', data: { callId: 'c_r1', name: 'read', arguments: { file_path: 'src/engines/cursor.js' } } },
  );
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/result',
      data: { callId: 'c_r1', name: 'read', message: { content: [{ type: 'text', text: 'a\nb\n' }] } },
    },
  );

  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: {
      type: 'chunk',
      chunk: {
        type: 'reasoning-delta',
        text: '接着再读取 src/engines/dsh.js 对比两边的实现差异。',
      },
    },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'tool/call', data: { callId: 'c_r2', name: 'grep', arguments: { pattern: 'tool_call_update' } } },
  );
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/result',
      data: { callId: 'c_r2', name: 'grep', message: { content: [{ type: 'text', text: 'm1\nm2\n' }] } },
    },
  );

  // Step 2: Edit call with `old_string` and `new_string` so both CoT diff code block and `code_changes` compute `+added -deleted`
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: {
      type: 'chunk',
      chunk: { type: 'text-delta', text: '现在修改 src/engines/cursor.js 补齐 completed 状态的字段提取。' },
    },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/call',
      data: {
        callId: 'c_e1',
        name: 'edit',
        arguments: {
          file_path: 'src/engines/cursor.js',
          old_string: 'const oldLine = 1;\nreturn false;',
          new_string: 'const newLine = 2;\nconst extra = true;\nreturn true;',
        },
      },
    },
  );
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/result',
      data: { callId: 'c_e1', name: 'edit', message: { content: [{ type: 'text', text: '+3 −2 行' }] } },
    },
  );

  // Step 3: Final answer
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: '已完成思维链与代码 Diff 展示优化。' } },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  );
  await settle();

  const cotEvents = openApi.eventsFor();
  const thinkingIds = new Set(
    cotEvents
      .filter((e) => (e.type === 'REASONING_MESSAGE_START' || e.type === 'REASONING_MESSAGE_CHUNK') && String(e.content.messageId).startsWith('think-'))
      .map((e) => e.content.messageId),
  );
  assert.equal(thinkingIds.size, 2, 'thoughts separated by tools form distinct phase-grouping reasoning blocks in CoT');
  const editStart = cotEvents.find((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === 'c_e1');
  assert.equal(editStart?.content.icon, 'edit');
  assert.ok(editStart?.content.title.includes('+2 -1') || editStart?.content.title.includes('cursor.js'));
  const editResult = cotEvents
    .filter((e) => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'c_e1' && !e.content.messageId.startsWith('preview-'))
    .at(-1);
  assert.equal(editResult?.content.content?.type, 'code');
  assert.equal(editResult?.content.content?.language, 'diff');
  assert.ok(editResult?.content.content?.code.includes('-const oldLine = 1;'));
  assert.ok(editResult?.content.content?.code.includes('+const newLine = 2;'));

  const finalCard = cardkit.cardFor();
  const code = unescape(extractText({ body: { elements: [elementOf(finalCard, 'code_changes')] } }));
  assert.ok(code.includes('+3') || code.includes('+2'), `added line count is on the code block: ${code}`);
  assert.ok(code.includes('-2') || code.includes('-1'), 'deleted line count is on the code block');
  assert.ok(!code.includes('```diff'), 'inline diff fences are not rendered');
  assert.ok(code.includes('编辑了 1 个文件'), `the code block names the file count: ${code}`);
});

await test('thinking chain diff prioritizes latest code edits and per-turn workspace delta over stale git diff', async () => {
  // 1. LCS strips unchanged middle context lines and repeated edits keep the latest diff lines
  const multiEditTools = [
    {
      name: 'edit',
      status: 'done',
      detail: 'src/app.js',
      args: {
        file_path: 'src/app.js',
        old_string: 'const early1 = 1;\nconst early2 = 2;\nconst early3 = 3;\nconst early4 = 4;',
        new_string: 'const early1 = 10;\nconst early2 = 20;\nconst early3 = 30;\nconst early4 = 40;',
      },
    },
    {
      name: 'edit',
      status: 'done',
      detail: 'src/app.js',
      args: {
        file_path: 'src/app.js',
        old_string: 'const ctxBefore = true;\nconst oldLatest = "v1";\nconst ctxMiddle = true;\nconst oldTail = 0;\nconst ctxAfter = true;',
        new_string: 'const ctxBefore = true;\nconst newLatest = "v2";\nconst ctxMiddle = true;\nconst newTail = 1;\nconst ctxAfter = true;',
      },
    },
  ];
  const obs = panel.observedChanges(multiEditTools);
  assert.equal(obs.files[0].added, 6, 'LCS only counts lines that actually changed (4 + 2)');
  assert.equal(obs.files[0].deleted, 6);
  assert.ok(
    obs.files[0].diff.includes('-const oldLatest = "v1";') &&
      obs.files[0].diff.includes('+const newLatest = "v2";') &&
      obs.files[0].diff.includes('+const newTail = 1;'),
    `latest edit lines are prioritized: ${obs.files[0].diff}`,
  );
  assert.ok(!obs.files[0].diff.includes('ctxMiddle'), 'unchanged middle context line is excluded from diff');

  // 2. ReplyManager.setChanges sorts files touched in this turn first and omits code blocks in changesSection
  const { replies, cardkit } = createReplies();
  replies.ensure({ conversationKey: KEY, sessionId: 'session-a' });
  await settle();
  replies.toolStarted(KEY, {
    callId: 'c_latest',
    name: 'edit',
    args: {
      file_path: 'src/b.js',
      old_string: 'return "old_value";',
      new_string: 'return "latest_turn_value";',
    },
  });
  replies.toolFinished(KEY, { callId: 'c_latest', name: 'edit', summary: '+1 −1 行' });
  replies.setChanges(KEY, {
    total: 2,
    added: 10,
    deleted: 10,
    files: [
      { path: 'src/a-stale.js', added: 9, deleted: 9, diff: '-const stale = 1;\n+const stale = 2;' },
      { path: 'src/b.js', added: 1, deleted: 1, diff: '-const veryOldTopOfFile = 1;\n+const veryOldTopOfFile = 2;' },
    ],
  });
  await settle();
  const codeMd = unescape(extractText({ body: { elements: [elementOf(cardkit.cardFor(), 'code_changes')] } }));
  assert.ok(!codeMd.includes('```diff'), 'the code block does not render inline diff fences');
  assert.ok(
    codeMd.indexOf('src/b.js') >= 0 &&
      codeMd.indexOf('src/a-stale.js') >= 0 &&
      codeMd.indexOf('src/b.js') < codeMd.indexOf('src/a-stale.js'),
    `file touched by tools in this turn is sorted before untouched files: ${codeMd}`,
  );
});

await test('async tool/call arriving after synchronous block-end and post-tool text-delta does not wipe out the final answer', async () => {
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const { replies, cardkit } = createReplies();
  replies.noteTrigger(KEY, { chatId: KEY, messageId: 'om_race_test', chatType: 'group', text: '测试竞态' });
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router: { conversationFor: () => KEY },
    replies,
    trail: { record() {}, recordAlways() {}, recordFailure() {} },
  });

  await bridge.onSessionEvent({ id: 'session-a' }, { type: 'turn/start' });
  await settle();

  // 1. Pre-tool commentary arrives via sync onAssistantStream, followed by block-end (with callId)
  //    and async tool/call queued on sessionChain (NOT awaited before post-tool text-delta arrives!).
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: '我先查一下代码。' } },
  });
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'chunk', chunk: { type: 'block-end', callId: 'call_race_1' } },
  });
  const pCall = bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'tool/call', data: { callId: 'call_race_1', name: 'read', arguments: { file_path: 'src/index.js' } } },
  );
  const pResult = bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/result',
      data: {
        callId: 'call_race_1',
        name: 'read',
        message: { content: [{ type: 'text', text: '已读取' }] },
      },
    },
  );

  // 2. Before the async `sessionChain` microtask drains `tool/call`, post-tool final answer text
  //    arrives synchronously on `onAssistantStream` in the same stdout batch:
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: '排查完毕，这是最终结论。' } },
  });
  const pEnd = bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  );

  await Promise.all([pCall, pResult, pEnd]);
  await settle();
  const card = cardkit.cardFor();
  const finalAnswer = elementOf(card, stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.match(
    finalAnswer,
    /排查完毕，这是最终结论。/,
    'post-tool answer is preserved and not demoted by the delayed async tool/call',
  );
  assert.doesNotMatch(
    finalAnswer,
    /我先查一下代码/,
    'pre-tool commentary remains demoted into thought',
  );
});

await test('HITL question rounds preserve pre-question prose on the live card without duplicating it on standalone question cards', async () => {
  const { OutboundBridge } = await import('../../dist/channels/feishu/bridge/outbound.js');
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  const { replies, cardkit } = createReplies();
  const sentCards = [];
  const updatedCards = [];
  const fakeConnection = {
    channel: {
      async send(_chatId, payload) {
        const messageId = `om_q_${sentCards.length + 1}`;
        sentCards.push({ messageId, card: payload.card });
        return { messageId };
      },
      async updateCard(messageId, card) {
        updatedCards.push({ messageId, card });
      },
    },
  };
  const router = { conversationFor: () => KEY };
  const bridge = new OutboundBridge({
    ctx: { on() { return () => {}; } },
    log: quietLog,
    router,
    replies,
    trail: { record() {}, recordAlways() {}, recordFailure() {} },
  });
  const hitl = new HitlBridge({
    ctx: { on() { return () => {}; } },
    config: { hitlQuestions: true, hitlTimeoutMs: 60_000 },
    log: quietLog,
    connection: fakeConnection,
    router,
    replies,
    trail: { record() {}, recordAlways() {}, recordFailure() {} },
  });

  await bridge.onSessionEvent({ id: 'session-a' }, { type: 'turn/start' });
  await settle();

  // Round 1: Model outputs explanation prose, then invokes `ask_user_question`
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'start', attemptId: 'att-q1', turn: 1, step: 1 },
  });
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: {
      type: 'chunk',
      chunk: {
        type: 'text-delta',
        text: '### 一、现状盘点\n我已经梳理了所有相关包的职责与依赖关系，下面有 2 个关键问题需要你确认：',
      },
    },
  });
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: {
      type: 'chunk',
      chunk: {
        type: 'block-end',
        block: { type: 'tool-call', id: 'call_q1', name: 'ask_user_question' },
      },
    },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/call',
      data: {
        callId: 'call_q1',
        name: 'ask_user_question',
        arguments: { questions: [{ id: 'pkg_name', question: '新目录叫什么名字？', options: [{ label: 'ai-platform' }] }] },
      },
    },
  );
  await settle();

  // Verify the live streaming card STILL shows the explanation prose in its answer slot!
  const cardDuringQ1 = cardkit.cardFor();
  const answerDuringQ1 = elementOf(cardDuringQ1, stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.match(answerDuringQ1, /现状盘点/, 'pre-question prose is preserved on the live card instead of being erased');

  // Trigger HitlBridge#handleQuestion and verify the standalone question card does NOT duplicate the prose
  const q1Promise = hitl.handleQuestion(
    {
      sessionId: 'session-a',
      questions: [{ id: 'pkg_name', question: '新目录叫什么名字？', options: [{ label: 'ai-platform' }] }],
    },
    async () => ({ answers: [] }),
  );
  await settle();
  assert.equal(sentCards.length, 1, 'first standalone question card sent');
  assert.equal(elementOf(sentCards[0].card, 'question_preface'), undefined, 'standalone question card does not render duplicate preface');
  assert.doesNotMatch(JSON.stringify(sentCards[0].card), /现状盘点/, 'standalone question card does not duplicate streamed prose');

  // User answers Q1 via text or form
  assert.equal(hitl.resolvePendingQuestionByText(KEY, 'ai-platform'), true);
  await q1Promise;
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/result',
      data: {
        callId: 'call_q1',
        name: 'ask_user_question',
        message: { content: [{ type: 'text', text: '{"answers":[{"id":"pkg_name","selected":["ai-platform"]}]}' }] },
      },
    },
  );
  await settle();
  assert.equal(updatedCards.length, 1, 'answered card updated');
  assert.equal(
    elementOf(updatedCards[0].card, 'question_preface'),
    undefined,
    'settled question card remains compact without duplicate preface',
  );

  // Between Q1 and Q2: Model calls a normal tool (`read`) with brief narration
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'start', attemptId: 'att-r1', turn: 1, step: 2 },
  });
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'chunk', chunk: { type: 'text-delta', text: '我先读取一下 packages/agent-core/package.json。' } },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    { type: 'tool/call', data: { callId: 'call_r1', name: 'read', arguments: { file_path: 'packages/agent-core/package.json' } } },
  );
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/result',
      data: { callId: 'call_r1', name: 'read', message: { content: [{ type: 'text', text: '{}' }] } },
    },
  );
  await settle();

  // Round 1's prose must still be locked on the live card while `read`'s narration was demoted!
  const cardAfterRead = cardkit.cardFor();
  const answerAfterRead = elementOf(cardAfterRead, stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.match(answerAfterRead, /现状盘点/, 'Round 1 explanation remains locked even after subsequent read tool calls');
  assert.doesNotMatch(answerAfterRead, /我先读取一下/, 'subsequent read tool narration was properly demoted');

  // Round 2: Model answers the user's previous question and asks Q2
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: { type: 'start', attemptId: 'att-q2', turn: 1, step: 3 },
  });
  bridge.onAssistantStream({
    agent: { id: 'session-a' },
    frame: {
      type: 'chunk',
      chunk: {
        type: 'text-delta',
        text: '### 二、关于 agent-core 与 agent-runtime 的解答\n它们可以合并为一个顶层包，接下来请确认子包命名：',
      },
    },
  });
  await bridge.onSessionEvent(
    { id: 'session-a' },
    {
      type: 'tool/call',
      data: {
        callId: 'call_q2',
        name: 'ask_user_question',
        arguments: { questions: [{ id: 'sub_scope', question: '子包 npm 名称是否一起改？', options: [{ label: '一起改' }] }] },
      },
    },
  );
  await settle();

  const cardDuringQ2 = cardkit.cardFor();
  const answerDuringQ2 = elementOf(cardDuringQ2, stream.ANSWER_ELEMENT_ID)?.content ?? '';
  assert.match(answerDuringQ2, /现状盘点/, 'Round 1 prose is still on the live card');
  assert.match(answerDuringQ2, /关于 agent-core 与 agent-runtime 的解答/, 'Round 2 prose is appended and preserved on the live card');

  const q2Promise = hitl.handleQuestion(
    {
      sessionId: 'session-a',
      questions: [{ id: 'sub_scope', question: '子包 npm 名称是否一起改？', options: [{ label: '一起改' }] }],
    },
    async () => ({ answers: [] }),
  );
  await settle();
  assert.equal(sentCards.length, 2, 'second standalone question card sent');
  assert.equal(elementOf(sentCards[1].card, 'question_preface'), undefined, 'second question card does not render duplicate preface');
  assert.doesNotMatch(JSON.stringify(sentCards[1].card), /关于 agent-core 与 agent-runtime 的解答/, 'second question card does not duplicate Round 2 explanation');

  assert.equal(hitl.resolvePendingQuestionByText(KEY, '一起改'), true);
  await q2Promise;
});


