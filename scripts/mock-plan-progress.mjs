#!/usr/bin/env node
/**
 * One-off mock: send the plan progress bar to a chat, then advance it live.
 * Uses the real card builders (streamingCard / planProgressElement) and the real cardkit
 * create + send + batchUpdate endpoints, so what renders is exactly what a turn would draw.
 *
 *   node scripts/mock-plan-progress.mjs [chat_id] [steps]
 *
 * Without a chat id it goes to the bound owner's p2p chat. `steps` defaults to 5; try 20 or 61 to
 * see a long plan fold onto twenty cells.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const cfg = JSON.parse(readFileSync(join(homedir(), '.feishu-channel/gateway-config.json'), 'utf8'));
const BASE = 'https://open.feishu.cn';

async function api(path, { method = 'POST', token, body, params } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(`${path} -> code ${json.code}: ${json.msg}`);
  // The token endpoint returns tenant_access_token at the top level, not under data.
  return json.data ?? json;
}

const { tenant_access_token: token } = await api('/open-apis/auth/v3/tenant_access_token/internal', {
  body: { app_id: cfg.appId, app_secret: cfg.appSecret },
});

const { planProgressElement, PLAN_PROGRESS_ELEMENT_ID } = await import('../dist/channels/feishu/cards/stream/plan-progress.js');
const { streamingCard } = await import('../dist/channels/feishu/cards/stream/index.js');

const chatId = process.argv[2];
const stepCount = Math.max(1, Number(process.argv[3]) || 5);
const todos = Array.from({ length: stepCount }, (_, i) => ({
  content: `演示步骤 ${i + 1}`,
  status: i < Math.floor(stepCount * 0.4) ? 'completed' : i === Math.floor(stepCount * 0.4) ? 'in_progress' : 'pending',
}));

const state = {
  todos,
  running: true,
  answer: '这是一张 **mock 演示卡**：进度条的数据来自模型计划（todo），完成一步就点亮一格，进行中的步骤算半步。\n\n下面几秒会实时推进三次。',
  statusText: '正在演示计划进度…',
  summaryText: '计划进度 mock 演示',
  scope: undefined,
};

const card = streamingCard(state);
// The streaming config the real card uses; keep typewriter off for a static demo body.
card.config.streaming_mode = false;

const { card_id: cardId } = await api('/open-apis/cardkit/v1/cards', {
  token,
  body: { type: 'card_json', data: JSON.stringify(card) },
});
console.log('card entity:', cardId);

const sent = await api('/open-apis/im/v1/messages', {
  token,
  params: { receive_id_type: chatId ? 'chat_id' : 'open_id' },
  body: {
    receive_id: chatId || cfg.boundOwnerOpenId,
    msg_type: 'interactive',
    content: JSON.stringify({ type: 'card', data: { card_id: cardId } }),
  },
});
console.log('sent message:', sent.message_id);

// Advance the plan three times, patching the progress row exactly as pushFrame would.
const advance = () => {
  const i = todos.findIndex((t) => t.status === 'in_progress');
  if (i < 0) return;
  todos[i].status = 'completed';
  if (todos[i + 1]) todos[i + 1].status = 'in_progress';
};
let seq = 1;
for (let round = 0; round < 3; round += 1) {
  await new Promise((r) => setTimeout(r, 4000));
  advance();
  const { tag, element_id, ...rest } = planProgressElement(state);
  void tag;
  void element_id;
  seq += 1;
  await api(`/open-apis/cardkit/v1/cards/${cardId}/batch_update`, {
    token,
    body: {
      sequence: seq,
      uuid: `mock-plan-${seq}`,
      actions: JSON.stringify([{ action: 'partial_update_element', params: { element_id: PLAN_PROGRESS_ELEMENT_ID, partial_element: rest } }]),
    },
  });
  console.log('patched:', todos.filter((t) => t.status === 'completed').length, '/', todos.length);
}
console.log('done');