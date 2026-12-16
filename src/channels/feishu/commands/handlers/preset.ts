/**
 * The `/mode` preset family: the Agent preset, and when it can change.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins rather than
 * free functions taking a registry.
 *
 * @module src/channels/feishu/commands/handlers/preset
 */

import { chatIdOf } from '../../bridge/session/router.js';
import { errorCard, infoCard, successCard } from '../../cards/index.js';
import { PRESET_SELECT, PRESET_VIEW, PRESET_YOLO } from '../../cards/design/actions.js';
import { engineOfSession } from '../../../../engines/catalog.js';

const APPROVAL_MODE_LABELS = {
  auto: '全部自动同意（免审批）',
  risk: '仅高危操作审批',
  manual: '每次操作需审批',
};

export const presetHandlers = {
  /**
   * Switch the deployment's tool approval policy (`auto` | `risk` | `manual`).
   *
   * @param {string} conversationKey
   * @param {string} wantedMode
   * @param {{catalog?: any}} [options]
   */
  async applyApprovalMode(this: any, conversationKey, wantedMode, { catalog: knownCatalog }: any = {}) {
    const mode = /** @type {'auto'|'risk'|'manual'} */ (
      wantedMode === 'risk' || wantedMode === 'manual' ? wantedMode : 'auto'
    );
    this.config.approvalMode = mode;
    this.config.hitlApproval = true;
    for (const driver of this.router?.ctx?.engineHub?.engines?.values?.() ?? []) {
      void driver?.syncApprovalMode?.();
    }
    this.log.info('approval mode updated', { conversationKey, approvalMode: mode });
    const label = APPROVAL_MODE_LABELS[mode] ?? mode;
    const note = `工具审批策略已切换为「${label}」。`;
    const sessionId = this.boundSession(conversationKey);
    const engine = sessionId
      ? engineOfSession(sessionId)
      : (this.state.engineFor?.(chatIdOf(conversationKey)) ?? this.config.defaultEngine ?? 'dsh');
    if (this.router.isSessionGroup(conversationKey) && engine === 'dsh') {
      return infoCard('工具审批策略已更新', note);
    }
    return this.viewPreset(conversationKey, { note, noteTone: 'success', catalog: knownCatalog });
  },

  /**
   * Bind a preset, or remember it for the next conversation.
   *
   * The store write happens **first**: whether or not the live session can be rebound, the choice must
   * survive to the conversation it was made for.
   */
  async applyPreset(this: any, conversationKey, presetId, /** @type {{catalog?: any}} */ { catalog: knownCatalog }: any = {}) {
    const chatId = chatIdOf(conversationKey);
    const sessionId = this.boundSession(conversationKey);
    const engine = sessionId
      ? engineOfSession(sessionId)
      : (this.state.engineFor?.(chatId) ?? this.config.defaultEngine ?? 'dsh');
    if (!presetId) {
      await this.state.setPreset?.(chatId, undefined);
      if (sessionId && engine !== 'dsh') {
        const catalog = knownCatalog ?? (await this.harness.presetCatalog(engine, sessionId));
        const defaultMode = catalog.defaultId || 'agent';
        await this.harness.selectPreset(sessionId, defaultMode);
        return this.viewPreset(conversationKey, { note: '已恢复为默认 Agent 模式。', catalog });
      }
      return this.viewPreset(conversationKey, { note: '已取消：下次新对话回到默认模式。', catalog: knownCatalog });
    }

    const catalog = knownCatalog ?? (await this.harness.presetCatalog(engine, sessionId));
    const preset = catalog.presets.find((entry) => entry.id === presetId);
    if (!preset) {
      return this.viewPreset(conversationKey, {
        note: '这个模式在当前部署里不存在。',
        noteTone: 'error',
        catalog,
      });
    }

    const live = sessionId
      ? await this.harness.selectPreset(sessionId, presetId)
      : { applied: false, reason: 'no-session' };
    if (sessionId && engine !== 'dsh' && live.applied) {
      await this.state.setPreset?.(chatId, undefined);
    } else {
      await this.state.setPreset?.(chatId, presetId);
    }
    this.log.info('agent preset selected', {
      conversationKey,
      presetId,
      live: live.applied ? 'applied' : live.reason,
    });

    const label = preset.name ?? presetId;
    // Three honest endings, not two: a conversation that has run a turn is locked, a chat that has no
    // conversation at all has nothing to lock, and a Host that cannot switch says so. Telling the second
    // case 「当前会话已经开始」 would describe a conversation that does not exist.
    const note = live.applied
      ? `已切换到${label}。`
      : live.reason === 'locked'
        ? `当前会话已经开始，${label} 会在下一次「新对话」生效。`
        : live.reason === 'unsupported'
          ? `本 Host 不支持切换模式，已把${label}记为下一次「新对话」的模式。`
          : `已设为${label}：下一条消息开启新对话时生效。`;
    return this.viewPreset(conversationKey, { note, catalog });
  },
  async applyDshPlanMode(
    this: any,
    conversationKey: string,
    wantActive: boolean,
    { catalog: knownCatalog }: any = {},
  ) {
    let sessionId = this.boundSession(conversationKey);
    if (!sessionId && wantActive && typeof this.router?.ensureSession === 'function') {
      const ensured = await this.router.ensureSession(conversationKey).catch(() => undefined);
      sessionId = ensured?.id ?? this.boundSession(conversationKey);
    }
    if (!sessionId) {
      return infoCard(
        wantActive ? '尚无活跃会话' : '当前不在 Plan 模式',
        '可直接发送 `/plan 你的任务描述` 开启新会话并进入 Plan 规划模式。',
      );
    }
    const dsh = this.router?.ctx?.engineHub?.dsh;
    const hostPlanSvc = this.router?.ctx?.get?.('planMode');
    let applied = false;
    let active = wantActive;
    if (typeof dsh?.setPlanMode === 'function') {
      const res = await dsh.setPlanMode(sessionId, wantActive);
      applied = Boolean(res?.applied || res?.outcome);
      active = Boolean(res?.active);
    } else if (typeof hostPlanSvc?.set === 'function') {
      await hostPlanSvc.set(sessionId, wantActive);
      applied = true;
      active = wantActive;
    }
    if (!applied) {
      return errorCard('无法切换 Plan 模式', '当前运行环境暂不支持切换 DSH Plan 规划模式。');
    }
    const note = active
      ? '已开启 DSH Plan 规划模式：仅探索代码并生成 .plan.md 方案供你审阅，批准后再执行修改（发送 /plan off 可退出）。'
      : '已退出 Plan 规划模式，恢复常规执行模式。';
    if (this.router.isSessionGroup(conversationKey)) {
      return successCard(active ? '已开启 Plan 规划模式' : '已退出 Plan 模式', note);
    }
    return this.viewPreset(conversationKey, { note, noteTone: 'success', catalog: knownCatalog });
  },

  async handlePlanCommand(this: any, conversationKey: string, args: string[] = [], { message }: any = {}) {
    const raw = (Array.isArray(args) ? args : []).join(' ').trim();
    const isOff = /^(?:off|close|exit|stop|disable|agent|plan-off|退出|关闭)$/i.test(raw);
    const isBareOn = !raw || /^(?:on|enable|open|start|plan|开启|打开)$/i.test(raw);
    const chatId = chatIdOf(conversationKey);
    let sessionId = this.boundSession(conversationKey);
    const engine = sessionId
      ? engineOfSession(sessionId)
      : (this.state.engineFor?.(chatId) ?? this.config.defaultEngine ?? 'dsh');

    if (isOff) {
      if (engine === 'dsh') {
        return this.applyDshPlanMode(conversationKey, false);
      }
      if (sessionId) {
        const catalog = await this.harness.presetCatalog(engine, sessionId).catch(() => ({ defaultId: 'agent' }));
        const fallbackMode = catalog.defaultId || 'agent';
        await this.harness.selectPreset(sessionId, fallbackMode);
      } else {
        await this.state.setPreset?.(chatId, undefined);
      }
      return successCard('已退出 Plan 模式', '已切换回常规 Agent 执行模式。');
    }

    if (isBareOn) {
      if (engine === 'dsh') {
        return this.applyDshPlanMode(conversationKey, true);
      }
      if (sessionId) {
        const live = await this.harness.selectPreset(sessionId, 'plan');
        if (!live?.applied) {
          await this.state.setPreset?.(chatId, 'plan');
        }
      } else {
        await this.state.setPreset?.(chatId, 'plan');
      }
      return successCard(
        '已进入 Plan 规划模式',
        '接下来发送需求将先输出完整规划方案（`.plan.md`）供你审阅，确认后再开始改代码；发送 `/plan off` 可退出。',
      );
    }

    if (!sessionId && typeof this.router?.ensureSession === 'function') {
      const ensured = await this.router.ensureSession(conversationKey);
      sessionId = ensured?.id ?? this.boundSession(conversationKey);
    }
    if (!sessionId) {
      return errorCard('无法启动规划', '未能创建或定位当前会话，请稍后重试。');
    }
    const targetEngine = engineOfSession(sessionId);
    if (targetEngine === 'dsh') {
      const dsh = this.router?.ctx?.engineHub?.dsh;
      const hostPlanSvc = this.router?.ctx?.get?.('planMode');
      if (typeof dsh?.setPlanMode === 'function') {
        await dsh.setPlanMode(sessionId, true);
      } else if (typeof hostPlanSvc?.set === 'function') {
        await hostPlanSvc.set(sessionId, true);
      }
    } else {
      await this.harness.selectPreset(sessionId, 'plan').catch(() => {});
    }
    await this.doExecutePlan(conversationKey, {
      message,
      sessionId,
      customPrompt: raw,
    });
    return { __silentHandled: true };
  },

  async onPresetAction(this: any, action, conversationKey, message) {
    switch (action.op) {
      case PRESET_VIEW:
        return this.viewPreset(conversationKey, { fromAction: true });
      case PRESET_YOLO:
        return this.applyYoloMode(conversationKey, action.yolo !== 'off');
      case PRESET_SELECT:
        if (typeof action.approval === 'string' && action.approval) {
          return this.applyApprovalMode(conversationKey, action.approval);
        }
        if (action.dshPlan === 'on' || action.dshPlan === 'off') {
          return this.applyDshPlanMode(conversationKey, action.dshPlan === 'on');
        }
        if (action.kiroOp === 'init_steering') {
          const steeringPrompt =
            '请分析当前代码库的工程结构、技术栈与核心模块，在 `.kiro/steering/` 目录下生成或更新 `product.md`（产品定位与核心能力）、`tech.md`（技术栈、构建测试命令与依赖约定）和 `structure.md`（目录分层与架构规范），并在每个文件顶部配置合适的 YAML frontmatter（如 `inclusion: always`）。';
          await this.doExecutePlan(conversationKey, {
            message,
            sessionId: action.sid,
            customPrompt: steeringPrompt,
          });
          return null;
        }
        return this.applyPreset(conversationKey, action.p ?? '');
      default:
        return null;
    }
  },
};
