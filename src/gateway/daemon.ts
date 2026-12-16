/**
 * Cross-Platform Background Daemon & Auto-Start Service Manager
 *
 * Supports:
 * - macOS (`darwin`): `~/Library/LaunchAgents/com.coldcen.feishu-gateway.plist` (`launchctl`)
 * - Linux (`linux`): `~/.config/systemd/user/feishu-gateway.service` (`systemctl --user`),
 *   with automatic fallback to a detached background process + PID file in container/WSL environments.
 * - Windows (`win32`): Windows Task Scheduler (`schtasks /Create /SC ONLOGON`) + hidden VBS launcher
 *   so no black CMD window flashes on login or background run.
 *
 * Also writes the global CLI wrapper (`~/.local/bin/feishu-gateway` on POSIX,
 * `%USERPROFILE%\.feishu-channel\bin\feishu-gateway.cmd` on Windows).
 *
 * @module gateway/daemon
 */

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { AgentDetector } from '../engines/detector.js';
import { DEFAULT_STATE_DIR } from './bootstrap.js';
import { ROOT_DIR } from './updater.js';
import { loginShellPathDirs } from '../shared/binary-scan.js';
import { toolchainPathDirs, toolsBinDir } from '../shared/toolchain.js';
import { DEPENDENCIES, installDependency, installMethod, locateDependency, manualInstallCommand } from '../shared/dependencies.js';
import { instanceToken, writeAtomically } from '../shared/atomic-write.js';

const MAC_LABEL = 'com.coldcen.feishu-gateway';
const LEGACY_MAC_LABEL = 'com.dsh.feishu-gateway';
const LINUX_SERVICE = 'feishu-gateway.service';
const WIN_TASK_NAME = 'FeishuMultiAgentGateway';
const WIN_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const STATE_MARKER = '.feishu-gateway-state';
const STATE_MARKER_CONTENT = 'feishu-gateway-state-v1';
const MAX_LOG_READ_BYTES = 1024 * 1024;

/**
 * Build a comprehensive PATH string that preserves Homebrew, Cursor CLI, DSH CLI, and user local bins
 * when running inside a minimal LaunchAgent / systemd environment.
 *
 * @returns {string}
 */
function buildDaemonPathEnv() {
  const home = homedir();
  const candidates =
    process.platform === 'win32'
      ? [
          join(home, '.feishu-channel', 'bin'),
          join(home, '.codex', 'bin'),
          join(home, '.local', 'bin'),
          join(home, 'AppData', 'Roaming', 'npm'),
          join(home, 'AppData', 'Local', 'cursor-agent'),
          join(home, 'AppData', 'Local', 'Programs', 'cursor', 'resources', 'app', 'bin'),
          join(home, 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin'),
          join(home, 'AppData', 'Local', 'Programs', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin'),
          join(process.env.ProgramFiles || 'C:\\Program Files', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin'),
          join(home, 'AppData', 'Local', 'Programs', 'Git', 'cmd'),
          join(home, 'AppData', 'Local', 'Programs', 'Git', 'bin'),
          join(home, 'AppData', 'Local', 'Programs', 'Git', 'usr', 'bin'),
          join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd'),
          join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin'),
          join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin'),
        ]
      : [
          join(home, '.local', 'bin'),
          join(home, '.codex', 'bin'),
          join(home, '.kiro', 'bin'),
          join(home, '.cursor', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
          '/bin',
          '/usr/sbin',
          '/sbin',
          '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin',
          join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin'),
          '/Applications/Cursor.app/Contents/Resources/app/bin',
        ];
  const current = (process.env.PATH || '').split(delimiter).filter(Boolean);
  // The Node running the gateway leads, see `shared/toolchain.ts`. The user's terminal PATH follows:
  // `curl … | bash` runs non-interactive, and Ubuntu's ~/.bashrc returns early then, so an nvm /
  // ~/.npm-global `claude` is on neither the installer's PATH nor the unit's. The gateway's private
  // tool prefix (base tools only) comes last so it never shadows an engine the user installed.
  const tools = toolsBinDir();
  const dirs = [...toolchainPathDirs(), ...candidates, ...current, ...loginShellPathDirs()].filter((dir) => dir !== tools);
  return [...new Set<any>([...dirs, tools])].join(delimiter);
}

function preferStableMacNodeBin(nodeBin, platform) {
  const value = String(nodeBin || '');
  if (platform !== 'darwin' || !/\/Cellar\/node(?:@[^/]+)?\//.test(value)) return value;
  const candidates = value.startsWith('/usr/local/')
    ? ['/usr/local/bin/node', '/opt/homebrew/bin/node']
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node'];
  return candidates.find((candidate) => existsSync(candidate)) || value;
}

function hasValidStateMarker(stateDir) {
  const markerPath = join(stateDir, STATE_MARKER);
  try {
    const markerStat = lstatSync(markerPath);
    return markerStat.isFile() && !markerStat.isSymbolicLink() && readFileSync(markerPath, 'utf8').trim() === STATE_MARKER_CONTENT;
  } catch {
    return false;
  }
}

function pathTreeHasNoLinks(home, target) {
  const resolvedHome = resolve(home);
  let current = resolve(target);
  while (current !== resolvedHome) {
    if (current === dirname(current)) return false;
    try {
      if (lstatSync(current).isSymbolicLink()) return false;
    } catch {
      return false;
    }
    current = dirname(current);
  }
  return true;
}

function resolveSafeStateDirForDelete(paths) {
  if (!existsSync(paths.stateDir)) return resolve(paths.stateDir);
  const rawSegments = String(paths.stateDir).replace(/\\/g, '/').split('/');
  if (rawSegments.includes('..')) return undefined;
  if (!pathTreeHasNoLinks(paths.home, paths.stateDir)) return undefined;
  let resolvedState;
  let resolvedHome;
  try {
    // Compare physical paths and return that exact path to the caller for deletion.
    resolvedState = realpathSync(paths.stateDir);
    resolvedHome = realpathSync(paths.home);
  } catch {
    return undefined;
  }
  const homeRelative = relative(resolvedHome, resolvedState);
  const insideHome =
    homeRelative !== '' &&
    homeRelative !== '..' &&
    !homeRelative.startsWith(`..${sep}`) &&
    !isAbsolute(homeRelative);
  if (!insideHome) return undefined;
  const legacyDefault = resolve(resolvedHome, '.feishu-channel');
  return resolvedState === legacyDefault || hasValidStateMarker(resolvedState)
    ? resolvedState
    : undefined;
}

function stateDirAllowsRecursiveDelete(paths) {
  return Boolean(resolveSafeStateDirForDelete(paths));
}

/**
 * Resolve paths used by the daemon manager.
 *
 * @param {object} [options]
 * @param {string} [options.stateDir]
 * @param {string} [options.appDir]
 * @param {string} [options.nodeBin]
 * @param {string} [options.platform]
 */
function resolveDaemonPaths(options: any = {}) {
  const home = homedir();
  const stateDir = options.stateDir || DEFAULT_STATE_DIR;
  const platform = options.platform || process.platform;
  const installedAppDir = join(stateDir, 'app');
  const appDir =
    options.appDir || (existsSync(join(installedAppDir, 'bin', 'gateway.js')) ? installedAppDir : ROOT_DIR);
  const entryScript = join(appDir, 'bin', 'gateway.js');
  const nodeBin = preferStableMacNodeBin(options.nodeBin || process.execPath, platform);
  const logDir = join(stateDir, 'logs');
  const logFile = join(logDir, 'gateway.log');
  const pidFile = join(stateDir, 'gateway.pid');

  const plistPath = join(home, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`);
  const legacyPlistPath = join(home, 'Library', 'LaunchAgents', `${LEGACY_MAC_LABEL}.plist`);
  const systemdPath = join(home, '.config', 'systemd', 'user', LINUX_SERVICE);
  const binDir = join(stateDir, 'bin');
  // The login item shows the executable's NAME. A private copy of the node binary named after the
  // service is what makes macOS's login-items list say「feishu-gateway」instead of a bare「node」.
  const namedNodePath = join(binDir, 'feishu-gateway');
  const vbsPath = join(binDir, 'run-hidden.vbs');
  const cmdWrapperPath = join(binDir, 'feishu-gateway.cmd');
  const posixWrapperPath = join(home, '.local', 'bin', 'feishu-gateway');
  const usrLocalWrapperPath = '/usr/local/bin/feishu-gateway';

  return {
    home,
    stateDir,
    runtimeStateDir: resolve(stateDir),
    appDir,
    entryScript,
    nodeBin,
    logDir,
    logFile,
    pidFile,
    platform,
    plistPath,
    legacyPlistPath,
    systemdPath,
    binDir,
    namedNodePath,
    vbsPath,
    cmdWrapperPath,
    posixWrapperPath,
    usrLocalWrapperPath,
  };
}

/**
 * Keep a private copy of the node binary named after the service, for the launchd ProgramArguments.
 *
 * macOS's Background Task Management lists a login item by its executable's name, so launching
 * `/opt/homebrew/bin/node` showed the gateway as a bare「node」— indistinguishable from any stray
 * interpreter. A copy at `~/.feishu-channel/bin/feishu-gateway` carries the service's name into that
 * list (and Activity Monitor). The copy is refreshed whenever the chosen node changes (a Homebrew
 * upgrade moves the Cellar path), and re-signed ad-hoc: copying a signed Mach-O invalidates its
 * signature, and arm64 macOS refuses to exec an unsigned one.
 *
 * **Homebrew's node is a thin launcher over `libnode.dylib` resolved via `@rpath` relative to the
 * executable** — a bare copy dies with `Library not loaded`. The copy's rpath is rewritten to the
 * original's lib directory so the dylib (and its own Homebrew dependencies) still resolve.
 *
 * The copy is proven with `--version` before it is trusted. Any failure falls back to the plain node
 * path — a login item under a less friendly name beats a service that does not start.
 */
export async function ensureNamedNodeBinary(paths) {
  if (paths.platform !== 'darwin') return paths.nodeBin;
  try {
    const source = realpathSync(paths.nodeBin);
    let current;
    try {
      current = readFileSync(`${paths.namedNodePath}.source`, 'utf8').trim();
    } catch {}
    if (current !== source || !existsSync(paths.namedNodePath)) {
      await mkdir(paths.binDir, { recursive: true });
      await copyFile(source, paths.namedNodePath);
      await chmod(paths.namedNodePath, 0o755);
      // Point the copy's @rpath at the original's lib dir (Homebrew lays node out as bin/ + lib/).
      // The thin launcher carries `@loader_path/../lib`; an -rpath rewrite needs the OLD path to
      // match exactly, and a static node has no such entry at all — add absolute lib dirs as
      // additional rpaths instead, which works for both layouts and never removes anything.
      //
      // **Version-stable first.** The realpath'd Cellar dir (`…/Cellar/node/26.12.0/lib`) is deleted
      // by `brew upgrade` + cleanup, which would leave the copy dead and KeepAlive crash-looping.
      // Homebrew's `opt` symlink (`/opt/homebrew/opt/node/lib`) survives upgrades, so it leads; the
      // Cellar path is the fallback for layouts without an opt link.
      const rpathCandidates = [];
      // Derive the opt path from the REAL path: the bin path is usually the opt symlink itself
      // (`/opt/homebrew/bin/node`), whose `../opt` would be nonsense. The Cellar layout is
      // `…/Cellar/node/<ver>/bin/node`, so the prefix's `opt/node/lib` is the stable sibling.
      const cellarMatch = source.match(/^(.*)\/Cellar\/node(?:@[^/]+)?\/[^/]+\/bin\/node$/);
      if (cellarMatch) rpathCandidates.push(join(cellarMatch[1], 'opt', 'node', 'lib'));
      const optMatch = String(paths.nodeBin).match(/^(.*)\/opt\/node(?:@[^/]+)?\/bin\/node$/);
      if (optMatch) rpathCandidates.push(join(optMatch[1], 'opt', 'node', 'lib'));
      rpathCandidates.push(join(dirname(source), '..', 'lib'));
      for (const lib of [...new Set(rpathCandidates)]) {
        if (!existsSync(lib)) continue;
        try {
          execFileSync('install_name_tool', ['-add_rpath', lib, paths.namedNodePath], { stdio: 'ignore' });
        } catch {
          // Already present (a re-copy over an existing file) or a static binary: either is fine.
        }
      }
      // Ad-hoc re-sign: the copy lost the original's signature, and the kernel kills unsigned arm64
      // binaries at exec. `codesign` ships with every macOS that runs this gateway.
      execFileSync('codesign', ['--force', '--sign', '-', paths.namedNodePath], { stdio: 'ignore' });
      // Prove it actually runs before the plist is pointed at it.
      execFileSync(paths.namedNodePath, ['--version'], { stdio: 'ignore', timeout: 10_000 });
      await writeFile(`${paths.namedNodePath}.source`, `${source}\n`, 'utf8');
    }
    return paths.namedNodePath;
  } catch {
    await rm(paths.namedNodePath, { force: true }).catch(() => {});
    await rm(`${paths.namedNodePath}.source`, { force: true }).catch(() => {});
    return paths.nodeBin;
  }
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Render macOS LaunchAgent plist XML.
 *
 * @param {ReturnType<typeof resolveDaemonPaths>} paths
 * @returns {string}
 */
function renderLaunchdPlist(paths) {
  const envPath = buildDaemonPathEnv();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(MAC_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(paths.nodeBin)}</string>
    <string>${escapeXml(paths.entryScript)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(paths.appDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(envPath)}</string>
    <key>HOME</key>
    <string>${escapeXml(paths.home)}</string>
    <key>FEISHU_GATEWAY_STATE_DIR</key>
    <string>${escapeXml(paths.runtimeStateDir)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(paths.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(paths.logFile)}</string>
</dict>
</plist>
`;
}

/**
 * Render Linux systemd user service unit content.
 *
 * @param {ReturnType<typeof resolveDaemonPaths>} paths
 * @returns {string}
 */
function renderSystemdUnit(paths) {
  // systemd expands `%x` specifiers everywhere in a unit file, so a literal `%` must be doubled.
  const esc = (value) => String(value ?? '').replace(/%/g, '%%');
  const escapedValue = (value: string) => esc(value).replace(/[\\"]/g, '\\$&');
  const envPath = esc(buildDaemonPathEnv());
  return `[Unit]
Description=Feishu Multi-Agent Gateway (DeepSeek Harness + Cursor + Claude Code + Kiro + Codex + Qoder + Antigravity)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${esc(paths.appDir)}
Environment="HOME=${esc(paths.home)}"
Environment="PATH=${envPath}"
Environment="FEISHU_GATEWAY_STATE_DIR=${escapedValue(paths.runtimeStateDir)}"
ExecStart="${esc(paths.nodeBin)}" "${esc(paths.entryScript)}"
Restart=always
RestartSec=3
StandardOutput=append:${esc(paths.logFile)}
StandardError=append:${esc(paths.logFile)}

[Install]
WantedBy=default.target
`;
}

/**
 * Check if a PID is currently alive.
 *
 * @param {number} pid
 * @returns {boolean}
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read PID from pidFile if the process is still running.
 *
 * @param {string} pidFile
 * @returns {number | null}
 */
function readRunningPid(pidFile) {
  if (!existsSync(pidFile)) return null;
  try {
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    return isPidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Spawn a detached background gateway process and record its PID in `gateway.pid`.
 * Used on Windows and on Linux environments without `systemd --user`.
 *
 * @param {ReturnType<typeof resolveDaemonPaths>} paths
 * @returns {Promise<number>}
 */
async function startDetachedProcess(paths) {
  const existingPid = readRunningPid(paths.pidFile);
  if (existingPid) return existingPid;

  mkdirSync(paths.logDir, { recursive: true });
  const outFd = openSync(paths.logFile, 'a');
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(paths.nodeBin, [paths.entryScript], {
      cwd: paths.appDir,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, outFd],
      env: {
        ...process.env,
        PATH: buildDaemonPathEnv(),
        FEISHU_GATEWAY_STATE_DIR: paths.runtimeStateDir,
      },
    });
    await once(child, 'spawn');
  } finally {
    closeSync(outFd);
  }
  const pid = child.pid;
  if (!pid) throw new Error('网关后台进程启动后没有返回 PID');
  try {
    await writeAtomically(paths.pidFile, `${pid}\n`, instanceToken());
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    child.unref();
  }
  return pid;
}

/**
 * Stop the detached background process recorded in `gateway.pid`.
 *
 * @param {string} pidFile
 */
async function stopDetachedProcess(pidFile, platform = process.platform) {
  const pid = readRunningPid(pidFile);
  if (pid) {
    if (platform === 'win32') {
      killWindowsProcessTree(pid);
    } else {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
    await waitForPidsExit([pid]);
  }
  await unlink(pidFile).catch(() => {});
}

/**
 * Wait until every PID has exited (the supervisor needs up to ~6s to stop its worker), so a
 * restart never overlaps two gateways consuming the same bot.
 *
 * @param {number[]} pids
 * @param {number} [timeoutMs]
 */
async function waitForPidsExit(pids, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (pids.some((pid) => isPidAlive(pid)) && Date.now() < deadline) {
    await new Promise<any>((r) => setTimeout(r, 200));
  }
}

/**
 * `process.kill` on Windows terminates only that one PID and orphans the worker and agent
 * children, so stop the whole tree instead.
 *
 * @param {number} pid
 */
function killWindowsProcessTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10_000,
    });
  } catch {}
}

/**
 * Find background gateway supervisors on Windows. The logon task starts the gateway through
 * `run-hidden.vbs` without writing `gateway.pid`, so the PID file alone misses it. Matches
 * `node.exe "<entry>"` with no subcommand, which excludes `--worker` children and CLI calls.
 *
 * @param {ReturnType<typeof resolveDaemonPaths>} paths
 * @returns {number[]}
 */
function findWindowsGatewayPids(paths) {
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue';",
    '$entry = $env:FEISHU_GATEWAY_ENTRY.ToLowerInvariant();',
    `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {`,
    '  $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($entry) -and',
    `  $_.CommandLine -match 'gateway\\.js"?\\s*$'`,
    '} | ForEach-Object { $_.ProcessId }',
  ].join(' ');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 8_000,
      env: { ...process.env, FEISHU_GATEWAY_ENTRY: paths.entryScript },
    });
    return out
      .split(/\r?\n/)
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

/**
 * Stop every background gateway on Windows: the PID-file instance and any started by the logon task.
 *
 * @param {ReturnType<typeof resolveDaemonPaths>} paths
 */
async function stopWindowsGateway(paths) {
  const pids = new Set<number>(findWindowsGatewayPids(paths));
  const filePid = readRunningPid(paths.pidFile);
  if (filePid) pids.add(filePid);
  for (const pid of pids) killWindowsProcessTree(pid);
  await waitForPidsExit([...pids]);
  await unlink(paths.pidFile).catch(() => {});
}

/**
 * Register Windows logon autostart for `run-hidden.vbs`. A scheduled ONLOGON task needs rights a
 * standard user often lacks, so fall back to the per-user `Run` registry key, which never does.
 *
 * @param {ReturnType<typeof resolveDaemonPaths>} paths
 * @returns {{ autostart: 'task' | 'run-key' | 'none', warning?: string }}
 */
function registerWindowsAutostart(paths) {
  const command = `wscript.exe "${paths.vbsPath}"`;
  let taskError = '';
  try {
    execFileSync(
      'schtasks',
      ['/Create', '/F', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/TN', WIN_TASK_NAME, '/TR', command],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: 15_000 },
    );
    // Drop a Run entry left by an earlier fallback so the gateway is not launched twice at logon.
    try {
      execFileSync('reg', ['delete', WIN_RUN_KEY, '/v', WIN_TASK_NAME, '/f'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {}
    return { autostart: 'task' };
  } catch (err) {
    taskError = String(err?.stderr || err?.message || err).trim();
  }
  try {
    execFileSync('reg', ['add', WIN_RUN_KEY, '/v', WIN_TASK_NAME, '/t', 'REG_SZ', '/d', command, '/f'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
    return { autostart: 'run-key' };
  } catch (err) {
    return {
      autostart: 'none',
      warning: `开机自启注册失败（计划任务：${taskError.slice(0, 120)}；注册表 Run：${String(err?.message ?? err).slice(0, 120)}），本次已在后台启动，重启电脑后需手动执行 feishu-gateway restart`,
    };
  }
}

/**
 * Remove both Windows autostart entries.
 */
function unregisterWindowsAutostart() {
  try {
    execFileSync('schtasks', ['/Delete', '/F', '/TN', WIN_TASK_NAME], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 15_000,
    });
  } catch {}
  try {
    execFileSync('reg', ['delete', WIN_RUN_KEY, '/v', WIN_TASK_NAME, '/f'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
  } catch {}
}

/**
 * Install the `feishu-gateway` CLI wrapper in `~/.local/bin` (POSIX) or `~/.feishu-channel/bin` (Windows).
 *
 * @param {ReturnType<typeof resolveDaemonPaths>} paths
 */
async function installCliWrapper(paths) {
  if (paths.platform === 'win32') {
    await mkdir(dirname(paths.cmdWrapperPath), { recursive: true });
    const escapeBatch = (value: string) => value.replace(/%/g, '%%');
    const invoke = `"${escapeBatch(paths.nodeBin)}" "${escapeBatch(paths.entryScript)}" %*`;
    const state = `set "FEISHU_GATEWAY_STATE_DIR=${escapeBatch(paths.runtimeStateDir)}"`;
    // cmd.exe decodes batch lines with the console code page (936 on Chinese Windows), so a UTF-8
    // path such as C:\Users\<中文用户名> breaks. Switch to UTF-8 only around the call and restore it after.
    const cmdLines = /^[\x00-\x7f]*$/.test(invoke + state)
      ? ['@echo off', 'setlocal DisableDelayedExpansion', state, invoke]
      : [
          '@echo off',
          'setlocal DisableDelayedExpansion',
          'set "FEISHU_GW_CP="',
          `for /f "tokens=*" %%a in ('chcp') do for %%b in (%%a) do set "FEISHU_GW_CP=%%b"`,
          'if defined FEISHU_GW_CP set "FEISHU_GW_CP=%FEISHU_GW_CP:.=%"',
          'chcp 65001 >nul',
          state,
          invoke,
          'set "FEISHU_GW_RC=%ERRORLEVEL%"',
          'if defined FEISHU_GW_CP chcp %FEISHU_GW_CP% >nul',
          'exit /b %FEISHU_GW_RC%',
        ];
    await writeFile(paths.cmdWrapperPath, `${cmdLines.join('\r\n')}\r\n`, 'utf8');
    return paths.cmdWrapperPath;
  }

  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  const shContent = `#!/usr/bin/env bash\nexport FEISHU_GATEWAY_STATE_DIR=${quote(paths.runtimeStateDir)}\nexec ${quote(paths.nodeBin)} ${quote(paths.entryScript)} "$@"\n`;
  await writeAtomically(paths.posixWrapperPath, shContent, instanceToken(), { mode: 0o755 });
  return paths.posixWrapperPath;
}

/**
 * `launchctl bootstrap` right after `bootout` often fails with "5: Input/output error" while
 * launchd is still tearing the old job down, so retry briefly.
 *
 * @param {number} uid
 * @param {string} plistPath
 */
async function bootstrapLaunchAgent(uid, plistPath) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'ignore' });
      return true;
    } catch {}
    try {
      // Already loaded counts as success.
      execFileSync('launchctl', ['print', `gui/${uid}/${MAC_LABEL}`], { stdio: 'ignore' });
      return true;
    } catch {}
    await new Promise<any>((r) => setTimeout(r, 300));
  }
  return false;
}

/**
 * Keep the systemd user manager running after logout and start it at boot, otherwise the gateway
 * stops as soon as the SSH session that installed it ends.
 *
 * @returns {string | undefined} a warning when linger could not be enabled
 */
function ensureSystemdLinger() {
  const user = process.env.USER || process.env.LOGNAME || '';
  if (!user) return undefined;
  try {
    const out = execFileSync('loginctl', ['show-user', user, '-p', 'Linger'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
    });
    if (/Linger=yes/i.test(out)) return undefined;
  } catch {}
  try {
    execFileSync('loginctl', ['enable-linger', user], { stdio: 'ignore', timeout: 5_000 });
    return undefined;
  } catch {
    return `未能开启 systemd linger，退出登录（如 SSH 断开）后网关会停止、开机也不会自启。请执行：sudo loginctl enable-linger ${user}`;
  }
}

/**
 * Check whether `systemctl --user` is available and functional on Linux.
 */
function hasSystemdUser() {
  if (process.platform !== 'linux') return false;
  try {
    execFileSync('systemctl', ['--user', 'status'], { stdio: 'ignore', timeout: 3_000 });
    return true;
  } catch (err) {
    // Exit code 3 simply means no unit specified, which still proves systemd user bus is reachable
    return err?.status === 3 || err?.status === 0;
  }
}

/**
 * Install and start the cross-platform background daemon.
 *
 * @param {object} [options]
 * @param {string} [options.stateDir]
 * @param {string} [options.appDir]
 * @param {string} [options.nodeBin]
 */
export async function installDaemon(options: any = {}) {
  const paths = resolveDaemonPaths(options);
  await mkdir(paths.logDir, { recursive: true });
  const wrapperPath = await installCliWrapper(paths);

  if (paths.platform === 'darwin') {
    await stopDetachedProcess(paths.pidFile);
    await mkdir(dirname(paths.plistPath), { recursive: true });
    const launchNode = await ensureNamedNodeBinary(paths);
    await writeFile(paths.plistPath, renderLaunchdPlist({ ...paths, nodeBin: launchNode }), 'utf8');
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}`, paths.plistPath], { stdio: 'ignore' });
    } catch {}
    let loadedByLaunchd = false;
    try {
      if (!(await bootstrapLaunchAgent(uid, paths.plistPath))) throw new Error('bootstrap failed');
      execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${MAC_LABEL}`], { stdio: 'ignore' });
      loadedByLaunchd = true;
    } catch {
      try {
        execFileSync('launchctl', ['load', '-w', paths.plistPath], { stdio: 'ignore' });
        loadedByLaunchd = true;
      } catch {}
    }
    if (loadedByLaunchd) {
      for (let i = 0; i < 12; i += 1) {
        if (getDaemonStatus(options).running) break;
        await new Promise<any>((r) => setTimeout(r, 150));
      }
    } else if (!getDaemonStatus(options).running) {
      await startDetachedProcess(paths);
    }
    return { ok: true, mode: 'launchd', servicePath: paths.plistPath, wrapperPath, logFile: paths.logFile };
  }

  if (paths.platform === 'linux' && hasSystemdUser()) {
    await stopDetachedProcess(paths.pidFile);
    await mkdir(dirname(paths.systemdPath), { recursive: true });
    await writeFile(paths.systemdPath, renderSystemdUnit(paths), 'utf8');
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
      execFileSync('systemctl', ['--user', 'enable', LINUX_SERVICE], { stdio: 'ignore' });
      execFileSync('systemctl', ['--user', 'restart', LINUX_SERVICE], { stdio: 'ignore' });
      const warning = ensureSystemdLinger();
      return {
        ok: true,
        mode: 'systemd',
        servicePath: paths.systemdPath,
        wrapperPath,
        logFile: paths.logFile,
        ...(warning ? { warning } : {}),
      };
    } catch (err) {
      try {
        execFileSync('systemctl', ['--user', 'disable', '--now', LINUX_SERVICE], { stdio: 'ignore' });
      } catch {}
      await rm(paths.systemdPath, { force: true }).catch(() => {});
      const pid = await startDetachedProcess(paths);
      return {
        ok: true,
        mode: 'detached-pid',
        pid,
        servicePath: paths.pidFile,
        wrapperPath,
        logFile: paths.logFile,
        warning: `systemd 用户服务注册失败（${String(err?.message ?? err).slice(0, 120)}），已改为后台进程运行，开机不会自启`,
      };
    }
  }

  if (paths.platform === 'win32') {
    await mkdir(dirname(paths.vbsPath), { recursive: true });
    const escVbs = (s) => String(s ?? '').replace(/"/g, '""');
    const vbsContent = [
      'Set WshShell = CreateObject("WScript.Shell")',
      'Set ProcessEnv = WshShell.Environment("PROCESS")',
      `ProcessEnv("FEISHU_GATEWAY_STATE_DIR") = "${escVbs(paths.runtimeStateDir)}"`,
      `WshShell.CurrentDirectory = "${escVbs(paths.appDir)}"`,
      `WshShell.Run "cmd.exe /d /s /c """"${escVbs(paths.nodeBin)}"" ""${escVbs(paths.entryScript)}"" >> ""${escVbs(paths.logFile)}"" 2>&1""", 0, False`,
      '',
    ].join('\r\n');
    // WSH reads a BOM-less script in the ANSI code page, which mangles non-ASCII user paths; UTF-16LE with BOM is read as Unicode.
    await writeFile(paths.vbsPath, `\ufeff${vbsContent}`, 'utf16le');
    const { autostart, warning } = registerWindowsAutostart(paths);
    await stopWindowsGateway(paths);
    const pid = await startDetachedProcess(paths);
    return {
      ok: true,
      mode: 'windows-task',
      autostart,
      pid,
      servicePath: paths.vbsPath,
      wrapperPath,
      logFile: paths.logFile,
      ...(warning ? { warning } : {}),
    };
  }

  // Fallback for Linux containers / WSL without systemd
  await stopDetachedProcess(paths.pidFile, paths.platform);
  const pid = await startDetachedProcess(paths);
  return {
    ok: true,
    mode: 'detached-pid',
    pid,
    servicePath: paths.pidFile,
    wrapperPath,
    logFile: paths.logFile,
    warning: '未检测到可用的 systemd 用户服务，已以后台进程运行，开机不会自启',
  };
}

/**
 * Start the background daemon service.
 *
 * @param {object} [options]
 */
export async function startDaemon(options: any = {}) {
  const paths = resolveDaemonPaths(options);
  if (paths.platform === 'darwin' && existsSync(paths.plistPath)) {
    // Self-heal: the plist may point at the named node copy whose backing lib a `brew upgrade`
    // removed. Prove it still runs; if not, reinstall (refreshes the copy, or falls back to bare
    // node) rather than let KeepAlive crash-loop against a dead executable.
    try {
      const plist = readFileSync(paths.plistPath, 'utf8');
      const firstArg = plist.match(/<key>Program<\/key>\s*<string>([^<]+)<\/string>/)?.[1]
        ?? plist.match(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/)?.[1];
      if (firstArg === paths.namedNodePath) {
        try {
          execFileSync(paths.namedNodePath, ['--version'], { stdio: 'ignore', timeout: 10_000 });
        } catch {
          return installDaemon(options);
        }
      }
    } catch {
      // An unreadable plist is bootstrap's problem, not this check's.
    }
    await stopDetachedProcess(paths.pidFile);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    await bootstrapLaunchAgent(uid, paths.plistPath);
    try {
      execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${MAC_LABEL}`], { stdio: 'ignore' });
      return { ok: true, mode: 'launchd' };
    } catch {}
  }
  if (paths.platform === 'linux' && existsSync(paths.systemdPath) && hasSystemdUser()) {
    await stopDetachedProcess(paths.pidFile);
    try {
      execFileSync('systemctl', ['--user', 'restart', LINUX_SERVICE], { stdio: 'ignore' });
      return { ok: true, mode: 'systemd' };
    } catch {}
  }
  if (paths.platform === 'win32' && existsSync(paths.vbsPath) && existsSync(paths.entryScript)) {
    // Autostart is already registered; only (re)launch the hidden background process.
    await stopWindowsGateway(paths);
    const pid = await startDetachedProcess(paths);
    return { ok: true, mode: 'windows-task', pid };
  }
  return installDaemon(options);
}

/**
 * Stop the background daemon service.
 *
 * @param {object} [options]
 * @param {string} [options.stateDir]
 * @param {string} [options.appDir]
 * @param {string} [options.nodeBin]
 * @param {string} [options.platform]
 * @param {boolean} [options.killAll] Also terminate any stray gateway worker/supervisor processes.
 */
export async function stopDaemon(options: any = {}) {
  const paths = resolveDaemonPaths(options);
  if (paths.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    for (const candidatePlist of [paths.plistPath, paths.legacyPlistPath]) {
      if (!existsSync(candidatePlist)) continue;
      try {
        execFileSync('launchctl', ['bootout', `gui/${uid}`, candidatePlist], { stdio: 'ignore' });
      } catch {
        try {
          execFileSync('launchctl', ['unload', candidatePlist], { stdio: 'ignore' });
        } catch {}
      }
    }
  }
  if (paths.platform === 'linux' && hasSystemdUser()) {
    try {
      execFileSync('systemctl', ['--user', 'stop', LINUX_SERVICE], { stdio: 'ignore' });
    } catch {}
  }
  if (paths.platform === 'win32') {
    await stopWindowsGateway(paths);
  } else {
    await stopDetachedProcess(paths.pidFile, paths.platform);
  }
  if (options.killAll) {
    killStrayGatewayProcesses(paths);
  }
  return { ok: true };
}

/**
 * Terminate any remaining background gateway supervisor/worker processes excluding the current CLI process.
 *
 * @param {ReturnType<typeof resolveDaemonPaths>} paths
 */
function killStrayGatewayProcesses(paths) {
  const selfPid = process.pid;
  const parentPid = process.ppid;

  if (paths.platform === 'win32') {
    try {
      const psScript = [
        `$selfPid = ${selfPid}; $parentPid = ${parentPid};`,
        `Get-CimInstance Win32_Process | Where-Object {`,
        `  $_.ProcessId -ne $selfPid -and $_.ProcessId -ne $parentPid -and`,
        `  (($_.Name -match '^(node|wscript)\\.exe$') -and ($_.CommandLine -match 'feishu-channel|run-hidden\\.vbs|dsh-plugin-feishu.*gateway\\.js'))`,
        `} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      ].join(' ');
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {}
    return;
  }

  try {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split(/\r?\n/)) {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) continue;
      const pid = Number.parseInt(match[1], 10);
      const cmd = match[2];
      if (!pid || pid === selfPid || pid === parentPid) continue;
      if (
        (cmd.includes('bin/gateway.js') &&
          (cmd.includes('.feishu-channel') || cmd.includes('dsh-plugin-feishu') || cmd.includes(paths.appDir))) ||
        cmd.includes('feishu-gateway-lkg')
      ) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
    }
  } catch {}
}

/**
 * Uninstall the background daemon service, remove CLI wrappers, and optionally purge all local state/app files.
 *
 * @param {object} [options]
 * @param {string} [options.stateDir]
 * @param {string} [options.appDir]
 * @param {string} [options.nodeBin]
 * @param {string} [options.platform]
 * @param {boolean} [options.purge=true] When true (default), removes `~/.feishu-channel` and temp snapshots completely.
 */
export async function uninstallDaemon(options: any = {}) {
  const purge = options.purge !== false;
  const paths = resolveDaemonPaths(options);
  if (purge && paths.stateDir && !stateDirAllowsRecursiveDelete(paths)) {
    throw new Error(
      `Refusing to recursively delete unsafe state directory: ${paths.stateDir}. ` +
        `It must be inside HOME and custom directories must contain a valid ${STATE_MARKER} marker.`,
    );
  }
  await stopDaemon({ ...options, killAll: true });

  if (paths.platform === 'darwin') {
    await rm(paths.plistPath, { force: true }).catch(() => {});
    await rm(paths.legacyPlistPath, { force: true }).catch(() => {});
  } else if (paths.platform === 'linux') {
    if (hasSystemdUser()) {
      try {
        execFileSync('systemctl', ['--user', 'disable', LINUX_SERVICE], { stdio: 'ignore' });
      } catch {}
    }
    await rm(paths.systemdPath, { force: true }).catch(() => {});
    if (hasSystemdUser()) {
      try {
        execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
      } catch {}
    }
  } else if (paths.platform === 'win32') {
    unregisterWindowsAutostart();
    await rm(paths.vbsPath, { force: true }).catch(() => {});
    await rm(paths.cmdWrapperPath, { force: true }).catch(() => {});
    try {
      const psCleanPath = [
        `$binDir = '${paths.binDir.replace(/'/g, "''")}';`,
        `$uPath = [Environment]::GetEnvironmentVariable('Path', 'User');`,
        `if ($uPath) {`,
        `  $parts = $uPath -split ';' | Where-Object { $_ -and ($_.TrimEnd('\\') -ieq $binDir.TrimEnd('\\')) -eq $false };`,
        `  [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')`,
        `}`,
      ].join(' ');
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCleanPath], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {}
  }

  if (paths.platform !== 'win32') {
    await rm(paths.posixWrapperPath, { force: true }).catch(() => {});
    await rm(paths.usrLocalWrapperPath, { force: true }).catch(() => {});
    // The named node copy is a launcher artifact, not state: it goes even when state is kept.
    await rm(paths.namedNodePath, { force: true }).catch(() => {});
    await rm(`${paths.namedNodePath}.source`, { force: true }).catch(() => {});
  }

  // Clean up temporary HMR / update snapshots
  await rm(join(tmpdir(), 'feishu-gateway-lkg'), { recursive: true, force: true }).catch(() => {});
  if (paths.platform !== 'win32') {
    await rm('/tmp/feishu-gateway.log', { force: true }).catch(() => {});
  }

  let purgedStateDir = false;
  if (purge && paths.stateDir) {
    const resolvedState = resolveSafeStateDirForDelete(paths);
    if (!resolvedState) {
      throw new Error(`State directory became unsafe before deletion: ${paths.stateDir}`);
    }
    await rm(resolvedState, { recursive: true, force: true }).catch(() => {});
    // Do not interpolate a user-configurable path into `cmd.exe /c` for delayed deletion. If Windows
    // still holds a file, report the partial cleanup and let the caller retry after handles close.
    purgedStateDir = !existsSync(resolvedState);
  }

  return {
    ok: true,
    platform: paths.platform,
    stateDir: paths.stateDir,
    purgedStateDir,
    servicePath:
      paths.platform === 'darwin'
        ? paths.plistPath
        : paths.platform === 'linux'
          ? paths.systemdPath
          : paths.vbsPath,
    wrapperPath: paths.platform === 'win32' ? paths.cmdWrapperPath : paths.posixWrapperPath,
  };
}

/**
 * Query current daemon status.
 *
 * @param {object} [options]
 */
export function getDaemonStatus(options: any = {}) {
  const paths = resolveDaemonPaths(options);

  if (paths.platform === 'darwin') {
    const installed = existsSync(paths.plistPath);
    let running = false;
    let pid = null;
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
      const out = execFileSync('launchctl', ['print', `gui/${uid}/${MAC_LABEL}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      running = /state = running/i.test(out);
      const pidMatch = out.match(/pid = (\d+)/i);
      if (pidMatch) pid = Number.parseInt(pidMatch[1], 10);
    } catch {}
    if (!running) {
      const fallbackPid = readRunningPid(paths.pidFile);
      if (fallbackPid) {
        running = true;
        pid = fallbackPid;
      }
    }
    return {
      platform: 'darwin',
      mode: 'launchd',
      installed,
      running,
      pid,
      servicePath: paths.plistPath,
      logFile: paths.logFile,
    };
  }

  if (paths.platform === 'linux' && hasSystemdUser()) {
    const installed = existsSync(paths.systemdPath);
    let running = false;
    try {
      const out = execFileSync('systemctl', ['--user', 'is-active', LINUX_SERVICE], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      running = out.trim() === 'active';
    } catch {}
    return {
      platform: 'linux',
      mode: 'systemd',
      installed,
      running,
      pid: null,
      servicePath: paths.systemdPath,
      logFile: paths.logFile,
    };
  }

  const pid =
    readRunningPid(paths.pidFile) ?? (paths.platform === 'win32' ? findWindowsGatewayPids(paths)[0] ?? null : null);
  return {
    platform: paths.platform,
    mode: paths.platform === 'win32' ? 'windows-task' : 'detached-pid',
    installed: existsSync(paths.vbsPath) || Boolean(pid),
    running: Boolean(pid),
    pid,
    servicePath: paths.platform === 'win32' ? paths.vbsPath : paths.pidFile,
    logFile: paths.logFile,
  };
}

/**
 * Read the tail of the daemon log file.
 *
 * @param {object} [options]
 * @param {string} [options.stateDir]
 * @param {number} [options.lines]
 * @returns {Promise<string>}
 */
export async function readDaemonLogs(options: any = {}) {
  const paths = resolveDaemonPaths(options);
  const requestedLines = Number(options.lines ?? 80);
  const maxLines = Math.min(1000, Math.max(1, Number.isFinite(requestedLines) ? Math.floor(requestedLines) : 80));
  if (!existsSync(paths.logFile)) {
    return `(日志文件尚不存在: ${paths.logFile})`;
  }

  const handle = await open(paths.logFile, 'r');
  try {
    const fileStat = await handle.stat();
    let position = fileStat.size;
    let bytesReadTotal = 0;
    let newlineCount = 0;
    const chunks = [];
    while (position > 0 && bytesReadTotal < MAX_LOG_READ_BYTES && newlineCount <= maxLines) {
      const chunkSize = Math.min(64 * 1024, position, MAX_LOG_READ_BYTES - bytesReadTotal);
      const start = position - chunkSize;
      const buffer = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buffer, 0, chunkSize, start);
      if (bytesRead <= 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      chunks.unshift(chunk);
      for (const byte of chunk) {
        if (byte === 0x0a) newlineCount += 1;
      }
      bytesReadTotal += bytesRead;
      position = start;
    }

    let content = Buffer.concat(chunks).toString('utf8');
    if (position > 0) {
      const firstNewline = content.indexOf('\n');
      content = firstNewline >= 0
        ? content.slice(firstNewline + 1)
        : `[truncated to last ${bytesReadTotal} bytes] ${content}`;
    }
    const all = content.split(/\r?\n/);
    if (all.at(-1) === '') all.pop();
    return all.slice(-maxLines).join('\n');
  } finally {
    await handle.close();
  }
}

/**
 * Prepare the machine for the gateway: put the private toolchain on PATH, install the missing
 * **base** dependencies (Git, lark-cli — see `shared/dependencies.ts`), and probe the engines.
 *
 * Engines are never installed here. The gateway uses the ones already on the machine; the engine and
 * environment cards offer an install button for the rest, so the user decides which they want.
 *
 * `FEISHU_SKIP_AGENT_ENSURE=1` skips the installs (the installer sets it when it already ran them).
 */
export async function ensureAgentEnvironment() {
  const home = homedir();
  const localBin = join(home, '.local', 'bin');
  await mkdir(localBin, { recursive: true }).catch(() => {});
  process.env.PATH = buildDaemonPathEnv();

  if (process.env.FEISHU_SKIP_AGENT_ENSURE !== '1') {
    for (const dep of DEPENDENCIES) {
      if (await locateDependency(dep)) continue;
      if (!installMethod(dep)) continue;
      console.log(`[setup] 未检测到 ${dep.label}，正在自动安装...`);
      const result = await installDependency(dep.id, { onOutput: (line) => console.log(`  ${line}`) });
      if (result.ok) console.log(`[setup] ${dep.label} 已安装: ${result.binary || ''}`);
      else console.warn(`[warn] ${dep.label} 自动安装未完成: ${result.error}（可手动执行: ${manualInstallCommand(dep)}）`);
      process.env.PATH = buildDaemonPathEnv();
    }
  }

  const detector = new AgentDetector({ env: process.env });
  const statuses = detector.probeAll();

  // Ensure dsh symlink in ~/.local/bin on POSIX if found in /Applications
  if (process.platform !== 'win32' && statuses.dsh?.binary) {
    const dshLink = join(localBin, 'dsh');
    if (statuses.dsh.binary !== dshLink && !existsSync(dshLink)) {
      await symlink(statuses.dsh.binary, dshLink).catch(() => {});
    }
  }

  return statuses;
}

