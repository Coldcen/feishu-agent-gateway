/**
 * Small informational cards: one-line feedback, the command cheat sheet, and the compaction
 * progress card.
 *
 * Ported from `agent-runtime-be`'s `feishu/cards/slash/command-cards.ts`. All three use
 * {@link themedRoot} rather than {@link themedCard}: their whole message is one line, so spending
 * a title block on it would make a one-sentence answer look like a report.
 *
 * @module src/channels/feishu/cards/notice
 */

import {
  escapeInline,
  faint,
  ink,
  md,
  muted,
  mutedLines,
  panel,
  pillLine,
  tone,
  truncatePlainText,
} from './design/primitives.js';
import { menuBackChip, panelCloseChip } from './picker/shared.js';
import { themedCard, themedRoot } from './design/shell.js';

/** Tone of a one-line notice: what happened, in one hue. */
const TONE_STYLE = {
  info: { pill: '提示', color: 'sc_blue', title: '指令结果' },
  success: { pill: '完成', color: 'sc_green', title: '操作完成' },
  warning: { pill: '注意', color: 'sc_yellow', title: '请注意' },
  error: { pill: '失败', color: 'sc_red', title: '操作失败' },
};

/**
 * A one-line notice card.
 *
 * The smallest card in the channel: a tone capsule, a bold title, then the explanation. Used for
 * every "that worked", "that did nothing", and "that failed" answer, including the ones a button
 * click produces.
 *
 * @param {{tone?: 'info'|'success'|'warning'|'error', title?: string, text: string, color?: string, summary?: string, extra?: object[], noMenu?: boolean, markdown?: boolean}} notice
 *   `extra` is appended under the text — a control, a link.
 */
export function noticeCard({ tone: noticeTone, title, text, color, summary: _summary, extra = [], scope, noActions = false, noMenu = false, markdown = false }: any) {
  const style = TONE_STYLE[noticeTone] ?? TONE_STYLE.info;
  const heading = title ?? style.title;
  const topActions = noActions ? [] : [...(noMenu ? [] : [menuBackChip(scope)]), panelCloseChip(scope)];
  return themedRoot(
    [
      pillLine(
        style.pill,
        color ?? style.color,
        md(`**${ink(escapeInline(heading))}**`, { size: 'normal' }),
        topActions,
      ),
      // An empty body is not a smaller card — it is a card Feishu refuses outright, and the shortest
      // route to one is `new Error()`, whose `message` is the empty string. The failure card is the
      // last card in the channel that may fail to send.
      md((markdown ? text : mutedLines(text)) || faint('（没有更多信息）'), { size: markdown ? 'normal' : 'notation' }),
      ...extra,
    ],
    {
      padding: '10px 14px 10px 14px',
      spacing: '4px',
      // The card's `summary` is a **plain-text** surface: Feishu renders it in the chat list and in
      // the notification, where markdown escaping is not interpreted but is still printed. It used to
      // reuse `plain()`, so an error containing `_` or `*` showed the backslashes in the preview.
      summary: `${heading} · ${truncatePlainText(text, 40) || '没有更多信息'}`,
    },
  );
}

/** Convenience wrappers so a call site reads as what it means. */
export const successCard = (title, text, scope?) => noticeCard({ tone: 'success', title, text, scope });
export const warningCard = (title, text, scope?) => noticeCard({ tone: 'warning', title, text, scope });
export const errorCard = (title, text, scope?) => noticeCard({ tone: 'error', title, text, scope });
export const infoCard = (title, text, scope?) => noticeCard({ tone: 'info', title, text, scope });

/**
 * Minimal collapsed placeholder used when a control panel card is closed after Feishu's recall window
 * has expired so `deleteMessage` is no longer allowed.
 */
export function closedPanelCard() {
  return themedRoot(
    [md(faint('✓ 控制面板已关闭（发送 /menu 可重新打开）'), { size: 'notation' })],
    {
      padding: '6px 12px 6px 12px',
      spacing: '2px',
      summary: '控制面板已关闭',
    },
  );
}

/**
 * The command cheat sheet.
 *
 * Groups commands by what the user is trying to do — a flat alphabetical list of nine commands
 * tells someone who wants a new conversation nothing. `usage` is shown instead of the bare name
 * when a command takes an argument, because `/model claude` is the thing they need to type.
 *
 * @param {{commands: Array<{name: string, description: string, usage?: string, group?: string, adminOnly?: boolean}>, subtitle?: string, scope?: object}} input
 */
export function helpCard({ commands, subtitle, scope, engineCommands = [] }: any) {
  // `/mode` is declared with the `session` group, and this card only ever knew `conversation`,
  // `workspace` and `other` — so the one command that decides whether a group shares a conversation
  // was missing from the cheat sheet while the subtitle counted it. The catch-all is what stops that
  // from repeating: a group this card has never heard of lands in 其它 rather than nowhere.
  const conversation = commands.filter(
    (command) => command.group === 'conversation' || command.group === 'session',
  );
  const workspace = commands.filter((command) => command.group === 'workspace');
  const shown = new Set<any>([...conversation, ...workspace]);
  const other = commands.filter((command) => !shown.has(command));

  const group = (title, entries) => {
    if (entries.length === 0) return [];
    return [
      md(faint(title), { size: 'notation', margin: '4px 0px 0px 0px' }),
      panel(
        entries.map((command) =>
          md(
            `**${ink(escapeInline(command.usage || command.name))}**  ${muted(escapeInline(command.description))}${
              command.adminOnly ? `  ${tone('sc_yellow', '仅管理员')}` : ''
            }`,
            { size: 'notation' },
          ),
        ),
        { spacing: '4px' },
      ),
    ];
  };

  return themedCard({
    pill: { text: 'HELP', color: 'sc_blue' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    subtitle: subtitle ?? `当前渠道可用 ${commands.length} 个指令，直接发送即可`,
    elements: [
      ...group('对话管理', conversation),
      ...group('工作区', workspace),
      ...group('其它', other),
      ...engineSection(engineCommands),
    ],
  });
}

/** How many of the engine's own commands `/help` lists before saying how many more there are. */
const ENGINE_COMMANDS_SHOWN = 30;

/**
 * The engine's own commands, as it advertised them for this session.
 *
 * Feishu's `/` panel is one list for the whole app and cannot follow the engine a chat is on, so this is
 * where an engine's commands are discoverable. Typed as shown, they go to the engine.
 */
function engineSection(engineCommands) {
  const list = Array.isArray(engineCommands) ? engineCommands : [];
  const head = md(faint('当前引擎命令（直接发送，原样交给引擎）'), { size: 'notation', margin: '4px 0px 0px 0px' });
  if (list.length === 0) {
    return [head, md(muted('引擎还没有上报命令列表。以 / 开头的未知命令仍会原样发给引擎。'), { size: 'notation' })];
  }
  const rows = list.slice(0, ENGINE_COMMANDS_SHOWN).map((command) => {
    const usage = `/${command.name}${command.hint ? ` ${command.hint}` : ''}`;
    const description = command.description ? `  ${muted(escapeInline(command.description.slice(0, 80)))}` : '';
    return md(`**${ink(escapeInline(usage))}**${description}`, { size: 'notation' });
  });
  const more = list.length > ENGINE_COMMANDS_SHOWN ? [md(faint(`还有 ${list.length - ENGINE_COMMANDS_SHOWN} 个未列出`), { size: 'notation' })] : [];
  return [head, panel([...rows, ...more], { spacing: '4px' })];
}



/**
 * The card for a command this channel lists but cannot run.
 *
 * **Nothing in production reaches it**: an unknown `/name` falls through to the model on purpose, and
 * `dispatch` only ever receives a name that is already in the command index. Its caller is the preview
 * fixture (`scripts/preview.mjs`), which renders every card the channel can draw — so this is the shape
 * for "listed but not executable", kept so that state has a card rather than a comment.
 *
 * @param {{name: string, hint?: string}} input
 */
export function unsupportedCommandCard({ name, hint }: any) {
  return noticeCard({
    tone: 'warning',
    title: `不支持 /${name}`,
    text: hint ?? '这个指令在当前渠道不可用。发送 /help 查看可用指令。',
  });
}


