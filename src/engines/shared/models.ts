/**
 * Engine-agnostic model helpers (`src/engines/shared/models.ts`).
 *
 * Reasoning-effort defaults, context-window resolution and legacy model-id parsing used by every engine.
 * They started life in the Cursor driver; Claude, Codex, Kiro and DSH reuse them unchanged.
 *
 * @module src/engines/shared/models
 */

/** Effort ids that bill like the top tier. They stay selectable; they are not the default. */
const EXPENSIVE_EFFORTS = new Set(['xhigh', 'extra-high', 'extra_high', 'max', 'highest']);

export function isExpensiveEffort(effort?: unknown): boolean {
  return EXPENSIVE_EFFORTS.has(String(effort ?? '').trim().toLowerCase());
}

/**
 * Default thinking strength for a new session: 高 when the model offers it.
 *
 * The IDE's current knob is often 超高 because that is what was last clicked. Copying that onto
 * every new conversation is what makes the bill jump. 超高 and 最高 stay in the picker.
 */
export function economicalDefaultEffort(efforts?: Array<{ id?: string }>): string | undefined {
  const ids = (efforts ?? []).map((item) => String(item?.id ?? '').trim()).filter(Boolean);
  if (ids.length === 0) return undefined;
  const find = (...names: string[]) => ids.find((id) => names.includes(id.toLowerCase()));
  return (
    find('high') ||
    find('medium') ||
    find('low') ||
    find('minimal') ||
    ids.find((id) => !isExpensiveEffort(id) && !['off', 'false', 'none'].includes(id.toLowerCase())) ||
    ids.find((id) => !['off', 'false', 'none'].includes(id.toLowerCase())) ||
    ids[0]
  );
}

/**
 * Keep an explicit medium/low/high choice. Replace only a top-tier inherited default with 高.
 */
export function clampExpensiveDefaultEffort(hint: unknown, efforts?: Array<{ id?: string }>): string | undefined {
  const raw = String(hint ?? '').trim();
  if (!raw) return economicalDefaultEffort(efforts);
  if (!isExpensiveEffort(raw)) return raw;
  return economicalDefaultEffort(efforts) || raw;
}

/**
 * Smallest context window the model actually offers. A 1M or 500K current value is not the default.
 */
export function economicalDefaultContext(options?: Array<{ id?: string; tokens?: number }>): string | undefined {
  const list = (options ?? []).filter((item) => String(item?.id ?? '').trim());
  if (list.length === 0) return undefined;
  let best = list[0];
  let bestTokens = parseContextWindowTokens(best.tokens ?? best.id) ?? Number.POSITIVE_INFINITY;
  for (const item of list.slice(1)) {
    const tokens = parseContextWindowTokens(item.tokens ?? item.id) ?? Number.POSITIVE_INFINITY;
    if (tokens < bestTokens) {
      best = item;
      bestTokens = tokens;
    }
  }
  return String(best.id);
}

export const CURSOR_EFFORT_LABELS: Record<string, string> = {
  none: '无',
  off: '关',
  false: '关',
  true: '开',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  'extra-high': '超高',
  extra_high: '超高',
  max: '最高',
};

/**
 * Strip legacy bracketed variant suffixes (e.g. `claude-opus-5-5[context=300k,effort=medium,fast=false]`)
 * into a clean parameterized model ID (`claude-opus-5-5`).
 */
export function stripCursorModelVariant(modelId?: string): string {
  const raw = String(modelId ?? '').trim();
  if (!raw) return '';
  return raw.replace(/\[[^\]]*\]$/, '').trim() || raw;
}

/**
 * Parse a context window token string (`"300k"`, `"272k"`, `"1m"`, `"1000000"`) into an exact token count.
 */
export function parseContextWindowTokens(raw?: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return undefined;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(k|m|兆)?$/);
  if (!m) return undefined;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = m[2];
  if (unit === 'm' || unit === '兆') return Math.round(num * 1_000_000);
  if (unit === 'k') return Math.round(num * 1_000);
  return num >= 1000 ? Math.round(num) : undefined;
}

/**
 * Extract the embedded context option from a legacy bracketed Cursor or Claude model identifier
 * (`[context=300k,...]` or `[1m]` / `[200k]`).
 */
export function extractCursorModelContext(modelId?: string): string | undefined {
  const raw = String(modelId ?? '').trim();
  if (!raw) return undefined;
  const bracketMatch = raw.match(/\[([^\]]*)\]/);
  if (bracketMatch) {
    const inside = bracketMatch[1].trim();
    const m = inside.match(/(?:^|,)\s*context=([a-z0-9_-]+)/i);
    if (m) return m[1].toLowerCase();
    if (/^\d+(?:\.\d+)?[km]$/i.test(inside)) return inside.toLowerCase();
  }
  return undefined;
}

/**
 * Normalize or infer dynamic `context` options for a Cursor or Claude model when not yet synced from live ACP.
 */
export function inferCursorModelContext(modelId?: string, existingContext?: Record<string, any>) {
  if (existingContext && Array.isArray(existingContext.options) && existingContext.options.length > 0) {
    const options = existingContext.options.map((opt: any) => {
      const id = String(opt?.id ?? opt?.value ?? '');
      const tokens = opt?.tokens ?? parseContextWindowTokens(id);
      return {
        ...opt,
        id,
        name: String(opt?.name ?? id).toUpperCase(),
        ...(tokens ? { tokens } : {}),
      };
    });
    return {
      ...existingContext,
      defaultContext: economicalDefaultContext(options) || existingContext.defaultContext,
      options,
    };
  }
  const stripped = stripCursorModelVariant(modelId).toLowerCase();
  const clean = stripped.includes('/') ? stripped.slice(stripped.lastIndexOf('/') + 1) : stripped;
  if (!clean || clean === 'auto' || clean.startsWith('auto-')) return undefined;
  const legacyCtx = extractCursorModelContext(modelId);

  if (
    /^(?:claude-(?:opus-5|sonnet-5|haiku-5|opus-4[.-][78]|fable-5)|muse-(?:wonder|spark)|opus|sonnet|fable)(?:-|$)/.test(
      clean,
    )
  ) {
    return {
      paramId: 'context',
      defaultContext: legacyCtx || '300k',
      options: [
        { id: '300k', name: '300K', tokens: 300_000 },
        { id: '1m', name: '1M', tokens: 1_000_000 },
      ],
    };
  }
  if (/^gpt-5\.(?:6-sol|5|6-terra|6-luna|4)(?:-|$)/.test(clean) && !/-(?:mini|nano)(?:-|$)/.test(clean)) {
    return {
      paramId: 'context',
      defaultContext: legacyCtx || '272k',
      options: [
        { id: '272k', name: '272K', tokens: 272_000 },
        { id: '1m', name: '1M', tokens: 1_000_000 },
      ],
    };
  }
  if (
    /^(?:claude-(?:sonnet-4[.-][56]|opus-4[.-][56]|4[.-][56]-opus|4[.-][56]-sonnet)|composer-2\.5)(?:-|$)/.test(
      clean,
    )
  ) {
    return {
      paramId: 'context',
      defaultContext: legacyCtx || '200k',
      options: [
        { id: '200k', name: '200K', tokens: 200_000 },
        { id: '1m', name: '1M', tokens: 1_000_000 },
      ],
    };
  }
  if (/^(?:cursor-)?grok-4[.-]7(?:-|$)/.test(clean)) {
    return {
      paramId: 'context',
      defaultContext: legacyCtx || '256k',
      options: [
        { id: '256k', name: '256K', tokens: 256_000 },
        { id: '500k', name: '500K', tokens: 500_000 },
      ],
    };
  }
  return undefined;
}

/**
 * Resolve the authoritative context window size (in tokens) for a model across any engine.
 */
export function resolveKnownModelContextWindow(
  modelId?: string,
  explicitWindow?: number,
  contextMeta?: { defaultContext?: string; options?: Array<{ id: string; tokens?: number }> },
  selectedContextOption?: string,
): number | undefined {
  const effectiveContextMeta = contextMeta ?? inferCursorModelContext(modelId);
  const embeddedOption = extractCursorModelContext(modelId);
  const hasTunableOptions =
    Array.isArray(effectiveContextMeta?.options) && effectiveContextMeta.options.length > 0;
  const validatedSelectedOption =
    selectedContextOption &&
    (hasTunableOptions
      ? effectiveContextMeta.options.some(
          (o) => String(o.id).toLowerCase() === String(selectedContextOption).toLowerCase(),
        )
      : embeddedOption && embeddedOption.toLowerCase() === String(selectedContextOption).toLowerCase())
      ? selectedContextOption
      : undefined;
  const activeOption =
    validatedSelectedOption || effectiveContextMeta?.defaultContext || embeddedOption;
  if (activeOption) {
    const matchedOpt = effectiveContextMeta?.options?.find(
      (o) => String(o.id).toLowerCase() === String(activeOption).toLowerCase(),
    );
    const optTokens = matchedOpt?.tokens ?? parseContextWindowTokens(activeOption);
    if (optTokens && optTokens > 0) return optTokens;
  }
  if (typeof explicitWindow === 'number' && Number.isFinite(explicitWindow) && explicitWindow > 0) {
    return Math.round(explicitWindow);
  }
  const raw = stripCursorModelVariant(modelId).toLowerCase();
  if (!raw || raw === 'auto' || raw.startsWith('auto-')) return undefined;
  const clean = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;

  if (/^gemini-(?:4|3|2\.5|2\.0|1\.5-pro)/.test(clean)) return 1_000_000;
  if (/^glm-5/.test(clean)) return 1_000_000;
  if (/^kimi-k3/.test(clean)) return 1_048_576;
  if (/^kimi-k2/.test(clean)) return 262_000;
  if (/^deepseek-v4/.test(clean)) return 1_000_000;
  if (
    /^(?:claude-(?:opus-5|sonnet-5|haiku-5|opus-4[.-][78]|fable-5)|muse-(?:wonder|spark)|opus|sonnet|fable)(?:-|$)/.test(
      clean,
    )
  ) {
    return 300_000;
  }
  if (/^(?:gpt-[56]|codex-5)/.test(clean)) return 272_000;
  if (/^(?:cursor-)?grok-4/.test(clean)) return 256_000;
  if (/^(?:claude-|composer-|haiku)/.test(clean)) return 200_000;
  return undefined;
}
