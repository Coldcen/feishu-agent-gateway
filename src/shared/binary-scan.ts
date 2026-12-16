/**
 * Where to look for an engine's program beyond the gateway's own PATH.
 *
 * The gateway runs as a background service (systemd / LaunchAgent / a scheduled task). A service gets
 * a fixed PATH and never reads `~/.bashrc` / `~/.zshrc`; and `curl … | bash` runs non-interactively,
 * where Ubuntu's `~/.bashrc` returns before its PATH lines. So a `claude` the user's terminal finds
 * through nvm, fnm, Volta, asdf, a custom npm prefix, pnpm, Bun, Homebrew-on-Linux or a vendor
 * script can be on neither the installer's PATH nor the service's. This module lists those places:
 *
 * - **The login shell's PATH.** Asked once, synchronously, the first time it is needed (`$SHELL -ilc`,
 *   so profile and rc files both run; output read between markers because rc files may print), then
 *   refreshed in the background so an install made after the gateway started is picked up.
 * - **Known install directories**, listed without running anything: version-manager trees, npm
 *   prefixes (`NPM_CONFIG_PREFIX`, the `prefix=` line of `~/.npmrc`), and vendor and system bins.
 *
 * Only directories that exist are returned. `FEISHU_NO_BINARY_SCAN=1` turns the scan off (tests use
 * it to keep the machine's own installs out).
 *
 * @module shared/binary-scan
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';

const IS_WIN = process.platform === 'win32';
const SHELL_MARK = '__FG_PATH__';
/** How long the directory listing is reused before it is rebuilt. */
const DIRS_TTL_MS = 30_000;
/** How often the login shell is asked again, in the background. */
const SHELL_TTL_MS = 5 * 60_000;

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** Version directories under `root`, newest name first, each joined with `tail`. */
function versionDirs(root: string, ...tail: string[]): string[] {
  return listDir(root)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((version) => join(root, version, ...tail));
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME || env.USERPROFILE || homedir();
}

function shellOf(env: NodeJS.ProcessEnv): string {
  if (env.SHELL) return env.SHELL;
  try {
    if (userInfo().shell) return userInfo().shell as string;
  } catch {
    // No passwd entry (some containers)
  }
  return existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
}

/** The `prefix=` an `.npmrc` sets, with `~` and `${HOME}` expanded. */
function npmrcPrefix(file: string, home: string): string | undefined {
  try {
    const line = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .find((l) => /^\s*prefix\s*=/.test(l));
    const value = line?.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, '');
    if (!value) return undefined;
    return value.replace(/^~(?=$|[\\/])/, home).replace(/\$\{?HOME\}?/g, home);
  } catch {
    return undefined;
  }
}

// --- login shell PATH -----------------------------------------------------------------------------

interface ShellCache {
  key: string;
  dirs: string[];
  at: number;
  refreshing: boolean;
}
let shellCache: ShellCache | undefined;

function parseShellPath(out: string): string[] {
  const value = out.split(SHELL_MARK)[1] ?? '';
  return value.split(delimiter).filter((dir) => dir.startsWith('/'));
}

function shellArgs(): string[] {
  return ['-ilc', `printf '${SHELL_MARK}%s${SHELL_MARK}' "$PATH"`];
}

/** The PATH the user's terminal has. Empty on Windows, where services already get the user PATH. */
export function loginShellPathDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  if (IS_WIN || env.FEISHU_NO_BINARY_SCAN === '1') return [];
  const shell = shellOf(env);
  const key = `${shell}|${homeOf(env)}`;
  const options = { env, encoding: 'utf8' as const, timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] as any };
  if (!shellCache || shellCache.key !== key) {
    let dirs: string[] = [];
    try {
      dirs = parseShellPath(String(execFileSync(shell, shellArgs(), options)));
    } catch {
      // Missing shell, a hanging rc file, or a non-zero exit: the known directories still apply
    }
    shellCache = { key, dirs, at: Date.now(), refreshing: false };
  } else if (Date.now() - shellCache.at > SHELL_TTL_MS && !shellCache.refreshing) {
    const cache = shellCache;
    cache.refreshing = true;
    try {
      const child = execFile(shell, shellArgs(), options, (err, stdout) => {
        cache.refreshing = false;
        cache.at = Date.now();
        if (!err) cache.dirs = parseShellPath(String(stdout));
      });
      child.unref?.();
    } catch {
      cache.refreshing = false;
      cache.at = Date.now();
    }
  }
  return shellCache.dirs;
}

// --- known install directories --------------------------------------------------------------------

function posixKnownDirs(env: NodeJS.ProcessEnv): string[] {
  const home = homeOf(env);
  const xdgData = env.XDG_DATA_HOME || join(home, '.local', 'share');
  const nvmDir = env.NVM_DIR || join(home, '.nvm');
  const fnmDir = env.FNM_DIR || join(xdgData, 'fnm');
  const npmPrefixes = [env.NPM_CONFIG_PREFIX, env.npm_config_prefix, npmrcPrefix(join(home, '.npmrc'), home)]
    .filter((p): p is string => Boolean(p))
    .map((p) => join(p, 'bin'));
  return [
    // Vendor scripts and per-user bins
    join(home, '.local', 'bin'),
    join(home, 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.claude', 'bin'),
    join(home, '.kiro', 'bin'),
    join(home, '.cursor', 'bin'),
    join(home, '.codex', 'bin'),
    join(home, '.qoder', 'bin'),
    join(home, '.gemini', 'antigravity', 'bin'),
    join(home, '.cargo', 'bin'),
    // npm prefixes
    ...npmPrefixes,
    join(home, '.npm-global', 'bin'),
    join(home, '.npm-packages', 'bin'),
    join(home, '.npm', 'bin'),
    join(home, '.node_modules', 'bin'),
    // Node version managers
    ...(env.NVM_BIN ? [env.NVM_BIN] : []),
    ...versionDirs(join(nvmDir, 'versions', 'node'), 'bin'),
    join(fnmDir, 'aliases', 'default', 'bin'),
    ...versionDirs(join(fnmDir, 'node-versions'), 'installation', 'bin'),
    join(home, '.fnm', 'aliases', 'default', 'bin'),
    ...versionDirs(join(home, '.fnm', 'node-versions'), 'installation', 'bin'),
    join(env.VOLTA_HOME || join(home, '.volta'), 'bin'),
    join(env.ASDF_DATA_DIR || join(home, '.asdf'), 'shims'),
    join(xdgData, 'mise', 'shims'),
    join(home, '.local', 'share', 'mise', 'shims'),
    ...versionDirs(join(xdgData, 'mise', 'installs', 'node'), 'bin'),
    join(env.N_PREFIX || '/usr/local', 'bin'),
    ...versionDirs(join(home, '.nodenv', 'versions'), 'bin'),
    join(home, '.nodenv', 'shims'),
    // Other package managers
    env.PNPM_HOME || join(xdgData, 'pnpm'),
    join(home, 'Library', 'pnpm'),
    join(env.BUN_INSTALL || join(home, '.bun'), 'bin'),
    join(home, '.yarn', 'bin'),
    join(home, '.config', 'yarn', 'global', 'node_modules', '.bin'),
    '/home/linuxbrew/.linuxbrew/bin',
    join(home, '.linuxbrew', 'bin'),
    '/opt/homebrew/bin',
    '/snap/bin',
    // System
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/local/sbin',
    ...listDir('/opt').map((name) => join('/opt', name, 'bin')),
    ...listDir('/usr/share')
      .filter((name) => /^(kiro|cursor|qoder|claude)/i.test(name))
      .map((name) => join('/usr/share', name, 'bin')),
  ];
}

function winKnownDirs(env: NodeJS.ProcessEnv): string[] {
  const home = homeOf(env);
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  return [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.kiro', 'bin'),
    ...(env.NPM_CONFIG_PREFIX ? [env.NPM_CONFIG_PREFIX] : []),
    join(appData, 'npm'),
    ...(env.NVM_SYMLINK ? [env.NVM_SYMLINK] : []),
    ...(env.NVM_HOME ? versionDirs(env.NVM_HOME) : []),
    join(programFiles, 'nodejs'),
    join(env.VOLTA_HOME || join(localAppData, 'Volta'), 'bin'),
    env.PNPM_HOME || join(localAppData, 'pnpm'),
    join(env.BUN_INSTALL || join(home, '.bun'), 'bin'),
    join(env.SCOOP || join(home, 'scoop'), 'shims'),
    join(localAppData, 'Microsoft', 'WinGet', 'Links'),
    join(localAppData, 'Programs', 'kiro-cli'),
    join(localAppData, 'Programs', 'Kiro', 'bin'),
    join(localAppData, 'cursor-agent'),
  ];
}

let dirsCache: { key: string; dirs: string[]; at: number } | undefined;

/**
 * Every existing directory worth searching for an engine program, after the process PATH: the login
 * shell's PATH first (it reflects what the user's terminal would run), then the known directories.
 */
export function extraSearchDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.FEISHU_NO_BINARY_SCAN === '1') return [];
  const key = `${homeOf(env)}|${env.SHELL ?? ''}`;
  if (dirsCache && dirsCache.key === key && Date.now() - dirsCache.at < DIRS_TTL_MS) {
    // The shell list refreshes on its own schedule; fold its latest value in
    return [...new Set([...loginShellPathDirs(env), ...dirsCache.dirs])];
  }
  const known = (IS_WIN ? winKnownDirs(env) : posixKnownDirs(env)).filter(isDir);
  dirsCache = { key, dirs: [...new Set(known)], at: Date.now() };
  return [...new Set([...loginShellPathDirs(env), ...dirsCache.dirs])].filter(isDir);
}

/** For tests: forget cached results. */
export function resetBinaryScan(): void {
  shellCache = undefined;
  dirsCache = undefined;
}
