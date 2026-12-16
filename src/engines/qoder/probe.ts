/**
 * Qoder CLI probe (`src/engines/qoder/probe.ts`).
 *
 * `qodercli --acp` is itself the ACP agent; no adapter package sits in between. Login is the CLI's
 * own (`qodercli login`, a browser flow) and the ACP side only offers `qodercli-login`, which reuses
 * it. The credential file under `~/.qoder/.auth/` is encrypted, so the probe can only see that a login
 * was written; `qodercli status -o json` is the authoritative check and the driver runs it lazily.
 *
 * The China edition (`QODERCN`) keeps its state in `~/.qoder-cn`; both are recognised.
 *
 * @module src/engines/qoder/probe
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EngineSetupStep, EngineStatus } from '../../types/engine.js';
import { IS_WIN, nodeUpgradeSteps, resolveExecutable, versionCache } from '../contract.js';

const QODER_NPM_PACKAGE = '@qoder-ai/qodercli';

/** Where the user's own `qodercli` lives. The gateway never supplies one. */
export const DEFAULT_QODER_BINS: string[] = [
  ...(IS_WIN
    ? [
        join(homedir(), 'AppData', 'Roaming', 'npm', 'qodercli.cmd'),
        join(homedir(), '.local', 'bin', 'qodercli.exe'),
        join(homedir(), '.local', 'bin', 'qodercli.cmd'),
      ]
    : [
        join(homedir(), '.local', 'bin', 'qodercli'),
        '/opt/homebrew/bin/qodercli',
        '/usr/local/bin/qodercli',
        '/usr/bin/qodercli',
      ]),
  // `qoder` is deliberately absent: Qoder IDE installs a `qoder` launcher that is not the CLI.
  'qodercli',
];

/** Whether this machine runs the China edition (`QODERCN=1`). */
function isQoderCn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env?.QODERCN ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/** `~/.qoder` (or `~/.qoder-cn`), overridable with `QODER_CONFIG_DIR`. */
export function qoderHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = String(env?.QODER_CONFIG_DIR || '').trim();
  if (override) return override;
  const home = env?.HOME || env?.USERPROFILE || homedir();
  return join(home, isQoderCn(env) ? '.qoder-cn' : '.qoder');
}

/** Where the CLI keeps its transcripts: `<home>/projects/<cwd slug>/<sessionId>.jsonl`. */
export function qoderProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(qoderHomeDir(env), 'projects');
}

/**
 * What the CLI's own `qodercli status` would say, without running it: a personal access token in
 * the environment, or a non-empty encrypted login under `.auth/user`. Never reads the secret.
 */
export function inspectQoderCredentials({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): {
  authenticated: boolean;
  kind: 'token' | 'account' | 'none';
  detail: string;
} {
  if (String(env?.QODER_PERSONAL_ACCESS_TOKEN || '').trim()) {
    return { authenticated: true, kind: 'token', detail: '已配置 QODER_PERSONAL_ACCESS_TOKEN' };
  }
  const userFile = join(qoderHomeDir(env), '.auth', 'user');
  try {
    if (existsSync(userFile) && statSync(userFile).size > 0) {
      let method = '';
      try {
        method = String(JSON.parse(readFileSync(join(qoderHomeDir(env), 'state.json'), 'utf8'))?.lastLoginMethod || '');
      } catch {
        // state.json is optional; the login file alone is enough.
      }
      return { authenticated: true, kind: 'account', detail: method ? `已登录（${method}）` : '已检测到本机 Qoder 登录态' };
    }
  } catch {
    // Unreadable auth dir reads as logged out.
  }
  return { authenticated: false, kind: 'none', detail: '未登录（在本机终端运行 qodercli login）' };
}

export function qoderSetupSteps(
  problem: 'node' | 'binary' | 'auth',
  platform: NodeJS.Platform = process.platform,
): EngineSetupStep[] {
  if (problem === 'node') return nodeUpgradeSteps(platform);
  if (problem === 'binary') {
    return [
      { text: '安装 Qoder CLI', command: `npm install -g ${QODER_NPM_PACKAGE}` },
      { text: '已装在其他位置时，在网关配置里把 qoderBin 设为 qodercli 的完整路径' },
    ];
  }
  return [
    { text: '在运行网关的电脑上登录 Qoder（会打开浏览器授权）', command: 'qodercli login' },
    { text: '或设置环境变量 QODER_PERSONAL_ACCESS_TOKEN 后重启网关' },
  ];
}

export function formatQoderSetup(status?: { detail?: string; setupSteps?: EngineSetupStep[] }): string {
  const lines: string[] = [`Qoder 引擎暂不可用：${status?.detail || '环境未就绪'}。`];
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
    id: 'qoder',
    name: 'Qoder',
    label: 'Qoder',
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
 * Probe the Qoder CLI. Installed-but-logged-out stays `online` so the engine card shows the login
 * step; the driver refuses to start a turn until a login exists.
 */
export function probeQoderAgent({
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
  const binary = resolvedExplicit || (explicitBin ? undefined : resolveExecutable(DEFAULT_QODER_BINS, env));

  if (nodeMajor < 22) {
    return base({
      installed: Boolean(binary),
      binary,
      reason: `网关要求 Node.js >= 22（当前 v${process.versions.node}）`,
      detail: `需要升级 Node.js >= 22（当前 v${process.versions.node}）`,
      problem: 'node',
      setupSteps: qoderSetupSteps('node'),
    });
  }
  if (explicitBin && !resolvedExplicit) {
    return base({
      binary: explicitBin,
      reason: `配置的 qoderBin 不存在或不可执行: ${explicitBin}`,
      detail: `配置的 qoderBin 不存在: ${explicitBin}`,
      problem: 'binary',
      setupSteps: qoderSetupSteps('binary'),
    });
  }
  if (!binary) {
    return base({
      reason: '未检测到 qodercli',
      detail: '未检测到 Qoder CLI',
      problem: 'binary',
      setupSteps: qoderSetupSteps('binary'),
    });
  }

  const cred = inspectQoderCredentials({ env });
  let authenticated = cred.authenticated;
  let authDetail = cred.detail;
  if (liveAuthStatus && typeof liveAuthStatus === 'object' && typeof liveAuthStatus.authenticated === 'boolean') {
    authenticated = liveAuthStatus.authenticated;
    authDetail = String(liveAuthStatus.detail || '').trim() || (authenticated ? cred.detail : '未登录（请运行 qodercli login）');
  }

  return base({
    online: true,
    installed: true,
    authenticated,
    version: versionCache.get(binary) || undefined,
    binary,
    ...(authenticated ? {} : { problem: 'auth', setupSteps: qoderSetupSteps('auth') }),
    detail: `ACP 标准协议就绪 · ${authDetail}`,
  });
}
