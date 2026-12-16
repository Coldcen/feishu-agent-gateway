/**
 * Codex ACP adapter, credential, and setup probe (`src/engines/codex/probe.ts`).
 *
 * The gateway speaks ACP to `@agentclientprotocol/codex-acp`. That adapter starts Codex App Server
 * against the user's own `codex` CLI. Login stays on disk (`~/.codex`) or in
 * `CODEX_API_KEY` / `OPENAI_API_KEY`. The child always runs with `NO_BROWSER=1`.
 *
 * @module src/engines/codex/probe
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EngineSetupStep, EngineStatus } from '../../types/engine.js';
import { IS_WIN, nodeUpgradeSteps, resolveExecutable, versionCache } from '../contract.js';

/**
 * Where the user's own `codex` lives. The gateway never supplies one: it runs whatever the user
 * installed and keeps up to date (npm, Homebrew, the vendor script).
 */
export const DEFAULT_CODEX_BINS: string[] = [
  ...(IS_WIN
    ? [
        join(homedir(), '.local', 'bin', 'codex.exe'),
        join(homedir(), '.local', 'bin', 'codex.cmd'),
        join(homedir(), '.codex', 'bin', 'codex.exe'),
        join(homedir(), 'AppData', 'Roaming', 'npm', 'codex.cmd'),
      ]
    : [
        join(homedir(), '.local', 'bin', 'codex'),
        join(homedir(), '.codex', 'bin', 'codex'),
        '/opt/homebrew/bin/codex',
        '/usr/local/bin/codex',
        '/usr/bin/codex',
      ]),
  'codex',
];

const localRequire = createRequire(import.meta.url);

const GATEWAY_INSTALL_SH =
  'curl -fsSL https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.sh | bash';
const GATEWAY_INSTALL_PS1 =
  'irm https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.ps1 | iex';

/**
 * Codex home. `CODEX_HOME` overrides `~/.codex`.
 */
export function codexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const override = String(env?.CODEX_HOME || '').trim();
  return override || join(home, '.codex');
}

/**
 * Resolve the bundled `@agentclientprotocol/codex-acp` entry, or a `codex-acp` binary on PATH.
 */
export function resolveCodexAdapterEntry(env: NodeJS.ProcessEnv = process.env): {
  entryPath?: string;
  version?: string;
  isBundled?: boolean;
} {
  try {
    const entryPath = localRequire.resolve('@agentclientprotocol/codex-acp/dist/index.js');
    let version = versionCache.get(entryPath);
    if (!version) {
      try {
        const pkgPath = join(dirname(entryPath), '..', 'package.json');
        version = JSON.parse(readFileSync(pkgPath, 'utf8'))?.version;
        if (version) versionCache.set(entryPath, version);
      } catch {
        // Ignore unreadable package metadata.
      }
    }
    return { entryPath, version: version || '2.12.0', isBundled: true };
  } catch {
    const externalBin = resolveExecutable(['codex-acp'], env);
    if (externalBin) {
      return { entryPath: externalBin, version: versionCache.get(externalBin) || 'acp', isBundled: false };
    }
    return {};
  }
}

function isCredentialField(key: string, child: unknown): boolean {
  if (typeof child !== 'string' || !child.trim()) return false;
  const normalized = key.toLowerCase().replace(/-/g, '_');
  if (/(account_id|email|plan|organization|auth_mode|^mode$|^type$)/.test(normalized)) return false;
  return /(token|api_key|apikey|secret)/.test(normalized);
}

/**
 * Whether an auth.json value holds a credential. Walks nested objects and matches token / API-key
 * field names, plus a long secret stored under `tokens` whose key is not account metadata.
 * Never returns the secret.
 */
function credentialPresent(value: unknown, depth = 0): boolean {
  if (depth > 6 || !value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => {
    if (isCredentialField(key, child)) return true;
    const normalized = key.toLowerCase().replace(/-/g, '_');
    if (normalized === 'tokens' && child && typeof child === 'object' && !Array.isArray(child)) {
      return Object.entries(child).some(([childKey, item]) => {
        if (isCredentialField(childKey, item)) return true;
        const childName = childKey.toLowerCase().replace(/-/g, '_');
        if (/(account_id|email|plan|organization|type|mode)/.test(childName)) return false;
        return typeof item === 'string' && item.trim().length >= 16;
      });
    }
    return Boolean(child && typeof child === 'object' && credentialPresent(child, depth + 1));
  });
}

function looksLikeApiKey(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 4) return false;
  return Object.entries(value).some(([key, child]) => {
    const normalized = key.toLowerCase().replace(/-/g, '_');
    if (typeof child === 'string' && child.trim() && /api_key|apikey/.test(normalized)) return true;
    return Boolean(child && typeof child === 'object' && looksLikeApiKey(child, depth + 1));
  });
}

/**
 * Inspect Codex credentials without returning secrets.
 * A non-empty `CODEX_API_KEY` or `OPENAI_API_KEY` wins. Otherwise `auth.json` under Codex home
 * must contain a token or API-key field (`access_token`, `id_token`, `openai_api_key`, or a secret
 * nested under `tokens`). An `auth_mode` alone is not a login.
 */
export function inspectCodexCredentials({
  env = process.env,
}: {
  env?: NodeJS.ProcessEnv;
} = {}): {
  authenticated: boolean;
  kind: 'api_key' | 'account' | 'none';
  detail: string;
} {
  if (String(env?.CODEX_API_KEY || '').trim()) {
    return { authenticated: true, kind: 'api_key', detail: '已配置 CODEX_API_KEY' };
  }
  if (String(env?.OPENAI_API_KEY || '').trim()) {
    return { authenticated: true, kind: 'api_key', detail: '已配置 OPENAI_API_KEY' };
  }
  const homeDir = codexHomeDir(env);
  const configTomlPath = join(homeDir, 'config.toml');
  if (existsSync(configTomlPath)) {
    try {
      const toml = readFileSync(configTomlPath, 'utf8');
      if (/requires_openai_auth\s*=\s*false/i.test(toml) || /experimental_bearer_token\s*=\s*["'][^"']+["']/i.test(toml)) {
        return { authenticated: true, kind: 'api_key', detail: '已配置 Codex 自定义模型网关' };
      }
      const envKeyMatch = toml.match(/^\s*env_key\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/m);
      if (envKeyMatch?.[1] && String(env?.[envKeyMatch[1]] || '').trim()) {
        return { authenticated: true, kind: 'api_key', detail: `已配置网关凭据 (${envKeyMatch[1]})` };
      }
    } catch {
      // Ignore unreadable config.toml
    }
  }
  const authPath = join(homeDir, 'auth.json');
  if (!existsSync(authPath)) {
    return {
      authenticated: false,
      kind: 'none',
      detail: '未登录（在本机终端运行 codex login，或配置 CODEX_API_KEY）',
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(authPath, 'utf8'));
    if (!credentialPresent(parsed)) {
      return {
        authenticated: false,
        kind: 'none',
        detail: '未登录（Codex auth.json 里没有可用凭据）',
      };
    }
    const mode = String(parsed?.auth_mode || parsed?.mode || '').trim().toLowerCase();
    const kind = mode.includes('api') || looksLikeApiKey(parsed) ? 'api_key' : 'account';
    return {
      authenticated: true,
      kind,
      detail: mode ? `已登录（${mode}）` : '已检测到本机 Codex 登录态',
    };
  } catch {
    return { authenticated: false, kind: 'none', detail: '无法读取 Codex auth.json' };
  }
}

/**
 * Setup steps for a Codex status that is not ready, for the current platform only.
 */
export function codexSetupSteps(
  problem: 'node' | 'adapter' | 'binary' | 'auth',
  platform: NodeJS.Platform = process.platform,
): EngineSetupStep[] {
  if (problem === 'node') return nodeUpgradeSteps(platform);
  if (problem === 'adapter') {
    return [
      {
        text: '重新执行网关安装命令（会装上 Codex ACP 适配器）',
        command: platform === 'win32' ? GATEWAY_INSTALL_PS1 : GATEWAY_INSTALL_SH,
      },
    ];
  }
  if (problem === 'binary') {
    return [
      { text: '安装 Codex CLI', command: 'npm install -g @openai/codex' },
      { text: '已装在其他位置时，在网关配置里把 codexBin 设为 codex 可执行文件的完整路径' },
    ];
  }
  return [
    { text: 'ChatGPT 登录：在本机终端运行 codex login（不要从网关进程里弹浏览器）', command: 'codex login' },
    { text: '或设置环境变量 CODEX_API_KEY / OPENAI_API_KEY 后重启网关' },
  ];
}

/**
 * A chat-ready explanation of why Codex cannot run yet.
 */
export function formatCodexSetup(status?: {
  detail?: string;
  setupSteps?: EngineSetupStep[];
}): string {
  const lines: string[] = [`Codex 引擎暂不可用：${status?.detail || '环境未就绪'}。`];
  const steps = Array.isArray(status?.setupSteps) ? status.setupSteps : [];
  if (steps.length > 0) {
    lines.push('', '处理方法（在运行网关的那台电脑上执行）：');
    steps.forEach((step, index) => {
      lines.push(`${index + 1}. ${step.text}`);
      if (step.command) lines.push(`   \`${step.command}\``);
    });
    lines.push('', '处理完后发 /engine 点「刷新」即可看到状态变化。');
  }
  return lines.join('\n');
}

/**
 * Probe the Codex ACP adapter, the CLI it will launch, and whether credentials are present.
 * Installed-but-logged-out stays `online` so the engine card can show the login steps;
 * the driver refuses to spawn a turn until credentials exist (`NO_BROWSER=1`).
 */
export function probeCodexAgent({
  bin,
  env = process.env,
  liveAuthStatus,
}: {
  bin?: string;
  env?: NodeJS.ProcessEnv;
  liveAuthStatus?: Record<string, any>;
} = {}): EngineStatus {
  const nodeMajor = Number.parseInt(String(process.versions?.node ?? '0').split('.')[0], 10) || 0;
  const adapter = resolveCodexAdapterEntry(env);
  const explicitBin = String(bin || '').trim();
  const resolvedExplicitBin = explicitBin ? resolveExecutable([explicitBin], env) : undefined;
  // Only the user's own install: never a copy inside the gateway package
  const cliBinary = explicitBin ? resolvedExplicitBin : resolveExecutable(DEFAULT_CODEX_BINS, env);
  const versions = {
    version: cliBinary
      ? versionCache.get(cliBinary)?.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0]
      : undefined,
    adapterVersion: adapter.version,
  };

  if (nodeMajor < 22) {
    return {
      id: 'codex',
      name: 'Codex',
      label: 'Codex',
      protocol: 'acp',
      online: false,
      installed: Boolean(adapter.entryPath),
      authenticated: false,
      ...versions,
      binary: cliBinary || adapter.entryPath,
      reason: `Codex ACP 适配器要求 Node.js >= 22（当前 v${process.versions.node}）`,
      detail: `需要升级 Node.js >= 22（当前 v${process.versions.node}）`,
      problem: 'node',
      setupSteps: codexSetupSteps('node'),
      checkedAt: Date.now(),
    };
  }

  if (!adapter.entryPath) {
    return {
      id: 'codex',
      name: 'Codex',
      label: 'Codex',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      ...versions,
      binary: undefined,
      reason: '未检测到 @agentclientprotocol/codex-acp 适配器',
      detail: '未检测到 Codex ACP 适配器（当前网关版本过旧或安装不完整）',
      problem: 'adapter',
      setupSteps: codexSetupSteps('adapter'),
      checkedAt: Date.now(),
    };
  }

  if (explicitBin && !resolvedExplicitBin) {
    return {
      id: 'codex',
      name: 'Codex',
      label: 'Codex',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      ...versions,
      binary: explicitBin,
      adapterEntry: adapter.entryPath,
      reason: `配置的 codexBin 不存在或不可执行: ${explicitBin}`,
      detail: `配置的 codexBin 不存在: ${explicitBin}`,
      problem: 'binary',
      setupSteps: codexSetupSteps('binary'),
      checkedAt: Date.now(),
    };
  }

  if (!cliBinary) {
    return {
      id: 'codex',
      name: 'Codex',
      label: 'Codex',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      ...versions,
      binary: undefined,
      adapterEntry: adapter.entryPath,
      reason: '本机未安装 Codex CLI',
      detail: '未检测到 Codex 命令行',
      problem: 'binary',
      setupSteps: codexSetupSteps('binary'),
      checkedAt: Date.now(),
    };
  }

  const cred = inspectCodexCredentials({ env });
  let authenticated = cred.authenticated;
  let authDetail = cred.detail;
  if (liveAuthStatus && typeof liveAuthStatus === 'object') {
    if (liveAuthStatus.kind && liveAuthStatus.kind !== 'none') {
      authenticated = true;
      const label = String(liveAuthStatus.label || '').trim();
      const sub = String(liveAuthStatus.detail || '').trim();
      authDetail = [label, sub].filter(Boolean).join(' · ') || cred.detail;
    } else if (liveAuthStatus.kind === 'none' && !cred.authenticated) {
      authenticated = false;
      authDetail = '未登录（请运行 codex login 或配置 CODEX_API_KEY）';
    }
  }

  return {
    id: 'codex',
    name: 'Codex',
    label: 'Codex',
    protocol: 'acp',
    online: true,
    installed: true,
    authenticated,
    ...versions,
    binary: cliBinary,
    adapterEntry: adapter.entryPath,
    ...(authenticated ? {} : { problem: 'auth', setupSteps: codexSetupSteps('auth') }),
    reason: undefined,
    detail: `ACP 标准协议就绪 · ${authDetail}`,
    checkedAt: Date.now(),
  };
}
