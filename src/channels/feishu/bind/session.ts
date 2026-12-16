/**
 * Scan-to-bind: create/authorize a Feishu app through the official device-authorization flow.
 *
 * `registerApp()` (OAuth 2.0 device grant, RFC 8628) hands back a URL the user opens — or scans —
 * on a phone, and resolves with a fresh `appId` / `appSecret` once that user confirms the app in
 * Feishu. Nothing about this is zero-click: the confirmation is the point, and it is the only thing
 * that makes the credentials legitimate.
 *
 * Two design decisions are worth knowing before reading the code.
 *
 * **The secret never leaves the Host.** The SDK returns the credentials here and this module writes
 * them straight into the plugin's own settings namespace with `settings.mutate(ns, ops)` — the same
 * operation shape the browser's form uses. The page only ever polls a non-secret status. That is
 * stricter than the upstream implementation this was ported from (which hands the credentials to the
 * frontend to write back), and it matters here because named `webServer` routes are *not*
 * authenticated: only the index request is gated by the connection's cookie, so anything this
 * session returned over HTTP would be readable by any local caller.
 *
 * **The QR encodes a short link, not the Feishu URL.** The URL `registerApp()` produces carries the
 * whole addons payload (tenant and user scope lists, events, callbacks) gzip+base64-encoded as a
 * query parameter — roughly 2.2 KB, which is at the very edge of QR capacity and unpleasant to scan.
 * Pointing the QR at `<base>/feishu-channel/bind/qr/<token>` keeps the encoded content around 55
 * bytes, i.e. version 4.
 *
 * That short link is only reachable if `<base>` is. When the Harness is reached over loopback — the
 * default — a phone cannot resolve it, so no QR is offered and the caller is told to set
 * `publicBaseUrl`; the long URL is still returned as a clickable link, which works from the desktop
 * Feishu client.
 *
 * @module src/channels/feishu/bind/session
 */

import { randomBytes } from 'node:crypto';
import tls from 'node:tls';

import { renderQrDataUrl } from '../../../shared/qr.js';

const TLS_CERT_ERROR_CODES = new Set<any>([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_UNTRUSTED',
  'UNABLE_TO_VERIFY_CASCADING_CERT',
]);

function isBindTlsCertError(error) {
  if (!error) return false;
  const codes = [error?.code, error?.cause?.code, error?.cause?.cause?.code].filter(
    (c) => typeof c === 'string',
  );
  if (codes.some((c) => TLS_CERT_ERROR_CODES.has(c))) return true;
  const msg = [error?.message, error?.description, error?.cause?.message]
    .filter((m) => typeof m === 'string')
    .join(' ');
  return /unable to verify the first certificate|unable to get local issuer certificate|self[- ]signed certificate|--use-system-ca/i.test(
    msg,
  );
}

function ensureSystemCaLoaded() {
  try {
    if (
      typeof tls.getCACertificates === 'function' &&
      typeof tls.setDefaultCACertificates === 'function'
    ) {
      const defaultCerts = tls.getCACertificates('default') || [];
      const systemCerts = tls.getCACertificates('system') || [];
      const extraCerts = tls.getCACertificates('extra') || [];
      if (systemCerts.length > 0 || extraCerts.length > 0) {
        tls.setDefaultCACertificates([...new Set<any>([...defaultCerts, ...systemCerts, ...extraCerts])]);
      }
    }
  } catch {}
}

/**
 * The SDK's device-grant entry point, **loaded when a bind actually starts**.
 *
 * This was a static import, which put the whole vendored SDK (axios, ws, protobufjs) on the app's
 * startup path: 136 ms of the entry module's 165 ms, paid before any window is drawn, for a feature
 * that only runs after someone clicks 「扫码绑定」 and scans the code. `start()` stays synchronous — the
 * loader returns a promise, and that is exactly what `registerApp()` returns too — so the state
 * machine, the polling and the injected test seam are all unchanged.
 *
 * @returns {Promise<Function>} The SDK's `registerApp`.
 */
let sdkLoad;
function loadRegisterApp() {
  ensureSystemCaLoaded();
  sdkLoad ??= import('@larksuite/channel').then((module) => module.registerApp);
  return sdkLoad;
}

/** The seam's default: the lazy loader in the same `(options) => Promise` shape as the SDK's own. */
const lazyRegisterApp = (options) => loadRegisterApp().then((register) => register(options));

async function invokeRegisterWithTlsFallback(registerFn, options, log) {
  ensureSystemCaLoaded();
  try {
    return await registerFn(options);
  } catch (error) {
    if (isBindTlsCertError(error) && !options?.signal?.aborted) {
      const code = String(error?.code ?? error?.cause?.code ?? 'TLS_CERT_ERROR');
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      log?.warn?.(
        '检测到企业网络/系统证书链校验限制，已自动启用证书兼容模式并重试飞书扫码绑定',
        { code, error: String(error?.message ?? error) },
      );
      return registerFn(options);
    }
    throw error;
  }
}

/** Path prefix every route of this feature lives under. */
export const BIND_PATH = '/feishu-channel/bind';

/** The longest one attempt may stay in flight; a Feishu device code expires well inside it. */
const ATTEMPT_TIMEOUT_MS = 11 * 60_000;

/**
 * Permissions, events, and callbacks requested when this flow creates an app.
 *
 * Every string here is copied from the upstream channel's curated, review-passed list: it only
 * requests scopes that do not need an enterprise administrator's approval, because a scope that
 * does would strand the user right after they scanned. Kept to what this plugin actually uses —
 * send/receive messages as the bot, read chat metadata for the allowlist, and resolve sender names —
 * plus the two without which the channel is silently broken:
 *
 *  - `im.message.receive_v1`: without it no message ever arrives, and nothing reports an error.
 *  - `card.action.trigger`: without it **every card button silently does nothing**, which would take
 *    out approvals and questions — the whole human-in-the-loop path.
 *  - `application:app_slash_command:read` / `:write`: without them the channel's commands do not
 *    appear in Feishu's `/` panel. The channel still answers the commands when typed, so a missing
 *    scope costs discoverability rather than function.
 *
 * `addons.preset` defaults to true, so these are merged onto the platform's own template.
 */
export const DEFAULT_ADDONS = Object.freeze({
  scopes: {
    tenant: [
      'im:message',
      'im:message:readonly',
      'im:message:send_as_bot',
      'im:message:update',
      'im:message.group_msg',
      'im:message.group_at_msg:readonly',
      'im:message.group_at_msg.include_bot:readonly',
      'im:message.p2p_msg:readonly',
      'im:message.reactions:read',
      'im:message.reactions:write_only',
      'im:message.pins:read',
      'im:message.pins:write_only',
      'im:chat',
      'im:chat:readonly',
      'im:chat.members:read',
      'im:chat.members:write_only',
      'im:chat.members:bot_access',
      'im:chat.top_notice:write_only',
      'im:resource',
      'im:datasync.feed_card.time_sensitive:write',
      'im:user_agent:read',
      // Note: `im:tag:read`, `im:tag:write`, `im:biz_entity_tag_relation:read`, and
      // `im:biz_entity_tag_relation:write` require enterprise admin approval in some tenants,
      // so they are omitted from default zero-approval addons and treated as optional at runtime.
      // Sender-name resolution in the inbox and in group prefixes.
      'contact:user.base:readonly',
      'contact:user.id:readonly',
      // The card entity that every reply is streamed through. **Without these the channel cannot
      // create a card at all** — and because Feishu answers HTTP 200 with a non-zero `code`, the
      // failure surfaces as a missing field rather than as a permission error.
      'cardkit:card:read',
      'cardkit:card:write',
      // The native `/` panel & P2P bot custom menu: registering the channel's commands for discovery.
      // Note: `application:application:patch` is intentionally omitted here because it triggers
      // enterprise admin approval in some tenants; `syncBotCustomMenu` runs opportunistically when granted.
      'application:app_slash_command:read',
      'application:app_slash_command:write',
      'application:bot.menu:write',
      'application:bot.basic_info:read',
    ],
  },
  events: {
    items: {
      tenant: [
        'im.message.receive_v1',
        'im.message.recalled_v1',
        'im.chat.member.bot.added_v1',
        'im.chat.member.bot.deleted_v1',
        'im.chat.updated_v1',
        'im.chat.disbanded_v1',
        'im.chat.access_event.bot_p2p_chat_entered_v1',
        'application.bot.menu_v6',
      ],
    },
  },
  callbacks: {
    items: ['card.action.trigger'],
  },
});

const DEFAULT_APP_PRESET = Object.freeze({
  name: '{user} 的智能体助手',
  desc: '本地多智能体网关（支持 DeepSeek Harness / Cursor / Claude Code / Kiro / Codex）',
});

/**
 * Optional chat-tag permissions that require enterprise administrator approval in Feishu.
 *
 * Omitted from initial scan-to-bind (`DEFAULT_ADDONS`) so first-time bot creation is zero-approval;
 * when not granted, group tagging is automatically skipped at runtime.
 */
export const TAG_APPROVAL_SCOPES = Object.freeze([
  Object.freeze({
    scope: 'im:tag:read',
    name: '查询群标签信息',
    desc: '读取企业自定义群标签元数据',
    requiresApproval: true,
  }),
  Object.freeze({
    scope: 'im:tag:write',
    name: '创建与编辑群标签',
    desc: '创建 DeepSeek Harness / Cursor / Claude Code / Kiro / Codex 及模型名称标签',
    requiresApproval: true,
  }),
  Object.freeze({
    scope: 'im:biz_entity_tag_relation:read',
    name: '查询群与标签绑定关系',
    desc: '读取会话群已绑定的标签列表并反查已有标签 ID',
    requiresApproval: true,
  }),
  Object.freeze({
    scope: 'im:biz_entity_tag_relation:write',
    name: '绑定与解绑会话群标签',
    desc: '为 /new 创建的会话群添加引擎标签与模型标签',
    requiresApproval: true,
  }),
]);

/**
 * Structured checklist of the default zero-approval tenant scopes in `DEFAULT_ADDONS`,
 * grouped by capability for `/update` permission inspection.
 */
export const DEFAULT_PERMISSION_GROUPS = Object.freeze([
  Object.freeze({
    id: 'im_message',
    title: '消息收发与互动',
    requiresApproval: false,
    scopes: Object.freeze([
      Object.freeze({ scope: 'im:message', name: '收发与撤回单聊/群聊消息' }),
      Object.freeze({ scope: 'im:message:send_as_bot', name: '以机器人身份发送消息' }),
      Object.freeze({ scope: 'im:message:update', name: '更新消息内容' }),
      Object.freeze({ scope: 'im:message:readonly', name: '读取单聊与群组消息' }),
      Object.freeze({ scope: 'im:message.group_msg', name: '获取群组消息' }),
      Object.freeze({ scope: 'im:message.group_at_msg:readonly', name: '获取群内用户 @机器人 消息' }),
      Object.freeze({ scope: 'im:message.group_at_msg.include_bot:readonly', name: '获取群内其他机器人 @本机器人 消息' }),
      Object.freeze({ scope: 'im:message.p2p_msg:readonly', name: '读取单聊消息' }),
      Object.freeze({ scope: 'im:message.reactions:read', name: '查看消息表情回复' }),
      Object.freeze({ scope: 'im:message.reactions:write_only', name: '添加与删除表情回复' }),
      Object.freeze({ scope: 'im:message.pins:read', name: '查看群内 Pin 消息' }),
      Object.freeze({ scope: 'im:message.pins:write_only', name: '添加与取消 Pin 消息' }),
    ]),
  }),
  Object.freeze({
    id: 'im_chat',
    title: '群聊管理与置顶横幅',
    requiresApproval: false,
    scopes: Object.freeze([
      Object.freeze({ scope: 'im:chat', name: '创建、获取与更新群信息' }),
      Object.freeze({ scope: 'im:chat:readonly', name: '读取群组基础信息' }),
      Object.freeze({ scope: 'im:chat.members:read', name: '查看群成员列表' }),
      Object.freeze({ scope: 'im:chat.members:write_only', name: '邀请与移除群成员' }),
      Object.freeze({ scope: 'im:chat.members:bot_access', name: '订阅机器人进出群事件' }),
      Object.freeze({ scope: 'im:chat.top_notice:write_only', name: '设置群置顶横幅 (/pin)' }),
    ]),
  }),
  Object.freeze({
    id: 'card_slash',
    title: '流式卡片、快捷指令与机器人菜单',
    requiresApproval: false,
    scopes: Object.freeze([
      Object.freeze({ scope: 'cardkit:card:read', name: '读取卡片实体信息' }),
      Object.freeze({ scope: 'cardkit:card:write', name: '创建与流式更新互动卡片' }),
      Object.freeze({ scope: 'application:app_slash_command:read', name: '查询输入框 / 快捷指令' }),
      Object.freeze({ scope: 'application:app_slash_command:write', name: '同步输入框 / 快捷指令面板' }),
      Object.freeze({ scope: 'application:bot.menu:write', name: '配置单聊机器人自定义菜单' }),
      Object.freeze({ scope: 'application:bot.basic_info:read', name: '获取机器人基础信息' }),
    ]),
  }),
  Object.freeze({
    id: 'media_alert_contact',
    title: '媒体资源、即时提醒与身份识别',
    requiresApproval: false,
    scopes: Object.freeze([
      Object.freeze({ scope: 'im:resource', name: '上传与下载图片/文件附件' }),
      Object.freeze({ scope: 'im:datasync.feed_card.time_sensitive:write', name: '会话「即时提醒」置顶通知' }),
      Object.freeze({ scope: 'im:user_agent:read', name: '识别桌面端/移动端自适应排版' }),
      Object.freeze({ scope: 'contact:user.base:readonly', name: '获取用户基础姓名信息' }),
      Object.freeze({ scope: 'contact:user.id:readonly', name: '解析用户 OpenID' }),
    ]),
  }),
]);

/**
 * In-checklist event subscriptions and card callbacks bundled into `DEFAULT_ADDONS`.
 * Includes `im.message.recalled_v1` (message recall event) so one-click permission sync
 * in `/update` automatically subscribes the bot to message recall events.
 */
export const DEFAULT_EVENT_ITEMS = Object.freeze([
  Object.freeze({ event: 'im.message.receive_v1', name: '接收消息' }),
  Object.freeze({ event: 'im.message.recalled_v1', name: '消息撤回' }),
  Object.freeze({ event: 'im.chat.member.bot.added_v1', name: '机器人进群' }),
  Object.freeze({ event: 'im.chat.member.bot.deleted_v1', name: '机器人移出群' }),
  Object.freeze({ event: 'im.chat.updated_v1', name: '群信息变更' }),
  Object.freeze({ event: 'im.chat.disbanded_v1', name: '群解散' }),
  Object.freeze({ event: 'im.chat.access_event.bot_p2p_chat_entered_v1', name: '进入单聊' }),
  Object.freeze({ event: 'application.bot.menu_v6', name: '机器人自定义菜单点击' }),
  Object.freeze({ event: 'card.action.trigger', name: '卡片交互回调' }),
]);

/**
 * Build the official Feishu Open Platform console URL for applying/approving specific scopes on an app.
 *
 * @param {string} [appId]
 * @param {string[]} [scopes]
 * @param {string} [domain]
 * @returns {string|undefined}
 */
function buildScopeConsoleUrl(appId, scopes: any = [], domain = 'feishu') {
  const cleanAppId = typeof appId === 'string' ? appId.trim() : '';
  if (!cleanAppId) return undefined;
  const openHost = domain === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn';
  if (!Array.isArray(scopes) || scopes.length === 0) {
    return `https://${openHost}/app/${encodeURIComponent(cleanAppId)}/auth`;
  }
  return `https://${openHost}/app/${encodeURIComponent(cleanAppId)}/auth?q=${encodeURIComponent(scopes.join(','))}&op_from=openapi&token_type=tenant`;
}

/**
 * Inspect the current Feishu bot's granted scopes against our permission checklist
 * (`DEFAULT_PERMISSION_GROUPS` + `TAG_APPROVAL_SCOPES`).
 *
 * @param {object} [options]
 * @param {{ listGrantedScopes?: () => Promise<string[]> }} [options.openApi]
 * @param {Record<string, any>} [options.config]
 * @returns {Promise<Record<string, any>>}
 */
export async function inspectBotPermissions({ openApi, config }: any = {}) {
  const appId = typeof config?.appId === 'string' ? config.appId.trim() : '';
  const domain = config?.domain === 'lark' ? 'lark' : 'feishu';
  let grantedSet = null;
  let inspectError;

  if (typeof openApi?.listGrantedScopes === 'function') {
    try {
      const grantedList = await openApi.listGrantedScopes();
      if (Array.isArray(grantedList)) {
        grantedSet = new Set<any>(grantedList);
      }
    } catch (error) {
      inspectError = String(error?.message ?? error);
    }
  }

  const inspected = grantedSet !== null && grantedSet.size > 0;
  let defaultTotal = 0;
  let defaultGrantedCount = 0;
  const defaultMissingScopes: any[] = [];

  const groups = DEFAULT_PERMISSION_GROUPS.map((group) => {
    const items = group.scopes.map((entry) => {
      defaultTotal += 1;
      const granted = inspected ? grantedSet.has(entry.scope) : undefined;
      if (inspected) {
        if (granted) defaultGrantedCount += 1;
        else defaultMissingScopes.push(entry.scope);
      }
      return {
        scope: entry.scope,
        name: entry.name,
        requiresApproval: false,
        granted,
      };
    });
    const grantedCount = inspected ? items.filter((item) => item.granted === true).length : undefined;
    const missingItems = inspected ? items.filter((item) => item.granted === false) : [];
    return {
      id: group.id,
      title: group.title,
      requiresApproval: false,
      totalCount: items.length,
      grantedCount,
      allGranted: inspected ? missingItems.length === 0 : undefined,
      missingItems,
      scopes: items,
    };
  });

  const tagScopes = TAG_APPROVAL_SCOPES.map((entry) => {
    const granted = inspected ? grantedSet.has(entry.scope) : undefined;
    return {
      scope: entry.scope,
      name: entry.name,
      desc: entry.desc,
      requiresApproval: true,
      granted,
    };
  });
  const tagTotal = tagScopes.length;
  const tagGrantedCount = inspected ? tagScopes.filter((item) => item.granted === true).length : undefined;
  const tagMissingScopes = inspected
    ? tagScopes.filter((item) => item.granted === false).map((item) => item.scope)
    : tagScopes.map((item) => item.scope);

  const allKnownScopes = new Set<any>([
    ...DEFAULT_ADDONS.scopes.tenant,
    ...TAG_APPROVAL_SCOPES.map((item) => item.scope),
  ]);
  const extraGrantedScopes = inspected
    ? [...grantedSet].filter((scope) => !allKnownScopes.has(scope))
    : [];

  const allTagScopeNames = TAG_APPROVAL_SCOPES.map((item) => item.scope);
  const tagConsoleUrl = buildScopeConsoleUrl(
    appId,
    tagMissingScopes.length > 0 ? tagMissingScopes : allTagScopeNames,
    domain,
  );
  const missingDefaultConsoleUrl =
    defaultMissingScopes.length > 0 ? buildScopeConsoleUrl(appId, defaultMissingScopes, domain) : undefined;

  return {
    inspected,
    inspectError,
    appId,
    domain,
    defaultTotal,
    defaultGrantedCount,
    defaultMissingScopes,
    allDefaultGranted: inspected ? defaultMissingScopes.length === 0 : undefined,
    tagTotal,
    tagGrantedCount,
    tagMissingScopes,
    allTagGranted: inspected ? tagMissingScopes.length === 0 : undefined,
    extraGrantedScopes,
    groups,
    tagScopes,
    tagConsoleUrl,
    missingDefaultConsoleUrl,
    eventItems: DEFAULT_EVENT_ITEMS,
    eventsCount: DEFAULT_ADDONS.events.items.tenant.length,
    callbacksCount: DEFAULT_ADDONS.callbacks.items.length,
  };
}

/** State machine of one bind attempt. */
const STATES = Object.freeze({
  idle: 'idle',
  waiting: 'waiting',
  scanned: 'scanned',
  done: 'done',
  error: 'error',
  cancelled: 'cancelled',
});

const LOOPBACK = /^(localhost|127\.|\[::1\]|::1$|0\.0\.0\.0$)/i;

/**
 * The authorization host for the international service.
 *
 * The SDK's `domain` option takes a bare host (it defaults to `accounts.feishu.cn`), and the vendored
 * `@larksuite/channel` re-exports neither `Domain` nor anything else that names it — only these twelve
 * symbols: `CommentSurface, LarkChannel, LarkChannelError, createLarkChannel, normalize,
 * normalizeBotAdded, normalizeCardAction, normalizeComment, normalizeMeetingPoll,
 * normalizeMeetingPush, normalizeReaction, registerApp`. Importing a missing named export would fail
 * at link time and take the whole plugin with it, so the host is spelled out.
 *
 * Feishu passes nothing and keeps the SDK default; a Lark tenant is also detected by the SDK itself,
 * which reports `domain_switched` through `onStatusChange`.
 */
const LARK_AUTH_HOST = 'accounts.larksuite.com';

/** Strip one trailing slash so path joining stays predictable. */
const trimBase = (value) => String(value).replace(/\/+$/, '');

/**
 * The externally reachable base URL of this Harness, plus whether a phone could actually fetch it.
 *
 * `publicBaseUrl` wins; otherwise the origin of the request that started the flow is used, which is
 * correct whenever the page itself is served through a public reverse proxy.
 */
export function resolveBase(configured, origin) {
  const base = trimBase(configured || origin || '');
  // Checked before parsing: `new URL('')` throws, which would otherwise report a missing base as a
  // malformed one.
  if (!base) return { base, reachable: false, reason: 'missing' };
  let host = '';
  try {
    host = new URL(base).hostname;
  } catch {
    return { base, reachable: false, reason: 'invalid' };
  }
  const reachable = !LOOPBACK.test(host);
  return { base, reachable, reason: reachable ? undefined : 'loopback' };
}

/**
 * One scan-to-bind attempt.
 *
 * Only one runs at a time: a second `start` while waiting returns the session already in flight, so
 * a double click cannot orphan a device-code poll.
 */
export class BindSession {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {() => Record<string, unknown>} options.getConfig Current plugin config (volatile values included).
   * @param {{ mutate: Function, describe: Function }} options.settings Host settings service.
   * @param {string} options.namespace Profile entry id that owns the settings namespace.
   * @param {{info: Function, warn: Function, error: Function, debug: Function}} options.log
   * @param {Function} [options.register] The device-flow entry point; injectable so tests can drive
   *   the whole state machine — including the credential hand-off — without a network call. The
   *   upstream implementation is injectable for the same reason. Defaults to the SDK's own
   *   `registerApp`, imported on first use rather than at module load.
   */
  constructor({ getConfig, settings, namespace, log, register }: any) {
    this.getConfig = getConfig;
    this.settings = settings;
    this.namespace = namespace;
    this.log = log;
    this.register = register ?? lazyRegisterApp;
    this.session = { state: STATES.idle, error: null };
    this.controller = undefined;
    this.expiry = undefined;
  }

  /** The current short-link token, if an attempt is waiting. */
  get token() {
    return this.session.token;
  }

  /** Whether an attempt is in flight. */
  get active() {
    return this.session.state === STATES.waiting || this.session.state === STATES.scanned;
  }

  /** The long Feishu URL behind a short-link token, for the hop route. */
  hop(token) {
    if (!token || token !== this.session.token) return undefined;
    return this.session.url;
  }

  /**
   * Start (or join) an attempt.
   *
   * @param {string} origin Scheme and authority of the request that asked for it.
   * @param {{ existingAppId?: string, syncPermissionsOnly?: boolean, createOnly?: boolean }} [options]
   * @returns {Record<string, unknown>} The status snapshot, safe to send to the page.
   */
  start(origin, options: any = {}) {
    // Only an attempt in flight is joined. A finished one is not: 「重新开始」 after binding the wrong
    // tenant is a request for a new attempt, and returning the old result made the button do nothing.
    if (this.active) return this.snapshot();
    clearTimeout(this.expiry);

    const config = this.getConfig() ?? {};
    const targetAppId =
      typeof options.existingAppId === 'string' && options.existingAppId.trim()
        ? options.existingAppId.trim()
        : options.syncPermissionsOnly && typeof config.appId === 'string' && config.appId.trim()
          ? config.appId.trim()
          : '';
    const { base, reachable, reason } = resolveBase(config.publicBaseUrl, origin);
    const token = randomBytes(9).toString('base64url');
    this.session = {
      state: STATES.waiting,
      origin,
      base,
      reachable,
      unreachableReason: reason,
      token,
      status: 'polling',
      error: null,
    };

    const controller = new AbortController();
    this.controller = controller;
    // A backstop for the whole attempt. The SDK's first request has no timeout of its own, so a hung
    // network left the page polling 「等待扫码」 forever; a device code never outlives this anyway.
    this.expiry = setTimeout(() => {
      if (this.session.token !== token || !this.active) return;
      controller.abort();
      this.session = { state: STATES.error, error: { code: 'expired_token', message: 'the attempt timed out' } };
    }, ATTEMPT_TIMEOUT_MS);
    this.expiry.unref?.();

    this.log.info('starting scan-to-bind', {
      base: base || '(none)',
      reachable: String(reachable),
      mode: targetAppId ? `existing-app(${targetAppId})` : options.createOnly === true ? 'create-only' : 'create-or-select-existing',
    });

    void invokeRegisterWithTlsFallback(
      this.register,
      {
        // Omitted for Feishu so the SDK keeps its default; Lark is explicit.
        ...(config.domain === 'lark' ? { domain: LARK_AUTH_HOST } : {}),
        source: 'dsh-plugin-feishu',
        signal: controller.signal,
        ...(targetAppId
          ? { appId: targetAppId }
          : options.createOnly === true
            ? { createOnly: true }
            : {}),
        appPreset: DEFAULT_APP_PRESET,
        addons: DEFAULT_ADDONS,
        onQRCodeReady: (info) => {
          if (this.session.token !== token) return; // a newer attempt superseded this one
          this.session.url = info?.url;
          this.session.expireIn = info?.expireIn;
          this.log.debug('scan-to-bind QR ready', { expiresInSec: info?.expireIn });
        },
        onStatusChange: (info) => {
          if (this.session.token !== token) return;
          this.session.status = info?.status ?? this.session.status;
          if (info?.interval !== undefined) this.session.interval = info.interval;
          if (info?.status === 'slow_down') {
            this.log.debug('scan-to-bind is being rate limited', { pollIntervalSec: info.interval });
          }
        },
      },
      this.log,
    )
      .then(async (result) => {
        if (this.session.token !== token) return;
        await this.persist(result, token);
      })
      .catch((error) => {
        if (this.session.token !== token) return;
        const code = typeof error?.code === 'string' ? error.code : 'unknown';
        if (code === 'abort' || controller.signal.aborted) {
          this.session = { state: STATES.cancelled, error: null };
          return;
        }
        this.session.state = STATES.error;
        this.session.error = { code, message: String(error?.description ?? error?.message ?? error) };
        this.log.warn('scan-to-bind failed', { error: this.session.error.message, code });
      })
      .finally(() => {
        if (this.controller === controller) this.controller = undefined;
        if (this.session.token === token) clearTimeout(this.expiry);
      });

    return this.snapshot();
  }

  /**
   * Write the freshly issued credentials into this plugin's own settings namespace.
   *
   * `volatile()` fields live in the settings document rather than the profile patch — which is why
   * the same `mutate` operation shape the browser form uses is also the right one here, and why
   * writing them does not need (and must not trigger) a restart.
   */
  async persist(result, token = this.session.token) {
    const appId = result?.client_id;
    const appSecret = result?.client_secret;
    if (!appId || !appSecret) {
      this.session.state = STATES.error;
      this.session.error = { code: 'incomplete', message: 'the flow resolved without credentials' };
      return;
    }
    const ownerOpenId =
      typeof result?.user_info?.open_id === 'string' ? result.user_info.open_id.trim() : '';
    const ops: any[] = [
      { op: 'set', path: ['appId'], value: appId },
      { op: 'set', path: ['appSecret'], value: appSecret },
    ];
    if (ownerOpenId && ownerOpenId.startsWith('ou_')) {
      const currentConfig = this.getConfig?.() ?? {};
      const existingMembers = Array.isArray(currentConfig.defaultMembers)
        ? currentConfig.defaultMembers.filter((m) => typeof m === 'string' && m.trim())
        : [];
      const mergedMembers: any[] = [...new Set<any>([ownerOpenId, ...existingMembers])];
      ops.push({ op: 'set', path: ['defaultMembers'], value: mergedMembers });
      ops.push({ op: 'set', path: ['boundOwnerOpenId'], value: ownerOpenId });
    }
    try {
      await this.settings.mutate(this.namespace, ops);
      // Cancelled or restarted while the write was in flight: the credentials are in, but this
      // outcome belongs to an attempt the page is no longer showing.
      if (this.session.token !== token) return;
      this.session.state = STATES.done;
      this.session.finishAt = Date.now();
      this.session.appId = appId;
      this.session.brand = result?.user_info?.tenant_brand;
      this.session.ownerOpenId = ownerOpenId || undefined;
      // Deliberately never logged, not even at debug: this is the one value that must not leak.
      delete result.client_secret;
      this.log.info('scan-to-bind completed', {
        namespace: this.namespace,
        ...(ownerOpenId ? { ownerOpenId } : {}),
      });
    } catch (error) {
      this.session.state = STATES.error;
      this.session.error = { code: 'write-failed', message: String(error?.message ?? error) };
      this.log.warn('scan-to-bind could not write credentials', { error: this.session.error.message });
    }
  }

  /** Cancel an in-flight attempt. */
  cancel() {
    this.controller?.abort();
    this.controller = undefined;
    clearTimeout(this.expiry);
    this.session = { state: STATES.cancelled, error: null };
    return this.snapshot();
  }

  /**
   * The page-facing status.
   *
   * Carries no secret: on success it reports the app id (which the user can see anyway) and nothing
   * else. `qr` is present only when the short link is actually reachable from a phone.
   */
  snapshot() {
    const {
      state,
      url,
      token,
      expireIn,
      status,
      base,
      reachable,
      unreachableReason,
      error,
      appId,
      brand,
      ownerOpenId,
    } = this.session;
    const shortUrl = base && token ? `${base}${BIND_PATH}/qr/${token}` : undefined;
    let qr;
    if (shortUrl && reachable) {
      // **Encoded once per token.** This method answers every status poll — 1.5 s apart, for up to
      // eleven minutes — and the QR is a pure function of the short link, which cannot change while
      // the token lives: re-encoding it was ~1 ms of CPU and a fresh ~12 KB data URL per poll.
      if (this.qrCache?.token === token) {
        qr = this.qrCache.data;
      } else {
        try {
          qr = renderQrDataUrl(shortUrl);
          this.qrCache = { token, data: qr };
        } catch (error_) {
          this.log.warn('scan-to-bind could not encode the QR', { error: String(error_?.message ?? error_) });
        }
      }
    }
    return {
      state,
      status,
      appId,
      brand,
      ownerOpenId,
      error: error ?? null,
      expireIn,
      shortUrl,
      base,
      reachable: Boolean(reachable),
      unreachableReason,
      // The long URL is safe to show: it is the user's own pending authorization link.
      url,
      qr,
    };
  }

  /** Abort anything in flight; used by the plugin's disposer. */
  dispose() {
    this.controller?.abort();
    this.controller = undefined;
    clearTimeout(this.expiry);
    this.session = { state: STATES.idle, error: null };
  }
}

/**
 * Generate an incremental permission-upgrade authorization link for an existing Feishu bot.
 *
 * When `appId` is passed without `createOnly: true`, Feishu's launcher page displays a diff of
 * all scopes, events, and callbacks in `DEFAULT_ADDONS` and lets the user confirm the upgrade in one tap.
 *
 * @param {object} options
 * @param {Record<string, any>} options.config
 * @param {{ info: Function, warn: Function, error: Function, debug: Function }} options.log
 * @param {Function} [options.register]
 * @param {(patch: Record<string, any>) => Promise<any>} [options.onPersist]
 * @returns {Promise<{ url: string, expireIn?: number, cancel: () => void }>}
 */
export async function createPermissionSyncLink({ config, log, register = lazyRegisterApp, onPersist }: any) {
  const appId = typeof config?.appId === 'string' ? config.appId.trim() : '';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
  timeout.unref?.();

  return new Promise<any>((resolve, reject) => {
    let settledUrl = false;
    void invokeRegisterWithTlsFallback(
      register,
      {
        ...(config?.domain === 'lark' ? { domain: LARK_AUTH_HOST } : {}),
        source: 'dsh-plugin-feishu',
        signal: controller.signal,
        ...(appId ? { appId } : {}),
        appPreset: DEFAULT_APP_PRESET,
        addons: DEFAULT_ADDONS,
        onQRCodeReady: (info) => {
          if (settledUrl) return;
          if (info?.url) {
            settledUrl = true;
            resolve({
              url: info.url,
              expireIn: info.expireIn,
              cancel: () => {
                clearTimeout(timeout);
                controller.abort();
              },
            });
          }
        },
      },
      log,
    )
      .then(async (result) => {
        clearTimeout(timeout);
        if (result?.client_id && result?.client_secret && typeof onPersist === 'function') {
          const patch: any = {
            appId: result.client_id,
            appSecret: result.client_secret,
          };
          const ownerOpenId =
            typeof result?.user_info?.open_id === 'string' ? result.user_info.open_id.trim() : '';
          if (ownerOpenId && ownerOpenId.startsWith('ou_')) {
            const existing = Array.isArray(config?.defaultMembers) ? config.defaultMembers : [];
            patch.defaultMembers = [...new Set<any>([ownerOpenId, ...existing])];
            patch.boundOwnerOpenId = ownerOpenId;
          }
          await onPersist(patch);
        }
      })
      .catch((error) => {
        clearTimeout(timeout);
        if (!settledUrl) {
          reject(error);
        } else {
          log?.debug?.('permission sync session ended', { error: String(error?.message ?? error) });
        }
      });
  });
}
