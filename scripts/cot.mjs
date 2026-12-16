#!/usr/bin/env node
/**
 * Native Feishu `message_cot` test suite (`scripts/cot.mjs`).
 *
 * Verifies:
 *  - `FeishuOpenApi` HTTP wire shapes for `createMessageCot`, `writeMessageCot`, `completeMessageCot`
 *  - IDE-style collapsible thinking (`extractThinkingTitle`, multi-topic heading split, live streaming
 *    typewriter inside collapsible drawers, zero uncollapsed `REASONING_MESSAGE_*` walls)
 *  - Cross-platform fenced Markdown syntax highlighting (`fencedCodeMarkdown`) for `read`, `write`,
 *    `diff`, `bash`, and JSON on both Feishu Mobile and Desktop (including embedded triple-backticks)
 *  - Strict UTF-8 + JSON-escape 4096-byte boundary enforcement (`Buffer.byteLength <= 4096`)
 *  - Zero-hitch streaming answer card finalization (`batchUpdate` `finalizeActions`, no `updateCardFull`)
 *  - Per-turn safety budget protection, empty-CoT recall, fallback, reload adoption, and cascade recall
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { CURSOR_ACP_COMPACT_PRELOAD_CODE } from '../dist/engines/cursor/preload.js';

import {
  COT_TODO_DONE_ICON,
  COT_TODO_RUNNING_FALLBACK_ICON,
  COT_TOOL_ERROR_ICON,
  FeishuLiveCot,
  MAX_EVENT_UTF8_BYTES,
  boundedEventContent,
  cotToolIcon,
  cotToolResultContent,
  cotToolResultVolumes,
  cotToolTitle,
  extractThinkingTitle,
  fencedCodeMarkdown,
  splitTextByJsonByteBudget,
} from '../dist/channels/feishu/bridge/reply/cot.js';
import { contextElement } from '../dist/channels/feishu/cards/stream/context.js';
import { enrichEnvLine, flushEnvPlace, gitPlaceOf, noteToolPlace, workDirOfTool } from '../dist/channels/feishu/bridge/session/env-line.js';
import { headerGlyphs, headerLines } from './lib/card-assert.mjs';
import { formatWorkspacePath } from '../dist/channels/feishu/cards/stream/toolview.js';
import { InboundBridge } from '../dist/channels/feishu/bridge/inbound.js';
import { openLiveCards } from '../dist/channels/feishu/bridge/reply/live.js';
import { turnHandlers } from '../dist/channels/feishu/commands/handlers/turn.js';
import { FeishuOpenApi } from '../dist/channels/feishu/client/open-api/index.js';
import { CODE_CHANGES_ELEMENT_ID } from '../dist/channels/feishu/cards/process/codeblock.js';
import { ANSWER_ELEMENT_ID, PROCESS_ELEMENT_ID, modelTailElements } from '../dist/channels/feishu/cards/stream/index.js';
import { extractAcpToolProgress, extractAcpToolResult, normalizeAcpToolCall } from '../dist/engines/acp/tool-normalizer.js';
import { finish, test } from './lib/runner.mjs';
import { createCotReplies, elementOf, RecordingCardKit, RecordingCotOpenApi, quietLog } from './stream/harness.mjs';

const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

await test('FeishuOpenApi sends exact create, write, and complete message_cot HTTP requests', async () => {
  const requests = [];
  const api = new FeishuOpenApi({
    credentials: () => ({ appId: 'cli_test', appSecret: 'sec_test', domain: 'feishu' }),
    log: quietLog,
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: init?.method ?? 'GET', url: String(url), body });
      if (String(url).includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-tok', expire: 7200 }), { status: 200 });
      }
      if (init?.method === 'POST' && String(url).includes('/im/v1/message_cot?')) {
        return new Response(JSON.stringify({ code: 0, data: { cot_id: '7701', message_id: 'om_cot_1' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {}, msg: 'success' }), { status: 200 });
    },
  });

  const handle = await api.createMessageCot('oc_chat_1', { replyTo: 'om_user_1', inThread: true });
  assert.deepEqual(handle, { cotId: '7701', messageId: 'om_cot_1' });
  await api.writeMessageCot({
    cotId: handle.cotId,
    messageId: handle.messageId,
    events: [{ event_type: 'RUN_STARTED', content: '{"runId":"r1"}', timestamp: '1700000000001' }],
  });
  await api.completeMessageCot({ cotId: handle.cotId, messageId: handle.messageId, reason: 'done' });

  const cotReqs = requests.filter((r) => r.url.includes('message_cot'));
  assert.equal(cotReqs.length, 3);
  assert.equal(cotReqs[0].method, 'POST');
  assert.ok(cotReqs[0].url.endsWith('/open-apis/im/v1/message_cot?receive_id_type=chat_id'));
  assert.deepEqual(cotReqs[0].body, {
    receive_id: 'oc_chat_1',
    origin_message_id: 'om_user_1',
    reply_in_thread: true,
    cot_hidden: false,
    enable_badge: false,
    update_feed_rank: false,
  });
  assert.equal(cotReqs[1].method, 'PUT');
  assert.equal(cotReqs[1].body.cot_id, '7701');
  assert.equal(cotReqs[1].body.message_id, 'om_cot_1');
  assert.equal(cotReqs[1].body.events.length, 1);
  assert.equal(cotReqs[2].method, 'POST');
  assert.ok(cotReqs[2].url.includes('/open-apis/im/v1/message_cot/complete/7701?message_id=om_cot_1&reason=done'));
});

await test('Phase-grouped thinking streams incremental REASONING_MESSAGE_* blocks, splits multi-topic monologues, and nests tool groups', async () => {
  // 1. Smart title extraction skips generic meta-headers and preserves inline code
  assert.equal(
    extractThinkingTitle('Thinking Process:\n\n1. **Analyze the Request:**\n   * Check `docs/feishu-message-cot.md` structure.'),
    'Check `docs/feishu-message-cot.md` structure',
  );
  assert.equal(
    extractThinkingTitle('### 梳理代码块高亮与流式节拍\n需要先核查移动端 mdbox 渲染逻辑。'),
    '梳理代码块高亮与流式节拍',
  );

  // 2. Thinking streams directly OUTSIDE tool groups via REASONING_MESSAGE_* without 2-line chopping or fake thinking_detail pseudo-tools
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_ide', flushMs: 0 });
  const sec1 = '### 第一阶段：排查日志与卡片状态\n' + '详细检查网关运行日志与事件顺序，确认每一帧状态变化。'.repeat(24) + '[PHASE1_TAIL]';
  const sec2 = '\n### 第二阶段：升级全端代码块高亮\n' + '统一采用围栏 Markdown 代码块以同时激活移动端与桌面端高亮。'.repeat(16) + '[PHASE2_TAIL]';
  cot.appendReasoning(sec1);
  cot.toolStarted({ callId: 't_read_1', name: 'read', args: { file_path: 'src/a.ts' } });
  cot.toolFinished({ callId: 't_read_1', name: 'read', args: { file_path: 'src/a.ts' }, summary: '读取 10 行' });
  cot.appendReasoning(sec2, true);
  cot.toolStarted({ callId: 't_edit_1', name: 'edit', args: { file_path: 'src/a.ts' } });
  cot.toolFinished({ callId: 't_edit_1', name: 'edit', args: { file_path: 'src/a.ts' }, summary: '+1 -1' });
  await cot.finish({ outcome: 'success', elapsedMs: 3600, hasAnswer: true });

  const events = openApi.eventsFor();
  assert.equal(
    events.filter((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallName === 'thinking_detail').length,
    0,
    'zero fake thinking_detail pseudo-tools polluting tool_call_group',
  );
  const thinkStarts = events.filter((e) => e.type === 'REASONING_MESSAGE_START');
  const thinkIds = thinkStarts.map((e) => e.content.messageId);
  assert.deepEqual(thinkIds, ['think-1', 'think-2'], 'thoughts form clean REASONING_MESSAGE_* blocks outside tools');
  const thinkBody1 = events
    .filter((e) => e.type === 'REASONING_MESSAGE_CONTENT' && e.content.messageId === 'think-1')
    .map((e) => e.content.delta)
    .join('');
  const thinkBody2 = events
    .filter((e) => e.type === 'REASONING_MESSAGE_CONTENT' && e.content.messageId === 'think-2')
    .map((e) => e.content.delta)
    .join('');
  assert.ok(thinkBody1.includes('第一阶段：排查日志与卡片状态') && thinkBody1.includes('[PHASE1_TAIL]'), 'full phase 1 thought displayed cleanly outside tools');
  assert.ok(thinkBody2.includes('第二阶段：升级全端代码块高亮') && thinkBody2.includes('[PHASE2_TAIL]'), 'full phase 2 thought displayed cleanly outside tools');

  const terminal = events.at(-1);
  assert.equal(terminal.type, 'RUN_FINISHED');
  assert.ok(
    terminal.content.input.statusText.done.zh_cn.startsWith('已思考 2 段 · 2 次工具调用'),
    'CoT header uses clean emoji-free Chinese summary on completion',
  );
  assert.ok(
    !/[\u{2705}\u{274C}\u{23F9}\u{26A0}]/u.test(terminal.content.input.statusText.done.zh_cn),
    'no emojis in CoT header',
  );
});

await test('UTF-8 byte budgeter enforces <= 4096 UTF-8 bytes even on pure Chinese, quotes, newlines, and emojis', async () => {
  const cjkHeavy = Array.from(
    { length: 160 },
    (_, i) => `第 ${i + 1} 行「深度中文思维链测试」🚀：验证 UTF-8 三字节汉字与转义引号 "key": "value" 绝不触发 10001 超长报错！`,
  ).join('\n');

  const chunks = splitTextByJsonByteBudget(cjkHeavy, 3620);
  assert.equal(chunks.join(''), cjkHeavy, 'splitTextByJsonByteBudget is 100% lossless');

  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_utf8', flushMs: 0 });
  cot.appendReasoning(cjkHeavy);
  cot.appendIntermediateText(cjkHeavy);
  await cot.finish({ outcome: 'success', elapsedMs: 2500, hasAnswer: true });

  for (const write of openApi.writes) {
    assert.ok(write.events.length <= 50, `batch count <= 50 (saw ${write.events.length})`);
    for (const rawEv of write.events) {
      const utf8Bytes = Buffer.byteLength(rawEv.content, 'utf8');
      assert.ok(
        utf8Bytes <= MAX_EVENT_UTF8_BYTES,
        `every serialized CoT event must be <= 4096 UTF-8 bytes (saw ${utf8Bytes} bytes for ${rawEv.event_type})`,
      );
    }
  }

  const oversized = boundedEventContent({
    messageId: 'm1',
    toolCallId: 'tc1',
    content: { type: 'text', text: '汉字输出测试\n'.repeat(500) },
  });
  assert.ok(Buffer.byteLength(oversized, 'utf8') <= MAX_EVENT_UTF8_BYTES);

  const events = openApi.eventsFor();
  const thinkFull = events
    .filter((e) => e.type === 'REASONING_MESSAGE_CONTENT' && e.content.messageId === 'think-1')
    .map((e) => e.content.delta)
    .join('');
  assert.equal(thinkFull, cjkHeavy, 'multi-frame CJK REASONING_MESSAGE_CONTENT concatenates 100% losslessly outside tools');
  const noteFull = events
    .filter((e) => e.type === 'REASONING_MESSAGE_CONTENT' && e.content.messageId === 'note-1')
    .map((e) => e.content.delta)
    .join('');
  assert.equal(noteFull, cjkHeavy, 'multi-frame CJK intermediate note concatenates 100% losslessly outside tools');
});

await test('multi-volume terminal execution, multi-file diffs, and nested subagent CoT preserve full outputs without truncation', async () => {
  const acpFailedBash = extractAcpToolResult({
    status: 'failed',
    rawOutput: {
      stdout: 'Running test suite...\n  ok 1 - auth\n  not ok 2 - cot byte limit',
      stderr: 'AssertionError: expected 5200 <= 4096\n    at scripts/cot.mjs:92:12',
      exitCode: 1,
    },
  });
  assert.equal(acpFailedBash.isError, true);
  assert.ok(acpFailedBash.text.includes('not ok 2 - cot byte limit'), 'stdout is preserved alongside stderr');
  assert.ok(acpFailedBash.text.includes('AssertionError: expected 5200 <= 4096'), 'stderr is preserved');
  assert.ok(acpFailedBash.text.includes('[exit code: 1]'), 'exit code is appended');

  const longTerminalLines = Array.from(
    { length: 220 },
    (_, i) => `[step ${String(i + 1).padStart(3, '0')}] compiling module src/feature_${i + 1}.ts -> dist/feature_${i + 1}.js (ok)`,
  ).join('\n');
  const wrappedConsole = `\`\`\`console\n${longTerminalLines}\n\`\`\``;

  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_vols', flushMs: 0 });
  cot.toolStarted({
    callId: 'bash_1',
    name: 'bash',
    args: { description: '全量构建与检查', command: 'npm run build && npm test' },
  });
  cot.toolFinished({
    callId: 'bash_1',
    name: 'bash',
    args: { description: '全量构建与检查', command: 'npm run build && npm test' },
    rawResult: wrappedConsole,
  });

  const normMulti = normalizeAcpToolCall({
    toolCallId: 'patch_1',
    name: 'apply_patch',
    content: [
      {
        type: 'diff',
        path: 'src/a.ts',
        oldText: Array.from({ length: 70 }, (_, i) => `const oldA_${i} = ${i};`).join('\n'),
        newText: Array.from({ length: 70 }, (_, i) => `const newA_${i} = ${i * 2};`).join('\n'),
      },
      {
        type: 'diff',
        path: 'src/b.ts',
        oldText: 'alpha_before_line',
        newText: 'omega_after_line',
      },
    ],
  });
  cot.toolStarted({ callId: 'patch_1', name: normMulti.name, args: normMulti.args });
  cot.toolFinished({ callId: 'patch_1', name: normMulti.name, args: normMulti.args, summary: '已修改 2 个文件' });

  const normSub = normalizeAcpToolCall({
    toolCallId: 'sub_1',
    name: 'spawn_agent',
    rawInput: {
      description: '排查所有引擎终端流',
      subagent_type: 'explore',
      prompt: '检查 Cursor、Codex、Claude、DSH、Kiro 五个引擎的终端输出与子任务字段。',
    },
  });
  assert.equal(normSub.name, 'subagent');
  cot.toolStarted({ callId: 'sub_1', name: normSub.name, args: normSub.args });
  const subReport = Array.from(
    { length: 90 },
    (_, i) => `- **发现 ${i + 1}**：引擎子代理报告段落，包含 \`code_${i}\` 与详细调用链路说明。`,
  ).join('\n');
  cot.toolFinished({ callId: 'sub_1', name: normSub.name, args: normSub.args, rawResult: subReport });

  await cot.finish({ outcome: 'success', elapsedMs: 4100, hasAnswer: true });

  for (const w of openApi.writes) {
    for (const ev of w.events) {
      assert.ok(Buffer.byteLength(ev.content, 'utf8') <= MAX_EVENT_UTF8_BYTES);
    }
  }

  const events = openApi.eventsFor();
  assert.equal(
    events.filter((e) => e.type === 'TOOL_CALL_START' && String(e.content.toolCallId).includes('-v')).length,
    0,
    'zero `↳ 续 (2/N)` continuation fragments inside tool group: 1 tool = strictly 1 expandable row',
  );
  const bashResults = events.filter(
    (e) => e.type === 'TOOL_CALL_RESULT' && String(e.content.toolCallId) === 'bash_1' && !e.content.messageId.startsWith('preview-'),
  );
  assert.equal(bashResults.length, 1, '1 tool emits exactly 1 final expandable drawer');
  assert.equal(bashResults[0].content.content.type, 'code', 'terminal output is a native code block');
  assert.equal(bashResults[0].content.content.language, 'bash');
  const finalBash = bashResults[0].content.content.code;
  assert.ok(!finalBash.includes('```console'), 'outer console fence was cleanly stripped');
  assert.ok(finalBash.includes('# … 共 '), 'uses language-native `#` comment for bash elision line');
  assert.ok(
    finalBash.includes('[step 001]') && finalBash.includes('[step 220]'),
    'single 3.6KB drawer preserves both head ([step 001]) and tail ([step 220]) cleanly',
  );

  const patchEvents = events.filter(
    (e) => e.type === 'TOOL_CALL_RESULT' && String(e.content.toolCallId).startsWith('patch_1') && !e.content.messageId.startsWith('preview-'),
  );
  assert.equal(patchEvents.length, 1);
  assert.ok(Array.isArray(patchEvents[0].content.content), 'multi-file edit drawer starts with file capsule list + diff');
  assert.equal(patchEvents[0].content.content[0].type, 'list');
  assert.equal(patchEvents[0].content.content[0].items.length, 2);
  assert.equal(patchEvents[0].content.content[1].type, 'code');
  assert.equal(patchEvents[0].content.content[1].language, 'diff');
  const diffResults = patchEvents[0].content.content[1].code;
  assert.ok(diffResults.includes('--- a/src/a.ts'), 'diff header preserved');
  assert.ok(diffResults.includes('+omega_after_line'), 'tail diff preserved');

  const subResults = events
    .filter((e) => e.type === 'TOOL_CALL_RESULT' && String(e.content.toolCallId).startsWith('sub_1') && !e.content.messageId.startsWith('preview-'))
    .map((e) => e.content.content.text)
    .join('\n');
  assert.ok(subResults.includes('子任务') && subResults.includes('发现 1') && subResults.includes('发现 90'));

  const runFinished = events.at(-1);
  assert.equal(runFinished.type, 'RUN_FINISHED');
  assert.ok(
    runFinished.content.input.statusText.done.zh_cn.includes('3 次工具调用'),
    `toolCount counts 3 real tools rather than continuation parts: ${runFinished.content.input.statusText.done.zh_cn}`,
  );
});

await test('fencedCodeMarkdown, Read line-number stripping, and Write real-language highlighting work across Mobile & Desktop', () => {
  // Embedded triple backticks escalate outer fence to 4 backticks cleanly
  const mdWithCode = '# Doc\n```ts\nconst a = 1;\n```';
  const fenced = fencedCodeMarkdown(mdWithCode, 'markdown');
  assert.ok(fenced.startsWith('````markdown\n') && fenced.endsWith('\n````'));

  // Claude/Cursor Read prefixes (`... 120 lines not shown ...`, `1→`, `1|`) are stripped cleanly
  const readRes = cotToolResultContent(
    'read',
    { path: 'src/app.py (121 - 150)' },
    '... 120 lines not shown ...\n   121→def hello():\n   122→    return 42',
    '读取 2 行',
  );
  assert.equal(readRes.type, 'code');
  assert.equal(readRes.language, 'python');
  assert.equal(readRes.code, 'def hello():\n    return 42');

  // Pure Write highlights in the file's real language (`typescript`), whereas Edit highlights as `diff`
  const writeRes = cotToolResultContent('write', { file_path: 'src/new.ts', contents: 'const x: number = 1;' }, 'ok');
  assert.equal(writeRes.type, 'code');
  assert.equal(writeRes.language, 'typescript');
  assert.equal(writeRes.code, 'const x: number = 1;');

  const editArgs = {
    file_path: 'src/index.ts',
    old_string: 'const legacy = true;',
    new_string: 'const cot = true;\nconst clean = true;',
  };
  assert.equal(cotToolIcon('edit'), 'edit');
  const editTitle = cotToolTitle('edit', editArgs);
  assert.ok(editTitle.includes('修改文件') && editTitle.includes('`src/index.ts`') && editTitle.includes('(+2 -1)'));
  const diffRes = cotToolResultContent('edit', editArgs, 'updated', undefined, false);
  assert.equal(diffRes.type, 'code');
  assert.equal(diffRes.language, 'diff');
  assert.ok(diffRes.code.includes('-const legacy = true;'));

  // Glob & Web search capsules
  const globRes = cotToolResultContent('glob', { glob_pattern: '*.ts' }, 'src/a.ts\nsrc/b.ts\nsrc/sub/', '共 3 项');
  assert.equal(globRes.type, 'list');
  assert.equal(globRes.items[2].icon, 'folder_outlined');

  const webRes = cotToolResultVolumes(
    'web_search',
    { search_term: 'AG-UI' },
    'Found results:\n- [AG-UI Protocol](https://docs.ag-ui.com/events)\n- [Feishu Open](https://open.feishu.cn/document)',
  )[0];
  assert.ok(Array.isArray(webRes) && webRes.length === 2);
  assert.equal(webRes[0].type, 'list');
  assert.equal(webRes[0].items[0].link, 'https://docs.ag-ui.com/events');
});

await test('streaming CoT answer card finalizes via zero-hitch batchUpdate without full-card rewrite', async () => {
  const { replies, cardkit } = createCotReplies();
  replies.workspaces = { async describe() { return { workspace: 'repo', title: '会话标题' }; } };
  replies.noteTrigger('oc_smooth', { chatId: 'oc_smooth', messageId: 'om_u_smooth', chatType: 'group', text: '详细讲讲' });
  replies.ensure({ conversationKey: 'oc_smooth', sessionId: 's_smooth' });
  replies.appendReasoning('oc_smooth', '### 分析问题结构\n先梳理核心脉络再开始流式输出正文。');
  await settle();

  const streamingAnswer = '这是一段超过百字阈值的流式正文内容，用于验证当正文卡片在流式期间提前打开后，收尾阶段走增量 batchUpdate 平滑收拢而非整卡重置闪屏。'.repeat(3);
  replies.appendText('oc_smooth', streamingAnswer, { streaming: true });
  await settle();
  assert.equal(cardkit.created.length, 1, 'answer card opened live during streaming');
  assert.equal(cardkit.fullUpdates.length, 0, 'no full-card update during streaming');

  replies.finalize('oc_smooth', { reason: 'completed' });
  await settle();
  assert.equal(cardkit.fullUpdates.length, 0, 'zero jarring updateCardFull on terminal CoT-backed answer card');
  assert.ok(cardkit.settings.some((s) => s.streaming === false), 'streaming mode closed cleanly after typewriter settled');
});

await test('per-turn safety budget sheds runaway flood gracefully and always delivers RUN_FINISHED', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({
    openApi,
    chatId: 'oc_budget',
    flushMs: 0,
    maxTurnBytes: 80 * 1024,
    maxTurnEvents: 45,
  });

  for (let i = 0; i < 60; i += 1) {
    cot.appendReasoning(`### 第 ${i} 轮推理\n` + '测试预算水位保护机制。'.repeat(120) + '\n', true);
  }
  const done = await cot.finish({ outcome: 'success', elapsedMs: 9000, hasAnswer: true });
  assert.equal(done.delivered, true);

  const events = openApi.eventsFor();
  assert.ok(
    events.some((e) => e.type === 'ACTIVITY_SNAPSHOT' && e.content.activityType === '思维链体积保护'),
    'budget watermark notice was emitted once',
  );
  assert.equal(events.at(-1).type, 'RUN_FINISHED', 'reserved headroom guaranteed RUN_FINISHED landed cleanly');
  assert.equal(openApi.completed.length, 1, 'completeMessageCot still settled cleanly');
});

await test('direct trivial answer with zero CoT content recalls empty CoT placeholder cleanly', async () => {
  const trailEvents = [];
  const { replies, cardkit, openApi } = createCotReplies(
    {},
    {
      trail: {
        record() {},
        recordAlways(event, data) {
          trailEvents.push({ event, ...data });
        },
        recordFailure() {},
      },
    },
  );
  replies.noteTrigger('oc_1', { chatId: 'oc_1', messageId: 'om_u1', chatType: 'p2p', text: '你好' });
  replies.ensure({ conversationKey: 'oc_1', sessionId: 's1' });
  await settle();
  replies.appendText('oc_1', '你好！有什么可以帮你？', { streaming: true });
  replies.finalize('oc_1', { reason: 'completed' });
  await settle();

  const cotEvents = openApi.eventsFor();
  assert.equal(
    cotEvents.some((e) => e.type === 'RUN_STARTED' && JSON.stringify(e.content).includes('正在整理回复')),
    false,
    'empty CoT placeholder never pushes transient 正在整理回复…',
  );
  assert.equal(cotEvents.at(-1)?.type, 'RUN_FINISHED', 'empty CoT writes RUN_FINISHED before recall');
  assert.equal(openApi.completed.length, 1, 'empty CoT calls completeMessageCot to seal COT_STATUS_DONE before recall');
  assert.deepEqual(openApi.deleted, ['om_cot_1'], 'empty CoT placeholder was recalled');
  assert.ok(
    trailEvents.some((e) => e.event === 'cot.completed' && e.recalled === true),
    'cot.completed audit trail is still recorded for recalled empty CoT',
  );
  assert.equal(cardkit.created.length, 1, 'pure answer card was sent');
  const card = cardkit.cardFor();
  assert.equal(elementOf(card, ANSWER_ELEMENT_ID)?.content, '你好！有什么可以帮你？');
  assert.equal(elementOf(card, PROCESS_ELEMENT_ID), undefined);
});

await test('createMessageCot failure degrades seamlessly to streaming reply card without losing the answer', async () => {
  const openApi = new RecordingCotOpenApi();
  openApi.fail.create = 'cot endpoint unavailable';
  const { replies, cardkit } = createCotReplies({}, { openApi });
  replies.ensure({ conversationKey: 'oc_2', sessionId: 's2' });
  replies.appendText('oc_2', '降级后依然正常送达的正文。', { streaming: true });
  await settle();

  assert.equal(cardkit.created.length, 1, 'fallback reply card opened automatically');
  replies.finalize('oc_2', { reason: 'completed' });
  await settle();
  assert.equal(elementOf(cardkit.cardFor(), ANSWER_ELEMENT_ID)?.content, '降级后依然正常送达的正文。');
});

await test('in-flight CoT handle survives live-cards.json reload and participates in cascade recall', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-cot-live-'));
  try {
    const live1 = await openLiveCards({ dir, log: quietLog });
    const api1 = new RecordingCotOpenApi();
    const { replies: r1 } = createCotReplies({}, { openApi: api1, live: live1 });
    r1.noteTrigger('oc_reload', { chatId: 'oc_reload', messageId: 'om_user_r', chatType: 'group', text: '长任务' });
    r1.ensure({ conversationKey: 'oc_reload', sessionId: 'sess_r' });
    r1.appendReasoning('oc_reload', '第一阶段思考…');
    await settle();
    await live1.dispose();

    const live2 = await openLiveCards({ dir, log: quietLog });
    const loaded = live2.load();
    assert.equal(loaded.length, 1, 'CoT-only live state was persisted even before answer card opened');
    assert.equal(loaded[0].cotId, 'cot_1');
    assert.equal(loaded[0].cotMessageId, 'om_cot_1');

    const api2 = new RecordingCotOpenApi();
    const cardkit2 = new RecordingCardKit();
    const { replies: r2 } = createCotReplies({}, { openApi: api2, cardkit: cardkit2, live: live2 });
    assert.equal(r2.adopt(loaded), 1);
    r2.appendReasoning('oc_reload', '重启后继续思考并展开详细排查分析过程，确保折叠抽屉能收到流式更新！');
    await settle();
    assert.equal(api2.created.length, 0, 'did not open a duplicate CoT message after reload');
    assert.ok(
      api2
        .eventsFor('cot_1')
        .some((e) => e.type === 'REASONING_MESSAGE_CONTENT' && String(e.content.delta ?? '').includes('重启后继续思考')),
    );

    const recalledIds = r2.abortAndDiscard('oc_reload');
    assert.ok(recalledIds.includes('om_cot_1'), 'cascade recall collects the native CoT messageId');
    await live2.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('answer card preserves code_changes outline box while CoT holds detailed diffs, and mobile tail stays compact', async () => {
  const { replies, cardkit, openApi } = createCotReplies();
  replies.noteTrigger('oc_outline', { chatId: 'oc_outline', messageId: 'om_u_out', chatType: 'group', text: '重构模块' });
  replies.ensure({ conversationKey: 'oc_outline', sessionId: 's_outline', cwd: '/repo' });
  replies.toolStarted('oc_outline', {
    callId: 'edit_1',
    name: 'edit',
    args: {
      path: '/repo/src/service.ts',
      old_string: 'const legacy = true;\n',
      new_string: 'const modern = true;\nexport const ready = 1;\n',
    },
  });
  replies.toolFinished('oc_outline', {
    callId: 'edit_1',
    name: 'edit',
    args: {
      path: '/repo/src/service.ts',
      old_string: 'const legacy = true;\n',
      new_string: 'const modern = true;\nexport const ready = 1;\n',
    },
    summary: '+2 -1',
    durationMs: 1_800,
  });
  replies.setChanges('oc_outline', {
    totalFiles: 1,
    totalAdded: 2,
    totalDeleted: 1,
    files: [{ path: '/repo/src/service.ts', added: 2, deleted: 1 }],
  });
  replies.appendText('oc_outline', '已完成重构，详见上方过程与下方改动大纲。', { streaming: true });
  const outlineState = replies.active.get('oc_outline');
  replies.finalize('oc_outline', { reason: 'completed' });
  // The terminal write waits (bounded) for the placement probes this turn's tools kicked; await
  // the actual finish rather than a fixed sleep that races the git spawns on a non-repo cwd.
  await outlineState?.finishPromise;
  await settle();

  const card = cardkit.cardFor();
  assert.ok(elementOf(card, CODE_CHANGES_ELEMENT_ID), 'code_changes outline box MUST remain on the answer card');
  assert.equal(elementOf(card, PROCESS_ELEMENT_ID), undefined, 'no legacy process panel on answer card');

  const cotEvents = openApi.eventsFor();
  assert.ok(
    cotEvents.some((e) => e.type === 'TOOL_CALL_RESULT' && e.content?.content?.type === 'code' && e.content?.content?.language === 'diff'),
    'detailed syntax-highlighted diff lives inside native CoT',
  );

  // Mobile vs desktop model tail compactness
  const desktopTail = JSON.stringify(
    modelTailElements({
      model: 'anthropic/claude-opus-4-6-20250514',
      reasoningEffort: 'high',
      meta: '上下文 45%',
      clientType: 'desktop',
    }),
  );
  const mobileTail = JSON.stringify(
    modelTailElements({
      model: 'anthropic/claude-opus-4-6-20250514',
      reasoningEffort: 'high',
      meta: 'Ctx 45%',
      clientType: 'mobile',
    }),
  );
  assert.ok(desktopTail.includes('claude-opus-4-6-20250514 · 思考: 高 · 上下文 45%'));
  assert.ok(mobileTail.includes('opus-4-6 · 高 · Ctx 45%'), 'mobile drops the vendor prefix and date suffix; the context abbreviation comes from replyStatsLine');
});

await test('quoting a native CoT bubble recovers turn context, maps /pin to answer card, and filters Completed fallback', async () => {
  const { replies, cardkit } = createCotReplies();
  replies.noteTrigger('oc_q', { chatId: 'oc_q', messageId: 'om_uq', chatType: 'group', text: '排查问题' });
  replies.ensure({ conversationKey: 'oc_q', sessionId: 's_q' });
  replies.appendReasoning('oc_q', '### 定位根因\n发现 `token` 缓存未刷新导致鉴权失效。');
  await settle();
  replies.appendText('oc_q', '根因是 `token` 缓存未刷新，已修复。', { streaming: true });
  replies.finalize('oc_q', { reason: 'completed' });
  await settle();

  const answerCardMsgId = cardkit.sent[0].messageId;
  const recovered = replies.answerForMessage('om_cot_1');
  assert.ok(recovered?.includes('token'), 'quoting om_cot_1 recovers the turn answer/thinking context');
  assert.equal(replies.cardMessageForCot('om_cot_1'), answerCardMsgId, '/pin maps CoT quote to its paired answer card');

  const inbound = new InboundBridge({
    router: {},
    replies,
    commands: {},
    openApi: {
      async getMessage(id) {
        if (id === 'om_old_cot') return { msgType: 'post', text: 'Completed' };
        return undefined;
      },
    },
    log: quietLog,
  });
  const liveQuote = await inbound.quotedContext({ replyToMessageId: 'om_cot_1' });
  assert.ok(liveQuote.includes('根因是 `token` 缓存未刷新'), 'live CoT quote injects real turn content');
  // Before any answer, a quoted CoT bubble yields the reasoning, labelled so it is not read as a conclusion.
  replies.noteTrigger('oc_q2', { chatId: 'oc_q2', messageId: 'om_uq2', chatType: 'group', text: '还在想' });
  replies.ensure({ conversationKey: 'oc_q2', sessionId: 's_q2' });
  replies.appendReasoning('oc_q2', '先比较两种迁移方案的回滚成本。');
  await settle();
  const thinkingCotId = [...replies.active.values()].find((st) => st.conversationKey === 'oc_q2')?.cotMessageId;
  assert.ok(thinkingCotId, 'the turn opened a CoT bubble');
  const thinkingQuote = replies.answerForMessage(thinkingCotId);
  assert.ok(thinkingQuote.startsWith('（以下是思考过程，尚未得出结论）'), 'reasoning is labelled');
  assert.ok(thinkingQuote.includes('回滚成本'));
  replies.finalize('oc_q2', { reason: 'completed' });
  await settle();
  const staleQuote = await inbound.quotedContext({ replyToMessageId: 'om_old_cot' });
  assert.equal(staleQuote, '（被引用的是一条历史思考过程消息）', 'post-restart Completed fallback never leaks raw Completed');

  // Verify quoting a bot reply card OR CoT message survives a full gateway hot-reload via live-cards.json turns persistence!
  const reloadDir = mkdtempSync(join(tmpdir(), 'feishu-quote-reload-'));
  try {
    const liveBefore = await openLiveCards({ dir: reloadDir, log: quietLog });
    const { replies: rBefore, cardkit: ckBefore } = createCotReplies({}, { live: liveBefore });
    rBefore.noteTrigger('oc_persist_q', { chatId: 'oc_persist_q', messageId: 'om_u_pq', chatType: 'group', text: '测试重启后引用' });
    rBefore.ensure({ conversationKey: 'oc_persist_q', sessionId: 's_pq' });
    rBefore.appendReasoning('oc_persist_q', '分析重启持久化机制…');
    await settle();
    rBefore.appendText('oc_persist_q', '这是热重启前发送的卡片真实结论内容。', { streaming: true });
    rBefore.finalize('oc_persist_q', { reason: 'completed' });
    await settle();
    const persistedCardMsgId = ckBefore.sent[0].messageId;
    await liveBefore.dispose();

    const liveAfter = await openLiveCards({ dir: reloadDir, log: quietLog });
    const { replies: rAfter } = createCotReplies({}, { live: liveAfter });
    assert.equal(
      rAfter.answerForMessage(persistedCardMsgId),
      '这是热重启前发送的卡片真实结论内容。',
      'quoting a bot answer card AFTER gateway hot-reload recovers exact answer text from persisted turnHistory!',
    );
    assert.equal(
      rAfter.answerForMessage('om_cot_1'),
      '这是热重启前发送的卡片真实结论内容。',
      'quoting a CoT bubble AFTER gateway hot-reload also recovers exact answer text!',
    );
    await liveAfter.dispose();
  } finally {
    rmSync(reloadDir, { recursive: true, force: true });
  }
});

await test('HITL question seals pre-question prose above question card, syncs CoT top bar, and opens final answer below', async () => {
  const { replies, cardkit, openApi } = createCotReplies();
  replies.noteTrigger('oc_hitl', { chatId: 'oc_hitl', messageId: 'om_u_hitl', chatType: 'group', text: '帮我部署' });
  replies.ensure({ conversationKey: 'oc_hitl', sessionId: 's_hitl', cwd: '/repo' });
  replies.appendReasoning('oc_hitl', '先检查部署环境配置…');
  await settle();
  replies.appendText('oc_hitl', '我检查了配置，需要确认目标环境后再继续执行：', { streaming: true });

  replies.preserveAnswerBeforeQuestion('oc_hitl');
  const sealed = await replies.sealCardBeforeHitl('oc_hitl');
  assert.equal(sealed, true, 'pre-question prose sealed into static card BEFORE question card is sent');
  assert.equal(cardkit.created.length, 1, 'Card #1 (pre-question explanation) created above question card');
  assert.ok(elementOf(cardkit.cardFor('card_1'), ANSWER_ELEMENT_ID)?.content.includes('需要确认目标环境'));

  replies.noteInteraction('oc_hitl', { id: 'q_env', kind: 'question', title: '选择部署环境', status: 'waiting' });
  await settle();
  replies.noteInteraction('oc_hitl', {
    id: 'q_env',
    kind: 'question',
    title: '选择部署环境',
    summary: 'staging',
    status: 'answered',
  });
  await settle();

  const cotEvents = openApi.eventsFor();
  const hitlStarts = cotEvents.filter((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'hitl-q_env');
  assert.equal(hitlStarts.length, 2, 'HITL round emitted waiting then answered in-place on same toolCallId');
  assert.ok(hitlStarts[0].content.title.includes('等待你的确认 · 选择部署环境'));
  assert.ok(hitlStarts[1].content.title.includes('已确认 · 选择部署环境'));
  assert.equal(hitlStarts[1].content.icon, COT_TODO_DONE_ICON, 'answered HITL round upgrades icon to done');
  assert.ok(
    cotEvents.some((e) => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'hitl-q_env'),
    'answered HITL round emits TOOL_CALL_RESULT so Feishu closes the drawer cleanly',
  );
  assert.ok(
    cotEvents.some(
      (e) =>
        e.type === 'RUN_STARTED' &&
        e.content.input?.statusText?.thinking?.zh_cn === '等待你的确认 · 选择部署环境',
    ),
    'HITL waiting round updates CoT top-bar statusText to 等待你的确认',
  );

  // After user answers the question card, final answer + code_changes opens as Card #2 BELOW the question card!
  replies.setChanges('oc_hitl', {
    totalFiles: 1,
    totalAdded: 4,
    totalDeleted: 0,
    files: [{ path: '/repo/deploy.yaml', added: 4, deleted: 0 }],
  });
  replies.appendText('oc_hitl', '已按 `staging` 环境完成部署配置更新。', { streaming: true });
  replies.finalize('oc_hitl', { reason: 'completed' });
  await settle();

  assert.equal(cardkit.created.length, 2, 'Card #2 opened below question card for final answer + code_changes');
  const finalCard = cardkit.cardFor('card_2');
  assert.ok(elementOf(finalCard, ANSWER_ELEMENT_ID)?.content.includes('staging'));
  assert.ok(elementOf(finalCard, CODE_CHANGES_ELEMENT_ID), 'final card below question retains code_changes outline');
});

await test('native CoT /stop converges silently in-place without spamming redundant confirmation card', async () => {
  const { replies, openApi } = createCotReplies();
  replies.noteTrigger('oc_stop', { chatId: 'oc_stop', messageId: 'om_u_stop', chatType: 'p2p', text: '跑个长任务' });
  replies.ensure({ conversationKey: 'oc_stop', sessionId: 's_stop' });
  replies.appendReasoning('oc_stop', '正在深入分析大规模日志…');
  await settle();

  let cancelled = false;
  const cmdCtx = Object.create(turnHandlers);
  Object.assign(cmdCtx, {
    boundSession(key) { return key === 'oc_stop' ? 's_stop' : 's_idle'; },
    router: {
      controller: {
        async cancel() { cancelled = true; },
      },
    },
    replies,
    log: quietLog,
  });

  const res = await cmdCtx.doStop('oc_stop');
  assert.equal(cancelled, true);
  assert.deepEqual(res, { __silentHandled: true }, 'active CoT /stop returns silent sentinel instead of green card');
  await settle();
  assert.ok(
    openApi
      .eventsFor()
      .some((e) => e.type === 'RUN_STARTED' && e.content.input?.statusText?.thinking?.zh_cn === '正在停止…'),
    'CoT top bar immediately shows 正在停止… via RUN_STARTED without injecting a fake tool row',
  );
  assert.equal(
    openApi.eventsFor().some((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'cot-stopping'),
    false,
    'no unclosed fake cot-stopping tool row is left inside the tool group',
  );

  // Without active CoT, /stop still returns the explicit confirmation card
  const idleRes = await cmdCtx.doStop('oc_idle');
  assert.ok(!idleRes.__silentHandled, 'non-CoT /stop still returns explicit feedback card');
});

await test('deferred CoT card in topic thread opens answer card BEFORE sending inline local image anchored to card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-cot-img-'));
  try {
    const imgPath = join(dir, 'chart.png');
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const timeline = [];
    const cardkit = new RecordingCardKit();
    const origOpen = cardkit.open.bind(cardkit);
    cardkit.open = async (...args) => {
      const handle = await origOpen(...args);
      timeline.push({ kind: 'card', messageId: handle.messageId });
      return handle;
    };
    const { replies } = createCotReplies({}, { cardkit });
    replies.artifacts = {
      async sendPath(chatId, file, opts) {
        timeline.push({ kind: 'image', chatId, name: file.name, replyTo: opts.replyTo, inThread: opts.inThread });
        return { ok: true, messageId: 'om_img_1' };
      },
    };

    const convKey = 'oc_topic:omt_99';
    replies.noteTrigger(convKey, {
      chatId: 'oc_topic',
      messageId: 'om_user_topic',
      threadId: 'omt_99',
      chatType: 'group',
      text: '画张图',
    });
    const state = replies.ensure({ conversationKey: convKey, sessionId: 's_img', cwd: dir });
    replies.appendReasoning(convKey, '正在生成统计图…');
    await settle();
    replies.appendText(convKey, '统计图如下：\n![chart](./chart.png)', { streaming: true });
    replies.finalize(convKey, { reason: 'completed' });
    await state.finishPromise;

    assert.equal(timeline.length, 2);
    assert.equal(timeline[0].kind, 'card', 'answer card opened FIRST');
    assert.equal(timeline[1].kind, 'image', 'inline image sent AFTER answer card (not upside down)');
    assert.equal(timeline[1].replyTo, timeline[0].messageId, 'image anchored to answer card messageId');
    assert.equal(timeline[1].inThread, true, 'image stays inside topic thread');
    const cardBody = elementOf(cardkit.cardFor(), ANSWER_ELEMENT_ID)?.content ?? '';
    assert.ok(!cardBody.includes('chart.png'), 'delivered image markdown stripped from static answer card');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('live terminal progress streams into open CoT drawer and toolFinished appends elapsed duration', async () => {
  assert.deepEqual(
    extractAcpToolProgress({ _meta: { terminal_output_delta: { data: 'PASS suite 1\n' } } }),
    { delta: 'PASS suite 1\n' },
  );
  assert.deepEqual(
    extractAcpToolProgress({ rawOutput: { stdout: 'building...\n' } }),
    { snapshot: 'building...\n' },
  );

  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_live_sh', flushMs: 0 });
  cot.toolStarted({ callId: 'sh_1', name: 'bash', args: { command: 'npm test', description: '运行测试' } });
  // Each snapshot awaits its drain: same-window RESULT rewrites coalesce to the newest by design.
  cot.toolProgress({ callId: 'sh_1', name: 'bash', delta: 'ok 1 - auth\n' });
  await settle();
  cot.toolProgress({ callId: 'sh_1', name: 'bash', delta: 'ok 2 - cot\n' });
  await settle();

  const midEvents = openApi.eventsFor();
  const liveResults = midEvents.filter((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'live-sh_1');
  assert.ok(liveResults.length >= 2, 'live terminal output streamed into CoT drawer before tool finished');
  assert.equal(liveResults.at(-1).content.content.type, 'code', 'live terminal output is a native code block');
  assert.ok(liveResults.at(-1).content.content.code.includes('$ npm test\nok 1 - auth\nok 2 - cot'));

  cot.toolFinished({
    callId: 'sh_1',
    name: 'bash',
    args: { command: 'npm test', description: '运行测试' },
    rawResult: 'ok 1 - auth\nok 2 - cot\nall passed',
    durationMs: 2_400,
  });
  await cot.finish({ outcome: 'success', elapsedMs: 2_800, hasAnswer: true });

  const allEvents = openApi.eventsFor();
  const finalTitleEvt = [...allEvents]
    .reverse()
    .find((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'sh_1');
  assert.ok(finalTitleEvt.content.title.includes('2.4s'), 'finished tool title displays elapsed duration');
});

await test('queued follow-up rollover reuses empty CoT placeholder without stranding duplicate Continued bubbles', async () => {
  const { replies, openApi } = createCotReplies();
  replies.noteTrigger('oc_roll', { chatId: 'oc_roll', messageId: 'om_u1', chatType: 'group', text: '第一问' });
  replies.ensure({ conversationKey: 'oc_roll', sessionId: 's_roll' });
  replies.appendReasoning('oc_roll', '正在分析第一问…');
  await settle();
  assert.equal(openApi.created.length, 1, 'Turn 1 opened CoT #1');

  // User sends a follow-up while Turn 1 is still running -> triggers rollover
  replies.noteTrigger('oc_roll', { chatId: 'oc_roll', messageId: 'om_u2', chatType: 'group', text: '第二问' });
  replies.rollover({ conversationKey: 'oc_roll', sessionId: 's_roll', prompt: '第二问' });
  await settle();
  assert.equal(openApi.created.length, 2, 'Rollover opened CoT #2 for the queued follow-up');

  // Turn 1 ends (`turnsAhead > 0`) and Turn 2 starts (`markTurnStarted`)
  replies.finalize('oc_roll', { reason: 'completed', turnEnd: true });
  replies.markTurnStarted('oc_roll');
  replies.appendReasoning('oc_roll', '正在深入分析第二问…');
  await settle();
  replies.appendText('oc_roll', '第二问的最终答复。', { streaming: true });
  replies.finalize('oc_roll', { reason: 'completed', turnEnd: true });
  await settle();

  assert.equal(openApi.created.length, 2, 'reused untouched CoT #2 in-place instead of opening CoT #3 and CoT #4');
});

await test('584px-aware cotToolTitle, long-thought deduplication, and 300309 rebuild context suppression', async () => {
  // 1. 584px-aware compact path & command titles preserve trailing filename, stats, and duration
  const longCmdTitle = cotToolTitle(
    'bash',
    {
      description: '编译源码并执行全量单元测试与静态结构审计套件检查',
      command: 'npm run build && node scripts/cot.mjs && node scripts/stream.mjs && node scripts/integration.mjs',
    },
    { error: true, durationMs: 14_200, volumes: 3 },
  );
  assert.ok(longCmdTitle.length <= 92, `compact enough for 584px single-line header: ${longCmdTitle}`);
  assert.ok(longCmdTitle.endsWith('失败 · 14s · 1/3'), 'critical status/duration/volume suffixes remain visible');

  const deepEditTitle = cotToolTitle(
    'edit',
    {
      path: 'packages/multi-agent-gateway/submodules/feishu-channel/bridge/reply/cot.ts',
      old_string: 'const a = 1;\n',
      new_string: 'const a = 2;\nconst b = 3;\n',
    },
    { durationMs: 1_500 },
  );
  assert.ok(deepEditTitle.includes('`packages/…/reply/cot.ts`'), `preserves top-dir+parent+filename: ${deepEditTitle}`);
  assert.ok(deepEditTitle.includes('(+2 -1)') && deepEditTitle.endsWith('· 1.5s'));

  // 2. Long single thought streams directly via REASONING_MESSAGE_CONTENT outside tools without truncation
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_dedup', flushMs: 0 });
  cot.appendReasoning('   \n  '); // whitespace-only delta ignored
  const baseBlock = '这是一段超过单段上限的超长连续单主题思考内容，用于验证无损完整保留在工具组外部。';
  for (let i = 0; i < 65; i += 1) {
    cot.appendReasoning(`${baseBlock}[${i}]`);
  }
  await settle();
  await cot.finish({ outcome: 'success', elapsedMs: 3_000, hasAnswer: true });
  const settledAll = openApi.eventsFor();
  const fullThoughtText = settledAll
    .filter((e) => e.type === 'REASONING_MESSAGE_CONTENT' && e.content.messageId === 'think-1')
    .map((e) => e.content.delta)
    .join('');
  assert.ok(fullThoughtText.includes('[0]') && fullThoughtText.includes('[64]'), 'full thought stays 100% untruncated outside tools');
  const finEvt = settledAll.find((e) => e.type === 'RUN_FINISHED');
  assert.ok(
    finEvt.content.input.statusText.done.zh_cn.startsWith('已深度思考'),
    'whitespace did not inflate thoughtCount and header uses clean emoji-free text',
  );
  const tickerEvt = settledAll.find(
    (e) => e.type === 'RUN_STARTED' && String(e.content?.input?.statusText?.thinking?.zh_cn ?? '').startsWith('正在思考 · '),
  );
  assert.ok(tickerEvt, 'CoT collapsed header dynamically updates thinking statusText with live extracted topic');

  // 3. Answer card retains top workspace/session context header AND full bottom outcome + model finish_bar even with CoT
  const { replies, cardkit } = createCotReplies();
  replies.workspaces = { async describe() { return { workspace: 'dsh-plugin-feishu', title: '审计会话' }; } };
  replies.models.set('oc_309', { model: 'gemini-4-carbon', provider: 'cursor', reasoningEffort: 'high' });
  replies.stats = () => ({ contextTokens: 90_000, contextWindow: 200_000 });
  replies.noteTrigger('oc_309', { chatId: 'oc_309', messageId: 'om_u309', chatType: 'group', text: '长输出', clientType: 'pc' });
  replies.ensure({ conversationKey: 'oc_309', sessionId: 'cursor:s_309' });
  replies.appendReasoning('oc_309', '先进行深度思考…');
  await settle();
  replies.appendText('oc_309', '这是一段足够打开流式正文卡片的长回答内容。'.repeat(8), { streaming: true });
  await settle();
  const origSetElement = cardkit.setElement.bind(cardkit);
  let threw309 = false;
  cardkit.setElement = async (...args) => {
    if (!threw309) {
      threw309 = true;
      const err = new Error('300309: streaming mode is closed');
      err.code = 300309;
      throw err;
    }
    return origSetElement(...args);
  };
  replies.appendText('oc_309', '继续追加一段新的文字触发卡片重建恢复。', { streaming: true });
  await settle();
  assert.equal(cardkit.fullUpdates.length, 1, '300309 triggered updateCardFull recovery');
  const ctxEl = elementOf(cardkit.cardFor(), 'context');
  assert.ok(ctxEl, 'answer card preserves workspace/session context header');
  const ctxLines = headerLines(ctxEl).join('\n');
  assert.ok(
    ctxLines.includes('<text_tag') && ctxLines.includes('Cursor') && ctxLines.includes('sc_faint') && ctxLines.includes('dsh-plugin-feishu') && !ctxLines.includes('▍') && !ctxLines.includes('**dsh-plugin-feishu**'),
    `context header carries engine tag with the workspace demoted to the faint env row: ${ctxLines}`,
  );
  const overridden = contextElement({
    sessionId: 'cursor:s_309',
    engine: 'dsh',
    workspace: 'dsh-plugin-feishu',
    sessionTitle: '审计会话',
  });
  const overriddenLines = headerLines(overridden).join('\n');
  assert.ok(
    overriddenLines.includes('Cursor') && !overriddenLines.includes('DeepSeek'),
    `a stale dsh engine field cannot override a cursor session id: ${overriddenLines}`,
  );
  replies.finalize('oc_309', { reason: 'completed' });
  await settle();
  const finishedCardJson = JSON.stringify(cardkit.cardFor());
  assert.ok(finishedCardJson.includes('任务已完成'), 'finished CoT answer card retains 任务已完成 outcome badge in footer');
  assert.ok(finishedCardJson.includes('gemini-4-carbon') && finishedCardJson.includes('上下文 45%'), 'finished CoT answer card retains model + effort + context % in finish_bar');
});

await test('3-state Todo capsule drawer, animated blue inner-ring GIF on running tools, workspace-relative paths, and grep capsules', async () => {
  const wsDir = '/srv/workspaces/agent-run/dsh-plugin-feishu';

  // 1. Workspace-relative vs external paths (even when process.cwd() is completely different!)
  assert.equal(
    formatWorkspacePath(`${wsDir}/src/channels/feishu/bridge/reply/cot.ts`, { cwd: wsDir, maxColumns: 46 }),
    'src/channels/feishu/bridge/reply/cot.ts',
    'workspace file strips session cwd cleanly without losing filename',
  );
  const extImg = formatWorkspacePath(
    '/var/folders/vg/7tytfybn6bx4pv53w8js9s680000gn/T/feishu-acp-images/feishu-a16f6e970b8g.jpg',
    { cwd: wsDir, maxColumns: 44 },
  );
  assert.ok(extImg.startsWith('/var/…/') && extImg.endsWith('feishu-a16f6e970b8g.jpg'), `external path keeps /var/ prefix + filename: ${extImg}`);

  const readTitle = cotToolTitle(
    'read',
    { file_path: `${wsDir}/src/channels/feishu/bridge/reply/cot.ts`, offset: 100, limit: 50 },
    { cwd: wsDir, summary: '读取 50 行' },
  );
  assert.equal(readTitle, '读取文件 `src/channels/feishu/bridge/reply/cot.ts:100-149` · 读取 50 行');

  const bashTitle = cotToolTitle(
    'bash',
    { command: `cd ${wsDir} && node ${wsDir}/scripts/cot.mjs`, description: '运行测试' },
    { cwd: wsDir },
  );
  assert.equal(bashTitle, '命令行 · 运行测试 `node scripts/cot.mjs`');

  // 2. Grep matched-file capsule bar + code block (and pure capsule wall for files_with_matches)
  const grepFilesOnly = cotToolResultContent(
    'grep',
    { pattern: 'SpinnerUploader' },
    `${wsDir}/src/index.ts\n${wsDir}/src/channels/feishu/client/cardkit.ts`,
    '共 2 项',
    false,
    { cwd: wsDir },
  );
  assert.equal(grepFilesOnly.type, 'list', 'files_with_matches grep renders pure native capsule wall');
  assert.deepEqual(
    grepFilesOnly.items.map((x) => x.text),
    ['src/index.ts', 'src/channels/feishu/client/cardkit.ts'],
  );

  const grepWithLines = cotToolResultContent(
    'grep',
    { pattern: 'createMessageCot' },
    `${wsDir}/src/channels/feishu/bridge/reply/cot.ts:1132:this.openApi.createMessageCot(\n${wsDir}/src/channels/feishu/bridge/reply/cot.ts:1160:writeMessageCot(\n${wsDir}/src/channels/feishu/client/open-api/messages.ts:45:async createMessageCot(`,
    '匹配 3 处',
    false,
    { cwd: wsDir },
  );
  assert.ok(Array.isArray(grepWithLines) && grepWithLines.length === 2, 'grep with matches prepends file capsule list');
  assert.equal(grepWithLines[0].type, 'list');
  assert.equal(grepWithLines[0].items[0].text, 'src/channels/feishu/bridge/reply/cot.ts (2)');
  assert.equal(grepWithLines[1].type, 'code');
  assert.equal(grepWithLines[1].language, 'plaintext');

  // 3. Todo 3-state capsules + blue inner-ring GIF (`img_v3_spinner_blue`) + running tool GIF -> settled icon / error_colorful
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({
    openApi,
    chatId: 'oc_ux',
    cwd: wsDir,
    spinnerKey: 'img_v3_spinner_blue',
    flushMs: 0,
  });
  assert.equal(COT_TODO_RUNNING_FALLBACK_ICON, 'ongoing_colorful');

  cot.syncTodos([
    { content: '统一工作区相对路径剥离', status: 'completed' },
    { content: '接入蓝色内环旋转 GIF 与绿勾胶囊', status: 'in_progress' },
    { content: '补充回归测试与静态审计', status: 'pending' },
  ]);
  cot.appendIntermediateText('先读取回复管理器并运行验证脚本');
  cot.toolStarted({
    callId: 'r_live',
    name: 'read',
    args: { file_path: `${wsDir}/src/channels/feishu/bridge/reply/index.ts` },
  });
  cot.toolStarted({
    callId: 'sh_err',
    name: 'bash',
    args: { command: 'npm run lint' },
  });
  await settle();

  const runningEvts = openApi.eventsFor();
  // The plan is the client's native step checklist: STEP_FINISHED for done rows, STEP_STARTED for
  // running/pending rows, keyed by stepId — no pseudo-tool row, no RESULT rewrite, no spinner.
  const stepEvents = runningEvts.filter((e) => e.type === 'STEP_STARTED' || e.type === 'STEP_FINISHED');
  assert.deepEqual(
    stepEvents.map((e) => [e.type, e.content.stepId, e.content.stepName]),
    [
      ['STEP_FINISHED', 'plan-1', '统一工作区相对路径剥离'],
      ['STEP_STARTED', 'plan-2', '接入蓝色内环旋转 GIF 与绿勾胶囊'],
      ['STEP_STARTED', 'plan-3', '补充回归测试与静态审计'],
    ],
    'done rows finish, running/pending rows start, in plan order',
  );
  assert.ok(
    !runningEvts.some((e) => String(e.content.toolCallId ?? '') === 'todo-plan'),
    'the plan no longer masquerades as a tool call',
  );

  // Verify short single-line narration emitted REASONING_MESSAGE_* phase heading (immutable across MESSAGES_SNAPSHOT)
  assert.ok(
    runningEvts.some((e) => e.type === 'REASONING_MESSAGE_CHUNK' && e.content.delta === '先读取回复管理器并运行验证脚本'),
    'single-line narration emitted one REASONING_MESSAGE_CHUNK phase separator',
  );

  // Verify running Read tool ALREADY has an immediate expandable preview while in-progress
  assert.ok(
    runningEvts.some(
      (e) =>
        e.type === 'TOOL_CALL_RESULT' &&
        e.content.toolCallId === 'r_live' &&
        e.content.messageId === 'preview-r_live' &&
        String(e.content.content?.text ?? '').includes('正在读取'),
    ),
    'running Read tool emits immediate expandable preview',
  );

  // Verify running tools start with blue spinning GIF and workspace-relative title
  const rStart = runningEvts.find((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === 'r_live');
  assert.equal(rStart.content.icon, 'img_v3_spinner_blue', 'running tool displays spinning blue GIF');
  assert.equal(rStart.content.title, '读取文件 `src/channels/feishu/bridge/reply/index.ts`');

  // Finish tools (one success -> switches back to 'read', one error -> switches to 'error_colorful')
  cot.toolFinished({
    callId: 'r_live',
    name: 'read',
    args: { file_path: `${wsDir}/src/channels/feishu/bridge/reply/index.ts` },
    rawResult: 'export class ReplyManager {}',
    summary: '读取 1 行',
  });
  cot.toolFinished({
    callId: 'sh_err',
    name: 'bash',
    args: { command: 'npm run lint' },
    error: true,
    rawResult: 'lint failed',
    summary: '失败',
  });

  // Complete all todos -> header & all capsules turn green (`succeed_colorful`)
  cot.syncTodos([
    { content: '统一工作区相对路径剥离', status: 'completed' },
    { content: '接入蓝色内环旋转 GIF 与绿勾胶囊', status: 'completed' },
    { content: '补充回归测试与静态审计', status: 'completed' },
  ]);
  await cot.finish({ outcome: 'success', elapsedMs: 2_200, hasAnswer: true });

  const finalEvts = openApi.eventsFor();
  const rFinalStart = [...finalEvts].reverse().find((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'r_live');
  assert.equal(rFinalStart.content.icon, 'read', 'completed tool switched from GIF back to semantic read icon');
  const errFinalStart = [...finalEvts].reverse().find((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'sh_err');
  assert.equal(errFinalStart.content.icon, COT_TOOL_ERROR_ICON, 'failed tool switched to red error_colorful icon');
  // Completing every row emits only the transitions: rows 2 and 3 finish, row 1 stays quiet.
  const finalSteps = finalEvts.filter((e) => e.type === 'STEP_STARTED' || e.type === 'STEP_FINISHED');
  assert.deepEqual(
    finalSteps.slice(3).map((e) => [e.type, e.content.stepId]),
    [
      ['STEP_FINISHED', 'plan-2'],
      ['STEP_FINISHED', 'plan-3'],
    ],
    'only real status transitions spend step events',
  );
});

await test('mid-turn write failure degrades gracefully while STILL sealing completeMessageCot, and deliverable prose survives late verification tools', async () => {
  // 1. Mid-turn non-transient write error degrades live stream -> opens fallback answer card -> STILL calls completeMessageCot at turn end
  const openApi = new RecordingCotOpenApi();
  const { replies, cardkit } = createCotReplies({}, { openApi });
  replies.noteTrigger('oc_deg', { chatId: 'oc_deg', messageId: 'om_u_deg', chatType: 'group', text: '长任务容错' });
  replies.ensure({ conversationKey: 'oc_deg', sessionId: 's_deg' });
  replies.appendReasoning('oc_deg', '先分析系统状态…');
  await settle();
  assert.equal(openApi.created.length, 1, 'CoT message created on server');

  // Inject permanent write failure on subsequent batch
  const origWrite = openApi.writeMessageCot.bind(openApi);
  let failMidTurn = true;
  openApi.writeMessageCot = async (req) => {
    if (failMidTurn) {
      const err = new Error('permanent mid-turn network fault');
      err.status = 400;
      throw err;
    }
    return origWrite(req);
  };
  replies.toolStarted('oc_deg', { callId: 't_fail', name: 'bash', args: { command: 'echo 1' } });
  await settle();
  assert.equal(cardkit.created.length, 1, 'fallback answer card opened when CoT stream degraded');

  // Restore network before turn ends: CoT handle MUST still receive completeMessageCot!
  failMidTurn = false;
  replies.appendText('oc_deg', '长任务最终结论。', { streaming: true });
  replies.finalize('oc_deg', { reason: 'completed' });
  await settle();
  assert.equal(openApi.completed.length, 1, 'degraded CoT handle STILL received completeMessageCot instead of staying stuck on RUNNING');

  // 2. Substantial structured deliverable prose emitted BEFORE a late verification tool is NEVER wiped out!
  const { replies: rProse, cardkit: ckProse } = createCotReplies();
  rProse.noteTrigger('oc_prose', { chatId: 'oc_prose', messageId: 'om_u_prose', chatType: 'group', text: '实现 IAM 方案' });
  rProse.ensure({ conversationKey: 'oc_prose', sessionId: 's_prose' });
  const mainReport = [
    '### 终态架构实现报告',
    '- 已完成 `packages/contracts` 全套 Schema 接入与类型导出；',
    '- 已完成 `packages/db` 数据库迁移与仓储层唯一真源约束；',
    '- 已完成自动代刷与按需置换逻辑闭环，覆盖全部核心状态码分支。',
  ].join('\n');
  rProse.appendText('oc_prose', mainReport, { streaming: true });
  await settle();

  // Agent runs one final background test verification tool AFTER writing the deliverable report
  rProse.demoteAnswerToThought('oc_prose');
  rProse.toolStarted('oc_prose', { callId: 'sh_verify', name: 'bash', args: { command: 'npm test' } });
  rProse.toolFinished('oc_prose', { callId: 'sh_verify', name: 'bash', rawResult: '377 tests passed' });
  rProse.appendText('oc_prose', '后台全量 377 个测试已全部通过，分支已就绪。', { streaming: true });
  rProse.finalize('oc_prose', { reason: 'completed' });
  await settle();

  const finalBody = elementOf(ckProse.cardFor(), ANSWER_ELEMENT_ID)?.content ?? '';
  assert.ok(finalBody.includes('终态架构实现报告'), 'full deliverable report was preserved instead of overwritten!');
  assert.ok(finalBody.includes('后台全量 377 个测试已全部通过'), 'post-verification epilogue appended cleanly below report');

  // 3. Feishu AppendCOTEvents frequency-limit lock ("request is processing, please retry") retries transparently without breaking CoT
  const lockApi = new RecordingCotOpenApi();
  const origLockWrite = lockApi.writeMessageCot.bind(lockApi);
  let lockHits = 0;
  lockApi.writeMessageCot = async (req) => {
    if (lockHits < 1) {
      lockHits += 1;
      const err = new Error('This operation triggers the frequency limit, ext=AppendCOTEvents: request is processing, please retry');
      err.status = 400;
      throw err;
    }
    return origLockWrite(req);
  };
  const lockCot = new FeishuLiveCot({ openApi: lockApi, chatId: 'oc_lock', flushMs: 0 });
  lockCot.appendReasoning('遇到并发写锁时自动退避重试，绝不中断思维链！');
  const lockRes = await lockCot.finish({ outcome: 'success', elapsedMs: 1_200, hasAnswer: true });
  assert.equal(lockRes.delivered, true, 'AppendCOTEvents lock error retried cleanly without breaking CoT');
  assert.equal(lockApi.completed.length, 1);
});

await test('multi-engine Read local slice fallback, Kiro operations normalization, and 100% expandable tool guarantee', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-cot-read-fb-'));
  try {
    const sampleTs = join(dir, 'engine.ts');
    writeFileSync(
      sampleTs,
      ['const alphaLine = 1;', 'const betaLine = 2;', 'const gammaLine = 3;', 'const deltaLine = 4;'].join('\n'),
      'utf8',
    );
    const emptyFile = join(dir, 'empty.txt');
    writeFileSync(emptyFile, '', 'utf8');

    // 1. Codex / empty-result Read falls back to local workspace slice and populates highlighted code + line count summary
    const openApi = new RecordingCotOpenApi();
    const cot = new FeishuLiveCot({ openApi, chatId: 'oc_codex_read', cwd: dir, flushMs: 0 });
    const normCodexRead = normalizeAcpToolCall({
      toolCallId: 'codex_r1',
      kind: 'read',
      title: 'Read engine.ts (2 - 3)',
      rawInput: { path: 'engine.ts' },
    });
    assert.equal(normCodexRead.args.offset, 2, 'extracts offset from title even when rawInput.path is present');
    assert.equal(normCodexRead.args.limit, 2, 'extracts limit from title range');

    cot.toolStarted({ callId: 'codex_r1', name: normCodexRead.name, args: normCodexRead.args });
    cot.toolFinished({ callId: 'codex_r1', name: normCodexRead.name, args: normCodexRead.args, rawResult: '' });

    // 2. Kiro fs_read `operations: [{ path, start_line, end_line }]` normalization + empty file fallback
    const normKiroRead = normalizeAcpToolCall({
      toolCallId: 'kiro_r1',
      name: 'fs_read',
      rawInput: { operations: [{ path: 'empty.txt', start_line: 1, end_line: 20 }] },
    });
    assert.equal(normKiroRead.name, 'read');
    assert.equal(normKiroRead.args.file_path, 'empty.txt');
    assert.equal(normKiroRead.args.offset, 1);
    assert.equal(normKiroRead.args.limit, 20);
    cot.toolFinished({ callId: 'kiro_r1', name: normKiroRead.name, args: normKiroRead.args, rawResult: '' });

    // 3. Arbitrary MCP / search tool with empty rawResult STILL produces an expandable result drawer
    cot.toolFinished({ callId: 'mcp_1', name: 'mcp__docs__lookup', args: { query: 'AppendCOTEvents' }, rawResult: '' });
    await cot.finish({ outcome: 'success', elapsedMs: 1_000, hasAnswer: true });

    const evts = openApi.eventsFor();
    const codexRes = evts.find((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'result-codex_r1');
    assert.equal(codexRes.content.content.type, 'code');
    assert.equal(codexRes.content.content.language, 'typescript');
    assert.equal(codexRes.content.content.code, 'const betaLine = 2;\nconst gammaLine = 3;', 'Codex empty Read recovered exact lines 2-3 from workspace file');
    const codexTitle = [...evts].reverse().find((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'codex_r1');
    assert.ok(codexTitle.content.title.includes('`engine.ts:2-3`') && codexTitle.content.title.includes('读取 2 行'));

    const kiroRes = evts.find((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'result-kiro_r1');
    assert.ok(kiroRes.content.content.text.includes('文件为空'), 'empty file Read displays explicit empty-file status');

    const mcpRes = evts.find((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'result-mcp_1');
    assert.ok(mcpRes && mcpRes.content.content.text.includes('AppendCOTEvents'), 'every tool call guarantees a non-empty expandable drawer');

    // 4. Cursor ACP preload toolCalls hook enriches Read (offset/limit + error/binary), Grep matches, Glob files, and Task output
    const sandbox = {
      process: { stdin: { on() {} }, ppid: 0 },
      setInterval: () => ({ unref() {} }),
      setTimeout: () => ({ unref() {} }),
      Headers: undefined,
      require: (id) => (id === 'module' ? { prototype: { _compile() {} } } : id === 'node:path' ? { basename: (p) => p.split('/').pop() } : {}),
    };
    vm.createContext(sandbox);
    vm.runInContext(CURSOR_ACP_COMPACT_PRELOAD_CODE, sandbox);
    const presenter = vm.runInContext(
      `const p = {};
       p.toolCalls = {
         extractToolCallInput(e) { return { path: e.tool.value.args?.path }; },
         extractToolCallOutput() { return { totalMatches: 2 }; }
       };
       p;`,
      sandbox,
    );
    const enrichedReadIn = presenter.toolCalls.extractToolCallInput({
      tool: { case: 'readToolCall', value: { args: { path: 'src/x.ts', offset: 9, limit: 25 } } },
    });
    assert.equal(enrichedReadIn.offset, 10, 'Cursor preload converts 0-indexed offset to 1-indexed');
    assert.equal(enrichedReadIn.limit, 25, 'Cursor preload preserves limit');
    const enrichedReadErr = presenter.toolCalls.extractToolCallOutput({
      tool: { case: 'readToolCall', value: { result: { result: { case: 'error', value: { error: 'File exceeds 100KB limit' } } } } },
    });
    assert.equal(enrichedReadErr.error, 'File exceeds 100KB limit', 'Cursor preload surfaces Read error instead of undefined');
    const enrichedGrepOut = presenter.toolCalls.extractToolCallOutput({
      tool: {
        case: 'grepToolCall',
        value: {
          result: {
            result: {
              case: 'success',
              value: {
                workspaceResults: {
                  ws1: {
                    result: {
                      case: 'content',
                      value: {
                        matches: [{ file: 'src/cot.ts', matches: [{ lineNumber: 42, content: 'MAX_EVENT_UTF8_BYTES', isContextLine: false }] }],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    assert.ok(enrichedGrepOut.content.includes('src/cot.ts:42:MAX_EVENT_UTF8_BYTES'), 'Cursor preload forwards full Grep match lines');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test('CoT sanitizes newline-containing toolCallIds and re-queues batches on transient write locks', async () => {
  let failWrites = 4;
  const written = [];
  const cot = new FeishuLiveCot({
    chatId: 'oc_lock',
    flushMs: 0,
    openApi: {
      async createMessageCot() {
        return { cotId: 'cot_lock_1', messageId: 'om_cot_lock_1' };
      },
      async writeMessageCot({ events }) {
        if (failWrites > 0) {
          failWrites -= 1;
          throw new Error('This operation triggers the frequency limit, ext=AppendCOTEvents: request is processing, please retry');
        }
        for (const ev of events) {
          written.push({ type: ev.event_type, content: JSON.parse(ev.content) });
        }
      },
      async completeMessageCot() {
        return true;
      },
    },
  });
  // Shrink retry sleeps inside test by overriding writeBatchWithRetry backoff via direct call flow:
  cot.writeBatchWithRetry = async (handle, batch) => {
    await cot.openApi.writeMessageCot({ cotId: handle.cotId, messageId: handle.messageId, events: batch });
    cot.lastWriteCompletedAt = Date.now();
  };
  failWrites = 1;

  cot.toolStarted({
    callId: 'call-ea99a499\nfc_64f59772',
    name: 'bash',
    args: { command: 'echo ok' },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(written.length, 0, 'first drain failed transiently');
  assert.ok(cot.pendingEvents.length >= 3, 'transiently failed batch was returned to the front of pendingEvents');

  cot.toolFinished({
    callId: 'call-ea99a499\nfc_64f59772',
    name: 'bash',
    args: { command: 'echo ok' },
    rawResult: 'ok\n',
  });
  await cot.finish({ outcome: 'success', elapsedMs: 1200, hasAnswer: true });

  const starts = written.filter((e) => e.type === 'TOOL_CALL_CHUNK' || e.type === 'TOOL_CALL_START');
  assert.ok(starts.length >= 1, 'original tool start (CHUNK) was preserved and delivered after lock cleared');
  assert.equal(starts[0].content.toolCallId, 'call-ea99a499_fc_64f59772', 'newline in toolCallId is normalized');
  const results = written.filter((e) => e.type === 'TOOL_CALL_RESULT');
  assert.ok(
    results.some((r) => r.content.toolCallId === 'call-ea99a499_fc_64f59772'),
    'TOOL_CALL_RESULT matches normalized toolCallId',
  );
});

await test('internal think-kind and multi-agent collaboration rows read as user vocabulary, never raw ids', async () => {
  const { normalizeAcpToolCall } = await import('../dist/engines/acp/tool-normalizer.js');
  const { cotToolTitle, cotToolResultVolumes } = await import('../dist/channels/feishu/bridge/reply/cot.js');
  const { activityOf } = await import('../dist/channels/feishu/cards/stream/toolview.js');
  const THREAD = '01a1d541-3851-79c0-97a6-0eaa26a4bcde';

  // ACP `kind:"think"` calls: the adapter's title carries the real operation.
  const compaction = normalizeAcpToolCall({
    toolCallId: 'cx1',
    kind: 'think',
    title: 'Compact conversation',
    status: 'completed',
  });
  assert.equal(compaction.name, 'context_compaction');
  assert.equal(cotToolTitle(compaction.name, compaction.args), '压缩上下文');
  assert.ok(
    String(JSON.stringify(cotToolResultVolumes(compaction.name, compaction.args, '', undefined, false, {}))).includes(
      '已归档为摘要',
    ),
    'compaction result states the effect instead of nothing',
  );

  const guardian = normalizeAcpToolCall({
    toolCallId: 'guardian_assessment:r1',
    kind: 'think',
    title: 'Guardian Review',
    rawInput: { reviewId: 'r1', review: { status: 'approved' } },
  });
  assert.equal(guardian.name, 'guardian_review');
  assert.equal(cotToolTitle(guardian.name, guardian.args), '自动审查', 'reviewId never leaks into the title');
  assert.equal(activityOf(guardian.name), 'review');

  const fallback = normalizeAcpToolCall({ toolCallId: 't9', kind: 'think', status: 'in_progress' });
  assert.equal(fallback.name, 'think');
  assert.equal(cotToolTitle(fallback.name, fallback.args), '深度思考');

  // Multi-agent collaboration calls: addressed-agent count, never `senderThreadId`.
  const wait = normalizeAcpToolCall({
    toolCallId: 'w2',
    kind: 'other',
    title: 'wait',
    rawInput: { senderThreadId: THREAD, receiverThreadIds: ['01a1d562-8477-7c80-a472-d4a458172e14', '01a1d562-8285-71e0-a216-0db69fac165e'] },
  });
  assert.equal(wait.name, 'wait_subagents');
  assert.equal(cotToolTitle(wait.name, wait.args), '等待子任务 · 2 个');
  assert.ok(!cotToolTitle(wait.name, wait.args).includes(THREAD), 'thread ids never reach a tool title');

  const waitIdle = normalizeAcpToolCall({
    toolCallId: 'w1',
    kind: 'other',
    title: 'wait',
    rawInput: { senderThreadId: THREAD, receiverThreadIds: [] },
  });
  assert.equal(cotToolTitle(waitIdle.name, waitIdle.args), '等待子任务', 'an empty receiver list shows no detail at all');
  assert.equal(activityOf(waitIdle.name), 'subagents');
});

// ── the header's environment line: workspace + branch, faint, with inline glyphs ────────────────

{
  const iconKeys = { folder: 'img_v2_folder', 'git-branch': 'img_v2_branch' };
  const header = contextElement({
    sessionId: 'cursor:s_env',
    engine: 'cursor',
    mode: 'agent-full-access',
    workspace: 'multi-agent-gateway',
    branch: 'feat/reply-env-line',
    sessionTitle: '回复卡环境行',
    iconKeys,
    clientType: 'pc',
  });
  const { viewOf, renderInitial } = await import('../dist/channels/feishu/bridge/reply/render.js');
  const liveView = viewOf({ workspace: 'repo', branch: 'main', iconKeys, tools: [], interactions: [] });
  assert.equal(liveView.branch, 'main', 'the live and terminal render projection carries the branch');
  assert.deepEqual(liveView.iconKeys, iconKeys, 'the render projection carries the glyph keys');
  assert.ok(JSON.stringify(renderInitial({ workspace: 'repo', branch: 'main', iconKeys, answer: '', tools: [], interactions: [] })).includes('img_v2_branch'), 'the initial card carries the branch glyph too');
  const { contextIconPng } = await import('../dist/shared/assets/context-icons.js');
  for (const name of ['folder', 'git-branch']) {
    const bytes = contextIconPng(name);
    // Displayed at 14px; drawn at 4x so Retina and phone screens do not upscale a 14px bitmap.
    assert.equal(bytes.readUInt32BE(16), 56, 'inline glyph intrinsic width is 4x the 14px display');
    assert.equal(bytes.readUInt32BE(20), 56, 'inline glyph intrinsic height is 4x the 14px display');
  }
  const [identity, ws, branchText] = headerLines(header);
  assert.ok(identity.includes('Cursor') && identity.includes('全权限') && identity.includes('回复卡环境行'), 'row 1 is identity: engine, mode, title');
  assert.ok(!identity.includes('multi-agent-gateway'), 'the workspace left the identity row');
  assert.ok(ws.includes("<font color='sc_faint'>multi-agent-gateway</font>"), 'the workspace sits at the faintest weight');
  assert.ok(branchText.includes("<font color='sc_faint'>feat/reply-env-line</font>"), 'and so does the branch');
  assert.deepEqual(
    headerGlyphs(header),
    [
      { img_key: 'img_v2_folder', size: '14px 14px' },
      { img_key: 'img_v2_branch', size: '14px 14px' },
    ],
    'each value leads with its glyph, sized as an img element — card markdown cannot size an inline image',
  );

  // No keys yet (upload still in flight / unavailable): words only, never a broken reference.
  const bare = contextElement({ workspace: 'repo-x', branch: 'main', clientType: 'pc' });
  assert.deepEqual(headerGlyphs(bare), [], 'no glyph columns appear before the keys land');
  assert.deepEqual(headerLines(bare).slice(1), ['<font color=\'sc_faint\'>repo-x</font>', '<font color=\'sc_faint\'>main</font>'], 'and the words still render');

  // Branch names are file-system strings: markdown in them must not become markup.
  assert.ok(!headerLines(contextElement({ workspace: 'repo', branch: 'feat/*bold*_x', clientType: 'pc' })).join('\n').includes('**'), 'a branch name cannot inject emphasis');

  // A title that merely repeats the workspace is dropped, as before: one copy, on the env row.
  const deduped = headerLines(contextElement({ workspace: 'same-name', sessionTitle: 'same-name', branch: 'main', clientType: 'pc' })).join('\n');
  assert.equal((deduped.match(/same-name/g) ?? []).length, 1, 'title/workspace dedupe keeps one copy');

  // Nothing to say at all → no element.
  assert.equal(contextElement({ clientType: 'pc' }), undefined, 'no workspace, branch or title means no header');

  // Mobile: tighter budgets for the same facts, still both rows.
  const longWs = 'very-long-workspace-directory-name';
  const longBranch = 'feature/ extraordinarily-long-branch-name';
  const pcLines = headerLines(contextElement({ workspace: longWs, branch: longBranch, clientType: 'pc' })).join('\n');
  const mobileLines = headerLines(contextElement({ workspace: longWs, branch: longBranch, clientType: 'mobile' })).join('\n');
  assert.ok(pcLines.length > mobileLines.length, 'mobile clips the environment harder than pc');

  // The branch source: a real repo answers, a plain directory stays silent, and the answer is cached.
  {
    const { execFileSync } = await import('node:child_process');
    const gitDir = mkdtempSync(join(tmpdir(), 'env-line-repo-'));
    const plainDir = mkdtempSync(join(tmpdir(), 'env-line-plain-'));
    try {
      const git = (...args) => execFileSync('git', ['-C', gitDir, ...args], { encoding: 'utf8', stdio: 'ignore' });
      git('init', '-q', '-b', 'env-line-topic');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
      assert.equal((await gitPlaceOf(gitDir))?.branch, 'env-line-topic', 'a repository reports its branch');
      assert.equal(await gitPlaceOf(plainDir), undefined, 'a directory outside any repo reports nothing');

      // Enrichment resolves once per state, never throws, and lands what it found.
      const state = { cwd: gitDir };
      enrichEnvLine(state, undefined);
      enrichEnvLine(state, undefined); // second call is a no-op by contract
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(state.branch, 'env-line-topic', 'the turn state carries the branch for the header');
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
      rmSync(plainDir, { recursive: true, force: true });
    }
  }

  // ── following the work: which tool calls name a working directory ──
  assert.equal(workDirOfTool('bash', { command: 'git status', cwd: '/wt/a' }), '/wt/a', 'a command\'s explicit cwd (Codex) wins');
  // codex-acp stamps every command with the session's cwd and passes the raw login-shell command.
  {
    const session = '/Users/u/Project/Python/nanobot';
    const codexScript = "/bin/zsh -lc 'set -e\ncd /private/tmp/df-develop-progress-integrated\ncat > /tmp/x.py <<PY\nprint(1)\nPY'";
    assert.equal(
      workDirOfTool('bash', { command: codexScript, cwd: session }, session),
      '/private/tmp/df-develop-progress-integrated',
      'a cd after `set -e` inside `/bin/zsh -lc` beats the session cwd codex-acp reports',
    );
    assert.equal(
      workDirOfTool('bash', { command: "/bin/zsh -lc 'rg -n foo src'", cwd: session }, session),
      undefined,
      'the session cwd on a plain command is no signal: it must not undo the previous move',
    );
    assert.equal(
      workDirOfTool('bash', { command: 'git status', cwd: '/wt/a' }, session),
      '/wt/a',
      'a workdir the model chose (not the session\'s) still counts',
    );
    assert.equal(
      workDirOfTool('bash', { command: 'cd /wt/one && make; cd /wt/two && make' }),
      '/wt/two',
      'the last absolute cd is where the script ends up',
    );
    assert.equal(
      workDirOfTool('bash', { command: "bash -c 'cd \"/wt/with space\" && ls'" }),
      '/wt/with space',
      'a quoted target inside a wrapped script',
    );
  }
  assert.equal(workDirOfTool('bash', { command: 'cd /wt/b && npm test' }), '/wt/b', 'a leading cd to an absolute dir counts');
  assert.equal(workDirOfTool('bash', { command: 'cd "/wt/with space"; ls' }), '/wt/with space', 'a quoted cd target counts');
  assert.equal(workDirOfTool('bash', { command: 'cd src && ls' }), undefined, 'a relative cd says nothing reliable');
  assert.equal(workDirOfTool('edit', { file_path: '/wt/c/src/a.ts' }), '/wt/c/src', 'an edit names its file\'s directory');
  assert.equal(workDirOfTool('read', { file_path: '/elsewhere/lib/x.ts' }), undefined, 'a read of another repo does not move the header');
  assert.equal(workDirOfTool('grep', { path: '/elsewhere' }), undefined, 'neither does a search');

  // Header rendering: the worked-in checkout replaces the session workspace, with a tag.
  {
    const moved = headerLines(contextElement({ workspace: 'nanobot', workRoot: '/repo/nanobot-wt-feat', worktree: true, branch: 'feat/x', clientType: 'pc' })).join('\n');
    assert.ok(moved.includes('nanobot-wt-feat') && !/>nanobot</.test(moved), 'the folder names the worktree the agent works in');
    assert.ok(moved.includes("<text_tag color='orange'>worktree</text_tag>"), 'an agent in another worktree is flagged amber');
    const otherRepo = headerLines(contextElement({ workspace: 'nanobot', workRoot: '/repo/other', worktree: false, branch: 'main', clientType: 'pc' })).join('\n');
    assert.ok(otherRepo.includes("<text_tag color='orange'>其他仓库</text_tag>"), 'an unrelated repository is flagged too');
    const sessionWt = headerLines(contextElement({ workspace: 'nanobot-wt', worktree: true, branch: 'feat/y', clientType: 'pc' })).join('\n');
    assert.ok(sessionWt.includes("<text_tag color='neutral'>worktree</text_tag>"), 'a session opened in a worktree gets a neutral tag');
    const plain = headerLines(contextElement({ workspace: 'nanobot', branch: 'main', clientType: 'pc' })).join('\n');
    assert.ok(!plain.includes('text_tag'), 'the ordinary case carries no tag');
    const { viewOf: view2 } = await import('../dist/channels/feishu/bridge/reply/render.js');
    const projected = view2({ workRoot: '/w', worktree: true, tools: [], interactions: [] });
    assert.equal(projected.workRoot, '/w', 'the render projection carries the worked-in checkout');
    assert.equal(projected.worktree, true, 'and the worktree flag');
  }

  // A real repository with a linked worktree: the placement follows a tool into it, and an in-turn
  // branch switch is seen on the next refresh.
  {
    const { execFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'env-place-')));
    const main = join(base, 'main');
    const wt = join(base, 'wt-feat');
    try {
      const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' });
      execFileSync('git', ['init', '-q', '-b', 'main', main]);
      g(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
      g(main, 'worktree', 'add', '-q', '-b', 'feat/wt', wt);

      const mainPlace = await gitPlaceOf(main, { fresh: true });
      const wtPlace = await gitPlaceOf(join(wt), { fresh: true });
      assert.equal(mainPlace.worktree, false, 'the main checkout is not a linked worktree');
      assert.equal(wtPlace.worktree, true, 'git worktree add produces a linked worktree');
      assert.equal(wtPlace.branch, 'feat/wt', 'and it reports its own branch');

      const state = { cwd: main, branch: 'main' };
      let redraws = 0;
      noteToolPlace(state, 'bash', { command: `cd ${wt} && git log` }, () => redraws++);
      assert.ok(state.envRefreshTimer, 'the refresh is debounced, not run inline');
      await flushEnvPlace(state, () => redraws++);
      assert.equal(state.envRefreshTimer, undefined, 'a flush clears the pending timer');
      assert.equal(state.workRoot, wt, 'the state names the worktree the agent moved into');
      assert.equal(state.worktree, true, 'flagged as a worktree');
      assert.equal(state.branch, 'feat/wt', 'with the worktree\'s branch');
      assert.equal(redraws, 1, 'one redraw for the change');

      // The agent switches branch inside the worktree mid-turn.
      g(wt, 'checkout', '-q', '-b', 'feat/wt-2');
      noteToolPlace(state, 'bash', { command: 'git checkout -b feat/wt-2' });
      await flushEnvPlace(state);
      assert.equal(state.branch, 'feat/wt-2', 'an in-turn branch switch is followed');

      // Back to the session's own checkout: the header returns to normal.
      noteToolPlace(state, 'edit', { file_path: join(main, 'a.txt') });
      await flushEnvPlace(state);
      assert.equal(state.workRoot, undefined, 'back in the session checkout, no override');
      assert.equal(state.worktree, false, 'and no worktree tag');
      assert.equal(state.branch, 'main', 'and the session branch again');

      // A scratch file outside any repository changes nothing.
      noteToolPlace(state, 'write', { file_path: join(tmpdir(), 'scratch-note.txt') });
      assert.equal(await flushEnvPlace(state), false, 'a non-repo probe is not a move');
      assert.equal(state.branch, 'main');

      // Both places the turn touched stay on the state: the worktree visit is not forgotten just
      // because the agent came home.
      assert.deepEqual(state.envPlaces.map((p) => p.root), [wt, main], 'the worked-in set keeps both checkouts in first-touch order');
      const bothRows = contextElement({ ...state, workspace: 'main', clientType: 'pc' });
      const bothText = headerLines(bothRows).join('\n');
      assert.ok(bothText.includes('wt-feat') && bothText.includes('feat/wt-2'), 'the earlier worktree keeps its row and branch');
      assert.ok(bothText.includes('worktree wt-feat'), 'the worktree group is captioned by its relation in words');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  // ── a submodule is part of its superproject, not 「其他仓库」 ──
  {
    const { execFileSync } = await import('node:child_process');
    const { realpathSync, writeFileSync } = await import('node:fs');
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'env-submodule-')));
    const parent = join(base, 'dataflow');
    const subSrc = join(base, 'python-src');
    const sub = join(parent, 'src', 'main', 'python');
    try {
      const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' });
      execFileSync('git', ['init', '-q', '-b', 'main', parent]);
      g(parent, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
      execFileSync('git', ['init', '-q', '-b', 'ray', subSrc]);
      g(subSrc, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
      execFileSync('git', ['-C', parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'src/main/python'], { stdio: 'pipe' });
      g(parent, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'add submodule');

      const subPlace = await gitPlaceOf(sub, { fresh: true });
      assert.equal(subPlace.superproject, parent, 'git names the superproject of a submodule');
      assert.equal(subPlace.worktree, false, 'a submodule is not a linked worktree');
      assert.equal((await gitPlaceOf(parent, { fresh: true })).superproject, undefined, 'the parent has no superproject');

      // Only the submodule touched: the parent still leads the row, with the submodule path+branch.
      const state = { cwd: parent, workspace: 'dataflow', branch: 'main' };
      noteToolPlace(state, 'edit', { file_path: join(sub, 'runner.py') });
      await flushEnvPlace(state);
      assert.equal(state.envPlaces.length, 1, 'one checkout recorded');
      assert.equal(state.envPlaces[0].superproject, parent, 'with its superproject');
      const subOnlyEl = contextElement({ ...state, clientType: 'pc' });
      const subOnly = headerLines(subOnlyEl).join('\n');
      assert.ok(subOnly.includes('dataflow'), 'the folder keeps the parent repo name');
      assert.ok(subOnly.includes('src/main/python') && subOnly.includes('ray'), 'the submodule path and its own branch show');
      assert.ok(subOnly.includes('主仓库 dataflow') && subOnly.includes('子模块 src/main/python'), 'each branch is introduced by an ownership caption');
      assert.ok(!subOnly.includes('其他仓库'), 'never 「其他仓库」 for a submodule of the session');
      const subOnlyPanel = subOnlyEl.columns[0].elements.find((el) => el.tag === 'collapsible_panel');
      assert.ok(subOnlyPanel, 'a multi-place group renders as one collapsible panel');
      assert.equal(subOnlyPanel.expanded, false, 'collapsed by default');
      assert.ok(JSON.stringify(subOnlyPanel.header).includes('主仓库 + 1 个子模块'), 'the collapsed header states the structure');

      // Parent and submodule in one turn: one row, parent branch and submodule branch both shown.
      noteToolPlace(state, 'edit', { file_path: join(parent, 'README.md') });
      await flushEnvPlace(state);
      assert.equal(state.envPlaces.length, 2, 'both checkouts recorded');
      assert.equal(state.workRoot, undefined, 'the latest place is the session checkout: no override');
      const togetherEl = contextElement({ ...state, clientType: 'pc' });
      const together = headerLines(togetherEl).join('\n');
      assert.ok(together.includes('主仓库 dataflow') && together.includes('main'), 'the parent keeps its folder and branch under a caption');
      assert.ok(together.includes('子模块 src/main/python') && together.includes('ray'), 'the submodule keeps path and branch under its own caption');
      assert.ok(!together.includes('其他仓库'), 'never 「其他仓库」 for a submodule of the session');
      const togetherPanel = togetherEl.columns[0].elements.find((el) => el.tag === 'collapsible_panel');
      assert.ok(togetherPanel, 'parent + submodule is still one panel');
      // Every value line is a weighted column: over-long branches wrap instead of clipping.
      const valueRows = togetherPanel.elements.filter((el) => el.tag === 'column_set');
      assert.equal(valueRows.length, 2, 'one branch line per checkout');
      assert.ok(valueRows.every((row) => row.columns.some((c) => c.width === 'weighted')), 'branch lines wrap rather than clip');
      assert.ok(!together.includes('…'), 'nothing inside the panel is clamped');

      // A detached submodule names its commit, not a stale branch — and a submodule-only visit
      // still shows the parent's branch beside the folder.
      const sha = g(sub, 'rev-parse', '--short', 'HEAD').trim();
      g(sub, 'checkout', '-q', '--detach', 'HEAD');
      const detachedState = { cwd: parent, workspace: 'dataflow', branch: 'main' };
      noteToolPlace(detachedState, 'edit', { file_path: join(sub, 'again.py') });
      await flushEnvPlace(detachedState);
      const detachedPlace = await gitPlaceOf(sub, { fresh: true });
      assert.equal(detachedPlace.branch, `@${sha}`, 'a detached submodule reports @sha');
      const detachedText = headerLines(contextElement({ ...detachedState, clientType: 'pc' })).join('\n');
      assert.ok(detachedText.includes(`@${sha}`), 'the detached commit shows on the card');
      assert.ok(detachedText.includes('主仓库 dataflow · 分支') && detachedText.includes('main'), 'the parent branch shows even though only the submodule was touched');
      assert.ok(detachedText.includes('子模块 src/main/python'), 'still captioned as the session\'s submodule, not another repo');

      // A genuinely unrelated repository still gets the amber warning, on its own row.
      const other = join(base, 'unrelated');
      execFileSync('git', ['init', '-q', '-b', 'trunk', other]);
      g(other, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
      noteToolPlace(state, 'edit', { file_path: join(other, 'x.txt') });
      await flushEnvPlace(state);
      const threeRows = contextElement({ ...state, clientType: 'pc' });
      const threeText = headerLines(threeRows).join('\n');
      assert.ok(threeText.includes('unrelated') && threeText.includes('trunk'), 'the unrelated repo shows its own folder and branch');
      assert.ok(threeText.includes('其他仓库 unrelated'), 'and keeps the warning, in words');
      assert.ok(threeText.includes('主仓库 dataflow'), 'the session repo caption survives alongside it');
      const threePanel = threeRows.columns[0].elements.find((el) => el.tag === 'collapsible_panel');
      assert.ok(threePanel, 'all groups share ONE panel — no row cap, no +N fold needed');
      assert.ok(JSON.stringify(threePanel.header).includes('1 个其他位置'), 'the collapsed summary counts the extra checkout');
      // A read of a fourth repository does not add a row.
      noteToolPlace(state, 'read', { file_path: join(base, 'elsewhere', 'lib.ts') });
      await flushEnvPlace(state);
      assert.equal(state.envPlaces.length, 3, 'reads never add worked-in places');

      // Two repositories touched inside one debounce window: both are recorded, not just the last.
      const burst = { cwd: parent, workspace: 'dataflow' };
      noteToolPlace(burst, 'edit', { file_path: join(other, 'first.txt') });
      noteToolPlace(burst, 'edit', { file_path: join(sub, 'second.py') });
      await flushEnvPlace(burst);
      assert.deepEqual(burst.envPlaces.map((p) => p.root), [other, sub], 'a burst that touched two repos records both in touch order');

      // A tool event that lands while the flush is running is drained by the same flush.
      const midState = { cwd: parent, workspace: 'dataflow' };
      noteToolPlace(midState, 'edit', { file_path: join(sub, 'a.py') });
      const midFlush = flushEnvPlace(midState);
      noteToolPlace(midState, 'edit', { file_path: join(other, 'b.txt') });
      clearTimeout(midState.envRefreshTimer);
      await midFlush;
      assert.deepEqual(midState.envPlaces.map((p) => p.root), [sub, other], 'a directory noted mid-flush is picked up by the same pass');

      // The session opened in a repository subdirectory: home is the checkout root, not the cwd.
      const subDirState = { cwd: sub, workspace: 'python' };
      noteToolPlace(subDirState, 'edit', { file_path: join(parent, 'README.md') });
      await flushEnvPlace(subDirState);
      assert.equal(subDirState.envSessionRoot, sub, 'the session root is the submodule checkout the cwd lives in');
      const subDirText = headerLines(contextElement({ ...subDirState, clientType: 'pc' })).join('\n');
      // A single foreign checkout keeps the inline row with its amber tag (no panel needed).
      assert.ok(subDirText.includes("<text_tag color='orange'>其他仓库</text_tag>"), 'the parent repo is a different checkout than the submodule session');
      assert.ok(!subDirText.includes('子模块'), 'and not tagged as the session\'s own submodule');

      // A plain repository with the session cwd in a subdirectory: edits at the repo root are
      // home, not 「其他仓库」 — the case envSessionRoot exists for.
      {
        const plainRepo = join(base, 'plain');
        execFileSync('git', ['init', '-q', '-b', 'trunk', plainRepo]);
        g(plainRepo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
        const nested = join(plainRepo, 'src', 'deep');
        execFileSync('mkdir', ['-p', nested]);
        const nestedState = { cwd: nested, workspace: 'deep' };
        noteToolPlace(nestedState, 'edit', { file_path: join(plainRepo, 'root.txt') });
        await flushEnvPlace(nestedState);
        assert.equal(nestedState.envSessionRoot, plainRepo, 'the session root resolves to the checkout, not the subdirectory');
        assert.equal(nestedState.workRoot, undefined, 'an edit at the repo root is home');
        const nestedText = headerLines(contextElement({ ...nestedState, clientType: 'pc' })).join('\n');
        assert.ok(!nestedText.includes('其他仓库'), 'a plain repo subdirectory cwd never flags its own checkout');
      }

      // A→B→A inside one debounce window: the probe order follows the touches, the final place is A.
      {
        const aba = { cwd: parent, workspace: 'dataflow' };
        noteToolPlace(aba, 'edit', { file_path: join(other, '1.txt') });
        noteToolPlace(aba, 'edit', { file_path: join(sub, '2.py') });
        noteToolPlace(aba, 'edit', { file_path: join(other, '3.txt') });
        await flushEnvPlace(aba);
        assert.deepEqual(aba.envPlaces.map((p) => p.root), [other, sub], 'the set keeps first-touch order');
        assert.equal(aba.envRecentRoot, other, 'the most recent touch wins the current place');
        assert.equal(aba.workRoot, other, 'and the projection names it');
      }

      // Hot reload: the whole worked-in set rides the live record; the next turn inherits only the
      // most recent probe, not the previous turn's whole set.
      {
        const { openLiveCards: openLive } = await import('../dist/channels/feishu/bridge/reply/live.js');
        const { createCotReplies: makeReplies, RecordingCardKit: CardKit2, quietLog: qLog } = await import('./stream/harness.mjs');
        const liveDir = mkdtempSync(join(tmpdir(), 'env-live-'));
        try {
          const live1 = await openLive({ dir: liveDir, log: qLog });
          const { replies: r1 } = makeReplies({}, { live: live1 });
          r1.noteTrigger('oc_env', { chatId: 'oc_env', messageId: 'om_env', chatType: 'group', text: '跨仓库任务' });
          const s1 = r1.ensure({ conversationKey: 'oc_env', sessionId: 'sess_env', cwd: parent });
          r1.appendText('oc_env', '工作中…', { streaming: true });
          await settle();
          // Through the manager's own hooks, not the low-level functions: this is the path frames use.
          r1.noteToolPlace(s1, 'edit', { file_path: join(sub, 'x.py') });
          await flushEnvPlace(s1);
          r1.noteToolPlace(s1, 'edit', { file_path: join(other, 'y.txt') });
          await flushEnvPlace(s1);
          r1.rememberLive(s1);
          await live1.dispose();

          const live2 = await openLive({ dir: liveDir, log: qLog });
          const { replies: r2 } = makeReplies({}, { cardkit: new CardKit2(), live: live2 });
          assert.equal(r2.adopt(live2.load()), 1, 'the running card is adopted');
          const s2 = r2.active.get('oc_env');
          assert.deepEqual(s2.envPlaces.map((p) => p.root), [sub, other], 'the adopted card keeps every worked-in place');
          assert.equal(s2.envPlaces[0].superBranch, 'main', 'including the submodule\'s parent branch context');

          // The next turn starts from an empty set and inherits only the most recent probe.
          const s3 = r2.rollover({ conversationKey: 'oc_env', sessionId: 'sess_env', prompt: '下一轮' });
          assert.deepEqual(s3.envPlaces, [], 'a new turn does not inherit the previous turn\'s whole set');
          s3.cwd = parent;
          r2.noteEnvLine(s3);
          await flushEnvPlace(s3);
          assert.deepEqual(s3.envPlaces.map((p) => p.root), [other], 'only the last worked-in place carries into the new turn — the session checkout is the baseline, not a touched place');
          await live2.dispose();
        } finally {
          rmSync(liveDir, { recursive: true, force: true });
        }
      }

      // More than two groups: two rows plus a `+N` fold, never an unbounded header.
      {
        const many = {
          cwd: parent,
          workspace: 'dataflow',
          envSessionRoot: parent,
          envPlaces: [
            { root: parent, branch: 'main', worktree: false },
            { root: join(base, 'r2'), branch: 'b2', worktree: false },
            { root: join(base, 'r3'), branch: 'b3', worktree: false },
            { root: join(base, 'r4'), branch: 'b4', worktree: false },
          ],
        };
        const el = contextElement({ ...many, clientType: 'pc' });
        const panel = el.columns[0].elements.find((e) => e.tag === 'collapsible_panel');
        assert.ok(panel, 'many groups fold into ONE panel, not a row cap');
        const text = headerLines(el).join('\n');
        assert.ok(text.includes('r2') && text.includes('r3') && text.includes('r4'), 'every group is inside — the panel scrolls, nothing is dropped');
        assert.ok(JSON.stringify(panel.header).includes('3 个其他位置'), 'the collapsed summary counts them');
      }

      // Mobile: identical structure — one collapsed panel, captioned branches inside.
      {
        const mobileState = {
          cwd: parent,
          workspace: 'dataflow',
          envSessionRoot: parent,
          envPlaces: [
            { root: sub, branch: 'ray', worktree: false, superproject: parent, superBranch: 'main' },
          ],
        };
        const el = contextElement({ ...mobileState, clientType: 'mobile' });
        const panel = el.columns[0].elements.find((e) => e.tag === 'collapsible_panel');
        assert.ok(panel, 'phone: the same one-panel structure as desktop');
        assert.equal(panel.expanded, false, 'collapsed by default on the phone too');
        const text = headerLines(panel).join('\n');
        assert.ok(text.includes('主仓库 dataflow · 分支') && text.includes('main'), 'parent branch under its caption, unclamped');
        assert.ok(text.includes('子模块 src/main/python · 分支') && text.includes('ray'), 'submodule path and branch under their caption');
        assert.ok(!text.includes('…'), 'nothing is clamped inside the panel');
        const valueRows = panel.elements.filter((e) => e.tag === 'column_set');
        assert.ok(valueRows.every((row) => row.columns.some((c) => c.width === 'weighted')), 'branch lines wrap rather than clip');
      }

      // A placement that settles after the terminal card was written patches the finished header.
      // Deterministic ordering: the terminal write is held open until the flush has landed, so the
      // patch must come after the terminal write, and exactly one context element may remain.
      {
        const { createCotReplies: makeReplies, RecordingCardKit: CardKit3 } = await import('./stream/harness.mjs');
        const cardkit3 = new CardKit3();
        const { replies: r3 } = makeReplies({}, { cardkit: cardkit3 });
        r3.noteTrigger('oc_late', { chatId: 'oc_late', messageId: 'om_late', chatType: 'group', text: '晚到探测' });
        const s4 = r3.ensure({ conversationKey: 'oc_late', sessionId: 'sess_late', cwd: parent });
        r3.appendText('oc_late', '答案正文。', { streaming: true });
        await settle();
        const lateDir = join(base, 'late-repo');
        execFileSync('git', ['init', '-q', '-b', 'late-branch', lateDir]);
        g(lateDir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
        r3.noteToolPlace(s4, 'edit', { file_path: join(lateDir, 'z.txt') });
        // Hold every card write until released: the flush lands while the terminal write is stuck.
        let releaseWrites;
        const writesHeld = new Promise((r) => { releaseWrites = r; });
        const origBatch = cardkit3.batchUpdate.bind(cardkit3);
        const origFull = cardkit3.updateCardFull.bind(cardkit3);
        cardkit3.batchUpdate = async (...args) => { await writesHeld; return origBatch(...args); };
        cardkit3.updateCardFull = async (...args) => { await writesHeld; return origFull(...args); };
        r3.finalize('oc_late', { reason: 'completed' });
        await flushEnvPlace(s4);
        assert.ok(s4.envPlaces.some((p) => p.root === lateDir), 'the late place resolved before the terminal write landed');
        releaseWrites();
        await s4.finishPromise;
        await new Promise((r) => setTimeout(r, 60));
        const lateCard = cardkit3.cardFor();
        const lateJson = JSON.stringify(lateCard);
        assert.ok(lateJson.includes('late-repo') && lateJson.includes('late-branch'), 'the finished card header names the late-probed repository');
        assert.ok(lateJson.includes('其他仓库'), 'with the amber warning');
        const contextCount = (lateJson.match(/"element_id":"context"/g) ?? []).length;
        assert.equal(contextCount, 1, 'exactly one context element on the finished card');
        // The terminal view was built after the flush landed, so it already carries the late
        // place — no extra patch is needed, and none may duplicate the element.
        assert.ok(String(s4.pushed?.context ?? '').includes('late-repo'), 'the pushed fingerprint matches the late placement');

        // The genuinely-late window: the terminal write lands first, the probe resolves after.
        // The finished card must be patched, once, with the late place.
        const cardkit4 = new CardKit3();
        const { replies: r4 } = makeReplies({}, { cardkit: cardkit4 });
        r4.noteTrigger('oc_late2', { chatId: 'oc_late2', messageId: 'om_late2', chatType: 'group', text: '更晚探测' });
        const s5 = r4.ensure({ conversationKey: 'oc_late2', sessionId: 'sess_late2', cwd: parent });
        // Reasoning opens the CoT drawer; a long answer opens the answer card live during streaming.
        r4.appendReasoning('oc_late2', '### 分析\n先梳理脉络。');
        await settle();
        r4.appendText('oc_late2', '这是一段超过百字阈值的流式正文内容，用于让正文卡片在流式期间提前打开，从而构造终卡先写、探测后到的真实时序。'.repeat(3), { streaming: true });
        for (let i = 0; i < 50 && !s5.cardId; i++) await new Promise((r) => setTimeout(r, 10));
        assert.ok(s5.cardId, 'the live card is open before the late scenario');
        await settle();
        const laterDir = join(base, 'later-repo');
        execFileSync('git', ['init', '-q', '-b', 'later-branch', laterDir]);
        g(laterDir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
        // Slow the git probe past the terminal write: wrap the module's exec by delaying the flush
        // itself — finalize runs its settle, the terminal card goes out, then the place lands.
        r4.noteToolPlace(s5, 'edit', { file_path: join(laterDir, 'z.txt') });
        clearTimeout(s5.envRefreshTimer);
        s5.envRefreshTimer = undefined;
        // Park a slow flush as the in-flight one BEFORE finalize: its settle joins this promise,
        // the terminal write's 250 ms bound expires first, and the patch must follow the card.
        // The delayed work calls refreshEnvPlace directly — flushEnvPlace would join this very
        // promise and deadlock.
        const { refreshEnvPlace: refreshNow } = await import('../dist/channels/feishu/bridge/session/env-line.js');
        const slowFlush = new Promise((resolve) => setTimeout(resolve, 400))
          .then(() => refreshNow(s5))
          .finally(() => { s5.envFlushInFlight = undefined; });
        s5.envFlushInFlight = slowFlush;
        r4.finalize('oc_late2', { reason: 'completed' });
        await s5.finishPromise;
        const beforePatch = JSON.stringify(cardkit4.cardFor());
        assert.ok(!beforePatch.includes('later-repo'), 'the terminal card went out before the slow probe landed');
        await slowFlush;
        // The late-patch callback waits for finishPromise, then writes; give it its turn.
        await new Promise((r) => setTimeout(r, 80));
        const patchedJson = JSON.stringify(cardkit4.cardFor());
        assert.ok(patchedJson.includes('later-repo') && patchedJson.includes('later-branch'), 'the finished card was patched with the late place');
        assert.equal((patchedJson.match(/"element_id":"context"/g) ?? []).length, 1, 'the patch did not duplicate the context element');
        // The patch must be a write that happened AFTER the terminal write, not part of it.
        // The terminal write is a whole-card update or a finalize batch (deletes the progress
        // bar); either way the late context write must sequence after it.
        const terminalSeqs = [
          ...cardkit4.fullUpdates.map((u) => u.sequence),
          ...cardkit4.batchCalls
            .filter((c) => c.actions.some((a) => a.action === 'delete_elements'))
            .map((c) => c.sequence),
        ];
        assert.ok(terminalSeqs.length >= 1, 'the terminal card was written');
        const latePatch = cardkit4.batchCalls.find((c) =>
          c.actions.some((a) =>
            (a.action === 'partial_update_element' && a.params.element_id === 'context' && JSON.stringify(a.params.partial_element).includes('later-repo')) ||
            (a.action === 'add_elements' && (a.params.elements ?? []).some((e) => e.element_id === 'context' && JSON.stringify(e).includes('later-repo'))),
          ),
        );
        assert.ok(latePatch, 'a context write carrying the late place exists');
        assert.ok(latePatch.sequence > Math.max(...terminalSeqs), 'the late patch sequences after the terminal write');
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
}


await test('a tier-2 long turn keeps rolling live tool output, previews and the thinking ticker', async () => {
  // The 「工具在跑却没动静」 report: tier 2 used to switch toolProgress off entirely, cap drawers at
  // 8 snapshots, drop the running preview and freeze the collapsed thinking ticker — a 20-minute
  // turn looked stuck. Tier 2 now only slows the cadence; every visible signal keeps flowing.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_long_live', flushMs: 0 });
  // Force tier 2 by turn age, exactly what a >15-minute turn sees.
  cot.createdAt = Date.now() - 16 * 60_000;
  assert.equal(cot.turnTier(), 2);

  cot.toolStarted({ callId: 'sh_long', name: 'bash', args: { command: 'npm run build:all' } });
  await settle();
  const startedEvents = openApi.eventsFor();
  assert.ok(
    startedEvents.some((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'preview-sh_long'),
    'a tier-2 running tool still gets its expandable preview',
  );

  // More than the old 8-snapshot cap: the drawer must keep rolling. Snapshots that land in one
  // flush window coalesce to the newest (overwrite semantics — the reader only ever sees the last),
  // so each round awaits the drain to prove a NEW write goes out, not a queued replacement.
  for (let i = 0; i < 12; i += 1) {
    cot.toolProgress({ callId: 'sh_long', name: 'bash', delta: `step ${i} done\n` });
    await settle();
  }
  const liveResults = openApi
    .eventsFor()
    .filter((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'live-sh_long');
  assert.ok(liveResults.length >= 12, `live output kept rolling past the old cap (${liveResults.length} >= 12)`);
  assert.ok(liveResults.at(-1).content.content.code.includes('step 11 done'), 'the latest tail is on screen');

  // The collapsed thinking ticker keeps updating at tier 2 too.
  cot.appendReasoning('### 排查构建脚本\n正在核对长任务里每个阶段的产物与耗时。');
  await settle();
  assert.ok(
    openApi
      .eventsFor()
      .some((e) => e.type === 'RUN_STARTED' && String(e.content?.input?.statusText?.thinking?.zh_cn ?? '').startsWith('正在思考 · ')),
    'the tier-2 collapsed header still shows the live thinking topic',
  );

  cot.toolFinished({ callId: 'sh_long', name: 'bash', rawResult: 'all done', durationMs: 900_000 });
  await cot.finish({ outcome: 'success', elapsedMs: 960_000, hasAnswer: true });
  assert.equal(openApi.eventsFor().at(-1).type, 'RUN_FINISHED');
});

await test('a progress flood spends only its own budget share and never triggers the shed notice', async () => {
  // Live output is decoration: with tier 2 no longer silencing it, a flood must not be what pushes
  // real tool/thought events into the shed zone. Its own 20% share runs out first, and the turn
  // budget notice must never fire from progress alone.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({
    openApi,
    chatId: 'oc_progress_budget',
    flushMs: 0,
    maxTurnBytes: 80 * 1024,
    maxTurnEvents: 45,
  });
  cot.toolStarted({ callId: 'sh_flood', name: 'bash', args: { command: 'while true; do date; done' } });
  for (let i = 0; i < 200; i += 1) {
    cot.toolProgress({ callId: 'sh_flood', name: 'bash', delta: `line ${i}\n` });
  }
  await settle();
  const events = openApi.eventsFor();
  assert.equal(
    events.some((e) => e.type === 'ACTIVITY_SNAPSHOT' && e.content.activityType === '思维链体积保护'),
    false,
    'a progress flood alone never triggers the budget shed notice',
  );
  const liveCount = events.filter((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'live-sh_flood').length;
  assert.ok(liveCount <= Math.floor(45 * 0.2) + 1, `live snapshots stayed inside their share (${liveCount})`);

  // Real events still land afterwards: the tool settles and the turn finishes cleanly.
  cot.toolFinished({ callId: 'sh_flood', name: 'bash', rawResult: 'done', durationMs: 60_000 });
  cot.appendReasoning('结论：预算保护没有被实时输出吃掉。');
  await cot.finish({ outcome: 'success', elapsedMs: 61_000, hasAnswer: true });
  const settled = openApi.eventsFor();
  assert.ok(
    settled.some((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'result-sh_flood'),
    'the real tool result still landed after the flood',
  );
  assert.equal(settled.at(-1).type, 'RUN_FINISHED');
});

await test('a contentless Claude heartbeat ticks the running row title with elapsed time', async () => {
  // claude-agent-acp renders the SDK's tool_progress beat as an in_progress update whose only
  // payload is elapsedTimeSeconds — no output text. The row must visibly tick (已运行 N) rather
  // than sit frozen for the whole tool run, throttled to one title write per 15 s.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_beat', flushMs: 0 });
  cot.toolStarted({ callId: 'sh_beat', name: 'bash', args: { command: 'npm run build:all' } });
  await settle();
  cot.toolProgress({ callId: 'sh_beat', name: 'bash', elapsedSeconds: 65 });
  await settle();
  const beats = openApi
    .eventsFor()
    .filter((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'sh_beat');
  assert.ok(beats.at(-1).content.title.includes('已运行 1分5秒'), `title ticks with elapsed (${beats.at(-1).content.title})`);

  // A second beat inside the 15 s window costs no write.
  const before = beats.length;
  cot.toolProgress({ callId: 'sh_beat', name: 'bash', elapsedSeconds: 70 });
  await settle();
  assert.equal(
    openApi.eventsFor().filter((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'sh_beat').length,
    before,
    'the heartbeat title is throttled',
  );

  // Settling replaces the ticking title with the final one — no 已运行 residue.
  cot.toolFinished({ callId: 'sh_beat', name: 'bash', rawResult: 'ok', durationMs: 90_000 });
  await cot.finish({ outcome: 'success', elapsedMs: 91_000, hasAnswer: true });
  const finalRow = [...openApi.eventsFor()]
    .reverse()
    .find((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'sh_beat');
  assert.ok(!finalRow.content.title.includes('已运行'), 'the settled title carries duration, not the running clock');
});

await test('queued overwrite-semantics events coalesce; append-semantics deltas never do', async () => {
  // One tool's START refinements and RESULT rewrites inside a flush window are replace-in-place on
  // the client: only the newest copy is ever seen, so the queued superseded copies are pure budget
  // and replay cost. Reasoning/ARGS deltas concatenate and must never be deduped.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_coalesce', flushMs: 50 });
  cot.toolStarted({ callId: 't1', name: 'bash', args: { command: 'npm test' } });
  // Refine the same tool twice more before the flush window closes.
  cot.toolStarted({ callId: 't1', name: 'bash', args: { command: 'npm test', description: '跑测试' } });
  cot.toolStarted({ callId: 't1', name: 'bash', args: { command: 'npm test', description: '跑全部测试' } });
  // Reasoning deltas in the same window must all survive.
  cot.appendReasoning('第一段推理。');
  cot.appendReasoning('第二段推理。');
  await settle();
  const events = openApi.eventsFor();
  const starts = events.filter((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 't1');
  assert.equal(starts.length, 1, 'three queued START refinements coalesce to the newest');
  assert.ok(starts[0].content.title.includes('跑全部测试'), 'the newest title is the one written');
  const reasoning = events.filter((e) => e.type === 'REASONING_MESSAGE_CONTENT').map((e) => e.content.delta).join('');
  assert.ok(reasoning.includes('第一段') && reasoning.includes('第二段'), 'append-semantics deltas are never deduped');
  await cot.finish({ outcome: 'success', elapsedMs: 1000, hasAnswer: true });
});

await test('busy-turn read-only tools fold into one batch row; edits and errors stay individual', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_rollup', flushMs: 0 });
  // Cross the busy-turn threshold with real tools first.
  for (let i = 0; i < 40; i += 1) {
    cot.toolStarted({ callId: `warm-${i}`, name: 'edit', args: { file_path: `src/f${i}.ts` } });
    cot.toolFinished({ callId: `warm-${i}`, name: 'edit', summary: '+1 −0' });
  }
  await settle();
  const before = openApi.eventsFor().length;

  // 30 read-only greps: one group row, not 30 drawers.
  for (let i = 0; i < 30; i += 1) {
    cot.toolStarted({ callId: `g-${i}`, name: 'bash', args: { command: `grep -n "pattern${i}" src/a.ts` } });
    cot.toolFinished({ callId: `g-${i}`, name: 'bash', summary: `${i + 1} 处匹配`, rawResult: `line ${i}` });
  }
  await settle();
  const events = openApi.eventsFor();
  const groupStarts = events.filter((e) => e.type === 'TOOL_CALL_START' && String(e.content.toolCallId).startsWith('rollup-'));
  assert.ok(groupStarts.length >= 1, 'the group row exists');
  const ownRows = events.filter((e) => e.type === 'TOOL_CALL_START' && String(e.content.toolCallId).startsWith('g-'));
  assert.equal(ownRows.length, 0, 'no rolled grep owns a row');
  const groupIds = new Set(groupStarts.map((e) => e.content.toolCallId));
  assert.equal(groupIds.size, 1, 'one run of consecutive reads is one group');
  // The count stays honest: 40 warm-up edits + 30 rolled greps.
  assert.equal(cot.toolCount, 70, 'rolled tools count toward the tool total');
  // The drawer carries the tail of commands.
  const groupResults = events.filter((e) => e.type === 'TOOL_CALL_RESULT' && String(e.content.messageId).startsWith('result-rollup-'));
  assert.ok(groupResults.at(-1).content.content.text.includes('pattern29'), 'the newest command is in the group drawer');

  // An edit closes the group and keeps its own row.
  cot.toolStarted({ callId: 'edit-after', name: 'edit', args: { file_path: 'src/b.ts' } });
  cot.toolFinished({ callId: 'edit-after', name: 'edit', summary: '+2 −1' });
  await settle();
  assert.ok(
    openApi.eventsFor().some((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === 'edit-after'),
    'the edit after the run owns its row',
  );

  // A new read run opens a NEW group; an error inside it breaks out into its own row.
  cot.toolStarted({ callId: 'g2-ok', name: 'bash', args: { command: 'grep -n ok src/c.ts' } });
  cot.toolFinished({ callId: 'g2-ok', name: 'bash', summary: '1 处匹配' });
  cot.toolStarted({ callId: 'g2-err', name: 'bash', args: { command: 'grep -n missing src/c.ts' } });
  cot.toolFinished({ callId: 'g2-err', name: 'bash', error: true, summary: 'exit 1' });
  await settle();
  const all = openApi.eventsFor();
  assert.ok(
    all.some((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'g2-err' && e.content.icon === 'error_colorful'),
    'the failed command breaks out with an error row',
  );
  const groups2 = new Set(all.filter((e) => e.type === 'TOOL_CALL_START' && String(e.content.toolCallId).startsWith('rollup-')).map((e) => e.content.toolCallId));
  assert.equal(groups2.size, 2, 'the second run is a second group');

  // A thought closes the open group; finish settles everything and RUN_FINISHED lands.
  cot.toolStarted({ callId: 'g3', name: 'bash', args: { command: 'cat src/d.ts' } });
  cot.appendReasoning('看完代码，结论如下。');
  cot.toolFinished({ callId: 'g3', name: 'bash', summary: '读取 10 行' });
  await cot.finish({ outcome: 'success', elapsedMs: 60_000, hasAnswer: true });
  const settled = openApi.eventsFor();
  assert.equal(settled.at(-1).type, 'RUN_FINISHED');
  const finalGroup = [...settled].reverse().find((e) => e.type === 'TOOL_CALL_START' && String(e.content.toolCallId).startsWith('rollup-'));
  assert.ok(finalGroup.content.title.includes('d.ts') && !finalGroup.content.title.includes('批量查看'), 'a singleton keeps its actual operation after phase closure');
  assert.match(settled.filter(e => e.content.messageId === `result-${finalGroup.content.toolCallId}`).at(-1).content.content.text, /读取 10 行/);
});

await test('a thought between read runs closes the group; short turns never roll', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_rollup_short', flushMs: 0 });
  // Below the threshold every tool keeps its own drawer.
  cot.toolStarted({ callId: 's1', name: 'bash', args: { command: 'grep -n a src/a.ts' } });
  cot.toolFinished({ callId: 's1', name: 'bash', summary: '1 处匹配' });
  await settle();
  assert.ok(
    openApi.eventsFor().some((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === 's1'),
    'a short turn keeps per-tool rows',
  );
  assert.equal(
    openApi.eventsFor().some((e) => String(e.content.toolCallId ?? '').startsWith('rollup-')),
    false,
    'no group below the threshold',
  );
  await cot.finish({ outcome: 'success', elapsedMs: 500, hasAnswer: true });
});

await test('Claude-shaped late-args shells roll provisionally and decide on refinement', async () => {
  // Claude's first tool_call for Bash carries no command; args stream in on later refinements.
  // The empty shell folds provisionally, the refinement decides: read-only stays, a write breaks out.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_late_args', flushMs: 0 });
  for (let i = 0; i < 40; i += 1) {
    cot.toolStarted({ callId: `w-${i}`, name: 'edit', args: { file_path: `src/f${i}.ts` } });
    cot.toolFinished({ callId: `w-${i}`, name: 'edit', summary: '+1 −0' });
  }
  await settle();

  // 30 Claude-shaped greps: empty start, refined command, finish.
  for (let i = 0; i < 30; i += 1) {
    cot.toolStarted({ callId: `lg-${i}`, name: 'Bash' });
    cot.toolStarted({ callId: `lg-${i}`, name: 'Bash', args: { command: `grep -n "p${i}" src/a.ts | head -5` } });
    cot.toolFinished({ callId: `lg-${i}`, name: 'Bash', summary: `${i + 1} 处匹配` });
  }
  await settle();
  const events = openApi.eventsFor();
  assert.equal(
    events.filter((e) => e.type === 'TOOL_CALL_START' && String(e.content.toolCallId).startsWith('lg-')).length,
    0,
    'no late-args grep leaks its own row',
  );
  const groupIds = new Set(events.filter((e) => e.type === 'TOOL_CALL_START' && String(e.content.toolCallId).startsWith('rollup-')).map((e) => e.content.toolCallId));
  assert.equal(groupIds.size, 1, 'all 30 fold into one group');
  assert.equal(cot.toolCount, 70, 'the count stays honest');
  const drawer = events.filter((e) => e.type === 'TOOL_CALL_RESULT' && String(e.content.messageId).startsWith('result-rollup-')).at(-1);
  assert.ok(drawer.content.content.text.includes('p29'), 'the refined command reaches the group drawer');

  // A provisional shell whose refinement is a WRITE breaks out into its own row.
  cot.toolStarted({ callId: 'late-write', name: 'Bash' });
  cot.toolStarted({ callId: 'late-write', name: 'Bash', args: { command: 'sed -i "s/a/b/" src/a.ts' } });
  cot.toolFinished({ callId: 'late-write', name: 'Bash', summary: '已替换' });
  await settle();
  const after = openApi.eventsFor();
  assert.ok(
    after.some((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'late-write'),
    'the write breaks out with its own row',
  );
  const groups2 = new Set(after.filter((e) => e.type === 'TOOL_CALL_START' && String(e.content.toolCallId).startsWith('rollup-')).map((e) => e.content.toolCallId));
  assert.equal(groups2.size, 1, 'the breakout closes the group without opening a new one');

  const batchTitle = after.filter(e => e.type === 'TOOL_CALL_START' && groupIds.has(e.content.toolCallId)).at(-1).content.title;
  assert.match(batchTitle, /30 次/);
  cot.toolStarted({ callId: 'isolated-write', name: 'Bash' });
  await settle();
  cot.toolStarted({ callId: 'isolated-write', name: 'Bash', args: { command: 'npm test' } });
  cot.toolFinished({ callId: 'isolated-write', name: 'Bash', summary: 'ok' });

  // A provisional shell that never learns its command surfaces honestly at finish.
  cot.toolStarted({ callId: 'never-args', name: 'Bash' });
  await cot.finish({ outcome: 'success', elapsedMs: 60_000, hasAnswer: true });
  const settled = openApi.eventsFor();
  assert.ok(!settled.some(e => String(e.content.toolCallId ?? '').startsWith('rollup-') && !groupIds.has(e.content.toolCallId)), 'no ghost batch for isolated or undecided shells');
  assert.ok(
    settled.some((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'never-args'),
    'an undecided shell is not buried in the read batch',
  );
  assert.equal(settled.at(-1).type, 'RUN_FINISHED');
});

await test('a delta-carrying TOOL_CALL_CHUNK never coalesces with a later refinement', async () => {
  // CHUNK expands to START+ARGS+END on the client and its delta APPENDS. Replacing a queued
  // delta-carrying chunk with a refinement would silently drop the first args copy; replacing a
  // delta-free refinement with a delta-carrying chunk would double-append. Only delta-free
  // refinements may overwrite each other.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_chunk_coalesce', flushMs: 50 });
  // First surface carries args (delta). A same-window refinement carries a new title.
  cot.toolStarted({ callId: 'tc1', name: 'bash', args: { command: 'echo one' } });
  cot.toolStarted({ callId: 'tc1', name: 'bash', args: { command: 'echo one', description: ' refinement' } });
  await settle();
  const events = openApi.eventsFor();
  const chunks = events.filter((e) => e.type === 'TOOL_CALL_CHUNK' && e.content.toolCallId === 'tc1');
  const starts = events.filter((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'tc1');
  // The delta-carrying chunk survived, and the refinement rode as its own overwrite event.
  assert.equal(chunks.length, 1, 'the args-carrying chunk is never replaced');
  assert.ok(chunks[0].content.delta.includes('echo one'), 'the first args copy is intact');
  assert.equal(starts.length, 1, 'the refinement is a separate START overwrite');
  assert.ok(starts[0].content.title.includes('refinement'), 'the newest title still lands');
  await cot.finish({ outcome: 'success', elapsedMs: 500, hasAnswer: true });
});

await test('a long planless thoughtless tool run is split into phases by activity rows', async () => {
  // The reported shape: Claude omitted thinking + no update_plan → 100 consecutive tool blocks →
  // the client folds them into ONE 「已调用 102 次工具」 blob. Every 25 tools an ACTIVITY_SNAPSHOT
  // names the stretch and breaks the fold; thoughts/notes/plan rows reset the counter.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_phase', cwd: '/work/dataflow', flushMs: 0 });
  // The wall-clock floor spaces separators 20s apart; a synchronous burst only owes the first.
  // Backdate it so the test exercises the count-driven splits without waiting real time.
  cot.lastPhaseAt = Date.now() - 60_000;
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => (clock += 1_000); // each call advances 1s: 25 tools ≈ 50s > the 20s floor
  try {
  // 60 write-ish tools (never rolled): each keeps its own row, no thoughts between them.
  for (let i = 0; i < 60; i += 1) {
    const name = i % 2 ? 'edit' : 'bash';
    const args = i % 2 ? { file_path: '/work/dataflow/test.py' } : { command: `python3 probe${i}.py`, cwd: '/work/dataflow' };
    cot.toolStarted({ callId: `p-${i}`, name, args });
    cot.toolFinished({ callId: `p-${i}`, name, summary: 'ok' });
  }
  await settle();
  const events = openApi.eventsFor();
  const phases = events.filter((e) => e.type === 'ACTIVITY_SNAPSHOT' && String(e.content.messageId).startsWith('phase-'));
  assert.equal(phases.length, 2, '60 tools → separators at 25 and 50');
  assert.ok(phases.every((e) => e.content.content === ''), 'mixed phases show the title without a mechanism notice');
  assert.ok(phases[0].content.activityType.includes('命令行'), 'the phase names the dominant work');
  assert.ok(phases[0].content.activityType.includes('dataflow'), 'and where it happens');
  // Positional check: each phase row sits between tool blocks, never adjacent to another phase.
  const kinds = events.map((e) => e.type === 'ACTIVITY_SNAPSHOT' && String(e.content.messageId).startsWith('phase-') ? 'P' : (e.type.startsWith('TOOL_CALL') ? 'T' : 'O'));
  assert.ok(!kinds.join('').includes('PP'), 'phase rows never stack');
  // The phase row does not count as tool work.
  assert.equal(cot.toolCount, 60, 'separators are not tools');

  // A thought resets the counter: 20 more tools after it must NOT trigger a third separator.
  cot.appendReasoning('换个思路，先验证 schema。');
  for (let i = 60; i < 80; i += 1) {
    cot.toolStarted({ callId: `p-${i}`, name: 'bash', args: { command: `python3 probe${i}.py` } });
    cot.toolFinished({ callId: `p-${i}`, name: 'bash', summary: 'ok' });
  }
  await settle();
  const phases2 = openApi.eventsFor().filter((e) => e.type === 'ACTIVITY_SNAPSHOT' && String(e.content.messageId).startsWith('phase-'));
  assert.equal(phases2.length, 2, 'a real thought already split the group; no redundant separator');
  await cot.finish({ outcome: 'success', elapsedMs: 60_000, hasAnswer: true });
  } finally {
    Date.now = realNow;
  }
});

await test('consecutive same-tool calls fold into one ×N row; the drawer keeps every call in order', async () => {
  // The reported shape: twenty identical `mcp__mcphub__call_tool → steroid_execute_code` rows in a
  // row. The second identical call turns the first call's row into a ×N counter; every call still
  // counts, and the run drawer lists them in start order with duration + summary.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_repeat', flushMs: 0 });
  const NAME = 'mcp__mcphub__call_tool';
  const argsOf = (i) => ({ toolName: 'mcp-steroid-steroid_execute_code', arguments: { code: `probe${i}` } });
  for (let i = 0; i < 6; i += 1) {
    cot.toolStarted({ callId: `x-${i}`, name: NAME, args: argsOf(i) });
    cot.toolFinished({ callId: `x-${i}`, name: NAME, summary: `ok${i}`, durationMs: 4_000 + i * 100 });
  }
  await settle();
  const events = openApi.eventsFor();
  // One timeline row: the first call's id is the run's row; no later call owns a block.
  for (let i = 1; i < 6; i += 1) {
    assert.equal(
      events.some((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === `x-${i}`),
      false,
      `call ${i} owns no row of its own`,
    );
  }
  const rowStarts = events.filter((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === 'x-0');
  assert.ok(rowStarts.at(-1).content.title.includes('×6'), 'the row carries the final count');
  assert.ok(rowStarts.at(-1).content.title.includes('steroid · execute_code'), 'the MCP target is prettified, not the wrapper name');
  assert.equal(cot.toolCount, 6, 'every folded call still counts as tool work');
  // The drawer lists all six in call order with durations.
  const drawer = events.filter((e) => e.type === 'TOOL_CALL_RESULT' && e.content.messageId === 'repeat-x-0').at(-1);
  const text = drawer.content.content.text;
  assert.ok(text.indexOf('ok0') < text.indexOf('ok5'), 'call order preserved');
  assert.ok(!text.includes('运行中'), 'no stranded placeholder once every call settled');
  assert.ok(text.includes('4s') || text.includes('4.0s'), 'durations reach the drawer');

  // A different tool closes the run and keeps its own row; the next same-tool call starts fresh.
  cot.toolStarted({ callId: 'other', name: 'bash', args: { command: 'npm test' } });
  cot.toolFinished({ callId: 'other', name: 'bash', summary: 'ok' });
  cot.toolStarted({ callId: 'y-0', name: NAME, args: argsOf(9) });
  cot.toolFinished({ callId: 'y-0', name: NAME, summary: 'ok9' });
  await settle();
  const after = openApi.eventsFor();
  assert.ok(after.some((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === 'other'), 'the interrupting tool owns its row');
  const closed = [...after].reverse().find((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'x-0');
  assert.ok(closed.content.title.includes('×6'), 'the closed run keeps its count');
  assert.ok(!closed.content.title.includes('×7'), 'a new run never inherits the old counter');
  await cot.finish({ outcome: 'success', elapsedMs: 30_000, hasAnswer: true });
});

await test('a failed call in a repeat run breaks out with its own error row and ends the run', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_repeat_err', flushMs: 0 });
  const NAME = 'mcp__mcphub__call_tool';
  const args = { toolName: 'mcp-steroid-steroid_execute_code' };
  cot.toolStarted({ callId: 'e-0', name: NAME, args });
  cot.toolFinished({ callId: 'e-0', name: NAME, summary: 'ok' });
  cot.toolStarted({ callId: 'e-1', name: NAME, args });
  cot.toolFinished({ callId: 'e-1', name: NAME, error: true, summary: 'boom' });
  cot.toolStarted({ callId: 'e-2', name: NAME, args });
  cot.toolFinished({ callId: 'e-2', name: NAME, summary: 'ok again' });
  await settle();
  const events = openApi.eventsFor();
  const errRow = [...events].reverse().find((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'e-1');
  assert.ok(errRow && errRow.content.icon === 'error_colorful', 'the failure owns a red row');
  const closedRun = events.filter((e) => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'e-0').at(-1);
  assert.ok(closedRun.content.title.includes('×2') && closedRun.content.title.includes('1 次失败'), 'the run settles with count + failure tally');
  assert.ok(events.some((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === 'e-2'), 'the post-error call starts a fresh run');
  const lastE2 = [...events].reverse().find((e) => ['TOOL_CALL_START', 'TOOL_CALL_CHUNK'].includes(e.type) && e.content.toolCallId === 'e-2');
  assert.match(events.filter(e => e.content.messageId === 'repeat-e-0').at(-1).content.content.text, /✗.*boom/);
  assert.ok(!lastE2.content.title.includes('×3'), 'no counter carried across the failure');
  await cot.finish({ outcome: 'success', elapsedMs: 10_000, hasAnswer: true });
});

await test('a long same-tool run gets a phase row that names the run instead of the generic notice', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_repeat_phase', flushMs: 0 });
  cot.lastPhaseAt = Date.now() - 60_000;
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => (clock += 1_000);
  try {
    const NAME = 'mcp__mcphub__call_tool';
    for (let i = 0; i < 30; i += 1) {
      cot.toolStarted({ callId: `p-${i}`, name: NAME, args: { toolName: 'mcp-steroid-steroid_execute_code' } });
      cot.toolFinished({ callId: `p-${i}`, name: NAME, summary: 'ok' });
    }
    await settle();
    const phases = openApi.eventsFor().filter((e) => e.type === 'ACTIVITY_SNAPSHOT' && String(e.content.messageId).startsWith('phase-'));
    assert.equal(phases.length, 1, '30 same-tool calls owe one separator');
    assert.ok(phases[0].content.content.includes('连续调用'), 'the phase body names the repeated run');
    assert.ok(phases[0].content.content.includes('steroid · execute_code'), 'with its target');
    assert.ok(!phases[0].content.content.includes('按阶段分段展示'), 'the generic mechanism notice is gone for a folded run');
    await cot.finish({ outcome: 'success', elapsedMs: 60_000, hasAnswer: true });
  } finally {
    Date.now = realNow;
  }
});

await test('a singleton tool call renders exactly as an unfolded row — no ×1, no repeat drawer', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_single', flushMs: 0 });
  cot.toolStarted({ callId: 's-0', name: 'bash', args: { command: 'npm test' } });
  cot.toolFinished({ callId: 's-0', name: 'bash', summary: 'ok', durationMs: 2_000 });
  cot.appendReasoning('接下来看结果。');
  await cot.finish({ outcome: 'success', elapsedMs: 5_000, hasAnswer: true });
  const events = openApi.eventsFor();
  const starts = events.filter((e) => (e.type === 'TOOL_CALL_START' || e.type === 'TOOL_CALL_CHUNK') && e.content.toolCallId === 's-0');
  assert.ok(starts.every((e) => !String(e.content.title).includes('×')), 'a lone call never shows a counter');
  assert.equal(events.some((e) => String(e.content.messageId ?? '').startsWith('repeat-')), false, 'no repeat drawer for a singleton');
});

await test('a long ×N drawer stays a fenced ledger: no frozen placeholders, no swallowed lines, hard breaks', async () => {
  // The live ×17 report: eight frozen 「… — 运行中」 lines and titles merged into one run-on
  // paragraph. Three causes, three invariants:
  //  1. mid-run tail shifts reindexed slots and late finishes overwrote settled lines → every
  //     settled call keeps its line; trimming happens only at render;
  //  2. a clamped title could end inside a code span and the stray backtick swallowed the next
  //     line → drawer lines carry no backticks at all;
  //  3. plain-text Markdown collapses single newlines → the drawer is a fenced block.
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_ledger', flushMs: 0 });
  const cmds = ['grep -rn "slice(0, 3)\\|sli" src/a.ts', 'grep -rln "TaskTuningCard\\|OR" src/b.ts'];
  for (let i = 0; i < 17; i += 1) {
    cot.toolStarted({ callId: `b-${i}`, name: 'Bash' });
    cot.toolStarted({ callId: `b-${i}`, name: 'Bash', args: { command: cmds[i % 2], description: i % 2 ? 'Find tuning card tests' : 'Check tests and embedded' } });
    cot.toolFinished({ callId: `b-${i}`, name: 'Bash', summary: 'console ==== 33:const props', durationMs: 900 + i });
  }
  await settle();
  const drawer = openApi.eventsFor().filter((e) => e.type === 'TOOL_CALL_RESULT' && String(e.content.messageId).startsWith('repeat-')).at(-1);
  const text = drawer.content.content.text;
  assert.ok(text.startsWith('```'), 'the drawer is a fenced block, not collapsible prose');
  assert.ok(!text.includes('运行中'), 'every call settled: no frozen running placeholder');
  assert.ok(!text.replace(/^```.*$/gm, '').includes('`'), 'no stray backtick can swallow the next line');
  assert.ok(text.includes('前 7 次已省略'), '17 calls, 10 shown, 7 omitted');
  const lines = text.split('\n').filter((l) => l.startsWith('·'));
  assert.equal(lines.length, 10, 'exactly the tail window of lines');
  assert.ok(lines.every((l) => l.includes('grep -r')), 'every line is a real command, not a placeholder');
  assert.ok(lines[0].includes('Find tuning card tests'), 'call order preserved (call 7 is odd → Find)');
  await cot.finish({ outcome: 'success', elapsedMs: 20_000, hasAnswer: true });
});

await test('out-of-order finishes keep call order in the ×N drawer; an unreturned call says so at close', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_parallel', flushMs: 0 });
  // Root starts, then two more same-tool calls start before the root finishes (parallel dispatch
  // shape): the root settles LAST and must still land in slot 0, not appended at the end.
  cot.toolStarted({ callId: 'p-0', name: 'read', args: { file_path: 'a.ts' } });
  cot.toolStarted({ callId: 'p-1', name: 'read', args: { file_path: 'b.ts' } });
  cot.toolFinished({ callId: 'p-1', name: 'read', summary: '读取 20 行' });
  cot.toolStarted({ callId: 'p-2', name: 'read', args: { file_path: 'c.ts' } });
  cot.toolFinished({ callId: 'p-0', name: 'read', summary: '读取 10 行' });
  // p-2 never reports back; the turn ends. Its slot must read 「未返回」, not a live 「运行中」.
  await cot.finish({ outcome: 'success', elapsedMs: 8_000, hasAnswer: true });
  const drawer = openApi.eventsFor().filter((e) => e.type === 'TOOL_CALL_RESULT' && String(e.content.messageId).startsWith('repeat-')).at(-1);
  const text = drawer.content.content.text;
  assert.ok(text.indexOf('a.ts') < text.indexOf('b.ts'), 'the late root keeps slot 0');
  assert.ok(text.includes('未返回'), 'the unreturned call is honest at close');
  assert.ok(!text.includes('运行中'), 'no live-looking placeholder on a finished card');
});

await test('parallel reads count only evicted results and keep dispatch order across a phase', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_batch_parallel', flushMs: 0 });
  cot.toolCount = 40;
  for (let i = 0; i < 12; i++) cot.toolStarted({ callId: `r${i}`, name: 'read', args: { file_path: `file${i}.ts` } });
  cot.appendReasoning('开始下一阶段');
  const drawer = () => openApi.eventsFor().filter(e => e.content.messageId === 'result-rollup-1').at(-1).content.content.text;
  cot.toolFinished({ callId: 'r11', name: 'read', summary: 'summary11' });
  await settle();
  assert.match(drawer(), /summary11/);
  assert.doesNotMatch(drawer(), /已省略/);
  for (let i = 10; i >= 0; i--) cot.toolFinished({ callId: `r${i}`, name: 'read', summary: `summary${i}` });
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.match(drawer(), /前 2 次已省略/);
  assert.deepEqual(drawer().match(/file\d+\.ts/g), Array.from({ length: 10 }, (_, i) => `file${i + 2}.ts`));
});

await test('hidden pending repeat slots are not omitted results', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_repeat_pending', flushMs: 0 });
  for (let i = 0; i < 12; i++) cot.toolStarted({ callId: `read${i}`, name: 'read', args: { file_path: `${i}.ts` } });
  cot.toolFinished({ callId: 'read11', name: 'read', summary: 'last' });
  await settle();
  const drawer = () => openApi.eventsFor().filter(e => e.content.messageId === 'repeat-read0').at(-1).content.content.text;
  assert.doesNotMatch(drawer(), /已省略/);
  cot.toolFinished({ callId: 'read0', name: 'read', summary: 'first' });
  await settle();
  assert.match(drawer(), /first/);
  assert.doesNotMatch(drawer(), /已省略/);
  await cot.finish({ outcome: 'success', hasAnswer: true });
  assert.match(drawer(), /前 2 次已省略/);
  assert.match(drawer(), /未返回/);
});

await test('late root and failed member finish into their closed repeat group', async () => {
  const openApi = new RecordingCotOpenApi();
  const cot = new FeishuLiveCot({ openApi, chatId: 'oc_repeat_closed', flushMs: 0 });
  for (const id of ['root', 'child']) cot.toolStarted({ callId: id, name: 'read', args: { file_path: `${id}.ts` } });
  cot.toolStarted({ callId: 'other', name: 'edit', args: { file_path: 'elsewhere.ts' } });
  cot.toolFinished({ callId: 'child', name: 'read', error: true, summary: 'late failure' });
  cot.toolFinished({ callId: 'root', name: 'read', summary: 'late success' });
  await cot.finish({ outcome: 'success', hasAnswer: true });
  const events = openApi.eventsFor();
  assert.match(events.filter(e => e.content.messageId === 'repeat-root').at(-1).content.content.text, /root\.ts.*late success[\s\S]*✗.*child\.ts.*late failure/);
  assert.match(events.filter(e => e.type === 'TOOL_CALL_START' && e.content.toolCallId === 'root').at(-1).content.title, /×2.*1 次失败/);
});

await test('terminal output links become tappable capsules; noise links stay out', async () => {
  const { cotToolResultVolumes } = await import('../dist/channels/feishu/bridge/reply/cot.js');
  const raw = [
    'task submitted: https://dataflow.example.com/api/tasks/7710615104366071052',
    'see doc https://docs.example.com/wiki/ABCdef123',
    'registry noise: https://registry.npmjs.org/lodash',
    'local probe: http://127.0.0.1:8265/api/jobs',
  ].join('\n');
  const vols = cotToolResultVolumes('bash', { command: 'python3 submit.py' }, raw, 'ok', false, { compact: true });
  const first = vols[0];
  assert.ok(Array.isArray(first), 'links prepend a capsule list to the terminal block');
  assert.equal(first[0].type, 'list');
  const links = first[0].items;
  assert.equal(links.length, 2, 'dashboard + doc survive; registry and localhost are filtered');
  assert.ok(links[0].link.includes('dataflow.example.com'));
  assert.ok(links[0].text.includes('77106151'), 'the capsule label names the task id');
  assert.equal(links[0].icon, 'task');
  assert.equal(links[1].icon, 'doc');
  assert.equal(first[1].type, 'code');
  assert.equal(first[1].language, 'bash');
  // No worthy links → plain terminal block, no empty list.
  const plain = cotToolResultVolumes('bash', { command: 'ls' }, 'a.ts\nb.ts', '2 项', false, { compact: true });
  assert.equal(plain[0].type, 'code');
});

finish();
