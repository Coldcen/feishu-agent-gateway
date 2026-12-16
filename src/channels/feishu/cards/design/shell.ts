/**
 * The card shells — the three whole-card shapes every card in this channel uses.
 *
 * Ported from `agent-runtime-be`'s `feishu/cards/theme/shell.ts`. The visual identity of the
 * runtime's cards comes from here, and three details are what produce it:
 *
 *  - **No root `header`.** Feishu's native card header is a coloured band with a title, which
 *    cannot carry a pill row, a status tag, or a clickable title. The runtime instead renders its
 *    own header block inside the body: pill row → title (+ tag) → grey subtitle.
 *  - **`body.padding` is zero and the padding lives on one root container.** Every card therefore
 *    looks identical regardless of what its body contains.
 *  - **`config.style.color` carries the whole palette.** A card that injects a subset renders the
 *    elements whose tokens it omitted without colour.
 *
 * @module src/channels/feishu/cards/design/shell
 */

import { CARD_STYLE_COLORS, CARD_STYLE_TEXT_SIZE, CARD_WIDTH_MODE } from './tokens.js';
import { autoRow, faint, ink, md, muted, pill, vendorImg } from './primitives.js';

/** Card `summary` is what a chat list shows; Feishu truncates past this anyway. */
const SUMMARY_MAX_CHARS = 60;

/** Build the shared `config` block. */
function cardConfig(options: any = {}) {
  const summary = options.summary ? String(options.summary).slice(0, SUMMARY_MAX_CHARS) : '';
  return {
    update_multi: true,
    // Every card in this channel asks for the widest column the client will give it; see
    // `CARD_WIDTH_MODE`. It lives here because this is the one `config` every shell shares, so a
    // card cannot be built without it.
    width_mode: CARD_WIDTH_MODE,
    style: { color: CARD_STYLE_COLORS, text_size: CARD_STYLE_TEXT_SIZE },
    ...(summary ? { summary: { content: summary } } : {}),
    ...(options.streaming ? { ...options.streamingConfig } : {}),
  };
}

/**
 * The title line, made clickable when the shell asks for it.
 *
 * A clickable title is still a title: it is wrapped in a transparent, borderless container and
 * gets a faint `▾` at the end, so it reads as "this opens something" rather than as a button.
 */
function titleElement(shell) {
  const content = md(`**${ink(shell.title ?? '')}**${shell.titleAction ? `  ${faint('▾')}` : ''}`, {
    size: 'heading',
  });
  if (!shell.titleAction) return content;
  return {
    tag: 'interactive_container',
    width: 'auto',
    height: 'auto',
    corner_radius: '6px',
    has_border: false,
    background_style: 'sc_canvas',
    padding: '0px 0px 0px 0px',
    ...(shell.titleAction.hoverTip
      ? { hover_tips: { tag: 'plain_text', content: shell.titleAction.hoverTip } }
      : {}),
    behaviors: shell.titleAction.behaviors,
    elements: [content],
  };
}

/**
 * The minimal themed card: one root shell, caller supplies every element.
 *
 * @param {object[]} elements
 * @param {object} [options]
 * @param {string} [options.padding] Root padding; defaults to the runtime's standard inset.
 * @param {string} [options.spacing] Vertical gap between root children.
 * @param {string} [options.summary] Chat-list preview text.
 */
export function themedRoot(elements, options: any = {}) {
  const root = {
    tag: 'interactive_container',
    width: 'fill',
    height: 'auto',
    corner_radius: '0px',
    has_border: false,
    background_style: 'sc_canvas',
    padding: options.padding ?? '12px 14px 12px 14px',
    direction: 'vertical',
    vertical_spacing: options.spacing ?? '6px',
    behaviors: [],
    elements,
  };
  return {
    schema: '2.0',
    config: cardConfig(options),
    body: { padding: '0px 0px 0px 0px', elements: [root] },
  };
}

/**
 * The full themed card: pill row → optional title (+ status tag) → subtitle → body.
 *
 * @param {object} shell
 * @param {{text: string, color: string}} shell.pill
 * @param {object[]} [shell.pillActions] Chips on the right of the pill row.
 * @param {string} [shell.title]
 * @param {{text: string, color: string}} [shell.titleTag]
 * @param {string} [shell.titleIcon] An `img_key` shown before the title (the model's vendor).
 * @param {{behaviors: object[], hoverTip?: string}} [shell.titleAction]
 * @param {string} shell.subtitle
 * @param {object[]} shell.elements
 * @param {string} [shell.padding] The body padding, for a card that needs more room than the default.
 * @param {string} [shell.spacing] The body's vertical spacing.
 */
export function themedCard(shell) {
  const hasTitle = Boolean(shell.title);
  return themedRoot(
    [
      autoRow([pill(shell.pill.text, shell.pill.color)], shell.pillActions ?? []),
      ...(hasTitle
        ? [
            shell.titleTag || shell.titleIcon
              ? autoRow(
                  [vendorImg(shell.titleIcon, '20px 20px'), titleElement(shell)].filter(Boolean),
                  shell.titleTag ? [pill(shell.titleTag.text, shell.titleTag.color)] : [],
                )
              : titleElement(shell),
          ]
        : []),
      md(muted(shell.subtitle), {
        size: hasTitle ? 'notation' : 'normal',
        margin: hasTitle ? '-4px 0px 4px 0px' : '0px 0px 4px 0px',
      }),
      ...shell.elements,
    ],
    {
      padding: shell.padding,
      spacing: shell.spacing,
      summary: [shell.title, shell.subtitle].filter(Boolean).join(' · '),
    },
  );
}

/**
 * The "light" shell: elements sit directly in `body`, with no wrapping container.
 *
 * Required rather than stylistic for the human-in-the-loop cards: those are later updated by
 * `element_id`, and an element nested inside a container is harder to address. The colour table is
 * still injected so embedded `sc_*` references resolve.
 */
export function lightCard(elements, options: any = {}) {
  return {
    schema: '2.0',
    config: cardConfig(options),
    body: {
      padding: options.padding ?? '10px 14px 10px 14px',
      vertical_spacing: options.spacing ?? '6px',
      elements,
    },
  };
}

