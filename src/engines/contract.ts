/**
 * Standard Engine Driver & Probe Contracts (`src/engines/contract.ts`).
 *
 * Unifies the runtime interface implemented by every agent engine (`dsh`, `cursor`, `claude`,
 * and upcoming `codex`, `opencode`, `pi`) plus shared cross-platform binary probe helpers.
 *
 * @module src/engines/contract
 */

import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { extraSearchDirs } from '../shared/binary-scan.js';
import type { EngineSetupStep } from '../types/engine.js';

export type {
  EngineCatalogItem,
  EngineId,
  EngineSetupStep,
  EngineStatus,
  IEngineDriver,
  Logger,
  RewindResult,
  SessionProjection,
  TitleSnapshot,
} from '../types/engine.js';

export const IS_WIN = process.platform === 'win32';
export const WIN_LOCAL_APPDATA = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
export const WIN_PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';

export const versionCache = new Map<string, string>();
export const versionFailureCache = new Map<string, { at: number; reason: string }>();
const versionProbesInFlight = new Map<string, Promise<void>>();
export const FAILURE_CACHE_MS = 60_000;

function quoteWinShellArg(value: unknown): string {
  const str = String(value ?? '');
  if (!str) return '""';
  if (/[\s"&|<>^()]/.test(str) && !(str.startsWith('"') && str.endsWith('"'))) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Build a command/args invocation that runs Windows `.cmd` / `.bat` scripts via `cmd.exe /d /s /c`
 * with `windowsVerbatimArguments: true` instead of `{ shell: true }`, avoiding Node 24's `DEP0190`
 * deprecation warning while safely quoting paths with spaces.
 */
export function buildCliInvocation(executable: string, args: string[] = []): {
  cmd: string;
  args: string[];
  options: { windowsHide: boolean; windowsVerbatimArguments?: boolean };
} {
  const needsCmd = IS_WIN && /\.(cmd|bat)$/i.test(executable);
  if (!needsCmd) {
    return {
      cmd: executable,
      args,
      options: { windowsHide: true },
    };
  }
  const cmdExe = process.env.ComSpec || 'cmd.exe';
  const inner = [quoteWinShellArg(executable), ...args.map(quoteWinShellArg)].join(' ');
  return {
    cmd: cmdExe,
    args: ['/d', '/s', '/c', `"${inner}"`],
    options: { windowsHide: true, windowsVerbatimArguments: true },
  };
}

/**
 * Asynchronously warm `versionCache` for an executable so periodic probes never block the event loop.
 */
export function warmVersionAsync(
  executable: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 3_500,
): Promise<void> {
  if (!executable || versionCache.has(executable)) return Promise.resolve();
  const failed = versionFailureCache.get(executable);
  if (failed && Date.now() - failed.at < FAILURE_CACHE_MS) return Promise.resolve();
  const inFlight = versionProbesInFlight.get(executable);
  if (inFlight) return inFlight;
  const inv = buildCliInvocation(executable, ['--version']);
  const probe = new Promise<void>((resolve) => {
    try {
      execFile(
        inv.cmd,
        inv.args,
        {
          encoding: 'utf8',
          timeout: timeoutMs,
          env,
          ...inv.options,
        },
        (err, stdout) => {
          const line = typeof stdout === 'string' ? stdout.trim().split('\n')[0] : '';
          if (!err && line) {
            versionCache.set(executable, line);
            versionFailureCache.delete(executable);
          } else {
            versionFailureCache.set(executable, {
              at: Date.now(),
              reason: err ? String(err.message ?? err) : '无法正常启动',
            });
          }
          resolve();
        },
      );
    } catch {
      resolve();
    }
  }).finally(() => {
    versionProbesInFlight.delete(executable);
  });
  versionProbesInFlight.set(executable, probe);
  return probe;
}

/**
 * Resolve an executable from candidates or `$PATH` (cross-platform: macOS, Linux, Windows).
 *
 * A bare name is looked up on `$PATH` first, then in the directories a background service does not
 * see but the user's terminal does (login-shell PATH, nvm/fnm/Volta/npm prefixes, vendor bins — see
 * `shared/binary-scan.ts`), so "installed but the gateway says it is not" does not happen.
 */
export function resolveExecutable(
  candidates: string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const rawPath = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? '';
  const pathDirs = String(rawPath)
    .split(delimiter)
    .filter(Boolean);
  const winExts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (IS_WIN && /\.ps1$/i.test(candidate)) {
      const cmdSibling = candidate.replace(/\.ps1$/i, '.cmd');
      if (existsSync(cmdSibling)) return cmdSibling;
      const exeSibling = candidate.replace(/\.ps1$/i, '.exe');
      if (existsSync(exeSibling)) return exeSibling;
    }
    if (candidate.includes('/') || candidate.includes('\\') || isAbsolute(candidate)) {
      for (const ext of winExts) {
        const target = ext && !candidate.toLowerCase().endsWith(ext) ? `${candidate}${ext}` : candidate;
        if (existsSync(target)) return target;
      }
      continue;
    }
    const found = findInDirs(candidate, pathDirs, winExts);
    if (found) return found;
  }
  // Nothing on PATH: scan where the user's terminal would have found it
  const extra = extraSearchDirs(env).filter((dir) => !pathDirs.includes(dir));
  if (!extra.length) return undefined;
  for (const candidate of candidates) {
    if (!candidate || candidate.includes('/') || candidate.includes('\\') || isAbsolute(candidate)) continue;
    const found = findInDirs(candidate, extra, winExts);
    if (found) return found;
  }
  return undefined;
}

function findInDirs(name: string, dirs: string[], winExts: string[]): string | undefined {
  for (const dir of dirs) {
    for (const ext of winExts) {
      const target = ext && !name.toLowerCase().endsWith(ext) ? `${name}${ext}` : name;
      const full = join(dir, target);
      if (existsSync(full) && !isDirectory(full)) return full;
    }
  }
  return undefined;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const GATEWAY_INSTALL_SH =
  'curl -fsSL https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.sh | bash';
const GATEWAY_INSTALL_PS1 =
  'irm https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.ps1 | iex';

/**
 * Steps to move the gateway onto Node.js 22+. Reinstalling is required: the background service
 * keeps the Node path it was installed with.
 */
export function nodeUpgradeSteps(platform: NodeJS.Platform = process.platform): EngineSetupStep[] {
  const upgrade =
    platform === 'win32'
      ? { text: '先安装 Node.js 22 或更高版本', command: 'winget install OpenJS.NodeJS.LTS' }
      : platform === 'darwin'
        ? { text: '先安装 Node.js 22 或更高版本', command: 'brew install node@22' }
        : { text: '先安装 Node.js 22 或更高版本（以 nvm 为例）', command: 'nvm install 22 && nvm alias default 22' };
  const reinstall = {
    text: '重新执行网关安装命令（会自动选用本机 Node.js 22+，并带上 Claude 适配器）',
    command: platform === 'win32' ? GATEWAY_INSTALL_PS1 : GATEWAY_INSTALL_SH,
  };
  return [upgrade, reinstall];
}
