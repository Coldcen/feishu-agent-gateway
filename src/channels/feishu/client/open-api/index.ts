/**
 * The Feishu OpenAPI calls the vendored SDK does not expose.
 *
 * **Why this is a barrel.** The implementation is the files beside this one in `./open-api/` — one per concern,
 * because the slash-command sync alone was 110 lines and the chat/member calls another 86, with the
 * request plumbing and the token lifecycle interleaved between them. Keeping the module path stable means
 * the nine callers import exactly what they imported before, and `check-api` proves the surface is
 * unchanged.
 *
 * @module src/channels/feishu/client/open-api/index
 */

export { FeishuApiError } from './errors.js';
export { FeishuOpenApi } from './core.js';
export { imageMediaType } from './shared.js';
