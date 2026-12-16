/**
 * Kiro Model Catalog, Reasoning Effort (`effortLevel`), Mode & Custom Agent Scanner (`src/engines/kiro/models.ts`).
 *
 * Supports:
 * - Dynamic model & `effortLevel` extraction from Kiro CLI V3 (`configOptions`) and CLI v2 (`models`)
 * - Local `~/.kiro/settings/cli.json` preference sync (`chat.defaultModel`, `chat.defaultAgent`, `chat.modelDefaults`)
 * - Local `.kiro/agents/*.md` & `~/.kiro/agents/*.md` custom agent discovery
 *
 * @module src/engines/kiro/models
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { vendorOf } from '../../channels/feishu/cards/design/vendor.js';
import {
  CURSOR_EFFORT_LABELS,
  clampExpensiveDefaultEffort,
  inferCursorModelContext,
  resolveKnownModelContextWindow,
  stripCursorModelVariant,
} from '../shared/models.js';

export const DEFAULT_KIRO_EFFORTS = [
  { id: 'low', name: '低' },
  { id: 'medium', name: '中' },
  { id: 'high', name: '高' },
  { id: 'max', name: '最高' },
];

export const DEFAULT_KIRO_MODELS: any[] = [
  {
    id: 'auto',
    name: 'Auto (自动选择)',
    provider: 'kiro',
    description: '由 Kiro 根据任务复杂度自动路由最优模型',
    contextWindow: 200_000,
  },
  {
    id: 'claude-sonnet-4.6',
    name: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    description: 'Kiro 主力编码与推理模型',
    reasoning: {
      paramId: 'effortLevel',
      defaultEffort: 'high',
      efforts: [...DEFAULT_KIRO_EFFORTS],
    },
    contextWindow: 200_000,
  },
  {
    id: 'claude-opus-4.6',
    name: 'Claude Opus 4.6',
    provider: 'anthropic',
    description: '深度架构设计、复杂重构与疑难排障模型',
    reasoning: {
      paramId: 'effortLevel',
      defaultEffort: 'high',
      efforts: [...DEFAULT_KIRO_EFFORTS],
    },
    contextWindow: 200_000,
  },
  {
    id: 'claude-sonnet-4.5',
    name: 'Claude Sonnet 4.5',
    provider: 'anthropic',
    reasoning: {
      paramId: 'effortLevel',
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', name: '低' },
        { id: 'medium', name: '中' },
        { id: 'high', name: '高' },
      ],
    },
    contextWindow: 200_000,
  },
  {
    id: 'claude-haiku-4.5',
    name: 'Claude Haiku 4.5',
    provider: 'anthropic',
    description: '极速响应模型，适合轻量问答与快速修改',
    contextWindow: 200_000,
  },
];

export const DEFAULT_KIRO_MODES: any[] = [
  {
    id: 'agent',
    name: 'Kiro Agent (Vibe) 模式',
    description: '全功能代码读写、终端执行与工具调用模式（遵循下方「工具审批策略」）',
    isDefault: true,
  },
  {
    id: 'plan',
    name: 'Kiro Plan 模式',
    description: '只读架构分析与分步实施方案设计模式（批准后移交默认 Agent 执行）',
  },
  {
    id: 'spec',
    name: 'Kiro Spec 模式',
    description: '需求规格驱动开发（Spec-driven Development）与结构化任务执行模式',
  },
];

const BUILTIN_MODE_ALIASES: Record<string, string> = {
  default: 'agent',
  vibe: 'agent',
  agent: 'agent',
  code: 'agent',
  standard: 'agent',
  plan: 'plan',
  planner: 'plan',
  cordis: 'plan',
  spec: 'spec',
  specs: 'spec',
};

/**
 * Normalize a mode identifier into Kiro's canonical mode ID while preserving custom agent profile IDs.
 */
export function normalizeKiroMode(mode?: unknown): string {
  const raw = String(mode ?? '').trim();
  if (!raw) return 'agent';
  const lower = raw.toLowerCase();
  return BUILTIN_MODE_ALIASES[lower] ?? raw;
}

/**
 * Map a canonical gateway mode (`agent` | `plan` | `spec` | custom) to the wire mode ID expected by
 * the running Kiro ACP server based on its advertised `availableModes`.
 */
export function resolveKiroWireModeId(
  mode: string,
  advertisedModes: Array<{ id: string; name?: string }> = [],
): string {
  const normalized = normalizeKiroMode(mode);
  if (!Array.isArray(advertisedModes) || advertisedModes.length === 0) {
    return normalized;
  }
  const exact = advertisedModes.find((m) => String(m.id).toLowerCase() === normalized.toLowerCase());
  if (exact) return exact.id;

  if (normalized === 'agent') {
    const fallback = advertisedModes.find((m) =>
      /^(?:vibe|default|agent|code|kiro)$/i.test(String(m.id)),
    );
    if (fallback) return fallback.id;
  }
  if (normalized === 'plan') {
    const fallback = advertisedModes.find((m) =>
      /^(?:plan|planner)$/i.test(String(m.id)),
    );
    if (fallback) return fallback.id;
  }
  if (normalized === 'spec') {
    const fallback = advertisedModes.find((m) =>
      /^(?:spec|specs)$/i.test(String(m.id)),
    );
    if (fallback) return fallback.id;
  }
  return normalized;
}

/**
 * Determine whether a Kiro model supports reasoning effort controls (`effortLevel`).
 */
export function supportsKiroReasoning(modelId?: string, name?: string): boolean {
  const combined = `${modelId ?? ''} ${name ?? ''}`.toLowerCase();
  if (!combined.trim() || combined.startsWith('auto')) return false;
  if (/\bhaiku\b/.test(combined)) return false;
  return /\b(?:claude|sonnet|opus|fable|gpt-5|o[134]|deepseek-r1|gemini|nova-premier)\b/.test(combined);
}

/**
 * Normalize raw effort options from Kiro ACP `configOptions` (`effortLevel`) into `{ paramId: 'effortLevel', defaultEffort, efforts }`.
 */
export function normalizeKiroEffortMeta(
  rawEfforts?: any[],
  defaultEffort = 'high',
  paramId = 'effortLevel',
): { paramId: string; defaultEffort: string; efforts: Array<{ id: string; name: string }> } {
  const source = Array.isArray(rawEfforts) && rawEfforts.length > 0 ? rawEfforts : DEFAULT_KIRO_EFFORTS;
  const efforts: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();

  for (const item of source) {
    const rawId = String(item?.id ?? item?.value ?? item ?? '').trim();
    if (!rawId || rawId.toLowerCase() === 'default') continue;
    const lower = rawId.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    efforts.push({
      id: rawId,
      name: CURSOR_EFFORT_LABELS[lower] ?? String(item?.name ?? item?.label ?? rawId),
    });
  }

  if (efforts.length === 0) {
    return {
      paramId,
      defaultEffort: 'high',
      efforts: [...DEFAULT_KIRO_EFFORTS],
    };
  }

  const matchedDefault =
    efforts.find((e) => e.id.toLowerCase() === String(defaultEffort || '').toLowerCase())?.id ??
    efforts.find((e) => e.id.toLowerCase() === 'high')?.id ??
    efforts[0].id;

  return {
    paramId,
    defaultEffort: matchedDefault,
    efforts,
  };
}

/**
 * Enrich a single Kiro model entry with standardized `provider`, `reasoning` (`effortLevel`), and `contextWindow`.
 */
export function enrichKiroModel(
  model: Record<string, any>,
  rawEfforts?: any[],
  perModelDefaults?: Record<string, any>,
): Record<string, any> {
  const rawId = String(model?.id ?? model?.modelId ?? model?.value ?? '').trim();
  const id = stripCursorModelVariant(rawId) || rawId;
  const name = String(model?.name ?? model?.label ?? id).trim();
  const description = typeof model?.description === 'string' ? model.description.trim() : undefined;

  const isAuto = id.toLowerCase() === 'auto';
  const detectedVendor = isAuto ? 'kiro' : vendorOf(`${id} ${name}`, model?.provider);
  const provider =
    isAuto
      ? 'kiro'
      : detectedVendor && detectedVendor !== 'other'
        ? detectedVendor
        : (model?.provider || 'anthropic');

  const modelDefaultCfg = perModelDefaults?.[id] ?? perModelDefaults?.[rawId];
  const configuredEffort =
    typeof modelDefaultCfg === 'string'
      ? modelDefaultCfg
      : typeof modelDefaultCfg?.effort === 'string'
        ? modelDefaultCfg.effort
        : typeof modelDefaultCfg?.effortLevel === 'string'
          ? modelDefaultCfg.effortLevel
          : undefined;

  const existingEfforts = model?.reasoning?.efforts ?? model?.reasoning?.options ?? rawEfforts;
  const reasoning =
    model?.reasoning || supportsKiroReasoning(id, name)
      ? normalizeKiroEffortMeta(
          existingEfforts,
          clampExpensiveDefaultEffort(
            configuredEffort || model?.reasoning?.defaultEffort,
            existingEfforts,
          ) || 'high',
          model?.reasoning?.paramId || 'effortLevel',
        )
      : undefined;

  // A window Kiro itself reported (`--list-models`) is authoritative. The Cursor-derived context options
  // describe Cursor's variants, not Kiro's: applied here they showed `gpt-5.6-sol` at 272K while Kiro
  // serves it at 986K.
  const reportedWindow = model?.windowSource === 'kiro-cli' ? Number(model?.contextWindow) : NaN;
  const fromCli = Number.isFinite(reportedWindow) && reportedWindow > 0;
  const context = fromCli ? undefined : model?.context ?? inferCursorModelContext(id);
  const contextWindow = fromCli
    ? reportedWindow
    : resolveKnownModelContextWindow(id, Number(model?.contextWindow || model?.contextTokenLimit) || undefined, context) ??
      200_000;

  const { context: _inferred, ...rest } = model ?? {};
  return {
    ...(fromCli ? rest : model),
    id,
    name,
    provider,
    ...(description ? { description } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(context ? { context } : {}),
    contextWindow,
  };
}

/**
 * Proxy URL used by the interactive `kiro-cli` shell wrapper.
 *
 * The wrapper reads `~/.config/kiro-cli/proxy.url` and only applies it inside zsh.
 * The gateway starts the `kiro-cli` binary directly, so it has to read the same file.
 * `KIRO_PROXY` is the fallback when that file is absent.
 */
function readKiroProxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const file = join(home, '.config', 'kiro-cli', 'proxy.url');
  let fromFile = '';
  try {
    if (existsSync(file)) fromFile = readFileSync(file, 'utf8');
  } catch {
    fromFile = '';
  }
  const usable = (raw: string) => {
    const value = String(raw ?? '')
      .trim()
      .replace(/^['"]|['"]$/g, '');
    return /^https?:\/\//i.test(value) ? value : undefined;
  };
  return usable(fromFile) || usable(String(env?.KIRO_PROXY ?? ''));
}

/**
 * Environment for a Kiro subprocess. A configured proxy is applied to that process only.
 */
export function withKiroProxy(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const proxy = readKiroProxyUrl(env);
  if (!proxy) return env;
  return {
    ...env,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
  };
}

/**
 * Read local Kiro CLI preferences from `~/.kiro/settings/cli.json`.
 */
export function readKiroCliPreferences(env: NodeJS.ProcessEnv = process.env): {
  mtimeMs: number;
  defaultModel?: string;
  defaultAgent?: string;
  modelDefaults: Record<string, any>;
} {
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const kiroHome = env?.KIRO_HOME?.trim() || join(home, '.kiro');
  const settingsPath = join(kiroHome, 'settings', 'cli.json');
  try {
    if (!existsSync(settingsPath)) {
      return { mtimeMs: 0, modelDefaults: {} };
    }
    const st = statSync(settingsPath);
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (!raw || typeof raw !== 'object') {
      return { mtimeMs: st.mtimeMs || 0, modelDefaults: {} };
    }
    const chatObj = raw.chat && typeof raw.chat === 'object' ? raw.chat : {};
    const defaultModel = String(
      chatObj.defaultModel ?? raw['chat.defaultModel'] ?? raw.defaultModel ?? '',
    ).trim() || undefined;
    const defaultAgent = String(
      chatObj.defaultAgent ?? raw['chat.defaultAgent'] ?? raw.defaultAgent ?? '',
    ).trim() || undefined;
    const modelDefaults =
      (chatObj.modelDefaults && typeof chatObj.modelDefaults === 'object'
        ? chatObj.modelDefaults
        : raw['chat.modelDefaults'] && typeof raw['chat.modelDefaults'] === 'object'
          ? raw['chat.modelDefaults']
          : {}) as Record<string, any>;

    return {
      mtimeMs: st.mtimeMs || 0,
      ...(defaultModel ? { defaultModel } : {}),
      ...(defaultAgent ? { defaultAgent } : {}),
      modelDefaults,
    };
  } catch {
    return { mtimeMs: 0, modelDefaults: {} };
  }
}

/**
 * Scan `.kiro/agents/*.md` & `.json` in the workspace and `~/.kiro/agents` for custom Kiro agents.
 */
export function scanKiroCustomAgents(
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ id: string; name: string; description?: string; model?: string }> {
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const kiroHome = env?.KIRO_HOME?.trim() || join(home, '.kiro');
  const dirs = [
    ...(cwd ? [join(cwd, '.kiro', 'agents')] : []),
    join(kiroHome, 'agents'),
  ];
  const seen = new Set<string>(['agent', 'vibe', 'default', 'plan', 'planner', 'spec', 'specs']);
  const results: Array<{ id: string; name: string; description?: string; model?: string }> = [];

  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      const fullPath = join(dir, entry);
      try {
        if (!statSync(fullPath).isFile()) continue;
        if (entry.endsWith('.md')) {
          const content = readFileSync(fullPath, 'utf8');
          const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
          let id = basename(entry, '.md').trim();
          let description = '';
          let model: string | undefined;
          if (fmMatch) {
            const nameLine = /^name:\s*(.+)$/m.exec(fmMatch[1]);
            const descLine = /^description:\s*(.+)$/m.exec(fmMatch[1]);
            const modelLine = /^model:\s*(.+)$/m.exec(fmMatch[1]);
            if (nameLine) id = nameLine[1].trim().replace(/^['"]|['"]$/g, '');
            if (descLine) description = descLine[1].trim().replace(/^['"]|['"]$/g, '');
            if (modelLine) model = modelLine[1].trim().replace(/^['"]|['"]$/g, '');
          }
          const lower = id.toLowerCase();
          if (!id || seen.has(lower)) continue;
          seen.add(lower);
          results.push({
            id,
            name: `自定义 Agent · ${id}`,
            description: description || `来自 ${entry} 的 Kiro 自定义 Agent 配置`,
            ...(model ? { model } : {}),
          });
        } else if (entry.endsWith('.json')) {
          const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
          const id = String(parsed?.name || basename(entry, '.json')).trim();
          const lower = id.toLowerCase();
          if (!id || seen.has(lower)) continue;
          seen.add(lower);
          results.push({
            id,
            name: `自定义 Agent · ${id}`,
            description: String(parsed?.description || `来自 ${entry} 的 Kiro 自定义 Agent 配置`),
            ...(typeof parsed?.model === 'string' ? { model: parsed.model } : {}),
          });
        }
      } catch {
        // Ignore malformed agent definition
      }
    }
  }
  return results;
}

export interface KiroSteeringItem {
  name: string;
  fileName: string;
  filePath: string;
  inclusion: 'always' | 'fileMatch' | 'manual';
  fileMatchPattern?: string;
}

export interface KiroHookItem {
  name: string;
  event: string;
  fileName: string;
}

export interface KiroSpecSummary {
  name: string;
  dirPath: string;
  stage: 'requirements' | 'design' | 'tasks' | 'completed';
  hasRequirements: boolean;
  hasDesign: boolean;
  hasTasks: boolean;
  requirementsPath?: string;
  designPath?: string;
  tasksPath?: string;
  primaryFile: string;
  extraFiles: string[];
  totalTasks: number;
  completedTasks: number;
  nextPendingTask?: string;
  todos: Array<{ id: string; content: string; status: string }>;
  actionLabel?: string;
  actionPrompt?: string;
  updatedAt: number;
}

/**
 * Scan `<cwd>/.kiro/{steering,hooks,specs}` to surface Kiro's unique project governance
 * artifacts on Feishu `/mode`, `/status`, and streaming reply cards.
 */
export function inspectKiroWorkspaceGovernance(
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  steering: KiroSteeringItem[];
  hooks: KiroHookItem[];
  specs: KiroSpecSummary[];
  customAgents: Array<{ id: string; name: string; description?: string; model?: string }>;
} {
  const steering: KiroSteeringItem[] = [];
  const hooks: KiroHookItem[] = [];
  const specs: KiroSpecSummary[] = [];
  const customAgents = scanKiroCustomAgents(cwd, env);

  if (!cwd || !existsSync(cwd)) {
    return { steering, hooks, specs, customAgents };
  }

  // 1. Scan `.kiro/steering/*.md`
  const steeringDir = join(cwd, '.kiro', 'steering');
  if (existsSync(steeringDir)) {
    try {
      for (const entry of readdirSync(steeringDir)) {
        if (!entry.endsWith('.md') || entry.startsWith('.')) continue;
        const fullPath = join(steeringDir, entry);
        try {
          if (!statSync(fullPath).isFile()) continue;
          const head = readFileSync(fullPath, 'utf8').slice(0, 4096);
          const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
          let inclusion: 'always' | 'fileMatch' | 'manual' = 'always';
          let fileMatchPattern: string | undefined;
          if (fm) {
            const incMatch = /^inclusion:\s*(\S+)/m.exec(fm[1]);
            const patMatch = /^fileMatchPattern:\s*(.+)$/m.exec(fm[1]);
            if (incMatch) {
              const rawInc = incMatch[1].trim().replace(/^['"]|['"]$/g, '');
              if (rawInc === 'fileMatch' || rawInc === 'manual') inclusion = rawInc;
            }
            if (patMatch) {
              fileMatchPattern = patMatch[1].trim().replace(/^['"]|['"]$/g, '');
            }
          }
          steering.push({
            name: basename(entry, '.md'),
            fileName: entry,
            filePath: fullPath,
            inclusion,
            ...(fileMatchPattern ? { fileMatchPattern } : {}),
          });
        } catch {}
      }
    } catch {}
  }

  // 2. Scan `.kiro/hooks/` and `.kiro/settings/hooks.json`
  const hooksDir = join(cwd, '.kiro', 'hooks');
  if (existsSync(hooksDir)) {
    try {
      for (const entry of readdirSync(hooksDir)) {
        if (entry.startsWith('.')) continue;
        const fullPath = join(hooksDir, entry);
        try {
          if (!statSync(fullPath).isFile()) continue;
          const raw = readFileSync(fullPath, 'utf8').slice(0, 8192);
          let name = entry.replace(/\.(?:json|ya?ml|md|kiro\.hook)$/i, '');
          let event = 'auto';
          if (entry.endsWith('.json') || entry.endsWith('.hook')) {
            const parsed = JSON.parse(raw);
            if (typeof parsed?.name === 'string' && parsed.name.trim()) name = parsed.name.trim();
            const trig = parsed?.when?.type ?? parsed?.trigger?.type ?? parsed?.event ?? parsed?.type;
            if (typeof trig === 'string' && trig.trim()) event = trig.trim();
          } else {
            const evMatch = /(?:event|trigger|when)\s*:\s*([A-Za-z0-9_.-]+)/i.exec(raw);
            if (evMatch) event = evMatch[1];
          }
          hooks.push({ name, event, fileName: entry });
        } catch {}
      }
    } catch {}
  }

  // 3. Scan `.kiro/specs/<feature>/`
  const specsDir = join(cwd, '.kiro', 'specs');
  if (existsSync(specsDir)) {
    try {
      for (const entry of readdirSync(specsDir)) {
        if (entry.startsWith('.')) continue;
        const featureDir = join(specsDir, entry);
        try {
          const dirSt = statSync(featureDir);
          if (!dirSt.isDirectory()) continue;
          const reqPath = join(featureDir, 'requirements.md');
          const desPath = join(featureDir, 'design.md');
          const tskPath = join(featureDir, 'tasks.md');
          const hasRequirements = existsSync(reqPath);
          const hasDesign = existsSync(desPath);
          const hasTasks = existsSync(tskPath);
          if (!hasRequirements && !hasDesign && !hasTasks) continue;

          let updatedAt = dirSt.mtimeMs || 0;
          const existingFiles: string[] = [];
          for (const p of [reqPath, desPath, tskPath]) {
            if (existsSync(p)) {
              existingFiles.push(p);
              try {
                const m = statSync(p).mtimeMs;
                if (m > updatedAt) updatedAt = m;
              } catch {}
            }
          }

          let totalTasks = 0;
          let completedTasks = 0;
          let nextPendingTask: string | undefined;
          const todos: Array<{ id: string; content: string; status: string }> = [];
          if (hasTasks) {
            try {
              const tskContent = readFileSync(tskPath, 'utf8');
              const lines = tskContent.split(/\r?\n/);
              for (const line of lines) {
                const m = /^\s*[-*]\s+\[([ xX~-])\]\s+(.+)$/.exec(line);
                if (!m) continue;
                const mark = m[1].toLowerCase();
                const content = m[2].replace(/\s+/g, ' ').trim();
                if (!content) continue;
                totalTasks += 1;
                const isDone = mark === 'x';
                const isInProgress = mark === '~' || mark === '-';
                if (isDone) {
                  completedTasks += 1;
                } else if (!nextPendingTask) {
                  nextPendingTask = content;
                }
                todos.push({
                  id: `spec-${entry}-${totalTasks}`,
                  content,
                  status: isDone ? 'completed' : isInProgress ? 'in_progress' : 'pending',
                });
              }
            } catch {}
          }

          let stage: 'requirements' | 'design' | 'tasks' | 'completed';
          let primaryFile = existingFiles[existingFiles.length - 1] || reqPath;
          let actionLabel: string | undefined;
          let actionPrompt: string | undefined;

          if (hasTasks) {
            primaryFile = tskPath;
            if (totalTasks > 0 && completedTasks >= totalTasks) {
              stage = 'completed';
            } else {
              stage = 'tasks';
              actionLabel = nextPendingTask ? '执行下一项 Spec 任务' : '按 Spec 执行任务';
              actionPrompt = `请按照 .kiro/specs/${entry}/ 下的规格文档（requirements.md、design.md、tasks.md），开始实施 tasks.md 中尚未完成的下一项任务${nextPendingTask ? `（「${nextPendingTask.slice(0, 60)}」）` : ''}，并在完成后勾选更新 tasks.md。`;
            }
          } else if (hasDesign) {
            stage = 'design';
            primaryFile = desPath;
            actionLabel = '批准设计并拆解任务';
            actionPrompt = `已审阅并批准 .kiro/specs/${entry}/design.md 架构设计，请继续在该目录下生成 tasks.md 实施任务拆解清单（带复选框并与需求条目关联）。`;
          } else {
            stage = 'requirements';
            primaryFile = reqPath;
            actionLabel = '批准需求并生成设计';
            actionPrompt = `已审阅并批准 .kiro/specs/${entry}/requirements.md 需求规格，请继续在该目录下生成 design.md 架构与详细设计文档。`;
          }

          specs.push({
            name: entry,
            dirPath: featureDir,
            stage,
            hasRequirements,
            hasDesign,
            hasTasks,
            ...(hasRequirements ? { requirementsPath: reqPath } : {}),
            ...(hasDesign ? { designPath: desPath } : {}),
            ...(hasTasks ? { tasksPath: tskPath } : {}),
            primaryFile,
            extraFiles: existingFiles,
            totalTasks,
            completedTasks,
            ...(nextPendingTask ? { nextPendingTask } : {}),
            todos,
            ...(actionLabel ? { actionLabel } : {}),
            ...(actionPrompt ? { actionPrompt } : {}),
            updatedAt,
          });
        } catch {}
      }
    } catch {}
  }

  specs.sort((a, b) => b.updatedAt - a.updatedAt);
  return { steering, hooks, specs, customAgents };
}
