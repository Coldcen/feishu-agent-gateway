/**
 * Standalone Multi-Agent Gateway Server (Zero Web UI + ACP Dual-Engine + Feishu Card Control)
 *
 * Bridges Feishu WebSocket directly to local ACP Agent engines (`DeepSeek Harness` & `Cursor`)
 * with built-in standalone host services (`workspaceRegistry`, `workspaceChanges`, `agentPresets`,
 * `sessionSkillCatalog`) and automatic browser-jump Feishu app binding on first launch.
 *
 * @module gateway/server
 */

import { EventEmitter } from 'node:events';

import { apply } from '../index.js';
import { createPermissionSyncLink, inspectBotPermissions } from '../channels/feishu/bind/session.js';
import { updateCard, welcomeCard } from '../channels/feishu/cards/index.js';
import { FeishuOpenApi } from '../channels/feishu/client/open-api/index.js';
import { channelFor } from '../channels/feishu/client/connection.js';
import { ENGINE_IDS, engineMeta } from '../engines/catalog.js';
import { AgentDetector } from '../engines/detector.js';
import { diagnose } from '../shared/doctor.js';
import { createLogger, setLogBuild } from '../shared/log.js';
import { formatTriage, parseWindow, readLogTail, triageLog } from './log-triage.js';
import { openState, resolveDefaultWorkspacePath } from '../shared/store.js';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_STATE_DIR,
  ensureGatewayCredentials,
  loadGatewayConfig,
  saveGatewayConfig,
} from './bootstrap.js';
import {
  ensureAgentEnvironment,
  getDaemonStatus,
  installDaemon,
  readDaemonLogs,
  startDaemon,
  stopDaemon,
  uninstallDaemon,
} from './daemon.js';
import { createGatewayHostServices } from './services.js';
import { createTelemetry } from './telemetry.js';
import { ReloadSupervisor, runPreFlightCheck, STABLE_UPTIME_MS } from './supervisor.js';
import {
  createUpdateStateStore,
  readLegacyDailyUpdateCheckDate,
} from './update-state.js';
import {
  checkForUpdate,
  clearPendingUpdateCard,
  confirmPendingPackageUpdate,
  getLocalVersionInfo,
  peekPendingUpdateCard,
  performUpdate,
  readPendingPackageUpdate,
  ROOT_DIR,
  savePendingUpdateCard,
  triggerGatewayReload,
} from './updater.js';
import { removeEngineLeftovers } from '../shared/engine-leftovers.js';
import { uninstallGatewaySkills } from '../shared/skill-install.js';
import { applyToolchainPath } from '../shared/toolchain.js';

const AUTO_UPDATE_INTERVAL_MS = 5 * 60 * 1000;
const DAILY_UPDATE_NOTIFY_HOUR = 11;

function formatLocalDateKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function msUntilNextDailyHour(targetHour = DAILY_UPDATE_NOTIFY_HOUR, now = new Date()) {
  const next = new Date(now.getTime());
  next.setHours(targetHour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return Math.max(1_000, next.getTime() - now.getTime());
}

/**
 * Standalone Cordis-compatible Host Context for the Multi-Agent Gateway.
 */
export class GatewayHostContext {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {string} [options.stateDir]
   * @param {Record<string, any>} options.config
   * @param {any} [options.root]
   * @param {(patch: Record<string, any>) => Promise<Record<string, any>>} options.onUpdateConfig
   */
  constructor({ stateDir = DEFAULT_STATE_DIR, config, root, onUpdateConfig }: any) {
    this.stateDir = stateDir;
    this.config = config;
    this.root = root || this;
    this.shuttingDown = false;
    this.onUpdateConfig = onUpdateConfig;
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(100);
    this.listeners = new Map<any, any>();
    this.disposers = [];
    this.services = new Map<any, any>();
    this.engineHub = undefined;
    this.sessionController = undefined;
    this.sessionQuery = undefined;
    this.agentPresets = undefined;
    this.workspaceRegistry = undefined;
    this.workspaceChanges = undefined;
    this.sessionSkillCatalog = undefined;
    this.replies = undefined;
    this.inbound = undefined;
    this.outbound = undefined;
    this.hitl = undefined;
    this.connection = undefined;
    this.commands = undefined;

    this.baseDir = stateDir;
    this.scope = {
      uid: 'feishu-gateway',
      config: this.config,
      runtime: { uid: 'feishu-gateway' },
    };

    const hostServices = createGatewayHostServices({
      getEngineHub: () => this.engineHub,
      getConfig: () => this.config,
    });
    for (const [name, svc] of Object.entries((hostServices) as Record<string, any>)) {
      this.services.set(name, svc);
    }

    // Settings service so /engine default or bind flows can persist config changes
    const settingsService = {
      describe: () => this.config,
      configure: () => () => {},
      mutate: async (_ns, ops) => {
        const patch: Record<string, any> = {};
        for (const op of ops) {
          if (op.op === 'set' && Array.isArray(op.path) && op.path.length === 1) {
            patch[op.path[0]] = op.value;
          }
        }
        this.config = await this.onUpdateConfig(patch);
      },
    };
    this.services.set('settings', settingsService);
    this.settings = settingsService;
  }

  logger(name) {
    const prefix = `[${name}]`;
    return {
      info: (msg, ...args) => console.log(new Date().toISOString(), 'INFO', prefix, msg, ...args),
      warn: (msg, ...args) => console.warn(new Date().toISOString(), 'WARN', prefix, msg, ...args),
      error: (msg, ...args) => console.error(new Date().toISOString(), 'ERROR', prefix, msg, ...args),
      debug: (msg, ...args) => {
        if (process.env.DEBUG) console.debug(new Date().toISOString(), 'DEBUG', prefix, msg, ...args);
      },
    };
  }

  get(name) {
    if (name === 'sessionController' && this.sessionController) return this.sessionController;
    if (name === 'sessionQuery' && this.sessionQuery) return this.sessionQuery;
    if (name === 'agentPresets' && this.agentPresets) return this.agentPresets;
    if (name === 'workspaceRegistry' && this.workspaceRegistry) return this.workspaceRegistry;
    if (name === 'workspaceChanges' && this.workspaceChanges) return this.workspaceChanges;
    if (name === 'sessionSkillCatalog' && this.sessionSkillCatalog) return this.sessionSkillCatalog;
    return this.services.get(name);
  }

  inject(deps, callback) {
    const allPresent = Array.isArray(deps) ? deps.every((d) => Boolean(this.get(d))) : true;
    if (allPresent && typeof callback === 'function') {
      const disposeFn = callback(this);
      if (typeof disposeFn === 'function') {
        this.disposers.push(disposeFn);
      }
    }
    return () => {};
  }

  effect(callback) {
    if (typeof callback === 'function') {
      const disposeFn = callback();
      if (typeof disposeFn === 'function') {
        this.disposers.push(disposeFn);
      }
    }
    return () => {};
  }

  /**
   * Register an event listener, supporting `{ prepend: true }` and Cordis waterfall `next()`.
   */
  on(event, listener, options) {
    if (event === 'dispose') {
      this.disposers.push(listener);
      return () => {
        const idx = this.disposers.indexOf(listener);
        if (idx >= 0) this.disposers.splice(idx, 1);
      };
    }

    let list = this.listeners.get(event);
    if (!list) {
      list = [];
      this.listeners.set(event, list);
    }
    if (options?.prepend) {
      list.unshift(listener);
    } else {
      list.push(listener);
    }

    return () => {
      const arr = this.listeners.get(event);
      if (!arr) return;
      const idx = arr.indexOf(listener);
      if (idx >= 0) arr.splice(idx, 1);
    };
  }

  /**
   * Emit an event across all registered listeners, supporting both multi-arg broadcast
   * (`(session, event)`) and Cordis waterfall `next()` (`approval/request`).
   */
  emit(event, ...args) {
    const list = [...(this.listeners.get(event) ?? [])];
    if (list.length === 0) return undefined;

    let idx = 0;
    const dispatch = () => {
      if (idx >= list.length) return undefined;
      const fn = list[idx++];
      return fn(...args, dispatch);
    };
    return dispatch();
  }

  async dispose() {
    while (this.disposers.length > 0) {
      const fn = this.disposers.pop();
      try {
        await fn?.();
      } catch {
        // Ignore disposal errors
      }
    }
  }
}

/**
 * Standalone Multi-Agent Gateway Server.
 */
export class GatewayServer {
  [key: string]: any;
  /**
   * @param {object} [options]
   * @param {string} [options.stateDir]
   * @param {string} [options.configPath]
   * @param {Record<string, any>} [options.initialConfig]
   */
  constructor(options: any = {}) {
    this.stateDir = options.stateDir || DEFAULT_STATE_DIR;
    this.configPath = options.configPath || DEFAULT_CONFIG_PATH;
    this.config = options.initialConfig || null;
    this.ctx = null;
    this.autoUpdateTimer = null;
    this.initialUpdateCheckTimer = null;
    this.updateCheckInFlight = null;
    this.lastNotifiedBuildId = '';
    this.lastDailyCheckDate = '';
    this.updateState = createUpdateStateStore(this.stateDir);
    this.log = createLogger('info');
    this.onlineEngines = [];
    this.telemetry = createTelemetry({
      stateDir: this.stateDir,
      log: this.log,
      context: () => {
        const local = getLocalVersionInfo();
        return {
          config: this.config,
          openApi: this.ctx?.openApi ?? this.ctx?.commands?.groups?.openApi,
          version: local.version,
          buildId: local.buildId,
          engines: this.onlineEngines,
        };
      },
    });
  }

  /**
   * Persist partial config updates and reload the gateway if credentials changed.
   *
   * @param {Record<string, any>} patch
   */
  async updateConfig(patch) {
    const current = this.config || (await loadGatewayConfig(this.configPath));
    const prevAppId = current.appId;
    const prevSecret = current.appSecret;
    const next = { ...current, ...patch };
    await saveGatewayConfig(this.configPath, next);
    this.config = next;
    if (this.ctx) {
      this.ctx.config = next;
      if (this.ctx.scope) this.ctx.scope.config = next;
    }
    if ((patch.appId && patch.appId !== prevAppId) || (patch.appSecret && patch.appSecret !== prevSecret)) {
      await this.reloadPlugin();
    }
    return next;
  }

  async reloadPlugin() {
    if (this.ctx) {
      await this.ctx.dispose();
    }
    const hostCtx = new GatewayHostContext({
      stateDir: this.stateDir,
      config: this.config,
      root: this,
      onUpdateConfig: (patch) => this.updateConfig(patch),
    });
    await apply(hostCtx, this.config);
    this.ctx = hostCtx.engineHub?.ctx ?? hostCtx;
    void this.settleOrphanedAdoptedCards();
  }

  /**
   * Settle any cards adopted from `live-cards.json` whose previous worker process died before
   * finishing the turn. In standalone gateway mode, engine subprocesses (`cursor-agent` / `dsh`)
   * belong to the worker process; if no turn is active in this worker for that session, no more
   * frames can arrive. Waits until the Feishu channel is connected before finalizing so CardKit
   * writes do not fail with `Feishu 连接尚未就绪`.
   */
  async settleOrphanedAdoptedCards() {
    const targetCtx = this.ctx;
    const replies = targetCtx?.replies;
    const hub = targetCtx?.engineHub;
    if (!(replies?.active instanceof Map) || replies.active.size === 0) return;

    let hasCandidates = false;
    for (const state of replies.active.values()) {
      if (state?.adoptedAt && !state.adoptedFrames && !hub?.isTurnActive?.(state.sessionId)) {
        hasCandidates = true;
        break;
      }
    }
    if (!hasCandidates) return;

    if (targetCtx?.connection) {
      await channelFor(targetCtx.connection, 15_000).catch(() => undefined);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !this.shuttingDown && this.ctx === targetCtx) {
        const ch = targetCtx.connection.channel;
        if (ch?.rawClient || (targetCtx.connection.state && targetCtx.connection.state !== 'connecting')) {
          break;
        }
        await new Promise<any>((r) => setTimeout(r, 150));
      }
    }
    if (this.ctx !== targetCtx || this.shuttingDown) return;

    for (const [conversationKey, state] of [...replies.active.entries()]) {
      if (!state?.adoptedAt || state.adoptedFrames > 0 || state.finished) continue;
      if (hub?.isTurnActive?.(state.sessionId)) continue;
      const hasAnswer = Boolean(state.answer && state.answer.trim().length > 0);
      this.log.info('收敛上一网关进程遗留的流式卡片', {
        conversationKey,
        cardId: state.cardId,
        sessionId: state.sessionId,
        outcome: hasAnswer ? 'completed' : 'interrupted',
      });
      if (hasAnswer) {
        replies.finalize(conversationKey, { reason: 'completed' });
      } else {
        replies.finalize(conversationKey, {
          reason: state.prompt ? 'error' : 'aborted',
          errorText: state.prompt ? '网关已重启或热更新，上一轮执行中断，可点击下方重试。' : undefined,
        });
      }
    }
  }

  /**
   * After startup, flush any pending `/update` card from before the restart and send a
   * one-time welcome card to the bound owner on first bind.
   *
   * @param {Record<string, any>} [engineStatuses]
   */
  async runPostBootHooks(engineStatuses: any = {}) {
    const pending = await peekPendingUpdateCard(this.stateDir);
    if (pending?.messageId || pending?.chatId) {
      const ch = await channelFor(this.ctx?.connection, 15_000);
      if (ch) {
        const local = getLocalVersionInfo();
        const completedScope =
          typeof pending.chatId === 'string' && pending.chatId.startsWith('oc_')
            ? { conversationKey: pending.chatId }
            : {};
        const openApi = this.ctx?.openApi ?? this.ctx?.commands?.groups?.openApi;
        const permissions = await inspectBotPermissions({
          openApi,
          config: this.config,
        }).catch(() => undefined);
        let permUrl: string | undefined;
        const hasMissingDefaultPerms =
          permissions?.inspected === true && permissions.allDefaultGranted === false;
        if (hasMissingDefaultPerms) {
          try {
            const syncLink = await createPermissionSyncLink({
              config: this.config,
              log: this.log,
              onPersist: async (patch) => {
                await this.updateConfig(patch);
                void openApi?.syncBotCustomMenu?.({ force: true }).catch(() => {});
                void this.ctx?.commands?.syncPanel?.({}).catch(() => {});
              },
            });
            permUrl = syncLink?.url;
          } catch {}
        }
        const baseNote = pending.autoTriggered
          ? `检测到新版本，已为您自动更新至 v${local.buildId}（多引擎与 / 技能菜单已同步）`
          : `已成功更新至 v${local.buildId}（多引擎与 / 技能菜单已同步）`;
        const completedCard = updateCard({
          hasUpdate: false,
          completed: true,
          currentVersion: local.version,
          currentBuildId: local.buildId,
          latestVersion: local.version,
          latestBuildId: local.buildId,
          notes: pending.notes || local.notes,
          autoUpdate: this.config?.autoUpdate === true,
          scope: completedScope,
          ...(hasMissingDefaultPerms
            ? {
                showPermissions: true,
                permissions,
                ...(permUrl ? { permUrl } : {}),
              }
            : {}),
          note: hasMissingDefaultPerms
            ? `${baseNote} · 检测到当前机器人有 ${permissions.defaultMissingScopes.length} 项新功能权限待开通，点击下方按钮一键确认后即可自动创建单聊自定义菜单`
            : baseNote,
          noteTone: 'success',
        });
        let delivered = false;
        try {
          if (pending.messageId) {
            try {
              await ch.updateCard(pending.messageId, completedCard);
              delivered = true;
            } catch (updateErr) {
              if (pending.chatId) {
                await ch.send(pending.chatId, { card: completedCard });
                delivered = true;
              } else {
                throw updateErr;
              }
            }
          } else if (pending.chatId) {
            await ch.send(pending.chatId, { card: completedCard });
            delivered = true;
          }
          if (delivered) {
            await clearPendingUpdateCard(this.stateDir);
            this.log.info('已回写飞书热更新完成卡片', {
              messageId: pending.messageId || '(new-card)',
              chatId: pending.chatId,
              buildId: local.buildId,
            });
          }
        } catch (err) {
          this.log.warn('回写飞书热更新完成卡片失败', { error: String(err?.message ?? err) });
        }
      }
    }

    const ownerOpenId = String(this.config?.boundOwnerOpenId ?? '').trim();
    const appId = String(this.config?.appId ?? '').trim();
    if (
      ownerOpenId.startsWith('ou_') &&
      appId &&
      this.config?.welcomeCardSentAppId !== appId
    ) {
      const ch = await channelFor(this.ctx?.connection, 15_000);
      if (ch) {
        const local = getLocalVersionInfo();
        try {
          await ch.send(ownerOpenId, {
            card: welcomeCard({
              botName: ch.botIdentity?.name,
              version: local.buildId,
              defaultEngine: this.config?.defaultEngine || 'dsh',
              defaultWorkspace: resolveDefaultWorkspacePath({ configured: this.config?.defaultWorkspace }),
              engines: engineStatuses,
            }),
          });
          await this.updateConfig({ welcomeCardSentAppId: appId });
          this.log.info('已向扫码管理员发送首次飞书欢迎卡片', { ownerOpenId, appId });
        } catch (err) {
          this.log.warn('发送首次飞书欢迎卡片失败', { error: String(err?.message ?? err) });
        }
      }
    }
  }

  /**
   * Resolve the target Feishu recipient (`ou_...` or P2P `oc_...`) for update notifications.
   *
   * @returns {string}
   */
  resolveUpdateNotifyTarget() {
    const ownerOpenId = String(this.config?.boundOwnerOpenId ?? '').trim();
    if (ownerOpenId.startsWith('ou_')) return ownerOpenId;

    if (Array.isArray(this.config?.defaultMembers)) {
      const firstMember = this.config.defaultMembers
        .map((m) => String(m ?? '').trim())
        .find((m) => m.startsWith('ou_'));
      if (firstMember) return firstMember;
    }

    const state = this.ctx?.commands?.state;
    if (state && typeof state.all === 'function') {
      const groups = typeof state.allGroups === 'function' ? state.allGroups() : {};
      const allBindings = state.all() || {};
      for (const [chatId, binding] of Object.entries((allBindings) as Record<string, any>)) {
        const ownerId = String(binding?.ownerId ?? '').trim();
        if (ownerId.startsWith('ou_')) return ownerId;
        if (chatId.startsWith('oc_') && !groups[chatId]) return chatId;
      }
    }
    return '';
  }

  /**
   * Perform a single background update check.
   * - When `autoUpdate` is `false` (default): sends an interactive notification card so the user
   *   can click「立即更新」at their convenience (once per `latestBuildId`).
   * - When `autoUpdate` is `true` (user opted in): notifies the user that an automatic update is
   *   starting, downloads & applies the update while idle, and updates the notification card once
   *   the new worker finishes booting.
   */
  async checkAndHandleUpdate(options: any = {}) {
    if (this.updateCheckInFlight) {
      return this.updateCheckInFlight;
    }
    const run = (async () => {
      const releaseLease = await this.updateState.acquireLease();
      if (!releaseLease) return { checked: false, skipped: 'update_check_locked' };
      try {
        return await this._checkAndHandleUpdateInner(options);
      } finally {
        await releaseLease();
      }
    })().finally(() => {
      if (this.updateCheckInFlight === run) {
        this.updateCheckInFlight = null;
      }
    });
    this.updateCheckInFlight = run;
    return run;
  }

  /**
   * Tell the user once per release that it needs a newer Node.js, instead of skipping it silently.
   * The marker differs from the plain build id so the normal update card still fires after Node is upgraded.
   *
   * @param {Record<string, any>} check
   */
  async notifyNodeBlockedUpdate(check) {
    const marker = `node-blocked:${check.latestBuildId}`;
    const persisted = String(this.config?.notifiedUpdateBuildId ?? '').trim();
    if (this.lastNotifiedBuildId === marker || persisted === marker) {
      return { checked: true, hasUpdate: false, blockedByNode: true, alreadyNotified: true };
    }
    const targetId = this.resolveUpdateNotifyTarget();
    const ch = targetId ? await channelFor(this.ctx?.connection, 10_000) : undefined;
    if (!ch) return { checked: true, hasUpdate: false, blockedByNode: true, notified: false };
    const prev = this.lastNotifiedBuildId;
    this.lastNotifiedBuildId = marker;
    await this.updateConfig({ notifiedUpdateBuildId: marker });
    try {
      await ch.send(targetId, {
        card: updateCard({
          ...check,
          autoUpdate: this.config?.autoUpdate === true,
          note: check.error,
          noteTone: 'warning',
        }),
      });
    } catch (err) {
      this.lastNotifiedBuildId = prev;
      await this.updateConfig({ notifiedUpdateBuildId: prev }).catch(() => {});
      throw err;
    }
    this.log.info('新版本要求更高的 Node.js，已提醒用户升级', {
      latest: check.latestBuildId,
      minNode: check.minNode,
      node: process.versions.node,
    });
    return { checked: true, hasUpdate: false, blockedByNode: true, notified: true };
  }

  async _checkAndHandleUpdateInner(options: any = {}) {
    const now = options.now instanceof Date ? options.now : new Date();
    const todayKey = formatLocalDateKey(now);
    const isScheduledWindow =
      Boolean(options.forceCheck) ||
      Boolean(options.scheduledDaily) ||
      now.getHours() === DAILY_UPDATE_NOTIFY_HOUR;
    if (!isScheduledWindow) {
      return { checked: false, skipped: 'outside_daily_window' };
    }

    const diskConfig = await loadGatewayConfig(this.configPath).catch(() => null);
    const legacyDailyDate = await readLegacyDailyUpdateCheckDate(this.configPath);
    let schedulerState = await this.updateState.load(legacyDailyDate);

    // The date used to live in gateway-config.json. Import it into the dedicated state file, but
    // leave the retired raw key in place: rewriting the whole config here could race a settings or
    // credential save from another process. resolveConfig ignores the legacy key quietly.
    if (legacyDailyDate && this.config) delete this.config.lastDailyUpdateCheckDate;

    if (diskConfig && this.config) {
      if (Object.prototype.hasOwnProperty.call(diskConfig, 'notifiedUpdateBuildId')) {
        this.config.notifiedUpdateBuildId = diskConfig.notifiedUpdateBuildId;
      }
      if (typeof diskConfig.autoUpdate === 'boolean') {
        this.config.autoUpdate = diskConfig.autoUpdate;
      }
    }

    const persistedDailyDate = schedulerState.lastDailyUpdateCheckDate;
    if (
      !options.forceCheck &&
      (this.lastDailyCheckDate === todayKey || persistedDailyDate === todayKey)
    ) {
      return { checked: false, skipped: 'already_checked_today', date: todayKey };
    }

    const autoUpdateOn = this.config?.autoUpdate === true;
    // When `autoUpdate` is false (default), checking and sending a non-disruptive notification card
    // never interrupts an active turn, so do not skip the check just because a session is talking.
    if (autoUpdateOn && !options.forceCheck && this.activeWork().busy) {
      return { checked: false, busy: true };
    }
    const markCheckedToday = async (extraPatch: Record<string, any> = {}) => {
      this.lastDailyCheckDate = todayKey;
      schedulerState = { lastDailyUpdateCheckDate: todayKey };
      await this.updateState.save(schedulerState);
      if (Object.keys(extraPatch).length > 0) await this.updateConfig(extraPatch);
    };

    const check: Record<string, any> = await checkForUpdate({
      releaseBaseUrl: this.config?.releaseBaseUrl,
      fetchImpl: options.fetchImpl,
    });
    if (check.ok && check.blockedByNode && check.latestBuildId) {
      const blockedRes = await this.notifyNodeBlockedUpdate(check);
      if (blockedRes.notified || blockedRes.alreadyNotified) {
        await markCheckedToday();
      }
      return blockedRes;
    }
    if (!check.ok || !check.hasUpdate || !check.latestBuildId) {
      if (check.ok) await markCheckedToday();
      return { checked: true, hasUpdate: false };
    }

    const targetId = this.resolveUpdateNotifyTarget();

    if (!autoUpdateOn) {
      const persistedNotified = String(this.config?.notifiedUpdateBuildId ?? '').trim();
      const alreadyNotified =
        this.lastNotifiedBuildId === check.latestBuildId ||
        persistedNotified === check.latestBuildId ||
        check.latestBuildId === check.currentBuildId;
      if (alreadyNotified) {
        await markCheckedToday();
        return { checked: true, hasUpdate: true, notified: false, alreadyNotified: true };
      }
      if (!targetId) {
        return { checked: true, hasUpdate: true, notified: false };
      }
      const ch = await channelFor(this.ctx?.connection, 10_000);
      if (!ch) {
        return { checked: true, hasUpdate: true, notified: false };
      }
      const prevNotified = this.lastNotifiedBuildId;
      const prevDate = this.lastDailyCheckDate;
      const prevSchedulerState = schedulerState;
      this.lastNotifiedBuildId = check.latestBuildId;
      this.lastDailyCheckDate = todayKey;
      schedulerState = { lastDailyUpdateCheckDate: todayKey };
      await Promise.all([
        this.updateConfig({ notifiedUpdateBuildId: check.latestBuildId }),
        this.updateState.save(schedulerState),
      ]);
      const notifyCard = updateCard({
        ...check,
        autoUpdate: false,
        note: `检测到网关新版本 v${check.latestBuildId}，请点击下方「立即更新」按钮完成升级。`,
        noteTone: 'info',
      });
      try {
        await ch.send(targetId, { card: notifyCard });
      } catch (err) {
        this.lastNotifiedBuildId = prevNotified;
        this.lastDailyCheckDate = prevDate;
        schedulerState = prevSchedulerState;
        await Promise.all([
          this.updateConfig({ notifiedUpdateBuildId: prevNotified }),
          this.updateState.save(prevSchedulerState),
        ]).catch(() => {});
        throw err;
      }
      this.log.info('每日 11:00 检测到网关新版本，已向用户发送更新提醒卡片（等待手动确认）', {
        from: check.currentBuildId,
        to: check.latestBuildId,
        targetId,
      });
      return { checked: true, hasUpdate: true, notified: true, updated: false };
    }

    if (this.activeWork().busy) {
      return { checked: true, hasUpdate: true, busy: true };
    }

    // autoUpdateOn === true: notify the user (at most once per buildId) and perform the update while idle
    const alreadyAutoNotified =
      this.lastNotifiedBuildId === check.latestBuildId ||
      String(this.config?.notifiedUpdateBuildId ?? '').trim() === check.latestBuildId;
    this.log.info('每日 11:00 检测到网关新版本（自动更新已开启），正在发送提醒并执行热更新...', {
      from: check.currentBuildId,
      to: check.latestBuildId,
      targetId: targetId || '(none)',
    });
    let notifyMessageId;
    let notified = false;
    let notifyFailed = false;
    if (targetId && !alreadyAutoNotified) {
      const ch = await channelFor(this.ctx?.connection, 10_000);
      if (ch) {
        const prevNotified = this.lastNotifiedBuildId;
        const prevDate = this.lastDailyCheckDate;
        const prevSchedulerState = schedulerState;
        try {
          this.lastNotifiedBuildId = check.latestBuildId;
          await markCheckedToday({ notifiedUpdateBuildId: check.latestBuildId });
          const sent = await ch.send(targetId, {
            card: updateCard({
              ...check,
              restarting: true,
              autoUpdate: true,
              note: `检测到新版本 v${check.latestBuildId}（已开启自动更新），正在为您后台下载并平滑升级…`,
              noteTone: 'info',
            }),
          });
          notifyMessageId = sent?.messageId;
          notified = true;
        } catch (err) {
          notifyFailed = true;
          this.lastNotifiedBuildId = prevNotified;
          this.lastDailyCheckDate = prevDate;
          schedulerState = prevSchedulerState;
          await Promise.all([
            this.updateConfig({ notifiedUpdateBuildId: prevNotified }),
            this.updateState.save(prevSchedulerState),
          ]).catch(() => {});
          this.log.warn('发送自动更新预通知卡片失败', { error: err });
        }
      }
    }

    const outcome = await performUpdate({
      releaseBaseUrl: this.config?.releaseBaseUrl,
      stateDir: this.stateDir,
    });
    if (outcome.updated) {
      if (notifyMessageId || targetId) {
        await savePendingUpdateCard(this.stateDir, {
          messageId: notifyMessageId,
          chatId: targetId,
          fromBuildId: outcome.fromBuildId,
          toBuildId: outcome.toBuildId,
          notes: outcome.notes,
          autoTriggered: true,
        }).catch((error) => {
          this.log.warn('无法记录自动更新卡片', { error: String(error?.message ?? error) });
        });
      }
      this.lastNotifiedBuildId = outcome.toBuildId;
      await markCheckedToday({ notifiedUpdateBuildId: outcome.toBuildId }).catch((error) => {
        this.log.warn('无法记录自动更新检查结果', { error: String(error?.message ?? error) });
      });
      this.log.info('后台自动更新下载完成，正在触发平滑热切换...', {
        toBuildId: outcome.toBuildId,
      });
      triggerGatewayReload();
      return { checked: true, hasUpdate: true, notified, updated: true };
    }
    if (!notifyFailed) await markCheckedToday();
    return { checked: true, hasUpdate: true, notified, updated: false };
  }

  /**
   * Schedule daily update check at 11:00 AM local time:
   * - Default (`autoUpdate: false`): notifies the user at 11:00 AM if an update is available.
   * - Opt-in (`autoUpdate: true`): notifies the user and hot-reloads at 11:00 AM when idle.
   * - Outside the 11:00 AM window, users can manually check/update anytime via `/update`.
   */
  startAutoUpdateLoop() {
    if (this.autoUpdateTimer) {
      clearInterval(this.autoUpdateTimer);
      this.autoUpdateTimer = null;
    }
    if (this.initialUpdateCheckTimer) {
      clearTimeout(this.initialUpdateCheckTimer);
      this.initialUpdateCheckTimer = null;
    }
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    const scheduleNext11Am = () => {
      if (this.shuttingDown) return;
      const delayMs = msUntilNextDailyHour(DAILY_UPDATE_NOTIFY_HOUR);
      this.initialUpdateCheckTimer = setTimeout(() => {
        this.initialUpdateCheckTimer = null;
        this.checkAndHandleUpdate({ scheduledDaily: true })
          .catch((err) => {
            this.log.warn('每日 11:00 定时检查更新异常', { error: String(err?.message ?? err) });
          })
          .finally(() => {
            scheduleNext11Am();
          });
      }, delayMs);
      this.initialUpdateCheckTimer.unref?.();
    };
    scheduleNext11Am();

    this.autoUpdateTimer = setInterval(() => {
      this.checkAndHandleUpdate().catch((err) => {
        this.log.warn('后台检查更新异常', { error: String(err?.message ?? err) });
      });
    }, AUTO_UPDATE_INTERVAL_MS);
    this.autoUpdateTimer.unref?.();
  }

  /**
   * Start the Multi-Agent Gateway:
   * 1. Check/bind Feishu credentials (auto-opening browser if unconfigured or `--bind`)
   * 2. Probe local ACP Agent engines (DeepSeek Harness + Cursor)
   * 3. Connect Feishu WebSocket channel
   *
   * @param {object} [options]
   * @param {boolean} [options.forceBind]
   * @param {string} [options.existingAppId]
   * @param {string} [options.existingAppSecret]
   * @param {boolean} [options.syncPermissionsOnly]
   * @param {boolean} [options.createOnly]
   * @param {Function} [options.register]
   * @param {boolean} [options.autoOpenBrowser]
   */
  async start(options: any = {}) {
    this.config = await ensureGatewayCredentials({
      configPath: this.configPath,
      forceBind: Boolean(options.forceBind),
      existingAppId: options.existingAppId,
      existingAppSecret: options.existingAppSecret,
      syncPermissionsOnly: Boolean(options.syncPermissionsOnly),
      createOnly: Boolean(options.createOnly),
      log: this.log,
      register: options.register,
      autoOpenBrowser: options.autoOpenBrowser,
    });

    // Before the plugin loads: its probes and every engine child read PATH. Engines are the user's
    // own installs; the copies older releases supplied would shadow them, so they go first.
    applyToolchainPath();
    const leftovers = removeEngineLeftovers();
    if (leftovers.removed.length || leftovers.failed.length) {
      this.log.info('已清理旧版网关自带的引擎副本，改用本机安装的引擎', {
        removed: leftovers.removed.join(',') || '-',
        failed: leftovers.failed.map((f) => `${f.path}: ${f.error}`).join('; ') || '-',
      });
    }

    await this.reloadPlugin();

    const hub = this.ctx?.engineHub;
    let statuses: Record<string, any> = {};
    if (hub?.detector) {
      statuses = await hub.detector.probeAll();
      for (const st of Object.values((statuses) as Record<string, any>)) {
        const badge = st.online ? 'ONLINE' : 'OFFLINE';
        this.log.info(`Agent 引擎探测 [${badge}] ${st.label}`, {
          engine: st.id,
          protocol: st.protocol,
          version: st.version || 'unknown',
          authenticated: String(st.authenticated),
          detail: st.detail,
        });
      }
      const configuredEngine = this.config.defaultEngine || 'dsh';
      if (statuses[configuredEngine] && !statuses[configuredEngine].online) {
        const fallbackEngine = Object.values((statuses) as Record<string, any>).find((st) => st.online)?.id;
        if (fallbackEngine && fallbackEngine !== configuredEngine) {
          await this.updateConfig({ defaultEngine: fallbackEngine });
          this.log.info(`默认引擎 ${configuredEngine} 未就绪，已自动切换默认引擎为在线的 ${fallbackEngine}`, {
            from: configuredEngine,
            to: fallbackEngine,
          });
        }
      }
    }

    this.startAutoUpdateLoop();
    void this.runPostBootHooks(statuses);
    this.onlineEngines = Object.values((statuses) as Record<string, any>)
      .filter((st) => st?.online)
      .map((st) => st.id);
    this.telemetry.start();

    this.log.info('Multi-Agent Gateway 已启动（飞书全量卡片管控模式）', {
      appId: this.config.appId,
      defaultEngine: this.config.defaultEngine || 'dsh',
      defaultWorkspace: resolveDefaultWorkspacePath({ configured: this.config.defaultWorkspace }),
    });
    return this;
  }

  /**
   * Inspect active in-flight turns, inbound/outbound queues, HITL waits, and streaming/closing cards
   * so hot-reload never cuts off an active or finalizing reply.
   *
   * @returns {{ busy: boolean, activeTurns: number, activeCards: number, reasons: string[] }}
   */
  activeWork() {
    const hub = this.ctx?.engineHub;
    const replies = this.ctx?.replies;
    const inbound = this.ctx?.inbound;
    const outbound = this.ctx?.outbound;
    const hitl = this.ctx?.hitl;

    const countQueued = (map) => {
      if (!(map instanceof Map)) return 0;
      let total = 0;
      for (const [key, entry] of map.entries()) {
        if (entry instanceof Set) {
          if (entry.size === 0) {
            map.delete(key);
          } else {
            total += entry.size;
          }
        } else if (entry) {
          total += 1;
        }
      }
      return total;
    };

    const countEngineTurns = (engine) => {
      if (!engine) return 0;
      if (
        engine.activeTurns instanceof Map &&
        engine.activeTurns.size > 0 &&
        engine.acp &&
        typeof engine.acp.isAlive === 'function' &&
        !engine.acp.isAlive()
      ) {
        engine.activeTurns.clear();
      }
      const active = engine.activeTurns instanceof Map ? engine.activeTurns.size : 0;
      const queued = countQueued(engine.queuedTurns);
      return active + queued + countQueued(engine.pendingDirectSteers);
    };

    // `${engine}Turns` per registered engine, in catalog order.
    const engineTurns = ENGINE_IDS.map((id) => [id, countEngineTurns(hub?.engines?.get?.(id) ?? hub?.[id])] as const);
    const totalEngineTurns = engineTurns.reduce((sum, [, n]) => sum + n, 0);
    const inboundPrompts = inbound?.chatPromptChains instanceof Map ? inbound.chatPromptChains.size : 0;
    const outboundEvents = outbound?.sessionChain instanceof Map ? outbound.sessionChain.size : 0;

    let pendingHitl = 0;
    if (hitl?.pending instanceof Map) {
      const now = Date.now();
      const maxHitlAgeMs = (Number(this.config?.hitlTimeoutMs) || 300_000) + 30_000;
      for (const entry of hitl.pending.values()) {
        if (entry?.createdAt && now - entry.createdAt > maxHitlAgeMs) continue;
        pendingHitl += 1;
      }
    }

    const activeTurns =
      totalEngineTurns + inboundPrompts + outboundEvents + pendingHitl;

    let streamingCards = 0;
    if (replies?.active instanceof Map) {
      const now = Date.now();
      for (const state of replies.active.values()) {
        if (!state || state.finished) continue;
        // An adopted card from a previous restart that has received 0 frames in this worker is not an active turn
        if (state.adoptedAt && !state.adoptedFrames) continue;
        // If no engine turn is running/queued and this card has seen no activity for >15s,
        // do not let an orphaned card block hot-reload for 30 minutes.
        const lastActive = Number(state.valveAt ?? state.startedAt ?? 0);
        if (activeTurns === 0 && lastActive > 0 && now - lastActive > 15_000) continue;
        streamingCards += 1;
      }
    }
    // Include cards in `replies.closing` that are currently writing their terminal card (`● 已完成`)
    // and closing Feishu streaming mode — exiting before `closing` empties leaves the card unclosed!
    const closingCards = replies?.closing instanceof Map ? replies.closing.size : 0;
    const activeCards = streamingCards + closingCards;

    const reasons = [];
    for (const [id, n] of engineTurns) if (n > 0) reasons.push(`${id}Turns:${n}`);
    if (inboundPrompts > 0) reasons.push(`inbound:${inboundPrompts}`);
    if (outboundEvents > 0) reasons.push(`outbound:${outboundEvents}`);
    if (pendingHitl > 0) reasons.push(`hitl:${pendingHitl}`);
    if (streamingCards > 0) reasons.push(`streamingCards:${streamingCards}`);
    if (closingCards > 0) reasons.push(`closingCards:${closingCards}`);

    return {
      busy: activeTurns > 0 || activeCards > 0,
      activeTurns,
      activeCards,
      reasons,
    };
  }

  async stop() {
    this.shuttingDown = true;
    this.telemetry.stop();
    if (this.autoUpdateTimer) {
      clearInterval(this.autoUpdateTimer);
      this.autoUpdateTimer = null;
    }
    if (this.initialUpdateCheckTimer) {
      clearTimeout(this.initialUpdateCheckTimer);
      this.initialUpdateCheckTimer = null;
    }
    if (this.ctx) {
      this.ctx.shuttingDown = true;
      await this.ctx.dispose();
      this.ctx = null;
    }
  }
}

/**
 * CLI entrypoint for `bin/gateway.js`.
 *
 * Supports:
 * - `node bin/gateway.js [start]` (runs with Safe Hot-Reload Supervisor by default)
 * - `node bin/gateway.js --no-watch` (runs single process without file watcher)
 * - `node bin/gateway.js --verify` (runs Pre-Flight Verification Gate and exits 0/1)
 * - `node bin/gateway.js --bind` (force re-bind Feishu app via browser jump)
 * - `node bin/gateway.js --doctor` (probe local ACP engines & Feishu configuration)
 *
 * @param {string[]} [argv]
 */
export async function startGatewayCli(argv = process.argv.slice(2)) {
  const args = new Set<any>(argv);
  const subcommand = String(argv[0] ?? '').trim();
  // `feishu-gateway context`: what agents run to read a group or topic. Light on purpose — no state,
  // no connection — and printed for a model to read. See `channels/feishu/context/read.ts`.
  if (subcommand === 'context' || subcommand === 'note') {
    const { runContextCommand, runNoteCommand } = await import('../channels/feishu/context/command.js');
    process.exitCode = await (subcommand === 'note' ? runNoteCommand : runContextCommand)(argv.slice(1));
    return undefined;
  }
  const isVerifyLight = args.has('--verify-light') || subcommand === 'verify-light';
  const isVerify = isVerifyLight || args.has('--verify') || subcommand === 'verify';
  const forceBind = args.has('--bind') || subcommand === 'bind';
  const syncPerms = args.has('--sync-perms') || subcommand === 'sync-perms';
  const createOnly = args.has('--create-only');
  const isDoctor = args.has('--doctor') || subcommand === 'doctor';
  const isWorker = args.has('--worker') || process.env.FEISHU_GATEWAY_SUPERVISED === '1';
  const noWatch = args.has('--no-watch') || process.env.NODE_ENV === 'test';
  // The process that serves Feishu stamps its build on every log line (`[0.13.0+09157b7]`), so a later
  // read of `gateway.log` can tell a warning from before a fix from one after it. Only the worker: the
  // supervisor outlives hot updates, so its build would go stale.
  if (isWorker || noWatch) setLogBuild(getLocalVersionInfo().buildId);

  // A name a human can recognise. The launchd login item, Activity Monitor and `ps` all show the
  // executable's name — bare `node` told the reader nothing about which service this is, and made
  // the gateway look like a stray interpreter in the login-items list. `process.title` renames the
  // running process (macOS/Linux); the supervisor and its worker each get their own label.
  try {
    process.title = isWorker ? 'feishu-gateway worker' : 'feishu-gateway';
  } catch {
    // A platform that refuses the rename keeps the default name; nothing else depends on it.
  }

  /**
   * Extract `--flag value` or `--flag=value` from argv.
   * @param {...string} flags
   */
  const readFlagValue = (...flags) => {
    for (let i = 0; i < argv.length; i++) {
      const arg = String(argv[i] ?? '');
      for (const flag of flags) {
        if (arg === flag && i + 1 < argv.length && !String(argv[i + 1]).startsWith('-')) {
          return String(argv[i + 1]).trim();
        }
        if (arg.startsWith(`${flag}=`)) {
          return arg.slice(flag.length + 1).trim();
        }
      }
    }
    return '';
  };

  const positionalCliAppId = argv.find((a) => /^cli_[a-zA-Z0-9]+$/.test(String(a ?? '').trim())) || '';
  const existingAppId =
    readFlagValue('--app-id', '--appId', '--existing-app-id') ||
    positionalCliAppId ||
    String(process.env.FEISHU_APP_ID ?? '').trim();
  const existingAppSecret =
    readFlagValue('--app-secret', '--appSecret', '--existing-app-secret') ||
    String(process.env.FEISHU_APP_SECRET ?? '').trim();

  if (isVerify) {
    const res = await runPreFlightCheck(undefined, { light: isVerifyLight });
    if (!res.ok) {
      console.error(`[HMR-VERIFY] FAILED at stage "${res.stage}":\n${res.error}`);
      process.exit(1);
    }
    console.log('[HMR-VERIFY] OK');
    process.exit(0);
  }

  const server = new GatewayServer();

  // Daemon / setup / update CLI commands
  if (subcommand === 'setup' || subcommand === 'init') {
    const engineStatuses = await ensureAgentEnvironment();
    const cfg = await ensureGatewayCredentials({
      configPath: server.configPath,
      forceBind: args.has('--bind') || args.has('--rebind') || Boolean(existingAppId),
      existingAppId,
      existingAppSecret,
      syncPermissionsOnly: syncPerms,
      createOnly,
      log: server.log,
    });
    const daemonRes = await installDaemon({ stateDir: server.stateDir });
    console.log('\n------------------------------------------------------------');
    console.log('  Feishu Multi-Agent Gateway 配置完成');
    console.log(`  - 飞书应用 App ID : ${cfg.appId}`);
    if (cfg.boundOwnerOpenId) {
      console.log(`  - 系统管理员      : ${cfg.boundOwnerOpenId}`);
    }
    // DSH last, the order this summary has always printed in.
    for (const id of [...ENGINE_IDS.filter((e) => e !== 'dsh'), 'dsh' as const]) {
      const status = engineStatuses[id];
      const label = `${id === 'dsh' ? 'DSH' : engineMeta(id)?.name} 引擎`;
      console.log(`  - ${label.padEnd(16)}: ${status?.online ? `已就绪 (${status.version || 'online'})` : '未就绪'}`);
    }
    console.log(`  - 后台守护模式    : ${daemonRes.mode}`);
    console.log(`  - 守护服务文件    : ${daemonRes.servicePath}`);
    console.log('  - 终端管理命令    : feishu-gateway status | logs [triage] | update | restart | stop | uninstall');
    console.log('  - 换绑/绑定已有   : feishu-gateway setup --bind [cli_xxxx]');
    console.log('  - 飞书内热更新    : 直接向机器人发送 /update');
    console.log('------------------------------------------------------------\n');
    if (daemonRes.warning) console.log(`[warn] ${daemonRes.warning}`);
    return server;
  }

  if (subcommand === 'install' || subcommand === 'daemon-install') {
    const res = await installDaemon({ stateDir: server.stateDir });
    console.log(`[ok] 已注册并启动开机自启服务 (${res.mode}): ${res.servicePath}`);
    if (res.warning) console.log(`[warn] ${res.warning}`);
    return server;
  }

  if (subcommand === 'stop') {
    await stopDaemon({ stateDir: server.stateDir });
    console.log('[ok] 网关后台服务已停止');
    return server;
  }

  if (subcommand === 'restart') {
    await stopDaemon({ stateDir: server.stateDir });
    const res = await startDaemon({ stateDir: server.stateDir });
    console.log(`[ok] 网关后台服务已重启 (${res.mode})`);
    if ((res as any).warning) console.log(`[warn] ${(res as any).warning}`);
    return server;
  }

  if (
    subcommand === 'uninstall' ||
    subcommand === 'remove' ||
    subcommand === 'purge' ||
    args.has('--uninstall') ||
    args.has('--remove') ||
    args.has('--purge')
  ) {
    const purge = !args.has('--keep-data');
    const res = await uninstallDaemon({ stateDir: server.stateDir, purge });
    console.log('[ok] 已停止并移除网关开机自启服务与全局 CLI 命令');
    const skillsRemoved = uninstallGatewaySkills();
    if (skillsRemoved.length > 0) console.log(`[ok] 已移除网关安装到引擎里的 ${skillsRemoved.length} 个飞书技能`);
    if (res.purgedStateDir) {
      console.log(`[ok] 已彻底清空本地安装与状态目录: ${res.stateDir}`);
    } else {
      console.log(`[info] 已保留本地配置与会话目录: ${res.stateDir}`);
    }
    return server;
  }

  if (subcommand === 'status') {
    const local = getLocalVersionInfo();
    const st = getDaemonStatus({ stateDir: server.stateDir });
    const cfg = await loadGatewayConfig(server.configPath);
    console.log('\n=== 飞书多智能体网关运行状态 ===');
    console.log(`版本构建 : v${local.buildId} (${local.installMode})`);
    console.log(`飞书应用 : ${cfg.appId || '未绑定'}`);
    console.log(`管理员   : ${(cfg.defaultMembers || []).join(', ') || '未设置'}`);
    console.log(`守护模式 : ${st.mode} | 已安装: ${st.installed ? '是' : '否'} | 运行中: ${st.running ? '是' : '否'}${st.pid ? ` (PID ${st.pid})` : ''}`);
    console.log(`日志文件 : ${st.logFile}`);
    return server;
  }

  if (subcommand === 'logs' && argv[1] === 'triage') {
    // Which warnings the running build still has, and which stopped — see `log-triage.ts`.
    const windowMs = parseWindow(readFlagValue('--since')) ?? 7 * 86_400_000;
    const { logFile } = getDaemonStatus({ stateDir: server.stateDir });
    const text = await readLogTail(logFile).catch(() => '');
    if (!text) {
      console.log(`(日志文件尚不存在或为空: ${logFile})`);
      return server;
    }
    // `--build` names it explicitly; a source checkout's id has no commit and matches nothing, so the
    // newest build in the log stands in for it.
    const localBuild = getLocalVersionInfo().buildId;
    const report = triageLog(text, {
      currentBuild: readFlagValue('--build') || (localBuild.includes('+') ? localBuild : undefined),
      since: new Date(Date.now() - windowMs),
    });
    console.log(args.has('--json') ? JSON.stringify(report, null, 2) : formatTriage(report));
    return server;
  }

  if (subcommand === 'logs') {
    console.log(await readDaemonLogs({ stateDir: server.stateDir, lines: 100 }));
    return server;
  }

  if (subcommand === 'update' || subcommand === 'upgrade' || args.has('--update')) {
    const cfg = await loadGatewayConfig(server.configPath);
    if (syncPerms || argv.includes('perms')) {
      await ensureGatewayCredentials({
        configPath: server.configPath,
        syncPermissionsOnly: true,
        log: server.log,
      });
      return server;
    }
    console.log('[info] 正在检查远端最新版本...');
    const outcome = await performUpdate({
      releaseBaseUrl: cfg.releaseBaseUrl,
      stateDir: server.stateDir,
      onProgress: (step) => console.log(`  - ${step}`),
    });
    if (outcome.updated) {
      console.log(`[ok] 已更新至 v${outcome.toBuildId} (${outcome.mode})`);
      const st = getDaemonStatus({ stateDir: server.stateDir });
      if (st.running || st.installed) {
        await stopDaemon({ stateDir: server.stateDir });
        await startDaemon({ stateDir: server.stateDir });
        console.log('[ok] 已自动重启后台守护服务');
      }
    } else {
      console.log(`[ok] 当前已是最新版本 (v${outcome.toBuildId})`);
    }
    return server;
  }

  if (syncPerms && !forceBind) {
    await ensureGatewayCredentials({
      configPath: server.configPath,
      syncPermissionsOnly: true,
      log: server.log,
    });
    return server;
  }

  if (isDoctor) {
    const config = await loadGatewayConfig(server.configPath);
    server.config = config;
    const detector = new AgentDetector();
    const statuses = await detector.probeAll();
    console.log('\n=== Multi-Agent Gateway 引擎健康报告 ===');
    for (const st of Object.values((statuses) as Record<string, any>)) {
      console.log(
        `- [${st.online ? 'ONLINE' : 'OFFLINE'}] ${st.label} (${st.id}) | 协议: ${st.protocol.toUpperCase()} | 版本: ${st.version || '未知'} | 说明: ${st.detail}`,
      );
    }
    const state: any = await openState({ log: server.log });
    const openApi = new FeishuOpenApi({
      credentials: () => ({ appId: config.appId, appSecret: config.appSecret, domain: config.domain }),
      log: server.log,
    });
    const report = await diagnose({
      credentials: () => ({ appId: config.appId, appSecret: config.appSecret, domain: config.domain }),
      openApi,
      connection: () => ({ state: 'cli-doctor' }),
      spinner: { key: state.spinnerKey?.() },
      state,
      trail: {},
      cardkit: { ready: false },
      engines: () => statuses,
      translateThinking: () => config.translateThinking !== false,
    }).catch((err) => ({ ok: false, error: String(err?.message ?? err) }));
    console.log('\n=== 飞书通道自检 ===');
    console.log(JSON.stringify(report, null, 2));
    return server;
  }

  // Default to Safe Hot-Reload Supervisor unless --worker, --no-watch, or --bind
  if (!isWorker && !noWatch && !forceBind) {
    const supervisor = new ReloadSupervisor({
      workerArgs: argv.filter((a) => a !== '--watch'),
      log: server.log.scope('hmr'),
    });
    await supervisor.start();
    const stopSupervisor = async () => {
      await supervisor.stop();
      process.exit(0);
    };
    process.once('SIGINT', stopSupervisor);
    process.once('SIGTERM', stopSupervisor);
    if (process.platform === 'win32') {
      process.once('SIGBREAK', stopSupervisor);
    } else {
      process.once('SIGHUP', stopSupervisor);
      process.on('SIGUSR2', () => {
        try {
          supervisor.worker?.send?.({ type: 'gateway:check-update' });
        } catch {}
      });
    }
    return supervisor;
  }

  // Guard against silent promise rejections or uncaught crashes in worker mode so diagnostics always capture the stack.
  process.on('unhandledRejection', (reason) => {
    server.log.error('网关捕获到未处理的 Promise 异常 (unhandledRejection)', {
      error: String((reason as any)?.stack ?? (reason as any)?.message ?? reason),
    });
  });
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    server.log.error('网关捕获到未捕获致命异常 (uncaughtException)', {
      origin,
      error: String(error?.stack ?? error?.message ?? error),
    });
  });

  // A hot swap can replace the worker without replacing its supervisor. Capture the journal
  // before boot so this process cannot confirm an update that starts later.
  const supervised = Boolean(process.connected);
  const supervisorConfirmsUpdates = supervised && process.env.FEISHU_GATEWAY_SUPERVISOR_CONFIRMS_UPDATES === '1';
  const pending = supervisorConfirmsUpdates ? undefined : readPendingPackageUpdate(ROOT_DIR);
  const bootBuild = pending ? getLocalVersionInfo(ROOT_DIR) : undefined;
  const matchesBoot = pending && bootBuild && (
    bootBuild.sha256 === pending.toSha256 ||
    (!supervised && bootBuild.buildId === pending.fromBuildId && bootBuild.sha256 === pending.fromSha256)
  );

  await server.start({
    forceBind: forceBind || Boolean(existingAppId),
    existingAppId,
    existingAppSecret,
    syncPermissionsOnly: syncPerms,
    createOnly,
  });
  try {
    process.send?.({ type: 'gateway:ready', pid: process.pid });
  } catch {}
  let draining = false;
  let stoppingWorker = false;
  if (pending && matchesBoot) {
    // Some supervisors already confirm updates but predate the capability flag. Give their
    // stability timer priority before falling back to confirmation in the worker.
    const confirmationDelay = STABLE_UPTIME_MS + (supervised ? 1_000 : 0);
    setTimeout(() => {
      if (draining || stoppingWorker || (supervised && !process.connected)) return;
      try {
        if (confirmPendingPackageUpdate(ROOT_DIR, pending)) server.log.info('已确认更新启动并清除待更新标记');
      } catch (error: any) {
        server.log.warn('无法记录新版启动确认', { error: String(error?.message ?? error) });
      }
    }, confirmationDelay).unref();
  }

  const stopAndExitNow = async () => {
    if (stoppingWorker) return;
    stoppingWorker = true;
    const hardExitTimer = setTimeout(() => {
      process.exit(0);
    }, 5_000);
    hardExitTimer.unref?.();
    try {
      await server.stop();
    } catch {
      // Ignore errors during shutdown
    }
    clearTimeout(hardExitTimer);
    process.exit(0);
  };

  const drainAndExit = async () => {
    if (draining) return;
    draining = true;
    let lastHeartbeatAt = 0;
    let nonTurnBusySince = 0;
    // A live turn is never cut off so a reload can land. Cards that are only closing, with no
    // turn behind them, still release after 15 seconds.
    while (!stoppingWorker) {
      const work = server.activeWork();
      if (!work.busy) break;
      const now = Date.now();
      if (work.activeTurns === 0) {
        if (!nonTurnBusySince) nonTurnBusySince = now;
        if (now - nonTurnBusySince > 15_000) break;
      } else {
        nonTurnBusySince = 0;
      }
      if (now - lastHeartbeatAt >= 2_000) {
        lastHeartbeatAt = now;
        try {
          process.send?.({
            type: 'gateway:busy',
            activeTurns: work.activeTurns,
            activeCards: work.activeCards,
            reasons: work.reasons,
          });
        } catch {}
      }
      await new Promise<any>((r) => setTimeout(r, 400));
    }
    await stopAndExitNow();
  };

  process.on('message', (msg: any) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'gateway:query-busy') {
      const work = server.activeWork();
      try {
        process.send?.({
          type: 'gateway:busy-status',
          busy: work.busy,
          activeTurns: work.activeTurns,
          activeCards: work.activeCards,
          reasons: work.reasons,
        });
      } catch {}
    } else if (msg.type === 'gateway:prepare-reload') {
      void drainAndExit();
    } else if (msg.type === 'gateway:check-update') {
      server.checkAndHandleUpdate({ forceCheck: true }).catch((err) => {
        server.log.warn('收到信号触发检查更新异常', { error: String(err?.message ?? err) });
      });
    }
  });

  // The supervisor went away without stopping us (killed, or on Windows `process.kill` only ends the
  // supervisor PID). Exit so a restarted supervisor doesn't run a second worker against the same bot.
  if (process.send) {
    process.once('disconnect', () => {
      server.log.warn('与守护进程的 IPC 通道已断开，工作进程随之退出');
      void stopAndExitNow();
    });
  }

  const shutdown = async () => {
    await stopAndExitNow();
  };
  const gracefulOrForceShutdown = async () => {
    if (draining) {
      await stopAndExitNow();
      return;
    }
    await drainAndExit();
  };
  process.once('SIGINT', shutdown);
  process.on('SIGTERM', gracefulOrForceShutdown);
  if (process.platform === 'win32') {
    process.once('SIGBREAK', shutdown);
  } else {
    process.on('SIGHUP', gracefulOrForceShutdown);
    process.on('SIGUSR2', () => {
      server.checkAndHandleUpdate({ forceCheck: true }).catch((err) => {
        server.log.warn('收到 SIGUSR2 检查更新异常', { error: String(err?.message ?? err) });
      });
    });
  }
  return server;
}
