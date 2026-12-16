/**
 * The cards that describe and navigate session groups.
 *
 * A session group is a place the reader has to be able to *find*, and Feishu's only documented way to
 * open a chat from a card is an AppLink — `https://applink.feishu.cn/client/chat/open?openChatId=…`.
 * There is no official link for a message or a topic, which is why the jump is always "open the group"
 * and never "open that message": the card links to the place, and the group's own list of messages
 * continues the navigation.
 *
 * **The link is markdown, not a button.** Feishu's `open_url` behavior is a card-schema detail that
 * cannot be verified without a live tenant, while a markdown link in a card is documented as a working
 * AppLink entry point and is already how this channel renders anything it cannot draw (an answer's
 * image is "deliberately downgraded to a link"). A jump that works everywhere beats a prettier one that
 * might not render.
 *
 * @module src/channels/feishu/cards/group
 */

import { ACTION_BIND, ACTION_DISBAND, ACTION_SESSION, ACTION_STATUS, SESSION_REFRESH, BIND_AUTO, BIND_BACK, BIND_CONFIRM, BIND_DEFAULT, BIND_DIR_BROWSE, BIND_DIR_NATIVE, BIND_ENGINE, BIND_NEW, BIND_QUICK_NEW, BIND_SESSION, BIND_WORKSPACE, DISBAND_CANCEL, DISBAND_CONFIRM, DISBAND_DESTROY_ASK, DISBAND_RELEASE, STATUS_REFRESH, ACTION_UNARCHIVE, UNARCHIVE_RESTORE, UNBIND_CONFIRM, withNonce } from './design/actions.js';
import { shortenPath } from './design/format.js';
import { placeCardFits } from './picker/sessions.js';
import { menuBackChip, panelCloseChip } from './picker/shared.js';
import { callbackChip, chipRow, escapeValue, faint, footnote, ink, md, muted, mutedLines, noteLine, panel, panelRow, pillLine, plain, tone, vendorImg, autoRow } from './design/primitives.js';
import { themedCard } from './design/shell.js';
import { noticeCard } from './notice.js';
import { engineDisplayName } from '../../../engines/catalog.js';
import { headUnits } from '../../../shared/text.js';

/** The conversation a control belongs to, as every card in this channel spells it. */
const scopeOf = (scope) => ({
  cid: scope?.conversationKey,
  ...(scope?.sessionId ? { sid: scope.sessionId } : {}),
  ...(scope?.openerId ? { uid: scope.openerId } : {}),
});

/** One chip of the ceremony. */
const bindChip = (label, op, scope, extra: any = {}, options: any = {}) =>
  callbackChip(label, withNonce({ action: ACTION_BIND, op, ...scopeOf(scope), ...extra }), options);


/** One native button of the bind ceremony with optional `standard_icon`. */
function bindIconButton(label, op, scope, extra: any = {}, options: any = {}) {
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
    type: options.type ?? 'default',
    size: 'small',
    ...(iconObj ? { icon: iconObj } : {}),
    behaviors: [
      {
        type: 'callback',
        value: withNonce({ action: ACTION_BIND, op, ...scopeOf(scope), ...extra }),
      },
    ],
  };
}

/**
 * Step 1: which backend engine should this group bind to?
 *
 * @param {object} input
 * @param {Array<{id: string, name: string, description?: string}>} [input.engines]
 * @param {string} [input.activeEngine]
 * @param {Record<string, {online?: boolean, version?: string, protocol?: string}>} [input.engineStatuses]
 * @param {object} input.scope
 * @param {string} [input.note]
 * @param {'info'|'success'|'warning'|'error'} [input.noteTone]
 * @param {string} [input.subtitle]
 */
export function bindEngineCard({
  engines = [],
  activeEngine = 'dsh',
  engineStatuses = {},
  scope,
  note,
  noteTone,
  subtitle,
  defaults,
}: any) {
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteTone === 'error' ? 'sc_red' : 'sc_blue'));
  if (defaults) elements.push(...bindDefaultsSection(defaults, scope));
  for (const engine of engines) {
    const isCurrent = engine.id === activeEngine;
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
      isCurrent ? tone('sc_blue', '● 推荐') : undefined,
      onlineBadge,
      statusInfo?.protocol ? faint(String(statusInfo.protocol).toUpperCase()) : undefined,
    ]
      .filter(Boolean)
      .join('  ');

    elements.push(
      panelRow(
        [
          md(`**${ink(label)}**  ${faint(`(${plain(engine.id, 16)})`)}${marks ? `  ${marks}` : ''}`, {
            size: 'normal',
          }),
          ...(engine.description ? [md(muted(plain(engine.description, 90)), { size: 'notation' })] : []),
        ],
        [
          bindChip(
            '选它',
            BIND_ENGINE,
            scope,
            { e: engine.id },
            isCurrent ? { variant: 'primary' } : {},
          ),
        ],
      ),
    );
  }
  elements.push(footnote('第一步先选择后端引擎，接下来再选择该引擎下的工作区与会话。'));
  return themedCard({
    pill: { text: 'BIND 1/3', color: 'sc_blue' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    subtitle: subtitle ?? '第 1 步：选择引擎',
    elements,
  });
}

/**
 * Shortcuts for binding with the defaults now or on the first message addressed to the bot.
 *
 * @param {{engine?: string, engineName?: string, workspace?: string, autoBind?: boolean}} defaults
 */
function bindDefaultsSection(defaults, scope) {
  const ready = Boolean(defaults.engine && defaults.workspace);
  const rows: any[] = [];
  if (ready) {
    rows.push(
      panelRow(
        [
          md(`**${ink('用默认设置绑定')}**`, { size: 'normal' }),
          md(muted(`${escapeValue(defaults.engineName ?? defaults.engine)} · ${escapeValue(shortenPath(defaults.workspace))}`), {
            size: 'notation',
          }),
        ],
        [bindChip('一键绑定', BIND_DEFAULT, scope, {}, { variant: 'primary' })],
      ),
    );
  }
  const on = defaults.autoBind === true;
  rows.push(
    panelRow(
      [
        md(`**${ink('首次对话自动绑定')}**  ${on ? tone('sc_green', '● 已开启') : faint('○ 未开启')}`, { size: 'normal' }),
        md(
          muted(
            ready
              ? '开启后，在未绑定的普通群里首次向机器人发消息时，用默认引擎和工作区建会话。'
              : '需要先设置默认引擎和默认工作区（/engine 里设默认引擎，配置里设 defaultWorkspace）。',
          ),
          { size: 'notation' },
        ),
      ],
      [bindChip(on ? '关闭' : '开启', BIND_AUTO, scope, { on: on ? 0 : 1 }, on ? { variant: 'ghost' } : {})],
    ),
  );
  return rows;
}

/**
 * Step 2: which workspace does this group belong to?
 *
 * The question the reader cannot answer from inside the group: a group is a room, not a place on disk,
 * and this channel's sessions are keyed to a directory. So the ceremony asks, in the order the channel
 * thinks: engine, then workspace, then session.
 *
 * @param {object} input
 * @param {object[]} [input.workspaces]
 * @param {string} [input.engine]
 * @param {object} [input.scope]
 * @param {string} [input.note]
 * @param {'info'|'success'|'warning'|'error'} [input.noteTone]
 * @param {string} [input.subtitle]
 */
function buildBindWorkspaceCard(
  { workspaces = [], engine, scope, note, noteTone, subtitle, switching = false, total = workspaces.length, page = 1, pages = 1 }: any,
  { maxVisible = 6 }: any = {},
) {
  const isMobile = scope?.clientType === 'mobile';
  const showNativeDialog = !isMobile && scope?.canOpenNativeDialog !== false;
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteTone === 'error' ? 'sc_red' : 'sc_blue'));
  const extra = engine ? { e: engine } : {};
  const engineLabel = switching ? '新建引擎' : '引擎';
  const changeEngine = bindChip('换引擎', BIND_BACK, scope, switching ? { step: 'engine' } : {}, { variant: 'ghost' });
  const startPath = workspaces[0]?.path;

  const dirBrowseBtn = bindIconButton(
    '浏览 / 新建本地目录',
    BIND_DIR_BROWSE,
    scope,
    { ...extra, ...(startPath ? { p: startPath } : {}) },
    { type: 'primary_text', icon: 'folder_outlined' },
  );

  const dirNativeBtn = showNativeDialog
    ? bindIconButton(
        '系统弹窗选目录',
        BIND_DIR_NATIVE,
        scope,
        { ...extra, ...(startPath ? { p: startPath } : {}) },
        { type: 'primary_text', icon: 'folder_outlined' },
      )
    : null;

  if (isMobile) {
    elements.push(
      panel(
        [
          {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '8px',
            columns: [
              {
                tag: 'column',
                width: 'weighted',
                weight: 1,
                vertical_align: 'center',
                elements: [
                  md(
                    engine
                      ? `${faint(engineLabel)}  ${ink(escapeValue(engineDisplayName(engine)))}`
                      : muted('选择要绑定的工作区'),
                    { size: 'notation' },
                  ),
                ],
              },
              ...(engine
                ? [
                    {
                      tag: 'column',
                      width: 'auto',
                      vertical_align: 'center',
                      elements: [changeEngine],
                    },
                  ]
                : []),
            ],
          },
          {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '8px',
            margin: '4px 0px 0px 0px',
            columns: [
              {
                tag: 'column',
                width: 'auto',
                vertical_align: 'center',
                elements: [dirBrowseBtn],
              },
            ],
          },
        ],
      ),
    );
  } else {
    const topActions: any[] = [
      ...(engine ? [changeEngine] : []),
      dirBrowseBtn,
      ...(dirNativeBtn ? [dirNativeBtn] : []),
    ];

    elements.push(
      panelRow(
        [
          md(
            engine
              ? `${faint(engineLabel)}  ${ink(escapeValue(engineDisplayName(engine)))} · ${muted('可选已有工作区或浏览本地新目录')}`
              : muted('选择已有工作区，或直接浏览 / 新建本地文件夹'),
            { size: 'notation' },
          ),
        ],
        topActions,
      ),
    );
  }

  if (workspaces.length > 1) {
    const sliced = workspaces;
    const titleCounts = new Map<any, any>();
    for (const ws of sliced) {
      titleCounts.set(ws.title, (titleCounts.get(ws.title) ?? 0) + 1);
    }
    elements.push({
      tag: 'select_static',
      width: 'fill',
      placeholder: {
        tag: 'plain_text',
        content: pages > 1 ? `搜索本页工作区（第 ${page}/${pages} 页）` : `快速搜索 / 选择已注册工作区（共 ${total} 个）`,
      },
      options: sliced.map((ws) => {
        const isDup = (titleCounts.get(ws.title) ?? 0) > 1;
        const parentSeg = isDup
          ? String(ws.path ?? '')
              .replace(/[\\/]+$/, '')
              .split(/[\\/]/)
              .slice(-2, -1)[0]
          : '';
        const displayTitle = parentSeg ? `${ws.title} (${parentSeg})` : ws.title;
        return {
          text: {
            tag: 'plain_text',
            content: headUnits(`${displayTitle}（${ws.sessionCount ?? 0} 个会话）`, 60),
          },
          icon: {
            tag: 'standard_icon',
            token: 'folder_outlined',
            color: 'blue',
          },
          value: String(ws.id),
        };
      }),
      behaviors: [
        {
          type: 'callback',
          value: withNonce({
            action: ACTION_BIND,
            op: BIND_WORKSPACE,
            ...scopeOf(scope),
            wid: workspaces[0]?.id,
            ...extra,
          }),
        },
      ],
    });
  }

  if (workspaces.length === 0) {
    elements.push(
      panel([
        md(muted('还没有注册任何工作区'), { size: 'normal' }),
        md(
          faint('可直接点击上方「浏览 / 新建本地目录」在本地选择或新建文件夹并绑定本群。'),
          { size: 'notation' },
        ),
      ]),
    );
  }
  const visibleWorkspaces = workspaces.slice(0, maxVisible);
  for (const workspace of visibleWorkspaces) {
    const wsIcon = { tag: 'standard_icon', token: 'folder_outlined', color: 'blue' };
    const rowBtns: any[] = [
      bindChip(workspace.current ? '换会话' : '选它', BIND_WORKSPACE, scope, { wid: workspace.id, ...extra }),
      bindIconButton(
        switching ? '新建会话' : '新建并绑定',
        BIND_QUICK_NEW,
        scope,
        { wid: workspace.id, ...extra },
        { type: 'primary_filled', icon: 'folder_outlined' },
      ),
    ];
    if (isMobile) {
      elements.push(
        panel([
          md(`**${ink(escapeValue(workspace.title))}**${workspace.current ? `  ${tone('sc_green', '● 当前')}` : ''}  ${faint(`${workspace.sessionCount ?? 0} 个会话`)}`, {
            size: 'normal',
            icon: wsIcon,
          }),
          md(muted(shortenPath(String(workspace.path ?? ''), 38)), { size: 'notation' }),
          {
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '8px',
            margin: '4px 0px 0px 0px',
            columns: rowBtns.map((btn) => ({
              tag: 'column',
              width: 'auto',
              vertical_align: 'center',
              elements: [btn],
            })),
          },
        ]),
      );
    } else {
      elements.push(
        panelRow(
          [
            md(`**${ink(escapeValue(workspace.title))}**${workspace.current ? `  ${tone('sc_green', '● 当前')}` : ''}`, { size: 'normal', icon: wsIcon }),
            md(muted(shortenPath(String(workspace.path ?? ''), 64)), { size: 'notation' }),
            md(faint(`${workspace.sessionCount ?? 0} 个会话`), { size: 'notation' }),
          ],
          rowBtns,
        ),
      );
    }
  }
  if (visibleWorkspaces.length > 0 && workspaces.length > visibleWorkspaces.length) {
    elements.push(
      md(
        faint('本页其余工作区可在上方下拉框选择。'),
        { size: 'notation' },
      ),
    );
  }
  if (pages > 1) {
    elements.push(md(faint(`工作区第 ${page}/${pages} 页 · 共 ${total} 个`), { size: 'notation' }));
    elements.push(chipRow([
      ...(page > 1 ? [bindChip('上一页', BIND_BACK, scope, { step: 'ws', wp: page - 1, ...extra })] : []),
      ...(page < pages ? [bindChip('下一页', BIND_BACK, scope, { step: 'ws', wp: page + 1, ...extra })] : []),
    ]));
  }
  elements.push(
    footnote(
      switching
        ? '切换后：群名、成员和聊天记录不变，当前会话保留（不归档），之后的消息进入新会话。'
        : '绑定后：群名保持不变，群里的消息进入所选会话。一个群只能绑定一个会话。',
    ),
  );
  if (switching) {
    elements.push(
      chipRow([
        callbackChip(
          '同工作区的会话群',
          withNonce({ action: ACTION_SESSION, op: SESSION_REFRESH, jump: '1', ...scopeOf(scope) }),
          { variant: 'ghost', hoverTip: '只查看并跳转到同工作区的其它会话群' },
        ),
      ]),
    );
  }
  return themedCard({
    pill: { text: switching ? 'WORKSPACE' : 'BIND 2/3', color: 'sc_blue' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    subtitle: subtitle ?? `第 2 步：选择工作区 · 共 ${total} 个`,
    elements,
  });
}

/**
 * @param {object} [input]
 * @param {object[]} [input.workspaces]
 * @param {string} [input.engine]
 * @param {object} [input.scope]
 * @param {string} [input.note]
 * @param {'info'|'success'|'warning'|'error'} [input.noteTone]
 * @param {string} [input.subtitle]
 */
export function bindWorkspaceCard(input: any = {}) {
  const isMobile = input.scope?.clientType === 'mobile';
  const defaultVisible = isMobile ? 4 : 6;
  const tiers: any[] = [
    // Shrink the duplicate preview rows first; every workspace must remain selectable.
    { maxVisible: defaultVisible },
    { maxVisible: 4 },
    { maxVisible: 2 },
    { maxVisible: 0 },
  ];
  let lastCard = null;
  for (const tier of tiers) {
    lastCard = buildBindWorkspaceCard(input, tier);
    if (placeCardFits(lastCard)) return lastCard;
  }
  return lastCard;
}

/** Step 3: which session in that workspace — or a new one? */
export function bindSessionCard({ workspace, sessions = [], engine, scope, note, switching = false, page = 1, pages = 1 }: any) {
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, 'sc_blue'));
  const extra = engine ? { e: engine } : {};
  const newRow = panelRow(
    [
      md(muted('在这个工作区开一段新会话'), { size: 'normal' }),
      md(faint('群名保持不变，会话标题将在第一条实际需求后生成'), { size: 'notation' }),
    ],
    [
      bindIconButton(
        switching ? '新建并切换' : '立即新建并绑定',
        BIND_QUICK_NEW,
        scope,
        { wid: workspace.id, ...extra },
        { type: 'primary_filled', icon: 'folder_outlined' },
      ),
      ...(switching ? [] : [bindChip('新建并确认', BIND_NEW, scope, { wid: workspace.id, ...extra }, { variant: 'ghost' })]),
    ],
  );
  elements.push(
    panelRow(
      [
        ...(engine
          ? [md(`${faint(switching ? '新建引擎' : '引擎')}  ${ink(escapeValue(engineDisplayName(engine)))}`, { size: 'notation' })]
          : []),
        md(`${faint('工作区')}  ${ink(escapeValue(workspace?.title ?? '（未知）'))}`, { size: 'notation' }),
      ],
      [
        switching
          ? bindChip('换工作区', BIND_BACK, scope, { step: 'ws', ...extra }, { variant: 'ghost' })
          : bindChip('换工作区', BIND_ENGINE, scope, extra, { variant: 'ghost' }),
      ],
    ),
  );
  // Switching: a new session is the common answer, so it leads; the existing ones follow.
  if (switching) elements.push(newRow);
  if (sessions.length === 0) {
    elements.push(md(faint('这个工作区还没有可供接管的会话。'), { size: 'notation' }));
  }
  for (const session of sessions) {
    elements.push(
      panelRow(
        [
          md(`**${ink(escapeValue(headUnits(session.title ?? session.sessionId, 90)))}**${session.current ? `  ${tone('sc_green', '● 当前')}` : ''}`, {
            size: 'normal',
            icon: { tag: 'standard_icon', token: 'chat_outlined', color: 'blue' },
          }),
          md(faint(session.engine ? `${engineDisplayName(session.engine)} · ${session.sessionId}` : session.sessionId), { size: 'notation' }),
        ],
        session.current ? [] : [
          bindChip(switching ? '切到它' : '绑定它', BIND_SESSION, scope, { wid: workspace.id, sid: session.sessionId, sp: page, ...extra }),
        ],
      ),
    );
  }
  if (pages > 1) {
    elements.push(md(faint(`会话第 ${page}/${pages} 页`), { size: 'notation' }));
  }
  if (pages > 1 || switching) {
    const payload = { wid: workspace.id, ...extra };
    elements.push(chipRow([
      ...(page > 1 ? [bindChip('上一页', BIND_WORKSPACE, scope, { ...payload, sp: page - 1 })] : []),
      ...(page < pages ? [bindChip('下一页', BIND_WORKSPACE, scope, { ...payload, sp: page + 1 })] : []),
      ...(switching ? [bindChip('刷新', BIND_WORKSPACE, scope, { ...payload, sp: page, refresh: '1' })] : []),
    ]));
  }
  if (!switching) elements.push(newRow);
  elements.push(footnote('已绑定到其他群的会话可在原群继续。'));
  return themedCard({
    pill: { text: switching ? 'WORKSPACE' : 'BIND 3/3', color: 'sc_blue' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    subtitle: switching ? `切换到 ${workspace?.title ?? '这个工作区'}：新建或选一段会话` : '第 3 步：选择要接管/新建的会话',
    elements,
  });
}

/** Confirm step — the step that makes the binding real. */
export function bindConfirmCard({ workspace, session, engine, scope, creating = false, back }: any) {
  const extra = engine ? { e: engine } : {};
  const elements: any[] = [
    panel([
      ...(engine
        ? [md(`${faint('引擎')}  ${ink(escapeValue(engineDisplayName(engine)))}`, { size: 'notation' })]
        : []),
      md(`${faint('工作区')}  ${ink(escapeValue(workspace?.title ?? '（未知）'))}`, { size: 'notation' }),
      md(
        `${faint('会话')}  ${ink(escapeValue(creating ? '（新建）' : session?.title ?? session?.sessionId ?? '（未知）'))}`,
        { size: 'notation' },
      ),
      md(`${faint('本群')}  ${muted(escapeValue(scope?.conversationKey ?? ''))}`, { size: 'notation' }),
    ]),
    md(mutedLines('确认后：这个群会绑定到上面的会话。群名保持不变，会话标题独立生成或保留。'), { size: 'notation' }),
  ];
  elements.push(
    panelRow(
      [md(muted('确认绑定'), { size: 'normal' })],
      [
        bindChip('确认', BIND_CONFIRM, scope, {
          wid: workspace?.id,
          ...extra,
          ...(creating ? { new: '1' } : { sid: session?.sessionId }),
        }, { variant: 'primary' }),
        bindChip('返回', back ? BIND_WORKSPACE : BIND_BACK, scope, back ?? {}, { variant: 'ghost' }),
      ],
    ),
  );
  return themedCard({
    pill: { text: 'BIND 3/3', color: 'sc_blue' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    subtitle: '确认绑定',
    elements,
  });
}

/** What the group looks like once it is bound. */
export function bindDoneCard({ name, workspace, sessionId, appLink, note, scope }: any) {
  const elements: any[] = [
    pillLine('已绑定', 'sc_green', md(`**${ink(escapeValue(name ?? sessionId ?? ''))}**`, { size: 'normal' })),
    panel([
      ...(workspace ? [md(`${faint('工作区')}  ${ink(escapeValue(workspace.title ?? ''))}`, { size: 'notation' })] : []),
      md(`${faint('会话')}  ${muted(escapeValue(sessionId ?? ''))}`, { size: 'notation' }),
    ]),
    md(mutedLines('这个群现在已绑定到那段会话。直接发消息即可；群名由群成员管理，会话标题独立生成或保留。'), { size: 'notation' }),
  ];
  if (note) elements.push(md(mutedLines(note), { size: 'notation' }));
  if (appLink) elements.push(jumpLink('打开群', appLink));
  return themedCard({
    pill: { text: 'BOUND', color: 'sc_green' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    subtitle: '已绑定：群 = 会话',
    elements,
  });
}

/** The unbind confirmation, which is deliberately a two-step. */
function unbindConfirmCard({ name, scope, sessionId }: any) {
  return themedCard({
    pill: { text: 'UNBIND', color: 'sc_yellow' },
    pillActions: [
      callbackChip(
        '‹ 菜单',
        withNonce({ action: ACTION_STATUS, op: STATUS_REFRESH, ...scopeOf(scope) }),
        { variant: 'ghost', hoverTip: '返回控制台主菜单' },
      ),
      panelCloseChip(scope),
    ],
    subtitle: '解绑后这个群不再对应任何会话',
    elements: [
      panel([
        md(`${faint('群名')}  ${ink(escapeValue(name ?? ''))}`, { size: 'notation' }),
        md(`${faint('会话')}  ${muted(escapeValue(sessionId ?? ''))}`, { size: 'notation' }),
      ]),
      md(mutedLines('解绑不会归档会话，也不会删除它：会话留在私聊的 /workspace 里，随时可以重新绑定。'), {
        size: 'notation',
      }),
      panelRow(
        [md(muted('确认解绑'), { size: 'normal' })],
        [
          bindChip('确认解绑', UNBIND_CONFIRM, scope, {}, { variant: 'danger' }),
          bindChip('取消', BIND_BACK, scope, {}, { variant: 'ghost' }),
        ],
      ),
    ],
  });
}

/** `/unbind` typed directly: the same confirmation card, so the destructive step is never one keystroke. */
export const unbindAsk = (scope, input) => unbindConfirmCard({ ...input, scope });

/** One chip of the disband confirmation, which is its own action for the reason `ACTION_DISBAND` gives. */
const disbandChip = (label, op, scope, options: any = {}) =>
  callbackChip(label, withNonce({ action: ACTION_DISBAND, op, ...scopeOf(scope) }), options);

/** The pill row every `/q` card shares. */
const disbandPills = (scope) => [
  callbackChip(
    '‹ 菜单',
    withNonce({ action: ACTION_STATUS, op: STATUS_REFRESH, ...scopeOf(scope) }),
    { variant: 'ghost', hoverTip: '返回控制台主菜单' },
  ),
  panelCloseChip(scope),
];

/**
 * The `/q` card: **ending the session is the default, and the group stays.**
 *
 * `/q` used to mean "disband": archive the session and destroy the chat, whose history Feishu does not
 * keep. That is the wrong default for a room people share, and it was one confirmation away from a
 * group someone else owns. So the first answer archives the session and releases the binding; the group
 * and its history stay, and `/bind` or `/workspace` gives it its next session.
 *
 * Destroying the chat is offered only for a group **this channel created** (`origin: 'bot'`), and only
 * as a second step with its own card — see {@link disbandDestroyCard}. A shared group never gets that
 * button: its owner can disband it in Feishu.
 *
 * The archive half says where the session still is — the Web UI — and promises no route back into
 * Feishu, because the direct chat's `/workspace` filters archived sessions out.
 */
function disbandConfirmCard({ name, scope, sessionId, origin = 'shared' }: any) {
  const shared = origin !== 'bot';
  const rows: any[] = [
    panelRow(
      [
        md(muted('结束会话，保留本群'), { size: 'normal' }),
        md(faint('会话归档，群和聊天记录都还在；之后用 /workspace 或 /bind 接新会话'), { size: 'notation' }),
      ],
      [disbandChip(sessionId ? '归档会话' : '解除绑定', DISBAND_RELEASE, scope, { variant: 'primary' })],
    ),
  ];
  if (!shared) {
    rows.push(
      panelRow(
        [
          md(muted('解散本群'), { size: 'normal' }),
          md(faint('只有机器人建的群可以解散；会再确认一次'), { size: 'notation' }),
        ],
        [disbandChip('解散群…', DISBAND_DESTROY_ASK, scope, { variant: 'danger' })],
      ),
    );
  }
  rows.push(panelRow([md(faint('什么都不改'), { size: 'notation' })], [disbandChip('取消', DISBAND_CANCEL, scope, { variant: 'ghost' })]));
  return themedCard({
    pill: { text: 'END', color: 'sc_yellow' },
    pillActions: disbandPills(scope),
    subtitle: shared ? '结束本群的会话（共用群不会被解散）' : '结束本群的会话，或解散本群',
    elements: [
      panel([
        md(`${faint('群名')}  ${ink(escapeValue(name ?? ''))}`, { size: 'notation' }),
        md(`${faint('会话')}  ${muted(escapeValue(sessionId ?? '（未绑定）'))}`, { size: 'notation' }),
      ]),
      md(
        mutedLines(
          sessionId
            ? '归档不是删除：日志保留，Web 端的会话列表里还在，但飞书私聊的 /workspace 里不再列出。'
            : '这个群没有绑定会话。',
        ),
        { size: 'notation' },
      ),
      ...(shared
        ? [md(faint('这是共用群（不是机器人建的），机器人不会解散它；要解散请由群主在飞书里操作。'), { size: 'notation' })]
        : []),
      ...rows,
    ],
  });
}

/**
 * The second step of destroying a chat. Its own card, so the irreversible act is never next to the
 * reversible one, and the sentence about the history is the only thing on it.
 */
function disbandDestroyCard({ name, scope, sessionId }: any) {
  return themedCard({
    pill: { text: 'DISBAND', color: 'sc_red' },
    pillActions: disbandPills(scope),
    subtitle: '解散本群：会话归档，群聊记录不可恢复',
    elements: [
      panel([
        md(`${faint('群名')}  ${ink(escapeValue(name ?? ''))}`, { size: 'notation' }),
        md(`${faint('会话')}  ${muted(escapeValue(sessionId ?? '（未绑定）'))}`, { size: 'notation' }),
      ]),
      md(
        mutedLines(
          sessionId
            ? '会话会先归档再解散本群。归档不是删除，日志仍然保留，Web 端的会话列表里还在——但飞书这边不会再留下它的入口。'
            : '这个群没有绑定会话，所以只会解散本群。',
        ),
        { size: 'notation' },
      ),
      md(ink('群一旦解散，飞书的聊天记录不会保存。'), { size: 'notation' }),
      panelRow(
        [md(muted('确认解散'), { size: 'normal' })],
        [
          disbandChip('确认解散', DISBAND_CONFIRM, scope, { variant: 'danger' }),
          disbandChip('取消', DISBAND_CANCEL, scope, { variant: 'ghost' }),
        ],
      ),
    ],
  });
}

/** `/q` typed directly: the choice card, so nothing irreversible is ever one keystroke away. */
export const disbandAsk = (scope, input) => disbandConfirmCard({ ...input, scope });
/** The destroy step, reached only from {@link disbandAsk} on a bot-made group. */
export const disbandDestroyAsk = (scope, input) => disbandDestroyCard({ ...input, scope });

/** The one line that carries the jump, in the reader's language. */
function jumpLink(label, appLink) {
  return md(`${ink(`[${escapeValue(label)}](${appLink})`)}`, { size: 'notation' });
}

/**
 * "This session now has a group."
 *
 * Sent to the direct chat that asked through `/new`; the new group itself would only show its own placeholder.
 *
 * `stranded` is the adoption case that went wrong: the session already had a group, and adding the person
 * who asked to it did not happen. The card then must not say 「直接跳过去即可」 — that sentence is the
 * whole reason the repair exists, and with it false the reader walks into a group they cannot open.
 *
 * @param {{name: string, chatId: string, appLink: string, sessionId: string, created?: boolean,
 *   workspace?: string, note?: string, stranded?: boolean}} input
 */
export function groupCreatedCard({ name, chatId, appLink, sessionId, created = true, workspace, note, stranded = false, scope }: any) {
  const elements: any[] = [
    pillLine(
      created ? '已建群' : '已有群',
      created ? 'sc_green' : 'sc_blue',
      md(`**${ink(escapeValue(name))}**`, { size: 'normal' }),
    ),
    md(
      mutedLines(
        created
          ? '这个会话现在有自己的飞书群了。群名由群成员管理，会话标题会在第一条实际需求后独立生成。'
          : stranded
            ? '这个会话已经有一个群，但**你不在群里** —— 打开它会被拒绝，所以下面没有入口。'
            : '这个会话已经有一个群，直接跳过去即可。',
      ),
      { size: 'notation' },
    ),
    panel(
      [
        md(`${faint('会话')}  ${muted(escapeValue(sessionId))}`, { size: 'notation' }),
        ...(workspace ? [md(`${faint('工作区')}  ${muted(escapeValue(workspace))}`, { size: 'notation' })] : []),
        md(`${faint('群')}  ${muted(escapeValue(chatId))}`, { size: 'notation' }),
      ],
      { spacing: '4px' },
    ),
    // **No button for a door the reader cannot open.** An affordance that does nothing is the
    // 「点了没反应」 this channel is built against; the group's id stays in the panel above, and the note
    // carries what to do instead.
    ...(stranded ? [] : [jumpLink('打开群聊', appLink)]),
    ...(note ? [md(mutedLines(note), { size: 'notation' })] : []),
  ];
  return themedCard({
    pill: { text: created ? 'GROUP' : 'GROUP', color: created ? 'sc_green' : 'sc_blue' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    subtitle: '一个会话一个群：切换就是打开另一个群',
    elements,
  });
}

/**
 * "Which session would you like to open?" — the group-side answer to `/resume` and `/workspace`.
 *
 * There is nothing to *switch* inside a session group: it is one session by construction. What the
 * command can offer is the sibling groups of the same workspace, each with the AppLink that opens it,
 * because that jump is the entire reason a session has its own group.
 */
export function groupJumpListCard({ rows = [], note, noteTone = 'info', subtitle, directAppLink, scope }: any) {
  const elements: any[] = [];
  if (rows.length === 0) {
    elements.push(md(faint('这个工作区目前还没有别的会话群。'), { size: 'notation' }));
  } else {
    elements.push(...rows.map(groupRow));
  }
  if (note) {
    const noteText = escapeValue(String(note));
    const renderedNote =
      directAppLink && noteTone !== 'error'
        ? `${tone('sc_blue', noteText)}  ${ink(`[打开私聊](${directAppLink})`)}`
        : tone(noteTone === 'error' ? 'sc_red' : 'sc_blue', noteText);
    elements.push(md(renderedNote, { size: 'notation' }));
  }
  return themedCard({
    pill: { text: 'SESSIONS', color: 'sc_blue' },
    pillActions: [
      callbackChip(
        '‹ 菜单',
        withNonce({ action: ACTION_STATUS, op: STATUS_REFRESH, ...scopeOf(scope) }),
        { variant: 'ghost', hoverTip: '返回控制台主菜单' },
      ),
      panelCloseChip(scope),
    ],
    subtitle: subtitle ?? '当前工作区的会话',
    elements,
  });
}

/**
 * The card pinned at the top of a session group.
 *
 * A pinned card is the group's own header: what this room is, which session it holds, what answers, and
 * where to go next. It exists because a group's name is a *title*, not a summary — and because the pin
 * is the only piece of a chat that is always in the same place, which is what makes "one group is one
 * session" legible to someone who joined the group an hour ago.
 *
 * @param {object} info
 * @param {string} info.name
 * @param {string} info.sessionId
 * @param {string} [info.model]
 * @param {string} [info.vendorIconKey]
 * @param {string} [info.workspace]
 * @param {string} [info.appLink]
 * @param {boolean} [info.archived]
 * @param {string} [info.commands] The one-line command hint under the facts.
 */
export function groupInfoCard({ name, sessionId, model, vendorIconKey, workspace, appLink, archived, commands, scope }: any) {
  const modelText = md(`${faint('模型')}  ${ink(escapeValue(model ?? ''))}`, { size: 'notation' });
  const elements: any[] = [
    pillLine(
      archived ? '已归档' : '会话群',
      archived ? 'sc_yellow' : 'sc_blue',
      md(`**${ink(escapeValue(name ?? sessionId ?? ''))}**`, { size: 'normal' }),
    ),
    panel(
      [
        md(`${faint('会话')}  ${muted(escapeValue(sessionId ?? ''))}`, { size: 'notation' }),
        ...(model
          ? [
              vendorIconKey
                ? autoRow([
                    md(faint('模型'), { size: 'notation' }),
                    vendorImg(vendorIconKey, '14px 14px'),
                    md(ink(escapeValue(model)), { size: 'notation' }),
                  ])
                : modelText,
            ]
          : []),
        ...(workspace ? [md(`${faint('工作区')}  ${muted(escapeValue(workspace))}`, { size: 'notation' })] : []),
      ],
      { spacing: '4px' },
    ),
    md(
      mutedLines(
        archived
          ? '这个会话已经归档，群内只读。在群里发一条消息，点击弹出卡片上的「恢复会话」按钮即可恢复。'
          : '直接发消息就是和这段会话对话。群名由群成员管理，与会话标题互不影响。',
      ),
      { size: 'notation' },
    ),
    ...(commands ? [md(faint(commands), { size: 'notation' })] : []),
    ...(appLink ? [jumpLink('打开群', appLink)] : []),
  ];
  return themedCard({
    pill: { text: 'SESSION', color: archived ? 'sc_yellow' : 'sc_blue' },
    pillActions: [menuBackChip(scope)],
    subtitle: '这个群对应的会话 · 已置顶',
    elements,
  });
}

/**
 * One row of a navigation list: a session that either has a group (jump) or does not (offer to make
 * one). Used by `/resume` and `/workspace` in the direct chat once session groups exist.
 *
 * @param {{name: string, appLink?: string, linkLabel?: string, sessionId: string, current?: boolean, subtitle?: string, vendorIconKey?: string}} row
 */
function groupRow(row) {
  const mark = row.current ? `  ${tone('sc_green', '● 当前')}` : '';
  const linkLabel = row.linkLabel || '打开群聊';
  const hasJump = Boolean(row.appLink && !row.current);
  const subtitleParts = [
    row.subtitle ? muted(escapeValue(row.subtitle)) : undefined,
  ].filter(Boolean);
  return panelRow(
    [
      md(`${ink(escapeValue(row.name))}${mark}`, { size: 'normal' }),
      ...(subtitleParts.length ? [md(subtitleParts.join(' · '), { size: 'notation' })] : []),
    ],
    hasJump
      ? [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: linkLabel },
            type: 'primary_text',
            size: 'small',
            behaviors: [{ type: 'open_url', default_url: row.appLink }],
          },
        ]
      : [],
    {
      fill: 'sc_canvas',
      border: row.current ? 'sc_green' : 'sc_border',
      padding: '8px 10px 8px 10px',
      icon: vendorImg(row.vendorIconKey),
    },
  );
}

/**
 * A plain "here is what this command does now" card, for the paths that redirect rather than act —
 * an archived group, a session already bound elsewhere.
 *
 * `restore` is the conversation key of an archived session, and it puts a 「恢复会话」 button on the
 * card. It exists because an archived session is **deliberately absent from every session list** — the
 * drawer and the workspace card both filter it out — so the group that mirrors it is the only handle
 * on that conversation. Leaving the reader to remember `/unarchive` is how that handle goes unused,
 * which is what "已归档的会话都不在列表里" turns into in practice.
 *
 * @param {object} notice
 * @param {string} [notice.title]
 * @param {string} notice.text
 * @param {'info'|'success'|'warning'|'error'} [notice.tone]
 * @param {string} [notice.appLink] Opens the group; adds a jump link when present.
 * @param {string} [notice.linkLabel]
 * @param {string} [notice.restore] A session id: adds the 「恢复会话」 chip for it.
 * @param {string} [notice.bind] A chat id: adds the 「绑定工作区与会话」 chip for it.
 */
export function groupNoticeCard({
  title,
  text,
  tone: noticeTone = 'info',
  appLink,
  linkLabel = '打开群',
  restore,
  bind,
  scope,
  noActions = false,
}: any) {
  const extra: any[] = [];
  if (appLink) extra.push(jumpLink(linkLabel, appLink));
  if (restore) {
    extra.push(
      chipRow([
        callbackChip(
          '恢复会话',
          withNonce({ action: ACTION_UNARCHIVE, op: UNARCHIVE_RESTORE, cid: restore }),
          { type: 'primary_text' },
        ),
      ]),
    );
  }
  if (bind) {
    extra.push(
      chipRow([
        callbackChip(
          '绑定工作区与会话',
          withNonce({ action: ACTION_BIND, op: BIND_BACK, cid: bind }),
          { variant: 'primary' },
        ),
      ]),
    );
  }
  return noticeCard({ tone: noticeTone, title, text, extra, scope, noActions });
}
