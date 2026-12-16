/**
 * workspace
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "<a test name>"
 *
 * @module scripts/commands/workspace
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
  groupNoticeCard,
  readAction,
  test,
  walk,
} = harness;

// ── /workspace ─────────────────────────────────────────────────────────────────────

await test('Codex workspace dropdowns keep all 36 workspaces on mobile and desktop within the card limits', async () => {
  const { bindWorkspaceCard } = await import('../../dist/channels/feishu/cards/group.js');
  const { renderPlaceCard, placeCardFits } = await import('../../dist/channels/feishu/cards/picker/sessions.js');
  const workspaces = Array.from({ length: 36 }, (_, index) => ({
    id: `ws-${index}`,
    title: `项目工作区-${index}`,
    path: `/work/projects/project-${index}`,
    current: index === 35,
    sessionCount: 0,
    sessions: [],
  }));
  for (const clientType of ['mobile', 'desktop']) {
    const scope = { conversationKey: KEY, clientType };
    const cards = [
      bindWorkspaceCard({ workspaces, engine: 'codex', scope }),
      bindWorkspaceCard({ workspaces, engine: 'codex', scope, switching: true }),
      renderPlaceCard({ workspaces, activeEngine: 'codex', scope }),
    ];
    for (const card of cards) {
      assertCardIsLegal(card, `${clientType} Codex workspace picker`);
      assert.ok(placeCardFits(card), 'the complete dropdown fits the byte and element limits');
      const dropdowns = [];
      walk(card.body.elements, (element) => {
        if (element.tag === 'select_static') dropdowns.push(element);
      });
      assert.equal(dropdowns.length, 1, 'workspace selector remains available');
      assert.deepEqual(dropdowns[0].options.map((option) => option.value), workspaces.map((ws) => ws.id));
    }
  }
});

await test('Codex group workspace flow passes all 36 options to the mobile picker and keeps overflow pagination', async () => {
  const { registry } = await createRegistry();
  const workspaces = Array.from({ length: 36 }, (_, index) => ({
    id: `project-${index}`, title: `工作区-${index}`, path: `/work/project-${index}`, sessionCount: 0,
  }));
  registry.harness.listWorkspaces = async () => workspaces;
  const message = {
    ...chat(),
    raw: { message: { user_agent: 'Mozilla/5.0 (iPhone) Lark/7.30.0 Mobile' } },
  };
  const first = await registry.bindStepWorkspaces(KEY, { engine: 'codex', message });
  const selectors = [];
  walk(first.body.elements, (element) => {
    if (element.tag === 'select_static') selectors.push(element);
  });
  assert.equal(selectors[0].options.length, 36, 'the command does not silently slice thirty-something workspaces');
  assert.ok(!cardText(first).includes('下一页'), 'all 36 fit on the first page');
  workspaces.push({ id: 'project-36', title: '最后一个工作区', path: '/work/project-36', sessionCount: 0 });
  const overflow = await registry.bindStepWorkspaces(KEY, { engine: 'codex', message });
  assert.ok(collectValues(overflow).map(readAction).some((value) => value.step === 'ws' && String(value.wp) === '2'), 'overflow has a next page');
  const second = await registry.bindStepWorkspaces(KEY, { engine: 'codex', message, page: 2 });
  assertCardIsLegal(second, 'last workspace page');
  assert.ok(collectValues(second).map(readAction).some((value) => value.wid === 'project-36'), 'the last workspace remains selectable');
});

await test('the workspace picker lists every registered workspace in the top dropdown and shows only the active workspace sessions below', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/workspace');
  const text = cardText(card);
  assert.ok(text.includes('dsh-plugin-feishu'), 'workspace one in dropdown & active header');
  assert.ok(text.includes('agent-runtime-be'), 'workspace two in dropdown');
  assert.ok(text.includes('● 当前'), 'the active one is marked');
  assert.ok(text.includes('标题 session-a'), 'the active workspace lists its sessions');
  assert.ok(!text.includes('标题 session-c'), 'other workspaces are not redundantly listed below');

  // No collapsible_panel multi-workspace list is rendered anymore
  const panels = [];
  walk(card.body.elements, (element) => {
    if (element.tag === 'collapsible_panel') panels.push(element);
  });
  assert.equal(panels.length, 0, 'no redundant collapsible workspace panels');
});

await test('selecting another workspace in the dropdown switches directly into it and lists its sessions', async () => {
  const { registry, state } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/resume', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/resume');
  const wsSwitchVal = collectValues(card)
    .map(readAction)
    .find((value) => value.action === 'workspace' && value.op === 'switch');
  assert.ok(wsSwitchVal, 'top select_static triggers workspace switch');

  const switched = await registry.handleAction({
    value: { ...wsSwitchVal, option: 'ws-2' },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(switched, 'switched workspace via dropdown');
  assert.equal(state.sessionFor(KEY), 'session-c', 'adopted the selected workspace session');
  assert.ok(cardText(switched).includes('标题 session-c'), 'now displays the newly selected workspace sessions');
});

await test('switching workspace binds the newest session already in it', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleAction({
    value: { action: 'workspace', op: 'switch', wid: 'ws-2', cid: KEY },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(card, 'workspace switch');
  assert.equal(state.sessionFor(KEY), 'session-c', 'adopted the workspace\'s session');
  assert.equal(calls.created.length, 0, 'and did not create a redundant one');
  assert.ok(cardText(card).includes('已进入'));
});

await test('entering an empty workspace creates a session there', async () => {
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });
  const card = await registry.handleText({ text: '/cd /work/empty', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/cd');
  assert.deepEqual(calls.createdPaths, ['/work/empty'], 'the directory was registered');
  assert.equal(calls.created.length, 1, 'a session was created');
  // The request names the registered workspace and **only** the workspace: the Host rejects a
  // request carrying both, and resolves the directory from the workspace itself.
  assert.equal(calls.created[0].workspaceId, 'ws-3', 'under the freshly registered workspace');
  assert.equal(calls.created[0].cwd, undefined, 'with no competing cwd');
  assert.equal(calls.created[0].title, undefined, 'the workspace label is not pinned as the conversation title');
  assert.ok(cardText(card).includes('已进入'));
});

await test('a workspace with no sessions can be entered from the dropdown and creates a session there', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-feishu-empty-ws-'));
  const { registry, state, calls } = await createRegistry({ workspaceDir: base });
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const card = await registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/workspace (with an empty workspace in dropdown)');
  const wsSwitch = collectValues(card)
    .map(readAction)
    .find((value) => value.action === 'workspace' && value.op === 'switch');
  assert.ok(wsSwitch, 'top dropdown offers workspace switch');

  const entered = await registry.handleAction({
    value: { ...wsSwitch, option: 'ws-base' },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(entered, 'entering an empty workspace');
  assert.equal(calls.created.at(-1).workspaceId, 'ws-base', 'the new conversation belongs to that workspace');
  assert.ok(cardText(entered).includes('● 当前'), 'and the card now marks that workspace as current');
});

await test('switching into another workspace records it, so /new stays there', async () => {
  // **The other reported defect.** A session row click wrote the *previous* conversation's
  // `workspaceId` onto the session being entered, so the binding claimed workspace A while the
  // answers came from B. Nothing showed it until `/new`, which reads that stored id to decide where
  // the fresh conversation belongs: it went back to A, and from then on the reader could only browse
  // A's sessions. The row's own workspace is what must be recorded.
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const switched = await registry.handleAction({
    value: { action: 'session', op: 'switch', sid: 'session-c', cid: KEY, wid: 'ws-2' },
    conversationKey: KEY,
    message: chat(),
  });
  assertCardIsLegal(switched, 'switch into ws-2');
  assert.equal(state.sessionFor(KEY), 'session-c', 'the session was adopted');
  assert.equal(
    state.entryFor(KEY)?.workspaceId,
    'ws-2',
    'the workspace recorded is the one entered, not the one left',
  );

  await registry.handleText({ text: '/new', conversationKey: KEY, message: chat() });
  assert.equal(calls.created.at(-1).workspaceId, 'ws-2', 'and /new starts the next conversation there');
});

await test('a directory the registry does not know is entered, not refused', async () => {
  // `viewSessions` synthesises a panel for any session whose `cwd` is not in the registry, and that
  // panel's id **is** the path. Entering it must not answer "这个工作区已经不存在了" — the registry has
  // no record to name, which is exactly what a directory-only entry is for: it carries `cwd` alone,
  // because the Host rejects a request that names id and directory together.
  const { registry, state, calls } = await createRegistry();
  await state.bind(KEY, 'session-a', { workspaceId: 'ws-1' });

  const card = await registry.switchWorkspace(KEY, '/work/never-registered');
  assertCardIsLegal(card, 'entering an unregistered directory');
  const request = calls.created.at(-1);
  assert.equal(request.cwd, '/work/never-registered', 'the request names the directory');
  assert.equal(request.workspaceId, undefined, 'and no id the Host would reject beside it');
  assert.ok(cardText(card).includes('已进入'), 'and the reader is told they moved');
});

await test('the archive sweep also marks a group whose binding is already gone', async () => {
  // The groups bound before this channel remembered which session a group mirrors are in exactly this
  // shape: `boundAt` set, the binding released by a retirement, and nothing left that could name the
  // session. Every other way a binding legitimately disappears is written down as `detachedAt`
  // (`/unbind`, a removal, a disband), so "managed, bound once, not detached, no session" is
  // unambiguous — and the sweep must act on it instead of skipping the group forever.
  const { state, groups, fakeFeishu } = await createRegistry({
    config: { mapping: 'group-per-session' },
    chats: { oc_group_a: { name: '会话 A' } },
  });
  await state.markGroup('oc_group_a', { boundAt: Date.now(), groupName: '会话 A' });

  const result = await groups.reconcileArchives();
  assert.equal(result.archived, 1, 'the orphaned group was seen, not skipped');
  assert.equal(fakeFeishu.chats.get('oc_group_a').name, '会话 A', 'and leaves its name unchanged');

  // Idempotent: the next sweep has nothing to do.
  const again = await groups.reconcileArchives();
  assert.equal(again.archived, 0, 'a second sweep re-marks nothing');
});

await test('a marked-archived group reads as archived, not as someone else’s group', async () => {
  // Archive classification comes from lifecycle state and the remembered session, never the group name.
  const { state } = await createRegistry({ config: { mapping: 'group-per-session' } });

  // A managed group with no live binding is archived by state, independent of its name.
  await state.markGroup('oc_orphan', { boundAt: Date.now(), groupName: '用户群名', archivedAt: Date.now() });
  assert.equal(state.groupState('oc_orphan', 'group'), 'archived');

  // Not yet swept, but its remembered session is in the retirement set.
  await state.markArchived('session-a');
  await state.markGroup('oc_fresh', { boundAt: Date.now(), groupName: '会话 A', sessionId: 'session-a' });
  assert.equal(state.groupState('oc_fresh', 'group'), 'archived');

  // A group this channel deliberately released is still not ours, marker or no marker.
  await state.markGroup('oc_letgo', { boundAt: Date.now(), detachedAt: Date.now(), archivedAt: Date.now() });
  assert.equal(state.groupState('oc_letgo', 'group'), 'foreign');

  // And a group it never touched stays foreign.
  assert.equal(state.groupState('oc_someone_else', 'group'), 'foreign');
});

// ── who gets a 「打开群聊」, and the way back from an archive ────────────────────────

await test('a reader who is not in the group gets no 打开群聊 button', async () => {
  // **The reported defect.** An AppLink only opens a chat the reader is already in, so a link offered
  // to someone who has left is a button that does nothing — 「点开没反应」. The membership read is what
  // distinguishes "left the group" from "was never told about it".
  // The reader is the chat's owner (`setOwner` is first-writer-wins, which is why the two cases are
  // two registries rather than two renders of one).
  const outsider = await createRegistry({
    chats: { oc_group_a: { name: '会话 A', members: ['ou_somebody_else'] } },
  });
  await outsider.state.bind(KEY, 'session-a', { title: 'A' });
  await outsider.state.markGroup('oc_group_a', {
    boundAt: Date.now(),
    groupName: '会话 A',
    sessionId: 'session-a',
  });
  await outsider.state.setOwner(KEY, 'ou_user_1');

  const card = await outsider.registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/workspace without the group');
  assert.ok(!JSON.stringify(card).includes('oc_group_a'), 'the group is not offered at all');

  // A reader who *is* in the group keeps the jump, so the rule withholds only what is dead.
  const member = await createRegistry({
    chats: { oc_group_a: { name: '会话 A', members: ['ou_user_1'] } },
  });
  await member.state.bind(KEY, 'session-a', { title: 'A' });
  await member.state.markGroup('oc_group_a', {
    boundAt: Date.now(),
    groupName: '会话 A',
    sessionId: 'session-a',
  });
  await member.state.setOwner(KEY, 'ou_user_1');

  const memberCard = await member.registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  assert.ok(
    JSON.stringify(memberCard).includes('oc_group_a'),
    'a member of the group is still offered the jump',
  );
});

await test('a group that went away is never offered', async () => {
  const { registry, state } = await createRegistry({
    chats: { oc_group_a: { name: '会话 A', members: ['ou_user_1'] } },
  });
  await state.bind(KEY, 'session-a', { title: 'A' });
  await state.markGroup('oc_group_a', { boundAt: Date.now(), groupName: '会话 A', sessionId: 'session-a' });
  await state.setOwner(KEY, 'ou_user_1');
  // The bot was removed / the group was disbanded: `detach` records it and releases the binding, and
  // nothing may offer a jump back into a chat that no longer exists for this channel.
  await state.markGroup('oc_group_a', { detachedAt: Date.now(), detachedReason: 'removed' });
  await state.unbind('oc_group_a');

  const card = await registry.handleText({ text: '/workspace', conversationKey: KEY, message: chat() });
  assert.ok(!JSON.stringify(card).includes('oc_group_a'), 'the dead group is gone from the card');
});

await test('the archived group offers 恢复会话, and the click really restores it', async () => {
  // **An archived session is filtered out of every session list**, so its group is the only handle on
  // it. That is why the read-only notice carries the button: the reader is standing where the
  // conversation still exists.
  const { registry, state, fakeFeishu } = await createRegistry({
    config: { mapping: 'group-per-session' },
    chats: { oc_group_a: { name: '用户保留的群名', members: ['ou_user_1'] } },
  });
  await state.markArchived('session-a');
  await state.markGroup('oc_group_a', {
    boundAt: Date.now(),
    groupName: '用户保留的群名',
    sessionId: 'session-a',
    archivedAt: Date.now(),
  });
  assert.equal(state.sessionFor('oc_group_a'), undefined, 'the retirement released the binding');

  // The card builder puts the button on the read-only notice (the inbound suite proves a message in
  // the group really produces that card).
  const notice = groupNoticeCard({
    title: '已归档：A',
    text: '只读',
    tone: 'warning',
    restore: 'oc_group_a',
  });
  assertCardIsLegal(notice, 'archived notice');
  const value = collectValues(notice).map(readAction).find((item) => item.action === 'unarchive');
  assert.ok(value, 'the read-only notice carries a restore button');
  assert.equal(value.cid, 'oc_group_a', 'and it names the conversation it restores');

  const card = await registry.handleAction({
    value,
    conversationKey: 'oc_group_a',
    message: chat({ chatId: 'oc_group_a', chatType: 'group', senderId: 'ou_user_1' }),
  });
  assertCardIsLegal(card, 'restore from the notice');
  assert.ok(cardText(card).includes('已恢复会话'), 'it says what it did');
  assert.equal(state.sessionFor('oc_group_a'), 'session-a', 'and the group is bound to its session again');
  assert.equal(state.isArchived('session-a'), false, 'the retirement is cleared');
  assert.equal(fakeFeishu.chats.get('oc_group_a').name, '用户保留的群名', 'and the group name is untouched');
});

await test('/ws in a session group lists only same-workspace sibling groups and direct-chat jump links', async () => {
  const { registry, state } = await createRegistry({
    config: { mapping: 'group-per-session' },
    chats: {
      oc_group_a: { name: '会话 A', members: ['ou_user_1'] },
      oc_group_c: { name: '跨工作区会话 C', members: ['ou_user_1'] },
      oc_group_dsh: { name: '[DSH] 桌面端会话群', members: ['ou_user_1'] },
    },
  });
  // Direct chat bound to ungrouped session-b (in ws-1)
  await state.bind(KEY, 'session-b', { workspaceId: 'ws-1', title: '私聊会话 B' });
  await state.setOwner(KEY, 'ou_user_1');
  // Current session group bound to session-a (ws-1)
  await state.bind('oc_group_a', 'session-a', { workspaceId: 'ws-1', title: '会话 A' });
  await state.markGroup('oc_group_a', {
    boundAt: Date.now(),
    groupName: '会话 A',
    sessionId: 'session-a',
    workspaceId: 'ws-1',
  });
  // Cross-workspace session group bound to session-c (ws-2) — should NOT appear in ws-1's group jump list
  await state.bind('oc_group_c', 'session-c', { workspaceId: 'ws-2', title: '跨工作区会话 C' });
  await state.markGroup('oc_group_c', {
    boundAt: Date.now(),
    groupName: '跨工作区会话 C',
    sessionId: 'session-c',
    workspaceId: 'ws-2',
  });
  // Persisted session group in state.groups in the SAME workspace (ws-1)
  await state.bind('oc_group_dsh', 'session-desktop-only', { workspaceId: 'ws-1', title: '桌面端会话群' });
  await state.markGroup('oc_group_dsh', {
    boundAt: Date.now(),
    groupName: '[DSH] 桌面端会话群',
    sessionId: 'session-desktop-only',
    workspaceId: 'ws-1',
  });

  // `/ws` in a group now switches; the jump list is its secondary button.
  const switchCard = await registry.handleText({
    text: '/ws',
    conversationKey: 'oc_group_a',
    message: chat({ chatId: 'oc_group_a', chatType: 'group', senderId: 'ou_user_1' }),
  });
  const jump = collectValues(switchCard).map(readAction).find((value) => value.jump === '1');
  assert.ok(jump, 'the switch card links to the jump list');
  const card = await registry.handleAction({
    value: jump,
    conversationKey: 'oc_group_a',
    message: { chatId: 'oc_group_a', chatType: 'group', operator: { openId: 'ou_user_1' } },
  });
  assertCardIsLegal(card, '/ws in a session group');
  const text = cardText(card);
  const raw = JSON.stringify(card);

  assert.ok(text.includes('● 当前'), 'marks current session group');
  assert.ok(!raw.includes('openChatId=oc_group_c'), 'excludes cross-workspace session group');
  assert.ok(raw.includes('openChatId=oc_group_dsh'), 'includes jump link to same-workspace state-persisted session group');
  assert.ok(raw.includes(`openChatId=${KEY}`), 'includes jump link to direct chat for ungrouped session');
  assert.ok(text.includes('打开群聊'), 'renders right-side jump button for session groups');
  assert.ok(text.includes('打开私聊'), 'renders right-side jump button for direct chat');
  assert.ok(!text.includes('私聊 · <font'), 'does not duplicate inline jump link before right-side button');
});

await test('/ws in a group switches it to another workspace; the old session is kept, not archived', async () => {
  const { registry, state, calls } = await createRegistry({
    config: { mapping: 'group-per-session' },
    chats: { oc_group_sw: { name: '共用群', members: ['ou_user_1'] } },
  });
  await state.bind('oc_group_sw', 'session-a', { workspaceId: 'ws-1' });
  await state.markGroup('oc_group_sw', { boundAt: Date.now(), groupName: '共用群', sessionId: 'session-a', workspaceId: 'ws-1' });
  const at = { chatId: 'oc_group_sw', chatType: 'group', operator: { openId: 'ou_user_1' } };

  const pick = await registry.handleText({ text: '/ws', conversationKey: 'oc_group_sw', message: chat({ chatId: 'oc_group_sw', chatType: 'group', senderId: 'ou_user_1' }) });
  assertCardIsLegal(pick, 'group workspace switch');
  const values = collectValues(pick).map(readAction);
  const other = values.find((value) => value.op === 'ws' && value.wid === 'ws-2');
  assert.ok(other, 'the other workspace can be picked');

  const sessions = await registry.handleAction({ value: other, conversationKey: 'oc_group_sw', message: at });
  assertCardIsLegal(sessions, 'group workspace switch: sessions');
  const text = cardText(sessions);
  assert.ok(text.includes('新建并切换'), 'a new session is offered first');
  assert.ok(text.indexOf('新建并切换') < text.indexOf('session-c'), 'above the existing sessions');
  const existing = collectValues(sessions).map(readAction).find((value) => value.op === 'sess' && value.sid === 'session-c');
  assert.ok(existing, 'and the workspace’s free session is offered');

  const confirm = await registry.handleAction({ value: existing, conversationKey: 'oc_group_sw', message: at });
  const ok = collectValues(confirm).map(readAction).find((value) => value.op === 'ok');
  const done = await registry.handleAction({ value: ok, conversationKey: 'oc_group_sw', message: at });
  assertCardIsLegal(done, 'group workspace switch: done');
  assert.equal(state.sessionFor('oc_group_sw'), 'session-c', 'the group now talks to the new session');
  assert.equal(state.groupFor('oc_group_sw').workspaceId, 'ws-2', 'in the new workspace');
  assert.equal(state.isArchived('session-a'), false, 'the previous session is not archived');
  assert.deepEqual(calls.archived, [], 'nothing was archived');
  assert.ok(cardText(done).includes('已保留'), 'and the receipt says where it went');
});

await test('dual-mode /workspace, directory browser card, mkdir form, and simplified /bind flow stay legal and within 175 elements', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { registry, state, calls } = await createRegistry();
  await state.setOwner(KEY, 'ou_user_1');

  const countTags = (node) => {
    if (!node || typeof node !== 'object') return 0;
    if (Array.isArray(node)) return node.reduce((s, x) => s + countTags(x), 0);
    let c = typeof node.tag === 'string' ? 1 : 0;
    for (const v of Object.values(node)) if (v && typeof v === 'object') c += countTags(v);
    return c;
  };

  // 1. PC and Mobile /workspace cards
  const pcCard = await registry.handleText({
    text: '/workspace',
    conversationKey: KEY,
    message: {
      ...chat({ senderId: 'ou_user_1' }),
      raw: { message: { user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Lark/7.30.0' } },
    },
  });
  assertCardIsLegal(pcCard, 'PC /workspace card');
  assert.ok(countTags(pcCard) <= 175 && Buffer.byteLength(JSON.stringify(pcCard), 'utf8') <= 28672);
  const pcOps = collectValues(pcCard).map(readAction);
  assert.ok(pcOps.some((v) => v.op === 'dir_browse'), 'PC card offers local directory browser button');
  assert.ok(pcOps.some((v) => v.op === 'remove'), 'PC card offers workspace remove button');
  assert.ok(!pcOps.some((v) => v.op === 'new'), 'placeCard top-right does not offer misleading 新对话 button');
  assert.ok(!pcOps.some((v) => v.v === 'pc' || v.v === 'mobile'), 'no manual PC/mobile view switch button');
  const pcCardJson = JSON.stringify(pcCard);
  assert.ok(pcCardJson.includes('"token":"folder_outlined"'), 'workspace dropdown & rows include folder_outlined icon');
  assert.ok(pcCardJson.includes('"token":"switch_outlined"'), 'engine switcher is a single clickable button with switch_outlined icon');
  assert.ok(!cardText(pcCard).includes('个会话 · 共'), 'active workspace summary does not repeat total workspace count');

  const mobileCard = await registry.handleText({
    text: '/workspace',
    conversationKey: KEY,
    message: {
      ...chat({ senderId: 'ou_user_1' }),
      raw: { message: { user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Lark/7.30.0 Mobile' } },
    },
  });
  assertCardIsLegal(mobileCard, 'Mobile /workspace card');
  assert.ok(countTags(mobileCard) <= 175 && Buffer.byteLength(JSON.stringify(mobileCard), 'utf8') <= 28672);
  const mobileOps = collectValues(mobileCard).map(readAction);
  assert.ok(mobileOps.some((v) => v.op === 'dir_browse'), 'Mobile card keeps local directory browser button');
  assert.ok(mobileOps.some((v) => v.op === 'remove'), 'Mobile card offers workspace remove button');
  assert.ok(!mobileOps.some((v) => v.op === 'dir_native'), 'Mobile card hides native OS dialog button');

  // 2. Open directory browser card from PC /workspace
  const browseVal = pcOps.find((v) => v.op === 'dir_browse');
  assert.ok(browseVal, 'PC card carries dir_browse button');

  const tmpRoot = mkdtempSync(join(process.cwd(), '.tmp-ws-picker-test-'));
  try {
    const dirCard = await registry.handleAction({
      value: { ...browseVal, p: tmpRoot },
      conversationKey: KEY,
      message: chat({ senderId: 'ou_user_1' }),
    });
    assertCardIsLegal(dirCard, 'dirBrowserCard');
    assert.ok(countTags(dirCard) <= 175 && Buffer.byteLength(JSON.stringify(dirCard), 'utf8') <= 28672);
    assert.ok(cardText(dirCard).includes('当前目录：'), 'renders directory browser header');
    assert.ok(JSON.stringify(dirCard).includes('"token":"folder_outlined"'), 'directory browser renders native folder icon');

    // 3. Create new folder via mkdir_form and preview it
    const mkdirVal = collectValues(dirCard)
      .map(readAction)
      .find((v) => v.op === 'dir_mkdir');
    assert.ok(mkdirVal, 'dirBrowserCard carries dir_mkdir submit button');

    const createdCard = await registry.handleAction({
      value: mkdirVal,
      conversationKey: KEY,
      message: {
        ...chat({ senderId: 'ou_user_1' }),
        action: { formValue: { folder_name: 'agent-app' } },
      },
    });
    assertCardIsLegal(createdCard, 'dirBrowserCard after mkdir');
    assert.ok(cardText(createdCard).includes('已新建目录'), 'shows creation notice');
    assert.ok(cardText(createdCard).includes('agent-app'), 'previews newly created directory');

    // 4. Select the new directory to register and enter workspace
    const selectVal = collectValues(createdCard)
      .map(readAction)
      .find((v) => v.op === 'dir_select');
    assert.ok(selectVal, 'carries dir_select confirm button');
    const selectedCard = await registry.handleAction({
      value: selectVal,
      conversationKey: KEY,
      message: chat({ senderId: 'ou_user_1' }),
    });
    assertCardIsLegal(selectedCard, 'selected new directory workspace card');
    assert.ok(cardText(selectedCard).includes('已进入'), 'enters the newly created directory as workspace');

    // 4b. Remove the newly created workspace via WORKSPACE_REMOVE button
    const removeVal = collectValues(selectedCard)
      .map(readAction)
      .find((v) => v.op === 'remove');
    assert.ok(removeVal, 'selected workspace card carries remove button');
    const removedCard = await registry.handleAction({
      value: removeVal,
      conversationKey: KEY,
      message: chat({ senderId: 'ou_user_1' }),
    });
    assertCardIsLegal(removedCard, 'removed workspace card');
    assert.ok(cardText(removedCard).includes('已移除工作区'), 'shows workspace removal notice');

    // 5. Group /bind step 2 offers select_static dropdown, dir_browse on PC, and quick_new one-click bind
    await state.markGroup('oc_group_bind_test', { pendingBindAt: Date.now(), groupName: '用户群名' });
    const pcGroupMsg = {
      ...chat({ chatId: 'oc_group_bind_test', chatType: 'group', senderId: 'ou_user_1' }),
      raw: { message: { user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Lark/7.30.0' } },
    };
    const bindStep1 = await registry.handleText({
      text: '/bind',
      conversationKey: 'oc_group_bind_test',
      message: pcGroupMsg,
    });
    assertCardIsLegal(bindStep1, 'bind step 1');
    const step2Val = collectValues(bindStep1)
      .map(readAction)
      .find((v) => v.action === 'bind' && v.op === 'eng');
    const bindStep2 = await registry.handleAction({
      value: step2Val,
      conversationKey: 'oc_group_bind_test',
      message: pcGroupMsg,
    });
    assertCardIsLegal(bindStep2, 'bind step 2 workspace card');
    assert.ok(countTags(bindStep2) <= 175);
    const bindOps = collectValues(bindStep2).map(readAction);
    assert.ok(bindOps.some((v) => v.op === 'dir_browse'), 'PC bind step 2 offers local directory browser');
    const quickNewVal = bindOps.find((v) => v.op === 'quick_new');
    assert.ok(quickNewVal, 'bind step 2 offers one-click new session & bind');

    const boundDone = await registry.handleAction({
      value: quickNewVal,
      conversationKey: 'oc_group_bind_test',
      message: chat({ chatId: 'oc_group_bind_test', chatType: 'group', senderId: 'ou_user_1' }),
    });
    assertCardIsLegal(boundDone, 'bind quick_new result');
    assert.ok(cardText(boundDone).includes('已绑定'), 'one-click quick_new creates session and binds group');
    assert.ok(cardText(boundDone).includes('用户群名'), 'the completion card shows the real group name');
    assert.ok(cardText(boundDone).includes('群名保持不变'), 'the completion card states name independence');
    assert.equal(state.groupFor('oc_group_bind_test').groupName, '用户群名');
    assert.equal(calls.created.at(-1).title, undefined, 'quick bind does not seed a session title');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

