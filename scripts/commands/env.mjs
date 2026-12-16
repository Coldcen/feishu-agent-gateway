/**
 * env
 *
 * Part of the slash-command suite; the runner is `scripts/commands.mjs`. Run alone with
 * `node scripts/commands.mjs --only "env"`.
 *
 * The `/env` dashboard and the 「安装」 button. What matters most here is the **gate**: the button runs
 * a program on the owner's machine, so it must refuse a group member, a temporary administrator, and —
 * unlike every other owner-only button — anyone at all while no owner is bound.
 *
 * Installs are driven against a stub dependency (a shell script that creates the binary), never a real
 * vendor installer, so the suite stays offline and changes nothing on the machine.
 *
 * @module scripts/commands/env
 */

import * as harness from './harness.mjs';

const { assert, KEY, assertCardIsLegal, cardText, chat, collectValues, createRegistry, readAction, test, mkdtempSync, join, tmpdir, existsSync } = harness;

const OWNER = 'ou_owner_env';
const STRANGER = 'ou_stranger_env';
const GROUP = 'oc_env_group';

const deps = await import('../../dist/shared/dependencies.js');
const { COMMANDS } = harness;

/** The clicks a card offers, decoded. */
const actionsOf = (card) => collectValues(card).map((value) => readAction(value)).filter(Boolean);

/** An owner-bound registry. `defaultMembers` makes the owner a system administrator. */
const ownedRegistry = (config = {}) =>
  createRegistry({ config: { boundOwnerOpenId: OWNER, defaultMembers: [OWNER], ...config } });

/**
 * Swap one manifest entry for a stub whose install is a local shell script, for the length of `fn`.
 * The manifest is a module-level array, so the entry is restored however `fn` ends.
 */
async function withStubDependency(fn, id = 'stubtool') {
  const dir = mkdtempSync(join(tmpdir(), 'env-stub-'));
  const bin = join(dir, process.platform === 'win32' ? 'stubtool.cmd' : 'stubtool');
  const stub = {
    id,
    label: 'Stub Tool',
    kind: id === 'lark-cli' ? 'base' : 'engine',
    candidates: () => [bin],
    install:
      process.platform === 'win32'
        ? { win32: { kind: 'shell', command: `Set-Content -Path '${bin}' -Value '@echo stub'` } }
        : {
            [process.platform]: {
              kind: 'shell',
              command: `echo installing; printf '#!/bin/sh\\necho stub\\n' > '${bin}'; chmod +x '${bin}'`,
            },
          },
    afterInstall: '运行 stubtool login 完成登录',
  };
  const index = deps.DEPENDENCIES.findIndex((entry) => entry.id === id);
  const previous = index >= 0 ? deps.DEPENDENCIES[index] : undefined;
  if (previous) deps.DEPENDENCIES[index] = stub;
  else deps.DEPENDENCIES.push(stub);
  try {
    return await fn({ stub, bin });
  } finally {
    if (previous) deps.DEPENDENCIES[index] = previous;
    else deps.DEPENDENCIES.splice(deps.DEPENDENCIES.indexOf(stub), 1);
  }
}

/** Wait for a background install to settle. */
async function settle(registry) {
  for (let waited = 0; registry._envInstalling && waited < 10_000; waited += 25) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(registry._envInstalling, null, 'the install settled');
}

// ── the command and the menu ────────────────────────────────────────────────────────

await test('/env is a listed command, /doctor is gone, and the menu opens 环境与自检 and the group link', async () => {
  assert.ok(COMMANDS.some((spec) => spec.name === 'env'), '/env is in the command table');
  assert.ok(!COMMANDS.some((spec) => spec.name === 'doctor'), '/doctor is no longer a command of its own');
  const { registry } = await ownedRegistry();
  const menu = await registry.handleText({ text: '/menu', conversationKey: KEY, message: chat({ senderId: OWNER }) });
  const actions = actionsOf(menu);
  assert.ok(actions.some((action) => action.action === 'env' && action.op === 'view'), 'the menu opens 环境与自检');
  assert.ok(!actions.some((action) => action.action === 'status' && action.op === 'doctor'), 'no separate 渠道自检 button');
  const text = cardText(menu);
  assert.ok(text.includes('环境与自检') && !text.includes('我的环境') && !text.includes('渠道自检'), 'one merged button');
  // The group link is the menu's last button
  const json = JSON.stringify(menu);
  assert.ok(/add_by_link\?link_token=[\w-]+/.test(json), 'the menu opens the public group link');
  // The chip row the merged button sits in ends with the group link
  const rows = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const kids = node.columns ?? node.elements;
    if (Array.isArray(kids) && JSON.stringify(kids).includes('环境与自检') && JSON.stringify(kids).includes('加入交流群')) rows.push(kids);
    Object.values(node).forEach(walk);
  };
  walk(menu);
  const row = rows.at(-1);
  assert.ok(row, 'the menu buttons are in one row');
  assert.ok(JSON.stringify(row.at(-1)).includes('加入交流群'), 'and the group link is the last of them');
});

await test('an old 渠道自检 click opens the merged card', async () => {
  const { registry } = await ownedRegistry();
  const card = await registry.handleAction({
    value: { action: 'status', op: 'doctor', cid: KEY },
    conversationKey: KEY,
    message: chat({ senderId: OWNER, action: {} }),
  });
  assert.ok(cardText(card).includes('环境与自检'));
});

await test('the env card lays out channel, machine, engines and gateway; failures first; no group link', async () => {
  const { registry } = await ownedRegistry();
  registry.doctor = async () => ({
    rows: [
      { label: '凭证', status: 'ok', detail: '已配置 · feishu', section: 'channel' },
      { label: '长连接', status: 'warn', detail: '状态 connecting', section: 'channel' },
      { label: '状态目录', status: 'ok', detail: '/tmp/state · 3 个会话绑定', section: 'local' },
      { label: '代码版本', status: 'ok', detail: 'v0.13.0', section: 'gateway' },
      { label: '最近异常', status: 'bad', detail: '· 10:00:00 card.open-failed boom', section: 'failures' },
    ],
    summary: '1 项异常',
  });
  const card = await registry.handleText({ text: '/env', conversationKey: KEY, message: chat({ senderId: OWNER }) });
  assertCardIsLegal(card, '/env');
  const text = cardText(card);
  for (const label of ['飞书渠道', '凭证', '本机环境', 'Node.js', 'Git', 'lark-cli', '状态目录', '引擎', '网关', '版本更新']) {
    assert.ok(text.includes(label), `the card shows ${label}`);
  }
  assert.ok(text.indexOf('card.open-failed') < text.indexOf('飞书渠道'), 'a recent failure leads the card');
  assert.ok(!text.includes('加入交流群'), 'the group link moved to the menu');
  const actions = actionsOf(card);
  assert.ok(actions.some((action) => action.action === 'engine' && action.op === 'view'), 'engines link to the engine card');
  assert.ok(
    !actions.some((action) => action.op === 'install' && ['claude', 'codex', 'cursor', 'kiro', 'dsh'].includes(action.d)),
    'engine installs are on the engine card only',
  );
});

await test('the env card is owner-only in a group, like the self-check was', async () => {
  const { registry, state } = await ownedRegistry();
  await state.setOwner(GROUP, OWNER);
  const card = await registry.handleText({
    text: '/env',
    conversationKey: GROUP,
    message: chat({ chatId: GROUP, chatType: 'group', senderId: STRANGER }),
  });
  assert.ok(cardText(card).includes('无法执行'));
});

// ── the gate ────────────────────────────────────────────────────────────────────────

await test('env: the install button is refused while no owner is bound', async () => {
  await withStubDependency(async ({ bin }) => {
    const { registry } = await createRegistry({});
    assert.equal(registry.mayInstall(chat({ senderId: STRANGER })), false, 'nobody may install on an unbound gateway');
    const card = await registry.handleAction({
      value: { action: 'env', op: 'install', d: 'stubtool', cid: KEY },
      conversationKey: KEY,
      message: chat({ senderId: STRANGER, action: {} }),
    });
    assert.ok(cardText(card).includes('无法安装'), 'the click is refused');
    assert.ok(!existsSync(bin), 'and nothing ran');
  });
});

await test('env: a group member cannot install, the owner can', async () => {
  const { registry } = await ownedRegistry();
  assert.equal(registry.mayInstall(chat({ chatId: GROUP, chatType: 'group', senderId: STRANGER })), false);
  assert.equal(registry.mayInstall(chat({ senderId: OWNER })), true);
  const view = await registry.viewEnv(KEY, { message: chat({ senderId: STRANGER }) });
  assert.ok(
    !actionsOf(view).some((action) => action.op === 'install'),
    'a viewer who may not install sees no install button',
  );
});

// ── an install, end to end ──────────────────────────────────────────────────────────

await test('env: the owner installs a missing dependency from the card, and the card is redrawn with the outcome', async () => {
  await withStubDependency(async ({ bin }) => {
    const { registry } = await ownedRegistry();
    const drawn = [];
    const first = await registry.handleAction({
      value: { action: 'env', op: 'install', d: 'stubtool', cid: KEY },
      conversationKey: KEY,
      message: chat({ senderId: OWNER, action: {} }),
      replaceCard: async (card) => drawn.push(card),
    });
    assert.ok(cardText(first).includes('正在安装 Stub Tool'), 'the click answers at once with the install under way');

    // A second click while one runs is turned away rather than started twice
    const again = await registry.doEnvInstall(KEY, 'git', { message: chat({ senderId: OWNER }) });
    assert.ok(cardText(again).includes('正在安装'), 'one install at a time');

    await settle(registry);
    assert.ok(existsSync(bin), 'the install command ran');
    const last = cardText(drawn.at(-1));
    assert.ok(last.includes('Stub Tool 已安装'), 'the card is redrawn with the outcome');
  });
});

await test('env: a failed install says why and gives the manual command', async () => {
  const { registry } = await ownedRegistry();
  const broken = {
    id: 'brokentool',
    label: 'Broken Tool',
    kind: 'engine',
    candidates: () => [join(tmpdir(), 'no-such-brokentool')],
    install: { [process.platform]: { kind: 'shell', command: process.platform === 'win32' ? 'exit 3' : 'echo nope >&2; exit 3' } },
  };
  deps.DEPENDENCIES.push(broken);
  try {
    const drawn = [];
    await registry.doEnvInstall(KEY, 'brokentool', {
      message: chat({ senderId: OWNER }),
      replaceCard: async (card) => drawn.push(card),
    });
    await settle(registry);
    const last = cardText(drawn.at(-1));
    assert.ok(last.includes('Broken Tool 安装失败'), 'the failure is named');
    assert.ok(last.includes('可在终端手动执行'), 'with the command to run by hand');
  } finally {
    deps.DEPENDENCIES.splice(deps.DEPENDENCIES.indexOf(broken), 1);
  }
});

await test('env: the initial card, progress and outcome are delivered in order', async () => {
  if (process.platform === 'win32') return; // the stub must emit a progress line
  await withStubDependency(async ({ bin }) => {
    const { CardActionRouter } = await import('../../dist/channels/feishu/bridge/actions.js');
    const { registry } = await ownedRegistry();
    const initial = Promise.withResolvers();
    const progress = Promise.withResolvers();
    const sent = [];
    const router = new CardActionRouter({
      commands: registry,
      log: registry.log,
      replaceCard: async (_event, card) => {
        sent.push(cardText(card));
        if (sent.length === 1) await initial.promise;
        else if (sent.length === 2) await progress.promise;
      },
    });
    router.conversationKeyFor = () => KEY;
    const value = { action: 'env', op: 'install', d: 'stubtool', cid: KEY };
    const message = chat({ senderId: OWNER, action: { value } });
    const waitUntil = async (ready) => {
      for (let i = 0; !ready() && i < 150; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(ready(), 'the expected install step ran');
    };
    try {
      router.onCommand(value, message);
      await waitUntil(() => sent.length > 0 && existsSync(bin));
      assert.equal(sent.length, 1, 'progress waits for the first card update');
      assert.match(sent[0], /可能需要几分钟/);
      initial.resolve();
      await waitUntil(() => sent.length > 1);
      assert.match(sent[1], /正在安装 Stub Tool：installing/);
      assert.ok(registry._envInstalling, 'the job stays reserved while progress is in flight');
      progress.resolve();
      await settle(registry);
      assert.equal(sent.length, 3);
      assert.match(sent[2], /Stub Tool 已安装/);
    } finally {
      initial.resolve();
      progress.resolve();
      if (registry._envInstalling) await settle(registry);
    }
  });
});

await test('env: overlapping refreshes share one live self-check', async () => {
  const { registry } = await ownedRegistry();
  const check = Promise.withResolvers();
  let runs = 0;
  registry.doctor = () => {
    runs += 1;
    return check.promise;
  };
  const first = registry.envChecks();
  const second = registry.envChecks();
  await Promise.resolve();
  assert.equal(runs, 1);
  const result = { rows: [], summary: 'ok' };
  check.resolve(result);
  assert.deepEqual(await Promise.all([first, second]), [result, result]);
  await registry.envChecks();
  assert.equal(runs, 2, 'a later refresh checks the current state');
});

await test('env: an install clicked on the engine card redraws the engine card', async () => {
  await withStubDependency(async () => {
    const { registry } = await ownedRegistry();
    const card = await registry.handleAction({
      value: { action: 'env', op: 'install', d: 'stubtool', f: 'engine', cid: KEY },
      conversationKey: KEY,
      message: chat({ senderId: OWNER, action: {} }),
    });
    assert.ok(JSON.stringify(card).includes('ENGINE'), 'the answer is the engine card, not the dashboard');
    await settle(registry);
  });
});

await test('env: installing the Feishu CLI rechecks the gateway app binding', async () => {
  await withStubDependency(async ({ bin }) => {
    const { registry } = await ownedRegistry();
    let bindings = 0;
    registry.refreshLarkBinding = async () => {
      assert.ok(existsSync(bin), 'the CLI has been installed before binding is refreshed');
      bindings++;
    };
    await registry.doEnvInstall(KEY, 'lark-cli', { message: chat({ senderId: OWNER }) });
    await settle(registry);
    assert.equal(bindings, 1);
  }, 'lark-cli');
});

// ── /yolo (a global switch, owner only) ─────────────────────────────────────────────

await test('/yolo and its preset-card toggle are refused to anyone but the system owner', async () => {
  const { registry, state } = await ownedRegistry();
  // The harness records whoever types first as the chat's owner; pin it to the real one
  await state.setOwner(GROUP, OWNER);
  const typed = await registry.handleText({
    text: '/yolo on',
    conversationKey: GROUP,
    message: chat({ chatId: GROUP, chatType: 'group', senderId: STRANGER }),
  });
  assert.ok(cardText(typed).includes('无法执行'), 'the command is refused');
  assert.notEqual(registry.config.codexYolo, true, 'and the switch did not move');
  const clicked = await registry.handleAction({
    value: { action: 'preset', op: 'yolo-toggle', cid: GROUP },
    conversationKey: GROUP,
    message: chat({ chatId: GROUP, chatType: 'group', senderId: STRANGER, action: {} }),
  });
  assert.notEqual(registry.config.codexYolo, true, 'the card toggle did not move it either');
  assert.ok(clicked, 'the click is answered');
});

await test('/yolo by the owner turns the switch on and says when it cannot take effect', async () => {
  const { registry } = await ownedRegistry();
  const card = await registry.handleText({ text: '/yolo on', conversationKey: KEY, message: chat({ senderId: OWNER }) });
  assert.equal(registry.config.codexYolo, true);
  assert.ok(cardText(card).includes('YOLO'), 'the preset card reports the change');
});
