/**
 * Engine Catalog & Session ID Contract (`src/engines/catalog.ts`).
 *
 * Pure, dependency-free metadata and predicates for the Multi-Agent Gateway's registered backend
 * engines (`dsh`, `cursor`, `claude`, `kiro`, and `codex`).
 * Separating this from the process-spawning driver modules keeps UI, slash-command handlers,
 * and schema layers decoupled from runtime adapters.
 *
 * @module src/engines/catalog
 */

import type { EngineCatalogItem, EngineId } from '../types/engine.js';

export const CURSOR_PREFIX = 'cursor:';
export const CLAUDE_PREFIX = 'claude:';
export const KIRO_PREFIX = 'kiro:';
export const CODEX_PREFIX = 'codex:';
export const QODER_PREFIX = 'qoder:';
export const ANTIGRAVITY_PREFIX = 'antigravity:';
export const PASEO_PREFIX = 'paseo:';

const ENGINE_PREFIX: Record<EngineId, string> = {
  dsh: '',
  cursor: CURSOR_PREFIX,
  claude: CLAUDE_PREFIX,
  kiro: KIRO_PREFIX,
  codex: CODEX_PREFIX,
  qoder: QODER_PREFIX,
  antigravity: ANTIGRAVITY_PREFIX,
  paseo: PASEO_PREFIX,
};

export const ENGINE_IDS: readonly EngineId[] = ['dsh', 'cursor', 'claude', 'kiro', 'codex', 'qoder', 'antigravity', 'paseo'] as const;

/**
 * One row per engine. Everything outside an engine's own directory that varies by engine (labels,
 * colors, logo, login style, skill search order, error hints) reads it from here, so adding an engine
 * is one row plus its driver.
 */
export const ENGINE_CATALOG: EngineCatalogItem[] = [
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    description: '内置 DeepSeek Harness 引擎（完整技能、工作区与审批流）',
    prefix: ENGINE_PREFIX.dsh,
    shortName: 'DSH',
    vendorKey: 'dsh',
    pillColor: 'sc_blue',
    tagColor: 'wathet',
    diagnostics: {
      modelFix: '请在 DeepSeek Harness 桌面端「设置 → 模型」检查该模型提供商配置与模型 ID{model} 是否正确',
      authTitle: 'DeepSeek Harness 模型凭据未配置或 API Key 已失效',
      authFix:
        '请打开本机 DeepSeek Harness 桌面端检查模型 API Key 配置（~/.dsh/.credentials.yaml），或发送 /engine 切换到其他已就绪引擎。',
      authShowsRaw: true,
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    description: '本机 Cursor Agent CLI 引擎（复用 Cursor 登录态、模型与代码编辑能力）',
    prefix: ENGINE_PREFIX.cursor,
    shortName: 'Cursor',
    vendorKey: 'cursor',
    pillColor: 'sc_purple',
    tagColor: 'violet',
    browserLogin: true,
    diagnostics: {
      modelFix: '该模型{model}可能受当前团队订阅策略限制或已下线，切换为 Auto 或其他可用模型即可',
      authTitle: 'Cursor 尚未登录或登录态已过期',
      authFix:
        '网关会在运行电脑自动拉起浏览器登录；若未弹出，请在本机终端运行 `cursor-agent login` 完成登录，随后点击下方「重试」（或发送 /engine 切换其他引擎）。',
    },
  },
  {
    id: 'claude',
    name: 'Claude Code',
    description: '本机 Claude Code 引擎（支持官方订阅、第三方网关 API 配置与终端历史会话接力）',
    prefix: ENGINE_PREFIX.claude,
    shortName: 'Claude',
    vendorKey: 'anthropic',
    pillColor: 'sc_yellow',
    tagColor: 'orange',
    requiresOnline: true,
    diagnostics: {
      modelFix:
        '若使用第三方网关或 cc-switch，请检查 ~/.claude/settings.json 的 ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_*_MODEL 是否填了当前网关不支持的模型名{model}',
      gatewayFix:
        '请确认本机模型路由服务（如 cc-switch / claude-code-router）或代理软件已启动，或检查 ~/.claude/settings.json 中的 ANTHROPIC_BASE_URL。',
      authTitle: 'Claude Code 认证失败（API Key / Token 无效或登录已过期）',
      authFix:
        '若使用第三方网关（如 cc-switch），请检查 ~/.claude/settings.json 中的 ANTHROPIC_AUTH_TOKEN 与 ANTHROPIC_BASE_URL 是否有效；若使用官方订阅，请在本机终端运行 `claude` 后输入 `/login`。',
      authShowsRaw: true,
    },
  },
  {
    id: 'kiro',
    name: 'Kiro',
    description: '本机 Kiro CLI 引擎（支持 Spec/Plan 模式、Steering、多模型切换与终端历史会话接力）',
    prefix: ENGINE_PREFIX.kiro,
    shortName: 'Kiro',
    vendorKey: 'kiro',
    pillColor: 'sc_purple',
    tagColor: 'indigo',
    browserLogin: true,
    requiresOnline: true,
    skillAffinity: ['claude'],
    diagnostics: {
      modelFix: '该模型{model}在当前 Kiro 账号或区域下不可用，用 /model 切换其他模型即可',
      authTitle: 'Kiro 尚未登录或组织登录态已过期',
      authFix: '请在电脑弹出的浏览器页面完成确认（或在本机终端运行 `kiro-cli login`），完成后点击下方「重试」。',
    },
  },
  {
    id: 'codex',
    name: 'Codex',
    description: '本机 Codex CLI 引擎（经官方 ACP 适配器，支持模型、推理强度、四档权限模式与终端历史接力）',
    prefix: ENGINE_PREFIX.codex,
    shortName: 'Codex',
    vendorKey: 'openai',
    pillColor: 'sc_green',
    tagColor: 'turquoise',
    requiresOnline: true,
    diagnostics: {
      modelFix: '请检查 ~/.codex/config.toml 中的 model{model} 与 model_providers 是否匹配当前网关支持的模型',
      gatewayFix: '请确认本机模型网关或代理软件已启动，或检查 ~/.codex/config.toml 中的 base_url。',
      authTitle: 'Codex 认证失败（登录已过期或 API Key 无效）',
      authFix: '请在本机终端运行 `codex login` 重新登录，或检查 ~/.codex/config.toml 与 CODEX_API_KEY 配置。',
      authShowsRaw: true,
    },
  },
  {
    id: 'qoder',
    name: 'Qoder',
    description: '本机 Qoder CLI 引擎（原生 ACP，多模型按积分计费，支持权限模式、/quest、原生回退与终端历史接力）',
    prefix: ENGINE_PREFIX.qoder,
    shortName: 'Qoder',
    vendorKey: 'qoder',
    pillColor: 'sc_green',
    tagColor: 'lime',
    requiresOnline: true,
    skillAffinity: ['claude'],
    diagnostics: {
      modelFix: '该模型{model}在当前 Qoder 账号下不可用或额度不足，用 /model 切换其他模型（Efficient 不消耗积分）',
      authTitle: 'Qoder 尚未登录或登录已过期',
      authFix: '请在运行网关的电脑终端执行 `qodercli login` 完成浏览器授权，或配置 QODER_PERSONAL_ACCESS_TOKEN，完成后点击下方「重试」。',
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    description: '本机 Google Antigravity CLI 引擎（原生 ACP，支持多模型、思考强度、四档权限/Plan 模式与本地历史接力）',
    prefix: ENGINE_PREFIX.antigravity,
    shortName: 'AGY',
    vendorKey: 'google',
    pillColor: 'sc_blue',
    tagColor: 'blue',
    requiresOnline: true,
    skillAffinity: ['claude'],
    diagnostics: {
      modelFix: '该模型{model}在当前 Antigravity 账号或套餐下不可用，用 /model 切换其他可用模型即可',
      authTitle: 'Antigravity 尚未登录或登录已过期',
      authFix: '请在运行网关的电脑终端执行 `agy acp --login` 完成登录，或配置 GEMINI_API_KEY，完成后点击下方「重试」。',
    },
  },
  {
    id: 'paseo',
    name: 'Paseo',
    description: '本机 Paseo daemon 引擎，复用 Paseo 的 provider、会话、工具与移动端时间线',
    prefix: ENGINE_PREFIX.paseo,
    shortName: 'Paseo',
    vendorKey: 'paseo',
    pillColor: 'sc_blue',
    tagColor: 'wathet',
    requiresOnline: true,
    skillAffinity: ['claude'],
    diagnostics: {
      modelFix: '该模型{model}在当前 Paseo provider 下不可用，用 /model 切换其他模型即可',
      authTitle: 'Paseo daemon 未连接',
      authFix: '请先在运行网关的电脑上启动 Paseo Desktop 或 Paseo daemon，并确认 ~/.paseo/local-credential 存在，完成后点击下方「重试」。',
    },
  },
];

const CATALOG_BY_ID = new Map<string, EngineCatalogItem>(ENGINE_CATALOG.map((item) => [item.id, item]));

/** Catalog row for an engine id, or undefined for an unknown id. */
export function engineMeta(engineId: unknown): EngineCatalogItem | undefined {
  return typeof engineId === 'string' ? CATALOG_BY_ID.get(engineId) : undefined;
}

/** Catalog row for an engine id, falling back to the built-in DSH row. */
function metaOrDefault(engineId: unknown): EngineCatalogItem {
  return engineMeta(engineId) ?? ENGINE_CATALOG[0];
}

/** Whether the engine logs in through a browser the gateway opens on the host. */
export function engineUsesBrowserLogin(engineId: unknown): boolean {
  return Boolean(engineMeta(engineId)?.browserLogin);
}

/** Whether switching to the engine is refused while its probe reports it offline. */
export function engineRequiresOnline(engineId: unknown): boolean {
  return Boolean(engineMeta(engineId)?.requiresOnline);
}

/** Short label for tight card headers, e.g. `Claude`. */
export function engineShortName(engineId: unknown): string {
  return engineMeta(engineId)?.shortName ?? engineDisplayName(engineId);
}

/** Logo key in the vendor icon set. Unknown ids get the DSH logo. */
export function engineVendorKey(engineId: unknown): string {
  return metaOrDefault(engineId).vendorKey;
}

/** Every vendor logo key, in catalog order. */
export function engineVendorKeys(): string[] {
  return ENGINE_CATALOG.map((item) => item.vendorKey);
}

/** Header pill color while the engine is active. */
export function enginePillColor(engineId: unknown): string {
  return metaOrDefault(engineId).pillColor;
}

/** Streaming card header tag color, or undefined for an unknown id. */
export function engineTagColor(engineId: unknown): string | undefined {
  return engineMeta(engineId)?.tagColor;
}

/** Engine ids in the order their skill directories are searched: own, affinity, then catalog order. */
export function engineSkillOrder(engineId: unknown): EngineId[] {
  const first = metaOrDefault(engineId);
  const order: EngineId[] = [first.id, ...(first.skillAffinity ?? [])];
  for (const id of ENGINE_IDS) if (!order.includes(id)) order.push(id);
  return order;
}

/** `dsh、cursor、claude、kiro 或 codex`, for "pick one of" hints. */
export function engineIdChoices(): string {
  const ids = [...ENGINE_IDS];
  const last = ids.pop();
  return ids.length ? `${ids.join('、')} 或 ${last}` : String(last ?? '');
}

export const ENGINE_ALIASES: Record<string, EngineId> = {
  dsh: 'dsh',
  deepseek: 'dsh',
  harness: 'dsh',
  default: 'dsh',
  cursor: 'cursor',
  'cursor-agent': 'cursor',
  cli: 'cursor',
  claude: 'claude',
  'claude-code': 'claude',
  'claude-agent': 'claude',
  cc: 'claude',
  anthropic: 'claude',
  kiro: 'kiro',
  'kiro-cli': 'kiro',
  'aws-kiro': 'kiro',
  kilo: 'kiro',
  codex: 'codex',
  'codex-cli': 'codex',
  qoder: 'qoder',
  qodercli: 'qoder',
  'qoder-cli': 'qoder',
  antigravity: 'antigravity',
  agy: 'antigravity',
  'agy-cli': 'antigravity',
  'antigravity-cli': 'antigravity',
  paseo: 'paseo',
  'paseo-cli': 'paseo',
  'paseo-daemon': 'paseo',
};

/**
 * Whether a session id belongs to the Cursor engine.
 */
export function isCursorSession(sessionId: unknown): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith(CURSOR_PREFIX);
}

/**
 * Which engine owns a session id. Uses table-driven prefix matching across `ENGINE_CATALOG`
 * so a new prefixed engine is recognized from `ENGINE_CATALOG` without another branch here.
 */
export function engineOfSession(sessionId: unknown): EngineId {
  if (typeof sessionId === 'string') {
    for (const item of ENGINE_CATALOG) {
      if (item.prefix && sessionId.startsWith(item.prefix)) {
        return item.id;
      }
    }
  }
  return 'dsh';
}

/**
 * Whether a session id belongs to an external (non-DSH) engine.
 */
export function isExternalEngineSession(sessionId: unknown): boolean {
  return typeof sessionId === 'string' && engineOfSession(sessionId) !== 'dsh';
}

/**
 * Whether a session id's prefix matches the given engine id.
 */
export function sessionEngineMatches(engineId: unknown, sessionId: unknown): boolean {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return false;
  return engineOfSession(sessionId.trim()) === engineId;
}

/**
 * Human-readable display name for an engine id.
 */
export function engineDisplayName(engineId: unknown): string {
  const found = ENGINE_CATALOG.find((item) => item.id === engineId);
  return found ? found.name : 'DeepSeek Harness';
}
