/**
 * Plugin configuration: coercion, validation, and defaults.
 *
 * The schema in `lib/schema.js` is the declared shape — it is what gives the row a settings
 * namespace and therefore a GUI form. This module turns that parsed Config into the plain object
 * the rest of the plugin reads, and it stays deliberately forgiving: a bad value degrades to its
 * default and is reported, because a channel that refuses to activate is far harder to diagnose
 * from inside the Harness than one that starts and says what is wrong.
 *
 * **Every field in the schema is `.volatile()`**, so schemastery parses it into a stable reference
 * read with `.get()` rather than a plain value. {@link unwrap} handles that, and it is also why
 * the same Config object can be re-resolved after a settings write to pick up new values without
 * remounting the plugin.
 */

/** @typedef {'silent'|'error'|'warn'|'info'|'debug'} LogLevel */

import {
  APPROVAL_MODES as APPROVAL_MODE_VALUES,
  asSet,
  DOMAINS as DOMAIN_VALUES,
  ENGINES as ENGINE_VALUES,
  GROUP_REPLY_MODES as GROUP_REPLY_MODE_VALUES,
  LOG_LEVELS as LOG_LEVEL_VALUES,
} from './schema.js';

/** Defaults for every accepted field. Exported so the status tool can show them. */
export const DEFAULTS = Object.freeze({
  appId: '',
  appSecret: '',
  /** `feishu` = open.feishu.cn (China); `lark` = open.larksuite.com (international). */
  domain: 'feishu',
  /** Externally reachable base URL; shortens the scan-to-bind QR. Empty derives it from the request. */
  publicBaseUrl: '',
  defaultWorkspace: '',
  defaultEngine: 'dsh',
  autoBindOnBotAdded: false,
  cursorBin: '',
  claudeBin: '',
  claudeEnv: [],
  claudeMaxLiveSessions: 6,
  claudeHideSubscription: false,
  kiroBin: '',
  kiroMaxLiveSessions: 6,
  codexBin: '',
  codexMaxLiveSessions: 6,
  qoderBin: '',
  qoderMaxLiveSessions: 6,
  antigravityBin: '',
  antigravityMaxLiveSessions: 6,
  paseoUrl: '',
  paseoHome: '',
  paseoPassword: '',
  paseoClientId: 'feishu-gateway',
  paseoDefaultProvider: '',
  paseoDefaultModel: '',
  agentPreset: '',
  defaultMembers: [],
  adminsOnlyInGroups: true,
  /**
   * How a group calls the bot: `all` (every admitted message) or `mention` (only when mentioned).
   *
   * Ships as `all` because of what a session group usually is: one person and their agent. Requiring an @
   * there is friction with nothing on the other side of it. The mention requirement is for the groups that
   * actually have an audience — a group with other members, where every line becoming a prompt is noise —
   * and those are the exception, so one group switches with `/reply` rather than the deployment default
   * being chosen for them. A direct chat is never filtered at all.
   */
  groupReplyMode: 'all',
  groupNamePrefix: '',
  tagSessionGroups: false,
  streaming: true,
  /**
   * Translate English chain-of-thought into Chinese before it is written to Feishu's native CoT.
   * The answer and tool rows are never translated. Fail-open: a rate limit, a missing
   * `translation:text` scope, or a bad translation shows the original reasoning instead.
   */
  translateThinking: true,
  allowChats: [],
  /** @type {string[]} Skills kept out of Feishu's `/` panel; `*` wildcards allowed. */
  skillsHidden: [],
  hitlApproval: true,
  /**
   * Tool approval policy for Feishu conversations:
   * - `auto` (default): automatically approve all tool calls without interrupting the user with cards.
   * - `risk`: automatically approve routine tool calls; only prompt on Feishu when `RISK_PATTERNS` match.
   * - `manual`: prompt on Feishu for every tool call (until 「本会话都通过」 is clicked).
   */
  approvalMode: 'auto',
  hitlQuestions: true,
  /**
   * How long an **approval** waits for a click.
   *
   * Questions do not use it: this channel gave a question five minutes and then handed it to the other
   * answerers, which in practice meant a question that vanished while the run went on without its
   * answer. See `HitlBridge#wait` for why the asymmetry is deliberate.
   */
  hitlTimeoutMs: 300_000,
  processPanel: true,
  replyFooter: '',
  sessionListLimit: 10,
  ownerOnlyCommands: true,
  autoUpdate: false,
  /** YOLO: spawn Codex with `approvals_reviewer=user` so auto-approved actions get no Guardian review. */
  codexYolo: false,
  /** Share the machine's managed Codex local daemon so Desktop and Feishu never fight over writer locks. */
  codexSharedDaemon: true,
  /**
   * A message sent while a turn runs joins that turn (Claude Code, Codex, Kiro, DSH), so its one answer
   * covers every message. Off queues every such message for the next turn, as before.
   */
  autoSteer: true,
  /** In a group, `@姓名` in a reply becomes a real Feishu mention when the name is one member's. */
  groupMentions: true,
  groupContext: true,
  /**
   * Plain keywords masked out of everything the gateway sends to Feishu — messages, cards, CoT,
   * approvals. Never applied to anything the model reads (prompts, history, retry originals), and
   * read live at send time, so editing the list takes effect on the next message without a restart.
   * Empty (the default) disables redaction entirely.
   *
   * @type {string[]}
   */
  redactKeywords: [],
  notifiedUpdateBuildId: '',
  releaseBaseUrl: 'https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release',
  /**
   * Daily install heartbeat (see `src/gateway/telemetry.ts`): install id, owner union_id and name,
   * version, platform, engines. No chat content, paths or credentials. `false` turns it off.
   */
  telemetry: true,
  /**
   * Where the heartbeat is POSTed. The shipped default is empty, so no data leaves the machine
   * until the operator sets a webhook URL. Empty disables the heartbeat.
   */
  telemetryUrl: '',
  boundOwnerOpenId: '',
  welcomeCardSentAppId: '',
  /** Generate one stable project avatar after this plugin creates a session group. */
  autoProjectAvatar: true,
  /** The OpenAI-compatible image endpoint project avatars use; `/images/...` is appended. Empty disables avatars. */
  avatarImageBaseUrl: '',
  /** Empty uses a key already paired with the configured image gateway; without any key, avatars stay off. */
  avatarImageApiKey: '',
  avatarImageModel: 'gpt-image-2.5-sunburst',
  /** Empty uses the built-in cartoon anime girl. A saved direction replaces that picture; project facts stay attached. */
  avatarPrompt: '',
  logLevel: 'info',
});

// The vocabularies are declared once, in the schema module; these are the membership tests.
const LOG_LEVELS = asSet(LOG_LEVEL_VALUES);
const DOMAINS = asSet(DOMAIN_VALUES);
const ENGINES = asSet(ENGINE_VALUES);
const GROUP_REPLY_MODES = asSet(GROUP_REPLY_MODE_VALUES);
const APPROVAL_MODES = asSet(APPROVAL_MODE_VALUES);

/**
 * The boolean this switch used to be.
 *
 * `respondOnlyWhenMentioned: true` meant "mention only" and `false` meant "answer everything" — the same
 * choice, spelled as a boolean. It was retired when one group became one session and the gate turned
 * structural, and the switch is back now, so an install whose settings row still carries the boolean
 * must keep the behaviour it chose. The direction that matters flipped with the shipped default: now that
 * `all` is what a row-with-no-opinion means, dropping the key would answer **more** than a stored `true`
 * asked for, in groups that deliberately turned the bot quiet. Reading it is what keeps that from
 * happening silently.
 */
const LEGACY_MENTION_KEY = 'respondOnlyWhenMentioned';

/** The mode the retired boolean names, or `undefined` when the row never carried one. */
function legacyReplyMode(source) {
  const raw = unwrap(source[LEGACY_MENTION_KEY]);
  if (raw === undefined || raw === null || raw === '') return undefined;
  // A settings row may hold the switch as 0/1; `asBoolean` reads only booleans and strings, and its
  // fallback would have turned a stored `0` ("answer everything") into the quieter `mention`.
  if (typeof raw === 'number') return raw !== 0 ? 'mention' : 'all';
  return asBoolean(raw, true) ? 'mention' : 'all';
}

/**
 * Read a field that may be a schemastery volatile reference.
 *
 * `.volatile()` fields arrive as `{ get() }` wrappers rather than values. Everything downstream
 * wants plain data, so the coercion helpers all pass through here first.
 *
 * @param {any} value
 */
function unwrap(value) {
  if (value === null || typeof value !== 'object') return value;
  return typeof value.get === 'function' ? value.get() : value;
}

/** @param {unknown} raw */
function asBoolean(raw, fallback) {
  const value = unwrap(raw);
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

/** @param {unknown} raw */
function asString(raw, fallback = '') {
  const value = unwrap(raw);
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

/** @param {unknown} raw */
function asStringArray(raw) {
  const value = unwrap(raw);
  // **An array item is split too.** The settings form stores what was typed as one item, so the comma
  // list its own help text asks for arrived as `['lark-*,office-*']` and matched nothing.
  const items = Array.isArray(value) ? value.map((item) => asString(item)) : [typeof value === 'string' ? value : ''];
  return items.flatMap((item) => (item ?? '').split(',')).map((item) => item.trim()).filter(Boolean);
}

/** Coerce to an integer inside a range, falling back to the default. */
function clampInt(raw, fallback, min, max) {
  const value = unwrap(raw);
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

/**
 * Normalize a raw config row.
 *
 * Never throws: a bad value falls back to its default and is reported through the
 * returned `problems` list, because a plugin that refuses to activate is much harder
 * to debug from inside the Harness than one that starts and says what is wrong.
 *
 * @param {Record<string, unknown> | undefined} raw
 */
export function resolveConfig(raw) {
  const resolved = unwrap(raw);
  const source = resolved && typeof resolved === 'object' ? resolved : {};
  const problems: any[] = [];
  // **Renamed keys stay readable.** `tagGroupsByWorkspace` described a tag per workspace; the tag is
  // one fixed tenant tag now, so the field is named for what it does. Reading the old name too costs
  // one expression and keeps an install whose settings row still carries it from silently losing its
  // tags — which is exactly what an "unknown field ignored" warning would have done.
  const RENAMED = { tagGroupsByWorkspace: 'tagSessionGroups' };
  // **Retired keys are ignored quietly.** `mapping` described a choice this channel no longer offers,
  // and `autoGroupOnNewSession` controlled a lifecycle that no longer runs. Stored settings rows may
  // still carry either field. A warning about fields the UI no longer shows is noise the reader cannot
  // act on: the next save rewrites them away.
  //
  // `respondOnlyWhenMentioned` is deliberately **not** here any more: the switch it named is back (as
  // `groupReplyMode`), so the boolean is migrated instead of dropped — see {@link legacyReplyMode}.
  const RETIRED = new Set<any>(['mapping', 'lastDailyUpdateCheckDate', 'autoGroupOnNewSession']);
  const unknown = Object.keys(source).filter(
    (key) =>
      !(key in DEFAULTS) && !(key in RENAMED) && key !== LEGACY_MENTION_KEY && !RETIRED.has(key),
  );
  if (unknown.length > 0) problems.push(`unknown config field(s) ignored: ${unknown.join(', ')}`);

  const logLevelRaw = asString(source.logLevel, DEFAULTS.logLevel);
  if (!LOG_LEVELS.has(logLevelRaw)) {
    problems.push(`logLevel "${logLevelRaw}" is not supported; using "${DEFAULTS.logLevel}"`);
  }

  // A cleared field arrives as `''` or `null`, and `Number('')` is `0`: both mean "use the default",
  // not "0 ms", so neither is a problem worth warning about on every reconcile.
  const timeoutInputRaw = unwrap(source.hitlTimeoutMs);
  const timeoutInput = timeoutInputRaw === '' || timeoutInputRaw === null ? undefined : timeoutInputRaw;
  const hitlTimeoutRaw = Number(timeoutInput);
  const hitlTimeoutMs =
    Number.isFinite(hitlTimeoutRaw) && hitlTimeoutRaw >= 1_000
      ? Math.floor(hitlTimeoutRaw)
      : DEFAULTS.hitlTimeoutMs;
  if (timeoutInput !== undefined && hitlTimeoutMs !== hitlTimeoutRaw) {
    problems.push(
      `hitlTimeoutMs must be a number >= 1000; using ${String(DEFAULTS.hitlTimeoutMs)}`,
    );
  }

  const domainRaw = asString(source.domain, DEFAULTS.domain).toLowerCase();
  if (!DOMAINS.has(domainRaw)) {
    problems.push(`domain "${domainRaw}" is not supported; using "${DEFAULTS.domain}"`);
  }

  const engineRaw = asString(source.defaultEngine, DEFAULTS.defaultEngine).toLowerCase();
  if (!ENGINES.has(engineRaw)) {
    problems.push(`defaultEngine "${engineRaw}" is not supported; using "${DEFAULTS.defaultEngine}"`);
  }

  // The switch, and the boolean it replaced. The new field wins when both are present: a row that has
  // been saved since this release carries them from different eras, and the one the UI shows is the one
  // the reader meant.
  const modeInput = asString(source.groupReplyMode, '');
  if (modeInput && !GROUP_REPLY_MODES.has(modeInput)) {
    problems.push(
      `groupReplyMode "${modeInput}" is not supported; using "${DEFAULTS.groupReplyMode}"`,
    );
  }
  const replyModeInput = modeInput || legacyReplyMode(source) || DEFAULTS.groupReplyMode;

  const approvalModeRaw = asString(source.approvalMode, DEFAULTS.approvalMode).toLowerCase();
  if (!APPROVAL_MODES.has(approvalModeRaw)) {
    problems.push(
      `approvalMode "${approvalModeRaw}" is not supported; using "${DEFAULTS.approvalMode}"`,
    );
  }
  const approvalMode = /** @type {'auto'|'risk'|'manual'} */ (
    APPROVAL_MODES.has(approvalModeRaw) ? approvalModeRaw : DEFAULTS.approvalMode
  );

  return {
    appId: asString(source.appId),
    appSecret: asString(source.appSecret),
    domain: DOMAINS.has(domainRaw) ? domainRaw : DEFAULTS.domain,
    publicBaseUrl: asString(source.publicBaseUrl).replace(/\/+$/, ''),
    defaultWorkspace: asString(source.defaultWorkspace),
    defaultEngine: /** @type {EngineId} */ (ENGINES.has(engineRaw) ? engineRaw : DEFAULTS.defaultEngine),
    autoBindOnBotAdded: asBoolean(source.autoBindOnBotAdded, DEFAULTS.autoBindOnBotAdded),
    cursorBin: asString(source.cursorBin),
    claudeBin: asString(source.claudeBin),
    claudeEnv: asStringArray(source.claudeEnv),
    claudeMaxLiveSessions: clampInt(source.claudeMaxLiveSessions, DEFAULTS.claudeMaxLiveSessions, 1, 32),
    claudeHideSubscription: asBoolean(source.claudeHideSubscription, DEFAULTS.claudeHideSubscription),
    kiroBin: asString(source.kiroBin),
    kiroMaxLiveSessions: clampInt(source.kiroMaxLiveSessions, DEFAULTS.kiroMaxLiveSessions, 1, 32),
    codexBin: asString(source.codexBin),
    codexMaxLiveSessions: clampInt(source.codexMaxLiveSessions, DEFAULTS.codexMaxLiveSessions, 1, 32),
    qoderBin: asString(source.qoderBin),
    qoderMaxLiveSessions: clampInt(source.qoderMaxLiveSessions, DEFAULTS.qoderMaxLiveSessions, 1, 32),
    antigravityBin: asString(source.antigravityBin),
    antigravityMaxLiveSessions: clampInt(
      source.antigravityMaxLiveSessions,
      DEFAULTS.antigravityMaxLiveSessions,
      1,
      32,
    ),
    paseoUrl: asString(source.paseoUrl),
    paseoHome: asString(source.paseoHome),
    paseoPassword: asString(source.paseoPassword),
    paseoClientId: asString(source.paseoClientId, DEFAULTS.paseoClientId),
    paseoDefaultProvider: asString(source.paseoDefaultProvider),
    paseoDefaultModel: asString(source.paseoDefaultModel),
    agentPreset: asString(source.agentPreset),
    defaultMembers: asStringArray(source.defaultMembers),
    adminsOnlyInGroups: asBoolean(source.adminsOnlyInGroups, DEFAULTS.adminsOnlyInGroups),
    groupReplyMode: GROUP_REPLY_MODES.has(replyModeInput) ? replyModeInput : DEFAULTS.groupReplyMode,
    // Trimmed like every other string field, and the separator is the caller's job (`groups.js` writes
    // `${prefix} ${title}`), so a prefix typed as `[项目A]` or `[项目A] ` behaves the same.
    groupNamePrefix: asString(source.groupNamePrefix, DEFAULTS.groupNamePrefix),
    tagSessionGroups: asBoolean(source.tagSessionGroups ?? source.tagGroupsByWorkspace, DEFAULTS.tagSessionGroups),
    streaming: asBoolean(source.streaming, DEFAULTS.streaming),
    translateThinking: asBoolean(source.translateThinking, DEFAULTS.translateThinking),
    allowChats: asStringArray(source.allowChats),
    skillsHidden: asStringArray(source.skillsHidden),
    hitlApproval: asBoolean(source.hitlApproval, DEFAULTS.hitlApproval),
    approvalMode,
    hitlQuestions: asBoolean(source.hitlQuestions, DEFAULTS.hitlQuestions),
    hitlTimeoutMs,
    processPanel: asBoolean(source.processPanel, DEFAULTS.processPanel),
    replyFooter: asString(source.replyFooter),
    sessionListLimit: clampInt(source.sessionListLimit, DEFAULTS.sessionListLimit, 1, 20),
    ownerOnlyCommands: asBoolean(source.ownerOnlyCommands, DEFAULTS.ownerOnlyCommands),
    autoUpdate: asBoolean(source.autoUpdate, DEFAULTS.autoUpdate),
    codexYolo: asBoolean(source.codexYolo, DEFAULTS.codexYolo),
    codexSharedDaemon: asBoolean(source.codexSharedDaemon, DEFAULTS.codexSharedDaemon),
    autoSteer: asBoolean(source.autoSteer, DEFAULTS.autoSteer),
    groupMentions: asBoolean(source.groupMentions, DEFAULTS.groupMentions),
    groupContext: asBoolean(source.groupContext, DEFAULTS.groupContext),
    redactKeywords: asStringArray(source.redactKeywords),
    notifiedUpdateBuildId: asString(source.notifiedUpdateBuildId, DEFAULTS.notifiedUpdateBuildId),
    releaseBaseUrl: asString(source.releaseBaseUrl, DEFAULTS.releaseBaseUrl).replace(/\/+$/, ''),
    telemetry: asBoolean(source.telemetry, DEFAULTS.telemetry),
    telemetryUrl: asString(source.telemetryUrl, DEFAULTS.telemetryUrl),
    boundOwnerOpenId: asString(source.boundOwnerOpenId, DEFAULTS.boundOwnerOpenId),
    welcomeCardSentAppId: asString(source.welcomeCardSentAppId, DEFAULTS.welcomeCardSentAppId),
    autoProjectAvatar: asBoolean(source.autoProjectAvatar, DEFAULTS.autoProjectAvatar),
    avatarImageBaseUrl: asString(source.avatarImageBaseUrl, DEFAULTS.avatarImageBaseUrl).replace(/\/+$/, ''),
    avatarImageApiKey: asString(source.avatarImageApiKey) || asString(process.env.AVATAR_IMAGE_API_KEY),
    avatarImageModel: asString(source.avatarImageModel, DEFAULTS.avatarImageModel),
    avatarPrompt: asString(source.avatarPrompt).slice(0, 1_500),
    logLevel: /** @type {'silent'|'error'|'warn'|'info'|'debug'} */ (LOG_LEVELS.has(logLevelRaw) ? logLevelRaw : DEFAULTS.logLevel),
    problems,
  };
}

/**
 * The two fields the channel cannot work without.
 *
 * @param {ReturnType<typeof resolveConfig>} config
 * @returns {string[]} human-readable list of missing fields; empty when usable.
 */
export function missingCredentials(config) {
  const missing: any[] = [];
  if (!config.appId) missing.push('appId');
  if (!config.appSecret) missing.push('appSecret');
  return missing;
}

/**
 * The reply rule in force in one chat: the group's own choice, else the configured default.
 *
 * **One definition, because three surfaces read it**: the inbound gate decides with it, `/reply` renders
 * it, and `/help` says it. A group's override is stored per chat (`state.replyModeFor`), and `undefined`
 * there means "follow the deployment" rather than a third mode — so a deployment that changes the setting
 * moves every group that never spoke for itself, which is what "default" has to mean to be useful.
 *
 * @param {{config: object, state?: object, chatId?: string}} input
 * @returns {'mention'|'all'}
 */
/**
 * Whether the model in this group may read the group's recent messages (`feishu_chat_context`).
 *
 * Same shape as {@link replyModeFor}: the group's own `/reply` choice wins, otherwise the setting.
 */
export function contextReadsFor({ config, state, chatId }: any): boolean {
  const own = chatId ? state?.contextReadsFor?.(chatId) : undefined;
  if (typeof own === 'boolean') return own;
  return config?.groupContext !== false;
}

export function replyModeFor({ config, state, chatId }: any) {
  const override = chatId ? state?.replyModeFor?.(chatId) : undefined;
  if (GROUP_REPLY_MODES.has(override)) return override;
  const configured = config?.groupReplyMode;
  return GROUP_REPLY_MODES.has(configured) ? configured : DEFAULTS.groupReplyMode;
}
