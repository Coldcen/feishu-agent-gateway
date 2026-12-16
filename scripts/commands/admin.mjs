/**
 * admin
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "temporary administrator"
 *
 * What this domain is really guarding is the **scope boundary**: a grant made inside one group drives
 * that group and nothing else, a grant never rewrites the installation-wide list, and the two lists
 * are told apart when someone is removed. Each of those failures is a permission bug, not a copy bug.
 *
 * @module scripts/commands/admin
 */

import * as harness from './harness.mjs';

const { assert, KEY, assertCardIsLegal, cardText, chat, createRegistry, test } = harness;

const GROUP = 'oc_admin_group';
const OTHER = 'oc_admin_other';
const ADMIN = 'ou_admin';
const NEWCOMER = 'ou_newcomer';

/** A message in the group, with the mentions that `/admin -add` resolves against. */
const groupMessage = ({ senderId = ADMIN, text, openId = NEWCOMER, name = '新同事', mentions } = {}) =>
  chat({
    chatId: GROUP,
    chatType: 'group',
    senderId,
    content: text,
    mentions: mentions ?? (openId ? [{ openId, name }] : []),
  });

/** A registry over a managed group with one system administrator. */
async function managedGroup(options = {}) {
  const created = await createRegistry({
    config: { mapping: 'group-per-session', defaultMembers: [ADMIN], ...(options.config ?? {}) },
  });
  await created.state.bind(GROUP, 'session-admin', { title: '管理员测试' });
  await created.state.markGroup(GROUP, { boundAt: Date.now(), groupName: '管理员测试' });
  return created;
}

const say = (registry, text, message) => registry.handleText({ text, conversationKey: GROUP, message });

// ── the grant, and where it lands ────────────────────────────────────────────────────

await test('/admin -add grants a temporary administrator to the group it was typed in', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, `/admin -add @新同事`, groupMessage());
  assertCardIsLegal(card, '/admin -add');
  const text = cardText(card);
  assert.ok(text.includes('临时管理员'), 'the card names what was granted');
  assert.ok(text.includes(NEWCOMER), 'and who');
  assert.deepEqual(state.tempAdmins(GROUP), [NEWCOMER], 'the grant is stored against this chat');
  assert.deepEqual(state.tempAdmins(OTHER), [], 'and against no other chat');
  // **The installation-wide list is untouched.** This is the whole split: the WebUI owns the global
  // list, and a command run inside one group must not promote anyone into every other group.
  assert.equal(state.admins(), undefined, 'the global override was not written');
});

await test('/admin -add grants multiple mentioned users permission only in this group', async () => {
  const { registry, state } = await managedGroup();
  const mentions = [{ openId: NEWCOMER, name: '新同事' }, { openId: 'ou_second', name: '另一位同事' }];
  const card = await say(registry, '/admin -add @新同事 @另一位同事', groupMessage({ mentions }));
  assertCardIsLegal(card, '/admin -add with multiple mentions');
  assert.deepEqual(state.tempAdmins(GROUP), [NEWCOMER, 'ou_second']);
  assert.deepEqual(state.tempAdmins(OTHER), []);
  assert.equal(state.admins(), undefined);
  for (const { openId, name } of mentions) {
    assert.ok(cardText(card).includes(openId) && cardText(card).includes(name), 'each grant is reported');
    assert.equal(registry.members.isAdmin(openId, GROUP), true);
    assert.equal(registry.members.isAdmin(openId, OTHER), false);
  }
});

await test('/admin -add accepts multiple open ids and mixed mentions with common separators', async () => {
  for (const text of [
    '/admin -add ou_first ou_second',
    '/admin -add ou_first,ou_second',
    '/admin -add ou_first，ou_second',
    '/admin -add ou_first\nou_second',
    '/admin -add @第一位、ou_second',
    '/admin -add @第一位@第二位',
  ]) {
    const { registry, state } = await managedGroup();
    const card = await say(registry, text, groupMessage({ mentions: [
      { openId: 'ou_first', name: '第一位' }, { openId: 'ou_second', name: '第二位' },
    ] }));
    assertCardIsLegal(card, text);
    assert.deepEqual(state.tempAdmins(GROUP), ['ou_first', 'ou_second'], text);
  }
});

await test('/admin -add preserves spaces and punctuation in mentioned names when adding multiple users', async () => {
  const { registry, state } = await managedGroup();
  const mentions = [
    { openId: 'ou_first', name: 'Alice Smith' },
    { openId: 'ou_second', name: 'Bob, Jr.' },
    { openId: 'ou_third', name: 'Alice' },
  ];
  const card = await say(registry, '/admin -add @Alice Smith @Bob, Jr. @Alice', groupMessage({ mentions }));
  assertCardIsLegal(card, '/admin -add with full display names');
  assert.deepEqual(state.tempAdmins(GROUP), ['ou_first', 'ou_second', 'ou_third']);
  assert.ok(cardText(card).includes('Alice Smith'));
  assert.ok(cardText(card).includes('Bob, Jr.'));
});

await test('/admin -add deduplicates multiple targets and reports existing administrators', async () => {
  const { registry, state } = await managedGroup();
  await state.addTempAdmin(GROUP, 'ou_existing');
  const mentions = [
    { openId: NEWCOMER, name: '新同事' },
    { openId: 'ou_existing', name: '已有管理员' },
    { openId: ADMIN, name: '系统管理员' },
  ];
  const card = await say(
    registry, `/admin -add @新同事 ${NEWCOMER} @新同事 @已有管理员 @系统管理员`, groupMessage({ mentions }),
  );
  assertCardIsLegal(card, '/admin -add with repeated and existing targets');
  assert.deepEqual(state.tempAdmins(GROUP), ['ou_existing', NEWCOMER]);
  assert.equal(state.admins(), undefined);
  const text = cardText(card);
  assert.ok(text.includes('已在名单里') && text.includes('ou_existing'));
  assert.ok(text.includes('无需添加') && text.includes(ADMIN));
  assert.equal(text.split(NEWCOMER).length - 1, 1, 'a repeated person is reported once');
});

await test('/admin -add reports unresolved batch targets without guessing from the only mention', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, '/admin -add @不存在的人 @新同事', groupMessage());
  assertCardIsLegal(card, '/admin -add with an unresolved target');
  assert.deepEqual(state.tempAdmins(GROUP), [NEWCOMER]);
  const text = cardText(card);
  assert.ok(text.includes('部分添加完成'));
  assert.ok(text.includes('不存在的人') && text.includes('没认出'));
  assert.ok(text.includes(NEWCOMER));
});

await test('/admin -add refuses ambiguous display names in a batch', async () => {
  const { registry, state } = await managedGroup();
  const mentions = [
    { openId: 'ou_first', name: '同名同事' }, { openId: 'ou_second', name: '同名同事' },
  ];
  const card = await say(registry, '/admin -add @同名同事 ou_third', groupMessage({ mentions }));
  assertCardIsLegal(card, '/admin -add with an ambiguous display name');
  assert.deepEqual(state.tempAdmins(GROUP), ['ou_third'], 'neither same-name person is guessed');
  assert.ok(cardText(card).includes('同名') && cardText(card).includes('open_id'));
});

await test('/admin -add reports every failure when no batch target can be added', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, '/admin -add @未知甲 @未知乙', groupMessage({ mentions: [] }));
  assertCardIsLegal(card, '/admin -add with no resolvable targets');
  assert.deepEqual(state.tempAdmins(GROUP), []);
  const text = cardText(card);
  assert.ok(text.includes('未能添加') && text.includes('未知甲') && text.includes('未知乙'));
});

await test('/admin -add does not grant any batch target when the sender lacks permission', async () => {
  const { registry, state } = await managedGroup({ config: { ownerOnlyCommands: false } });
  const card = await say(registry, '/admin -add ou_first ou_second', groupMessage({ senderId: 'ou_stranger' }));
  assertCardIsLegal(card, '/admin -add batch by an ordinary member');
  assert.ok(cardText(card).includes('没有权限'));
  assert.deepEqual(state.tempAdmins(GROUP), []);
});

await test('/admin -add reports partial success when a batch reaches the temporary administrator limit', async () => {
  const { registry, state } = await managedGroup();
  for (let i = 0; i < 31; i += 1) await state.addTempAdmin(GROUP, `ou_existing_${i}`);
  const card = await say(registry, '/admin -add ou_first ou_second', groupMessage({ mentions: [] }));
  assertCardIsLegal(card, '/admin -add at the roster limit');
  assert.equal(state.tempAdmins(GROUP).length, 32);
  assert.ok(state.tempAdmins(GROUP).includes('ou_first'));
  assert.ok(!state.tempAdmins(GROUP).includes('ou_second'));
  const text = cardText(card);
  assert.ok(text.includes('部分添加完成') && text.includes('名单已满'));
  assert.ok(text.includes('ou_first') && text.includes('ou_second'));
});

await test('the promoted person can then drive the group they were promoted in', async () => {
  const { registry, state } = await managedGroup();
  await say(registry, `/admin -add @新同事`, groupMessage());
  // Re-pin the owner to the system administrator: `handleText` records every sender as the owner
  // before it runs, so without this the check would be testing "whoever typed last owns the chat"
  // rather than the grant.
  await state.setOwner(GROUP, ADMIN);
  const promoted = await say(registry, '/compact', groupMessage({ senderId: NEWCOMER, openId: null }));
  assertCardIsLegal(promoted, '/compact by the temporary administrator');
  assert.ok(!cardText(promoted).includes('无法执行'), 'the owner gate recognises the per-group grant');
  assert.deepEqual(state.tempAdmins(GROUP), [NEWCOMER]);
});

await test('a grant in another group does not follow the person out of it', async () => {
  const { registry, state } = await managedGroup();
  await state.addTempAdmin(OTHER, NEWCOMER);
  // The same person, the same deployment, a different chat: the grant belongs to the chat.
  assert.equal(registry.members.isAdmin(NEWCOMER, OTHER), true, 'they are an administrator over there');
  assert.equal(registry.members.isAdmin(NEWCOMER, GROUP), false, 'and not over here');
  await state.setOwner(GROUP, ADMIN);
  const card = await say(registry, '/compact', groupMessage({ senderId: NEWCOMER, openId: null }));
  assertCardIsLegal(card, '/compact without a grant here');
  assert.ok(cardText(card).includes('无法执行'), 'so this group still refuses them');
});

await test('a member who is not an administrator cannot promote anyone', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(
    registry,
    '/admin -add @新同事',
    groupMessage({ senderId: 'ou_stranger', openId: NEWCOMER, name: '新同事' }),
  );
  assertCardIsLegal(card, '/admin -add by a stranger');
  assert.ok(cardText(card).includes('没有权限'), 'the refusal is explicit');
  // **The handler's own check, not the owner gate's.** Whoever types first becomes the chat's owner,
  // so a stranger can pass the owner gate; the permission decision has to be restated where the write
  // happens or it would depend on who happened to speak first.
  assert.deepEqual(state.tempAdmins(GROUP), [], 'and nothing was written');
});

await test('a temporary administrator can vouch for someone else, and so can a system one', async () => {
  const { registry, state } = await managedGroup();
  await state.addTempAdmin(GROUP, 'ou_temp');
  const card = await say(
    registry,
    '/admin -add @新同事',
    groupMessage({ senderId: 'ou_temp', openId: NEWCOMER, name: '新同事' }),
  );
  assertCardIsLegal(card, '/admin -add by a temporary administrator');
  // Not `!includes('没有权限')`: the success card itself ends with "其他群没有权限", so that substring
  // proves nothing here. The card's own verb and the stored roster are the real assertions.
  assert.ok(cardText(card).includes('已加为本群临时管理员'), 'the grant cascades, as designed');
  assert.deepEqual(state.tempAdmins(GROUP).sort(), [NEWCOMER, 'ou_temp'].sort(), 'both are on the roster');
});

await test('adding a system administrator as a temporary one says it is unnecessary', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, `/admin -add @${ADMIN}`, groupMessage({ openId: ADMIN, name: '系统管理员' }));
  assertCardIsLegal(card, '/admin -add for a system administrator');
  assert.ok(cardText(card).includes('无需添加'), 'and never makes the roster lie about the source');
  assert.deepEqual(state.tempAdmins(GROUP), [], 'nothing was written');
});

await test('adding twice is idempotent rather than duplicated', async () => {
  const { registry, state } = await managedGroup();
  await say(registry, `/admin -add @新同事`, groupMessage());
  const again = await say(registry, `/admin -add @新同事`, groupMessage({ text: '/admin -add @新同事' }));
  assert.ok(cardText(again).includes('已在名单里'), 'the second add is a no-op');
  assert.deepEqual(state.tempAdmins(GROUP), [NEWCOMER], 'the list did not grow');
});

// ── revocation, and the half that cannot be revoked from a chat ─────────────────────

await test('/admin -remove revokes only the temporary grant', async () => {
  const { registry, state } = await managedGroup();
  await say(registry, `/admin -add @新同事`, groupMessage());
  const card = await say(registry, `/admin -remove @新同事`, groupMessage());
  assertCardIsLegal(card, '/admin -remove');
  assert.ok(cardText(card).includes('已撤销'), 'the card reports the revocation');
  assert.deepEqual(state.tempAdmins(GROUP), [], 'the roster is empty again');
  const after = await say(registry, '/compact', groupMessage({ senderId: NEWCOMER, openId: null }));
  assert.ok(cardText(after).includes('无法执行'), 'and they are refused again');
});

await test('a system administrator cannot be revoked from a chat', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, `/admin -remove @${ADMIN}`, groupMessage({ openId: ADMIN, name: '系统管理员' }));
  assertCardIsLegal(card, '/admin -remove against a system administrator');
  assert.ok(cardText(card).includes('不能撤销系统管理员'), 'the refusal says which half it belongs to');
  assert.equal(cardText(card).includes('WebUI'), true, 'and where it can be changed');
  assert.equal(state.admins(), undefined, 'the global list was not touched');
  assert.deepEqual(state.tempAdmins(GROUP), [], 'nor was a per-chat row invented');
});

await test('removing someone who is not on the roster is a no-op that says so', async () => {
  const { registry } = await managedGroup();
  const card = await say(registry, `/admin -remove @新同事`, groupMessage());
  assertCardIsLegal(card, '/admin -remove for a non-administrator');
  assert.ok(cardText(card).includes('不在名单里'), 'the reader is told nothing changed');
});

// ── the roster view, the surfaces, and the panel ────────────────────────────────────

await test('/admin and /admin -list list both sources, each named for where it came from', async () => {
  const { registry } = await managedGroup();
  await say(registry, `/admin -add @新同事`, groupMessage());
  for (const cmd of ['/admin', '/admin -list']) {
    const card = await say(registry, cmd, groupMessage());
    assertCardIsLegal(card, cmd);
    const text = cardText(card);
    assert.ok(text.includes('系统管理员'), 'the global half is labelled');
    assert.ok(text.includes(ADMIN), 'with its id');
    assert.ok(text.includes('本群临时管理员'), 'and the per-chat half is labelled too');
    assert.ok(text.includes(NEWCOMER), 'with the grant');
  }
});

await test('the administration command refuses in a direct chat, and says why', async () => {
  const { registry } = await createRegistry({ config: { defaultMembers: [ADMIN] } });
  const card = await registry.handleText({
    text: `/admin -add @${NEWCOMER}`,
    conversationKey: KEY,
    message: chat({ senderId: ADMIN, mentions: [{ openId: NEWCOMER, name: '新同事' }] }),
  });
  assertCardIsLegal(card, '/admin -add in a direct chat');
  const text = cardText(card);
  assert.ok(text.includes('只在会话群里有效'), 'the surface is the reason');
  assert.ok(text.includes('WebUI'), 'and the global path is pointed at');
});

await test('/admin is the unified command in the table, in /help, and in the panel', async () => {
  const { findCommand, slashPanelSpecs, helpRows, COMMANDS } = await import('../../dist/channels/feishu/commands/parser.js');
  assert.ok(findCommand('admin'), '/admin is a real command');
  assert.equal(findCommand('add-admin'), undefined, '/add-admin is merged into /admin');
  assert.equal(findCommand('remove-admin'), undefined, '/remove-admin is merged into /admin');
  assert.ok(COMMANDS.some((command) => command.name === 'admin'), '/admin is in the table');

  const groupHelp = helpRows({ isGroup: true, surface: 'group' });
  const list = groupHelp.find((row) => row.name === 'admin');
  assert.ok(list, '/help offers /admin in a group');
  assert.equal(list.adminOnly, false, 'read-only by default, while sub-ops check admin themselves');
  assert.ok(findCommand('admin').usage.includes('@更多人'), 'the usage advertises multiple add targets');
  const panel = slashPanelSpecs().map((entry) => entry.command);
  assert.ok(panel.includes('admin'), '/admin is a panel row');
  assert.ok(!panel.includes('add-admin'), '/add-admin is not a separate panel row');
  assert.ok(!panel.includes('remove-admin'), '/remove-admin is not a separate panel row');
});

await test('every slash panel description fits Feishu\'s 100-character limit', async () => {
  // Feishu refuses the whole registration past 100 characters (`description.default_value length must
  // be <= 100`), so an over-long row is a command that silently never appears in the panel. /new did
  // this for days at 107 characters once -qoder was added to it.
  const { slashPanelSpecs } = await import('../../dist/channels/feishu/commands/parser.js');
  for (const spec of slashPanelSpecs()) {
    const length = [...spec.description].length;
    assert.ok(length <= 100, `/${spec.command} description is ${length} characters`);
  }
});

// ── strict permission boundaries: P2P lock, opener lock, temp-admin vs system-owner ──

await test('a temporary administrator cannot disband a group (/q) or plan/create a new session group (/new)', async () => {
  const { registry, state } = await managedGroup();
  await state.setOwner(GROUP, ADMIN);
  await say(registry, '/admin -add @新同事', groupMessage());

  // 1. Disband (/q) is strictly system-owner-only
  const disbandTyped = await say(registry, '/q', groupMessage({ senderId: NEWCOMER, openId: null }));
  assertCardIsLegal(disbandTyped, '/q by temporary admin');
  assert.ok(cardText(disbandTyped).includes('只有系统管理员（Owner）可以解散群聊'), 'temp admin is refused /q');

  const disbandClick = await registry.handleAction({
    value: { action: 'disband', op: 'disband_ok', cid: GROUP },
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: NEWCOMER } },
  });
  assert.ok(cardText(disbandClick).includes('只有系统管理员（Owner）可以解散群聊'), 'temp admin cannot click confirm disband');

  // 2. Planning/creating a new session group (/new <name>) is strictly system-owner-only
  const newGroupTyped = await say(registry, '/new 新规划任务', groupMessage({ senderId: NEWCOMER, openId: null }));
  assertCardIsLegal(newGroupTyped, '/new <name> by temporary admin');
  assert.ok(cardText(newGroupTyped).includes('只有系统管理员（Owner）可以新建规划与创建新会话群'), 'temp admin cannot create new group');

  // 3. Rebinding/unbinding (/bind -r, /bind -u) and global engine default are system-owner-only
  const rebindTyped = await say(registry, '/bind -r', groupMessage({ senderId: NEWCOMER, openId: null }));
  assert.ok(cardText(rebindTyped).includes('只有系统管理员（Owner）可以执行'), 'temp admin cannot rebind group');

  const defaultEngineClick = await registry.handleAction({
    value: { action: 'engine', op: 'default', e: 'cursor', cid: GROUP },
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: NEWCOMER } },
  });
  assert.ok(cardText(defaultEngineClick).includes('仅限系统管理员（Owner）执行'), 'temp admin cannot set global default engine');
});

await test('panel opener lock (uid) prevents other collaborators from hijacking or closing someone else’s panel, while system Owner can override', async () => {
  const { registry, state } = await managedGroup();
  await state.setOwner(GROUP, ADMIN);
  const TEMP_A = 'ou_temp_a';
  const TEMP_B = 'ou_temp_b';
  const MEMBER = 'ou_ordinary_member';
  await state.addTempAdmin(GROUP, TEMP_A);
  await state.addTempAdmin(GROUP, TEMP_B);

  // Temp admin A opens `/menu`
  const menuByA = await say(registry, '/menu', groupMessage({ senderId: TEMP_A, openId: null }));
  assertCardIsLegal(menuByA, '/menu opened by Temp A');
  const actionsA = harness.collectValues(menuByA).map(harness.readAction);
  const closeChip = actionsA.find((a) => a.action === 'panel_close');
  const modelBtn = actionsA.find((a) => a.action === 'status' && a.op === 'model');
  assert.equal(closeChip?.uid, TEMP_A, 'panel close button carries opener uid');
  assert.equal(modelBtn?.uid, TEMP_A, 'panel action button carries opener uid');

  // Ordinary group member cannot operate or close the panel
  const memberAccess = registry.checkCardAccess({
    action: closeChip,
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: MEMBER } },
  });
  assert.equal(memberAccess.allowed, false, 'ordinary member is blocked from closing panel');
  assert.ok(memberAccess.reason.includes('仅管理员可操作控制面板'), 'ordinary member gets explicit reason');

  // Temp admin B cannot operate or close Temp admin A's panel
  const tempBAccess = registry.checkCardAccess({
    action: modelBtn,
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: TEMP_B } },
  });
  assert.equal(tempBAccess.allowed, false, 'Temp B cannot hijack Temp A panel');
  assert.ok(tempBAccess.reason.includes('这是他人唤起的控制面板'), 'Temp B is told to open their own panel');

  // Temp admin A CAN operate their own panel
  const tempAAccess = registry.checkCardAccess({
    action: modelBtn,
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: TEMP_A } },
  });
  assert.equal(tempAAccess.allowed, true, 'Temp A can operate their own panel');

  // System Owner (ADMIN) CAN operate or close anyone's panel
  const ownerAccess = registry.checkCardAccess({
    action: closeChip,
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: ADMIN } },
  });
  assert.equal(ownerAccess.allowed, true, 'System Owner can operate or close any panel');

  // A click with no identifiable operator used to pass every gate; in a group it must pass none.
  const anonymousAccess = registry.checkCardAccess({
    action: closeChip,
    conversationKey: GROUP,
    message: { chatId: GROUP },
  });
  assert.equal(anonymousAccess.allowed, false, 'a click without an operator is refused in a group');
});

await test('P2P direct chat is locked to system Owner when boundOwnerOpenId is configured or for temporary group admins', async () => {
  const { registry, state } = await createRegistry({
    config: {
      mapping: 'group-per-session',
      boundOwnerOpenId: ADMIN,
      defaultMembers: [ADMIN],
    },
  });
  await state.markGroup(GROUP, { boundAt: Date.now(), groupName: '测试群' });
  await state.addTempAdmin(GROUP, NEWCOMER);

  // Stranger or temp admin trying to run commands in P2P is refused
  const p2pRefused = await registry.handleText({
    text: '/menu',
    conversationKey: 'oc_p2p_stranger',
    message: chat({ chatId: 'oc_p2p_stranger', chatType: 'p2p', senderId: NEWCOMER }),
  });
  assertCardIsLegal(p2pRefused, 'P2P refused for non-system-owner');
  assert.ok(cardText(p2pRefused).includes('私聊控制台仅对系统管理员（Owner）开放'), 'P2P is locked to system Owner');

  // System Owner is allowed in P2P
  const p2pAllowed = await registry.handleText({
    text: '/menu',
    conversationKey: 'oc_p2p_owner',
    message: chat({ chatId: 'oc_p2p_owner', chatType: 'p2p', senderId: ADMIN }),
  });
  assertCardIsLegal(p2pAllowed, 'P2P allowed for system Owner');
  assert.ok(cardText(p2pAllowed).includes('MENU'), 'System Owner opens /menu in P2P');
});
