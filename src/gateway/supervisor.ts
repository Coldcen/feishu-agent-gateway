/**
 * Safe Hot-Reload Supervisor & Pre-Flight Verification Gate for Multi-Agent Gateway
 *
 * Guarantees that code edits in `index.js`, `src/`, `locale/`, `vendor/`, or `skills/` take effect
 * automatically **only after** passing a multi-stage verification gate in an isolated subprocess:
 *   1. Full ESM module-graph import check (every `.js` file under `src/` + `index.js`).
 *   2. Sandboxed dry-run mount & teardown (`apply(mockHostCtx, {})` + `dispose()`).
 *   3. Core smoke & API surface contracts (`scripts/smoke.mjs` + `scripts/check-api.mjs`).
 *
 * If any check fails:
 *   - The reload is blocked and logged with the exact failure reason.
 *   - The currently running gateway worker continues serving Feishu messages uninterrupted.
 *
 * If all checks pass:
 *   - The supervisor asks the running worker to drain (`gateway:prepare-reload`).
 *   - The worker waits for any active streaming turn to finish before flushing `live-cards.json`
 *     and exiting cleanly, so an active reply is never cut off mid-sentence.
 *   - A live turn is never force-released. The idle cap used to hot-switch after about ten minutes
 *     and mark that card interrupted; stuck cards with no turn still release after 15 seconds.
 *   - Once a worker runs stably for 5 seconds, its code is snapshotted to a Last-Known-Good (LKG)
 *     directory (`/tmp/feishu-gateway-lkg`). If a worker ever crashes on boot, the supervisor
 *     automatically rolls back to the LKG snapshot so the bot stays online.
 *
 * @module gateway/supervisor
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  watch,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { confirmPendingPackageUpdate, getLocalVersionInfo, readPendingPackageUpdate, rollbackPendingPackageUpdate } from './updater.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '../..');
const LKG_SNAPSHOT_DIR = join(tmpdir(), 'feishu-gateway-lkg');

/**
 * Resolve an instance-isolated LKG snapshot directory for `rootDir`.
 *
 * @param {string} [rootDir]
 * @returns {string}
 */
function resolveLkgSnapshotDir(rootDir = PROJECT_ROOT) {
  const norm = resolve(rootDir || PROJECT_ROOT);
  if (norm === PROJECT_ROOT) return LKG_SNAPSHOT_DIR;
  const shortHash = createHash('sha256').update(norm).digest('hex').slice(0, 8);
  return `${LKG_SNAPSHOT_DIR}-${shortHash}`;
}

const WATCH_TARGETS = ['index.js', 'dist', 'src', 'skills', 'package.json'];
const SNAPSHOT_COPY_ITEMS = ['index.js', 'bin', 'dist', 'src', 'skills', 'package.json', '.release-meta.json'];
const SNAPSHOT_SYMLINK_ITEMS = ['node_modules', 'vendor'];
const DEBOUNCE_MS = 1_200;
export const STABLE_UPTIME_MS = 5_000;
const UPDATE_BOOT_TIMEOUT_MS = 120_000;
const VERIFY_TIMEOUT_MS = 25_000;

/**
 * Compute SHA-256 content digest for a file, or `null` if missing/unreadable.
 *
 * @param {string} filePath
 * @returns {string | null}
 */
function computeFileHash(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Determine whether a relative path under `rootDir` is a watched source file.
 *
 * @param {string} rel
 * @returns {boolean}
 */
function isWatchedSourceFile(rel) {
  if (!rel) return false;
  const normalized = rel.replace(/\\/g, '/');
  if (
    normalized.includes('node_modules') ||
    normalized.includes('.git') ||
    normalized.startsWith('vendor/') ||
    normalized.startsWith('data/') ||
    normalized.startsWith('logs/') ||
    normalized.startsWith('research/') ||
    normalized.startsWith('scripts/') ||
    normalized.startsWith('tests/') ||
    normalized.endsWith('~') ||
    normalized.endsWith('.swp') ||
    normalized.endsWith('.tmp') ||
    normalized.endsWith('.DS_Store')
  ) {
    return false;
  }
  return (
    normalized.endsWith('.ts') ||
    normalized.endsWith('.js') ||
    normalized.endsWith('.mjs') ||
    normalized.endsWith('.json') ||
    (normalized.startsWith('skills/') && normalized.endsWith('.md'))
  );
}

/**
 * Walk watched targets and build a `relPath -> sha256` map.
 *
 * @param {string} rootDir
 * @returns {Map<string, string>}
 */
function snapshotWatchedFileHashes(rootDir) {
  const map = new Map<any, any>();
  const visit = (relPath) => {
    const full = join(rootDir, relPath);
    if (!existsSync(full)) return;
    let st;
    try {
      st = statSync(full);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let entries = [];
      try {
        entries = readdirSync(full);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry === 'node_modules' || entry.startsWith('.')) continue;
        if (relPath === 'src' && entry === 'dist') continue;
        visit(join(relPath, entry));
      }
      return;
    }
    if (!isWatchedSourceFile(relPath)) return;
    const hash = computeFileHash(full);
    if (hash) map.set(relPath.replace(/\\/g, '/'), hash);
  };
  for (const target of WATCH_TARGETS) {
    visit(target);
  }
  return map;
}

/**
 * Collect all `.js` files recursively under `dir`.
 *
 * @param {string} dir
 * @param {string[]} [acc]
 * @returns {string[]}
 */
function collectJsFiles(dir, acc: any = [], skipDist = false) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    if (skipDist && entry === 'dist') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectJsFiles(full, acc, skipDist);
    } else if (entry.endsWith('.js') || entry.endsWith('.mjs')) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Run a child Node script and capture stdout/stderr with a hard timeout.
 *
 * @param {string} scriptPath
 * @param {string} cwd
 * @param {number} [timeoutMs]
 * @returns {Promise<{ ok: boolean, code: number | null, output: string }>}
 */
function runNodeScript(scriptPath, cwd, timeoutMs = VERIFY_TIMEOUT_MS) {
  return new Promise<any>((resolveRun) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test' },
      windowsHide: true,
    });
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      output += String(chunk);
    });
    const timer = setTimeout(() => {
      output += `\n[timeout after ${timeoutMs}ms]`;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ ok: code === 0, code, output: output.trim() });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolveRun({ ok: false, code: 1, output: String(err?.message ?? err) });
    });
  });
}

/**
 * Execute the full Pre-Flight Verification Gate in the current process (`--verify`).
 *
 * Checks:
 * 1. Every `.js` module in `index.js` and `src/` imports cleanly without syntax or link errors.
 * 2. `GatewayHostContext` + `apply(hostCtx, {})` mounts and disposes in a temp state directory without throwing.
 * 3. `scripts/smoke.mjs` and `scripts/check-api.mjs` pass.
 *
 * @param {string} [rootDir]
 * @param {{ light?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, stage?: string, error?: string }>}
 */
export async function runPreFlightCheck(rootDir = PROJECT_ROOT, options: { light?: boolean } = {}) {
  const light = Boolean(options?.light || process.env.FEISHU_VERIFY_LIGHT === '1');
  // Stage 1: ESM module graph load check (`index.js` statically imports the entire `dist/` graph;
  // full mode additionally imports every individual module in `dist/` and `src/`).
  const files = light
    ? [join(rootDir, 'index.js')]
    : [
        join(rootDir, 'index.js'),
        ...collectJsFiles(join(rootDir, 'dist')),
        ...collectJsFiles(join(rootDir, 'src'), [], true),
      ];
  for (const file of files) {
    try {
      await import(pathToFileURL(file).href);
    } catch (err: any) {
      return {
        ok: false,
        stage: `module-import (${relative(rootDir, file)})`,
        error: String(err?.stack ?? err?.message ?? err),
      };
    }
  }

  // Stage 2: Dry-run plugin mount & dispose in an isolated temp directory
  const tempStateDir = mkdtempSync(join(tmpdir(), 'feishu-hmr-verify-'));
  const prevProfileDir = process.env.DSH_PROFILE_DIR;
  process.env.DSH_PROFILE_DIR = tempStateDir;
  try {
    const { apply } = await import(pathToFileURL(join(rootDir, 'index.js')).href);
    const serverEntry = existsSync(join(rootDir, 'dist/gateway/server.js'))
      ? join(rootDir, 'dist/gateway/server.js')
      : join(rootDir, 'src/gateway/server.js');
    const { GatewayHostContext } = await import(pathToFileURL(serverEntry).href);
    const dryConfig = {
      appId: '',
      appSecret: '',
      domain: 'feishu',
      defaultEngine: 'dsh',
      defaultWorkspace: rootDir,
    };
    const hostCtx = new GatewayHostContext({
      stateDir: tempStateDir,
      config: dryConfig,
      onUpdateConfig: async (patch) => ({ ...dryConfig, ...patch }),
    });
    await apply(hostCtx, dryConfig);
    await hostCtx.dispose();
  } catch (err) {
    return {
      ok: false,
      stage: 'sandbox-mount-apply',
      error: String(err?.stack ?? err?.message ?? err),
    };
  } finally {
    if (prevProfileDir === undefined) {
      delete process.env.DSH_PROFILE_DIR;
    } else {
      process.env.DSH_PROFILE_DIR = prevProfileDir;
    }
    rmSync(tempStateDir, { recursive: true, force: true });
  }

  if (light) {
    return { ok: true };
  }

  // Stage 3: Smoke test suite (`scripts/smoke.mjs`)
  const smokeScript = join(rootDir, 'scripts/smoke.mjs');
  if (existsSync(smokeScript)) {
    const smokeRes = await runNodeScript(smokeScript, rootDir, VERIFY_TIMEOUT_MS);
    if (!smokeRes.ok) {
      return {
        ok: false,
        stage: 'smoke-test (scripts/smoke.mjs)',
        error: smokeRes.output.split('\n').slice(-15).join('\n'),
      };
    }
  }

  // Stage 4: Exported API surface baseline check (`scripts/check-api.mjs`)
  const apiScript = join(rootDir, 'scripts/check-api.mjs');
  if (existsSync(apiScript)) {
    const apiRes = await runNodeScript(apiScript, rootDir, VERIFY_TIMEOUT_MS);
    if (!apiRes.ok) {
      return {
        ok: false,
        stage: 'api-surface (scripts/check-api.mjs)',
        error: apiRes.output.split('\n').slice(-15).join('\n'),
      };
    }
  }

  return { ok: true };
}

/**
 * Helper to run `node bin/gateway.js --verify` with arguments.
 *
 * @param {string} entryPath
 * @param {string} cwd
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
function runVerifySubprocess(entryPath: string, cwd = PROJECT_ROOT): Promise<{ ok: boolean; output: string }> {
  return new Promise<any>((resolveRun) => {
    const tscBin = join(cwd, 'node_modules', 'typescript', 'bin', 'tsc');
    const tsconfigPath = join(cwd, 'tsconfig.json');
    const runVerify = () => {
      const child = spawn(process.execPath, [entryPath, '--verify'], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NODE_ENV: 'test' },
        windowsHide: true,
      });
      let output = '';
      child.stdout?.on('data', (d) => {
        output += String(d);
      });
      child.stderr?.on('data', (d) => {
        output += String(d);
      });
      const timer = setTimeout(() => {
        output += `\n[verify timeout after ${VERIFY_TIMEOUT_MS}ms]`;
        child.kill('SIGKILL');
      }, VERIFY_TIMEOUT_MS);
      timer.unref?.();
      child.on('close', (code) => {
        clearTimeout(timer);
        resolveRun({ ok: code === 0, output: output.trim() });
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolveRun({ ok: false, output: String(err?.message ?? err) });
      });
    };

    if (existsSync(tscBin) && existsSync(tsconfigPath) && existsSync(join(cwd, 'src'))) {
      const buildChild = spawn(process.execPath, [tscBin, '-p', tsconfigPath], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let buildOut = '';
      buildChild.stdout?.on('data', (d) => {
        buildOut += String(d);
      });
      buildChild.stderr?.on('data', (d) => {
        buildOut += String(d);
      });
      buildChild.on('close', (code) => {
        if (code !== 0) {
          resolveRun({ ok: false, output: `[tsc build failed]\n${buildOut.trim()}` });
          return;
        }
        runVerify();
      });
      buildChild.on('error', (err) => {
        resolveRun({ ok: false, output: String(err?.message ?? err) });
      });
      return;
    }

    runVerify();
  });
}

/**
 * Save a Last-Known-Good (LKG) code snapshot atomically once the worker has proven stable.
 * Writes into a temporary staging directory first so a crash or concurrent rollback never sees
 * a half-copied snapshot.
 *
 * @param {string} rootDir
 * @param {string} snapshotDir
 */
function saveLkgSnapshot(rootDir = PROJECT_ROOT, snapshotDir = LKG_SNAPSHOT_DIR) {
  const uniqueSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const stagingDir = `${snapshotDir}.staging-${uniqueSuffix}`;
  try {
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });
    for (const item of SNAPSHOT_COPY_ITEMS) {
      const srcPath = join(rootDir, item);
      if (!existsSync(srcPath)) continue;
      cpSync(srcPath, join(stagingDir, item), { recursive: true });
    }
    // Link static dependency trees (`vendor/`, `node_modules/`) instead of copying 18MB+ on every reload
    for (const item of SNAPSHOT_SYMLINK_ITEMS) {
      const srcPath = join(rootDir, item);
      if (!existsSync(srcPath)) continue;
      const destPath = join(stagingDir, item);
      try {
        symlinkSync(srcPath, destPath, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        cpSync(srcPath, destPath, { recursive: true });
      }
    }
    rmSync(snapshotDir, { recursive: true, force: true });
    try {
      renameSync(stagingDir, snapshotDir);
    } catch {
      cpSync(stagingDir, snapshotDir, { recursive: true });
      rmSync(stagingDir, { recursive: true, force: true });
    }
    return true;
  } catch {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
    return false;
  }
}

/**
 * Supervises the Gateway worker process with:
 * - Recursive file watching (`index.js`, `src/`, `locale/`, `vendor/`, `skills/`)
 * - Pre-flight verification gate before any reload
 * - Graceful turn-aware drain (`gateway:prepare-reload`)
 * - Automatic Last-Known-Good (LKG) crash rollback
 */
export class ReloadSupervisor {
  [key: string]: any;
  /**
   * @param {object} [options]
   * @param {string} [options.rootDir]
   * @param {string[]} [options.workerArgs]
   * @param {number} [options.maxIdleWaitMs] Accepted for older callers. A live turn is not force-released after this long.
   * @param {{ info: Function, warn: Function, error: Function }} [options.log]
   */
  constructor(options: any = {}) {
    this.rootDir = options.rootDir || PROJECT_ROOT;
    this.workerArgs = (options.workerArgs || []).filter((a) => a !== '--watch');
    this.maxIdleWaitMs = Number(options.maxIdleWaitMs) > 0 ? Number(options.maxIdleWaitMs) : 10 * 60_000;
    this.log = options.log || {
      info: (msg, ...args) => console.log(new Date().toISOString(), 'INFO', '[hmr-supervisor]', msg, ...args),
      warn: (msg, ...args) => console.warn(new Date().toISOString(), 'WARN', '[hmr-supervisor]', msg, ...args),
      error: (msg, ...args) => console.error(new Date().toISOString(), 'ERROR', '[hmr-supervisor]', msg, ...args),
    };
    this.worker = null;
    this.stopping = false;
    this.reloading = false;
    this.pendingChanges = new Set<any>();
    this.debounceTimer = null;
    this.stableTimer = null;
    this.pollTimer = null;
    this.watchers = [];
    this.usingLkgFallback = false;
    this.consecutiveBootCrashes = 0;
    /** @type {Map<string, string>} SHA-256 hashes of watched files currently loaded by the worker */
    this.fileHashes = new Map<any, any>();
    this.updatingInFlight = false;
    this.lastReloadedAt = 0;
    this.lkgSnapshotDir = resolveLkgSnapshotDir(this.rootDir);
  }

  /**
   * Save a Last-Known-Good (LKG) code snapshot atomically once the worker has proven stable.
   *
   * @param {string} [snapshotDir]
   */
  saveSnapshot(snapshotDir = this.lkgSnapshotDir) {
    return saveLkgSnapshot(this.rootDir, snapshotDir);
  }

  restorePackageUpdate(pending = readPendingPackageUpdate(this.rootDir)): boolean {
    if (!pending) return false;
    try {
      if (!rollbackPendingPackageUpdate(this.rootDir, pending)) return false;
      this.log.warn('新版启动失败，已恢复升级前的完整安装包', { buildId: pending.fromBuildId });
      return true;
    } catch (error: any) {
      this.log.error('恢复升级前的安装包失败', { error: String(error?.message ?? error) });
      return false;
    }
  }

  /**
   * Start watching source files and launch the initial worker.
   */
  async start() {
    this.log.info('启动网关安全热重载守护进程 (Safe HMR Supervisor)', {
      rootDir: this.rootDir,
      watchTargets: WATCH_TARGETS.join(', '),
    });

    if (!existsSync(this.rootDir)) this.restorePackageUpdate();
    // A release can have been installed by the terminal updater while the supervisor was stopped.
    const initialCheck = await runVerifySubprocess(join(this.rootDir, 'bin/gateway.js'), this.rootDir);
    if (!initialCheck.ok && !this.restorePackageUpdate()) {
      if (existsSync(join(this.lkgSnapshotDir, 'bin/gateway.js'))) {
        this.log.error('启动时检测到工作区代码预检未通过，自动使用上一版已知良好快照 (LKG) 启动！', {
          reason: initialCheck.output,
        });
        this.usingLkgFallback = true;
      } else {
        this.log.warn('工作区代码预检告警（尚无 LKG 快照，尝试直接启动）', {
          reason: initialCheck.output,
        });
      }
    }

    this.fileHashes = snapshotWatchedFileHashes(this.rootDir);
    this.setupWatchers();
    this.spawnWorker(this.usingLkgFallback ? this.lkgSnapshotDir : this.rootDir);
  }

  /**
   * Watch source files and directories for changes.
   * Uses SHA-256 content hashing to ignore false-positive `fs.watch` events on macOS
   * (such as `git status`, `cpSync`, or IDE metadata reads).
   */
  setupWatchers() {
    for (const target of WATCH_TARGETS) {
      const targetPath = join(this.rootDir, target);
      if (!existsSync(targetPath)) continue;
      try {
        const isDir = statSync(targetPath).isDirectory();
        const watcher = watch(
          targetPath,
          { recursive: isDir },
          (_eventType, filename) => {
            if (this.stopping || this.updatingInFlight) return;
            const rel = (filename ? (isDir ? join(target, String(filename)) : target) : target).replace(
              /\\/g,
              '/',
            );
            if (!isWatchedSourceFile(rel)) return;
            const fullPath = join(this.rootDir, rel);
            const nextHash = computeFileHash(fullPath);
            const prevHash = this.fileHashes.get(rel) ?? null;
            // Ignore metadata-only fs.watch events where file content SHA-256 did not change
            if (nextHash === prevHash) return;
            this.scheduleVerifyAndReload(rel);
          },
        );
        watcher.on('error', () => {});
        this.watchers.push(watcher);
      } catch {
        // Ignore watch errors on unsupported paths
      }
    }

    // Periodic SHA-256 fallback poll (every 5s) to catch macOS atomic file renames
    // (`index.js`, `package.json`, or IDE safe-write) where single-file fs.watch loses its inode
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (this.stopping || this.reloading || this.debounceTimer || this.updatingInFlight) return;
      const diff = this.collectActualChanges();
      if (diff.changedFiles.length > 0) {
        this.scheduleVerifyAndReload(diff.changedFiles[0]);
      }
    }, 5_000);
    this.pollTimer.unref?.();
  }

  /**
   * Compare all watched files against `this.fileHashes` and return files whose SHA-256 changed.
   *
   * @returns {{ changedFiles: string[], nextHashes: Map<string, string> }}
   */
  collectActualChanges() {
    const nextHashes = snapshotWatchedFileHashes(this.rootDir);
    const changedFiles = [];
    for (const [rel, hash] of nextHashes.entries()) {
      if (this.fileHashes.get(rel) !== hash) {
        changedFiles.push(rel);
      }
    }
    for (const rel of this.fileHashes.keys()) {
      if (!nextHashes.has(rel)) {
        changedFiles.push(rel);
      }
    }
    return { changedFiles, nextHashes };
  }

  /**
   * Query the current worker via IPC to check whether any turn/card/approval is active.
   *
   * @returns {Promise<{ busy: boolean, activeTurns: number, activeCards: number, reasons: string[] }>}
   */
  queryWorkerBusy() {
    const current = this.worker;
    if (!current || current.exitCode !== null || current.killed || !current.connected) {
      return Promise.resolve({ busy: false, activeTurns: 0, activeCards: 0, reasons: [] });
    }
    return new Promise<any>((resolveQuery) => {
      const timer = setTimeout(() => {
        current.off('message', onMsg);
        resolveQuery({ busy: false, activeTurns: 0, activeCards: 0, reasons: [] });
      }, 2_000);
      timer.unref?.();
      const onMsg = (msg) => {
        if (msg && typeof msg === 'object' && msg.type === 'gateway:busy-status') {
          clearTimeout(timer);
          current.off('message', onMsg);
          resolveQuery({
            busy: Boolean(msg.busy),
            activeTurns: Number(msg.activeTurns) || 0,
            activeCards: Number(msg.activeCards) || 0,
            reasons: Array.isArray(msg.reasons) ? msg.reasons : [],
          });
        }
      };
      current.on('message', onMsg);
      try {
        current.send({ type: 'gateway:query-busy' });
      } catch {
        clearTimeout(timer);
        current.off('message', onMsg);
        resolveQuery({ busy: false, activeTurns: 0, activeCards: 0, reasons: [] });
      }
    });
  }

  /**
   * Wait until the current worker has no active turns or streaming cards in flight.
   *
   * A live turn is never force-released: hot-switching at the old safety cap interrupted the
   * reader's card. Cards that are only closing, with no turn behind them, still release after
   * 15 seconds so a stuck skeleton cannot block a reload.
   *
   * @param {number} [overallStartedAt]
   * @returns {Promise<boolean>} `true` when it is safe to verify and replace the worker.
   */
  async waitUntilWorkerIdle(overallStartedAt = Date.now()) {
    const startedAt = overallStartedAt;
    let lastLogAt = 0;
    let nonTurnBusySince = 0;
    while (!this.stopping) {
      const status = await this.queryWorkerBusy();
      if (!status.busy) return true;
      const now = Date.now();
      const elapsedMs = now - startedAt;

      if (status.activeTurns === 0) {
        if (!nonTurnBusySince) nonTurnBusySince = now;
        if (now - nonTurnBusySince > 15_000) {
          this.log.warn('当前已无活跃 Agent 回合，等待卡片收尾已超过 15s，继续执行热重载检查...', {
            activeCards: status.activeCards,
            reasons: status.reasons.join(', '),
          });
          return true;
        }
      } else {
        nonTurnBusySince = 0;
      }

      if (lastLogAt === 0 || now - lastLogAt >= 15_000) {
        lastLogAt = now;
        this.log.info('检测到代码变更，当前有飞书对话正在进行，等待本轮对话完成后再执行安全预检与热切换...', {
          activeTurns: status.activeTurns,
          activeCards: status.activeCards,
          ...(status.reasons.length > 0 ? { reasons: status.reasons.join(', ') } : {}),
          ...(elapsedMs >= 15_000 ? { waitedSec: Math.round(elapsedMs / 1000) } : {}),
        });
      }
      await new Promise<any>((r) => setTimeout(r, 1_500));
    }
    return false;
  }

  /**
   * Debounce file changes and trigger the pre-flight verification gate.
   *
   * @param {string} changedFile
   */
  scheduleVerifyAndReload(changedFile) {
    this.pendingChanges.add(changedFile);
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.verifyAndReload();
    }, DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }

  /**
   * Run the pre-flight verification gate on the working tree; only reload if 100% green
   * and after any active turn has finished.
   */
  async verifyAndReload() {
    if (this.stopping) return;
    if (this.reloading) return;

    this.pendingChanges.clear();
    const initialDiff = this.collectActualChanges();
    if (initialDiff.changedFiles.length === 0) return;

    this.reloading = true;
    const waitStartedAt = Date.now();
    try {
      while (!this.stopping) {
        // Never interrupt or verify mid-turn while an agent is actively running, editing files, or closing a card
        const idle = await this.waitUntilWorkerIdle(waitStartedAt);
        if (this.stopping || !idle) return;

        // Re-collect actual SHA-256 changes after the turn settles
        this.pendingChanges.clear();
        const { changedFiles: changed } = this.collectActualChanges();
        if (changed.length === 0) return;

        this.log.info('检测到代码变更，正在后台执行安全预检门禁（当前网关继续在线服务）...', {
          files: changed.slice(0, 6).join(', ') + (changed.length > 6 ? ` 等 ${changed.length} 个文件` : ''),
        });

        const verifyRes = await runVerifySubprocess(
          join(this.rootDir, 'bin/gateway.js'),
          this.rootDir,
        );

        // Update baseline hashes AFTER `tsc` compilation so freshly emitted `dist/*.js` files
        // are recorded in `this.fileHashes` and do not trigger a redundant second reload!
        this.fileHashes = snapshotWatchedFileHashes(this.rootDir);

        if (!verifyRes.ok) {
          this.log.error(
            '❌ [HMR-GUARD] 代码预检未通过，已拦截热重载！当前网关继续保持旧版本稳定运行，不受错误代码影响。',
            {
              files: changed.join(', '),
              error: verifyRes.output,
            },
          );
          // Critical race fix: if another file was saved while `--verify` was running (fixing the error),
          // re-verify immediately instead of dropping the subsequent change!
          const afterFailDiff = this.collectActualChanges();
          if (afterFailDiff.changedFiles.length > 0 || this.pendingChanges.size > 0) {
            this.log.info('预检失败期间检测到新的文件修改，立即重新执行安全预检门禁...', {
              files: afterFailDiff.changedFiles.slice(0, 6).join(', '),
            });
            continue;
          }
          return;
        }

        // Wait again if a new turn started while `--verify` was running
        const idleAfterVerify = await this.waitUntilWorkerIdle(waitStartedAt);
        if (this.stopping || !idleAfterVerify) return;

        // If files changed again during `--verify` or while waiting for the turn to settle,
        // re-verify the new file state before replacing the worker!
        const midDiff = this.collectActualChanges();
        if (midDiff.changedFiles.length > 0) {
          this.log.info('预检期间检测到新的文件修改，重新执行安全预检门禁...', {
            files: midDiff.changedFiles.slice(0, 6).join(', '),
          });
          continue;
        }

        this.log.info('✅ [HMR-GUARD] 代码预检全部通过（模块加载 + 沙盒挂载 + 冒烟测试 + API基线），开始平滑切换新版本...');
        this.usingLkgFallback = false;
        this.consecutiveBootCrashes = 0;
        await this.gracefulReplaceWorker(this.rootDir);
        this.lastReloadedAt = Date.now();
        break;
      }
    } finally {
      this.reloading = false;
      if (!this.stopping) {
        if (this.pendingSelfUpdateReload) {
          this.pendingSelfUpdateReload = false;
          void this.reloadOnSelfUpdate();
        } else {
          const postDiff = this.collectActualChanges();
          if (postDiff.changedFiles.length > 0 || this.pendingChanges.size > 0) {
            this.scheduleVerifyAndReload(postDiff.changedFiles[0] || 'post-verify');
          }
        }
      }
    }
  }

  /**
   * Perform a graceful worker replacement requested by the self-updater (`gateway:request-reload`).
   */
  async reloadOnSelfUpdate() {
    this.updatingInFlight = false;
    if (this.stopping) return;
    if (this.reloading) {
      this.pendingSelfUpdateReload = true;
      return;
    }
    if (
      !this.usingLkgFallback &&
      this.lastReloadedAt > 0 &&
      Date.now() - this.lastReloadedAt < 5_000 &&
      this.collectActualChanges().changedFiles.length === 0
    ) {
      this.log.info('自更新代码已由文件监听热重载完成切换，跳过重复重启。');
      return;
    }
    this.reloading = true;
    this.pendingSelfUpdateReload = false;
    try {
      const waitStartedAt = Date.now();
      this.log.info('收到自更新热重载请求，等待当前对话收尾后切换至新版本...');
      const idle = await this.waitUntilWorkerIdle(waitStartedAt);
      if (this.stopping || !idle) return;
      for (const w of this.watchers.splice(0)) {
        try {
          w.close();
        } catch {}
      }
      this.fileHashes = snapshotWatchedFileHashes(this.rootDir);
      this.setupWatchers();
      this.usingLkgFallback = false;
      this.consecutiveBootCrashes = 0;
      await this.gracefulReplaceWorker(this.rootDir);
      this.lastReloadedAt = Date.now();
    } finally {
      this.reloading = false;
      if (!this.stopping && this.pendingSelfUpdateReload) {
        this.pendingSelfUpdateReload = false;
        void this.reloadOnSelfUpdate();
      }
    }
  }

  /**
   * Ask the current worker to drain active turns and exit cleanly, then spawn the new worker.
   * Strictly waits for the old worker process to terminate (with SIGTERM -> SIGKILL escalation)
   * before spawning the new worker so two workers never compete for the Feishu WebSocket!
   *
   * @param {string} targetRoot
   */
  async gracefulReplaceWorker(targetRoot) {
    const current = this.worker;
    if (current && current.exitCode === null && !current.killed) {
      current.__expectedExit = true;
      if (this.stableTimer) {
        clearTimeout(this.stableTimer);
        this.stableTimer = null;
      }
      await new Promise<void>((resolveDrain) => {
        let settled = false;
        let forceTimer = null;
        let killTimer = null;
        const finishDrain = () => {
          if (settled) return;
          settled = true;
          if (forceTimer) clearTimeout(forceTimer);
          if (killTimer) clearTimeout(killTimer);
          current.off('message', onBusyMsg);
          resolveDrain();
        };

        const escalateKill = () => {
          this.log.warn('等待旧网关进程退出超时，发送 SIGTERM 终止旧进程...');
          try {
            current.kill('SIGTERM');
          } catch {}
          killTimer = setTimeout(() => {
            try {
              if (current.exitCode === null) current.kill('SIGKILL');
            } catch {}
            setTimeout(finishDrain, 200).unref?.();
          }, 3_000);
          killTimer.unref?.();
        };

        const armForceTimer = (ms = 15_000) => {
          if (forceTimer) clearTimeout(forceTimer);
          forceTimer = setTimeout(escalateKill, ms);
          forceTimer.unref?.();
        };
        armForceTimer(15_000);

        const onBusyMsg = (msg) => {
          if (msg && typeof msg === 'object' && msg.type === 'gateway:busy') {
            // A live turn keeps the old process. The timer only fires when heartbeats stop,
            // which is a dead worker, not a conversation that is still running.
            if (Number(msg.activeTurns) > 0) armForceTimer(15_000);
          }
        };
        current.on('message', onBusyMsg);

        current.once('exit', finishDrain);

        if (current.connected) {
          try {
            current.send({ type: 'gateway:prepare-reload' });
            return;
          } catch {}
        }
        escalateKill();
      });
    }

    if (!this.stopping) {
      this.spawnWorker(targetRoot);
    }
  }

  /**
   * Spawn the managed worker process (`node bin/gateway.js --worker`).
   *
   * @param {string} targetRoot
   */
  spawnWorker(targetRoot = this.rootDir) {
    if (this.stopping) return;
    const entry = join(targetRoot, 'bin/gateway.js');
    const startedAt = Date.now();
    const isLkg = targetRoot === this.lkgSnapshotDir;
    const pending = !isLkg ? readPendingPackageUpdate(targetRoot) : undefined;
    const candidate = pending && pending.toSha256 === getLocalVersionInfo(targetRoot).sha256 ? pending : undefined;
    let ready = false;
    let stable = false;

    const child: import('node:child_process').ChildProcess & { __expectedExit?: boolean } =
      spawn(process.execPath, [entry, '--worker', ...this.workerArgs], {
        cwd: this.rootDir,
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        // Without this, Windows gives the worker its own visible console when the supervisor itself
        // runs hidden/detached (scheduled task, wscript); closing that window kills the gateway.
        windowsHide: true,
        env: {
          ...process.env,
          FEISHU_GATEWAY_SUPERVISED: '1',
          FEISHU_GATEWAY_SUPERVISOR_CONFIRMS_UPDATES: '1',
        },
      });
    this.worker = child;
    const bootTimer = candidate
      ? setTimeout(() => {
          if (this.worker !== child || child.__expectedExit || this.stopping || ready) return;
          this.log.warn('新版网关启动超过等待时间，正在恢复上一版', { pid: child.pid });
          child.kill('SIGKILL');
        }, UPDATE_BOOT_TIMEOUT_MS)
      : undefined;
    bootTimer?.unref?.();

    child.on('message', (msg: any) => {
      if (this.worker !== child || !msg || typeof msg !== 'object') return;
      if (msg.type === 'gateway:ready') {
        if (ready || child.__expectedExit || this.stopping) return;
        ready = true;
        clearTimeout(bootTimer);
        if (this.stableTimer) clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => {
          if (this.worker !== child || child.__expectedExit || this.stopping || child.exitCode !== null || child.signalCode !== null) return;
          this.stableTimer = null;
          stable = true;
          this.consecutiveBootCrashes = 0;
          if (pending) {
            try {
              confirmPendingPackageUpdate(targetRoot, pending);
            } catch (error: any) {
              this.log.warn('无法记录新版启动确认', { error: String(error?.message ?? error) });
            }
          }
          // Only snapshot LKG if the working tree still matches the verified hashes loaded by this worker
          if (!isLkg && !this.reloading && this.collectActualChanges().changedFiles.length === 0) {
            const saved = this.saveSnapshot(this.lkgSnapshotDir);
            if (saved) {
              this.log.info('新版本已稳定运行 5s，已更新已知良好版本快照 (Last-Known-Good)', {
                pid: child.pid,
              });
            }
          }
        }, STABLE_UPTIME_MS);
        this.stableTimer.unref?.();
      } else if (msg.type === 'gateway:busy') {
        const now = Date.now();
        if (!this.lastDrainLogAt || now - this.lastDrainLogAt >= 15_000) {
          this.lastDrainLogAt = now;
          this.log.info('等待当前正在进行的飞书对话收尾后再热切换...', {
            activeTurns: msg.activeTurns,
            activeCards: msg.activeCards,
            ...(Array.isArray(msg.reasons) && msg.reasons.length > 0 ? { reasons: msg.reasons.join(', ') } : {}),
          });
        }
      } else if (msg.type === 'gateway:begin-update') {
        this.updatingInFlight = true;
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer);
          this.debounceTimer = null;
        }
      } else if (msg.type === 'gateway:cancel-update') {
        this.updatingInFlight = false;
      } else if (msg.type === 'gateway:request-reload') {
        void this.reloadOnSelfUpdate();
      }
    });

    child.on('error', (error) => this.log.error('网关工作进程发生错误', { error: error.message }));
    child.once('close', (code, signal) => {
      clearTimeout(bootTimer);
      // `stableTimer` belongs to whichever worker is current: an old worker whose exit lands after its
      // replacement reported ready must not cancel the replacement's Last-Known-Good snapshot.
      if (this.stableTimer && this.worker === child) {
        clearTimeout(this.stableTimer);
        this.stableTimer = null;
      }
      if (this.stopping || child.__expectedExit || this.worker !== child) {
        return;
      }

      this.updatingInFlight = false;
      const uptimeMs = Date.now() - startedAt;
      const isBootCrash = !stable;
      this.consecutiveBootCrashes = isBootCrash ? this.consecutiveBootCrashes + 1 : 0;

      if ((isBootCrash && candidate && this.restorePackageUpdate(candidate))
        || (!existsSync(this.rootDir) && this.restorePackageUpdate())) {
        this.usingLkgFallback = false;
        this.consecutiveBootCrashes = 0;
        this.fileHashes = snapshotWatchedFileHashes(this.rootDir);
        for (const watcher of this.watchers.splice(0)) {
          try { watcher.close(); } catch {}
        }
        this.setupWatchers();
        this.spawnWorker(this.rootDir);
        return;
      }

      if (
        isBootCrash &&
        !isLkg &&
        this.consecutiveBootCrashes >= 1 &&
        existsSync(join(this.lkgSnapshotDir, 'bin/gateway.js'))
      ) {
        this.log.error(
          '⚠️ 网关工作进程启动异常退出，触发故障保护：立即自动回滚至已知良好快照版本 (LKG)！',
          { code, signal, uptimeMs },
        );
        this.usingLkgFallback = true;
        // Keep baseline hashes anchored to the current broken rootDir so the 5s pollTimer does NOT
        // immediately re-reload the broken rootDir in a ping-pong loop; only a NEW edit in rootDir will trigger reload.
        this.fileHashes = snapshotWatchedFileHashes(this.rootDir);
        setTimeout(() => this.spawnWorker(this.lkgSnapshotDir), 500);
        return;
      }

      const delayMs = Math.min(5_000, 1_000 * Math.max(1, this.consecutiveBootCrashes));
      this.log.warn(`网关工作进程异常退出，将在 ${delayMs}ms 后自动拉起...`, {
        code,
        signal,
        uptimeMs,
      });
      setTimeout(() => this.spawnWorker(targetRoot), delayMs);
    });
  }

  /**
   * Stop watchers and gracefully stop the worker process.
   */
  async stop() {
    this.stopping = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const w of this.watchers.splice(0)) {
      try {
        w.close();
      } catch {}
    }
    const current = this.worker;
    if (current && current.exitCode === null && !current.killed) {
      current.__expectedExit = true;
      await new Promise<void>((resolveStop) => {
        const timer = setTimeout(() => {
          try {
            current.kill('SIGKILL');
          } catch {}
          resolveStop();
        }, 6_000);
        timer.unref?.();
        current.once('exit', () => {
          clearTimeout(timer);
          resolveStop();
        });
        try {
          current.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolveStop();
        }
      });
    }
  }
}
