/**
 * The Harness adapter: everything the slash commands need, in the vocabulary of this channel.
 *
 * Each command handler reads a small plain snapshot and calls a small named action; neither knows
 * that DSH exists, and this module is the only place that knows a Harness `Session` is what this
 * channel calls a conversation and a `Workspace` is what it calls a workspace.
 *
 * Three Harness facts shape it:
 *
 *  - **A session's working directory is fixed at creation** (`SessionHeader.cwd` is immutable), so
 *    "switch workspace" means "bind this chat to a session in that workspace", falling back to
 *    creating one. It cannot mean "move the current session".
 *  - **A model choice is per session** (`sessionController.selectModel`), and the selection is also
 *    saved as the default in the background. "Restore default" therefore has to read the current
 *    default back and select *that*, rather than clearing an override — the Harness has no
 *    "no explicit selection" state once one has been made.
 *  - **Archiving is the Harness's delete.** `workspaceRegistry.archiveSession` hides a session from
 *    the working list while retaining its log, which is exactly the runtime's `/resume` delete and
 *    is reversible, unlike anything this channel could do on its own.
 *
 * @module src/channels/feishu/commands/harness
 */

import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { formatWhen, formatTokens } from '../cards/design/format.js';
import { engineOfSession } from '../../../engines/catalog.js';
import { resolveKnownModelContextWindow } from '../../../engines/cursor/index.js';
import { normalizeFsPath, sameFsPath } from '../../../gateway/directory-browser.js';
import { isPlaceholderTitle, sanitizeModelSessionTitle } from '../../../shared/session-title.js';

const TITLE_CACHE_MS = 30_000;
/**
 * How long a session with no usable title answers for. Short, and safe to keep at all: a new title
 * arrives as a `session/title` event and `invalidateTitles` drops the entry before this runs out.
 */
const EMPTY_TITLE_CACHE_MS = 10_000;
/** How long one session's log read answers for; long enough to dedupe one card, short enough to stay live. */
const STATS_CACHE_MS = 250;

/**
 * The words for the four presets the Host ships, keyed by id.
 *
 * **A shipped preset publishes no `name` and no `description`.** Its YAML declares plugins, and the
 * roster arrives as `{id, isDefault}`; the Web UI supplies the copy from its own dictionaries
 * (`agent-preset-registry/src/display.ts`, where `isBuiltInPreset` is literally "the id is one we
 * ship and the declaration named itself nowhere"). The channel has no dictionary service to ask, so
 * without this table both fields fell back to the id and `/mode` printed `standard` twice — once as
 * the title, once as the description — while the Web UI showed 「标准模式」 and a sentence saying
 * what it is for. The copy below is the simplified-Chinese half of the same dictionary, character
 * for character, so the two pickers cannot describe one preset two ways.
 */
const BUILT_IN_PRESET_COPY = {
  standard: {
    name: '标准模式',
    description: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
  },
  ptc: {
    name: 'PTC 模式',
    description: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
  },
  minimal: {
    name: '极简模式',
    description: 'Agent 仅使用终端工具完成任务，适合测试和对比其基础表现。',
  },
  cordis: {
    name: '创造模式',
    description: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',
  },
};

/**
 * The display copy for one roster row.
 *
 * A declaration that **named itself** owns its copy: it is authored, it is not translatable, and the
 * deployment's own words are the ones to show — the same rule the Web UI applies. Only a shipped
 * preset, recognisable exactly by having published no name, gets the dictionary entry.
 *
 * @param {{id: string, name?: string, description?: string}} preset One row of the Host's roster.
 * @returns {{name?: string, description?: string}}
 */
export function presetDisplayCopy(preset) {
  const builtIn = preset?.name === undefined ? BUILT_IN_PRESET_COPY[preset?.id] : undefined;
  if (builtIn) return { ...builtIn };
  return { name: preset?.name, description: preset?.description };
}

/** Newest first, then id, so a page boundary stays put when two sessions share a timestamp. */
export function byRecent(left, right) {
  return (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || String(left.sessionId).localeCompare(String(right.sessionId));
}

export class HarnessAdapter {
  [key: string]: any;
  /**
   * @param {object} options
   * @param {Record<string, any>} options.ctx
   * @param {object} options.state The channel store (see `lib/store.js`).
   * @param {ReturnType<import('../../../shared/config.js').resolveConfig>} options.config
   * @param {{warn: Function, info: Function, debug: Function, error: Function}} options.log
   */
  constructor({ ctx, state, config, log }: any) {
    this.ctx = ctx;
    this.state = state;
    this.config = config;
    this.log = log;
    /** Title reads are a full corpus observation each; cache them briefly. */
    this.titleCache = new Map<any, any>();
    /** @type {Map<string, {at: number, promise: Promise<object>}>} See {@link sessionStats}. */
    this.statsCache = new Map<any, any>();
  }

  /** The session controller, or a throw with a message a user can act on. */
  get controller() {
    const controller = this.ctx.get('sessionController');
    if (!controller) throw new Error('本 Host 没有提供会话服务，渠道无法工作。');
    return controller;
  }

  get workspaces() {
    return this.ctx.get('workspaceRegistry');
  }

  get sessionQuery() {
    return this.ctx.get('sessionQuery');
  }

  get tokenMeter() {
    return this.ctx.get('tokenMeter');
  }

  // ── workspaces ───────────────────────────────────────────────────────────────────

  /**
   * The workspace new conversations should start in, resolved from configuration.
   *
   * An absolute path is registered as a workspace (creating the record the first time, so the
   * Harness sidebar shows it); anything else is looked up as a title or an id. A configuration that
   * matches nothing returns `undefined` and is reported, because falling back to the Harness
   * default is the right behaviour and refusing to start is not.
   *
   * @returns {Promise<{id: string, title: string, path: string} | undefined>}
   */
  async startupWorkspace() {
    let configured = String(this.config.defaultWorkspace ?? '').trim();
    if (!configured) return undefined;
    // `~/code/x` is how people write a home path; it used to fall through to the title lookup and
    // match nothing.
    if (configured === '~' || configured.startsWith('~/') || configured.startsWith('~\\')) {
      configured = join(homedir(), configured.slice(1));
    }
    if (isAbsolute(configured)) {
      try {
        return await this.openWorkspace(configured);
      } catch (error) {
        this.log.warn('the configured default workspace could not be registered', {
          configured,
          error: String(error?.message ?? error),
        });
        return undefined;
      }
    }
    const found = await this.findWorkspace(configured).catch(() => undefined);
    if (!found) {
      this.log.warn('the configured default workspace matched nothing', { configured });
    }
    return found;
  }

  /**
   * Every registered workspace, in the registry's durable order.
   *
   * `sessionIds` is pre-filtered by the registry's canonical-cwd index, so the count is free. The
   * "most recent session" timestamp is not, and it is what makes the list orderable by usefulness
   * rather than by when the user happened to register each directory.
   */
  async listWorkspaces(/** @type {{sessions?: any}} */ { sessions: known }: any = {}) {
    const registry = this.workspaces;
    if (!registry) return [];
    // A caller that already holds the session list hands it in rather than paying for it twice.
    let sessions = known ?? [];
    if (!known) {
      try {
        sessions = await this.listSessions();
      } catch (error) {
        this.log.debug('workspace list could not read sessions', { error: String(error?.message ?? error) });
      }
    }
    const updatedAt = new Map<any, any>();
    for (const session of sessions) {
      if (!session.cwd) continue;
      const key = normalizeFsPath(session.cwd) || session.cwd;
      const previous = updatedAt.get(key) ?? 0;
      if (session.updatedAt > previous) updatedAt.set(key, session.updatedAt);
    }

    return registry.list().map((workspace) => {
      const key = normalizeFsPath(workspace.path) || workspace.path;
      return {
        id: workspace.id,
        title: workspace.title,
        path: workspace.path,
        sessionCount: workspace.sessionIds.length,
        lastUsedAt: updatedAt.get(key) ?? updatedAt.get(workspace.path),
      };
    });
  }

  /** Resolve one workspace by id, or by exact/unique-substring title or path. */
  async findWorkspace(query) {
    const workspaces = await this.listWorkspaces();
    if (!query) return undefined;
    const wanted = query.trim().toLowerCase();
    const exact =
      workspaces.find((workspace) => workspace.id === query) ??
      workspaces.find((workspace) => workspace.title.toLowerCase() === wanted) ??
      workspaces.find((workspace) => workspace.path.toLowerCase() === wanted || sameFsPath(workspace.path, query));
    if (exact) return exact;
    const matches = workspaces.filter(
      (workspace) =>
        workspace.title.toLowerCase().includes(wanted) || workspace.path.toLowerCase().includes(wanted),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * Register a directory as a workspace, creating it when the directory exists.
   *
   * `workspaceRegistry.create` canonicalizes through `fs.realpath`, so a relative path, a missing
   * directory, or a file all reject — surfaced to the user verbatim, because "that path does not
   * exist" is the useful part of the error.
   */
  async openWorkspace(path) {
    const registry = this.workspaces;
    if (!registry) throw new Error('本 Host 没有提供工作区服务，无法切换工作区。');
    const workspace = await registry.create(path);
    return { id: workspace.id, title: workspace.title, path: workspace.path };
  }

  /**
   * Remove a workspace from the workspace registry without touching the underlying disk folder.
   *
   * @param {string} workspaceIdOrPath
   * @returns {Promise<{ id: string, title: string, path: string } | undefined>}
   */
  async removeWorkspace(workspaceIdOrPath) {
    const registry = this.workspaces;
    if (!registry || typeof registry.remove !== 'function') {
      throw new Error('本 Host 没有提供移除工作区服务。');
    }
    return registry.remove(workspaceIdOrPath);
  }

  // ── sessions ─────────────────────────────────────────────────────────────────────

  /**
   * The sessions this channel may offer: every ordinary session, newest activity first.
   *
   * Subagent children are excluded: they belong to a parent turn, not to a conversation the user
   * started, and offering them in a picker invites jumping into a half-finished delegation.
   *
   * @param {(sessionId: string) => boolean} [isArchived] Excludes sessions the channel archived.
   *   `sessionController.list()` returns them — the registry's archive set has no read accessor — so
   *   without this filter `/resume` keeps offering a conversation the user just archived.
   * @param {{engine?: string, refreshHistory?: boolean}} [options]
   */
  async listSessions(isArchived?, { engine, refreshHistory }: any = {}) {
    if (refreshHistory) this.invalidateTitles();
    const listed =
      typeof this.controller?.list === 'function'
        ? await this.controller.list({ ...(engine ? { engine } : {}), ...(refreshHistory ? { refreshHistory: true } : {}) })
        : { items: [] };
    const items = Array.isArray(listed?.items) ? listed.items : [];
    return items
      .filter((item) => !item.origin && !item.parentSessionId)
      .filter((item) => !isArchived?.(item.sessionId))
      .filter((item) => !engine || engineOfSession(item.sessionId) === engine)
      .map((item) => ({
        sessionId: item.sessionId,
        updatedAt: item.updatedAt,
        running: item.running,
        blank: item.blank,
        cwd: item.cwd,
      }));
  }

  /** Forget cached titles, so a list read right after a rename shows the new one. */
  invalidateTitles(sessionId?: string) {
    if (sessionId) {
      this.titleCache.delete(sessionId);
      return;
    }
    this.titleCache.clear();
  }

  /** Titles for a batch of sessions, read from each log's title event. */
  async titlesFor(sessionIds) {
    const query = this.sessionQuery;
    const now = Date.now();
    const wanted: any[] = [];
    const titles = new Map<any, any>();
    for (const sessionId of sessionIds) {
      const cached = this.titleCache.get(sessionId);
      if (cached && now - cached.at < (cached.empty ? EMPTY_TITLE_CACHE_MS : TITLE_CACHE_MS)) {
        titles.set(sessionId, cached.title);
        continue;
      }
      // Dropped, not merely skipped: only `invalidateTitles` ever cleared this map, so every session
      // this channel had ever listed kept an entry for the life of the process.
      if (cached) this.titleCache.delete(sessionId);
      wanted.push(sessionId);
    }
    if (!wanted.length || !query?.readTitleSnapshots) return titles;

    try {
      const results = await query.readTitleSnapshots(wanted);
      for (const result of results) {
        const rawTitle =
          result?.status === 'fulfilled' ? result.value?.title?.title : undefined;
        const rawStr = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : '';
        const busySuffix = /（可能被终端占用）$/u.test(rawStr) ? '（可能被终端占用）' : '';
        const coreRaw = busySuffix ? rawStr.replace(/（可能被终端占用）$/u, '').trim() : rawStr;
        const cleanCore = coreRaw && !isPlaceholderTitle(coreRaw)
          ? (sanitizeModelSessionTitle(coreRaw) || coreRaw)
          : undefined;
        const value = cleanCore
          ? `${cleanCore}${busySuffix}`
          : busySuffix
            ? `会话${busySuffix}`
            : undefined;
        // Untitled rows are cached too, on the shorter TTL: otherwise every page of the drawer re-read
        // the log of each new or placeholder-titled session.
        this.titleCache.set(result.sessionId, { title: value, at: now, empty: !cleanCore });
        titles.set(result.sessionId, value);
      }
    } catch (error) {
      this.log.debug('title read failed', { error: String(error?.message ?? error) });
    }
    return titles;
  }

  /**
   * The conversation list as the `/resume` card shows it.
   *
   * @param {{cwd?: string, limit?: number, offset?: number, isArchived?: (sessionId: string) => boolean, engine?: string, sessions?: Array<any>}} [options]
   *   `cwd` restricts to one workspace, which is what makes the picker a workspace-scoped drawer
   *   rather than a list of everything. `isArchived` must be the same filter the caller used to
   *   build the card's own header: without it the drawer announced "N conversations" from the
   *   filtered list and then rendered the unfiltered one, so a conversation the user had just
   *   archived was still on offer — the exact bug the filter was added for.
   */
  async sessionRows({ cwd, limit = 10, offset = 0, isArchived, engine, sessions: knownSessions }: any = {}) {
    const sessions = Array.isArray(knownSessions)
      ? knownSessions
      : await this.listSessions(isArchived, { engine });
    const scoped = (cwd ? sessions.filter((session) => sameFsPath(session.cwd, cwd)) : sessions).slice().sort(byRecent);
    const start = Math.max(0, offset);
    const visible = scoped.slice(start, start + limit);
    const titles = await this.titlesFor(visible.map((session) => session.sessionId));
    // One clock for the whole card: `formatWhen` re-interprets 今天/昨天 at call time, so a page built
    // across a midnight boundary could otherwise label two rows differently for the same date.
    const nowMs = Date.now();

    // **In parallel, not one after another.** `sessionStats` reads and clones a session's complete
    // event log — `sessionController.inspect` is `observeSession(projectionMode: 'none')` plus
    // `[...events]` — so a sequential loop over ten rows queued ten full log materialisations behind
    // each other. The work is independent per row and the Host's own persistence reads are bounded,
    // so the drawer now costs one latency instead of ten.
    const rows = await Promise.all(
      visible.map(async (session) => {
        const stats = await this.sessionStats(session.sessionId).catch(() => undefined);
        return {
          sessionId: session.sessionId,
          title: titles.get(session.sessionId),
          blank: Boolean(session.blank && !(stats?.messageCount > 0)),
          updatedAt: session.updatedAt,
          model: stats?.model,
          provider: stats?.provider,
          metaLine: [
            stats?.messageCount > 0 ? `${stats.messageCount} 条消息` : undefined,
            formatWhen(session.updatedAt, { nowMs }),
            stats?.contextWindow && (stats?.usedTokens ?? 0) > 0
              ? `${formatTokens(stats.usedTokens)} / ${formatTokens(stats.contextWindow)}`
              : undefined,
            session.running ? '运行中' : undefined,
          ]
            .filter(Boolean)
            .join(' · '),
        };
      }),
    );
    return rows;
  }

  /** Message count, context window and occupancy for one session, without activating its agent. */
  async sessionStats(sessionId) {
    // **One read per session per moment.** `/status` asks for the model and the context usage in
    // parallel, and both fall back to this — two full log reads for one card. A read in flight (or one
    // that just finished) answers every caller that asks meanwhile.
    const cached = this.statsCache.get(sessionId);
    if (cached && Date.now() - cached.at < STATS_CACHE_MS) return cached.promise;
    const promise = this.readSessionStats(sessionId);
    this.statsCache.set(sessionId, { at: Date.now(), promise });
    promise.catch(() => this.statsCache.delete(sessionId));
    if (this.statsCache.size > 64) this.statsCache.delete(this.statsCache.keys().next().value);
    return promise;
  }

  async readSessionStats(sessionId) {
    // One observation, two answers. `sessionController.inspect` is
    // `observeSession({ projectionMode: 'none' })` followed by `[...events]` — the log, and nothing
    // else. Asking the query service directly for `projectionMode: 'all'` costs the same single read
    // and returns the Host's own folds alongside it, which is where the occupancy figure now comes
    // from: the last assistant message's `totalTokens` includes the completion, so it overstated how
    // full the *next* request would be and disagreed with the Web UI's ring.
    const observation = await this.observe(sessionId);
    const events = observation?.events ?? (await this.controller.inspect(sessionId))?.events ?? [];
    let messageCount = 0;
    let contextWindow;
    let usedTokens;
    let provider;
    let model;
    let reasoningEffort;
    let contextOption;
    let fast;
    let lastContextModel;
    for (const event of events) {
      if (event.type === 'user/message') messageCount += 1;
      if (event.type === 'request/context') {
        contextWindow = event.data?.contextWindow ?? contextWindow;
        provider = event.data?.provider ?? provider;
        model = event.data?.model ?? model;
        lastContextModel = event.data?.model ?? lastContextModel;
        reasoningEffort = event.data?.reasoningEffort ?? reasoningEffort;
        contextOption = event.data?.contextOption ?? contextOption;
        if (event.data?.fast === 'on' || event.data?.fast === 'off') fast = event.data.fast;
      }
      if (event.type === 'model/selection') {
        provider = event.data?.provider ?? provider;
        model = event.data?.model ?? model;
        reasoningEffort = event.data?.reasoningEffort ?? reasoningEffort;
        contextOption = event.data?.contextOption ?? contextOption;
        if (event.data?.fast === 'on' || event.data?.fast === 'off') fast = event.data.fast;
      }
      if (event.type === 'assistant/message' && event.data?.usage) {
        usedTokens = event.data.usage.totalTokens ?? event.data.usage.inputTokens;
      }
    }

    const projTurns =
      Number(observation?.values?.sessionStats?.turns) ||
      Number(observation?.values?.turnBoundary?.lastTurn) ||
      Number(observation?.values?.titleInput?.count) ||
      0;
    if (projTurns > messageCount) {
      messageCount = projTurns;
    }

    const ms = observation?.values?.modelSelection;
    const msSel = ms?.next ?? ms?.pending ?? ms?.lastUsed;
    if (msSel?.model) {
      provider = msSel.provider ?? provider;
      model = msSel.model;
      reasoningEffort = msSel.reasoningEffort ?? reasoningEffort;
      contextOption = msSel.contextOption ?? contextOption;
      if (msSel.fast === 'on' || msSel.fast === 'off') fast = msSel.fast;
    }

    const pressure = observation?.values?.contextPressure;
    if (pressure) {
      // Prompt-side only, so it holds still while a turn streams and steps forward on the next
      // request — and `projectedTokens` carries the surface's own movement since the sample, which is
      // what makes it answer for the request that has not been sent yet.
      const pressureUsed = Number(
        pressure.projectedTokens ?? pressure.pressureTokens ?? pressure.surfaceTokens,
      );
      if (Number.isFinite(pressureUsed) && pressureUsed > 0) {
        usedTokens = pressureUsed;
      }
      contextWindow = pressure.contextWindow ?? contextWindow;
    }

    if (model) {
      const resolvedWindow = this.resolveModelContextWindow(sessionId, model, contextOption);
      if (
        resolvedWindow &&
        (!contextWindow ||
          contextOption ||
          (lastContextModel && lastContextModel !== model) ||
          (resolvedWindow !== contextWindow && (contextWindow === 300_000 || contextWindow === 200_000)))
      ) {
        contextWindow = resolvedWindow;
      }
    }

    return {
      messageCount,
      contextWindow,
      usedTokens: usedTokens && usedTokens > 0 ? usedTokens : undefined,
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextOption ? { contextOption } : {}),
      ...(fast ? { fast } : {}),
      events,
    };
  }

  /**
   * One session's projections, and optionally its events, through the Host's query service.
   *
   * The observation is a **lease**: it pins a prepared session in the Host's bounded cache, so it is
   * released here rather than kept — everything the caller needs has already been taken out of it.
   * Returns `undefined` when the Host serves no query service, which is what the callers' own
   * fallbacks are for.
   *
   * @param {string} sessionId
   * @param {{events?: boolean}} [options] `events: false` reads only the projections, which are
   *   materialized from the in-memory fold and never touch the stored log.
   */
  async observe(sessionId, { events = true }: any = {}) {
    const query = this.sessionQuery;
    if (typeof query?.observeSession !== 'function') return undefined;
    let observation;
    try {
      observation = await query.observeSession(sessionId, { projectionMode: 'all' });
      return {
        header: observation?.header,
        values: observation?.projections?.values,
        // Touched inside the lease: the getter is what materializes the log, and the array stays
        // valid after release (disposal only drops the cache's reference count).
        events: events ? (observation?.events ?? []) : [],
      };
    } catch (error) {
      this.log.debug('session observation failed', {
        sessionId,
        error: String(error?.message ?? error),
      });
      return undefined;
    } finally {
      try {
        observation?.[Symbol.dispose]?.();
      } catch {
        // Releasing a lease is best effort, and never a reason to fail the read.
      }
    }
  }

  /**
   * The model that will run the next reply in this session.
   *
   * From the `modelSelection` projection — `pending ?? lastUsed`, where `lastUsed` is the request
   * envelope the Harness actually sent — so a switch made in the Web UI is reflected here, and the
   * read is a fold lookup rather than a log walk. **This runs on every turn start**, which is why it
   * must not fall back to the log unless the projection is genuinely absent.
   */
  resolveDefaultEffort(sessionId, modelId) {
    if (!modelId) return undefined;
    const raw = String(modelId);
    const bracket = raw.match(/\[([^\]]*)\]/);
    if (bracket) {
      const m = bracket[1].match(/(?:^|,)\s*(?:reasoning_effort|effort|reasoning|thought_level)=([a-z0-9_-]+)/i);
      if (m) return m[1].toLowerCase();
    }
    try {
      const driver = (this.ctx.engineHub ?? this.ctx.get?.('engineHub'))?.driverForSession?.(sessionId);
      const list = driver?.modelCatalog?.();
      if (Array.isArray(list)) {
        const clean = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
        const found = list.find((item) => item.id === raw || item.model === clean || item.id === clean);
        if (found?.reasoning?.defaultEffort) return found.reasoning.defaultEffort;
      }
    } catch {
      // Best-effort lookup
    }
    return undefined;
  }

  resolveDefaultContext(sessionId, modelId) {
    if (!modelId) return undefined;
    const raw = String(modelId);
    const bracket = raw.match(/\[([^\]]*)\]/);
    if (bracket) {
      const m = bracket[1].match(/(?:^|,)\s*(?:context|context_window|contextWindow)=([a-z0-9_.-]+)/i);
      if (m) return m[1].toLowerCase();
    }
    try {
      const driver = (this.ctx.engineHub ?? this.ctx.get?.('engineHub'))?.driverForSession?.(sessionId);
      const list = driver?.modelCatalog?.();
      if (Array.isArray(list)) {
        const clean = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
        const found = list.find((item) => item.id === raw || item.model === clean || item.id === clean);
        if (found?.context?.defaultContext) return found.context.defaultContext;
      }
    } catch {
      // Best-effort lookup
    }
    return undefined;
  }

  resolveModelContextWindow(sessionId, modelId, contextOption) {
    if (!modelId) return undefined;
    const raw = String(modelId);
    let catalogModel;
    try {
      const driver = (this.ctx.engineHub ?? this.ctx.get?.('engineHub'))?.driverForSession?.(sessionId);
      const list = driver?.modelCatalog?.();
      if (Array.isArray(list)) {
        const clean = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
        catalogModel = list.find((item) => item.id === raw || item.model === clean || item.id === clean);
      }
    } catch {
      // Best-effort lookup
    }
    const ctxOpt = contextOption ?? this.resolveDefaultContext(sessionId, modelId);
    return resolveKnownModelContextWindow(
      raw,
      catalogModel?.contextWindow,
      catalogModel?.context,
      ctxOpt,
    );
  }

  /**
   * The catalog's display name for a model id (`kmodel_latest` → `Kimi-K3.1-Pro`), undefined when the
   * engine's catalog does not list it. Cards show this; ids are what the engine is driven with.
   */
  modelDisplayName(sessionId, modelId) {
    if (!modelId) return undefined;
    const raw = String(modelId);
    try {
      const driver = (this.ctx.engineHub ?? this.ctx.get?.('engineHub'))?.driverForSession?.(sessionId);
      const list = driver?.modelCatalog?.();
      if (!Array.isArray(list)) return undefined;
      const clean = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
      const found = list.find((item) => item.id === raw || item.model === clean || item.id === clean);
      const name = typeof found?.name === 'string' ? found.name.trim() : '';
      return name && name !== raw ? name : undefined;
    } catch {
      return undefined;
    }
  }

  async sessionModel(sessionId) {
    const info: any = await this.sessionModelRaw(sessionId);
    const modelName = info?.model ? this.modelDisplayName(sessionId, info.model) : undefined;
    return modelName ? { ...info, modelName } : info;
  }

  async sessionModelRaw(sessionId) {
    const selection = this.modelSelection(sessionId);
    if (selection?.model) {
      const eff = selection.reasoningEffort ?? this.resolveDefaultEffort(sessionId, selection.model);
      const ctxOpt = selection.contextOption ?? this.resolveDefaultContext(sessionId, selection.model);
      return {
        ...selection,
        ...(eff ? { reasoningEffort: eff } : {}),
        ...(ctxOpt ? { contextOption: ctxOpt } : {}),
        ...(selection.fast === 'on' || selection.fast === 'off' ? { fast: selection.fast } : {}),
      };
    }

    const stats = await this.sessionStats(sessionId);
    if (stats.model) {
      const eff = stats.reasoningEffort ?? this.resolveDefaultEffort(sessionId, stats.model);
      const ctxOpt = stats.contextOption ?? this.resolveDefaultContext(sessionId, stats.model);
      return {
        provider: stats.provider,
        model: stats.model,
        ...(eff ? { reasoningEffort: eff } : {}),
        ...(ctxOpt ? { contextOption: ctxOpt } : {}),
        ...(stats.fast === 'on' || stats.fast === 'off' ? { fast: stats.fast } : {}),
        contextWindow: stats.contextWindow,
      };
    }
    const defaults = this.ctx.get('agentDefaultModel');
    const fallback = defaults?.currentSelection?.(sessionId ? { sessionId } : undefined);
    if (fallback) {
      const eff = fallback.reasoningEffort ?? this.resolveDefaultEffort(sessionId, fallback.model);
      const ctxOpt = fallback.contextOption ?? this.resolveDefaultContext(sessionId, fallback.model);
      const cw = this.resolveModelContextWindow(sessionId, fallback.model, ctxOpt) ?? stats.contextWindow;
      return {
        provider: fallback.provider,
        model: fallback.model,
        ...(eff ? { reasoningEffort: eff } : {}),
        ...(ctxOpt ? { contextOption: ctxOpt } : {}),
        contextWindow: cw,
      };
    }
    return { contextWindow: stats.contextWindow };
  }

  /**
   * The session's selected model, live-first and projection-only.
   *
   * Synchronous and log-free: it reads the registered fold for an attached session, and the caller
   * falls back to `sessionStats` when this returns `undefined`.
   */
  modelSelection(sessionId) {
    const session = this.ctx.get('sessions')?.get?.(sessionId);
    const projections = this.ctx.get('sessionProjections');
    if (!session || typeof projections?.snapshot !== 'function') return undefined;
    try {
      const values = projections.snapshot(session, ['modelSelection']).values;
      const selection = values?.modelSelection?.next ?? values?.modelSelection?.lastUsed;
      return selection?.model
        ? {
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
            ...(selection.contextOption ? { contextOption: selection.contextOption } : {}),
            ...(selection.fast === 'on' || selection.fast === 'off' ? { fast: selection.fast } : {}),
          }
        : undefined;
    } catch (error) {
      this.log.debug('model selection could not be read', {
        sessionId,
        error: String(error?.message ?? error),
      });
      return undefined;
    }
  }

  // ── agent presets (「模式」) ───────────────────────────────────────────────────────

  /**
   * Every Agent preset this deployment declares for the target engine, as the mode picker shows them.
   *
   * @param {'dsh'|'cursor'} [engine]
   * @returns {Promise<{presets: object[], defaultId?: string, broken: number}>}
   */
  async presetCatalog(engine, sessionId?) {
    const registry = this.ctx.get('agentPresets');
    if (typeof registry?.remoteExportList !== 'function') return { presets: [], broken: 0 };
    try {
      const listed = await registry.remoteExportList(
        engine || sessionId ? { ...(engine ? { engine } : {}), ...(sessionId ? { sessionId } : {}) } : undefined,
      );
      const presets = Array.isArray(listed?.presets) ? listed.presets : [];
      const broken = presets.filter((preset) => preset?.broken);
      return {
        presets: presets
          .filter((preset) => preset?.id && !preset.broken)
          .map((preset) => ({ id: preset.id, ...presetDisplayCopy(preset), isDefault: preset.isDefault === true })),
        defaultId: presets.find((preset) => preset?.isDefault)?.id,
        // A preset whose own composition failed to load is reported, not offered: selecting it would
        // produce a session with no tools.
        broken: broken.length,
      };
    } catch (error) {
      this.log.debug('preset catalog could not be read', { error: String(error?.message ?? error) });
      return { presets: [], broken: 0 };
    }
  }

  /**
   * Whether a session has already run a turn.
   *
   * This is what fixes its preset: the Host refuses to rebind a session past its first turn
   * (`agent-preset/locked`). Answered from the `sessionStats` projection when it is served, and left
   * `undefined` when it is not — the caller treats unknown as "try it", because the select call is the
   * authority and reports the lock itself.
   *
   * @param {string} sessionId
   * @returns {boolean|undefined}
   */
  sessionStarted(sessionId) {
    const totals = this.sessionTotals(sessionId);
    if (totals === undefined) return undefined;
    return (totals.steps ?? 0) > 0 || (totals.turns ?? 0) > 0;
  }

  /** The preset a live session runs, straight from the projection. */
  sessionPreset(sessionId) {
    const session = this.ctx.get('sessions')?.get?.(sessionId);
    const projections = this.ctx.get('sessionProjections');
    if (!session || typeof projections?.snapshot !== 'function') return undefined;
    try {
      const value = projections.snapshot(session, ['agentPreset']).values?.agentPreset;
      return typeof value === 'string' && value ? value : undefined;
    } catch (error) {
      this.log.debug('session preset could not be read', {
        sessionId,
        error: String(error?.message ?? error),
      });
      return undefined;
    }
  }

  /** The preset a stored (not live) session runs, through the query service. */
  async storedPreset(sessionId) {
    const observation = await this.observe(sessionId, { events: false });
    const value = observation?.values?.agentPreset;
    return typeof value === 'string' && value ? value : undefined;
  }

  /**
   * Bind a preset to a session that has not started yet.
   *
   * @returns {Promise<{applied: boolean, reason?: 'locked'|'no-agent'|'unsupported'|'failed'}>}
   *   `locked` means the session already ran a turn — the caller offers the choice for the next one
   *   instead of pretending it took effect.
   */
  async selectPreset(sessionId, presetId) {
    const registry = this.ctx.get('agentPresets');
    if (typeof registry?.select !== 'function') return { applied: false, reason: 'unsupported' };
    const agent = this.ctx.get('agents')?.get?.(sessionId);
    if (!agent) return { applied: false, reason: 'no-agent' };
    try {
      await registry.select(agent, presetId);
      if (sessionId) this.statsCache.delete(sessionId);
      return { applied: true };
    } catch (error) {
      const code = String(error?.code ?? '');
      if (code === 'agent-preset/locked' || /already started/i.test(String(error?.message ?? ''))) {
        return { applied: false, reason: 'locked' };
      }
      this.log.warn('preset selection failed', {
        sessionId,
        presetId,
        error: String(error?.message ?? error),
      });
      return { applied: false, reason: 'failed' };
    }
  }

  // ── skills ───────────────────────────────────────────────────────────────────────

  /**
   * The user-invocable skills visible to one session.
   *
   * Read from the Host's skill catalog, which resolves them against **that session's** working
   * directory and preset — so a repository's own `.dsh/skills` entries appear for the conversations
   * that can use them, and nothing is hardcoded here. Bodies are not loaded: the panel and the card
   * only need names and one-line descriptions.
   *
   * @param {string} sessionId
   * @returns {Promise<Array<{name: string, description: string, path?: string}>>}
   */
  async skillCatalog(sessionId) {
    const catalog = this.ctx.get('sessionSkillCatalog');
    if (!sessionId || typeof catalog?.list !== 'function') return [];
    try {
      const listed = await catalog.list({ sessionId });
      return (Array.isArray(listed?.skills) ? listed.skills : [])
        .filter((skill) => typeof skill?.name === 'string' && skill.name)
        .map((skill) => ({
          name: skill.name,
          description: typeof skill.description === 'string' ? skill.description : '',
          ...(typeof skill.path === 'string' && skill.path ? { path: skill.path } : {}),
        }));
    } catch (error) {
      this.log.debug('skill catalog could not be read', {
        sessionId,
        error: String(error?.message ?? error),
      });
      return [];
    }
  }

  /** The deployment's default model selection. */
  defaultModel(sessionId) {
    const defaults = this.ctx.get('agentDefaultModel');
    try {
      return defaults?.currentSelection?.(sessionId ? { sessionId } : undefined);
    } catch (error) {
      this.log.debug('default model read failed', { error: String(error?.message ?? error) });
      return undefined;
    }
  }

  /** The full model catalog for the session's engine, flattened, with the provider kept as a separate field. */
  async modelCatalog(sessionId) {
    const catalog = await this.controller.modelCatalog(sessionId ? { sessionId } : undefined);
    const models: any[] = [];
    for (const group of catalog?.groups ?? []) {
      for (const model of group.models ?? []) {
        const contextWindow = resolveKnownModelContextWindow(
          model.id,
          model.contextWindow,
          model.context,
        );
        models.push({
          id: model.id,
          name: model.name,
          provider: group.id,
          providerName: group.name,
          description: model.description,
          reasoning: model.reasoning,
          ...(model.context ? { context: model.context } : {}),
          ...(model.fast?.supported ? { fast: model.fast } : {}),
          ...(contextWindow ? { contextWindow } : {}),
        });
      }
    }
    return {
      models,
      default: catalog?.default,
      recommendedModel: catalog?.recommendedModel,
      failures: catalog?.failures ?? [],
    };
  }

  /** Switch the model a session uses. Returns the normalised selection. */
  async selectModel(sessionId, selection) {
    const result = await this.controller.selectModel({ sessionId, ...selection });
    if (sessionId) this.statsCache.delete(sessionId);
    return result?.selected;
  }

  /** Archive a session, stopping its work first. */
  async archiveSession(sessionId) {
    const registry = this.workspaces;
    if (!registry) throw new Error('本 Host 没有提供工作区服务，无法归档会话。');
    await registry.archiveSession(sessionId, { stopActivity: true });
  }

  /** Bring an archived session back, so its group can stop saying 「已归档」. */
  async unarchiveSession(sessionId) {
    const registry = this.workspaces;
    if (!registry) throw new Error('本 Host 没有提供工作区服务，无法恢复会话。');
    await registry.unarchiveSession(sessionId);
  }

  /**
   * The session's running totals, as the Web UI's composer pills report them.
   *
   * Read from the Host's **session projections**, not folded here: `sessionStats` counts turns and
   * steps and sums decode time, `tokenUsage` carries the four billing buckets, and `contextPressure`
   * the occupancy pair. Those are the same values the GUI's own status pills read, so a card and the
   * Web UI can never quote different numbers for one session — and the registry keeps them current
   * per committed event, which is what makes this a synchronous read rather than a log walk.
   *
   * **Synchronous on purpose**: it is called while a terminal card is being assembled, and a card
   * update cannot await. Returns `undefined` when the Host serves no projection registry, when the
   * session is not attached here, or when it has produced nothing to count — the tail then shows the
   * model alone rather than a row of zeroes.
   *
   * @param {string} sessionId
   * @returns {object|undefined} `{turns, steps, decodeMs, decodeTokens, uncachedInputTokens,
   *   cacheReadTokens, cacheWriteTokens, outputTokens, contextTokens, contextWindow}`
   */
  sessionTotals(sessionId) {
    const session = this.ctx.get('sessions')?.get?.(sessionId);
    const projections = this.ctx.get('sessionProjections');
    if (!session || typeof projections?.snapshot !== 'function') {
      // No Host projection for this session (a Cursor session, or a standalone run): the engine that
      // owns it answers with what its agent recorded, or nothing.
      try {
        return this.ctx.get('engineHub')?.driverForSession?.(sessionId)?.sessionTotals?.(sessionId);
      } catch (error) {
        this.log.debug('engine session totals could not be read', {
          sessionId,
          error: String(error?.message ?? error),
        });
        return undefined;
      }
    }
    try {
      const { values } = projections.snapshot(session, ['sessionStats', 'tokenUsage', 'contextPressure']);
      const stats = values?.sessionStats;
      const usage = values?.tokenUsage;
      const pressure = values?.contextPressure;
      if (!stats && !usage && !pressure) return undefined;
      return {
        ...stats,
        ...usage,
        // `projectedTokens` is the sample moved by the surface's own growth since it was taken, which
        // is what the `contextPressure` unit exists to publish; the raw sample is the fallback.
        contextTokens: pressure?.projectedTokens ?? pressure?.pressureTokens,
        contextWindow: pressure?.contextWindow,
      };
    } catch (error) {
      this.log.debug('session totals could not be read', {
        sessionId,
        error: String(error?.message ?? error),
      });
      return undefined;
    }
  }

  /**
   * Context pressure for one session, as the `/status` card reports it.
   *
   * `sessionStats` already prefers the `contextPressure` projection — the same occupancy the Web UI's
   * composer ring draws — so what is left here is the **last resort**: the meter's own pricing of the
   * whole surface. That is a different number (a heuristic, not the last provider report), so it is
   * flagged and the card prefixes it with 「约」 rather than passing it off as measured.
   */
  async contextUsage(sessionId) {
    const stats = await this.sessionStats(sessionId);
    let usedTokens = stats.usedTokens;
    let usedEstimated = false;

    if (usedTokens === undefined) {
      const meter = this.tokenMeter;
      const session = this.ctx.get('sessions')?.get?.(sessionId);
      if (meter && session) {
        try {
          usedTokens = meter.measure(session).totalTokens;
          usedEstimated = true;
        } catch (error) {
          this.log.debug('token measurement failed', { error: String(error?.message ?? error) });
        }
      }
    }

    const activeModel = stats.model ?? this.modelSelection(sessionId)?.model;
    const contextWindow =
      stats.contextWindow ??
      (activeModel ? this.resolveModelContextWindow(sessionId, activeModel, stats.contextOption) : undefined);
    return {
      usedTokens,
      usedEstimated,
      contextWindow,
      usageRatio: contextWindow && usedTokens !== undefined ? usedTokens / contextWindow : undefined,
      messageCount: stats.messageCount,
    };
  }
}
