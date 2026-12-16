/**
 * The CardKit transport: a card entity driven element by element.
 *
 * ## Why this exists
 *
 * The SDK's public surface is `send` (which accepts a `cardId`) plus `updateCard` /
 * `updateCardById`, and those replace the whole card. That is enough to show an answer, and it is
 * why card-level delivery cannot stream: **a whole-card replace cannot animate a prefix, and it
 * re-sends the entire card on every token.**
 *
 * CardKit has the operations that make a live card possible. They are reached through the raw client
 * the channel already constructs (`channel.rawClient`), which is why this module takes the channel
 * rather than an HTTP client of its own:
 *
 * | Operation | Endpoint | Used for |
 * |---|---|---|
 * | `card.create` | `POST /cardkit/v1/cards` | Create the entity once, update it many times |
 * | `im.message.create` / `reply` | with a `card_id` | Attach the entity to a message |
 * | `cardElement.content` | `POST …/elements/:id/content` | **The typewriter**: replace one element's content and let Feishu animate the diff |
 * | `cardElement.create` | `POST …/elements` | Insert an element mid-stream, so the card grows |
 * | `card.batchUpdate` | `POST …/batch_update` | Several element operations in one call |
 * | `card.settings` | `POST …/settings` | Streaming mode, print pace, chat-list preview |
 *
 * ## Two invariants and one real-world hazard
 *
 *  - **`sequence` must strictly increase per card.** Feishu rejects a stale sequence rather than
 *    letting it clobber newer content.
 *  - **`uuid` must be unique per call**; see {@link requestUuid}.
 *  - **A freshly created `card_id` is not immediately visible to the messaging API.** Sending a
 *    message that references it can fail with `230099` / "cardid is invalid" for a second or two.
 *    That is a documented, transient condition; the retry schedule below is the runtime's, which was
 *    tuned against the real API. Without it, the first reply of a burst is simply lost.
 *
 * @module src/channels/feishu/client/cardkit
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { isGroupBeingCreated } from './open-api/errors.js';
import { withOutboundRedaction } from './redaction.js';
import { CARD_STYLE_COLORS, CARD_WIDTH_MODE } from '../cards/design/tokens.js';

/**
 * Delays before retrying a send that failed because the card entity is not visible yet.
 *
 * Feishu's messaging API and the CardKit entity API are separate services; a card created a moment
 * ago is not yet resolvable by `im.message.*`, which surfaces as `230099` with `cardid is invalid`.
 */
/**
 * Reject a Feishu response that reports a business failure.
 *
 * **Feishu answers HTTP 200 with a non-zero `code` for most failures**, so a call that looks
 * successful returns `{ code: 99991672, msg: 'no permission: ...' }` and no `data`. Reading
 * `data.something` off that yields `undefined`, and reporting *that* — "returned no card_id" — throws
 * away the one thing that says why.
 *
 * It cost a real diagnosis: a card create that failed for a specific reason was reported as a missing
 * field, and the only place the reason existed was in a log nobody was reading.
 *
 * @param {any} response
 * @param {string} what Names the call, for the message.
 * @returns {any}
 */
export function checked(response, what) {
  const code = response?.code;
  if (typeof code === 'number' && code !== 0) {
    const message = String(response?.msg ?? '').trim() || `feishu code ${code}`;
    const error: any = /** @type {Error & {code?: number}} */ (new Error(`${what} 失败：${message}（code ${code}）`));
    error.code = code;
    throw error;
  }
  return response;
}

/** The name the animated spinner is uploaded under. */
const SPINNER_NAME = 'spinner';

/**
 * The waits before re-sending a card message.
 *
 * **Two transient conditions share one schedule**, because they are the same kind of event — the send is
 * refused while something it depends on is still propagating — and a caller that distinguishes them would
 * only be choosing a different delay for the same answer:
 *
 *  - the card entity is not visible yet (`isCardIdNotVisible`);
 *  - the group the card goes into is still being created (`232068`), which is the window this channel
 *    walks into by design: a new session group is messaged the moment it exists, with the greeting card
 *    first.
 */
const SEND_RETRY_MS: any[] = [300, 800, 1_500];

/**
 * Whether a failure is the transient "the card exists but is not visible yet" condition.
 *
 * Matched narrowly on purpose: retrying a genuine bad request would triple the latency of a real
 * failure for nothing.
 */
/**
 * What Feishu actually said, for a caller that has to report it.
 *
 * The SDK speaks axios, so a rejected call arrives as `Error: Request failed with status code 400` and
 * the useful part — the business `code` and `msg` — sits in `error.response.data`. Reporting the axios
 * message alone is how a diagnosable rejection became "card.open-failed 400" with nothing else to go on.
 *
 * @param {any} error
 * @returns {string} `code 230099 · cardid is invalid (HTTP 400)`, or the plain message.
 */
export function describeFeishuError(error) {
  const data = error?.response?.data;
  const status = error?.response?.status;
  const message = String(data?.msg ?? error?.message ?? error ?? '').trim();
  const code = data?.code ?? error?.code;
  const parts: any[] = [];
  if (code !== undefined && code !== null) parts.push(`code ${code}`);
  parts.push(message || 'no message');
  if (status) parts.push(`HTTP ${status}`);
  return parts.join(' · ');
}

export function isCardIdNotVisible(error) {
  const response = error?.response;
  const data = response?.data;
  if (response?.status !== 400 || data?.code !== 230099) return false;
  const message = `${data?.msg ?? ''} ${error?.message ?? ''}`.toLowerCase();
  return (
    message.includes('11310') || message.includes('cardid is invalid') || message.includes('card id invalid')
  );
}

const sleep = (ms) => new Promise<any>((resolve) => setTimeout(resolve, ms));

/**
 * A per-process token mixed into every card request id.
 *
 * `uuid` exists so a retried call is idempotent — same request, same id. But the id is derived from
 * the card **and the sequence**, and a new instance of this plugin (a reload, an update, a restart)
 * starts from a sequence it read out of `live-cards.json`, which may name a call Feishu has already
 * seen. That call then fails with `200770 · this UUID has been recently consumed`, and because every
 * later frame reuses the same consumed ids, the card stops updating for good — which is what the log
 * looked like before a restart cleared it. A per-run token keeps a retry idempotent *within* an
 * instance while making two instances incapable of colliding.
 */
//
// Random per call rather than per run: a hot reload re-imports the entry but reuses this cached
// module, so a module-level token was shared by the old and the new instance. No call here is retried
// under the same sequence, so a per-call id gives up nothing.
const requestUuid = (tag) => `${tag}_${randomUUID()}`;

/**
 * Upload named images and hand back the `img_key` a card can render.
 *
 * Feishu only shows a picture through an `img` element whose key refers to an uploaded image, so
 * anything that is not a `standard_icon` token — the animated spinner, the vendor badges — has to be
 * uploaded first. Each image is uploaded **once per app** and the key reused; a failure costs the
 * picture, never the card.
 *
 * Uploads are lazy and per name: a deployment that only ever switches between two vendors never
 * uploads the other eleven.
 */
export class IconUploader {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {() => any} options.getChannel
   * @param {{warn: Function, debug: Function, info: Function}} options.log
   * @param {(name: string) => Buffer|undefined} options.png Resolves a name to its bytes.
   * @param {'message'|'avatar'} [options.imageType] What the upload is for; an avatar is its own kind.
   */
  constructor({ getChannel, log, png, imageType = 'message', cacheFile, getTenantKey }: any) {
    this.getChannel = getChannel;
    this.log = log;
    this.png = png;
    /** `avatar` for a group avatar; a `message` key is refused there. */
    this.imageType = imageType;
    this.cacheFile = cacheFile;
    this.getTenantKey = getTenantKey;
    this.diskCache = null;
    this.diskCacheLoadedFor = '';
    /** @type {Map<string, string>} name to image_key. */
    this.keys = new Map<any, any>();
    /** @type {Map<string, Promise<string|undefined>>} in-flight uploads, so a burst shares one. */
    this.pending = new Map<any, any>();
    /** Bumped by {@link reset}; an upload started under an older generation is discarded. */
    this.generation = 0;
  }

  /** Read persistent image_key cache from disk once per cacheFile. */
  loadDiskCache(): Record<string, string> {
    if (!this.cacheFile) return {};
    if (this.diskCache && this.diskCacheLoadedFor === this.cacheFile) {
      return this.diskCache;
    }
    this.diskCacheLoadedFor = this.cacheFile;
    try {
      if (existsSync(this.cacheFile)) {
        const parsed = JSON.parse(readFileSync(this.cacheFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          this.diskCache = parsed;
          return parsed;
        }
      }
    } catch {
      // Ignore corrupt cache file
    }
    this.diskCache = {};
    return this.diskCache;
  }

  /** Look up a persisted image_key for `name` under the current tenant appId. */
  readPersistedKey(name: string, byteLength?: number): string | undefined {
    if (!this.cacheFile || typeof this.getTenantKey !== 'function') return undefined;
    const tenantKey = this.getTenantKey();
    if (!tenantKey) return undefined;
    const len = byteLength ?? this.png(name)?.length ?? 0;
    if (!len) return undefined;
    const cache = this.loadDiskCache();
    const cacheKey = `${tenantKey}:${this.imageType}:${name}:${len}`;
    const hit = cache[cacheKey];
    if (typeof hit === 'string' && hit) {
      this.keys.set(name, hit);
      return hit;
    }
    return undefined;
  }

  /** Persist a newly uploaded image_key to disk in the background. */
  persistKeyToDisk(name: string, byteLength: number, imageKey: string): void {
    if (!this.cacheFile || typeof this.getTenantKey !== 'function') return;
    const tenantKey = this.getTenantKey();
    if (!tenantKey || !byteLength || !imageKey) return;
    const cache = this.loadDiskCache();
    const cacheKey = `${tenantKey}:${this.imageType}:${name}:${byteLength}`;
    if (cache[cacheKey] === imageKey) return;
    cache[cacheKey] = imageKey;
    const targetFile = this.cacheFile;
    void (async () => {
      try {
        await mkdir(dirname(targetFile), { recursive: true });
        await writeFile(targetFile, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
      } catch {
        // Best-effort cache write
      }
    })();
  }

  /** The `img_key` for one name, uploading on first use. Undefined when it cannot be obtained. */
  async keyFor(name) {
    const existing = this.keys.get(name) ?? this.readPersistedKey(name);
    if (existing) return existing;
    const inFlight = this.pending.get(name);
    if (inFlight) return inFlight;

    const generation = this.generation;
    const task = (async () => {
      try {
        const bytes = this.png(name);
        if (!bytes) return undefined;
        const persisted = this.readPersistedKey(name, bytes.length);
        if (persisted) return persisted;
        const client = this.getChannel()?.rawClient;
        if (!client?.im?.v1?.image?.create) return undefined;
        const response = await client.im.v1.image.create({
          data: { image_type: this.imageType, image: bytes },
        });
        const key = response?.data?.image_key ?? response?.image_key;
        if (!key) {
          this.log.warn('an image upload returned no image_key', { name });
          return undefined;
        }
        if (this.generation !== generation) {
          // The app changed while this was uploading: the key is real, but it is not *this* app's.
          this.log.debug('discarded an image key minted for a previous app', { name });
          return undefined;
        }
        this.keys.set(name, key);
        this.persistKeyToDisk(name, bytes.length, key);
        this.log.debug('image uploaded', { name, imageKey: key });
        return key;
      } catch (error) {
        this.log.warn('could not upload an image; the card will do without it', {
          name,
          error: String(error?.message ?? error),
        });
        return undefined;
      } finally {
        this.pending.delete(name);
      }
    })();

    this.pending.set(name, task);
    return task;
  }

  /**
   * The keys for several names at once.
   *
   * Resolved together because a card needs them together, and a picker with some rows badged and
   * others not looks broken in a way that no badges at all does not.
   *
   * @param {string[]} names
   * @returns {Promise<Record<string, string>>}
   */
  async keysFor(names) {
    const unique = [...new Set<any>(names)].filter(Boolean);
    if (unique.length === 0) return {};
    for (const name of unique) {
      if (!this.keys.has(name)) this.readPersistedKey(name);
    }
    if (unique.every((name) => this.keys.has(name))) {
      return Object.fromEntries(unique.map((name) => [name, this.keys.get(name)]).filter(([, key]) => key));
    }
    const tasks = unique.map(async (name) => [name, await this.keyFor(name)] as const);
    await Promise.race([
      Promise.all(tasks),
      new Promise((resolve) => setTimeout(resolve, 350)),
    ]);
    return Object.fromEntries(
      unique
        .map((name) => [name, this.keys.get(name)])
        .filter(([, key]: any) => key),
    );
  }

  /**
   * Forget every key, so a new app uploads its own copies.
   *
   * The generation is bumped as well: an upload that is *in flight* when the app changes would
   * otherwise finish against the old app and write its `img_key` into the fresh cache. That key
   * belongs to a different tenant, and a card referencing it is rejected wholesale by CardKit — which
   * is a whole reply lost to a race on a settings save.
   */
  reset() {
    this.keys.clear();
    this.pending.clear();
    this.generation = (this.generation ?? 0) + 1;
  }
}

/**
 * Upload an animated GIF and get the `img_key` a card can render.
 *
 * Not a deprecated alias, whatever this comment used to claim: `index.js` constructs it and `/doctor`
 * reads its key, so it is the live uploader for the waiting state.
 */
export class SpinnerUploader extends IconUploader {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {() => any} options.getChannel
   * @param {{warn: Function, debug: Function, info: Function}} options.log
   * @param {() => Buffer} options.gif
   */
  constructor({ getChannel, log, gif, cacheFile, getTenantKey }: any) {
    super({ getChannel, log, png: () => gif(), cacheFile, getTenantKey });
  }

  /** The spinner's key, when it has one. */
  get key() {
    return this.keys.get(SPINNER_NAME) ?? this.readPersistedKey(SPINNER_NAME);
  }

  /** The spinner's key, uploading on first use. */
  imageKey() {
    return this.keyFor(SPINNER_NAME);
  }

}

export class CardKitClient {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {() => any} options.getChannel The live `LarkChannel`, or undefined while disconnected.
   * @param {{warn: Function, debug: Function, info: Function, error: Function}} options.log
   * @param {(reason: string) => void} [options.onRetry] Called once per transient send retry, with its
   *   reason (`cardNotVisible` / `groupReady`). Not counted here: the non-card sends retry in
   *   `client/open-api/shared.ts`, so the wiring counts both paths together for `/env`.
   * @param {() => string[]} [options.redactKeywords] Keywords masked from every outbound card
   *   payload; read live at send time. Absent means no redaction.
   */
  constructor({ getChannel, log, onRetry, redactKeywords }: any) {
    this.getChannel = getChannel;
    this.log = log;
    this.onRetry = onRetry;
    this.redactKeywords = typeof redactKeywords === 'function' ? redactKeywords : () => [];
  }

  /**
   * The raw Feishu client.
   *
   * `rawClient` is a public class field on `LarkChannel` — it is how the SDK's own outbound sender
   * reaches `cardkit` and `im`, and the only route to the element-level API, which the channel
   * facade does not re-export.
   *
   * Wrapped for outbound redaction here rather than at each call site: this is where the answer's
   * text leaves for Feishu, and a call site added later inherits the mask for free.
   */
  get raw() {
    const channel = this.getChannel();
    const client = channel?.rawClient;
    if (!client) throw new Error('Feishu 连接尚未就绪');
    return withOutboundRedaction(client, () => this.redactKeywords?.() ?? []);
  }

  /** Whether a card can be driven at all right now. */
  get ready() {
    return Boolean(this.getChannel()?.rawClient);
  }

  // ── the card entity ──────────────────────────────────────────────────────────────

  /**
   * Try to create a card entity, for `/doctor`.
   *
   * Deliberately the real call rather than a cheaper approximation: the question is whether the thing
   * this channel does all day works, and a probe that takes a different path answers a different
   * question. The card it creates is never sent anywhere and is left for Feishu to expire.
   */
  async probe() {
    const cardId = await this.createEntity({
      schema: '2.0',
      config: { update_multi: true },
      body: { elements: [{ tag: 'markdown', content: '/' }] },
    });
    return cardId;
  }

  /** Create a card entity. Returns its `card_id`. */
  async createEntity(card) {
    const response = checked(
      await this.raw.cardkit.v1.card.create({
        data: { type: 'card_json', data: JSON.stringify(card) },
      }),
      '创建卡片',
    );
    const cardId = response?.data?.card_id;
    if (!cardId) {
      // The call reported success and still carried no id: a genuine protocol surprise, and the shape
      // is worth reporting because it is the only way to see what changed.
      throw new Error(`创建卡片没有返回 card_id（返回字段：${Object.keys(response?.data ?? {}).join(',') || '空'}）`);
    }
    return cardId;
  }

  /**
   * Send a message that displays an existing card entity, retrying while the entity propagates.
   *
   * A reply keeps the inbound message's thread; a fresh send addresses the chat by id, which is the
   * only receiver type this channel uses.
   */
  async sendByReference(chatId, cardId, options: any = {}) {
    const content = JSON.stringify({ type: 'card', data: { card_id: cardId } });
    let lastError;
    for (let attempt = 0; attempt <= SEND_RETRY_MS.length; attempt += 1) {
      if (attempt > 0) await sleep(SEND_RETRY_MS[attempt - 1]);
      try {
        if (options.replyTo) {
          const response = checked(await this.raw.im.v1.message.reply({
            path: { message_id: options.replyTo },
            data: {
              msg_type: 'interactive',
              content,
              ...(options.replyInThread ? { reply_in_thread: true } : {}),
            },
          }), '回复卡片消息');
          const messageId = response?.data?.message_id;
          if (!messageId) throw new Error('im.message.reply returned no message_id');
          return messageId;
        }
        const response = checked(await this.raw.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: chatId, msg_type: 'interactive', content },
        }), '发送卡片消息');
        const messageId = response?.data?.message_id;
        if (!messageId) throw new Error('im.message.create returned no message_id');
        return messageId;
      } catch (error) {
        lastError = error;
        if (attempt >= SEND_RETRY_MS.length) break;
        // A group that is still being created is the other reason this exact send is refused, and it is
        // the common one right after a session group is made — the same bounded wait answers both.
        const notVisible = isCardIdNotVisible(error);
        if (!notVisible && !isGroupBeingCreated(error)) break;
        const reason = notVisible ? 'cardNotVisible' : 'groupReady';
        this.log.debug(
          notVisible ? 'the card entity is not visible yet; retrying the send' : 'the group is still being created; retrying the card send',
          { cardId, attempt: attempt + 1 },
        );
        this.onRetry?.(reason);
      }
    }
    throw lastError;
  }

  /**
   * Create a card, send it, and hand back a handle with its own sequence counter.
   *
   * @returns {Promise<{cardId: string, messageId: string, sequence: () => number}>}
   */
  async open(card, chatId, options: any = {}) {
    const cardId = await this.createEntity(card);
    const messageId = await this.sendByReference(chatId, cardId, options);
    let seq = 0;
    return { cardId, messageId, sequence: () => (seq += 1) };
  }

  // ── element operations ───────────────────────────────────────────────────────────

  /**
   * Replace one element's content.
   *
   * This is the call that produces Feishu's typewriter animation: when the new content extends the
   * old, the client animates the difference rather than re-rendering. `content` is required and an
   * empty string is rejected, so an element that should be blank is deleted instead.
   */
  async setElement(cardId, elementId, content, sequence) {
    checked(await this.raw.cardkit.v1.cardElement.content({
      path: { card_id: cardId, element_id: elementId },
      data: { content, sequence, uuid: requestUuid('e') },
    }), '写入正文');
  }

  /**
   * Insert elements into a card that is already on screen.
   *
   * This is what lets the card start minimal and grow. A card that pre-created every element opens
   * with an empty panel and an empty answer area, which is exactly what a reader notices as "the
   * placeholder is wrong".
   *
   * @param {'insert_before'|'insert_after'|'append'} type
   */
  async insertElements(cardId, type, targetElementId, elements, sequence) {
    const data: Record<string, any> = { type, elements: JSON.stringify(elements), sequence, uuid: requestUuid('i') };
    if (targetElementId) data.target_element_id = targetElementId;
    checked(await this.raw.cardkit.v1.cardElement.create({ path: { card_id: cardId }, data }), '插入元素');
  }

  /** Remove an element. Used instead of blanking it, because empty content is rejected. */
  async deleteElement(cardId, elementId, sequence) {
    checked(await this.raw.cardkit.v1.cardElement.delete({
      path: { card_id: cardId, element_id: elementId },
      data: { sequence, uuid: requestUuid('d') },
    }), '删除元素');
  }

  /**
   * Apply several operations in one call.
   *
   * The point during streaming: a frame that changes the answer *and* the status *and* the panel
   * costs one HTTP call instead of three. Action shapes are Feishu's:
   *
   * ```
   * { action: 'add_elements',           params: { type, elements, target_element_id? } }
   * { action: 'partial_update_element', params: { element_id, partial_element } }
   * { action: 'delete_elements',        params: { element_ids: [...] } }
   * { action: 'partial_update_setting', params: { settings } }
   * ```
   *
   * @param {object[]} actions
   */
  async batchUpdate(cardId, actions, sequence) {
    checked(await this.raw.cardkit.v1.card.batchUpdate({
      path: { card_id: cardId },
      data: { actions: JSON.stringify(actions), sequence, uuid: requestUuid('b') },
    }), '批量更新卡片');
  }

  /**
   * Write the card's `config`.
   *
   * **It replaces the whole `config`; it does not merge into it.** That is the trap this method
   * documents rather than hides: a caller that sends only the field it is changing silently drops
   * every other one, which is why `update_multi` has to be restated by each caller and why
   * `streaming_mode` goes missing whenever someone forgets it.
   *
   * `width_mode` is therefore **injected here rather than left to the caller**. It is a card-level
   * setting that must survive every settings write — a mid-turn pace retune or the terminal write
   * would otherwise drop the card back to the default narrow column, so the reply would visibly
   * change width halfway through. Enforcing it at the one choke point means no present or future
   * caller can forget it. A caller that ever needs a different width still wins, because the spread
   * comes second.
   */
  async updateSettings(cardId, config, sequence, tag = 's') {
    checked(await this.raw.cardkit.v1.card.settings({
      path: { card_id: cardId },
      data: {
        // The palette travels with the width, for the same reason: every `<font color='sc_*'>` run on
        // the card resolves through `config.style.color`, and a settings write that replaced `config`
        // without it left the finished card's tinted text uncoloured — most visibly in dark mode.
        settings: JSON.stringify({
          config: { width_mode: CARD_WIDTH_MODE, style: { color: CARD_STYLE_COLORS }, ...config },
        }),
        sequence,
        uuid: requestUuid(tag),
      },
    }), '更新卡片设置');
  }

  /**
   * Replace the whole card entity.
   *
   * A last resort, for the terminal write and for recovering a card whose element structure this
   * process no longer knows. Structural changes during a turn go through {@link insertElements}
   * instead, which does not disturb the client's typewriter.
   */
  async updateCardFull(cardId, card, sequence) {
    checked(await this.raw.cardkit.v1.card.update({
      path: { card_id: cardId },
      data: {
        card: { type: 'card_json', data: JSON.stringify(card) },
        sequence,
        uuid: requestUuid('c'),
      },
    }), '整卡更新');
  }

  /**
   * Turn streaming mode off and set the chat-list preview.
   *
   * **`update_multi: true` must be re-stated.** `card.settings` replaces the card's whole `config`
   * rather than merging into it, so omitting it silently turns multi-element updates off — and every
   * later element-level operation (a like, a panel toggle) is then rejected with `300302`.
   *
   * Call {@link settleTypewriter} first: closing streaming mode flushes whatever the client has not
   * finished printing, in one block.
   */
  async finishStreaming(cardId, sequence, summary) {
    const config: any = { update_multi: true, streaming_mode: false };
    if (summary !== undefined) config.summary = { content: String(summary).slice(0, 60) };
    await this.updateSettings(cardId, config, sequence, 'fin');
  }

  /**
   * Wait for the client's typewriter to finish before streaming mode is closed.
   *
   * Feishu's card is a **server-pushes-full-text, client-plays-it-out** model. Closing streaming mode
   * ends the playback immediately and flushes the un-played remainder in one block — which reads as
   * "it streams, and then dumps the whole ending at once". The client's playhead cannot be queried,
   * so the remaining time is estimated from the un-played increment at roughly 18 ms per character
   * (≈55 characters a second, between the mobile 40 and desktop 100), capped so a long backlog cannot
   * hold the card open indefinitely.
   *
   * @param {number} writtenAt When the last streaming frame was written.
   * @param {number} unplayedCharacters Final text length minus what the last frame carried.
   * @param {{pc?: number, default?: number}} [printStep] The step the client is currently printing
   *   at, so the estimate uses its real rate instead of a fixed guess.
   * @param {{pc?: number, mobile?: number}} [printFrequency] The interval that step is printed at.
   *   **Both halves make the rate**, and the pacing code moves both: assuming a fixed 30 ms
   *   over-estimates a slow stream by up to 6.6× (step 1 at 200 ms is 5 characters a second, not 33),
   *   closes playback before the tail has been typed, and flushes it in one lump — the exact symptom
   *   this wait exists to prevent.
   */
  async settleTypewriter(writtenAt, unplayedCharacters, printStep, printFrequency) {
    const CAP_MS = 1_500;
    if (!(unplayedCharacters > 0)) return 0;
    // The client prints `step` characters every `frequency` milliseconds, so the rate is the pair.
    const step = Number(printStep?.pc) || 3;
    const frequency = Number(printFrequency?.pc) || 30;
    const perSecond = Math.max(1, step * (1_000 / Math.max(1, frequency)));
    const MS_PER_CHAR = 1_000 / perSecond;
    const needed = Math.min(unplayedCharacters * MS_PER_CHAR, CAP_MS);
    const wait = needed - (Date.now() - writtenAt);
    if (wait <= 0) return 0;
    await sleep(wait);
    return wait;
  }

  /** Change the client's own typewriter pacing mid-stream. */
  /**
   * Retune the client's typewriter while a card is streaming.
   *
   * **The whole config is restated, and that is not redundant.** `card.settings` *replaces* the card's
   * `config` rather than merging into it, so sending only `streaming_config` would silently drop
   * `streaming_mode` — ending the typewriter mid-answer — and `update_multi`, which every later
   * element-level write needs. The same trap already costs this channel its terminal element updates if
   * `update_multi` is omitted when streaming is closed; this is the same call, so it takes the same
   * care.
   *
   * @param {string} cardId
   * @param {number} sequence
   * @param {{default: number, android: number, ios: number, pc: number}} printStep
   * @param {string} [summary] The chat-list preview, restated for the same reason.
   * @param {{pc: number, mobile: number}} [printFrequency] The step interval that goes with `printStep`.
   */
  async updateStreamingPace(cardId, sequence, printStep, summary, printFrequency) {
    await this.updateSettings(
      cardId,
      {
        update_multi: true,
        streaming_mode: true,
        ...(summary ? { summary: { content: String(summary).slice(0, 60) } } : {}),
        streaming_config: {
          // Both halves of the rate move together: the typewriter's speed is `step / frequency`, and a
          // slow model can only be matched by widening the interval rather than shrinking the step past
          // its floor of one character.
          print_frequency_ms: {
            default: printFrequency?.mobile ?? 50,
            android: printFrequency?.mobile ?? 50,
            ios: printFrequency?.mobile ?? 50,
            pc: printFrequency?.pc ?? 30,
          },
          print_step: printStep,
          print_strategy: 'delay',
        },
      },
      sequence,
      'pace',
    );
  }
}
