/**
 * The Feishu CLI card: bind this gateway's app, jump straight to user login, and check the bot's
 * permissions.
 *
 * @module src/channels/feishu/cards/cli
 */

import { ACTION_CLI, CLI_BIND, CLI_LOGIN, CLI_PERMS, CLI_REFRESH, withNonce } from './design/actions.js';
import { callbackChip, chipRow, escapeInline, faint, ink, md, muted, noteLine, panel, plain, themeButton, tone, truncatePlainText } from './design/primitives.js';
import { themedCard } from './design/shell.js';
import { summarizeScopes } from '../cli/guard.js';
import { permissionsChipLabel, permissionsPanel } from './permissions.js';
import { menuBackChip, panelCloseChip, scopeOf } from './picker/shared.js';

const cliChip = (label, scope, op, extra: any = {}, options: any = {}) =>
  callbackChip(label, withNonce({ action: ACTION_CLI, op, ...scopeOf(scope), ...extra }), options);

/**
 * A login button. While the prepared link is live it opens the browser directly; otherwise it asks
 * the gateway for a new link.
 */
function loginButton(label, link, scope, extra, options) {
  return link
    ? themeButton(label, [{ type: 'open_url', default_url: link }], options)
    : cliChip(label, scope, CLI_LOGIN, extra, options);
}

function row(label, value) {
  return `• **${ink(label)}**：${value}`;
}

/**
 * @param {object} input
 * @param {object} [input.scope]
 * @param {string} [input.appId]
 * @param {boolean} [input.installed]
 * @param {string} [input.profile]
 * @param {boolean} [input.bound]
 * @param {boolean} [input.loggedIn]
 * @param {string} [input.userName]
 * @param {string} [input.identity]
 * @param {{ url?: string, state?: string, error?: string, domains?: string[], scopes?: string[], consoleUrl?: string, base?: boolean, live?: boolean }|null} [input.pending]
 * @param {string[]} [input.scopes]
 * @param {string} [input.note]
 * @param {string} [input.noteTone]
 * @param {Record<string, any>} [input.permissions] The bot permission report from the last check.
 * @param {string} [input.permUrl] Feishu's incremental grant link for the missing default scopes.
 * @param {boolean} [input.showPermissions]
 */
export function cliCard({
  scope,
  appId,
  installed,
  profile,
  bound,
  loggedIn,
  userName,
  identity,
  pending,
  scopes,
  note,
  noteTone,
  permissions,
  permUrl,
  showPermissions,
}: any = {}) {
  const app = appId ? `\`${truncatePlainText(String(appId).replace(/`/g, "'"), 40)}\`` : tone('sc_yellow', '未绑定');
  const cli = installed ? tone('sc_green', '已安装') : tone('sc_red', '未安装');
  const profileLine = bound
    ? tone('sc_green', plain(profile || 'feishu-gateway', 40))
    : tone('sc_yellow', '还没指向这个应用');
  const userLine = loggedIn
    ? tone('sc_green', plain(userName || '已登录', 40))
    : tone('sc_yellow', '未登录');
  const identityLine = identity ? faint(`（当前身份 ${plain(identity, 16)}）`) : '';
  const summary = summarizeScopes(scopes);
  const scopeLine =
    summary.total > 0
      ? summary.groups.map(([name, count]) => `${name} ${count}`).join(' · ') +
        (summary.rest > 0 ? ` · 另有 ${summary.rest} 类` : '') +
        faint(`（共 ${summary.total}）`)
      : tone('sc_yellow', '还没有查到');
  const missingScope =
    pending?.state === 'done' || pending?.base
      ? ''
      : Array.isArray(pending?.scopes)
        ? pending.scopes.find((item) => typeof item === 'string' && item)
        : '';
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteTone === 'error' ? 'sc_red' : noteTone === 'warn' || noteTone === 'warning' ? 'sc_yellow' : 'sc_green'));
  elements.push(
    panel([
      md(
        [
          row('网关应用', app),
          row('本机 CLI', cli),
          row('CLI 配置', profileLine),
          row('用户身份', `${userLine}${identityLine ? ` ${identityLine}` : ''}`),
          row('已开通', scopeLine),
        ].join('\n'),
        { size: 'notation' },
      ),
    ]),
  );
  elements.push(
    md(
      muted(
        '登录写在这台机器的飞书 CLI 里，代表点授权的那一个人。智能体调用会固定走这个应用。缺某一项权限时，卡片只补那一项。',
      ),
      { size: 'notation' },
    ),
  );

  // `live` is absent on views built by hand (tests, older callers): trust a waiting URL then.
  const live = pending?.state === 'waiting' && Boolean(pending?.url) && pending?.live !== false;
  const baseLink = live && pending?.base ? pending.url : '';
  const scopeLink = live && missingScope && !pending?.base ? pending.url : '';

  const actions: any[] = [];
  if (installed && appId && !bound) {
    actions.push(cliChip('绑定本应用', scope, CLI_BIND, {}, { variant: 'primary', hoverTip: '把本机 CLI 指到网关这个飞书应用' }));
  }
  if (installed && appId) {
    if (missingScope) {
      actions.push(
        loginButton(`授权 ${escapeInline(String(missingScope).slice(0, 36))}`, scopeLink, scope, { s: missingScope }, {
          variant: 'primary',
          hoverTip: '只申请这次调用缺的那一项',
        }),
      );
    }
    actions.push(
      loginButton('登录基础权限', baseLink, scope, { d: 'base' }, {
        variant: missingScope || loggedIn ? 'secondary' : 'primary',
        hoverTip: '在浏览器里确认消息和通讯录授权，不含需要审批的项',
      }),
    );
  }
  if (pending?.consoleUrl) {
    actions.push(
      themeButton('去后台开通', [{ type: 'open_url', default_url: pending.consoleUrl }], {
        variant: 'secondary',
        hoverTip: '这个应用还没开通 CLI 要的权限',
      }),
    );
  }
  // The bot's own permissions do not depend on the CLI, so the check is offered either way.
  const permsShown = Boolean(showPermissions || permissions || permUrl);
  actions.push(
    cliChip(permissionsChipLabel(permissions, permsShown), scope, CLI_PERMS, {}, {
      variant: 'secondary',
      hoverTip: '实时检测清单内与清单外权限的开通状态，并生成飞书官方增量授权链接',
    }),
  );
  elements.push(chipRow(actions, '2px 0px 0px 0px', 'flow'));
  if (permsShown) elements.push(permissionsPanel({ permissions, permUrl }));

  return themedCard({
    pill: { text: '飞书 CLI', color: loggedIn ? 'sc_green' : 'sc_blue' },
    pillActions: [
      menuBackChip(scope),
      cliChip('刷新', scope, CLI_REFRESH, {}, { variant: 'ghost', hoverTip: '重新读取 CLI 和登录状态' }),
      panelCloseChip(scope),
    ],
    title: '飞书 CLI',
    subtitle: loggedIn ? '用户身份已可用' : live ? '点登录后在浏览器确认，卡片会自动更新' : '绑定应用并登录用户身份',
    elements,
  });
}
