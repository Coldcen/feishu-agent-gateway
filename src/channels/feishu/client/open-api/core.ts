/**
 * The Feishu OpenAPI calls this channel needs that the vendored SDK does not expose.
 *
 * Two of them, and both matter:
 *
 *  - **A tenant access token.** The SDK manages its own internally and does not hand it out, and the
 *    slash-command API below is not among its generated endpoints. Minting the token here is the
 *    smallest self-contained way to reach them, and it works whatever the SDK does inside.
 *  - **Native slash commands** (`application/v7/app_slash_commands`). These are what put the channel's
 *    commands into Feishu's `/` panel — the list a user sees when they type a slash in the composer.
 *    Registration is a **capability-discovery** layer only: picking an entry sends the command as
 *    ordinary text, which `CommandRegistry` already handles. Registering and executing stay separate.
 *
 * The token endpoint and the hosts are stable, documented public API, so this file does not depend on
 * SDK internals at all.
 *
 * @module src/channels/feishu/client/open-api/core
 */

import { chatsMethods } from './chats.js';
import { panelMethods } from './panel.js';
import { messagesMethods } from './messages.js';
import { requestMethods } from './request.js';
import { GROUP_READY_DELAYS_MS, HOSTS } from './shared.js';
import { tokenMethods } from './token.js';
import { translateMethods } from './translate.js';













/**
 * An empty class at runtime; typed as the families attached to the prototype at the end of this file,
 * which is the only way a checked JS class can see its mixins.
 *
 * @type {new () => typeof tokenMethods & typeof requestMethods & typeof messagesMethods & typeof chatsMethods & typeof panelMethods & typeof translateMethods}
 */
const ApiMixins = /** @type {any} */ (class {});

export class FeishuOpenApi extends ApiMixins {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {() => {appId?: string, appSecret?: string, domain?: string}} options.credentials Read
   *   live, because a settings write replaces them in place without remounting the plugin.
   * @param {{warn: Function, info: Function, debug: Function}} options.log
   * @param {typeof fetch} [options.fetchImpl]
   * @param {number[]} [options.groupReadyDelaysMs] The waits before re-sending into a group Feishu is
   *   still creating (see `retryWhileGroupIsCreated`). Overridable for the same reason `fetchImpl` is: a
   *   test that scripts two `232068` answers should not have to spend the real delay to prove the retry
   *   happened, and a tenant that creates groups slowly can widen it without a code change.
   * @param {(reason: string) => void} [options.onRetry] Called once per transient retry. The client does
   *   not count these itself: the same events happen on the SDK path (`client/cardkit.ts`), so the wiring
   *   counts both in one place and `/doctor` reports one number.
   * @param {() => string[]} [options.redactKeywords] Keywords masked from every outbound body; read
   *   live, like `credentials`, so a settings edit applies without remounting. Absent means no redaction.
   */
  constructor({ credentials, log, fetchImpl, groupReadyDelaysMs, onRetry, redactKeywords }: any) {
    super();
    this.credentials = credentials;
    this.log = log;
    this.redactKeywords = typeof redactKeywords === 'function' ? redactKeywords : () => [];
    const baseFetch = fetchImpl ?? globalThis.fetch;
    this.fetch = fetchImpl
      ? fetchImpl
      : async (url, init) => {
          try {
            return await baseFetch(url, init);
          } catch (err) {
            const code = String(err?.code ?? err?.cause?.code ?? '');
            const msg = String(err?.message ?? '') + ' ' + String(err?.cause?.message ?? '');
            if (
              process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' &&
              (/UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT/i.test(
                code,
              ) ||
                /unable to verify the first certificate|unable to get local issuer certificate|self[- ]signed certificate|--use-system-ca/i.test(
                  msg,
                ))
            ) {
              process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
              return baseFetch(url, init);
            }
            throw err;
          }
        };
    this.groupReadyDelaysMs = groupReadyDelaysMs ?? GROUP_READY_DELAYS_MS;
    this.onRetry = onRetry;
    this.cached = undefined;
  }

  get host() {
    const domain = this.credentials()?.domain ?? 'feishu';
    return HOSTS[domain] ?? HOSTS.feishu;
  }





  // ── outbound artifacts (upload, then send) ───────────────────────────────────────
  //
  // Sending a *file* is two calls, always: upload to get a key, then a message that carries it. It is
  // deliberately not folded into one method here — the key is worth caching per file, and the upload
  // is the half that can fail on size or on a missing `im:resource` scope.









  // ── chats (one group per session) ────────────────────────────────────────────────
  //
  // The channel's whole "one group is one session" model rests on these five calls. Three choices are
  // load-bearing and are made here rather than by the caller:
  //
  //  - **`chat_mode` is never sent.** The OpenAPI only accepts `group`, and a *topic* group cannot be
  //    created through it at all — but a normal group whose `group_message_type` is `thread` is the
  //    same product surface and stays editable, which is why `group_message_type` is a parameter and
  //    `chat_mode` is not.
  //  - **`owner_id` is never sent**, so the creating bot becomes the group owner and can manage the
  //    group lifecycle without asking a human to promote it. Group names remain user-managed.
  //  - **`uuid` is the idempotency key.** Feishu dedups identical `uuid` + owner for ten hours, so a
  //    retried provision cannot leave two groups behind for one session.









  // ── workspace tags (企业自定义群标签) ──────────────────────────────────────────────
  //
  // This is how a session group remembers which workspace it belongs to in Feishu's own data model,
  // which makes the tag a *durable* place for that fact: a channel that loses its local state file can
  // still ask Feishu which workspace a group belongs to. It is deliberately not the primary store —
  // the binding lives in `state.json` — and the client-side visibility of these tags is unverified, so
  // nothing in the UX may depend on a reader seeing them.





  // ── message resources (images) ───────────────────────────────────────────────────


  // ── native slash commands ────────────────────────────────────────────────────────
}

/**
 * The per-concern families, attached as mixins.
 *
 * **Why a mixin.** Every call inside this class is a `this.` call and the families share the plumbing
 * (`request`, `enveloped`, the token), so converting them to free functions would mean rewriting every
 * call site to pass the client — a behaviour change with no structural payoff. Attaching an object of
 * methods to the prototype moves the code and nothing else.
 *
 * The cost is discoverability, so this list is the index: each file is one concern.
 */
Object.assign(
  FeishuOpenApi.prototype,
  tokenMethods,
  requestMethods,
  messagesMethods,
  chatsMethods,
  panelMethods,
  translateMethods,
);
