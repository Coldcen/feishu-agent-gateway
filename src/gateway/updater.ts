/**
 * Multi-Agent Gateway Self-Updater (GitHub `release` branch + Git fast-forward fallback)
 *
 * Supports:
 * 1. Checking remote `latest.json` (comparing `version`, `commit`, and `sha256` so even a
 *    `git push` without bumping `package.json` version is detected as an update).
 * 2. Downloading the release package (one for every platform), verifying SHA-256, extracting to a staging directory,
 *    running pre-flight verification (`--verify`), and atomically swapping `~/.feishu-channel/app`
 *    with rollback backup `~/.feishu-channel/app.bak`.
 * 3. Persisting & consuming `pending-update-card.json` so a Feishu `/update` card is updated in
 *    place to "更新成功" once the new worker finishes restarting.
 *
 * @module gateway/updater
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { cp, link, lstat, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { DEFAULT_STATE_DIR, isTlsCertificateError } from './bootstrap.js';
import { nodeUpgradeSteps } from '../engines/detector.js';

const execFileAsync = promisify(execFile);

/**
 * @param {string} minNode
 */
function nodeSatisfies(minNode) {
  const need = String(minNode || '0')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const have = String(process.versions.node)
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((have[i] || 0) > (need[i] || 0)) return true;
    if ((have[i] || 0) < (need[i] || 0)) return false;
  }
  return true;
}

/**
 * The package to download. Every release since the binaries were dropped publishes one package for
 * all platforms as `tarball`; `targets` is still read for a manifest published before that.
 *
 * @param {Record<string, any>} remote
 */
function selectReleaseArtifact(remote) {
  const targets = Array.isArray(remote?.targets) ? remote.targets : [];
  const match = targets.find(
    (target) => target && target.os === process.platform && target.cpu === process.arch && target.tarball,
  );
  if (match) {
    return { tarball: String(match.tarball), sha256: typeof match.sha256 === 'string' ? match.sha256 : '' };
  }
  return {
    tarball: typeof remote?.tarball === 'string' ? remote.tarball.trim() : '',
    sha256: typeof remote?.sha256 === 'string' ? remote.sha256.trim() : '',
  };
}

async function fetchWithTlsFallback(fetchFn, url, init) {
  try {
    return await fetchFn(url, init);
  } catch (error) {
    if (
      fetchFn === globalThis.fetch &&
      isTlsCertificateError(error) &&
      process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0'
    ) {
      // Relax verification for this retry only. Leaving it set relaxed every later Feishu API and
      // WebSocket connection in the process too, on the strength of one failed update check; the
      // channel's own fallbacks decide that for themselves (and persist it as `tlsRelaxed`).
      const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      try {
        return await fetchFn(url, init);
      } finally {
        if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
          if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
          else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
        }
      }
    }
    throw error;
  }
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = resolve(MODULE_DIR, '../..');
const DEFAULT_RELEASE_BASE_URL =
  'https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release';
const PENDING_UPDATE_CARD_FILE = 'pending-update-card.json';

interface PendingPackageUpdate {
  id: string;
  ownerPid: number;
  fromBuildId: string;
  fromSha256: string;
  toSha256: string;
}

function pendingPackageFile(appDir: string): string {
  return `${appDir}.update-pending.json`;
}

export function readPendingPackageUpdate(appDir: string): PendingPackageUpdate | undefined {
  try {
    const pending = JSON.parse(readFileSync(pendingPackageFile(appDir), 'utf8'));
    if (typeof pending?.id === 'string' && /^[a-f0-9-]{36}$/.test(pending.id) && Number.isSafeInteger(pending.ownerPid)
      && pending.ownerPid > 0 && typeof pending.fromBuildId === 'string' && typeof pending.fromSha256 === 'string'
      && typeof pending.toSha256 === 'string' && /^[a-f0-9]{64}$/.test(pending.toSha256)) {
      return pending;
    }
  } catch {}
  return undefined;
}

function updateOwnerExited(pending: PendingPackageUpdate): boolean {
  try {
    process.kill(pending.ownerPid, 0);
    return false;
  } catch (error: any) {
    return error?.code === 'ESRCH';
  }
}

/** Confirm a running release, or clear an abandoned swap once the previous release proved it can boot. */
export function confirmPendingPackageUpdate(appDir: string, pending: PendingPackageUpdate): boolean {
  if (readPendingPackageUpdate(appDir)?.id !== pending.id) return false;
  const current = getLocalVersionInfo(appDir);
  const previousStillRunning = current.buildId === pending.fromBuildId && current.sha256 === pending.fromSha256;
  if (current.sha256 !== pending.toSha256 && (!previousStillRunning || !updateOwnerExited(pending))) return false;
  unlinkSync(pendingPackageFile(appDir));
  return true;
}

function directoryIsLocked(error: any): boolean {
  return process.platform === 'win32' && ['EACCES', 'EPERM', 'EBUSY'].includes(error?.code);
}

/** Restore the full previous release, including its dependencies. State lives outside appDir. */
export function rollbackPendingPackageUpdate(appDir: string, pending: PendingPackageUpdate): boolean {
  if (readPendingPackageUpdate(appDir)?.id !== pending.id) return false;
  const backup = `${appDir}.bak`;
  const previous = getLocalVersionInfo(backup);
  if (!existsSync(join(backup, 'bin', 'gateway.js')) || previous.buildId !== pending.fromBuildId
    || previous.sha256 !== pending.fromSha256) return false;
  const installed = existsSync(appDir);
  if (!installed && !updateOwnerExited(pending)) return false;
  if (installed && getLocalVersionInfo(appDir).sha256 !== pending.toSha256) return false;
  const rejected = `${appDir}.rejected-${pending.id}`;
  let displaced = false;
  if (installed) {
    try {
      renameSync(appDir, rejected);
      displaced = true;
    } catch (error) {
      if (!directoryIsLocked(error)) throw error;
      // A Windows supervisor can have its working directory set to appDir. Keep the complete
      // backup on disk while restoring the contents if that handle prevents renaming the root.
      for (const entry of readdirSync(appDir)) rmSync(join(appDir, entry), { recursive: true, force: true });
      cpSync(backup, appDir, { recursive: true, verbatimSymlinks: true });
    }
  }
  if (displaced || !installed) {
    try {
      renameSync(backup, appDir);
    } catch (error) {
      if (displaced) renameSync(rejected, appDir);
      throw error;
    }
    if (displaced) void rm(rejected, { recursive: true, force: true }).catch(() => {});
  }
  unlinkSync(pendingPackageFile(appDir));
  return true;
}

/**
 * Read local version and build metadata from `package.json`, `.release-meta.json`, or `.git`.
 *
 * @param {string} [appDir]
 * @returns {{ version: string, commit: string, buildId: string, sha256: string, builtAt: string, notes: string, installMode: 'tarball' | 'git', appDir: string }}
 */
export function getLocalVersionInfo(appDir = ROOT_DIR) {
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      version = pkg.version.trim();
    }
  } catch {}

  let commit = '';
  let sha256 = '';
  let builtAt = '';
  let notes = '';
  const metaPath = join(appDir, '.release-meta.json');
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (typeof meta.commit === 'string') commit = meta.commit.trim();
      if (typeof meta.sha256 === 'string') sha256 = meta.sha256.trim();
      if (typeof meta.builtAt === 'string' && meta.builtAt.trim()) {
        builtAt = meta.builtAt.trim();
      } else if (typeof meta.publishedAt === 'string' && meta.publishedAt.trim()) {
        builtAt = meta.publishedAt.trim();
      }
      if (typeof meta.notes === 'string') notes = meta.notes.trim();
      if (typeof meta.version === 'string' && meta.version.trim()) version = meta.version.trim();
    } catch {}
  }

  const hasGit = existsSync(join(appDir, '.git'));
  const installMode = hasGit && !existsSync(metaPath) ? 'git' : 'tarball';
  const buildId = commit ? `${version}+${commit}` : version;

  return {
    version,
    commit,
    buildId,
    sha256,
    builtAt,
    notes,
    installMode,
    appDir,
  };
}

/**
 * Resolve local git commit hash asynchronously when running from a git checkout.
 *
 * @param {string} [appDir]
 * @returns {Promise<string>}
 */
async function resolveLocalGitCommit(appDir = ROOT_DIR) {
  if (!existsSync(join(appDir, '.git'))) return '';
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: appDir,
      timeout: 3_000,
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return '';
  }
}

/**
 * Check remote `latest.json` for a newer release or newer commit.
 *
 * @param {object} [options]
 * @param {string} [options.releaseBaseUrl]
 * @param {string} [options.appDir]
 * @param {number} [options.timeoutMs]
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<Record<string, any>>}
 */
export async function checkForUpdate(options: any = {}) {
  const appDir = options.appDir || ROOT_DIR;
  const baseUrl = String(options.releaseBaseUrl || DEFAULT_RELEASE_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 6_000;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const local = getLocalVersionInfo(appDir);
  if (!local.commit && local.installMode === 'git') {
    local.commit = await resolveLocalGitCommit(appDir);
    local.buildId = local.commit ? `${local.version}+${local.commit}` : local.version;
  }

  const latestUrl = `${baseUrl}/latest.json?t=${Date.now()}`;
  try {
    const res = await fetchWithTlsFallback(fetchFn, latestUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Cache-Control': 'no-cache' },
    });

    if (!res.ok) {
      return {
        ok: false,
        hasUpdate: false,
        installMode: local.installMode,
        currentVersion: local.version,
        currentCommit: local.commit,
        currentBuildId: local.buildId,
        latestVersion: local.version,
        latestCommit: local.commit,
        latestBuildId: local.buildId,
        error: `远端版本源响应 HTTP ${res.status}`,
      };
    }

    const remote = /** @type {Record<string, any>} */ (await res.json());
    const minNode = typeof remote.minNode === 'string' ? remote.minNode.trim() : '';
    const latestVersion = typeof remote.version === 'string' ? remote.version.trim() : local.version;
    const latestCommit = typeof remote.commit === 'string' ? remote.commit.trim() : '';
    const latestSha256 = typeof remote.sha256 === 'string' ? remote.sha256.trim() : '';
    const latestBuildId =
      typeof remote.buildId === 'string' && remote.buildId.trim()
        ? remote.buildId.trim()
        : latestCommit
          ? `${latestVersion}+${latestCommit}`
          : latestVersion;
    const artifact = selectReleaseArtifact(remote);
    const tarballName = artifact.tarball;
    const tarballUrl = !tarballName
      ? ''
      : /^https?:\/\//i.test(tarballName)
        ? tarballName
        : `${baseUrl}/${tarballName}`;
    const artifactSha = artifact.sha256 || latestSha256;
    const targetShas = Array.isArray(remote.targets)
      ? remote.targets.map((t: any) => (typeof t?.sha256 === 'string' ? t.sha256.trim() : '')).filter(Boolean)
      : [];
    const allKnownRemoteShas = new Set([latestSha256, artifactSha, ...targetShas].filter(Boolean));

    let hasUpdate = false;
    if (latestVersion && latestVersion !== local.version) {
      hasUpdate = true;
    } else if (local.commit && latestCommit && latestCommit !== local.commit) {
      hasUpdate = true;
    } else if (local.sha256 && artifactSha && !allKnownRemoteShas.has(local.sha256)) {
      hasUpdate = true;
    } else if (!local.commit && !local.sha256 && latestCommit) {
      hasUpdate = true;
    }
    const blockedByNode = hasUpdate && Boolean(minNode) && !nodeSatisfies(minNode);

    return {
      ok: true,
      hasUpdate: hasUpdate && !blockedByNode,
      blockedByNode,
      nodeVersion: process.versions.node,
      ...(blockedByNode
        ? {
            error: `新版本 v${latestBuildId} 需要 Node.js ${minNode} 以上，当前是 ${process.versions.node}，已暂停自动更新。`,
            upgradeSteps: nodeUpgradeSteps(),
          }
        : {}),
      installMode: local.installMode,
      currentVersion: local.version,
      currentCommit: local.commit,
      currentBuildId: local.buildId,
      latestVersion,
      latestCommit,
      latestBuildId,
      publishedAt: typeof remote.publishedAt === 'string' ? remote.publishedAt : '',
      notes: typeof remote.notes === 'string' ? remote.notes.trim() : '',
      sha256: artifactSha,
      minNode,
      tarballUrl,
    };
  } catch (error) {
    return {
      ok: false,
      hasUpdate: false,
      installMode: local.installMode,
      currentVersion: local.version,
      currentCommit: local.commit,
      currentBuildId: local.buildId,
      latestVersion: local.version,
      latestCommit: local.commit,
      latestBuildId: local.buildId,
      error: String(error?.message ?? error),
    };
  }
}

/**
 * Download and atomically install the latest update (or `git pull --ff-only` in a git checkout).
 *
 * @param {object} [options]
 * @param {string} [options.releaseBaseUrl]
 * @param {string} [options.stateDir]
 * @param {string} [options.appDir]
 * @param {boolean} [options.force]
 * @param {(step: string) => void} [options.onProgress]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.downloadTimeoutMs]
 */
export async function performUpdate(options: any = {}) {
  const stateDir = options.stateDir || DEFAULT_STATE_DIR;
  const appDir = options.appDir || ROOT_DIR;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  onProgress('正在检查远端最新版本...');
  const check: any = await checkForUpdate({
    releaseBaseUrl: options.releaseBaseUrl,
    appDir,
    fetchImpl: fetchFn,
  });

  if (!check.ok && check.installMode !== 'git') {
    throw new Error(`检查更新失败: ${check.error || '无法连接版本源'}`);
  }

  if (check.blockedByNode && check.installMode !== 'git') {
    throw new Error(`${check.error} 升级 Node.js 后重新执行安装命令即可。`);
  }

  if (!check.hasUpdate && !options.force && check.installMode !== 'git') {
    return {
      ok: true,
      updated: false,
      mode: check.installMode,
      fromBuildId: check.currentBuildId,
      toBuildId: check.latestBuildId,
      toVersion: check.latestVersion,
      notes: check.notes || '当前已是最新版本',
    };
  }

  // Case B: Developer running directly inside a git repository checkout
  if (check.installMode === 'git' && !options.appDir) {
    if (!check.hasUpdate && !options.force) {
      return {
        ok: true,
        updated: false,
        mode: 'git',
        fromBuildId: check.currentBuildId,
        toBuildId: check.currentBuildId,
        toVersion: check.currentVersion,
        notes: check.notes || '当前已是最新提交',
      };
    }
    onProgress('检测到 Git 源码仓库模式，正在同步最新代码 (git pull --ff-only)...');
    try {
      process.send?.({ type: 'gateway:begin-update' });
    } catch {}
    let pullNote = '';
    try {
      await execFileAsync('git', ['fetch', 'origin', 'main'], {
        cwd: appDir,
        timeout: 30_000,
        windowsHide: true,
      });
      await execFileAsync('git', ['pull', '--ff-only', 'origin', 'main'], {
        cwd: appDir,
        timeout: 30_000,
        windowsHide: true,
      });
      const tscBin = join(appDir, 'node_modules', 'typescript', 'bin', 'tsc');
      if (existsSync(tscBin) && existsSync(join(appDir, 'tsconfig.json'))) {
        await execFileAsync(process.execPath, [tscBin, '-p', join(appDir, 'tsconfig.json')], {
          cwd: appDir,
          timeout: 60_000,
          windowsHide: true,
        });
      }
    } catch (gitErr) {
      if (!options.force) {
        try {
          process.send?.({ type: 'gateway:cancel-update' });
        } catch {}
        throw gitErr;
      }
      pullNote = `（本地工作区未执行 fast-forward 拉取：${String(gitErr?.message ?? gitErr).split('\n')[0]}）`;
    }
    const afterCommit = await resolveLocalGitCommit(appDir);
    const afterInfo = getLocalVersionInfo(appDir);
    const toBuildId = afterCommit ? `${afterInfo.version}+${afterCommit}` : afterInfo.version;
    return {
      ok: true,
      updated: toBuildId !== check.currentBuildId,
      mode: 'git',
      fromBuildId: check.currentBuildId,
      toBuildId,
      toVersion: afterInfo.version,
      notes: (check.notes || '已同步 Git 仓库状态') + pullNote,
    };
  }

  // Case A: Installed tarball mode (`~/.feishu-channel/app`)
  if (check.minNode && !nodeSatisfies(check.minNode)) {
    throw new Error(`当前 Node.js ${process.versions.node} 低于 ${check.minNode}，已取消更新，不会重启。`);
  }
  if (!check.tarballUrl) {
    throw new Error(`远端发布没有 ${process.platform}-${process.arch} 平台的安装包`);
  }

  await mkdir(stateDir, { recursive: true });
  const targetAppDir = resolve(options.appDir || join(stateDir, 'app'));
  const backupAppDir = `${targetAppDir}.bak`;
  const journal = pendingPackageFile(targetAppDir);
  if (existsSync(journal)) throw new Error('已有更新正在切换或等待启动确认，请稍后重试。');
  await mkdir(dirname(targetAppDir), { recursive: true });
  const stagingDir = await mkdtemp(`${targetAppDir}.staging-`);
  const tmpTarball = join(stateDir, `update-${randomUUID()}.tar.gz`);
  const hadPrevious = existsSync(targetAppDir);
  const previous = getLocalVersionInfo(targetAppDir);
  let ownsJournal = false;
  let keepJournal = false;
  let beganUpdate = false;
  let installed = false;

  try {
    onProgress(`正在下载更新包 (${check.latestBuildId})...`);
    const res = await fetchWithTlsFallback(fetchFn, check.tarballUrl, {
      signal: AbortSignal.timeout(options.downloadTimeoutMs ?? 120_000),
    });
    if (!res.ok) {
      throw new Error(`下载更新包失败 (HTTP ${res.status})`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    const actualSha256 = createHash('sha256').update(buffer).digest('hex');
    if (check.sha256 && actualSha256.toLowerCase() !== check.sha256.toLowerCase()) {
      throw new Error(
        `更新包 SHA-256 校验不匹配 (预期 ${check.sha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…)`,
      );
    }

    await writeFile(tmpTarball, buffer);

    onProgress('正在解压并执行启动前预检...');
    const winSystemTar =
      process.platform === 'win32' && process.env.SystemRoot
        ? join(process.env.SystemRoot, process.env.PROCESSOR_ARCHITEW6432 ? 'Sysnative' : 'System32', 'tar.exe')
        : '';
    const tarBin = winSystemTar && existsSync(winSystemTar) ? winSystemTar : 'tar';
    await execFileAsync(tarBin, ['-xzf', tmpTarball, '-C', stagingDir], {
      timeout: 60_000,
      windowsHide: true,
    });

    for (const required of ['bin/gateway.js', 'package.json']) {
      const entry = await lstat(join(stagingDir, required)).catch(() => undefined);
      if (!entry?.isFile()) throw new Error(`更新包缺少必需的普通文件 ${required}，当前版本已保留。`);
    }
    await writeFile(
      join(stagingDir, '.release-meta.json'),
      `${JSON.stringify(
        {
          version: check.latestVersion,
          commit: check.latestCommit,
          buildId: check.latestBuildId,
          sha256: actualSha256,
          builtAt: check.publishedAt || new Date().toISOString(),
          publishedAt: check.publishedAt || new Date().toISOString(),
          notes: check.notes || '',
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const verifyScript = join(stagingDir, 'bin', 'gateway.js');
    await execFileAsync(process.execPath, [verifyScript, '--verify-light'], {
      cwd: stagingDir,
      timeout: 30_000,
      windowsHide: true,
      env: { ...process.env, NODE_ENV: 'production', FEISHU_VERIFY_LIGHT: '1' },
    });

    const stagedJournal = join(stagingDir, '.update-journal');
    const pending: PendingPackageUpdate = {
      id: randomUUID(),
      ownerPid: process.pid,
      fromBuildId: hadPrevious ? previous.buildId : '',
      fromSha256: previous.sha256,
      toSha256: actualSha256,
    };
    await writeFile(stagedJournal, `${JSON.stringify(pending)}\n`, { flag: 'wx', mode: 0o600 });
    try {
      await link(stagedJournal, journal);
      ownsJournal = true;
    } catch (error: any) {
      if (error?.code === 'EEXIST') throw new Error('已有更新正在切换或等待启动确认，请稍后重试。');
      throw error;
    }
    await unlink(stagedJournal);
    const current = getLocalVersionInfo(targetAppDir);
    if (existsSync(targetAppDir) !== hadPrevious || current.buildId !== previous.buildId || current.sha256 !== previous.sha256) {
      throw new Error('下载期间已安装其他版本，请重新检查更新。');
    }

    onProgress('正在切换应用目录...');
    beganUpdate = true;
    try { process.send?.({ type: 'gateway:begin-update' }); } catch {}
    if (hadPrevious) await rm(backupAppDir, { recursive: true, force: true });
    let movedPrevious = false;
    let overwriting = false;
    try {
      if (hadPrevious) {
        try {
          await rename(targetAppDir, backupAppDir);
          movedPrevious = true;
        } catch (error) {
          if (!directoryIsLocked(error)) throw error;
          // Keep the Windows copy fallback for a locked app root. Complete the backup before
          // writing to the app, even if the installed directory cannot be renamed.
          await cp(targetAppDir, backupAppDir, { recursive: true, verbatimSymlinks: true });
          overwriting = true;
        }
      }
      if (overwriting) {
        for (const name of ['dist', 'src', 'bin']) {
          await rm(join(targetAppDir, name), { recursive: true, force: true });
        }
        await cp(stagingDir, targetAppDir, { recursive: true, verbatimSymlinks: true });
      } else {
        await rename(stagingDir, targetAppDir);
      }
    } catch (error) {
      try {
        if (movedPrevious) await rename(backupAppDir, targetAppDir);
        if (overwriting) await cp(backupAppDir, targetAppDir, { recursive: true, verbatimSymlinks: true });
      } catch (restoreError) {
        keepJournal = true;
        throw new AggregateError([error, restoreError], `更新切换和恢复失败，旧版备份保存在 ${backupAppDir}`);
      }
      throw error;
    }
    installed = true;
    keepJournal = hadPrevious;

    return {
      ok: true,
      updated: true,
      mode: 'tarball',
      fromBuildId: check.currentBuildId,
      toBuildId: check.latestBuildId,
      toVersion: check.latestVersion,
      notes: check.notes,
    };
  } finally {
    if (ownsJournal && !keepJournal) await unlink(journal).catch(() => {});
    if (beganUpdate && !installed) {
      try { process.send?.({ type: 'gateway:cancel-update' }); } catch {}
    }
    await unlink(tmpTarball).catch(() => {});
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Save a pending Feishu card reference before triggering a self-update restart,
 * so the new worker can update that card to "已更新完成" immediately upon reconnecting.
 *
 * @param {string} stateDir
 * @param {{ messageId?: string, chatId?: string, fromBuildId: string, toBuildId: string, notes?: string, autoTriggered?: boolean }} record
 */
export async function savePendingUpdateCard(stateDir = DEFAULT_STATE_DIR, record) {
  if (!record?.messageId && !record?.chatId) return;
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, PENDING_UPDATE_CARD_FILE);
  await writeFile(
    file,
    `${JSON.stringify({ ...record, savedAt: Date.now() }, null, 2)}\n`,
    'utf8',
  );
}

/**
 * Read `pending-update-card.json` without deleting it unless it is corrupted or expired (> 10 minutes).
 *
 * @param {string} [stateDir]
 * @returns {Promise<{ messageId?: string, chatId?: string, fromBuildId: string, toBuildId: string, notes?: string, autoTriggered?: boolean, savedAt: number } | null>}
 */
export async function peekPendingUpdateCard(stateDir = DEFAULT_STATE_DIR) {
  const file = join(stateDir, PENDING_UPDATE_CARD_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed?.messageId && !parsed?.chatId) {
      await unlink(file).catch(() => {});
      return null;
    }
    if (parsed.savedAt && Date.now() - Number(parsed.savedAt) > 10 * 60_000) {
      await unlink(file).catch(() => {});
      return null;
    }
    return parsed;
  } catch {
    await unlink(file).catch(() => {});
    return null;
  }
}

/**
 * Delete `pending-update-card.json` after the card update has been delivered.
 *
 * @param {string} [stateDir]
 */
export async function clearPendingUpdateCard(stateDir = DEFAULT_STATE_DIR) {
  const file = join(stateDir, PENDING_UPDATE_CARD_FILE);
  await unlink(file).catch(() => {});
}

/**
 * Consume and delete `pending-update-card.json` if present and recent (< 10 minutes).
 *
 * @param {string} [stateDir]
 * @returns {Promise<{ messageId?: string, chatId?: string, fromBuildId: string, toBuildId: string, notes?: string, autoTriggered?: boolean, savedAt: number } | null>}
 */
export async function consumePendingUpdateCard(stateDir = DEFAULT_STATE_DIR) {
  const parsed = await peekPendingUpdateCard(stateDir);
  if (parsed) {
    await clearPendingUpdateCard(stateDir);
  }
  return parsed;
}

/**
 * Request a zero-downtime worker reload after an update has been staged on disk.
 * Delays briefly (`delayMs`) so any in-flight Feishu card response can be flushed first.
 *
 * @param {number} [delayMs]
 */
export function triggerGatewayReload(delayMs = 600) {
  const hasIpc = typeof process.send === 'function';
  const timer = setTimeout(() => {
    if (hasIpc) {
      try {
        process.send?.({ type: 'gateway:request-reload', reason: 'self-update' });
        return;
      } catch {}
    }
    process.kill(process.pid, 'SIGTERM');
  }, delayMs);
  timer.unref?.();
  return hasIpc ? 'ipc-supervisor' : 'sigterm';
}
