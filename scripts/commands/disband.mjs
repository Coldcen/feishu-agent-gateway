/**
 * disband
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "<a test name>"
 *
 * @module scripts/commands/disband
 */

import * as harness from './harness.mjs';

const {
  COMMANDS,
  assert,
  KEY,
  addSessions,
  assertCardIsLegal,
  cardText,
  chat,
  collectValues,
  commandAvailableOn,
  createRegistry,
  findCommand,
  readAction,
  test,
} = harness;

// ── /q: ending a group ─────────────────────────────────────────────────────────────

/** `/q` → 「解散群…」 → the destroy card's confirmation value. */
async function secondStep(registry, ask, chatId) {
  const step = collectValues(ask).map(readAction).find((value) => value.op === 'disband_destroy_ask');
  if (!step) return undefined;
  const card = await registry.handleAction({
    value: step,
    conversationKey: chatId,
    message: { chatId, chatType: 'group', operator: { openId: 'ou_owner' } },
  });
  return collectValues(card).map(readAction).find((value) => value.op === 'disband_ok');
}

await test('q exists only in a session group, and the direct chat is told where it does apply', async () => {
  const { registry } = await createRegistry();
  assert.equal(findCommand('q')?.name, 'q', 'the letter is the command');
  assert.equal(findCommand('disband')?.name, 'q', 'and the word behind it is an alias');
  assert.equal(
    commandAvailableOn(findCommand('q'), { surface: 'p2p' }),
    false,
    'the direct chat is the control plane: it outlives every group, so there is nothing there to end',
  );
  assert.equal(commandAvailableOn(findCommand('q'), { surface: 'group' }), true);

  const card = await registry.handleText({ text: '/q', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/q in the direct chat');
  assert.ok(cardText(card).includes('不可用'), 'a refusal is a card, never silence');
});

await test('q asks first; keeping the group is the default, and destroying it is a second card', async () => {
  const { registry, state, calls } = await createRegistry({
    chats: { oc_group_q: { name: '机器人建的群', members: ['ou_owner'], bots: [] } },
  });
  await state.markGroup('oc_group_q', { boundAt: Date.now(), createdByBot: true });
  await state.bind('oc_group_q', 'session-q', { workspaceId: 'ws-1' });

  const card = await registry.handleText({
    text: '/q',
    conversationKey: 'oc_group_q',
    message: chat({ chatId: 'oc_group_q', chatType: 'group', senderId: 'ou_owner' }),
  });
  assertCardIsLegal(card, '/q');
  const text = cardText(card);
  assert.ok(text.includes('保留本群'), 'the default keeps the group');
  assert.ok(text.includes('归档'), 'and says the session is archived — the recoverable half');
  const ops = collectValues(card).map(readAction).map((value) => value.op);
  assert.ok(ops.includes('disband_keep'), 'archive-and-keep is on the card');
  assert.ok(ops.includes('disband_destroy_ask'), 'a bot-made group may go on to be disbanded');
  assert.ok(!ops.includes('disband_ok'), 'but not from this card: the irreversible act is never one click away');

  const destroy = collectValues(card).map(readAction).find((value) => value.op === 'disband_destroy_ask');
  const second = await registry.handleAction({
    value: destroy,
    conversationKey: 'oc_group_q',
    message: { chatId: 'oc_group_q', chatType: 'group', operator: { openId: 'ou_owner' } },
  });
  assertCardIsLegal(second, '/q destroy step');
  assert.ok(cardText(second).includes('不会保存'), 'the second card says the history is lost');
  assert.deepEqual(calls.archived, [], 'asking archives nothing');
  assert.equal(await state.sessionFor('oc_group_q'), 'session-q', 'and disbands nothing');
});

await test('q in a shared group never offers to disband it, and a forged click is refused', async () => {
  const { registry, state, fakeFeishu, calls } = await createRegistry({
    chats: { oc_shared: { name: '团队群', members: ['ou_owner'], bots: [], ownerId: 'ou_owner' } },
  });
  // An older record: no `createdByBot`, so the origin is read from Feishu (a human owner = shared).
  await state.markGroup('oc_shared', { boundAt: Date.now(), groupName: '团队群' });
  await state.bind('oc_shared', 'session-s', { workspaceId: 'ws-1' });
  const at = { chatId: 'oc_shared', chatType: 'group', operator: { openId: 'ou_owner' } };

  const card = await registry.handleText({
    text: '/q',
    conversationKey: 'oc_shared',
    message: chat({ chatId: 'oc_shared', chatType: 'group', senderId: 'ou_owner' }),
  });
  const ops = collectValues(card).map(readAction).map((value) => value.op);
  assert.ok(!ops.includes('disband_destroy_ask') && !ops.includes('disband_ok'), 'no disband button in a shared group');
  assert.ok(cardText(card).includes('共用群'), 'and the card says why');
  assert.equal(state.groupFor('oc_shared').createdByBot, false, 'the answer is recorded');

  const forged = await registry.handleAction({ value: { action: 'disband', op: 'disband_ok', cid: 'oc_shared' }, conversationKey: 'oc_shared', message: at });
  assert.ok(cardText(forged).includes('共用群不能被机器人解散'), 'a stale or forged click is refused too');
  assert.equal(fakeFeishu.chats.has('oc_shared'), true, 'the group stands');

  const keep = collectValues(card).map(readAction).find((value) => value.op === 'disband_keep');
  const done = await registry.handleAction({ value: keep, conversationKey: 'oc_shared', message: at });
  assertCardIsLegal(done, '/q keep');
  assert.ok(cardText(done).includes('群保留'), 'archive-and-keep reports what it did');
  assert.deepEqual(calls.archived, ['session-s'], 'the session is archived');
  assert.equal(await state.sessionFor('oc_shared'), undefined, 'the binding is released');
  assert.equal(fakeFeishu.chats.has('oc_shared'), true, 'and the group is still there');
  assert.equal(state.groupState('oc_shared', 'group'), 'unbound', 'ready for /bind or /workspace again');
});

await test('confirming q archives the session and destroys the group without sending a P2P receipt', async () => {
  const { registry, state, calls, fakeFeishu, dms } = await createRegistry({
    chats: { oc_group_q2: { name: '用完就散', members: ['ou_owner'], bots: [] } },
  });
  await state.markGroup('oc_group_q2', { boundAt: Date.now(), createdByBot: true, groupName: '用完就散' });
  await state.bind('oc_group_q2', 'session-q2', { workspaceId: 'ws-1' });

  const ask = await registry.handleText({
    text: '/q',
    conversationKey: 'oc_group_q2',
    message: chat({ chatId: 'oc_group_q2', chatType: 'group', senderId: 'ou_owner' }),
  });
  const confirm = await secondStep(registry, ask, 'oc_group_q2');
  assert.ok(confirm, 'the confirmation is on the second card');

  const answer = await registry.handleAction({
    value: confirm,
    conversationKey: 'oc_group_q2',
    message: { chatId: 'oc_group_q2', chatType: 'group', operator: { openId: 'ou_owner' } },
  });

  // **`null`, not a card.** The chat the card lived in has just been destroyed, so an answer rendered
  // into it would either fail at Feishu or resurrect a group that was meant to be gone.
  assert.equal(answer, null);
  assert.deepEqual(calls.archived, ['session-q2'], 'the session was archived');
  assert.equal(await state.isArchived('session-q2'), true, 'and the channel remembers it');
  assert.equal(fakeFeishu.chats.has('oc_group_q2'), false, 'the group is destroyed');
  assert.equal(await state.sessionFor('oc_group_q2'), undefined, 'the binding is released');
  assert.equal(dms.length, 0, 'no P2P receipt is sent when a group is disbanded');
});

await test('after q, the session is still stored but has no Feishu-side entry point', async () => {
  // **The consequence, pinned rather than hoped.** `/q` archives in both sets — the Harness registry
  // and this channel's own — and the channel's own set is what `archivedFilter` hides sessions with.
  // So the direct chat's `/workspace` no longer offers it, and `/unarchive` is a group command with no
  // group left to run in. The session is not *gone* (its log is on disk and the Web UI still lists it),
  // but the receipt has to say that instead of promising a route back into Feishu that does not exist.
  const { registry, state, fakeFeishu } = await createRegistry({
    chats: { oc_group_q5: { name: '散了吧', members: ['ou_owner'], bots: [] } },
  });
  await state.markGroup('oc_group_q5', { boundAt: Date.now(), createdByBot: true, groupName: '散了吧' });
  await state.bind('oc_group_q5', 'session-a', { workspaceId: 'ws-1' });

  const ask = await registry.handleText({
    text: '/q',
    conversationKey: 'oc_group_q5',
    message: chat({ chatId: 'oc_group_q5', chatType: 'group', senderId: 'ou_owner' }),
  });
  const confirm = await secondStep(registry, ask, 'oc_group_q5');
  await registry.handleAction({
    value: confirm,
    conversationKey: 'oc_group_q5',
    message: { chatId: 'oc_group_q5', chatType: 'group', operator: { openId: 'ou_owner' } },
  });

  const direct = await registry.handleText({
    text: '/workspace',
    conversationKey: KEY,
    message: chat(),
  });
  assert.ok(
    !cardText(direct).includes('session-a'),
    'the archived session is filtered out of the direct chat’s list, so the receipt must not send anyone there',
  );
  assert.equal(fakeFeishu.chats.has('oc_group_q5'), false);
  // The file on disk is untouched: archiving is a status, not a deletion, which is the half of the
  // promise that *is* true and is why the receipt names the Web UI.
  assert.equal(await state.isArchived('session-a'), true);
});

await test('a q whose session will not archive destroys nothing, and says so in the chat', async () => {
  const { registry, state, calls, fakeFeishu, dms } = await createRegistry({
    archiveFails: true,
    chats: { oc_group_q3: { name: '正在忙', members: ['ou_owner'], bots: [] } },
  });
  await state.markGroup('oc_group_q3', { boundAt: Date.now(), createdByBot: true, groupName: '正在忙' });
  await state.bind('oc_group_q3', 'session-q3', { workspaceId: 'ws-1' });

  const ask = await registry.handleText({
    text: '/q',
    conversationKey: 'oc_group_q3',
    message: chat({ chatId: 'oc_group_q3', chatType: 'group', senderId: 'ou_owner' }),
  });
  const confirm = await secondStep(registry, ask, 'oc_group_q3');
  const answer = await registry.handleAction({
    value: confirm,
    conversationKey: 'oc_group_q3',
    message: { chatId: 'oc_group_q3', chatType: 'group', operator: { openId: 'ou_owner' } },
  });

  // **This is the one case where answering in the chat is right**, and the reason the archive runs
  // first: the failure is reportable precisely because the group is still standing to report it in.
  assert.ok(answer, 'the failure is answered where the click happened');
  assertCardIsLegal(answer, '/q archive refused');
  assert.ok(cardText(answer).includes('没有解散'));
  assert.ok(cardText(answer).includes('/stop'), 'and it says what to do about it');

  assert.equal(fakeFeishu.chats.has('oc_group_q3'), true, 'the group survives');
  assert.equal(await state.sessionFor('oc_group_q3'), 'session-q3', 'still bound');
  assert.equal(await state.isArchived('session-q3'), false, 'and the session is not left half-retired');
  assert.equal(dms.length, 0, 'no receipt for something that did not happen');
});

await test('a group member cannot disband the group by clicking either', async () => {
  const { registry, state, fakeFeishu } = await createRegistry({
    chats: { oc_group_q4: { name: '别人的群', members: ['ou_owner', 'ou_other'], bots: [] } },
  });
  await state.markGroup('oc_group_q4', { boundAt: Date.now(), groupName: '别人的群' });
  await state.bind('oc_group_q4', 'session-q4', { workspaceId: 'ws-1' });
  // The first speaker owns the conversation's destructive commands.
  await registry.handleText({
    text: '/status',
    conversationKey: 'oc_group_q4',
    message: chat({ chatId: 'oc_group_q4', chatType: 'group', senderId: 'ou_owner' }),
  });

  const card = await registry.handleAction({
    value: { action: 'disband', op: 'disband_ok', cid: 'oc_group_q4' },
    conversationKey: 'oc_group_q4',
    message: { chatId: 'oc_group_q4', chatType: 'group', operator: { openId: 'ou_other' } },
  });
  assert.ok(cardText(card).includes('只有发起对话的人'), 'a non-owner is refused');
  assert.equal(fakeFeishu.chats.has('oc_group_q4'), true, 'and the group is untouched');
  assert.equal(await state.sessionFor('oc_group_q4'), 'session-q4');
});

await test('the goal chip is owner-gated and re-reads instead of answering the card', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind('oc_group_goal', 'session-a', { workspaceId: 'ws-1' });
  await registry.handleText({
    text: '/status',
    conversationKey: 'oc_group_goal',
    message: chat({ chatId: 'oc_group_goal', chatType: 'group', senderId: 'ou_owner' }),
  });

  const refused = await registry.handleAction({
    value: { action: 'goal', op: 'pause', id: 'g1', rev: 4, cid: 'oc_group_goal' },
    conversationKey: 'oc_group_goal',
    message: { chatId: 'oc_group_goal', chatType: 'group', operator: { openId: 'ou_other' } },
  });
  assert.ok(cardText(refused).includes('只有发起对话的人'), 'a non-owner cannot stop the goal');
  assert.equal(calls.goals.length, 0, 'and nothing reached the Host');

  // **`null`, not a card**: the chip lives on the streaming reply card, and answering the click would
  // replace it — destroying the answer the reader is still reading.
  const allowed = await registry.handleAction({
    value: { action: 'goal', op: 'pause', id: 'g1', rev: 4, cid: 'oc_group_goal' },
    conversationKey: 'oc_group_goal',
    message: { chatId: 'oc_group_goal', chatType: 'group', operator: { openId: 'ou_owner' } },
  });
  assert.equal(allowed, null, 'the reply card keeps its own content');
  assert.deepEqual(
    calls.goals.map((entry) => ({ action: entry.action, ref: entry.ref })),
    [{ action: 'pause', ref: { id: 'g1', revision: 4 } }],
    'and the ref the chip carried is what the Host compares and sets on',
  );

  await registry.handleAction({
    value: { action: 'goal', op: 'resume', id: 'g1', rev: 5, cid: 'oc_group_goal' },
    conversationKey: 'oc_group_goal',
    message: { chatId: 'oc_group_goal', chatType: 'group', operator: { openId: 'ou_owner' } },
  });
  assert.equal(calls.goals.at(-1).action, 'resume', 'and resuming goes through as itself');
});


await test('the queue chips are owner-gated, and a click re-reads instead of answering the card', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind('oc_group_q', 'session-a', { workspaceId: 'ws-1' });
  // The first speaker owns the conversation's destructive commands.
  await registry.handleText({
    text: '/status',
    conversationKey: 'oc_group_q',
    message: chat({ chatId: 'oc_group_q', chatType: 'group', senderId: 'ou_owner' }),
  });

  const refused = await registry.handleAction({
    value: { action: 'queue', op: 'steer', id: 'm1', cid: 'oc_group_q' },
    conversationKey: 'oc_group_q',
    message: { chatId: 'oc_group_q', chatType: 'group', operator: { openId: 'ou_other' } },
  });
  assert.ok(cardText(refused).includes('只有发起对话的人'), 'a non-owner is refused');
  assert.equal(calls.queued.length, 0, 'and nothing reached the Host');

  // **`null`, not a card.** These chips live inside the streaming reply card, and answering the click
  // would replace that card — destroying the answer the reader is still reading.
  const allowed = await registry.handleAction({
    value: { action: 'queue', op: 'steer', id: 'm1', cid: 'oc_group_q' },
    conversationKey: 'oc_group_q',
    message: { chatId: 'oc_group_q', chatType: 'group', operator: { openId: 'ou_owner' } },
  });
  assert.equal(allowed, null, 'the reply card keeps its own content');
  assert.deepEqual(calls.queued, [{ sessionId: 'session-a', itemId: 'm1', action: { kind: 'steer' } }]);

  await registry.handleAction({
    value: { action: 'queue', op: 'remove', id: 'm1', cid: 'oc_group_q' },
    conversationKey: 'oc_group_q',
    message: { chatId: 'oc_group_q', chatType: 'group', operator: { openId: 'ou_owner' } },
  });
  assert.equal(calls.queued.at(-1).action.kind, 'remove', 'and taking it back goes through as itself');
});


await test('the archived list survives a reopen, and old state files still load', async () => {
  const { state } = await createRegistry();
  await state.markArchived('session-gone');
  assert.equal(state.isArchived('session-gone'), true);
  // A state file written before archives existed must not fail to load.
  const { normalizeState } = await import('../../dist/shared/store.js');
  const legacy = normalizeState({ version: 1, chats: {}, owners: {} }, () => {});
  assert.deepEqual(legacy.archived, [], 'an absent archive list becomes an empty one');
  assert.equal('modes' in legacy, false, 'and the conversation-scope table is gone with that feature');
  // **An older file that already had the group table keeps it.** Upgrading used to replace `groups` with
  // `{}` — right for a file written before the table existed, data loss for one that had it: every
  // managed group became unmanaged, so a rename in Feishu was skipped and no archive marker was written.
  const upgraded = normalizeState(
    {
      version: 1,
      chats: { oc_a: { sessionId: 'session-1' } },
      owners: {},
      groups: {
        oc_a: {
          boundAt: 1,
          groupName: '旧群名',
          syncedTitle: '应忽略的旧标题',
          archiveName: '应忽略的旧归档名',
          renameBlocked: true,
        },
      },
    },
    () => {},
  );
  assert.equal(upgraded.groups.oc_a?.groupName, '旧群名', 'the group table survives the upgrade');
  assert.equal(upgraded.groups.oc_a?.syncedTitle, undefined, 'legacy title-sync state is ignored');
  assert.equal(upgraded.groups.oc_a?.archiveName, undefined, 'legacy archive-name state is ignored');
  assert.equal(upgraded.groups.oc_a?.renameBlocked, undefined, 'legacy rename permission state is ignored');
});

await test('one chat is one conversation whoever speaks; a group topic is its own', async () => {
  const { router } = await createRegistry();
  assert.equal(router.conversationKey({ chatId: KEY, senderId: 'ou_a' }), KEY, 'the chat id');
  assert.equal(router.conversationKey({ chatId: KEY, senderId: 'ou_b' }), KEY, 'a second speaker shares it');
  assert.equal(router.conversationKey({ chatId: KEY, chatType: 'p2p', threadId: 'th_1' }), KEY, 'a direct chat ignores threads');
  assert.equal(router.conversationKey({ chatId: 'oc_group', chatType: 'group', threadId: 'th_9' }), 'oc_group:t:th_9', 'a group topic is its own');
});

await test('a shipped preset gets its copy from the channel, a declared one keeps its own', async () => {
  // The Host publishes `{id, isDefault}` for a shipped preset — no name, no description — so without
  // this table both lines of the card fell back to the id and `/mode` showed `standard` twice while
  // the Web UI showed 「标准模式」 and what it is for. These strings are the Web UI's own copy.
  const { presetDisplayCopy } = await import('../../dist/channels/feishu/commands/harness.js');
  assert.deepEqual(presetDisplayCopy({ id: 'standard' }), {
    name: '标准模式',
    description: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
  });
  assert.deepEqual(presetDisplayCopy({ id: 'cordis' }), {
    name: '创造模式',
    description: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',
  });
  // A declaration that named itself owns its copy, translatable or not — the Web UI's rule, and the
  // reason the id alone is not enough to recognise a shipped preset.
  assert.deepEqual(presetDisplayCopy({ id: 'review', name: '代码审查' }), {
    name: '代码审查',
    description: undefined,
  });
  assert.equal(presetDisplayCopy({ id: 'standard', name: '我们的标准' }).name, '我们的标准', 'the id does not decide');
  assert.deepEqual(presetDisplayCopy({ id: 'mystery' }), { name: undefined, description: undefined });
});

await test('/mode lists the deployment’s Agent presets and spends the choice on the next session', async () => {
  // A preset is a composition — which tools exist, which prompt sections are injected — and the Host
  // fixes it when the session is created. So the card has to say what the *bound* conversation runs and
  // what the next one will, rather than implying a live switch that the Host would refuse.
  const { registry, state, calls } = await createRegistry();
  calls.presets = ['standard', 'ptc', 'minimal', 'cordis', 'review'];
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const card = await registry.handleText({ text: '/mode', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/mode');
  const text = cardText(card);
  for (const label of ['标准模式', 'PTC 模式', '极简模式', '创造模式']) {
    assert.ok(text.includes(label), `the card lists ${label}`);
  }
  assert.ok(text.includes('处理代码、文件和资料'), 'and says what 标准模式 is for, not just its name');
  assert.ok(text.includes('审查改动'), 'a deployment-declared preset keeps the copy its YAML carries');
  // The roster publishes no copy for a shipped preset, so the two halves of a row used to be the same
  // id. Nothing on the card should print it at all now that the name and the description exist.
  assert.ok(!text.includes('standard'), `no raw shipped id is left on the card: ${text}`);
  assert.ok(text.includes('切换立即生效'), 'a conversation that has not started says the switch is now');

  // DSH's Plan switch is a separate boolean on top of the preset. Reading it as an object made an
  // active plan render as 「开启 Plan 规划模式」 — the card contradicted the session it described.
  registry.router.ctx.engineHub.dsh.getPlanMode = () => true;
  const planning = await registry.handleText({ text: '/mode', conversationKey: KEY, message: chat() });
  assertCardIsLegal(planning, '/mode plan on');
  assert.ok(cardText(planning).includes('● 已开启 Plan 规划模式'), 'an active Plan switch reads as on');
  registry.router.ctx.engineHub.dsh.getPlanMode = () => false;
  const notPlanning = await registry.handleText({ text: '/mode', conversationKey: KEY, message: chat() });
  assert.ok(!cardText(notPlanning).includes('● 已开启'), 'and an inactive one offers to turn it on');

  const options = collectValues(card).map(readAction).filter((value) => value.action === 'preset');
  assert.ok(options.some((value) => value.p === 'ptc'), 'a switch chip per preset');

  // A session that has already run a turn cannot be rebound: the Host refuses, and the card has to say
  // so rather than implying the click changed something.
  calls.startedSessions.add('session-a');
  const after = await registry.handleAction({
    value: { action: 'preset', op: 'select', p: 'ptc', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(after, '/mode select');
  assert.equal(await state.presetFor(KEY), 'ptc', 'remembered per chat');
  assert.deepEqual(
    calls.selectedPresets.at(-1),
    { agentId: 'session-a', presetId: 'ptc' },
    'and the live session was asked',
  );
  assert.ok(
    cardText(after).includes('下一次「新对话」生效'),
    `a lock is reported, not swallowed: ${cardText(after).slice(0, 80)}`,
  );

  // And the next session this chat creates is created *in* that preset.
  await registry.handleText({ text: '/new', conversationKey: KEY, message: chat() });
  assert.equal(calls.created.at(-1)?.agentPreset, 'ptc', 'the new session is created in it');
});

await test('/mode <name> switches directly, and an unknown name is refused', async () => {
  const { registry, state, calls } = await createRegistry();
  calls.presets = ['standard', 'ptc', 'minimal'];
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  await registry.handleText({ text: '/mode 创造', conversationKey: KEY, message: chat() });
  assert.equal(await state.presetFor(KEY), undefined, 'no preset matches 创造 in this deployment');

  // The localized name resolves as well as the id: the roster publishes no copy, so before the
  // dictionary a reader had nothing to type but `minimal`.
  await registry.handleText({ text: '/mode 极简', conversationKey: KEY, message: chat() });
  assert.equal(await state.presetFor(KEY), 'minimal', 'a partial localized name matches one preset');

  const direct = await registry.handleText({ text: '/mode PTC', conversationKey: KEY, message: chat() });
  assert.ok(cardText(direct).includes('PTC 模式'), 'a unique match switches');
  assert.equal(await state.presetFor(KEY), 'ptc');

  const cleared = await registry.handleAction({
    value: { action: 'preset', op: 'select', p: '', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(cleared, '/mode clear');
  assert.equal(await state.presetFor(KEY), undefined, 'clearing returns the chat to the default');
});

await test('a chat with no conversation yet is told what its new one will run', async () => {
  // The subtitle used to read 「当前 未知」 for a chat that had never opened a conversation — a
  // sentence about nothing. The question a reader has there is what the *next* one will be.
  const { presetCard } = await import('../../dist/channels/feishu/cards/picker/index.js');
  const presets = [
    { id: 'standard', name: '标准模式' },
    { id: 'ptc', name: 'PTC 模式' },
  ];
  assert.equal(
    presetCard({ presets, defaultId: 'standard', scope: { conversationKey: KEY } }).config.summary.content,
    '新对话 标准模式',
    'no conversation: the default is what the next one runs',
  );
  assert.equal(
    presetCard({ presets, pending: 'ptc', defaultId: 'standard', scope: { conversationKey: KEY } })
      .config.summary.content,
    '新对话 PTC 模式',
    'and a stored choice outranks it',
  );
  assert.equal(
    presetCard({ presets, active: 'ptc', pending: 'standard', defaultId: 'standard', scope: { conversationKey: KEY } })
      .config.summary.content,
    '当前 PTC 模式 · 下次 标准模式',
    'a bound conversation still answers both questions',
  );
});

await test('/skills lists what the conversation can load, and syncs it to the panel', async () => {
  const { registry, state, calls } = await createRegistry();
  calls.skills = [
    { name: 'code-review', description: '审查改动，优先找缺陷' },
    { name: 'model', description: '与渠道指令同名，应被跳过' },
  ];
  let synced;
  registry.syncPanel = async (input) => {
    synced = input;
    return { synced: 1 };
  };
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const card = await registry.handleText({ text: '/skills', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/skills');
  const text = cardText(card);
  assert.ok(text.includes('code-review'), 'the skill is listed');
  assert.ok(text.includes('审查改动'), 'with its description');

  const after = await registry.handleAction({
    value: { action: 'skill', op: 'sync', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(after, '/skills sync');
  assert.equal(synced?.sessionId, 'session-a', 'the sync speaks for this conversation');
  assert.ok(cardText(after).includes('已同步 1 个技能'), 'and the card reports it');
});

await test('a skill may not shadow a channel command *or an alias* in the / panel', async () => {
  // The guard knew the canonical names only, and every alias is a name the panel resolves: a skill
  // called `reset` was published under its own description and, when picked, sent `/reset` — which is
  // `/new`, so the conversation was archived and the skill never ran.
  const { skillPanelSpecs } = await import('../../dist/channels/feishu/commands/parser.js');
  const specs = skillPanelSpecs([
    { name: 'model', description: '影子' },
    { name: 'status' },
    { name: 'reset', description: '影子' },
    { name: 'ws', description: '影子' },
    { name: 'code-review', description: '审查' },
    { name: 'Bad Name' },
    { name: 'ok_1' },
  ]);
  assert.deepEqual(specs.map((spec) => spec.command), ['code-review', 'ok_1']);
  assert.ok(specs.every((spec) => spec.iconKey === 'skill_outlined'));
});

await test('a command that opts out of the panel frees its slot for a skill', async () => {
  // The platform caps an app at 90 commands, and the built-ins are counted into the budget before any
  // skill. Counting `COMMANDS.length` made a command that is deliberately *not* published hold a slot:
  // the panel would have published 89 entries and dropped one skill that fits.
  const { skillPanelSpecs, slashPanelSpecs } = await import('../../dist/channels/feishu/commands/parser.js');
  const commands = [
    { name: 'alpha', description: '第一个' },
    { name: 'beta', description: '不发布到面板', panel: false },
  ];
  const skills = Array.from({ length: 89 }, (_, index) => ({ name: `skill-${index}`, description: '技能' }));
  assert.deepEqual(
    slashPanelSpecs(commands).map((spec) => spec.command),
    ['alpha'],
    'the opted-out command is not a panel row',
  );
  const specs = skillPanelSpecs(skills, { commands });
  assert.equal(specs.length, 89, 'so the ceiling has 89 slots for skills, not 88');
  assert.ok(!specs.some((spec) => spec.command === 'beta'), 'and the skill that shadows nothing is kept');
});

await test('the drawer and the workspace picker are trimmed to fit, and say what they dropped', async () => {
  // Feishu refuses a card past its ceiling outright. Sessions page inside the open workspace, so a
  // long list is a pager rather than a card that never renders.
  const { registry, state, sessions } = await createRegistry();
  const { cardByteLength, MODEL_CARD_SAFE_BYTES } = await import('../../dist/channels/feishu/cards/picker/index.js');
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  addSessions(sessions, 25, '/work/dsh-plugin-feishu');
  const card = await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/resume');
  assert.ok(cardByteLength(card) <= MODEL_CARD_SAFE_BYTES, `the drawer fits: ${cardByteLength(card)} bytes`);
  assert.ok(cardText(card).includes('上一页') || cardText(card).includes('下一页'), 'and it pages instead of trimming silently');

  const workspaces = await registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  assertCardIsLegal(workspaces, '/workspace');
  assert.ok(cardByteLength(workspaces) <= MODEL_CARD_SAFE_BYTES, `the picker fits: ${cardByteLength(workspaces)} bytes`);
});

await test('a row button on a later page redraws that page, not the first one', async () => {
  const { registry, state, sessions } = await createRegistry();
  await state.bind(KEY, 'session-x0', { workspaceId: 'ws-1' });
  addSessions(sessions, 20, '/work/dsh-plugin-feishu');
  const first = await registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  const next = collectValues(first).map(readAction).find((value) => value.op === 'open' && value.wid === 'ws-1' && value.so > 0);
  assert.ok(next, 'the open workspace offers 下一页');
  const second = await registry.handleAction({ value: next, conversationKey: KEY, message: chat() });
  const archive = collectValues(second).map(readAction).find((value) => value.op === 'archive');
  assert.equal(archive.so, next.so, 'the row button carries the page it sits on');
  const after = await registry.handleAction({ value: archive, conversationKey: KEY, message: chat() });
  assertCardIsLegal(after, 'archive on a later page');
  assert.ok(cardText(after).includes(`${next.so + 1}–`), `still on that page: ${cardText(after).slice(0, 200)}`);
});

await test('archiving a session twice answers instead of re-archiving it', async () => {
  // One session can be bound to several conversations, so a drawer left open in a second chat still
  // offers 归档 for a session the first chat already retired — and the second click re-archived it.
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() });
  await registry.handleAction({
    value: { action: 'session', op: 'archive', sid: 'session-b', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  const first = calls.archived.length;
  const again = await registry.handleAction({
    value: { action: 'session', op: 'archive', sid: 'session-b', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(calls.archived.length, first, 'the Host is not asked to archive it twice');
  assert.ok(cardText(again).includes('已经归档'), 'and the click is answered with a reason');
});

await test('/skills with trailing text is a question about it, not the card', async () => {
  // Every other zero-argument command falls through so the model can answer; `/skills` alone swallowed
  // the text and rendered its card, which is how one input got two different answers.
  const { registry } = await createRegistry();
  const card = await registry.handleText({
    text: '/skills 这个怎么同步',
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(card, null, 'nothing claims it, so it reaches the model');
});

await test('/env (and the old /doctor) reports each component separately, and prints no secret', async () => {
  const { registry } = await createRegistry();
  registry.doctor = async () => ({
    rows: [
      { label: '凭证', status: 'ok', detail: '已配置 · feishu' },
      { label: '/ 面板', status: 'bad', detail: '缺少 application:app_slash_command:read/write 权限' },
    ],
    summary: '1 项异常',
  });
  // The registry is constructed without a doctor in the test harness, so it is set here.
  const card = await registry.handleText({ text: '/doctor', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/doctor');
  const text = cardText(card);
  assert.ok(text.includes('环境与自检'), '/doctor now opens the merged card');
  assert.ok(text.includes('凭证'), 'the working component is listed');
  assert.ok(text.includes('/ 面板'), 'and the broken one');
  assert.ok(text.includes('app_slash_command'), 'with the API\'s own reason');
  assert.ok(text.includes('1 项异常'), 'and a summary');
  assert.ok(!text.includes('secret'), 'no secret');
});

await test('a health check that itself fails still answers', async () => {
  const { registry } = await createRegistry();
  registry.doctor = async () => {
    throw new Error('token endpoint unreachable');
  };
  const card = await registry.handleText({ text: '/env', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/env');
  assert.ok(cardText(card).includes('unreachable'), 'the failure is reported rather than thrown');
  assert.ok(cardText(card).includes('本机环境'), 'and the rest of the card still renders');
});

await test('stop always answers with a card, pauses active DSH goal, and drains pending queue', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/stop', conversationKey: KEY, message: chat() });
  // A null return would mean "not a command" to the inbound router, which would then send the
  // literal text "/stop" to the model as a user message.
  assert.ok(card, 'a card is returned even on success');
  assert.ok(cardText(card).includes('已请求停止'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.goals.length, 1, '/stop automatically pauses the active goal on the session');
  assert.deepEqual(
    { action: calls.goals[0].action, ref: calls.goals[0].ref },
    { action: 'pause', ref: { id: 'g1', revision: 4 } },
    'goal pause carries exact current id & revision',
  );
  assert.ok(
    calls.queued.some((q) => q.sessionId === 'session-a' && q.itemId === 'm1' && q.action?.kind === 'remove'),
    '/stop also drains pending next-turn inbox items on the Host',
  );
});

await test('stop explains itself when there is nothing to cancel', async () => {
  const { registry } = await createRegistry();
  const card = await registry.handleText({ text: '/stop', conversationKey: KEY, message: chat() });
  assert.ok(cardText(card).includes('没有正在运行的任务'));
});

await test('the card stop button cancels without touching the reply card', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleAction({
    value: { action: 'stop', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assert.equal(card, null, 'the streaming card closes itself; it must not be replaced');
});

await test('/stop is typeable but not a row in the / panel', async () => {
  // While a streaming card is up, its own 「停止」 button is the control, so a panel row for `/stop`
  // duplicated something the reader was already looking at. It is **not** deleted: with 「流式回复卡片」
  // switched off, or when the card's two API round trips fail, the chat holds no card at all and typing
  // `/stop` is the only way to end a running turn — and an unknown `/name` falls through to the model,
  // so removing the command would feed the literal text "/stop" to the very turn being stopped.
  const { COMMANDS, findCommand, helpRows, slashPanelSpecs } = await import('../../dist/channels/feishu/commands/parser.js');
  assert.ok(!slashPanelSpecs().some((spec) => spec.command === 'stop'), 'not published to the panel');
  assert.ok(COMMANDS.some((command) => command.name === 'stop'), 'still in the command table');
  assert.equal(findCommand('stop')?.name, 'stop', 'so typing it still resolves');
  assert.ok(
    helpRows({ surface: 'p2p' }).some((row) => row.name === 'stop'),
    'and /help still documents it, because the button is not always there',
  );
});

await test('compact reports what it folded', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/compact', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/compact');
  // The seam is handed the live Agent: passing anything else makes `runMaintenance` unreachable and
  // the command fails on every use.
  assert.equal(typeof calls.compactions[0]?.agent?.runMaintenance, 'function', 'the agent, not an envelope');
  assert.ok(cardText(card).includes('已折叠 3 条历史'), `the folded count: ${cardText(card).slice(0, 80)}`);
  assert.ok(cardText(card).includes('4K tokens'), 'and what it was worth');
});
