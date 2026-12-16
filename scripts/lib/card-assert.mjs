/**
 * Shared card assertions for the suites under `scripts/`.
 *
 * Card JSON is validated by Feishu lazily — a card that nests containers too deep, names an
 * `element_id` it will not accept, or references a colour its own `config.style.color` does not
 * define is accepted by the API and then renders wrong (or not at all) in someone's chat. None of
 * that produces an exception anywhere, so it has to be asserted structurally instead.
 *
 * @module scripts/lib/card-assert
 */

import assert from 'node:assert/strict';

/** Tags Feishu counts toward its nesting limit. */
const CONTAINER_TAGS = new Set([
  'interactive_container',
  'column_set',
  'column',
  'form',
  'collapsible_panel',
]);

/** `element_id` must start with a letter and stay within 20 characters. */
const ELEMENT_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,19}$/;

/** Feishu refuses a card nested deeper than this. */
const MAX_DEPTH = 5;

/**
 * Colour names Feishu understands natively.
 *
 * `<font color='grey'>` and `<text_tag color='red'>` take Feishu's own palette, which is *not* the
 * card's registered `config.style.color` table — so a reference to one of these is not a missing
 * token. Anything outside this set that is also unregistered is the bug this check looks for.
 */
const FEISHU_NAMED_COLORS = new Set([
  'grey',
  'gray',
  'red',
  'green',
  'blue',
  'yellow',
  'orange',
  'purple',
  'neutral',
  'primary',
  'danger',
  'wathet',
  'turquoise',
  'lime',
  'carmine',
  'violet',
  'indigo',
  'default',
]);

/** Undo the backslash escaping `plain()` applies, so an assertion can state the visible text. */
export const unescape = (text) => String(text).replace(/\\([\\`*_{}[\]()#+\-.!|>])/g, '$1');

/** Walk every element of a card body, reporting each with its container depth. */
export function walkElements(elements, visit, depth = 0) {
  for (const element of elements ?? []) {
    visit(element, depth);
    walkElements(element.elements, visit, depth + 1);
    for (const column of element.columns ?? []) walkElements(column.elements, visit, depth + 1);
  }
}

/**
 * The ids of a card's **top-level** elements, in order.
 *
 * Top level, not every id: the question these assertions ask is "what blocks does the card show,
 * and in what order", and a recursive walk would answer it with the status bar's own internals.
 */
export function elementIds(card) {
  const roots = card.body.elements[0]?.tag === 'interactive_container'
    ? card.body.elements[0].elements
    : card.body.elements;
  return (roots ?? []).map((element) => element.element_id);
}

/** Every callback value reachable from a card. */
export function actionValues(card) {
  const values = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (Array.isArray(node.behaviors)) {
      for (const behavior of node.behaviors) if (behavior?.value) values.push(behavior.value);
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(card.body);
  return values;
}

/**
 * The visible text of a card.
 *
 * Assertions run against this rather than against `JSON.stringify(card)`: the serialized form of a
 * path or an id is an artifact of two layers of escaping, so a test that has to count backslashes
 * proves nothing about what a reader sees.
 */
export function extractText(card) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node.content === 'string') out.push(node.content);
    if (typeof node.text === 'string') out.push(node.text);
    if (node.text && typeof node.text === 'object' && typeof node.text.content === 'string') {
      out.push(node.text.content);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'content' || key === 'text') continue;
      visit(value);
    }
  };
  visit(card.body);
  return out
    .join('\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>])/g, '$1');
}

/**
 * The header element's rows, in card order, as their raw markdown strings.
 *
 * The header is one element with two nested rows (identity, then the environment's columns), so a
 * test that wants "what the header says" cannot read a single `content` field any more.
 */
export function headerLines(element) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.tag === 'markdown' && typeof node.content === 'string') out.push(node.content);
    for (const value of Object.values(node)) visit(value);
  };
  visit(element);
  return out;
}

/** The header's inline glyphs, as `{ img_key, size }` pairs — the only sanctioned way to size an image. */
export function headerGlyphs(element) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.tag === 'img') out.push({ img_key: node.img_key, size: node.size });
    for (const value of Object.values(node)) visit(value);
  };
  visit(element);
  return out;
}

/**
 * Assert every structural rule Feishu enforces at render time.
 *
 * @param {object} card
 * @param {string} label Used in the failure message.
 * @param {{allowPalette?: string[]}} [options] Extra colour names a card may legitimately reference
 *   without declaring them (for example Feishu's own `text_tag` colours).
 */
export function assertCardIsLegal(card, label, options = {}) {
  assert.equal(card.schema, '2.0', `${label}: CardKit 2.0 schema`);
  assert.ok(card.config?.style?.color, `${label}: the palette must be injected`);

  const declared = new Set(Object.keys(card.config.style.color));
  for (const extra of options.allowPalette ?? []) declared.add(extra);

  const referenced = new Set();
  const seen = new Map();

  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(collect);
    for (const [key, value] of Object.entries(node)) {
      if (
        (key === 'background_style' || key === 'border_color') &&
        typeof value === 'string' &&
        !value.startsWith('rgb')
      ) {
        referenced.add(value);
      }
      if (key === 'content' && typeof value === 'string' && !value.includes('<text_tag')) {
        for (const match of value.matchAll(/color='([^']+)'/g)) referenced.add(match[1]);
      }
      collect(value);
    }
  };
  collect(card.body);

  let maxDepth = 0;
  walkElements(card.body.elements, (element, depth) => {
    // Feishu refuses the whole card (200621 「not supported tag: form」) for a form that is not a
    // direct child of `body`: inside a panel, a container, or the themed shell's root.
    if (element.tag === 'form') assert.equal(depth, 0, `${label}: a form must sit directly in body, not ${depth} levels down`);
    if (CONTAINER_TAGS.has(element.tag)) maxDepth = Math.max(maxDepth, depth + 1);
    if (element.element_id) {
      assert.ok(
        ELEMENT_ID_RE.test(element.element_id),
        `${label}: element_id "${element.element_id}" is not Feishu-legal`,
      );
      assert.ok(
        !seen.has(element.element_id),
        `${label}: duplicate element_id "${element.element_id}"`,
      );
      seen.set(element.element_id, true);
    }
  });

  assert.ok(maxDepth <= MAX_DEPTH, `${label}: container nesting ${maxDepth} exceeds Feishu's ${MAX_DEPTH}`);
  for (const color of referenced) {
    assert.ok(
      declared.has(color) || FEISHU_NAMED_COLORS.has(color),
      `${label}: references undeclared colour "${color}"`,
    );
  }
}

/**
 * The visible text of a card, under the name the command suite uses.
 *
 * Kept as an alias so the two suites can share one implementation without either reading as if it
 * imported the other's vocabulary.
 */
export const cardText = extractText;

/** Every callback value reachable from a card, under the command suite's name. */
export const collectValues = actionValues;

