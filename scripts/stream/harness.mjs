#!/usr/bin/env node
/**
 * Streaming-reply suite: the card a turn produces, and the interaction layer on top of it.
 *
 * Three things are checked here, and all three fail silently in production:
 *
 *  1. **Structure.** Feishu validates a card lazily — a container nested past five levels, a
 *     malformed `element_id`, or a colour the card's own palette does not define is accepted by the
 *     API and then renders wrongly in someone's chat. Nothing throws, so "did it send" cannot catch
 *     it.
 *  2. **Element addressing.** The card is driven element by element, so every part that changes must
 *     exist from the first frame with a stable id. An id that only appears later means every update
 *     before that silently does nothing.
 *  3. **The interaction layer.** The stop button, the like/dislike/copy/retry bar, the panel toggle
 *     and the retry itself — the parts a reader actually touches.
 *
 * The delivery path runs against a recording CardKit client, so sequence monotonicity, update
 * ordering and failure containment are asserted rather than assumed.
 *
 * Run: node scripts/stream.mjs
 */

export { default as assert } from 'node:assert/strict';

export const { actionValues, assertCardIsLegal, elementIds, extractText, unescape, walkElements } =
  await import('../lib/card-assert.mjs');

/** The header element's rows, in card order — a column layout has no single `content` field. */
export const headerLines = (element) => {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.tag === 'markdown' && typeof node.content === 'string') out.push(node.content);
    for (const value of Object.values(node)) visit(value);
  };
  visit(element);
  return out;
};
export const { homedir, tmpdir } = await import('node:os');
export const { join } = await import('node:path');
export const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs');
export const panel = await import('../../dist/channels/feishu/cards/process/index.js');
export const worklog = await import('../../dist/channels/feishu/cards/process/worklog.js');
export const codeblock = await import('../../dist/channels/feishu/cards/process/codeblock.js');
export const recovery = await import('../../dist/channels/feishu/cards/stream/recovery.js');
export const context = await import('../../dist/channels/feishu/cards/stream/context.js');
export const stream = await import('../../dist/channels/feishu/cards/stream/index.js');
export const { CARD_STYLE_COLORS } = await import('../../dist/channels/feishu/cards/design/tokens.js');
export const { readAction, ACTION_STOP } = await import('../../dist/channels/feishu/cards/design/actions.js');
export const { ReplyManager } = await import('../../dist/channels/feishu/bridge/reply/index.js');
export const { CardActionRouter } = await import('../../dist/channels/feishu/bridge/actions.js');
export const { resolveConfig } = await import('../../dist/shared/config.js');

export { finish, test } from '../lib/runner.mjs';


export const quietLog = { info() {}, warn() {}, error() {}, debug() {}, scope() { return this; }, setLevel() {} };

// ── fakes ──────────────────────────────────────────────────────────────────────────

/**
 * A CardKit client that records calls *and applies them* to a simulated card.
 *
 * Applying them is what makes the assertions meaningful: this card is grown element by element, so
 * "did the answer reach the reader" is a question about the card's current JSON, not about which
 * calls were made.
 */
export class RecordingCardKit {
  constructor() {
    this.created = [];
    this.sent = [];
    this.batchCalls = [];
    this.fullUpdates = [];
    this.settings = [];
    this.paceCalls = [];
    this.settles = [];
    this.callLog = [];
    this.concurrent = 0;
    this.maxConcurrent = 0;
    this.delayMs = 0;
    this.answerFrames = [];
    /** Every write through `cardElement.content` — the typewriter endpoint. */
    this.elementWrites = [];
    /** Every single-element delete (`cardElement.delete`), which is never sent as a batch action. */
    this.deleted = [];
    this.cards = new Map();
    this.ready = true;
    this.fail = {};
  }

  async createEntity(card) {
    if (this.fail.create) throw new Error('create refused');
    const cardId = `card_${this.created.length + 1}`;
    // Record a *snapshot*: the live copy is mutated by every later action, so a test asking "what
    // did the card open as" would otherwise be handed the card's final shape.
    this.created.push(structuredClone(card));
    this.cards.set(cardId, card);
    return cardId;
  }

  async sendByReference(chatId, cardId, options) {
    if (this.fail.send) throw new Error('send refused');
    const messageId = `om_${this.sent.length + 1}`;
    this.sent.push({ chatId, cardId, options, messageId });
    return messageId;
  }

  async open(card, chatId, options) {
    const cardId = await this.createEntity(card);
    const messageId = await this.sendByReference(chatId, cardId, options);
    return { cardId, messageId };
  }

  /** Follow a CardKit action through to the simulated card, the way Feishu would. */
  apply(card, action) {
    const params = action.params ?? {};
    if (action.action === 'add_elements') {
      const incoming = params.elements ?? [];
      if (incoming.length === 0) return;
      const parent = elementList(card, params.target_element_id);
      const target = parent ? parent.list.indexOf(parent.element) : -1;
      if (params.type === 'append' || target < 0) {
        card.body.elements.push(...incoming);
        return;
      }
      const list = parent.list;
      const at = params.type === 'insert_before' ? target : target + 1;
      list.splice(at, 0, ...incoming);
      return;
    }
    if (action.action === 'partial_update_element') {
      const found = findElement(card.body.elements, params.element_id);
      const partial = params.partial_element;
      if (!found || !partial) return;
      // A partial update merges the given fields, so a whole-element payload (as the panel sends)
      // replaces that element's nested content too.
      if (partial.content !== undefined) found.element.content = partial.content;
      if (partial.text) found.element.text = partial.text;
      if (Array.isArray(partial.elements)) found.element.elements = partial.elements;
      // `columns` is how a `column_set`'s whole body is replaced — the streaming card's inline
      // human-in-the-loop slot and the progress bar both use it.
      if (Array.isArray(partial.columns)) found.element.columns = partial.columns;
      if (partial.header) found.element.header = partial.header;
      if (partial.expanded !== undefined) found.element.expanded = partial.expanded;
      if (Object.prototype.hasOwnProperty.call(partial, 'icon')) {
        if (partial.icon) found.element.icon = partial.icon;
        else delete found.element.icon;
      }
      return;
    }
    if (action.action === 'delete_elements') {
      for (const id of params.element_ids ?? []) {
        const found = findElement(card.body.elements, id);
        if (found) found.parent.splice(found.parent.indexOf(found.element), 1);
      }
    }
  }

  async batchUpdate(cardId, actions, sequence) {
    // **Recorded before the refusal.** Whether a write was *attempted and refused* is a different
    // question from what the card ended up holding, and only this order can answer it: with the push
    // after the throw, a refused batch left no trace at all and a test could not tell "the frame never
    // happened" from "the frame happened and Feishu said no".
    this.batchCalls.push({ cardId, actions, sequence });
    // A string means "fail with this message"; `true` means a generic refusal.
    if (this.fail.batch) {
      throw new Error(typeof this.fail.batch === 'string' ? this.fail.batch : 'batch refused');
    }
    this.callLog.push({ kind: 'batch', sequence });
    this.concurrent += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
    try {
      if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      const card = this.cards.get(cardId);
      // Feishu refuses the **whole batch** when an insert names an id the card already carries, which
      // is what a prompt frame or form left behind by an earlier round does to the next one.
      if (card) {
        for (const action of actions) {
          if (action.action !== 'add_elements') continue;
          const clash = (action.params.elements ?? []).find(
            (element) => element?.element_id && findElement(card.body.elements, element.element_id),
          );
          if (clash) {
            throw new Error(`code 300301 · ElementID ${clash.element_id}: Code 1001: Duplicate ID`);
          }
        }
      }
      if (card) for (const action of actions) this.apply(card, action);
      // Feishu rejects a patch whose element is not on the card, and the channel relies on that to
      // tell "the insert never landed" from "the write failed for another reason".
      if (card) {
        for (const action of actions) {
          if (action.action !== 'partial_update_element') continue;
          if (!findElement(card.body.elements, action.params.element_id)) {
            throw new Error(`element_id ${action.params.element_id} not found on card`);
          }
        }
      }
      // What the reader's card says after this write. Reading the card rather than the action list
      // covers the insert frame and the update frames with one assertion.
      this.answerFrames.push(elementText(card, 'answer'));
    } finally {
      this.concurrent -= 1;
    }
  }

  /**
   * The dedicated element endpoint (`POST /cardkit/v1/cards/:id/elements`).
   *
   * The prompt's extras go through here rather than the frame's batch, so that a form which cannot be
   * drawn fails a call of its own instead of being dropped by a batch that reports success.
   */
  /**
   * The dedicated element-delete endpoint, one element per call — never a batch action, because a
   * batch is atomic and a delete naming an element the card does not have would take the patch beside
   * it down too.
   */
  async deleteElement(cardId, elementId, sequence) {
    if (this.fail.delete) {
      throw new Error(typeof this.fail.delete === 'string' ? this.fail.delete : 'delete refused');
    }
    this.callLog.push({ kind: 'delete', sequence, elementId });
    this.deleted.push({ cardId, elementId, sequence });
    const card = this.cards.get(cardId);
    const found = card && findElement(card.body.elements, elementId);
    if (found) found.parent.splice(found.parent.indexOf(found.element), 1);
  }

  async insertElements(cardId, type, targetElementId, elements, sequence) {
    if (this.fail.insert) {
      throw new Error(typeof this.fail.insert === 'string' ? this.fail.insert : 'insert refused');
    }
    // Feishu refuses an insert whose id is already on the card — which is exactly what a round that
    // never took its own form away leaves behind for the next one.
    const card = this.cards.get(cardId);
    const clash = (elements ?? []).find(
      (element) => element?.element_id && card && findElement(card.body.elements, element.element_id),
    );
    if (clash) {
      throw new Error(`code 300301 · ElementID ${clash.element_id}: Code 1001: Duplicate ID`);
    }
    this.callLog.push({ kind: 'insert', sequence });
    const action = {
      action: 'add_elements',
      params: { type, target_element_id: targetElementId, elements },
    };
    this.batchCalls.push({ cardId, actions: [action], sequence });
    if (card) this.apply(card, action);
  }

  async setElement(cardId, elementId, content, sequence) {
    if (this.fail.element) throw new Error('element content refused');
    this.callLog.push({ kind: 'element', sequence, elementId });
    this.elementWrites.push({ cardId, elementId, content, sequence });
    const card = this.cards.get(cardId);
    const found = card && findElement(card.body.elements, elementId);
    if (found) {
      found.element.content = content;
      this.answerFrames.push(elementText(card, 'answer'));
    }
  }

  async updateStreamingPace(cardId, sequence, printStep) {
    this.callLog.push({ kind: 'pace', sequence });
    this.paceCalls.push({ cardId, sequence, printStep });
  }

  async updateCardFull(cardId, card, sequence) {
    if (this.fail.full) throw new Error('full update refused');
    this.callLog.push({ kind: 'full', sequence });
    this.fullUpdates.push({ cardId, card, sequence });
    this.cards.set(cardId, card);
  }

  async finishStreaming(cardId, sequence, summary) {
    this.callLog.push({ kind: 'settings', sequence });
    // `streaming: false` is the whole point of this call, and a test that has to tell it apart from
    // every other settings write has only this to go on.
    this.settings.push({ cardId, sequence, summary, streaming: false });
  }

  /**
   * Recorded, never waited on: the real one sleeps so the client can finish typing, and a test that
   * actually slept would spend a second per case proving nothing about the card.
   */
  async settleTypewriter(writtenAt, unplayedCharacters, printStep) {
    this.settles.push({ writtenAt, unplayedCharacters, printStep });
    return 0;
  }

  /** The card as the reader currently sees it. */
  cardFor(cardId = 'card_1') {
    return this.cards.get(cardId);
  }

  /** Every sequence number, in call order. Feishu rejects one that does not strictly increase. */
  sequences() {
    return this.callLog.map((entry) => entry.sequence);
  }
}

/** The content of one element, as the simulated card currently shows it. */
export function elementText(card, elementId) {
  const found = findElement(card?.body?.elements, elementId);
  if (!found) return '';
  // A container element (the header is a column layout) has no single `content`: read every string
  // it holds, in card order, so a test asking "what does this element say" gets the whole block.
  if (typeof found.element.content === 'string') return found.element.content;
  return headerLines(found.element).join('\n');
}

/** Locate the list an element lives in, for the simulator's insert handling. */
function elementList(card, elementId) {
  for (const list of [card.body.elements, ...collectLists(card.body.elements)]) {
    const element = list.find((entry) => entry.element_id === elementId);
    if (element) return { list, element };
  }
  return undefined;
}

function collectLists(elements, out = []) {
  for (const element of elements ?? []) {
    if (Array.isArray(element.elements)) {
      out.push(element.elements);
      collectLists(element.elements, out);
    }
    for (const column of element.columns ?? []) {
      out.push(column.elements);
      collectLists(column.elements, out);
    }
  }
  return out;
}

/** Find an element by id and the list it lives in. */
export function findElement(elements, elementId) {
  for (const element of elements ?? []) {
    if (element.element_id === elementId) return { element, parent: elements };
    const nested = findElement(element.elements, elementId);
    if (nested) return nested;
    for (const column of element.columns ?? []) {
      const found = findElement(column.elements, elementId);
      if (found) return found;
    }
  }
  return undefined;
}

export class RecordingCotOpenApi {
  constructor() {
    this.created = [];
    this.writes = [];
    this.completed = [];
    this.deleted = [];
    this.fail = {};
  }

  async createMessageCot(receiveId, options = {}) {
    if (this.fail.create) throw new Error(typeof this.fail.create === 'string' ? this.fail.create : 'cot create refused');
    const idx = this.created.length + 1;
    const handle = { cotId: `cot_${idx}`, messageId: `om_cot_${idx}` };
    this.created.push({ receiveId, options, ...handle });
    return handle;
  }

  async writeMessageCot({ cotId, messageId, events }) {
    if (this.fail.write) throw new Error(typeof this.fail.write === 'string' ? this.fail.write : 'cot write refused');
    this.writes.push({ cotId, messageId, events: structuredClone(events) });
  }

  async completeMessageCot({ cotId, messageId, reason }) {
    this.completed.push({ cotId, messageId, reason });
  }

  async deleteMessage(messageId) {
    this.deleted.push(messageId);
    return true;
  }

  eventsFor(cotId = 'cot_1') {
    return this.writes
      .filter((w) => w.cotId === cotId)
      .flatMap((w) =>
        w.events.map((ev) => ({
          type: ev.event_type,
          content: JSON.parse(ev.content),
          timestamp: Number(ev.timestamp),
        })),
      );
  }
}

export function createReplies(config = {}, extra = {}) {
  const cardkit = extra.cardkit ?? new RecordingCardKit();
  const replies = new ReplyManager({
    config: resolveConfig(config),
    log: Object.create(quietLog),
    connection: { channel: { rawClient: {} } },
    router: extra.router ?? {},
    cardkit,
    cadence: extra.cadence ?? FAST_CADENCE,
    ...(extra.openApi ? { openApi: extra.openApi } : {}),
    ...(extra.live ? { live: extra.live } : {}),
    ...(extra.feedPins ? { feedPins: extra.feedPins } : {}),
    ...(extra.trail ? { trail: extra.trail } : {}),
    ...(extra.artifacts ? { artifacts: extra.artifacts } : {}),
    ...(extra.connection ? { connection: extra.connection } : {}),
  });
  return { replies, cardkit, openApi: extra.openApi };
}

export function createCotReplies(config = {}, extra = {}) {
  const openApi = extra.openApi ?? new RecordingCotOpenApi();
  return createReplies(config, { ...extra, openApi });
}

/** The durable feed-pin ownership record, in memory; see `bridge/reply/feed.ts` for the real one. */
export function createFeedPins(initial = []) {
  const owners = new Map(initial.map((e) => [`${e.chatId}|${e.openId}`, { pinned: e.pinned === true, at: e.at ?? 0 }]));
  return {
    isManual: (chatId, openId) => owners.has(`${chatId}|${openId}`),
    isPinned: (chatId, openId) => owners.get(`${chatId}|${openId}`)?.pinned === true,
    set: (chatId, openId, pinned) => owners.set(`${chatId}|${openId}`, { pinned: pinned === true, at: Date.now() }),
    dispose: async () => {},
    /** The rows a real store would have on disk, for reload tests. */
    rows: () => [...owners.entries()].map(([key, v]) => {
      const sep = key.indexOf('|');
      return { chatId: key.slice(0, sep), openId: key.slice(sep + 1), pinned: v.pinned, at: v.at };
    }),
  };
}

/** The on-disk live-card record, in memory; see `lib/bridge/live.js` for the real one. */
export function createLive() {
  const cards = new Map();
  return {
    load: () => [...cards.values()],
    count: () => cards.size,
    record: (entry) => cards.set(entry.conversationKey, entry),
    forget: (key) => cards.delete(key),
    dispose: async () => {},
  };
}

export const KEY = 'oc_chat_1';

/** The coalescing cadences the fixture runs at, in milliseconds. See `cadence` in `lib/bridge/reply/index.js`. */
const FAST_CADENCE = { push: 4, heartbeat: 20 };

/**
 * Wait past one push interval, so the trailing-edge timer has fired.
 *
 * **This was `setTimeout(400)` and it was called 267 times per run** — 107 of the suite's 119 seconds
 * spent asleep against a 100 ms coalescing interval, paid on every single edit because there is no way
 * to run one test out of this file. It is 60 ms now because {@link FAST_CADENCE} makes the interval it
 * is waiting for 4 ms instead of 100. The sleep has to outlast *three* writes, not one: several tests
 * assert on what a second refusal or a retry leaves behind.
 */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

/**
 * The shipped cadences, and a sleep that outlasts them.
 *
 * **Three tests are about time itself** — a terminal write deliberately delayed by 150 ms, a card open
 * delayed by 60 ms, a refusal that must not re-arm itself. They are the reason `settle` cannot simply
 * be shortened: a race that is measured in hundreds of milliseconds has to be run in hundreds of
 * milliseconds. They opt back in here, and every other test runs at `FAST_CADENCE`.
 */
export const REAL_CADENCE = { push: 100, heartbeat: 1_000 };
export const settleReal = () => new Promise((resolve) => setTimeout(resolve, 400));

/** A reply state as the manager hands it to the renderer. */
export function stateOf(overrides = {}) {
  return {
    prompt: undefined,
    answer: '',
    thinkingWindow: '',
    detailMarkdown: '',
    timingMarkdown: '',
    panelTitle: { lead: 'dsh-plugin-feishu', summary: '' },
    statusText: '正在思考…',
    running: true,
    showPanel: true,
    scope: { conversationKey: KEY },
    recovery: {},
    ...overrides,
  };
}

/** Find an element by id anywhere in a card. */
/** A card's top-level blocks, whether the body is flat or wrapped in one container. */
export function blocksOf(card) {
  const elements = card?.body?.elements ?? [];
  return elements.length === 1 && Array.isArray(elements[0]?.elements) ? elements[0].elements : elements;
}

/** All text on a card, escaped or not — for "must not appear" assertions. */
export function cardTextish(card) {
  return JSON.stringify(card?.body ?? {});
}

/** Every element on a card carrying one id — for "exactly one, not two" assertions. */
export function elementsOf(card, elementId) {
  const found = [];
  walkElements(card.body.elements, (element) => {
    if (element.element_id === elementId) found.push(element);
  });
  return found;
}

/** The status line's text, which lives in the progress bar's `plain_text` run rather than `content`. */
export function statusOf(card) {
  return elementOf(card, stream.PROGRESS_STATUS_ELEMENT_ID)?.text?.content ?? '';
}

export function elementOf(card, elementId) {
  let found;
  walkElements(card.body.elements, (element) => {
    if (element.element_id === elementId) found = element;
  });
  return found;
}

/** Every callback value in a card. */
export function valuesOf(card) {
  const values = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (Array.isArray(node.behaviors)) {
      for (const behavior of node.behaviors) if (behavior.value) values.push(behavior.value);
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(card.body);
  return values.map(readAction).filter(Boolean);
}

/** A router wired to fakes, for the click tests. */
export function createRouter(overrides = {}) {
  const prompts = [];
  const router = new CardActionRouter({
    hitl: overrides.hitl ?? { handleAction: () => undefined },
    commands: overrides.commands ?? { handleAction: async () => undefined },
    replies: overrides.replies ?? {},
    router: overrides.router ?? {
      controller: { cancel() {}, prompt: async (request) => prompts.push(request) },
      conversationKey: () => KEY,
      // The retry path checks that the click came from the chat that owns the session, so the fake
      // has to answer the same question the real router does.
      conversationFor: (sessionId) => (sessionId ? KEY : undefined),
    },
    replaceCard: overrides.replaceCard ?? (async () => {}),
    downloadImages: overrides.downloadImages,
    log: quietLog,
  });
  return { router, prompts };
}

console.log('streaming reply card');

/**
 * A HitlBridge with only what a click needs.
 *
 * `handleAction` settles a pending wait and answers with a toast; it touches neither the connection
 * nor the router, so the fakes stay empty on purpose — a test that had to build a channel to prove
 * "this click is understood" would be testing the wrong thing.
 */
export async function createHitl(overrides = {}) {
  const { HitlBridge } = await import('../../dist/channels/feishu/bridge/hitl.js');
  return new HitlBridge({
    ctx: { on: () => () => {} },
    config: resolveConfig(overrides.config ?? {}),
    log: quietLog,
    connection: {},
    router: { conversationFor: () => KEY },
    replies: { chatIdOf: () => KEY, noteInteraction() {}, triggerFor: () => undefined },
    toolCalls: () => undefined,
    workspaces: undefined,
  });
}
