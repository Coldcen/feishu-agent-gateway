/**
 * The one error this client throws, and what it carries.
 *
 * A caller branches on the **code**, not the message: `300313` means the element is gone, `300317` means
 * the card's sequence high-water mark moved, `200860` means the card is past its byte ceiling. Those
 * readings live in `lib/bridge/reply/outcome.js`, which is why the code has to survive the throw intact —
 * an error that only carried a string would push every one of those decisions back into string matching.
 *
 * @module src/channels/feishu/client/open-api/errors
 */

/**
 * `232068` — the group exists but is not ready to receive yet.
 *
 * Named once because **two different clients report it in two different shapes**: the calls this module
 * makes throw a {@link FeishuApiError} (`code` on the error), while the ones going through the vendored
 * SDK (`client/cardkit.ts`) throw the SDK's own error with the business code buried in `response.data.code`.
 * A caller deciding whether to retry has to recognise both, and writing that match twice is how the
 * two paths drift apart.
 */
const GROUP_BEING_CREATED_CODE = 232068;

/**
 * Whether this failure means "the group is still being created" — in either shape.
 *
 * **Only the reading lives here; the retrying does not.** `client/open-api/shared.ts` is where a caller
 * gets the bounded retry, and it deliberately refuses to wrap creation calls (see its comment).
 */
export function isGroupBeingCreated(error) {
  if (error?.isBeingCreated === true) return true;
  return error?.response?.data?.code === GROUP_BEING_CREATED_CODE;
}

/**
 * The console link out of a Feishu scope failure, when the message carries one.
 *
 * **The actionable half of that failure is a URL at the very end of it.** A missing scope answers with a
 * paragraph — `Access denied. One of the following scopes is required: [im:…:write].应用尚未开通所需的
 * 应用身份权限：[…] ，点击链接申请并开通任一权限即可：https://open.feishu.cn/app/<app id>/auth?q=<scope>…`
 * — so printing the message as-is buries the one thing the reader can act on, and truncating it (which is
 * what every card and every diagnostic row does) deletes it outright. Pulling the link out is how a
 * "permission denied" becomes a click.
 *
 * Matched on the console host rather than on the wording: the sentence around it is localised and has
 * changed, the URL has not.
 */
export function scopeGrantLink(text) {
  const match = /https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/app\/[^\s"'）)<>]+/.exec(String(text ?? ''));
  return match ? match[0] : undefined;
}

/** A Feishu OpenAPI failure, carrying the business code so callers can tell cases apart. */
export class FeishuApiError extends Error {
  [key: string]: any;
  constructor(message, /** @type {{code?: any, status?: any}} */ { code, status }: any = {}) {
    super(message);
    this.name = 'FeishuApiError';
    this.code = code;
    this.status = status;
  }

  /** `40000000 command already exists` — another replica created it first. */
  get isAlreadyExists() {
    return this.message.toLowerCase().includes('already exists');
  }

  /** `40000000 command_id not found` — already deleted, so the goal is met. */
  get isNotFound() {
    return this.message.toLowerCase().includes('not found');
  }

  /**
   * `402 duplicate name in tenant` — a tenant tag with this name already exists.
   *
   * **And its id cannot be asked for.** The create API is the only place a name is accepted (`GET` and
   * `PATCH` are by id), so a duplicate is a dead end unless something local already recorded the id —
   * see `GroupManager.resolveGroupTag`. Probed against the live API: the error body carries no
   * `create_tag_fail_reason.duplicate_id`, whatever the documentation's response schema shows.
   */
  get isDuplicateName() {
    return /duplicate name/i.test(this.message);
  }

  /** The app lacks an optional or required OpenAPI scope (`99991672` / `99991663`). */
  get isScopeMissing() {
    return (
      this.code === 99991672 ||
      this.code === 99991663 ||
      /permission|scope|forbidden|access denied|尚未开通|99991672|99991663/i.test(this.message)
    );
  }

  // ── the group lifecycle's own failure vocabulary ─────────────────────────────────
  //
  // Naming these here rather than matching codes at the call site keeps the numbers in one place. **Who
  // reads each one is written down beside it**, because "a classification nobody branches on" is how this
  // repository has grown its worst bugs: `232068` was classified, tested and called by nobody until the
  // first answer in a brand-new group stopped arriving, and `232026` was the same shape until it was
  // wired — it was the one name refusal that fell through to `throw`, and every caller swallowed that.
  //
  // Two of them are still *vocabulary and not a decision*, marked as such rather than left to look like
  // callers; they are kept because deleting a code the platform still sends is how the next person
  // re-derives it (`scripts/groups/failures.mjs` pins all six against the real numbers).

  /** `232023` — the group name or description failed the platform's content review. Read by
   * `lib/bridge/groups/naming.js` (three decisions: probe, title push, marker push). */
  get isNameRejected() {
    return this.code === 232023;
  }

  /** `232026` — a *public* group already uses this name. Private groups may share one. Read by
   * `lib/bridge/groups/naming.js`, which keeps the old name and records `group.name-taken`. */
  get isNameTaken() {
    return this.code === 232026;
  }

  /** `232068` — the group is still being created; the same call succeeds moments later. Read through
   * {@link isGroupBeingCreated}, which `client/open-api/shared.ts`'s retry and `client/cardkit.ts`'s
   * card-id visibility loop both branch on. */
  get isBeingCreated() {
    return this.code === GROUP_BEING_CREATED_CODE;
  }

  /** `232002` / `232016` — this app may not edit this group's information. Read by
   * `lib/bridge/groups/naming.js` (three decisions: probe, title push, marker push). */
  get isRenameForbidden() {
    return this.code === 232002 || this.code === 232016;
  }

  /** `232011` — the operator is not in the chat, which means the bot was removed.
   *
   * **No caller.** Removal is handled by the platform's own event
   * (`im.chat.member.bot.deleted_v1` → `GroupManager.onBotRemoved`), so no send has to read this; it is
   * kept as vocabulary, pinned by the suite, and is the first candidate if the vocabulary is ever
   * trimmed. */
  get isNotInChat() {
    return this.code === 232011;
  }

  /** `99991400` / HTTP 429 — back off until `x-ogw-ratelimit-reset`.
   *
   * **No caller, and that is not the same as "no backoff".** A rate-limited card write lands in the
   * generic branch of `lib/bridge/reply/index.js`, which records `push.failed` and grows the same
   * backoff every other refusal gets; `status` is read here because 429 arrives with **no** business
   * code — the earlier version of this comment justified the status check by an oversized request
   * arriving as HTTP 400, which no code here checks. Kept as vocabulary; if a *per-call* limit ever
   * needs its own delay, this is the name to branch on. */
  get isRateLimited() {
    return this.code === 99991400 || this.status === 429;
  }
}
