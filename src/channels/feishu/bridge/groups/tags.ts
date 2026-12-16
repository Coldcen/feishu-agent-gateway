/**
 * Feishu engine and model tags for gateway-created groups and direct chats.
 *
 * One of the families of `GroupManager`; see `lib/commands/handlers/skills.js` for why these are mixins
 * rather than free functions taking the manager — every call in this class is a `this.` call.
 *
 * @module src/channels/feishu/bridge/groups/tags
 */

import { ENGINE_IDS, engineMeta, engineOfSession } from '../../../../engines/catalog.js';
import { chatIdOf } from '../session/router.js';

/** The tenant tag for the default engine. */
export const GROUP_TAG_NAME = 'DeepSeek Harness';
/** Product tag for a session's engine: the engine's catalog name; DSH sessions carry `GROUP_TAG_NAME`. */
function productTagName(engine: string): string {
  return engine === 'dsh' ? GROUP_TAG_NAME : (engineMeta(engine)?.name ?? GROUP_TAG_NAME);
}
const PRODUCT_TAG_NAMES = new Set<any>(ENGINE_IDS.map(productTagName));
const TAG_SCOPE_RETRY_COOLDOWN_MS = 60_000;
const FEISHU_TAG_MAX_CHARS = 16;

const OWNER_CHECK_TTL_MS = 10 * 60_000;

/**
 * Whether Feishu's answer for a group says this bot is its owner.
 *
 * Feishu omits `owner_id` when the owner is a bot. A group owner cannot leave without handing the group
 * over, so when this bot is the only bot present, the bot owner is this one. With several bots present
 * the owner could be another app; then only a group this gateway created counts as ours.
 */
function botOwnsGroup(chat, record) {
  if (!chat || chat.chat_mode !== 'group' || chat.owner_id) return false;
  if (Number(chat.bot_count) === 1) return true;
  return record?.createdByBot === true;
}

/**
 * Tags go only on direct chats and on groups this bot owns right now, read from Feishu.
 *
 * Group ownership is the fact that decides it, not the local `createdByBot` flag: records written by
 * older releases lack the flag, and an owner can hand a group over after it was created. Answers are
 * cached for `OWNER_CHECK_TTL_MS`, because tags are re-synced on every turn.
 */
async function canTagChat(manager, chatId) {
  // Topic and legacy per-sender binding keys are never Feishu chat IDs.
  if (chatIdOf(chatId) !== chatId) return false;
  const cache = (manager.chatOwnership ??= new Map<string, { ok: boolean; at: number }>());
  const hit = cache.get(chatId);
  if (hit && Date.now() - hit.at < OWNER_CHECK_TTL_MS) return hit.ok;
  if (manager.ctx?.replies?.feedChatType?.(chatId) === 'p2p') return true;
  const record = manager.state.groupFor?.(chatId);
  if (typeof manager.openApi?.getChat !== 'function') return record?.createdByBot === true;
  let ok;
  try {
    const chat = await manager.openApi.getChat(chatId);
    ok = chat?.chat_mode === 'p2p' || botOwnsGroup(chat, record);
  } catch {
    // An unreadable chat is not cached: the next sync asks again.
    return record?.createdByBot === true;
  }
  cache.set(chatId, { ok, at: Date.now() });
  return ok;
}

/** The cached ownership answer, for the synchronous `/tag` count. */
function ownsGroupCached(manager, chatId, record) {
  const hit = manager.chatOwnership?.get(chatId);
  return hit ? hit.ok : record?.createdByBot === true;
}

/**
 * Format a tag resolution/binding error into an actionable user-facing message.
 *
 * @param {any} error
 * @param {string} tagName
 * @returns {string}
 */
function formatTagError(error, tagName) {
  if (error?.isDuplicateName) {
    return `租户里已存在名为「${tagName}」的标签，但飞书不提供按名字查 ID，本地也没有记录。把它绑定到任意一个会话群后重试 /tag sync，或改用别的名字。`;
  }
  return String(error?.message ?? error);
}

/**
 * Normalize a raw model identifier into a clean Feishu chat tag name.
 *
 * Strips JSON array wrappers (`["provider","model"]`), `provider/` prefixes, and `[...]`
 * parameter suffixes such as `claude-opus-5-5[context=300k,effort=medium]`.
 *
 * @param {string} raw
 * @returns {string}
 */
function cleanModelTagName(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) && parsed.length > 0) {
        text = String(parsed[parsed.length - 1] ?? '').trim();
      }
    } catch {
      // Ignore malformed JSON prefix.
    }
  }
  text = text.replace(/\[.*$/, '').trim();
  if (text.includes('/')) {
    text = text.split('/').pop().trim();
  }
  return text.slice(0, 28);
}

/** Engines whose model ids are opaque codes (`kmodel_latest`), so the tag carries the display name. */
const TAG_BY_DISPLAY_NAME = new Set<string>(['qoder']);

/**
 * The tag name for a session's model. Usually the id (`gemini-4-argon`); for an engine listed in
 * `TAG_BY_DISPLAY_NAME`, the catalog's display name (`Kimi-K3.1-Pro`), without a trailing
 * `(default)`. Other engines keep their ids so their existing tags do not churn.
 *
 * @param {{model?: string, modelName?: string} | undefined} selection
 * @param {string} engine
 * @returns {string}
 */
function modelTagNameOf(selection, engine) {
  const name = TAG_BY_DISPLAY_NAME.has(engine)
    ? String(selection?.modelName ?? '').replace(/\s*\([^)]*\)\s*$/, '')
    : '';
  return cleanModelTagName(name) || cleanModelTagName(selection?.model ?? '');
}

/**
 * Compact a tag name exceeding Feishu's 16-character ceiling (`407 tag name over max length`)
 * into a readable `<= 16`-character label.
 *
 * @param {string} raw
 * @returns {string}
 */
function compactTagName(raw) {
  let text = String(raw ?? '').trim();
  if (text.length <= FEISHU_TAG_MAX_CHARS) return text;
  text = text.replace(/-(?:20\d{6}|\d{4})$/i, '');
  if (text.length <= FEISHU_TAG_MAX_CHARS) return text;
  const rules: any[] = [
    [/-instruct\b/gi, ''],
    [/-preview\b/gi, ''],
    [/-latest\b/gi, ''],
    [/-(?:medium|high|low)\b/gi, ''],
    [/-thinking\b/gi, '-thk'],
    [/-reasoner\b/gi, '-reason'],
    [/-sonnet\b/gi, '-son'],
    [/-haiku\b/gi, '-hku'],
    [/-fast\b/gi, '-fst'],
    [/^cursor-/i, ''],
  ];
  for (const [pattern, replacement] of rules) {
    text = text.replace(pattern, replacement);
    if (text.length <= FEISHU_TAG_MAX_CHARS) return text;
  }
  return text.slice(0, FEISHU_TAG_MAX_CHARS).replace(/[-._]+$/, '') || text.slice(0, FEISHU_TAG_MAX_CHARS);
}

/**
 * Compute a deterministic 4-char base36 hash suffix for bot-scoped internal `create_tag.name`
 * disambiguation (`<= 16` chars total).
 *
 * @param {string} displayName
 * @param {string} seed
 * @returns {string}
 */
function disambiguateTagKey(displayName, seed) {
  let hash = 2166136261;
  const input = `${seed || 'bot'}:${displayName}`;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = (hash >>> 0).toString(36).slice(0, 4).padStart(4, '0');
  const maxPrefix = FEISHU_TAG_MAX_CHARS - 1 - suffix.length;
  return `${displayName.slice(0, maxPrefix)}#${suffix}`;
}

/**
 * Model tags this channel creates are ASCII model ids (`gemini-4-argon`, `deepseek-reasoner`).
 *
 * A hand-applied enterprise tag is not (`IT服务开发天团`, `Backend`). Model switches must peel off
 * the previous model tag without taking those with it. A digit, hyphen, or dot is what separates
 * `gpt-5.4` / `deepseek-reasoner` from a plain English word.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isModelLikeTagName(name) {
  if (typeof name !== 'string') return false;
  const text = name.trim();
  if (!text || PRODUCT_TAG_NAMES.has(text)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:+#-]*$/.test(text)) return false;
  return /\d/.test(text) || text.includes('-') || text.includes('.');
}

/**
 * Tag ids to unbind before the desired set is bound.
 *
 * Bind is additive. Local memory of the last write is not enough: a second switch can start before
 * the first one records the id it just bound, then overwrite that memory with only the newest id.
 * The previous model tag stays on the chat forever, because nothing local still names it. The live
 * binding is the list that actually has to shrink.
 *
 * Only product tags and model ids this channel has registered are eligible. Anything else bound to
 * the chat — a tag a person applied by hand — stays. `modelNames` adds what an id-shaped test cannot
 * recognise: catalog ids and names such as `kmodel_latest` or `Ultimate`.
 *
 * @param {{liveTags: Array<{id?: string, name?: string}>, desiredIds: string[], previousIds: string[], tagIdFor: (name: string) => string|undefined, liveRead: boolean, modelNames?: Set<string>}} input
 * @returns {string[]}
 */
function staleTagIds({ liveTags, desiredIds, previousIds, tagIdFor, liveRead, modelNames }: any) {
  const desired = new Set<any>(desiredIds);
  const removed = new Set<any>(previousIds.filter((id) => id && !desired.has(id)));
  for (const tag of liveTags) {
    if (!tag?.id || desired.has(tag.id)) continue;
    const name = typeof tag.name === 'string' ? tag.name.trim() : '';
    if (PRODUCT_TAG_NAMES.has(name)) {
      removed.add(tag.id);
      continue;
    }
    if (!isModelLikeTagName(name) && !modelNames?.has(name)) continue;
    const known = tagIdFor(name);
    if (known) removed.add(tag.id);
  }
  if (!liveRead) return [...removed];
  const liveIds = new Set<any>(liveTags.map((tag) => tag?.id).filter(Boolean));
  return [...removed].filter((id) => liveIds.has(id));
}

export const tagsHandlers = {
  /**
   * Check whether automatic tagging is currently blocked (switched off or in scope-missing cooldown).
   *
   * When `tagScopeUnavailable` was triggered by a `99991672` (`isScopeMissing`) error, it cools down
   * after `TAG_SCOPE_RETRY_COOLDOWN_MS` (60s) rather than locking out tags for the rest of the process
   * lifetime — so once an administrator approves the tag scopes in Feishu, tagging resumes automatically.
   *
   * @param {boolean} [force]
   * @returns {boolean}
   */
  isTagScopeBlocked(this: any, force = false) {
    if (force === true) return false;
    if (this.taggingEnabled !== true) return true;
    if (this.tagScopeUnavailable === true) {
      const since = Date.now() - (this.tagScopeUnavailableAt || 0);
      if (this.tagScopeUnavailableAt && since >= TAG_SCOPE_RETRY_COOLDOWN_MS) {
        this.tagScopeUnavailable = false;
        this.tagScopeUnavailableAt = 0;
        return false;
      }
      return true;
    }
    return false;
  },

  /**
   * Record that the bot currently lacks chat-tag scopes, entering a temporary retry cooldown.
   */
  markTagScopeMissing(this: any) {
    this.tagScopeUnavailable = true;
    this.tagScopeUnavailableAt = Date.now();
  },

  /**
   * Clear the scope-unavailable cooldown (e.g. after `/tag` or `/update` confirms scopes are granted).
   */
  resetTagScopeAvailability(this: any) {
    this.tagScopeUnavailable = false;
    this.tagScopeUnavailableAt = 0;
  },

  /**
   * Compute the desired tenant tags for a chat / session:
   * 1. Product tag: `DeepSeek Harness` or `Cursor`
   * 2. Model tag: e.g. `gemini-4-argon` (when `harness.sessionModel` reports a model); see `modelTagNameOf`
   *
   * @param {string} chatId
   * @param {string} [sessionId]
   * @returns {Promise<string[]>}
   */
  /**
   * Every tag name a model of a connected engine maps to: ids and, for `TAG_BY_DISPLAY_NAME` engines,
   * display names. Lets a model switch peel off a tag the id-shaped test does not recognise.
   *
   * @returns {Set<string>}
   */
  knownModelTagNames(this: any) {
    const names = new Set<string>();
    const hub = this.ctx?.engineHub ?? this.ctx?.get?.('engineHub');
    for (const [engine, driver] of hub?.engines ?? []) {
      let list: any[] = [];
      try {
        list = driver?.modelCatalog?.() ?? [];
      } catch {
        continue;
      }
      for (const model of Array.isArray(list) ? list : []) {
        for (const name of [cleanModelTagName(model?.id ?? ''), modelTagNameOf({ model: model?.id, modelName: model?.name }, engine)]) {
          if (name) names.add(name);
        }
      }
    }
    return names;
  },

  async desiredTagNamesFor(this: any, chatId, sessionId) {
    // The live binding wins. A caller that still names the other engine's session must not repaint
    // this chat: that session has its own model, and its tag belongs on the chat bound to it.
    const sid = this.state.sessionFor?.(chatId) ?? sessionId ?? this.state.groupFor?.(chatId)?.sessionId;
    const engine =
      typeof sid === 'string' && sid ? engineOfSession(sid) : (this.state.engineFor?.(chatId) || 'dsh');
    const productTag = productTagName(engine);
    let modelTag;
    if (sid && typeof this.harness?.sessionModel === 'function') {
      try {
        const selection = await this.harness.sessionModel(sid);
        const cleaned = modelTagNameOf(selection, engine);
        if (cleaned) modelTag = cleaned;
      } catch {
        // Best effort: if model lookup fails, still bind the product tag.
      }
    }
    return modelTag && modelTag !== productTag ? [productTag, modelTag] : [productTag];
  },

  /**
   * The id of the one tag this channel puts on its session groups, resolved once per process.
   *
   * @param {{force?: boolean}} [options] `force` skips the switch (the backfill's explicit choice).
   * @returns {Promise<string|undefined>} The tag id, or undefined when tagging is switched off.
   */
  async resolveGroupTag(this: any, { force = false }: any = {}) {
    if (this.isTagScopeBlocked(force)) return undefined;
    if (this.groupTagId) return this.groupTagId;
    if (this.groupTagPending) return this.groupTagPending;
    this.groupTagPending = (async () => {
      try {
        const remembered = this.state.groupTagId?.();
        if (remembered) {
          this.groupTagId = remembered;
          this.tagIdsByName?.set(GROUP_TAG_NAME, remembered);
          return remembered;
        }
        const discovered = await this.discoverGroupTag();
        if (discovered) {
          this.groupTagId = discovered;
          this.tagIdsByName?.set(GROUP_TAG_NAME, discovered);
          await this.state.setGroupTagId?.(discovered);
          await this.state.setTagId?.(GROUP_TAG_NAME, discovered);
          return discovered;
        }
        const created = await this.createOrRecoverTag(GROUP_TAG_NAME);
        this.groupTagId = created;
        this.tagIdsByName?.set(GROUP_TAG_NAME, created);
        await this.state.setGroupTagId?.(created);
        await this.state.setTagId?.(GROUP_TAG_NAME, created);
        return created;
      } finally {
        this.groupTagPending = undefined;
      }
    })();
    return this.groupTagPending;
  },

  /**
   * Create a tenant tag or recover/disambiguate it when `402 duplicate name in tenant` or
   * `407 tag name over max length` occurs.
   *
   * 1. First attempts `openApi.ensureTag(displayName)`.
   * 2. On `407` (`tag name over max length`), compacts `displayName` to `<= 16` chars via
   *    `compactTagName` and retries.
   * 3. On `402` (`duplicate name in tenant`):
   *    - First scans all chats the bot is in (`discoverTagByName(..., { includeAllChats: true })`)
   *      to reuse an existing tag ID if bound to any accessible chat.
   *    - If no chat carries it (e.g. created by another colleague's bot in the same enterprise),
   *      creates a bot-scoped tag with a disambiguated internal `create_tag.name` (`<= 16` chars)
   *      while keeping `create_tag.i18n_names` (`zh_cn`, `en_us`, `ja_jp`) set to the exact
   *      `displayName` so the Feishu UI renders `displayName` identically without any hardcoded
   *      model dictionary.
   *
   * @param {string} displayName
   * @returns {Promise<string>}
   */
  async createOrRecoverTag(this: any, displayName) {
    try {
      return await this.openApi.ensureTag(displayName);
    } catch (error) {
      if (error?.code === 407 && displayName.length > FEISHU_TAG_MAX_CHARS) {
        const shortName = compactTagName(displayName);
        const createdShort = await this.createOrRecoverTag(shortName);
        this.tagIdsByName?.set(shortName, createdShort);
        await this.state.setTagId?.(shortName, createdShort);
        return createdShort;
      }
      if (error?.isDuplicateName) {
        const recovered = await this.discoverTagByName(displayName, { includeAllChats: true });
        if (recovered) return recovered;
        const botSeed = this.openApi?.appId || 'bot';
        try {
          return await this.openApi.ensureTag(displayName, {
            internalName: disambiguateTagKey(displayName, botSeed),
          });
        } catch (dupErr) {
          if (dupErr?.isDuplicateName) {
            return await this.openApi.ensureTag(displayName, {
              internalName: disambiguateTagKey(displayName, `${botSeed}:${Date.now().toString(36)}`),
            });
          }
          throw dupErr;
        }
      }
      throw error;
    }
  },

  /**
   * Resolve or create a tenant tag by name (`DeepSeek Harness`, `Cursor`, `gemini-4-argon`, etc.).
   *
   * @param {string} name
   * @param {{force?: boolean}} [options]
   * @returns {Promise<string|undefined>}
   */
  async resolveTagByName(this: any, name, { force = false }: any = {}) {
    const clean = typeof name === 'string' ? name.trim().slice(0, 40) : '';
    if (!clean) return undefined;
    if (clean === GROUP_TAG_NAME) return this.resolveGroupTag({ force });
    if (this.isTagScopeBlocked(force)) return undefined;
    if (this.tagIdsByName?.has(clean)) return this.tagIdsByName.get(clean);
    if (this.tagPendingByName?.has(clean)) return this.tagPendingByName.get(clean);

    const task = (async () => {
      try {
        const remembered = this.state.tagIdFor?.(clean);
        if (remembered) {
          this.tagIdsByName?.set(clean, remembered);
          return remembered;
        }
        const discovered = await this.discoverTagByName(clean);
        if (discovered) {
          this.tagIdsByName?.set(clean, discovered);
          await this.state.setTagId?.(clean, discovered);
          return discovered;
        }
        const created = await this.createOrRecoverTag(clean);
        this.tagIdsByName?.set(clean, created);
        await this.state.setTagId?.(clean, created);
        return created;
      } finally {
        this.tagPendingByName?.delete(clean);
      }
    })();
    this.tagPendingByName?.set(clean, task);
    return task;
  },

  /**
   * Find a tag by reading the bindings of known chats (and optionally all chats the bot is in on Feishu).
   *
   * @param {string} name
   * @param {{includeAllChats?: boolean}} [options]
   * @returns {Promise<string|undefined>}
   */
  async discoverTagByName(this: any, name, { includeAllChats = false }: any = {}) {
    const cached =
      name === GROUP_TAG_NAME
        ? (this.groupTagId ?? this.state.groupTagId?.())
        : (this.tagIdsByName?.get(name) ?? this.state.tagIdFor?.(name));
    if (cached) return cached;

    const candidates = new Set<any>([
      ...Object.entries((this.allGroupRecords()) as Record<string, any>)
        .filter(([, record]: any) => record?.tagId || (Array.isArray(record?.tagIds) && record.tagIds.length > 0))
        .map(([chatId]: any) => chatId),
      ...Object.keys(this.state.all?.() ?? {}).filter((chatId) => (this.state.chatTagIds?.(chatId) ?? []).length > 0),
    ]);

    if (includeAllChats) {
      for (const chatId of Object.keys(this.allGroupRecords())) {
        if (chatId) candidates.add(chatId);
      }
      for (const chatId of Object.keys(this.state.all?.() ?? {})) {
        if (chatId && chatId.startsWith('oc_')) candidates.add(chatId);
      }
      if (typeof this.openApi?.listChats === 'function') {
        try {
          const remoteChats = await this.openApi.listChats();
          for (const item of remoteChats) {
            if (item?.chatId) candidates.add(item.chatId);
          }
        } catch {
          // Best-effort remote chat scan.
        }
      }
    }

    for (const chatId of candidates) {
      try {
        const tags = await this.openApi.chatTags(chatId);
        for (const tag of tags) {
          if (tag?.id && tag?.name) {
            this.tagIdsByName?.set(tag.name, tag.id);
            await this.state.setTagId?.(tag.name, tag.id);
            if (tag.name === GROUP_TAG_NAME && !this.groupTagId) {
              this.groupTagId = tag.id;
              await this.state.setGroupTagId?.(tag.id);
            }
          }
        }
        const found = tags.find((tag) => tag.name === name);
        if (found?.id) return found.id;
      } catch {
        // An unreadable binding is not the end of the search; the next candidate may answer.
      }
    }
    return undefined;
  },

  /**
   * Find the default group tag by reading the bindings of the groups this channel already manages.
   *
   * @param {{includeAllChats?: boolean}} [options]
   * @returns {Promise<string|undefined>}
   */
  async discoverGroupTag(this: any, options) {
    return this.discoverTagByName(GROUP_TAG_NAME, options);
  },

  /**
   * Apply the two tags (1. Product: `DeepSeek Harness` / `Cursor`, 2. Model: e.g. `gemini-4-argon`)
   * to a chat (group chat or P2P chat), unbinding any previous product/model tags when switched.
   *
   * @param {string} chatId
   * @param {{force?: boolean, sessionId?: string, isGroup?: boolean}} [options]
   * @returns {Promise<string|undefined>} The primary (product) tag id, when bound.
   */
  async tagChat(this: any, chatId, { force = false, sessionId, isGroup = false }: any = {}) {
    if (!chatId) return undefined;
    if (this.isTagScopeBlocked(force)) return undefined;
    const run = () => this.applyChatTags(chatId, { force, sessionId, isGroup });
    const chain = this.tagChatChain ?? (this.tagChatChain = new Map<any, any>());
    const prev = chain.get(chatId) ?? Promise.resolve();
    const next = prev.then(run, run);
    chain.set(chatId, next);
    try {
      return await next;
    } finally {
      if (chain.get(chatId) === next) chain.delete(chatId);
    }
  },

  /**
   * Apply the desired product + model tags to one chat.
   *
   * Serialized by {@link tagsHandlers.tagChat}. Do not call this directly.
   *
   * @param {string} chatId
   * @param {{force?: boolean, sessionId?: string, isGroup?: boolean}} options
   * @returns {Promise<string|undefined>}
   */
  async applyChatTags(this: any, chatId, { force = false, sessionId, isGroup = false }: any = {}) {
    if (!(await canTagChat(this, chatId))) return undefined;
    let currentTagName = GROUP_TAG_NAME;
    try {
      const tagNames = await this.desiredTagNamesFor(chatId, sessionId);
      const tagIds: any[] = [];
      let hadTagResolutionError = false;
      for (const name of tagNames) {
        currentTagName = name;
        try {
          const id = await this.resolveTagByName(name, { force });
          if (id && !tagIds.includes(id)) tagIds.push(id);
        } catch (tagErr) {
          if (tagErr?.isScopeMissing) throw tagErr;
          hadTagResolutionError = true;
          this.lastTagError = formatTagError(tagErr, name);
          this.log.warn('could not tag a session group', { chatId, error: this.lastTagError, tag: name });
          this.trail?.recordFailure?.('group.tag-failed', { chatId, tag: name, error: this.lastTagError });
        }
      }
      if (tagIds.length === 0) return undefined;

      const record = this.state.groupFor?.(chatId);
      const previousIds = [
        ...new Set<any>([
          ...(this.state.chatTagIds?.(chatId) ?? []),
          ...(Array.isArray(record?.tagIds) ? record.tagIds : []),
          ...(record?.tagId ? [record.tagId] : []),
        ]),
      ].filter(Boolean);
      let liveTags: any[] = [];
      let liveRead = false;
      if (typeof this.openApi.chatTags === 'function' && (previousIds.length > 0 || force !== true)) {
        if (previousIds.length > 0) {
          try {
            liveTags = await this.openApi.chatTags(chatId);
            liveRead = true;
          } catch {
            // A failed read falls back to local memory. Missing the live list must not skip the bind.
          }
        }
      }
      const removedIds = staleTagIds({
        liveTags,
        desiredIds: tagIds,
        previousIds,
        liveRead,
        tagIdFor: (name) => this.tagIdsByName?.get(name) ?? this.state.tagIdFor?.(name),
        modelNames: this.knownModelTagNames(),
      });
      if (removedIds.length > 0 && typeof this.openApi.unbindChatTags === 'function') {
        await this.openApi.unbindChatTags(chatId, removedIds);
      }

      const unchanged =
        removedIds.length === 0 &&
        previousIds.length === tagIds.length &&
        tagIds.every((id) => previousIds.includes(id));

      if (!unchanged || force === true) {
        await this.openApi.bindChatTags(chatId, tagIds);
      }
      this.resetTagScopeAvailability();
      if (!hadTagResolutionError) {
        this.lastTagError = undefined;
      }
      await this.state.setChatTagIds?.(chatId, tagIds);
      if (isGroup || record !== undefined) {
        const nextTagIds = tagIds.length > 1 ? tagIds : null;
        const currentRecordTagIds = Array.isArray(record?.tagIds) ? record.tagIds : null;
        const recordSame =
          record?.tagId === tagIds[0] &&
          JSON.stringify(currentRecordTagIds) === JSON.stringify(nextTagIds);
        if (!recordSame) {
          await this.state.markGroup(chatId, {
            tagId: tagIds[0],
            ...(tagIds.length > 1 ? { tagIds } : { tagIds: null }),
          });
        }
      }
      return tagIds[0];
    } catch (error) {
      this.lastTagError = formatTagError(error, currentTagName);
      if (error?.isScopeMissing) {
        this.markTagScopeMissing();
        this.log.debug('chat tag scope not granted, skipping optional group tag', {
          chatId,
          tag: currentTagName,
        });
        return undefined;
      }
      this.log.warn('could not tag a session group', { chatId, error: this.lastTagError, tag: currentTagName });
      this.trail?.recordFailure?.('group.tag-failed', { chatId, tag: currentTagName, error: this.lastTagError });
      return undefined;
    }
  },

  /**
   * Put the product + model tags on one session group.
   *
   * @param {string} chatId
   * @param {{force?: boolean, sessionId?: string}} [options]
   * @returns {Promise<string|undefined>} The primary tag id, when one was bound.
   */
  async tagGroup(this: any, chatId, { force = false, sessionId }: any = {}) {
    return this.tagChat(chatId, { force, sessionId, isGroup: true });
  },

  /**
   * Sync product + model tags on every chat currently bound to `sessionId`.
   *
   * Tags follow the session, and each session's model is its own. A group remembers the other
   * engine's session in `engineSessions` so a later engine switch can come back to it — that
   * remembered id is not the session the group is wearing. `chatForSession` follows it anyway
   * (so an archived group can still be found). Using that here painted the inactive session's
   * model onto the group and peeled off the active session's tag.
   *
   * @param {string} [sessionId]
   * @param {string} [explicitChatId]
   */
  async syncSessionTags(this: any, sessionId, explicitChatId) {
    if (this.isTagScopeBlocked(false)) return;
    const chatIds = new Set<any>();
    const liveSession = (chatId) => this.state.sessionFor?.(chatId);
    if (explicitChatId && (!sessionId || liveSession(explicitChatId) === sessionId || !liveSession(explicitChatId))) {
      chatIds.add(explicitChatId);
    }
    if (sessionId) {
      for (const [cid, entry] of Object.entries((this.state.all?.() ?? {}) as Record<string, any>)) {
        if (entry?.sessionId === sessionId) chatIds.add(cid);
      }
      for (const [cid, record] of Object.entries((this.allGroupRecords()) as Record<string, any>)) {
        if (record?.detachedAt) continue;
        const live = liveSession(cid);
        if (live === sessionId || (!live && record?.sessionId === sessionId)) chatIds.add(cid);
      }
    }
    for (const chatId of chatIds) {
      const isGroup = Boolean(this.state.groupFor?.(chatId));
      const sid = liveSession(chatId) ?? sessionId;
      await this.tagChat(chatId, { sessionId: sid, isGroup });
    }
  },

  /** Re-read the owner of every bound group, so the synchronous `/tag` count matches Feishu. */
  async refreshGroupOwnership(this: any) {
    for (const [chatId, record] of Object.entries((this.allGroupRecords()) as Record<string, any>)) {
      if (!record?.boundAt || record.detachedAt) continue;
      this.chatOwnership?.delete(chatId);
      await canTagChat(this, chatId);
    }
  },

  /** How many session groups carry the product tag, and how many are missing it. */
  tagStatus(this: any) {
    const tagId = this.groupTagId ?? this.state.groupTagId?.() ?? this.state.tagIdFor?.(GROUP_TAG_NAME);
    const engineTagIds = new Map<string, any>();
    for (const id of ENGINE_IDS) {
      if (id === 'dsh') continue;
      const name = productTagName(id);
      engineTagIds.set(id, this.tagIdsByName?.get(name) ?? this.state.tagIdFor?.(name));
    }
    let withTag = 0;
    let withoutTag = 0;
    for (const [chatId, record] of Object.entries((this.allGroupRecords()) as Record<string, any>)) {
      if (!record?.boundAt || record.detachedAt || !this.state.sessionFor?.(chatId)) continue;
      if (!ownsGroupCached(this, chatId, record)) continue;
      const sid = this.state.sessionFor?.(chatId);
      const sidEngine = typeof sid === 'string' ? engineOfSession(sid) : 'dsh';
      const expectedId = sidEngine === 'dsh' ? tagId : engineTagIds.get(sidEngine);
      if (expectedId !== undefined && record.tagId === expectedId) withTag += 1;
      else withoutTag += 1;
    }
    return {
      enabled: this.taggingEnabled,
      tag: GROUP_TAG_NAME,
      tagId,
      withTag,
      withoutTag,
      lastError: this.lastTagError,
    };
  },

  /**
   * Put the tags on every group that is missing them.
   */
  async syncGroupTags(this: any, { delayMs = 250 }: any = {}) {
    this.resetTagScopeAvailability();
    let tagId;
    try {
      tagId = await this.resolveGroupTag({ force: true });
    } catch (error) {
      this.lastTagError = formatTagError(error, GROUP_TAG_NAME);
      if (error?.isScopeMissing) {
        this.markTagScopeMissing();
        return { tagged: 0, total: 0, failed: [], error: this.lastTagError };
      }
    }
    const engineTagIds = new Map<string, any>();
    for (const id of ENGINE_IDS) {
      if (id === 'dsh') continue;
      const name = productTagName(id);
      engineTagIds.set(
        id,
        this.tagIdsByName?.get(name) ??
          this.state.tagIdFor?.(name) ??
          (await this.resolveTagByName(name, { force: true }).catch(() => undefined)),
      );
    }
    if (!tagId && ![...engineTagIds.values()].some(Boolean)) {
      return { tagged: 0, total: 0, failed: [], error: this.lastTagError };
    }
    const targets: any[] = [];
    for (const [chatId, record] of Object.entries((this.allGroupRecords()) as Record<string, any>)) {
      if (!record?.boundAt || record.detachedAt) continue;
      if (!(await canTagChat(this, chatId))) continue;
      const sid = this.state.sessionFor?.(chatId);
      if (!sid) continue;
      const sidEngine = typeof sid === 'string' ? engineOfSession(sid) : 'dsh';
      const expectedId = sidEngine === 'dsh' ? tagId : engineTagIds.get(sidEngine) || tagId;
      if (!expectedId || record.tagId !== expectedId) {
        targets.push([chatId, record]);
        continue;
      }
      const desiredNames = await this.desiredTagNamesFor(chatId, sid);
      const currentCount = Array.isArray(record.tagIds) ? record.tagIds.length : record.tagId ? 1 : 0;
      if (desiredNames.length > currentCount) {
        targets.push([chatId, record]);
      }
    }
    const failed: any[] = [];
    let tagged = 0;
    for (const [index, [chatId]] of targets.entries()) {
      const bound = await this.tagGroup(chatId, { force: true });
      if (bound) tagged += 1;
      else failed.push({ chatId, why: this.lastTagError ?? '未知原因' });
      if (delayMs > 0 && index < targets.length - 1) await new Promise<any>((resolve) => setTimeout(resolve, delayMs));
    }
    this.trail?.recordAlways?.('group.tags-synced', { tagged, total: targets.length, failed: failed.length });
    return { tagged, total: targets.length, failed };
  },
};
