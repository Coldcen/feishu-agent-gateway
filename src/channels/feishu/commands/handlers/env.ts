/**
 * `/env` · 环境与自检: the channel self-check and the environment dashboard in one card, and installing a
 * missing dependency from it. `/doctor` used to be a card of its own; it now resolves here.
 *
 * Rows come from `shared/dependencies.ts` (base environment) and the engine probes (engines), so the
 * card shows exactly what the gateway would find when it acts. Engines are never installed from here:
 * the gateway runs the ones the user installed. An install runs a base dependency's
 * command on the gateway host, in the background: Feishu's callback times out in seconds and an
 * install takes minutes, so the click answers at once and the card is redrawn as output arrives.
 *
 * **Who may install.** Installing runs a program on the owner's machine, which is more than any other
 * button here does. So the clicker must be named as a system administrator (the bound owner or a
 * configured administrator). Unlike the rest of the owner gate, which lets everyone through while no
 * owner is recorded, nobody may install until one is.
 *
 * @module src/channels/feishu/commands/handlers/env
 */

import { envCard, errorCard } from '../../cards/index.js';
import { ENV_INSTALL } from '../../cards/design/actions.js';
import { plain } from '../../cards/design/primitives.js';
import {
  DEPENDENCIES,
  dependency,
  installDependency,
  installMethod,
  locateDependency,
  manualInstallCommand,
} from '../../../../shared/dependencies.js';
import { getLocalVersionInfo } from '../../../../gateway/updater.js';
import { ENGINE_IDS } from '../../../../engines/catalog.js';

/** How often a running install may redraw its card. Feishu rate-limits card updates per message. */
const PROGRESS_REDRAW_MS = 2_500;

/** Engine ids in the order the engine card lists them. */
const ENGINE_ORDER = ENGINE_IDS;


export const envHandlers = {
  /**
   * Whether the clicker may run an install: a system owner, on a gateway that has one bound.
   *
   * @param {{ chatId?: string, senderId?: string, operator?: { openId?: string } }} [message]
   */
  mayInstall(this: any, message) {
    const senderId = message?.operator?.openId ?? message?.senderId;
    if (!senderId) return false;
    // Not `isSystemOwner`: that lets anyone through when a chat has no recorded owner, which is fine
    // for the buttons it guards and not for running a program on the host. Here the clicker must be
    // named as a system administrator: the bound owner, or one of the configured administrators.
    if (senderId === String(this.config?.boundOwnerOpenId ?? '').trim()) return true;
    return this.members?.isSystemAdmin?.(senderId) === true;
  },

  /** The base-environment rows: Node (the gateway's own runtime), then the manifest's base entries. */
  async envBaseRows(this: any) {
    const dependencies = await Promise.all(DEPENDENCIES.filter((dep) => dep.kind === 'base').map(async (dep) => {
      const binary = await locateDependency(dep);
      return {
        id: dep.id,
        label: dep.label,
        state: binary ? 'ok' : 'missing',
        detail: binary,
        installable: Boolean(installMethod(dep)),
        manual: manualInstallCommand(dep),
      };
    }));
    return [
      {
        id: 'node',
        label: 'Node.js',
        state: 'ok',
        version: `v${process.versions.node}`,
        detail: process.execPath,
        installable: false,
      },
      ...dependencies,
    ];
  },

  /**
   * The engine rows, from the live probes. Re-probed first: the user may have just installed one.
   * Engines are the user's own installs, so a row never offers an install: the engine card shows the
   * probe's setup steps instead.
   */
  envEngineRows(this: any, statuses?) {
    if (!statuses) {
      const hub = this.router?.ctx?.engineHub;
      for (const id of ENGINE_ORDER) hub?.refreshEngineStatus?.(id);
      statuses = hub?.engineStatuses?.() ?? {};
    }
    return ENGINE_ORDER.map((id) => {
      const status = statuses[id];
      const state = !status?.installed && !status?.online ? 'missing' : status?.authenticated === false ? 'auth' : status?.online ? 'ok' : 'missing';
      const firstStep = Array.isArray(status?.setupSteps) ? status.setupSteps[0] : undefined;
      return {
        id,
        label: status?.label || id,
        state,
        version: status?.version ? `v${status.version}` : undefined,
        detail: state === 'ok' ? undefined : status?.detail,
        installable: false,
        hint: state === 'auth' ? firstStep?.text : undefined,
      };
    });
  },

  /**
   * The channel self-check (`shared/doctor.ts`), or why it could not run. Never throws: a health check
   * that dies on the unhealthy case is no use. The result is kept so an install's progress redraws,
   * every few seconds, do not re-run the network probes.
   */
  async envChecks(this: any) {
    if (typeof this.doctor !== 'function') return undefined;
    if (this._envChecksInFlight) return this._envChecksInFlight;
    this._envChecksInFlight = Promise.resolve().then(() => this.doctor()).catch((error) => {
      this.log?.warn?.('the self-check itself failed', { error: String(error?.message ?? error) });
      return { error: `自检过程出错了：${String(error?.message ?? error)}` };
    }).then((result) => {
      this._envChecks = result;
      return result;
    }).finally(() => {
      this._envChecksInFlight = undefined;
    });
    return this._envChecksInFlight;
  },

  /**
   * Render the dashboard.
   *
   * @param {string} conversationKey
   * @param {{ message?: any, note?: string, noteTone?: string }} [options]
   */
  async viewEnv(this: any, conversationKey, { message, note, noteTone, reuseChecks = false }: any = {}) {
    const scope = this.scopeFor(conversationKey, this.boundSession?.(conversationKey), { message });
    const [base, checks] = await Promise.all([
      this.envBaseRows(),
      reuseChecks ? this._envChecks : this.envChecks(),
    ]);
    const local = getLocalVersionInfo();
    const update = this._lastUpdateCheck;
    return envCard({
      base,
      engines: this.envEngineRows(),
      checks,
      gateway: {
        currentBuildId: local.buildId,
        latestBuildId: update?.latestBuildId,
        hasUpdate: update?.hasUpdate === true,
      },
      installing: this._envInstalling?.finished ? undefined : this._envInstalling?.id,
      canInstall: this.mayInstall(message),
      scope,
      note,
      noteTone,
    });
  },

  /**
   * Install one dependency in the background and redraw the card as it goes.
   *
   * Returns the "installing" card at once, for the click to show. The outcome is drawn into the same
   * card when `replaceCard` is available (a click), and sent as a new card otherwise.
   */
  async doEnvInstall(this: any, conversationKey, id, { message, replaceCard, from }: any = {}) {
    // Redraw the card the click came from
    const view = (opts) =>
      from === 'engine'
        ? this.viewEngine(conversationKey, { message, ...opts })
        : this.viewEnv(conversationKey, { message, reuseChecks: true, ...opts });
    if (!this.mayInstall(message)) {
      return errorCard(
        '无法安装',
        this.config?.boundOwnerOpenId || this.members?.hasSystemAdmins?.()
          ? '在本机安装程序只有系统管理员（Owner）可以执行。'
          : '网关还没有绑定系统管理员，暂不允许从卡片在本机安装程序。',
      );
    }
    const dep = dependency(id);
    if (!dep || !installMethod(dep)) {
      return view({ note: `「${plain(id, 24)}」在当前系统没有安装方式`, noteTone: 'warning' });
    }
    if (this._envInstalling) {
      return view({ note: `${this._envInstalling.label} 正在安装，完成后再试`, noteTone: 'warning' });
    }
    const job = { id: dep.id, label: dep.label, finished: false };
    this._envInstalling = job;
    let initialCard;
    try {
      if (await locateDependency(dep)) {
        job.finished = true;
        if (dep.id === 'lark-cli') void this.refreshLarkBinding();
        return await view({ note: `${dep.label} 已经装好了`, noteTone: 'success' });
      }
      initialCard = await view({ note: `⏳ 正在安装 ${dep.label}，可能需要几分钟…`, noteTone: 'info' });
    } catch (error) {
      job.finished = true;
      throw error;
    } finally {
      if (job.finished) this._envInstalling = null;
    }
    this.log?.info?.('env: installing a dependency from the card', { dependency: dep.id });

    const draw = async (opts) => {
      try {
        const card = await view(opts);
        if (typeof replaceCard === 'function') await replaceCard(card);
        else await this.notify?.(conversationKey || message?.chatId, card, message);
      } catch (error) {
        this.log?.warn?.('env: could not redraw install card', { dependency: dep.id, error: String(error?.message ?? error) });
      }
    };

    let lastDraw = 0;
    let progressDraw: Promise<void> | undefined;
    const progress = (line) => {
      const now = Date.now();
      if (job.finished || progressDraw || now - lastDraw < PROGRESS_REDRAW_MS || typeof replaceCard !== 'function') return;
      lastDraw = now;
      progressDraw = draw({ note: `⏳ 正在安装 ${dep.label}：${plain(line, 90)}`, noteTone: 'info' }).finally(() => {
        progressDraw = undefined;
      });
    };

    void (async () => {
      let result;
      try {
        result = await installDependency(dep.id, { onOutput: progress });
      } catch (error: any) {
        result = { ok: false, output: '', error: String(error?.message ?? error) };
      }
      job.finished = true;
      if (result.ok && dep.id === 'lark-cli') void this.refreshLarkBinding();
      this.log?.info?.('env: install finished', {
        dependency: dep.id,
        ok: String(result.ok),
        ...(result.error ? { error: result.error } : {}),
      });
      const note = result.ok
        ? `${dep.label} 已安装`
        : `${dep.label} 安装失败：${plain(result.error || result.output.split('\n').at(-1) || '未知错误', 120)}。可在终端手动执行：${plain(manualInstallCommand(dep), 160)}`;
      await progressDraw;
      await draw({ note, noteTone: result.ok ? 'success' : 'error' });
    })().catch((error) => {
      this.log?.warn?.('env: installation follow-up failed', { dependency: dep.id, error: String(error?.message ?? error) });
    }).finally(() => {
      this._envInstalling = null;
    });

    return initialCard;
  },

  async onEnvAction(this: any, action, conversationKey, message) {
    if (action.op === ENV_INSTALL) {
      return this.doEnvInstall(conversationKey, String(action.d ?? ''), {
        message,
        replaceCard: action.replaceCard,
        from: action.f === 'engine' ? 'engine' : undefined,
      });
    }
    return this.viewEnv(conversationKey, { message });
  },

  async handleEnvCommand(this: any, conversationKey, { message }: any = {}) {
    return this.viewEnv(conversationKey, { message });
  },
};
