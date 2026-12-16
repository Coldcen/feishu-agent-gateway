/**
 * Sweeps that keep group lifecycle state in line with session state.
 *
 * Group names are deliberately outside reconciliation. They belong to Feishu users and are never
 * compared with or written from session titles.
 *
 * @module src/channels/feishu/bridge/groups/reconcile
 */

export const reconcileHandlers = {
  /** Every group record, for the scans that are cheap and rare (reverse lookup, uuid history). */
  allGroupRecords(this: any) {
    return this.state.allGroups?.() ?? {};
  },

  /** Disband session groups that have remained without a human member for the grace period. */
  async reconcileOrphans(this: any, /** @type {{delayMs?: number}} */ { delayMs = 0 }: any = {}) {
    let checked = 0;
    let orphaned = 0;
    let reaped = 0;
    for (const [chatId, record] of Object.entries((this.allGroupRecords()) as Record<string, any>)) {
      if (!record?.boundAt || record?.detachedAt) continue;
      if (checked > 0 && delayMs > 0) await new Promise<any>((resolve) => setTimeout(resolve, delayMs));
      checked += 1;

      let members;
      try {
        members = await this.openApi.listChatMembers(chatId);
      } catch (error) {
        this.trail?.record?.('group.orphan-unreadable', { chatId });
        this.log.debug('could not read a group’s members for the orphan sweep', {
          chatId,
          error: String(error?.message ?? error),
        });
        continue;
      }

      this.rememberMembers?.(chatId, members);
      if (this.hasPerson(members)) {
        if (record.orphanSince) {
          await this.state.markGroup(chatId, { orphanSince: null });
          this.trail?.record?.('group.orphan-cleared', { chatId });
        }
        continue;
      }

      const since = Number(record.orphanSince);
      if (!Number.isFinite(since) || since <= 0) {
        await this.state.markGroup(chatId, { orphanSince: this.now() });
        this.trail?.record?.('group.orphan-noted', { chatId });
        orphaned += 1;
        continue;
      }
      if (this.now() - since < this.orphanGraceMs) {
        orphaned += 1;
        continue;
      }

      try {
        await this.disband(chatId, { reason: 'orphaned' });
        reaped += 1;
        this.trail?.recordAlways?.('group.orphan-reaped', {
          chatId,
          sessionId: this.state.sessionFor(chatId) ?? record.sessionId ?? null,
        });
        this.log.info('disbanded a session group nobody is in', { chatId, since });
      } catch (error) {
        this.log.warn('an empty session group could not be disbanded', {
          chatId,
          error: String(error?.message ?? error),
        });
      }
    }
    if (reaped > 0) this.log.info('orphan sweep finished', { checked, orphaned, reaped });
    return { checked, orphaned, reaped };
  },

  /** A member is a person unless the platform positively identifies it as this bot. */
  hasPerson(this: any, members: any = []) {
    const botId = typeof this.botId === 'function' ? this.botId() : undefined;
    return members.some((member) => {
      const id = member?.id;
      if (typeof id !== 'string' || !id) return false;
      if (botId && id === botId) return false;
      if (member?.idType === 'app_id') return false;
      return true;
    });
  },

  /**
   * Make each managed group's archive metadata agree with the session archive sets.
   *
   * This sweep updates only `archivedAt`. It never reads or writes the group name.
   */
  async reconcileArchives(this: any) {
    const registry = this.ctx?.get?.('workspaceRegistry');
    let registryArchived: any[] = [];
    try {
      registryArchived = registry?.archivedSessionIds ?? [];
    } catch {
      // Keep this channel's own archive set; the next pass retries the registry read.
    }
    const archived = new Set<any>([...registryArchived, ...(this.state.archivedIds?.() ?? [])]);
    let didArchive = 0;
    let didRestore = 0;
    let checked = 0;
    for (const [chatId, record] of Object.entries((this.allGroupRecords()) as Record<string, any>)) {
      if (!record?.boundAt || record?.detachedAt) continue;
      const sessionId = this.state.sessionFor?.(chatId) ?? record.sessionId;
      if (!sessionId) {
        if (!record.archivedAt) {
          await this.markArchived(chatId);
          didArchive += 1;
        }
        continue;
      }
      checked += 1;
      const isArchived = archived.has(sessionId);
      if (isArchived && !record.archivedAt) {
        await this.markArchived(chatId);
        didArchive += 1;
      } else if (!isArchived && record.archivedAt) {
        await this.clearArchived(chatId);
        didRestore += 1;
      }
    }
    if (didArchive > 0 || didRestore > 0) {
      this.log.info('session-group archive state reconciled', { checked, archived: didArchive, restored: didRestore });
    }
    return { archived: didArchive, restored: didRestore, checked };
  },
};
