/**
 * The external programs the gateway itself depends on (Git for turn snapshots, lark-cli for Feishu
 * capabilities; Node is bootstrapped by the installer). The installer installs them and the
 * environment card offers to install a missing one.
 *
 * Agent engines are not here. The gateway never installs, bundles or updates an engine: it discovers
 * the ones the user installed (each engine's `probe.ts`) and runs those, so an engine is always the
 * version the user keeps up to date.
 *
 * Each entry says how to find the program and how to install it on each platform. The installer
 * (`install.sh` / `install.ps1`) only bootstraps Node; everything else goes through
 * {@link installDependency}, so the commands live here and nowhere else.
 *
 * @module shared/dependencies
 */

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { buildCliInvocation, resolveExecutable } from '../engines/contract.js';
import { applyToolchainPath, toolCandidates, toolsPrefix } from './toolchain.js';

export type DependencyKind = 'base';
export type InstallPlatform = 'darwin' | 'linux' | 'win32';

/**
 * One way to install. `npm` runs `npm install -g --prefix <tools> <package>` with the gateway's
 * own npm; `shell` runs a vendor install script; `download` has no command, only a page to open.
 */
export type InstallMethod =
  | { kind: 'npm'; package: string; registry?: string }
  | { kind: 'shell'; command: string }
  | { kind: 'download'; url: string };

export interface Dependency {
  id: string;
  label: string;
  kind: DependencyKind;
  /** Candidate executables, as `resolveExecutable` takes them. Evaluated at call time. */
  candidates: () => string[];
  /** Per-platform install. A missing platform means no install is offered there. */
  install: Partial<Record<InstallPlatform, InstallMethod>>;
}

const IS_WIN = process.platform === 'win32';
const home = () => homedir();

function posixAndWin(posix: string[], win: string[]): string[] {
  return IS_WIN ? win : posix;
}

export const DEPENDENCIES: Dependency[] = [
  {
    id: 'git',
    label: 'Git',
    kind: 'base',
    candidates: () =>
      posixAndWin(
        ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git', 'git'],
        [
          join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe'),
          join(process.env.LOCALAPPDATA || join(home(), 'AppData', 'Local'), 'Programs', 'Git', 'cmd', 'git.exe'),
          join(home(), 'scoop', 'apps', 'git', 'current', 'cmd', 'git.exe'),
          'git',
        ],
      ),
    install: {
      // Command Line Tools ship git; brew is used when present because it needs no GUI prompt.
      darwin: {
        kind: 'shell',
        command:
          'if command -v brew >/dev/null 2>&1; then brew install git; ' +
          'elif [ -x /opt/homebrew/bin/brew ]; then /opt/homebrew/bin/brew install git; ' +
          'else xcode-select --install; fi',
      },
      // A background service cannot answer a sudo prompt, so only passwordless sudo (or root) works.
      linux: {
        kind: 'shell',
        command:
          'SUDO=""; if [ "$(id -u)" -ne 0 ]; then sudo -n true 2>/dev/null && SUDO="sudo -n" || ' +
          '{ echo "需要管理员权限安装 Git，请在终端手动执行系统包管理器安装" >&2; exit 1; }; fi; ' +
          'if command -v apt-get >/dev/null 2>&1; then $SUDO apt-get install -y -qq git; ' +
          'elif command -v dnf >/dev/null 2>&1; then $SUDO dnf install -y -q git; ' +
          'elif command -v yum >/dev/null 2>&1; then $SUDO yum install -y -q git; ' +
          'elif command -v apk >/dev/null 2>&1; then $SUDO apk add --no-cache git; ' +
          'elif command -v pacman >/dev/null 2>&1; then $SUDO pacman -Sy --noconfirm git; ' +
          'elif command -v zypper >/dev/null 2>&1; then $SUDO zypper --non-interactive install git; ' +
          'else echo "未识别的包管理器" >&2; exit 1; fi',
      },
      win32: {
        kind: 'shell',
        command:
          'winget install --id Git.Git -e --scope user --silent ' +
          '--accept-package-agreements --accept-source-agreements',
      },
    },
  },
  {
    id: 'lark-cli',
    label: 'lark-cli',
    kind: 'base',
    candidates: () => [
      ...toolCandidates('lark-cli'),
      ...posixAndWin(
        ['/opt/homebrew/bin/lark-cli', '/usr/local/bin/lark-cli'],
        [join(home(), 'AppData', 'Roaming', 'npm', 'lark-cli.cmd')],
      ),
      'lark-cli',
    ],
    install: {
      darwin: { kind: 'npm', package: '@larksuite/cli' },
      linux: { kind: 'npm', package: '@larksuite/cli' },
      win32: { kind: 'npm', package: '@larksuite/cli' },
    },
  },
];

export function dependency(id: string): Dependency | undefined {
  return DEPENDENCIES.find((dep) => dep.id === id);
}

/** The install method for this platform, if any. */
export function installMethod(dep: Dependency, platform: NodeJS.Platform = process.platform) {
  return dep.install[platform as InstallPlatform];
}

/**
 * Whether `binary --version` runs. Existence is not enough for base dependencies: macOS ships a
 * `/usr/bin/git` stub that only prompts to install the Command Line Tools.
 */
function runs(binary: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const invocation = buildCliInvocation(binary, ['--version']);
  return new Promise((resolve) => {
    execFile(invocation.cmd, invocation.args, {
      ...invocation.options,
      env,
      timeout: 5_000,
    }, (error) => resolve(!error));
  });
}

/** Locate a dependency on this machine: the first candidate that also runs, see {@link runs}. */
export async function locateDependency(dep: Dependency, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const checked = new Set<string>();
  for (const candidate of dep.candidates()) {
    const binary = resolveExecutable([candidate], env);
    if (!binary || checked.has(binary)) continue;
    checked.add(binary);
    if (await runs(binary, env)) return binary;
  }
  return undefined;
}

/** The text a user can paste into a terminal to install `dep` by hand. */
export function manualInstallCommand(dep: Dependency, platform: NodeJS.Platform = process.platform): string {
  const method = installMethod(dep, platform);
  if (!method) return '';
  if (method.kind === 'npm') {
    return `npm install -g ${method.package}${method.registry ? ` --registry=${method.registry}` : ''}`;
  }
  if (method.kind === 'shell') return method.command;
  return method.url;
}

/** The npm that belongs to the Node running this gateway. */
function npmInvocation(): { cmd: string; args: string[] } {
  // `npm-cli.js` sits next to node in every official distribution layout
  const nodeDir = join(process.execPath, '..');
  const candidates = IS_WIN
    ? [join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : [join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  const cli = resolveExecutable(candidates);
  if (cli) return { cmd: process.execPath, args: [cli] };
  return { cmd: IS_WIN ? 'npm.cmd' : 'npm', args: [] };
}

/**
 * The process to run for an install, or `undefined` when this platform has no runnable install.
 * Exposed for tests and for the card, which shows what will run.
 */
export function installInvocation(
  dep: Dependency,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { cmd: string; args: string[]; shell?: boolean } | undefined {
  const method = installMethod(dep, platform);
  if (!method || method.kind === 'download') return undefined;
  if (method.kind === 'npm') {
    const npm = npmInvocation();
    return {
      cmd: npm.cmd,
      args: [
        ...npm.args,
        'install',
        '-g',
        '--prefix',
        toolsPrefix(env),
        method.package,
        ...(method.registry ? ['--registry', method.registry] : []),
        '--no-audit',
        '--no-fund',
      ],
      shell: IS_WIN && npm.args.length === 0,
    };
  }
  if (platform === 'win32') {
    return {
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', method.command],
    };
  }
  return { cmd: 'bash', args: ['-c', method.command] };
}

export interface InstallResult {
  ok: boolean;
  /** Where the program was found after the install. */
  binary?: string;
  /** Last lines of output, for the card. */
  output: string;
  error?: string;
}

/**
 * Install one dependency and re-locate it. Never throws; a failure is reported in the result.
 * `onOutput` receives output lines as they arrive, for progress on a card.
 */
export async function installDependency(
  id: string,
  {
    env = process.env,
    timeoutMs = 10 * 60_000,
    onOutput,
  }: { env?: NodeJS.ProcessEnv; timeoutMs?: number; onOutput?: (line: string) => void } = {},
): Promise<InstallResult> {
  const dep = dependency(id);
  if (!dep) return { ok: false, output: '', error: `未知依赖 ${id}` };
  const invocation = installInvocation(dep, process.platform, env);
  if (!invocation) {
    const method = installMethod(dep);
    return {
      ok: false,
      output: '',
      error: method?.kind === 'download' ? `请从 ${method.url} 下载安装` : `${dep.label} 在当前系统没有安装方式`,
    };
  }
  applyToolchainPath(env);
  const tail: string[] = [];
  const push = (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      tail.push(text);
      if (tail.length > 20) tail.shift();
      onOutput?.(text);
    }
  };
  const error = await new Promise<string | undefined>((resolve) => {
    const child = execFile(
      invocation.cmd,
      invocation.args,
      {
        env: { ...env, CI: '1', NONINTERACTIVE: '1' },
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        shell: invocation.shell,
      },
      (err) => resolve(err ? String(err.message ?? err).split('\n')[0] : undefined),
    );
    child.stdin?.end();
    child.stdout?.on('data', (data) => push(String(data)));
    child.stderr?.on('data', (data) => push(String(data)));
  });
  applyToolchainPath(env);
  const binary = await locateDependency(dep, env);
  const output = tail.join('\n');
  if (error && !binary) return { ok: false, output, error };
  if (!binary && dep.candidates().length > 0) {
    return { ok: false, output, error: `安装命令已执行，但仍未找到 ${dep.label}` };
  }
  return { ok: true, binary, output };
}
