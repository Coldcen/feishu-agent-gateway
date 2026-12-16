/**
 * The `/skills` family: the card, its controls, and the sync that publishes the panel.
 *
 * **Why these live together and not with the rest.** The command registry is one class with ~77 methods,
 * and a call-graph reading of it says the methods are one connected component — `handleText` reaches 45
 * of them and `handleAction` 50, with heavy overlap. Splitting by name would have produced five modules
 * that all import each other, which is a worse file layout than the one file they came from.
 *
 * What *is* separable is the per-command **families**: each dispatcher and the helpers only it calls.
 * This one is entered by `handleSkillsCommand` and `onSkillAction` and reaches five methods.
 *
 * These are attached to the prototype as a mixin rather than converted to free functions taking a
 * registry, deliberately: every cross-family call in this file is a `this.` call, and rewriting ~200 of
 * them is a behaviour change with no structural payoff. A move stays a move.
 *
 * @module src/channels/feishu/commands/handlers/skills
 */

import { SKILL_SYNC, SKILL_VIEW } from '../../cards/design/actions.js';
import { skillCard } from '../../cards/index.js';
import { visibleSkills } from '../parser.js';

export const skillsHandlers = {
  /**
   * The patterns in force: what a command decided, else the settings value.
   *
   * `[]` from a command means "hide nothing" and must win over the settings — otherwise `show` could
   * never undo a deployment-wide rule.
   */
  hiddenSkills(this: any) {
    return this.state.hiddenSkills?.() ?? this.config?.skillsHidden ?? [];
  },

  /**
   * `/skills hide lark-*` — the in-chat way to keep skills out of the `/` panel.
   *
   * The settings field is the deployment-wide default, but the person who wants `lark-*` gone is looking
   * at the panel in Feishu, and the panel they want changed is published from here: so the command writes
   * the list into the channel's own state and re-syncs, and no settings page is involved.
   *
   * @param {string} conversationKey
   * @param {string[]} args
   */
  async handleSkillsCommand(this: any, conversationKey, args: any = []) {
    const text = args.join(' ').trim();
    if (!text) return this.viewSkills(conversationKey, {});
    // Commas separate patterns as well as spaces: `lark-*,office-*` is how the settings field is written.
    const [verb = '', ...patterns] = text.split(/[\s,，]+/).filter(Boolean);
    const rawAction = verb.toLowerCase().replace(/^(?:--|—|-)+/, '');
    const action =
      rawAction === 'h'
        ? 'hide'
        : rawAction === 's' || rawAction === 'unhide'
          ? 'show'
          : rawAction === 'a' || rawAction === 'reset'
            ? 'all'
            : rawAction === 'l' || rawAction === 'list'
              ? 'list'
              : rawAction;
    if (action === 'list') return this.viewSkills(conversationKey, {});
    if (!['hide', 'show', 'all'].includes(action)) {
      if (/^(?:--|—|-)/.test(verb)) {
        return this.viewSkills(conversationKey, {
          note: '用法：`/skills -hide lark-*` 屏蔽 · `/skills -show lark-*` 恢复 · `/skills -all` 取消全部屏蔽',
          noteTone: 'warning',
        });
      }
      return null;
    }

    if (action === 'all') {
      await this.state.setHiddenSkills?.([]);
      return this.syncSkillsPanel(conversationKey, '已取消全部屏蔽，斜杠面板恢复发布所有技能。');
    }
    if (patterns.length === 0) {
      return this.viewSkills(conversationKey, {
        note: action === 'hide' ? '用法：/skills -hide lark-*' : '用法：/skills -show lark-*',
        noteTone: 'warning',
      });
    }

    const current = this.hiddenSkills();
    const next =
      action === 'hide'
        ? [...new Set<any>([...current, ...patterns])]
        : current.filter((pattern) => !patterns.includes(pattern));
    await this.state.setHiddenSkills?.(next);
    const removed = action === 'show' && next.length === current.length ? '（这些本来就没被屏蔽）' : '';
    return this.syncSkillsPanel(
      conversationKey,
      action === 'hide'
        ? `已屏蔽 ${patterns.join('、')}${removed}，当前共 ${next.length} 条规则。`
        : `已取消屏蔽 ${patterns.join('、')}${removed}，当前共 ${next.length} 条规则。`,
    );
  },

  /** Republish the panel after a visibility change, then report both halves. */
  async syncSkillsPanel(this: any, conversationKey, note) {
    const sessionId = this.boundSession(conversationKey);
    if (typeof this.syncPanel !== 'function' || !sessionId) {
      return this.viewSkills(conversationKey, {
        note: `${note} 现在到 /skills 卡上点「同步到 / 面板」即可生效。`,
        noteTone: 'success',
      });
    }
    try {
      const result = await this.syncPanel({ sessionId });
      const synced = result?.synced ?? 0;
      return this.viewSkills(conversationKey, {
        note: result?.error ? `${note} 但同步失败：${result.error}` : `${note} 已重新发布 ${synced} 个技能。`,
        noteTone: result?.error ? 'error' : 'success',
      });
    } catch (error) {
      return this.viewSkills(conversationKey, {
        note: `${note} 但同步失败：${String(error?.message ?? error)}`,
        noteTone: 'error',
      });
    }
  },

  /**
   * The `/skills` card: what this conversation can load, and a control to publish the names to Feishu.
   *
   * Read from the Host's catalog for **this** session, so a repository's own skills appear for the
   * conversations that can use them. Nothing here loads a skill body: the card is discovery, and the
   * invocation is the ordinary `/name` message the Host's own loader recognises.
   */
  async viewSkills(this: any, conversationKey, /** @type {{note?: any, noteTone?: any}} */ { note, noteTone }: any = {}) {
    const sessionId = this.boundSession(conversationKey);
    const scope = this.scopeFor(conversationKey, sessionId);
    if (!sessionId) {
      return skillCard({
        skills: [],
        scope,
        // Without a conversation there is nothing to publish: the sync would fall back to whichever
        // session happens to be newest, i.e. some other chat's repertoire. The chip is withheld
        // rather than offered and misdirected.
        hasSession: false,
        note: note ?? '这个对话还没有会话，先发一条消息再查看技能。',
        noteTone: noteTone ?? 'warning',
      });
    }
    // The card and the `/` panel read the same filtered list: a card that offered to publish a name the
    // panel would refuse is a control that lies.
    const catalog = await this.harness.skillCatalog(sessionId);
    const rules = this.hiddenSkills();
    const skills = visibleSkills(catalog, rules);
    const hidden = catalog.length - skills.length;
    return skillCard({
      skills,
      scope,
      hasSession: true,
      rules,
      note:
        note ??
        (hidden > 0 ? `已屏蔽 ${hidden} 个技能（规则：${rules.join('、')}），不出现在斜杠命令里。` : undefined),
      noteTone: noteTone ?? (hidden > 0 ? 'success' : undefined),
    });
  },

  /**
   * Publish the built-in commands **and** this session's skills to Feishu's `/` panel.
   *
   * The panel is application-level, so this is a whole-app rewrite: the injected publisher owns the
   * app, the convergence (create / update / delete), and the platform's 100-command ceiling.
   */
  async onSkillAction(this: any, action, conversationKey) {
    switch (action.op) {
      case SKILL_VIEW:
        return this.viewSkills(conversationKey, {});
      case SKILL_SYNC: {
        const sessionId = this.boundSession(conversationKey);
        if (!sessionId) {
          return this.viewSkills(conversationKey, {
            note: '还没有会话可同步技能，先发一条消息。',
            noteTone: 'warning',
          });
        }
        if (typeof this.syncPanel !== 'function') {
          return this.viewSkills(conversationKey, {
            note: '本 Host 没有提供指令面板同步能力。',
            noteTone: 'error',
          });
        }
        try {
          const result = await this.syncPanel({ sessionId });
          // The publisher owns the convergence and reports what it did; `failed` means some commands
          // did not land, and saying 「已同步」 regardless would be a claim the panel cannot back up.
          const synced = result?.synced ?? 0;
          const failed = result?.failed ?? 0;
          if (result?.error) {
            return this.viewSkills(conversationKey, {
              note: `同步失败：${result.error}`,
              noteTone: 'error',
            });
          }
          return this.viewSkills(conversationKey, {
            note:
              failed > 0
                ? `同步了 ${synced} 个技能，另有 ${failed} 条指令未能写入（可能是应用缺少 app_slash_command 权限）。`
                : `已同步 ${synced} 个技能到飞书 / 面板（客户端缓存约 3 分钟）。`,
            noteTone: failed > 0 ? 'warning' : 'success',
          });
        } catch (error) {
          return this.viewSkills(conversationKey, {
            note: `同步失败：${String(error?.message ?? error)}`,
            noteTone: 'error',
          });
        }
      }
      default:
        return null;
    }
  }
};
