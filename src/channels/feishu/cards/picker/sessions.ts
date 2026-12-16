/**
 * The `/resume` & `/workspace` cards: client-adaptive (`pc` wide / `mobile` 4:10 compact) workspace
 * & session manager, `select_static` workspace quick-switcher, workspace removal, and the Local
 * Directory Browser + New Folder + Real-Time Preview card (`dirBrowserCard`) powered by Feishu's
 * native `standard_icon` library.
 *
 * @module src/channels/feishu/cards/picker/sessions
 */

import {
  ACTION_BIND,
  ACTION_ENGINE,
  ACTION_SESSION,
  ACTION_WORKSPACE,
  BIND_BACK,
  BIND_DIR_BROWSE,
  BIND_DIR_MKDIR,
  BIND_DIR_NATIVE,
  BIND_DIR_SELECT,
  BIND_QUICK_NEW,
  SESSION_ARCHIVE,
  SESSION_DIR_BROWSE,
  SESSION_DIR_MKDIR,
  SESSION_DIR_NATIVE,
  SESSION_DIR_SELECT,
  SESSION_HISTORY,
  ENGINE_VIEW,
  SESSION_OPEN,
  SESSION_REFRESH,
  SESSION_SWITCH,
  WORKSPACE_REMOVE,
  WORKSPACE_SWITCH,
  withNonce,
} from '../design/actions.js';
import { REFRESH_TIP, formatClock, formatWhen, shortenPath } from '../design/format.js';
import {
  autoRow,
  callbackChip,
  faint,
  footnote,
  ink,
  md,
  muted,
  noteColor,
  noteLine,
  panel,
  panelRow,
  pill,
  plain,
  preview,
  spacerDiv,
  tone,
  truncatePlainText,
  vendorImg,
} from '../design/primitives.js';
import { lightCard } from '../design/shell.js';
import { engineDisplayName } from '../../../../engines/catalog.js';
import {
  MODEL_CARD_SAFE_BYTES,
  SESSION_PAGE_SIZE,
  cardByteLength,
  menuBackChip,
  panelCloseChip,
  scopeOf,
} from './shared.js';
import { headUnits } from '../../../../shared/text.js';

/** Mobile compact page size to prevent vertical button squishing and long scroll on phones. */
export const MOBILE_SESSION_PAGE_SIZE = 5;

// ── /resume & /workspace ───────────────────────────────────────────────────────────

function sessionChip(label, scope, op, extra: any = {}, options: any = {}) {
  return callbackChip(label, withNonce({ action: ACTION_SESSION, op, ...scopeOf(scope), ...extra }), options);
}

/**
 * A small native Feishu button with optional `standard_icon`.
 */
function listButton(label, behaviors, options: any = {}) {
  const iconObj =
    typeof options.icon === 'string'
      ? {
          tag: 'standard_icon',
          token: options.icon,
          ...(options.iconColor ? { color: options.iconColor } : {}),
        }
      : options.icon;
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type: options.type ?? 'primary_text',
    size: 'small',
    ...(iconObj ? { icon: iconObj } : {}),
    ...(options.confirm
      ? {
          confirm: {
            title: { tag: 'plain_text', content: options.confirm.title },
            text: { tag: 'plain_text', content: options.confirm.text },
          },
        }
      : {}),
    behaviors,
  };
}

/** `provider/model` → `model`, the same tail the reply card shows. */
function modelLabel(model) {
  const name = String(model ?? '').trim();
  if (!name) return '';
  return name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name;
}

/**
 * One conversation row inside the current workspace, adapted for `pc` wide vs `mobile` 4:10 compact layout.
 */
function sessionRow(session, scope, activeId, view: any = {}, { isMobile = false }: any = {}) {
  const isActive = session.sessionId === activeId;
  const maxTitleLen = isMobile ? 24 : 34;
  const maxModelLen = isMobile ? 18 : 28;
  const fallbackLabel = session.blank ? '新对话（待提问）' : '未命名对话';
  const title = session.title ? preview(session.title, maxTitleLen) : fallbackLabel;
  const mark = isActive ? `  ${tone('sc_green', '● 当前')}` : '';
  const name = plain(modelLabel(session.model), maxModelLen);
  const meta = [name, session.metaLine].filter(Boolean).join(' · ');
  const metaParts = [meta ? muted(meta) : undefined].filter(Boolean);
  const icon = vendorImg(session.vendorIconKey, isMobile ? '16px 16px' : '18px 18px');
  const fallbackTitleIcon = !icon
    ? {
        tag: 'standard_icon',
        token: isActive ? 'chat-done_outlined' : 'chat_outlined',
        color: isActive ? 'green' : 'blue',
      }
    : undefined;
  const isCodex = String(session.sessionId ?? '').startsWith('codex:');
  const historyChip = isCodex
    ? [
        listButton('历史', [
          {
            type: 'callback',
            value: withNonce({
              action: ACTION_SESSION,
              op: SESSION_HISTORY,
              ...scopeOf(scope),
              sid: session.sessionId,
              n: 5,
            }),
          },
        ]),
      ]
    : [];
  const chips: any[] = [
    ...historyChip,
    ...(session.groupLink
      ? [
          listButton(
            isMobile ? '群聊' : '打开群聊',
            [{ type: 'open_url', default_url: session.groupLink }],
            { icon: 'chat_outlined' },
          ),
        ]
      : []),
    ...(isActive
      ? []
      : [
          listButton('切换', [
            {
              type: 'callback',
              value: withNonce({
                action: ACTION_SESSION,
                op: SESSION_SWITCH,
                ...scopeOf(scope),
                sid: session.sessionId,
                ...view,
              }),
            },
          ]),
          listButton(
            '归档',
            [
              {
                type: 'callback',
                value: withNonce({
                  action: ACTION_SESSION,
                  op: SESSION_ARCHIVE,
                  ...scopeOf(scope),
                  sid: session.sessionId,
                  ...view,
                }),
              },
            ],
            { type: 'danger_text' },
          ),
        ]),
  ];

  // On 4:10 mobile screens, placing 2–3 action buttons in the same horizontal row as the session title
  // squeezes the title and wraps button labels vertically. Stack the title/metadata on top and place
  // the action buttons in a clean second row.
  if (isMobile && chips.length > 0) {
    const titleElem = md(`**${ink(title)}**${mark}`, {
      size: 'normal',
      ...(fallbackTitleIcon ? { icon: fallbackTitleIcon } : {}),
    });
    const topContent = icon
      ? [
          {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '6px',
            vertical_align: 'center',
            columns: [
              { tag: 'column', width: 'auto', vertical_align: 'center', elements: [icon] },
              { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [titleElem] },
            ],
          },
        ]
      : [titleElem];
    return panel(
      [
        ...topContent,
        ...(metaParts.length ? [md(metaParts.join(' · '), { size: 'notation' })] : []),
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          margin: '4px 0px 0px 0px',
          columns: chips.map((chip) => ({
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [chip],
          })),
        },
      ],
      {
        fill: 'sc_canvas',
        border: isActive ? 'sc_green' : 'sc_border',
        padding: '6px 10px 6px 10px',
      },
    );
  }

  return panelRow(
    [
      md(`**${ink(title)}**${mark}`, {
        size: 'normal',
        ...(fallbackTitleIcon ? { icon: fallbackTitleIcon } : {}),
      }),
      ...(metaParts.length ? [md(metaParts.join(' · '), { size: 'notation' })] : []),
    ],
    chips,
    {
      fill: 'sc_canvas',
      border: isActive ? 'sc_green' : 'sc_border',
      padding: isMobile ? '6px 10px 6px 10px' : '8px 10px 8px 10px',
      ...(icon ? { icon } : {}),
    },
  );
}

/** ‹ prev · text · next ›. A side with no target is a spacer, so the text stays centred. */
function pageBar(text, prev, next, makeChip) {
  if (prev === undefined && next === undefined) return undefined;
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    margin: '4px 0px 0px 0px',
    columns: [
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [prev !== undefined ? makeChip('‹ 上一页', prev) : spacerDiv()],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        elements: [md(faint(text), { size: 'notation', align: 'center' })],
      },
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [next !== undefined ? makeChip('下一页 ›', next) : spacerDiv()],
      },
    ],
  };
}

/**
 * Build the unified Workspace Header & Controls section:
 *  1. Merged workspace summary box (workspace title, current badge, session & workspace count,
 *     full path, and right-aligned "进入工作区" / "移除工作区" buttons with confirmation).
 *  2. `select_static` workspace quick-switcher dropdown.
 *  3. Engine & directory toolbar, adapted for PC wide layout vs Mobile 4:10 layout
 *     (Mobile keeps `浏览 / 新建本地目录` while `系统弹窗选目录` is shown only on PC).
 */
function workspaceOverviewSection(
  workspaces,
  activeWorkspace,
  scope,
  /** @type {{ isMobile?: boolean, canOpenNativeDialog?: boolean, includeDropdown?: boolean, activeEngine?: string, nowMs?: number }} */ {
    isMobile = false,
    canOpenNativeDialog = true,
    includeDropdown = true,
    activeEngine,
    nowMs = Date.now(),
  }: any = {},
) {
  const out: any[] = [];
  const startPath = activeWorkspace?.path ?? workspaces[0]?.path;

  // 1. Unified Workspace Summary Header Box (replaces the old duplicate top subtitle + bottom panel)
  if (activeWorkspace) {
    const mark = activeWorkspace.current ? `  ${tone('sc_green', '● 当前')}` : '';
    const when = activeWorkspace.lastUsedAt ? ` · ${formatWhen(activeWorkspace.lastUsedAt, { nowMs })}` : '';
    const total =
      activeWorkspace.sessionTotal ??
      activeWorkspace.sessionCount ??
      activeWorkspace.sessions?.length ??
      0;
    const summary = `${total} 个会话${when}`;
    const maxPathLen = isMobile ? 38 : 68;
    const wsTitleIcon = {
      tag: 'standard_icon',
      token: 'folder_outlined',
      color: activeWorkspace.current ? 'green' : 'blue',
    };

    const wsButtons: any[] = [];
    if (!activeWorkspace.current) {
      wsButtons.push(
        listButton(
          total > 0 ? '进入工作区' : '进入并开启会话',
          [
            {
              type: 'callback',
              value: withNonce({
                action: ACTION_WORKSPACE,
                op: WORKSPACE_SWITCH,
                ...scopeOf(scope),
                wid: activeWorkspace.id,
              }),
            },
          ],
          { icon: 'right_outlined' },
        ),
      );
    }
    wsButtons.push(
      listButton(
        isMobile ? '移除' : '移除工作区',
        [
          {
            type: 'callback',
            value: withNonce({
              action: ACTION_WORKSPACE,
              op: WORKSPACE_REMOVE,
              ...scopeOf(scope),
              wid: activeWorkspace.id,
            }),
          },
        ],
        {
          type: 'danger_text',
          confirm: {
            title: `从列表移除工作区「${plain(activeWorkspace.title, 24)}」？`,
            text: '仅从工作区列表中移除该记录，不会删除本地磁盘上的目录和代码文件。',
          },
        },
      ),
    );

    if (isMobile && wsButtons.length > 1) {
      out.push(
        panel(
          [
            md(
              `**${ink(plain(activeWorkspace.title, 22))}**${mark}  ${faint(summary)}`,
              { size: 'normal', icon: wsTitleIcon },
            ),
            md(muted(plain(shortenPath(activeWorkspace.path, maxPathLen), maxPathLen)), { size: 'notation' }),
            {
              tag: 'column_set',
              flex_mode: 'none',
              horizontal_spacing: '8px',
              margin: '4px 0px 0px 0px',
              columns: wsButtons.map((btn) => ({
                tag: 'column',
                width: 'auto',
                vertical_align: 'center',
                elements: [btn],
              })),
            },
          ],
          { padding: '8px 10px 8px 10px' },
        ),
      );
    } else {
      out.push(
        panelRow(
          [
            md(
              `**${ink(plain(activeWorkspace.title, isMobile ? 22 : 32))}**${mark}  ${faint(summary)}`,
              { size: 'normal', icon: wsTitleIcon },
            ),
            md(muted(plain(shortenPath(activeWorkspace.path, maxPathLen), maxPathLen)), { size: 'notation' }),
          ],
          wsButtons,
          {
            padding: isMobile ? '8px 10px 8px 10px' : '8px 12px 8px 12px',
          },
        ),
      );
    }
  }

  // 2. Workspace Quick-Switcher Dropdown (`select_static`)
  if (includeDropdown && workspaces.length > 0) {
    // The dropdown is the only way to reach workspaces outside the active one.
    // Session row pagination must not truncate this searchable list.
    const sliced = workspaces;
    const titleCounts = new Map<any, any>();
    for (const ws of sliced) {
      titleCounts.set(ws.title, (titleCounts.get(ws.title) ?? 0) + 1);
    }
    const options = sliced.map((ws) => {
      const count = ws.sessionCount ?? 0;
      const countText = `${count} 个会话`;
      const isDup = (titleCounts.get(ws.title) ?? 0) > 1;
      const parentSeg = isDup
        ? String(ws.path ?? '')
            .replace(/[\\/]+$/, '')
            .split(/[\\/]/)
            .slice(-2, -1)[0]
        : '';
      const displayTitle = parentSeg ? `${ws.title} (${parentSeg})` : ws.title;
      const meta = ws.current ? `当前 · ${countText}` : countText;
      const label = headUnits(`${displayTitle}（${meta}）`, 60);
      return {
        text: { tag: 'plain_text', content: label },
        icon: {
          tag: 'standard_icon',
          token: 'folder_outlined',
          color: ws.current ? 'green' : 'blue',
        },
        value: String(ws.id),
      };
    });
    const activeInOptions =
      activeWorkspace && sliced.some((ws) => String(ws.id) === String(activeWorkspace.id))
        ? String(activeWorkspace.id)
        : undefined;

    out.push({
      tag: 'select_static',
      width: 'fill',
      ...(activeInOptions ? { initial_option: activeInOptions } : {}),
      placeholder: {
        tag: 'plain_text',
        content: isMobile
          ? `切换工作区（共 ${workspaces.length} 个）`
          : `快速搜索 / 切换工作区（共 ${workspaces.length} 个，点开可输入关键词过滤）`,
      },
      options,
      behaviors: [
        {
          type: 'callback',
          value: withNonce({
            action: ACTION_WORKSPACE,
            op: WORKSPACE_SWITCH,
            ...scopeOf(scope),
          }),
        },
      ],
    });
  }

  // 3. Engine & Local Directory Toolbar (single clickable engine button + directory browser buttons)
  const dirBrowseBtn = listButton(
    '浏览 / 新建本地目录',
    [
      {
        type: 'callback',
        value: withNonce({
          action: ACTION_SESSION,
          op: SESSION_DIR_BROWSE,
          ...scopeOf(scope),
          ...(startPath ? { p: startPath } : {}),
        }),
      },
    ],
    { type: 'primary_text', icon: 'folder_outlined' },
  );

  const showNativeDialog = !isMobile && canOpenNativeDialog;
  const dirNativeBtn = showNativeDialog
    ? listButton(
        '系统弹窗选目录',
        [
          {
            type: 'callback',
            value: withNonce({
              action: ACTION_SESSION,
              op: SESSION_DIR_NATIVE,
              ...scopeOf(scope),
              ...(startPath ? { p: startPath } : {}),
            }),
          },
        ],
        { type: 'primary_text', icon: 'folder_outlined' },
      )
    : null;

  const engineLabel = engineDisplayName(activeEngine);
  const engineSwitchBtn = listButton(
    `引擎：${engineLabel}`,
    [
      {
        type: 'callback',
        value: withNonce({
          action: ACTION_ENGINE,
          op: ENGINE_VIEW,
          ...scopeOf(scope),
        }),
      },
    ],
    { type: 'default', icon: 'switch_outlined', iconColor: 'blue' },
  );

  const actionCols: any[] = [];
  if (engineSwitchBtn) {
    actionCols.push({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [engineSwitchBtn],
    });
  }
  actionCols.push({
    tag: 'column',
    width: 'auto',
    vertical_align: 'center',
    elements: [dirBrowseBtn],
  });
  if (dirNativeBtn) {
    actionCols.push({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [dirNativeBtn],
    });
  }
  out.push({
    tag: 'column_set',
    flex_mode: isMobile ? 'flow' : 'none',
    horizontal_spacing: '8px',
    margin: '2px 0px 4px 0px',
    columns: actionCols,
  });

  return out;
}

/**
 * Render the focused workspace's session list (header is already merged into `workspaceOverviewSection`).
 */
function activeWorkspaceSessions(
  workspace,
  scope,
  { quota, pageSize, activeId, isMobile = false }: any,
) {
  const rows = (workspace.sessions ?? []).slice(0, quota);
  const total = workspace.sessionTotal ?? workspace.sessionCount ?? rows.length;
  const offset = workspace.sessionOffset ?? 0;
  const here = { wid: workspace.id };
  const view = { ...here, ...(offset > 0 ? { so: offset } : {}) };

  const elements: any[] = [];

  if (total === 0) {
    elements.push(
      panel([
        md(
          faint(
            !workspace.current
              ? '还没有会话。点击上方「进入并开启会话」会在此目录开始一段新对话。'
              : '还没有会话。直接发送消息或指令 /new 即可在此工作区开始对话。',
          ),
          { size: 'notation' },
        ),
      ]),
    );
  } else {
    for (const session of rows) {
      elements.push(sessionRow(session, scope, activeId, view, { isMobile }));
    }
    const end = offset + rows.length;
    // Pages start on the `pageSize` grid; one that shrank to fit the card hands its successor an
    // off-grid offset (6 rows asked, 3 shown, next starts at 9). Going back snaps to the grid point
    // that page started from rather than stepping a full page back into the middle of the one before.
    const prevOffset = offset % pageSize !== 0 ? Math.floor(offset / pageSize) * pageSize : offset - pageSize;
    const bar = pageBar(
      `${offset + 1}–${end} / ${total}`,
      offset > 0 ? Math.max(0, prevOffset) : undefined,
      end < total ? end : undefined,
      (label, target) =>
        listButton(label, [
          {
            type: 'callback',
            value: withNonce({
              action: ACTION_SESSION,
              op: SESSION_OPEN,
              ...scopeOf(scope),
              ...here,
              so: target,
            }),
          },
        ]),
    );
    if (bar) elements.push(bar);
  }

  return elements;
}

/** The workspace that gets displayed: asked for (`wantedId`), else `current`, else busiest first. */
export function focusedWorkspace(items, wantedId) {
  const list = Array.isArray(items) ? items : [];
  return (
    list.find((workspace) => workspace.id === wantedId) ??
    list.find((workspace) => workspace.current) ??
    list.find((workspace) => (workspace.sessionTotal ?? workspace.sessions?.length ?? 0) > 0) ??
    list[0]
  )?.id;
}

/**
 * `/resume` and `/workspace`.
 * Shows the unified active workspace overview header + `select_static` workspace quick-switcher + session list.
 *
 * @param {object} input
 * @param {object[]} input.workspaces `{id, title, path, sessionCount, lastUsedAt, current, sessions, sessionTotal, sessionOffset}`
 * @param {string|undefined} [input.expandedId] The workspace asked for; defaults to the current workspace.
 * @param {string|undefined} [input.activeId] Bound session.
 * @param {string|undefined} [input.activeEngine] Active backend engine (`dsh` | `cursor` | `claude` | `kiro` | `codex`).
 * @param {Record<string, number>} [input.quota] Rows per workspace id; {@link renderPlaceCard} fills it.
 * @param {object} [input.scope]
 * @param {string} [input.note]
 * @param {'success'|'warning'|'error'} [input.noteTone]
 * @param {number} [input.workspacePage]
 * @param {number} [input.sessionPageSize]
 * @param {boolean} [input.includeDropdown]
 * @param {number} [input.nowMs] The clock the relative times are read against; a seam for the tests.
 */
export function placeCard({
  workspaces,
  expandedId,
  activeId,
  activeEngine,
  scope,
  note,
  noteTone,
  sessionPageSize = SESSION_PAGE_SIZE,
  quota = {},
  includeDropdown = true,
  nowMs = Date.now(),
}: any) {
  const isMobile = scope?.clientType === 'mobile';
  const canOpenNativeDialog = scope?.canOpenNativeDialog !== false;
  const list = Array.isArray(workspaces) ? workspaces : [];
  const focusId = focusedWorkspace(list, expandedId);
  const current = list.find((workspace) => workspace.current);
  const activeWs = list.find((workspace) => workspace.id === focusId) ?? current ?? list[0];

  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteColor(noteTone)));

  elements.push(
    ...workspaceOverviewSection(list, activeWs, scope, {
      isMobile,
      canOpenNativeDialog,
      includeDropdown,
      activeEngine,
      nowMs,
    }),
  );

  if (!activeWs) {
    elements.push(
      panel([
        md(muted('还没有注册任何工作区'), { size: 'normal' }),
        md(
          faint('可点击上方「浏览 / 新建本地目录」或发送 /cd <绝对路径> 将目录注册为工作区。'),
          { size: 'notation' },
        ),
      ]),
    );
  } else {
    elements.push(
      ...activeWorkspaceSessions(activeWs, scope, {
        quota: quota[activeWs.id] ?? sessionPageSize,
        pageSize: sessionPageSize,
        activeId,
        isMobile,
      }),
    );
  }

  elements.push(
    footnote(
      `更新于 ${formatClock(nowMs)} · 下拉框可切换工作区，或点击「浏览 / 新建本地目录」添加新工作区`,
    ),
  );

  const summaryText = activeWs
    ? `${plain(activeWs.title, 24)} · ${activeWs.sessionCount ?? activeWs.sessionTotal ?? 0} 个会话`
    : '注册一个目录后，会话会按工作区显示在这里';

  return lightCard(
    [
      autoRow(
        [pill('SESSIONS', 'sc_blue')],
        [
          menuBackChip(scope),
          sessionChip('刷新', scope, SESSION_REFRESH, {}, { variant: 'ghost', hoverTip: REFRESH_TIP }),
          panelCloseChip(scope),
        ],
      ),
      ...elements,
    ],
    { padding: isMobile ? '10px 10px 10px 10px' : '12px 14px 12px 14px', summary: summaryText },
  );
}

/**
 * Feishu Card JSON 2.0 rejects any card with more than 200 element (`tag`) nodes
 * (`ErrCode: 11310 / 300305; ErrMsg: element exceeds the limit;`).
 */
const CARD_SAFE_ELEMENTS = 175;

function cardElementCount(node) {
  if (!node || typeof node !== 'object') return 0;
  if (Array.isArray(node)) {
    let total = 0;
    for (const item of node) total += cardElementCount(item);
    return total;
  }
  let total = typeof node.tag === 'string' ? 1 : 0;
  for (const val of Object.values((node) as Record<string, any>)) {
    if (val && typeof val === 'object') total += cardElementCount(val);
  }
  return total;
}

export function placeCardFits(card) {
  return cardByteLength(card) <= MODEL_CARD_SAFE_BYTES && cardElementCount(card) <= CARD_SAFE_ELEMENTS;
}

/**
 * The place card under the byte and element ceiling, with as many session rows as fit.
 */
export function renderPlaceCard(input) {
  const isMobile = input.scope?.clientType === 'mobile';
  const defaultLimit = isMobile ? MOBILE_SESSION_PAGE_SIZE : SESSION_PAGE_SIZE;
  const list = Array.isArray(input.workspaces) ? input.workspaces : [];
  const focusId = focusedWorkspace(list, input.expandedId);
  const focus = list.find((workspace) => workspace.id === focusId) ?? list[0];
  const pageSize = Math.min(input.sessionPageSize ?? defaultLimit, SESSION_PAGE_SIZE);
  const available = focus ? Math.min(pageSize, focus.sessions?.length ?? 0) : 0;

  const fullQuota = focus ? { [focus.id]: available } : {};
  const fullCard = placeCard({ ...input, sessionPageSize: pageSize, quota: fullQuota });
  if (placeCardFits(fullCard)) return fullCard;

  const quota = focus ? { [focus.id]: 0 } : {};
  const fits = (includeDropdown = true) =>
    placeCardFits(placeCard({ ...input, sessionPageSize: pageSize, quota, includeDropdown }));

  const useDropdown = fits(true);
  if (focus) {
    while (quota[focus.id] < available) {
      quota[focus.id] += 1;
      if (!fits(useDropdown)) {
        quota[focus.id] -= 1;
        break;
      }
    }
  }
  return placeCard({ ...input, sessionPageSize: pageSize, quota, includeDropdown: useDropdown });
}

// ── PC Local Directory Browser + New Folder + Preview Card ─────────────────────────

/**
 * Interactive local directory browser, real-time directory preview, and new folder creator card.
 * Shared by `/workspace` (`actionName = ACTION_SESSION`) and group `/bind` (`actionName = ACTION_BIND`).
 * Uses Feishu native `standard_icon` tokens instead of emojis.
 *
 * @param {object} input
 * @param {ReturnType<import('../../../../gateway/directory-browser.js').inspectDirectory>} input.inspection
 * @param {Array<{ path: string, name: string, parentName: string, isGitRepo: boolean, gitBranch?: string, registered: boolean }>} [input.discoveredProjects]
 * @param {object} [input.scope]
 * @param {string} [input.actionName] `ACTION_SESSION` (default) or `ACTION_BIND`.
 * @param {object} [input.extraValue] Extra payload carried on callback actions (e.g. `{ e }` for `/bind`).
 * @param {boolean} [input.waitingNativeDialog] True while an OS native folder picker is open on the host.
 * @param {string} [input.note]
 * @param {'success'|'warning'|'error'} [input.noteTone]
 * @param {number} [input.nowMs]
 */
function buildDirBrowserCard(
  {
    inspection,
    discoveredProjects = [],
    scope,
    actionName = ACTION_SESSION,
    extraValue = {},
    waitingNativeDialog = false,
    note,
    noteTone,
    nowMs = Date.now(),
  }: any,
  { maxSubdirs = 24, maxProjects = 14 }: any = {},
) {
  const isBind = actionName === ACTION_BIND;
  const isMobile = scope?.clientType === 'mobile';
  const showNativeDialog = !isMobile && scope?.canOpenNativeDialog !== false;

  const browseOp = isBind ? BIND_DIR_BROWSE : SESSION_DIR_BROWSE;
  const nativeOp = isBind ? BIND_DIR_NATIVE : SESSION_DIR_NATIVE;
  const mkdirOp = isBind ? BIND_DIR_MKDIR : SESSION_DIR_MKDIR;
  const selectOp = isBind ? BIND_DIR_SELECT : SESSION_DIR_SELECT;
  const backOp = isBind ? BIND_BACK : SESSION_OPEN;

  const basePayload = {
    action: actionName,
    ...scopeOf(scope),
    ...extraValue,
  };

  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteColor(noteTone)));

  if (waitingNativeDialog) {
    elements.push(
      panel(
        [
          md(
            tone(
              'sc_blue',
              '● 已在电脑桌面弹出系统文件夹选择窗口，请在弹窗中选择或新建文件夹（选定后本卡片自动刷新预览）',
            ),
            { size: 'notation' },
          ),
        ],
        { fill: 'sc_blue', border: 'sc_blue' },
      ),
    );
  }

  // 1. Current Directory Real-Time Preview Panel
  const pathDisplay = plain(inspection.path, isMobile ? 54 : 96);
  const badges: any[] = [];
  if (!inspection.accessible) {
    badges.push(tone('sc_red', `无法访问 (${inspection.errorCode || 'ERR'})`));
  } else {
    badges.push(inspection.writable ? tone('sc_green', '● 可读写') : tone('sc_yellow', '● 只读'));
    if (inspection.isGitRepo) {
      badges.push(tone('sc_blue', `Git · ${plain(inspection.gitBranch || 'HEAD', 24)}`));
    } else {
      badges.push(muted('普通目录'));
    }
    badges.push(muted(`${inspection.totalSubdirs} 个子目录 · ${inspection.totalFiles} 个文件`));
  }

  const previewLines: any[] = [
    md(
      `**${ink(plain(inspection.name || inspection.path, isMobile ? 24 : 36))}**  ${badges.join(' · ')}`,
      {
        size: 'normal',
        icon: {
          tag: 'standard_icon',
          token: inspection.isGitRepo ? 'code_outlined' : 'folder_outlined',
          color: inspection.isGitRepo ? 'blue' : inspection.canSelectAsWorkspace ? 'green' : 'grey',
        },
      },
    ),
    md(muted(`路径：\`${pathDisplay}\``), { size: 'notation' }),
  ];

  if (!inspection.accessible || inspection.hint) {
    previewLines.push(
      md(tone(inspection.accessible ? 'sc_yellow' : 'sc_red', plain(inspection.hint || '无法读取该目录', 140)), {
        size: 'notation',
      }),
    );
  } else {
    const leftItems: any[] = [];
    if (inspection.keyFiles.length > 0) {
      leftItems.push(`**工程标识**：${inspection.keyFiles.map((f) => `\`${truncatePlainText(String(f).replace(/`/g, "'"), 22)}\``).join(' ')}`);
    } else {
      leftItems.push('**工程标识**：暂无典型工程配置文件');
    }
    const topDirs = inspection.subdirectories.slice(0, isMobile ? 4 : 5);
    if (topDirs.length > 0) {
      leftItems.push(
        `**子目录预览**：${topDirs.map((d) => `${plain(d.name, 18)}${d.isGitRepo ? ' (Git)' : ''}`).join(' · ')}`,
      );
    } else {
      leftItems.push('**子目录预览**：当前目录下无子文件夹');
    }

    const rightItems: any[] = [];
    if (inspection.files.length > 0) {
      rightItems.push(`**文件列表**：${inspection.files.slice(0, isMobile ? 4 : 6).map((f) => `\`${truncatePlainText(String(f).replace(/`/g, "'"), 20)}\``).join(' · ')}`);
    } else {
      rightItems.push('**文件列表**：当前目录下暂无普通文件');
    }

    if (isMobile) {
      previewLines.push(md(faint([...leftItems, ...rightItems].join('\n')), { size: 'notation' }));
    } else {
      previewLines.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '12px',
        margin: '4px 0px 0px 0px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'top',
            elements: [md(faint(leftItems.join('\n')), { size: 'notation' })],
          },
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'top',
            elements: [md(faint(rightItems.join('\n')), { size: 'notation' })],
          },
        ],
      });
    }
  }

  // Primary selection button(s) inside the preview panel with native `standard_icon`
  if (inspection.canSelectAsWorkspace) {
    if (isBind) {
      const quickNewBtn = {
        tag: 'button',
        text: { tag: 'plain_text', content: isMobile ? '选定此目录并新建绑定' : '选定此目录并新建会话立即绑定' },
        icon: { tag: 'standard_icon', token: 'folder_outlined' },
        type: 'primary_filled',
        size: 'small',
        behaviors: [
          {
            type: 'callback',
            value: withNonce({ ...basePayload, op: BIND_QUICK_NEW, p: inspection.path }),
          },
        ],
      };
      const selectExistingBtn = listButton(
        isMobile ? '查看已有会话' : '选定此目录并查看已有会话',
        [
          {
            type: 'callback',
            value: withNonce({ ...basePayload, op: selectOp, p: inspection.path }),
          },
        ],
        { type: 'default', icon: 'right_outlined' },
      );

      if (isMobile) {
        previewLines.push(
          {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '8px',
            margin: '6px 0px 0px 0px',
            columns: [{ tag: 'column', width: 'auto', vertical_align: 'center', elements: [quickNewBtn] }],
          },
          {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '8px',
            margin: '4px 0px 0px 0px',
            columns: [{ tag: 'column', width: 'auto', vertical_align: 'center', elements: [selectExistingBtn] }],
          },
        );
      } else {
        previewLines.push({
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          margin: '6px 0px 0px 0px',
          columns: [
            { tag: 'column', width: 'auto', vertical_align: 'center', elements: [quickNewBtn] },
            { tag: 'column', width: 'auto', vertical_align: 'center', elements: [selectExistingBtn] },
          ],
        });
      }
    } else {
      previewLines.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        margin: '6px 0px 0px 0px',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '选定此目录并进入工作区' },
                icon: { tag: 'standard_icon', token: 'folder_outlined' },
                type: 'primary_filled',
                size: 'small',
                behaviors: [
                  {
                    type: 'callback',
                    value: withNonce({ ...basePayload, op: selectOp, p: inspection.path }),
                  },
                ],
              },
            ],
          },
        ],
      });
    }
  }

  elements.push(
    panel(previewLines, {
      fill: 'sc_canvas',
      border: inspection.canSelectAsWorkspace ? 'sc_green' : 'sc_border',
    }),
  );

  // 2. Quick-Jump Navigation Buttons with native `standard_icon`
  const navButtons: any[] = [];
  if (inspection.parentPath) {
    navButtons.push(
      listButton(
        '上一级',
        [
          {
            type: 'callback',
            value: withNonce({ ...basePayload, op: browseOp, p: inspection.parentPath }),
          },
        ],
        { type: 'default', icon: 'folder_outlined' },
      ),
    );
  }
  const normPathKey = (p) => {
    const s = String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[A-Za-z]:(\/|$)/.test(s) ? s.toLowerCase() : s;
  };
  const currentPathKey = normPathKey(inspection.path);
  for (const root of (inspection.quickRoots ?? []).slice(0, 3)) {
    if (normPathKey(root.path) === currentPathKey) continue;
    navButtons.push(
      listButton(
        root.label,
        [
          {
            type: 'callback',
            value: withNonce({ ...basePayload, op: browseOp, p: root.path }),
          },
        ],
        { type: 'default', icon: 'folder_outlined' },
      ),
    );
  }
  if (showNativeDialog) {
    navButtons.push(
      listButton(
        '系统弹窗选目录',
        [
          {
            type: 'callback',
            value: withNonce({ ...basePayload, op: nativeOp, p: inspection.path }),
          },
        ],
        { type: 'primary_text', icon: 'folder_outlined' },
      ),
    );
  }

  if (navButtons.length > 0) {
    const chunkSize = isMobile ? 3 : 5;
    const capped = navButtons.slice(0, 6);
    for (let i = 0; i < capped.length; i += chunkSize) {
      const rowBtns = capped.slice(i, i + chunkSize);
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '6px',
        margin: '2px 0px 2px 0px',
        columns: rowBtns.map((btn) => ({
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [btn],
        })),
      });
    }
  }

  // 3. Subdirectories Dropdown (`select_static`)
  const subdirs = maxSubdirs > 0 ? (inspection.subdirectories ?? []).slice(0, maxSubdirs) : [];
  if (subdirs.length > 0) {
    elements.push({
      tag: 'select_static',
      width: 'fill',
      placeholder: {
        tag: 'plain_text',
        content: `进入当前目录下的子文件夹（共 ${inspection.totalSubdirs} 个，点开可搜索）`,
      },
      options: subdirs.map((sub) => ({
        text: {
          tag: 'plain_text',
          content: `${sub.name}${sub.isGitRepo ? ' · Git 仓库' : ''}`.slice(0, 60),
        },
        icon: {
          tag: 'standard_icon',
          token: sub.isGitRepo ? 'code_outlined' : 'folder_outlined',
          color: sub.isGitRepo ? 'blue' : 'grey',
        },
        value: sub.path,
      })),
      behaviors: [
        {
          type: 'callback',
          value: withNonce({ ...basePayload, op: browseOp }),
        },
      ],
    });
  }

  // 4. Smart Discovered Local Git Projects Dropdown (`select_static`)
  const projectCandidates =
    maxProjects > 0
      ? (discoveredProjects ?? []).filter((proj) => normPathKey(proj.path) !== currentPathKey).slice(0, maxProjects)
      : [];
  if (projectCandidates.length > 0) {
    elements.push({
      tag: 'select_static',
      width: 'fill',
      placeholder: {
        tag: 'plain_text',
        content: `快速直达本地项目仓库（已扫描发现 ${projectCandidates.length} 个项目）`,
      },
      options: projectCandidates.map((proj) => ({
        text: {
          tag: 'plain_text',
          content: `${proj.name}（${proj.parentName}${proj.isGitRepo ? ' · Git' : ''}${proj.registered ? ' · 已注册' : ''}）`.slice(
            0,
            64,
          ),
        },
        icon: {
          tag: 'standard_icon',
          token: proj.isGitRepo ? 'code_outlined' : 'folder_outlined',
          color: proj.registered ? 'green' : proj.isGitRepo ? 'blue' : 'grey',
        },
        value: proj.path,
      })),
      behaviors: [
        {
          type: 'callback',
          value: withNonce({ ...basePayload, op: browseOp }),
        },
      ],
    });
  }

  // 5. In-Card "Create New Folder & Preview" Form (`form` + `input` + `submit`)
  if (inspection.accessible && inspection.writable) {
    elements.push({
      tag: 'form',
      element_id: 'mkdir_form',
      name: 'mkdir_form',
      direction: 'vertical',
      vertical_spacing: '6px',
      padding: '4px 0px',
      margin: '4px 0px 0px 0px',
      elements: [
        md(faint('在当前目录下新建子文件夹（创建后自动跳转预览）：'), { size: 'notation' }),
        {
          tag: 'input',
          name: 'folder_name',
          placeholder: { tag: 'plain_text', content: '输入新文件夹名称（如 my-new-project）…' },
          required: false,
          width: 'fill',
          max_length: 80,
        },
        {
          tag: 'button',
          element_id: 'mkdir_submit',
          name: 'mkdir_submit',
          text: { tag: 'plain_text', content: '新建文件夹并预览' },
          icon: { tag: 'standard_icon', token: 'folder_outlined' },
          type: 'default',
          size: 'small',
          form_action_type: 'submit',
          behaviors: [
            {
              type: 'callback',
              value: withNonce({ ...basePayload, op: mkdirOp, p: inspection.path }),
            },
          ],
        },
      ],
    });
  }

  elements.push(footnote(`更新于 ${formatClock(nowMs)} · 支持层级浏览、新建目录与实时预览`));

  const subtitle = `当前目录：${shortenPath(inspection.path, 48)}`;
  return lightCard(
    [
      autoRow(
        [pill('DIRECTORY', 'sc_blue')],
        [
          menuBackChip(scope),
          callbackChip(
            isBind ? '‹ 返回绑定' : '‹ 返回列表',
            withNonce({ ...basePayload, op: backOp, ...(isBind ? { step: 'ws' } : {}) }),
            { variant: 'ghost' },
          ),
          callbackChip(
            '刷新',
            withNonce({ ...basePayload, op: browseOp, p: inspection.path }),
            { variant: 'ghost', hoverTip: REFRESH_TIP },
          ),
          panelCloseChip(scope),
        ],
      ),
      md(muted(subtitle), { size: 'normal', margin: '0px 0px 4px 0px' }),
      ...elements,
    ],
    { padding: '12px 14px 12px 14px', summary: subtitle },
  );
}

export function dirBrowserCard(input) {
  const tiers: any[] = [
    { maxSubdirs: 22, maxProjects: 12 },
    { maxSubdirs: 14, maxProjects: 8 },
    { maxSubdirs: 8, maxProjects: 4 },
    { maxSubdirs: 4, maxProjects: 0 },
  ];
  let lastCard = null;
  for (const tier of tiers) {
    lastCard = buildDirBrowserCard(input, tier);
    if (placeCardFits(lastCard)) return lastCard;
  }
  return lastCard;
}
