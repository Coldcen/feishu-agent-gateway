/**
 * The `/engine` picker: select or hot-swap the backend Agent engine (DeepSeek Harness vs Cursor).
 *
 * Works in both direct chats and session groups:
 * - Displays real-time local Agent detection status (Online/Offline badge, version, ACP protocol,
 *   authentication status).
 * - In a direct chat, switching engines sets the chat's active engine and switches/creates the bound
 *   session for that engine.
 * - In a session group, switching engines performs a **dual-track hot-swap**: the group's session
 *   for the previous engine is remembered in `state.engineSessions[chatId]` and the group switches
 *   to its session on the chosen engine (reusing an existing one for this group or creating one in
 *   the same workspace directory).
 * - Also allows setting the global default engine (`ENGINE_DEFAULT`).
 *
 * @module src/channels/feishu/cards/picker/engine
 */

import { ACTION_ENGINE, ENGINE_DEFAULT, ENGINE_SELECT, ENGINE_VIEW, withNonce } from '../design/actions.js';
import { REFRESH_TIP } from '../design/format.js';
import {
  callbackChip,
  escapeInline,
  faint,
  footnote,
  ink,
  md,
  muted,
  noteColor,
  noteLine,
  panelRow,
  plain,
  tone,
} from '../design/primitives.js';
import { themedCard } from '../design/shell.js';
import { envInstallChip } from './env.js';
import { menuBackChip, panelCloseChip, scopeOf } from './shared.js';
import { enginePillColor, engineRequiresOnline, engineVendorKey } from '../../../../engines/catalog.js';

/**
 * Render the `/engine` picker card.
 *
 * @param {object} input
 * @param {Array<{id: string, name: string, description?: string}>} input.engines
 * @param {string} input.active Currently active engine id (`'dsh' | 'cursor'`).
 * @param {string} [input.defaultId] Configured default engine id.
 * @param {boolean} [input.isGroup] Whether this chat is a session group.
 * @param {Record<string, string>} [input.engineSessions] Remembered `engineId -> sessionId` for this chat.
 * @param {Record<string, {online?: boolean, version?: string, protocol?: string, authenticated?: boolean, detail?: string, activeProcesses?: number, setupSteps?: Array<{text: string, command?: string}>}>} [input.engineStatuses]
 * @param {object} [input.scope]
 * @param {string} [input.note]
 * @param {'success'|'warning'|'error'} [input.noteTone]
 */

function engineBadge(engine: any, iconKeys?: Record<string, string>) {
  const vendor = engineVendorKey(engine.id);
  const key = iconKeys?.[vendor];
  if (!key) return undefined;
  return {
    tag: 'img',
    img_key: key,
    alt: { tag: 'plain_text', content: engine.name || vendor },
    preview: false,
    transparent: true,
    scale_type: 'crop_center',
    size: '20px 20px',
  };
}

export function engineCard({
  engines = [],
  active = 'dsh',
  defaultId = 'dsh',
  isGroup = false,
  engineSessions = {},
  engineStatuses = {},
  iconKeys = {},
  installs = {},
  installing,
  canInstall = false,
  scope,
  note,
  noteTone,
}: any) {
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteColor(noteTone)));

  for (const engine of engines) {
    const isActive = engine.id === active;
    const boundId = engineSessions?.[engine.id];
    const statusInfo = engineStatuses?.[engine.id];
    const label = plain(engine.name || engine.id, 32);

    let onlineBadge;
    if (statusInfo && typeof statusInfo.online === 'boolean') {
      const ver = statusInfo.version ? ` v${plain(statusInfo.version, 20)}` : '';
      onlineBadge = statusInfo.online
        ? tone('sc_green', `● 在线${ver}`)
        : tone('sc_yellow', '○ 离线');
    }

    const marks = [
      isActive ? tone('sc_green', '● 当前生效') : undefined,
      onlineBadge,
      !isActive && boundId ? tone('sc_blue', '● 已有会话可切换') : undefined,
      engine.id === defaultId ? faint('全局默认') : undefined,
      statusInfo?.protocol ? faint(String(statusInfo.protocol).toUpperCase()) : undefined,
    ]
      .filter(Boolean)
      .join('  ');

    // A missing engine gets an install button (system owner, owner bound) instead of a command to copy
    const install = installs?.[engine.id];
    const missing = statusInfo?.online === false && statusInfo?.installed === false && install?.installable;
    const installRow = missing
      ? {
          id: engine.id,
          label: engine.name || engine.id,
          state: installing === engine.id ? 'installing' : 'missing',
          installable: canInstall,
          manual: install.manual,
        }
      : undefined;
    const steps = installRow && canInstall ? [] : Array.isArray(statusInfo?.setupSteps) ? statusInfo.setupSteps : [];
    const detailParts = [
      engine.description ? muted(plain(engine.description, 90)) : undefined,
      statusInfo?.detail ? faint(`状态：${plain(statusInfo.detail, 80)}`) : undefined,
      installRow?.state === 'installing' ? tone('sc_blue', '● 正在安装…') : undefined,
      installRow && canInstall && installRow.state !== 'installing'
        ? faint('点「安装」会在运行网关的电脑上执行安装命令，装完自动重新检测。')
        : undefined,
      steps.length > 0
        ? [
            tone('sc_yellow', '处理方法（在运行网关的电脑上执行）：'),
            ...steps.map((step, index) =>
              [
                `${index + 1}. ${escapeInline(step.text)}`,
                step.command ? `\`${String(step.command).replace(/`/g, "'")}\`` : '',
              ]
                .filter(Boolean)
                .join('\n'),
            ),
            faint('处理完后点右上角「刷新」。'),
          ].join('\n')
        : undefined,
    ].filter(Boolean);

    const body: any[] = [
      md(`**${ink(label)}**  ${faint(`(${plain(engine.id, 16)})`)}${marks ? `  ${marks}` : ''}`, {
        size: 'normal',
      }),
      ...detailParts.map((line) => md(line, { size: 'notation' })),
    ];

    const chips: any[] = [];
    const installChip = installRow ? envInstallChip(installRow, scope, { busy: Boolean(installing), from: 'engine' }) : undefined;
    if (installChip) chips.push(installChip);
    if (!isActive && !installChip && !(engineRequiresOnline(engine.id) && statusInfo?.online === false)) {
      chips.push(
        callbackChip(
          '切换',
          withNonce({ action: ACTION_ENGINE, op: ENGINE_SELECT, e: engine.id, ...scopeOf(scope) }),
          {
            hoverTip: isGroup
              ? `本群热切换到 ${engine.name}（保留原引擎会话）`
              : `切换到 ${engine.name}`,
          },
        ),
      );
    }
    if (engine.id !== defaultId) {
      chips.push(
        callbackChip(
          '设为默认',
          withNonce({ action: ACTION_ENGINE, op: ENGINE_DEFAULT, e: engine.id, ...scopeOf(scope) }),
          {
            variant: 'ghost',
            hoverTip: `将新对话的全局默认引擎设为 ${engine.name}`,
          },
        ),
      );
    }

    const icon = engineBadge(engine, iconKeys);
    elements.push(
      panelRow(body, chips, {
        ...(isActive ? { border: 'sc_green' } : {}),
        ...(icon ? { icon } : {}),
      }),
    );
  }

  elements.push(
    footnote(
      isGroup
        ? '会话群支持热切换：切换后端引擎会自动接力当前工作目录，且随时可切换原引擎会话。也可发 /new -cursor、/new -claude、/new -kiro、/new -codex、/new -qoder、/new -antigravity 或 /new -paseo <名称> 新建群。'
        : '可用 /engine cursor、/engine dsh、/engine claude、/engine kiro、/engine codex、/engine qoder、/engine antigravity 或 /engine paseo 直接切换，或用 /engine default codex 设置全局默认引擎。',
    ),
  );

  const activeName = plain(engines.find((item) => item.id === active)?.name ?? active, 28);
  const activeIconKey = iconKeys?.[engineVendorKey(active)];
  return themedCard({
    pill: {
      text: 'ENGINE',
      color: enginePillColor(active),
    },
    pillActions: [
      menuBackChip(scope),
      callbackChip('刷新', withNonce({ action: ACTION_ENGINE, op: ENGINE_VIEW, ...scopeOf(scope) }), {
        variant: 'ghost',
        hoverTip: REFRESH_TIP,
      }),
      panelCloseChip(scope),
    ],
    title: activeName,
    titleIcon: activeIconKey,
    subtitle: `当前引擎：${activeName}`,
    elements,
  });
}
