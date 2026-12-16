/**
 * The `/menu` (and `/status`) card: an interactive control center ("pseudo-frontend") for Feishu.
 *
 * One card family of the picker module; see `./shared.js` for the scope, the tag and the page sizes, and
 * `../picker.js` for why these are files at all.
 *
 * @module src/channels/feishu/cards/picker/status
 */

import {
  ACTION_CLI,
  ACTION_ENGINE,
  ACTION_PRESET,
  ACTION_REPLY,
  ACTION_SESSION,
  ACTION_SKILL,
  ACTION_STATUS,
  ACTION_ENV,
  ACTION_UPDATE,
  ENV_VIEW,
  ACTION_SETTINGS,
  SETTINGS_VIEW,
  CLI_VIEW,
  ENGINE_VIEW,
  PRESET_VIEW,
  REPLY_VIEW,
  SESSION_REFRESH,
  SKILL_VIEW,
  STATUS_COMPACT,
  STATUS_MODEL,
  STATUS_REFRESH,
  UPDATE_AUTO,
  UPDATE_RUN,
  UPDATE_VIEW,
  withNonce,
} from '../design/actions.js';
import { REFRESH_TIP, formatTokens } from '../design/format.js';
import { permissionsPanel } from '../permissions.js';
import { callbackChip, chipRow, escapeInline, themeButton, faint, footnote, ink, md, muted, noteColor, noteLine, panel, plain, progressBar, tone } from '../design/primitives.js';
import { themedCard } from '../design/shell.js';
import { menuBackChip, panelCloseChip, scopeOf } from './shared.js';
import { COMMUNITY_GROUP_URL } from './env.js';

// ── /menu (/status) ────────────────────────────────────────────────────────────────

const CONTEXT_COMPACT_PERCENT = 75;

/**
 * Usage-bar colour, relative to the auto-compaction threshold.
 *
 * Absolute percentages mislead: with compaction at 30% of the window, 25% is nearly full and
 * should not read as green.
 */
function usageColor(ratio, thresholdRatio) {
  const relative = thresholdRatio > 0 ? ratio / thresholdRatio : ratio;
  if (relative < 0.7) return 'sc_green';
  if (relative < 1) return 'sc_yellow';
  return 'sc_red';
}

/** The context block: occupancy bar, absolutes, mode & activity summary, and what compaction has done. */
function contextPanel(status) {
  const compactPercent = status.compactPercent ?? CONTEXT_COMPACT_PERCENT;
  const metaParts = [status.modeLine, status.statsLine].filter(Boolean);
  const metaElements =
    metaParts.length > 0 ? [md(muted(metaParts.join(' · ')), { size: 'notation' })] : [];

  if (status.usedTokens === undefined || status.usageRatio === undefined || status.usedTokens <= 0) {
    const windowHint =
      typeof status.contextWindow === 'number' && status.contextWindow > 0
        ? `窗口 ${formatTokens(status.contextWindow)} · 达 ${compactPercent}% 自动压缩`
        : `达 ${compactPercent}% 自动压缩`;
    return panel([
      md(`**${ink('上下文')}**  ${faint(windowHint)}`, { size: 'notation' }),
      ...metaElements,
      md(faint('尚未产生上下文占用，发送消息后自动统计'), { size: 'notation' }),
    ]);
  }
  const window = status.contextWindow ?? 32_000;
  const ratio = Math.min(1, Math.max(0, status.usageRatio));
  const percent = Math.round(ratio * 100);
  const color = usageColor(ratio, compactPercent / 100);
  const threshold = Math.floor((window * compactPercent) / 100);
  return panel([
    md(`**${ink('上下文')}**  ${progressBar(ratio, color)}  **${tone(color, `${percent}%`)}**`, {
      size: 'notation',
    }),
    md(
      muted(
        `${status.usedEstimated ? '约 ' : ''}${formatTokens(status.usedTokens)} / ${formatTokens(window)} tokens · 达 ${formatTokens(threshold)}（${compactPercent}%）自动压缩`,
      ),
      { size: 'notation' },
    ),
    ...metaElements,
    ...(status.compacting ? [md(tone('sc_blue', '正在压缩上下文，完成后点「刷新」'), { size: 'notation' })] : []),
  ]);
}

function statusChip(label, scope, op, options: any = {}) {
  return callbackChip(label, withNonce({ action: ACTION_STATUS, op, ...scopeOf(scope), ...(options.fields ?? {}) }), options);
}

/**
 * Render the comprehensive feature usage guide appended to the bottom of the welcome / empty P2P status card.
 *
 * @returns {any[]}
 */
function welcomeGuideElements() {
  const guideLines: any[] = [
    md(`**${ink('📖 全功能详细使用指南')}**`, { size: 'notation' }),
    md(
      `**${ink('一、私聊与项目会话群（双工作模式）')}**\n` +
        muted(
          '• **直接提问与多模态收发**：在私聊或已绑定群内直接发送文字、截图、代码或文档即可对话；需要 Agent 发回本地图片或文件时，直接说「把某文件/截图发给我」即可自动上传。\n' +
            '• **新建专属项目群（推荐）**：在私聊发送 `/new 群名` 用默认引擎创建新会话群；发送 `/new -cursor 群名`、`/new -claude 群名`、`/new -kiro 群名`、`/new -codex 群名`、`/new -qoder 群名`、`/new -antigravity 群名`、`/new -paseo 群名` 或 `/new -dsh 群名` 指定引擎建群。名称只用于初始群名，会话标题在第一条实际需求后独立生成。在已有会话群里发 `/new` 只换绑新会话，群名保持不变。\n' +
            '• **已有群聊绑定与管理**：将机器人拉入任意现有群聊后，在群内发送 `/bind` 按向导选择「引擎 → 工作区 → 会话」完成绑定；支持 `/bind -r` 重新换绑、`/bind -u` 解绑会话；`/q` 默认归档会话、保留群，只有机器人建的群才可再确认后解散。',
        ),
      { size: 'notation' },
    ),
    md(
      `**${ink('二、工作区、引擎、模型与运行模式管控')}**\n` +
        muted(
          '• **工作区与历史会话（`工作区与会话` / `/ws` / `/cd`）**：点上方「工作区与会话」按钮或发 `/ws`，可在顶部下拉框切换工作区、切换/归档/恢复历史会话，或点「浏览 / 新建本地目录」直接在电脑上选文件夹；私聊发 `/cd <绝对路径>` 可直接进入指定目录；在会话群内发 `/ws` 可把本群切到别的工作区或会话（当前会话保留）。\n' +
            '• **多引擎热切换（`切换引擎` / `/engine`）**：点「切换引擎」或发 `/engine dsh`、`/engine cursor`、`/engine claude`、`/engine kiro`、`/engine codex`、`/engine qoder`、`/engine antigravity`、`/engine paseo`，在 **DeepSeek Harness**、**Cursor**、**Claude Code**、**Kiro**、**Codex**、**Qoder**、**Antigravity** 与 **Paseo** 之间切换；会话群内切换会保留并恢复各引擎自己的会话。\n' +
            '• **模型、思考强度与窗口档位（`切换模型` / `/model`）**：点「切换模型」按厂商筛选切换模型，或发 `/model <模型名>` 直接切换；面板内支持一键调节**思考强度（Effort）**与**上下文窗口档位**。\n' +
            '• **运行模式与预设（`运行模式` / `/mode`）**：点「运行模式」或发 `/mode` 切换执行策略（Cursor 支持 `Agent / Plan / Ask`；Claude Code 支持 `Agent / Plan`；Kiro 支持 `Agent / Plan / Spec`；Codex 支持 `只读 / 工作区可写 / Agent / 全权限`；Qoder 支持 `默认 / 自动改文件 / 智能放行 / 只读 / 全放行`；Antigravity 支持 `默认 / 自动改文件 / 智能放行 / Plan`；Paseo 跟随所选 provider 的模式；DSH 支持 `标准 / PTC / 极简 / 创造`），并在底部统一设置**工具审批策略**。\n' +
            '• **技能管理与 `/` 面板（`技能管理` / `/skills`）**：点「技能管理」或发 `/skills` 查看当前可用技能；支持 `/skills -hide <名称或通配符>` 隐藏不常用技能、`/skills -show` 恢复，并自动同步至飞书输入框 `/` 快捷面板。',
        ),
      { size: 'notation' },
    ),
    md(
      `**${ink('三、群聊多人协作、代码审阅与日常运维')}**\n` +
        muted(
          '• **群回复方式与临时管理员（`/reply` / `/admin`）**：群内发 `/reply all`（默认，所有消息均回复）或 `/reply mention`（仅被 `@` 时回复）；发 `/admin -add @同事` 授权同事在本群驱动 Agent 与审批，`/admin -remove @同事` 撤销，`/admin -list` 查看名单。\n' +
            '• **关键结论置顶（`/pin`）**：发 `/pin [结论]`（或回复某条消息发 `/pin`）将关键结论同步到群置顶横幅与群简介。代码改动在回复卡片的「编辑了 N 个文件」里。\n' +
            '• **中断、审批、压缩与版本权限管理（`/stop` / `/compact` / `/env` / `/tag` / `/update`）**：生成中可随时点卡片「停止」或发 `/stop`；遇到高风险操作直接在卡片上点「批准 / 拒绝」；上下文占用高时点「压缩上下文」（`/compact`）；点「环境与自检」（`/env`）检查连接与本机环境；发 `/tag sync` 同步群标签；点「版本更新」（`/update`）在线热升级；点「飞书 CLI」（`/cli`）检测机器人权限开通状态。',
        ),
      { size: 'notation' },
    ),
  ];

  return [panel(guideLines)];
}

/**
 * Build the navigation grid of sub-page entries on the `/menu` card.
 */
function menuActionsRow(status) {
  const scope = status.scope;
  const chips: any[] = [
    callbackChip(
      status.isGroup ? '切换工作区' : '工作区与会话',
      withNonce({ action: ACTION_SESSION, op: SESSION_REFRESH, ...scopeOf(scope) }),
      { hoverTip: status.isGroup ? '把本群切到别的工作区或会话（当前会话保留）' : '浏览工作区、切换或归档历史会话' },
    ),
    statusChip('切换模型', scope, STATUS_MODEL, {
      hoverTip: '查看或切换当前对话使用的模型',
    }),
    callbackChip(
      '切换引擎',
      withNonce({ action: ACTION_ENGINE, op: ENGINE_VIEW, ...scopeOf(scope) }),
      { hoverTip: '查看或热切换后端 Agent 引擎（DeepSeek Harness / Cursor / Claude Code / Kiro / Codex / Qoder / Antigravity）' },
    ),
    callbackChip(
      '运行模式',
      withNonce({ action: ACTION_PRESET, op: PRESET_VIEW, ...scopeOf(scope) }),
      { hoverTip: '查看或切换 Agent 运行模式（Agent / Plan / Ask / 标准模式等）' },
    ),
    callbackChip(
      '技能管理',
      withNonce({ action: ACTION_SKILL, op: SKILL_VIEW, ...scopeOf(scope) }),
      { hoverTip: '查看可用技能或同步到飞书 / 指令面板' },
    ),
    ...(status.isGroup
      ? [
          callbackChip(
            '群回复方式',
            withNonce({ action: ACTION_REPLY, op: REPLY_VIEW, ...scopeOf(scope) }),
            { hoverTip: '设置本群是「被@才回复」还是「任何消息都回复」' },
          ),
        ]
      : []),
    ...(status.sessionId && !status.running && !status.compacting
      ? [
          statusChip('压缩上下文', scope, STATUS_COMPACT, {
            hoverTip: '立即折叠并压缩当前会话的历史上下文以释放额度',
          }),
        ]
      : []),
    // The deployment's settings belong to the control plane, like `/settings` itself.
    ...(!status.isGroup
      ? [
          callbackChip(
            '设置',
            withNonce({ action: ACTION_SETTINGS, op: SETTINGS_VIEW, ...scopeOf(scope) }),
            { hoverTip: '插话、回复卡片、群聊权限、引擎、头像、日志等全部设置（仅系统管理员）' },
          ),
        ]
      : []),
    callbackChip(
      '环境与自检',
      withNonce({ action: ACTION_ENV, op: ENV_VIEW, ...scopeOf(scope) }),
      { hoverTip: '检查飞书连接、凭证与指令面板，查看本机环境、引擎与网关版本；缺失的可一键安装' },
    ),
    callbackChip(
      '版本更新',
      withNonce({ action: ACTION_UPDATE, op: UPDATE_VIEW, ...scopeOf(scope) }),
      { hoverTip: '检查网关更新、一键热升级' },
    ),
    callbackChip(
      '飞书 CLI',
      withNonce({ action: ACTION_CLI, op: CLI_VIEW, ...scopeOf(scope) }),
      { hoverTip: '绑定本机飞书 CLI、登录用户身份，检测机器人权限' },
    ),
    // Last and on its own: it leaves the card for a Feishu group rather than opening a sub-page.
    themeButton('加入交流群', [{ type: 'open_url', default_url: COMMUNITY_GROUP_URL }], {
      hoverTip: '加入「飞书引擎网关插件」用户群，反馈问题、获取更新动态',
    }),
  ];
  return chipRow(chips, '2px 0px 0px 0px', 'flow');
}

/**
 * The `/menu` (and `/status`) control card.
 *
 * Acts as an interactive SPA-like menu in Feishu: shows the current conversation summary and offers
 * buttons into every sub-card (`工作区与会话`, `切换模型`, `切换引擎`, `运行模式`, `技能管理`, `群回复方式`,
 * `压缩上下文`, `环境与自检`), each of which has a `‹ 菜单` button to return here.
 *
 * @param {object} status See `lib/commands/handlers/sessions.js` for the shape it builds.
 */
export function statusCard(status) {
  const scope = status.scope;
  const busy = status.running === true;
  const hasSession = Boolean(status.sessionId);
  const stateColor = busy ? 'sc_blue' : hasSession ? 'sc_green' : 'sc_purple';
  const elements: any[] = [];

  if (status.note) elements.push(noteLine(status.note, noteColor(status.noteTone)));

  if (!hasSession) {
    const engineEntries = Object.values(status.engines ?? ({} as any));
    if (status.welcome || engineEntries.length > 0) {
      const engineLines = engineEntries.map((st: any) => {
        const badge = st.online ? tone('sc_green', '● 在线') : tone('sc_yellow', '○ 未就绪');
        const ver = st.version ? ` v${plain(st.version, 20)}` : '';
        return `• **${ink(plain(st.label || st.name || '引擎', 28))}**：${badge}${ver}`;
      });
      elements.push(
        panel(
          [
            ...(status.welcome
              ? [
                  md(`**${tone('sc_green', '✓ 飞书机器人权限、事件订阅与管理员身份已自动配置完成')}**`, {
                    size: 'notation',
                  }),
                ]
              : []),
            ...(engineLines.length > 0 ? [md(engineLines.join('\n'), { size: 'notation' })] : []),
            ...(status.defaultEngine || status.defaultWorkspace || status.version
              ? [
                  md(
                    faint(
                      [
                        status.defaultEngine ? `默认引擎：${plain(status.defaultEngine, 16)}` : undefined,
                        status.defaultWorkspace ? `默认工作区：${plain(status.defaultWorkspace, 48)}` : undefined,
                        status.version ? `版本 v${plain(status.version, 24)}` : undefined,
                      ]
                        .filter(Boolean)
                        .join('  ·  '),
                    ),
                    { size: 'notation' },
                  ),
                ]
              : []),
          ],
          { border: status.welcome ? 'sc_green' : undefined },
        ),
      );
    }
    elements.push(
      panel([
        md(
          muted(
            '• **直接提问**：发送消息、图片或文件即可开始新对话\n' +
              '• **新建项目群**：发送 `/new 会话名`（或 `/new -cursor`、`/new -claude`、`/new -kiro`、`/new -codex`、`/new -qoder`、`/new -agy 会话名`）创建新会话群\n' +
              '• **快捷管控**：点下方按钮先选好工作区、模型、引擎、运行模式或查看技能',
          ),
          { size: 'notation' },
        ),
      ]),
    );
    elements.push(menuActionsRow(status));
    if (status.welcome || !status.isGroup) {
      elements.push(...welcomeGuideElements());
    }
    const emptyTitle = status.botName
      ? `${plain(status.botName, 36)} 已就绪`
      : status.welcome
        ? '多智能体网关已成功绑定'
        : undefined;
    return themedCard({
      pill: { text: 'MENU', color: status.welcome ? 'sc_green' : stateColor },
      pillActions: [
        statusChip('刷新', scope, STATUS_REFRESH, { variant: 'ghost', hoverTip: REFRESH_TIP }),
        panelCloseChip(scope),
      ],
      ...(emptyTitle ? { title: emptyTitle } : {}),
      subtitle:
        status.subtitle ??
        (status.welcome
          ? '已连接本地 DeepSeek Harness / Cursor / Claude Code / Kiro / Codex / Qoder 多引擎 · 这个对话还没有会话'
          : '这个对话还没有会话'),
      elements,
    });
  }

  if (busy) {
    elements.push(
      panel([md(`${tone('sc_blue', '● 正在生成回复')}  ${muted('结束后才能压缩上下文')}`, { size: 'notation' })], {
        border: 'sc_blue',
        padding: '6px 12px 6px 12px',
      }),
    );
  }

  elements.push(contextPanel(status));

  elements.push(menuActionsRow(status));

  return themedCard({
    pill: { text: 'MENU', color: stateColor },
    pillActions: [
      callbackChip(
        '刷新',
        withNonce({ action: ACTION_STATUS, op: STATUS_REFRESH, ...scopeOf(scope) }),
        { variant: 'ghost', hoverTip: REFRESH_TIP },
      ),
      panelCloseChip(scope),
    ],
    title: plain(status.model, 48),
    titleIcon: status.vendorIconKey,
    titleTag: { text: busy ? '忙碌' : '就绪', color: stateColor },
    subtitle: status.subtitle,
    elements,
  });
}

/**
 * Render the `/update` interactive card: displays local vs remote version/commit, release notes,
 * and the one-click hot-update button. The permission check moved to the `/cli` card.
 *
 * @param {Record<string, any>} [info]
 */
export function updateCard(info: any = {}) {
  const scope = info.scope;
  const hasUpdate = Boolean(info.hasUpdate);
  const completed = Boolean(info.completed);
  const restarting = Boolean(info.restarting);
  const currentBuildId = plain(info.currentBuildId || info.currentVersion || '未知', 40);
  const latestBuildId = plain(info.latestBuildId || info.latestVersion || currentBuildId, 40);
  const modeLabel = info.installMode === 'git' ? 'Git 源码仓库模式' : '独立安装包模式 (~/.feishu-channel/app)';
  const autoUpdateOn = info.autoUpdate === true;
  const autoUpdateLabel = autoUpdateOn
    ? '已开启（每日 11:00 检测新版本并自动升级）'
    : '已关闭（每日 11:00 检测新版本并提醒，其他时间可手动更新）';

  const elements: any[] = [];
  if (info.note) {
    elements.push(noteLine(info.note, noteColor(info.noteTone)));
  }

  const blockedByNode = Boolean(info.blockedByNode) && !completed && !restarting;
  const installing = Boolean(info.installing);
  const statusHeadline = completed
    ? `**${tone('sc_green', `● 已成功更新至 v${latestBuildId}`)}**`
    : installing
      ? `**${tone('sc_blue', `● 正在下载并校验更新包…`)}**`
      : restarting
        ? `**${tone('sc_blue', `● 正在平滑重启以激活 v${latestBuildId}…`)}**`
        : blockedByNode
          ? `**${tone('sc_yellow', `● 新版本 v${latestBuildId} 需要 Node.js ${plain(info.minNode || '22', 12)} 以上（当前 v${plain(info.nodeVersion || '', 16)}）`)}**`
          : hasUpdate
            ? `**${tone('sc_blue', `● 发现新版本 v${latestBuildId}`)}**`
            : `**${tone('sc_green', `● 当前已是最新版本 v${currentBuildId}`)}**`;

  const summaryLines: any[] = [
    md(statusHeadline, { size: 'normal' }),
    md(
      muted(
        `当前版本：v${currentBuildId}  ·  远端最新：v${latestBuildId}${info.publishedAt ? `  ·  发布于 ${plain(info.publishedAt.slice(0, 19).replace('T', ' '), 24)}` : ''}`,
      ),
      { size: 'notation' },
    ),
    md(faint(`运行方式：${modeLabel}  ·  自动更新：${autoUpdateLabel}`), { size: 'notation' }),
  ];

  if (info.notes) {
    summaryLines.push(md(muted(`更新说明：${plain(info.notes, 180)}`), { size: 'notation' }));
  }
  if (info.error && !completed && !restarting && !blockedByNode) {
    summaryLines.push(
      md(tone('sc_yellow', `版本源检查提示：${plain(info.error, 140)}`), { size: 'notation' }),
    );
  }
  const upgradeSteps = blockedByNode && Array.isArray(info.upgradeSteps) ? info.upgradeSteps : [];
  if (upgradeSteps.length > 0) {
    summaryLines.push(
      md(
        [
          tone('sc_yellow', '当前版本会继续正常运行，升级 Node.js 后才能收到新版本。在运行网关的电脑上执行：'),
          ...upgradeSteps.map((step, index) =>
            [
              `${index + 1}. ${escapeInline(step.text)}`,
              step.command ? `\`${String(step.command).replace(/`/g, "'")}\`` : '',
            ]
              .filter(Boolean)
              .join('\n'),
          ),
        ].join('\n'),
        { size: 'notation' },
      ),
    );
  }

  elements.push(
    panel(summaryLines, {
      border: hasUpdate || restarting ? 'sc_blue' : completed ? 'sc_green' : blockedByNode ? 'sc_yellow' : undefined,
    }),
  );

  if (!restarting) {
    const showPermissions = Boolean(info.permissions || info.permUrl);

    // Only the post-update notice still carries a report here; the check itself lives on /cli.
    if (showPermissions) elements.push(permissionsPanel({ permissions: info.permissions, permUrl: info.permUrl }));

    const actionChips: any[] = [
      ...(blockedByNode
        ? []
        : [
            callbackChip(
              hasUpdate ? `立即更新到 v${latestBuildId}` : '重新拉取并热重载',
              withNonce({ action: ACTION_UPDATE, op: UPDATE_RUN, ...scopeOf(scope) }),
              {
                variant: hasUpdate ? 'primary' : 'secondary',
                hoverTip: hasUpdate
                  ? '下载最新安装包并平滑热重启网关（不断连正在进行的对话）'
                  : '强制重新校验最新版本并平滑热重启网关',
              },
            ),
          ]),
      callbackChip(
        autoUpdateOn ? '关闭自动更新' : '开启自动更新',
        withNonce({ action: ACTION_UPDATE, op: UPDATE_AUTO, auto: !autoUpdateOn, ...scopeOf(scope) }),
        {
        hoverTip: autoUpdateOn
          ? '切换为手动更新（默认）：每日早上 11:00 检测到新版本时发送通知提醒，由您点击后再更新'
          : '开启自动更新：每日早上 11:00 检测到新版本且网关空闲时自动升级并发送通知提醒',
        },
      ),
      callbackChip(
        '检查更新',
        withNonce({ action: ACTION_UPDATE, op: UPDATE_VIEW, ...scopeOf(scope) }),
        {
          variant: 'ghost',
          hoverTip: REFRESH_TIP,
        },
      ),
    ];
    elements.push(chipRow(actionChips, '4px 0px 0px 0px', 'flow'));
  }

  elements.push(
    footnote(
      '提示：默认关闭自动更新，检测到新版本时会发送通知提醒您点击升级；也可点击「开启自动更新」或发送 /update auto [on|off] 切换。',
    ),
  );

  return themedCard({
    pill: {
      text: 'UPDATE',
      color: restarting || hasUpdate ? 'sc_blue' : 'sc_green',
    },
    pillActions: [
      menuBackChip(scope),
      ...(restarting
        ? []
        : [
            callbackChip(
              '刷新',
              withNonce({ action: ACTION_UPDATE, op: UPDATE_VIEW, ...scopeOf(scope) }),
              { variant: 'ghost', hoverTip: REFRESH_TIP },
            ),
          ]),
      panelCloseChip(scope),
    ],
    title: completed
      ? `网关已更新至 v${latestBuildId}`
      : installing
        ? '正在下载并安装网关更新…'
        : restarting
          ? `正在更新至 v${latestBuildId}`
          : '网关版本管理',
    subtitle: completed
      ? '新版本 Worker 已完成平滑接力，多引擎（DeepSeek Harness / Cursor / Claude Code / Kiro / Codex / Qoder）与飞书长连接就绪'
      : '支持 GitHub Release 在线热升级与自动更新',
    elements,
  });
}

/**
 * Render the first-time welcome card sent to the user's direct chat right after scan-to-bind completes.
 * Unified with `statusCard` so the first card is already the full `/menu` control center.
 *
 * @param {Record<string, any>} [info]
 */
export function welcomeCard(info: any = {}) {
  return statusCard({ ...info, welcome: true });
}
