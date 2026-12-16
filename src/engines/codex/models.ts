/**
 * Codex mode ids and model-catalog enrichment (`src/engines/codex/models.ts`).
 *
 * Mode ids match `@agentclientprotocol/codex-acp` (`INITIAL_AGENT_MODE` / `session/set_config_option`).
 *
 * @module src/engines/codex/models
 */

import { economicalDefaultEffort } from '../shared/models.js';

export type CodexModeId = 'read-only' | 'workspace-write' | 'agent' | 'agent-full-access';

/**
 * Prefix of a user-defined Codex permission profile as an ACP mode id (codex-acp >= 2.12).
 * The profile itself lives in the user's `~/.codex/config.toml`; the gateway only passes the id on.
 */
export const PERMISSION_PROFILE_PREFIX = 'permission-profile:';

export const CODEX_MODES: Array<{
  id: CodexModeId;
  name: string;
  description: string;
  isDefault?: boolean;
}> = [
  {
    id: 'read-only',
    name: 'Codex 只读',
    description: '只读查看代码与回答问题，不修改工作区',
  },
  {
    id: 'workspace-write',
    name: 'Codex 工作区可写',
    description: '允许修改当前工作区文件；终端与越界操作仍走飞书审批',
  },
  {
    id: 'agent',
    name: 'Codex Agent',
    description: '默认编码模式：改文件、跑命令，工具权限逐条回到飞书卡片',
    isDefault: true,
  },
  {
    id: 'agent-full-access',
    name: 'Codex 全权限',
    description: '沙箱全开。危险操作仍建议保留飞书审批，不要当成静默放行',
  },
];

const DEFAULT_CODEX_EFFORTS = [
  { id: 'low', name: '低' },
  { id: 'medium', name: '中' },
  { id: 'high', name: '高' },
  { id: 'xhigh', name: '超高' },
];

export const DEFAULT_CODEX_MODELS = [
  {
    id: 'default',
    name: 'Codex 默认模型',
    provider: 'openai',
    description: '连接后以适配器返回的模型列表为准，连接前不指定具体型号',
  },
];

/**
 * Map a Feishu `/mode` id onto a Codex ACP mode.
 */
export function normalizeCodexMode(mode?: unknown): CodexModeId | `${typeof PERMISSION_PROFILE_PREFIX}${string}` {
  // A profile id is the user's own name for it: kept as written, not lower-cased
  const exact = String(mode ?? '').trim();
  if (exact.startsWith(PERMISSION_PROFILE_PREFIX) && exact.length > PERMISSION_PROFILE_PREFIX.length) {
    return exact as `${typeof PERMISSION_PROFILE_PREFIX}${string}`;
  }
  const raw = exact.toLowerCase().replace(/[_\s]+/g, '-');
  if (raw === 'read-only' || raw === 'readonly' || raw === 'plan' || raw === 'ask') return 'read-only';
  if (raw === 'workspace-write' || raw === 'write' || raw === 'workspace') return 'workspace-write';
  if (
    raw === 'agent-full-access' ||
    raw === 'full' ||
    raw === 'full-access' ||
    raw === 'yolo' ||
    raw === 'unrestricted'
  ) {
    return 'agent-full-access';
  }
  return 'agent';
}

/**
 * Keep the GPT prefix in the CLI label and restore it in shortened ACP labels and cached catalogs.
 */
export function formatCodexModelName(displayName: string, id = ''): string {
  const raw = String(displayName ?? '').trim();
  const label = raw.replace(/^gpt[-\s]+/i, '');
  if (label === raw && !/^gpt-\d/i.test(id)) return raw;
  const parts = label.match(/^(\d+(?:\.\d+)*)(?:[-/\s]+(.+))?$/);
  if (!parts) return raw;
  const [, version, suffix] = parts;
  return [`GPT-${version}`, ...(suffix?.split(/[-/\s]+/).filter(Boolean).map(capitalizeEffort) ?? [])].join(' ');
}

function capitalizeEffort(effort: string): string {
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * Turn `codex debug models` output into the catalog `/model` renders.
 *
 * The adapter only publishes its catalog on a `session/new|load` handshake, so a gateway that has
 * not spoken to Codex since a model was added keeps serving the list it persisted last time.
 * `codex debug models` prints the very catalog that handshake would read, including models added
 * through `model_catalog_json` (magpie routing groups) or a newer bundled catalog.
 *
 * `visibility: hide` rows are dropped to match app-server `model/list`: those are internal models
 * (`codex-auto-review`, `gpt-reserve`) the adapter never offers in its own picker.
 */
export function codexCatalogFromDebugModels(raw: any): { models: any[]; efforts: any[] } {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
  const effortsSeen = new Map<string, { id: string; name: string }>();
  const models: any[] = [];
  let recommended: any;
  let priority = Infinity;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const visibility = String(entry.visibility ?? 'list').trim().toLowerCase();
    if (visibility && visibility !== 'list') continue;
    const id = String(entry.slug ?? entry.id ?? '').trim();
    if (!id) continue;
    const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
    const efforts: Array<{ id: string; name: string }> = [];
    for (const level of levels) {
      const effortId = String(level?.effort ?? level?.id ?? level ?? '').trim();
      if (!effortId || efforts.some((item) => item.id === effortId)) continue;
      const effort = { id: effortId, name: capitalizeEffort(effortId) };
      efforts.push(effort);
      if (!effortsSeen.has(effortId)) effortsSeen.set(effortId, effort);
    }
    const display = String(entry.display_name ?? entry.name ?? id).trim();
    const model = {
      id,
      name: formatCodexModelName(display || id, id),
      provider: 'openai',
      ...(entry.description ? { description: String(entry.description) } : {}),
      ...(Array.isArray(entry.additional_speed_tiers) && entry.additional_speed_tiers.includes('fast')
        ? { fast: CODEX_FAST_OPTION }
        : {}),
      ...(efforts.length > 0
        ? {
            reasoning: {
              paramId: 'effort',
              // Same preference as `enrichCodexModel`: medium when the model has it, else the
              // cheapest sensible level the catalog offers.
              defaultEffort: efforts.some((item) => item.id === 'medium')
                ? 'medium'
                : economicalDefaultEffort(efforts) || efforts[0].id,
              efforts,
            },
          }
        : {}),
    };
    models.push(model);
    const rank = typeof entry.priority === 'number' ? entry.priority : Infinity;
    if (entry.is_default === true || entry.isDefault === true) {
      recommended = model;
      priority = -Infinity;
    } else if (rank < priority) {
      recommended = model;
      priority = rank;
    }
  }
  if (recommended) recommended.isDefault = true;
  return { models, efforts: [...effortsSeen.values()] };
}

export const CODEX_FAST_OPTION = { supported: true, paramId: 'fast-mode', defaultFast: 'off' };

/**
 * Attach the effort picker shape `/model` already understands.
 */
export function enrichCodexModel(model: Record<string, any>, rawEfforts?: any[]): Record<string, any> {
  const source = Array.isArray(rawEfforts) && rawEfforts.length > 0 ? rawEfforts : DEFAULT_CODEX_EFFORTS;
  const efforts = source
    .map((item) => {
      const id = String(item?.id ?? item?.value ?? item ?? '').trim();
      if (!id) return undefined;
      return { id, name: String(item?.name ?? item?.label ?? id) };
    })
    .filter(Boolean);
  const defaultEffort = efforts.some((item) => item?.id === 'medium')
    ? 'medium'
    : economicalDefaultEffort(efforts) || efforts.find((item) => item?.id)?.id || 'medium';
  return {
    ...model,
    name: formatCodexModelName(model.name || model.id, model.id),
    provider: model.provider || 'openai',
    reasoning: model.reasoning ?? {
      paramId: 'effort',
      defaultEffort,
      efforts: efforts.length > 0 ? efforts : DEFAULT_CODEX_EFFORTS,
    },
  };
}
