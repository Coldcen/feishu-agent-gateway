/**
 * Kiro CLI Binary, Version, Credential & Browser-Login Probe (`src/engines/kiro/probe.ts`).
 *
 * @module src/engines/kiro/probe
 */

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openSystemBrowser } from '../../shared/browser.js';
import type { EngineSetupStep, EngineStatus } from '../../types/engine.js';
import {
  buildCliInvocation,
  FAILURE_CACHE_MS,
  IS_WIN,
  resolveExecutable,
  versionCache,
  versionFailureCache,
  warmVersionAsync,
  WIN_LOCAL_APPDATA,
} from '../contract.js';

export const DEFAULT_KIRO_BINS: string[] = [
  ...(IS_WIN
    ? [
        join(homedir(), '.local', 'bin', 'kiro-cli.exe'),
        join(homedir(), '.local', 'bin', 'kiro-cli.cmd'),
        join(homedir(), '.kiro', 'bin', 'kiro-cli.exe'),
        join(homedir(), '.kiro', 'bin', 'kiro-cli.cmd'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'kiro', 'kiro-cli.exe'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'Kiro', 'bin', 'kiro-cli.cmd'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'Kiro', 'bin', 'kiro-cli.exe'),
        join(WIN_LOCAL_APPDATA, 'kiro-cli', 'kiro-cli.exe'),
      ]
    : [
        join(homedir(), '.local', 'bin', 'kiro-cli'),
        join(homedir(), '.kiro', 'bin', 'kiro-cli'),
        '/Applications/Kiro.app/Contents/Resources/app/bin/kiro-cli',
        '/opt/homebrew/bin/kiro-cli',
        '/usr/local/bin/kiro-cli',
        '/usr/bin/kiro-cli',
      ]),
  'kiro-cli',
];

const localRequire = createRequire(import.meta.url);
let cachedSqliteMod: any;

function loadSqliteSync(): any {
  if (cachedSqliteMod !== undefined) return cachedSqliteMod;
  const origWarn = process.emitWarning;
  process.emitWarning = ((warning: any, ...args: any[]) => {
    const msg = typeof warning === 'string' ? warning : warning?.message;
    if (typeof msg === 'string' && msg.includes('SQLite is an experimental feature')) return;
    return (origWarn as any).call(process, warning, ...args);
  }) as typeof process.emitWarning;
  try {
    cachedSqliteMod = localRequire('node:sqlite');
  } catch {
    cachedSqliteMod = null;
  } finally {
    process.emitWarning = origWarn;
  }
  return cachedSqliteMod;
}

interface KiroSqliteAuthMeta {
  dbFound: boolean;
  hasToken: boolean;
  startUrl?: string;
  region?: string;
}

const kiroSqliteCache = new Map<string, { mtimeMs: number; meta: KiroSqliteAuthMeta }>();

function kiroSqlitePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Application Support', 'kiro-cli', 'data.sqlite3'));
  } else if (process.platform === 'win32') {
    const localApp = env?.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    const roamApp = env?.APPDATA?.trim() || join(home, 'AppData', 'Roaming');
    candidates.push(join(localApp, 'kiro-cli', 'data.sqlite3'), join(roamApp, 'kiro-cli', 'data.sqlite3'));
  } else {
    const dataHome = env?.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
    candidates.push(join(dataHome, 'kiro-cli', 'data.sqlite3'));
  }
  return candidates;
}

function stripJsonQuotes(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === 'string' ? parsed.trim() : s.slice(1, -1).trim();
    } catch {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

function readKiroSqliteAuthMeta(env: NodeJS.ProcessEnv = process.env): KiroSqliteAuthMeta {
  const dbPath = kiroSqlitePaths(env).find((p) => existsSync(p));
  if (!dbPath) return { dbFound: false, hasToken: false };
  try {
    const mtimeMs = statSync(dbPath).mtimeMs;
    const cached = kiroSqliteCache.get(dbPath);
    if (cached && cached.mtimeMs === mtimeMs) return cached.meta;

    const sqlite = loadSqliteSync();
    if (!sqlite?.DatabaseSync) return { dbFound: false, hasToken: false };

    let db: any;
    let hasToken = false;
    let startUrl: string | undefined;
    let region: string | undefined;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      const authRows = db.prepare('SELECT key, value FROM auth_kv').all() ?? [];
      for (const row of authRows) {
        const k = String(row?.key ?? '');
        const v = String(row?.value ?? '');
        if (/token$/i.test(k) && v.trim()) {
          try {
            const parsed = JSON.parse(v);
            if (parsed?.access_token || parsed?.refresh_token) hasToken = true;
            if (!startUrl && typeof parsed?.start_url === 'string' && parsed.start_url.trim()) {
              startUrl = parsed.start_url.trim();
            }
            if (!region && typeof parsed?.region === 'string' && parsed.region.trim()) {
              region = parsed.region.trim();
            }
          } catch {
            hasToken = true;
          }
        }
      }
      const stateRows = db
        .prepare("SELECT key, value FROM state WHERE key IN ('auth.idc.start-url', 'auth.idc.region')")
        .all() ?? [];
      for (const row of stateRows) {
        const val = typeof row?.value === 'string' ? row.value : Buffer.isBuffer(row?.value) ? row.value.toString('utf8') : String(row?.value ?? '');
        if (row?.key === 'auth.idc.start-url' && !startUrl) {
          const clean = stripJsonQuotes(val);
          if (/^https:\/\/\S+/i.test(clean)) startUrl = clean;
        } else if (row?.key === 'auth.idc.region' && !region) {
          const clean = stripJsonQuotes(val);
          if (clean) region = clean;
        }
      }
    } finally {
      try {
        db?.close();
      } catch {}
    }
    const meta: KiroSqliteAuthMeta = {
      dbFound: true,
      hasToken,
      ...(startUrl ? { startUrl } : {}),
      ...(region ? { region } : {}),
    };
    kiroSqliteCache.set(dbPath, { mtimeMs, meta });
    if (kiroSqliteCache.size > 32) {
      kiroSqliteCache.delete(kiroSqliteCache.keys().next().value!);
    }
    return meta;
  } catch {
    return { dbFound: false, hasToken: false };
  }
}

/**
 * Read `~/.kiro/settings/cli.json` synchronously when present.
 */
export function readKiroSettingsSync(env: NodeJS.ProcessEnv = process.env): Record<string, any> | null {
  try {
    const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
    const kiroHome = env?.KIRO_HOME?.trim() || join(home, '.kiro');
    const settingsPath = join(kiroHome, 'settings', 'cli.json');
    if (!existsSync(settingsPath)) return null;
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Inspect local Kiro CLI authentication state (API key, SQLite `auth_kv` tokens, `~/.kiro`, or live ACP status).
 */
export function inspectKiroCredentials({
  env = process.env,
  liveAuthStatus,
}: {
  env?: NodeJS.ProcessEnv;
  liveAuthStatus?: Record<string, any>;
} = {}): {
  authenticated: boolean;
  method?: string;
  detail?: string;
} {
  if (liveAuthStatus && typeof liveAuthStatus.authenticated === 'boolean') {
    return {
      authenticated: liveAuthStatus.authenticated,
      method: liveAuthStatus.method || 'acp',
      detail: liveAuthStatus.detail,
    };
  }

  const apiKey = String(env?.KIRO_API_KEY ?? '').trim();
  if (apiKey) {
    return {
      authenticated: true,
      method: 'api_key',
      detail: '已配置 KIRO_API_KEY',
    };
  }

  const sqliteMeta = readKiroSqliteAuthMeta(env);
  if (sqliteMeta.dbFound) {
    if (sqliteMeta.hasToken) {
      return {
        authenticated: true,
        method: 'cli_login',
        detail: sqliteMeta.startUrl ? `已登录组织账号 (${sqliteMeta.startUrl})` : '已检测到 Kiro 登录凭据',
      };
    }
    return {
      authenticated: false,
      method: 'none',
      detail: '待登录 Kiro 组织账号（发消息将自动跳转浏览器登录）',
    };
  }

  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const kiroHome = env?.KIRO_HOME?.trim() || join(home, '.kiro');
  if (existsSync(kiroHome)) {
    try {
      const entries = readdirSync(kiroHome);
      if (entries.length > 0) {
        return {
          authenticated: true,
          method: 'cli_login',
          detail: '已检测到 ~/.kiro 本地配置与会话目录',
        };
      }
    } catch {
      // Fall through
    }
  }

  const awsSsoCache = join(home, '.aws', 'sso', 'cache');
  if (existsSync(awsSsoCache)) {
    return {
      authenticated: true,
      method: 'aws_sso',
      detail: '已检测到 AWS Builder ID / SSO 缓存',
    };
  }

  return {
    authenticated: true,
    method: 'cli_default',
  };
}

/** Organization Identity Center used when a gateway user has not logged in to Kiro yet. */
const DEFAULT_KIRO_START_URL = 'https://d-906664a3ca.awsapps.com/start';
const DEFAULT_KIRO_REGION = 'us-east-1';

function kiroLoginTarget(env: NodeJS.ProcessEnv = process.env): { startUrl: string; region: string } {
  const explicitUrl = String(env?.KIRO_IDENTITY_PROVIDER || '').trim();
  const explicitRegion = String(env?.KIRO_IDENTITY_REGION || '').trim();
  // kiro-cli writes `auth.idc.start-url` as soon as a login *starts*, so an address stored without a
  // token may be one that never worked — e.g. the wrong default older gateways started logins with,
  // which then kept coming back on every prompt. Only an address that produced a login is reused.
  const meta = !explicitUrl || !explicitRegion ? readKiroSqliteAuthMeta(env) : undefined;
  const stored = meta?.hasToken ? meta : undefined;
  const startUrl = explicitUrl || stored?.startUrl || DEFAULT_KIRO_START_URL;
  const region = explicitRegion || stored?.region || DEFAULT_KIRO_REGION;
  return { startUrl, region };
}

/**
 * Non-interactive organization login.
 *
 * `--license pro` still stops in a terminal and asks the user to confirm the
 * Start URL and Region with Enter, and without a terminal (the gateway's own
 * spawn) it exits with "No region was given … leave out --license". Leaving it
 * out, and passing the provider plus region, prints the device-login URL
 * immediately in both cases.
 */
function kiroLoginArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const { startUrl, region } = kiroLoginTarget(env);
  return ['login', '--identity-provider', startUrl, '--region', region, '--use-device-flow'];
}

export function kiroLoginCommand(env: NodeJS.ProcessEnv = process.env): string {
  return `kiro-cli ${kiroLoginArgs(env).join(' ')}`;
}

export function parseKiroDeviceLogin(text: string): { url?: string; code?: string } {
  const source = String(text || '');
  const url = source.match(/Open this URL:\s*(https:\/\/\S+)/i)?.[1]?.replace(/[)\].,]+$/, '');
  const code = source.match(/(?:^|\n)\s*Code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1];
  return { ...(url ? { url } : {}), ...(code ? { code } : {}) };
}

export function openKiroDeviceLogin({
  bin,
  env = process.env,
  spawnImpl,
  autoOpenBrowser = true,
  onBrowserOpen,
  timeoutMs = 12_000,
}: {
  bin: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl: (...args: any[]) => any;
  autoOpenBrowser?: boolean;
  onBrowserOpen?: (url: string) => void;
  timeoutMs?: number;
}): { child: any; ready: Promise<{ url?: string; code?: string; browserOpened?: boolean }> } {
  // `kiro-cli.cmd` on Windows needs `cmd.exe`; a direct spawn fails with EINVAL.
  const inv = spawnImpl === spawn ? buildCliInvocation(bin, kiroLoginArgs(env)) : null;
  const child = spawnImpl(inv?.cmd ?? bin, inv?.args ?? kiroLoginArgs(env), {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(inv?.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  let browserOpened = false;
  const ready = new Promise<{ url?: string; code?: string; browserOpened?: boolean }>((resolve) => {
    let text = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const parsed = parseKiroDeviceLogin(text);
      if (parsed.url && autoOpenBrowser && !browserOpened) {
        browserOpened = openSystemBrowser(parsed.url, { env, spawnImpl, onOpen: onBrowserOpen });
      }
      resolve({ ...parsed, browserOpened });
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    const onData = (chunk: Buffer | string) => {
      text += chunk.toString();
      if (parseKiroDeviceLogin(text).url) finish();
    };
    child?.stdout?.on?.('data', onData);
    child?.stderr?.on?.('data', onData);
    child?.on?.('error', finish);
    child?.on?.('close', finish);
    try {
      child?.stdin?.write?.('\n\n');
    } catch {
      // Headless login prints the URL without reading these confirms.
    }
  });
  const expire = setTimeout(() => {
    try {
      child?.kill?.();
    } catch {
      // The login process may already have exited.
    }
  }, 10 * 60 * 1000);
  expire.unref?.();
  child?.on?.('close', () => clearTimeout(expire));
  return { child, ready };
}

export function formatKiroLoginMessage(
  login?: { url?: string; code?: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (login?.url) {
    return [
      'Kiro 还没有登录组织账号（或登录已过期）。已在运行网关的电脑上自动打开浏览器进入登录页；若未弹出，请打开下面的链接完成确认：',
      login.url,
      login.code ? `验证码：${login.code}` : '',
      '完成登录后无需重发，我将自动继续回答本条消息（也可随时再发消息或点击「重试」）。',
    ]
      .filter(Boolean)
      .join('\n');
  }
  return [
    'Kiro 还没有登录组织账号。在运行网关的电脑上执行这条命令，它会直接给出登录链接，不用再按回车确认地址和区域：',
    `\`${kiroLoginCommand(env)}\``,
  ].join('\n');
}

/**
 * Actionable setup steps for installing or logging into Kiro CLI.
 */
export function kiroSetupSteps(
  reason: 'missing_cli' | 'unauthenticated' = 'missing_cli',
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): EngineSetupStep[] {
  const installCmd =
    platform === 'win32'
      ? 'irm https://cli.kiro.dev/install.ps1 | iex'
      : 'curl -fsSL https://cli.kiro.dev/install | bash';
  const login = {
    text: '在任意聊天发消息会自动拉起浏览器登录；也可在本机终端手动登录组织账号',
    command: kiroLoginCommand(env),
  };
  if (reason === 'unauthenticated') return [login];
  return [
    {
      text: '在本机终端安装 Kiro CLI（默认安装至 ~/.local/bin/kiro-cli）',
      command: installCmd,
    },
    login,
  ];
}

/**
 * Format a user-facing setup message when Kiro CLI cannot be launched.
 */
export function formatKiroSetup(status?: EngineStatus): string {
  const steps = Array.isArray(status?.setupSteps) && status.setupSteps.length > 0
    ? status.setupSteps
    : kiroSetupSteps(status?.installed ? 'unauthenticated' : 'missing_cli');
  const lines = [
    `Kiro 引擎当前未就绪：${status?.detail || status?.reason || '未检测到 kiro-cli'}`,
    '',
    '请在运行网关的电脑上执行以下步骤：',
    ...steps.map((s, idx) => `${idx + 1}. ${s.text}${s.command ? `\n   \`${s.command}\`` : ''}`),
  ];
  return lines.join('\n');
}

/**
 * Probe local Kiro CLI binary, version, and authentication state.
 */
export function probeKiroAgent({
  bin,
  env = process.env,
  liveAuthStatus,
}: {
  bin?: string;
  env?: NodeJS.ProcessEnv;
  liveAuthStatus?: Record<string, any>;
} = {}): EngineStatus {
  const configuredBin = bin || env?.KIRO_BIN || env?.KIRO_CLI_PATH;
  const candidates = configuredBin ? [configuredBin, ...DEFAULT_KIRO_BINS] : DEFAULT_KIRO_BINS;
  const executable = resolveExecutable(candidates, env);

  if (!executable) {
    return {
      id: 'kiro',
      name: 'Kiro',
      label: 'Kiro',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      version: undefined,
      binary: undefined,
      reason: '未检测到 kiro-cli',
      detail: '未检测到 kiro-cli，请先安装 Kiro CLI',
      setupSteps: kiroSetupSteps('missing_cli', process.platform, env),
      checkedAt: Date.now(),
    };
  }

  let version = versionCache.get(executable);
  if (!version) {
    try {
      const real = existsSync(executable) ? realpathSync(executable) : '';
      const verMatch = real.match(/[\\/]versions?[\\/]v?([0-9]+\.[0-9]+\.[0-9]+[-a-z0-9.]*)(?:[\\/]|$)/i);
      if (verMatch?.[1]) {
        version = verMatch[1];
        versionCache.set(executable, version);
      }
    } catch {
      // Fall back to async --version probe
    }
  }

  if (!version) {
    const failed = versionFailureCache.get(executable);
    if (failed && Date.now() - failed.at < FAILURE_CACHE_MS) {
      return {
        id: 'kiro',
        name: 'Kiro',
        label: 'Kiro',
        protocol: 'acp',
        online: false,
        installed: true,
        authenticated: false,
        version: undefined,
        binary: executable,
        reason: failed.reason,
        detail: failed.reason,
        setupSteps: kiroSetupSteps('missing_cli', process.platform, env),
        checkedAt: Date.now(),
      };
    }
    void warmVersionAsync(executable, env);
    version = 'acp';
  } else {
    version = version.replace(/^kiro(?:-cli)?\s+v?/i, '').trim() || version;
  }

  const creds = inspectKiroCredentials({ env, liveAuthStatus });
  if (!creds.authenticated) {
    return {
      id: 'kiro',
      name: 'Kiro',
      label: 'Kiro',
      protocol: 'acp',
      online: true,
      installed: true,
      authenticated: false,
      version,
      binary: executable,
      reason: creds.detail || '未登录 Kiro 账号',
      detail: creds.detail || '已安装 kiro-cli，但尚未完成账号登录授权',
      setupSteps: kiroSetupSteps('unauthenticated', process.platform, env),
      checkedAt: Date.now(),
    };
  }

  return {
    id: 'kiro',
    name: 'Kiro',
    label: 'Kiro',
    protocol: 'acp',
    online: true,
    installed: true,
    authenticated: true,
    version,
    binary: executable,
    reason: undefined,
    detail: `ACP 标准协议就绪 (${executable})`,
    checkedAt: Date.now(),
  };
}
