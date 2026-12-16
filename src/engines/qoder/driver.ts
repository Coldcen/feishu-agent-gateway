/**
 * Qoder CLI ACP engine (`src/engines/qoder/driver.ts`).
 *
 * One `qodercli --acp` subprocess per live session; the CLI is the ACP agent itself. Cold create
 * returns a local `qoder:<uuid>`; the first prompt runs `session/load` (resume) or `session/new`.
 *
 * Session, turn and stream handling live in `AcpSessionEngine`. This file holds what is
 * Qoder-specific, all verified against qodercli 1.1.89:
 * - Login: the CLI uses its own `qodercli login` state directly. `authenticate` is never sent: with a
 *   valid login it is not needed (`session/new` just works), and on 1.1.89 it hangs for 20 s+
 *   even while logged in. A missing login surfaces as `-32000 Authentication required` on
 *   `session/new`, which is answered with the login steps.
 * - Config: `mode` (permission modes), `model` (ids, credit multiplier in the description) and a
 *   per-model `reasoning_effort` whose values change with the model.
 * - Usage: `session/prompt` returns token counts in `usage` (often zero; real numbers after
 *   `/compact`); there is no `usage_update`.
 * - Context window: launch-only `--context-window <tokens>`, so a change restarts the adapter.
 *   `qodercli` also resets `--context-window` back to default whenever `session/set_config_option`
 *   switches models mid-process, so `--model <id>` is passed at launch too and a model switch under
 *   a non-default window restarts the adapter before the next turn. Qoder ignores a window the model
 *   does not offer; the transcript's `runtime-config` row says what took.
 * - Rewind: `/rewind <userMessageId>` restores conversation and checkpointed files natively, keyed
 *   by the `userMessageId` each prompt result carries.
 * - History: `~/.qoder/projects/<cwd slug>/<id>.jsonl`, the cwd slug replacing every non
 *   alphanumeric with `-`; a `custom-title` row carries `/rename` and the first human prompt
 *   stands in otherwise.
 *
 * @module src/engines/qoder/driver
 */

import { closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import { sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { withToolchainPath } from '../../shared/toolchain.js';
import { AcpClient } from '../acp/client.js';
import { AcpSessionEngine, BUSY_WINDOW_MS } from '../acp/session-engine.js';
import { QODER_PREFIX } from '../catalog.js';
import { resolveExecutable } from '../contract.js';
import { isEngineAuthError } from '../diagnostics.js';
import { clampExpensiveDefaultEffort, isExpensiveEffort } from '../shared/models.js';
import {
  DEFAULT_QODER_MODELS,
  enrichQoderModel,
  normalizeQoderEfforts,
  normalizeQoderMode,
  QODER_CONTEXT_OPTIONS,
  QODER_DEFAULT_CONTEXT,
  QODER_MODES,
  qoderContextTokens,
} from './models.js';
import {
  DEFAULT_QODER_BINS,
  formatQoderSetup,
  probeQoderAgent,
  qoderProjectsDir,
  qoderSetupSteps,
} from './probe.js';

const QODER_SPEC = {
  id: 'qoder',
  prefix: QODER_PREFIX,
  label: 'Qoder',
  stateFile: 'qoder-sessions.json',
  plansDir: 'qoder-plans',
  maxLiveConfigKey: 'qoderMaxLiveSessions',
  defaultContextSize: QODER_DEFAULT_CONTEXT,
  defaultMode: 'default',
};

/** How far back from the end of a transcript to look for the last `runtime-config` row. */
const RUNTIME_CONFIG_TAIL_BYTES = 256 * 1024;

/**
 * Schema version for persisted `refusedWindows`. Bumped when launch behaviour changes so models
 * falsely blacklisted under an earlier bug (switching models after `--acp` wiped `--context-window`)
 * are automatically cleared on upgrade.
 */
const REFUSED_WINDOWS_VERSION = 2;

/**
 * The context window the last `runtime-config` row of a transcript records: a number when an explicit
 * window took, `null` when the default applies, undefined when there is no such row (yet).
 */
function readQoderRuntimeWindow(filePath: string): number | null | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(filePath).size;
    const length = Math.min(size, RUNTIME_CONFIG_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    fd = openSync(filePath, 'r');
    readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"runtime-config"')) continue;
      try {
        const row = JSON.parse(lines[i]);
        if (row?.type !== 'runtime-config') continue;
        const tokens = Number(row.contextWindow);
        return Number.isInteger(tokens) && tokens > 0 ? tokens : null;
      } catch {
        // A row cut by the tail window; an earlier one may still parse.
      }
    }
  } catch {
    // No transcript yet.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}

const HISTORY_HEAD_BYTES = 64 * 1024;
const HISTORY_HEAD_MAX_BYTES = 2 * 1024 * 1024;
const HISTORY_MAX_FILES = 2_000;
const STATUS_TIMEOUT_MS = 8_000;
const STATUS_CACHE_MS = 30_000;
/**
 * How long a catalog probe may take end to end. Measured on 1.1.89: ~6 s to `session/new`, then
 * 17 `set_config_option` calls in ~20 ms. The probe never sits on a turn's path, so a slow CLI only
 * delays the picker's refresh.
 */
const CATALOG_PROBE_TIMEOUT_MS = 45_000;
/** A failed probe is not retried on every `/model` click. */
const CATALOG_PROBE_RETRY_MS = 60_000;

/** How the CLI names a project directory: every character outside `[a-zA-Z0-9]` becomes `-`. */
export function qoderProjectSlug(cwd: string): string {
  const slug = String(cwd ?? '').replace(/[^a-zA-Z0-9]/g, '-');
  if (slug.length <= 200) return slug;
  let hash = 5381;
  for (let i = 0; i < cwd.length; i++) hash = (33 * hash) ^ cwd.charCodeAt(i);
  return `${slug.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join(' ');
}

/**
 * Read the head of one transcript: the session id, cwd, the first human prompt and any
 * `custom-title`. Grows the read window until a human prompt is found or the cap is hit, since the
 * first rows are environment attachments that can be large.
 */
function readQoderTranscriptHead(filePath: string, size: number) {
  const head: { sessionId?: string; cwd?: string; firstPrompt?: string; customTitle?: string } = {};
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    let window = Math.min(size, HISTORY_HEAD_BYTES);
    for (;;) {
      const buf = Buffer.alloc(window);
      const n = readSync(fd, buf, 0, window, 0);
      const text = buf.subarray(0, n).toString('utf8');
      const lines = text.split('\n');
      if (n < size) lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let row: any;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (!head.sessionId && typeof row.sessionId === 'string') head.sessionId = row.sessionId;
        if (!head.cwd && typeof row.cwd === 'string' && !row.isSidechain) head.cwd = row.cwd;
        if (row.type === 'custom-title' && typeof row.customTitle === 'string') head.customTitle = row.customTitle;
        if (
          !head.firstPrompt &&
          row.type === 'user' &&
          !row.isSidechain &&
          (row.origin?.kind === 'human' || row.humanInput)
        ) {
          // The gateway appends a `<system-reminder>` hint to the first Feishu prompt; strip it so
          // the title is what the user typed, and keep only its first line.
          const raw = String(row.humanInput?.text ?? textOfContent(row.message?.content));
          const prompt = raw
            .replace(/<system[-_]reminder\b[^>]*>[\s\S]*?(?:<\/system[-_]reminder>|$)/giu, ' ')
            .split('\n')
            .map((line) => line.trim())
            .find(Boolean);
          if (prompt && !prompt.startsWith('/')) head.firstPrompt = prompt;
        }
      }
      if ((head.firstPrompt && head.cwd) || window >= size || window >= HISTORY_HEAD_MAX_BYTES) break;
      window = Math.min(size, window * 4, HISTORY_HEAD_MAX_BYTES);
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return head;
}

/** A `custom-title` written by `/rename` can appear anywhere; read the tail for the latest one. */
function readQoderTitleTail(filePath: string, size: number): string | undefined {
  const window = Math.min(size, 64 * 1024);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(window);
    const n = readSync(fd, buf, 0, window, size - window);
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"custom-title"')) continue;
      try {
        const row = JSON.parse(lines[i]);
        if (row?.type === 'custom-title' && typeof row.customTitle === 'string') return row.customTitle;
      } catch {
        // A partial first line in the window.
      }
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}

const headCache = new Map<string, { mtimeMs: number; head: any; title?: string }>();

/**
 * Local Qoder sessions: one row per main-thread transcript with a cwd and something to show.
 */
export function scanQoderSessions(rootDir: string, { now = Date.now() }: { now?: number } = {}): any[] {
  if (!rootDir || !existsSync(rootDir)) return [];
  const found: any[] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(rootDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(rootDir, entry.name));
  } catch {
    return [];
  }
  let seen = 0;
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      if (++seen > HISTORY_MAX_FILES) return found;
      const filePath = join(dir, name);
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0) continue;
      let cached = headCache.get(filePath);
      if (!cached || cached.mtimeMs !== st.mtimeMs) {
        const head = readQoderTranscriptHead(filePath, st.size);
        cached = { mtimeMs: st.mtimeMs, head, title: readQoderTitleTail(filePath, st.size) ?? head?.customTitle };
        headCache.set(filePath, cached);
        if (headCache.size > 4096) headCache.delete(headCache.keys().next().value!);
      }
      const head = cached.head;
      if (!head?.cwd || (!head.firstPrompt && !cached.title)) continue;
      const sessionId = head.sessionId || basename(name, '.jsonl');
      const modelTitle = cached.title ? sanitizeModelSessionTitle(cached.title) : '';
      const title = modelTitle || head.firstPrompt;
      found.push({
        sessionId,
        cwd: head.cwd,
        title: title || sessionId.slice(0, 8),
        ...(modelTitle ? { titleSource: 'model' } : head.firstPrompt ? { titleSource: 'fallback' } : {}),
        updatedAt: st.mtimeMs || now,
        externalBusy: now - st.mtimeMs < BUSY_WINDOW_MS,
        path: filePath,
      });
    }
  }
  return found;
}

export class QoderEngine extends AcpSessionEngine {
  get spec() {
    return QODER_SPEC;
  }

  constructor(options: any = {}) {
    super({ probe: probeQoderAgent, ...options });
    /** Effort values per model id, learned from `set_config_option` replies. */
    this.effortsByModel = new Map<string, Array<{ id: string; name: string }>>();
    this.liveModel = undefined;
    this.liveEffort = undefined;
    /** `{ at, authenticated, detail }` from the last `qodercli status -o json`. */
    this.statusCheck = undefined;
    /** The catalog probe in flight, so concurrent callers join it. */
    this.catalogProbe = undefined;
    this.catalogProbedAt = 0;
    /** Context windows a model turned down (Qoder fell back to its default), keyed by model id. */
    this.refusedWindows = new Map<string, number[]>();
  }

  normalizeMode(mode?: unknown): string {
    return normalizeQoderMode(mode);
  }

  /**
   * qodercli answers every `TaskCreate`/`TaskUpdate` with the session's whole task store as a
   * `plan` update, finished tasks from earlier turns included (verified against 1.1.89's bundle).
   */
  carriesSettledPlan(): boolean {
    return true;
  }

  formatSetup(status: any): string {
    return formatQoderSetup(status);
  }

  modeCatalog() {
    return QODER_MODES;
  }

  persistedState() {
    return {
      models: this.discoveredModels,
      efforts: Object.fromEntries(this.effortsByModel),
      ...(this.refusedWindows.size > 0
        ? {
            refusedWindowsVersion: REFUSED_WINDOWS_VERSION,
            refusedWindows: Object.fromEntries(this.refusedWindows),
          }
        : {}),
    };
  }

  restoreState(raw: any): void {
    if (raw?.efforts && typeof raw.efforts === 'object' && !Array.isArray(raw.efforts)) {
      for (const [model, list] of Object.entries(raw.efforts)) {
        if (Array.isArray(list)) this.effortsByModel.set(model, list as any);
      }
    }
    if (
      raw?.refusedWindowsVersion === REFUSED_WINDOWS_VERSION &&
      raw?.refusedWindows &&
      typeof raw.refusedWindows === 'object' &&
      !Array.isArray(raw.refusedWindows)
    ) {
      for (const [model, list] of Object.entries(raw.refusedWindows)) {
        if (Array.isArray(list)) this.refusedWindows.set(model, list.map(Number).filter((n) => n > 0));
      }
    }
    if (Array.isArray(raw?.models)) {
      this.discoveredModels = raw.models.map((model: any) => this.enrich(model));
    }
  }

  /** `enrichQoderModel` plus what this engine learned: efforts, and the windows the model refused. */
  enrich(model: Record<string, any>, efforts = this.effortsByModel.get(model.id)): Record<string, any> {
    const out = enrichQoderModel(model, efforts);
    const refused = this.refusedWindows.get(model.id) ?? [];
    if (out.context && refused.length > 0) {
      const options = out.context.options.filter((opt: any) => !refused.includes(opt.tokens));
      if (options.length > 1) out.context = { ...out.context, options };
      else delete out.context;
    }
    return out;
  }

  /** The `--context-window` value for a record, or undefined for Qoder's own default. */
  launchWindow(record: any): number | undefined {
    return qoderContextTokens(record?.contextOption);
  }

  /**
   * The `--model` value for a record, or undefined to let Qoder keep its own default / resumed model.
   * Passing `--model` at launch avoids a post-boot `session/set_config_option(model)` switch, which
   * in `qodercli` 1.1.90 clears `--context-window` back to the default 200K.
   */
  launchModel(record: any): string | undefined {
    const wanted = this.resolveModelValue(record?.pendingModel || record?.model);
    if (!wanted) return undefined;
    const allowed = this.allowedModelValues();
    if (allowed.size > 0 && !allowed.has(wanted)) return undefined;
    return wanted;
  }

  protected get prunesVanishedHistory(): boolean {
    return true;
  }

  scanHistory(now: number): any[] {
    return scanQoderSessions(this.historyRoot || qoderProjectsDir(this.env), { now });
  }

  binPath(): string | undefined {
    const cfg = this.getConfig?.() ?? {};
    const pinned = String(cfg.qoderBin || this.env?.QODER_BIN || '').trim();
    return resolveExecutable(pinned ? [pinned, ...DEFAULT_QODER_BINS] : DEFAULT_QODER_BINS, this.env);
  }

  buildClient(publicId: string, cwd: string, record?: any): AcpClient {
    const childEnv: NodeJS.ProcessEnv = { ...this.env, NO_BROWSER: '1' };
    childEnv.PATH = withToolchainPath(childEnv.PATH ?? childEnv.Path, this.env);
    const target = record ?? this.sessions.get(publicId);
    const window = this.launchWindow(target);
    const model = this.launchModel(target);
    const args = ['--acp'];
    if (model) args.push('--model', model);
    if (window) args.push('--context-window', String(window));
    const client = new AcpClient({
      name: 'qoder',
      command: this.binPath() || 'qodercli',
      args,
      cwd,
      env: childEnv,
      clientCapabilities: { elicitation: { form: {} } },
      cancelAsNotification: true,
      spawnImpl: this.spawnImpl,
      log: this.log,
      ...this.clientCallbacks(publicId),
    });
    this.clients.set(publicId, { client, lastUsed: Date.now(), window, model });
    return client;
  }

  /**
   * `--context-window` only takes effect on a new process and is cleared by `qodercli` whenever a
   * live session switches models. Close the adapter before the next turn so `ensureAdapterSession`
   * reopens the same Qoder session with the new `--model` and `--context-window` flags.
   */
  async beforeAdapterLaunch(record: any): Promise<void> {
    await this.refreshLoginStatus().catch(() => undefined);
    const slot = this.clients.get(record.sessionId);
    if (!slot?.client || slot.client.disposed) return;
    const window = this.launchWindow(record);
    const model = this.launchModel(record);
    const windowChanged = slot.window !== window;
    const modelChangedUnderCustomWindow =
      Boolean(window && window !== QODER_DEFAULT_CONTEXT) && slot.model !== model;
    if (!windowChanged && !modelChangedUnderCustomWindow) return;
    await this.closeLive(record.sessionId);
  }

  launchBlocker(sessionId?: string): any {
    const live = sessionId ? this.clients.get(sessionId) : undefined;
    if (live && !live.client.disposed && live.client.isAlive?.()) return undefined;
    const cfg = this.getConfig?.() ?? {};
    const status = this.probeImpl({
      bin: cfg.qoderBin || this.env?.QODER_BIN,
      env: this.env,
      ...(this.statusCheck ? { liveAuthStatus: this.statusCheck } : {}),
    });
    if (status?.online === false) return status;
    if (status?.authenticated === false) return status;
    return undefined;
  }

  /**
   * Ask the CLI itself whether it is logged in. The encrypted login file only says a login was
   * written once; `status` says whether it still works. Cached briefly; never blocks a turn longer
   * than `STATUS_TIMEOUT_MS`.
   */
  async refreshLoginStatus(force = false): Promise<{ authenticated: boolean; detail: string } | undefined> {
    if (!force && this.statusCheck && Date.now() - this.statusCheck.at < STATUS_CACHE_MS) return this.statusCheck;
    const bin = this.binPath();
    if (!bin || this.spawnImpl?.name !== 'spawn') return this.statusCheck;
    const result = await new Promise<any>((resolve) => {
      execFile(bin, ['status', '-o', 'json'], { timeout: STATUS_TIMEOUT_MS, env: this.env, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(undefined);
        try {
          resolve(JSON.parse(String(stdout)));
        } catch {
          resolve(undefined);
        }
      });
    });
    if (!result || typeof result.logged_in !== 'boolean') return this.statusCheck;
    const who = String(result.username || '').trim();
    const wasLoggedOut = this.statusCheck?.authenticated === false;
    this.statusCheck = {
      at: Date.now(),
      authenticated: result.logged_in,
      detail: result.logged_in ? (who ? `已登录（${who}）` : '已登录') : '未登录（请运行 qodercli login）',
    };
    this.onAuthStatus?.(this.statusCheck);
    // A login that just happened is when the picker is opened next: fill the catalog now rather than
    // after the first message.
    if (result.logged_in && wasLoggedOut) void this.refreshCatalog({ force: true }).catch(() => {});
    return this.statusCheck;
  }

  async describeTurnError(error: any, record: any, request: any): Promise<string> {
    if (isEngineAuthError(error, 'qoder')) {
      this.statusCheck = { at: Date.now(), authenticated: false, detail: '未登录或登录已过期（请运行 qodercli login）' };
      this.onAuthStatus?.(this.statusCheck);
      return formatQoderSetup({ detail: this.statusCheck.detail, setupSteps: qoderSetupSteps('auth') });
    }
    const message = String(error?.message ?? error);
    if (/main model .* is unavailable|no models available/i.test(message)) {
      return [
        'Qoder 账号当前没有可用模型（套餐未开通或额度已用完）',
        '解决办法：在 qoder.com 开通套餐或补充额度后，发 /model 选择一个模型再试。',
      ].join('\n');
    }
    return super.describeTurnError(error, record, request);
  }

  // ---------------------------------------------------------------------------------------------
  // Models, efforts and modes
  // ---------------------------------------------------------------------------------------------

  ingestConfigOptions(options: any): void {
    if (!Array.isArray(options)) return;
    const modelOpt = options.find((o: any) => String(o?.id ?? o?.configId) === 'model');
    const effortOpt = options.find((o: any) => String(o?.id ?? o?.configId) === 'reasoning_effort');
    const currentModel = String(modelOpt?.currentValue ?? '').trim() || this.liveModel;
    if (currentModel) this.liveModel = currentModel;
    // Effort is per model: present for some, absent for others.
    if (currentModel) {
      if (effortOpt && Array.isArray(effortOpt.options)) {
        this.effortsByModel.set(currentModel, normalizeQoderEfforts(effortOpt.options));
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
            provider: 'qoder',
            ...(item?.description ? { description: String(item.description) } : {}),
          });
        })
        .filter(Boolean);
    } else if (currentModel) {
      // Refresh the effort picker of the model that just reported.
      this.discoveredModels = this.discoveredModels.map((model: any) =>
        model.id === currentModel ? this.enrich({ ...model, reasoning: undefined }) : model,
      );
    }
  }

  allowedModelValues(): Set<string> {
    return new Set<string>(this.discoveredModels.map((model: any) => String(model.id)).filter(Boolean));
  }

  /** Display name → id; Qoder refuses display names. */
  resolveModelValue(model?: unknown): string | undefined {
    const raw = String(model ?? '').trim();
    if (!raw || raw === 'default') return undefined;
    return this.findCatalogModel(raw)?.id ?? raw;
  }

  settleNewSessionDefaults(record: any): void {
    if (!record || record._feishuModelSelectedAt) return;
    // A fresh session must not inherit the most expensive effort the CLI was last left on.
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
      this.log?.info?.('qoder rejected config option', { configId, value, error: String(error?.message ?? error) });
      return false;
    }
  }

  async applyLiveConfig(client: AcpClient, record: any): Promise<void> {
    if (!record.adapterSessionId) return;
    record.mode = normalizeQoderMode(record.mode);
    await this.setConfig(client, record, 'mode', record.mode);
    const wanted = this.resolveModelValue(record.pendingModel || record.model);
    const allowed = this.allowedModelValues();
    if (wanted && (allowed.size === 0 || allowed.has(wanted))) {
      const ok = await this.setConfig(client, record, 'model', wanted);
      if (ok) {
        record.model = wanted;
        const slot = this.clients.get(record.sessionId);
        if (slot && slot.client === client && slot.model !== wanted) {
          // `qodercli` resets any custom `--context-window` back to default when switching models
          // mid-process; clearing `slot.window` forces the next turn to relaunch with both flags.
          if (slot.window && slot.window !== QODER_DEFAULT_CONTEXT) slot.window = undefined;
          slot.model = wanted;
        }
      } else {
        if (record.model === wanted) record.model = undefined;
        this.emitEvent(record.sessionId, record, 'model/apply-failed', { message: 'Qoder 拒绝了这个模型', model: wanted });
      }
      record.pendingModel = undefined;
    }
    if (record.reasoningEffort) {
      const modelId = record.model || this.liveModel;
      const efforts = this.effortsByModel.get(modelId) ?? [];
      if (efforts.some((e) => e.id === record.reasoningEffort)) {
        await this.setConfig(client, record, 'reasoning_effort', record.reasoningEffort);
      } else if (efforts.length === 0 || !efforts.length) {
        // This model has no effort knob; keep the choice for a model that does.
      } else {
        record.reasoningEffort = undefined;
      }
    }
  }

  async applyMode(client: AcpClient, record: any): Promise<void> {
    await this.setConfig(client, record, 'mode', normalizeQoderMode(record.mode));
  }

  resolveSessionModelSummary(record: Record<string, any> = {}) {
    const modelId = record.model || this.liveModel || this.discoveredModels[0]?.id || 'auto';
    const catalogModel = this.findCatalogModel(modelId);
    const provider = 'qoder';
    const efforts = this.effortsByModel.get(modelId) ?? [];
    const reasoningEffort =
      record.reasoningEffort && (efforts.length === 0 || efforts.some((e) => e.id === record.reasoningEffort))
        ? record.reasoningEffort
        : catalogModel?.reasoning?.defaultEffort;
    const offered = catalogModel?.context?.options ?? QODER_CONTEXT_OPTIONS;
    const contextOption = offered.some((opt: any) => opt.id === record.contextOption) ? record.contextOption : undefined;
    const contextWindow =
      record.contextWindowInForce || qoderContextTokens(contextOption) || QODER_SPEC.defaultContextSize;
    const selObj = {
      provider,
      model: modelId,
      ...(catalogModel?.name ? { modelName: catalogModel.name } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextOption ? { contextOption } : {}),
    };
    return { provider, modelId, reasoningEffort, contextOption, contextWindow, selObj };
  }

  async selectModel(sessionId: any, selection?: any): Promise<any> {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return;
    const model = this.resolveModelValue(typeof selection === 'string' ? selection : selection?.model);
    const effort = typeof selection === 'object' ? selection?.reasoningEffort : undefined;
    const context = typeof selection === 'object' ? String(selection?.contextOption ?? '').trim().toLowerCase() : '';
    const allowed = this.allowedModelValues();
    if (model && model !== 'auto' && allowed.size > 0 && !allowed.has(model)) {
      this.log?.info?.('ignored Qoder model outside the catalog', { model });
    } else if (model) {
      const previous = record.pendingModel || record.model;
      record.pendingModel = model;
      if (!record.acpReady) record.model = model;
      if (previous !== model) record.contextWindowInForce = undefined;
      // Switching model resets effort: the new model's efforts and defaults differ.
      if (!effort) record.reasoningEffort = undefined;
      // A window the new model refused is dropped; one it offers carries over.
      if (record.contextOption && !this.offersWindow(model, record.contextOption)) record.contextOption = undefined;
    }
    if (effort) record.reasoningEffort = String(effort);
    if (context && this.offersWindow(record.pendingModel || record.model || this.liveModel, context)) {
      if (record.contextOption !== context) record.contextWindowInForce = undefined;
      record.contextOption = context;
    }
    record._feishuModelSelectedAt = Date.now();
    const client = this.liveClient(sessionId);
    if (record.acpReady && client) await this.applyLiveConfig(client, record).catch(() => {});
    const { contextWindow, selObj } = this.resolveSessionModelSummary(record);
    record.contextSize = contextWindow;
    await this.persist();
    return { selected: selObj, model: record.model, reasoningEffort: record.reasoningEffort };
  }

  /** Whether the picker offers `option` for `modelId` (every model offers the default). */
  offersWindow(modelId: string | undefined, option: string): boolean {
    const model = this.findCatalogModel(modelId || 'auto');
    const options = model ? (model.context?.options ?? []) : QODER_CONTEXT_OPTIONS;
    return option === '200k' || options.some((opt: any) => opt.id === option);
  }

  /** Where Qoder writes this session's transcript; it names the directory after the cwd as given. */
  transcriptFor(record: any): string | undefined {
    const rawId = record?.adapterSessionId;
    if (!rawId || !record?.cwd) return undefined;
    const root = this.historyRoot || qoderProjectsDir(this.env);
    const cwds = [record.cwd];
    try {
      const real = realpathSync(record.cwd);
      if (real !== record.cwd) cwds.push(real);
    } catch {
      // A cwd that no longer exists has no transcript to read either.
    }
    for (const cwd of cwds) {
      const path = join(root, qoderProjectSlug(cwd), `${rawId}.jsonl`);
      if (existsSync(path)) return path;
    }
    return undefined;
  }

  /**
   * Read the window Qoder actually ran the turn with. A requested window it ignored is remembered as
   * refused for that model, the option leaves the picker, and the card says so.
   */
  checkWindowInForce(record: any): void {
    const wanted = this.launchWindow(record);
    const path = this.transcriptFor(record);
    if (!path) return;
    const inForce = readQoderRuntimeWindow(path);
    if (inForce === undefined) return;
    record.contextWindowInForce = inForce ?? QODER_SPEC.defaultContextSize;
    if (!wanted || inForce === wanted || wanted === QODER_SPEC.defaultContextSize) return;
    const modelId = record.model || this.liveModel;
    if (!modelId) return;
    const slot = this.clients.get(record.sessionId);
    if (slot && (slot.window !== wanted || (slot.model && slot.model !== modelId))) return;
    const refused = this.refusedWindows.get(modelId) ?? [];
    if (!refused.includes(wanted)) this.refusedWindows.set(modelId, [...refused, wanted]);
    this.discoveredModels = this.discoveredModels.map((model: any) =>
      model.id === modelId ? this.enrich(model) : model,
    );
    const label = QODER_CONTEXT_OPTIONS.find((opt) => opt.tokens === wanted)?.name ?? String(wanted);
    record.contextOption = undefined;
    this.emitEvent(record.sessionId, record, 'model/apply-failed', {
      message: `context window ${label} not offered`,
      model: this.findCatalogModel(modelId)?.name ?? modelId,
    });
  }

  defaultModelSelection() {
    const model = this.liveModel || this.discoveredModels[0]?.id || 'auto';
    const def = this.findCatalogModel(model)?.reasoning?.defaultEffort;
    return { provider: 'qoder', model, ...(def ? { reasoningEffort: def } : {}) };
  }

  /**
   * Whether the picker would show less than Qoder offers: no models yet (only the `Auto` placeholder),
   * or a model whose effort levels have never been read.
   */
  catalogIncomplete(): boolean {
    if (this.discoveredModels.length === 0) return true;
    return this.discoveredModels.some((model: any) => !this.effortsByModel.has(String(model.id)));
  }

  /**
   * Read the whole catalog from Qoder without a turn.
   *
   * The model list and each model's effort levels only exist inside an ACP session, so before this the
   * picker showed `Auto` alone until a first message had opened one, and an effort list only for the
   * models someone had already switched to. This opens a throwaway session in its own process, reads
   * the model option, steps through every model to record its efforts, and deletes the session so it
   * does not show up in `qodercli` history. Never throws; single-flighted.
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
        // The probe switched models in its own session; what the CLI was last left on is unchanged.
        this.liveModel = liveModel ?? (startModel || this.liveModel);
        this.liveEffort = liveEffort;
        await this.persist();
        this.log?.info?.('qoder catalog refreshed', {
          models: this.discoveredModels.length,
          withEfforts: [...this.effortsByModel.values()].filter((list) => list.length > 0).length,
        });
        return this.discoveredModels.length > 0;
      } catch (error: any) {
        this.log?.debug?.('qoder catalog probe failed', { error: String(error?.message ?? error) });
        return false;
      } finally {
        clearTimeout(deadline);
        if (rawId) await client.request('session/delete', { sessionId: rawId }, 5_000).catch(() => {});
        client.dispose();
        this.catalogProbe = undefined;
      }
    })();
    return this.catalogProbe;
  }

  /** A client outside the session pool: the probe must not count against live sessions or be swept. */
  buildProbeClient(cwd: string): AcpClient {
    const childEnv: NodeJS.ProcessEnv = { ...this.env, NO_BROWSER: '1' };
    childEnv.PATH = withToolchainPath(childEnv.PATH ?? childEnv.Path, this.env);
    return new AcpClient({
      name: 'qoder-catalog',
      command: this.binPath() || 'qodercli',
      args: ['--acp'],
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
      // A first `/model` waits for the probe so it opens complete; later ones never wait.
      if (this.discoveredModels.length === 0) await this.refreshCatalog();
      else void this.refreshCatalog().catch(() => {});
    }
    const models = this.discoveredModels.length > 0 ? this.discoveredModels : DEFAULT_QODER_MODELS.map((m) => enrichQoderModel(m));
    const def = this.defaultModelSelection();
    return { groups: [{ id: 'qoder', name: 'Qoder', models }], default: def, failures: [] };
  }

  // ---------------------------------------------------------------------------------------------
  // Turns
  // ---------------------------------------------------------------------------------------------

  afterPromptFailed(record: any, active: any): void {
    if (!record || active?.anchorRecorded) return;
    record.turnAnchors = Array.isArray(record.turnAnchors) ? record.turnAnchors : [];
    record.turnAnchors.push(null);
  }

  async afterPromptResult(record: any, active: any, result: any): Promise<void> {
    if (active) active.anchorRecorded = true;
    const messageId = String(result?.userMessageId || '').trim();
    if (record) {
      // One slot per turn, even without an id: `rewindSession` indexes this array by the turn number
      // the Feishu side counts, so a skipped turn would shift every later anchor by one.
      record.turnAnchors = Array.isArray(record.turnAnchors) ? record.turnAnchors : [];
      record.turnAnchors.push(messageId || null);
    }
    if (active && result?.stopReason) active.stopReason = result.stopReason;
    const used = Number(result?.usage?.inputTokens ?? 0);
    if (record && Number.isFinite(used) && used > 0) {
      record.contextUsedTokens = used;
      record.contextMeasured = true;
    }
    if (record) this.checkWindowInForce(record);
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
      // The summary is what remains in context after compaction.
      if (Number.isFinite(after) && after > 0) record.contextUsedTokens = after;
    }
  }

  compactionSucceeded(record: any): boolean {
    return record.compactionResult === 'ok';
  }

  /**
   * Native rewind: `/rewind <userMessageId>` drops that message and everything after it, and
   * restores the files Qoder checkpointed. Same session id, so nothing to re-bind.
   */
  async rewindSession(sessionId: string, { steps = 1, targetTurnIndex, restoreFiles = true }: any = {}): Promise<any> {
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record?.adapterSessionId) {
      return { rewound: false, sessionId, reason: '这个 Qoder 会话还没有可回退的记录。' };
    }
    const anchors: (string | null)[] = Array.isArray(record.turnAnchors) ? record.turnAnchors : [];
    const keep =
      typeof targetTurnIndex === 'number' && targetTurnIndex >= 0
        ? targetTurnIndex
        : Math.max(0, anchors.length - Math.max(1, Number(steps) || 1));
    const anchor = anchors[keep];
    if (!anchor) {
      return {
        rewound: false,
        sessionId,
        reason: '这一轮不是在飞书里发起的，找不到 Qoder 的消息锚点；可在终端用 qodercli 的 /rewind 回退。',
      };
    }
    if (this.activeTurns.has(sessionId)) this.abort(sessionId);
    await this.turnChains.get(sessionId)?.catch(() => {});
    try {
      const { client, rawId } = await this.ensureAdapterSession(record);
      let reply = '';
      const previous = this.activeTurns.get(sessionId);
      // Collect the confirmation text without streaming it into a card.
      const collector = { fullText: '', stepText: '', aborted: false, rewindProbe: true };
      this.activeTurns.set(sessionId, collector);
      try {
        await client.sessionPrompt({ sessionId: rawId, prompt: [{ type: 'text', text: `/rewind ${anchor}` }] }, 60_000);
        reply = collector.fullText;
      } finally {
        if (this.activeTurns.get(sessionId) === collector) this.activeTurns.delete(sessionId);
        if (previous) this.activeTurns.set(sessionId, previous);
      }
      if (!/rewound/i.test(reply)) {
        return { rewound: false, sessionId, reason: `Qoder 没有完成回退：${reply.trim().slice(0, 120) || '无返回'}` };
      }
      const restored = Number(/restored\s+(\d+)\s+file/i.exec(reply)?.[1] ?? 0);
      record.turnAnchors = anchors.slice(0, keep);
      record.messageCount = keep;
      record.updatedAt = Date.now();
      await this.persist();
      // Qoder already restored the files; the hub's own snapshot restore must not double-apply.
      return { rewound: true, sessionId, restoredFiles: restoreFiles ? restored : 0, nativeFileRestore: true };
    } catch (error: any) {
      return { rewound: false, sessionId, reason: `Qoder 回退失败：${String(error?.message ?? error).slice(0, 120)}` };
    }
  }

  emitChunk(publicId: string, active: any, chunk: any) {
    if (active?.rewindProbe) return;
    super.emitChunk(publicId, active, chunk);
  }
}
