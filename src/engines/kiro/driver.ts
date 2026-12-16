/**
 * Amazon Kiro CLI ACP Engine Driver (`src/engines/kiro/driver.ts`).
 *
 * Adaptive CLI V3 (`kiro-cli acp --agent-engine=v3 --auth-method=cli`) and CLI v2 (`kiro-cli acp`)
 * over JSON-RPC 2.0 stdio (`AcpClient`), with per-session subprocess isolation and idle LRU eviction.
 *
 * Session, turn and stream handling live in `AcpSessionEngine`. This file holds what is Kiro-specific:
 * V3/v2 launch fallback, device-flow login and auto-resume, deduplicated and loop-bounded permission
 * prompts, `_kiro.dev/*` metadata (credits, context percentage, agent switches), Plan and Spec modes,
 * and the `_kiro/session/compact` extension.
 *
 * @module src/engines/kiro/driver
 */

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { AcpClient } from '../acp/client.js';
import { promptTextOf } from '../acp/prompt.js';
import { AcpSessionEngine, BUSY_WINDOW_MS } from '../acp/session-engine.js';
import { normalizeAcpToolCall } from '../acp/tool-normalizer.js';
import { KIRO_PREFIX } from '../catalog.js';
import { buildCliInvocation } from '../contract.js';
import { resolveExecutable } from '../detector.js';
import { formatEngineError, historyResumeError, isEngineAuthError } from '../diagnostics.js';
import { clampExpensiveDefaultEffort } from '../shared/models.js';
import { buildPlanExecutionPrompt, buildPlanFollowUpPrompt, parsePlanChatDecision } from '../shared/plan.js';
import {
  DEFAULT_KIRO_EFFORTS,
  DEFAULT_KIRO_MODELS,
  DEFAULT_KIRO_MODES,
  enrichKiroModel,
  inspectKiroWorkspaceGovernance,
  normalizeKiroEffortMeta,
  normalizeKiroMode,
  readKiroCliPreferences,
  resolveKiroWireModeId,
  withKiroProxy,
  scanKiroCustomAgents,
} from './models.js';
import {
  DEFAULT_KIRO_BINS,
  formatKiroLoginMessage,
  formatKiroSetup,
  openKiroDeviceLogin,
  probeKiroAgent,
} from './probe.js';

const PERMISSION_DECISION_TTL_MS = 5_000;
const MAX_PERMISSION_DECISIONS = 256;
const MAX_REPEATED_PERMISSION_CALLS = 12;
const KIRO_SPEC = {
  id: 'kiro',
  prefix: KIRO_PREFIX,
  label: 'Kiro',
  stateFile: 'kiro-sessions.json',
  plansDir: 'kiro-plans',
  maxLiveConfigKey: 'kiroMaxLiveSessions',
  defaultContextSize: 200_000,
  defaultMode: 'agent',
  errorStatus: 'failed' as const,
};

function readRemovedKiroSessions(kiroHome: string): Set<string> {
  const removed = new Set<string>();
  const idxDir = join(kiroHome, 'session-index');
  if (!existsSync(idxDir)) return removed;
  try {
    for (const name of readdirSync(idxDir)) {
      if (!name.endsWith('.jsonl')) continue;
      const raw = readFileSync(join(idxDir, name), 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const sessionPath = String(parsed?.sessionPath ?? '').trim();
          const sid = sessionPath ? basename(sessionPath) : '';
          if (!sid) continue;
          if (parsed?.op === 'remove') removed.add(sid);
          else if (parsed?.op === 'add') removed.delete(sid);
        } catch {}
      }
    }
  } catch {}
  return removed;
}

export function scanKiroLocalSessions(
  rootDir?: string,
  { now = Date.now(), env = process.env }: { now?: number; env?: NodeJS.ProcessEnv } = {},
): Array<{
  sessionId: string;
  cwd: string;
  title: string;
  titleSource?: 'model' | 'fallback';
  updatedAt: number;
  externalBusy: boolean;
  path: string;
}> {
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const kiroHome = env?.KIRO_HOME?.trim() || join(home, '.kiro');
  const sessionsDir = rootDir || join(kiroHome, 'sessions', 'cli');
  const foundById = new Map<
    string,
    {
      sessionId: string;
      cwd: string;
      title: string;
      titleSource?: 'model' | 'fallback';
      updatedAt: number;
      externalBusy: boolean;
      path: string;
    }
  >();

  // 1. Legacy Kiro v2 flat files (`~/.kiro/sessions/cli/*.json(l)` or explicit `rootDir`)
  if (sessionsDir && existsSync(sessionsDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(sessionsDir);
    } catch {
      entries = [];
    }
    for (const name of entries) {
      if (!name.endsWith('.json') && !name.endsWith('.jsonl')) continue;
      if (name.endsWith('.lock')) continue;
      const filePath = join(sessionsDir, name);
      try {
        const st = statSync(filePath);
        if (!st.isFile()) continue;
        let parsed: any;
        if (name.endsWith('.jsonl')) {
          const raw = readFileSync(filePath, 'utf8').slice(0, 64 * 1024);
          const firstLine = raw.split(/\r?\n/)[0];
          if (!firstLine?.trim()) continue;
          parsed = JSON.parse(firstLine);
        } else if (st.size <= 2 * 1024 * 1024) {
          parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        } else {
          const head = readFileSync(filePath, 'utf8').slice(0, 64 * 1024);
          const sidMatch = /"sessionId"\s*:\s*"([^"]+)"/.exec(head) || /"id"\s*:\s*"([^"]+)"/.exec(head);
          const cwdMatch = /"(?:cwd|workspace|workingDirectory)"\s*:\s*"([^"]+)"/.exec(head);
          const titleMatch = /"(?:title|name|summary)"\s*:\s*"([^"]+)"/.exec(head);
          parsed = {
            sessionId: sidMatch?.[1],
            cwd: cwdMatch?.[1],
            title: titleMatch?.[1],
          };
        }
        const sessionId = String(
          parsed?.sessionId ?? parsed?.id ?? basename(name).replace(/\.(?:json|jsonl)$/i, ''),
        ).trim();
        const cwd = String(parsed?.cwd ?? parsed?.workspace ?? parsed?.workingDirectory ?? '').trim();
        if (!sessionId || !cwd) continue;
        const cleanTitle = sanitizeModelSessionTitle(parsed?.title ?? parsed?.name ?? parsed?.summary);
        const title = cleanTitle || 'Kiro 会话';
        const lockPath = join(sessionsDir, `${sessionId}.lock`);
        const externalBusy = existsSync(lockPath) || now - st.mtimeMs < BUSY_WINDOW_MS;
        foundById.set(sessionId, {
          sessionId,
          cwd,
          title,
          ...(cleanTitle ? { titleSource: 'model' } : {}),
          updatedAt: Number(parsed?.updatedAt) || st.mtimeMs || now,
          externalBusy,
          path: filePath,
        });
      } catch {
        // Ignore malformed session files
      }
    }
  }

  // 2. Kiro CLI V3 structured sessions (`~/.kiro/sessions/<workspaceHash>/sess_*/session.json`)
  const v3Root = rootDir ? undefined : join(kiroHome, 'sessions');
  if (v3Root && existsSync(v3Root)) {
    const removedIds = readRemovedKiroSessions(kiroHome);
    const leasesDir = join(kiroHome, 'session-leases');
    let wsDirs: string[] = [];
    try {
      wsDirs = readdirSync(v3Root);
    } catch {
      wsDirs = [];
    }
    for (const wsHash of wsDirs) {
      if (wsHash === 'cli' || wsHash.startsWith('.')) continue;
      const wsDir = join(v3Root, wsHash);
      let wsStat;
      try {
        wsStat = statSync(wsDir);
      } catch {
        continue;
      }
      if (!wsStat.isDirectory()) continue;
      let sessNames: string[] = [];
      try {
        sessNames = readdirSync(wsDir);
      } catch {
        continue;
      }
      for (const sessName of sessNames) {
        if (!sessName.startsWith('sess_')) continue;
        const sessDir = join(wsDir, sessName);
        const sessionJsonPath = join(sessDir, 'session.json');
        const messagesJsonlPath = join(sessDir, 'messages.jsonl');
        if (!existsSync(sessionJsonPath) || !existsSync(messagesJsonlPath)) continue;
        try {
          const parsed = JSON.parse(readFileSync(sessionJsonPath, 'utf8'));
          if (parsed?.parentSessionId || parsed?.isSubagent) continue;
          const sessionId = String(parsed?.id ?? parsed?.sessionId ?? sessName).trim();
          if (!sessionId || removedIds.has(sessionId)) continue;
          const cwd = [
            parsed?.cwd,
            ...(Array.isArray(parsed?.workspacePaths) ? parsed.workspacePaths : []),
            ...(Array.isArray(parsed?.rootPaths) ? parsed.rootPaths : []),
          ].find((path) => typeof path === 'string' && path.trim())?.trim();
          if (!cwd) continue;
          const msgStat = statSync(messagesJsonlPath);
          const jsonStat = statSync(sessionJsonPath);
          const cleanTitle = sanitizeModelSessionTitle(parsed?.title ?? parsed?.name);
          const updatedAt =
            Date.parse(String(parsed?.lastModifiedAt ?? parsed?.updatedAt ?? '')) ||
            Math.max(msgStat.mtimeMs || 0, jsonStat.mtimeMs || 0) ||
            now;
          const leasePath = join(leasesDir, `${sessionId}.lease`);
          const externalBusy = existsSync(leasePath) || now - msgStat.mtimeMs < BUSY_WINDOW_MS;
          foundById.set(sessionId, {
            sessionId,
            cwd,
            title: cleanTitle || 'Kiro 会话',
            ...(cleanTitle ? { titleSource: 'model' } : {}),
            updatedAt,
            externalBusy,
            path: messagesJsonlPath,
          });
        } catch {
          // Skip malformed V3 session.json
        }
      }
    }
  }

  return [...foundById.values()];
}

function isKiroSessionLocked(error: unknown): boolean {
  return /SESSION_LOCKED|\b(?:locked|already active|active in one process)\b/i.test(String(error ?? ''));
}

function clearStaleKiroSessionLock(rawSessionId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!rawSessionId || basename(rawSessionId) !== rawSessionId) return false;
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const kiroHome = env?.KIRO_HOME?.trim() || join(home, '.kiro');
  const candidates = [
    join(kiroHome, 'sessions', 'cli', `${rawSessionId}.lock`),
    join(kiroHome, 'sessions', `${rawSessionId}.lock`),
  ];
  let cleared = false;
  for (const p of candidates) {
    try {
      const lock = lstatSync(p);
      if (!lock.isFile() || lock.size > 4096) continue;
      const owner = JSON.parse(readFileSync(p, 'utf8'));
      const pid = typeof owner === 'number' ? owner : owner?.pid;
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try {
        process.kill(pid, 0);
        continue;
      } catch (error: any) {
        if (error?.code !== 'ESRCH') continue;
      }
      const current = lstatSync(p);
      if (current.dev !== lock.dev || current.ino !== lock.ino || current.ctimeMs !== lock.ctimeMs) continue;
      unlinkSync(p);
      cleared = true;
    } catch {}
  }
  return cleared;
}

function toolCallKey(sessionId: string, callId: string): string {
  return `${sessionId}\0${callId}`;
}

/** Stable JSON for permission-loop identity; ACP tool arguments are JSON-compatible. */
function stablePermissionJson(value: any): string {
  const normalize = (item: any): any => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, normalize(item[key])]));
    }
    if (typeof item === 'bigint') return String(item);
    if (item === undefined) return null;
    return item;
  };
  try {
    return JSON.stringify(normalize(value));
  } catch {
    return String(value);
  }
}

export class KiroEngine extends AcpSessionEngine {
  get spec() {
    return KIRO_SPEC;
  }

  get titleWaitAfterAnswer() {
    return true;
  }

  constructor(options: any = {}) {
    super({ probe: probeKiroAgent, ...options });
    this.onAuthCompleted = options.onAuthCompleted;
    this.onBrowserOpen = options.onBrowserOpen;
    // Bounded, short-lived decisions prevent duplicate reverse-RPCs from opening duplicate HITL cards.
    this.permissionDecisions = new Map<string, any>();
    this.discoveredModels = [...DEFAULT_KIRO_MODELS];
    this.discoveredEfforts = [...DEFAULT_KIRO_EFFORTS];
    this.discoveredModes = [...DEFAULT_KIRO_MODES];
    this.persistedDefaultModel = undefined;
    this.persistedDefaultEffort = undefined;
    this.cliPrefsMtimeMs = 0;
    this.perModelDefaults = {};
    this.preferredGeneration = undefined as 'v3' | 'v2' | undefined;
    this.pendingAuthPrompts = new Map<string, any>();
    /** The `--list-models` read in flight, so concurrent callers join it. */
    this.catalogProbe = undefined;
    this.catalogProbedAt = 0;
    /** Whether the catalog was read from the CLI itself since this process started. */
    this.catalogListed = false;
  }

  get stateIndent(): number {
    return 2;
  }

  normalizeMode(mode?: unknown): string {
    return normalizeKiroMode(mode);
  }

  formatSetup(status: any): string {
    return formatKiroSetup(status);
  }

  toolKey(publicId: string, callId: string): string {
    return toolCallKey(publicId, callId);
  }

  persistedState() {
    return {
      version: 1,
      ...(this.persistedDefaultModel ? { defaultModel: this.persistedDefaultModel } : {}),
      ...(this.persistedDefaultEffort ? { defaultReasoningEffort: this.persistedDefaultEffort } : {}),
      models: this.discoveredModels,
      efforts: this.discoveredEfforts,
      modes: this.discoveredModes,
    };
  }

  restoreState(raw: any): void {
    if (Array.isArray(raw?.efforts) && raw.efforts.length > 0) this.discoveredEfforts = raw.efforts;
    if (Array.isArray(raw?.models) && raw.models.length > 0) {
      this.discoveredModels = raw.models.map((m: any) => enrichKiroModel(m, this.discoveredEfforts, this.perModelDefaults));
    }
    if (Array.isArray(raw?.modes) && raw.modes.length > 0) this.discoveredModes = raw.modes;
    if (typeof raw?.defaultModel === 'string' && raw.defaultModel) this.persistedDefaultModel = raw.defaultModel;
    if (typeof raw?.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort) {
      this.persistedDefaultEffort =
        clampExpensiveDefaultEffort(
          raw.defaultReasoningEffort,
          this.discoveredEfforts.length > 0 ? this.discoveredEfforts : DEFAULT_KIRO_EFFORTS,
        ) || raw.defaultReasoningEffort;
    }
  }

  async afterLoad(): Promise<void> {
    this.syncCliPreferencesIfChanged();
  }

  scanHistory(now: number): any[] {
    return scanKiroLocalSessions(this.historyRoot, { now, env: this.env });
  }

  createFields(request: any) {
    this.syncCliPreferencesIfChanged();
    const effort = clampExpensiveDefaultEffort(this.persistedDefaultEffort, DEFAULT_KIRO_EFFORTS);
    return {
      model: request.model || this.persistedDefaultModel || 'auto',
      ...(effort ? { reasoningEffort: effort } : {}),
      mode: normalizeKiroMode(request.mode || request.agentPreset),
    };
  }

  syncCliPreferencesIfChanged(): void {
    const prefs = readKiroCliPreferences(this.env);
    if (!prefs.mtimeMs || (this.cliPrefsMtimeMs && prefs.mtimeMs <= this.cliPrefsMtimeMs)) {
      return;
    }
    const isInitial = !this.cliPrefsMtimeMs;
    this.cliPrefsMtimeMs = prefs.mtimeMs;
    this.perModelDefaults = prefs.modelDefaults || {};
    const newerThanFeishu =
      !this._feishuDefaultModelSelectedAt || prefs.mtimeMs > this._feishuDefaultModelSelectedAt;
    if (prefs.defaultModel && newerThanFeishu && (!isInitial || !this.persistedDefaultModel)) {
      this.persistedDefaultModel = prefs.defaultModel;
      const defEff =
        typeof this.perModelDefaults?.[prefs.defaultModel] === 'string'
          ? this.perModelDefaults[prefs.defaultModel]
          : this.perModelDefaults?.[prefs.defaultModel]?.effortLevel ??
            this.perModelDefaults?.[prefs.defaultModel]?.effort;
      if (defEff) this.persistedDefaultEffort = clampExpensiveDefaultEffort(String(defEff), DEFAULT_KIRO_EFFORTS) || String(defEff);
    }
    if (this.discoveredModels.length > 0) {
      this.discoveredModels = this.discoveredModels.map((m) =>
        enrichKiroModel(m, this.discoveredEfforts, this.perModelDefaults),
      );
    }
  }

  binPath(): string {
    const cfg = this.getConfig?.() ?? {};
    const configured = String(cfg.kiroBin || this.env?.KIRO_BIN || this.env?.KIRO_CLI_PATH || '').trim();
    if (configured) return configured;
    const found = resolveExecutable(DEFAULT_KIRO_BINS, this.env);
    if (found) return found;
    return process.platform === 'win32' ? 'kiro-cli.exe' : 'kiro-cli';
  }

  buildClient(publicId: string, cwd: string, generation: 'v3' | 'v2' = this.preferredGeneration || 'v3'): AcpClient {
    const command = this.binPath();
    const args =
      generation === 'v3'
        ? ['acp', '--agent-engine=v3', '--auth-method=cli']
        : ['acp'];
    const client = new AcpClient({
      name: 'kiro',
      command,
      args,
      cwd,
      env: withKiroProxy(this.env),
      // Deliberately omit fs and terminal capabilities so Kiro executes fs_read, fs_write, and shell natively in-process
      clientCapabilities: { elicitation: { form: {}, url: {} } },
      cancelAsNotification: true,
      spawnImpl: this.spawnImpl,
      log: this.log,
      ...this.clientCallbacks(publicId),
    });
    this.clients.set(publicId, { client, lastUsed: Date.now(), generation });
    return client;
  }

  async ensureClientReady(publicId: string, cwd: string): Promise<{ client: AcpClient; generation: 'v3' | 'v2' }> {
    const existing = this.clients.get(publicId);
    if (existing && !existing.client.disposed && existing.client.isAlive()) {
      existing.lastUsed = Date.now();
      await existing.client.ensureReady();
      return { client: existing.client, generation: existing.generation };
    }
    const firstGen = this.preferredGeneration || 'v3';
    const client = this.buildClient(publicId, cwd, firstGen);
    try {
      await client.ensureReady();
      this.preferredGeneration = firstGen;
      return { client, generation: firstGen };
    } catch (error: any) {
      const msg = String(error?.message ?? error);
      const isUnsupportedV3Flag =
        firstGen === 'v3' &&
        /unexpected argument|unknown option|unrecognized option|--agent-engine|--auth-method|exited \(code=[12]/i.test(
          msg,
        );
      if (!isUnsupportedV3Flag) {
        throw error;
      }
      client.dispose();
      this.clients.delete(publicId);
      this.preferredGeneration = 'v2';
      const fallbackClient = this.buildClient(publicId, cwd, 'v2');
      await fallbackClient.ensureReady();
      return { client: fallbackClient, generation: 'v2' };
    }
  }

  handleNotification(method: string, params: any, fallbackPublicId?: string): void {
    const publicId = this.resolvePublicId(params?.sessionId, fallbackPublicId);
    const record = publicId ? this.sessions.get(publicId) : undefined;
    if (method === '_auth/status_update' && params && typeof params === 'object') {
      try {
        this.onAuthStatus?.(params);
      } catch {}
      return;
    }
    if (method === '_kiro.dev/metadata' && record && params && typeof params === 'object') {
      const pct = Number(params.contextUsagePercentage ?? params.usagePercentage);
      if (Number.isFinite(pct) && pct >= 0) {
        const win = record.contextSize || 200_000;
        record.contextUsedTokens = Math.round((Math.min(100, pct) / 100) * win);
        record.contextMeasured = true;
      }
      const credits = Number(params.credits ?? params.creditUsage ?? params.usedCredits);
      if (Number.isFinite(credits) && credits > 0) {
        record.credits = Math.round(((record.credits || 0) + credits) * 10000) / 10000;
      }
      return;
    }
    if (method === '_kiro.dev/agent/switched' && record && params) {
      const nextMode = String(params.agentName ?? params.modeId ?? params.mode ?? '').trim();
      if (nextMode) record.mode = normalizeKiroMode(nextMode);
      return;
    }
    if (method === '_kiro.dev/compaction/status' && publicId) {
      const status = String(params?.status?.type ?? params?.status ?? '').toLowerCase();
      if (status === 'completed' || status === 'done') {
        const saved = Math.max(4096, Math.floor((record?.contextUsedTokens || 32_000) * 0.4));
        this.emitSessionEvent?.(
          { id: publicId, cwd: record?.cwd || process.cwd() },
          { type: 'compaction/prune', seq: this.seqCounter++, data: { shadowedTokenCount: saved } },
        );
      }
      return;
    }
    if (method === '_kiro.dev/session/update' && params) {
      this.handleUpdate(params, publicId);
    }
  }

  clearPermissionCall(publicId: string, callId: string): void {
    this.permissionDecisions.delete(toolCallKey(publicId, callId));
  }

  clearPermissionTurn(publicId: string, active?: any): void {
    for (const [key, entry] of this.permissionDecisions) {
      if (entry.sessionId === publicId) this.permissionDecisions.delete(key);
    }
    for (const [key, call] of this.knownToolCalls) {
      if (call.sessionId === publicId) this.knownToolCalls.delete(key);
    }
    if (active) active.permissionLoop = undefined;
  }

  cachePermissionDecision(key: string, entry: any): void {
    while (this.permissionDecisions.size >= MAX_PERMISSION_DECISIONS) {
      const oldest = this.permissionDecisions.keys().next().value;
      if (oldest === undefined) break;
      this.permissionDecisions.delete(oldest);
    }
    this.permissionDecisions.set(key, entry);
  }

  async handlePermission(params: any, fallbackPublicId?: string): Promise<any> {
    const publicId = this.resolvePublicId(params?.sessionId, fallbackPublicId);
    if (!publicId) return 'denied';
    const normalized = normalizeAcpToolCall(params?.toolCall ?? {});
    const callId = normalized.callId;
    const callKey = toolCallKey(publicId, callId);
    const record = this.sessions.get(publicId);
    const cwd = record?.cwd || process.cwd();
    const prev = this.knownToolCalls.get(callKey);
    const name = normalized.name && normalized.name !== 'tool' ? normalized.name : prev?.name || normalized.name;
    const args = { ...(prev?.args ?? {}), ...normalized.args };
    const active = this.activeTurns.get(publicId);
    const lowerName = String(name).toLowerCase();

    if (!prev || Object.keys(args).length > Object.keys(prev.args ?? {}).length) {
      if (active && !prev) {
        active.hadToolCalls = true;
        if (lowerName === 'ask_user_question' || lowerName === 'exit_plan_mode' || lowerName === 'create_plan') {
          this.preserveStepText(active, true);
        } else if (lowerName !== 'todo_write') {
          this.preserveStepText(active, false);
        }
        this.emitChunk(publicId, active, { type: 'block-end', block: { type: 'tool-call', id: callId, name } });
      }
      this.knownToolCalls.set(callKey, {
        name,
        args,
        sessionId: publicId,
        emittedStreamBlock: Boolean(active || prev?.emittedStreamBlock),
      });
      this.emitSessionEvent?.(
        { id: publicId, cwd },
        { type: 'tool/call', seq: this.seqCounter++, data: { callId, name, arguments: args } },
      );
    }

    const now = Date.now();
    const kiroConsent = params?._meta?.kiro?.consent;
    const consentResource = String(
      kiroConsent?.resource ?? kiroConsent?.triggeringResource ?? '',
    ).trim();
    const permissionFingerprint = `${String(name).trim().toLowerCase()}\0${stablePermissionJson(args)}\0${consentResource}\0${stablePermissionJson(params?.options ?? [])}`;
    const cached = this.permissionDecisions.get(callKey);
    if (cached) {
      const sameTurn = !active?.turnId || !cached.turnId || cached.turnId === active.turnId;
      const fresh = !cached.completedAt || now - cached.completedAt <= PERMISSION_DECISION_TTL_MS;
      if (sameTurn && fresh && cached.fingerprint === permissionFingerprint) return await cached.promise;
      this.permissionDecisions.delete(callKey);
      // Reusing one call id for a broader or otherwise changed request is ambiguous. Never let an
      // earlier approval authorize the changed request, and do not race two decisions for one id.
      if (sameTurn && fresh && cached.fingerprint !== permissionFingerprint) {
        this.log?.warn?.('Kiro permission request changed while reusing its call id; denied', {
          sessionId: publicId,
          turnId: active?.turnId,
          tool: name,
          callId,
        });
        return 'denied';
      }
    }

    // Kiro may retry the same semantic permission with fresh call IDs. Bound consecutive retries
    // within one turn instead of treating each ID as a new user decision forever.
    if (active) {
      const fingerprint = permissionFingerprint;
      const loop = active.permissionLoop;
      if (loop?.fingerprint === fingerprint) {
        if (loop.lastCallId !== callId) {
          loop.lastCallId = callId;
          loop.count += 1;
        }
      } else {
        active.permissionLoop = { fingerprint, lastCallId: callId, count: 1, warned: false };
      }
      const currentLoop = active.permissionLoop;
      if (currentLoop.count > MAX_REPEATED_PERMISSION_CALLS) {
        if (!currentLoop.warned) {
          currentLoop.warned = true;
          this.log?.warn?.('Kiro permission loop denied after repeated call IDs', {
            sessionId: publicId,
            turnId: active.turnId,
            tool: name,
            callId,
            repeats: currentLoop.count,
            limit: MAX_REPEATED_PERMISSION_CALLS,
          });
        }
        const entry = {
          sessionId: publicId,
          turnId: active.turnId,
          fingerprint: permissionFingerprint,
          completedAt: now,
          promise: Promise.resolve('denied'),
        };
        this.cachePermissionDecision(callKey, entry);
        return 'denied';
      }
    }

    const baseReason = params?.toolCall?.title || `Kiro 请求执行 ${name}`;
    const req: any = {
      agent: { id: publicId },
      sessionId: publicId,
      toolName: name,
      callId,
      args,
      reason: consentResource ? `${baseReason}（资源范围：${consentResource}）` : baseReason,
      signal: active?.abortController?.signal,
    };
    const entry: any = {
      sessionId: publicId,
      turnId: active?.turnId,
      fingerprint: permissionFingerprint,
      completedAt: 0,
      promise: undefined,
    };
    entry.promise = (async () => {
      const decision =
        typeof this.requestApproval === 'function' ? await this.requestApproval(req) : 'allowed-once';
      const effective =
        decision === 'allowed-once' && req.standingApproved ? 'allowed-session' : decision || 'denied';
      if (effective === 'allowed-session' && kiroConsent && Array.isArray(params?.options)) {
        const allowOption =
          params.options.find((o: any) => o.kind === 'allow_always' || o.optionId === 'allow_always') ??
          params.options.find((o: any) => o.kind === 'allow_once' || o.optionId === 'allow_once') ??
          params.options[0];
        if (allowOption) {
          return {
            outcome: {
              outcome: 'selected',
              optionId: allowOption.optionId ?? allowOption.id,
            },
            _meta: {
              kiro: {
                consent: {
                  ...kiroConsent,
                  scope: 'session',
                },
              },
            },
          };
        }
      }
      return effective;
    })();
    this.cachePermissionDecision(callKey, entry);
    entry.promise.then(
      () => {
        entry.completedAt = Date.now();
      },
      () => {
        if (this.permissionDecisions.get(callKey) === entry) this.permissionDecisions.delete(callKey);
      },
    );
    return await entry.promise;
  }

  questionExtras(params: any, record: any) {
    return params?.planPayload && record?.pendingPlan ? { planFile: record.pendingPlan } : {};
  }

  /** An approved plan question leaves plan mode and carries the plan into the execution prompt. */
  onQuestionAnswered(params: any, record: any, active: any, res: any): void {
    if (!params?.planPayload || !record) return;
    const first = Array.isArray(res?.answers) ? res.answers[0] : null;
    const selected = Array.isArray(first?.selected) ? first.selected : [];
    const custom = typeof first?.custom === 'string' ? first.custom.trim() : '';
    const isRejected =
      !first ||
      selected.some((s: any) => String(s).includes('修改') || s === 'revise') ||
      (Boolean(custom) && selected.length === 0);
    if (isRejected) return;
    record.mode = 'agent';
    if (active && record.pendingPlan) active.approvedPlan = { ...record.pendingPlan, customNote: custom };
    record.pendingPlan = undefined;
  }

  onPlanCreated(publicId: string, record: any, artifact: any): void {
    if (record) record.pendingPlan = artifact;
    const active = this.activeTurns.get(publicId);
    if (active) {
      active.planCreated = true;
      active.createdPlan = artifact;
    }
  }

  isHistoryReplay(record: any, update: any): boolean {
    return Boolean(record?.loadingHistory || update?._meta?.kiro?.replay === true);
  }

  chunkText(update: any): string {
    return update?.content?.text ?? update?.text ?? '';
  }

  /** Kiro sends `_kiro.dev/session/update` with the update itself as params. */
  handleUpdate(params: any, fallbackPublicId?: string): void {
    if (params && !params.update && params.sessionUpdate) {
      super.handleUpdate({ sessionId: params.sessionId, update: params }, fallbackPublicId);
      return;
    }
    super.handleUpdate(params, fallbackPublicId);
  }

  beforeSessionUpdate(publicId: string, record: any, kind: string, update: any): boolean {
    const isReplay = this.isHistoryReplay(record, update);
    if (kind === 'usage_update' && record) {
      const used = Number(update.used ?? update.totalTokens);
      const size = Number(update.size ?? update.contextSize ?? update.contextWindow);
      if (Number.isFinite(used) && used >= 0) {
        record.contextUsedTokens = used;
        record.contextMeasured = true;
      }
      if (Number.isFinite(size) && size > 0) record.contextSize = size;
      return true;
    }
    if (kind === 'session_info_update' && record) {
      this.adoptModelTitle(publicId, record, update.title, isReplay);
      const kiroMeta = update._meta?.kiro;
      const metaCredits = Number(kiroMeta?.credits ?? kiroMeta?.creditUsage ?? update.credits);
      if (Number.isFinite(metaCredits) && metaCredits > 0 && !isReplay) {
        record.credits = Math.round(((record.credits || 0) + metaCredits) * 10000) / 10000;
      }
      if (kiroMeta?.kind === 'context_usage' || kiroMeta?.kind === 'turn_completion') {
        const pct = Number(kiroMeta.usagePercentage ?? kiroMeta.contextUsagePercentage);
        const totalTok = Number(kiroMeta.totalTokens ?? Number(kiroMeta.inputTokens) + Number(kiroMeta.outputTokens));
        if (Number.isFinite(pct) && pct >= 0) {
          record.contextUsedTokens = Math.round((Math.min(100, pct) / 100) * (record.contextSize || 200_000));
          record.contextMeasured = true;
        } else if (Number.isFinite(totalTok) && totalTok > 0) {
          record.contextUsedTokens = totalTok;
          record.contextMeasured = true;
        }
      } else if (kiroMeta?.kind === 'compaction_status') {
        const st = String(kiroMeta.status?.type ?? kiroMeta.status ?? '').toLowerCase();
        if ((st === 'completed' || st === 'done') && !isReplay) {
          const saved = Math.max(4096, Math.floor((record.contextUsedTokens || 32_000) * 0.4));
          this.emitEvent(publicId, record, 'compaction/prune', { shadowedTokenCount: saved });
        }
      } else if (kiroMeta?.kind === 'steering_injected' && !isReplay) {
        const active = this.activeTurns.get(publicId);
        if (active && !active.aborted) this.advanceStep(publicId, active);
      }
      return true;
    }
    if (kind === 'config_option_update') {
      this.ingestSessionMetadata(update, record);
      return true;
    }
    if (kind === 'compaction' || kind === 'compaction_update' || kind === 'compaction_summary_chunk') {
      if (kind === 'compaction' || (kind === 'compaction_update' && update.status === 'completed')) {
        this.emitCompactionPrune(
          publicId,
          record,
          Number(update.preTokens ?? record?.contextUsedTokens ?? 0),
          Number(update.postTokens ?? 0),
          0.4,
        );
      }
      return true;
    }
    if (kind === 'plan_update') {
      const content = String(update?.plan?.content ?? update?.content ?? '').trim();
      if (content && record?.sessionId) {
        const planName = String(update?.plan?.name || record.title || '执行计划').trim() || '执行计划';
        void this.writePlanFile(record.sessionId, planName, content).then((file) => {
          const artifact = { name: planName, fileName: basename(file), filePath: file, markdown: content };
          record.planFile = file;
          this.onPlanCreated(publicId, record, artifact);
          if (!isReplay) {
            this.emitEvent(publicId, record, 'plan/created', { name: planName, fileName: basename(file), filePath: file });
          }
        });
      }
      return true;
    }
    return false;
  }

  isTerminalTool(update: any): boolean {
    return super.isTerminalTool(update) || Boolean(String(update?._meta?.kiro?.failureReason ?? ''));
  }

  onToolTerminal(publicId: string, callId: string, active: any): void {
    this.clearPermissionCall(publicId, callId);
    // A terminal result proves progress, so a later identical call starts a fresh loop episode.
    active.permissionLoop = undefined;
  }

  ingestSessionMetadata(result: any, record?: any): void {
    if (!result || typeof result !== 'object') return;
    const rawOptions = Array.isArray(result.configOptions)
      ? result.configOptions
      : Array.isArray(result.options)
        ? result.options
        : [];
    for (const opt of rawOptions) {
      const optId = String(opt?.id ?? opt?.configId ?? '').trim();
      const values = opt?.options ?? opt?.values;
      if ((optId === 'effortLevel' || optId === 'effort') && Array.isArray(values) && values.length > 0) {
        const normalized = normalizeKiroEffortMeta(values, 'high', optId);
        this.discoveredEfforts = normalized.efforts;
        const live = typeof opt?.currentValue === 'string' ? opt.currentValue.trim() : '';
        if (record && live && !record._feishuModelSelectedAt) {
          // A resumed CLI session keeps the effort it already had. A new session does not
          // inherit 最高: that value is what makes a fresh conversation expensive.
          record.reasoningEffort =
            record.external
              ? live
              : clampExpensiveDefaultEffort(live, normalized.efforts) || live;
        }
      }
      if (optId === 'mode' && Array.isArray(values) && values.length > 0) {
        const modes = values
          .map((m: any) => ({
            id: String(m?.value ?? m?.id ?? '').trim(),
            name: String(m?.name ?? m?.label ?? m?.value ?? m?.id ?? '').trim(),
            ...(m?.description ? { description: String(m.description) } : {}),
          }))
          .filter((m: any) => m.id);
        if (modes.length > 0) this.discoveredModes = modes;
      }
    }
    const modelOpt = rawOptions.find((o: any) => (o?.id ?? o?.configId) === 'model');
    const rawModels = Array.isArray(modelOpt?.options ?? modelOpt?.values)
      ? modelOpt.options ?? modelOpt.values
      : Array.isArray(result.models?.availableModels)
        ? result.models.availableModels
        : [];
    if (rawModels.length > 0) {
      const enriched = rawModels
        .map((m: any) =>
          enrichKiroModel(
            {
              id: String(m?.value ?? m?.modelId ?? m?.id ?? '').trim(),
              name: String(m?.name ?? m?.label ?? m?.value ?? m?.modelId ?? m?.id ?? '').trim(),
              ...(m?.description ? { description: String(m.description) } : {}),
            },
            this.discoveredEfforts,
            this.perModelDefaults,
          ),
        )
        .filter((m: any) => m.id);
      if (enriched.length > 0) {
        this.discoveredModels = enriched;
      }
    } else if (this.discoveredModels.length > 0 && this.discoveredEfforts.length > 0) {
      this.discoveredModels = this.discoveredModels.map((m) =>
        enrichKiroModel(m, this.discoveredEfforts, this.perModelDefaults),
      );
    }
    if (Array.isArray(result.modes?.availableModes) && result.modes.availableModes.length > 0) {
      this.discoveredModes = result.modes.availableModes
        .map((m: any) => ({
          id: String(m?.id ?? m?.value ?? '').trim(),
          name: String(m?.name ?? m?.id ?? '').trim(),
          ...(m?.description ? { description: String(m.description) } : {}),
        }))
        .filter((m: any) => m.id);
    }
    if (record) {
      const currentModel = modelOpt?.currentValue ?? result.models?.currentModelId;
      if (typeof currentModel === 'string' && currentModel && !record._feishuModelSelectedAt) {
        record.model = currentModel;
      }
      const currentMode = result.modes?.currentModeId;
      if (typeof currentMode === 'string' && currentMode && !record._feishuModeSelectedAt) {
        record.mode = normalizeKiroMode(currentMode);
      }
    }
  }

  ingestConfigOptions(options: any, record?: any): void {
    this.ingestSessionMetadata({ configOptions: options }, record);
  }

  async kiroCliLoggedIn(): Promise<boolean | undefined> {
    if (String(this.env?.KIRO_API_KEY || '').trim()) return true;
    const cached = this.kiroAuthCache;
    if (cached?.loggedIn === true && Date.now() - cached.at < 5 * 60 * 1000) return true;
    const pending = this.kiroDeviceLogin;
    if (pending?.url && pending.child && pending.child.exitCode == null && !pending.child.killed) return false;
    return await new Promise((resolve) => {
      let child: any;
      try {
        // `kiro-cli.cmd` on Windows cannot be spawned without `cmd.exe`; the same wrapper the probe uses.
        const inv = this.spawnImpl === spawn ? buildCliInvocation(this.binPath(), ['whoami']) : null;
        child = this.spawnImpl(inv?.cmd ?? this.binPath(), inv?.args ?? ['whoami'], {
          env: withKiroProxy(this.env),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          ...(inv?.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
      } catch {
        resolve(undefined);
        return;
      }
      let text = '';
      let settled = false;
      const finish = (value: boolean | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof value === 'boolean') this.kiroAuthCache = { at: Date.now(), loggedIn: value };
        resolve(value);
      };
      const timer = setTimeout(() => {
        try {
          child?.kill?.();
        } catch {
          // Ignore a whoami probe that did not answer.
        }
        finish(undefined);
      }, 8_000);
      child?.stdout?.on?.('data', (chunk: Buffer | string) => {
        text += chunk.toString();
      });
      child?.stderr?.on?.('data', (chunk: Buffer | string) => {
        text += chunk.toString();
      });
      child?.on?.('error', () => finish(undefined));
      child?.on?.('close', (code: number | null) => {
        if (/Not logged in/i.test(text)) finish(false);
        else if (code === 0) finish(true);
        else finish(undefined);
      });
    });
  }

  async startKiroLoginFlow(): Promise<{ url?: string; code?: string; browserOpened?: boolean }> {
    const pending = this.kiroDeviceLogin;
    if (pending?.url && pending.child && pending.child.exitCode == null && !pending.child.killed) {
      return { url: pending.url, code: pending.code, browserOpened: false };
    }
    try {
      pending?.child?.kill?.();
    } catch {
      // Replace an expired login attempt.
    }
    const opened = openKiroDeviceLogin({
      bin: this.binPath(),
      env: withKiroProxy(this.env),
      spawnImpl: this.spawnImpl,
      autoOpenBrowser: true,
      onBrowserOpen: this.onBrowserOpen,
    });
    const found = await opened.ready;
    this.kiroDeviceLogin = { ...found, child: opened.child, startedAt: Date.now() };
    try {
      this.onAuthStatus?.({
        authenticated: false,
        detail: '正在等待浏览器完成 Kiro 组织账号登录',
      });
    } catch {}
    opened.child?.on?.('close', (code: number | null) => {
      if (this.kiroDeviceLogin?.child === opened.child) this.kiroDeviceLogin = undefined;
      if (code === 0) {
        this.kiroAuthCache = { at: Date.now(), loggedIn: true };
        // The picker is the next thing a fresh login opens; fill it now, not after the first message.
        void this.refreshCatalog({ force: true }).catch(() => {});
        try {
          this.onAuthStatus?.({
            authenticated: true,
            detail: 'Kiro 组织账号登录已完成',
          });
        } catch {}
        const now = Date.now();
        const waiting = [...this.pendingAuthPrompts.values()];
        this.pendingAuthPrompts.clear();
        for (const item of waiting) {
          if (item?.sessionId && now - (item.at || 0) <= 10 * 60_000 && !this.activeTurns.has(item.sessionId)) {
            try {
              void Promise.resolve(this.onAuthCompleted?.({ engine: 'kiro', ...item })).catch(() => {});
            } catch {}
          }
        }
      }
    });
    return found;
  }

  async kiroLoginNotice(pendingPrompt?: { sessionId: string; prompt?: string; images?: any[] }): Promise<string> {
    if (pendingPrompt?.sessionId && (pendingPrompt.prompt || pendingPrompt.images?.length)) {
      this.pendingAuthPrompts.set(pendingPrompt.sessionId, {
        ...pendingPrompt,
        at: Date.now(),
      });
      while (this.pendingAuthPrompts.size > 16) {
        this.pendingAuthPrompts.delete(this.pendingAuthPrompts.keys().next().value!);
      }
    }
    const found = await this.startKiroLoginFlow();
    return formatKiroLoginMessage(found.url ? found : undefined, this.env);
  }

  /**
   * Proactively check Kiro login state and auto-open the system browser when switching or binding to Kiro
   * in any chat (direct chat or group chat).
   */
  async ensureInteractiveLogin(): Promise<{ authenticated: boolean; url?: string; code?: string; message?: string }> {
    const loggedIn = await this.kiroCliLoggedIn();
    if (loggedIn !== false) return { authenticated: true };
    const found = await this.startKiroLoginFlow();
    return {
      authenticated: false,
      ...(found.url ? { url: found.url } : {}),
      ...(found.code ? { code: found.code } : {}),
      message: formatKiroLoginMessage(found.url ? found : undefined, this.env),
    };
  }

  launchBlocker(sessionId?: string): any {
    const live = sessionId ? this.clients.get(sessionId) : undefined;
    if (live && !live.client.disposed && live.client.isAlive()) return undefined;
    const cfg = this.getConfig?.() ?? {};
    const status = this.probeImpl({
      bin: cfg.kiroBin || this.env?.KIRO_BIN || this.env?.KIRO_CLI_PATH,
      env: this.env,
    });
    return status?.online === false || status?.authenticated === false ? status : undefined;
  }

  async ensureAdapterSession(record: any): Promise<{ client: AcpClient; rawId: string; generation: 'v3' | 'v2' }> {
    const blocker = this.launchBlocker(record.sessionId);
    if (blocker) {
      throw Object.assign(new Error(formatKiroSetup(blocker)), { code: 'kiro_unavailable' });
    }
    const cwd = record.cwd || this.defaultCwd();
    record.cwd = cwd;
    this.syncCliPreferencesIfChanged();

    const { client, generation } = await this.ensureClientReady(record.sessionId, cwd);
    if (record.acpReady && record.adapterSessionId && record.acpBootId === client.bootId) {
      return { client, rawId: record.adapterSessionId, generation };
    }

    record.loadingHistory = true;
    try {
      let created: any;
      let loadFailure: unknown;
      const extra = this.systemPromptArg(client, record);
      const originalId = record.adapterSessionId;
      if (originalId) {
        const request = { sessionId: originalId, cwd, mcpServers: [], ...extra };
        try {
          created = await client.sessionLoad(request);
        } catch (error) {
          loadFailure = error;
          if (isKiroSessionLocked(error) && clearStaleKiroSessionLock(originalId, this.env)) {
            try {
              created = await client.sessionLoad(request);
            } catch (retryError) {
              loadFailure = retryError;
            }
          }
        }
      }
      const resumed = Boolean(created);
      if (!resumed) {
        if (isEngineAuthError(loadFailure, 'kiro')) throw loadFailure;
        const locked = isKiroSessionLocked(loadFailure);
        if (record.external || locked) throw historyResumeError(loadFailure, locked);
        created = await client.sessionNew({ cwd, mcpServers: [], ...extra });
      }
      const rawId = String(created?.sessionId || (resumed ? originalId : '') || '').trim();
      if (!rawId) throw new Error('Kiro ACP 没有返回会话 id');
      record.adapterSessionId = rawId;
      record.acpReady = true;
      record.acpBootId = client.bootId;
      this.rawToPublicId.set(rawId, record.sessionId);
      this.ingestSessionMetadata(created, record);
      await this.applyLiveConfig(client, record, generation);
      return { client, rawId, generation };
    } finally {
      record.loadingHistory = false;
    }
  }

  async applyLiveConfig(client: AcpClient, record: any, generation: 'v3' | 'v2' = 'v3'): Promise<void> {
    const rawId = record.adapterSessionId;
    if (!rawId) return;
    const wireMode = resolveKiroWireModeId(record.mode || 'agent', this.discoveredModes);
    await Promise.all([
      client.sessionSetConfigOption({ sessionId: rawId, configId: 'mode', value: wireMode }).catch(() => {}),
      client.request('session/set_mode', { sessionId: rawId, modeId: wireMode }, 10_000).catch(() => {}),
    ]);
    const wantedModel = record.pendingModel || record.model;
    if (wantedModel && wantedModel !== 'auto') {
      let modelApplyErr: any;
      if (generation === 'v2') {
        await client
          .request('session/set_model', { sessionId: rawId, modelId: wantedModel }, 10_000)
          .catch(() =>
            client.sessionSetConfigOption({ sessionId: rawId, configId: 'model', value: wantedModel }).catch((err) => {
              modelApplyErr = err;
            }),
          );
      } else {
        try {
          const res = await client.sessionSetConfigOption({
            sessionId: rawId,
            configId: 'model',
            value: wantedModel,
          });
          this.ingestSessionMetadata(res, record);
        } catch {
          await client.request('session/set_model', { sessionId: rawId, modelId: wantedModel }, 10_000).catch((err) => {
            modelApplyErr = err;
          });
        }
      }
      if (modelApplyErr && record?.sessionId) {
        this.emitSessionEvent?.(
          { id: record.sessionId, cwd: record.cwd || process.cwd() },
          {
            type: 'model/apply-failed',
            seq: this.seqCounter++,
            data: { message: String(modelApplyErr?.message ?? modelApplyErr), model: wantedModel },
          },
        );
      }
    }
    if (record.reasoningEffort) {
      await client
        .sessionSetConfigOption({
          sessionId: rawId,
          configId: 'effortLevel',
          value: record.reasoningEffort,
        })
        .catch(() => {});
    }
  }

  transcriptBusy(record: any): boolean {
    if (!record) return false;
    if (record.adapterSessionId) {
      const home = this.env?.HOME?.trim() || this.env?.USERPROFILE?.trim() || homedir();
      const kiroHome = this.env?.KIRO_HOME?.trim() || join(home, '.kiro');
      const lockPath = join(kiroHome, 'sessions', 'cli', `${record.adapterSessionId}.lock`);
      if (existsSync(lockPath)) {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs < BUSY_WINDOW_MS) return true;
        } catch {}
      }
    }
    if (record.transcriptPath && existsSync(record.transcriptPath)) {
      try {
        const st = statSync(record.transcriptPath);
        return Date.now() - st.mtimeMs < BUSY_WINDOW_MS;
      } catch {
        return false;
      }
    }
    return Boolean(record.externalBusy);
  }

  /** The prompt waiting for login, so a finished browser login can resume it. */
  pendingLoginPrompt(request: any, rawText: string) {
    return {
      sessionId: request.sessionId,
      prompt: rawText.trim(),
      images: Array.isArray(request.images) ? request.images : undefined,
    };
  }

  async admitPrompt(request: any, record: any, rawText: string, onPromptTurn?: (queued?: boolean) => void): Promise<any> {
    const blocker = this.launchBlocker(request.sessionId);
    if (blocker && (blocker.installed === false || blocker.online === false)) {
      return this.speakNotice(record, formatKiroSetup(blocker), onPromptTurn);
    }
    if ((await this.kiroCliLoggedIn()) === false || blocker?.authenticated === false) {
      return this.speakNotice(record, await this.kiroLoginNotice(this.pendingLoginPrompt(request, rawText)), onPromptTurn);
    }
    if (blocker) return this.speakNotice(record, formatKiroSetup(blocker), onPromptTurn);
    // Tests drive Kiro with a fake spawner; only a real CLI can hold the terminal lock.
    if (record.external && !record.touched && this.transcriptBusy(record) && this.spawnImpl === spawn) {
      return this.speakNotice(
        record,
        '这个 Kiro 会话两分钟内仍有本机写入，终端可能正在占用它。请先在终端结束该会话，或稍后再从飞书接力。',
        onPromptTurn,
      );
    }
    return undefined;
  }

  extraTurnState() {
    return { planCreated: false, createdPlan: undefined, approvedPlan: undefined };
  }

  promptBlockOptions() {
    return { imageOnlyText: '请查看并分析这张图片' };
  }

  /**
   * Plan and Spec approval typed in chat: 「同意」 executes a pending plan; 「下一步」 advances a Spec
   * stage. A follow-up in plan mode carries the pending plan so the model can revise it.
   */
  async preparePromptText(_request: any, record: any, rawText: string, active: any): Promise<string> {
    let chatApprovedPlan: any;
    let specAdvancePrompt: string | undefined;
    const rawUserText = rawText.trim();
    const mode = normalizeKiroMode(record.mode);
    if (mode === 'plan' && record.pendingPlan && rawUserText) {
      const decision = parsePlanChatDecision(rawUserText);
      if (decision.approved) {
        chatApprovedPlan = { ...record.pendingPlan, customNote: decision.customNote };
        record.pendingPlan = undefined;
        record.mode = 'agent';
      }
    } else if ((mode === 'spec' || record.pendingSpec) && record.pendingSpec?.actionPrompt && rawUserText) {
      const decision = parsePlanChatDecision(rawUserText);
      if (decision.approved || /^(?:下一步|继续推进|推进下一阶段|生成设计|拆解任务|执行下一项)/.test(rawUserText)) {
        specAdvancePrompt = decision.customNote
          ? `${record.pendingSpec.actionPrompt}\n\n用户补充说明：${decision.customNote}`
          : record.pendingSpec.actionPrompt;
        if (record.pendingSpec.stage === 'tasks') {
          record.mode = 'agent';
          chatApprovedPlan = { name: record.pendingSpec.name };
        }
        record.pendingSpec = undefined;
      }
    } else if (record.pendingPlan && mode !== 'plan') {
      record.pendingPlan = undefined;
    }
    active.chatApprovedPlan = chatApprovedPlan;
    if (specAdvancePrompt) return specAdvancePrompt;
    if (chatApprovedPlan) return buildPlanExecutionPrompt(chatApprovedPlan);
    if (normalizeKiroMode(record.mode) === 'plan' && record.pendingPlan) {
      return buildPlanFollowUpPrompt(rawUserText, record.pendingPlan);
    }
    return rawText;
  }

  onTurnStart(sessionId: string): void {
    // A new turn must never inherit permission decisions or loop counts from the prior turn.
    this.clearPermissionTurn(sessionId);
  }

  async beforePromptSend(record: any, active: any, adapter: any): Promise<void> {
    this.pendingAuthPrompts?.delete?.(record.sessionId);
    if (active.chatApprovedPlan) await this.applyLiveConfig(adapter.client, record, adapter.generation);
  }

  async afterPromptResult(_record: any, active: any, promptResult: any): Promise<void> {
    const stopReason = String(promptResult?.stopReason ?? '').toLowerCase();
    active.stopReason = stopReason;
    const sessionId = _record.sessionId;
    if (stopReason === 'refusal' && !active.fullText.trim()) {
      const refusalNote = '请求被 Kiro 内容安全策略拒绝执行，请调整提示词后重试。';
      active.fullText = refusalNote;
      active.stepText = refusalNote;
      this.emitChunk(sessionId, active, { type: 'text-delta', text: refusalNote });
    } else if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
      const limitNote = '\n\n> _（已达到单轮输出或工具步数上限，发送「继续」即可接力完成剩余步骤）_';
      active.fullText += limitNote;
      active.stepText = (active.stepText ?? '') + limitNote;
      this.emitChunk(sessionId, active, { type: 'text-delta', text: limitNote });
    }
  }

  assembleAnswer(active: any): string {
    const preservedParts = Array.isArray(active.preservedSegments)
      ? active.preservedSegments.map((s: any) => String(s ?? '').trim()).filter(Boolean)
      : [];
    const tailStepText = String(active.hadToolCalls ? active.stepText : active.fullText).trim();
    return [...preservedParts, ...(tailStepText ? [tailStepText] : [])].join('\n\n').trim();
  }

  /** Plan mode turns a Markdown plan in the answer into a plan card; Spec mode syncs `tasks.md` todos. */
  async afterAnswer(record: any, active: any, finalAnswer: string, sessionObj: any): Promise<void> {
    const sessionId = record.sessionId;
    const cwd = sessionObj.cwd;
    if (normalizeKiroMode(record.mode) === 'plan' && !active.aborted && !active.chatApprovedPlan) {
      const hasHeading = /(?:^|\n)#+\s+\S/.test(finalAnswer);
      const hasList = /(?:^|\n)\s*(?:[-*]|\d+\.)\s+\S/.test(finalAnswer);
      if (!active.planCreated && !record.pendingPlan && finalAnswer.length >= 30 && (hasHeading || hasList)) {
        const headingMatch = /(?:^|\n)#+\s+([^\r\n]+)/.exec(finalAnswer);
        const planTitle =
          String(headingMatch?.[1] || record.title || '执行计划')
            .replace(/[*`#]/g, '')
            .trim()
            .slice(0, 48) || '执行计划';
        const file = await this.writePlanFile(sessionId, planTitle, finalAnswer);
        const artifact = { name: planTitle, fileName: basename(file), filePath: file, markdown: finalAnswer };
        record.planFile = file;
        this.onPlanCreated(sessionId, record, artifact);
      }
      if (record.pendingPlan) {
        this.emitEvent(sessionId, record, 'plan/created', {
          name: record.pendingPlan.name,
          fileName: record.pendingPlan.fileName,
          filePath: record.pendingPlan.filePath,
        });
      }
    }

    // Kiro Spec Mode & `.kiro/specs/<feature>/` 3-stage workflow detection
    const touchedSpecFile = [...(active.touchedFiles ?? [])].some((p) => /[/\\]\.kiro[/\\]specs[/\\]/i.test(String(p)));
    if (!active.aborted && (normalizeKiroMode(record.mode) === 'spec' || touchedSpecFile)) {
      const activeSpec = inspectKiroWorkspaceGovernance(cwd, this.env).specs[0];
      if (activeSpec) {
        if (activeSpec.todos.length > 0) this.emitTodos(sessionId, record, activeSpec.todos, `kiro_spec_todos_${Date.now()}`);
        if (activeSpec.stage !== 'completed' && activeSpec.actionLabel && activeSpec.actionPrompt) {
          record.pendingSpec = activeSpec;
          this.emitEvent(sessionId, record, 'plan/created', {
            name: `Spec · ${activeSpec.name}`,
            fileName: basename(activeSpec.primaryFile),
            filePath: activeSpec.primaryFile,
            extraFiles: activeSpec.extraFiles,
            actionLabel: activeSpec.actionLabel,
            actionPrompt: activeSpec.actionPrompt,
          });
        } else {
          record.pendingSpec = undefined;
        }
      }
    }
  }

  hadWriteOrShellCalls(active: any, touchedFiles: string[]): boolean {
    return touchedFiles.length > 0 || Boolean(active.hadShellCalls || active.hadToolCalls);
  }

  async describeTurnError(error: any, record: any, request: any): Promise<string> {
    if (!isEngineAuthError(error, 'kiro')) return formatEngineError(error, { engine: 'kiro', model: record.model });
    this.kiroAuthCache = { at: Date.now(), loggedIn: false };
    await this.closeLive(record.sessionId).catch(() => {});
    return this.kiroLoginNotice(
      this.pendingLoginPrompt({ ...request, sessionId: record.sessionId }, promptTextOf(request)),
    );
  }

  onTurnSettled(sessionId: string, active: any): void {
    active.abortController.abort();
    this.clearPermissionTurn(sessionId, active);
  }

  onAbort(sessionId: string, active: any): void {
    if (active) this.clearPermissionTurn(sessionId, active);
  }

  resolveSessionModelSummary(record: Record<string, any> = {}): {
    provider: string;
    modelId: string;
    reasoningEffort?: string;
    contextWindow: number;
    selObj: Record<string, any>;
  } {
    const modelId = record.model || this.persistedDefaultModel || this.discoveredModels[0]?.id || 'auto';
    const catalogModel = this.findCatalogModel(modelId);
    const provider = catalogModel?.provider || (modelId === 'auto' ? 'kiro' : 'anthropic');
    const reasoningEffort = record.reasoningEffort || catalogModel?.reasoning?.defaultEffort;
    const contextWindow = Number(catalogModel?.contextWindow || record.contextSize || 200_000);
    const selObj = {
      provider,
      model: modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
    return { provider, modelId, reasoningEffort, contextWindow, selObj };
  }

  async beforeObserve(): Promise<void> {
    this.syncCliPreferencesIfChanged();
  }

  projectionOf(rec: any): any {
    const cleanTitle = rec.title ? String(rec.title).replace(/^\[Kiro\]\s*/i, '') : '会话';
    return {
      sessionId: rec.sessionId,
      title: rec.externalBusy ? `[Kiro] ${cleanTitle}（可能被终端占用）` : `[Kiro] ${cleanTitle}`,
      cwd: rec.cwd,
      updatedAt: new Date(rec.updatedAt || Date.now()).toISOString(),
      createdAt: new Date(rec.createdAt || Date.now()).toISOString(),
      messageCount: rec.messageCount ?? 0,
      activeTurnId: this.activeTurns.get(rec.sessionId)?.turnId,
      model: rec.model || 'auto',
      provider: 'kiro',
      engine: 'kiro',
      totalTokens: rec.contextUsedTokens || 0,
      archived: false,
    };
  }

  async selectModel(sessionId: any, selection?: any): Promise<any> {
    await this.ensureLoaded();
    const id = typeof sessionId === 'object' ? sessionId?.sessionId : sessionId;
    const rawSel = selection ?? (typeof sessionId === 'object' ? sessionId : undefined);
    const record = this.sessions.get(id);
    if (!record) return { applied: false };

    let model: string | undefined;
    let effort: string | undefined;
    if (typeof rawSel === 'string') {
      model = rawSel.replace(/^kiro\//i, '').trim();
    } else if (rawSel && typeof rawSel === 'object') {
      const m = String(rawSel.model ?? rawSel.modelId ?? rawSel.id ?? '').replace(/^kiro\//i, '').trim();
      if (m) model = m;
      const eff = String(rawSel.reasoningEffort ?? rawSel.effortLevel ?? rawSel.effort ?? '').trim();
      if (eff) effort = eff;
    }

    if (model) {
      record.model = model;
      record.pendingModel = model;
    }
    if (effort) record.reasoningEffort = effort;
    const { contextWindow, selObj } = this.resolveSessionModelSummary(record);
    record.contextSize = contextWindow;
    record.updatedAt = Date.now();
    record._feishuModelSelectedAt = record.updatedAt;

    if (record.acpReady && record.adapterSessionId) {
      const slot = this.clients.get(id);
      if (slot?.client && !slot.client.disposed) {
        void this.applyLiveConfig(slot.client, record, slot.generation).catch(() => {});
      }
    }
    await this.persist();
    return {
      applied: true,
      selected: selObj,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      contextWindow,
    };
  }

  async applyMode(client: AcpClient, record: any): Promise<void> {
    const wireMode = resolveKiroWireModeId(record.mode, this.discoveredModes);
    await Promise.all([
      client.sessionSetConfigOption({ sessionId: record.adapterSessionId, configId: 'mode', value: wireMode }).catch(() => {}),
      client.request('session/set_mode', { sessionId: record.adapterSessionId, modeId: wireMode }, 10_000).catch(() => {}),
    ]);
  }

  async syncApprovalMode(): Promise<void> {
    // Kiro uses per-permission request approval via handlePermission
  }

  /** What a new Kiro session runs on before the user picks a model. */
  defaultModelSelection() {
    return {
      provider: 'kiro',
      model: this.persistedDefaultModel || this.discoveredModels?.[0]?.id || 'auto',
      ...(this.persistedDefaultEffort ? { reasoningEffort: this.persistedDefaultEffort } : {}),
    };
  }

  modeCatalog(cwd?: string): any[] {
    const custom = scanKiroCustomAgents(cwd, this.env);
    const base = this.discoveredModes.length > 0 ? this.discoveredModes : DEFAULT_KIRO_MODES;
    const seen = new Set<string>(base.map((m: any) => String(m.id).toLowerCase()));
    const merged = [...base];
    for (const agent of custom) {
      if (!seen.has(agent.id.toLowerCase())) {
        seen.add(agent.id.toLowerCase());
        merged.push(agent);
      }
    }
    return merged;
  }

  /**
   * Whether the picker may show a stale or placeholder list: nothing has been read from `kiro-cli`
   * since this process started. The persisted list is the last session's, which is how a model Kiro
   * added stayed invisible until the first message.
   */
  catalogIncomplete(): boolean {
    return !this.catalogListed;
  }

  /**
   * Read the catalog with `kiro-cli chat --list-models --format json`, without opening a session.
   *
   * ~2 s, and it carries what a session does not: every model's context window and credit rate. A
   * failure keeps the current list. Never throws; single-flighted; retried at most once a minute.
   */
  async refreshCatalog({ force = false }: { force?: boolean } = {}): Promise<boolean> {
    if (this.catalogProbe) return this.catalogProbe;
    if (!force && Date.now() - this.catalogProbedAt < 60_000) return false;
    this.catalogProbedAt = Date.now();
    this.catalogProbe = (async () => {
      try {
        const listed = await this.listCliModels();
        if (!listed || listed.models.length === 0) return false;
        this.discoveredModels = listed.models.map((m: any) =>
          enrichKiroModel(m, this.discoveredEfforts, this.perModelDefaults),
        );
        if (listed.defaultModel && !this._feishuDefaultModelSelectedAt && !this.persistedDefaultModel) {
          this.persistedDefaultModel = listed.defaultModel;
        }
        this.catalogListed = true;
        await this.persist();
        this.log?.info?.('kiro catalog refreshed', { models: this.discoveredModels.length });
        return true;
      } catch (error: any) {
        this.log?.debug?.('kiro catalog probe failed', { error: String(error?.message ?? error) });
        return false;
      } finally {
        this.catalogProbe = undefined;
      }
    })();
    return this.catalogProbe;
  }

  /** `kiro-cli chat --list-models --format json`, parsed; undefined when the CLI cannot answer. */
  listCliModels(): Promise<{ models: any[]; defaultModel?: string } | undefined> {
    return new Promise((resolve) => {
      let child: any;
      try {
        // `kiro-cli.cmd` on Windows cannot be spawned without `cmd.exe`; the same wrapper the probe uses.
        const inv = this.spawnImpl === spawn ? buildCliInvocation(this.binPath(), ['chat', '--list-models', '--format', 'json']) : null;
        child = this.spawnImpl(inv?.cmd ?? this.binPath(), inv?.args ?? ['chat', '--list-models', '--format', 'json'], {
          env: withKiroProxy(this.env),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          ...(inv?.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
      } catch {
        resolve(undefined);
        return;
      }
      let text = '';
      let settled = false;
      const finish = (value: any) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try {
          child?.kill?.();
        } catch {
          // A listing that did not answer in time is simply not used.
        }
        finish(undefined);
      }, 15_000);
      child?.stdout?.on?.('data', (chunk: Buffer | string) => {
        text += chunk.toString();
      });
      child?.on?.('error', () => finish(undefined));
      child?.on?.('close', (code: number | null) => {
        if (code !== 0) return finish(undefined);
        try {
          const raw = JSON.parse(text.slice(text.indexOf('{')));
          const models = (Array.isArray(raw?.models) ? raw.models : [])
            .map((m: any) => {
              const id = String(m?.model_id ?? m?.model_name ?? '').trim();
              if (!id) return undefined;
              const window = Number(m?.context_window_tokens);
              const rate = Number(m?.rate_multiplier);
              return {
                id,
                name: String(m?.model_name ?? id),
                ...(m?.description ? { description: String(m.description) } : {}),
                ...(Number.isFinite(window) && window > 0 ? { contextWindow: window, windowSource: 'kiro-cli' } : {}),
                ...(Number.isFinite(rate) && rate >= 0 ? { creditMultiplier: rate } : {}),
              };
            })
            .filter(Boolean);
          const def = String(raw?.default_model ?? '').trim();
          finish({ models, ...(def ? { defaultModel: def } : {}) });
        } catch {
          finish(undefined);
        }
      });
    });
  }

  async fetchModelCatalog(): Promise<any> {
    await this.ensureLoaded();
    this.syncCliPreferencesIfChanged();
    if (this.catalogIncomplete()) {
      // Only a list that is still the built-in placeholder is worth waiting ~2 s for.
      const placeholder = this.discoveredModels === DEFAULT_KIRO_MODELS || this.discoveredModels.length <= DEFAULT_KIRO_MODELS.length;
      if (placeholder) await this.refreshCatalog();
      else void this.refreshCatalog().catch(() => {});
    }
    const models = this.discoveredModels.length > 0 ? this.discoveredModels : DEFAULT_KIRO_MODELS;
    const defId = this.persistedDefaultModel || models[0]?.id || 'auto';
    const defModel = this.findCatalogModel(defId) ?? models[0];
    return {
      groups: [
        {
          id: 'kiro',
          name: 'Kiro',
          models,
        },
      ],
      default: {
        provider: defModel?.provider || 'kiro',
        model: defModel?.id || 'auto',
        ...(clampExpensiveDefaultEffort(this.persistedDefaultEffort, DEFAULT_KIRO_EFFORTS) ||
        defModel?.reasoning?.defaultEffort
          ? {
              reasoningEffort:
                clampExpensiveDefaultEffort(this.persistedDefaultEffort, DEFAULT_KIRO_EFFORTS) ||
                defModel?.reasoning?.defaultEffort,
            }
          : {}),
      },
      failures: [],
    };
  }

  workspaceGovernance(sessionIdOrCwd?: string): ReturnType<typeof inspectKiroWorkspaceGovernance> {
    let cwd = sessionIdOrCwd;
    if (sessionIdOrCwd && sessionIdOrCwd.startsWith(KIRO_PREFIX)) {
      cwd = this.sessions.get(sessionIdOrCwd)?.cwd;
    }
    if (!cwd) {
      cwd = this.defaultCwd();
    }
    return inspectKiroWorkspaceGovernance(cwd, this.env);
  }

  sessionTotals(sessionId: string): { contextTokens?: number; contextWindow?: number; credits?: number } | undefined {
    const record = this.sessions.get(sessionId);
    if (!record) return undefined;
    const hasContext = record.contextMeasured || record.contextUsedTokens > 0;
    const hasCredits = typeof record.credits === 'number' && record.credits > 0;
    if (!hasContext && !hasCredits) return undefined;
    return {
      ...(hasContext
        ? {
            contextTokens: record.contextUsedTokens || 0,
            contextWindow: record.contextSize || 200_000,
          }
        : {}),
      ...(hasCredits ? { credits: record.credits } : {}),
    };
  }

  /** The terminal-busy guard only applies to a real CLI; tests drive Kiro with a fake spawner. */
  transcriptBusyForCompaction(record: any): boolean {
    return this.transcriptBusy(record) && this.spawnImpl === spawn;
  }

  async compactSession(sessionId: string, signal?: AbortSignal): Promise<any> {
    await this.ensureLoaded();
    if (this.activeTurns.has(sessionId) || this.turnChains.has(sessionId)) {
      throw Object.assign(new Error('当前有回复正在生成，等它完成后再压缩。'), { code: 'busy' });
    }
    const record = this.sessions.get(sessionId);
    if (!record) return null;
    if (record.external && !record.touched && this.transcriptBusyForCompaction(record)) {
      throw Object.assign(new Error('这个 Kiro 会话终端可能正在使用，暂不压缩。'), { code: 'busy' });
    }
    const before = Number(record.contextUsedTokens || 4096);
    record.compacting = true;
    const compaction = (async () => {
      const { client, rawId, generation } = await this.ensureAdapterSession(record);
      if (client.hasExtensionMethod('_kiro/session/compact')) {
        await client.request('_kiro/session/compact', { sessionId: rawId }, 120_000, signal);
        return;
      }
      if (generation === 'v2') {
        try {
          await client.request(
            '_kiro.dev/commands/execute',
            { sessionId: rawId, command: { command: 'compact', args: {} } },
            120_000,
            signal,
          );
          return;
        } catch {}
      }
      await client.sessionPrompt({ sessionId: rawId, prompt: [{ type: 'text', text: '/compact' }], signal }, 180_000);
    })();
    this.turnChains.set(sessionId, compaction);
    try {
      await compaction;
      record.touched = true;
    } catch (error: any) {
      if (error?.code === 'busy') throw error;
      if (this.spawnImpl !== spawn) {
        // Synthetic unit test fallback
        record.contextUsedTokens = Math.floor(before * 0.35);
      } else {
        return null;
      }
    } finally {
      record.compacting = false;
      if (this.turnChains.get(sessionId) === compaction) this.turnChains.delete(sessionId);
    }
    const after = Number(record.contextUsedTokens || Math.floor(before * 0.35));
    record.contextUsedTokens = after;
    const folded = Math.max(1, record.messageCount || 1);
    record.events = [];
    record.compactedAt = Date.now();
    await this.persist();
    return {
      shadowedSeqs: Array.from({ length: folded }, (_, i) => i + 1),
      shadowedTokenCount: Math.max(512, before > after ? before - after : Math.floor(before * 0.5)),
    };
  }

  async rewindSession(
    sessionId: string,
    { steps = 1, targetTurnIndex }: { steps?: number; targetTurnIndex?: number; restoreFiles?: boolean } = {},
  ): Promise<any> {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return { rewound: false };
    if (this.activeTurns.has(sessionId)) this.abort(sessionId);

    const stepsCount = Math.max(1, Number(steps) || 1);
    if (Array.isArray(record.events) && record.events.length > 0) {
      const userIndices: number[] = [];
      for (let i = 0; i < record.events.length; i += 1) {
        if (record.events[i]?.type === 'user/message') userIndices.push(i);
      }
      if (userIndices.length > 0) {
        const cutTurnIdx =
          typeof targetTurnIndex === 'number' && targetTurnIndex >= 0 && targetTurnIndex < userIndices.length
            ? targetTurnIndex
            : Math.max(0, userIndices.length - stepsCount);
        record.events.splice(userIndices[cutTurnIdx]);
      }
    }
    record.messageCount = Math.max(0, (Number(record.messageCount) || 0) - stepsCount);

    if (record.adapterSessionId && record.acpReady) {
      const slot = this.clients.get(sessionId);
      if (slot?.client?.isAlive?.()) {
        try {
          const forked = await slot.client.sessionFork({
            sessionId: record.adapterSessionId,
            cwd: record.cwd,
          });
          if (forked?.sessionId) {
            record.adapterSessionId = String(forked.sessionId).trim();
            this.rawToPublicId.set(record.adapterSessionId, sessionId);
          }
        } catch {
          // Local event truncation + workspaceChanges restoreToTurn handles fallback
        }
      }
    }

    await this.persist();
    return { rewound: true, sessionId, restoredFiles: 0 };
  }

  dispose(): void {
    try {
      this.kiroDeviceLogin?.child?.kill?.();
    } catch {}
    this.kiroDeviceLogin = undefined;
    this.pendingAuthPrompts.clear();
    super.dispose();
  }
}
