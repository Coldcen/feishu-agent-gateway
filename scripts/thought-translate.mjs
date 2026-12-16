#!/usr/bin/env node
/**
 * Chain-of-thought translation (`scripts/thought-translate.mjs`).
 *
 * The Feishu machine-translation call is only allowed to touch reasoning text. These tests pin that
 * boundary, the sentence batching, the code-span mask, and the fail-open path (rate limit, missing
 * scope, a translation that is not Chinese).
 */

import assert from 'node:assert/strict';

import { FeishuLiveCot } from '../dist/channels/feishu/bridge/reply/cot.js';
import {
  acceptThoughtTranslation,
  assembleThoughtTranslation,
  maskThoughtSpans,
  prepareThoughtRequest,
  resetThoughtTranslationBudgetForTests,
  restoreThoughtSpans,
  shouldTranslateThought,
  takeThoughtSegment,
  thoughtTranslationStatus,
} from '../dist/channels/feishu/bridge/reply/thought-translate.js';
import { FeishuOpenApi, FeishuApiError } from '../dist/channels/feishu/client/open-api/index.js';
import { resolveConfig } from '../dist/shared/config.js';
import { finish, test } from './lib/runner.mjs';
import { RecordingCotOpenApi, quietLog } from './stream/harness.mjs';

const REASONING = 'I should inspect the gateway logs before deciding which card field to change. ';
const ZH = '应该先检查网关日志，再决定要改卡片上的哪一个字段。';

function translatedCot(translate, options = {}) {
  resetThoughtTranslationBudgetForTests();
  const openApi = new RecordingCotOpenApi();
  const calls = [];
  openApi.translateText = async (request) => {
    calls.push(request);
    return translate(request, calls);
  };
  const cot = new FeishuLiveCot({
    openApi,
    chatId: 'oc_translate',
    flushMs: 0,
    translateThinking: true,
    log: quietLog,
  });
  if (cot.translator) Object.assign(cot.translator, options);
  return { cot, openApi, calls };
}

/** A fake translator that behaves like the real one where it matters: one line out per line in. */
function lineWise(map) {
  return (request) =>
    request.text
      .split('\n')
      .map((line) => {
        let out = line;
        for (const [en, zh] of map) out = out.split(en).join(zh);
        return out;
      })
      .join('\n');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function reasoningText(openApi) {
  return openApi
    .eventsFor()
    .filter((event) => event.type === 'REASONING_MESSAGE_CONTENT' || event.type === 'REASONING_MESSAGE_CHUNK')
    .map((event) => event.content.delta)
    .join('');
}

await test('config defaults to translating thoughts and can be turned off', () => {
  assert.equal(resolveConfig({}).translateThinking, true);
  assert.equal(resolveConfig({ translateThinking: false }).translateThinking, false);
  assert.equal(resolveConfig({ translateThinking: 'off' }).translateThinking, false);
});

await test('segmenter waits for a sentence, masks code, and skips Chinese', () => {
  assert.equal(shouldTranslateThought('先检查配置文件里的端口。'), null);
  assert.equal(shouldTranslateThought('I should inspect the gateway logs before editing.'), 'en');
  assert.equal(shouldTranslateThought('```ts\nconst x = 1\n```'), 'en');
  assert.equal(takeThoughtSegment('Too short. '), null);
  const ready = takeThoughtSegment(REASONING);
  assert.ok(ready && ready.segment.startsWith('I should inspect') && ready.rest === '');
  const masked = maskThoughtSpans('Read `src/app.ts` before editing /tmp/app/index.ts now.');
  assert.ok(!masked.masked.includes('src/app.ts'));
  assert.equal(restoreThoughtSpans(masked.masked, masked.tokens), 'Read `src/app.ts` before editing /tmp/app/index.ts now.');
  assert.equal(restoreThoughtSpans('译文丢了占位', masked.tokens), null);
  assert.equal(acceptThoughtTranslation(REASONING, ZH), true);
  assert.equal(acceptThoughtTranslation(REASONING, REASONING), false);
});

await test('English reasoning is translated; tools, narration and Chinese thoughts are not', async () => {
  const { cot, openApi, calls } = translatedCot(() => ZH);
  cot.appendReasoning('先检查配置文件里的端口，确认服务仍然监听在原来的地址上。');
  cot.appendIntermediateText('Let me read the config before editing anything important in this turn.');
  cot.toolStarted({ callId: 't1', name: 'read', args: { file_path: 'src/a.ts' } });
  cot.toolFinished({ callId: 't1', name: 'read', args: { file_path: 'src/a.ts' }, summary: 'Read 10 lines of config' });
  await cot.finish({ outcome: 'success', elapsedMs: 1200, hasAnswer: true });

  assert.equal(calls.length, 0, 'Chinese thought, narration and tool output make no translation call');
  const text = reasoningText(openApi);
  assert.ok(text.includes('先检查配置文件里的端口'), text);
  assert.ok(text.includes('Let me read the config'), 'demoted narration stays in the original language');
  assert.ok(JSON.stringify(openApi.eventsFor()).includes('src/a.ts'), 'the tool target is emitted unchanged');
});

await test('a finished sentence is translated before the tool that closed the thought', async () => {
  let resolveTranslate;
  const { cot, openApi, calls } = translatedCot(
    () =>
      new Promise((resolve) => {
        resolveTranslate = resolve;
      }),
  );
  cot.appendReasoning(REASONING);
  cot.toolStarted({ callId: 't1', name: 'read', args: { file_path: 'src/a.ts' } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.length, 1);
  assert.ok(calls[0].text.includes('inspect the gateway'));
  assert.ok(!calls[0].text.includes('src/a.ts'));
  assert.equal(
    openApi.eventsFor().filter((event) => event.type === 'TOOL_CALL_START').length,
    0,
    'the tool row waits until the thought has been translated',
  );

  resolveTranslate(ZH);
  await cot.finish({ outcome: 'success', elapsedMs: 2000, hasAnswer: true });
  const events = openApi.eventsFor();
  const endAt = events.findIndex((event) => event.type === 'REASONING_MESSAGE_END');
  const toolAt = events.findIndex((event) => event.type === 'TOOL_CALL_START' && event.content.toolCallName === 'read');
  assert.ok(endAt >= 0 && toolAt > endAt, 'reasoning ends before the tool row');
  const text = reasoningText(openApi);
  assert.ok(text.includes(ZH), text);
  assert.ok(!text.includes('inspect the gateway'), text);
  assert.ok(JSON.stringify(events).includes('src/a.ts'));
});

await test('inline code and paths survive translation', async () => {
  const sentence = 'Read `src/app.ts` before editing the handler in the gateway service. ';
  const { cot, openApi, calls } = translatedCot((request) => {
    // `{n}`, not `⟦n⟧`: the real API drops the latter about three times in four.
    assert.ok(request.text.includes('{0}'), request.text);
    assert.ok(!request.text.includes('src/app.ts'), request.text);
    return request.text.replace('Read', '读取').replace('before editing the handler in the gateway service', '然后再修改网关里的处理函数');
  });
  cot.appendReasoning(sentence);
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sourceLanguage, 'en');
  assert.equal(calls[0].targetLanguage, 'zh');
  const text = reasoningText(openApi);
  assert.ok(text.includes('`src/app.ts`'), text);
  assert.ok(text.includes('读取'), text);
  assert.ok(!text.includes('{0}'), text);
});

await test('a translation that is not Chinese falls back to the original span', async () => {
  const { cot, openApi, calls } = translatedCot((request) => request.text);
  cot.appendReasoning(REASONING);
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.equal(calls.length, 1);
  assert.ok(reasoningText(openApi).includes('inspect the gateway'));
});

await test('rate limit and missing scope stop further calls and keep the original text', async () => {
  const first = 'The gateway should translate only the chain of thought into Chinese. ';
  const second = 'Tool calls and the final answer must stay exactly as the model wrote them. ';
  const rate = translatedCot(() => {
    throw new FeishuApiError('frequency limit', { code: 99991400, status: 429 });
  });
  rate.cot.appendReasoning(first);
  await new Promise((resolve) => setTimeout(resolve, 50));
  rate.cot.appendReasoning(second);
  await rate.cot.finish({ outcome: 'success', hasAnswer: true });
  assert.equal(rate.calls.length, 1, 'the circuit opens after a rate limit instead of calling again');
  const rateText = reasoningText(rate.openApi);
  assert.ok(rateText.includes('chain of thought') && rateText.includes('final answer'), rateText);

  const scope = translatedCot(() => {
    throw new FeishuApiError('Access denied. translation:text required', { code: 99991672 });
  });
  scope.cot.appendReasoning(first);
  await new Promise((resolve) => setTimeout(resolve, 50));
  scope.cot.appendReasoning(second);
  await scope.cot.finish({ outcome: 'success', hasAnswer: true });
  assert.equal(scope.calls.length, 1);
  assert.ok(reasoningText(scope.openApi).includes('chain of thought'));
});

await test('a long thought is split under the 1000-character API limit', async () => {
  const { cot, calls } = translatedCot(() => '这段思考已经按接口长度切开，并且每一段都成功译成了中文。');
  cot.appendReasoning(`${'review the surrounding modules and keep the public behavior stable '.repeat(40)}`);
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.ok(calls.length >= 2, `expected several calls, saw ${calls.length}`);
  for (const request of calls) assert.ok(request.text.length <= 900, request.text.length);
});

await test('turning the switch off leaves English reasoning untouched', async () => {
  resetThoughtTranslationBudgetForTests();
  const openApi = new RecordingCotOpenApi();
  let calls = 0;
  openApi.translateText = async () => {
    calls += 1;
    return ZH;
  };
  const cot = new FeishuLiveCot({
    openApi,
    chatId: 'oc_off',
    flushMs: 0,
    translateThinking: false,
    log: quietLog,
  });
  cot.appendReasoning(REASONING);
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.equal(calls, 0);
  assert.ok(reasoningText(openApi).includes('inspect the gateway'));
});

await test('markdown structure is kept locally, not left to the API', () => {
  const source = '**Planning the fix**\n\n- Replace the placeholder format\n1. Run the tests\n> The gate never reopens.\n## Root cause';
  const prepared = prepareThoughtRequest(source);
  assert.ok(prepared);
  // The API strips `**` and eats the space after list markers, so none of that is sent.
  assert.equal(
    prepared.request.text,
    'Planning the fix\nReplace the placeholder format\nRun the tests\nThe gate never reopens.\nRoot cause',
  );
  // What the real API returns for that request: one line per line, structure gone.
  const api = '计划修复\n替换占位符格式\n运行测试\n大门永远不会重新打开。\n根本原因';
  assert.equal(
    assembleThoughtTranslation(prepared, api),
    '**计划修复**\n\n- 替换占位符格式\n1. 运行测试\n> 大门永远不会重新打开。\n## 根本原因',
  );
  assert.equal(assembleThoughtTranslation(prepared, '计划修复\n替换占位符格式'), null, 'a lost line is refused, not misaligned');
  const spaced = prepareThoughtRequest('The gate stays shut when a call fails. ');
  assert.equal(assembleThoughtTranslation(spaced, '调用失败时，门保持关闭。'), '调用失败时，门保持关闭。', 'no stray space after 。');
});

await test('paths, identifiers, flags and Chinese runs are masked as {n}', () => {
  const { masked, tokens } = maskThoughtSpans(
    '用户说有问题, so check scripts/thought-translate.mjs, ThoughtTranslator, budget.run() and MAX_SEGMENT_CHARS with --no-cache.',
    { cjk: true },
  );
  for (const kept of ['scripts/thought-translate.mjs', 'ThoughtTranslator', 'budget.run()', 'MAX_SEGMENT_CHARS', '--no-cache', '用户说有问题']) {
    assert.ok(tokens.includes(kept), `${kept} is masked: ${JSON.stringify(tokens)}`);
    assert.ok(!masked.includes(kept), masked);
  }
  assert.ok(!/⟦/.test(masked) && /\{\d+\}/.test(masked), masked);
  // A literal `{3}` in the source must not be confused with a placeholder.
  const literal = maskThoughtSpans('Format it as {3} then {0}.');
  assert.equal(restoreThoughtSpans(literal.masked, literal.tokens), 'Format it as {3} then {0}.');
  // Full-width braces from the API are accepted; an invented index is not.
  const one = maskThoughtSpans('Open src/a/b.ts now.');
  assert.equal(restoreThoughtSpans('现在打开｛0｝。', one.tokens), '现在打开src/a/b.ts。');
  assert.equal(restoreThoughtSpans('现在打开{0}和{1}。', one.tokens), null);
});

await test('a mostly-Chinese thought with a real English clause is translated', () => {
  assert.equal(shouldTranslateThought('用户说思维链翻译有问题, so I should check the segmenter and the glossary first.'), 'en');
  assert.equal(shouldTranslateThought('先看一下 cot.ts 里的 flush 逻辑。'), null, 'a name or two is not a clause');
});

await test('the glossary only carries whole-word terms', () => {
  const discard = prepareThoughtRequest('The handler should discard stale entries before the next frame arrives.');
  assert.ok(!discard.request.glossary.some((term) => term.from === 'card'), 'card inside discard is not a term');
  const terms = prepareThoughtRequest('The hot path calls the sanitizer, and two turns race on the card.').request.glossary.map((t) => t.from);
  for (const term of ['hot path', 'sanitizer', 'two turns', 'card']) assert.ok(terms.includes(term), `${term}: ${terms}`);
});

await test('a pause ships whole sentences and holds a bare fragment back', () => {
  assert.equal(takeThoughtSegment('Actually, the gate', 'idle'), null, 'a short fragment waits for more text');
  const sentence = takeThoughtSegment('The gate stays shut. Then the', 'idle');
  assert.equal(sentence.segment, 'The gate stays shut. ');
  assert.equal(sentence.rest, 'Then the');
  assert.equal(takeThoughtSegment('Actually, the gate', 'force').segment, 'Actually, the gate');
  // While text is arriving, a period at the very end may be `3.` of `3.14`.
  assert.equal(takeThoughtSegment('We measured the median latency over all requests and it came to 3.', 'ready'), null);
  // An unclosed fence is never cut into.
  const fenced = takeThoughtSegment('Here is the patch:\n```ts\nconst a = 1;\n', 'idle');
  assert.equal(fenced.segment, 'Here is the patch:\n');
});

await test('a fragment with no boundary is still shown after the hold limit', async () => {
  const { cot, openApi, calls } = translatedCot(lineWise([['so the turn keeps waiting on the', '所以这一回合一直在等']]), {
    idleMs: 20,
    maxHoldMs: 80,
  });
  cot.appendReasoning('so the turn keeps waiting on the gate');
  await sleep(40);
  assert.equal(calls.length, 0, 'not sent on the first pause');
  await sleep(120);
  assert.equal(calls.length, 1, 'sent once the hold limit passed');
  assert.ok(calls[0].text.endsWith('gate'), 'the whole fragment goes, so no word is translated on its own later');
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.equal(calls.length, 1);
  const text = reasoningText(openApi);
  assert.ok(text.includes('所以这一回合一直在等'), text);
});

await test('segments translate concurrently and still appear in order', async () => {
  const delays = [120, 10, 60];
  const { cot, openApi, calls } = translatedCot((_request, all) => {
    const index = all.length - 1;
    return sleep(delays[index] ?? 0).then(() => `第${index + 1}段中文译文已经完成。`);
  });
  cot.appendReasoning('The first sentence is long enough to be worth sending on its own. ');
  cot.appendReasoning('The second sentence is also long enough to be sent without waiting. ');
  cot.appendReasoning('The third sentence closes the thought and should come out last of all. ');
  await sleep(5);
  assert.equal(calls.length, 3, 'all three are in flight at once');
  const started = Date.now();
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.ok(Date.now() - started < 400, 'bounded by the slowest call, not the sum');
  const text = reasoningText(openApi);
  const at = [1, 2, 3].map((n) => text.indexOf(`第${n}段`));
  assert.ok(at.every((i) => i >= 0) && at[0] < at[1] && at[1] < at[2], text);
});

await test('finish waits a bounded time and shows what is late in English', async () => {
  const { cot, openApi } = translatedCot(() => new Promise(() => {}), { segmentDeadlineMs: 60_000 });
  cot.appendReasoning(REASONING);
  cot.toolStarted({ callId: 't1', name: 'read', args: { file_path: 'src/a.ts' } });
  const started = Date.now();
  const settle = cot.translator.settle.bind(cot.translator);
  cot.translator.settle = () => settle(150);
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.ok(Date.now() - started < 1_000, `finish took ${Date.now() - started} ms`);
  const events = openApi.eventsFor();
  assert.ok(reasoningText(openApi).includes('inspect the gateway'), 'the late span is shown in the original language');
  assert.ok(events.some((event) => event.type === 'TOOL_CALL_START'), 'the parked tool row is released');
});

await test('a slow segment falls back at its deadline without blocking the next', async () => {
  let n = 0;
  const { cot, openApi } = translatedCot(
    () => {
      n += 1;
      return n === 1 ? new Promise(() => {}) : '第二句已经译成了中文，后面的思考不会被前一句卡住。';
    },
    { segmentDeadlineMs: 80 },
  );
  cot.appendReasoning(REASONING);
  cot.appendReasoning('The second sentence should not be held up by the first one at all. ');
  await cot.finish({ outcome: 'success', hasAnswer: true });
  const text = reasoningText(openApi);
  assert.ok(text.indexOf('inspect the gateway') >= 0 && text.indexOf('第二句') > text.indexOf('inspect the gateway'), text);
  assert.equal(thoughtTranslationStatus().reasons.deadline, 1);
});

await test('a repeated span is served from the cache', async () => {
  const { cot, calls } = translatedCot(() => ZH);
  cot.appendReasoning(REASONING);
  await cot.finish({ outcome: 'success', hasAnswer: true });
  const again = new FeishuLiveCot({
    openApi: Object.assign(new RecordingCotOpenApi(), {
      translateText: async (request) => {
        calls.push(request);
        return ZH;
      },
    }),
    chatId: 'oc_translate_2',
    flushMs: 0,
    translateThinking: true,
    log: quietLog,
  });
  again.appendReasoning(REASONING);
  await again.finish({ outcome: 'success', hasAnswer: true });
  assert.equal(calls.length, 1);
  const status = thoughtTranslationStatus();
  assert.equal(status.segments, 2);
  assert.equal(status.translated, 2);
});

await test('FeishuOpenApi posts translate with the channel tenant token', async () => {
  const requests = [];
  const api = new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_test', appSecret: 'sec_test', domain: 'feishu' }),
    log: quietLog,
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: init?.method ?? 'GET', url: String(url), body, authorization: init?.headers?.authorization });
      if (String(url).includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-tok', expire: 7200 }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, msg: 'success', data: { text: '飞书思维链' } }), { status: 200 });
    },
  });
  const text = await api.translateText({
    sourceLanguage: 'en',
    targetLanguage: 'zh',
    text: 'Feishu chain of thought',
    glossary: [{ from: 'Feishu', to: '飞书' }],
  });
  assert.equal(text, '飞书思维链');
  const call = requests.find((item) => item.url.includes('/open-apis/translation/v1/text/translate'));
  assert.equal(call.method, 'POST');
  assert.equal(call.authorization, 'Bearer t-tok');
  assert.deepEqual(call.body, {
    source_language: 'en',
    target_language: 'zh',
    text: 'Feishu chain of thought',
    glossary: [{ from: 'Feishu', to: '飞书' }],
  });
});

finish();
