/**
 * The `/model` picker: providers, pages, vendor badges and the default mark.
 *
 * One card family of the picker module; see `./shared.js` for the scope, the tag and the page sizes, and
 * `../picker.js` for why these are files at all.
 *
 * @module src/channels/feishu/cards/picker/model
 */

import { ACTION_MODEL, MODEL_RESET, MODEL_SELECT, MODEL_VIEW, withNonce } from '../design/actions.js';
import { REFRESH_TIP, formatTokens } from '../design/format.js';
import { callbackChip, chipRow, estimateChipWidth, faint, footnote, ink, md, muted, noteColor, noteLine, panel, panelRow, plain, spacerDiv, tone } from '../design/primitives.js';
import { themedCard } from '../design/shell.js';
import { vendorOf } from '../design/vendor.js';
import { parseContextWindowTokens } from '../../../../engines/cursor/index.js';
import { MODEL_CARD_SAFE_BYTES, MODEL_PAGE_SIZE, TAB_ROW_MAX_PX, cardByteLength, menuBackChip, panelCloseChip, scopeOf, tag } from './shared.js';

// ── /model ─────────────────────────────────────────────────────────────────────────

const EFFORT_LABELS = {
  none: '无',
  off: '关',
  false: '关',
  true: '开',
  minimal: '极低',
  min: '极低',
  low: '低',
  medium: '中',
  med: '中',
  high: '高',
  xhigh: '超高',
  extra_high: '超高',
  'extra-high': '超高',
  max: '最高',
  maximum: '最高',
};

const EFFORT_TOKEN_ALIASES = {
  none: 'none',
  无: 'none',
  off: 'off',
  false: 'false',
  关: 'off',
  关闭: 'off',
  true: 'true',
  on: 'true',
  开: 'true',
  开启: 'true',
  minimal: 'minimal',
  min: 'minimal',
  极低: 'minimal',
  low: 'low',
  低: 'low',
  medium: 'medium',
  med: 'medium',
  中: 'medium',
  中等: 'medium',
  high: 'high',
  高: 'high',
  xhigh: 'xhigh',
  extra_high: 'xhigh',
  'extra-high': 'xhigh',
  超高: 'xhigh',
  极高: 'xhigh',
  max: 'max',
  maximum: 'max',
  最高: 'max',
};

/**
 * Format a reasoning effort id into a concise Chinese label (`low` -> `低`, `high` -> `高`).
 *
 * @param {string} [effort]
 * @param {string} [fallbackName]
 * @returns {string}
 */
export function formatEffortLabel(effort, fallbackName?) {
  const key = String(effort ?? '').trim().toLowerCase();
  if (!key) return '';
  return EFFORT_LABELS[key] ?? (fallbackName ? String(fallbackName).trim() : String(effort).trim());
}

/**
 * Parse a user-supplied reasoning effort token (`high` / `高` / `中` / `low` / `xhigh` / `超高`).
 *
 * @param {string} [token]
 * @returns {string | undefined}
 */
export function normalizeEffortToken(token) {
  const key = String(token ?? '').trim().toLowerCase();
  if (!key) return undefined;
  return EFFORT_TOKEN_ALIASES[key];
}

/**
 * Parse a Fast toggle (`on` / `off` / `开` / `关`).
 *
 * @param {unknown} value
 * @returns {'on'|'off'|undefined}
 */
export function normalizeFastMode(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'on' || raw === 'true' || raw === '1' || raw === '开' || raw === '开启') return 'on';
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === '关' || raw === '关闭') return 'off';
  return undefined;
}

/**
 * Match a requested effort token against a target model's dynamically discovered `reasoning.efforts`.
 * Preserves the exact wire `id` required by the model's ACP `configOptions` (e.g. `extra-high` vs `xhigh`,
 * `off` vs `false` vs `none`).
 *
 * @param {any} modelObj
 * @param {string} [rawEffort]
 * @returns {{ supported: boolean, effortId?: string, reason?: 'no_reasoning' | 'unsupported_level', available?: Array<{ id: string, name: string }> }}
 */
export function resolveEffortForModel(modelObj, rawEffort) {
  const raw = String(rawEffort ?? '').trim();
  if (!raw) return { supported: true, effortId: undefined };

  const efforts = Array.isArray(modelObj?.reasoning?.efforts) ? modelObj.reasoning.efforts : [];
  if (efforts.length === 0) {
    if (extractModelEffort(modelObj?.id)) {
      return { supported: true, effortId: normalizeEffortToken(raw) ?? raw.toLowerCase() };
    }
    return { supported: false, reason: 'no_reasoning', available: [] };
  }

  const lower = raw.toLowerCase();
  const canonical = normalizeEffortToken(raw) ?? lower;

  // 1) Exact wire id match
  const exact = efforts.find((ef) => String(ef.id).toLowerCase() === lower);
  if (exact) return { supported: true, effortId: String(exact.id) };

  // 2) Equivalent synonym family match (e.g. user types `xhigh` or `超高` on a model whose wire id is `extra-high`)
  const synonymGroups: any[] = [
    ['xhigh', 'extra-high', 'extra_high'],
    ['off', 'false', 'none'],
    ['true', 'on'],
    ['minimal', 'min'],
    ['medium', 'med'],
    ['max', 'maximum'],
  ];
  for (const group of synonymGroups) {
    if (group.includes(canonical) || group.includes(lower)) {
      const matched = efforts.find((ef) => group.includes(String(ef.id).toLowerCase()));
      if (matched) return { supported: true, effortId: String(matched.id) };
    }
  }

  // 3) Canonical or display name match
  const byName = efforts.find(
    (ef) =>
      String(ef.id).toLowerCase() === canonical ||
      String(ef.name ?? '').toLowerCase() === lower ||
      formatEffortLabel(ef.id, ef.name) === raw,
  );
  if (byName) return { supported: true, effortId: String(byName.id) };

  return { supported: false, reason: 'unsupported_level', available: efforts };
}

/**
 * Strip bracketed launch parameters (`[context=300k,effort=medium,fast=false]`) from a model display string.
 *
 * @param {string} [modelId]
 * @returns {string}
 */
export function cleanModelDisplayName(modelId) {
  const raw = String(modelId ?? '').trim();
  if (!raw) return '';
  return raw.replace(/\[[^\]]*\]\s*$/, '').trim() || raw;
}

/**
 * Extract an embedded reasoning effort from a bracketed Cursor model string (`effort=medium`).
 *
 * @param {string} [modelId]
 * @returns {string | undefined}
 */
export function extractModelEffort(modelId) {
  const raw = String(modelId ?? '').trim();
  if (!raw) return undefined;
  const bracket = raw.match(/\[([^\]]*)\]/);
  if (bracket) {
    const m = bracket[1].match(/(?:^|,)\s*(?:reasoning_effort|effort|reasoning|thought_level)=([a-z0-9_-]+)/i);
    if (m) return m[1].toLowerCase();
  }
  return undefined;
}

/**
 * Extract an embedded context window option from a bracketed Cursor model string (`context=300k` or `context=1m`).
 *
 * @param {string} [modelId]
 * @returns {string | undefined}
 */
export function extractModelContext(modelId) {
  const raw = String(modelId ?? '').trim();
  if (!raw) return undefined;
  const bracket = raw.match(/\[([^\]]*)\]/);
  if (bracket) {
    const inside = bracket[1].trim();
    const m = inside.match(/(?:^|,)\s*(?:context|context_window|contextWindow)=([a-z0-9_.-]+)/i);
    if (m) return m[1].toLowerCase();
    if (/^\d+(?:\.\d+)?[km]$/i.test(inside)) return inside.toLowerCase();
  }
  return undefined;
}

/**
 * Format a context option id or token count into a concise label (`300k` -> `300K`, `1000000` -> `1M`).
 *
 * @param {string | number} [ctxOrTokens]
 * @param {string} [fallbackName]
 * @returns {string}
 */
export function formatContextLabel(ctxOrTokens, fallbackName?) {
  if (typeof ctxOrTokens === 'number' && Number.isFinite(ctxOrTokens) && ctxOrTokens > 0) {
    return formatTokens(ctxOrTokens);
  }
  const raw = String(ctxOrTokens ?? '').trim();
  if (!raw) return '';
  if (/^\d+(?:\.\d+)?[km]$/i.test(raw)) return raw.toUpperCase();
  const parsed = parseContextWindowTokens(raw);
  if (parsed) return formatTokens(parsed);
  return fallbackName ? String(fallbackName).trim() : raw.toUpperCase();
}

const CONTEXT_TOKEN_ALIASES = {
  '128k': '128k',
  '200k': '200k',
  '256k': '256k',
  '272k': '272k',
  '300k': '300k',
  '400k': '400k',
  '500k': '500k',
  '1m': '1m',
  '1000k': '1m',
  '1024k': '1m',
  '1兆': '1m',
  '一兆': '1m',
  '2m': '2m',
  '2兆': '2m',
};

/**
 * Parse a user-supplied context window token (`300k` / `1m` / `1兆` / `200k` / `272k`).
 *
 * @param {string} [token]
 * @returns {string | undefined}
 */
export function normalizeContextToken(token) {
  const key = String(token ?? '').trim().toLowerCase();
  if (!key) return undefined;
  return CONTEXT_TOKEN_ALIASES[key];
}

/**
 * Match a requested context window option against a target model's `context.options`.
 *
 * @param {any} modelObj
 * @param {string} [rawContext]
 * @returns {{ supported: boolean, contextId?: string, reason?: 'no_context_options' | 'unsupported_level', available?: Array<{ id: string, name: string }>, fixedWindow?: number }}
 */
export function resolveContextForModel(modelObj, rawContext) {
  const raw = String(rawContext ?? '').trim();
  if (!raw) return { supported: true, contextId: undefined };

  const options = Array.isArray(modelObj?.context?.options) ? modelObj.context.options : [];
  if (options.length <= 1) {
    if (extractModelContext(modelObj?.id)) {
      return { supported: true, contextId: normalizeContextToken(raw) ?? raw.toLowerCase() };
    }
    return {
      supported: false,
      reason: 'no_context_options',
      available: options,
      fixedWindow: modelObj?.contextWindow,
    };
  }

  const lower = raw.toLowerCase();
  const canonical = normalizeContextToken(raw) ?? lower;
  const exact = options.find(
    (opt) =>
      String(opt.id).toLowerCase() === lower ||
      String(opt.id).toLowerCase() === canonical ||
      String(opt.name ?? '').toLowerCase() === lower ||
      String(opt.name ?? '').toLowerCase() === canonical,
  );
  if (exact) return { supported: true, contextId: String(exact.id) };

  const wantedTokens = parseContextWindowTokens(canonical) ?? parseContextWindowTokens(raw);
  if (wantedTokens) {
    const byTokens = options.find((opt) => (opt.tokens ?? parseContextWindowTokens(opt.id)) === wantedTokens);
    if (byTokens) return { supported: true, contextId: String(byTokens.id) };
  }

  return { supported: false, reason: 'unsupported_level', available: options };
}

/** Provider display names, and the order they appear in. */
const PROVIDER_LABELS = {
  anthropic: 'Claude',
  openai: 'GPT',
  google: 'Gemini',
  deepseek: 'DeepSeek',
  qwen: '千问',
  doubao: '豆包',
  moonshot: 'Kimi',
  minimax: 'MiniMax',
  zhipu: 'GLM',
  xai: 'Grok',
  mistral: 'Mistral',
  meta: 'Llama',
  cursor: 'Cursor',
  kiro: 'Kiro',
  qoder: 'Qoder',
  antigravity: 'Antigravity',
  paseo: 'Paseo',
  other: '其他',
};
const PROVIDER_ORDER: any[] = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'doubao',
  'qwen',
  'moonshot',
  'zhipu',
  'minimax',
  'xai',
  'mistral',
  'meta',
  'cursor',
  'kiro',
  'qoder',
  'antigravity',
  'paseo',
  'other',
];

/** `claude-sonnet-4` → `Claude`. Used when the catalog gives no provider display name. */
const providerLabel = (provider) =>
  PROVIDER_LABELS[provider] ?? (provider ? provider[0].toUpperCase() + provider.slice(1) : '其他');

/** A `<text_tag>` run — the one Feishu tag these cards use, for a compact inline badge. */
/** A model's inline badges: reasoning support, context window, then current/default state. */
function modelMarks(model, { current, isDefault, recommended, currentEffort, currentContext, currentFast }: any) {
  const marks: any[] = [];
  const hasReasoning = Boolean(model.reasoning?.efforts?.length || extractModelEffort(model.id));
  const effortLabel =
    current && hasReasoning
      ? formatEffortLabel(currentEffort || model.reasoning?.defaultEffort || extractModelEffort(model.id))
      : '';
  if (current && effortLabel) {
    marks.push(tag(`思考: ${effortLabel}`));
  } else if (hasReasoning) {
    marks.push(tag('推理'));
  }
  const hasTunableContext = Boolean(
    Array.isArray(model.context?.options) && model.context.options.length > 1,
  );
  if (current && hasTunableContext) {
    const ctxLabel = formatContextLabel(
      currentContext || model.context?.defaultContext || extractModelContext(model.id),
    );
    if (ctxLabel) marks.push(tag(`上下文: ${ctxLabel}`));
  } else if (current && model.contextWindow) {
    marks.push(tag(`上下文: ${formatTokens(model.contextWindow)}`));
  }
  if (current && model.fast?.supported && currentFast === 'on') {
    marks.push(tag('Fast'));
  }
  if (recommended) marks.push(faint('推荐'));
  else if (isDefault && !current) marks.push(faint('默认'));
  if (current) marks.push(tone('sc_green', '● 当前'));
  return marks.join(' ');
}

/**
 * A vendor badge, when one has been uploaded.
 *
 * `img_key` is resolved by the caller, because uploading is asynchronous and a card cannot wait. A row
 * with no key simply has no badge — the vendor is still named in the row's detail line, so nothing is
 * lost but the colour.
 */
function vendorBadge(model, iconKeys) {
  const vendor = vendorOf(model.id, model.providerName ?? model.provider);
  const key = iconKeys?.[vendor];
  if (!key) return undefined;
  return {
    tag: 'img',
    img_key: key,
    alt: { tag: 'plain_text', content: vendor },
    preview: false,
    // Transparent, because the icon is: the PNG carries an alpha channel and the runtime's own model
    // picker sets this. `false` paints the artwork on a white tile, which is a bright square on every
    // dark-mode card.
    transparent: true,
    scale_type: 'crop_center',
    size: '20px 20px',
  };
}

/** One model row: name, badges, then provider and description on the second line. */
function modelRow(model, scope, { current, isDefault, recommended, currentEffort, currentContext, currentFast, page, query, provider, iconKeys }: any) {
  const cleanId = cleanModelDisplayName(model.id);
  const cleanName = cleanModelDisplayName(model.name);
  const name = cleanName ? plain(cleanName, 56) : plain(cleanId, 56);
  const effortRange =
    Array.isArray(model.reasoning?.efforts) && model.reasoning.efforts.length > 0
      ? `思考: ${model.reasoning.efforts.map((ef) => formatEffortLabel(ef.id ?? ef.name)).join('/')}`
      : undefined;
  const contextRange =
    Array.isArray(model.context?.options) && model.context.options.length > 1
      ? `上下文: ${model.context.options.map((opt) => formatContextLabel(opt.id, opt.name)).join('/')}`
      : typeof model.contextWindow === 'number' && model.contextWindow > 0
        ? `上下文: ${formatTokens(model.contextWindow)}`
        : undefined;
  const detail = [
    muted(model.providerName || providerLabel(provider)),
    effortRange ? faint(effortRange) : undefined,
    contextRange ? faint(contextRange) : undefined,
    model.description ? faint(plain(model.description, 60)) : undefined,
  ]
    .filter(Boolean)
    .join(muted(' · '));
  // Computed once: the marker row called this pure function twice inside one template, which is
  // exactly how a later edit makes the condition and the value disagree.
  const marks = modelMarks(model, { current, isDefault, recommended, currentEffort, currentContext, currentFast });

  const chips = current
    ? []
    : [
        callbackChip(
          '使用',
          withNonce({
            action: ACTION_MODEL,
            op: MODEL_SELECT,
            ...scopeOf(scope),
            m: model.id,
            pv: provider,
            ...(page > 1 ? { pg: page } : {}),
            ...(query ? { q: query } : {}),
          }),
          { variant: 'primary', hoverTip: `切换到 ${cleanName || cleanId}` },
        ),
      ];

  const body: any[] = [
    md(`**${ink(name)}**${marks ? ` ${marks}` : ''}`, {
      size: 'normal',
    }),
    md(detail, { size: 'notation' }),
  ];
  const icon = vendorBadge(model, iconKeys);
  return panelRow(body, chips, { ...(current ? { border: 'sc_green' } : {}), ...(icon ? { icon } : {}) });
}

/** Greedy fixed-width packing of the provider tabs into rows that fit a desktop card. */
function packTabs(tabs) {
  const measured = tabs.map((tab) => ({
    ...tab,
    width: estimateChipWidth(`${tab.label} ${tab.count}`, { padding: 16, bold: tab.active }),
  }));
  const rows: any[] = [];
  let row: any[] = [];
  let used = 0;
  for (const tab of measured) {
    const cost = row.length === 0 ? tab.width : tab.width + 6;
    if (row.length > 0 && used + cost > TAB_ROW_MAX_PX) {
      rows.push(row);
      row = [];
      used = 0;
    }
    row.push(tab);
    used += row.length === 1 ? tab.width : cost;
  }
  if (row.length > 0) rows.push(row);
  // An orphan row of one tab looks broken; borrow one from the previous row when it still fits.
  if (rows.length > 1 && rows[rows.length - 1].length === 1 && rows[rows.length - 2].length > 2) {
    const previous = rows[rows.length - 2];
    const moved = previous[previous.length - 1];
    const last = rows[rows.length - 1][0];
    if (moved.width + 6 + last.width <= TAB_ROW_MAX_PX) {
      previous.pop();
      rows[rows.length - 1] = [moved, last];
    }
  }
  return rows;
}

/**
 * The `/model` picker.
 *
 * @param {object} input
 * @param {any[]} input.models `{id, name, provider, description, reasoning}`
 * @param {string|undefined} [input.current]
 * @param {string|undefined} [input.currentEffort]
 * @param {string|undefined} [input.reasoningEffort]
 * @param {any[]} [input.efforts]
 * @param {string|undefined} [input.currentContext]
 * @param {string|undefined} [input.contextOption]
 * @param {any[]} [input.contextOptions]
 * @param {string|undefined} [input.defaultModel]
 * @param {string|undefined} [input.recommendedModel] Model to mark as recommended in the list.
 * @param {string} [input.provider] Active provider filter.
 * @param {number} [input.page]
 * @param {string} [input.query]
 * @param {object} [input.scope]
 * @param {string} [input.note]
 * @param {'success'|'warning'} [input.noteTone]
 * @param {number} [input.pageSize] Overridden by the byte-budget retry.
 * @param {Record<string, string>} [input.iconKeys] Uploaded vendor badges, by vendor.
 * @param {string} [input.vendorIconKey] Explicit vendor badge key for the current model.
 */
export function modelPickerCard(input) {
  const { models, current, defaultModel, scope } = input;
  const pageSize = input.pageSize ?? MODEL_PAGE_SIZE;
  const query = input.query?.trim().toLowerCase() ?? '';
  const overridden = Boolean(current && defaultModel && current !== defaultModel);

  const currentModelObj =
    models.find((m) => m.id === current) ??
    (current ? models.find((m) => cleanModelDisplayName(m.id) === cleanModelDisplayName(current)) : undefined);
  const embeddedEffort = extractModelEffort(current);
  const activeEfforts =
    Array.isArray(input.efforts) && input.efforts.length > 0
      ? input.efforts
      : Array.isArray(currentModelObj?.reasoning?.efforts) && currentModelObj.reasoning.efforts.length > 0
        ? currentModelObj.reasoning.efforts
        : [];
  const rawActiveEffort =
    activeEfforts.length > 0 || embeddedEffort
      ? String(
          input.currentEffort ??
            input.reasoningEffort ??
            embeddedEffort ??
            currentModelObj?.reasoning?.defaultEffort ??
            activeEfforts[0]?.id ??
            '',
        ).trim()
      : '';
  const activeEffort = rawActiveEffort || undefined;

  const embeddedContext = extractModelContext(current);
  const activeContextOptions =
    Array.isArray(input.contextOptions) && input.contextOptions.length > 1
      ? input.contextOptions
      : Array.isArray(currentModelObj?.context?.options) && currentModelObj.context.options.length > 1
        ? currentModelObj.context.options
        : [];
  const rawActiveContext =
    activeContextOptions.length > 1 || embeddedContext
      ? String(
          input.currentContext ??
            input.contextOption ??
            embeddedContext ??
            currentModelObj?.context?.defaultContext ??
            activeContextOptions[0]?.id ??
            '',
        ).trim()
      : '';
  const activeContext = rawActiveContext || undefined;

  const fastSupported = Boolean(currentModelObj?.fast?.supported);
  const activeFast = fastSupported
    ? normalizeFastMode(input.currentFast) || (currentModelObj?.fast?.defaultFast === 'on' ? 'on' : 'off')
    : undefined;

  const searched = query
    ? models.filter(
        (model) =>
          model.id.toLowerCase().includes(query) || (model.name ?? '').toLowerCase().includes(query),
      )
    : models;

  const counts = new Map<any, any>();
  for (const model of searched) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);

  const filtered = input.provider ? searched.filter((model) => model.provider === input.provider) : searched;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(Math.max(1, input.page ?? 1), pages);
  const rows = filtered.slice((page - 1) * pageSize, page * pageSize);

  const elements: any[] = [];
  if (input.note) elements.push(noteLine(input.note, noteColor(input.noteTone)));

  if (current && activeEfforts.length > 0) {
    const activeEffortText = formatEffortLabel(activeEffort) || '默认';
    elements.push(
      panel(
        [
          md(
            `**${ink('思考强度')}**  ${muted(`当前：${activeEffortText} · 点击切换当前模型的推理深度`)}`,
            { size: 'notation' },
          ),
          chipRow(
            activeEfforts.map((ef) => {
              const efId = String(ef.id ?? ef.value ?? '');
              const efLabel = formatEffortLabel(efId, ef.name) || String(ef.name ?? efId);
              const isSelected = Boolean(activeEffort && efId.toLowerCase() === activeEffort.toLowerCase());
              return callbackChip(
                isSelected ? `● ${efLabel}` : efLabel,
                withNonce({
                  action: ACTION_MODEL,
                  op: MODEL_SELECT,
                  ...scopeOf(scope),
                  m: currentModelObj?.id ?? current,
                  ...(currentModelObj?.provider || input.provider
                    ? { pv: currentModelObj?.provider ?? input.provider }
                    : {}),
                  ef: efId,
                  stay: 1,
                  ...(page > 1 ? { pg: page } : {}),
                  ...(input.query ? { q: input.query } : {}),
                }),
                {
                  variant: isSelected ? 'primary' : 'secondary',
                  hoverTip: `将思考强度切换为「${efLabel}」`,
                },
              );
            }),
          ),
        ],
        { padding: '8px 12px 8px 12px' },
      ),
    );
  }

  if (current && activeContextOptions.length > 1) {
    const activeContextText = formatContextLabel(activeContext) || '默认';
    elements.push(
      panel(
        [
          md(
            `**${ink('上下文窗口')}**  ${muted(`当前：${activeContextText} · 点击切换当前模型的上下文长度`)}`,
            { size: 'notation' },
          ),
          chipRow(
            activeContextOptions.map((opt) => {
              const optId = String(opt.id ?? opt.value ?? '');
              const optLabel = formatContextLabel(optId, opt.name) || String(opt.name ?? optId);
              const isSelected = Boolean(activeContext && optId.toLowerCase() === activeContext.toLowerCase());
              return callbackChip(
                isSelected ? `● ${optLabel}` : optLabel,
                withNonce({
                  action: ACTION_MODEL,
                  op: MODEL_SELECT,
                  ...scopeOf(scope),
                  m: currentModelObj?.id ?? current,
                  ...(currentModelObj?.provider || input.provider
                    ? { pv: currentModelObj?.provider ?? input.provider }
                    : {}),
                  ctx: optId,
                  stay: 1,
                  ...(page > 1 ? { pg: page } : {}),
                  ...(input.query ? { q: input.query } : {}),
                }),
                {
                  variant: isSelected ? 'primary' : 'secondary',
                  hoverTip: `将上下文窗口切换为「${optLabel}」`,
                },
              );
            }),
          ),
        ],
        { padding: '8px 12px 8px 12px' },
      ),
    );
  }

  if (current && fastSupported) {
    elements.push(
      panel(
        [
          md(
            `**${ink('Fast 模式')}**  ${muted(`当前：${activeFast === 'on' ? '开启' : '关闭'} · ${input.recommendedModel ? '开启后用量更高，只影响这个会话' : '只影响这个会话'}`)}`,
            { size: 'notation' },
          ),
          chipRow(
            [
              { id: 'off', label: '关闭' },
              { id: 'on', label: '开启' },
            ].map((opt) => {
              const isSelected = activeFast === opt.id;
              return callbackChip(
                isSelected ? `● ${opt.label}` : opt.label,
                withNonce({
                  action: ACTION_MODEL,
                  op: MODEL_SELECT,
                  ...scopeOf(scope),
                  m: currentModelObj?.id ?? current,
                  ...(currentModelObj?.provider || input.provider
                    ? { pv: currentModelObj?.provider ?? input.provider }
                    : {}),
                  fst: opt.id,
                  stay: 1,
                  ...(page > 1 ? { pg: page } : {}),
                  ...(input.query ? { q: input.query } : {}),
                }),
                {
                  variant: isSelected ? 'primary' : 'secondary',
                  hoverTip: opt.id === 'on' ? '打开当前模型的 Fast 模式' : '关闭当前模型的 Fast 模式',
                },
              );
            }),
          ),
        ],
        { padding: '8px 12px 8px 12px' },
      ),
    );
  }

  if (query) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '6px',
      vertical_align: 'center',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [md(muted(`筛选「${plain(input.query, 20)}」`), { size: 'notation' })],
        },
        {
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [
            callbackChip(
              '清除',
              withNonce({
                action: ACTION_MODEL,
                op: MODEL_VIEW,
                ...scopeOf(scope),
                ...(input.provider ? { pv: input.provider } : {}),
              }),
              { variant: 'ghost', hoverTip: '清除检索词，显示全部' },
            ),
          ],
        },
      ],
    });
  }

  // The provider bar only appears when there is more than one provider to choose between.
  const providerNames = new Map<string, string>();
  for (const model of searched) {
    if (model.provider && model.providerName && !providerNames.has(model.provider)) {
      providerNames.set(model.provider, model.providerName);
    }
  }
  const vendors: any[] = [
    ...PROVIDER_ORDER.filter((provider) => (counts.get(provider) ?? 0) > 0),
    ...[...counts.keys()].filter(
      (provider) => provider && !PROVIDER_ORDER.includes(provider) && (counts.get(provider) ?? 0) > 0,
    ),
  ];
  if (vendors.length > 1) {
    const tabs: any[] = [
      { provider: undefined, label: '全部', count: searched.length, active: input.provider === undefined },
      ...vendors.map((provider) => ({
        provider,
        label: providerNames.get(provider) || providerLabel(provider),
        count: counts.get(provider) ?? 0,
        active: input.provider === provider,
      })),
    ];
    for (const row of packTabs(tabs)) {
      elements.push({
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: '6px',
        horizontal_align: 'left',
        columns: row.map((tab) => ({
          tag: 'column',
          width: `${tab.width}px`,
          elements: [
            callbackChip(
              tab.active ? `${tab.label} ${tab.count}` : `${ink(tab.label)} ${faint(tab.count)}`,
              withNonce({
                action: ACTION_MODEL,
                op: MODEL_VIEW,
                ...scopeOf(scope),
                ...(tab.provider ? { pv: tab.provider } : {}),
                ...(query ? { q: input.query } : {}),
              }),
              {
                variant: tab.active ? 'primary' : 'secondary',
                styled: !tab.active,
                width: 'fill',
                padding: '2px 8px 2px 8px',
              },
            ),
          ],
        })),
      });
    }
  }

  if (rows.length === 0) {
    elements.push(
      panel([
        md(muted(models.length ? '没有符合条件的模型，换个厂商或清除筛选。' : '当前没有可用的模型，稍后点「刷新」再试。'), {
          size: 'notation',
        }),
      ]),
    );
  } else {
    for (const model of rows) {
      elements.push(
        modelRow(model, scope, {
          current: model.id === current,
          isDefault: model.id === defaultModel,
          recommended: model.id === input.recommendedModel,
          currentEffort: activeEffort,
          currentContext: activeContext,
          currentFast: activeFast,
          page,
          query: input.query,
          provider: model.provider,
          iconKeys: input.iconKeys,
        }),
      );
    }
  }

  if (pages > 1) {
    const pageChip = (label, target) =>
      callbackChip(
        label,
        withNonce({
          action: ACTION_MODEL,
          op: MODEL_VIEW,
          ...scopeOf(scope),
          ...(input.provider ? { pv: input.provider } : {}),
          ...(target > 1 ? { pg: target } : {}),
          ...(query ? { q: input.query } : {}),
        }),
        { variant: 'ghost' },
      );
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      margin: '4px 0px 0px 0px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [page > 1 ? pageChip('‹ 上一页', page - 1) : spacerDiv()],
        },
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [md(faint(`${page} / ${pages}`), { size: 'notation', align: 'center' })],
        },
        {
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [page < pages ? pageChip('下一页 ›', page + 1) : spacerDiv()],
        },
      ],
    });
  }

  elements.push(footnote(`共 ${models.length} 个模型 · 只影响当前会话`));

  const pillActions: any[] = [menuBackChip(scope)];
  if (overridden && !input.recommendedModel) {
    pillActions.push(
      callbackChip(
        '恢复默认',
        withNonce({ action: ACTION_MODEL, op: MODEL_RESET, ...scopeOf(scope) }),
        { variant: 'ghost', hoverTip: `回到默认模型 ${defaultModel}` },
      ),
    );
  }
  pillActions.push(
    callbackChip(
      '刷新',
      withNonce({
        action: ACTION_MODEL,
        op: MODEL_VIEW,
        ...scopeOf(scope),
        ...(input.provider ? { pv: input.provider } : {}),
        ...(page > 1 ? { pg: page } : {}),
      }),
      { variant: 'ghost', hoverTip: REFRESH_TIP },
    ),
    panelCloseChip(scope),
  );

  const cleanCurrent = cleanModelDisplayName(currentModelObj?.name || current);
  const effortHeaderLabel = formatEffortLabel(activeEffort);
  const contextHeaderLabel = activeContext
    ? formatContextLabel(activeContext)
    : currentModelObj?.contextWindow
      ? formatTokens(currentModelObj.contextWindow)
      : '';
  const currentVendor = currentModelObj
    ? vendorOf(currentModelObj.id, currentModelObj.providerName ?? currentModelObj.provider)
    : current
      ? vendorOf(current, input.provider)
      : undefined;
  const titleIcon =
    input.vendorIconKey ?? (currentVendor ? input.iconKeys?.[currentVendor] : undefined);
  const subtitleMeta = [
    effortHeaderLabel ? `当前思考强度：${effortHeaderLabel}` : undefined,
    contextHeaderLabel ? `上下文窗口：${contextHeaderLabel}` : undefined,
  ].filter(Boolean);
  return themedCard({
    pill: { text: 'MODEL', color: 'sc_purple' },
    pillActions,
    title: plain(cleanCurrent || '未选择', 48),
    titleIcon,
    titleTag: effortHeaderLabel
      ? { text: `思考: ${effortHeaderLabel}`, color: 'sc_purple' }
      : contextHeaderLabel
        ? { text: `上下文: ${contextHeaderLabel}`, color: 'sc_purple' }
        : current
          ? { text: '当前', color: 'sc_green' }
          : undefined,
    subtitle:
      subtitleMeta.length > 0
        ? `${subtitleMeta.join(' · ')} · 点击直接切换模型${activeContextOptions.length > 1 ? '或窗口档位' : '或推理深度'}`
        : '点击直接切换模型',
    elements,
  });
}

/**
 * Render the picker under a byte budget.
 *
 * Feishu rejects an oversized card, and a long catalog is the one input that can exceed it. The
 * page shrinks before anything else does: a user seeing five models instead of six is a smaller
 * loss than a card that never renders.
 */
export function renderModelPicker(input) {
  let rendered = modelPickerCard({ ...input, pageSize: MODEL_PAGE_SIZE });
  for (const pageSize of [MODEL_PAGE_SIZE - 1, MODEL_PAGE_SIZE - 2, MODEL_PAGE_SIZE - 3]) {
    if (cardByteLength(rendered) <= MODEL_CARD_SAFE_BYTES) return rendered;
    rendered = modelPickerCard({ ...input, pageSize });
  }
  // **Measured, not assumed.** The loop above checks the render *before* it shrinks, so its last
  // candidate — the smallest page — was returned without ever being weighed, which is the one case
  // the budget exists for. A card over the ceiling is refused outright, not cropped.
  return cardByteLength(rendered) <= MODEL_CARD_SAFE_BYTES
    ? rendered
    : modelPickerCard({ ...input, pageSize: Math.max(1, MODEL_PAGE_SIZE - 4) });
}
