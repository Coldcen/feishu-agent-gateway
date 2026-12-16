/**
 * The `/avatar` command: explicitly regenerate the bound project's group avatar.
 *
 * New groups already request one project avatar in the background. `/avatar` redraws it. A trailing
 * note is only for that one image. `/avatar 风格` saves an art direction used for later projects;
 * the project facts are still attached either way.
 *
 * @module src/channels/feishu/commands/handlers/avatar
 */

import { chatIdOf } from '../../bridge/session/router.js';
import { plain } from '../../cards/design/primitives.js';
import { errorCard, infoCard, noticeCard } from '../../cards/index.js';

const STYLE_VERBS = new Set(['style', 'prompt', '风格', '提示词']);
const CLEAR_WORDS = new Set(['clear', 'reset', 'default', '默认', '清除', '清空', '取消']);

function avatarStyleCommand(raw: string): { kind: 'generate'; hint: string } | { kind: 'show' } | { kind: 'clear' } | { kind: 'save'; prompt: string } {
  const text = raw.replace(/\s+/g, ' ').trim();
  const space = text.indexOf(' ');
  const head = (space === -1 ? text : text.slice(0, space)).toLowerCase();
  const rest = space === -1 ? '' : text.slice(space + 1).trim();
  if (!STYLE_VERBS.has(head)) return { kind: 'generate', hint: text.slice(0, 240) };
  if (!rest) return { kind: 'show' };
  if (CLEAR_WORDS.has(rest.toLowerCase())) return { kind: 'clear' };
  return { kind: 'save', prompt: rest.slice(0, 1_500) };
}

export const avatarHandlers = {
  /**
   * `/avatar [note]` redraws this project's avatar.
   * `/avatar 风格 [提示词|清除]` saves or clears the art direction used for later projects.
   *
   * The paid image request runs behind the command response. Completion arrives as a separate card
   * with a preview, and duplicate requests join the operation already in progress.
   */
  async doAvatar(this: any, conversationKey: string, hintOrInput: any = '', maybeInput: any = {}) {
    const raw = typeof hintOrInput === 'string' ? hintOrInput : '';
    const styleCommand = avatarStyleCommand(raw);
    if (styleCommand.kind !== 'generate') return this.doAvatarStyle(styleCommand);
    const customHint = styleCommand.hint;
    const input = typeof hintOrInput === 'object' && hintOrInput !== null ? hintOrInput : maybeInput;
    const message = input?.message;
    const chatId = message?.chatId ?? chatIdOf(conversationKey);
    const sessionId = this.boundSession(conversationKey);
    const workspace = await this.resolveConversationWorkspace(conversationKey).catch(() => ({}));
    const job = this.groups?.startProjectAvatar?.(chatId, {
      sessionId,
      workspaceId: workspace?.workspaceId,
      workspacePath: workspace?.cwd,
      workspaceTitle: workspace?.title,
      customHint,
      force: true,
      richProfile: true,
    });

    if (!job) {
      return errorCard('无法生成项目头像', '当前部署没有项目头像服务。');
    }
    if (job.unavailable) {
      return errorCard('无法生成项目头像', job.unavailable);
    }
    if (job.skipped) {
      return errorCard('当前无法更新头像', '本群尚未绑定有效项目，或会话已经归档。');
    }
    if (job.pending) {
      return infoCard('项目头像正在生成', '本群已经有一个头像任务在运行。完成后会自动更新并发送预览，请勿重复提交。');
    }

    void job.promise.then(async (result) => {
      if (result?.status === 'stale') {
        await this.notify?.(
          conversationKey || chatId,
          noticeCard({
            tone: 'warning',
            title: '头像未应用',
            text: '生成期间本群绑定的项目发生了变化，因此没有用旧项目头像覆盖当前群。请重新发送 /avatar。',
          }),
          message,
        );
        return;
      }
      const previewKey = result?.bytes
        ? await this.groups.openApi.uploadImage?.(result.bytes, { name: 'project-avatar.png' }).catch(() => undefined)
        : undefined;
      await this.notify?.(
        conversationKey || chatId,
        noticeCard({
          tone: 'success',
          title: '项目头像已更新',
          text:
            `已根据项目「${plain(result?.projectName ?? job.projectName, 40)}」更新群头像。` +
            (String(this.config?.avatarPrompt ?? '').trim()
              ? '画面按你设置的提示词，并带上了这个项目的信息。'
              : '默认是卡通动漫女角色，这个项目有自己的主色和一件大道具。') +
            '不含文字，也不跟模型或引擎走。',
          extra: previewKey
            ? [
                {
                  tag: 'img',
                  img_key: previewKey,
                  alt: { tag: 'plain_text', content: '项目群头像' },
                  preview: true,
                  scale_type: 'fit_horizontal',
                },
              ]
            : [],
        }),
        message,
      );
    }).catch(async (error) => {
      const why = String(error?.message ?? error);
      await this.notify?.(conversationKey || chatId, errorCard('项目头像生成失败', plain(why, 200)), message).catch(() => {});
    });

    const saved = String(this.config?.avatarPrompt ?? '').trim();
    return infoCard(
      '正在设计项目头像',
      `正在结合项目「${plain(job.projectName, 40)}」生成卡通动漫头像` +
        (saved ? '，画面按你设置的提示词' : '。默认是卡通动漫女角色，主色和道具来自这个项目') +
        `${customHint ? `；本次补充：${plain(customHint, 80)}` : ''}。` +
        '通常需要 20–60 秒，完成后会自动更新群头像并发送预览。',
    );
  },

  /**
   * Show, save, or clear the art direction later projects follow.
   *
   * The picture changes. The project name, description, and stack are still sent with every image.
   */
  async doAvatarStyle(this: any, command: { kind: 'show' } | { kind: 'clear' } | { kind: 'save'; prompt: string }) {
    if (command.kind === 'show') {
      const saved = String(this.config?.avatarPrompt ?? '').trim();
      return infoCard(
        '头像提示词',
        saved
          ? `当前使用你设置的提示词，之后的项目都会按它来画，并带上每个项目自己的信息：${plain(saved, 300)}。恢复默认发送 /avatar 风格 清除。`
          : '当前使用默认提示词：卡通动漫女角色，按项目选择主色和一件大道具。设置自己的提示词发送 /avatar 风格，后面接提示词。',
      );
    }
    const next = command.kind === 'save' ? command.prompt : '';
    if (this.config) this.config.avatarPrompt = next;
    try {
      const settings = this.harness?.ctx?.get?.('settings');
      if (settings?.mutate) {
        const ops = [{ op: 'set', path: ['avatarPrompt'], value: next }];
        try {
          await settings.mutate('feishu-gateway', ops);
        } catch {
          await settings.mutate('channel-feishu', ops);
        }
      }
    } catch (err) {
      this.log?.warn?.('持久化头像提示词失败', { error: String(err?.message ?? err) });
    }
    if (command.kind === 'clear') {
      return infoCard('已恢复默认头像', '以后的项目头像回到卡通动漫女角色。每个项目仍会用自己的主色和一件大道具。');
    }
    return infoCard(
      '已保存头像提示词',
      `以后的项目都按这套画面来画，并仍然带上每个项目自己的信息：${plain(command.prompt, 300)}。恢复默认发送 /avatar 风格 清除。`,
    );
  },
};
