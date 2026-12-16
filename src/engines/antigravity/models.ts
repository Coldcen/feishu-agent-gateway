/**
 * Antigravity modes and model catalog (`src/engines/antigravity/models.ts`).
 *
 * Verified against `agy acp` 1.5.20:
 * - Modes are `default`, `accept-edits`, `auto`, and `plan`, set via `session/set_config_option`
 *   with `configId: 'mode'`.
 * - Models come from the `model` config option (`gemini-4-neon`, `gemini-4-carbon`,
 *   `claude-opus-5-5`, `gemini-pro-orchestrator-neon`, ...).
 * - Per-model thinking depth comes from the `thought_level` config option (`low`, `medium`,
 *   `high`, `xhigh`); orchestrator models omit `thought_level`.
 * - Context window reported by `usage_update` is 1,048,576 tokens (1M).
 *
 * @module src/engines/antigravity/models
 */

import { economicalDefaultEffort } from '../shared/models.js';

export type AntigravityModeId = 'default' | 'accept-edits' | 'auto' | 'plan';

export const ANTIGRAVITY_MODES: Array<{ id: AntigravityModeId; name: string; description: string; isDefault?: boolean }> = [
  {
    id: 'default',
    name: 'Antigravity 默认',
    description: '改文件、跑命令前按权限设置回到飞书卡片审批',
    isDefault: true,
  },
  {
    id: 'accept-edits',
    name: 'Antigravity 自动改文件',
    description: '工作区内编辑类操作自动放行，终端命令等仍走飞书审批',
  },
  {
    id: 'auto',
    name: 'Antigravity 智能放行',
    description: '自动放行文件编辑与安全可逆命令，不可逆操作仍走审批',
  },
  {
    id: 'plan',
    name: 'Antigravity Plan 模式',
    description: '先调研分析并制定实施方案，再决定是否执行修改',
  },
];

const MODE_ALIASES: Record<string, AntigravityModeId> = {
  default: 'default',
  agent: 'default',
  standard: 'default',
  'accept-edits': 'accept-edits',
  acceptedits: 'accept-edits',
  accept_edits: 'accept-edits',
  edit: 'accept-edits',
  write: 'accept-edits',
  auto: 'auto',
  yolo: 'auto',
  full: 'auto',
  plan: 'plan',
  ask: 'plan',
  readonly: 'plan',
  'read-only': 'plan',
};

/** Map a Feishu `/mode` id or typed alias onto an Antigravity ACP mode id. */
export function normalizeAntigravityMode(mode?: unknown): AntigravityModeId {
  const raw = String(mode ?? '').trim();
  if ((ANTIGRAVITY_MODES as any[]).some((m) => m.id === raw)) return raw as AntigravityModeId;
  return MODE_ALIASES[raw.toLowerCase().replace(/\s+/g, '')] ?? 'default';
}

export const DEFAULT_ANTIGRAVITY_MODELS = [
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    provider: 'antigravity',
    description: '连接后以 Antigravity 返回的模型列表为准',
  },
];

/** Context window reported by `agy acp` `usage_update` (1M tokens). */
export const ANTIGRAVITY_DEFAULT_CONTEXT = 1_048_576;

const EFFORT_LABELS: Record<string, string> = {
  none: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};

const EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

export function normalizeAntigravityEfforts(raw?: any[]): Array<{ id: string; name: string }> {
  const items = (raw ?? [])
    .map((item) => {
      const id = String(item?.value ?? item?.id ?? item ?? '').trim();
      return id ? { id, name: EFFORT_LABELS[id] ?? String(item?.name ?? id) } : undefined;
    })
    .filter(Boolean) as Array<{ id: string; name: string }>;
  const rank = (id: string) => {
    const i = EFFORT_ORDER.indexOf(id);
    return i < 0 ? EFFORT_ORDER.length : i;
  };
  return items.sort((a, b) => rank(a.id) - rank(b.id));
}

/**
 * Attach picker metadata to an Antigravity model row: vendor fallback (`antigravity` → Google),
 * context window, and the per-model `thought_level` picker when the model offers one.
 */
export function enrichAntigravityModel(
  model: Record<string, any>,
  efforts?: Array<{ id: string; name: string }>,
): Record<string, any> {
  const out: Record<string, any> = {
    ...model,
    provider: model.provider || 'antigravity',
    providerName: 'antigravity',
    contextWindow: model.contextWindow || ANTIGRAVITY_DEFAULT_CONTEXT,
  };
  if (efforts && efforts.length > 0) {
    out.reasoning = {
      paramId: 'thought_level',
      defaultEffort: economicalDefaultEffort(efforts) || efforts[0].id,
      efforts,
    };
  }
  return out;
}
