/**
 * Standard ACP (Agent Client Protocol) JSON-RPC 2.0 over stdio Client Stack.
 *
 * Drives any ACP-compliant agent subprocess (`DeepSeek Harness`, `Cursor Agent`, etc.) over
 * newline-delimited JSON-RPC 2.0 on stdin/stdout.
 *
 * Capabilities:
 * - Lifecycle handshake (`initialize`, optional `authenticate`)
 * - Session management (`session/new`, `session/load`, `session/resume`, `session/list`,
 *   `session/set_config_option`, `session/prompt`, `session/cancel`)
 * - Server-to-client notifications (`session/update`)
 * - Bidirectional server-to-client RPC (`session/request_permission`), bridged to Feishu HITL cards
 *
 * @module src/engines/acp/client
 */

import { execFileSync, spawn } from 'node:child_process';

import { larkChildEnv } from '../../channels/feishu/cli/env.js';
import { createInterface } from 'node:readline';
import { claimSideUpdate, isSideSession } from '../shared/side-question.js';
import { AirMetaShim } from './air-meta-shim.js';
import { acpServerRequestMethods } from './server-requests.js';
import { extractAcpToolProgress, extractAcpToolResult, normalizeAcpToolCall } from './tool-normalizer.js';

/**
 * Monotonic per-process boot sequence. A rebuilt client must never carry the boot id of the client
 * it replaced: session records fast-path on `record.acpBootId === client.bootId` to skip
 * `session/load`, and an id collision there makes the gateway prompt an adapter that never loaded
 * the session — every turn then fails ("Task failed") until the record is rebuilt.
 */
let BOOT_SEQUENCE = 0;
/** How long a timed-out prompt's `session/cancel` notification may go unanswered before the process is presumed wedged. */
const TIMED_OUT_CANCEL_SETTLE_MS = 5_000;

export class AcpClient {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {string} options.name Human-readable engine label (`dsh` | `cursor` | `claude`).
   * @param {string} options.command Executable path.
   * @param {string[]} [options.args] CLI arguments to launch ACP stdio server.
   * @param {string} [options.cwd] Working directory for the daemon process.
   * @param {NodeJS.ProcessEnv} [options.env] Environment variables.
   * @param {string} [options.authMethodId] Optional ACP authentication method (`cursor_login`, etc.).
   * @param {Record<string, any>} [options.clientCapabilities] Optional extra ACP clientCapabilities.
   * @param {boolean} [options.cancelAsNotification] Send `session/cancel` as a JSON-RPC notification per ACP spec.
   * @param {boolean} [options.neverAllowAlways] Never select `allow_always` on `session/request_permission` (prevents polluting repo `.claude/settings.local.json`).
   * @param {(params: any) => void} [options.onSessionUpdate] Handler for `session/update` notifications.
   * @param {(method: string, params: any) => void} [options.onNotification] Handler for custom server notifications (`_auth/status_update`, `elicitation/complete`, etc.).
   * @param {(params: any) => Promise<string>} [options.onPermissionRequest] Handler for `session/request_permission`.
   * @param {(params: any) => Promise<any>} [options.onQuestionRequest] Handler for interactive questions (`cursor/ask_question`, `dsh/user_question`, `elicitation/create`).
   * @param {(params: any) => Promise<any>} [options.onElicitation] Optional custom handler for `elicitation/create` (e.g. URL mode).
   * @param {(params: any) => Promise<any>} [options.onCreatePlan] Handler for `cursor/create_plan` or `ExitPlanMode`.
   * @param {() => string[]} [options.exitPlanOptionOrder] Preferred `ExitPlanMode` option ids, most preferred first.
   * @param {{ info?: Function, warn?: Function, debug?: Function, error?: Function }} [options.log]
   * @param {typeof spawn} [options.spawnImpl]
   */
  constructor({
    name,
    command,
    args = [],
    cwd = process.cwd(),
    env = process.env,
    authMethodId,
    clientCapabilities,
    cancelAsNotification = false,
    neverAllowAlways = false,
    onSessionUpdate,
    onNotification,
    onPermissionRequest,
    onQuestionRequest,
    onElicitation,
    onCreatePlan,
    exitPlanOptionOrder,
    log,
    spawnImpl = spawn,
    timedOutCancelSettleMs = TIMED_OUT_CANCEL_SETTLE_MS,
  }: any) {
    this.timedOutCancelSettleMs = timedOutCancelSettleMs;
    this.exitPlanOptionOrder = exitPlanOptionOrder;
    this.name = name;
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.authMethodId = authMethodId;
    this.customClientCapabilities = clientCapabilities;
    this.cancelAsNotification = Boolean(cancelAsNotification);
    this.neverAllowAlways = Boolean(neverAllowAlways);
    this.onSessionUpdate = onSessionUpdate;
    this.onNotification = onNotification;
    this.onPermissionRequest = onPermissionRequest;
    this.onQuestionRequest = onQuestionRequest;
    this.onElicitation = onElicitation;
    this.onCreatePlan = onCreatePlan;
    this.log = log;
    this.spawnImpl = spawnImpl;

    this.proc = null;
    this.rl = null;
    this.readyPromise = null;
    this.bootingPromise = null;
    this.nextRpcId = 1;
    this.pending = new Map<any, any>();
    this.pendingServerRequests = new Map<any, any>();
    this.pendingHitlCount = 0;
    this.serverCapabilities = null;
    this.agentCapabilities = null;
    this.initMeta = null;
    this.extensionMethods = new Set<string>();
    this.agentInfo = null;
    this.bootId = 0;
    this.lastLineAt = 0;
    this.disposed = false;
    /**
     * Re-stamps the AIR adapter's incremental `_meta` back to full-meta frames. Created only
     * when the client declared AIR capabilities (`_meta.jetbrains.air`): a legacy adapter
     * sends every key on every frame and needs no merging. See air-meta-shim.ts.
     */
    this.airMetaShim = (clientCapabilities as any)?._meta?.jetbrains?.air ? new AirMetaShim() : null;
  }

  hasExtensionMethod(method: string): boolean {
    return Boolean(this.extensionMethods?.has(method));
  }

  isAlive() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  /**
   * Ensure the ACP child process is spawned, initialized, and authenticated.
   */
  async ensureReady() {
    if (this.disposed) throw new Error(`ACP client "${this.name}" is disposed`);
    if (this.bootingPromise) {
      return this.bootingPromise;
    }
    if (this.isAlive() && this.readyPromise) {
      return this.readyPromise;
    }
    const p = this.boot();
    this.bootingPromise = p;
    this.readyPromise = p;
    try {
      await p;
    } catch (error) {
      if (this.readyPromise === p) this.readyPromise = null;
      this.killProcess();
      throw error;
    } finally {
      if (this.bootingPromise === p) this.bootingPromise = null;
    }
  }

  async boot() {
    this.killProcess();
    // A respawned adapter starts its changed-meta filter empty; the shim must match it.
    this.airMetaShim?.reset();
    const isRealSpawn = this.spawnImpl === spawn;
    const needsCmd = isRealSpawn && process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.command);
    const quoteWin = (val) => {
      const s = String(val ?? '');
      if (!s) return '""';
      return /[\s"&|<>^()]/.test(s) && !(s.startsWith('"') && s.endsWith('"'))
        ? `"${s.replace(/"/g, '""')}"`
        : s;
    };
    const spawnCmd = needsCmd ? process.env.ComSpec || 'cmd.exe' : this.command;
    const spawnArgs = needsCmd
      ? ['/d', '/s', '/c', `"${[quoteWin(this.command), ...this.args.map(quoteWin)].join(' ')}"`]
      : this.args;
    const child = this.spawnImpl(spawnCmd, spawnArgs, {
      cwd: this.cwd,
      // Every engine's agent runs the user's own lark-cli on the gateway's profile; see `cli/env.ts`.
      env: { ...this.env, NO_COLOR: '1', ...larkChildEnv(this.env) },
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(isRealSpawn ? { windowsHide: true } : {}),
      ...(needsCmd ? { windowsVerbatimArguments: true } : {}),
    });
    this.proc = child;
    child.stdin?.on('error', () => {});
    const onParentExit = () => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    };
    process.once('exit', onParentExit);

    const rl = createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on('line', (line) => {
      if (this.proc !== child) return;
      this.handleLine(line);
    });

    let stderrTail = '';
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });

    child.on('error', (error) => {
      if (this.proc !== child) return;
      // A spawn failure (ENOENT, EACCES) leaves `exitCode` null until `close`, so `isAlive()` would
      // keep handing this dead child to new requests; a child that never got a pid is gone now.
      if (typeof child.pid !== 'number') {
        this.proc = null;
        this.readyPromise = null;
      }
      this.failAllPending(new Error(`ACP process (${this.name}) error: ${error?.message ?? error}`));
    });

    child.on('close', (code, signal) => {
      process.removeListener('exit', onParentExit);
      if (this.proc !== child) return;
      try {
        rl.close();
      } catch {
        // Ignore
      }
      if (this.rl === rl) this.rl = null;
      this.proc = null;
      this.readyPromise = null;
      const suffix = stderrTail.trim() ? `: ${stderrTail.trim().split('\n').pop()}` : '';
      this.failAllPending(
        new Error(`ACP process (${this.name}) exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${suffix}`),
      );
    });

    const mergedClientCapabilities = {
      ...(this.customClientCapabilities && typeof this.customClientCapabilities === 'object'
        ? this.customClientCapabilities
        : {}),
      _meta: {
        parameterizedModelPicker: true,
        ...(this.customClientCapabilities?._meta && typeof this.customClientCapabilities._meta === 'object'
          ? this.customClientCapabilities._meta
          : {}),
      },
    };
    const initResult: any = await this.rawRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'multi-agent-gateway', version: '0.13.0' },
        capabilities: {},
        clientCapabilities: mergedClientCapabilities,
      },
      20_000,
    );
    this.serverCapabilities = initResult?.capabilities ?? initResult?.agentCapabilities ?? {};
    this.agentCapabilities = initResult?.agentCapabilities ?? initResult?.capabilities ?? {};
    /** Top-level `_meta` of the initialize result, where Claude Code and Codex advertise steering. */
    this.initMeta = initResult?._meta && typeof initResult._meta === 'object' ? initResult._meta : {};
    const rawExtMethods = this.agentCapabilities?._meta?.kiro?.extensionMethods;
    this.extensionMethods = new Set<string>(
      Array.isArray(rawExtMethods) ? rawExtMethods.map((m: any) => String(m)) : [],
    );
    this.agentInfo = initResult?.agentInfo ?? null;

    if (this.authMethodId) {
      await this.rawRequest('authenticate', { methodId: this.authMethodId }, 15_000);
    }
    this.bootId = ++BOOT_SEQUENCE;
  }

  handleLine(line) {
    this.lastLineAt = Date.now();
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // 1. Response to a client-initiated request
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanup?.();
      if (msg.error) {
        const err: any = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Reverse RPC request from Agent to Client (e.g. session/request_permission, cursor/ask_question)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.touchPendingPrompts(msg.params?.sessionId);
      // **A `/btw` side session is read-only and has no card to ask on.** Its permission requests are
      // refused and its questions cancelled here, before any engine handler opens an approval card for a
      // session the reader never sees.
      if (isSideSession(msg.params?.sessionId)) {
        const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
        const reject = options.find((o: any) => /reject/.test(String(o?.kind ?? o?.optionId ?? '')));
        this.trySendJson(
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: reject
              ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
              : { outcome: { outcome: 'cancelled' } },
          },
          this.bootId,
        );
        return;
      }
      void this.handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }

    // 3. DSH runtime HITL question notification bridge (dsh/user_question)
    if (msg.method === 'dsh/user_question' && msg.params) {
      this.touchPendingPrompts(msg.params?.sessionId);
      void this.handleDshQuestionNotification(msg.params);
      return;
    }

    // 4. Server notification (e.g. session/update, cursor/update_todos)
    if (msg.method === 'cursor/update_todos' && msg.params) {
      this.touchPendingPrompts(msg.params?.sessionId);
      if (Array.isArray(msg.params?.todos)) {
        try {
          this.onSessionUpdate?.({
            sessionId: msg.params?.sessionId,
            toolCallId: msg.params?.toolCallId,
            update: {
              sessionUpdate: 'plan',
              entries: msg.params.todos,
              merge: msg.params.merge,
            },
          });
        } catch {
          // Ignore
        }
      }
      return;
    }

    if (msg.method === 'session/update' && msg.params) {
      this.touchPendingPrompts(msg.params?.sessionId);
      // A `/btw` side session's frames are its answer, collected for the side question; they never
      // reach the engine's handler, which would render them into the main conversation's card.
      if (claimSideUpdate(msg.params?.sessionId, msg.params?.update)) return;
      // The AIR adapter strips unchanged `_meta` keys from tool-call updates; re-stamp them so
      // the engine's per-frame reads (tool name, subagent parent, elapsed beats) keep working.
      const params = this.airMetaShim
        ? { ...msg.params, update: this.airMetaShim.apply(msg.params.update) }
        : msg.params;
      try {
        this.onSessionUpdate?.(params);
      } catch (error) {
        this.log?.warn?.(`ACP (${this.name}) onSessionUpdate handler error`, {
          error: String(error?.message ?? error),
        });
      }
      return;
    }

    if (typeof msg.method === 'string' && msg.id === undefined) {
      this.touchPendingPrompts(msg.params?.sessionId);
      // Engine-specific update notifications (Kiro's `_kiro.dev/session/update` carries the update as
      // its params) for a side session are claimed the same way as `session/update`.
      if (isSideSession(msg.params?.sessionId)) {
        claimSideUpdate(msg.params.sessionId, msg.params?.update ?? msg.params);
        return;
      }
      try {
        this.onNotification?.(msg.method, msg.params);
      } catch (error) {
        this.log?.warn?.(`ACP (${this.name}) onNotification handler error`, {
          method: msg.method,
          error: String(error?.message ?? error),
        });
      }
    }
  }

  /**
   * Re-arm the inactivity deadline on in-flight `session/prompt` requests whenever the agent
   * emits streaming updates or interactive RPC queries for that session.
   *
   * @param {string} [sessionId]
   */
  touchPendingPrompts(sessionId?: string) {
    const now = Date.now();
    for (const [, entry] of this.pending) {
      if (
        entry.method === 'session/prompt' &&
        typeof entry.refreshTimer === 'function' &&
        (!sessionId || !entry.sessionId || entry.sessionId === sessionId)
      ) {
        entry.refreshTimer(now);
      }
    }
  }

  /**
   * Cancel a timed-out `session/prompt` on the subprocess; if `session/cancel` does not settle
   * promptly, terminate the wedged subprocess so subsequent turns start on a fresh process.
   *
   * @param {string} [sessionId]
   */
  async recoverTimedOutPrompt(sessionId) {
    if (!this.isAlive()) return;
    const hasOtherActivePrompts = [...this.pending.values()].some(
      (entry) => entry.method === 'session/prompt' && entry.sessionId && entry.sessionId !== sessionId,
    );
    if (!sessionId) {
      if (!hasOtherActivePrompts) this.killProcess();
      return;
    }
    try {
      if (this.cancelAsNotification) {
        // A notification has no reply to wait for, so "settled" is read from the wire instead: a live
        // agent answers the cancel by finishing the prompt (at least one line); a wedged one says nothing.
        const child = this.proc;
        const cancelledAt = Date.now();
        if (!this.trySendJson({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })) {
          if (!hasOtherActivePrompts) this.killProcess();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, this.timedOutCancelSettleMs).unref?.());
        if (this.proc !== child || this.lastLineAt >= cancelledAt) return;
        this.log?.warn?.(`${this.name} did not answer session/cancel after a timed-out prompt; restarting it`, {
          sessionId,
        });
        const othersNow = [...this.pending.values()].some(
          (entry) => entry.method === 'session/prompt' && entry.sessionId && entry.sessionId !== sessionId,
        );
        if (!othersNow) this.killProcess();
      } else {
        await this.rawRequest('session/cancel', { sessionId }, 5_000);
      }
    } catch {
      this.killProcess();
    }
  }

  trySendJson(payload, expectedBootId?) {
    if (expectedBootId !== undefined && this.bootId !== expectedBootId) return false;
    try {
      this.sendJson(payload);
      return true;
    } catch {
      return false;
    }
  }

  sendJson(payload) {
    if (!this.proc?.stdin?.writable) {
      throw new Error(`ACP process (${this.name}) stdin is not writable`);
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  rawRequest(method, params: any = {}, timeoutMs = 60_000, signal?) {
    const id = this.nextRpcId++;
    return new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`ACP (${this.name}) request "${method}" aborted`));
        return;
      }
      let abortGraceTimer;
      const onAbort = () => {
        // Give `session/prompt` a short grace window so `session/cancel` (and `dsh/stop` in DSH) can
        // flush durable events and settle cleanly first; if the subprocess is hung and never responds,
        // force-reject so `turnChains` and `modelHolds` never deadlock.
        if (method === 'session/prompt' && params?.sessionId) {
          if (this.name === 'dsh' && typeof this.dshStop === 'function') {
            void this.dshStop({ sessionId: params.sessionId }).catch(() => {});
          }
          void this.sessionCancel({ sessionId: params.sessionId });
        }
        const graceMs = method === 'session/prompt' ? (this.name === 'dsh' ? 4_000 : 1_200) : 0;
        if (graceMs <= 0) {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          entry.cleanup?.();
          reject(new Error(`ACP (${this.name}) request "${method}" aborted`));
          return;
        }
        abortGraceTimer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          entry.cleanup?.();
          const hasOtherActivePrompts = [...this.pending.values()].some(
            (item) => item.method === 'session/prompt' && item.sessionId && item.sessionId !== params?.sessionId,
          );
          if (!hasOtherActivePrompts) {
            this.killProcess();
          }
          reject(new Error(`ACP (${this.name}) request "${method}" aborted after cancel grace`));
        }, graceMs);
        abortGraceTimer.unref?.();
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const cleanup = () => {
        if (abortGraceTimer) clearTimeout(abortGraceTimer);
        signal?.removeEventListener?.('abort', onAbort);
      };
      let timer;
      let lastArmedAt = Date.now();
      const fireTimeout = () => {
        if (method === 'session/prompt' && this.pendingHitlCount > 0) {
          armTimer();
          return;
        }
        this.pending.delete(id);
        cleanup();
        if (method === 'session/prompt') {
          void this.recoverTimedOutPrompt(params?.sessionId);
        }
        reject(new Error(`ACP (${this.name}) request "${method}" timed out after ${timeoutMs}ms`));
      };
      const armTimer = (now = Date.now()) => {
        if (timeoutMs <= 0) return;
        if (timer) clearTimeout(timer);
        lastArmedAt = now;
        timer = setTimeout(fireTimeout, timeoutMs);
      };
      armTimer();
      const refreshStepMs = Math.min(5_000, Math.max(50, Math.floor(timeoutMs / 4)));
      const entry = {
        resolve,
        reject,
        get timer() {
          return timer;
        },
        refreshTimer: (now = Date.now()) => {
          if (timeoutMs > 0 && now - lastArmedAt >= refreshStepMs) {
            armTimer(now);
          }
        },
        cleanup,
        method,
        ...(typeof params?.sessionId === 'string' ? { sessionId: params.sessionId } : {}),
      };
      this.pending.set(id, entry);
      try {
        this.sendJson({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        if (timer) clearTimeout(timer);
        cleanup();
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async request(method, params: any = {}, timeoutMs = 60_000, signal?) {
    await this.ensureReady();
    return this.rawRequest(method, params, timeoutMs, signal);
  }

  /**
   * @param {{ cwd?: string, mcpServers?: any[], systemPrompt?: string, _meta?: Record<string, any>, signal?: AbortSignal }} [options]
   */
  async sessionNew({ cwd = process.cwd(), mcpServers = [], systemPrompt, _meta, signal }: any = {}) {
    return this.request(
      'session/new',
      {
        cwd,
        mcpServers,
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(_meta ? { _meta } : {}),
      },
      30_000,
      signal,
    );
  }

  async sessionLoad({ sessionId, cwd = process.cwd(), mcpServers = [], systemPrompt, _meta, signal }: any) {
    return this.request(
      'session/load',
      {
        sessionId,
        cwd,
        mcpServers,
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(_meta ? { _meta } : {}),
      },
      30_000,
      signal,
    );
  }

  /**
   * @param {{ sessionId: string, cwd?: string, mcpServers?: any[], systemPrompt?: any, _meta?: Record<string, any>, signal?: AbortSignal }} options
   */
  async sessionResume({ sessionId, cwd = process.cwd(), mcpServers = [], systemPrompt, _meta, signal }: any) {
    return this.request(
      'session/resume',
      {
        sessionId,
        cwd,
        mcpServers,
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(_meta ? { _meta } : {}),
      },
      30_000,
      signal,
    );
  }

  async sessionClose({ sessionId }: any) {
    if (!this.isAlive() || !sessionId) return {};
    return this.rawRequest('session/close', { sessionId }, 10_000);
  }

  /**
   * Stop one background task (the Claude adapter's `_session/async_task/stop`, AIR `asyncTasks`).
   * Returns `{ stopped: boolean }`; `false` means the task had already ended on its own — the
   * caller shows the real terminal state, not an error. Never throws into the click handler.
   */
  async stopBackgroundTask({ sessionId, asyncTaskId }: any): Promise<{ stopped: boolean }> {
    if (!this.isAlive() || !sessionId || !asyncTaskId) return { stopped: false };
    try {
      const result: any = await this.rawRequest('_session/async_task/stop', { sessionId, asyncTaskId }, 15_000);
      return { stopped: result?.stopped === true };
    } catch (error) {
      this.log?.warn?.(`ACP (${this.name}) async task stop failed`, {
        asyncTaskId,
        error: String((error as any)?.message ?? error),
      });
      return { stopped: false };
    }
  }

  /**
   * @param {{ sessionId: string, cwd?: string, mcpServers?: any[], _meta?: Record<string, any>, signal?: AbortSignal }} options
   */
  async sessionFork({ sessionId, cwd = process.cwd(), mcpServers = [], _meta, signal }: any) {
    return this.request(
      'session/fork',
      {
        sessionId,
        cwd,
        mcpServers,
        ...(_meta ? { _meta } : {}),
      },
      30_000,
      signal,
    );
  }

  /**
   * Whether the adapter takes a message into a turn that is already running.
   *
   * Claude Code and Codex advertise it as `_meta.steering.supported` on the initialize result. Kiro CLI
   * v3 accepts `_session/steer` without advertising it (checked against kiro-cli 2.37.1), so it is
   * recognised by name.
   */
  supportsSteering(): boolean {
    const meta = this.initMeta ?? {};
    if (meta?.steering?.supported === true) return true;
    if (this.agentCapabilities?._meta?.steering?.supported === true) return true;
    return this.name === 'kiro' || Boolean(this.extensionMethods?.has('_session/steer'));
  }

  /**
   * Send text into the running turn.
   *
   * Two wire shapes exist and the params carry both. `_session/steering` (Claude Code, Codex) reads
   * `prompt` as content blocks. Kiro's `_session/steer` reads `message` as a plain string and answers
   * `missing or empty message` without it, which is why the steer button used to fail on Kiro.
   *
   * `idleBehavior: promptRequired` stops Claude Code from starting a detached turn when nothing is
   * running; the caller then submits a normal prompt, which owns the turn's lifecycle.
   */
  async sessionSteer({ sessionId, prompt, method }: any) {
    const blocks = Array.isArray(prompt) ? prompt : [{ type: 'text', text: String(prompt ?? '') }];
    const message = blocks
      .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
      .map((block: any) => block.text)
      .join('\n');
    const params = {
      sessionId,
      prompt: blocks,
      message,
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    };
    if (method) {
      return this.request(method, params, 10_000);
    }
    const preferSteer = this.name === 'kiro' || this.extensionMethods?.has('_session/steer');
    const primary = preferSteer ? '_session/steer' : '_session/steering';
    const fallback = preferSteer ? '_session/steering' : '_session/steer';
    try {
      return await this.request(primary, params, 10_000);
    } catch (err: any) {
      if (err?.code === -32601) {
        return await this.request(fallback, params, 10_000);
      }
      throw err;
    }
  }

  async sessionSetConfigOption({ sessionId, configId, value, signal }: any) {
    return this.request('session/set_config_option', { sessionId, configId, value }, 20_000, signal);
  }

  async sessionPrompt({ sessionId, prompt, signal }: any, timeoutMs = 30 * 60_000) {
    return this.request('session/prompt', { sessionId, prompt }, timeoutMs, signal);
  }

  async sessionCancel({ sessionId }: any) {
    if (!this.isAlive()) return;
    this.cancelPendingServerRequests(sessionId);
    try {
      if (this.cancelAsNotification) {
        this.trySendJson({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
        return;
      }
      await this.rawRequest('session/cancel', { sessionId }, 5_000);
    } catch {
      // Cancellation is best-effort
    }
  }

  failAllPending(error) {
    this.pendingHitlCount = 0;
    this.pendingServerRequests.clear();
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanup?.();
      entry.reject(error);
    }
    this.pending.clear();
  }

  killProcess() {
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // Ignore
      }
      this.rl = null;
    }
    if (!this.proc) return;
    const child = this.proc;
    this.proc = null;
    this.readyPromise = null;
    this.failAllPending(new Error(`ACP process (${this.name}) terminated`));
    try {
      child.stdin?.end?.();
    } catch {
      // Ignore
    }
    if (this.spawnImpl === spawn && typeof child.pid === 'number') {
      if (process.platform === 'win32') {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.on('error', () => {});
          killer.unref?.();
        } catch {
          // Ignore
        }
      } else {
        // Recursively terminate child processes (e.g. MCP servers spawned by kiro-cli) on POSIX
        const killDescendants = (ppid: number) => {
          try {
            const out = execFileSync('pgrep', ['-P', String(ppid)], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
              timeout: 1_000,
            });
            for (const line of out.split(/\r?\n/)) {
              const cpid = Number.parseInt(line.trim(), 10);
              if (Number.isInteger(cpid) && cpid > 0 && cpid !== process.pid) {
                killDescendants(cpid);
                try {
                  process.kill(cpid, 'SIGTERM');
                } catch {}
              }
            }
          } catch {
            // pgrep returns exit code 1 when no children match
          }
        };
        killDescendants(child.pid);
      }
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
    const forceTimer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }, 2_000);
    forceTimer.unref?.();
  }

  dispose() {
    this.disposed = true;
    this.failAllPending(new Error(`ACP client (${this.name}) disposed`));
    this.killProcess();
  }
}

Object.assign(AcpClient.prototype, acpServerRequestMethods);

export { extractAcpToolProgress, extractAcpToolResult, normalizeAcpToolCall };
