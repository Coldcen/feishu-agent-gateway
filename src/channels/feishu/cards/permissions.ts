/**
 * The bot permission report: the default bind list, the tag extension list, event subscriptions, and
 * the custom-menu setup guide. Drawn inside the Feishu CLI card, where the app's permissions live.
 *
 * @module src/channels/feishu/cards/permissions
 */

import { DEFAULT_ADDONS, DEFAULT_EVENT_ITEMS, DEFAULT_PERMISSION_GROUPS, TAG_APPROVAL_SCOPES } from '../bind/session.js';
import { chipRow, ink, md, muted, panel, themeButton, tone } from './design/primitives.js';

/**
 * The check button's label, once a report is on screen.
 *
 * @param {Record<string, any>|undefined} perms
 * @param {boolean} shown
 */
export function permissionsChipLabel(perms: any, shown: boolean) {
  const inspected = perms?.inspected === true;
  if (shown && inspected && perms.allDefaultGranted && perms.allTagGranted) return '重新检测机器人权限';
  if (shown && inspected) return '重新检测 / 开通权限';
  return '检测机器人权限';
}

/**
 * @param {object} input
 * @param {Record<string, any>} [input.permissions] Result of `inspectBotPermissions`; absent before a check.
 * @param {string} [input.permUrl] Feishu's incremental grant link, when one was created.
 */
export function permissionsPanel({ permissions, permUrl }: any = {}) {
  const perms = permissions ?? {};
  const inspected = perms.inspected === true;
  const defaultTotal = perms.defaultTotal ?? DEFAULT_ADDONS.scopes.tenant.length;
  const defaultGranted = perms.defaultGrantedCount ?? 0;
  const tagTotal = perms.tagTotal ?? TAG_APPROVAL_SCOPES.length;
  const tagGranted = perms.tagGrantedCount ?? 0;
  const defaultGroups = Array.isArray(perms.groups)
    ? perms.groups
    : DEFAULT_PERMISSION_GROUPS.map((g) => ({
        ...g,
        totalCount: g.scopes.length,
        scopes: g.scopes,
      }));
  const tagScopes = Array.isArray(perms.tagScopes) ? perms.tagScopes : TAG_APPROVAL_SCOPES;

  const permHeader = inspected
    ? perms.allDefaultGranted && perms.allTagGranted
      ? `**${ink('机器人权限清单与状态')}**  ·  ${tone('sc_green', `● 全部已开通（清单内 ${defaultGranted}/${defaultTotal} · 清单外 ${tagGranted}/${tagTotal}）`)}`
      : perms.allDefaultGranted
        ? `**${ink('机器人权限清单与状态')}**  ·  ${tone('sc_green', `清单内 ${defaultGranted}/${defaultTotal} 已开通`)}  ·  ${tone('sc_yellow', `清单外 ${tagGranted}/${tagTotal} 已开通（未开通 ${perms.tagMissingScopes?.length ?? tagTotal - tagGranted} 项）`)}`
        : `**${ink('机器人权限清单与状态')}**  ·  ${tone('sc_red', `清单内 ${defaultGranted}/${defaultTotal} 已开通（未开通 ${perms.defaultMissingScopes?.length ?? 0} 项）`)}  ·  ${tone(perms.allTagGranted ? 'sc_green' : 'sc_yellow', `清单外 ${tagGranted}/${tagTotal} 已开通`)}`
    : `**${ink('机器人权限清单与状态')}**  ·  ${muted(`清单内 ${defaultTotal} 项 · 清单外 ${tagTotal} 项`)}`;

  const groupLines: any[] = [];
  for (const group of defaultGroups) {
    const badge =
      group.allGranted === true
        ? tone('sc_green', `● ${group.grantedCount}/${group.totalCount} 已开通`)
        : group.allGranted === false
          ? tone('sc_red', `○ ${group.grantedCount}/${group.totalCount} 已开通`)
          : muted(`◌ 共 ${group.totalCount} 项`);
    const scopeNames = (group.scopes ?? []).map((s) => `\`${s.scope}\``).join('、');
    groupLines.push(`${badge}  **${group.title}**：${scopeNames}`);
    if (Array.isArray(group.missingItems) && group.missingItems.length > 0) {
      groupLines.push(
        tone(
          'sc_red',
          `   ↳ 未开通：${group.missingItems.map((m) => `\`${m.scope}\`（${m.name}）`).join('、')}`,
        ),
      );
    }
  }

  const eventItems = Array.isArray(perms.eventItems) ? perms.eventItems : DEFAULT_EVENT_ITEMS;
  if (eventItems.length > 0) {
    const eventBadge = permUrl
      ? tone('sc_green', `● 共 ${eventItems.length} 项默认订阅（可一键同步）`)
      : tone('sc_green', `● 共 ${eventItems.length} 项默认订阅`);
    const eventNames = eventItems.map((e) => `\`${e.event}\`（${e.name}）`).join('、');
    groupLines.push(`${eventBadge}  **事件订阅与回调（含消息撤回）**：${eventNames}`);
  }

  const tagLines = tagScopes.map((item) => {
    const badge =
      item.granted === true
        ? tone('sc_green', '● 已开通')
        : item.granted === false
          ? tone('sc_yellow', '○ 未开通')
          : muted('◌ 待检测');
    return `${badge}  \`${item.scope}\` — ${item.name}（${item.desc}）`;
  });
  if (Array.isArray(perms.extraGrantedScopes) && perms.extraGrantedScopes.length > 0) {
    tagLines.push(
      `${tone('sc_green', '● 已开通')}  其他清单外权限（${perms.extraGrantedScopes.length} 项）：${perms.extraGrantedScopes.map((s) => `\`${s}\``).join('、')}`,
    );
  }

  const cleanAppId = typeof perms.appId === 'string' && perms.appId.trim() ? perms.appId.trim() : '';
  const openHost = perms.domain === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn';
  const botMenuConsoleUrl = cleanAppId
    ? `https://${openHost}/app/${encodeURIComponent(cleanAppId)}/bot`
    : `https://${openHost}/app`;
  const botMenuGuide =
    `**${ink('三、单聊机器人自定义菜单（按钮事件配置说明）')}**\n` +
    `${muted('网关已默认订阅 `application.bot.menu_v6` 菜单点击事件，无需额外申请接口权限，可直接在飞书后台配置菜单按钮：')}\n` +
    `1. 打开 [开放平台 · 机器人配置页](${botMenuConsoleUrl}) → 开启 **「机器人自定义菜单」**（支持可切换菜单或悬浮菜单）。\n` +
    `2. 添加菜单项，响应动作选择 **「推送事件」**，事件 Key 填入以下标识（点击即刻弹出对应卡片）：\n` +
    `   · \`menu\`（控制台） · \`workspace\`（工作区与会话） · \`engine\`（切换引擎） · \`model\`（切换模型）\n` +
    `   · \`mode\`（运行模式） · \`skills\`（技能管理） · \`env\`（环境与自检） · \`update\`（版本与权限）\n` +
    `3. 保存后前往左侧 **「版本管理与发布」** 创建版本并提交发布即可生效。`;

  const permPanelLines: any[] = [
    md(permHeader, { size: 'notation' }),
    md(
      muted(
        `说明：清单内权限为首次扫码绑定默认包含的 ${defaultTotal} 项基础权限；清单外权限为会话群自定义标签扩展权限（未开通时自动略过，不影响核心对话）。`,
      ),
      { size: 'notation' },
    ),
    md(
      `**${ink(inspected ? `一、清单内权限（默认绑定清单 · 已开通 ${defaultGranted}/${defaultTotal} 项 · 含 ${perms.eventsCount || 8} 项事件订阅与卡片回调）` : `一、清单内权限（默认绑定清单 · 共 ${defaultTotal} 项 · 含 ${perms.eventsCount || 8} 项事件订阅与卡片回调）`)}**\n${groupLines.join('\n')}`,
      { size: 'notation' },
    ),
    md(
      `**${ink(inspected ? `二、清单外权限（会话群标签扩展清单 · 已开通 ${tagGranted}/${tagTotal} 项）` : `二、清单外权限（会话群标签扩展清单 · 共 ${tagTotal} 项）`)}**\n${tagLines.join('\n')}`,
      { size: 'notation' },
    ),
    md(botMenuGuide, { size: 'notation' }),
  ];

  const permButtons: any[] = [];
  if (permUrl) {
    permButtons.push(
      themeButton(
        perms.allDefaultGranted ? '打开清单内权限与事件确认页' : '一键开通缺失的清单内权限',
        [{ type: 'open_url', default_url: permUrl }],
        {
          variant: perms.allDefaultGranted ? 'secondary' : 'primary',
          hoverTip: `打开飞书官方授权确认页，对比并开通清单内权限与 ${perms.eventsCount || 7} 项事件订阅`,
        },
      ),
    );
  } else if (perms.missingDefaultConsoleUrl) {
    permButtons.push(
      themeButton(
        '前往开放平台开通缺失的清单内权限',
        [{ type: 'open_url', default_url: perms.missingDefaultConsoleUrl }],
        {
          variant: 'primary',
          hoverTip: '在飞书开放平台直接开通缺失的清单内权限',
        },
      ),
    );
  }
  if (perms.tagConsoleUrl && (!inspected || !perms.allTagGranted || permUrl)) {
    permButtons.push(
      themeButton(
        perms.allTagGranted ? '查看清单外权限后台' : '前往开放平台开通清单外权限',
        [{ type: 'open_url', default_url: perms.tagConsoleUrl }],
        {
          variant: perms.allTagGranted ? 'secondary' : 'primary',
          hoverTip: '打开飞书开放平台当前机器人的权限管理页面，开通或查看清单外扩展权限',
        },
      ),
    );
  }
  if (permButtons.length > 0) {
    permPanelLines.push(chipRow(permButtons, '4px 0px 0px 0px', 'flow'));
  }

  const permBorder =
    permUrl
      ? 'sc_purple'
      : inspected && !perms.allDefaultGranted
        ? 'sc_red'
        : inspected && !perms.allTagGranted
          ? 'sc_yellow'
          : undefined;
  return panel(permPanelLines, { border: permBorder });
}
