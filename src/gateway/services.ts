/**
 * Standalone Multi-Agent Gateway Host Services (`src/gateway/services.js`).
 *
 * Implements the complete set of Host services expected by the Feishu channel layer so every
 * slash command (`/workspace`, `/cd`, `/set`, `/mode`, `/skills`, `/compact`, `/status`,
 * `/model`, `/resume`) and every streaming card feature (including `workspace/changes` diff bar)
 * works 100% natively in the standalone gateway without DeepSeek Harness Desktop GUI.
 *
 * @module src/gateway/services
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { engineOfSession, engineSkillOrder } from '../engines/catalog.js';
import { normalizeCursorMode } from '../engines/cursor/index.js';
import { resolveDshOfficeRuntime } from '../engines/dsh/probe.js';
import { instanceToken, writeAtomically } from '../shared/atomic-write.js';
import { resolveDefaultWorkspacePath, resolveStateDir } from '../shared/store.js';

const execFileAsync = promisify(execFile);

/**
 * Parse JSON while tolerating trailing garbage bytes left by non-truncating concurrent writers.
 *
 * @param {string} text
 * @returns {any}
 */
function parseJsonTolerant(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    let depth = 0;
    let inString = false;
    let escape = false;
    let started = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
        started = true;
      } else if (ch === '}') {
        depth -= 1;
        if (started && depth === 0) {
          return JSON.parse(text.slice(0, i + 1));
        }
      }
    }
    throw err;
  }
}

/**
 * Persistent Workspace Registry (`workspaceRegistry`).
 */
class StandaloneWorkspaceRegistry {
  [key: string]: any;
  /**
   * @param {object} [options]
   * @param {NodeJS.ProcessEnv} [options.env]
   * @param {string} [options.defaultWorkspace]
   */
  constructor({ env = process.env, defaultWorkspace }: any = {}) {
    const { dir } = resolveStateDir(env);
    const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
    const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh');
    this.file = join(dir, 'gateway-workspaces.json');
    this.nativeWorkspaceFile = join(dshHome, 'storages', 'workspace.json');
    this.token = instanceToken();
    this.workspaces = new Map<any, any>();
    this.archivedSet = new Set<any>();
    // Archive decisions made here, persisted in `gateway-workspaces.json`. `workspace.json` belongs
    // to DSH Desktop and is re-read every 2s, so without these an unarchive was undone by the next
    // read and an archive was forgotten on restart.
    this.archivedHere = new Set<string>();
    this.unarchivedHere = new Set<string>();
    this.removedPaths = new Set<any>();
    this.realpathCache = new Map<string, string>();
    this.lastLoadedAt = 0;
    this.loadSync(true);
    const initialPath = resolveDefaultWorkspacePath({ configured: defaultWorkspace, env });
    if (initialPath && existsSync(initialPath)) {
      this.ensurePath(initialPath);
    }
  }

  get archivedSessionIds() {
    return [...this.archivedSet];
  }

  normalizePath(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') return '';
    const cached = this.realpathCache?.get(rawPath);
    if (cached) return cached;
    const expanded =
      rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')
        ? join(homedir(), rawPath.slice(1))
        : rawPath;
    const resolved = resolve(expanded);
    let canonical = resolved;
    try {
      canonical = realpathSync(resolved);
    } catch {
      canonical = resolved;
    }
    this.realpathCache?.set(rawPath, canonical);
    if (resolved !== rawPath) this.realpathCache?.set(resolved, canonical);
    return canonical;
  }

  loadSync(force = false) {
    const now = Date.now();
    if (!force && this.lastLoadedAt > 0 && now - this.lastLoadedAt < 2_000) {
      return;
    }
    this.lastLoadedAt = now;
    let rawGateway;
    try {
      if (existsSync(this.file)) {
        rawGateway = parseJsonTolerant(readFileSync(this.file, 'utf8'));
        for (const p of rawGateway?.removedPaths ?? []) {
          const norm = this.normalizePath(p);
          if (norm) this.removedPaths.add(norm);
        }
        for (const sid of rawGateway?.archivedSessionIds ?? []) {
          if (typeof sid === 'string' && !this.unarchivedHere.has(sid)) {
            this.archivedHere.add(sid);
            this.archivedSet.add(sid);
          }
        }
        for (const sid of rawGateway?.unarchivedSessionIds ?? []) {
          if (typeof sid === 'string' && !this.archivedHere.has(sid)) this.unarchivedHere.add(sid);
        }
      }
    } catch {
      // Ignore corrupt/missing file
    }
    try {
      if (this.nativeWorkspaceFile && existsSync(this.nativeWorkspaceFile)) {
        const nativeRaw = parseJsonTolerant(readFileSync(this.nativeWorkspaceFile, 'utf8'));
        const globalCandidates = [
          nativeRaw?.global?.archivedSessionIds,
          nativeRaw?.global?.value?.archivedSessionIds,
          nativeRaw?.archivedSessionIds,
        ];
        for (const list of globalCandidates) {
          if (Array.isArray(list)) {
            for (const sid of list) {
              if (typeof sid === 'string' && !this.unarchivedHere.has(sid)) this.archivedSet.add(sid);
            }
          }
        }
        const tableEntries = nativeRaw?.tables?.workspaces;
        if (tableEntries && typeof tableEntries === 'object') {
          for (const [key, wrapper] of Object.entries((tableEntries) as Record<string, any>)) {
            const item = wrapper?.value ?? wrapper;
            const id = item?.id || key;
            const itemPath = this.normalizePath(item?.path);
            if (id && itemPath) {
              if (Array.isArray(item?.archivedSessionIds)) {
                for (const sid of item.archivedSessionIds) {
                  if (typeof sid === 'string' && !this.unarchivedHere.has(sid)) this.archivedSet.add(sid);
                }
              }
              if (this.removedPaths.has(itemPath)) continue;
              const prev = this.workspaces.get(itemPath);
              const mergedSessions = new Set<any>([
                ...(Array.isArray(item?.sessionIds) ? item.sessionIds : []),
                ...(Array.isArray(prev?.sessionIds) ? prev.sessionIds : []),
              ]);
              this.workspaces.set(itemPath, {
                id,
                title: item?.title || prev?.title || basename(itemPath) || itemPath,
                path: itemPath,
                sessionIds: [...mergedSessions],
              });
            }
          }
        }
        for (const item of nativeRaw?.workspaces ?? []) {
          const itemPath = this.normalizePath(item?.path);
          if (item?.id && itemPath && !this.removedPaths.has(itemPath)) {
            this.workspaces.set(itemPath, {
              id: item.id,
              title: item.title || basename(itemPath) || itemPath,
              path: itemPath,
              sessionIds: Array.isArray(item.sessionIds) ? item.sessionIds : [],
            });
          }
        }
      }
    } catch {
      // Ignore corrupt/missing native workspace file
    }
    try {
      if (!rawGateway) return;
      for (const item of rawGateway?.workspaces ?? []) {
        const itemPath = this.normalizePath(item?.path);
        if (item?.id && itemPath && !this.removedPaths.has(itemPath)) {
          const prev = this.workspaces.get(itemPath);
          const mergedSessions = new Set<any>([
            ...(Array.isArray(prev?.sessionIds) ? prev.sessionIds : []),
            ...(Array.isArray(item.sessionIds) ? item.sessionIds : []),
          ]);
          this.workspaces.set(itemPath, {
            // Prefer native DSH UUID over synthetic `ws_...` hash ID when both exist
            id: prev?.id && !prev.id.startsWith('ws_') ? prev.id : (item.id || prev?.id),
            title: prev?.title || item.title || basename(itemPath) || itemPath,
            path: itemPath,
            sessionIds: [...mergedSessions],
          });
        }
      }
    } catch {
      // Ignore corrupt/missing file
    }
  }

  save() {
    const payload = {
      version: 1,
      workspaces: [...this.workspaces.values()],
      ...(this.removedPaths.size > 0 ? { removedPaths: [...this.removedPaths] } : {}),
      ...(this.archivedHere.size > 0 ? { archivedSessionIds: [...this.archivedHere] } : {}),
      ...(this.unarchivedHere.size > 0 ? { unarchivedSessionIds: [...this.unarchivedHere] } : {}),
    };
    void writeAtomically(this.file, `${JSON.stringify(payload, null, 2)}\n`, this.token).catch(() => {});
  }

  /**
   * Sync a newly created workspace or session into `~/.dsh/storages/workspace.json` when DSH Desktop
   * is not running, so the next time the user opens DeepSeek Harness GUI the workspace & session appear.
   */
  syncToNativeFile(entry, sessionId) {
    if (!this.nativeWorkspaceFile || !entry?.id || !entry?.path) return;
    try {
      let nativeRaw: Record<string, any> = {
        version: 2,
        global: { workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: { workspaces: {} },
      };
      if (existsSync(this.nativeWorkspaceFile)) {
        const parsed = parseJsonTolerant(readFileSync(this.nativeWorkspaceFile, 'utf8'));
        if (parsed && typeof parsed === 'object') nativeRaw = parsed;
      }
      if (!nativeRaw.global || typeof nativeRaw.global !== 'object') {
        nativeRaw.global = { workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
      }
      const isFlatV2 = Array.isArray(nativeRaw.global.workspaceIds);
      if (isFlatV2 && nativeRaw.global.value) {
        delete nativeRaw.global.value;
      }
      const globalTarget =
        !isFlatV2 && nativeRaw.global.value && typeof nativeRaw.global.value === 'object'
          ? nativeRaw.global.value
          : nativeRaw.global;
      if (!nativeRaw.tables || typeof nativeRaw.tables !== 'object') {
        nativeRaw.tables = { workspaces: {} };
      }
      if (!nativeRaw.tables.workspaces || typeof nativeRaw.tables.workspaces !== 'object') {
        nativeRaw.tables.workspaces = {};
      }

      const wsTable = nativeRaw.tables.workspaces;
      let existingKey = Object.keys(wsTable).find((k) => {
        const val = wsTable[k]?.value ?? wsTable[k];
        return k === entry.id || this.normalizePath(val?.path) === entry.path;
      });
      if (!existingKey) {
        existingKey = entry.id.startsWith('ws_') ? createHash('md5').update(entry.path).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : entry.id;
        entry.id = existingKey;
      } else {
        entry.id = existingKey;
      }

      const existingEntry = wsTable[existingKey];
      const usesValueWrapper =
        !isFlatV2 && Boolean(existingEntry && typeof existingEntry === 'object' && existingEntry.value && !existingEntry.path);
      const nowIso = new Date().toISOString();
      const unwrappedExisting = existingEntry?.value ?? existingEntry;
      const currentVal = unwrappedExisting ?? {
        path: entry.path,
        title: entry.title || basename(entry.path) || entry.path,
        sessionIds: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (!Array.isArray(currentVal.sessionIds)) currentVal.sessionIds = [];
      const isMaterializedDshSession = (sid: any) =>
        Boolean(sid && typeof sid === 'string' && engineOfSession(sid) === 'dsh' && !sid.startsWith('dsh-'));
      if (isMaterializedDshSession(sessionId) && !currentVal.sessionIds.includes(sessionId)) {
        currentVal.sessionIds.unshift(sessionId);
        currentVal.updatedAt = nowIso;
      }
      for (const sid of entry.sessionIds ?? []) {
        if (isMaterializedDshSession(sid) && !currentVal.sessionIds.includes(sid)) {
          currentVal.sessionIds.push(sid);
        }
      }
      wsTable[existingKey] = usesValueWrapper ? { version: existingEntry.version ?? 1, value: currentVal } : currentVal;

      const wsIds = Array.isArray(globalTarget.workspaceIds) ? globalTarget.workspaceIds : [];
      if (!wsIds.includes(existingKey)) {
        wsIds.push(existingKey);
        globalTarget.workspaceIds = wsIds;
      }

      this.nativeWriteChain = (this.nativeWriteChain ?? Promise.resolve())
        .then(() =>
          writeAtomically(
            this.nativeWorkspaceFile,
            `${JSON.stringify(nativeRaw, null, 2)}\n`,
            this.token,
          ),
        )
        .catch(() => {});
    } catch {
      // Ignore native workspace write errors
    }
  }

  idForPath(canonicalPath) {
    return createHash('md5')
      .update(canonicalPath)
      .digest('hex')
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }

  toHandle(entry) {
    if (!entry) return undefined;
    const registry = this;
    return {
      id: entry.id,
      workspaceId: entry.id,
      title: entry.title,
      path: entry.path,
      rootPath: entry.path,
      get sessionIds() {
        return entry.sessionIds;
      },
      attachSession(sessionId) {
        return registry.attachSession(entry.id, sessionId);
      },
    };
  }

  ensurePath(rawPath, { force = false }: any = {}) {
    if (!rawPath || typeof rawPath !== 'string') return undefined;
    const canonical = this.normalizePath(rawPath);
    if (!canonical) return undefined;
    if (force) {
      this.removedPaths.delete(canonical);
    } else if (this.removedPaths.has(canonical)) {
      return undefined;
    }
    let existing = this.workspaces.get(canonical);
    if (!existing) {
      this.loadSync();
      existing = this.workspaces.get(canonical);
    }
    if (!existing) {
      existing = {
        id: this.idForPath(canonical),
        title: basename(canonical) || canonical,
        path: canonical,
        sessionIds: [],
      };
      this.workspaces.set(canonical, existing);
      this.save();
    } else if (force) {
      this.save();
    }
    return existing;
  }

  get(workspaceId) {
    if (!workspaceId) return undefined;
    for (const entry of this.workspaces.values()) {
      if (entry.id === workspaceId) return this.toHandle(entry);
    }
    this.loadSync();
    for (const entry of this.workspaces.values()) {
      if (entry.id === workspaceId) return this.toHandle(entry);
    }
    return undefined;
  }

  attachSession(workspaceIdOrPath, sessionId) {
    if (!sessionId) return;
    let entry;
    for (const candidate of this.workspaces.values()) {
      if (candidate.id === workspaceIdOrPath || candidate.path === workspaceIdOrPath) {
        entry = candidate;
        break;
      }
    }
    if (!entry && typeof workspaceIdOrPath === 'string' && isAbsolute(workspaceIdOrPath)) {
      entry = this.ensurePath(workspaceIdOrPath);
    }
    if (!entry) return;
    if (!Array.isArray(entry.sessionIds)) entry.sessionIds = [];
    if (!entry.sessionIds.includes(sessionId)) {
      entry.sessionIds.unshift(sessionId);
      this.save();
    }
    if (engineOfSession(sessionId) === 'dsh') {
      this.syncToNativeFile(entry, sessionId);
    }
  }

  list() {
    this.loadSync();
    return [...this.workspaces.values()];
  }

  async create(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new Error('路径不能为空');
    }
    const target =
      rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')
        ? join(homedir(), rawPath.slice(1))
        : rawPath;
    const canonical = await realpath(target);
    const info = await stat(canonical);
    if (!info.isDirectory()) {
      throw new Error(`不是目录：${canonical}`);
    }
    const entry = this.ensurePath(canonical, { force: true });
    return this.toHandle(entry) ?? entry;
  }

  /**
   * Remove a workspace entry from the registry (both `gateway-workspaces.json` and `~/.dsh/storages/workspace.json`).
   * Never deletes any directory or files on the local disk.
   *
   * @param {string} workspaceIdOrPath
   * @returns {Promise<{ id: string, title: string, path: string } | undefined>}
   */
  async remove(workspaceIdOrPath) {
    if (!workspaceIdOrPath || typeof workspaceIdOrPath !== 'string') return undefined;
    this.loadSync();
    const normalizedQuery = this.normalizePath(workspaceIdOrPath);
    let targetEntry;
    let targetKey;
    for (const [mapKey, entry] of this.workspaces.entries()) {
      if (
        entry.id === workspaceIdOrPath ||
        entry.path === workspaceIdOrPath ||
        (normalizedQuery && entry.path === normalizedQuery)
      ) {
        targetEntry = entry;
        targetKey = mapKey;
        break;
      }
    }
    if (!targetEntry || !targetKey) return undefined;
    this.workspaces.delete(targetKey);
    if (targetEntry.path) this.removedPaths.add(this.normalizePath(targetEntry.path) || targetEntry.path);
    if (normalizedQuery) this.removedPaths.add(normalizedQuery);
    this.save();

    if (this.nativeWorkspaceFile && existsSync(this.nativeWorkspaceFile)) {
      try {
        const nativeRaw = parseJsonTolerant(readFileSync(this.nativeWorkspaceFile, 'utf8'));
        if (nativeRaw && typeof nativeRaw === 'object') {
          const removedIds = new Set<any>([targetEntry.id]);
          const wsTable = nativeRaw?.tables?.workspaces;
          if (wsTable && typeof wsTable === 'object') {
            for (const [k, wrapper] of Object.entries((wsTable) as Record<string, any>)) {
              const item = wrapper?.value ?? wrapper;
              const itemPath = this.normalizePath(item?.path);
              if (k === targetEntry.id || item?.id === targetEntry.id || itemPath === targetEntry.path) {
                removedIds.add(k);
                if (item?.id) removedIds.add(item.id);
                delete wsTable[k];
              }
            }
          }
          if (Array.isArray(nativeRaw?.workspaces)) {
            nativeRaw.workspaces = nativeRaw.workspaces.filter((item) => {
              const itemPath = this.normalizePath(item?.path);
              return item?.id !== targetEntry.id && itemPath !== targetEntry.path;
            });
          }
          const globalTarget =
            nativeRaw?.global?.value && typeof nativeRaw.global.value === 'object'
              ? nativeRaw.global.value
              : nativeRaw?.global;
          if (globalTarget && Array.isArray(globalTarget.workspaceIds)) {
            globalTarget.workspaceIds = globalTarget.workspaceIds.filter((id) => !removedIds.has(id));
          }
          void writeAtomically(
            this.nativeWorkspaceFile,
            `${JSON.stringify(nativeRaw, null, 2)}\n`,
            this.token,
          ).catch(() => {});
        }
      } catch {
        // Ignore native workspace write errors
      }
    }

    return { id: targetEntry.id, title: targetEntry.title, path: targetEntry.path };
  }

  async archiveSession(sessionId) {
    if (!sessionId) return;
    this.archivedSet.add(sessionId);
    this.unarchivedHere.delete(sessionId);
    this.archivedHere.add(sessionId);
    this.save();
  }

  async unarchiveSession(sessionId) {
    if (!sessionId) return;
    this.archivedSet.delete(sessionId);
    this.archivedHere.delete(sessionId);
    this.unarchivedHere.add(sessionId);
    this.save();
  }
}

/**
 * Git-backed Workspace Changes Service (`workspaceChanges`).
 * Powers the per-turn file diff bar on streaming cards (`workspace/changes` event).
 */
export class StandaloneWorkspaceChanges {
  [key: string]: any;
  constructor() {
    this.records = new Map<any, any>();
    this.baselines = new Map<any, any>();
    /**
     * Per-session stack of pre-turn working-tree snapshots so recalling a message can restore
     * files modified or created by subsequent turns (including via `Shell` commands).
     *
     * @type {Map<string, Array<{ cwd: string, snapshotPromise: Promise<Map<string, { path: string, isFile: boolean, size: number, rawBytes?: Buffer }> | undefined>, touchedBackups: Map<string, { existed: boolean, bytes?: Buffer }> }>>}
     */
    this.turnSnapshots = new Map<any, any>();
  }

  key(sessionId, seq) {
    return `${sessionId}:${seq}`;
  }

  summary(sessionId, seq) {
    return this.records.get(this.key(sessionId, seq));
  }

  /**
   * Select up to `maxLines` from a list of `-`/`+` diff lines, preferring the latest
   * changes while keeping both removed (`-`) and added (`+`) lines balanced.
   *
   * @param {string[]} lines
   * @param {number} [maxLines]
   */
  _pickDiffPreview(lines, maxLines = 6) {
    if (!Array.isArray(lines) || lines.length === 0) return '';
    if (lines.length <= maxLines) return lines.join('\n');
    // Take from the tail (most recent/bottom hunks) while preserving order,
    // and ensure if both `-` and `+` exist near the tail we include both.
    const tailWindow = lines.slice(-Math.max(maxLines * 3, 18));
    const minusIdx = [];
    const plusIdx = [];
    for (let i = 0; i < tailWindow.length; i += 1) {
      if (tailWindow[i].startsWith('-')) minusIdx.push(i);
      else if (tailWindow[i].startsWith('+')) plusIdx.push(i);
    }
    if (minusIdx.length === 0 || plusIdx.length === 0) {
      return tailWindow.slice(-maxLines).join('\n');
    }
    const half = Math.floor(maxLines / 2);
    const chosen = new Set<any>([
      ...minusIdx.slice(-Math.min(minusIdx.length, Math.max(half, maxLines - plusIdx.length))),
      ...plusIdx.slice(-Math.min(plusIdx.length, Math.max(maxLines - half, maxLines - minusIdx.length))),
    ]);
    return tailWindow
      .filter((_, idx) => chosen.has(idx))
      .slice(-maxLines)
      .join('\n');
  }

  /**
   * Capture a full snapshot of current uncommitted working-tree changes in `cwd`.
   *
   * The map also carries `head` (the commit the diff was taken against) and `takenAt`, so `capture()`
   * can tell that the turn committed its work and diff against the turn's starting commit instead.
   *
   * @param {string} cwd
   * @param {string} [base] the commit to diff the working tree against; `HEAD` unless told otherwise
   */
  async _snapshot(cwd, base = 'HEAD') {
    if (!cwd || !existsSync(cwd)) return undefined;
    const takenAt = Date.now();
    try {
      const [{ stdout }, patchRes, statusRes, headRes] = await Promise.all([
        execFileAsync('git', ['-c', 'core.quotePath=false', '-C', cwd, 'diff', base, '--numstat'], {
          timeout: 4_000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        }),
        execFileAsync(
          'git',
          ['-c', 'core.quotePath=false', '-C', cwd, 'diff', base, '--diff-filter=d', '--no-color', '-U0'],
          {
            timeout: 4_000,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
          },
        ).catch(() => ({ stdout: '' })),
        execFileAsync('git', ['-c', 'core.quotePath=false', '-C', cwd, 'status', '--porcelain', '-uall'], {
          timeout: 4_000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        }).catch(() => ({ stdout: '' })),
        execFileAsync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { timeout: 4_000, windowsHide: true }).catch(() => ({
          stdout: '',
        })),
      ]);

      const diffByFile = new Map<any, any>();
      let currentFile = '';
      for (const rawLine of String(patchRes?.stdout ?? '').split(/\r?\n/)) {
        if (rawLine.startsWith('+++ b/')) {
          currentFile = rawLine.slice(6).trim();
          if (currentFile && !diffByFile.has(currentFile)) diffByFile.set(currentFile, []);
          continue;
        }
        if (!currentFile) continue;
        if (
          (rawLine.startsWith('+') && !rawLine.startsWith('+++')) ||
          (rawLine.startsWith('-') && !rawLine.startsWith('---'))
        ) {
          const bucket = diffByFile.get(currentFile);
          if (bucket && bucket.length < 2000) {
            const trimmedLine = rawLine.length > 88 ? `${rawLine.slice(0, 87)}…` : rawLine;
            bucket.push(trimmedLine);
          }
        }
      }

      const map = new Map<any, any>();
      const statFile = (relPath) => {
        try {
          const st = statSync(join(cwd, relPath));
          return { mtimeMs: st.mtimeMs || 0, size: st.size || 0, isFile: st.isFile() };
        } catch {
          return { mtimeMs: 0, size: 0, isFile: false };
        }
      };

      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [addStr, delStr, ...pathParts] = trimmed.split('\t');
        const filePath = pathParts.join('\t').trim();
        if (!filePath) continue;
        const binary = addStr === '-' && delStr === '-';
        const added = binary ? 0 : Number.parseInt(addStr, 10) || 0;
        const deleted = binary ? 0 : Number.parseInt(delStr, 10) || 0;
        const { mtimeMs, size, isFile } = statFile(filePath);
        let rawBytes;
        if (isFile && size <= 512 * 1024) {
          try {
            rawBytes = readFileSync(join(cwd, filePath));
          } catch {
            // Ignore unreadable dirty file
          }
        }
        map.set(filePath, {
          path: filePath,
          added,
          deleted,
          binary,
          mtimeMs,
          size,
          isFile,
          diffLines: diffByFile.get(filePath) ?? [],
          ...(rawBytes ? { rawBytes } : {}),
        });
      }

      for (const line of String(statusRes?.stdout ?? '').split(/\r?\n/)) {
        if (!line.startsWith('?? ')) continue;
        const filePath = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
        if (!filePath || map.has(filePath)) continue;
        let added = 0;
        let diffLines = [];
        let rawBytes;
        const { mtimeMs, size, isFile } = statFile(filePath);
        if (isFile && size <= 512 * 1024) {
          try {
            rawBytes = readFileSync(join(cwd, filePath));
            if (size <= 128 * 1024) {
              const content = rawBytes.toString('utf8');
              const contentLines = content.split(/\r?\n/);
              added = content.length > 0 ? contentLines.length : 0;
              diffLines = contentLines
                .filter((l) => l.trim())
                .slice(0, 200)
                .map((l) => `+${l.length > 86 ? `${l.slice(0, 85)}…` : l}`);
            }
          } catch {
            // Ignore unreadable untracked file
          }
        }
        map.set(filePath, {
          path: filePath,
          added,
          deleted: 0,
          binary: false,
          mtimeMs,
          size,
          isFile,
          diffLines,
          ...(rawBytes ? { rawBytes } : {}),
        });
      }

      Object.defineProperty(map, 'head', { value: String(headRes?.stdout ?? '').trim() || undefined });
      Object.defineProperty(map, 'takenAt', { value: takenAt });
      return map;
    } catch {
      return undefined;
    }
  }

  /**
   * The turn's starting commit, when everything since it was committed during the turn.
   *
   * A turn that commits its own work ends with a clean tree, so `git diff HEAD` finds nothing and the
   * card had no 改动 section at all (2026-11-23: a Claude turn edited four files, committed, opened an
   * MR, and the card showed no changes). Diffing against the commit the turn started from brings those
   * edits back. Only when HEAD moved forward and every new commit was made after the turn began: a
   * `git pull` or a checkout brings in other people's commits, and those are not this turn's changes.
   *
   * @param {string} cwd
   * @param {Map<string, any> | undefined} baseline
   * @param {Map<string, any>} current
   * @returns {Promise<string | undefined>}
   */
  async _turnStartCommit(cwd, baseline, current) {
    const from = (baseline as any)?.head;
    const to = (current as any)?.head;
    if (!from || !to || from === to) return undefined;
    try {
      await execFileAsync('git', ['-C', cwd, 'merge-base', '--is-ancestor', from, to], {
        timeout: 4_000,
        windowsHide: true,
      });
      const { stdout } = await execFileAsync('git', ['-C', cwd, 'log', '--format=%ct', `${from}..${to}`], {
        timeout: 4_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      const times = String(stdout).split(/\r?\n/).filter(Boolean).map(Number);
      // Commit times have one-second resolution; allow that much before the snapshot.
      const startedSec = Math.floor(Number((baseline as any).takenAt) / 1000) - 1;
      if (times.length === 0 || times.some((t) => !Number.isFinite(t) || t < startedSec)) return undefined;
      return from;
    } catch {
      return undefined;
    }
  }

  /**
   * Record a baseline working-tree snapshot at the start of a turn so `capture()`
   * at the end of the turn only reports files and diff hunks modified in this turn.
   *
   * @param {string} sessionId
   * @param {string} cwd
   */
  beginTurn(sessionId, cwd) {
    if (!sessionId || !cwd || !existsSync(cwd)) return undefined;
    const promise = this._snapshot(cwd);
    this.baselines.set(sessionId, promise);
    if (this.baselines.size > 128) {
      this.baselines.delete(this.baselines.keys().next().value);
    }
    let stack = this.turnSnapshots.get(sessionId);
    if (!stack) {
      stack = [];
      this.turnSnapshots.set(sessionId, stack);
    }
    stack.push({
      cwd,
      snapshotPromise: promise,
      touchedBackups: new Map<any, any>(),
    });
    while (stack.length > 50) {
      stack.shift();
    }
    while (this.turnSnapshots.size > 128) {
      this.turnSnapshots.delete(this.turnSnapshots.keys().next().value);
    }
    return promise;
  }

  /**
   * Copy a session's turn snapshot stack to a newly forked session ID so subsequent recalls
   * on the forked session continue to have pre-turn file snapshots.
   *
   * @param {string} fromSessionId
   * @param {string} toSessionId
   */
  cloneSessionSnapshots(fromSessionId, toSessionId) {
    if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
    const stack = this.turnSnapshots.get(fromSessionId);
    if (Array.isArray(stack) && stack.length > 0) {
      this.turnSnapshots.set(
        toSessionId,
        stack.map((item) => ({
          cwd: item.cwd,
          snapshotPromise: item.snapshotPromise,
          touchedBackups: new Map<any, any>(item.touchedBackups),
        })),
      );
    }
    const base = this.baselines.get(fromSessionId);
    if (base) {
      this.baselines.set(toSessionId, base);
    }
  }

  /**
   * Rewind working-tree files in `cwd` back to the pre-turn state of the `steps`-th turn from the end.
   * Restores modified/deleted files and removes newly created untracked files.
   *
   * @param {string} sessionId
   * @param {{ steps?: number, targetTurnIndex?: number, cwd?: string }} [options]
   * @returns {Promise<{ restoredFiles: number }>}
   */
  async restoreToTurn(sessionId, { steps = 1, targetTurnIndex, cwd: fallbackCwd }: any = {}) {
    if (!sessionId) return { restoredFiles: 0 };
    const stack = this.turnSnapshots.get(sessionId);
    if (!Array.isArray(stack) || stack.length === 0) return { restoredFiles: 0 };
    const idx =
      typeof targetTurnIndex === 'number' && targetTurnIndex >= 0 && targetTurnIndex < stack.length
        ? targetTurnIndex
        : Math.max(0, stack.length - Math.max(1, Number(steps) || 1));
    const removedEntries = stack.splice(idx);
    const anchor = removedEntries[0];
    if (!anchor) return { restoredFiles: 0 };
    const cwd = anchor.cwd || fallbackCwd;
    if (!cwd || !existsSync(cwd)) return { restoredFiles: 0 };

    const [targetSnap, currentSnap] = await Promise.all([
      anchor.snapshotPromise ? anchor.snapshotPromise.catch(() => undefined) : Promise.resolve(undefined),
      this._snapshot(cwd),
    ]);
    if (!targetSnap || !currentSnap) return { restoredFiles: 0 };

    let restoredFiles = 0;

    // 1. Handle files that are currently dirty/untracked in git status/diff
    for (const [relPath, curr] of currentSnap.entries()) {
      const prev = targetSnap.get(relPath);
      const fullPath = resolve(cwd, relPath);
      if (!prev) {
        // File was not dirty/untracked before the recalled turn:
        // Either it was clean in HEAD (modified/deleted during the turn) or newly created (untracked).
        try {
          await execFileAsync('git', ['-C', cwd, 'ls-files', '--error-unmatch', '--', relPath], {
            timeout: 3_000,
            windowsHide: true,
          });
          // Tracked in git HEAD -> checkout from HEAD
          await execFileAsync('git', ['-C', cwd, 'checkout', 'HEAD', '--', relPath], {
            timeout: 4_000,
            windowsHide: true,
          });
          restoredFiles += 1;
        } catch {
          // Untracked file created during the recalled turn(s) -> remove it
          await rm(fullPath, { force: true }).catch(() => {});
          restoredFiles += 1;
        }
        continue;
      }

      // File was already dirty/untracked before the recalled turn: restore its pre-turn bytes if changed
      const changed =
        curr.size !== prev.size ||
        curr.mtimeMs !== prev.mtimeMs ||
        curr.isFile !== prev.isFile ||
        curr.added !== prev.added ||
        curr.deleted !== prev.deleted;
      if (!changed) continue;
      if (prev.isFile === false) {
        await rm(fullPath, { force: true }).catch(() => {});
        restoredFiles += 1;
      } else if (prev.rawBytes) {
        await mkdir(dirname(fullPath), { recursive: true }).catch(() => {});
        await writeFile(fullPath, prev.rawBytes).catch(() => {});
        restoredFiles += 1;
      }
    }

    // 2. Handle files that were dirty/untracked before the recalled turn, but were reverted/deleted during the turn
    for (const [relPath, prev] of targetSnap.entries()) {
      if (currentSnap.has(relPath)) continue;
      const fullPath = resolve(cwd, relPath);
      if (prev.isFile && prev.rawBytes) {
        await mkdir(dirname(fullPath), { recursive: true }).catch(() => {});
        await writeFile(fullPath, prev.rawBytes).catch(() => {});
        restoredFiles += 1;
      }
    }

    this.baselines.set(sessionId, Promise.resolve(targetSnap));
    return { restoredFiles };
  }

  /**
   * @param {string} sessionId
   * @param {string} cwd
   * @param {number} seq
   * @param {{ touchedFiles?: string[], hadShellCalls?: boolean, hadWriteOrShellCalls?: boolean }} [options]
   */
  async capture(sessionId, cwd, seq, options: any = {}) {
    if (!sessionId || !cwd || !existsSync(cwd)) return undefined;
    try {
      const baselinePromise = this.baselines.get(sessionId);
      const [baseline, current] = await Promise.all([
        baselinePromise ? baselinePromise.catch(() => undefined) : Promise.resolve(undefined),
        this._snapshot(cwd),
      ]);
      if (!current) return undefined;

      // Advance the baseline for subsequent turns on the same session
      this.baselines.set(sessionId, Promise.resolve(current));

      if (options?.hadWriteOrShellCalls === false) {
        return undefined;
      }

      // The turn committed its work: compare both ends against the commit it started from, which is
      // what the baseline was taken against, so committed edits count as this turn's changes.
      const startCommit = await this._turnStartCommit(cwd, baseline, current);
      const turnView = startCommit ? ((await this._snapshot(cwd, startCommit)) ?? current) : current;

      const normPath = (p) =>
        String(p ?? '')
          .trim()
          .replace(/\\/g, '/')
          .replace(/^\.\//, '');
      const touchedList = Array.isArray(options?.touchedFiles)
        ? options.touchedFiles.map(normPath).filter(Boolean)
        : [];
      const strictTouchedOnly = touchedList.length > 0 && options?.hadShellCalls === false;
      const matchesTouched = (filePath) => {
        if (touchedList.length === 0) return false;
        const nf = normPath(filePath);
        return touchedList.some(
          (tf) => tf === nf || tf.endsWith(`/${nf}`) || nf.endsWith(`/${tf}`),
        );
      };

      const files = [];
      let totalAdded = 0;
      let totalDeleted = 0;

      for (const [filePath, curr] of turnView.entries()) {
        const prev = baseline?.get(filePath);
        const isTouched = matchesTouched(filePath);
        if (strictTouchedOnly && !isTouched) {
          continue;
        }

        if (baseline) {
          if (!prev) {
            // Newly modified or newly created in this turn
            const diff = this._pickDiffPreview(curr.diffLines, 6);
            totalAdded += curr.added;
            totalDeleted += curr.deleted;
            files.push({
              path: filePath,
              ...(curr.binary ? { binary: true } : { added: curr.added, deleted: curr.deleted }),
              ...(curr.isFile === false ? { removed: true } : {}),
              ...(diff ? { diff } : {}),
              _mtimeMs: curr.mtimeMs,
              _touched: isTouched ? 1 : 0,
            });
            continue;
          }

          // Check whether this file actually changed since the start of the turn
          const sameStats =
            curr.added === prev.added &&
            curr.deleted === prev.deleted &&
            curr.binary === prev.binary &&
            curr.size === prev.size &&
            curr.mtimeMs === prev.mtimeMs &&
            curr.diffLines.length === prev.diffLines.length;
          const sameDiff =
            sameStats &&
            curr.diffLines.every((line, idx) => line === prev.diffLines[idx]);

          if (sameDiff && !isTouched) {
            // Unchanged pre-existing dirty file from an earlier turn — skip!
            continue;
          }

          // Compute the multiset difference between `curr.diffLines` and `prev.diffLines`
          // so only the lines newly added/removed in this turn are surfaced.
          const prevCounts = new Map<any, any>();
          for (const line of prev.diffLines) {
            prevCounts.set(line, (prevCounts.get(line) ?? 0) + 1);
          }
          const deltaDiffLines = [];
          let newlyAddedPlus = 0;
          let newlyAddedMinus = 0;
          for (const line of curr.diffLines) {
            const c = prevCounts.get(line) ?? 0;
            if (c > 0) {
              prevCounts.set(line, c - 1);
            } else {
              deltaDiffLines.push(line);
              if (line.startsWith('+')) newlyAddedPlus += 1;
              else if (line.startsWith('-')) newlyAddedMinus += 1;
            }
          }

          let removedPrevPlus = 0;
          let removedPrevMinus = 0;
          for (const [line, rem] of prevCounts.entries()) {
            if (rem <= 0) continue;
            if (line.startsWith('+')) removedPrevPlus += rem;
            else if (line.startsWith('-')) removedPrevMinus += rem;
          }

          const turnAdded =
            newlyAddedPlus + removedPrevMinus ||
            Math.max(0, curr.added - prev.added) ||
            (isTouched ? curr.added : 0);
          const turnDeleted =
            newlyAddedMinus + removedPrevPlus ||
            Math.max(0, curr.deleted - prev.deleted) ||
            (isTouched ? curr.deleted : 0);

          if (turnAdded === 0 && turnDeleted === 0 && !curr.binary && !isTouched) {
            continue;
          }

          const previewSource = deltaDiffLines.length > 0 ? deltaDiffLines : curr.diffLines;
          const diff = this._pickDiffPreview(previewSource, 6);
          totalAdded += turnAdded;
          totalDeleted += turnDeleted;
          files.push({
            path: filePath,
            ...(curr.binary ? { binary: true } : { added: turnAdded, deleted: turnDeleted }),
            ...(curr.isFile === false ? { removed: true } : {}),
            ...(diff ? { diff } : {}),
            _mtimeMs: curr.mtimeMs,
            _touched: isTouched ? 1 : 0,
          });
          continue;
        }

        // No baseline exists yet (e.g. direct call without beginTurn):
        // If `touchedFiles` was supplied and non-empty, filter to touched files.
        if (touchedList.length > 0 && !isTouched) {
          continue;
        }
        const diff = this._pickDiffPreview(curr.diffLines, 6);
        totalAdded += curr.added;
        totalDeleted += curr.deleted;
        files.push({
          path: filePath,
          ...(curr.binary ? { binary: true } : { added: curr.added, deleted: curr.deleted }),
          ...(curr.isFile === false ? { removed: true } : {}),
          ...(diff ? { diff } : {}),
          _mtimeMs: curr.mtimeMs,
          _touched: isTouched ? 1 : 0,
        });
      }

      if (files.length === 0) return undefined;

      // Prioritize files explicitly touched by tools in this turn, then most recently modified files
      if (baseline || touchedList.length > 0) {
        files.sort((a, b) => {
          if ((b._touched || 0) !== (a._touched || 0)) return (b._touched || 0) - (a._touched || 0);
          if ((b._mtimeMs || 0) !== (a._mtimeMs || 0)) return (b._mtimeMs || 0) - (a._mtimeMs || 0);
          return 0;
        });
      }

      const cleanFiles = files.map(({ _mtimeMs, _touched, ...rest }: any) => rest);
      const summary = {
        files: cleanFiles,
        total: cleanFiles.length,
        added: totalAdded,
        deleted: totalDeleted,
      };
      this.records.set(this.key(sessionId, seq), summary);
      if (this.records.size > 128) {
        this.records.delete(this.records.keys().next().value);
      }
      return summary;
    } catch {
      return undefined;
    }
  }
}

/**
 * Unified Agent Presets / Modes Service (`agentPresets`).
 * Exposes both DeepSeek Harness presets (`standard`, `ptc`, `minimal`, `cordis`) and Cursor ACP
 * modes (`agent`, `plan`, `ask`).
 */
/** Default model per external engine when its driver is not available to ask. */
const OFFLINE_DEFAULT_MODEL: Record<string, (cfg: Record<string, any>) => { provider: string; model: string }> = {
  codex: () => ({ provider: 'openai', model: 'default' }),
  kiro: () => ({ provider: 'kiro', model: 'auto' }),
  qoder: () => ({ provider: 'qoder', model: 'auto' }),
  antigravity: () => ({ provider: 'antigravity', model: 'gemini-4-neon' }),
  paseo: (cfg) => ({
    provider: cfg.paseoDefaultProvider || 'paseo',
    model: cfg.paseoDefaultModel || 'default',
  }),
  claude: () => ({ provider: 'anthropic', model: 'default' }),
  cursor: (cfg) => ({ provider: 'cursor', model: cfg.cursorModel || 'auto' }),
};

/**
 * `/mode` presets per external engine: what to show when the driver has not reported its own modes
 * yet, and whether the first entry counts as default when none is marked.
 */
const ENGINE_MODE_PRESETS: Record<string, { fallback: any[]; firstIsDefault?: boolean }> = {
  kiro: {
    firstIsDefault: true,
    fallback: [
      {
        id: 'agent',
        name: 'Kiro Agent (Vibe) 模式',
        description: '全功能代码读写、终端执行与工具调用模式（遵循下方「工具审批策略」）',
        isDefault: true,
      },
      {
        id: 'plan',
        name: 'Kiro Plan 模式',
        description: '只读架构分析与分步实施方案设计模式（批准后移交默认 Agent 执行）',
      },
      {
        id: 'spec',
        name: 'Kiro Spec 模式',
        description: '需求规格驱动开发（Spec-driven Development）与结构化任务执行模式',
      },
    ],
  },
  codex: {
    fallback: [
      {
        id: 'read-only',
        name: 'Codex 只读',
        description: '只读查看代码与回答问题，不修改工作区',
      },
      {
        id: 'workspace-write',
        name: 'Codex 工作区可写',
        description: '允许修改当前工作区文件；终端与越界操作仍走飞书审批',
      },
      {
        id: 'agent',
        name: 'Codex Agent',
        description: '默认编码模式：改文件、跑命令，工具权限逐条回到飞书卡片',
        isDefault: true,
      },
      {
        id: 'agent-full-access',
        name: 'Codex 全权限',
        description: '沙箱全开。危险操作仍建议保留飞书审批',
      },
    ],
  },
  qoder: {
    // Qoder's permission modes are fixed by the CLI; the driver always reports them.
    fallback: [],
  },
  antigravity: {
    // Antigravity's modes are fixed by `agy acp`; the driver always reports them.
    fallback: [],
  },
  paseo: {
    // Paseo's modes come from the active provider snapshot.
    fallback: [],
  },
  claude: {
    fallback: [
      {
        id: 'agent',
        name: 'Claude Agent 模式',
        description: '全功能代码读写、终端命令与工具执行模式（权限放行遵循下方「工具审批策略」）',
        isDefault: true,
      },
      {
        id: 'plan',
        name: 'Claude Plan 模式',
        description: '只读架构分析与实施方案设计模式（不修改文件，计划批准后自动进入执行）',
      },
    ],
  },
  cursor: {
    firstIsDefault: true,
    fallback: [
      {
        id: 'agent',
        name: 'Cursor Agent 模式',
        description: 'Cursor 全功能代码读写、终端执行与工具调用模式',
        isDefault: true,
      },
      {
        id: 'plan',
        name: 'Cursor Plan 模式',
        description: 'Cursor 架构规划与实施方案设计模式（只读分析）',
      },
      {
        id: 'ask',
        name: 'Cursor Ask 模式',
        description: 'Cursor 代码问答与检索解释模式（不修改文件）',
      },
    ],
  },
};

class StandaloneAgentPresets {
  [key: string]: any;
  /**
   * @param {() => any} getEngineHub
   */
  constructor(getEngineHub) {
    this.getEngineHub = getEngineHub;
  }

  async remoteExportList(options) {
    const engine = options?.engine ?? (options?.sessionId ? engineOfSession(options.sessionId) : 'dsh');
    const presetSpec = ENGINE_MODE_PRESETS[engine];
    if (presetSpec) {
      const driver = this.getEngineHub?.()?.engines?.get?.(engine);
      const sessionCwd = options?.sessionId ? driver?.sessions?.get?.(options.sessionId)?.cwd : undefined;
      const catalog = driver?.modeCatalog?.(options?.cwd || sessionCwd);
      const reported = Array.isArray(catalog) ? catalog : Array.isArray(catalog?.presets) ? catalog.presets : [];
      const modes = reported.length > 0 ? reported : presetSpec.fallback;
      return {
        presets: presetSpec.firstIsDefault
          ? modes.map((m: any, idx: number) => ({ ...m, isDefault: m.isDefault ?? idx === 0 }))
          : modes,
      };
    }
    return {
      presets: [
        { id: 'standard', isDefault: true },
        { id: 'ptc' },
        { id: 'minimal' },
        { id: 'cordis' },
      ],
    };
  }

  async select(agent, presetId) {
    const sessionId = typeof agent === 'string' ? agent : (agent?.sessionId ?? agent?.id);
    const hub = this.getEngineHub?.();
    if (!hub || !sessionId) return;
    const owner = engineOfSession(sessionId);
    if (owner !== 'dsh') {
      const mode = owner === 'cursor' ? normalizeCursorMode(presetId) : presetId;
      await hub.engines?.get?.(owner)?.selectMode?.(sessionId, mode);
      return;
    }
    const rec = hub.dsh.sessions.get(sessionId);
    if (rec) {
      rec.presetId = presetId;
      await hub.dsh.persist();
    }
  }
}

/**
 * Local Skill Scanner (`sessionSkillCatalog`).
 * Scans `~/.cursor/skills-cursor`, `~/.claude/skills`, `~/.codex/skills`, `~/.dsh/skills`, and
 * workspace `.cursor/skills` for `SKILL.md` files.
 */
class StandaloneSkillCatalog {
  [key: string]: any;
  /**
   * @param {() => any} getEngineHub
   * @param {NodeJS.ProcessEnv} [env]
   * @param {any} [workspaceRegistry]
   */
  constructor(getEngineHub, env = process.env, workspaceRegistry?: any) {
    this.getEngineHub = getEngineHub;
    this.env = env;
    this.workspaceRegistry = workspaceRegistry;
  }

  parseSkillFile(skillMdPath, fallbackName) {
    try {
      const content = readFileSync(skillMdPath, 'utf8');
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
      let name = fallbackName;
      let description = '';
      if (fm) {
        const nameMatch = /^name:\s*(.+)$/m.exec(fm[1]);
        const descMatch = /^description:\s*(.+)$/m.exec(fm[1]);
        if (nameMatch) name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
        if (descMatch) description = descMatch[1].trim().replace(/^['"]|['"]$/g, '');
      }
      if (!description) {
        const bodyLine = content
          .replace(/^---[\s\S]*?---/, '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l && !l.startsWith('#'));
        if (bodyLine) description = bodyLine.slice(0, 140);
      }
      return { name, description, path: skillMdPath };
    } catch {
      return undefined;
    }
  }

  scanDirectory(rootDir, seen) {
    if (!rootDir || !existsSync(rootDir)) return [];
    const results = [];
    try {
      for (const entry of readdirSync(rootDir)) {
        if (entry.startsWith('.')) continue;
        const fullDir = join(rootDir, entry);
        let st;
        try {
          st = statSync(fullDir);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;
        const skillMd = join(fullDir, 'SKILL.md');
        if (!existsSync(skillMd)) continue;
        const parsed = this.parseSkillFile(skillMd, entry);
        const key = parsed?.name ? String(parsed.name).trim().toLowerCase() : '';
        if (parsed && key && !seen.has(key)) {
          seen.add(key);
          results.push(parsed);
        }
      }
    } catch {
      // Ignore unreadable directories
    }
    return results;
  }

  /**
   * @param {{ sessionId?: string }} [options]
   */
  async list({ sessionId }: any = {}) {
    const home = this.env?.HOME?.trim() || this.env?.USERPROFILE?.trim() || homedir();
    const hub = this.getEngineHub?.();
    const rec = sessionId ? hub?.driverForSession?.(sessionId)?.sessions?.get(sessionId) : undefined;
    const cwd = rec?.cwd || process.cwd();
    const engine = sessionId ? engineOfSession(sessionId) : 'dsh';

    // Workspace-scoped skills take priority over global skills; within each tier, prefer the active
    // engine's skill directory first. Deliberately excludes `~/.cursor/skills-cursor` (Cursor IDE's
    // internal CLI/system commands like statusline/update-cli-config/origin).
    const skillOrder = engineSkillOrder(engine);
    const skillDir = (root, name) =>
      name === 'antigravity'
        ? join(root, '.gemini', 'antigravity', 'skills')
        : join(root, name === 'codex' ? '.codex' : `.${name}`, 'skills');
    const workspaceDirs = skillOrder.map((name) => skillDir(cwd, name));
    const otherWorkspaceDirs: string[] = [];
    try {
      for (const ws of this.workspaceRegistry?.workspaces?.values?.() ?? []) {
        if (ws?.path && ws.path !== cwd) {
          for (const name of skillOrder) {
            otherWorkspaceDirs.push(skillDir(ws.path, name));
          }
        }
      }
    } catch {}
    const globalDirs = skillOrder.map((name) => skillDir(home, name));
    const dshOfficeSkillsDir =
      engine === 'dsh'
        ? resolveDshOfficeRuntime({ bin: hub?.getConfig?.()?.dshBin || this.env?.DSH_BIN, env: this.env })?.assetRoot
        : undefined;
    const dirs = [
      ...workspaceDirs,
      ...otherWorkspaceDirs,
      ...globalDirs,
      ...(dshOfficeSkillsDir ? [dshOfficeSkillsDir] : []),
    ];
    const seen = new Set<any>();
    const skills = [];
    for (const dir of dirs) {
      skills.push(...this.scanDirectory(dir, seen));
    }
    return { skills };
  }
}

/**
 * Create the complete suite of standalone Gateway Host services.
 */
export function createGatewayHostServices({ getEngineHub, getConfig, env = process.env }: any) {
  const workspaceRegistry = new StandaloneWorkspaceRegistry({
    env,
    defaultWorkspace: getConfig?.()?.defaultWorkspace,
  });
  const workspaceChanges = new StandaloneWorkspaceChanges();
  const agentPresets = new StandaloneAgentPresets(getEngineHub);
  const sessionSkillCatalog = new StandaloneSkillCatalog(getEngineHub, env, workspaceRegistry);

  const standaloneController = {
    isStandalone: true,
  };
  const standaloneQuery = {
    isStandalone: true,
  };
  const standaloneGoals = {
    isStandalone: true,
  };

  const compaction = {
    async compactNow(agent, signal) {
      const sessionId =
        typeof agent === 'string' ? agent : (agent?.sessionId ?? agent?.id ?? agent?.session?.id);
      if (!sessionId) return null;
      const hub = getEngineHub?.();
      if (typeof hub?.compactSession === 'function') {
        return hub.compactSession(sessionId, signal);
      }
      const ownerEngine = hub?.driverForSession?.(sessionId) ?? hub?.dsh;
      const rec = ownerEngine?.sessions?.get(sessionId);
      if (!rec) return null;
      const previousTokens = Number(rec.contextUsedTokens || 4096);
      const foldedCount = Math.max(1, Array.isArray(rec.events) ? rec.events.length : 1);
      rec.events = [];
      rec.contextUsedTokens = Math.floor(previousTokens * 0.35);
      rec.compactedAt = Date.now();
      await ownerEngine?.persist?.();
      return {
        shadowedSeqs: Array.from({ length: foldedCount }, (_, i) => i + 1),
        shadowedTokenCount: Math.max(512, previousTokens - rec.contextUsedTokens),
      };
    },
  };

  const agentDefaultModel = {
    currentSelection(options) {
      const cfg = getConfig?.() ?? {};
      const engine =
        typeof options === 'string'
          ? options
          : (options?.engine ??
            (options?.sessionId ? engineOfSession(options.sessionId) : (cfg.defaultEngine || 'dsh')));
      if (engine !== 'dsh') {
        const selection = getEngineHub?.()?.engines?.get?.(engine)?.defaultModelSelection?.();
        if (selection) return selection;
        // No live driver yet (early boot, tests): the same answer the driver gives before discovery.
        const offline = OFFLINE_DEFAULT_MODEL[engine]?.(cfg);
        if (offline) return offline;
      }
      const dshDefault = getEngineHub?.()?.dsh?.defaultModel?.();
      if (dshDefault?.provider && dshDefault?.model) {
        return dshDefault;
      }
      return { provider: 'deepseek', model: 'deepseek-chat' };
    },
  };

  const agents = {
    get(sessionId) {
      if (!sessionId) return undefined;
      return { id: sessionId, sessionId };
    },
  };

  return {
    sessionController: standaloneController,
    sessionQuery: standaloneQuery,
    goals: standaloneGoals,
    workspaceRegistry,
    workspaceChanges,
    agentPresets,
    sessionSkillCatalog,
    compaction,
    agentDefaultModel,
    agents,
  };
}
