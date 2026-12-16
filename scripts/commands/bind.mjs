/**
 * bind
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "<a test name>"
 *
 * @module scripts/commands/bind
 */

import * as harness from './harness.mjs';

const {
  assert,
  join,
  mkdtempSync,
  tmpdir,
  KEY,
  assertCardIsLegal,
  cardText,
  chat,
  collectValues,
  createRegistry,
  readAction,
  test,
} = harness;

// ── the bind ceremony ───────────────────────────────────────────────────────────────

await test('/tag shows the scope, switch and shortfall for groups created by /new', async () => {
  const { registry, state } = await createRegistry({
    config: { mapping: 'group-per-session', tagSessionGroups: true },
  });
  // One group already carries the tag this channel uses, one carries a per-workspace tag from before.
  await state.setGroupTagId('tag_ours');
  await state.bind('oc_tagged', 'session-a', { title: 'A' });
  await state.markGroup('oc_tagged', { createdByBot: true, boundAt: Date.now(), groupName: 'A', tagId: 'tag_ours' });
  await state.bind('oc_old_tag', 'session-b', { title: 'B' });
  await state.markGroup('oc_old_tag', { createdByBot: true, boundAt: Date.now(), groupName: 'B', tagId: 'tag_from_an_older_release' });
  await state.bind('oc_untagged', 'session-c', { title: 'C' });
  await state.markGroup('oc_untagged', { createdByBot: true, boundAt: Date.now(), groupName: 'C' });

  const card = await registry.handleText({ text: '/tag', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/tag');
  const text = cardText(card);
  assert.ok(text.includes('/new 创建的会话群'), 'the scope of group tagging is stated');
  assert.ok(text.includes('已打开'), 'the switch state is stated');
  assert.ok(text.includes('已打标签的群：1'), 'only the group carrying *this* tag counts');
  assert.ok(text.includes('还缺标签的群：2'), 'and the rest are the shortfall, old per-workspace tags included');
  assert.ok(text.includes('可见性'), 'and the unverifiable part is said out loud');
});

await test('/tag sync refuses while the switch is off, and reports when it is on', async () => {
  const off = await createRegistry({ config: { mapping: 'group-per-session' } });
  const refused = await off.registry.handleText({ text: '/tag sync', conversationKey: KEY, message: chat() });
  assertCardIsLegal(refused, '/tag sync off');
  assert.ok(cardText(refused).includes('开关是关的'), 'a refusal with the reason');

  const on = await createRegistry({
    config: { mapping: 'group-per-session', tagSessionGroups: true },
  });
  await on.state.bind('oc_untagged', 'session-b', { title: 'B' });
  await on.state.markGroup('oc_untagged', { createdByBot: true, boundAt: Date.now(), groupName: 'B', workspaceId: 'ws_1' });
  const ack = await on.registry.handleText({ text: '/tag sync', conversationKey: KEY, message: chat() });
  assertCardIsLegal(ack, '/tag sync');
  assert.ok(cardText(ack).includes('已开始'), 'acknowledged immediately');
  for (let index = 0; index < 60 && on.notified.length === 0; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(
    JSON.stringify(on.notified.at(-1)?.card ?? {}).includes('标签同步完成'),
    'and the summary follows as its own message',
  );
});

await test('a sync that failed on a missing scope says so, and links to the console page', async () => {
  // **The reason used to be collected and dropped.** `syncGroupTags` gathers `{chatId, why}` for every
  // group it could not tag, and the summary printed the chat ids plus a guess at the cause — so the one
  // thing the reader can act on (the console link Feishu puts at the end of its scope error) never
  // reached them. Here the bind fails exactly as the live API answers without the scope.
  const { registry, state, fakeFeishu, notified } = await createRegistry({
    config: { mapping: 'group-per-session', tagSessionGroups: true },
  });
  await state.bind('oc_untagged', 'session-b', { title: 'B' });
  await state.markGroup('oc_untagged', { createdByBot: true, boundAt: Date.now(), groupName: 'B', workspaceId: 'ws_1' });
  fakeFeishu.failNext({
    code: 99991672,
    msg:
      'Access denied. One of the following scopes is required: [im:biz_entity_tag_relation:write].' +
      '应用尚未开通所需的应用身份权限，点击链接申请并开通任一权限即可：' +
      'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=im:biz_entity_tag_relation:write&op_from=openapi&token_type=tenant',
    when: (method, path) => path.includes('biz_entity_tag_relation'),
  });

  await registry.handleText({ text: '/tag sync', conversationKey: KEY, message: chat() });
  for (let index = 0; index < 60 && notified.length === 0; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const summary = cardText(notified.at(-1)?.card ?? {});
  assert.ok(summary.includes('失败 1 个'), `the count is stated: ${summary}`);
  assert.ok(summary.includes('原因：Access denied'), 'the API’s own reason reaches the reader');
  assert.ok(
    summary.includes('申请权限：https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=im:biz_entity_tag_relation:write'),
    'and so does the link that fixes it',
  );
});

await test('/new with a name opens a group and leaves the current chat alone', async () => {
  const { registry, state, fakeFeishu, calls } = await createRegistry({
    workspaceDir: '/work/dsh-plugin-feishu',
    config: { mapping: 'group-per-session', defaultMembers: ['ou_other'] },
    chats: { oc_old: { name: '老群' } },
  });
  await state.bind('oc_p2p', 'session-a', { title: 'A' });
  await state.bind('oc_old', 'session-a', { title: 'A' });
  await state.markGroup('oc_old', {
    boundAt: Date.now(),
    groupName: '老群',
    workspaceId: 'ws-base',
  });

  const bare = await registry.handleText({
    text: '/new',
    conversationKey: 'oc_old',
    message: chat({ chatId: 'oc_old', chatType: 'group', senderId: 'ou_admin' }),
  });
  assertCardIsLegal(bare, '/new without a name in a group');
  assert.ok(cardText(bare).includes('已换上新会话'), 'bare /new in a session group starts a fresh session in place');
  assert.equal(fakeFeishu.callsTo('POST', '/open-apis/im/v1/chats').length, 0, 'reuses the existing group without creating a new chat');
  assert.equal(state.isArchived('session-a'), true, 'previous group session is archived');
  const reboundSession = state.sessionFor('oc_old');
  assert.ok(reboundSession && reboundSession !== 'session-a', 'group is rebound to a new session');
  assert.equal(state.groupFor('oc_old')?.sessionId, reboundSession, 'group record points at the new session');
  assert.equal(state.groupState('oc_old', 'group'), 'bound', 'group remains active and bound');
  assert.equal(fakeFeishu.chats.get('oc_old').name, '老群', 'bare /new preserves the user-managed group name');
  assert.equal(calls.created.at(-1).title, undefined, 'group /new does not seed a session title');

  const named = await registry.handleText({
    text: '/new 修复登录',
    conversationKey: 'oc_old',
    message: chat({ chatId: 'oc_old', chatType: 'group', senderId: 'ou_admin' }),
  });
  assertCardIsLegal(named, '/new name in a group');
  assert.ok(cardText(named).includes('群名保持不变'), 'the card states the independence rule');
  assert.ok(cardText(named).includes('第一条实际需求后独立生成'), 'the new title lifecycle is explicit');
  assert.equal(fakeFeishu.callsTo('POST', '/open-apis/im/v1/chats').length, 0, 'a name in a group does not open another chat');
  const namedSession = state.sessionFor('oc_old');
  assert.ok(namedSession && namedSession !== reboundSession, 'the group is rebound again');
  assert.equal(fakeFeishu.chats.get('oc_old').name, '老群', 'the typed argument does not rename the group');
  assert.equal(calls.renamed.length, 0, 'group /new never pins the session title');
  assert.equal(calls.created.at(-1).title, undefined, 'the ignored group argument is not passed to session creation');

  await state.bind('oc_p2p', namedSession, { title: 'A' });
  const direct = await registry.handleText({
    text: '/new 另一个',
    conversationKey: 'oc_p2p',
    message: chat({ chatId: 'oc_p2p', senderId: 'ou_admin' }),
  });
  assertCardIsLegal(direct, '/new name in p2p');
  assert.equal(state.sessionFor('oc_p2p'), namedSession, 'the direct chat is not rebound');
  assert.ok(cardText(direct).includes('打开群聊'));
  assert.ok(cardText(direct).includes('名称只用于新群'), 'the explicit name is scoped to the new group');
  assert.equal(calls.renamed.length, 0, 'private /new does not rename the session');
  assert.equal(calls.created.at(-1).title, undefined, 'private /new does not seed a title');
  assert.equal(fakeFeishu.lastCall('POST', '/open-apis/im/v1/chats').body.name, '另一个');
});

await test('/new -cursor and /menu SPA navigation with back button work end to end', async () => {
  const { registry, state } = await createRegistry();
  const created = await registry.handleText({
    text: '/new -cursor',
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(created, '/new -cursor');
  assert.equal(state.engineFor(KEY), 'cursor', 'single-dash -cursor sets the engine');

  // Open `/menu` (or `/status` alias)
  const menu = await registry.handleText({
    text: '/menu',
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(menu, '/menu');
  assert.ok(cardText(menu).includes('MENU'), 'renders the MENU pill');

  // Navigate to sub-page (e.g. model picker) from menu button and return via `‹ 菜单`
  const actions = collectValues(menu).map(readAction);
  const modelOpen = actions.find((a) => a.action === 'status' && a.op === 'model');
  assert.ok(modelOpen, 'menu has a button to open the model picker');
  const modelCard = await registry.handleAction({
    value: modelOpen,
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(modelCard, 'model sub-page from menu');
  const subActions = collectValues(modelCard).map(readAction);
  const backBtn = subActions.find((a) => a.action === 'status' && a.op === 'refresh');
  assert.ok(backBtn, 'sub-page has a back-to-menu button');

  const backToMenu = await registry.handleAction({
    value: backBtn,
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(backToMenu, 'back to menu');
  assert.ok(cardText(backToMenu).includes('MENU'), 'returned to the main menu card');

  // Clicking `压缩上下文` on the `/menu` card refreshes `/menu` in place with a banner instead of losing the menu
  const menuActions = collectValues(backToMenu).map(readAction);
  const compactChip = menuActions.find((a) => a.action === 'status' && a.op === 'compact');
  assert.ok(compactChip, 'menu card has a compact button');
  const afterCompactMenu = await registry.handleAction({
    value: compactChip,
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(afterCompactMenu, 'menu after inline compact');
  assert.ok(cardText(afterCompactMenu).includes('MENU'), 'stays on the MENU card after clicking compact');
  assert.ok(cardText(afterCompactMenu).includes('上下文已压缩'), 'shows compaction result banner on the menu card');
});

await test('group /new never attempts a session rename', async () => {
  const { registry, state, calls, trailEntries, fakeFeishu } = await createRegistry({
    workspaceDir: '/work/dsh-plugin-feishu',
    config: { mapping: 'group-per-session', defaultMembers: ['ou_other'] },
    renameFails: true,
    chats: { oc_old: { name: '用户群名' } },
  });
  await state.bind('oc_old', 'session-a', { title: 'A' });
  await state.markGroup('oc_old', { boundAt: Date.now(), groupName: '用户群名' });

  const card = await registry.handleText({
    text: '/new 修复登录',
    conversationKey: 'oc_old',
    message: chat({ chatId: 'oc_old', chatType: 'group', senderId: 'ou_admin' }),
  });
  assertCardIsLegal(card, '/new with an ignored group-side name');
  const text = cardText(card);
  assert.equal(calls.renamed.length, 0, 'no rename was attempted');
  assert.equal(calls.created.at(-1).title, undefined, 'no title was supplied at creation');
  assert.equal(fakeFeishu.chats.get('oc_old').name, '用户群名');
  assert.ok(text.includes('群名保持不变'));
  assert.ok(!trailEntries.some((entry) => entry.event === 'session.rename-failed'));
});

await test('the bind card offers one-click bind with the defaults and the auto-bind switch', async () => {
  // `autoBindOnBotAdded` used to be reachable only by editing gateway-config.json; the bind card is
  // where a reader in Feishu meets the choice, so the switch lives there.
  const bound = [];
  const mutations = [];
  const { registry, state, groups } = await createRegistry({
    config: { defaultEngine: 'codex', defaultWorkspace: '/tmp/repo', autoBindOnBotAdded: false },
  });
  // The real lifecycle, with only the session creation behind 「一键绑定」 replaced.
  groups.bindWithDefaults = async (chatId, { operatorId }) => {
    bound.push({ chatId, operatorId });
    return { autoBound: true, sessionId: 'codex:auto-1' };
  };

  const GROUP = 'oc_bind_defaults';
  await state.markGroup(GROUP, { pendingBindAt: Date.now(), groupName: '手建的群' });
  const msg = chat({ chatId: GROUP, chatType: 'group', senderId: 'ou_user_1' });
  const step1 = await registry.handleText({ text: '/bind', conversationKey: GROUP, message: msg });
  assertCardIsLegal(step1, 'bind step 1 with defaults');
  const text = cardText(step1);
  assert.ok(text.includes('用默认设置绑定'), 'the shortcut row is shown');
  assert.ok(text.includes('/tmp/repo'), 'naming the default workspace');
  assert.ok(text.includes('首次对话自动绑定'), 'and the switch');
  const ops = collectValues(step1).map(readAction);
  const auto = ops.find((v) => v.action === 'bind' && v.op === 'auto');
  assert.equal(auto.on, 1, 'off, so the button turns it on');

  // The settings service the gateway provides; recorded instead of writing a config file.
  const settings = { mutate: async (ns, ops) => mutations.push({ ns, ops }) };
  registry.router.ctx = { ...registry.router.ctx, get: (name) => (name === 'settings' ? settings : undefined) };
  const toggled = await registry.handleAction({ value: auto, conversationKey: GROUP, message: msg });
  assertCardIsLegal(toggled, 'after toggling auto-bind');
  assert.equal(registry.config.autoBindOnBotAdded, true, 'in memory at once');
  assert.deepEqual(mutations.at(-1).ops, [{ op: 'set', path: ['autoBindOnBotAdded'], value: true }], 'and persisted');
  assert.equal(
    collectValues(toggled).map(readAction).find((v) => v.op === 'auto').on,
    0,
    'the switch now offers to turn it off',
  );

  const oneClick = ops.find((v) => v.action === 'bind' && v.op === 'default');
  const done = await registry.handleAction({ value: oneClick, conversationKey: GROUP, message: msg });
  assert.ok(cardText(done).includes('已用默认设置绑定'));
  assert.deepEqual(bound, [{ chatId: GROUP, operatorId: 'ou_user_1' }]);
});

await test('without a default workspace the card shows the switch but no one-click bind', async () => {
  const { registry, state } = await createRegistry({ config: { defaultEngine: 'codex', defaultWorkspace: '' } });
  const GROUP = 'oc_bind_nodefault';
  await state.markGroup(GROUP, { pendingBindAt: Date.now(), groupName: '群' });
  const step1 = await registry.handleText({
    text: '/bind',
    conversationKey: GROUP,
    message: chat({ chatId: GROUP, chatType: 'group', senderId: 'ou_user_1' }),
  });
  const ops = collectValues(step1).map(readAction);
  assert.equal(ops.some((v) => v.op === 'default'), false, 'nothing to bind with');
  assert.ok(ops.some((v) => v.op === 'auto'), 'the switch is still reachable');
  assert.ok(cardText(step1).includes('需要先设置默认引擎和默认工作区'));
});

await test('one-click bind in a topic group confirms the workspace and defers its first session', async () => {
  const { registry, state, groups } = await createRegistry({ defaultWorkspace: 'ws-1' });
  groups.ctx = { engineHub: { engineStatuses: () => ({ dsh: { online: true } }) } };
  const chatId = 'oc_topic_defaults';
  const threadId = 'omt_defaults';
  const conversationKey = `${chatId}:t:${threadId}`;
  await state.markGroup(chatId, { groupMessageType: 'thread', pendingBindAt: Date.now(), createdByBot: false });
  const done = await registry.handleAction({
    value: { action: 'bind', op: 'default', cid: conversationKey },
    conversationKey,
    message: chat({ chatId, chatType: 'group', senderId: 'ou_user_1', threadId }),
  });
  assert.ok(cardText(done).includes('本话题群已绑定默认引擎和工作区'), cardText(done));
  assert.equal(state.workspaceFor(chatId), 'ws-1');
  assert.equal(state.sessionFor(chatId), undefined);
  assert.equal(state.sessionFor(conversationKey), undefined);
});

await test('the bind ceremony in a topic group binds the group workspace and the topic it ran in', async () => {
  const { registry, state, harness } = await createRegistry({ config: { defaultEngine: 'dsh' } });
  const GROUP = 'oc_topic_bind';
  const TOPIC = `${GROUP}:t:omt_1`;
  await state.markGroup(GROUP, { groupMessageType: 'thread', pendingBindAt: Date.now(), createdByBot: false, groupName: '话题群' });
  const workspaces = await harness.listWorkspaces?.().catch?.(() => []) ?? [];
  const workspace = workspaces[0] ?? (await harness.openWorkspace(process.cwd()));
  const msg = chat({ chatId: GROUP, chatType: 'group', senderId: 'ou_user_1', threadId: 'omt_1' });
  const done = await registry.handleAction({
    value: { action: 'bind', op: 'quick_new', wid: workspace.id, e: 'dsh', cid: TOPIC },
    conversationKey: TOPIC,
    message: msg,
  });
  assertCardIsLegal(done, 'topic bind result');
  assert.ok(cardText(done).includes('话题群已绑定'), cardText(done).slice(0, 200));
  assert.equal(state.groupState(GROUP, 'group'), 'bound', 'the group is bound by its workspace');
  assert.equal(state.sessionFor(GROUP), undefined, 'with no group-level session');
  assert.ok(state.sessionFor(TOPIC), 'and the topic it ran in has its own session');
});
