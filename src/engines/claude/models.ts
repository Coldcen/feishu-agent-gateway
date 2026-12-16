/**
 * Claude Code Multi-Config Model Scanner & Capability Enricher (`src/engines/claude/models.ts`).
 *
 * Scans local Claude Code configuration profiles and keeps each one's models together:
 * - `~/.claude/settings.json` (the file Claude Code loads by default; a local Kiro proxy is labeled Kiro)
 * - `~/.claude/settings.local.json` merged into that default profile
 * - `~/.claude/settings.<name>.json` (for example `settings.thirdparty.json`)
 * - `~/.claude.backup/settings.json`
 * - `~/.cc-switch/cc-switch.db` (`claude` & `claude-desktop` providers and model routes)
 *
 * Enriches every Claude / gateway model with:
 * - Standardized `reasoning` (`paramId: 'effort'`, `defaultEffort`, `efforts: [...]`)
 * - Standardized `context` (`paramId: 'context'`, `defaultContext`, `options: ['200k', '300k', '1m']`)
 * - Accurate `contextWindow` token counts and vendor `provider` classification
 *
 * @module src/engines/claude/models
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { vendorOf } from '../../channels/feishu/cards/design/vendor.js';
import {
  CURSOR_EFFORT_LABELS,
  extractCursorModelContext,
  inferCursorModelContext,
  parseContextWindowTokens,
  resolveKnownModelContextWindow,
  stripCursorModelVariant,
} from '../shared/models.js';
import { parseClaudeEnvList } from './probe.js';

const DEFAULT_CLAUDE_EFFORTS = [
  { id: 'low', name: '低' },
  { id: 'medium', name: '中' },
  { id: 'high', name: '高' },
  { id: 'xhigh', name: '超高' },
  { id: 'max', name: '最高' },
];

let sqliteModulePromise: Promise<any> | undefined;

function loadSqlite(): Promise<any> {
  if (!sqliteModulePromise) {
    const origEmitWarning = process.emitWarning;
    process.emitWarning = ((warning: any, ...args: any[]) => {
      const msg = typeof warning === 'string' ? warning : warning?.message;
      if (typeof msg === 'string' && msg.includes('SQLite is an experimental feature')) return;
      return (origEmitWarning as any).call(process, warning, ...args);
    }) as typeof process.emitWarning;
    sqliteModulePromise = import('node:sqlite')
      .catch(() => null)
      .finally(() => {
        process.emitWarning = origEmitWarning;
      });
  }
  return sqliteModulePromise;
}

/**
 * Normalize raw effort options from ACP `configOptions` or persisted state into the
 * standard `{ paramId: 'effort', defaultEffort, efforts }` shape expected by `/model`.
 */
function normalizeClaudeEffortMeta(
  rawEfforts?: any[],
  defaultEffort = 'high',
): { paramId: string; defaultEffort: string; efforts: Array<{ id: string; name: string }> } {
  const source = Array.isArray(rawEfforts) && rawEfforts.length > 0 ? rawEfforts : DEFAULT_CLAUDE_EFFORTS;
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
      paramId: 'effort',
      defaultEffort: 'high',
      efforts: [...DEFAULT_CLAUDE_EFFORTS],
    };
  }

  const resolvedDefault = efforts.some((e) => e.id.toLowerCase() === defaultEffort.toLowerCase())
    ? defaultEffort
    : efforts.some((e) => e.id.toLowerCase() === 'high')
      ? 'high'
      : efforts[0].id;

  return {
    paramId: 'effort',
    defaultEffort: resolvedDefault,
    efforts,
  };
}

/**
 * Determine whether a model supports reasoning effort controls.
 */
function supportsClaudeReasoning(modelId?: string, name?: string, description?: string): boolean {
  const combined = `${modelId ?? ''} ${name ?? ''} ${description ?? ''}`.toLowerCase();
  if (!combined.trim()) return false;
  if (/\b(?:default|opus|fable|sonnet|claude|gpt-5|gpt-6|o[134]|kimi-k[23]|deepseek|gemini|glm-5|grok-4)\b/.test(combined)) {
    return true;
  }
  return false;
}

/**
 * Infer context window options (`200K` / `300K` / `1M`) and token size for a Claude model entry.
 */
function inferClaudeContextMeta(
  modelId?: string,
  name?: string,
  description?: string,
  existingContext?: Record<string, any>,
): {
  context?: { paramId: string; defaultContext: string; options: Array<{ id: string; name: string; tokens: number }> };
  contextWindow?: number;
} {
  const rawId = String(modelId ?? '').trim();
  const rawName = String(name ?? '').trim();
  const rawDesc = String(description ?? '').trim();
  const combined = `${rawId} ${rawName} ${rawDesc}`;

  const explicitHint =
    extractCursorModelContext(rawId) ||
    extractCursorModelContext(rawName) ||
    extractCursorModelContext(rawDesc) ||
    (/\b1m\s+context\b|\[1m\]/i.test(combined) ? '1m' : undefined);

  const isSlot = /^(?:default|opus|fable|sonnet|haiku)$/i.test(stripCursorModelVariant(rawId));
  const targetProbe = isSlot
    ? rawName && !/^(?:default|opus|fable|sonnet|haiku)/i.test(rawName)
      ? rawName
      : (rawDesc.match(/(?:ofox\/[a-z0-9_-]+\/)?(?:claude|gpt|kimi|deepseek|gemini)-[a-z0-9._-]+(?:\[\d+[km]\])?/i)?.[0] ?? rawId)
    : rawId;

  const inferred = inferCursorModelContext(targetProbe, existingContext);
  if (inferred) {
    const defaultContext = explicitHint || inferred.defaultContext;
    const context = {
      ...inferred,
      paramId: String(inferred.paramId || 'context'),
      defaultContext,
    };
    const contextWindow = resolveKnownModelContextWindow(targetProbe, undefined, context, defaultContext);
    return { context, contextWindow };
  }

  const lower = `${targetProbe} ${rawId}`.toLowerCase();
  if (/\b(?:opus|sonnet|fable)\b/.test(lower) && !/\bhaiku\b/.test(lower)) {
    const isGen5Or47 = /(?:opus-5|sonnet-5|fable-5|opus-4[.-][78]|fable)/.test(lower);
    const baseOpt = isGen5Or47
      ? { id: '300k', name: '300K', tokens: 300_000 }
      : { id: '200k', name: '200K', tokens: 200_000 };
    const defaultContext = explicitHint || baseOpt.id;
    const context = {
      paramId: 'context',
      defaultContext,
      options: [
        baseOpt,
        { id: '1m', name: '1M', tokens: 1_000_000 },
      ],
    };
    const contextWindow = defaultContext === '1m' ? 1_000_000 : baseOpt.tokens;
    return { context, contextWindow };
  }

  if (/\bhaiku\b/.test(lower) && explicitHint === '1m') {
    const context = {
      paramId: 'context',
      defaultContext: '1m',
      options: [
        { id: '200k', name: '200K', tokens: 200_000 },
        { id: '1m', name: '1M', tokens: 1_000_000 },
      ],
    };
    return { context, contextWindow: 1_000_000 };
  }

  const contextWindow =
    (explicitHint ? parseContextWindowTokens(explicitHint) : undefined) ??
    resolveKnownModelContextWindow(targetProbe) ??
    resolveKnownModelContextWindow(rawId) ??
    (/\bhaiku\b/i.test(lower) ? 200_000 : undefined);

  return { contextWindow };
}

/**
 * Enrich a single Claude model record with standardized `provider`, `reasoning`, `context`, and `contextWindow`.
 */
export function enrichClaudeModel(
  model: Record<string, any>,
  rawEfforts?: any[],
  defaultEffort = 'high',
): Record<string, any> {
  const id = String(model?.id ?? model?.value ?? '').trim();
  const name = String(model?.name ?? model?.label ?? id).trim();
  const description = typeof model?.description === 'string' ? model.description.trim() : undefined;

  const vendorProbe =
    /^(?:default|opus|fable|sonnet|haiku)$/i.test(stripCursorModelVariant(id))
      ? `${name} ${description ?? ''} anthropic`
      : `${id} ${name}`;
  const detectedVendor = vendorOf(vendorProbe, model?.provider);
  const provider = detectedVendor && detectedVendor !== 'other' ? detectedVendor : (model?.provider || 'anthropic');

  const existingEfforts = model?.reasoning?.efforts ?? model?.reasoning?.options ?? rawEfforts;
  const reasoning = supportsClaudeReasoning(id, name, description)
    ? normalizeClaudeEffortMeta(existingEfforts, model?.reasoning?.defaultEffort || defaultEffort)
    : undefined;

  const { context, contextWindow } = inferClaudeContextMeta(id, name, description, model?.context);
  const finalWindow = model?.contextWindow ?? contextWindow;

  return {
    ...model,
    id,
    name,
    provider,
    ...(description ? { description } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(context ? { context } : {}),
    ...(finalWindow ? { contextWindow: finalWindow } : {}),
  };
}

export interface ClaudeConfigProfile {
  id: string;
  label: string;
  /** The profile Claude Code loads when no `--settings` file is passed. */
  isDefault: boolean;
  env: Record<string, string>;
  models: Record<string, any>[];
}

/** `kiro::opus` → profile + the id Claude Code itself understands. */
export function parseClaudeCatalogModelId(raw?: string): { profileId?: string; wireModel: string } {
  const text = String(raw ?? '').trim();
  const splitAt = text.indexOf('::');
  if (splitAt > 0) {
    const profileId = text.slice(0, splitAt).trim();
    const wireModel = text.slice(splitAt + 2).trim();
    if (profileId && wireModel) return { profileId, wireModel };
  }
  return { wireModel: text };
}

/** Unique picker id when more than one profile is present; otherwise the wire id. */
export function claudeCatalogModelId(profileId: string | undefined, wireModel: string, multipleProfiles: boolean): string {
  if (!multipleProfiles || !profileId) return wireModel;
  return `${profileId}::${wireModel}`;
}

function isKiroProxyEnv(env: Record<string, string>): boolean {
  const base = String(env.ANTHROPIC_BASE_URL || '').toLowerCase();
  const token = String(env.ANTHROPIC_AUTH_TOKEN || '').trim();
  return /(?:127\.0\.0\.1|localhost):3456/.test(base) || token === 'kiro-local' || base.includes('kiro');
}

function profileIdentity(fileId: string, env: Record<string, string>): { id: string; label: string } {
  if (fileId === 'kiro' || isKiroProxyEnv(env)) return { id: 'kiro', label: 'Kiro' };
  if (fileId === 'thirdparty') return { id: 'thirdparty', label: 'THIRDPARTY' };
  if (fileId === 'default') return { id: 'default', label: '默认' };
  if (fileId === 'backup') return { id: 'backup', label: '备份' };
  const short = fileId.trim();
  if (short.length > 0 && short.length <= 4) return { id: short.toLowerCase(), label: short.toUpperCase() };
  return { id: short.toLowerCase(), label: short.charAt(0).toUpperCase() + short.slice(1) };
}

function stringEnv(raw: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return env;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && value.trim()) env[key] = value;
  }
  return env;
}

function canonicalModelKey(raw: string): string {
  return (stripCursorModelVariant(raw) || raw).toLowerCase().replace(/(?<=\d)\.(?=\d)/g, '-');
}

function readJsonSafe(filePath: string): Record<string, any> | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Ignore malformed JSON
  }
  return null;
}

function modelsFromSettings(
  settings: Record<string, any>,
  rawEfforts?: any[],
  meta?: Record<string, any>,
): Record<string, any>[] {
  const sEnv = stringEnv(settings.env);
  const entries: Array<{ wire: string; name?: string; description?: string; has1m: boolean }> = [];
  const seen = new Set<string>();

  const consider = (raw: unknown, name?: string, description?: string) => {
    const rawText = String(raw ?? '').trim();
    if (!rawText) return;
    if (/^(?:default|opus|fable|sonnet|haiku)$/i.test(stripCursorModelVariant(rawText))) return;
    const wire = stripCursorModelVariant(rawText) || rawText;
    const key = canonicalModelKey(wire);
    if (!key || seen.has(key)) return;
    seen.add(key);
    entries.push({
      wire,
      name: name?.trim() || undefined,
      description: description?.trim() || undefined,
      has1m: /\[1m\]/i.test(rawText),
    });
  };

  const named = (target: string | undefined, explicit?: string) => {
    const clean = stripCursorModelVariant(target || '') || String(target || '').trim();
    return explicit?.trim() || clean;
  };

  consider(sEnv.ANTHROPIC_DEFAULT_OPUS_MODEL, named(sEnv.ANTHROPIC_DEFAULT_OPUS_MODEL, sEnv.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME));
  consider(sEnv.ANTHROPIC_DEFAULT_FABLE_MODEL, named(sEnv.ANTHROPIC_DEFAULT_FABLE_MODEL, sEnv.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME));
  consider(sEnv.ANTHROPIC_DEFAULT_SONNET_MODEL, named(sEnv.ANTHROPIC_DEFAULT_SONNET_MODEL, sEnv.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME));
  consider(sEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL, named(sEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL, sEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME));
  consider(sEnv.ANTHROPIC_MODEL || settings.model, 'Default (recommended)');
  consider(
    sEnv.ANTHROPIC_CUSTOM_MODEL_OPTION,
    named(sEnv.ANTHROPIC_CUSTOM_MODEL_OPTION, sEnv.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME),
    sEnv.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION,
  );

  if (Array.isArray(settings.inferenceModels)) {
    for (const item of settings.inferenceModels) {
      if (!item || typeof item !== 'object') continue;
      const id = String((item as any).name || '').trim();
      const label = String((item as any).labelOverride || '').trim();
      consider(id, label || id);
    }
  }
  if (Array.isArray(settings.availableModels)) {
    for (const item of settings.availableModels) {
      if (typeof item === 'string') consider(item);
    }
  }
  if (settings.modelOverrides && typeof settings.modelOverrides === 'object') {
    for (const [alias, target] of Object.entries(settings.modelOverrides as Record<string, unknown>)) {
      if (typeof target === 'string') consider(target, alias);
    }
  }
  const routes = meta?.claudeDesktopModelRoutes;
  if (routes && typeof routes === 'object') {
    for (const [routeKey, routeVal] of Object.entries(routes as Record<string, any>)) {
      const routeModel = String(routeVal?.model || routeKey).trim();
      const override = String(routeVal?.labelOverride || '').trim();
      consider(routeVal?.supports1m ? `${routeModel}[1m]` : routeModel, override || routeModel);
      if (override && override !== routeModel) consider(override);
    }
  }

  return entries.map((entry) => {
    const friendly = entry.name && entry.name !== entry.wire ? entry.name : entry.wire;
    const enriched = enrichClaudeModel(
      {
        id: entry.wire,
        name: friendly,
        description: friendly !== entry.wire ? entry.wire : entry.description,
      },
      rawEfforts,
    );
    if (entry.has1m && enriched.context) {
      enriched.context.defaultContext = '1m';
      enriched.contextWindow = 1_000_000;
    }
    enriched.wireModel = entry.wire;
    return enriched;
  });
}

function mergeSettings(base: Record<string, any>, extra: Record<string, any>): Record<string, any> {
  const env = { ...stringEnv(base.env), ...stringEnv(extra.env) };
  return { ...base, ...extra, env };
}

function slugProfileId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'profile';
}

/**
 * Scan local Claude configuration profiles.
 *
 * Each profile keeps its own model list and gateway env. The same model id can exist in Kiro and
 * in another profile without collapsing into one row.
 */
export async function scanLocalClaudeModels({
  env = process.env,
  cwd,
  claudeEnv = [],
  rawEfforts,
}: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  claudeEnv?: string[];
  rawEfforts?: any[];
} = {}): Promise<{
  models: Record<string, any>[];
  profiles: ClaudeConfigProfile[];
  profileEnvsByModel: Map<string, Record<string, string>>;
}> {
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const configDir = env?.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const drafts: Array<{
    fileId: string;
    settings: Record<string, any>;
    meta?: Record<string, any>;
    label?: string;
    isDefault?: boolean;
  }> = [];

  // 1. Default profile: settings.json, with settings.local.json and a different workspace file overlaid.
  const userSettingsPath = join(configDir, 'settings.json');
  let defaultSettings = readJsonSafe(userSettingsPath) ?? { env: {} };
  let hasDefault = Boolean(readJsonSafe(userSettingsPath));
  const localSettings = readJsonSafe(join(configDir, 'settings.local.json'));
  if (localSettings) {
    hasDefault = true;
    defaultSettings = mergeSettings(defaultSettings, localSettings);
  }
  if (cwd) {
    const workspaceSettingsPath = join(cwd, '.claude', 'settings.json');
    if (workspaceSettingsPath !== userSettingsPath) {
      const workspaceSettings = readJsonSafe(workspaceSettingsPath);
      if (workspaceSettings) {
        hasDefault = true;
        defaultSettings = mergeSettings(defaultSettings, workspaceSettings);
      }
    }
    const workspaceLocalPath = join(cwd, '.claude', 'settings.local.json');
    const workspaceLocal = readJsonSafe(workspaceLocalPath);
    if (workspaceLocal) {
      hasDefault = true;
      defaultSettings = mergeSettings(defaultSettings, workspaceLocal);
    }
  }
  const cfgEnv = parseClaudeEnvList(claudeEnv);
  if (Object.keys(cfgEnv).length > 0) {
    hasDefault = true;
    defaultSettings = mergeSettings(defaultSettings, { env: cfgEnv });
  }
  if (hasDefault) drafts.push({ fileId: 'default', settings: defaultSettings, isDefault: true });

  // 2. Named profiles: ~/.claude/settings.<name>.json (settings.thirdparty.json → THIRDPARTY).
  if (existsSync(configDir)) {
    try {
      const names = readdirSync(configDir)
        .filter((name) => /^settings\.[^.]+\.json$/i.test(name) && name.toLowerCase() !== 'settings.local.json')
        .sort();
      for (const name of names) {
        const data = readJsonSafe(join(configDir, name));
        if (!data) continue;
        const fileId = name.slice('settings.'.length, -'.json'.length);
        drafts.push({ fileId, settings: data });
      }
    } catch {}
  }

  // 3. The previous provider snapshot cc-switch keeps beside the live file.
  const backupSettings = readJsonSafe(join(home, '.claude.backup', 'settings.json'));
  if (backupSettings) drafts.push({ fileId: 'backup', settings: backupSettings });

  // 4. `~/.cc-switch/cc-switch.db` providers (`claude` & `claude-desktop`)
  const ccSwitchDbPath = join(home, '.cc-switch', 'cc-switch.db');
  if (existsSync(ccSwitchDbPath)) {
    const sqlite = await loadSqlite();
    if (sqlite?.DatabaseSync) {
      let db: any;
      try {
        db = new sqlite.DatabaseSync(ccSwitchDbPath, { readOnly: true });
        const rows = db
          .prepare(
            "SELECT name, app_type, is_current, settings_config, meta FROM providers WHERE app_type IN ('claude', 'claude-desktop') ORDER BY is_current DESC",
          )
          .all();
        for (const row of rows ?? []) {
          try {
            const settings = typeof row.settings_config === 'string' ? JSON.parse(row.settings_config) : null;
            const meta = typeof row.meta === 'string' ? JSON.parse(row.meta) : undefined;
            if (settings && typeof settings === 'object') {
              const label = String(row.name || row.app_type || 'cc-switch');
              drafts.push({ fileId: `cc-${slugProfileId(label)}`, label, settings, meta });
            }
          } catch {}
        }
      } catch {
        // Ignore sqlite errors
      } finally {
        try {
          db?.close();
        } catch {}
      }
    }
  }

  const usedIds = new Set<string>();
  const profiles: ClaudeConfigProfile[] = [];
  for (const draft of drafts) {
    const env = stringEnv(draft.settings.env);
    const identity = draft.label ? { id: draft.fileId, label: draft.label } : profileIdentity(draft.fileId, env);
    let id = identity.id;
    if (usedIds.has(id)) id = `${id}-${profiles.length + 1}`;
    usedIds.add(id);
    const models = modelsFromSettings(draft.settings, rawEfforts, draft.meta);
    if (models.length === 0 && Object.keys(env).length === 0) continue;
    profiles.push({
      id,
      label: identity.label,
      isDefault: Boolean(draft.isDefault),
      env,
      models,
    });
  }

  const multiple = profiles.filter((profile) => profile.models.length > 0).length > 1;
  const models: Record<string, any>[] = [];
  const profileEnvsByModel = new Map<string, Record<string, string>>();
  const defaultProfile = profiles.find((profile) => profile.isDefault) ?? profiles[0];
  for (const profile of profiles) {
    for (const model of profile.models) {
      const wire = String(model.wireModel || model.id);
      model.profileId = profile.id;
      model.profileLabel = profile.label;
      model.wireModel = wire;
      model.id = claudeCatalogModelId(profile.id, wire, multiple);
      models.push(model);
      const keys = [model.id.toLowerCase(), `${profile.id}::${wire}`.toLowerCase()];
      if (profile === defaultProfile) keys.push(wire.toLowerCase(), canonicalModelKey(wire));
      for (const key of keys) {
        if (!profileEnvsByModel.has(key)) profileEnvsByModel.set(key, profile.env);
      }
    }
  }

  return { models, profiles, profileEnvsByModel };
}

/**
 * Merge live ACP `configOptions` models with locally scanned multi-config models.
 */
export function mergeClaudeCatalogModels(
  acpModels: Record<string, any>[],
  localModels: Record<string, any>[],
  rawEfforts?: any[],
): Record<string, any>[] {
  const merged: Record<string, any>[] = [];
  const byKey = new Map<string, Record<string, any>>();
  const byName = new Map<string, Record<string, any>>();
  const canonicalKey = (raw: string) =>
    stripCursorModelVariant(raw)
      .toLowerCase()
      .replace(/(?<=\d)\.(?=\d)/g, '-');

  for (const item of acpModels) {
    const rawId = String(item?.id ?? item?.value ?? '').trim();
    const isSlot = /^(?:default|opus|fable|sonnet|haiku)$/i.test(rawId);
    const has1m = /\[1m\]/i.test(rawId) || /\b1m\s+context\b/i.test(String(item?.name ?? item?.description ?? ''));
    const cleanId = isSlot ? rawId.toLowerCase() : stripCursorModelVariant(rawId) || rawId;
    const enriched = enrichClaudeModel({ ...item, id: cleanId }, rawEfforts);
    if (has1m && enriched.context) {
      enriched.context.defaultContext = '1m';
      enriched.contextWindow = 1_000_000;
    }
    const key = canonicalKey(enriched.id);
    const nameKey = canonicalKey(enriched.name || '');
    const existing = byKey.get(key);
    if (existing) {
      if (has1m && existing.context) {
        existing.context.defaultContext = '1m';
        existing.contextWindow = 1_000_000;
      }
      if (!existing.context && enriched.context) existing.context = enriched.context;
      if (!existing.contextWindow && enriched.contextWindow) existing.contextWindow = enriched.contextWindow;
      continue;
    }
    byKey.set(key, enriched);
    if (nameKey) byName.set(nameKey, enriched);
    merged.push(enriched);
  }

  for (const local of localModels) {
    const enriched = enrichClaudeModel(local, rawEfforts);
    const key = canonicalKey(enriched.id);
    const nameKey = canonicalKey(enriched.name || '');
    const existing = byKey.get(key) ?? (nameKey ? byName.get(nameKey) : undefined);
    if (existing) {
      const isSlot = /^(?:default|opus|fable|sonnet|haiku)$/i.test(key);
      if (isSlot) {
        if (enriched.name) existing.name = enriched.name;
        if (enriched.description) existing.description = enriched.description;
        if (enriched.context) existing.context = enriched.context;
        if (enriched.contextWindow) existing.contextWindow = enriched.contextWindow;
      }
      if (!existing.context && enriched.context) existing.context = enriched.context;
      if (!existing.contextWindow && enriched.contextWindow) existing.contextWindow = enriched.contextWindow;
      if (!existing.reasoning && enriched.reasoning) existing.reasoning = enriched.reasoning;
      continue;
    }
    byKey.set(key, enriched);
    if (nameKey) byName.set(nameKey, enriched);
    merged.push(enriched);
  }

  return merged;
}
