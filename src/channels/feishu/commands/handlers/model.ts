/**
 * The `/model` and vendor icons family of slash commands.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins rather than
 * free functions taking a registry.
 *
 * @module src/channels/feishu/commands/handlers/model
 */

import { chatIdOf } from '../../bridge/session/router.js';
import { renderModelPicker, warningCard } from '../../cards/index.js';
import { MODEL_RESET, MODEL_SELECT, MODEL_VIEW } from '../../cards/design/actions.js';
import {
  cleanModelDisplayName,
  extractModelContext,
  extractModelEffort,
  formatContextLabel,
  formatEffortLabel,
  normalizeContextToken,
  normalizeEffortToken,
  normalizeFastMode,
  resolveContextForModel,
  resolveEffortForModel,
} from '../../cards/picker/model.js';
import { plain } from '../../cards/design/primitives.js';
import { vendorOf } from '../../cards/design/vendor.js';
import { engineOfSession } from '../../../../engines/catalog.js';

export const modelHandlers = {
  async onModelAction(this: any, action, conversationKey) {
    switch (action.op) {
      case MODEL_VIEW:
        return this.viewModel(conversationKey, {
          provider: action.pv,
          page: action.pg,
          query: action.q,
        });
      case MODEL_SELECT:
        if (!action.m && !action.ef && !action.ctx && action.fst == null) {
          return this.viewModel(conversationKey, { note: '没有收到要切换的模型。', noteTone: 'warning' });
        }
        return this.applyModel(conversationKey, action.m, {
          provider: action.pv,
          page: action.pg,
          query: action.q,
          effort: action.ef,
          context: action.ctx,
          fast: action.fst,
          stay: Boolean(action.stay),
        });
      case MODEL_RESET:
        return this.resetModel(conversationKey);
      default:
        return null;
    }
  },
  /** One model's vendor icon key, or nothing; never throws, because a badge is decoration. */
  async vendorIconFor(this: any, model, provider) {
    if (!this.icons || !model) return undefined;
    const vendor = vendorOf(model, provider);
    try {
      return (await this.icons.keysFor([vendor]))[vendor];
    } catch {
      return undefined;
    }
  },
  /**
   * The vendor badge keys for a set of models.
   *
   * Uploaded lazily and cached per app, so this costs one round trip per vendor ever seen — and nothing
   * at all once every vendor in play has been uploaded.
   */
  async vendorIconKeys(this: any, models) {
    if (!this.icons) return undefined;
    try {
      const vendors = models.map((model) => vendorOf(model.id, model.providerName ?? model.provider));
      return await this.icons.keysFor(vendors);
    } catch (error) {
      this.log.debug('could not resolve vendor badges', { error: String(error?.message ?? error) });
      return undefined;
    }
  },
  /**
   * The `/model` picker, or a direct switch when the argument names exactly one model.
   *
   * With an argument the runtime's three-way rule applies and is worth keeping: an exact id wins
   * outright, a single substring match wins, and anything ambiguous opens the picker with the
   * filter already applied — which is friendlier than refusing and making the user retype.
   */

  async viewModel(this: any, conversationKey, /** @type {{provider?: any, page?: any, query?: any, note?: any, noteTone?: any}} */ { provider, page, query, note, noteTone }: any = {}) {
    const sessionId = this.boundSession(conversationKey);
    const scope = this.scopeFor(conversationKey, sessionId);
    if (!sessionId) {
      return warningCard('还没有会话', '先发一条消息开始对话，然后再切换模型。');
    }
    // Ask the session where it actually lives before showing its catalog: `/model` is one of the two
    // places a stale workspace label becomes visible, and the repair is one listing read.
    await this.router?.refreshBinding?.(conversationKey, { reason: 'model' }).catch(() => {});

    const [catalog, modelInfo] = await Promise.all([
      this.harness.modelCatalog(sessionId),
      this.harness.sessionModel(sessionId).catch(() => ({})),
    ]);
    const defaults = catalog.default ?? this.harness.defaultModel(sessionId);
    const defaultModel = defaults?.model;
    const recommendedModel = catalog.recommendedModel;
    const current = recommendedModel && modelInfo.model === 'default' ? recommendedModel : modelInfo.model ?? defaultModel;
    const currentEffort =
      modelInfo.reasoningEffort ?? extractModelEffort(current) ?? defaults?.reasoningEffort;
    const currentContext =
      modelInfo.contextOption ?? extractModelContext(current) ?? defaults?.contextOption;
    const currentFast = normalizeFastMode(modelInfo.fast);

    const wanted = (query ?? '').trim();
    if (wanted) {
      const tokens = wanted.split(/\s+/).filter(Boolean);
      // 1) Pure reasoning effort command: `/model high`, `/model 高`, `/model effort high`, `/model 思考 高`
      const directEffort =
        tokens.length === 1
          ? normalizeEffortToken(tokens[0])
          : tokens.length === 2 && /^(effort|reasoning|thinking|思考|强度|思考强度)$/i.test(tokens[0])
            ? normalizeEffortToken(tokens[1])
            : undefined;
      if (directEffort && current) {
        return this.applyModel(conversationKey, current, {
          provider: modelInfo.provider ?? defaults?.provider,
          effort: directEffort,
          catalog,
        });
      }

      // 1b) Pure context window command: `/model 1m`, `/model 300k`, `/model context 1m`, `/model 上下文 1m`
      const directContext =
        tokens.length === 1
          ? normalizeContextToken(tokens[0])
          : tokens.length === 2 && /^(context|ctx|window|上下文|窗口|上下文窗口|上下文长度)$/i.test(tokens[0])
            ? normalizeContextToken(tokens[1])
            : undefined;
      if (directContext && current) {
        return this.applyModel(conversationKey, current, {
          provider: modelInfo.provider ?? defaults?.provider,
          context: directContext,
          catalog,
        });
      }

      const directFast =
        tokens.length === 1 && /^(fast|快速)$/i.test(tokens[0])
          ? currentFast === 'on'
            ? 'off'
            : 'on'
          : tokens.length === 2 && /^(fast|快速)$/i.test(tokens[0])
            ? normalizeFastMode(tokens[1])
            : undefined;
      if (directFast && current) {
        return this.applyModel(conversationKey, current, {
          provider: modelInfo.provider ?? defaults?.provider,
          fast: directFast,
          catalog,
        });
      }

      // 2) Model + reasoning effort or context window command:
      //    `/model claude-sonnet-4 high`, `/model claude-opus-5-5 1m`
      const trailingEffort = tokens.length >= 2 ? normalizeEffortToken(tokens[tokens.length - 1]) : undefined;
      const trailingContext =
        !trailingEffort && tokens.length >= 2 ? normalizeContextToken(tokens[tokens.length - 1]) : undefined;
      const modelQuery =
        trailingEffort || trailingContext
          ? tokens.slice(0, -1).join(' ').toLowerCase()
          : wanted.toLowerCase();

      const matchModelList = (qStr) => {
        const exactMatch =
          catalog.models.find((model) => model.id.toLowerCase() === qStr) ??
          catalog.models.find((model) => cleanModelDisplayName(model.id).toLowerCase() === qStr) ??
          catalog.models.find((model) => cleanModelDisplayName(model.name).toLowerCase() === qStr);
        return exactMatch
          ? [exactMatch]
          : catalog.models.filter(
              (model) =>
                model.id.toLowerCase().includes(qStr) ||
                cleanModelDisplayName(model.id).toLowerCase().includes(qStr) ||
                (model.name ?? '').toLowerCase().includes(qStr),
            );
      };

      if (trailingEffort || trailingContext) {
        const paramMatches = matchModelList(modelQuery);
        if (paramMatches.length === 1) {
          return this.applyModel(conversationKey, paramMatches[0].id, {
            provider: paramMatches[0].provider,
            ...(trailingEffort ? { effort: trailingEffort } : {}),
            ...(trailingContext ? { context: trailingContext } : {}),
            catalog,
          });
        }
      }

      const q = wanted.toLowerCase();
      const matches = matchModelList(q);
      if (matches.length === 1) {
        return this.applyModel(conversationKey, matches[0].id, { catalog });
      }
      const [iconKeys, vendorIconKey] = await Promise.all([
        this.vendorIconKeys(catalog.models),
        this.vendorIconFor(current, modelInfo.provider ?? defaults?.provider),
      ]);
      if (matches.length === 0) {
        return renderModelPicker({
          iconKeys,
          vendorIconKey,
          models: catalog.models,
          current,
          currentEffort,
          currentContext,
          currentFast,
          defaultModel,
          recommendedModel,
          scope,
          note: `没有找到「${plain(wanted, 24)}」，请从清单中选择`,
          noteTone: 'warning',
        });
      }
      return renderModelPicker({
        iconKeys,
        vendorIconKey,
        models: catalog.models,
        current,
        currentEffort,
        currentContext,
        currentFast,
        defaultModel,
        recommendedModel,
        scope,
        query: wanted,
        note: `「${plain(wanted, 24)}」匹配到 ${matches.length} 个模型，请选择`,
      });
    }

    if (catalog.models.length === 0) {
      return warningCard(
        '没有可用模型',
        catalog.failures.length
          ? `模型清单读取失败：${catalog.failures.map((failure) => failure.message).join('；')}`
          : '当前部署没有配置任何模型提供方。',
      );
    }

    const [iconKeys, vendorIconKey] = await Promise.all([
      this.vendorIconKeys(catalog.models),
      this.vendorIconFor(current, modelInfo.provider ?? defaults?.provider),
    ]);
    return renderModelPicker({
      iconKeys,
      vendorIconKey,
      models: catalog.models,
      current,
      currentEffort,
      currentContext,
      currentFast,
      defaultModel,
      recommendedModel,
      scope,
      provider,
      page,
      note,
      noteTone,
    });
  },
  /** Switch one session's model (and/or reasoning effort / context window) and show the resulting card. */
  async applyModel(this: any, 
    conversationKey,
    modelId,
    /** @type {{provider?: any, page?: any, query?: any, effort?: any, context?: any, fast?: any, stay?: boolean, catalog?: any}} */ {
      provider,
      page,
      query,
      effort,
      context,
      fast,
      stay,
      catalog: knownCatalog,
    }: any = {},
  ) {
    const sessionId = this.boundSession(conversationKey);
    if (!sessionId) return warningCard('还没有会话', '先发一条消息开始对话，然后再切换模型。');

    const catalog = knownCatalog ?? (await this.harness.modelCatalog(sessionId));
    let resolvedModelId = modelId;
    if (!resolvedModelId && (effort || context || fast)) {
      const currentInfo = await this.harness.sessionModel(sessionId).catch(() => ({}));
      const defaults = catalog.default ?? this.harness.defaultModel(sessionId);
      resolvedModelId = currentInfo?.model ?? defaults?.model;
    }
    const target =
      (provider
        ? catalog.models.find((model) => model.id === resolvedModelId && model.provider === provider)
        : undefined) ??
      catalog.models.find((model) => model.id === resolvedModelId) ??
      (resolvedModelId
        ? catalog.models.find((model) => cleanModelDisplayName(model.id) === cleanModelDisplayName(resolvedModelId))
        : undefined);
    if (!target) {
      return this.viewModel(conversationKey, {
        provider,
        page,
        query,
        note: `模型「${plain(resolvedModelId ?? '', 32)}」不在可用清单里。`,
        noteTone: 'warning',
      });
    }

    const defaults = catalog.default ?? this.harness.defaultModel(sessionId);
    const defaultId = defaults?.model;
    let normalizedEffort;
    if (effort) {
      const check = resolveEffortForModel(target, effort);
      if (!check.supported) {
        const cleanTarget = cleanModelDisplayName(target.name ?? target.id);
        const msg =
          check.reason === 'no_reasoning'
            ? `模型「${plain(cleanTarget, 32)}」不支持调节思考强度`
            : `模型「${plain(cleanTarget, 32)}」不支持「${formatEffortLabel(effort)}」档位（可用：${(check.available ?? []).map((ef) => formatEffortLabel(ef.id, ef.name)).join(' / ')}）`;
        return this.viewModel(conversationKey, {
          provider,
          page,
          note: msg,
          noteTone: 'warning',
        });
      }
      normalizedEffort = check.effortId;
    }

    let normalizedContext;
    if (context) {
      const check = resolveContextForModel(target, context);
      if (!check.supported) {
        const cleanTarget = cleanModelDisplayName(target.name ?? target.id);
        const fixedLabel = check.fixedWindow ? formatContextLabel(check.fixedWindow) : '';
        const msg =
          check.reason === 'no_context_options'
            ? fixedLabel
              ? `模型「${plain(cleanTarget, 32)}」的上下文窗口固定为 ${fixedLabel}，不支持手动切换档位`
              : `模型「${plain(cleanTarget, 32)}」不支持调节上下文窗口长度`
            : `模型「${plain(cleanTarget, 32)}」不支持「${formatContextLabel(context)}」窗口档位（可用：${(check.available ?? []).map((opt) => formatContextLabel(opt.id, opt.name)).join(' / ')}）`;
        return this.viewModel(conversationKey, {
          provider,
          page,
          note: msg,
          noteTone: 'warning',
        });
      }
      normalizedContext = check.contextId;
    }

    let normalizedFast;
    if (fast != null && String(fast).trim() !== '') {
      if (!target.fast?.supported) {
        const cleanTarget = cleanModelDisplayName(target.name ?? target.id);
        return this.viewModel(conversationKey, {
          provider,
          page,
          note: `模型「${plain(cleanTarget, 32)}」不支持 Fast 模式`,
          noteTone: 'warning',
        });
      }
      normalizedFast = normalizeFastMode(fast) ?? 'on';
    }

    const selected = await this.harness.selectModel(sessionId, {
      provider: target.provider,
      model: target.id,
      ...(normalizedEffort ? { reasoningEffort: normalizedEffort } : {}),
      ...(normalizedContext ? { contextOption: normalizedContext } : {}),
      ...(normalizedFast ? { fast: normalizedFast } : {}),
    });
    this.harness.invalidateTitles();
    const applied = selected?.model ?? target.id;
    const appliedClean = cleanModelDisplayName(applied === target.id && target.name ? target.name : applied);
    if (normalizedFast && engineOfSession(sessionId) === 'codex' && (applied !== target.id || selected?.fast !== normalizedFast)) {
      return this.viewModel(conversationKey, {
        provider,
        page,
        query,
        note: `Codex 未能将 ${cleanModelDisplayName(target.name ?? target.id)} 的 Fast 模式${normalizedFast === 'on' ? '打开' : '关闭'}`,
        noteTone: 'warning',
      });
    }
    const hasTargetReasoning = Boolean(target.reasoning?.efforts?.length || extractModelEffort(applied));
    const appliedEffort = hasTargetReasoning
      ? (selected?.reasoningEffort ?? normalizedEffort ?? extractModelEffort(applied))
      : undefined;
    const effortText = formatEffortLabel(appliedEffort);
    const hasTargetContext = Boolean(
      (Array.isArray(target.context?.options) && target.context.options.length > 1) ||
        extractModelContext(applied),
    );
    const appliedContext = hasTargetContext
      ? (selected?.contextOption ?? normalizedContext ?? extractModelContext(applied))
      : undefined;
    const contextText = formatContextLabel(appliedContext);
    // A model change updates the product/model tags. The project avatar is intentionally stable.
    this.noteModelChanged(sessionId, chatIdOf(conversationKey));

    if (stay) {
      const stayNote = normalizedFast
        ? `已将 ${appliedClean} 的 Fast 模式${normalizedFast === 'on' ? '打开' : '关闭'}`
        : normalizedContext && contextText
          ? `已将 ${appliedClean} 的上下文窗口切换为「${contextText}」`
          : normalizedEffort && effortText
            ? `已将 ${appliedClean} 的思考强度切换为「${effortText}」`
            : `已切换到 ${appliedClean}`;
      return this.viewModel(conversationKey, {
        provider,
        page,
        query,
        note: stayNote,
        noteTone: 'success',
      });
    }

    const suffixParts = [
      normalizedEffort && effortText ? `思考强度：${effortText}` : undefined,
      normalizedContext && contextText ? `上下文窗口：${contextText}` : undefined,
      normalizedFast ? `Fast：${normalizedFast === 'on' ? '开' : '关'}` : undefined,
    ].filter(Boolean);
    const paramSuffix = suffixParts.length > 0 ? `（${suffixParts.join('，')}）` : '';
    return this.viewStatus(conversationKey, {
      note:
        applied === defaultId && !normalizedEffort && !normalizedContext && !normalizedFast
          ? `已切换到默认模型 ${appliedClean}`
          : `已切换到 ${appliedClean}${paramSuffix}`,
    });
  },
  /**
   * Refresh product/model tags after a model or engine change.
   *
   * Detached and never throwing: tag decoration must not turn a successful model switch into an error.
   * Project avatars do not participate in this event.
   */
  noteModelChanged(this: any, sessionId, chatId) {
    try {
      void this.groups?.syncSessionTags?.(sessionId, chatId);
    } catch (error) {
      this.log.debug('the model change could not be mirrored to the session group', {
        sessionId,
        error: String(error?.message ?? error),
      });
    }
  },
  /** Put the session back on the deployment default. */
  async resetModel(this: any, conversationKey) {
    const sessionId = this.boundSession(conversationKey);
    if (!sessionId) return warningCard('还没有会话', '先发一条消息开始对话。');
    const catalog = await this.harness.modelCatalog(sessionId).catch(() => undefined);
    const defaults = catalog?.default ?? this.harness.defaultModel(sessionId);
    if (!defaults?.provider || !defaults?.model) {
      return warningCard('无法确定默认模型', '当前部署没有报告默认模型，请手动选择。');
    }
    await this.harness.selectModel(sessionId, { provider: defaults.provider, model: defaults.model });
    this.noteModelChanged(sessionId, chatIdOf(conversationKey));
    return this.viewStatus(conversationKey, { note: `已恢复默认模型 ${defaults.model}` });
  },
};
