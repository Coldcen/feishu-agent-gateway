#!/usr/bin/env node
/**
 * The Feishu channel's two layers of context:
 *
 *  - a group session's facts (chat, topic, speakers, @, whether the model hears everything), sent once
 *    per session and again only when they change, never in a direct chat;
 *  - who is who in the group (owner, collaborators, other bots, what each handles) and how a request
 *    to one of them becomes its own @ message;
 *  - the cleanup of the skills older releases linked into the engines' folders.
 *
 * @module scripts/chat-context
 */

import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { ChatContext } = await import('../dist/channels/feishu/bridge/chat-context.js');
const { removeGatewaySkills } = await import('../dist/shared/skill-install.js');
const { FEISHU_SEND_HINT } = await import('../dist/engines/acp/prompt.js');
const { mentionRequests, PING_MENTION_TEXT } = await import('../dist/channels/feishu/bridge/mention-ping.js');
const { readNotes, writeNote } = await import('../dist/channels/feishu/context/notes.js');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(error);
    process.exitCode = 1;
  }
}

const GROUP = 'oc_ctx_group';

function contextFor({ members = ['ou_zhang', 'ou_li'], bots = undefined, botId = undefined, config = {}, state = {} } = {}) {
  return new ChatContext({
    config: { groupContext: true, groupReplyMode: 'mention', ...config },
    state: { contextReadsFor: () => undefined, replyModeFor: () => undefined, groupFor: () => ({ groupName: '登录模块' }), ...state },
    openApi: {
      listChatMemberIds: async () => members,
      ...(bots !== undefined ? { listChatBots: async () => bots } : {}),
    },
    botId,
  });
}

const msg = (over = {}) => ({ chatId: GROUP, chatType: 'group', ...over });

console.log('chat context');

// ── collaborators ─────────────────────────────────────────────────────────────────

await test('the owner, collaborators (people and bots), other bots and their notes are told to the session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-notes-'));
  try {
    await writeNote(dir, GROUP, 'ou_dora1', '负责测试环境复测');
    await writeNote(dir, GROUP, 'ou_li001', '负责登录模块');
    const names = { ou_owner1: '王文杰', ou_li001: '李四', ou_dora1: '多啦C梦', ou_cat01: '盯当猫' };
    const context = new ChatContext({
      config: { groupContext: true, groupReplyMode: 'mention', boundOwnerOpenId: 'ou_owner1' },
      state: { dir, contextReadsFor: () => undefined, replyModeFor: () => undefined, groupFor: () => ({ groupName: '登录模块' }) },
      openApi: {
        listChatMemberIds: async () => ['ou_owner1', 'ou_li001', 'ou_zhang1'],
        listChatBots: async () => [{ id: 'ou_self1', name: 'Coding' }, { id: 'ou_dora1', name: '多啦C梦' }, { id: 'ou_cat01', name: '盯当猫' }],
      },
      connection: { memberNameById: (_chat, id) => names[id] },
      members: { adminsFor: () => ({ ids: ['ou_owner1', 'ou_li001', 'ou_dora1'] }) },
      botId: 'ou_self1',
    });
    const facts = await context.facts(msg());
    assert.ok(facts.includes('你的 owner：王文杰'), facts);
    assert.ok(facts.includes('本群协作者：李四（负责登录模块）、多啦C梦[机器人]（负责测试环境复测）'), facts);
    assert.ok(facts.includes('本群其他机器人（不是协作者') && facts.includes('盯当猫'), 'a bot that is not a collaborator is named apart');
    assert.ok(!facts.includes('Coding'), 'this bot is not its own collaborator');
    assert.ok(facts.includes('「@名字 要它做什么」'), 'how to ask a colleague');
    assert.ok(facts.includes(`feishu-gateway note --chat ${GROUP}`), 'how to remember what someone handles');

    // A changed note changes the facts, so the session is told again.
    context.noteTold('s-1', facts);
    await writeNote(dir, GROUP, 'ou_dora1', '负责测试和生产复测');
    assert.ok((await context.factsFor(msg(), 's-1')).includes('负责测试和生产复测'));
    await writeNote(dir, GROUP, 'ou_dora1', '');
    assert.deepEqual(readNotes(dir, GROUP), { ou_li001: '负责登录模块' }, 'an empty note clears it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('each request line becomes its own @ message in the model\'s words', () => {
  const ids = { 多啦C梦: 'ou_dora', 张三: 'ou_zhang', 李四: 'ou_li', 王五: 'ou_wang' };
  const resolve = (name) => ids[name];
  const groups = mentionRequests(
    [
      '登录接口已修好，结论见上。',
      '@多啦C梦 场景三修好了，请在测试环境复测一下',
      '- @张三 @李四：帮忙 review 一下 PR !102',
      '@王五',
      '辛苦 @王五 和大家，周五上线',
      '代码里的 `@张三` 不算，```\n@李四 也不算\n```',
      '@多啦C梦 再说一次也不会重复 @',
    ].join('\n'),
    resolve,
  );
  assert.deepEqual(groups, [
    { text: '场景三修好了，请在测试环境复测一下', ids: ['ou_dora'] },
    { text: '帮忙 review 一下 PR !102', ids: ['ou_zhang', 'ou_li'] },
    { text: PING_MENTION_TEXT, ids: ['ou_wang'] },
  ]);
});

// ── the facts ──────────────────────────────────────────────────────────────────────

await test('a group session is told its chat, speakers, @ and where the discussion is, once', async () => {
  const context = contextFor();
  const facts = await context.factsFor(msg(), 's-1');
  assert.ok(facts.includes(`chat_id ${GROUP}`) && facts.includes('「登录模块」'), facts);
  assert.ok(facts.includes('「姓名：」') && facts.includes('「@姓名」'), 'speaker and @ rules');
  assert.ok(facts.includes(`feishu-gateway context --chat ${GROUP} -n 30`), 'one ready command for reading the discussion');
  context.noteTold('s-1', facts);
  assert.equal(await context.factsFor(msg(), 's-1'), '', 'not repeated for the same session');
  assert.ok(await context.factsFor(msg(), 's-2'), 'a new session is told');
});

await test('the facts follow the switch, the reply mode, the head count and the topic', async () => {
  const context = contextFor();
  const first = await context.factsFor(msg(), 's-1');
  context.noteTold('s-1', first);
  const off = contextFor({ state: { contextReadsFor: () => false } });
  const told = await off.factsFor(msg(), 's-1');
  assert.ok(told.includes('不要读取群聊记录'), told);

  const all = await contextFor({ config: { groupReplyMode: 'all' } }).facts(msg());
  assert.ok(!all.includes('feishu-gateway context'), 'a group where every message reaches the model has nothing hidden');

  const solo = await contextFor({ members: ['ou_zhang'] }).facts(msg());
  assert.ok(solo.includes('只有这一位成员') && !solo.includes('feishu-gateway context'), solo);

  const topic = await context.facts(msg({ threadId: 'omt_topic1' }));
  assert.ok(topic.includes('thread_id omt_topic1') && topic.includes('读当前话题'), topic);
  assert.ok(topic.includes(`--chat ${GROUP} --thread omt_topic1`), 'a topic reads only itself');
});

await test('a 1-human + multi-bot group is not misclassified as solo and lists peer bot names for @collaboration', async () => {
  const soloWithSelfBotOnly = await contextFor({
    members: ['ou_zhang'],
    bots: [{ id: 'ou_self_bot', name: 'Coding' }],
    botId: 'ou_self_bot',
  }).facts(msg());
  assert.ok(soloWithSelfBotOnly.includes('只有这一位成员'), '1 human + only this bot itself is still solo');
  assert.ok(!soloWithSelfBotOnly.includes('本群其他机器人'), soloWithSelfBotOnly);

  const multiBot = await contextFor({
    members: ['ou_zhang'],
    bots: [
      { id: 'ou_self_bot', name: 'Coding' },
      { id: 'ou_dora', name: '多啦C梦' },
      { id: 'ou_fish', name: '大肥鱼' },
    ],
    botId: 'ou_self_bot',
  }).facts(msg());
  assert.ok(!multiBot.includes('只有这一位成员'), '1 human + peer bots is NOT solo');
  assert.ok(multiBot.includes('本群其他机器人（不是协作者，它们 @你 的消息不会交给你）：多啦C梦、大肥鱼'), multiBot);
  assert.ok(multiBot.includes('不要手写 open_id'), 'warns against cross-app open_id literals');
  assert.ok(multiBot.includes('feishu-gateway context'), 'enables reading peer-bot discussion');
});

await test('nothing in a direct chat, and an odd id never reaches the text', async () => {
  const context = contextFor();
  assert.equal(await context.factsFor({ chatId: 'oc_dm1', chatType: 'p2p' }, 's-1'), '');
  assert.equal(await context.factsFor({ chatId: 'oc_x; rm -rf ~', chatType: 'group' }, 's-1'), '');
  const unknown = contextFor();
  unknown.openApi.listChatMemberIds = async () => {
    throw new Error('no scope');
  };
  assert.ok((await unknown.facts(msg())).includes('feishu-gateway context'), 'a count that cannot be read is not a group of one');
});

await test('the shared Feishu hint carries what the skills used to say', () => {
  assert.ok(FEISHU_SEND_HINT.includes('![说明](文件路径)'), 'how to send a file');
  assert.ok(FEISHU_SEND_HINT.includes('不要加 `--profile`'), 'the CLI is already on the gateway profile');
  assert.ok(FEISHU_SEND_HINT.includes('event consume'), 'the long connection belongs to the gateway');
  assert.ok(!FEISHU_SEND_HINT.includes('feishu-gateway-send'), 'no skill to look up');
  assert.ok(FEISHU_SEND_HINT.length < 700, `${FEISHU_SEND_HINT.length} characters`);
});

// ── the skills ─────────────────────────────────────────────────────────────────────

await test('the skills older releases linked into engine folders are removed, and a stranger is kept', () => {
  const root = mkdtempSync(join(tmpdir(), 'gw-skills-'));
  const a = join(root, 'agents');
  const b = join(root, 'kiro');
  mkdirSync(a, { recursive: true });
  // What a moved package left behind: links into a skills folder that no longer exists.
  for (const name of ['feishu-gateway-send', 'feishu-gateway-cli', 'feishu-gateway-chat-context']) {
    symlinkSync(join(root, 'old-checkout', 'skills', name), join(a, name));
  }
  mkdirSync(join(b, 'feishu-gateway-send'), { recursive: true });
  writeFileSync(join(b, 'feishu-gateway-send', 'SKILL.md'), 'mine');
  mkdirSync(join(a, 'lark-im'));
  const removed = removeGatewaySkills({ targets: [a, b] });
  assert.equal(removed.length, 3, 'every gateway link, even dangling ones');
  for (const name of ['feishu-gateway-send', 'feishu-gateway-cli', 'feishu-gateway-chat-context']) {
    assert.equal(existsSync(join(a, name)) || lstatExists(join(a, name)), false, `${name} removed`);
  }
  assert.equal(readFileSync(join(b, 'feishu-gateway-send', 'SKILL.md'), 'utf8'), 'mine', "the user's own skill is untouched");
  assert.ok(existsSync(join(a, 'lark-im')), 'other skills are untouched');
  assert.deepEqual(removeGatewaySkills({ targets: [a, b] }), [], 'idempotent');
  rmSync(root, { recursive: true, force: true });
});

function lstatExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

console.log(`\n${passed} checks passed`);
