/**
 * reply
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs` and the harness, with the stub
 * Harness and every fixture, is `./harness.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "/reply"
 *
 * What this domain is really guarding is the **scope** of the group reply switch: the two modes are per
 * chat, 「跟随全局设置」 is a state rather than a third mode, a direct chat is refused rather than silently
 * writing a row the gate never reads, and the click on the card is the same act as the typed command —
 * including the owner gate that stands in front of both.
 *
 * @module scripts/commands/reply
 */

import * as harness from './harness.mjs';

const { assert, assertCardIsLegal, cardText, chat, collectValues, createRegistry, readAction, test } = harness;

const GROUP = 'oc_reply_group';
const ADMIN = 'ou_admin';
const MEMBER = 'ou_member';

/** A message in the session group. */
const groupMessage = ({ senderId = ADMIN, text } = {}) =>
  chat({ chatId: GROUP, chatType: 'group', senderId, content: text });

/** A registry over a managed group with one system administrator. */
async function managedGroup(options = {}) {
  const created = await createRegistry({
    config: { defaultMembers: [ADMIN], ...(options.config ?? {}) },
  });
  await created.state.bind(GROUP, 'session-reply', { title: '回复开关' });
  await created.state.markGroup(GROUP, { boundAt: Date.now(), groupName: '回复开关' });
  return created;
}

const say = (registry, text, message) => registry.handleText({ text, conversationKey: GROUP, message });

// ── the typed command ───────────────────────────────────────────────────────────────

await test('/reply with no argument shows the switch, and changes nothing', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, '/reply', groupMessage());
  assertCardIsLegal(card, '/reply');
  const text = cardText(card);
  assert.ok(text.includes('被@才回复'), 'the mode the group can switch to is offered');
  assert.ok(text.includes('任何消息都回复'), 'and the shipped default is named');
  assert.ok(text.includes('跟随全局设置'), 'with the deployment as a third state');
  // **A group with no opinion is on the shipped default**, which is what makes the switch a per-group
  // exception rather than a setting every group has to be told about.
  assert.ok(text.includes('本群回复方式：任何消息都回复'), `a fresh group follows the default: ${text}`);
  assert.equal(state.replyModeFor(GROUP), undefined, 'reading the switch is not writing one');
});

await test('/reply all and /reply mention write this group’s own choice', async () => {
  const { registry, state } = await managedGroup();
  const all = await say(registry, '/reply all', groupMessage());
  assertCardIsLegal(all, '/reply all');
  assert.equal(state.replyModeFor(GROUP), 'all', 'the override is stored against this chat');
  assert.ok(cardText(all).includes('本群单独设置'), 'and the card says where the rule comes from now');

  const mention = await say(registry, '/reply mention', groupMessage());
  assert.equal(state.replyModeFor(GROUP), 'mention');
  assert.ok(cardText(mention).includes('被@才回复'));
});

await test('/reply default clears the override, back to the deployment', async () => {
  const { registry, state } = await managedGroup({ config: { groupReplyMode: 'all' } });
  await say(registry, '/reply mention', groupMessage());
  assert.equal(state.replyModeFor(GROUP), 'mention');

  const card = await say(registry, '/reply default', groupMessage());
  assertCardIsLegal(card, '/reply default');
  // **Deleted, not stored as the current value.** A snapshot of today's default would freeze this group
  // against a later change to the deployment — which is the difference between a default and a decision.
  assert.equal(state.replyModeFor(GROUP), undefined, 'the row is gone');
  const text = cardText(card);
  assert.ok(text.includes('任何消息都回复'), 'and the group is back on the configured default');
  assert.ok(text.includes('跟随全局设置'), 'which the card names');
});

await test('an argument that is neither mode nor default answers with the card, not a change', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, '/reply 随便', groupMessage());
  assertCardIsLegal(card, '/reply 随便');
  assert.ok(cardText(card).includes('没有认出'), 'the reader is told what the argument could be');
  assert.equal(state.replyModeFor(GROUP), undefined, 'and nothing was written');
});

await test('/mention is the same switch, because that is the other thing people type', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, '/mention all', groupMessage());
  assertCardIsLegal(card, '/mention all');
  assert.equal(state.replyModeFor(GROUP), 'all', 'the alias resolves to the same command');
});

// ── the card ───────────────────────────────────────────────────────────────────────

await test('the card’s own rows round-trip into the same change', async () => {
  // A card is a second door into the same act, so the click has to work — and be gated — identically.
  // The group is on 「被@才回复」, so the chip the card offers is the way back to the default: a click
  // has to do what the typed command does, whichever direction the switch currently points.
  const { registry, state } = await managedGroup({ config: { groupReplyMode: 'mention' } });
  const card = await say(registry, '/reply', groupMessage());
  const values = collectValues(card).map(readAction).filter(Boolean);
  const toAll = values.find((value) => value.action === 'reply' && value.v === 'all');
  assert.ok(toAll, 'the card offers the mode that is not in force');
  assert.equal(toAll.op, 'select', 'through the one operation the action family declares');

  const answer = await registry.handleAction({
    value: toAll.action ? { action: toAll.action, op: toAll.op, v: toAll.v, cid: toAll.cid } : undefined,
    conversationKey: GROUP,
    // **Exactly what the SDK sends for a click: no `chatType`.** `normalizeCardAction` has no such field,
    // so a handler that branched on one would pass a hand-built test and refuse every real click.
    message: { chatId: GROUP, operator: { openId: ADMIN } },
  });
  assertCardIsLegal(answer, 'the replied-to card');
  assert.equal(state.replyModeFor(GROUP), 'all', 'the click changed the group');
  assert.ok(cardText(answer).includes('本群单独设置'), 'and the rebuilt card shows it');
  assert.ok(!cardText(answer).includes('只在会话群里有效'), 'a click is never mistaken for a direct chat');
});

await test('a non-administrator cannot flip the switch, by typing or by clicking', async () => {
  // The switch decides whether every member's next line becomes a prompt, so it is the room's decision —
  // the same class as `/new`, and gated the same way.
  const { registry, state } = await managedGroup({ config: { groupReplyMode: 'mention' } });
  // **Pin the owner first.** This suite drives the registry directly, so it bypasses the inbound gate that
  // would have refused the member earlier — and without this line the member's own attempt would claim the
  // chat as the first speaker and then pass its own gate.
  await state.setOwner(GROUP, ADMIN);

  const typed = await say(registry, '/reply all', groupMessage({ senderId: MEMBER }));
  assertCardIsLegal(typed, 'the refusal');
  assert.ok(cardText(typed).includes('只有发起对话的人'), 'the refusal explains itself');
  assert.equal(state.replyModeFor(GROUP), undefined, 'and nothing was written');

  // The same act behind the card's button must be refused for the same person — and a click carries no
  // `chatType`, so this is the shape the whole click path has to survive.
  const card = await say(registry, '/reply', groupMessage());
  const toAll = collectValues(card).map(readAction).find((value) => value?.v === 'all');
  const click = await registry.handleAction({
    value: { action: toAll.action, op: toAll.op, v: toAll.v, cid: toAll.cid },
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: MEMBER } },
  });
  assertCardIsLegal(click, 'the click refusal');
  assert.ok(cardText(click).includes('只有发起对话的人'), 'a card is not a second door');
  assert.equal(state.replyModeFor(GROUP), undefined, 'still nothing written');
});

await test('a card value the handler cannot read is refused, not guessed at', async () => {
  // A value with no `v` at all must not be read as "clear the override": that would be a write nobody
  // asked for. The stale-card answer says to re-send the command instead.
  const { registry, state } = await managedGroup();
  const answer = await registry.handleAction({
    value: { action: 'reply', op: 'select', cid: GROUP },
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: ADMIN } },
  });
  assertCardIsLegal(answer, 'the stale-card refusal');
  assert.ok(cardText(answer).includes('已经过期'), 'the reader is told what to do');
  assert.equal(state.replyModeFor(GROUP), undefined, 'and nothing was written');
});

// ── where it does not apply ────────────────────────────────────────────────────────

await test('a direct chat is told the switch is a group setting', async () => {
  const { registry, state } = await managedGroup();
  const card = await registry.handleText({
    text: '/reply all',
    conversationKey: harness.KEY,
    message: chat({ content: '/reply all' }),
  });
  assertCardIsLegal(card, '/reply in a direct chat');
  assert.ok(cardText(card).includes('只在会话群里有效'), 'the refusal is about this command');
  assert.equal(state.replyModeFor(harness.KEY), undefined, 'and no row is written for a DM');
});

await test('/help says what this group’s switch is doing', async () => {
  // The person who needs the rule is the person asking what this group can do — and the alternative is a
  // reader concluding that a bot which stayed quiet is a bot that is broken.
  const { registry } = await managedGroup();
  const before = await say(registry, '/help', groupMessage());
  assertCardIsLegal(before, '/help');
  assert.ok(cardText(before).includes('跟随全局默认'), 'the cheat sheet names the rule and its source');
  assert.ok(cardText(before).includes('/reply'), 'and the command that changes it');

  await say(registry, '/reply all', groupMessage());
  const after = await say(registry, '/help', groupMessage());
  assert.ok(cardText(after).includes('任何消息都回复'), 'a changed switch shows up in the cheat sheet');
  assert.ok(cardText(after).includes('本群单独设置'));
});

// ── 群聊上下文 ──────────────────────────────────────────────────────────────────────

await test('/reply carries the 群聊上下文 switch: on by default, off for this group, back to the setting', async () => {
  const { registry, state } = await managedGroup();
  const card = await say(registry, '/reply', groupMessage());
  assertCardIsLegal(card, '/reply with the context row');
  assert.ok(cardText(card).includes('群聊上下文'), 'the row is on the card');
  const chip = collectValues(card).map(readAction).find((value) => value?.action === 'reply' && value.ctx);
  assert.equal(chip?.ctx, 'off', 'the default is on, so the chip offers off');

  const off = await registry.handleAction({ value: chip, conversationKey: GROUP, message: { chatId: GROUP, operator: { openId: ADMIN } } });
  assertCardIsLegal(off, 'after turning it off');
  assert.equal(state.contextReadsFor(GROUP), false, 'stored against this chat');
  assert.ok(cardText(off).includes('本群群聊上下文已关闭'), cardText(off));

  const back = collectValues(off).map(readAction).find((value) => value?.ctx === 'default');
  assert.ok(back, 'a group with its own choice can follow the setting again');
  await registry.handleAction({ value: back, conversationKey: GROUP, message: { chatId: GROUP, operator: { openId: ADMIN } } });
  assert.equal(state.contextReadsFor(GROUP), undefined, 'the row is gone');
});

await test('the 群聊上下文 chip is gated like the reply switch', async () => {
  const { registry, state } = await managedGroup();
  await state.setOwner?.(GROUP, ADMIN);
  await registry.handleAction({
    value: { action: 'reply', op: 'select', ctx: 'off', cid: GROUP },
    conversationKey: GROUP,
    message: { chatId: GROUP, operator: { openId: MEMBER } },
  });
  assert.equal(state.contextReadsFor(GROUP), undefined, 'a member who may not change the switch changed nothing');
});
