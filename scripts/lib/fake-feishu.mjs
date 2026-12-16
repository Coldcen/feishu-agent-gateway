#!/usr/bin/env node
/**
 * A fake Feishu OpenAPI, as a `fetchImpl` for {@link FeishuOpenApi}.
 *
 * The group work (M1 onward) is mostly *decisions about Feishu's answers* — retry when the group is
 * still being created, downgrade when the name fails review, treat a chat that rejects the rename as
 * one this channel may not rename. None of that is testable against a live tenant, and all of it is
 * testable here, so the fake exists from the beginning rather than being retrofitted.
 *
 * What it is deliberately **not**:
 *
 *  - not a router for every endpoint — it answers the ones this channel calls, and throws loudly for
 *    anything else, so a typo'd path fails a test instead of quietly returning `{}`;
 *  - not a validator of Feishu's full schema — a field the real API would reject but this one accepts
 *    is a gap, and the contract tests in `scripts/groups.mjs` are what pin the fields that matter
 *    (`group_message_type`, `uuid`, `user_id_list`, `member_id_type`, `tag_ids`).
 *
 * It does enforce the few limits whose *existence* changes a caller's design: `uuid` idempotency, the
 * 50-user / 5-bot per-call cap, the 40-tag cap, and the fact that a business failure arrives as HTTP
 * 200 with a non-zero `code`.
 *
 * @module scripts/lib/fake-feishu
 */

/** The business codes this channel branches on. Kept here so tests name them once. */
export const FEISHU_CODES = Object.freeze({
  NAME_REJECTED: 232023,
  NAME_TAKEN: 232026,
  BEING_CREATED: 232068,
  NOT_OWNER: 232002,
  NOT_ADMIN: 232016,
  NOT_IN_CHAT: 232011,
  /** The chat is gone — including the case where it is gone *because* it was just disbanded. */
  CHAT_GONE: 232006,
  RATE_LIMITED: 99991400,
});

/** Feishu's per-call ceilings, as the fake enforces them. */
export const LIMITS = Object.freeze({ USERS_PER_CALL: 50, BOTS_PER_CALL: 5, TAGS_PER_CALL: 40 });

/**
 * Build the fake.
 *
 * @param {object} [options]
 * @param {Record<string, object>} [options.chats] Pre-seeded chats, keyed by chat id.
 * @param {string[]} [options.tagNames] Pre-seeded tag names (each gets a generated id).
 * @returns {{
 *   fetch: typeof fetch,
 *   calls: object[],
 *   chats: Map<string, object>,
 *   tags: Map<string, string>,
 *   tagBinds: Map<string, Set<string>>,
 *   pins: string[],
 *   sent: object[],
 *   failNext: (failure: {code?: number, status?: number, msg?: string}) => void,
 *   lastCall: (method?: string, pathPart?: string) => object | undefined,
 *   callsTo: (method: string, pathPart: string) => object[],
 * }}
 */
export function createFakeFeishu(options = {}) {
  const chats = new Map();
  for (const [chatId, record] of Object.entries(options.chats ?? {})) {
    chats.set(chatId, {
      chatId,
      name: chatId,
      editPermission: 'all_members',
      groupMessageType: 'chat',
      members: [],
      bots: [],
      ...record,
    });
  }
  const tags = new Map();
  const tagI18n = new Map();
  const tagBinds = new Map();
  let tagCounter = 0;
  for (const name of options.tagNames ?? []) {
    tagCounter += 1;
    tags.set(`tag_${tagCounter}`, name);
  }
  const uuids = new Map();
  const pins = [];
  const sent = [];
  const calls = [];
  const failures = [];
  let chatCounter = 0;
  let messageCounter = 0;

  /** A Feishu-shaped answer: business failures are HTTP 200 with a non-zero `code`. */
  const ok = (data) => ({ ok: true, status: 200, json: async () => ({ code: 0, msg: 'success', data }) });
  const bad = (code, msg, status = 200) => ({ ok: false, status, json: async () => ({ code, msg }) });
  const nextChatId = () => {
    chatCounter += 1;
    return `oc_fake_${chatCounter}`;
  };

  /** Parse a URL's query into a plain object (the fake needs only flat string params). */
  const queryOf = (url) => Object.fromEntries(new URL(url).searchParams.entries());
  const pathOf = (url) => new URL(url).pathname;

  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const path = pathOf(url);
    const query = queryOf(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (path.includes('/auth/v3/tenant_access_token')) {
      // **Top level, not inside `data`.** This endpoint is the one Feishu call whose payload is not
      // wrapped, and a fake that wrapped it would fail every test for the wrong reason.
      return { ok: true, status: 200, json: async () => ({ code: 0, msg: 'success', tenant_access_token: 't-fake', expire: 7_200 }) };
    }
    calls.push({ method, path, query, body });

    // A scripted failure answers the call it was written for and is consumed; every other call behaves
    // normally. `when` is what makes "the *tag* write fails, the group create succeeds" expressible —
    // without it the failure would be eaten by whichever call happened to come first.
    const scripted = failures[0];
    if (scripted && (typeof scripted.when !== 'function' || scripted.when(method, path) === true)) {
      failures.shift();
      return bad(scripted.code ?? 232001, scripted.msg ?? 'scripted failure', scripted.status ?? 200);
    }

    if (method === 'GET' && path === '/open-apis/im/v1/chats') {
      return ok({
        items: [...chats.values()].map((record) => ({
          chat_id: record.chatId,
          name: record.name,
        })),
        has_more: false,
        page_token: '',
      });
    }

    if (method === 'GET' && path === '/open-apis/application/v6/scopes') {
      const grantedList = Array.isArray(options.grantedScopes) ? options.grantedScopes : [];
      return ok({
        scopes: grantedList.map((scopeName) => ({
          grant_status: 1,
          scope_name: scopeName,
          scope_type: 'tenant',
        })),
      });
    }

    if (method === 'POST' && path === '/open-apis/im/v1/chats') {
      if (query.uuid && uuids.has(query.uuid)) {
        const existing = chats.get(uuids.get(query.uuid));
        return ok({ chat_id: existing.chatId, name: existing.name, group_message_type: existing.groupMessageType });
      }
      if ((body.user_id_list ?? []).length > LIMITS.USERS_PER_CALL) return bad(232001, 'too many users');
      if ((body.bot_id_list ?? []).length > LIMITS.BOTS_PER_CALL) return bad(232001, 'too many bots');
      if (body.chat_mode !== undefined) {
        // The real API only accepts `group`, and a *topic* group cannot be created this way at all.
        if (body.chat_mode !== 'group') return bad(232001, 'chat_mode topic cannot be created by API');
      }
      const chatId = nextChatId();
      const record = {
        chatId,
        name: body.name ?? '(无主题)',
        description: body.description,
        groupMessageType: body.group_message_type ?? 'chat',
        chatType: body.chat_type ?? 'private',
        editPermission: 'all_members',
        members: [...(body.user_id_list ?? [])],
        bots: [...(body.bot_id_list ?? [])],
        avatar: body.avatar,
      };
      chats.set(chatId, record);
      if (query.uuid) uuids.set(query.uuid, chatId);
      return ok({
        chat_id: chatId,
        name: record.name,
        group_message_type: record.groupMessageType,
        chat_mode: 'group',
        chat_type: record.chatType,
        edit_permission: record.editPermission,
      });
    }

    const chatMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)$/.exec(path);
    if (chatMatch) {
      const chatId = decodeURIComponent(chatMatch[1]);
      const record = chats.get(chatId);
      if (!record) return bad(232006, 'invalid chat_id');
      if (method === 'GET') {
        return ok({
          chat_id: chatId,
          name: record.name,
          group_message_type: record.groupMessageType,
          chat_mode: record.chatMode ?? 'group',
          chat_type: record.chatType,
          edit_permission: record.editPermission,
          // The platform omits `owner_id` when the owner is a bot — a case the channel must tolerate.
          ...(record.ownerId ? { owner_id: record.ownerId } : {}),
          // Counts this app as well as the bots added through the API, as a string like the platform.
          bot_count: String(record.botCount ?? 1 + record.bots.length),
        });
      }
      if (method === 'PUT') {
        if (record.renameForbidden) return bad(232002, 'No Permission: Only chat owner or admin');
        if (body.name !== undefined) record.name = body.name;
        if (body.description !== undefined) record.description = body.description;
        if (body.avatar !== undefined) record.avatar = body.avatar;
        if (body.edit_permission !== undefined) record.editPermission = body.edit_permission;
        if (body.group_message_type !== undefined) record.groupMessageType = body.group_message_type;
        return ok({});
      }
      if (method === 'DELETE') {
        // **Disbanding destroys the chat, and the fake has to destroy it too.** A fake that only
        // returned `ok` would let a test prove the call was made while leaving the chat readable — so
        // "the sweep ran twice and did not disband twice" could not be told from "the sweep disbanded
        // a chat it could still see". A second DELETE answers the way Feishu answers: `232006`.
        if (!chats.delete(chatId)) return bad(232006, 'invalid chat_id');
        return ok({});
      }
    }

    const membersMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/.exec(path);
    if (membersMatch) {
      const chatId = decodeURIComponent(membersMatch[1]);
      const record = chats.get(chatId);
      if (!record) return bad(232006, 'invalid chat_id');
      if (method === 'POST') {
        if ((body.user_id_list ?? []).length > LIMITS.USERS_PER_CALL) return bad(232001, 'too many users');
        if ((body.bot_id_list ?? []).length > LIMITS.BOTS_PER_CALL) return bad(232001, 'too many bots');
        record.members.push(...(body.user_id_list ?? []));
        record.bots.push(...(body.bot_id_list ?? []));
        return ok({});
      }
      if (method === 'DELETE') {
        // The identifier is a query parameter on this endpoint; the contract test pins that.
        const index = record.members.indexOf(query.member_id);
        if (index === -1) return bad(232001, 'member not in chat');
        record.members.splice(index, 1);
        return ok({});
      }
      if (method === 'GET') {
        // The membership read. It answers two questions now, so it reports the **kind** of each member
        // the way the platform does — `users` carry an open_id, `bots` an app_id — because a response
        // that flattened both into one id space would make the orphan sweep untestable: it could not
        // tell "nobody is here" from "only the bot is here", which is the whole of its job.
        //
        // One page, because that is what any real session group needs; `has_more` is reported honestly
        // so a caller that walks pages is not quietly given a truncated answer.
        return ok({
          items: [
            ...record.members.map((memberId) => ({
              member_id: memberId,
              member_id_type: 'open_id',
              name: memberId,
            })),
            ...record.bots.map((botId) => ({
              member_id: botId,
              member_id_type: 'app_id',
              name: botId,
            })),
          ],
          has_more: false,
          page_token: '',
        });
      }
    }

    if (method === 'POST' && path === '/open-apis/im/v1/pins') {
      pins.push(body.message_id);
      return ok({});
    }

    const topNoticeMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/top_notice\/put_top_notice$/.exec(path);
    if (topNoticeMatch && method === 'POST') {
      const chatId = decodeURIComponent(topNoticeMatch[1]);
      const record = chats.get(chatId);
      if (!record) return bad(232006, 'invalid chat_id');
      record.topNotice = body?.chat_top_notice ?? [];
      return ok({});
    }

    // Message sends, and the reply form of them. Both answer with the id the channel stamps on the card
    // it just posted, which is what the retry tests assert on: counted calls mean "it tried again", and a
    // distinct id per send is what makes "the second attempt is the one that got through" checkable.
    if (method === 'POST' && path === '/open-apis/im/v1/messages') {
      const messageId = `om_fake_${++messageCounter}`;
      sent.push({ receiveId: body?.receive_id, msgType: body?.msg_type, content: body?.content, messageId });
      return ok({ message_id: messageId });
    }

    if (method === 'POST' && /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(path)) {
      const messageId = `om_fake_${++messageCounter}`;
      sent.push({ replyTo: decodeURIComponent(path.split('/')[5]), msgType: body?.msg_type, messageId });
      return ok({ message_id: messageId });
    }

    if (method === 'POST' && path === '/open-apis/im/v2/tags') {
      const name = body?.create_tag?.name;
      const i18nNames = body?.create_tag?.i18n_names;
      // What the live API answers (probed 2026-10-12), not what its docs say: no `duplicate_id`.
      if (String(name ?? '').length > 40) return bad(407, 'tag name over max length');
      for (const existing of tags.values()) {
        if (existing === name) return bad(402, 'duplicate name in tenant');
      }
      tagCounter += 1;
      const id = `tag_${tagCounter}`;
      tags.set(id, name);
      if (Array.isArray(i18nNames) && i18nNames.length > 0) {
        tagI18n.set(id, i18nNames);
      }
      return ok({ id });
    }

    if (path === '/open-apis/im/v2/biz_entity_tag_relation') {
      if (method === 'POST') {
        if ((body.tag_ids ?? []).length > LIMITS.TAGS_PER_CALL) return bad(230001, 'param is invalid');
        const bound = tagBinds.get(body.biz_entity_id) ?? new Set();
        for (const id of body.tag_ids ?? []) bound.add(id);
        tagBinds.set(body.biz_entity_id, bound);
        return ok({});
      }
      if (method === 'PUT') {
        if ((body.tag_ids ?? []).length > LIMITS.TAGS_PER_CALL) return bad(230001, 'param is invalid');
        const bound = tagBinds.get(body.biz_entity_id) ?? new Set();
        for (const id of body.tag_ids ?? []) bound.delete(id);
        tagBinds.set(body.biz_entity_id, bound);
        return ok({});
      }
      if (method === 'GET') {
        const bound = [...(tagBinds.get(query.biz_entity_id) ?? new Set())];
        return ok({
          tag_info_with_bind_versions: bound.map((id) => ({
            tag_info: {
              id,
              name: tags.get(id) ?? null,
              ...(tagI18n.has(id) ? { i18n_names: tagI18n.get(id) } : {}),
            },
          })),
        });
      }
    }

    throw new Error(`fake feishu: unrouted request ${method} ${path}`);
  };

  return {
    fetch: /** @type {typeof fetch} */ (fetchImpl),
    calls,
    chats,
    tags,
    tagBinds,
    pins,
    sent,
    /**
     * Make the next call fail with a Feishu business code (HTTP 200 unless a status is given).
     *
     * `when: (method, path) => boolean` narrows it to one endpoint; the queued failure waits for a call
     * that matches instead of being consumed by whichever request happens to arrive first.
     */
    failNext(failure = {}) {
      failures.push(failure);
    },
    lastCall(method, pathPart) {
      const matching = this.callsTo(method, pathPart);
      return matching[matching.length - 1];
    },
    callsTo(method, pathPart) {
      return calls.filter((call) => (!method || call.method === method) && (!pathPart || call.path.includes(pathPart)));
    },
  };
}

/** A {@link FeishuOpenApi} wired to the fake, with credentials that never leave the process. */
export async function openFakeApi(fake, { log, groupReadyDelaysMs, onRetry } = {}) {
  const { FeishuOpenApi } = await import('../../dist/channels/feishu/client/open-api/index.js');
  return new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_fake', appSecret: 'fake-secret', domain: 'feishu' }),
    log: log ?? { info() {}, warn() {}, error() {}, debug() {} },
    fetchImpl: fake.fetch,
    // **Zero by default in tests.** The production schedule is a real wait (400ms, then 1s), and a test
    // that scripts a `232068` is proving the retry *happened*, not how long the channel slept.
    groupReadyDelaysMs: groupReadyDelaysMs ?? [0, 0],
    onRetry,
  });
}