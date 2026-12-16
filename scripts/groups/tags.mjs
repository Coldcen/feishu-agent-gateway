/**
 * tags
 *
 * Part of the session-group suite; the runner is `scripts/groups.mjs` and the harness, with the fake
 * Feishu and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/groups.mjs --only "<a test name>"
 *
 * @module scripts/groups/tags
 */

import * as harness from './harness.mjs';

const {
  GROUP_TAG_NAME,
  LIMITS,
  assert,
  createFakeFeishu,
  createGroupFixture,
  openFakeApi,
  test,
} = harness;

// ── the one group tag ───────────────────────────────────────────────────────────────

await test('a scope failure hands the reader the link that fixes it', async () => {
  // **The actionable half of a Feishu scope failure is a URL at the very end of it.** The message is a
  // paragraph — "Access denied. One of the following scopes is required: […].应用尚未开通…点击链接申请并
  // 开通任一权限即可：https://open.feishu.cn/app/<app id>/auth?q=<scope>" — so printing it as-is buries the
  // link and truncating it (which the cards and the diagnostic row both do) deletes it. This is the body
  // the live API answered with when a second app tried to bind a tag without the scope.
  const { scopeGrantLink } = await import('../../dist/channels/feishu/client/open-api/errors.js');
  const real =
    'Access denied. One of the following scopes is required: [im:biz_entity_tag_relation:write].' +
    '应用尚未开通所需的应用身份权限：[im:biz_entity_tag_relation:write]，点击链接申请并开通任一权限即可：' +
    'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=im:biz_entity_tag_relation:write&op_from=openapi&token_type=tenant';
  assert.equal(
    scopeGrantLink(real),
    'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=im:biz_entity_tag_relation:write&op_from=openapi&token_type=tenant',
  );
  assert.equal(scopeGrantLink('group name is invalid'), undefined, 'a failure with no link says nothing');
  assert.equal(scopeGrantLink(undefined), undefined, 'and a missing message is not a throw');
});

await test('the one tag survives a restart, because its id is remembered', async () => {
  // **Feishu cannot be asked which tag has a given name.** The create API refuses a name that already
  // exists (402, and its body carries no id) and the read API is by id, so a process that forgets the id
  // can never find the tag again. The state file is what keeps tagging working across a restart — and
  // the memory cache is cleared here on purpose, to prove that is where it comes from.
  const fixture = await createGroupFixture({ config: { tagSessionGroups: true } });
  try {
    const first = await fixture.groups.provision({ sessionId: 'session-t1', workspaceId: 'ws-t' });
    assert.equal(fixture.fake.tags.size, 1, 'exactly one tenant tag');
    assert.equal([...fixture.fake.tags.values()][0], GROUP_TAG_NAME, 'named for the agent, not the workspace');
    assert.equal(await fixture.state.groupTagId(), fixture.state.groupFor(first.chatId).tagId, 'and its id is on disk');

    // A restart: memory is gone, the state file is not, and no second create is attempted.
    fixture.groups.groupTagId = undefined;
    const createsBefore = fixture.fake.callsTo('POST', '/open-apis/im/v2/tags').length;
    const second = await fixture.groups.provision({ sessionId: 'session-t2', workspaceId: 'ws-other' });
    const tagOf = (chatId) => fixture.state.groupFor(chatId)?.tagId;
    assert.equal(fixture.fake.callsTo('POST', '/open-apis/im/v2/tags').length, createsBefore, 'no create after the restart');
    assert.equal(tagOf(second.chatId), tagOf(first.chatId), 'and both groups carry the same tag');
  } finally {
    await fixture.cleanup();
  }
});

await test('a lost id is recovered from a group that already carries the tag', async () => {
  // The other half of "the platform cannot look a tag up by name": a *binding* can be read, so a group
  // tagged before the state file was replaced is how the id comes back — without a create, which would
  // only earn a 402.
  const fixture = await createGroupFixture({ config: { tagSessionGroups: true } });
  try {
    const first = await fixture.groups.provision({ sessionId: 'session-t1', workspaceId: 'ws-t' });
    const tagId = fixture.state.groupFor(first.chatId).tagId;
    // Everything local forgets it: no memory, no state field; the group keeps its binding.
    fixture.groups.groupTagId = undefined;
    await fixture.state.setGroupTagId(undefined);
    const createsBefore = fixture.fake.callsTo('POST', '/open-apis/im/v2/tags').length;

    const second = await fixture.groups.provision({ sessionId: 'session-t2', workspaceId: 'ws-other' });
    assert.equal(fixture.fake.callsTo('POST', '/open-apis/im/v2/tags').length, createsBefore, 'discovered, not created');
    assert.equal(fixture.state.groupFor(second.chatId).tagId, tagId, 'and the same tag is bound');
    assert.equal(await fixture.state.groupTagId(), tagId, 'written back for the next restart');
  } finally {
    await fixture.cleanup();
  }
});

await test('a tenant that refuses every tag creation is reported, not retried forever', async () => {
  // When every create attempt is rejected by the tenant (e.g. duplicate / quota refusal across all
  // fallbacks) and no group we know carries it, the honest answer is a sentence in `/tag status` —
  // never a silent group with no label.
  const fixture = await createGroupFixture({ config: { tagSessionGroups: true } });
  try {
    for (let i = 0; i < 3; i += 1) {
      fixture.fake.failNext({
        code: 402,
        msg: 'duplicate name in tenant',
        when: (method, path) => method === 'POST' && path.includes('/im/v2/tags'),
      });
    }
    const result = await fixture.groups.provision({ sessionId: 'session-t1', workspaceId: 'ws-t' });
    assert.equal(result.created, true, 'the group is still made');
    assert.equal(fixture.state.groupFor(result.chatId).tagId, undefined, 'just without the tag');
    const status = fixture.groups.tagStatus();
    assert.ok(status.lastError.includes(GROUP_TAG_NAME), `the name is named: ${status.lastError}`);
    assert.ok(status.lastError.includes('/tag sync'), 'and the remedy is stated');
    // **And it is recorded as a failure, not as an event that happened to have `failed` in its name.**
    // `/doctor` builds 最近异常 from that mark; the name-based path exists only for trail files written
    // by older versions. `npm run audit` refuses the mistake now — this is the behavioural half.
    const entry = fixture.trailEntries.find((line) => line.event === 'group.tag-failed');
    assert.equal(entry?.failure, true, 'the trail marks it a failure');
  } finally {
    await fixture.cleanup();
  }
});

await test('bindChatTags caps a bind at the platform limit and reads back', async () => {
  const fake = createFakeFeishu({ chats: { oc_1: { name: 'G' } } });
  const api = await openFakeApi(fake);
  const many = Array.from({ length: 45 }, (_, index) => `tag_${index}`);
  await api.bindChatTags('oc_1', many);
  const call = fake.lastCall('POST', '/open-apis/im/v2/biz_entity_tag_relation');
  assert.equal(call.body.tag_ids.length, LIMITS.TAGS_PER_CALL, 'the platform caps tag_ids at 40');
  assert.equal(call.body.tag_biz_type, 'chat');

  await api.bindChatTags('oc_1', ['tag_keep']);
  const tags = await api.chatTags('oc_1');
  assert.ok(tags.some((tag) => tag.id === 'tag_keep'), 'the bound tag reads back');
  assert.equal(tags.length, LIMITS.TAGS_PER_CALL + 1, 'the 40 from the first call are all still bound');
});

await test('group + p2p tags follow product/model switches while the project avatar stays fixed', async () => {
  const p2pChatId = 'oc_p2p_direct';
  const fixture = await createGroupFixture({
    config: { tagSessionGroups: true },
    chats: { [p2pChatId]: { chatMode: 'p2p' } },
  });
  try {
    const sessionModels = new Map([
      ['session-dsh-1', { provider: 'deepseek', model: 'gemini-4-argon' }],
      ['cursor:sess-cur-1', { provider: 'cursor', model: 'gemini-4-argon' }],
    ]);
    fixture.groups.harness.sessionModel = async (sid) => sessionModels.get(sid);

    // Provisioning binds product/model tags. The avatar value is a fixed project identity unrelated
    // to either tag and must survive every switch below.
    const group = await fixture.groups.provision({ sessionId: 'session-dsh-1', workspaceId: 'ws-t' });
    fixture.fake.chats.get(group.chatId).avatar = 'img_project_fixed';

    let groupTags = (await fixture.openApi.chatTags(group.chatId)).map((t) => t.name);
    assert.deepEqual(groupTags, ['DeepSeek Harness', 'gemini-4-argon'], 'group carries product + model tags');

    // 3. Bind a P2P chat to the DSH session -> syncSessionTags binds the same 2 tags on the P2P chat
    await fixture.state.bind(p2pChatId, 'session-dsh-1', { title: '私聊' });
    await fixture.groups.syncSessionTags('session-dsh-1', p2pChatId);
    let p2pTags = (await fixture.openApi.chatTags(p2pChatId)).map((t) => t.name);
    assert.deepEqual(p2pTags, ['DeepSeek Harness', 'gemini-4-argon'], 'P2P chat also carries product + model tags');
    assert.equal(fixture.state.groupFor(p2pChatId), undefined, 'P2P chat is not added to the session-groups table');

    // 4. Switch model in the group to deepseek-reasoner -> old model tag is unbound, new model tag is bound
    sessionModels.set('session-dsh-1', { provider: 'deepseek', model: 'deepseek-reasoner' });
    await fixture.groups.syncSessionTags('session-dsh-1', group.chatId);
    groupTags = (await fixture.openApi.chatTags(group.chatId)).map((t) => t.name);
    assert.deepEqual(groupTags, ['DeepSeek Harness', 'deepseek-reasoner'], 'group model tag updated after /model switch');
    p2pTags = (await fixture.openApi.chatTags(p2pChatId)).map((t) => t.name);
    assert.deepEqual(p2pTags, ['DeepSeek Harness', 'deepseek-reasoner'], 'P2P model tag updated after /model switch');

    // Switch engine in the group to Cursor: tags follow, but no engine event may rewrite the avatar.
    await fixture.state.setEngine(group.chatId, 'cursor');
    await fixture.state.bind(group.chatId, 'cursor:sess-cur-1', { title: 'Cursor 会话' });
    await fixture.state.markGroup(group.chatId, { sessionId: 'cursor:sess-cur-1' });
    await fixture.groups.syncSessionTags('cursor:sess-cur-1', group.chatId);

    assert.equal(fixture.fake.chats.get(group.chatId).avatar, 'img_project_fixed', 'engine switch preserves the project avatar');
    groupTags = (await fixture.openApi.chatTags(group.chatId)).map((t) => t.name);
    assert.deepEqual(groupTags, ['Cursor', 'gemini-4-argon'], 'group tags updated to [Cursor, gemini-4-argon] after /engine switch');

    // 6. Bracketed Cursor model id (e.g. claude-opus-5-5[context=300k,effort=medium]) is stripped of bracket params
    sessionModels.set('cursor:sess-cur-1', { provider: 'cursor', model: 'claude-opus-5-5[context=300k,effort=medium,fast=false]' });
    await fixture.groups.syncSessionTags('cursor:sess-cur-1', group.chatId);
    groupTags = (await fixture.openApi.chatTags(group.chatId)).map((t) => t.name);
    assert.deepEqual(groupTags, ['Cursor', 'claude-opus-5-5'], 'bracketed model params stripped for Feishu tag');

    // Qoder ids are codes (`kmodel_latest`): the tag carries the catalog's display name instead, and a
    // switch peels off the previous one even when that name has no digit (`Ultimate`).
    fixture.groups.ctx = {
      engineHub: {
        engines: new Map([
          ['qoder', { modelCatalog: () => [{ id: 'kmodel_latest', name: 'Kimi-K3.1-Pro' }, { id: 'ultimate', name: 'Ultimate' }, { id: 'auto', name: 'Auto (default)' }] }],
        ]),
      },
    };
    await fixture.state.setEngine(group.chatId, 'qoder');
    await fixture.state.bind(group.chatId, 'qoder:sess-q-1', { title: 'Qoder 会话' });
    await fixture.state.markGroup(group.chatId, { sessionId: 'qoder:sess-q-1' });
    sessionModels.set('qoder:sess-q-1', { provider: 'qoder', model: 'kmodel_latest', modelName: 'Kimi-K3.1-Pro' });
    await fixture.groups.syncSessionTags('qoder:sess-q-1', group.chatId);
    groupTags = (await fixture.openApi.chatTags(group.chatId)).map((t) => t.name);
    assert.deepEqual(groupTags, ['Qoder', 'Kimi-K3.1-Pro'], 'Qoder tag shows the display name, not kmodel_latest');
    sessionModels.set('qoder:sess-q-1', { provider: 'qoder', model: 'ultimate', modelName: 'Ultimate' });
    await fixture.groups.syncSessionTags('qoder:sess-q-1', group.chatId);
    groupTags = (await fixture.openApi.chatTags(group.chatId)).map((t) => t.name);
    assert.deepEqual(groupTags, ['Qoder', 'Ultimate']);
    sessionModels.set('qoder:sess-q-1', { provider: 'qoder', model: 'auto', modelName: 'Auto (default)' });
    await fixture.groups.syncSessionTags('qoder:sess-q-1', group.chatId);
    groupTags = (await fixture.openApi.chatTags(group.chatId)).map((t) => t.name);
    assert.deepEqual(groupTags, ['Qoder', 'Auto'], 'a name-only tag is still peeled off, and (default) is dropped');
  } finally {
    await fixture.cleanup();
  }
});

await test('invited groups keep their tags through binding, session switches and forced backfill', async () => {
  const chatId = 'oc_shared';
  const fixture = await createGroupFixture({
    config: { tagSessionGroups: true },
    chats: { [chatId]: { ownerId: 'ou_colleague' }, oc_legacy: { botCount: 2 }, oc_no_record: { ownerId: 'ou_someone' } },
  });
  try {
    const { groups, state, fake } = fixture;
    groups.harness.sessionModel = async () => ({ model: 'gpt-5.4' });
    await groups.noteInvitation(chatId);
    await groups.attachToGroup(chatId, { sessionId: 'shared-session', workspaceId: 'ws_1' });
    assert.equal(fake.tagBinds.has(chatId), false, 'binding an invited group does not tag it');

    // A profile from an older release may already have tagged the room.
    fake.tags.set('tag_existing', 'previous-model');
    fake.tagBinds.set(chatId, new Set(['tag_existing']));
    await state.setChatTagIds(chatId, ['tag_existing']);
    await state.markGroup(chatId, { tagId: 'tag_existing' });
    await groups.attachToGroup(chatId, { sessionId: 'cursor:shared', replace: true });
    await groups.syncSessionTags('cursor:shared', chatId);
    await groups.tagGroup(chatId, { force: true });

    // Session events can also arrive for a topic, a legacy group record with unknown origin,
    // or a bare binding from a time when group metadata was not stored.
    const topicKey = `${chatId}:t:omt_topic`;
    await state.bind(topicKey, 'topic-session');
    await groups.syncSessionTags('topic-session', chatId);
    await state.markGroup('oc_legacy', { boundAt: 1 });
    await groups.groupOrigin('oc_legacy');
    assert.equal(state.groupFor('oc_legacy').createdByBot, undefined, 'a bot owner does not prove this gateway created the group');
    for (const id of ['oc_legacy', 'oc_no_record', 'oc_unreadable']) {
      await state.bind(id, `session-${id}`);
      await groups.syncSessionTags(`session-${id}`);
    }

    const status = groups.tagStatus();
    assert.equal(status.withTag, 0);
    assert.equal(status.withoutTag, 0);
    const result = await groups.syncGroupTags({ delayMs: 0 });
    assert.equal(result.total, 0);
    assert.deepEqual([...fake.tagBinds.keys()], [chatId]);
    assert.deepEqual([...fake.tagBinds.get(chatId)], ['tag_existing']);
  } finally {
    await fixture.cleanup();
  }
});

await test('tags follow group ownership read from Feishu, not the local createdByBot flag', async () => {
  // Records from older releases have no `createdByBot`, and an owner can hand a group over later.
  const owned = 'oc_old_session_group';
  const fixture = await createGroupFixture({
    config: { tagSessionGroups: true },
    chats: { [owned]: {}, oc_other_bot: { botCount: 2 }, oc_handed_over: { ownerId: 'ou_new_owner' } },
  });
  try {
    const { groups, state, fake } = fixture;
    const models = new Map([['claude:s1', { model: 'claude-opus-5-5' }], ['cursor:s2', { model: 'gemini-4-argon' }]]);
    groups.harness.sessionModel = async (sid) => models.get(sid);
    for (const id of [owned, 'oc_other_bot', 'oc_handed_over']) {
      await state.bind(id, 'claude:s1');
      await state.markGroup(id, { boundAt: 1, sessionId: 'claude:s1', ...(id === 'oc_handed_over' ? { createdByBot: true } : {}) });
    }

    await groups.syncSessionTags('claude:s1');
    assert.deepEqual((await fixture.openApi.chatTags(owned)).map((t) => t.name), ['Claude Code', 'claude-opus-5-5']);
    assert.equal(fake.tagBinds.has('oc_other_bot'), false, 'another bot may own a group with several bots');
    assert.equal(fake.tagBinds.has('oc_handed_over'), false, 'a group handed to a person is no longer ours to tag');

    // A new session in the same group (workspace or engine switch) moves the tags with it.
    await state.bind(owned, 'cursor:s2');
    await state.markGroup(owned, { sessionId: 'cursor:s2' });
    await groups.syncSessionTags('cursor:s2', owned);
    assert.deepEqual((await fixture.openApi.chatTags(owned)).map((t) => t.name), ['Cursor', 'gemini-4-argon']);

    await groups.refreshGroupOwnership();
    const status = groups.tagStatus();
    assert.equal(status.withTag + status.withoutTag, 1, '/tag counts only the group the bot owns');
  } finally {
    await fixture.cleanup();
  }
});

await test('when local state is fresh, 402 duplicate-name tags are recovered by scanning the bot’s remote chats via listChats', async () => {
  const fixture = await createGroupFixture({
    config: { tagSessionGroups: true },
    chats: { oc_history_chat: { name: '历史会话群' } },
  });
  try {
    // Seed existing tenant tags bound to a historical chat in Feishu, with zero local state records
    fixture.fake.tags.set('tag_cursor_existing', 'Cursor');
    fixture.fake.tags.set('tag_model_existing', 'gemini-4-argon');
    fixture.fake.tagBinds.set('oc_history_chat', new Set(['tag_cursor_existing', 'tag_model_existing']));

    fixture.groups.harness.sessionModel = async () => ({ provider: 'cursor', model: 'gemini-4-argon' });

    const created = await fixture.groups.provision({
      sessionId: 'cursor:sess-fresh-1',
      workspaceId: 'ws-t',
    });
    const boundNames = (await fixture.openApi.chatTags(created.chatId)).map((t) => t.name);
    assert.deepEqual(boundNames, ['Cursor', 'gemini-4-argon'], 'recovered both tags from remote chat list');
    assert.equal(fixture.state.tagIdFor('Cursor'), 'tag_cursor_existing', 'persisted recovered Cursor tag id');
    assert.equal(fixture.state.tagIdFor('gemini-4-argon'), 'tag_model_existing', 'persisted recovered model tag id');
    assert.equal(fixture.groups.tagStatus().lastError, undefined, 'no residual tag error');
  } finally {
    await fixture.cleanup();
  }
});

await test('a brand-new bot on another colleague’s computer with zero chats dynamically creates i18n-disambiguated tags for any model on 402 without a hardcoded list', async () => {
  const fixture = await createGroupFixture({
    config: { tagSessionGroups: true },
  });
  try {
    // Another colleague in the same enterprise already registered these default tag names in the tenant;
    // this new bot has ZERO historical chats and NO hardcoded tag ID table.
    fixture.fake.tags.set('tag_other_bot_cursor', 'Cursor');
    fixture.fake.tags.set('tag_other_bot_model', 'qwen3-coder-plus');
    fixture.groups.harness.sessionModel = async () => ({ provider: 'gateway', model: 'qwen3-coder-plus' });

    const created = await fixture.groups.provision({
      sessionId: 'cursor:sess-colleague-new',
      workspaceId: 'ws-t',
    });
    const boundNames = (await fixture.openApi.chatTags(created.chatId)).map((t) => t.name);
    assert.deepEqual(
      boundNames,
      ['Cursor', 'qwen3-coder-plus'],
      'new colleague bot dynamically created i18n-disambiguated tags that display and read back with exact model names',
    );
    assert.ok(fixture.state.tagIdFor('Cursor'), 'cached resolved Cursor tag id');
    assert.ok(fixture.state.tagIdFor('qwen3-coder-plus'), 'cached resolved arbitrary model tag id');
    assert.equal(fixture.groups.tagStatus().lastError, undefined);
  } finally {
    await fixture.cleanup();
  }
});

await test('a model switch drops the previous model tag even when local state forgot its id', async () => {
  // Bind adds tags; it does not replace them. A switch that only remembered the product tag used to
  // leave the old model tag on the chat, because nothing local still named that id.
  const fixture = await createGroupFixture({ config: { tagSessionGroups: true } });
  try {
    const sessionModels = new Map([['session-stale', { provider: 'deepseek', model: 'gemini-4-argon' }]]);
    fixture.groups.harness.sessionModel = async (sid) => sessionModels.get(sid);
    const group = await fixture.groups.provision({ sessionId: 'session-stale', workspaceId: 'ws-t' });
    const productId = fixture.state.groupFor(group.chatId).tagId;
    await fixture.state.setChatTagIds(group.chatId, [productId]);
    await fixture.state.markGroup(group.chatId, { tagIds: null });

    fixture.fake.tags.set('tag_manual_cn', 'IT服务开发天团');
    fixture.fake.tags.set('tag_manual_en', 'Backend');
    const bound = fixture.fake.tagBinds.get(group.chatId);
    bound.add('tag_manual_cn');
    bound.add('tag_manual_en');
    await fixture.state.setTagId('IT服务开发天团', 'tag_manual_cn');
    await fixture.state.setTagId('Backend', 'tag_manual_en');

    sessionModels.set('session-stale', { provider: 'deepseek', model: 'deepseek-reasoner' });
    await fixture.groups.syncSessionTags('session-stale', group.chatId);
    const names = (await fixture.openApi.chatTags(group.chatId)).map((tag) => tag.name).sort();
    assert.deepEqual(
      names,
      ['Backend', 'DeepSeek Harness', 'IT服务开发天团', 'deepseek-reasoner'].sort(),
      'old model tag is gone; hand-applied tags stay',
    );
  } finally {
    await fixture.cleanup();
  }
});

await test('overlapping model switches leave only the model that won', async () => {
  const fixture = await createGroupFixture({ config: { tagSessionGroups: true } });
  try {
    const sessionModels = new Map([['session-race', { provider: 'deepseek', model: 'gemini-4-argon' }]]);
    fixture.groups.harness.sessionModel = async (sid) => sessionModels.get(sid);
    const group = await fixture.groups.provision({ sessionId: 'session-race', workspaceId: 'ws-t' });

    let releaseFirstBind;
    const holdFirstBind = new Promise((resolve) => {
      releaseFirstBind = resolve;
    });
    const originalBind = fixture.openApi.bindChatTags.bind(fixture.openApi);
    let binds = 0;
    fixture.openApi.bindChatTags = async (...args) => {
      binds += 1;
      if (binds === 1) await holdFirstBind;
      return originalBind(...args);
    };

    sessionModels.set('session-race', { provider: 'deepseek', model: 'deepseek-reasoner' });
    const first = fixture.groups.syncSessionTags('session-race', group.chatId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    sessionModels.set('session-race', { provider: 'deepseek', model: 'gpt-5.4' });
    const second = fixture.groups.syncSessionTags('session-race', group.chatId);
    releaseFirstBind();
    await Promise.all([first, second]);

    const names = (await fixture.openApi.chatTags(group.chatId)).map((tag) => tag.name).sort();
    assert.deepEqual(names, ['DeepSeek Harness', 'gpt-5.4'].sort(), 'the intermediate model tag does not stay bound');
  } finally {
    await fixture.cleanup();
  }
});

await test('a session model change retags only the chats bound to that session', async () => {
  // One group remembers the other engine's session so an engine switch can return to it. That
  // memory is not the session the group is wearing. Each session's model is independent, so
  // changing the remembered session's model must not replace the group's tags.
  const p2pChatId = 'oc_p2p_dsh';
  const fixture = await createGroupFixture({
    config: { tagSessionGroups: true },
    chats: { [p2pChatId]: { chatMode: 'p2p' } },
  });
  try {
    const sessionModels = new Map([
      ['session-dsh', { provider: 'deepseek', model: 'deepseek-reasoner' }],
      ['cursor:session-cur', { provider: 'cursor', model: 'gemini-4-argon' }],
    ]);
    fixture.groups.harness.sessionModel = async (sid) => sessionModels.get(sid);

    const group = await fixture.groups.provision({ sessionId: 'cursor:session-cur', workspaceId: 'ws-t' });
    await fixture.state.setEngineSession(group.chatId, 'dsh', 'session-dsh', 'ws-t');
    await fixture.state.bind(p2pChatId, 'session-dsh', { title: '私聊' });

    await fixture.groups.syncSessionTags('session-dsh', p2pChatId);
    assert.deepEqual(
      (await fixture.openApi.chatTags(p2pChatId)).map((tag) => tag.name).sort(),
      ['DeepSeek Harness', 'deepseek-reasoner'].sort(),
      'the chat bound to the dsh session wears that session’s model',
    );
    assert.deepEqual(
      (await fixture.openApi.chatTags(group.chatId)).map((tag) => tag.name).sort(),
      ['Cursor', 'gemini-4-argon'].sort(),
      'the group stays on the cursor session it is actually bound to',
    );

    sessionModels.set('session-dsh', { provider: 'deepseek', model: 'gpt-5.4' });
    await fixture.groups.syncSessionTags('session-dsh', p2pChatId);
    assert.deepEqual(
      (await fixture.openApi.chatTags(p2pChatId)).map((tag) => tag.name).sort(),
      ['DeepSeek Harness', 'gpt-5.4'].sort(),
      'switching the dsh session replaces its own previous model tag',
    );
    assert.deepEqual(
      (await fixture.openApi.chatTags(group.chatId)).map((tag) => tag.name).sort(),
      ['Cursor', 'gemini-4-argon'].sort(),
      'the other session’s group is left alone',
    );
  } finally {
    await fixture.cleanup();
  }
});

await test('inspectBotPermissions reports granted, missing, and approval-required tag scopes on the CLI card', async () => {
  const { DEFAULT_ADDONS, TAG_APPROVAL_SCOPES, inspectBotPermissions } = await import('../../dist/channels/feishu/bind/session.js');
  const { updateCard } = await import('../../dist/channels/feishu/cards/index.js');
  const { cliCard } = await import('../../dist/channels/feishu/cards/cli.js');

  const grantedSubset = DEFAULT_ADDONS.scopes.tenant.filter((s) => s !== 'im:chat.top_notice:write_only');
  const report = await inspectBotPermissions({
    openApi: {
      async listGrantedScopes() {
        return [...grantedSubset, 'im:tag:read', 'im:tag:write'];
      },
    },
    config: { appId: 'cli_test_app', domain: 'feishu' },
  });

  assert.equal(report.inspected, true);
  assert.equal(report.defaultTotal, DEFAULT_ADDONS.scopes.tenant.length);
  assert.equal(report.defaultGrantedCount, DEFAULT_ADDONS.scopes.tenant.length - 1);
  assert.deepEqual(report.defaultMissingScopes, ['im:chat.top_notice:write_only']);
  assert.equal(report.tagTotal, TAG_APPROVAL_SCOPES.length);
  assert.equal(report.tagGrantedCount, 2);
  assert.deepEqual(report.tagMissingScopes, [
    'im:biz_entity_tag_relation:read',
    'im:biz_entity_tag_relation:write',
  ]);
  assert.ok(report.tagConsoleUrl.includes('im%3Abiz_entity_tag_relation%3Awrite'));

  const scope = { conversationKey: 'oc_chat' };
  const updateJson = JSON.stringify(updateCard({ currentBuildId: '0.13.0', latestBuildId: '0.13.0' }));
  assert.ok(!updateJson.includes('检测机器人权限'), 'the permission check moved off the update card');

  const defaultCardJson = JSON.stringify(cliCard({ scope, appId: 'cli_test_app' }));
  assert.ok(
    !defaultCardJson.includes('机器人权限清单'),
    'the CLI card hides the checklist until a check is triggered',
  );
  assert.ok(defaultCardJson.includes('检测机器人权限'), 'the CLI card offers the permission check');

  const card = cliCard({ scope, appId: 'cli_test_app', permissions: report, showPermissions: true });
  const cardJson = JSON.stringify(card);
  assert.ok(cardJson.includes('im:tag:write'), 'lists tag scopes');
  assert.ok(cardJson.includes('im:biz_entity_tag_relation:write'), 'lists tag relation scopes');
  assert.ok(cardJson.includes('清单内权限'), 'labels in-checklist permissions');
  assert.ok(cardJson.includes('im.message.recalled_v1') && cardJson.includes('消息撤回'), 'lists message recall event inside in-checklist permissions');
  assert.ok(cardJson.includes('清单外权限'), 'labels out-of-checklist permissions');
  assert.ok(cardJson.includes('已开通') && cardJson.includes('未开通'), 'uses 已开通 / 未开通 status labels');
  assert.ok(!cardJson.includes('免审') && !cardJson.includes('需审批'), 'does not use 免审 / 需审批 labels');
  assert.ok(cardJson.includes('im:chat.top_notice:write_only'), 'lists missing default scope');
});

