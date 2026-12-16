/**
 * Codex ACP engine.
 *
 * One `codex-acp` subprocess per live session. Cold create returns a local `codex:<uuid>`
 * immediately; the first prompt performs `session/load` (resume) or `session/new`.
 * The adapter owns Codex App Server. Idle sessions are closed with `session/close`.
 *
 * Session, turn and stream handling live in `AcpSessionEngine`; this file holds what is
 * Codex-specific: rollout history, the adapter launch, and the `reasoning_effort` / `fast-mode`
 * config options.
 *
 * @module src/engines/codex/driver
 */

import { spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { AcpClient } from '../acp/client.js';
import { AcpSessionEngine, BUSY_WINDOW_MS } from '../acp/session-engine.js';
import { CODEX_PREFIX } from '../catalog.js';
import { clampExpensiveDefaultEffort, isExpensiveEffort } from '../shared/models.js';
import {
  CODEX_MODES,
  codexCatalogFromDebugModels,
  CODEX_FAST_OPTION,
  DEFAULT_CODEX_MODELS,
  enrichCodexModel,
  normalizeCodexMode,
  PERMISSION_PROFILE_PREFIX,
} from './models.js';
import { resolveExecutable } from '../contract.js';
import { codexHomeDir, DEFAULT_CODEX_BINS, formatCodexSetup, probeCodexAgent, resolveCodexAdapterEntry } from './probe.js';
import { withToolchainPath } from '../../shared/toolchain.js';

const HISTORY_HEAD_BYTES = 16 * 1024;
// A Codex `session_meta` line embeds the full base instructions, so it is routinely 20–24 KB —
// larger than the first read above. Growing the window until a newline is found keeps those
// rollouts discoverable instead of silently dropping them.
const HISTORY_HEAD_MAX_BYTES = 4 * 1024 * 1024;
const HISTORY_MAX_ROLLOUTS = 2_000;
/** How a codex-acp child session id names its root: `<root>:subagent:<child>`. */
const SUBAGENT_SEPARATOR = ':subagent:';
/** Key the driver stamps on a child update, naming the parent's subagent row. */
const CHILD_MARK = '__codexSubagentCallId';
/** Child updates that describe the child session itself and must not touch the root record. */
const CHILD_PRIVATE_UPDATES = new Set([
  'config_option_update',
  'current_mode_update',
  'session_info_update',
  'usage_update',
  'available_commands_update',
]);
/** How much of a subagent's report its row keeps. */
const SUBAGENT_REPORT_MAX = 16_000;

/** Select options flattened: grouped options (`Sandbox Modes` / `Permission Profiles`) included. */
function flattenOptionValues(values: any[]): any[] {
  const out: any[] = [];
  for (const item of values) {
    if (Array.isArray(item?.options)) out.push(...item.options);
    else out.push(item);
  }
  return out;
}
const CODEX_SPEC = {
  id: 'codex',
  prefix: CODEX_PREFIX,
  label: 'Codex',
  stateFile: 'codex-sessions.json',
  plansDir: 'codex-plans',
  maxLiveConfigKey: 'codexMaxLiveSessions',
  defaultContextSize: 272_000,
  defaultMode: 'agent',
};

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

function isCodexSubagentSource(source: unknown, threadSource?: unknown, parentThreadId?: unknown): boolean {
  if (parentThreadId) return true;
  const ts = String(threadSource ?? '').trim().toLowerCase();
  if (ts === 'subagent' || ts === 'guardian_review') return true;
  if (source && typeof source === 'object') {
    return Boolean((source as Record<string, any>).subagent);
  }
  if (typeof source === 'string' && source.trim().startsWith('{')) {
    return /"subagent"\s*:/.test(source);
  }
  return false;
}

function readCodexSessionIndexNames(codexHome: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!codexHome) return map;
  const indexFile = join(codexHome, 'session_index.jsonl');
  if (!existsSync(indexFile)) return map;
  try {
    const raw = readFileSync(indexFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const id = String(parsed?.id ?? '').trim();
        const name = sanitizeModelSessionTitle(parsed?.thread_name ?? parsed?.title);
        if (id && name) map.set(id, name);
      } catch {
        // Skip malformed line
      }
    }
  } catch {
    // Ignore unreadable session_index.jsonl
  }
  return map;
}

function readCodexStateDbThreads(codexHome: string): Map<
  string,
  {
    cwd?: string;
    title?: string;
    titleSource?: 'model' | 'fallback';
    updatedAtMs?: number;
    archived?: boolean;
    subagent?: boolean;
    rolloutPath?: string;
  }
> {
  const out = new Map<string, any>();
  if (!codexHome || !existsSync(codexHome)) return out;
  let stateFiles: Array<{ name: string; ver: number }> = [];
  try {
    stateFiles = readdirSync(codexHome)
      .map((name) => {
        const m = /^state_(\d+)\.sqlite$/i.exec(name);
        return m ? { name, ver: Number(m[1]) } : null;
      })
      .filter(Boolean) as Array<{ name: string; ver: number }>;
  } catch {
    return out;
  }
  if (stateFiles.length === 0) return out;
  stateFiles.sort((a, b) => b.ver - a.ver);
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) return out;

  const dbPath = join(codexHome, stateFiles[0].name);
  let db: any;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set<string>(
      (db.prepare('PRAGMA table_info(threads)').all() ?? []).map((c: any) => String(c?.name ?? '')),
    );
    if (!cols.has('id') || !cols.has('cwd')) return out;
    const wantedCols = [
      'id',
      'cwd',
      'title',
      'name',
      'preview',
      'first_user_message',
      'updated_at',
      'updated_at_ms',
      'archived',
      'thread_source',
      'source',
      'rollout_path',
    ].filter((c) => cols.has(c));
    const rows = db
      .prepare(`SELECT ${wantedCols.join(', ')} FROM threads ORDER BY updated_at DESC LIMIT 300`)
      .all() ?? [];
    for (const row of rows) {
      const id = String(row?.id ?? '').trim();
      if (!id) continue;
      const subagent = isCodexSubagentSource(row?.source, row?.thread_source);
      const modelTitle = sanitizeModelSessionTitle(row?.name);
      const fallbackTitle = sanitizeModelSessionTitle(row?.title ?? row?.preview ?? row?.first_user_message);
      const rawUpdatedMs = Number(row?.updated_at_ms);
      const rawUpdatedSec = Number(row?.updated_at);
      const updatedAtMs =
        Number.isFinite(rawUpdatedMs) && rawUpdatedMs > 0
          ? rawUpdatedMs
          : Number.isFinite(rawUpdatedSec) && rawUpdatedSec > 0
            ? (rawUpdatedSec > 1e11 ? rawUpdatedSec : rawUpdatedSec * 1000)
            : undefined;
      out.set(id, {
        cwd: typeof row?.cwd === 'string' && row.cwd ? row.cwd : undefined,
        title: modelTitle || fallbackTitle || undefined,
        titleSource: modelTitle ? 'model' : fallbackTitle ? 'fallback' : undefined,
        updatedAtMs,
        archived: Boolean(row?.archived),
        subagent,
        rolloutPath: typeof row?.rollout_path === 'string' && row.rollout_path ? row.rollout_path : undefined,
      });
    }
  } catch {
    // Ignore SQLite schema/lock errors and fall back to JSONL rollouts
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return out;
}

/**
 * Read Codex rollout files under `~/.codex/sessions` (or `historyRoot`), enriched with
 * `~/.codex/session_index.jsonl` and `state_*.sqlite` thread titles while filtering out
 * `guardian_review` / subagent internal threads and archived sessions.
 */
export function scanCodexRollouts(
  rootDir?: string,
  {
    now = Date.now(),
    env = process.env,
    codexHome,
  }: { now?: number; env?: NodeJS.ProcessEnv; codexHome?: string } = {},
) {
  const defaultCodexHome = codexHomeDir(env);
  const root = rootDir || join(defaultCodexHome, 'sessions');
  // Titles live next to `sessions/` (session_index.jsonl, state_*.sqlite). An explicit `codexHome` wins;
  // otherwise a `.../sessions` root implies its parent, and anything else falls back to `$CODEX_HOME`.
  const effectiveCodexHome =
    codexHome || (rootDir && basename(rootDir) === 'sessions' ? dirname(rootDir) : defaultCodexHome);
  const indexNames = readCodexSessionIndexNames(effectiveCodexHome);
  const dbThreads = readCodexStateDbThreads(effectiveCodexHome);

  const foundById = new Map<string, any>();

  if (root && existsSync(root)) {
    const files: string[] = [];
    collectRollouts(root, files, 0);
    for (const filePath of files) {
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const head = readRolloutHead(filePath);
      if (!head?.sessionId || head.subagent) continue;
      const dbMeta = dbThreads.get(head.sessionId);
      if (dbMeta?.subagent || dbMeta?.archived) continue;
      const indexTitle = indexNames.get(head.sessionId);
      // Codex Desktop writes an empty rollout the moment a chat tab is opened. A file that holds
      // nothing but `session_meta` and has no name anywhere is one of those drafts.
      if (!indexTitle && !dbMeta?.title && !head.title && !head.prompt && !head.hasItems) continue;
      const promptTitle = sanitizeModelSessionTitle(head.prompt) || undefined;
      const bestTitle =
        indexTitle || dbMeta?.title || head.title || promptTitle || head.sessionId.slice(0, 8);
      const titleSource = indexTitle
        ? 'model'
        : dbMeta?.titleSource || (head.title || promptTitle ? 'fallback' : undefined);
      const row = {
        sessionId: head.sessionId,
        cwd: head.cwd || dbMeta?.cwd,
        title: bestTitle,
        ...(titleSource ? { titleSource } : {}),
        updatedAt: Math.max(st.mtimeMs || 0, dbMeta?.updatedAtMs || 0) || now,
        externalBusy: now - st.mtimeMs < BUSY_WINDOW_MS,
        path: filePath,
      };
      // A thread can own two rollout files (a resumed copy beside the original). The fresher file
      // is the one Codex appends to, so it wins; the other would resurrect a stale cwd/title.
      const prev = foundById.get(row.sessionId);
      if (!prev || (st.mtimeMs || 0) >= (prev.fileMtimeMs || 0)) {
        foundById.set(row.sessionId, { ...row, fileMtimeMs: st.mtimeMs || 0 });
      }
    }
  }

  // Also include non-archived user threads present in `state_*.sqlite` when scanning default Codex home
  const scanningDefaultHome = !rootDir || effectiveCodexHome === defaultCodexHome;
  if (scanningDefaultHome && dbThreads.size > 0) {
    for (const [threadId, meta] of dbThreads.entries()) {
      if (foundById.has(threadId) || meta.subagent || meta.archived || !meta.cwd) continue;
      if (meta.rolloutPath && /[\\/]archived_sessions[\\/]/i.test(meta.rolloutPath)) continue;
      let mtimeMs = 0;
      if (meta.rolloutPath && existsSync(meta.rolloutPath)) {
        try {
          mtimeMs = statSync(meta.rolloutPath).mtimeMs || 0;
        } catch {}
      }
      const indexTitle = indexNames.get(threadId);
      const bestTitle = indexTitle || meta.title || threadId.slice(0, 8);
      const titleSource = indexTitle ? 'model' : meta.titleSource;
      foundById.set(threadId, {
        sessionId: threadId,
        cwd: meta.cwd,
        title: bestTitle,
        ...(titleSource ? { titleSource } : {}),
        updatedAt: Math.max(mtimeMs, meta.updatedAtMs || 0) || now,
        externalBusy: mtimeMs > 0 && now - mtimeMs < BUSY_WINDOW_MS,
        path: meta.rolloutPath,
      });
    }
  }

  return [...foundById.values()].map(({ fileMtimeMs: _fileMtimeMs, ...row }) => row);
}

function collectRollouts(dir: string, out: string[], depth: number) {
  if (depth > 4 || out.length >= HISTORY_MAX_ROLLOUTS) return;
  let entries: any[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= HISTORY_MAX_ROLLOUTS) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectRollouts(full, out, depth + 1);
      continue;
    }
    if (entry.isFile() && (entry.name.startsWith('rollout-') || entry.name.endsWith('.jsonl'))) {
      out.push(full);
    }
  }
}

function readRolloutHead(filePath: string):
  | { sessionId?: string; cwd?: string; title?: string; subagent?: boolean; prompt?: string; hasItems?: boolean }
  | undefined {
  let raw = '';
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    // Grow the window until the first line is complete. 64 KB also reaches the first user message,
    // which is the only fallback title in a rollout that has no thread name.
    let window = Math.max(HISTORY_HEAD_BYTES, 64 * 1024);
    for (;;) {
      const buf = Buffer.alloc(window);
      const n = readSync(fd, buf, 0, window, 0);
      raw = buf.subarray(0, n).toString('utf8');
      if (n < window || raw.includes('\n') || window >= HISTORY_HEAD_MAX_BYTES) break;
      window = Math.min(window * 4, HISTORY_HEAD_MAX_BYTES);
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let meta: { sessionId: string; cwd?: string; title?: string } | undefined;
  let prompt: string | undefined;
  let hasItems = false;
  for (const line of raw.split(/\n/)) {
    if (!line.startsWith('{')) continue;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = row?.payload && typeof row.payload === 'object' ? row.payload : row;
    const type = String(row?.type || payload?.type || '');
    if (!meta && (!type || type === 'session_meta' || type === 'session')) {
      const sessionId = String(
        payload?.id || payload?.session_id || payload?.thread_id || row?.id || row?.session_id || '',
      ).trim();
      if (sessionId) {
        if (isCodexSubagentSource(payload?.source, payload?.thread_source, payload?.parent_thread_id)) {
          return { sessionId, subagent: true };
        }
        meta = {
          sessionId,
          cwd: typeof payload?.cwd === 'string' ? payload.cwd : undefined,
          title: sanitizeModelSessionTitle(payload?.title ?? payload?.thread_name ?? payload?.preview ?? row?.title),
        };
        continue;
      }
    }
    hasItems = true;
    if (!prompt) prompt = extractRolloutPrompt(payload);
    if (meta && prompt) break;
  }
  return meta ? { ...meta, subagent: false, prompt, hasItems } : undefined;
}

/** Text that Codex or the gateway injects as a `user` message; never a conversation title. */
const INJECTED_USER_TEXT =
  /^(?:#\s*AGENTS\.md|<(?:INSTRUCTIONS|environment_context|user_instructions|system-reminder|external_|turn_aborted|permissions|user_information)|Another language model started|Side conversation boundary|#\s*Context from my IDE)/i;

/** First real user prompt in a rollout, used as a title when Codex wrote no thread name. */
function extractRolloutPrompt(payload: any): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const fromMessage = (content: any) => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return undefined;
    return content
      .map((part: any) => (typeof part === 'string' ? part : part?.text ?? part?.content ?? ''))
      .filter(Boolean)
      .join('\n');
  };
  let text: string | undefined;
  if (payload.role === 'user' && payload.content !== undefined) {
    text = fromMessage(payload.content);
  } else if (payload.type === 'user_message') {
    text = String(payload.message ?? payload.text ?? fromMessage(payload.content) ?? '');
  }
  const clean = String(text ?? '').trim();
  if (!clean) return undefined;
  const firstLine = clean.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  // A message that *opens* with injected context is not the user's prompt: skip the whole message
  // rather than harvesting a line from inside the injected instructions.
  if (!firstLine || firstLine.length < 2) return undefined;
  if (INJECTED_USER_TEXT.test(firstLine)) return undefined;
  if (/^<\/?[a-z][\w-]*[^>]*>$/i.test(firstLine)) return undefined;
  return clean;
}

export interface CodexHistoryTurn {
  turnId: string;
  status: string;
  startedAt?: number;
  completedAt?: number;
  userText: string;
  assistantText: string;
}

function extractHistoryItemText(itemJson: string): { text: string; phase?: string } {
  try {
    const item = JSON.parse(itemJson);
    const phase = typeof item?.phase === 'string' ? item.phase : undefined;
    if (typeof item?.text === 'string') return { text: item.text.trim(), phase };
    if (Array.isArray(item?.content)) {
      const joined = item.content
        .map((part: any) => (typeof part === 'string' ? part : String(part?.text ?? part?.content ?? '')))
        .filter(Boolean)
        .join('\n')
        .trim();
      return { text: joined, phase };
    }
  } catch {
    // Ignore malformed item_json
  }
  return { text: '' };
}

/**
 * Read the most recent turns of a Codex thread from `~/.codex/thread_history_*.sqlite`.
 */
export function readCodexThreadHistory(
  codexHome: string,
  threadId: string,
  limit = 5,
): { totalTurns: number; turns: CodexHistoryTurn[] } {
  const empty = { totalTurns: 0, turns: [] };
  if (!codexHome || !threadId || !existsSync(codexHome)) return empty;
  let historyFiles: Array<{ name: string; ver: number }> = [];
  try {
    historyFiles = readdirSync(codexHome)
      .map((name) => {
        const m = /^thread_history_(\d+)\.sqlite$/i.exec(name);
        return m ? { name, ver: Number(m[1]) } : null;
      })
      .filter(Boolean) as Array<{ name: string; ver: number }>;
  } catch {
    return empty;
  }
  if (historyFiles.length === 0) return empty;
  historyFiles.sort((a, b) => b.ver - a.ver);
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) return empty;

  const clamped = Math.max(1, Math.min(20, Math.floor(Number(limit) || 5)));
  // Newest schema first. A migration can leave an empty newer file beside the one that still
  // holds this thread, and Codex may hold a writer lock while Desktop is open.
  for (const file of historyFiles) {
    const dbPath = join(codexHome, file.name);
    let db: any;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM thread_turns WHERE thread_id = ?')
        .get(threadId);
      const totalTurns = Number(countRow?.cnt ?? 0);
      if (totalTurns <= 0) continue;

      const turnRows =
        db
          .prepare(
            `SELECT turn_id, status, started_at, completed_at, first_user_item_id, final_agent_item_id
             FROM thread_turns
             WHERE thread_id = ?
             ORDER BY rollout_ordinal DESC
             LIMIT ?`,
          )
          .all(threadId, clamped) ?? [];
      if (turnRows.length === 0) return { totalTurns, turns: [] };

      turnRows.reverse();
      const itemStmt = db.prepare(
        `SELECT item_id, item_type, item_json
         FROM thread_items
         WHERE thread_id = ? AND turn_id = ? AND item_type IN ('userMessage', 'agentMessage')
         ORDER BY rollout_ordinal ASC`,
      );

      const turns: CodexHistoryTurn[] = [];
      for (const row of turnRows) {
        const turnId = String(row?.turn_id ?? '');
        if (!turnId) continue;
        const items = itemStmt.all(threadId, turnId) ?? [];
        let userText = '';
        let finalAgentText = '';
        let lastNonCommentaryAgent = '';
        let lastAnyAgent = '';

        for (const item of items) {
          const type = String(item?.item_type ?? '');
          const { text, phase } = extractHistoryItemText(String(item?.item_json ?? ''));
          if (!text) continue;
          if (type === 'userMessage') {
            if (!userText || item?.item_id === row?.first_user_item_id) {
              userText = text;
            }
          } else if (type === 'agentMessage') {
            lastAnyAgent = text;
            if (phase !== 'commentary') lastNonCommentaryAgent = text;
            if (row?.final_agent_item_id && item?.item_id === row.final_agent_item_id) {
              finalAgentText = text;
            }
          }
        }

        const toMs = (raw: unknown): number | undefined => {
          const n = Number(raw);
          if (!Number.isFinite(n) || n <= 0) return undefined;
          return n > 1e11 ? n : n * 1000;
        };

        turns.push({
          turnId,
          status: String(row?.status ?? 'unknown'),
          startedAt: toMs(row?.started_at),
          completedAt: toMs(row?.completed_at),
          userText,
          assistantText: finalAgentText || lastNonCommentaryAgent || lastAnyAgent,
        });
      }
      return { totalTurns, turns };
    } catch {
      continue;
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return empty;
}

export class CodexEngine extends AcpSessionEngine {
  get spec() {
    return CODEX_SPEC;
  }

  constructor(options: any = {}) {
    super({ probe: probeCodexAgent, ...options });
    this.effortConfigId = 'reasoning_effort';
    this.sessionFastConfig = new WeakMap<object, { id: string; boolean: boolean; value?: 'on' | 'off' } | null>();
    /** Sessions whose client must be recycled once their running turn settles. */
    this.recycleAfterTurn = new Set<string>();
    /** Optional `codex debug models` replacement; tests inject one so no real CLI is spawned. */
    this.modelCatalogRunner = options.modelCatalogRunner;
    /** When the CLI catalog was last read, and the read in flight, for `refreshModelCatalogFromCli`. */
    this.catalogRefreshedAt = 0;
    this.catalogRefresh = undefined;
    /** Modes for the permission profiles in the user's config.toml, from the adapter's `mode` option. */
    this.profileModes = [];
    /** Live subagents per session: child ACP session id → `{ callId, title, state }`. */
    this.subagents = new Map<string, Map<string, any>>();
  }

  normalizeMode(mode?: unknown): string {
    return normalizeCodexMode(mode);
  }

  formatSetup(status: any): string {
    return formatCodexSetup(status);
  }

  persistedState() {
    return {
      models: this.discoveredModels,
      efforts: this.discoveredEfforts,
      effortConfigId: this.effortConfigId,
      profileModes: this.profileModes,
    };
  }

  restoreState(raw: any): void {
    if (Array.isArray(raw?.efforts)) this.discoveredEfforts = raw.efforts;
    if (typeof raw?.effortConfigId === 'string' && raw.effortConfigId) this.effortConfigId = raw.effortConfigId;
    if (Array.isArray(raw?.profileModes)) {
      this.profileModes = raw.profileModes.filter((mode: any) => String(mode?.id ?? '').startsWith(PERMISSION_PROFILE_PREFIX));
    }
    if (Array.isArray(raw?.models)) {
      this.discoveredModels = raw.models.map((model: any) => enrichCodexModel(model, this.discoveredEfforts));
    }
  }

  /**
   * Re-read the catalog after the state file was restored.
   *
   * A restart restores the models persisted at the last handshake, and nothing refreshes them until
   * a Codex session speaks to the adapter again. A model added in the meantime (a magpie routing
   * group, a `model_catalog_json` entry) therefore stayed invisible in `/model` even after a
   * gateway restart. Reading the CLI here is cheap and fire-and-forget: it must never delay a prompt.
   */
  async afterLoad(): Promise<void> {
    void this.refreshModelCatalogFromCli();
  }

  /**
   * Refresh the model catalog from the Codex CLI's own list (`codex debug models`).
   *
   * Returns whether the catalog changed. Throttled because `/model` opens it: one read per 20 s is
   * enough for a list that changes when the user edits Codex config, and the read costs ~0.1 s.
   */
  async refreshModelCatalogFromCli(force = false): Promise<boolean> {
    if (this.catalogRefresh) return this.catalogRefresh;
    const now = Date.now();
    if (!force && now - this.catalogRefreshedAt < 20_000) return false;
    // An injected spawn is a fake adapter, not a machine that has a Codex CLI to read.
    if (!this.modelCatalogRunner && this.spawnImpl !== spawn) return false;
    this.catalogRefreshedAt = now;
    this.catalogRefresh = (async () => {
      const raw = this.modelCatalogRunner ? await this.modelCatalogRunner() : await this.readCodexCliCatalog();
      const parsed = codexCatalogFromDebugModels(raw);
      if (parsed.models.length === 0) return false;
      const models = parsed.models.map((model) => enrichCodexModel(model, this.discoveredEfforts));
      const previous = this.cliModels ?? this.discoveredModels;
      this.cliModels = models;
      if (JSON.stringify(models) === JSON.stringify(previous)) return false;
      // A live adapter read its catalog at app-server boot and never re-reads it (verified: swapping
      // `model_catalog_json` under a running app-server changes nothing). Its next handshake would
      // therefore re-ingest the old list and overwrite this one, dropping the model the user just
      // picked. Recycle the clients so the next prompt respawns them against the new catalog; a
      // running turn settles first, the same safety a `codexYolo` toggle relies on.
      const recycled = this.recycleClients();
      this.discoveredModels = models;
      if (this.discoveredEfforts.length === 0 && parsed.efforts.length > 0) this.discoveredEfforts = parsed.efforts;
      await this.persist();
      this.log?.info?.('Codex model catalog refreshed from the CLI', {
        models: models.length,
        recycledAdapters: recycled,
      });
      return true;
    })()
      .catch((error) => {
        this.log?.debug?.('Codex model catalog refresh skipped', { error: String(error?.message ?? error) });
        return false;
      })
      .finally(() => {
        this.catalogRefresh = undefined;
      });
    return this.catalogRefresh;
  }

  /** The `codex` CLI invocation that lists models: the user's own install. */
  private codexCliInvocation(args: string[]): { command: string; args: string[] } | undefined {
    const cfg = this.getConfig?.() ?? {};
    const explicit = String(cfg.codexBin || this.env?.CODEX_BIN || this.env?.CODEX_PATH || '').trim();
    const bin = resolveExecutable(explicit ? [explicit] : DEFAULT_CODEX_BINS, this.env);
    if (bin) {
      // npm launchers on Windows are `.cmd` scripts and need cmd.exe, exactly like the adapter launch.
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
        return { command: this.env?.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${bin}" ${args.join(' ')}`] };
      }
      return { command: bin, args };
    }
    return undefined;
  }

  /** Run `codex debug models` and parse its JSON; resolves `undefined` on any failure or timeout. */
  private readCodexCliCatalog(timeoutMs = 2_500): Promise<any> {
    const invocation = this.codexCliInvocation(['debug', 'models']);
    if (!invocation) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let child: any;
      try {
        child = spawn(invocation.command, invocation.args, {
          env: {
            ...this.env,
            NO_BROWSER: '1',
            PATH: withToolchainPath(this.env?.PATH ?? this.env?.Path, this.env),
          },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        resolve(undefined);
        return;
      }
      let out = '';
      let settled = false;
      const finish = (value: any) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // A process that already exited has nothing to kill.
        }
        resolve(value);
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (chunk: any) => {
        out += String(chunk);
        if (out.length > 8 * 1024 * 1024) finish(undefined);
      });
      child.on('error', () => finish(undefined));
      child.on('close', (code: number) => {
        if (code !== 0) return finish(undefined);
        const start = out.indexOf('{');
        const end = out.lastIndexOf('}');
        if (start < 0 || end <= start) return finish(undefined);
        try {
          finish(JSON.parse(out.slice(start, end + 1)));
        } catch {
          finish(undefined);
        }
      });
    });
  }

  protected get prunesVanishedHistory(): boolean {
    return true;
  }

  /** Whether this Codex engine should attach to the shared managed local daemon. */
  useSharedDaemon(): boolean {
    if (process.platform === 'win32') return false;
    if (String(this.env?.CODEX_SHARED_DAEMON || '').trim() === '0') return false;
    const cfg = this.getConfig?.() ?? {};
    return cfg.codexSharedDaemon === true;
  }

  transcriptBusy(record: any): boolean {
    if (this.useSharedDaemon()) return false;
    return super.transcriptBusy(record);
  }

  systemPromptArg(client: AcpClient, record: any): Record<string, any> {
    // When sharing the local daemon with Codex Desktop, an existing thread may already be
    // loaded in memory; codex-acp rejects `session/load` with `systemPrompt` (-32602) in that
    // state. Omitting `systemPrompt` on resume lets the gateway attach seamlessly.
    if (this.useSharedDaemon() && record?.adapterSessionId) return {};
    return super.systemPromptArg(client, record);
  }

  scanHistory(now: number): any[] {
    const rows = this.historyRoot
      ? scanCodexRollouts(this.historyRoot, { now, env: this.env })
      : scanCodexRollouts(join(codexHomeDir(this.env), 'sessions'), {
          now,
          env: this.env,
          codexHome: codexHomeDir(this.env),
        });
    if (!this.useSharedDaemon()) return rows;
    return rows.map((row) => ({ ...row, externalBusy: false }));
  }

  /**
   * Read the most recent turns of a Codex thread from `~/.codex/thread_history_1.sqlite`.
   * Returns an empty list if the database or thread does not exist.
   */
  getSessionHistory(sessionId: string, { limit = 5 }: { limit?: number } = {}) {
    const rawId = String(sessionId || '').startsWith(CODEX_PREFIX)
      ? String(sessionId).slice(CODEX_PREFIX.length)
      : String(sessionId || '').trim();
    const codexHome = this.historyRoot && basename(this.historyRoot) === 'sessions'
      ? dirname(this.historyRoot)
      : codexHomeDir(this.env);
    return readCodexThreadHistory(codexHome, rawId, limit);
  }

  launchSpec(mode?: string) {
    const cfg = this.getConfig?.() ?? {};
    const adapter = resolveCodexAdapterEntry(this.env);
    const entry = adapter.entryPath;
    const command = adapter.isBundled === false && entry ? entry : process.execPath;
    const args = adapter.isBundled === false ? [] : [...(entry ? [entry] : [])];
    const childEnv: NodeJS.ProcessEnv = {
      ...this.env,
      NO_BROWSER: '1',
      INITIAL_AGENT_MODE: normalizeCodexMode(mode),
    };
    delete childEnv.CODEX_PATH;
    const bin = String(cfg.codexBin || this.env?.CODEX_BIN || this.env?.CODEX_PATH || '').trim();
    if (bin) {
      childEnv.CODEX_PATH = bin;
    } else {
      // Without CODEX_PATH the adapter would run the copy inside its own package; always point it at
      // the user's codex, the one they keep up to date.
      const local = resolveExecutable(DEFAULT_CODEX_BINS, this.env);
      if (local) childEnv.CODEX_PATH = local;
    }
    childEnv.PATH = withToolchainPath(childEnv.PATH ?? childEnv.Path, this.env);
    if (this.useSharedDaemon()) {
      const realBin = childEnv.CODEX_PATH || '';
      if (realBin) {
        childEnv.CODEX_PATH = this.ensureDaemonBridgeWrapper(realBin, cfg.codexYolo === true);
      }
    } else if (cfg.codexYolo === true) {
      // YOLO: route `codex app-server` through a wrapper that appends
      // `-c approvals_reviewer=user`, so auto-approved actions get no Guardian review. Verified
      // against codex 0.164: `approvals_reviewer` accepts `user|auto_review|guardian_subagent`,
      // and `user` + `approval_policy=never` executes commands with zero guardian sessions.
      // The machine's codex first, the same order as above
      const realBin = childEnv.CODEX_PATH || '';
      const blocked = this.yoloUnavailableReason(realBin);
      if (!blocked) childEnv.CODEX_PATH = this.ensureYoloWrapper(realBin);
      else this.log?.warn?.('codexYolo is on but cannot apply; spawning without the override', { reason: blocked });
    }
    if (!childEnv.APP_SERVER_LOGS) {
      childEnv.APP_SERVER_LOGS = join(this.stateDir, 'codex-acp-logs');
    }
    return { command, args, env: childEnv, entry };
  }

  /**
   * Write (once, idempotently) the POSIX shim that routes `codex app-server` through
   * `daemon-bridge.js` to share the machine's managed Codex daemon with Codex Desktop.
   */
  ensureDaemonBridgeWrapper(realBin: string, yolo: boolean): string {
    const wrapperPath = join(this.stateDir, 'codex-daemon-wrapper.sh');
    const bridgeScript = join(dirname(fileURLToPath(import.meta.url)), 'daemon-bridge.js');
    const esc = (value: string) => value.replace(/'/g, `'\\''`);
    const body = [
      '#!/bin/sh',
      '# Generated by multi-agent-gateway (codexSharedDaemon). Do not edit; regenerated as needed.',
      `export CODEX_BRIDGE_REAL_BIN='${esc(realBin)}'`,
      `export CODEX_BRIDGE_YOLO='${yolo ? '1' : '0'}'`,
      `exec '${esc(process.execPath)}' '${esc(bridgeScript)}' "$@"`,
      '',
    ].join('\n');
    try {
      let existing = '';
      try {
        existing = readFileSync(wrapperPath, 'utf8');
      } catch {
        existing = '';
      }
      if (existing !== body) {
        writeFileSync(wrapperPath, body, { mode: 0o755 });
      }
      chmodSync(wrapperPath, 0o755);
    } catch (error) {
      this.log?.warn?.('could not write the codex shared-daemon wrapper', {
        path: wrapperPath,
        error: String((error as any)?.message ?? error),
      });
      return realBin;
    }
    return wrapperPath;
  }

  /**
   * Write (once, idempotently) the shim YOLO mode points `CODEX_PATH` at.
   *
   * The ACP adapter spawns `<CODEX_PATH> app-server [hooks-args…]`; the shim injects
   * `-c approvals_reviewer=user` right after `app-server` and passes everything else through,
   * so `login` / `cli` and any other subcommand keep working untouched.
   */
  /**
   * Why YOLO cannot take effect on this machine, or '' when it can. The shim is a POSIX shell
   * script; on Windows the adapter spawns `CODEX_PATH` without a shell, so a `.cmd` shim would not
   * run either, and the override is left off rather than half-applied.
   */
  yoloUnavailableReason(realBin?: string): string {
    if (process.platform === 'win32') return 'Windows 暂不支持 YOLO 模式';
    const bin = realBin ?? (String(this.getConfig?.()?.codexBin || this.env?.CODEX_BIN || this.env?.CODEX_PATH || '').trim()
      || resolveExecutable(DEFAULT_CODEX_BINS, this.env) || '');
    return bin ? '' : '本机没有找到 Codex，安装后才会生效';
  }

  ensureYoloWrapper(realBin: string): string {
    const path = join(this.stateDir, 'codex-yolo-wrapper.sh');
    const body = [
      '#!/bin/sh',
      '# Generated by multi-agent-gateway (codexYolo). Do not edit; regenerated as needed.',
      // Single quotes take everything literally; a quote inside the path is closed, escaped, reopened
      `REAL='${realBin.replace(/'/g, `'\\''`)}'`,
      'if [ "$1" = "app-server" ]; then',
      '  shift',
      '  exec "$REAL" app-server -c approvals_reviewer=user "$@"',
      'fi',
      'exec "$REAL" "$@"',
      '',
    ].join('\n');
    try {
      // First run has nothing to compare against; an unreadable stale file is simply rewritten.
      let existing = '';
      try {
        existing = readFileSync(path, 'utf8');
      } catch {
        existing = '';
      }
      if (existing !== body) {
        writeFileSync(path, body, { mode: 0o755 });
      }
      chmodSync(path, 0o755);
    } catch (error) {
      this.log?.warn?.('could not write the codex YOLO wrapper', {
        path,
        error: String((error as any)?.message ?? error),
      });
      return realBin;
    }
    return path;
  }

  /**
   * Drop every live codex ACP client so the next prompt respawns the adapter with the current
   * launch environment — that is how a `codexYolo` toggle takes effect on existing sessions.
   */
  recycleClients() {
    let recycled = 0;
    for (const [id, slot] of [...this.clients]) {
      // A client answering right now is left to finish; it is recycled when its turn settles, so a
      // toggle never cuts an answer off mid-way.
      if (this.activeTurns?.has?.(id)) {
        this.recycleAfterTurn.add(id);
        continue;
      }
      this.disposeClient(id, slot);
      recycled += 1;
    }
    return recycled;
  }

  private disposeClient(id: string, slot: any) {
    try {
      slot?.client?.dispose?.();
    } catch {
      // A client that is already gone is recycled by definition.
    }
    this.clients.delete(id);
    const record = this.sessions.get(id);
    if (record) record.acpReady = false;
  }

  /**
   * Recycle a client whose turn was running when the launch environment changed. The turn's
   * subagent registry goes with it: a child is announced again if a later turn talks to it.
   */
  onTurnSettled(sessionId: string, active: any): void {
    this.subagents.delete(sessionId);
    super.onTurnSettled?.(sessionId, active);
    if (!this.recycleAfterTurn.delete(sessionId)) return;
    const slot = this.clients.get(sessionId);
    if (slot) this.disposeClient(sessionId, slot);
  }

  buildClient(publicId: string, cwd: string, record?: any): AcpClient {
    const spec = this.launchSpec(record?.mode);
    const client = new AcpClient({
      name: 'codex',
      command: spec.command,
      args: spec.args,
      cwd,
      env: spec.env,
      // `subagents`: the standard ACP child-session contract (codex-acp >= 2.12). Without it a Codex
      // subagent is one opaque "Start subagent" call and its work never reaches the card. Deliberately
      // no `_meta.jetbrains.air`: that switches the adapter to AIR rendering (incremental `_meta`,
      // read/list output moved out of the terminal channel), and Codex never wakes up on its own when
      // a background command ends, so AIR's async tasks would buy a card that waits for nothing.
      clientCapabilities: { elicitation: { form: {}, url: {} }, subagents: {} },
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
      bin: cfg.codexBin || this.env?.CODEX_BIN || this.env?.CODEX_PATH,
      env: this.env,
    });
    if (status?.online === false) return status;
    if (status?.authenticated === false) return status;
    return undefined;
  }

  /** Codex reports a finished `/compact` only through these updates, so the turn records what it saw. */
  noteCompactionEvidence(record, kind, update) {
    if (!record || !kind) return;
    if (kind === 'compaction_update') {
      const status = String(update?.status || '');
      if (status === 'failed' || status === 'cancelled') record.compactionResult = 'failed';
      else if (status === 'completed' && record.compactionResult !== 'failed') record.compactionResult = 'ok';
      return;
    }
    if (kind === 'compaction_summary_chunk') {
      if (record.compactionResult !== 'failed') record.compactionResult = 'ok';
      return;
    }
    const text = [update?.title, update?.message, update?.content?.text, typeof update?.content === 'string' ? update.content : '']
      .filter((part) => typeof part === 'string' && part.trim())
      .join(' ');
    if (/context compacted|conversation compacted|上下文已压缩|会话已压缩/i.test(text) && record.compactionResult !== 'failed') {
      record.compactionResult = 'ok';
    }
  }

  /**
   * A subagent's updates carry the child's own ACP session id, `<root>:subagent:<child>`, which the
   * id map does not know. They belong to the root session's turn, routed there by the prefix.
   */
  resolvePublicId(rawId?: string, fallbackPublicId?: string): string | undefined {
    const raw = String(rawId ?? '');
    const cut = raw.indexOf(SUBAGENT_SEPARATOR);
    if (cut > 0) return super.resolvePublicId(raw.slice(0, cut), fallbackPublicId);
    return super.resolvePublicId(rawId, fallbackPublicId);
  }

  /** The handleUpdate entry stamps the child id here, so `isChildUpdate` can name its parent row. */
  handleUpdate(params: any, fallbackPublicId?: string): void {
    const raw = String(params?.sessionId ?? '');
    if (raw.includes(SUBAGENT_SEPARATOR) && params?.update && typeof params.update === 'object') {
      const publicId = this.resolvePublicId(raw, fallbackPublicId);
      const kind = params.update.sessionUpdate;
      // A child's own bookkeeping is not the root session's: its model, mode and title would
      // overwrite the parent's, and its usage is not the parent's context.
      if (CHILD_PRIVATE_UPDATES.has(kind)) return;
      if (publicId) {
        const child = this.ensureSubagent(publicId, this.sessions.get(publicId), raw);
        params = { ...params, update: { ...params.update, [CHILD_MARK]: child.callId } };
      }
    }
    super.handleUpdate(params, fallbackPublicId);
  }

  isChildUpdate(update: any): string {
    return String(update?.[CHILD_MARK] ?? '');
  }

  /** The subagent registry of a session, created on demand. */
  private subagentsOf(publicId: string): Map<string, any> {
    let map = this.subagents.get(publicId);
    if (!map) {
      map = new Map();
      this.subagents.set(publicId, map);
    }
    return map;
  }

  /**
   * The card row for a child session, opened the first time the child is seen. A `subagent` row
   * renders like Claude's Task: the title in the header, the child's tool calls and messages
   * streamed into its drawer as progress, its final report as the result.
   */
  private ensureSubagent(publicId: string, record: any, childId: string): any {
    const children = this.subagentsOf(publicId);
    let child = children.get(childId);
    if (child) return child;
    child = { callId: `codex-subagent:${childId}`, title: '', state: 'running', report: '', opened: false };
    children.set(childId, child);
    this.openSubagentRow(publicId, record, child);
    return child;
  }

  private openSubagentRow(publicId: string, record: any, child: any): void {
    if (child.opened) return;
    const active = this.activeTurns.get(publicId);
    if (!active || active.aborted) return;
    child.opened = true;
    this.emitTool(
      publicId,
      { id: publicId, cwd: record?.cwd || process.cwd() },
      active,
      {
        toolCallId: child.callId,
        name: 'subagent',
        title: child.title || '子代理',
        kind: 'other',
        status: 'in_progress',
        rawInput: { description: child.title || '子代理' },
      },
      false,
    );
  }

  /**
   * `subagent_update` on the parent: announcement (title), state, cancel capability, cwd. Only the
   * title and the state matter to the card; the rest is bookkeeping the gateway does not act on.
   */
  trackSubagent(publicId: string, record: any, update: any): void {
    const childId = String(update?.sessionId ?? '').trim();
    if (!childId) return;
    const child = this.ensureSubagent(publicId, record, childId);
    const title = String(update?.title ?? '').trim();
    if (title && title !== child.title) {
      child.title = title;
      const active = this.activeTurns.get(publicId);
      if (active && !active.aborted && child.opened) {
        this.emitEvent(publicId, record, 'tool/call', {
          callId: child.callId,
          name: 'subagent',
          arguments: { description: title },
        });
      }
    }
    this.openSubagentRow(publicId, record, child);
    const state = String(update?.state?.state ?? '').trim();
    if (state === 'idle' || state === 'unknown') this.closeSubagent(publicId, record, childId, state === 'unknown');
    else if (state) child.state = state;
  }

  /** The child's turn ended: its row settles with the report it streamed. */
  private closeSubagent(publicId: string, record: any, childId: string, lost = false): void {
    const child = this.subagents.get(publicId)?.get(childId);
    if (!child || child.state === 'done') return;
    child.state = 'done';
    const active = this.activeTurns.get(publicId);
    if (!active || active.aborted || !child.opened) return;
    const report = String(child.report ?? '').trim();
    this.emitTool(
      publicId,
      { id: publicId, cwd: record?.cwd || process.cwd() },
      active,
      {
        toolCallId: child.callId,
        status: lost ? 'failed' : 'completed',
        content: report ? [{ type: 'content', content: { type: 'text', text: report } }] : [],
      },
      true,
    );
  }

  /** A child's message text is its report, kept for the row's result as well as streamed. */
  chunkText(update: any): string {
    const text = super.chunkText(update);
    const callId = this.isChildUpdate(update);
    if (text && callId && update?.sessionUpdate === 'agent_message_chunk') {
      for (const children of this.subagents.values()) {
        for (const child of children.values()) {
          if (child.callId === callId) child.report = `${child.report ?? ''}${text}`.slice(-SUBAGENT_REPORT_MAX);
        }
      }
    }
    return text;
  }

  /** Close every subagent row before the turn's answer is assembled. */
  async afterPromptResult(record: any, active: any, result: any, sessionObj: any): Promise<void> {
    const children = this.subagents.get(record?.sessionId);
    if (children) {
      for (const [childId, child] of children) {
        if (child.state !== 'done') this.closeSubagent(record.sessionId, record, childId);
      }
    }
    await super.afterPromptResult?.(record, active, result, sessionObj);
  }

  beforeSessionUpdate(publicId: string, record: any, kind: string, update: any): boolean {
    if (kind === 'subagent_update') {
      this.trackSubagent(publicId, record, update);
      return true;
    }
    const standard = new Set([
      'usage_update',
      'config_option_update',
      'current_mode_update',
      'session_info_update',
      'available_commands_update',
    ]);
    if (standard.has(kind)) return false;
    if (record?.compacting) this.noteCompactionEvidence(record, kind, update);
    return kind === 'notice' && !record?.compacting;
  }

  compactionSucceeded(record: any, before: number, after: number): boolean {
    return record.compactionResult === 'ok' || (before > 0 && after < before);
  }

  override openAdapterSession(client: AcpClient, record: any, cwd: string) {
    // A new/load handshake may omit configOptions; never carry a Fast control over from the old boot.
    this.sessionFastConfig.delete(record);
    return super.openAdapterSession(client, record, cwd);
  }

  ingestConfigOptions(options: any, record?: any): void {
    if (!Array.isArray(options)) return;
    this.liveEffort = undefined;
    const fastOption = options.find((option: any) =>
      /^(fast-mode|fast|fast_mode|fastMode)$/.test(String(option?.id ?? option?.configId ?? '')),
    );
    const fastValue = String(fastOption?.currentValue ?? '').toLowerCase();
    const fast: 'on' | 'off' | undefined = /^(on|true|1)$/.test(fastValue)
      ? 'on'
      : /^(off|false|0)$/.test(fastValue) ? 'off' : undefined;
    if (record) {
      this.sessionFastConfig.set(record, fastOption ? {
        id: fastOption.id ?? fastOption.configId,
        boolean: fastOption.type === 'boolean' || typeof fastOption.currentValue === 'boolean',
        value: fast,
      } : null);
    }
    for (const option of options) {
      const id = String(option?.id ?? option?.configId ?? '');
      if ((id === 'effort' || id === 'reasoning_effort' || id === 'reasoningEffort') && Array.isArray(option.options ?? option.values)) {
        this.effortConfigId = id === 'reasoningEffort' ? 'reasoning_effort' : id;
        const values = option.options ?? option.values;
        this.discoveredEfforts = values
          .map((item: any) => {
            const value = String(item?.value ?? item?.id ?? item ?? '').trim();
            if (!value) return undefined;
            return { id: value, name: String(item?.name ?? item?.label ?? value) };
          })
          .filter(Boolean);
        const current = String(option.currentValue ?? '').trim();
        if (current) this.liveEffort = current;
      }
      if (id === 'model' && Array.isArray(option.options ?? option.values)) {
        const values = option.options ?? option.values;
        const current = String(option.currentValue ?? '').trim();
        const models: any[] = [];
        for (const item of values) {
          const value = String(item?.value ?? item?.id ?? item ?? '').trim();
          if (!value) continue;
          const known = this.cliModels?.find((model) => model.id === value) ?? this.findCatalogModel(value);
          models.push(
            enrichCodexModel(
              {
                ...known,
                id: value,
                name: known?.name ?? String(item?.name ?? item?.label ?? value),
                provider: 'openai',
                ...(item?.description ? { description: String(item.description) } : {}),
                ...(value === current && fastOption ? { fast: CODEX_FAST_OPTION } : {}),
              },
              this.discoveredEfforts,
            ),
          );
        }
        if (models.length > 0) this.discoveredModels = models;
        // The model Codex actually runs when the user never picked one: `model` in
        // ~/.codex/config.toml. Without it the card named the first catalog entry instead.
        if (current && record) record.liveModel = current;
      }
      if (id === 'mode' && Array.isArray(option.options ?? option.values)) {
        // Permission profiles the user defined in ~/.codex/config.toml (codex-acp >= 2.12)
        const profiles = flattenOptionValues(option.options ?? option.values)
          .filter((item: any) => String(item?.value ?? '').startsWith(PERMISSION_PROFILE_PREFIX))
          .map((item: any) => {
            const value = String(item.value);
            const profileId = value.slice(PERMISSION_PROFILE_PREFIX.length);
            return {
              id: value,
              name: `Codex 权限配置 · ${String(item?.name ?? profileId)}`,
              description: String(item?.description ?? '').trim() || `使用 ~/.codex/config.toml 里定义的 ${profileId} 权限配置`,
            };
          });
        this.profileModes = profiles;
      }
    }
  }

  allowedModelValues() {
    return new Set<string>(this.discoveredModels.map((model) => String(model.id)).filter(Boolean));
  }

  settleNewSessionDefaults(record) {
    if (!record || record._feishuModelSelectedAt) return;
    if (!record.reasoningEffort && isExpensiveEffort(this.liveEffort)) {
      const effort = clampExpensiveDefaultEffort(this.liveEffort, this.discoveredEfforts);
      if (effort) record.reasoningEffort = effort;
    }
    if (this.sessionFastConfig.get(record)?.value === 'on' && record.fastMode !== 'on' && record.fastMode !== 'off') {
      record.fastMode = 'off';
    }
  }

  async applyLiveConfig(client, record) {
    const rawId = record.adapterSessionId;
    if (!rawId) return;
    record.mode = normalizeCodexMode(record.mode);
    // The mode write overlaps the rest; model, effort and fast stay in order (efforts follow the model).
    const modeApplied = client
      .sessionSetConfigOption({ sessionId: rawId, configId: 'mode', value: record.mode })
      .catch(() => {});
    try {
      await this.applyLiveModelConfig(client, record, rawId);
    } finally {
      await modeApplied;
    }
  }

  /** Model, then effort, then fast: the part of {@link applyLiveConfig} that has to run in order. */
  async applyLiveModelConfig(client, record, rawId, requestedFast?: 'on' | 'off') {
    const allowed = this.allowedModelValues();
    const wanted = record.pendingModel || (record.model && record.model !== 'default' ? record.model : undefined);
    if (wanted && wanted !== 'default' && (allowed.size === 0 || allowed.has(wanted))) {
      try {
        const result = await client.sessionSetConfigOption({ sessionId: rawId, configId: 'model', value: wanted });
        this.ingestConfigOptions(result?.configOptions, record);
        record.model = wanted;
        record.pendingModel = undefined;
      } catch (modelErr: any) {
        if (record.model === wanted) record.model = undefined;
        record.pendingModel = undefined;
        requestedFast = undefined;
        this.emitEvent(record.sessionId, record, 'model/apply-failed', {
          message: String(modelErr?.message ?? modelErr),
          model: wanted,
        });
      }
    }
    if (record.reasoningEffort) {
      const effortId = this.effortConfigId || 'reasoning_effort';
      await client
        .sessionSetConfigOption({ sessionId: rawId, configId: effortId, value: record.reasoningEffort })
        .catch(async () => {
          if (effortId !== 'effort') {
            await client
              .sessionSetConfigOption({ sessionId: rawId, configId: 'effort', value: record.reasoningEffort })
              .catch(() => {});
          }
        });
    }
    const fast = requestedFast ?? record.fastMode;
    const config = this.sessionFastConfig.get(record);
    if (config && (fast === 'on' || fast === 'off')) {
      try {
        const result = await client.sessionSetConfigOption({
          sessionId: rawId,
          configId: config.id,
          value: config.boolean ? fast === 'on' : fast,
        });
        this.ingestConfigOptions(result?.configOptions, record);
        if (!Array.isArray(result?.configOptions)) config.value = fast;
        const applied = this.sessionFastConfig.get(record)?.value;
        if (applied === fast) record.fastMode = fast;
      } catch (error: any) {
        this.log?.debug?.('Codex Fast mode was not applied', { error: String(error?.message ?? error) });
      }
    }
  }

  /** A client slot survives child exits; only the boot that opened the session can serve its picker. */
  private readyPickerClient(record?: Record<string, any>): AcpClient | undefined {
    if (!record?.acpReady || !record.adapterSessionId) return;
    const client = this.liveClient(record.sessionId);
    return client?.isAlive() && !client.bootingPromise && client.bootId === record.acpBootId ? client : undefined;
  }

  resolveSessionModelSummary(record: Record<string, any> = {}) {
    const modelId = record.model || record.liveModel || this.defaultModelSelection().model;
    const catalogModel = this.findCatalogModel(modelId);
    const provider = catalogModel?.provider || 'openai';
    const reasoningEffort = record.reasoningEffort || catalogModel?.reasoning?.defaultEffort;
    const contextWindow = record.contextSize || catalogModel?.contextWindow || 272_000;
    const fastConfig = this.sessionFastConfig.get(record);
    const fast = this.readyPickerClient(record) && fastConfig !== undefined
      ? fastConfig?.value
      : catalogModel?.fast?.supported ? record.fastMode ?? 'off' : undefined;
    const selObj = {
      provider, model: modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(fast === 'on' || fast === 'off' ? { fast } : {}),
    };
    return { provider, modelId, reasoningEffort, contextWindow, selObj };
  }

  async selectModel(sessionId, selection) {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    const model = typeof selection === 'string' ? selection : selection?.model;
    const effort = typeof selection === 'object' ? selection?.reasoningEffort : undefined;
    const fast = typeof selection === 'object' ? selection?.fast : undefined;
    const client = this.readyPickerClient(record);
    const allowed = this.allowedModelValues();
    if (model && model !== 'auto' && String(model) !== 'default') {
      const modelValue = String(model);
      if (allowed.size > 0 && !allowed.has(modelValue)) {
        this.log?.info?.('ignored Codex model outside adapter configOptions', { model: modelValue });
      } else {
        record.pendingModel = modelValue;
        if (!client) record.model = modelValue;
      }
    }
    if (effort) record.reasoningEffort = String(effort);
    const requestedFast = fast == null ? undefined : fast === false || fast === 'off' ? 'off' : 'on';
    if (client) {
      await this.applyLiveModelConfig(client, record, record.adapterSessionId, requestedFast).catch(() => {});
    } else if (requestedFast && this.findCatalogModel(record.model || record.liveModel)?.fast?.supported) {
      record.fastMode = requestedFast;
    }
    const { contextWindow, selObj } = this.resolveSessionModelSummary(record);
    record.contextSize = contextWindow;
    await this.persist();
    return {
      selected: selObj,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      ...(selObj.fast ? { fast: selObj.fast } : {}),
    };
  }

  /** Catalog recommendation. A session may use a different model from Codex config. */
  defaultModelSelection() {
    const first = this.discoveredModels.find((model) => model.isDefault) ?? this.discoveredModels[0];
    return {
      provider: 'openai',
      model: first?.id || 'default',
      ...(first?.reasoning?.defaultEffort ? { reasoningEffort: first.reasoning.defaultEffort } : {}),
    };
  }

  modeCatalog() {
    return this.profileModes.length > 0 ? [...CODEX_MODES, ...this.profileModes] : CODEX_MODES;
  }

  async fetchModelCatalog(sessionId?: string) {
    await this.ensureLoaded();
    // A model added since the last handshake must be visible on this very `/model` open, not on the
    // next session. Throttled inside; a slow or missing CLI falls back to the persisted list.
    await this.refreshModelCatalogFromCli().catch(() => {});
    let models =
      this.discoveredModels.length > 0
        ? this.discoveredModels
        : DEFAULT_CODEX_MODELS.map((model) => enrichCodexModel(model, this.discoveredEfforts));
    const record = sessionId ? this.sessions.get(sessionId) : undefined;
    if (this.readyPickerClient(record) && this.sessionFastConfig.has(record)) {
      const current = record.model || record.liveModel;
      const config = this.sessionFastConfig.get(record);
      models = models.map((model) => model.id === current
        ? { ...model, fast: config ? CODEX_FAST_OPTION : undefined }
        : model);
    }
    const recommendation = this.defaultModelSelection();
    return {
      groups: [{ id: 'openai', name: 'GPT', models }],
      default: recommendation,
      ...(recommendation.model !== 'default' ? { recommendedModel: recommendation.model } : {}),
      failures: [],
    };
  }

  async rewindSession(sessionId, _options: any = {}) {
    await this.ensureLoaded();
    if (!this.sessions.get(sessionId)) {
      return { rewound: false, sessionId, reason: '找不到这个 Codex 会话。' };
    }
    return {
      rewound: false,
      sessionId,
      reason:
        'Codex 这一版不能按指定轮次安全回退：没有轮次锚点时分叉会复制完整远端历史，和本地裁剪对不上。本机 rollout 未改动。',
    };
  }
}
