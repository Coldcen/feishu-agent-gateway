/**
 * parser
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "<a test name>"
 *
 * @module scripts/commands/parser
 */

import * as harness from './harness.mjs';

const {
  COMMANDS,
  assert,
  HarnessAdapter,
  KEY,
  SessionRouter,
  assertCardIsLegal,
  cardText,
  chat,
  commandAvailableOn,
  createRegistry,
  findCommand,
  parseCommand,
  quietLog,
  resolveConfig,
  test,
  walk,
} = harness;

// ── parser ─────────────────────────────────────────────────────────────────────────

await test('the parser follows the runtime grammar: whitespace only, name lowercased', () => {
  assert.deepEqual(parseCommand('/Resume 5'), { name: 'resume', args: ['5'], raw: '/Resume 5' });
  assert.deepEqual(parseCommand('  /schedule   list  '), {
    name: 'schedule',
    args: ['list'],
    raw: '/schedule   list',
  });
  assert.equal(parseCommand('/'), null, 'a bare slash is not a command');
  // What the `/` key types under a Chinese input method, and its full-width form.
  assert.equal(parseCommand('、stop')?.name, 'stop');
  assert.equal(parseCommand('／model')?.name, 'model');
  assert.equal(parseCommand('hello'), null);
  assert.equal(parseCommand(''), null);
  assert.equal(parseCommand(undefined), null);
});

await test('arguments keep their case; only the name is folded', () => {
  const parsed = parseCommand('/model Claude-Sonnet-4');
  assert.equal(parsed.name, 'model');
  assert.deepEqual(parsed.args, ['Claude-Sonnet-4']);
});

await test('aliases resolve to their command', () => {
  assert.equal(findCommand('reset').name, 'new');
  assert.equal(findCommand('ws').name, 'workspace');
  assert.equal(findCommand('status').name, 'menu');
  assert.equal(findCommand('nope'), undefined);
});

await test('the workspace command /cd takes an argument and is owner-gated', () => {
  const spec = findCommand('cd');
  assert.ok(spec, '/cd is a command');
  assert.equal(spec.group, 'workspace', '/cd sits with the workspace commands');
  assert.equal(spec.acceptsArgs, true, '/cd claims its argument');
  assert.equal(spec.destructive, true, '/cd is owner-gated');
  assert.equal(findCommand('set'), undefined, '/set is removed');
  assert.equal(findCommand('group'), undefined, '/group is removed');
  assert.equal(findCommand('migrate'), undefined, '/migrate is removed');
  assert.equal(findCommand('unarchive'), undefined, '/unarchive command is removed');
  assert.equal(findCommand('rebind'), undefined, '/rebind command is merged into /bind -r');
  assert.equal(findCommand('unbind'), undefined, '/unbind command is merged into /bind -u');
  assert.equal(findCommand('send'), undefined, '/send fixed slash command is replaced by feishu-send skill');
});

// ── routing ────────────────────────────────────────────────────────────────────────

await test('an unknown slash command falls through to the model', async () => {
  const { registry } = await createRegistry();
  const card = await registry.handleText({ text: '/deploy now', conversationKey: KEY, message: chat() });
  assert.equal(card, null, 'the model should see this, not a refusal');
});

await test('a zero-argument command with trailing text falls through to the model', async () => {
  const { registry, calls } = await createRegistry();
  for (const text of ['/status 是什么', '/help 怎么用', '/resume 5']) {
    const card = await registry.handleText({ text, conversationKey: KEY, message: chat() });
    assert.equal(card, null, `${text} must reach the model`);
  }
  assert.equal(calls.archived.length, 0, 'nothing may be archived by a question');
  assert.equal(calls.created.length, 0, 'no session may be created by a question');
});

await test('a session this channel does not own is not re-scanned on every frame', async () => {
  // `conversationFor` runs for every outbound frame — every token of every session the Host is
  // running, including Web UI sessions this channel will never own. A miss used to re-copy and
  // re-scan the whole binding table each time, which is one O(N) allocation per token.
  const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
  let scans = 0;
  const router = new SessionRouter({
    ctx: { get: () => undefined },
    config: resolveConfig({}),
    state: {
      all: () => {
        scans += 1;
        return { oc_a: { sessionId: 'session-a' }, oc_b: { sessionId: 'session-b' } };
      },
    },
    log: quietLog,
  });

  assert.equal(router.conversationFor('session-web-ui'), undefined);
  assert.equal(scans, 1, 'the first miss scans');
  for (let index = 0; index < 20; index += 1) router.conversationFor('session-web-ui');
  assert.equal(scans, 1, 'and the next twenty do not');

  // A binding made later is still found: the negative entry is cleared when the channel adopts it.
  router.rememberBinding('session-c', 'oc_c');
  assert.equal(router.conversationFor('session-c'), 'oc_c');
  assert.equal(scans, 1, 'no scan needed for a session it just bound');
});

await test('checking that a session still exists does not read its log', async () => {
  // This runs on the binding path of every message: a chat bound to a month-old session used to pay
  // for that session's entire history to answer a yes/no question.
  const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
  let inspections = 0;
  let observed;
  const router = new SessionRouter({
    ctx: {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            inspect: async () => {
              inspections += 1;
              return { events: [] };
            },
          };
        }
        if (name === 'sessionQuery') {
          return {
            observeSession: async (sessionId, options) => {
              observed = { sessionId, options };
              if (sessionId === 'gone') {
                const error = new Error('session "gone" not found');
                error.code = 'SESSION_QUERY_SESSION_NOT_FOUND';
                throw error;
              }
              return {
                header: { id: sessionId, cwd: '/tmp/project' },
                events: [],
                [Symbol.dispose]() {},
              };
            },
          };
        }
        return undefined;
      },
    },
    config: resolveConfig({}),
    state: {},
    log: quietLog,
  });

  assert.equal(await router.sessionExists('session-a'), true, 'a live or stored session exists');
  assert.deepEqual(observed.options, { projectionMode: 'none' }, 'and the log is not asked for');
  assert.equal(await router.sessionExists('gone'), false, 'a missing session does not');
  assert.equal(inspections, 0, 'the full-log inspection was never used');

  // A session whose header carries no directory is not one this channel can bind to — the same test
  // the Host's own `inspect` applies.
  const bare = new SessionRouter({
    ctx: {
      get: (name) =>
        name === 'sessionQuery'
          ? { observeSession: async () => ({ header: { id: 'x' }, events: [], [Symbol.dispose]() {} }) }
          : undefined,
    },
    config: resolveConfig({}),
    state: {},
    log: quietLog,
  });
  assert.equal(await bare.sessionExists('x'), false);
});

await test('the reply tail reads the same projections the Web UI reads', async () => {
  // The projection keys and field names are a contract with the Host (`dsh-session-stats`,
  // `dsh-token-meter`), so they are asserted against a stub rather than assumed: a rename on either
  // side would otherwise show up as a silently missing tail.
  const { HarnessAdapter } = await import('../../dist/channels/feishu/commands/harness.js');
  const { replyStatsLine } = await import('../../dist/channels/feishu/cards/stream/stats.js');
  const session = { id: 'session-a' };
  const values = {
    sessionStats: { turns: 23, steps: 1_005, llmMs: 900_000, toolMs: 30_000, ttftMs: 5_000, ttftSteps: 40, decodeMs: 12_000, decodeTokens: 3_516 },
    tokenUsage: { uncachedInputTokens: 1_000_000, cacheReadTokens: 373_000_000, cacheWriteTokens: 0, outputTokens: 900_000 },
    contextPressure: { contextWindow: 320_000, pressureTokens: 140_000, projectedTokens: 144_000 },
  };
  const asked = [];
  const harness = new HarnessAdapter({
    ctx: {
      get: (name) =>
        name === 'sessions'
          ? { get: () => session }
          : name === 'sessionProjections'
            ? { snapshot: (_session, keys) => { asked.push(keys); return { asOfSeq: 7, values }; } }
            : undefined,
    },
    state: {},
    config: resolveConfig({}),
    log: quietLog,
  });

  const totals = harness.sessionTotals('session-a');
  assert.deepEqual(asked[0], ['sessionStats', 'tokenUsage', 'contextPressure'], 'the three units are read');
  assert.equal(totals.steps, 1_005);
  assert.equal(totals.contextTokens, 144_000, '`projectedTokens` wins over the raw sample');
  assert.equal(
    replyStatsLine(totals),
    '293 tok/s · 缓存命中 99.7% · 上下文 45%',
    'and they render as the GUI renders them',
  );

  // A Host that serves no projection registry costs the tail its statistics and nothing else.
  const bare = new HarnessAdapter({ ctx: { get: () => undefined }, state: {}, config: resolveConfig({}), log: quietLog });
  assert.equal(bare.sessionTotals('session-a'), undefined);
  assert.equal(replyStatsLine(undefined), '');
});

await test('a heuristic context estimate is labelled as one', async () => {
  // `/status` and the Web UI's ring must not disagree without saying so: the projection is the
  // measured figure, the meter's own pricing of the surface is an estimate, and the card has always
  // known how to print 「约」 — it was simply never told which one it had.
  const { HarnessAdapter } = await import('../../dist/channels/feishu/commands/harness.js');
  const session = { id: 'session-a' };
  const make = (extra) =>
    new HarnessAdapter({
      ctx: {
        get: (name) => {
          if (name === 'sessions') return { get: () => session };
          if (name === 'sessionController') {
            return {
              inspect: async () => ({
                events: [{ type: 'request/context', data: { contextWindow: 200_000 } }],
              }),
            };
          }
          if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 42_000 }) };
          if (name === 'sessionQuery') return extra.sessionQuery;
          return undefined;
        },
      },
      state: {},
      config: resolveConfig({}),
      log: quietLog,
    });

  let disposed = 0;
  const observed = await make({
    sessionQuery: {
      observeSession: async (_id, options) => ({
        assert: null,
        projections: options.projectionMode === 'all'
          ? { values: { contextPressure: { contextWindow: 200_000, projectedTokens: 90_000 } } }
          : undefined,
        events: [],
        [Symbol.dispose]() {
          disposed += 1;
        },
      }),
    },
  }).contextUsage('session-a');
  assert.equal(observed.usedTokens, 90_000, 'the measured occupancy');
  assert.equal(observed.usedEstimated, false, 'and it is not an estimate');
  assert.equal(observed.usageRatio, 0.45);
  assert.equal(disposed, 1, 'the observation lease is released');

  const estimated = await make({}).contextUsage('session-a');
  assert.equal(estimated.usedTokens, 42_000, 'the meter is the fallback');
  assert.equal(estimated.usedEstimated, true, 'flagged so the card can say 「约」');
});

await test('the answering model is read from the projection, not from the log', async () => {
  // `sessionModel` runs on **every turn start**, and it used to walk the session log to find the last
  // `request/context` event. The `modelSelection` projection answers the same question from the
  // in-memory fold, so the log is only read when the Host serves no projection at all.
  const { HarnessAdapter } = await import('../../dist/channels/feishu/commands/harness.js');
  let inspections = 0;
  let asked;
  const harness = new HarnessAdapter({
    ctx: {
      get: (name) => {
        if (name === 'sessions') return { get: () => ({ id: 'session-a' }) };
        if (name === 'sessionController') {
          return {
            inspect: async () => {
              inspections += 1;
              return { events: [] };
            },
          };
        }
        if (name === 'sessionProjections') {
          return {
            snapshot: (_session, keys) => {
              asked = keys;
              return { values: { modelSelection: { lastUsed: { provider: 'deepseek', model: 'deepseek-chat' }, next: { provider: 'anthropic', model: 'claude-opus-4-6' } } } };
            },
          };
        }
        return undefined;
      },
    },
    state: {},
    config: resolveConfig({}),
    log: quietLog,
  });

  assert.deepEqual(await harness.sessionModel('session-a'), {
    provider: 'anthropic',
    model: 'claude-opus-4-6',
  }, '`next` — what will run — wins over what ran last');
  assert.deepEqual(asked, ['modelSelection'], 'only the one unit is asked for');
  assert.equal(inspections, 0, 'and the log was never touched');

  // With no projection registry the log fold is still the answer.
  const bare = new HarnessAdapter({
    ctx: {
      get: (name) =>
        name === 'sessionController'
          ? { inspect: async () => ({ events: [{ type: 'request/context', data: { provider: 'kimi', model: 'kimi-k2', contextWindow: 128_000 } }] }) }
          : undefined,
    },
    state: {},
    config: resolveConfig({}),
    log: quietLog,
  });
  assert.deepEqual(await bare.sessionModel('session-a'), {
    provider: 'kimi',
    model: 'kimi-k2',
    contextWindow: 128_000,
  });
});

await test('the session drawer reads its rows at once, not one after another', async () => {
  // Each row's metadata is a complete log observation, so a sequential loop queued N materialisations
  // behind each other. Concurrency is asserted rather than timed: the fake counts overlapping reads.
  const { HarnessAdapter } = await import('../../dist/channels/feishu/commands/harness.js');
  const ids = ['s1', 's2', 's3', 's4', 's5'];
  let inFlight = 0;
  let peak = 0;
  const harness = new HarnessAdapter({
    ctx: {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            list: async () => ({ items: ids.map((sessionId) => ({ sessionId, updatedAt: Date.now(), running: false, blank: false })) }),
            inspect: async (sessionId) => {
              inFlight += 1;
              peak = Math.max(peak, inFlight);
              await new Promise((resolve) => setTimeout(resolve, 5));
              inFlight -= 1;
              return { events: [{ type: 'user/message' }] };
            },
          };
        }
        if (name === 'sessionQuery') {
          return { readTitleSnapshots: async (list) => list.map((sessionId) => ({ sessionId, status: 'fulfilled', value: { title: { title: sessionId } } })) };
        }
        return undefined;
      },
    },
    state: {},
    config: resolveConfig({}),
    log: quietLog,
  });

  const rows = await harness.sessionRows({ limit: 5 });
  assert.equal(rows.length, 5, 'every row is there');
  assert.equal(peak, 5, 'and they were read concurrently');
  assert.ok(rows[0].metaLine.includes('1 条消息'), `the count survives: ${rows[0].metaLine}`);
});

await test('connected help lists what the direct chat can answer, grouped', async () => {
  const { registry } = await createRegistry();
  const card = await registry.handleText({ text: '/help', conversationKey: KEY, message: chat() });
  assertCardIsLegal(card, '/help');
  const text = cardText(card);
  // Every command that exists on this surface — the direct chat is the control plane, so a group-only
  // command (`/unarchive`) is not advertised here. Not a bare substring: `/mode` is *inside* `/model`,
  // so `includes('/mode')` passed while the command it names was missing from the card entirely.
  const expected = COMMANDS.filter((command) => commandAvailableOn(command, { surface: 'p2p' }));
  for (const command of expected) {
    assert.ok(new RegExp(`/${command.name}(?![a-z])`).test(text), `/help must mention /${command.name}`);
  }
  for (const command of COMMANDS.filter((entry) => !expected.includes(entry))) {
    assert.ok(!new RegExp(`/${command.name}(?![a-z])`).test(text), `/${command.name} belongs to a group`);
  }
  assert.ok(text.includes('对话管理'), 'conversation group');
  assert.ok(text.includes('工作区'), 'workspace group');

  const inGroup = cardText(
    await registry.handleText({ text: '/help', conversationKey: 'oc_h', message: chat({ chatId: 'oc_h', chatType: 'group' }) }),
  );
  assert.ok(new RegExp('/q(?![a-z])').test(inGroup), 'while a group is offered the group-only commands');
});

await test('a destructive command in a group is refused for a non-owner', async () => {
  const { registry } = await createRegistry();
  // The first person to address the bot in the group claims it.
  await registry.handleText({
    text: '/status',
    conversationKey: 'oc_group_1',
    message: chat({ chatId: 'oc_group_1', chatType: 'group', senderId: 'ou_owner' }),
  });
  const card = await registry.handleText({
    text: '/new',
    conversationKey: 'oc_group_1',
    message: chat({ chatId: 'oc_group_1', chatType: 'group', senderId: 'ou_other' }),
  });
  assert.ok(card, 'a card is returned');
  assert.ok(cardText(card).includes('无法执行'), 'and it explains the refusal');

  const compactCard = await registry.handleText({
    text: '/compact',
    conversationKey: 'oc_group_1',
    message: chat({ chatId: 'oc_group_1', chatType: 'group', senderId: 'ou_other' }),
  });
  assert.ok(cardText(compactCard).includes('无法执行'), 'and so does /compact');
});
