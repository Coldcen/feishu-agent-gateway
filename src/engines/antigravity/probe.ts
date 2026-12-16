/**
 * Antigravity CLI (`agy`) probe (`src/engines/antigravity/probe.ts`).
 *
 * `agy acp` is itself the ACP agent; no adapter package sits in between. Login is managed by the
 * CLI (`agy acp --login` / `agy` browser OAuth into the OS keyring, `GEMINI_API_KEY`, or Vertex
 * ADC via `GOOGLE_CLOUD_PROJECT`). Because OS keyring credentials are not visible on disk, an
 * installed binary without a local marker stays launchable and any real auth failure surfaces from
 * `agy acp` itself.
 *
 * @module src/engines/antigravity/probe
 */

import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EngineSetupStep, EngineStatus } from '../../types/engine.js';
import { IS_WIN, nodeUpgradeSteps, resolveExecutable, versionCache, WIN_LOCAL_APPDATA } from '../contract.js';

export const DEFAULT_ANTIGRAVITY_BINS: string[] = [
  ...(IS_WIN
    ? [
        join(homedir(), '.local', 'bin', 'agy.exe'),
        join(homedir(), '.local', 'bin', 'agy.cmd'),
        join(WIN_LOCAL_APPDATA, 'antigravity', 'agy.exe'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'antigravity', 'agy.exe'),
      ]
    : [
        join(homedir(), '.local', 'bin', 'agy'),
        join(homedir(), '.gemini', 'antigravity', 'bin', 'agy'),
        '/opt/homebrew/bin/agy',
        '/usr/local/bin/agy',
        '/usr/bin/agy',
      ]),
  'agy',
];

/** `~/.gemini/antigravity-cli`, overridable with `ANTIGRAVITY_HOME` or `AGY_HOME`. */
export function antigravityHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = String(env?.ANTIGRAVITY_HOME || env?.AGY_HOME || '').trim();
  if (override) return override;
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const geminiDir = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(home, '.gemini');
  return join(geminiDir, 'antigravity-cli');
}

/** SQLite conversation summary store maintained by `agy` / `agy acp`. */
export function antigravityConversationsDb(env: NodeJS.ProcessEnv = process.env): string {
  return join(antigravityHomeDir(env), 'conversation_summaries.db');
}

function nonEmptyFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).size > 0;
  } catch {
    return false;
  }
}

/**
 * Inspect local Antigravity CLI credential hints without ever returning secrets.
 *
 * Note: OAuth tokens are stored in the OS keyring, so absence of a local state file does not prove
 * the user is logged out — only an explicit `liveAuthStatus` from `agy acp` is authoritative.
 */
export function inspectAntigravityCredentials({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): {
  authenticated: boolean;
  kind: 'api-key' | 'gcp' | 'account' | 'none';
  detail: string;
} {
  if (String(env?.GEMINI_API_KEY || '').trim()) {
    return { authenticated: true, kind: 'api-key', detail: '已配置 GEMINI_API_KEY' };
  }
  if (String(env?.GOOGLE_CLOUD_PROJECT || '').trim()) {
    return { authenticated: true, kind: 'gcp', detail: '已配置 Google Cloud 项目' };
  }
  const cliHome = antigravityHomeDir(env);
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const markers = [
    join(cliHome, 'jetski_state.pbtxt'),
    join(cliHome, 'settings.json'),
    join(home, '.gemini', 'antigravity', 'antigravity_state.pbtxt'),
  ];
  if (markers.some(nonEmptyFile)) {
    return { authenticated: true, kind: 'account', detail: '已检测到本机 Antigravity 登录环境' };
  }
  return {
    authenticated: false,
    kind: 'none',
    detail: '待确认登录（若未登录请在本机终端运行 agy acp --login）',
  };
}

export function antigravitySetupSteps(
  problem: 'node' | 'binary' | 'auth',
  platform: NodeJS.Platform = process.platform,
): EngineSetupStep[] {
  if (problem === 'node') return nodeUpgradeSteps(platform);
  if (problem === 'binary') {
    const installCmd =
      platform === 'win32'
        ? 'irm https://antigravity.google/cli/install.ps1 | iex'
        : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
    return [
      { text: '安装 Antigravity CLI (agy)', command: installCmd },
      { text: '已装在其他位置时，在网关配置里把 antigravityBin 设为 agy 的完整路径' },
    ];
  }
  return [
    { text: '在运行网关的电脑上登录 Antigravity（会打开浏览器或输出授权链接）', command: 'agy acp --login' },
    { text: '或设置环境变量 GEMINI_API_KEY 后重启网关' },
  ];
}

export function formatAntigravitySetup(status?: { detail?: string; setupSteps?: EngineSetupStep[] }): string {
  const lines: string[] = [`Antigravity 引擎暂不可用：${status?.detail || '环境未就绪'}。`];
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

function base(fields: Partial<EngineStatus>): EngineStatus {
  return {
    id: 'antigravity',
    name: 'Antigravity',
    label: 'Antigravity',
    protocol: 'acp',
    online: false,
    installed: false,
    authenticated: false,
    detail: '',
    checkedAt: Date.now(),
    ...fields,
  } as EngineStatus;
}

/**
 * Probe the Antigravity CLI (`agy`).
 */
export function probeAntigravityAgent({
  bin,
  env = process.env,
  liveAuthStatus,
}: {
  bin?: string;
  env?: NodeJS.ProcessEnv;
  liveAuthStatus?: Record<string, any>;
} = {}): EngineStatus {
  const nodeMajor = Number.parseInt(String(process.versions?.node ?? '0').split('.')[0], 10) || 0;
  const explicitBin = String(bin || '').trim();
  const resolvedExplicit = explicitBin ? resolveExecutable([explicitBin], env) : undefined;
  const binary = resolvedExplicit || (explicitBin ? undefined : resolveExecutable(DEFAULT_ANTIGRAVITY_BINS, env));

  if (nodeMajor < 22) {
    return base({
      installed: Boolean(binary),
      binary,
      reason: `网关要求 Node.js >= 22（当前 v${process.versions.node}）`,
      detail: `需要升级 Node.js >= 22（当前 v${process.versions.node}）`,
      problem: 'node',
      setupSteps: antigravitySetupSteps('node'),
    });
  }
  if (explicitBin && !resolvedExplicit) {
    return base({
      binary: explicitBin,
      reason: `配置的 antigravityBin 不存在或不可执行: ${explicitBin}`,
      detail: `配置的 antigravityBin 不存在: ${explicitBin}`,
      problem: 'binary',
      setupSteps: antigravitySetupSteps('binary'),
    });
  }
  if (!binary) {
    return base({
      reason: '未检测到 agy',
      detail: '未检测到 Antigravity CLI',
      problem: 'binary',
      setupSteps: antigravitySetupSteps('binary'),
    });
  }

  const cred = inspectAntigravityCredentials({ env });
  let authenticated = cred.authenticated;
  let authDetail = cred.detail;
  if (liveAuthStatus && typeof liveAuthStatus === 'object' && typeof liveAuthStatus.authenticated === 'boolean') {
    authenticated = liveAuthStatus.authenticated;
    authDetail =
      String(liveAuthStatus.detail || '').trim() ||
      (authenticated ? cred.detail : '未登录（请运行 agy acp --login）');
  }

  return base({
    online: true,
    installed: true,
    authenticated,
    version: versionCache.get(binary) || undefined,
    binary,
    ...(authenticated ? {} : { problem: 'auth', setupSteps: antigravitySetupSteps('auth') }),
    detail: `ACP 标准协议就绪 · ${authDetail}`,
  });
}
