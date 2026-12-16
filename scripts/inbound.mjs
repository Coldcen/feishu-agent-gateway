#!/usr/bin/env node
/**
 * Inbound suite: a Feishu message becoming a Harness prompt.
 *
 * This is the one path where the channel decides what the *model* sees, and every mistake on it is
 * invisible from the chat: a placeholder left in the text, an attachment dropped, an image that was
 * never fetched. None of those throw; they just make the agent answer the wrong question.
 *
 * The fake Host here is deliberately shaped like the real one — `sessionController.prompt` receives
 * `content` parts, `mode: 'queue'`, and the request id derived from the Feishu event — because the
 * whole point is to assert the exact wire form that reaches it.
 *
 * Run: node scripts/inbound.mjs
 */

import assert from 'node:assert/strict';
import { finish, test } from './lib/runner.mjs';

const { mkdtempSync, mkdirSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { InboundBridge } = await import('../dist/channels/feishu/bridge/inbound.js');
const { GroupManager } = await import('../dist/channels/feishu/bridge/groups/index.js');
const { CommandRegistry } = await import('../dist/channels/feishu/commands/registry.js');
const { SessionRouter } = await import('../dist/channels/feishu/bridge/session/router.js');
const { MemberDirectory } = await import('../dist/channels/feishu/bridge/session/members.js');
const { openState } = await import('../dist/shared/store.js');
const { resolveConfig } = await import('../dist/shared/config.js');


const quietLog = { info() {}, warn() {}, error() {}, debug() {}, scope() { return this; }, setLevel() {} };

/** A PNG, as bytes; enough for the media-type sniff. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/**
 * Build the bridge over a **real** router and store.
 *
 * The content assembly under test lives in `SessionRouter.prompt`, so faking the router would only
 * assert the shape this suite already believes in. The Host side is the fake: one `sessionController`
 * that records the `prompt` request it is handed.
 *
 * @param {{failDownload?: string, promptFails?: object, commandCard?: object}} [options]
 */
let caseSeq = 0;
async function createInbound(options = {}) {
  const calls = { prompts: [], cards: [], queued: [], finalized: [], images: [], created: [], attachments: [], sent: [], quotes: [], failures: [] };
  const root = mkdtempSync(join(tmpdir(), 'dsh-inbound-'));
  mkdirSync(root, { recursive: true });
  const state = await openState({ log: quietLog, env: { DSH_PROFILE_DIR: root } });
  const made = new Set();
  const controller = {
    // A cold id: nothing is bound yet, so the router creates a session.
    inspect: async (arg) => {
      const sessionId = typeof arg === 'string' ? arg : arg?.sessionId;
      // `liveSessions` keeps sessions the case created (or bound) alive, so a binding is reused.
      if (options.liveSessions && (sessionId === 'session-managed' || made.has(sessionId))) return { sessionId };
      throw new Error('session/not-found');
    },
    create: async (request) => {
      // Faithful to the Host: a request naming both a workspace and a directory is rejected.
      if (request.workspaceId !== undefined && request.cwd !== undefined) {
        throw new Error('session.create accepts workspaceId or cwd, not both');
      }
      calls.created.push(request);
      const sessionId = `session-${(caseSeq += 1)}`;
      made.add(sessionId);
      return { sessionId };
    },
    prompt: async (request) => {
      calls.prompts.push(request);
      if (options.promptFails) throw options.promptFails;
      return options.promptResult ?? { accepted: true };
    },
  };
  if (options.promptWithTurnHook) {
    controller.promptWithTurnHook = async (request, signal, prepareTurn) => {
      if (options.promptTurnQueued !== undefined) prepareTurn(options.promptTurnQueued);
      return controller.prompt(request, signal);
    };
  }
  const router = new SessionRouter({
    ctx: {
      get: (name) => (name === 'sessionController' ? controller : undefined),
      ...(options.engineBusy ? { engineHub: { isTurnActive: () => true } } : {}),
    },
    config: resolveConfig({}),
    state,
    log: quietLog,
  });

  /**
   * The session-group gate, as `index.js` wires it.
   *
   * The lifecycle object is not what this suite is about, but the **store** is: the gate's decisions
   * come from group records, so a test that wants a group message admitted has to make the chat a
   * managed session group (`managedGroup: 'oc_g1'`).
   */
  const managed = options.managedGroup
    ? state.bind(options.managedGroup, 'session-managed', { title: '托管群' }).then(() =>
        state.markGroup(options.managedGroup, { boundAt: Date.now(), groupName: '托管群' }),
      )
    : Promise.resolve();
  await managed;
  const config = resolveConfig({ ...(options.config ?? {}) });
  const members = new MemberDirectory({ config, state, log: quietLog });

  const logged = [];
  calls.logged = logged;
  const recordingLog = {
    ...quietLog,
    info: (msg, meta) => logged.push({ msg, meta }),
    scope: () => recordingLog,
  };
  const bridge = new InboundBridge({
    config,
    log: options.recordLog ? recordingLog : quietLog,
    groups: {},
    members,
    connection: {
      channel: {
        send: async (chatId, payload, sendOptions) => {
          calls.sent.push({ chatId, payload, options: sendOptions });
          // The first send of a case can be made to fail, so the fallback path is reachable.
          if (options.sendFails && calls.sent.length === 1) throw new Error(options.sendFails);
          return { messageId: 'om_card' };
        },
      },
    },
    router,
    replies: {
      // The card is opened through `rollover`, which falls back to `ensure` when nothing is running:
      // a message sent mid-turn continues in a new card instead. The spy stays on `ensure` because
      // this suite is about the inbound path, not about which of the two opened the card.
      rollover(input) {
        calls.cards.push(input);
        return this.ensure(input);
      },
      ensure(input) {
        calls.cards.push(input);
      },
      claimPrompt(key, input) {
        calls.cards.push({ claimed: true, ...input });
      },
      enqueueQueuedTurn(key, input) {
        calls.queued.push({ key, ...input });
      },
      finalize(_key, input) {
        calls.finalized.push(input);
      },
      noteTrigger() {},
      knownBotMessages: new Set(options.knownBotMessages ?? []),
      // Present, because `inbound` calls it through an optional chain: a fake without it silently
      // skipped the attachment-recording path this suite is supposed to cover.
      noteAttachments(key, input) {
        calls.attachments.push({ key, ...input });
      },
    },
    commands: {
      handleText: async () => {
        if (options.commandFails) throw new Error(options.commandFails);
        return options.commandCard ?? null;
      },
    },
    trail: {
      record() {},
      recordAlways: (event, detail) => calls.failures.push({ event, detail }),
      recordFailure: (event, detail) => calls.failures.push({ event, detail }),
    },
    state,
    forwardWaitMs: options.forwardWaitMs,
    burstWaitMs: options.burstWaitMs,
    maxBotRelayTurns: options.maxBotRelayTurns,
    ...(options.connection ? { connection: options.connection } : {}),
    openApi: {
      ...(typeof options.listChatBotsImpl === 'function'
        ? { listChatBots: options.listChatBotsImpl }
        : Array.isArray(options.chatBots)
          ? { listChatBots: async () => options.chatBots }
          : {}),
      async sendEphemeralCard(chatId, openId, card) {
        calls.sent.push({ chatId, payload: { card }, options: { ephemeralRecipientId: openId } });
        if (options.ephemeralFails) throw new Error(options.ephemeralFails);
        return calls.sent.length === 1 ? 'om_private_card' : `om_private_card_${calls.sent.length}`;
      },
      async downloadMessageResource(input) {
        calls.images.push(input);
        if (typeof options.downloadImpl === 'function') return options.downloadImpl(input);
        if (options.failDownload) throw new Error(options.failDownload);
        return { bytes: PNG_BYTES, mediaType: 'image/png' };
      },
      // Who sent a topic's root message, as `im/v1/messages/:id` answers it.
      async getMessageSender(id) {
        return options.rootSenders?.[id] ? { senderType: options.rootSenders[id] } : undefined;
      },
      // The quoted message, as `im/v1/messages/:id` would answer it.
      async getMessage(id) {
        calls.quotes.push(id);
        if (typeof options.getMessageImpl === 'function') return options.getMessageImpl(id);
        if (options.quoteFails) throw new Error(options.quoteFails);
        return options.quoted ?? { msgType: 'text', text: '把审批超时那段改成 fail-closed' };
      },
    },
  });
  return { bridge, calls, state, members };
}

/** One normalised inbound message, as `@larksuite/channel` produces it. */
const message = (overrides = {}) => ({
  chatId: 'oc_chat_1',
  chatType: 'p2p',
  senderId: 'ou_1',
  senderName: '张三',
  messageId: 'om_1',
  content: '',
  resources: [],
  // Always a boolean from the normalizer, never absent: it is what the reply switch reads. `false` is the
  // honest default here, and the group fixtures below turn it on for a message that addresses the bot.
  mentionedBot: false,
  raw: { event_id: 'evt_1' },
  ...overrides,
});

console.log('inbound');

// ── text ───────────────────────────────────────────────────────────────────────────

await test('a bound chat gets its card before the images are fetched, and only one', async () => {
  const { bridge, calls, state } = await createInbound();
  await state.bind('oc_chat_1', 'session-bound');
  await bridge.dispatch(
    message({ content: '看图', resources: [{ type: 'image', fileKey: 'img_1' }] }),
  );
  const [first] = calls.cards;
  assert.equal(first.sessionId, 'session-bound', 'opened from the binding');
  assert.equal(first.prompt, undefined, 'before the prompt was composed');
  assert.equal(calls.images.length, 1);
  // The fake's rollover records itself and the ensure behind it: one card is two entries.
  assert.equal(calls.cards.filter((card) => !card.claimed).length, 2, 'one card, not a second');
  assert.ok(calls.cards.some((card) => card.claimed), 'the prompt path claims it');
});

await test('a plain message becomes one text part, under the Feishu event id', async () => {
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(message({ content: '帮我看下这个报错' }));

  assert.equal(calls.prompts.length, 1, 'one prompt');
  const [prompt] = calls.prompts;
  assert.deepEqual(prompt.content, [{ type: 'text', text: '帮我看下这个报错' }]);
  assert.equal(prompt.requestId, 'feishu:evt_1', 'idempotent by the platform event id');
  assert.equal(prompt.mode, 'queue');
  assert.equal(calls.created[0]?.title, undefined, 'the channel does not pin a transport placeholder as the title');
  assert.equal(calls.cards[0]?.conversationKey, 'oc_chat_1', 'the reply card was opened first');
});

await test('a steer with an unconfirmed reply warns the sender without submitting again', async () => {
  const { bridge, calls, state } = await createInbound({
    liveSessions: true,
    promptWithTurnHook: true,
    promptResult: { accepted: true, steering: 'unconfirmed' },
  });
  await state.bind('oc_chat_1', 'session-managed');
  bridge.replies.hasRunningTurn = () => true;
  await bridge.dispatch(message({ content: '补充一点' }));
  assert.equal(calls.prompts.length, 1);
  assert.equal(calls.prompts[0].autoSteer, true);
  assert.equal(calls.cards.length, 0, 'there is no second reply card');
  assert.equal(calls.queued.length, 0, 'there was no provisional queue entry');
  assert.ok(calls.sent.some(({ payload }) => JSON.stringify(payload).includes('插话送达未确认')));
});

await test('an engine turn without a live card can take a direct steer and its attachment', async () => {
  const { bridge, calls, state } = await createInbound({
    liveSessions: true,
    engineBusy: true,
    promptWithTurnHook: true,
    promptResult: { accepted: true, steered: true, steering: 'joined' },
  });
  await state.bind('oc_chat_1', 'session-managed');
  await bridge.dispatch(message({ content: '用这张图', resources: [{ type: 'image', fileKey: 'img_1' }] }));
  assert.equal(calls.prompts.length, 1);
  assert.equal(calls.prompts[0].autoSteer, true);
  assert.equal(calls.prompts[0].content.at(-1).type, 'image');
  assert.deepEqual(calls.queued, []);
  assert.deepEqual(calls.cards, []);
  assert.deepEqual(calls.attachments, [], 'the image belongs to the steer, with no second reply to retry');
});

await test('the engine registers one Feishu queue entry when the message needs a queued turn', async () => {
  const { bridge, calls, state } = await createInbound({ liveSessions: true, promptWithTurnHook: true, promptTurnQueued: true });
  await state.bind('oc_chat_1', 'session-managed');
  bridge.replies.hasRunningTurn = () => true;
  await bridge.dispatch(message({ content: '下一条任务' }));
  assert.equal(calls.prompts.length, 1);
  assert.deepEqual(calls.queued, [{ key: 'oc_chat_1', sessionId: 'session-managed', prompt: '下一条任务', requestId: 'feishu:evt_1' }]);
  assert.deepEqual(calls.cards, [], 'its own card starts when the queued turn starts');
});

await test('an unknown /name falls through to the model verbatim', async () => {
  // How a skill is invoked: `/code-review …` is not the channel's command, so it must reach the Host
  // untouched — `dsh-tool-skill` is what turns it into skill content.
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(message({ content: '/code-review 看看这个改动' }));
  assert.deepEqual(calls.prompts[0].content, [{ type: 'text', text: '/code-review 看看这个改动' }]);
});

await test('ordinary group command cards are private and topic cards retain public thread delivery', async () => {
  const card = { schema: '2.0', body: { elements: [] } };

  const direct = await createInbound({ commandCard: card });
  await direct.bridge.dispatch(message({ content: '/mode' }));
  assert.equal(direct.calls.sent.length, 1, 'the card went out');
  assert.deepEqual(direct.calls.sent[0].options, { replyInThread: false }, 'no quote in a direct chat');

  const group = await createInbound({ commandCard: card, managedGroup: 'oc_g1', config: { adminsOnlyInGroups: false } });
  await group.bridge.dispatch(message({ chatType: 'group', chatId: 'oc_g1', content: '/mode', mentionedBot: true }));
  assert.deepEqual(group.calls.sent[0].options, { ephemeralRecipientId: 'ou_1' });
  assert.equal(group.calls.sent[0].chatId, 'oc_g1');

  const topic = await createInbound({ commandCard: card, managedGroup: 'oc_g1', config: { adminsOnlyInGroups: false } });
  await topic.bridge.dispatch(
    message({ chatType: 'group', chatId: 'oc_g1', threadId: 'omt_1', content: '/mode', mentionedBot: true }),
  );
  assert.deepEqual(
    topic.calls.sent[0].options,
    { replyTo: 'om_1', replyInThread: true },
    'a topic replies publicly into the original thread',
  );
  assert.equal(topic.calls.sent[0].chatId, 'oc_g1');

  const fallback = await createInbound({ commandCard: card, managedGroup: 'oc_g1',
    ephemeralFails: 'ephemeral refused', config: { adminsOnlyInGroups: false } });
  await fallback.bridge.dispatch(message({ chatType: 'group', chatId: 'oc_g1', content: '/mode', mentionedBot: true }));
  assert.equal(fallback.calls.sent.at(-1).chatId, 'oc_g1');
  assert.deepEqual(fallback.calls.sent.at(-1).options, { replyInThread: false });
  assert.deepEqual(fallback.calls.sent.at(-1).payload.card, card);
});

await test('/btw renders Markdown on the same public card or replaces the private placeholder privately', async () => {
  for (const mode of ['direct', 'topic', 'private', 'private-unavailable', 'answer-error']) {
    const inGroup = mode === 'topic' || mode.startsWith('private');
    const chatId = inGroup ? 'oc_g1' : 'oc_chat_1';
    const { bridge, calls, state } = await createInbound({
      liveSessions: true,
      managedGroup: inGroup ? chatId : undefined,
      config: { adminsOnlyInGroups: false },
      ephemeralFails: mode === 'private-unavailable' ? 'ephemeral send refused' : undefined,
    });
    const request = message({ chatId, chatType: inGroup ? 'group' : 'p2p', mentionedBot: inGroup,
      threadId: mode === 'topic' ? 'omt_1' : undefined, content: '/btw 现在到哪步了？' });
    const conversationKey = bridge.router.conversationKey(request);
    await state.bind(conversationKey, 'session-managed');
    const answer = Promise.withResolvers();
    bridge.router.ctx.engineHub = { driverForSession: () => ({ sideQuestion: (sessionId, question) => {
      assert.equal(sessionId, 'session-managed');
      assert.equal(question, '现在到哪步了？');
      return answer.promise;
    } }) };
    bridge.commands = new CommandRegistry({ router: bridge.router, state, config: bridge.config, log: quietLog });
    const updated = [], deleted = [];
    bridge.openApi.patchMessageCard = async (id, card) => {
      updated.push({ id, card });
    };
    bridge.openApi.deleteEphemeralCard = async id => { deleted.push(id); };
    await bridge.dispatch(request);
    assert.equal(calls.sent.length, 1);
    assert.match(JSON.stringify(calls.sent[0].payload.card), /正在旁路回答/);
    assert.doesNotMatch(JSON.stringify(calls.sent[0].payload.card), /菜单/);
    assert.equal(updated.length, 0);
    if (mode === 'topic') {
      assert.deepEqual(calls.sent[0].options, { replyTo: 'om_1', replyInThread: true });
    }
    if (mode === 'answer-error') answer.reject(new Error('请求失败'));
    else answer.resolve({ answer: '**已完成**\n\n- 检查 `turn.ts`\n\n```js\nrun()\n```', route: 'fresh' });
    await new Promise(resolve => setImmediate(resolve));

    const privateCard = mode.startsWith('private');
    if (mode === 'private-unavailable') {
      assert.equal(updated.length, 0);
      assert.deepEqual(calls.sent.map(call => call.options), [{ ephemeralRecipientId: 'ou_1' }, { ephemeralRecipientId: 'ou_1' }]);
      continue;
    }
    assert.deepEqual(updated.map(call => call.id), privateCard ? [] : ['om_card']);
    if (privateCard) {
      assert.deepEqual(calls.sent.map(call => call.options), [{ ephemeralRecipientId: 'ou_1' }, { ephemeralRecipientId: 'ou_1' }]);
      assert.deepEqual(deleted, ['om_private_card']);
    } else {
      assert.equal(calls.sent.length, 1);
      assert.deepEqual(deleted, []);
    }
    const result = privateCard ? calls.sent[1].payload.card : updated[0].card;
    const body = result.body.elements[0].elements;
    assert.doesNotMatch(JSON.stringify(result), /菜单/);
    assert.match(JSON.stringify(result), /panel_close/);
    if (mode === 'answer-error') assert.match(body[1].content, /请求失败/);
    else {
      assert.equal(body[1].tag, 'markdown');
      assert.match(body[1].content, /\*\*已完成\*\*/);
      assert.match(body[1].content, /^- 检查 `turn\.ts`/m);
      assert.match(body[1].content, /```js\nrun\(\)\n```/);
      assert.match(body[2].content, /参考了最近几轮对话/);
    }
    assert.deepEqual(calls.prompts, []);
  }
});

// ── images ─────────────────────────────────────────────────────────────────────────

await test('an image message carries the picture, not its placeholder', async () => {
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(
    message({
      content: '![image](img_v2_abc)',
      resources: [{ type: 'image', fileKey: 'img_v2_abc' }],
    }),
  );

  assert.deepEqual(calls.images, [{ messageId: 'om_1', fileKey: 'img_v2_abc', type: 'image' }]);
  const [prompt] = calls.prompts;
  assert.equal(prompt.content.length, 1, 'no empty text part beside it');
  const image = prompt.content[0];
  assert.equal(image.type, 'image');
  assert.equal(image.mediaType, 'image/png');
  assert.match(image.name, /^feishu-/);
  // The Host decodes with `Buffer.from(data, 'base64')` and rejects a non-canonical payload, so the
  // round trip is asserted rather than the string.
  assert.deepEqual([...Buffer.from(image.data, 'base64')], [...PNG_BYTES], 'canonical base64 of the bytes');
});

await test('a caption and a picture travel together, in that order', async () => {
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(
    message({
      content: '这是截图 ![image](img_v2_abc) 看下',
      resources: [{ type: 'image', fileKey: 'img_v2_abc' }],
    }),
  );
  const [prompt] = calls.prompts;
  assert.equal(prompt.content[0].type, 'text');
  assert.equal(prompt.content[0].text, '这是截图 看下', 'the placeholder is removed, the sentence stays');
  assert.equal(prompt.content[1].type, 'image');
});

await test('a group message with only a picture still says who sent it', async () => {
  const { bridge, calls } = await createInbound({ managedGroup: 'oc_g1', config: { adminsOnlyInGroups: false } });
  await bridge.dispatch(
    message({
      chatType: 'group',
      chatId: 'oc_g1',
      content: '![image](img_v2_abc)',
      resources: [{ type: 'image', fileKey: 'img_v2_abc' }],
      mentionedBot: true,
    }),
  );
  const [prompt] = calls.prompts;
  assert.equal(prompt.content[0].text, '张三 发来 1 张图片', 'attribution survives an uncaptioned image');
});

await test('a picture that cannot be fetched is reported rather than dropped', async () => {
  const { bridge, calls } = await createInbound({ failDownload: 'resource download failed (HTTP 403)' });
  await bridge.dispatch(
    message({ content: '![image](img_v2_abc)', resources: [{ type: 'image', fileKey: 'img_v2_abc' }] }),
  );
  const [prompt] = calls.prompts;
  assert.equal(prompt.content.length, 1, 'no image part');
  assert.match(prompt.content[0].text, /没能取回/);
  assert.match(prompt.content[0].text, /403/, 'with the reason the model can repeat to the user');
});

await test('a file is downloaded to local inbox, its path reaches the model, and its markup is stripped', async () => {
  const { existsSync } = await import('node:fs');
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(
    message({
      content: '<file key="file_v3_1" name="报表.xlsx"/>',
      resources: [{ type: 'file', fileKey: 'file_v3_1', fileName: '报表.xlsx' }],
    }),
  );
  assert.deepEqual(calls.images, [{ messageId: 'om_1', fileKey: 'file_v3_1', type: 'file' }], 'file resource is downloaded');
  const [prompt] = calls.prompts;
  assert.equal(prompt.content.length, 1);
  assert.ok(!prompt.content[0].text.includes('<file'), 'the SDK markup is not prose');
  assert.match(prompt.content[0].text, /报表\.xlsx/, 'the file is named');
  assert.match(prompt.content[0].text, /已下载至本地路径：/, 'and its local path is injected for the agent');
  const pathMatch = prompt.content[0].text.match(/已下载至本地路径：([^\s，）]+)/);
  assert.ok(pathMatch && existsSync(pathMatch[1]), 'the downloaded file actually exists on disk');

  // Non-downloadable resources (e.g. folder) are still described without a download call.
  const folderCase = await createInbound();
  await folderCase.bridge.dispatch(
    message({
      content: '<folder key="fld_1" name="设计稿"/>',
      resources: [{ type: 'folder', fileKey: 'fld_1', fileName: '设计稿' }],
    }),
  );
  assert.deepEqual(folderCase.calls.images, [], 'folder is not downloaded');
  assert.match(folderCase.calls.prompts[0].content[0].text, /文件内容尚未接入/);
});

await test('only the first few pictures of one message are fetched', async () => {
  const { bridge, calls } = await createInbound();
  const many = Array.from({ length: 6 }, (_, index) => ({ type: 'image', fileKey: `img_${index}` }));
  await bridge.dispatch(message({ content: '', resources: many }));
  assert.equal(calls.images.length, 4, 'the batch is bounded before it is downloaded');
  assert.match(calls.prompts[0].content[0].text, /共 6 张图片/);
});

await test('the attachment identity is recorded for a retry', async () => {
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(
    message({ content: '![image](img_a)', resources: [{ type: 'image', fileKey: 'img_a' }] }),
  );
  assert.deepEqual(calls.attachments, [
    { key: 'oc_chat_1', messageId: 'om_1', fileKeys: ['img_a'] },
  ]);
});

await test('a message with nothing readable is answered here, not by the Host', async () => {
  // An image resource whose payload carried no `file_key` (so the placeholder cannot be stripped into
  // anything and no download is possible) leaves the prompt empty. The Host's own refusal is an
  // English gateway error about a contract the reader never signed, so the channel answers first.
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(message({ content: '', resources: [{ type: 'image' }] }));
  assert.equal(calls.prompts.length, 0, 'nothing was submitted');
  assert.equal(calls.sent.length, 1, 'and the reader got an explanation');
  assert.match(JSON.stringify(calls.sent[0].payload), /没有可以回答的内容/);

  // A described attachment is *not* empty: the note about it is a prompt, and it goes to the model.
  const described = await createInbound();
  await described.bridge.dispatch(message({ content: '<sticker key="s_1"/>', resources: [{ type: 'sticker' }] }));
  assert.equal(described.calls.prompts.length, 1, 'a described attachment still prompts');
});

await test('a media type the Host cannot accept never reaches the prompt', async () => {
  // The prompt schema's image type is a four-value enum, so a BMP/TIFF would be refused by the
  // gateway with a validation error instead of the actionable message the channel already has.
  const { imageMediaType } = await import('../dist/channels/feishu/client/open-api/index.js');
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const tiff = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0, 0, 0, 0]);
  assert.equal(imageMediaType('image/bmp', tiff), undefined, 'bmp is refused');
  assert.equal(imageMediaType('image/tiff', tiff), undefined, 'tiff is refused');
  assert.equal(imageMediaType('application/octet-stream', png), 'image/png', 'the bytes decide');
  assert.equal(imageMediaType('image/jpg', png), 'image/jpeg', 'and jpg is normalised');
});

// ── refusals ───────────────────────────────────────────────────────────────────────

await test('a model that cannot see is named, not quoted at', async () => {
  // The shape the Host actually throws: a broad `code` plus the specific cause in `data.reason`.
  const refusal = new Error('Model "deepseek-chat" does not support image input.');
  refusal.code = 'session/attachment-invalid';
  refusal.data = { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' };
  const { bridge, calls } = await createInbound({ promptFails: refusal });
  await bridge.dispatch(
    message({ content: '![image](img_v2_abc)', resources: [{ type: 'image', fileKey: 'img_v2_abc' }] }),
  );
  assert.equal(calls.finalized.length, 1, 'the card is closed instead of hanging');
  assert.match(calls.finalized[0].errorText, /不支持图片输入/);
  assert.match(calls.finalized[0].errorText, /\/model/, 'and says which button fixes it');
});

await test('an oversized image is explained in the user’s terms', async () => {
  // Same shape, and **only** in `data.reason`: the mapper used to read `code ?? data.reason`, so a
  // broad code hid the specific cause and this branch was never reached.
  const refusal = new Error('Image batch exceeds the configured aggregate image-byte limit.');
  refusal.code = 'session/attachment-invalid';
  refusal.data = { reason: 'IMAGES_TOO_LARGE' };
  const { bridge, calls } = await createInbound({ promptFails: refusal });
  await bridge.dispatch(
    message({ content: '![image](img_v2_abc)', resources: [{ type: 'image', fileKey: 'img_v2_abc' }] }),
  );
  assert.match(calls.finalized[0].errorText, /图片太大/);
});

await test('a reply carries the message it quoted into the prompt', async () => {
  // Feishu hands a reply only `replyToMessageId` — no text — so 「这个也改一下」 used to arrive with no
  // antecedent at all: the id was the only trace of the quote and nothing read it.
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(message({ content: '这个也改一下', replyToMessageId: 'om_quoted' }));
  assert.deepEqual(calls.quotes, ['om_quoted'], 'the quoted message is fetched');
  const [prompt] = calls.prompts;
  const text = prompt.content.map((part) => part.text ?? '').join('');
  assert.match(text, /【引用】把审批超时那段改成 fail-closed/, 'and its text leads the prompt');
  assert.match(text, /这个也改一下/, 'with the message itself after it');
});

await test('a reply that only quotes something is still a message', async () => {
  // The guard that drops an empty message would have dropped this one, because the quote is the content.
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(message({ content: '', replyToMessageId: 'om_quoted' }));
  assert.equal(calls.prompts.length, 1, 'the turn was admitted');
  const text = calls.prompts[0].content.map((part) => part.text ?? '').join('');
  assert.match(text, /【引用】/, 'on the strength of the quote alone');
});

await test('a quote that cannot be read costs a line, not the turn', async () => {
  const { bridge, calls } = await createInbound({ quoteFails: 'message not found' });
  await bridge.dispatch(message({ content: '接着上面那个改', replyToMessageId: 'om_gone' }));
  assert.equal(calls.prompts.length, 1, 'the message still reaches the agent');
  const text = calls.prompts[0].content.map((part) => part.text ?? '').join('');
  assert.match(text, /没能读取/, 'and the model is told what is missing');
  assert.match(text, /接着上面那个改/, 'with the message itself intact');
});

await test('quoting a remembered bot reply card carries its answer without an API round-trip', async () => {
  const { bridge, calls } = await createInbound();
  bridge.replies.answerForMessage = (id) => (id === 'om_bot_card' ? '第一版方案：采用双写迁移' : undefined);
  await bridge.dispatch(message({ content: '把第二阶段细化一下', replyToMessageId: 'om_bot_card' }));
  assert.equal(calls.quotes.length, 0, 'resolved from the in-memory card store without an HTTP call');
  const text = calls.prompts[0].content.map((part) => part.text ?? '').join('');
  assert.match(text, /【引用】第一版方案：采用双写迁移/, 'the bot card answer is quoted into the prompt');
});

await test('a command that throws is answered, not silently dropped', async () => {
  // The second way to get silence: a command handler that throws. Nothing was sent and nothing was said,
  // so `/skills` looked exactly like a dead channel.
  const { bridge, calls } = await createInbound({ commandFails: 'boom' });
  await bridge.dispatch(message({ content: '/skills' }));
  const card = calls.sent.at(-1)?.payload?.card;
  assert.ok(JSON.stringify(card ?? {}).includes('这个指令没能执行'), 'the reader is told what happened');
  const failed = calls.failures.find((entry) => entry.event === 'command.failed');
  assert.ok(failed, `the trail keeps the reason: ${JSON.stringify(calls.failures)}`);
  assert.ok(String(failed.detail?.error).includes('boom'), JSON.stringify(failed));
  // **No link, no change.** A failure with no remedy URL in it renders exactly as it always did — the
  // same rule `/doctor`'s `shortFailure` follows, so the fix cannot quietly reformat every other card.
  const { extractText, unescape } = await import('./lib/card-assert.mjs');
  const shown = unescape(extractText(card));
  assert.ok(shown.includes('原因：boom'), `the reason is unchanged: ${shown.slice(0, 160)}`);
  assert.equal(shown.includes('申请权限'), false, 'and nothing was appended to it');
});

await test('a command that failed on a scope keeps the link that fixes it, whole', async () => {
  // **The same paragraph round 4 taught `/doctor` to keep.** Feishu's scope failure is a sentence plus a
  // URL at the very end, and this card sliced the reason at 200 characters — which, for the real message
  // below (234 characters), cuts *inside* the link: half an app id and no `token_type` is not a link
  // anybody can click, and a reader with a permission problem is exactly the reader who needs it.
  const scopeFailure =
    'Access denied. One of the following scopes is required: [im:biz_entity_tag_relation:write].' +
    '应用尚未开通所需的应用身份权限，点击链接申请并开通任一权限即可：' +
    'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=im:biz_entity_tag_relation:write&op_from=openapi&token_type=tenant';
  const { bridge, calls } = await createInbound({ commandFails: scopeFailure });
  await bridge.dispatch(message({ content: '/skills' }));
  const { extractText, unescape } = await import('./lib/card-assert.mjs');
  const shown = unescape(extractText(calls.sent.at(-1)?.payload?.card));
  const link = 'https://open.feishu.cn/app/cli_aab17f2a9f381bc1/auth?q=im:biz_entity_tag_relation:write&op_from=openapi&token_type=tenant';
  assert.ok(shown.includes(link), `the whole link reaches the reader: ${shown.slice(0, 400)}`);
  assert.ok(shown.includes('应用尚未开通'), 'and the reason is still there');
});

await test('a card that cannot be sent falls back to text, and is recorded', async () => {
  // A failed card send used to leave the reader with nothing at all — indistinguishable from the bot
  // being offline — with the only record on stdout.
  const card = { schema: '2.0', config: {}, body: { elements: [] } };
  const { bridge, calls } = await createInbound({ commandCard: card, sendFails: 'code 230099 · card rejected' });
  await bridge.dispatch(message({ content: '/skills' }));
  assert.equal(calls.sent.length, 2, 'a second attempt was made');
  assert.equal(typeof calls.sent[1].payload.text, 'string', 'as plain text');
  assert.ok(calls.sent[1].payload.text.includes('卡片没有发出去'), calls.sent[1].payload.text);
  assert.equal(calls.failures.at(-1)?.event, 'card.send-failed', 'and the trail keeps the reason');
});

await test('the command chain is recorded end to end: received, answered, sent', async () => {
  // A `/status` that reached the handler, produced a card, and left no message anywhere could not be
  // told apart from one that never arrived — both were silence. `message.received` is the third
  // point, and the one that makes the other two worth reading: it is written before every guard, so
  // "the SDK never delivered it" and "the plugin dropped it" stop looking identical.
  const { bridge, calls } = await createInbound({ commandCard: { schema: '2.0', config: {}, body: { elements: [] } } });
  await bridge.dispatch(message({ content: '/status' }));
  const events = calls.failures.map((entry) => entry.event);
  assert.deepEqual(
    events.slice(0, 3),
    ['message.received', 'command.answered', 'card.sent'],
    JSON.stringify(events),
  );
  assert.equal(calls.failures[2].detail.messageId, 'om_card', 'with the id Feishu handed back');
});

// ── the session-group gate ─────────────────────────────────────────────────────────

/**
 * A group message, and what the bridge did with it, in one line.
 *
 * **@-mentioned by default**, because that is the precondition the rest of this section runs under: the
 * tests below are about the *other* gates, and those are reached by a message that the reply switch
 * admits. The switch's own tests are the ones that pass `mentionedBot: false` — and, since the shipped
 * default answers everything, the ones that choose 「被@才回复」 say so in their config.
 */
const groupMessage = (overrides = {}) =>
  message({ chatId: 'oc_g1', chatType: 'group', senderId: 'ou_member', content: '继续', mentionedBot: true, ...overrides });

const sentText = (calls) => JSON.stringify(calls.sent.at(-1)?.payload ?? {});

// ── the reply switch ──────────────────────────────────────────────────────────────
//
// The gate in front of everything below it. The shipped default is 「任何消息都回复」 — a session group is
// usually one person and their agent — so the tests that need the mention requirement ask for it
// explicitly; that keeps each case about the rule it names rather than about whatever the default is
// today. Under 「被@才回复」, a group message that does not address the bot never reaches the
// session-group gate at all, and the ordering is asserted here because getting it wrong is invisible from
// the chat: the reader sees the same silence either way.

await test('a group message with no @ is dropped in silence, and the drop is recorded', async () => {
  const { bridge, calls } = await createInbound({
    managedGroup: 'oc_g1',
    config: { adminsOnlyInGroups: false, groupReplyMode: 'mention' },
  });
  await bridge.onMessage(groupMessage({ content: '这个接口我改一下', mentionedBot: false }));
  assert.equal(calls.prompts.length, 0, 'the discussion did not reach the session');
  assert.equal(calls.sent.length, 0, 'and it was not answered with a card either — this is the feature');
  // Silence is the intended outcome, which is exactly why it has to be written down: nothing in the chat
  // distinguishes it from a channel that is broken.
  assert.ok(
    calls.failures.some((entry) => entry.event === 'message.dropped' && entry.detail.reason === 'no-mention'),
    'the trail records why',
  );
});

await test('an @ admits the message, and a direct chat is never filtered at all', async () => {
  const group = await createInbound({
    managedGroup: 'oc_g1',
    config: { adminsOnlyInGroups: false, groupReplyMode: 'mention' },
  });
  await group.bridge.onMessage(groupMessage({ mentionedBot: true }));
  assert.equal(group.calls.prompts.length, 1, 'the bot was addressed, so it answers');

  // Nothing about a direct chat changed: one speaker, who opened it to talk to the bot.
  const direct = await createInbound();
  await direct.bridge.onMessage(message({ content: '在吗', mentionedBot: false }));
  assert.equal(direct.calls.prompts.length, 1, 'a DM answers whether or not it mentions the bot');
  assert.equal(direct.calls.sent.length, 0, 'and never with a refusal');
});

await test('a slash command in a mention-only group needs an @, and a pasted path is not one', async () => {
  // Feishu delivers a group message to every bot. A bare `/status` must not be executed by each copy
  // of this gateway; naming the bot is what selects one of them. The `/` panel mentions that bot.
  const mention = { adminsOnlyInGroups: false, groupReplyMode: 'mention' };
  const commandCard = { schema: '2.0', config: {}, body: { elements: [] } };
  const command = await createInbound({ managedGroup: 'oc_g1', config: mention, commandCard });
  await command.bridge.onMessage(groupMessage({ content: '/status', mentionedBot: false }));
  assert.equal(command.calls.sent.length, 0, 'an unaddressed command is not answered');
  assert.equal(command.calls.prompts.length, 0, 'and it did not become a prompt');
  assert.ok(
    command.calls.failures.some((entry) => entry.detail?.reason === 'no-mention'),
    'the trail records why',
  );

  const addressed = await createInbound({ managedGroup: 'oc_g1', config: mention, commandCard });
  await addressed.bridge.onMessage(groupMessage({ content: '/status', mentionedBot: true, messageId: 'om_cmd' }));
  assert.equal(addressed.calls.sent.length, 1, 'the named bot answers the command');
  assert.equal(addressed.calls.prompts.length, 0, 'and it still does not become a prompt');

  // A skill is not in this channel's table at all — the Host resolves it — so once the bot is named it
  // falls through to the model. Without the @ it is the same silence as any other line.
  const skill = await createInbound({ managedGroup: 'oc_g1', config: mention });
  await skill.bridge.onMessage(groupMessage({ content: '/code-review 看看这个改动', mentionedBot: false }));
  assert.equal(skill.calls.prompts.length, 0, 'an unaddressed /name does not reach the model');
  await skill.bridge.onMessage(
    groupMessage({ content: '/code-review 看看这个改动', mentionedBot: true, messageId: 'om_skill' }),
  );
  assert.equal(skill.calls.prompts.length, 1, 'naming the bot lets the skill through');

  // A path pasted at the start of a line parses as a command whose *name* contains a slash, which no
  // command or skill can have. Treating it as prose is what keeps a group where people paste paths from
  // being answered mid-discussion.
  const pasted = await createInbound({ managedGroup: 'oc_g1', config: mention });
  await pasted.bridge.onMessage(groupMessage({ content: '/usr/local/bin/node 报错了', mentionedBot: false }));
  assert.equal(pasted.calls.prompts.length, 0, 'a pasted path is not admitted as a command');
  assert.equal(pasted.calls.sent.length, 0, 'and it draws no command card');
});

await test('the shipped default answers a message that does not address the bot', async () => {
  // **The default, and the reason it is the default**: a session group is usually one person and their
  // agent, so requiring an @ there is friction with nothing on the other side of it. The mention
  // requirement is for the group that has an audience — the exception — and one group switches with
  // `/reply`. Nothing here names a mode, so this also pins what a row with no opinion means.
  const { bridge, calls } = await createInbound({ managedGroup: 'oc_g1', config: { adminsOnlyInGroups: false } });
  await bridge.onMessage(groupMessage({ mentionedBot: false }));
  assert.equal(calls.prompts.length, 1, 'every admitted message is answered');
  assert.equal(calls.sent.length, 0, 'and nothing was refused');
});

await test('one group can override the deployment, in either direction', async () => {
  // This is the row `/reply` writes (`state.replyModes[chatId]`); the gate reads the same one.
  const quiet = await createInbound({ managedGroup: 'oc_g1', config: { adminsOnlyInGroups: false } });
  await quiet.state.setReplyMode('oc_g1', 'mention');
  await quiet.bridge.onMessage(groupMessage({ mentionedBot: false }));
  assert.equal(quiet.calls.prompts.length, 0, 'this group asked for 「被@才回复」 and got it');
  assert.ok(quiet.calls.failures.some((entry) => entry.detail?.reason === 'no-mention'));

  // And back the other way: a deployment on 「被@才回复」 answers in the one group that opted out of it —
  // a group that cannot disagree with the deployment is not a switch.
  const open = await createInbound({
    managedGroup: 'oc_g1',
    config: { adminsOnlyInGroups: false, groupReplyMode: 'mention' },
  });
  await open.state.setReplyMode('oc_g1', 'all');
  await open.bridge.onMessage(groupMessage({ mentionedBot: false }));
  assert.equal(open.calls.prompts.length, 1, 'the group’s own choice beats the deployment’s');

  // And clearing it hands the group back to the deployment.
  await open.state.setReplyMode('oc_g1', undefined);
  await open.bridge.onMessage(groupMessage({ mentionedBot: false, messageId: 'om_2' }));
  assert.equal(open.calls.prompts.length, 1, 'with no override, the configured default is what answers');
  assert.equal(open.calls.sent.length, 0);
});

await test('a mention-less message is not answered even when the group has something to say', async () => {
  // The switch runs before the verdicts that *speak* (unbound, archived, not-admin), so a group with an
  // explanation to offer offers it only to a message that asks. Otherwise an archived group would post
  // its restore card under every line people wrote to each other, which is the noise this feature exists
  // to remove.
  const { bridge, calls, state } = await createInbound({
    managedGroup: 'oc_g1',
    config: { groupReplyMode: 'mention' },
  });
  await state.markArchived('session-managed');
  await state.markGroup('oc_g1', { boundAt: Date.now(), archivedAt: Date.now() });
  await bridge.onMessage(groupMessage({ mentionedBot: false }));
  assert.equal(calls.sent.length, 0, 'nothing said to a line that did not address the bot');
  await bridge.onMessage(groupMessage({ mentionedBot: true, messageId: 'om_2' }));
  assert.ok(sentText(calls).includes('已归档'), 'and the explanation arrives when it is asked for');
});

await test('a mention-less message does not spend the refusal hint', async () => {
  // Ordering, asserted where it is observable: the switch runs before the administrator hint, so a
  // bystander's ordinary line is not answered *and* does not use up the one explanation they get —
  // otherwise the hint that matters (the one after they actually @ the bot) would be suppressed.
  const { bridge, calls, state } = await createInbound({
    managedGroup: 'oc_g1',
    config: { defaultMembers: ['ou_admin'], groupReplyMode: 'mention' },
  });
  await state.markGroup('oc_g1', { boundAt: Date.now() });
  await bridge.onMessage(groupMessage({ senderId: 'ou_stranger', mentionedBot: false }));
  assert.equal(calls.sent.length, 0, 'no hint for a line that never addressed the bot');
  await bridge.onMessage(
    groupMessage({ senderId: 'ou_stranger', mentionedBot: true, messageId: 'om_2' }),
  );
  assert.ok(sentText(calls).includes('只有管理员'), 'the hint still arrives when the bot is addressed');
});

await test('a managed session group admits the message, quietly', async () => {
  // The gate is structural: a group this channel owns is answered, and the answer is the same one the
  // direct chat gets — same key, same prompt, no card.
  const { bridge, calls } = await createInbound({ managedGroup: 'oc_g1', config: { adminsOnlyInGroups: false } });
  await bridge.onMessage(groupMessage());
  assert.equal(calls.prompts.length, 1, 'the message reached the session');
  assert.equal(calls.sent.length, 0, 'and nothing was refused');
});

await test('a group this channel does not manage is dropped without a word', async () => {
  const { bridge, calls } = await createInbound();
  await bridge.onMessage(groupMessage());
  assert.equal(calls.prompts.length, 0, 'no prompt: the bot is not in this conversation');
  assert.equal(calls.sent.length, 0, 'and no card either — answering strangers is how a bot becomes noise');
  assert.ok(
    calls.failures.some((entry) => entry.event === 'message.dropped' && entry.detail.reason === 'foreign-group'),
    'while the trail records why',
  );

  // **And the reason is the structural one even when nothing @-ed the bot.** The reply switch is not
  // consulted for a chat that is not ours — it could not have changed the outcome — so the trail names
  // the fact that explains the silence instead of pointing someone at a setting.
  const unaddressed = await createInbound();
  await unaddressed.bridge.onMessage(groupMessage({ mentionedBot: false }));
  assert.ok(
    unaddressed.calls.failures.some(
      (entry) => entry.event === 'message.dropped' && entry.detail.reason === 'foreign-group',
    ),
    'a foreign group is foreign however the switch is set',
  );
  assert.ok(
    !unaddressed.calls.failures.some((entry) => entry.detail?.reason === 'no-mention'),
    'so the switch is not blamed for it',
  );
});

await test('an unbound group is told it is not a session group, once per sender', async () => {
  const { bridge, calls, state } = await createInbound({ mapping: 'group-per-session' });
  await state.markGroup('oc_g1', { pendingBindAt: Date.now() });
  await bridge.onMessage(groupMessage());
  assert.equal(calls.prompts.length, 0, 'nothing is admitted before there is a session to admit it to');
  assert.ok(sentText(calls).includes('这不是会话群'), 'and the reader is told what to do');
  await bridge.onMessage(groupMessage({ messageId: 'om_2' }));
  assert.equal(calls.sent.length, 1, 'the second message is silent: one hint a minute per person');
});

async function invitedGroup(options = {}) {
  const fixture = await createInbound({
    liveSessions: true,
    burstWaitMs: 0,
    ...options,
    config: { defaultMembers: ['ou_member'], autoBindOnBotAdded: true, ...options.config },
  });
  const { bridge, state, members } = fixture;
  bridge.groups = new GroupManager({
    ctx: bridge.router.ctx, config: bridge.config, state, members,
    router: bridge.router, log: quietLog,
    harness: { startupWorkspace: async () => ({ id: 'ws_default', path: '/project' }) },
  });
  await bridge.groups.onBotAdded({ chatId: 'oc_g1', operator: { openId: 'ou_inviter' } });
  return fixture;
}

await test('an invitation waits for an addressed human prompt, then binds once and delivers that prompt', async () => {
  const { bridge, calls, state } = await invitedGroup();
  await bridge.dispatch(groupMessage({ mentionedBot: false, content: '午饭去哪吃？' }));
  await bridge.dispatch(groupMessage({ senderType: 'app', senderId: 'ou_peer', content: '你好' }));
  assert.equal(calls.created.length, 0);
  assert.equal(calls.sent.length, 0);

  const first = groupMessage({ content: '看看进度', messageId: 'om_first' });
  await Promise.all([bridge.dispatch(first), bridge.dispatch(first)]);
  const sessionId = state.sessionFor('oc_g1');
  assert.ok(sessionId);
  assert.equal(state.groupFor('oc_g1').boundBy, first.senderId);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].workspaceId, 'ws_default');
  assert.deepEqual(calls.prompts.map((p) => p.sessionId), [sessionId]);
  assert.match(JSON.stringify(calls.prompts[0].content), /看看进度/);
  assert.equal(calls.sent.length, 0);
});

await test('first-message binding respects the sender and offers a manual fallback on failure', async () => {
  const { bridge, calls, state } = await invitedGroup();
  await bridge.dispatch(groupMessage({ senderId: 'ou_stranger' }));
  assert.match(sentText(calls), /只有管理员/);
  bridge.groups.harness.startupWorkspace = async () => undefined;
  await bridge.dispatch(groupMessage({ messageId: 'om_admin' }));
  assert.match(sentText(calls), /默认工作区/);
  assert.match(sentText(calls), /绑定工作区与会话/);
  assert.equal(state.sessionFor('oc_g1'), undefined);
  assert.equal(calls.created.length, 0);
  assert.equal(calls.prompts.length, 0);
});

await test('an explicit /bind opens the picker without auto-binding or waking another bot', async () => {
  const commandCard = { schema: '2.0', body: { elements: [] } };
  for (const chatBots of [[{ id: 'ou_self' }], [{ id: 'ou_self' }, { id: 'ou_peer' }], undefined]) {
    const { bridge, calls, state } = await invitedGroup({ commandCard, chatBots });
    await bridge.dispatch(groupMessage({ content: '/bind', mentionedBot: false }));
    assert.equal(calls.sent.length, chatBots?.length === 1 ? 1 : 0);
    await bridge.dispatch(groupMessage({ content: '/bind', messageId: 'om_mentioned' }));
    assert.equal(calls.sent.at(-1).options.ephemeralRecipientId, 'ou_member');
    assert.equal(calls.created.length, 0);
    assert.equal(state.groupState('oc_g1', 'group'), 'unbound');
  }
});

await test('an invited allowlisted group with automatic binding off offers a binding entry on first contact', async () => {
  const { bridge, calls, state } = await invitedGroup({ config: { autoBindOnBotAdded: false, allowChats: ['oc_g1'] } });
  await bridge.dispatch(groupMessage({ mentionedBot: false }));
  assert.equal(calls.sent.length, 0);
  await bridge.dispatch(groupMessage({ messageId: 'om_mentioned' }));
  assert.match(sentText(calls), /绑定工作区与会话/);
  assert.equal(calls.sent[0].options.ephemeralRecipientId, 'ou_member');
  assert.equal(state.sessionFor('oc_g1'), undefined);
  assert.equal(calls.created.length, 0);
  assert.equal(calls.prompts.length, 0);
});

await test('an archived group is read-only, and names what it is', async () => {
  const { bridge, calls, state } = await createInbound({ mapping: 'group-per-session' });
  await state.bind('oc_g1', 'session-archived', { title: '旧的' });
  await state.markGroup('oc_g1', { boundAt: Date.now(), groupName: '用户保留的群名' });
  await state.markArchived('session-archived');
  await bridge.onMessage(groupMessage());
  assert.equal(calls.prompts.length, 0, 'an archived session takes no work');
  const text = sentText(calls);
  assert.ok(text.includes('已归档'), 'the card says so');
  assert.ok(text.includes('用户保留的群名'), 'and shows the user-managed group name');
  // **The archive is not undone by talking in the group, and the way out is on the card.** An archived
  // session is filtered out of every session list, so this group is the only handle on it — which is
  // what makes a button here the difference between a reachable conversation and a stranded one.
  assert.equal(state.isArchived('session-archived'), true, 'the message did not quietly unarchive it');
  const payload = calls.sent.at(-1)?.payload ?? {};
  assert.ok(JSON.stringify(payload).includes('"action":"unarchive'), 'the notice carries the restore button');
  assert.ok(JSON.stringify(payload).includes('oc_g1'), 'and addresses this group');
});

await test('a non-administrator is refused once, and an administrator passes', async () => {
  const options = { mapping: 'group-per-session', config: { defaultMembers: ['ou_admin'] } };
  const member = await createInbound(options);
  await member.state.bind('oc_g1', 'session-1', { title: 'G' });
  await member.state.markGroup('oc_g1', { boundAt: Date.now() });
  await member.bridge.onMessage(groupMessage({ senderId: 'ou_stranger' }));
  assert.equal(member.calls.prompts.length, 0, 'only the list drives the session');
  assert.ok(sentText(member.calls).includes('只有管理员'), 'and the refusal explains itself');
  await member.bridge.onMessage(groupMessage({ senderId: 'ou_stranger', messageId: 'om_2' }));
  assert.equal(member.calls.sent.length, 1, 'a second refusal within the minute is suppressed');

  const admin = await createInbound(options);
  await admin.state.bind('oc_g1', 'session-2', { title: 'G' });
  await admin.state.markGroup('oc_g1', { boundAt: Date.now() });
  await admin.bridge.onMessage(groupMessage({ senderId: 'ou_admin' }));
  assert.equal(admin.calls.prompts.length, 1, 'an administrator is admitted without a mention');
  assert.equal(admin.calls.sent.length, 0);
});

await test('a temporary administrator is admitted in their group, and nowhere else', async () => {
  // The gate asks `isAdmin(senderId, chatId)` because `/add-admin` grants one chat at a time. Asking
  // the global question alone would refuse the very person the group just vouched for — and asking
  // without a chat would admit a grant made somewhere else.
  const options = { mapping: 'group-per-session', config: { defaultMembers: ['ou_admin'] } };
  const here = await createInbound(options);
  await here.state.bind('oc_g1', 'session-temp-1', { title: 'G' });
  await here.state.markGroup('oc_g1', { boundAt: Date.now() });
  await here.state.addTempAdmin('oc_g1', 'ou_temp');
  await here.bridge.onMessage(groupMessage({ senderId: 'ou_temp' }));
  assert.equal(here.calls.prompts.length, 1, 'the grant drives the group it was made in');
  assert.equal(here.calls.sent.length, 0, 'with no refusal card');

  const elsewhere = await createInbound(options);
  await elsewhere.state.bind('oc_g1', 'session-temp-2', { title: 'G' });
  await elsewhere.state.markGroup('oc_g1', { boundAt: Date.now() });
  await elsewhere.state.addTempAdmin('oc_other', 'ou_temp');
  await elsewhere.bridge.onMessage(groupMessage({ senderId: 'ou_temp' }));
  assert.equal(elsewhere.calls.prompts.length, 0, 'a grant made in another chat does not travel here');
  assert.ok(sentText(elsewhere.calls).includes('只有管理员'), 'and the refusal still explains itself');
});

await test('/help is admitted for anyone, so the refusal is explainable', async () => {
  const { bridge, calls, state } = await createInbound({
    mapping: 'group-per-session',
    config: { defaultMembers: ['ou_admin'] },
  });
  await state.bind('oc_g1', 'session-3', { title: 'G' });
  await state.markGroup('oc_g1', { boundAt: Date.now() });
  await bridge.onMessage(groupMessage({ senderId: 'ou_stranger', content: '/help' }));
  // No command card is configured, so reaching the command layer shows up as `null` → prompt. What
  // matters here is that the gate let it through rather than sending the refusal.
  assert.ok(!sentText(calls).includes('只有管理员'), 'the help request was not refused');
  assert.equal(calls.prompts.length, 1, 'it reached the command layer');
});

await test('an unbound group is told it is not a session group', async () => {
  const { bridge, calls, state } = await createInbound({
    mapping: 'group-per-session',
    commandCard: { header: { title: { tag: 'plain_text', content: 'bind' } }, elements: [] },
  });
  await state.markGroup('oc_g1', { pendingBindAt: Date.now() });
  await bridge.onMessage(groupMessage({ content: '/new 随便' }));
  assert.ok(sentText(calls).includes('这不是会话群'), 'a command does not bind the stranger group');
  assert.equal(calls.prompts.length, 0, 'and the text is not a prompt');
});

await test('the command that leaves a gate reaches the command layer: /bind unbound, /help archived', async () => {
  const commandCard = { schema: '2.0', config: {}, body: { elements: [] } };
  const unbound = await createInbound({ mapping: 'group-per-session', commandCard });
  await unbound.state.markGroup('oc_g1', { pendingBindAt: Date.now() });
  await unbound.bridge.onMessage(groupMessage({ content: '/bind' }));
  assert.ok(!sentText(unbound.calls).includes('这不是会话群'), '/bind is not refused in the group it binds');
  assert.equal(unbound.calls.sent.length, 1, 'its card went out');

  const archived = await createInbound({ mapping: 'group-per-session', commandCard });
  await archived.state.bind('oc_g1', 'session-archived', { title: '旧的' });
  await archived.state.markGroup('oc_g1', { boundAt: Date.now(), groupName: '已归档·旧的', archiveName: '旧的' });
  await archived.state.markArchived('session-archived');
  await archived.bridge.onMessage(groupMessage({ content: '/help' }));
  assert.ok(!sentText(archived.calls).includes('已归档'), '/help is not answered with the archive notice');
  assert.equal(archived.calls.sent.length, 1, 'its card went out');

  // A gated command that produces no card still never becomes a prompt in a chat with no session.
  const silent = await createInbound({ mapping: 'group-per-session' });
  await silent.state.markGroup('oc_g1', { pendingBindAt: Date.now() });
  await silent.bridge.onMessage(groupMessage({ content: '/bind' }));
  assert.equal(silent.calls.prompts.length, 0, 'and the text is not a prompt');
});

await test('the configured allowlist still opens a chat this channel does not manage', async () => {
  // The second half of the double whitelist: a deployment may name a group the channel did not create.
  const { bridge, calls } = await createInbound({
    mapping: 'group-per-session',
    config: { allowChats: ['oc_known'] },
  });
  await bridge.onMessage(groupMessage({ chatId: 'oc_known' }));
  assert.equal(calls.prompts.length, 1, 'an allowlisted group is answered');
  await bridge.onMessage(groupMessage({ chatId: 'oc_unknown' }));
  assert.equal(calls.prompts.length, 1, 'while an unknown one is still ignored');
});

await test('turning the administrator rule off lets any member drive', async () => {
  const { bridge, calls, state } = await createInbound({
    mapping: 'group-per-session',
    config: { defaultMembers: ['ou_admin'], adminsOnlyInGroups: false },
  });
  await state.bind('oc_g1', 'session-4', { title: 'G' });
  await state.markGroup('oc_g1', { boundAt: Date.now() });
  await bridge.onMessage(groupMessage({ senderId: 'ou_stranger' }));
  assert.equal(calls.prompts.length, 1, 'the list decides who is invited, not who may speak');
  assert.equal(calls.sent.length, 0);
});

await test('a forwarded merge_forward message gets a one-click summary instruction or expands via getMessage', async () => {
  const { bridge, calls } = await createInbound();
  await bridge.dispatch(
    message({
      content: '<forwarded_messages>\nou_alice:\n    需要在周五前上线审批流\nou_bob:\n    收到，今天先出接口\n</forwarded_messages>',
    }),
  );
  assert.equal(calls.prompts.length, 1);
  const text = calls.prompts[0].content.map((part) => part.text ?? '').join('');
  assert.match(text, /需要在周五前上线审批流/, 'forwarded transcript is preserved');
  assert.match(text, /请梳理并总结以上合并转发的聊天记录/, 'one-click summary instruction is appended');

  // Quoting a merge_forward message expands its child items and preserves newlines up to 4000 chars.
  const quotedForward = await createInbound({
    quoted: {
      msgType: 'merge_forward',
      text: '<forwarded_messages>\nou_pm:\n    需求A：支持导出 PDF\nou_dev:\n    排期在周三\n</forwarded_messages>',
    },
  });
  await quotedForward.bridge.dispatch(
    message({ content: '帮我拆成任务清单', replyToMessageId: 'om_merge_1' }),
  );
  const quotedPrompt = quotedForward.calls.prompts[0].content.map((part) => part.text ?? '').join('');
  assert.match(quotedPrompt, /【引用】<forwarded_messages>\nou_pm:\n    需求A：支持导出 PDF/, 'multiline forwarded quote stays intact');
  assert.match(quotedPrompt, /帮我拆成任务清单/);

  // Quoting an image or file message downloads the quoted attachment and passes it into the turn.
  const quotedImage = await createInbound({
    quoted: {
      msgType: 'image',
      resources: [{ type: 'image', fileKey: 'img_quoted_1' }],
    },
  });
  await quotedImage.bridge.dispatch(
    message({ content: '看下这张图里的报错', replyToMessageId: 'om_img_quote' }),
  );
  assert.deepEqual(quotedImage.calls.images, [{ messageId: 'om_img_quote', fileKey: 'img_quoted_1', type: 'image' }]);
  const imgPromptParts = quotedImage.calls.prompts[0].content;
  assert.equal(imgPromptParts.some((p) => p.type === 'image'), true, 'quoted image is attached as an image part');
  assert.match(imgPromptParts[0].text, /已附带被引用的 1 张图片/);
});

await test('EngineHub auto-selects the online engine when the configured defaultEngine is offline', async () => {
  const { EngineHub } = await import('../dist/engines/hub.js');
  const hub = new EngineHub({
    hostCtx: {},
    log: quietLog,
    getConfig: () => ({ defaultEngine: 'dsh' }),
    cursorEngine: {},
    dshEngine: {},
  });
  hub.detector.states.set('dsh', { id: 'dsh', online: false, checkedAt: Date.now() });
  hub.detector.states.set('cursor', { id: 'cursor', online: true, checkedAt: Date.now() });
  assert.equal(hub.resolveEngine({}), 'cursor', 'falls back to online cursor when default dsh is offline');
  assert.equal(hub.resolveEngine({ chatEngine: 'dsh' }), 'dsh', 'explicit chatEngine still respected');
  hub.dispose();
});

await test('slash commands run concurrently while a prompt is in flight without overwriting noteTrigger', async () => {
  const { bridge, calls } = await createInbound({
    commandCard: { header: { title: { content: '状态' } }, body: { elements: [] } },
  });
  const triggers = [];
  bridge.replies.noteTrigger = (_key, info) => triggers.push(info.text);

  let releasePrompt;
  const promptGate = new Promise((resolve) => {
    releasePrompt = resolve;
  });
  let markPromptEntered;
  const promptEntered = new Promise((resolve) => {
    markPromptEntered = resolve;
  });
  const origPrompt = bridge.router.prompt.bind(bridge.router);
  bridge.router.prompt = async (req) => {
    markPromptEntered();
    await promptGate;
    return origPrompt(req);
  };

  // Start a slow prompt in the chat (has not resolved yet)
  const runningPrompt = bridge.onMessage(message({ messageId: 'om_slow', content: '正在跑的长任务' }));
  await promptEntered;
  assert.equal(calls.prompts.length, 0, 'prompt is still blocked inside router.prompt');

  // While the prompt is in flight, send a slash command `/status` in the same chat
  await bridge.onMessage(message({ messageId: 'om_cmd', content: '/status' }));
  assert.equal(calls.sent.length, 1, 'slash command answered immediately while prompt is still running');
  assert.deepEqual(triggers, ['正在跑的长任务'], 'slash command did not overwrite noteTrigger of the active turn');

  releasePrompt();
  await runningPrompt;
  assert.equal(calls.prompts.length, 1, 'the slow prompt finishes cleanly afterwards');
});

await test('Bot Custom Menu: syncBotCustomMenu patches app ability & publishes version, and onBotMenu routes menu clicks to P2P cards', async () => {
  const { FeishuOpenApi } = await import('../dist/channels/feishu/client/open-api/index.js');
  const requests = [];
  const api = new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_menu_test_app', appSecret: 'sec', domain: 'feishu' }),
    log: quietLog,
  });
  api.request = async (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path.includes('/app_versions')) {
      return { data: { items: [{ version: '1.0.3' }] } };
    }
    if (method === 'POST' && path.includes('/publish')) {
      return { data: { version: body.version, version_id: 'oav_1' } };
    }
    return { data: {} };
  };

  const syncRes = await api.syncBotCustomMenu({ force: true });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.published, true);
  assert.equal(syncRes.version, '1.0.4', 'increments patch version from 1.0.3 to 1.0.4');
  const patchReq = requests.find((r) => r.method === 'PATCH' && r.path.includes('/ability'));
  assert.ok(patchReq, 'called PATCH /open-apis/application/v7/applications/:app_id/ability');
  assert.equal(patchReq.body.bot.bot_menu_enable, true, 'enables bot custom menu');
  assert.equal(patchReq.body.bot.bot_menu_display_strategy, 2, 'sets persistent menu display strategy');
  assert.equal(
    patchReq.body.bot.bot_menus.length,
    10,
    'registers exactly 10 top-level and sub-level menu items within Feishu OpenAPI max len is 10 limit',
  );

  // Verify onBotMenu routes `application.bot.menu_v6` event_key to slash command card in P2P chat
  const { bridge, calls, state } = await createInbound({
    commandCard: { header: { title: { content: 'MENU' } }, body: { elements: [] } },
  });
  await state.setOwner('oc_p2p_user1', 'ou_user1');
  await bridge.onBotMenu({
    header: { event_id: 'ev_menu_click_1', event_type: 'application.bot.menu_v6' },
    event: {
      event_key: 'menu',
      operator: { operator_name: 'Alice', operator_id: { open_id: 'ou_user1' } },
      timestamp: 1792729000,
    },
  });
  assert.equal(calls.sent.length, 1, 'sent the command card to the P2P chat');
  assert.equal(calls.sent[0].chatId, 'oc_p2p_user1', 'resolved the user existing P2P chatId from state');
});

await test('Feishu forward + leave-a-comment coalesces into one context+note prompt, while solo forward stays one message and child images resolve', async () => {
  // 1. Merge-forward + trailing comment (even when comment arrives slightly earlier due to sub-message expansion)
  const { bridge, calls } = await createInbound({ forwardWaitMs: 60, burstWaitMs: 60 });
  await Promise.all([
    bridge.onMessage(
      message({
        messageId: 'om_fwd_1',
        rawContentType: 'merge_forward',
        createTime: 1794500000100,
        content: '<forwarded_messages>\n[2026-11-13] 李四:\n    MCP PKCE 回调拿不到 IAM token\n</forwarded_messages>',
      }),
    ),
    bridge.onMessage(
      message({
        messageId: 'om_comment_1',
        rawContentType: 'text',
        createTime: 1794500000180,
        content: '调研下这段转发讨论的问题，看我们怎么接最安全',
        raw: { event_id: 'evt_comment_1' },
      }),
    ),
  ]);
  assert.equal(calls.prompts.length, 1, 'forward + comment merged into a single Agent turn');
  const mergedText = calls.prompts[0].content.map((p) => p.text ?? '').join('');
  assert.match(mergedText, /【转发上下文】[\s\S]*MCP PKCE 回调拿不到 IAM token/, 'forwarded content becomes context background');
  assert.match(mergedText, /【留言备注】[\s\S]*调研下这段转发讨论的问题/, 'second message becomes user note');
  assert.ok(!mergedText.includes('请梳理并总结以上合并转发的聊天记录'), 'default summary prompt is omitted when user left a comment');

  // 2. Solo forward without a comment proceeds as a single context message after the window
  const solo = await createInbound({ forwardWaitMs: 35, burstWaitMs: 0 });
  await solo.bridge.onMessage(
    message({
      messageId: 'om_fwd_solo',
      rawContentType: 'merge_forward',
      createTime: 1794500005000,
      content: '<forwarded_messages>\n[2026-11-13] 王五:\n    周五发版窗口定在晚八点\n</forwarded_messages>',
    }),
  );
  assert.equal(solo.calls.prompts.length, 1, 'solo forward without comment still submits cleanly as 1 message');
  assert.match(solo.calls.prompts[0].content[0].text, /请梳理并总结以上合并转发的聊天记录/);

  // 3. Mention-gated group: forwarded message (no @bot) + trailing comment (@bot) recovers forwarded context
  const groupCase = await createInbound({
    managedGroup: 'oc_g1',
    config: { adminsOnlyInGroups: false, groupReplyMode: 'mention' },
    forwardWaitMs: 30,
    burstWaitMs: 30,
  });
  await groupCase.bridge.onMessage(
    groupMessage({
      chatId: 'oc_g1',
      messageId: 'om_gfwd',
      rawContentType: 'interactive',
      mentionedBot: false,
      createTime: 1794500010000,
      content: '告警卡片：订单服务 P99 延迟突破 3s',
    }),
  );
  assert.equal(groupCase.calls.prompts.length, 0, 'unmentioned forward in mention-mode group waits quietly');
  await groupCase.bridge.onMessage(
    groupMessage({
      chatId: 'oc_g1',
      messageId: 'om_gcomment',
      rawContentType: 'text',
      mentionedBot: true,
      createTime: 1794500010300,
      content: '帮我排查这个告警的原因',
      raw: { event_id: 'evt_gcomment' },
    }),
  );
  assert.equal(groupCase.calls.prompts.length, 1, 'trailing @bot comment pulls in the preceding forwarded card');
  const groupMerged = groupCase.calls.prompts[0].content.map((p) => p.text ?? '').join('');
  assert.match(groupMerged, /【转发上下文】[\s\S]*订单服务 P99 延迟突破 3s/);
  assert.match(groupMerged, /【留言备注】[\s\S]*张三：帮我排查这个告警的原因/);

  // 4. Child images inside merge_forward download under child message_id while Card 2.0 fallback icons are skipped
  const { FeishuOpenApi } = await import('../dist/channels/feishu/client/open-api/index.js');
  const api = new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_x', appSecret: 'sec', domain: 'feishu' }),
    log: quietLog,
  });
  api.request = async () => ({
    data: {
      items: [
        { message_id: 'om_mf_root', msg_type: 'merge_forward', body: { content: 'Merged and Forwarded Message' } },
        {
          message_id: 'om_card_child',
          upper_message_id: 'om_mf_root',
          msg_type: 'interactive',
          body: {
            content: JSON.stringify({
              elements: [[{ tag: 'img', image_key: 'img_v3_spinner_icon' }, { tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]],
            }),
          },
        },
        {
          message_id: 'om_img_child',
          upper_message_id: 'om_mf_root',
          msg_type: 'image',
          body: { content: JSON.stringify({ image_key: 'img_v3_real_screenshot' }) },
        },
      ],
    },
  });
  const parsedMf = await api.getMessage('om_mf_root');
  assert.deepEqual(
    parsedMf.resources,
    [{ type: 'image', fileKey: 'img_v3_real_screenshot', messageId: 'om_img_child' }],
    'extracts real child image with child messageId and skips interactive card icon',
  );

  const mfInbound = await createInbound({
    getMessageImpl: async () => parsedMf,
    downloadImpl: async ({ messageId: mid, fileKey }) => {
      if (mid !== 'om_img_child') throw new Error('File not in msg.');
      assert.equal(fileKey, 'img_v3_real_screenshot');
      return { bytes: PNG_BYTES, mediaType: 'image/png' };
    },
  });
  await mfInbound.bridge.dispatch(
    message({
      messageId: 'om_mf_root',
      rawContentType: 'merge_forward',
      content: '<forwarded_messages>\n截图见附件\n</forwarded_messages>',
      resources: [
        { type: 'image', fileKey: 'img_v3_spinner_icon' },
        { type: 'image', fileKey: 'img_v3_real_screenshot' },
      ],
    }),
  );
  assert.equal(mfInbound.calls.prompts.length, 1);
  assert.equal(
    mfInbound.calls.prompts[0].content.some((p) => p.type === 'image'),
    true,
    'child screenshot downloaded cleanly via child message_id without File not in msg. error',
  );
});

await test('a plain message is admitted at once, and waits for a burst only while a forward is being expanded', async () => {
  // The 450 ms window used to hold every live message, so it sat in front of all feedback. It now opens
  // only when the connection reports a merge-forward expansion in flight: the race it exists for.
  const live = { createTime: Date.now(), content: '你好', raw: { event_id: 'evt_live' } };
  const idle = await createInbound({ connection: { channel: {}, expansionsInFlight: 0, lastExpansionAt: 0 } });
  let started = Date.now();
  await idle.bridge.dispatch(message({ ...live, messageId: 'om_live_1' }));
  assert.equal(idle.calls.prompts.length, 1);
  assert.ok(Date.now() - started < 300, `no burst wait without a forward in flight (${Date.now() - started} ms)`);

  const busy = await createInbound({ connection: { channel: {}, expansionsInFlight: 1, lastExpansionAt: 0 } });
  started = Date.now();
  await busy.bridge.dispatch(message({ ...live, messageId: 'om_live_2', raw: { event_id: 'evt_live_2' } }));
  assert.equal(busy.calls.prompts.length, 1);
  assert.ok(Date.now() - started >= 400, `waits for the forward it may belong to (${Date.now() - started} ms)`);
});

await test('a forwarded card that normalises to [interactive card] is re-read as the card itself, links included', async () => {
  // What the SDK hands over for a forwarded card whose event payload is degraded: no title, no body,
  // no link — just its own stand-in. The payload is recoverable from `im/v1/messages/:id` with
  // `card_msg_content_type=user_card_content`, which is what `getMessage` now asks for.
  const cardText = [
    '**需求** `7169431508` — 【整流器】巡检任务默认配置时间统一调整一个小时一次，错峰削峰',
    'https://project.feishu.cn/ited/story/detail/7169431508',
  ].join('\n');
  const cardCase = await createInbound({
    managedGroup: 'oc_g1',
    config: { adminsOnlyInGroups: false, groupReplyMode: 'mention' },
    forwardWaitMs: 30,
    burstWaitMs: 30,
    getMessageImpl: async (id) => (id === 'om_gcard' ? { msgType: 'interactive', text: cardText } : undefined),
  });
  await cardCase.bridge.onMessage(
    groupMessage({
      messageId: 'om_gcard',
      rawContentType: 'interactive',
      mentionedBot: false,
      createTime: 1794500020000,
      content: '[interactive card]',
    }),
  );
  await cardCase.bridge.onMessage(
    groupMessage({
      messageId: 'om_gcard_comment',
      rawContentType: 'text',
      createTime: 1794500020300,
      content: '先处理需求吧，看看这个需求你准备怎么实现？',
      raw: { event_id: 'evt_gcard_comment' },
    }),
  );

  assert.equal(cardCase.calls.prompts.length, 1, 'card + comment is still one turn');
  const merged = cardCase.calls.prompts[0].content.map((p) => p.text ?? '').join('');
  assert.match(merged, /【转发上下文】[\s\S]*7169431508/, 'the card title reaches the model');
  assert.match(merged, /https:\/\/project\.feishu\.cn\/ited\/story\/detail\/7169431508/, 'and so does its link');
  assert.ok(!merged.includes('[interactive card]'), 'the placeholder is not what the model sees');
  assert.match(merged, /【留言备注】[\s\S]*先处理需求吧/, 'the comment is still the note, not the card');
  assert.deepEqual(cardCase.calls.quotes, ['om_gcard'], 'fetched once, by the card message id');

  // The request itself has to name the raw content type; without it Feishu answers with the same
  // degraded body the event carried, and every card reads as 「请升级至最新版本客户端」.
  const { FeishuOpenApi } = await import('../dist/channels/feishu/client/open-api/index.js');
  const paths = [];
  const api = new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_card_test_app', appSecret: 'sec', domain: 'feishu' }),
    log: quietLog,
  });
  api.request = async (method, path) => {
    paths.push({ method, path });
    return {
      data: {
        items: [
          {
            message_id: 'om_card',
            msg_type: 'interactive',
            body: {
              content: JSON.stringify({
                schema: '2.0',
                body: {
                  elements: [
                    { tag: 'markdown', content: '**需求** 7169431508' },
                    {
                      tag: 'column_set',
                      columns: [
                        {
                          tag: 'column',
                          elements: [
                            {
                              tag: 'button',
                              text: { tag: 'plain_text', content: '查看需求' },
                              url: 'https://project.feishu.cn/ited/story/detail/7169431508',
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              }),
            },
          },
        ],
      },
    };
  };
  const fetched = await api.getMessage('om_card');
  assert.match(paths[0].path, /card_msg_content_type=user_card_content/, 'asks for the raw card, not the degraded one');
  assert.match(fetched.text, /7169431508/);
  assert.match(
    fetched.text,
    /查看需求\(https:\/\/project\.feishu\.cn\/ited\/story\/detail\/7169431508\)/,
    'a button keeps its link, not just its label',
  );
});

await test('redelivery dedup expires by age, not by how many messages came in between', async () => {
  // A count cap of 512 evicted ids still inside the 120s window, so a busy minute let Feishu's
  // redelivery of an earlier message through as a new one.
  const { bridge } = await createInbound();
  bridge.rememberDelivery('om_first');
  for (let i = 0; i < 600; i += 1) bridge.rememberDelivery(`om_${i}`);
  assert.ok(bridge.recentMessages.has('om_first'), 'an id inside the window survives a burst of 600');

  const old = Date.now() - 200_000;
  bridge.recentMessages.clear();
  bridge.rememberDelivery('om_stale', old);
  for (let i = 0; i < 600; i += 1) bridge.rememberDelivery(`om_new_${i}`);
  assert.equal(bridge.recentMessages.has('om_stale'), false, 'an id past the window is pruned');
});

// ── topics ───────────────────────────────────────────────────────────────────────────

const topicGroupMessage = (overrides = {}) =>
  message({ chatId: 'oc_g1', chatType: 'group', senderId: 'ou_member', mentionedBot: true, content: '看一下', ...overrides });
const OPEN = { adminsOnlyInGroups: false };

await test('in a chat-mode group the main stream is one conversation, and a topic of your own is another', async () => {
  const { bridge, calls, state } = await createInbound({ managedGroup: 'oc_g1', config: OPEN, burstWaitMs: 0, liveSessions: true });
  await state.setWorkspace('oc_g1', 'ws_group');
  await bridge.dispatch(topicGroupMessage({ messageId: 'om_a', raw: { event_id: 'e_a' } }));
  await bridge.dispatch(topicGroupMessage({ messageId: 'om_b', raw: { event_id: 'e_b' }, content: '再看' }));
  assert.equal(calls.prompts.length, 2);
  assert.equal(calls.created.length, 0, 'the main stream stays on the group session');
  assert.deepEqual(calls.prompts.map((p) => p.sessionId), ['session-managed', 'session-managed']);

  // A topic started from a person's own message is a session of its own.
  await bridge.dispatch(topicGroupMessage({ messageId: 'om_t1', threadId: 'omt_1', rootId: 'om_user_root', raw: { event_id: 'e_t1' } }));
  assert.equal(calls.created.length, 1, 'a new session for the topic');
  assert.notEqual(calls.prompts.at(-1).sessionId, 'session-managed');
  assert.equal(calls.created[0].workspaceId, 'ws_group', 'created in the group workspace');
});

await test('in a chat-mode group a topic off the bot reply continues the main conversation', async () => {
  const { bridge, calls } = await createInbound({ managedGroup: 'oc_g1', knownBotMessages: ['om_bot_card'], config: OPEN, burstWaitMs: 0, liveSessions: true });
  await bridge.dispatch(topicGroupMessage({ messageId: 'om_f', threadId: 'omt_2', rootId: 'om_bot_card', raw: { event_id: 'e_f' } }));
  assert.equal(calls.created.length, 0, 'no new session for a follow-up');
  assert.equal(calls.prompts.at(-1).sessionId, 'session-managed');

  // A root this process does not remember is asked of Feishu.
  const other = await createInbound({ managedGroup: 'oc_g1', rootSenders: { om_old_card: 'app' }, config: OPEN, burstWaitMs: 0, liveSessions: true });
  await other.bridge.dispatch(topicGroupMessage({ messageId: 'om_g', threadId: 'omt_3', rootId: 'om_old_card', raw: { event_id: 'e_g' } }));
  assert.equal(other.calls.created.length, 0);
  assert.equal(other.calls.prompts.at(-1).sessionId, 'session-managed');
});

await test('in a topic-mode group every topic is its own session, bound by the group workspace', async () => {
  const { bridge, calls, state } = await createInbound({ config: OPEN, burstWaitMs: 0, liveSessions: true });
  await state.markGroup('oc_tg', { groupMessageType: 'thread', boundAt: Date.now(), workspaceId: 'ws_topic', groupName: '话题群' });
  await state.setWorkspace('oc_tg', 'ws_topic');
  const topic = (threadId, id) =>
    message({ chatId: 'oc_tg', chatType: 'group', senderId: 'ou_member', mentionedBot: true, content: '任务', threadId, rootId: id, messageId: id, raw: { event_id: `e_${id}` } });
  await bridge.dispatch(topic('omt_a', 'om_ta'));
  await bridge.dispatch(topic('omt_b', 'om_tb'));
  await bridge.dispatch(topic('omt_a', 'om_ta2'));
  assert.equal(calls.created.length, 2, 'one session per topic, reused within it');
  assert.deepEqual(calls.created.map((c) => c.workspaceId), ['ws_topic', 'ws_topic'], 'each in the group workspace');
  const [a1, b1, a2] = calls.prompts.map((p) => p.sessionId);
  assert.notEqual(a1, b1, 'two topics, two sessions');
  assert.equal(a1, a2, 'the same topic keeps its session');
  assert.equal(state.sessionFor('oc_tg'), undefined, 'the group itself holds no session');
  assert.ok(state.sessionFor('oc_tg:t:omt_a'), 'the topic binding is stored under its own key');
});

await test('topic bindings survive a restart', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const root = mk(join(tmpdir(), 'dsh-topic-keep-'));
  const first = await openState({ log: quietLog, env: { DSH_PROFILE_DIR: root } });
  await first.bind('oc_tg:t:omt_a', 'session-topic');
  await first.bind('oc_tg', 'session-main');
  await new Promise((r) => setTimeout(r, 30));
  const second = await openState({ log: quietLog, env: { DSH_PROFILE_DIR: root } });
  assert.equal(second.sessionFor('oc_tg:t:omt_a'), 'session-topic', 'not folded back onto the group');
  assert.equal(second.sessionFor('oc_tg'), 'session-main');
});

await test('an unbound topic group answers an @ in a topic with the bind card, in that topic', async () => {
  const bindCard = { schema: '2.0', header: { title: { content: 'BIND' } } };
  const { bridge, calls, state } = await createInbound({ commandCard: bindCard });
  await state.markGroup('oc_tg2', { groupMessageType: 'thread', pendingBindAt: Date.now(), createdByBot: false });
  await bridge.dispatch(
    message({ chatId: 'oc_tg2', chatType: 'group', mentionedBot: true, content: '你好', threadId: 'omt_x', messageId: 'om_x', raw: { event_id: 'e_x' } }),
  );
  assert.equal(calls.prompts.length, 0, 'nothing is admitted before the group is bound');
  const sent = calls.sent.at(-1);
  assert.equal(sent.payload.card, bindCard, 'the bind card itself');
  assert.equal(sent.options.replyTo, 'om_x', 'as a reply to the message');
  assert.equal(sent.options.replyInThread, true, 'inside the topic, never a new one');
});

// ── Agent @Agent (bot-to-bot collaboration) ─────────────────────────────────────────

await test('Agent @Agent: drops self and unmentioned bot messages even in reply-all groups, gates unauthorized bots, and preserves human owner', async () => {
  const sentCards = [];
  const customConn = {
    channel: {
      botIdentity: { openId: 'ou_self_bot', name: 'Coding' },
      send: async (chatId, payload, options) => {
        sentCards.push({ chatId, payload, options });
        return { messageId: `om_notice_${sentCards.length}` };
      },
    },
    memberNameById: (_chatId, openId) => (openId === 'ou_peer_bot' ? '多啦C梦' : undefined),
  };
  const { bridge, calls, state } = await createInbound({
    managedGroup: 'oc_a2a',
    config: { groupReplyMode: 'all', adminsOnlyInGroups: true, defaultMembers: ['ou_human_admin'] },
    connection: customConn,
    knownBotMessages: ['om_self_known'],
    burstWaitMs: 0,
    liveSessions: true,
  });

  // Human admin speaks first and becomes the group owner.
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a',
      chatType: 'group',
      senderId: 'ou_human_admin',
      senderName: '王文杰',
      mentionedBot: true,
      content: '启动联调',
      messageId: 'om_h1',
      raw: { event_id: 'ev_h1' },
    }),
  );
  assert.equal(calls.prompts.length, 1);
  assert.equal(state.ownerOf('oc_a2a'), 'ou_human_admin');

  // 1) Self bot message (by senderId or knownBotMessages) -> self-bot drop.
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a',
      chatType: 'group',
      senderId: 'ou_self_bot',
      senderIsBot: true,
      mentionedBot: true,
      content: '自言自语',
      messageId: 'om_self_1',
      raw: { event_id: 'ev_self_1' },
    }),
  );
  assert.equal(calls.failures.at(-1)?.detail?.reason, 'self-bot');

  // 2) Peer bot `Working` / streaming card without @thisBot in a `groupReplyMode: 'all'` group -> bot-no-mention drop.
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a',
      chatType: 'group',
      senderId: 'ou_peer_bot',
      senderIsBot: true,
      mentionedBot: false,
      content: 'Working',
      messageId: 'om_peer_working',
      raw: { event_id: 'ev_peer_working' },
    }),
  );
  assert.equal(calls.prompts.length, 1, 'unmentioned peer-bot chatter never becomes a prompt even in reply-all mode');
  assert.equal(calls.failures.at(-1)?.detail?.reason, 'bot-no-mention');

  // 3) Unauthorized peer bot explicitly @mentions this bot -> refused with rate-limited guidance card (no @ tags).
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a',
      chatType: 'group',
      senderId: 'ou_peer_bot',
      senderIsBot: true,
      mentionedBot: true,
      content: '请帮我验收最新镜像',
      messageId: 'om_peer_unauth',
      raw: { event_id: 'ev_peer_unauth' },
    }),
  );
  assert.equal(calls.prompts.length, 1, 'unauthorized peer bot is blocked by admin gate');
  assert.ok(calls.failures.some((f) => f.detail?.reason === 'bot-not-admin'));
  assert.equal(sentCards.length, 1, 'emits one public human-facing authorization hint card (not ephemeral to bot)');
  assert.match(JSON.stringify(sentCards[0].payload), /\/admin -add/);
  assert.doesNotMatch(JSON.stringify(sentCards[0].payload), /<at\b/, 'refusal card never @mentions the peer bot');

  // 4) Granting temp-admin (`/admin -add @多啦C梦`) admits the peer bot, blocks slash commands, and keeps human owner.
  await state.addTempAdmin('oc_a2a', 'ou_peer_bot');

  await bridge.dispatch(
    message({
      chatId: 'oc_a2a',
      chatType: 'group',
      senderId: 'ou_peer_bot',
      senderIsBot: true,
      mentionedBot: true,
      content: '/new 危险操作',
      messageId: 'om_peer_cmd',
      raw: { event_id: 'ev_peer_cmd' },
    }),
  );
  assert.equal(calls.prompts.length, 1, 'peer bot cannot execute or passthrough slash commands');
  assert.equal(calls.failures.at(-1)?.detail?.reason, 'bot-command');

  await bridge.dispatch(
    message({
      chatId: 'oc_a2a',
      chatType: 'group',
      senderId: 'ou_peer_bot',
      senderIsBot: true,
      senderName: '多啦C梦',
      mentionedBot: true,
      content: '请帮我复测这 5 个场景',
      messageId: 'om_peer_ok',
      raw: { event_id: 'ev_peer_ok' },
    }),
  );
  assert.equal(calls.prompts.length, 2, 'authorized peer bot @mention is admitted');
  assert.match(calls.prompts.at(-1).content[0].text, /多啦C梦：请帮我复测这 5 个场景/);
  assert.equal(state.ownerOf('oc_a2a'), 'ou_human_admin', 'peer bot never overwrites group owner');
});

await test('Agent @Agent: streaming reply card answer extraction + pingMentions + preceding file attachment coalesce cleanly', async () => {
  const { FeishuOpenApi } = await import('../dist/channels/feishu/client/open-api/index.js');
  const longSection = Array.from({ length: 20 }, (_, i) => `- 验收项 ${i + 1}：泛型返回 Promise<Array<string>> 正常`).join('\n');
  const streamCardBody = {
    schema: '2.0',
    body: {
      elements: [
        {
          tag: 'column_set',
          element_id: 'context',
          columns: [{ tag: 'column', elements: [{ tag: 'markdown', content: "<font color='#8f959eff'>OneAgent · master</font>" }] }],
        },
        {
          tag: 'markdown',
          element_id: 'answer',
          content: `<at id=ou_app_scoped_id></at> 剩余三项已全部修复：\n${longSection}\n请基于新镜像重跑五场景验收。`,
        },
        {
          tag: 'column_set',
          element_id: 'finish_bar',
          columns: [{ tag: 'column', elements: [{ tag: 'markdown', content: '**任务已完成** 用时 4 分 25 秒 · qwen4-max' }] }],
        },
      ],
    },
  };

  const api = new FeishuOpenApi({ appId: 'cli_a', appSecret: 'sec', log: quietLog });
  api.request = async () => ({
    data: {
      items: [
        {
          message_id: 'om_stream_card',
          msg_type: 'interactive',
          body: { content: JSON.stringify(streamCardBody) },
        },
      ],
    },
  });
  const parsedCard = await api.getMessage('om_stream_card');
  assert.ok(parsedCard.text.includes('Promise<Array<string>>'), 'preserves TypeScript generics inside answer markdown');
  assert.ok(parsedCard.text.includes('\n- 验收项 20：'), 'preserves multiline markdown list');
  assert.ok(!parsedCard.text.includes('任务已完成'), 'excludes streaming card footer chrome');
  assert.ok(!parsedCard.text.includes('OneAgent · master'), 'excludes streaming card header chrome');

  const reportBytes = new TextEncoder().encode('# 复测报告\n全部通过\n');
  const { bridge, calls } = await createInbound({
    managedGroup: 'oc_a2a_ping',
    config: { groupReplyMode: 'mention', adminsOnlyInGroups: false },
    chatBots: [{ id: 'ou_dora_bot', name: '多啦C梦' }],
    downloadImpl: async () => ({ bytes: reportBytes, mediaType: 'text/markdown' }),
    getMessageImpl: async (id) => {
      assert.equal(id, 'om_stream_card');
      return parsedCard;
    },
    burstWaitMs: 0,
    liveSessions: true,
  });

  // Step 1: peer bot uploads README.md first (unmentioned file reply to its own streaming card).
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a_ping',
      chatType: 'group',
      senderId: 'ou_dora_bot',
      senderName: undefined,
      senderIsBot: true,
      mentionedBot: false,
      content: '<file key="file_v3_report" name="README.md"/>',
      resources: [{ type: 'file', fileKey: 'file_v3_report', fileName: 'README.md' }],
      replyToMessageId: 'om_stream_card',
      createTime: 1_700_000_001_000,
      messageId: 'om_bot_file',
      raw: { event_id: 'ev_bot_file' },
    }),
  );
  assert.equal(calls.prompts.length, 0, 'unmentioned file waits in sender buffer');

  // Step 2: peer bot's finalize `pingMentions` arrives right after as a bare-@ reply quoting the card
  // (including when multiple peers were mentioned in the same bare-@ reply, e.g. `@大肥鱼 @另一机器人`).
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a_ping',
      chatType: 'group',
      senderId: 'ou_dora_bot',
      senderName: undefined,
      senderIsBot: true,
      mentionedBot: true,
      content: '@另一机器人',
      mentions: [{ key: '@_user_2', openId: 'ou_other_bot', name: '另一机器人' }],
      replyToMessageId: 'om_stream_card',
      createTime: 1_700_000_001_500,
      messageId: 'om_bot_ping',
      raw: { event_id: 'ev_bot_ping' },
    }),
  );
  assert.equal(calls.prompts.length, 1, 'coalesced into a single turn');
  const admittedText = calls.prompts[0].content[0].text;
  assert.ok(admittedText.includes('【引用（多啦C梦 的回复）】'), 'resolves cold-start peer bot name via listChatBots');
  assert.ok(admittedText.includes('请基于新镜像重跑五场景验收。'), 'long bot card answer (>600 chars) is NOT truncated at 600 chars');
  assert.ok(!admittedText.includes('@另一机器人'), 'strips co-mentioned names from bare-@ companion reply');
  assert.ok(admittedText.includes('README.md，已下载至本地路径：'), 'preceding unmentioned bot file attachment is merged into the same turn');
  assert.equal(bridge.botRelayCounts.get('oc_a2a_ping'), 1, 'file + ping counts as 1 relay turn, not 2');

  // Step 3: single-target bare-@ reply (`content: ''` after SDK strips this bot's mention) also extracts the card cleanly.
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a_ping',
      chatType: 'group',
      senderId: 'ou_dora_bot',
      senderName: '多啦C梦',
      senderIsBot: true,
      mentionedBot: true,
      content: '',
      replyToMessageId: 'om_stream_card',
      createTime: 1_700_000_010_000,
      messageId: 'om_bot_bare_single',
      raw: { event_id: 'ev_bot_bare_single' },
    }),
  );
  assert.equal(calls.prompts.length, 2, 'single-target bare-@ reply quoting card is admitted');
  assert.ok(calls.prompts[1].content[0].text.includes('【引用（多啦C梦 的回复）】'));
  assert.ok(calls.prompts[1].content[0].text.includes('在上方回复中 @ 了你'));

  // Step 4: a peer still on the previous build sends the old sentence. It is the same @ event.
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a_ping',
      chatType: 'group',
      senderId: 'ou_dora_bot',
      senderName: '多啦C梦',
      senderIsBot: true,
      mentionedBot: true,
      content: '@大肥鱼 上面的回复提到了你',
      mentions: [{ key: '@_user_1', openId: 'ou_bot', name: '大肥鱼' }],
      replyToMessageId: 'om_stream_card',
      createTime: 1_700_000_020_000,
      messageId: 'om_bot_legacy_phrase',
      raw: { event_id: 'ev_bot_legacy_phrase' },
    }),
  );
  assert.equal(calls.prompts.length, 3, 'the previous ping sentence is still a relay, not a new task');
  assert.ok(calls.prompts[2].content[0].text.includes('在上方回复中 @ 了你'));
  assert.ok(!calls.prompts[2].content[0].text.includes('上面的回复提到了你'));

  // Step 5: the current notice. The model gets the quoted card, not the notice sentence.
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a_ping',
      chatType: 'group',
      senderId: 'ou_dora_bot',
      senderName: '多啦C梦',
      senderIsBot: true,
      mentionedBot: true,
      content: '@大肥鱼 上面有内容需要你看一下',
      mentions: [{ key: '@_user_1', openId: 'ou_bot', name: '大肥鱼' }],
      replyToMessageId: 'om_stream_card',
      createTime: 1_700_000_030_000,
      messageId: 'om_bot_notice',
      raw: { event_id: 'ev_bot_notice' },
    }),
  );
  assert.equal(calls.prompts.length, 4, 'the notice sentence is a relay');
  assert.ok(calls.prompts[3].content[0].text.includes('在上方回复中 @ 了你'));
  assert.ok(!calls.prompts[3].content[0].text.includes('上面有内容需要你看一下'));

  // Step 6: a request in the peer's own words, quoting its card: the quote leads, then what was asked.
  await bridge.dispatch(
    message({
      chatId: 'oc_a2a_ping',
      chatType: 'group',
      senderId: 'ou_dora_bot',
      senderName: '多啦C梦',
      senderIsBot: true,
      mentionedBot: true,
      content: '@大肥鱼 场景三修好了，请在测试环境复测一下',
      mentions: [{ key: '@_user_1', openId: 'ou_bot', name: '大肥鱼' }],
      replyToMessageId: 'om_stream_card',
      createTime: 1_700_000_040_000,
      messageId: 'om_bot_request',
      raw: { event_id: 'ev_bot_request' },
    }),
  );
  assert.equal(calls.prompts.length, 5, 'a request line is a turn');
  const requestText = calls.prompts[4].content[0].text;
  assert.ok(requestText.includes('【引用'), 'the quoted card comes along');
  assert.ok(requestText.includes('多啦C梦：') && requestText.includes('场景三修好了，请在测试环境复测一下'), requestText);
  assert.ok(!requestText.includes('在上方回复中 @ 了你'), 'a request is not the bare notice');
});

await test('Agent @Agent: pauses after 8 consecutive bot-to-bot turns and resets as soon as a human speaks', async () => {
  const { bridge, calls } = await createInbound({
    recordLog: true,
    managedGroup: 'oc_loop',
    config: OPEN,
    burstWaitMs: 0,
    liveSessions: true,
  });

  for (let i = 1; i <= 8; i += 1) {
    await bridge.dispatch(
      message({
        chatId: 'oc_loop',
        chatType: 'group',
        senderId: 'ou_peer_bot',
        senderName: '多啦C梦',
        senderIsBot: true,
        mentionedBot: true,
        content: `第 ${i} 轮自动接力`,
        messageId: `om_relay_${i}`,
        raw: { event_id: `ev_relay_${i}` },
      }),
    );
  }
  assert.equal(calls.prompts.length, 8, 'admits up to 8 consecutive bot relay turns');
  const admitted = calls.logged.filter((line) => line.msg === 'prompt admitted');
  assert.deepEqual(admitted.map((line) => line.meta.relayTurn), [1, 2, 3, 4, 5, 6, 7, 8], 'each relay turn is numbered in the log');
  assert.equal(admitted[0].meta.relayLimit, 8);
  assert.equal(admitted[0].meta.fromBot, 'ou_peer_bot');

  // Turn 9 trips the relay circuit breaker and posts a non-mentioning pause card.
  await bridge.dispatch(
    message({
      chatId: 'oc_loop',
      chatType: 'group',
      senderId: 'ou_peer_bot',
      senderName: '多啦C梦',
      senderIsBot: true,
      mentionedBot: true,
      content: '第 9 轮自动接力',
      messageId: 'om_relay_9',
      raw: { event_id: 'ev_relay_9' },
    }),
  );
  assert.equal(calls.prompts.length, 8, '9th consecutive bot turn is paused');
  assert.ok(calls.failures.some((f) => f.detail?.reason === 'bot-relay-limit'));
  const pauseSent = calls.sent.at(-1);
  assert.equal(pauseSent?.options?.ephemeralRecipientId, undefined, 'pause card is sent publicly to the group, not privately to the bot');
  const pauseCardJson = JSON.stringify(pauseSent?.payload ?? {});
  assert.match(pauseCardJson, /8 轮上限/);
  assert.doesNotMatch(pauseCardJson, /<at\b/, 'pause notice card contains no real Feishu <at> tags');

  // Human speaks once -> resets counter -> peer bot can relay again.
  await bridge.dispatch(
    message({
      chatId: 'oc_loop',
      chatType: 'group',
      senderId: 'ou_human',
      senderName: '幸佳俊',
      mentionedBot: true,
      content: '继续验收下一轮',
      messageId: 'om_human_continue',
      raw: { event_id: 'ev_human_continue' },
    }),
  );
  assert.equal(calls.prompts.length, 9);
  assert.equal(bridge.botRelayCounts.has('oc_loop'), false, 'human turn clears relay counter');

  await bridge.dispatch(
    message({
      chatId: 'oc_loop',
      chatType: 'group',
      senderId: 'ou_peer_bot',
      senderName: '多啦C梦',
      senderIsBot: true,
      mentionedBot: true,
      content: '恢复后第 1 轮接力',
      messageId: 'om_relay_after_reset',
      raw: { event_id: 'ev_relay_after_reset' },
    }),
  );
  assert.equal(calls.prompts.length, 10, 'peer bot relay resumes cleanly after human confirmation');
  assert.equal(bridge.botRelayCounts.get('oc_loop'), 1);
});

await test('Agent @Agent: permissions checklist and connection bot roster cache include bot-to-bot capabilities', async () => {
  const { DEFAULT_ADDONS, DEFAULT_PERMISSION_GROUPS } = await import('../dist/channels/feishu/bind/session.js');
  const { FeishuConnection } = await import('../dist/channels/feishu/client/connection.js');
  const { FeishuOpenApi } = await import('../dist/channels/feishu/client/open-api/index.js');

  assert.ok(DEFAULT_ADDONS.scopes.tenant.includes('im:message.group_at_msg.include_bot:readonly'));
  assert.ok(DEFAULT_ADDONS.scopes.tenant.includes('application:bot.basic_info:read'));
  const listedScopes = DEFAULT_PERMISSION_GROUPS.flatMap((g) => g.scopes.map((s) => s.scope));
  assert.ok(listedScopes.includes('im:message.group_at_msg.include_bot:readonly'));
  assert.ok(listedScopes.includes('application:bot.basic_info:read'));

  // Verify FeishuOpenApi.listChatBots paginates & deduplicates `/members/bots`.
  const api = new FeishuOpenApi({ appId: 'cli_a', appSecret: 'sec', log: quietLog });
  const requestedPaths = [];
  api.request = async (_method, path) => {
    requestedPaths.push(path);
    return {
      data: {
        items: [
          { bot_id: 'ou_bot_1', bot_name: '多啦C梦' },
          { bot_id: 'ou_bot_2', bot_name: '大肥鱼' },
          { bot_id: 'ou_bot_1', bot_name: '多啦C梦' },
        ],
        has_more: false,
      },
    };
  };
  const bots = await api.listChatBots('oc_test_bots');
  assert.match(requestedPaths[0], /\/open-apis\/im\/v1\/chats\/oc_test_bots\/members\/bots\?/);
  assert.deepEqual(bots, [
    { id: 'ou_bot_1', name: '多啦C梦' },
    { id: 'ou_bot_2', name: '大肥鱼' },
  ]);

  // Verify FeishuConnection caches setBots bidirectionally and warms getChatBots alongside getChatMembers.
  let botsWarmed = 0;
  let membersWarmed = 0;
  const fakeChannel = {
    botIdentity: { openId: 'ou_self', name: 'Coding' },
    chatMemberCache: {
      setMembers() {},
      setBots() {},
      resolveName: () => undefined,
      resolveOpenId: () => undefined,
    },
    warmChatRoster: async () => {
      membersWarmed += 1;
    },
    getChatBots: async (chatId) => {
      botsWarmed += 1;
      const list = [{ id: 'ou_bot_1', name: '多啦C梦' }];
      fakeChannel.chatMemberCache.setBots(chatId, list);
      return list;
    },
  };
  const conn = new FeishuConnection({ config: resolveConfig({}), log: quietLog, handlers: { onMessage() {}, onCardAction() {} } });
  conn.channel = fakeChannel;
  conn.keepRosterOffInboundPath(fakeChannel);
  await fakeChannel.warmChatRoster('oc_g_bots');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(membersWarmed, 1);
  assert.equal(botsWarmed, 1, 'warmChatRoster warms peer bots in parallel with human members');
  assert.equal(conn.memberIdByName('oc_g_bots', '多啦C梦'), 'ou_bot_1', 'outbound @机器人名 resolves to app-scoped open_id');
  assert.equal(conn.memberNameById('oc_g_bots', 'ou_bot_1'), '多啦C梦', 'inbound open_id resolves to bot display name');
});

finish({ immediate: false });
