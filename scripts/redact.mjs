#!/usr/bin/env node
/**
 * Outbound keyword redaction checks: the pure payload walk, the raw-SDK wrapper the card path uses,
 * and the OpenAPI request choke point end to end — plus the config key that feeds them.
 */
import assert from 'node:assert/strict';

const { redactOutbound, withOutboundRedaction } = await import('../dist/channels/feishu/client/redaction.js');
const { FeishuOpenApi } = await import('../dist/channels/feishu/client/open-api/index.js');
const { resolveConfig } = await import('../dist/shared/config.js');

// --- the pure walk ------------------------------------------------------------------------------

{
  const payload = {
    content: JSON.stringify({ elements: [{ tag: 'text', text: '请求头 x-username: gan.guangchuan 已带出' }] }),
    nested: { list: ['sk-secret-token', 42, true, null] },
    receive_id: 'oc_keep',
  };
  const keywords = ['x-username', 'sk-secret-token'];
  const out = redactOutbound(payload, keywords);
  assert.ok(String(out.content).includes('***'), 'a keyword inside the pre-stringified card content is masked');
  assert.ok(!String(out.content).includes('x-username'), 'the keyword itself is gone');
  assert.equal(out.nested.list[0], '***', 'strings in nested arrays are masked');
  assert.deepEqual(out.nested.list.slice(1), [42, true, null], 'non-strings pass through untouched');
  assert.equal(out.receive_id, 'oc_keep', 'strings without keywords are unchanged');
  assert.ok(!JSON.stringify(payload).includes('***'), 'the source payload is never mutated');
  assert.equal(redactOutbound(payload, []), payload, 'an empty keyword list is a zero-copy no-op');

  // Header names arrive capitalised far more often than not; one lowercase entry must catch both.
  const mixed = redactOutbound(
    { text: 'curl -H "X-Username: lee" … x-USERNAME and X-uSeRnAmE too' },
    ['x-username'],
  );
  assert.ok(!JSON.stringify(mixed).includes('sername'), 'every casing of the keyword is masked, not just the literal one');
  assert.equal((JSON.stringify(mixed).match(/\*\*\*/g) ?? []).length, 3, 'and each occurrence is masked exactly once');

  // A keyword that would be a regex met-character soup stays a plain literal.
  const tricky = redactOutbound({ text: 'a(b+c)*? next ^line$' }, ['a(b+c)*?']);
  assert.deepEqual(tricky, { text: '*** next ^line$' }, 'regex metacharacters in a keyword match literally');
}

// --- the raw-SDK wrapper ------------------------------------------------------------------------

{
  const calls = [];
  const service = {
    internal: 'state',
    im: {
      v1: {
        message: {
          create(args) {
            calls.push({ op: 'create', args });
            return { data: { message_id: 'om_1' } };
          },
        },
      },
    },
    cardkit: {
      v1: {
        card: {
          batchUpdate(args) {
            calls.push({ op: 'batchUpdate', args, self: this === service.cardkit.v1.card });
            return { data: {} };
          },
          get(args) {
            // A read: no `data`, must pass through untouched.
            calls.push({ op: 'get', args });
            return { data: { card: {} } };
          },
        },
      },
    },
  };
  let keywords = ['x-username'];
  const wrapped = withOutboundRedaction(service, () => keywords);

  await wrapped.im.v1.message.create({
    data: { receive_id: 'oc_1', content: JSON.stringify({ text: 'header X-Username=lee' }) },
  });
  assert.ok(
    String(calls[0].args.data.content).includes('***') && !/x-username/i.test(String(calls[0].args.data.content)),
    'a nested SDK call has its data payload masked, casing and all',
  );
  assert.equal(calls[0].args.data.receive_id, 'oc_1', 'non-matching fields in data are kept');
  assert.equal(calls[0].args.data.content, JSON.stringify({ text: 'header ***=lee' }), 'the capitalised header name is masked too');

  await wrapped.cardkit.v1.card.batchUpdate({
    path: { card_id: 'card_x' },
    data: { actions: JSON.stringify([{ params: { content: 'x-username' } }]) },
  });
  assert.equal(calls[1].self, true, 'methods still run with their original receiver');
  assert.equal(calls[1].args.path.card_id, 'card_x', 'path ids are never touched');
  assert.ok(!calls[1].args.data.actions.includes('x-username'), 'the actions payload is masked');

  await wrapped.cardkit.v1.card.get({ path: { card_id: 'card_x' } });
  assert.deepEqual(calls[2].args, { path: { card_id: 'card_x' } }, 'a call without data passes through as-is');

  keywords = [];
  const before = calls.length;
  await wrapped.im.v1.message.create({ data: { content: JSON.stringify({ text: 'x-username raw' }) } });
  assert.ok(String(calls[before].args.data.content).includes('x-username'), 'no keywords configured means no masking');

  keywords = ['x-username'];
  const plain = { value: 'x-username' };
  await wrapped.im.v1.message.create({ data: plain });
  assert.equal(plain.value, 'x-username', 'the caller-owned argument object is not mutated in place');
}

// --- the OpenAPI choke point --------------------------------------------------------------------

{
  const bodies = [];
  const api = new FeishuOpenApi({
    log: { info() {}, warn() {}, debug() {}, error() {} },
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'feishu' }),
    fetchImpl: async (url, init) => {
      if (url.includes('tenant_access_token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      bodies.push({ url: String(url), method: init?.method, body: init?.body });
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: 'om_masked' } }) };
    },
    redactKeywords: () => ['x-username'],
  });
  const id = await api.sendMessage('oc_chat', {
    msgType: 'interactive',
    content: { elements: [{ tag: 'text', text: 'curl -H "x-username: someone" ...' }] },
  });
  assert.equal(id, 'om_masked', 'the send succeeds');
  const sent = JSON.parse(bodies.at(-1).body);
  assert.ok(
    String(sent.content).includes('***') && !String(sent.content).includes('x-username'),
    'the outbound message body left without the keyword',
  );
  assert.equal(sent.receive_id, 'oc_chat', 'routing fields survive');
  assert.equal(bodies.at(-1).method, 'POST', 'the send is a POST as before');
}

// --- the config key -----------------------------------------------------------------------------

{
  const config = resolveConfig({ redactKeywords: ['x-username', '内网系统'] });
  assert.deepEqual(config.redactKeywords, ['x-username', '内网系统'], 'the flat key parses into the live config');
  const comma = resolveConfig({ redactKeywords: 'x-username, 内网系统' });
  assert.deepEqual(comma.redactKeywords, ['x-username', '内网系统'], 'a comma list from a settings form splits too');
  assert.deepEqual(resolveConfig({}).redactKeywords, [], 'absent means empty, and empty means disabled');
}

console.log('redaction checks passed');
