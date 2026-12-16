#!/usr/bin/env node
/**
 * Send every card this channel can draw to one Feishu chat, numbered and labelled, for a design
 * review on the real client.
 *
 * `scripts/preview.mjs` draws the same cards offline with an approximate renderer; this sends them
 * through the real CardKit endpoints, so what arrives is exactly what Feishu draws. It reuses
 * preview's card list (real builders, a real `ReplyManager` turn for the streaming cards) and adds
 * the cards preview does not cover: plan progress, background tasks, group binding, engine and
 * update panels, the lark-cli card, the queue editor, the directory browser and the HITL end states.
 *
 *   node scripts/mock-all-cards.mjs <chat_id> [--only <substring>] [--pick 7,11] [--dry]
 *
 * `--dry` builds every card and prints the list without sending. Each card is preceded by a short
 * text message naming it, so the chat reads as a numbered catalogue.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const chatId = args.find((a) => a.startsWith('oc_'));
const dry = args.includes('--dry');
const onlyAt = args.indexOf('--only');
const only = onlyAt >= 0 ? args[onlyAt + 1] : undefined;
const pickAt = args.indexOf('--pick');
const pick = pickAt >= 0 ? new Set(args[pickAt + 1].split(',').map(Number)) : undefined;
if (!chatId && !dry) {
  console.error('usage: node scripts/mock-all-cards.mjs <chat_id> [--only <substring>] [--dry]');
  process.exit(2);
}

const { streamingCards, commandCards } = await import('./preview.mjs');
const { ReplyManager } = await import('../dist/channels/feishu/bridge/reply/index.js');
const { resolveConfig } = await import('../dist/shared/config.js');
const { bindEngineCard, bindWorkspaceCard, bindSessionCard, bindConfirmCard, bindDoneCard, groupCreatedCard, groupNoticeCard } =
  await import('../dist/channels/feishu/cards/group.js');
const { approvalExpiredCard, questionAnsweredCard, questionExpiredCard } = await import('../dist/channels/feishu/cards/hitl.js');
const { closedPanelCard } = await import('../dist/channels/feishu/cards/notice.js');
const { engineCard, updateCard, welcomeCard, dirBrowserCard } = await import('../dist/channels/feishu/cards/picker/index.js');
const { cliCard } = await import('../dist/channels/feishu/cards/cli.js');
const { queueEditCard } = await import('../dist/channels/feishu/cards/stream/queue.js');

const KEY = 'oc_preview_chat';
const scope = { conversationKey: KEY, sessionId: 'session-preview' };
const quietLog = { info() {}, warn() {}, error() {}, debug() {}, scope() { return this; }, setLevel() {} };
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** A cardkit that keeps the card instead of sending it, applying frames the way CardKit does. */
class CaptureCardKit {
  constructor() {
    this.cards = new Map();
    this.n = 0;
    this.ready = true;
  }
  async open(card) {
    const cardId = `card_${++this.n}`;
    this.cards.set(cardId, structuredClone(card));
    return { cardId, messageId: `om_${this.n}` };
  }
  find(card, id, withParent = false) {
    const walk = (list) => {
      for (const element of list ?? []) {
        if (element?.element_id === id) return withParent ? { element, parent: list } : element;
        const found = walk([...(element?.elements ?? []), ...(element?.columns ?? []).flatMap((c) => c.elements ?? [])]);
        if (found) return found;
      }
      return undefined;
    };
    return walk(card?.body?.elements ?? []);
  }
  async batchUpdate(cardId, actions) {
    const card = this.cards.get(cardId);
    for (const action of actions ?? []) {
      const p = action?.params ?? {};
      if (action.action === 'add_elements') {
        const target = p.target_element_id ? this.find(card, p.target_element_id, true) : undefined;
        if (target && p.type === 'insert_before') target.parent.splice(target.parent.indexOf(target.element), 0, ...(p.elements ?? []));
        else card.body.elements.push(...(p.elements ?? []));
      } else if (action.action === 'partial_update_element') {
        const found = this.find(card, p.element_id);
        if (found && p.partial_element) Object.assign(found, p.partial_element);
      } else if (action.action === 'delete_elements') {
        for (const id of p.element_ids ?? []) {
          const found = this.find(card, id, true);
          if (found) found.parent.splice(found.parent.indexOf(found.element), 1);
        }
      }
    }
  }
  async setElement(cardId, id, content) {
    const found = this.find(this.cards.get(cardId), id);
    if (found) found.content = content;
  }
  async insertElements(cardId, _at, _target, elements) {
    this.cards.get(cardId).body.elements.push(...(elements ?? []));
  }
  async deleteElement(cardId, id) {
    const found = this.find(this.cards.get(cardId), id, true);
    if (found) found.parent.splice(found.parent.indexOf(found.element), 1);
  }
  async updateCardFull(cardId, card) {
    this.cards.set(cardId, structuredClone(card));
  }
  async updateSettings() {}
  async settleTypewriter() {}
  async finishStreaming() {}
}

/** Run one scripted turn through a real ReplyManager and return the card it drew. */
async function turn(script) {
  const cardkit = new CaptureCardKit();
  const replies = new ReplyManager({
    config: resolveConfig({}),
    log: quietLog,
    connection: { channel: { rawClient: {} } },
    router: {},
    cardkit,
    trail: { record() {}, recordAlways() {}, recordFailure() {} },
  });
  replies.ensure({ conversationKey: KEY, sessionId: 'session-preview' });
  await settle();
  await script(replies);
  await settle();
  return cardkit.cards.get('card_1');
}

const plan = (n, done) =>
  Array.from({ length: n }, (_, i) => ({
    content: ['梳理现有实现', '修改数据层', '测试、门禁与端到端验证', '更新文档', '提交 MR'][i % 5] + (n > 5 ? ` ${i + 1}` : ''),
    status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending',
  }));

const engines = [
  { id: 'dsh', name: 'DeepSeek Harness', description: '内置 DeepSeek Harness 引擎（完整技能、工作区与审批流）' },
  { id: 'claude', name: 'Claude Code', description: '本机 Claude Code 引擎' },
  { id: 'cursor', name: 'Cursor', description: '本机 Cursor Agent CLI 引擎' },
  { id: 'codex', name: 'Codex', description: '本机 Codex CLI 引擎' },
  { id: 'kiro', name: 'Kiro', description: '本机 Kiro CLI 引擎' },
  { id: 'qoder', name: 'Qoder', description: '本机 Qoder CLI 引擎' },
];
const workspaces = [
  { id: 'ws1', title: 'dsh-plugin-feishu', path: '/Users/example/Desktop/projects/agent-run/dsh-plugin-feishu' },
  { id: 'ws2', title: 'IT Portal', path: '/Users/example/Desktop/projects/IT_Portal' },
];
const sessions = [
  { sessionId: 'session-preview', title: '审批超时挂死 83 分钟', updatedAt: Date.now() - 120e3, model: 'deepseek-v4.1-flash' },
  { sessionId: 's2', title: '把流式卡片的心跳从 10s 改成 2s', updatedAt: Date.now() - 5400e3, model: 'claude-sonnet-4.5' },
];

async function extraCards() {
  return [
    {
      name: '流式卡 · 计划进度（5 步，第 3 步进行中）',
      note: '模型写了计划（TodoWrite / plan）后出现在回复卡上，随步骤推进实时更新',
      card: await turn(async (r) => {
        r.appendText(KEY, '我按计划一步步来。');
        r.setTodos(KEY, plan(5, 2));
      }),
    },
    {
      name: '流式卡 · 计划进度（20 步）',
      note: '一步一格，最多 20 格',
      card: await turn(async (r) => {
        r.appendText(KEY, '这是一个长计划。');
        r.setTodos(KEY, plan(20, 8));
      }),
    },
    {
      name: '流式卡 · 计划进度（61 步）',
      note: '超过 20 步时每格代表一段步骤，数字以文字为准',
      card: await turn(async (r) => {
        r.appendText(KEY, '这是一个超长计划。');
        r.setTodos(KEY, plan(61, 54));
      }),
    },
    {
      name: '终态卡 · 计划未做完',
      note: '回合结束后的计划汇总：「计划 N 步 · 完成 M 步」+「其余 K 步未执行」',
      card: await turn(async (r) => {
        r.setTodos(KEY, plan(5, 3));
        r.appendText(KEY, '前三步做完了，剩下的下一轮继续。');
        r.finalize(KEY, { reason: 'completed' });
      }),
    },
    {
      name: '流式卡 · 后台任务',
      note: '模型把命令放到后台运行（Claude 的 asyncTasks），回复卡上的折叠面板显示数量和状态，可单独停止',
      card: await turn(async (r) => {
        r.appendText(KEY, '测试放后台跑，我先看别的。');
        r.setBgTasks(KEY, [
          { id: 't1', name: 'npm test -- --watch=false', state: 'running', spawnedAt: Date.now() - 95_000 },
          { id: 't2', name: 'npm run build', state: 'completed', spawnedAt: Date.now() - 300_000 },
        ]);
      }),
    },
    {
      name: '流式卡 · 插话已送达',
      note: '回合进行中又发了一条消息，被注入到当前回合（steer）时的提示',
      card: await turn(async (r) => {
        r.appendText(KEY, '正在改代码……');
        r.noteSteering(KEY, { text: '顺便把 lint 也跑一下', queued: false });
      }),
    },
    {
      name: '流式卡 · 上下文压缩 / 重试 / 模型未生效',
      note: '回合中途的三类提示：自动压缩上下文、网络重试、请求的模型没切过去',
      card: await turn(async (r) => {
        r.appendText(KEY, '继续处理中。');
        r.noteCompaction(KEY, 182_000);
        r.noteRetry(KEY, '上游 502，3 秒后重试');
        r.noteModelApply(KEY, '该模型不可用，本轮沿用上一个模型');
      }),
    },
    { name: '审批卡 · 已超时', note: '审批没人处理，超时后按未批准处理', card: approvalExpiredCard() },
    { name: '提问卡 · 已回答', note: '提问表单提交后的终态', card: questionAnsweredCard('迁移方式：在线迁移（推荐）；目录：lib/bridge、scripts') },
    { name: '提问卡 · 已过期', note: '提问没人回答，超时后的终态', card: questionExpiredCard() },
    {
      name: '/engine · 引擎选择',
      note: '六个引擎的状态、当前引擎、离线引擎的安装步骤',
      card: engineCard({
        engines,
        active: 'claude',
        defaultId: 'dsh',
        engineStatuses: {
          dsh: { online: true, version: '0.6.10' },
          claude: { online: true, version: '2.1.317' },
          cursor: { online: true, version: '2026.11.20' },
          codex: { online: false, detail: '未检测到 codex 命令行' },
          kiro: { online: true, version: '1.24.0' },
          qoder: { online: true, version: '1.1.89' },
        },
        canInstall: true,
        scope,
      }),
    },
    {
      name: '群绑定 · 第 1 步 选引擎',
      note: '把一个群绑定到会话的向导，第一步',
      card: bindEngineCard({
        engines,
        activeEngine: 'claude',
        engineStatuses: { dsh: { online: true }, claude: { online: true, version: '2.1.317' }, codex: { online: false } },
        scope,
      }),
    },
    { name: '群绑定 · 第 2 步 选工作区', note: '', card: bindWorkspaceCard({ workspaces, engine: 'claude', scope }) },
    { name: '群绑定 · 第 3 步 选会话', note: '新建一段，或接管已有会话', card: bindSessionCard({ workspace: workspaces[0], sessions, engine: 'claude', scope }) },
    { name: '群绑定 · 确认', note: '', card: bindConfirmCard({ workspace: workspaces[0], session: sessions[0], engine: 'claude', scope }) },
    { name: '群绑定 · 完成', note: '', card: bindDoneCard({ name: '审批超时挂死 83 分钟', workspace: workspaces[0], sessionId: 'session-preview', appLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_preview', scope }) },
    { name: '会话群 · 已建群', note: '在私聊里给一段会话建群后的回执', card: groupCreatedCard({ name: '审批超时挂死 83 分钟', chatId: 'oc_preview', appLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_preview', sessionId: 'session-preview', workspace: workspaces[0], scope }) },
    { name: '会话群 · 群内提示', note: '群里的通用提示卡，带跳转', card: groupNoticeCard({ title: '这个群还没有绑定会话', text: '发送 /bind 选一段会话，或直接发消息新建。', tone: 'info', scope }) },
    {
      name: '/update · 版本更新',
      note: '有新版本时：当前 / 最新版本、自动更新开关、一键更新',
      card: updateCard({ currentVersion: '0.13.0', currentBuildId: '0.13.0+45119ac', latestVersion: '0.13.1', latestBuildId: '0.13.1+0d1bf61', hasUpdate: true, autoUpdate: false, scope }),
    },
    {
      name: '欢迎卡',
      note: '首次和机器人私聊时发送：默认引擎、工作区和使用指南',
      card: welcomeCard({
        version: '0.13.0+45119ac',
        defaultEngine: 'claude',
        defaultWorkspace: workspaces[0].path,
        engines: { dsh: { label: 'DeepSeek Harness', online: true, version: '0.6.10' }, claude: { label: 'Claude Code', online: true, version: '2.1.317' } },
      }),
    },
    {
      name: '/cli · 飞书 CLI 授权',
      note: '本机 lark-cli 的安装、绑定与用户授权状态，等待扫码授权时的样子',
      card: cliCard({
        scope,
        appId: 'cli_aafa87bc2d39dbe9',
        installed: true,
        profile: 'feishu-gateway',
        bound: true,
        loggedIn: false,
        pending: { url: 'https://accounts.feishu.cn/oauth/v1/device', state: 'waiting', base: true, live: true },
      }),
    },
    {
      name: '队列 · 编辑排队消息',
      note: '点排队消息的「编辑」后弹出的表单',
      card: queueEditCard({
        item: { id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] },
        rows: [
          { id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] },
          { id: 'm2', content: [{ type: 'text', text: '还有两处没改' }] },
        ],
        running: true,
        scope,
      }),
    },
    {
      name: '工作区 · 目录浏览',
      note: '新建工作区时浏览本机目录：当前目录信息、子目录、发现的项目',
      card: dirBrowserCard({
        inspection: {
          path: '/Users/example/Desktop/projects',
          name: 'projects',
          parentPath: '/Users/example/Desktop',
          accessible: true,
          writable: true,
          isGitRepo: false,
          totalFiles: 3,
          totalSubdirs: 4,
          canSelectAsWorkspace: true,
          subdirectories: [
            { name: 'agent-run', path: '/Users/example/Desktop/projects/agent-run', isGitRepo: false },
            { name: 'IT_Portal', path: '/Users/example/Desktop/projects/IT_Portal', isGitRepo: true },
            { name: 'docs', path: '/Users/example/Desktop/projects/docs', isGitRepo: false },
            { name: 'scripts', path: '/Users/example/Desktop/projects/scripts', isGitRepo: false },
          ],
          files: [],
          keyFiles: [],
          quickRoots: [],
        },
        discoveredProjects: [
          { path: '/Users/example/Desktop/projects/agent-run/dsh-plugin-feishu', name: 'dsh-plugin-feishu', parentName: 'agent-run', isGitRepo: true, gitBranch: 'main', registered: true },
          { path: '/Users/example/Desktop/projects/IT_Portal', name: 'IT_Portal', parentName: 'projects', isGitRepo: true, gitBranch: 'develop', registered: false },
        ],
        scope: { ...scope, clientType: 'pc' },
      }),
    },
    { name: '面板已关闭', note: '点了面板的「关闭」后留下的占位', card: closedPanelCard() },
  ];
}

const cfg = JSON.parse(readFileSync(join(homedir(), '.feishu-channel/gateway-config.json'), 'utf8'));
async function api(path, { token, body, params } = {}) {
  const url = new URL('https://open.feishu.cn' + path);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(`${path} -> ${json.code}: ${json.msg}`);
  return json.data ?? json;
}

let all = [];
for (const [source, build] of [['preview', streamingCards], ['preview', commandCards], ['extra', extraCards]]) {
  try {
    all.push(...(await build()).map((entry) => ({ ...entry, source })));
  } catch (error) {
    console.error(`BUILD FAIL ${build.name}: ${error.message}`);
  }
}
all = all.map((entry, i) => ({ ...entry, n: i + 1, total: all.length }));
if (only) all = all.filter((entry) => entry.name.includes(only));
if (pick) all = all.filter((entry) => pick.has(entry.n));

// preview.mjs uses a placeholder image key the offline renderer accepts and Feishu rejects (200570).
// Swap in an icon this app has really uploaded, so cards with vendor logos can be created.
const realIconKey = (() => {
  try {
    const keys = JSON.parse(readFileSync(join(homedir(), '.feishu-channel/feishu-image-keys.json'), 'utf8'));
    const entry = Object.entries(keys).find(([k, v]) => k.includes(':message:deepseek:') && typeof v === 'string');
    return entry?.[1];
  } catch {
    return undefined;
  }
})();
if (realIconKey) {
  all = all.map((entry) => ({ ...entry, card: entry.card && JSON.parse(JSON.stringify(entry.card).replaceAll('"img_preview"', JSON.stringify(realIconKey))) }));
}

if (dry) {
  all.forEach((entry, i) => console.log(`${String(i + 1).padStart(2)} ${entry.card ? 'ok  ' : 'MISS'} ${entry.name}`));
  process.exit(0);
}

const { tenant_access_token: token } = await api('/open-apis/auth/v3/tenant_access_token/internal', {
  body: { app_id: cfg.appId, app_secret: cfg.appSecret },
});
const send = (msgType, content) =>
  api('/open-apis/im/v1/messages', { token, params: { receive_id_type: 'chat_id' }, body: { receive_id: chatId, msg_type: msgType, content: JSON.stringify(content) } });

let ok = 0;
const failed = [];
for (const entry of all) {
  const i = entry.n - 1;
  const label = `【${entry.n}/${entry.total}】${entry.name}${entry.note ? `\n${entry.note}` : ''}`;
  try {
    if (!entry.card) throw new Error('builder returned nothing');
    const { card_id } = await api('/open-apis/cardkit/v1/cards', { token, body: { type: 'card_json', data: JSON.stringify(entry.card) } });
    await send('text', { text: label });
    await send('interactive', { type: 'card', data: { card_id } });
    ok += 1;
    console.log(`ok   ${i + 1} ${entry.name}`);
  } catch (error) {
    failed.push({ n: i + 1, name: entry.name, error: error.message });
    console.log(`FAIL ${i + 1} ${entry.name}: ${error.message}`);
  }
  await new Promise((r) => setTimeout(r, 250));
}
console.log(`\n${ok}/${all.length} sent`);
for (const f of failed) console.log(`  FAIL ${f.n} ${f.name}: ${f.error}`);
