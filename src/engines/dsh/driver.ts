/**
 * DeepSeek Harness (`dsh`) ACP Engine Driver (`src/engines/dsh.js`).
 *
 * Dual-mode architecture:
 * 1. Standalone Multi-Agent Gateway mode: spawns the local DeepSeek Harness CLI in standard ACP
 *    mode (`dsh --profile acp --patch ~/.dsh/profiles/desktop/cordis.patch.yml`), automatically
 *    inheriting the user's configured models and credentials from `~/.dsh`, and streaming events
 *    over ACP JSON-RPC 2.0.
 * 2. Embedded/Test Host mode: when `hostCtx` already provides a non-standalone `sessionController`,
 *    delegates directly to the Host controller for 100% compatibility with existing host & test suites.
 *
 * @module src/engines/dsh
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeAtomically } from '../../shared/atomic-write.js';
import { isPlaceholderTitle, sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { resolveDefaultWorkspacePath } from '../../shared/store.js';
import { AcpClient } from '../acp/client.js';
import { AcpSessionEngine, HISTORY_RESCAN_MS, type SessionEngineSpec, type SteerOutcome } from '../acp/session-engine.js';
import './acp-ext.js';
import { clampExpensiveDefaultEffort, isExpensiveEffort, resolveKnownModelContextWindow } from '../shared/models.js';
import { probeDshAgent, resolveDshOfficeRuntime, resolveDshPatchPath, resolveDshProfilePatches } from './probe.js';

import { dshDesktopMuxMethods } from './desktop-mux.js';
import { dshStreamMethods } from './stream.js';
import { dshTurnMethods } from './turn.js';
import {
  DSH_EFFORT_LABELS,
  DSH_HITL_BRIDGE_PATCH_YAML,
  parseDshPatchModels,
  renderDshModelsPatch,
  resolveDshProjectMcpServers,
  sanitizeDshDesktopPatchForAcp,
  scanDshModelProfiles,
} from './patch.js';

const DSH_SPEC: SessionEngineSpec = {
  id: 'dsh',
  prefix: '',
  label: 'DSH',
  stateFile: 'dsh-acp-sessions.json',
  plansDir: 'dsh-plans',
  maxLiveConfigKey: 'dshMaxLiveSessions',
  defaultContextSize: 200_000,
  defaultMode: 'agent',
};

/**
 * DSH serves sessions through the native host, the Desktop mux, or one shared `dsh acp` process
 * (`this.acp`), so the per-session client topology of `AcpSessionEngine` is overridden below.
 */
export class DshEngine extends AcpSessionEngine {
  get spec() {
    return DSH_SPEC;
  }

  canNativeSteer(): boolean {
    return true;
  }

  async trySteer(record: any, entry: any, running: any): Promise<SteerOutcome> {
    const sessionId = running.acpSessionId || record.acpSessionId || record.sessionId;
    if (!this.acp?.isAlive() || !this.acp.dshSteer || !sessionId || String(sessionId).startsWith('dsh-')) {
      return 'declined';
    }
    try {
      const result = await this.acp.dshSteer({ sessionId, text: entry.promptText || entry.text });
      if (result?.steered === true) return 'joined';
      if (result?.steered === false) return 'declined';
    } catch (error: any) {
      this.log?.warn?.('DSH steer delivery unconfirmed', { sessionId, error: String(error?.message ?? error) });
    }
    return 'unconfirmed';
  }

  /**
   * @param {object} options
   * @param {any} options.hostCtx
   * @param {{ info?: Function, warn?: Function, debug?: Function, error?: Function }} [options.log]
   * @param {() => Record<string, any>} [options.getConfig]
   * @param {(payload: Record<string, any>) => void} [options.emitStream]
   * @param {(session: Record<string, any>, event: Record<string, any>) => void} [options.emitSessionEvent]
   * @param {(session: Record<string, any>) => void} [options.emitSessionCreated]
   * @param {(request: Record<string, any>) => Promise<string>} [options.requestApproval]
   * @param {(request: Record<string, any>) => Promise<any>} [options.requestQuestion]
   * @param {(workspaceId: string | undefined) => Promise<string | undefined>} [options.resolveWorkspacePath]
   * @param {(sessionId: string, cwd: string) => any} [options.beginWorkspaceTurn]
   * @param {(sessionId: string, cwd: string, seq: number, options?: { touchedFiles?: string[], hadShellCalls?: boolean, hadWriteOrShellCalls?: boolean }) => Promise<any>} [options.captureWorkspaceChanges]
   * @param {NodeJS.ProcessEnv} [options.env]
   */
  constructor(options: any = {}) {
    super(options);
    this.hostCtx = options.hostCtx;
    this.emitSessionCreated = options.emitSessionCreated;
    this.modelProfiles = [];
    this.modelProfileById = new Map<string, any>();
    this._modelsPatchFile = null;
    this._modelsPatchContent = '';
    this.discoveredModels = this.readPatchModels();
    this.acp = null;
    this.acpIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();

    this.desktopAuthority = this.env.DSH_DESKTOP_AUTHORITY || '127.0.0.1:19387';
    this.desktopWs = null;
    this.desktopMuxConnected = false;
    this.desktopClientId = null;
    this.desktopReconnectTimer = null;
    this.disposed = false;
    this.feishuCreatedSessions = new Set<any>();
    this.knownDesktopSessions = new Set<any>();
    this.followedDesktopSessions = new Map<any, any>();

    if (!this.hasNativeHost() && this.readDesktopAuthCookie()) {
      const bootTimer = setTimeout(() => {
        if (!this.disposed) this.startDesktopMux();
      }, 50);
      bootTimer.unref?.();
    }
  }

  /**
   * Re-read every profile's patch and keep each configuration's models together.
   *
   * `desktop` is not enough: on Linux the models usually live in the `web` profile, and a custom
   * `DSH_HOME` can add any other name. The model picker groups by `profileId`, so the gateway can
   * show one tab per configuration and switch between them without restarting the shared process.
   */
  readPatchModels() {
    const scan = scanDshModelProfiles(this.env);
    this.modelProfiles = scan.profiles.filter((profile) => profile.models.length > 0);
    this.modelProfileById = new Map<string, any>(
      scan.profiles.flatMap((profile) => profile.models.map((model: any) => [model.id, profile])),
    );
    const models = scan.profiles.flatMap((profile) => profile.models);
    return models.length > 0 ? models : parseDshPatchModels(this.env);
  }

  /**
   * Compute a fast mtime signature across every model-bearing patch layer plus `.credentials.yaml`
   * so a model or default-model change in any profile is picked up immediately.
   */
  getPatchFilesSignature(): string {
    const home = this.env.HOME?.trim() || this.env.USERPROFILE?.trim() || homedir();
    const dshHome = this.env.DSH_HOME?.trim() || join(home, '.dsh');
    const parts: string[] = [];
    try {
      const credFile = join(dshHome, '.credentials.yaml');
      parts.push(existsSync(credFile) ? String(statSync(credFile).mtimeMs) : '0');
    } catch {
      parts.push('0');
    }
    for (const source of resolveDshProfilePatches(this.env)) {
      try {
        parts.push(`${source.id}:${existsSync(source.path) ? statSync(source.path).mtimeMs : 0}`);
      } catch {
        parts.push(`${source.id}:0`);
      }
    }
    return parts.join('|');
  }

  /**
   * Re-parse `cordis.patch.yml` and `.credentials.yaml` whenever their mtime changes on disk.
   */
  refreshPatchModelsIfChanged(): boolean {
    const prevSig = this._patchSignature;
    const sig = this.getPatchFilesSignature();
    if (prevSig === sig) return false;
    this._patchSignature = sig;
    this._cachedDefaultModel = undefined;
    this._cachedDefaultModelAt = 0;
    this._desktopCatalogCache = undefined;
    this._desktopCatalogCacheAt = 0;
    const freshPatchModels = this.readPatchModels();
    if (freshPatchModels.length > 0) {
      const prevById = new Map<any, any>((this.discoveredModels ?? []).map((m: any) => [m.id, m]));
      const combined: any[] = [];
      const seen = new Set<string>();
      for (const pm of freshPatchModels) {
        const prev = prevById.get(pm.id);
        combined.push({
          ...(prev ?? {}),
          ...pm,
          reasoning: pm.reasoning ?? prev?.reasoning,
          contextWindow: pm.contextWindow ?? prev?.contextWindow,
        });
        seen.add(pm.id);
      }
      for (const [id, prev] of prevById.entries()) {
        if (!seen.has(id)) combined.push(prev);
      }
      this.discoveredModels = combined;
    }
    // A rewrite of `cordis.patch.yml` refreshes the catalog and the default for sessions that
    // have never chosen a model. It does not clear a session's own selection: doing that made
    // every conversation fall back to the same default the next time the patch file was touched.
    return true;
  }

  /**
   * Sync a single session's model selection, title, and token usage from DSH's on-disk projection
   * cache (`~/.dsh/storages/session_projcache/sessions/<sessionId>.json`) if the file was updated
   * by the DSH client after our last read.
   */
  syncSessionFromProjCache(sessionId: string): void {
    if (!sessionId) return;
    const record = this.sessions.get(sessionId);
    if (!record) return;
    try {
      const home = this.env.HOME?.trim() || this.env.USERPROFILE?.trim() || homedir();
      const dshHome = this.env.DSH_HOME?.trim() || join(home, '.dsh');
      const rawAcpSid = record.acpSessionId ? String(record.acpSessionId) : '';
      const stripped = String(rawAcpSid || sessionId).replace(/^session-/, '');
      const candidates = [
        ...new Set(
          [sessionId, rawAcpSid, `session-${stripped}`, stripped].filter(
            (cid) => Boolean(cid) && !String(cid).startsWith('dsh-'),
          ),
        ),
      ];
      let fullPath = '';
      for (const cid of candidates) {
        const p = join(dshHome, 'storages', 'session_projcache', 'sessions', `${cid}.json`);
        if (existsSync(p)) {
          fullPath = p;
          break;
        }
      }
      if (!fullPath) return;
      const st = statSync(fullPath);
      if (record._projMtimeMs && st.mtimeMs <= record._projMtimeMs) return;
      record._projMtimeMs = st.mtimeMs;
      const data = JSON.parse(readFileSync(fullPath, 'utf8'));
      const recData = data?.record ?? data;
      const rows = recData?.rows ?? data?.rows;
      if (rows?.subagent?.val?.identity || recData?.identity?.origin === 'subagent' || recData?.identity?.parentSession) {
        record.isSubagent = true;
      }
      const rawTitle = rows?.title?.val;
      const projTitle = sanitizeModelSessionTitle(
        typeof rawTitle === 'string' ? rawTitle : rawTitle?.title,
      );
      if (projTitle && !record.pinned && (isPlaceholderTitle(record.title) || record.title !== projTitle)) {
        record.title = projTitle;
      } else if (record.title && !record.pinned) {
        const cleaned = sanitizeModelSessionTitle(record.title);
        if (cleaned) record.title = cleaned;
      }
      const ms = rows?.modelSelection?.val;
      const sel = ms?.pending ?? ms?.next ?? ms?.lastUsed;
      if (sel?.provider && sel?.model) {
        // Apply the client's model selection if the file on disk was modified more recently than any
        // manual model selection performed inside Feishu.
        if (!record._feishuModelSelectedAt || st.mtimeMs >= record._feishuModelSelectedAt) {
          record.provider = sel.provider;
          record.model = sel.model;
          if (sel.reasoningEffort) {
            record.reasoningEffort = sel.reasoningEffort;
          }
          record._hasExplicitModel = true;
        }
      }
      const pressure = rows?.contextPressure?.val;
      const usedTokens =
        Number(pressure?.projectedTokens ?? pressure?.surfaceTokens ?? pressure?.pressureTokens) ||
        Number(rows?.tokenUsage?.val?.totals?.uncachedInputTokens) ||
        0;
      if (usedTokens > (record.contextUsedTokens ?? 0)) {
        record.contextUsedTokens = usedTokens;
      }
      if (Number(pressure?.contextWindow) > 0) {
        record.contextSize = Number(pressure.contextWindow);
      }
    } catch {
      // Ignore unreadable projection cache
    }
  }

  /**
   * Whether the Host context provides its own native (non-standalone) `sessionController`.
   */
  hasNativeHost() {
    const ctrl = this.hostCtx?.get?.('sessionController');
    return Boolean(ctrl && !ctrl.isStandalone);
  }

  get controller() {
    return this.hostCtx?.get?.('sessionController');
  }

  get query() {
    return this.hostCtx?.get?.('sessionQuery');
  }

  // Shared-process client topology (see `AcpSessionEngine.acquireClient`).

  buildClient(_publicId: string, _cwd: string): AcpClient {
    return this.getAcpClient();
  }

  acquireClient(_record: any, _cwd: string): AcpClient {
    return this.getAcpClient();
  }

  clientFor(_sessionId: string): AcpClient | undefined {
    return this.acp ?? undefined;
  }

  touchClient(_sessionId: string): void {}

  /**
   * `/btw` runs on the shared ACP process in a session of its own; this engine has no fork, so the
   * side session is told the last few exchanges (see `AcpSessionEngine.sideQuestion`).
   */
  async sideQuestionClient(_record: any): Promise<{ client: AcpClient; rawId?: string }> {
    const client = this.getAcpClient();
    await client.ensureReady();
    return { client };
  }

  adapterIdOf(record: any): string | undefined {
    return record?.acpSessionId;
  }

  /** Idle ACP sessions are released by `acpIdleTimers`; the shared process is never swept. */
  async closeLive(_sessionId: string): Promise<void> {}

  async sweepIdle(): Promise<void> {}

  launchBlocker(_sessionId?: string): any {
    return undefined;
  }

  formatSetup(_status: any): string {
    return '';
  }

  /** Unused: DSH sessions come from the native host, the Desktop mux and its own state file. */
  scanHistory(_now: number): any[] {
    return [];
  }

  isProcessAlive() {
    return Boolean(this.hasNativeHost() || this.desktopMuxConnected || this.acp?.isAlive());
  }

  async ensureLoaded() {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = JSON.parse(await readFile(this.file, 'utf8'));
        if (raw && typeof raw.sessions === 'object') {
          for (const [id, record] of Object.entries((raw.sessions) as Record<string, any>)) {
            if (id && record && typeof record === 'object') {
              const rec: any = /** @type {Record<string, any>} */ (record);
              rec.acpInitialized = false;
              rec.acpBootId = 0;
              // The Desktop inbox mirror is live process state, not session history. Persisting it
              // would resurrect a message that was already consumed as a phantom queue row.
              delete rec.desktopInboxNextTurn;
              if (typeof rec.model === 'string' && rec.model.trim().startsWith('[')) {
                try {
                  const parsed = JSON.parse(rec.model);
                  if (Array.isArray(parsed) && parsed.length >= 2) {
                    rec.provider = String(parsed[0]);
                    rec.model = String(parsed[1]);
                  }
                } catch {
                  // Keep original
                }
              }
              if (typeof rec.title === 'string' && !rec.pinned) {
                const cleanedTitle = sanitizeModelSessionTitle(rec.title);
                if (cleanedTitle) rec.title = cleanedTitle;
                else if (isPlaceholderTitle(rec.title)) rec.title = '新对话';
              }
              delete rec.bgTasks;
              this.sessions.set(id, rec);
            }
          }
        }
        const patchModels = this.readPatchModels();
        this._patchSignature = this.getPatchFilesSignature();
        if (raw?.preferredSelection && typeof raw.preferredSelection === 'object') {
          this.preferredSelection = raw.preferredSelection;
        }
        if (Array.isArray(raw?.models) && raw.models.length > 0) {
          const patchById = new Map<any, any>(
            patchModels.map((m) => /** @type {const} */ ([m.id, m])),
          );
          const mergedFromRaw = raw.models.map((m) => {
            const patchModel = patchById.get(m.id);
            const hasFakeLegacyEfforts =
              Array.isArray(m.reasoning?.efforts) &&
              m.reasoning.efforts.length === 4 &&
              m.reasoning.efforts[0]?.id === 'low' &&
              m.reasoning.efforts[1]?.id === 'medium' &&
              m.reasoning.efforts[2]?.id === 'high' &&
              m.reasoning.efforts[3]?.id === 'xhigh' &&
              !patchModel?.reasoning;
            const reasoning = hasFakeLegacyEfforts ? patchModel?.reasoning : (m.reasoning ?? patchModel?.reasoning);
            const contextWindow = resolveKnownModelContextWindow(
              m.model || m.id,
              m.contextWindow ?? patchModel?.contextWindow,
            );
            const entry = { ...m, ...(patchModel ? { name: patchModel.name || m.name } : {}) };
            if (reasoning) {
              entry.reasoning = reasoning;
            } else {
              delete entry.reasoning;
            }
            if (contextWindow) {
              entry.contextWindow = contextWindow;
            }
            return entry;
          });
          // Ensure any newly added models in `cordis.patch.yml` appear first and are never lost
          const rawById = new Map<any, any>(mergedFromRaw.map((m: any) => [m.id, m]));
          const combined: any[] = [];
          const seenIds = new Set<string>();
          for (const pm of patchModels) {
            const prev = rawById.get(pm.id);
            combined.push(prev ? { ...prev, ...pm, reasoning: pm.reasoning ?? prev.reasoning, contextWindow: pm.contextWindow ?? prev.contextWindow } : pm);
            seenIds.add(pm.id);
          }
          for (const rm of mergedFromRaw) {
            if (!seenIds.has(rm.id)) {
              combined.push(rm);
              seenIds.add(rm.id);
            }
          }
          this.discoveredModels = combined;
        } else if (patchModels.length > 0) {
          this.discoveredModels = patchModels;
        }
      } catch {
        // Fresh state
      }

      this.importHistory();
      this.loaded = true;
    })();
    return this.loadPromise;
  }

  /** Refresh the Desktop's local projection cache without opening an adapter. */
  importHistory(refresh = false) {
    const now = Date.now();
    if (!refresh && this.historyScannedAt && now - this.historyScannedAt < HISTORY_RESCAN_MS) return;
    this.historyScannedAt = now;
    try {
      const home = this.env.HOME?.trim() || this.env.USERPROFILE?.trim() || homedir();
      const dshHome = this.env.DSH_HOME?.trim() || join(home, '.dsh');
      const projCacheDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      const archivedSet = this.readNativeArchivedSet();
      if (!this.loaded) {
        for (const [sid, rec] of this.sessions.entries()) {
          if (archivedSet.has(sid)) rec.archived = true;
        }
      }
      if (existsSync(projCacheDir)) {
        const def = this.defaultModel();
        const byAcpId = new Map<string, any>();
        for (const session of this.sessions.values()) {
          if (typeof session.acpSessionId !== 'string') continue;
          const id = session.acpSessionId.replace(/^session-/, '');
          if (!byAcpId.has(id)) byAcpId.set(id, session);
        }
        for (const entry of readdirSync(projCacheDir)) {
          if (!entry.endsWith('.json')) continue;
          const sid = entry.slice(0, -5);
          if (!sid) continue;
          try {
            const fullPath = join(projCacheDir, entry);
            const projStat = statSync(fullPath);
            const strippedSid = sid.replace(/^session-/, '');
            const existing =
              this.sessions.get(sid) ??
              this.sessions.get(`session-${strippedSid}`) ??
              this.sessions.get(strippedSid) ??
              byAcpId.get(strippedSid);
            if (existing && (this.activeTurns.has(existing.sessionId) || projStat.mtimeMs <= (existing._projMtimeMs || 0))) {
              continue;
            }
            const data = JSON.parse(readFileSync(fullPath, 'utf8'));
            const recData = data?.record ?? data;
            const cwd = recData?.identity?.cwd ?? data?.cwd;
            if (!cwd || typeof cwd !== 'string') continue;
            const rows = recData?.rows ?? data?.rows;
            const isSubagent = Boolean(
              rows?.subagent?.val?.identity ||
                recData?.identity?.origin === 'subagent' ||
                recData?.identity?.parentSession ||
                recData?.identity?.parentSessionId,
            );
            const rawTitle = rows?.title?.val;
            const projTitle = sanitizeModelSessionTitle(
              typeof rawTitle === 'string' ? rawTitle : rawTitle?.title,
            );
            const lastPromptAt = rows?.sessionListMetadata?.val?.lastPromptAt;
            const createdAtRaw = recData?.identity?.createdAt;
            const parseTs = (v) =>
              typeof v === 'number' && Number.isFinite(v) ? v : v ? Date.parse(String(v)) : NaN;
            const updatedAt = parseTs(lastPromptAt) || parseTs(createdAtRaw) || Date.now();
            const ms = rows?.modelSelection?.val;
            const sel = ms?.pending ?? ms?.next ?? ms?.lastUsed;
            const pressure = rows?.contextPressure?.val;
            const usedTokens =
              Number(pressure?.projectedTokens ?? pressure?.surfaceTokens ?? pressure?.pressureTokens) ||
              Number(rows?.tokenUsage?.val?.totals?.uncachedInputTokens) ||
              0;
            const contextWindow = Number(pressure?.contextWindow) || 128_000;
            const turnCount =
              Number(rows?.turnBoundary?.val?.lastTurn) ||
              Number(rows?.titleInput?.val?.count) ||
              Number(rows?.contextUsage?.val?.messageCount) ||
              0;
            const isBlank =
              typeof rows?.sessionListMetadata?.val?.blank === 'boolean'
                ? rows.sessionListMetadata.val.blank
                : turnCount === 0 && !projTitle;
            const messageCount = turnCount > 0 ? turnCount : isBlank ? 0 : 1;

            const rawGoal = rows?.goal?.val?.current;
            const cachedProjGoal =
              rawGoal && typeof rawGoal === 'object' && rawGoal.goal
                ? { goal: rawGoal.goal, roundsStarted: Number(rawGoal.roundsStarted) || 0 }
                : null;

            if (existing) {
              if (isSubagent) existing.isSubagent = true;
              existing._projMtimeMs = projStat.mtimeMs;
              if (!existing.desktopSessionId) existing.desktopSessionId = sid;
              if (!existing.cwd) existing.cwd = cwd;
              if (projTitle && !existing.pinned && (isPlaceholderTitle(existing.title) || existing.title !== projTitle)) {
                existing.title = projTitle;
              }
              if (updatedAt > (existing.updatedAt || 0)) existing.updatedAt = updatedAt;
              if (!existing._feishuModelSelectedAt || projStat.mtimeMs >= existing._feishuModelSelectedAt) {
                if (sel?.provider) existing.provider = sel.provider;
                if (sel?.model) {
                  existing.model = sel.model;
                  existing._hasExplicitModel = true;
                }
                if (sel?.reasoningEffort) existing.reasoningEffort = sel.reasoningEffort;
              }
              if (messageCount > (existing.messageCount ?? 0)) existing.messageCount = messageCount;
              if (usedTokens > (existing.contextUsedTokens ?? 0)) existing.contextUsedTokens = usedTokens;
              if (Number(pressure?.contextWindow) > 0) existing.contextSize = contextWindow;
              if (cachedProjGoal && existing.desktopGoal === undefined) existing.desktopGoal = cachedProjGoal;
              existing.blank = (existing.messageCount ?? 0) === 0 && isBlank;
              continue;
            }

            if (isSubagent) continue;

            this.sessions.set(sid, {
              sessionId: sid,
              desktopSessionId: sid,
              acpSessionId: sid,
              cwd,
              title: projTitle || '新对话',
              external: true,
              createdAt: parseTs(createdAtRaw) || updatedAt,
              updatedAt,
              archived: archivedSet.has(sid),
              provider: sel?.provider || def.provider,
              model: sel?.model || def.model,
              _hasExplicitModel: Boolean(sel?.provider && sel?.model),
              _projMtimeMs: projStat.mtimeMs,
              ...(sel?.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
              ...(cachedProjGoal ? { desktopGoal: cachedProjGoal } : {}),
              presetId: rows?.agentPreset?.val || 'standard',
              messageCount,
              contextUsedTokens: usedTokens,
              contextSize: contextWindow,
              blank: isBlank,
            });
          } catch {
            // Skip unreadable session cache entry
          }
        }
      }
    } catch {
      // Ignore native projection cache errors
    }
  }

  async persist() {
    const snapshot = Object.fromEntries(
      [...this.sessions.entries()].map(([id, record]) => {
        const copy = { ...(record as Record<string, any>) };
        delete copy.desktopInboxNextTurn;
        // Process state: see `shared/bg-tasks.ts`. A JSON'd Map is `{}` and breaks the next load.
        delete copy.bgTasks;
        return [id, copy];
      }),
    );
    const next = this.saveChain.then(() =>
      writeAtomically(
        this.file,
        `${JSON.stringify(
          {
            version: 1,
            models: this.discoveredModels,
            ...(this.preferredSelection ? { preferredSelection: this.preferredSelection } : {}),
            sessions: snapshot,
          },
          null,
          2,
        )}\n`,
        this.token,
      ),
    );
    this.saveChain = next.catch(() => {});
    await this.saveChain;
  }

  /**
   * The model a brand-new conversation runs on.
   *
   * Order: the last configuration the user picked in Feishu (`preferredSelection`), then the first
   * profile that declares `agent-default-model`, then the first catalog entry. The preference is
   * what makes a new conversation or a new group keep the configuration the user chose instead of
   * falling back to whichever profile happens to be the default.
   */
  defaultModel() {
    this.refreshPatchModelsIfChanged();
    const now = Date.now();
    if (this._cachedDefaultModel && now - (this._cachedDefaultModelAt || 0) < 30_000) {
      return this._cachedDefaultModel;
    }
    const preferred = this.usablePreferredSelection();
    if (preferred?.provider && preferred?.model) {
      this._cachedDefaultModel = {
        provider: preferred.provider,
        model: preferred.model,
        ...(preferred.reasoningEffort ? { reasoningEffort: preferred.reasoningEffort } : {}),
      };
      this._cachedDefaultModelAt = now;
      return this._cachedDefaultModel;
    }
    const profileDefault = this.modelProfiles?.find((profile: any) => profile.defaultModel)?.defaultModel;
    if (profileDefault?.provider && profileDefault?.model) {
      this._cachedDefaultModel = { provider: profileDefault.provider, model: profileDefault.model };
      this._cachedDefaultModelAt = now;
      return this._cachedDefaultModel;
    }
    const firstDiscovered = this.discoveredModels?.[0];
    if (firstDiscovered?.provider && firstDiscovered?.model) {
      this._cachedDefaultModel = { provider: firstDiscovered.provider, model: firstDiscovered.model };
      this._cachedDefaultModelAt = now;
      return this._cachedDefaultModel;
    }
    this._cachedDefaultModel = { provider: 'deepseek-official', model: 'deepseek-flash' };
    this._cachedDefaultModelAt = now;
    return this._cachedDefaultModel;
  }

  /** The remembered pick, unless its provider/model no longer exists in any configuration. */
  usablePreferredSelection(): Record<string, any> | undefined {
    const pref = this.preferredSelection;
    if (!pref?.provider || !pref?.model) return undefined;
    if (this.discoveredModels.length === 0) return pref;
    return this.discoveredModels.some((m: any) => m.provider === pref.provider && m.model === pref.model)
      ? pref
      : undefined;
  }

  effectivePermissionMode(): 'danger-full-access' | 'workspace-write' {
    return (this.getConfig?.()?.approvalMode ?? 'auto') === 'auto' ? 'danger-full-access' : 'workspace-write';
  }

  syncApprovalMode(): void {
    const sandboxMode = this.effectivePermissionMode();
    if (this.acp?.isAlive()) {
      this.acp.dshSetPermission?.({ sandboxMode });
    }
  }

  clearAcpIdleTimer(sessionId?: string): void {
    if (!sessionId) return;
    const prev = this.acpIdleTimers?.get(sessionId);
    if (prev) {
      clearTimeout(prev);
      this.acpIdleTimers.delete(sessionId);
    }
  }

  async releaseAcpSessionLock(sessionId?: string): Promise<void> {
    if (!sessionId) return;
    this.clearAcpIdleTimer(sessionId);
    const record = this.sessions.get(sessionId);
    if (!record?.acpInitialized) return;
    record.acpInitialized = false;
    record.acpBootId = 0;
    const acpSid = record.acpSessionId || sessionId;
    if (this.acp?.isAlive() && acpSid && !String(acpSid).startsWith('dsh-')) {
      await this.acp.sessionClose({ sessionId: acpSid }).catch(() => {});
    }
  }

  scheduleAcpIdleRelease(sessionId?: string, delayMs = 45_000): void {
    if (!sessionId || this.disposed) return;
    this.clearAcpIdleTimer(sessionId);
    const timer = setTimeout(() => {
      this.acpIdleTimers?.delete(sessionId);
      if (this.disposed) return;
      if (this.activeTurns.has(sessionId) || (this.queuedTurns.get(sessionId)?.size ?? 0) > 0) {
        return;
      }
      void this.releaseAcpSessionLock(sessionId);
    }, delayMs);
    timer.unref?.();
    this.acpIdleTimers?.set(sessionId, timer);
  }

  ensureSafeDesktopPatchFile(patchPath?: string): string | null {
    if (!patchPath || !existsSync(patchPath)) return null;
    try {
      const st = statSync(patchPath);
      if (
        this._safeDesktopPatchFile &&
        this._safeDesktopPatchSrc === patchPath &&
        this._safeDesktopPatchMtime === st.mtimeMs &&
        existsSync(this._safeDesktopPatchFile)
      ) {
        return this._safeDesktopPatchFile;
      }
      mkdirSync(this.stateDir, { recursive: true });
      const raw = readFileSync(patchPath, 'utf8');
      const cleaned = sanitizeDshDesktopPatchForAcp(raw);
      const outFile = join(this.stateDir, 'dsh-feishu-desktop-safe-patch.yml');
      writeFileSync(outFile, cleaned, 'utf8');
      this._safeDesktopPatchSrc = patchPath;
      this._safeDesktopPatchMtime = st.mtimeMs;
      this._safeDesktopPatchFile = outFile;
      return outFile;
    } catch {
      return patchPath;
    }
  }

  /**
   * One overlay declaring every profile's `llm-pi-ai` providers, so the single shared
   * `dsh --profile acp` process can serve every configuration's models.
   *
   * The DSH loader replaces a patch's `config` key wholesale, not deep-merges it, so passing each
   * profile's patch as its own `--patch` would make the last `llm-pi-ai` win and silently drop the
   * others. Merging the provider map here is what keeps them all addressable at once.
   */
  ensureSafeModelsPatchFile(): string | null {
    try {
      const content = renderDshModelsPatch(scanDshModelProfiles(this.env).providers);
      if (!content) return null;
      mkdirSync(this.stateDir, { recursive: true });
      const outFile = join(this.stateDir, 'dsh-feishu-models-patch.yml');
      if (content !== this._modelsPatchContent || !existsSync(outFile)) {
        writeFileSync(outFile, content, 'utf8');
        this._modelsPatchContent = content;
        this._modelsPatchFile = outFile;
      }
      return outFile;
    } catch {
      return null;
    }
  }

  ensureHitlPatchFile() {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const file = join(this.stateDir, 'dsh-feishu-hitl-patch.yml');
      const def = this.defaultModel();
      const extraRules: any[] = [];
      if (['darwin', 'win32'].includes(process.platform)) {
        extraRules.push(
          `- id: deepseek-account\n  config:\n    desktopPlatform: ${JSON.stringify(process.platform)}`,
        );
      }
      if (def?.provider && def?.model) {
        extraRules.push(
          `- id: acp\n  config:\n    provider: ${JSON.stringify(def.provider)}\n    model: ${JSON.stringify(def.model)}`,
        );
      }
      const officeRt = resolveDshOfficeRuntime({
        bin: this.getConfig?.()?.dshBin || this.env?.DSH_BIN,
        env: this.env,
      });
      if (officeRt) {
        extraRules.push(
          [
            '- insert:',
            '    - id: skill-office',
            '      name: "@deepseek-ai/dsh-skill-office"',
            '      config:',
            `        assetRoot: ${JSON.stringify(officeRt.assetRoot)}`,
            `        node: ${JSON.stringify(officeRt.node)}`,
            `        cli: ${JSON.stringify(officeRt.cli)}`,
          ].join('\n'),
        );
      }
      const patchContent =
        extraRules.length > 0
          ? `${extraRules.join('\n')}\n${DSH_HITL_BRIDGE_PATCH_YAML}`
          : DSH_HITL_BRIDGE_PATCH_YAML;
      if (this._hitlPatchContent !== patchContent || !this._hitlPatchFile) {
        writeFileSync(file, patchContent, 'utf8');
        this._hitlPatchContent = patchContent;
        this._hitlPatchFile = file;
      }
      return file;
    } catch {
      return null;
    }
  }

  getAcpClient() {
    if (this.acp && !this.acp.disposed) return this.acp;
    const status = probeDshAgent({
      bin: this.getConfig?.()?.dshBin || this.env?.DSH_BIN,
      env: this.env,
    });
    const command =
      status.binary ||
      (process.platform === 'darwin'
        ? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
        : process.platform === 'win32'
          ? 'dsh.cmd'
          : 'dsh');
    const rawPatchPath = status.patchPath || resolveDshPatchPath(this.env);
    const safePatchPath = this.ensureSafeDesktopPatchFile(rawPatchPath);
    const modelsPatchPath = this.ensureSafeModelsPatchFile();
    const hitlPatchPath = this.ensureHitlPatchFile();
    const args: any[] = ['--profile', 'acp'];
    // The desktop patch carries MCP inserts and the like; the models overlay has to come after it
    // because it replaces `llm-pi-ai.config` with the merged provider map.
    if (safePatchPath) args.push('--patch', safePatchPath);
    if (modelsPatchPath) args.push('--patch', modelsPatchPath);
    if (hitlPatchPath) args.push('--patch', hitlPatchPath);

    this.acp = new AcpClient({
      name: 'dsh',
      command,
      args,
      env: {
        ...this.env,
        DSH_PERMISSION_MODE: this.effectivePermissionMode(),
      },
      cancelAsNotification: true,
      log: this.log,
      onSessionUpdate: (params) => this.handleAcpSessionUpdate(params),
      onNotification: (method, params) => {
        if (method === 'dsh/assistant_stream') {
          this.handleDshAssistantStream(params);
        } else if (method === 'dsh/session_event') {
          this.handleDshSessionEvent(params);
        }
      },
      onPermissionRequest: (params) => this.handleAcpPermission(params),
      onQuestionRequest: (params) => this.handleAcpQuestion(params),
    });
    return this.acp;
  }

  /** DSH shares one adapter process (or the native Host) across sessions; warm that, not a session. */
  prewarmSession(_sessionId: string): void {
    void this.warmup().catch(() => {});
  }

  /**
   * Pre-warm the DSH ACP subprocess in the background so the first turn or model discovery is instant.
   */
  async warmup() {
    if (this.hasNativeHost()) return;
    if (this.env?.NODE_ENV === 'test' || process.env.NODE_ENV === 'test') return;
    if (this.acp?.isAlive()) return;
    if (this._warmupPromise) return this._warmupPromise;
    this._warmupPromise = (async () => {
      try {
        await this.ensureLoaded();
        const client = this.getAcpClient();
        await client.ensureReady();
        if (this.discoveredModels.length === 0) {
          const cwd = resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env });
          const probe = await client.sessionNew({ cwd, mcpServers: [] }).catch(() => null);
          if (probe?.configOptions) {
            this.ingestConfigOptions(probe.configOptions);
            await this.persist();
          }
          if (probe?.sessionId) {
            await client.sessionClose({ sessionId: probe.sessionId }).catch(() => {});
          }
        }
      } catch (error) {
        this.log?.debug?.('DSH ACP background warmup failed', {
          error: String(error?.message ?? error),
        });
      } finally {
        this._warmupPromise = undefined;
      }
    })();
    return this._warmupPromise;
  }

  /**
   * Look up the discovered default reasoning effort for a DSH provider/model pair.
   *
   * @param {string} [provider]
   * @param {string} [model]
   * @returns {string | undefined}
   */
  resolveModelDefaultEffort(provider, model) {
    if (!provider || !model) return undefined;
    const found = this.discoveredModels.find((m) => m.provider === provider && m.model === model);
    return clampExpensiveDefaultEffort(found?.reasoning?.defaultEffort, found?.reasoning?.efforts);
  }

  /**
   * Resolve the authoritative context window (in tokens) for a DSH session record.
   *
   * @param {any} record
   * @returns {number}
   */
  resolveSessionContextWindow(record) {
    const def = this.defaultModel();
    const provider = record?.provider || def.provider;
    const model = record?.model || def.model;
    const matched = this.discoveredModels.find((m) => m.provider === provider && m.model === model);
    const modelWindow = resolveKnownModelContextWindow(model, matched?.contextWindow);
    if (modelWindow && modelWindow > 0) return modelWindow;
    if (typeof record?.contextSize === 'number' && record.contextSize > 0) return record.contextSize;
    return 128_000;
  }

  parseDshModelPair(rawVal: string, fallbackProvider = 'deepseek', fallbackModel = '') {
    const str = String(rawVal ?? '').trim();
    if (str.startsWith('[')) {
      try {
        const parsed = JSON.parse(str);
        if (Array.isArray(parsed) && parsed.length >= 2) {
          return { provider: String(parsed[0]), model: String(parsed[1]), rawValue: str };
        }
      } catch {
        // Fall through
      }
    }
    if (str.includes('/')) {
      const [prov, ...rest] = str.split('/');
      return {
        provider: prov || fallbackProvider,
        model: rest.join('/') || str || fallbackModel,
        rawValue: str,
      };
    }
    return {
      provider: fallbackProvider,
      model: str || fallbackModel,
      rawValue: str,
    };
  }

  resolveRecordModelState(record: any) {
    const def = this.defaultModel();
    const provider = record?.provider || def.provider;
    const model = record?.model || def.model;
    const matched = this.discoveredModels.find((m) => m.provider === provider && m.model === model);
    const reasoningEffort = matched
      ? matched.reasoning?.efforts?.length
        ? (record?.reasoningEffort ?? matched.reasoning.defaultEffort)
        : undefined
      : record?.reasoningEffort;
    const contextWindow = this.resolveSessionContextWindow(record);
    return { provider, model, reasoningEffort, contextWindow };
  }

  /** Which configuration (`desktop`, `web`, ...) declared this model, when a patch layer did. */
  profileInfoForModel(id: string): Record<string, any> {
    const profile = this.modelProfileById?.get(id);
    return profile ? { profileId: profile.id, profileName: profile.label } : {};
  }

  ingestConfigOptions(configOptions) {
    if (!Array.isArray(configOptions)) return;

    const prevById = new Map<any, any>(this.discoveredModels.map((m) => [m.id, m]));
    let activeModelId;
    let activeReasoning;
    let hasReasoningOption = false;

    for (const opt of configOptions) {
      if (opt?.id === 'reasoning_effort' && Array.isArray(opt.options)) {
        hasReasoningOption = true;
        const parsedEfforts = opt.options
          .filter((o) => o && typeof o.value === 'string' && o.value.trim() !== '')
          .map((o) => {
            const effId = String(o.value).trim();
            const lower = effId.toLowerCase();
            return {
              id: effId,
              name: DSH_EFFORT_LABELS[lower] ?? String(o.name ?? o.value),
              ...(o.description ? { description: String(o.description) } : {}),
            };
          });
        if (parsedEfforts.length > 0) {
          const curVal = typeof opt.currentValue === 'string' && opt.currentValue.trim() ? opt.currentValue.trim() : undefined;
          activeReasoning = {
            defaultEffort: clampExpensiveDefaultEffort(curVal, parsedEfforts),
            efforts: parsedEfforts,
          };
        }
      }
    }

    for (const opt of configOptions) {
      if (opt?.id === 'model' && Array.isArray(opt.options)) {
        if (typeof opt.currentValue === 'string' && opt.currentValue) {
          const cur = this.parseDshModelPair(opt.currentValue);
          activeModelId = `${cur.provider}/${cur.model}`;
        }
        const models: any[] = [];
        for (const groupOrItem of opt.options) {
          if (Array.isArray(groupOrItem?.options)) {
            const groupName = String(groupOrItem.group ?? 'default').toLowerCase();
            for (const sub of groupOrItem.options) {
              const rawVal = String(sub.value ?? '');
              const { provider, model, rawValue } = this.parseDshModelPair(rawVal, groupName);
              const id = `${provider}/${model}`;
              const prev: any = prevById.get(id);
              const prevReasoning = prev?.reasoning;
              const contextWindow = resolveKnownModelContextWindow(model, prev?.contextWindow);
              models.push({
                id,
                rawValue,
                provider,
                model,
                name: String(sub.name ?? model),
                ...this.profileInfoForModel(id),
                ...(prevReasoning ? { reasoning: prevReasoning } : {}),
                ...(contextWindow ? { contextWindow } : {}),
              });
            }
          } else if (groupOrItem?.value) {
            const rawVal = String(groupOrItem.value);
            const { provider, model, rawValue } = this.parseDshModelPair(rawVal, 'deepseek');
            const id = `${provider}/${model}`;
            const prev: any = prevById.get(id);
            const prevReasoning = prev?.reasoning;
            const contextWindow = resolveKnownModelContextWindow(model, prev?.contextWindow);
            models.push({
              id,
              rawValue,
              provider,
              model,
              name: String(groupOrItem.name ?? model),
              ...this.profileInfoForModel(id),
              ...(prevReasoning ? { reasoning: prevReasoning } : {}),
              ...(contextWindow ? { contextWindow } : {}),
            });
          }
        }
        if (models.length > 0) this.discoveredModels = models;
      }
    }

    if (activeModelId) {
      const target = this.discoveredModels.find((m) => m.id === activeModelId);
      if (target) {
        if (activeReasoning) {
          target.reasoning = activeReasoning;
        } else if (!hasReasoningOption) {
          delete target.reasoning;
        }
      }
    }
  }

  modelCatalog() {
    this.refreshPatchModelsIfChanged();
    return this.discoveredModels.map((m) => ({
      ...m,
      ...(resolveKnownModelContextWindow(m.model || m.id, m.contextWindow)
        ? { contextWindow: resolveKnownModelContextWindow(m.model || m.id, m.contextWindow) }
        : {}),
    }));
  }

  async fetchModelCatalog() {
    this.refreshPatchModelsIfChanged();
    const now = Date.now();
    if (this._desktopCatalogCache && now - (this._desktopCatalogCacheAt || 0) < 5_000) {
      return this._desktopCatalogCache;
    }
    const prevById = new Map<any, any>(this.discoveredModels.map((m) => [m.id, m]));
    // The Desktop RPC only knows the Desktop profile's groups. When another configuration
    // contributes models, the merged local catalog is the one that can switch between them. The
    // `account` pseudo-profile does not count: the Desktop catalog lists those models too.
    const patchProfiles = (this.modelProfiles ?? []).filter((profile: any) => profile.id !== 'account');
    const canTryDesktop =
      (patchProfiles.length === 0 || (patchProfiles.length === 1 && patchProfiles[0].id === 'desktop')) &&
      this.readDesktopAuthCookie() &&
      (this.desktopMuxConnected || now - (this._lastDesktopCatalogTryAt || 0) > 10_000);
    if (canTryDesktop) {
      this._lastDesktopCatalogTryAt = now;
      if (!this.desktopMuxConnected) this.startDesktopMux();
      try {
        const res = await this.callDesktopRpc('session/modelCatalog', {}, 600);
        if (Array.isArray(res?.groups) && res.groups.length > 0) {
          const models: any[] = [];
          const normalizedGroups: any[] = [];
          for (const g of res.groups) {
            if (!g?.id || !Array.isArray(g.models)) continue;
            const groupModels: any[] = [];
            for (const m of g.models) {
              if (!m?.id) continue;
              const fullId = `${g.id}/${m.id}`;
              const prev: any = prevById.get(fullId);
              const contextWindow = resolveKnownModelContextWindow(
                m.id,
                m.contextWindow ?? prev?.contextWindow,
              );
              const mappedEfforts =
                m.reasoning && Array.isArray(m.reasoning.efforts) && m.reasoning.efforts.length > 0
                  ? m.reasoning.efforts.map((ef) => {
                      const effId = String(ef?.id ?? ef?.value ?? '');
                      const lower = effId.toLowerCase();
                      return {
                        ...ef,
                        id: effId,
                        name: DSH_EFFORT_LABELS[lower] ?? String(ef?.name ?? effId),
                      };
                    })
                  : undefined;
              const reasoning = mappedEfforts
                ? {
                    ...m.reasoning,
                    defaultEffort:
                      clampExpensiveDefaultEffort(m.reasoning.defaultEffort, mappedEfforts) ||
                      m.reasoning.defaultEffort,
                    efforts: mappedEfforts,
                  }
                : undefined;
              models.push({
                id: fullId,
                provider: g.id,
                providerName: g.name || g.id,
                model: m.id,
                name: m.name || m.id,
                rawValue: JSON.stringify([g.id, m.id]),
                ...(reasoning ? { reasoning } : {}),
                ...(contextWindow ? { contextWindow } : {}),
              });
              groupModels.push({
                ...m,
                ...(reasoning ? { reasoning } : {}),
                ...(contextWindow ? { contextWindow } : {}),
              });
            }
            normalizedGroups.push({
              ...g,
              models: groupModels,
            });
          }
          if (models.length > 0) {
            this.discoveredModels = models;
          }
          if (res.default?.provider && res.default?.model) {
            this._cachedDefaultModel = {
              provider: res.default.provider,
              model: res.default.model,
              ...(res.default.reasoningEffort ? { reasoningEffort: res.default.reasoningEffort } : {}),
            };
            this._cachedDefaultModelAt = Date.now();
          }
          const result = {
            groups: normalizedGroups,
            default: res.default ?? this.defaultModel(),
            failures: Array.isArray(res.failures) ? res.failures : [],
          };
          this._desktopCatalogCache = result;
          this._desktopCatalogCacheAt = Date.now();
          return result;
        }
      } catch {
        // Fall through to local discoveredModels
      }
    }
    const profileOrder = (this.modelProfiles ?? []).map((profile: any) => profile.id);
    const orderedModels = [...this.discoveredModels].sort((a: any, b: any) => {
      const ai = profileOrder.indexOf(a.profileId);
      const bi = profileOrder.indexOf(b.profileId);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
    const groupsMap = new Map<any, any>();
    for (const m of orderedModels) {
      // One group per configuration (`desktop`, `web`, ...), not per provider: the picker's tabs are
      // then the configuration switcher the user asked for, and models from two profiles with the
      // same provider key stay in separate tabs.
      const profile = m.profileId ? this.modelProfileById?.get(m.id) : undefined;
      const groupId = m.profileId || m.provider || 'deepseek-official';
      const groupName = m.profileName || profile?.label || m.providerName || groupId;
      const modId = m.model || m.id;
      const contextWindow = resolveKnownModelContextWindow(modId, m.contextWindow);
      if (!groupsMap.has(groupId)) {
        groupsMap.set(groupId, {
          id: groupId,
          name: groupName,
          models: [],
        });
      }
      groupsMap.get(groupId).models.push({
        id: modId,
        name: m.name || modId,
        provider: m.provider || groupId,
        ...(m.profileId ? { profileId: m.profileId } : {}),
        ...(m.reasoning ? { reasoning: m.reasoning } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      });
    }
    const def = this.defaultModel();
    const defEntry = this.discoveredModels.find(
      (m: any) => m.provider === def.provider && m.model === def.model,
    );
    return {
      groups: [...groupsMap.values()],
      default: {
        provider: defEntry?.profileId || def.provider,
        model: defEntry?.model || def.model,
        ...(def.reasoningEffort ? { reasoningEffort: def.reasoningEffort } : {}),
      },
      failures: [],
    };
  }

  /**
   * Map an ACP notification `sessionId` (which may be an internal `acpSessionId` or stripped UUID)
   * back to the public session key stored in `this.sessions`.
   *
   * @param {string | undefined} rawSessionId
   * @returns {string | undefined}
   */

  async create(request: any = {}) {
    if (this.hasNativeHost()) {
      const clean = { ...request };
      delete clean.engine;
      delete clean.title;
      return this.controller.create(clean);
    }

    await this.ensureLoaded();
    let cwd = request.cwd;
    if (!cwd && request.workspaceId && this.resolveWorkspacePath) {
      cwd = await this.resolveWorkspacePath(request.workspaceId).catch(() => undefined);
    }
    if (!cwd) {
      cwd = resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env });
    }

    let sessionId = '';
    let acpBootId = 0;
    let desktopBacked = false;
    const patchDefault = this.defaultModel();
    let selectedModel =
      request.model ||
      (patchDefault?.provider && patchDefault?.model
        ? JSON.stringify([patchDefault.provider, patchDefault.model])
        : 'deepseek-official/deepseek-flash');

    const parseModelPair = (raw: string) => {
      const parsed = this.parseDshModelPair(
        raw,
        patchDefault.provider || 'deepseek-official',
        patchDefault.model,
      );
      return { prov: parsed.provider, modName: parsed.model };
    };

    let { prov, modName } = parseModelPair(selectedModel);

    if (this.readDesktopAuthCookie()) {
      try {
        if (!this.desktopMuxConnected) this.startDesktopMux();
        const wsTimeoutMs = this.desktopMuxConnected ? 5_000 : 800;
        const wsRes = await this.callDesktopRpc('workspace/create', { request: { path: cwd } }, wsTimeoutMs).catch((err) => {
          // If the Desktop HTTP server itself is unreachable (fetch failed / timeout), fail fast instead of
          // waiting on a second RPC call before falling back to ACP.
          if (!err?.code) throw err;
          return null;
        });
        const wsId = wsRes?.workspace?.workspaceId;
        this.pendingDesktopCreates = (this.pendingDesktopCreates ?? 0) + 1;
        let created;
        try {
          created = await this.callDesktopRpc(
            'session/create',
            {
              request: {
                ...(wsId ? { workspaceId: wsId } : { cwd }),
                ...(request.agentPreset ? { agentPreset: request.agentPreset } : {}),
              },
            },
            8_000,
          );
        } finally {
          this.pendingDesktopCreates = Math.max(0, (this.pendingDesktopCreates ?? 1) - 1);
        }
        if (created?.sessionId) {
          sessionId = created.sessionId;
          desktopBacked = true;
          this.feishuCreatedSessions.add(sessionId);
          this.knownDesktopSessions.add(sessionId);
          const setupTasks: any[] = [];
          if (request.title && request.title !== '飞书对话') {
            setupTasks.push(
              this.callDesktopRpc(
                'session/rename',
                { request: { sessionId, title: request.title } },
                5_000,
              ).catch(() => {}),
            );
          }
          // Only override Desktop's default model when caller explicitly requested a model
          if (request.model && prov && modName) {
            setupTasks.push(
              this.callDesktopRpc(
                'session/selectModel',
                { request: { sessionId, provider: prov, model: modName } },
                5_000,
              ).catch(() => {}),
            );
          }
          if (setupTasks.length > 0) await Promise.all(setupTasks);
          void this.followDesktopSession(sessionId, { cwd }).catch(() => {});
        }
      } catch (error) {
        this.log?.debug?.('DSH Desktop RPC session/create unavailable, falling back to ACP', {
          error: String(error?.message ?? error),
        });
      }
    }

    if (!sessionId && this.acp?.isAlive()) {
      try {
        const client = this.getAcpClient();
        const projectMcp = resolveDshProjectMcpServers(cwd, this.env);
        let created;
        try {
          created = await client.sessionNew({ cwd, mcpServers: projectMcp });
        } catch (mcpErr) {
          if (projectMcp.length > 0) {
            created = await client.sessionNew({ cwd, mcpServers: [] });
          } else {
            throw mcpErr;
          }
        }
        if (created?.sessionId) {
          sessionId = created.sessionId;
          acpBootId = client.bootId;
          this.feishuCreatedSessions.add(sessionId);
        }
        this.ingestConfigOptions(created?.configOptions);
        const modelOpt = (created?.configOptions ?? []).find((o) => o?.id === 'model');
        if (request.model) {
          selectedModel = request.model;
          const wantedPair = parseModelPair(request.model);
          const wantedRaw = JSON.stringify([wantedPair.prov, wantedPair.modName]);
          if (sessionId && modelOpt?.currentValue !== wantedRaw) {
            await client
              .sessionSetConfigOption({ sessionId, configId: 'model', value: wantedRaw })
              .catch(() => {});
          }
        } else if (
          patchDefault?.provider &&
          patchDefault?.model &&
          this.discoveredModels.some((m) => m.provider === patchDefault.provider && m.model === patchDefault.model)
        ) {
          const wantedRaw = JSON.stringify([patchDefault.provider, patchDefault.model]);
          selectedModel = wantedRaw;
          if (sessionId && modelOpt?.currentValue !== wantedRaw) {
            await client
              .sessionSetConfigOption({ sessionId, configId: 'model', value: wantedRaw })
              .catch(() => {});
          }
        } else if (modelOpt?.currentValue) {
          selectedModel = String(modelOpt.currentValue);
        }
        ({ prov, modName } = parseModelPair(selectedModel));
      } catch (error) {
        this.log?.warn?.('DSH ACP session/new failed, using local fallback id', {
          error: String(error?.message ?? error),
        });
        sessionId = `dsh-${randomUUID()}`;
      }
    } else if (!sessionId) {
      // Cold ACP subprocess: return a fast local session ID immediately (`acpInitialized = false`)
      // and warm up the ACP subprocess in the background so the first `prompt()` has no cold-start delay.
      sessionId = `dsh-${randomUUID()}`;
      void this.warmup().catch(() => {});
    }

    const now = Date.now();
    const isAcpBacked = !sessionId.startsWith('dsh-');
    const existing = this.sessions.get(sessionId);
    const hasExplicitModel = Boolean(request.model || existing?._hasExplicitModel);
    const finalProv = (!request.model && existing?.provider) ? existing.provider : prov;
    const finalMod = (!request.model && existing?.model) ? existing.model : modName;
    const defaultEffort = existing?.reasoningEffort ?? this.resolveModelDefaultEffort(finalProv, finalMod);
    const record = {
      ...(existing ?? {}),
      sessionId,
      desktopBacked,
      acpBacked: isAcpBacked,
      acpInitialized: isAcpBacked && !desktopBacked,
      acpBootId: isAcpBacked && !desktopBacked ? acpBootId : 0,
      acpSessionId: sessionId,
      cwd,
      workspaceId: request.workspaceId ?? existing?.workspaceId,
      title: request.title ?? existing?.title,
      presetId: request.agentPreset || existing?.presetId || 'standard',
      provider: finalProv,
      model: finalMod,
      _hasExplicitModel: hasExplicitModel,
      ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      messageCount: existing?.messageCount ?? 0,
      archived: false,
      contextUsedTokens: existing?.contextUsedTokens ?? 0,
      contextSize: existing?.contextSize ?? 128_000,
      events: Array.isArray(existing?.events) ? existing.events : [],
    };
    this.sessions.set(sessionId, record);
    if (record.acpInitialized) {
      this.scheduleAcpIdleRelease(sessionId);
    }
    this.hostCtx?.get?.('workspaceRegistry')?.attachSession?.(request.workspaceId || cwd, sessionId);
    await this.persist();
    return { sessionId };
  }

  /**
   * @param {string} sessionId
   */
  async inspect(sessionId) {
    if (this.hasNativeHost()) {
      return this.controller.inspect(sessionId);
    }
    await this.ensureLoaded();
    this.refreshPatchModelsIfChanged();
    this.syncSessionFromProjCache(sessionId);
    const record = this.sessions.get(sessionId);
    if (!record) {
      const err: any = /** @type {Error & { code?: string }} */ (new Error(`DSH session not found: ${sessionId}`));
      err.code = 'NOT_FOUND';
      throw err;
    }
    const { provider, model, reasoningEffort, contextWindow } = this.resolveRecordModelState(record);
    return {
      header: {
        cwd: record.cwd,
        createdAt: new Date(record.createdAt || Date.now()).toISOString(),
        updatedAt: new Date(record.updatedAt || record.createdAt || Date.now()).toISOString(),
      },
      state: {
        title: record.title,
        activeTurnId: this.activeTurns.get(sessionId)?.turnId,
        model: {
          providerId: provider,
          modelId: model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
        presetId: record.presetId || 'default',
      },
      contextUsage: {
        inputTokens: record.contextUsedTokens || 0,
        contextWindow,
      },
      events: [
        ...(Array.isArray(record.events) ? record.events : []),
        {
          type: 'request/context',
          data: {
            provider,
            model,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            inputTokens: record.contextUsedTokens || 0,
            contextWindow,
          },
        },
      ],
    };
  }

  async projections({ refreshHistory = false }: { refreshHistory?: boolean } = {}) {
    if (this.hasNativeHost()) {
      const fn = this.controller?.projections;
      return typeof fn === 'function' ? fn.call(this.controller) : [];
    }
    await this.ensureLoaded();
    this.importHistory(refreshHistory);
    if (refreshHistory && this.desktopMuxConnected) await this.refreshDesktopSessionList().catch(() => {});
    const def = this.defaultModel();
    const list: any[] = [];
    for (const record of this.sessions.values()) {
      if (record.archived || record.isSubagent) continue;
      if (record.header?.origin === 'subagent' || record.header?.parentSession) continue;
      list.push({
        sessionId: record.sessionId,
        cwd: record.cwd,
        title: record.title || 'DeepSeek 会话',
        updatedAt: new Date(record.updatedAt || record.createdAt || Date.now()).toISOString(),
        createdAt: new Date(record.createdAt || Date.now()).toISOString(),
        messageCount: record.messageCount ?? 0,
        activeTurnId: this.activeTurns.get(record.sessionId)?.turnId,
        model: record.model || def.model,
        provider: record.provider || def.provider,
        engine: 'dsh',
        totalTokens: record.contextUsedTokens || 0,
      });
    }
    return list;
  }

  /**
   * @param {any} sessionId
   * @param {string} [title]
   */
  async rename(sessionId, title) {
    if (this.hasNativeHost()) {
      return this.controller.rename(sessionId, title);
    }
    await this.ensureLoaded();
    const id = typeof sessionId === 'object' ? sessionId?.sessionId : sessionId;
    const resolvedTitle = String(title ?? sessionId?.title ?? '').trim();
    const record = this.sessions.get(id);
    if (record) {
      record.title = resolvedTitle;
      record.pinned = true;
      record.updatedAt = Date.now();
      await this.persist();
    }
    if (this.desktopMuxConnected && this.readDesktopAuthCookie() && id) {
      void this.callDesktopRpc('session/rename', { request: { sessionId: id, title: resolvedTitle } }, 5_000).catch(
        () => {},
      );
    }
    this.emitSessionEvent?.(
      { id, cwd: record?.cwd || process.cwd() },
      { type: 'session/title', seq: this.seqCounter++, data: { title: resolvedTitle, source: 'manual' } },
    );
    return { title: resolvedTitle };
  }

  /**
   * @param {string} sessionId
   * @param {any} [options]
   */
  async archive(sessionId, options) {
    if (this.hasNativeHost()) {
      return this.controller.archive(sessionId, options);
    }
    await this.ensureLoaded();
    this.abort(sessionId);
    const record = this.sessions.get(sessionId);
    if (record) {
      record.archived = true;
      record.pinned = true;
      record.updatedAt = Date.now();
      await this.persist();
    }
    if (this.desktopMuxConnected && this.readDesktopAuthCookie() && sessionId) {
      void this.callDesktopRpc('workspace/archiveSession', { request: { sessionId } }, 5_000).catch(() => {});
    }
  }

  async unarchive(sessionId) {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (record) {
      record.archived = false;
      record.updatedAt = Date.now();
      await this.persist();
    }
    if (this.desktopMuxConnected && this.readDesktopAuthCookie() && sessionId) {
      void this.callDesktopRpc('workspace/unarchiveSession', { request: { sessionId } }, 5_000).catch(() => {});
    }
  }

  /**
   * @param {any} sessionId
   * @param {any} [selection]
   */
  async selectModel(sessionId, selection) {
    if (this.hasNativeHost()) {
      const req =
        typeof sessionId === 'object' && sessionId !== null
          ? sessionId
          : {
              sessionId,
              ...(typeof selection === 'object' && selection !== null ? selection : { model: selection }),
            };
      return this.controller.selectModel(req);
    }
    await this.ensureLoaded();
    const id = typeof sessionId === 'object' ? sessionId?.sessionId : sessionId;
    const rawSel = selection ?? (typeof sessionId === 'object' ? sessionId : undefined);
    const record = this.sessions.get(id);
    if (!record) return { applied: false };

    const def = this.defaultModel();
    let provider = record.provider || def.provider;
    let model = record.model || def.model;
    let explicitEffort;
    if (typeof rawSel === 'string') {
      if (rawSel.includes('/')) {
        const [p, ...rest] = rawSel.split('/');
        provider = p;
        model = rest.join('/');
      } else {
        model = rawSel;
      }
    } else if (rawSel && typeof rawSel === 'object') {
      if (rawSel.provider ?? rawSel.providerId) {
        provider = String(rawSel.provider ?? rawSel.providerId);
      }
      if (rawSel.model ?? rawSel.modelId ?? rawSel.id) {
        model = String(rawSel.model ?? rawSel.modelId ?? rawSel.id);
      }
      const eff = String(rawSel.reasoningEffort ?? rawSel.effort ?? '').trim();
      if (eff) explicitEffort = eff;
    }

    // The picker groups by configuration, so `provider` can be a profile id (`web`, `desktop`).
    // Resolve the real DSH provider from the catalog entry the selection came from.
    const catalogModel =
      this.discoveredModels.find((m: any) => m.id === model) ??
      this.discoveredModels.find((m: any) => m.profileId === provider && m.model === model) ??
      this.discoveredModels.find((m: any) => m.provider === provider && m.model === model);
    if (catalogModel) {
      provider = catalogModel.provider;
      model = catalogModel.model;
    }

    const modelChanged = provider !== record.provider || model !== record.model;
    record.provider = provider;
    record.model = model;
    record._hasExplicitModel = true;
    record._feishuModelSelectedAt = Date.now();
    const matchedModel =
      catalogModel ?? this.discoveredModels.find((m) => m.provider === provider && m.model === model);
    if (explicitEffort) {
      record.reasoningEffort = explicitEffort;
    } else if (modelChanged) {
      const supportedEfforts = Array.isArray(matchedModel?.reasoning?.efforts)
        ? matchedModel.reasoning.efforts
        : [];
      if (supportedEfforts.length === 0) {
        delete record.reasoningEffort;
      } else if (
        record.reasoningEffort &&
        !isExpensiveEffort(record.reasoningEffort) &&
        supportedEfforts.some((e) => e.id === record.reasoningEffort)
      ) {
        // A cheaper level the session already chose still fits this model.
      } else {
        record.reasoningEffort = matchedModel.reasoning.defaultEffort ?? supportedEfforts[0]?.id;
      }
    }
    record.contextSize = this.resolveSessionContextWindow(record);
    record.updatedAt = Date.now();
    this.rememberPreferredSelection({
      provider,
      model,
      ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
      ...(record.contextOption ? { contextOption: record.contextOption } : {}),
    });
    this._cachedDefaultModel = undefined;
    await this.persist();

    const effectiveEffort = record.reasoningEffort;

    if (this.desktopMuxConnected && this.readDesktopAuthCookie() && id) {
      void this.callDesktopRpc(
        'session/selectModel',
        {
          request: {
            sessionId: id,
            provider,
            model,
            ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
          },
        },
        5_000,
      ).catch(() => {});
    }

    if (this.acp?.isAlive()) {
      const configVal = matchedModel?.rawValue || JSON.stringify([provider, model]);
      const targetId = record.acpSessionId || id;
      void (async () => {
        try {
          const setModelRes = await this.acp.sessionSetConfigOption({
            sessionId: targetId,
            configId: 'model',
            value: configVal,
          });
          if (Array.isArray(setModelRes?.configOptions)) {
            this.ingestConfigOptions(setModelRes.configOptions);
          }
          if (effectiveEffort) {
            const effRes = await this.acp
              .sessionSetConfigOption({
                sessionId: targetId,
                configId: 'reasoning_effort',
                value: effectiveEffort,
              })
              .catch(() => null);
            if (Array.isArray(effRes?.configOptions)) {
              this.ingestConfigOptions(effRes.configOptions);
            }
          }
        } catch {
          // Best-effort live ACP model switch
        }
      })();
    }

    return {
      applied: true,
      provider,
      model,
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      selected: {
        provider,
        model,
        ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      },
    };
  }

  async observeSession(sessionId, options) {
    if (this.hasNativeHost() && typeof this.query?.observeSession === 'function') {
      return this.query.observeSession(sessionId, options);
    }
    await this.ensureLoaded();
    this.refreshPatchModelsIfChanged();
    this.syncSessionFromProjCache(sessionId);
    const record = this.sessions.get(sessionId);
    if (!record) {
      const err: any = /** @type {Error & { code?: string }} */ (new Error(`DSH session not found: ${sessionId}`));
      err.code = 'NOT_FOUND';
      throw err;
    }
    const { provider, model, reasoningEffort, contextWindow } = this.resolveRecordModelState(record);
    const selObj = {
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
    const rawEvents = Array.isArray(record.events) ? record.events : [];
    const loggedUsers = rawEvents.filter((e) => e?.type === 'user/message').length;
    const missingUsers = Math.max(0, (record.messageCount ?? 0) - loggedUsers);
    const syntheticUsers = Array.from({ length: missingUsers }, () => ({
      type: 'user/message',
      data: { content: [{ type: 'text', text: '' }] },
    }));
    const usedTokens = record.contextUsedTokens || 0;
    return {
      header: {
        cwd: record.cwd,
        createdAt: new Date(record.createdAt || Date.now()).toISOString(),
        updatedAt: new Date(record.updatedAt || record.createdAt || Date.now()).toISOString(),
        title: record.title,
      },
      projections: {
        values: {
          agentPreset: record.presetId || 'standard',
          contextPressure: {
            projectedTokens: usedTokens,
            pressureTokens: usedTokens,
            contextWindow,
          },
          modelSelection: {
            next: selObj,
            lastUsed: selObj,
          },
        },
      },
      events: [
        ...syntheticUsers,
        ...rawEvents,
        {
          type: 'request/context',
          data: {
            provider,
            model,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            inputTokens: usedTokens,
            contextWindow,
          },
        },
      ],
      [Symbol.dispose]() {},
    };
  }

  /**
   * @param {string} sessionId
   */
  sessionTotals(sessionId) {
    const record = this.sessions.get(sessionId);
    if (!record?.contextUsedTokens) return undefined;
    return {
      contextTokens: record.contextUsedTokens,
      contextWindow: this.resolveSessionContextWindow(record),
    };
  }

  async readTitleSnapshots(sessionIds: any = []) {
    if (this.hasNativeHost() && typeof this.query?.readTitleSnapshots === 'function') {
      return this.query.readTitleSnapshots(sessionIds);
    }
    await this.ensureLoaded();
    return sessionIds.map((sessionId) => {
      this.syncSessionFromProjCache(sessionId);
      const record = this.sessions.get(sessionId);
      const cleanTitle = record?.pinned
        ? record.title
        : sanitizeModelSessionTitle(record?.title) || undefined;
      return {
        sessionId,
        status: /** @type {const} */ ('fulfilled'),
        value: {
          session: { id: sessionId },
          title: { title: cleanTitle },
        },
      };
    });
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.sweepTimer);
    for (const sessionId of this.pendingDirectSteers.keys()) this.cancelPendingSteers(sessionId);
    if (this.acpIdleTimers) {
      for (const timer of this.acpIdleTimers.values()) clearTimeout(timer);
      this.acpIdleTimers.clear();
    }
    if (this.desktopReconnectTimer) {
      clearTimeout(this.desktopReconnectTimer);
      this.desktopReconnectTimer = null;
    }
    if (this.desktopWs) {
      try {
        this.desktopWs.close();
      } catch {
        // Ignore
      }
      this.desktopWs = null;
    }
    this.desktopMuxConnected = false;
    this.desktopJobStreams?.clear?.();
    this.cancelDesktopHitl?.();
    this.acp?.dispose();
    this.acp = null;
  }
}

Object.assign(DshEngine.prototype, dshDesktopMuxMethods, dshStreamMethods, dshTurnMethods);
