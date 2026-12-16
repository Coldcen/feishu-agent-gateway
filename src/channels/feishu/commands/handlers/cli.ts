/**
 * `/cli`: bind the local Feishu CLI to this gateway's app, then log the user in from a card.
 *
 * @module src/channels/feishu/commands/handlers/cli
 */

import { cliCard } from '../../cards/cli.js';
import { CLI_BIND, CLI_LOGIN, CLI_PERMS, CLI_REFRESH, CLI_VERIFY, CLI_VIEW } from '../../cards/design/actions.js';
import { errorCard } from '../../cards/index.js';
import { LarkCli } from '../../cli/client.js';
import { LARK_CLI_MIN_VERSION, larkCliSupported } from '../../cli/env.js';

const privateCliCard = () => errorCard('请在私聊中打开飞书 CLI', '与机器人私聊并发送 /cli，即可查看状态或完成用户授权。');

export const cliHandlers = {
  lark(this: any) {
    this._lark ??= new LarkCli();
    return this._lark;
  },

  /** Settings changes and a newly installed CLI use the same binding path. */
  async refreshLarkBinding(this: any) {
    const lark = this.lark();
    const appSecret = String(this.config?.appSecret ?? '').trim();
    try {
      const app = lark.configureApp(appSecret ? this.config?.appId : '', this.config?.domain);
      if (!/^cli_[0-9a-f]{16}$/i.test(app.appId) || appSecret.length < 24 || !(await lark.installed())) return;
      const bound = await lark.bindApp({ ...app, appSecret }, app);
      this.log?.info?.('feishu cli is using this app', { profile: bound.profile });
    } catch (error) {
      if (error?.code !== 'app_changed') {
        this.log?.warn?.('feishu cli was not bound to this app', { error: String(error?.message ?? error) });
      }
    }
  },

  /**
   * When the background login settles, redraw the card: in place after a click, as a new card after
   * `/cli`. A base link that merely expired unseen is not worth a message of its own.
   */
  armCliSettle(this: any, conversationKey, { message, replaceCard }: any = {}) {
    const lark = this.lark();
    lark.onSettled = async (view) => {
      const done = view?.state === 'done';
      if (!done && view?.base && typeof replaceCard !== 'function') return;
      // The prepared base link was never used; the card's jump now points at a dead page.
      const lapsed = !done && view?.base;
      const card = await this.viewCli(conversationKey, {
        message,
        replaceCard,
        prepare: false,
        note: done ? '用户身份已生效' : lapsed ? '授权链接已失效，点「登录基础权限」重新生成' : view?.error || '授权没有完成',
        noteTone: done ? 'success' : lapsed ? 'warn' : 'error',
      });
      if (typeof replaceCard === 'function') await replaceCard(card);
      else await this.notify?.(conversationKey || message?.chatId, card, message);
    };
  },

  /**
   * @param {string} conversationKey
   * @param {object} [options]
   * @param {boolean} [options.prepare] Generate the base login link now, so the card's login
   *   button can be a plain browser jump. Off when redrawing after a login settled.
   * @param {Record<string, any>} [options.permissions] Bot permission report to draw under the actions.
   * @param {string} [options.permUrl]
   * @param {boolean} [options.showPermissions]
   */
  async viewCli(
    this: any,
    conversationKey,
    { message, note, noteTone, replaceCard, prepare = true, permissions, permUrl, showPermissions, pending }: any = {},
  ) {
    if (this.isGroupChat(conversationKey, message) || message?.threadId) return privateCliCard();
    const scope = this.scopeFor(conversationKey, undefined, {
      message,
      ...(message?.chatType ? { isGroup: message.chatType === 'group' } : {}),
    });
    const lark = this.lark();
    const appId = String(this.config?.appId ?? '').trim();
    const appSecret = String(this.config?.appSecret ?? '').trim();
    const app = lark.configureApp(appSecret ? appId : '', this.config?.domain);
    let installed = false;
    let bound = false;
    let profile = lark.profile;
    let auth: any = null;
    let scopes: string[] = [];
    let statusError = '';
    let outdated = '';
    try {
      const version = await lark.version();
      installed = Boolean(version);
      // Agents select the gateway's profile through `LARKSUITE_CLI_PROFILE`, which older CLIs ignore:
      // they would silently act as the user's own default app.
      if (version && !larkCliSupported(version)) {
        outdated = `本机 lark-cli 是 ${version}，需要 ${LARK_CLI_MIN_VERSION} 或更新的版本，Agent 才会用这个机器人的应用。请在终端运行 npm i -g @larksuite/cli@latest 或 brew upgrade lark-cli。`;
      }
      if (installed && app.appId) {
        const selected = await lark.resolveAppProfile(app);
        if (selected) {
          profile = selected;
          bound = true;
          const [status, granted] = await Promise.all([lark.authStatus(profile), lark.authScopes(profile)]);
          auth = status;
          scopes = granted.scopes;
        }
      }
    } catch (error) {
      statusError = String(error?.message ?? error);
    }
    if (outdated && !statusError) statusError = outdated;
    const selectionChanged = () => !lark.isCurrentApp(app) || (bound && lark.selectedProfile(app) !== profile);
    const changedCard = () => errorCard('飞书 CLI 配置已更新', '在与机器人的私聊中重新发送 /cli，查看当前应用。');
    if (selectionChanged()) return changedCard();
    // A request the agent is waiting on keeps its own link; everything else gets a fresh base one.
    // A signed-in user rarely logs in again, so no background flow is started for them.
    const holding = !lark.pending?.base && lark.isLive(lark.pending);
    if (prepare && bound && !statusError && !holding && auth?.loggedIn !== true) {
      // Re-arm even when the link is reused, so the card drawn last is the one that updates.
      this.armCliSettle(conversationKey, { message, replaceCard });
      if (!lark.hasFreshBaseLogin()) {
        try {
          await lark.startLogin({ base: true }, { enabledScopes: scopes });
        } catch (error) {
          statusError = String(error?.message ?? error);
        }
      }
    }
    if (selectionChanged()) return changedCard();
    return cliCard({
      scope,
      appId,
      installed,
      profile,
      bound,
      loggedIn: auth?.loggedIn === true,
      userName: auth?.userName,
      identity: auth?.identity,
      scopes,
      pending: pending ?? lark.pendingView(),
      note: note || statusError || (!app.appId ? '渠道还没有完整的飞书应用凭证' : ''),
      noteTone: noteTone || (statusError || !app.appId ? 'error' : undefined),
      permissions,
      permUrl,
      showPermissions,
    });
  },

  async onCliAction(this: any, action, conversationKey, message) {
    const op = action?.op;
    // Old group cards can still send callbacks after an update.
    if (this.isGroupChat(conversationKey, message) || message?.threadId) return privateCliCard();
    if (op === CLI_REFRESH || op === CLI_VIEW) return this.viewCli(conversationKey, { message, replaceCard: action?.replaceCard });
    // The bot's permissions need neither the CLI nor its login.
    if (op === CLI_PERMS) return this.doSyncPermissions(conversationKey, { message, replaceCard: action?.replaceCard });
    const appId = String(this.config?.appId ?? '').trim();
    const appSecret = String(this.config?.appSecret ?? '').trim();
    const brand = this.config?.domain === 'lark' ? 'lark' : 'feishu';
    if (!appId || !appSecret) {
      return this.viewCli(conversationKey, { message, note: '渠道还没有 appId 或 appSecret', noteTone: 'error' });
    }
    const lark = this.lark();
    try {
      const app = lark.configureApp(appId, brand);
      if (!(await lark.installed())) {
        return this.viewCli(conversationKey, { message, note: '这台机器没有 lark-cli', noteTone: 'error' });
      }
      if (op === CLI_BIND || op === CLI_LOGIN) {
        await lark.bindApp({ appId, appSecret, brand }, app);
      }
      // Only an old card, or one whose link went stale, still sends this click: the fresh card turns
      // the same button into a direct jump.
      if (op === CLI_LOGIN) {
        const one = typeof action?.s === 'string' ? action.s.trim() : '';
        this.armCliSettle(conversationKey, { message, replaceCard: action.replaceCard });
        const pending = await lark.startLogin(one ? { scopes: [one] } : { base: true });
        return this.viewCli(conversationKey, {
          message,
          replaceCard: action.replaceCard,
          prepare: false,
          note: pending?.error || `授权链接已更新，再点一次「${one ? `授权 ${one}` : '登录基础权限'}」`,
          noteTone: pending?.error ? 'error' : 'success',
        });
      }
      // Cards drawn before the button was removed can still send this.
      if (op === CLI_VERIFY) {
        const profile = await lark.resolveAppProfile(app);
        if (!profile) return this.viewCli(conversationKey, { message });
        const auth = await lark.authStatus(profile);
        if (lark.selectedProfile(app) !== profile) return this.viewCli(conversationKey, { message });
        if (auth.loggedIn) {
          if (lark.pending) lark.pending.state = 'done';
          return this.viewCli(conversationKey, {
            message,
            note: auth.userName ? `${auth.userName} 的用户身份已生效` : '用户身份已生效',
            noteTone: 'success',
          });
        }
        const pending = lark.pendingView();
        return this.viewCli(conversationKey, {
          message,
          note: pending?.error || (pending?.url ? '还在等飞书里的确认' : '还没有用户令牌，先点登录'),
          noteTone: pending?.error ? 'error' : 'warn',
        });
      }
      return this.viewCli(conversationKey, { message, replaceCard: action.replaceCard, note: '已绑定到这个应用', noteTone: 'success' });
    } catch (error) {
      return this.viewCli(conversationKey, {
        message,
        note: String(error?.message ?? error),
        noteTone: 'error',
      });
    }
  },


  async handleCliCommand(this: any, conversationKey, { message }: any = {}) {
    if (!this.isSystemOwner(message)) {
      return errorCard('无法执行', '绑定飞书 CLI 和用户登录只有系统管理员（Owner）可以执行。');
    }
    return this.viewCli(conversationKey, { message });
  },
};
