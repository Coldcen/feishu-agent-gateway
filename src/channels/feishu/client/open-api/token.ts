/**
 * The tenant token: minting it, caching it, dropping it.
 *
 * One family of `FeishuOpenApi`; see `./core.ts` for why these are mixins rather than free
 * functions taking the client.
 *
 * @module src/channels/feishu/client/open-api/token
 */

import { FeishuApiError } from './errors.js';
import { REQUEST_TIMEOUT_MS } from './shared.js';

const TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal';

/** Refresh this long before the token actually expires, so a request never races the deadline. */
const TOKEN_EARLY_REFRESH_MS = 5 * 60_000;

export const tokenMethods = {
  /**
   * The tenant access token, minted once and reused until shortly before it expires.
   *
   * Single-flight: at startup the panel sync, a card upload and an image download can all need a token
   * before one exists, and without this each would mint its own — three round trips to compute one
   * value, racing to overwrite each other's cache entry.
   */
  async token(this: any) {
    if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.token;
    if (this.tokenRequest) return this.tokenRequest;
    const request = this.mintToken(this.generation ?? 0).finally(() => {
      // Only its own handle: a credential change may already have started a newer exchange.
      if (this.tokenRequest === request) this.tokenRequest = undefined;
    });
    this.tokenRequest = request;
    return request;
  },
  /** One token exchange, as `token` used to do inline. */
  async mintToken(this: any, generation = this.generation ?? 0) {
    const { appId, appSecret } = this.credentials() ?? {};
    if (!appId || !appSecret) throw new FeishuApiError('credentials are not configured', { code: 'no_credentials' });

    const response = await this.fetch(`${this.host}${TOKEN_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json = await response.json().catch(() => undefined);
    if (!response.ok || json?.code !== 0 || !json?.tenant_access_token) {
      throw new FeishuApiError(json?.msg ?? `tenant token request failed (HTTP ${response.status})`, {
        code: json?.code ?? `http_${response.status}`,
        status: response.status,
      });
    }
    const ttl = Number(json.expire) > 0 ? Number(json.expire) * 1_000 : 7_200_000;
    // Minted with credentials that were replaced meanwhile: hand it to the caller that asked, but
    // never cache the old app's token for everyone after.
    if (generation !== (this.generation ?? 0)) return json.tenant_access_token;
    this.cached = {
      token: json.tenant_access_token,
      expiresAt: Date.now() + Math.max(60_000, ttl - TOKEN_EARLY_REFRESH_MS),
    };
    return this.cached.token;
  },
  /** Drop the cached token, so a credential change takes effect on the next call. */
  forgetToken(this: any) {
    this.generation = (this.generation ?? 0) + 1;
    this.cached = undefined;
    // An exchange already in flight belongs to the old credentials; dropping the handle means the
    // next call mints a fresh one instead of adopting the old app's token.
    this.tokenRequest = undefined;
  },
};
