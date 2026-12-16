/**
 * The `/settings` card: every setting the system owner may change, in five collapsible sections.
 *
 * Layout, top to bottom:
 *  - the pill line (返回菜单 · 关闭) and a one-line subtitle;
 *  - the outcome of the last change, when there is one (「已保存：任务中插话 → 关」);
 *  - the section the reader last touched, built in full as an expanded `collapsible_panel`, so a change
 *    does not move them elsewhere; every other section is one row with an 「展开」 chip that redraws the
 *    card with that section open (all five in full exceed Feishu's per-card element limit).
 *
 * Inside a section each setting is one row: the label and its current value on the left, one control
 * on the right. Toggles are a single chip, choices and numbers a dropdown, links a chip into the card
 * that owns the setting. Rows marked `advanced` sit below a faint 「高级」 caption in the same section.
 *
 * Text settings need a form, and Feishu accepts a `form` only as a direct child of `body`. So a section
 * with text settings is followed by its own form, which holds a second collapsible panel (「对话 · 填写项」)
 * with every text field of the section and one 「保存」. That is also why this card uses `lightCard`:
 * the themed shell would put the form inside its root container, and Feishu refuses the whole card.
 *
 * @module src/channels/feishu/cards/picker/settings
 */

import {
  autoRow,
  callbackChip,
  faint,
  ink,
  md,
  muted,
  noteColor,
  noteLine,
  panelRow,
  pill,
  plain,
  tone,
} from '../design/primitives.js';
import { lightCard } from '../design/shell.js';
import { ACTION_SETTINGS, SETTINGS_FORM, SETTINGS_LINK, SETTINGS_SET, SETTINGS_VIEW, withNonce } from '../design/actions.js';
import { processHeader } from '../process/summary.js';
import { menuBackChip, panelCloseChip, scopeOf } from './shared.js';
import {
  SETTING_SECTIONS,
  SETTINGS,
  settingValue,
  type SettingSpec,
} from '../../settings/catalog.js';

/** Form field name of one text setting: the row id, prefixed so it cannot clash with Feishu's own. */
export const settingFieldName = (id: string) => `s_${id}`;

function valueLabel(spec: SettingSpec, value: any): string {
  if (spec.kind === 'toggle') return value === true ? tone('sc_green', '● 开') : muted('○ 关');
  if (spec.kind === 'choice' || spec.kind === 'number') {
    const option = (spec.options ?? []).find((o) => String(o.value) === String(value));
    return ink(plain(option?.label ?? String(value ?? '—'), 24));
  }
  if (spec.kind === 'secret') return value ? tone('sc_green', '已设置') : muted('未设置');
  if (spec.kind === 'text') return value ? ink(plain(String(value), 40)) : muted('未设置');
  return '';
}

function rowControl(spec: SettingSpec, value: any, scope: any, section: string) {
  const base = { action: ACTION_SETTINGS, id: spec.id, sec: section, ...scopeOf(scope) };
  if (spec.kind === 'toggle') {
    const on = value === true;
    return [
      callbackChip(on ? '关闭' : '开启', withNonce({ ...base, op: SETTINGS_SET, v: on ? 'off' : 'on' }), {
        variant: on ? 'secondary' : 'primary',
        hoverTip: `${spec.label}：${on ? '关闭' : '开启'}`,
      }),
    ];
  }
  if (spec.kind === 'link' && spec.target) {
    return [
      callbackChip(spec.target.label, withNonce({ ...base, op: SETTINGS_LINK }), { variant: 'ghost' }),
    ];
  }
  return [];
}

/** A dropdown for a `choice`/`number` row; it sits under the row text, where a select has room. */
function rowSelect(spec: SettingSpec, value: any, scope: any, section: string) {
  return {
    tag: 'select_static',
    width: 'fill',
    initial_option: value === undefined ? undefined : String(value),
    placeholder: { tag: 'plain_text', content: `选择${spec.label}` },
    options: (spec.options ?? []).map((option) => ({
      text: { tag: 'plain_text', content: option.label },
      value: String(option.value),
    })),
    behaviors: [
      {
        type: 'callback',
        value: withNonce({ action: ACTION_SETTINGS, op: SETTINGS_SET, id: spec.id, sec: section, ...scopeOf(scope) }),
      },
    ],
  };
}

function settingRow(spec: SettingSpec, config: any, scope: any, section: string) {
  const value = settingValue(spec, config);
  const current = valueLabel(spec, value);
  const body: any[] = [
    md(`**${ink(plain(spec.label, 30))}**${current ? `  ${current}` : ''}`, { size: 'normal' }),
    ...(spec.hint ? [md(faint(plain(spec.hint, 120)), { size: 'notation' })] : []),
  ];
  if (spec.kind === 'choice' || spec.kind === 'number') body.push(rowSelect(spec, value, scope, section));
  return panelRow(body, rowControl(spec, value, scope, section), { padding: '6px 10px 6px 10px' });
}

/**
 * All text and secret settings of one section, in one form with one save button.
 *
 * **The form sits at the card's root, never inside the section's panel.** Feishu accepts a `form` only
 * as a direct child of `body` (error 200621 「type of element is not supported tag: form」 otherwise,
 * and the whole card is refused). So the fields get their own collapsible panel *inside* the form,
 * right below the section's panel, folded and unfolded together with it.
 */
function textForm(section: (typeof SETTING_SECTIONS)[number], config: any, scope: any, expanded: boolean) {
  const specs = SETTINGS.filter((spec) => spec.section === section.id && (spec.kind === 'text' || spec.kind === 'secret'));
  if (specs.length === 0) return [];
  // Feishu ids are `[A-Za-z][A-Za-z0-9_]{0,19}`.
  const formId = `setf_${section.id}`;
  const field = (spec: SettingSpec) => {
    const value = settingValue(spec, config);
    return [
      md(
        `**${ink(plain(spec.label, 30))}**  ${valueLabel(spec, value)}${spec.hint ? `\n${faint(plain(spec.hint, 120))}` : ''}`,
        { size: 'notation' },
      ),
      {
        tag: 'input',
        name: settingFieldName(spec.id),
        // A secret is never written back into the card: the field starts empty, and an empty submit
        // keeps what is stored. The other text fields start from their value.
        default_value: spec.kind === 'secret' ? '' : String(value ?? ''),
        placeholder: {
          tag: 'plain_text',
          content: spec.kind === 'secret' ? (value ? '已设置；留空保持不变' : '粘贴 Key') : (spec.placeholder ?? '留空表示不设置'),
        },
        width: 'fill',
        ...(spec.maxLength ? { max_length: spec.maxLength } : {}),
        ...(spec.kind === 'secret' ? { input_type: 'password' } : {}),
      },
    ];
  };
  const basic = specs.filter((spec) => !spec.advanced);
  const advanced = specs.filter((spec) => spec.advanced);
  return [
    {
      tag: 'form',
      name: formId,
      element_id: formId,
      direction: 'vertical',
      vertical_spacing: '0px',
      margin: '-2px 0px 4px 0px',
      elements: [
        {
          tag: 'collapsible_panel',
          element_id: `setp_${section.id}`,
          expanded,
          header: processHeader({ lead: `${section.title} · 填写项`, summary: plain(specs.map((spec) => spec.label).join('、'), 40) }),
          vertical_spacing: '4px',
          padding: '4px 6px 6px 6px',
          elements: [
            ...basic.flatMap(field),
            ...(advanced.length > 0 ? [md(faint('高级'), { size: 'notation', margin: '4px 0px 0px 2px' }), ...advanced.flatMap(field)] : []),
            {
              tag: 'button',
              name: `${formId}_ok`,
              text: { tag: 'plain_text', content: '保存' },
              type: 'primary_filled',
              size: 'small',
              form_action_type: 'submit',
              behaviors: [
                {
                  type: 'callback',
                  value: withNonce({ action: ACTION_SETTINGS, op: SETTINGS_FORM, sec: section.id, ...scopeOf(scope) }),
                },
              ],
            },
          ],
        },
      ],
    },
  ];
}

function sectionPanel(section: (typeof SETTING_SECTIONS)[number], config: any, scope: any, expanded: boolean): any[] {
  const rows = SETTINGS.filter((spec) => spec.section === section.id && spec.kind !== 'text' && spec.kind !== 'secret');
  const basic = rows.filter((spec) => !spec.advanced);
  const advanced = rows.filter((spec) => spec.advanced);
  const elements = [
    ...basic.map((spec) => settingRow(spec, config, scope, section.id)),
    ...(advanced.length > 0
      ? [
          md(faint('高级'), { size: 'notation', margin: '4px 0px 0px 2px' }),
          ...advanced.map((spec) => settingRow(spec, config, scope, section.id)),
        ]
      : []),
  ];
  return [
    {
      tag: 'collapsible_panel',
      element_id: `set_${section.id}`,
      expanded,
      header: processHeader({ lead: section.title, summary: section.summary }),
      vertical_spacing: '4px',
      padding: '4px 6px 6px 6px',
      margin: '0px 0px 4px 0px',
      elements,
    },
    ...textForm(section, config, scope, expanded),
  ];
}

/**
 * A section other than the open one: one row with a chip that redraws the card with it open.
 *
 * Only one section is built in full. All five together came to ~260 elements and ~53 KB, past Feishu's
 * per-card element and size limits (300305 「element exceeds the limit」), and a folded
 * `collapsible_panel` still sends everything inside it.
 */
function foldedSection(section: (typeof SETTING_SECTIONS)[number], scope: any): any {
  return panelRow(
    [md(`**${ink(section.title)}**  ${faint(section.summary)}`, { size: 'normal' })],
    [
      callbackChip('展开', withNonce({ action: ACTION_SETTINGS, op: SETTINGS_VIEW, sec: section.id, ...scopeOf(scope) }), {
        variant: 'ghost',
        hoverTip: `打开「${section.title}」设置`,
      }),
    ],
    { padding: '6px 10px 6px 10px', margin: '0px 0px 4px 0px' },
  );
}

/**
 * @param {object} input
 * @param {Record<string, any>} input.config The live configuration.
 * @param {object} [input.scope]
 * @param {string} [input.open] The section to show expanded; the first one when absent.
 * @param {string} [input.note] The outcome of the last change.
 * @param {'success'|'info'|'warn'|'error'} [input.noteTone]
 */
export function settingsCard({ config = {}, scope, open, note, noteTone }: any = {}) {
  const expanded = SETTING_SECTIONS.some((section) => section.id === open) ? open : SETTING_SECTIONS[0].id;
  const subtitle = '改完立即生效，不需要重启，也不需要编辑配置文件';
  // `lightCard`, not `themedCard`: the themed shell wraps everything in one root container, and the
  // text forms below must be direct children of `body`.
  return lightCard(
    [
      autoRow([pill('SETTINGS', 'sc_blue')], [menuBackChip(scope), panelCloseChip(scope)]),
      md(`**${ink('设置')}**`, { size: 'heading' }),
      md(muted(subtitle), { size: 'notation', margin: '-4px 0px 4px 0px' }),
      ...(note ? [noteLine(note, noteColor(noteTone))] : []),
      ...SETTING_SECTIONS.flatMap((section) =>
        section.id === expanded ? sectionPanel(section, config, scope, true) : [foldedSection(section, scope)],
      ),
    ],
    { padding: '12px 14px 12px 14px', summary: `设置 · ${subtitle}` },
  );
}
