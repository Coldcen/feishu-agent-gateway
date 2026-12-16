/**
 * The turn control: `/stop`, `/send`, `/compact`, `/debug` family of slash commands.
 *
 * One of the per-command families of the registry; see `./skills.js` for why these are mixins rather than
 * free functions taking a registry.
 *
 * @module src/channels/feishu/commands/handlers/turn
 */

import {
  checkForUpdate,
  getLocalVersionInfo,
  performUpdate,
  savePendingUpdateCard,
  triggerGatewayReload,
} from '../../../../gateway/updater.js';
import { createPermissionSyncLink, inspectBotPermissions } from '../../bind/session.js';
import { formatBytes, resolveArtifact } from '../../bridge/artifacts.js';
import { chatIdOf } from '../../bridge/session/router.js';
import { errorCard, infoCard, noticeCard, successCard, updateCard, warningCard } from '../../cards/index.js';
import { UPDATE_AUTO, UPDATE_PERMS, UPDATE_RUN } from '../../cards/design/actions.js';
import { formatTokens } from '../../cards/design/format.js';
import { md, muted, plain } from '../../cards/design/primitives.js';
import { sanitizeFeishuCardMarkdown } from '../../../../shared/render.js';

/** How long `/btw` waits for its answer before saying it gave up. */
const SIDE_ANSWER_TIMEOUT_MS = 3 * 60_000;

export const turnHandlers = {
  /**
   * Cancel the running turn, quietly.
   *
   * Used by the card's own stop button, where the card already shows the outcome. Returns whether
   * there was a session to cancel.
   */
  cancelTurn(this: any, conversationKey) {
    const sessionId = this.boundSession(conversationKey);
    if (!sessionId) return false;
    // A card waiting on background tasks has no turn to cancel: 停止 means stop those tasks, and the
    // card closes as stopped. Claude still hears about each stop, as it would in its own terminal.
    const held = this.replies?.heldBackgroundTasks?.(conversationKey) ?? [];
    if (held.length > 0) {
      const driver = this.router?.ctx?.engineHub?.driverForSession?.(sessionId);
      for (const taskId of held) {
        this.replies?.markBgTaskStopping?.(conversationKey, taskId);
        void Promise.resolve(driver?.stopBackgroundTask?.(sessionId, taskId)).catch((error) =>
          this.log.warn('background task stop failed', { conversationKey, asyncTaskId: taskId, error: String(error?.message ?? error) }),
        );
      }
      const state = this.replies?.active?.get?.(conversationKey);
      if (state) this.replies.releaseBackgroundHold?.(state);
      this.replies?.retire?.(conversationKey, { reason: 'aborted' });
      return true;
    }
    const failed = (error) =>
      this.log.warn('cancel failed', { conversationKey, error: String(error?.message ?? error) });
    try {
      this.hitl?.cancelForConversation?.(conversationKey);
      this.replies?.markStopping?.(conversationKey);
      // When not routed through `EngineHub` (which pauses DSH goals inside `dsh.abort`), pause any
      // active goal on the Host so `goal-round-driver` does not start another round after `turn/end`.
      if (!this.router?.ctx?.engineHub && typeof this.router?.pauseActiveGoal === 'function') {
        void this.router.pauseActiveGoal(sessionId).catch(() => {});
      }
      // The controller may answer with a promise; a rejection left unobserved ends the Host process.
      Promise.resolve(this.router.controller.cancel({ sessionId }))
        .then((res) => {
          void Promise.resolve(this.router?.goalView?.(sessionId))
            .then((view) => {
              if (view) this.replies?.setGoal?.(conversationKey, view);
            })
            .catch(() => {});
          // If the engine reports that no turn is actually running or queued in-process (e.g. an adopted
          // card whose process restarted, or a rolled-over card whose turn already ended), settle the
          // card immediately instead of leaving it stuck on 「正在停止…」 waiting for a `turn/end` that
          // will never arrive.
          if (res && res.cancelled === false) {
            this.replies?.retire?.(conversationKey, { reason: 'aborted' });
          }
        })
        .catch(failed);
      return true;
    } catch (error) {
      failed(error);
      return false;
    }
  },
  /**
   * Stop the running turn.
   *
   * This always answers with a card, including on success. Answering with nothing would be
   * ambiguous: the inbound router uses "no card" to mean "not a command, admit this as a prompt",
   * so a silent success would send the literal text `/stop` to the model as a user message.
   *
   * The reply card still closes itself on `turn/end`; the confirmation is about the *command*,
   * which is what the user actually asked about.
   */
  async doStop(this: any, conversationKey) {
    if (!this.boundSession(conversationKey)) {
      return infoCard('没有正在运行的任务', '这个对话还没有会话。');
    }
    const hadLiveCot = Boolean(this.replies?.hasLiveCot?.(conversationKey));
    if (!this.cancelTurn(conversationKey)) {
      return errorCard('停止失败', '取消请求没有被接受，请稍后重试。');
    }
    if (hadLiveCot) {
      return { __silentHandled: true };
    }
    return successCard('已请求停止', '正在生成的内容会随即中断，回复卡片会保留已经产生的部分。');
  },
  /**
   * `/btw <问题>`: a side question, answered beside the conversation.
   *
   * Return the waiting card immediately and let delivery apply the eventual result to that card.
   */
  async doSideQuestion(this: any, conversationKey, question) {
    const scope = this.scopeOf(conversationKey);
    const sideCard = (title: string, text: string, options = {}) =>
      noticeCard({ title, text, scope, noMenu: true, ...options });
    if (!question) {
      return sideCard('旁路提问', '在 /btw 后面写上问题，例如：/btw 刚才那个报错是什么原因？\n任务进行中也能问，回答会显示在旁路卡片上。');
    }
    const sessionId = this.boundSession(conversationKey);
    if (!sessionId) {
      return sideCard('还没有会话', '旁路提问要基于已有对话。先直接发消息开始对话，再用 /btw 追问。');
    }
    const driver = this.router?.ctx?.engineHub?.driverForSession?.(sessionId);
    if (typeof driver?.sideQuestion !== 'function') {
      return sideCard('当前引擎不支持旁路提问', '可以等当前任务结束后直接提问。', { tone: 'warning' });
    }
    const started = Date.now();
    const completion = (async () => {
      try {
        const { answer, route } = await driver.sideQuestion(sessionId, question, AbortSignal.timeout(SIDE_ANSWER_TIMEOUT_MS));
        const seconds = Math.max(1, Math.round((Date.now() - started) / 1000));
        const routeNote = route === 'fresh'
          ? [md(muted('（此回答参考了最近几轮对话）'), { size: 'notation' })]
          : [];
        this.trail?.recordAlways?.('btw.answered', { sessionId, route, ms: Date.now() - started });
        const markdown = sanitizeFeishuCardMarkdown(answer);
        return sideCard(`旁路回答 · ${seconds}s`, markdown?.trim() ? markdown : '（没有得到回答）', { markdown: true, extra: routeNote });
      } catch (error) {
        const why = String(error?.message ?? error);
        this.trail?.recordFailure?.('btw.failed', { sessionId, error: why.slice(0, 200) });
        return sideCard('旁路提问没有完成', why.slice(0, 300), { tone: 'error' });
      }
    })();
    return {
      pendingCard: sideCard('正在旁路回答…', `「${question.length > 60 ? `${question.slice(0, 60)}…` : question}」\n当前任务继续进行。`, { noActions: true }),
      completion,
    };
  },
  /**
   * `/send <path>`: hand a file from this conversation's workspace to the chat.
   *
   * The workspace is where the agent writes and the chat is where the person is, and until this existed
   * the only way to receive an artifact was to go and find the machine that produced it. The path is
   * resolved against the session's own directory and confined to it (`resolveArtifact`), because the
   * input comes from a chat message and this process holds the user's privileges.
   */
  async doSend(this: any, conversationKey, target, /** @type {{message?: any, replyToCard?: boolean}} */ { message, replyToCard }: any = {}) {
    if (!target) {
      return infoCard(
        '没有指定文件',
        '请点击回复卡片底部的附件按钮发送，或直接让助手把工作目录里的图片/文件发给你。',
      );
    }
    const failSend = (title, why) => {
      this.log.warn('file delivery refused or failed', {
        conversationKey,
        target,
        why,
      });
      this.trail?.recordFailure?.('artifact.failed', {
        conversationKey,
        target,
        why,
      });
      return errorCard(title, why);
    };
    if (!this.artifacts?.sendPath) {
      return failSend('无法发送文件', '这个 Host 没有提供出站上传通道。');
    }
    const sessionId = this.boundSession(conversationKey);
    const located = sessionId
      ? await this.router.sessionCwd?.(sessionId)
      : { why: '这个对话还没有绑定会话，先发一条消息让它开始。' };
    // **Say which of the three it was**, instead of the one message that only fitted the first case.
    if (!located?.cwd) return failSend('没有发送', located?.why ?? '无法确定这个对话的工作目录。');
    const isPlanFile =
      (target.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(target)) &&
      (/[/\\](?:\.(?:cursor|dsh)[/\\]plans|dsh-plans|claude-plans|kiro-plans)[/\\][^/\\]+\.plan\.md$/i.test(target) ||
        /[/\\]\.kiro[/\\](?:specs|steering)[/\\].+\.md$/i.test(target));
    // **A chip on the reply card follows the same rule as `![](path)` in the answer.** The chip names a
    // file this turn wrote, and the answer may already send any explicit local path
    // (`prepareAnswerImages`). Confining only the chip to the workspace offered a button for
    // `~/.claude/projects/…/memory/x.md` and then refused it: 「只能发送当前工作目录里的文件」 (11-17…11-22).
    // A symlink inside the workspace that points out is still refused by `resolveArtifact`.
    const file = await resolveArtifact(located.cwd, target, { allowAbsolute: isPlanFile || replyToCard === true });
    if (file.ok !== true) return failSend('没有发送', file.why);
    try {
      // **Into the topic when the command was typed in one, or under the reply card when clicked on one.**
      // A file posted with `receive_id` lands at the chat level, so in a topic group it appears outside
      // the conversation the reader is in; a card action carries `messageId` (the card itself) and no
      // `threadId`, so replying to the card keeps the file anchored to the answer. In a normal (non-topic)
      // group or direct chat, `inThread` must be `false` so Feishu posts the file into the main chat
      // timeline instead of burying it inside a collapsed sub-thread under the card.
      const replyTo = replyToCard ? message?.messageId : message?.threadId ? message.messageId : undefined;
      const inThread = Boolean(
        message?.threadId || this.replies?.triggers?.get?.(conversationKey)?.threadId,
      );
      const sent = await this.artifacts.sendPath(chatIdOf(conversationKey), file, {
        replyTo,
        ...(replyTo ? { inThread } : {}),
      });
      // The sender can refuse *after* resolving the path: it re-measures the bytes it actually read, so a
      // file that grew between the two is refused here rather than by Feishu's opaque limit error.
      if (sent?.ok === false) return failSend('没有发送', sent.why);
      this.trail?.recordAlways?.('artifact.sent', {
        conversationKey,
        name: file.name,
        bytes: file.size,
        kind: file.kind,
        uploaded: sent.uploaded,
      });
      return successCard(
        '已发送',
        `${file.name} · ${formatBytes(file.size)}${sent.uploaded ? '' : '（复用已上传的文件）'}`,
      );
    } catch (error) {
      const why = error?.isScopeMissing
        ? '应用缺少 im:resource 权限，请到开放平台补上这个权限再试。'
        : String(error?.message ?? error);
      return failSend('发送失败', why);
    }
  },
  /**
   * Execute the pending Plan mode `.plan.md` when the user clicks "▶️ 开始执行计划" on a finished reply card.
   */
  async doExecutePlan(
    this: any,
    conversationKey,
    /** @type {{message?: any, sessionId?: string, customPrompt?: string}} */ {
      message,
      sessionId: explicitSessionId,
      customPrompt,
    }: any = {},
  ) {
    const sessionId = this.boundSession(conversationKey) || explicitSessionId;
    if (!sessionId) return null;
    if (this.replies?.isActive?.(conversationKey)) {
      return null;
    }
    const chatId = chatIdOf(conversationKey);
    const prompt =
      typeof customPrompt === 'string' && customPrompt.trim()
        ? customPrompt.trim()
        : '同意，按这个计划开始执行';
    this.replies?.noteTrigger?.(conversationKey, {
      chatId,
      messageId: message?.messageId,
      threadId: message?.threadId,
      chatType: message?.chatType,
      senderId: message?.operator?.openId,
      text: prompt,
    });
    let opened = false;
    try {
      await this.router.prompt({
        conversationKey,
        text: prompt,
        images: [],
        requestId: `feishu-exec-plan:${sessionId}:${Date.now()}`,
        onSession: (id) => {
          if (opened) return this.replies?.claimPrompt?.(conversationKey, { sessionId: id, prompt });
          opened = true;
          return this.replies?.rollover?.({ conversationKey, sessionId: id, prompt });
        },
      });
    } catch (error) {
      this.log.warn('doExecutePlan failed', {
        conversationKey,
        sessionId,
        error: String(error?.message ?? error),
      });
      if (opened) {
        this.replies?.finalize?.(conversationKey, {
          reason: 'error',
          errorText: String(error?.message ?? error),
        });
      }
    }
    return null;
  },
  /**
   * Compact the conversation's context.
   *
   * Compaction needs the live agent — it rewrites the session surface around a summarised region —
   * so a session with no agent yet has nothing to compact, and one that is mid-turn has an unstable
   * surface. Both are reported as-is rather than waiting: a `/compact` that silently hangs is worse
   * than one that says "finish the reply first".
   */
  async doCompact(this: any, conversationKey, { fromMenu = false, message: triggerMessage }: any = {}) {
    const scope = conversationKey
      ? this.scopeFor(conversationKey, this.boundSession(conversationKey))
      : undefined;
    const reply = (tone: 'info' | 'success' | 'warning' | 'error', title: string, text: string) => {
      if (fromMenu) {
        const noteTone = tone === 'info' ? 'success' : tone;
        return this.viewStatus(conversationKey, {
          message: triggerMessage,
          note: `${title}：${text}`,
          noteTone,
        });
      }
      if (tone === 'success') return successCard(title, text, scope);
      if (tone === 'warning') return warningCard(title, text, scope);
      if (tone === 'error') return errorCard(title, text, scope);
      return infoCard(title, text, scope);
    };

    const sessionId = this.boundSession(conversationKey);
    if (!sessionId) return reply('info', '没有会话', '直接发送消息即可开始新对话。');

    const compaction = this.ctxCompaction();
    if (!compaction?.compactNow) return reply('warning', '无法压缩', '本 Host 没有提供上下文压缩服务。');

    const agent = await this.router.agentFor(sessionId);
    if (!agent) {
      return reply('info', '无需压缩', '这个会话还没有运行记录，先发一条消息再压缩。');
    }

    try {
      // **`compactNow(agent, signal)`** — the live *Agent*, not a `{sessionId, agent}` envelope. The
      // Host's compaction seam calls `agent.runMaintenance` on its first argument, so passing an
      // object made this command fail on every single use with a TypeError that the catch below then
      // reported as 「压缩失败」.
      const result = await compaction.compactNow(agent, AbortSignal.timeout(180_000));
      this.harness?.statsCache?.delete?.(sessionId);
      if (!result) return reply('info', '无需压缩', '自上次压缩以来没有新的对话内容。');
      // The committed result describes the *shadowed* history: the sequences folded away, and what
      // they were worth. `messageCount`/`foldedCount` were never fields of it, so the card fell
      // through to the generic sentence even when a real number was available.
      const folded = result.shadowedSeqs?.length ?? 0;
      const tokens = Number(result.shadowedTokenCount) || 0;
      return reply(
        'success',
        '上下文已压缩',
        folded
          ? `已折叠 ${folded} 条历史${tokens ? `（约 ${formatTokens(tokens)} tokens）` : ''}，后续对话基于摘要继续。`
          : '后续对话基于摘要继续，响应更快、更省上下文。',
      );
    } catch (error) {
      const message = String(error?.message ?? error);
      // A turn in flight makes the session surface unstable, so compaction refuses. Saying so is more
      // useful than echoing the service's own wording — and the seam reports a **code** alongside the
      // sentence, so both are read: its wording contains neither 进行中 nor the word "busy".
      if (error?.code === 'busy' || /进行中|in progress|busy|active compaction|not idle/.test(message)) {
        return reply('warning', '暂时无法压缩', '当前有回复正在生成，等它完成后再压缩。');
      }
      if (error?.code === 'cancelled' || /\babort/i.test(message)) {
        return reply('info', '已取消压缩', '压缩没有执行，会话内容未改变。');
      }
      return reply('error', '压缩失败', message);
    }
  },
  /**
   * Turn the diagnostic trail on or off.
   *
   * This exists because the channel is only reachable through Feishu: when a reply misbehaves, the
   * person who can see it is in the chat, not at the config page. Without a switch here, diagnosing
   * a streaming problem means a round-trip through the GUI and a restart.
   *
   * Scope is deliberately honest: it lasts until the plugin reloads, and it says so.
   */
  async doDebug(this: any, arg) {
    const trail = this.trail;
    if (!trail?.path) {
      return errorCard('无法写入诊断日志', '状态目录不可用，本环境无法保存诊断记录。');
    }
    const wanted = String(arg ?? '').toLowerCase();
    const on = wanted === 'off' ? false : wanted === 'on' ? true : !trail.active;
    trail.force(on);
    return on
      ? successCard('已开启渠道诊断', `诊断记录写入：\n${plain(trail.path, 120)}\n\n把这条路径发给我即可排查。插件重载后自动关闭。`)
      : infoCard('已关闭渠道诊断', '诊断记录不再写入。');
  },
  /** The archive filter every session listing goes through, so `/resume` cannot show a hidden row. */
  archivedFilter(this: any) {
    const state = this.state;
    return (sessionId) => state?.isArchived?.(sessionId) === true;
  },
  ctxCompaction(this: any) {
    return this.harness.ctx.get('compaction');
  },
  /**
   * `/pin [summary]`: sync a key conclusion, quoted message, or latest reply card to the group's
   * top notice banner, pin tray, and group description.
   *
   * @param {string} conversationKey
   * @param {string} [target]
   * @param {{message?: any}} [input]
   */
  async doPin(this: any, conversationKey, target = '', { message }: any = {}) {
    const rawChatId = chatIdOf(conversationKey);
    const sessionId = this.boundSession(conversationKey);
    const groupChatId =
      message?.chatType === 'group' || String(rawChatId).startsWith('oc_')
        ? rawChatId
        : sessionId
          ? this.groups?.groupOfSession?.(sessionId)
          : undefined;
    if (!groupChatId) {
      return infoCard(
        '仅在会话群中生效',
        '当前对话还没有关联的飞书会话群。请在会话群中使用 `/pin`，或先发送 `/new 会话名称` 创建会话群。',
      );
    }

    const customText = String(target ?? '').trim();
    const quotedId = message?.replyToMessageId;

    // 1. Quoted message + `/pin` (with or without custom summary override)
    if (quotedId) {
      const pinTargetId = this.replies?.cardMessageForCot?.(quotedId) ?? quotedId;
      let summary = customText;
      if (!summary) {
        const fetchedText = await this.groups?.openApi
          ?.getMessage?.(quotedId)
          .then((m) => (m?.msgType === 'post' && (m.text === 'Working' || m.text === 'Completed') ? undefined : m?.text))
          .catch(() => undefined);
        summary = this.replies?.answerForMessage?.(quotedId) ?? fetchedText ?? '';
      }
      try {
        await this.groups.pinChatSummary(groupChatId, { messageId: pinTargetId, summary });
        return successCard(
          '已置顶并同步群简介',
          summary
            ? `已将引用的消息置顶到群聊顶部，并同步更新群简介：\n📌 ${plain(summary, 120)}`
            : '已将引用的消息置顶到群聊顶部横幅。',
        );
      } catch (error) {
        return errorCard('置顶失败', `无法置顶该消息：${plain(String(error?.message ?? error), 160)}`);
      }
    }

    // 2. Explicit `/pin <关键结论>`
    if (customText) {
      try {
        await this.groups.pinChatSummary(groupChatId, { summary: customText });
        return successCard(
          '已同步关键结论',
          `📌 ${plain(customText, 160)}\n\n已同步写入本群简介，新进群成员可直接在群资料与顶部查看。`,
        );
      } catch (error) {
        return errorCard('同步失败', `无法更新群置顶信息：${plain(String(error?.message ?? error), 160)}`);
      }
    }

    // 3. Bare `/pin`: auto-detect the latest finished reply card or active session goal
    const lastCard =
      this.replies?.lastCardFor?.(conversationKey) ??
      (groupChatId !== conversationKey ? this.replies?.lastCardFor?.(groupChatId) : undefined);
    const goal = sessionId ? await this.router?.goalView?.(sessionId).catch(() => undefined) : undefined;
    const summary = lastCard?.answer || goal?.objective || '';
    if (!lastCard?.messageId && !summary) {
      return infoCard(
        '用法：/pin [关键结论]',
        '• 直接发 `/pin`：自动把最近一条 AI 回复置顶并同步到群简介\n' +
          '• 引用任意消息发 `/pin`：将该条消息固定到群置顶横幅\n' +
          '• 发 `/pin <结论内容>`：把指定结论写入群简介并生成置顶卡',
      );
    }
    try {
      await this.groups.pinChatSummary(groupChatId, {
        messageId: lastCard?.messageId,
        summary,
      });
      return successCard(
        '已同步到群置顶与群简介',
        summary
          ? `已将最新核心结论同步到群置顶与群简介：\n📌 ${plain(summary, 140)}`
          : '已将最近一条回复卡片固定到群置顶横幅。',
      );
    } catch (error) {
      return errorCard('置顶失败', `无法同步群置顶信息：${plain(String(error?.message ?? error), 160)}`);
    }
  },
  /**
   * `/update [now | auto [on|off] | perms]`: check for updates, run a self-update, toggle auto-update.
   * `perms` is kept as an alias and opens the permission report on the `/cli` card.
   *
   * @param {string} conversationKey
   * @param {string[]} [args]
   * @param {{ message?: any }} [opts]
   */
  async handleUpdateCommand(this: any, conversationKey, args: any = [], { message }: any = {}) {
    const sub = String(args[0] ?? '').trim().toLowerCase();
    if (sub === 'now' || sub === 'run' || sub === 'install') {
      return this.doUpdateNow(conversationKey, { message });
    }
    if (sub === 'auto' || sub === 'autoupdate' || sub === 'auto-update') {
      const arg1 = String(args[1] ?? '').trim().toLowerCase();
      let nextVal;
      if (['on', 'true', '1', 'yes', 'open', '开启', '开'].includes(arg1)) {
        nextVal = true;
      } else if (['off', 'false', '0', 'no', 'close', '关闭', '关'].includes(arg1)) {
        nextVal = false;
      } else {
        nextVal = !(this.config?.autoUpdate === true);
      }
      return this.doToggleAutoUpdate(conversationKey, nextVal);
    }
    if (sub === 'perms' || sub === 'perm' || sub === 'permissions') {
      return this.doSyncPermissions(conversationKey, { message });
    }
    return this.viewUpdate(conversationKey);
  },

  /**
   * `/yolo [on|off]` and the run-mode card's toggle chip share this: flip `codexYolo`, persist it,
   * recycle the live codex adapters, and re-render the mode card with the outcome.
   */
  async applyYoloMode(this: any, conversationKey, next: boolean) {
    if (this.config) {
      this.config.codexYolo = next;
    }
    try {
      const settings = this.harness?.ctx?.get?.('settings');
      if (settings?.mutate) {
        const ops: any[] = [{ op: 'set', path: ['codexYolo'], value: next }];
        try {
          await settings.mutate('feishu-gateway', ops);
        } catch {
          await settings.mutate('channel-feishu', ops);
        }
      }
    } catch (err) {
      this.log?.warn?.('持久化 codexYolo 配置失败', { error: String((err as any)?.message ?? err) });
    }
    // The override rides on the adapter's environment, so live codex subprocesses must be recycled
    // for it to reach them; the next prompt respawns with the shim.
    // Busy sessions are recycled when their answer ends, so the toggle never cuts one off
    const codex = this.router?.ctx?.engineHub?.codex;
    let recycled = 0;
    try {
      recycled = codex?.recycleClients?.() ?? 0;
    } catch (err) {
      this.log?.warn?.('recycle codex clients failed', { error: String((err as any)?.message ?? err) });
    }
    const blocked = next ? String(codex?.yoloUnavailableReason?.() ?? '') : '';
    if (blocked) {
      return this.viewPreset(conversationKey, {
        note: `YOLO 已记为开启，但暂不生效：${blocked}。`,
        noteTone: 'warning',
      });
    }
    const respawn = recycled ? `已重建 ${recycled} 个空闲的 Codex 进程，` : '';
    const note = next
      ? `YOLO 已开启：Codex 自动放行的操作不再经过 Guardian 审查。${respawn}下一条消息生效，进行中的回答结束后生效。危险操作从此没有第二道安全网。`
      : `YOLO 已关闭：Codex 恢复按 ~/.codex/config.toml 的 approvals_reviewer 设置审查。${respawn}下一条消息生效。`;
    return this.viewPreset(conversationKey, { note, noteTone: next ? 'warning' : 'success' });
  },

  async handleYoloCommand(this: any, conversationKey, args: any = []) {
    const raw = String(args[0] ?? '').trim().toLowerCase();
    const current = this.config?.codexYolo === true;
    let next = current;
    if (['on', 'true', '1', 'yes', 'open', '开启', '开'].includes(raw)) next = true;
    else if (['off', 'false', '0', 'no', 'close', '关闭', '关'].includes(raw)) next = false;
    else next = !current;
    return this.applyYoloMode(conversationKey, next);
  },
  /**
   * Toggle `autoUpdate` setting and persist it to `gateway-config.json`.
   *
   * @param {string} conversationKey
   * @param {boolean} enabled
   */
  async doToggleAutoUpdate(this: any, conversationKey, enabled) {
    const next = Boolean(enabled);
    if (this.config) {
      this.config.autoUpdate = next;
    }
    try {
      const settings = this.harness?.ctx?.get?.('settings');
      if (settings?.mutate) {
        const ops: any[] = [{ op: 'set', path: ['autoUpdate'], value: next }];
        try {
          await settings.mutate('feishu-gateway', ops);
        } catch {
          await settings.mutate('channel-feishu', ops);
        }
      }
    } catch (err) {
      this.log?.warn?.('持久化 autoUpdate 配置失败', { error: String(err?.message ?? err) });
    }
    return this.viewUpdate(conversationKey, {
      note: next
        ? '已开启自动更新：每日早上 11:00 检测到新版本时将在空闲时自动升级并发送通知提醒。'
        : '已关闭自动更新（默认）：每日早上 11:00 检测到新版本时将发送通知卡片，其他时间可随时手动更新。',
      noteTone: 'success',
    });
  },
  /**
   * Render the `/update` status card.
   */
  async viewUpdate(this: any, conversationKey, extra: any = {}) {
    const scope = conversationKey
      ? this.scopeFor(conversationKey, this.boundSession(conversationKey))
      : undefined;
    if (this._updatingState && !extra.forceNormal) {
      return updateCard({
        hasUpdate: false,
        restarting: true,
        installing: true,
        currentBuildId: this._updatingState.fromBuildId,
        latestBuildId: this._updatingState.toBuildId,
        autoUpdate: this.config?.autoUpdate === true,
        scope,
        note: `⏳ ${this._updatingState.step || '正在后台下载并安装更新，请稍候…'}`,
        noteTone: 'info',
      });
    }
    const status = await checkForUpdate({
      releaseBaseUrl: this.config?.releaseBaseUrl,
    });
    // The /env dashboard shows this without asking the release source again
    this._lastUpdateCheck = status;
    return updateCard({
      ...status,
      autoUpdate: this.config?.autoUpdate === true,
      scope,
      ...extra,
    });
  },
  /**
   * Perform the update and schedule a zero-downtime worker reload.
   *
   * @param {string} conversationKey
   * @param {{ message?: any, replaceCard?: (card: any) => Promise<void> }} [opts]
   */
  async doUpdateNow(this: any, conversationKey, { message, replaceCard }: any = {}) {
    const scope = conversationKey
      ? this.scopeFor(conversationKey, this.boundSession(conversationKey))
      : undefined;
    if (this._updatingState) {
      return this.viewUpdate(conversationKey);
    }
    const stateDir = this.state?.dir || this.harness?.ctx?.stateDir || this.harness?.ctx?.baseDir || undefined;
    const isCardClick = Boolean(message?.action);
    const targetChatId = message?.chatId || chatIdOf(conversationKey);
    const localInfo = getLocalVersionInfo();

    this._updatingState = {
      fromBuildId: localInfo.buildId,
      toBuildId: localInfo.buildId,
      step: '正在检查远端最新版本…',
    };

    const pushProgressCard = async (stepText: string, patch: Record<string, any> = {}) => {
      if (!this._updatingState) return;
      this._updatingState.step = stepText;
      if (patch.toBuildId) this._updatingState.toBuildId = patch.toBuildId;
      if (typeof replaceCard === 'function') {
        const progressCard = updateCard({
          hasUpdate: false,
          restarting: true,
          installing: true,
          currentBuildId: this._updatingState.fromBuildId,
          latestBuildId: this._updatingState.toBuildId,
          autoUpdate: this.config?.autoUpdate === true,
          scope,
          note: `⏳ ${stepText}`,
          noteTone: 'info',
          ...patch,
        });
        await Promise.resolve(replaceCard(progressCard)).catch(() => {});
      }
    };

    try {
      await pushProgressCard('正在连接版本源并下载更新包，请稍候…');
      const outcome = await performUpdate({
        releaseBaseUrl: this.config?.releaseBaseUrl,
        stateDir,
        force: true,
        onProgress: (step) => {
          void pushProgressCard(step);
        },
      });
      this._updatingState = null;
      const restartingCard = updateCard({
        hasUpdate: false,
        restarting: true,
        installMode: outcome.mode,
        currentBuildId: outcome.fromBuildId,
        latestBuildId: outcome.toBuildId,
        latestVersion: outcome.toVersion,
        notes: outcome.notes,
        autoUpdate: this.config?.autoUpdate === true,
        scope,
        note: outcome.updated
          ? `新版本 v${outcome.toBuildId} 已校验就绪，正在平滑重启网关（约 2 秒），重启后此卡片将自动刷新…`
          : `正在平滑热重载网关 (v${outcome.toBuildId})，完成后此卡片将自动刷新…`,
        noteTone: 'success',
      });
      let pendingMessageId = isCardClick ? message?.messageId : undefined;
      let alreadySent = false;
      if (!isCardClick && targetChatId) {
        const ch = this.harness?.ctx?.connection?.channel;
        if (ch && typeof ch.send === 'function') {
          try {
            const sent = await ch.send(targetChatId, {
              card: restartingCard,
              ...(message?.messageId ? { replyTo: message.messageId } : {}),
              ...(message?.threadId ? { inThread: true } : {}),
            });
            if (sent?.messageId) {
              pendingMessageId = sent.messageId;
              alreadySent = true;
            }
          } catch {}
        }
      }
      if (pendingMessageId || targetChatId) {
        await savePendingUpdateCard(stateDir, {
          messageId: pendingMessageId,
          chatId: targetChatId,
          fromBuildId: outcome.fromBuildId,
          toBuildId: outcome.toBuildId,
          notes: outcome.notes,
        }).catch((error) => {
          this.log.warn('无法记录热更新卡片', { error: String(error?.message ?? error) });
        });
      }
      triggerGatewayReload(isCardClick ? 900 : 600);
      return alreadySent ? null : restartingCard;
    } catch (error) {
      this._updatingState = null;
      return this.viewUpdate(conversationKey, {
        forceNormal: true,
        note: `更新失败：${plain(String(error?.message ?? error), 120)}`,
        noteTone: 'error',
      });
    }
  },
  /**
   * Inspect current bot permissions against the checklist and generate an incremental permission-upgrade link.
   * The report is drawn on the `/cli` card, next to the app binding it belongs to.
   */
  async doSyncPermissions(this: any, conversationKey, { message, replaceCard }: any = {}) {
    const permissions = await inspectBotPermissions({
      openApi: this.groups?.openApi,
      config: this.config,
    }).catch(() => undefined);
    const sid = this.boundSession(conversationKey);
    if (permissions?.inspected) {
      if (permissions.allTagGranted) {
        this.groups?.resetTagScopeAvailability?.();
        if (sid) {
          void this.groups?.syncSessionTags?.(sid, chatIdOf(conversationKey));
        }
      }
      // If `application:application:patch` is already granted, immediately sync & publish the Bot Custom Menu
      void this.groups?.openApi?.syncBotCustomMenu?.({ force: true }).catch(() => {});
      void this.syncPanel?.({ sessionId: sid }).catch(() => {});
    }
    try {
      const settings = this.harness?.ctx?.get?.('settings');
      const { url } = await createPermissionSyncLink({
        config: this.config,
        log: this.log,
        onPersist: async (patch) => {
          if (settings?.mutate) {
            const ops = Object.entries((patch) as Record<string, any>).map(([k, v]: any) => ({
              op: 'set',
              path: [k],
              value: v,
            }));
            await settings.mutate('feishu-gateway', ops).catch(() => settings.mutate('channel-feishu', ops));
          }
          // As soon as the user confirms the incremental permission upgrade in Feishu, automatically
          // sync the `/` slash skill panel and create/publish the P2P Bot Custom Menu!
          void this.groups?.openApi?.syncBotCustomMenu?.({ force: true }).catch(() => {});
          void this.syncPanel?.({ sessionId: this.boundSession(conversationKey) }).catch(() => {});
        },
      });
      let note = '已检测机器人权限清单并生成飞书授权确认链接';
      let noteTone = 'success';
      if (permissions?.inspected) {
        if (permissions.allDefaultGranted && permissions.allTagGranted) {
          note = `权限检测完成：清单内权限（${permissions.defaultTotal}/${permissions.defaultTotal}）与清单外权限（${permissions.tagTotal}/${permissions.tagTotal}）均已全部开通`;
        } else if (permissions.allDefaultGranted && !permissions.allTagGranted) {
          note = `清单内权限（${permissions.defaultGrantedCount}/${permissions.defaultTotal}）已全部开通；清单外权限尚有 ${permissions.tagMissingScopes.length} 项未开通，可点击下方按钮前往开放平台开通`;
          noteTone = 'warning';
        } else {
          note = `检测到清单内有 ${permissions.defaultMissingScopes.length} 项权限未开通，请点击下方按钮一键开通`;
          noteTone = 'warning';
        }
      }
      return this.viewCli(conversationKey, {
        message,
        replaceCard,
        showPermissions: true,
        permissions,
        permUrl: url,
        note,
        noteTone,
      });
    } catch (error) {
      return this.viewCli(conversationKey, {
        message,
        replaceCard,
        showPermissions: true,
        permissions,
        note: `已刷新权限清单状态（增量授权链接生成失败：${plain(String(error?.message ?? error), 100)}）`,
        noteTone: permissions?.inspected ? 'warning' : 'error',
      });
    }
  },
  /**
   * Handle button clicks on the `/update` card.
   */
  async onUpdateAction(this: any, action, conversationKey, message) {
    if (action.op === UPDATE_RUN) {
      return this.doUpdateNow(conversationKey, { message, replaceCard: action.replaceCard });
    }
    if (action.op === UPDATE_AUTO) {
      const nextVal = typeof action.auto === 'boolean' ? action.auto : !(this.config?.autoUpdate === true);
      return this.doToggleAutoUpdate(conversationKey, nextVal);
    }
    // Cards drawn before the check moved to `/cli` still send this.
    if (action.op === UPDATE_PERMS) {
      return this.doSyncPermissions(conversationKey, { message, replaceCard: action.replaceCard });
    }
    return this.viewUpdate(conversationKey, {
      note: '已检查远端最新版本',
      noteTone: 'success',
    });
  },
};
