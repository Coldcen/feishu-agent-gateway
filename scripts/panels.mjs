#!/usr/bin/env node
/** Private ordinary-group cards, legacy public fallback, and callback authority. */
import assert from 'node:assert/strict';
import { finish, test } from './lib/runner.mjs';
import { FeishuOpenApi } from '../dist/channels/feishu/client/open-api/index.js';
import { PanelDelivery } from '../dist/channels/feishu/bridge/panels.js';
import { CardActionRouter } from '../dist/channels/feishu/bridge/actions.js';
import { statusCard } from '../dist/channels/feishu/cards/picker/status.js';
import { readAction } from '../dist/channels/feishu/cards/design/actions.js';
import { isTransient } from '../dist/channels/feishu/bridge/reply/outcome.js';

const log = { debug() {}, info() {}, warn() {}, error() {} };
const settled = () => new Promise(resolve => setTimeout(resolve, 650));
const group = { chatId: 'oc_group', chatType: 'group', senderId: 'ou_requester', messageId: 'om_command' };
const card = () => statusCard({ scope: { conversationKey: group.chatId, isGroup: true, openerId: group.senderId } });
const valueOf = (card) => {
  const find = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.value?.action) return node.value;
    for (const child of Object.values(node)) { const result = find(child); if (result) return result; }
  };
  return find(card);
};
function harness(options = {}) {
  const calls = [], commands = [];
  let sequence = 0;
  const channel = {
    async send(target, payload, routing) {
      calls.push({ kind: 'send', target, payload, routing });
      if (options.publicFails) throw new Error('public send refused');
      return { messageId: `om_public_${++sequence}` };
    },
    async updateCard(messageId, card) { calls.push({ kind: 'update', messageId, card }); },
  };
  const api = {
    async sendEphemeralCard(chatId, openId, card) {
      calls.push({ kind: 'ephemeral', chatId, openId, card });
      if (options.ephemeralFails) throw new Error('ephemeral refused');
      return `om_ephemeral_${++sequence}`;
    },
    async updateCardByToken(token, card) {
      calls.push({ kind: 'token-update', token, card });
      if (options.tokenFails) throw new Error('expired token');
    },
    async deleteEphemeralCard(messageId) { calls.push({ kind: 'delete-ephemeral', messageId }); },
    async deleteMessage(messageId) { calls.push({ kind: 'delete', messageId }); },
  };
  const panels = new PanelDelivery({ channel }, api, log);
  const replaceCard = (event, next) => panels.owns(event)
    ? panels.replace(event, next) : channel.updateCard(event.messageId, next);
  const closeCard = event => panels.owns(event)
    ? panels.close(event) : api.deleteMessage(event.messageId);
  const actions = new CardActionRouter({ panels, log, router: { conversationKey: m => m.chatId },
    commands: {
      checkCardAccess: () => ({ allowed: true }),
      async handleAction(input) {
        const next = card();
        commands.push({ ...input, card: next });
        return next;
      },
    }, replaceCard, closeCard,
  });
  const event = (sent, sentCard, changes = {}) => ({ chatId: group.chatId, chatType: 'group', messageId: sent.messageId,
    operator: { openId: group.senderId }, action: { value: valueOf(sentCard) },
    raw: { token: 'callback-token' }, ...changes });
  return { panels, actions, calls, commands, event };
}

await test('ephemeral send/delete, card patch and callback update use the exact native API bodies', async () => {
  const calls = [];
  const api = new FeishuOpenApi({ log, credentials: () => ({ appId: 'test', appSecret: 'test' }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (String(url).includes('tenant_access_token')) return { ok: true, json: async () => ({ code: 0, tenant_access_token: 'test', expire: 7200 }) };
      calls.push({ path: new URL(url).pathname, method: init.method, body });
      if (init.method === 'PATCH') return { ok: true, status: 200, json: async () => ({ code: 230011, msg: 'invalid card message' }) };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: 'om_ephemeral' } }) };
    },
  });
  const content = card();
  assert.equal(await api.sendEphemeralCard('oc_group', 'ou_requester', content), 'om_ephemeral');
  await assert.rejects(api.patchMessageCard('om_ephemeral', content), /invalid card message/);
  await api.updateCardByToken('callback-token', content);
  await api.deleteEphemeralCard('om_ephemeral');
  assert.deepEqual(calls, [
    { path: '/open-apis/ephemeral/v1/send', method: 'POST', body: { chat_id: 'oc_group', open_id: 'ou_requester', msg_type: 'interactive', card: content } },
    { path: '/open-apis/im/v1/messages/om_ephemeral', method: 'PATCH', body: { content: JSON.stringify(content) } },
    { path: '/open-apis/interactive/v1/card/update', method: 'POST', body: { token: 'callback-token', card: content } },
    { path: '/open-apis/ephemeral/v1/delete', method: 'POST', body: { message_id: 'om_ephemeral' } },
  ]);
});

await test('ordinary group cards reach only the requester and update using the callback token', async () => {
  const h = harness(), original = card(), saved = structuredClone(original);
  const sent = await h.panels.send(group, original), privateCard = h.calls[0].card;
  assert.deepEqual(original, saved);
  assert.equal(h.calls[0].kind, 'ephemeral');
  assert.equal(h.calls[0].openId, group.senderId);
  const value = readAction(valueOf(privateCard));
  assert.ok(value.pd); assert.equal(value.uid, group.senderId);
  assert.equal(h.actions.dispatch(h.event(sent, privateCard)).toast.type, 'success');
  await settled();
  assert.equal(h.commands[0].conversationKey, group.chatId);
  assert.equal(h.calls[1].kind, 'token-update');
  assert.equal(h.calls[1].token, 'callback-token');
  assert.equal(readAction(valueOf(h.calls[1].card)).pd, value.pd);
  assert.equal(h.calls.filter(c => c.kind === 'send').length, 0);
});

await test('topic cards retain public group/thread delivery and normal callbacks', async () => {
  for (const message of [{ ...group, chatMode: 'topic' }, { ...group, threadId: 'omt_topic' }]) {
    const h = harness(), original = card();
    const sent = await h.panels.send(message, original), delivery = h.calls[0];
    assert.equal(delivery.kind, 'send'); assert.equal(delivery.target, group.chatId);
    assert.deepEqual(delivery.payload.card, original);
    assert.deepEqual(delivery.routing, message.threadId
      ? { replyTo: group.messageId, replyInThread: true } : { replyInThread: false });
    assert.equal(readAction(valueOf(delivery.payload.card)).pd, undefined);
    assert.equal(h.panels.routes.size, 0);
    h.actions.dispatch(h.event(sent, delivery.payload.card));
    await settled();
    assert.equal(h.commands[0].conversationKey, group.chatId);
    assert.equal(h.calls.at(-1).kind, 'update');
  }
});

await test('refused ephemeral cards fall back publicly without changing content or visibility labels', async () => {
  const h = harness({ ephemeralFails: true });
  const original = { ...card(), header: { title: { tag: 'plain_text', content: '控制面板' } } };
  const sent = await h.panels.send(group, original), delivery = h.calls.at(-1);
  assert.equal(delivery.target, group.chatId);
  assert.deepEqual(delivery.routing, { replyInThread: false });
  assert.deepEqual(delivery.payload.card, original);
  assert.equal(readAction(valueOf(delivery.payload.card)).pd, undefined);
  assert.equal(h.panels.routes.size, 0);
  h.actions.dispatch(h.event(sent, delivery.payload.card));
  await settled();
  assert.equal(h.calls.at(-1).kind, 'update');
  assert.ok(h.calls.filter(c => c.kind === 'send').every(c => c.target === group.chatId));
  await assert.rejects(harness({ ephemeralFails: true, publicFails: true }).panels.send(group, original), /public send refused/);
  const noRecipient = harness();
  await noRecipient.panels.send({ ...group, senderId: undefined }, original);
  assert.equal(noRecipient.calls[0].target, group.chatId);
});

await test('forwarded private cards, other operators, and expired handles cannot act', async () => {
  const h = harness(), sent = await h.panels.send(group, card()), privateCard = h.calls[0].card;
  for (const changes of [{ chatId: 'oc_other' }, { messageId: 'om_forwarded' }, { operator: { openId: 'ou_other' } }]) {
    assert.equal(h.actions.dispatch(h.event(sent, privateCard, changes)).toast.type, 'warning');
  }
  const key = readAction(valueOf(privateCard)).pd;
  h.panels.routes.get(key).expiresAt = 0;
  assert.ok(h.actions.dispatch(h.event(sent, privateCard)).toast.content.includes('失效'));
  assert.equal(h.commands.length, 0);
  assert.ok(harness().actions.dispatch(h.event(sent, privateCard)).toast.content.includes('失效'));
});

await test('failed private updates fall back to the original group with a normal public card', async () => {
  const h = harness({ tokenFails: true }), sent = await h.panels.send(group, card()), privateCard = h.calls[0].card;
  h.actions.dispatch(h.event(sent, privateCard));
  await settled();
  const delivery = h.calls.at(-1);
  assert.equal(delivery.kind, 'send'); assert.equal(delivery.target, group.chatId);
  assert.deepEqual(delivery.payload.card, h.commands[0].card);
  assert.equal(readAction(valueOf(delivery.payload.card)).pd, undefined);
  const next = card(), resolved = h.panels.resolve(h.event(sent, privateCard)).event;
  await h.panels.replace(resolved, next);
  assert.equal(h.calls.at(-1).kind, 'update');
  assert.equal(h.calls.at(-1).messageId, h.panels.routes.get(readAction(valueOf(privateCard)).pd).publicMessageId);
  assert.deepEqual(h.calls.at(-1).card, next);
  await h.panels.sendError({ ...group, threadId: 'omt_topic' }, '卡片没有发出去');
  assert.equal(h.calls.at(-1).target, group.chatId);
  assert.deepEqual(h.calls.at(-1).routing, { replyTo: group.messageId, replyInThread: true });
});

await test('private cards close through the ephemeral endpoint and public cards close normally', async () => {
  for (const options of [{}, { ephemeralFails: true }]) {
    const h = harness(options), sent = await h.panels.send(group, card());
    const delivered = h.calls.at(-1).card ?? h.calls.at(-1).payload.card;
    h.actions.dispatch(h.event(sent, delivered, { action: { value: { ...readAction(valueOf(delivered)), action: 'panel_close' } } }));
    await settled();
    assert.equal(h.calls.at(-1).kind, options.ephemeralFails ? 'delete' : 'delete-ephemeral');
    assert.equal(h.panels.routes.size, 0);
  }
});

await test('direct-chat cards retain baseline delivery without a private route', async () => {
  const h = harness(), original = card();
  await h.panels.send({ ...group, chatType: 'p2p' }, original);
  assert.deepEqual(h.calls[0].payload.card, original);
  assert.deepEqual(h.calls[0].routing, { replyInThread: false });
  assert.equal(h.panels.routes.size, 0);
});
await test('a slash-command write refused as "in progress" is retried, not counted as failed', async () => {
  // Feishu serializes writes per app; a hot reload's outgoing worker can still hold the lock.
  let busy = 1;
  const created = [];
  const api = Object.create(FeishuOpenApi.prototype);
  api.log = { warn() {}, debug() {}, info() {} };
  api.listSlashCommands = async () => [];
  api.syncBotCustomMenu = async () => {};
  api.deleteSlashCommand = async () => {};
  api.createSlashCommand = async (spec) => {
    if (busy-- > 0) throw new Error("Invalid Param 'command'. another slash command write is in progress, please retry.");
    created.push(spec.command);
    return `cmd_${spec.command}`;
  };
  const result = await api.syncSlashCommands([{ command: 'new', description: 'new' }]);
  assert.equal(result.failed, 0);
  assert.deepEqual(created, ['new']);
});

await test('a Feishu gateway timeout on a card write is transient', () => {
  assert.equal(isTransient({ message: 'code 2200 · Gateway timeout. Please try again later. · HTTP 504' }), true);
  assert.equal(isTransient({ message: 'Request failed with status code 504' }), true);
  assert.equal(isTransient({ message: 'code 300301 · Duplicate ID' }), false);
});

finish();
