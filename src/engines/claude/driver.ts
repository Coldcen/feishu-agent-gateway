/**
 * Claude Code ACP engine.
 *
 * One `claude-agent-acp` subprocess per live session. Cold create returns a local
 * `claude:<uuid>` immediately; the first prompt performs `session/new` or `session/resume`.
 * Idle sessions are closed with `session/close` and the child is dropped (LRU, default 6).
 *
 * Session, turn and stream handling live in `AcpSessionEngine`. This file holds what is Claude-specific:
 * project transcripts, local model discovery (`settings.json`, cc-switch), subagent folding, the
 * `ExitPlanMode` approval order, 1M-context model ids, and rewind by `session/fork`.
 *
 * @module src/engines/claude
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { AcpClient } from '../acp/client.js';
import { AcpSessionEngine, BUSY_WINDOW_MS } from '../acp/session-engine.js';
import { CLAUDE_PREFIX } from '../catalog.js';
import { resolveExecutable } from '../detector.js';
import {
  clampExpensiveDefaultEffort,
  extractCursorModelContext,
  isExpensiveEffort,
  resolveKnownModelContextWindow,
  stripCursorModelVariant,
} from '../shared/models.js';
import {
  claudeCatalogModelId,
  enrichClaudeModel,
  mergeClaudeCatalogModels,
  parseClaudeCatalogModelId,
  scanLocalClaudeModels,
} from './models.js';
import {
  DEFAULT_CLAUDE_BINS,
  formatClaudeSetup,
  parseClaudeEnvList,
  probeClaudeAgent,
  resolveClaudeAdapterEntry,
} from './probe.js';
import { withToolchainPath } from '../../shared/toolchain.js';
import { hasTaskRegistry, runningTaskCount, taskRegistry } from '../shared/bg-tasks.js';

const HISTORY_HEAD_BYTES = 64 * 1024;

/**
 * The background follow-up cycle ends when Claude's own result for it arrives (an autonomous
 * `usage_update`, see `isAutonomousResult`); this short delay lets the result's trailing frames land
 * in the same card first.
 */
const BG_CYCLE_RESULT_SETTLE_MS = 400;
/**
 * Fallback when no result arrives: this long with **no update of any kind** ends the cycle. It used to
 * be 3 s counted from text only, so every tool call longer than that split the cycle — one follow-up
 * became 25 cards (2026-11-24). A tool still running holds the cycle open past this, up to
 * {@link BG_CYCLE_MAX_SILENCE_MS}.
 */
const BG_CYCLE_QUIET_MS = 30_000;
/** A cycle whose tool call never reports back is ended after this much silence regardless. */
const BG_CYCLE_MAX_SILENCE_MS = 15 * 60_000;
/** Result origins that mark a cycle Claude Code started on its own (the adapter's own list). */
const AUTONOMOUS_ORIGINS = new Set(['task-notification', 'peer', 'coordinator', 'observer', 'observer-activity']);

/**
 * How far the head scan keeps reading when the first chunk has no main-thread user row or `cwd` yet
 * (a huge pasted first prompt or a long system preamble). Past this the file is treated as unreadable.
 */
const HISTORY_HEAD_MAX_BYTES = 2 * 1024 * 1024;
/** How far the head scan keeps reading for a first real prompt once the main thread is known. */
const HISTORY_PROMPT_MAX_BYTES = 512 * 1024;
const CLAUDE_SPEC = {
  id: 'claude',
  prefix: CLAUDE_PREFIX,
  label: 'Claude',
  stateFile: 'claude-sessions.json',
  plansDir: 'claude-plans',
  maxLiveConfigKey: 'claudeMaxLiveSessions',
  defaultContextSize: 200_000,
  defaultMode: 'agent',
  refreshImportedCwd: true,
};

const CLAUDE_MODES: any[] = [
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
];

function normalizeClaudeMode(mode?: unknown): 'agent' | 'plan' {
  const raw = String(mode ?? '').trim().toLowerCase();
  if (raw === 'plan' || raw === 'cordis') return 'plan';
  return 'agent';
}

/**
 * @param {string} [approvalMode]
 * @returns {string}
 */
export function claudeModeForApproval(approvalMode?: string) {
  if (approvalMode === 'auto') {
    return typeof process.getuid === 'function' && process.getuid() === 0 ? 'acceptEdits' : 'bypassPermissions';
  }
  if (approvalMode === 'risk') return 'acceptEdits';
  return 'default';
}

function effectiveClaudeAcpMode(mode?: unknown, approvalMode?: string): string {
  if (normalizeClaudeMode(mode) === 'plan') return 'plan';
  return claudeModeForApproval(approvalMode);
}

/**
 * `ExitPlanMode` must not grant more than the approval policy does: approving a plan in manual
 * mode must not silently switch the session to bypass.
 *
 * @param {string} [approvalMode]
 * @returns {string[]}
 */
export function exitPlanOrderFor(approvalMode) {
  if (approvalMode === 'auto') {
    return ['exit-plan-bypass', 'exit-plan-auto', 'exit-plan-accept-edits', 'exit-plan-default'];
  }
  if (approvalMode === 'risk') return ['exit-plan-accept-edits', 'exit-plan-default'];
  return ['exit-plan-default', 'exit-plan-accept-edits'];
}

const transcriptHeadCache = new Map<string, { mtimeMs: number; head: any }>();

/**
 * Read Claude Code project transcripts without decoding the mangled directory name.
 * `cwd` comes from the JSONL itself. Sidechain and subagent files are skipped.
 *
 * @param {string} [rootDir]
 * @param {{ now?: number, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Array<{ sessionId: string, cwd: string, title: string, updatedAt: number, externalBusy: boolean, path: string }>}
 */
export function scanClaudeProjectSessions(
  rootDir?: string,
  { now = Date.now(), env = process.env }: { now?: number; env?: NodeJS.ProcessEnv } = {},
) {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const root = rootDir || join(configDir, 'projects');
  if (!root || !existsSync(root)) return [];
  const found: any[] = [];
  let projectDirs: any[] = [];
  try {
    projectDirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'subagents')
      .map((entry) => join(root, entry.name));
  } catch {
    return [];
  }
  for (const dir of projectDirs) {
    let names: any[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl') || name.startsWith('agent-')) continue;
      const filePath = join(dir, name);
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const cached = transcriptHeadCache.get(filePath);
      let head: any;
      if (cached && cached.mtimeMs === st.mtimeMs) {
        head = cached.head;
      } else {
        head = readTranscriptHead(filePath, st.size);
        transcriptHeadCache.set(filePath, { mtimeMs: st.mtimeMs, head });
        if (transcriptHeadCache.size > 2048) {
          transcriptHeadCache.delete(transcriptHeadCache.keys().next().value!);
        }
      }
      if (!head || head.sidechain || head.archived || !head.sawMain || !head.cwd) continue;
      const sessionId = head.sessionId || basename(name, '.jsonl');
      if (!sessionId) continue;
      let sidecarTitle = '';
      try {
        const sidecarPath = join(dir, sessionId, 'custom-title.json');
        if (existsSync(sidecarPath)) {
          const parsedSidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
          const rawSidecar = String(parsedSidecar?.customTitle ?? '').trim();
          if (/^\s*\[archived\]\s+/i.test(rawSidecar)) continue;
          sidecarTitle = sanitizeModelSessionTitle(rawSidecar);
        }
      } catch {}
      // Claude Code writes `ai-title` only for some sessions (most terminal sessions have none), so
      // the first real prompt stands in as a `fallback` title that a later model title replaces.
      const title = sidecarTitle || head.title || head.firstPrompt;
      found.push({
        sessionId,
        cwd: head.cwd,
        title: title || sessionId.slice(0, 8),
        ...(sidecarTitle || head.title ? { titleSource: 'model' } : head.firstPrompt ? { titleSource: 'fallback' } : {}),
        updatedAt: st.mtimeMs || now,
        externalBusy: now - st.mtimeMs < BUSY_WINDOW_MS,
        path: filePath,
      });
    }
  }
  return found;
}

/**
 * @param {string} filePath
 * @param {number} [fileSize]
 */
function readTranscriptHead(filePath, fileSize = 0) {
  let rawTail = '';
  let fd;
  try {
    fd = openSync(filePath, 'r');
    if (fileSize > HISTORY_HEAD_BYTES) {
      const tailLen = Math.min(HISTORY_HEAD_BYTES, fileSize);
      const tailBuf = Buffer.alloc(tailLen);
      const tn = readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);
      const tailStr = tailBuf.subarray(0, tn).toString('utf8');
      const nl = tailStr.indexOf('\n');
      rawTail = nl >= 0 ? tailStr.slice(nl + 1) : '';
    }
  } catch {
    if (fd !== undefined) closeSync(fd);
    return undefined;
  }
  const tailLines = rawTail ? rawTail.split(/\n/).filter(Boolean) : [];
  let cwd = '';
  let sessionId = '';
  let customTitle = '';
  let aiTitle = '';
  let summaryTitle = '';
  let archived = false;
  let sawMain = false;
  let firstPrompt = '';

  const inspectRow = (row: any, isTail: boolean) => {
    if (!row || typeof row !== 'object') return;
    if (!isTail && row.isSidechain === true && !sawMain) return 'sidechain';
    // The first working directory identifies the project that owns the session. Later messages
    // can record a different working directory after the CLI has already opened that transcript.
    if (!cwd && typeof row.cwd === 'string' && row.cwd && row.isSidechain !== true) cwd = row.cwd;
    if (typeof row.sessionId === 'string' && row.sessionId && !sessionId) sessionId = row.sessionId;
    const rawExplicit =
      typeof row.agentName === 'string' && row.agentName.trim()
        ? row.agentName.trim()
        : typeof row.customTitle === 'string' && row.customTitle.trim()
          ? row.customTitle.trim()
          : '';
    if (rawExplicit) {
      archived = /^\s*\[archived\]\s+/i.test(rawExplicit);
      const cleanExplicit = sanitizeModelSessionTitle(rawExplicit);
      if (cleanExplicit) customTitle = cleanExplicit;
    }
    if (typeof row.aiTitle === 'string' && row.aiTitle.trim()) {
      const cleanAi = sanitizeModelSessionTitle(row.aiTitle);
      if (cleanAi) aiTitle = cleanAi;
    }
    if ((row.type === 'summary' || typeof row.summary === 'string') && row.summary) {
      const cleanSum = sanitizeModelSessionTitle(row.summary);
      if (cleanSum) summaryTitle = cleanSum;
    }
    if (typeof row.title === 'string' && row.title.trim() && !customTitle && !aiTitle) {
      const cleanRowTitle = sanitizeModelSessionTitle(row.title);
      if (cleanRowTitle) aiTitle = cleanRowTitle;
    }
    if ((row.type === 'user' || row.message?.role === 'user') && row.isSidechain !== true && row.isMeta !== true) {
      sawMain = true;
      if (!firstPrompt && !isTail) firstPrompt = promptTitleOf(row.message?.content ?? row.content);
    }
    return undefined;
  };

  const inspectHeadLine = (line: string) => {
    if (!line.startsWith('{') || !line.endsWith('}')) return undefined;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return undefined;
    }
    return inspectRow(row, false);
  };

  // Read the head in chunks, splitting on raw `\n` bytes so a line (or a multi-byte character) that
  // straddles a chunk boundary is carried over intact. Stop once the main thread and `cwd` are known.
  try {
    const chunk = Buffer.alloc(HISTORY_HEAD_BYTES);
    let carry = Buffer.alloc(0);
    let offset = 0;
    let eof = false;
    while (offset < HISTORY_HEAD_MAX_BYTES) {
      const n = readSync(fd, chunk, 0, HISTORY_HEAD_BYTES, offset);
      if (n <= 0) {
        eof = true;
        break;
      }
      offset += n;
      if (n < HISTORY_HEAD_BYTES) eof = true;
      let buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      let nl;
      while ((nl = buf.indexOf(0x0a)) >= 0) {
        if (inspectHeadLine(buf.subarray(0, nl).toString('utf8')) === 'sidechain') return { sidechain: true };
        buf = buf.subarray(nl + 1);
      }
      carry = Buffer.from(buf);
      if (eof || (sawMain && cwd && (firstPrompt || offset >= HISTORY_PROMPT_MAX_BYTES))) break;
    }
    // A final line without a trailing newline is complete only at end of file.
    if (carry.length && eof) {
      if (inspectHeadLine(carry.toString('utf8')) === 'sidechain') return { sidechain: true };
    }
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
  for (const line of tailLines) {
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    inspectRow(row, true);
  }
  if (!cwd) return undefined;
  const title = customTitle || aiTitle || summaryTitle || '';
  return { cwd, sessionId, title, firstPrompt, sidechain: false, archived, sawMain };
}

/** The entry that serves the bundled adapter plus `/btw` (`side-entry.ts`), compiled next to this file. */
const CLAUDE_SIDE_ENTRY = join(dirname(fileURLToPath(import.meta.url)), 'side-entry.js');

/** Slash commands, their output and interrupt markers are user rows but not something the person asked. */
const NON_PROMPT_TEXT =
  /^\s*(?:<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr)>|Caveat: The messages below|\[Request interrupted)/u;

/** The first line of a user row's own text, cleaned the same way as a model title. Tool results yield nothing. */
function promptTitleOf(content: unknown): string {
  const parts = typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text)
      : [];
  for (const part of parts) {
    if (NON_PROMPT_TEXT.test(part)) continue;
    // A Feishu group prompt is `姓名：正文`; the speaker is not the topic.
    const title = sanitizeModelSessionTitle(part.replace(/^\s*[\u4e00-\u9fff]{2,4}：\s*/u, ''));
    if (title && /[\p{L}\p{N}]/u.test(title)) return title;
  }
  return '';
}

/**
 * Last assistant message id at or before a user-turn boundary, read from a transcript.
 * Used as the `session/fork` point. Never truncates the file.
 *
 * @param {string} filePath
 * @param {number} keepTurns How many user turns to keep (0 keeps nothing).
 * @returns {string | undefined}
 */
export function assistantAnchorBeforeTurn(filePath, keepTurns) {
  if (!filePath || !existsSync(filePath)) return undefined;
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  const anchors: any[] = [];
  let pending = '';
  for (const line of raw.split(/\n/)) {
    if (!line.startsWith('{')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row?.isSidechain === true) continue;
    const type = row?.type || row?.message?.role;
    if (type === 'user') {
      if (pending) anchors.push(pending);
      pending = '';
    } else if (type === 'assistant') {
      const id =
        (typeof row?.message?.id === 'string' && row.message.id) ||
        (typeof row?.uuid === 'string' && row.uuid) ||
        '';
      if (id) pending = id;
    }
  }
  if (pending) anchors.push(pending);
  if (keepTurns <= 0) return undefined;
  return anchors[Math.min(anchors.length, keepTurns) - 1] || undefined;
}

export class ClaudeEngine extends AcpSessionEngine {
  get spec() {
    return CLAUDE_SPEC;
  }

  constructor(options: any = {}) {
    super({ probe: probeClaudeAgent, ...options });
    this.localModels = [];
    this.profileEnvsByModel = new Map<string, Record<string, string>>();
    this.claudeProfiles = [];
    this.profileEnvById = new Map<string, Record<string, string>>();
    this.defaultClaudeProfileId = '';
  }

  normalizeMode(mode?: unknown): string {
    return normalizeClaudeMode(mode);
  }

  formatSetup(status: any): string {
    return formatClaudeSetup(status);
  }

  restoreState(raw: any): void {
    // `super` restores the remembered model pick; the catalog is then re-enriched below.
    super.restoreState(raw);
    if (Array.isArray(raw?.models)) {
      this.discoveredModels = raw.models.map((m: any) => enrichClaudeModel(m, this.discoveredEfforts));
    }
  }

  async afterLoad(): Promise<void> {
    await this.refreshLocalModels().catch(() => {});
  }

  scanHistory(now: number): any[] {
    const env = { ...this.env, ...parseClaudeEnvList(this.getConfig?.()?.claudeEnv) };
    return scanClaudeProjectSessions(this.historyRoot, { now, env });
  }

  recordDefaults() {
    return { turnAnchors: [] };
  }

  /**
   * Compute a fast mtime signature of all local Claude configuration files (`settings*.json` & `cc-switch.db`)
   * so any model or provider switch in `cc-switch` or `~/.claude/settings.json` is detected in <0.05ms.
   */
  getLocalConfigSignature(cwd?: string): { sig: string; maxMtimeMs: number } {
    const home = this.env?.HOME?.trim() || this.env?.USERPROFILE?.trim() || homedir();
    const configDir = this.env?.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
    const paths = [
      join(configDir, 'settings.json'),
      join(configDir, 'settings.local.json'),
      join(home, '.claude.backup', 'settings.json'),
      join(home, '.cc-switch', 'cc-switch.db'),
      ...(cwd
        ? [join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')]
        : []),
    ];
    if (existsSync(configDir)) {
      try {
        for (const name of readdirSync(configDir)) {
          if (/^settings\.[^.]+\.json$/i.test(name)) paths.push(join(configDir, name));
        }
      } catch {}
    }
    let maxMtimeMs = 0;
    const parts: string[] = [];
    for (const p of paths) {
      try {
        if (existsSync(p)) {
          const m = statSync(p).mtimeMs;
          if (m > maxMtimeMs) maxMtimeMs = m;
          parts.push(`${p}:${m}`);
        }
      } catch {}
    }
    return { sig: parts.join('|'), maxMtimeMs };
  }

  async refreshLocalModels(cwd?: string, force = false) {
    const cfg = this.getConfig?.() ?? {};
    const effectiveCwd = cwd || cfg.defaultWorkspace || '';
    const { sig, maxMtimeMs } = this.getLocalConfigSignature(effectiveCwd);
    const sigKey = `${effectiveCwd}::${sig}`;
    if (!force && this.localModelsConfigSig === sigKey && this.localModels.length > 0) {
      return;
    }
    const hadPreviousScan = Boolean(this.localModelsConfigSig);
    const configChangedOnDisk = hadPreviousScan && this._lastConfigFilesSig !== undefined && this._lastConfigFilesSig !== sig;
    this.localModelsConfigSig = sigKey;
    this._lastConfigFilesSig = sig;
    this._latestConfigMtimeMs = maxMtimeMs;

    const scanned = await scanLocalClaudeModels({
      env: this.env,
      cwd: effectiveCwd || undefined,
      claudeEnv: cfg.claudeEnv,
      rawEfforts: this.discoveredEfforts,
    });
    this.localModels = scanned.models;
    this.claudeProfiles = scanned.profiles;
    this.profileEnvById = new Map(scanned.profiles.map((profile) => [profile.id, profile.env]));
    this.defaultClaudeProfileId = scanned.profiles.find((profile) => profile.isDefault)?.id || scanned.profiles[0]?.id || '';
    for (const [k, v] of scanned.profileEnvsByModel.entries()) {
      this.profileEnvsByModel.set(k, v);
    }
    const baseAcpModels = Array.isArray(this.acpModels) && this.acpModels.length > 0 ? this.acpModels : [];
    if (this.claudeProfiles.length > 0) {
      this.discoveredModels = this.localModels.map((model) => enrichClaudeModel(model, this.discoveredEfforts));
    } else if (baseAcpModels.length > 0 || this.localModels.length > 0) {
      this.discoveredModels = mergeClaudeCatalogModels(
        baseAcpModels,
        this.localModels,
        this.discoveredEfforts,
      );
    }
    // If the user modified `~/.claude/settings.json` or switched providers in `cc-switch`, mark
    // existing sessions so the next prompt respawns the adapter with the updated environment/model.
    if (configChangedOnDisk) {
      for (const rec of this.sessions.values()) {
        rec.needsAdapterRespawn = true;
      }
    }
  }

  launchSpec() {
    const cfg = this.getConfig?.() ?? {};
    const adapter = resolveClaudeAdapterEntry(this.env);
    // The bundled adapter runs through `side-entry.js`, which serves it unchanged plus `/btw`'s
    // `_session/side_question`. An external `claude-agent-acp` binary is run as it is.
    const entry = adapter.isBundled === false ? adapter.entryPath : adapter.entryPath ? CLAUDE_SIDE_ENTRY : undefined;
    const hide = Boolean(cfg.claudeHideSubscription);
    const command = adapter.isBundled === false && entry ? entry : process.execPath;
    const args =
      adapter.isBundled === false
        ? [...(hide ? ['--hide-claude-auth'] : [])]
        : [...(entry ? [entry] : []), ...(hide ? ['--hide-claude-auth'] : [])];
    const childEnv = {
      ...this.env,
      ...parseClaudeEnvList(cfg.claudeEnv),
      CLAUDE_AGENT_ACP_PROTOCOL: 'v1',
    };
    delete childEnv.CLAUDE_CODE_EXECUTABLE;
    const bin = String(cfg.claudeBin || this.env?.CLAUDE_BIN || this.env?.CLAUDE_CODE_EXECUTABLE || '').trim();
    if (bin) {
      childEnv.CLAUDE_CODE_EXECUTABLE = bin;
    } else {
      // Always the user's `claude`, never the copy inside the adapter's SDK package
      const local = resolveExecutable(DEFAULT_CLAUDE_BINS, this.env);
      if (local) childEnv.CLAUDE_CODE_EXECUTABLE = local;
    }
    childEnv.PATH = withToolchainPath(childEnv.PATH ?? childEnv.Path, this.env);
    if (!childEnv.CLAUDE_AGENT_LOGS) {
      childEnv.CLAUDE_AGENT_LOGS = join(this.stateDir, 'claude-agent-logs');
    }
    return { command, args, env: childEnv, entry };
  }

  buildClient(publicId: string, cwd: string): AcpClient {
    const spec = this.launchSpec();
    const client = new AcpClient({
      name: 'claude',
      command: spec.command,
      args: spec.args,
      cwd,
      env: spec.env,
      clientCapabilities: {
        elicitation: { form: {}, url: {} },
        session: { notices: {} },
        // AIR extension, `asyncTasks` only: the adapter then publishes the background-task
        // lifecycle (`async_task_spawned/progress/state_update`) and marks backgrounded Bash
        // calls. Declaring any AIR meta switches the adapter to the AIR wire contract
        // (incremental `_meta`, viewed-files rendering); AcpClient's AirMetaShim restores the
        // full-meta frames, and the driver compensates the stripped Read/Grep result text.
        // Verified against the live adapter before adopting (probe phases B/C).
        _meta: {
          jetbrains: { air: { version: 1, capabilities: ['asyncTasks'] } },
        },
      },
      cancelAsNotification: true,
      neverAllowAlways: true,
      spawnImpl: this.spawnImpl,
      log: this.log,
      ...this.clientCallbacks(publicId),
      exitPlanOptionOrder: () => exitPlanOrderFor(this.getConfig?.()?.approvalMode),
    });
    this.clients.set(publicId, { client, lastUsed: Date.now() });
    return client;
  }

  /** Probe only when no adapter is running for this session: a live one already proved the setup. */
  launchBlocker(sessionId?: string): any {
    const live = sessionId ? this.clients.get(sessionId) : undefined;
    if (live && !live.client.disposed) return undefined;
    const cfg = this.getConfig?.() ?? {};
    const status = this.probeImpl({
      bin: cfg.claudeBin || this.env?.CLAUDE_BIN || this.env?.CLAUDE_CODE_EXECUTABLE,
      claudeEnv: cfg.claudeEnv,
      env: this.env,
    });
    return status?.online === false ? status : undefined;
  }

  /** Never grant "always": Claude would write it into the repository's `.claude/settings.local.json`. */
  mapPermissionDecision(decision: any): any {
    if (decision === 'allowed-session' || decision === 'allow-always') return 'allowed-once';
    return decision || 'denied';
  }

  isChildUpdate(update: any): string {
    return String(update?._meta?.claudeCode?.parentToolUseId ?? '').trim();
  }

  /** Forward a background-task stop to the live adapter; a dead adapter cannot stop anything. */
  async stopBackgroundTask(sessionId: string, asyncTaskId: string): Promise<{ stopped: boolean }> {
    const record = this.sessions.get(sessionId);
    const client = this.clientFor(sessionId);
    const rawId = this.adapterIdOf(record);
    if (!client || !rawId || !client.isAlive()) return { stopped: false };
    const result = await client.stopBackgroundTask({ sessionId: rawId, asyncTaskId });
    // The adapter publishes the terminal state itself (`async_task_state_update`); the registry
    // and the card follow through the ordinary event path, so nothing is patched here.
    return result;
  }

  /**
   * The session's background-task registry, fed by the AIR `async_task_*` updates.
   *
   * `record.bgTasks` maps asyncTaskId → `{ name, taskType, state, toolCallId, outputFilePath,
   * description, canStop, spawnedAt, updatedAt }`. A spawn creates the entry (`state:'running'`);
   * progress merges the fields it carries (the adapter sends only what changed); a state update
   * sets the terminal state and summary. Terminal entries stay — the reply layer decides when to
   * stop showing them; the registry is bounded so a long session cannot grow it without limit.
   */
  trackBackgroundTask(record: any, kind: string, update: any): void {
    const id = String(update?.asyncTaskId ?? '').trim();
    if (!id) return;
    const tasks: Map<string, any> = taskRegistry(record);
    const now = Date.now();
    if (kind === 'async_task_spawned') {
      tasks.set(id, {
        name: String(update?.name ?? update?.description ?? '').trim(),
        taskType: String(update?.taskType ?? '').trim(),
        description: String(update?.description ?? '').trim(),
        toolCallId: String(update?.toolCallId ?? '').trim() || undefined,
        outputFilePath: String(update?.outputFilePath ?? '').trim() || undefined,
        canStop: update?.canStop === true,
        state: 'running',
        spawnedAt: now,
        updatedAt: now,
      });
    } else {
      const task = tasks.get(id);
      if (!task) return;
      if (kind === 'async_task_progress') {
        for (const key of ['description', 'outputFilePath', 'toolCallId', 'name'] as const) {
          const value = update?.[key];
          if (typeof value === 'string' && value.trim()) task[key] = value.trim();
        }
      } else {
        task.state = String(update?.state ?? '').trim() || task.state;
        if (typeof update?.summary === 'string' && update.summary.trim()) task.summary = update.summary.trim();
        if (typeof update?.outputFilePath === 'string' && update.outputFilePath.trim()) task.outputFilePath = update.outputFilePath.trim();
      }
      task.updatedAt = now;
    }
    // Bound the registry: drop the oldest terminal entries past the cap, never a running one.
    if (tasks.size > 64) {
      for (const [taskId, task] of tasks) {
        if (tasks.size <= 64) break;
        if (task.state !== 'running') tasks.delete(taskId);
      }
    }
    this.log?.info?.('Claude background task', { kind, asyncTaskId: id, state: tasks.get(id)?.state, name: tasks.get(id)?.name?.slice(0, 80) });
    // The reply layer mirrors the registry through this event; without it the card never learns
    // a command went to the background. Snapshot as a plain array — the record's Map is engine
    // state, the event bus carries JSON-shaped data.
    this.emitEvent(record.sessionId, record, 'bg_tasks/update', {
      tasks: [...tasks.entries()].map(([taskId, task]) => ({ id: taskId, ...task })),
    });
  }

  /**
   * Rebuild the result text of a Read the AIR adapter stripped.
   *
   * Under the AIR wire contract (which the gateway opts into for `async_task_*`), a successful
   * Read/Grep that names a path is rendered as a viewed-files list: the terminal `tool_call_update`
   * carries `locations` but no `content` and no `rawOutput` — the adapter assumes the client reads
   * the file itself. The CoT shows the result text, so without this the row would end empty.
   * Only Read is rebuilt here (the file text is deterministic from the path); Grep/Glob results
   * depend on the live search and stay location-only, which the CoT renders as the command title.
   * Best-effort: an unreadable file leaves the update unchanged, never throws into the turn.
   */
  enrichToolUpdate(_publicId: string, update: any, prev: any): any {
    if (String(update?.status ?? '').toLowerCase() !== 'completed') return update;
    const name = String(prev?.name ?? '').toLowerCase();
    if (name !== 'read') return update;
    const hasText = (Array.isArray(update?.content) ? update.content : []).some(
      (block: any) => typeof block?.content?.text === 'string' && block.content.text,
    );
    if (hasText || update?.rawOutput) return update;
    const filePath = String(update?.locations?.[0]?.path ?? prev?.args?.file_path ?? '').trim();
    if (!filePath || !isAbsolute(filePath)) return update;
    try {
      const raw = readFileSync(filePath, 'utf8');
      const offset = Number(prev?.args?.offset) >= 1 ? Math.floor(Number(prev.args.offset)) : 1;
      const limit = Number(prev?.args?.limit) >= 1 ? Math.floor(Number(prev.args.limit)) : undefined;
      // Mirror the adapter's own rebuild: numbered lines, a trailing newline is not an extra line.
      const lines = raw.replace(/\n$/, '').split('\n');
      const sliced = limit !== undefined ? lines.slice(offset - 1, offset - 1 + limit) : lines.slice(offset - 1);
      const numbered = sliced.map((line, i) => `${offset + i}\t${line}`).join('\n');
      const text = numbered.length > 8_000 ? `${numbered.slice(0, 8_000)}\n[已截断]` : numbered;
      return { ...update, content: [{ type: 'content', content: { type: 'text', text } }] };
    } catch {
      return update;
    }
  }

  /** A tool name seen first wins: subagent heartbeats carry the child's tool name on the parent call. */
  toolName(normalized: any, prev: any): string {
    if (prev?.name && prev.name !== 'tool') return prev.name;
    return normalized.name && normalized.name !== 'tool' ? normalized.name : prev?.name || normalized.name;
  }

  extraTurnState() {
    return { lastMessageId: '' };
  }

  /**
   * The autonomous follow-up cycle after a background task ends, as a turn of its own.
   *
   * **The problem.** When a background task finishes, the CLI wakes the model on its own
   * (`task-notification`); the adapter streams that cycle's thoughts and answer as ordinary
   * `session/update` chunks — verified live, they arrive *after* `session/prompt` resolved. The
   * shared dispatcher drops every update without an active turn, so the model's 「后台命令已完成」
   * would vanish. And the cycle can start while the user turn is still settling (the adapter holds
   * the prompt response for its subagents), so appending to the live turn would weld the follow-up
   * onto the user's answer.
   *
   * **The shape.** When a top-level chunk arrives with no active turn — or one whose prompt already
   * resolved (`promptInFlight === false`, the settling window) — and the session has background
   * tasks, open a synthetic turn: `turn/start` opens a fresh reply card through the ordinary
   * outbound path, the chunks stream into it, and a quiet window (no chunk for 3s) ends it. A real
   * user prompt preempts the synthetic turn: `onTurnStart` ends it first, so the user's card never
   * shares state with the follow-up. Only Claude does this; the base engine never synthesizes.
   */
  private bgCycleTurns = new Map<
    string,
    { active: any; timer: any; record: any; lastUpdateAt: number; runningTools: Set<string>; resultSeen: boolean }
  >();

  private maybeStartBgCycle(publicId: string, record: any, update: any): void {
    const kind = update?.sessionUpdate;
    if (this.isChildUpdate(update)) return;
    const cycle = this.bgCycleTurns.get(publicId);
    if (cycle) {
      this.noteBgCycleUpdate(publicId, cycle, kind, update);
      return;
    }
    if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk' && kind !== 'tool_call') return;
    if (!hasTaskRegistry(record)) return;
    const active = this.activeTurns.get(publicId);
    // A running prompt owns its chunks; only the settling window (prompt resolved, turn not yet
    // deleted) and the truly idle session are the follow-up's.
    if (active && !active.aborted && active.promptInFlight !== false) return;
    const turnId = `claude-bgcycle-${Date.now()}`;
    const attemptId = `${turnId}-attempt-1`;
    const cycleActive: any = {
      turnId,
      step: 1,
      attemptId,
      fullText: '',
      stepText: '',
      aborted: false,
      abortController: new AbortController(),
      hadToolCalls: false,
      hadShellCalls: false,
      touchedFiles: new Set<string>(),
      promptInFlight: false,
      bgCycle: true,
      ...this.extraTurnState(),
    };
    this.activeTurns.set(publicId, cycleActive);
    const sessionObj = { id: publicId, cwd: record?.cwd || process.cwd() };
    this.emitSessionEvent?.(sessionObj, {
      type: 'turn/start',
      seq: this.seqCounter++,
      data: { turnId, engine: this.spec.id, bgCycle: true },
    });
    this.emitStream?.({ agent: { id: publicId }, frame: { type: 'start', attemptId, turn: 1, step: 1 } });
    const opened = { active: cycleActive, timer: undefined, record, lastUpdateAt: Date.now(), runningTools: new Set<string>(), resultSeen: false };
    this.bgCycleTurns.set(publicId, opened);
    this.noteBgCycleUpdate(publicId, opened, kind, update);
    this.log?.info?.('Claude background follow-up cycle opened', { sessionId: publicId });
  }

  /**
   * Every top-level update of an open cycle is a sign of life, not only text: a tool call that runs
   * for a minute is the cycle working. Running tool calls are tracked so silence while one runs does
   * not end the cycle, and Claude's own result for the cycle ends it at once.
   */
  private noteBgCycleUpdate(publicId: string, cycle: any, kind: string, update: any): void {
    cycle.lastUpdateAt = Date.now();
    const callId = String(update?.toolCallId ?? '').trim();
    if (callId && (kind === 'tool_call' || kind === 'tool_call_update')) {
      const status = String(update?.status ?? '').toLowerCase();
      if (status === 'completed' || status === 'failed' || status === 'error') cycle.runningTools.delete(callId);
      else if (kind === 'tool_call') cycle.runningTools.add(callId);
    }
    if (kind === 'usage_update' && isAutonomousResult(update)) {
      cycle.resultSeen = true;
      this.armBgCycleEnd(publicId, BG_CYCLE_RESULT_SETTLE_MS);
      return;
    }
    if (!cycle.resultSeen) this.armBgCycleEnd(publicId, BG_CYCLE_QUIET_MS);
  }

  /** (Re)arm the end timer. A quiet window that expires while a tool runs waits on, within a cap. */
  private armBgCycleEnd(publicId: string, delayMs: number): void {
    const cycle = this.bgCycleTurns.get(publicId);
    if (!cycle) return;
    if (cycle.timer) clearTimeout(cycle.timer);
    cycle.timer = setTimeout(() => {
      const current = this.bgCycleTurns.get(publicId);
      if (current !== cycle) return;
      const silentMs = Date.now() - cycle.lastUpdateAt;
      if (!cycle.resultSeen && cycle.runningTools.size > 0 && silentMs < BG_CYCLE_MAX_SILENCE_MS) {
        this.armBgCycleEnd(publicId, BG_CYCLE_QUIET_MS);
        return;
      }
      void this.endBgCycle(publicId, 'completed', { capture: true });
    }, delayMs);
    cycle.timer.unref?.();
  }

  /**
   * End the synthetic turn: what it changed on disk, then `turn/end`, through the ordinary outbound path.
   *
   * The change capture runs only on a natural end. A preempting user turn emits its `turn/start` right
   * after this returns, and an awaited capture would put this cycle's `turn/end` behind it.
   */
  private async endBgCycle(publicId: string, kind: 'completed' | 'aborted', { capture = false } = {}): Promise<void> {
    const cycle = this.bgCycleTurns.get(publicId);
    if (!cycle) return;
    this.bgCycleTurns.delete(publicId);
    if (cycle.timer) clearTimeout(cycle.timer);
    const sessionObj = { id: publicId, cwd: cycle.record?.cwd || process.cwd() };
    if (capture && typeof this.captureWorkspaceChanges === 'function' && cycle.active.hadToolCalls) {
      const changeSeq = this.seqCounter++;
      const touchedFiles = cycle.active.touchedFiles ? [...cycle.active.touchedFiles] : [];
      const summary = await this.captureWorkspaceChanges(publicId, sessionObj.cwd, changeSeq, {
        touchedFiles,
        hadShellCalls: Boolean(cycle.active.hadShellCalls),
        hadWriteOrShellCalls: this.hadWriteOrShellCalls(cycle.active, touchedFiles),
      }).catch(() => undefined);
      // A user turn that began while the scan ran owns the card now; this cycle's end is stale.
      const now = this.activeTurns.get(publicId);
      if (now && now !== cycle.active) return;
      if (summary && summary.total > 0) {
        this.emitSessionEvent?.(sessionObj, { type: 'workspace/changes', seq: changeSeq, data: { seq: changeSeq, bgCycle: true } });
      }
    }
    if (this.activeTurns.get(publicId) === cycle.active) this.activeTurns.delete(publicId);
    this.emitSessionEvent?.(sessionObj, {
      type: 'turn/end',
      seq: this.seqCounter++,
      data: { reason: { kind }, bgCycle: true, ...(kind === 'completed' ? this.turnEndExtras(cycle.record) : {}) },
    });
    this.log?.info?.('Claude background follow-up cycle ended', { sessionId: publicId, kind });
  }

  /**
   * A turn that ends while its background tasks still run is not finished from the reader's side:
   * Claude will wake up when they end and carry on. `bgRunning` lets the card wait for that instead
   * of saying 「任务已完成」 too early.
   */
  turnEndExtras(record: any): Record<string, any> {
    const running = runningTaskCount(record);
    return running > 0 ? { bgRunning: running } : {};
  }

  /** A real turn starting preempts any synthetic follow-up turn, so the two never share a card. */
  onTurnStart(sessionId: string, _active: any): void {
    if (this.bgCycleTurns.has(sessionId)) void this.endBgCycle(sessionId, 'completed');
  }

  /** A disposed engine leaves no synthetic turn timer behind. */
  dispose(): void {
    for (const sessionId of [...this.bgCycleTurns.keys()]) {
      const cycle = this.bgCycleTurns.get(sessionId);
      if (cycle?.timer) clearTimeout(cycle.timer);
      this.bgCycleTurns.delete(sessionId);
    }
    super.dispose();
  }

  writePlanUpdate(record, update) {
    const content = String(update?.plan?.content ?? update?.content ?? '').trim();
    if (!content || !record?.sessionId) return;
    void this.writePlanFile(record.sessionId, record.title || '执行计划', content).then((file) => {
      record.planFile = file;
    });
  }

  beforeSessionUpdate(publicId: string, record: any, kind: string, update: any): boolean {
    // The Claude adapter's chunk frames repeat what `tool_call`/`tool_call_update` carry.
    if (kind === 'tool_call_chunk') return true;
    // Background-task lifecycle (AIR `asyncTasks`): record the task registry on the session so
    // the reply layer can render it. Step 1 keeps this read-only — no card changes yet; the
    // updates must be consumed here or the shared dispatcher would drop them as unknown kinds.
    if (kind === 'async_task_spawned' || kind === 'async_task_progress' || kind === 'async_task_state_update') {
      if (record) this.trackBackgroundTask(record, kind, update);
      return true;
    }
    if (kind === 'usage_update' && record) {
      const liveModel = String(update?._meta?.['_claude/model'] ?? '').trim();
      if (liveModel) record.liveModel = liveModel;
      const used = Number(update.used);
      const size = Number(update.size ?? update.contextSize ?? update.contextWindow);
      if (Number.isFinite(used) && used >= 0) {
        record.contextUsedTokens = used;
        record.contextMeasured = true;
      }
      if (Number.isFinite(size) && size > 0) record.contextSize = size;
      const cycle = this.bgCycleTurns.get(publicId);
      if (cycle) this.noteBgCycleUpdate(publicId, cycle, kind, update);
      return true;
    }
    if (kind === 'compaction' || kind === 'compaction_update' || kind === 'compaction_summary_chunk') {
      if (kind === 'compaction' || (kind === 'compaction_update' && update.status === 'completed')) {
        const meta = update._meta?.jetbrains?.air?.contextCompaction ?? update;
        this.emitCompactionPrune(
          publicId,
          record,
          Number(meta?.preTokens ?? record?.contextUsedTokens ?? 0),
          Number(meta?.postTokens ?? 0),
        );
      }
      return true;
    }
    if (record?.compacting || record?.loadingHistory) {
      if (kind === 'plan_update') this.writePlanUpdate(record, update);
      return !['config_option_update', 'current_mode_update', 'session_info_update'].includes(kind);
    }
    if (kind === 'notice') {
      const level = String(update.level || update.severity || '').toLowerCase();
      const noticeText =
        [update.title, update.description].filter(Boolean).join('：') || String(update.message || update.text || '').trim();
      if ((level === 'warning' || level === 'error') && noticeText) {
        this.log?.info?.('Claude ACP notice', { level, text: noticeText.slice(0, 240) });
      }
      return true;
    }
    if (kind === 'plan_update') {
      if (record) this.writePlanUpdate(record, update);
      return true;
    }
    const metaToolName = String(update?._meta?.claudeCode?.toolName ?? '').trim().toLowerCase();
    if ((kind === 'tool_call' || kind === 'tool_call_update') && metaToolName === 'compact') {
      if (String(update.status ?? '').toLowerCase() === 'completed') {
        const facts = update.rawOutput && typeof update.rawOutput === 'object' ? update.rawOutput : {};
        this.emitCompactionPrune(
          publicId,
          record,
          Number(facts.preTokens ?? record?.contextUsedTokens ?? 0),
          Number(facts.postTokens ?? 0),
        );
      }
      return true;
    }
    // The last top-level assistant message id is the fork point `rewindSession` uses.
    const active = this.activeTurns.get(publicId);
    if (active && !active.aborted && !this.isChildUpdate(update) && typeof update.messageId === 'string' && update.messageId) {
      active.lastMessageId = update.messageId;
    }
    // A background task's follow-up cycle streams with no user turn open; give it one of its own
    // so the shared dispatcher routes its chunks instead of dropping them.
    if (record) this.maybeStartBgCycle(publicId, record, update);
    return false;
  }

  async afterPromptResult(record: any, active: any): Promise<void> {
    if (active.lastMessageId) {
      record.turnAnchors = Array.isArray(record.turnAnchors) ? record.turnAnchors : [];
      record.turnAnchors.push(active.lastMessageId);
    }
  }

  isAdapterSessionCurrent(record: any): boolean {
    return !record.needsAdapterRespawn;
  }

  async beforeAdapterLaunch(_record: any, cwd: string): Promise<void> {
    await this.refreshLocalModels(cwd).catch(() => {});
  }

  /** Claude resumes with `session/resume` and may pin a model and provider env via `_meta`. */
  async openAdapterSession(client: AcpClient, record: any, cwd: string): Promise<{ created: any; resumed: boolean }> {
    const wantedModel = record.pendingModel || record.model;
    const baseWanted = wantedModel ? stripCursorModelVariant(wantedModel) || wantedModel : '';
    const effectiveModel =
      wantedModel && wantedModel !== 'default'
        ? record.contextOption === '1m' && !/\[1m\]/i.test(wantedModel)
          ? `${baseWanted}[1m]`
          : record.contextOption && record.contextOption !== '1m' && /\[1m\]/i.test(wantedModel)
            ? baseWanted
            : wantedModel
        : undefined;
    const profileId = record.claudeProfile || this.defaultClaudeProfileId;
    const profileEnv =
      (profileId ? this.profileEnvById.get(profileId) : undefined) ||
      (baseWanted ? this.profileEnvsByModel.get(baseWanted.toLowerCase()) : undefined);
    const metaOptions: Record<string, any> = {};
    if (effectiveModel && (record.needsAdapterRespawn || profileEnv)) metaOptions.model = effectiveModel;
    if (profileEnv && Object.keys(profileEnv).length > 0) {
      // settings.json is applied after the process env, so the selected profile's env has to be
      // passed as programmatic settings too. Otherwise a session on a third-party profile would still call the Kiro proxy.
      metaOptions.env = profileEnv;
      metaOptions.settings = { env: profileEnv };
    }
    const sessionMeta = Object.keys(metaOptions).length > 0 ? { _meta: { claudeCode: { options: metaOptions } } } : {};
    record.needsAdapterRespawn = false;
    const extra = { ...this.systemPromptArg(client, record), ...sessionMeta };
    if (record.adapterSessionId) {
      try {
        const created = await client.sessionResume({ sessionId: record.adapterSessionId, cwd, mcpServers: [], ...extra });
        if (created) return { created, resumed: true };
      } catch (error: any) {
        const missing = /resourceNotFound|not found|No conversation/i.test(String(error?.message ?? error));
        if (record.external || !missing) throw error;
        record.adapterSessionId = undefined;
      }
    }
    if (record.external) throw new Error('Claude Code 未返回原会话');
    return { created: await client.sessionNew({ cwd, mcpServers: [], ...extra }), resumed: false };
  }

  ingestConfigOptions(options, record?) {
    if (!Array.isArray(options)) return;
    for (const option of options) {
      const id = String(option?.id ?? option?.configId ?? '');
      if (id === 'fast') {
        this.fastSupported = true;
        const current = String(option.currentValue ?? '').toLowerCase();
        if (current === 'true' || current === 'on' || current === '1') {
          this.liveFast = 'on';
          if (record) record.liveFast = 'on';
        } else if (current === 'false' || current === 'off' || current === '0') {
          this.liveFast = 'off';
          if (record) record.liveFast = 'off';
        }
      }
      if (id === 'effort' && Array.isArray(option.options ?? option.values)) {
        const values = option.options ?? option.values;
        this.discoveredEfforts = values
          .map((item: any) => {
            const value = String(item?.value ?? item?.id ?? item ?? '').trim();
            if (!value) return undefined;
            return { id: value, name: String(item?.name ?? item?.label ?? value) };
          })
          .filter(Boolean);
        const current = String(option.currentValue ?? '').trim();
        this.liveEffort = current || undefined;
        if (record) record.liveEffort = current || undefined;
      }
      if (id === 'model') {
        const currentModel = String(option.currentValue ?? '').trim();
        if (currentModel) {
          this.liveModel = currentModel;
          if (record) record.liveModel = currentModel;
        }
      }
    }
    let updatedModels = false;
    for (const option of options) {
      const id = String(option?.id ?? option?.configId ?? '');
      if (id === 'model' && Array.isArray(option.options ?? option.values)) {
        const values = option.options ?? option.values;
        const acpModels: any[] = [];
        for (const item of values) {
          const value = String(item?.value ?? item?.id ?? item ?? '').trim();
          if (!value) continue;
          acpModels.push(
            enrichClaudeModel(
              {
                id: value,
                name: String(item?.name ?? item?.label ?? value),
                provider: 'anthropic',
                ...(item?.description ? { description: String(item.description) } : {}),
              },
              this.discoveredEfforts,
            ),
          );
        }
        if (acpModels.length > 0) {
          this.acpModels = acpModels;
          if (this.claudeProfiles.length > 0) {
            this.discoveredModels = this.localModels.map((model) => enrichClaudeModel(model, this.discoveredEfforts));
          } else {
            this.discoveredModels = mergeClaudeCatalogModels(
              acpModels,
              this.localModels,
              this.discoveredEfforts,
            );
          }
          updatedModels = true;
        }
      }
    }
    if (!updatedModels && this.discoveredModels.length > 0 && this.discoveredEfforts.length > 0) {
      this.discoveredModels = this.discoveredModels.map((model) =>
        enrichClaudeModel(model, this.discoveredEfforts),
      );
    }
    if (this.fastSupported && this.discoveredModels.length > 0) {
      this.discoveredModels = this.discoveredModels.map((model) =>
        model?.fast?.supported
          ? model
          : { ...model, fast: { supported: true, paramId: 'fast', defaultFast: 'off' } },
      );
    }
  }

  allowedModelValues() {
    const set = new Set<string>();
    const listed = [...this.discoveredModels, ...(Array.isArray(this.acpModels) ? this.acpModels : [])];
    for (const model of listed) {
      if (!model?.id) continue;
      const id = String(model.id);
      const wire = String(model.wireModel || parseClaudeCatalogModelId(id).wireModel || id);
      const base = stripCursorModelVariant(wire) || wire;
      const hyphenBase = base.replace(/(?<=\d)\.(?=\d)/g, '-');
      const dotBase = base.replace(/(?<=\d)-(?=\d)/g, '.');
      for (const variant of [base, hyphenBase, dotBase]) {
        set.add(variant);
        set.add(`${variant}[1m]`);
        set.add(`${variant}[1M]`);
      }
      set.add(id);
    }
    return set;
  }

  findCatalogModel(modelId?: string) {
    if (!modelId) return this.discoveredModels[0];
    const raw = String(modelId).trim();
    const parsed = parseClaudeCatalogModelId(raw);
    const clean = stripCursorModelVariant(parsed.wireModel || raw).toLowerCase();
    const norm = clean.replace(/(?<=\d)\.(?=\d)/g, '-');
    const sameProfile = (model: any) => !parsed.profileId || model.profileId === parsed.profileId;
    return (
      this.discoveredModels.find((m) => String(m.id).toLowerCase() === raw.toLowerCase()) ??
      this.discoveredModels.find((m) => sameProfile(m) && String(m.wireModel || '').toLowerCase() === clean) ??
      this.discoveredModels.find((m) => sameProfile(m) && stripCursorModelVariant(m.wireModel || m.id).toLowerCase() === clean) ??
      this.discoveredModels.find(
        (m) =>
          sameProfile(m) &&
          stripCursorModelVariant(m.wireModel || m.id)
            .toLowerCase()
            .replace(/(?<=\d)\.(?=\d)/g, '-') === norm,
      ) ??
      this.discoveredModels.find((m) => String(m.name ?? '').toLowerCase() === clean)
    );
  }

  /** Turn a slot name (`opus`) into the concrete id configured for that profile. */
  resolveProfileWireModel(profileId: string | undefined, wireModel: string): string {
    const env = profileId ? this.profileEnvById.get(profileId) : undefined;
    const slot = stripCursorModelVariant(wireModel).toLowerCase();
    const mapped =
      slot === 'opus'
        ? env?.ANTHROPIC_DEFAULT_OPUS_MODEL
        : slot === 'fable'
          ? env?.ANTHROPIC_DEFAULT_FABLE_MODEL
          : slot === 'sonnet'
            ? env?.ANTHROPIC_DEFAULT_SONNET_MODEL
            : slot === 'haiku'
              ? env?.ANTHROPIC_DEFAULT_HAIKU_MODEL
              : slot === 'default'
                ? env?.ANTHROPIC_MODEL
                : undefined;
    const concrete = mapped ? stripCursorModelVariant(mapped) || mapped : wireModel;
    return concrete || wireModel;
  }

  settleNewSessionDefaults(record) {
    if (!record || record._feishuModelSelectedAt) return;
    const liveEffort = record.liveEffort ?? this.liveEffort;
    if (!record.reasoningEffort && isExpensiveEffort(liveEffort)) {
      const effort = clampExpensiveDefaultEffort(liveEffort, this.discoveredEfforts);
      if (effort) record.reasoningEffort = effort;
    }
    const liveFast = record.liveFast ?? this.liveFast;
    if (this.fastSupported && liveFast === 'on' && record.fastMode !== 'on' && record.fastMode !== 'off') {
      record.fastMode = 'off';
    }
  }

  async applyLiveConfig(client, record) {
    const rawId = record.adapterSessionId;
    if (!rawId) return;
    record.mode = normalizeClaudeMode(record.mode);
    const acpMode = effectiveClaudeAcpMode(record.mode, this.getConfig()?.approvalMode);
    // The mode write is independent of the rest and overlaps them. Model, effort and fast stay in
    // order: which efforts are valid depends on the model that was just applied.
    const modeApplied = client
      .sessionSetConfigOption({ sessionId: rawId, configId: 'mode', value: acpMode })
      .catch(() => {});
    try {
      await this.applyLiveModelConfig(client, record, rawId);
    } finally {
      await modeApplied;
    }
  }

  /** Model, then effort, then fast: the part of {@link applyLiveConfig} that has to run in order. */
  async applyLiveModelConfig(client, record, rawId) {
    const allowed = this.allowedModelValues();
    const wanted = record.pendingModel || record.model;
    if (wanted && wanted !== 'default' && (allowed.size === 0 || allowed.has(wanted))) {
      const baseWanted = stripCursorModelVariant(wanted) || wanted;
      const hyphenBase = baseWanted.replace(/(?<=\d)\.(?=\d)/g, '-');
      const dotBase = baseWanted.replace(/(?<=\d)-(?=\d)/g, '.');
      const wants1m =
        record.contextOption === '1m' || (!record.contextOption && /\[1m\]/i.test(wanted));
      const candidates = wants1m
        ? [`${baseWanted}[1m]`, `${hyphenBase}[1m]`, `${dotBase}[1m]`, wanted, baseWanted, hyphenBase, dotBase]
        : [
            record.contextOption && record.contextOption !== '1m' ? baseWanted : wanted,
            baseWanted,
            hyphenBase,
            dotBase,
            wanted,
          ];
      let applied = false;
      for (const candidate of [...new Set(candidates.filter(Boolean))]) {
        try {
          await client.sessionSetConfigOption({ sessionId: rawId, configId: 'model', value: candidate });
          record.model = wanted;
          applied = true;
          break;
        } catch {
          // Try next candidate or defer to session respawn
        }
      }
      if (!applied) {
        record.model = wanted;
        record.needsAdapterRespawn = true;
        record.acpReady = false;
      }
    }
    const liveEffort = record.liveEffort ?? this.liveEffort;
    let targetEffort = record.reasoningEffort;
    if (!targetEffort && (!liveEffort || liveEffort === 'default')) {
      const catalogDefault =
        this.findCatalogModel(record.model || record.liveModel)?.reasoning?.defaultEffort || 'high';
      const canApplyDefault =
        this.discoveredEfforts.length === 0 ||
        this.discoveredEfforts.some((e: any) => String(e?.id ?? e).toLowerCase() === catalogDefault.toLowerCase());
      if (canApplyDefault) targetEffort = catalogDefault;
    }
    if (targetEffort) {
      await client
        .sessionSetConfigOption({ sessionId: rawId, configId: 'effort', value: targetEffort })
        .then(() => {
          record.appliedEffort = targetEffort;
        })
        .catch(() => {});
    }
    if (record.fastMode) {
      await client
        .sessionSetConfigOption({
          sessionId: rawId,
          configId: 'fast',
          value: record.fastMode === 'off' ? 'off' : 'on',
        })
        .catch(() => {});
    }
  }

  resolveSessionModelSummary(record: Record<string, any>) {
    let modelId = record.model || this.discoveredModels[0]?.wireModel || this.discoveredModels[0]?.id || 'default';
    if (
      modelId === 'default' &&
      (!record._feishuModelSelectedAt || (this._latestConfigMtimeMs || 0) > record._feishuModelSelectedAt)
    ) {
      if (record.liveModel && record.liveModel !== 'default') {
        const mappedLive = this.findCatalogModel(record.liveModel);
        modelId =
          mappedLive && mappedLive.id !== 'default'
            ? mappedLive.id
            : stripCursorModelVariant(record.liveModel) || record.liveModel;
      } else {
        const defaultEntry = this.discoveredModels.find((m) => m.id === 'default');
        if (defaultEntry?.description && !/默认模型/.test(defaultEntry.description)) {
          const mapped = this.findCatalogModel(defaultEntry.description);
          if (mapped && mapped.id !== 'default') {
            modelId = mapped.id;
          }
        }
      }
    }
    const parsedModel = parseClaudeCatalogModelId(modelId);
    const wireId = parsedModel.wireModel || modelId;
    const profileId = record.claudeProfile || parsedModel.profileId || this.defaultClaudeProfileId;
    const catalogId = claudeCatalogModelId(profileId, wireId, this.claudeProfiles.length > 1);
    const catalogModel = this.findCatalogModel(catalogId) || this.findCatalogModel(modelId);
    const shownId = this.claudeProfiles.length > 1 && catalogModel?.id ? catalogModel.id : modelId;
    const provider = catalogModel?.profileId || profileId || catalogModel?.provider || 'anthropic';
    const rawLiveEffort = record.liveEffort ?? this.liveEffort;
    const concreteLiveEffort =
      rawLiveEffort && rawLiveEffort !== 'default' ? String(rawLiveEffort) : undefined;
    const reasoningEffort =
      record.reasoningEffort ||
      record.appliedEffort ||
      concreteLiveEffort ||
      catalogModel?.reasoning?.defaultEffort;
    const contextOption =
      record.contextOption ||
      extractCursorModelContext(record.model || record.liveModel) ||
      catalogModel?.context?.defaultContext;
    const contextWindow =
      (contextOption === '1m'
        ? 1_000_000
        : contextOption === '300k'
          ? 300_000
          : contextOption === '200k'
            ? 200_000
            : undefined) ??
      resolveKnownModelContextWindow(
        modelId,
        catalogModel?.contextWindow || record.contextSize,
        catalogModel?.context,
        contextOption,
      ) ??
      record.contextSize ??
      200_000;
    const selObj = {
      provider,
      model: shownId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextOption ? { contextOption } : {}),
      ...(record.fastMode === 'on' || record.fastMode === 'off' ? { fast: record.fastMode } : {}),
    };
    return { provider, modelId: shownId, reasoningEffort, contextOption, contextWindow, selObj };
  }

  async beforeObserve(record: any): Promise<void> {
    await this.refreshLocalModels(record.cwd).catch(() => {});
  }

  projectionOf(rec: any): any {
    const { external: _external, ...row } = super.projectionOf(rec);
    return row;
  }

  async applyMode(client: AcpClient, record: any): Promise<void> {
    const acpMode = effectiveClaudeAcpMode(record.mode, this.getConfig()?.approvalMode);
    await client.sessionSetConfigOption({ sessionId: record.adapterSessionId, configId: 'mode', value: acpMode });
  }

  async selectModel(sessionId, selection) {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    const model = typeof selection === 'string' ? selection : selection?.model;
    const requestedProfile = typeof selection === 'object' ? selection?.provider : undefined;
    const effort = typeof selection === 'object' ? selection?.reasoningEffort : undefined;
    const fast = typeof selection === 'object' ? selection?.fast : undefined;
    const contextOption = typeof selection === 'object' ? selection?.contextOption : undefined;
    const allowed = this.allowedModelValues();
    const modelValue =
      model && model !== 'auto'
        ? String(model)
        : contextOption && allowed.has(String(contextOption))
          ? String(contextOption)
          : '';
    const parsedSelection = parseClaudeCatalogModelId(modelValue);
    const profileFromProvider = this.profileEnvById.has(String(requestedProfile || ''))
      ? String(requestedProfile)
      : undefined;
    const profileId =
      parsedSelection.profileId || profileFromProvider || record.claudeProfile || this.defaultClaudeProfileId || undefined;
    const wireModel = modelValue
      ? this.resolveProfileWireModel(profileId, parsedSelection.wireModel || modelValue)
      : '';
    const wireAllowed =
      !wireModel ||
      allowed.size === 0 ||
      allowed.has(modelValue) ||
      allowed.has(wireModel) ||
      allowed.has(claudeCatalogModelId(profileId, wireModel, this.claudeProfiles.length > 1));
    if (modelValue && modelValue !== 'default' && !wireAllowed) {
      this.log?.info?.('ignored Claude model outside adapter configOptions', { model: modelValue });
    } else if (wireModel) {
      const previousProfile = record.claudeProfile || this.defaultClaudeProfileId;
      const profileChanged = Boolean(profileId && previousProfile && profileId !== previousProfile && record.acpReady);
      record.claudeProfile = profileId;
      record.pendingModel = wireModel;
      record.model = wireModel;
      record._feishuModelSelectedAt = Date.now();
      const embeddedCtx = extractCursorModelContext(wireModel);
      if (embeddedCtx && !contextOption) {
        record.contextOption = embeddedCtx;
      }
      if (profileChanged) {
        record.needsAdapterRespawn = true;
        record.acpReady = false;
        record.adapterSessionId = undefined;
      }
    }
    if (effort) record.reasoningEffort = String(effort);
    if (fast != null) record.fastMode = fast === false || fast === 'off' ? 'off' : 'on';
    if (contextOption && !allowed.has(String(contextOption))) {
      record.contextOption = String(contextOption).toLowerCase();
    } else if (contextOption && /^(?:1m|200k|256k|272k|300k|500k)$/i.test(String(contextOption))) {
      record.contextOption = String(contextOption).toLowerCase();
    }
    // Remember the explicit pick as the default for the next conversation or group. A model choice
    // is per session, but the configuration it names is the user's preference.
    if (record.model) {
      this.rememberPreferredSelection({
        profileId: record.claudeProfile || this.defaultClaudeProfileId,
        provider: record.claudeProfile || this.defaultClaudeProfileId,
        model: record.model,
        ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
        ...(record.contextOption ? { contextOption: record.contextOption } : {}),
        ...(record.fastMode === 'on' || record.fastMode === 'off' ? { fast: record.fastMode } : {}),
      });
    }
    const { contextWindow, selObj } = this.resolveSessionModelSummary(record);
    record.contextSize = contextWindow;
    if (record.acpReady) {
      const slot = this.clients.get(sessionId);
      if (slot?.client) void this.applyLiveConfig(slot.client, record).catch(() => {});
    }
    await this.persist();
    return {
      selected: selObj,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      contextOption: record.contextOption,
      fast: record.fastMode,
    };
  }

  async syncApprovalMode() {
    for (const [sid, slot] of this.clients.entries()) {
      const record = this.sessions.get(sid);
      if (!record || !record.acpReady || !record.adapterSessionId || slot.client?.disposed) continue;
      if (normalizeClaudeMode(record.mode) === 'plan') continue;
      const acpMode = effectiveClaudeAcpMode('agent', this.getConfig()?.approvalMode);
      void slot.client
        .sessionSetConfigOption({ sessionId: record.adapterSessionId, configId: 'mode', value: acpMode })
        .catch(() => {});
    }
  }

  /** The remembered pick, unless its profile or model no longer exists. */
  usablePreferredSelection() {
    const pref = this.preferredSelection;
    if (!pref?.model) return undefined;
    // Before the local scan runs, the persisted catalog is the only evidence available; trust the
    // pick then rather than silently losing it on the first message after a restart.
    if (this.claudeProfiles.length === 0) return pref;
    if (pref.profileId && !this.claudeProfiles.some((profile) => profile.id === pref.profileId)) return undefined;
    if (this.discoveredModels.length > 0) {
      const catalogId = claudeCatalogModelId(pref.profileId, pref.model, this.claudeProfiles.length > 1);
      if (!this.findCatalogModel(catalogId)) return undefined;
    }
    return pref;
  }

  /** What a new Claude Code session runs on before the user picks a model. */
  defaultModelSelection() {
    const pref = this.usablePreferredSelection();
    if (pref) {
      return {
        provider: pref.profileId || 'anthropic',
        model: claudeCatalogModelId(pref.profileId, pref.model, this.claudeProfiles.length > 1),
        ...(pref.reasoningEffort ? { reasoningEffort: pref.reasoningEffort } : {}),
        ...(pref.contextOption ? { contextOption: pref.contextOption } : {}),
        ...(pref.fast ? { fast: pref.fast } : {}),
      };
    }
    const profile = this.claudeProfiles.find((item) => item.isDefault) ?? this.claudeProfiles[0];
    const model = profile?.models?.[0] ?? this.discoveredModels?.[0];
    return { provider: model?.profileId || profile?.id || 'anthropic', model: model?.id || 'default' };
  }

  /**
   * A new conversation starts on the configuration the user last picked, not on whichever profile
   * happens to be `settings.json`. Without this, every `/new`, new topic or new group fell back to
   * the default profile even though the picker had shown the user's own configuration.
   */
  createFields(request: any): Record<string, any> {
    const fields = super.createFields(request);
    if (fields.model) return fields;
    const pref = this.usablePreferredSelection();
    if (!pref) return fields;
    const profileId = pref.profileId || this.defaultClaudeProfileId || undefined;
    return {
      ...fields,
      ...(profileId ? { provider: profileId, claudeProfile: profileId } : {}),
      model: pref.model,
      pendingModel: pref.model,
      _feishuModelSelectedAt: Date.now(),
      ...(pref.reasoningEffort ? { reasoningEffort: pref.reasoningEffort } : {}),
      ...(pref.contextOption ? { contextOption: pref.contextOption } : {}),
      ...(pref.fast === 'on' || pref.fast === 'off' ? { fastMode: pref.fast } : {}),
    };
  }

  modeCatalog() {
    return CLAUDE_MODES;
  }

  async fetchModelCatalog() {
    await this.ensureLoaded();
    await this.refreshLocalModels().catch(() => {});
    const models =
      this.discoveredModels.length > 0
        ? this.discoveredModels
        : [
            enrichClaudeModel({
              id: 'default',
              name: 'Default (默认模型)',
              provider: 'anthropic',
              description: '连接后以适配器与本地配置为准',
            }),
          ];
    const groupsByProvider = new Map<string, { id: string; name: string; models: any[] }>();
    const providerNames: Record<string, string> = {
      anthropic: 'Claude',
      openai: 'GPT',
      moonshot: 'Kimi',
      deepseek: 'DeepSeek',
      google: 'Gemini',
      zhipu: 'GLM',
      qwen: '千问',
    };
    const profileOrder = this.claudeProfiles.map((profile) => profile.id);
    const orderedModels = [...models].sort((a, b) => {
      const ai = profileOrder.indexOf(a.profileId);
      const bi = profileOrder.indexOf(b.profileId);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
    for (const model of orderedModels) {
      const profile = this.claudeProfiles.find((item) => item.id === model.profileId);
      const prov = profile ? profile.id : String(model.provider || 'anthropic');
      let group = groupsByProvider.get(prov);
      if (!group) {
        group = {
          id: prov,
          name: profile?.label || providerNames[prov] || (prov.charAt(0).toUpperCase() + prov.slice(1)),
          models: [],
        };
        groupsByProvider.set(prov, group);
      }
      group.models.push(model);
    }
    const defaultProfile = this.claudeProfiles.find((profile) => profile.isDefault);
    const defaultEntry =
      (defaultProfile && orderedModels.find((model) => model.profileId === defaultProfile.id)) || orderedModels[0];
    return {
      groups: [...groupsByProvider.values()],
      default: {
        provider: defaultEntry?.profileId || defaultEntry?.provider || 'anthropic',
        model: defaultEntry?.id || 'default',
        ...(defaultEntry?.reasoning?.defaultEffort
          ? { reasoningEffort: defaultEntry.reasoning.defaultEffort }
          : {}),
        ...(defaultEntry?.context?.defaultContext
          ? { contextOption: defaultEntry.context.defaultContext }
          : {}),
      },
      failures: [],
    };
  }

  /**
   * @param {string} sessionId
   * @param {{ steps?: number, targetTurnIndex?: number }} [options]
   */
  async rewindSession(sessionId, { steps = 1, targetTurnIndex }: any = {}) {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record?.adapterSessionId) {
      return { rewound: false, reason: '这个 Claude 会话还没有可回退的适配器记录。' };
    }
    if (this.activeTurns.has(sessionId)) this.abort(sessionId);
    const turns = Array.isArray(record.turnAnchors) ? record.turnAnchors.length : 0;
    const keep =
      typeof targetTurnIndex === 'number' && targetTurnIndex >= 0
        ? targetTurnIndex
        : Math.max(0, turns - Math.max(1, Number(steps) || 1));
    let messageId = record.turnAnchors?.[keep - 1];
    if (!messageId && record.transcriptPath) {
      messageId = assistantAnchorBeforeTurn(record.transcriptPath, keep);
    }
    if (!messageId) {
      return {
        rewound: false,
        sessionId,
        reason: 'Claude Code 这一版不能按指定轮次安全回退（已保留本机 JSONL，没有截断）。',
      };
    }
    try {
      const { client } = await this.ensureAdapterSession(record);
      const forked = await client.sessionFork({
        sessionId: record.adapterSessionId,
        cwd: record.cwd,
        _meta: {
          jetbrains: {
            air: {
              fork: { version: 1, messageId },
            },
          },
        },
      });
      const nextRaw = String(forked?.sessionId || '').trim();
      if (!nextRaw) {
        return { rewound: false, sessionId, reason: '适配器没有返回分叉后的会话。' };
      }
      await client.sessionClose({ sessionId: record.adapterSessionId }).catch(() => {});
      const nextId = `${CLAUDE_PREFIX}${nextRaw}`;
      const next = {
        ...record,
        sessionId: nextId,
        adapterSessionId: nextRaw,
        external: false,
        acpReady: true,
        acpBootId: client.bootId,
        updatedAt: Date.now(),
        turnAnchors: (record.turnAnchors || []).slice(0, keep),
        messageCount: keep,
      };
      this.sessions.set(nextId, next);
      this.rawToPublicId.set(nextRaw, nextId);
      const slot = this.clients.get(sessionId);
      if (slot) {
        this.clients.delete(sessionId);
        this.clients.set(nextId, slot);
      }
      record.archived = true;
      await this.persist();
      return { rewound: true, sessionId: nextId };
    } catch (error) {
      return {
        rewound: false,
        sessionId,
        reason: `回退失败，本机 JSONL 未改动：${String(error?.message ?? error)}`,
      };
    }
  }
}

/** Whether a `usage_update` is the result of a cycle Claude Code started on its own. */
function isAutonomousResult(update: any): boolean {
  const origin = update?._meta?.['_claude/origin'];
  return Boolean(origin && typeof origin === 'object' && AUTONOMOUS_ORIGINS.has(String(origin.kind ?? '')));
}
