/**
 * What every call to Feishu shares: the hosts, the timeout, and the two envelope rules.
 *
 * **`enveloped` is the one worth reading.** Feishu reports a business failure as HTTP 200 with a non-zero
 * `code`, and an HTTP 4xx as a thrown axios error whose `message` is only "Request failed with status
 * code 400" and whose code is in `response.data`. Every caller needs both shapes collapsed into one
 * string, and a caller that reads only the first silently misses every failure of the second — which is
 * how a classifier once read a refused write as a successful one.
 *
 * @module src/channels/feishu/client/open-api/shared
 */

import { FeishuApiError, isGroupBeingCreated } from './errors.js';

/** OpenAPI hosts, by the `domain` config value. */
export const HOSTS = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};

/** The image types the Host's attachment store accepts, keyed by the magic bytes that identify them. */
export function sniffImageMediaType(bytes) {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.byteLength >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (
    bytes.byteLength >= 12 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return undefined;
}

/**
 * The types the Host's prompt schema accepts, as a literal union: anything else is refused by the
 * gateway before the attachment layer can explain it, which reads as an opaque validation error.
 * @see {@link imageMediaType}
 */
const ACCEPTED_IMAGE_MEDIA_TYPES = new Set<any>(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * The media type of a downloaded image, **constrained to what the Host accepts**.
 *
 * The header is preferred when it names an accepted image type — but a BMP or TIFF (by header or by
 * magic bytes) must not travel: the prompt schema is a four-value enum, so passing one through would
 * surface as a gateway validation failure instead of the actionable message the channel already has
 * for it. `undefined` means "not an image this channel can forward".
 */
export function imageMediaType(header, bytes) {
  const declared = String(header ?? '').split(';')[0].trim().toLowerCase();
  const normalized = declared === 'image/jpg' ? 'image/jpeg' : declared;
  if (ACCEPTED_IMAGE_MEDIA_TYPES.has(normalized)) return normalized;
  const sniffed = sniffImageMediaType(bytes);
  return sniffed && ACCEPTED_IMAGE_MEDIA_TYPES.has(sniffed) ? sniffed : undefined;
}

/** Every request is bounded; a hung OpenAPI call must not hold the plugin's startup open. */
export const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Feishu's answer, or the failure inside it.
 *
 * **A business failure arrives as HTTP 200 with a non-zero `code`**, so "it worked" is two checks — and
 * they were written out twice, once for a plain request and once for a multipart upload, with the only
 * difference the word in the message. The word is the argument.
 */
export function enveloped(response, json, what) {
  if (!response.ok || (typeof json?.code === 'number' && json.code !== 0)) {
    throw new FeishuApiError(json?.msg ?? `${what} (HTTP ${response.status})`, {
      code: json?.code ?? `http_${response.status}`,
      status: response.status,
    });
  }
  return json ?? {};
}

/** Run `work` over `items`, at most `size` at a time, in order of start. Never throws: `work` must not. */
export async function inBatches(items, size, work) {
  for (let index = 0; index < items.length; index += size) {
    await Promise.all(items.slice(index, index + size).map((item) => work(item)));
  }
}

/** How long to wait before re-sending into a group Feishu is still creating. Three attempts, ~1.4s. */
export const GROUP_READY_DELAYS_MS: any[] = [400, 1_000];

const sleep = (ms) => new Promise<any>((resolve) => setTimeout(resolve, ms));

/**
 * Retry `operation` while Feishu says the group it targets is still being created.
 *
 * **This is the window the channel walks into by design.** A new session group is created and greeted
 * immediately — the pinned information card, then the reply to the message that started it — so a
 * `232068` ("the group is still being created") lands on exactly the send the reader is waiting for.
 * Without this the greeting and the first answer disappear, which looks like a group that answers
 * nothing, and the classification alone (it existed, and nothing called it) did not prevent that.
 *
 * **Bounded, and only around calls that did nothing.** `232068` means the request had no effect, so
 * repeating it is safe for sends, replies and pins. It is deliberately *not* wrapped around creation
 * calls (`im/v1/chats`, `cardkit.card.create`): a retry there could produce a second group or a second
 * card, and no amount of "it is usually fine" makes that a safe default.
 *
 * The last failure is rethrown untouched, so the caller still branches on the code it knows.
 *
 * `onRetry` is how a retry becomes *visible*: a retry that succeeds leaves no error, no card and no log
 * line unless debug logging is on, so a deployment that hits the window on every new session would look
 * exactly like one that never does. The wiring counts them and the trail records them; see `/doctor`.
 *
 * @template T
 * @param {() => Promise<T>} operation
 * @param {{delays?: number[], log?: {debug?: Function}, onRetry?: (reason: string) => void}} [options]
 * @returns {Promise<T>}
 */
export async function retryWhileGroupIsCreated(operation, { delays = GROUP_READY_DELAYS_MS, log, onRetry }: any = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined || !isGroupBeingCreated(error)) throw error;
      log?.debug?.(`feishu: the group is still being created; retrying in ${delay}ms`);
      // Reported before the wait, not after: an attempt that is going to be made is the fact worth
      // recording, and a process that dies during the wait would otherwise report nothing.
      onRetry?.('groupReady');
      await sleep(delay);
    }
  }
}
