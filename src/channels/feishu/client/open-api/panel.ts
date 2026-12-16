/**
 * The group tag, pinned messages, resource downloads, and the `/` panel.
 *
 * One family of `FeishuOpenApi`; see `./core.ts` for why these are mixins rather than free
 * functions taking the client.
 *
 * @module src/channels/feishu/client/open-api/panel
 */

import { inBatches, retryWhileGroupIsCreated } from './shared.js';
import { FeishuApiError } from './errors.js';
import { imageMediaType } from './shared.js';

const SLASH_COMMANDS_PATH = '/open-apis/application/v7/app_slash_commands';

/**
 * Default two-level Bot Custom Menu (`bot_menus`) configured on the Feishu app
 * via `PATCH /open-apis/application/v7/applications/:app_id/ability`.
 *
 * Emits `application.bot.menu_v6` with `event_key` when clicked in P2P direct chats.
 *
 * IMPORTANT Feishu OpenAPI constraints:
 *  1. Flat `bot.bot_menus` array length must be `<= 10` (`max len is 10`, parent + child nodes combined).
 *  2. Non-floating / collapsible menu (`bot_menu_display_strategy: 1 | 2`, which shows the menu toggle
 *     button beside the input bar) allows at most **3 top-level nodes** and **5 sub-nodes per parent**.
 *  3. Floating menu (`bot_menu_display_strategy: 3`, pinned above input bar) allows at most 5 top-level nodes.
 * Keeping 3 top-level nodes and 10 total nodes satisfies all display strategies.
 */
const BOT_CUSTOM_MENU_NODES = Object.freeze([
  // Top-level 1: 控制台 (/menu)
  Object.freeze({
    menu_id: 'menu_console',
    sort: 1,
    default_name: '控制台',
    i18n_name: { zh_cn: '控制台', en_us: 'Menu' },
    menu_content_type: 2,
    event_key: 'menu',
  }),
  // Top-level 2: 引擎与模型 (Submenu container, menu_content_type = 3, 4 children)
  Object.freeze({
    menu_id: 'menu_engine_model',
    sort: 2,
    default_name: '引擎与模型',
    i18n_name: { zh_cn: '引擎与模型', en_us: 'Engine & Model' },
    menu_content_type: 3,
  }),
  Object.freeze({
    menu_id: 'sub_workspace',
    parent_menu_id: 'menu_engine_model',
    sort: 1,
    default_name: '工作区与会话 (/workspace)',
    i18n_name: { zh_cn: '工作区与会话 (/workspace)', en_us: 'Workspaces' },
    menu_content_type: 2,
    event_key: 'workspace',
  }),
  Object.freeze({
    menu_id: 'sub_engine',
    parent_menu_id: 'menu_engine_model',
    sort: 2,
    default_name: '切换引擎 (/engine)',
    i18n_name: { zh_cn: '切换引擎 (/engine)', en_us: 'Switch Engine' },
    menu_content_type: 2,
    event_key: 'engine',
  }),
  Object.freeze({
    menu_id: 'sub_model',
    parent_menu_id: 'menu_engine_model',
    sort: 3,
    default_name: '切换模型 (/model)',
    i18n_name: { zh_cn: '切换模型 (/model)', en_us: 'Switch Model' },
    menu_content_type: 2,
    event_key: 'model',
  }),
  Object.freeze({
    menu_id: 'sub_mode',
    parent_menu_id: 'menu_engine_model',
    sort: 4,
    default_name: '运行模式 (/mode)',
    i18n_name: { zh_cn: '运行模式 (/mode)', en_us: 'Run Mode' },
    menu_content_type: 2,
    event_key: 'mode',
  }),
  // Top-level 3: 技能与管控 (Submenu container, menu_content_type = 3, 3 children)
  Object.freeze({
    menu_id: 'menu_tools',
    sort: 3,
    default_name: '技能与管控',
    i18n_name: { zh_cn: '技能与管控', en_us: 'Skills & Admin' },
    menu_content_type: 3,
  }),
  Object.freeze({
    menu_id: 'sub_skills',
    parent_menu_id: 'menu_tools',
    sort: 1,
    default_name: '技能管理 (/skills)',
    i18n_name: { zh_cn: '技能管理 (/skills)', en_us: 'Skills' },
    menu_content_type: 2,
    event_key: 'skills',
  }),
  Object.freeze({
    menu_id: 'sub_doctor',
    parent_menu_id: 'menu_tools',
    sort: 2,
    default_name: '环境与自检 (/env)',
    i18n_name: { zh_cn: '环境与自检 (/env)', en_us: 'Environment & Self-check' },
    menu_content_type: 2,
    event_key: 'env',
  }),
  Object.freeze({
    menu_id: 'sub_update',
    parent_menu_id: 'menu_tools',
    sort: 3,
    default_name: '版本与权限 (/update)',
    i18n_name: { zh_cn: '版本与权限 (/update)', en_us: 'Update & Permissions' },
    menu_content_type: 2,
    event_key: 'update',
  }),
]);

const syncedBotMenuApps = new Set<string>();

/** Ceiling on the command-list walk, so a server that always answers `has_more` cannot spin it. */
const MAX_SLASH_COMMAND_PAGES = 50;

/**
 * Feishu serializes slash-command writes per app and refuses an overlapping one with
 * `another slash command write is in progress, please retry`. Another process for the same app (a
 * hot reload's outgoing worker, a second machine) can hold that lock, so the refusal is retried.
 */
const WRITE_IN_PROGRESS = /another slash command write is in progress/i;
const WRITE_RETRY_DELAYS_MS = [300, 800, 2_000];
async function retryWhileWriteInProgress(run) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= WRITE_RETRY_DELAYS_MS.length || !WRITE_IN_PROGRESS.test(String(error?.message ?? ''))) throw error;
      await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** How many slash-command writes are in flight at once during a sync. Serialized (1) because Feishu rejects concurrent writes with "another slash command write is in progress". */
const SYNC_CONCURRENCY = 1;

/**
 * How much of one message resource this channel will hold in memory.
 *
 * Feishu allows a 10 MB image and a 30 MB file, and the Host refuses anything past its own configured
 * ceiling anyway — so this is a memory guard, not a policy: past it the message is answered with an
 * explanation instead of by buffering.
 */
const MAX_RESOURCE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_RESOURCE_BYTES = 30 * 1024 * 1024;

/**
 * Downloads carry bytes rather than an envelope, so they get a longer leash than a JSON call — but a
 * **bounded** one: this download runs inside the SDK's per-chat message queue, so its timeout is the
 * longest a picture can make that chat's next message (including a typed /stop) wait. 8 s moves a
 * 10 MB image on any plausible link; a slower fetch is better reported than waited for.
 */
const RESOURCE_TIMEOUT_MS = 8_000;

/**
 * The write body for one command: `description`, and the icon **at the top level**.
 *
 * The create docs nest the icon inside `description`; the live API ignores it there and stores the
 * default `skill_outlined` (probed 2026-10-15). `list` reads it back from the top level, so a nested icon
 * also made {@link differs} true for every built-in, and each boot rewrote all of them.
 */
function bodyOf({ description, i18n, iconKey }: any) {
  const value: any = { default_value: description };
  if (i18n && Object.keys(i18n).length > 0) value.i18n = i18n;
  return { description: value, ...(iconKey ? { icon: { icon_key: iconKey } } : {}) };
}

/** Whether the registered entry differs from what is wanted. */
export function differs(current, spec) {
  if (current.description !== spec.description) return true;
  if ((current.iconKey ?? '') !== (spec.iconKey ?? '')) return true;
  const left = current.i18n ?? {};
  const right = spec.i18n ?? {};
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return true;
  return keys.some((key) => left[key] !== right[key]);
}

export const panelMethods = {
  /**
   * Create a tenant-type tag and return its id.
   *
   * Feishu enforces tenant-wide uniqueness ONLY on `create_tag.name` (`402 duplicate name in tenant`),
   * while `create_tag.i18n_names` (`zh_cn`, `en_us`, `ja_jp`) is what the Feishu client UI renders on
   * chat badges and is NOT subject to tenant-wide uniqueness checks.
   *
   * When another bot in the same enterprise already registered `create_tag.name = name` and this bot
   * is not in any chat carrying that tag, passing `{ internalName }` supplies a bot-scoped unique
   * `create_tag.name` (<= 16 chars) while keeping `i18n_names` set to the exact display `name`.
   *
   * @param {string} name Display name of the tag.
   * @param {{internalName?: string}} [options]
   * @returns {Promise<string>} The new tag's id.
   */
  async ensureTag(this: any, name, { internalName }: any = {}) {
    const displayName = String(name ?? '').trim();
    const keyName = internalName ? String(internalName).trim() : displayName;
    const json = await this.request('POST', '/open-apis/im/v2/tags', {
      create_tag: {
        tag_type: 'tenant',
        name: keyName,
        i18n_names: [
          { locale: 'zh_cn', name: displayName },
          { locale: 'en_us', name: displayName },
          { locale: 'ja_jp', name: displayName },
        ],
      },
    });
    const tagId = json?.data?.id;
    if (!tagId) throw new FeishuApiError('create tag returned no id', { code: 'bad_response' });
    return tagId;
  },
  /**
   * Bind tags to a chat. `tag_ids` is capped at 40 by the platform.
   *
   * **`chat` is the only entity kind this field accepts.** Probed on 2026-10-14: `app`, `application`,
   * `bot`, `user` and `tenant` are all refused with `99992402 field validation failed`, so a tag can
   * never describe an application or a person — only a conversation. That is the reason the "智能体"
   * badge on a bot's card is not one of these tags and cannot be reproduced with one.
   */
  async bindChatTags(this: any, chatId, tagIds) {
    if (!chatId || !Array.isArray(tagIds) || tagIds.length === 0) return {};
    const json = await this.request('POST', '/open-apis/im/v2/biz_entity_tag_relation', {
      tag_biz_type: 'chat',
      biz_entity_id: chatId,
      tag_ids: tagIds.slice(0, 40),
    });
    return json?.data ?? {};
  },
  /** Unbind tags from a chat (`PUT /open-apis/im/v2/biz_entity_tag_relation`). */
  async unbindChatTags(this: any, chatId, tagIds) {
    if (!chatId || !Array.isArray(tagIds) || tagIds.length === 0) return {};
    const json = await this.request('PUT', '/open-apis/im/v2/biz_entity_tag_relation', {
      tag_biz_type: 'chat',
      biz_entity_id: chatId,
      tag_ids: tagIds.slice(0, 40),
    });
    return json?.data ?? {};
  },
  /** The tags one chat carries, as `{id, name}[]`. */
  async chatTags(this: any, chatId) {
    if (!chatId) return [];
    const query = new URLSearchParams({ tag_biz_type: 'chat', biz_entity_id: chatId });
    const json = await this.request('GET', `/open-apis/im/v2/biz_entity_tag_relation?${query}`);
    const list = json?.data?.tag_info_with_bind_versions ?? [];
    return list
      .map((entry) => {
        const info = entry?.tag_info;
        const i18nName = Array.isArray(info?.i18n_names)
          ? info.i18n_names.find((item) => typeof item?.name === 'string' && item.name.trim())?.name?.trim()
          : undefined;
        return { id: info?.id, name: i18nName || info?.name };
      })
      .filter((tag) => tag.id);
  },
  /**
   * Pin one message to the top of its chat.
   *
   * A session group's information card (name, model, workspace, the jump buttons) is worth pinning;
   * the platform caps pins at 5 QPS per message, which a single card never approaches.
   *
   * Pinning is retried while the group is still being created, for the same reason the greeting is: the
   * card is pinned to the group that was *just* created, which is the one window where Feishu answers
   * `232068` instead of pinning.
   */
  async pinMessage(this: any, messageId) {
    if (!messageId) throw new FeishuApiError('missing message id', { code: 'bad_request' });
    const json = await retryWhileGroupIsCreated(
      () => this.request('POST', '/open-apis/im/v1/pins', { message_id: messageId }),
      { delays: this.groupReadyDelaysMs, log: this.log, onRetry: this.onRetry },
    );
    return json?.data ?? {};
  },
  /**
   * Take a message out of its chat's pin tray.
   *
   * The counterpart of {@link pinMessage}, and the reason it exists: a conversation has exactly one
   * card that carries the session's goal (see `blocks/goal.js`), so when that card is replaced the pin
   * has to move rather than accumulate. Feishu answers a request for a message that is not pinned as a
   * success, so a lost race is not an error here.
   *
   * @param {string} messageId
   */
  async removePin(this: any, messageId) {
    if (!messageId) throw new FeishuApiError('missing message id', { code: 'bad_request' });
    const json = await this.request('DELETE', `/open-apis/im/v1/pins/${encodeURIComponent(messageId)}`);
    return json?.data ?? {};
  },
  /**
   * Pin one message to the top notice banner of a group chat.
   *
   * Complements {@link pinMessage}: `pins` adds the message to the group's pin tray, while
   * `put_top_notice` surfaces it as the fixed top banner at the head of the group window.
   *
   * @param {string} chatId
   * @param {string} messageId
   */
  async putChatTopNotice(this: any, chatId, messageId) {
    if (!chatId || !messageId) throw new FeishuApiError('missing chat or message id', { code: 'bad_request' });
    const json = await this.request(
      'POST',
      `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/top_notice/put_top_notice`,
      {
        chat_top_notice: [{ action_type: '1', message_id: messageId }],
      },
    );
    return json?.data ?? {};
  },
  /**
   * Download one resource attached to a message — an image, in practice.
   *
   * Images are the one attachment this channel can put in front of the model: they arrive as a
   * `file_key`, and the bytes have to come back through this app's own authenticated call
   * (`im/v1/messages/:message_id/resources/:file_key?type=image`). Nothing is trusted from the event
   * beyond the two identifiers, and the response is capped before it is read into memory, so a hostile
   * or mistaken message cannot turn into an unbounded allocation.
   *
   * @param {{messageId: string, fileKey: string, type?: 'image'|'file'}} input
   * @param {{maxBytes?: number}} [options]
   * @returns {Promise<{bytes: Uint8Array, mediaType: string}>}
   */
  async downloadMessageResource(this: any, { messageId, fileKey, type = 'image' }: any, options: any = {}) {
    if (!messageId || !fileKey) throw new FeishuApiError('missing message id or file key', { code: 'bad_request' });
    const defaultMax = type === 'file' ? MAX_FILE_RESOURCE_BYTES : MAX_RESOURCE_BYTES;
    const maxBytes = options.maxBytes ?? defaultMax;
    const token = await this.token();
    const path = `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(
      fileKey,
    )}?type=${encodeURIComponent(type)}`;
    const response = await this.fetch(`${this.host}${path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(RESOURCE_TIMEOUT_MS),
    });
    if (!response.ok) {
      // An error body is JSON; a successful one is the file itself, which is why this is not
      // `request()`.
      const json = await response.json().catch(() => undefined);
      throw new FeishuApiError(json?.msg ?? `resource download failed (HTTP ${response.status})`, {
        code: json?.code ?? `http_${response.status}`,
        status: response.status,
      });
    }
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new FeishuApiError(`resource is larger than ${Math.round(maxBytes / 1024)}KB`, {
        code: 'resource_too_large',
      });
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new FeishuApiError(`resource is larger than ${Math.round(maxBytes / 1024)}KB`, {
        code: 'resource_too_large',
      });
    }
    if (bytes.byteLength === 0) throw new FeishuApiError('resource is empty', { code: 'resource_empty' });
    if (type !== 'image') {
      const rawType = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase();
      return { bytes, mediaType: rawType || 'application/octet-stream' };
    }
    // The API answers `application/octet-stream` for some uploads, so the bytes decide when the header
    // does not name a type the Host accepts.
    const mediaType = imageMediaType(response.headers?.get?.('content-type'), bytes);
    if (!mediaType) {
      throw new FeishuApiError('图片格式不受支持（仅支持 PNG / JPEG / WebP / GIF）', {
        code: 'unsupported_image_type',
      });
    }
    return { bytes, mediaType };
  },
  /**
   * Every command currently registered on the app — **every page of them**.
   *
   * The endpoint is paginated (`page_token` / `has_more`, 100 per page). Reading only the first page
   * was invisible while an app had a handful of commands, and became a correctness bug the moment it
   * had more: the convergence in {@link syncSlashCommands} deletes anything it does not recognise, so
   * an app with more commands than fit one page would have had its own second page deleted and
   * re-created on every startup. The loop is bounded as well as paginated — a server that keeps
   * answering `has_more` must not be able to spin this forever.
   */
  async listSlashCommands(this: any) {
    const commands: any[] = [];
    const seen = new Set<any>();
    let pageToken;
    for (let page = 0; page < MAX_SLASH_COMMAND_PAGES; page += 1) {
      const query = pageToken ? `?page_token=${encodeURIComponent(pageToken)}` : '';
      const json = await this.request('GET', `${SLASH_COMMANDS_PATH}${query}`);
      for (const item of json.data?.items ?? []) {
        if (!item?.command_id || !item?.command) continue;
        commands.push({
          commandId: item.command_id,
          command: item.command,
          description: item.description?.default_value ?? '',
          i18n: item.description?.i18n,
          // The docs disagree with themselves: `create` nests the icon inside `description`, while
          // `list` returns it at the top level. Both are read.
          iconKey: item.icon?.icon_key ?? item.description?.icon?.icon_key,
        });
      }
      const next = json.data?.page_token;
      if (json.data?.has_more !== true || !next || seen.has(next)) break;
      seen.add(next);
      pageToken = next;
    }
    return commands;
  },
  async createSlashCommand(this: any, spec) {
    const json = await this.request('POST', SLASH_COMMANDS_PATH, { command: spec.command, ...bodyOf(spec) });
    const commandId = json.data?.command_id;
    if (!commandId) throw new FeishuApiError('create returned no command_id', { code: 'no_command_id' });
    return commandId;
  },
  /** Update a command's description and icon. Its name is immutable on Feishu's side. */
  async updateSlashCommand(this: any, commandId, spec) {
    await this.request('PATCH', `${SLASH_COMMANDS_PATH}/${encodeURIComponent(commandId)}`, bodyOf(spec));
  },
  async deleteSlashCommand(this: any, commandId) {
    await this.request('DELETE', `${SLASH_COMMANDS_PATH}/${encodeURIComponent(commandId)}`);
  },
  /**
   * Converge the app's command set on `specs`.
   *
   * Create what is missing, update what changed, delete what is no longer wanted — so the panel is a
   * function of the command table rather than something that drifts as commands are added. Individual
   * failures are counted and skipped: one bad entry must not stop the rest.
   *
   * `failedNames` names what failed, because the caller publishes **two kinds of entry from one list** —
   * the channel's commands and the session's skills — and had only a total to work from: it subtracted a
   * failed command from its skill count. See the `/` panel handler.
   *
   * **`specs` is the display order, top first, and the sync enforces it.** The API has no order field:
   * `list` and the client's `/` panel both show the newest-created command first (checked against the
   * live app 2026-11-18). So the only way to place a command is to create it at the right moment. The
   * longest tail of `specs` that is already on the panel in the right order is left alone. Everything
   * above it is deleted and re-created bottom-up, so the first spec ends up the newest. A panel that is
   * already in order costs no extra writes.
   *
   * @returns {Promise<{created: number, updated: number, unchanged: number, deleted: number, reordered: number, failed: number, failedNames: string[]}>}
   */
  async syncSlashCommands(this: any, specs) {
    const result = { created: 0, updated: 0, unchanged: 0, deleted: 0, reordered: 0, failed: 0, failedNames: [] };
    const existing = await this.listSlashCommands();
    // Where each command sits on the panel now: 0 is the top, because `list` is newest-first.
    const position = new Map<any, number>(existing.map((item, index) => [item.command, index]));
    // The longest tail of `specs` already registered in display order. It stays where it is; the head
    // above it has to be created after it, which means re-created.
    let keepFrom = specs.length;
    let below = Infinity;
    for (let index = specs.length - 1; index >= 0; index -= 1) {
      const at = position.get(specs[index].command);
      if (at === undefined || at >= below) break;
      below = at;
      keepFrom = index;
    }
    const byName = new Map<any, any>(existing.map((item) => [item.command, item]));
    const wanted = new Set<any>(specs.map((spec) => spec.command));

    /**
     * One write, and a second one without the icon when Feishu refuses only the icon: the key allowlist is
     * not published, and one unknown key must cost that command its picture, not its place in the panel.
     */
    const write = async (spec, attempt) => {
      try {
        await retryWhileWriteInProgress(() => attempt(spec));
      } catch (error) {
        if (!spec.iconKey || !/icon_key/i.test(String(error?.message ?? ''))) throw error;
        this.log.warn('a slash-command icon key was refused; publishing it without one', {
          command: spec.command,
          iconKey: spec.iconKey,
        });
        const { iconKey: _refused, ...plain } = spec;
        await attempt(plain);
      }
    };
    const converge = async (spec) => {
      const current: any = byName.get(spec.command);
      try {
        if (!current) {
          await write(spec, (body) => this.createSlashCommand(body));
          result.created += 1;
        } else if (differs(current, spec)) {
          await write(spec, (body) => this.updateSlashCommand(current.commandId, body));
          result.updated += 1;
        } else {
          result.unchanged += 1;
        }
      } catch (error) {
        // A concurrent replica may have created it between the list and the create.
        if (error?.isAlreadyExists) {
          try {
            const fresh = (await this.listSlashCommands()).find((item) => item.command === spec.command);
            if (fresh) {
              await this.updateSlashCommand(fresh.commandId, spec);
              result.updated += 1;
              return;
            }
          } catch {
            // Fall through to a failure.
          }
        }
        result.failed += 1;
        result.failedNames.push(spec.command);
        this.log.warn('could not register a slash command', {
          command: spec.command,
          error: String(error?.message ?? error),
        });
      }
    };

    const remove = async (item) => {
      if (wanted.has(item.command)) return;
      try {
        await retryWhileWriteInProgress(() => this.deleteSlashCommand(item.commandId));
        result.deleted += 1;
      } catch (error) {
        // Already gone is the goal, not a failure.
        if (!error?.isNotFound) {
          result.failed += 1;
          result.failedNames.push(item.command);
          this.log.debug('could not remove a stale slash command', {
            command: item.command,
            error: String(error?.message ?? error),
          });
        }
      }
    };

    /**
     * Put one command on top of the panel: delete it if it exists, then create it. A delete that fails
     * leaves the command where it was; it is updated in place so at least its content is current.
     */
    const lift = async (spec) => {
      const current: any = byName.get(spec.command);
      if (current) {
        try {
          await retryWhileWriteInProgress(() => this.deleteSlashCommand(current.commandId));
        } catch (error) {
          if (!error?.isNotFound) {
            this.log.warn('could not move a slash command into place; updating it where it is', {
              command: spec.command,
              error: String(error?.message ?? error),
            });
            await converge(spec);
            return;
          }
        }
        byName.delete(spec.command);
      }
      try {
        await write(spec, (body) => this.createSlashCommand(body));
        if (current) result.reordered += 1;
        else result.created += 1;
      } catch (error) {
        result.failed += 1;
        result.failedNames.push(spec.command);
        this.log.warn('could not register a slash command', {
          command: spec.command,
          error: String(error?.message ?? error),
        });
      }
    };

    // The tail that is already in order is converged in place. Serialized (see SYNC_CONCURRENCY).
    await inBatches(specs.slice(keepFrom), SYNC_CONCURRENCY, converge);
    // The head is created bottom-up, **one at a time and in this order**: creation time is the order.
    for (let index = keepFrom - 1; index >= 0; index -= 1) await lift(specs[index]);
    await inBatches(existing, SYNC_CONCURRENCY, remove);
    await this.syncBotCustomMenu?.().catch(() => {});

    return result;
  },
  /**
   * Toggle Feishu IM v2 "即时提醒" (time-sensitive feed card pin) on a group or bot P2P chat.
   *
   * Surfaces the chat at the top of the recipient's message list with the "即时提醒" badge when a
   * long-running turn finishes or pauses for human approval/question, and clears it once the user
   * responds or enters the chat.
   *
   * @param {string} chatId
   * @param {string[]} userIds Open IDs (`ou_...`) to notify or clear.
   * @param {boolean} timeSensitive
   * @param {{chatType?: string}} [options]
   */
  async setChatTimeSensitive(this: any, chatId, userIds, timeSensitive, { chatType }: any = {}) {
    const validIds = (Array.isArray(userIds) ? userIds : [])
      .filter((id) => typeof id === 'string' && id.startsWith('ou_'))
      .slice(0, 50);
    if (validIds.length === 0) return {};
    const isP2p = chatType === 'p2p' || !chatId;
    const path = isP2p
      ? '/open-apis/im/v2/feed_cards/bot_time_sentive?user_id_type=open_id'
      : `/open-apis/im/v2/feed_cards/${encodeURIComponent(chatId)}?user_id_type=open_id`;
    const json = await this.request('PATCH', path, {
      time_sensitive: Boolean(timeSensitive),
      user_ids: validIds,
    });
    return json?.data ?? {};
  },
  /**
   * Query the tenant scopes currently granted to this bot (`GET /open-apis/application/v6/scopes`).
   *
   * Requires `application:application:self_manage` (granted automatically during scan-to-bind).
   *
   * @returns {Promise<string[]>} List of granted tenant scope names (`grant_status === 1`).
   */
  async listGrantedScopes(this: any) {
    const json = await this.request('GET', '/open-apis/application/v6/scopes');
    const scopes = json?.data?.scopes ?? [];
    const granted: any[] = [];
    for (const item of scopes) {
      if (
        item?.grant_status === 1 &&
        item?.scope_type === 'tenant' &&
        typeof item?.scope_name === 'string' &&
        item.scope_name
      ) {
        granted.push(item.scope_name);
      }
    }
    return granted;
  },
  /**
   * Automatically configure and publish the Feishu Bot Custom Menu (`bot_menus`) for P2P chats
   * via `PATCH /open-apis/application/v7/applications/:app_id/ability` +
   * `POST /open-apis/application/v7/applications/:app_id/publish`.
   *
   * Requires `application:application:patch`. Degrades gracefully when the scope has not yet been
   * granted or when the app was not created via Developer Console.
   *
   * @param {{ force?: boolean, nodes?: any[] }} [options]
   * @returns {Promise<{ ok: boolean, published?: boolean, version?: string, skipped?: string, error?: string }>}
   */
  async syncBotCustomMenu(this: any, { force = false, nodes = BOT_CUSTOM_MENU_NODES }: any = {}) {
    const creds = typeof this.credentials === 'function' ? this.credentials() : undefined;
    const appId = typeof creds?.appId === 'string' ? creds.appId.trim() : '';
    if (!appId) return { ok: false, skipped: 'no_app_id' };
    if (!force && syncedBotMenuApps.has(appId)) {
      return { ok: true, skipped: 'already_synced' };
    }
    try {
      await this.request('PATCH', `/open-apis/application/v7/applications/${encodeURIComponent(appId)}/ability`, {
        bot: {
          enable: true,
          bot_menu_enable: true,
          bot_menu_display_strategy: 2,
          bot_menus: nodes,
        },
      });
    } catch (error: any) {
      const msg = String(error?.message ?? error);
      this.log?.debug?.('bot custom menu ability patch skipped', { appId, error: msg });
      return { ok: false, error: msg };
    }

    syncedBotMenuApps.add(appId);
    try {
      let nextVersion: string | undefined;
      try {
        const verRes = await this.request(
          'GET',
          `/open-apis/application/v6/applications/${encodeURIComponent(appId)}/app_versions?lang=zh_cn`,
        );
        const latestVer = String(verRes?.data?.items?.[0]?.version ?? '').trim();
        const parts = latestVer.split('.').map((n) => Number.parseInt(n, 10));
        if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
          nextVersion = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
        }
      } catch {
        // Let Feishu auto-assign or use existing draft version
      }
      const pubRes = await this.request(
        'POST',
        `/open-apis/application/v7/applications/${encodeURIComponent(appId)}/publish`,
        {
          mobile_default_ability: 'bot',
          pc_default_ability: 'bot',
          remark: '自动配置机器人单聊自定义菜单',
          changelog: '同步机器人单聊自定义菜单（控制台、新对话、工作区与会话、引擎与模型、常用工具）',
          ...(nextVersion ? { version: nextVersion } : {}),
        },
      );
      const publishedVer = pubRes?.data?.version ?? nextVersion;
      this.log?.info?.('feishu bot custom menu configured and published', { appId, version: publishedVer });
      return { ok: true, published: true, version: publishedVer };
    } catch (pubErr: any) {
      const msg = String(pubErr?.message ?? pubErr);
      this.log?.debug?.('bot custom menu saved in draft (auto-publish skipped)', { appId, error: msg });
      return { ok: true, published: false, error: msg };
    }
  },
};
