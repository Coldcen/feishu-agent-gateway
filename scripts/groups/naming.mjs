/**
 * naming
 *
 * Part of the session-group suite; the runner is `scripts/groups.mjs` and the harness, with the fake
 * Feishu and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/groups.mjs --only "<a test name>"
 *
 * @module scripts/groups/naming
 */

import * as harness from './harness.mjs';

const {
  assert,
  createGroupFixture,
  test,
} = harness;

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('timed out waiting for background project-avatar work');
}

// ── naming ───────────────────────────────────────────────────────────────────────────

await test('an initial group name is normalized for Feishu, capped and prefixed but never empty', async () => {
  const { composeGroupName, placeholderGroupName, appLinkFor, GROUP_NAME_MAX } =
    await import('../../dist/channels/feishu/bridge/groups/index.js');
  assert.equal(composeGroupName('修复登录'), '修复登录');
  assert.equal(composeGroupName('  fix\n the   login '), 'fix the login', 'whitespace collapses: a name is one line');
  assert.equal(composeGroupName('', ''), '新会话', 'an unnamed group still gets a stable placeholder');
  assert.equal(composeGroupName('修复登录', '[项目A]'), '[项目A] 修复登录');
  assert.equal(composeGroupName('x'.repeat(90)).length, GROUP_NAME_MAX, 'a long initial name is shortened, not refused');
  assert.equal(placeholderGroupName({ prefix: '[A]', workspaceTitle: '项目A' }), '[A] 新会话 · 项目A');
  assert.ok(appLinkFor('oc_1').includes('openChatId=oc_1'), 'the jump is a documented AppLink');
  assert.ok(appLinkFor('oc_1', 'lark').includes('larksuite'), 'and the international host for lark');
});

await test('new groups receive one reusable project avatar in the background', async () => {
  const fixture = await createGroupFixture({
    config: {
      autoProjectAvatar: true,
      avatarImageBaseUrl: 'https://images.example.test/v1',
      avatarImageApiKey: 'test-key',
    },
    workspaces: [{ id: 'ws_project', title: '飞书项目', path: '/tmp/feishu-project', sessionIds: [] }],
  });
  let generations = 0;
  let uploads = 0;
  let profileOptions;
  let generatedPrompt = '';
  fixture.groups.avatarProfiler = async (_cwd, options) => {
    profileOptions = options;
    return {
      name: '飞书项目',
      description: 'Connects software agents to Feishu',
      language: 'TypeScript',
      keywords: ['Feishu', 'gateway'],
      stack: ['typescript'],
      entries: ['src/', 'package.json'],
    };
  };
  fixture.groups.avatarGenerator = async ({ prompt }) => {
    generations += 1;
    generatedPrompt = prompt;
    return Buffer.alloc(512, 1);
  };
  fixture.groups.openApi.uploadAvatar = async () => {
    uploads += 1;
    return 'img_project_identity';
  };

  try {
    const first = await fixture.groups.provision({
      sessionId: 'session-project-a',
      workspaceId: 'ws_project',
      workspaceTitle: '飞书项目',
      workspacePath: '/tmp/feishu-project',
    });
    await waitFor(() => fixture.state.groupFor(first.chatId)?.avatarAppliedAt);
    assert.equal(fixture.fake.chats.get(first.chatId).avatar, 'img_project_identity');
    assert.equal(generations, 1);
    assert.equal(uploads, 1);
    assert.equal(profileOptions.includeReadme, false, 'automatic generation does not send README text');
    assert.match(generatedPrompt, /Theme color:/, 'each project gets a stable theme color');
    assert.match(generatedPrompt, /Prop:/, 'each project gets one large prop');
    assert.match(generatedPrompt, /cartoon anime girl/, 'the default picture is a cartoon anime girl');
    assert.match(generatedPrompt, /Project name:/, 'the brief still names the project');
    assert.doesNotMatch(generatedPrompt, /DeepSeek|Cursor|Claude|Codex|Kiro/i, 'the prompt carries no engine identity');

    const second = await fixture.groups.provision({
      sessionId: 'session-project-b',
      workspaceId: 'ws_project',
      workspaceTitle: '飞书项目',
      workspacePath: '/tmp/feishu-project',
    });
    await waitFor(() => fixture.state.groupFor(second.chatId)?.avatarAppliedAt);
    assert.equal(fixture.fake.chats.get(second.chatId).avatar, 'img_project_identity');
    assert.equal(generations, 1, 'a second group in the same project reuses the generated identity');
    assert.equal(uploads, 1, 'the tenant-scoped avatar key is reused too');
  } finally {
    await fixture.cleanup();
  }
});

await test('avatar keys follow a company gateway URL, and mascot briefs differ by project', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { avatarPrompt, resolveAvatarGatewayApiKey } = await import('../../dist/shared/avatar-image.js');
  const prompts = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'].map((name) =>
    avatarPrompt({ name, description: name }),
  );
  assert.equal(avatarPrompt({ name: 'alpha', description: 'alpha' }), prompts[0], 'the same project keeps one brief');
  assert.ok(new Set(prompts).size > 1, 'different projects do not share one identical brief');
  assert.match(prompts[0], /cartoon anime girl/);
  assert.match(prompts[0], /Project name: alpha/);
  const custom = avatarPrompt(
    { name: 'alpha', description: 'a documentation tool' },
    { stylePrompt: 'ink wash animals only' },
  );
  assert.match(custom, /ink wash animals only/, 'a saved direction replaces the default picture');
  assert.match(custom, /Project name: alpha/, 'a saved direction still includes the project');
  assert.doesNotMatch(custom, /Theme color:/, 'a saved direction does not force the default color line');

  const home = mkdtempSync(join(tmpdir(), 'feishu-avatar-key-'));
  const base = 'https://gateway.example.com/gw/v1';
  const env = { HOME: home, USERPROFILE: home };
  try {
    assert.equal(
      resolveAvatarGatewayApiKey('', base, { ...env, OPENAI_API_KEY: 'personal-openai' }),
      '',
      'a personal OpenAI key with no company gateway URL is ignored',
    );
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_AUTH_TOKEN: 'other-claude', ANTHROPIC_BASE_URL: 'https://other.example.com' },
      }),
    );
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      '[model_providers.example]\nbase_url = "https://gateway.example.com/gw/v1"\n',
    );
    writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'company-codex' }));
    assert.equal(resolveAvatarGatewayApiKey('', base, env), 'company-codex');
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_AUTH_TOKEN: 'company-claude', ANTHROPIC_BASE_URL: 'https://gateway.example.com/gw' },
      }),
    );
    assert.equal(resolveAvatarGatewayApiKey('', base, env), 'company-claude');

    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'other-claude', ANTHROPIC_BASE_URL: 'https://other.example.com' } }),
    );
    rmSync(join(home, '.codex'), { recursive: true, force: true });
    mkdirSync(join(home, '.dsh', 'profiles', 'desktop'), { recursive: true });
    writeFileSync(
      join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
      '- id: llm\n  config:\n    providers:\n      example-gateway:\n        apiKeyEnv: EXAMPLE_GATEWAY_API_KEY\n        baseURL: https://gateway.example.com/gw/v1\n',
    );
    writeFileSync(join(home, '.dsh', '.credentials.yaml'), 'refs:\n  EXAMPLE_GATEWAY_API_KEY: company-dsh\n');
    assert.equal(resolveAvatarGatewayApiKey('', base, env), 'company-dsh');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── provisioning ─────────────────────────────────────────────────────────────────────

await test('provisioning invites the admins, keys on the session, and binds the group', async () => {
  const fixture = await createGroupFixture({ config: { defaultMembers: ['ou_admin'] } });
  try {
    const result = await fixture.groups.provision({
      sessionId: 'session-1',
      groupName: '修复登录',
      workspaceId: 'ws_1',
      inviterId: 'ou_asker',
      reason: 'manual',
    });
    const call = fixture.fake.lastCall('POST', '/open-apis/im/v1/chats');
    assert.equal(call.body.name, '修复登录', 'the explicit group name is used');
    assert.equal(call.query.uuid, 'session-1', 'the session id is the idempotency key');
    assert.equal(call.body.owner_id, undefined, 'no owner_id: the bot must own the group');
    assert.deepEqual(
      call.body.user_id_list?.slice().sort(),
      ['ou_admin', 'ou_asker'],
      'the administration list and whoever asked are both invited',
    );
    assert.equal(fixture.state.sessionFor(result.chatId), 'session-1', 'the binding is durable');
    assert.equal(fixture.state.groupFor(result.chatId).workspaceId, 'ws_1');
    assert.equal(fixture.state.groupFor(result.chatId).boundBy, 'ou_asker', 'and the bind is attributed');
    assert.ok(result.appLink.includes(result.chatId), 'the jump link names the group');
    assert.equal(result.created, true);
  } finally {
    await fixture.cleanup();
  }
});

await test('provisioning twice adopts the group that exists instead of making a second', async () => {
  const fixture = await createGroupFixture();
  try {
    const first = await fixture.groups.provision({ sessionId: 'session-2', groupName: 'A' });
    const second = await fixture.groups.provision({ sessionId: 'session-2', groupName: 'A' });
    assert.equal(second.chatId, first.chatId, 'the reverse lookup answers first');
    assert.equal(second.created, false);
    assert.equal(fixture.fake.chats.size, 1, 'and no second group was created');

    // Even with the local binding gone, the `uuid` on the create call makes the retry safe.
    await fixture.state.unbind(first.chatId);
    const third = await fixture.groups.provision({ sessionId: 'session-2', groupName: 'A' });
    assert.equal(third.chatId, first.chatId, 'Feishu dedups on the uuid, and the same group comes back');
    assert.equal(fixture.fake.chats.size, 1);
  } finally {
    await fixture.cleanup();
  }
});

await test('the 1:1 rule is refused in both directions, with a reason', async () => {
  const fixture = await createGroupFixture();
  try {
    const first = await fixture.groups.provision({ sessionId: 'session-a', groupName: 'A' });
    await fixture.groups.provision({ sessionId: 'session-b', groupName: 'B' });

    // A session that already owns a group may not take a second one…
    await assert.rejects(
      () => fixture.groups.attachToGroup('oc_somewhere', { sessionId: 'session-a' }),
      /已经有一个群/,
      'a session cannot live in two groups',
    );
    // …and a group that already has a session may not be pointed at another. `session-c` is used
    // rather than `session-b` so this is the *group* guard being tested, not the session one.
    await assert.rejects(
      () => fixture.groups.attachToGroup(first.chatId, { sessionId: 'session-c' }),
      /已经绑定了一个会话/,
      'a group cannot hold two sessions',
    );
    assert.equal(fixture.state.sessionFor(first.chatId), 'session-a', 'and nothing was rebound');
  } finally {
    await fixture.cleanup();
  }
});
