/**
 * Local Agent Product Detector & Online/Offline State Machine (`src/engines/detector.ts`).
 *
 * Coordinates per-engine probes (`dsh/probe.ts`, `cursor/probe.ts`, `claude/probe.ts`)
 * and maintains live `online` / `offline` health status for Feishu `/engine`, `/status`, and `/doctor` cards.
 *
 * @module src/engines/detector
 */

import type { EngineId, EngineStatus } from '../types/engine.js';
import {
  claudeSetupSteps,
  DEFAULT_CLAUDE_BINS,
  formatClaudeSetup,
  inspectClaudeCredentials,
  parseClaudeEnvList,
  probeClaudeAgent,
  readClaudeSettingsSync,
  resolveClaudeAdapterEntry,
} from './claude/probe.js';
import {
  codexSetupSteps,
  DEFAULT_CODEX_BINS,
  formatCodexSetup,
  inspectCodexCredentials,
  probeCodexAgent,
  resolveCodexAdapterEntry,
} from './codex/probe.js';
import { nodeUpgradeSteps, resolveExecutable, warmVersionAsync } from './contract.js';
import { DEFAULT_CURSOR_BINS, probeCursorAgent } from './cursor/probe.js';
import { DEFAULT_DSH_BINS, probeDshAgent, resolveDshPatchPath } from './dsh/probe.js';
import { DEFAULT_KIRO_BINS, formatKiroSetup, kiroSetupSteps, probeKiroAgent } from './kiro/probe.js';
import { DEFAULT_ANTIGRAVITY_BINS, probeAntigravityAgent } from './antigravity/probe.js';
import { probePaseoAgent } from './paseo/probe.js';
import { DEFAULT_QODER_BINS, probeQoderAgent } from './qoder/probe.js';

interface ProbeSpec {
  /** Config key, then env vars, naming an explicit binary. */
  binKeys: { config: string; env: string[] };
  probe: (input: Record<string, any>) => EngineStatus;
  /** Binaries the async warm-up resolves before probing; omitted engines are not warmed. */
  warm?: { bins: string[]; timeoutMs: number };
  /** Extra probe input taken from config. */
  extra?: (cfg: Record<string, any>) => Record<string, any>;
}

/**
 * How each engine is probed. `probeAll`, `probeOne`, live auth updates and the async warm-up all
 * read this table, so an engine is described once.
 */
const PROBES: Record<EngineId, ProbeSpec> = {
  dsh: {
    binKeys: { config: 'dshBin', env: ['DSH_BIN'] },
    probe: probeDshAgent,
    warm: { bins: DEFAULT_DSH_BINS, timeoutMs: 3_000 },
  },
  cursor: {
    binKeys: { config: 'cursorBin', env: ['CURSOR_BIN'] },
    probe: probeCursorAgent,
    warm: { bins: DEFAULT_CURSOR_BINS, timeoutMs: 4_000 },
  },
  claude: {
    binKeys: { config: 'claudeBin', env: ['CLAUDE_BIN', 'CLAUDE_CODE_EXECUTABLE'] },
    probe: probeClaudeAgent,
    warm: { bins: DEFAULT_CLAUDE_BINS, timeoutMs: 4_000 },
    extra: (cfg) => ({ claudeEnv: cfg.claudeEnv }),
  },
  kiro: {
    binKeys: { config: 'kiroBin', env: ['KIRO_BIN', 'KIRO_CLI_PATH'] },
    probe: probeKiroAgent,
    warm: { bins: DEFAULT_KIRO_BINS, timeoutMs: 4_000 },
  },
  codex: {
    binKeys: { config: 'codexBin', env: ['CODEX_BIN', 'CODEX_PATH'] },
    probe: probeCodexAgent,
    warm: { bins: DEFAULT_CODEX_BINS, timeoutMs: 4_000 },
  },
  qoder: {
    binKeys: { config: 'qoderBin', env: ['QODER_BIN'] },
    probe: probeQoderAgent,
    warm: { bins: DEFAULT_QODER_BINS, timeoutMs: 4_000 },
  },
  antigravity: {
    binKeys: { config: 'antigravityBin', env: ['ANTIGRAVITY_BIN', 'AGY_BIN'] },
    probe: probeAntigravityAgent,
    warm: { bins: DEFAULT_ANTIGRAVITY_BINS, timeoutMs: 4_000 },
  },
  paseo: {
    binKeys: { config: 'paseoUrl', env: ['PASEO_WS_URL'] },
    probe: probePaseoAgent,
    extra: (cfg) => ({ config: cfg }),
  },
};

const PROBED_IDS = Object.keys(PROBES) as EngineId[];

/**
 * Periodic and on-demand detector for all local ACP agent products.
 */
export class AgentDetector {
  [key: string]: any;
  getConfig?: () => Record<string, any>;
  env: NodeJS.ProcessEnv;
  log?: { info?: Function; warn?: Function; debug?: Function };
  isProcessAlive?: (id: EngineId) => boolean;
  states: Map<EngineId, EngineStatus>;
  /** Last auth status each engine pushed (e.g. `_auth/status_update`), fed back into its probe. */
  liveAuth: Map<EngineId, Record<string, any>>;
  timer: ReturnType<typeof setInterval> | null;

  constructor({
    getConfig,
    env = process.env,
    log,
    isProcessAlive,
  }: any = {}) {
    this.getConfig = getConfig;
    this.env = env;
    this.log = log;
    this.isProcessAlive = isProcessAlive;
    this.states = new Map<any, any>();
    this.liveAuth = new Map<EngineId, Record<string, any>>();
    this.timer = null;
  }

  /** The binary an engine is pinned to by config or env, if any. */
  configuredBin(engineId: EngineId, cfg: Record<string, any> = this.getConfig?.() ?? {}): string | undefined {
    const keys = PROBES[engineId]?.binKeys;
    if (!keys) return undefined;
    return cfg[keys.config] || keys.env.map((name) => this.env?.[name]).find(Boolean) || undefined;
  }

  private runProbe(engineId: EngineId, cfg: Record<string, any>): EngineStatus {
    const spec = PROBES[engineId];
    const status = spec.probe({
      bin: this.configuredBin(engineId, cfg),
      env: this.env,
      ...(spec.extra?.(cfg) ?? {}),
      ...(engineId === 'dsh' ? {} : { liveAuthStatus: this.liveAuth.get(engineId) }),
    });
    if (this.isProcessAlive?.(engineId)) status.processRunning = true;
    return status;
  }

  /**
   * Record live authentication status an engine reported and re-probe it.
   */
  updateAuthStatus(engineId: EngineId, authStatus: Record<string, any>): void {
    if (!authStatus || typeof authStatus !== 'object' || !PROBES[engineId]) return;
    this.liveAuth.set(engineId, authStatus);
    this.states.set(engineId, this.runProbe(engineId, this.getConfig?.() ?? {}));
  }

  /**
   * Probe a single engine on demand without re-probing every other engine.
   */
  probeOne(engineId: EngineId): EngineStatus | undefined {
    // Unknown ids keep the historical behaviour of being probed as Claude.
    const id: EngineId = PROBES[engineId] ? engineId : 'claude';
    const status = this.runProbe(id, this.getConfig?.() ?? {});
    if (this.isProcessAlive?.(engineId)) status.processRunning = true;
    this.states.set(engineId, status);
    return status;
  }

  /**
   * Run a synchronous probe of all local agents and update the state table.
   */
  probeAll(): Record<EngineId, EngineStatus | undefined> {
    const cfg = this.getConfig?.() ?? {};
    const fresh = PROBED_IDS.map((id) => [id, this.runProbe(id, cfg)] as const);
    for (const [id, status] of fresh) this.states.set(id, status);
    return this.snapshot();
  }

  /**
   * Return the latest status snapshot for all registered engines.
   */
  snapshot(): Record<EngineId, EngineStatus | undefined> {
    if (this.states.size === 0) this.probeAll();
    const out = {} as Record<EngineId, EngineStatus | undefined>;
    for (const id of PROBED_IDS) {
      const entry = this.states.get(id);
      if (entry && this.isProcessAlive) entry.processRunning = Boolean(this.isProcessAlive(id));
      out[id] = entry;
    }
    return out;
  }

  /**
   * Return status for a single engine.
   */
  statusOf(engineId: EngineId): EngineStatus | undefined {
    if (this.states.size === 0) this.probeAll();
    const entry = this.states.get(engineId);
    if (entry && this.isProcessAlive) {
      entry.processRunning = Boolean(this.isProcessAlive(engineId));
    }
    return entry;
  }

  /**
   * Non-blocking background probe that warms version caches asynchronously before refreshing state.
   */
  async probeAllAsync(): Promise<Record<EngineId, EngineStatus | undefined>> {
    const cfg = this.getConfig?.() ?? {};
    await Promise.all(
      PROBED_IDS.map((id) => {
        const warm = PROBES[id].warm;
        if (!warm) return undefined;
        const pinned = this.configuredBin(id, cfg);
        const exec =
          resolveExecutable(pinned ? [pinned, ...warm.bins] : warm.bins, this.env);
        return warmVersionAsync(exec, this.env, warm.timeoutMs);
      }),
    );
    return this.probeAll();
  }

  /**
   * Start background health polling.
   */
  start(intervalMs = 60_000): () => void {
    if (this.timer) clearInterval(this.timer);
    const initTimer = setTimeout(() => {
      if (this.states.size === 0) {
        void this.probeAllAsync().catch(() => {});
      }
    }, 0);
    initTimer.unref?.();
    this.timer = setInterval(() => {
      void this.probeAllAsync().catch(() => {});
    }, intervalMs);
    this.timer.unref?.();
    return () => {
      clearTimeout(initTimer);
      this.stop();
    };
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export {
  claudeSetupSteps,
  DEFAULT_CLAUDE_BINS,
  DEFAULT_CURSOR_BINS,
  DEFAULT_DSH_BINS,
  DEFAULT_CODEX_BINS,
  DEFAULT_KIRO_BINS,
  formatClaudeSetup,
  formatCodexSetup,
  formatKiroSetup,
  inspectClaudeCredentials,
  inspectCodexCredentials,
  codexSetupSteps,
  kiroSetupSteps,
  nodeUpgradeSteps,
  parseClaudeEnvList,
  probeClaudeAgent,
  probeCodexAgent,
  probeCursorAgent,
  probeDshAgent,
  probeKiroAgent,
  readClaudeSettingsSync,
  resolveClaudeAdapterEntry,
  resolveCodexAdapterEntry,
  resolveDshPatchPath,
  resolveExecutable,
};
