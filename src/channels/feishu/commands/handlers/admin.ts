/**
 * The per-group administration command: `/admin [-list | -add @某人 [@更多人 ...] | -remove @某人]`.
 *
 * **Two kinds of administrator, and this family only ever writes one of them.**
 *
 *  - A **system administrator** is installation-wide: the WebUI's「默认参与人」/`defaultMembers`
 *    (and, for the legacy `/member` writer, `state.admins`). It governs every group and every
 *    conversation, so it stays a deployment decision made outside the chat.
 *  - A **temporary administrator** is a grant made *inside one group* (`state.tempAdmins[chatId]`).
 *    It is exactly what the situation calls for: someone was pulled into a session group to work on
 *    the session, and needs to be able to drive the agent there — without being made an
 *    administrator of every other group in the tenant.
 *
 * @module src/channels/feishu/commands/handlers/admin
 */

import { errorCard, infoCard, successCard } from '../../cards/index.js';

export const adminHandlers = {
  /**
   * `/admin [-list | -add @某人 [@更多人 ...] | -remove @某人]`: manage who can drive this group.
   */
  async handleAdminCommand(this: any, _conversationKey, args: any = [], /** @type {{message?: any}} */ { message }: any = {}) {
    const rawSub = String(args[0] ?? '').trim().toLowerCase();
    const sub = rawSub.replace(/^(?:--|—|-)+/, '');

    if (sub === 'add') {
      return this.mutateTempAdmin(args.slice(1), message, { adding: true });
    }
    if (sub === 'remove' || sub === 'rm' || sub === 'del') {
      return this.mutateTempAdmin(args.slice(1), message, { adding: false });
    }
    if (sub && sub !== 'list') {
      return errorCard(
        '用法',
        '`/admin -list` 查看本群管理员名单（也可直接发 `/admin`）\n' +
          '`/admin -add @某人 @更多人` 添加本群临时管理员（支持多人，也可填 open_id）\n' +
          '`/admin -remove @某人` 撤销本群临时管理员',
      );
    }

    const chatId = message?.chatId;
    const guard = this.adminSurfaceGuard(chatId, message);
    if (guard) return guard;
    if (!this.members?.adminsFor) return errorCard('不可用', '本渠道没有加载成员目录。');

    const { global, temp } = this.members.adminsFor(chatId);
    const render = (ids) => (ids.length > 0 ? ids.map((id, index) => `${index + 1}. ${shortId(id)}`).join('\n') : '（无）');
    const source =
      global.source === 'config' ? 'WebUI 插件设置里的「默认参与人」' : '`/member` 写下的全局名单';
    return infoCard(
      '本群管理员',
      `**系统管理员**（全局生效，来源：${source}）\n${render(global.ids)}\n\n` +
        `**本群临时管理员**（\`/admin -add\` 添加，只在本群生效）\n${render(temp)}\n\n` +
        '用法：`/admin -add @某人 @更多人`（支持多人）· `/admin -remove @某人` · `/admin -list`。\n' +
        '系统管理员只能在 WebUI 的插件设置里改。',
    );
  },

  /**
   * The shared body of add and remove.
   *
   * @param {string[]} args
   * @param {object} message
   * @param {{adding: boolean}} options
   */
  async mutateTempAdmin(this: any, args, message, { adding }: any) {
    const chatId = message?.chatId;
    const guard = this.adminSurfaceGuard(chatId, message);
    if (guard) return guard;
    if (!this.members) return errorCard('不可用', '本渠道没有加载成员目录。');

    const senderId = message?.senderId ?? message?.operator?.openId;
    // **The gate is repeated here on purpose.** `isAdmin` is what `groupGate` uses to let the message
    // through and what `isOwner` uses to pass the owner gate, but `ownerOnlyCommands: false` and a
    // group with no recorded owner both open those doors. A permission *decision* is the one thing
    // that must not depend on which door was used, so the rule is restated where the write happens.
    if (!this.members.isAdmin(senderId, chatId)) {
      return errorCard(
        '没有权限',
        adding
          ? '只有本群的系统管理员或临时管理员可以把人加为临时管理员。'
          : '只有本群的系统管理员或临时管理员可以撤销本群的临时管理员。',
      );
    }

    if (adding) {
      const targets = splitAdminTargets(args.join(' ').trim(), message?.mentions);
      if (targets.length > 1) return addTempAdminBatch(this, targets, message, senderId);
    }

    const resolved = this.members.resolve(args.join(' ').trim(), {
      mentions: message?.mentions,
      senderId,
    });
    if (resolved.why) return errorCard('没认出这个人', resolved.why);
    const id = resolved.id;
    const who = resolved.name ? `${resolved.name}（${shortId(id)}）` : shortId(id);

    const isSystem = this.members.ids().includes(id);
    const isTemp = this.members.isTempAdmin(chatId, id);

    if (adding) {
      // A system administrator already drives every group; adding them here would only make the
      // roster lie about where their authority comes from.
      if (isSystem) {
        return infoCard('无需添加', `${who} 已经是**系统管理员**，全局生效，无需再加为临时管理员。`);
      }
      if (isTemp) {
        return infoCard('已在名单里', `${who} 已经在本群的临时管理员名单里，无需重复添加。`);
      }
      const list = await this.members.addTemp(chatId, id);
      // The store caps the roster rather than growing without bound; a silent drop would read as
      // "added" while the next message from that person is still refused, so it is reported.
      if (!list.includes(id)) {
        return errorCard('名单已满', `本群的临时管理员已达上限（${list.length} 人），请先撤销一些人再添加。`);
      }
      this.log?.info?.('a temporary administrator was added', { chatId, id, total: list.length });
      return successCard(
        '已加为本群临时管理员',
        `${who}\n现在他/她可以在这个群里发消息驱动会话、执行管理员指令。\n` +
          `**只在本群生效**，其他群没有权限；插件重启后依然有效，用 \`/admin -remove\` 撤销。`,
      );
    }

    // Removing: the global list is not ours to edit from a chat. Saying so is better than a no-op
    // that leaves the reader believing they revoked something.
    if (isSystem) {
      return errorCard(
        '不能撤销系统管理员',
        `${who} 是**系统管理员**，全局生效。系统管理员只能在 WebUI 的插件设置里改（「默认参与人」，或之前用 \`/member\` 写下的全局名单）。`,
      );
    }
    if (!isTemp) {
      return infoCard('不在名单里', `${who} 不是本群的临时管理员，无需撤销。`);
    }
    const list = await this.members.removeTemp(chatId, id);
    this.log?.info?.('a temporary administrator was removed', { chatId, id, total: list.length });
    return successCard(
      '已撤销本群临时管理员',
      `${who}\n他/她之后不能再用这个群驱动会话。若还被拉在群聊里，需要手动移出群。`,
    );
  },

  /**
   * The two refusals every command here shares: not a group, and no chat to scope the grant to.
   *
   * **A direct chat has no temporary administrator to grant.** The scope *is* the group; accepting the
   * command in a DM would create a grant that governs nothing, which is worse than saying why.
   *
   * @returns {object|undefined} A refusal card, or `undefined` to proceed.
   */
  adminSurfaceGuard(chatId, message) {
    if (!chatId) return errorCard('无法确定聊天', '这条消息没有带 chat_id，无法确定临时管理员的作用范围。');
    if (message?.chatType !== 'group') {
      return errorCard(
        '只在会话群里有效',
        '临时管理员是**群维度**的：在哪个群加的人，就只能在哪个群驱动会话。\n' +
          '私聊里没有需要授权的对象。要改系统管理员（全局），请在 WebUI 的插件设置里配置。',
      );
    }
    return undefined;
  },
};

/** Match complete display names before splitting: a mention's name may contain spaces or commas. */
function splitAdminTargets(input: string, mentions: any = []): string[] {
  const spellings = (Array.isArray(mentions) ? mentions : [])
    .filter((mention) => mention?.openId && !mention.isBot)
    .flatMap((mention) => [mention.name && `@${mention.name}`, mention.name, mention.key].filter(Boolean))
    .sort((a, b) => b.length - a.length);
  const targets: string[] = [];
  let remaining = input;
  while (remaining) {
    remaining = remaining.replace(/^[\s,，、]+/, '');
    if (!remaining) break;
    const mention = spellings.find((spelling) =>
      remaining.startsWith(spelling) && /^(?:[\s,，、@]|$)/.test(remaining.slice(spelling.length)),
    );
    const target = mention ?? /^@?[^@\s,，、]+/.exec(remaining)?.[0] ?? remaining[0];
    targets.push(target);
    remaining = remaining.slice(target.length);
  }
  return targets;
}

/** The caller has checked the group and sender; report each unique target's actual stored result. */
async function addTempAdminBatch(registry: any, targets: string[], message: any, senderId: string) {
  const { members, log } = registry;
  const chatId = message.chatId;
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  const seen = new Set<string>();
  const added: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const target of targets) {
    const wanted = target.replace(/^@/, '').trim();
    // The single-person resolver accepts the sole mention as a fallback. In a batch, each token
    // must match its own mention or a pasted id, otherwise a typo could grant the wrong person.
    const matches = mentions.filter((mention) =>
      mention?.openId && !mention.isBot && (mention.name === wanted || mention.key === target),
    );
    if (new Set(matches.map((mention) => mention.openId)).size > 1) {
      failed.push(`${target}：有多个同名用户，请直接填各自的 open_id。`);
      continue;
    }
    const resolved = members.resolve(target, { mentions: matches, senderId });
    if (resolved.why) {
      failed.push(`${target}：${resolved.why}`);
      continue;
    }
    const { id, name } = resolved;
    if (seen.has(id)) continue;
    seen.add(id);
    const who = name ? `${name}（${shortId(id)}）` : shortId(id);
    if (members.ids().includes(id)) {
      skipped.push(`${who}：已经是系统管理员，无需添加。`);
      continue;
    }
    if (members.isTempAdmin(chatId, id)) {
      skipped.push(`${who}：已在名单里，无需重复添加。`);
      continue;
    }
    const list = await members.addTemp(chatId, id);
    if (!list.includes(id)) {
      failed.push(`${who}：名单已满（${list.length} 人），请先撤销一些人再添加。`);
      continue;
    }
    added.push(who);
    log?.info?.('a temporary administrator was added', { chatId, id, total: list.length });
  }

  const sections: string[] = [];
  if (added.length) sections.push(`已添加 ${added.length} 人：\n${added.join('\n')}\n现在他们可以在这个群里发消息驱动会话、执行管理员指令。`);
  if (skipped.length) sections.push(`无需添加 ${skipped.length} 人：\n${skipped.join('\n')}`);
  if (failed.length) sections.push(`未添加 ${failed.length} 项：\n${failed.join('\n')}`);
  if (added.length) sections.push('**只在本群生效**，其他群没有权限；插件重启后依然有效，用 `/admin -remove` 撤销。');
  const body = sections.join('\n\n');
  if (failed.length) return added.length ? infoCard('部分添加完成', body) : errorCard('未能添加本群临时管理员', body);
  return added.length ? successCard('已加为本群临时管理员', body) : infoCard('无需添加', body);
}

/** Open ids are long; a roster is read, not copied. */
function shortId(id) {
  const text = String(id ?? '');
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}
