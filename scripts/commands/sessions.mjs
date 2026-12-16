/**
 * sessions
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "<a test name>"
 *
 * @module scripts/commands/sessions
 */

import * as harness from './harness.mjs';

const {
  assert,
  KEY,
  assertCardIsLegal,
  cardText,
  chat,
  collectValues,
  createRegistry,
  readAction,
  test,
} = harness;

// ── /status ────────────────────────────────────────────────────────────────────────

await test('status with no session explains how to start one', async () => {
  const { registry, state } = await createRegistry();
  const card = await registry.handleText({ text: '/status', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/status (empty)');
  assert.ok(cardText(card).includes('还没有会话'), 'the empty state is honest');
});

await test('status on a bound session reports the model, workspace and context', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/status', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/status');
  const text = cardText(card);
  assert.ok(text.includes('deepseek-chat'), 'the effective model is the title');
  assert.ok(text.includes('dsh-plugin-feishu'), 'the workspace is named');
  assert.ok(text.includes('42K'), 'context usage is shown');
});

await test('every chip on the status card addresses a real command', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/status', conversationKey: KEY, message: chat() });
  const values = collectValues(card);
  assert.ok(values.length >= 4, 'the card offers controls');
  for (const value of values) {
    const action = readAction(value);
    assert.ok(action, 'every value decodes');
    assert.ok(typeof action.action === 'string' && action.action.length > 0, 'and names an action');
    assert.ok(!action.action.includes('#'), 'the nonce is stripped');
  }
});

// ── /new ───────────────────────────────────────────────────────────────────────────

await test('new archives the previous session and binds a fresh one', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/new', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/new');
  assert.deepEqual(calls.archived, ['session-a'], 'the old session is archived, not deleted');
  const bound = state.sessionFor(KEY);
  assert.ok(bound && bound !== 'session-a', 'a new session is bound');
  assert.equal(calls.created[0].workspaceId, 'ws-1', 'and it stays in the same workspace');
  assert.equal(calls.created[0].title, undefined, '/new leaves title generation to the first real request');
});

await test('new closes the old card and stops routing the retired session', async () => {
  // **The report "切 /new 之后之前没停止，卡片还是在更新，时间还在变".** Two things kept the retired
  // session alive on screen: nothing ever closed the card the conversation was reading (the retired
  // turn's own `turn/end` is precisely what a card waiting for its next turn tolerates), and the
  // router's reverse index still mapped the retired session onto this conversation — so its abort and
  // its last frames resolved to the card the *new* session was about to open.
  const { registry, state, router, retiredCards } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  router.rememberBinding('session-a', KEY);
  assert.equal(router.conversationFor('session-a'), KEY, 'the conversation resolves while it is bound');

  const card = await registry.handleText({ text: '/new', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/new');
  assert.deepEqual(retiredCards, [{ conversationKey: KEY, reason: 'aborted' }], 'the old card was closed');
  assert.equal(
    router.conversationFor('session-a'),
    undefined,
    'and the retired session no longer routes to it',
  );
  const bound = state.sessionFor(KEY);
  assert.equal(router.conversationFor(bound), KEY, 'while the new session does');
});

await test('every conversation released by a retirement loses its live card', async () => {
  // One session can serve a direct chat, a group and a topic at once. Retiring it releases all of
  // them, and with the routing forgotten the turn end that used to close their cards resolves to
  // nothing — so each of them would tick until the thirty-minute valve unless it is closed here too.
  const { registry, state, retiredCards } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  await state.bind('oc_group_9', 'session-a', { workspaceId: 'ws-1' });
  await registry.handleText({ text: '/new', conversationKey: KEY, message: chat() });
  assert.deepEqual(
    retiredCards.map((item) => item.conversationKey).sort(),
    [KEY, 'oc_group_9'].sort(),
    'both conversations bound to the retired session were closed',
  );
});

await test('archiving an unrelated session leaves the running card alone', async () => {
  // The regression the guard exists for: closing "the conversation's card" whenever *any* session is
  // archived would cut off a reply that is still streaming, from the drawer that is meant to manage
  // history rather than the current turn.
  const { registry, state, retiredCards } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() });
  await registry.handleAction({
    value: { action: 'session', op: 'archive', sid: 'session-b', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.deepEqual(retiredCards, [], 'nothing on screen was closed');
});

await test('archiving the bound session closes its card and retires its routing', async () => {
  const { registry, state, router, retiredCards } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  router.rememberBinding('session-a', KEY);
  await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() });
  const card = await registry.handleAction({
    value: { action: 'session', op: 'archive', sid: 'session-a', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(card, 'archive result');
  assert.deepEqual(retiredCards, [{ conversationKey: KEY, reason: 'aborted' }], 'its card was closed');
  assert.equal(router.conversationFor('session-a'), undefined, 'and it stopped routing');
});

await test('the session list shows history and offers switch and archive', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  await state.bind('oc_b', 'session-b', { title: 'B' });
  await state.markGroup('oc_b', { boundAt: Date.now(), groupName: 'B' });
  const card = await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/resume');
  const values = collectValues(card).map(readAction);
  assert.ok(
    values.some((value) => value.action === 'session' && value.op === 'switch' && value.sid === 'session-b'),
    'session-b can be switched to',
  );
  assert.ok(
    values.some((value) => value.action === 'session' && value.op === 'archive'),
    'a session can be archived from the list',
  );
  assert.ok(cardText(card).includes('● 当前'), 'the bound session is marked current');
  assert.ok(JSON.stringify(card).includes('"type":"open_url"'), 'a grouped session offers 打开群聊 beside 切换');
  assert.ok(cardText(card).includes('打开群聊'));
});

await test('switching conversations rebinds the chat without archiving anything', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() });
  const card = await registry.handleAction({
    value: { action: 'session', op: 'switch', sid: 'session-b', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(card, 'switch result');
  assert.equal(state.sessionFor(KEY), 'session-b');
  assert.equal(calls.archived.length, 0, 'switching is not destructive');
  assert.ok(cardText(card).includes('已切换到该会话'), 'with feedback');
});

await test('archiving the bound session leaves the chat pointed at something live', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-b', { workspaceId: 'ws-1' });
  await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() });
  const card = await registry.handleAction({
    value: { action: 'session', op: 'archive', sid: 'session-b', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(card, 'archive result');
  assert.equal(state.sessionFor(KEY), undefined, 'the dead binding is dropped');
  assert.ok(cardText(card).includes('已归档'), 'and the user is told');
});

// ── /model ─────────────────────────────────────────────────────────────────────────

await test('the model picker groups by provider and pages', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/model', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/model');
  const text = cardText(card);
  assert.ok(text.includes('DeepSeek'), 'provider tab');
  assert.ok(text.includes('Claude'), 'provider tab');
  assert.ok(text.includes('● 当前'), 'the active model is marked');
  assert.ok(text.includes('使用'), 'assignable models offer a switch chip');
});

await test('an exact model name switches directly', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/model claude-sonnet-4', conversationKey: KEY, message: chat() });
  assert.equal(calls.selected.length, 1, 'one selection was made');
  assert.deepEqual(
    { provider: calls.selected[0].provider, model: calls.selected[0].model },
    { provider: 'anthropic', model: 'claude-sonnet-4' },
  );
  assert.ok(cardText(card).includes('已切换到'), 'and the status card confirms it');
});

await test('an ambiguous name opens the picker filtered, rather than guessing', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/model deepseek', conversationKey: KEY, message: chat() });
  assert.equal(calls.selected.length, 0, 'nothing is switched on an ambiguous match');
  const text = cardText(card);
  assert.ok(text.includes('匹配到 2 个模型'), 'the picker says why');
  assert.ok(text.includes('筛选'), 'and shows the active filter');
});

await test('an unknown name opens the picker with a warning', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/model gpt-99', conversationKey: KEY, message: chat() });
  assert.ok(cardText(card).includes('没有找到'), 'the miss is reported');
});

await test('a model chip in the card switches that model', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  await registry.handleText({ text: '/model', conversationKey: KEY, message: chat() });
  const card = await registry.handleAction({
    value: { action: 'model', op: 'select', m: 'gpt-5', pv: 'openai', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(card, 'model select');
  assert.equal(calls.selected.at(-1).model, 'gpt-5');
  assert.ok(cardText(card).includes('已切换到'), 'confirmed on the status card');
});

await test('restore-default puts the session back on the deployment default', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleAction({
    value: { action: 'model', op: 'reset', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(calls.selected.at(-1).model, 'deepseek-chat');
  assert.ok(cardText(card).includes('已恢复默认模型'));
});

await test('/engine shows the picker card and switches backend engine (including hot-swap in groups)', async () => {
  const { registry, state } = await createRegistry();
  const card = await registry.handleText({ text: '/engine', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, 'engine picker');
  const text = cardText(card);
  assert.ok(text.includes('DeepSeek Harness'), 'lists DeepSeek Harness');
  assert.ok(text.includes('Cursor'), 'lists Cursor');

  const switched = await registry.handleText({ text: '/engine cursor', conversationKey: KEY, message: chat() });
  assertCardIsLegal(switched, 'engine switch');
  assert.equal(state.engineFor('oc_chat_1'), 'cursor');
  assert.ok(cardText(switched).includes('Cursor'));

  const created = await registry.handleText({ text: '/new --cursor', conversationKey: KEY, message: chat() });
  assertCardIsLegal(created, 'new --cursor');
  assert.ok(state.sessionFor(KEY)?.startsWith('cursor:'), 'creates a cursor: session');

  const defaultChanged = await registry.handleText({
    text: '/engine default cursor',
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(defaultChanged, 'engine default cursor');
  assert.ok(cardText(defaultChanged).includes('全局默认引擎设为 Cursor'));

  // Even when global defaultEngine is 'cursor', switching back to 'dsh' must use/create a DSH session,
  // and /workspace must only list sessions belonging to the active engine.
  const backToDsh = await registry.handleText({ text: '/engine dsh', conversationKey: KEY, message: chat() });
  assertCardIsLegal(backToDsh, 'engine switch back to dsh');
  assert.equal(state.engineFor('oc_chat_1'), 'dsh');
  assert.ok(!state.sessionFor(KEY)?.startsWith('cursor:'), 'active session after /engine dsh is a DSH session');

  const dshWsCard = await registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  assertCardIsLegal(dshWsCard, 'workspace card under dsh');
  const dshWsValues = collectValues(dshWsCard);
  assert.ok(
    !dshWsValues.some((v) => typeof v?.sid === 'string' && v.sid.startsWith('cursor:')),
    '/workspace under DSH does not mix in cursor: sessions',
  );

  await registry.handleText({ text: '/engine cursor', conversationKey: KEY, message: chat() });
  const cursorWsCard = await registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  assertCardIsLegal(cursorWsCard, 'workspace card under cursor');
  const cursorWsValues = collectValues(cursorWsCard);
  assert.ok(
    !cursorWsValues.some((v) => typeof v?.sid === 'string' && !v.sid.startsWith('cursor:')),
    '/workspace under Cursor does not mix in DSH sessions',
  );

  // Switching workspace under Cursor and then switching engine to DSH (and back to Cursor)
  // MUST keep the conversation inside the newly selected workspace (`ws-2`), never snapping back to `ws-1`!
  await registry.handleAction({
    value: { action: 'workspace', op: 'switch', wid: 'ws-2' },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(
    state.entryFor(KEY)?.workspaceId,
    'ws-2',
    'conversation is now in ws-2 under cursor',
  );
  const cursorSessionInWs2 = state.sessionFor(KEY);
  assert.ok(cursorSessionInWs2?.startsWith('cursor:'), 'created/bound a cursor session in ws-2');
  assert.equal(
    state.engineSessionFor('oc_chat_1', 'cursor'),
    cursorSessionInWs2,
    'engineSessions[chat].cursor is updated to the ws-2 session on bind',
  );

  // Switch engine to DSH via the in-card engine switch button inside /workspace
  const ws2DshCard = await registry.handleAction({
    value: { action: 'session', op: 'engine', e: 'dsh', wid: 'ws-2' },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(ws2DshCard, 'in-card engine switch to dsh in ws-2');
  assert.equal(state.engineFor('oc_chat_1'), 'dsh');
  assert.equal(
    state.sessionFor(KEY),
    'session-c',
    'switching engine to dsh in ws-2 binds ws-2 DSH session (session-c), not ws-1 remembered session-a',
  );
  assert.equal(state.entryFor(KEY)?.workspaceId, 'ws-2', 'workspace stays ws-2 after switching to dsh');

  // Switch engine back to Cursor via /engine cursor: stays in ws-2 and restores cursorSessionInWs2
  await registry.handleText({ text: '/engine cursor', conversationKey: KEY, message: chat() });
  assert.equal(state.sessionFor(KEY), cursorSessionInWs2, 'restores ws-2 cursor session');
  assert.equal(state.entryFor(KEY)?.workspaceId, 'ws-2', 'workspace remains ws-2');

  // Regression: archiving the only Cursor session in ws-2 and then switching engine in /workspace
  // must stay locked in ws-2 and never jump back to ws-1!
  await registry.handleAction({
    value: { action: 'session', op: 'archive', sid: cursorSessionInWs2, wid: 'ws-2', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(state.workspaceFor(KEY), 'ws-2', 'workspace remains locked to ws-2 after archiving its session');
  const afterArchiveSwitch = await registry.handleAction({
    value: { action: 'session', op: 'engine', e: 'dsh', wid: 'ws-2' },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(afterArchiveSwitch, 'engine switch after archiving session in ws-2');
  assert.equal(state.sessionFor(KEY), 'session-c', 'binds ws-2 DSH session (session-c), never jumping back to ws-1');
  assert.equal(state.workspaceFor(KEY), 'ws-2', 'workspace is still ws-2');

  // Regression: per-workspace session locking across workspace and engine switches
  // Switch to ws-1 and explicitly lock onto the older session `session-b` (instead of `session-a`)
  await registry.handleAction({
    value: { action: 'session', op: 'switch', sid: 'session-b', wid: 'ws-1', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(state.sessionFor(KEY), 'session-b', 'locked onto session-b in ws-1');
  // Switch to ws-2 and then back to ws-1: must restore `session-b`, not `session-a`
  await registry.handleAction({
    value: { action: 'workspace', op: 'switch', wid: 'ws-2' },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(state.sessionFor(KEY), 'session-c', 'in ws-2');
  await registry.handleAction({
    value: { action: 'workspace', op: 'switch', wid: 'ws-1' },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(state.sessionFor(KEY), 'session-b', 'switching back to ws-1 restores its locked session-b');
});

await test('GatewayServer & EngineHub emit OutboundBridge-compatible stream, 2-arg session/event, and approval waterfall', async () => {
  const { GatewayServer } = await import('../../dist/gateway/server.js');
  const { normalizeCursorMode } = await import('../../dist/engines/cursor/index.js');
  const { presetCard } = await import('../../dist/channels/feishu/cards/picker/preset.js');

  assert.equal(normalizeCursorMode('standard'), 'agent', 'DSH standard preset normalizes to Cursor agent mode');
  assert.equal(normalizeCursorMode('minimal'), 'ask', 'DSH minimal preset normalizes to Cursor ask mode');
  assert.equal(normalizeCursorMode('cordis'), 'plan', 'DSH cordis preset normalizes to Cursor plan mode');
  assert.equal(normalizeCursorMode('agent'), 'agent');

  // Verify presetCard offers a switch button back to agent when active='ask' and pending='agent' with appliesNow=true
  const modeCardJson = JSON.stringify(
    presetCard({
      presets: [
        { id: 'agent', name: 'Agent' },
        { id: 'plan', name: 'Plan' },
        { id: 'ask', name: 'Ask' },
      ],
      active: 'ask',
      pending: 'agent',
      defaultId: 'agent',
      appliesNow: true,
      scope: { conversationKey: 'feishu:p2p:oc_1', sessionId: 'cursor:1' },
    }),
  );
  assert.ok(modeCardJson.includes('"p":"agent"'), 'appliesNow presetCard keeps switch button for agent mode even when pending===agent');

  const { EngineHub } = await import('../../dist/engines/hub.js');
  const { createGatewayHostServices } = await import('../../dist/gateway/services.js');

  const testEnv = { ...process.env, DSH_DISABLE_DESKTOP_BRIDGE: '1' };
  let hubRef;
  const hostServices = createGatewayHostServices({
    getEngineHub: () => hubRef,
    getConfig: () => ({ defaultEngine: 'cursor' }),
    env: testEnv,
  });
  const hostCtx = {
    get: (name) => hostServices[name],
    on: () => () => {},
  };
  hubRef = new EngineHub({
    hostCtx,
    log: { info() {}, warn() {}, debug() {}, error() {} },
    getConfig: () => ({ defaultEngine: 'cursor' }),
    env: testEnv,
  });

  const createdSessions = [];
  const offCreated = hubRef.ctx.on('session/created', (session) => {
    createdSessions.push(session);
  });
  hubRef.dsh.onDesktopSessionDiscovered('session-desktop-1', {
    cwd: process.cwd(),
    isInitialSnapshot: false,
  });
  offCreated?.();
  assert.equal(createdSessions.length, 1, 'EngineHub forwards session/created from DshEngine');
  assert.equal(createdSessions[0].id, 'session-desktop-1');

  const wsHandle = await hostServices.workspaceRegistry.create(process.cwd());
  assert.ok(wsHandle?.id && wsHandle?.path, 'workspaceRegistry.create returns a valid workspace handle');
  assert.equal(hostServices.workspaceRegistry.get(wsHandle.id)?.path, wsHandle.path, 'workspaceRegistry.get resolves by id');

  // Regression: removing a workspace via workspaceRegistry.remove must not be resurrected by EngineHub.list()
  // even when an unarchived session still has cwd pointing at that workspace path.
  await hostServices.workspaceRegistry.remove(wsHandle.id);
  const listedAfterRemove = hubRef.ctx.get('workspaceRegistry').list();
  assert.ok(
    !listedAfterRemove.some((w) => w.id === wsHandle.id || w.path === wsHandle.path),
    'removed workspace stays removed even when unarchived sessions still reference its cwd',
  );
  hubRef.dispose();
});



// ── the binding follows the session, not the other way round ────────────────────

await test('a rebind without a workspace resolves it from the session and repairs the group record', async () => {
  const { state, router, ctx } = await createRegistry();
  const dataflow = await ctx.get('workspaceRegistry').create('/work/dataflow');
  // The `/engine` and rewind paths pass no workspace: the session's own directory is the only truth.
  router.sessionCwd = async () => ({ cwd: '/work/dataflow' });
  await state.bind(KEY, 'codex:sess-moved', { workspaceId: 'ws-1' });
  await state.markGroup(KEY, { sessionId: 'codex:sess-moved', workspaceId: 'ws-1', boundAt: Date.now() });

  await router.bindExisting(KEY, 'codex:sess-moved', { allowRebind: true });

  assert.equal(state.entryFor(KEY).workspaceId, dataflow.id, 'the chat follows the session it entered');
  assert.equal(
    state.groupFor(KEY).workspaceId,
    dataflow.id,
    'and the group record — which `/menu` reads first — is rewritten too',
  );
});

await test('a rebind in a chat with no group record never creates one', async () => {
  const { state, router, ctx } = await createRegistry();
  await ctx.get('workspaceRegistry').create('/work/dataflow');
  router.sessionCwd = async () => ({ cwd: '/work/dataflow' });
  await state.bind(KEY, 'codex:sess-dm', { workspaceId: 'ws-1' });

  await router.bindExisting(KEY, 'codex:sess-dm', { allowRebind: true });

  assert.equal(state.groupFor(KEY), undefined, 'a direct chat is not turned into a phantom group');
});

await test('/model and /engine re-resolve a stale workspace before answering', async () => {
  const { registry, state, router, ctx } = await createRegistry();
  const dataflow = await ctx.get('workspaceRegistry').create('/work/dataflow');
  router.sessionCwd = async () => ({ cwd: '/work/dataflow' });
  const stale = async () => {
    await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
    await state.markGroup(KEY, { sessionId: 'session-a', workspaceId: 'ws-1', boundAt: Date.now() });
  };

  await stale();
  await registry.handleText({ text: '/model', conversationKey: KEY, message: chat() });
  assert.equal(state.groupFor(KEY).workspaceId, dataflow.id, '/model healed the label the header shows');
  assert.equal(state.entryFor(KEY).workspaceId, dataflow.id, 'and the stored binding');

  await stale();
  await registry.handleText({ text: '/engine', conversationKey: KEY, message: chat() });
  assert.equal(state.groupFor(KEY).workspaceId, dataflow.id, '/engine heals it the same way');
});

await test('an unregistered directory keeps the stored workspace instead of clearing it', async () => {
  const { state, router } = await createRegistry();
  router.sessionCwd = async () => ({ cwd: '/tmp/not-a-registered-workspace' });
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  await state.markGroup(KEY, { sessionId: 'session-a', workspaceId: 'ws-1', boundAt: Date.now() });

  const res = await router.refreshBinding(KEY, { reason: 'model' });

  assert.equal(res.changed, false, 'nothing to repair');
  assert.equal(state.entryFor(KEY).workspaceId, 'ws-1', 'the reader still sees a workspace it recognises');
});
