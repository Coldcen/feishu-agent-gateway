#!/usr/bin/env node
/**
 * Session-group suite: the Feishu side of "one group is one session".
 *
 * M0 scope — this file starts with the **API contract** the rest of the feature is built on: which
 * fields go on the wire, which must never, and how each failure Feishu can answer with is named. The
 * lifecycle tests (provision, user-managed names, archive, detach, bind ceremony) land here as those
 * milestones arrive, against the same fake.
 *
 * Why the contract matters more than it looks: three of these fields are load-bearing decisions that
 * are invisible in a chat when they are wrong —
 *
 *  - `group_message_type: 'thread'` is what makes a normal group behave as a 话题形式群, and it is the
 *    only route, because `chat_mode: 'topic'` groups cannot be created by the OpenAPI at all;
 *  - omitting `owner_id` makes the creating bot the group owner, so lifecycle operations do not
 *    require a human to promote it;
 *  - `uuid` is the idempotency key that keeps a retried provision from leaving two groups for one
 *    session.
 *
 * Run: node scripts/groups.mjs
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FeishuApiError, FeishuOpenApi } from '../../dist/channels/feishu/client/open-api/index.js';
import { GROUP_TAG_NAME } from '../../dist/channels/feishu/bridge/groups/index.js';
import { FEISHU_CODES, LIMITS, createFakeFeishu, openFakeApi } from '../lib/fake-feishu.mjs';

/**
 * Re-exported so a domain file takes everything from the harness and nothing from the library directly —
 * which is what keeps a fixture change in one place.
 */
export {
  assert,
  createFakeFeishu,
  FeishuApiError,
  FeishuOpenApi,
  FEISHU_CODES,
  GROUP_TAG_NAME,
  join,
  LIMITS,
  mkdtempSync,
  openFakeApi,
  rmSync,
  tmpdir,
};

export { finish, test } from '../lib/runner.mjs';


export const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * A real store, fake Feishu API, and the minimum Harness lifecycle adapter.
 *
 * The real `GroupManager` and state file keep the tests on the actual one-group-per-session,
 * user-managed-name, binding, and archive invariants instead of asserting a mocked store.
 */
export async function createGroupFixture(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-feishu-groups-'));
  process.env.DSH_HOME = dir;
  process.env.DSH_PROFILE_DIR = dir;

  const { openState } = await import('../../dist/shared/store.js');
  const { MemberDirectory } = await import('../../dist/channels/feishu/bridge/session/members.js');
  const { GroupManager } = await import('../../dist/channels/feishu/bridge/groups/index.js');
  const { SessionRouter } = await import('../../dist/channels/feishu/bridge/session/router.js');
  const { resolveConfig } = await import('../../dist/shared/config.js');

  const fake = createFakeFeishu(options.chats ? { chats: options.chats } : {});
  const openApi = await openFakeApi(fake);
  const state = await openState({ log: quietLog });
  const config = resolveConfig({
    mapping: 'group-per-session',
    // **A deployment has an operator.** Most cases are about what happens *after* a group exists, and the
    // group layer now refuses to create one nobody is in — so the fixture names one, and a case that is
    // specifically about an empty administration list overrides it.
    defaultMembers: ['ou_operator'],
    // Tests opt into paid/external project-avatar work explicitly.
    autoProjectAvatar: false,
    ...(options.config ?? {}),
  });
  const archives = [];
  const harness = {
    async archiveSession(sessionId) {
      archives.push({ op: 'archive', sessionId });
      // The Harness refuses to archive a session with work in flight; a case that needs the refusal
      // needs it from here, because it is the only step in the disband that can say no.
      if (options.archiveFails) throw new Error('这个会话正在回复，暂时不能归档');
    },
    async unarchiveSession(sessionId) {
      archives.push({ op: 'unarchive', sessionId });
    },
  };
  const registryArchived = [...(options.registryArchived ?? [])];
  const workspaces = options.workspaces ?? [];
  const services = new Map([
    ['sessionController', { async list() { return { items: [] }; } }],
    // The archive reconciler reads the registry's own set, which is where the Web UI's archive button
    // writes. Seeded per case, and mutable so a case can watch the marker come back off.
    [
      'workspaceRegistry',
      {
        get archivedSessionIds() {
          return registryArchived;
        },
        get: (id) => workspaces.find((workspace) => workspace.id === id),
      },
    ],
  ]);
  const ctx = { get: (key) => services.get(key) };
  const members = new MemberDirectory({ config, state, log: quietLog });
  /** Headers posted into session groups; `undefined` when a case wants a Host that cannot post any. */
  const headers = [];
  /** Every trail line the group layer wrote, so "nothing happened" has to be *recorded* as nothing. */
  const trailEntries = [];
  const trail = {
    record: (event, detail = {}) => trailEntries.push({ event, ...detail }),
    recordAlways: (event, detail = {}) => trailEntries.push({ event, ...detail }),
    // **The mark is kept, not flattened.** All three methods used to push the same shape here, so the
    // double could not see the difference the real trail keeps — and that difference is now enforced
    // (`npm run audit` refuses a `*-failed` event recorded through `recordAlways`). A double that erases
    // the property under test is how six failures stayed on the compatibility path unnoticed.
    recordFailure: (event, detail = {}) => trailEntries.push({ event, ...detail, failure: true }),
  };
  const groups = new GroupManager({
    ctx,
    config,
    state,
    members,
    openApi,
    harness,
    log: quietLog,
    trail,
    // The bot's own open_id, which the orphan sweep has to subtract from a roster. Absent means the
    // sweep cannot recognise itself — which is itself a case worth being able to state.
    botId: () => options.botId,
    ...(options.now ? { now: options.now } : {}),
    ...(options.orphanGraceMs !== undefined ? { orphanGraceMs: options.orphanGraceMs } : {}),
    ...(options.noHeader
      ? {}
      : {
          sendHeader: async (chatId, details) => {
            headers.push({ chatId, ...details });
            return true;
          },
        }),
  });
  const router = new SessionRouter({ ctx, config, state, log: quietLog });

  return {
    dir,
    fake,
    openApi,
    state,
    config,
    members,
    groups,
    router,
    archives,
    headers,
    trailEntries,
    ctx,
    /** Simulate the Web UI un-archiving: the registry set empties, and the next pass must notice. */
    cleanupRegistryArchived() {
      registryArchived.length = 0;
    },
    async cleanup() {
      await state.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A client whose next chat-create answers with this envelope, for the unhappy paths. */
export function clientAnswering(handler) {
  return new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_fake', appSecret: 'fake', domain: 'feishu' }),
    log: quietLog,
    fetchImpl: async (url, init) => {
      if (String(url).includes('/auth/v3/')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7_200 }) };
      }
      return handler(String(init?.method ?? 'GET').toUpperCase(), String(url), init);
    },
  });
}

