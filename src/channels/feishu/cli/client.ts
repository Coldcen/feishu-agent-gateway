/**
 * The local `lark-cli` used as this channel's Feishu capability proxy.
 *
 * One Feishu app — the one the gateway already bound — and one named CLI profile that points at it.
 * Bot calls use that app's secret. User calls use a device-flow login started from a card: the click
 * returns a verification URL immediately, and a background `auth login --device-code` stores the user
 * token when the person confirms. This module never opens an event subscription. The gateway already
 * holds the app's only long connection.
 *
 * @module src/channels/feishu/cli/client
 */

import { spawn } from 'node:child_process';
import { buildCliInvocation } from '../../../engines/contract.js';
import { LARK_PROFILE_ENV, parseLarkVersion, setGatewayLarkProfile } from './env.js';
import { findLarkCli, LARK_PROFILE, sameLarkApp, type LarkApp, type LarkProfileBinding } from './profile.js';

/** Scopes the gateway app already carries: messages and the contact fields the channel resolves. */
export const BASE_LOGIN_DOMAINS = Object.freeze(['im', 'contact']);

/**
 * Scopes inside those domains that need tenant-admin approval. A base login that asks for them
 * stalls on approval, so they are only requested one at a time when a call actually needs them.
 */
export const BASE_LOGIN_EXCLUDED_SCOPES = Object.freeze([
  'im:message.send_as_user',
  'im:message:recall',
  'im:chat:create_by_user',
]);

/**
 * The base login as an explicit scope list: the app's enabled `im` / `contact` user scopes, minus
 * the approval-gated ones. Explicit because older CLIs have no `--exclude`.
 *
 * @param {string[]} enabled
 */
export function baseLoginScopes(enabled) {
  const excluded = new Set(BASE_LOGIN_EXCLUDED_SCOPES);
  const prefixes = BASE_LOGIN_DOMAINS.flatMap((domain) => [`${domain}:`, `${domain}.`]);
  const picked = (Array.isArray(enabled) ? enabled : [])
    .map((item) => String(item ?? '').trim())
    .filter((item) => item && !excluded.has(item) && prefixes.some((prefix) => item.startsWith(prefix)));
  return [...new Set(picked)];
}

/** Device codes live 600 s. A link closer than this to expiring is not handed out again. */
const LOGIN_TICKET_TTL_MS = 600_000;
const LOGIN_TICKET_MARGIN_MS = 90_000;

const LOGIN_TIMEOUT_MS = 11 * 60_000;
const CALL_TIMEOUT_MS = 20_000;

class LarkCliError extends Error {
  consoleUrl?: string;
  code: string;
  constructor(message: string, code = 'lark_cli') {
    super(message);
    this.code = code;
  }
}

/** Pull one JSON value out of CLI output that may have a banner around it. */
function parseCliJson(text: string) {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    // fall through
  }
  // A banner can start with a bracket (for example, "[notice]") before the JSON starts.
  for (const match of raw.matchAll(/^\s*([\[{])/gm)) {
    const start = match.index + match[0].length - 1;
    const end = raw.lastIndexOf(match[1] === '{' ? '}' : ']');
    if (end <= start) continue;
    try { return JSON.parse(raw.slice(start, end + 1)); } catch {}
  }
  return undefined;
}

function asUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim()) ? value.trim() : undefined;
}

/**
 * The device-flow ticket, wherever the CLI put it.
 *
 * Field names move between releases. The card only needs an https URL and, when present, the device
 * code the background waiter polls with.
 */
export function extractLoginTicket(text: string) {
  const json = parseCliJson(text);
  const found: { url?: string; deviceCode?: string; consoleUrl?: string; hint?: string; expiresIn?: number } = {};
  const visit = (value, key = '', depth = 0) => {
    if (value == null || depth > 6) return;
    if (typeof value === 'number') {
      if (!found.expiresIn && /^expires?_?in$/i.test(key) && value > 0) found.expiresIn = value;
      return;
    }
    if (typeof value === 'string') {
      const lowered = key.toLowerCase();
      if (!found.deviceCode && /device/.test(lowered) && /code/.test(lowered) && value.length > 4 && value.length < 512) {
        found.deviceCode = value.trim();
      }
      const url = asUrl(value);
      if (url && /console/.test(lowered)) found.consoleUrl = url;
      else if (url && !found.url && /url|link|verification/.test(lowered)) found.url = url;
      else if (url && !found.consoleUrl && /console/.test(url)) found.consoleUrl = url;
      else if (url && !found.url) found.url = url;
      if (!found.hint && /hint|message|note/.test(lowered) && value.length < 400) found.hint = value.trim();
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey, depth + 1);
    }
  };
  visit(json);
  if (!found.url) {
    const match = String(text ?? '').match(/https?:\/\/[^\s"'<>]+/);
    if (match) found.url = match[0].replace(/[),.;]+$/, '');
  }
  return found;
}

/**
 * Whether `auth status` currently has a usable user token.
 *
 * A cleared token still reports the last user name. The note and `identity: bot` are what say the
 * token is gone.
 */
export function interpretAuthStatus(json) {
  const note = typeof json?.note === 'string' ? json.note : '';
  const identity = typeof json?.identity === 'string' ? json.identity : '';
  const missing = /does not exist|has been cleared|no user logged in|token does not exist/i.test(note);
  const user = json?.identities?.user;
  const userOpenId = [user?.openId, json?.userOpenId].find((value) => typeof value === 'string' && value) ?? '';
  const userName = [user?.userName, json?.userName].find((value) => typeof value === 'string' && value) ?? '';
  const states = [user?.status, user?.tokenStatus, json?.tokenStatus].filter((value) => typeof value === 'string');
  const unavailable = states.some((value) => /^(?:expired|invalid|missing|absent|unavailable|revoked|no[_ -]?token|cleared|logged[_ -]?out|not[_ -]?logged[_ -]?in)$/i.test(value));
  const available = typeof user?.available === 'boolean'
    ? user.available
    : states.some((value) => /^(?:valid|active|available|refreshable|needs_refresh|authenticated)$/i.test(value))
      || identity === 'user' || identity === 'auto';
  return {
    appId: typeof json?.appId === 'string' ? json.appId : '',
    identity,
    userName,
    userOpenId,
    note,
    loggedIn: Boolean(userOpenId) && !missing && !unavailable && available,
  };
}

function redact(text, secret) {
  const raw = String(text ?? '');
  if (!secret) return raw.trim();
  return raw.split(secret).join('[secret]').trim();
}

function cliFailure(result, secret) {
  const ticket = extractLoginTicket(`${result.stdout}\n${result.stderr}`);
  const message = redact(ticket.hint || result.stderr || result.stdout || `lark-cli exited ${result.code}`, secret).slice(0, 500);
  const error = new LarkCliError(message || `lark-cli exited ${result.code}`);
  if (ticket.consoleUrl) error.consoleUrl = ticket.consoleUrl;
  return error;
}

/**
 * @param {object} [options]
 * @param {(args: string[], opts: { profile?: string|false, input?: string, timeoutMs?: number }) => Promise<{code: number, stdout: string, stderr: string}>} [options.run]
 * @param {string} [options.bin]
 */
export class LarkCli {
  [key: string]: any;
  private app: LarkApp = { appId: '', brand: 'feishu' };
  private selected?: string;
  private disposed = false;
  private bindingRevision = 0;
  private binding?: { app: LarkApp; promise: Promise<{ profile: string; created: boolean; appId: string }> };
  private lookup?: { app: LarkApp; promise: Promise<string | undefined> };
  private loginStarting?: { key: string; token: symbol; promise: Promise<ReturnType<LarkCli['pendingView']>> };
  private loginWait?: symbol;

  constructor({
    run, bin, publishBinding,
  }: { run?: Function; bin?: string; publishBinding?: (binding: LarkProfileBinding) => void } = {}) {
    this.run = run ?? ((args, opts) => {
      const executable = findLarkCli('', bin || process.env.LARK_CLI_BIN);
      if (!executable) return Promise.resolve({ code: 127, stdout: '', stderr: '这台机器没有可用的 lark-cli' });
      return spawnLark(executable, args, opts);
    });
    this.publishBinding = publishBinding;
    this.profile = LARK_PROFILE;
    this.pending = null;
    this.loginChild = null;
    /** Called when a card-started login finishes, so the card can replace itself. */
    this.onSettled = undefined;
  }

  /** What the card is allowed to see. The device code stays in this process. */
  pendingView() {
    if (!this.pending) return null;
    return {
      url: this.pending.url,
      state: this.pending.state,
      error: this.pending.error,
      domains: this.pending.domains,
      scopes: this.pending.scopes,
      consoleUrl: this.pending.consoleUrl,
      base: this.pending.base === true,
      // Whether the link can still be opened. A card shows it as a direct jump only while it can.
      live: this.isLive(this.pending),
    };
  }

  isLive(pending, now = Date.now()) {
    if (pending?.state !== 'waiting' || !pending.url) return false;
    return pending.expiresAt == null || pending.expiresAt - now > LOGIN_TICKET_MARGIN_MS;
  }

  /** A base login link that is still waiting and has enough life left to be clicked. */
  hasFreshBaseLogin(now = Date.now()) {
    return Boolean(this.pending?.base && this.isLive(this.pending, now));
  }

  async installed() {
    return Boolean(await this.version());
  }

  /** The CLI's version (`1.0.100`), or undefined when there is no working lark-cli. */
  async version(): Promise<string | undefined> {
    const result = await this.run(['--version'], { profile: false, timeoutMs: 8_000 });
    return result.code === 0 ? parseLarkVersion(`${result.stdout}\n${result.stderr}`) ?? '0.0.0' : undefined;
  }

  async listProfiles() {
    const result = await this.run(['profile', 'list'], { profile: false });
    if (result.code !== 0) throw cliFailure(result, '');
    const json = parseCliJson(result.stdout);
    return Array.isArray(json) ? json : [];
  }

  /** Invalidate the old route and any pending login before applying new credentials. */
  configureApp(appId: unknown, brand?: string): LarkApp {
    if (this.disposed) this.assertCurrentApp(this.app);
    const app: LarkApp = { appId: String(appId ?? '').trim(), brand: brand === 'lark' ? 'lark' : 'feishu' };
    if (sameLarkApp(this.app, app)) return this.app;
    this.app = app;
    this.stopLoginWait();
    this.pending = null;
    this.selected = undefined;
    this.profile = LARK_PROFILE;
    this.publishBinding?.(app);
    return app;
  }

  isCurrentApp(app: LarkApp) {
    return !this.disposed && this.app === app;
  }

  selectedProfile(app: LarkApp) {
    return this.isCurrentApp(app) ? this.selected : undefined;
  }

  private assertCurrentApp(app: LarkApp) {
    if (!this.isCurrentApp(app)) {
      throw new LarkCliError('网关的飞书应用已更新，请重新打开 /cli', 'app_changed');
    }
  }

  private adoptProfile(app: LarkApp, profile?: string) {
    this.assertCurrentApp(app);
    if (this.selected === profile) return;
    this.stopLoginWait();
    this.pending = null;
    this.selected = undefined;
    this.profile = LARK_PROFILE;
    this.publishBinding?.({ ...app, profile });
    this.selected = profile;
    this.profile = profile ?? LARK_PROFILE;
    setGatewayLarkProfile(profile, app.appId);
  }

  private matchProfile(profiles: any[], app: LarkApp): string | undefined {
    const matches = profiles.filter((item) =>
      item?.appId === app.appId && (!item.brand || item.brand === app.brand) && typeof item.name === 'string' && item.name,
    );
    return (matches.find((item) => item.name === this.selected)
      ?? matches.find((item) => item.name === LARK_PROFILE)
      ?? matches.find((item) => item.effective === true)
      ?? matches[0])?.name;
  }

  async resolveAppProfile(app: LarkApp): Promise<string | undefined> {
    this.assertCurrentApp(app);
    if (!app.appId) return undefined;
    const binding = this.binding;
    if (binding?.app === app) return (await binding.promise).profile;
    if (this.lookup?.app === app) return this.lookup.promise;
    const revision = this.bindingRevision;
    const promise = this.listProfiles().then(async (profiles) => {
      this.assertCurrentApp(app);
      if (this.binding?.app === app) return (await this.binding.promise).profile;
      // A bind can finish before an older listing returns.
      if (revision !== this.bindingRevision) return this.selected;
      const profile = this.matchProfile(profiles, app);
      this.adoptProfile(app, profile);
      return profile;
    });
    this.lookup = { app, promise };
    try {
      return await promise;
    } finally {
      if (this.lookup?.promise === promise) this.lookup = undefined;
    }
  }

  /**
   * Point a CLI profile at the gateway app. Does not switch the operator's active profile.
   *
   * @param {{ appId: string, appSecret: string, brand?: string }} credentials
   */
  async bindApp({ appId, appSecret, brand = 'feishu' }, expectedApp?: LarkApp) {
    const id = String(appId ?? '').trim();
    const secret = String(appSecret ?? '').trim();
    if (!id || !secret) throw new LarkCliError('渠道还没有 appId 或 appSecret', 'no_credentials');
    const app = expectedApp ?? this.configureApp(id, brand);
    this.assertCurrentApp(app);
    if (app.appId !== id || app.brand !== (brand === 'lark' ? 'lark' : 'feishu')) {
      throw new LarkCliError('网关的飞书应用已更新，请重新打开 /cli', 'app_changed');
    }
    if (this.binding?.app === app) return this.binding.promise;
    // The real CLI owns a shared config file. Let an older mutation finish before adding a profile.
    this.bindingRevision++;
    const previous = this.binding?.promise;
    const promise = previous
      ? previous.catch(() => undefined).then(() => this.bindProfile(app, secret))
      : this.bindProfile(app, secret);
    this.binding = { app, promise };
    try {
      return await promise;
    } finally {
      if (this.binding?.promise === promise) this.binding = undefined;
    }
  }

  /** A retired gateway instance may no longer publish profiles or update login cards. */
  dispose() {
    this.disposed = true;
    this.stopLoginWait();
    this.pending = null;
  }

  private async bindProfile(app: LarkApp, secret: string) {
    this.assertCurrentApp(app);
    const profiles = await this.listProfiles();
    this.assertCurrentApp(app);
    const existing = this.matchProfile(profiles, app);
    if (existing) {
      this.adoptProfile(app, existing);
      return { profile: existing, created: false, appId: app.appId };
    }
    const names = new Set(profiles.map((item) => item?.name));
    const base = names.has(LARK_PROFILE) ? `${LARK_PROFILE}-${app.appId.replace(/[^a-z0-9_-]/gi, '-').slice(-30)}` : LARK_PROFILE;
    let profile = base;
    for (let i = 2; names.has(profile); i++) profile = `${base}-${i}`;
    const args = ['profile', 'add', '--name', profile, '--app-id', app.appId, '--app-secret-stdin', '--brand', app.brand, '--lang', 'zh'];
    const result = await this.run(args, { profile: false, input: secret, timeoutMs: 30_000 });
    if (result.code !== 0) throw cliFailure(result, secret);
    this.adoptProfile(app, profile);
    return { profile, created: true, appId: app.appId };
  }

  async authStatus(profile = this.profile) {
    const result = await this.run(['auth', 'status', '--json'], { profile });
    if (result.code !== 0) throw cliFailure(result, '');
    return interpretAuthStatus(parseCliJson(result.stdout) ?? {});
  }

  /** Scopes the app has enabled for the current token. A failure leaves the card usable. */
  async authScopes(profile = this.profile) {
    const result = await this.run(['auth', 'scopes', '--format', 'json'], { profile, timeoutMs: 15_000 });
    if (result.code !== 0) return { scopes: [], tokenType: '' };
    const json = parseCliJson(result.stdout) ?? {};
    const scopes = Array.isArray(json.userScopes)
      ? json.userScopes
      : Array.isArray(json.scopes)
        ? json.scopes
        : [];
    return { scopes, tokenType: typeof json.tokenType === 'string' ? json.tokenType : '' };
  }

  /**
   * Start a user device flow and keep polling it in the background.
   *
   * An array is the domain set (`im,contact`). An object may instead carry one missing `scopes`
   * entry, which is how a failed CLI call asks for exactly the permission it hit. `{ base: true }`
   * is the card's base login: the enabled `im` / `contact` scopes without the approval-gated ones,
   * falling back to the domain set when the enabled list cannot be read.
   *
   * @param {string[] | { domains?: string[], scopes?: string[], base?: boolean }} input
   */
  async startLogin(input, { enabledScopes }: { enabledScopes?: string[] } = {}) {
    this.assertCurrentApp(this.app);
    const base = !Array.isArray(input) && input?.base === true;
    const domains = (Array.isArray(input) ? input : input?.domains) ?? [];
    const scopes = (Array.isArray(input) ? [] : input?.scopes) ?? [];
    const profile = this.profile;
    const key = JSON.stringify([profile, base ? 'base' : [domains, scopes]]);
    if (this.loginStarting?.key === key) return this.loginStarting.promise;
    this.stopLoginWait();
    this.pending = null;
    const token = Symbol();
    const promise = Promise.resolve().then(() => this.requestLogin({ base, domains, scopes, profile, enabledScopes, token }));
    this.loginStarting = { key, token, promise };
    try {
      return await promise;
    } finally {
      if (this.loginStarting?.promise === promise) this.loginStarting = undefined;
    }
  }

  private async requestLogin({ base, domains, scopes, profile, enabledScopes, token }) {
    const checkCurrent = () => {
      if (this.loginStarting?.token !== token || this.profile !== profile) {
        throw new LarkCliError('授权请求已更新，请使用最新的授权链接', 'login_superseded');
      }
    };
    checkCurrent();
    if (base) {
      scopes = baseLoginScopes(enabledScopes ?? (await this.authScopes(profile)).scopes);
      domains = scopes.length ? [] : [...BASE_LOGIN_DOMAINS];
    }
    const domainList = domains.map((item) => String(item).trim()).filter(Boolean);
    const scopeList = scopes.map((item) => String(item).trim()).filter((item) => /^[A-Za-z0-9_.:*-]{3,160}$/.test(item));
    if (domainList.length === 0 && scopeList.length === 0) throw new LarkCliError('没有要申请的权限', 'no_domain');
    checkCurrent();
    const args = scopeList.length
      ? ['auth', 'login', '--no-wait', '--json', '--scope', scopeList.join(' ')]
      : ['auth', 'login', '--no-wait', '--json', '--domain', domainList.join(',')];
    const result = await this.run(args, { profile, timeoutMs: 30_000 });
    checkCurrent();
    const ticket = extractLoginTicket(`${result.stdout}\n${result.stderr}`);
    if (result.code !== 0 || !ticket.url) {
      const error = cliFailure(result, '');
      this.pending = {
        url: ticket.url,
        state: 'error',
        error: error.message,
        domains: domainList,
        scopes: scopeList,
        consoleUrl: error.consoleUrl || ticket.consoleUrl,
        base,
      };
      throw error;
    }
    this.pending = {
      url: ticket.url,
      deviceCode: ticket.deviceCode,
      state: ticket.deviceCode ? 'waiting' : 'error',
      domains: domainList,
      scopes: scopeList,
      consoleUrl: ticket.consoleUrl,
      error: ticket.deviceCode ? undefined : '授权链接已生成，但没有 device code，无法在后台收完登录',
      base,
      expiresAt: Date.now() + (ticket.expiresIn > 0 ? ticket.expiresIn * 1000 : LOGIN_TICKET_TTL_MS),
    };
    if (ticket.deviceCode) this.armLoginWait(ticket.deviceCode);
    return this.pendingView();
  }

  stopLoginWait() {
    this.loginStarting = undefined;
    this.loginWait = undefined;
    const child = this.loginChild;
    this.loginChild = null;
    if (child && typeof child.kill === 'function') {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
  }

  armLoginWait(deviceCode) {
    const profile = this.profile;
    const pending = this.pending;
    const wait = Symbol();
    this.loginWait = wait;
    void this.run(['auth', 'login', '--device-code', deviceCode, '--json'], {
      profile,
      timeoutMs: LOGIN_TIMEOUT_MS,
      onChild: (child) => {
        if (this.loginWait === wait) this.loginChild = child;
      },
    })
      .then((result) => {
        if (this.loginWait !== wait || this.pending !== pending || this.profile !== profile) return;
        if (result.code === 0) {
          pending.state = 'done';
          pending.error = undefined;
        } else {
          pending.state = 'error';
          pending.error = cliFailure(result, '').message;
        }
        void Promise.resolve(this.onSettled?.(this.pendingView())).catch(() => undefined);
      })
      .catch((error) => {
        if (this.loginWait !== wait || this.pending !== pending || this.profile !== profile) return;
        pending.state = 'error';
        pending.error = String(error?.message ?? error);
        void Promise.resolve(this.onSettled?.(this.pendingView())).catch(() => undefined);
      })
      .finally(() => {
        if (this.loginWait !== wait) return;
        this.loginWait = undefined;
        this.loginChild = null;
      });
  }
}

/**
 * @param {string} bin
 * @param {string[]} args
 * @param {{ profile?: string|false, input?: string, timeoutMs?: number, onChild?: Function }} [opts]
 */
function spawnLark(bin, args, opts: any = {}) {
  const prefix = opts.profile === false ? [] : ['--profile', opts.profile || LARK_PROFILE];
  const timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS;
  const invocation = buildCliInvocation(bin, [...prefix, ...args]);
  return new Promise((resolve) => {
    // The gateway names its profile with `--profile`. An inherited `LARKSUITE_CLI_PROFILE` (a user who
    // exported one) would otherwise make `profile list` and `profile add` fail validation.
    const { [LARK_PROFILE_ENV]: _inherited, ...env } = process.env;
    const child = spawn(invocation.cmd, invocation.args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...invocation.options,
    });
    opts.onChild?.(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      finish({ code: 124, stdout, stderr: `${stderr}\n超时`.trim() });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error: any) => {
      finish({
        code: error?.code === 'ENOENT' ? 127 : 1,
        stdout,
        stderr: String(error?.message ?? error),
      });
    });
    child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }));
    child.stdin.on('error', () => {}); // An early CLI exit can close the pipe before consuming stdin.
    child.stdin.end(opts.input);
  });
}
