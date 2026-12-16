/**
 * The request plumbing every call goes through.
 *
 * One family of `FeishuOpenApi`; see `./core.ts` for why these are mixins rather than free
 * functions taking the client.
 *
 * @module src/channels/feishu/client/open-api/request
 */

import { FeishuApiError } from './errors.js';
import { redactOutbound } from '../redaction.js';
import { REQUEST_TIMEOUT_MS, enveloped, sniffImageMediaType } from './shared.js';

/** Uploads are megabytes over a slower path than a JSON call, so they get their own ceiling. */
const UPLOAD_TIMEOUT_MS = 60_000;

export const requestMethods = {
  /** One OpenAPI call, with the error envelope Feishu actually uses. */
  async request(this: any, method, path, body, options?: { timeoutMs?: number }) {
    const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : REQUEST_TIMEOUT_MS;
    const token = await this.token();
    // The one outbound choke point for this transport: every message, CoT update and panel write
    // goes through here, so the keyword mask cannot miss a caller. Reads carry no body.
    const keywords = this.redactKeywords?.() ?? [];
    let payload =
      body !== undefined && keywords.length > 0 && String(method).toUpperCase() !== 'GET'
        ? redactOutbound(body, keywords)
        : body;
    // An IM retry must keep its wire idempotency key even if a keyword collides with it.
    if (payload !== body && typeof body?.uuid === 'string' && path.startsWith('/open-apis/im/v1/messages?')) {
      payload = { ...payload, uuid: body.uuid };
    }
    const response = await this.fetch(`${this.host}${path}`, {
      method,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await response.json().catch(() => undefined);
    return enveloped(response, json, 'feishu request failed');
  },
  /** One authenticated multipart POST. Not `request()`: that sends a JSON content type and body. */
  async postForm(this: any, path, form) {
    const token = await this.token();
    const response = await this.fetch(`${this.host}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: form,
      // Uploads are slower than a JSON call and carry megabytes; the read timeout would abort them.
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    const json = await response.json().catch(() => undefined);
    return enveloped(response, json, 'feishu upload failed');
  },
  /**
   * Upload image bytes for a message, returning the `image_key` the message carries.
   *
   * `image_type: 'message'` is the only value that can be sent into a chat; `avatar` is accepted here
   * by the API and then refused at send time, so it is not exposed.
   */
  async uploadImage(this: any, bytes, /** @type {{name?: any, mediaType?: any}} */ { name = 'image.png', mediaType }: any = {}) {
    // **Sniffed, not declared as octet-stream.** Every image went out as `application/octet-stream`
    // because the caller has no way to know the type and the default was the safe-looking one; the
    // sniffer already exists (it is what the *download* path uses) and the bytes are in hand.
    const declared = mediaType ?? sniffImageMediaType(bytes) ?? 'application/octet-stream';
    const form = new FormData();
    form.append('image_type', 'message');
    form.append('image', new Blob([bytes], { type: declared }), name);
    const json = await this.postForm('/open-apis/im/v1/images', form);
    const imageKey = json?.data?.image_key;
    if (!imageKey) throw new FeishuApiError('image upload returned no image_key', { code: 'bad_response' });
    return imageKey;
  },
  /** Upload image bytes as an `avatar`, the only kind `updateChat({avatar})` accepts. */
  async uploadAvatar(this: any, bytes, { name = 'avatar.png' }: any = {}) {
    const form = new FormData();
    form.append('image_type', 'avatar');
    form.append('image', new Blob([bytes], { type: sniffImageMediaType(bytes) ?? 'image/png' }), name);
    const json = await this.postForm('/open-apis/im/v1/images', form);
    const imageKey = json?.data?.image_key;
    if (!imageKey) throw new FeishuApiError('avatar upload returned no image_key', { code: 'bad_response' });
    return imageKey;
  },
  /** Upload file bytes for a message. `fileType` is Feishu's enum: opus/mp4/pdf/doc/xls/ppt/stream. */
  async uploadFile(this: any, bytes, { name = 'file.bin', fileType = 'stream' }: any = {}) {
    const form = new FormData();
    form.append('file_type', fileType);
    form.append('file_name', name);
    form.append('file', new Blob([bytes]), name);
    const json = await this.postForm('/open-apis/im/v1/files', form);
    const fileKey = json?.data?.file_key;
    if (!fileKey) throw new FeishuApiError('file upload returned no file_key', { code: 'bad_response' });
    return fileKey;
  },
};
