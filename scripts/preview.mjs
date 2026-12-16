#!/usr/bin/env node
/**
 * Card preview bench: every card this channel can send, rendered offline for review.
 *
 * **Why this exists.** "Is it good-looking?" is not a question a JSON diff can answer. Every card
 * here is built by the *real* builder (`lib/cards/*`, and a real `ReplyManager` turn for the
 * streaming cards), then drawn by a small approximation of Feishu's renderer — the same palette from
 * `lib/cards/tokens.js`, the same sizes, the same element vocabulary — so a design change can be
 * looked at before it reaches anybody's chat.
 *
 * It is deliberately **not** a pixel-accurate clone: it is a review surface for hierarchy, spacing,
 * colour and copy. Where it and Feishu disagree, Feishu wins.
 *
 * Usage: node scripts/preview.mjs [out.html]   (default docs/card-preview.html)
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CARD_STYLE_COLORS } from '../dist/channels/feishu/cards/design/tokens.js';
import { helpCard, infoCard, successCard, unsupportedCommandCard, warningCard, errorCard } from '../dist/channels/feishu/cards/notice.js';
import { approvalCard, approvalPromptElements, approvalSettledCard, hitlInline, questionCard, questionPromptElements } from '../dist/channels/feishu/cards/hitl.js';
import { envCard, modelPickerCard, presetCard, placeCard, replyModeCard, settingsCard, skillCard, statusCard } from '../dist/channels/feishu/cards/picker/index.js';
import { groupInfoCard, groupJumpListCard } from '../dist/channels/feishu/cards/group.js';
import { COMMANDS } from '../dist/channels/feishu/commands/parser.js';
import { ReplyManager } from '../dist/channels/feishu/bridge/reply/index.js';
import { resolveConfig } from '../dist/shared/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.argv[2] ?? join(ROOT, 'docs', 'card-preview.html');

const KEY = 'oc_preview_chat';

// ── a cardkit that renders instead of sending ───────────────────────────────────────

/** The minimum of `lib/cardkit.js` a preview needs: keep a card, apply the frame to it. */
class PreviewCardKit {
  constructor() {
    this.cards = new Map();
    this.first = undefined;
    this.ready = true;
    this.n = 0;
  }

  async open(card) {
    const cardId = `card_${++this.n}`;
    if (!this.first) this.first = card;
    this.cards.set(cardId, card);
    return { cardId, messageId: `om_${this.n}` };
  }

  async batchUpdate(cardId, actions) {
    const card = this.cards.get(cardId);
    for (const action of actions ?? []) applyAction(card, action);
  }

  async setElement(cardId, elementId, content) {
    const found = findElement(this.cards.get(cardId), elementId);
    if (found) found.content = content;
  }

  async insertElements(cardId, _at, _target, elements) {
    const card = this.cards.get(cardId);
    const list = card?.body?.elements?.[0]?.elements ?? card?.body?.elements ?? [];
    list.push(...(elements ?? []));
  }

  async deleteElement(cardId, elementId) {
    const card = this.cards.get(cardId);
    const found = findElement(card, elementId, true);
    if (found) found.parent.splice(found.parent.indexOf(found.element), 1);
  }

  async updateCardFull(cardId, card) {
    this.cards.set(cardId, card);
  }

  async updateSettings() {}
  async settleTypewriter() {}
  async finishStreaming() {}
}

/**
 * Find an element anywhere in the card.
 *
 * **The whole `body.elements` list, never just its first entry.** A themed card wraps everything in
 * one root container, but the streaming shell puts the panel, the answer and the status bar side by
 * side — so descending into `body.elements[0]` alone found nothing in a card that had a process panel,
 * and every terminal patch (which deletes the status bar) silently did nothing. That, and only that,
 * is why an early build of this bench showed finished turns still saying 「正在思考…」.
 */
function findElement(card, elementId, withParent = false) {
  const walk = (list) => {
    for (const element of list ?? []) {
      if (element?.element_id === elementId) return withParent ? { element, parent: list } : element;
      const nested = [
        ...(element?.elements ?? []),
        ...(element?.columns ?? []).flatMap((column) => column.elements ?? []),
      ];
      const found = walk(nested);
      if (found) return found;
    }
    return undefined;
  };
  return walk(card?.body?.elements ?? []);
}

function applyAction(card, action) {
  const params = action?.params ?? {};
  if (!card) return;
  if (action.action === 'add_elements') {
    const incoming = params.elements ?? [];
    const target = params.target_element_id ? findElement(card, params.target_element_id, true) : undefined;
    if (target && params.type === 'insert_before') {
      target.parent.splice(Math.max(0, target.parent.indexOf(target.element)), 0, ...incoming);
    } else {
      (card.body?.elements ?? []).push(...incoming);
    }
    return;
  }
  if (action.action === 'partial_update_element') {
    const found = findElement(card, params.element_id);
    if (!found || !params.partial_element) return;
    Object.assign(found, params.partial_element);
    return;
  }
  if (action.action === 'delete_elements') {
    for (const id of params.element_ids ?? []) {
      const found = findElement(card, id, true);
      if (found) found.parent.splice(found.parent.indexOf(found.element), 1);
    }
  }
}

// ── a real turn, captured at three moments ─────────────────────────────────────────

const quietLog = { info() {}, warn() {}, error() {}, debug() {}, scope() { return this; }, setLevel() {} };

export async function streamingCards() {
  const config = resolveConfig({});
  const build = (cardkit) =>
    new ReplyManager({
      config,
      log: quietLog,
      connection: { channel: { rawClient: {} } },
      router: {},
      cardkit,
      trail: { record() {}, recordAlways() {}, recordFailure() {} },
    });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  /** Backdate a row so the preview shows a plausible duration instead of this bench's own 0 ms. */
  const elapsed = (replies, callId, ms) => {
    const tool = (replies.active.get(KEY)?.tools ?? []).find((item) => item.callId === callId);
    if (tool) tool.startedAt = Date.now() - ms;
  };
  const out = [];

  // 1. the placeholder, exactly as a turn opens
  {
    const cardkit = new PreviewCardKit();
    const replies = build(cardkit);
    replies.ensure({ conversationKey: KEY, sessionId: 'session-preview' });
    await settle();
    out.push({ name: '流式卡 · 刚打开（占位）', note: '一问一答的最初两秒：只有状态栏与停止按钮', card: cardkit.cards.get('card_1') });
  }

  // 2. mid-turn: reasoning, tools done, a tool running, a plan, a question the reader answered
  {
    const cardkit = new PreviewCardKit();
    const replies = build(cardkit);
    replies.ensure({ conversationKey: KEY, sessionId: 'session-preview' });
    await settle();
    replies.appendText(KEY, '超时后原来会交给 Web 端，我先确认它到底等在哪一步。');
    replies.appendReasoning(KEY, '先读 bridge/hitl.js 的 wait()，再看 timeout 分支……');
    replies.setTodos(KEY, [
      { content: '定位超时分支', status: 'completed' },
      { content: '改成 fail-closed', status: 'in_progress' },
      { content: '补回归测试', status: 'pending' },
    ]);
    replies.toolStarted(KEY, { name: 'read', args: { file_path: 'lib/bridge/hitl.js' }, callId: 'c1' });
    elapsed(replies, 'c1', 1_200);
    replies.toolFinished(KEY, { name: 'read', callId: 'c1', summary: '652 行 · 定位到 wait()' });
    replies.toolStarted(KEY, { name: 'edit', args: { file_path: 'lib/bridge/hitl.js', old_string: 'return await next();' }, callId: 'c3' });
    elapsed(replies, 'c3', 600);
    replies.toolFinished(KEY, { name: 'edit', callId: 'c3', summary: '替换 2 处' });
    replies.toolStarted(KEY, { name: 'bash', args: { command: 'node scripts/stream.mjs' }, callId: 'c2' });
    elapsed(replies, 'c2', 47_000);
    replies.noteInteraction(KEY, { id: 'tk', kind: 'approval', status: 'answered', title: '审批 bash' });
    // `toolStarted` sets the status line itself now; this only re-states the tense the preview wants.
    replies.noteActivity(KEY, { kind: 'commands', name: 'bash', args: { command: 'node scripts/stream.mjs' } });
    // The two state rows, in the order and with the spacing the card actually sends: the goal pinned
    // first, the queue behind it, both above the status bar.
    replies.setGoal(KEY, {
      id: 'g1',
      revision: 3,
      phase: 'active',
      activation: 'armed',
      objective: '把飞书渠道的卡片做到和 Web 一致',
      roundsStarted: 2,
      maxGoalRounds: 16,
    });
    replies.setQueue(KEY, [
      { id: 'm1', content: [{ type: 'text', text: '顺便跑下 lint' }] },
      { id: 'm2', content: [{ type: 'text', text: '还有两处没改' }] },
    ]);
    await settle();
    out.push({
      name: '流式卡 · 回合进行中（工具 + 计划 + 过程面板 + 目标 + 队列）',
      note: '底部两条常驻状态行：目标在上、队列在下，最后是状态栏',
      card: cardkit.cards.get('card_1'),
    });
  }

  // 3. the finished card
  {
    const cardkit = new PreviewCardKit();
    const replies = build(cardkit);
    replies.ensure({ conversationKey: KEY, sessionId: 'session-preview' });
    await settle();
    replies.appendText(KEY, '## 结论\n\n超时后不再交给 Web 端，而是**就地 fail-closed**：\n\n- 审批 → `unavailable`，本轮继续\n- 提问 → 仍交回其它应答方\n\n| 项 | 改前 | 改后 |\n| --- | --- | --- |\n| 等待 | 83 分钟 | 5 分钟 |\n');
    replies.toolStarted(KEY, { name: 'edit', args: { file_path: 'lib/bridge/hitl.js' }, callId: 'c1' });
    elapsed(replies, 'c1', 900);
    replies.toolFinished(KEY, { name: 'edit', callId: 'c1', summary: '替换 2 处' });
    replies.toolStarted(KEY, { name: 'bash', args: { command: 'node scripts/stream.mjs' }, callId: 'c2' });
    elapsed(replies, 'c2', 4_200);
    replies.toolFinished(KEY, { name: 'bash', callId: 'c2', summary: '173/173 checks passed' });
    replies.setChanges(KEY, {
      total: 3,
      added: 41,
      deleted: 12,
      files: [
        { path: 'lib/bridge/hitl.js', added: 18, deleted: 9 },
        { path: 'lib/cards/hitl.js', added: 6, deleted: 3 },
        { path: 'scripts/stream.mjs', added: 17, deleted: 0 },
      ],
    });
    replies.trackModel(KEY, { model: 'deepseek-v4.1-flash', provider: 'example-gateway' });
    replies.finalize(KEY, { reason: 'completed' });
    await settle();
    out.push({ name: '终态卡 · 成功', note: '含过程面板、改动小节、模型与用量尾行', card: cardkit.cards.get('card_1') });
  }

  // 4. a failed turn, which is the one card that keeps a control
  {
    const cardkit = new PreviewCardKit();
    const replies = build(cardkit);
    replies.ensure({ conversationKey: KEY, sessionId: 'session-preview' });
    await settle();
    replies.appendText(KEY, '我先把 stream.mjs 里的断言改掉，然后');
    replies.finalize(KEY, { reason: 'error', errorText: '网关返回 502：upstream connect error' });
    await settle();
    out.push({ name: '终态卡 · 失败（带重试）', note: '唯一保留控件的终态卡，理由是要能一键重试', card: cardkit.cards.get('card_1') });
  }

  // 5. stopped by the reader
  {
    const cardkit = new PreviewCardKit();
    const replies = build(cardkit);
    replies.ensure({ conversationKey: KEY, sessionId: 'session-preview' });
    await settle();
    replies.appendText(KEY, '正在改……');
    replies.finalize(KEY, { reason: 'aborted' });
    await settle();
    out.push({ name: '终态卡 · 已停止', note: '读者按了停止；正文后半段不存在', card: cardkit.cards.get('card_1') });
  }

  // 6. a live card carrying the approval prompt, as the reader actually sees it
  {
    const cardkit = new PreviewCardKit();
    const replies = build(cardkit);
    replies.ensure({ conversationKey: KEY, sessionId: 'session-preview' });
    await settle();
    replies.appendText(KEY, '这条命令需要写到工作区外面，我先确认一下。');
    const request = {
      toolName: 'bash',
      reason: 'escalate sandbox to danger-full-access',
    };
    await replies.showHitlPrompt(
      KEY,
      hitlInline(
        approvalPromptElements({
          request,
          token: 'tk1',
          agentLabel: '飞书 9331863',
          sessionId: 'session-preview',
          call: {
            title: '命令行',
            value: 'npm test -- --watch=false && rm -rf build/*',
            meta: 'dsh-plugin-feishu · 3 分钟前',
          },
          workspace: 'dsh-plugin-feishu',
        }),
      ),
    );
    await settle();
    out.push({ name: '审批 · 内联在回复卡上', note: '默认形态：提示插在状态栏之上，回答后就地变成一行痕迹', card: cardkit.cards.get('card_1') });
  }

  return out;
}

// ── the command / picker / notice cards ────────────────────────────────────────────

export function commandCards() {
  const scope = { conversationKey: KEY, sessionId: 'session-preview' };
  const sessions = [
    { sessionId: 'session-preview', title: '审批超时挂死 83 分钟', updatedAt: Date.now() - 120e3, model: 'deepseek-v4.1-flash', vendorIconKey: 'img_preview', metaLine: '12 条消息 · 今天 14:06 · 25K / 1M' },
    { sessionId: 's2', title: '把流式卡片的心跳从 10s 改成 2s', updatedAt: Date.now() - 5400e3, model: 'claude-sonnet-4.5', vendorIconKey: 'img_preview', metaLine: '34 条消息 · 昨天 18:02 · 80K / 1M' },
    { sessionId: 's3', title: '重构 outbound bridge 的缓存', updatedAt: Date.now() - 86400e3, model: 'gpt-5-codex', vendorIconKey: 'img_preview', metaLine: '58 条消息 · 3 天前 · 120K / 1M' },
  ];
  const workspaces = [
    { id: 'ws1', title: 'dsh-plugin-feishu', path: '/Users/example/Desktop/projects/agent-run/dsh-plugin-feishu' },
    { id: 'ws2', title: 'IT Portal', path: '/Users/example/Desktop/projects/IT_Portal' },
    { id: 'ws3', title: 'default_session', path: '/Users/example/Desktop/default_session' },
  ];
  const models = [
    { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', provider: 'example-gateway' },
    { id: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5', provider: 'example-gateway' },
    { id: 'gpt-5-codex', label: 'GPT-5 Codex', provider: 'example-gateway' },
  ];

  return [
    {
      name: '/status · 控制卡',
      note: '一个会话的全部开关；也是「我现在在哪」的答案',
      card: statusCard({
        workspace: 'dsh-plugin-feishu',
        sessionId: 'session-preview',
        model: 'deepseek-v4.1-flash',
        vendorIconKey: 'img_preview',
        usedTokens: 3_200,
        contextWindow: 128_000,
        usageRatio: 0.025,
        modeLine: '模式 标准模式',
        statsLine: '12 条消息 · 最近 刚刚 · 3.2K tokens',
        subtitle: '工作区 dsh-plugin-feishu · 渠道 connected',
        scope,
      }),
    },
    { name: '/help · 指令表', note: '分组罗列；「仅管理员」标记只出现在群聊', card: helpCard({ commands: helpRows() }) },
    {
      name: '/settings · 设置',
      note: '只展开刚改过的一栏，其余各一行「展开」；顶部一行说明保存结果。文本项在栏下方的「填写项」表单里，密钥只显示是否已设置',
      card: settingsCard({
        config: { ...resolveConfig({}), avatarImageApiKey: 'sk-xxx', defaultWorkspace: '/Users/me/projects/app' },
        open: 'conversation',
        note: '已保存：任务中插话 → 开',
        noteTone: 'success',
      }),
    },
    {
      name: '/settings · 设置（引擎栏展开）',
      note: '高级项在「高级」下面；可执行文件路径留空自动探测',
      card: settingsCard({ config: resolveConfig({}), open: 'engine' }),
    },
    {
      name: '/model · 模型选择器',
      note: '每行一个模型 + 供应商 + 当前标记，底部翻页',
      card: modelPickerCard({
        models,
        current: 'deepseek-v4.1-flash',
        defaultModel: 'deepseek-v4.1-flash',
        page: 1,
        pageSize: 6,
        scope,
        iconKeys: Object.fromEntries(['deepseek', 'anthropic', 'openai', 'google', 'qwen', 'zhipu', 'moonshot'].map((vendor) => [vendor, 'img_preview'])),
      }),
    },
    {
      name: '/workspace · 工作区与会话',
      note: '每页 3 个工作区，全部展开；会话行带模型图标，每个工作区各自翻页',
      card: placeCard({
        workspaces: workspaces.map((workspace, index) => ({
          ...workspace,
          sessionCount: index === 0 ? sessions.length : 2,
          lastUsedAt: Date.now() - index * 86400e3,
          current: index === 0,
          sessions: (index === 0 ? sessions : sessions.slice(0, 2)).map((session, sessionIndex) =>
            index === 0 && sessionIndex === 1
              ? { ...session, groupLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_preview' }
              : session,
          ),
          sessionTotal: index === 0 ? 14 : 2,
          sessionOffset: 0,
        })),
        expandedId: 'ws1',
        activeId: 'session-preview',
        scope,
        workspacePage: 1,
        sessionPageSize: 6,
      }),
    },
    {
      name: '会话群 · 置顶卡',
      note: '建群时发出并置顶；模型行带厂商图标',
      card: groupInfoCard({
        name: '审批超时挂死 83 分钟',
        sessionId: 'session-preview',
        model: 'deepseek-v4.1-flash',
        vendorIconKey: 'img_preview',
        workspace: 'dsh-plugin-feishu',
        appLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_preview',
        commands: '@机器人 后再发指令：/menu /model /workspace /new /reply /help',
      }),
    },
    {
      name: '会话群 · /workspace',
      note: '群里只查看和跳转；同工作区的会话群，带边框和模型图标',
      card: groupJumpListCard({
        rows: [
          { name: '审批超时挂死 83 分钟', subtitle: 'deepseek-v4.1-flash · 12 条消息 · 刚刚', vendorIconKey: 'img_preview', current: true },
          { name: '卡片样式统一', subtitle: 'claude-sonnet-5 · 40 条消息 · 昨天', vendorIconKey: 'img_preview', appLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_b' },
          { name: '私聊里的一段会话', subtitle: 'gpt-5 · 3 条消息 · 10月9日 · 私聊', vendorIconKey: 'img_preview' },
        ],
        note: '这里只查看和跳转。切换工作区或会话请在私聊里进行。',
        subtitle: '当前工作区 ~/agent-run/dsh-plugin-feishu',
      }),
    },
    {
      name: '/mode 预设 · Agent 模式',
      note: '一句话说明 + 当前项',
      card: presetCard({
        presets: [
          { id: 'standard', name: '标准模式', description: '常规问答与改代码' },
          { id: 'ptc', name: 'PTC 模式', description: '长链路工具编排' },
          { id: 'minimal', name: '极简模式', description: '只回结论，不给过程' },
        ],
        active: 'standard',
        scope,
      }),
    },
    {
      name: '/skills · 技能',
      note: '本会话可用的技能 + 同步到飞书指令面板',
      card: skillCard({
        skills: [
          { name: 'lark-base', description: '操作飞书多维表格' },
          { name: 'office-xlsx', description: '读写 Excel' },
          { name: 'ego-browser', description: '浏览器自动化' },
        ],
        scope,
        hasSession: true,
      }),
    },
    {
      name: '/reply · 群回复开关',
      note: '本群单独设置时：一行当前态 + 两个模式 + 一个回到全局默认的按钮',
      card: replyModeCard({
        effective: 'all',
        override: 'all',
        global: 'mention',
        scope,
      }),
    },
    {
      name: '/env · 环境与自检',
      note: '最近异常置顶；飞书渠道 / 本机环境（缺失项有「安装」）/ 引擎（去引擎卡片安装）/ 网关；交流群入口在菜单最后',
      card: envCard({
        checks: {
          rows: [
            { status: 'ok', label: '凭证', detail: '已配置 · feishu', section: 'channel' },
            { status: 'ok', label: 'tenant token', detail: '换取成功', section: 'channel' },
            { status: 'ok', label: '长连接', detail: '已连接', section: 'channel' },
            { status: 'warn', label: '/ 面板', detail: '一条都没有 — 需要 application:app_slash_command:read/write 权限', section: 'channel' },
            { status: 'ok', label: '卡片创建', detail: '可用 · 7f2c9d0e1a3b…', section: 'channel' },
            { status: 'ok', label: '状态目录', detail: '~/.feishu-channel · 12 个会话绑定', section: 'local' },
            { status: 'ok', label: '代码版本', detail: 'v0.13.0 · 源码最后修改 2026-11-16 08:00:00Z', section: 'gateway' },
            { status: 'bad', label: '最近异常', detail: '· 10:21:07 card.open-failed 230099 card content is invalid', section: 'failures' },
          ],
          summary: '1 项异常',
        },
        base: [
          { id: 'node', label: 'Node.js', state: 'ok', version: 'v22.23.5', detail: '~/.feishu-channel/node/bin/node' },
          { id: 'git', label: 'Git', state: 'ok', detail: '/opt/homebrew/bin/git' },
          { id: 'lark-cli', label: 'lark-cli', state: 'missing', installable: true, manual: 'npm install -g @larksuite/cli' },
        ],
        engines: [
          { id: 'dsh', label: 'DeepSeek Harness', state: 'ok', version: 'v0.6.10' },
          { id: 'cursor', label: 'Cursor CLI', state: 'auth', hint: '在任意聊天发消息会自动拉起浏览器登录' },
          { id: 'claude', label: 'Claude Code', state: 'ok', version: 'v0.94.0' },
          { id: 'kiro', label: 'Kiro CLI', state: 'missing', installable: true, manual: 'curl -fsSL https://cli.kiro.dev/install | bash' },
          { id: 'codex', label: 'Codex', state: 'missing', installable: true, manual: 'npm install -g @openai/codex' },
        ],
        installing: 'codex',
        gateway: { currentBuildId: '0.13.0+0966fc1', latestBuildId: '0.13.0+a1b2c3d', hasUpdate: true },
        note: '⏳ 正在安装 Codex：added 2 packages in 4s',
        noteTone: 'info',
        scope,
      }),
    },
    { name: '提示卡 · 成功', note: '指令执行成功的统一回执', card: successCard('已开启新对话', '之前的会话已归档，可在 /resume 里切回。') },
    { name: '提示卡 · 警告', note: '', card: warningCard('没有可以回答的内容', '这条消息没有文字，附件也无法读取。请补一句文字说明。') },
    { name: '提示卡 · 失败', note: '', card: errorCard('停止失败', '取消请求没有被接受，请稍后重试。') },
    { name: '提示卡 · 信息', note: '', card: infoCard('没有正在运行的任务', '这个对话还没有会话。') },
    { name: '未知指令', note: '看起来像指令但不在表里：给一张卡而不是当作 prompt', card: unsupportedCommandCard({ name: 'deploy' }) },
    { name: '审批卡 · 独立形态', note: '没有活动卡片时的兜底', card: approvalCard({ request: { toolName: 'bash' }, token: 'tk2', agentLabel: '飞书 9331863', call: { title: '命令行', value: 'pnpm install && pnpm build', meta: 'dsh-plugin-feishu' }, workspace: 'dsh-plugin-feishu' }) },
    { name: '审批卡 · 已通过', note: '决策落地后的终态', card: approvalSettledCard('approve') },
    {
      name: '提问卡 · 独立形态',
      note: '表单：单选/多选 + 备注；没有活动卡片时的兜底',
      card: questionCard({
        request: {
          requestId: 'r1',
          questions: [
            { id: 'q1', question: '迁移用哪种方式？', options: [{ label: '在线迁移（推荐）' }, { label: '停服迁移' }] },
            { id: 'q2', question: '还要改哪些目录？', multiSelect: true, options: [{ label: 'lib/bridge' }, { label: 'lib/cards' }, { label: 'scripts' }] },
          ],
        },
        token: 'tk3',
        agentLabel: '飞书 9331863',
      }),
    },
    {
      name: '提问 · 内联在回复卡上',
      note: '默认形态：表单跟着回复卡走',
      card: (() => {
        const inner = questionPromptElements({
          request: { requestId: 'r2', questions: [{ id: 'q1', question: '用哪套方案？', options: [{ label: 'A' }, { label: 'B' }] }] },
          token: 'tk4',
          agentLabel: '飞书 9331863',
        });
        const frame = hitlInline(inner);
        return {
          schema: '2.0',
          config: { update_multi: true, style: { color: CARD_STYLE_COLORS } },
          body: { padding: '10px 14px 10px 14px', vertical_spacing: '6px', elements: [...frame.element ? [frame.element] : [], ...(frame.extras ?? [])] },
        };
      })(),
    },
  ];
}

function helpRows() {
  return COMMANDS.filter((command) => !command.surfaces || command.surfaces.includes('p2p'));
}

// ── the renderer ───────────────────────────────────────────────────────────────────

const escapeHtml = (text) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const colorOf = (name, theme) => {
  const token = CARD_STYLE_COLORS[name];
  if (!token) return name === 'neutral' ? 'inherit' : name;
  return theme === 'dark' ? token.dark_mode : token.light_mode;
};

/** Card markdown → HTML, for the dialect this channel actually emits. */
function inline(text, theme) {
  let out = escapeHtml(text);
  // The tags the channel writes, in their escaped form, so the text between them stays escaped.
  out = out.replace(/&lt;font color='([^']+)'&gt;/g, (_m, c) => `<span style="color:${colorOf(c, theme)}">`);
  out = out.replace(/&lt;\/font&gt;/g, '</span>');
  out = out.replace(/&lt;text_tag color='([^']+)'&gt;/g, (_m, c) => `<span class="tag tag-${c}">`);
  out = out.replace(/&lt;\/text_tag&gt;/g, '</span>');
  out = out.replace(/&lt;number_tag[^&]*&gt;/g, '<span class="numtag">');
  out = out.replace(/&lt;\/number_tag&gt;/g, '</span>');
  out = out.replace(/\\([^\w\s]|_)/g, '$1');
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, '<span class="imgph">🖼 $1</span>');
  return out;
}

function markdownBlock(content, theme, size, margin) {
  const lines = String(content ?? '').split('\n');
  const html = [];
  let list = null;
  let fence = false;
  let table = null;
  const closeList = () => { if (list) { html.push(`</${list}>`); list = null; } };
  const closeTable = () => { if (table) { html.push('</tbody></table>'); table = null; } };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      closeList(); closeTable();
      html.push(fence ? '</pre>' : '<pre>');
      fence = !fence;
      continue;
    }
    if (fence) { html.push(escapeHtml(line)); continue; }
    if (/^\s*\|/.test(line)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      const cells = line.split('|').slice(1, -1).map((cell) => `<td>${inline(cell.trim(), theme)}</td>`).join('');
      if (!table) { table = true; html.push(`<table class="md"><tbody>`); }
      html.push(`<tr>${cells}</tr>`);
      continue;
    }
    closeTable();
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) { closeList(); html.push(`<div class="h${heading[1].length}">${inline(heading[2], theme)}</div>`); continue; }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      if (list !== 'ul') { closeList(); html.push('<ul>'); list = 'ul'; }
      html.push(`<li>${inline(bullet[1], theme)}</li>`);
      continue;
    }
    const ordered = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (ordered) {
      if (list !== 'ol') { closeList(); html.push('<ol>'); list = 'ol'; }
      html.push(`<li>${inline(ordered[1], theme)}</li>`);
      continue;
    }
    closeList();
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) { html.push('<hr>'); continue; }
    if (/^\s*>\s?/.test(line)) { html.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ''), theme)}</blockquote>`); continue; }
    if (line.trim() === '') { html.push('<div class="sp"></div>'); continue; }
    html.push(`<div class="p">${inline(line, theme)}</div>`);
  }
  closeList(); closeTable();
  if (fence) html.push('</pre>');
  return `<div class="md-body s-${size ?? 'normal'}" style="margin:${margin ?? '0'}">${html.join('')}</div>`;
}

function plainContent(content) {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  return content.content ?? content.text ?? '';
}

function renderElement(element, theme) {
  if (!element || typeof element !== 'object') return '';
  const style = [];
  if (element.margin) style.push(`margin:${element.margin}`);
  if (element.padding) style.push(`padding:${element.padding}`);
  if (element.background_style) style.push(`background:${colorOf(element.background_style, theme)}`);
  if (element.background_color) style.push(`background:${colorOf(element.background_color, theme)}`);
  if (element.has_border) style.push(`border:1px solid ${colorOf('sc_border', theme)}`);
  if (element.corner_radius) style.push(`border-radius:${element.corner_radius}`);
  const box = style.length ? ` style="${style.join(';')}"` : '';

  switch (element.tag) {
    case 'markdown':
    case 'lark_md':
      return markdownBlock(element.content, theme, element.text_size, element.margin);
    case 'div': {
      const inner = element.text ? inline(plainContent(element.text), theme) : (element.elements ?? []).map((e) => renderElement(e, theme)).join('');
      return `<div class="div"${box}>${inner}</div>`;
    }
    case 'plain_text':
      return `<span>${escapeHtml(plainContent(element))}</span>`;
    case 'column_set':
      return `<div class="cols${element.flex_mode === 'flow' ? ' flow' : ''}"${box}>${(element.columns ?? []).map((c) => renderElement(c, theme)).join('')}</div>`;
    case 'column': {
      const width = element.width === 'weighted' ? `flex:${element.weight ?? 1}` : element.width === 'auto' ? 'flex:0 0 auto' : 'flex:1';
      const align = element.vertical_align === 'center' ? 'align-items:center;' : '';
      return `<div class="col" style="${width};${align}${element.padding ? `padding:${element.padding};` : ''}">${(element.elements ?? []).map((e) => renderElement(e, theme)).join('')}</div>`;
    }
    case 'interactive_container': {
      const clickable = (element.behaviors ?? []).length > 0;
      const direction = element.direction === 'vertical' ? 'column' : 'row';
      const spacing = element.vertical_spacing ? `gap:${element.vertical_spacing};` : '';
      return `<div class="box${clickable ? ' clickable' : ''}" style="display:flex;flex-direction:${direction};${spacing}${style.join(';')}">${(element.elements ?? []).map((e) => renderElement(e, theme)).join('')}</div>`;
    }
    case 'button': {
      const type = element.type ?? '';
      const variant =
        type === 'primary' || type === 'primary_filled'
          ? 'primary'
          : type === 'danger_text'
            ? 'text-danger'
            : type === 'danger' || type === 'danger_filled'
              ? 'danger'
            : type === 'primary_text' || type === 'text'
              ? 'text'
              : type === 'default'
                ? 'default'
                : 'outline';
      return `<button class="btn ${variant}">${escapeHtml(plainContent(element.text))}</button>`;
    }
    case 'collapsible_panel': {
      const title = (element.header?.title ?? element.header?.elements ?? []).length || element.header?.title
        ? renderElement(element.header.title ?? { tag: 'markdown', content: '' }, theme)
        : '';
      return `<div class="panel"${box}><div class="panel-h">${title}${element.expanded ? '<span class="chev">⌃</span>' : '<span class="chev">⌄</span>'}</div>${element.expanded === false ? '' : `<div class="panel-b">${(element.elements ?? []).map((e) => renderElement(e, theme)).join('')}</div>`}</div>`;
    }
    case 'form':
      return `<div class="form"${box}>${(element.elements ?? []).map((e) => renderElement(e, theme)).join('')}</div>`;
    case 'input':
      return `<div class="field">${plainContent(element.label) ? `<label>${escapeHtml(plainContent(element.label))}</label>` : ''}<input disabled type="${element.input_type === 'password' ? 'password' : 'text'}" placeholder="${escapeHtml(plainContent(element.placeholder))}" value="${escapeHtml(element.default_value ?? '')}"></div>`;
    case 'select_static':
    case 'multi_select_static':
      return `<div class="field"><select disabled>${(element.options ?? []).map((o) => `<option${o.value === element.initial_option ? ' selected' : ''}>${escapeHtml(plainContent(o.text))}</option>`).join('')}${element.initial_option === undefined ? `<option selected>${escapeHtml(plainContent(element.placeholder))}</option>` : ''}</select></div>`;
    case 'img': {
      const small = /^1[0-6]px/.test(String(element.size ?? ''));
      if (small) return `<span class="vendor" title="${escapeHtml(plainContent(element.alt))}"></span>`;
      return `<div class="imgph big">🖼 ${escapeHtml(plainContent(element.alt))}</div>`;
    }
    case 'standard_icon':
      return '<span class="icon">◍</span>';
    case 'hr':
      return '<hr>';
    case 'note':
      return `<div class="footnote">${(element.elements ?? []).map((e) => renderElement(e, theme)).join('')}</div>`;
    case 'checker':
      return `<div class="checker">${(element.elements ?? []).map((e) => renderElement(e, theme)).join('')}</div>`;
    default:
      return (element.elements ?? []).map((e) => renderElement(e, theme)).join('');
  }
}

function renderCard(card, theme) {
  if (!card) return '<div class="missing">(card missing)</div>';
  // **Every** body element, not just the first: a themed card has one root container, while the
  // streaming and light shells put their elements straight into `body.elements` — rendering only the
  // first is how an early version of this bench showed a mid-turn card as its process panel alone.
  return (card.body?.elements ?? []).map((element) => renderElement(element, theme)).join('');
}

// ── the page ──────────────────────────────────────────────────────────────────────

const CSS = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #eef0f4; font: 14px/1.6 -apple-system, "PingFang SC", "Helvetica Neue", sans-serif; color: #1f2329; }
  header.page { padding: 28px 32px 8px; }
  header.page h1 { margin: 0 0 4px; font-size: 22px; }
  header.page p { margin: 0; color: #646a73; font-size: 13px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(430px, 1fr)); gap: 22px; padding: 20px 32px 60px; align-items: start; }
  .cell { display: flex; flex-direction: column; gap: 8px; }
  .cell h2 { font-size: 13px; margin: 0; color: #1f2329; }
  .cell .note { font-size: 12px; color: #8f959e; margin: 0; min-height: 16px; }
  .stage { border-radius: 12px; padding: 14px; }
  .stage.light { background: #ffffff; box-shadow: 0 1px 3px rgba(31,35,41,.12); }
  .stage.dark { background: #1e1f22; box-shadow: 0 1px 3px rgba(0,0,0,.4); color: #ebeef0; }
  .theme-label { font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: #8f959e; }
  .md-body { font-size: 14px; }
  .md-body.s-notation { font-size: 12px; }
  .md-body.s-heading { font-size: 17px; font-weight: 600; }
  .md-body.s-tiny { font-size: 11px; }
  .md-body .p, .md-body .sp { min-height: 2px; }
  .md-body .h1, .md-body .h2, .md-body .h3, .md-body .h4 { font-weight: 600; margin: 6px 0 2px; }
  .md-body .h1 { font-size: 18px; } .md-body .h2 { font-size: 16px; } .md-body .h3 { font-size: 15px; }
  .md-body ul, .md-body ol { margin: 2px 0 2px 18px; padding: 0; }
  .md-body table.md { border-collapse: collapse; margin: 4px 0; font-size: 13px; }
  .md-body table.md td { border: 1px solid rgba(31,35,41,.12); padding: 3px 8px; }
  .md-body pre { background: rgba(31,35,41,.06); border-radius: 6px; padding: 8px 10px; font-size: 12px; overflow-x: auto; margin: 4px 0; }
  .md-body code { background: rgba(31,35,41,.07); border-radius: 4px; padding: 0 4px; font-size: 12.5px; }
  .md-body blockquote { margin: 4px 0; padding-left: 8px; border-left: 3px solid rgba(31,35,41,.15); color: #646a73; }
  .md-body hr { border: none; border-top: 1px solid rgba(31,35,41,.12); margin: 6px 0; }
  .md-body a { color: #2456c4; text-decoration: none; }
  .tag { border-radius: 4px; padding: 0 4px; font-size: 11px; }
  .tag-neutral { background: rgba(31,35,41,.08); }
  .tag-green { background: #e0f4ba; color: #2c7820; } .tag-red { background: #ffe0e0; color: #c83232; }
  .tag-yellow { background: #fff1be; color: #a06e00; } .tag-blue { background: #d9e5ff; color: #2456c4; }
  .numtag { border-radius: 999px; background: rgba(31,35,41,.08); padding: 0 5px; font-size: 11px; }
  .cols { display: flex; gap: 8px; align-items: flex-start; }
  .cols.flow { flex-wrap: wrap; }
  .col { min-width: 0; }
  .box { gap: 6px; }
  .box.clickable { cursor: pointer; }
  .panel { width: 100%; border: 1px solid rgba(31,35,41,.10); border-radius: 8px; overflow: hidden; }
  .panel-h { display: flex; justify-content: space-between; align-items: center; padding: 6px 10px; background: rgba(31,35,41,.03); font-size: 12.5px; }
  .panel-b { padding: 8px 10px; border-top: 1px solid rgba(31,35,41,.06); }
  .chev { color: #8f959e; }
  .btn { border-radius: 6px; padding: 5px 12px; font-size: 13px; border: 1px solid transparent; background: transparent; }
  .btn.primary { background: #1f2329; color: #fff; }
  .btn.outline { border-color: rgba(31,35,41,.25); color: inherit; }
  .btn.default { background: rgba(31,35,41,.06); }
  .btn.danger { border-color: #c83232; color: #c83232; }
  .btn.text, .btn.text-danger { border: none; padding: 2px 6px; }
  .btn.text { color: #2456c4; }
  .btn.text-danger { color: #c83232; }
  .form, .field { display: flex; flex-direction: column; gap: 4px; }
  .form { gap: 10px; }
  .field label { font-size: 12px; color: #646a73; }
  .field input, .field select { border: 1px solid rgba(31,35,41,.18); border-radius: 6px; padding: 5px 8px; background: transparent; font-size: 13px; color: inherit; }
  .imgph { display: inline-block; background: rgba(31,35,41,.06); border-radius: 6px; padding: 2px 6px; font-size: 12px; color: #646a73; }
  .imgph.big { display: block; text-align: center; padding: 18px; }
  .vendor { display: inline-block; width: 14px; height: 14px; margin-top: 2px; border-radius: 3px; background: #2456c4; }
  .footnote { font-size: 11.5px; color: #8f959e; }
  .checker { font-size: 13px; }
  .icon { color: #8f959e; }
  .missing { color: #c83232; font-size: 12px; }
  .dark .md-body table.md td { border-color: rgba(255,255,255,.14); }
  .dark .md-body pre, .dark .md-body code { background: rgba(255,255,255,.08); }
  .dark .panel { border-color: rgba(255,255,255,.12); }
  .dark .panel-h { background: rgba(255,255,255,.04); }
  .dark .btn.primary { background: #ebeef0; color: #1f2329; }
  .dark .btn.outline { border-color: rgba(255,255,255,.3); }
  .dark .btn.text { color: #96b4ff; }
  .dark .btn.text-danger { color: #ff8a8a; }
  .dark .tag-neutral, .dark .numtag { background: rgba(255,255,255,.12); }
  .dark .field input, .dark .field select { border-color: rgba(255,255,255,.2); }
  .dark .md-body a { color: #96b4ff; }
`;

export function page(cards) {
  const cells = cards
    .map(
      (entry, index) => `
    <div class="cell" id="c${index}">
      <h2>${index + 1}. ${escapeHtml(entry.name)}</h2>
      <p class="note">${escapeHtml(entry.note ?? '')}</p>
      <div class="theme-label">light</div>
      <div class="stage light">${renderCard(entry.card, 'light')}</div>
      <div class="theme-label">dark</div>
      <div class="stage dark">${renderCard(entry.card, 'dark')}</div>
    </div>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>飞书卡片预览 · dsh-plugin-feishu</title><style>${CSS}</style></head>
<body>
<header class="page">
  <h1>飞书卡片预览台</h1>
  <p>${cards.length} 张卡片，全部由插件真实的构建函数生成；浅色 / 深色各一份。由 <code>node scripts/preview.mjs</code> 生成。</p>
</header>
<div class="grid">${cells}</div>
</body></html>`;
}

// **Only when run as a script.** A design study draws with the same renderer (`renderCard` / `page`),
// and importing this module to get it must not write the default bench over the committed preview.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cards = [...(await streamingCards()), ...commandCards()];
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, page(cards), 'utf8');
  console.log(`wrote ${OUT} · ${cards.length} cards`);
  for (const entry of cards) if (!entry.card) console.error(`MISSING: ${entry.name}`);
}