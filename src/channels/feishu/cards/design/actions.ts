/**
 * Card action identities: how a button says what it means, and how a click says it back.
 *
 * Feishu echoes the `behaviors[].value` of a clicked control back verbatim as
 * `CardActionEvent.action.value`. That value is therefore the whole protocol between a rendered
 * card and its handler, and it carries three obligations:
 *
 *  1. **A leading nonce.** `@larksuite/channel` dedupes clicks on the first 128 characters of the
 *     serialized value over a 12-hour window, so two clicks on a rebuilt identical card would be
 *     treated as one. A nonce in the first key, plus a `#nonce` suffix on the action name, makes
 *     every render's value distinct. The suffix is also what lets the receiver strip the nonce
 *     without keeping a table: strip it only when it equals the leading `_`.
 *  2. **Short keys.** The value is serialized into every occurrence of the button, so the card's
 *     byte budget is part of the design. `pg` is `page`, not `page`.
 *  3. **No scope.** The chat and thread come from the click event itself, not from the value — a
 *     value copied between chats must not be able to address the wrong conversation.
 *
 * @module src/channels/feishu/cards/design/actions
 */

/** Feishu `/stop` style control of the running turn. */
export const ACTION_STOP = 'stop';

/** Stop one background task (AIR `asyncTasks`), from the reply card's task panel. */
export const ACTION_BG_TASK_STOP = 'bg_task_stop';

/** The reader's own toggle of the chat's "即时提醒" feed pin, from the reply card's header. */
export const ACTION_FEED_PIN = 'feedpin';
/** Answer a Harness approval request. */
export const ACTION_APPROVE = 'approve';
/** Approve, and stop asking for this tool for the rest of the session. */
export const ACTION_APPROVE_SESSION = 'approve_session';
export const ACTION_REJECT = 'reject';
/** Submit an `ask_user_question` form. */
export const ACTION_QUESTION_SUBMIT = 'qsubmit';
/** `/status` card controls. */
export const ACTION_STATUS = 'status';
/** `/new` conversation picker controls. */
export const ACTION_SESSION = 'session';
/** `/model` picker controls. */
export const ACTION_MODEL = 'model';
/** `/workspace` picker controls. */
export const ACTION_WORKSPACE = 'workspace';
/** `/mode` Agent-preset picker controls. */
export const ACTION_PRESET = 'preset';
/** `/skills` card controls. */
export const ACTION_SKILL = 'skill';
/**
 * Bring an archived session back, from the group that mirrors it.
 *
 * The typed `/unarchive` still exists and still works; this is the same act offered where the reader
 * actually is when they discover the conversation is archived — inside the group, looking at the card
 * that just told them it is read-only. An archived session is deliberately absent from every session
 * list, so its group is the only handle on it, and asking someone to remember a command they have
 * never used is how that handle goes unused.
 */
export const ACTION_UNARCHIVE = 'unarchive';
/** The one operation so far: restore the archived session this group mirrors. */
export const UNARCHIVE_RESTORE = 'restore';
/**
 * The bind ceremony's controls: choosing a workspace, choosing or creating a session, confirming, and
 * unbinding. **One action name for the whole flow** — the steps are one conversation with the reader,
 * and a second name would only split the handler across two `case`s that share every helper.
 */
export const ACTION_BIND = 'bind';

/** Bind-ceremony operations, in the order the reader meets them. */
export const BIND_ENGINE = 'eng';
export const BIND_WORKSPACE = 'ws';
export const BIND_SESSION = 'sess';
export const BIND_NEW = 'new';
export const BIND_QUICK_NEW = 'quick_new';
export const BIND_CONFIRM = 'ok';
export const BIND_BACK = 'back';
export const BIND_DIR_BROWSE = 'dir_browse';
export const BIND_DIR_NATIVE = 'dir_native';
export const BIND_DIR_MKDIR = 'dir_mkdir';
export const BIND_DIR_SELECT = 'dir_select';
/** Bind this group to a new session in the default engine and workspace, in one click. */
export const BIND_DEFAULT = 'default';
/** Toggle binding with defaults on the first message addressed to the bot (`on: 1 | 0`). */
export const BIND_AUTO = 'auto';
export const UNBIND_ASK = 'unbind_ask';
export const UNBIND_CONFIRM = 'unbind_ok';

/**
 * `/q` controls: end this group for good.
 *
 * **A separate action from the bind ceremony's `UNBIND_*`, and it has to be.** Unbinding releases the
 * binding and leaves the chat standing; this destroys the chat. Sharing an action name would put two
 * outcomes with opposite reversibility behind one handler and one confirmation card, and the card is
 * the only place the difference can be said in words the reader will actually read.
 */
export const ACTION_DISBAND = 'disband';
/** The confirmation card's two answers. */
export const DISBAND_CONFIRM = 'disband_ok';
export const DISBAND_CANCEL = 'disband_back';
/** `/q`'s default answer: archive the session, keep the group. */
export const DISBAND_RELEASE = 'disband_keep';
/** The step between `/q` and destroying the chat: a second card that says only that. */
export const DISBAND_DESTROY_ASK = 'disband_destroy_ask';

/**
 * The running turn's queue of pending messages.
 *
 * A separate action from everything else because the queue is neither the reply nor a command: it is
 * the Host's own inbox for one session, and its two gestures are the Host's own queue verbs. `steer`
 * moves the message into the running turn at its next step boundary; `remove` cancels it. There is
 * deliberately no `edit` — deleting and retyping is faster than any form a chat card can offer.
 */
export const ACTION_QUEUE = 'queue';
export const QUEUE_STEER = 'steer';
export const QUEUE_REMOVE = 'remove';
export const QUEUE_EDIT = 'edit';
export const QUEUE_EDIT_SUBMIT = 'edit_submit';
export const QUEUE_EDIT_STEER = 'edit_steer';

/**
 * The session's durable goal, and the two gestures the strip offers.
 *
 * `pause` stops automatic continuation and keeps the state; `resume` re-arms it. There is no `edit` —
 * a durable objective needs a text input, and a chat card has none — and no `clear`, which destroys
 * something that outlives the turn: the same reason `/q` asks twice.
 */
export const ACTION_GOAL = 'goal';
export const GOAL_PAUSE = 'pause';
export const GOAL_RESUME = 'resume';

/** `/menu` (and `/status`) operations. */
export const STATUS_REFRESH = 'refresh';
export const STATUS_COMPACT = 'compact';
export const STATUS_MODEL = 'model';
export const STATUS_DOCTOR = 'doctor';

/** Conversation-list operations. */
export const SESSION_SWITCH = 'switch';
export const SESSION_ARCHIVE = 'archive';
export const SESSION_HISTORY = 'history';
export const SESSION_REFRESH = 'refresh';
/** Archive the bound session and start a fresh one. */
export const SESSION_NEW = 'new';
/** Expand or page a workspace on the merged place card. Does not switch the conversation. */
export const SESSION_OPEN = 'open';
/** Open or navigate the in-card local directory browser & preview. */
export const SESSION_DIR_BROWSE = 'dir_browse';
/** Trigger native OS folder selection dialog on the gateway host. */
export const SESSION_DIR_NATIVE = 'dir_native';
/** Create a new subdirectory from the directory browser form and preview it. */
export const SESSION_DIR_MKDIR = 'dir_mkdir';
/** Confirm and enter the previewed directory as a workspace. */
export const SESSION_DIR_SELECT = 'dir_select';
/** Switch the active backend engine (`dsh` | `cursor`) in-place inside `/workspace` and redraw its sessions. */
export const SESSION_ENGINE = 'engine';

/** `/model` operations. */
export const MODEL_VIEW = 'view';
export const MODEL_SELECT = 'select';
export const MODEL_RESET = 'reset';

/** `/workspace` operations. */
export const WORKSPACE_SWITCH = 'switch';
export const WORKSPACE_REFRESH = 'refresh';
export const WORKSPACE_REMOVE = 'remove';

/** `/mode` (Agent preset) operations. */
export const PRESET_SELECT = 'select';
export const PRESET_VIEW = 'view';
/** Toggle Codex YOLO (no Guardian review) from the run-mode card. System-owner gated. */
export const PRESET_YOLO = 'yolo-toggle';

/** `/engine` (backend agent engine) picker controls. */
export const ACTION_ENGINE = 'engine';
export const ENGINE_VIEW = 'view';
export const ENGINE_SELECT = 'select';
export const ENGINE_DEFAULT = 'default';

/** `/skills` operations. */
export const SKILL_VIEW = 'view';
export const SKILL_SYNC = 'sync';

/**
 * `/cli` controls: bind the local Feishu CLI to this app, start a user login, verify it, and check
 * the bot's permissions.
 *
 * One action for the whole card. `d` on the login op picks the domain set (`base`). `s` asks for one
 * missing scope. The device code never rides in the button value.
 */
export const ACTION_CLI = 'cli';
export const CLI_VIEW = 'view';
export const CLI_BIND = 'bind';
export const CLI_LOGIN = 'login';
export const CLI_VERIFY = 'verify';
export const CLI_REFRESH = 'refresh';
export const CLI_PERMS = 'perms';

/**
 * `/env` card controls: the gateway's base environment and the engines on this machine.
 *
 * `ENV_INSTALL` runs a dependency's install command on the gateway host, so it is a system-owner act
 * and refused outright while no owner is bound. `d` names the dependency (`shared/dependencies.ts`).
 */
export const ACTION_ENV = 'env';
export const ENV_VIEW = 'view';
export const ENV_INSTALL = 'install';

/**
 * `/update` card controls: check, perform self-update, toggle auto-update. `perms` is still accepted
 * from cards drawn before the permission check moved to `/cli`.
 */
export const ACTION_UPDATE = 'update';
export const UPDATE_VIEW = 'view';
export const UPDATE_RUN = 'run';
export const UPDATE_AUTO = 'auto';
export const UPDATE_PERMS = 'perms';

/**
 * `/settings` controls: one row's value, one section's text form, or a jump to the card that owns it.
 *
 * `id` names the row (`settings/catalog.ts`), `sec` the section to keep open on the redraw. Every op is
 * a system-owner act: these are deployment-wide settings.
 */
export const ACTION_SETTINGS = 'settings';
export const SETTINGS_VIEW = 'view';
export const SETTINGS_SET = 'set';
export const SETTINGS_FORM = 'form';
export const SETTINGS_LINK = 'link';

/**
 * `/reply` controls: the group reply switch.
 *
 * One operation for all three choices — the two modes and "follow the deployment" — because they are one
 * setting with three states, not three actions. Splitting them would put two doors on the same fact.
 */
export const ACTION_REPLY = 'reply';
export const REPLY_VIEW = 'view';
export const REPLY_SELECT = 'select';

/**
 * `/send` as a chip on a finished reply card: deliver a file the turn just wrote or modified.
 *
 * The button sits inside the reply card itself, so clicking it sends the file as a new message in the
 * chat (or topic) and answers with a toast — never replacing the reply card it was clicked on.
 */
export const ACTION_SEND_FILE = 'send_file';

/**
 * Execute a pending Plan mode `.plan.md` on a finished reply card: switch the session to Agent mode
 * and start a new streaming turn to implement the plan.
 */
export const ACTION_EXECUTE_PLAN = 'execute_plan';

/**
 * Dismiss and remove a control panel card (`/menu`, `/workspace`, `/model`, `/engine`, `/mode`, etc.)
 * from the chat window so it does not clutter the conversation after the user is done with it.
 */
export const ACTION_PANEL_CLOSE = 'panel_close';

/** Round-robin counter mixed into the nonce; only needs to vary, never to be unique alone. */
let nonceSeq = 0;

/**
 * Make a callback value distinct per render.
 *
 * @param {Record<string, unknown>} value Business keys; `action` is required.
 * @returns {Record<string, unknown>} The same keys, with `_` first and `action` suffixed.
 */
export function withNonce(value) {
  nonceSeq = (nonceSeq + 1) % 1_000_000;
  const nonce = `${Date.now().toString(36)}${nonceSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const action = typeof value.action === 'string' ? `${value.action}#${nonce}` : value.action;
  return { _: nonce, ...value, ...(action !== undefined ? { action } : {}) };
}

/**
 * Read a callback value back into its plain form.
 *
 * Strips the `#nonce` suffix from `action` **only** when it matches the leading `_`, which is what
 * the nonce contract in the module doc guarantees. A value without a nonce (an older card, or one
 * built by a test) passes through unchanged.
 *
 * @param {unknown} raw `CardActionEvent.action.value`.
 * @returns {{ action: string, [key: string]: any } | undefined}
 */
export function readAction(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = /** @type {Record<string, unknown>} */ ({ ...raw });
  const action = value.action;
  if (typeof action !== 'string' || !action) return undefined;
  const nonce = value._;
  if (typeof nonce === 'string' && action.endsWith(`#${nonce}`)) {
    value.action = action.slice(0, -(nonce.length + 1));
  }
  delete value._;
  return /** @type {{ action: string }} */ (value);
}


