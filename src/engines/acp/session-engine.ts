/**
 * Shared base for ACP engines that run one adapter subprocess per live session
 * (`src/engines/acp/session-engine.ts`).
 *
 * Claude Code, Codex and Kiro speak the same protocol and present the same surface to the hub: a local
 * `<prefix><uuid>` session record, a lazily spawned `AcpClient` per session, a serialized turn chain with
 * a steerable queue, and `session/update` frames rendered into the Feishu stream and session events.
 * This class owns all of that. An engine subclass supplies only what genuinely differs:
 *
 * - **Launch.** `buildClient()` spawns the adapter; `launchBlocker()` / `formatSetup()` explain a broken
 *   install without spawning.
 * - **Adapter session.** `ensureAdapterSession()` decides between `session/new`, `load` and `resume`.
 * - **Catalog and config.** `ingestConfigOptions()`, `applyLiveConfig()`, `selectModel()`,
 *   `resolveSessionModelSummary()`, `fetchModelCatalog()`, `normalizeMode()`.
 * - **Local history.** `scanHistory()` reads the engine's own transcript store.
 * - **Optional hooks.** `beforeSessionUpdate()`, `isChildUpdate()`, the turn hooks, and the
 *   `compactSession()` / `rewindSession()` strategies.
 *
 * Fields an engine adds to `active` or `record` are opaque to this class.
 *
 * @module src/engines/acp/session-engine
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { instanceToken, writeAtomically } from '../../shared/atomic-write.js';
import { isIntermediateReplyProse } from '../../shared/prose.js';
import { isPlaceholderTitle, sanitizeModelSessionTitle, waitForModelSessionTitle } from '../../shared/session-title.js';
import { resolveDefaultWorkspacePath, resolveStateDir } from '../../shared/store.js';
import { formatEngineError, historyResumeError, isEngineAuthError } from '../diagnostics.js';
import { AcpClient } from './client.js';
import { askInSideSession, canFork, recentExchangesText, SIDE_QUESTION_TIMEOUT_MS, type SideAnswer } from '../shared/side-question.js';
import { FEISHU_SYSTEM_PROMPT, isSlashCommandText, promptBlocksOf, promptTextOf, withHint } from './prompt.js';
import { extractAcpToolProgress, extractAcpToolResult, normalizeAcpToolCall } from './tool-normalizer.js';
import { persistableRecord } from '../shared/bg-tasks.js';

const IDLE_MS = 15 * 60 * 1000;
export const BUSY_WINDOW_MS = 2 * 60 * 1000;
export const HISTORY_RESCAN_MS = 60 * 1000;
const EVENT_LOG_LIMIT = 40;
const SHELL_TOOLS = /^(bash|run_terminal_cmd|terminal|shell|exec|exec_command)$/;
const WRITE_TOOLS = /^(edit|write|delete|multi_edit|notebook_edit|apply_patch)$/;
const BOUNDARY_TOOLS = new Set(['ask_user_question', 'exit_plan_mode', 'create_plan']);
/** Finished plan steps a session remembers, so an engine that resends its whole task store stays bounded. */
const SETTLED_PLAN_STEPS_CAP = 500;
export type SteerOutcome = 'joined' | 'started' | 'declined' | 'unconfirmed' | 'interrupted';
const STEER_STATUS = Object.freeze({
  joined: 'steered',
  started: 'steer-started',
  unconfirmed: 'steer-unconfirmed',
});

/**
 * Whether a steer reply means the message reached the running turn.
 *
 * Claude Code and Codex answer `{outcome:'injected'}`, Kiro `{queued:true}`, and older adapters
 * acknowledged success with `{}`.
 */
export function steerLanded(result: any): boolean {
  const outcome = String(result?.outcome ?? '').trim();
  if (outcome) return outcome === 'injected' || outcome === 'steered' || outcome === 'queued';
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  if (result.queued === false || result.steered === false) return false;
  return result.queued === true || result.steered === true || Object.keys(result).length === 0;
}

/**
 * The slash commands an engine advertises in `available_commands_update`, normalised.
 *
 * Kept per session because the list depends on the working directory (project commands and skills)
 * and changes mid-session when the engine discovers more.
 */
export function advertisedCommandsOf(update: any): Array<{ name: string; description: string; hint?: string }> {
  const list = Array.isArray(update?.availableCommands) ? update.availableCommands : [];
  const out: Array<{ name: string; description: string; hint?: string }> = [];
  for (const command of list) {
    const name = String(command?.name ?? '').trim().replace(/^\//, '');
    if (!name) continue;
    const hint = typeof command?.input?.hint === 'string' ? command.input.hint.trim() : '';
    out.push({
      name,
      description: String(command?.description ?? '').replace(/\s+/g, ' ').trim(),
      ...(hint ? { hint } : {}),
    });
  }
  return out;
}

/** Static identity every subclass declares. */
export interface SessionEngineSpec {
  id: string;
  /** Public session id prefix, e.g. `claude:`. */
  prefix: string;
  /** Name in user-facing Chinese copy, e.g. `Claude`. */
  label: string;
  /** Session state file under the gateway state dir, e.g. `claude-sessions.json`. */
  stateFile: string;
  /** Plan files directory under the gateway state dir. */
  plansDir: string;
  /** Config key bounding live adapters, e.g. `claudeMaxLiveSessions`. */
  maxLiveConfigKey: string;
  /** Context window assumed until the adapter reports one. */
  defaultContextSize: number;
  /** Mode a new or imported record starts in. */
  defaultMode: string;
  /** The imported history stores the original project directory used to resume a session. */
  refreshImportedCwd?: boolean;
  /** `turn/end` failure status; Kiro historically reports `failed`. */
  errorStatus?: 'error' | 'failed';
}

export abstract class AcpSessionEngine {
  [key: string]: any;

  /** Engine identity. A getter (not a field) so the base constructor can read it. */
  get spec(): SessionEngineSpec {
    throw new Error('AcpSessionEngine subclass must define spec');
  }

  /** Spawn (but do not boot) the adapter for one session and register it in `clients`. */
  abstract buildClient(publicId: string, cwd: string, ...rest: any[]): AcpClient;

  /** Probe status when the engine cannot launch, else undefined. */
  abstract launchBlocker(sessionId?: string): any;

  /** Human-readable setup instructions for a launch blocker. */
  abstract formatSetup(status: any): string;

  /** Rows `{ sessionId, cwd, title, titleSource?, updatedAt, externalBusy, path }` from local history. */
  abstract scanHistory(now: number): any[];

  /** Engines whose history scan is exhaustive can drop imported sessions whose transcript vanished. */
  protected get prunesVanishedHistory(): boolean {
    return false;
  }

  constructor(options: any = {}) {
    const {
      log,
      getConfig,
      emitStream,
      emitSessionEvent,
      requestApproval,
      requestQuestion,
      resolveWorkspacePath,
      beginWorkspaceTurn,
      captureWorkspaceChanges,
      onAuthStatus,
      env = process.env,
      spawnImpl = spawn,
      historyRoot,
      probe,
    } = options;
    this.id = this.spec.id;
    this.probeImpl = probe;
    this.log = log;
    this.getConfig = getConfig;
    this.emitStream = emitStream;
    this.emitSessionEvent = emitSessionEvent;
    this.requestApproval = requestApproval;
    this.requestQuestion = requestQuestion;
    this.resolveWorkspacePath = resolveWorkspacePath;
    this.beginWorkspaceTurn = beginWorkspaceTurn;
    this.captureWorkspaceChanges = captureWorkspaceChanges;
    this.onAuthStatus = onAuthStatus;
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.historyRoot = historyRoot;

    const { dir } = resolveStateDir(env);
    this.stateDir = dir;
    this.file = join(dir, this.spec.stateFile);
    this.token = instanceToken();
    this.sessions = new Map<string, any>();
    this.rawToPublicId = new Map<string, string>();
    this.clients = new Map<string, any>();
    this.activeTurns = new Map<string, any>();
    this.turnChains = new Map<string, Promise<any>>();
    this.queuedTurns = new Map<string, Set<any>>();
    this.pendingDirectSteers = new Map<string, Set<AbortController>>();
    this.knownToolCalls = new Map<string, any>();
    this.discoveredModels = [];
    this.discoveredEfforts = [];
    this.preferredSelection = undefined;
    this.loaded = false;
    this.loadPromise = null;
    this.saveChain = Promise.resolve();
    this.seqCounter = 1;
    this.historyScannedAt = 0;
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle().catch(() => {});
    }, 60_000);
    this.sweepTimer.unref?.();
  }

  // ---------------------------------------------------------------------------------------------
  // Overridable defaults
  // ---------------------------------------------------------------------------------------------

  normalizeMode(mode?: unknown): string {
    return String(mode ?? '').trim() || this.spec.defaultMode;
  }

  /** Key into `knownToolCalls`. Kiro scopes call ids by session because its ids repeat across sessions. */
  toolKey(_publicId: string, callId: string): string {
    return callId;
  }

  /** Extra fields to persist next to the sessions (catalog caches). */
  persistedState(): Record<string, any> {
    return {
      models: this.discoveredModels,
      efforts: this.discoveredEfforts,
      ...(this.preferredSelection ? { preferredSelection: this.preferredSelection } : {}),
    };
  }

  /** Restore what `persistedState()` wrote. */
  restoreState(raw: any): void {
    if (Array.isArray(raw?.efforts)) this.discoveredEfforts = raw.efforts;
    if (Array.isArray(raw?.models)) this.discoveredModels = raw.models;
    if (raw?.preferredSelection && typeof raw.preferredSelection === 'object') {
      this.preferredSelection = raw.preferredSelection;
    }
  }

  /**
   * The last model a user picked explicitly, remembered across sessions and restarts.
   *
   * **A model choice is per session**, but the *default for the next session* is a preference: the
   * user who switched to their own configuration should not have to switch again every time they
   * start a conversation or open a new group. Engines override how a selection is applied; this
   * only carries the choice.
   */
  preferredSelection?: Record<string, any>;

  /** Remember an explicit user pick as the default for new sessions. */
  rememberPreferredSelection(selection: Record<string, any> | undefined): void {
    if (!selection || typeof selection !== 'object') return;
    const model = typeof selection.model === 'string' ? selection.model.trim() : '';
    if (!model) return;
    this.preferredSelection = {
      ...(selection.profileId ? { profileId: String(selection.profileId) } : {}),
      ...(selection.provider ? { provider: String(selection.provider) } : {}),
      model,
      ...(selection.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
      ...(selection.contextOption ? { contextOption: String(selection.contextOption) } : {}),
      ...(selection.fast === 'on' || selection.fast === 'off' ? { fast: selection.fast } : {}),
    };
  }

  /** Runs once after the state file is read. */
  async afterLoad(): Promise<void> {}

  /** JSON spacing of the state file. */
  get stateIndent(): number | undefined {
    return undefined;
  }

  /** Fields every new or imported record starts with, on top of the common ones. */
  recordDefaults(): Record<string, any> {
    return {};
  }

  /** Copy the adapter's live config (models, efforts, ...) out of a `session/new|load` result or update. */
  ingestConfigOptions(_options: any, _record?: any): void {}

  /** Push the record's mode, model and effort into the live adapter session. */
  async applyLiveConfig(_client: AcpClient, _record: any, ..._rest: any[]): Promise<void> {}

  resolveSessionModelSummary(record: Record<string, any> = {}): {
    provider: string;
    modelId: string;
    reasoningEffort?: string;
    contextOption?: string;
    contextWindow: number;
    selObj: Record<string, any>;
  } {
    const modelId = record.model || this.discoveredModels[0]?.id || 'default';
    const catalogModel = this.findCatalogModel(modelId);
    const provider = catalogModel?.provider || this.spec.id;
    const reasoningEffort = record.reasoningEffort || catalogModel?.reasoning?.defaultEffort;
    const contextWindow = record.contextSize || catalogModel?.contextWindow || this.spec.defaultContextSize;
    const selObj = { provider, model: modelId, ...(reasoningEffort ? { reasoningEffort } : {}) };
    return { provider, modelId, reasoningEffort, contextWindow, selObj };
  }

  findCatalogModel(modelId?: string): any {
    if (!modelId) return this.discoveredModels[0];
    const raw = String(modelId).trim().toLowerCase();
    return (
      this.discoveredModels.find((model) => String(model.id).toLowerCase() === raw) ??
      this.discoveredModels.find((model) => String(model.name ?? '').toLowerCase() === raw)
    );
  }

  modelCatalog(): any[] {
    return this.discoveredModels;
  }

  /** `session/update` kinds an engine handles before the shared dispatcher; return true when consumed. */
  beforeSessionUpdate(_publicId: string, _record: any, _kind: string, _update: any): boolean {
    return false;
  }

  /** Whether an update belongs to a nested subagent and must not reach the top-level stream. */
  isChildUpdate(_update: any): string {
    return '';
  }

  /** Text of an `agent_*_chunk` update. */
  chunkText(update: any): string {
    return update?.content?.text ?? '';
  }

  /** Whether `session/update` replays history (`session/load`), so it must not raise events. */
  isHistoryReplay(record: any, _update: any): boolean {
    return Boolean(record?.loadingHistory);
  }

  /** Turn fields an engine needs on `active` beyond the common ones. */
  extraTurnState(): Record<string, any> {
    return {};
  }

  /**
   * Engine checks before a prompt is admitted (login, busy terminal). Return a `speakNotice` result to
   * answer without running a turn.
   */
  async admitPrompt(request: any, record: any, _text: string, onPromptTurn?: (queued?: boolean) => void): Promise<any> {
    const blocker = this.launchBlocker(request.sessionId);
    if (blocker) return this.speakNotice(record, this.formatSetup(blocker), onPromptTurn);
    if (record.external && !record.touched && this.transcriptBusy(record)) {
      return this.speakNotice(
        record,
        `这个 ${this.spec.label} 会话两分钟内仍有本机写入，终端可能正在占用它。请先在终端结束该会话，或稍后再从飞书接力。`,
        onPromptTurn,
      );
    }
    return undefined;
  }

  /** The prompt text actually sent, e.g. after plan-approval rewriting. Runs before the turn is queued. */
  async preparePromptText(_request: any, _record: any, rawText: string, _active: any): Promise<string> {
    return rawText;
  }

  /**
   * The turn's final answer: prose kept before boundary tools, then the last step. Falls back to all
   * streamed text when that is empty.
   */
  assembleAnswer(active: any): string {
    const preservedParts = Array.isArray(active.preservedSegments)
      ? active.preservedSegments.map((s: any) => String(s ?? '').trim()).filter(Boolean)
      : [];
    const tailStepText = String(active.hadToolCalls ? active.stepText : active.fullText).trim();
    return [...preservedParts, ...(tailStepText ? [tailStepText] : [])].join('\n\n').trim() || active.fullText.trim();
  }

  /**
   * Wait for the model session title after the answer and workspace changes are out, instead of
   * before the answer. Kiro sends its answer first; Claude and Codex hold it so the title lands with it.
   */
  get titleWaitAfterAnswer(): boolean {
    return false;
  }

  /** Called just before `session/prompt`, with the adapter session ready. */
  async beforePromptSend(_record: any, _active: any, _adapter: any): Promise<void> {}

  /** Called when `session/prompt` resolves, before the answer is assembled. */
  async afterPromptResult(_record: any, _active: any, _result: any, _sessionObj: any): Promise<void> {}
  /** A turn that ended without a prompt result (it threw, or was aborted before answering). */
  afterPromptFailed(_record: any, _active: any): void {}

  /** Called with the final answer before `assistant/message`, e.g. to synthesize a plan. */
  async afterAnswer(_record: any, _active: any, _finalAnswer: string, _sessionObj: any): Promise<void> {}

  /** Called once per turn, success or failure, after `activeTurns` is cleared. */
  onTurnSettled(_sessionId: string, _active: any): void {}

  /**
   * Extra facts on a completed turn's `turn/end`. The Claude driver reports background tasks still
   * running (`bgRunning`), which tells the reply card that the work is not over yet.
   */
  turnEndExtras(_record: any): Record<string, any> {
    return {};
  }

  /**
   * Whether the engine's `plan` update carries the session's whole task store rather than this
   * turn's plan. Qoder does: after every `TaskCreate`/`TaskUpdate` it sends every task the session
   * ever made (`#53 …`), finished ones included, so the card's step count grew turn after turn.
   */
  carriesSettledPlan(): boolean {
    return false;
  }

  /** Remember the steps this turn's last plan finished, so the next turn's plan leaves them out. */
  settlePlanSteps(record: any, active: any): void {
    if (!record || !this.carriesSettledPlan() || !Array.isArray(active?.lastPlan)) return;
    const settled = new Set<string>(Array.isArray(record.settledPlanSteps) ? record.settledPlanSteps : []);
    for (const todo of active.lastPlan) {
      if (todo?.status === 'completed' && todo.content) settled.add(todo.content);
    }
    record.settledPlanSteps = [...settled].slice(-SETTLED_PLAN_STEPS_CAP);
  }

  /** Map a turn failure to the message shown to the user. */
  async describeTurnError(error: any, record: any, _request: any): Promise<string> {
    return formatEngineError(error, { engine: this.spec.id, model: record.model || record.liveModel });
  }

  /** Whether `captureWorkspaceChanges` should run a full scan for this turn. */
  hadWriteOrShellCalls(active: any, touchedFiles: string[]): boolean {
    return touchedFiles.length > 0 || Boolean(active.hadShellCalls);
  }

  /**
   * How `prompt()` returns: on admission, with `{ accepted, turnId, done }`, where `done` settles with
   * the finished turn.
   *
   * **Admission, not completion, for every engine.** Claude, Codex and Qoder used to resolve with the
   * finished turn, and the Feishu inbound path holds a per-chat chain across `prompt()`. A message sent
   * while a turn was running therefore got no card, no CoT and no queue entry until that turn ended:
   * one on 2026-11-16 waited six minutes in silence. Kiro, Cursor and DSH already returned on
   * admission; the queued-turn path they use is the one these engines now take too.
   */
  get resolvesOnAdmission(): boolean {
    return true;
  }

  /** Whether the adapter session can take the Feishu hint as a `systemPrompt`. */
  supportsSystemPrompt(client: AcpClient): boolean {
    return Boolean(
      client?.agentCapabilities?.sessionCapabilities?.systemPrompt || client?.agentCapabilities?.session?.systemPrompt,
    );
  }

  /** `systemPrompt` argument for `session/new|load|resume`, recording that the hint is already delivered. */
  systemPromptArg(client: AcpClient, record: any): Record<string, any> {
    if (!this.supportsSystemPrompt(client)) return {};
    record.feishuHintSent = true;
    return { systemPrompt: FEISHU_SYSTEM_PROMPT };
  }

  // ---------------------------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------------------------

  isProcessAlive(): boolean {
    for (const entry of this.clients.values()) {
      if (entry.client?.isAlive?.()) return true;
    }
    return false;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = JSON.parse(await readFile(this.file, 'utf8'));
        this.restoreState(raw);
        if (raw && typeof raw.sessions === 'object') {
          for (const [id, record] of Object.entries(raw.sessions as Record<string, any>)) {
            if (!id?.startsWith?.(this.spec.prefix) || !record || typeof record !== 'object') continue;
            record.acpReady = false;
            record.loadingHistory = false;
            // Background tasks died with the adapter that ran them; an older build wrote the
            // registry as `{}` (a JSON'd Map), and that object broke every lookup after a restart.
            delete record.bgTasks;
            if (typeof record.title === 'string' && !record.pinned) {
              const cleaned = sanitizeModelSessionTitle(record.title);
              if (cleaned) record.title = cleaned;
              else if (isPlaceholderTitle(record.title)) record.title = undefined;
            }
            this.sessions.set(id, record);
            if (record.adapterSessionId) this.rawToPublicId.set(record.adapterSessionId, id);
          }
        }
      } catch {
        // Fresh install.
      }
      await this.afterLoad();
      this.loaded = true;
    })();
    return this.loadPromise;
  }

  async persist(): Promise<void> {
    const snapshot = {
      ...this.persistedState(),
      sessions: Object.fromEntries(
        [...this.sessions]
          .filter(([, rec]: any) => !rec.external || rec.touched || rec.pinned)
          .map(([id, rec]: any) => [id, persistableRecord(rec)]),
      ),
    };
    this.saveChain = this.saveChain
      .catch(() => {})
      .then(async () => {
        await mkdir(this.stateDir, { recursive: true }).catch(() => {});
        await writeAtomically(this.file, `${JSON.stringify(snapshot, null, this.stateIndent)}\n`, this.token);
      });
    return this.saveChain;
  }

  async warmup(): Promise<void> {
    await this.ensureLoaded();
  }

  /**
   * Spawn the adapter and open the session for a message that is about to arrive.
   *
   * A cold session pays process spawn, `initialize`, `session/load` and the live-config writes on the
   * prompt's critical path — ~0.6 s on Claude (`sdk-initialize` in its own log, up to 5.6 s), more on a
   * slow disk. The Feishu bridge calls this the moment a message for a bound session is admitted, so
   * that cost overlaps the attachment downloads and session checks instead of following them.
   * `ensureAdapterSession` is idempotent for a ready session and `ensureReady` single-flights the boot,
   * so a prompt arriving mid-warm simply joins it. Never throws; a failure here is the prompt's to report.
   */
  prewarmSession(sessionId: string): void {
    if (!sessionId || this.activeTurns.has(sessionId) || this.turnChains.has(sessionId)) return;
    const pending = (this.prewarming ??= new Map<string, Promise<void>>());
    if (pending.has(sessionId)) return;
    const work = (async () => {
      await this.ensureLoaded();
      const record = this.sessions.get(sessionId);
      if (!record || record.archived || this.launchBlocker(sessionId)) return;
      if (record.acpReady && this.liveClient(sessionId)) return;
      await this.ensureAdapterSession(record);
    })()
      .catch((error) => {
        this.log?.debug?.(`${this.spec.label} prewarm failed`, { sessionId, error: String(error?.message ?? error) });
      })
      .finally(() => pending.delete(sessionId));
    pending.set(sessionId, work);
  }

  newRecord(fields: Record<string, any>): Record<string, any> {
    const now = Date.now();
    return {
      mode: this.spec.defaultMode,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      archived: false,
      contextUsedTokens: 0,
      contextSize: this.spec.defaultContextSize,
      events: [],
      acpReady: false,
      ...this.recordDefaults(),
      ...fields,
    };
  }

  /** Merge local transcripts into `sessions`. Explicit picker refreshes bypass the scan interval. */
  importHistory(refresh = false): void {
    const now = Date.now();
    if (!refresh && this.historyScannedAt && now - this.historyScannedAt < HISTORY_RESCAN_MS) return;
    this.historyScannedAt = now;
    let rows: any[] = [];
    try {
      rows = this.scanHistory(now);
    } catch {
      return;
    }
    // Sessions the user deleted (or the engine archived away) must stop being offered: loading a
    // vanished transcript fails. Only untouched imports are pruned; a session this gateway ever
    // prompted, renamed or archived is its own record. An unreadable root prunes nothing.
    if (this.prunesVanishedHistory && (this.historyRoot ? existsSync(this.historyRoot) : rows.length > 0)) {
      const seen = new Set(rows.map((row) => row.sessionId));
      for (const [id, rec] of [...this.sessions]) {
        if (rec?.external && !rec.touched && !rec.pinned && rec.adapterSessionId && !seen.has(rec.adapterSessionId)) {
          this.sessions.delete(id);
          this.rawToPublicId.delete(rec.adapterSessionId);
        }
      }
    }
    const byAdapterId = new Map<string, any>();
    for (const rec of this.sessions.values()) {
      if (rec?.adapterSessionId) byAdapterId.set(rec.adapterSessionId, rec);
    }
    for (const row of rows) {
      const publicId = `${this.spec.prefix}${row.sessionId}`;
      const existing = this.sessions.get(publicId) ?? byAdapterId.get(row.sessionId);
      if (existing) {
        // A session the gateway touched can still be continued in a terminal; its transcript mtime
        // keeps it ordered by real activity.
        existing.updatedAt = Math.max(existing.updatedAt || 0, row.updatedAt || 0);
        const canUpdateCwd = this.spec.refreshImportedCwd && existing.external &&
          (!existing.touched || (row.path && row.path === existing.transcriptPath)) &&
          !this.activeTurns.has(existing.sessionId) && !this.liveClient(existing.sessionId);
        if (row.cwd && (!existing.cwd || canUpdateCwd)) existing.cwd = row.cwd;
        if (existing.external && !existing.touched) {
          existing.externalBusy = row.externalBusy;
          if (row.path) existing.transcriptPath = row.path;
        }
        if (
          row.title &&
          !isPlaceholderTitle(row.title) &&
          !existing.pinned &&
          (isPlaceholderTitle(existing.title) || (row.titleSource === 'model' && existing.title !== row.title))
        ) {
          existing.title = row.title;
          existing.titleSource = row.titleSource || 'model';
        }
        continue;
      }
      this.sessions.set(
        publicId,
        this.newRecord({
          sessionId: publicId,
          adapterSessionId: row.sessionId,
          external: true,
          externalBusy: row.externalBusy,
          transcriptPath: row.path,
          cwd: row.cwd,
          title: row.title,
          ...(row.titleSource ? { titleSource: row.titleSource } : {}),
          createdAt: row.updatedAt,
          updatedAt: row.updatedAt,
          messageCount: row.title ? 1 : 0,
        }),
      );
      this.rawToPublicId.set(row.sessionId, publicId);
    }
  }

  resolvePublicId(rawId?: string, fallbackPublicId?: string): string | undefined {
    if (rawId) {
      if (String(rawId).startsWith(this.spec.prefix)) return rawId;
      const mapped = this.rawToPublicId.get(rawId);
      if (mapped) return mapped;
    }
    return fallbackPublicId;
  }

  async resolveCwd(request: any = {}, record?: any): Promise<string> {
    if (request.cwd) return request.cwd;
    if (record?.cwd) return record.cwd;
    if (request.workspaceId && this.resolveWorkspacePath) {
      const resolved = await this.resolveWorkspacePath(request.workspaceId).catch(() => undefined);
      if (resolved) return resolved;
    }
    return this.defaultCwd();
  }

  defaultCwd(): string {
    return resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env });
  }

  /** Busy when the external transcript was written within `BUSY_WINDOW_MS`. */
  transcriptBusy(record: any): boolean {
    if (!record?.transcriptPath || !existsSync(record.transcriptPath)) return Boolean(record?.externalBusy);
    try {
      return Date.now() - statSync(record.transcriptPath).mtimeMs < BUSY_WINDOW_MS;
    } catch {
      return false;
    }
  }

  /** The live adapter for a session, if one is running. */
  liveClient(sessionId: string): AcpClient | undefined {
    const slot = this.clients.get(sessionId);
    return slot?.client && !slot.client.disposed ? slot.client : undefined;
  }

  // Client topology. The defaults run one adapter per session; an engine sharing one adapter
  // process across sessions overrides these four (and `closeLive` / `sweepIdle`).

  /** The adapter for `record`, spawning it if needed. */
  acquireClient(record: any, cwd: string): AcpClient {
    const client = this.liveClient(record.sessionId) ?? this.buildClient(record.sessionId, cwd, record);
    this.touchClient(record.sessionId);
    return client;
  }

  /** The adapter currently serving `sessionId`, without spawning. */
  clientFor(sessionId: string): AcpClient | undefined {
    return this.clients.get(sessionId)?.client;
  }

  /** Mark the session's adapter as used, for idle sweeping. */
  touchClient(sessionId: string): void {
    const slot = this.clients.get(sessionId);
    if (slot) slot.lastUsed = Date.now();
  }

  /** The adapter-side session id for `record`. */
  adapterIdOf(record: any): string | undefined {
    return record?.adapterSessionId;
  }

  async create(request: any = {}): Promise<{ sessionId: string }> {
    await this.ensureLoaded();
    const cwd = await this.resolveCwd(request);
    const rawResume = String(request.resumeSessionId || request.adapterSessionId || '').trim();
    const adapterId = rawResume.startsWith(this.spec.prefix) ? rawResume.slice(this.spec.prefix.length) : rawResume;
    const sessionId = `${this.spec.prefix}${adapterId || randomUUID()}`;
    const existing = this.sessions.get(sessionId);
    if (existing && !existing.archived) return { sessionId };
    const record = this.newRecord({
      sessionId,
      adapterSessionId: adapterId || undefined,
      external: Boolean(adapterId),
      cwd,
      workspaceId: request.workspaceId,
      title: request.title,
      ...this.createFields(request),
    });
    this.sessions.set(sessionId, record);
    if (adapterId) this.rawToPublicId.set(adapterId, sessionId);
    await this.persist();
    void this.sweepIdle().catch(() => {});
    return { sessionId };
  }

  /** Per-engine fields of a created record: model and mode defaults. */
  createFields(request: any): Record<string, any> {
    return {
      model: request.model || undefined,
      mode: this.normalizeMode(request.mode || request.agentPreset),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Adapter callbacks
  // ---------------------------------------------------------------------------------------------

  /** Wires `AcpClient` callbacks. `fallbackPublicId` covers adapters that omit `sessionId` on callbacks. */
  clientCallbacks(publicId: string) {
    return {
      onSessionUpdate: (params: any) => this.handleUpdate(params, publicId),
      onNotification: (method: string, params: any) => this.handleNotification(method, params, publicId),
      onPermissionRequest: (params: any) => this.handlePermission(params, publicId),
      onQuestionRequest: (params: any) => this.handleQuestion(params, publicId),
      onCreatePlan: (params: any) => this.handlePlan(params, publicId),
    };
  }

  handleNotification(method: string, params: any, _fallbackPublicId?: string): void {
    if (method === '_auth/status_update' && params && typeof params === 'object') {
      try {
        this.onAuthStatus?.(params);
      } catch {
        // Detector refresh is best-effort.
      }
    }
  }

  /** Normalize the permission decision the adapter receives. */
  mapPermissionDecision(decision: any): any {
    return decision || 'denied';
  }

  async handlePermission(params: any, fallbackPublicId?: string): Promise<any> {
    const publicId = this.resolvePublicId(params?.sessionId, fallbackPublicId);
    if (!publicId) return 'denied';
    if (typeof this.requestApproval !== 'function') return 'denied';
    const normalized = normalizeAcpToolCall(params?.toolCall ?? {});
    const key = this.toolKey(publicId, normalized.callId);
    const prev = this.knownToolCalls.get(key);
    const name =
      normalized.name && normalized.name !== 'tool'
        ? normalized.name
        : prev?.name && prev.name !== 'tool'
          ? prev.name
          : normalized.name;
    const args = { ...(prev?.args ?? {}), ...normalized.args };
    const record = this.sessions.get(publicId);
    if (!prev || Object.keys(args).length > Object.keys(prev.args ?? {}).length) {
      this.knownToolCalls.set(key, { name, args, sessionId: publicId });
      this.emitEvent(publicId, record, 'tool/call', { callId: normalized.callId, name, arguments: args });
    }
    const active = this.activeTurns.get(publicId);
    const decision = await this.requestApproval({
      agent: { id: publicId },
      sessionId: publicId,
      toolName: name,
      callId: normalized.callId,
      args,
      reason: params?.toolCall?.title || `${this.spec.label} 请求执行 ${name}`,
      signal: active?.abortController?.signal,
    });
    return this.mapPermissionDecision(decision);
  }

  /** Extra fields passed to `requestQuestion`. */
  questionExtras(_params: any, _record: any): Record<string, any> {
    return {};
  }

  /** Inspect a question answer, e.g. to leave plan mode when a plan is approved. */
  onQuestionAnswered(_params: any, _record: any, _active: any, _answer: any): void {}

  async handleQuestion(params: any, fallbackPublicId?: string): Promise<any> {
    const publicId = this.resolvePublicId(params?.sessionId, fallbackPublicId);
    if (!publicId || typeof this.requestQuestion !== 'function') return { answers: [], cancelled: true };
    const active = this.activeTurns.get(publicId);
    const record = this.sessions.get(publicId);
    const callId = String(params?.toolCallId ?? `${this.spec.id}_q_${Date.now()}`);
    const key = this.toolKey(publicId, callId);
    const questions = Array.isArray(params?.questions) ? params.questions : [];
    const synthesized = !this.knownToolCalls.has(key);
    if (active) {
      active.hadToolCalls = true;
      this.preserveStepText(active, true);
    }
    if (synthesized) {
      this.knownToolCalls.set(key, { name: 'ask_user_question', args: { questions }, sessionId: publicId });
      this.emitEvent(publicId, record, 'tool/call', { callId, name: 'ask_user_question', arguments: { questions } });
    }
    let failed = false;
    try {
      const answer = await this.requestQuestion({
        ...params,
        id: callId,
        requestId: callId,
        agent: { id: publicId },
        sessionId: publicId,
        toolCallId: callId,
        questions,
        ...this.questionExtras(params, record),
        signal: active?.abortController?.signal,
      });
      this.onQuestionAnswered(params, record, active, answer);
      return answer;
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      if (synthesized) {
        this.knownToolCalls.delete(key);
        this.emitEvent(publicId, record, 'tool/result', {
          callId,
          name: 'ask_user_question',
          error: failed,
          message: { toolCallId: callId, content: [] },
        });
      }
    }
  }

  /** Called with the plan artifact after `create_plan` / `ExitPlanMode` writes it. */
  onPlanCreated(_publicId: string, _record: any, _artifact: any): void {}

  async handlePlan(params: any, fallbackPublicId?: string): Promise<any> {
    const publicId = this.resolvePublicId(params?.sessionId, fallbackPublicId);
    const record = publicId ? this.sessions.get(publicId) : undefined;
    const plan = String(params?.planPayload?.plan || '').trim();
    if (!publicId || !plan) return {};
    const name = String(params?.planPayload?.name || '执行计划').trim() || '执行计划';
    const file = await this.writePlanFile(publicId, name, plan);
    const artifact = {
      name,
      fileName: basename(file),
      filePath: file,
      markdown: plan,
      todos: Array.isArray(params?.planPayload?.todos) ? params.planPayload.todos : [],
    };
    if (record) record.planFile = file;
    this.onPlanCreated(publicId, record, artifact);
    this.emitEvent(publicId, record, 'plan/created', { name, fileName: artifact.fileName, filePath: file });
    return {};
  }

  /** Plans live under the gateway state dir, never in the user's repository. */
  async writePlanFile(publicId: string, name: string, content: string): Promise<string> {
    const dir = join(this.stateDir, this.spec.plansDir);
    await mkdir(dir, { recursive: true }).catch(() => {});
    const slug = name.replace(/[^\w\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'plan';
    const prefixLen = this.spec.prefix.length;
    const shortId = publicId.slice(prefixLen, prefixLen + 8);
    const file = join(dir, `${slug}-${shortId}.plan.md`);
    await writeFile(file, content.endsWith('\n') ? content : `${content}\n`, 'utf8').catch(() => {});
    return file;
  }

  // ---------------------------------------------------------------------------------------------
  // session/update
  // ---------------------------------------------------------------------------------------------

  emitEvent(publicId: string, record: any, type: string, data: any, seq?: number) {
    this.emitSessionEvent?.(
      { id: publicId, cwd: record?.cwd || process.cwd() },
      { type, seq: seq ?? this.seqCounter++, data },
    );
  }

  emitChunk(publicId: string, active: any, chunk: any) {
    this.emitStream?.({
      agent: { id: publicId },
      frame: { type: 'chunk', attemptId: active.attemptId, turn: 1, step: active.step, chunk },
    });
  }

  /** Start a new stream step, e.g. after a tool result or an injected steer. */
  advanceStep(publicId: string, active: any, clearText = true) {
    active.step += 1;
    if (clearText) active.stepText = '';
    active.attemptId = `${this.spec.id}-attempt-${Date.now()}-${active.step}`;
    this.emitStream?.({
      agent: { id: publicId },
      frame: { type: 'start', attemptId: active.attemptId, turn: 1, step: active.step },
    });
  }

  /**
   * Keep pre-tool prose that belongs in the final answer, then clear the step buffer. Before a
   * question or plan everything is kept; before other tools only substantial deliverable prose.
   */
  preserveStepText(active: any, keepAll: boolean) {
    const preText = String(active.stepText ?? '').trim();
    if (preText && (keepAll || isIntermediateReplyProse(preText))) {
      active.preservedSegments = Array.isArray(active.preservedSegments) ? active.preservedSegments : [];
      if (active.preservedSegments.at(-1) !== preText) active.preservedSegments.push(preText);
    }
    active.stepText = '';
  }

  /** Adopt an engine title unless the user pinned one or it only echoes the first prompt. */
  adoptModelTitle(publicId: string, record: any, rawTitle: unknown, replay: boolean) {
    const nextTitle = sanitizeModelSessionTitle(rawTitle);
    if (!nextTitle || record.pinned) return;
    const promptHead = record._firstPromptHead ? String(record._firstPromptHead) : '';
    const isPromptEcho = Boolean(
      promptHead && (nextTitle === promptHead || promptHead.startsWith(nextTitle.replace(/…$/u, ''))),
    );
    const canAdopt = isPlaceholderTitle(record.title) || (!isPromptEcho && record.titleSource === 'fallback');
    if (!canAdopt) return;
    const changed = record.title !== nextTitle;
    record.title = nextTitle;
    record.titleSource = isPromptEcho ? 'fallback' : 'model';
    if (changed && !replay) {
      this.emitEvent(publicId, record, 'session/title', { title: nextTitle, source: record.titleSource });
      void this.persist().catch(() => {});
    }
  }

  /** Report a context compaction the adapter did on its own. */
  emitCompactionPrune(publicId: string, record: any, preTokens: number, postTokens: number, ratio = 0.5) {
    if (record && postTokens > 0) record.contextUsedTokens = postTokens;
    const saved =
      preTokens > postTokens && postTokens > 0
        ? preTokens - postTokens
        : Math.max(4096, Math.floor((preTokens || 16_384) * ratio));
    if (this.activeTurns.has(publicId)) {
      this.emitEvent(publicId, record, 'compaction/prune', { shadowedTokenCount: saved });
    }
  }

  handleUpdate(params: any, fallbackPublicId?: string): void {
    const update = params?.update;
    const publicId = this.resolvePublicId(params?.sessionId, fallbackPublicId);
    if (!publicId || !update || typeof update !== 'object') return;
    const record = this.sessions.get(publicId);
    const kind = update.sessionUpdate;
    if (this.beforeSessionUpdate(publicId, record, kind, update)) return;

    if (kind === 'usage_update' && record) {
      const used = Number(update.used ?? update.inputTokens ?? update.totalTokens);
      const size = Number(update.size ?? update.contextSize ?? update.contextWindow);
      if (Number.isFinite(used) && used >= 0) {
        record.contextUsedTokens = used;
        record.contextMeasured = true;
      }
      if (Number.isFinite(size) && size > 0) record.contextSize = size;
      return;
    }
    if (kind === 'config_option_update') {
      this.ingestConfigOptions(update.configOptions || update.options || [update], record);
      return;
    }
    if (kind === 'current_mode_update') {
      const nextMode = String(update.currentModeId ?? update.mode ?? '').trim();
      if (record && nextMode) record.mode = this.normalizeMode(nextMode);
      return;
    }
    if (kind === 'session_info_update' && record) {
      this.adoptModelTitle(publicId, record, update.title, this.isHistoryReplay(record, update));
      return;
    }
    if (kind === 'available_commands_update') {
      if (record) record.engineCommands = advertisedCommandsOf(update);
      return;
    }
    if (record?.compacting || this.isHistoryReplay(record, update)) return;

    const active = this.activeTurns.get(publicId);
    if (!active || active.aborted) return;
    const sessionObj = { id: publicId, cwd: record?.cwd || process.cwd() };
    const parentToolUseId = this.isChildUpdate(update);

    if (kind === 'agent_thought_chunk' || kind === 'agent_message_chunk') {
      const text = this.chunkText(update);
      if (!text) return;
      if (parentToolUseId) {
        this.emitEvent(publicId, record, 'tool/progress', { callId: parentToolUseId, name: 'subagent', delta: text });
        return;
      }
      if (kind === 'agent_thought_chunk') {
        this.emitChunk(publicId, active, { type: 'reasoning-delta', text });
        return;
      }
      active.fullText += text;
      active.stepText = (active.stepText ?? '') + text;
      this.emitChunk(publicId, active, { type: 'text-delta', text });
      return;
    }
    if (kind === 'plan') {
      const entries = Array.isArray(update.entries) ? update.entries : Array.isArray(update.steps) ? update.steps : null;
      if (!entries) return;
      let todos = entries.map((entry: any) => ({
        content: String(entry?.content ?? entry?.description ?? entry?.title ?? entry?.text ?? ''),
        status: String(entry?.status ?? 'pending').toLowerCase(),
      }));
      if (this.carriesSettledPlan()) {
        // The plan is the session's whole task store, so steps a previous turn finished come back
        // every time. Keep this turn's work: anything new, and anything still open.
        active.lastPlan = todos;
        const settled = new Set<string>(Array.isArray(record?.settledPlanSteps) ? record.settledPlanSteps : []);
        todos = todos.filter((todo: any) => !(todo.status === 'completed' && settled.has(todo.content)));
        if (todos.length === 0) return;
      }
      this.emitTodos(publicId, record, todos, `plan_${Date.now()}`);
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'tool_call_chunk') {
      this.emitTool(publicId, sessionObj, active, update, kind !== 'tool_call');
    }
  }

  /** Render a todo list as a completed `todo_write` call. */
  emitTodos(publicId: string, record: any, todos: any[], callId: string) {
    this.emitEvent(publicId, record, 'tool/call', { callId, name: 'todo_write', arguments: { todos } });
    this.emitEvent(publicId, record, 'tool/result', {
      callId,
      name: 'todo_write',
      error: false,
      message: { toolCallId: callId, content: [] },
    });
  }

  /** Whether a tool update is terminal. */
  isTerminalTool(update: any): boolean {
    const status = String(update?.status ?? '').toLowerCase();
    return status === 'completed' || status === 'failed' || status === 'error';
  }

  /** Called when a tool call reaches a terminal status. */
  onToolTerminal(_publicId: string, _callId: string, _active: any): void {}

  /**
   * Last chance to enrich a tool update before it is normalized and emitted. The default is the
   * update unchanged; the Claude driver uses it to rebuild the result text of a Read/Grep call
   * that the AIR adapter stripped (its viewed-files rendering sends only `locations`).
   */
  enrichToolUpdate(_publicId: string, update: any, _prev: any): any {
    return update;
  }

  /** Name to show for a tool update given what was seen before. */
  toolName(normalized: any, prev: any): string {
    return normalized.name && normalized.name !== 'tool' ? normalized.name : prev?.name || normalized.name;
  }

  emitTool(publicId: string, sessionObj: any, active: any, update: any, _isUpdate = false): void {
    const callId0 = String(update.toolCallId ?? update.id ?? '');
    update = this.enrichToolUpdate(publicId, update, this.knownToolCalls.get(this.toolKey(publicId, callId0)));
    const normalized = normalizeAcpToolCall(update);
    const callId = String(update.toolCallId ?? update.id ?? normalized.callId);
    const terminal = this.isTerminalTool(update);
    const key = this.toolKey(publicId, callId);
    const prev = this.knownToolCalls.get(key);
    const name = this.toolName(normalized, prev);
    const args = { ...(prev?.args ?? {}), ...normalized.args };
    const lowerName = String(name).toLowerCase();
    const isChildTool = Boolean(prev?.isChildTool || this.isChildUpdate(update));
    if (SHELL_TOOLS.test(lowerName)) active.hadShellCalls = true;
    if (active.touchedFiles && WRITE_TOOLS.test(lowerName)) {
      const filePath = String(
        args.path ?? args.file_path ?? args.filePath ?? args.target_file ?? args.notebook_path ?? '',
      ).trim();
      if (filePath) active.touchedFiles.add(filePath);
    }
    const changed = !prev || name !== prev.name || JSON.stringify(args) !== JSON.stringify(prev.args ?? {});
    this.knownToolCalls.set(key, {
      name,
      args,
      sessionId: publicId,
      isChildTool,
      emittedStreamBlock: Boolean(prev?.emittedStreamBlock || !terminal),
    });
    if (!isChildTool && (!prev || !prev.emittedStreamBlock)) {
      active.hadToolCalls = true;
      if (BOUNDARY_TOOLS.has(lowerName)) this.preserveStepText(active, true);
      else if (lowerName !== 'todo_write') this.preserveStepText(active, false);
      this.emitChunk(publicId, active, { type: 'block-end', block: { type: 'tool-call', id: callId, name } });
    }
    if (changed) {
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/call',
        seq: this.seqCounter++,
        data: { callId, name, arguments: args },
      });
    }
    if (!terminal) {
      const progress = extractAcpToolProgress(update);
      if (progress) {
        this.emitSessionEvent?.(sessionObj, {
          type: 'tool/progress',
          seq: this.seqCounter++,
          data: { callId, name, ...progress },
        });
        return;
      }
      // Claude's SDK sends periodic `tool_progress` heartbeats while a long tool runs; the adapter
      // renders them as a contentless `in_progress` update whose only payload is the elapsed clock
      // (`_meta.claudeCode.toolResponse.elapsedTimeSeconds`). Without this branch the beat produced
      // no session event at all, so a 10-minute bash on Claude showed a CoT row that never moved.
      const elapsedSeconds = Number(update?._meta?.claudeCode?.toolResponse?.elapsedTimeSeconds);
      if (Number.isFinite(elapsedSeconds) && elapsedSeconds > 0) {
        this.emitSessionEvent?.(sessionObj, {
          type: 'tool/progress',
          seq: this.seqCounter++,
          data: { callId, name, elapsedSeconds },
        });
      }
      return;
    }
    const { text, isError } = extractAcpToolResult(update);
    this.knownToolCalls.delete(key);
    this.onToolTerminal(publicId, callId, active);
    this.emitSessionEvent?.(sessionObj, {
      type: 'tool/result',
      seq: this.seqCounter++,
      data: {
        callId,
        name,
        error: isError,
        message: { toolCallId: callId, content: text ? [{ type: 'text', text }] : [] },
      },
    });
    if (!isChildTool) this.advanceStep(publicId, active, lowerName !== 'todo_write');
  }

  // ---------------------------------------------------------------------------------------------
  // Turns
  // ---------------------------------------------------------------------------------------------

  /**
   * Open the adapter session for a record. The default handles the common shape: boot the client,
   * `session/load` (falling back to `session/resume`) when the record has an adapter id, else
   * `session/new`, then ingest config and apply the live config.
   */
  async ensureAdapterSession(record: any): Promise<{ client: AcpClient; rawId: string; [key: string]: any }> {
    const blocker = this.launchBlocker(record.sessionId);
    if (blocker) {
      throw Object.assign(new Error(this.formatSetup(blocker)), { code: `${this.spec.id}_unavailable` });
    }
    const cwd = record.cwd || this.defaultCwd();
    record.cwd = cwd;
    await this.beforeAdapterLaunch(record, cwd);
    const client = this.acquireClient(record, cwd);
    await client.ensureReady();
    if (
      record.acpReady &&
      record.adapterSessionId &&
      record.acpBootId === client.bootId &&
      this.isAdapterSessionCurrent(record)
    ) {
      return { client, rawId: record.adapterSessionId };
    }
    record.loadingHistory = true;
    try {
      const { created, resumed } = await this.openAdapterSession(client, record, cwd).catch((error) => {
        if (record.external && !isEngineAuthError(error, this.spec.id)) throw historyResumeError(error);
        throw error;
      });
      const rawId = String(created?.sessionId || record.adapterSessionId || '').trim();
      if (!rawId) throw new Error(`${this.spec.label} ACP 没有返回会话 id`);
      record.adapterSessionId = rawId;
      record.acpReady = true;
      record.acpBootId = client.bootId;
      this.rawToPublicId.set(rawId, record.sessionId);
      this.ingestConfigOptions(created?.configOptions, record);
      if (!resumed) this.settleNewSessionDefaults(record);
      await this.applyLiveConfig(client, record);
      return { client, rawId };
    } finally {
      record.loadingHistory = false;
    }
  }

  /** Called once the launch check passed, before the adapter client is reused or spawned. */
  async beforeAdapterLaunch(_record: any, _cwd: string): Promise<void> {}

  /** False when the open adapter session must be reopened, e.g. after the local config changed. */
  isAdapterSessionCurrent(_record: any): boolean {
    return true;
  }

  /** `session/load|resume|new` for `ensureAdapterSession`. */
  async openAdapterSession(client: AcpClient, record: any, cwd: string): Promise<{ created: any; resumed: boolean }> {
    const extra = this.systemPromptArg(client, record);
    if (record.adapterSessionId) {
      try {
        const created = await client.sessionLoad({ sessionId: record.adapterSessionId, cwd, mcpServers: [], ...extra });
        if (created) return { created, resumed: true };
      } catch (error: any) {
        const message = String(error?.message ?? error);
        const missingMethod = error?.code === -32601 || /method not found|unknown method/i.test(message);
        if (missingMethod) {
          try {
            const created = await client.sessionResume({
              sessionId: record.adapterSessionId,
              cwd,
              mcpServers: [],
              ...extra,
            });
            if (created) return { created, resumed: true };
          } catch (resumeError) {
            if (record.external) throw resumeError;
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
    return { created: await client.sessionNew({ cwd, mcpServers: [], ...extra }), resumed: false };
  }

  /** Defaults a brand-new adapter session gets, e.g. not inheriting the most expensive effort. */
  settleNewSessionDefaults(_record: any): void {}

  async speakNotice(record: any, text: string, onPromptTurn?: (queued?: boolean) => void): Promise<any> {
    onPromptTurn?.(false);
    const sessionObj = { id: record.sessionId, cwd: record.cwd };
    const attemptId = `${this.spec.id}-notice-${Date.now()}`;
    this.emitSessionEvent?.(sessionObj, {
      type: 'turn/start',
      seq: this.seqCounter++,
      data: { turnId: attemptId, engine: this.spec.id },
    });
    this.emitStream?.({ agent: { id: record.sessionId }, frame: { type: 'start', attemptId, turn: 1, step: 1 } });
    this.emitStream?.({
      agent: { id: record.sessionId },
      frame: { type: 'chunk', attemptId, turn: 1, step: 1, chunk: { type: 'text-delta', text } },
    });
    this.emitSessionEvent?.(sessionObj, {
      type: 'turn/end',
      seq: this.seqCounter++,
      data: { reason: { kind: 'completed' } },
    });
    return { status: 'occupied', replyText: text };
  }

  /** Only an explicit refusal allows the caller to submit the same content as a prompt. */
  async trySteer(record: any, entry: any, _running: any): Promise<SteerOutcome> {
    const client = this.clientFor(record.sessionId);
    const rawId = this.adapterIdOf(record);
    if (!client?.isAlive?.() || !client.supportsSteering() || !rawId) return 'declined';
    const blocks = entry.blocks || [{ type: 'text', text: entry.text }];
    try {
      const result = await client.sessionSteer({ sessionId: rawId, prompt: blocks });
      this.touchClient(record.sessionId);
      if (steerLanded(result)) return 'joined';
      if (result?.outcome === 'startedNewTurn') return 'started';
      if (result?.outcome === 'promptRequired' || result?.outcome === 'failed'
        || result?.queued === false || result?.steered === false) return 'declined';
    } catch (error: any) {
      if ([-32600, -32601, -32602].includes(error?.code)) return 'declined';
      this.log?.warn?.(`${this.spec.label} steer delivery unconfirmed`, {
        sessionId: record.sessionId,
        error: String(error?.message ?? error),
      });
    }
    return 'unconfirmed';
  }

  /** The deployment switch for joining a running turn; on unless `autoSteer` is set to false. */
  autoSteerEnabled(): boolean {
    return this.getConfig?.()?.autoSteer !== false;
  }

  /** Whether this session's adapter can take a message into the running turn natively. */
  canNativeSteer(record: any): boolean {
    const client = this.clientFor(record?.sessionId);
    return Boolean(client?.isAlive?.() && client.supportsSteering());
  }

  /**
   * Queued-message interjection for engines without native steering: abort the running turn but keep
   * the queue, so `turnChains` runs the queued turn as soon as the abort settles.
   */
  interruptActiveForQueued(sessionId: string, record: any): SteerOutcome {
    const running = this.activeTurns.get(sessionId);
    if (!running || running.aborted || !record || record.compacting) return 'declined';
    running.aborted = true;
    running.preserveQueue = true;
    running.abortController?.abort();
    this.onAbort(sessionId, running);
    const client = this.clientFor(sessionId);
    const rawId = this.adapterIdOf(record);
    if (client && rawId) void client.sessionCancel({ sessionId: rawId });
    return 'interrupted';
  }

  /**
   * The adapter process and session id a side question runs against.
   *
   * A live adapter session is used as it is, a running turn included; a cold one is opened, which loads
   * the history the side question needs. Engines on one shared process (Cursor, DSH) only need the
   * process: they have no fork, so their side question is a fresh session, and `rawId` may be absent.
   */
  async sideQuestionClient(record: any): Promise<{ client: AcpClient; rawId?: string }> {
    const live = this.clientFor(record.sessionId);
    const liveId = this.adapterIdOf(record);
    if (live?.isAlive?.() && liveId && record.acpReady) return { client: live, rawId: liveId };
    return this.ensureAdapterSession(record);
  }

  /** The slash commands this session's engine has advertised, newest list wins. */
  engineCommands(sessionId: string): Array<{ name: string; description: string; hint?: string }> {
    const record = this.sessions.get(sessionId);
    return Array.isArray(record?.engineCommands) ? record.engineCommands : [];
  }

  /**
   * `/btw`: answer a question beside the conversation, without touching its turn or its history.
   *
   * The route is the best the adapter offers: Claude Code's own side question when the entry serves it,
   * a fork of the session when the adapter can fork (mid-turn included), otherwise a fresh session told
   * the last few exchanges. See `shared/side-question.ts`.
   */
  async sideQuestion(sessionId: string, question: string, signal?: AbortSignal): Promise<SideAnswer> {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) throw new Error(`${this.spec.label} 会话不存在：${sessionId}`);
    const { client, rawId } = await this.sideQuestionClient(record);
    this.touchClient(sessionId);

    if (this.spec.id === 'claude' && rawId) {
      try {
        const res: any = await client.request('_session/side_question', { sessionId: rawId, question }, SIDE_QUESTION_TIMEOUT_MS, signal);
        if (typeof res?.response === 'string' && res.response.trim()) return { answer: res.response.trim(), route: 'native' };
      } catch (error: any) {
        this.log?.debug?.('claude side question fell back to a fork', { error: String(error?.message ?? error) });
      }
    }
    const cwd = record.cwd || this.defaultCwd();
    if (rawId && canFork(client)) {
      const answer = await askInSideSession(client, {
        open: async () => (await client.sessionFork({ sessionId: rawId, cwd, mcpServers: [], signal }))?.sessionId,
        question,
        signal,
      });
      return { answer, route: 'fork' };
    }
    const answer = await askInSideSession(client, {
      open: async () => (await client.sessionNew({ cwd, mcpServers: [], signal }))?.sessionId,
      question,
      context: recentExchangesText(record.events),
      signal,
    });
    return { answer, route: 'fresh' };
  }

  /** Deliver a steer while the adapter has a prompt in flight. */
  async steerIntoRunning(sessionId: string, record: any, entry: any, auto = false): Promise<SteerOutcome> {
    if (!auto && !this.canNativeSteer(record)) return this.interruptActiveForQueued(sessionId, record);
    const running = this.activeTurns.get(sessionId);
    if (!running?.promptInFlight || running.aborted || !record || record.compacting) return 'declined';
    const outcome = await this.trySteer(record, entry, running);
    if (outcome === 'declined') return outcome;
    if (!auto) {
      entry.steerStatus = STEER_STATUS[outcome];
      const queued = this.queuedTurns.get(sessionId);
      queued?.delete(entry);
      if (queued?.size === 0) this.queuedTurns.delete(sessionId);
    }
    if (outcome !== 'unconfirmed') record.messageCount = (record.messageCount ?? 0) + 1;
    const sameTurn = outcome === 'joined' && this.activeTurns.get(sessionId) === running && running.promptInFlight && !running.aborted;
    if (sameTurn || !auto) {
      this.emitEvent(sessionId, record, 'agent/inbox/spliced', {
        ...(sameTurn ? { target: 'next-step' } : {}),
        ...(auto ? { auto: true } : { consumedInFlight: true }),
        inserted: [{ id: entry.id, content: entry.content }],
      });
    }
    return outcome;
  }

  async admitAutoSteer(sessionId: string, record: any, message: any) {
    const running = this.activeTurns.get(sessionId);
    if (!running?.promptInFlight || running.aborted || !this.autoSteerEnabled()) return;
    const cancellation = new AbortController();
    let pending = this.pendingDirectSteers.get(sessionId);
    if (!pending) this.pendingDirectSteers.set(sessionId, pending = new Set<AbortController>());
    pending.add(cancellation);
    try {
      const steering = await this.steerIntoRunning(sessionId, record, { ...message, id: message.id || randomUUID() }, true);
      if (steering === 'declined' && !cancellation.signal.aborted) return;
      const turnId = steering === 'started' ? undefined : running.turnId;
      const status = steering === 'declined' ? 'aborted' : STEER_STATUS[steering];
      const done = Promise.resolve({ turnId, status, replyText: '' });
      return { accepted: true, turnId, status, steered: steering === 'joined', steering, done };
    } finally {
      pending.delete(cancellation);
      if (pending.size === 0 && this.pendingDirectSteers.get(sessionId) === pending) {
        this.pendingDirectSteers.delete(sessionId);
      }
    }
  }

  cancelPendingSteers(sessionId: string): boolean {
    const pending = this.pendingDirectSteers.get(sessionId);
    if (!pending?.size) return false;
    for (const cancellation of pending) cancellation.abort();
    this.pendingDirectSteers.delete(sessionId);
    return true;
  }

  /** Called when a queued turn becomes active, before `turn/start`. */
  onTurnStart(_sessionId: string, _active: any): void {}

  /** Text options for `promptBlocksOf`. */
  promptBlockOptions(): { imageOnlyText?: string } {
    return {};
  }

  async prompt(request: any = {}, _signal?: AbortSignal, onPromptTurn?: (queued?: boolean) => void): Promise<any> {
    await this.ensureLoaded();
    const sessionId = String(request.sessionId || '');
    let record = this.sessions.get(sessionId);
    if (!record) {
      const created = await this.create({
        cwd: request.cwd,
        workspaceId: request.workspaceId,
        resumeSessionId: sessionId.startsWith(this.spec.prefix) ? sessionId.slice(this.spec.prefix.length) : undefined,
      });
      record = this.sessions.get(created.sessionId);
    }
    if (!record) throw new Error(`${this.spec.label} session not found: ${sessionId}`);
    const rawText = promptTextOf(request);
    const refused = await this.admitPrompt({ ...request, sessionId }, record, rawText, onPromptTurn);
    if (refused) return refused;
    record.externalBusy = false;
    record.touched = true;
    const cwd = await this.resolveCwd(request, record);
    record.cwd = cwd;
    record.updatedAt = Date.now();

    const turnState = this.extraTurnState();
    const effectiveText = await this.preparePromptText(request, record, rawText, turnState);
    const blocks = await promptBlocksOf(request, effectiveText, this.promptBlockOptions());
    const displayText = rawText.trim() || '请继续';
    const content = [{ type: 'text', text: displayText }];
    if (request.autoSteer === true) {
      const admitted = await this.admitAutoSteer(sessionId, record, { id: request.requestId, text: displayText, content, blocks });
      if (admitted) return admitted;
    }

    const turnId = `${this.spec.id}-turn-${Date.now()}`;
    const attemptId = `${this.spec.id}-attempt-${Date.now()}-1`;
    const abortController = new AbortController();
    const active: any = {
      turnId,
      step: 1,
      attemptId,
      fullText: '',
      stepText: '',
      aborted: false,
      abortController,
      hadToolCalls: false,
      hadShellCalls: false,
      touchedFiles: new Set<string>(),
      ...turnState,
    };
    const queuedEntry: any = {
      id: request.requestId || turnId,
      turnId,
      text: displayText,
      content,
      blocks,
      removed: false,
      updateText: (newText: string) => {
        const clean = String(newText ?? '').trim();
        if (!clean) return;
        queuedEntry.text = clean;
        queuedEntry.content = [{ type: 'text', text: clean }];
        queuedEntry.blocks = [{ type: 'text', text: clean }];
      },
      remove: () => {
        queuedEntry.removed = true;
        active.aborted = true;
        abortController.abort();
      },
      abort: () => {
        active.aborted = true;
        abortController.abort();
      },
    };
    const dequeueTurn = () => {
      const q = this.queuedTurns.get(sessionId);
      if (!q) return;
      q.delete(queuedEntry);
      if (q.size === 0) this.queuedTurns.delete(sessionId);
    };

    const sessionObj = { id: sessionId, cwd };
    const pushEvent = (event: any) => {
      record.events = Array.isArray(record.events) ? record.events : [];
      record.events.push(event);
      if (record.events.length > EVENT_LOG_LIMIT) record.events.splice(0, record.events.length - EVENT_LOG_LIMIT);
    };
    const endTurn = (reason: any) =>
      this.emitSessionEvent?.(sessionObj, {
        type: 'turn/end',
        seq: this.seqCounter++,
        data: { reason, ...(reason?.kind === 'completed' ? this.turnEndExtras(record) : {}) },
      });
    const startTurn = () => {
      dequeueTurn();
      record.messageCount = (record.messageCount ?? 0) + 1;
      pushEvent({ type: 'user/message', data: { content: queuedEntry.content } });
      void this.beginWorkspaceTurn?.(sessionId, cwd);
      this.onTurnStart(sessionId, active);
      this.activeTurns.set(sessionId, active);
      this.emitSessionEvent?.(sessionObj, {
        type: 'turn/start',
        seq: this.seqCounter++,
        data: { turnId, engine: this.spec.id },
      });
      this.emitStream?.({ agent: { id: sessionId }, frame: { type: 'start', attemptId, turn: 1, step: 1 } });
    };

    // An earlier turn may have ended or another message may have queued while the adapter replied.
    // An interrupted turn still owns the chain while its queue is non-empty, so a message that
    // arrives during the interruption transition joins that queue rather than running concurrently.
    const currentActive = this.activeTurns.get(sessionId);
    const prev =
      currentActive?.aborted && (this.queuedTurns.get(sessionId)?.size ?? 0) === 0
        ? undefined
        : this.turnChains.get(sessionId);
    onPromptTurn?.(Boolean(prev));
    if (!prev) {
      startTurn();
    } else {
      if (!this.queuedTurns.has(sessionId)) this.queuedTurns.set(sessionId, new Set<any>());
      this.queuedTurns.get(sessionId)!.add(queuedEntry);
      this.emitSessionEvent?.(sessionObj, {
        type: 'agent/inbox/spliced',
        seq: this.seqCounter++,
        data: { target: 'next-turn', inserted: [{ id: queuedEntry.id, content: queuedEntry.content }] },
      });
    }

    const run = async () => {
      if (prev) {
        if (queuedEntry.steering) await queuedEntry.steering;
        dequeueTurn();
        if (queuedEntry.removed || queuedEntry.steerStatus) {
          return { turnId, status: queuedEntry.steerStatus ?? 'removed', replyText: '' };
        }
        if (active.aborted) {
          endTurn({ kind: 'aborted' });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }
        startTurn();
      }
      if (active.aborted) {
        endTurn({ kind: 'aborted' });
        await this.persist();
        return { turnId, status: 'aborted', replyText: '' };
      }
      try {
        if (!record._firstPromptHead && queuedEntry.text) {
          record._firstPromptHead = sanitizeModelSessionTitle(queuedEntry.text) || queuedEntry.text.slice(0, 60);
        }
        await this.prewarming?.get(sessionId);
        const adapter = await this.ensureAdapterSession(record);
        await this.beforePromptSend(record, active, adapter);
        const isSlashCommand = isSlashCommandText(queuedEntry.text);
        // **A slash command is sent as typed.** The engine recognises it only when the first text block
        // starts with `/`, and the hint appended after it would become the command's arguments. The hint
        // waits for the session's first ordinary message instead.
        const promptBlocks = record.feishuHintSent || isSlashCommand ? queuedEntry.blocks : withHint(queuedEntry.blocks);
        if (!isSlashCommand) record.feishuHintSent = true;
        active.promptInFlight = true;
        const result = await adapter.client.sessionPrompt({
          sessionId: adapter.rawId,
          prompt: promptBlocks,
          signal: abortController.signal,
        });
        active.promptInFlight = false;
        await this.afterPromptResult(record, active, result, sessionObj);
        if (!this.titleWaitAfterAnswer) await waitForModelSessionTitle(record, queuedEntry.text, abortController.signal);
        const finalAnswer = this.assembleAnswer(active);
        await this.afterAnswer(record, active, finalAnswer, sessionObj);
        if (finalAnswer) {
          const message = { message: { content: [{ type: 'text', text: finalAnswer }] } };
          pushEvent({ type: 'assistant/message', data: message });
          this.emitSessionEvent?.(sessionObj, { type: 'assistant/message', seq: this.seqCounter++, data: message });
        }
        if (typeof this.captureWorkspaceChanges === 'function') {
          const changeSeq = this.seqCounter++;
          const touchedFiles = active.touchedFiles ? [...active.touchedFiles] : [];
          const summary = await this.captureWorkspaceChanges(sessionId, cwd, changeSeq, {
            touchedFiles,
            hadShellCalls: Boolean(active.hadShellCalls),
            hadWriteOrShellCalls: this.hadWriteOrShellCalls(active, touchedFiles),
          }).catch(() => undefined);
          if (summary && summary.total > 0) {
            this.emitSessionEvent?.(sessionObj, { type: 'workspace/changes', seq: changeSeq, data: { seq: changeSeq } });
          }
        }
        const kind = active.aborted || active.stopReason === 'cancelled' ? 'aborted' : 'completed';
        if (this.titleWaitAfterAnswer) await waitForModelSessionTitle(record, queuedEntry.text, abortController.signal);
        endTurn(kind === 'aborted' && active.preserveQueue ? { kind: 'aborted', preserveQueue: true } : { kind });
        await this.persist();
        return { turnId, status: kind, replyText: finalAnswer };
      } catch (error: any) {
        active.promptInFlight = false;
        this.afterPromptFailed(record, active);
        if (active.aborted) {
          if (this.activeTurns.get(sessionId) === active) {
            endTurn(active.preserveQueue ? { kind: 'aborted', preserveQueue: true } : { kind: 'aborted' });
          }
          await this.persist();
          return { turnId, status: 'aborted', replyText: active.fullText };
        }
        const message = await this.describeTurnError(error, record, request);
        if (active.fullText.trim()) {
          this.emitChunk(sessionId, active, { type: 'text-delta', text: '\n\n> _（生成中途中断，详见下方错误提示）_' });
        }
        endTurn({ kind: 'error', message, error: { message } });
        await this.persist();
        const status = this.spec.errorStatus ?? 'error';
        return status === 'failed' ? { turnId, status, error: message } : { turnId, status, replyText: message };
      } finally {
        if (this.activeTurns.get(sessionId) === active) this.activeTurns.delete(sessionId);
        this.settlePlanSteps(record, active);
        this.onTurnSettled(sessionId, active);
        if (record.recycleAfterTurn) {
          record.recycleAfterTurn = false;
          void this.closeLive(sessionId);
        }
        this.touchClient(sessionId);
      }
    };

    const chain = (prev ?? Promise.resolve()).catch(() => {}).then(run);
    const tracked = chain.finally(() => {
      if (this.turnChains.get(sessionId) === tracked) this.turnChains.delete(sessionId);
    });
    this.turnChains.set(sessionId, tracked);
    // Nobody is obliged to await `done` once admission returns, so its failure must not surface as an
    // unhandled rejection; `run` already reports every turn failure through `turn/end`.
    tracked.catch((error) => {
      this.log?.warn?.(`${this.spec.label} turn chain rejected`, { sessionId, error: String(error?.message ?? error) });
    });
    if (this.resolvesOnAdmission) return { accepted: true, turnId, done: tracked };
    return tracked;
  }

  abort(sessionId: string): boolean {
    const active = this.activeTurns.get(sessionId);
    const queued = this.queuedTurns.get(sessionId);
    const cancelledSteer = this.cancelPendingSteers(sessionId);
    const cancelled = Boolean(active || (queued && queued.size > 0) || cancelledSteer);
    if (active) {
      active.aborted = true;
      active.abortController?.abort();
    }
    if (queued) {
      for (const item of queued) item.abort();
      queued.clear();
      this.queuedTurns.delete(sessionId);
    }
    this.onAbort(sessionId, active);
    const record = this.sessions.get(sessionId);
    const client = this.clientFor(sessionId);
    const rawId = this.adapterIdOf(record);
    if (client && rawId) {
      void client.sessionCancel({ sessionId: rawId });
    }
    return cancelled;
  }

  onAbort(_sessionId: string, _active: any): void {}

  /**
   * Stop one background task of a session. The base returns `false` (no such capability); the
   * Claude driver forwards to the adapter's `_session/async_task/stop`. A `false` answer means
   * the task already ended or the engine cannot stop tasks — the caller shows the real state.
   */
  async stopBackgroundTask(_sessionId: string, _asyncTaskId: string): Promise<{ stopped: boolean }> {
    return { stopped: false };
  }

  queuedMessages(sessionId?: string): any[] {
    const q = sessionId ? this.queuedTurns.get(sessionId) : undefined;
    if (!q || q.size === 0) return [];
    const list: any[] = [];
    for (const entry of q) {
      if (entry.removed) continue;
      list.push({
        id: entry.id || entry.turnId,
        text: entry.text || '',
        content: entry.content || [{ type: 'text', text: entry.text || '' }],
      });
    }
    return list;
  }

  async updateQueue(request: Record<string, any> = {}): Promise<any> {
    const sessionId = request?.sessionId;
    const itemId = request?.itemId;
    const kind = typeof request?.action === 'object' ? request.action?.kind : request?.action;
    if (kind === 'abort' && sessionId) {
      this.abort(sessionId);
      return { prompts: [] };
    }
    const q = sessionId ? this.queuedTurns.get(sessionId) : undefined;
    const notFound = () =>
      Object.assign(new Error('排队消息不存在或已开始执行'), { code: 'session/queue-item-not-found' });
    if (!q || !itemId) throw notFound();
    let found: any;
    for (const entry of q) {
      if ((entry.id || entry.turnId) === itemId && !entry.removed) {
        found = entry;
        break;
      }
    }
    if (!found) throw notFound();
    const record = this.sessions.get(sessionId);
    const newText = String(request?.action?.text ?? request?.text ?? '').trim();
    if (found.steering && (kind !== 'steer' || (newText && newText !== found.text))) {
      throw Object.assign(new Error('正在确认插话是否送达'), { code: 'session/steer-pending' });
    }
    if (kind === 'remove') {
      found.remove?.();
      q.delete(found);
      if (q.size === 0) this.queuedTurns.delete(sessionId);
    } else if (kind === 'steer') {
      if (!found.steering) {
        if (newText) found.updateText?.(newText);
        // Reserve this entry before the wire request. A second click or dequeue shares the result.
        found.steering = Promise.resolve()
          .then(() => this.steerIntoRunning(sessionId, record, found))
          .finally(() => { found.steering = undefined; });
      }
      const steering = await found.steering;
      return { prompts: this.queuedMessages(sessionId), steering };
    } else if (kind === 'edit') {
      if (newText) found.updateText?.(newText);
    }
    return { prompts: this.queuedMessages(sessionId) };
  }

  // ---------------------------------------------------------------------------------------------
  // Read models
  // ---------------------------------------------------------------------------------------------

  /** Title shown in lists: the record title, flagged when a terminal may still own the session. */
  displayTitle(rec: any, title = rec.title): string | undefined {
    return rec.externalBusy ? `${title || `${this.spec.label} 会话`}（可能被终端占用）` : title;
  }

  /** Placeholder user turns so a resumed external session shows its real turn count. */
  syntheticUserEvents(record: any, rawEvents: any[]): any[] {
    const loggedUsers = rawEvents.filter((e: any) => e?.type === 'user/message').length;
    const missingUsers = Math.max(0, (record.messageCount ?? 0) - loggedUsers);
    return Array.from({ length: missingUsers }, () => ({
      type: 'user/message',
      data: { content: [{ type: 'text', text: '' }] },
    }));
  }

  /** Runs at the top of `observeSession`, e.g. to rescan local model config. */
  async beforeObserve(_record: any): Promise<void> {}

  async observeSession(sessionId: string, _options?: any): Promise<any> {
    await this.ensureLoaded();
    let record = this.sessions.get(sessionId);
    if (!record) {
      this.importHistory();
      record = this.sessions.get(sessionId);
    }
    if (!record) {
      throw Object.assign(new Error(`${this.spec.label} session not found: ${sessionId}`), { code: 'NOT_FOUND' });
    }
    await this.beforeObserve(record);
    const usedTokens = record.contextUsedTokens || 0;
    const { provider, modelId, reasoningEffort, contextOption, contextWindow, selObj } =
      this.resolveSessionModelSummary(record);
    const rawEvents = Array.isArray(record.events) ? record.events : [];
    const agentPreset = this.normalizeMode(record.mode);
    return {
      header: {
        cwd: record.cwd,
        createdAt: new Date(record.createdAt || Date.now()).toISOString(),
        updatedAt: new Date(record.updatedAt || Date.now()).toISOString(),
        title: record.title,
      },
      projections: {
        values: {
          agentPreset,
          contextPressure: { projectedTokens: usedTokens, pressureTokens: usedTokens, contextWindow },
          modelSelection: { next: selObj, lastUsed: selObj },
        },
      },
      values: { agentPreset, modelSelection: { next: selObj, lastUsed: selObj } },
      events: [
        ...this.syntheticUserEvents(record, rawEvents),
        ...rawEvents,
        {
          type: 'request/context',
          data: {
            provider,
            model: modelId,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(contextOption ? { contextOption } : {}),
            inputTokens: usedTokens,
            contextWindow,
          },
        },
      ],
      [Symbol.dispose]() {},
    };
  }

  async inspect(sessionId: string): Promise<any> {
    const observed = await this.observeSession(sessionId);
    const record = this.sessions.get(sessionId);
    const { provider, modelId, reasoningEffort, contextOption, contextWindow } = this.resolveSessionModelSummary(record);
    return {
      ...observed,
      session: record,
      state: {
        title: record?.title,
        activeTurnId: this.activeTurns.get(sessionId)?.turnId,
        model: {
          providerId: provider,
          modelId,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(contextOption ? { contextOption } : {}),
        },
        presetId: this.normalizeMode(record?.mode),
      },
      contextUsage: { inputTokens: record?.contextUsedTokens || 0, contextWindow },
      events: observed.events ?? [],
    };
  }

  /** One row of the session list. */
  projectionOf(rec: any): any {
    const { provider, modelId } = this.resolveSessionModelSummary(rec);
    return {
      sessionId: rec.sessionId,
      title: this.displayTitle(rec),
      cwd: rec.cwd,
      updatedAt: new Date(rec.updatedAt || Date.now()).toISOString(),
      createdAt: new Date(rec.createdAt || rec.updatedAt || Date.now()).toISOString(),
      messageCount: rec.messageCount ?? 0,
      activeTurnId: this.activeTurns.get(rec.sessionId)?.turnId,
      model: modelId,
      provider,
      engine: this.spec.id,
      totalTokens: rec.contextUsedTokens || 0,
      archived: false,
      external: Boolean(rec.external && !rec.touched),
    };
  }

  async projections({ refreshHistory = false }: { refreshHistory?: boolean } = {}): Promise<any[]> {
    await this.ensureLoaded();
    this.importHistory(refreshHistory);
    return [...this.sessions.values()].filter((rec) => !rec.archived).map((rec) => this.projectionOf(rec));
  }

  async rename(sessionId: string, title: string): Promise<void> {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.title = String(title || '').trim() || record.title;
    record.updatedAt = Date.now();
    record.pinned = true;
    await this.persist();
    this.emitEvent(sessionId, record, 'session/title', { title: record.title, source: 'manual' });
  }

  async archive(sessionId: string, _options?: any): Promise<void> {
    await this.ensureLoaded();
    this.abort(sessionId);
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.archived = true;
    record.pinned = true;
    record.updatedAt = Date.now();
    await this.closeLive(sessionId);
    await this.persist();
  }

  async unarchive(sessionId: string): Promise<void> {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.archived = false;
    record.updatedAt = Date.now();
    await this.persist();
  }

  async readTitleSnapshots(sessionIds: string[] = []): Promise<any[]> {
    await this.ensureLoaded();
    const stale = sessionIds.some((id) => {
      const r = this.sessions.get(id);
      return !r || (!r.pinned && (isPlaceholderTitle(r.title) || r.titleSource === 'fallback'));
    });
    if (stale) this.importHistory();
    return sessionIds
      .map((id) => this.sessions.get(id))
      .filter(Boolean)
      .map((rec: any) => {
        const cleanTitle = rec.pinned ? rec.title : sanitizeModelSessionTitle(rec.title) || undefined;
        const title = this.displayTitle(rec, cleanTitle);
        return {
          sessionId: rec.sessionId,
          title,
          cwd: rec.cwd,
          status: 'fulfilled' as const,
          value: { session: { id: rec.sessionId }, title: { title } },
        };
      });
  }

  async selectMode(sessionId: string, modeId: string): Promise<any> {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.mode = this.normalizeMode(modeId);
    record.updatedAt = Date.now();
    record._feishuModeSelectedAt = record.updatedAt;
    const client = this.clientFor(sessionId);
    if (record.acpReady && this.adapterIdOf(record) && client && !client.disposed) {
      await this.applyMode(client, record).catch(() => {});
    }
    await this.persist();
    return { applied: true, mode: record.mode };
  }

  /** Push the record's mode into the adapter. */
  async applyMode(client: AcpClient, record: any): Promise<void> {
    await client.sessionSetConfigOption({ sessionId: this.adapterIdOf(record), configId: 'mode', value: record.mode });
  }

  sessionTotals(sessionId: string): any {
    const record = this.sessions.get(sessionId);
    if (!record) return undefined;
    if (!record.contextMeasured && !(record.contextUsedTokens > 0)) return undefined;
    const { contextWindow } = this.resolveSessionModelSummary(record);
    return { contextTokens: record.contextUsedTokens || 0, contextWindow };
  }

  // ---------------------------------------------------------------------------------------------
  // Compaction and rewind
  // ---------------------------------------------------------------------------------------------

  /** Send the compaction request. The default sends `/compact` as a prompt. */
  async runCompaction(adapter: any, signal?: AbortSignal): Promise<void> {
    await adapter.client.sessionPrompt(
      { sessionId: adapter.rawId, prompt: [{ type: 'text', text: '/compact' }], signal },
      180_000,
    );
  }

  /**
   * Whether a finished compaction actually shrank the context. Returning false makes `compactSession`
   * report nothing compacted and keep the event log.
   */
  compactionSucceeded(_record: any, _before: number, _after: number): boolean {
    return true;
  }

  async compactSession(sessionId: string, signal?: AbortSignal): Promise<any> {
    await this.ensureLoaded();
    if (this.activeTurns.has(sessionId) || this.turnChains.has(sessionId)) {
      throw Object.assign(new Error('当前有回复正在生成，等它完成后再压缩。'), { code: 'busy' });
    }
    const record = this.sessions.get(sessionId);
    if (!record) return null;
    if (record.external && !record.touched && this.transcriptBusy(record)) {
      throw Object.assign(new Error(`这个 ${this.spec.label} 会话终端可能正在使用，暂不压缩。`), { code: 'busy' });
    }
    const before = Number(record.contextUsedTokens || 0);
    record.compactionResult = undefined;
    record.compacting = true;
    const compaction = (async () => {
      const adapter = await this.ensureAdapterSession(record);
      await this.runCompaction(adapter, signal);
    })();
    this.turnChains.set(sessionId, compaction);
    let succeeded: boolean;
    try {
      await compaction;
      record.touched = true;
      succeeded = this.compactionSucceeded(record, before, Number(record.contextUsedTokens || 0));
    } catch (error: any) {
      if (error?.code === 'busy') throw error;
      return null;
    } finally {
      record.compacting = false;
      if (this.turnChains.get(sessionId) === compaction) this.turnChains.delete(sessionId);
    }
    record.compactionResult = undefined;
    if (!succeeded) return null;
    const after = Number(record.contextUsedTokens || 0);
    record.events = [];
    record.compactedAt = Date.now();
    await this.persist();
    const folded = Math.max(1, record.messageCount || 1);
    return {
      shadowedSeqs: Array.from({ length: folded }, (_, i) => i + 1),
      shadowedTokenCount: Math.max(0, before > after ? before - after : 0),
    };
  }

  async rewindSession(sessionId: string, _options: any = {}): Promise<any> {
    await this.ensureLoaded();
    if (!this.sessions.get(sessionId)) {
      return { rewound: false, sessionId, reason: `找不到这个 ${this.spec.label} 会话。` };
    }
    return { rewound: false, sessionId, reason: `${this.spec.label} 这一版不能按指定轮次安全回退。` };
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------------------------

  /**
   * Close every idle adapter so the next prompt starts one with the current launch settings (a binary
   * path, `--hide-claude-auth`). A session answering right now keeps its adapter until the answer ends:
   * a settings change never cuts an answer off. Returns how many were closed now.
   */
  recycleIdleAdapters(): number {
    let closed = 0;
    for (const id of [...this.clients.keys()]) {
      if (this.activeTurns.has(id)) {
        const record = this.sessions.get(id);
        if (record) record.recycleAfterTurn = true;
        continue;
      }
      void this.closeLive(id);
      closed += 1;
    }
    return closed;
  }

  async closeLive(sessionId: string): Promise<void> {
    const slot = this.clients.get(sessionId);
    const record = this.sessions.get(sessionId);
    if (slot?.client && record?.adapterSessionId && slot.client.isAlive()) {
      await slot.client.sessionClose({ sessionId: record.adapterSessionId }).catch(() => {});
    }
    slot?.client?.dispose?.();
    this.clients.delete(sessionId);
    if (record) record.acpReady = false;
  }

  /** Close adapters idle for `IDLE_MS`, then the least recently used beyond the live limit (default 6). */
  async sweepIdle(): Promise<void> {
    const maxLive = Math.max(1, Number(this.getConfig?.()?.[this.spec.maxLiveConfigKey]) || 6);
    const now = Date.now();
    const idle: Array<{ id: string; lastUsed: number }> = [];
    for (const [id, slot] of this.clients) {
      if (this.activeTurns.has(id)) continue;
      if (now - slot.lastUsed >= IDLE_MS) {
        await this.closeLive(id);
        continue;
      }
      idle.push({ id, lastUsed: slot.lastUsed });
    }
    idle.sort((a, b) => a.lastUsed - b.lastUsed);
    while (this.clients.size > maxLive && idle.length > 0) {
      const victim = idle.shift();
      if (!victim || this.activeTurns.has(victim.id)) continue;
      await this.closeLive(victim.id);
    }
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
    for (const sessionId of this.pendingDirectSteers.keys()) this.cancelPendingSteers(sessionId);
    for (const slot of this.clients.values()) slot.client?.dispose?.();
    this.clients.clear();
    this.activeTurns.clear();
  }
}
