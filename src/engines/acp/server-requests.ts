/**
 * ACP Reverse Server-to-Client RPC Handlers (`src/engines/acp/server-requests.ts`).
 *
 * Handles interactive reverse RPCs pushed by ACP agents:
 * - `session/request_permission` (including `ExitPlanMode` plan approval)
 * - `elicitation/create` (MCP forms & URL authorization)
 * - `cursor/ask_question` & `dsh/user_question`
 * - `cursor/create_plan` & `cursor/update_todos`
 *
 * @module src/engines/acp/server-requests
 */


import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function sameAcpSessionId(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.replace(/^session-/, '') === b.replace(/^session-/, '');
}

export const acpServerRequestMethods = {
  async handleDshQuestionNotification(this: any, params) {
    const requestId = params?.requestId;
    if (!requestId) return;
    const bootId = this.bootId;
    if (typeof this.onQuestionRequest !== 'function') {
      this.trySendJson(
        {
          jsonrpc: '2.0',
          method: 'dsh/user_question_answer',
          params: { requestId, unhandled: true, error: 'No question handler registered' },
        },
        bootId,
      );
      return;
    }

    let settled = false;
    const reqKey = `dsh_q_${requestId}`;
    const sendCancelled = (reason = 'cancelled') => {
      if (settled) return;
      settled = true;
      this.trySendJson(
        {
          jsonrpc: '2.0',
          method: 'dsh/user_question_answer',
          params: { requestId, cancelled: true, error: reason },
        },
        bootId,
      );
    };
    this.pendingServerRequests.set(reqKey, {
      id: reqKey,
      method: 'dsh/user_question',
      sessionId: params.sessionId,
      bootId,
      cancel: () => sendCancelled('cancelled'),
    });

    this.pendingHitlCount += 1;
    try {
      const response = await this.onQuestionRequest({
        sessionId: params.sessionId,
        toolCallId: params.toolCallId,
        questions: Array.isArray(params.questions) ? params.questions : [],
      });
      if (settled) return;
      if (response?.cancelled) {
        sendCancelled('cancelled');
        return;
      }
      settled = true;
      this.trySendJson(
        {
          jsonrpc: '2.0',
          method: 'dsh/user_question_answer',
          params: {
            requestId,
            answers: Array.isArray(response?.answers) ? response.answers : [],
          },
        },
        bootId,
      );
    } catch (error) {
      sendCancelled(String(error?.message ?? error ?? 'cancelled'));
    } finally {
      this.pendingServerRequests.delete(reqKey);
      if (this.bootId === bootId) {
        this.pendingHitlCount = Math.max(0, this.pendingHitlCount - 1);
        this.touchPendingPrompts();
      }
    }
  },

  /**
   * Preemptively settle any in-flight `session/request_permission`, `dsh/user_question`, or
   * `elicitation/create` server requests for `sessionId` with a `cancelled` outcome when
   * `session/cancel` is sent.
   *
   * @param {string} [sessionId]
   */
  cancelPendingServerRequests(this: any, sessionId) {
    for (const [reqId, entry] of [...this.pendingServerRequests.entries()]) {
      if (sessionId && entry.sessionId && !sameAcpSessionId(entry.sessionId, sessionId)) continue;
      this.pendingServerRequests.delete(reqId);
      entry.cancel();
    }
  },

  async handleExitPlanPermission(this: any, id, params, bootId) {
    const options = Array.isArray(params?.options) ? params.options : [];
    const rawInput =
      params?.toolCall?.rawInput && typeof params.toolCall.rawInput === 'object'
        ? params.toolCall.rawInput
        : {};
    const planMarkdown = String(rawInput.plan || params?.plan || '').trim();
    const headingMatch = /(?:^|\n)#+\s+([^\r\n]+)/.exec(planMarkdown);
    const planTitle =
      String(rawInput.name || headingMatch?.[1] || '执行计划')
        .replace(/[*`#]/g, '')
        .trim()
        .slice(0, 48) || '执行计划';
    const planOverview = String(rawInput.overview || '').trim();
    const todos = Array.isArray(rawInput.todos) ? rawInput.todos : [];
    const toolCallId = String(params?.toolCall?.toolCallId ?? params?.toolCall?.id ?? `plan_${Date.now()}`);
    const planPayload = {
      name: planTitle,
      overview: planOverview,
      plan: planMarkdown,
      todos,
      isProject: false,
      phases: [],
    };

    // Never select `exit-plan-clear-*` options because they trigger a context reset and session replacement.
    const nonClearAllowOptions = options.filter(
      (o) =>
        (o?.kind === 'allow_always' || o?.kind === 'allow_once' || String(o?.optionId ?? '').startsWith('exit-plan-') || String(o?.optionId ?? '').startsWith('allow')) &&
        !String(o?.optionId ?? '').includes('clear'),
    );
    const customOrder = typeof this.exitPlanOptionOrder === 'function' ? this.exitPlanOptionOrder() : [];
    const preferredAllowOpt = customOrder.length > 0
      ? customOrder.map((wanted) => nonClearAllowOptions.find((o) => o?.optionId === wanted)).find(Boolean)
      : nonClearAllowOptions.find((o) => o?.optionId === 'exit-plan-bypass') ??
      nonClearAllowOptions.find((o) => o?.optionId === 'exit-plan-auto') ??
      nonClearAllowOptions.find((o) => o?.optionId === 'exit-plan-accept-edits') ??
      nonClearAllowOptions.find((o) => o?.optionId === 'exit-plan-default') ??
      nonClearAllowOptions[0] ??
      options.find((o) => !String(o?.optionId ?? '').includes('clear') && o?.kind !== 'reject_once');
    const rejectOpt =
      options.find(
        (o) =>
          o?.kind === 'reject_once' ||
          o?.kind === 'reject_always' ||
          o?.optionId === 'reject' ||
          String(o?.optionId ?? '').startsWith('reject'),
      ) ?? options[options.length - 1];

    let settled = false;
    const sendCancelOutcome = () => {
      if (settled) return;
      settled = true;
      this.trySendJson(
        {
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'cancelled' } },
        },
        bootId,
      );
    };
    this.pendingServerRequests.set(id, {
      id,
      method: 'session/request_permission',
      sessionId: params?.sessionId,
      bootId,
      cancel: sendCancelOutcome,
    });

    this.pendingHitlCount += 1;
    try {
      if (typeof this.onCreatePlan === 'function') {
        const createdRes = await this.onCreatePlan({
          sessionId: params?.sessionId,
          toolCallId,
          planPayload,
        });
        if (settled) return;
        if (createdRes?.cancelled) {
          sendCancelOutcome();
          return;
        }
        if (createdRes?.rejected) {
          settled = true;
          this.trySendJson(
            {
              jsonrpc: '2.0',
              id,
              result: {
                outcome: {
                  outcome: 'selected',
                  optionId: rejectOpt?.optionId ?? 'reject',
                },
              },
            },
            bootId,
          );
          return;
        }
      }

      if (typeof this.onQuestionRequest === 'function') {
        const detailLines: any[] = [];
        if (planOverview) detailLines.push(planOverview.slice(0, 300));
        detailLines.push(
          '完整计划已生成 .plan.md 文件，可在卡片底部点击「开始执行计划」或「发送文件」，也可直接在聊天框打字回复修改意见。',
        );
        const res = await this.onQuestionRequest({
          sessionId: params?.sessionId,
          toolCallId,
          planPayload,
          questions: [
            {
              id: 'plan_approval',
              header: '计划审阅',
              question: `计划「${planTitle}」已生成，是否同意并开始执行？`,
              detail: detailLines.join('\n'),
              multiSelect: false,
              initialOption: '同意并开始执行',
              options: [
                { id: 'approve', label: '同意并开始执行', description: '退出 Plan 模式并按此计划执行代码修改' },
                { id: 'revise', label: '继续修改计划', description: '留在 Plan 模式并根据下方补充说明调整计划' },
              ],
            },
          ],
        });
        if (settled) return;
        const first = Array.isArray(res?.answers) ? res.answers[0] : null;
        if (!first || res?.cancelled) {
          sendCancelOutcome();
          return;
        }
        const rejected =
          Array.isArray(first.selected) &&
          first.selected.some((s) => String(s).includes('修改') || s === 'revise');
        const custom = typeof first.custom === 'string' ? first.custom.trim() : '';
        if (rejected || (custom && (!first.selected || first.selected.length === 0))) {
          settled = true;
          this.trySendJson(
            {
              jsonrpc: '2.0',
              id,
              result: {
                outcome: {
                  outcome: 'selected',
                  optionId: rejectOpt?.optionId ?? 'reject',
                },
              },
            },
            bootId,
          );
          return;
        }
      }

      if (settled) return;
      settled = true;
      this.trySendJson(
        {
          jsonrpc: '2.0',
          id,
          result: {
            outcome: {
              outcome: 'selected',
              optionId:
                preferredAllowOpt?.optionId ??
                (customOrder.length > 0 ? rejectOpt?.optionId ?? 'reject' : 'allow-once'),
            },
          },
        },
        bootId,
      );
    } catch {
      sendCancelOutcome();
    } finally {
      this.pendingServerRequests.delete(id);
      if (this.bootId === bootId) {
        this.pendingHitlCount = Math.max(0, this.pendingHitlCount - 1);
        this.touchPendingPrompts();
      }
    }
  },

  async handleElicitationRequest(this: any, id, params, bootId) {
    let settled = false;
    const sendCancel = () => {
      if (settled) return;
      settled = true;
      this.trySendJson({ jsonrpc: '2.0', id, result: { action: 'cancel' } }, bootId);
    };
    const sendDecline = () => {
      if (settled) return;
      settled = true;
      this.trySendJson({ jsonrpc: '2.0', id, result: { action: 'decline' } }, bootId);
    };

    this.pendingServerRequests.set(id, {
      id,
      method: 'elicitation/create',
      sessionId: params?.sessionId,
      bootId,
      cancel: sendCancel,
    });

    this.pendingHitlCount += 1;
    try {
      if (typeof this.onElicitation === 'function') {
        const customRes = await this.onElicitation(params);
        if (settled) return;
        if (customRes && typeof customRes === 'object' && typeof customRes.action === 'string') {
          settled = true;
          this.trySendJson({ jsonrpc: '2.0', id, result: customRes }, bootId);
          return;
        }
      }

      if (params?.mode === 'url') {
        if (typeof this.onQuestionRequest !== 'function' || !params?.url) {
          sendDecline();
          return;
        }
        const res = await this.onQuestionRequest({
          sessionId: params?.sessionId,
          toolCallId: params?.elicitationId || `oauth_${id}`,
          questions: [
            {
              id: 'url_auth',
              header: '外部授权确认',
              authUrl: String(params.url),
              question: `${String(params?.message || '请打开授权链接完成认证')}\n${String(params.url)}`,
              multiSelect: false,
              options: [
                { id: 'done', label: '已完成授权', description: String(params.url) },
                { id: 'decline', label: '跳过授权' },
              ],
            },
          ],
        });
        if (settled) return;
        if (res?.cancelled) {
          sendCancel();
          return;
        }
        const first = Array.isArray(res?.answers) ? res.answers[0] : null;
        const skipped =
          !first ||
          (Array.isArray(first.selected) && first.selected.some((s) => s === 'decline' || String(s).includes('跳过')));
        if (skipped) {
          sendDecline();
          return;
        }
        settled = true;
        this.trySendJson({ jsonrpc: '2.0', id, result: { action: 'accept', content: {} } }, bootId);
        return;
      }

      if (typeof this.onQuestionRequest !== 'function') {
        sendDecline();
        return;
      }

      const properties =
        params?.requestedSchema?.properties && typeof params.requestedSchema.properties === 'object'
          ? params.requestedSchema.properties
          : {};
      const propKeys = Object.keys(properties);
      const indexedQuestionKeys = propKeys
        .filter((k) => /^question_\d+$/.test(k))
        .sort((a, b) => Number(a.slice(9)) - Number(b.slice(9)));

      const normalizedQuestions: any[] = [];

      if (indexedQuestionKeys.length > 0) {
        for (const qKey of indexedQuestionKeys) {
          const prop = properties[qKey] ?? {};
          const multiSelect = prop.type === 'array';
          const rawEnum = multiSelect
            ? (Array.isArray(prop.items?.anyOf) ? prop.items.anyOf : [])
            : (Array.isArray(prop.oneOf) ? prop.oneOf : []);
          const options = rawEnum.map((opt, oIdx) => {
            const val = String(opt?.const ?? opt?.title ?? `opt_${oIdx + 1}`);
            const label = String(opt?.title ?? opt?.const ?? val);
            const preview = opt?._meta?.['_claude/askUserQuestionOption']?.preview;
            const descParts = [
              opt?.description ? String(opt.description) : '',
              preview ? String(preview) : '',
            ].filter(Boolean);
            return {
              id: val,
              label,
              ...(descParts.length > 0 ? { description: descParts.join(' — ') } : {}),
            };
          });
          const questionText = String(
            prop.description || (indexedQuestionKeys.length === 1 ? params?.message : '') || prop.title || qKey,
          );
          normalizedQuestions.push({
            id: qKey,
            customKey: `${qKey}_custom`,
            header: prop.title ? String(prop.title) : undefined,
            question: questionText,
            multiSelect,
            options,
          });
        }
      } else {
        for (const [propKey, propVal] of Object.entries((properties) as Record<string, any>)) {
          if (propKey.endsWith('_custom')) continue;
          const prop: any = propVal && typeof propVal === 'object' ? propVal : {};
          const multiSelect = prop.type === 'array';
          const rawEnum = multiSelect
            ? (Array.isArray(prop.items?.anyOf) ? prop.items.anyOf : [])
            : Array.isArray(prop.oneOf)
              ? prop.oneOf
              : Array.isArray(prop.enum)
                ? prop.enum.map((v) => ({ const: v, title: String(v) }))
                : [];
          const options = rawEnum.map((opt, oIdx) => ({
            id: String(opt?.const ?? opt?.title ?? `opt_${oIdx + 1}`),
            label: String(opt?.title ?? opt?.const ?? `选项 ${oIdx + 1}`),
            ...(opt?.description ? { description: String(opt.description) } : {}),
          }));
          normalizedQuestions.push({
            id: propKey,
            header: prop.title ? String(prop.title) : undefined,
            question: String(prop.description || params?.message || prop.title || propKey),
            multiSelect,
            options,
          });
        }
      }

      if (normalizedQuestions.length === 0) {
        sendDecline();
        return;
      }

      const res = await this.onQuestionRequest({
        sessionId: params?.sessionId,
        toolCallId: params?.toolCallId ?? `elicit_${id}`,
        questions: normalizedQuestions,
      });
      if (settled) return;
      if (res?.cancelled) {
        sendCancel();
        return;
      }
      if (res?.declined) {
        sendDecline();
        return;
      }
      const rawAnswers = Array.isArray(res?.answers) ? res.answers : null;
      if (!rawAnswers || rawAnswers.length === 0) {
        sendDecline();
        return;
      }

      const content: Record<string, any> = {};
      normalizedQuestions.forEach((q, idx) => {
        const ans =
          rawAnswers.find((a) => a?.id === q.id || a?.question === q.question) ?? rawAnswers[idx] ?? {};
        const selectedLabels = Array.isArray(ans.selected) ? ans.selected : [];
        const selectedConsts = selectedLabels.map((label) => {
          const matched = q.options.find((o) => o.label === label || o.id === label);
          return matched ? matched.id : String(label);
        });
        const customText = typeof ans.custom === 'string' ? ans.custom.trim() : '';

        if (q.multiSelect) {
          if (selectedConsts.length > 0) {
            content[q.id] = selectedConsts;
          }
          if (customText && q.customKey) {
            content[q.customKey] = customText;
          } else if (customText && !q.customKey) {
            content[q.id] = [...selectedConsts, customText];
          }
        } else {
          if (selectedConsts.length > 0) {
            content[q.id] = selectedConsts[0];
          } else if (customText && !q.customKey) {
            content[q.id] = customText;
          }
          if (customText && q.customKey) {
            content[q.customKey] = customText;
          }
        }
      });

      settled = true;
      this.trySendJson(
        {
          jsonrpc: '2.0',
          id,
          result: {
            action: 'accept',
            content,
          },
        },
        bootId,
      );
    } catch {
      sendCancel();
    } finally {
      this.pendingServerRequests.delete(id);
      if (this.bootId === bootId) {
        this.pendingHitlCount = Math.max(0, this.pendingHitlCount - 1);
        this.touchPendingPrompts();
      }
    }
  },

  async handleServerRequest(this: any, id, method, params) {
    const bootId = this.bootId;
    if (method === 'session/request_permission') {
      const metaToolName = String(
        params?.toolCall?._meta?.claudeCode?.toolName ?? params?.toolCall?.name ?? '',
      ).trim();
      const hasPlanInput = Boolean(
        params?.toolCall?.rawInput &&
          typeof params.toolCall.rawInput === 'object' &&
          typeof params.toolCall.rawInput.plan === 'string' &&
          params.toolCall.rawInput.plan.trim(),
      );
      if (
        (metaToolName === 'ExitPlanMode' || metaToolName.toLowerCase() === 'exitplanmode') &&
        hasPlanInput &&
        (typeof this.onCreatePlan === 'function' || typeof this.onQuestionRequest === 'function')
      ) {
        await this.handleExitPlanPermission(id, params, bootId);
        return;
      }

      const options = Array.isArray(params?.options) ? params.options : [];
      const allowAlwaysOpt = options.find(
        (o) =>
          o?.kind === 'allow_always' ||
          o?.optionId === 'allow-always' ||
          o?.optionId === 'allow_always' ||
          String(o?.optionId ?? '').includes('always'),
      );
      const isAlways = (o) =>
        o?.kind === 'allow_always' ||
        String(o?.optionId ?? '').includes('always');
      const allowOnceOpt =
        options.find(
          (o) =>
            !isAlways(o) &&
            (o?.kind === 'allow_once' ||
              o?.optionId === 'allow-once' ||
              o?.optionId === 'allow_once' ||
              String(o?.optionId ?? '').startsWith('allow')),
        ) ?? options.find((o) => !isAlways(o) && o?.kind !== 'reject_once' && o?.kind !== 'reject_always');
      const rejectOpt =
        options.find(
          (o) =>
            o?.kind === 'reject_once' ||
            o?.kind === 'reject_always' ||
            o?.optionId === 'reject-once' ||
            o?.optionId === 'reject_once' ||
            o?.optionId === 'reject' ||
            String(o?.optionId ?? '').startsWith('reject'),
        ) ?? options[options.length - 1];

      let settled = false;
      const sendCancelOutcome = () => {
        if (settled) return;
        settled = true;
        this.trySendJson(
          {
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'cancelled' } },
          },
          bootId,
        );
      };
      this.pendingServerRequests.set(id, {
        id,
        method: 'session/request_permission',
        sessionId: params?.sessionId,
        bootId,
        cancel: sendCancelOutcome,
      });

      let decision: any = 'allowed-once';
      if (typeof this.onPermissionRequest === 'function') {
        this.pendingHitlCount += 1;
        try {
          decision = await this.onPermissionRequest(params);
        } catch (error) {
          this.log?.warn?.(`ACP (${this.name}) permission handler failed`, {
            error: String(error?.message ?? error),
          });
          decision = 'denied';
        } finally {
          this.pendingServerRequests.delete(id);
          if (this.bootId === bootId) {
            this.pendingHitlCount = Math.max(0, this.pendingHitlCount - 1);
            this.touchPendingPrompts();
          }
        }
      } else {
        this.pendingServerRequests.delete(id);
      }

      if (settled) return;
      if (decision && typeof decision === 'object') {
        if (decision.cancelled || decision.outcome?.outcome === 'cancelled') {
          sendCancelOutcome();
          return;
        }
        settled = true;
        this.trySendJson(
          {
            jsonrpc: '2.0',
            id,
            result: {
              outcome: decision.outcome ?? {
                outcome: 'selected',
                optionId:
                  decision.optionId ??
                  allowOnceOpt?.optionId ??
                  allowAlwaysOpt?.optionId ??
                  'allow-once',
              },
              ...(decision._meta && typeof decision._meta === 'object' ? { _meta: decision._meta } : {}),
            },
          },
          bootId,
        );
        return;
      }

      if (decision === 'cancelled') {
        sendCancelOutcome();
        return;
      }

      let chosenId;
      if (decision === 'allowed-session' || decision === 'allow-always') {
        chosenId = this.neverAllowAlways
          ? (allowOnceOpt?.optionId ?? 'allow-once')
          : (allowAlwaysOpt?.optionId ?? allowOnceOpt?.optionId ?? 'allow-once');
      } else if (decision === 'allowed-once' || decision === 'allow-once' || decision === 'approved') {
        chosenId = allowOnceOpt?.optionId ?? (this.neverAllowAlways ? 'allow-once' : allowAlwaysOpt?.optionId) ?? 'allow-once';
      } else {
        chosenId = rejectOpt?.optionId ?? 'reject-once';
      }

      const consentMeta =
        (decision === 'allowed-session' || decision === 'allow-always') &&
        !this.neverAllowAlways &&
        params?._meta?.kiro?.consent &&
        typeof params._meta.kiro.consent === 'object'
          ? {
              kiro: {
                consent: {
                  scope: 'workspace',
                  resource:
                    params._meta.kiro.consent.resource ??
                    params._meta.kiro.consent.triggeringResource ??
                    '*',
                  ...(params._meta.kiro.consent.workspaceRoot
                    ? { workspaceRoot: params._meta.kiro.consent.workspaceRoot }
                    : {}),
                },
              },
            }
          : undefined;

      settled = true;
      this.trySendJson(
        {
          jsonrpc: '2.0',
          id,
          result: {
            outcome: {
              outcome: 'selected',
              optionId: chosenId,
            },
            ...(consentMeta ? { _meta: consentMeta } : {}),
          },
        },
        bootId,
      );
      return;
    }

    if (method === 'elicitation/create' || method === 'session/create_elicitation') {
      await this.handleElicitationRequest(id, params, bootId);
      return;
    }

    if (method === 'cursor/ask_question') {
      if (typeof this.onQuestionRequest !== 'function') {
        this.trySendJson(
          {
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'cancelled' } },
          },
          bootId,
        );
        return;
      }

      const rawQuestions = Array.isArray(params?.questions) ? params.questions : [];
      const normalizedQuestions = rawQuestions.map((q, idx) => ({
        id: String(q?.id ?? `q_${idx + 1}`),
        header: params?.title || q?.header || undefined,
        question: String(q?.prompt ?? q?.question ?? ''),
        multiSelect: Boolean(q?.allowMultiple ?? q?.multiSelect),
        options: Array.isArray(q?.options)
          ? q.options.map((opt, oIdx) => ({
              id: String(opt?.id ?? opt?.label ?? `opt_${oIdx + 1}`),
              label: String(opt?.label ?? opt?.id ?? ''),
              description: opt?.description ? String(opt.description) : undefined,
            }))
          : [],
      }));

      this.pendingHitlCount += 1;
      try {
        const res = await this.onQuestionRequest({
          sessionId: params?.sessionId,
          toolCallId: params?.toolCallId,
          questions: normalizedQuestions,
        });
        const rawAnswers = Array.isArray(res?.answers) ? res.answers : null;
        if (!rawAnswers || rawAnswers.length === 0 || res?.cancelled) {
          this.trySendJson(
            {
              jsonrpc: '2.0',
              id,
              result: { outcome: { outcome: 'cancelled' } },
            },
            bootId,
          );
          return;
        }

        const mappedAnswers = normalizedQuestions.map((q, idx) => {
          const ans =
            rawAnswers.find((a) => a?.id === q.id || a?.question === q.question) ?? rawAnswers[idx] ?? {};
          const selectedLabels = Array.isArray(ans.selected) ? ans.selected : [];
          const selectedOptionIds = selectedLabels.map((label) => {
            const matched = q.options.find((o) => o.label === label || o.id === label);
            return matched ? matched.id : String(label);
          });
          const customText = typeof ans.custom === 'string' ? ans.custom.trim() : '';
          if (customText) {
            selectedOptionIds.push(customText);
          }
          return {
            questionId: q.id,
            selectedOptionIds,
            ...(customText ? { freeformText: customText } : {}),
          };
        });

        this.trySendJson(
          {
            jsonrpc: '2.0',
            id,
            result: {
              outcome: {
                outcome: 'answered',
                answers: mappedAnswers,
              },
            },
          },
          bootId,
        );
      } catch {
        this.trySendJson(
          {
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'cancelled' } },
          },
          bootId,
        );
      } finally {
        if (this.bootId === bootId) {
          this.pendingHitlCount = Math.max(0, this.pendingHitlCount - 1);
          this.touchPendingPrompts();
        }
      }
      return;
    }

    if (method === 'cursor/create_plan') {
      let approvedPlanUri;
      const planTitle = String(params?.name || '执行计划').trim() || '执行计划';
      const planOverview = String(params?.overview || '').trim();
      const todos = Array.isArray(params?.todos) ? params.todos : [];
      const planPayload = {
        name: planTitle,
        overview: planOverview,
        plan: String(params?.plan || ''),
        todos,
        isProject: Boolean(params?.isProject),
        phases: Array.isArray(params?.phases) ? params.phases : [],
      };
      if (typeof this.onCreatePlan === 'function') {
        this.pendingHitlCount += 1;
        try {
          const res = await this.onCreatePlan({
            sessionId: params?.sessionId,
            toolCallId: params?.toolCallId,
            planPayload,
          });
          if (typeof res?.planUri === 'string' && res.planUri) {
            approvedPlanUri = res.planUri;
          }
          if (res?.cancelled) {
            this.trySendJson(
              {
                jsonrpc: '2.0',
                id,
                result: { outcome: { outcome: 'cancelled' } },
              },
              bootId,
            );
            return;
          }
          if (res?.rejected) {
            this.trySendJson(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  outcome: {
                    outcome: 'rejected',
                    reason: String(res.reason || '用户要求修改计划'),
                  },
                },
              },
              bootId,
            );
            return;
          }
        } catch {
          this.trySendJson(
            {
              jsonrpc: '2.0',
              id,
              result: { outcome: { outcome: 'cancelled' } },
            },
            bootId,
          );
          return;
        } finally {
          if (this.bootId === bootId) {
            this.pendingHitlCount = Math.max(0, this.pendingHitlCount - 1);
            this.touchPendingPrompts();
          }
        }
        this.trySendJson(
          {
            jsonrpc: '2.0',
            id,
            result: {
              outcome: {
                outcome: 'accepted',
                ...(approvedPlanUri ? { planUri: approvedPlanUri } : {}),
              },
            },
          },
          bootId,
        );
        return;
      }
      if (typeof this.onQuestionRequest === 'function') {
        this.pendingHitlCount += 1;
        try {
          const todoPreview = todos
            .slice(0, 6)
            .map((t, idx) => `${idx + 1}. ${String(t?.content ?? t?.id ?? '').trim()}`)
            .filter(Boolean)
            .join('\n');
          const detailLines: any[] = [];
          if (planOverview) detailLines.push(planOverview.slice(0, 300));
          if (todoPreview) detailLines.push(todoPreview);
          detailLines.push('完整计划已生成 .plan.md 文件，可在卡片底部点击「开始执行计划」或「发送文件」，也可直接在聊天框打字回复修改意见。');
          const res = await this.onQuestionRequest({
            sessionId: params?.sessionId,
            toolCallId: params?.toolCallId,
            planPayload,
            questions: [
              {
                id: 'plan_approval',
                header: '计划审阅',
                question: `计划「${planTitle}」已生成，是否同意并开始执行？`,
                detail: detailLines.join('\n'),
                multiSelect: false,
                initialOption: '同意并开始执行',
                options: [
                  { id: 'approve', label: '同意并开始执行', description: '切换至 Agent 模式并按此计划执行代码修改' },
                  { id: 'revise', label: '继续修改计划', description: '留在 Plan 模式并根据下方补充说明调整计划' },
                ],
              },
            ],
          });
          if (typeof res?.planUri === 'string' && res.planUri) {
            approvedPlanUri = res.planUri;
          }
          const first = Array.isArray(res?.answers) ? res.answers[0] : null;
          if (!first || res?.cancelled) {
            this.trySendJson(
              {
                jsonrpc: '2.0',
                id,
                result: { outcome: { outcome: 'cancelled' } },
              },
              bootId,
            );
            return;
          }
          const rejected =
            Array.isArray(first.selected) &&
            first.selected.some((s) => String(s).includes('修改') || s === 'revise');
          const custom = typeof first.custom === 'string' ? first.custom.trim() : '';
          if (rejected || (custom && (!first.selected || first.selected.length === 0))) {
            this.trySendJson(
              {
                jsonrpc: '2.0',
                id,
                result: {
                  outcome: {
                    outcome: 'rejected',
                    reason: custom || '用户要求修改计划',
                  },
                },
              },
              bootId,
            );
            return;
          }
        } catch {
          this.trySendJson(
            {
              jsonrpc: '2.0',
              id,
              result: { outcome: { outcome: 'cancelled' } },
            },
            bootId,
          );
          return;
        } finally {
          if (this.bootId === bootId) {
            this.pendingHitlCount = Math.max(0, this.pendingHitlCount - 1);
            this.touchPendingPrompts();
          }
        }
      }
      this.trySendJson(
        {
          jsonrpc: '2.0',
          id,
          result: {
            outcome: {
              outcome: 'accepted',
              ...(approvedPlanUri ? { planUri: approvedPlanUri } : {}),
            },
          },
        },
        bootId,
      );
      return;
    }

    if (method === 'cursor/update_todos') {
      if (Array.isArray(params?.todos)) {
        try {
          this.onSessionUpdate?.({
            sessionId: params?.sessionId,
            toolCallId: params?.toolCallId,
            update: {
              sessionUpdate: 'plan',
              entries: params.todos,
              merge: params.merge,
            },
          });
        } catch {
          // Ignore
        }
      }
      this.trySendJson({ jsonrpc: '2.0', id, result: {} }, bootId);
      return;
    }

    if (method === 'cursor/task' || method === 'cursor/generate_image') {
      this.trySendJson({ jsonrpc: '2.0', id, result: { result: 'completed' } }, bootId);
      return;
    }

    if (method === '_kiro/openExternalUrl') {
      const url = typeof params?.url === 'string' ? params.url.trim() : '';
      if (url && typeof this.onQuestionRequest === 'function') {
        this.pendingHitlCount += 1;
        try {
          await this.onQuestionRequest({
            sessionId: params?.sessionId,
            toolCallId: `kiro_oauth_${id}`,
            questions: [
              {
                id: 'kiro_url_auth',
                header: 'Kiro 外部授权确认',
                authUrl: url,
                question: `${String(params?.message || '请在浏览器中打开以下链接完成授权认证：')}\n${url}`,
                multiSelect: false,
                options: [
                  { id: 'done', label: '已打开并完成授权', description: url },
                  { id: 'skip', label: '跳过授权' },
                ],
              },
            ],
          });
        } catch {
          // Best-effort notification
        } finally {
          if (this.bootId === bootId) {
            this.pendingHitlCount = Math.max(0, this.pendingHitlCount - 1);
            this.touchPendingPrompts();
          }
        }
      }
      this.trySendJson({ jsonrpc: '2.0', id, result: {} }, bootId);
      return;
    }

    if (method === 'fs/read_text_file') {
      const filePath = typeof params?.path === 'string' ? params.path : '';
      if (!filePath) {
        this.trySendJson(
          { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing path parameter' } },
          bootId,
        );
        return;
      }
      try {
        const rawContent = await readFile(filePath, 'utf8');
        const line = typeof params?.line === 'number' && params.line >= 1 ? Math.floor(params.line) : undefined;
        const limit = typeof params?.limit === 'number' && params.limit >= 1 ? Math.floor(params.limit) : undefined;
        let content = rawContent;
        if (line !== undefined || limit !== undefined) {
          const allLines = rawContent.split(/\r?\n/);
          const startIdx = Math.max(0, (line ?? 1) - 1);
          const sliced = limit !== undefined ? allLines.slice(startIdx, startIdx + limit) : allLines.slice(startIdx);
          content = sliced.join('\n');
        }
        this.trySendJson({ jsonrpc: '2.0', id, result: { content } }, bootId);
      } catch (err: any) {
        this.trySendJson(
          {
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: String(err?.message ?? err) },
          },
          bootId,
        );
      }
      return;
    }

    if (method === 'fs/write_text_file') {
      const filePath = typeof params?.path === 'string' ? params.path : '';
      const content = typeof params?.content === 'string' ? params.content : '';
      if (!filePath) {
        this.trySendJson(
          { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing path parameter' } },
          bootId,
        );
        return;
      }
      try {
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, content, 'utf8');
        this.trySendJson({ jsonrpc: '2.0', id, result: {} }, bootId);
      } catch (err: any) {
        this.trySendJson(
          {
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: String(err?.message ?? err) },
          },
          bootId,
        );
      }
      return;
    }

    // Unknown server request: return standard JSON-RPC Method Not Found
    this.trySendJson(
      {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unsupported client method: ${method}` },
      },
      bootId,
    );
  },


};
