/**
 * Paseo daemon engine (`src/engines/paseo/driver.ts`).
 *
 * Unlike the ACP engines, Paseo owns the provider process. The gateway is a `cli` client of the
 * local daemon: it creates agents, subscribes their timeline, relays permission requests to Feishu,
 * and keeps the gateway's session/event contract unchanged.
 *
 * @module src/engines/paseo/driver
 */

import { readFileSync } from 'node:fs';
import { createPaseoClient, type PaseoClientConfig } from '@getpaseo/client';
import { promptTextOf } from '../acp/prompt.js';
import { PASEO_PREFIX } from '../catalog.js';
import { resolveDefaultWorkspacePath } from '../../shared/store.js';
import type { EngineId, IEngineDriver, RewindResult, SessionProjection, TitleSnapshot } from '../../types/engine.js';
import {
  answersFromQuestionResult,
  incrementalDelta,
  modelCatalogFromSnapshot,
  modeCatalogFromSnapshot,
  normalizeQuestions,
  normalizeSelection,
  permissionResponseFromDecision,
  qualifyModel,
  selectionFromAgent,
  toolArguments,
  toolResultText,
} from './models.js';
import {
  inspectPaseoCredential,
  paseoCredentialPath,
  paseoProcessAlive,
  readPaseoDaemonInfo,
  resolvePaseoUrl,
} from './probe.js';

const EVENT_LOG_LIMIT = 2_000;

function rawAgentId(sessionId: unknown): string {
  const value = String(sessionId ?? '');
  return value.startsWith(PASEO_PREFIX) ? value.slice(PASEO_PREFIX.length) : value;
}

function publicSessionId(agentId: unknown): string {
  const value = String(agentId ?? '');
  return value.startsWith(PASEO_PREFIX) ? value : `${PASEO_PREFIX}${value}`;
}

function timeMs(value: unknown, fallback = Date.now()): number {
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function iso(value: unknown, fallback = Date.now()): string {
  return new Date(timeMs(value, fallback)).toISOString();
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function imagePartsOf(request: any): Array<{ data: string; mimeType: string }> {
  const content = Array.isArray(request?.content) ? request.content : [];
  const images: any[] = [
    ...(Array.isArray(request?.images) ? request.images : []),
    ...content.filter((part: any) => part?.type === 'image' || part?.data || part?.path),
  ];
  const out: Array<{ data: string; mimeType: string }> = [];
  for (const image of images) {
    if (!image || image.type === 'text') continue;
    let data = typeof image.data === 'string' ? image.data : '';
    const mimeType = String(image.mimeType || image.mediaType || 'image/png');
    if (!data && image.path) {
      try {
        data = readFileSync(String(image.path)).toString('base64');
      } catch {
        continue;
      }
    }
    if (data) out.push({ data, mimeType });
  }
  return out;
}

export class PaseoEngine implements IEngineDriver {
  readonly id: EngineId = 'paseo';
  sessions = new Map<string, any>();
  activeTurns = new Map<string, any>();
  turnChains = new Map<string, any>();
  loaded = false;
  log?: any;
  getConfig?: () => Record<string, any>;
  env: NodeJS.ProcessEnv;
  emitStream?: (payload: any) => void;
  emitSessionEvent?: (session: any, event: any) => void;
  requestApproval?: (request: any) => Promise<any>;
  requestQuestion?: (request: any) => Promise<any>;
  onAuthStatus?: (status: any) => void;
  onAuthCompleted?: (payload: any) => void;
  resolveWorkspacePath?: (workspaceId?: string) => Promise<string | undefined>;
  beginWorkspaceTurn?: (sessionId: string, cwd?: string) => any;
  captureWorkspaceChanges?: (sessionId: string, cwd?: string, seq?: number, options?: any) => Promise<any>;

  private seqCounter = 1;
  private client?: any;
  private api?: any;
  private connectPromise?: Promise<any>;
  private connectionFingerprint?: string;
  private providerSnapshot?: any;
  private defaultSelectionCache?: any;

  constructor(options: any = {}) {
    this.log = options.log;
    this.getConfig = options.getConfig;
    this.env = options.env ?? process.env;
    this.emitStream = options.emitStream;
    this.emitSessionEvent = options.emitSessionEvent;
    this.requestApproval = options.requestApproval;
    this.requestQuestion = options.requestQuestion;
    this.onAuthStatus = options.onAuthStatus;
    this.onAuthCompleted = options.onAuthCompleted;
    this.resolveWorkspacePath = options.resolveWorkspacePath;
    this.beginWorkspaceTurn = options.beginWorkspaceTurn;
    this.captureWorkspaceChanges = options.captureWorkspaceChanges;
  }

  async ensureLoaded(): Promise<void> {
    this.loaded = true;
  }

  async warmup(): Promise<void> {
    await this.ensureLoaded();
    await this.fetchModelCatalog().catch(() => undefined);
  }

  isProcessAlive(): boolean {
    return paseoProcessAlive(readPaseoDaemonInfo(this.env, text(this.config().paseoHome)));
  }

  hasNativeHost(): boolean {
    return false;
  }

  private config(): Record<string, any> {
    return this.getConfig?.() ?? {};
  }

  private credentialPath(): string {
    return paseoCredentialPath(this.env, text(this.config().paseoHome));
  }

  private fingerprint(): string {
    const cfg = this.config();
    return [
      resolvePaseoUrl(cfg, this.env),
      text(cfg.paseoClientId) || 'feishu-gateway',
      text(cfg.paseoPassword) || text(this.env.PASEO_PASSWORD),
      this.credentialPath(),
    ].join('\0');
  }

  private async resetConnection(): Promise<void> {
    for (const rec of this.sessions.values()) {
      try {
        rec.subscription?.();
      } catch {
        // A released subscription is already gone.
      }
      try {
        rec.queueSubscription?.();
      } catch {
        // Same for the queue listener.
      }
      rec.subscription = undefined;
      rec.queueSubscription = undefined;
      rec.agent = undefined;
    }
    const client = this.client;
    this.client = undefined;
    this.api = undefined;
    this.providerSnapshot = undefined;
    if (client) {
      await client.close?.().catch?.(() => {});
    }
  }

  /** Connect lazily: listing engines must not start a daemon connection at boot. */
  private async ensureApi(): Promise<any> {
    const fingerprint = this.fingerprint();
    if (this.api && this.connectionFingerprint === fingerprint) return this.api;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = (async () => {
      if (this.client || this.api) await this.resetConnection();
      const cfg = this.config();
      const url = resolvePaseoUrl(cfg, this.env);
      const credentialPath = this.credentialPath();
      const credential = inspectPaseoCredential({ env: this.env, config: cfg });
      if (!credential.authenticated) {
        throw new Error(credential.detail);
      }
      const clientConfig: PaseoClientConfig & { localCredential: () => string } = {
        url,
        clientId: text(cfg.paseoClientId) || 'feishu-gateway',
        ...(text(cfg.paseoPassword) || text(this.env.PASEO_PASSWORD)
          ? { password: text(cfg.paseoPassword) || text(this.env.PASEO_PASSWORD) }
          : {}),
        localCredential: () => readFileSync(credentialPath, 'utf8').trim(),
        reconnect: { enabled: true },
      };
      const client = createPaseoClient(clientConfig);
      try {
        await client.connect();
      } catch (error: any) {
        await client.close?.().catch?.(() => {});
        this.onAuthStatus?.({ authenticated: false, detail: String(error?.message ?? error) });
        throw error;
      }
      this.client = client;
      this.api = client;
      this.connectionFingerprint = fingerprint;
      this.onAuthStatus?.({ authenticated: true, detail: 'Paseo daemon 已连接' });
      return this.api;
    })().finally(() => {
      this.connectPromise = undefined;
    });
    return this.connectPromise;
  }

  private async resolveCwd(request: any = {}, record?: any): Promise<string> {
    const explicit = text(request?.cwd) || text(record?.cwd);
    if (explicit) return explicit;
    if (request?.workspaceId && this.resolveWorkspacePath) {
      const resolved = await this.resolveWorkspacePath(request.workspaceId).catch(() => undefined);
      if (resolved) return resolved;
    }
    return resolveDefaultWorkspacePath({ configured: this.config().defaultWorkspace, env: this.env });
  }

  private newRecord(agent: any, options: { external?: boolean; touched?: boolean } = {}): any {
    const selection = selectionFromAgent(agent);
    const sessionId = publicSessionId(agent.id);
    return {
      sessionId,
      agentId: String(agent.id),
      cwd: String(agent.cwd ?? ''),
      title: text(agent.title) || undefined,
      provider: selection.provider,
      model: selection.model,
      mode: text(agent.currentModeId) || undefined,
      reasoningEffort: text(agent.effectiveThinkingOptionId) || text(agent.thinkingOptionId) || undefined,
      createdAt: timeMs(agent.createdAt),
      updatedAt: timeMs(agent.updatedAt),
      messageCount: agent.lastUserMessageAt ? 1 : 0,
      contextUsedTokens: Number(agent.lastUsage?.contextWindowUsedTokens) || 0,
      contextSize: Number(agent.lastUsage?.contextWindowMaxTokens) || 0,
      events: [],
      queue: [],
      toolCalls: new Map<string, any>(),
      pendingPermissions: new Map<string, any>(),
      archived: Boolean(agent.archivedAt),
      external: options.external ?? true,
      touched: options.touched ?? false,
      activeTurn: null,
      subscription: undefined,
      queueSubscription: undefined,
      _expectedTurns: 0,
    };
  }

  private adoptAgent(agent: any, options: { external?: boolean; touched?: boolean } = {}): any {
    if (!agent?.id) return undefined;
    const sessionId = publicSessionId(agent.id);
    let record = this.sessions.get(sessionId);
    if (!record) {
      record = this.newRecord(agent, options);
      this.sessions.set(sessionId, record);
    } else {
      const selection = selectionFromAgent(agent);
      record.agentId = String(agent.id);
      record.cwd = String(agent.cwd ?? record.cwd ?? '');
      if (text(agent.title)) record.title = text(agent.title);
      if (selection.provider) record.provider = selection.provider;
      if (selection.model) record.model = selection.model;
      if (text(agent.currentModeId)) record.mode = text(agent.currentModeId);
      const effort = text(agent.effectiveThinkingOptionId) || text(agent.thinkingOptionId);
      if (effort) record.reasoningEffort = effort;
      record.createdAt = timeMs(agent.createdAt, record.createdAt);
      record.updatedAt = timeMs(agent.updatedAt, record.updatedAt);
      record.archived = Boolean(agent.archivedAt);
      record.contextUsedTokens = Number(agent.lastUsage?.contextWindowUsedTokens) || record.contextUsedTokens || 0;
      record.contextSize = Number(agent.lastUsage?.contextWindowMaxTokens) || record.contextSize || 0;
      if (!record.messageCount && agent.lastUserMessageAt) record.messageCount = 1;
      if (options.touched) record.touched = true;
      if (options.external === false) record.external = false;
    }
    if (!record.agent && this.api) record.agent = this.api.agents.ref(record.agentId);
    return record;
  }

  private async adoptBySessionId(sessionId: string): Promise<any> {
    const api = await this.ensureApi();
    const agentId = rawAgentId(sessionId);
    if (!agentId) return undefined;
    const agent = api.agents.ref(agentId);
    const refreshed = await agent.refresh().catch(() => undefined);
    const snapshot = refreshed?.agent ?? refreshed;
    if (!snapshot?.id) return undefined;
    const record = this.adoptAgent(snapshot, { external: true, touched: false });
    if (record) record.agent = agent;
    return record;
  }

  private async ensureRecord(sessionId: string): Promise<any> {
    await this.ensureLoaded();
    let record = this.sessions.get(sessionId);
    if (!record) record = await this.adoptBySessionId(sessionId);
    if (!record) {
      throw Object.assign(new Error(`Paseo session not found: ${sessionId}`), { code: 'NOT_FOUND' });
    }
    return record;
  }

  private async ensureAttached(record: any): Promise<any> {
    const api = await this.ensureApi();
    if (!record.agent) record.agent = api.agents.ref(record.agentId);
    if (record.subscription) return record.agent;
    const subscription = record.agent.timeline.subscribe((message: any) =>
      this.handleTimelineMessage(record, message),
    );
    try {
      await subscription.ready;
    } catch (error) {
      try {
        subscription();
      } catch {
        // Establishment already failed.
      }
      throw error;
    }
    record.subscription = subscription;
    try {
      record.queueSubscription = record.agent.queue.subscribe(
        (state: any) => {
          record.queue = Array.isArray(state?.items) ? state.items : [];
        },
        {
          onError: (error: unknown) =>
            this.log?.debug?.('paseo queue subscription failed', {
              sessionId: record.sessionId,
              error: String(error),
            }),
        },
      );
      const queue = await record.agent.queue.list().catch(() => undefined);
      if (Array.isArray(queue?.items)) record.queue = queue.items;
    } catch {
      // Queue is optional; timeline and prompts still work.
    }
    return record.agent;
  }

  private emitEvent(record: any, type: string, data: any): void {
    this.emitSessionEvent?.(
      { id: record.sessionId, cwd: record.cwd || process.cwd() },
      { type, seq: this.seqCounter++, data },
    );
  }

  private emitChunk(record: any, active: any, chunk: any): void {
    this.emitStream?.({
      agent: { id: record.sessionId },
      frame: { type: 'chunk', attemptId: active.attemptId, turn: 1, step: active.step, chunk },
    });
  }

  private advanceStep(record: any, active: any, clearText = true): void {
    active.step += 1;
    if (clearText) active.stepText = '';
    active.attemptId = `paseo-attempt-${Date.now()}-${active.step}`;
    this.emitStream?.({
      agent: { id: record.sessionId },
      frame: { type: 'start', attemptId: active.attemptId, turn: 1, step: active.step },
    });
  }

  private pushEvent(record: any, event: any): void {
    record.events = Array.isArray(record.events) ? record.events : [];
    record.events.push(event);
    if (record.events.length > EVENT_LOG_LIMIT) {
      record.events.splice(0, record.events.length - EVENT_LOG_LIMIT);
    }
  }

  private ensureActive(record: any, turnId?: string, announce = true): any {
    let active = record.activeTurn;
    const nextTurnId = text(turnId) || active?.turnId;
    if (active && nextTurnId && active.turnId !== nextTurnId) {
      this.finalizeTurn(record, active, 'completed');
      active = undefined;
    }
    if (active) return active;
    const id = nextTurnId || `paseo-turn-${Date.now()}`;
    active = {
      turnId: id,
      attemptId: `paseo-attempt-${Date.now()}-1`,
      step: 1,
      fullText: '',
      stepText: '',
      reasoningText: '',
      messageTexts: new Map<string, string>(),
      finalized: false,
      aborted: false,
      hadToolCalls: false,
      touchedFiles: new Set<string>(),
      abortController: new AbortController(),
      startedAt: Date.now(),
    };
    record.activeTurn = active;
    this.activeTurns.set(record.sessionId, active);
    if (announce) {
      this.emitEvent(record, 'turn/start', { turnId: id, engine: this.id });
      this.emitStream?.({
        agent: { id: record.sessionId },
        frame: { type: 'start', attemptId: active.attemptId, turn: 1, step: 1 },
      });
    }
    return active;
  }

  private finalizeTurn(record: any, active: any, kind: 'completed' | 'error' | 'aborted', message?: string): void {
    if (!active || active.finalized) return;
    active.finalized = true;
    const answer = String(active.fullText ?? '').trim();
    if (answer) {
      const data = { message: { content: [{ type: 'text', text: answer }] } };
      this.pushEvent(record, { type: 'assistant/message', data });
      this.emitEvent(record, 'assistant/message', data);
    }
    this.emitEvent(record, 'turn/end', {
      reason: {
        kind,
        ...(message ? { message } : {}),
      },
    });
    record.updatedAt = Date.now();
    if (record.activeTurn === active) {
      record.activeTurn = null;
      this.activeTurns.delete(record.sessionId);
    }
    try {
      active.abortController?.abort?.();
    } catch {
      // Already aborted.
    }
  }

  private handleTimelineMessage(record: any, message: any): void {
    const event = message?.event;
    if (!event || typeof event !== 'object') return;
    if (event.type === 'replacement') {
      for (const active of this.activeTurns.values()) {
        if (record.activeTurn === active) active.messageTexts?.clear?.();
      }
      return;
    }
    if (event.type === 'rewind') return;
    if (event.type === 'subscription_restored') {
      void record.agent?.timeline
        ?.refetch?.({ direction: 'tail', limit: 20 })
        ?.catch?.(() => undefined);
      return;
    }
    if (event.type === 'error') {
      this.log?.warn?.('paseo timeline error', {
        sessionId: record.sessionId,
        error: String(event.error ?? ''),
      });
      const active = record.activeTurn;
      if (active) {
        const note = `\n\n> _Paseo 时间线中断：${String(event.error ?? '未知错误')}_`;
        active.fullText = `${active.fullText ?? ''}${note}`;
        this.emitChunk(record, active, { type: 'text-delta', text: note });
      }
      return;
    }
    this.handleStreamEvent(record, event);
  }

  private handleStreamEvent(record: any, event: any): void {
    switch (event.type) {
      case 'turn_started': {
        if (record._expectedTurns > 0) record._expectedTurns -= 1;
        else record.messageCount = (Number(record.messageCount) || 0) + 1;
        record.updatedAt = Date.now();
        this.ensureActive(record, event.turnId, true);
        return;
      }
      case 'turn_completed': {
        const active = record.activeTurn;
        if (!active) return;
        if (event.usage) {
          record.contextUsedTokens = Number(event.usage.contextWindowUsedTokens) || record.contextUsedTokens || 0;
          record.contextSize = Number(event.usage.contextWindowMaxTokens) || record.contextSize || 0;
        }
        this.finalizeTurn(record, active, 'completed');
        return;
      }
      case 'turn_failed': {
        const active = record.activeTurn;
        this.finalizeTurn(record, active, 'error', String(event.error ?? 'Paseo turn failed'));
        return;
      }
      case 'turn_canceled': {
        const active = record.activeTurn;
        if (active) active.aborted = true;
        this.finalizeTurn(record, active, 'aborted');
        return;
      }
      case 'permission_requested':
        void this.handlePermissionRequest(record, event.request);
        return;
      case 'permission_resolved':
        record.pendingPermissions?.delete?.(event.requestId);
        return;
      case 'model_changed': {
        const selection = normalizeSelection(event.runtimeInfo?.provider, event.runtimeInfo?.model);
        if (selection.provider) record.provider = selection.provider;
        if (selection.model) record.model = selection.model;
        return;
      }
      case 'mode_changed':
        if (event.currentModeId) record.mode = String(event.currentModeId);
        return;
      case 'thinking_option_changed':
        if (event.thinkingOptionId) record.reasoningEffort = String(event.thinkingOptionId);
        return;
      case 'timeline':
        this.handleTimelineItem(record, event.item);
        return;
      default:
        return;
    }
  }

  private handleTimelineItem(record: any, item: any): void {
    if (!item || typeof item !== 'object') return;
    if (item.type === 'user_message') {
      record.updatedAt = Date.now();
      return;
    }
    if (item.type === 'reasoning') {
      const active = this.ensureActive(record);
      const previous = active.reasoningText ?? '';
      const delta = incrementalDelta(previous, item.text);
      if (!delta) return;
      active.reasoningText = String(item.text ?? '');
      this.emitChunk(record, active, { type: 'reasoning-delta', text: delta });
      return;
    }
    if (item.type === 'assistant_message') {
      const active = this.ensureActive(record);
      const key = text(item.messageId) || '__assistant__';
      const previous = active.messageTexts.get(key) ?? '';
      const delta = incrementalDelta(previous, item.text);
      active.messageTexts.set(key, String(item.text ?? ''));
      if (!delta) return;
      active.fullText = `${active.fullText ?? ''}${delta}`;
      active.stepText = `${active.stepText ?? ''}${delta}`;
      this.emitChunk(record, active, { type: 'text-delta', text: delta });
      return;
    }
    if (item.type === 'tool_call') {
      this.handleToolItem(record, item);
      return;
    }
    if (item.type === 'todo') {
      const active = this.ensureActive(record);
      const callId = `paseo-todo-${this.seqCounter}`;
      const todos = (Array.isArray(item.items) ? item.items : []).map((todo: any) => ({
        content: text(todo?.text) || text(todo?.content),
        status: text(todo?.status) || (todo?.completed ? 'completed' : 'pending'),
      }));
      if (todos.length === 0) return;
      this.emitEvent(record, 'tool/call', { callId, name: 'todo_write', arguments: { todos } });
      this.emitEvent(record, 'tool/result', {
        callId,
        name: 'todo_write',
        error: false,
        message: { toolCallId: callId, content: [] },
      });
      active.hadToolCalls = true;
      return;
    }
    if (item.type === 'error') {
      const active = this.ensureActive(record);
      const note = `\n\n> _${String(item.message ?? 'Paseo 返回错误')}_`;
      active.fullText = `${active.fullText ?? ''}${note}`;
      this.emitChunk(record, active, { type: 'text-delta', text: note });
      return;
    }
    if (item.type === 'notification') {
      this.log?.info?.('paseo notification', {
        sessionId: record.sessionId,
        level: item.level,
        message: String(item.message ?? ''),
      });
    }
  }

  private handleToolItem(record: any, item: any): void {
    const active = this.ensureActive(record);
    const callId = text(item.callId) || `paseo-tool-${this.seqCounter}`;
    const name = text(item.name) || 'tool';
    const args = toolArguments(item);
    const previous = record.toolCalls.get(callId);
    if (!previous?.started) {
      this.emitEvent(record, 'tool/call', { callId, name, arguments: args });
      this.pushEvent(record, { type: 'tool/call', data: { callId, name, arguments: args } });
      this.emitChunk(record, active, {
        type: 'block-end',
        block: { type: 'tool-call', id: callId, name },
      });
      active.hadToolCalls = true;
      record.toolCalls.set(callId, { name, args, started: true, finished: false });
    }
    const status = text(item.status) || 'running';
    if (status !== 'completed' && status !== 'failed' && status !== 'canceled') return;
    const current = record.toolCalls.get(callId);
    if (current?.finished) return;
    const content = toolResultText(item);
    const error = status === 'failed';
    this.emitEvent(record, 'tool/result', {
      callId,
      name,
      error,
      message: { toolCallId: callId, content: content ? [{ type: 'text', text: content }] : [] },
    });
    this.pushEvent(record, {
      type: 'tool/result',
      data: { callId, name, error, message: { toolCallId: callId, content: content ? [{ type: 'text', text: content }] : [] } },
    });
    record.toolCalls.set(callId, { ...current, started: true, finished: true });
    this.advanceStep(record, active, true);
  }

  private async handlePermissionRequest(record: any, request: any): Promise<void> {
    if (!request?.id || record.pendingPermissions.has(request.id)) return;
    record.pendingPermissions.set(request.id, request);
    const active = record.activeTurn;
    const signal = active?.abortController?.signal;
    try {
      if (!record.toolCalls.has(String(request.id)) && request.kind !== 'question') {
        const callId = String(request.id);
        const args = request.input && typeof request.input === 'object' ? request.input : {};
        this.emitEvent(record, 'tool/call', {
          callId,
          name: String(request.name ?? 'permission'),
          arguments: args,
        });
        record.toolCalls.set(callId, {
          name: String(request.name ?? 'permission'),
          args,
          started: true,
          finished: false,
          approvalOnly: true,
        });
      }
      let response: any;
      if (request.kind === 'question') {
        const questions = normalizeQuestions(request.input);
        if (questions.length === 0) {
          response = { behavior: 'deny', message: 'Paseo 的问题没有可展示的选项' };
        } else {
          const answer = await this.requestQuestion?.({
            id: String(request.id),
            requestId: String(request.id),
            agent: { id: record.sessionId },
            sessionId: record.sessionId,
            toolCallId: String(request.id),
            questions,
            signal,
          });
          if (!answer || answer.cancelled || (Array.isArray(answer.answers) && answer.answers.length === 0)) {
            response = { behavior: 'deny', message: '已取消' };
          } else {
            response = {
              behavior: 'allow',
              updatedInput: { answers: answersFromQuestionResult(questions, answer) },
            };
          }
        }
      } else {
        const decision = await this.requestApproval?.({
          agent: { id: record.sessionId },
          sessionId: record.sessionId,
          toolName: String(request.name ?? request.kind ?? 'permission'),
          callId: String(request.id),
          args: request.input && typeof request.input === 'object' ? request.input : {},
          reason: text(request.title) || text(request.description) || undefined,
          signal,
        });
        response = permissionResponseFromDecision(decision, request);
      }
      await record.agent.respondToPermission({ requestId: String(request.id), response });
    } catch (error: any) {
      this.log?.warn?.('paseo permission request failed', {
        sessionId: record.sessionId,
        requestId: request.id,
        error: String(error?.message ?? error),
      });
      await record.agent
        .respondToPermission({
          requestId: String(request.id),
          response: { behavior: 'deny', message: '审批通道不可用' },
        })
        .catch(() => undefined);
    } finally {
      record.pendingPermissions.delete(request.id);
    }
  }

  async create(request: any = {}): Promise<{ sessionId: string }> {
    await this.ensureLoaded();
    const api = await this.ensureApi();
    const resume = text(request.resumeSessionId) || text(request.adapterSessionId) || text(request.sessionId);
    if (resume) {
      const record = await this.adoptBySessionId(publicSessionId(rawAgentId(resume)));
      if (record) {
        await this.ensureAttached(record).catch(() => undefined);
        return { sessionId: record.sessionId };
      }
    }
    const cwd = await this.resolveCwd(request);
    const defaults = await this.defaultSelection();
    const selection = normalizeSelection(
      request.provider || this.config().paseoDefaultProvider || defaults.provider,
      request.model || this.config().paseoDefaultModel || defaults.model,
    );
    const provider = qualifyModel(selection.provider, selection.model);
    if (!provider) throw new Error('Paseo 没有可用的模型，请先在 Paseo 里启用一个 provider');
    const agent = await api.agents.create({
      config: {
        provider,
        ...(text(request.mode || request.agentPreset) ? { modeId: text(request.mode || request.agentPreset) } : {}),
        ...(text(request.reasoningEffort) ? { thinkingOptionId: text(request.reasoningEffort) } : {}),
      },
      cwd,
      ...(text(request.title) ? { title: text(request.title) } : {}),
    });
    const record = this.adoptAgent(
      {
        ...(agent.current?.() ?? {}),
        id: agent.id,
        cwd: agent.cwd ?? cwd,
        provider: selection.provider,
        model: selection.model,
        title: text(request.title) || agent.current?.()?.title,
      },
      { external: false, touched: true },
    );
    record.agent = agent;
    record.cwd = cwd;
    record.provider = selection.provider;
    record.model = selection.model;
    await this.ensureAttached(record).catch((error) => {
      this.log?.warn?.('paseo timeline subscribe failed after create', {
        sessionId: record.sessionId,
        error: String(error?.message ?? error),
      });
    });
    return { sessionId: record.sessionId };
  }

  async prompt(request: any = {}, signal?: AbortSignal, onPromptTurn?: (queued?: boolean) => void): Promise<any> {
    const sessionId = String(request?.sessionId ?? '');
    const record = await this.ensureRecord(sessionId);
    await this.ensureAttached(record);
    onPromptTurn?.(Boolean(record.activeTurn));
    if (signal?.aborted) throw new Error('Paseo 消息提交已取消');
    const prompt = promptTextOf(request) || '请继续';
    const images = imagePartsOf(request);
    record.touched = true;
    record.updatedAt = Date.now();
    record._expectedTurns = (Number(record._expectedTurns) || 0) + 1;
    const selection = record.pendingSelection;
    try {
      if (selection) {
        await this.client.switchAgentProvider(record.agentId, {
          provider: selection.provider,
          model: selection.model || null,
          ...(selection.thinkingOptionId ? { thinkingOptionId: selection.thinkingOptionId } : {}),
          text: prompt,
          ...(images.length ? { images } : {}),
          activeTurnBehavior: 'queue',
        });
        record.pendingSelection = undefined;
        record.provider = selection.provider;
        record.model = selection.model;
        if (selection.thinkingOptionId) record.reasoningEffort = selection.thinkingOptionId;
      } else {
        await record.agent.send(prompt, {
          activeTurnBehavior: request.autoSteer === true ? 'steer' : 'queue',
          ...(images.length ? { images } : {}),
        });
      }
    } catch (error) {
      record._expectedTurns = Math.max(0, (Number(record._expectedTurns) || 1) - 1);
      throw error;
    }
    record.messageCount = (Number(record.messageCount) || 0) + 1;
    this.pushEvent(record, { type: 'user/message', data: { content: [{ type: 'text', text: prompt }] } });
    const turnId = record.activeTurn?.turnId || `paseo-turn-${Date.now()}`;
    return { accepted: true, turnId };
  }

  abort(sessionId: string): boolean {
    const record = this.sessions.get(sessionId);
    if (!record) return false;
    try {
      record.activeTurn?.abortController?.abort?.();
    } catch {
      // Already aborted.
    }
    for (const [requestId] of record.pendingPermissions ?? []) {
      void record.agent
        ?.respondToPermission?.({
          requestId,
          response: { behavior: 'deny', message: '已中止' },
        })
        ?.catch?.(() => undefined);
    }
    record.pendingPermissions?.clear?.();
    if (this.client && record.agentId) {
      void this.client.cancelAgent(record.agentId).catch((error: any) => {
        this.log?.warn?.('paseo cancelAgent failed', {
          sessionId,
          error: String(error?.message ?? error),
        });
      });
    }
    return true;
  }

  async inspect(sessionId: string): Promise<any> {
    return this.observeSession(sessionId);
  }

  private projectionOf(record: any): SessionProjection {
    return {
      sessionId: record.sessionId,
      title: record.title,
      cwd: record.cwd,
      updatedAt: iso(record.updatedAt),
      createdAt: iso(record.createdAt, record.updatedAt),
      messageCount: Number(record.messageCount) || 0,
      activeTurnId: record.activeTurn?.turnId ?? null,
      archived: Boolean(record.archived),
      external: Boolean(record.external && !record.touched),
      touched: Boolean(record.touched),
      model: record.model,
      provider: record.provider,
    };
  }

  async projections(): Promise<SessionProjection[]> {
    await this.ensureLoaded();
    try {
      const api = await this.ensureApi();
      const listed = await api.agents.list({
        filter: {
          includeArchived: false,
          includeInternal: false,
          includeBackground: false,
        },
        page: { limit: 200 },
      });
      for (const entry of listed?.entries ?? []) {
        if (entry?.agent?.id) this.adoptAgent(entry.agent, { external: true, touched: false });
      }
    } catch (error: any) {
      this.log?.debug?.('paseo agents.list failed; using cached sessions', {
        error: String(error?.message ?? error),
      });
    }
    return [...this.sessions.values()]
      .filter((record) => !record.archived)
      .map((record) => this.projectionOf(record));
  }

  queuedMessages(sessionId: string): any[] {
    const record = this.sessions.get(sessionId);
    if (!record) return [];
    if (!Array.isArray(record.queue) && record.agent) {
      void record.agent.queue
        ?.list?.()
        ?.then((state: any) => {
          record.queue = Array.isArray(state?.items) ? state.items : [];
        })
        ?.catch?.(() => undefined);
      return [];
    }
    return (record.queue ?? []).map((item: any) => ({
      id: String(item.id),
      text: String(item.text ?? ''),
      content: [{ type: 'text', text: String(item.text ?? '') }],
    }));
  }

  async rename(sessionId: string, title: string): Promise<any> {
    const record = await this.ensureRecord(sessionId);
    const next = text(title);
    if (!next || !this.client) return;
    await this.client.updateAgent(record.agentId, { name: next });
    record.title = next;
    record.updatedAt = Date.now();
    this.emitEvent(record, 'session/title', { title: next, source: 'manual' });
    return { title: next };
  }

  async archive(sessionId: string): Promise<any> {
    const record = await this.ensureRecord(sessionId);
    this.abort(sessionId);
    await record.agent.archive();
    record.archived = true;
    record.updatedAt = Date.now();
    return { archived: true };
  }

  async unarchive(sessionId: string): Promise<any> {
    const record = this.sessions.get(sessionId);
    if (!record) return { unarchived: false };
    return { unarchived: false, reason: 'Paseo 的归档需要在 Paseo 客户端恢复' };
  }

  async selectModel(sessionId: string, selection: any): Promise<any> {
    const record = await this.ensureRecord(sessionId);
    const provider = text(selection?.provider) || record.provider;
    const model = text(selection?.model) || record.model;
    const effort = text(selection?.reasoningEffort);
    if (!provider || !model) return { selected: undefined };
    if (!record.provider || provider === record.provider) {
      if (this.client && model !== record.model) {
        await this.client.setAgentModel(record.agentId, model);
      }
      if (this.client && effort) {
        await this.client.setAgentThinkingOption(record.agentId, effort).catch(() => undefined);
      }
      record.provider = provider;
      record.model = model;
      if (effort) record.reasoningEffort = effort;
      record.pendingSelection = undefined;
    } else {
      record.pendingSelection = { provider, model, thinkingOptionId: effort || undefined };
      record.provider = provider;
      record.model = model;
      if (effort) record.reasoningEffort = effort;
    }
    record.updatedAt = Date.now();
    return {
      selected: {
        provider,
        model,
        ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
      },
    };
  }

  defaultModelSelection(): any {
    const cfg = this.config();
    if (text(cfg.paseoDefaultProvider) && text(cfg.paseoDefaultModel)) {
      return { provider: text(cfg.paseoDefaultProvider), model: text(cfg.paseoDefaultModel) };
    }
    return this.defaultSelectionCache;
  }

  private async defaultSelection(): Promise<any> {
    const configured = this.defaultModelSelection();
    if (configured?.provider && configured?.model) return configured;
    const catalog = await this.fetchModelCatalog().catch(() => undefined);
    return catalog?.default ?? { provider: '', model: '' };
  }

  async fetchModelCatalog(sessionId?: string): Promise<any> {
    const api = await this.ensureApi();
    const record = sessionId ? this.sessions.get(sessionId) : undefined;
    const cwd = record?.cwd;
    let snapshot = await api.providers.snapshot(cwd ? { cwd } : undefined);
    if (!Array.isArray(snapshot?.entries) || snapshot.entries.length === 0) {
      snapshot = await api.providers
        .waitForReady({ ...(cwd ? { cwd } : {}), timeoutMs: 8_000 })
        .catch(() => snapshot);
    }
    this.providerSnapshot = snapshot;
    const cfg = this.config();
    const catalog = modelCatalogFromSnapshot(snapshot, {
      provider: text(cfg.paseoDefaultProvider),
      model: text(cfg.paseoDefaultModel),
    });
    this.defaultSelectionCache = catalog.default;
    return catalog;
  }

  modeCatalog(): any[] {
    return modeCatalogFromSnapshot(this.providerSnapshot, this.defaultSelectionCache?.provider);
  }

  async selectMode(sessionId: string, modeId: string): Promise<any> {
    const record = await this.ensureRecord(sessionId);
    if (!this.client || !text(modeId)) return;
    await this.client.setAgentMode(record.agentId, text(modeId));
    record.mode = text(modeId);
    record.updatedAt = Date.now();
  }

  async updateQueue(request: any = {}): Promise<any> {
    const sessionId = String(request?.sessionId ?? '');
    const record = await this.ensureRecord(sessionId);
    const action = typeof request?.action === 'object' ? request.action : { kind: request?.action };
    const kind = text(action?.kind);
    const itemId = text(request?.itemId) || text(action?.itemId);
    const item = (record.queue ?? []).find((queued: any) => String(queued.id) === itemId);
    if (!item || !itemId) {
      throw Object.assign(new Error('排队消息不存在或已开始执行'), { code: 'session/queue-item-not-found' });
    }
    if (kind === 'remove') {
      await record.agent.queue.withdraw(itemId);
    } else if (kind === 'steer' || kind === 'edit') {
      const withdrawn = await record.agent.queue.withdraw(itemId);
      if (!withdrawn?.withdrawn) {
        throw Object.assign(new Error('排队消息不存在或已开始执行'), { code: 'session/queue-item-not-found' });
      }
      const nextText = text(action?.text) || text(item.text);
      await record.agent.send(nextText, {
        activeTurnBehavior: kind === 'steer' ? 'steer' : 'queue',
      });
    }
    const queue = await record.agent.queue.list().catch(() => undefined);
    if (Array.isArray(queue?.items)) record.queue = queue.items;
    return { prompts: this.queuedMessages(sessionId) };
  }

  async observeSession(sessionId: string): Promise<any> {
    const record = await this.ensureRecord(sessionId);
    try {
      const refreshed = await record.agent.refresh().catch(() => undefined);
      if (refreshed?.agent) this.adoptAgent(refreshed.agent);
    } catch {
      // A cached record is still a valid observation.
    }
    const selection = {
      provider: record.provider,
      model: record.model,
      ...(record.model ? { modelName: record.model } : {}),
      ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
    };
    const usedTokens = Number(record.contextUsedTokens) || 0;
    const contextWindow = Number(record.contextSize) || 0;
    return {
      header: {
        cwd: record.cwd,
        createdAt: iso(record.createdAt),
        updatedAt: iso(record.updatedAt),
        title: record.title,
      },
      projections: {
        values: {
          agentPreset: record.mode || '',
          contextPressure: {
            projectedTokens: usedTokens,
            pressureTokens: usedTokens,
            contextWindow,
          },
          modelSelection: { next: selection, lastUsed: selection },
        },
      },
      cwd: record.cwd,
      createdAt: iso(record.createdAt),
      updatedAt: iso(record.updatedAt),
      messageCount: Number(record.messageCount) || 0,
      activeTurnId: record.activeTurn?.turnId,
      model: record.model,
      provider: record.provider,
      engine: this.id,
      totalTokens: usedTokens,
      archived: Boolean(record.archived),
      external: Boolean(record.external && !record.touched),
    };
  }

  async readTitleSnapshots(sessionIds: string[] = []): Promise<TitleSnapshot[]> {
    const rows: TitleSnapshot[] = [];
    for (const sessionId of sessionIds) {
      let record = this.sessions.get(sessionId);
      if (!record) {
        record = await this.adoptBySessionId(sessionId).catch(() => undefined);
      }
      if (!record) continue;
      rows.push({
        sessionId,
        title: record.title,
        cwd: record.cwd,
        updatedAt: Number(record.updatedAt) || Date.now(),
        status: 'fulfilled',
        value: { session: { id: sessionId }, title: { title: record.title } },
      });
    }
    return rows;
  }

  async compactSession(): Promise<any> {
    throw Object.assign(new Error('Paseo 会话请在 Paseo 客户端里执行上下文压缩'), { code: 'unsupported' });
  }

  async rewindSession(
    sessionId: string,
    { steps = 1, targetTurnIndex, restoreFiles = true }: any = {},
  ): Promise<RewindResult> {
    const record = await this.ensureRecord(sessionId);
    const timeline = await record.agent.timeline
      .refetch({ direction: 'tail', limit: 300 })
      .catch(() => undefined);
    const users = (Array.isArray(timeline?.entries) ? timeline.entries : [])
      .map((entry: any) => ({
        messageId: text(entry?.item?.messageId),
        turnId: text(entry?.turnId),
      }))
      .filter((entry: any) => entry.messageId);
    if (users.length === 0) {
      return { rewound: false, sessionId, reason: '这个 Paseo 会话还没有可回退的消息锚点。' };
    }
    const index =
      typeof targetTurnIndex === 'number' && targetTurnIndex >= 0 && targetTurnIndex < users.length
        ? targetTurnIndex
        : Math.max(0, users.length - Math.max(1, Number(steps) || 1));
    const anchor = users[index];
    if (!anchor?.messageId || !this.client) {
      return { rewound: false, sessionId, reason: '找不到 Paseo 的回退锚点。' };
    }
    this.abort(sessionId);
    await this.turnChains.get(sessionId)?.catch?.(() => undefined);
    const mode = restoreFiles ? 'both' : 'conversation';
    try {
      await this.client.rewindAgent(record.agentId, anchor.messageId, mode);
      record.messageCount = Math.max(0, (Number(record.messageCount) || 0) - (users.length - index));
      record.updatedAt = Date.now();
      return {
        rewound: true,
        sessionId,
        restoredFiles: 0,
        nativeFileRestore: mode !== 'conversation',
      };
    } catch (error: any) {
      return {
        rewound: false,
        sessionId,
        reason: `Paseo 回退失败：${String(error?.message ?? error).slice(0, 160)}`,
      };
    }
  }

  dispose(): void {
    for (const record of this.sessions.values()) {
      try {
        record.subscription?.();
      } catch {
        // Already released.
      }
      try {
        record.queueSubscription?.();
      } catch {
        // Already released.
      }
    }
    const client = this.client;
    this.client = undefined;
    this.api = undefined;
    void client?.close?.().catch?.(() => {});
  }
}
