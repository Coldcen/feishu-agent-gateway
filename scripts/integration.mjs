#!/usr/bin/env node
/**
 * Integration test: run the plugin's `apply()` against a stub Harness context.
 *
 * The smoke test covers the pure modules and the client test covers the browser half; this one
 * covers the Host wiring, which only fails inside a real Harness. It proves:
 *
 *  - the whole module graph loads, including the vendored schema library (a bad relative import or
 *    a missing vendored file fails here and nowhere earlier);
 *  - `apply` registers exactly the listeners the design calls for;
 *  - **the plugin activates with no credentials** and says so — the only ordering in which the GUI
 *    form that supplies them can be reached. A future refactor is most likely to break this, so it
 *    is asserted against the schema as well as behaviourally;
 *  - a `settings/document-updated` write for our own row makes the connection rebuild itself, which
 *    is required because a volatile field updates in place and remounts nothing;
 *  - a session this channel does not own falls through to the other answerers instead of blocking
 *    on a card that can never be clicked — the failure that would freeze every Web-UI approval;
 *  - the effect disposes cleanly.
 *
 * `DSH_HOME` is redirected to a temporary directory, so the run never touches the real profile.
 * Credentials are fake: the handshake is expected to fail, and that path is part of what is tested.
 *
 * Run: node scripts/integration.mjs
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finish, test } from './lib/runner.mjs';

const home = mkdtempSync(join(tmpdir(), 'dsh-feishu-it-'));
process.env.DSH_HOME = home;
process.env.DSH_PROFILE_DIR = home;

// Capture channel output: the log is the only externally observable effect of an idle plugin.
const logs = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };
const capture =
  () =>
  (...args) => {
    logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  };
console.log = capture();
console.warn = capture();
console.error = capture();

const restoreConsole = () => {
  console.log = realConsole.log;
  console.warn = realConsole.warn;
  console.error = realConsole.error;
};

const { apply, Config } = await import('../index.js');
const { resolveConfig } = await import('../dist/shared/config.js');
const { BindSession, resolveBase, BIND_PATH } = await import('../dist/channels/feishu/bind/session.js');

/** A logger that writes nothing: the bind tests would otherwise add noise to the captured log. */
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };


/** Minimal Cordis context: enough surface for `apply` to register, inject and dispose. */
function createStubContext({ withSettings = false } = {}) {
  const listeners = new Map();
  const disposers = [];
  const settingsCalls = [];
  const routes = [];
  // Flip to make the carrier refuse registrations, as it does on a route collision.
  const flags = { throwOnRoute: false };
  const fiber = { id: 'stub-fiber' };

  const child = {
    fiber,
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    },
    get webServer() {
      return {
        register(route) {
          if (flags.throwOnRoute) throw new Error('route collision');
          routes.push(route);
          const off = () => {
            const index = routes.indexOf(route);
            if (index >= 0) routes.splice(index, 1);
          };
          disposers.push(off);
          return off;
        },
      };
    },
    get settings() {
      if (!withSettings) return undefined;
      return {
        configure(policy, target) {
          settingsCalls.push({ policy, fiber: target });
          return () => undefined;
        },
        // Same operation shape the browser form sends, so a bind asserts the exact write.
        mutate(namespace, ops) {
          settingsCalls.push({ namespace, ops });
          return Promise.resolve();
        },
      };
    },
  };

  return {
    listeners,
    disposers,
    settingsCalls,
    routes,
    flags,
    fiber,
    on(name, handler) {
      listeners.set(name, handler);
      const off = () => listeners.delete(name);
      disposers.push(off);
      return off;
    },
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    },
    get() {
      return undefined;
    },
    // Mirrors cordis: the callback runs only when the named services exist.
    inject(names, callback) {
      if (withSettings && names.includes('settings')) callback(child);
      return () => undefined;
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const expectedListeners = [
  'agent/assistant-stream',
  'approval/request',
  'session/event',
  'settings/document-updated',
  'user-questions/request',
];

console.log('integration');

// ── the declared schema ────────────────────────────────────────────────────────────

await test('apply() runs end to end against a Host-shaped context', async () => {
  // Module *loading* proves nothing about wiring: a `const` read before its declaration, or a call to
  // a function that does not exist, both survive `import` and only fail when `apply` runs — which is
  // when the real Host dies. This drives apply() through the same construction order the Host does.
  const listeners = new Map();
  const services = new Map([
    [
      'sessionController',
      { async list() { return { items: [{ sessionId: 'session-a', cwd: '/repo/dsh-plugin-feishu' }] }; } },
    ],
  ]);
  const ctx = {
    get: (key) => services.get(key),
    on: (name, fn) => {
      listeners.set(name, fn);
      return () => listeners.delete(name);
    },
    effect: (fn) => {
      fn?.();
      return () => {};
    },
    inject: (_deps, fn) => {
      fn?.({
        ...ctx,
        settings: { async get() { return {}; }, async update() {} },
        effect: (inner) => { inner?.(); return () => {}; },
      });
      return () => {};
    },
    scope() { return ctx; },
  };

  await apply(ctx, { appId: 'cli_stub', appSecret: 'stub', logLevel: 'silent' });
  assert.ok(listeners.has('session/event'), 'the durable feed is subscribed');
  assert.ok(listeners.has('agent/assistant-stream'), 'and the token feed');
  assert.ok(listeners.size >= 4, `several listeners were registered, saw ${listeners.size}`);
});

await test('the schema declares every field as volatile', () => {
  const json = Config.toJSON();
  const root = json.refs[String(json.uid)];
  assert.equal(root.type, 'object');
  for (const [name, id] of Object.entries(root.dict)) {
    const node = json.refs[String(id)];
    assert.equal(node.meta?.volatile, true, `${name} must be volatile to appear in the form`);
  }
});

await test('credentials are optional so the plugin can activate empty and be configured later', () => {
  const json = Config.toJSON();
  const root = json.refs[String(json.uid)];
  for (const name of ['appId', 'appSecret']) {
    const node = json.refs[String(root.dict[name])];
    assert.notEqual(node.meta?.required, true, `${name} must not be required`);
  }
  const secret = json.refs[String(root.dict.appSecret)];
  assert.equal(secret.meta?.role, 'secret', 'the app secret must never ride a response');
});

// ── unconfigured ───────────────────────────────────────────────────────────────────

{
  const ctx = createStubContext();
  const raw = { logLevel: 'debug' };
  await apply(ctx, raw);

  await test('no credentials: the plugin still activates and wires every listener', () => {
    assert.deepEqual([...ctx.listeners.keys()].sort(), expectedListeners);
  });

  await test('no credentials: it reports idle instead of attempting a connection', () => {
    const idle = logs.filter((line) => line.includes('feishu channel is idle'));
    assert.equal(idle.length, 1, 'exactly one idle notice');
    assert.ok(idle[0].includes('appId'), 'the notice names the missing field');
    assert.ok(idle[0].includes('Settings'), 'and points at where to fix it');
    assert.ok(
      !logs.some((line) => line.includes('connecting to feishu')),
      'no handshake may be attempted without credentials',
    );
  });

  await test('an unowned approval delegates instead of waiting on a card', async () => {
    const outcome = await ctx.listeners.get('approval/request')(
      { agent: { id: 'session-nobody' }, toolName: 'bash', reason: 'stub' },
      async () => 'delegated',
    );
    assert.equal(outcome, 'delegated');
  });

  await test('an unowned question delegates too, and a malformed one does not throw', async () => {
    const next = async () => ({ answers: [{ id: 'q1', selected: [] }] });
    const answer = await ctx.listeners.get('user-questions/request')(
      { agent: { id: 'session-nobody' }, questions: [{ id: 'q1', question: 'stub?' }] },
      next,
    );
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: [] }] });

    const delegated = await ctx.listeners.get('user-questions/request')(
      { agent: { id: 'session-nobody' } },
      async () => 'delegated',
    );
    assert.equal(delegated, 'delegated');
  });

  await test('events for an unowned session are ignored without throwing', () => {
    ctx.listeners.get('agent/assistant-stream')({
      agent: { id: 'session-nobody' },
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'x' } },
    });
    ctx.listeners.get('session/event')({ id: 'session-nobody' }, { type: 'turn/end', data: {} });
  });

  await test('a settings write for another namespace is ignored', async () => {
    const reconciles = () => logs.filter((line) => line.includes('configuration reconciled') && /"reason"\s*:\s*"settings"/.test(line)).length;
    const before = reconciles();
    ctx.listeners.get('settings/document-updated')('some-other-plugin', 1);
    await sleep(375);
    assert.equal(reconciles(), before, 'a foreign namespace must not reconcile after the settings debounce');
  });

  await test('a settings write that still lacks credentials stays idle', async () => {
    ctx.listeners.get('settings/document-updated')('channel-feishu', 2);
    await sleep(50);
    assert.ok(
      !logs.some((line) => line.includes('connecting to feishu')),
      'still no handshake without credentials',
    );
  });

  // ── credentials arrive through the settings form ────────────────────────────────

  await test('a settings write that supplies credentials starts the connection', async () => {
    // The plugin re-resolves the same raw row, so this simulates exactly how the Host delivers a
    // write: the stored config changes, then the event fires.
    Object.assign(raw, { appId: 'cli_stub_test', appSecret: 'stub-secret-not-real' });
    ctx.listeners.get('settings/document-updated')('channel-feishu', 3);
    // **Polled, not slept for.** The handler debounces a burst of document writes — the Host emits
    // one event per changed field, and a single save used to run a full reconcile per event — so a
    // fixed wait has to outlast that debounce and is thrown off the moment it is retuned. Waiting
    // for the effect instead keeps the assertion about *behaviour* rather than about a timer value.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (logs.some((line) => line.includes('connecting to feishu'))) break;
      await sleep(50);
    }
    assert.ok(
      logs.some((line) => line.includes('connecting to feishu')),
      'the connection must rebuild itself after a credential change',
    );
  });

  await test('the lifecycle effect owns a disposer for every registration', () => {
    // Five listener unsubscribes plus one effect disposer. The retired session/created subscription
    // is gone, so it must not leave behind a no-op registration or disposer.
    assert.equal(ctx.disposers.length, 6);
  });

  await test('disposal releases every listener', () => {
    ctx.disposers[ctx.disposers.length - 1]();
    assert.equal(ctx.listeners.size, 0);
  });
}

// ── configured from the start, with a settings service present ─────────────────────

{
  const ctx = createStubContext({ withSettings: true });
  await apply(ctx, {
    appId: 'cli_stub_test',
    appSecret: 'stub-secret-not-real',
    logLevel: 'silent',
    workspace: tmpdir(),
  });

  await test('a present settings service is told this plugin ships its own page', () => {
    assert.equal(ctx.settingsCalls.length, 1);
    assert.deepEqual(ctx.settingsCalls[0].policy, { auto: false });
    assert.equal(ctx.settingsCalls[0].fiber, ctx.fiber);
  });

  await test('the state file is written under the redirected Harness home', async () => {
    const { openState } = await import('../dist/shared/store.js');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const file = join(home, 'feishu-channel', 'state.json');
    const store = await openState({ log: silent });
    await store.bind('oc_stub_chat', 'session-42', '飞书群聊');
    assert.ok(existsSync(file));

    const reloaded = await openState({ log: silent });
    assert.equal(reloaded.sessionFor('oc_stub_chat'), 'session-42');
    await store.unbind('oc_stub_chat');
    assert.equal((await openState({ log: silent })).sessionFor('oc_stub_chat'), undefined);
  });

  await test('switching to history keeps the original binding across a failed read and a restart', async () => {
    const { openState } = await import('../dist/shared/store.js');
    const { SessionRouter } = await import('../dist/channels/feishu/bridge/session/router.js');
    const stateDir = mkdtempSync(join(tmpdir(), 'feishu-resume-binding-'));
    const log = { info() {}, warn() {}, error() {}, debug() {} };
    const options = { log, env: { FEISHU_CHANNEL_DIR: stateDir } };
    const sessionId = 'kiro:original-history';
    const conversationKey = 'oc_resume_history';
    const prompts = [];
    let readsFail;
    let created = 0;
    const controller = {
      async create() { created += 1; return { sessionId: 'kiro:unexpected-new' }; },
      async prompt(request) { prompts.push(request.sessionId); return { accepted: true }; },
    };
    const ctx = {
      get: (name) => name === 'sessionController' ? controller : undefined,
      engineHub: {
        driverForSession: () => ({
          async observeSession() {
            if (readsFail) throw readsFail;
            return { header: { cwd: stateDir } };
          },
        }),
      },
    };
    let store = await openState(options);
    try {
      await new SessionRouter({ ctx, state: store, config: {}, log }).bindExisting(conversationKey, sessionId);
      await store.dispose();
      store = await openState(options);
      const router = new SessionRouter({ ctx, state: store, config: {}, log });
      const request = { conversationKey, text: '继续处理', requestId: 'history-first-prompt' };
      readsFail = Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
      router.precheckSession(sessionId);
      await assert.rejects(router.prompt(request), /无法继续历史会话.*\/workspace/);
      assert.equal(store.sessionFor(conversationKey), sessionId);
      assert.equal(created, 0);
      assert.deepEqual(prompts, []);

      readsFail = Object.assign(new Error('Cannot read session state'), { code: 'EIO' });
      await router.prompt(request);
      assert.deepEqual(prompts, [sessionId], 'a transient read error keeps routing to the selected session');
      assert.equal(created, 0);
    } finally {
      await store.dispose();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  await test('a message timestamp rewrites nothing, and a binding change is still immediate', async () => {
    // `touch` runs on every admitted prompt. It used to schedule a rewrite of the *entire* binding
    // table about once a second for a timestamp no reader in this plugin ever consults — and a timer
    // a disposed instance could still fire over its successor's file. It is memory-only now; every
    // change a reader depends on flushes at once, and `dispose` drains what is in flight.
    const { openState } = await import('../dist/shared/store.js');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const file = join(home, 'feishu-channel', 'state.json');
    const store = await openState({ log: silent });
    await store.bind('oc_touch', 'session-touch');
    const before = readFileSync(file, 'utf8');
    // Past the millisecond `bind` recorded, so a write at this point would be a visible change.
    await new Promise((resolve) => setTimeout(resolve, 20));

    await store.touch('oc_touch');
    await store.touch('oc_touch');
    await new Promise((resolve) => setTimeout(resolve, 1_400));
    assert.equal(readFileSync(file, 'utf8'), before, 'no write, not even a deferred one');
    assert.ok(
      store.entryFor('oc_touch').updatedAt > Date.parse('2020-01-01'),
      'while the timestamp is kept in memory',
    );

    // A binding change is immediate: that is what a restart reads.
    await store.bind('oc_touch2', 'session-touch2');
    assert.ok(readFileSync(file, 'utf8').includes('oc_touch2'), 'bind flushes at once');

    // And the temp file is per instance, so two live instances cannot share one path.
    await store.dispose();
    assert.ok(!readdirSync(join(home, 'feishu-channel')).some((name) => name.endsWith('.tmp')), 'no temp file left behind');
  });

  await test('a hide decision survives a reload, and an empty one is a decision too', async () => {
    // `normalizeState` rebuilds a whitelist of known fields. It did not know about `hiddenSkills`, so
    // `/skills hide lark-*` wrote the file, the next reload dropped it, and the following publish put the
    // whole pack back into the `/` panel — the trail said `hidden: 0` on a state file that had the rule.
    const { openState } = await import('../dist/shared/store.js');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const store = await openState({ log: silent });
    assert.equal(store.hiddenSkills(), undefined, 'never told is not the same as told to hide nothing');

    await store.setHiddenSkills(['lark-*', 'lark-*', '  office-ppt*  ', '', 7]);
    assert.deepEqual(store.hiddenSkills(), ['lark-*', 'office-ppt*'], 'trimmed and deduped in memory');

    const reloaded = await openState({ log: silent });
    assert.deepEqual(reloaded.hiddenSkills(), ['lark-*', 'office-ppt*'], 'and the same after a reload');

    // The load is only half of it: what the reloaded rule *does* is what the Feishu `/` panel shows.
    // The publish computes `visibleSkills(catalog, hiddenRules())`, so a rule that survives the reload
    // but is not consulted would still republish the whole pack.
    const { visibleSkills } = await import('../dist/channels/feishu/commands/parser.js');
    const catalog = [{ command: 'lark-im' }, { command: 'office-pptx' }, { command: 'office-xlsx' }, { command: 'review' }];
    assert.deepEqual(
      visibleSkills(catalog, reloaded.hiddenSkills()).map((skill) => skill.command),
      ['office-xlsx', 'review'],
      'so the republish after the reload cannot put the hidden pack back',
    );

    await reloaded.setHiddenSkills([]);
    assert.deepEqual((await openState({ log: silent })).hiddenSkills(), [], 'an empty list is kept as a decision');
    await reloaded.dispose();
  });

  await test('a group’s reply override survives a reload, and clearing it leaves no row', async () => {
    // The same whitelist problem as `hiddenSkills` above, in a new field: `/reply all` writes one row per
    // chat, and a reload that dropped it would put the group back on mention-only with nothing anywhere
    // saying who changed it.
    const { openState } = await import('../dist/shared/store.js');
    const { replyModeFor, resolveConfig } = await import('../dist/shared/config.js');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const isolated = mkdtempSync(join(tmpdir(), 'dsh-feishu-reply-'));
    const env = { DSH_HOME: isolated };
    const file = join(isolated, 'feishu-channel', 'state.json');

    const store = await openState({ log: silent, env });
    assert.equal(store.replyModeFor('oc_g1'), undefined, 'a group that never spoke for itself has no row');

    await store.setReplyMode('oc_g1', 'all');
    assert.equal(store.replyModeFor('oc_g1'), 'all', 'in memory');
    const reloaded = await openState({ log: silent, env });
    assert.equal(reloaded.replyModeFor('oc_g1'), 'all', 'and after a reload, which is the whole point');

    // The row is only worth persisting if the gate resolves it — one override, one chat, and the
    // configured default everywhere else. The deployment is set to the *other* mode on purpose, so the
    // two answers differ and the assertion is about the override rather than about the shipped default.
    const config = resolveConfig({ groupReplyMode: 'mention' });
    assert.equal(replyModeFor({ config, state: reloaded, chatId: 'oc_g1' }), 'all', 'the group’s choice');
    assert.equal(replyModeFor({ config, state: reloaded, chatId: 'oc_g2' }), 'mention', 'everyone else');

    // Clearing **deletes** the row: a group that follows the deployment has to move when the deployment
    // does, and a stored snapshot of today's default would freeze it.
    await reloaded.setReplyMode('oc_g1', undefined);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).replyModes, {}, 'nothing is left on disk');
    assert.equal((await openState({ log: silent, env })).replyModeFor('oc_g1'), undefined);
    await reloaded.dispose();
    rmSync(isolated, { recursive: true, force: true });
  });

  await test('an override on disk that this build cannot read is dropped, not obeyed', async () => {
    // The validation direction matters: a chat whose row says something unreadable must fall back to the
    // configured default — being silenced by a value nobody can render is the worse failure.
    const { openState } = await import('../dist/shared/store.js');
    const { writeFile } = await import('node:fs/promises');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const isolated = mkdtempSync(join(tmpdir(), 'dsh-feishu-reply-bad-'));
    mkdirSync(join(isolated, 'feishu-channel'), { recursive: true });
    await writeFile(
      join(isolated, 'feishu-channel', 'state.json'),
      JSON.stringify({
        version: 2,
        chats: {},
        owners: {},
        archived: [],
        presets: {},
        groups: {},
        replyModes: { oc_good: 'all', oc_bad: 'sometimes', oc_worse: 7, '': 'mention' },
      }),
    );

    const store = await openState({ log: silent, env: { DSH_HOME: isolated } });
    assert.equal(store.replyModeFor('oc_good'), 'all', 'the readable one is kept');
    assert.equal(store.replyModeFor('oc_bad'), undefined, 'an unknown mode is dropped');
    assert.equal(store.replyModeFor('oc_worse'), undefined, 'and a non-string with it');
    assert.equal(store.replyModeFor(''), undefined, 'a row with no chat id addresses nothing');
    await store.dispose();
    rmSync(isolated, { recursive: true, force: true });
  });

  await test('a disposed store never writes over its successor', async () => {
    // A reload re-applies the plugin **in the same process**: the successor reads the file while the
    // predecessor's teardown is still draining. Draining alone is not enough — a handler already in
    // flight can enqueue one more write afterwards, and that write installs the predecessor's whole
    // snapshot on top of the successor's file, erasing every decision made since (which is how a
    // `/skills hide` that the chat had confirmed ended up absent from `state.json`). `dispose` closes
    // the door; the trail has done the same since it grew its own `closed` flag.
    const { openState } = await import('../dist/shared/store.js');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const file = join(home, 'feishu-channel', 'state.json');

    const predecessor = await openState({ log: silent });
    await predecessor.setHiddenSkills(['lark-*']);
    await predecessor.dispose();

    const successor = await openState({ log: silent });
    assert.deepEqual(successor.hiddenSkills(), ['lark-*'], 'the successor reads the rule that is on disk');

    // The late handler: a mutation on a store that has already been closed.
    await predecessor.setOwner('oc_late', 'ou_late');
    await predecessor.setHiddenSkills(['office-*']);

    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(onDisk.owners.oc_late, undefined, 'a disposed instance writes nothing');
    assert.deepEqual(onDisk.hiddenSkills, ['lark-*'], 'and cannot erase the rule its successor owns');
    assert.deepEqual((await openState({ log: silent })).hiddenSkills(), ['lark-*'], 'a reload still sees it');
    await successor.dispose();
  });

  await test('bindings from the removed per-person and per-topic scopes fold onto their chat', async () => {
    // A chat used to be splittable into several conversations and the binding was stored under the full
    // key (`oc_x:u:<openId>` per person, `oc_x:<threadId>` per topic). A conversation key is now the chat
    // id, so those rows would be dead: the next message in `oc_x` would find no binding and start a
    // *second* conversation beside the one the reader already had. The most recently used one is kept,
    // and the sessions themselves are untouched — `/workspace` still reaches them.
    const { openState } = await import('../dist/shared/store.js');
    const { writeFile } = await import('node:fs/promises');
    const isolated = mkdtempSync(join(tmpdir(), 'dsh-feishu-fold-'));
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    mkdirSync(join(isolated, 'feishu-channel'), { recursive: true });
    await writeFile(
      join(isolated, 'feishu-channel', 'state.json'),
      JSON.stringify({
        version: 2,
        chats: {
          oc_split: { sessionId: 'session-old', createdAt: 1, updatedAt: 10 },
          'oc_split:u:ou_a': { sessionId: 'session-alice', createdAt: 2, updatedAt: 20 },
          'oc_split:th_9': { sessionId: 'session-topic', createdAt: 3, updatedAt: 30 },
          oc_plain: { sessionId: 'session-plain', createdAt: 4, updatedAt: 40 },
          'oc_plain:th_1': { sessionId: 'session-stale', createdAt: 5, updatedAt: 6 },
        },
        owners: {},
        archived: [],
        presets: {},
        groups: {},
      }),
    );

    const env = { DSH_HOME: isolated };
    const store = await openState({ log: silent, env });
    assert.equal(store.sessionFor('oc_split'), 'session-topic', 'the newest of the split conversations is kept');
    assert.equal(store.sessionFor('oc_split:u:ou_a'), undefined, 'and the dead keys are gone');
    assert.equal(store.sessionFor('oc_split:th_9'), undefined);
    assert.equal(store.sessionFor('oc_plain'), 'session-plain', 'a newer plain row beats an older suffixed one');

    // Idempotent, and written through: the next boot finds nothing left to fold.
    await store.dispose();
    const reopened = await openState({ log: silent, env });
    assert.equal(reopened.sessionFor('oc_split'), 'session-topic');
    assert.equal(reopened.sessionFor('oc_plain'), 'session-plain');
    await reopened.dispose();
    rmSync(isolated, { recursive: true, force: true });
  });

  await test('two live instances merge instead of overwriting each other', async () => {
    // A reload re-applies the plugin **in the same process**, so two stores can be alive over one file.
    // Writing the whole snapshot meant whichever rename landed last installed its own memory: an
    // ordinary write from the older instance (a title sync, an owner claim) erased every decision the
    // newer one had made — which is how a `/skills hide` the chat had confirmed, or a resolved tag id,
    // went missing from a state file nobody had touched. Each write now speaks only for the fields its
    // own instance changed.
    const { openState } = await import('../dist/shared/store.js');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const isolated = mkdtempSync(join(tmpdir(), 'dsh-feishu-merge-'));
    const env = { DSH_HOME: isolated };

    const older = await openState({ log: silent, env });
    await older.bind('oc_shared', 'session-before');
    const newer = await openState({ log: silent, env });

    // The newer instance records a decision, and the older one — which never saw it — writes a fact of
    // its own afterwards.
    await newer.setHiddenSkills(['lark-*']);
    await newer.setGroupTagId('tag_1');
    await older.setOwner('oc_other', 'ou_late');

    const onDisk = JSON.parse(readFileSync(join(isolated, 'feishu-channel', 'state.json'), 'utf8'));
    assert.deepEqual(onDisk.hiddenSkills, ['lark-*'], 'the newer decision survived');
    assert.equal(onDisk.groupTagId, 'tag_1', 'and so did the resolved tag id');
    assert.equal(onDisk.owners.oc_other, 'ou_late', 'while the older instance\u2019s own fact still landed');

    // And the other direction: a field the older instance owns is not resurrected by the newer one.
    await older.unbind('oc_shared');
    await newer.setGroupTagId('tag_2');
    const after = JSON.parse(readFileSync(join(isolated, 'feishu-channel', 'state.json'), 'utf8'));
    assert.equal(after.chats.oc_shared, undefined, 'the retirement stuck');
    assert.equal(after.groupTagId, 'tag_2', 'with the newer instance\u2019s own field updated alongside it');
    assert.deepEqual(after.hiddenSkills, ['lark-*'], 'and the newer decision still standing');
    await older.dispose();
    await newer.dispose();
    rmSync(isolated, { recursive: true, force: true });
  });

  await test('a v1 state file is upgraded in place, not discarded', async () => {
    // Bumping STATE_VERSION used to answer any mismatch with `emptyState()`. That is not a migration,
    // it is data loss: every chat binding, owner, archived id and mode would be gone the first time a
    // user upgraded the plugin. v1 -> v2 adds two tables and must move nothing else.
    const { openState, groupStateOf } = await import('../dist/shared/store.js');
    const { writeFile } = await import('node:fs/promises');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const file = join(home, 'feishu-channel', 'state.json');
    mkdirSync(join(home, 'feishu-channel'), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        chats: { oc_legacy: { sessionId: 'session-legacy', createdAt: 1, updatedAt: 2, title: '旧会话' } },
        owners: { oc_legacy: 'ou_legacy_owner' },
        archived: ['session-retired'],
        // The conversation-scope table: read by an older release, gone from the state now. An upgrade
        // must keep everything it still understands and drop this, without failing on the file.
        modes: { oc_legacy: 'per-user' },
        presets: { oc_legacy: 'minimal' },
      }),
    );

    const upgraded = await openState({ log: silent });
    assert.equal(upgraded.sessionFor('oc_legacy'), 'session-legacy', 'the binding survived the bump');
    assert.equal(upgraded.ownerOf('oc_legacy'), 'ou_legacy_owner', 'and so did the owner');
    assert.equal(upgraded.presetFor('oc_legacy'), 'minimal', 'and the next-conversation preset');
    assert.ok(upgraded.isArchived('session-retired'), 'and the archive set');
    assert.deepEqual(upgraded.groupFor('oc_legacy'), undefined, 'while the new table starts empty');
    assert.equal(upgraded.admins(), undefined, 'and the admin override is absent, not empty');
    await upgraded.dispose();

    // The derived group state reads that upgraded file correctly: a bound group, not a foreign one.
    const state = (await openState({ log: silent })).groupState('oc_legacy', 'group');
    assert.equal(state, 'bound', 'an upgraded binding is a bound group');
    assert.equal(groupStateOf({ chatType: 'p2p', chatId: 'oc_legacy', state: null }), 'p2p', 'a direct chat is direct');
  });

  await test('an unreadable future version still starts fresh, loudly', async () => {
    // The other half of the same rule: a version this build cannot interpret must be refused rather
    // than half-read, and it must say so — a silent fresh start looks like the plugin forgot everything.
    const { openState } = await import('../dist/shared/store.js');
    const { writeFile } = await import('node:fs/promises');
    const file = join(home, 'feishu-channel', 'state.json');
    await writeFile(file, JSON.stringify({ version: 99, chats: { oc_future: { sessionId: 'session-x' } } }));

    const warnings = [];
    const store = await openState({
      log: { info() {}, warn: (message, meta) => warnings.push({ message, meta }), error() {}, debug() {} },
    });
    assert.equal(store.sessionFor('oc_future'), undefined, 'the untrusted binding is not used');
    assert.ok(
      warnings.some((entry) => entry.message.includes('unsupported version') && entry.meta?.version === 99),
      'and the refusal is reported with the version that was found',
    );
    await store.dispose();
  });

  await test('group metadata and the admin override survive a reload', async () => {
    // The `groups` table is written by a live channel and read by the next boot, and the admin list is
    // the `/member` decision. Both are the same contract as `hiddenSkills`: a field the loader forgets
    // makes its writer a liar.
    const { openState } = await import('../dist/shared/store.js');
    const { writeFile } = await import('node:fs/promises');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const file = join(home, 'feishu-channel', 'state.json');
    await writeFile(file, JSON.stringify({ version: 2, chats: {}, owners: {} }));

    const store = await openState({ log: silent });
    await store.markGroup('oc_group', { pendingBindAt: 1_700_000_000_000, groupName: '修复登录', workspaceId: 'ws_1' });
    await store.markGroup('oc_group', {
      boundAt: 1_700_000_001_000,
      boundBy: 'ou_admin',
      editPermission: 'all_members',
    });
    await store.setAdmins(['ou_admin', 'ou_admin', ' ou_second ', '', 7]);
    await store.dispose();

    const reloaded = await openState({ log: silent });
    const record = reloaded.groupFor('oc_group');
    assert.equal(record.boundBy, 'ou_admin', 'the bind audit survived');
    assert.equal(record.groupName, '修复登录', 'the last known group name survived');
    assert.equal(record.workspaceId, 'ws_1', 'and the merge kept the earlier field');
    assert.equal(record.editPermission, 'all_members', 'and the observed edit permission');
    assert.deepEqual(reloaded.admins(), ['ou_admin', 'ou_second'], 'the admin list is trimmed and deduped');

    // `forgetGroup` is how a chat that turns out not to be ours is dropped, and `[]` is a decision.
    await reloaded.forgetGroup('oc_group');
    await reloaded.setAdmins([]);
    await reloaded.dispose();
    const third = await openState({ log: silent });
    assert.equal(third.groupFor('oc_group'), undefined, 'the record is gone');
    assert.deepEqual(third.admins(), [], 'an empty admin list is kept as a decision');
    await third.dispose();
  });

  await test('a temporary administrator survives a reload, scoped to its own chat', async () => {
    // The same contract as `admins` above, one field over: the loader is a whitelist, so a table it was
    // not taught is a table its writer's grant vanishes from on the next boot. The **scope** is the
    // second half — a grant is keyed by the chat, not by the installation.
    const { openState } = await import('../dist/shared/store.js');
    const { writeFile } = await import('node:fs/promises');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    // A clean file, so this case asserts about its own writes and not the leftover `admins: []` the
    // case above deliberately kept.
    const file = join(home, 'feishu-channel', 'state.json');
    await writeFile(file, JSON.stringify({ version: 2, chats: {}, owners: {} }));

    const store = await openState({ log: silent });
    await store.addTempAdmin('oc_a', 'ou_x');
    await store.addTempAdmin('oc_b', 'ou_y');
    await store.addTempAdmin('oc_a', 'ou_x');
    await store.dispose();

    const reloaded = await openState({ log: silent });
    assert.deepEqual(reloaded.tempAdmins('oc_a'), ['ou_x'], 'the grant survived, deduped');
    assert.deepEqual(reloaded.tempAdmins('oc_b'), ['ou_y'], 'and stayed in its own chat');
    assert.deepEqual(reloaded.tempAdmins('oc_c'), [], 'a chat nobody vouched for has none');
    assert.equal(reloaded.admins(), undefined, 'the installation-wide list was never written');
    // A detached group drops its grant: this is the store side of `GroupManager.detach`, and the other
    // chat has to be untouched by it.
    await reloaded.clearTempAdmins('oc_b');
    assert.deepEqual(reloaded.tempAdmins('oc_b'), [], 'a detached chat takes its grants with it');
    assert.deepEqual(reloaded.tempAdmins('oc_a'), ['ou_x'], 'and only its own');
    await reloaded.removeTempAdmin('oc_a', 'ou_x');
    await reloaded.dispose();

    const third = await openState({ log: silent });
    assert.deepEqual(third.tempAdmins('oc_a'), [], 'an emptied table leaves no row behind');
    await third.dispose();
  });

  await test('every field the group record documents survives a reload', async () => {
    // **The whitelist bug, guarded instead of re-fixed.** `normalizeGroups` rebuilds each record from
    // the fields it knows, so a writer whose field the loader has not been taught is a writer whose
    // fact disappears on the next boot. This walks the `GroupRecord` typedef and asserts the loader
    // keeps **every** documented field, so the next omission fails here rather than in Feishu.
    const { openState } = await import('../dist/shared/store.js');
    const { readFileSync: read, writeFileSync: write } = await import('node:fs');
    const source = read(new URL('../dist/shared/store.js', import.meta.url), 'utf8');
    const block = source.slice(source.indexOf('@typedef {object} GroupRecord'), source.indexOf('/** @returns {ChannelState} */'));
    const documented = [...block.matchAll(/@property \{([^}]+)\} \[?(\w+)\]?/g)].map(([, type, name]) => ({ type, name }));
    assert.ok(documented.length >= 15, `the typedef was parsed: ${documented.length} fields`);

    const sample = (type) => {
      if (type.includes('number')) return 1_700_000_000_000;
      if (type.includes('boolean')) return true;
      // An id list (`string[]`): the loader rebuilds these from their elements, so a plain string would
      // be dropped for the right reason and hide a field whose array handling is the thing to check.
      if (type.includes('[]')) return ['value'];
      // A string field, including the enum-shaped ones (`'chat'|'thread'`) whose validator only trims.
      const first = type.match(/'([^']+)'/);
      return first ? first[1] : 'value';
    };
    const record = Object.fromEntries(documented.map(({ type, name }) => [name, sample(type)]));
    const isolated = mkdtempSync(join(tmpdir(), 'dsh-feishu-record-'));
    mkdirSync(join(isolated, 'feishu-channel'), { recursive: true });
    write(join(isolated, 'feishu-channel', 'state.json'), JSON.stringify({
      version: 2,
      chats: { oc_doc: { sessionId: 'session-doc', createdAt: 1, updatedAt: 2 } },
      owners: {},
      archived: [],
      presets: {},
      groups: { oc_doc: record },
    }));

    const store = await openState({ log: { info() {}, warn() {}, error() {}, debug() {} }, env: { DSH_HOME: isolated } });
    const kept = store.groupFor('oc_doc') ?? {};
    const dropped = documented.map(({ name }) => name).filter((name) => kept[name] === undefined);
    assert.deepEqual(dropped, [], `the loader dropped documented field(s): ${dropped.join(', ')}`);
    await store.dispose();
    rmSync(isolated, { recursive: true, force: true });
  });

  await test('desktop and Web sessions do not register automatic Feishu group provisioning', () => {
    assert.equal(
      ctx.listeners.has('session/created'),
      false,
      'session groups are created explicitly through /new or /group',
    );
  });

  await test('a write that fails leaves no temp file, and does not fail the caller', async () => {
    // The temp file is renamed into place; anything that throws in between — a full volume, a permission
    // revoked a second ago — used to leave `state.json.tmp` beside the real file for good. The failure is
    // reproduced by making the destination a directory, which `rename` refuses.
    const { writeAtomically } = await import('../dist/shared/atomic-write.js');
    const dir = join(home, 'atomic-write');
    const target = join(dir, 'record.json');
    mkdirSync(target, { recursive: true });

    let reported = false;
    try {
      await writeAtomically(target, '{}\n', 'token-a');
    } catch {
      reported = true;
    }
    assert.ok(reported, 'the failure is reported rather than swallowed');
    assert.ok(
      !readdirSync(dir).some((name) => name.endsWith('.tmp')),
      `and the temp file is gone: ${readdirSync(dir).join(',')}`,
    );

    // The happy path lands, and takes its temp file with it.
    const ok = join(dir, 'ok.json');
    await writeAtomically(ok, '{"a":1}\n', 'token-b');
    assert.equal(readFileSync(ok, 'utf8'), '{"a":1}\n');
    assert.ok(!readdirSync(dir).some((name) => name.endsWith('.tmp')), 'nothing is left behind on success');
  });

  await test('a disposed live record takes no further writes', async () => {
    // A `record` that lands after dispose re-armed the one-second coalescing timer, whose write then
    // rewrote the file from a disposed instance — the same-process clobber the store's per-instance temp
    // name exists to stop, and the reason diagnostics already had this flag.
    const { openLiveCards } = await import('../dist/channels/feishu/bridge/reply/live.js');
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const dir = join(home, 'live-cards');
    mkdirSync(dir, { recursive: true });
    const live = await openLiveCards({ dir, log: silent });
    live.record({ conversationKey: 'oc_1', cardId: 'card_1', at: Date.now() });
    await live.dispose();
    assert.equal(live.count(), 1, 'what was recorded before the dispose is kept');

    live.record({ conversationKey: 'oc_2', cardId: 'card_2', at: Date.now() });
    assert.equal(live.count(), 1, 'and a late record is refused rather than re-arming a write');
    live.forget('oc_1');
    assert.equal(live.count(), 1, 'as is a late forget');
  });
}

// ── config coercion ────────────────────────────────────────────────────────────────

await test('volatile references are unwrapped, not mistaken for objects', () => {
  const ref = (value) => ({ get: () => value, [Symbol.for('cosmokit.volatile.write')]: () => {} });
  const config = resolveConfig({
    appId: ref('cli_x'),
    streaming: ref(false),
    hitlTimeoutMs: ref(60_000),
    allowChats: ref(['oc_a']),
  });
  assert.equal(config.appId, 'cli_x');
  assert.equal(config.streaming, false);
  assert.equal(config.hitlTimeoutMs, 60_000);
  assert.deepEqual(config.allowChats, ['oc_a']);
  assert.deepEqual(config.problems, []);
});

// ── scan-to-bind ───────────────────────────────────────────────────────────────────

await test('resolveBase prefers the configured base and flags an unroutable origin', () => {
  assert.deepEqual(resolveBase('https://ai.example.com/', 'http://127.0.0.1:1'), {
    base: 'https://ai.example.com',
    reachable: true,
    reason: undefined,
  });
  const loopback = resolveBase('', 'http://127.0.0.1:19387');
  assert.equal(loopback.reachable, false);
  assert.equal(loopback.reason, 'loopback');
  assert.equal(loopback.base, 'http://127.0.0.1:19387');
  assert.equal(resolveBase('', undefined).reason, 'missing');
  assert.equal(resolveBase('nonsense', undefined).reason, 'invalid');
});

await test('a publicly reachable base produces a QR small enough to scan', () => {
  const session = new BindSession({
    getConfig: () => ({ domain: 'feishu', publicBaseUrl: 'https://ai.example.com' }),
    settings: { mutate: () => Promise.resolve() },
    namespace: 'channel-feishu',
    log: quietLog,
    register: () => new Promise(() => {}),
  });
  const snapshot = session.start('http://127.0.0.1:1');
  assert.equal(snapshot.state, 'waiting');
  assert.equal(snapshot.reachable, true);
  assert.ok(
    snapshot.shortUrl.startsWith('https://ai.example.com/feishu-channel/bind/qr/'),
    `unexpected short url ${snapshot.shortUrl}`,
  );
  // The whole point of the short link: version 4-M holds 62 bytes, so it stays an easy scan.
  assert.ok(snapshot.shortUrl.length <= 62, `short url is ${snapshot.shortUrl.length} bytes`);
  assert.ok(snapshot.qr?.startsWith('data:image/svg+xml;base64,'), 'a QR must be offered');
  session.dispose();
});

await test('a loopback base offers no QR and says why', () => {
  const session = new BindSession({
    getConfig: () => ({ domain: 'feishu', publicBaseUrl: '' }),
    settings: { mutate: () => Promise.resolve() },
    namespace: 'channel-feishu',
    log: quietLog,
    register: () => new Promise(() => {}),
  });
  const snapshot = session.start('http://127.0.0.1:19387');
  assert.equal(snapshot.reachable, false);
  assert.equal(snapshot.unreachableReason, 'loopback');
  assert.equal(snapshot.qr, undefined, 'a phone cannot reach loopback, so no QR may be shown');
  session.dispose();
});

await test('a completed bind writes both credentials and keeps the secret off the status', async () => {
  const writes = [];
  let flow;
  const session = new BindSession({
    getConfig: () => ({ domain: 'feishu', publicBaseUrl: 'https://ai.example.com' }),
    settings: {
      mutate: (namespace, ops) => {
        writes.push({ namespace, ops });
        return Promise.resolve();
      },
    },
    namespace: 'channel-feishu',
    log: quietLog,
    register: (options) => {
      flow = options;
      return new Promise((resolve) => {
        flow.settle = resolve;
      });
    },
  });

  session.start('http://127.0.0.1:1');
  assert.equal(
    flow.createOnly,
    undefined,
    'default bind omits createOnly so the Feishu page lets the user either pick an existing bot or create a new one',
  );
  flow.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?addons=AAAA', expireIn: 600 });
  assert.equal(session.snapshot().url, 'https://open.feishu.cn/page/launcher?addons=AAAA');
  assert.equal(session.hop(session.token), 'https://open.feishu.cn/page/launcher?addons=AAAA');
  assert.equal(session.hop('someone-elses-token'), undefined, 'only the live token may be hopped');

  flow.settle({ client_id: 'cli_new', client_secret: 'super-secret' });
  await sleep(5);

  assert.equal(session.snapshot().state, 'done');
  assert.deepEqual(writes, [
    {
      namespace: 'channel-feishu',
      ops: [
        { op: 'set', path: ['appId'], value: 'cli_new' },
        { op: 'set', path: ['appSecret'], value: 'super-secret' },
      ],
    },
  ]);
  assert.ok(
    !JSON.stringify(session.snapshot()).includes('super-secret'),
    'the page-facing status must never carry the secret',
  );
  // 「重新开始」 after a finished bind is a new attempt, not the old result again.
  assert.equal(session.start('http://127.0.0.1:1').state, 'waiting');
  // When user_info.open_id is returned by Feishu, it is automatically added to defaultMembers & boundOwnerOpenId
  flow.settle({
    client_id: 'cli_owner',
    client_secret: 'sec-2',
    user_info: { open_id: 'ou_admin_owner', tenant_brand: 'feishu' },
  });
  await sleep(5);
  assert.equal(session.snapshot().ownerOpenId, 'ou_admin_owner');
  assert.deepEqual(writes[1], {
    namespace: 'channel-feishu',
    ops: [
      { op: 'set', path: ['appId'], value: 'cli_owner' },
      { op: 'set', path: ['appSecret'], value: 'sec-2' },
      { op: 'set', path: ['defaultMembers'], value: ['ou_admin_owner'] },
      { op: 'set', path: ['boundOwnerOpenId'], value: 'ou_admin_owner' },
    ],
  });
  session.dispose();
});

await test('a cancelled or failed flow reports it instead of hanging', async () => {
  const cancelled = new BindSession({
    getConfig: () => ({ domain: 'feishu', publicBaseUrl: '' }),
    settings: { mutate: () => Promise.resolve() },
    namespace: 'channel-feishu',
    log: quietLog,
    register: () => new Promise(() => {}),
  });
  cancelled.start('http://127.0.0.1:1');
  assert.equal(cancelled.cancel().state, 'cancelled');

  const failed = new BindSession({
    getConfig: () => ({ domain: 'feishu', publicBaseUrl: '' }),
    settings: { mutate: () => Promise.resolve() },
    namespace: 'channel-feishu',
    log: quietLog,
    register: () => Promise.reject(Object.assign(new Error('denied'), { code: 'access_denied' })),
  });
  failed.start('http://127.0.0.1:1');
  await sleep(5);
  const snapshot = failed.snapshot();
  assert.equal(snapshot.state, 'error');
  assert.equal(snapshot.error.code, 'access_denied');

  // Enterprise Windows TLS certificate error (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`) auto-retries with TLS fallback
  const prevTlsEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    let registerCalls = 0;
    const tlsRecovered = new BindSession({
      getConfig: () => ({ domain: 'feishu', publicBaseUrl: '' }),
      settings: { mutate: () => Promise.resolve() },
      namespace: 'channel-feishu',
      log: quietLog,
      register: (opts) => {
        registerCalls += 1;
        if (registerCalls === 1) {
          return Promise.reject(
            Object.assign(
              new Error(
                'unable to verify the first certificate; if the root CA is installed locally, try running Node.js with --use-system-ca',
              ),
              { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' },
            ),
          );
        }
        opts.onQRCodeReady?.({ url: 'https://accounts.feishu.cn/qr', expireIn: 300 });
        return Promise.resolve({ client_id: 'cli_tls_ok', client_secret: 'sec_tls_ok' });
      },
    });
    tlsRecovered.start('http://127.0.0.1:1');
    await sleep(10);
    const tlsSnap = tlsRecovered.snapshot();
    assert.equal(registerCalls, 2, 'automatically retried registerApp after UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0', 'enabled relaxed TLS fallback');
    assert.equal(tlsSnap.state, 'done');
    assert.equal(tlsSnap.appId, 'cli_tls_ok');
    tlsRecovered.dispose();
  } finally {
    if (prevTlsEnv === undefined) {
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    } else {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsEnv;
    }
  }
});

await test('a settings write failure surfaces as an error rather than a false success', async () => {
  let flow;
  const session = new BindSession({
    getConfig: () => ({ domain: 'feishu', publicBaseUrl: '' }),
    settings: { mutate: () => Promise.reject(new Error('settings/rejected')) },
    namespace: 'channel-feishu',
    log: quietLog,
    register: (options) => {
      flow = options;
      return Promise.resolve({ client_id: 'cli_x', client_secret: 's' });
    },
  });
  session.start('http://127.0.0.1:1');
  await sleep(5);
  const snapshot = session.snapshot();
  assert.equal(snapshot.state, 'error');
  assert.equal(snapshot.error.code, 'write-failed');
  assert.ok(flow, 'the flow must have been started');
});

await test('apply registers the bind routes when a web carrier is present', async () => {
  const ctx = createStubContext({ withSettings: true });
  apply(ctx, {});
  // `apply` is async and awaits the state file before it injects, so registrations land some time
  // after the call returns — in the real Harness they land whenever the services appear. Waiting a
  // fixed 25 ms failed on slow CI machines; wait for the routes instead, up to a bound.
  for (let waited = 0; ctx.routes.length < 4 && waited < 5_000; waited += 25) await sleep(25);
  const paths = ctx.routes.map((route) => `${route.kind} ${route.path}`);
  assert.deepEqual(paths, [
    `exact ${BIND_PATH}/start`,
    `exact ${BIND_PATH}/status`,
    `exact ${BIND_PATH}/cancel`,
    `prefix ${BIND_PATH}/qr`,
  ]);

  // The hop route is the one path a phone hits, so it must answer without a session.
  const hop = ctx.routes.find((route) => route.path === `${BIND_PATH}/qr`);
  const response = {
    headersSent: false,
    status: undefined,
    body: undefined,
    writeHead(status) {
      this.status = status;
      this.headersSent = true;
    },
    end(body) {
      this.body = body;
    },
  };
  await hop.handler({ url: `${BIND_PATH}/qr/stale-token`, headers: {} }, response);
  assert.equal(response.status, 410, 'an unknown token must not be forwarded anywhere');
  assert.ok(response.body.includes('链接已失效'));
  assert.ok(!response.body.includes('location.replace'), 'and it stays on screen instead of going blank');

  // The routes are unauthenticated, so another site in the user's browser must not drive them.
  const start = ctx.routes.find((route) => route.path === `${BIND_PATH}/start`);
  const call = async (req) => {
    const res = { ...response, headersSent: false, status: undefined, setHeader() {} };
    await start.handler({ url: `${BIND_PATH}/start`, ...req }, res);
    return res.status;
  };
  assert.equal(await call({ method: 'GET', headers: {} }), 405, 'a start is a POST');
  assert.equal(
    await call({ method: 'POST', headers: { host: 'localhost:1', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } }),
    403,
    'from another site it is refused',
  );

  for (const dispose of ctx.disposers) await dispose();
  assert.deepEqual(ctx.routes, [], 'disposal must release every route');
});

await test('a carrier that refuses the routes does not take the channel down', async () => {
  const ctx = createStubContext({ withSettings: true });
  // The registry throws instead of registering, as it does on a route collision.
  ctx.flags.throwOnRoute = true;
  await apply(ctx, {});
  await sleep(20);
  assert.deepEqual(ctx.routes, [], 'no routes when the carrier refuses');
  // The channel wiring must still be intact: this is the whole point of the guard.
  for (const name of expectedListeners) {
    assert.ok(ctx.listeners.has(name), `${name} must still be registered`);
  }
  for (const dispose of ctx.disposers) await dispose();
});

// ── the OpenAPI client ──────────────────────────────────────────────────────────────

await test('one tenant token is minted however many callers ask at once', async () => {
  // At startup the panel sync, a card image upload and an image download can all need a token before
  // one exists. Each used to mint its own — three round trips to compute one value, racing to
  // overwrite each other's cache entry.
  const { FeishuOpenApi } = await import('../dist/channels/feishu/client/open-api/index.js');
  let mints = 0;
  const client = new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_x', appSecret: 'secret', domain: 'feishu' }),
    log: { debug() {}, warn() {}, info() {} },
    fetchImpl: async () => {
      mints += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ok: true, json: async () => ({ code: 0, tenant_access_token: `t${mints}`, expire: 7_200 }) };
    },
  });
  const tokens = await Promise.all([client.token(), client.token(), client.token()]);
  assert.equal(mints, 1, 'one exchange');
  assert.deepEqual(tokens, ['t1', 't1', 't1'], 'and every caller got it');
  await client.token();
  assert.equal(mints, 1, 'the cache serves later calls');
});

await test('self-updater, pending update card persistence, and /update card & permission sync work end to end', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const {
    checkForUpdate,
    savePendingUpdateCard,
    consumePendingUpdateCard,
  } = await import('../dist/gateway/updater.js');
  const { createPermissionSyncLink } = await import('../dist/channels/feishu/bind/session.js');
  const { updateCard, welcomeCard } = await import('../dist/channels/feishu/cards/index.js');

  // Verify checkForUpdate detects commit change even when semver version is unchanged
  const check = await checkForUpdate({
    releaseBaseUrl: 'https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release',
    fetchImpl: async () =>
      /** @type {any} */ ({
        ok: true,
        status: 200,
        json: async () => ({
          version: '0.13.0',
          commit: 'deadbee',
          buildId: '0.13.0+deadbee',
          sha256: 'abc123456',
          notes: 'feat: auto release test',
        }),
      }),
  });
  assert.equal(check.ok, true);
  assert.equal(check.hasUpdate, true, 'detects new commit even with same version');
  assert.equal(check.latestBuildId, '0.13.0+deadbee');

  // Verify pending update card persistence & consumption
  const stateDir = mkdtempSync(join(tmpdir(), 'feishu-upd-test-'));
  try {
    await savePendingUpdateCard(stateDir, {
      messageId: 'om_upd_1',
      chatId: 'oc_1',
      fromBuildId: '0.13.0+1111111',
      toBuildId: '0.13.0+deadbee',
      notes: 'feat: auto release test',
    });
    const consumed = await consumePendingUpdateCard(stateDir);
    assert.equal(consumed?.messageId, 'om_upd_1');
    assert.equal(await consumePendingUpdateCard(stateDir), null, 'consumed once and removed');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }

  // Verify createPermissionSyncLink passes existing appId and full DEFAULT_ADDONS (scopes + 6 events)
  let capturedOpts;
  const linkRes = await createPermissionSyncLink({
    config: { appId: 'cli_existing', domain: 'feishu' },
    log: quietLog,
    register: (opts) => {
      capturedOpts = opts;
      opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?sync=1', expireIn: 300 });
      return new Promise(() => {});
    },
  });
  assert.equal(linkRes.url, 'https://open.feishu.cn/page/launcher?sync=1');
  assert.equal(capturedOpts.appId, 'cli_existing');
  assert.equal(capturedOpts.createOnly, undefined, 'incremental permission sync omits createOnly');
  assert.ok(!capturedOpts.addons.scopes.tenant.includes('im:tag:write'), 'omits approval-gated chat tag scope by default');
  assert.ok(!capturedOpts.addons.scopes.tenant.includes('im:biz_entity_tag_relation:write'), 'omits approval-gated tag binding scope by default');
  assert.ok(capturedOpts.addons.scopes.tenant.includes('im:datasync.feed_card.time_sensitive:write'), 'includes feed card time-sensitive write scope');
  assert.ok(capturedOpts.addons.scopes.tenant.includes('im:message.group_msg'), 'includes group all-messages scope');
  assert.ok(capturedOpts.addons.scopes.tenant.includes('im:chat.top_notice:write_only'), 'includes top notice scope');
  assert.ok(capturedOpts.addons.scopes.tenant.includes('application:bot.menu:write'), 'includes application:bot.menu:write scope for bot custom menu');
  assert.ok(!capturedOpts.addons.scopes.tenant.includes('application:application:patch'), 'omits approval-gated application:application:patch scope by default');
  assert.equal(capturedOpts.addons.events.items.tenant.length, 8, 'declares all 8 Feishu events including message recall and bot custom menu');
  assert.ok(capturedOpts.addons.events.items.tenant.includes('im.message.recalled_v1'), 'declares im.message.recalled_v1 event');
  assert.ok(capturedOpts.addons.events.items.tenant.includes('application.bot.menu_v6'), 'declares application.bot.menu_v6 bot custom menu event');

  // Verify ensureGatewayCredentials supports binding an existing bot via direct credentials or targeted existingAppId scan
  const { ensureGatewayCredentials } = await import('../dist/gateway/bootstrap.js');
  const bindTmpDir = mkdtempSync(join(tmpdir(), 'feishu-bind-existing-test-'));
  try {
    const cfgPath = join(bindTmpDir, 'gateway-config.json');
    const directCfg = await ensureGatewayCredentials({
      configPath: cfgPath,
      existingAppId: 'cli_existing_direct',
      existingAppSecret: 'sec_existing_direct',
      log: quietLog,
      autoOpenBrowser: false,
    });
    assert.equal(directCfg.appId, 'cli_existing_direct');
    assert.equal(directCfg.appSecret, 'sec_existing_direct');

    let scanTargetOpts;
    const scanCfg = await ensureGatewayCredentials({
      configPath: cfgPath,
      existingAppId: 'cli_existing_scan',
      log: quietLog,
      autoOpenBrowser: false,
      register: (opts) => {
        scanTargetOpts = opts;
        opts.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?appId=cli_existing_scan', expireIn: 300 });
        return Promise.resolve({
          client_id: 'cli_existing_scan',
          client_secret: 'sec_from_feishu_scan',
          user_info: { open_id: 'ou_existing_owner', tenant_brand: 'feishu' },
        });
      },
    });
    assert.equal(scanTargetOpts.appId, 'cli_existing_scan', 'passes existingAppId to Feishu registerApp');
    assert.equal(scanTargetOpts.createOnly, undefined, 'does not restrict to createOnly');
    assert.equal(scanCfg.appId, 'cli_existing_scan');
    assert.equal(scanCfg.appSecret, 'sec_from_feishu_scan');
  } finally {
    rmSync(bindTmpDir, { recursive: true, force: true });
  }

  // Verify updateCard and welcomeCard render valid CardKit v2 JSON
  const uCard = updateCard({ ...check, permUrl: linkRes.url });
  assert.equal(uCard.schema, '2.0');
  const wCard = welcomeCard({
    version: '0.13.0+deadbee',
    defaultEngine: 'dsh',
    defaultWorkspace: '/tmp',
    engines: { dsh: { label: 'DeepSeek Harness', online: true, version: '1.0' } },
  });
  assert.equal(wCard.schema, '2.0');
  const wCardJson = JSON.stringify(wCard);
  assert.ok(wCardJson.includes('全功能详细使用指南'), 'welcomeCard includes comprehensive usage guide');
});

await test('DSH and Cursor model selection, ACP session id mapping, and custom provider tabs stay consistent', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DshEngine } = await import('../dist/engines/dsh/index.js');
  const { CursorEngine } = await import('../dist/engines/cursor/index.js');
  const { modelPickerCard } = await import('../dist/channels/feishu/cards/index.js');

  const stateDir = mkdtempSync(join(tmpdir(), 'feishu-dsh-model-test-'));
  try {
    const streamed = [];
    const titleEvents = [];
    const dsh = new DshEngine({
      stateDir,
      env: { ...process.env, DSH_DISABLE_DESKTOP_BRIDGE: '1' },
      emitStream: (evt) => streamed.push(evt),
      emitSessionEvent: (_session, event) => titleEvents.push(event),
    });
    await dsh.ensureLoaded();

    // 1. Public sessionId vs internal acpSessionId mapping during ACP streaming
    const pubSid = 'session-11111111-2222-3333-4444-555555555555';
    const internalAcpSid = '99999999-8888-7777-6666-555555555555';
    dsh.sessions.set(pubSid, {
      sessionId: pubSid,
      acpSessionId: internalAcpSid,
      cwd: '/tmp',
      title: '新会话',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      events: [
        {
          type: 'request/context',
          data: { provider: 'deepseek-official', model: 'deepseek-flash', contextWindow: 128000 },
        },
      ],
    });
    dsh.activeTurns.set(pubSid, {
      turnId: 'turn-1',
      step: 1,
      attemptId: 'att-1',
      fullText: '',
      stepText: '',
      hadToolCalls: false,
    });

    assert.equal(dsh.resolvePublicSessionId(internalAcpSid), pubSid, 'maps fallback acpSessionId back to public sessionId');
    assert.equal(
      dsh.resolvePublicSessionId('11111111-2222-3333-4444-555555555555'),
      pubSid,
      'maps stripped UUID back to session-prefixed public sessionId',
    );

    dsh.handleAcpSessionUpdate({
      sessionId: internalAcpSid,
      update: { sessionUpdate: 'session_info_update', title: '模型生成的 DSH 标题' },
    });
    assert.equal(dsh.sessions.get(pubSid).title, '模型生成的 DSH 标题');
    assert.ok(titleEvents.some((event) => event.type === 'session/title' && event.data?.source === 'model'));

    // 1a-bis. DSH Cordis bridge `dsh/session_event` (`session/title`): fallback -> provider model title upgrade
    const lazyDshSid = 'dsh-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const realDshAcpSid = 'ffffffff-1111-2222-3333-444444444444';
    dsh.sessions.set(lazyDshSid, {
      sessionId: lazyDshSid,
      acpSessionId: realDshAcpSid,
      cwd: '/tmp',
      title: '新对话',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      events: [],
    });
    dsh.handleDshSessionEvent({
      sessionId: realDshAcpSid,
      cwd: '/tmp',
      event: {
        type: 'session/title',
        seq: 10,
        data: { title: '你好呀 <system-reminder> 飞书渠道 </system-reminder>', source: { kind: 'fallback' } },
      },
    });
    assert.equal(dsh.sessions.get(lazyDshSid).title, '你好呀', 'DSH fallback title strips system-reminder and maps acpSessionId -> dsh- sessionId');
    assert.equal(dsh.sessions.get(lazyDshSid).titleSource, 'fallback');
    dsh.handleDshSessionEvent({
      sessionId: realDshAcpSid,
      cwd: '/tmp',
      event: {
        type: 'session/title',
        seq: 11,
        data: { title: '简短问候交流', source: { kind: 'provider', provider: 'session-title-first-prompt-llm' } },
      },
    });
    assert.equal(dsh.sessions.get(lazyDshSid).title, '简短问候交流', 'DSH LLM title provider upgrades earlier fallback title');
    assert.equal(dsh.sessions.get(lazyDshSid).titleSource, 'model');

    dsh.handleAcpSessionUpdate({
      sessionId: internalAcpSid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hello from ACP' },
      },
    });
    assert.equal(dsh.activeTurns.get(pubSid).fullText, 'Hello from ACP');
    assert.equal(streamed.length, 1);
    assert.equal(streamed[0].agent.id, pubSid);

    // 1b. Real-time dsh/assistant_stream deltas stream immediately and deduplicate against step-end ACP chunks
    streamed.length = 0;
    dsh.activeTurns.set(pubSid, {
      turnId: 'turn-2',
      step: 1,
      attemptId: 'att-init',
      fullText: '',
      stepText: '',
      hadToolCalls: false,
    });
    dsh.handleDshAssistantStream({
      sessionId: internalAcpSid,
      frame: { type: 'start', attemptId: 'att-live-1', turn: 3, step: 1 },
    });
    dsh.handleDshAssistantStream({
      sessionId: internalAcpSid,
      frame: { type: 'chunk', attemptId: 'att-live-1', turn: 3, step: 1, chunk: { type: 'reasoning-delta', text: '思考中' } },
    });
    dsh.handleDshAssistantStream({
      sessionId: internalAcpSid,
      frame: { type: 'chunk', attemptId: 'att-live-1', turn: 3, step: 1, chunk: { type: 'text-delta', text: '实时' } },
    });
    dsh.handleDshAssistantStream({
      sessionId: internalAcpSid,
      frame: { type: 'chunk', attemptId: 'att-live-1', turn: 3, step: 1, chunk: { type: 'text-delta', text: '流式输出' } },
    });
    assert.equal(dsh.activeTurns.get(pubSid).fullText, '实时流式输出');
    assert.equal(streamed.length, 4, 'start + reasoning-delta + 2 text-delta frames emitted in real time');

    // Step-end committed assistantUpdates from @deepseek-ai/dsh-acp must be deduplicated
    dsh.handleAcpSessionUpdate({
      sessionId: internalAcpSid,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: '思考中' },
      },
    });
    dsh.handleAcpSessionUpdate({
      sessionId: internalAcpSid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '实时流式输出' },
      },
    });
    assert.equal(dsh.activeTurns.get(pubSid).fullText, '实时流式输出', 'no duplicate text appended on step-end chunk');
    assert.equal(streamed.length, 4, 'no duplicate stream frames emitted on step-end chunk');

    // 2. Switching model is not overwritten by historical request/context or control projection lastUsed
    await dsh.selectModel({ sessionId: pubSid, provider: 'opencode-go', model: 'kimi-k2.5' });
    dsh.handleDesktopMuxItem('control', {
      type: 'projection',
      sessionId: pubSid,
      projections: {
        modelSelection: {
          lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' },
          next: { provider: 'opencode-go', model: 'kimi-k2.5' },
        },
      },
    });
    const dshObs = await dsh.observeSession(pubSid);
    assert.deepEqual(dshObs.projections.values.modelSelection.next, {
      provider: 'opencode-go',
      model: 'kimi-k2.5',
    });
    const lastDshCtx = dshObs.events.filter((e) => e.type === 'request/context').at(-1);
    assert.equal(lastDshCtx.data.provider, 'opencode-go');
    assert.equal(lastDshCtx.data.model, 'kimi-k2.5');

    // 3. CursorEngine observeSession places current model after historical request/context
    const cursor = new CursorEngine({
      stateDir,
      emitSessionEvent: (_session, event) => titleEvents.push(event),
    });
    await cursor.ensureLoaded();
    const curSid = 'cursor:test-session-1';
    cursor.sessions.set(curSid, {
      sessionId: curSid,
      cwd: '/tmp',
      title: 'Cursor 会话',
      provider: 'cursor',
      model: 'claude-4.5-sonnet',
      events: [
        {
          type: 'request/context',
          data: { provider: 'cursor', model: 'auto', contextWindow: 200000 },
        },
      ],
    });
    cursor.handleAcpSessionUpdate({
      sessionId: curSid,
      update: { sessionUpdate: 'session_info_update', title: '模型生成的 Cursor 标题' },
    });
    assert.equal(cursor.sessions.get(curSid).title, '模型生成的 Cursor 标题');
    assert.ok(
      titleEvents.some(
        (event) => event.type === 'session/title' && event.data?.title === '模型生成的 Cursor 标题' && event.data?.source === 'model',
      ),
    );
    await cursor.selectModel({ sessionId: curSid, provider: 'cursor', model: 'gpt-5.4-high' });
    const curObs = await cursor.observeSession(curSid);
    assert.equal(curObs.projections.values.modelSelection.next.model, 'gpt-5.4-high');
    const lastCurCtx = curObs.events.filter((e) => e.type === 'request/context').at(-1);
    assert.equal(lastCurCtx.data.model, 'gpt-5.4-high');

    // 4. modelPickerCard renders vendor tabs for custom providers and dynamic ACP reasoning effort selector
    const { modelTailElements } = await import('../dist/channels/feishu/cards/stream/index.js');
    const { resolveEffortForModel } = await import('../dist/channels/feishu/cards/picker/model.js');
    const {
      applyCursorEffortToModelId,
      extractCursorReasoningFromConfigOptions,
      inferCursorModelReasoning,
    } = await import('../dist/engines/cursor/index.js');

    // Dual thought_level options (thinking boolean + effort levels) select multi-level effort as primary
    const opusDynamic = extractCursorReasoningFromConfigOptions([
      {
        id: 'thinking',
        category: 'thought_level',
        currentValue: 'true',
        options: [
          { value: 'false', name: 'Off' },
          { value: 'true', name: 'On' },
        ],
      },
      {
        id: 'effort',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
          { value: 'max', name: 'Max' },
        ],
      },
    ]);
    assert.equal(opusDynamic?.paramId, 'effort');
    assert.equal(opusDynamic?.thinkingParamId, 'thinking');
    assert.equal(opusDynamic?.currentEffort, 'medium');
    assert.equal(opusDynamic?.defaultEffort, 'high');
    assert.ok(opusDynamic?.efforts?.some((e) => e.id === 'xhigh' && e.name === '超高'));
    assert.ok(opusDynamic?.efforts?.some((e) => e.id === 'max' && e.name === '最高'));

    // Models without thought_level configOptions return undefined (never fabricated)
    assert.equal(
      extractCursorReasoningFromConfigOptions([{ id: 'fast', category: 'model_config', options: [{ value: 'true' }] }]),
      undefined,
    );
    assert.equal(inferCursorModelReasoning('gemini-3.1-pro'), undefined);

    // Exact wire id preservation (e.g. extra-high vs xhigh)
    const gpt54Dynamic = extractCursorReasoningFromConfigOptions([
      {
        id: 'reasoning',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'none', name: 'None' },
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'extra-high', name: 'Extra High' },
        ],
      },
    ]);
    assert.equal(
      resolveEffortForModel({ id: 'gpt-5.4', reasoning: gpt54Dynamic }, '超高').effortId,
      'extra-high',
    );
    assert.equal(
      resolveEffortForModel({ id: 'composer-2.5' }, 'high').supported,
      false,
    );

    assert.equal(
      applyCursorEffortToModelId('claude-opus-5-5[context=300k,effort=medium,fast=false]', 'high'),
      'claude-opus-5-5[context=300k,effort=high,fast=false]',
    );
    await dsh.selectModel({ sessionId: pubSid, provider: 'opencode-go', model: 'kimi-k2.5', reasoningEffort: 'high' });
    const dshObsWithEffort = await dsh.observeSession(pubSid);
    assert.equal(dshObsWithEffort.projections.values.modelSelection.next.reasoningEffort, 'high');

    const card = modelPickerCard({
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek V3',
          provider: 'deepseek-official',
          providerName: 'DeepSeek',
          reasoning: {
            defaultEffort: 'high',
            efforts: [
              { id: 'off', name: '关' },
              { id: 'low', name: '低' },
              { id: 'high', name: '高' },
              { id: 'max', name: '最高' },
            ],
          },
        },
        { id: 'kimi-k2.5', name: 'Kimi K2.5', provider: 'opencode-go', providerName: 'OpenCode Go' },
      ],
      current: 'deepseek-chat',
      currentEffort: 'high',
      scope: { conversationKey: 'p2p:ou_test' },
    });
    const cardJson = JSON.stringify(card);
    assert.ok(cardJson.includes('opencode-go'), 'custom provider tab is included in modelPickerCard');
    assert.ok(cardJson.includes('思考强度') && cardJson.includes('● 高'), 'reasoning effort bar highlights active effort');

    // When current model has no reasoning capability, the effort bar is omitted
    const noReasoningCard = modelPickerCard({
      models: [
        { id: 'composer-2.5', name: 'Composer 2.5', provider: 'cursor' },
      ],
      current: 'composer-2.5',
      scope: { conversationKey: 'p2p:ou_test' },
    });
    assert.ok(!JSON.stringify(noReasoningCard).includes('点击切换当前模型的推理深度'));

    const tailEls = modelTailElements({
      model: 'claude-opus-5-5[context=300k,effort=medium,fast=false]',
      reasoningEffort: 'high',
      meta: '180 tok/s · 上下文 32%',
    });
    const tailStr = JSON.stringify(tailEls);
    assert.ok(tailStr.includes('claude-opus-5-5') && tailStr.includes('思考: 高'), 'tail includes model and reasoning effort');
    assert.ok(!tailStr.includes('[context='), 'tail strips raw bracketed launch params');

    // 5. renderPlaceCard stays under Feishu 200-element cap and DSH v2 global.archivedSessionIds is respected
    const { renderPlaceCard } = await import('../dist/channels/feishu/cards/picker/sessions.js');
    const countTags = (node) => {
      if (!node || typeof node !== 'object') return 0;
      if (Array.isArray(node)) return node.reduce((s, x) => s + countTags(x), 0);
      let c = typeof node.tag === 'string' ? 1 : 0;
      for (const v of Object.values(node)) if (v && typeof v === 'object') c += countTags(v);
      return c;
    };
    const heavyWorkspaces = Array.from({ length: 4 }, (_, wi) => ({
      id: `ws-${wi}`,
      title: `Workspace ${wi}`,
      path: `/tmp/ws-${wi}`,
      sessionCount: 10,
      current: wi === 0,
      sessions: Array.from({ length: 10 }, (_, si) => ({
        sessionId: `session-${wi}-${si}-00000000-0000-0000-0000`,
        title: `Session ${wi}-${si}`,
        updatedAt: Date.now() - si * 60_000,
        messageCount: si + 1,
        model: 'deepseek-chat',
        vendorIconKey: 'img_v3_test',
        groupLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_test',
        current: wi === 0 && si === 0,
      })),
    }));
    const place = renderPlaceCard({
      workspaces: heavyWorkspaces,
      scope: { conversationKey: 'oc_test', sessionId: 'session-0-0-00000000-0000-0000-0000' },
    });
    const tagTotal = countTags(place);
    assert.ok(tagTotal <= 175, `renderPlaceCard tag count (${tagTotal}) must stay <= 175 (Feishu hard cap is 200)`);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

await test('im:user_agent:read scope, client-profile detection, and directory-browser safety & preview work end to end', async () => {
  const { DEFAULT_ADDONS } = await import('../dist/channels/feishu/bind/session.js');
  const { parseUserAgent, resolveClientProfile } = await import('../dist/channels/feishu/client/profile.js');
  const {
    inspectDirectory,
    createSubdirectory,
    checkSystemRootSafety,
    discoverLocalProjects,
    normalizeFsPath,
    sameFsPath,
  } = await import('../dist/gateway/directory-browser.js');
  const { openState } = await import('../dist/shared/store.js');

  // 0. Cross-platform (macOS / Windows / Linux) path normalization & case-insensitive Windows comparison
  assert.equal(normalizeFsPath('C:\\Users\\Dev\\Project\\', 'win32'), 'c:/users/dev/project');
  assert.equal(normalizeFsPath('C:\\', 'win32'), 'c:/');
  assert.equal(normalizeFsPath('/Users/dev/project/', 'darwin'), '/Users/dev/project');
  assert.equal(sameFsPath('C:\\Users\\Dev\\Project', 'c:/users/dev/project/', 'win32'), true);
  assert.equal(sameFsPath('/Users/dev/project', '/Users/dev/project/', 'darwin'), true);
  assert.equal(sameFsPath('/Users/dev/project-a', '/Users/dev/project-b', 'linux'), false);

  // 1. DEFAULT_ADDONS includes im:user_agent:read
  assert.ok(
    DEFAULT_ADDONS.scopes.tenant.includes('im:user_agent:read'),
    'DEFAULT_ADDONS.scopes.tenant includes im:user_agent:read',
  );

  // 2. parseUserAgent & resolveClientProfile
  const macUa = parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Lark/7.30.0');
  assert.equal(macUa?.clientType, 'pc');
  assert.equal(macUa?.os, 'mac');
  const winUa = parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Lark/7.30.0');
  assert.equal(winUa?.clientType, 'pc');
  assert.equal(winUa?.os, 'windows');
  const iosUa = parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Lark/7.30.0 Mobile');
  assert.equal(iosUa?.clientType, 'mobile');
  assert.equal(iosUa?.os, 'ios');
  const androidUa = parseUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) Lark/7.30.0 Mobile');
  assert.equal(androidUa?.clientType, 'mobile');
  assert.equal(androidUa?.os, 'android');

  const tmpDir = mkdtempSync(join(process.cwd(), '.tmp-feishu-dir-browser-'));
  try {
    const store = await openState({
      log: { info() {}, warn() {}, error() {}, debug() {} },
      env: { ...process.env, FEISHU_STATE_DIR: tmpDir },
    });
    const msgMobile = {
      senderId: 'ou_mobile_user',
      chatId: 'oc_chat_1',
      raw: { message: { user_agent: 'Lark/7.30.0 (iPhone; iOS 17.4; Scale/3.00)' } },
    };
    const p1 = resolveClientProfile({ message: msgMobile, state: store, conversationKey: 'oc_chat_1' });
    assert.equal(p1.clientType, 'mobile');

    // Card click without user_agent inherits cached mobile profile
    const p2 = resolveClientProfile({
      message: { operator: { openId: 'ou_mobile_user' }, chatId: 'oc_chat_1' },
      action: {},
      state: store,
      conversationKey: 'oc_chat_1',
    });
    assert.equal(p2.clientType, 'mobile');

    // New message from PC client automatically switches profile to 'pc'
    const p3 = resolveClientProfile({
      message: {
        senderId: 'ou_mobile_user',
        chatId: 'oc_chat_1',
        raw: { message: { user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Lark/7.30.0' } },
      },
      state: store,
      conversationKey: 'oc_chat_1',
    });
    assert.equal(p3.clientType, 'pc');

    // 3. System root safety check
    assert.equal(checkSystemRootSafety('/').blocked, true);
    assert.equal(checkSystemRootSafety('/System').blocked, true);
    assert.equal(checkSystemRootSafety(tmpDir).blocked, false);

    // 4. Create subdirectory & inspect preview
    const created = createSubdirectory(tmpDir, 'my-new-project');
    assert.equal(created.ok, true);
    assert.ok(created.inspection?.exists && created.inspection?.accessible);
    assert.equal(created.inspection.name, 'my-new-project');

    // Reject illegal names
    assert.equal(createSubdirectory(tmpDir, '../escape').ok, false);
    assert.equal(createSubdirectory(tmpDir, 'bad/name').ok, false);
    assert.equal(createSubdirectory(tmpDir, '').ok, false);

    // 5. Inspect directory with git branch and key files
    const projPath = created.inspection.path;
    mkdirSync(join(projPath, '.git'), { recursive: true });
    writeFileSync(join(projPath, '.git', 'HEAD'), 'ref: refs/heads/feat/dual-card\n');
    writeFileSync(join(projPath, 'package.json'), '{"name":"demo"}');
    writeFileSync(join(projPath, 'README.md'), '# Demo');
    const info = inspectDirectory(projPath, { registeredPaths: [projPath] });
    assert.equal(info.isGitRepo, true);
    assert.equal(info.gitBranch, 'feat/dual-card');
    assert.equal(info.alreadyRegistered, true);
    assert.ok(info.keyFiles.includes('package.json'));

    const discovered = discoverLocalProjects({ registeredPaths: [projPath] });
    assert.ok(Array.isArray(discovered));

    // 6. Extreme directory & workspace count still fits Feishu 175-element & 28KB ceilings
    const { dirBrowserCard, bindWorkspaceCard, placeCardFits } = await import('../dist/channels/feishu/cards/index.js');
    const extremeInspection = {
      ...info,
      totalSubdirs: 60,
      subdirectories: Array.from({ length: 60 }, (_, idx) => ({
        name: `long-subdirectory-name-${idx}-with-extra-segments`,
        path: `${projPath}/long-subdirectory-name-${idx}-with-extra-segments`,
        isGitRepo: idx % 2 === 0,
      })),
    };
    const extremeProjects = Array.from({ length: 30 }, (_, idx) => ({
      path: `/Users/dev/Workspace/project-repository-number-${idx}`,
      name: `project-repository-number-${idx}`,
      parentName: 'Workspace',
      isGitRepo: true,
      gitBranch: 'main',
      registered: idx < 5,
    }));
    const extremeDirCard = dirBrowserCard({
      inspection: extremeInspection,
      discoveredProjects: extremeProjects,
      scope: { conversationKey: 'oc_chat_1', clientType: 'pc', canOpenNativeDialog: true },
    });
    assert.equal(placeCardFits(extremeDirCard), true, 'extreme dirBrowserCard fits element & byte ceiling');

    const extremeBindCard = bindWorkspaceCard({
      workspaces: Array.from({ length: 30 }, (_, idx) => ({
        id: `ws-${idx}`,
        title: `Workspace Project ${idx}`,
        path: `/Users/dev/Projects/workspace-project-number-${idx}`,
        sessionCount: idx * 3,
      })),
      engine: 'cursor',
      scope: { conversationKey: 'oc_group_1', clientType: 'pc', canOpenNativeDialog: true },
    });
    assert.equal(placeCardFits(extremeBindCard), true, 'extreme bindWorkspaceCard fits element & byte ceiling');

    // 7. Control panel close chip (`ACTION_PANEL_CLOSE`) and fast cold-engine switching
    const {
      ACTION_PANEL_CLOSE,
      closedPanelCard,
      engineCard,
      statusCard,
      readAction,
    } = await import('../dist/channels/feishu/cards/index.js');
    const { CardActionRouter } = await import('../dist/channels/feishu/bridge/actions.js');

    const statusJson = JSON.stringify(
      statusCard({
        scope: { conversationKey: 'oc_chat_1', sessionId: 'session-1' },
        sessionId: 'session-1',
        model: 'deepseek-chat',
      }),
    );
    assert.ok(statusJson.includes('关闭') && !statusJson.includes('✕ 关闭'), 'statusCard header includes clean close chip');
    assert.ok(statusJson.includes(ACTION_PANEL_CLOSE), 'statusCard close chip carries ACTION_PANEL_CLOSE');

    const engineJson = JSON.stringify(
      engineCard({
        engines: [
          { id: 'dsh', name: 'DeepSeek Harness' },
          { id: 'cursor', name: 'Cursor' },
        ],
        active: 'dsh',
        scope: { conversationKey: 'oc_chat_1' },
      }),
    );
    assert.ok(engineJson.includes('关闭') && !engineJson.includes('✕ 关闭'), 'engineCard header includes clean close chip');

    let closedMessageId = null;
    let fallbackReplaced = null;
    const actionRouter = new CardActionRouter({
      hitl: /** @type {any} */ ({}),
      commands: /** @type {any} */ ({}),
      replies: /** @type {any} */ ({}),
      router: { conversationKey: ({ chatId }) => chatId },
      replaceCard: async (_ev, card) => {
        fallbackReplaced = card;
      },
      closeCard: async (ev) => {
        closedMessageId = ev?.messageId;
      },
      log: { info() {}, warn() {}, debug() {}, error() {} },
    });

    const closeToast = actionRouter.dispatch({
      chatId: 'oc_chat_1',
      messageId: 'om_panel_123',
      action: { value: { action: ACTION_PANEL_CLOSE, cid: 'oc_chat_1' } },
    });
    assert.deepEqual(closeToast, { toast: { type: 'info', content: '面板已关闭' } });
    await new Promise((r) => setImmediate(r));
    assert.equal(closedMessageId, 'om_panel_123', 'ACTION_PANEL_CLOSE invokes closeCard with messageId');

    const foreignCloseToast = actionRouter.dispatch({
      chatId: 'oc_other_chat',
      messageId: 'om_panel_123',
      action: { value: { action: ACTION_PANEL_CLOSE, cid: 'oc_chat_1' } },
    });
    assert.equal(
      foreignCloseToast?.toast?.content?.includes('不属于'),
      true,
      'foreign chat cannot close another conversation panel card',
    );
    assert.equal(fallbackReplaced, null);
    assert.ok(JSON.stringify(closedPanelCard()).includes('控制面板已关闭'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('autoUpdate defaults to false, /update card toggles autoUpdate, and background check notifies user first', async () => {
  const { DEFAULTS, resolveConfig } = await import('../dist/shared/config.js');
  const { updateCard, UPDATE_AUTO } = await import('../dist/channels/feishu/cards/index.js');
  const { turnHandlers } = await import('../dist/channels/feishu/commands/handlers/turn.js');

  assert.equal(DEFAULTS.autoUpdate, false, 'DEFAULTS.autoUpdate is false by default');
  assert.equal(resolveConfig({}).autoUpdate, false, 'resolveConfig({}).autoUpdate defaults to false');
  assert.equal(resolveConfig({ autoUpdate: true }).autoUpdate, true, 'resolveConfig respects explicit autoUpdate: true');

  const cardOffJson = JSON.stringify(
    updateCard({
      hasUpdate: true,
      currentBuildId: '0.13.0+old',
      latestBuildId: '0.13.0+new',
      autoUpdate: false,
    }),
  );
  assert.ok(cardOffJson.includes('开启自动更新'), 'updateCard shows 开启自动更新 button when autoUpdate is false');
  assert.ok(cardOffJson.includes(UPDATE_AUTO), 'updateCard carries UPDATE_AUTO op');

  const cardOnJson = JSON.stringify(
    updateCard({
      hasUpdate: true,
      currentBuildId: '0.13.0+old',
      latestBuildId: '0.13.0+new',
      autoUpdate: true,
    }),
  );
  assert.ok(cardOnJson.includes('关闭自动更新'), 'updateCard shows 关闭自动更新 button when autoUpdate is true');

  const mutated = [];
  const fakeRegistry = {
    config: { autoUpdate: false, releaseBaseUrl: 'http://127.0.0.1:9' },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    harness: {
      ctx: {
        get: (name) =>
          name === 'settings'
            ? {
                mutate: async (_scope, ops) => {
                  mutated.push(...ops);
                },
              }
            : undefined,
      },
    },
    boundSession: () => undefined,
    scopeFor: () => ({}),
    ...turnHandlers,
  };

  await fakeRegistry.handleUpdateCommand('oc_chat_1', ['auto', 'on']);
  assert.equal(fakeRegistry.config.autoUpdate, true, '/update auto on sets autoUpdate to true');
  assert.equal(mutated.at(-1)?.value, true, '/update auto on persists true via settings.mutate');

  await fakeRegistry.onUpdateAction({ op: UPDATE_AUTO, auto: false }, 'oc_chat_1', {});
  assert.equal(fakeRegistry.config.autoUpdate, false, 'clicking 关闭自动更新 sets autoUpdate back to false');
  assert.equal(mutated.at(-1)?.value, false, 'clicking 关闭自动更新 persists false via settings.mutate');

  const { GatewayServer } = await import('../dist/gateway/server.js');

  const tmpUpdDir = mkdtempSync(join(tmpdir(), 'feishu-daily-upd-'));
  try {
    const sentCards = [];
    const srv = new GatewayServer({
      stateDir: tmpUpdDir,
      configPath: join(tmpUpdDir, 'gateway-config.json'),
      log: { info() {}, warn() {}, debug() {}, error() {} },
    });
    srv.config = { autoUpdate: false, boundOwnerOpenId: 'ou_owner_1' };
    srv.ctx = /** @type {any} */ ({
      connection: {
        channel: {
          send: async (targetId, payload) => {
            sentCards.push({ targetId, payload });
            return { messageId: 'om_daily_1' };
          },
        },
      },
    });
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        version: '9.9.9',
        commit: 'abcdef1',
        buildId: '9.9.9+abcdef1',
        sha256: 'sha111',
      }),
    });

    // Outside 11:00 AM (e.g. 15:30 PM): background check skips without notifying
    const skipRes = await srv.checkAndHandleUpdate({
      now: new Date(2026, 9, 23, 15, 30, 0),
      fetchImpl: fakeFetch,
    });
    assert.equal(skipRes.checked, false);
    assert.equal(skipRes.skipped, 'outside_daily_window');
    assert.equal(sentCards.length, 0, 'no update notification sent outside 11:00 AM window');

    // At 11:00 AM: background check runs and notifies once
    const run11Res = await srv.checkAndHandleUpdate({
      now: new Date(2026, 9, 23, 11, 0, 0),
      fetchImpl: fakeFetch,
    });
    assert.equal(run11Res.checked, true);
    assert.equal(run11Res.notified, true);
    assert.equal(sentCards.length, 1, 'notifies user at 11:00 AM when update exists');

    // Another commit pushed at 11:20 AM on the same day: skipped because today's 11:00 check already ran
    const second11Res = await srv.checkAndHandleUpdate({
      now: new Date(2026, 9, 23, 11, 20, 0),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          version: '9.9.9',
          commit: 'abcdef2',
          buildId: '9.9.9+abcdef2',
          sha256: 'sha222',
        }),
      }),
    });
    assert.equal(second11Res.checked, false);
    assert.equal(second11Res.skipped, 'already_checked_today');
    assert.equal(sentCards.length, 1, 'at most one background notification check per day at 11:00 AM');
  } finally {
    rmSync(tmpUpdDir, { recursive: true, force: true });
  }
});

await test('a Cursor model switch stays on the session that asked for it', async () => {
  const { CursorEngine } = await import('../dist/engines/cursor/index.js');
  const { renderModelPicker } = await import('../dist/channels/feishu/cards/index.js');
  const tmp = mkdtempSync(join(tmpdir(), 'feishu-model-iso-'));
  try {
    mkdirSync(join(tmp, '.cursor'), { recursive: true });
    const cli = join(tmp, '.cursor', 'cli-config.json');
    writeFileSync(
      cli,
      JSON.stringify({
        selectedModel: { modelId: 'grok-4.7', parameters: [{ id: 'fast', value: 'true' }] },
        modelParameters: {
          'grok-4.7': [{ id: 'fast', value: 'true' }],
          'claude-opus-5-5': [{ id: 'effort', value: 'medium' }, { id: 'fast', value: 'false' }],
        },
      }),
    );
    const cursor = new CursorEngine({
      log: { info() {}, warn() {}, debug() {}, error() {} },
      getConfig: () => ({}),
      env: { HOME: tmp, USERPROFILE: tmp, FEISHU_CHANNEL_DIR: join(tmp, 'state') },
      spawnImpl: () => {
        throw new Error('spawn disabled');
      },
    });
    const sessionA = await cursor.create({ cwd: tmp, model: 'claude-opus-5-5' });
    const sessionB = await cursor.create({ cwd: tmp, model: 'gpt-5.4-high' });
    const defaultBefore = cursor.persistedDefaultModel;
    await cursor.selectModel(sessionA.sessionId, { model: 'claude-opus-5-5', fast: 'on' });
    assert.equal(cursor.persistedDefaultModel, defaultBefore, 'one session switch does not become the engine default');
    assert.equal(cursor.sessions.get(sessionB.sessionId).model, 'gpt-5.4-high');
    assert.equal(cursor.sessions.get(sessionA.sessionId).fastMode, 'on');

    writeFileSync(
      cli,
      JSON.stringify({
        selectedModel: { modelId: 'claude-opus-5-5', parameters: [{ id: 'fast', value: 'true' }] },
        modelParameters: {
          'grok-4.7': [{ id: 'fast', value: 'true' }],
          'claude-opus-5-5': [{ id: 'fast', value: 'true' }],
        },
      }),
    );
    const { utimesSync } = await import('node:fs');
    const later = new Date(Date.now() + 5_000);
    utimesSync(cli, later, later);
    const observedB = await cursor.observeSession(sessionB.sessionId);
    assert.equal(
      observedB.projections.values.modelSelection.next.model,
      'gpt-5.4-high',
      'a newer CLI config must not copy one session model onto the others',
    );
    const observedA = await cursor.observeSession(sessionA.sessionId);
    assert.equal(observedA.projections.values.modelSelection.next.model, 'claude-opus-5-5');
    assert.equal(observedA.projections.values.modelSelection.next.fast, 'on');

    const catalog = cursor.modelCatalog();
    const opus = catalog.find((model) => model.id === 'claude-opus-5-5');
    assert.equal(opus?.fast?.supported, true);
    const card = JSON.stringify(
      renderModelPicker({
        models: catalog,
        current: 'claude-opus-5-5',
        currentFast: 'on',
        defaultModel: 'auto',
      }),
    );
    assert.ok(card.includes('Fast 模式'), 'models that support fast get an on/off switch');
    assert.ok(card.includes('只影响当前会话'));
    const plain = JSON.stringify(
      renderModelPicker({
        models: catalog,
        current: 'gpt-5.4-high',
        defaultModel: 'auto',
      }),
    );
    assert.equal(plain.includes('Fast 模式'), false, 'models without a fast parameter do not show the switch');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test('Cursor imports the active ACP history and resumes it by the original chat id', async () => {
  const { CursorEngine } = await import('../dist/engines/cursor/index.js');
  const { spawn } = await import('node:child_process');
  const tmp = mkdtempSync(join(tmpdir(), 'feishu-cursor-history-'));
  try {
    const profile = join(tmp, 'cursor-profile');
    const chatDir = join(profile, 'acp-sessions', 'chat-hist-1');
    mkdirSync(chatDir, { recursive: true });
    writeFileSync(join(chatDir, 'meta.json'), JSON.stringify({ cwd: '/work/cursor-hist', title: 'Cursor 历史标题' }));
    writeFileSync(join(chatDir, 'store.db'), '');
    const noCwdDir = join(profile, 'acp-sessions', 'chat-no-cwd');
    mkdirSync(noCwdDir, { recursive: true });
    writeFileSync(join(noCwdDir, 'meta.json'), JSON.stringify({ title: '没有目录' }));
    writeFileSync(join(noCwdDir, 'store.db'), '');
    const cursor = new CursorEngine({
      log: { info() {}, warn() {}, debug() {}, error() {} },
      getConfig: () => ({}),
      env: {
        HOME: tmp,
        USERPROFILE: tmp,
        CURSOR_CONFIG_DIR: profile,
        XDG_CONFIG_HOME: join(tmp, 'xdg'),
        FEISHU_CHANNEL_DIR: join(tmp, 'state'),
        NODE_ENV: 'test',
      },
      spawnImpl: () => {
        throw new Error('spawn disabled');
      },
    });
    // History import only runs against the real CLI; nothing here spawns it.
    cursor.spawnImpl = spawn;
    cursor.importHistory();
    const imported = cursor.sessions.get('cursor:chat-hist-1');
    assert.ok(imported, 'a session with meta.json + store.db is imported');
    assert.equal(imported.cwd, '/work/cursor-hist');
    assert.equal(imported.title, 'Cursor 历史标题');
    assert.equal(imported.external, true);
    assert.equal(cursor.sessions.has('cursor:chat-no-cwd'), false, 'a session without a cwd is skipped');

    const recent = join(profile, 'acp-sessions', 'chat-hist-2');
    mkdirSync(recent, { recursive: true });
    writeFileSync(join(recent, 'meta.json'), JSON.stringify({ cwd: '/work/cursor-hist', title: '新保存的终端会话' }));
    writeFileSync(join(recent, 'store.db'), '');
    assert.ok((await cursor.projections({ refreshHistory: true })).some((row) => row.sessionId === 'cursor:chat-hist-2'));

    const attempts = [];
    cursor.getAcpClient = () => ({
      ensureReady: async () => {},
      sessionLoad: async ({ sessionId }) => {
        attempts.push(sessionId);
        throw new Error('Session not found');
      },
      sessionNew: async () => {
        attempts.push('new');
        throw new Error('Unexpected session/new');
      },
    });
    const turn = await cursor.prompt({ sessionId: imported.sessionId, text: '继续历史会话' });
    assert.equal((await turn.done).status, 'failed');
    assert.deepEqual(attempts, ['chat-hist-1'], 'a failed history resume must not start an unrelated chat');
    assert.equal(imported.chatId, 'chat-hist-1');

    const record = {
      sessionId: 'cursor:chat-live',
      chatId: 'chat-live',
      cwd: tmp,
      title: undefined,
      _firstPromptHead: '帮我把登录页的按钮改成蓝色',
      events: [],
    };
    cursor.sessions.set(record.sessionId, record);
    cursor.rawToPublicId.set('chat-live', record.sessionId);
    cursor.persist = async () => {};
    cursor.handleAcpSessionUpdate({
      sessionId: 'chat-live',
      update: { sessionUpdate: 'session_info_update', title: '帮我把登录页的按钮改成蓝色' },
    });
    assert.equal(record.titleSource, 'fallback', 'a title that only echoes the prompt stays a fallback');
    cursor.handleAcpSessionUpdate({
      sessionId: 'chat-live',
      update: { sessionUpdate: 'session_info_update', title: '登录按钮配色调整' },
    });
    assert.equal(record.title, '登录按钮配色调整', 'a real model title replaces the echo');
    assert.equal(record.titleSource, 'model');
    cursor.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test('refreshing the DSH history imports Desktop sessions created after gateway startup', async () => {
  const { DshEngine } = await import('../dist/engines/dsh/index.js');
  const tmp = mkdtempSync(join(tmpdir(), 'feishu-dsh-refresh-history-'));
  const engine = new DshEngine({
    env: { HOME: tmp, DSH_HOME: join(tmp, '.dsh'), FEISHU_CHANNEL_DIR: join(tmp, 'state') },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  try {
    assert.deepEqual(await engine.projections(), []);
    const cache = join(tmp, '.dsh', 'storages', 'session_projcache', 'sessions');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'session-desktop-new.json'), JSON.stringify({
      record: {
        identity: { cwd: tmp, createdAt: new Date().toISOString() },
        rows: { title: { val: '新建的桌面会话' }, sessionListMetadata: { val: { blank: false } } },
      },
    }));
    assert.deepEqual(await engine.projections(), [], 'the normal list reuses the recent scan');
    const [row] = await engine.projections({ refreshHistory: true });
    assert.equal(row.sessionId, 'session-desktop-new');
    assert.equal(row.title, '新建的桌面会话');
    assert.equal(row.messageCount, 1);
    assert.equal(engine.sessions.get(row.sessionId).acpSessionId, row.sessionId);
    engine.desktopMuxConnected = true;
    engine.callDesktopRpc = async (endpoint) => {
      assert.equal(endpoint, 'session/list');
      return { items: [{ sessionId: 'session-desktop-live', cwd: tmp, blank: false }] };
    };
    const live = (await engine.projections({ refreshHistory: true }))
      .find((item) => item.sessionId === 'session-desktop-live');
    assert.equal(live?.messageCount, 1, 'the connected Desktop list can surface history before its cache is flushed');
  } finally {
    engine.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test('a new Grok session starts at high effort, the smallest context, and Fast off', async () => {
  const { CursorEngine } = await import('../dist/engines/cursor/index.js');
  const tmp = mkdtempSync(join(tmpdir(), 'feishu-grok-cheap-'));
  try {
    mkdirSync(join(tmp, '.cursor'), { recursive: true });
    writeFileSync(
      join(tmp, '.cursor', 'cli-config.json'),
      JSON.stringify({
        selectedModel: {
          modelId: 'grok-4.7',
          parameters: [
            { id: 'effort', value: 'xhigh' },
            { id: 'context', value: '500k' },
            { id: 'fast', value: 'true' },
          ],
        },
        modelParameters: {
          'grok-4.7': [
            { id: 'effort', value: 'xhigh' },
            { id: 'context', value: '500k' },
            { id: 'fast', value: 'true' },
          ],
        },
      }),
    );
    const cursor = new CursorEngine({
      log: { info() {}, warn() {}, debug() {}, error() {} },
      getConfig: () => ({}),
      env: { HOME: tmp, USERPROFILE: tmp, FEISHU_CHANNEL_DIR: join(tmp, 'state') },
      spawnImpl: () => {
        throw new Error('spawn disabled');
      },
    });
    cursor.ingestAvailableModels([
      {
        id: 'grok-4.7',
        name: 'Grok 4.7',
        configOptions: [
          {
            id: 'effort',
            category: 'thought_level',
            currentValue: 'xhigh',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra High' },
            ],
          },
          {
            id: 'context',
            currentValue: '500k',
            options: [
              { value: '256k', name: '256K' },
              { value: '500k', name: '500K' },
            ],
          },
          {
            id: 'fast',
            currentValue: 'true',
            options: [
              { value: 'true', name: 'On' },
              { value: 'false', name: 'Off' },
            ],
          },
        ],
      },
    ]);
    const created = await cursor.create({ cwd: tmp, model: 'grok-4.7' });
    const record = cursor.sessions.get(created.sessionId);
    assert.equal(record.reasoningEffort, 'high');
    assert.equal(record.contextOption, '256k');
    assert.equal(record.contextSize, 256_000);
    assert.equal(record.fastMode, 'off');
    assert.equal(cursor.modelCatalog().find((model) => model.id === 'grok-4.7')?.fast?.defaultFast, 'off');

    const chosen = await cursor.selectModel(created.sessionId, {
      model: 'grok-4.7',
      reasoningEffort: 'xhigh',
      contextOption: '500k',
      fast: 'on',
    });
    assert.equal(chosen.reasoningEffort, 'xhigh');
    assert.equal(chosen.contextOption, '500k');
    assert.equal(chosen.fast, 'on');
    assert.equal(cursor.sessions.get(created.sessionId).contextSize, 500_000);

    const again = await cursor.create({ cwd: tmp, model: 'grok-4.7' });
    const fresh = cursor.sessions.get(again.sessionId);
    assert.equal(fresh.reasoningEffort, 'high');
    assert.equal(fresh.contextOption, '256k');
    assert.equal(fresh.contextSize, 256_000);
    assert.equal(fresh.fastMode, 'off');

    const liveOptions = [
      {
        id: 'effort',
        category: 'thought_level',
        currentValue: 'xhigh',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
        ],
      },
      {
        id: 'context',
        currentValue: '500k',
        options: [
          { value: '256k', name: '256K' },
          { value: '500k', name: '500K' },
        ],
      },
      {
        id: 'fast',
        currentValue: 'true',
        options: [
          { value: 'true', name: 'On' },
          { value: 'false', name: 'Off' },
        ],
      },
    ];
    const applied = [];
    await cursor.acquireModel(
      {
        bootId: 1,
        sessionSetConfigOption: async (args) => {
          applied.push({ configId: args.configId, value: args.value });
          return { configOptions: liveOptions };
        },
      },
      fresh.chatId,
      'grok-4.7',
      undefined,
      fresh.reasoningEffort,
      'grok-4.7',
      fresh.contextOption,
      fresh.fastMode,
    );
    assert.deepEqual(
      applied.map((call) => `${call.configId}=${call.value}`),
      ['model=grok-4.7', 'context=256k', 'effort=high', 'fast=false'],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test('accurate model context windows (1M for Gemini 4 Argon) and tunable context window options (300K / 1M)', async () => {
  const { CursorEngine, resolveKnownModelContextWindow } = await import('../dist/engines/cursor/index.js');
  const { renderModelPicker } = await import('../dist/channels/feishu/cards/index.js');
  const { modelHandlers } = await import('../dist/channels/feishu/commands/handlers/model.js');

    assert.equal(
      resolveKnownModelContextWindow('gemini-4-argon'),
      1_000_000,
      'gemini-4-argon resolves to 1M (1,000,000) context window',
    );
    assert.equal(
      resolveKnownModelContextWindow('gemini-4-argon', undefined, undefined, '300k'),
      1_000_000,
      'stale contextOption (300k/256k) from a previous model never overrides fixed 1M gemini-4-argon window',
    );
  assert.equal(
    resolveKnownModelContextWindow('claude-opus-5-5', undefined, undefined, '1m'),
    1_000_000,
    'claude-opus-5-5 with 1m context option resolves to 1,000,000',
  );
  assert.equal(
    resolveKnownModelContextWindow('claude-opus-5-5', undefined, undefined, '300k'),
    300_000,
    'claude-opus-5-5 with 300k context option resolves to 300,000',
  );

  const tmpDir = mkdtempSync(join(tmpdir(), 'feishu-ctx-win-'));
  try {
    const cursor = new CursorEngine({
      log: { info() {}, warn() {}, debug() {}, error() {} },
      getConfig: () => ({}),
      env: { ...process.env, FEISHU_CHANNEL_STATE_DIR: tmpDir },
    });
    const created = await cursor.create({ cwd: tmpDir });
    const sid = created.sessionId;

    // Switch to gemini-4-argon: fixed 1M context window
    await cursor.selectModel(sid, { provider: 'google', model: 'gemini-4-argon', reasoningEffort: 'high' });
    const geminiInspected = await cursor.inspect(sid);
    assert.equal(
      geminiInspected.contextUsage.contextWindow,
      1_000_000,
      'Cursor session on gemini-4-argon reports 1,000,000 contextWindow',
    );

    // Switch to claude-opus-5-5 with tunable context window (default 300k, then 1m)
    await cursor.selectModel(sid, { provider: 'anthropic', model: 'claude-opus-5-5' });
    const opusDefault = await cursor.inspect(sid);
    assert.equal(
      opusDefault.contextUsage.contextWindow,
      300_000,
      'claude-opus-5-5 defaults to 300,000 contextWindow',
    );
    assert.equal(opusDefault.state.model.contextOption, '300k');

    await cursor.selectModel(sid, {
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      contextOption: '1m',
    });
    const opus1M = await cursor.inspect(sid);
    assert.equal(
      opus1M.contextUsage.contextWindow,
      1_000_000,
      'switching claude-opus-5-5 contextOption to 1m updates contextWindow to 1,000,000',
    );
    assert.equal(opus1M.state.model.contextOption, '1m');

    const catalog = cursor.modelCatalog();
    const pickerJson = JSON.stringify(
      renderModelPicker({
        models: catalog,
        current: 'claude-opus-5-5',
        currentEffort: 'medium',
        currentContext: '1m',
        defaultModel: 'auto',
      }),
    );
    assert.ok(pickerJson.includes('上下文窗口'), 'model picker renders 上下文窗口 panel for tunable models');
    assert.ok(pickerJson.includes('300K') && pickerJson.includes('1M'), 'model picker renders 300K and 1M options');

    let selectedPayload = null;
    const fakeModelCmd = {
      boundSession: () => sid,
      scopeFor: () => ({}),
      vendorIconKeys: async () => undefined,
      vendorIconFor: async () => undefined,
      noteModelChanged: () => {},
      viewStatus: async (_ck, opts) => ({ statusNote: opts?.note }),
      harness: {
        modelCatalog: async () => ({ models: catalog, default: { provider: 'cursor', model: 'auto' }, failures: [] }),
        sessionModel: async () => ({ provider: 'google', model: 'gemini-4-argon', reasoningEffort: 'high' }),
        defaultModel: () => ({ provider: 'cursor', model: 'auto' }),
        selectModel: async (_sid, sel) => {
          selectedPayload = sel;
          return sel;
        },
        invalidateTitles: () => {},
      },
      ...modelHandlers,
    };

    // Attempting `/model 300k` on fixed-1M gemini-4-argon returns a clear warning
    const geminiWarnCard = await fakeModelCmd.viewModel('oc_chat_1', { query: '300k' });
    const geminiWarnJson = JSON.stringify(geminiWarnCard);
    assert.ok(
      geminiWarnJson.includes('固定为 1M') && geminiWarnJson.includes('不支持手动切换档位'),
      'fixed 1M model explains its context window is fixed at 1M',
    );

    // `/model claude-opus-5-5 1m` switches model and sets contextOption to 1m
    const switchedRes = await fakeModelCmd.viewModel('oc_chat_1', { query: 'claude-opus-5-5 1m' });
    assert.equal(selectedPayload?.model, 'claude-opus-5-5');
    assert.equal(selectedPayload?.contextOption, '1m');
    assert.ok(String(switchedRes?.statusNote ?? '').includes('上下文窗口：1M'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ── 27. Cursor ACP RetriableError auto-retry & activity-aware session/prompt timeout ─

await test('Cursor ACP RetriableError auto-retry & activity-aware session/prompt timeout', async () => {
  const { CursorEngine } = await import('../dist/engines/cursor/index.js');
  const { AcpClient } = await import('../dist/engines/acp/client.js');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const tmpDir = mkdtempSync(join(tmpdir(), 'feishu-cursor-retry-'));
  try {
    let promptAttempts = 0;
    const createMockSpawn = (handler) => () => {
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.killed = false;
      proc.exitCode = null;
      proc.kill = () => {
        proc.killed = true;
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      };
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          handler(msg, (out) => proc.stdout.write(`${JSON.stringify(out)}\n`), proc);
        }
      });
      return proc;
    };

    const emittedFrames = [];
    const cursor = new CursorEngine({
      log: { info() {}, warn() {}, debug() {}, error() {} },
      env: { ...process.env, FEISHU_CHANNEL_STATE_DIR: tmpDir },
      getConfig: () => ({ defaultWorkspace: tmpDir, cursorBin: 'mock-cursor-agent' }),
      emitStream: (evt) => emittedFrames.push(evt),
      emitSessionEvent: () => {},
      spawnImpl: createMockSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
        } else if (msg.method === 'authenticate') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'raw-sess-1', configOptions: [] } });
        } else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          promptAttempts += 1;
          if (promptAttempts === 1) {
            // Simulate cursor-agent catching RetriableError and streaming it as agent_message_chunk
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'raw-sess-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: '\n\nError: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)',
                  },
                },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          } else {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'raw-sess-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '重试后成功恢复回复' },
                },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        }
      }),
    });

    const created = await cursor.create({ cwd: tmpDir });
    const sessionId = created.id || created.sessionId;
    const turn = await cursor.prompt({ sessionId, text: '测试 HTTP/2 CANCEL 自动重试' });
    const doneRes = await turn.done;
    assert.equal(promptAttempts, 2, 'CursorEngine automatically retries session/prompt on RetriableError CANCEL (0x8)');
    assert.equal(doneRes.status, 'completed');
    assert.equal(doneRes.replyText, '重试后成功恢复回复');
    assert.ok(
      !emittedFrames.some((f) => String(f?.frame?.chunk?.text ?? '').includes('RetriableError')),
      'RetriableError chunk is intercepted and never streamed into card answer text',
    );
    cursor.dispose();

    // Test AcpClient activity-refreshed timeout & cancel-on-timeout recovery
    let cancelReceived = false;
    const client = new AcpClient({
      name: 'cursor',
      command: 'mock-cursor-agent',
      onPermissionRequest: async () => {
        await new Promise((r) => setTimeout(r, 180));
        return 'allowed-once';
      },
      spawnImpl: createMockSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
        } else if (msg.method === 'session/prompt') {
          if (msg.params?.sessionId === 'active-stream') {
            // Timeout is 120ms, but session/update arrives at 60ms and 120ms, plus HITL waits 180ms -> total ~320ms
            setTimeout(() => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: 'active-stream', update: { sessionUpdate: 'agent_thought_chunk' } },
              });
            }, 60);
            setTimeout(() => {
              send({
                jsonrpc: '2.0',
                id: 999,
                method: 'session/request_permission',
                params: { sessionId: 'active-stream', options: [{ optionId: 'allow-once', kind: 'allow_once' }] },
              });
            }, 110);
          }
          // For 'stalled-stream', never respond to session/prompt
        } else if (msg.id === 999) {
          // Permission response received from client; finish the prompt 40ms later
          setTimeout(() => {
            for (let id = 1; id <= 10; id += 1) {
              send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
            }
          }, 40);
        } else if (msg.method === 'session/cancel') {
          cancelReceived = true;
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }),
    });

    const activeRes = await client.sessionPrompt(
      { sessionId: 'active-stream', prompt: [{ type: 'text', text: 'long active task' }] },
      120,
    );
    assert.equal(
      activeRes?.stopReason,
      'end_turn',
      'sessionPrompt does not time out while session/update events and HITL requests are active',
    );

    await assert.rejects(
      () => client.sessionPrompt({ sessionId: 'stalled-stream', prompt: [{ type: 'text', text: 'hang' }] }, 80),
      /timed out after 80ms/,
      'truly silent sessionPrompt times out after inactivity window',
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cancelReceived, true, 'timed-out sessionPrompt automatically sends session/cancel to subprocess');
    client.dispose();

    // Engines that send `session/cancel` as a notification get no reply to wait for: a process that
    // stays silent after it must still be restarted, or the next turn reuses the wedged one.
    const silentClient = new AcpClient({
      name: 'claude',
      command: 'mock-wedged-agent',
      cancelAsNotification: true,
      timedOutCancelSettleMs: 40,
      spawnImpl: createMockSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
        }
        // session/prompt and session/cancel: never answered.
      }),
    });
    await assert.rejects(
      () => silentClient.sessionPrompt({ sessionId: 'wedged', prompt: [{ type: 'text', text: 'hang' }] }, 60),
      /timed out after 60ms/,
    );
    assert.equal(silentClient.isAlive(), true, 'still the same process right after the timeout');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(silentClient.isAlive(), false, 'a process silent after a cancel notification is killed');
    silentClient.dispose();

    // …and one that answers the cancel (by ending the prompt) is left alone.
    const liveClient = new AcpClient({
      name: 'claude',
      command: 'mock-live-agent',
      cancelAsNotification: true,
      timedOutCancelSettleMs: 40,
      spawnImpl: createMockSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
        } else if (msg.method === 'session/prompt') {
          liveClient.lastPromptId = msg.id;
        } else if (msg.method === 'session/cancel') {
          send({ jsonrpc: '2.0', id: liveClient.lastPromptId, result: { stopReason: 'cancelled' } });
        }
      }),
    });
    await assert.rejects(
      () => liveClient.sessionPrompt({ sessionId: 'live', prompt: [{ type: 'text', text: 'slow' }] }, 60),
      /timed out after 60ms/,
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(liveClient.isAlive(), true, 'a process that answered the cancel keeps running');
    liveClient.dispose();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ── 28. Cursor Plan mode: ask_question, .plan.md file delivery, card approval & chat approval ─

await test('Cursor Plan mode: ask_question, .plan.md file delivery, card approval & chat approval', async () => {
  const { CursorEngine } = await import('../dist/engines/cursor/index.js');
  const { HitlBridge } = await import('../dist/channels/feishu/bridge/hitl.js');
  const { questionCard, decodeQuestionFormValue } = await import('../dist/channels/feishu/cards/hitl.js');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const { existsSync, readFileSync, readdirSync } = await import('node:fs');
  const tmpDir = mkdtempSync(join(tmpdir(), 'feishu-cursor-plan-'));
  const workspaceDir = join(tmpDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  try {
    const createMockSpawn = (handler) => () => {
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.killed = false;
      proc.exitCode = null;
      proc.kill = () => {
        proc.killed = true;
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      };
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          handler(msg, (out) => proc.stdout.write(`${JSON.stringify(out)}\n`), proc);
        }
      });
      return proc;
    };

    const deliveredFiles = [];
    const sessionEvents = [];
    const modeHistory = [];
    const promptHistory = [];
    let askQuestionOutcome = null;
    let createPlanOutcome = null;

    const fakeHitlCtx = {
      listeners: [],
      on(event, fn) {
        if (event === 'user-questions/request') this.listeners.push(fn);
        return () => {};
      },
    };
    const sentCards = [];
    const hitl = new HitlBridge({
      ctx: fakeHitlCtx,
      config: { hitlQuestions: true, hitlApproval: true, hitlTimeoutMs: 5_000 },
      log: { info() {}, warn() {}, debug() {}, error() {} },
      connection: {
        channel: {
          async send(chatId, payload) {
            const messageId = `om_hitl_${sentCards.length + 1}`;
            sentCards.push({ chatId, card: payload.card, messageId });
            return { messageId };
          },
          async updateCard() {},
        },
      },
      router: {
        conversationFor: () => 'conv-plan-1',
      },
      replies: {
        chatIdOf: () => 'oc_plan_chat_1',
        triggerFor: () => ({ messageId: 'om_user_1', threadId: 'omt_thread_1' }),
        active: new Map([['conv-plan-1', { messageId: 'om_live_card_1', imagesSent: new Set() }]]),
        noteInteraction() {},
        setFeedTimeSensitive() {},
      },
      artifacts: {
        async sendBytes(chatId, file, opts) {
          deliveredFiles.push({
            chatId,
            name: file.name,
            content: file.bytes.toString('utf8'),
            opts,
          });
          return { ok: true };
        },
      },
    });
    hitl.register();

    let nextCardAction = 'approve-default';
    const dispatchQuestion = async (req) => {
      // Trigger HitlBridge.handleQuestion and simulate the user clicking submit on the Feishu card
      const p = hitl.handleQuestion(req, async () => ({ answers: [] }));
      if (hitl.config.hitlQuestions === false) {
        return await p;
      }
      await new Promise((r) => setTimeout(r, 25));
      const latestToken = [...hitl.pending.keys()].pop();
      assert.ok(latestToken, 'HitlBridge registered pending question token for Cursor session');
      const BuiltCard = questionCard({ request: req, token: latestToken, agentLabel: '飞书' });
      const formEl = BuiltCard.body.elements.find((el) => el.tag === 'form');
      const submitBtn = formEl.elements.find((el) => el.name === 'question_submit');
      const callbackVal = submitBtn.behaviors[0].value;

      let formValue = {};
      if (req.questions?.[0]?.id === 'arch_q') {
        formValue = { q_0: 'Redis' };
      } else if (nextCardAction === 'approve-default') {
        // User clicks submit directly without changing the pre-selected initial_option ('同意并开始执行')
        formValue = { note: '请加上单元测试' };
      }
      const decoded = decodeQuestionFormValue(callbackVal, formValue);
      assert.ok(decoded, 'decodeQuestionFormValue decodes form submission');
      const pendingEntry = hitl.pending.get(latestToken);
      pendingEntry.answer({ answers: decoded.answers, operatorId: 'ou_tester' });
      return await p;
    };

    const cursor = new CursorEngine({
      log: { info() {}, warn() {}, debug() {}, error() {} },
      env: { ...process.env, HOME: tmpDir, FEISHU_CHANNEL_STATE_DIR: tmpDir },
      getConfig: () => ({ defaultWorkspace: workspaceDir, cursorBin: 'mock-cursor-agent' }),
      emitStream: () => {},
      emitSessionEvent: (_sess, evt) => sessionEvents.push(evt),
      requestQuestion: dispatchQuestion,
      spawnImpl: createMockSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
        } else if (msg.method === 'authenticate') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'raw-plan-sess',
              modes: { currentModeId: 'plan', availableModes: [{ id: 'agent' }, { id: 'plan' }, { id: 'ask' }] },
              configOptions: [],
            },
          });
        } else if (msg.method === 'session/set_mode') {
          modeHistory.push(msg.params?.modeId);
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/set_config_option') {
          if (msg.params?.configId === 'mode') modeHistory.push(`cfg:${msg.params?.value}`);
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params?.prompt?.[0]?.text ?? '';
          promptHistory.push(text);
          if (promptHistory.length === 1) {
            // Turn 1 (Plan mode):
            // 1) Emit tool_call with sessionId, then cursor/ask_question WITHOUT sessionId (real cursor-agent behavior)
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'raw-plan-sess',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call_ask_1',
                  title: '询问缓存方案',
                  rawInput: { _toolName: 'askQuestion' },
                },
              },
            });
            send({
              jsonrpc: '2.0',
              id: 501,
              method: 'cursor/ask_question',
              params: {
                toolCallId: 'call_ask_1',
                questions: [
                  {
                    id: 'arch_q',
                    prompt: '请选择缓存存储方案',
                    options: [
                      { id: 'opt_redis', label: 'Redis' },
                      { id: 'opt_mem', label: 'Memory' },
                    ],
                  },
                ],
              },
            });
          } else if (promptHistory.length === 2) {
            // Turn 2 (Auto-triggered Agent execution turn after approving plan on card):
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'raw-plan-sess',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '已按照计划完成 Redis 缓存改造与单元测试。' },
                },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          } else if (promptHistory.length === 3) {
            // Turn 3: Plan mode where model outputs Markdown plan directly in text
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'raw-plan-sess',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: '# 接口限流方案\n\n1. 新增令牌桶中间件\n2. 接入路由层并配置阈值\n3. 补充压测脚本验证限流效果与告警日志',
                  },
                },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          } else if (promptHistory.length === 4) {
            // Turn 4: Follow-up discussion / modification turn in Plan mode (user asks a question with >240 chars & headings/lists)
            const followUpMarkdown = [
              '### 动态配置中心下发方案说明',
              '',
              '- **配置热更新**：通过 Nacos / Apollo 监听配置变更事件，毫秒级刷新内存限流阈值，无需重启网关实例。',
              '- **多维度阈值**：支持按租户 ID、路由前缀、调用方 AppKey 三个维度独立配置 QPS 与突发桶容量。',
              '- **降级兜底策略**：当配置中心连接异常时，自动回退到本地快照配置与默认安全阈值，确保服务高可用与稳定性。',
              '',
              '好的，限流阈值我们采用动态配置中心下发。',
            ].join('\n');
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'raw-plan-sess',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: followUpMarkdown },
                },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          } else if (promptHistory.length === 5) {
            // Turn 5: Triggered by user typing "同意，按这个计划执行" in chat
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'raw-plan-sess',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '已按接口限流方案落地实现。' },
                },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        } else if (msg.id === 501) {
          askQuestionOutcome = msg.result?.outcome;
          // Now emit cursor/create_plan WITHOUT sessionId (real cursor-agent behavior)
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'raw-plan-sess',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call_plan_1',
                title: '创建计划',
                rawInput: { _toolName: 'createPlan', name: '缓存层重构计划' },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            id: 502,
            method: 'cursor/create_plan',
            params: {
              toolCallId: 'call_plan_1',
              name: '缓存层重构计划',
              overview: '使用 Redis 替换内存缓存并补充单测',
              plan: '## 详细设计\n\n1. 封装 RedisClient\n2. 替换业务调用点',
              todos: [
                { id: 't1', content: '封装 RedisClient', status: 'pending' },
                { id: 't2', content: '替换业务调用点并补单测', status: 'pending' },
              ],
            },
          });
        } else if (msg.id === 502) {
          createPlanOutcome = msg.result?.outcome;
          // Finish the planning turn
          send({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
          for (let rpcId = 1; rpcId <= 8; rpcId += 1) {
            if (rpcId !== 501 && rpcId !== 502) {
              send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
            }
          }
        }
      }),
    });

    const created = await cursor.create({ cwd: workspaceDir, mode: 'plan' });
    const sessionId = created.id || created.sessionId;
    assert.equal(cursor.sessions.get(sessionId).mode, 'plan', 'session starts in plan mode');
    const { sessionModeOf } = await import('../dist/channels/feishu/bridge/session/mode.js');
    const { contextElement: planContextElement } = await import('../dist/channels/feishu/cards/stream/context.js');
    const modeHub = { engines: new Map([['cursor', cursor]]) };
    assert.equal(sessionModeOf(modeHub, sessionId), 'plan', 'mode resolver reads plan from the live Cursor record');
    assert.ok(
      JSON.stringify(planContextElement({ workspace: 'repo', sessionId, mode: sessionModeOf(modeHub, sessionId) })).includes('>Plan</text_tag>'),
      'reply card header carries a Plan tag while the session is in plan mode',
    );

    // Run Turn 1: asks question -> creates plan -> finishes cleanly without blocking or auto-sending file -> renders plan markdown in replyText & emits plan/created
    const turn1 = await cursor.prompt({ sessionId, text: '帮我规划缓存层重构' });
    const res1 = await turn1.done;

    assert.equal(askQuestionOutcome?.outcome, 'answered', 'cursor/ask_question without sessionId was resolved and answered');
    assert.deepEqual(askQuestionOutcome?.answers?.[0]?.selectedOptionIds, ['opt_redis'], 'mapped option label back to optionId');
    assert.equal(createPlanOutcome?.outcome, 'accepted', 'cursor/create_plan was accepted immediately without blocking');
    assert.ok(createPlanOutcome?.planUri?.startsWith('file://'), 'accepted outcome includes planUri');
    assert.ok(res1.replyText.includes('已生成计划「**缓存层重构计划**」'), 'streaming card replyText shows plan header');
    assert.ok(res1.replyText.includes('## 详细设计'), 'streaming card replyText includes plan body directly');
    assert.equal(deliveredFiles.length, 0, '.plan.md file is NOT auto-sent during plan generation (user controls file sending via button)');

    // Verify .plan.md file was saved under ~/.cursor/plans and NOT inside workspaceDir
    assert.deepEqual(readdirSync(workspaceDir), [], 'workspace git directory is never polluted with plan files');
    const plansDir = join(tmpDir, '.cursor', 'plans');
    assert.ok(existsSync(plansDir), '~/.cursor/plans directory was created');
    const planFiles = readdirSync(plansDir).filter((f) => f.endsWith('.plan.md'));
    assert.equal(planFiles.length, 1, 'one .plan.md file written to ~/.cursor/plans');
    const diskMarkdown = readFileSync(join(plansDir, planFiles[0]), 'utf8');
    assert.ok(diskMarkdown.includes('# 缓存层重构计划'), '.plan.md contains title');
    assert.ok(diskMarkdown.includes('封装 RedisClient'), '.plan.md contains todo checklist and body');

    // Verify plan/created event was emitted and tailElements renders both "开始执行计划" (with native Feishu icon) and "发送 xxx.plan.md" buttons
    const planCreatedEvt = sessionEvents.find((e) => e.type === 'plan/created');
    assert.ok(planCreatedEvt?.data?.filePath, 'plan/created session event emitted with filePath');
    const { tailElements } = await import('../dist/channels/feishu/bridge/reply/tail.js');
    const { turnHandlers } = await import('../dist/channels/feishu/commands/handlers/turn.js');
    const tail = tailElements({
      planArtifact: planCreatedEvt.data,
      scope: { conversationKey: 'oc_plan_chat', sessionId },
    });
    const artifactRow = tail.find((el) => el.element_id === 'reply_artifacts');
    assert.ok(artifactRow, 'reply_artifacts row rendered at card tail');
    assert.equal(artifactRow.columns.length, 2, 'renders both execute_plan_btn and send_file_0 button');
    assert.equal(artifactRow.columns[0].elements[0].element_id, 'execute_plan_btn', 'first button is execute_plan_btn');
    assert.deepEqual(
      artifactRow.columns[0].elements[0].icon,
      { tag: 'standard_icon', token: 'play_filled' },
      'execute_plan_btn uses Feishu native play_filled standard_icon',
    );
    assert.equal(
      artifactRow.columns[0].elements[0].text.content,
      '开始执行计划',
      'execute_plan_btn uses clean text without emoji',
    );
    assert.equal(artifactRow.columns[1].elements[0].element_id, 'send_file_0', 'second button is send_file_0 for .plan.md');

    // Verify clicking "发送 xxx.plan.md" button via doSend works for ~/.cursor/plans/*.plan.md outside workspaceDir
    let sentPathFile = null;
    const sendCardRes = await turnHandlers.doSend.call(
      {
        boundSession: () => sessionId,
        router: { sessionCwd: async () => ({ cwd: workspaceDir }) },
        artifacts: {
          sendPath: async (_chatId, file) => {
            sentPathFile = file;
            return { ok: true, uploaded: true };
          },
        },
        log: { info() {}, warn() {}, debug() {}, error() {} },
      },
      'oc_plan_chat',
      planCreatedEvt.data.filePath,
      { message: { messageId: 'om_card_1' }, replyToCard: true },
    );
    assert.ok(String(sendCardRes?.config?.summary?.content ?? '').startsWith('已发送'), 'doSend allows ~/.cursor/plans/*.plan.md');
    assert.ok(sentPathFile?.path?.endsWith(planCreatedEvt.data.fileName), 'doSend resolved the .plan.md file');

    // Verify clicking "▶️ 开始执行计划" (or replying in chat) switches session to agent mode and executes the plan
    assert.equal(cursor.sessions.get(sessionId).mode, 'plan', 'session remains in plan mode until user triggers execution');
    assert.ok(cursor.sessions.get(sessionId).pendingPlan, 'pendingPlan is stored on session record');
    const turnExec = await cursor.prompt({ sessionId, text: '同意，请加上单元测试' });
    const resExec = await turnExec.done;
    assert.equal(cursor.sessions.get(sessionId).mode, 'agent', 'session automatically switched from plan to agent mode');
    assert.equal(sessionModeOf(modeHub, sessionId), undefined, 'mode resolver reports no tag once the plan hands over to Agent');
    assert.ok(modeHistory.includes('agent'), 'session/set_mode agent was sent to cursor-agent');
    assert.equal(promptHistory.length, 2, 'planning prompt + execution prompt both ran');
    assert.ok(promptHistory[1].includes('用户已批准计划「缓存层重构计划」'), 'execution prompt references approved plan');
    assert.ok(promptHistory[1].includes('请加上单元测试'), 'execution prompt includes custom note');
    assert.equal(resExec.replyText, '已按照计划完成 Redis 缓存改造与单元测试。');

    // Now test fallback text plan in Plan mode (when model outputs Markdown plan without calling create_plan)
    await cursor.selectMode(sessionId, 'plan');
    const turn2 = await cursor.prompt({ sessionId, text: '帮我设计接口限流方案' });
    await turn2.done;
    assert.ok(cursor.sessions.get(sessionId).pendingPlan, 'fallback text plan in Plan mode also saves .plan.md and sets pendingPlan');
    assert.equal(cursor.sessions.get(sessionId).mode, 'plan', 'still in plan mode before user approves');

    // Multi-turn in Plan mode: user sends follow-up question / modification request while still in Plan mode
    const eventsBeforeFollowUp = sessionEvents.filter((e) => e.type === 'plan/created').length;
    const turnFollowUp = await cursor.prompt({ sessionId, text: '限流阈值这块我们用动态配置中心下发怎么样？' });
    const resFollowUp = await turnFollowUp.done;
    assert.equal(cursor.sessions.get(sessionId).mode, 'plan', 'remains in plan mode after follow-up discussion');
    assert.ok(cursor.sessions.get(sessionId).pendingPlan, 'pendingPlan is preserved across multi-turn Plan conversations');
    assert.equal(cursor.sessions.get(sessionId).pendingPlan.name, '接口限流方案', 'follow-up Q&A with headings/lists does not overwrite existing pendingPlan');
    assert.ok(resFollowUp.replyText.includes('### 动态配置中心下发方案说明'), 'follow-up Q&A with >240 chars & headings/lists is not swallowed as duplicate plan markdown');
    assert.ok(promptHistory[3].includes('AskQuestion'), 'follow-up Plan prompt reminds model to use AskQuestion when clarification is needed');
    const eventsAfterFollowUp = sessionEvents.filter((e) => e.type === 'plan/created').length;
    assert.ok(
      eventsAfterFollowUp > eventsBeforeFollowUp,
      'plan/created is emitted on every Plan mode turn so Execute and Send buttons stay on every streaming card',
    );

    // User replies in Feishu chat: "同意，按这个计划执行，先上灰度环境"
    const turn3 = await cursor.prompt({ sessionId, text: '同意，按这个计划执行，先上灰度环境' });
    const res3 = await turn3.done;
    assert.equal(cursor.sessions.get(sessionId).mode, 'agent', 'typing approval in chat automatically switches session to agent mode');
    assert.equal(cursor.sessions.get(sessionId).pendingPlan, undefined, 'pendingPlan cleared after execution');
    assert.ok(promptHistory[4].includes('<approved-plan>'), 'chat approval injects approved plan markdown into agent execution prompt');
    assert.ok(promptHistory[4].includes('先上灰度环境'), 'chat approval preserves user additional instructions');
    assert.equal(res3.replyText, '已按接口限流方案落地实现。');

    // Verify per-session mode isolation: switching session 1 to `plan` does NOT infect newly created
    // session 2 or another existing session, nor does it leave `state.presetFor(chatId)` stuck on `plan`.
    await cursor.selectMode(sessionId, 'plan');
    assert.equal(cursor.sessions.get(sessionId).mode, 'plan', 'session 1 switched to plan');
    const created2 = await cursor.create({ cwd: workspaceDir });
    const sessionId2 = created2.id || created2.sessionId;
    assert.equal(
      cursor.sessions.get(sessionId2).mode,
      'agent',
      'newly created session 2 defaults to agent mode even when session 1 is in plan mode',
    );
    assert.equal(
      cursor.sessions.get(sessionId).mode,
      'plan',
      'session 1 remains in plan mode independently',
    );

    cursor.dispose();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════════
// 11. Cross-Audit Hardening Regressions (HITL chat-text answer, AcpClient hitl reset,
//     fenced code truncation & tail pass, pendingPlan lifecycle, stream/turn ordering)
// ═══════════════════════════════════════════════════════════════════════════════════
console.log('\n── 11. Cross-Audit Hardening Regressions ──');

await test('Cross-Audit: HitlBridge chat-text answer, AcpClient hitl counter reset, fenced code safety, and pendingPlan cleanup', async () => {
  const { HitlBridge } = await import('../dist/channels/feishu/bridge/hitl.js');
  const { AcpClient } = await import('../dist/engines/acp/client.js');
  const { boundAnswer, holdUnstableTail } = await import('../dist/channels/feishu/cards/stream/index.js');
  const { OutboundBridge } = await import('../dist/channels/feishu/bridge/outbound.js');

  // 1. HitlBridge.resolvePendingQuestionByText resolves waiting question without deadlocking turn
  const settledCards = [];
  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    config: { hitlQuestions: true, hitlTimeoutMs: 30_000 },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    connection: {
      channel: {
        send: async () => ({ messageId: 'om_q_card_1' }),
        updateCard: async (mid, card) => settledCards.push({ mid, card }),
      },
    },
    router: { conversationFor: () => 'oc_chat_audit' },
    replies: {
      chatIdOf: () => 'oc_chat_audit',
      noteInteraction() {},
      setFeedTimeSensitive() {},
    },
    toolCalls: () => undefined,
    workspaces: undefined,
  });

  const qPromise = hitl.handleQuestion(
    {
      sessionId: 'cursor:audit-1',
      questions: [
        {
          id: 'q_db',
          question: '使用哪个数据库？',
          options: [
            { id: 'pg', label: 'PostgreSQL' },
            { id: 'mysql', label: 'MySQL' },
          ],
        },
      ],
    },
    async () => ({ answers: [] }),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hitl.pending.size, 1, 'question is waiting in HitlBridge');
  const consumed = hitl.resolvePendingQuestionByText('oc_chat_audit', 'PostgreSQL');
  assert.equal(consumed, true, 'plain chat text matched and resolved pending question');
  const qOutcome = await qPromise;
  assert.deepEqual(
    qOutcome,
    { answers: [{ id: 'q_db', selected: ['PostgreSQL'] }] },
    'matched option label via chat text',
  );
  assert.equal(hitl.pending.size, 0, 'pending question removed after text answer');

  // 2. AcpClient resets pendingHitlCount on failAllPending and returns cancelled on empty ask_question answers
  const acpSent = [];
  const acp = new AcpClient({
    name: 'cursor',
    command: 'cursor-agent',
    onQuestionRequest: async () => ({ answers: [] }),
  });
  acp.sendJson = (p) => acpSent.push(p);
  acp.pendingHitlCount = 3;
  acp.failAllPending(new Error('crash'));
  assert.equal(acp.pendingHitlCount, 0, 'failAllPending resets pendingHitlCount to 0');

  await acp.handleServerRequest(77, 'cursor/ask_question', {
    sessionId: 'raw-s',
    toolCallId: 'tc_77',
    questions: [{ id: 'q1', prompt: 'test?' }],
  });
  assert.equal(
    acpSent.find((p) => p.id === 77)?.result?.outcome?.outcome,
    'cancelled',
    'empty answers array on cursor/ask_question resolves as cancelled instead of fake empty answer',
  );

  // 3. boundAnswer closes unclosed code fence when truncating, and holdUnstableTail preserves pipes inside code blocks
  const hugeCode = '```js\n' + 'const x = 1 | 2;\n'.repeat(2000) + '```';
  const bounded = boundAnswer(hugeCode);
  const fenceCount = (bounded.match(/^```/gm) || []).length;
  assert.equal(fenceCount % 2, 0, 'truncated code block has balanced closing fence');

  const openFenceWithPipe = '```sh\ncat file.txt | grep foo |';
  assert.equal(
    holdUnstableTail(openFenceWithPipe),
    openFenceWithPipe,
    'holdUnstableTail does not strip trailing pipe inside an open fenced code block',
  );

  // 4. OutboundBridge.dispatchAssistantStream serializes behind an active sessionChain promise
  const order = [];
  let releaseTurnStart;
  const turnStartGate = new Promise((r) => {
    releaseTurnStart = r;
  });
  const eb = new OutboundBridge({
    ctx: { on: () => () => {}, get: () => undefined },
    router: { conversationFor: () => 'oc_chain_test', sessionCwd: async () => ({}) },
    replies: {
      ensure: () => {},
      appendText: () => order.push('appendText'),
      resetForAttempt: () => {},
      clearError: () => {},
    },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  eb.sessionChain.set(
    's_chain',
    turnStartGate.then(() => {
      order.push('turn/start');
    }),
  );
  eb.dispatchAssistantStream({
    agent: { id: 's_chain' },
    frame: { type: 'chunk', turn: 1, step: 1, chunk: { type: 'text-delta', text: 'hello' } },
  });
  assert.deepEqual(order, [], 'stream chunk waits behind in-flight turn/start in sessionChain');
  releaseTurnStart();
  await eb.sessionChain.get('s_chain');
  assert.deepEqual(order, ['turn/start', 'appendText'], 'stream chunk runs strictly after turn/start completes');
});

await test('workspace changes: a turn that commits its own work still reports what it changed', async () => {
  const { execFileSync } = await import('node:child_process');
  const { StandaloneWorkspaceChanges } = await import('../dist/gateway/services.js');
  const dir = mkdtempSync(join(tmpdir(), 'feishu-changes-commit-'));
  // Commit dates are pinned: a commit "from before the turn" must really predate it, whatever the clock.
  const git = (args, date) =>
    execFileSync('git', args, {
      cwd: dir,
      env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
    });
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    writeFileSync(join(dir, 'b.txt'), 'two\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'init'], '2020-01-01T00:00:00Z');
    const ws = new StandaloneWorkspaceChanges();
    const sid = 'claude:s_commit';

    // Turn 1 edits a.txt, creates c.txt and commits both; b.txt is left dirty and uncommitted.
    await ws.beginTurn(sid, dir);
    writeFileSync(join(dir, 'a.txt'), 'one\nedited in turn\n');
    writeFileSync(join(dir, 'c.txt'), 'new file\n');
    writeFileSync(join(dir, 'b.txt'), 'two\nleft dirty\n');
    git(['add', 'a.txt', 'c.txt']);
    git(['commit', '-q', '-m', 'turn work']);
    const committed = await ws.capture(sid, dir, 1, { touchedFiles: [], hadShellCalls: true });
    const paths = (committed?.files ?? []).map((f) => f.path).sort();
    assert.deepEqual(paths, ['a.txt', 'b.txt', 'c.txt'], 'committed and uncommitted edits of the turn are both reported');
    assert.match(committed.files.find((f) => f.path === 'a.txt').diff ?? '', /\+edited in turn/, 'the committed file keeps its diff');

    // Turn 2 only brings in a commit dated before the turn (a pull/checkout): not this turn's change.
    git(['stash', '-q']);
    await ws.beginTurn(sid, dir);
    writeFileSync(join(dir, 'd.txt'), 'from upstream\n');
    git(['add', 'd.txt']);
    git(['commit', '-q', '-m', 'upstream'], '2020-01-02T00:00:00Z');
    const pulled = await ws.capture(sid, dir, 2, { touchedFiles: [], hadShellCalls: true });
    assert.equal(pulled, undefined, 'commits older than the turn are not reported as its changes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('Message Recall: cascades bot message deletion, cancels HITL, rewinds session, and restores workspace files', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readFileSync, existsSync } = await import('node:fs');
  const { InboundBridge } = await import('../dist/channels/feishu/bridge/inbound.js');
  const { ReplyManager } = await import('../dist/channels/feishu/bridge/reply/index.js');
  const { HitlBridge } = await import('../dist/channels/feishu/bridge/hitl.js');
  const { StandaloneWorkspaceChanges } = await import('../dist/gateway/services.js');

  // 1. Test StandaloneWorkspaceChanges snapshot & restoreToTurn
  const gitTmp = mkdtempSync(join(tmpdir(), 'feishu-recall-git-'));
  try {
    execFileSync('git', ['init'], { cwd: gitTmp });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitTmp });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitTmp });
    writeFileSync(join(gitTmp, 'a.txt'), 'initial-a\n');
    writeFileSync(join(gitTmp, 'b.txt'), 'initial-b\n');
    execFileSync('git', ['add', '.'], { cwd: gitTmp });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitTmp });

    const wsChanges = new StandaloneWorkspaceChanges(() => ({
      cursor: { sessions: new Map([['cursor:s_recall_test', { cwd: gitTmp }]]) },
      dsh: { sessions: new Map() },
    }));
    const sid = 'cursor:s_recall_test';

    // Turn 0 modifies a.txt
    await wsChanges.beginTurn(sid, gitTmp);
    writeFileSync(join(gitTmp, 'a.txt'), 'turn0-a\n');
    await wsChanges.capture(sid);

    // Turn 1 modifies a.txt again, modifies b.txt, and creates untracked c.txt
    await wsChanges.beginTurn(sid, gitTmp);
    writeFileSync(join(gitTmp, 'a.txt'), 'turn1-a\n');
    writeFileSync(join(gitTmp, 'b.txt'), 'turn1-b\n');
    writeFileSync(join(gitTmp, 'c.txt'), 'turn1-c\n');
    await wsChanges.capture(sid);

    // Recall Turn 1 (steps = 1, targetTurnIndex = 1): should restore a.txt to 'turn0-a\n', b.txt to 'initial-b\n', and delete c.txt
    const r1 = await wsChanges.restoreToTurn(sid, { steps: 1, targetTurnIndex: 1, cwd: gitTmp });
    assert.ok(r1.restoredFiles >= 3, 'restores modified and untracked files from Turn 1');
    assert.equal(readFileSync(join(gitTmp, 'a.txt'), 'utf8'), 'turn0-a\n', 'a.txt restored to Turn 0 state');
    assert.equal(readFileSync(join(gitTmp, 'b.txt'), 'utf8'), 'initial-b\n', 'b.txt restored to HEAD state');
    assert.ok(!existsSync(join(gitTmp, 'c.txt')), 'untracked c.txt created in Turn 1 is removed');

    // Recall Turn 0 (steps = 1, targetTurnIndex = 0): should restore a.txt to 'initial-a\n'
    const r0 = await wsChanges.restoreToTurn(sid, { steps: 1, targetTurnIndex: 0, cwd: gitTmp });
    assert.ok(r0.restoredFiles >= 1, 'restores files from Turn 0');
    assert.equal(readFileSync(join(gitTmp, 'a.txt'), 'utf8'), 'initial-a\n', 'a.txt restored to clean HEAD state');
  } finally {
    rmSync(gitTmp, { recursive: true, force: true });
  }

  // 2. Test InboundBridge.onMessageRecalled cascading bot messages, HITL, queue, and router.rewindSession
  const deletedMessages = [];
  const rewoundCalls = [];
  let abortedConv = null;

  const mockOpenApi = {
    deleteMessage: async (msgId) => {
      deletedMessages.push(msgId);
    },
  };
  const mockConnection = {
    channel: {
      send: async () => ({ messageId: 'om_bot_new' }),
      updateCard: async () => {},
    },
  };
  const mockState = {
    sessionFor: () => 'cursor:s_123',
  };
  const mockRouter = {
    conversationKey: ({ chatId }) => chatId,
    conversationFor: () => 'oc_recall_chat',
    abort: async (ck) => {
      abortedConv = ck;
    },
    actOnQueued: async () => {},
    rewindSession: async (ck, opts) => {
      rewoundCalls.push({ ck, ...opts });
      return { rewound: true, sessionId: 'cursor:s_123', restoredFiles: 2 };
    },
  };

  const replies = new ReplyManager({
    connection: mockConnection,
    openApi: mockOpenApi,
    router: mockRouter,
    log: quietLog,
  });

  const hitl = new HitlBridge({
    ctx: { on: () => () => {} },
    connection: mockConnection,
    openApi: mockOpenApi,
    router: mockRouter,
    replies,
    state: mockState,
    getConfig: () => ({ approvalMode: 'all' }),
    log: quietLog,
  });

  const inbound = new InboundBridge({
    config: {},
    openApi: mockOpenApi,
    log: quietLog,
    connection: mockConnection,
    router: mockRouter,
    replies,
    commands: { match: () => null },
    state: mockState,
    hitl,
  });

  // Simulate Turn 0 (completed): user sent om_user_0, bot replied with om_bot_card_0 and om_bot_img_0
  const entry0 = replies.recordTurnEntry('oc_recall_chat', {
    userMessageId: 'om_user_0',
    sessionId: 'cursor:s_123',
    botMessageIds: ['om_bot_card_0', 'om_bot_img_0'],
  });
  entry0.finished = true;

  // Simulate Turn 1 (completed): user sent om_user_1, bot replied with om_bot_card_1
  const entry1 = replies.recordTurnEntry('oc_recall_chat', {
    userMessageId: 'om_user_1',
    sessionId: 'cursor:s_123',
    botMessageIds: ['om_bot_card_1'],
  });
  entry1.finished = true;

  // Simulate Turn 2 (currently running with an open card om_bot_card_2 and a standalone HITL card om_bot_hitl_2)
  replies.noteTrigger('oc_recall_chat', {
    chatId: 'oc_recall_chat',
    messageId: 'om_user_2',
    promptText: 'wrong message',
  });
  const state2 = replies.newState({ conversationKey: 'oc_recall_chat', sessionId: 'cursor:s_123' });
  state2.messageId = 'om_bot_card_2';
  state2.botMessageIds.add('om_bot_card_2');
  replies.noteBotMessage('oc_recall_chat', 'om_bot_card_2');

  let hitlSettled = null;
  hitl.pending.set('tok_recall_test', {
    kind: 'question',
    conversationKey: 'oc_recall_chat',
    sessionId: 'cursor:s_123',
    messageId: 'om_bot_hitl_2',
    presented: { inline: false, messageId: 'om_bot_hitl_2' },
    answer: (val) => {
      hitlSettled = val;
    },
  });

  // A recall this bot never accepted — another bot's message, or a panel that bot deleted — must not
  // abort the turn that is running here.
  await inbound.onMessageRecalled({
    event: {
      message_id: 'om_other_bot',
      chat_id: 'oc_recall_chat',
    },
  });
  assert.equal(abortedConv, null, 'another bot’s recall does not abort this turn');
  assert.equal(deletedMessages.length, 0, 'and does not delete this bot’s cards');
  assert.equal(rewoundCalls.length, 0, 'and does not rewind this session');

  // User recalls om_user_1 (Turn 1), which should cascade to Turn 1 AND Turn 2!
  await inbound.onMessageRecalled({
    event: {
      message_id: 'om_user_1',
      chat_id: 'oc_recall_chat',
    },
  });

  assert.equal(abortedConv, 'oc_recall_chat', 'aborts active turn in conversation');
  assert.ok(hitlSettled !== null, 'cancels pending HITL question');
  assert.ok(deletedMessages.includes('om_bot_card_1'), 'deletes Turn 1 bot card');
  assert.ok(deletedMessages.includes('om_bot_card_2'), 'deletes Turn 2 active bot card');
  assert.ok(deletedMessages.includes('om_bot_hitl_2'), 'deletes Turn 2 standalone HITL card');
  assert.ok(!deletedMessages.includes('om_bot_card_0'), 'preserves Turn 0 bot card before recalled message');
  assert.ok(!deletedMessages.includes('om_bot_img_0'), 'preserves Turn 0 bot image before recalled message');
  assert.equal(rewoundCalls.length, 1, 'calls router.rewindSession once');
  assert.equal(rewoundCalls[0].steps, 2, 'rewinds 2 turns (Turn 1 and Turn 2)');
  assert.equal(rewoundCalls[0].targetTurnIndex, 1, 'rewinds to targetTurnIndex 1');
  assert.equal(rewoundCalls[0].restoreFiles, true, 'requests workspace file restoration');

  // An id this bot never indexed stays that bot's business, even when this chat still has history.
  // Guessing "the latest turn" is what used to rewind a sibling bot.
  await inbound.onMessageRecalled({
    event: {
      message_id: 'om_user_unindexed_before_reload',
      chat_id: 'oc_recall_chat',
    },
  });
  assert.ok(!deletedMessages.includes('om_bot_card_0'), 'an unknown recall leaves Turn 0’s card');
  assert.ok(!deletedMessages.includes('om_bot_img_0'), 'and leaves Turn 0’s image');
  assert.equal(rewoundCalls.length, 1, 'and does not rewind again');

  // Verify Cursor ACP preload CJS script is valid plain JavaScript (no leaked TS generics)
  const vm = await import('node:vm');
  const { CursorEngine } = await import('../dist/engines/cursor/driver.js');
  const cursorEng = new CursorEngine({ log: quietLog, getConfig: () => ({}) });
  const preloadPath = cursorEng.ensureCompactPreloadFile();
  assert.ok(preloadPath, 'preload file generated');
  const preloadCode = readFileSync(preloadPath, 'utf8');
  assert.doesNotThrow(() => new vm.Script(preloadCode, { filename: preloadPath }), 'preload CJS parses cleanly as plain JS');
});

await test('Cursor group-chat unauthenticated/expired login auto-opens browser, renders open_url button, and auto-resumes on login completion + unified model/gateway error diagnostics', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { EngineHub } = await import('../dist/engines/hub.js');
  const { CursorEngine } = await import('../dist/engines/cursor/index.js');
  const { OutboundBridge } = await import('../dist/channels/feishu/bridge/outbound.js');
  const { finalizedCard } = await import('../dist/channels/feishu/cards/stream/index.js');
  const { formatEngineError, formatModelApplyWarning } = await import('../dist/engines/diagnostics.js');

  // 1. Verify actionable Chinese diagnostics for model config, gateway ECONNREFUSED, context length, SSL, and auth errors
  const claudeModelErr = formatEngineError(
    new Error('404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-opus-99-typo not found"}}'),
    { engine: 'claude', model: 'claude-opus-99-typo' },
  );
  assert.match(claudeModelErr, /模型配置不可用.*claude-opus-99-typo/);
  assert.match(claudeModelErr, /\/model/);
  assert.match(claudeModelErr, /settings\.json/);

  const gatewayRefusedErr = formatEngineError(
    new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:3456'),
    { engine: 'claude' },
  );
  assert.match(gatewayRefusedErr, /127\.0\.0\.1:3456/);
  assert.match(gatewayRefusedErr, /ANTHROPIC_BASE_URL/);

  const ctxLimitErr = formatEngineError(new Error('invalid_request_error: prompt is too long: 215000 tokens > 200000 maximum'));
  assert.match(ctxLimitErr, /\/compact/);
  assert.match(ctxLimitErr, /\/model 1m/);

  const paramErr = formatEngineError(new Error('invalid_request_error: Unsupported parameter: reasoning_effort'), {
    engine: 'codex',
    model: 'gpt-4o-mini',
  });
  assert.match(paramErr, /思考强度/);

  const tlsErr = formatEngineError(new Error('request failed: UNABLE_TO_VERIFY_LEAF_SIGNATURE'), { engine: 'cursor' });
  assert.match(tlsErr, /tlsRelaxed/);

  const applyWarn = formatModelApplyWarning('Model not allowed by team policy', { engine: 'cursor', model: 'opus-max' });
  assert.match(applyWarn, /opus-max.*\/model/);

  // 2. Verify Cursor unauthenticated/expired login inside a GROUP chat (no prior P2P chat!)
  const tempDir = mkdtempSync(join(tmpdir(), 'feishu-cursor-group-auth-'));
  const browserOpened = [];
  let cursorLoggedIn = false;
  let loginProc;

  const cursorEngine = new CursorEngine({
    log: quietLog,
    env: { HOME: tempDir, DSH_PROFILE_DIR: tempDir },
    getConfig: () => ({ defaultWorkspace: tempDir }),
    onBrowserOpen: (url) => browserOpened.push(url),
    spawnImpl: (_cmd, args) => {
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.killed = false;
      proc.exitCode = null;
      proc.kill = () => {
        proc.killed = true;
        proc.exitCode = 0;
        proc.emit('close', 0, null);
        return true;
      };
      if (args[0] === 'login') {
        loginProc = proc;
        setImmediate(() => {
          proc.stdout.write('Waiting for browser authentication...\nOpen a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=group_test_123\n');
        });
        return proc;
      }
      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const send = (payload) => proc.stdout.write(`${JSON.stringify(payload)}\n`);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (msg.method === 'authenticate') {
            if (!cursorLoggedIn) {
              send({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: 'Failed to open browser for login. Please visit: https://cursor.com/loginDeepControl?challenge=fallback' },
              });
            } else {
              send({ jsonrpc: '2.0', id: msg.id, result: {} });
            }
          } else if (msg.method === 'session/new' || msg.method === 'session/load') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cursor-raw-group-1' } });
          } else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'cursor-raw-group-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '群聊登录后自动续跑回答成功！' },
                },
              },
            });
            setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), 15);
          }
        }
      });
      return proc;
    },
  });

  const hub = new EngineHub({
    log: quietLog,
    env: { HOME: tempDir, DSH_PROFILE_DIR: tempDir },
    getConfig: () => ({ defaultEngine: 'cursor', defaultWorkspace: tempDir }),
    cursorEngine,
  });
  // Wire hub callbacks into pre-constructed cursorEngine
  cursorEngine.emitStream = (p) => hub.emitStream(p);
  cursorEngine.emitSessionEvent = (s, e) => hub.emitSessionEvent(s, e);
  cursorEngine.onAuthCompleted = (p) => hub.emitAuthCompleted(p);
  cursorEngine.onAuthStatus = (st) => hub.detector.updateAuthStatus('cursor', st);

  const created = await cursorEngine.create({ cwd: tempDir, title: '直接拉进群的会话' });
  const groupConvKey = 'oc_group_direct_first';
  const finalizedHistory = [];
  const rolledOver = [];
  let activeFlag = false;
  let accumulatedText = '';

  const mockReplies = {
    isActive: () => activeFlag,
    ensure: () => { activeFlag = true; },
    markTurnStarted: () => { activeFlag = true; },
    rollover: (info) => {
      activeFlag = true;
      accumulatedText = '';
      rolledOver.push(info);
    },
    appendText: (_k, t) => { accumulatedText += t; },
    currentText: () => accumulatedText,
    setText: (_k, t) => { accumulatedText = t; },
    finalize: (_k, opts) => {
      activeFlag = false;
      finalizedHistory.push({ ...opts, text: accumulatedText });
    },
    trackModel: (_k, p) => p,
  };
  const controller = hub.wrapController({ isStandalone: true });
  const mockRouter = {
    conversationFor: (sid) => (sid === created.sessionId ? groupConvKey : undefined),
    boundSession: (ck) => (ck === groupConvKey ? created.sessionId : undefined),
    controller,
  };
  const outbound = new OutboundBridge({
    ctx: hub.ctx,
    log: quietLog,
    router: mockRouter,
    replies: mockReplies,
  });
  outbound.register();

  // Step A: User speaks in group chat before ever logging into Cursor -> auto-opens browser & finishes with login URL + button
  const firstTurn = await controller.prompt({ sessionId: created.sessionId, text: '群里第一句话：帮我查下配置' });
  const firstOutcome = await firstTurn.done;
  assert.equal(firstOutcome.status, 'failed');
  assert.deepEqual(browserOpened, ['https://cursor.com/loginDeepControl?challenge=group_test_123'], 'auto-opened browser for group chat Cursor login');
  assert.equal(finalizedHistory.length, 1);
  assert.equal(finalizedHistory[0].reason, 'error');
  assert.match(finalizedHistory[0].errorText, /https:\/\/cursor\.com\/loginDeepControl\?challenge=group_test_123/);

  // Verify terminal error card renders safe per-line <font> tags AND a native primary 「打开登录页面」 button alongside 「重试」
  const errCardJson = JSON.stringify(
    finalizedCard({
      outcome: 'error',
      errorText: finalizedHistory[0].errorText,
      recovery: { cardId: 'c1', sessionId: created.sessionId, prompt: '群里第一句话：帮我查下配置' },
    }),
  );
  assert.ok(errCardJson.includes('打开登录页面'), 'error card includes primary 打开登录页面 button');
  assert.ok(errCardJson.includes('auth_open_btn'), 'error card mounts auth_open_btn element');
  assert.ok(errCardJson.includes('retry_button'), 'error card retains retry_button');

  // Step B: User finishes clicking login in browser -> Cursor login process exits 0 -> auto-resumes group chat prompt!
  cursorLoggedIn = true;
  loginProc.exitCode = 0;
  loginProc.emit('close', 0, null);
  // The resumed turn runs a real ACP round-trip (15ms in this fake); on a busy CI runner a fixed
  // sleep is a coin flip. Wait for the outcome instead, up to a generous bound.
  for (let waited = 0; waited < 3_000 && finalizedHistory.length < 2; waited += 20) {
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.equal(rolledOver.length, 1, 'OutboundBridge rolled over a fresh card upon login completion');
  assert.equal(finalizedHistory.length, 2, 'auto-resumed turn completed automatically');
  assert.equal(finalizedHistory[1].reason, 'completed');
  assert.equal(finalizedHistory[1].text, '群聊登录后自动续跑回答成功！');

  outbound.dispose();
  hub.dispose();
  await cursorEngine.saveChain;
  rmSync(tempDir, { recursive: true, force: true });
});

await test('DSH /stop root-cause fixes: Desktop RPC stop (goal pause + queue drain + job kill + subagent interrupt + HITL cancel + wakeup guard), ACP bridge patch, and init-phase abort', async () => {
  const { PassThrough } = await import('node:stream');
  const { DshEngine } = await import('../dist/engines/dsh/index.js');
  const { DSH_HITL_BRIDGE_PATCH_YAML } = await import('../dist/engines/dsh/patch.js');
  const { EngineHub } = await import('../dist/engines/hub.js');
  const { createGatewayHostServices } = await import('../dist/gateway/services.js');
  const { SessionRouter } = await import('../dist/channels/feishu/bridge/session/router.js');
  const { openState } = await import('../dist/shared/store.js');

  const tempDir = mkdtempSync(join(tmpdir(), 'feishu-dsh-stop-test-'));
  try {
    // ── Part 1: Verify DSH_HITL_BRIDGE_PATCH_YAML runtime behavior inside a simulated DSH subprocess ──
    const jsStartIdx = DSH_HITL_BRIDGE_PATCH_YAML.indexOf('((ctx) =>');
    assert.ok(jsStartIdx > 0, 'patch contains embedded JS IIFE');
    const rawPatchBlock = DSH_HITL_BRIDGE_PATCH_YAML.slice(jsStartIdx)
      .split('\n')
      .map((line) => line.replace(/^ {4}/, ''))
      .join('\n');

    const fakeStdin = new PassThrough();
    const fakeStdoutLines = [];
    const rootListeners = new Map();
    const parallelCalls = [];
    const cancelledAgentCalls = [];
    const killedJobs = [];
    const pausedGoals = [];
    let currentGoal = {
      id: 'goal-acp-1',
      revision: 2,
      objective: '持续重构并跑通所有集成测试',
      phase: 'active',
      activation: 'armed',
      roundsStarted: 1,
      maxGoalRounds: 10,
    };

    const nextTurnInbox = [{ id: 'queued-1', source: { kind: 'user' } }];
    const injectedMessages = [];
    const fakeAgent = {
      id: 'session-acp-uuid-1',
      status: 'running',
      session: { id: 'session-acp-uuid-1', header: { id: 'session-acp-uuid-1', cwd: tempDir } },
      inbox: {
        get hasPending() {
          return nextTurnInbox.length > 0;
        },
        get nextTurn() {
          return nextTurnInbox;
        },
        remove(msgId) {
          const idx = nextTurnInbox.findIndex((m) => m.id === msgId);
          if (idx >= 0) nextTurnInbox.splice(idx, 1);
        },
      },
      inject(msg) {
        injectedMessages.push(msg);
      },
      cancel(cause, opts) {
        cancelledAgentCalls.push({ cause, opts });
        if (!opts?.keepInbox) {
          nextTurnInbox.splice(0);
        }
        fakeAgent.status = 'idle';
      },
    };

    const fakeJobsList = [
      { id: 'job-bg-1', owner: 'session-acp-uuid-1', kind: 'bash', label: 'npm test', status: 'running' },
    ];

    const fakeGlobal = {
      Map,
      Set,
      Array,
      Object,
      Error,
      Number,
      String,
      Date,
      Math,
      JSON,
      Promise,
      AbortController,
      process: {
        stdin: fakeStdin,
        stdout: {
          write(chunk) {
            for (const l of String(chunk).split('\n').filter(Boolean)) {
              fakeStdoutLines.push(JSON.parse(l));
            }
          },
        },
      },
    };

    const fakePatchCtx = {
      root: {
        on(event, handler) {
          const list = rootListeners.get(event) ?? [];
          list.push(handler);
          rootListeners.set(event, list);
          return () => {};
        },
        async parallel(event, payload) {
          parallelCalls.push({ event, payload });
        },
        get(serviceName) {
          if (serviceName === 'agents') {
            return {
              get: (id) => (id === 'session-acp-uuid-1' ? fakeAgent : undefined),
            };
          }
          if (serviceName === 'goals') {
            return {
              get: () => currentGoal,
              pause: (_agent, ref) => {
                pausedGoals.push(ref);
                currentGoal = { ...currentGoal, revision: ref.revision + 1, phase: 'paused', activation: 'disarmed' };
                return currentGoal;
              },
              resume: (_agent, ref) => {
                currentGoal = { ...currentGoal, revision: ref.revision + 1, phase: 'active', activation: 'armed' };
                return currentGoal;
              },
            };
          }
          if (serviceName === 'jobs') {
            return {
              list: () => fakeJobsList,
              kill: (id, caller, reason) => {
                killedJobs.push({ id, caller, reason });
                const found = fakeJobsList.find((j) => j.id === id);
                if (found) found.status = 'killed';
              },
            };
          }
          if (serviceName === 'sessions') {
            return { flush: async () => {} };
          }
          return undefined;
        },
      },
    };

    const patchRunner = new Function('globalThis', 'ctx', `return ${rawPatchBlock}`);
    patchRunner(fakeGlobal, fakePatchCtx);

    // 1a. Verify user-questions cancellation rejects with UserQuestionError(ASK_ABORTED) instead of calling next()!
    let nextWasCalled = false;
    const qHandler = rootListeners.get('user-questions/request')[0];
    const qPromise = qHandler(
      {
        id: 'q_stop_1',
        agent: fakeAgent,
        questions: [{ id: 'q1', question: '继续吗？' }],
      },
      async () => {
        nextWasCalled = true;
        return { answers: [] };
      },
    );
    assert.ok(
      fakeStdoutLines.some((m) => m.method === 'dsh/user_question' && m.params?.requestId === 'q_stop_1'),
      'emitted dsh/user_question notification',
    );
    fakeStdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'dsh/user_question_answer', params: { requestId: 'q_stop_1', cancelled: true, error: 'cancelled' } })}\n`);
    let caughtQErr = null;
    try {
      await qPromise;
    } catch (err) {
      caughtQErr = err;
    }
    assert.equal(nextWasCalled, false, 'cancelled user question MUST NOT delegate to next()');
    assert.equal(caughtQErr?.name, 'UserQuestionError');
    assert.equal(caughtQErr?.code, 'ASK_ABORTED');

    // 1b. Verify dsh/stop pauses active goal, clears inbox, kills background jobs, and runs workspace/session-stop
    fakeStdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'dsh/stop', params: { rpcId: 77, sessionId: 'acp-uuid-1' } })}\n`);
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(pausedGoals, [{ id: 'goal-acp-1', revision: 2 }], 'dsh/stop paused active goal even when stripped UUID was passed');
    assert.equal(currentGoal.phase, 'paused');
    assert.equal(nextTurnInbox.length, 0, 'dsh/stop cleared pending next-turn inbox');
    assert.equal(killedJobs.length, 1, 'dsh/stop killed running background job');
    assert.equal(killedJobs[0].id, 'job-bg-1');
    assert.ok(
      parallelCalls.some((c) => c.event === 'workspace/session-stop' && c.payload?.sessionId === 'session-acp-uuid-1'),
      'dsh/stop triggered native workspace/session-stop for subagents & schedules',
    );
    const stopReply = fakeStdoutLines.find((m) => m.id === 77);
    assert.equal(stopReply?.result?.ok, true);
    assert.equal(stopReply?.result?.stoppedTurn, true);

    // 1c. Verify post-stop background job settlement wakeup is intercepted and downgraded to non-waking inject()
    const insertedHandler = rootListeners.get('agent/inbox/inserted')[0];
    const wakeupMsg = { id: 'job-wake-1', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: 'job killed' }] };
    nextTurnInbox.push(wakeupMsg);
    fakeAgent.status = 'running';
    insertedHandler({ agent: fakeAgent, message: wakeupMsg });
    assert.equal(nextTurnInbox.length, 0, 'post-stop tool-jobs wakeup removed from next-turn');
    assert.equal(injectedMessages.length, 1, 'downgraded to silent inject() context for next user turn');
    assert.equal(fakeAgent.status, 'idle', 're-cancelled spurious wakeup turn');

    // 1d. Verify goal/change session events forward to stdout and dsh/goal resume re-arms goal & clears stop guard
    const sessionEvHandler = rootListeners.get('session/event')[0];
    sessionEvHandler(fakeAgent.session, { type: 'goal/change', seq: 12, data: { goal: currentGoal, roundsStarted: 1 } });
    assert.ok(
      fakeStdoutLines.some((m) => m.method === 'dsh/session_event' && m.params?.event?.type === 'goal/change'),
      'goal/change forwarded via dsh/session_event',
    );

    fakeStdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'dsh/goal', params: { rpcId: 78, sessionId: 'session-acp-uuid-1', op: 'resume', ref: { id: 'goal-acp-1', revision: 3 } } })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    const goalResumeReply = fakeStdoutLines.find((m) => m.id === 78);
    assert.equal(goalResumeReply?.result?.goal?.phase, 'active');

    // ── Part 2: Verify Desktop RPC Mode full /stop, session- prefix preservation, HITL abort, and standalone goals service ──
    const dshHome = join(tempDir, 'dsh-home');
    const projCacheDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
    mkdirSync(projCacheDir, { recursive: true });
    writeFileSync(
      join(dshHome, '.credentials.yaml'),
      'client-connection/browser-session:\n  secret: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"\n',
      'utf8',
    );
    const desktopSid = 'session-cc4f6fd7-7bbf-4292-bcc5-d8c2d494359a';
    writeFileSync(
      join(projCacheDir, `${desktopSid}.json`),
      JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: Date.now(), cwd: tempDir },
          rows: {
            title: { val: 'Desktop 长周期目标会话' },
            goal: {
              val: {
                current: {
                  goal: {
                    id: 'goal-desk-1',
                    revision: 5,
                    objective: '自动修复所有单测',
                    phase: 'active',
                    maxGoalRounds: 16,
                  },
                  roundsStarted: 3,
                },
              },
            },
          },
        },
      }),
      'utf8',
    );

    const desktopRpcCalls = [];
    const emittedSessionEvents = [];
    let desktopGoalState = {
      id: 'goal-desk-1',
      revision: 5,
      objective: '自动修复所有单测',
      phase: 'active',
      activation: 'armed',
      roundsStarted: 3,
      maxGoalRounds: 16,
    };

    let hubRef = null;
    const envDesktop = { ...process.env, HOME: tempDir, DSH_HOME: dshHome, NODE_ENV: 'test' };
    const hostServices = createGatewayHostServices({
      getEngineHub: () => hubRef,
      getConfig: () => ({ defaultEngine: 'dsh', defaultWorkspace: tempDir }),
      env: envDesktop,
    });
    const hostCtx = {
      get: (k) => hostServices[k],
      on: () => () => {},
    };

    const dshDesktop = new DshEngine({
      hostCtx,
      env: envDesktop,
      log: quietLog,
      getConfig: () => ({ defaultEngine: 'dsh', defaultWorkspace: tempDir }),
      emitStream: () => {},
      emitSessionEvent: (session, event) => emittedSessionEvents.push({ session, event }),
      requestApproval: ({ signal }) =>
        new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve('cancelled'), { once: true });
        }),
      requestQuestion: ({ signal }) =>
        new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve({ cancelled: true, answers: [] }), { once: true });
        }),
    });
    dshDesktop.desktopMuxConnected = true;
    dshDesktop.desktopClientId = 'client-test-1';
    dshDesktop.callDesktopRpc = async (endpoint, args) => {
      desktopRpcCalls.push({ endpoint, args });
      if (endpoint === 'goals/get') {
        assert.equal(args.agentId, desktopSid, 'Desktop RPC preserves full session- prefix on sessionId');
        return desktopGoalState;
      }
      if (endpoint === 'goals/pause') {
        desktopGoalState = {
          ...desktopGoalState,
          revision: args.ref.revision + 1,
          phase: 'paused',
          activation: 'disarmed',
        };
        return desktopGoalState;
      }
      if (endpoint === 'goals/resume') {
        desktopGoalState = {
          ...desktopGoalState,
          revision: args.ref.revision + 1,
          phase: 'active',
          activation: 'armed',
        };
        return desktopGoalState;
      }
      if (endpoint === 'session/projections') {
        return {
          values: {
            inbox: { 'next-turn': [{ id: 'desk-q-1', source: { kind: 'user' }, content: [{ type: 'text', text: '排队任务' }] }] },
            subagentCatalog: [{ id: 'session-sub-1', mode: 'continuable', label: 'worker', activity: 'running' }],
          },
        };
      }
      if (endpoint === 'job/list') {
        return {
          type: 'rows',
          jobs: [{ id: 'bash-99', kind: 'bash', label: 'long script', owner: desktopSid, status: 'running', startedAt: 1, output: { total: 0, earliest: 0 } }],
        };
      }
      return { accepted: true };
    };

    hubRef = new EngineHub({
      hostCtx,
      dshEngine: dshDesktop,
      log: quietLog,
      getConfig: () => ({ defaultEngine: 'dsh', defaultWorkspace: tempDir }),
      env: envDesktop,
    });
    dshDesktop.emitSessionEvent = (s, e) => hubRef.emitSessionEvent(s, e);

    await dshDesktop.ensureLoaded();
    const rec = dshDesktop.sessions.get(desktopSid);
    assert.equal(rec.desktopSessionId, desktopSid, 'loaded projcache session keeps full session- prefix');
    rec.desktopBacked = true;
    dshDesktop.activeTurns.set(desktopSid, { turnId: 't-desk-1', step: 1, attemptId: 'a-1', fullText: '', touchedFiles: new Set() });

    // Simulate in-flight Desktop HITL question & approval waterfalls
    dshDesktop.handleDesktopMuxItem('events', {
      type: 'waterfall',
      eventId: 'ev-q-1',
      event: 'user-questions/request',
      agentId: desktopSid,
      request: { questions: [{ id: 'q1', question: '确认参数？' }] },
    });
    dshDesktop.handleDesktopMuxItem('events', {
      type: 'waterfall',
      eventId: 'ev-ap-1',
      event: 'approval/request',
      agentId: desktopSid,
      request: { toolName: 'bash', callId: 'c1' },
    });

    const state = await openState({ log: quietLog, env: { DSH_HOME: tempDir } });
    await state.bind('oc_dsh_stop', desktopSid);
    const router = new SessionRouter({
      ctx: hubRef.ctx,
      config: resolveConfig({ defaultEngine: 'dsh' }),
      state,
      log: quietLog,
    });

    // Verify standalone `router.goalView` works via `EngineHub.wrapGoals`
    const preStopGoal = await router.goalView(desktopSid);
    assert.equal(preStopGoal?.phase, 'active', 'standalone SessionRouter.goalView reads live Desktop goal');
    assert.equal(preStopGoal?.activation, 'armed');

    // Trigger `/stop` (`router.abort` -> `controller.cancel` -> `dsh.abort`)
    const abortRes = await router.abort('oc_dsh_stop');
    assert.equal(abortRes.cancelled, true);
    await new Promise((r) => setTimeout(r, 50));

    assert.ok(
      desktopRpcCalls.some((c) => c.endpoint === 'goals/pause' && c.args?.agentId === desktopSid && c.args?.ref?.id === 'goal-desk-1'),
      'Desktop /stop paused active goal',
    );
    assert.ok(
      desktopRpcCalls.some((c) => c.endpoint === 'session/updateQueue' && c.args?.request?.itemId === 'desk-q-1' && c.args?.request?.action?.kind === 'remove'),
      'Desktop /stop removed pending next-turn queue item',
    );
    assert.ok(
      desktopRpcCalls.some((c) => c.endpoint === 'session/cancel' && c.args?.request?.sessionId === desktopSid),
      'Desktop /stop cancelled main turn with full session- prefix',
    );
    assert.ok(
      desktopRpcCalls.some((c) => c.endpoint === 'job/kill' && c.args?.request?.jobId === 'bash-99'),
      'Desktop /stop killed running background job',
    );
    assert.ok(
      desktopRpcCalls.some((c) => c.endpoint === 'subagents/interruptByParent' && c.args?.childSessionId === 'session-sub-1' && c.args?.parentSessionId === desktopSid),
      'Desktop /stop interrupted running continuable subagent',
    );
    assert.ok(
      desktopRpcCalls.some(
        (c) =>
          c.endpoint === '$events/result' &&
          c.args?.eventId === 'ev-q-1' &&
          c.args?.outcome?.kind === 'rejected' &&
          c.args?.outcome?.error?.code === 'ASK_ABORTED',
      ),
      'Desktop /stop rejected pending question waterfall with ASK_ABORTED instead of delegating to next',
    );
    assert.ok(
      desktopRpcCalls.some(
        (c) =>
          c.endpoint === '$events/result' &&
          c.args?.eventId === 'ev-ap-1' &&
          c.args?.outcome?.kind === 'result' &&
          c.args?.outcome?.value === 'cancelled',
      ),
      'Desktop /stop cancelled pending approval waterfall',
    );

    // Simulate spurious non-user wakeup arriving on `follow:<sid>` right after `/stop`
    const eventsCountBeforeGhost = emittedSessionEvents.length;
    dshDesktop.handleDesktopMuxItem(`follow:${desktopSid}`, {
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: 50,
        data: {
          target: 'next-turn',
          start: 0,
          inserted: [{ id: 'ghost-job-msg', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: 'job killed' }] }],
        },
      },
    });
    dshDesktop.handleDesktopMuxItem(`follow:${desktopSid}`, {
      type: 'event',
      event: { type: 'turn/start', seq: 51, data: { turn: 4 } },
    });
    dshDesktop.handleDesktopMuxItem(`follow:${desktopSid}`, {
      type: 'event',
      event: { type: 'turn/end', seq: 52, data: { turn: 4, reason: { kind: 'aborted' } } },
    });
    assert.equal(
      emittedSessionEvents.slice(eventsCountBeforeGhost).some((e) => e.event?.type === 'turn/start'),
      false,
      'spurious post-stop background-job wakeup turn is suppressed and cancelled before opening a Feishu card',
    );

    // Verify standalone `router.actOnGoal` resumes the paused goal cleanly
    const resumedView = await router.actOnGoal({
      sessionId: desktopSid,
      ref: { id: 'goal-desk-1', revision: 6 },
      action: 'resume',
    });
    assert.equal(resumedView?.phase, 'active', 'standalone SessionRouter.actOnGoal resumes paused Desktop goal');

    // ── Part 3: Verify DshEngine ACP init-phase abort & accurate cancelled=false when idle without Desktop mux ──
    const acpEvents = [];
    let promptWasCalled = false;
    const dshAcp = new DshEngine({
      env: envDesktop, // note: .credentials.yaml exists in dshHome, but desktopMuxConnected is false!
      log: quietLog,
      getConfig: () => ({ defaultEngine: 'dsh', defaultWorkspace: tempDir }),
      emitStream: () => {},
      emitSessionEvent: (_s, ev) => acpEvents.push(ev),
    });
    await dshAcp.ensureLoaded();

    // Idle session when Desktop mux is NOT connected must report cancelled: false (not blind true!)
    const idleCancelRes = await dshAcp.abort('idle-session-uuid');
    assert.equal(idleCancelRes.cancelled, false, 'offline Desktop cookie does not falsely report cancelled=true');

    // Start a turn that blocks inside `sessionResume`, then abort before `sessionPrompt` is reached
    dshAcp.getAcpClient = () => ({
      bootId: 1,
      isAlive: () => true,
      ensureReady: async () => {},
      sessionResume: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
      sessionNew: ({ signal }) => {
        if (signal?.aborted) return Promise.reject(new Error('aborted'));
        return Promise.resolve({ sessionId: 'new-sid', configOptions: [] });
      },
      sessionSetConfigOption: async () => ({ configOptions: [] }),
      dshStop: async () => ({ ok: true, stoppedTurn: true }),
      dshClearStop: () => {},
      sessionCancel: async () => {},
      sessionPrompt: async () => {
        promptWasCalled = true;
        return { stopReason: 'end_turn' };
      },
      dispose: () => {},
    });

    const initTurn = await dshAcp.prompt({ sessionId: 'cold-acp-sid', cwd: tempDir, text: '执行长任务' });
    await new Promise((r) => setTimeout(r, 15));
    const initAbortRes = await dshAcp.abort('cold-acp-sid');
    assert.equal(initAbortRes.cancelled, true);
    const settledInit = await initTurn.done;
    assert.equal(settledInit.status, 'aborted', 'turn aborted cleanly during sessionResume initialization');
    assert.equal(promptWasCalled, false, 'sessionPrompt was never called after init-phase /stop');
    assert.ok(
      acpEvents.some((e) => e.type === 'turn/end' && e.data?.reason?.kind === 'aborted'),
      'emitted turn/end(aborted) so Feishu card closes immediately',
    );

    await state.dispose();
    hubRef.dispose();
    dshAcp.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ── DSH parity with Cursor: patch sanitizer, MCP, lock safety, compact/rewind, steer, multimodal, plan & deliverables ──

await test('DSH Desktop patch sanitizer strips UI/Electron plugins and project .mcp.json formats valid ACP entries', async () => {
  const { sanitizeDshDesktopPatchForAcp, resolveDshProjectMcpServers } = await import('../dist/engines/dsh/patch.js');
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-patch-mcp-'));
  try {
    const rawPatch = [
      'plugins:',
      '  llm-pi-ai:',
      '    package: "@deepseek-ai/dsh-llm-pi-ai"',
      '    config:',
      '      providers:',
      '        deepseek:',
      '          apiKey: sk-test-123',
      '  ui-chat:',
      '    package: "@deepseek-ai/dsh-client-ui-chat"',
      '  ui-electron:',
      '    package: "@deepseek-ai/dsh-client-ui-electron"',
      '  vibe-island:',
      '    package: "/Users/test/.vibe-island/plugin/index.js"',
      '  mcp-dbx:',
      '    package: "@deepseek-ai/dsh-mcp"',
      '    config:',
      '      name: dbx',
      '      command: node',
      '  agent-default-model:',
      '    config:',
      '      provider: deepseek',
      '      model: deepseek-reasoner',
      '',
    ].join('\n');

    const sanitized = sanitizeDshDesktopPatchForAcp(rawPatch);
    assert.ok(sanitized.includes('llm-pi-ai:'), 'retains LLM provider configuration');
    assert.ok(sanitized.includes('sk-test-123'), 'retains API credentials');
    assert.ok(sanitized.includes('mcp-dbx:'), 'retains MCP server plugin');
    assert.ok(sanitized.includes('agent-default-model:'), 'retains default model configuration');
    assert.ok(!sanitized.includes('ui-chat:'), 'strips ui-chat plugin');
    assert.ok(!sanitized.includes('dsh-client-ui-electron'), 'strips electron UI plugin');
    assert.ok(!sanitized.includes('vibe-island'), 'strips third-party Electron window plugin');

    const listStylePatch = [
      '- update:',
      '    id: agent-default-model',
      '    config:',
      '      provider: deepseek',
      '      model: deepseek-reasoner',
      '- insert:',
      '  - id: ui-electron',
      '    name: "@deepseek-ai/dsh-client-ui-electron"',
      '  - id: mcp-local',
      '    name: "@deepseek-ai/dsh-mcp"',
      '# >>> vibe-island managed block >>>',
      '- insert:',
      '  - id: vibe-island',
      '    name: "/Users/test/.vibe-island/plugin/index.js"',
      '# <<< vibe-island managed block <<<',
      '',
    ].join('\n');
    const sanitizedList = sanitizeDshDesktopPatchForAcp(listStylePatch);
    assert.ok(sanitizedList.includes('id: agent-default-model'), 'retains list-style update ops');
    assert.ok(sanitizedList.includes('id: mcp-local'), 'retains non-UI insert entries');
    assert.ok(!sanitizedList.includes('ui-electron'), 'strips list-style ui-electron insert entry');
    assert.ok(!sanitizedList.includes('vibe-island'), 'strips managed vibe-island block');

    writeFileSync(
      join(tempDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          localStdio: {
            type: 'stdio',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            env: { FOO: 'bar' },
          },
          remoteHttp: {
            url: 'https://mcp.example.com/mcp',
            headers: { Authorization: 'Bearer tok_1' },
          },
        },
      }),
      'utf8',
    );
    mkdirSync(join(tempDir, '.dsh'), { recursive: true });
    writeFileSync(
      join(tempDir, '.dsh', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          remoteSse: {
            type: 'sse',
            url: 'https://mcp.example.com/sse',
          },
        },
      }),
      'utf8',
    );

    const servers = resolveDshProjectMcpServers(tempDir, process.env);
    assert.equal(servers.length, 3, 'loads MCP servers from both .dsh/mcp.json and .mcp.json');
    const stdioSrv = servers.find((s) => s.name === 'localStdio');
    assert.ok(stdioSrv, 'includes stdio server');
    assert.equal('type' in stdioSrv, false, 'omits "type" on stdio entry per @deepseek-ai/dsh-acp schema');
    assert.equal(stdioSrv.command, process.execPath);
    assert.deepEqual(stdioSrv.env, [{ name: 'FOO', value: 'bar' }]);

    const httpSrv = servers.find((s) => s.name === 'remoteHttp');
    assert.equal(httpSrv?.type, 'http');
    assert.deepEqual(httpSrv?.headers, [{ name: 'Authorization', value: 'Bearer tok_1' }]);

    const sseSrv = servers.find((s) => s.name === 'remoteSse');
    assert.equal(sseSrv?.type, 'sse');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

await test('DSH session.lock conflict protects history (never calls sessionNew), cold dsh-* compact/rewind/steer hit real ACP, and multimodal degrades cleanly', async () => {
  const { DshEngine } = await import('../dist/engines/dsh/driver.js');
  const { createGatewayHostServices } = await import('../dist/gateway/services.js');
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-lock-compact-'));
  const dshHome = join(tempDir, '.dsh');
  mkdirSync(join(dshHome, 'storages'), { recursive: true });

  try {
    const fakeDshBin = join(tempDir, 'fake-dsh');
    writeFileSync(fakeDshBin, '#!/bin/sh\necho "dsh 1.0.0"\n', { mode: 0o755 });
    const env = { ...process.env, HOME: tempDir, DSH_HOME: dshHome, DSH_BIN: fakeDshBin };
    const hostSvcs = createGatewayHostServices({
      getConfig: () => ({ defaultEngine: 'dsh', defaultWorkspace: tempDir, dshBin: fakeDshBin }),
      env,
    });
    const hostCtx = { get: (k) => hostSvcs[k] };
    const wsReg = hostSvcs.workspaceRegistry;

    // Unmaterialized dsh-<uuid> IDs must NEVER pollute native ~/.dsh/storages/workspace.json
    wsReg.attachSession(tempDir, 'dsh-unmaterialized-ghost');
    await wsReg.nativeWriteChain;
    wsReg.attachSession(tempDir, 'session-real-materialized');
    await wsReg.nativeWriteChain;
    const nativeWsJson = JSON.parse(readFileSync(join(dshHome, 'storages', 'workspace.json'), 'utf8'));
    const allNativeSids = Object.values(nativeWsJson.tables?.workspaces ?? {}).flatMap(
      (entry) => entry?.value?.sessionIds ?? entry?.sessionIds ?? [],
    );
    assert.ok(!allNativeSids.includes('dsh-unmaterialized-ghost'), 'unmaterialized dsh-* excluded from workspace.json');
    assert.ok(allNativeSids.includes('session-real-materialized'), 'real session-* written to workspace.json');

    let sessionNewCalledOnLock = false;
    const dsh = new DshEngine({
      env,
      log: quietLog,
      hostCtx,
      getConfig: () => ({ defaultEngine: 'dsh', defaultWorkspace: tempDir, approvalMode: 'risk', dshBin: fakeDshBin }),
      emitStream: () => {},
      emitSessionEvent: () => {},
    });
    await dsh.ensureLoaded();

    // 1. Existing session locked by DSH Desktop (`session/writer-held`) must NOT call `sessionNew` and wipe context!
    dsh.warmup = async () => {};
    const created = await dsh.create({ cwd: tempDir, title: '已有上下文会话' });
    const publicSid = created.sessionId; // starts with `dsh-`
    const rec = dsh.sessions.get(publicSid);
    rec.acpSessionId = 'session-locked-by-desktop';
    rec.messageCount = 5;

    dsh.getAcpClient = () => ({
      bootId: 2,
      isReady: true,
      isAlive: () => true,
      agentCapabilities: { promptCapabilities: { image: true } },
      ensureReady: async () => {},
      sessionResume: async () => {
        throw new Error('Session already owned by another process [session/writer-held]');
      },
      sessionNew: async () => {
        sessionNewCalledOnLock = true;
        return { sessionId: 'brand-new-amnesia-sid', configOptions: [] };
      },
      dshClearStop: () => {},
      dispose: () => {},
    });

    const lockTurn = await dsh.prompt({ sessionId: publicSid, cwd: tempDir, text: '继续刚才的任务' });
    const lockRes = await lockTurn.done;
    assert.equal(lockRes.status, 'failed');
    assert.match(
      String(lockRes.error),
      /占用写锁|writer-held/,
      'surfaces clear lock conflict message instead of silently wiping history',
    );
    assert.equal(sessionNewCalledOnLock, false, 'sessionNew was NEVER called when session.lock was held');
    assert.equal(rec.acpSessionId, 'session-locked-by-desktop', 'original acpSessionId preserved intact');

    const importedId = 'session-vanished-history';
    dsh.sessions.set(importedId, {
      sessionId: importedId, acpSessionId: importedId, external: true, cwd: tempDir, messageCount: 1,
    });
    const unavailable = dsh.getAcpClient();
    unavailable.sessionResume = async () => { throw new Error('Session not found'); };
    dsh.getAcpClient = () => unavailable;
    const missingTurn = await dsh.prompt({ sessionId: importedId, text: '继续原来的历史' });
    const missingResult = await missingTurn.done;
    assert.equal(missingResult.status, 'failed');
    assert.match(missingResult.error, /无法继续历史会话/);
    assert.equal(sessionNewCalledOnLock, false, 'a missing transcript must not be replaced');
    assert.equal(dsh.sessions.get(importedId).acpSessionId, importedId);

    // 2. Cold-started `dsh-<uuid>` session runs REAL `dshCompact` and `dshRewind` via `record.acpSessionId`
    let compactedSid = null;
    let rewoundArgs = null;
    let steeredArgs = null;
    let permissionModes = [];
    let promptPayloads = [];
    let closedSids = [];

    const mockAcp = {
      bootId: 3,
      isReady: true,
      isAlive: () => true,
      agentCapabilities: { promptCapabilities: { image: true } },
      ensureReady: async () => {},
      sessionResume: async ({ sessionId }) => ({ sessionId, configOptions: [] }),
      sessionClose: async ({ sessionId: sid }) => {
        closedSids.push(sid);
        return {};
      },
      sessionSetConfigOption: async () => ({ configOptions: [] }),
      dshCompact: async ({ sessionId: sid }) => {
        compactedSid = sid;
        return {
          result: { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 2048 },
          afterTokens: 4096,
        };
      },
      dshRewind: async ({ sessionId: sid, steps }) => {
        rewoundArgs = { sid, steps };
        return { forkedSessionId: 'session-forked-after-rewind', afterTokens: 1024 };
      },
      dshSetPermission: ({ sandboxMode }) => {
        permissionModes.push(sandboxMode);
      },
      dshClearStop: () => {},
      sessionPrompt: async ({ prompt }) => {
        promptPayloads.push(prompt);
        if (prompt.some((b) => b.type === 'image')) {
          throw new Error('Selected model deepseek-reasoner does not support image input');
        }
        return { stopReason: 'end_turn' };
      },
      dispose: () => {},
    };
    dsh.acp = mockAcp;
    dsh.getAcpClient = () => mockAcp;

    const compactRes = await dsh.compactSession(publicSid);
    assert.equal(compactedSid, 'session-locked-by-desktop', 'dsh-* session compacted real underlying ACP session');
    assert.equal(compactRes?.shadowedTokenCount, 2048);
    assert.equal(rec.contextUsedTokens, 4096);

    const rewindRes = await dsh.rewindSession(publicSid, { steps: 2 });
    assert.deepEqual(rewoundArgs, { sid: 'session-locked-by-desktop', steps: 2 });
    assert.equal(rewindRes?.rewound, true);
    assert.equal(rec.acpSessionId, 'session-forked-after-rewind', 'updated acpSessionId to forked session after rewind');
    assert.ok(closedSids.includes('session-locked-by-desktop'), 'closed old ACP session lock before switching to forked session');
    closedSids = [];

    // 3. Multimodal prompt sends inline image block first, then gracefully retries as text + read_image hint for text-only model
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    permissionModes = [];
    const imgTurn = await dsh.prompt({
      sessionId: publicSid,
      cwd: tempDir,
      text: '请看这张报错截图',
      images: [{ mediaType: 'image/png', data: tinyPngBase64 }],
    });
    const imgDone = await imgTurn.done;
    assert.equal(imgDone.status, 'completed', 'multimodal turn succeeded via automatic text+read_image fallback');
    assert.equal(promptPayloads.length, 2, 'attempted inline image first, then retried text-only');
    assert.ok(promptPayloads[0].some((b) => b.type === 'image'), 'first attempt included native ACP image block');
    assert.ok(
      promptPayloads[1].every((b) => b.type === 'text') && promptPayloads[1][0].text.includes('read_image'),
      'fallback attempt used text block with explicit read_image instruction',
    );
    assert.deepEqual(permissionModes, ['workspace-write'], 'approvalMode=risk enforces workspace-write sandbox');

    // 4. The queue waits for dsh/steer even when the previous prompt finishes before its reply.
    const promptStarted = Promise.withResolvers();
    const promptDone = Promise.withResolvers();
    const steerReceived = Promise.withResolvers();
    const steerReply = Promise.withResolvers();
    let localPrompts = 0;
    mockAcp.sessionPrompt = async () => {
      if (++localPrompts === 1) {
        promptStarted.resolve();
        await promptDone.promise;
      }
      return { stopReason: 'end_turn' };
    };
    mockAcp.dshSteer = async ({ sessionId: sid, text }) => {
      steeredArgs = { sid, text };
      steerReceived.resolve();
      return steerReply.promise;
    };
    const first = await dsh.prompt({ sessionId: publicSid, text: '先整理代码' });
    await promptStarted.promise;
    const queued = await dsh.prompt({ sessionId: publicSid, requestId: 'q-1', text: '顺便把注释改成中文' });
    const steering = dsh.updateQueue({
      sessionId: publicSid,
      itemId: 'q-1',
      action: { kind: 'steer' },
    });
    await steerReceived.promise;
    promptDone.resolve();
    await first.done;
    await new Promise(setImmediate);
    const promptsBeforeReply = localPrompts;
    steerReply.resolve({ steered: true });
    assert.equal((await steering).steering, 'joined');
    assert.equal((await queued.done).status, 'steered');
    assert.equal(promptsBeforeReply, 1, 'the queue waited for the steer reply');
    assert.equal(localPrompts, 1, 'the steer was not sent as another session/prompt');
    assert.deepEqual(steeredArgs, { sid: 'session-forked-after-rewind', text: '顺便把注释改成中文' });
    assert.equal(dsh.queuedTurns.has(publicSid), false, 'queued set cleaned up after in-flight steer');

    // 5. Approval mode live sync + explicit ACP lock release
    permissionModes = [];
    dsh.syncApprovalMode();
    assert.deepEqual(permissionModes, ['workspace-write']);
    await dsh.releaseAcpSessionLock(publicSid);
    assert.deepEqual(closedSids, ['session-forked-after-rewind'], 'sessionClose released session.lock');

    dsh.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

await test('DSH Plan mode (/plan, plan-review without custom field, text approval) and present deliverables work end-to-end', async () => {
  const { DshEngine } = await import('../dist/engines/dsh/driver.js');
  const { HitlBridge } = await import('../dist/channels/feishu/bridge/hitl.js');
  const { observedChanges } = await import('../dist/channels/feishu/cards/process/detail.js');
  const { deliverableFiles } = await import('../dist/channels/feishu/bridge/reply/tail.js');
  const { CommandRegistry } = await import('../dist/channels/feishu/commands/registry.js');
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-plan-present-'));

  try {
    const steeredNotes = [];
    let askedRequest = null;
    const dsh = new DshEngine({
      env: { ...process.env, HOME: tempDir, DSH_HOME: join(tempDir, '.dsh') },
      log: quietLog,
      getConfig: () => ({ defaultEngine: 'dsh', defaultWorkspace: tempDir }),
      emitStream: () => {},
      emitSessionEvent: () => {},
      requestQuestion: async (req) => {
        askedRequest = req;
        // Simulate user approving the plan AND typing an extra note in chat / card
        return {
          answers: [
            {
              id: 'plan-review',
              selected: ['同意并开始执行'],
              custom: '记得补上边界条件单测',
            },
          ],
        };
      },
    });
    await dsh.ensureLoaded();
    dsh.warmup = async () => {};
    const sess = await dsh.create({ cwd: tempDir, title: 'Plan 测试会话' });
    const rec = dsh.sessions.get(sess.sessionId);
    rec.acpSessionId = 'session-plan-1';
    rec.planMode = true;
    dsh.acp = {
      isReady: true,
      isAlive: () => true,
      dshSteer: async ({ sessionId: sid, text }) => {
        steeredNotes.push({ sid, text });
        return { ok: true, steered: true };
      },
      dshPlan: async ({ active }) => ({ ok: true, active: Boolean(active) }),
      dispose: () => {},
    };

    // 1. DSH `exit_plan_mode` triggers `plan-review` question -> writes `.dsh/plans/*.plan.md`, attaches `planFile`,
    //    strips `custom` from approved answer (required by `@deepseek-ai/dsh-plan-mode`), and steers extra note!
    const rawDshPlanQuestion = [
      {
        id: 'plan-review',
        header: 'Plan review',
        question: 'Approve this plan and leave plan mode?',
        detail: '# 登录模块重构方案\n\n1. 抽离鉴权中间件\n2. 增加令牌刷新机制',
        options: [{ label: 'Approve' }, { label: 'Keep planning' }],
        intent: { kind: 'plan-review', approve: 'Approve', callId: 'call_exit_plan_1' },
      },
    ];
    const dshAnswer = await dsh.handleAcpQuestion({
      sessionId: 'session-plan-1',
      toolCallId: 'call_exit_plan_1',
      questions: rawDshPlanQuestion,
    });

    assert.ok(askedRequest?.planFile?.filePath?.includes(join('.dsh', 'plans')), 'wrote .plan.md under .dsh/plans');
    assert.ok(existsSync(askedRequest.planFile.filePath), '.plan.md exists on disk for Feishu file delivery');
    assert.deepEqual(
      dshAnswer,
      { answers: [{ id: 'plan-review', selected: ['Approve'] }] },
      'approved answer strictly matches dsh-plan-mode schema with NO custom property',
    );
    assert.equal('custom' in dshAnswer.answers[0], false, 'custom key is completely omitted on approval');
    assert.equal(rec.planMode, false, 'session exited planMode upon approval');
    assert.equal(steeredNotes.length, 1, 'extra approval note steered into execution step');
    assert.ok(steeredNotes[0].text.includes('记得补上边界条件单测'));

    // 2. `HitlBridge.resolvePendingQuestionByText` resolves `plan-review` when user types "同意" in Feishu chat
    const hitl = new HitlBridge({
      api: { sendCard: async () => ({ messageId: 'm_q1' }), patchCard: async () => {} },
      router: { conversationOf: () => 'p2p:oc_plan_chat', sessionCwd: async () => ({ cwd: tempDir }) },
      replies: {},
      state: {},
      config: {},
      log: quietLog,
    });
    let resolvedViaText = null;
    hitl.pending.set('q_plan_text', {
      kind: 'question',
      chatId: 'oc_plan_chat',
      conversationKey: 'p2p:oc_plan_chat',
      questions: askedRequest.questions,
      answers: {},
      answer: (val) => {
        resolvedViaText = val;
      },
    });
    const consumed = hitl.resolvePendingQuestionByText('p2p:oc_plan_chat', '同意，直接开干');
    assert.equal(consumed, true, 'plain text "同意" consumed pending DSH plan-review');
    assert.deepEqual(resolvedViaText?.answers?.[0]?.selected, ['同意并开始执行']);
    assert.equal(resolvedViaText?.answers?.[0]?.custom, '直接开干');

    // 3. `/plan` slash command toggles DSH planMode and `/plan <task>` launches planning prompt
    let promptedPlanText = null;
    const reg = new CommandRegistry({
      harness: {
        presetCatalog: async () => ({ presets: [{ id: 'standard', name: '标准模式', isDefault: true }], defaultId: 'standard' }),
        sessionPreset: () => 'standard',
        storedPreset: async () => 'standard',
        sessionStarted: () => true,
      },
      router: {
        ctx: { engineHub: { dsh } },
        boundSession: () => sess.sessionId,
        isSessionGroup: () => false,
        ensureSession: async () => ({ id: sess.sessionId }),
        prompt: async ({ text }) => {
          promptedPlanText = text;
        },
      },
      state: {
        getOwner: () => 'ou_owner',
        setOwner: async () => {},
        engineFor: () => 'dsh',
      },
      config: { defaultEngine: 'dsh', ownerOnlyCommands: false },
      log: quietLog,
    });
    reg.boundSession = () => sess.sessionId;

    const onCard = await reg.handleText({
      text: '/plan',
      conversationKey: 'p2p:oc_plan_chat',
      message: { chatId: 'oc_plan_chat', chatType: 'p2p', senderId: 'ou_owner' },
    });
    assert.ok(JSON.stringify(onCard).includes('已开启 DSH Plan 规划模式'), '/plan enables DSH Plan mode');
    {
      const { sessionModeOf } = await import('../dist/channels/feishu/bridge/session/mode.js');
      assert.equal(sessionModeOf({ dsh }, sess.sessionId), 'plan', 'mode resolver reads DSH Plan so every reply header shows it');
    }

    const taskRes = await reg.handleText({
      text: '/plan 设计新的缓存淘汰策略',
      conversationKey: 'p2p:oc_plan_chat',
      message: { chatId: 'oc_plan_chat', chatType: 'p2p', senderId: 'ou_owner' },
    });
    assert.deepEqual(taskRes, { __silentHandled: true }, '/plan <task> silently hands off to live streaming turn');
    assert.equal(promptedPlanText, '设计新的缓存淘汰策略');

    // 4. `present` tool in non-git directories (e.g. default_session) surfaces Office deliverables (.docx / .pptx / .pdf)
    const tools = [
      {
        name: 'present',
        status: 'done',
        args: {
          files: [
            { path: join(tempDir, '季度复盘报告.docx'), title: '季度复盘报告' },
            { path: 'slides/架构汇报.pptx', title: '架构汇报' },
          ],
        },
      },
    ];
    const changes = observedChanges(tools, tempDir);
    const chips = deliverableFiles(changes, undefined, tempDir);
    assert.deepEqual(
      chips,
      ['季度复盘报告.docx', 'slides/架构汇报.pptx'],
      'present tool deliverables appear as downloadable Feishu file chips even outside git repos',
    );

    reg.dispose();
    dsh.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

await test('DSH CoT integration: no duplicate first-chunk tokens, parallel tools keep clean steps, live tool/progress streams into CoT, and deliverables/presented does not duplicate present tool row', async () => {
  const { DshEngine } = await import('../dist/engines/dsh/driver.js');
  const { OutboundBridge } = await import('../dist/channels/feishu/bridge/outbound.js');
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-cot-stream-'));

  try {
    const streamFrames = [];
    const sessionEvents = [];
    const dsh = new DshEngine({
      env: { ...process.env, HOME: tempDir, DSH_HOME: join(tempDir, '.dsh') },
      log: quietLog,
      getConfig: () => ({ defaultEngine: 'dsh', defaultWorkspace: tempDir }),
      emitStream: (p) => streamFrames.push(p.frame),
      emitSessionEvent: (s, ev) => sessionEvents.push({ s, ev }),
    });
    await dsh.ensureLoaded();
    dsh.warmup = async () => {};
    const sess = await dsh.create({ cwd: tempDir, title: 'CoT 流测试' });
    const sid = sess.sessionId;
    const rec = dsh.sessions.get(sid);
    rec.acpSessionId = 'session-cot-1';
    dsh.activeTurns.set(sid, {
      turnId: 't-cot-1',
      step: 1,
      attemptId: 'att-1',
      fullText: '',
      stepText: '',
      hadToolCalls: false,
      aborted: false,
      touchedFiles: new Set(),
    });

    // 1. Native `dsh/assistant_stream` starts first; even if `session/update` (`agent_thought_chunk` / `agent_message_chunk`)
    //    fires BEFORE the corresponding chunk on `dsh/assistant_stream`, first-token duplication is prevented!
    dsh.handleDshAssistantStream({
      sessionId: 'session-cot-1',
      frame: { type: 'start', attemptId: 'att-native-1', turn: 1, step: 1 },
    });
    dsh.handleAcpSessionUpdate({
      sessionId: 'session-cot-1',
      update: { sessionUpdate: 'agent_thought_chunk', content: { text: '让我先分析' } },
    });
    dsh.handleDshAssistantStream({
      sessionId: 'session-cot-1',
      frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '让我先分析' } },
    });
    dsh.handleAcpSessionUpdate({
      sessionId: 'session-cot-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { text: '好的，已完成' } },
    });
    dsh.handleDshAssistantStream({
      sessionId: 'session-cot-1',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: '好的，已完成' } },
    });

    const reasoningChunks = streamFrames.filter(
      (f) => f.type === 'chunk' && f.chunk?.type === 'reasoning-delta',
    );
    const textChunks = streamFrames.filter(
      (f) => f.type === 'chunk' && f.chunk?.type === 'text-delta',
    );
    assert.equal(reasoningChunks.length, 1, 'reasoning first chunk emitted exactly once (no double echo)');
    assert.equal(textChunks.length, 1, 'answer first chunk emitted exactly once (no double echo)');
    assert.equal(dsh.activeTurns.get(sid).fullText, '好的，已完成');

    // 2. Parallel tool calls (`call_bash_1` + `call_present_1`) do NOT synthesize spurious step `start` frames,
    //    and `dsh/session_event` forwards `tool/progress`, `todo/write`, and `deliverables/presented` cleanly to OutboundBridge & CoT!
    const startedTools = [];
    const progressUpdates = [];
    const syncedTodos = [];
    const outbound = new OutboundBridge({
      router: { conversationOf: () => 'p2p:oc_cot', forgetForeign: () => {} },
      replies: {
        ensure: () => {},
        markTurnStarted: () => {},
        currentText: () => '',
        appendText: () => {},
        appendReasoning: () => {},
        demoteAnswerToThought: () => {},
        noteActivity: () => {},
        setTodos: (_ck, todos) => syncedTodos.push(todos),
        toolStarted: (_ck, t) => startedTools.push(t),
        toolProgress: (_ck, p) => progressUpdates.push(p),
        toolFinished: () => {},
      },
      trail: { record: () => {} },
      log: quietLog,
    });
    outbound.conversationFor = () => 'p2p:oc_cot';

    const startCountBeforeTools = streamFrames.filter((f) => f.type === 'start').length;
    dsh.handleAcpSessionUpdate({
      sessionId: 'session-cot-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'call_bash_1', name: 'bash', rawInput: { command: 'npm test' } },
    });
    dsh.handleAcpSessionUpdate({
      sessionId: 'session-cot-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_present_1',
        name: 'present',
        rawInput: { files: [{ path: 'out/report.pdf' }] },
      },
    });
    dsh.handleDshSessionEvent({
      sessionId: 'session-cot-1',
      event: {
        type: 'tool/progress',
        data: { callId: 'call_bash_1', name: 'bash', delta: 'PASS suite 1\n' },
      },
    });
    dsh.handleDshSessionEvent({
      sessionId: 'session-cot-1',
      event: {
        type: 'todo/write',
        data: { todos: [{ content: '运行测试并生成报告', status: 'in_progress' }] },
      },
    });
    dsh.handleDshSessionEvent({
      sessionId: 'session-cot-1',
      event: {
        type: 'deliverables/presented',
        data: { files: [{ path: 'out/report.pdf' }] },
      },
    });
    dsh.handleAcpSessionUpdate({
      sessionId: 'session-cot-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_bash_1', status: 'completed', rawOutput: 'ok' },
    });
    dsh.handleAcpSessionUpdate({
      sessionId: 'session-cot-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_present_1', status: 'completed', rawOutput: 'ok' },
    });

    const startCountAfterTools = streamFrames.filter((f) => f.type === 'start').length;
    assert.equal(startCountAfterTools, startCountBeforeTools, 'no synthetic start frames injected mid-parallel-tools');

    for (const item of sessionEvents) {
      await outbound.onSessionEvent(item.s, item.ev);
    }

    const presentStarts = startedTools.filter((t) => t.name === 'present');
    assert.equal(presentStarts.length, 1, 'present tool appears ONLY ONCE in CoT (not duplicated by deliverables/presented)');
    assert.equal(progressUpdates.length, 1, 'live bash output forwarded to CoT toolProgress');
    assert.equal(progressUpdates[0].delta, 'PASS suite 1\n');
    assert.equal(syncedTodos.length, 1, 'DSH todo/write synced into CoT todo capsule');

    dsh.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ── summary ────────────────────────────────────────────────────────────────────────

restoreConsole();
rmSync(home, { recursive: true, force: true });
finish({ immediate: true });
