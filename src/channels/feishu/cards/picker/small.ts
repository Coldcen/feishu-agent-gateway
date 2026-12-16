/**
 * The small shared cards — the group reply switch, and whatever else needs no picker.
 *
 * One card family of the picker module; see `./shared.js` for the scope, the tag and the page sizes, and
 * `../picker.js` for why these are files at all.
 *
 * @module src/channels/feishu/cards/picker/small
 */

import {
  callbackChip,
  faint,
  footnote,
  ink,
  md,
  noteColor,
  noteLine,
  panelRow,
  tone,
} from '../design/primitives.js';
import { themedCard } from '../design/shell.js';
import { ACTION_REPLY, REPLY_SELECT, withNonce } from '../design/actions.js';
import { menuBackChip, panelCloseChip, scopeOf } from './shared.js';

// ── shared small cards ─────────────────────────────────────────────────────────────

// ── /reply: the group reply switch ─────────────────────────────────────────────────

/**
 * What each mode is called, in the reader's language.
 *
 * **One definition, three readers**: this card, the `/reply` handler's confirmation line, and `/help`'s
 * subtitle inside a group. The two surfaces quoting the switch differently is exactly the class of bug
 * that made `/doctor` appear in `/help` while the gate refused it.
 */
export const REPLY_MODE_LABEL = { mention: '被@才回复', all: '任何消息都回复' };

/** The one-line explanation under each mode's row. */
const REPLY_MODE_DETAIL = {
  mention: '群里只有 @机器人 的消息会送进会话；其他人正常讨论不会被回答。',
  all: '群里每一条有权限的消息都会送进会话。',
};

/**
 * The `/reply` card: this group's reply switch.
 *
 * Two rows and the state that is in force. The switch is *two-valued with a third possibility* — a group
 * can also follow the deployment — and the card has to show all three without pretending the third is a
 * mode: what 「跟随全局设置」 means is that the row marked 「全局默认」 wins, which is why that mark is on
 * the row rather than in the prose.
 *
 * @param {object} input
 * @param {'mention'|'all'} input.effective The mode actually in force in this chat.
 * @param {'mention'|'all'|undefined} input.override This group's own choice, when it made one.
 * @param {'mention'|'all'} input.global The deployment's configured default.
 * @param {{conversationKey: string, sessionId?: string}} input.scope
 * @param {string} [input.note] One line of feedback, when this render follows a click or a typed switch.
 * @param {'success'|'warning'|'error'} [input.noteTone]
 */
export function replyModeCard({ effective, override, global: globalMode, scope, note, noteTone, context }: any) {
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteColor(noteTone)));

  elements.push(
    md(
      `当前生效：**${ink(REPLY_MODE_LABEL[effective] ?? REPLY_MODE_LABEL.mention)}**  ` +
        (override ? tone('sc_blue', '本群设置') : faint('跟随全局设置')),
      { size: 'normal' },
    ),
  );

  for (const mode of ['mention', 'all']) {
    const isActive = mode === effective;
    const marks = [
      isActive ? tone('sc_green', '● 当前') : undefined,
      // Only when the *deployment* is what decides: with an override in force, calling a row 默认 would
      // name the wrong authority for the state on screen.
      !override && mode === globalMode ? faint('全局默认') : undefined,
    ]
      .filter(Boolean)
      .join('  ');
    const chips: any[] = [];
    if (!isActive) {
      chips.push(
        callbackChip(
          '切换',
          withNonce({ action: ACTION_REPLY, op: REPLY_SELECT, v: mode, ...scopeOf(scope) }),
          { hoverTip: `本群改为「${REPLY_MODE_LABEL[mode]}」` },
        ),
      );
    } else if (override) {
      // The undo of this group's own choice — offered on the active row, exactly as the preset card offers
      // its own pending undo, because the only thing left to do from a decided state is to un-decide it.
      chips.push(
        callbackChip(
          '跟随全局设置',
          withNonce({ action: ACTION_REPLY, op: REPLY_SELECT, v: 'default', ...scopeOf(scope) }),
          { variant: 'ghost', hoverTip: `回到全局设置（${REPLY_MODE_LABEL[globalMode]}）` },
        ),
      );
    }
    elements.push(
      panelRow(
        [
          md(`**${ink(REPLY_MODE_LABEL[mode])}**${marks ? `  ${marks}` : ''}`, { size: 'normal' }),
          md(faint(REPLY_MODE_DETAIL[mode]), { size: 'notation' }),
        ],
        chips,
        isActive ? { border: 'sc_green' } : {},
      ),
    );
  }

  // **群聊上下文, the other per-group choice that belongs here.** Whether the model may read what the
  // group said around it; see `bridge/chat-context.ts`.
  if (context) {
    const on = context.effective === true;
    const chips: any[] = [
      callbackChip(
        on ? '本群关闭' : '本群开启',
        withNonce({ action: ACTION_REPLY, op: REPLY_SELECT, ctx: on ? 'off' : 'on', ...scopeOf(scope) }),
        { variant: on ? 'ghost' : undefined, hoverTip: on ? '本群不再让模型读群聊记录' : '允许模型按需读本群最近的消息' },
      ),
    ];
    if (context.override !== undefined) {
      chips.push(
        callbackChip('跟随全局设置', withNonce({ action: ACTION_REPLY, op: REPLY_SELECT, ctx: 'default', ...scopeOf(scope) }), {
          variant: 'ghost',
          hoverTip: `回到全局设置（${context.global ? '开' : '关'}）`,
        }),
      );
    }
    elements.push(
      panelRow(
        [
          md(
            `**群聊上下文**  ${on ? tone('sc_green', '● 开') : faint('○ 关')}  ` +
              (context.override !== undefined ? tone('sc_blue', '本群设置') : faint('跟随全局设置')),
            { size: 'normal' },
          ),
          md(faint('用户提到群里的讨论时，模型才去读本群（话题群里是本话题）的消息。'), { size: 'notation' }),
        ],
        chips,
      ),
    );
  }

  elements.push(
    footnote('被@才回复时，斜杠指令也要 @这个机器人，否则群里其他同项目机器人会一起执行。私聊永远回复。全局默认在网页端的渠道设置里改。'),
  );

  return themedCard({
    pill: { text: 'REPLY', color: 'sc_blue' },
    pillActions: [menuBackChip(scope), panelCloseChip(scope)],
    subtitle: override
      ? `本群回复方式：${REPLY_MODE_LABEL[effective]}（本群单独设置）`
      : `本群回复方式：${REPLY_MODE_LABEL[effective]}（跟随全局默认）`,
    elements,
  });
}
