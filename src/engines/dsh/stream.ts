/**
 * DeepSeek Harness ACP Stream Event & HITL Handlers (`src/engines/dsh/stream.ts`).
 *
 * @module src/engines/dsh/stream
 */

import { advertisedCommandsOf } from '../acp/session-engine.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractAcpToolProgress, extractAcpToolResult, normalizeAcpToolCall } from '../acp/client.js';
import { sanitizePlanFileSlug } from '../shared/plan.js';
import { isIntermediateReplyProse } from '../../shared/prose.js';
import { isPlaceholderTitle, sanitizeModelSessionTitle } from '../../shared/session-title.js';
import { taskRegistry } from '../shared/bg-tasks.js';

export const dshStreamMethods = {
  recordTouchedTool(this: any, active: any, toolName: string, args: any) {
    if (!active) return;
    const lower = String(toolName ?? '').toLowerCase();
    if (/^(bash|run_terminal_cmd|terminal|shell|exec)$/.test(lower)) {
      active.hadShellCalls = true;
    }
    if (!active.touchedFiles || !args || typeof args !== 'object') return;
    if (/^(edit|write|delete|multi_edit|notebook_edit|apply_patch)$/.test(lower)) {
      const filePath = String(
        args.path ?? args.file_path ?? args.filePath ?? args.target_file ?? args.notebook_path ?? '',
      ).trim();
      if (filePath) active.touchedFiles.add(filePath);
    } else if (lower === 'present' && Array.isArray(args.files)) {
      for (const item of args.files) {
        const fPath = typeof item === 'string' ? item.trim() : String(item?.path ?? '').trim();
        if (fPath) active.touchedFiles.add(fPath);
      }
    }
  },

  resolvePublicSessionId(this: any, rawSessionId, toolCallId) {
    if (rawSessionId) {
      if (this.sessions.has(rawSessionId) || this.activeTurns.has(rawSessionId)) return rawSessionId;
      const prefixed = `session-${rawSessionId}`;
      if (this.sessions.has(prefixed) || this.activeTurns.has(prefixed)) return prefixed;
      for (const [sid, rec] of this.sessions.entries()) {
        if (rec?.acpSessionId === rawSessionId) return sid;
      }
      return rawSessionId;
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
    const sessionId = this.resolvePublicSessionId(
      params?.sessionId,
      params?.toolCallId ?? update?.toolCallId ?? update?.id,
    );
    if (!sessionId || !update || typeof update !== 'object') return;

    const record = this.sessions.get(sessionId);
    const kind = update.sessionUpdate;
    if (kind === 'usage_update' && record) {
      const used = Number(update.used ?? update.totalTokens ?? 0);
      const size = Number(update.size ?? 128_000);
      if (used > 0) record.contextUsedTokens = used;
      if (size > 0) record.contextSize = size;
      return;
    }

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.ingestConfigOptions(update.configOptions);
      return;
    }

    if (kind === 'session_info_update' && record) {
      this.adoptModelTitle(sessionId, record, update.title, Boolean(record.loadingHistory));
      return;
    }

    if (kind === 'available_commands_update') {
      if (record) record.engineCommands = advertisedCommandsOf(update);
      return;
    }
    if (kind === 'current_mode_update') {
      return;
    }

    if (record?.loadingHistory) {
      return;
    }

    const cwd = record?.cwd || process.cwd();
    const sessionObj = { id: sessionId, cwd };

    const active = this.activeTurns.get(sessionId);
    if (!active || active.aborted) return;

    if (kind === 'agent_thought_chunk') {
      if (active.hasNativeStream || active.streamedThoughtInStep) return;
      const text = update.content?.text ?? '';
      if (text) {
        this.emitStream?.({
          agent: { id: sessionId },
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
      if (active.hasNativeStream || active.streamedTextInStep) return;
      const text = update.content?.text ?? '';
      if (text) {
        active.fullText += text;
        active.stepText = (active.stepText ?? '') + text;
        this.emitStream?.({
          agent: { id: sessionId },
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
      if (record) record.todos = todos;
      this.emitSessionEvent?.(sessionObj, {
        type: 'todo/write',
        seq: this.seqCounter++,
        data: { todos },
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
      this.knownToolCalls.set(normalized.callId, { name: mergedName, args: mergedArgs, sessionId });
      while (this.knownToolCalls.size > 500) {
        this.knownToolCalls.delete(this.knownToolCalls.keys().next().value);
      }
      if (normalized.callId) {
        active.runningCalls ??= new Set();
        active.runningCalls.add(String(normalized.callId));
      }
      const lowerToolName = String(mergedName).toLowerCase();
      if (lowerToolName === 'ask_user_question') {
        const preText = String(active.stepText ?? '').trim();
        if (preText) {
          active.preservedSegments = Array.isArray(active.preservedSegments) ? active.preservedSegments : [];
          if (active.preservedSegments.at(-1) !== preText) {
            active.preservedSegments.push(preText);
          }
        }
        active.stepText = '';
      } else if (lowerToolName !== 'todo_write' && lowerToolName !== 'present') {
        const preText = String(active.stepText ?? '').trim();
        if (preText && isIntermediateReplyProse(preText)) {
          active.preservedSegments = Array.isArray(active.preservedSegments) ? active.preservedSegments : [];
          if (active.preservedSegments.at(-1) !== preText) {
            active.preservedSegments.push(preText);
          }
        }
        active.stepText = '';
      }
      this.recordTouchedTool(active, mergedName, mergedArgs);

      if (!active.streamedBlockEndIds?.has(String(normalized.callId))) {
        this.emitStream?.({
          agent: { id: sessionId },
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
      }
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
        this.recordTouchedTool(active, mergedName, mergedArgs);
        const changed =
          !prev ||
          mergedName !== prev.name ||
          JSON.stringify(mergedArgs) !== JSON.stringify(prev.args ?? {});
        this.knownToolCalls.set(callId, { name: mergedName, args: mergedArgs, sessionId });
        if (!isTerminal && callId) {
          active.runningCalls ??= new Set();
          active.runningCalls.add(callId);
        }
        if (changed) {
          active.hadToolCalls = true;
          if (!prev && !isTerminal && mergedName !== 'todo_write' && mergedName !== 'present') {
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

      if (callId) active.runningCalls?.delete?.(callId);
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
      if (!active.hasNativeStream && (!active.runningCalls || active.runningCalls.size === 0)) {
        active.step += 1;
        active.stepText = '';
        active.streamedTextInStep = false;
        active.streamedThoughtInStep = false;
        active.attemptId = `dsh-attempt-${Date.now()}-${active.step}`;
        this.emitStream?.({
          agent: { id: sessionId },
          frame: {
            type: 'start',
            attemptId: active.attemptId,
            turn: 1,
            step: active.step,
          },
        });
      }
      return;
    }
  },

  handleDshSessionEvent(this: any, params) {
    const ev = params?.event;
    const sessionId = this.resolvePublicSessionId(params?.sessionId);
    if (!sessionId || !ev || typeof ev !== 'object') return;
    const record = this.sessions.get(sessionId);
    if (record?.loadingHistory) return;
    const cwd = params?.cwd || record?.cwd || process.cwd();
    const active = this.activeTurns.get(sessionId);

    if (ev.type === 'session/title') {
      const nextTitle = sanitizeModelSessionTitle(ev.data?.title);
      if (!nextTitle) return;
      const srcKind = typeof ev.data?.source === 'string' ? ev.data.source : ev.data?.source?.kind;
      const isUserTitle = srcKind === 'user' || srcKind === 'manual';
      const isFallbackTitle = srcKind === 'fallback';
      const canAdopt =
        isUserTitle ||
        !record ||
        (!record.pinned &&
          (isPlaceholderTitle(record.title) ||
            (!isFallbackTitle && record.titleSource === 'fallback')));
      if (!canAdopt) return;
      const changed = !record || record.title !== nextTitle;
      if (record) {
        record.title = nextTitle;
        record.titleSource = isUserTitle ? 'user' : isFallbackTitle ? 'fallback' : 'model';
        if (isUserTitle) record.pinned = true;
        record.updatedAt = Date.now();
        void this.persist().catch(() => {});
      }
      if (changed) {
        this.emitSessionEvent?.(
          { id: sessionId, cwd },
          {
            type: 'session/title',
            seq: typeof ev.seq === 'number' ? ev.seq : this.seqCounter++,
            data: {
              title: nextTitle,
              source: isUserTitle ? 'manual' : isFallbackTitle ? 'fallback' : 'model',
            },
          },
        );
      }
      return;
    }

    if (ev.type === 'goal/change') {
      if (record) {
        record.acpGoal = ev.data?.goal
          ? { goal: ev.data.goal, roundsStarted: ev.data.roundsStarted ?? 0 }
          : null;
      }
      this.emitSessionEvent?.(
        { id: sessionId, cwd },
        {
          ...ev,
          seq: typeof ev.seq === 'number' ? ev.seq : this.seqCounter++,
        },
      );
      return;
    }

    if (ev.type === 'plan/mode') {
      if (record) {
        record.planMode = Boolean(ev.data?.active);
      }
      return;
    }

    if (ev.type === 'todo/write') {
      if (record && Array.isArray(ev.data?.todos)) {
        record.todos = ev.data.todos;
      }
      this.emitSessionEvent?.(
        { id: sessionId, cwd },
        {
          ...ev,
          seq: typeof ev.seq === 'number' ? ev.seq : this.seqCounter++,
        },
      );
      return;
    }

    // Background jobs: the DSH runtime's own lifecycle (`job/registered` / `job/settled`, shapes
    // verified against dsh-jobs-local source). Mirror them onto the same registry shape the Claude
    // driver keeps, so the reply card's task panel and CoT rows work unchanged. The runtime's
    // terminal vocabulary is completed / killed / failed; `killed` reads as 「已停止」.
    if (ev.type === 'job/registered' || ev.type === 'job/settled') {
      if (record) this.trackDshJob(record, ev);
      return;
    }

    if (ev.type === 'deliverables/presented') {
      if (active?.touchedFiles && Array.isArray(ev.data?.files)) {
        for (const f of ev.data.files) {
          const fPath = typeof f === 'string' ? f : String(f?.path ?? '').trim();
          if (fPath) active.touchedFiles.add(fPath);
        }
      }
      this.emitSessionEvent?.(
        { id: sessionId, cwd },
        {
          ...ev,
          seq: typeof ev.seq === 'number' ? ev.seq : this.seqCounter++,
        },
      );
      return;
    }

    if (ev.type === 'tool/progress') {
      if (!active || active.aborted) return;
      this.emitSessionEvent?.(
        { id: sessionId, cwd },
        {
          ...ev,
          seq: typeof ev.seq === 'number' ? ev.seq : this.seqCounter++,
        },
      );
    }
  },

  /**
   * The session's background-job registry, fed by the DSH runtime's lifecycle events.
   *
   * Same shape as the Claude driver's `bgTasks` so the reply layer is engine-agnostic:
   * `job/registered` creates a running entry (the runtime's `label` is the task's name, its
   * `startedAt` the age anchor); `job/settled` lands the terminal status — `completed`, `killed`
   * (reads as stopped), or `failed`. Jobs are stoppable through `job/kill`, so `canStop` is true
   * while running. Terminal entries stay until the turn ends, like Claude's.
   */
  trackDshJob(this: any, record: any, ev: any) {
    const data = ev?.data ?? {};
    const id = String(data.jobId ?? '').trim();
    if (!id) return;
    const tasks: Map<string, any> = taskRegistry(record);
    const now = Date.now();
    if (ev.type === 'job/registered') {
      tasks.set(id, {
        name: String(data.label ?? '').trim() || String(data.kind ?? '后台任务'),
        taskType: String(data.kind ?? '').trim(),
        description: String(data.label ?? '').trim(),
        toolCallId: String(data.toolCall?.callId ?? '').trim() || undefined,
        canStop: true,
        state: 'running',
        spawnedAt: Number(data.startedAt) || now,
        updatedAt: now,
      });
    } else {
      const task = tasks.get(id);
      if (!task) return;
      const status = String(data.status ?? '').trim();
      task.state = status === 'killed' ? 'stopped' : status === 'failed' ? 'failed' : status === 'completed' ? 'completed' : status || task.state;
      if (typeof data.detail === 'string' && data.detail.trim()) task.summary = data.detail.trim();
      task.updatedAt = now;
    }
    if (tasks.size > 64) {
      for (const [taskId, task] of tasks) {
        if (tasks.size <= 64) break;
        if (task.state !== 'running') tasks.delete(taskId);
      }
    }
    this.emitSessionEvent?.(
      { id: record.sessionId, cwd: record.cwd || process.cwd() },
      {
        type: 'bg_tasks/update',
        seq: this.seqCounter++,
        data: { tasks: [...tasks.entries()].map(([taskId, task]) => ({ id: taskId, ...task })) },
      },
    );
  },

  /**
   * Stop one background job through the desktop RPC `job/kill`. The session id spelling varies
   * (`session-<id>` / bare), so try the candidates the cancel path uses; a not-found on all of
   * them means the job already ended — `stopped:false`, never an error into the click handler.
   * The runtime publishes `job/settled` itself, so the registry and card follow the event path.
   */
  async stopBackgroundTask(this: any, sessionId: string, asyncTaskId: string): Promise<{ stopped: boolean }> {
    const record = this.sessions.get(sessionId);
    const desktopSid = record?.desktopSessionId || record?.acpSessionId || sessionId.replace(/^dsh:/, '');
    const stripped = String(desktopSid).replace(/^session-/, '');
    const candidates = [...new Set([desktopSid, `session-${stripped}`, stripped].filter(Boolean))];
    for (const cid of candidates) {
      try {
        await this.callDesktopRpc('job/kill', { request: { sessionId: cid, jobId: asyncTaskId } }, 5_000);
        return { stopped: true };
      } catch (err: any) {
        const why = String(err?.code ?? err?.message ?? '');
        if (!/not[-_ ]?found|not attached|lookup-not-found/i.test(why)) {
          this.log?.warn?.('DSH job kill failed', { jobId: asyncTaskId, error: why });
          return { stopped: false };
        }
      }
    }
    return { stopped: false };
  },

  handleDshAssistantStream(this: any, params) {
    const frame = params?.frame;
    const sessionId = this.resolvePublicSessionId(params?.sessionId);
    if (!sessionId || !frame || typeof frame !== 'object') return;

    const record = this.sessions.get(sessionId);
    if (record?.loadingHistory) return;

    const active = this.activeTurns.get(sessionId);
    if (!active || active.aborted) return;
    active.hasNativeStream = true;

    if (frame.type === 'start') {
      if (frame.attemptId) active.attemptId = frame.attemptId;
      if (typeof frame.step === 'number' && frame.step > 0) {
        if (frame.step !== active.step) active.stepText = '';
        active.step = frame.step;
      } else if (active.hadToolCalls && (active.streamedTextInStep || active.streamedThoughtInStep)) {
        active.step += 1;
        active.stepText = '';
      }
      active.streamedTextInStep = false;
      active.streamedThoughtInStep = false;
      this.emitStream?.({
        agent: { id: sessionId },
        frame: {
          ...frame,
          attemptId: active.attemptId,
          turn: frame.turn ?? 1,
          step: active.step,
        },
      });
      return;
    }

    if (frame.type === 'chunk' && frame.chunk && typeof frame.chunk === 'object') {
      const chunk = frame.chunk;
      if (chunk.type === 'reasoning-delta') {
        const text = chunk.text ?? '';
        if (text) {
          active.streamedThoughtInStep = true;
          this.emitStream?.({
            agent: { id: sessionId },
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

      if (chunk.type === 'text-delta') {
        const text = chunk.text ?? '';
        if (text) {
          active.streamedTextInStep = true;
          active.fullText += text;
          active.stepText = (active.stepText ?? '') + text;
          this.emitStream?.({
            agent: { id: sessionId },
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

      if (chunk.type === 'tool-call-delta') {
        this.emitStream?.({
          agent: { id: sessionId },
          frame: {
            type: 'chunk',
            attemptId: active.attemptId,
            turn: 1,
            step: active.step,
            chunk,
          },
        });
        return;
      }

      if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
        const callId = chunk.block.id;
        if (callId) {
          active.streamedBlockEndIds ??= new Set();
          active.streamedBlockEndIds.add(String(callId));
        }
        this.emitStream?.({
          agent: { id: sessionId },
          frame: {
            type: 'chunk',
            attemptId: active.attemptId,
            turn: 1,
            step: active.step,
            chunk,
          },
        });
        return;
      }
    }
  },

  async handleAcpPermission(this: any, params) {
    const sessionId = this.resolvePublicSessionId(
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
    const record = sessionId ? this.sessions.get(sessionId) : undefined;
    const cwd = record?.cwd || process.cwd();

    if (sessionId && (!prev || Object.keys(args).length > Object.keys(prev.args ?? {}).length)) {
      this.knownToolCalls.set(normalized.callId, { name, args, sessionId });
      this.emitSessionEvent?.(
        { id: sessionId, cwd },
        {
          type: 'tool/call',
          seq: this.seqCounter++,
          data: { callId: normalized.callId, name, arguments: args },
        },
      );
    }

    if (typeof this.requestApproval === 'function' && sessionId) {
      const active = this.activeTurns.get(sessionId);
      const req: any = {
        agent: { id: sessionId },
        toolName: name,
        callId: normalized.callId,
        args,
        reason: params?.toolCall?.title || `请求执行 ${name}`,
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

  prepareDshPlanReview(this: any, { sessionId, cwd, questions }: any = {}) {
    if (!Array.isArray(questions) || questions.length === 0) return null;
    const reviewIdx = questions.findIndex(
      (q) => q?.id === 'plan-review' || q?.intent?.kind === 'plan-review',
    );
    if (reviewIdx < 0) return null;
    const rawQ = questions[reviewIdx] ?? {};
    const planMarkdown = String(rawQ.detail ?? '').trim();
    const firstHeading = planMarkdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
    const planTitle = firstHeading || '执行计划';
    let planFile: { fileName: string; filePath: string; markdown: string } | undefined;
    if (planMarkdown) {
      const slug = sanitizePlanFileSlug(planTitle);
      const shortId = Math.random().toString(36).slice(2, 8);
      const fileName = `${slug}-${shortId}.plan.md`;
      let filePath = '';
      if (cwd) {
        try {
          const wsPlanDir = join(cwd, '.dsh', 'plans');
          mkdirSync(wsPlanDir, { recursive: true });
          filePath = join(wsPlanDir, fileName);
          writeFileSync(filePath, planMarkdown, 'utf8');
        } catch {
          filePath = '';
        }
      }
      if (!filePath) {
        try {
          const tmpPlanDir = join(tmpdir(), 'dsh-plans');
          mkdirSync(tmpPlanDir, { recursive: true });
          filePath = join(tmpPlanDir, fileName);
          writeFileSync(filePath, planMarkdown, 'utf8');
        } catch {
          filePath = '';
        }
      }
      planFile = { fileName, filePath, markdown: planMarkdown };
    }

    const previewLines = planMarkdown
      ? planMarkdown
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .slice(0, 6)
          .join('\n')
          .slice(0, 320)
      : '';

    const localizedQuestion = {
      ...rawQ,
      id: 'plan-review',
      header: '计划审阅',
      question: `计划「${planTitle}」已生成，是否同意并开始执行？`,
      detail: [
        previewLines ? `${previewLines}${planMarkdown.length > previewLines.length ? '\n…' : ''}` : '',
        planFile
          ? '完整计划已作为 .plan.md 文件发送至聊天，也可直接在聊天框打字回复「同意」或修改意见。'
          : '也可直接在聊天框打字回复「同意」或输入修改意见。',
      ]
        .filter(Boolean)
        .join('\n\n'),
      options: [
        {
          id: 'Approve',
          label: '同意并开始执行',
          description: '退出 Plan 模式并按此计划开始执行',
        },
        {
          id: 'Keep planning',
          label: '继续修改计划',
          description: '留在 Plan 模式并根据下方补充说明调整计划',
        },
      ],
    };

    const nextQuestions = questions.slice();
    nextQuestions[reviewIdx] = localizedQuestion;
    return {
      questions: nextQuestions,
      planFile,
      planTitle,
      approveToken: String(rawQ?.intent?.approve || 'Approve'),
      sessionId,
    };
  },

  finalizeDshPlanReviewAnswer(this: any, rawAns: any, reviewMeta: any) {
    if (!reviewMeta || !rawAns || !Array.isArray(rawAns.answers)) {
      return { answer: rawAns ?? { answers: [] }, approved: false, extraNote: '' };
    }
    const approveToken = reviewMeta.approveToken || 'Approve';
    let approved = false;
    let extraNote = '';
    const mapped = rawAns.answers.map((item: any) => {
      if (item?.id !== 'plan-review') return item;
      const sel = Array.isArray(item?.selected) ? item.selected.map(String) : [];
      const custom = typeof item?.custom === 'string' ? item.custom.trim() : '';
      const isApprove = sel.some(
        (s: string) =>
          s === approveToken ||
          s === 'Approve' ||
          s === '同意并开始执行' ||
          /^(同意|确认|通过|批准|approve)$/i.test(s.trim()),
      );
      if (isApprove) {
        approved = true;
        extraNote = custom;
        // CRITICAL: `@deepseek-ai/dsh-plan-mode` checks `item.selected[0] === "Approve" && item.custom === void 0`!
        // Setting `custom` on an approved plan-review causes DSH to reject approval and stay in Plan mode.
        return {
          id: 'plan-review',
          selected: [approveToken],
        };
      }
      return {
        id: 'plan-review',
        selected: ['Keep planning'],
        ...(custom ? { custom } : {}),
      };
    });
    return {
      answer: { ...rawAns, answers: mapped },
      approved,
      extraNote,
    };
  },

  async handleAcpQuestion(this: any, params) {
    const callId = String(params?.toolCallId ?? `q_${Date.now()}`);
    const sessionId = this.resolvePublicSessionId(params?.sessionId, callId);
    const record = sessionId ? this.sessions.get(sessionId) : undefined;
    const cwd = record?.cwd || process.cwd();
    const active = sessionId ? this.activeTurns.get(sessionId) : undefined;
    const rawQuestions = Array.isArray(params?.questions) ? params.questions : [];
    const reviewMeta = this.prepareDshPlanReview({ sessionId, cwd, questions: rawQuestions });
    const questions = reviewMeta ? reviewMeta.questions : rawQuestions;
    const synthesizedCall = Boolean(sessionId && !this.knownToolCalls.has(callId));

    if (active) {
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
    if (synthesizedCall && sessionId) {
      this.knownToolCalls.set(callId, { name: 'ask_user_question', args: { questions }, sessionId });
      this.emitSessionEvent?.(
        { id: sessionId, cwd },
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

    if (typeof this.requestQuestion === 'function' && sessionId) {
      let failed = false;
      try {
        const rawAns = await this.requestQuestion({
          id: callId,
          requestId: callId,
          agent: { id: sessionId },
          sessionId,
          toolCallId: callId,
          questions,
          ...(reviewMeta?.planFile ? { planFile: reviewMeta.planFile } : {}),
          signal: active?.abortController?.signal,
        });
        if (!reviewMeta) return rawAns;
        const finalized = this.finalizeDshPlanReviewAnswer(rawAns, reviewMeta);
        if (finalized.approved) {
          if (record) record.planMode = false;
          if (finalized.extraNote && this.acp?.isAlive?.() && record?.acpSessionId) {
            void this.acp
              .dshSteer({
                sessionId: record.acpSessionId,
                text: `用户批准计划时的补充要求：${finalized.extraNote}`,
              })
              .catch(() => {});
          }
        }
        return finalized.answer;
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        if (synthesizedCall) {
          this.knownToolCalls.delete(callId);
          this.emitSessionEvent?.(
            { id: sessionId, cwd },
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
};
