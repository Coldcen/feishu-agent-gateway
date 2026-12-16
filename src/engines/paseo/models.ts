/**
 * Paseo model, permission and text-delta mapping (`src/engines/paseo/models.ts`).
 *
 * Paseo's daemon speaks provider-qualified models (`codex/oneai/gpt-6.1-sol`) while the gateway's
 * model picker keeps `provider` and `model` as separate fields. These helpers are pure so both the
 * driver and `scripts/paseo.mjs` can exercise the translation without a daemon.
 *
 * @module src/engines/paseo/models
 */

export interface PaseoSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  anthropic: 'Claude',
  codex: 'Codex',
  openai: 'OpenAI',
  qoder: 'Qoder',
  gemini: 'Gemini',
  google: 'Gemini',
  cursor: 'Cursor',
  amp: 'Amp',
  opencode: 'OpenCode',
};

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Split a `provider/model` string without assuming the model has one slash. */
export function splitProviderModel(value: unknown): { provider?: string; model?: string } {
  const raw = text(value);
  if (!raw) return {};
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash === raw.length - 1) return { model: raw };
  return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) };
}

/**
 * Paseo takes one `provider/model` string. A model the picker already qualified is left alone.
 */
export function qualifyModel(provider: unknown, model: unknown): string {
  const providerText = text(provider);
  const modelText = text(model);
  if (!modelText) return '';
  if (!providerText) return modelText;
  if (modelText.startsWith(`${providerText}/`)) return modelText;
  return `${providerText}/${modelText}`;
}

/** Normalize a gateway selection into the provider/model pair Paseo reports. */
export function normalizeSelection(provider: unknown, model: unknown): PaseoSelection {
  const providerText = text(provider);
  const modelText = text(model);
  if (providerText && modelText) return { provider: providerText, model: modelText };
  if (!providerText && modelText) {
    const split = splitProviderModel(modelText);
    if (split.provider && split.model) return { provider: split.provider, model: split.model };
  }
  return { provider: providerText, model: modelText };
}

/** The selection an agent snapshot runs. */
export function selectionFromAgent(agent: any): PaseoSelection {
  return normalizeSelection(agent?.provider, agent?.model);
}

function thinkingReasoning(model: any): Record<string, any> | undefined {
  const options = Array.isArray(model?.thinkingOptions) ? model.thinkingOptions : [];
  if (options.length === 0) return undefined;
  return {
    efforts: options
      .map((option: any) => ({
        id: text(option?.id),
        name: text(option?.label) || text(option?.id),
        ...(text(option?.description) ? { description: text(option.description) } : {}),
      }))
      .filter((option: any) => option.id),
    ...(text(model?.defaultThinkingOptionId)
      ? { defaultEffort: text(model.defaultThinkingOptionId) }
      : {}),
  };
}

function catalogModel(model: any) {
  const reasoning = thinkingReasoning(model);
  return {
    id: text(model?.id),
    name: text(model?.label) || text(model?.id),
    ...(text(model?.description) ? { description: text(model.description) } : {}),
    ...(model?.isDefault ? { isDefault: true } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(Number(model?.contextWindowMaxTokens) > 0
      ? { contextWindow: Number(model.contextWindowMaxTokens) }
      : {}),
  };
}

function defaultFromEntries(entries: any[], configuredProvider?: string, configuredModel?: string): PaseoSelection {
  const usable = entries.filter((entry) => entry?.enabled !== false && Array.isArray(entry?.models) && entry.models.length > 0);
  const providerText = text(configuredProvider);
  const modelText = text(configuredModel);
  if (providerText) {
    const exact = usable.find((entry) => entry.provider === providerText);
    if (exact) {
      const preferred = modelText
        ? exact.models.find((model: any) => model.id === modelText)
        : exact.models.find((model: any) => model.isDefault) || exact.models[0];
      const model = preferred || exact.models[0];
      if (model?.id) return { provider: providerText, model: text(model.id) };
    }
  }
  if (modelText) {
    for (const entry of usable) {
      const found = entry.models.find((model: any) => model.id === modelText);
      if (found) return { provider: text(entry.provider), model: modelText };
    }
  }
  const preferredProviders = ['codex', 'claude', 'anthropic', 'qoder'];
  const preferred =
    preferredProviders
      .map((id) => usable.find((entry) => entry.provider === id))
      .find((entry) => Array.isArray(entry?.models) && entry.models.length > 0) || usable[0];
  const entry = preferred;
  if (!entry) {
    return { provider: providerText || 'paseo', model: modelText || 'default' };
  }
  const model = entry.models.find((item: any) => item.isDefault) || entry.models[0];
  return { provider: text(entry.provider), model: text(model?.id) };
}

/**
 * Map `providers.snapshot()` to the gateway's `{ groups, default, failures }` model catalog.
 */
export function modelCatalogFromSnapshot(
  snapshot: any,
  defaults: { provider?: string; model?: string } = {},
): { groups: any[]; default: PaseoSelection; failures: any[] } {
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  const failures: any[] = [];
  const groups: any[] = [];
  for (const entry of entries) {
    if (!entry || entry.enabled === false) continue;
    const provider = text(entry.provider);
    if (!provider) continue;
    if (entry.status === 'error' || entry.error) {
      failures.push({
        provider,
        message: text(entry.error) || `${provider} 模型清单读取失败`,
      });
    }
    const models = (Array.isArray(entry.models) ? entry.models : [])
      .filter((model: any) => model && model.isSelectable !== false && !model.legacy)
      .map(catalogModel)
      .filter((model: any) => model.id);
    if (models.length === 0) continue;
    groups.push({
      id: provider,
      name: text(entry.label) || PROVIDER_LABELS[provider] || provider,
      models,
    });
  }
  return {
    groups,
    default: defaultFromEntries(entries, defaults.provider, defaults.model),
    failures,
  };
}

/** The modes of one provider from a snapshot, for `/mode`. */
export function modeCatalogFromSnapshot(snapshot: any, provider?: string): any[] {
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  const entry = provider ? entries.find((item: any) => item?.provider === provider) : entries[0];
  const modes = Array.isArray(entry?.modes) ? entry.modes : [];
  return modes.map((mode: any, index: number) => ({
    id: text(mode?.id),
    name: text(mode?.label) || text(mode?.id),
    description: text(mode?.description) || undefined,
    isDefault: Boolean(mode?.id && mode.id === entry?.defaultModeId) || (index === 0 && !entry?.defaultModeId),
  })).filter((mode: any) => mode.id);
}

/**
 * Text Paseo sent for one timeline message. The daemon may send cumulative snapshots; only the new
 * suffix is streamed, and a replayed older snapshot produces nothing.
 */
export function incrementalDelta(previous: unknown, next: unknown): string {
  const before = typeof previous === 'string' ? previous : '';
  const after = typeof next === 'string' ? next : '';
  if (!after || after === before) return '';
  if (before && after.startsWith(before)) return after.slice(before.length);
  if (before && before.startsWith(after)) return '';
  return after;
}

/** Tool arguments a Feishu approval card can render from Paseo's typed detail. */
export function toolArguments(item: any): Record<string, any> {
  const explicit = item?.arguments ?? item?.metadata?.arguments ?? item?.metadata?.input;
  if (explicit && typeof explicit === 'object') return explicit;
  const detail = item?.detail;
  if (!detail || typeof detail !== 'object') return {};
  switch (detail.type) {
    case 'shell':
      return {
        ...(detail.command ? { command: detail.command } : {}),
        ...(detail.cwd ? { cwd: detail.cwd } : {}),
      };
    case 'read':
    case 'edit':
    case 'write':
      return {
        ...(detail.filePath ? { file_path: detail.filePath } : {}),
        ...(detail.oldString ? { old_string: detail.oldString } : {}),
        ...(detail.newString ? { new_string: detail.newString } : {}),
      };
    case 'search':
      return {
        ...(detail.query ? { query: detail.query } : {}),
        ...(detail.toolName ? { tool: detail.toolName } : {}),
      };
    case 'fetch':
      return { ...(detail.url ? { url: detail.url } : {}) };
    default:
      return { ...detail };
  }
}

/** One-line tool result text from Paseo's typed detail. */
export function toolResultText(item: any): string {
  const detail = item?.detail;
  if (item?.error) {
    if (typeof item.error === 'string') return item.error;
    if (typeof item.error?.message === 'string') return item.error.message;
    try {
      return JSON.stringify(item.error);
    } catch {
      return String(item.error);
    }
  }
  if (!detail || typeof detail !== 'object') return '';
  if (detail.type === 'shell') return String(detail.output ?? '');
  if (detail.type === 'read' || detail.type === 'write') return String(detail.content ?? '');
  if (detail.type === 'edit') return String(detail.unifiedDiff ?? detail.newString ?? '');
  if (detail.type === 'search') return String(detail.content ?? '');
  if (detail.type === 'fetch') return String(detail.result ?? '');
  if (detail.type === 'plain_text') return String(detail.text ?? '');
  if (detail.type === 'plan') return String(detail.text ?? '');
  return '';
}

/**
 * Translate the Feishu approval vocabulary into Paseo's permission response.
 */
export function permissionResponseFromDecision(decision: unknown, request: any = {}): any {
  const outcome = text(decision);
  if (outcome === 'allowed-once') {
    const actions = Array.isArray(request?.actions) ? request.actions : [];
    const preferred =
      request?.kind === 'plan'
        ? actions.find((action: any) => action?.intent === 'implement') ||
          actions.find((action: any) => action?.intent === 'implement_resume')
        : undefined;
    const actionId = text(preferred?.id);
    return { behavior: 'allow', ...(actionId ? { selectedActionId: actionId } : {}) };
  }
  const message =
    outcome === 'cancelled'
      ? '已取消'
      : outcome === 'unavailable'
        ? '审批通道不可用'
        : '已拒绝';
  return { behavior: 'deny', message };
}

/** Normalize Paseo's question payload into the gateway's `questions` shape. */
export function normalizeQuestions(input: any): any[] {
  const rawQuestions = Array.isArray(input?.questions)
    ? input.questions
    : Array.isArray(input)
      ? input
      : [];
  return rawQuestions
    .map((question: any, index: number) => {
      const options = (Array.isArray(question?.options) ? question.options : [])
        .map((option: any, optionIndex: number) => {
          if (typeof option === 'string') {
            return { id: option, label: option };
          }
          const id = text(option?.id) || text(option?.value) || text(option?.label) || `opt_${optionIndex + 1}`;
          const label = text(option?.label) || text(option?.title) || text(option?.value) || id;
          return {
            id,
            label,
            ...(text(option?.description) ? { description: text(option.description) } : {}),
          };
        })
        .filter((option: any) => option.id);
      const header = text(question?.header) || text(question?.title);
      const prompt = text(question?.question) || text(question?.message) || header || `问题 ${index + 1}`;
      return {
        id: text(question?.id) || header || `q_${index + 1}`,
        ...(header ? { header } : {}),
        question: prompt,
        multiSelect: Boolean(question?.multiSelect),
        options,
      };
    })
    .filter((question: any) => question.question);
}

/**
 * Answer text keyed by `question.header`, which is what Paseo's Codex provider reads from
 * `updatedInput.answers`.
 */
export function answersFromQuestionResult(questions: any[], result: any): Record<string, string> {
  const answers: Record<string, string> = {};
  const rows = Array.isArray(result?.answers) ? result.answers : [];
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index];
    const row =
      rows.find((answer: any) => answer?.id === question.id || answer?.question === question.question) ??
      rows[index] ??
      {};
    const selected = Array.isArray(row.selected) ? row.selected : [];
    const labels = selected.map((value: any) => {
      const matched = (question.options || []).find(
        (option: any) => option.id === value || option.label === value,
      );
      return matched?.label || String(value);
    });
    const custom = text(row.custom);
    const answerText = [...labels, ...(custom ? [custom] : [])].join(', ');
    if (!answerText) continue;
    answers[question.header || question.question || question.id] = answerText;
  }
  return answers;
}
