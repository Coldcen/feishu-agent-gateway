/**
 * Claude Code ACP Adapter, Credential & Setup Probe (`src/engines/claude/probe.ts`).
 *
 * @module src/engines/claude/probe
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EngineSetupStep, EngineStatus } from '../../types/engine.js';
import {
  IS_WIN,
  nodeUpgradeSteps,
  resolveExecutable,
  versionCache,
  WIN_LOCAL_APPDATA,
} from '../contract.js';

/** Where the user's own `claude` lives. The gateway never supplies one. */
export const DEFAULT_CLAUDE_BINS: string[] = [
  ...(IS_WIN
    ? [
        join(homedir(), '.local', 'bin', 'claude.exe'),
        join(homedir(), '.local', 'bin', 'claude.cmd'),
        join(homedir(), '.claude', 'local', 'claude.exe'),
        join(homedir(), '.claude', 'local', 'claude.cmd'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'claude', 'claude.exe'),
        join(WIN_LOCAL_APPDATA, 'AnthropicClaude', 'claude.exe'),
      ]
    : [
        join(homedir(), '.local', 'bin', 'claude'),
        join(homedir(), '.claude', 'local', 'claude'),
        '/opt/homebrew/bin/claude',
        '/usr/local/bin/claude',
        '/usr/bin/claude',
      ]),
  'claude',
];

const localRequire = createRequire(import.meta.url);

/**
 * Resolve the bundled `@agentclientprotocol/claude-agent-acp` entry script and version.
 */
export function resolveClaudeAdapterEntry(env: NodeJS.ProcessEnv = process.env): {
  entryPath?: string;
  version?: string;
  isBundled?: boolean;
} {
  try {
    const entryPath = localRequire.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js');
    let version = versionCache.get(entryPath);
    if (!version) {
      try {
        const pkgPath = join(dirname(entryPath), '..', 'package.json');
        version = JSON.parse(readFileSync(pkgPath, 'utf8'))?.version;
        if (version) versionCache.set(entryPath, version);
      } catch {
        // Ignore
      }
    }
    return { entryPath, version: version || '0.94.0', isBundled: true };
  } catch {
    const externalBin = resolveExecutable(['claude-agent-acp', 'claude-code-acp'], env);
    if (externalBin) {
      return { entryPath: externalBin, version: versionCache.get(externalBin) || 'acp', isBundled: false };
    }
    return {};
  }
}

/**
 * Parse a `claudeEnv` array (`['KEY=VALUE']`) into an environment variable map.
 */
export function parseClaudeEnvList(claudeEnv?: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(claudeEnv)) return out;
  for (const item of claudeEnv) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

/**
 * Read user/project Claude Code `settings.json` synchronously for fast credential and model inspection.
 */
export function readClaudeSettingsSync(env: NodeJS.ProcessEnv = process.env, cwd?: string): Record<string, any> {
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const configDir = env?.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const paths: any[] = [join(configDir, 'settings.json'), join(configDir, 'settings.local.json')];
  if (cwd) {
    paths.push(join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json'));
  }
  const merged: Record<string, any> = { env: {} };
  for (const filePath of paths) {
    try {
      if (!existsSync(filePath)) continue;
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const mergedEnv = {
        ...merged.env,
        ...(parsed.env && typeof parsed.env === 'object' ? parsed.env : {}),
      };
      Object.assign(merged, parsed);
      merged.env = mergedEnv;
    } catch {
      // Ignore malformed settings file
    }
  }
  return merged;
}

function sanitizeGatewayHost(rawUrl: unknown): string {
  const str = String(rawUrl ?? '').trim();
  if (!str) return '';
  try {
    const u = new URL(str);
    return u.host || str.slice(0, 48);
  } catch {
    return str.replace(/\/+$/, '').slice(0, 48);
  }
}

/**
 * Inspect Claude Code credentials across `claudeEnv`, process env, `~/.claude/settings.json`
 * (including third-party gateways like `cc-switch`), and `~/.claude/.credentials.json`.
 * Never exposes tokens or secrets in returned strings.
 */
export function inspectClaudeCredentials({
  env = process.env,
  claudeEnv = [],
  cwd,
}: {
  env?: NodeJS.ProcessEnv;
  claudeEnv?: string[];
  cwd?: string;
} = {}): {
  authenticated: boolean;
  kind: 'gateway' | 'api_key' | 'external' | 'account' | 'keychain' | 'none';
  detail: string;
  hasStaticCredentials: boolean;
  baseUrlHost?: string;
} {
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const configDir = env?.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const settings = readClaudeSettingsSync(env, cwd);
  const cfgEnv = parseClaudeEnvList(claudeEnv);
  const combinedEnv: Record<string, any> = {
    ...(settings.env && typeof settings.env === 'object' ? settings.env : {}),
    ...env,
    ...cfgEnv,
  };

  const baseUrl = String(combinedEnv.ANTHROPIC_BASE_URL ?? '').trim();
  const hasApiKey = Boolean(
    String(combinedEnv.ANTHROPIC_API_KEY ?? '').trim() ||
      String(combinedEnv.ANTHROPIC_AUTH_TOKEN ?? '').trim() ||
      String(settings.apiKeyHelper ?? '').trim(),
  );
  const baseUrlHost = baseUrl ? sanitizeGatewayHost(baseUrl) : '';
  const isCustomGateway = Boolean(baseUrlHost && !/(?:^|\.)anthropic\.com$/i.test(baseUrlHost));

  if (isCustomGateway) {
    return {
      authenticated: true,
      kind: 'gateway',
      detail: `已配置第三方网关 (${baseUrlHost})`,
      hasStaticCredentials: true,
      baseUrlHost,
    };
  }

  if (
    String(combinedEnv.CLAUDE_CODE_USE_BEDROCK ?? '') === '1' ||
    String(combinedEnv.CLAUDE_CODE_USE_VERTEX ?? '') === '1' ||
    String(combinedEnv.CLAUDE_CODE_USE_FOUNDRY ?? '') === '1'
  ) {
    const providerLabel =
      String(combinedEnv.CLAUDE_CODE_USE_BEDROCK ?? '') === '1'
        ? 'AWS Bedrock'
        : String(combinedEnv.CLAUDE_CODE_USE_VERTEX ?? '') === '1'
          ? 'Google Vertex AI'
          : 'Azure Foundry';
    return {
      authenticated: true,
      kind: 'external',
      detail: `云端凭据已就绪 (${providerLabel})`,
      hasStaticCredentials: true,
    };
  }

  if (hasApiKey) {
    return {
      authenticated: true,
      kind: 'api_key',
      detail: 'API Key / 凭据已配置',
      hasStaticCredentials: true,
    };
  }

  const credentialsFile = join(configDir, '.credentials.json');
  const claudeJsonFile = join(home, '.claude.json');
  try {
    if (existsSync(credentialsFile)) {
      const cred = JSON.parse(readFileSync(credentialsFile, 'utf8'));
      if (cred && typeof cred === 'object' && Object.keys(cred).length > 0) {
        return {
          authenticated: true,
          kind: 'account',
          detail: 'Claude 官方登录态就绪',
          hasStaticCredentials: true,
        };
      }
    }
  } catch {
    // Ignore
  }
  try {
    if (existsSync(claudeJsonFile)) {
      const cj = JSON.parse(readFileSync(claudeJsonFile, 'utf8'));
      if (cj?.oauthAccount || cj?.primaryApiKey) {
        return {
          authenticated: true,
          kind: 'account',
          detail: 'Claude 官方登录态就绪',
          hasStaticCredentials: true,
        };
      }
    }
  } catch {
    // Ignore
  }

  if (process.platform === 'darwin' && (existsSync(configDir) || existsSync(claudeJsonFile))) {
    return {
      authenticated: true,
      kind: 'keychain',
      detail: '默认环境（凭据可能存于系统钥匙串）',
      hasStaticCredentials: false,
    };
  }

  return {
    authenticated: false,
    kind: 'none',
    detail: '未检测到凭据（支持配置 settings.json 第三方网关或运行 claude /login）',
    hasStaticCredentials: false,
  };
}

const GATEWAY_INSTALL_SH =
  'curl -fsSL https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.sh | bash';
const GATEWAY_INSTALL_PS1 =
  'irm https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.ps1 | iex';

function gatewayReinstallStep(platform: NodeJS.Platform = process.platform): EngineSetupStep {
  return {
    text: '重新执行网关安装命令（会自动选用本机 Node.js 22+，并带上 Claude 适配器）',
    command: platform === 'win32' ? GATEWAY_INSTALL_PS1 : GATEWAY_INSTALL_SH,
  };
}

/**
 * Setup steps for a Claude Code status that is not ready, for the current platform only.
 */
export function claudeSetupSteps(
  problem: 'node' | 'adapter' | 'binary' | 'auth',
  platform: NodeJS.Platform = process.platform,
): EngineSetupStep[] {
  const reinstall = gatewayReinstallStep(platform);
  if (problem === 'node') return nodeUpgradeSteps(platform);
  if (problem === 'adapter') return [reinstall];
  if (problem === 'binary') {
    return [
      {
        text: '安装 Claude Code 命令行',
        // claude.ai is blocked in mainland China; the npm package ships the same binary
        command: 'npm install -g @anthropic-ai/claude-code --registry=https://registry.npmmirror.com',
      },
      { text: '已装在其他位置时，在网关配置里把 claudeBin 设为 claude 可执行文件的完整路径' },
    ];
  }
  return [
    { text: '官方账号：在本机终端运行 claude，进入后输入 /login 完成登录', command: 'claude' },
    {
      text: '第三方网关：在 ~/.claude/settings.json 的 env 里配置 ANTHROPIC_BASE_URL 和 ANTHROPIC_AUTH_TOKEN（cc-switch 写入的配置可直接识别）',
    },
  ];
}

/**
 * A chat-ready explanation of why Claude Code cannot run yet and what to type to fix it.
 */
export function formatClaudeSetup(status?: {
  detail?: string;
  setupSteps?: EngineSetupStep[];
}): string {
  const lines: any[] = [`Claude Code 引擎暂不可用：${status?.detail || '环境未就绪'}。`];
  const steps = Array.isArray(status?.setupSteps) ? status.setupSteps : [];
  if (steps.length > 0) {
    lines.push('', '处理方法（在运行网关的那台电脑上执行）：');
    steps.forEach((step, index) => {
      lines.push(`${index + 1}. ${step.text}`);
      if (step.command) lines.push(`   \`${step.command}\``);
    });
    lines.push('', '处理完后发 /engine 点「刷新」即可看到状态变为在线。');
  }
  return lines.join('\n');
}

/**
 * Probe Claude Code ACP adapter installation, runtime requirements, and credential status.
 * The displayed version comes from the selected CLI's async --version probe. Until it is
 * available, leave it unknown rather than substituting the ACP adapter's package version.
 */
export function probeClaudeAgent({
  bin,
  claudeEnv = [],
  env = process.env,
  liveAuthStatus,
}: {
  bin?: string;
  claudeEnv?: string[];
  env?: NodeJS.ProcessEnv;
  liveAuthStatus?: Record<string, any>;
} = {}): EngineStatus {
  const nodeMajor = Number.parseInt(String(process.versions?.node ?? '0').split('.')[0], 10) || 0;
  const adapter = resolveClaudeAdapterEntry(env);
  const explicitBin = String(bin || env?.CLAUDE_BIN || env?.CLAUDE_CODE_EXECUTABLE || '').trim();
  const resolvedExplicitBin = explicitBin ? resolveExecutable([explicitBin], env) : undefined;
  // Only the user's own install: never the copy inside the adapter's SDK package
  const cliBinary = explicitBin ? resolvedExplicitBin : resolveExecutable(DEFAULT_CLAUDE_BINS, env);
  const versions = {
    version: cliBinary
      ? versionCache.get(cliBinary)?.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0]
      : undefined,
    adapterVersion: adapter.version,
  };

  if (nodeMajor < 22) {
    return {
      id: 'claude',
      name: 'Claude Code',
      label: 'Claude Code',
      protocol: 'acp',
      online: false,
      installed: Boolean(adapter.entryPath),
      authenticated: false,
      ...versions,
      binary: cliBinary || adapter.entryPath,
      reason: `Claude ACP 适配器要求 Node.js >= 22（当前 v${process.versions.node}）`,
      detail: `需要升级 Node.js >= 22（当前 v${process.versions.node}）`,
      problem: 'node',
      setupSteps: claudeSetupSteps('node'),
      checkedAt: Date.now(),
    };
  }

  if (!adapter.entryPath) {
    return {
      id: 'claude',
      name: 'Claude Code',
      label: 'Claude Code',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      ...versions,
      binary: undefined,
      reason: '未检测到 @agentclientprotocol/claude-agent-acp 适配器',
      detail: '未检测到 Claude ACP 适配器（当前网关版本过旧或安装不完整）',
      problem: 'adapter',
      setupSteps: claudeSetupSteps('adapter'),
      checkedAt: Date.now(),
    };
  }

  if (explicitBin && !resolvedExplicitBin) {
    return {
      id: 'claude',
      name: 'Claude Code',
      label: 'Claude Code',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      ...versions,
      binary: explicitBin,
      reason: `配置的 claudeBin 不存在或不可执行: ${explicitBin}`,
      detail: `配置的 claudeBin 不存在: ${explicitBin}`,
      problem: 'binary',
      setupSteps: claudeSetupSteps('binary'),
      checkedAt: Date.now(),
    };
  }

  if (!cliBinary) {
    return {
      id: 'claude',
      name: 'Claude Code',
      label: 'Claude Code',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      ...versions,
      binary: undefined,
      reason: '本机未安装 Claude Code',
      detail: '未检测到 Claude Code 命令行',
      problem: 'binary',
      setupSteps: claudeSetupSteps('binary'),
      checkedAt: Date.now(),
    };
  }

  const cred = inspectClaudeCredentials({ env, claudeEnv });
  let authenticated = cred.authenticated;
  let authDetail = cred.detail;

  if (liveAuthStatus && typeof liveAuthStatus === 'object') {
    if (liveAuthStatus.kind && liveAuthStatus.kind !== 'none') {
      authenticated = true;
      const label = String(liveAuthStatus.label || '').trim();
      const subDetail = String(
        liveAuthStatus.detail || liveAuthStatus.account?.email || liveAuthStatus.account?.plan || '',
      ).trim();
      authDetail = [label, subDetail].filter(Boolean).join(' · ') || cred.detail;
    } else if (liveAuthStatus.kind === 'none' && !cred.hasStaticCredentials) {
      authenticated = false;
      authDetail = '未登录（请配置 settings.json 第三方网关或运行 claude /login）';
    }
  }

  return {
    id: 'claude',
    name: 'Claude Code',
    label: 'Claude Code',
    protocol: 'acp',
    online: true,
    installed: true,
    authenticated,
    ...versions,
    binary: cliBinary,
    adapterEntry: adapter.entryPath,
    ...(authenticated ? {} : { problem: 'auth', setupSteps: claudeSetupSteps('auth') }),
    reason: undefined,
    detail: `ACP 标准协议就绪 · ${authDetail}`,
    checkedAt: Date.now(),
  };
}
