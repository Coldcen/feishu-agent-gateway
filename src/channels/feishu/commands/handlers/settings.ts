/**
 * `/settings`: change the deployment's settings from Feishu.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins. What may
 * be changed, and how a card value becomes a stored one, is `settings/catalog.ts`; this file only
 * persists, applies, and redraws.
 *
 * **Saved where the Host keeps the plugin's row.** `settings.mutate` writes the same document the Plugin
 * Manager edits, and the write comes back through `createReconciler`, which re-resolves the shared
 * `config` in place — so a change is live on the next message without a restart. The value is also set
 * on `config` at once, so the redrawn card already shows it.
 *
 * @module src/channels/feishu/commands/handlers/settings
 */

import { errorCard, settingsCard } from '../../cards/index.js';
import {
  ACTION_ENGINE,
  ACTION_PRESET,
  ACTION_SKILL,
  ACTION_UPDATE,
  SETTINGS_FORM,
  SETTINGS_LINK,
  SETTINGS_SET,
  SETTINGS_VIEW,
} from '../../cards/design/actions.js';
import { SETTINGS, coerceSetting, settingById } from '../../settings/catalog.js';
import { settingFieldName } from '../../cards/picker/settings.js';

/** The plugin's own settings namespace, then the name older Hosts used for it. */
const NAMESPACES = ['feishu-gateway', 'channel-feishu'];

export const settingsHandlers = {
  /** Draw the card. Only the system owner reaches here: the gate is in the registry. */
  viewSettings(this: any, conversationKey, { message, open, note, noteTone }: any = {}) {
    const scope = this.scopeFor(conversationKey, undefined, { isGroup: message?.chatType === 'group', message });
    return settingsCard({ config: this.config, scope, open, note, noteTone });
  },

  /**
   * Store one value and apply it now.
   *
   * @returns whether the write reached the Host's settings document. When it did not (a Host without
   *   the settings service), the value still applies until the next restart, and the card says so.
   */
  async persistSetting(this: any, key: string, value: any): Promise<boolean> {
    this.config[key] = value;
    const settings = this.harness?.ctx?.get?.('settings');
    if (typeof settings?.mutate !== 'function') return false;
    const ops = [{ op: 'set', path: [key], value }];
    for (const namespace of NAMESPACES) {
      try {
        await settings.mutate(namespace, ops);
        return true;
      } catch {
        // Try the older namespace.
      }
    }
    this.log?.warn?.('could not persist a setting', { key });
    return false;
  },

  /** After a change that rides on an adapter's launch, close the idle adapters of that engine. */
  recycleFor(this: any, engine?: string): number {
    if (!engine) return 0;
    const driver = this.router?.ctx?.engineHub?.engines?.get?.(engine);
    try {
      return Number(driver?.recycleClients?.() ?? driver?.recycleIdleAdapters?.() ?? 0) || 0;
    } catch (error) {
      this.log?.warn?.('could not recycle adapters after a settings change', { engine, error: String(error?.message ?? error) });
      return 0;
    }
  },

  async onSettingsAction(this: any, action, conversationKey, message) {
    const open = typeof action.sec === 'string' ? action.sec.replace(/-adv$/, '') : undefined;
    const redraw = (note?: string, noteTone = 'success') => this.viewSettings(conversationKey, { message, open, note, noteTone });

    switch (action.op) {
      case SETTINGS_VIEW:
        return redraw();

      case SETTINGS_LINK: {
        const spec = settingById(action.id);
        switch (spec?.target?.action) {
          case ACTION_PRESET:
            return this.viewPreset(conversationKey, {});
          case ACTION_ENGINE:
            return this.viewEngine(conversationKey, { message });
          case ACTION_UPDATE:
            return this.viewUpdate(conversationKey);
          case ACTION_SKILL:
            return this.viewSkills(conversationKey);
          default:
            return this.dispatch('help', [], { conversationKey, message });
        }
      }

      case SETTINGS_SET: {
        const spec = settingById(action.id);
        if (!spec?.key) return redraw('这一项不存在或不能在这里修改。', 'warn');
        const raw = typeof action.option === 'string' ? action.option : action.v;
        const { value, error } = coerceSetting(spec, raw);
        if (error) return redraw(`${spec.label}：${error}`, 'warn');
        const saved = await this.persistSetting(spec.key, value);
        const recycled = this.recycleFor(spec.recycles);
        this.trail?.recordAlways?.('settings.changed', { key: spec.key });
        const shown = spec.kind === 'toggle' ? (value ? '开' : '关') : (spec.options?.find((o) => o.value === value)?.label ?? String(value));
        return redraw(
          `已保存：${spec.label} → ${shown}${recycled ? `（已重启 ${recycled} 个空闲的引擎进程）` : ''}` +
            (saved ? '' : '。注意：本机没有设置服务，重启网关后会恢复原值'),
          saved ? 'success' : 'warn',
        );
      }

      case SETTINGS_FORM: {
        // One form per section holds its basic and advanced fields; a field the submit did not carry is
        // skipped below. `-adv` is what the first version of the card sent for its second form.
        const section = String(action.sec ?? '').replace(/-adv$/, '');
        const form = action.formValue && typeof action.formValue === 'object' ? action.formValue : {};
        const specs = SETTINGS.filter((spec) => (spec.kind === 'text' || spec.kind === 'secret') && spec.section === section);
        const changed: string[] = [];
        const problems: string[] = [];
        const recycleEngines = new Set<string>();
        for (const spec of specs) {
          const field = settingFieldName(spec.id);
          if (!(field in form)) continue;
          const raw = String(form[field] ?? '');
          // An empty secret field means "keep it": the card never shows the stored key.
          if (spec.kind === 'secret' && !raw.trim()) continue;
          const { value, error } = coerceSetting(spec, raw);
          if (error) {
            problems.push(`${spec.label}：${error}`);
            continue;
          }
          const before = JSON.stringify(this.config[spec.key!] ?? '');
          if (before === JSON.stringify(value)) continue;
          await this.persistSetting(spec.key!, value);
          if (spec.recycles) recycleEngines.add(spec.recycles);
          changed.push(spec.label);
        }
        for (const engine of recycleEngines) this.recycleFor(engine);
        if (changed.length > 0) this.trail?.recordAlways?.('settings.changed', { section, count: changed.length });
        if (problems.length > 0) {
          return redraw(`${changed.length > 0 ? `已保存：${changed.join('、')}。` : ''}没有保存：${problems.join('；')}`, 'warn');
        }
        return redraw(changed.length > 0 ? `已保存：${changed.join('、')}` : '没有改动。', changed.length > 0 ? 'success' : 'info');
      }

      default:
        return errorCard('无法处理', '这个设置按钮来自旧版本的卡片，请重新发送 /settings。');
    }
  },
};

