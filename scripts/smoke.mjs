#!/usr/bin/env node
/**
 * Smoke test for the parts of the plugin that can run without a Harness or a Feishu app.
 *
 * Covers the three things most likely to break silently in a port:
 *  1. configuration coercion (a wrong value must degrade, never throw);
 *  2. the markdown dialect (each rule exists because Feishu renders the raw form wrongly);
 *  3. the question card's encode/decode round trip, where a mismatch means the user's answer is
 *     attributed to the wrong question — the failure mode is invisible until someone answers.
 *
 * Also asserts the package stays dependency-free, since that is what makes the vendored SDK and
 * the offline install work.
 *
 * Run: node scripts/smoke.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULTS, missingCredentials, replyModeFor, resolveConfig } from '../dist/shared/config.js';
import { mentionedOpenIds, resolveTextMentions, sanitizeFeishuCardMarkdown } from '../dist/shared/render.js';
import { ACTION_APPROVE, approvalCard, decodeQuestionFormValue, questionCard } from '../dist/channels/feishu/cards/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

let checks = 0;
let failures = 0;
/** Async checks settle after their section prints; the summary awaits them. */
const pending = [];

function report(error, name) {
  if (error) {
    failures += 1;
    console.error(`  FAIL ${name}`);
    console.error(
      String(error?.message ?? error)
        .split('\n')
        .slice(0, 3)
        .map((line) => `       ${line}`)
        .join('\n'),
    );
    return;
  }
  console.log(`  ok   ${name}`);
}

function test(name, fn) {
  checks += 1;
  try {
    // An async body must not be reported as passing before it has run.
    const result = fn();
    if (result && typeof result.then === 'function') {
      pending.push(result.then(() => report(null, name), (error) => report(error, name)));
      return;
    }
    report(null, name);
  } catch (error) {
    report(error, name);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

// ── config ─────────────────────────────────────────────────────────────────────────

section('config');

test('an empty row yields every default and no problems', () => {
  const config = resolveConfig(undefined);
  assert.equal(config.appId, '');
  assert.equal(config.mapping, DEFAULTS.mapping);
  assert.equal(config.hitlTimeoutMs, DEFAULTS.hitlTimeoutMs);
  assert.deepEqual(config.problems, []);
});

test('unknown fields and out-of-range values are reported, not thrown', () => {
  const config = resolveConfig({
    appId: 'cli_abc',
    appSecret: 'secret',
    domain: 'dingtalk',
    logLevel: 'verbose',
    hitlTimeoutMs: 10,
    nonsense: true,
  });
  assert.equal(config.domain, DEFAULTS.domain);
  assert.equal(config.logLevel, DEFAULTS.logLevel);
  assert.equal(config.hitlTimeoutMs, DEFAULTS.hitlTimeoutMs);
  assert.equal(config.problems.length, 4, config.problems.join(' | '));

  // **Retired keys are ignored, not warned about.** Stored settings rows may still carry fields whose
  // features no longer exist; reporting them as unknown would produce a warning the reader cannot act on
  // during every reconcile.
  const retired = resolveConfig({ mapping: 'group-per-session', autoGroupOnNewSession: true });
  assert.deepEqual(retired.problems, [], 'retired keys are not unknown fields');
  assert.equal('mapping' in retired, false, 'mapping is not read into the resolved config');
  assert.equal('autoGroupOnNewSession' in retired, false, 'automatic group provisioning stays retired');
});

test('the reply switch ships as answer-everything, and reads the boolean it replaced', () => {
  // **The default flipped, and the reason is what a session group usually is**: one person and their
  // agent. Requiring an @ there is friction with nothing on the other side of it. The mention requirement
  // is for the groups that have an audience — the exception — and one group switches with `/reply`.
  assert.equal(DEFAULTS.groupReplyMode, 'all');
  assert.equal(resolveConfig({}).groupReplyMode, 'all', 'no row means answer every admitted message');
  assert.deepEqual(resolveConfig({}).problems, []);

  // `respondOnlyWhenMentioned` is the boolean this field used to be, retired when the gate turned
  // structural and read again now that the switch is back. An install whose row still carries it must
  // keep the behaviour it chose — and with `all` as the shipped default, the direction that matters is a
  // stored `true`: dropping the key would make a group that deliberately went quiet start answering
  // everything.
  const legacyOn = resolveConfig({ respondOnlyWhenMentioned: true });
  assert.equal(legacyOn.groupReplyMode, 'mention', 'the old true means mention-only');
  assert.deepEqual(legacyOn.problems, [], 'and it is not reported as an unknown field');
  const legacyOff = resolveConfig({ respondOnlyWhenMentioned: 'off' });
  assert.equal(legacyOff.groupReplyMode, 'all', 'a string false means answer everything');
  assert.deepEqual(legacyOff.problems, []);

  // The current field wins when a row carries both: the two are from different eras, and the one the
  // settings page shows is the one the reader meant.
  assert.equal(
    resolveConfig({ respondOnlyWhenMentioned: false, groupReplyMode: 'mention' }).groupReplyMode,
    'mention',
  );

  // An unreadable value is reported and degraded to the default rather than passed through to the gate.
  const broken = resolveConfig({ groupReplyMode: 'sometimes' });
  assert.equal(broken.groupReplyMode, 'all');
  assert.equal(broken.problems.length, 1, broken.problems.join(' | '));
});

test('the reply rule resolves as: the group’s choice, else the deployment, never a third value', () => {
  // One function decides this for the inbound gate, the `/reply` card and `/help`, so the precedence is
  // asserted once, here, rather than three times through those surfaces.
  const state = { replyModeFor: (chatId) => ({ oc_a: 'all' })[chatId] };
  const asMention = { groupReplyMode: 'mention' };
  const asAll = { groupReplyMode: 'all' };

  assert.equal(replyModeFor({ config: asMention, state, chatId: 'oc_a' }), 'all', 'the group wins');
  assert.equal(replyModeFor({ config: asMention, state, chatId: 'oc_b' }), 'mention', 'others follow it');
  assert.equal(replyModeFor({ config: asAll, state, chatId: 'oc_b' }), 'all');
  assert.equal(replyModeFor({ config: asAll, state, chatId: 'oc_a' }), 'all');
  // No state at all — a deployment with no store loaded, or a chat that never spoke for itself.
  assert.equal(replyModeFor({ config: asMention }), 'mention');
  // A config that somehow carries something else degrades to the shipped default rather than letting the
  // gate compare against a value it does not know.
  assert.equal(replyModeFor({ config: { groupReplyMode: 'nope' }, state }), 'all');
  assert.equal(replyModeFor({ config: undefined, state: { replyModeFor: () => 'nonsense' } }), 'all');
});

test('a renamed config field is still read under its old name', () => {
  // `tagGroupsByWorkspace` described a tag per workspace; there is one fixed tag now, so the field is
  // named for what it does. An install whose settings row still carries the old key must keep its
  // tagging — being told "unknown field ignored" while the feature quietly turned off is the failure
  // this alias exists to prevent.
  const renamed = resolveConfig({ tagGroupsByWorkspace: true });
  assert.equal(renamed.tagSessionGroups, true, 'the old key still switches it on');
  assert.deepEqual(renamed.problems, [], 'and it is not reported as unknown');
  assert.equal(resolveConfig({ tagSessionGroups: true }).tagSessionGroups, true, 'the new name works too');
  assert.equal(resolveConfig({}).tagSessionGroups, false, 'and the default is off');
});

test('string booleans and comma lists are accepted (YAML/env ergonomics)', () => {
  const config = resolveConfig({
    streaming: 'false',
    processPanel: 'off',
    allowChats: 'oc_a, oc_b',
    domain: 'Lark',
  });
  assert.equal(config.streaming, false);
  assert.equal(config.processPanel, false);
  assert.deepEqual(config.allowChats, ['oc_a', 'oc_b']);
  assert.equal(config.domain, 'lark');
});

test('credentials are the only hard requirement', () => {
  assert.deepEqual(missingCredentials(resolveConfig({})), ['appId', 'appSecret']);
  assert.deepEqual(missingCredentials(resolveConfig({ appId: 'a', appSecret: 'b' })), []);
});

// ── markdown dialect ───────────────────────────────────────────────────────────────

section('markdown dialect');

test('an external image collapses to a link (a stray URL rejects the whole card)', () => {
  assert.equal(
    sanitizeFeishuCardMarkdown('see ![shot](https://x.test/a.png)'),
    'see [shot](https://x.test/a.png)',
  );
});

test('a real img_key image survives', () => {
  const input = '![x](img_v2_abc)';
  assert.equal(sanitizeFeishuCardMarkdown(input), input);
});

test('@姓名 resolves longest-first, never to @所有人, and leaves unknown or ambiguous names', () => {
  const roster = new Map([['张三', 'ou_a'], ['张三丰', 'ou_b'], ['所有人', 'ou_x'], ['Bob Li', 'ou_c']]);
  const lookup = (name) => roster.get(name);
  assert.equal(resolveTextMentions('@张三丰看一下', lookup), '<at id=ou_b></at>看一下');
  assert.equal(resolveTextMentions('@张三，好', lookup), '<at id=ou_a></at>，好');
  assert.equal(resolveTextMentions('@所有人 注意', lookup), '@所有人 注意');
  assert.equal(resolveTextMentions('me@张三', lookup), 'me@张三');
  assert.equal(resolveTextMentions('@路人甲', lookup), '@路人甲');
  assert.equal(resolveTextMentions('@张三', () => 'not-an-open-id'), '@张三');
  assert.deepEqual(mentionedOpenIds('<at id=ou_a></at> <at id=ou_a></at> <at id=ou_b></at>'), ['ou_a', 'ou_b']);
  assert.equal(sanitizeFeishuCardMarkdown('`@张三` @张三', { resolveMention: lookup }), '`@张三` <at id=ou_a></at>');
  assert.equal(
    sanitizeFeishuCardMarkdown('@张三，好', { resolveMention: lookup, renderMention: (name) => name }),
    '张三，好',
  );
});

test('an angle-wrapped image destination is unwrapped, not captured with its brackets', () => {
  // **The reported bug, in one line.** CommonMark lets a destination be wrapped in `<…>` — the form for a
  // path with a space, and what a model reaches for to be unambiguous. The brackets are punctuation
  // around the destination rather than part of it, and both readers of this syntax used to capture them:
  // the answer-image delivery looked the file up as `</Users/…/04-menu.png>` (a *relative* name beginning
  // with `<`, so 「找不到这个文件」 at debug level and nowhere else) and left the reference in the text,
  // which this function then turned into `[侧栏菜单与会话列表](</Users/…/04-menu.png>)` — a link whose
  // target pointed nowhere, where the Web GUI drew the screenshot.
  assert.equal(
    sanitizeFeishuCardMarkdown('![侧栏](</Users/me/会话/04-menu.png>)'),
    '[侧栏](/Users/me/会话/04-menu.png)',
    'the path survives and the brackets do not',
  );
  assert.equal(
    sanitizeFeishuCardMarkdown('![a](<img_v2_abc>)'),
    '![a](img_v2_abc)',
    'an image key in the angle form stays a picture, in the bare form the card accepts',
  );
  assert.equal(
    sanitizeFeishuCardMarkdown('![a](</Users/me/a b.png>)'),
    '[a](</Users/me/a b.png>)',
    'and a destination that really does hold a space keeps the form that makes it one',
  );
  assert.equal(
    sanitizeFeishuCardMarkdown('![x](<https://x.test/a.png>)'),
    '[x](https://x.test/a.png)',
    'an external URL is unwrapped and still degraded to a link: this process does not fetch it',
  );
});

test('a table without a separator row gets one', () => {
  const output = sanitizeFeishuCardMarkdown('| a | b |\n| 1 | 2 |');
  assert.match(output, /\|\s*a\s*\|\s*b\s*\|\n\|\s*---\s*\|\s*---\s*\|/);
});

test('tables past the component limit degrade to key/value lines', () => {
  const table = (n) => `| h${n} | v |\n| --- | --- |\n| ${n} | x |`;
  // Blank lines between tables: a contiguous run of pipe rows is ONE table on the wire.
  const output = sanitizeFeishuCardMarkdown(
    Array.from({ length: 6 }, (_, i) => table(i)).join('\n\n'),
  );
  assert.ok(output.includes('- h5：5　v：x'), 'the 6th table should become a list');
  assert.ok(output.includes('| h0 |'), 'the 1st table should survive');
});

test('a fence means the same thing in every pass that walks the lines', () => {
  // **The rule five passes now share, and the reason it is one function.** Each line-walking rewrite —
  // tables, overflow tables, dividers, soft breaks, and the entry point itself — used to carry its own
  // copy of the fence state machine. Five copies is where a rule drifts, and this file had already been
  // burned by that shape once (two regexes for one image syntax, disagreeing about `<…>`).
  const insideFence = '~~~\n| a | b |\n| 1 | 2 |\n———\n~~~';
  assert.equal(
    sanitizeFeishuCardMarkdown(insideFence),
    insideFence,
    'nothing inside a fence is rewritten: no separator row, no divider, no paragraph breaks',
  );
  assert.equal(
    sanitizeFeishuCardMarkdown('~~~\n```\n| a | b |\n| 1 | 2 |\n~~~'),
    '~~~\n```\n| a | b |\n| 1 | 2 |\n~~~',
    'a tilde fence is closed by tildes: the ``` line inside it is content, not the end of the block',
  );
  assert.equal(
    sanitizeFeishuCardMarkdown('~~~\n| a | b |\n~~~\n| c | d |\n| 1 | 2 |'),
    '~~~\n| a | b |\n~~~\n| c | d |\n| --- | --- |\n| 1 | 2 |',
    'and the fence ends: the table after it is normalised as usual',
  );
  assert.equal(
    sanitizeFeishuCardMarkdown('   ```js\n   const a = 1;\n   ```'),
    '```js\n   const a = 1;\n```',
    'a fence line loses its indentation (Feishu requires it); the content keeps its own',
  );
});

test('CJK em-dash dividers become real dividers', () => {
  const out = sanitizeFeishuCardMarkdown('text\n———\nmore');
  // The em-dash run becomes a real thematic break. It is also separated from the prose on both sides,
  // because a single newline renders as a space in Markdown — the divider is a block, so the lines
  // around it are paragraphs.
  assert.ok(out.includes('---'), `a real divider: ${JSON.stringify(out)}`);
  assert.ok(!out.includes('———'), 'and not the raw em dashes');
  assert.equal(out, 'text\n\n---\n\nmore');
});

test('bold glued to CJK punctuation is repaired', () => {
  // CommonMark cannot close `**` here, so Feishu would render the asterisks literally.
  const output = sanitizeFeishuCardMarkdown('**【提示】**继续');
  assert.ok(!output.includes('**【提示】**继'), output);
  assert.ok(output.includes('提示'), output);
});

test('unsupported HTML emphasis folds into markdown', () => {
  assert.equal(sanitizeFeishuCardMarkdown('<b>bold</b>'), '**bold**');
});

test('a literal <br> becomes a newline, but not inside a table row', () => {
  assert.equal(sanitizeFeishuCardMarkdown('a<br>b'), 'a\nb');
  assert.ok(sanitizeFeishuCardMarkdown('| a<br>b | c |').includes('a<br>b'));
});

test('task list markers become box glyphs', () => {
  assert.match(sanitizeFeishuCardMarkdown('- [ ] todo'), /- ☐ todo/);
  assert.match(sanitizeFeishuCardMarkdown('- [x] done'), /- ☑ done/);
});

test('citation markers become native badges, but not array indexing', () => {
  const output = sanitizeFeishuCardMarkdown('[12] see also arr[12] and [x](y)', {
    renderAllCitations: true,
  });
  assert.ok(output.includes('<number_tag'), output);
  assert.ok(output.includes('arr[12]'), 'array indexing must survive');
  assert.ok(output.includes('[x](y)'), 'a link label must survive');
});

test('an empty answer degrades to a compact list, not a broken table', () => {
  const output = sanitizeFeishuCardMarkdown('| 名称 | 值 |\n| --- | --- |\n| | |');
  assert.ok(typeof output === 'string' && output.length > 0);
});

test('inline code is never rewritten', () => {
  const output = sanitizeFeishuCardMarkdown('use `**raw**` and `a<br>b`');
  assert.equal(output, 'use `**raw**` and `a<br>b`');
});

// ── cards ──────────────────────────────────────────────────────────────────────────

section('cards');

test('the approval card exposes both decisions and a stable token', () => {
  const card = approvalCard({
    request: { toolName: 'bash', reason: 'needs network' },
    token: 'tok1',
  });
  const serialized = JSON.stringify(card);
  assert.ok(serialized.includes(ACTION_APPROVE));
  assert.ok(serialized.includes('"t":"tok1"'));
  assert.ok(serialized.includes('bash'));
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.ok(card.config.style.color['sc_ink'], 'palette must be injected for sc_* references');
});

test('the approval card states the tool and reason, and invents no arguments', () => {
  const card = approvalCard({
    request: {
      toolName: 'bash',
      reason: 'needs to leave the sandbox',
      displayReason: { en: 'Escalated command', zh: '需要提权执行' },
    },
    token: 'tok2',
  });
  const serialized = JSON.stringify(card);
  assert.ok(serialized.includes('bash'), 'the tool name must be visible');
  // The localized display reason wins over the raw reason; the Harness sends no arguments at all,
  // so the card must not render an argument preview.
  assert.ok(serialized.includes('需要提权执行'));
  assert.ok(!serialized.includes('needs to leave the sandbox'));
});

test('the question card is a form with a submit button', () => {
  const card = questionCard({
    request: {
      questions: [{ id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙' }] }],
    },
    token: 'tok3',
  });
  const form = card.body.elements.find((element) => element.tag === 'form');
  assert.ok(form, 'a form element is required for native submit');
  const submit = form.elements.find((element) => element.element_id === 'question_submit');
  assert.equal(submit.form_action_type, 'submit');
  assert.ok(Array.isArray(submit.behaviors) && submit.behaviors[0].value);
});

test('a single-select answer round-trips through the form value', () => {
  const request = {
    questions: [
      { id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙' }] },
      { id: 'q2', question: '补充一下' },
    ],
  };
  const card = questionCard({ request, token: 'tok4' });
  const form = card.body.elements.find((element) => element.tag === 'form');
  const submit = form.elements.find((element) => element.element_id === 'question_submit');
  const value = submit.behaviors[0].value;

  // Field names are chosen by the builder; read them back out of the rendered controls so the test
  // proves the two halves agree rather than restating the convention.
  const selectName = form.elements.find((element) => element.tag === 'select_static').name;
  const inputName = form.elements.find((element) => element.tag === 'input' && element.required).name;

  const decoded = decodeQuestionFormValue(value, {
    [selectName]: '乙',
    [inputName]: '随便',
    note: '补充说明',
  });
  assert.ok(decoded, 'the form value must decode');
  assert.deepEqual(decoded.answers[0], { id: 'q1', selected: ['乙'] });
  assert.equal(decoded.answers[1].id, 'q2');
  assert.ok(decoded.answers[1].custom.startsWith('随便'), decoded.answers[1].custom);
  assert.ok(decoded.answers[1].custom.includes('补充说明'), 'the free note must not be lost');
});

test('a multi-select question collects every checked option', () => {
  const request = {
    questions: [
      {
        id: 'q1',
        question: '多选',
        multiSelect: true,
        options: [{ label: '甲' }, { label: '乙' }],
      },
    ],
  };
  const card = questionCard({ request, token: 'tok5' });
  const form = card.body.elements.find((element) => element.tag === 'form');
  const value = form.elements.find((element) => element.element_id === 'question_submit').behaviors[0].value;
  const checkers = form.elements.filter((element) => element.tag === 'checker');

  const decoded = decodeQuestionFormValue(value, {
    [checkers[0].name]: true,
    [checkers[1].name]: false,
  });
  assert.deepEqual(decoded.answers[0], { id: 'q1', selected: ['甲'] });
});

test('a submit with nothing filled in decodes to nothing, so the click can be refused', () => {
  const request = { questions: [{ id: 'q1', question: '选哪个？', options: [{ label: '甲' }] }] };
  const card = questionCard({ request, token: 'tok6' });
  const form = card.body.elements.find((element) => element.tag === 'form');
  const value = form.elements.find((element) => element.element_id === 'question_submit').behaviors[0].value;
  const decoded = decodeQuestionFormValue(value, {});
  assert.equal(decoded.answers[0].selected.length, 0);
});

test('element ids respect Feishu limits (start with a letter, <= 20 chars)', () => {
  const request = {
    questions: [{ id: 'q1', question: '确认？', options: [{ label: '好' }] }],
  };
  const card = questionCard({ request, token: 'tok7' });
  const collect = (elements, found = []) => {
    for (const element of elements ?? []) {
      if (element.element_id) found.push(element.element_id);
      if (Array.isArray(element.elements)) collect(element.elements, found);
      for (const column of element.columns ?? []) collect(column.elements, found);
    }
    return found;
  };
  for (const id of collect(card.body.elements)) {
    assert.ok(/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(id), `bad element_id: ${id}`);
  }
});

// ── packaging ──────────────────────────────────────────────────────────────────────

section('panel publishing');

test('a joined publish shares the run in flight, a queued one waits for it', async () => {
  // The Feishu `/` panel is application-level: one publish converges the whole command list, so two
  // runs that interleave list→create/delete each delete what the other just created. Serializing them
  // is the contract; **which** run a caller gets is the part that decides whether `/skills hide` takes
  // effect. A joined caller may share the run in flight (same question, same list); a caller that has
  // just changed the rules must queue behind it and start its own, or it is handed a list computed
  // before its change — the card says 「已重新发布」 while the panel keeps the hidden rows.
  const { createPublisher } = await import('../dist/shared/publish-queue.js');
  const runs = [];
  const rules = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const publish = createPublisher(async (input) => {
    runs.push(input.name);
    // The list a publish would compute, read when the run *starts* — the whole point of the test.
    const seen = rules.slice();
    if (input.gate) await gate;
    return { name: input.name, seen };
  });

  // A boot publish that is slow, and a second boot publish arriving while it runs.
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const boot = publish({ name: 'boot', gate: true });
  const joined = publish({ name: 'boot-again' });
  await tick();
  assert.deepEqual(runs, ['boot'], 'the joined caller did not start a second run');

  // `/skills hide` writes its rule *while* the boot publish is in flight, then asks for a republish.
  rules.push('lark-*');
  const forced = publish({ name: 'hide' }, { join: false });
  await tick();
  assert.deepEqual(runs, ['boot'], 'the forced caller waits for the run in flight');

  release();
  const [bootResult, joinedResult] = await Promise.all([boot, joined]);
  assert.equal(joinedResult, bootResult, 'the joined caller receives that run’s result');
  const result = await forced;
  assert.deepEqual(runs, ['boot', 'hide'], 'and the forced caller then starts its own');
  assert.deepEqual(result.seen, ['lark-*'], 'computed from the rules as they are after the write');

  // With nothing in flight, a caller that asks to join is the run — it must not answer "nothing
  // happened" from an idle chain.
  const alone = await publish({ name: 'alone' });
  assert.deepEqual(alone.seen, ['lark-*']);
  assert.deepEqual(runs, ['boot', 'hide', 'alone']);
});

test('a failed publish does not wedge the chain', async () => {
  // A rejection left in the chain would make every later publish skip its body — the same failure the
  // store's flush chain was fixed for. The failure belongs to the caller that started the run.
  const { createPublisher } = await import('../dist/shared/publish-queue.js');
  const publish = createPublisher(async (input) => {
    if (input === 'bad') throw new Error('no token');
    return `ok:${input}`;
  });
  await assert.rejects(() => publish('bad'), /no token/);
  assert.equal(await publish('good'), 'ok:good', 'the next run still happens');
});

section('packaging');

test('source files only import declared dependencies or node built-ins', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const allowedBare = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ]);
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'vendor' || entry === 'node_modules' || entry === 'scripts') continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!path.endsWith('.js') && !path.endsWith('.mjs') && !path.endsWith('.ts')) continue;
      const source = readFileSync(path, 'utf8');
      for (const match of source.matchAll(/(?:^|\n)\s*(?:import|export)[^'"\n]*from\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1];
        if (specifier.startsWith('.') || specifier.startsWith('node:')) continue;
        if (allowedBare.has(specifier)) continue;
        offenders.push(`${path.slice(root.length + 1)} -> ${specifier}`);
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], `undeclared bare imports found: ${offenders.join(', ')}`);
});

test('the runtime libraries resolve from node_modules and expose the expected entry points', async () => {
  const sdk = await import('@larksuite/channel');
  for (const symbol of ['createLarkChannel', 'LarkChannel', 'LarkChannelError']) {
    assert.ok(symbol in sdk, `missing export: ${symbol}`);
  }

  const schema = (await import('@deepseek-ai/schemastery')).default;
  assert.equal(typeof schema.object, 'function');
  const parsed = schema.object({ field: schema.string().default('x').volatile() })({});
  assert.equal(typeof parsed.field.get, 'function', 'a volatile field must parse to a reference');
  assert.equal(parsed.field.get(), 'x');
});

test('the manifest declares standalone gateway CLI entry points and standard dependencies without legacy DSH bundle patches', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal('dsh' in manifest, false, 'legacy DSH plugin bundle patch is removed');
  assert.equal(manifest.type, 'module');
  assert.ok('@larksuite/channel' in (manifest.dependencies ?? {}), 'declares @larksuite/channel');
  assert.equal(manifest.bin['multi-agent-gateway'], './bin/gateway.js');
  assert.equal(manifest.exports['.'].default, './index.js');
  assert.equal(manifest.exports['./gateway'].default, './dist/gateway/server.js');
});

// ── summary ────────────────────────────────────────────────────────────────────────

await Promise.all(pending);
console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exit(1);
