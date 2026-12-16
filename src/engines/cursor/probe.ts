/**
 * Cursor Agent CLI Binary, Version, Credential & Browser-Login Probe (`src/engines/cursor/probe.ts`).
 *
 * @module src/engines/cursor/probe
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openSystemBrowser } from '../../shared/browser.js';
import type { EngineSetupStep, EngineStatus } from '../../types/engine.js';
import {
  FAILURE_CACHE_MS,
  IS_WIN,
  resolveExecutable,
  versionCache,
  versionFailureCache,
  warmVersionAsync,
  WIN_LOCAL_APPDATA,
} from '../contract.js';

export const DEFAULT_CURSOR_BINS: string[] = [
  ...(IS_WIN
    ? [
        join(WIN_LOCAL_APPDATA, 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor-agent.cmd'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor-agent.exe'),
        join(WIN_LOCAL_APPDATA, 'cursor-agent', 'cursor-agent.cmd'),
        join(WIN_LOCAL_APPDATA, 'cursor-agent', 'cursor-agent.exe'),
        join(WIN_LOCAL_APPDATA, 'cursor-agent', 'agent.cmd'),
        join(WIN_LOCAL_APPDATA, 'cursor-agent', 'agent.exe'),
        join(homedir(), '.local', 'bin', 'cursor-agent.cmd'),
        join(homedir(), '.local', 'bin', 'cursor-agent.exe'),
        join(homedir(), '.local', 'bin', 'agent.cmd'),
        join(homedir(), '.local', 'bin', 'agent.exe'),
        join(homedir(), '.cursor', 'bin', 'cursor-agent.cmd'),
        join(homedir(), '.cursor', 'bin', 'cursor-agent.exe'),
      ]
    : [
        join(homedir(), '.local', 'bin', 'cursor-agent'),
        join(homedir(), '.local', 'bin', 'agent'),
        join(homedir(), '.cursor', 'bin', 'cursor-agent'),
        '/Applications/Cursor.app/Contents/Resources/app/bin/cursor-agent',
        '/usr/local/bin/cursor-agent',
        '/opt/homebrew/bin/cursor-agent',
        '/usr/bin/cursor-agent',
        '/snap/bin/cursor-agent',
      ]),
  'cursor-agent',
  'agent',
  join(homedir(), '.local', 'bin', IS_WIN ? 'agent.cmd' : 'agent'),
];

const ANSI_STRIP = /\x1B\[[0-9;?]*[A-Za-z]|\x1B\][^\x07]*(?:\x07|\x1B\\)/g;

export function cursorConfigDir(env = process.env): string {
  if (env.CURSOR_CONFIG_DIR?.trim()) return env.CURSOR_CONFIG_DIR.trim();
  if (env.XDG_CONFIG_HOME?.trim()) return join(env.XDG_CONFIG_HOME.trim(), 'cursor');
  return join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), '.cursor');
}

/**
 * Inspect local Cursor CLI authentication state without returning secrets.
 */
export function inspectCursorCredentials({
  env = process.env,
  liveAuthStatus,
}: {
  env?: NodeJS.ProcessEnv;
  liveAuthStatus?: Record<string, any>;
} = {}): {
  authenticated: boolean;
  hasStaticCredentials: boolean;
  detail?: string;
} {
  if (liveAuthStatus && typeof liveAuthStatus.authenticated === 'boolean') {
    return {
      authenticated: liveAuthStatus.authenticated,
      hasStaticCredentials: liveAuthStatus.authenticated,
      detail: liveAuthStatus.detail,
    };
  }

  if (String(env?.CURSOR_API_KEY ?? '').trim() || String(env?.CURSOR_AUTH_TOKEN ?? '').trim()) {
    return {
      authenticated: true,
      hasStaticCredentials: true,
      detail: '已配置 CURSOR_API_KEY',
    };
  }

  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const authPaths = new Set([
    join(cursorConfigDir(env), 'auth.json'),
    join(home, '.cursor', 'auth.json'),
    ...(process.platform === 'win32'
      ? [join(env?.APPDATA?.trim() || join(home, 'AppData', 'Roaming'), 'Cursor', 'auth.json')]
      : [join(env?.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'cursor', 'auth.json')]),
  ]);
  for (const authPath of authPaths) {
    try {
      if (!existsSync(authPath)) continue;
      const parsed = JSON.parse(readFileSync(authPath, 'utf8'));
      if (parsed?.accessToken || parsed?.refreshToken || parsed?.apiKey) {
        return {
          authenticated: true,
          hasStaticCredentials: true,
          detail: '已检测到本机 Cursor 登录凭据',
        };
      }
    } catch {
      // Ignore malformed auth.json
    }
  }

  try {
    const cliConfigPath = join(cursorConfigDir(env), 'cli-config.json');
    if (existsSync(cliConfigPath)) {
      const cfg = JSON.parse(readFileSync(cliConfigPath, 'utf8'));
      const email = typeof cfg?.authInfo?.email === 'string' ? cfg.authInfo.email.trim() : '';
      const userId = cfg?.authInfo?.userId;
      if (email || userId) {
        return {
          authenticated: true,
          hasStaticCredentials: true,
          detail: email ? `已登录 (${email})` : '已检测到 Cursor 登录账号',
        };
      }
    }
  } catch {
    // Ignore unreadable cli-config.json
  }

  return {
    authenticated: false,
    hasStaticCredentials: false,
    detail: '待登录（发消息将自动跳转浏览器登录，也可运行 cursor-agent login）',
  };
}

export function parseCursorLoginUrl(text: string): string | undefined {
  const cleaned = String(text ?? '').replace(ANSI_STRIP, '');
  const match =
    cleaned.match(/https:\/\/(?:[a-z0-9-]+\.)?cursor\.(?:com|sh)\/\S+/i) ||
    cleaned.match(/(?:link|visit|URL)\s*:\s*\n?\s*(https:\/\/\S+)/i);
  const raw = match?.[1] ?? match?.[0];
  return raw ? raw.replace(/[)\].,;!'"]+$/, '') : undefined;
}

export function openCursorBrowserLogin({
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
}): { child: any; ready: Promise<{ url?: string; browserOpened?: boolean }> } {
  const isReal = !env?.NODE_ENV || env.NODE_ENV !== 'test';
  const needsWinCmd = isReal && process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  const spawnCmd = needsWinCmd ? env?.ComSpec || 'cmd.exe' : bin;
  const spawnArgs = needsWinCmd ? ['/d', '/s', '/c', `"${bin}" login`] : ['login'];
  const child = spawnImpl(spawnCmd, spawnArgs, {
    env: { ...env, NO_OPEN_BROWSER: '1', NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(needsWinCmd ? { windowsVerbatimArguments: true } : {}),
  });

  let browserOpened = false;
  const ready = new Promise<{ url?: string; browserOpened?: boolean }>((resolve) => {
    let text = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const url = parseCursorLoginUrl(text);
      if (url && autoOpenBrowser && !browserOpened) {
        browserOpened = openSystemBrowser(url, { env, spawnImpl, onOpen: onBrowserOpen });
      }
      resolve({ ...(url ? { url } : {}), browserOpened });
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    const onData = (chunk: Buffer | string) => {
      text += chunk.toString();
      if (parseCursorLoginUrl(text)) finish();
    };
    child?.stdout?.on?.('data', onData);
    child?.stderr?.on?.('data', onData);
    child?.on?.('error', finish);
    child?.on?.('close', finish);
  });

  const expire = setTimeout(() => {
    try {
      child?.kill?.();
    } catch {
      // Already exited
    }
  }, 10 * 60 * 1000);
  expire.unref?.();
  child?.on?.('close', () => clearTimeout(expire));
  return { child, ready };
}

export function formatCursorLoginMessage(login?: { url?: string }): string {
  if (login?.url) {
    return [
      'Cursor 尚未登录（或登录态已过期）。已在运行网关的电脑上自动打开浏览器进入登录页；若未弹出，请点击下方「打开登录页面」或访问链接完成授权：',
      login.url,
      '完成登录后无需重发，我将自动继续回答本条消息（也可随时点击下方「重试」）。',
    ].join('\n');
  }
  return [
    'Cursor 尚未登录（或登录态已过期）。请在运行网关的电脑终端执行以下命令完成浏览器登录：',
    '`cursor-agent login`',
    '登录完成后点击下方「重试」即可继续。',
  ].join('\n');
}

export function cursorSetupSteps(
  reason: 'missing_cli' | 'unauthenticated' = 'missing_cli',
  platform: NodeJS.Platform = process.platform,
): EngineSetupStep[] {
  const loginStep = {
    text: '在任意聊天发消息会自动拉起浏览器登录；也可在本机终端手动登录',
    command: 'cursor-agent login',
  };
  if (reason === 'unauthenticated') return [loginStep];
  return [
    {
      text: '在本机安装 Cursor CLI（或打开 Cursor IDE 执行 Install cursor-agent command）',
      command: platform === 'win32' ? 'irm https://cursor.com/install?win32=true | iex' : 'curl https://cursor.com/install -fsS | bash',
    },
    loginStep,
  ];
}

/**
 * Probe Cursor Agent CLI installation, version, and login state.
 */
export function probeCursorAgent({
  bin,
  env = process.env,
  liveAuthStatus,
}: {
  bin?: string;
  env?: NodeJS.ProcessEnv;
  liveAuthStatus?: Record<string, any>;
} = {}): EngineStatus {
  const explicitBin = String(bin ?? '').trim();
  const candidates = explicitBin ? [explicitBin] : DEFAULT_CURSOR_BINS;
  const executable =
    explicitBin === 'false' || explicitBin === '/usr/bin/false' || explicitBin === '/bin/false'
      ? undefined
      : resolveExecutable(candidates, env);

  if (!executable) {
    return {
      id: 'cursor',
      name: 'Cursor',
      label: 'Cursor',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      version: undefined,
      binary: undefined,
      reason: '未检测到 cursor-agent CLI',
      detail: '未检测到 cursor-agent CLI',
      setupSteps: cursorSetupSteps('missing_cli'),
      checkedAt: Date.now(),
    };
  }

  let version = versionCache.get(executable);
  if (!version) {
    try {
      const real = existsSync(executable) ? realpathSync(executable) : '';
      const verMatch = real.match(/[\\/]versions[\\/]([0-9]{4}\.[0-9]{2}\.[0-9]{2}-[a-z0-9]+)(?:[\\/]|$)/i);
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
        id: 'cursor',
        name: 'Cursor',
        label: 'Cursor',
        protocol: 'acp',
        online: false,
        installed: true,
        authenticated: false,
        version: undefined,
        binary: executable,
        reason: failed.reason,
        detail: failed.reason,
        checkedAt: Date.now(),
      };
    }
    void warmVersionAsync(executable, env);
    version = 'acp';
  }

  const cred = inspectCursorCredentials({ env, liveAuthStatus });
  const explicitlyLoggedOut = liveAuthStatus?.authenticated === false;
  const authenticated = explicitlyLoggedOut ? false : cred.authenticated || process.platform === 'darwin';

  return {
    id: 'cursor',
    name: 'Cursor',
    label: 'Cursor',
    protocol: 'acp',
    online: true,
    installed: true,
    authenticated,
    version,
    binary: executable,
    reason: undefined,
    ...(authenticated ? {} : { problem: 'auth', setupSteps: cursorSetupSteps('unauthenticated') }),
    detail: authenticated
      ? `ACP 标准协议就绪 · ${cred.detail || executable}`
      : `ACP 标准协议就绪 · ${cred.detail || '待浏览器登录'}`,
    checkedAt: Date.now(),
  };
}
