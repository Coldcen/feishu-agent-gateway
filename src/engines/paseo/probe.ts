/**
 * Paseo daemon probe (`src/engines/paseo/probe.ts`).
 *
 * Paseo is a daemon-hosted engine: there is no per-session CLI to spawn. The provider, agent,
 * timeline and permission state all live in the locally running Paseo daemon, and the gateway
 * connects as a `cli` client over WebSocket.
 *
 * @module src/engines/paseo/probe
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EngineSetupStep, EngineStatus } from '../../types/engine.js';

export const PASEO_DEFAULT_URL = 'ws://127.0.0.1:6767/ws';

export function paseoHomeDir(env: NodeJS.ProcessEnv = process.env, configuredHome?: string): string {
  const override = String(configuredHome || env?.PASEO_HOME || '').trim();
  if (override) return override;
  const home = String(env?.HOME || env?.USERPROFILE || homedir()).trim() || homedir();
  return join(home, '.paseo');
}

export function paseoCredentialPath(env: NodeJS.ProcessEnv = process.env, configuredHome?: string): string {
  return join(paseoHomeDir(env, configuredHome), 'local-credential');
}

export function paseoPidPath(env: NodeJS.ProcessEnv = process.env, configuredHome?: string): string {
  return join(paseoHomeDir(env, configuredHome), 'paseo.pid');
}

function nonEmptyFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).size > 0;
  } catch {
    return false;
  }
}

export interface PaseoDaemonInfo {
  pid?: number;
  listen?: string;
  hostname?: string;
  startedAt?: string;
  serverId?: string;
  desktopManaged?: boolean;
}

export function readPaseoDaemonInfo(
  env: NodeJS.ProcessEnv = process.env,
  configuredHome?: string,
): PaseoDaemonInfo {
  try {
    const parsed = JSON.parse(readFileSync(paseoPidPath(env, configuredHome), 'utf8'));
    return {
      ...(Number.isInteger(parsed?.pid) && parsed.pid > 0 ? { pid: parsed.pid } : {}),
      ...(typeof parsed?.listen === 'string' && parsed.listen ? { listen: parsed.listen } : {}),
      ...(typeof parsed?.hostname === 'string' && parsed.hostname ? { hostname: parsed.hostname } : {}),
      ...(typeof parsed?.startedAt === 'string' && parsed.startedAt ? { startedAt: parsed.startedAt } : {}),
      ...(typeof parsed?.serverId === 'string' && parsed.serverId ? { serverId: parsed.serverId } : {}),
      ...(typeof parsed?.desktopManaged === 'boolean' ? { desktopManaged: parsed.desktopManaged } : {}),
    };
  } catch {
    return {};
  }
}

export function paseoProcessAlive(info: PaseoDaemonInfo = readPaseoDaemonInfo()): boolean {
  if (!info.pid) return false;
  try {
    process.kill(info.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function resolvePaseoUrl(config: Record<string, any> = {}, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(config?.paseoUrl || env?.PASEO_WS_URL || '').trim();
  if (explicit) return explicit;
  const info = readPaseoDaemonInfo(env, String(config?.paseoHome || '').trim() || undefined);
  if (info.listen) {
    const listen = info.listen.includes('://') ? info.listen : `ws://${info.listen}`;
    return listen.endsWith('/ws') ? listen : `${listen.replace(/\/+$/, '')}/ws`;
  }
  return PASEO_DEFAULT_URL;
}

export function inspectPaseoCredential({
  env = process.env,
  config = {},
}: {
  env?: NodeJS.ProcessEnv;
  config?: Record<string, any>;
} = {}): { authenticated: boolean; kind: 'local-credential' | 'password' | 'none'; detail: string } {
  if (String(config?.paseoPassword || env?.PASEO_PASSWORD || '').trim()) {
    return { authenticated: true, kind: 'password', detail: '已配置 Paseo daemon password' };
  }
  const credentialPath = paseoCredentialPath(env, String(config?.paseoHome || '').trim() || undefined);
  if (nonEmptyFile(credentialPath)) {
    return { authenticated: true, kind: 'local-credential', detail: `已检测到 ${credentialPath}` };
  }
  return { authenticated: false, kind: 'none', detail: `未找到 ${credentialPath}` };
}

export function paseoSetupSteps(problem: 'daemon' | 'credential'): EngineSetupStep[] {
  if (problem === 'credential') {
    return [
      { text: '在运行 Paseo 的机器上启动一次 Paseo Desktop，daemon 会重新生成 local-credential' },
      { text: '确认 ~/.paseo/local-credential 存在且非空；远程 daemon 可改用 PASEO_PASSWORD' },
    ];
  }
  return [
    { text: '启动 Paseo Desktop，或运行 Paseo daemon', command: 'paseo daemon start' },
    { text: '确认 ~/.paseo/paseo.pid 中的进程仍在运行，且 127.0.0.1:6767 有监听' },
  ];
}

export function formatPaseoSetup(status: EngineStatus): string {
  const steps = Array.isArray(status?.setupSteps) ? status.setupSteps : [];
  if (steps.length === 0) return status?.detail || 'Paseo daemon 暂不可用';
  return [status?.problem || status?.detail || 'Paseo daemon 暂不可用', ...steps.map((step: any) => `- ${step.text}`)].join('\n');
}

export function probePaseoAgent({
  env = process.env,
  config = {},
}: {
  env?: NodeJS.ProcessEnv;
  config?: Record<string, any>;
} = {}): EngineStatus {
  const configuredHome = String(config?.paseoHome || '').trim() || undefined;
  const info = readPaseoDaemonInfo(env, configuredHome);
  const running = paseoProcessAlive(info);
  const credential = inspectPaseoCredential({ env, config });
  const url = resolvePaseoUrl(config, env);
  const installed = Boolean(info.pid || info.listen || existsSync(paseoHomeDir(env, configuredHome)));
  const online = Boolean(running && credential.authenticated);
  let problem: string | undefined;
  let detail = `Paseo daemon ${info.listen || '127.0.0.1:6767'}${info.serverId ? ` · ${info.serverId}` : ''}`;
  let setupSteps: EngineSetupStep[] | undefined;
  if (!running) {
    problem = 'Paseo daemon 未运行';
    detail = 'Paseo daemon 未运行或 pid 已失效';
    setupSteps = paseoSetupSteps('daemon');
  } else if (!credential.authenticated) {
    problem = 'Paseo daemon 凭据不可用';
    detail = credential.detail;
    setupSteps = paseoSetupSteps('credential');
  }
  return {
    id: 'paseo',
    name: 'Paseo',
    label: 'Paseo',
    protocol: 'paseo-daemon',
    online,
    installed,
    authenticated: credential.authenticated,
    ...(info.serverId ? { version: info.serverId } : {}),
    ...(info.listen ? { binary: info.listen } : {}),
    detail,
    ...(problem ? { problem } : {}),
    ...(setupSteps ? { setupSteps } : {}),
    processRunning: running,
    checkedAt: Date.now(),
    url,
  };
}
