/**
 * Theme tokens — the one custom colour table every runtime card injects.
 *
 * Ported verbatim from `agent-runtime-be`'s `feishu/cards/theme/tokens.ts`, which is the
 * bottom of that package's card layering: it imports nothing.
 *
 * Why a custom table at all: Feishu's fixed colour steps (`grey-100` and friends) do **not**
 * change in dark mode, so a card built on them is unreadable for half the users. Registering
 * light/dark pairs under `config.style.color` and referencing them as `sc_*` is what makes one
 * card readable in both. `cus-0` is the neutral content fill the runtime uses for body text
 * surfaces.
 *
 * Semantics, as used across every card: green = ok/enabled, blue = in progress,
 * yellow = waiting/needs confirmation, red = failed, purple = neutral emphasis.
 *
 * @module src/channels/feishu/cards/design/tokens
 */

/** Light/dark pair for one registered colour name. */
const c = (light, dark) => ({ light_mode: light, dark_mode: dark });

/** The semantic token palette. */
const SC_COLORS = {
  sc_canvas: c('rgba(255,255,255,1)', 'rgba(30,31,34,1)'),
  sc_panel: c('rgba(246,247,250,1)', 'rgba(41,42,46,1)'),
  sc_border: c('rgba(31,35,41,0.10)', 'rgba(255,255,255,0.12)'),
  sc_ink: c('rgba(31,35,41,1)', 'rgba(235,236,240,1)'),
  sc_muted: c('rgba(100,106,115,1)', 'rgba(170,175,184,1)'),
  sc_faint: c('rgba(143,149,158,1)', 'rgba(125,130,140,1)'),
  sc_green: c('rgba(224,244,186,1)', 'rgba(72,104,28,1)'),
  sc_blue: c('rgba(217,229,255,1)', 'rgba(46,72,128,1)'),
  sc_red: c('rgba(255,224,224,1)', 'rgba(128,48,48,1)'),
  sc_yellow: c('rgba(255,241,190,1)', 'rgba(120,96,24,1)'),
  sc_purple: c('rgba(230,224,255,1)', 'rgba(78,64,128,1)'),
  sc_orange: c('rgba(255,232,214,1)', 'rgba(124,66,28,1)'),
  sc_green_ink: c('rgba(44,120,32,1)', 'rgba(190,240,120,1)'),
  sc_blue_ink: c('rgba(36,86,196,1)', 'rgba(150,180,255,1)'),
  sc_red_ink: c('rgba(200,50,50,1)', 'rgba(255,140,140,1)'),
  sc_yellow_ink: c('rgba(160,110,0,1)', 'rgba(255,214,102,1)'),
  sc_purple_ink: c('rgba(96,72,200,1)', 'rgba(190,176,255,1)'),
  sc_orange_ink: c('rgba(194,80,18,1)', 'rgba(255,176,120,1)'),
  sc_button: c('rgba(31,35,41,1)', 'rgba(235,236,240,1)'),
  sc_button_text: c('rgba(255,255,255,1)', 'rgba(31,35,41,1)'),
};

/** Neutral content fill; kept as a named alias because the runtime spells it `cus-0`. */
export const COLOR_FILL = 'cus-0';

/**
 * The exact table injected into every outgoing card. One palette, no exceptions: an element
 * that references a colour outside this table renders unstyled, and a card that injects a
 * different subset breaks the moment an embedded component references a token it omitted.
 */
export const CARD_STYLE_COLORS = {
  [COLOR_FILL]: c('rgba(31,35,41,0.08)', 'rgba(255,255,255,0.10)'),
  ...SC_COLORS,
};

/**
 * The width every card asks its client for.
 *
 * `fill` lets a card use the width the client is willing to give it instead of the default narrow
 * column — which is what stops a wide desktop window from rendering the card as a slim strip with
 * empty space down the side.
 *
 * **It is a request, not a measurement.** The client decides what `fill` means, and the mobile
 * client stays narrower than the desktop one by design, so a row that fits on one line at the desk
 * can still wrap on a phone. Nothing here can read the rendered width back, so the layout code must
 * keep budgeting columns rather than assuming the card got wider.
 *
 * It is a **card-level** setting, which is why it is restated on every `card.settings` write: that
 * call replaces the card's whole `config` rather than merging into it, so omitting it would drop the
 * card back to the default column mid-turn. See `CardKitClient.updateSettings`, which enforces it.
 */
export const CARD_WIDTH_MODE = 'fill';

/**
 * The readable textual shade of each semantic colour.
 *
 * The palette's `sc_green` and friends are fills — correct behind text, too pale as text. Every run of
 * coloured **text** therefore uses the `_ink` variant, which is what keeps a green tick legible on both
 * the light and the dark card background.
 */
const INK_OF = {
  sc_green: 'sc_green_ink',
  sc_blue: 'sc_blue_ink',
  sc_red: 'sc_red_ink',
  sc_yellow: 'sc_yellow_ink',
  sc_purple: 'sc_purple_ink',
  sc_orange: 'sc_orange_ink',
};

/** The ink shade for a semantic colour, or the colour itself when it has no ink variant. */
export const inkOf = (color) => INK_OF[color] ?? color;

/** Cross-platform responsive text size tokens for Feishu Card 2.0 `config.style.text_size`. */
export const CARD_STYLE_TEXT_SIZE = {
  cus_title: { default: 'heading', pc: 'heading', mobile: 'normal' },
  cus_caption: { default: 'notation', pc: 'notation', mobile: 'notation' },
};
