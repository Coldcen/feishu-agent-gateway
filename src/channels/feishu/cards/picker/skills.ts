/**
 * The `/skills` card: what this conversation can load, and the panel sync control.
 *
 * One card family of the picker module; see `./shared.js` for the scope, the tag and the page sizes, and
 * `../picker.js` for why these are files at all.
 *
 * @module src/channels/feishu/cards/picker/skills
 */

import { ACTION_SKILL, SKILL_SYNC, SKILL_VIEW, withNonce } from '../design/actions.js';
import { REFRESH_TIP, shortenPath } from '../design/format.js';
import { callbackChip, faint, footnote, ink, md, muted, noteColor, noteLine, panel, plain } from '../design/primitives.js';
import { themedCard } from '../design/shell.js';
import { menuBackChip, panelCloseChip, scopeOf } from './shared.js';

// ── /skills ────────────────────────────────────────────────────────────────────────

/**
 * The `/skills` card: what this conversation can load, and a control to publish it to Feishu's panel.
 *
 * The list comes from the Host's skill catalog for **this** session, so a repository's own skills show
 * up for the conversations that can use them. Nothing here invokes a skill: names are registered into
 * the `/` panel so they are discoverable, and picking one sends `/name` as an ordinary message — which
 * is exactly the gesture the Host's own skill loader recognises.
 *
 * @param {object} input
 * @param {Array<{name: string, description?: string, path?: string}>} input.skills
 * @param {object} [input.scope] Where the card was asked from, carried by every chip.
 * @param {boolean} [input.hasSession]
 * @param {string} [input.note]
 * @param {'success'|'warning'|'error'} [input.noteTone]
 * @param {string[]} [input.rules] The `/skills hide` patterns in force.
 */
export function skillCard({ skills = [], scope, hasSession = true, note, noteTone, rules = [] }: any) {
  const elements: any[] = [];
  if (note) elements.push(noteLine(note, noteColor(noteTone)));

  if (skills.length === 0) {
    elements.push(
      panel([
        md(muted('这个会话还没有可用技能'), { size: 'normal' }),
        md(faint('技能来自工作区里的 SKILL.md（含 user-invocable），把技能放进项目目录后重新打开这张卡即可看到。'), {
          size: 'notation',
        }),
      ]),
    );
  } else {
    elements.push(
      panel(
        skills.slice(0, 12).map((skill) =>
          md(
            `**${ink(plain(skill.name, 40))}**${skill.path ? `  ${faint(plain(shortenPath(skill.path, 36), 36))}` : ''}` +
              (skill.description ? `\n${muted(plain(skill.description, 90))}` : ''),
            { size: 'notation' },
          ),
        ),
        { spacing: '4px' },
      ),
    );
    if (skills.length > 12) elements.push(footnote(`另有 ${skills.length - 12} 个技能未在此展示。`));
  }

  // **The rules are on the card**, because otherwise the only way to know why a skill is missing is to
  // remember having typed the command that hid it.
  if (rules.length > 0) {
    elements.push(
      footnote(
        `屏蔽规则：${rules.map((rule) => plain(rule, 24)).join('、')}。用 /skills -show <规则> 逐条恢复，/skills -all 全部恢复。`,
      ),
    );
  } else {
    elements.push(
      footnote('隐藏技能：`/skills -hide lark-*`（支持 `*` 通配，多个用逗号分隔） · 恢复：`/skills -show <规则>` 或 `/skills -all`。'),
    );
  }

  elements.push(
    hasSession
      ? footnote('点「同步到 / 面板」把它们注册进飞书指令面板：输入 / 即可看到，选中后以普通消息发出。')
      : footnote('技能跟着会话走：先开始一个对话，这里就会列出它的技能。'),
  );

  return themedCard({
    pill: { text: 'SKILLS', color: 'sc_purple' },
    pillActions: [
      menuBackChip(scope),
      // No conversation, no sync: the fallback would publish the skills of whichever session happens
      // to be newest — another conversation's repertoire, presented as this chat's.
      ...(hasSession
        ? [
            callbackChip('同步到 / 面板', withNonce({ action: ACTION_SKILL, op: SKILL_SYNC, ...scopeOf(scope) }), {
              hoverTip: '把当前会话的技能注册进飞书 / 指令面板',
            }),
          ]
        : []),
      callbackChip('刷新', withNonce({ action: ACTION_SKILL, op: SKILL_VIEW, ...scopeOf(scope) }), {
        variant: 'ghost',
        hoverTip: REFRESH_TIP,
      }),
      panelCloseChip(scope),
    ],
    subtitle: skills.length ? `${skills.length} 个技能可用` : '暂无可用技能',
    elements,
  });
}
