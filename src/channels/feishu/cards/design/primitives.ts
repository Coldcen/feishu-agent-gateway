/**
 * Theme primitives — the atoms every card in this channel is built from.
 *
 * A faithful port of `agent-runtime-be`'s `feishu/cards/theme/primitives.ts`. Two properties are
 * load-bearing and must not be "simplified":
 *
 *  - **Text is coloured with `<font color='sc_*'>` runs inside markdown.** Feishu's markdown
 *    renderer understands those, and the colours come from `CARD_STYLE_COLORS`, which is why
 *    every card injects the whole palette.
 *  - **Containers do not nest past five levels** (`interactive_container`, `column_set`, `column`,
 *    `form`, `collapsible_panel`). Feishu rejects the card past that, so {@link panelRow} puts
 *    chips directly into columns instead of wrapping a {@link chipRow} — the one place where a
 *    fluent-looking refactor breaks the card.
 *
 * @module src/channels/feishu/cards/design/primitives
 */

import { inkOf } from './tokens.js';

import { headUnits } from '../../../../shared/text.js';
// ── text colouring ─────────────────────────────────────────────────────────────────

/** Body text colour. */
export const ink = (text) => `<font color='sc_ink'>${text}</font>`;
/** Secondary text colour. */
export const muted = (text) => `<font color='sc_muted'>${text}</font>`;
/** Tertiary text colour. */
export const faint = (text) => `<font color='sc_faint'>${text}</font>`;

/**
 * Semantic text colour, always the deep `_ink` shade.
 *
 * A tinted fill (`sc_green`) is a pale colour; using it for text on a pale panel is unreadable,
 * so the `_ink` counterpart exists and this helper is the only way to reach it.
 */
export const tone = (color, text) => `<font color='${inkOf(color)}'>${text}</font>`;

/**
 * A markdown element.
 *
 * `text_align` is always emitted (Feishu defaults it, but an explicit value keeps two builds
 * byte-identical); `text_size` and `margin` only when asked for.
 */
export function md(content, options: any = {}) {
  return {
    tag: 'markdown',
    content,
    text_align: options.align ?? 'left',
    ...(options.size ? { text_size: options.size } : {}),
    ...(options.margin ? { margin: options.margin } : {}),
    ...(options.icon ? { icon: options.icon } : {}),
  };
}

// ── shapes ─────────────────────────────────────────────────────────────────────────

/**
 * Fills Feishu rejects as `background_style` on `interactive_container` (code 230099).
 * `sc_orange` is fine as text ink; painting a container with it fails the whole card update.
 */
const PILL_FILL = { sc_orange: 'sc_yellow' };

/**
 * A rounded semantic capsule.
 *
 * Wrapped in a `column` by {@link pillLine}/{@link autoRow} so it never stretches to the full
 * card width — without that a `width: auto` container inside a vertical stack still fills.
 */

export function pill(text, color, size = 'notation') {
  const fill = PILL_FILL[color] ?? color;
  return {
    tag: 'interactive_container',
    width: 'auto',
    height: 'auto',
    corner_radius: '999px',
    has_border: false,
    background_style: fill,
    padding: '2px 8px 2px 8px',
    horizontal_align: 'center',
    behaviors: [],
    elements: [md(`**${tone(color, text)}**`, { size, align: 'center' })],
  };
}

/**
 * A model vendor's icon, or nothing when its upload has not resolved. Transparent, because the PNG
 * carries alpha and a white tile is a bright square on every dark-mode card.
 */
export function vendorImg(key, size = '16px 16px') {
  if (!key) return undefined;
  return { tag: 'img', img_key: key, preview: false, transparent: true, scale_type: 'crop_center', size };
}

/** Left group, an elastic spacer, then an optional right group. */
export function autoRow(left, right: any = []) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '6px',
    vertical_align: 'center',
    columns: [
      ...left.map((element) => ({
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [element],
      })),
      { tag: 'column', width: 'weighted', weight: 1, elements: [] },
      ...right.map((element) => ({
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [element],
      })),
    ],
  };
}

/** A capsule with inline text hugging it — the first line of a small card. */
export function pillLine(pillText, color, textElement, actions: any = []) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    vertical_align: 'center',
    columns: [
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [pill(pillText, color)] },
      { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [textElement] },
      ...actions.map((element) => ({
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [element],
      })),
    ],
  };
}

/** A row of chips. `flow` lets a narrow client wrap the row instead of compressing it. */
export function chipRow(chips, margin?, flexMode = 'none') {
  return {
    tag: 'column_set',
    flex_mode: flexMode,
    horizontal_spacing: '6px',
    horizontal_align: 'left',
    ...(margin ? { margin } : {}),
    columns: chips.map((chip) => ({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [chip],
    })),
  };
}

// ── buttons ────────────────────────────────────────────────────────────────────────

/**
 * The button label for a variant.
 *
 * Feishu markdown does not nest `<font>`, so each variant produces one flat run. `styled` callers
 * pass a label that already carries its own runs and bypass this entirely.
 */
function buttonLabel(label, variant) {
  if (variant === 'primary') return `**<font color='sc_button_text'>${label}</font>**`;
  if (variant === 'danger') return tone('sc_red', label);
  if (variant === 'ghost') return muted(label);
  return ink(label);
}

/**
 * A themed chip.
 *
 * `behaviors` carries the callback value — the only place an action's identity lives, because
 * Feishu echoes it back verbatim as `CardActionEvent.action.value`.
 *
 * @param {string} label
 * @param {object[]} behaviors
 * @param {object} [options]
 * @param {'primary'|'secondary'|'danger'|'ghost'} [options.variant]
 * @param {{title: string, text: string}} [options.confirm] Native second confirmation dialog.
 * @param {string} [options.hoverTip]
 * @param {'auto'|'fill'} [options.width]
 * @param {string} [options.padding]
 * @param {boolean} [options.styled] `label` already carries its own `<font>` runs.
 */
export function themeButton(label, behaviors, options: any = {}) {
  const variant = options.variant ?? 'secondary';
  const ghost = variant === 'ghost';
  return {
    tag: 'interactive_container',
    width: options.width ?? 'auto',
    height: 'auto',
    corner_radius: '999px',
    has_border: variant === 'secondary' || variant === 'danger',
    ...(variant === 'secondary' ? { border_color: 'sc_border' } : {}),
    ...(variant === 'danger' ? { border_color: 'sc_red_ink' } : {}),
    background_style: variant === 'primary' ? 'sc_button' : 'sc_canvas',
    // Every chip is the same height; ghost only drops the border and tightens the sides.
    padding: options.padding ?? (ghost ? '3px 6px 3px 6px' : '3px 10px 3px 10px'),
    horizontal_align: 'center',
    ...(options.hoverTip ? { hover_tips: { tag: 'plain_text', content: options.hoverTip } } : {}),
    ...(options.confirm
      ? {
          confirm: {
            title: { tag: 'plain_text', content: options.confirm.title },
            text: { tag: 'plain_text', content: options.confirm.text },
          },
        }
      : {}),
    behaviors,
    elements: [md(options.styled ? label : buttonLabel(label, variant), { size: 'notation', align: 'center' })],
  };
}


/** A callback chip. */
export function callbackChip(label, value, options: any = {}) {
  return themeButton(label, [{ type: 'callback', value }], options);
}

/**
 * Estimated rendered width in px of a chip label at `notation` size, for a fixed-px column.
 *
 * Feishu compresses an `auto` column and wraps its text rather than flowing the column to the
 * next row, so a wrapping tab bar has to size its columns itself. Bias high: a slightly too wide
 * column wraps early, a too narrow one breaks a label mid-word.
 */
export function estimateChipWidth(label, options: any = {}) {
  let text = 0;
  for (const ch of String(label)) {
    if (/\p{Extended_Pictographic}/u.test(ch)) text += 14;
    else if (/\p{Variation_Selector}|\u200D/u.test(ch)) continue; // emoji modifiers take no width
    else if (/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch)) text += 12.5;
    else if (/[A-Z0-9]/.test(ch)) text += 8;
    else if (ch === ' ') text += 4;
    else text += 7;
  }
  if (options.bold) text *= 1.06;
  return Math.ceil(text + (options.padding ?? 20) + 2 + 6);
}

// ── boxes ──────────────────────────────────────────────────────────────────────────

/** A Feishu rich-text tag. */
export const textTag = (content, color = 'neutral') => `<text_tag color='${color}'>${content}</text_tag>`;

/** A tinted or neutral content box. A semantic `border`/`fill` names a palette colour. */
export function panel(elements, options: any = {}) {
  return {
    tag: 'interactive_container',
    width: 'fill',
    height: 'auto',
    corner_radius: '10px',
    has_border: !!options.border,
    ...(options.border ? { border_color: inkOf(options.border) } : {}),
    background_style: options.fill ?? 'sc_panel',
    padding: options.padding ?? '8px 12px 8px 12px',
    direction: 'vertical',
    vertical_spacing: options.spacing ?? '2px',
    ...(options.margin ? { margin: options.margin } : {}),
    behaviors: [],
    elements,
  };
}

/**
 * A panel whose content sits left of a chip group — "one list entry".
 *
 * With no chips this is a plain panel; the column_set is skipped rather than emitted empty. With
 * chips each one becomes its own column, which is what keeps the nesting at four instead of
 * five (a `chipRow` inside a panel column would be the fifth and Feishu would reject the card).
 */
export function panelRow(body, chips, options: any = {}) {
  // An optional leading picture — a vendor badge, an avatar. Kept out of `body` so the text column
  // stays the weighted one and a long model name still has room to wrap.
  const leading = options.icon
    ? [
        {
          tag: 'column',
          width: 'auto',
          vertical_align: 'top',
          padding: '2px 0px 0px 0px',
          elements: [options.icon],
        },
      ]
    : [];
  if (!chips || chips.length === 0) {
    if (leading.length === 0) return panel(body, options);
    return panel(
      [
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '8px',
          vertical_align: 'top',
          columns: [...leading, { tag: 'column', width: 'weighted', weight: 1, vertical_spacing: '2px', elements: body }],
        },
      ],
      options,
    );
  }
  return panel(
    [
      {
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '6px',
        vertical_align: 'center',
        columns: [
          ...leading,
          { tag: 'column', width: 'weighted', weight: 1, vertical_spacing: '2px', elements: body },
          ...chips.map((chip) => ({
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [chip],
          })),
        ],
      },
    ],
    options,
  );
}


/**
 * The colour a note tone means.
 *
 * Three states, because two would have to lie about one of them: `error` is red, `warning` is yellow,
 * anything else is the green of a thing that worked. Cards that mapped only `error` and fell through
 * to green rendered 「没有找到「x」」 with a ✓.
 *
 * @param {'success'|'warning'|'error'|undefined} tone
 */
export const noteColor = (tone) =>
  tone === 'error' ? 'sc_red' : tone === 'warning' ? 'sc_yellow' : tone === 'info' ? 'sc_blue' : 'sc_green';

/**
 * The action-feedback band.
 *
 * A tinted strip with a `✓`/`!` marker, used after a button changes something so the result is
 * visible without reading the whole card again. The negative top margin pulls it up under the
 * pill row, which is what makes a replaced card read as "that click just landed".
 */
export function noteLine(text, color = 'sc_green') {
  const mark = color === 'sc_green' ? '✓' : '!';
  return panel([md(tone(color, `${mark} ${plain(text, 100)}`), { size: 'notation' })], {
    fill: color,
    padding: '5px 10px 5px 10px',
    margin: '-2px 0px 2px 0px',
  });
}

/** The standard greyed-out last line. */
export function footnote(text) {
  return md(faint(text), { size: 'notation', margin: '6px 0px 0px 0px' });
}

/** A left-aligned, centred placeholder that keeps two sides of a row balanced. */
export function spacerDiv() {
  return { tag: 'div', text: { tag: 'plain_text', content: ' ' } };
}

// ── text safety ────────────────────────────────────────────────────────────────────

/**
 * Characters that change how a string renders **wherever they appear**.
 *
 * Deliberately narrow. `.` and `-` are not here, and neither is the "only special at the start of a
 * line" set (`#`, `+`, `>`, `1.`) — escaping those turned `README.md` into a literal `README\.md` and
 * `lib/cards/stream.js` into `stream\.js` on the card, and would turn a summary like `1.2KB` into
 * `\1.2KB`. A control character escaped in the wrong place is worse than one left alone: it is
 * visible, and it is wrong exactly where the reader is looking.
 *
 * Escaping a *value* also cannot know where that value will land in the finished line, so a rule that
 * depends on position is not something this function can apply correctly. What is left is the set that
 * means the same thing anywhere — enough to stop a filename with an underscore from becoming italics,
 * without ever putting a stray backslash in front of a path.
 */
const INLINE_SPECIALS = /([\\`*_{}[\]()~|])/g;

/** Escape the markdown characters that change rendering anywhere in a line. */
export const escapeMarkdown = (text) => String(text ?? '').replace(INLINE_SPECIALS, '\\$1');

/** Collapse whitespace and truncate with an ellipsis, without escaping. */
export function truncatePlainText(text, maxChars) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  return normalized.length > maxChars ? `${headUnits(normalized, maxChars - 1)}…` : normalized;
}

/**
 * Strip decorations a plain-text surface would show literally: a redundant whole-string `**…**`
 * and inline `**bold**`.
 */
export function stripMarkdownDecorations(text) {
  let out = String(text ?? '')
    .replace(/\r/g, '')
    .replace(/\\([`*_{}[\]()#+\-.!|>])/g, '$1')
    .trim();
  if (out.startsWith('**') && out.endsWith('**') && out.length > 4) out = out.slice(2, -2).trim();
  return out.replace(/\*\*([^*\n]+)\*\*/g, '$1').trim();
}

/**
 * Make a dynamic value safe to place in a markdown element: collapse whitespace, truncate, then
 * escape. Every user-controlled string on a card goes through here.
 */
export function plain(text, max = 80) {
  const normalized = stripMarkdownDecorations(text ?? '').replace(/\s+/g, ' ').trim();
  return escapeMarkdown(normalized.length > max ? `${headUnits(normalized, max - 1)}…` : normalized);
}

/**
 * A lighter escape for prose, keeping markdown punctuation readable.
 *
 * Used where the text is authored (help entries, confirmation bodies) rather than user-supplied;
 * `plain` would turn every hyphen into `\-`, which looks like a bug in a sentence.
 */
export const escapeInline = (text) => String(text ?? '').replace(/[*_`]/g, '\\$&');

/**
 * {@link escapeInline} for a value someone else named — a session title, a group or workspace name.
 *
 * Keeps prose punctuation readable like `escapeInline`, and also escapes the brackets: a title
 * written as `[点我](https://…)` must not turn into a link on a card, and a `]` inside a link label
 * must not close it early.
 */
export const escapeValue = (text) => String(text ?? '').replace(/[*_`[\]()]/g, '\\$&');

/** Per-line `<font>` colouring — a `<font>` run does not span a newline. */
export function mutedLines(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => (line.trim() ? muted(escapeInline(line)) : ''))
    .join('\n');
}

/** A ten-cell bar: `▰▰▰▱▱▱▱▱▱▱`. */
export function progressBar(ratio, color) {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.max(0, Math.min(10, Math.round(clamped * 10)));
  return `${filled ? tone(color, '▰'.repeat(filled)) : ''}${faint('▱'.repeat(10 - filled))}`;
}

/** A single-line user preview, safe for a card. */
export const preview = (text, max = 24) => plain(text, max);
