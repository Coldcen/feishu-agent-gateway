/**
 * safety
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "<a test name>"
 *
 * @module scripts/commands/safety
 */

import { symlinkSync } from 'node:fs';

import * as harness from './harness.mjs';

const {
  assert,
  join,
  mkdirSync,
  rmSync,
  writeFileSync,
  KEY,
  SessionRouter,
  assertCardIsLegal,
  cardText,
  chat,
  createRegistry,
  home,
  openState,
  quietLog,
  nextCaseDir,
  resolveConfig,
  test,
} = harness;

// ── cross-conversation safety ──────────────────────────────────────────────────────

await test('sending a file is a skill/agent capability, not a fixed /send slash command', async () => {
  const { registry } = await createRegistry();
  const card = await registry.handleText({ text: '/send preview.html', conversationKey: KEY, message: chat() });
  assert.equal(card, null, '/send is not a fixed slash command; it falls through to the agent');
});

await test('a card action from another conversation is refused', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleAction({
    value: { action: 'session', op: 'switch', sid: 'session-b', cid: 'oc_somewhere_else' },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(card, null, 'a forwarded card must not act on the wrong chat');
  assert.equal(state.sessionFor(KEY), 'session-a', 'and nothing changed');
  assert.equal(calls.archived.length, 0);
});

await test('a stale session id is caught before it becomes a dead binding', async () => {
  const { registry, state, live } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  live.delete('session-b');
  const card = await registry.handleAction({
    value: { action: 'session', op: 'switch', sid: 'session-b', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(state.sessionFor(KEY), 'session-a', 'the binding is untouched');
  assert.ok(cardText(card).includes('已经不存在'), 'and the list refreshes with a reason');
});

rmSync(home, { recursive: true, force: true });

await test('a session that cannot be read is not a session that is gone', async () => {
  // Both used to return `false`, and `bind` unbinds on `false`: one failed observation dropped the
  // reader's conversation and started a fresh one, silently. Only a not-found answers the question.
  const dir = nextCaseDir();
  mkdirSync(dir, { recursive: true });
  process.env.DSH_PROFILE_DIR = dir;
  const state = await openState({ log: quietLog });
  const config = resolveConfig({});
  const routerWith = (query) =>
    new SessionRouter({
      ctx: { get: (name) => (name === 'sessionQuery' ? query : undefined), on: () => () => {} },
      config,
      state,
      log: quietLog,
    });

  const unreadable = routerWith({
    observeSession: async () => {
      throw new Error('transport closed');
    },
  });
  assert.equal(await unreadable.sessionExists('s-1'), true, 'unreadable keeps the binding');

  const gone = routerWith({
    observeSession: async () => {
      throw Object.assign(new Error('session/not-found'), { code: 'session/not-found' });
    },
  });
  assert.equal(await gone.sessionExists('s-2'), false, 'only a not-found is an answer');

  const alive = routerWith({
    observeSession: async () => ({ header: { cwd: '/tmp' }, [Symbol.dispose]() {} }),
  });
  assert.equal(await alive.sessionExists('s-3'), true, 'and a session with a cwd exists');
});

await test('a working-directory lookup says which reason it failed for', async () => {
  // All three used to be `undefined`, and the one message the reader got — 「这个对话还没有工作目录，先发
  // 一条消息让它开始。」 — only fitted the first of them.
  const dir = nextCaseDir();
  mkdirSync(dir, { recursive: true });
  process.env.DSH_PROFILE_DIR = dir;
  const state = await openState({ log: quietLog });
  const config = resolveConfig({});
  const routerWith = (query) =>
    new SessionRouter({
      ctx: { get: (name) => (name === 'sessionQuery' ? query : undefined), on: () => () => {} },
      config,
      state,
      log: quietLog,
    });

  assert.deepEqual(await routerWith(undefined).sessionCwd(undefined), {
    why: '这个对话还没有绑定会话，先发一条消息让它开始。',
  });
  assert.equal(
    (await routerWith(undefined).sessionCwd('s-1')).why,
    '这个 Host 没有提供会话查询接口，无法确定工作目录。',
  );
  const throwing = routerWith({
    observeSession: async () => {
      throw new Error('transport closed');
    },
  });
  assert.ok((await throwing.sessionCwd('s-2')).why.includes('读取会话信息失败'), 'a failed read is its own answer');
  const empty = routerWith({ observeSession: async () => ({ header: {}, [Symbol.dispose]() {} }) });
  assert.equal((await empty.sessionCwd('s-3')).why, '这个会话还没有工作目录。');
  const ok = routerWith({ observeSession: async () => ({ header: { cwd: '/tmp' }, [Symbol.dispose]() {} }) });
  assert.deepEqual(await ok.sessionCwd('s-4'), { cwd: '/tmp' });
});

await test('skills can be kept out of the slash panel by pattern', async () => {
  // The Host's catalog is not a menu: a deployment with the lark-* and office-* packs has dozens of
  // entries, and each one becomes a row in Feishu's `/` panel. The skill still loads when the model asks
  // for it — this is a discovery surface, not a capability gate.
  const { skillMatches, visibleSkills } = await import('../../dist/channels/feishu/commands/parser.js');
  assert.ok(skillMatches('lark-im', 'lark-*'), 'a whole pack');
  assert.ok(skillMatches('lark-im', 'LARK-IM'), 'case-insensitively');
  assert.ok(skillMatches('office-pptx', 'office-ppt*'), 'a family');
  assert.ok(skillMatches('lark-im', '*im'), 'a suffix');
  assert.ok(!skillMatches('lark-im', 'lark-base'), 'an exact pattern matches only itself');
  assert.ok(!skillMatches('lark-im', ''), 'an empty pattern matches nothing');

  const catalog = [{ command: 'lark-im' }, { command: 'lark-base' }, { command: 'office-xlsx' }, { command: 'review' }];
  assert.deepEqual(visibleSkills(catalog, ['lark-*']).map((s2) => s2.command), ['office-xlsx', 'review']);
  assert.deepEqual(visibleSkills(catalog, []).length, 4, 'nothing hidden means everything published');
});

await test('the /skills card hides what the panel would refuse to publish', async () => {
  const { registry, calls } = await createRegistry();
  // The Host's catalog, as the adapter reads it (`sessionSkillCatalog.list`).
  calls.skills = [
    { name: 'lark-im', command: 'lark-im', description: '飞书消息' },
    { name: 'lark-base', command: 'lark-base', description: '飞书多维表格' },
    { name: 'review', command: 'review', description: '审查' },
  ];
  await registry.state?.bind?.(KEY, 'session-a', { workspaceId: 'ws-1' });
  // A fresh object: the resolved config is shared and (for some fields) frozen.
  registry.config = { ...registry.config, skillsHidden: ['lark-*'] };
  const card = await registry.handleText({ text: '/skills', conversationKey: KEY, message: chat() });
  const text = cardText(card);
  assert.ok(!text.includes('lark-im') && !text.includes('lark-base'), `the pack is hidden: ${text.slice(0, 160)}`);
  assert.ok(text.includes('review'), 'and the rest is still offered');
  assert.ok(text.includes('屏蔽 2 个'), 'while saying how many were kept out');
});

await test('skills can be hidden and restored from the chat itself', async () => {
  // The settings field is the deployment-wide default, but the person who wants lark-* gone is looking at
  // the panel in Feishu — so hiding has to be doable by typing, and it has to republish the panel.
  const { registry, state, calls } = await createRegistry();
  let syncs = 0;
  registry.syncPanel = async () => {
    syncs += 1;
    return { synced: 3, failed: 0 };
  };
  calls.skills = [
    { name: 'lark-im', description: '飞书消息' },
    { name: 'lark-base', description: '飞书多维表格' },
    { name: 'review', description: '审查' },
  ];
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const hidden = await registry.handleText({ text: '/skills -hide lark-*', conversationKey: KEY, message: chat() });
  const text = cardText(hidden);
  assert.ok(!text.includes('lark-im') && !text.includes('lark-base'), `the pack is gone: ${text.slice(0, 150)}`);
  assert.ok(text.includes('review'), 'the rest is offered');
  assert.ok(text.includes('已屏蔽 lark-*'), text.slice(0, 150));
  assert.ok(text.includes('屏蔽规则：lark-*'), 'the card carries the rule that is in force');
  assert.deepEqual(state.hiddenSkills(), ['lark-*'], 'and the decision is persisted');
  assert.equal(syncs, 1, 'the panel was republished');

  // Short flag `-s` / `-show` restores a pattern; `-all` / `all` clears everything.
  const restored = await registry.handleText({ text: '/skills -show lark-*', conversationKey: KEY, message: chat() });
  assert.deepEqual(state.hiddenSkills(), [], '-show removes the rule');
  assert.ok(cardText(restored).includes('已取消屏蔽 lark-*'));
  assert.equal(syncs, 2);

  await registry.handleText({ text: '/skills -h lark-*', conversationKey: KEY, message: chat() });
  assert.deepEqual(state.hiddenSkills(), ['lark-*'], 'short flag -h hides too');

  // `/skills -all` (and legacy `/skills all`) clears it — the one thing a settings-only rule could never do.
  const cleared = await registry.handleText({ text: '/skills -all', conversationKey: KEY, message: chat() });
  assert.deepEqual(state.hiddenSkills(), [], 'the list is cleared, not left undefined');
  assert.ok(cardText(cleared).includes('已取消全部屏蔽'), cardText(cleared).slice(0, 120));
  assert.equal(syncs, 4, 'and the panel was republished again');

  // A question about the command still reaches the model.
  assert.equal(
    await registry.handleText({ text: '/skills 怎么同步', conversationKey: KEY, message: chat() }),
    null,
    'unknown arguments fall through (null = the model answers)',
  );
});

await test('clicking an artifact chip sends the file anchored to the card without replacing it', async () => {
  const dir = nextCaseDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.md'), '# Report\n');
  const sent = [];
  const notified = [];
  const { registry, state, router } = await createRegistry({
    artifacts: {
      sendPath: async (chatId, file, opts) => {
        sent.push({ chatId, name: file.name, replyTo: opts?.replyTo, inThread: opts?.inThread });
        return { uploaded: true, messageId: 'om_artifact' };
      },
    },
  });
  registry.notify = async (chatId, card) => {
    notified.push({ chatId, card });
  };
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  router.sessionCwd = async () => ({ cwd: dir });

  const replacement = await registry.handleAction({
    value: { action: 'send_file', ck: KEY, p: 'report.md' },
    conversationKey: KEY,
    message: { chatId: KEY, messageId: 'om_reply_card', operator: { openId: 'ou_alice' } },
  });
  assert.equal(replacement, null, 'the reply card is never overwritten');
  assert.equal(sent.length, 1, 'the file was sent');
  assert.equal(sent[0].name, 'report.md');
  assert.equal(sent[0].replyTo, 'om_reply_card', 'replied under the card');
  assert.equal(sent[0].inThread, false, 'normal group sends to main chat timeline instead of hidden sub-thread');

  const missing = await registry.handleAction({
    value: { action: 'send_file', ck: KEY, p: 'deleted.html' },
    conversationKey: KEY,
    message: { chatId: KEY, messageId: 'om_reply_card', operator: { openId: 'ou_alice' } },
  });
  assert.equal(missing, null, 'still does not overwrite the reply card on error');
  assert.equal(notified.length, 1, 'notifies the chat when the file cannot be sent');
  assert.ok(cardText(notified[0].card).includes('deleted.html'), 'explains which file was missing');

  const foreign = await registry.handleAction({
    value: { action: 'send_file', ck: 'oc_other_chat', p: 'report.md' },
    conversationKey: KEY,
    message: { chatId: KEY, messageId: 'om_reply_card', operator: { openId: 'ou_alice' } },
  });
  assert.equal(foreign, null);
  assert.equal(sent.length, 1, 'a forwarded card from another chat sends nothing');

  // A chip may name a file outside the workspace (`~/.claude/projects/…/memory/x.md`): the turn wrote it,
  // and the answer's own `![](path)` already sends such paths. Refusing only the chip was the 11-17…11-22
  // 「只能发送当前工作目录里的文件」.
  const outside = join(nextCaseDir(), 'memory');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'note.md'), '# Note\n');
  const notifiedBefore = notified.length;
  const outsideResult = await registry.handleAction({
    value: { action: 'send_file', ck: KEY, p: join(outside, 'note.md') },
    conversationKey: KEY,
    message: { chatId: KEY, messageId: 'om_reply_card', operator: { openId: 'ou_alice' } },
  });
  assert.equal(outsideResult, null);
  assert.equal(sent.length, 2, 'a chip for a file outside the workspace is sent');
  assert.equal(sent[1].name, 'note.md');
  assert.equal(notified.length, notifiedBefore, 'and no failure card is posted');

  // A symlink inside the workspace that points out is still refused.
  symlinkSync(join(outside, 'note.md'), join(dir, 'escape.md'));
  await registry.handleAction({
    value: { action: 'send_file', ck: KEY, p: 'escape.md' },
    conversationKey: KEY,
    message: { chatId: KEY, messageId: 'om_reply_card', operator: { openId: 'ou_alice' } },
  });
  assert.equal(sent.length, 2, 'a workspace symlink pointing outside is not followed');
  assert.ok(cardText(notified.at(-1).card).includes('只能发送当前工作目录里的文件'));
});

await test('/send typed in chat stays confined to the workspace', async () => {
  const dir = nextCaseDir();
  mkdirSync(dir, { recursive: true });
  const outside = nextCaseDir();
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.md'), 'x\n');
  const sent = [];
  const { registry, state, router } = await createRegistry({
    artifacts: {
      sendPath: async (_chatId, file) => {
        sent.push(file.name);
        return { uploaded: true, messageId: 'om_artifact' };
      },
    },
  });
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  router.sessionCwd = async () => ({ cwd: dir });
  const card = await registry.doSend(KEY, join(outside, 'secret.md'), { message: { chatId: KEY } });
  assert.equal(sent.length, 0, 'a path typed by a reader does not leave the workspace');
  assert.ok(cardText(card).includes('只能发送当前工作目录里的文件'));
});

await test('goal changes and /pin sync key conclusions to the group top notice and description', async () => {
  const { registry, state, groups, fakeFeishu } = await createRegistry();
  const created = await groups.provision({ sessionId: 'session-a', title: '架构评审', inviterId: 'ou_alice' });
  const groupChatId = created.chatId;
  await state.bind(groupChatId, 'session-a', { workspaceId: 'ws-1' });

  // 1. Automatic goal/change syncs to the Feishu group description
  const goalSynced = await groups.syncGoalNotice(
    { id: 'session-a' },
    {
      goal: { objective: '完成飞书插件零报错与置顶同步', phase: 'active', maxGoalRounds: 5 },
      roundsStarted: 2,
    },
  );
  assert.equal(goalSynced.synced, true);
  assert.equal(
    fakeFeishu.chats.get(groupChatId).description,
    '🎯 目标（进行中 · 第 2/5 轮）：完成飞书插件零报错与置顶同步',
  );

  // 1b. The Host's terminal phase is `complete`, not `completed` — a finished goal must stop claiming
  // to be running in the group description, because a completed goal produces no further mutations
  // and nothing else would ever correct it.
  const doneSync = await groups.syncGoalNotice(
    { id: 'session-a' },
    {
      goal: { objective: '完成飞书插件零报错与置顶同步', phase: 'complete', maxGoalRounds: 5 },
      roundsStarted: 2,
    },
  );
  assert.equal(doneSync.synced, true, 'a completed goal still rewrites the description');
  assert.equal(
    fakeFeishu.chats.get(groupChatId).description,
    '🎯 目标（已完成 · 第 2/5 轮）：完成飞书插件零报错与置顶同步',
    'phase complete reads 已完成, not 进行中',
  );
  await groups.syncGoalNotice(
    { id: 'session-a' },
    { goal: { objective: '完成飞书插件零报错与置顶同步', phase: 'paused', maxGoalRounds: 5 }, roundsStarted: 0 },
  );
  assert.equal(
    fakeFeishu.chats.get(groupChatId).description,
    '🎯 目标（已暂停）：完成飞书插件零报错与置顶同步',
    'phase paused reads 已暂停, and no round text before the first automatic round',
  );

  // 2. Bare `/pin` picks up the latest reply card, pins it to the tray & top banner, and updates description
  registry.replies.lastCardFor = (ck) =>
    ck === groupChatId ? { messageId: 'om_latest_reply', answer: '最终结论：全量采用双通道增量同步' } : undefined;
  const barePin = await registry.handleText({
    text: '/pin',
    conversationKey: groupChatId,
    message: chat({ chatId: groupChatId, chatType: 'group', senderId: 'ou_alice' }),
  });
  assertCardIsLegal(barePin, '/pin bare');
  assert.ok(fakeFeishu.pins.includes('om_latest_reply'), 'latest reply card was pinned');
  assert.deepEqual(
    fakeFeishu.chats.get(groupChatId).topNotice,
    [{ action_type: '1', message_id: 'om_latest_reply' }],
    'top notice banner points to the latest reply card',
  );
  assert.equal(
    fakeFeishu.chats.get(groupChatId).description,
    '📌 关键结论：最终结论：全量采用双通道增量同步',
  );

  // 3. Quoting a message with `/pin` pins the quoted message
  const quotedPin = await registry.handleText({
    text: '/pin 里程碑已达成',
    conversationKey: groupChatId,
    message: {
      ...chat({ chatId: groupChatId, chatType: 'group', senderId: 'ou_alice' }),
      replyToMessageId: 'om_quoted_milestone',
    },
  });
  assertCardIsLegal(quotedPin, '/pin quoted');
  assert.ok(fakeFeishu.pins.includes('om_quoted_milestone'), 'quoted message was pinned');
  assert.equal(fakeFeishu.chats.get(groupChatId).description, '📌 关键结论：里程碑已达成');
});

await test('Safe HMR pre-flight gate accepts valid code and blocks broken code before reloading', async () => {
  const { ReloadSupervisor, runPreFlightCheck } = await import('../../dist/gateway/supervisor.js');
  const { mkdtempSync, rmSync, utimesSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const candidateDir = mkdtempSync(join(tmpdir(), 'feishu-hmr-candidate-'));
  try {
    const sourceSup = new ReloadSupervisor();
    assert.equal(sourceSup.saveSnapshot(candidateDir), true, 'snapshot copies working tree');

    // Inject a broken syntax / runtime error into a file inside the candidate snapshot
    writeFileSync(join(candidateDir, 'src/ broken-module.js'), 'export const x = (\n', 'utf8');
    const badRes = await runPreFlightCheck(candidateDir);
    assert.equal(badRes.ok, false, 'broken code is rejected by the pre-flight gate');
    assert.match(badRes.stage ?? '', /module-import/, 'identifies the failing module stage');

    // Verify ReloadSupervisor SHA-256 content-hash gate ignores metadata-only touches (e.g. git status / utimes)
    rmSync(join(candidateDir, 'src/ broken-module.js'), { force: true });
    const sup = new ReloadSupervisor({ rootDir: candidateDir, maxIdleWaitMs: 50 });
    sup.fileHashes = sup.collectActualChanges().nextHashes;
    utimesSync(join(candidateDir, 'index.js'), new Date(), new Date());
    assert.equal(
      sup.collectActualChanges().changedFiles.length,
      0,
      'metadata-only touch on index.js does not trigger a false-positive reload',
    );

    // A live turn is not force-released when the idle cap elapses. The wait returns only after
    // the turn is gone, which is what keeps a hot reload from interrupting the reader's card.
    let busyPolls = 0;
    sup.queryWorkerBusy = async () => {
      busyPolls += 1;
      if (busyPolls < 3) {
        return { busy: true, activeTurns: 1, activeCards: 1, reasons: ['cursorTurns:1'] };
      }
      return { busy: false, activeTurns: 0, activeCards: 0, reasons: [] };
    };
    const idle = await sup.waitUntilWorkerIdle();
    assert.equal(idle, true, 'reload proceeds once the live turn has finished');
    assert.ok(busyPolls >= 3, 'the idle cap does not force-release a live turn');

    // Verify GatewayServer.activeWork self-heals stale empty queuedTurns Sets, dead ACP processes, and orphaned cards
    const { GatewayServer } = await import('../../dist/gateway/server.js');
    const srv = new GatewayServer();
    srv.ctx = /** @type {any} */ ({
      engineHub: {
        cursor: {
          activeTurns: new Map([['cursor:dead-session', {}]]),
          queuedTurns: new Map([['cursor:idle-session', new Set()]]),
          turnChains: new Map([['cursor:idle-session', Promise.resolve()]]),
          acp: { isAlive: () => false },
        },
      },
      replies: {
        active: new Map([
          [
            'oc_stale',
            {
              finished: false,
              valveAt: Date.now() - 60_000,
            },
          ],
        ]),
        closing: new Map(),
      },
      hitl: {
        pending: new Map([['expired-tok', { createdAt: Date.now() - 600_000 }]]),
      },
    });
    const work = srv.activeWork();
    assert.equal(work.busy, false, 'self-heals dead ACP activeTurns, empty queuedTurns Set, expired HITL, and stale card');
    assert.equal(srv.ctx.engineHub.cursor.queuedTurns.size, 0, 'pruned empty Set from queuedTurns');
    assert.equal(srv.ctx.engineHub.cursor.activeTurns.size, 0, 'cleared activeTurns for dead ACP process');
  } finally {
    rmSync(candidateDir, { recursive: true, force: true });
  }
});



