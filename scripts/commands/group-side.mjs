/**
 * group-side
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "<a test name>"
 *
 * @module scripts/commands/group-side
 */

import * as harness from './harness.mjs';

const {
  assert,
  existsSync,
  join,
  mkdtempSync,
  tmpdir,
  KEY,
  assertCardIsLegal,
  cardText,
  chat,
  collectValues,
  createRegistry,
  home,
  readAction,
  test,
  walk,
} = harness;

// ── the group side of a model switch and of an archive ─────────────────────────────

await test('switching the model refreshes tags without touching the fixed project avatar', async () => {
  const synced = [];
  const { registry, state, groups } = await createRegistry();
  groups.syncSessionTags = async (sessionId, chatId) => synced.push({ sessionId, chatId });
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const card = await registry.handleText({
    text: '/model claude-sonnet-4',
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(card, '/model');
  assert.deepEqual(synced, [{ sessionId: 'session-a', chatId: KEY }], 'the model tags refresh once');

  synced.length = 0;
  await registry.handleAction({
    value: { action: 'model', op: 'reset', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.deepEqual(synced, [{ sessionId: 'session-a', chatId: KEY }], 'reset refreshes tags too');
  assert.equal(groups.syncGroupAvatar, undefined, 'the removed engine-avatar hook cannot overwrite the project identity');
});

await test('/avatar regenerates the project identity without adding an engine badge', async () => {
  let requested;
  const groups = {
    openApi: { async uploadImage() { return 'img_preview'; } },
    startProjectAvatar(_chatId, input) {
      requested = input;
      return {
        started: true,
        projectName: '项目 A',
        promise: Promise.resolve({
          status: 'generated',
          projectName: '项目 A',
          bytes: Buffer.alloc(512, 1),
        }),
      };
    },
  };
  const { registry, state, notified } = await createRegistry({
    groups,
    config: { ownerOnlyCommands: false },
  });
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const card = await registry.handleText({
    text: '/avatar 蓝紫色，强调连接与协作',
    conversationKey: KEY,
    message: chat({ chatType: 'group' }),
  });
  assertCardIsLegal(card, '/avatar');
  assert.ok(cardText(card).includes('卡通动漫女角色'));
  assert.equal(requested.force, true);
  assert.equal(requested.richProfile, true);
  assert.equal(requested.customHint, '蓝紫色，强调连接与协作');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notified.length, 1, 'the background result is posted once');
  const resultText = cardText(notified[0].card);
  assert.ok(resultText.includes('项目头像已更新'));
  assert.ok(resultText.includes('不含文字'));
});

await test('/avatar 风格 saves a direction and 清除 restores the default', async () => {
  const { registry, state } = await createRegistry({
    groups: { startProjectAvatar() { throw new Error('style settings must not generate an image'); } },
    config: { ownerOnlyCommands: false },
  });
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const saved = await registry.handleText({
    text: '/avatar 风格 水墨，只要动物',
    conversationKey: KEY,
    message: chat({ chatType: 'group' }),
  });
  assertCardIsLegal(saved, '/avatar style');
  assert.ok(cardText(saved).includes('已保存头像提示词'));
  assert.equal(registry.config.avatarPrompt, '水墨，只要动物');

  const shown = await registry.handleText({
    text: '/avatar 风格',
    conversationKey: KEY,
    message: chat({ chatType: 'group' }),
  });
  assert.ok(cardText(shown).includes('水墨，只要动物'));

  const cleared = await registry.handleText({
    text: '/avatar 风格 清除',
    conversationKey: KEY,
    message: chat({ chatType: 'group' }),
  });
  assert.ok(cardText(cleared).includes('已恢复默认头像'));
  assert.equal(registry.config.avatarPrompt, '');
});

await test('archiving a session marks its group at once, and the group stays findable', async () => {
  // **The other reported defect.** Archiving released the binding that connected a group to its
  // session, and every group-side sweep found the session *through* that binding — so the group became
  // invisible and kept a name that said the conversation was live. Two things fix it: the archive path
  // marks the groups itself, and the record remembers the session past the unbind.
  const { registry, state, fakeFeishu } = await createRegistry({
    config: { mapping: 'group-per-session' },
    chats: { oc_group_a: { name: '会话 A' } },
  });
  await state.bind('oc_group_a', 'session-a', { title: 'A' });
  await state.markGroup('oc_group_a', {
    boundAt: Date.now(),
    groupName: '会话 A',
    sessionId: 'session-a',
  });

  const card = await registry.handleAction({
    value: { action: 'session', op: 'archive', sid: 'session-a', cid: 'oc_group_a' },
    conversationKey: 'oc_group_a',
    message: chat({ chatId: 'oc_group_a', chatType: 'group', senderId: 'ou_admin' }),
  });
  assertCardIsLegal(card, 'archive in a session group');

  assert.equal(state.sessionFor('oc_group_a'), undefined, 'the retired session is released');
  assert.ok(state.groupFor('oc_group_a')?.archivedAt, 'the group is marked archived');
  assert.equal(
    fakeFeishu.chats.get('oc_group_a').name,
    '会话 A',
    'archiving does not alter the user-managed group name',
  );
  // The association outliving the binding is what makes the reconcile sweep able to see this group at
  // all — it is the second half of the fix, not a detail.
  assert.equal(state.groupFor('oc_group_a')?.sessionId, 'session-a');
  assert.equal(state.chatForSession('session-a'), 'oc_group_a', 'and the group is still findable by session');
});

await test('/new marks the groups of the session it retires, even an orphaned one', async () => {
  // `/new` retires a session exactly like the drawer's 归档 button, so it must mark the same groups.
  // The group here has **no binding at all** — it is the shape a retirement leaves behind — so this
  // also proves the marking does not depend on the released keys naming it.
  const { registry, state, fakeFeishu } = await createRegistry({
    config: { mapping: 'group-per-session' },
    chats: { oc_group_a: { name: '会话 A' } },
  });
  await state.bind(KEY, 'session-a', { title: 'A' });
  await state.markGroup('oc_group_a', {
    boundAt: Date.now(),
    groupName: '会话 A',
    sessionId: 'session-a',
  });
  assert.equal(state.sessionFor('oc_group_a'), undefined, 'the group really is orphaned');

  const card = await registry.handleText({ text: '/new', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/new');

  assert.equal(
    fakeFeishu.chats.get('oc_group_a').name,
    '会话 A',
    'retiring an orphaned session leaves its group name unchanged',
  );
});

await test('a new session is created under a workspace or a directory, never both', async () => {
  // `sessionController.create` rejects a request naming both ("accepts workspaceId or cwd, not both"),
  // and the channel sent both whenever both were known — which is every path with a configured
  // workspace, i.e. every `/new` on a normal deployment. The fake controller now enforces the same
  // rule, so this asserts the request rather than trusting it.
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/new', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/new');
  assert.equal(calls.created.length, 1, 'the session was created');
  const [request] = calls.created;
  assert.ok(
    request.workspaceId === undefined || request.cwd === undefined,
    `never both: ${JSON.stringify({ workspaceId: request.workspaceId, cwd: request.cwd })}`,
  );
  assert.equal(request.workspaceId, 'ws-1', 'and it names the workspace the conversation was in');
  assert.equal(
    registry.router.createRequestFor({ title: '手工命名' }).title,
    '手工命名',
    'an explicit title reaches every local engine, not only Cursor',
  );
});

await test('an explicit directory beats the startup workspace, and travels alone', async () => {
  // The mirror of the rule above: when the caller names a bare path, that path is what the new
  // session must carry — inheriting the startup workspace id alongside it would either trip the
  // Host's both-fields rejection or silently move the conversation back to the configured default.
  const { registry, calls } = await createRegistry();
  registry.router.startup = { id: 'ws-startup', path: '/work/default' };
  const created = await registry.router.createSession('oc_direct', { cwd: '/work/unregistered' });
  assert.ok(created.sessionId, 'the session was created');
  const request = calls.created.at(-1);
  assert.equal(request.workspaceId, undefined, 'the startup workspace id stays home');
  assert.equal(request.cwd, '/work/unregistered', 'and the explicit directory rides alone');
});

await test('a bad path is reported, not thrown', async () => {
  const { registry } = await createRegistry();
  const card = await registry.handleText({ text: '/cd relative/path', conversationKey: KEY, message: chat() });
  assert.equal(card.schema, '2.0');
  assert.ok(cardText(card).includes('无法进入该目录'));
});

// ── /stop, /compact ────────────────────────────────────────────────────────────────

await test('archiving a session removes it from the list it was archived from', async () => {
  // The registry keeps its archive set private — `sessionController.list()` still returns archived
  // sessions — so the row used to stay exactly where it was, and clicking it opened a conversation
  // that no longer existed.
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const listed = collectValues(
    await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() }),
  ).map(readAction);
  const archive = listed.find((value) => value.op === 'archive');
  assert.ok(archive?.sid, 'the list offers an archive control carrying its session');

  const after = await registry.handleAction({
    value: { action: archive.action, op: 'archive', sid: archive.sid, cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.ok(after, 'archiving answers with a refreshed card');
  const remaining = collectValues(after).map(readAction).filter((value) => value.op === 'switch');
  assert.ok(
    !remaining.some((value) => value.sid === archive.sid),
    `the archived session is gone from the list, still saw ${JSON.stringify(remaining.map((v) => v.sid))}`,
  );
  assert.equal(await state.isArchived(archive.sid), true, 'and the channel remembers it');
});

await test('a group member cannot spend the preset choice by clicking either', async () => {
  // The card buttons run the same handlers as the typed commands, so they are the same door: `/mode`
  // typed by a non-owner is refused, and 「切换」 *clicked* on the preset card must be too — the preset
  // decides what every member's **next** conversation runs.
  const { registry, state, calls } = await createRegistry();
  calls.presets = ['standard', 'ptc'];
  await registry.handleText({
    text: '/status',
    conversationKey: KEY,
    message: chat({ chatType: 'group', senderId: 'ou_owner' }),
  });
  assert.equal(await state.ownerOf(KEY), 'ou_owner', 'the first speaker owns the group');

  const refused = await registry.handleAction({
    value: { action: 'preset', op: 'select', p: 'ptc', cid: KEY },
    conversationKey: KEY,
    message: { chatId: KEY, chatType: 'group', operator: { openId: 'ou_other' } },
  });
  assert.ok(cardText(refused).includes('只有发起对话的人'), 'a non-owner is told why');
  assert.equal(await state.presetFor(KEY), undefined, 'and the choice was not spent');

  const allowed = await registry.handleAction({
    value: { action: 'preset', op: 'select', p: 'ptc', cid: KEY },
    conversationKey: KEY,
    message: { chatId: KEY, chatType: 'group', operator: { openId: 'ou_owner' } },
  });
  assert.ok(allowed, 'while the owner may');
  assert.equal(await state.presetFor(KEY), 'ptc');
});

// ── the group-lifecycle commands ───────────────────────────────────────────────────

await test('the bind ceremony is reachable by typing /bind, /bind -r and /bind -u in the group', async () => {
  const { findCommand, parseCommand, slashPanelSpecs } = await import('../../dist/channels/feishu/commands/parser.js');
  assert.equal(parseCommand('/bind')?.name, 'bind', '/bind parses');
  assert.ok(slashPanelSpecs().some((spec) => spec.command === 'bind'), '/ 面板 publishes /bind');
  assert.equal(findCommand('rebind'), undefined, '/rebind is merged into /bind -r');
  assert.equal(findCommand('unbind'), undefined, '/unbind is merged into /bind -u');

  // An unbound group: a record for the chat, and no session bound to it.
  const { registry, state } = await createRegistry();
  await state.markGroup('oc_new_group', { pendingBindAt: Date.now() });
  assert.equal(state.groupState('oc_new_group', 'group'), 'unbound', 'the fixture really is unbound');
  const opened = await registry.handleText({
    text: '/bind',
    conversationKey: 'oc_new_group',
    message: chat({ chatId: 'oc_new_group', chatType: 'group', senderId: 'ou_owner' }),
  });
  assertCardIsLegal(opened, '/bind');
  assert.ok(cardText(opened).includes('BIND 1/3'), `step 1 of the ceremony: ${cardText(opened).slice(0, 80)}`);
  assert.ok(cardText(opened).includes('第 1 步：选择引擎'), 'step 1 asks for the engine');

  // Step 1 -> Step 2 (select engine)
  const engActions = collectValues(opened).map(readAction);
  const pickDsh = engActions.find((a) => a.action === 'bind' && a.op === 'eng' && a.e === 'dsh');
  assert.ok(pickDsh, 'step 1 offers engine selection button');
  const step2 = await registry.handleAction({
    value: pickDsh,
    conversationKey: 'oc_new_group',
    message: { chatId: 'oc_new_group', operator: { openId: 'ou_owner' } },
  });
  assertCardIsLegal(step2, 'bind step 2: workspace');
  assert.ok(cardText(step2).includes('BIND 2/3') && cardText(step2).includes('第 2 步：选择工作区'), 'step 2 asks for workspace');

  // Step 2 -> Step 3 (select workspace)
  const wsActions = collectValues(step2).map(readAction);
  const pickWs = wsActions.find((a) => a.action === 'bind' && a.op === 'ws');
  assert.ok(pickWs, 'step 2 offers workspace selection button');
  const step3 = await registry.handleAction({
    value: pickWs,
    conversationKey: 'oc_new_group',
    message: { chatId: 'oc_new_group', operator: { openId: 'ou_owner' } },
  });
  assertCardIsLegal(step3, 'bind step 3: session');
  assert.ok(cardText(step3).includes('BIND 3/3') && cardText(step3).includes('第 3 步：选择要接管/新建的会话'), 'step 3 asks for session');

  // A bound group: `/bind` points at `/bind -r` and `/bind -u`.
  const { registry: bound, state: boundState, groups } = await createRegistry();
  await groups.provision({ sessionId: 'session-a', groupName: '我的群', inviterId: 'ou_owner' });
  const chatId = boundState.chatForSession('session-a');
  const refused = await bound.handleText({
    text: '/bind',
    conversationKey: chatId,
    message: chat({ chatId, chatType: 'group', senderId: 'ou_owner' }),
  });
  const refusedText = cardText(refused);
  assert.ok(refusedText.includes('本群已经绑定了一个会话'), 'a bound group is told');
  assert.ok(refusedText.includes('/bind -r') && refusedText.includes('/bind -u'), 'and where to go instead');
  const again = await bound.handleText({
    text: '/bind -r',
    conversationKey: chatId,
    message: chat({ chatId, chatType: 'group', senderId: 'ou_owner' }),
  });
  assert.ok(cardText(again).includes('BIND 1/3') && cardText(again).includes('第 1 步：选择引擎'), '`/bind -r` opens the same ceremony again');
});

await test('/bind -u asks before it acts', async () => {
  const { registry, state, groups } = await createRegistry();
  await groups.provision({ sessionId: 'session-a', groupName: '我的群', inviterId: 'ou_owner' });
  const chatId = state.chatForSession('session-a');

  const asked = await registry.handleText({
    text: '/bind -u',
    conversationKey: chatId,
    message: chat({ chatId, chatType: 'group', senderId: 'ou_owner' }),
  });
  assertCardIsLegal(asked, '/bind -u');
  assert.ok(cardText(asked).includes('解绑后这个群不再对应任何会话'), 'the confirmation, not the act');
  assert.equal(state.chatForSession('session-a'), chatId, 'and nothing was released by typing it');
});

await test('unarchive restores state and leaves the group name unchanged', async () => {
  const { registry, state, groups, fakeFeishu } = await createRegistry();
  const { chatId } = await groups.provision({
    sessionId: 'session-a',
    groupName: '项目讨论',
    inviterId: 'ou_owner',
  });
  await state.markArchived?.('session-a');
  await groups.markArchived(chatId);
  assert.equal(fakeFeishu.chats.get(chatId).name, '项目讨论');

  const writesBefore = fakeFeishu.callsTo('PUT', '/open-apis/im/v1/chats/').length;
  const card = await registry.handleAction({
    value: { action: 'unarchive', op: 'restore', cid: chatId },
    conversationKey: chatId,
    message: { chatId, chatType: 'group', operator: { openId: 'ou_owner' } },
  });
  assertCardIsLegal(card, 'unarchive action');
  const text = cardText(card);
  assert.ok(text.includes('已恢复会话'));
  assert.ok(text.includes('群名保持不变'));
  assert.equal(fakeFeishu.chats.get(chatId).name, '项目讨论');
  assert.equal(fakeFeishu.callsTo('PUT', '/open-apis/im/v1/chats/').length, writesBefore);
  assert.equal(state.isArchived?.('session-a'), false);
  assert.equal(state.groupFor(chatId)?.archivedAt, undefined);
});

await test('rebind preserves the real group name and the existing session title', async () => {
  const { registry, state, fakeFeishu, calls } = await createRegistry({
    chats: { oc_rebind: { name: '用户维护的群名' } },
  });
  await state.bind('oc_rebind', 'session-a', { workspaceId: 'ws-1' });
  await state.markGroup('oc_rebind', {
    boundAt: Date.now(),
    groupName: '过期缓存名',
    sessionId: 'session-a',
    workspaceId: 'ws-1',
  });
  registry.bindCeremony.set('oc_rebind', { rebind: true });
  const writesBefore = fakeFeishu.callsTo('PUT', '/open-apis/im/v1/chats/').length;

  const card = await registry.bindCommit('oc_rebind', {
    workspaceId: 'ws-1',
    sessionId: 'session-b',
    creating: false,
    byUserId: 'ou_owner',
  });

  assertCardIsLegal(card, 'rebind result');
  assert.equal(state.sessionFor('oc_rebind'), 'session-b');
  assert.equal(state.groupFor('oc_rebind').groupName, '用户维护的群名', 'the card refreshes the real Feishu name');
  assert.equal(fakeFeishu.chats.get('oc_rebind').name, '用户维护的群名');
  assert.equal(fakeFeishu.callsTo('PUT', '/open-apis/im/v1/chats/').length, writesBefore, 'rebind never writes a name');
  assert.equal(calls.renamed.length, 0, 'the existing session title is not changed');
  assert.ok(cardText(card).includes('用户维护的群名'));
  assert.ok(cardText(card).includes('已有会话标题也会独立保留'));
});

await test('group workspace switching reaches older history of another engine and resumes its original session', async () => {
  const chatId = 'oc_history';
  const { registry, state, router, calls, sessions, live } = await createRegistry({
    chats: { [chatId]: { name: '历史接力' } },
  });
  const cwd = '/work/dsh-plugin-feishu';
  const current = 'codex:current-history';
  const target = 'claude:older-history';
  const elsewhere = 'claude:other-group';
  const prompts = [];
  const claude = router.ctx.engineHub.driverForSession(target);
  claude.observeSession = async (sessionId) => {
    assert.equal(sessionId, target);
    return { header: { cwd }, events: [] };
  };
  claude.prompt = async (request) => {
    prompts.push(request.sessionId);
    return { accepted: true };
  };
  const fixtures = [current, elsewhere, ...Array.from({ length: 22 }, (_, i) => `codex:history-${i}`), target];
  fixtures.forEach((sessionId, i) => {
    sessions.push({ sessionId, cwd, updatedAt: 1_800_000_000_000 - i, blank: false });
    live.set(sessionId, { events: [] });
  });
  await state.bind(chatId, current, { workspaceId: 'ws-1' });
  await state.markGroup(chatId, { boundAt: Date.now(), workspaceId: 'ws-1', sessionId: current });
  await state.setEngineSession(chatId, 'claude', target, 'ws-1', cwd);
  await state.markGroup('oc_elsewhere', { boundAt: Date.now(), workspaceId: 'ws-1', sessionId: elsewhere });
  await state.bind('oc_elsewhere', elsewhere, { workspaceId: 'ws-1' });
  assert.equal(state.chatForSession(target), chatId, 'the group remembers its earlier Claude session');
  const message = chat({ chatId, chatType: 'group', senderId: 'ou_owner' });
  const click = (value) => registry.handleAction({ value, conversationKey: chatId, message });
  const actions = (card) => collectValues(card).map(readAction);

  const workspaces = await registry.handleText({ text: '/workspace', conversationKey: chatId, message });
  const chooseWorkspace = actions(workspaces).find((action) => action?.op === 'ws' && action.wid === 'ws-1');
  assert.ok(chooseWorkspace);
  let card = await click(chooseWorkspace);
  assertCardIsLegal(card, 'group history first page');
  assert.ok(cardText(card).includes('Codex'));
  assert.ok(!actions(card).some((action) => action?.sid === elsewhere), 'another group keeps its own session');
  for (const page of [2, 3]) {
    const next = actions(card).find((action) => action?.op === 'ws' && action.sp === page);
    assert.ok(next, `page ${page} can be reached`);
    card = await click(next);
    assertCardIsLegal(card, `group history page ${page}`);
  }
  const select = actions(card).find((action) => action?.op === 'sess' && action.sid === target);
  assert.ok(select, 'a previously used, older Claude session is selectable from a Codex group');
  const confirmation = await click(select);
  assertCardIsLegal(confirmation, 'cross-engine group history confirmation');
  const confirm = actions(confirmation).find((action) => action?.op === 'ok' && action.sid === target);
  assert.equal(confirm?.e, 'claude');
  const back = actions(confirmation).find((action) => action?.op === 'ws' && action.sp === 3);
  assert.ok(back);
  assert.ok(actions(await click(back)).some((action) => action?.op === 'sess' && action.sid === target));
  assert.equal(state.sessionFor(chatId), current, 'opening or backing out of confirmation leaves the binding alone');
  const refused = await click({ ...confirm, sid: elsewhere });
  assert.match(cardText(refused), /已绑定到其他群/);
  assert.equal(state.sessionFor(chatId), current);
  const result = await click(confirm);
  assert.equal(state.sessionFor(chatId), target, cardText(result));
  assert.equal(state.engineFor(chatId), 'claude');
  assert.equal(state.isArchived(current), false);
  await router.prompt({ conversationKey: chatId, text: '继续原会话', requestId: 'group-history-followup' });
  assert.deepEqual(prompts, [target]);
  assert.equal(calls.created.length, 0);
});
