/**
 * Cursor Turn Execution (`prompt`), Compaction, Rewind & Queue Management (`src/engines/cursor/turn.ts`).
 *
 * @module src/engines/cursor/turn
 */

import { FEISHU_SEND_HINT } from '../acp/prompt.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeModelSessionTitle, waitForModelSessionTitle } from '../../shared/session-title.js';
import { resolveDefaultWorkspacePath } from '../../shared/store.js';
import { CURSOR_PREFIX } from '../catalog.js';
import { formatEngineError, historyResumeError, isEngineAuthError } from '../diagnostics.js';
import { normalizeCursorMode, stripCursorModelVariant } from './models.js';
import { buildPlanExecutionPrompt, buildPlanFollowUpPrompt, formatPlanCardSummary, isPlanMarkdownDuplicate, parsePlanChatDecision } from './plan.js';
import { inspectCursorCredentials } from './probe.js';

export const cursorTurnMethods = {
  abort(this: any, sessionId) {
    const record = this.sessions.get(sessionId);
    const active = this.activeTurns.get(sessionId);
    const queued = this.queuedTurns.get(sessionId);
    let cancelled = Boolean(active || (queued && queued.size > 0));
    if (active) {
      active.aborted = true;
      active.abortController?.abort();
    }
    if (queued) {
      for (const item of queued) item.abort();
      queued.clear();
      this.queuedTurns.delete(sessionId);
    }
    if (active && record?.chatId && this.acp?.isAlive()) {
      void this.acp.sessionCancel({ sessionId: record.chatId });
      cancelled = true;
    }
    return cancelled;
  },

  /**
   * Run a prompt turn through Cursor ACP (`session/prompt`).
   *
   * Admits the prompt and emits `turn/start` immediately so the inbound pipeline and slash commands
   * (`/status`, `/stop`, `/mode`, `/model`, etc.) remain responsive while the turn executes.
   *
   * @param {object} input
   * @param {string} input.sessionId
   * @param {string} [input.text]
   * @param {Array<{ path?: string, mediaType?: string }>} [input.images]
   * @param {string} [input.cwd]
   */
  async prompt(this: any, request: any = {}, _signal?: AbortSignal, onPromptTurn?: (queued?: boolean) => void) {
    await this.ensureLoaded();
    const { sessionId, cwd } = request;
    const contentArr = Array.isArray(request.content) ? request.content : [];
    const text =
      typeof request.text === 'string' && request.text
        ? request.text
        : contentArr
            .filter((part) => part?.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('\n');
    const images =
      Array.isArray(request.images) && request.images.length > 0
        ? request.images
        : contentArr.filter((part) => part?.type === 'image' || part?.path);
    let record = this.sessions.get(sessionId);
    if (!record) {
      const chatId = sessionId.slice(CURSOR_PREFIX.length) || randomUUID();
      record = {
        sessionId,
        chatId,
        acpBacked: false,
        cwd: cwd || resolveDefaultWorkspacePath({ configured: this.getConfig()?.defaultWorkspace, env: this.env }),
        model: this.persistedDefaultModel || this.getConfig()?.cursorModel || 'auto',
        ...(this.resolveModelDefaultEffort(this.persistedDefaultModel || this.getConfig()?.cursorModel)
          ? { reasoningEffort: this.resolveModelDefaultEffort(this.persistedDefaultModel || this.getConfig()?.cursorModel) }
          : {}),
        ...(this.resolveModelDefaultContext(this.persistedDefaultModel || this.getConfig()?.cursorModel)
          ? { contextOption: this.resolveModelDefaultContext(this.persistedDefaultModel || this.getConfig()?.cursorModel) }
          : {}),
        mode: 'agent',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messageCount: 0,
        archived: false,
        contextUsedTokens: 0,
        contextSize: 200_000,
        events: [],
      };
      record.contextSize = this.resolveSessionContextWindow(record);
      this.sessions.set(sessionId, record);
      this.rawToPublicId.set(chatId, sessionId);
    }

    const effectiveCwd =
      cwd ||
      record.cwd ||
      resolveDefaultWorkspacePath({ configured: this.getConfig()?.defaultWorkspace, env: this.env });
    record.cwd = effectiveCwd;
    record.updatedAt = Date.now();
    record.messageCount = (record.messageCount ?? 0) + 1;
    if (!record._firstPromptHead && text) {
      record._firstPromptHead = sanitizeModelSessionTitle(text) || text.slice(0, 60);
    }

    const imageHints: any[] = [];
    if (Array.isArray(images) && images.length > 0) {
      const imgDir = join(tmpdir(), 'feishu-acp-images');
      await mkdir(imgDir, { recursive: true }).catch(() => {});
      void readdir(imgDir)
        .then(async (names) => {
          const cutoff = Date.now() - 24 * 60 * 60 * 1000;
          for (const name of names.slice(0, 64)) {
            const p = join(imgDir, name);
            const st = await stat(p).catch(() => null);
            if (st && st.mtimeMs < cutoff) await rm(p, { force: true }).catch(() => {});
          }
        })
        .catch(() => {});
      for (const img of images) {
        if (img?.path) {
          imageHints.push(`[附加图片: ${img.path}]`);
        } else if (typeof img?.data === 'string' && img.data) {
          const ext = String(img.mediaType || 'image/png').includes('jpeg')
            ? 'jpg'
            : String(img.mediaType || 'image/png').includes('webp')
              ? 'webp'
              : String(img.mediaType || 'image/png').includes('gif')
                ? 'gif'
                : 'png';
          const filePath = join(imgDir, `${img.name || `img-${Date.now()}-${randomUUID().slice(0, 6)}`}.${ext}`);
          try {
            await writeFile(filePath, Buffer.from(img.data, 'base64'));
            imageHints.push(`[附加图片: ${filePath}]`);
          } catch {
            // Ignore temp image write errors
          }
        }
      }
    }
    const rawUserText = String(text ?? '').trim();
    let chatApprovedPlan;
    if (normalizeCursorMode(record.mode) === 'plan' && record.pendingPlan && rawUserText && images.length === 0) {
      const decision = parsePlanChatDecision(rawUserText);
      if (decision.approved) {
        chatApprovedPlan = {
          ...record.pendingPlan,
          ...(Array.isArray(record.planTodos) && record.planTodos.length > 0 ? { todos: record.planTodos } : {}),
          customNote: decision.customNote,
        };
        record.lastApprovedPlan = chatApprovedPlan;
        if (Array.isArray(chatApprovedPlan.todos) && chatApprovedPlan.todos.length > 0) {
          record.planTodos = chatApprovedPlan.todos;
        }
        record.pendingPlan = undefined;
        record.mode = 'agent';
        record.acpSyncedMode = undefined;
      }
    } else if (
      normalizeCursorMode(record.mode) === 'agent' &&
      record.lastApprovedPlan &&
      rawUserText &&
      images.length === 0 &&
      parsePlanChatDecision(rawUserText).approved
    ) {
      const decision = parsePlanChatDecision(rawUserText);
      chatApprovedPlan = {
        ...record.lastApprovedPlan,
        ...(Array.isArray(record.planTodos) && record.planTodos.length > 0 ? { todos: record.planTodos } : {}),
        customNote: decision.customNote,
      };
    } else if (record.pendingPlan && normalizeCursorMode(record.mode) !== 'plan') {
      record.pendingPlan = undefined;
    }
    const basePromptText = chatApprovedPlan
      ? buildPlanExecutionPrompt(chatApprovedPlan)
      : normalizeCursorMode(record.mode) === 'plan' && record.pendingPlan
        ? buildPlanFollowUpPrompt(rawUserText, record.pendingPlan)
        : rawUserText;
    const promptText = [basePromptText, ...imageHints].filter(Boolean).join('\n\n') || '请继续';

    const sessionObj = { id: sessionId, cwd: effectiveCwd };

    const turnId = `cursor-turn-${Date.now()}`;
    const attemptId = `cursor-attempt-${Date.now()}-1`;
    const abortController = new AbortController();
    const active: any = {
      turnId,
      step: 1,
      attemptId,
      fullText: '',
      stepText: '',
      hadToolCalls: false,
      aborted: false,
      abortController,
      touchedFiles: new Set<any>(),
      acpStreamError: /** @type {string | undefined} */ (undefined),
      acpStreamErrorRetriable: false,
      planCreated: false,
      planUpdated: false,
      createdPlan: /** @type {Record<string, any> | undefined} */ (undefined),
      approvedPlan: /** @type {Record<string, any> | undefined} */ (undefined),
      revisionPlanRequest: /** @type {{ plan: Record<string, any>, feedback: string } | undefined} */ (undefined),
      planTodos: /** @type {Array<{ id?: string, content: string, status: string }> | undefined} */ (undefined),
    };
    const abortReason = () => ({ kind: 'aborted', ...(active.preserveQueue ? { preserveQueue: true } : {}) });
    const itemId = request.requestId || turnId;
    const displayText = rawUserText || promptText;
    const queuedEntry = {
      id: itemId,
      turnId,
      text: displayText,
      content: [{ type: 'text', text: displayText }],
      promptText,
      removed: false,
      updateText: (newText) => {
        const clean = String(newText ?? '').trim();
        if (!clean) return;
        queuedEntry.text = clean;
        queuedEntry.content = [{ type: 'text', text: clean }];
        queuedEntry.promptText = [clean, ...imageHints].filter(Boolean).join('\n\n') || '请继续';
      },
      remove: () => {
        queuedEntry.removed = true;
        active.aborted = true;
        abortController.abort();
      },
      abort: () => {
        active.aborted = true;
        abortController.abort();
      },
    };
    const queuedAhead = this.queuedTurns.get(sessionId)?.size ?? 0;
    if (!this.queuedTurns.has(sessionId)) this.queuedTurns.set(sessionId, new Set<any>());
    this.queuedTurns.get(sessionId).add(queuedEntry);
    const dequeueTurn = () => {
      const q = this.queuedTurns.get(sessionId);
      if (!q) return;
      q.delete(queuedEntry);
      if (q.size === 0) this.queuedTurns.delete(sessionId);
    };

    const startTurn = () => {
      dequeueTurn();
      record.events = Array.isArray(record.events) ? record.events : [];
      record.events.push({
        type: 'user/message',
        data: { content: queuedEntry.content },
      });
      if (record.events.length > 40) record.events.splice(0, record.events.length - 40);
      void this.beginWorkspaceTurn?.(sessionId, effectiveCwd);
      this.activeTurns.set(sessionId, active);
      this.emitSessionEvent?.(sessionObj, {
        type: 'turn/start',
        seq: this.seqCounter++,
        data: { turnId, engine: 'cursor' },
      });
      const initialTodos =
        Array.isArray(chatApprovedPlan?.todos) && chatApprovedPlan.todos.length > 0
          ? chatApprovedPlan.todos
          : normalizeCursorMode(record.mode) === 'agent' &&
              Array.isArray(record.planTodos) &&
              record.planTodos.some((t) => t.status !== 'completed' && t.status !== 'cancelled')
            ? record.planTodos
            : undefined;
      if (initialTodos) {
        const todoCallId = `exec_plan_todos_${Date.now()}`;
        this.emitSessionEvent?.(sessionObj, {
          type: 'tool/call',
          seq: this.seqCounter++,
          data: {
            callId: todoCallId,
            name: 'todo_write',
            arguments: { todos: initialTodos },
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
      this.emitStream?.({
        agent: { id: sessionId },
        frame: { type: 'start', attemptId, turn: 1, step: 1 },
      });
    };

    const prevActive = this.activeTurns.get(sessionId);
    const prevTurn = prevActive?.aborted && queuedAhead === 0 ? undefined : this.turnChains.get(sessionId);
    const abortingChain = prevActive?.aborted ? this.turnChains.get(sessionId) : undefined;
    onPromptTurn?.(Boolean(prevTurn));
    if (!prevTurn) {
      startTurn();
    } else {
      this.emitSessionEvent?.(sessionObj, {
        type: 'agent/inbox/spliced',
        seq: this.seqCounter++,
        data: {
          target: 'next-turn',
          inserted: [{ id: queuedEntry.id, content: queuedEntry.content }],
        },
      });
    }

    const runTurn = async () => {
      if (abortingChain) {
        await Promise.race([
          abortingChain.catch(() => {}),
          new Promise<any>((r) => setTimeout(r, 800).unref?.()),
        ]);
      }
      if (prevTurn) {
        dequeueTurn();
        if (queuedEntry.removed) {
          return { turnId, status: 'removed', replyText: '' };
        }
        if (active.aborted) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: abortReason() },
          });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }
        startTurn();
      }
      let releaseModel;
      try {
        if (active.aborted) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: abortReason() },
          });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }
        // Clear any stale post-login replay entry for this session since a fresh turn is now running.
        this.pendingAuthPrompts?.delete?.(sessionId);

        const pendingLogin = this.cursorBrowserLogin;
        if (pendingLogin?.url && pendingLogin.child && pendingLogin.child.exitCode == null && !pendingLogin.child.killed) {
          throw Object.assign(new Error('Authentication required: Cursor browser login in progress'), {
            code: 'auth_required',
          });
        }
        if (
          this.spawnImpl === spawn &&
          this.env?.NODE_ENV !== 'test' &&
          process.env.NODE_ENV !== 'test' &&
          !inspectCursorCredentials({ env: this.env }).hasStaticCredentials
        ) {
          const loggedIn = await this.cursorCliLoggedIn();
          if (loggedIn === false) {
            throw Object.assign(new Error('Authentication required: Cursor is not logged in'), {
              code: 'auth_required',
            });
          }
        }
        const client = this.getAcpClient();
        await client.ensureReady();
        const desiredMode = normalizeCursorMode(record.mode);
        record.mode = desiredMode;
        const needsLoad = !record.acpBacked || !record.acpLoaded || record.acpBootId !== client.bootId;
        if (needsLoad) {
          record.loadingHistory = true;
          try {
            if (record.acpBacked && record.chatId) {
              const loaded = await client.sessionLoad({
                sessionId: record.chatId,
                cwd: effectiveCwd,
                mcpServers: [],
              });
              this.ingestSessionMetadata(loaded, client.bootId);
            } else {
              const created = await client.sessionNew({ cwd: effectiveCwd, mcpServers: [] });
              if (created?.sessionId) {
                record.chatId = created.sessionId;
                record.acpBacked = true;
                this.rawToPublicId.set(record.chatId, sessionId);
              }
              this.ingestSessionMetadata(created, client.bootId);
            }
            record.acpLoaded = true;
            record.acpBootId = client.bootId;
            record.acpSyncedMode = undefined;
          } catch (sessionInitErr) {
            if (isEngineAuthError(sessionInitErr, 'cursor')) throw sessionInitErr;
            if (record.external) throw historyResumeError(sessionInitErr);
            const created = await client.sessionNew({ cwd: effectiveCwd, mcpServers: [] });
            if (created?.sessionId) {
              record.chatId = created.sessionId;
              record.acpBacked = true;
              record.acpLoaded = true;
              record.acpBootId = client.bootId;
              record.acpSyncedMode = created?.modes?.currentModeId
                ? normalizeCursorMode(created.modes.currentModeId)
                : undefined;
              this.rawToPublicId.set(record.chatId, sessionId);
            }
            this.ingestSessionMetadata(created, client.bootId);
          } finally {
            record.loadingHistory = false;
          }
          if (!record.contextMeasured) {
            await this.refreshContext(record);
          }
          if (!this._catalogSynced && this.spawnImpl === spawn) {
            void client
              .request('cursor/list_available_models', {}, 8_000)
              .then((avail) => {
                if (Array.isArray(avail?.models) && avail.models.length > 0) {
                  this.ingestAvailableModels(avail.models);
                  return this.persist();
                }
              })
              .catch(() => {});
          }
        }

        const rawModel = record.model || 'auto';
        const baseModel = stripCursorModelVariant(rawModel) || rawModel;
        if (!record.reasoningEffort) {
          const effort = this.resolveModelDefaultEffort(rawModel);
          if (effort) record.reasoningEffort = effort;
        }
        if (!record.contextOption) {
          const context = this.resolveModelDefaultContext(rawModel);
          if (context) record.contextOption = context;
        }
        if (record.fastMode !== 'on' && record.fastMode !== 'off' && this.modelSupportsFast(rawModel)) {
          record.fastMode = 'off';
        }
        const effectiveEffort = record.reasoningEffort || this.resolveModelDefaultEffort(rawModel);
        const effectiveContext = record.contextOption || this.resolveModelDefaultContext(rawModel);
        const effectiveFast = record.fastMode === 'on' || record.fastMode === 'off' ? record.fastMode : undefined;
        releaseModel = await this.acquireModel(
          client,
          record.chatId,
          baseModel,
          abortController.signal,
          effectiveEffort,
          rawModel,
          effectiveContext,
          effectiveFast,
        );
        const applyError = typeof releaseModel?.applyError === 'string' ? releaseModel.applyError.trim() : '';
        if (!record.reasoningEffort) {
          const effort = this.resolveModelDefaultEffort(baseModel);
          if (effort) record.reasoningEffort = effort;
        }
        if (!record.contextOption) {
          const context = this.resolveModelDefaultContext(baseModel);
          if (context) record.contextOption = context;
        }
        if (record.fastMode !== 'on' && record.fastMode !== 'off' && this.modelSupportsFast(baseModel)) {
          record.fastMode = 'off';
        }
        if (applyError) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'model/apply-failed',
            seq: this.seqCounter++,
            data: { message: applyError, model: baseModel },
          });
        }
        if (active.aborted) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: abortReason() },
          });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }

        const syncTasks: any[] = [];
        const modeHoldKey = `${record.chatId}:${desiredMode}`;
        const needsModeSync =
          record.acpSyncedMode !== desiredMode ||
          this.appliedMode !== modeHoldKey ||
          this.appliedModeBoot !== client.bootId;
        if (needsModeSync) {
          syncTasks.push(
            client
              .sessionSetConfigOption({ sessionId: record.chatId, configId: 'mode', value: desiredMode })
              .catch(() => {}),
            client
              .request('session/set_mode', { sessionId: record.chatId, modeId: desiredMode }, 10_000)
              .catch(() => {}),
          );
          record.acpSyncedMode = desiredMode;
          this.appliedMode = modeHoldKey;
          this.appliedModeBoot = client.bootId;
        }
        if (syncTasks.length > 0) await Promise.all(syncTasks);

        if (active.aborted) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: abortReason() },
          });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }

        const effectivePromptText = queuedEntry.promptText || promptText;
        // The Feishu hint once per session; the how-to is in the gateway's skills (`acp/prompt.ts`).
        const needsFeishuSendHint = !record.feishuSendHinted;
        record.feishuSendHinted = true;
        const acpPromptText = needsFeishuSendHint ? `${effectivePromptText}\n\n${FEISHU_SEND_HINT}` : effectivePromptText;

        const maxPromptRetries = 2;
        const runSessionPromptWithRetry = async (targetPromptText, modeToRestore) => {
          let lastResult;
          for (let attempt = 0; attempt <= maxPromptRetries; attempt += 1) {
            active.acpStreamError = undefined;
            active.acpStreamErrorRetriable = false;
            const isContinuation = attempt > 0 && (active.hadToolCalls || Boolean(active.fullText.trim()));
            const currentPromptText = isContinuation ? '请继续' : targetPromptText;
            try {
              lastResult = await client.sessionPrompt({
                sessionId: record.chatId,
                prompt: [{ type: 'text', text: currentPromptText }],
                signal: abortController.signal,
              });
            } catch (promptErr) {
              const errMsg = String(promptErr?.message ?? promptErr);
              const isRetriableThrow =
                !active.aborted &&
                attempt < maxPromptRetries &&
                /RetriableError|http\/2 stream closed|CANCEL\s*\(0x8\)|ECONNRESET|socket hang up|ACP process \(cursor\) exited/i.test(
                  errMsg,
                );
              if (!isRetriableThrow) throw promptErr;
              active.acpStreamError = errMsg;
              active.acpStreamErrorRetriable = true;
            }
            if (!active.acpStreamError) break;
            if (active.aborted || !active.acpStreamErrorRetriable || attempt >= maxPromptRetries) {
              throw new Error(active.acpStreamError);
            }
            this.log?.warn?.('Cursor ACP turn encountered retriable stream error; retrying automatically', {
              sessionId,
              attempt: attempt + 1,
              error: active.acpStreamError,
            });
            this.emitSessionEvent?.(sessionObj, {
              type: 'assistant/attempt',
              seq: this.seqCounter++,
              data: {
                stream: [
                  {
                    chunk: {
                      type: 'finish',
                      reason: {
                        kind: 'error',
                        failure: { message: active.acpStreamError },
                      },
                    },
                  },
                ],
              },
            });
            await new Promise<any>((r) => setTimeout(r, 400 * (attempt + 1)));
            if (active.aborted) break;
            if (!client.isAlive()) {
              await client.ensureReady();
              const loaded = await client
                .sessionLoad({ sessionId: record.chatId, cwd: effectiveCwd, mcpServers: [] })
                .catch(() => null);
              if (loaded) {
                this.ingestSessionMetadata(loaded, client.bootId);
                record.acpLoaded = true;
                record.acpBootId = client.bootId;
                await Promise.all([
                  client
                    .sessionSetConfigOption({ sessionId: record.chatId, configId: 'mode', value: modeToRestore })
                    .catch(() => {}),
                  client
                    .request('session/set_mode', { sessionId: record.chatId, modeId: modeToRestore }, 10_000)
                    .catch(() => {}),
                ]);
                record.acpSyncedMode = modeToRestore;
                this.appliedMode = `${record.chatId}:${modeToRestore}`;
                this.appliedModeBoot = client.bootId;
              }
            }
          }
          return lastResult;
        };

        let promptResult = await runSessionPromptWithRetry(acpPromptText, desiredMode);

        // If the user selected 「继续修改计划」 with revision notes and `cursor-agent` finished the
        // prompt turn without calling `create_plan` again, automatically continue in Plan mode so
        // the revised plan and updated `.plan.md` are produced immediately.
        let revisionRounds = 0;
        while (!active.aborted && active.revisionPlanRequest && revisionRounds < 3) {
          revisionRounds += 1;
          const rev = active.revisionPlanRequest;
          active.revisionPlanRequest = undefined;
          active.step += 1;
          active.stepText = '';
          active.attemptId = `cursor-attempt-${Date.now()}-${active.step}`;
          this.emitStream?.({
            agent: { id: sessionId },
            frame: { type: 'start', attemptId: active.attemptId, turn: 1, step: active.step },
          });
          const revPrompt = `请根据以下修改意见修订计划「${rev.plan?.name || '执行计划'}」，并重新调用 create_plan 提交更新后的完整计划：\n\n用户修改意见：${rev.feedback}`;
          promptResult = await runSessionPromptWithRetry(revPrompt, desiredMode);
        }
        await waitForModelSessionTitle(record, rawUserText, abortController.signal);

        // Use only post-tool stepText when tool calls occurred so pre-tool thoughts are never re-injected into the final answer,
        // while preserving any user-facing explanations output immediately before `ask_user_question`.
        const preservedParts = Array.isArray(active.preservedSegments)
          ? active.preservedSegments.map((s) => String(s ?? '').trim()).filter(Boolean)
          : [];
        const tailStepText = String(active.hadToolCalls ? active.stepText : active.fullText).trim();
        let finalAnswer = [...preservedParts, ...(tailStepText ? [tailStepText] : [])].join('\n\n').trim();

        // In Plan mode:
        // 1. If the model edited the existing `.plan.md` file directly via file tools, refresh `record.pendingPlan`.
        // 2. If the model wrote a Markdown plan directly in text without calling `cursor/create_plan`, persist it
        //    as a `.plan.md` artifact (or update the existing `.plan.md`).
        // 3. Do NOT output the full plan markdown in the streaming card body — keep the full content in `.plan.md`
        //    and show only a concise plan summary on the card.
        // 4. As long as the session remains in `plan` mode, ALWAYS emit `plan/created` on every turn so the
        //    「开始执行计划」 and 「发送 xxx.plan.md」 buttons remain available across all conversation rounds.
        let replaceCardAnswer = false;
        if (desiredMode === 'plan' && !active.aborted && !chatApprovedPlan) {
          if (!active.planCreated && record.pendingPlan?.filePath && existsSync(record.pendingPlan.filePath)) {
            try {
              const diskMd = await readFile(record.pendingPlan.filePath, 'utf8');
              if (diskMd.trim() && diskMd !== record.pendingPlan.markdown) {
                record.pendingPlan = {
                  ...record.pendingPlan,
                  markdown: diskMd,
                  updatedAt: Date.now(),
                };
                active.planCreated = true;
                active.planUpdated = true;
                active.createdPlan = record.pendingPlan;
              }
            } catch {
              // Ignore file read errors
            }
          }

          const hasHeading = /(?:^|\n)#+\s+\S/.test(finalAnswer);
          const hasList = /(?:^|\n)\s*(?:[-*]|\d+\.)\s+\S/.test(finalAnswer);
          const looksLikeMarkdownPlan =
            !record.pendingPlan &&
            !active.questionAsked &&
            finalAnswer.length >= 30 &&
            (hasHeading || hasList);

          if (!active.planCreated && looksLikeMarkdownPlan) {
            const headingMatch = /(?:^|\n)#+\s+([^\r\n]+)/.exec(finalAnswer);
            const planTitle =
              String(headingMatch?.[1] || record.pendingPlan?.name || record.title || '执行计划')
                .replace(/[*`#]/g, '')
                .trim()
                .slice(0, 48) || '执行计划';
            const todos = Array.isArray(active.planTodos)
              ? active.planTodos
              : Array.isArray(record.pendingPlan?.todos)
                ? record.pendingPlan.todos
                : [];
            await this.handleAcpCreatePlan({
              sessionId: record.chatId,
              toolCallId: `plan_fallback_${Date.now()}`,
              planPayload: {
                name: planTitle,
                overview: '',
                plan: finalAnswer,
                todos,
              },
            });
            if (active.createdPlan) {
              active.createdPlan.synthesizedFromReply = true;
            }
          }

          if (active.createdPlan) {
            const nonDuplicateReply = isPlanMarkdownDuplicate(finalAnswer, active.createdPlan) ? '' : finalAnswer;
            finalAnswer = formatPlanCardSummary(active.createdPlan, {
              updated: Boolean(active.planUpdated),
              modelReply: nonDuplicateReply,
            });
            replaceCardAnswer = true;
          }

          if (record.pendingPlan) {
            this.emitSessionEvent?.(sessionObj, {
              type: 'plan/created',
              seq: this.seqCounter++,
              data: {
                name: record.pendingPlan.name,
                fileName: record.pendingPlan.fileName,
                filePath: record.pendingPlan.filePath,
                planUri: record.pendingPlan.planUri,
              },
            });
          }
        }

        if (finalAnswer) {
          record.events = Array.isArray(record.events) ? record.events : [];
          record.events.push({
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: finalAnswer }] } },
          });
          if (record.events.length > 40) record.events.splice(0, record.events.length - 40);
          this.emitSessionEvent?.(sessionObj, {
            type: 'assistant/message',
            seq: this.seqCounter++,
            data: {
              ...(replaceCardAnswer ? { replace: true } : {}),
              message: { content: [{ type: 'text', text: finalAnswer }] },
            },
          });
        }

        if (typeof this.captureWorkspaceChanges === 'function') {
          const changeSeq = this.seqCounter++;
          const touchedFiles = active.touchedFiles ? [...active.touchedFiles] : [];
          const summary = await this.captureWorkspaceChanges(sessionId, effectiveCwd, changeSeq, {
            touchedFiles,
            hadShellCalls: Boolean(active.hadShellCalls),
            hadWriteOrShellCalls: Boolean(touchedFiles.length > 0 || active.hadShellCalls),
          }).catch(() => undefined);
          if (summary && summary.total > 0) {
            this.emitSessionEvent?.(sessionObj, {
              type: 'workspace/changes',
              seq: changeSeq,
              data: { seq: changeSeq },
            });
          }
        }

        const stopKind = active.aborted || promptResult?.stopReason === 'cancelled' ? 'aborted' : 'completed';
        await this.refreshContext(record);
        this.emitSessionEvent?.(sessionObj, {
          type: 'turn/end',
          seq: this.seqCounter++,
          data: { reason: stopKind === 'aborted' ? abortReason() : { kind: stopKind } },
        });

        // If the user approved the plan on the review card, automatically switch the session from
        // `plan` mode to `agent` mode and run the execution turn on a fresh streaming card.
        if (!active.aborted && stopKind === 'completed' && active.approvedPlan) {
          const approvedPlan = active.approvedPlan;
          active.approvedPlan = undefined;
          record.lastApprovedPlan = approvedPlan;
          if (Array.isArray(approvedPlan.todos) && approvedPlan.todos.length > 0) {
            record.planTodos = approvedPlan.todos;
          }
          record.pendingPlan = undefined;
          record.mode = 'agent';
          record.acpSyncedMode = 'agent';
          this.appliedMode = `${record.chatId}:agent`;
          this.appliedModeBoot = client.bootId;
          record.updatedAt = Date.now();
          await Promise.all([
            client
              .sessionSetConfigOption({ sessionId: record.chatId, configId: 'mode', value: 'agent' })
              .catch(() => {}),
            client
              .request('session/set_mode', { sessionId: record.chatId, modeId: 'agent' }, 10_000)
              .catch(() => {}),
          ]);
          await new Promise<any>((r) => setImmediate(r));
          if (active.aborted) {
            await this.persist();
            return { turnId, status: 'aborted', replyText: finalAnswer };
          }

          const execTurnId = `cursor-turn-${Date.now()}-exec`;
          const execAttemptId = `cursor-attempt-${Date.now()}-1`;
          active.turnId = execTurnId;
          active.step = 1;
          active.attemptId = execAttemptId;
          active.fullText = '';
          active.stepText = '';
          active.hadToolCalls = false;
          active.hadShellCalls = false;
          active.touchedFiles = new Set<any>();
          active.acpStreamError = undefined;
          active.acpStreamErrorRetriable = false;
          active.planCreated = false;
          active.createdPlan = undefined;

          void this.beginWorkspaceTurn?.(sessionId, effectiveCwd);
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/start',
            seq: this.seqCounter++,
            data: { turnId: execTurnId, engine: 'cursor' },
          });
          if (Array.isArray(approvedPlan.todos) && approvedPlan.todos.length > 0) {
            const todoCallId = `exec_plan_todos_${Date.now()}`;
            this.emitSessionEvent?.(sessionObj, {
              type: 'tool/call',
              seq: this.seqCounter++,
              data: {
                callId: todoCallId,
                name: 'todo_write',
                arguments: { todos: approvedPlan.todos },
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
          await new Promise<any>((r) => setImmediate(r));
          this.emitStream?.({
            agent: { id: sessionId },
            frame: { type: 'start', attemptId: execAttemptId, turn: 1, step: 1 },
          });

          const execPromptText = buildPlanExecutionPrompt(approvedPlan);
          const execResult = await runSessionPromptWithRetry(execPromptText, 'agent');

          const execFinalAnswer = (active.hadToolCalls ? active.stepText : active.fullText).trim();
          if (execFinalAnswer) {
            record.events = Array.isArray(record.events) ? record.events : [];
            record.events.push({
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: execFinalAnswer }] } },
            });
            if (record.events.length > 40) record.events.splice(0, record.events.length - 40);
            this.emitSessionEvent?.(sessionObj, {
              type: 'assistant/message',
              seq: this.seqCounter++,
              data: { message: { content: [{ type: 'text', text: execFinalAnswer }] } },
            });
          }

          if (typeof this.captureWorkspaceChanges === 'function') {
            const changeSeq = this.seqCounter++;
            const touchedFiles = active.touchedFiles ? [...active.touchedFiles] : [];
            const summary = await this.captureWorkspaceChanges(sessionId, effectiveCwd, changeSeq, {
              touchedFiles,
              hadShellCalls: Boolean(active.hadShellCalls),
              hadWriteOrShellCalls: Boolean(touchedFiles.length > 0 || active.hadShellCalls),
            }).catch(() => undefined);
            if (summary && summary.total > 0) {
              this.emitSessionEvent?.(sessionObj, {
                type: 'workspace/changes',
                seq: changeSeq,
                data: { seq: changeSeq },
              });
            }
          }

          const execStopKind = active.aborted || execResult?.stopReason === 'cancelled' ? 'aborted' : 'completed';
          await this.refreshContext(record);
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: execStopKind === 'aborted' ? abortReason() : { kind: execStopKind } },
          });
          await this.persist();
          return {
            turnId: execTurnId,
            status: execStopKind,
            replyText: execFinalAnswer || finalAnswer,
            executedPlan: approvedPlan,
          };
        }

        await this.persist();
        return { turnId, status: stopKind, replyText: finalAnswer };
      } catch (error) {
        const rawMessage = String(error?.message ?? error);
        const stopKind = active.aborted ? 'aborted' : 'error';
        let message = rawMessage;
        if (stopKind === 'error') {
          if (isEngineAuthError(error, 'cursor')) {
            this.cursorAuthCache = { at: Date.now(), loggedIn: false };
            record.acpLoaded = false;
            this.resetUnauthenticatedAcp?.();
            message = await this.cursorLoginNotice(
              { sessionId, prompt: rawUserText, images },
              rawMessage,
            );
          } else {
            message = formatEngineError(error, { engine: 'cursor', model: record.model });
          }
        }
        await this.refreshContext(record);
        if (!active.aborted || this.activeTurns.get(sessionId) === active) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: {
              reason:
                stopKind === 'aborted'
                  ? abortReason()
                  : {
                      kind: 'error',
                      error: { message },
                    },
            },
          });
        }
        await this.persist();
        return { turnId, status: stopKind === 'aborted' ? 'aborted' : 'failed', error: message };
      } finally {
        abortController.abort();
        releaseModel?.();
        if (this.activeTurns.get(sessionId) === active) {
          this.activeTurns.delete(sessionId);
        }
      }
    };

    const chained = (prevTurn ?? Promise.resolve()).catch(() => {}).then(runTurn);
    const tracked = chained.finally(() => {
      if (this.turnChains.get(sessionId) === tracked) {
        this.turnChains.delete(sessionId);
      }
    });
    this.turnChains.set(sessionId, tracked);
    return { accepted: true, turnId, done: tracked };
  },

  /**
   * Compact a Cursor session's context using Cursor's native `summarizeAction` over ACP.
   *
   * @param {string} sessionId
   * @param {AbortSignal} [signal]
   */
  async compactSession(this: any, sessionId, signal) {
    if (!sessionId) return null;
    if (this.activeTurns.has(sessionId) || (this.queuedTurns.get(sessionId)?.size ?? 0) > 0) {
      throw Object.assign(new Error('当前有回复正在生成，等它完成后再压缩。'), { code: 'busy' });
    }
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return null;

    if (this.spawnImpl === spawn && record.acpBacked && record.chatId && this.binPath()) {
      const client = this.getAcpClient();
      await client.ensureReady();
      const effectiveCwd =
        record.cwd || resolveDefaultWorkspacePath({ configured: this.getConfig()?.defaultWorkspace, env: this.env });
      const needsLoad = !record.acpLoaded || record.acpBootId !== client.bootId;
      if (needsLoad) {
        record.loadingHistory = true;
        try {
          const loaded = await client.sessionLoad({
            sessionId: record.chatId,
            cwd: effectiveCwd,
            mcpServers: [],
          });
          this.ingestSessionMetadata(loaded, client.bootId);
          record.acpLoaded = true;
          record.acpBootId = client.bootId;
        } catch {
          return null;
        } finally {
          record.loadingHistory = false;
        }
      }

      const res = await client.request(
        'cursor/summarize_session',
        { sessionId: record.chatId },
        180_000,
        signal,
      );
      if (!res?.compacted) {
        return null;
      }

      await this.refreshContext(record);
      const beforeTokens = Number(res.beforeTokens || record.contextUsedTokens || 4096);
      const afterTokens = Number(res.afterTokens || record.contextUsedTokens || Math.floor(beforeTokens * 0.35));
      if (afterTokens > 0) {
        record.contextUsedTokens = afterTokens;
      }
      const foldedCount = Math.max(
        1,
        Number(res.turnsCount) || (Array.isArray(record.events) ? record.events.length : 1),
      );
      const shadowedTokenCount = Math.max(512, beforeTokens > afterTokens ? beforeTokens - afterTokens : Math.floor(beforeTokens * 0.5));
      record.events = [];
      record.compactedAt = Date.now();
      await this.persist();
      return {
        shadowedSeqs: Array.from({ length: foldedCount }, (_, i) => i + 1),
        shadowedTokenCount,
      };
    }

    // Offline / mock fallback for synthetic test sessions
    const hasHistory =
      (Array.isArray(record.events) && record.events.length > 0) ||
      Number(record.contextUsedTokens) > 0 ||
      Number(record.messageCount) > 0;
    if (!hasHistory && record.compactedAt) {
      return null;
    }
    const previousTokens = Number(record.contextUsedTokens || 4096);
    const foldedCount = Math.max(1, Array.isArray(record.events) ? record.events.length : 1);
    record.events = [];
    record.contextUsedTokens = Math.floor(previousTokens * 0.35);
    record.compactedAt = Date.now();
    await this.persist();
    return {
      shadowedSeqs: Array.from({ length: foldedCount }, (_, i) => i + 1),
      shadowedTokenCount: Math.max(512, previousTokens - record.contextUsedTokens),
    };
  },

  /**
   * Rewind a Cursor session back by `steps` turns (or to `targetTurnIndex`), optionally restoring
   * workspace files via Cursor's native `fileStatesV2` checkpoints.
   *
   * @param {string} sessionId
   * @param {{ steps?: number, targetTurnIndex?: number, restoreFiles?: boolean }} [options]
   */
  async rewindSession(this: any, sessionId, { steps = 1, targetTurnIndex, restoreFiles = true }: any = {}) {
    if (!sessionId) return { rewound: false };
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return { rewound: false };

    if (this.activeTurns.has(sessionId)) {
      this.abort(sessionId);
    }
    const inFlight = this.turnChains.get(sessionId);
    if (inFlight) {
      await Promise.race([
        inFlight.catch(() => {}),
        new Promise<any>((r) => setTimeout(r, 3_000).unref?.()),
      ]);
    }

    const stepsCount = Math.max(1, Number(steps) || 1);

    // Trim in-memory event log from the corresponding user/message boundary
    if (Array.isArray(record.events) && record.events.length > 0) {
      const userIndices: any[] = [];
      for (let i = 0; i < record.events.length; i += 1) {
        if (record.events[i]?.type === 'user/message') userIndices.push(i);
      }
      if (userIndices.length > 0) {
        const cutTurnIdx =
          typeof targetTurnIndex === 'number' && targetTurnIndex >= 0 && targetTurnIndex < userIndices.length
            ? targetTurnIndex
            : Math.max(0, userIndices.length - stepsCount);
        record.events.splice(userIndices[cutTurnIdx]);
      }
    }
    record.messageCount = Math.max(0, (Number(record.messageCount) || 0) - stepsCount);

    let nativeRes = null;
    if (this.spawnImpl === spawn && record.acpBacked && record.chatId && this.binPath()) {
      try {
        const client = this.getAcpClient();
        await client.ensureReady();
        const effectiveCwd =
          record.cwd || resolveDefaultWorkspacePath({ configured: this.getConfig()?.defaultWorkspace, env: this.env });
        const needsLoad = !record.acpLoaded || record.acpBootId !== client.bootId;
        if (needsLoad) {
          record.loadingHistory = true;
          try {
            const loaded = await client.sessionLoad({
              sessionId: record.chatId,
              cwd: effectiveCwd,
              mcpServers: [],
            });
            this.ingestSessionMetadata(loaded, client.bootId);
            record.acpLoaded = true;
            record.acpBootId = client.bootId;
          } finally {
            record.loadingHistory = false;
          }
        }
        nativeRes = await client.request(
          'cursor/rewind_session',
          {
            sessionId: record.chatId,
            steps: stepsCount,
            ...(typeof targetTurnIndex === 'number' ? { targetTurnIndex } : {}),
            restoreFiles,
          },
          30_000,
        );
        if (typeof nativeRes?.afterTokens === 'number' && nativeRes.afterTokens >= 0) {
          record.contextUsedTokens = nativeRes.afterTokens;
        }
        await this.refreshContext(record);
      } catch (error) {
        this.log?.warn?.('Cursor ACP rewind_session failed', {
          sessionId,
          error: String(error?.message ?? error),
        });
      }
    }

    await this.persist();
    return {
      rewound: true,
      sessionId,
      restoredFiles: Number(nativeRes?.restoredFiles ?? 0),
    };
  },
};
