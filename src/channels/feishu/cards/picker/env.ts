/**
 * `/env` · 环境与自检: the one card for "is this gateway healthy, and what does it run on".
 *
 * Top to bottom, each part read from the same probes the gateway acts on:
 * - **最近异常**: this run's failures, shown first and in red, only when there are any.
 * - **飞书渠道**: credentials, token, long connection, the `/` panel, card creation, the spinner.
 *   Checks only; nothing to press.
 * - **本机环境**: Node, Git and lark-cli, which the gateway itself needs, plus its state directory. A
 *   missing one has an 「安装」 button that runs its install command on the gateway host (owner only).
 * - **引擎**: one line per engine. Installing an engine is done on the engine card, so this section
 *   links there instead of repeating the buttons.
 * - **网关**: the running build and whether a newer one is published.
 *
 * The 「加入交流群」 button is on the `/menu` card, not here; see `COMMUNITY_GROUP_URL`.
 *
 * @module src/channels/feishu/cards/picker/env
 */

import { ACTION_ENGINE, ACTION_ENV, ACTION_UPDATE, ENGINE_VIEW, ENV_INSTALL, ENV_VIEW, UPDATE_VIEW, withNonce } from '../design/actions.js';
import { REFRESH_TIP } from '../design/format.js';
import { callbackChip, escapeInline, faint, footnote, ink, md, muted, noteColor, noteLine, panel, panelRow, plain, tone } from '../design/primitives.js';
import { themedCard } from '../design/shell.js';
import { menuBackChip, panelCloseChip, scopeOf } from './shared.js';

/**
 * The users' group. Public and joined by link: each gateway runs its own bot, none of which is a member
 * there, so no bot could add anyone to it.
 */
export const COMMUNITY_GROUP_URL =
  'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=b5dte7dc-9d5b-47cb-9c3a-27a5ab7f7c04';

/**
 * One dependency as a card row needs it. Built by the handler from `shared/dependencies.ts` and the
 * engine probes, so the card itself knows nothing about how anything is detected.
 *
 * @typedef {object} EnvRow
 * @property {string} id
 * @property {string} label
 * @property {'ok'|'missing'|'auth'|'installing'} state
 * @property {string} [version]
 * @property {string} [detail]
 * @property {boolean} [installable] An install command exists for this platform.
 * @property {string} [manual] The command to run by hand.
 * @property {string} [hint] What to do after installing (login).
 */

function stateBadge(row) {
  if (row.state === 'ok') return tone('sc_green', `● 就绪${row.version ? ` ${plain(row.version, 28)}` : ''}`);
  if (row.state === 'installing') return tone('sc_blue', '● 正在安装…');
  if (row.state === 'auth') return tone('sc_yellow', '○ 已安装，未登录');
  return tone('sc_yellow', '○ 未安装');
}

/** The install chip for a row, or nothing when the row needs none or cannot have one. */
export function envInstallChip(row, scope, { busy = false, from = '' }: { busy?: boolean; from?: string } = {}) {
  if (row.state !== 'missing' || !row.installable) return undefined;
  // `f` names the card to redraw with the outcome: the engine card when clicked there
  const value = { action: ACTION_ENV, op: ENV_INSTALL, d: row.id, ...(from ? { f: from } : {}), ...scopeOf(scope) };
  return callbackChip('安装', withNonce(value), {
    variant: busy ? 'ghost' : 'primary',
    hoverTip: busy ? '另一项正在安装，完成后再试' : `在运行网关的电脑上安装 ${row.label}`,
    confirm: busy
      ? undefined
      : {
          title: `安装 ${row.label}`,
          text: `将在运行网关的电脑上执行：${plain(row.manual || '', 160)}`,
        },
  });
}

/** The body lines under a row's title: state detail, the manual command, the next step. */
function envRowLines(row) {
  const lines: string[] = [];
  if (row.detail) lines.push(faint(plain(row.detail, 120)));
  if (row.state === 'missing' && row.manual) {
    lines.push(muted(`手动安装：\`${String(row.manual).replace(/`/g, "'").slice(0, 200)}\``));
  }
  if (row.state === 'auth' && row.hint) lines.push(tone('sc_yellow', plain(row.hint, 120)));
  return lines;
}

function rowElement(row, scope, busy) {
  const chip = envInstallChip(row, scope, { busy });
  return panelRow(
    [
      md(`**${ink(plain(row.label, 28))}**  ${stateBadge(row)}`, { size: 'normal' }),
      ...envRowLines(row).map((line) => md(line, { size: 'notation' })),
    ],
    chip ? [chip] : [],
    row.state === 'ok' ? {} : { border: row.state === 'installing' ? 'sc_blue' : 'sc_yellow' },
  );
}

/** A self-check row (`shared/doctor.ts`) as one markdown line. Escaped: it carries paths and API errors. */
const CHECK_MARK = { ok: '✓', warn: '!', bad: '✕' };
const CHECK_COLOUR = { ok: 'sc_green', warn: 'sc_yellow', bad: 'sc_red' };
function checkLine(row) {
  const head = `${tone(CHECK_COLOUR[row.status] ?? 'sc_yellow', CHECK_MARK[row.status] ?? '!')} **${ink(escapeInline(row.label))}**`;
  const detail = escapeInline(row.detail ?? '');
  return `${head}  ${row.status === 'ok' ? faint(detail) : muted(detail)}`;
}

/** A section heading with its one-word verdict. */
function heading(title, verdict) {
  return md(`**${title}**  ${verdict}`, { size: 'normal' });
}

/** `n 项异常` / `n 项待确认` / `正常` for a set of self-check rows. */
function verdictOf(rows) {
  const bad = rows.filter((row) => row.status === 'bad').length;
  const warn = rows.filter((row) => row.status === 'warn').length;
  if (bad) return tone('sc_red', `${bad} 项异常`);
  if (warn) return tone('sc_yellow', `${warn} 项待确认`);
  return tone('sc_green', '正常');
}

/** A short engine line: name and state, no button (installing lives on the engine card). */
function engineLine(row) {
  const detail = row.state === 'ok' ? '' : row.state === 'auth' && row.hint ? `  ${faint(plain(row.hint, 60))}` : '';
  return `**${ink(plain(row.label, 28))}**  ${stateBadge(row)}${detail}`;
}

/**
 * @param {object} input
 * @param {EnvRow[]} input.base
 * @param {EnvRow[]} input.engines
 * @param {{ rows: object[], summary: string } | { error: string }} [input.checks] The self-check report.
 * @param {{ currentBuildId?: string, latestBuildId?: string, hasUpdate?: boolean }} [input.gateway]
 * @param {string} [input.installing] Id of the dependency being installed right now.
 * @param {boolean} [input.canInstall] Whether the viewer may press install (system owner, owner bound).
 * @param {object} [input.scope]
 * @param {string} [input.note]
 * @param {'success'|'warning'|'error'|'info'} [input.noteTone]
 */
export function envCard({
  base = [],
  engines = [],
  checks,
  gateway = {},
  installing,
  canInstall = true,
  scope,
  note,
  noteTone,
}: any) {
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteColor(noteTone)));

  const busy = Boolean(installing);
  const mark = (rows) => rows.map((row) => (row.id === installing ? { ...row, state: 'installing' } : row));
  const gate = (rows) => (canInstall ? rows : rows.map((row) => ({ ...row, installable: false })));
  const baseRows = gate(mark(base));
  const engineRows = mark(engines);
  const checkRows: any[] = Array.isArray(checks?.rows) ? checks.rows : [];
  const inSection = (name) => checkRows.filter((row) => (row.section ?? 'channel') === name);

  // ── 最近异常: first, and only when there is something to read
  const failures = inSection('failures').filter((row) => row.status !== 'ok');
  for (const row of failures) {
    elements.push(panel([md(checkLine(row), { size: 'notation' })], { border: 'sc_red' }));
  }

  // ── 飞书渠道
  const channel = inSection('channel');
  if (checks?.error) {
    elements.push(heading('飞书渠道', tone('sc_red', '自检失败')));
    elements.push(panel([md(muted(escapeInline(plain(checks.error, 200))), { size: 'notation' })], { border: 'sc_red' }));
  } else if (channel.length) {
    elements.push(heading('飞书渠道', verdictOf(channel)));
    elements.push(panel([md(channel.map(checkLine).join('\n'), { size: 'notation' })]));
  }

  // ── 本机环境: the base dependencies, then the state directory
  const missingBase = baseRows.filter((row) => row.state === 'missing').length;
  const local = inSection('local');
  const localBad = local.some((row) => row.status === 'bad');
  elements.push(
    heading(
      '本机环境',
      missingBase
        ? tone('sc_yellow', `${missingBase} 项缺失`)
        : localBad
          ? verdictOf(local)
          : tone('sc_green', '已就绪'),
    ),
  );
  for (const row of baseRows) elements.push(rowElement(row, scope, busy));
  for (const row of local) {
    elements.push(panel([md(checkLine(row), { size: 'notation' })], row.status === 'ok' ? {} : { border: 'sc_yellow' }));
  }

  // ── 引擎: a summary; installing and switching are on the engine card
  const readyEngines = engineRows.filter((row) => row.state === 'ok').length;
  elements.push(heading('引擎', faint(`${readyEngines}/${engineRows.length} 可用 · 只用本机已有的，缺的在引擎卡片里安装`)));
  elements.push(
    panelRow(
      [md(engineRows.map(engineLine).join('\n'), { size: 'notation' })],
      [
        callbackChip('切换 / 安装', withNonce({ action: ACTION_ENGINE, op: ENGINE_VIEW, ...scopeOf(scope) }), {
          hoverTip: '打开引擎卡片：切换本对话的引擎，或安装缺少的引擎',
        }),
      ],
    ),
  );

  // ── 网关
  const current = plain(gateway.currentBuildId || '未知', 40);
  const generation = inSection('gateway')[0];
  elements.push(
    panelRow(
      [
        md(
          `**网关**  ${gateway.hasUpdate ? tone('sc_blue', `● 有新版本 v${plain(gateway.latestBuildId || '', 40)}`) : tone('sc_green', `● v${current}`)}`,
          { size: 'normal' },
        ),
        ...(gateway.hasUpdate ? [md(muted(`当前 v${current}`), { size: 'notation' })] : []),
        ...(generation ? [md(faint(escapeInline(generation.detail ?? '')), { size: 'notation' })] : []),
      ],
      [
        callbackChip('版本更新', withNonce({ action: ACTION_UPDATE, op: UPDATE_VIEW, ...scopeOf(scope) }), {
          variant: gateway.hasUpdate ? 'primary' : undefined,
          hoverTip: '检查网关更新、一键热升级',
        }),
      ],
      gateway.hasUpdate ? { border: 'sc_blue' } : {},
    ),
  );

  // ── 最近交互: for whoever the card is forwarded to; quiet, at the end
  const trail = inSection('trail').filter((row) => row.detail && !/^没有记录/.test(row.detail));
  for (const row of trail) elements.push(panel([md(checkLine(row), { size: 'notation' })], { fill: 'sc_panel' }));

  elements.push(
    footnote(
      canInstall
        ? '「安装」会在运行网关的电脑上执行对应命令，装完自动重新检测。出问题时把这张卡片转发给维护者即可定位，凭证本身不会被打印。'
        : '安装需要系统管理员（Owner）操作，且网关需已绑定管理员。出问题时把这张卡片转发给维护者即可定位。',
    ),
  );

  const problems = checkRows.filter((row) => row.status === 'bad').length + (checks?.error ? 1 : 0);
  const pillColor = problems ? 'sc_red' : missingBase ? 'sc_yellow' : 'sc_green';
  const subtitle = problems
    ? `${problems} 项异常`
    : missingBase
      ? `本机环境缺 ${missingBase} 项`
      : checks?.summary && checks.summary !== '一切正常'
        ? checks.summary
        : `一切正常 · ${readyEngines} 个引擎可用`;

  return themedCard({
    pill: { text: 'ENV', color: pillColor },
    pillActions: [
      menuBackChip(scope),
      callbackChip('刷新', withNonce({ action: ACTION_ENV, op: ENV_VIEW, ...scopeOf(scope) }), {
        variant: 'ghost',
        hoverTip: REFRESH_TIP,
      }),
      panelCloseChip(scope),
    ],
    title: '环境与自检',
    subtitle,
    elements,
  });
}
