#!/usr/bin/env node
/**
 * Slash-command suite: the command layer driven end to end through its real router.
 *
 * The smoke suite covers the pure modules and the integration suite covers `apply()` wiring; this
 * one covers the middle — the part that turns a typed line into a card and a button click into an
 * action. It runs the real `HarnessAdapter` against a stub of the four Harness services it reads,
 * so the data flow is exercised rather than mocked away per command.
 *
 * What it is really guarding:
 *
 *  - **The fall-through rules.** An unknown `/cmd` and a zero-argument command with trailing text
 *    must both reach the model. Getting this wrong archives a conversation to answer a question
 *    about archiving conversations, which is unrecoverable from the chat.
 *  - **Every card is structurally legal.** Feishu rejects a card whose containers nest past five
 *    levels, whose `element_id` is malformed, or which references a colour its `config.style.color`
 *    does not define — and it does so at render time, in the user's chat, not in a test run.
 *  - **Every button value round-trips.** A chip's `action` must survive `readAction` and address
 *    the command it claims to.
 *
 * Run: node scripts/commands.mjs
 */

import assert from 'node:assert/strict';
export { assert };
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
export { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync };
import { tmpdir } from 'node:os';
export { tmpdir };
import { join } from 'node:path';
export { join };

export const home = mkdtempSync(join(tmpdir(), 'dsh-feishu-cmd-'));
process.env.DSH_HOME = home;
process.env.DSH_PROFILE_DIR = home;

export const { openState } = await import('../../dist/shared/store.js');
export const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
export const { HarnessAdapter } = await import('../../dist/channels/feishu/commands/harness.js');
export const { EngineHub } = await import('../../dist/engines/hub.js');
export const { MemberDirectory } = await import('../../dist/channels/feishu/bridge/session/members.js');
export const { CommandRegistry } = await import('../../dist/channels/feishu/commands/registry.js');
export const { GroupManager } = await import('../../dist/channels/feishu/bridge/groups/index.js');
export const { createFakeFeishu, openFakeApi } = await import('../lib/fake-feishu.mjs');
export const { parseCommand, findCommand, commandAvailableOn, COMMANDS } = await import('../../dist/channels/feishu/commands/parser.js');
export const { readAction } = await import('../../dist/channels/feishu/cards/design/actions.js');
export const { CARD_STYLE_COLORS } = await import('../../dist/channels/feishu/cards/design/tokens.js');
export const { resolveConfig } = await import('../../dist/shared/config.js');
export const { groupNoticeCard } = await import('../../dist/channels/feishu/cards/index.js');
export const { assertCardIsLegal, cardText, collectValues } = await import('../lib/card-assert.mjs');

export { finish, test } from '../lib/runner.mjs';


export const quietLog = { info() {}, warn() {}, error() {}, debug() {}, scope() { return this; }, setLevel() {} };

// ── a stub Harness ─────────────────────────────────────────────────────────────────

/**
 * Two workspaces, three sessions, two providers — enough for every command to have real data.
 *
 * `options.workspaceDir` adds one more workspace pointing at a **real** directory. `/set` is the one
 * command whose job is a filesystem write, so the suite has to hand it a base that exists; every other
 * path in this stub is a string that only has to look like one.
 */
function createHarnessStub(options = {}) {
  const workspaces = [
    {
      id: 'ws-1',
      title: 'dsh-plugin-feishu',
      path: '/work/dsh-plugin-feishu',
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
      sessionIds: ['session-a', 'session-b'],
    },
    {
      id: 'ws-2',
      title: 'agent-runtime-be',
      path: '/work/agent-runtime-be',
      createdAt: '2026-01-02',
      updatedAt: '2026-01-02',
      sessionIds: ['session-c'],
    },
  ];

  const sessions = [
    { sessionId: 'session-a', updatedAt: 1_700_000_300_000, running: false, blank: false, cwd: '/work/dsh-plugin-feishu' },
    { sessionId: 'session-b', updatedAt: 1_700_000_200_000, running: false, blank: false, cwd: '/work/dsh-plugin-feishu' },
    { sessionId: 'session-c', updatedAt: 1_700_000_100_000, running: false, blank: false, cwd: '/work/agent-runtime-be' },
  ];
  if (options.workspaceDir) {
    workspaces.push({
      id: 'ws-base',
      title: options.workspaceDir.split('/').filter(Boolean).pop(),
      path: options.workspaceDir,
      createdAt: '2026-01-03',
      updatedAt: '2026-01-03',
      sessionIds: [],
    });
  }

  const live = new Map([
    ['session-a', { events: [] }],
    ['session-b', { events: [] }],
    ['session-c', { events: [] }],
  ]);

  const calls = {
    created: [],
    selected: [],
    archived: [],
    createdPaths: [],
    compactions: [],
    presets: [],
    selectedPresets: [],
    skills: [],
    /**
     * `sessionController.rename` calls.
     *
     * **The stub shipped without the method at all.** `/new <名字>` calls it to set the new session's
     * title — the only thing that does, because the Host's create call carries no title — and the caller
     * swallowed the resulting `controller.rename is not a function`. So the double could not express the
     * *success* case either, and a real silent failure hid behind a missing method for as long as the
     * command existed.
     */
    renamed: [],
    /** Sessions the preset registry refuses to rebind, because they have already run a turn. */
    startedSessions: new Set(),
    /** `updateQueue` requests, so "the click reached the Host" is an assertion rather than a hope. */
    queued: [],
    /** Goal mutations, for the same reason. */
    goals: [],
  };
  const models = [
    { id: 'deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek', description: '通用对话' },
    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'deepseek', reasoning: { efforts: [{ id: 'high', name: '高' }] } },
    { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', provider: 'anthropic' },
    { id: 'gpt-5', name: 'GPT-5', provider: 'openai' },
  ];

  const ctx = {
    get(name) {
      switch (name) {
        case 'goals':
          // The Host's goal service, as `dsh-goal` registers it. `get` answers with a view; `pause`
          // and `resume` take the `{id, revision}` pair the chip carried.
          return {
            get: () => ({ id: 'g1', revision: 4, phase: 'active', activation: 'armed', objective: '做到和 Web 一致', roundsStarted: 2, maxGoalRounds: 16 }),
            pause: (agent, ref) => { calls.goals.push({ agent, ref, action: 'pause' }); return { id: ref.id, revision: ref.revision + 1 }; },
            resume: (agent, ref) => { calls.goals.push({ agent, ref, action: 'resume' }); return { id: ref.id, revision: ref.revision + 1 }; },
          };
        case 'sessionController':
          return {
            list: async () => ({ items: sessions }),
            /** The running turn's inbox, which the queue block renders. */
            projections: async () => ({
              asOfSeq: 1,
              values: { inbox: { 'next-turn': [{ id: 'm1', content: [{ type: 'text', text: '排队的一条' }] }], 'next-step': [] } },
            }),
            updateQueue: async (request) => {
              calls.queued.push(request);
              return { accepted: true };
            },
            resolveAgent: async (sessionId) => ({ agent: { id: `agent-${sessionId}` } }),
            inspect: async (sessionId) => {
              const entry = live.get(sessionId);
              if (!entry) throw new Error('session/not-found');
              return { meta: { id: sessionId, cwd: sessions.find((s) => s.sessionId === sessionId)?.cwd }, events: entry.events };
            },
            create: async (request) => {
              // Faithful to the Host: `create` rejects a request naming both a workspace and a
              // directory, and the plugin used to send both whenever both were known. A session
              // created under a workspace also comes back carrying that workspace's directory — the
              // real Host reads `cwd` off the workspace, which is what makes `/workspace` and `/resume`
              // able to find it again, and a stub that left `cwd` undefined made a second `/set` on the
              // same folder look like a workspace with no conversation in it.
              if (request.workspaceId !== undefined && request.cwd !== undefined) {
                throw new Error('session.create accepts workspaceId or cwd, not both');
              }
              const id = `session-${String.fromCharCode(100 + calls.created.length)}`;
              calls.created.push(request);
              live.set(id, { events: [] });
              const workspace = request.workspaceId
                ? workspaces.find((item) => item.id === request.workspaceId)
                : undefined;
              sessions.push({
                sessionId: id,
                updatedAt: Date.now(),
                running: false,
                blank: true,
                cwd: request.cwd ?? workspace?.path,
              });
              return { sessionId: id };
            },
            cancel: () => ({ accepted: true }),
            /**
             * The session title, as the real controller sets it.
             *
             * Faithful in both directions: it answers the `{title}` envelope the adapter reads, and
             * `options.renameFails` makes it refuse, which is the case `/new` has to report. Without the
             * method at all, a caller that swallowed its absence looked identical to one that worked.
             */
            rename: async (request) => {
              calls.renamed.push(request);
              if (options.renameFails) throw new Error('这个会话改不了名字');
              return { title: request?.title };
            },
            // A live Agent is what the compaction seam calls `runMaintenance` on, so the agent this
            // stub hands out has to carry it — without it the stub would accept any first argument
            // and hide a wrong call shape, which is exactly what happened to the `{sessionId, agent}`
            // envelope `/compact` used to pass.
            resolveAgent: async (sessionId) =>
              live.has(sessionId)
                ? { agent: { id: sessionId, runMaintenance: async (work) => work() } }
                : undefined,
            selectModel: async (request) => {
              calls.selected.push(request);
              const entry = live.get(request.sessionId);
              if (entry) {
                entry.events.push({
                  type: 'request/context',
                  data: { provider: request.provider, model: request.model, contextWindow: 200_000 },
                });
              }
              return { selected: { provider: request.provider, model: request.model } };
            },
            modelCatalog: async () => ({
              default: { provider: 'deepseek', model: 'deepseek-chat' },
              routableProviders: ['deepseek', 'anthropic', 'openai'],
              groups: [
                { id: 'deepseek', name: 'DeepSeek', models: models.filter((m) => m.provider === 'deepseek') },
                { id: 'anthropic', name: 'Anthropic', models: models.filter((m) => m.provider === 'anthropic') },
                { id: 'openai', name: 'OpenAI', models: models.filter((m) => m.provider === 'openai') },
              ],
              failures: [],
            }),
          };
        case 'workspaceRegistry':
          return {
            list: () => workspaces,
            create: async (path) => {
              calls.createdPaths.push(path);
              if (!path.startsWith('/')) throw new Error('a workspace path must be absolute');
              const existing = workspaces.find((workspace) => workspace.path === path);
              if (existing) return existing;
              const workspace = {
                id: `ws-${workspaces.length + 1}`,
                title: path.split('/').filter(Boolean).pop(),
                path,
                sessionIds: [],
              };
              workspaces.push(workspace);
              return workspace;
            },
            remove: async (workspaceIdOrPath) => {
              const idx = workspaces.findIndex(
                (w) => w.id === workspaceIdOrPath || w.path === workspaceIdOrPath
              );
              if (idx < 0) return { ok: false, removed: null };
              const [removed] = workspaces.splice(idx, 1);
              return { ok: true, removed };
            },
            archiveSession: async (sessionId) => {
              calls.archived.push(sessionId);
              // The refusal a session with work in flight gets from the real registry. `/q` archives
              // before it destroys anything, so this is the failure a test needs to be able to stage.
              if (options.archiveFails) throw new Error('这个会话正在回复，暂时不能归档');
              // Stopping the work is the archive; the **log is retained**, and the Host's session
              // controller keeps listing it — the real `workspaceRegistry.archiveSession` only adds
              // the id to a registry-global archive set (see `dsh-api-workspace-controller`).
              // Dropping the row from `sessions` here made this suite agree with the plugin's own
              // archive filter by accident, hiding the fact that the drawer's rows were unfiltered.
              live.delete(sessionId);
            },
          };
        case 'sessionQuery':
          return {
            readTitleSnapshots: async (ids) =>
              ids.map((sessionId) => ({
                sessionId,
                status: 'fulfilled',
                value: { session: { id: sessionId }, title: { title: `标题 ${sessionId}` } },
              })),
          };
        case 'agentDefaultModel':
          return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
        case 'agentPresets':
          // Faithful in the three ways that matter: `select` refuses a session that has started, the
          // rows come back with `isDefault` already resolved, and — the one every earlier version of
          // this stub got wrong — **a shipped preset publishes neither a name nor a description**.
          // The roster row is `{id, isDefault}`: the Web UI resolves the words from its own
          // dictionaries, and so does this channel. A deployment-declared preset carries the copy its
          // own YAML wrote, which is why the table below only holds a custom one.
          return {
            remoteExportList: async () => ({
              presets: (calls.presets ?? []).map((id, index) => ({
                id,
                ...(DECLARED_PRESETS[id] ?? {}),
                isDefault: index === 0,
              })),
            }),
            select: async (agent, presetId) => {
              calls.selectedPresets.push({ agentId: agent?.id, presetId });
              if (calls.startedSessions.has(agent?.id)) {
                const error = new Error('This session has already started');
                error.code = 'agent-preset/locked';
                throw error;
              }
              return presetId;
            },
          };
        case 'sessionSkillCatalog':
          return { list: async () => ({ skills: calls.skills ?? [] }) };
        case 'agents':
          return { get: (sessionId) => (live.has(sessionId) ? { id: sessionId } : undefined) };
        case 'tokenMeter':
          return { measure: () => ({ totalTokens: 42_000 }) };
        case 'sessions':
          return { get: () => ({ id: 'session-a' }) };
        case 'compaction':
          return {
            compactNow: async (agent, signal) => {
              calls.compactions.push({ agent, signal });
              if (typeof agent?.runMaintenance !== 'function') {
                throw new TypeError('agent.runMaintenance is not a function');
              }
              return { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 4200, summarySeq: 9 };
            },
          };
        default:
          return undefined;
      }
    },
  };

  return { ctx, calls, sessions, live, workspaces };
}

/**
 * Build a registry over a real store and the stub Harness.
 *
 * Every call gets its **own** state directory. Sharing one would let an earlier case's bindings
 * leak into a later one through `state.json`, which is exactly the kind of cross-test coupling that
 * makes a suite pass for the wrong reason — the first version of this file did that, and three
 * cases were reading a conversation another case had bound.
 */
/**
 * Allocates one Harness home per case.
 *
 * **A counter cannot be exported as a `let`.** ESM bindings are read-only from the importing side, so
 * `registrySeq++` in a test throws "Assignment to constant variable" — the reason this is a function.
 */
let registrySeq = 0;
export const nextCaseDir = () => {
  registrySeq += 1;
  return join(home, `case-${registrySeq}`);
};
export async function createRegistry(options = {}) {
  const dir = nextCaseDir();
  mkdirSync(dir, { recursive: true });
  process.env.DSH_HOME = dir;
  process.env.DSH_PROFILE_DIR = dir;

  const { ctx: hostCtx, calls, sessions, live } = createHarnessStub(options);
  const state = await openState({ log: quietLog });
  const config = resolveConfig({
    ...(options.defaultWorkspace ? { defaultWorkspace: options.defaultWorkspace } : {}),
    cursorBin: 'false',
    // Tests opt into paid/external project-avatar work explicitly.
    autoProjectAvatar: false,
    // Extra fields one case needs (the `mapping` switch, the admin list). One object, so a test states
    // only what it is about and the default stays the shipped default.
    ...(options.config ?? {}),
  });
  const engineHub = new EngineHub({ hostCtx, log: quietLog, getConfig: () => config });
  const ctx = engineHub.ctx;
  const router = new SessionRouter({ ctx, config, state, log: quietLog });
  const harness = new HarnessAdapter({ ctx, state, config, log: quietLog });
  const members = new MemberDirectory({ config, state, log: quietLog });
  /**
   * The **real** group lifecycle over a fake Feishu.
   *
   * The bind ceremony is the one flow where the command layer and the group layer are genuinely one
   * thing — the card asks, `attachToGroup` commits, the probe decides what the card may promise — so
   * stubbing it would assert the stub. A case that wants a different answer passes `groups` instead.
   */
  const fakeFeishu = createFakeFeishu(options.chats ? { chats: options.chats } : {});
  const openApi = await openFakeApi(fakeFeishu);
  /** Headers posted into session groups, so a case can assert that a group was not left mute. */
  const headers = [];
  const groups =
    options.groups ??
    new GroupManager({
      ctx,
      config,
      state,
      members,
      openApi,
      harness,
      log: quietLog,
      titleThrottleMs: 0,
      // The channel's job in production (`index.js`): every newly created group gets a header.
      sendHeader: async (chatId, details) => {
        headers.push({ chatId, ...details });
        return true;
      },
    });
  /**
   * The live reply cards, as far as the registry is concerned.
   *
   * `retire` is the only member any command touches — a command that repoints the conversation has to
   * close the card the session it left was streaming into — so this recorder is the whole surface and
   * `retiredCards` is what the assertions read.
   */
  const retiredCards = [];
  /** Cards posted outside a click's answer. */
  const notified = [];
  /**
   * Cards posted to one person's direct chat. `/q` is the only caller, and it has to be: it destroys
   * the group the click came from, so its receipt cannot be delivered where the click happened.
   */
  const dms = [];
  /**
   * Every trail line the command layer wrote.
   *
   * The registry's own recorder, because the operator's half of a failure is only assertable if the
   * double keeps it — `/new`'s failed rename is recorded here and shown in `/doctor`, and a suite that
   * dropped these lines could not tell "reported" from "ignored".
   */
  const trailEntries = [];
  const trail = options.trail ?? {
    record: (event, detail = {}) => trailEntries.push({ event, ...detail }),
    recordAlways: (event, detail = {}) => trailEntries.push({ event, ...detail }),
    recordFailure: (event, detail = {}) => trailEntries.push({ event, ...detail, failure: true }),
  };
  const registry = new CommandRegistry({
    harness,
    router,
    state,
    config,
    log: quietLog,
    members,
    // The real lifecycle (or the case's own stub): the bind ceremony is one flow across both layers.
    groups,
    trail,
    // Detached work reports here. Recorded rather than ignored, because "the batch ran and nobody was
    // told" is indistinguishable from "the batch never ran".
    notify: options.notify ?? (async (chatId, card) => {
      notified.push({ chatId, card });
    }),
    connectionSnapshot: () => ({ state: 'connected' }),
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    replies: {
      // The same signature and the same default as `ReplyManager.retire`: `aborted` is what makes the
      // terminal card read 「已停止生成」 rather than claiming the reply was continued somewhere.
      retire: (conversationKey, { reason = 'aborted' } = {}) => {
        retiredCards.push({ conversationKey, reason });
        return true;
      },
    },
  });
  return { registry, state, router, harness, calls, sessions, live, ctx, retiredCards, groups, fakeFeishu, notified, dms, trailEntries };
}

/**
 * A **deployment-declared** preset, with the copy its own YAML carries.
 *
 * The shipped four are deliberately absent: the Host publishes no name or description for them, and
 * the channel supplies that copy itself (see `presetDisplayCopy`). Putting them here would make the
 * suite pass against a roster the real Host never sends — which is exactly how the card shipped
 * printing `standard` twice.
 */
const DECLARED_PRESETS = {
  review: { name: '代码审查', description: '审查改动，优先找缺陷，指出文件与行号' },
};

export const chat = (overrides = {}) => ({
  chatId: 'oc_chat_1',
  chatType: 'p2p',
  senderId: 'ou_user_1',
  senderName: '张三',
  messageId: 'om_1',
  content: '',
  ...overrides,
});

export const KEY = 'oc_chat_1';

/** Add sessions to the stub corpus, so the drawer has more rows than the byte budget can hold. */
export function addSessions(sessions, count, cwd) {
  for (let index = 0; index < count; index += 1) {
    sessions.push({
      sessionId: `session-x${index}`,
      title: `会话 ${index}：一段足够长的标题，用来把卡片撑到预算附近`,
      cwd,
      updatedAt: Date.now() - index * 60_000,
      updatedLabel: '刚刚',
    });
  }
}

/** Walk every element of a card, invoking `visit` with its nesting depth. */
export function walk(elements, visit, depth = 0) {
  for (const element of elements ?? []) {
    visit(element, depth);
    walk(element.elements, visit, depth + 1);
    for (const column of element.columns ?? []) walk(column.elements, visit, depth + 1);
  }
}

export const CONTAINER_TAGS = new Set(['interactive_container', 'column_set', 'column', 'form', 'collapsible_panel']);
export const ELEMENT_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,19}$/;

console.log('slash commands');

