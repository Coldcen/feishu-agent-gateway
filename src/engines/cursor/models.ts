/**
 * Cursor Model Catalog, Reasoning Effort & Context Window Helpers (`src/engines/cursor/models.ts`).
 *
 * @module src/engines/cursor/models
 */

import {
  economicalDefaultEffort,
  economicalDefaultContext,
  CURSOR_EFFORT_LABELS,
  stripCursorModelVariant,
  parseContextWindowTokens,
} from '../shared/models.js';

export {
  isExpensiveEffort,
  economicalDefaultEffort,
  clampExpensiveDefaultEffort,
  economicalDefaultContext,
  CURSOR_EFFORT_LABELS,
  stripCursorModelVariant,
  parseContextWindowTokens,
  extractCursorModelContext,
  inferCursorModelContext,
  resolveKnownModelContextWindow,
} from '../shared/models.js';

export const DEFAULT_CURSOR_MODELS: any[] = [
  { id: 'auto', name: 'Auto', provider: 'cursor' },
  { id: 'composer-2', name: 'Composer 2', provider: 'cursor' },
  {
    id: 'claude-opus-5-5',
    name: 'Opus 5.5',
    provider: 'cursor',
    reasoning: {
      paramId: 'effort',
      defaultEffort: 'high',
      efforts: [
        { id: 'off', name: '关' },
        { id: 'low', name: '低' },
        { id: 'medium', name: '中' },
        { id: 'high', name: '高' },
        { id: 'xhigh', name: '超高' },
        { id: 'max', name: '最高' },
      ],
    },
    context: {
      paramId: 'context',
      defaultContext: '300k',
      options: [
        { id: '300k', name: '300K', tokens: 300_000 },
        { id: '1m', name: '1M', tokens: 1_000_000 },
      ],
    },
    contextWindow: 300_000,
    fast: { supported: true, paramId: 'fast', defaultFast: 'off' },
  },
  {
    id: 'claude-4.6-opus-high-thinking',
    name: 'Claude 4.6 Opus (Thinking)',
    provider: 'cursor',
    reasoning: {
      paramId: 'effort',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', name: '低' },
        { id: 'medium', name: '中' },
        { id: 'high', name: '高' },
        { id: 'xhigh', name: '超高' },
      ],
    },
  },
  {
    id: 'claude-4.5-sonnet-thinking',
    name: 'Claude 4.5 Sonnet (Thinking)',
    provider: 'cursor',
    reasoning: {
      paramId: 'effort',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', name: '低' },
        { id: 'medium', name: '中' },
        { id: 'high', name: '高' },
      ],
    },
  },
  {
    id: 'gpt-5.4-high',
    name: 'GPT-5.4 High',
    provider: 'cursor',
    reasoning: {
      paramId: 'reasoning',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', name: '低' },
        { id: 'medium', name: '中' },
        { id: 'high', name: '高' },
        { id: 'xhigh', name: '超高' },
      ],
    },
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    provider: 'cursor',
    reasoning: {
      paramId: 'effort',
      defaultEffort: 'high',
      efforts: [
        { id: 'minimal', name: '极低' },
        { id: 'low', name: '低' },
        { id: 'medium', name: '中' },
        { id: 'high', name: '高' },
      ],
    },
    contextWindow: 1_000_000,
  },
  {
    id: 'gemini-3.1-pro',
    name: 'Gemini 3.1 Pro',
    provider: 'cursor',
    contextWindow: 1_000_000,
  },
];

/**
 * Whether a Cursor model advertises a Fast on/off parameter (`configOptions` id `fast`,
 * or a saved `modelParameters` entry). Values on the wire are `true` / `false`.
 */
export function extractCursorFastFromConfigOptions(configOptions?: any[]) {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return undefined;
  const opt = configOptions.find((o) => String(o?.id ?? '').toLowerCase() === 'fast');
  if (!opt) return undefined;
  const values = Array.isArray(opt.options) ? opt.options : [];
  if (values.length < 2 && opt.currentValue == null) return undefined;
  const current = String(opt.currentValue ?? '').toLowerCase();
  const currentFast = current === 'true' || current === 'on' || current === '1' ? 'on' : 'off';
  // The IDE often has Fast left on. New sessions start off; a session can still turn it on.
  return { supported: true, paramId: String(opt.id || 'fast'), defaultFast: 'off', currentFast };
}

/**
 * Normalize a Fast toggle into the session's `on` / `off` flag.
 */
export function normalizeCursorFastMode(value: unknown): 'on' | 'off' | undefined {
  if (value === true) return 'on';
  if (value === false) return 'off';
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'on' || raw === 'true' || raw === '1') return 'on';
  if (raw === 'off' || raw === 'false' || raw === '0') return 'off';
  return undefined;
}

/**
 * Extract the dynamic `thought_level` configuration from Cursor ACP `configOptions`.
 */
export function extractCursorReasoningFromConfigOptions(configOptions?: any[]) {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return undefined;
  const thoughtOpts = configOptions.filter(
    (o) =>
      (o?.category === 'thought_level' ||
        ['reasoning_effort', 'effort', 'reasoning', 'thought_level', 'thinking'].includes(String(o?.id ?? ''))) &&
      Array.isArray(o?.options) &&
      o.options.length > 0,
  );
  if (thoughtOpts.length === 0) return undefined;

  const booleanThinkingOpt = thoughtOpts.find(
    (o) =>
      String(o.id) === 'thinking' &&
      o.options.every((item: any) => item?.value === 'true' || item?.value === 'false'),
  );
  const primaryOpt = thoughtOpts.find((o) => o !== booleanThinkingOpt) ?? booleanThinkingOpt;
  if (!primaryOpt) return undefined;

  const efforts = primaryOpt.options
    .filter((o: any) => o && typeof o.value === 'string' && o.value)
    .map((o: any) => {
      const effId = String(o.value);
      const lower = effId.toLowerCase();
      return {
        id: effId,
        name: CURSOR_EFFORT_LABELS[lower] ?? String(o.name ?? o.value),
        ...(o.description ? { description: String(o.description) } : {}),
      };
    });
  if (efforts.length === 0) return undefined;

  const currentEffort = primaryOpt.currentValue != null ? String(primaryOpt.currentValue) : '';
  return {
    paramId: String(primaryOpt.id),
    ...(booleanThinkingOpt && primaryOpt !== booleanThinkingOpt
      ? { thinkingParamId: String(booleanThinkingOpt.id) }
      : {}),
    ...(currentEffort ? { currentEffort } : {}),
    defaultEffort: economicalDefaultEffort(efforts) || currentEffort || efforts[0].id,
    efforts,
  };
}

/**
 * Normalize dynamic reasoning metadata for a Cursor model (or migrate legacy `[effort=...]` variant strings).
 */
export function inferCursorModelReasoning(modelId?: string, existingReasoning?: Record<string, any>) {
  if (existingReasoning && Array.isArray(existingReasoning.efforts) && existingReasoning.efforts.length > 0) {
    const efforts = existingReasoning.efforts.map((ef: any) => {
      const id = String(ef?.id ?? '');
      const lower = id.toLowerCase();
      return {
        ...ef,
        id,
        name: CURSOR_EFFORT_LABELS[lower] ?? String(ef?.name ?? id),
      };
    });
    return {
      ...existingReasoning,
      defaultEffort: economicalDefaultEffort(efforts) || existingReasoning.defaultEffort,
      efforts,
    };
  }
  const raw = String(modelId ?? '').trim();
  if (!raw || raw === 'auto' || raw.startsWith('auto-')) return undefined;

  const bracketMatch = raw.match(/\[([^\]]*)\]/);
  if (bracketMatch) {
    const inside = bracketMatch[1];
    const effortMatch = inside.match(/(?:^|,)\s*(reasoning_effort|effort|reasoning|thought_level)=([a-z0-9_-]+)/i);
    if (effortMatch) {
      const paramId = effortMatch[1];
      const defaultEffort = effortMatch[2];
      return {
        paramId,
        defaultEffort,
        efforts: [{ id: defaultEffort, name: CURSOR_EFFORT_LABELS[defaultEffort.toLowerCase()] ?? defaultEffort }],
      };
    }
  }
  const stripped = stripCursorModelVariant(raw).toLowerCase();
  const clean = stripped.includes('/') ? stripped.slice(stripped.lastIndexOf('/') + 1) : stripped;
  if (
    /^(?:claude-(?:opus-5|sonnet-5|fable-5|opus-4[.-][678]|sonnet-4[.-][678]|4[.-][678]-(?:opus|sonnet)))(?:-|$)/.test(
      clean,
    )
  ) {
    return {
      paramId: 'effort',
      defaultEffort: 'high',
      efforts: [
        { id: 'off', name: '关' },
        { id: 'low', name: '低' },
        { id: 'medium', name: '中' },
        { id: 'high', name: '高' },
        { id: 'xhigh', name: '超高' },
        { id: 'max', name: '最高' },
      ],
    };
  }
  if (/^(?:cursor-)?grok(?:-|$)/.test(clean)) {
    return {
      paramId: 'effort',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', name: '低' },
        { id: 'medium', name: '中' },
        { id: 'high', name: '高' },
        { id: 'xhigh', name: '超高' },
      ],
    };
  }
  return undefined;
}

/**
 * Extract the dynamic `context` (context window length) configuration from Cursor ACP `configOptions`.
 */
export function extractCursorContextFromConfigOptions(configOptions?: any[]) {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return undefined;
  const ctxOpt = configOptions.find(
    (o) =>
      String(o?.id ?? '').toLowerCase() === 'context' &&
      Array.isArray(o?.options) &&
      o.options.length > 0,
  );
  if (!ctxOpt) return undefined;
  const options = ctxOpt.options
    .filter((o: any) => o && typeof o.value === 'string' && o.value)
    .map((o: any) => {
      const id = String(o.value).trim();
      const tokens = parseContextWindowTokens(id);
      return {
        id,
        name: String(o.name ?? id).toUpperCase(),
        ...(tokens ? { tokens } : {}),
        ...(o.description ? { description: String(o.description) } : {}),
      };
    });
  if (options.length === 0) return undefined;
  const currentContext = ctxOpt.currentValue != null ? String(ctxOpt.currentValue) : '';
  return {
    paramId: String(ctxOpt.id),
    ...(currentContext ? { currentContext } : {}),
    defaultContext: economicalDefaultContext(options) || currentContext || options[0].id,
    options,
  };
}

/**
 * Extract the embedded reasoning effort from a legacy bracketed Cursor model identifier.
 */
export function extractCursorModelEffort(modelId?: string): string | undefined {
  const raw = String(modelId ?? '').trim();
  if (!raw) return undefined;
  const bracketMatch = raw.match(/\[([^\]]*)\]/);
  if (bracketMatch) {
    const m = bracketMatch[1].match(/(?:^|,)\s*(?:reasoning_effort|effort|reasoning|thought_level)=([a-z0-9_-]+)/i);
    if (m) return m[1];
  }
  return undefined;
}

/**
 * Rewrite the bracketed effort parameter inside a legacy Cursor model descriptor when overridden.
 */
export function applyCursorEffortToModelId(modelId?: string, effort?: string): string {
  const raw = String(modelId ?? '').trim();
  const cleanEffort = String(effort ?? '').trim();
  if (!raw || !cleanEffort) return raw;
  if (/\[[^\]]*(?:reasoning_effort|effort|reasoning|thought_level)=[a-z0-9_-]+/i.test(raw)) {
    return raw.replace(
      /(\[[^\]]*?(?:^|,)\s*(?:reasoning_effort|effort|reasoning|thought_level)=)([a-z0-9_-]+)/i,
      `$1${cleanEffort}`,
    );
  }
  return raw;
}

export const DEFAULT_CURSOR_MODES: any[] = [
  { id: 'agent', name: 'Agent', description: '全功能代码读写与命令执行模式' },
  { id: 'plan', name: 'Plan', description: '架构规划与需求澄清模式（只读分析）' },
  { id: 'ask', name: 'Ask', description: '代码问答与解释模式（不修改文件）' },
];

/**
 * Normalize any mode or DSH preset name into a valid Cursor ACP mode (`agent` | `plan` | `ask`).
 */
export function normalizeCursorMode(mode?: unknown): 'agent' | 'plan' | 'ask' {
  const raw = String(mode ?? '').trim().toLowerCase();
  if (raw === 'plan' || raw === 'cordis') return 'plan';
  if (raw === 'ask' || raw === 'chat' || raw === 'minimal' || raw === 'readonly') return 'ask';
  return 'agent';
}
