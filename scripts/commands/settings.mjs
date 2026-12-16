/**
 * settings
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs`. Run one domain with `--only`:
 *
 *   node scripts/commands.mjs --only "/settings"
 *
 * What this domain guards: every value the card sends back is validated before it is stored (a card is
 * a trust boundary), a secret is never written into the card and an empty submit keeps it, the write
 * reaches the Host's settings document, and only the system owner gets in.
 *
 * @module scripts/commands/settings
 */

import * as harness from './harness.mjs';

const { assert, assertCardIsLegal, cardText, chat, collectValues, createRegistry, readAction, test } = harness;
const { SETTINGS, coerceSetting, settingById } = await import('../../dist/channels/feishu/settings/catalog.js');
const { settingsCard, settingFieldName } = await import('../../dist/channels/feishu/cards/picker/settings.js');

const OWNER = 'ou_owner';
const OTHER = 'ou_other';
const DM = 'oc_settings_dm';

/** A registry whose Host has a settings service; every write is recorded. */
async function withSettings(config = {}) {
  const created = await createRegistry({ config: { defaultMembers: [OWNER], ...config } });
  const writes = [];
  const ctx = created.registry.harness.ctx;
  const get = ctx.get?.bind(ctx);
  ctx.get = (name) =>
    name === 'settings' ? { mutate: async (namespace, ops) => writes.push({ namespace, ops }) } : get?.(name);
  return { ...created, writes };
}

const dmMessage = (senderId = OWNER) => chat({ chatId: DM, chatType: 'p2p', senderId });
const click = (registry, value, senderId = OWNER) =>
  registry.handleAction({ value, conversationKey: DM, message: { chatId: DM, operator: { openId: senderId } } });

// ── the catalog ─────────────────────────────────────────────────────────────────────

await test('/settings catalog: every row has a unique id and a known kind', () => {
  const ids = SETTINGS.map((spec) => spec.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  for (const spec of SETTINGS) {
    assert.ok(['toggle', 'choice', 'number', 'text', 'secret', 'link'].includes(spec.kind), spec.id);
    if (spec.kind === 'link') assert.ok(spec.target?.action, `${spec.id} links somewhere`);
    else assert.ok(spec.key, `${spec.id} names a config key`);
    if (spec.kind === 'choice' || spec.kind === 'number') assert.ok(spec.options?.length, `${spec.id} has options`);
  }
});

await test('/settings catalog: coerceSetting validates what the card sends', () => {
  const toggle = settingById('autoSteer');
  assert.deepEqual(coerceSetting(toggle, 'on'), { value: true });
  assert.deepEqual(coerceSetting(toggle, 'off'), { value: false });
  assert.ok(coerceSetting(toggle, 'maybe').error);

  const minutes = settingById('hitlTimeoutMs');
  assert.deepEqual(coerceSetting(minutes, '300000'), { value: 300000 }, 'a dropdown string becomes the number');
  assert.ok(coerceSetting(minutes, '1').error, 'a value outside the list is refused');

  const workspace = settingById('defaultWorkspace');
  assert.ok(coerceSetting(workspace, 'relative/dir').error, 'a relative path is refused');
  assert.deepEqual(coerceSetting(workspace, '  /tmp/app  '), { value: '/tmp/app' });
  assert.deepEqual(coerceSetting(workspace, ''), { value: '' }, 'empty clears it');

  const footer = settingById('replyFooter');
  assert.ok(coerceSetting(footer, 'x'.repeat(121)).error, 'too long');
  assert.ok(coerceSetting(footer, 'a\u0007b').error, 'control characters');

  assert.deepEqual(coerceSetting(settingById('redactKeywords'), 'a, b，a\nc'), { value: ['a', 'b', 'c'] });
  assert.ok(coerceSetting(settingById('avatarImageBaseUrl'), 'ftp://x').error);
  assert.ok(coerceSetting(settingById('approvalMode'), 'x').error, 'a link has no value');
});

// ── the card ────────────────────────────────────────────────────────────────────────

await test('/settings card is legal in every section, and never shows a stored secret', () => {
  const config = { avatarImageApiKey: 'sk-very-secret', hitlTimeoutMs: 300000 };
  for (const open of ['conversation', 'group', 'engine', 'avatar', 'maintenance']) {
    const card = settingsCard({ config, open, note: '已保存', noteTone: 'success' });
    assertCardIsLegal(card, `settings:${open}`);
    assert.ok(!JSON.stringify(card).includes('sk-very-secret'), `${open}: the key is not in the card`);
    // All five sections in full came to ~260 elements / 53 KB and Feishu refused the card (300305).
    let elements = 0;
    const count = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(count);
      if (typeof node.tag === 'string' && node.tag !== 'plain_text' && node.tag !== 'standard_icon') elements += 1;
      Object.values(node).forEach(count);
    };
    count(card.body);
    assert.ok(elements <= 150, `${open}: ${elements} elements is too close to Feishu's per-card limit`);
    assert.ok(Buffer.byteLength(JSON.stringify(card)) < 28 * 1024, `${open}: the card is too large`);
    const unfold = collectValues(card).map(readAction).filter((v) => v?.op === 'view');
    assert.equal(unfold.length, 4, `${open}: every other section has an 展开 chip`);
  }
  const text = cardText(settingsCard({ config, open: 'avatar' }));
  assert.ok(text.includes('已设置'), 'only whether a key is set is shown');
  const select = JSON.stringify(settingsCard({ config }));
  assert.ok(select.includes('"initial_option":"300000"'), 'the dropdown starts on the stored value');
});

// ── the handler ─────────────────────────────────────────────────────────────────────

await test('/settings opens for the owner and its toggle chip round-trips into a stored change', async () => {
  const { registry, writes } = await withSettings({ autoSteer: true });
  const card = await registry.handleText({ text: '/settings', conversationKey: DM, message: dmMessage() });
  assertCardIsLegal(card, '/settings');
  const values = collectValues(card).map(readAction).filter(Boolean);
  const chip = values.find((value) => value.action === 'settings' && value.id === 'autoSteer');
  assert.ok(chip, 'the 任务中插话 row has a chip');
  assert.equal(chip.v, 'off', 'it offers the opposite of the current value');

  const answer = await click(registry, chip);
  assertCardIsLegal(answer, 'after the toggle');
  assert.equal(registry.config.autoSteer, false, 'applied at once');
  assert.deepEqual(writes.at(-1), { namespace: 'feishu-gateway', ops: [{ op: 'set', path: ['autoSteer'], value: false }] });
  assert.ok(cardText(answer).includes('已保存：任务中插话 → 关'), cardText(answer));
});

await test('/settings dropdown: the picked option is validated and stored as its typed value', async () => {
  const { registry, writes } = await withSettings();
  const base = { action: 'settings', op: 'set', id: 'hitlTimeoutMs', sec: 'conversation' };
  await click(registry, { ...base, option: '600000' });
  assert.equal(registry.config.hitlTimeoutMs, 600000);
  assert.equal(writes.length, 1);

  const refused = await click(registry, { ...base, option: '7' });
  assert.ok(cardText(refused).includes('不在可选范围内'), 'an edited value is refused');
  assert.equal(registry.config.hitlTimeoutMs, 600000, 'and nothing changed');
  assert.equal(writes.length, 1);
});

await test('/settings form: saves changed fields, keeps an empty secret, reports a bad one', async () => {
  const { registry, writes } = await withSettings({ avatarImageApiKey: 'sk-old' });
  const form = {
    [settingFieldName('avatarImageBaseUrl')]: 'https://img.example.com/v1',
    [settingFieldName('avatarImageModel')]: '',
    [settingFieldName('avatarImageApiKey')]: '',
  };
  const answer = await click(registry, { action: 'settings', op: 'form', sec: 'avatar-adv', formValue: form });
  assertCardIsLegal(answer, 'after the form');
  assert.equal(registry.config.avatarImageBaseUrl, 'https://img.example.com/v1');
  assert.equal(registry.config.avatarImageApiKey, 'sk-old', 'an empty secret field keeps the stored key');
  assert.ok(!writes.some((w) => w.ops[0].path[0] === 'avatarImageApiKey'), 'the key was not rewritten');
  assert.ok(cardText(answer).includes('图片接口地址'), cardText(answer));

  const bad = await click(registry, {
    action: 'settings', op: 'form', sec: 'avatar-adv',
    formValue: { [settingFieldName('avatarImageBaseUrl')]: 'not a url' },
  });
  assert.ok(cardText(bad).includes('没有保存'), cardText(bad));
  assert.equal(registry.config.avatarImageBaseUrl, 'https://img.example.com/v1', 'a refused value is not applied');
});

await test('/settings is refused to someone who is not the system owner, typed or clicked', async () => {
  const { registry, state, writes } = await withSettings({ autoSteer: true });
  await state.setOwner(DM, OWNER);
  const typed = await registry.handleText({ text: '/settings', conversationKey: DM, message: dmMessage(OTHER) });
  assert.ok(!cardText(typed).includes('任务中插话'), 'the card is not shown');
  await click(registry, { action: 'settings', op: 'set', id: 'autoSteer', sec: 'conversation', v: 'off' }, OTHER);
  assert.equal(registry.config.autoSteer, true, 'the click changed nothing');
  assert.equal(writes.length, 0);
});
