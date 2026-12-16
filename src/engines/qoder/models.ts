/**
 * Qoder modes and model catalog (`src/engines/qoder/models.ts`).
 *
 * Verified against `qodercli --acp` 1.1.89:
 * - Modes are permission modes (`default`, `acceptEdits`, `auto`, `dontAsk`, `yolo`), set with
 *   `session/set_mode` or the `mode` config option. There is no plan mode over ACP; the CLI's
 *   `/quest` command is the plan-then-implement workflow.
 * - Models come from the `model` config option. Values are ids (`efficient`, `dmodel`, …); the
 *   display name is refused with -32602. The description carries the credit multiplier
 *   (`Reasoning · Vision · 0.50x Credit`).
 * - `reasoning_effort` exists only for some models and its values differ per model, so the catalog
 *   is refreshed from every `set_config_option` reply.
 * - The context window is a launch flag only (`--context-window <tokens>`); ACP has no option for it.
 *   Qoder honours it only for a window the model offers and silently keeps the default otherwise. The
 *   window actually in force is the `contextWindow` of the transcript's `runtime-config` row (null
 *   when the default applies). Measured: Kimi-K3.1-Pro, Qwen4-Max and Ultimate take 200K and 1M,
 *   Efficient only 200K; 128K and 256K are ignored everywhere.
 *
 * @module src/engines/qoder/models
 */

import { economicalDefaultEffort } from '../shared/models.js';

export type QoderModeId = 'default' | 'acceptEdits' | 'auto' | 'dontAsk' | 'yolo';

export const QODER_MODES: Array<{ id: QoderModeId; name: string; description: string; isDefault?: boolean }> = [
  {
    id: 'default',
    name: 'Qoder 默认',
    description: '改文件、跑命令前逐条回到飞书卡片审批',
    isDefault: true,
  },
  {
    id: 'acceptEdits',
    name: 'Qoder 自动改文件',
    description: '编辑类工具自动放行，终端命令等仍走飞书审批',
  },
  {
    id: 'auto',
    name: 'Qoder 智能放行',
    description: '由 Qoder 安全分类器判断是否放行，判断不了的仍走审批',
  },
  {
    id: 'dontAsk',
    name: 'Qoder 只读',
    description: '需要审批的操作直接拒绝，不打扰；适合只问问题',
  },
  {
    id: 'yolo',
    name: 'Qoder 全放行',
    description: '所有工具自动放行，不再审批。只在可信任的工作区使用',
  },
];

const MODE_ALIASES: Record<string, QoderModeId> = {
  default: 'default',
  agent: 'default',
  standard: 'default',
  acceptedits: 'acceptEdits',
  accept_edits: 'acceptEdits',
  'accept-edits': 'acceptEdits',
  edit: 'acceptEdits',
  write: 'acceptEdits',
  auto: 'auto',
  dontask: 'dontAsk',
  dont_ask: 'dontAsk',
  'dont-ask': 'dontAsk',
  'read-only': 'dontAsk',
  readonly: 'dontAsk',
  ask: 'dontAsk',
  plan: 'dontAsk',
  yolo: 'yolo',
  bypass: 'yolo',
  bypasspermissions: 'yolo',
  bypass_permissions: 'yolo',
  full: 'yolo',
};

/** Map a Feishu `/mode` id, or a mode name a user typed, onto a Qoder permission mode. */
export function normalizeQoderMode(mode?: unknown): QoderModeId {
  const raw = String(mode ?? '').trim();
  if ((QODER_MODES as any[]).some((m) => m.id === raw)) return raw as QoderModeId;
  return MODE_ALIASES[raw.toLowerCase().replace(/\s+/g, '')] ?? 'default';
}

export const DEFAULT_QODER_MODELS = [
  {
    id: 'auto',
    name: 'Auto',
    provider: 'qoder',
    description: '连接后以 Qoder 返回的模型列表为准',
  },
];

/** The window Qoder runs when no `--context-window` is passed (usage ratios put it at 200K). */
export const QODER_DEFAULT_CONTEXT = 200_000;

/** Windows the `/model` picker offers. A model that turns 1M down is learned and loses the option. */
export const QODER_CONTEXT_OPTIONS = [
  { id: '200k', name: '200K', tokens: 200_000 },
  { id: '1m', name: '1M', tokens: 1_000_000 },
];

/**
 * `'1m'` → 1000000; undefined when nothing was chosen or Qoder offers no such option.
 *
 * 200K is passed explicitly too: a resumed session otherwise restores the window it last ran with.
 */
export function qoderContextTokens(option?: unknown): number | undefined {
  const id = String(option ?? '').trim().toLowerCase();
  return QODER_CONTEXT_OPTIONS.find((opt) => opt.id === id)?.tokens;
}

/** `0.50x Credit` → 0.5. Undefined when the description carries no multiplier. */
export function qoderCreditMultiplier(description?: unknown): number | undefined {
  const match = /(\d+(?:\.\d+)?)\s*x\s*credit/i.exec(String(description ?? ''));
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

const EFFORT_LABELS: Record<string, string> = {
  none: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};

/** Effort order the picker shows, cheapest first, whatever order Qoder lists them in. */
const EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

export function normalizeQoderEfforts(raw?: any[]): Array<{ id: string; name: string }> {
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
 * Attach what `/model` renders: the credit multiplier, the `qoder` vendor hint (the logo is then read
 * from the code id, see `vendorOf`), the effort picker when this model has one, and the window picker
 * (the driver drops windows a model turned down).
 */
export function enrichQoderModel(model: Record<string, any>, efforts?: Array<{ id: string; name: string }>): Record<string, any> {
  const credit = qoderCreditMultiplier(model.description);
  const { context: _context, ...rest } = model;
  const out: Record<string, any> = {
    ...rest,
    provider: model.provider || 'qoder',
    providerName: 'qoder',
    contextWindow: QODER_DEFAULT_CONTEXT,
    ...(credit !== undefined ? { creditMultiplier: credit } : {}),
  };
  out.context = { paramId: 'context', defaultContext: '200k', options: QODER_CONTEXT_OPTIONS.map((opt) => ({ ...opt })) };
  if (efforts && efforts.length > 0) {
    out.reasoning = {
      paramId: 'reasoning_effort',
      defaultEffort: economicalDefaultEffort(efforts) || efforts[0].id,
      efforts,
    };
  }
  return out;
}
