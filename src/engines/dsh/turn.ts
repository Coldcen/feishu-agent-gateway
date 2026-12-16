/**
 * DeepSeek Harness Turn Execution (`prompt`), Compaction, Rewind & Queue Management (`src/engines/dsh/turn.ts`).
 *
 * @module src/engines/dsh/turn
 */

import { FEISHU_SEND_HINT } from '../acp/prompt.js';
import { AcpSessionEngine } from '../acp/session-engine.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeModelSessionTitle, waitForModelSessionTitle } from '../../shared/session-title.js';
import { resolveDefaultWorkspacePath } from '../../shared/store.js';
import { formatEngineError, historyResumeError } from '../diagnostics.js';
import { resolveDshProjectMcpServers } from './patch.js';
import { probeDshAgent } from './probe.js';

export const dshTurnMethods = {
  async prompt(this: any, request: any = {}, signal?: AbortSignal, onPromptTurn?: (queued?: boolean) => void) {
    if (this.hasNativeHost()) {
      onPromptTurn?.();
      return signal ? this.controller.prompt(request, signal) : this.controller.prompt(request);
    }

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
    const def = this.defaultModel();
    let record = this.sessions.get(sessionId);
    const effectiveCwd =
      cwd ||
      record?.cwd ||
      resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env });

    if (!record) {
      record = {
        sessionId,
        acpBacked: true,
        cwd: effectiveCwd,
        provider: def.provider,
        model: def.model,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messageCount: 0,
        archived: false,
        contextUsedTokens: 0,
        contextSize: 128_000,
        events: [],
      };
      this.sessions.set(sessionId, record);
    }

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
          imageHints.push(`[附加图片: ${img.path}（如需查看图片画面内容，请调用 read_image 工具传入 path="${img.path}"）]`);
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
            imageHints.push(`[附加图片: ${filePath}（如需查看图片画面内容，请调用 read_image 工具传入 path="${filePath}"）]`);
          } catch {
            // Ignore temp image write errors
          }
        }
      }
    }
    record._stoppedUntilNextUserPrompt = false;
    record._suppressAutoWakeTurn = false;

    const promptText = [String(text ?? '').trim(), ...imageHints].filter(Boolean).join('\n\n') || '请继续';

    if (this.readDesktopAuthCookie() && !sessionId.startsWith('dsh-')) {
      const desktopSid = record.desktopSessionId || sessionId;
      record._pendingDesktopPrompt = true;
      try {
        // Release any `session.lock` held by our local ACP subprocess BEFORE asking Desktop Host to
        // open/prompt the same session, preventing `session/writer-held` lock contention.
        if (record.acpInitialized) {
          await this.releaseAcpSessionLock?.(sessionId);
        }
        if (!this.desktopMuxConnected) this.startDesktopMux();
        await this.followDesktopSession(desktopSid, { cwd: effectiveCwd });
        if (record._stoppedUntilNextUserPrompt) {
          return { accepted: true, status: 'aborted' };
        }
        const rpcContent: any[] = [];
        if (promptText) rpcContent.push({ type: 'text', text: promptText });
        for (const img of Array.isArray(images) ? images : []) {
          if (typeof img?.data === 'string' && img.data) {
            rpcContent.push({
              type: 'image',
              data: img.data,
              mediaType: img.mediaType || 'image/png',
            });
          }
        }
        onPromptTurn?.();
        onPromptTurn = undefined;
        let res;
        try {
          res = await this.callDesktopRpc(
            'session/prompt',
            {
              request: {
                sessionId: desktopSid,
                requestId: request.requestId || randomUUID(),
                mode: request.mode === 'steer' ? 'steer' : 'queue',
                content: rpcContent.length > 0 ? rpcContent : [{ type: 'text', text: '请继续' }],
              },
            },
            15_000,
          );
        } catch (promptErr: any) {
          const errStr = String(promptErr?.code ?? promptErr?.message ?? '');
          const isImageUnsupported =
            rpcContent.some((b) => b.type === 'image') &&
            /attachment-invalid|does not (?:declare|support) image|image.*not supported|IMAGE_UNSUPPORTED/i.test(
              errStr,
            );
          if (!isImageUnsupported) throw promptErr;
          // Current model does not support native image blocks: degrade gracefully to text + local path hint
          res = await this.callDesktopRpc(
            'session/prompt',
            {
              request: {
                sessionId: desktopSid,
                requestId: request.requestId || randomUUID(),
                mode: request.mode === 'steer' ? 'steer' : 'queue',
                content: [
                  {
                    type: 'text',
                    text: `${promptText}\n\n（注：当前所选模型未声明原生图片多模态输入，无法直接接收图片字节流；如需看图可使用 /model 切换支持视觉的模型。）`,
                  },
                ],
              },
            },
            15_000,
          );
        }
        record.desktopBacked = true;
        record.desktopSessionId = desktopSid;
        if (record._stoppedUntilNextUserPrompt) {
          void this.stopDesktopSessionActivity(desktopSid, record, []).catch(() => {});
          return res ?? { accepted: true };
        }
        record.events = Array.isArray(record.events) ? record.events : [];
        record.events.push({
          type: 'user/message',
          data: { content: [{ type: 'text', text: promptText }] },
        });
        if (record.events.length > 40) record.events.splice(0, record.events.length - 40);
        await this.persist();
        return res ?? { accepted: true };
      } catch (error) {
        this.log?.debug?.('DSH Desktop RPC session/prompt failed, falling back to ACP', {
          sessionId,
          error: String(error?.message ?? error),
        });
      } finally {
        record._pendingDesktopPrompt = false;
      }
    }

    const displayText = String(text ?? '').trim() || promptText;
    const content = [{ type: 'text', text: displayText }];
    if (request.autoSteer === true) {
      const admitted = await this.admitAutoSteer(sessionId, record, { id: request.requestId, text: displayText, content, promptText });
      if (admitted) return admitted;
    }

    const turnId = `dsh-turn-${Date.now()}`;
    const attemptId = `dsh-attempt-${Date.now()}-1`;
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
    };
    const queuedEntry: any = {
      id: request.requestId || turnId,
      turnId,
      text: displayText,
      content,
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
    const dequeueTurn = () => {
      const q = this.queuedTurns.get(sessionId);
      if (!q) return;
      q.delete(queuedEntry);
      if (q.size === 0) this.queuedTurns.delete(sessionId);
    };

    const sessionObj = { id: sessionId, cwd: effectiveCwd };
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
        data: { turnId, engine: 'dsh' },
      });
      this.emitStream?.({
        agent: { id: sessionId },
        frame: { type: 'start', attemptId, turn: 1, step: 1 },
      });
    };

    const prevActive = this.activeTurns.get(sessionId);
    const prevTurn = prevActive?.aborted ? undefined : this.turnChains.get(sessionId);
    const abortingChain = prevActive?.aborted ? this.turnChains.get(sessionId) : undefined;
    onPromptTurn?.(Boolean(prevTurn));
    if (!prevTurn) {
      startTurn();
    } else {
      if (!this.queuedTurns.has(sessionId)) this.queuedTurns.set(sessionId, new Set<any>());
      this.queuedTurns.get(sessionId).add(queuedEntry);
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
          new Promise<any>((r) => setTimeout(r, 800)),
        ]);
      }
      if (prevTurn) {
        if (queuedEntry.steering) await queuedEntry.steering;
        dequeueTurn();
        if (queuedEntry.removed || queuedEntry.steerStatus) {
          return { turnId, status: queuedEntry.steerStatus ?? 'removed', replyText: '' };
        }
        if (active.aborted) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: { kind: 'aborted' } },
          });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }
        startTurn();
      }
      try {
        if (active.aborted) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: { kind: 'aborted' } },
          });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }
        this.clearAcpIdleTimer?.(sessionId);
        const client = this.getAcpClient();
        await client.ensureReady();
        if (active.aborted) {
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: { kind: 'aborted' } },
          });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }
        const projectMcp = resolveDshProjectMcpServers(effectiveCwd, this.env);
        const needsInit = !record.acpInitialized || record.acpBootId !== client.bootId;
        if (needsInit) {
          record.loadingHistory = true;
          try {
            const strippedSid = String(record.acpSessionId || sessionId).replace(/^session-/, '');
            const candidateIds = [
              ...new Set(
                [record.acpSessionId, sessionId, strippedSid, `session-${strippedSid}`].filter(
                  (cid) => Boolean(cid) && !String(cid).startsWith('dsh-'),
                ),
              ),
            ];
            let resumed = null;
            let resumedId = '';
            const resumeErrors: string[] = [];
            for (const cid of candidateIds) {
              if (active.aborted) break;
              try {
                try {
                  resumed = await client.sessionResume({
                    sessionId: cid,
                    cwd: effectiveCwd,
                    mcpServers: projectMcp,
                    signal: abortController.signal,
                  });
                } catch (mcpResumeErr: any) {
                  if (projectMcp.length > 0 && !active.aborted) {
                    resumed = await client.sessionResume({
                      sessionId: cid,
                      cwd: effectiveCwd,
                      mcpServers: [],
                      signal: abortController.signal,
                    });
                  } else {
                    throw mcpResumeErr;
                  }
                }
                resumedId = cid;
                break;
              } catch (cidErr: any) {
                resumeErrors.push(String(cidErr?.message ?? cidErr ?? ''));
              }
            }
            if (active.aborted) throw new Error('aborted during session/resume');
            if (!resumed) {
              const joinedErr = resumeErrors.join(' | ');
              const isWriteLockHeld =
                candidateIds.length > 0 &&
                /already owned|already active|writer[-_ ]?held|EAGAIN|EWOULDBLOCK|session\.lock/i.test(joinedErr);
              if (isWriteLockHeld) {
                const lockErr: any = new Error(
                  '当前 DSH 会话正被另一个 DeepSeek Harness 进程（如桌面客户端）占用写锁；请先关闭桌面端中的该会话窗口，或发送 /new 开启新对话（已保护原有历史记忆不被清空）。',
                );
                lockErr.code = 'session/writer-held';
                throw lockErr;
              }
              throw new Error(joinedErr || 'resume failed');
            }
            this.ingestConfigOptions(resumed?.configOptions);
            record.acpSessionId = resumedId;
            record.acpInitialized = true;
            record.acpBootId = client.bootId;
          } catch (resumeErr: any) {
            if (active.aborted || resumeErr?.code === 'session/writer-held') throw resumeErr;
            if (record.external || record.desktopBacked) throw historyResumeError(resumeErr);
            let created;
            try {
              created = await client.sessionNew({
                cwd: effectiveCwd,
                mcpServers: projectMcp,
                signal: abortController.signal,
              });
            } catch (mcpNewErr) {
              if (projectMcp.length > 0 && !active.aborted) {
                created = await client.sessionNew({
                  cwd: effectiveCwd,
                  mcpServers: [],
                  signal: abortController.signal,
                });
              } else {
                throw mcpNewErr;
              }
            }
            this.ingestConfigOptions(created?.configOptions);
            record.acpSessionId = created?.sessionId || sessionId;
            record.acpInitialized = true;
            record.acpBootId = client.bootId;
            if (created?.sessionId && !String(created.sessionId).startsWith('dsh-')) {
              this.hostCtx?.get?.('workspaceRegistry')?.attachSession?.(
                record.workspaceId || effectiveCwd,
                created.sessionId,
              );
            }
          } finally {
            record.loadingHistory = false;
          }
          client.dshSetPermission?.({
            sessionId: record.acpSessionId || sessionId,
            sandboxMode: this.effectivePermissionMode?.() ?? 'danger-full-access',
          });
          if (!active.aborted && typeof record.pendingPlanMode === 'boolean') {
            const wantPlan = record.pendingPlanMode;
            delete record.pendingPlanMode;
            await client
              .dshPlan?.({ sessionId: record.acpSessionId || sessionId, op: 'set', active: wantPlan })
              .catch(() => {});
          }
          if (!active.aborted && record.provider && record.model) {
            const matched = this.discoveredModels.find(
              (m) => m.provider === record.provider && m.model === record.model,
            );
            const configVal = matched?.rawValue || JSON.stringify([record.provider, record.model]);
            await client
              .sessionSetConfigOption({
                sessionId: record.acpSessionId || sessionId,
                configId: 'model',
                value: configVal,
                signal: abortController.signal,
              })
              .catch((modelErr: any) => {
                if (active.aborted) return;
                this.emitSessionEvent?.(sessionObj, {
                  type: 'model/apply-failed',
                  seq: this.seqCounter++,
                  data: { message: String(modelErr?.message ?? modelErr), model: record.model },
                });
              });
          }
          if (!record.reasoningEffort) {
            const effort = this.resolveModelDefaultEffort(record.provider, record.model);
            if (effort) record.reasoningEffort = effort;
          }
          if (!active.aborted && record.reasoningEffort) {
            await client
              .sessionSetConfigOption({
                sessionId: record.acpSessionId || sessionId,
                configId: 'reasoning_effort',
                value: record.reasoningEffort,
                signal: abortController.signal,
              })
              .catch(() => {});
          }
        }

        if (active.aborted) {
          if (record.acpSessionId && client.isAlive()) {
            void client.dshStop({ sessionId: record.acpSessionId }).catch(() => {});
            void client.sessionCancel({ sessionId: record.acpSessionId });
          }
          this.emitSessionEvent?.(sessionObj, {
            type: 'turn/end',
            seq: this.seqCounter++,
            data: { reason: { kind: 'aborted' } },
          });
          await this.persist();
          return { turnId, status: 'aborted', replyText: '' };
        }

        const effectivePromptText = queuedEntry.promptText || promptText;
        // The Feishu hint once per session; the how-to is in the gateway's skills (`acp/prompt.ts`).
        const needsFeishuSendHint = !record.feishuSendHinted;
        record.feishuSendHinted = true;
        const acpPromptText = needsFeishuSendHint ? `${effectivePromptText}\n\n${FEISHU_SEND_HINT}` : effectivePromptText;

        const targetSessionId = record.acpSessionId || sessionId;
        active.acpSessionId = targetSessionId;
        client.dshClearStop?.({ sessionId: targetSessionId });
        const acpPromptBlocks: any[] = [{ type: 'text', text: acpPromptText }];
        if (client.agentCapabilities?.promptCapabilities?.image === true && Array.isArray(images)) {
          for (const img of images) {
            if (typeof img?.data === 'string' && img.data) {
              acpPromptBlocks.push({
                type: 'image',
                data: img.data,
                mimeType: img.mediaType || 'image/png',
              });
            }
          }
        }
        let promptResult;
        active.promptInFlight = true;
        try {
          promptResult = await client.sessionPrompt({
            sessionId: targetSessionId,
            prompt: acpPromptBlocks,
            signal: abortController.signal,
          });
        } catch (acpPromptErr: any) {
          const isImgReject =
            acpPromptBlocks.length > 1 &&
            /does not (?:declare|support) image|image.*not (?:advertised|supported)|image mimeType|image data|multimodal|vision/i.test(
              String(acpPromptErr?.message ?? acpPromptErr ?? ''),
            );
          if (!isImgReject || active.aborted) throw acpPromptErr;
          promptResult = await client.sessionPrompt({
            sessionId: targetSessionId,
            prompt: [{ type: 'text', text: acpPromptText }],
            signal: abortController.signal,
          });
        }
        active.promptInFlight = false;
        await waitForModelSessionTitle(record, text, abortController.signal);

        const preservedParts = Array.isArray(active.preservedSegments)
          ? active.preservedSegments.map((s) => String(s ?? '').trim()).filter(Boolean)
          : [];
        const tailStepText = String(active.hadToolCalls ? active.stepText : active.fullText).trim();
        const finalAnswer = [...preservedParts, ...(tailStepText ? [tailStepText] : [])].join('\n\n').trim();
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
            data: { message: { content: [{ type: 'text', text: finalAnswer }] } },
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
        this.emitSessionEvent?.(sessionObj, {
          type: 'turn/end',
          seq: this.seqCounter++,
          data: { reason: { kind: stopKind } },
        });
        await this.persist();
        return { turnId, status: stopKind, replyText: finalAnswer };
      } catch (error) {
        active.promptInFlight = false;
        const stopKind = active.aborted ? 'aborted' : 'error';
        const message =
          stopKind === 'error'
            ? formatEngineError(error, { engine: 'dsh', model: record.model })
            : String(error?.message ?? error);
        this.emitSessionEvent?.(sessionObj, {
          type: 'turn/end',
          seq: this.seqCounter++,
          data: {
            reason:
              stopKind === 'aborted'
                ? { kind: 'aborted' }
                : {
                    kind: 'error',
                    error: { message },
                  },
          },
        });
        await this.persist();
        return { turnId, status: stopKind === 'aborted' ? 'aborted' : 'failed', error: message };
      } finally {
        abortController.abort();
        if (this.activeTurns.get(sessionId) === active) {
          this.activeTurns.delete(sessionId);
        }
        if ((this.queuedTurns.get(sessionId)?.size ?? 0) === 0) {
          this.scheduleAcpIdleRelease?.(sessionId);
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

  async stopDesktopSessionActivity(
    this: any,
    desktopSid: string,
    record: any,
    prevQueuedDesktop: any[] = [],
  ): Promise<{ attached: boolean; pausedGoal: boolean; killedJobs: number; interruptedSubagents: number }> {
    const stripped = String(desktopSid).replace(/^session-/, '');
    const candidates = [...new Set([desktopSid, `session-${stripped}`, stripped].filter(Boolean))];
    const isNotFoundErr = (err: any) =>
      /not[-_ ]?found|not attached|lookup-not-found/i.test(String(err?.code ?? err?.message ?? ''));

    let resolvedSid = desktopSid;
    let attached = false;
    let pausedGoal = false;
    let killedJobs = 0;
    let interruptedSubagents = 0;

    // 1. Pause active Goal so `goal-round-driver` cannot start a follow-up goal round
    for (const cid of candidates) {
      try {
        const curGoal = await this.callDesktopRpc('goals/get', { agentId: cid }, 3_000);
        resolvedSid = cid;
        attached = true;
        if (curGoal && curGoal.phase === 'active') {
          const paused = await this.callDesktopRpc(
            'goals/pause',
            { agentId: cid, ref: { id: curGoal.id, revision: curGoal.revision } },
            4_000,
          ).catch(() => null);
          if (paused) {
            pausedGoal = true;
            if (record) {
              record.desktopGoal = { goal: paused, roundsStarted: paused.roundsStarted ?? curGoal.roundsStarted ?? 0 };
            }
            this.emitSessionEvent?.(
              { id: record?.sessionId || cid, cwd: record?.cwd || process.cwd() },
              {
                type: 'goal/change',
                seq: this.seqCounter++,
                data: { goal: paused, roundsStarted: paused.roundsStarted ?? curGoal.roundsStarted ?? 0 },
              },
            );
          }
        }
        break;
      } catch (err) {
        if (!isNotFoundErr(err)) break;
      }
    }

    // 2. Read projections to drain `inbox['next-turn']` and inspect `subagentCatalog`
    let projValues: any = null;
    for (const cid of [resolvedSid, ...candidates.filter((c) => c !== resolvedSid)]) {
      try {
        const proj = await this.callDesktopRpc('session/projections', { request: { sessionId: cid } }, 3_000);
        if (proj?.values) {
          resolvedSid = cid;
          projValues = proj.values;
        }
        break;
      } catch (err) {
        if (!isNotFoundErr(err)) break;
      }
    }

    const queuedIds = new Set<string>();
    for (const item of prevQueuedDesktop) {
      if (item?.id) queuedIds.add(String(item.id));
    }
    for (const item of projValues?.inbox?.['next-turn'] ?? []) {
      if (item?.id) queuedIds.add(String(item.id));
    }
    if (queuedIds.size > 0) {
      await Promise.all(
        [...queuedIds].map((itemId) =>
          this.callDesktopRpc(
            'session/updateQueue',
            { request: { sessionId: resolvedSid, itemId, action: { kind: 'remove' } } },
            3_000,
          ).catch(() => {}),
        ),
      );
    }

    // 3. Cancel active main turn
    for (const cid of [resolvedSid, ...candidates.filter((c) => c !== resolvedSid)]) {
      try {
        await this.callDesktopRpc('session/cancel', { request: { sessionId: cid } }, 4_000);
        resolvedSid = cid;
        attached = true;
        break;
      } catch (err) {
        if (!isNotFoundErr(err)) break;
      }
    }

    // 4. Kill running/stopping background jobs so they stop working and do not wake the session later
    const jobRes = await this.callDesktopRpc('job/list', { request: { sessionId: resolvedSid } }, 3_000).catch(
      () => null,
    );
    const runningJobs = Array.isArray(jobRes?.jobs)
      ? jobRes.jobs.filter(
          (j: any) =>
            j?.id &&
            (!j.owner || j.owner === resolvedSid) &&
            (j.status === 'running' || j.status === 'stopping'),
        )
      : [];
    if (runningJobs.length > 0) {
      killedJobs = runningJobs.length;
      await Promise.all(
        runningJobs.map((j: any) =>
          this.callDesktopRpc('job/kill', { request: { sessionId: resolvedSid, jobId: j.id } }, 3_000).catch(() => {}),
        ),
      );
    }

    // 5. Interrupt running subagents
    const subCatalog = Array.isArray(projValues?.subagentCatalog)
      ? projValues.subagentCatalog
      : Array.isArray(record?.desktopSubagentCatalog)
        ? record.desktopSubagentCatalog
        : [];
    const runningChildren = subCatalog.filter((c: any) => c?.id && c.activity === 'running');
    if (runningChildren.length > 0) {
      interruptedSubagents = runningChildren.length;
      await Promise.all(
        runningChildren.flatMap((c: any) => [
          this.callDesktopRpc(
            'subagents/interruptByParent',
            { childSessionId: c.id, parentSessionId: resolvedSid, mode: 'continuable' },
            3_000,
          ).catch(() => {}),
          this.callDesktopRpc('session/cancel', { request: { sessionId: c.id } }, 3_000).catch(() => {}),
        ]),
      );
    }

    // 6. Sweep any settlement wakeup notices pushed into `next-turn` right as killed jobs/subagents settle
    if (killedJobs > 0 || interruptedSubagents > 0) {
      const sweepTimer = setTimeout(() => {
        if (record && !record._stoppedUntilNextUserPrompt) return;
        void (async () => {
          const afterProj = await this.callDesktopRpc(
            'session/projections',
            { request: { sessionId: resolvedSid } },
            2_500,
          ).catch(() => null);
          const lateItems = Array.isArray(afterProj?.values?.inbox?.['next-turn'])
            ? afterProj.values.inbox['next-turn']
            : [];
          for (const item of lateItems) {
            if (item?.id && item?.source?.kind !== 'user') {
              await this.callDesktopRpc(
                'session/updateQueue',
                { request: { sessionId: resolvedSid, itemId: item.id, action: { kind: 'remove' } } },
                2_500,
              ).catch(() => {});
            }
          }
          if (record && !record._stoppedUntilNextUserPrompt) return;
          await this.callDesktopRpc('session/cancel', { request: { sessionId: resolvedSid } }, 2_500).catch(() => {});
        })();
      }, 250);
      sweepTimer.unref?.();
    }

    return { attached, pausedGoal, killedJobs, interruptedSubagents };
  },

  abort(this: any, sessionId) {
    if (this.hasNativeHost()) {
      try {
        const goals = this.hostCtx?.get?.('goals');
        const pauseForAgent = (agent: any) => {
          if (!agent || !goals?.get) return;
          const curGoal = goals.get(agent);
          if (curGoal && curGoal.phase === 'active') {
            if (typeof goals.pause === 'function') {
              goals.pause(agent, { id: curGoal.id, revision: curGoal.revision });
            } else if (typeof goals.disarm === 'function') {
              goals.disarm(agent);
            }
          }
        };
        const syncAgent = this.hostCtx?.get?.('agents')?.get?.(sessionId);
        if (syncAgent) {
          pauseForAgent(syncAgent);
        } else if (typeof this.controller?.resolveAgent === 'function') {
          void Promise.resolve(this.controller.resolveAgent(sessionId))
            .then((res) => pauseForAgent(res?.agent ?? res))
            .catch(() => {});
        }
        if (typeof this.hostCtx?.parallel === 'function') {
          void Promise.resolve(this.hostCtx.parallel('workspace/session-stop', { sessionId })).catch(() => {});
        } else if (
          typeof this.controller?.projections === 'function' &&
          typeof this.controller?.updateQueue === 'function'
        ) {
          void Promise.resolve(this.controller.projections({ sessionId }))
            .then(async (snap) => {
              const items = snap?.values?.inbox?.['next-turn'];
              if (Array.isArray(items)) {
                for (const item of items) {
                  if (item?.id) {
                    await Promise.resolve(
                      this.controller.updateQueue({ sessionId, itemId: item.id, action: { kind: 'remove' } }),
                    ).catch(() => {});
                  }
                }
              }
            })
            .catch(() => {});
        }
      } catch {
        // Best-effort goal/queue/background cleanup before controller.cancel
      }
      return this.controller.cancel?.({ sessionId });
    }

    const active = this.activeTurns.get(sessionId);
    const queued = this.queuedTurns.get(sessionId);
    const record = this.sessions.get(sessionId);
    const hadDesktopHitl = Boolean(this.cancelDesktopHitl?.(sessionId));
    const cancelledSteer = this.cancelPendingSteers(sessionId);
    const hadLocalTurn = Boolean(active || (queued && queued.size > 0) || cancelledSteer || hadDesktopHitl || record?._pendingDesktopPrompt);

    if (record) {
      record._stoppedUntilNextUserPrompt = true;
    }

    if (active) {
      active.aborted = true;
      active.abortController?.abort();
    }
    if (queued) {
      for (const item of queued) item.abort();
      queued.clear();
      this.queuedTurns.delete(sessionId);
    }

    const prevQueuedDesktop = Array.isArray(record?.desktopInboxNextTurn) ? [...record.desktopInboxNextTurn] : [];
    if (record) record.desktopInboxNextTurn = [];

    const desktopSid = record?.desktopSessionId || sessionId;
    const acpSid = active?.acpSessionId || record?.acpSessionId || sessionId;
    const canReachDesktop = Boolean(
      sessionId &&
        !String(sessionId).startsWith('dsh-') &&
        this.readDesktopAuthCookie() &&
        (record?.desktopBacked || this.desktopMuxConnected),
    );
    const canReachAcp = Boolean(acpSid && this.acp?.isAlive());

    if (canReachAcp && acpSid) {
      const stopPromise = this.acp.dshStop({ sessionId: acpSid }).catch(() => ({ ok: false }));
      void this.acp.sessionCancel({ sessionId: acpSid });
      if (acpSid !== sessionId) {
        void this.acp.sessionCancel({ sessionId });
      }
      if (!hadLocalTurn && !canReachDesktop) {
        return stopPromise.then((res: any) => ({
          accepted: true,
          cancelled: Boolean(res?.stoppedTurn),
        }));
      }
    }

    if (canReachDesktop && desktopSid) {
      const desktopStopPromise = this.stopDesktopSessionActivity(desktopSid, record, prevQueuedDesktop).catch(() => ({
        attached: false,
      }));
      if (!hadLocalTurn) {
        return desktopStopPromise.then(() => ({
          accepted: true,
          // No in-memory `activeTurns` entry exists on this gateway instance to emit `turn/end`,
          // so return `cancelled: false` if `activeTurns` is still empty so `cancelTurn` settles
          // any orphaned/between-round card immediately instead of waiting for `stopGrace`.
          cancelled: this.activeTurns.has(sessionId),
        }));
      }
      return { accepted: true, cancelled: true };
    }

    return { accepted: true, cancelled: hadLocalTurn };
  },

  async getGoal(this: any, sessionId: string) {
    if (!sessionId) return undefined;
    if (this.hasNativeHost()) {
      const goals = this.hostCtx?.get?.('goals');
      if (!goals?.get) return undefined;
      const resolved = await this.controller?.resolveAgent?.(sessionId).catch(() => undefined);
      const agent = resolved?.agent ?? resolved;
      return agent ? goals.get(agent) : undefined;
    }

    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    const desktopSid = record?.desktopSessionId || sessionId;
    const acpSid = record?.acpSessionId || sessionId;

    if (
      !String(sessionId).startsWith('dsh-') &&
      this.readDesktopAuthCookie() &&
      (record?.desktopBacked || this.desktopMuxConnected)
    ) {
      const stripped = String(desktopSid).replace(/^session-/, '');
      for (const cid of [...new Set([desktopSid, `session-${stripped}`, stripped])]) {
        try {
          const liveGoal = await this.callDesktopRpc('goals/get', { agentId: cid }, 3_000);
          if (liveGoal && typeof liveGoal === 'object') {
            if (record) {
              record.desktopGoal = { goal: liveGoal, roundsStarted: liveGoal.roundsStarted ?? 0 };
            }
            return liveGoal;
          }
          if (liveGoal === undefined || liveGoal === null) {
            if (record) record.desktopGoal = null;
            return undefined;
          }
        } catch (err: any) {
          if (!/not[-_ ]?found|not attached|lookup-not-found/i.test(String(err?.code ?? err?.message ?? ''))) {
            break;
          }
        }
      }
    }

    if (this.acp?.isAlive() && acpSid && !String(acpSid).startsWith('dsh-')) {
      const res = await this.acp.dshGoal({ sessionId: acpSid, op: 'get' }, 3_000).catch(() => null);
      if (res?.goal) {
        if (record) {
          record.acpGoal = { goal: res.goal, roundsStarted: res.goal.roundsStarted ?? 0 };
        }
        return res.goal;
      }
    }

    const cached = record?.desktopGoal ?? record?.acpGoal;
    if (cached?.goal && typeof cached.goal === 'object') {
      return {
        ...cached.goal,
        roundsStarted: cached.roundsStarted ?? cached.goal.roundsStarted ?? 0,
        activation: cached.goal.activation ?? 'disarmed',
      };
    }
    return undefined;
  },

  async actOnGoal(this: any, sessionId: string, action: 'pause' | 'resume', ref?: { id: string; revision: number }) {
    if (!sessionId || (action !== 'pause' && action !== 'resume')) {
      throw new Error(`不支持的目标操作：${action}`);
    }
    if (this.hasNativeHost()) {
      const goals = this.hostCtx?.get?.('goals');
      if (!goals || typeof goals[action] !== 'function') throw new Error('这个部署没有启用目标服务');
      const resolved = await this.controller?.resolveAgent?.(sessionId);
      const agent = resolved?.agent ?? resolved;
      if (!agent) throw new Error('会话当前不在运行，无法改动目标');
      const effectiveRef =
        ref?.id && Number.isSafeInteger(ref.revision)
          ? ref
          : (() => {
              const cur = goals.get?.(agent);
              return cur ? { id: cur.id, revision: cur.revision } : undefined;
            })();
      if (!effectiveRef) return undefined;
      return goals[action](agent, effectiveRef);
    }

    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (action === 'resume' && record) {
      record._stoppedUntilNextUserPrompt = false;
      record._suppressAutoWakeTurn = false;
    }

    const desktopSid = record?.desktopSessionId || sessionId;
    const acpSid = record?.acpSessionId || sessionId;

    if (
      !String(sessionId).startsWith('dsh-') &&
      this.readDesktopAuthCookie() &&
      (record?.desktopBacked || this.desktopMuxConnected)
    ) {
      const endpoint = action === 'pause' ? 'goals/pause' : 'goals/resume';
      const stripped = String(desktopSid).replace(/^session-/, '');
      let lastErr: any;
      for (const cid of [...new Set([desktopSid, `session-${stripped}`, stripped])]) {
        try {
          let targetRef = ref;
          if (!targetRef?.id || !Number.isSafeInteger(targetRef.revision)) {
            const cur = await this.callDesktopRpc('goals/get', { agentId: cid }, 3_000);
            if (!cur) return undefined;
            targetRef = { id: cur.id, revision: cur.revision };
          }
          const updated = await this.callDesktopRpc(endpoint, { agentId: cid, ref: targetRef }, 5_000);
          if (updated && record) {
            record.desktopGoal = { goal: updated, roundsStarted: updated.roundsStarted ?? 0 };
          }
          if (updated) {
            this.emitSessionEvent?.(
              { id: sessionId, cwd: record?.cwd || process.cwd() },
              {
                type: 'goal/change',
                seq: this.seqCounter++,
                data: { goal: updated, roundsStarted: updated.roundsStarted ?? 0 },
              },
            );
          }
          return updated;
        } catch (err: any) {
          lastErr = err;
          if (!/not[-_ ]?found|not attached|lookup-not-found/i.test(String(err?.code ?? err?.message ?? ''))) {
            break;
          }
        }
      }
      if (lastErr && record?.desktopBacked) throw lastErr;
    }

    const status = probeDshAgent({
      bin: this.getConfig?.()?.dshBin || this.env?.DSH_BIN,
      env: this.env,
    });
    if ((this.acp?.isAlive() || (action === 'resume' && status.installed)) && acpSid && !String(acpSid).startsWith('dsh-')) {
      const client = this.getAcpClient();
      await client.ensureReady();
      const effectiveCwd =
        record?.cwd || resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env });
      if (record && (!record.acpInitialized || record.acpBootId !== client.bootId)) {
        const stripped = String(acpSid).replace(/^session-/, '');
        for (const cid of [...new Set([acpSid, sessionId, stripped, `session-${stripped}`])]) {
          try {
            const resumed = await client.sessionResume({ sessionId: cid, cwd: effectiveCwd, mcpServers: [] });
            this.ingestConfigOptions(resumed?.configOptions);
            record.acpSessionId = cid;
            record.acpInitialized = true;
            record.acpBootId = client.bootId;
            break;
          } catch {}
        }
      }
      const targetId = record?.acpSessionId || acpSid;
      const res = await client.dshGoal({ sessionId: targetId, op: action, ref }, 5_000);
      if (res?.goal) {
        if (record) {
          record.acpGoal = { goal: res.goal, roundsStarted: res.goal.roundsStarted ?? 0 };
        }
        this.emitSessionEvent?.(
          { id: sessionId, cwd: effectiveCwd },
          {
            type: 'goal/change',
            seq: this.seqCounter++,
            data: { goal: res.goal, roundsStarted: res.goal.roundsStarted ?? 0 },
          },
        );
      }
      return res?.goal ?? undefined;
    }

    throw new Error('会话当前不在运行，无法改动目标');
  },

  /**
   * Compact a DSH session's context using the underlying DSH engine's native compaction
   * (`commands/execute` `/compact` over Desktop RPC, or `ctx.root.get('compaction').compactNow`
   * inside the `dsh --profile acp` subprocess).
   *
   * @param {string} sessionId
   * @param {AbortSignal} [signal]
   */
  async compactSession(this: any, sessionId, signal) {
    if (!sessionId) return null;
    if (this.hasNativeHost()) {
      const hostCompaction = this.hostCtx?.get?.('compaction');
      if (hostCompaction?.compactNow) {
        const resolved = await this.controller?.resolveAgent?.(sessionId);
        const agent = resolved?.agent ?? resolved;
        if (!agent) return null;
        return hostCompaction.compactNow(agent, signal);
      }
    }
    if (this.activeTurns.has(sessionId) || (this.queuedTurns.get(sessionId)?.size ?? 0) > 0) {
      throw Object.assign(new Error('当前有回复正在生成，等它完成后再压缩。'), { code: 'busy' });
    }
    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (!record) return null;

    const desktopAgentId = record.desktopSessionId || sessionId;

    // 1. Native Desktop Host RPC (`/compact` command execution)
    if (record.desktopBacked && this.readDesktopAuthCookie()) {
      try {
        const rpcRes = await this.callDesktopRpc(
          'commands/execute',
          {
            agentId: desktopAgentId,
            line: '/compact',
            submittedAttachments: [],
          },
          180_000,
        );
        const out = rpcRes?.result;
        if (out) {
          if (out.kind === 'error') {
            if (/busy|not idle|active compaction/i.test(String(out.text ?? ''))) {
              throw Object.assign(new Error(String(out.text)), { code: 'busy' });
            }
            throw new Error(String(out.text || 'DSH 压缩失败'));
          }
          if (/No compactable history/i.test(String(out.text ?? ''))) {
            return null;
          }
          const match = String(out.text ?? '').match(/Compacted\s+(\d+)\s+history items\s*(?:\(~?(\d+)\s+tokens\))?/i);
          const foldedCount = match
            ? Math.max(1, Number(match[1]))
            : Math.max(1, Array.isArray(record.events) ? record.events.length : 1);
          const previousTokens = Number(record.contextUsedTokens || 4096);
          const shadowedTokenCount = match?.[2]
            ? Number(match[2])
            : Math.max(512, Math.floor(previousTokens * 0.65));
          record.events = [];
          record.contextUsedTokens = Math.max(0, previousTokens - shadowedTokenCount);
          record.compactedAt = Date.now();
          await this.persist();
          return {
            shadowedSeqs: Array.from({ length: foldedCount }, (_, i) => i + 1),
            shadowedTokenCount,
            ...(out.sourceEventSeq ? { summarySeq: out.sourceEventSeq } : {}),
          };
        }
      } catch (error) {
        if (/** @type {any} */ (error)?.code === 'busy') throw error;
        this.log?.debug?.('DSH Desktop RPC /compact failed, falling back to ACP native compaction', {
          sessionId,
          error: String(error?.message ?? error),
        });
      }
    }

    // 2. Native DSH ACP subprocess (`ctx.root.get('compaction').compactNow`)
    const status = probeDshAgent({
      bin: this.getConfig?.()?.dshBin || this.env?.DSH_BIN,
      env: this.env,
    });
    const realAcpId =
      record.acpSessionId && !String(record.acpSessionId).startsWith('dsh-')
        ? String(record.acpSessionId)
        : !String(sessionId).startsWith('dsh-')
          ? String(sessionId)
          : '';
    if (status.installed && realAcpId) {
      this.clearAcpIdleTimer?.(sessionId);
      const client = this.getAcpClient();
      await client.ensureReady();
      const effectiveCwd =
        record.cwd || resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env });
      const needsInit = !record.acpInitialized || record.acpBootId !== client.bootId;
      const strippedId = realAcpId.replace(/^session-/, '');
      if (needsInit) {
        let resumedOk = false;
        for (const cid of [...new Set([realAcpId, strippedId, `session-${strippedId}`])]) {
          try {
            const resumed = await client.sessionResume({ sessionId: cid, cwd: effectiveCwd, mcpServers: [] });
            this.ingestConfigOptions(resumed?.configOptions);
            record.acpSessionId = cid;
            record.acpInitialized = true;
            record.acpBootId = client.bootId;
            resumedOk = true;
            break;
          } catch {}
        }
        if (!resumedOk) return null;
      }
      try {
        const compactRes = await client.dshCompact(
          { sessionId: record.acpSessionId || strippedId, signal },
          180_000,
        );
        if (!compactRes?.result) {
          return null;
        }
        record.events = [];
        if (typeof compactRes.afterTokens === 'number' && compactRes.afterTokens >= 0) {
          record.contextUsedTokens = compactRes.afterTokens;
        } else {
          const previousTokens = Number(record.contextUsedTokens || 4096);
          const saved = Number(compactRes.result.shadowedTokenCount) || 0;
          record.contextUsedTokens = Math.max(0, previousTokens - saved);
        }
        record.compactedAt = Date.now();
        await this.persist();
        return compactRes.result;
      } finally {
        this.scheduleAcpIdleRelease?.(sessionId);
      }
    }

    // 3. Offline / synthetic local session fallback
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
   * Rewind a DSH session back by `steps` turns (or to `targetTurnIndex`).
   * Uses `sessions.fork(live, boundarySeq)` inside the DSH ACP subprocess or Desktop RPC `session/fork`
   * so the LLM context is deterministically rolled back to before the recalled turn.
   *
   * @param {string} sessionId
   * @param {{ steps?: number, targetTurnIndex?: number }} [options]
   */
  async rewindSession(this: any, sessionId, { steps = 1, targetTurnIndex }: any = {}) {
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
        new Promise<any>((r) => setTimeout(r, 3_000)),
      ]);
    }

    const stepsCount = Math.max(1, Number(steps) || 1);
    const effectiveCwd =
      record.cwd || resolveDefaultWorkspacePath({ configured: this.getConfig?.()?.defaultWorkspace, env: this.env });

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

    const desktopSid = record.desktopSessionId || sessionId;

    // 1. Desktop Host RPC mode
    if (record.desktopBacked && this.readDesktopAuthCookie()) {
      try {
        const inspected = await this.callDesktopRpc('session/inspect', { sessionId: desktopSid }, 8_000).catch(() => null);
        const events = Array.isArray(inspected?.events) ? inspected.events : [];
        const userEvents = events.filter(
          (ev) => ev?.type === 'user/message' && ev?.data?.message?.source?.kind !== 'model-selection',
        );
        const cutIdx =
          typeof targetTurnIndex === 'number' && targetTurnIndex >= 0 && targetTurnIndex < userEvents.length
            ? targetTurnIndex
            : Math.max(0, userEvents.length - stepsCount);
        const targetEv = userEvents[cutIdx];
        const boundarySeq = targetEv && typeof targetEv.seq === 'number' ? targetEv.seq - 1 : -1;
        if (boundarySeq < 0) {
          const created = await this.callDesktopRpc(
            'session/create',
            { request: { cwd: effectiveCwd, ...(record.presetId ? { agentPreset: record.presetId } : {}) } },
            8_000,
          );
          if (created?.sessionId) {
            const newSid = created.sessionId;
            this.feishuCreatedSessions.add(newSid);
            this.sessions.set(newSid, {
              ...record,
              sessionId: newSid,
              desktopSessionId: newSid,
              acpSessionId: newSid,
              events: [],
              messageCount: 0,
              contextUsedTokens: 0,
              updatedAt: Date.now(),
            });
            await this.persist();
            return { rewound: true, sessionId: newSid };
          }
        } else {
          const forked = await this.callDesktopRpc(
            'session/fork',
            { request: { sessionId: desktopSid, atSeq: boundarySeq } },
            10_000,
          );
          if (forked?.sessionId) {
            const newSid = forked.sessionId;
            this.feishuCreatedSessions.add(newSid);
            this.sessions.set(newSid, {
              ...record,
              sessionId: newSid,
              desktopSessionId: newSid,
              acpSessionId: newSid,
              updatedAt: Date.now(),
            });
            await this.persist();
            return { rewound: true, sessionId: newSid };
          }
        }
      } catch (error) {
        this.log?.debug?.('DSH Desktop RPC rewind failed, falling back to ACP rewind', {
          sessionId,
          error: String(error?.message ?? error),
        });
      }
    }

    // 2. DSH ACP subprocess mode
    const status = probeDshAgent({
      bin: this.getConfig?.()?.dshBin || this.env?.DSH_BIN,
      env: this.env,
    });
    const realAcpId =
      record.acpSessionId && !String(record.acpSessionId).startsWith('dsh-')
        ? String(record.acpSessionId)
        : !String(sessionId).startsWith('dsh-')
          ? String(sessionId)
          : '';
    if (status.installed && realAcpId) {
      this.clearAcpIdleTimer?.(sessionId);
      try {
        const client = this.getAcpClient();
        await client.ensureReady();
        const needsInit = !record.acpInitialized || record.acpBootId !== client.bootId;
        const strippedId = realAcpId.replace(/^session-/, '');
        if (needsInit) {
          for (const cid of [...new Set([realAcpId, strippedId, `session-${strippedId}`])]) {
            const resumed = await client
              .sessionResume({ sessionId: cid, cwd: effectiveCwd, mcpServers: [] })
              .catch(() => null);
            if (resumed) {
              this.ingestConfigOptions(resumed?.configOptions);
              record.acpSessionId = cid;
              record.acpInitialized = true;
              record.acpBootId = client.bootId;
              break;
            }
          }
        }
        const rewindRes = await client.dshRewind(
          {
            sessionId: record.acpSessionId || strippedId,
            steps: stepsCount,
            ...(typeof targetTurnIndex === 'number' ? { targetTurnIndex } : {}),
          },
          30_000,
        );
        if (rewindRes?.resetToEmpty) {
          await this.releaseAcpSessionLock?.(sessionId);
          const created = await client.sessionNew({ cwd: effectiveCwd, mcpServers: [] });
          if (created?.sessionId) {
            record.acpSessionId = created.sessionId;
            record.acpInitialized = true;
            record.acpBootId = client.bootId;
            record.contextUsedTokens = 0;
            record.events = [];
            this.hostCtx?.get?.('workspaceRegistry')?.attachSession?.(
              record.workspaceId || effectiveCwd,
              created.sessionId,
            );
          }
        } else if (rewindRes?.forkedSessionId) {
          await this.releaseAcpSessionLock?.(sessionId);
          const forkedRawId = String(rewindRes.forkedSessionId);
          record.acpSessionId = forkedRawId;
          record.acpInitialized = false;
          if (typeof rewindRes.afterTokens === 'number' && rewindRes.afterTokens >= 0) {
            record.contextUsedTokens = rewindRes.afterTokens;
          }
          this.hostCtx?.get?.('workspaceRegistry')?.attachSession?.(
            record.workspaceId || effectiveCwd,
            forkedRawId,
          );
        }
      } catch (error) {
        this.log?.warn?.('DSH ACP rewind failed', {
          sessionId,
          error: String(error?.message ?? error),
        });
      } finally {
        this.scheduleAcpIdleRelease?.(sessionId);
      }
    }

    await this.persist();
    return { rewound: true, sessionId };
  },

  queuedMessages(this: any, sessionId) {
    if (!sessionId) return [];
    const rec = this.sessions.get(sessionId);
    // The Desktop mirror is only meaningful while the Desktop mux is live and a turn can still
    // consume it. A disconnected or idle mirror is stale state, not a queue.
    if (
      Array.isArray(rec?.desktopInboxNextTurn) &&
      rec.desktopInboxNextTurn.length > 0 &&
      this.desktopMuxConnected &&
      this.activeTurns.has(sessionId)
    ) {
      return rec.desktopInboxNextTurn;
    }
    return AcpSessionEngine.prototype.queuedMessages.call(this, sessionId);
  },

  /**
   * @param {Record<string, any>} [request]
   */
  async updateQueue(this: any, request: any = {}) {
    if (this.hasNativeHost()) {
      return this.controller.updateQueue(request);
    }
    const sessionId = request?.sessionId;
    const itemId = request?.itemId;
    const kind = typeof request?.action === 'object' ? request.action?.kind : request?.action;
    if (kind === 'abort' && sessionId) {
      this.abort(sessionId);
      return { prompts: [] };
    }
    const rec = sessionId ? this.sessions.get(sessionId) : undefined;
    const desktopSid = rec?.desktopSessionId || sessionId;
    if (rec && Array.isArray(rec.desktopInboxNextTurn) && rec.desktopInboxNextTurn.length > 0 && itemId) {
      const idx = rec.desktopInboxNextTurn.findIndex((item) => item?.id === itemId);
      if (idx >= 0) {
        const newText = String(request?.action?.text ?? request?.text ?? '').trim();
        if (kind === 'edit' && newText) {
          rec.desktopInboxNextTurn[idx] = {
            ...rec.desktopInboxNextTurn[idx],
            content: [{ type: 'text', text: newText }],
          };
          if (this.readDesktopAuthCookie() && !sessionId.startsWith('dsh-')) {
            await this.callDesktopRpc(
              'session/updateQueue',
              {
                request: {
                  sessionId: desktopSid,
                  itemId,
                  action: { kind: 'edit', content: [{ type: 'text', text: newText }] },
                },
              },
              5_000,
            ).catch(() => {});
          }
          return { prompts: this.queuedMessages(sessionId) };
        }
        if (kind === 'remove' || kind === 'steer') {
          if (this.readDesktopAuthCookie() && !sessionId.startsWith('dsh-')) {
            await this.callDesktopRpc(
              'session/updateQueue',
              { request: { sessionId: desktopSid, itemId, action: { kind } } },
              5_000,
            ).catch(() => {});
          }
          rec.desktopInboxNextTurn.splice(idx, 1);
          return { prompts: this.queuedMessages(sessionId) };
        }
      }
    }
    return AcpSessionEngine.prototype.updateQueue.call(this, request);
  },

  /**
   * Read whether Plan mode (`@deepseek-ai/dsh-plan-mode`) is active for a DSH session.
   */
  getPlanMode(this: any, sessionId?: string): boolean {
    if (!sessionId) return false;
    if (this.hasNativeHost()) {
      const session = this.hostCtx?.get?.('sessions')?.get?.(sessionId);
      const proj = this.hostCtx?.get?.('sessionProjections');
      if (session && typeof proj?.stateOf === 'function') {
        try {
          const state = proj.stateOf(session, 'plan');
          if (typeof state?.wanted === 'boolean') return state.wanted;
          if (typeof state?.active === 'boolean') return state.active;
        } catch {}
      }
    }
    const rec = this.sessions.get(sessionId);
    if (!rec) return false;
    if (typeof rec.pendingPlanMode === 'boolean') return rec.pendingPlanMode;
    return Boolean(rec.planMode);
  },

  /**
   * Toggle `@deepseek-ai/dsh-plan-mode` (`active = true | false`) on a DSH session across
   * Embedded Host, Desktop RPC (`commands/execute` `/plan`), and ACP subprocess (`dsh/plan`).
   */
  async setPlanMode(
    this: any,
    sessionId: string,
    active: boolean,
  ): Promise<{ active: boolean; outcome: string }> {
    if (!sessionId) return { active: false, outcome: 'no-session' };
    const want = Boolean(active);

    if (this.hasNativeHost()) {
      const resolved = await this.controller?.resolveAgent?.(sessionId).catch(() => undefined);
      const agent = resolved?.agent ?? this.hostCtx?.get?.('agents')?.get?.(sessionId);
      const planSvc = agent?.ctx?.get?.('planMode') ?? this.hostCtx?.get?.('planMode');
      if (agent && typeof planSvc?.set === 'function') {
        const outcome = planSvc.set(agent, want);
        return { active: want, outcome: String(outcome || 'committed') };
      }
      const commandsSvc = this.hostCtx?.get?.('commands');
      if (agent && typeof commandsSvc?.execute === 'function') {
        await commandsSvc.execute(agent, want ? '/plan' : '/plan off', []);
        return { active: want, outcome: 'committed' };
      }
      return { active: false, outcome: 'unsupported' };
    }

    await this.ensureLoaded();
    const record = this.sessions.get(sessionId);
    if (record) {
      record.planMode = want;
      record.pendingPlanMode = want;
      record.updatedAt = Date.now();
      await this.persist();
    }

    const desktopSid = record?.desktopSessionId || sessionId;
    if (
      !String(sessionId).startsWith('dsh-') &&
      this.readDesktopAuthCookie() &&
      (record?.desktopBacked || this.desktopMuxConnected)
    ) {
      const stripped = String(desktopSid).replace(/^session-/, '');
      for (const cid of [...new Set([desktopSid, `session-${stripped}`, stripped])]) {
        try {
          await this.callDesktopRpc(
            'commands/execute',
            {
              agentId: cid,
              line: want ? '/plan' : '/plan off',
              submittedAttachments: [],
            },
            8_000,
          );
          if (record) {
            record.desktopBacked = true;
            record.desktopSessionId = cid;
            delete record.pendingPlanMode;
          }
          return { active: want, outcome: 'committed' };
        } catch (err: any) {
          if (!/not[-_ ]?found|not attached|lookup-not-found/i.test(String(err?.code ?? err?.message ?? ''))) {
            break;
          }
        }
      }
    }

    const acpSid = record?.acpSessionId || sessionId;
    if (this.acp?.isAlive() && record?.acpInitialized && acpSid && !String(acpSid).startsWith('dsh-')) {
      const res = await this.acp.dshPlan?.({ sessionId: acpSid, op: 'set', active: want }).catch(() => null);
      if (res?.plan) {
        if (record) delete record.pendingPlanMode;
        return { active: want, outcome: String(res.outcome || 'committed') };
      }
    }

    return { active: want, outcome: 'queued' };
  },

  /**
   * @param {string} sessionId
   * @param {any} [options]
   */

};
