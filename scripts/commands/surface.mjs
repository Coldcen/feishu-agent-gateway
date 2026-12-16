/**
 * surface
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "<a test name>"
 *
 * @module scripts/commands/surface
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
  findCommand,
  readAction,
  test,
} = harness;

// ── the command surface, and the switch that decides whether it is filtered ──────────

const GROUP = { chatId: 'oc_surface_group', chatType: 'group', senderId: 'ou_owner' };

await test('with the switch on, the control-plane commands refuse in a group with a reason', async () => {
  const { registry } = await createRegistry({ config: { mapping: 'group-per-session' } });
  const card = await registry.handleText({ text: '/cd', conversationKey: KEY, message: chat(GROUP) });
  const text = cardText(card);
  assert.ok(text.includes('只在与机器人的私聊里'), '/cd explains where it does apply');
  assert.ok(text.includes('/new'), '/cd points at how a new group is opened');
  assert.ok(!text.includes('工作区控制台'), 'and it did not fall through to its old card');
});

await test('the control plane still works in the direct chat', async () => {
  // The refusal must be about the *surface*, not about the switch: a deployment running session groups
  // still creates its sessions and picks its directories from the direct chat.
  const { registry } = await createRegistry({ config: { mapping: 'group-per-session' } });
  const card = await registry.handleText({ text: '/cd', conversationKey: KEY, message: chat() });
  assert.ok(card, '/cd answers in the direct chat');
  assert.ok(!cardText(card).includes('只在与机器人的私聊里'), 'without the group refusal');
});

await test('/help lists what the surface can actually answer', async () => {
  const filtered = await createRegistry({ config: { mapping: 'group-per-session' } });
  const groupHelp = cardText(
    await filtered.registry.handleText({ text: '/help', conversationKey: KEY, message: chat(GROUP) }),
  );
  assert.ok(!groupHelp.includes('/cd'), 'a control-plane command is not advertised here');
  assert.ok(groupHelp.includes('/workspace'), 'a group can list its siblings');
  assert.ok(!groupHelp.includes('/resume'), 'the old name is an alias, not a row');
  assert.ok(groupHelp.includes('/menu'), 'while the session commands are');
  assert.ok(groupHelp.includes('/model'));

  const directHelp = cardText(
    await filtered.registry.handleText({ text: '/help', conversationKey: KEY, message: chat() }),
  );
  assert.ok(directHelp.includes('/cd'), 'and the control plane still advertises them');
});

await test('a caller that passes only isGroup gets the group reading of the surface', async () => {
  const { helpRows } = await import('../../dist/channels/feishu/commands/parser.js');
  const rows = helpRows({ isGroup: true });
  assert.ok(!rows.some((row) => row.name === 'cd'), 'switching the directory is not a group act');
  assert.ok(rows.some((row) => row.name === 'q'), 'while group-only commands are');
  assert.ok(
    rows.every((row) => row.adminOnly === Boolean(findCommand(row.name).destructive)),
    'and the admin note follows the command, not the caller',
  );

  const direct = helpRows({ isGroup: false });
  assert.ok(direct.some((row) => row.name === 'cd'), 'the direct chat keeps the control plane');
  assert.ok(!direct.some((row) => row.name === 'q'), 'and is not offered a group-only act');
});

// ── the administration list, and the group-side surface ─────────────────────────────

await test('in a session group /resume switches the group, and the jump list is one button away', async () => {
  const { registry, state } = await createRegistry({ config: { mapping: 'group-per-session' } });
  await state.bind('oc_group_a', 'session-a', { title: 'A' });
  await state.markGroup('oc_group_a', { boundAt: Date.now(), groupName: '会话 A', workspaceId: 'ws-1' });
  await state.bind('oc_group_b', 'session-b', { title: 'B' });
  await state.markGroup('oc_group_b', { boundAt: Date.now(), groupName: '会话 B' });

  const card = await registry.handleText({
    text: '/resume',
    conversationKey: 'oc_group_a',
    message: chat({ chatId: 'oc_group_a', chatType: 'group', senderId: 'ou_admin' }),
  });
  assertCardIsLegal(card, '/resume in a group');
  const text = cardText(card);
  assert.ok(text.includes('当前会话保留'), 'it is the switch flow, and says the current session is kept');
  assert.ok(text.includes('● 当前'), 'with the group’s own workspace marked');
  const jump = collectValues(card).map(readAction).find((value) => value.jump === '1');
  assert.ok(jump, 'the sibling jump list is still reachable');
  const list = await registry.handleAction({
    value: jump,
    conversationKey: 'oc_group_a',
    message: { chatId: 'oc_group_a', chatType: 'group', operator: { openId: 'ou_admin' } },
  });
  assert.ok(JSON.stringify(list).includes('oc_group_b'), 'and it names the sibling group it opens');
  // Opening the card changes nothing.
  assert.equal(state.sessionFor('oc_group_a'), 'session-a');
  assert.equal(state.sessionFor('oc_group_b'), 'session-b');
});

await test('in a session group /mode is a read-only explanation', async () => {
  const { registry, state } = await createRegistry({ config: { mapping: 'group-per-session' } });
  await state.bind('oc_group_a', 'session-a', { title: 'A' });
  await state.markGroup('oc_group_a', { boundAt: Date.now(), groupName: '会话 A' });
  const card = await registry.handleText({
    text: '/mode',
    conversationKey: 'oc_group_a',
    message: chat({ chatId: 'oc_group_a', chatType: 'group', senderId: 'ou_admin' }),
  });
  assertCardIsLegal(card, '/mode in a group');
  const text = cardText(card);
  assert.ok(text.includes('只读'), 'the card says the mode cannot change here');
  assert.equal(collectValues(card).length, 0, 'and offers no switch chips at all');
});

await test('an administrator passes the owner gate on a session group', async () => {
  // The legacy rule is "whoever spoke first owns the group", which in a session group would refuse the
  // very people the deployment named. The administration list wins.
  const { registry, state } = await createRegistry({
    config: { mapping: 'group-per-session', defaultMembers: ['ou_admin'] },
  });
  await state.bind('oc_group_a', 'session-a', { title: 'A' });
  await state.markGroup('oc_group_a', { boundAt: Date.now(), groupName: '会话 A' });
  await state.setOwner('oc_group_a', 'ou_first_speaker');

  const card = await registry.handleText({
    text: '/compact',
    conversationKey: 'oc_group_a',
    message: chat({ chatId: 'oc_group_a', chatType: 'group', senderId: 'ou_admin' }),
  });
  assert.ok(!cardText(card).includes('无法执行'), 'the administrator is not refused');
});

await test('unarchive action clears both archive sets and takes the marker off the group', async () => {
  // Both sets, because both exist: this channel retires a session with `/new`, the Harness registry is
  // where the Web UI's archive button writes, and a group marked 「已归档」 can come from either.
  const { registry, state } = await createRegistry({ config: { mapping: 'group-per-session' } });
  await state.bind('oc_group_a', 'session-a', { title: 'A' });
  await state.markGroup('oc_group_a', {
    boundAt: Date.now(),
    groupName: 'A',
    archivedAt: Date.now(),
  });
  await state.markArchived('session-a');
  assert.equal(state.groupState('oc_group_a', 'group'), 'archived', 'it starts archived');

  const card = await registry.handleAction({
    value: { action: 'unarchive', op: 'restore', cid: 'oc_group_a' },
    conversationKey: 'oc_group_a',
    message: { chatId: 'oc_group_a', chatType: 'group', operator: { openId: 'ou_admin' } },
  });
  assertCardIsLegal(card, 'unarchive action');
  assert.equal(state.isArchived('session-a'), false, 'this channel no longer retires it');
  assert.equal(state.groupState('oc_group_a', 'group'), 'bound', 'and the group reads as live again');
  assert.equal(state.groupFor('oc_group_a').archivedAt, undefined, 'the marker is gone');
  assert.ok(cardText(card).includes('已恢复'), 'and the reader is told');
});
