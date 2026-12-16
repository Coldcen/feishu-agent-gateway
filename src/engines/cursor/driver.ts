/**
 * Cursor ACP Engine (`cursor-agent --trust acp`) Driver (`src/engines/cursor.js`).
 *
 * Drives the local Cursor Agent via the standard Agent Client Protocol (ACP JSON-RPC 2.0 over stdio),
 * with automatic fallback to `-p --output-format stream-json` when a custom mock `spawnImpl` is
 * injected by unit tests.
 *
 * Emits the exact `OutboundBridge` & `HitlBridge` event signatures:
 * - `agent/assistant-stream`: `{ agent: { id: sessionId }, frame: { type: 'start' | 'chunk', ... } }`
 * - `session/event`: two arguments `(session, event)` where `session = { id: sessionId, cwd }`
 * - `approval/request`: waterfall event bridged from ACP `session/request_permission`
 *
 * @module src/engines/cursor
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeAtomically } from '../../shared/atomic-write.js';
import { isPlaceholderTitle, sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { resolveDefaultWorkspacePath } from '../../shared/store.js';
import { AcpClient } from '../acp/client.js';
import { AcpSessionEngine, HISTORY_RESCAN_MS, type SessionEngineSpec } from '../acp/session-engine.js';
import { resolveExecutable } from '../detector.js';
import {
  DEFAULT_CURSOR_BINS,
  cursorConfigDir,
  formatCursorLoginMessage,
  inspectCursorCredentials,
  openCursorBrowserLogin,
  parseCursorLoginUrl,
} from './probe.js';

const CURSOR_PREFIX = 'cursor:';

import { DEFAULT_CURSOR_MODELS, DEFAULT_CURSOR_MODES, economicalDefaultContext, economicalDefaultEffort, extractCursorContextFromConfigOptions, extractCursorFastFromConfigOptions, extractCursorModelContext, extractCursorModelEffort, extractCursorReasoningFromConfigOptions, inferCursorModelContext, inferCursorModelReasoning, normalizeCursorFastMode, normalizeCursorMode, resolveKnownModelContextWindow, stripCursorModelVariant } from './models.js';
import { CURSOR_ACP_COMPACT_PRELOAD_CODE } from './preload.js';
import { cursorStreamMethods } from './stream.js';
import { cursorTurnMethods } from './turn.js';

/**
 * Resolve the `cursor-agent` executable path.
 *
 * @param {string} [configured]
 * @returns {string}
 */
function resolveCursorBin(configured) {
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  const found = resolveExecutable(DEFAULT_CURSOR_BINS);
  if (found) return found;
  for (const candidate of DEFAULT_CURSOR_BINS) {
    if (existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'cursor-agent.cmd' : 'cursor-agent';
}

const CURSOR_SPEC: SessionEngineSpec = {
  id: 'cursor',
  prefix: CURSOR_PREFIX,
  label: 'Cursor',
  stateFile: 'cursor-sessions.json',
  plansDir: 'cursor-plans',
  maxLiveConfigKey: 'cursorMaxLiveSessions',
  defaultContextSize: 200_000,
  defaultMode: 'agent',
};

/**
 * Cursor runs one shared `cursor-agent acp` process for every session (`this.acp`), so the
 * per-session client topology of `AcpSessionEngine` is overridden below.
 */
export class CursorEngine extends AcpSessionEngine {
  get spec() {
    return CURSOR_SPEC;
  }

  /**
   * @param {object} options
   * @param {{ info: Function, warn: Function, debug: Function, error: Function }} options.log
   * @param { () => Record<string, any> } options.getConfig
   * @param { (payload: Record<string, any>) => void } options.emitStream
   * @param { (session: Record<string, any>, event?: Record<string, any>) => void } options.emitSessionEvent
   * @param { (request: Record<string, any>) => Promise<string> } [options.requestApproval]
   * @param { (request: Record<string, any>) => Promise<any> } [options.requestQuestion]
   * @param { (workspaceId: string | undefined) => Promise<string | undefined> } [options.resolveWorkspacePath]
   * @param {(sessionId: string, cwd: string) => any} [options.beginWorkspaceTurn]
   * @param {(sessionId: string, cwd: string, seq: number, options?: { touchedFiles?: string[], hadShellCalls?: boolean, hadWriteOrShellCalls?: boolean }) => Promise<any>} [options.captureWorkspaceChanges]
   * @param {NodeJS.ProcessEnv} [options.env]
   * @param {typeof spawn} [options.spawnImpl]
   */
  constructor(options: any = {}) {
    super(options);
    this.onAuthCompleted = options.onAuthCompleted;
    this.onBrowserOpen = options.onBrowserOpen;
    this.discoveredModels = [...DEFAULT_CURSOR_MODELS];
    this.discoveredModes = [...DEFAULT_CURSOR_MODES];
    this.persistedDefaultModel = undefined;
    this.persistedDefaultEffort = undefined;
    this.persistedDefaultContext = undefined;
    this.acp = null;
    /** The model last applied to the shared ACP process, and the boot it was applied in. See `acquireModel`. */
    this.appliedModel = undefined;
    this.appliedModelBoot = 0;
    /** The mode (`chatId:mode`) last applied to the shared ACP process, and the boot it was applied in. */
    this.appliedMode = undefined;
    this.appliedModeBoot = 0;
    /** Number of concurrent turns currently applying model config on the shared ACP process. */
    this.modelHolds = 0;
    this.modelWaiters = [];
    this.cursorAuthCache = undefined;
    this.cursorBrowserLogin = undefined;
    this.pendingAuthPrompts = new Map<string, any>();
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
    return record?.chatId;
  }

  /** Cursor sessions share one process; there is nothing per-session to close or sweep. */
  async closeLive(_sessionId: string): Promise<void> {}

  async sweepIdle(): Promise<void> {}

  launchBlocker(_sessionId?: string): any {
    return undefined;
  }

  formatSetup(_status: any): string {
    return formatCursorLoginMessage();
  }

  /** Unused: Cursor overrides `importHistory` to read the ACP store directly. */
  scanHistory(_now: number): any[] {
    return [];
  }

  isProcessAlive() {
    return Boolean(this.acp?.isAlive());
  }

  /**
   * Learn which models advertise Fast, and refresh the default used by **new** sessions, from
   * Cursor's `cli-config.json`.
   *
   * The file stores one `selectedModel` for the whole CLI. A Feishu turn applies its own session's
   * model through `session/set_config_option`, and Cursor then rewrites this same file. Copying
   * that value onto every session is what made one group's model switch rewrite every other group.
   * Existing sessions keep `record.model`. Only a change that did not come from our own apply
   * moves the default for sessions created afterwards.
   */
  syncCliConfigIfChanged(): void {
    try {
      const cliConfigPath = join(cursorConfigDir(this.env), 'cli-config.json');
      if (!existsSync(cliConfigPath)) return;
      const st = statSync(cliConfigPath);
      if (this._cliConfigMtimeMs && st.mtimeMs <= this._cliConfigMtimeMs) return;
      const isInitialCheck = !this._cliConfigMtimeMs;
      this._cliConfigMtimeMs = st.mtimeMs;
      const raw = JSON.parse(readFileSync(cliConfigPath, 'utf8'));
      this.noteFastParameters(raw);
      const rawModelId = String(
        raw?.selectedModel?.modelId ??
          raw?.model?.displayModelId ??
          raw?.model?.modelId ??
          '',
      ).trim();
      if (!rawModelId) return;
      const cleanModelId = stripCursorModelVariant(rawModelId) || rawModelId;
      const ownWrite =
        this._ownCliModel &&
        cleanModelId === this._ownCliModel &&
        Date.now() - (this._ownCliWriteAt || 0) < 20_000;
      if (ownWrite) return;

      const newerThanFeishu =
        !this._feishuDefaultModelSelectedAt || st.mtimeMs > this._feishuDefaultModelSelectedAt;
      if (newerThanFeishu && (!isInitialCheck || !this.persistedDefaultModel)) {
        this.persistedDefaultModel = cleanModelId;
        // The IDE's current effort, context and Fast toggle are not this gateway's defaults.
        // A new session uses 高, the smallest context window, and Fast off.
        const effort = this.resolveModelDefaultEffort(cleanModelId);
        this.persistedDefaultEffort = effort;
        this.persistedDefaultContext = this.resolveModelDefaultContext(cleanModelId);
      }
    } catch {
      // Ignore unreadable cli-config.json
    }
  }

  /**
   * Remember that the CLI config write we are about to observe came from this process applying
   * one session's model, so it must not become every session's model.
   */
  noteOwnCliConfigWrite(modelId?: string) {
    const clean = stripCursorModelVariant(modelId) || String(modelId ?? '').trim();
    if (clean) this._ownCliModel = clean;
    this._ownCliWriteAt = Date.now();
    try {
      const cliConfigPath = join(cursorConfigDir(this.env), 'cli-config.json');
      if (!existsSync(cliConfigPath)) return;
      this._cliConfigMtimeMs = Math.max(this._cliConfigMtimeMs || 0, statSync(cliConfigPath).mtimeMs);
    } catch {
      // The next sync still ignores this model id for a short window.
    }
  }

  /**
   * Record Fast support from `modelParameters` without touching any session.
   */
  noteFastParameters(raw: any) {
    const table = raw?.modelParameters;
    if (!table || typeof table !== 'object') return;
    for (const [modelId, params] of Object.entries(table)) {
      if (!Array.isArray(params)) continue;
      const fast = params.find((p: any) => String(p?.id ?? '').toLowerCase() === 'fast');
      if (!fast) continue;
      this.rememberFast(modelId, fast.value);
    }
  }

  rememberFast(modelId: string, _defaultFast?: unknown, overwrite = true) {
    const id = stripCursorModelVariant(modelId) || String(modelId ?? '').trim();
    if (!id || id === 'auto') return;
    const mode = 'off';
    if (!this._fastByModel) this._fastByModel = new Map<string, 'on' | 'off'>();
    if (overwrite || !this._fastByModel.has(id)) this._fastByModel.set(id, mode);
    const stored = this._fastByModel.get(id) || mode;
    const model = this.discoveredModels.find((m) => (stripCursorModelVariant(m.id) || m.id) === id);
    if (model) model.fast = { supported: true, paramId: 'fast', defaultFast: stored };
  }

  modelSupportsFast(modelId?: string) {
    const id = stripCursorModelVariant(modelId) || String(modelId ?? '').trim();
    if (!id || id === 'auto' || id.startsWith('auto-')) return false;
    if (this._fastByModel?.has(id)) return true;
    const model = this.discoveredModels.find((m) => (stripCursorModelVariant(m.id) || m.id) === id);
    return Boolean(model?.fast?.supported);
  }

  fastDefaultFor(modelId?: string): 'on' | 'off' | undefined {
    if (!this.modelSupportsFast(modelId)) return undefined;
    return 'off';
  }

  /**
   * Give a session that has never chosen Fast the model's own default, once.
   *
   * @returns {boolean} Whether the record changed and should be persisted.
   */
  ensureSessionFast(record): boolean {
    if (!record || record.fastMode === 'on' || record.fastMode === 'off') return false;
    const def = this.fastDefaultFor(record.model);
    if (!def) return false;
    record.fastMode = def;
    return true;
  }

  /**
   * Look up the discovered default reasoning effort for a Cursor model ID.
   *
   * @param {string} [modelId]
   * @returns {string | undefined}
   */
  resolveModelDefaultEffort(modelId) {
    if (!modelId || modelId === 'auto' || modelId.startsWith('auto-')) return undefined;
    const legacy = extractCursorModelEffort(modelId);
    const cleanId = stripCursorModelVariant(modelId);
    const found = this.discoveredModels.find(
      (m) => m.id === modelId || stripCursorModelVariant(m.id) === cleanId,
    );
    const inferred = found?.reasoning?.efforts?.length
      ? found.reasoning
      : inferCursorModelReasoning(cleanId, found?.reasoning);
    return economicalDefaultEffort(inferred?.efforts) ?? inferred?.defaultEffort ?? legacy;
  }

  /**
   * Look up the discovered default context window option (`"300k"`, `"1m"`, etc.) for a Cursor model ID.
   *
   * @param {string} [modelId]
   * @returns {string | undefined}
   */
  resolveModelDefaultContext(modelId) {
    if (!modelId || modelId === 'auto' || modelId.startsWith('auto-')) return undefined;
    const legacy = extractCursorModelContext(modelId);
    const cleanId = stripCursorModelVariant(modelId);
    const found = this.discoveredModels.find(
      (m) => m.id === modelId || stripCursorModelVariant(m.id) === cleanId,
    );
    const ctx = found?.context ?? inferCursorModelContext(cleanId);
    if (ctx && Array.isArray(ctx.options) && ctx.options.length > 1) {
      return economicalDefaultContext(ctx.options) ?? ctx.defaultContext ?? legacy ?? ctx.options[0]?.id;
    }
    return undefined;
  }

  /**
   * Return `contextOption` only if `modelId` actually supports that tunable context window option.
   * Prevents a `256k` / `300k` option from an earlier model from lingering on a fixed-1M model.
   *
   * @param {string} [modelId]
   * @param {string} [contextOption]
   * @returns {string | undefined}
   */
  validateModelContextOption(modelId, contextOption) {
    if (!contextOption || !modelId || modelId === 'auto' || modelId.startsWith('auto-')) return undefined;
    const cleanId = stripCursorModelVariant(modelId);
    const found = this.discoveredModels.find(
      (m) => m.id === modelId || stripCursorModelVariant(m.id) === cleanId,
    );
    const ctx = found?.context ?? inferCursorModelContext(cleanId);
    if (!ctx || !Array.isArray(ctx.options) || ctx.options.length <= 1) {
      return undefined;
    }
    const matched = ctx.options.find(
      (o) => String(o.id).toLowerCase() === String(contextOption).toLowerCase(),
    );
    return matched ? matched.id : undefined;
  }

  /**
   * Resolve the authoritative context window token count for a session record.
   *
   * @param {Record<string, any>} [record]
   * @returns {number}
   */
  resolveSessionContextWindow(record) {
    const modelId = record?.model || this.persistedDefaultModel || 'auto';
    const cleanId = stripCursorModelVariant(modelId);
    const found = this.discoveredModels.find(
      (m) => m.id === modelId || stripCursorModelVariant(m.id) === cleanId,
    );
    const contextMeta = found?.context ?? inferCursorModelContext(cleanId);
    const activeContextOption =
      this.validateModelContextOption(modelId, record?.contextOption) ||
      this.resolveModelDefaultContext(modelId);
    const resolved = resolveKnownModelContextWindow(
      cleanId,
      found?.contextWindow,
      contextMeta,
      activeContextOption,
    );
    if (resolved && resolved > 0) return resolved;
    return record?.contextSize || 200_000;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = JSON.parse(await readFile(this.file, 'utf8'));
        if (Array.isArray(raw?.models) && raw.models.length > 0) {
          this.discoveredModels = raw.models.map((m) => {
            const cleanId = stripCursorModelVariant(m.id) || m.id;
            const reasoning = inferCursorModelReasoning(m.id, m.reasoning);
            const context = inferCursorModelContext(m.id, m.context);
            const contextWindow = resolveKnownModelContextWindow(cleanId, m.contextWindow, context);
            const entry = {
              ...m,
              id: cleanId,
              ...(contextWindow ? { contextWindow } : {}),
            };
            if (reasoning) {
              entry.reasoning = reasoning;
            } else {
              delete entry.reasoning;
            }
            if (context) {
              entry.context = context;
            } else {
              delete entry.context;
            }
            return entry;
          });
        }
        if (Array.isArray(raw?.modes) && raw.modes.length > 0) {
          this.discoveredModes = raw.modes;
        }
        if (typeof raw?.defaultModel === 'string' && raw.defaultModel) {
          this.persistedDefaultModel = stripCursorModelVariant(raw.defaultModel) || raw.defaultModel;
        }
        if (typeof raw?.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort) {
          this.persistedDefaultEffort = raw.defaultReasoningEffort;
        }
        if (typeof raw?.defaultContextOption === 'string' && raw.defaultContextOption) {
          this.persistedDefaultContext = this.validateModelContextOption(
            this.persistedDefaultModel,
            raw.defaultContextOption,
          );
        }
        const clampedEffort = this.resolveModelDefaultEffort(this.persistedDefaultModel);
        if (clampedEffort) this.persistedDefaultEffort = clampedEffort;
        const clampedContext = this.resolveModelDefaultContext(this.persistedDefaultModel);
        if (clampedContext) this.persistedDefaultContext = clampedContext;
        if (raw && typeof raw.sessions === 'object') {
          for (const [id, record] of Object.entries((raw.sessions) as Record<string, any>)) {
            if (id && record && typeof record === 'object') {
              const rec: any = /** @type {Record<string, any>} */ (record);
              rec.acpLoaded = false;
              rec.acpBootId = 0;
              rec.acpSyncedMode = undefined;
              delete rec.acpSyncedModel;
              if (typeof rec.model === 'string' && rec.model.includes('[')) {
                const legacyEffort = extractCursorModelEffort(rec.model);
                const legacyContext = extractCursorModelContext(rec.model);
                if (legacyEffort && !rec.reasoningEffort) rec.reasoningEffort = legacyEffort;
                if (legacyContext && !rec.contextOption) rec.contextOption = legacyContext;
                rec.model = stripCursorModelVariant(rec.model);
              }
              if (rec.contextOption && !this.validateModelContextOption(rec.model, rec.contextOption)) {
                delete rec.contextOption;
              }
              rec.mode = normalizeCursorMode(rec.mode);
              if (rec.mode !== 'plan') delete rec.pendingPlan;
              if (typeof rec.title === 'string' && !rec.pinned) {
                const cleaned = sanitizeModelSessionTitle(rec.title);
                if (cleaned) rec.title = cleaned;
                else if (isPlaceholderTitle(rec.title)) rec.title = undefined;
              }
              rec.contextSize = this.resolveSessionContextWindow(rec);
              this.sessions.set(id, rec);
              if (rec.chatId) this.rawToPublicId.set(rec.chatId, id);
            }
          }
        }
      } catch {
        // Fresh install or absent file.
      } finally {
        this.importHistory();
        this.loaded = true;
      }
    })();
    return this.loadPromise;
  }

  importHistory(refresh = false) {
    if (this.spawnImpl !== spawn) return;
    const now = Date.now();
    if (!refresh && this.historyScannedAt && now - this.historyScannedAt < HISTORY_RESCAN_MS) return;
    this.historyScannedAt = now;
    try {
      const acpDir = join(cursorConfigDir(this.env), 'acp-sessions');
      if (!existsSync(acpDir)) return;
      const byChatId = new Map<string, any>();
      for (const rec of this.sessions.values()) {
        if (rec?.chatId) byChatId.set(rec.chatId, rec);
      }
      for (const chatId of readdirSync(acpDir)) {
        if (!chatId || chatId.startsWith('.')) continue;
        const sessDir = join(acpDir, chatId);
        const metaFile = join(sessDir, 'meta.json');
        const dbFile = join(sessDir, 'store.db');
        if (!existsSync(metaFile) || !existsSync(dbFile)) continue;
        let meta: any;
        let st;
        try {
          st = statSync(dbFile);
          meta = JSON.parse(readFileSync(metaFile, 'utf8'));
        } catch {
          continue;
        }
        const cwd = typeof meta?.cwd === 'string' && meta.cwd.trim() ? meta.cwd.trim() : '';
        if (!cwd) continue;
        const cleanTitle = sanitizeModelSessionTitle(meta?.title);
        const publicId = `${CURSOR_PREFIX}${chatId}`;
        const existing = this.sessions.get(publicId) ?? byChatId.get(chatId);
        if (existing) {
          if (cleanTitle && !existing.pinned && isPlaceholderTitle(existing.title)) {
            existing.title = cleanTitle;
          }
          if (!existing.cwd) existing.cwd = cwd;
          if (st?.mtimeMs) {
            existing.updatedAt = Math.max(existing.updatedAt || 0, st.mtimeMs);
          }
          continue;
        }
        const updatedAt = st?.mtimeMs || now;
        const record = {
          sessionId: publicId,
          chatId,
          acpBacked: true,
          acpLoaded: false,
          acpBootId: 0,
          external: true,
          cwd,
          title: cleanTitle || undefined,
          model: this.persistedDefaultModel || this.getConfig?.()?.cursorModel || 'auto',
          mode: 'agent',
          createdAt: updatedAt,
          updatedAt,
          messageCount: 1,
          archived: false,
          contextUsedTokens: 0,
          contextSize: 200_000,
          events: [],
        };
        record.contextSize = this.resolveSessionContextWindow(record);
        this.sessions.set(publicId, record);
        this.rawToPublicId.set(chatId, publicId);
      }
    } catch {
      // Ignore unreadable acp-sessions directory
    }
  }

  async persist() {
    const snapshot = Object.fromEntries(
      [...this.sessions.entries()].filter(([, rec]: any) => !rec?.external || rec.touched || rec.pinned),
    );
    const next = this.saveChain.then(() =>
      writeAtomically(
        this.file,
        `${JSON.stringify(
          {
            version: 1,
            ...(this.persistedDefaultModel ? { defaultModel: this.persistedDefaultModel } : {}),
            ...(this.persistedDefaultEffort ? { defaultReasoningEffort: this.persistedDefaultEffort } : {}),
            ...(this.persistedDefaultContext ? { defaultContextOption: this.persistedDefaultContext } : {}),
            models: this.discoveredModels,
            modes: this.discoveredModes,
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

  binPath() {
    return resolveCursorBin(this.getConfig()?.cursorBin);
  }

  ensureCompactPreloadFile() {
    try {
      const dir = join(tmpdir(), 'feishu-cursor-acp-bridge');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'cursor-acp-compact-preload-v7.cjs');
      if (this._compactPreloadFile !== file) {
        writeFileSync(file, CURSOR_ACP_COMPACT_PRELOAD_CODE, 'utf8');
        this._compactPreloadFile = file;
      }
      return file;
    } catch {
      return null;
    }
  }

  getAcpClient() {
    if (this.acp && !this.acp.disposed) return this.acp;
    let acpEnv: NodeJS.ProcessEnv = { ...this.env, NO_OPEN_BROWSER: '1' };
    if (this.spawnImpl === spawn) {
      const preloadFile = this.ensureCompactPreloadFile();
      if (preloadFile) {
        const normalizedPreload = preloadFile.replace(/\\/g, '/');
        const prevOpts = String(this.env?.NODE_OPTIONS ?? '').trim();
        const reqFlag = `--require ${JSON.stringify(normalizedPreload)}`;
        acpEnv = {
          ...acpEnv,
          NODE_OPTIONS:
            prevOpts.includes(preloadFile) || prevOpts.includes(normalizedPreload)
              ? prevOpts
              : `${prevOpts} ${reqFlag}`.trim(),
        };
      }
    }
    this.acp = new AcpClient({
      name: 'cursor',
      command: this.binPath(),
      args: ['--trust', 'acp'],
      env: acpEnv,
      authMethodId: 'cursor_login',
      spawnImpl: this.spawnImpl,
      log: this.log,
      onSessionUpdate: (params) => this.handleAcpSessionUpdate(params),
      onPermissionRequest: (params) => this.handleAcpPermission(params),
      onQuestionRequest: (params) => this.handleAcpQuestion(params),
      onCreatePlan: (params) => this.handleAcpCreatePlan(params),
    });
    return this.acp;
  }

  resetUnauthenticatedAcp() {
    if (this.acp) {
      this.acp.dispose();
      this.acp = null;
    }
    this.appliedModel = undefined;
    this.appliedModelBoot = 0;
    this.appliedMode = undefined;
    this.appliedModeBoot = 0;
    this.sessionAppliedModels?.clear?.();
  }

  async cursorCliLoggedIn(): Promise<boolean | undefined> {
    if (String(this.env?.CURSOR_API_KEY || this.env?.CURSOR_AUTH_TOKEN || '').trim()) return true;
    const cached = this.cursorAuthCache;
    if (cached?.loggedIn === true && Date.now() - cached.at < 5 * 60 * 1000) return true;
    const pending = this.cursorBrowserLogin;
    if (pending?.url && pending.child && pending.child.exitCode == null && !pending.child.killed) {
      return false;
    }
    const isReal = this.spawnImpl === spawn;
    const bin = this.binPath();
    const needsWinCmd = isReal && process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const cmd = needsWinCmd ? this.env?.ComSpec || 'cmd.exe' : bin;
    const args = needsWinCmd ? ['/d', '/s', '/c', `"${bin}" status --format json`] : ['status', '--format', 'json'];
    return await new Promise((resolve) => {
      let child: any;
      try {
        child = this.spawnImpl(cmd, args, {
          env: { ...this.env, NO_OPEN_BROWSER: '1', NO_COLOR: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          ...(needsWinCmd ? { windowsVerbatimArguments: true } : {}),
        });
      } catch {
        resolve(undefined);
        return;
      }
      let text = '';
      let settled = false;
      const finish = (val: boolean | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof val === 'boolean') {
          this.cursorAuthCache = { at: Date.now(), loggedIn: val };
          try {
            this.onAuthStatus?.({
              authenticated: val,
              detail: val ? 'Cursor 登录态正常' : '待登录（发消息将自动跳转浏览器登录）',
            });
          } catch {}
        }
        resolve(val);
      };
      const timer = setTimeout(() => {
        try {
          child?.kill?.();
        } catch {}
        finish(undefined);
      }, 6_000);
      timer.unref?.();
      child?.stdout?.on?.('data', (chunk: Buffer | string) => {
        text += chunk.toString();
      });
      child?.stderr?.on?.('data', (chunk: Buffer | string) => {
        text += chunk.toString();
      });
      child?.on?.('error', () => finish(undefined));
      child?.on?.('close', (code: number | null) => {
        const trimmed = text.trim();
        if (trimmed.startsWith('{')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed?.isAuthenticated === 'boolean') {
              finish(parsed.isAuthenticated);
              return;
            }
          } catch {}
        }
        if (/Not logged in|unauthenticated|Authentication required/i.test(text)) finish(false);
        else if (/Logged in|authenticated/i.test(text) && code === 0) finish(true);
        else finish(undefined);
      });
    });
  }

  async startCursorLoginFlow(fallbackUrl?: string): Promise<{ url?: string; browserOpened?: boolean }> {
    const pending = this.cursorBrowserLogin;
    if (pending?.url && pending.child && pending.child.exitCode == null && !pending.child.killed) {
      return { url: pending.url, browserOpened: false };
    }
    try {
      pending?.child?.kill?.();
    } catch {}
    const opened = openCursorBrowserLogin({
      bin: this.binPath(),
      env: this.env,
      spawnImpl: this.spawnImpl,
      autoOpenBrowser: true,
      onBrowserOpen: this.onBrowserOpen,
    });
    const found = await opened.ready;
    const effectiveUrl = found.url || fallbackUrl;
    this.cursorBrowserLogin = {
      url: effectiveUrl,
      child: opened.child,
      startedAt: Date.now(),
    };
    try {
      this.onAuthStatus?.({
        authenticated: false,
        detail: '正在等待浏览器完成 Cursor 登录',
      });
    } catch {}
    opened.child?.on?.('close', (code: number | null) => {
      if (this.cursorBrowserLogin?.child === opened.child) {
        this.cursorBrowserLogin = undefined;
      }
      if (code === 0) {
        this.cursorAuthCache = { at: Date.now(), loggedIn: true };
        this.resetUnauthenticatedAcp();
        try {
          this.onAuthStatus?.({
            authenticated: true,
            detail: 'Cursor 浏览器登录已完成',
          });
        } catch {}
        const now = Date.now();
        const waiting = [...this.pendingAuthPrompts.values()];
        this.pendingAuthPrompts.clear();
        for (const item of waiting) {
          if (item?.sessionId && now - (item.at || 0) <= 10 * 60_000 && !this.activeTurns.has(item.sessionId)) {
            try {
              void Promise.resolve(this.onAuthCompleted?.({ engine: 'cursor', ...item })).catch(() => {});
            } catch {}
          }
        }
      }
    });
    return { url: effectiveUrl, browserOpened: found.browserOpened };
  }

  async cursorLoginNotice(pendingPrompt?: { sessionId: string; prompt?: string; images?: any[] }, fallbackErrorText?: string): Promise<string> {
    if (pendingPrompt?.sessionId && (pendingPrompt.prompt || pendingPrompt.images?.length)) {
      this.pendingAuthPrompts.set(pendingPrompt.sessionId, {
        ...pendingPrompt,
        at: Date.now(),
      });
      while (this.pendingAuthPrompts.size > 16) {
        this.pendingAuthPrompts.delete(this.pendingAuthPrompts.keys().next().value!);
      }
    }
    const fallbackUrl = fallbackErrorText ? parseCursorLoginUrl(fallbackErrorText) : undefined;
    const res = await this.startCursorLoginFlow(fallbackUrl);
    return formatCursorLoginMessage(res.url ? res : undefined);
  }

  /**
   * Proactively check login state and auto-open the system browser when switching or binding to Cursor
   * in any chat (direct chat or group chat).
   */
  async ensureInteractiveLogin(): Promise<{ authenticated: boolean; url?: string; message?: string }> {
    const staticCred = inspectCursorCredentials({ env: this.env });
    if (staticCred.hasStaticCredentials && this.cursorAuthCache?.loggedIn !== false) {
      return { authenticated: true };
    }
    const loggedIn = await this.cursorCliLoggedIn();
    if (loggedIn !== false) return { authenticated: true };
    const login = await this.startCursorLoginFlow();
    return {
      authenticated: false,
      ...(login.url ? { url: login.url } : {}),
      message: formatCursorLoginMessage(login.url ? login : undefined),
    };
  }

  /** Cursor shares one adapter process across sessions, so a message warms that process, not a session. */
  prewarmSession(_sessionId: string): void {
    void this.warmup().catch(() => {});
  }

  /**
   * Pre-warm the Cursor ACP subprocess in the background so the first turn or model discovery is instant.
   * Never spawns a blind background `authenticate` loop when no local Cursor credentials exist yet.
   */
  async warmup() {
    if (this.spawnImpl !== spawn) return;
    if (this.env?.NODE_ENV === 'test' || process.env.NODE_ENV === 'test') return;
    if (this.acp?.isAlive()) return;
    if (this.cursorBrowserLogin?.child && this.cursorBrowserLogin.child.exitCode == null) return;
    if (!inspectCursorCredentials({ env: this.env }).hasStaticCredentials) return;
    if (this._warmupPromise) return this._warmupPromise;
    this._warmupPromise = (async () => {
      try {
        await this.ensureLoaded();
        const client = this.getAcpClient();
        await client.ensureReady();
        const avail = await client.request('cursor/list_available_models', {}, 8_000).catch(() => null);
        if (Array.isArray(avail?.models) && avail.models.length > 0) {
          this.ingestAvailableModels(avail.models);
          await this.persist();
        } else if (this.discoveredModels.length === 0) {
          const cwd = resolveDefaultWorkspacePath({ configured: this.getConfig()?.defaultWorkspace, env: this.env });
          const probe = await client.sessionNew({ cwd, mcpServers: [] }).catch(() => null);
          if (probe) {
            this.ingestSessionMetadata(probe, client.bootId);
            await this.persist();
          }
        }
      } catch (error) {
        this.log?.debug?.('Cursor ACP background warmup failed', {
          error: String(error?.message ?? error),
        });
      } finally {
        this._warmupPromise = undefined;
      }
    })();
    return this._warmupPromise;
  }

  /**
   * Ingest detailed model list from `cursor/list_available_models` when supported by `cursor-agent`.
   *
   * @param {any[]} models
   */
  ingestAvailableModels(models) {
    if (!Array.isArray(models) || models.length === 0) return;
    const prevById = new Map<any, any>(
      this.discoveredModels.map((m) => [stripCursorModelVariant(m.id) || m.id, m]),
    );
    const updated: any[] = [];
    for (const m of models) {
      const rawId = String(m?.value ?? m?.modelId ?? m?.id ?? '').trim();
      if (!rawId) continue;
      const id = stripCursorModelVariant(rawId) || rawId;
      const prev: any = prevById.get(id);
      const reasoning = Array.isArray(m?.configOptions)
        ? extractCursorReasoningFromConfigOptions(m.configOptions)
        : prev?.reasoning;
      const context = Array.isArray(m?.configOptions)
        ? extractCursorContextFromConfigOptions(m.configOptions)
        : inferCursorModelContext(id, prev?.context);
      const contextWindow = resolveKnownModelContextWindow(
        id,
        Number(m?.contextTokenLimit) || prev?.contextWindow,
        context,
      );
      const fast = Array.isArray(m?.configOptions)
        ? extractCursorFastFromConfigOptions(m.configOptions)
        : prev?.fast;
      if (fast?.supported) this.rememberFast(id, fast.defaultFast, false);
      const storedFast = this._fastByModel?.get(id);
      const fastMeta = fast?.supported
        ? { ...fast, defaultFast: storedFast || fast.defaultFast }
        : prev?.fast?.supported
          ? prev.fast
          : undefined;
      const entry = {
        id,
        name: String(m?.name ?? prev?.name ?? id),
        provider: 'cursor',
        ...(m?.description || prev?.description ? { description: String(m?.description ?? prev?.description) } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(context ? { context } : {}),
        ...(fastMeta ? { fast: fastMeta } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      };
      updated.push(entry);
    }
    if (updated.length > 0) {
      this.discoveredModels = updated;
      this._catalogSynced = true;
    }
  }

  /**
   * @param {any} result A `session/new` / `session/load` result or a `config_option_update`.
   * @param {number} [bootId] Given for a new/load result: its `currentModelId` is the process's model.
   */
  ingestSessionMetadata(result, bootId?) {
    if (!result || typeof result !== 'object') return;
    const prevById = new Map<any, any>(
      this.discoveredModels.map((m) => [stripCursorModelVariant(m.id) || m.id, m]),
    );
    if (bootId && typeof result.models?.currentModelId === 'string' && result.models.currentModelId) {
      this.appliedModel = stripCursorModelVariant(result.models.currentModelId) || result.models.currentModelId;
      this.appliedModelBoot = bootId;
    }
    if (Array.isArray(result.models?.availableModels) && result.models.availableModels.length > 0) {
      this.discoveredModels = result.models.availableModels.map((m) => {
        const rawId = String(m.modelId ?? m.id);
        const id = stripCursorModelVariant(rawId) || rawId;
        const prev: any = prevById.get(id);
        const reasoning = inferCursorModelReasoning(rawId, m.reasoning ?? prev?.reasoning);
        const context = inferCursorModelContext(rawId, m.context ?? prev?.context);
        const contextWindow = resolveKnownModelContextWindow(id, m.contextWindow ?? prev?.contextWindow, context);
        return {
          id,
          name: String(m.name ?? prev?.name ?? id),
          provider: 'cursor',
          ...(m.description || prev?.description ? { description: m.description ?? prev?.description } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(context ? { context } : {}),
          ...(contextWindow ? { contextWindow } : {}),
        };
      });
    }
    if (Array.isArray(result.modes?.availableModes) && result.modes.availableModes.length > 0) {
      this.discoveredModes = result.modes.availableModes.map((m) => ({
        id: String(m.id),
        name: String(m.name ?? m.id),
        description: m.description,
      }));
    }
    if (Array.isArray(result.configOptions)) {
      let currentModelValue;
      for (const opt of result.configOptions) {
        if (opt?.id === 'model' && Array.isArray(opt.options) && opt.options.length > 0) {
          currentModelValue = opt.currentValue;
          this.discoveredModels = opt.options.map((o) => {
            const rawId = String(o.value);
            const id = stripCursorModelVariant(rawId) || rawId;
            const prev: any = prevById.get(id);
            const reasoning = inferCursorModelReasoning(rawId, o.reasoning ?? prev?.reasoning);
            const context = inferCursorModelContext(rawId, o.context ?? prev?.context);
            const contextWindow = resolveKnownModelContextWindow(id, o.contextWindow ?? prev?.contextWindow, context);
            return {
              id,
              name: String(o.name ?? prev?.name ?? id),
              provider: 'cursor',
              ...(o.description || prev?.description ? { description: o.description ?? prev?.description } : {}),
              ...(reasoning ? { reasoning } : {}),
              ...(context ? { context } : {}),
              ...(contextWindow ? { contextWindow } : {}),
            };
          });
        }
        if (opt?.id === 'mode' && Array.isArray(opt.options) && opt.options.length > 0) {
          this.discoveredModes = opt.options.map((o) => ({
            id: String(o.value),
            name: String(o.name ?? o.value),
            description: o.description,
          }));
        }
      }
      const extractedReasoning = extractCursorReasoningFromConfigOptions(result.configOptions);
      const extractedContext = extractCursorContextFromConfigOptions(result.configOptions);
      const extractedFast = extractCursorFastFromConfigOptions(result.configOptions);
      const rawTargetId = currentModelValue || this.appliedModel;
      const targetId = rawTargetId ? stripCursorModelVariant(rawTargetId) || rawTargetId : undefined;
      if (targetId) {
        const matched = this.discoveredModels.find(
          (m) => m.id === targetId || stripCursorModelVariant(m.id) === targetId,
        );
        if (matched) {
          if (extractedReasoning) {
            matched.reasoning = extractedReasoning;
          } else if (result.configOptions.some((o) => o?.id === 'model' || o?.id === 'mode')) {
            delete matched.reasoning;
          }
          if (extractedContext) {
            matched.context = extractedContext;
          } else if (result.configOptions.some((o) => o?.id === 'model' || o?.id === 'mode')) {
            delete matched.context;
          }
          if (extractedFast?.supported) {
            matched.fast = extractedFast;
            this.rememberFast(targetId, extractedFast.defaultFast, false);
          }
          const cw = resolveKnownModelContextWindow(matched.id, matched.contextWindow, matched.context);
          if (cw) matched.contextWindow = cw;
        }
      }
    }
  }

  async create(request: any = {}) {
    await this.ensureLoaded();
    this.syncCliConfigIfChanged();
    let cwd = request.cwd;
    if (!cwd && request.workspaceId && this.resolveWorkspacePath) {
      cwd = await this.resolveWorkspacePath(request.workspaceId).catch(() => undefined);
    }
    if (!cwd) {
      cwd = resolveDefaultWorkspacePath({ configured: this.getConfig()?.defaultWorkspace, env: this.env });
    }

    let chatId = '';
    let acpBacked = false;
    let acpBootId = 0;
    let currentModel =
      request.model || this.persistedDefaultModel || this.getConfig()?.cursorModel || 'auto';
    let currentMode = normalizeCursorMode(request.mode || request.agentPreset || 'agent');

    if (this.spawnImpl === spawn && this.acp?.isAlive()) {
      try {
        const client = this.getAcpClient();
        const created = await client.sessionNew({ cwd, mcpServers: [] });
        if (created?.sessionId) {
          chatId = created.sessionId;
          acpBacked = true;
          acpBootId = client.bootId;
        }
        this.ingestSessionMetadata(created, client.bootId);
        if (
          created?.models?.currentModelId &&
          !request.model &&
          !this.persistedDefaultModel &&
          !this.getConfig()?.cursorModel
        ) {
          currentModel = stripCursorModelVariant(created.models.currentModelId) || created.models.currentModelId;
        }
        // Never inherit `created.modes.currentModeId` from the shared ACP process when the caller
        // did not explicitly ask for a mode: another session in `plan` mode would otherwise infect
        // every newly created session with `plan` mode.
        if (acpBacked && chatId) {
          const initTasks: any[] = [];
          const createdMode = created?.modes?.currentModeId ? normalizeCursorMode(created.modes.currentModeId) : 'agent';
          if (currentMode !== createdMode) {
            initTasks.push(
              client
                .sessionSetConfigOption({ sessionId: chatId, configId: 'mode', value: currentMode })
                .catch(() => {}),
              client
                .request('session/set_mode', { sessionId: chatId, modeId: currentMode }, 10_000)
                .catch(() => {}),
            );
          }
          if (initTasks.length > 0) await Promise.all(initTasks);
          this.appliedMode = `${chatId}:${currentMode}`;
          this.appliedModeBoot = client.bootId;
        }
      } catch (error) {
        this.log?.debug?.('Cursor ACP session/new fallback to local UUID', {
          error: String(error?.message ?? error),
        });
      }
    } else if (this.spawnImpl === spawn) {
      // Cold ACP subprocess: do not block session creation on a 3–8 s child spawn + auth handshake.
      // Return a lazy session immediately (`acpBacked = false`, bound on first `prompt()`) and warm up ACP in the background.
      void this.warmup().catch(() => {});
    }
    if (!chatId) chatId = randomUUID();

    const sessionId = `${CURSOR_PREFIX}${chatId}`;
    this.rawToPublicId.set(chatId, sessionId);
    const now = Date.now();
    const initialEffort = request.reasoningEffort || this.resolveModelDefaultEffort(currentModel);
    const initialContextOption =
      request.contextOption || this.resolveModelDefaultContext(currentModel);
    const requestedFast = normalizeCursorFastMode(request.fast);
    const initialFast = requestedFast && this.modelSupportsFast(currentModel)
      ? requestedFast
      : this.fastDefaultFor(currentModel);
    const record = {
      sessionId,
      chatId,
      acpBacked,
      acpLoaded: acpBacked,
      acpBootId,
      acpSyncedMode: acpBacked ? currentMode : undefined,
      cwd,
      workspaceId: request.workspaceId,
      title: request.title,
      model: currentModel,
      ...(initialEffort ? { reasoningEffort: initialEffort } : {}),
      ...(initialContextOption ? { contextOption: initialContextOption } : {}),
      ...(initialFast ? { fastMode: initialFast } : {}),
      mode: currentMode,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      archived: false,
      contextUsedTokens: 0,
      contextSize: 200_000,
      events: [],
    };
    record.contextSize = this.resolveSessionContextWindow(record);
    this.sessions.set(sessionId, record);
    await this.persist();
    return { sessionId };
  }

  /**
   * Light-weight header check used by `SessionRouter.sessionExists`.
   *
   * @param {string} sessionId
   */
  async observeSession(sessionId) {
    await this.ensureLoaded();
    this.syncCliConfigIfChanged();
    let record = this.sessions.get(sessionId);
    if (!record) {
      this.importHistory();
      record = this.sessions.get(sessionId);
    }
    if (!record) {
      const err: any = /** @type {Error & { code?: string }} */ (new Error(`Cursor session not found: ${sessionId}`));
      err.code = 'NOT_FOUND';
      throw err;
    }
    const rawEvents = Array.isArray(record.events) ? record.events : [];
    const loggedUsers = rawEvents.filter((e) => e?.type === 'user/message').length;
    const missingUsers = Math.max(0, (record.messageCount ?? 0) - loggedUsers);
    const syntheticUsers = Array.from({ length: missingUsers }, () => ({
      type: 'user/message',
      data: { content: [{ type: 'text', text: '' }] },
    }));
    if (this.ensureSessionFast(record)) void this.persist();
    if (!record.contextMeasured) await this.refreshContext(record);
    const usedTokens = record.contextUsedTokens || 0;
    const contextWindow = record.contextMeasured && record.contextSize > 0
      ? record.contextSize
      : this.resolveSessionContextWindow(record);
    const reasoningEffort = record.reasoningEffort || this.resolveModelDefaultEffort(record.model);
    const contextOption =
      this.validateModelContextOption(record.model, record.contextOption) ||
      this.resolveModelDefaultContext(record.model);
    const fast = record.fastMode === 'on' || record.fastMode === 'off' ? record.fastMode : undefined;
    const selObj = {
      provider: 'cursor',
      model: record.model || 'auto',
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextOption ? { contextOption } : {}),
      ...(fast ? { fast } : {}),
    };
    return {
      header: {
        cwd: record.cwd,
        createdAt: new Date(record.createdAt || Date.now()).toISOString(),
        updatedAt: new Date(record.updatedAt || record.createdAt || Date.now()).toISOString(),
        title: record.title,
      },
      projections: {
        values: {
          agentPreset: record.mode || 'agent',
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
            provider: 'cursor',
            model: record.model || 'auto',
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(contextOption ? { contextOption } : {}),
            ...(fast ? { fast } : {}),
            inputTokens: usedTokens,
            contextWindow,
          },
        },
      ],
      [Symbol.dispose]() {},
    };
  }

  /**
   * Full inspection used by `/status`, `/model`, `/mode`, `/workspace`, and title resolution.
   *
   * @param {string} sessionId
   */
  async inspect(sessionId) {
    await this.ensureLoaded();
    this.syncCliConfigIfChanged();
    const record = this.sessions.get(sessionId);
    if (!record) {
      const err: any = /** @type {Error & { code?: string }} */ (new Error(`Cursor session not found: ${sessionId}`));
      err.code = 'NOT_FOUND';
      throw err;
    }
    if (this.ensureSessionFast(record)) void this.persist();
    if (!record.contextMeasured) await this.refreshContext(record);
    const reasoningEffort = record.reasoningEffort || this.resolveModelDefaultEffort(record.model);
    const contextOption =
      this.validateModelContextOption(record.model, record.contextOption) ||
      this.resolveModelDefaultContext(record.model);
    const fast = record.fastMode === 'on' || record.fastMode === 'off' ? record.fastMode : undefined;
    const contextWindow = record.contextMeasured && record.contextSize > 0
      ? record.contextSize
      : this.resolveSessionContextWindow(record);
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
          providerId: 'cursor',
          modelId: record.model || 'auto',
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(contextOption ? { contextOption } : {}),
          ...(fast ? { fast } : {}),
        },
        presetId: record.mode || 'agent',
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
            provider: 'cursor',
            model: record.model || 'auto',
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(contextOption ? { contextOption } : {}),
            ...(fast ? { fast } : {}),
            inputTokens: record.contextUsedTokens || 0,
            contextWindow,
          },
        },
      ],
    };
  }

  /**
   * Projections for `/workspace` and `/resume`.
   */
  async projections({ refreshHistory = false }: { refreshHistory?: boolean } = {}) {
    await this.ensureLoaded();
    this.importHistory(refreshHistory);
    const list: any[] = [];
    for (const record of this.sessions.values()) {
      if (record.archived) continue;
      list.push({
        sessionId: record.sessionId,
        cwd: record.cwd,
        title: record.title ? `[Cursor] ${record.title.replace(/^\[Cursor\]\s*/i, '')}` : '[Cursor] 会话',
        updatedAt: new Date(record.updatedAt || record.createdAt || Date.now()).toISOString(),
        createdAt: new Date(record.createdAt || Date.now()).toISOString(),
        messageCount: record.messageCount ?? 0,
        activeTurnId: this.activeTurns.get(record.sessionId)?.turnId,
        model: record.model || 'auto',
        provider: 'cursor',
        engine: 'cursor',
        totalTokens: record.contextUsedTokens || 0,
      });
    }
    return list;
  }

  /**
   * Rename a Cursor session and notify group title sync.
   *
   * @param {string} sessionId
   * @param {string} title
   */
  async rename(sessionId, title) {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.title = String(title ?? '').trim();
    record.pinned = true;
    record.updatedAt = Date.now();
    await this.persist();
    this.emitSessionEvent?.(
      { id: sessionId, cwd: record.cwd },
      {
        type: 'session/title',
        seq: this.seqCounter++,
        data: { title: record.title, source: 'manual' },
      },
    );
  }

  /**
   * Archive a Cursor session and stop any active turn.
   *
   * @param {string} sessionId
   */
  async archive(sessionId) {
    await this.ensureLoaded();
    this.abort(sessionId);
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.archived = true;
    record.pinned = true;
    record.updatedAt = Date.now();
    await this.persist();
  }

  /**
   * Unarchive a Cursor session.
   *
   * @param {string} sessionId
   */
  async unarchive(sessionId) {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.archived = false;
    record.updatedAt = Date.now();
    await this.persist();
  }

  /**
   * Read title snapshots for a batch of Cursor sessions (`sessionQuery.readTitleSnapshots` shape).
   *
   * @param {string[]} sessionIds
   */
  async readTitleSnapshots(sessionIds) {
    await this.ensureLoaded();
    if (sessionIds.some((id) => {
      const r = this.sessions.get(id);
      return !r || (!r.pinned && isPlaceholderTitle(r.title));
    })) {
      this.importHistory();
    }
    return sessionIds.map((sessionId) => {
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

  /**
   * Select a model (and/or reasoning effort and context window option) for a Cursor session via ACP `session/set_config_option`.
   *
   * @param {any} sessionId
   * @param {any} [selection]
   */
  async selectModel(sessionId, selection) {
    await this.ensureLoaded();
    const id = typeof sessionId === 'object' ? sessionId?.sessionId : sessionId;
    const rawSel = selection ?? (typeof sessionId === 'object' ? sessionId : undefined);
    const record = this.sessions.get(id);
    if (!record) return { applied: false };
    let model;
    let reasoningEffort;
    let contextOption;
    let fast;
    if (typeof rawSel === 'string') {
      model = rawSel.replace(/^cursor\//, '');
    } else if (typeof rawSel === 'object' && rawSel !== null) {
      const m = String(rawSel.model ?? rawSel.modelId ?? rawSel.id ?? '').replace(/^cursor\//, '');
      if (m) model = m;
      const eff = String(rawSel.reasoningEffort ?? rawSel.effort ?? '').trim();
      if (eff) reasoningEffort = eff;
      const ctx = String(rawSel.contextOption ?? rawSel.contextWindowOption ?? rawSel.context ?? '').trim();
      if (ctx) contextOption = ctx;
      if (rawSel.fast != null) fast = rawSel.fast;
    }
    if (model && model.includes('[')) {
      const legacyEff = extractCursorModelEffort(model);
      const legacyCtx = extractCursorModelContext(model);
      if (legacyEff && !reasoningEffort) reasoningEffort = legacyEff;
      if (legacyCtx && !contextOption) contextOption = legacyCtx;
      model = stripCursorModelVariant(model);
    }
    const modelChanged = Boolean(model && model !== record.model);
    if (model) {
      record.model = model;
    } else if (!record.model) {
      record.model = this.persistedDefaultModel || 'auto';
    }
    if (reasoningEffort) {
      record.reasoningEffort = reasoningEffort;
    } else if (modelChanged) {
      record.reasoningEffort = this.resolveModelDefaultEffort(record.model);
    }
    if (contextOption) {
      record.contextOption = contextOption;
    } else if (modelChanged) {
      const defaultCtx = this.resolveModelDefaultContext(record.model);
      if (defaultCtx) record.contextOption = defaultCtx;
      else delete record.contextOption;
    }
    const normalizedFast = normalizeCursorFastMode(fast);
    if (normalizedFast && this.modelSupportsFast(record.model)) {
      record.fastMode = normalizedFast;
    } else if (modelChanged) {
      const defaultFast = this.fastDefaultFor(record.model);
      if (defaultFast) record.fastMode = defaultFast;
      else delete record.fastMode;
    }
    record.contextSize = this.resolveSessionContextWindow(record);
    record.updatedAt = Date.now();
    record._feishuModelSelectedAt = record.updatedAt;
    await this.persist();

    // Recorded, not sent: Cursor's model is process-wide, so sending it now would switch every other
    // session too. The session's next turn applies it; see `acquireModel`.
    const resolved = record.model || 'auto';
    const resolvedEffort = record.reasoningEffort || this.resolveModelDefaultEffort(resolved);
    const resolvedContext = record.contextOption || this.resolveModelDefaultContext(resolved);
    const resolvedFast = record.fastMode === 'on' || record.fastMode === 'off' ? record.fastMode : undefined;
    return {
      applied: true,
      model: resolved,
      ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
      ...(resolvedContext ? { contextOption: resolvedContext } : {}),
      ...(resolvedFast ? { fast: resolvedFast } : {}),
      contextWindow: record.contextSize,
      selected: {
        provider: 'cursor',
        model: resolved,
        ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
        ...(resolvedContext ? { contextOption: resolvedContext } : {}),
        ...(resolvedFast ? { fast: resolvedFast } : {}),
        contextWindow: record.contextSize,
      },
    };
  }

  /**
   * Select a mode (`agent` | `plan` | `ask`) for a Cursor session via ACP `session/set_config_option`.
   *
   * @param {string} sessionId
   * @param {string} modeId
   */
  async selectMode(sessionId, modeId) {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return { applied: false };
    const normalized = normalizeCursorMode(modeId);
    record.mode = normalized;
    if (normalized !== 'plan') {
      record.pendingPlan = undefined;
    }
    record.acpSyncedMode = undefined;
    this.appliedMode = undefined;
    record.updatedAt = Date.now();
    await this.persist();

    try {
      const client = this.getAcpClient();
      const otherTurnActive =
        this.activeTurns.size > 0 && !(this.activeTurns.size === 1 && this.activeTurns.has(sessionId));
      if (
        !otherTurnActive &&
        client.isAlive() &&
        record.chatId &&
        record.acpLoaded &&
        record.acpBootId === client.bootId
      ) {
        const targetChatId = record.chatId;
        const targetBootId = client.bootId;
        void Promise.all([
          client
            .sessionSetConfigOption({
              sessionId: targetChatId,
              configId: 'mode',
              value: normalized,
            })
            .catch(() => {}),
          client
            .request('session/set_mode', { sessionId: targetChatId, modeId: normalized }, 10_000)
            .catch(() => {}),
        ]).then(() => {
          if (record.mode === normalized && record.acpBootId === targetBootId) {
            record.acpSyncedMode = normalized;
            this.appliedMode = `${targetChatId}:${normalized}`;
            this.appliedModeBoot = targetBootId;
          }
        });
      }
    } catch {
      // Will be synced on next prompt()
    }
    return { applied: true, mode: normalized };
  }

  /**
   * Return available Cursor models (динамически populated from ACP `cursor/list_available_models` and `session/new`).
   */
  modelCatalog() {
    return this.discoveredModels.map((item) => {
      const cleanId = stripCursorModelVariant(item.id) || item.id;
      const reasoning = inferCursorModelReasoning(item.id, item.reasoning);
      const context = inferCursorModelContext(item.id, item.context);
      const contextWindow = resolveKnownModelContextWindow(cleanId, item.contextWindow, context);
      const fast = item.fast?.supported
        ? { ...item.fast, defaultFast: 'off' as const }
        : this._fastByModel?.has(cleanId)
          ? { supported: true, paramId: 'fast', defaultFast: 'off' as const }
          : undefined;
      return {
        id: cleanId,
        name: item.name,
        provider: 'cursor',
        ...(item.description ? { description: item.description } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(context ? { context } : {}),
        ...(fast ? { fast } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      };
    });
  }

  /**
   * Dynamically fetch and refresh the Cursor model catalog from ACP `cursor/list_available_models`
   * when running against a live `cursor-agent` subprocess.
   */
  async fetchModelCatalog() {
    await this.ensureLoaded();
    this.syncCliConfigIfChanged();
    const now = Date.now();
    const needsSync =
      !this._catalogSynced ||
      this.discoveredModels.some(
        (m) =>
          m.id.includes('[') ||
          !m.contextWindow ||
          (m.reasoning?.efforts?.length === 1 && !['true', 'false'].includes(m.reasoning.efforts[0]?.id)),
      );
    if (this.spawnImpl === spawn) {
      if (!this.acp?.isAlive()) {
        if (needsSync) void this.warmup().catch(() => {});
        return this.modelCatalog();
      }
      if (needsSync || now - (this._lastCatalogRefreshAt || 0) > 10_000) {
        this._lastCatalogRefreshAt = now;
        try {
          const client = this.getAcpClient();
          const avail: any = await Promise.race([
            (async () => {
              await client.ensureReady();
              return client.request('cursor/list_available_models', {}, 4_000).catch(() => null);
            })(),
            new Promise((resolve) => setTimeout(() => resolve(null), 800).unref?.()),
          ]);
          if (Array.isArray(avail?.models) && avail.models.length > 0) {
            this.ingestAvailableModels(avail.models);
            void this.persist().catch(() => {});
          }
        } catch (error) {
          this.log?.debug?.('Cursor fetchModelCatalog dynamic refresh skipped', {
            error: String(error?.message ?? error),
          });
        }
      }
    }
    return this.modelCatalog();
  }

  /**
   * Return available Cursor modes (`agent`, `plan`, `ask`).
   */
  /** What a new Cursor session runs on before the user picks a model. */
  defaultModelSelection() {
    const model = this.persistedDefaultModel || this.getConfig?.()?.cursorModel || 'auto';
    const effort = this.resolveModelDefaultEffort?.(model);
    return { provider: 'cursor', model, ...(effort ? { reasoningEffort: effort } : {}) };
  }

  modeCatalog() {
    return this.discoveredModes;
  }

  /**
   * Cancel an in-flight ACP turn via `session/cancel`.
   *
   * @param {string} sessionId
   */

  dispose() {
    clearInterval(this.sweepTimer);
    try {
      this.cursorBrowserLogin?.child?.kill?.();
    } catch {}
    this.cursorBrowserLogin = undefined;
    this.pendingAuthPrompts.clear();
    this.acp?.dispose();
    this.acp = null;
  }
}

Object.assign(CursorEngine.prototype, cursorStreamMethods, cursorTurnMethods);
