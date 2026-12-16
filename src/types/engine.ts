/**
 * Multi-Engine domain types and unified `IEngineDriver` contract.
 *
 * Designed for plug-and-play extensibility across `dsh`, `cursor`, `claude`,
 * and upcoming engines (`codex`, `opencode`, `pi`).
 *
 * @module src/types/engine
 */

import type { LogLevel } from './config.js';

export type EngineId = 'dsh' | 'cursor' | 'claude' | 'kiro' | 'codex' | 'qoder' | 'antigravity' | 'paseo';

export interface Logger {
  readonly level: LogLevel | string;
  setLevel(next: LogLevel | string): string;
  error(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  debug(message: string, meta?: unknown): void;
  scope(name: string): Logger;
}

/** Hints `formatEngineError` shows for one engine; any field left out falls back to the generic wording. */
export interface EngineDiagnosticHints {
  /** Model-not-found step 2. `{model}` is replaced by the quoted model name, or nothing. */
  modelFix?: string;
  /** Local gateway / proxy refused the connection. */
  gatewayFix?: string;
  /** Login missing or expired: the headline and the fix. */
  authTitle?: string;
  authFix?: string;
  /** Whether the auth hint quotes the raw error. */
  authShowsRaw?: boolean;
}

export interface EngineCatalogItem {
  id: EngineId;
  /** Full product name, also the Feishu group tag name. */
  name: string;
  description: string;
  /** Public session id prefix; empty for the built-in DSH engine. */
  prefix: string;
  /** Short label for tight card headers. */
  shortName: string;
  /** Logo key in the vendor icon set. */
  vendorKey: string;
  /** Card header pill color while this engine is active. */
  pillColor: string;
  /** Header tag color on streaming cards. */
  tagColor: string;
  /** Logs in through a browser the gateway opens on the host machine. */
  browserLogin?: boolean;
  /** Switching to it is refused while its probe says offline. */
  requiresOnline?: boolean;
  /** Engines whose skill directories come right after its own, before the catalog order. */
  skillAffinity?: EngineId[];
  diagnostics?: EngineDiagnosticHints;
}

export interface EngineSetupStep {
  text: string;
  command?: string;
}

export interface EngineStatus {
  id: EngineId | string;
  name: string;
  label: string;
  protocol: 'acp' | string;
  online: boolean;
  installed: boolean;
  authenticated: boolean;
  version?: string;
  /** Version of the ACP adapter, kept separate from the agent CLI's version. */
  adapterVersion?: string;
  binary?: string;
  adapterEntry?: string;
  patchPath?: string;
  reason?: string;
  detail: string;
  problem?: string;
  setupSteps?: EngineSetupStep[];
  processRunning?: boolean;
  checkedAt: number;
  [key: string]: any;
}

export interface SessionProjection {
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: string | number;
  createdAt?: string | number;
  activeTurnId?: string | null;
  messageCount?: number;
  archived?: boolean;
  external?: boolean;
  touched?: boolean;
  model?: string;
  [key: string]: any;
}

export interface TitleSnapshot {
  sessionId: string;
  title?: string;
  updatedAt?: number;
  [key: string]: any;
}

export interface RewindResult {
  rewound: boolean;
  sessionId?: string;
  restoredFiles?: number;
  [key: string]: any;
}

/**
 * Standard Engine Driver Contract (`IEngineDriver`).
 *
 * Every registered engine in `EngineHub` (`dsh`, `cursor`, `claude`, and future `codex` / `opencode` / `pi`)
 * implements this unified interface so `EngineHub` can route session lifecycle, streaming turns,
 * model selection, compaction, and history rewind without engine-specific `if/else` branches.
 */
export interface IEngineDriver {
  readonly id?: EngineId | string;
  sessions?: Map<string, any>;
  activeTurns?: Map<string, any>;
  turnChains?: Map<string, any>;
  loaded?: boolean;
  log?: any;
  getConfig?: () => Record<string, any>;
  hostCtx?: any;

  ensureLoaded?(): Promise<void>;
  warmup?(): Promise<void>;
  isProcessAlive?(): boolean;
  hasNativeHost?(): boolean;

  create(request?: Record<string, any>): Promise<any>;
  prompt(request?: Record<string, any>, signal?: AbortSignal, onPromptTurn?: (queued?: boolean) => void): Promise<any>;
  abort(sessionId?: string): any;
  inspect(sessionId: string): Promise<any>;
  projections(options?: { refreshHistory?: boolean }): Promise<SessionProjection[] | any>;
  queuedMessages(sessionId: string): any[];

  rename(sessionId: any, title?: string): Promise<any>;
  archive(sessionId: any, options?: Record<string, any>): Promise<any>;
  unarchive?(sessionId: string): Promise<any>;

  selectModel(sessionId: any, selection?: any): Promise<any>;
  fetchModelCatalog(sessionId?: string): Promise<any>;
  updateQueue(request?: Record<string, any>): Promise<any>;

  observeSession(sessionId: string, options?: Record<string, any>): Promise<any>;
  readTitleSnapshots(sessionIds: string[]): Promise<TitleSnapshot[]>;

  compactSession(sessionId: string, signal?: AbortSignal): Promise<any>;
  rewindSession(
    sessionId: string,
    options?: { steps?: number; targetTurnIndex?: number; restoreFiles?: boolean },
  ): Promise<RewindResult | any>;

  dispose?(): void;
}
