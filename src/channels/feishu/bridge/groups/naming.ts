/**
 * Group metadata and non-name group notices.
 *
 * Group names belong exclusively to Feishu users. Session titles, archive state, and bind state never
 * write a group name, and a Feishu rename never writes a session title.
 *
 * @module src/channels/feishu/bridge/groups/naming
 */

export const namingHandlers = {
  /** The stored metadata for one group. */
  record(this: any, chatId) {
    return this.state.groupFor(chatId);
  },

  /** Read and persist the current Feishu name without writing it or touching a session title. */
  async refreshGroupName(this: any, chatId) {
    try {
      const chat = await this.openApi.getChat(chatId);
      if (typeof chat?.name !== 'string' || !chat.name) return this.state.groupFor(chatId)?.groupName;
      await this.state.markGroup(chatId, { groupName: chat.name });
      return chat.name;
    } catch (error) {
      this.log.debug('could not refresh the user-managed group name', {
        chatId,
        error: String(error?.message ?? error),
      });
      return this.state.groupFor(chatId)?.groupName;
    }
  },

  /** Mark the bound session archived without changing the user-managed group name. */
  async markArchived(this: any, chatId) {
    const record = this.state.groupFor(chatId);
    if (!record) return { skipped: 'unmanaged' };
    if (record.archivedAt) return { skipped: 'unchanged' };
    await this.state.markGroup(chatId, { archivedAt: this.now() });
    return { archived: true, name: record.groupName };
  },

  /** Clear archive state without changing or restoring any group name. */
  async clearArchived(this: any, chatId) {
    const record = this.state.groupFor(chatId);
    if (!record?.archivedAt) return { skipped: 'not-archived' };
    await this.state.markGroup(chatId, { archivedAt: null });
    return { restored: true, name: record.groupName };
  },

  /**
   * Automatically sync a session's Goal status and objective to its Feishu group description.
   *
   * This updates only the description. It never reads or writes the group name.
   *
   * @param {{id?: string}} session
   * @param {{goal?: {objective?: string, phase?: string, maxGoalRounds?: number, blockedReason?: string}, roundsStarted?: number}} [data]
   */
  async syncGoalNotice(this: any, session, data) {
    const chatId = this.groupOfSession(session?.id);
    if (!chatId) return { skipped: 'no-group' };
    // A group someone brought the bot into keeps its own description; only `/pin`, asked for by a
    // person in the room, writes there.
    if (this.state.groupFor?.(chatId)?.createdByBot === false) return { skipped: 'user-group' };
    const goal = data?.goal;
    let description = '';
    if (goal && typeof goal === 'object' && goal.objective) {
      // **The Host's phase vocabulary, verbatim.** `dsh-goal` folds exactly four: `active`, `paused`,
      // `blocked`, `complete`. This used to test `'completed'`, which nothing ever emits, so a finished
      // goal was written into the group description as 「进行中」 and stayed there for good — a goal
      // only produces mutations, and a completed one produces none, so nothing ever corrected it.
      const phaseLabel =
        goal.phase === 'complete'
          ? '已完成'
          : goal.phase === 'blocked'
            ? '受阻'
            : goal.phase === 'paused'
              ? '已暂停'
              : '进行中';
      // Same rule as the card's strip: no round text before the first automatic round, so a brand-new
      // goal does not advertise 「第 0/256 轮」.
      const rounds =
        Number.isFinite(data?.roundsStarted) &&
        Number(data.roundsStarted) > 0 &&
        Number.isFinite(goal.maxGoalRounds)
          ? ` · 第 ${data.roundsStarted}/${goal.maxGoalRounds} 轮`
          : '';
      const cleanObj = String(goal.objective).replace(/\s+/g, ' ').trim();
      const blocker = goal.blockedReason ? `（受阻：${String(goal.blockedReason).replace(/\s+/g, ' ').trim()}）` : '';
      description = `🎯 目标（${phaseLabel}${rounds}）：${cleanObj}${blocker}`.slice(0, 200);
    }
    if (this.syncedDescriptions?.get(chatId) === description) {
      return { skipped: 'unchanged', description };
    }
    try {
      await this.openApi.updateChat(chatId, { description });
      this.syncedDescriptions?.set(chatId, description);
      this.trail?.recordAlways?.('group.goal-synced', { chatId, sessionId: session?.id, phase: goal?.phase ?? 'cleared' });
      return { synced: true, chatId, description };
    } catch (error) {
      this.log.debug('could not sync goal description to group', {
        chatId,
        error: String(error?.message ?? error),
      });
      return { skipped: 'error' };
    }
  },

  /** Pin a message and optionally copy its summary to the group description. */
  async pinChatSummary(this: any, chatId, { messageId, summary }: any = {}) {
    if (!chatId) return { ok: false, why: 'missing chatId' };
    let pinned = false;
    if (messageId) {
      await this.openApi.pinMessage(messageId);
      pinned = true;
      await this.openApi.putChatTopNotice?.(chatId, messageId).catch((error) => {
        this.log.debug('could not put chat top notice banner', {
          chatId,
          messageId,
          error: String(error?.message ?? error),
        });
      });
    }
    let descriptionUpdated = false;
    if (summary) {
      const clean = String(summary).replace(/\s+/g, ' ').trim();
      if (clean) {
        const description = `📌 关键结论：${clean}`.slice(0, 200);
        try {
          await this.openApi.updateChat(chatId, { description });
          this.syncedDescriptions?.set(chatId, description);
          descriptionUpdated = true;
        } catch (error) {
          this.log.debug('could not update group description with pinned summary', {
            chatId,
            error: String(error?.message ?? error),
          });
        }
      }
    }
    this.trail?.recordAlways?.('group.summary-pinned', { chatId, messageId: messageId ?? null, descriptionUpdated });
    return { ok: true, pinned, descriptionUpdated };
  },
};
