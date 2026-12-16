/**
 * Antigravity CLI ACP engine (`src/engines/antigravity/driver.ts`).
 *
 * One `agy acp` subprocess per live session; the CLI is the ACP agent itself. Cold create returns a
 * local `antigravity:<uuid>`; the first prompt runs `session/resume` (falling back to `session/load`)
 * or `session/new`.
 *
 * Verified against `agy` 1.5.20:
 * - Login: `agy acp` reuses OS keyring OAuth (`agy acp --login`), `GEMINI_API_KEY`, or Vertex ADC
 *   directly without an explicit `authenticate` RPC. Auth failures surface as `-32000` /
 *   unauthenticated errors and are turned into setup instructions.
 * - Config: `mode` (`default`, `accept-edits`, `auto`, `plan`), `model` (base model ids), and
 *   per-model `thought_level` (`low`, `medium`, `high`, `xhigh`; absent on orchestrator models).
 * - Usage: `usage_update` pushes `{ used, size }` (1M window) and `session/prompt` returns
 *   `usage` (`inputTokens`, `outputTokens`, `totalTokens`), where `totalTokens` is the turn-cumulative
 *   sum across all tool-calling iterations rather than the active context occupancy. Actual window
 *   occupancy is read from the last `PLANNER_RESPONSE` in
 *   `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl`.
 * - Sessions: `session/resume` restores a session without replaying history and returns current
 *   `configOptions`; `session/close` releases it cleanly.
 * - History: `~/.gemini/antigravity-cli/conversation_summaries.db` (`conversation_summaries` table).
 *
 * @module src/engines/antigravity/driver
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { withToolchainPath } from '../../shared/toolchain.js';
import { AcpClient } from '../acp/client.js';
import { AcpSessionEngine, BUSY_WINDOW_MS } from '../acp/session-engine.js';
import { ANTIGRAVITY_PREFIX } from '../catalog.js';
import { resolveExecutable } from '../contract.js';
import { isEngineAuthError } from '../diagnostics.js';
import { clampExpensiveDefaultEffort, isExpensiveEffort } from '../shared/models.js';
import {
  ANTIGRAVITY_DEFAULT_CONTEXT,
  ANTIGRAVITY_MODES,
  DEFAULT_ANTIGRAVITY_MODELS,
  enrichAntigravityModel,
  normalizeAntigravityEfforts,
  normalizeAntigravityMode,
} from './models.js';
import {
  antigravityConversationsDb,
  antigravityHomeDir,
  antigravitySetupSteps,
  DEFAULT_ANTIGRAVITY_BINS,
  formatAntigravitySetup,
  probeAntigravityAgent,
} from './probe.js';

const ANTIGRAVITY_SPEC = {
  id: 'antigravity',
  prefix: ANTIGRAVITY_PREFIX,
  label: 'Antigravity',
  stateFile: 'antigravity-sessions.json',
  plansDir: 'antigravity-plans',
  maxLiveConfigKey: 'antigravityMaxLiveSessions',
  defaultContextSize: ANTIGRAVITY_DEFAULT_CONTEXT,
  defaultMode: 'default',
};

const HISTORY_MAX_ROWS = 500;
const CATALOG_PROBE_TIMEOUT_MS = 45_000;
const CATALOG_PROBE_RETRY_MS = 60_000;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/**
 * Read the actual single-request context window occupancy from the last `PLANNER_RESPONSE` row of
 * `agy`'s transcript (`input_tokens + cache_read_tokens + cache_creation_tokens + output_tokens`).
 *
 * `agy acp`'s `session/prompt` `result.usage.totalTokens` sums every tool-calling LLM call in the
 * turn (often exceeding 1M when the real context is ~20%), so the transcript's last response is the
 * ground-truth occupancy.
 */
function readAntigravityTranscriptContext(filePath: string): number | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return undefined;
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    fd = openSync(filePath, 'r');
    readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"PLANNER_RESPONSE"')) continue;
      try {
        const row = JSON.parse(lines[i]);
        if (row?.type !== 'PLANNER_RESPONSE') continue;
        const input = Number(row.input_tokens ?? 0);
        const cacheRead = Number(row.cache_read_tokens ?? 0);
        const cacheCreate = Number(row.cache_creation_tokens ?? 0);
        const output = Number(row.output_tokens ?? 0);
        if (![input, cacheRead, cacheCreate, output].every(Number.isFinite)) continue;
        const total = input + cacheRead + cacheCreate + output;
        if (total > 0) return total;
      } catch {
        // Partial first line cut by the tail window; an earlier complete row may still parse.
      }
    }
  } catch {
    // Transcript not written yet or unreadable.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}

const localRequire = createRequire(import.meta.url);
let cachedSqliteMod: any;

function loadSqliteSync(): any {
  if (cachedSqliteMod !== undefined) return cachedSqliteMod;
  const origWarn = process.emitWarning;
  process.emitWarning = ((warning: any, ...args: any[]) => {
    const msg = typeof warning === 'string' ? warning : warning?.message;
    if (typeof msg === 'string' && msg.includes('SQLite is an experimental feature')) return;
    return (origWarn as any).call(process, warning, ...args);
  }) as typeof process.emitWarning;
  try {
    cachedSqliteMod = localRequire('node:sqlite');
  } catch {
    cachedSqliteMod = null;
  } finally {
    process.emitWarning = origWarn;
  }
  return cachedSqliteMod;
}

function parseWorkspaceUri(rawUris: unknown): string | undefined {
  if (typeof rawUris !== 'string' || !rawUris.trim()) return undefined;
  try {
    const parsed = JSON.parse(rawUris);
    const first = Array.isArray(parsed) ? parsed.find((u) => typeof u === 'string' && u.trim()) : undefined;
    if (!first) return undefined;
    if (/^file:\/\//i.test(first)) {
      try {
        return fileURLToPath(first);
      } catch {
        return first.replace(/^file:\/\//i, '');
      }
    }
    return first;
  } catch {
    return undefined;
  }
}

function parseAntigravityTimestamp(raw: unknown, fallback: number): number {
  const text = String(raw ?? '').trim();
  if (!text || text.startsWith('0001-01-01')) return fallback;
  // Normalize Go timestamps like `2026-12-01 06:28:19.159019127+00:00` to JS-parseable ISO.
  const normalized = text.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function stripGatewayHint(raw: unknown): string {
  return (
    String(raw ?? '')
      .replace(/<system[-_]reminder\b[^>]*>[\s\S]*?(?:<\/system[-_]reminder>|$)/giu, ' ')
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  );
}

/**
 * Scan local `agy` sessions from `conversation_summaries.db`.
 *
 * Filters out nested subagent conversations and blank probe sessions (no steps and no title).
 */
export function scanAntigravitySessions(dbPath: string, { now = Date.now() }: { now?: number } = {}): any[] {
  if (!dbPath || !existsSync(dbPath)) return [];
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) return [];
  let db: any;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const rows =
      db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
                  not_fully_idle, app_data_dir, parent_conversation_id, nesting_depth
             FROM conversation_summaries
            WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
              AND (nesting_depth = 0 OR nesting_depth IS NULL)
              AND (app_data_dir = '' OR app_data_dir = 'antigravity-cli')
              AND (step_count > 0 OR title != '' OR preview != '')
            ORDER BY last_modified_time DESC
            LIMIT ?`,
        )
        .all(HISTORY_MAX_ROWS) ?? [];
    const found: any[] = [];
    for (const row of rows) {
      const sessionId = String(row?.conversation_id ?? '').trim();
      const cwd = parseWorkspaceUri(row?.workspace_uris);
      if (!sessionId || !cwd) continue;
      const rawTitle = String(row?.title ?? '').trim();
      const modelTitle = rawTitle ? sanitizeModelSessionTitle(rawTitle) : '';
      const preview = stripGatewayHint(row?.preview);
      const fallbackTitle = preview && !preview.startsWith('/') ? preview : '';
      if (!modelTitle && !fallbackTitle) continue;
      const updatedAt = parseAntigravityTimestamp(row?.last_modified_time, now);
      const activeFlag = Boolean(row?.not_fully_idle);
      found.push({
        sessionId,
        cwd,
        title: modelTitle || fallbackTitle || sessionId.slice(0, 8),
        ...(modelTitle ? { titleSource: 'model' } : fallbackTitle ? { titleSource: 'fallback' } : {}),
        updatedAt,
        externalBusy: activeFlag || now - updatedAt < BUSY_WINDOW_MS,
        path: dbPath,
      });
    }
    return found;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export class AntigravityEngine extends AcpSessionEngine {
  get spec() {
    return ANTIGRAVITY_SPEC;
  }

  constructor(options: any = {}) {
    super({ probe: probeAntigravityAgent, ...options });
    /** Thought-level values per model id, learned from `session/new` & `set_config_option`. */
    this.effortsByModel = new Map<string, Array<{ id: string; name: string }>>();
    this.liveModel = undefined;
    this.liveEffort = undefined;
    /** Authoritative live auth state learned from `agy acp` calls. */
    this.statusCheck = undefined;
    /** The catalog probe in flight, so concurrent callers join it. */
    this.catalogProbe = undefined;
    this.catalogProbedAt = 0;
  }

  normalizeMode(mode?: unknown): string {
    return normalizeAntigravityMode(mode);
  }

  formatSetup(status: any): string {
    return formatAntigravitySetup(status);
  }

  modeCatalog() {
    return ANTIGRAVITY_MODES;
  }

  persistedState() {
    return {
      models: this.discoveredModels,
      efforts: Object.fromEntries(this.effortsByModel),
    };
  }

  restoreState(raw: any): void {
    if (raw?.efforts && typeof raw.efforts === 'object' && !Array.isArray(raw.efforts)) {
      for (const [model, list] of Object.entries(raw.efforts)) {
        if (Array.isArray(list)) this.effortsByModel.set(model, list as any);
      }
    }
    if (Array.isArray(raw?.models)) {
      this.discoveredModels = raw.models.map((model: any) => this.enrich(model));
    }
  }

  private transcriptContextOf(record: any): number | undefined {
    const rawId = String(record?.adapterSessionId ?? '').trim();
    if (!rawId) return undefined;
    const path = join(antigravityHomeDir(this.env), 'brain', rawId, '.system_generated', 'logs', 'transcript.jsonl');
    return readAntigravityTranscriptContext(path);
  }

  async afterLoad(): Promise<void> {
    for (const record of this.sessions.values()) {
      const actual = this.transcriptContextOf(record);
      if (actual !== undefined) {
        record.contextUsedTokens = actual;
        record.contextMeasured = true;
      }
    }
  }

  async beforeObserve(record: any): Promise<void> {
    const actual = this.transcriptContextOf(record);
    if (actual !== undefined) {
      record.contextUsedTokens = actual;
      record.contextMeasured = true;
    }
  }

  beforeSessionUpdate(publicId: string, record: any, kind: string, update: any): boolean {
    if (kind !== 'usage_update' || !record) return false;
    const size = Number(update.size ?? update.contextSize ?? update.contextWindow);
    if (Number.isFinite(size) && size > 0) record.contextSize = size;
    const rawUsed = Number(update.used ?? update.inputTokens ?? update.totalTokens);
    const actual = this.transcriptContextOf(record);
    const active = this.activeTurns.get(publicId);
    if (actual !== undefined) {
      record.contextUsedTokens = actual;
      record.contextMeasured = true;
      if (active) active.usageUpdated = true;
    } else if (Number.isFinite(rawUsed) && rawUsed >= 0) {
      record.contextUsedTokens = rawUsed;
      record.contextMeasured = true;
      if (active && rawUsed > 0) active.usageUpdated = true;
    }
    return true;
  }

  enrich(model: Record<string, any>, efforts = this.effortsByModel.get(model.id)): Record<string, any> {
    return enrichAntigravityModel(model, efforts);
  }

  protected get prunesVanishedHistory(): boolean {
    return true;
  }

  scanHistory(now: number): any[] {
    return scanAntigravitySessions(this.historyRoot || antigravityConversationsDb(this.env), { now });
  }

  binPath(): string | undefined {
    const cfg = this.getConfig?.() ?? {};
    const pinned = String(cfg.antigravityBin || this.env?.ANTIGRAVITY_BIN || this.env?.AGY_BIN || '').trim();
    return resolveExecutable(pinned ? [pinned, ...DEFAULT_ANTIGRAVITY_BINS] : DEFAULT_ANTIGRAVITY_BINS, this.env);
  }

  buildClient(publicId: string, cwd: string): AcpClient {
    const childEnv: NodeJS.ProcessEnv = { ...this.env, NO_BROWSER: '1' };
    childEnv.PATH = withToolchainPath(childEnv.PATH ?? childEnv.Path, this.env);
    const client = new AcpClient({
      name: 'antigravity',
      command: this.binPath() || 'agy',
      args: ['acp'],
      cwd,
      env: childEnv,
      clientCapabilities: { elicitation: { form: {} } },
      cancelAsNotification: true,
      spawnImpl: this.spawnImpl,
      log: this.log,
      ...this.clientCallbacks(publicId),
    });
    this.clients.set(publicId, { client, lastUsed: Date.now() });
    return client;
  }

  launchBlocker(sessionId?: string): any {
    const live = sessionId ? this.clients.get(sessionId) : undefined;
    if (live && !live.client.disposed && live.client.isAlive?.()) return undefined;
    const cfg = this.getConfig?.() ?? {};
    const status = this.probeImpl({
      bin: cfg.antigravityBin || this.env?.ANTIGRAVITY_BIN || this.env?.AGY_BIN,
      env: this.env,
      ...(this.statusCheck ? { liveAuthStatus: this.statusCheck } : {}),
    });
    if (status?.online === false) return status;
    // Only block on auth when a live ACP call already failed authentication; OS keyring logins
    // have no readable disk marker in `inspectAntigravityCredentials`.
    if (this.statusCheck?.authenticated === false) return status;
    return undefined;
  }

  /**
   * Prefer `session/resume` over `session/load`: `agy acp` restores the session immediately without
   * replaying full transcript history over stdio, while returning up-to-date `configOptions`.
   */
  async openAdapterSession(client: AcpClient, record: any, cwd: string): Promise<{ created: any; resumed: boolean }> {
    const extra = this.systemPromptArg(client, record);
    if (record.adapterSessionId) {
      try {
        const created = await client.sessionResume({
          sessionId: record.adapterSessionId,
          cwd,
          mcpServers: [],
          ...extra,
        });
        if (created) {
          this.markAuthenticated();
          return { created, resumed: true };
        }
      } catch (error: any) {
        const message = String(error?.message ?? error);
        const missingMethod = error?.code === -32601 || /method not found|unknown method/i.test(message);
        if (missingMethod) {
          try {
            const created = await client.sessionLoad({
              sessionId: record.adapterSessionId,
              cwd,
              mcpServers: [],
              ...extra,
            });
            if (created) {
              this.markAuthenticated();
              return { created, resumed: true };
            }
          } catch (loadError) {
            if (record.external) throw loadError;
            record.adapterSessionId = undefined;
          }
        } else {
          const missing = /resourceNotFound|not found|No conversation|no such/i.test(message);
          if (record.external || !missing) throw error;
          record.adapterSessionId = undefined;
        }
      }
    }
    if (record.external) throw new Error('引擎未返回原会话');
    const created = await client.sessionNew({ cwd, mcpServers: [], ...extra });
    this.markAuthenticated();
    return { created, resumed: false };
  }

  private markAuthenticated(): void {
    if (this.statusCheck?.authenticated === true) return;
    this.statusCheck = { at: Date.now(), authenticated: true, detail: '已登录' };
    this.onAuthStatus?.(this.statusCheck);
  }

  async describeTurnError(error: any, record: any, request: any): Promise<string> {
    if (isEngineAuthError(error, 'antigravity')) {
      this.statusCheck = {
        at: Date.now(),
        authenticated: false,
        detail: '未登录或登录已过期（请运行 agy acp --login）',
      };
      this.onAuthStatus?.(this.statusCheck);
      return formatAntigravitySetup({ detail: this.statusCheck.detail, setupSteps: antigravitySetupSteps('auth') });
    }
    const message = String(error?.message ?? error);
    if (/quota.*exceeded|resource_exhausted|no models available/i.test(message)) {
      return [
        'Antigravity 账号当前额度不足或所选模型暂不可用',
        '解决办法：发 /model 切换其他可用模型，或检查当前账号额度后重试。',
      ].join('\n');
    }
    return super.describeTurnError(error, record, request);
  }

  // ---------------------------------------------------------------------------------------------
  // Models, thought_level and modes
  // ---------------------------------------------------------------------------------------------

  ingestConfigOptions(options: any): void {
    if (!Array.isArray(options)) return;
    const modelOpt = options.find((o: any) => String(o?.id ?? o?.configId) === 'model');
    const effortOpt = options.find((o: any) => {
      const id = String(o?.id ?? o?.configId);
      return id === 'thought_level' || id === 'reasoning_effort';
    });
    const currentModel = String(modelOpt?.currentValue ?? '').trim() || this.liveModel;
    if (currentModel) this.liveModel = currentModel;

    if (currentModel) {
      if (effortOpt && Array.isArray(effortOpt.options)) {
        this.effortsByModel.set(currentModel, normalizeAntigravityEfforts(effortOpt.options));
        this.liveEffort = String(effortOpt.currentValue ?? '').trim() || undefined;
      } else if (modelOpt) {
        this.effortsByModel.set(currentModel, []);
        this.liveEffort = undefined;
      }
    }

    if (modelOpt && Array.isArray(modelOpt.options) && modelOpt.options.length > 0) {
      this.discoveredModels = modelOpt.options
        .map((item: any) => {
          const id = String(item?.value ?? item?.id ?? '').trim();
          if (!id) return undefined;
          return this.enrich({
            id,
            name: String(item?.name ?? id),
            provider: 'antigravity',
            ...(item?.description ? { description: String(item.description) } : {}),
          });
        })
        .filter(Boolean);
    } else if (currentModel) {
      this.discoveredModels = this.discoveredModels.map((model: any) =>
        model.id === currentModel ? this.enrich({ ...model, reasoning: undefined }) : model,
      );
    }
  }

  allowedModelValues(): Set<string> {
    return new Set<string>(this.discoveredModels.map((model: any) => String(model.id)).filter(Boolean));
  }

  resolveModelValue(model?: unknown): string | undefined {
    const raw = String(model ?? '').trim();
    if (!raw || raw === 'default') return undefined;
    return this.findCatalogModel(raw)?.id ?? raw;
  }

  settleNewSessionDefaults(record: any): void {
    if (!record || record._feishuModelSelectedAt) return;
    if (!record.reasoningEffort && isExpensiveEffort(this.liveEffort)) {
      const efforts = this.effortsByModel.get(this.liveModel) ?? [];
      const effort = clampExpensiveDefaultEffort(this.liveEffort, efforts);
      if (effort && effort !== this.liveEffort) record.reasoningEffort = effort;
    }
  }

  async setConfig(client: AcpClient, record: any, configId: string, value: string): Promise<boolean> {
    try {
      const res = await client.sessionSetConfigOption({ sessionId: record.adapterSessionId, configId, value });
      if (Array.isArray(res?.configOptions)) this.ingestConfigOptions(res.configOptions);
      return true;
    } catch (error: any) {
      this.log?.info?.('antigravity rejected config option', {
        configId,
        value,
        error: String(error?.message ?? error),
      });
      return false;
    }
  }

  async applyLiveConfig(client: AcpClient, record: any): Promise<void> {
    if (!record.adapterSessionId) return;
    record.mode = normalizeAntigravityMode(record.mode);
    await this.setConfig(client, record, 'mode', record.mode);
    const wanted = this.resolveModelValue(record.pendingModel || record.model);
    const allowed = this.allowedModelValues();
    if (wanted && (allowed.size === 0 || allowed.has(wanted))) {
      const ok = await this.setConfig(client, record, 'model', wanted);
      if (ok) {
        record.model = wanted;
      } else {
        if (record.model === wanted) record.model = undefined;
        this.emitEvent(record.sessionId, record, 'model/apply-failed', {
          message: 'Antigravity 拒绝了这个模型',
          model: wanted,
        });
      }
      record.pendingModel = undefined;
    }
    if (record.reasoningEffort) {
      const modelId = record.model || this.liveModel;
      const efforts = this.effortsByModel.get(modelId) ?? [];
      if (efforts.some((e) => e.id === record.reasoningEffort)) {
        await this.setConfig(client, record, 'thought_level', record.reasoningEffort);
      } else if (efforts.length === 0) {
        // Model has no thought_level knob; keep the saved preference for models that do.
      } else {
        record.reasoningEffort = undefined;
      }
    }
  }

  async applyMode(client: AcpClient, record: any): Promise<void> {
    await this.setConfig(client, record, 'mode', normalizeAntigravityMode(record.mode));
  }

  resolveSessionModelSummary(record: Record<string, any> = {}) {
    const modelId = record.model || this.liveModel || this.discoveredModels[0]?.id || 'gemini-4-neon';
    const catalogModel = this.findCatalogModel(modelId);
    const provider = 'antigravity';
    const efforts = this.effortsByModel.get(modelId) ?? [];
    const reasoningEffort =
      record.reasoningEffort && (efforts.length === 0 || efforts.some((e) => e.id === record.reasoningEffort))
        ? record.reasoningEffort
        : catalogModel?.reasoning?.defaultEffort;
    const contextWindow = record.contextSize || catalogModel?.contextWindow || ANTIGRAVITY_SPEC.defaultContextSize;
    const selObj = {
      provider,
      model: modelId,
      ...(catalogModel?.name ? { modelName: catalogModel.name } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
    return { provider, modelId, reasoningEffort, contextWindow, selObj };
  }

  async selectModel(sessionId: any, selection?: any): Promise<any> {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    const model = this.resolveModelValue(typeof selection === 'string' ? selection : selection?.model);
    const effort = typeof selection === 'object' ? selection?.reasoningEffort : undefined;
    const allowed = this.allowedModelValues();
    if (model && allowed.size > 0 && !allowed.has(model)) {
      this.log?.info?.('ignored Antigravity model outside the catalog', { model });
    } else if (model) {
      record.pendingModel = model;
      if (!record.acpReady) record.model = model;
      if (!effort) record.reasoningEffort = undefined;
    }
    if (effort) record.reasoningEffort = String(effort);
    record._feishuModelSelectedAt = Date.now();
    const client = this.liveClient(sessionId);
    if (record.acpReady && client) await this.applyLiveConfig(client, record).catch(() => {});
    const { contextWindow, selObj } = this.resolveSessionModelSummary(record);
    record.contextSize = contextWindow;
    await this.persist();
    return { selected: selObj, model: record.model, reasoningEffort: record.reasoningEffort };
  }

  defaultModelSelection() {
    const model = this.liveModel || this.discoveredModels[0]?.id || 'gemini-4-neon';
    const def = this.findCatalogModel(model)?.reasoning?.defaultEffort;
    return { provider: 'antigravity', model, ...(def ? { reasoningEffort: def } : {}) };
  }

  catalogIncomplete(): boolean {
    if (this.discoveredModels.length === 0) return true;
    return this.discoveredModels.some((model: any) => !this.effortsByModel.has(String(model.id)));
  }

  /**
   * Probe the full model catalog and each model's `thought_level` options in a throwaway ACP
   * session so `/model` opens complete before the first message.
   */
  async refreshCatalog({ force = false }: { force?: boolean } = {}): Promise<boolean> {
    if (this.catalogProbe) return this.catalogProbe;
    if (!force && Date.now() - this.catalogProbedAt < CATALOG_PROBE_RETRY_MS) return false;
    if (this.spawnImpl?.name !== 'spawn' && !this.probeCatalogInTests) return false;
    if (this.launchBlocker()) return false;
    this.catalogProbedAt = Date.now();
    this.catalogProbe = (async () => {
      const cwd = this.defaultCwd();
      const client = this.buildProbeClient(cwd);
      const deadline = setTimeout(() => client.dispose(), CATALOG_PROBE_TIMEOUT_MS);
      deadline.unref?.();
      let rawId: string | undefined;
      try {
        await client.ensureReady();
        const created = await client.sessionNew({ cwd, mcpServers: [] });
        rawId = String(created?.sessionId || '').trim() || undefined;
        const liveModel = this.liveModel;
        const liveEffort = this.liveEffort;
        this.ingestConfigOptions(created?.configOptions);
        this.markAuthenticated();
        const startModel = String(
          (created?.configOptions ?? []).find((o: any) => String(o?.id) === 'model')?.currentValue ?? '',
        );
        if (rawId) {
          for (const model of [...this.discoveredModels]) {
            const id = String(model.id);
            if (id === startModel) continue;
            const res = await client
              .sessionSetConfigOption({ sessionId: rawId, configId: 'model', value: id })
              .catch(() => undefined);
            if (Array.isArray(res?.configOptions)) this.ingestConfigOptions(res.configOptions);
          }
        }
        this.liveModel = liveModel ?? (startModel || this.liveModel);
        this.liveEffort = liveEffort;
        await this.persist();
        this.log?.info?.('antigravity catalog refreshed', {
          models: this.discoveredModels.length,
          withEfforts: [...this.effortsByModel.values()].filter((list) => list.length > 0).length,
        });
        return this.discoveredModels.length > 0;
      } catch (error: any) {
        this.log?.debug?.('antigravity catalog probe failed', { error: String(error?.message ?? error) });
        return false;
      } finally {
        clearTimeout(deadline);
        if (rawId) await client.sessionClose({ sessionId: rawId }).catch(() => {});
        client.dispose();
        this.catalogProbe = undefined;
      }
    })();
    return this.catalogProbe;
  }

  buildProbeClient(cwd: string): AcpClient {
    const childEnv: NodeJS.ProcessEnv = { ...this.env, NO_BROWSER: '1' };
    childEnv.PATH = withToolchainPath(childEnv.PATH ?? childEnv.Path, this.env);
    return new AcpClient({
      name: 'antigravity-catalog',
      command: this.binPath() || 'agy',
      args: ['acp'],
      cwd,
      env: childEnv,
      clientCapabilities: {},
      cancelAsNotification: true,
      spawnImpl: this.spawnImpl,
      log: this.log,
    });
  }

  async fetchModelCatalog() {
    await this.ensureLoaded();
    if (this.catalogIncomplete()) {
      if (this.discoveredModels.length === 0) await this.refreshCatalog();
      else void this.refreshCatalog().catch(() => {});
    }
    const models =
      this.discoveredModels.length > 0
        ? this.discoveredModels
        : DEFAULT_ANTIGRAVITY_MODELS.map((m) => enrichAntigravityModel(m));
    const def = this.defaultModelSelection();
    return { groups: [{ id: 'antigravity', name: 'Antigravity', models }], default: def, failures: [] };
  }

  // ---------------------------------------------------------------------------------------------
  // Turns & compaction
  // ---------------------------------------------------------------------------------------------

  async afterPromptResult(record: any, active: any, result: any): Promise<void> {
    if (active && result?.stopReason) active.stopReason = result.stopReason;
    if (!record) return;
    const actual = this.transcriptContextOf(record);
    if (actual !== undefined) {
      record.contextUsedTokens = actual;
      record.contextMeasured = true;
      return;
    }
    // `session/prompt` `result.usage.totalTokens` sums every tool-calling LLM request in the turn
    // rather than reporting active context occupancy; keep `usage_update` when it already arrived.
    if (active?.usageUpdated) return;
    const used = Number(result?.usage?.totalTokens ?? result?.usage?.inputTokens ?? 0);
    if (Number.isFinite(used) && used > 0) {
      record.contextUsedTokens = used;
      record.contextMeasured = true;
    }
  }

  async runCompaction(adapter: any, signal?: AbortSignal): Promise<void> {
    const record = this.sessions.get(this.rawToPublicId.get(adapter.rawId) ?? '');
    const result = await adapter.client.sessionPrompt(
      { sessionId: adapter.rawId, prompt: [{ type: 'text', text: '/compact' }], signal },
      180_000,
    );
    if (record) {
      record.compactionResult = result?.stopReason === 'end_turn' ? 'ok' : 'failed';
      const after = Number(result?.usage?.outputTokens ?? 0);
      if (Number.isFinite(after) && after > 0) record.contextUsedTokens = after;
    }
  }

  compactionSucceeded(record: any): boolean {
    return record.compactionResult === 'ok';
  }
}
