#!/usr/bin/env node
/**
 * Outbound-artifact suite: sending a file from the workspace into a chat.
 *
 * Three things can go wrong with this feature and all three are invisible in a chat: a path that walks
 * out of the workspace (this process holds the user's privileges), a file over the provider's limit
 * (which the API rejects with a message nobody can act on), and an upload that happens twice for the
 * same bytes. Each is checked here against the real resolver, with a stub standing in for Feishu.
 *
 * Run: node scripts/upload.mjs
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ArtifactSender,
  classifyFile,
  formatBytes,
  resolveArtifact,
  FILE_MAX_BYTES,
  IMAGE_MAX_BYTES,
} from '../dist/channels/feishu/bridge/artifacts.js';
import { FeishuApiError, FeishuOpenApi } from '../dist/channels/feishu/client/open-api/index.js';
import { finish, test } from './lib/runner.mjs';


const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const home = mkdtempSync(join(tmpdir(), 'dsh-feishu-upload-'));
const outside = mkdtempSync(join(tmpdir(), 'dsh-feishu-outside-'));

mkdirSync(join(home, 'docs', 'preview'), { recursive: true });
writeFileSync(join(home, 'docs', 'card-preview.html'), '<html>preview</html>');
writeFileSync(join(home, 'docs', 'preview', 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
writeFileSync(join(home, 'report.pdf'), 'pdf');
writeFileSync(join(home, 'sheet.xlsx'), 'xlsx');
writeFileSync(join(home, 'notes.md'), '# notes');
writeFileSync(join(home, 'empty.txt'), '');
// A sparse file: 10 MB + 1 byte of *size* without allocating it on disk.
writeFileSync(join(home, 'huge.png'), '');
truncateSync(join(home, 'huge.png'), IMAGE_MAX_BYTES + 1);
writeFileSync(join(outside, 'secret.txt'), 'secret');
symlinkSync(join(outside, 'secret.txt'), join(home, 'escape.txt'));

// ── classification ─────────────────────────────────────────────────────────────────

await test('an extension decides which endpoint and which limit applies', () => {
  assert.equal(classifyFile('shot.png').kind, 'image');
  assert.equal(classifyFile('shot.PNG').kind, 'image', 'case does not matter');
  assert.equal(classifyFile('shot.png').maxBytes, IMAGE_MAX_BYTES);
  assert.equal(classifyFile('report.pdf').fileType, 'pdf');
  assert.equal(classifyFile('sheet.xlsx').fileType, 'xls', 'Feishu has one spreadsheet type');
  assert.equal(classifyFile('deck.pptx').fileType, 'ppt');
  assert.equal(classifyFile('archive.zip').fileType, 'stream', 'anything else is just a file');
  assert.equal(classifyFile('archive.zip').maxBytes, FILE_MAX_BYTES);
  assert.equal(formatBytes(900), '900 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB');
});

// ── resolution and confinement ─────────────────────────────────────────────────────

await test('a path inside the workspace resolves, nested or not', async () => {
  const deep = await resolveArtifact(home, 'docs/preview/shot.png');
  assert.equal(deep.ok, true, deep.why);
  assert.equal(deep.kind, 'image');
  assert.equal(deep.name, 'shot.png');

  const top = await resolveArtifact(home, 'report.pdf');
  assert.equal(top.ok, true, top.why);
  assert.equal(top.fileType, 'pdf');
});

await test('a path that walks out of the workspace is refused', async () => {
  const up = await resolveArtifact(home, '../outside-file.txt');
  assert.equal(up.ok, false, 'a parent traversal must not resolve');
  const absolute = await resolveArtifact(home, join(outside, 'secret.txt'));
  assert.equal(absolute.ok, false, 'an absolute path outside must not resolve');
  const ownRoot = await resolveArtifact(outside, join(outside, 'secret.txt'));
  assert.equal(ownRoot.ok, true, 'but the same path IS inside its own workspace');
});

await test('a symlink pointing outside is refused, not followed', async () => {
  // The difference between "a file in your project" and "any file this process can read".
  const linked = await resolveArtifact(home, 'escape.txt');
  assert.equal(linked.ok, false, `symlink escape resolved: ${JSON.stringify(linked)}`);
});

await test('a directory, a missing file and an empty file are each explained', async () => {
  const dir = await resolveArtifact(home, 'docs');
  assert.equal(dir.ok, false);
  assert.match(dir.why, /目录/);
  const missing = await resolveArtifact(home, 'nothing-here.txt');
  assert.match(missing.why, /找不到/);
  const empty = await resolveArtifact(home, 'empty.txt');
  assert.match(empty.why, /空文件/);
  const none = await resolveArtifact(home, '');
  assert.match(none.why, /用法/);
});

await test('a file over the provider limit is refused locally, with its real size', async () => {
  const huge = await resolveArtifact(home, 'huge.png');
  assert.equal(huge.ok, false);
  assert.match(huge.why, /10 MB/, huge.why);
  assert.match(huge.why, /MB/, 'the reader is told how big it was');
});

// ── delivery ───────────────────────────────────────────────────────────────────────

function stubApi(overrides = {}) {
  const calls = [];
  return {
    calls,
    uploadImage: async (bytes, options) => {
      calls.push({ op: 'uploadImage', bytes: bytes.length, name: options?.name });
      return 'img_key_1';
    },
    uploadFile: async (bytes, options) => {
      calls.push({ op: 'uploadFile', bytes: bytes.length, name: options?.name, type: options?.fileType });
      return 'file_key_1';
    },
    sendImage: async (chatId, key, options) => {
      calls.push({ op: 'sendImage', chatId, key, replyTo: options?.replyTo });
      return 'om_image';
    },
    sendFile: async (chatId, key, options) => {
      calls.push({ op: 'sendFile', chatId, key, replyTo: options?.replyTo });
      return 'om_file';
    },
    ...overrides,
  };
}

await test('an image goes to the image endpoint and a file to the file endpoint', async () => {
  const api = stubApi();
  const sender = new ArtifactSender({ openApi: api, log: quietLog });

  const image = await resolveArtifact(home, 'docs/preview/shot.png');
  const sentImage = await sender.sendPath('oc_chat', image);
  assert.equal(sentImage.messageId, 'om_image');
  assert.deepEqual(
    api.calls.map((call) => call.op),
    ['uploadImage', 'sendImage'],
  );

  api.calls.length = 0;
  const pdf = await resolveArtifact(home, 'report.pdf');
  const sentFile = await sender.sendPath('oc_chat', pdf);
  assert.equal(sentFile.messageId, 'om_file');
  assert.deepEqual(
    api.calls.map((call) => call.op),
    ['uploadFile', 'sendFile'],
  );
  assert.equal(api.calls[0].type, 'pdf', 'the provider is told what kind of file it is');
});

await test('a delivered artifact says so, because its callers read that field', async () => {
  // **The contract two callers depend on.** `deliverAnswerImages` strips a picture's reference out of an
  // answer only when the send answered `ok === true`; success used to come back as `{messageId, key,
  // uploaded}` with no `ok` at all, so **every** picture was classified as failed — uploaded, sent, and
  // *also* left in the text, where the sanitizer turned it into a link to a path the reader cannot open.
  // A stub that returns `{ok: true}` cannot catch that, so this asserts the real sender's own shape.
  const api = stubApi();
  const sender = new ArtifactSender({ openApi: api, log: quietLog });
  const image = await resolveArtifact(home, 'docs/preview/shot.png');
  const sent = await sender.sendPath('oc_chat', image);
  assert.equal(sent.ok, true, 'success is explicit, not merely the absence of a refusal');
  assert.equal(sent.messageId, 'om_image');

  const bytes = await sender.sendBytes('oc_chat', { bytes: Buffer.from('# ok'), name: 'answer.md' });
  assert.equal(bytes.ok, true, 'and the same for bytes with no file behind them');
});

await test('the same unchanged file is uploaded once, however often it is sent', async () => {
  const api = stubApi();
  const sender = new ArtifactSender({ openApi: api, log: quietLog });
  const pdf = await resolveArtifact(home, 'report.pdf');
  const info = { mtimeMs: 1_700_000_000_000 };

  await sender.sendPath('oc_chat', pdf, info);
  await sender.sendPath('oc_chat', pdf, info);
  assert.equal(api.calls.filter((call) => call.op === 'uploadFile').length, 1, 'one upload');
  assert.equal(api.calls.filter((call) => call.op === 'sendFile').length, 2, 'two messages');

  // ...and a new version of the file is a new upload.
  await sender.sendPath('oc_chat', pdf, { mtimeMs: 1_700_000_001_000 });
  assert.equal(api.calls.filter((call) => call.op === 'uploadFile').length, 2);
});

await test('a credential change drops the keys the old tenant minted', async () => {
  // An `image_key`/`file_key` is scoped to the app *and* the domain that minted it, so a cache that
  // survives a switch sends the old tenant's key — which fails, or points at another app's file.
  const api = stubApi();
  const sender = new ArtifactSender({ openApi: api, log: quietLog });
  const pdf = await resolveArtifact(home, 'report.pdf');

  await sender.sendPath('oc_chat', pdf);
  await sender.sendPath('oc_chat', pdf);
  assert.equal(api.calls.filter((call) => call.op === 'uploadFile').length, 1, 'cached while the tenant holds');

  sender.reset();
  await sender.sendPath('oc_chat', pdf);
  assert.equal(api.calls.filter((call) => call.op === 'uploadFile').length, 2, 'and re-uploaded after a switch');
});

await test('the declared media type of an image is sniffed from its bytes', async () => {
  // Every image went out as `application/octet-stream`: the caller cannot know the type and that default
  // looked safe, while the sniffer the *download* path uses was already in the same file. Observed on
  // the multipart part itself, because that is where the declaration lives.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const seen = [];
  const client = new FeishuOpenApi({
    log: quietLog,
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'feishu' }),
    fetchImpl: async (url, init) => {
      if (url.includes('tenant_access_token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      seen.push(init?.body?.get?.('image')?.type);
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { image_key: 'img_v2_x' } }) };
    },
  });
  await client.uploadImage(png, { name: 'screen.png' });
  assert.equal(seen[0], 'image/png', `the part declares what the bytes are, saw ${seen[0]}`);
});

await test('a file that grew past the limit after the check is refused locally', async () => {
  // `resolveArtifact` measured the file before it was opened; a file that grew in between went to Feishu
  // over the provider's limit and came back as the opaque rejection this module exists to avoid. The
  // fixture's `size` is the stale measurement.
  const api = stubApi();
  const sender = new ArtifactSender({ openApi: api, log: quietLog });
  const huge = {
    path: join(home, 'grown.png'),
    name: 'grown.png',
    size: 10,
    kind: 'image',
    fileType: 'stream',
  };
  writeFileSync(huge.path, Buffer.alloc(IMAGE_MAX_BYTES + 1));

  const sent = await sender.sendPath('oc_chat', huge);
  assert.equal(sent.ok, false, 'refused');
  assert.ok(sent.why.includes('上限'), sent.why);
  assert.equal(api.calls.length, 0, 'and nothing was uploaded');
});

await test('a file triggered from a topic is sent into that topic, not the chat', async () => {
  // A topic group keeps its messages inside threads, and `receive_id` posts at the chat level — so an
  // artifact sent the ordinary way lands outside the conversation the reader is reading.
  const api = stubApi();
  const sender = new ArtifactSender({ openApi: api, log: quietLog });
  const pdf = await resolveArtifact(home, 'report.pdf');

  await sender.sendPath('oc_chat', pdf, { replyTo: 'om_parent' });
  assert.equal(api.calls.find((call) => call.op === 'sendFile')?.replyTo, 'om_parent', 'the reply target travels');

  // ...and a chat-level send keeps the ordinary path.
  await sender.sendPath('oc_chat', pdf);
  assert.equal(api.calls.filter((call) => call.op === 'sendFile')[1]?.replyTo, undefined, 'no target outside a topic');
});

await test('a reply into a topic uses the reply endpoint with reply_in_thread', async () => {
  // The shape matters: `receive_id` cannot address a topic at all, and `reply_in_thread` is what keeps
  // the message inside it.
  const requests = [];
  const client = new FeishuOpenApi({
    log: quietLog,
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'feishu' }),
    fetchImpl: async (url, init) => {
      if (url.includes('tenant_access_token')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      requests.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: 'om_sent' } }) };
    },
  });

  const id = await client.sendFile('oc_chat', 'file_key_1', { replyTo: 'om_parent' });
  assert.equal(id, 'om_sent');
  assert.ok(requests[0].url.endsWith('/open-apis/im/v1/messages/om_parent/reply'), requests[0].url);
  assert.equal(requests[0].body.reply_in_thread, true, 'and it stays in the topic');
  assert.equal(requests[0].body.msg_type, 'file');

  // The ordinary path is unchanged: a chat-level message with no thread flags.
  await client.sendFile('oc_chat', 'file_key_1');
  assert.ok(requests[1].url.includes('/messages?receive_id_type='), requests[1].url);
  assert.equal(requests[1].body.reply_in_thread, undefined, 'no flag outside a topic');

  const uuid = '2f152e88-81c0-4775-95c3-0bd19d443f89';
  client.redactKeywords = () => [uuid];
  await client.sendMessage('ou_owner', { msgType: 'text', content: { text: uuid }, receiveIdType: 'open_id', uuid });
  assert.equal(requests[2].body.uuid, uuid, 'the message deduplication key reaches the wire unchanged');
  assert.equal(JSON.parse(requests[2].body.content).text, '***', 'the message content still goes through redaction');
});

await test('bytes with no file on disk still become a real attachment', async () => {
  // A 40 KB answer must not be truncated to fit a card, and must not litter the workspace either.
  const api = stubApi();
  const sender = new ArtifactSender({ openApi: api, log: quietLog });
  const sent = await sender.sendBytes('oc_chat', { bytes: Buffer.from('# long answer'), name: 'answer.md' });
  assert.equal(sent.kind, 'file');
  assert.equal(sent.size, Buffer.byteLength('# long answer'));
  assert.deepEqual(
    api.calls.map((call) => call.op),
    ['uploadFile', 'sendFile'],
  );
  assert.equal(api.calls[0].type, 'stream', 'markdown is just a file to Feishu');
});

await test('a provider refusal surfaces as a diagnosable error', async () => {
  const api = stubApi({
    uploadFile: async () => {
      throw new FeishuApiError('permission denied: im:resource', { code: 99991672 });
    },
  });
  const sender = new ArtifactSender({ openApi: api, log: quietLog });
  const pdf = await resolveArtifact(home, 'report.pdf');
  await assert.rejects(() => sender.sendPath('oc_chat', pdf), (error) => {
    assert.equal(error.code, 99991672);
    assert.equal(error.isScopeMissing, true, 'a missing scope has to be tellable from a size refusal');
    return true;
  });
});

// ── the HTTP shape, against a stubbed fetch ────────────────────────────────────────

await test('upload posts multipart to the right path, and send stringifies its content', async () => {
  const seen = [];
  const api = new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_x', appSecret: 's', domain: 'feishu' }),
    log: quietLog,
    fetchImpl: async (url, options) => {
      seen.push({ url: String(url), method: options.method, body: options.body });
      if (String(url).includes('tenant_access_token')) {
        return { ok: true, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      if (String(url).includes('/im/v1/images')) {
        return { ok: true, json: async () => ({ code: 0, data: { image_key: 'img_v3_x' } }) };
      }
      if (String(url).includes('/im/v1/files')) {
        return { ok: true, json: async () => ({ code: 0, data: { file_key: 'file_v3_x' } }) };
      }
      return { ok: true, json: async () => ({ code: 0, data: { message_id: 'om_sent' } }) };
    },
  });

  const key = await api.uploadImage(Buffer.from([1, 2, 3]), { name: 'a.png', mediaType: 'image/png' });
  assert.equal(key, 'img_v3_x');
  const form = seen.find((call) => call.url.includes('/im/v1/images'))?.body;
  assert.ok(form instanceof FormData, 'the upload is multipart, not JSON');
  assert.equal(form.get('image_type'), 'message');

  const fileKey = await api.uploadFile(Buffer.from('bytes'), { name: 'report.pdf', fileType: 'pdf' });
  assert.equal(fileKey, 'file_v3_x');
  const fileForm = seen.find((call) => call.url.includes('/im/v1/files'))?.body;
  assert.equal(fileForm.get('file_name'), 'report.pdf');
  assert.equal(fileForm.get('file_type'), 'pdf');

  const messageId = await api.sendFile('oc_chat', 'file_v3_x');
  assert.equal(messageId, 'om_sent');
  const post = seen.find((call) => call.url.includes('/im/v1/messages'));
  assert.match(post.url, /receive_id_type=chat_id/);
  const body = JSON.parse(post.body);
  assert.equal(body.receive_id, 'oc_chat');
  assert.equal(body.msg_type, 'file');
  assert.equal(typeof body.content, 'string', 'Feishu wants content as a JSON *string*');
  assert.deepEqual(JSON.parse(body.content), { file_key: 'file_v3_x' });
});

await test('a token is minted once for a whole delivery', async () => {
  let tokens = 0;
  const api = new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_x', appSecret: 's' }),
    log: quietLog,
    fetchImpl: async (url) => {
      if (String(url).includes('tenant_access_token')) {
        tokens += 1;
        return { ok: true, json: async () => ({ code: 0, tenant_access_token: 't', expire: 7200 }) };
      }
      return { ok: true, json: async () => ({ code: 0, data: { file_key: 'k', message_id: 'm' } }) };
    },
  });
  await api.uploadFile(Buffer.from('x'), { name: 'a.txt' });
  await api.sendFile('oc_chat', 'k');
  assert.equal(tokens, 1);
});

rmSync(home, { recursive: true, force: true });
rmSync(outside, { recursive: true, force: true });

finish({ immediate: true });
