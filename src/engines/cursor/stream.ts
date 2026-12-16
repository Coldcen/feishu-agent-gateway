/**
 * Cursor ACP Stream Event, Model Acquisition, Context & HITL Handlers (`src/engines/cursor/stream.ts`).
 *
 * @module src/engines/cursor/stream
 */

import { advertisedCommandsOf } from '../acp/session-engine.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractAcpToolProgress, extractAcpToolResult, normalizeAcpToolCall } from '../acp/client.js';
import { isIntermediateReplyProse } from '../../shared/prose.js';
import { CURSOR_PREFIX, isCursorSession } from '../catalog.js';
import { readCursorContext } from './context.js';
import { extractCursorContextFromConfigOptions, extractCursorFastFromConfigOptions, extractCursorReasoningFromConfigOptions, stripCursorModelVariant } from './models.js';
import { formatCursorPlanMarkdown, normalizePlanTodos, sanitizePlanFileSlug } from './plan.js';

export const cursorStreamMethods = {
  resolvePublicSessionId(this: any, rawId, toolCallId) {
    if (rawId) {
      if (isCursorSession(rawId)) return rawId;
      return this.rawToPublicId.get(rawId) ?? `${CURSOR_PREFIX}${rawId}`;
    }
    if (toolCallId) {
      const known = this.knownToolCalls.get(String(toolCallId));
      if (known?.sessionId) return known.sessionId;
    }
    const liveSids: any[] = [];
    for (const [sid, turn] of this.activeTurns.entries()) {
      if (turn && !turn.aborted) liveSids.push(sid);
    }
    if (liveSids.length === 1) return liveSids[0];
    if (this.activeTurns.size === 1) {
      return this.activeTurns.keys().next().value;
    }
    return undefined;
  },

  handleAcpSessionUpdate(this: any, params) {
    const update = params?.update;
    const publicId = this.resolvePublicSessionId(
      params?.sessionId,
      params?.toolCallId ?? update?.toolCallId ?? update?.id,
    );
    if (!publicId || !update || typeof update !== 'object') return;

    const record = this.sessions.get(publicId);
    const kind = update.sessionUpdate;
    if (kind === 'usage_update' && record) {
      const used = Number(update.used ?? update.totalTokens ?? 0);
      const size = Number(update.size ?? 200_000);
      if (used > 0) record.contextUsedTokens = used;
      if (size > 0) record.contextSize = size;
      return;
    }

    if (kind === 'config_option_update') {
      this.ingestSessionMetadata(update);
      return;
    }

    if (kind === 'session_info_update' && record) {
      this.adoptModelTitle(publicId, record, update.title, Boolean(record.loadingHistory));
      return;
    }

    if (kind === 'available_commands_update') {
      if (record) record.engineCommands = advertisedCommandsOf(update);
      return;
    }
    if (kind === 'current_mode_update') {
      return;
    }

    // Ignore historical message/thought/tool updates replayed during `session/load`.
    if (record?.loadingHistory) {
      return;
    }

    const cwd = record?.cwd || process.cwd();
    const sessionObj = { id: publicId, cwd };

    const active = this.activeTurns.get(publicId);
    if (!active || active.aborted) return;

    if (kind === 'agent_thought_chunk') {
      const text = update.content?.text ?? '';
      if (text) {
        this.emitStream?.({
          agent: { id: publicId },
          frame: {
            type: 'chunk',
            attemptId: active.attemptId,
            turn: 1,
            step: active.step,
            chunk: { type: 'reasoning-delta', text },
          },
        });
      }
      return;
    }

    if (kind === 'agent_message_chunk') {
      const text = update.content?.text ?? '';
      if (text) {
        const acpErrorMatch =
          /^(?:\n\n|\s*)Error:\s*((?:RetriableError|ConnectError|NonRetriableError|ActionRequiredError|\[unauthenticated\])[\s\S]*)$/i.exec(
            text,
          );
        if (acpErrorMatch && (text.startsWith('\n\nError: ') || !active.fullText.trim())) {
          const errBody = acpErrorMatch[1].trim();
          active.acpStreamError = errBody;
          active.acpStreamErrorRetriable =
            /^(?:RetriableError|ConnectError)\b/i.test(errBody) ||
            /http\/2 stream closed|CANCEL\s*\(0x8\)|ECONNRESET|ETIMEDOUT|socket hang up|connection stalled|connection failed/i.test(
              errBody,
            );
          return;
        }
        active.fullText += text;
        active.stepText = (active.stepText ?? '') + text;
        this.emitStream?.({
          agent: { id: publicId },
          frame: {
            type: 'chunk',
            attemptId: active.attemptId,
            turn: 1,
            step: active.step,
            chunk: { type: 'text-delta', text },
          },
        });
      }
      return;
    }

    if (kind === 'plan' && Array.isArray(update.entries)) {
      const todos = update.entries.map((entry) => ({
        content: String(entry?.content ?? entry?.title ?? entry?.text ?? ''),
        status:
          typeof entry?.status === 'number'
            ? ({ 1: 'pending', 2: 'in_progress', 3: 'completed', 4: 'cancelled' }[entry.status] ?? 'pending')
            : String(entry?.status ?? 'pending').toLowerCase(),
      }));
      active.planTodos = todos;
      if (record) {
        const hasIncomplete = todos.some((t) => t.status !== 'completed' && t.status !== 'cancelled');
        record.planTodos = hasIncomplete ? todos : undefined;
      }
      const planCallId = `plan_${Date.now()}`;
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/call',
        seq: this.seqCounter++,
        data: {
          callId: planCallId,
          name: 'todo_write',
          arguments: { todos },
        },
      });
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/result',
        seq: this.seqCounter++,
        data: {
          callId: planCallId,
          name: 'todo_write',
          error: false,
          message: { toolCallId: planCallId, content: [] },
        },
      });
      return;
    }

    if (kind === 'tool_call') {
      active.hadToolCalls = true;
      const normalized = normalizeAcpToolCall(update);
      const prev = this.knownToolCalls.get(normalized.callId);
      const mergedName =
        normalized.name && normalized.name !== 'tool' ? normalized.name : (prev?.name || normalized.name);
      const mergedArgs = { ...(prev?.args ?? {}), ...normalized.args };
      this.knownToolCalls.set(normalized.callId, { name: mergedName, args: mergedArgs, sessionId: publicId });
      while (this.knownToolCalls.size > 500) {
        this.knownToolCalls.delete(this.knownToolCalls.keys().next().value);
      }
      const lowerToolName = String(mergedName).toLowerCase();
      if (lowerToolName === 'ask_user_question' || lowerToolName === 'exit_plan_mode' || lowerToolName === 'create_plan') {
        const preText = String(active.stepText ?? '').trim();
        if (preText) {
          active.preservedSegments = Array.isArray(active.preservedSegments) ? active.preservedSegments : [];
          if (active.preservedSegments.at(-1) !== preText) {
            active.preservedSegments.push(preText);
          }
        }
        active.stepText = '';
      } else if (lowerToolName !== 'todo_write') {
        const preText = String(active.stepText ?? '').trim();
        if (preText && isIntermediateReplyProse(preText)) {
          active.preservedSegments = Array.isArray(active.preservedSegments) ? active.preservedSegments : [];
          if (active.preservedSegments.at(-1) !== preText) {
            active.preservedSegments.push(preText);
          }
        }
        active.stepText = '';
      }
      if (/^(bash|run_terminal_cmd|terminal|shell|exec)$/.test(lowerToolName)) {
        active.hadShellCalls = true;
      }
      if (active.touchedFiles && /^(edit|write|delete|multi_edit|notebook_edit|apply_patch)$/.test(lowerToolName)) {
        const filePath = String(
          mergedArgs.path ??
            mergedArgs.file_path ??
            mergedArgs.filePath ??
            mergedArgs.target_file ??
            mergedArgs.notebook_path ??
            '',
        ).trim();
        if (filePath) active.touchedFiles.add(filePath);
      }

      this.emitStream?.({
        agent: { id: publicId },
        frame: {
          type: 'chunk',
          attemptId: active.attemptId,
          turn: 1,
          step: active.step,
          chunk: {
            type: 'block-end',
            block: { type: 'tool-call', id: normalized.callId, name: mergedName },
          },
        },
      });
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/call',
        seq: this.seqCounter++,
        data: {
          callId: normalized.callId,
          name: mergedName,
          arguments: mergedArgs,
        },
      });
      return;
    }

    if (kind === 'tool_call_update') {
      const status = String(update.status ?? '').toLowerCase();
      const isTerminal = status === 'completed' || status === 'failed' || status === 'error';
      const callId = String(update.toolCallId ?? update.id ?? '');
      if (
        callId &&
        (update.rawInput ||
          update.rawOutput ||
          update.locations ||
          update.title ||
          update.name ||
          update.content)
      ) {
        const normalized = normalizeAcpToolCall(update);
        const prev = this.knownToolCalls.get(callId);
        const mergedName =
          normalized.name && normalized.name !== 'tool' ? normalized.name : (prev?.name || normalized.name);
        const mergedArgs = { ...(prev?.args ?? {}), ...normalized.args };
        const lowerToolName = String(mergedName).toLowerCase();
        if (/^(bash|run_terminal_cmd|terminal|shell|exec)$/.test(lowerToolName)) {
          active.hadShellCalls = true;
        }
        if (active.touchedFiles && /^(edit|write|delete|multi_edit|notebook_edit|apply_patch)$/.test(lowerToolName)) {
          const filePath = String(
            mergedArgs.path ??
              mergedArgs.file_path ??
              mergedArgs.filePath ??
              mergedArgs.target_file ??
              mergedArgs.notebook_path ??
              '',
          ).trim();
          if (filePath) active.touchedFiles.add(filePath);
        }
        const changed =
          !prev ||
          mergedName !== prev.name ||
          JSON.stringify(mergedArgs) !== JSON.stringify(prev.args ?? {});
        this.knownToolCalls.set(callId, { name: mergedName, args: mergedArgs, sessionId: publicId });
        if (changed) {
          active.hadToolCalls = true;
          if (!prev && !isTerminal && mergedName !== 'todo_write') {
            const preText = String(active.stepText ?? '').trim();
            if (preText && (mergedName === 'ask_user_question' || isIntermediateReplyProse(preText))) {
              active.preservedSegments = Array.isArray(active.preservedSegments) ? active.preservedSegments : [];
              if (active.preservedSegments.at(-1) !== preText) {
                active.preservedSegments.push(preText);
              }
            }
            active.stepText = '';
          }
          this.emitSessionEvent?.(sessionObj, {
            type: 'tool/call',
            seq: this.seqCounter++,
            data: {
              callId,
              name: mergedName,
              arguments: mergedArgs,
            },
          });
        }
      }
      if (!isTerminal) {
        const progress = extractAcpToolProgress(update);
        if (progress) {
          const cachedName = this.knownToolCalls.get(callId)?.name;
          this.emitSessionEvent?.(sessionObj, {
            type: 'tool/progress',
            seq: this.seqCounter++,
            data: { callId, name: cachedName, ...progress },
          });
        }
        return;
      }

      const cached = this.knownToolCalls.get(callId);
      this.knownToolCalls.delete(callId);
      const { text: textOut, isError } = extractAcpToolResult(update);
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/result',
        seq: this.seqCounter++,
        data: {
          callId,
          name: cached?.name,
          error: isError,
          message: {
            toolCallId: callId,
            content: textOut ? [{ type: 'text', text: textOut }] : [],
          },
        },
      });
      active.step += 1;
      if (cached?.name !== 'todo_write') {
        active.stepText = '';
      }
      active.attemptId = `cursor-attempt-${Date.now()}-${active.step}`;
      this.emitStream?.({
        agent: { id: publicId },
        frame: {
          type: 'start',
          attemptId: active.attemptId,
          turn: 1,
          step: active.step,
        },
      });
      return;
    }
  },

  /**
   * Apply a turn's model to the shared ACP process and serialize model config writes.
   *
   * Because our preload isolates each ACP session's `currentModel` and `requestedModel` snapshot
   * upon `session/set_config_option`, concurrent turns in different groups can run side by side even
   * when they use different models or reasoning efforts. Only the brief config-application step
   * (`session/set_config_option`) is serialized on `modelWaiters` so two concurrent turns do not
   * interleave mutations on `modelManager` while building their session's `requestedModel`.
   *
   * @param {AcpClient} client
   * @param {string} chatId
   * @param {string} model
   * @param {AbortSignal} [signal]
   * @param {string} [reasoningEffort]
   * @param {string} [fallbackModelId]
   * @param {string} [contextOption]
   * @param {'on'|'off'} [fastMode]
   * @returns {Promise<() => void>} Release (no-op once config is applied; kept for caller compatibility).
   */
  async acquireModel(this: any, client, chatId, model, signal, reasoningEffort, fallbackModelId, contextOption, fastMode) {
    if (!model || model === 'auto') return () => {};
    const holdKey = [model, reasoningEffort, contextOption, fastMode].filter(Boolean).join('#');
    while (this.modelHolds > 0 && !signal?.aborted) {
      await new Promise<any>((resolve) => {
        const wake = () => resolve(undefined);
        this.modelWaiters.push(wake);
        signal?.addEventListener?.(
          'abort',
          () => {
            const idx = this.modelWaiters.indexOf(wake);
            if (idx >= 0) this.modelWaiters.splice(idx, 1);
            resolve(undefined);
          },
          { once: true },
        );
      });
    }
    if (signal?.aborted) return () => {};
    this.modelHolds += 1;
    let released = false;
    const release: (() => void) & { applyError?: string } = () => {
      if (released) return;
      released = true;
      this.modelHolds -= 1;
      if (this.modelHolds > 0) return;
      for (const wake of this.modelWaiters.splice(0)) wake();
    };
    const sessionApplied = this.sessionAppliedModels?.get(chatId);
    const needsApply =
      this.appliedModel !== holdKey ||
      this.appliedModelBoot !== client.bootId ||
      sessionApplied?.key !== holdKey ||
      sessionApplied?.bootId !== client.bootId;
    let applyError = '';
    try {
      if (needsApply) {
        try {
          const cleanModel = stripCursorModelVariant(model) || model;
          let res;
          try {
            res = await client.sessionSetConfigOption({ sessionId: chatId, configId: 'model', value: cleanModel });
          } catch (err) {
            const candidates = [
              fallbackModelId || model,
              reasoningEffort ? `${cleanModel}-${reasoningEffort}` : '',
            ].filter((c) => c && c !== cleanModel);
            let recovered = false;
            for (const cand of candidates) {
              try {
                res = await client.sessionSetConfigOption({ sessionId: chatId, configId: 'model', value: cand });
                recovered = true;
                break;
              } catch {}
            }
            if (!recovered) throw err;
          }
          if (Array.isArray(res?.configOptions)) {
            this.ingestSessionMetadata(res);
          }
          const extractedCtx = Array.isArray(res?.configOptions)
            ? extractCursorContextFromConfigOptions(res.configOptions)
            : undefined;
          const wantContext = contextOption || extractedCtx?.defaultContext;
          if (wantContext && extractedCtx) {
            const matchedCtx =
              extractedCtx.options.find(
                (o) => o.id === wantContext || o.id.toLowerCase() === String(wantContext).toLowerCase(),
              )?.id ?? wantContext;
            const liveContext = String(extractedCtx.currentContext || '');
            if (liveContext.toLowerCase() !== String(matchedCtx).toLowerCase()) {
              const ctxRes = await client
                .sessionSetConfigOption({
                  sessionId: chatId,
                  configId: extractedCtx.paramId,
                  value: matchedCtx,
                })
                .catch(() => null);
              if (Array.isArray(ctxRes?.configOptions)) {
                res = ctxRes;
                this.ingestSessionMetadata(ctxRes);
              }
            }
          }
          const extracted = Array.isArray(res?.configOptions)
            ? extractCursorReasoningFromConfigOptions(res.configOptions)
            : undefined;
          const wantEffort = reasoningEffort || extracted?.defaultEffort;
          if (wantEffort && extracted) {
            if (extracted.thinkingParamId && Array.isArray(res?.configOptions)) {
              const wantThinking = !['false', 'off', 'none'].includes(String(wantEffort).toLowerCase()) ? 'true' : 'false';
              const thinkingOpt = res.configOptions.find((o) => o?.id === extracted.thinkingParamId);
              if (thinkingOpt && String(thinkingOpt.currentValue) !== wantThinking) {
                await client
                  .sessionSetConfigOption({
                    sessionId: chatId,
                    configId: extracted.thinkingParamId,
                    value: wantThinking,
                  })
                  .catch(() => {});
              }
            }
            const matchedEffort =
              extracted.efforts.find(
                (e) => e.id === wantEffort || e.id.toLowerCase() === String(wantEffort).toLowerCase(),
              )?.id ?? wantEffort;
            const liveEffort = String(extracted.currentEffort || '');
            if (liveEffort.toLowerCase() !== String(matchedEffort).toLowerCase()) {
              const effRes = await client
                .sessionSetConfigOption({
                  sessionId: chatId,
                  configId: extracted.paramId,
                  value: matchedEffort,
                })
                .catch(() => null);
              if (Array.isArray(effRes?.configOptions)) {
                res = effRes;
                this.ingestSessionMetadata(effRes);
              }
            }
          } else if (wantEffort && Array.isArray(res?.configOptions)) {
            const thoughtOpt = res.configOptions.find(
              (o) =>
                o?.category === 'thought_level' ||
                ['reasoning_effort', 'effort', 'reasoning', 'thought_level', 'thinking'].includes(String(o?.id ?? '')),
            );
            if (thoughtOpt && String(thoughtOpt.currentValue) !== String(wantEffort)) {
              await client
                .sessionSetConfigOption({
                  sessionId: chatId,
                  configId: thoughtOpt.id,
                  value: wantEffort,
                })
                .catch(() => {});
            }
          }
          const wantFast = fastMode === 'on' ? 'on' : 'off';
          if (Array.isArray(res?.configOptions)) {
            const fastMeta = extractCursorFastFromConfigOptions(res.configOptions);
            const fastOpt = res.configOptions.find((o) => String(o?.id ?? '').toLowerCase() === 'fast');
            if (fastMeta?.supported) this.rememberFast?.(cleanModel, 'off', false);
            if (fastOpt) {
              const values = (Array.isArray(fastOpt.options) ? fastOpt.options : []).map((o) => String(o?.value ?? ''));
              const want = wantFast === 'on' ? 'true' : 'false';
              const value = values.length === 0 || values.includes(want)
                ? want
                : wantFast === 'on' && values.includes('on')
                  ? 'on'
                  : wantFast === 'off' && values.includes('off')
                    ? 'off'
                    : undefined;
              const current = String(fastOpt.currentValue ?? '').toLowerCase();
              const currentMode = current === 'true' || current === 'on' ? 'on' : current === 'false' || current === 'off' ? 'off' : '';
              if (value && currentMode !== wantFast) {
                const fastRes = await client
                  .sessionSetConfigOption({ sessionId: chatId, configId: fastOpt.id || 'fast', value })
                  .catch(() => null);
                if (Array.isArray(fastRes?.configOptions)) {
                  res = fastRes;
                  this.ingestSessionMetadata(fastRes);
                }
              }
            }
          }
          this.appliedModel = holdKey;
          this.appliedModelBoot = client.bootId;
          if (!this.sessionAppliedModels) this.sessionAppliedModels = new Map<any, any>();
          this.sessionAppliedModels.set(chatId, { key: holdKey, bootId: client.bootId });
        } catch (error) {
          this.appliedModel = undefined;
          this.sessionAppliedModels?.delete(chatId);
          const detail = typeof error?.data?.message === 'string' ? error.data.message.trim() : '';
          const message = String(error?.message ?? error ?? '').trim();
          applyError = detail || message || '模型参数被拒绝';
          this.log?.warn?.('Cursor model could not be applied before the turn', {
            model,
            reasoningEffort,
            contextOption,
            fastMode,
            error: detail && message && !message.includes(detail) ? `${message} (${detail})` : applyError,
          });
        } finally {
          this.noteOwnCliConfigWrite?.(stripCursorModelVariant(model) || model);
        }
      }
    } finally {
      release.applyError = applyError;
      release();
    }
    return release;
  },

  /**
   * Pull the context occupancy Cursor recorded for this session into the record.
   *
   * ACP carries no usage, so this is read from `cursor-agent`'s own session store; see
   * `cursor-context.js`. A session that is not ACP-backed, or a store that cannot be read, keeps
   * whatever it had.
   *
   * @param {Record<string, any>} record
   */
  async refreshContext(this: any, record) {
    if (!record?.acpBacked || !record.chatId) return;
    const context = await readCursorContext(record.chatId, this.env);
    if (!context) return;
    const prevTokens = Number(record.contextUsedTokens || 0);
    const prevCompactions = Number(record._compactionsCount || 0);
    const nextCompactions = Number(context.compactionsCount || 0);
    if (nextCompactions > 0) {
      record._compactionsCount = nextCompactions;
    }
    // If Cursor's server-side auto-compaction fired during an active turn (`summary_archives` grew),
    // emit `compaction/prune` so the Feishu process panel surfaces the automatic context fold.
    if (
      nextCompactions > prevCompactions &&
      this.activeTurns?.has(record.sessionId) &&
      record.sessionId
    ) {
      const saved =
        prevTokens > context.usedTokens
          ? prevTokens - context.usedTokens
          : Math.max(4096, Math.floor(context.usedTokens * 0.4));
      this.emitSessionEvent?.(
        { id: record.sessionId, cwd: record.cwd || process.cwd() },
        {
          type: 'compaction/prune',
          seq: this.seqCounter++,
          data: { shadowedTokenCount: saved },
        },
      );
    }
    record.contextUsedTokens = context.usedTokens;
    const hasExplicitModel = Boolean(record.model && record.model !== 'auto');
    const modelWindow = this.resolveSessionContextWindow(record);
    record.contextSize = hasExplicitModel
      ? context.maxTokens > modelWindow
        ? context.maxTokens
        : modelWindow
      : (context.maxTokens || modelWindow);
    record.contextMeasured = true;
  },

  /**
   * The session's totals for the reply tail, in the shape `replyStatsLine` reads: only the context
   * figure, because that is the only one Cursor records. Synchronous — a terminal card cannot await.
   *
   * @param {string} sessionId
   */
  sessionTotals(this: any, sessionId) {
    const record = this.sessions.get(sessionId);
    if (!record?.contextMeasured) return undefined;
    const hasExplicitModel = Boolean(record.model && record.model !== 'auto');
    const modelWindow = this.resolveSessionContextWindow(record);
    const contextWindow = hasExplicitModel
      ? (record.contextSize || 0) > modelWindow
        ? record.contextSize
        : modelWindow
      : (record.contextSize || modelWindow);
    return { contextTokens: record.contextUsedTokens, contextWindow };
  },

  /**
   * Persist a generated plan as a `.plan.md` file under `~/.cursor/plans` so it never pollutes
   * the user's git workspace while remaining accessible to both Feishu file delivery and Cursor CLI.
   *
   * @param {string | undefined} sessionId
   * @param {Record<string, any>} payload
   */
  async savePlanArtifact(this: any, sessionId, payload) {
    const name = String(payload?.name || '执行计划').trim() || '执行计划';
    const overview = String(payload?.overview || '').trim();
    const todos = normalizePlanTodos(payload?.todos);
    const markdown = formatCursorPlanMarkdown({
      ...payload,
      name,
      overview,
      todos,
    });
    const slug = sanitizePlanFileSlug(name);
    const shortId =
      String(sessionId || '')
        .replace(/^cursor:/, '')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 8) || randomUUID().slice(0, 8);
    const fileName = `${slug}-${shortId}.plan.md`;
    const home = this.env?.HOME || this.env?.USERPROFILE || homedir();
    const plansDir = join(home, '.cursor', 'plans');
    await mkdir(plansDir, { recursive: true }).catch(() => {});
    const filePath = join(plansDir, fileName);
    await writeFile(filePath, markdown, 'utf8').catch(() => {});
    const planUri = pathToFileURL(filePath).toString();
    return {
      name,
      overview,
      planBody: String(payload?.plan || '').trim(),
      markdown,
      todos,
      fileName,
      filePath,
      planUri,
      createdAt: Date.now(),
      delivered: false,
    };
  },

  async handleAcpPermission(this: any, params) {
    const publicId = this.resolvePublicSessionId(
      params?.sessionId,
      params?.toolCall?.toolCallId ?? params?.toolCall?.id,
    );
    const normalized = normalizeAcpToolCall(params?.toolCall ?? {});
    const prev = this.knownToolCalls.get(normalized.callId);
    const name =
      normalized.name && normalized.name !== 'tool'
        ? normalized.name
        : (prev?.name && prev.name !== 'tool' ? prev.name : normalized.name);
    const args = { ...(prev?.args ?? {}), ...normalized.args };
    const record = publicId ? this.sessions.get(publicId) : undefined;
    const cwd = record?.cwd || process.cwd();

    if (publicId && (!prev || Object.keys(args).length > Object.keys(prev.args ?? {}).length)) {
      this.knownToolCalls.set(normalized.callId, { name, args, sessionId: publicId });
      this.emitSessionEvent?.(
        { id: publicId, cwd },
        {
          type: 'tool/call',
          seq: this.seqCounter++,
          data: { callId: normalized.callId, name, arguments: args },
        },
      );
    }

    if (typeof this.requestApproval === 'function' && publicId) {
      const active = this.activeTurns.get(publicId);
      const req: any = {
        agent: { id: publicId },
        sessionId: publicId,
        toolName: name,
        callId: normalized.callId,
        args,
        reason: params?.toolCall?.title || `Cursor 请求执行 ${name}`,
        signal: active?.abortController?.signal,
      };
      const decision = await this.requestApproval(req);
      if (decision === 'allowed-once' && req.standingApproved) {
        return 'allowed-session';
      }
      return decision;
    }
    return 'allowed-session';
  },

  async handleAcpCreatePlan(this: any, params) {
    const callId = String(params?.toolCallId ?? `plan_${Date.now()}`);
    const publicId = this.resolvePublicSessionId(params?.sessionId, callId);
    if (!publicId || !params?.planPayload) return { planUri: undefined };
    const record = this.sessions.get(publicId);
    const cwd = record?.cwd || process.cwd();
    const active = this.activeTurns.get(publicId);
    const hadExistingPlan = Boolean(record?.pendingPlan);
    const planArtifact = await this.savePlanArtifact(publicId, params.planPayload);
    if (record) {
      record.pendingPlan = planArtifact;
      if (Array.isArray(planArtifact.todos) && planArtifact.todos.length > 0) {
        record.planTodos = planArtifact.todos;
      }
    }
    if (active) {
      const preText = String(active.stepText ?? '').trim();
      if (preText) {
        active.preservedSegments = Array.isArray(active.preservedSegments) ? active.preservedSegments : [];
        if (active.preservedSegments.at(-1) !== preText) {
          active.preservedSegments.push(preText);
        }
      }
      active.planCreated = true;
      active.planUpdated = Boolean(active.planUpdated || hadExistingPlan);
      active.createdPlan = planArtifact;
      active.revisionPlanRequest = undefined;
      active.hadToolCalls = true;
      active.stepText = '';
    }
    const sessionObj = { id: publicId, cwd };
    if (planArtifact.todos.length > 0) {
      const todoCallId = `plan_todos_${Date.now()}`;
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/call',
        seq: this.seqCounter++,
        data: {
          callId: todoCallId,
          name: 'todo_write',
          arguments: { todos: planArtifact.todos },
        },
      });
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/result',
        seq: this.seqCounter++,
        data: {
          callId: todoCallId,
          name: 'todo_write',
          error: false,
          message: { toolCallId: todoCallId, content: [] },
        },
      });
    }
    const synthesizedCall = !this.knownToolCalls.has(callId);
    if (synthesizedCall) {
      const planArgs = {
        name: planArtifact.name,
        plan: planArtifact.overview || planArtifact.name,
        filePath: planArtifact.filePath,
      };
      this.knownToolCalls.set(callId, { name: 'exit_plan_mode', args: planArgs, sessionId: publicId });
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/call',
        seq: this.seqCounter++,
        data: {
          callId,
          name: 'exit_plan_mode',
          arguments: planArgs,
        },
      });
      this.knownToolCalls.delete(callId);
      this.emitSessionEvent?.(sessionObj, {
        type: 'tool/result',
        seq: this.seqCounter++,
        data: {
          callId,
          name: 'exit_plan_mode',
          error: false,
          message: {
            toolCallId: callId,
            content: [{ type: 'text', text: `已生成计划文件 ${planArtifact.fileName}` }],
          },
        },
      });
    }
    this.emitSessionEvent?.(sessionObj, {
      type: 'plan/created',
      seq: this.seqCounter++,
      data: {
        name: planArtifact.name,
        fileName: planArtifact.fileName,
        filePath: planArtifact.filePath,
        planUri: planArtifact.planUri,
      },
    });
    return { planUri: planArtifact.planUri };
  },

  async handleAcpQuestion(this: any, params) {
    const callId = String(params?.toolCallId ?? `q_${Date.now()}`);
    const publicId = this.resolvePublicSessionId(params?.sessionId, callId);
    const record = publicId ? this.sessions.get(publicId) : undefined;
    const cwd = record?.cwd || process.cwd();
    const active = publicId ? this.activeTurns.get(publicId) : undefined;
    const questions = Array.isArray(params?.questions) ? params.questions : [];

    if (params?.planPayload && publicId) {
      const planArtifact = await this.savePlanArtifact(publicId, params.planPayload);
      if (record) {
        record.pendingPlan = planArtifact;
      }
      if (active) {
        active.planCreated = true;
        active.createdPlan = planArtifact;
        active.revisionPlanRequest = undefined;
      }
      const sessionObj = { id: publicId, cwd };
      if (planArtifact.todos.length > 0) {
        const todoCallId = `plan_todos_${Date.now()}`;
        this.emitSessionEvent?.(sessionObj, {
          type: 'tool/call',
          seq: this.seqCounter++,
          data: {
            callId: todoCallId,
            name: 'todo_write',
            arguments: { todos: planArtifact.todos },
          },
        });
        this.emitSessionEvent?.(sessionObj, {
          type: 'tool/result',
          seq: this.seqCounter++,
          data: {
            callId: todoCallId,
            name: 'todo_write',
            error: false,
            message: { toolCallId: todoCallId, content: [] },
          },
        });
      }
      const synthesizedCall = !this.knownToolCalls.has(callId);
      if (synthesizedCall) {
        const planArgs = {
          name: planArtifact.name,
          plan: planArtifact.overview || planArtifact.name,
          filePath: planArtifact.filePath,
        };
        this.knownToolCalls.set(callId, { name: 'exit_plan_mode', args: planArgs, sessionId: publicId });
        this.emitSessionEvent?.(sessionObj, {
          type: 'tool/call',
          seq: this.seqCounter++,
          data: {
            callId,
            name: 'exit_plan_mode',
            arguments: planArgs,
          },
        });
      }

      let res = { answers: [] };
      let failed = false;
      try {
        if (typeof this.requestQuestion === 'function') {
          res = await this.requestQuestion({
            id: callId,
            requestId: callId,
            agent: { id: publicId },
            sessionId: publicId,
            toolCallId: callId,
            questions,
            planFile: planArtifact,
            signal: active?.abortController?.signal,
          });
        }
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        if (synthesizedCall) {
          this.knownToolCalls.delete(callId);
          this.emitSessionEvent?.(sessionObj, {
            type: 'tool/result',
            seq: this.seqCounter++,
            data: {
              callId,
              name: 'exit_plan_mode',
              error: failed,
              message: {
                toolCallId: callId,
                content: [{ type: 'text', text: `已生成计划文件 ${planArtifact.fileName}` }],
              },
            },
          });
        }
      }

      const first = Array.isArray(res?.answers) ? res.answers[0] : null;
      const selected = Array.isArray(first?.selected) ? first.selected : [];
      const custom = typeof first?.custom === 'string' ? first.custom.trim() : '';
      const isRejected =
        !first ||
        selected.some((s) => String(s).includes('修改') || s === 'revise') ||
        (Boolean(custom) && selected.length === 0);
      if (!isRejected && active) {
        if (record) record.pendingPlan = undefined;
        active.approvedPlan = {
          ...planArtifact,
          customNote: custom,
        };
      } else if (isRejected && first) {
        if (custom && active) {
          active.revisionPlanRequest = {
            plan: planArtifact,
            feedback: custom,
          };
        }
      }
      return {
        ...(res && typeof res === 'object' ? res : { answers: [] }),
        planUri: planArtifact.planUri,
      };
    }

    const synthesizedQuestionCall = Boolean(publicId && !this.knownToolCalls.has(callId));
    if (active) {
      active.questionAsked = true;
      active.hadToolCalls = true;
      const preText = String(active.stepText ?? '').trim();
      if (preText) {
        active.preservedSegments = Array.isArray(active.preservedSegments) ? active.preservedSegments : [];
        if (active.preservedSegments.at(-1) !== preText) {
          active.preservedSegments.push(preText);
        }
      }
      active.stepText = '';
    }
    if (synthesizedQuestionCall && publicId) {
      this.knownToolCalls.set(callId, { name: 'ask_user_question', args: { questions }, sessionId: publicId });
      this.emitSessionEvent?.(
        { id: publicId, cwd },
        {
          type: 'tool/call',
          seq: this.seqCounter++,
          data: {
            callId,
            name: 'ask_user_question',
            arguments: { questions },
          },
        },
      );
    }

    if (typeof this.requestQuestion === 'function' && publicId) {
      let failed = false;
      try {
        return await this.requestQuestion({
          id: callId,
          requestId: callId,
          agent: { id: publicId },
          sessionId: publicId,
          toolCallId: callId,
          questions,
          signal: active?.abortController?.signal,
        });
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        if (synthesizedQuestionCall) {
          this.knownToolCalls.delete(callId);
          this.emitSessionEvent?.(
            { id: publicId, cwd },
            {
              type: 'tool/result',
              seq: this.seqCounter++,
              data: {
                callId,
                name: 'ask_user_question',
                error: failed,
                message: { toolCallId: callId, content: [] },
              },
            },
          );
        }
      }
    }
    return { answers: [] };
  },

  /**
   * Create a new Cursor session (`cursor:<chatId>`).
   *
   * @param {{ workspaceId?: string, cwd?: string, title?: string, model?: string, mode?: string, agentPreset?: string }} [request]
   */

};
