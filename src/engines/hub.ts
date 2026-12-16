/**
 * Multi-Engine Hub (`EngineHub`) (`src/engines/hub.ts`).
 *
 * Central Multi-Agent Gateway dispatcher that manages ACP-backed Engine Drivers (`dsh`, `cursor`, `claude`,
 * and future engines via `IEngineDriver`), local Agent online/offline detection (`AgentDetector`),
 * and unified `sessionController` / `sessionQuery` / `workspaceRegistry` routing.
 *
 * Strictly aligns event emission with `OutboundBridge` and `HitlBridge`:
 * - `agent/assistant-stream`: `{ agent: { id: sessionId }, frame: { ... } }`
 * - `session/event`: `(session, event)` two-argument signature where `session = { id: sessionId, cwd }`
 * - `approval/request`: Cordis waterfall `(request, next)`
 *
 * @module src/engines/hub
 */

import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { sep } from 'node:path';
import { sameFsPath } from '../gateway/directory-browser.js';
import type { EngineId, IEngineDriver } from '../types/engine.js';
import { ENGINE_IDS, engineOfSession, isExternalEngineSession } from './catalog.js';
import { AntigravityEngine } from './antigravity/index.js';
import { ClaudeEngine } from './claude/index.js';
import { CodexEngine } from './codex/index.js';
import { CursorEngine } from './cursor/index.js';
import { AgentDetector } from './detector.js';
import { DshEngine } from './dsh/index.js';
import { KiroEngine } from './kiro/index.js';
import { PaseoEngine } from './paseo/index.js';
import { QoderEngine } from './qoder/index.js';

const TEMP_ROOTS = [...new Set([tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'].flatMap((dir) => {
  try {
    return [dir, realpathSync(dir)];
  } catch {
    return [dir];
  }
}))];

/** A directory that still exists and is not under a system temp root. */
function isLastingDir(path: string): boolean {
  if (TEMP_ROOTS.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))) return false;
  return existsSync(path);
}

/** Driver class per external engine, in catalog order. DSH is built separately: it needs `hostCtx`. */
const EXTERNAL_DRIVERS: Record<Exclude<EngineId, 'dsh'>, new (options: any) => IEngineDriver> = {
  cursor: CursorEngine,
  claude: ClaudeEngine,
  kiro: KiroEngine,
  codex: CodexEngine,
  qoder: QoderEngine,
  antigravity: AntigravityEngine,
  paseo: PaseoEngine,
};

export class EngineHub {
  [key: string]: any;
  hostCtx: any;
  log: any;
  getConfig: () => Record<string, any>;
  env: NodeJS.ProcessEnv;
  streamListeners: Set<Function>;
  sessionEventListeners: Set<Function>;
  sessionCreatedListeners: Set<Function>;
  authCompletedListeners: Set<Function>;
  approvalListeners: Function[];
  questionListeners: Function[];
  dsh: any;
  cursor: any;
  claude: any;
  kiro: any;
  codex: any;
  qoder: any;
  antigravity: any;
  paseo: any;
  engines: Map<EngineId, IEngineDriver>;
  detector: AgentDetector;
  ctx: any;
  __orphanTimer?: ReturnType<typeof setTimeout>;

  constructor({
    hostCtx,
    log,
    getConfig,
    env = process.env,
    cursorEngine,
    dshEngine,
    claudeEngine,
    kiroEngine,
    codexEngine,
    qoderEngine,
    antigravityEngine,
    paseoEngine,
  }: {
    hostCtx?: any;
    log?: any;
    getConfig: () => Record<string, any>;
    env?: NodeJS.ProcessEnv;
    cursorEngine?: any;
    dshEngine?: any;
    claudeEngine?: any;
    kiroEngine?: any;
    codexEngine?: any;
    qoderEngine?: any;
    antigravityEngine?: any;
    paseoEngine?: any;
  }) {
    this.hostCtx = hostCtx;
    this.log = log;
    this.getConfig = getConfig;
    this.env = env;
    this.streamListeners = new Set<any>();
    this.sessionEventListeners = new Set<any>();
    this.sessionCreatedListeners = new Set<any>();
    this.authCompletedListeners = new Set<any>();
    this.approvalListeners = [];
    this.questionListeners = [];

    const resolveWorkspacePath = async (workspaceId?: string) => {
      if (!workspaceId) return undefined;
      const registry = this.hostCtx?.get?.('workspaceRegistry');
      const direct = registry?.get?.(workspaceId);
      if (direct?.rootPath || direct?.path || direct?.cwd) {
        return direct.rootPath ?? direct.path ?? direct.cwd;
      }
      const list = await Promise.resolve(registry?.list?.()).catch(() => []);
      const found = Array.isArray(list) ? list.find((w: any) => (w.id ?? w.workspaceId) === workspaceId) : undefined;
      return found?.rootPath ?? found?.path ?? found?.cwd;
    };

    const beginWorkspaceTurn = (sessionId: string, cwd?: string) => {
      const changes = this.hostCtx?.get?.('workspaceChanges');
      if (typeof changes?.beginTurn === 'function') {
        return changes.beginTurn(sessionId, cwd);
      }
      return undefined;
    };

    const captureWorkspaceChanges = async (sessionId: string, cwd?: string, seq?: number, options?: any) => {
      const changes = this.hostCtx?.get?.('workspaceChanges');
      if (typeof changes?.capture === 'function') {
        return changes.capture(sessionId, cwd, seq, options);
      }
      return undefined;
    };

    const sharedDriverCallbacks: any = {
      log,
      getConfig,
      env,
      emitStream: (payload: any) => this.emitStream(payload),
      emitSessionEvent: (session: any, event: any) => this.emitSessionEvent(session, event),
      requestApproval: (req: any) => this.dispatchApproval(req),
      requestQuestion: (req: any) => this.dispatchQuestion(req),
      onAuthCompleted: (payload: any) => this.emitAuthCompleted(payload),
      resolveWorkspacePath,
      beginWorkspaceTurn,
      captureWorkspaceChanges,
    };

    this.dsh =
      dshEngine ??
      new DshEngine({
        hostCtx,
        ...sharedDriverCallbacks,
        emitSessionCreated: (session: any) => this.emitSessionCreated(session),
      });

    const injected: Partial<Record<EngineId, any>> = {
      cursor: cursorEngine,
      claude: claudeEngine,
      kiro: kiroEngine,
      codex: codexEngine,
      qoder: qoderEngine,
      antigravity: antigravityEngine,
      paseo: paseoEngine,
    };
    this.engines = new Map<EngineId, IEngineDriver>([['dsh', this.dsh]]);
    for (const [id, Driver] of Object.entries(EXTERNAL_DRIVERS) as [EngineId, new (o: any) => any][]) {
      const driver = injected[id] ?? new Driver(sharedDriverCallbacks);
      // `hub.cursor`, `hub.kiro`, … stay available for callers that address an engine by name.
      this[id] = driver;
      this.engines.set(id, driver);
    }

    this.detector = new AgentDetector({
      getConfig,
      env,
      log,
      isProcessAlive: (id) => Boolean(this.engines.get(id)?.isProcessAlive?.()),
    });

    this.ctx = this.createContextProxy();
    if (hostCtx && typeof hostCtx === 'object') {
      hostCtx.engineHub = this;
    }

    // Pre-load persisted session catalogs on the next tick so the first `/engine` or `/workspace` click
    // never blocks on scanning historical session projection caches.
    setImmediate(() => {
      for (const driver of this.engines.values()) {
        void driver?.ensureLoaded?.().catch(() => {});
      }
    });
    for (const [id, driver] of this.engines) {
      if (id !== 'dsh' && driver) {
        (driver as any).onAuthStatus = (status: any) => this.detector.updateAuthStatus(id, status);
      }
    }
  }

  /** Start a cold session's adapter in the background; see `AcpSessionEngine.prewarmSession`. */
  prewarmSession(sessionId?: string): void {
    if (!sessionId) return;
    try {
      (this.driverForSession(sessionId) as any)?.prewarmSession?.(sessionId);
    } catch {
      // A session no engine claims has nothing to warm.
    }
  }

  /**
   * Warm up the specified engine (or all engines' session stores) in the background.
   */
  warmup(engineId?: EngineId): void {
    if (engineId) {
      const driver = this.engines.get(engineId);
      void driver?.ensureLoaded?.().catch(() => {});
      void driver?.warmup?.().catch(() => {});
      return;
    }
    for (const driver of this.engines.values()) {
      void driver?.ensureLoaded?.().catch(() => {});
    }
  }

  /**
   * Proactively verify authentication for browser-login engines (`cursor` / `kiro`) and auto-launch
   * the system browser when unauthenticated, regardless of whether the user is in P2P or a group chat.
   */
  async ensureInteractiveLogin(engineId?: EngineId | string) {
    if (!engineId) return { authenticated: true };
    if (this.env?.NODE_ENV === 'test' || process.env.NODE_ENV === 'test') {
      const driver: any = this.engines.get(engineId as EngineId);
      if (driver?.spawnImpl === undefined || driver?.spawnImpl?.name === 'spawn') {
        return { authenticated: true };
      }
    }
    const status = this.engineStatus(engineId as EngineId);
    if (status?.installed === false || status?.online === false) {
      return { authenticated: true };
    }
    const driver: any = this.engines.get(engineId as EngineId);
    if (typeof driver?.ensureInteractiveLogin === 'function') {
      return await driver.ensureInteractiveLogin();
    }
    return { authenticated: true };
  }

  /**
   * Fill an engine's model catalog in the background when it is still incomplete.
   *
   * Engines whose catalog comes from an adapter session (Qoder, Kiro, Codex) otherwise show a
   * placeholder until the first message. Called when an engine is picked and when a login completes.
   */
  refreshCatalog(engineId?: EngineId | string): void {
    if (!engineId || engineId === 'dsh') return;
    const driver: any = this.engines.get(engineId as EngineId);
    if (typeof driver?.refreshCatalog !== 'function') return;
    void Promise.resolve(driver.ensureLoaded?.())
      .then(() => (driver.catalogIncomplete?.() === false ? false : driver.refreshCatalog()))
      .catch(() => {});
  }

  emitAuthCompleted(payload: Record<string, any>): void {
    for (const listener of this.authCompletedListeners) {
      try {
        void listener(payload);
      } catch (error: any) {
        this.log?.warn?.('engine auth-completed listener threw', { error: String(error?.message ?? error) });
      }
    }
  }
  engineStatuses() {
    return this.detector.snapshot();
  }

  /**
   * Return live status for a single engine.
   */
  engineStatus(engineId: EngineId) {
    return this.detector.statusOf(engineId);
  }

  /**
   * Re-probe before acting on a status, since the user may have just installed or logged in.
   */
  refreshEngineStatus(engineId: EngineId) {
    if (engineId) {
      return this.detector.probeOne(engineId);
    }
    this.detector.probeAll();
    return this.detector.statusOf(engineId);
  }

  /**
   * Resolve which engine ID should be used for a chat or session.
   */
  resolveEngine({ sessionId, chatEngine }: { sessionId?: string; chatEngine?: string } = {}): EngineId {
    if (sessionId && isExternalEngineSession(sessionId)) {
      return engineOfSession(sessionId);
    }
    if (chatEngine && ENGINE_IDS.includes(chatEngine as EngineId)) {
      return chatEngine as EngineId;
    }
    const configured = this.getConfig()?.defaultEngine;
    const preferred: EngineId =
      configured && ENGINE_IDS.includes(configured as EngineId) ? (configured as EngineId) : 'dsh';
    const states = this.detector?.states;
    const preferredStatus = states?.get?.(preferred);
    if (preferredStatus && preferredStatus.checkedAt > 0 && !preferredStatus.online) {
      for (const id of ENGINE_IDS) {
        if (id !== preferred && states?.get?.(id)?.online) {
          return id;
        }
      }
    }
    return preferred;
  }

  /**
   * Look up the Engine Driver that owns a given session ID.
   */
  driverForSession(sessionId: unknown): IEngineDriver {
    const id = engineOfSession(sessionId);
    return this.engines.get(id) ?? this.dsh;
  }

  emitStream(payload: any): void {
    for (const listener of this.streamListeners) {
      try {
        void listener(payload);
      } catch (error: any) {
        this.log?.warn?.('engine stream listener threw', { error: String(error?.message ?? error) });
      }
    }
  }

  /**
   * Emit `session/event` with the standard two-argument `(session, event)` contract required by `OutboundBridge`.
   */
  emitSessionEvent(session: Record<string, any>, event: Record<string, any>): void {
    for (const listener of this.sessionEventListeners) {
      try {
        void listener(session, event);
      } catch (error: any) {
        this.log?.warn?.('engine session event listener threw', { error: String(error?.message ?? error) });
      }
    }
  }

  /**
   * Emit `session/created` when a session is created in DeepSeek Harness Desktop or an engine driver.
   */
  emitSessionCreated(session: Record<string, any>): void {
    for (const listener of this.sessionCreatedListeners) {
      try {
        void listener(session);
      } catch (error: any) {
        this.log?.warn?.('engine session created listener threw', { error: String(error?.message ?? error) });
      }
    }
  }

  /**
   * Dispatch an `approval/request` waterfall across registered listeners (`HitlBridge`).
   */
  async dispatchApproval(request: Record<string, any>): Promise<string> {
    const normalized =
      request && typeof request === 'object' && !request.agent?.id && request.sessionId
        ? {
            ...request,
            agent: { id: request.sessionId },
            requestId: request.requestId ?? request.id ?? request.toolCallId,
          }
        : request;
    const handlers: any[] = [...this.approvalListeners];
    let index = 0;
    const next = async (): Promise<string> => {
      if (index >= handlers.length) return 'allowed-once';
      const fn = handlers[index++];
      return await fn(normalized, next);
    };
    return await next();
  }

  /**
   * Dispatch a `user-questions/request` waterfall across registered listeners (`HitlBridge`).
   */
  async dispatchQuestion(request: Record<string, any>): Promise<{ answers: any[] }> {
    const normalized =
      request && typeof request === 'object' && !request.agent?.id && request.sessionId
        ? {
            ...request,
            agent: { id: request.sessionId },
            requestId: request.requestId ?? request.id ?? request.toolCallId,
          }
        : request;
    const handlers: any[] = [...this.questionListeners];
    let index = 0;
    const next = async (): Promise<{ answers: any[] }> => {
      if (index >= handlers.length) return { answers: [] };
      const fn = handlers[index++];
      return await fn(normalized, next);
    };
    return await next();
  }

  /**
   * Wrap `sessionController` so every registered Engine Driver is routed
   * transparently through one unified controller surface.
   */
  wrapController(hostController: any) {
    const hub = this;
    const base = hostController ?? {};
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'create') {
          return async (request: Record<string, any> = {}) => {
            const wantedEngine = hub.resolveEngine({ chatEngine: request?.engine });
            const driver = hub.engines.get(wantedEngine) ?? hub.dsh;
            return driver.create(request);
          };
        }
        if (prop === 'cancel') {
          if (typeof target.cancel !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return (request: Record<string, any> = {}) => {
            const owner = engineOfSession(request?.sessionId);
            if (owner === 'dsh') return hub.dsh.abort(request?.sessionId);
            const cancelled = hub.driverForSession(request?.sessionId).abort(request?.sessionId);
            return { accepted: true, cancelled };
          };
        }
        if (prop === 'prompt' || prop === 'promptWithTurnHook') {
          // The signal is forwarded rather than dropped: the router bounds submission with it, and the
          // native DSH Host honours it. ACP engines admit locally and resolve before it could fire.
          return async (request: Record<string, any> = {}, signal?: AbortSignal, onPromptTurn?: (queued?: boolean) => void) =>
            hub.driverForSession(request?.sessionId).prompt(request, signal, onPromptTurn);
        }
        if (prop === 'resolveAgent') {
          return async (sessionId: string) => {
            if (isExternalEngineSession(sessionId) || !hub.dsh.hasNativeHost()) {
              return { agent: { id: sessionId, sessionId } };
            }
            return typeof target.resolveAgent === 'function'
              ? target.resolveAgent(sessionId)
              : { agent: { id: sessionId } };
          };
        }
        if (prop === 'inspect') {
          if (typeof target.inspect !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return async (sessionId: string) => hub.driverForSession(sessionId).inspect(sessionId);
        }
        if (prop === 'list') {
          if (typeof target.list !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return async (request: Record<string, any> = {}) => {
            const { refreshHistory, ...nativeRequest } = request;
            const wantEngine = nativeRequest.engine;
            const listed =
              typeof target.list === 'function' && !target.isStandalone && (!wantEngine || wantEngine === 'dsh')
                ? await target.list(nativeRequest)
                : { items: [] };
            const items = Array.isArray(listed?.items) ? [...listed.items] : [];
            for (const [engineId, driver] of hub.engines.entries()) {
              if (!driver) continue;
              if (engineId === 'dsh' && hub.dsh.hasNativeHost()) continue;
              if (!wantEngine || wantEngine === engineId) {
                const driverItems = await driver.projections({ refreshHistory: refreshHistory === true });
                for (const item of driverItems ?? []) {
                  items.push({
                    sessionId: item.sessionId,
                    title: item.title,
                    updatedAt: Date.parse(String(item.updatedAt ?? '')) || Date.now(),
                    running: Boolean(item.activeTurnId),
                    blank: !item.messageCount,
                    cwd: item.cwd,
                  });
                }
              }
            }
            return { ...(listed ?? {}), items };
          };
        }
        if (prop === 'projections') {
          if (typeof target.projections !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return async (request: any) => {
            const reqSessionId = typeof request === 'object' ? request?.sessionId : undefined;
            if (reqSessionId) {
              if (isExternalEngineSession(reqSessionId) || !hub.dsh.hasNativeHost()) {
                return {
                  values: {
                    inbox: { 'next-turn': hub.driverForSession(reqSessionId).queuedMessages(reqSessionId) },
                  },
                };
              }
              if (typeof target.projections === 'function') {
                return target.projections(request);
              }
            }
            const dshList = await hub.dsh.projections();
            if (!Array.isArray(dshList)) return dshList;
            const merged: any[] = [...dshList];
            for (const [engineId, driver] of hub.engines.entries()) {
              if (engineId === 'dsh' || !driver) continue;
              if ((driver.sessions?.size ?? 0) > 0 || driver.loaded) {
                const extra = await driver.projections();
                if (Array.isArray(extra)) merged.push(...extra);
              }
            }
            return merged;
          };
        }
        if (prop === 'rename') {
          if (typeof target.rename !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return async (sessionId: any, title?: string) => {
            const id = typeof sessionId === 'object' ? sessionId?.sessionId : sessionId;
            if (isExternalEngineSession(id)) {
              const resolvedTitle = title ?? sessionId?.title;
              await hub.driverForSession(id).rename(id, resolvedTitle);
              return { title: resolvedTitle };
            }
            return hub.dsh.rename(sessionId, title);
          };
        }
        if (prop === 'archive') {
          if (typeof target.archive !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return async (sessionId: any, options?: Record<string, any>) =>
            hub.driverForSession(sessionId).archive(sessionId, options);
        }
        if (prop === 'selectModel') {
          if (typeof target.selectModel !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return async (sessionId: any, selection?: any) => {
            const id = typeof sessionId === 'object' ? sessionId?.sessionId : sessionId;
            if (isExternalEngineSession(id)) {
              return hub.driverForSession(id).selectModel(id, selection ?? sessionId);
            }
            return hub.dsh.selectModel(sessionId, selection);
          };
        }
        if (prop === 'modelCatalog') {
          if (typeof target.modelCatalog !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return async (options?: any) => {
            const sessionId = typeof options === 'object' ? options?.sessionId : options;
            const engineId = sessionId
              ? engineOfSession(sessionId)
              : ((hub.getConfig?.()?.defaultEngine || 'dsh') as EngineId);
            if (engineId === 'cursor') {
              const models = await hub.cursor.fetchModelCatalog();
              const defModel =
                hub.cursor.persistedDefaultModel || hub.getConfig?.()?.cursorModel || 'auto';
              const defEffort = hub.cursor.resolveModelDefaultEffort?.(defModel);
              const defContext = hub.cursor.resolveModelDefaultContext?.(defModel);
              return {
                groups: [
                  {
                    id: 'cursor',
                    name: 'Cursor',
                    models,
                  },
                ],
                default: {
                  provider: 'cursor',
                  model: defModel,
                  ...(defEffort ? { reasoningEffort: defEffort } : {}),
                  ...(defContext ? { contextOption: defContext } : {}),
                },
                failures: [],
              };
            }
            if (engineId !== 'dsh') {
              const driver = hub.engines.get(engineId);
              if (driver) return driver.fetchModelCatalog(sessionId);
            }
            if (typeof target.modelCatalog === 'function' && !target.isStandalone) {
              return target.modelCatalog();
            }
            await hub.dsh.ensureLoaded();
            return hub.dsh.fetchModelCatalog();
          };
        }
        if (prop === 'updateQueue') {
          if (typeof target.updateQueue !== 'function' && hostController && !hostController.isStandalone) {
            return undefined;
          }
          return async (request: Record<string, any> = {}) => {
            if (isExternalEngineSession(request?.sessionId)) {
              return hub.driverForSession(request?.sessionId).updateQueue(request);
            }
            return hub.dsh.updateQueue(request);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /**
   * Wrap `sessionQuery` when present so `observeSession` and `readTitleSnapshots` route to the owning Engine Driver.
   */
  wrapSessionQuery(hostQuery: any) {
    if (!hostQuery) return undefined;
    const hub = this;
    return new Proxy(hostQuery, {
      get(target, prop, receiver) {
        if (prop === 'observeSession' && (typeof target.observeSession === 'function' || target.isStandalone)) {
          return async (sessionId: string, options?: Record<string, any>) =>
            hub.driverForSession(sessionId).observeSession(sessionId, options);
        }
        if (
          prop === 'readTitleSnapshots' &&
          (typeof target.readTitleSnapshots === 'function' || target.isStandalone)
        ) {
          return async (sessionIds: string[] = []) => {
            const grouped = new Map<EngineId, string[]>();
            for (const id of sessionIds) {
              const owner = engineOfSession(id);
              const bucket = grouped.get(owner) ?? [];
              bucket.push(id);
              grouped.set(owner, bucket);
            }
            const batches = await Promise.all(
              [...grouped.entries()].map(([engineId, ids]: any) => {
                const driver = hub.engines.get(engineId) ?? hub.dsh;
                // A driver without the hook must not fail the batch: `Promise.all` would reject the
                // whole call and every engine's titles in that page would render as raw ids.
                return ids.length > 0 && typeof driver?.readTitleSnapshots === 'function'
                  ? driver.readTitleSnapshots(ids)
                  : [];
              }),
            );
            const byId = new Map<string, any>();
            for (const batch of batches) {
              for (const row of batch ?? []) {
                if (row?.sessionId) byId.set(row.sessionId, row);
              }
            }
            return sessionIds.map((id) => byId.get(id)).filter(Boolean);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /**
   * Wrap `workspaceRegistry` when present so `archiveSession` / `unarchiveSession` route
   * sessions to their owning Engine Driver.
   */
  wrapWorkspaceRegistry(hostRegistry: any) {
    if (!hostRegistry) return undefined;
    const hub = this;
    return new Proxy(hostRegistry, {
      get(target, prop, receiver) {
        if (prop === 'list' && typeof target.list === 'function') {
          return () => {
            const allRecords: any[] = [];
            for (const [engineId, driver] of hub.engines.entries()) {
              if (!driver?.sessions) continue;
              if (engineId === 'dsh' && hub.dsh.hasNativeHost()) continue;
              allRecords.push(...driver.sessions.values());
            }
            if (typeof target.ensurePath === 'function') {
              const uniqueCwds = new Set<string>();
              for (const rec of allRecords) {
                if (rec.archived || rec.isSubagent || !rec.cwd) continue;
                // Sessions imported from local history surface their directory too, otherwise
                // they never appear in `/resume`. Gone or temp directories are not worth a workspace;
                // a workspace the user removed stays removed (`ensurePath` honors `removedPaths`).
                if (rec.external && !rec.touched && !isLastingDir(rec.cwd)) continue;
                uniqueCwds.add(rec.cwd);
              }
              for (const cwd of uniqueCwds) {
                target.ensurePath(cwd);
              }
            }
            const rawList = target.list() ?? [];
            return rawList.map((ws: any) => {
              const sessionIds = Array.isArray(ws.sessionIds) ? [...ws.sessionIds] : [];
              for (const rec of allRecords) {
                if (
                  !rec.archived &&
                  !rec.isSubagent &&
                  sameFsPath(rec.cwd, ws.path) &&
                  !sessionIds.includes(rec.sessionId)
                ) {
                  sessionIds.push(rec.sessionId);
                }
              }
              return { ...ws, sessionIds };
            });
          };
        }
        if (prop === 'archiveSession') {
          return async (sessionId: string, options?: Record<string, any>) => {
            if (isExternalEngineSession(sessionId)) {
              return hub.driverForSession(sessionId).archive(sessionId);
            }
            if (!hub.dsh.hasNativeHost()) {
              return hub.dsh.archive(sessionId, options);
            }
            return target.archiveSession(sessionId, options);
          };
        }
        if (prop === 'unarchiveSession') {
          return async (sessionId: string) => {
            if (isExternalEngineSession(sessionId)) {
              return hub.driverForSession(sessionId).unarchive?.(sessionId);
            }
            if (!hub.dsh.hasNativeHost()) {
              return hub.dsh.unarchive?.(sessionId);
            }
            return target.unarchiveSession?.(sessionId);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /**
   * Compact a session's context via its owning Engine Driver's native compaction.
   */
  async compactSession(sessionId: string, signal?: AbortSignal) {
    if (!sessionId) return null;
    return this.driverForSession(sessionId).compactSession(sessionId, signal);
  }

  /**
   * Rewind a session's conversation history by `steps` turns (or to `targetTurnIndex`) and
   * optionally restore workspace files modified during those turns.
   */
  async rewindSession(
    sessionId: string,
    {
      steps = 1,
      targetTurnIndex,
      restoreFiles = true,
    }: { steps?: number; targetTurnIndex?: number; restoreFiles?: boolean } = {},
  ) {
    if (!sessionId) return { rewound: false };
    const wsChanges = this.hostCtx?.get?.('workspaceChanges');
    const driver = this.driverForSession(sessionId);
    const rec = driver?.sessions?.get?.(sessionId);
    const cwd = rec?.cwd;

    const engineRes = await driver.rewindSession(sessionId, {
      steps,
      targetTurnIndex,
      restoreFiles,
    });

    let restoredFiles = Number(engineRes?.restoredFiles ?? 0);
    // An engine that restored files itself (Qoder `/rewind`) must not have them restored twice.
    if (restoreFiles && !engineRes?.nativeFileRestore && typeof wsChanges?.restoreToTurn === 'function') {
      const wsRestore = await wsChanges
        .restoreToTurn(sessionId, { steps, targetTurnIndex, cwd })
        .catch(() => ({ restoredFiles: 0 }));
      restoredFiles += Number(wsRestore?.restoredFiles ?? 0);
    }
    if (
      engineRes?.sessionId &&
      engineRes.sessionId !== sessionId &&
      typeof wsChanges?.cloneSessionSnapshots === 'function'
    ) {
      wsChanges.cloneSessionSnapshots(sessionId, engineRes.sessionId);
    }

    return {
      rewound: Boolean(engineRes?.rewound),
      sessionId: engineRes?.sessionId || sessionId,
      restoredFiles,
    };
  }

  /**
   * Wrap `compaction` so external engine sessions and standalone DSH sessions route to their
   * respective native ACP engine compaction while embedded DSH Host sessions continue
   * to use the Host's native `compaction.compactNow(agent, signal)`.
   */
  wrapCompaction(hostCompaction: any) {
    const hub = this;
    const base = hostCompaction && typeof hostCompaction === 'object' ? hostCompaction : {};
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'compactNow') {
          return async (agent: any, signal?: AbortSignal) => {
            const sessionId =
              typeof agent === 'string' ? agent : (agent?.sessionId ?? agent?.id ?? agent?.session?.id);
            if (sessionId && isExternalEngineSession(sessionId)) {
              return hub.driverForSession(sessionId).compactSession(sessionId, signal);
            }
            if (!hub.dsh.hasNativeHost() && sessionId) {
              return hub.dsh.compactSession(sessionId, signal);
            }
            if (typeof target.compactNow === 'function') {
              return target.compactNow(agent, signal);
            }
            return sessionId ? hub.compactSession(sessionId, signal) : null;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /**
   * Wrap `goals` so standalone DSH sessions (Desktop RPC or ACP subprocess) support reading,
   * pausing, and resuming goals on Feishu streaming cards while external engines return `undefined`
   * and embedded DSH Host sessions delegate directly to the Host's `goals` service.
   */
  wrapGoals(hostGoals: any) {
    const hub = this;
    const base = hostGoals && typeof hostGoals === 'object' ? hostGoals : {};
    const sessionIdOf = (agent: any) =>
      typeof agent === 'string' ? agent : (agent?.sessionId ?? agent?.id ?? agent?.session?.id);
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return (agent: any) => {
            const sessionId = sessionIdOf(agent);
            if (sessionId && isExternalEngineSession(sessionId)) return undefined;
            if (!hub.dsh.hasNativeHost() && sessionId) {
              return hub.dsh.getGoal?.(sessionId);
            }
            return typeof target.get === 'function' ? target.get(agent) : undefined;
          };
        }
        if (prop === 'pause' || prop === 'resume') {
          return (agent: any, ref: any) => {
            const sessionId = sessionIdOf(agent);
            if (sessionId && isExternalEngineSession(sessionId)) {
              throw new Error('当前引擎不支持目标控制');
            }
            if (!hub.dsh.hasNativeHost() && sessionId) {
              return hub.dsh.actOnGoal?.(sessionId, prop, ref);
            }
            if (typeof target[prop] === 'function') {
              return target[prop](agent, ref);
            }
            throw new Error('这个部署没有启用目标服务');
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /** `cursorEngine` → the Cursor driver, and so on for every registered engine. */
  engineByContextName(name: string): IEngineDriver | undefined {
    if (!name.endsWith('Engine')) return undefined;
    return this.engines.get(name.slice(0, -'Engine'.length) as EngineId);
  }

  createContextProxy() {
    const hub = this;
    const hostCtx = this.hostCtx ?? {};
    return new Proxy(hostCtx, {
      get(target, prop, receiver) {
        if (prop === 'engineHub') return hub;
        const direct = typeof prop === 'string' ? hub.engineByContextName(prop) : undefined;
        if (direct) return direct;
        if (prop === 'get') {
          return (name: string) => {
            if (name === 'engineHub') return hub;
            const named = hub.engineByContextName(name);
            if (named) return named;
            const raw = target.get?.(name);
            if (name === 'sessionController') {
              if (!raw && target.get) return undefined;
              return hub.wrapController(raw);
            }
            if (name === 'sessionQuery') {
              return hub.wrapSessionQuery(raw);
            }
            if (name === 'workspaceRegistry') {
              return hub.wrapWorkspaceRegistry(raw);
            }
            if (name === 'compaction') {
              if (!raw && target.get && hub.dsh.hasNativeHost()) return undefined;
              return hub.wrapCompaction(raw);
            }
            if (name === 'goals') {
              if (!raw && target.get && hub.dsh.hasNativeHost()) return undefined;
              return hub.wrapGoals(raw);
            }
            return raw;
          };
        }
        if (prop === 'on') {
          return (event: string, handler: Function, options?: { prepend?: boolean; global?: boolean }) => {
            const offHost = target.on?.(event, handler, options);
            if (event === 'agent/assistant-stream') {
              hub.streamListeners.add(handler);
              return () => {
                hub.streamListeners.delete(handler);
                offHost?.();
              };
            }
            if (event === 'session/event') {
              hub.sessionEventListeners.add(handler);
              return () => {
                hub.sessionEventListeners.delete(handler);
                offHost?.();
              };
            }
            if (event === 'session/created') {
              hub.sessionCreatedListeners.add(handler);
              return () => {
                hub.sessionCreatedListeners.delete(handler);
                offHost?.();
              };
            }
            if (event === 'engine/auth-completed') {
              hub.authCompletedListeners.add(handler);
              return () => {
                hub.authCompletedListeners.delete(handler);
              };
            }
            if (event === 'approval/request') {
              if (options?.prepend) hub.approvalListeners.unshift(handler);
              else hub.approvalListeners.push(handler);
              return () => {
                const idx = hub.approvalListeners.indexOf(handler);
                if (idx >= 0) hub.approvalListeners.splice(idx, 1);
                offHost?.();
              };
            }
            if (event === 'user-questions/request') {
              if (options?.prepend) hub.questionListeners.unshift(handler);
              else hub.questionListeners.push(handler);
              return () => {
                const idx = hub.questionListeners.indexOf(handler);
                if (idx >= 0) hub.questionListeners.splice(idx, 1);
                offHost?.();
              };
            }
            return offHost;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  hasActiveTurns(): boolean {
    for (const driver of this.engines.values()) {
      if ((driver?.activeTurns?.size ?? 0) > 0 || (driver?.turnChains?.size ?? 0) > 0) {
        return true;
      }
    }
    return false;
  }

  isTurnActive(sessionId?: string): boolean {
    if (!sessionId) return false;
    for (const driver of this.engines.values()) {
      if (driver?.activeTurns?.has(sessionId) || driver?.turnChains?.has(sessionId)) {
        return true;
      }
    }
    return false;
  }

  rebind({ hostCtx, log, getConfig }: { hostCtx?: any; log?: any; getConfig: () => Record<string, any> }): void {
    this.hostCtx = hostCtx;
    this.log = log;
    this.getConfig = getConfig;
    for (const [engineId, driver] of this.engines.entries()) {
      if (!driver) continue;
      if (engineId === 'dsh') driver.hostCtx = hostCtx;
      driver.log = log;
      driver.getConfig = getConfig;
    }
    if (this.detector) {
      this.detector.getConfig = getConfig;
      this.detector.log = log;
      this.detector.start();
    }
    this.ctx = this.createContextProxy();
    if (hostCtx && typeof hostCtx === 'object') {
      hostCtx.engineHub = this;
    }
  }

  dispose(): void {
    if (this.__orphanTimer) {
      clearTimeout(this.__orphanTimer);
      this.__orphanTimer = undefined;
    }
    this.detector.stop();
    for (const driver of this.engines.values()) {
      driver?.dispose?.();
    }
  }
}
