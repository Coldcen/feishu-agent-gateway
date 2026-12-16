/**
 * Durable channel state: which DSH session a Feishu chat is bound to.
 *
 * Everything else the channel needs is either ephemeral (a card being streamed, a pending
 * click) or already durable in the Harness itself (the session log). The one fact that must
 * survive a Host restart is the chat -> session binding: without it, the next Feishu message
 * would silently start a brand-new conversation and the user would lose their history.
 *
 * Deliberately a plain JSON file rather than `ctx.storageDomain`: domains require zod record
 * schemas, and this package must install with zero resolvable dependencies. The file lives
 * under the Harness home so it is outside the plugin package and survives plugin upgrades.
 *
 * @module src/shared/store
 */

import { readFile, rename } from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { writeAtomically, instanceToken as randomToken } from './atomic-write.js';
import { engineOfSession, sessionEngineMatches } from '../engines/catalog.js';
import { ENGINES, GROUP_REPLY_MODES } from './schema.js';


/**
 * The state file's schema version.
 *
 * **Bumping this is not free.** The loader used to answer any mismatch with `emptyState()`, which is
 * not a migration but data loss: every chat binding, group owner, archived id and mode would be gone
 * after an upgrade. `upgradeState` below is therefore the only thing allowed to decide what an older
 * file means, and every bump must add a branch for the version it leaves behind.
 *
 * v1 → v2: adds `groups` (Feishu group metadata for a session-owned chat) and `admins` (the
 * `/member` override). Nothing existing moves.
 */
const STATE_VERSION = 2;

const ENGINES_SET = new Set<any>(ENGINES);

function normalizeWsKey(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, '') : trimmed;
}

function parseEngineSessionKey(key) {
  if (ENGINES_SET.has(key)) return key;
  if (typeof key === 'string' && key.startsWith('ws:')) {
    for (const eng of ENGINES) {
      if (key.endsWith(`:${eng}`) && key.length > 4 + eng.length) return eng;
    }
  }
  return undefined;
}
const UPGRADABLE_VERSION = 1;

const FILE_NAME = 'state.json';

/**
 * Resolve an explicit DSH profile directory when requested by environment variables.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {string|undefined} An absolute profile directory.
 */
function resolveProfileDir(env) {
  const explicit = env.DSH_PROFILE_DIR?.trim() || env.DSH_HOME?.trim();
  if (explicit) return explicit;

  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const named = env.DSH_PROFILE?.trim();
  if (named) return join(home, '.dsh', 'profiles', named);

  return undefined;
}

/**
 * Resolve the state directory.
 *
 * The Host process exports `DSH_HOME` (and `DSH_PROFILE_DIR` when profile-launched), so the
 * plugin shares the Harness's own state root. Without either variable — a bare `dsh` boot —
 * fall back to a temp directory rather than guessing at a home layout; state is then
 * per-boot, which the caller reports.
 *
 * @returns {{ dir: string, ephemeral: boolean }}
 */
export function resolveStateDir(env = process.env) {
  const explicit =
    env.FEISHU_CHANNEL_DIR?.trim() ||
    env.FEISHU_STATE_DIR?.trim() ||
    env.FEISHU_GATEWAY_STATE_DIR?.trim();
  if (explicit) return { dir: explicit, ephemeral: false };

  // Explicit DSH environment variables passed by a Host runner or tests
  if (env.DSH_PROFILE_DIR?.trim() || env.DSH_PROFILE?.trim() || env.DSH_HOME?.trim()) {
    const profileDir = resolveProfileDir(env);
    if (profileDir) return { dir: join(profileDir, 'feishu-channel'), ephemeral: false };
  }

  // Standalone user-level directory (~/.feishu-channel)
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  if (home) {
    return { dir: join(home, '.feishu-channel'), ephemeral: false };
  }

  return { dir: join(tmpdir(), `dsh-feishu-channel-${process.getuid?.() ?? 'user'}`), ephemeral: true };
}

/**
 * Resolve and initialize the cross-platform (`macOS` / `Windows` / `Linux`) default workspace directory.
 * Ensures that even if a user has not explicitly selected a project folder yet, any new chat or `/new`
 * command runs in a dedicated, clean workspace folder rather than the user's OS home root or the
 * gateway's own installation directory.
 *
 * @param {object} [options]
 * @param {string} [options.configured]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {string}
 */
export function resolveDefaultWorkspacePath({ configured, env = process.env }: any = {}) {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const normalizedHome = resolve(home);
  let target = typeof configured === 'string' ? configured.trim() : '';
  if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) {
    target = join(home, target.slice(1));
  }
  if (target && isAbsolute(target) && resolve(target) !== normalizedHome) {
    try {
      mkdirSync(target, { recursive: true });
      return target;
    } catch {
      if (existsSync(target)) return target;
    }
  }
  const legacyDesktopDefault = join(home, 'Desktop', 'default_session');
  if (existsSync(legacyDesktopDefault)) {
    return legacyDesktopDefault;
  }
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh');
  const fallbackDefault = join(dshHome, 'workspaces', 'default');
  try {
    mkdirSync(fallbackDefault, { recursive: true });
    return fallbackDefault;
  } catch {
    return home;
  }
}

/**
 * A validated snapshot of the persisted state.
 *
 * @typedef {object} ChannelState
 * @property {number} version
 * @property {Record<string, { sessionId: string, createdAt: number, updatedAt: number, title?: string, workspaceId?: string, ownerId?: string, resumeExisting?: boolean }>} chats
 * @property {Record<string, string>} owners Who may run destructive commands, per chat. Stored
 *   beside the bindings rather than inside them: a group's first message claims ownership before
 *   any binding exists.
 * @property {Record<string, 'mention'|'all'>} replyModes A group's **own** answer to the reply switch,
 *   written by `/reply`. Keyed by chat id because that is the scope of the choice, and **absent means
 *   "follow the configured default"** — not a third mode. A group that never spoke for itself therefore
 *   moves with the deployment, which is what makes `groupReplyMode` a default rather than a snapshot.
 * @property {Record<string, GroupRecord>} groups Metadata about chats this channel manages as
 *   **session groups**. The binding itself still lives in `chats` — one fact, one place — and this
 *   table only carries what a binding cannot express (the group's last known name, when the bot was
 *   added, when the group went away).
 * @property {string[]} archived Sessions the reader archived; their groups refuse new turns.
 * @property {Record<string, string>} presets The agent preset each chat chose with `/preset`.
 * @property {string[]} [hiddenSkills] The `/skills hide` patterns. Absent means "follow the configured
 *   default"; an array — including an empty one — is a decision.
 * @property {string[]} [admins] The `/member` override. `undefined` means "follow the
 *   configured `defaultMembers`"; an array — including an empty one — is a decision, exactly like
 *   `hiddenSkills`. **Install-wide**, which is why the group-scoped command never writes it.
 * @property {Record<string, string[]>} [tempAdmins] Per-chat administrators granted from
 *   inside a conversation group (`/add-admin`). Keyed by chat id because that is the scope of the
 *   grant — one session group is one conversation, and a temporary administrator promoted in one
 *   group has no business driving another. Absent means "no chat ever granted one"; an entry that
 *   empties is deleted rather than stored as `[]`, so the file says only what is true. Unlike
 *   `admins` this never touches the configured `defaultMembers`: the global list stays the
 *   WebUI's, which is the whole point of the split.
 * @property {string} [groupTagId] The tenant tag (`im/v2/tags`) this channel puts on its
 *   session groups. Stored because it is the **only** handle on a tag that already exists: Feishu's
 *   create API refuses a duplicate name and its read API is by id, so nothing can look the tag up
 *   again. Absent means "never resolved", not "no tag".
 * @property {Record<string, string>} [tagIdsByName] Tenant tag ids keyed by tag name (`DeepSeek Harness`,
 *   `Cursor`, model names such as `gemini-4-argon`).
 * @property {Record<string, string[]>} [chatTags] Bound tenant tag ids keyed by chat id (groups and P2P).
 * @property {Record<string, string[]>} [standingApprovals] Per-session tool names approved with
 *   「本会话不再询问」, preserved across hot-reloads and gateway restarts.
 * @property {Record<string, EngineId>} [engines] Per-chat backend engine choice (`/engine`).
 * @property {Record<string, Record<string, string>>} [engineSessions] Per-chat engine -> sessionId map
 *   so hot-swapping engines inside a session group preserves both engines' conversation histories.
 * @property {Record<string, string>} [workspaces] Per-chat active workspace ID, preserved even when
 *   a chat's last session is archived/unbound.
 *
 * @typedef {object} GroupRecord
 * @property {number} [pendingBindAt] The bot was added to this chat and no session is bound yet:
 *   the group is `unbound` and owes the reader a bind ceremony.
 * @property {number} [detachedAt] The group went away (disbanded, or the bot was removed). A
 *   **positive fact**, which is why it is stored: nothing in the Harness records it.
 * @property {string} [detachedSession] The session this group was bound to when it went away. The
 *   binding itself is released, so without this the session could not be told "you had a group once,
 *   and its `uuid` is spent" — which is what makes a rehome create a *new* group instead of asking
 *   Feishu for the one that no longer exists.
 * @property {string} [detachedReason] `removed` / `disbanded` / `unknown`, for the audit trail.
 * @property {number} [orphanSince] When this channel first found the group with **no human member
 *   left in it**, and nobody has been back since. The observation, not the decision: the orphan sweep
 *   is what turns it into one, and only after the grace period has passed. Cleared the moment a person
 *   is seen in the group again, so an accidental leave-and-return never reaches the decision at all.
 *
 *   Durable rather than in memory because the grace period is measured in hours and a reload must not
 *   restart the clock — otherwise a deployment that reloads more often than the grace period would
 *   never reap anything, and the sweep would look broken while behaving exactly as written.
 * @property {string} [workspaceId] Display only; the session's own cwd is the authority.
 * @property {string} [sessionId] The session this group mirrors, **remembered past the binding**.
 *
 *   The binding in `chats` is the live fact and the only thing routing uses, but it is also the thing
 *   a retirement deletes — and every group-side sweep found its session through it. So the moment a
 *   session was archived the group became invisible: `reconcileArchives` could not see that its
 *   session was gone, and the group kept a name that said it was live. This is the association kept
 *   for exactly that window, written at bind time and never cleared by an unbind.
 * @property {string} [groupName] The group's last known Feishu name. User rename events refresh it;
 *   session and archive lifecycle code never derives or writes it.
 * @property {string} [tagId] The workspace tag bound to the group (`im/v2/tags`).
 * @property {string[]} [tagIds] All tenant tags bound to the group (product tag + model tag).
 * @property {number} [boundAt]
 * @property {string} [boundBy] The open_id that completed the bind. Audit, and the reason a group
 *   that was bound by hand can be told apart from one this channel created.
 * @property {boolean} [createdByBot] Whether this channel created the group (the bot is its owner),
 *   as opposed to a shared group someone added the bot to. Decides whether `/q` may disband it. Absent
 *   on records written before it existed. Only provisioning confirms that this gateway created it.
 * @property {number} [headerSentAt] When the group's pinned header card was posted. Absent means the
 *   group has never spoken — it was created, someone was added, and nothing was ever said in it, which
 *   is a group that may not even surface in a member's chat list.
 * @property {number} [archivedAt]
 * @property {number} [updatedAt] Stamped by every `markGroup`.
 * @property {string} [avatarProjectKey] Opaque tenant-and-workspace identity for the fixed project
 *   avatar. It changes only when the group is explicitly associated with another project.
 * @property {string} [avatarImageKey] Uploaded Feishu avatar key. Persisted before applying the
 *   avatar so a transient chat-update failure can retry without another paid image generation.
 * @property {string} [avatarPromptVersion] Visual-system version used to generate the image.
 * @property {number} [avatarGeneratedAt] When the reusable project image was generated.
 * @property {number} [avatarAppliedAt] When this group last accepted that project image.
 * @property {'chat'|'thread'} [groupMessageType] The group's message form, as last observed. Kept
 *   because a `thread` group behaves differently for replies, and because it is the first thing to
 *   check when a card lands somewhere unexpected.
 * @property {'only_owner'|'all_members'} [editPermission] Who may edit the group, as last observed.
 */

/** @returns {ChannelState} */
export function emptyState() {
  return { version: STATE_VERSION, chats: {}, owners: {}, archived: [], presets: {}, groups: {}, replyModes: {} };
}

/**
 * Read an older state file forward, or refuse it explicitly.
 *
 * Returning `undefined` is the **only** path to `emptyState()`, and it is reserved for a version this
 * build genuinely cannot interpret. A recognised older version is upgraded in place: the fields it
 * has are kept, the fields this version added start empty.
 *
 * @param {unknown} raw
 * @param {(message: string, meta?: object) => void} warn
 * @returns {Record<string, any>|undefined} `undefined` when the file must not be trusted.
 */
function upgradeState(raw, warn) {
  if (!raw || typeof raw !== 'object') return undefined;
  const version = Number(/** @type {{ version?: unknown }} */ (raw).version);
  if (version === STATE_VERSION) return /** @type {Record<string, any>} */ (raw);
  if (version === UPGRADABLE_VERSION) {
    // **An existing group table is kept, not replaced.** This branch used to initialize `groups` to `{}`,
    // which is right for a file written before the table existed and data loss for one that already had
    // it: every managed group became "unmanaged", so archive and binding lifecycle state stopped
    // converging. `normalizeState` runs the table through
    // `normalizeGroups`, which drops whatever this build does not understand, so an absent or malformed
    // table still lands on `{}` without having to be forced here.
    return {
      .../** @type {Record<string, any>} */ (raw),
      version: STATE_VERSION,
      // `admins` stays absent on purpose: absent means "follow the configured default", and an empty
      // array would mean "nobody".
    };
  }
  warn('state file has an unsupported version; starting from empty state', { version });
  return undefined;
}

/** How many hide rules are kept: a list, not a corpus — anyone past this is doing something else. */
const MAX_HIDDEN_SKILLS = 64;

/** How many admin ids `/member` may keep. A list, not a corpus: past this, someone is doing something else. */
const MAX_ADMINS = 64;

/** How many temporary admins one chat may hold. Group-sized, not tenant-sized. */
const MAX_TEMP_ADMINS = 32;

/**
 * Keep only the per-chat temporary-administrator lists this build understands.
 *
 * The table is written by a live channel and read by the next boot, so every layer is validated: an
 * empty list is dropped rather than stored (`{}` and "this chat never had one" are the same fact), and
 * a key that is not a chat id costs a row, never a crash on the startup path.
 *
 * @param {unknown} raw
 * @returns {Record<string, string[]>}
 */
function normalizeTempAdmins(raw) {
  const out: Record<string, any> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [chatId, list] of Object.entries((raw) as Record<string, any>)) {
    const ids = Array.isArray(list)
      ? [
          ...new Set<any>(
            list
              .filter((id) => typeof id === 'string' && id.trim())
              .map((id) => id.trim()),
          ),
        ].slice(0, MAX_TEMP_ADMINS)
      : [];
    if (chatId && ids.length > 0) out[chatId] = ids;
  }
  return out;
}

/**
 * Coerce whatever is on disk into a usable state, dropping anything unrecognizable rather
 * than failing to start: a corrupt sidecar must never take the channel down.
 *
 * @param {unknown} raw
 * @param {(message: string, meta?: object) => void} warn
 * @returns {ChannelState}
 */
export function normalizeState(raw, warn) {
  const upgraded = upgradeState(raw, warn);
  if (!upgraded) return emptyState();
  const chats = /** @type {{ chats?: unknown }} */ (upgraded).chats;
  if (!chats || typeof chats !== 'object') return emptyState();

  const cleaned: Record<string, any> = {};
  for (const [chatId, value] of Object.entries((chats) as Record<string, any>)) {
    if (!value || typeof value !== 'object') continue;
    const entry: any = /** @type {Record<string, unknown>} */ (value);
    const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : '';
    if (!chatId || !sessionId) continue;
    cleaned[chatId] = {
      sessionId,
      createdAt: Number(entry.createdAt) || Date.now(),
      updatedAt: Number(entry.updatedAt) || Date.now(),
      ...(typeof entry.title === 'string' && entry.title ? { title: entry.title } : {}),
      ...(typeof entry.workspaceId === 'string' && entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
      ...(typeof entry.ownerId === 'string' && entry.ownerId ? { ownerId: entry.ownerId } : {}),
      ...(entry.resumeExisting === true ? { resumeExisting: true } : {}),
    };
  }
  /** Owner ids are keyed by the chat, which is also how they are written (`message.chatId`). */
  const owners: Record<string, any> = {};
  if (upgraded.owners && typeof upgraded.owners === 'object') {
    for (const [chatId, ownerId] of Object.entries((upgraded.owners) as Record<string, any>)) {
      if (chatId && typeof ownerId === 'string' && ownerId) owners[chatId] = ownerId;
    }
  }
  // **Keys from the removed conversation-scope feature are folded back onto their chat.**
  //
  // A chat used to be splittable into several conversations — `oc_x:u:<openId>` per person,
  // `oc_x:<threadId>` per topic — and the binding was stored under that full key. A conversation key is
  // now the chat id and nothing else, so those rows would be unreachable: the next message in `oc_x`
  // would find no binding and start a *second* conversation beside the one the reader already had. One
  // chat is one conversation now, so the honest thing is to keep the most recently used of them and let
  // the others go — the sessions themselves are untouched and stay reachable through `/workspace`.
  //
  // Idempotent, and it never invents a binding: a plain key that already exists wins unless a suffixed
  // one is newer, because the plain key is what the current code writes.
  for (const [key, entry] of Object.entries((cleaned) as Record<string, any>)) {
    const chatId = key.split(':')[0];
    if (chatId === key) continue;
    // A topic conversation (`oc_x:t:<threadId>`) is a live key again: each topic is its own session.
    if (key.startsWith(`${chatId}:t:`)) continue;
    const existing = cleaned[chatId];
    if (!existing || Number(entry.updatedAt) > Number(existing.updatedAt)) cleaned[chatId] = entry;
    delete cleaned[key];
  }
  const archived = Array.isArray(upgraded.archived)
    ? [...new Set<any>(upgraded.archived.filter((id) => typeof id === 'string' && id))]
    : [];
  // The Agent preset a chat chose for its **next** conversation (「模式」: 标准 / PTC / 极简 / 创造).
  // Not validated against a fixed list: presets are declared by the deployment's own profile, so the
  // authoritative check is the registry at switch time, not a constant here.
  const presets: Record<string, any> = {};
  if (upgraded.presets && typeof upgraded.presets === 'object') {
    for (const [chatId, preset] of Object.entries((upgraded.presets) as Record<string, any>)) {
      if (!chatId || typeof preset !== 'string' || !preset) continue;
      presets[chatId] = preset.slice(0, 80);
    }
  }
  const groups = normalizeGroups(upgraded.groups);
  // The per-group reply switch. Validated against the vocabulary rather than trusted: a value this build
  // cannot interpret must cost the group its override (it falls back to the configured default), never
  // turn into a mode the gate would have to guess at.
  const replyModes = normalizeReplyModes(upgraded.replyModes);
  // A group's own answer to 「群聊上下文」; absent follows `groupContext`.
  const contextReads = normalizeContextReads(upgraded.contextReads);
  // **A whitelist that forgets a field makes that field's writer a liar.** `/skills hide` wrote this,
  // the reload dropped it, and the next publish put the whole pack back into the `/` panel — with the
  // trail saying `hidden: 0`, which is how it was found. Absent stays absent (the settings value
  // decides); `[]` is a decision and survives as `[]`. `admins` is the same contract: `/member` is a
  // decision, an untouched install follows `defaultMembers`.
  const hiddenSkills = Array.isArray(upgraded.hiddenSkills)
    ? [...new Set<any>(upgraded.hiddenSkills.filter((pattern) => typeof pattern === 'string' && pattern.trim()).map((pattern) => pattern.trim()))].slice(
        0,
        MAX_HIDDEN_SKILLS,
      )
    : undefined;
  const admins = Array.isArray(upgraded.admins)
    ? [...new Set<any>(upgraded.admins.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
    : undefined;
  // **Per-chat, and never folded into `admins`.** A temporary administrator is a grant that was made
  // inside one group; keeping it beside the installation-wide list would make it survive the group it
  // was made in and drive every other one.
  const tempAdmins = normalizeTempAdmins(upgraded.tempAdmins);
  // **The id of the one tenant tag this channel puts on its session groups.** It has to survive a reload
  // more than anything else here: Feishu cannot be asked which tag has a given name (the create API
  // refuses a duplicate and the read API wants an id), so losing this string means the tag can never be
  // found again — only a group that already carries it could give the id back.
  const groupTagId = typeof upgraded.groupTagId === 'string' && upgraded.groupTagId.trim()
    ? upgraded.groupTagId.trim().slice(0, 64)
    : undefined;
  const engines: Record<string, any> = {};
  if (upgraded.engines && typeof upgraded.engines === 'object' && !Array.isArray(upgraded.engines)) {
    for (const [chatId, eng] of Object.entries((upgraded.engines) as Record<string, any>)) {
      if (chatId && typeof eng === 'string' && ENGINES.includes(eng)) {
        engines[chatId] = /** @type {'dsh'|'cursor'|'claude'} */ (eng);
      }
    }
  }
  const engineSessions: Record<string, any> = {};
  if (
    upgraded.engineSessions &&
    typeof upgraded.engineSessions === 'object' &&
    !Array.isArray(upgraded.engineSessions)
  ) {
    for (const [chatId, map] of Object.entries((upgraded.engineSessions) as Record<string, any>)) {
      if (!chatId || !map || typeof map !== 'object' || Array.isArray(map)) continue;
      const row: Record<string, any> = {};
      for (const [key, sid] of Object.entries((map) as Record<string, any>)) {
        const eng = parseEngineSessionKey(key);
        if (eng && typeof sid === 'string' && sid.trim()) {
          const cleanSid = sid.trim();
          if (sessionEngineMatches(eng, cleanSid)) {
            row[key] = cleanSid;
          }
        }
      }
      if (Object.keys(row).length > 0) engineSessions[chatId] = row;
    }
  }
  const workspaces: Record<string, any> = {};
  if (
    upgraded.workspaces &&
    typeof upgraded.workspaces === 'object' &&
    !Array.isArray(upgraded.workspaces)
  ) {
    for (const [chatId, wsId] of Object.entries((upgraded.workspaces) as Record<string, any>)) {
      if (chatId && typeof wsId === 'string' && wsId.trim()) {
        workspaces[chatId] = wsId.trim().slice(0, 240);
      }
    }
  }

  const tagIdsByName: Record<string, any> = {};
  if (
    upgraded.tagIdsByName &&
    typeof upgraded.tagIdsByName === 'object' &&
    !Array.isArray(upgraded.tagIdsByName)
  ) {
    for (const [tagName, tid] of Object.entries((upgraded.tagIdsByName) as Record<string, any>)) {
      if (tagName && typeof tid === 'string' && tid.trim()) {
        tagIdsByName[tagName.slice(0, 64)] = tid.trim().slice(0, 64);
      }
    }
  }
  const chatTags: Record<string, any> = {};
  if (upgraded.chatTags && typeof upgraded.chatTags === 'object' && !Array.isArray(upgraded.chatTags)) {
    for (const [chatId, list] of Object.entries((upgraded.chatTags) as Record<string, any>)) {
      if (!chatId || !Array.isArray(list)) continue;
      const ids = [...new Set<any>(list.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim().slice(0, 64)))].slice(0, 40);
      if (ids.length > 0) chatTags[chatId] = ids;
    }
  }
  const standingApprovals: Record<string, any> = {};
  if (
    upgraded.standingApprovals &&
    typeof upgraded.standingApprovals === 'object' &&
    !Array.isArray(upgraded.standingApprovals)
  ) {
    for (const [sid, list] of Object.entries((upgraded.standingApprovals) as Record<string, any>)) {
      if (!sid || !Array.isArray(list)) continue;
      const tools = [
        ...new Set<any>(
          list
            .filter((t) => typeof t === 'string' && t.trim())
            .map((t) => t.trim().slice(0, 64)),
        ),
      ].slice(0, 64);
      if (tools.length > 0) standingApprovals[sid.slice(0, 120)] = tools;
    }
  }

  return {
    version: STATE_VERSION,
    chats: cleaned,
    owners,
    archived,
    presets,
    groups,
    replyModes,
    ...(Object.keys(contextReads).length > 0 ? { contextReads } : {}),
    ...(hiddenSkills ? { hiddenSkills } : {}),
    ...(admins ? { admins } : {}),
    ...(Object.keys(tempAdmins).length > 0 ? { tempAdmins } : {}),
    ...(groupTagId ? { groupTagId } : {}),
    ...(Object.keys(tagIdsByName).length > 0 ? { tagIdsByName } : {}),
    ...(Object.keys(chatTags).length > 0 ? { chatTags } : {}),
    ...(Object.keys(standingApprovals).length > 0 ? { standingApprovals } : {}),
    ...(Object.keys(engines).length > 0 ? { engines } : {}),
    ...(Object.keys(engineSessions).length > 0 ? { engineSessions } : {}),
    ...(Object.keys(workspaces).length > 0 ? { workspaces } : {}),
  };
}

/** The values {@link GroupRecord} allows; a stored value outside them is dropped, not carried. */
const GROUP_MESSAGE_TYPES = /** @type {const} */ (['chat', 'thread']);
const EDIT_PERMISSIONS = /** @type {const} */ (['only_owner', 'all_members']);

/**
 * Keep only the group records this build understands.
 *
 * Every field is optional and every one is validated, because this table is written by a live channel
 * and read by the next boot: a hand-edited or half-written record must cost a label, never a crash on
 * the startup path.
 *
 * @param {unknown} raw
 * @returns {Record<string, import('./store.js').GroupRecord>}
 */
function normalizeGroups(raw) {
  const groups: Record<string, any> = {};
  if (!raw || typeof raw !== 'object') return groups;
  /** A string field, trimmed, dropped when empty and capped so one bad write cannot bloat the file. */
  const text = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);
  /** Preserve user-managed group names exactly as Feishu reported them. */
  const literal = (value, max) => (typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined);
  const at = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : undefined);
  const oneOf = (values, value) => values.find((allowed) => allowed === value);
  for (const [chatId, value] of Object.entries((raw) as Record<string, any>)) {
    if (!chatId || !value || typeof value !== 'object') continue;
    const entry: any = /** @type {Record<string, unknown>} */ (value);
    const record = {
      ...(at(entry.pendingBindAt) ? { pendingBindAt: at(entry.pendingBindAt) } : {}),
      ...(at(entry.detachedAt) ? { detachedAt: at(entry.detachedAt) } : {}),
      ...(text(entry.detachedSession, 80) ? { detachedSession: text(entry.detachedSession, 80) } : {}),
      ...(text(entry.detachedReason, 32) ? { detachedReason: text(entry.detachedReason, 32) } : {}),
      ...(text(entry.workspaceId, 120) ? { workspaceId: text(entry.workspaceId, 120) } : {}),
      ...(text(entry.sessionId, 80) ? { sessionId: text(entry.sessionId, 80) } : {}),
      ...(literal(entry.groupName, 120) !== undefined ? { groupName: literal(entry.groupName, 120) } : {}),
      ...(text(entry.tagId, 64) ? { tagId: text(entry.tagId, 64) } : {}),
      ...(Array.isArray(entry.tagIds)
        ? {
            tagIds: [...new Set<any>(entry.tagIds.filter((id) => text(id, 64)))].slice(0, 40).map((id) => text(id, 64)),
          }
        : {}),
      ...(at(entry.boundAt) ? { boundAt: at(entry.boundAt) } : {}),
      ...(text(entry.boundBy, 64) ? { boundBy: text(entry.boundBy, 64) } : {}),
      ...(typeof entry.createdByBot === 'boolean' ? { createdByBot: entry.createdByBot } : {}),
      ...(at(entry.headerSentAt) ? { headerSentAt: at(entry.headerSentAt) } : {}),
      ...(at(entry.archivedAt) ? { archivedAt: at(entry.archivedAt) } : {}),
      ...(at(entry.updatedAt) ? { updatedAt: at(entry.updatedAt) } : {}),
      ...(at(entry.orphanSince) ? { orphanSince: at(entry.orphanSince) } : {}),
      ...(oneOf(GROUP_MESSAGE_TYPES, entry.groupMessageType) ? { groupMessageType: oneOf(GROUP_MESSAGE_TYPES, entry.groupMessageType) } : {}),
      ...(oneOf(EDIT_PERMISSIONS, entry.editPermission) ? { editPermission: oneOf(EDIT_PERMISSIONS, entry.editPermission) } : {}),
      ...(text(entry.avatarProjectKey, 64) ? { avatarProjectKey: text(entry.avatarProjectKey, 64) } : {}),
      ...(text(entry.avatarImageKey, 200) ? { avatarImageKey: text(entry.avatarImageKey, 200) } : {}),
      ...(text(entry.avatarPromptVersion, 32) ? { avatarPromptVersion: text(entry.avatarPromptVersion, 32) } : {}),
      ...(at(entry.avatarGeneratedAt) ? { avatarGeneratedAt: at(entry.avatarGeneratedAt) } : {}),
      ...(at(entry.avatarAppliedAt) ? { avatarAppliedAt: at(entry.avatarAppliedAt) } : {}),
    };
    if (Object.keys(record).length > 0) groups[chatId] = record;
  }
  return groups;
}

/**
 * Keep only the group reply overrides this build understands.
 *
 * `/reply` writes one row per chat, and nothing else does. A row whose chat id is empty or whose value is
 * not a mode this build knows is **dropped**, which is the safe direction: the chat then follows the
 * configured default rather than being silenced by a value nobody can render.
 *
 * @param {unknown} raw
 * @returns {Record<string, 'mention'|'all'>}
 */
function normalizeReplyModes(raw) {
  const modes: Record<string, any> = {};
  if (!raw || typeof raw !== 'object') return modes;
  for (const [chatId, mode] of Object.entries((raw) as Record<string, any>)) {
    if (!chatId || typeof mode !== 'string') continue;
    if (!GROUP_REPLY_MODES.includes(mode)) continue;
    modes[chatId] = /** @type {'mention'|'all'} */ (mode);
  }
  return modes;
}

/** Keep only `chatId → boolean` rows of the per-group context switch. */
function normalizeContextReads(raw) {
  const table: Record<string, boolean> = {};
  if (!raw || typeof raw !== 'object') return table;
  for (const [chatId, value] of Object.entries(raw as Record<string, any>)) {
    if (chatId && typeof value === 'boolean') table[chatId] = value;
  }
  return table;
}

/**
 * Which kind of chat this is, from facts that are already persisted.
 *
 * **Derived, never stored.** Storing a state would make it a second source of truth beside `chats`
 * and `archived`, and the two would drift the first time a write failed halfway — the failure mode
 * being a group whose state says `bound` while its binding is gone, which is exactly the case the
 * channel must notice rather than believe.
 *
 * The five answers, and what each one means for a handler:
 *
 *  - `p2p` — a direct chat. Unchanged behaviour; the control plane.
 *  - `bound` — a session group, working normally.
 *  - `archived` — a session group whose session was archived: read-only, and the group name carries
 *    the 「已归档」 marker.
 *  - `unbound` — the bot was added to a chat this channel does not manage (a hand-made group, or
 *    someone else's invitation). The bind ceremony is owed exactly once.
 *  - `foreign` — a group this channel neither manages nor was invited to. Ignore it: answering in
 *    every group the app happens to be in is how a bot becomes noise.
 *
 * @param {{ chatType?: string, chatId?: string, state: ChannelState }} input
 * @returns {'p2p'|'foreign'|'unbound'|'bound'|'archived'}
 */
export function groupStateOf({ chatType, chatId, state }: any) {
  if (chatType === 'p2p') return 'p2p';
  const record = chatId ? state?.groups?.[chatId] : undefined;
  const sessionId = chatId ? state?.chats?.[chatId]?.sessionId : undefined;
  if (sessionId) {
    // **Two ways to be archived, because two different things archive a session.** This channel's own
    // retirement set is what `/new` writes; the marker in the group record is what the reconciler writes
    // when the *Harness* registry set says the session is archived (the Web UI's archive button). Reading
    // only the first would leave a group whose name says 「已归档」 answering as if it were live.
    if (state.archived.includes(sessionId)) return 'archived';
    if (record?.archivedAt) return 'archived';
    return 'bound';
  }
  // **A topic-mode group is bound by its workspace, not by a session.** Each topic gets a session of its
  // own the first time it speaks, so the group itself only carries where they work.
  if (record?.groupMessageType === 'thread' && !record?.detachedAt && record?.boundAt && (record?.workspaceId || state?.workspaces?.[chatId])) {
    if (record?.archivedAt) return 'archived';
    return 'bound';
  }
  // `pendingBindAt` is cleared by the bind ceremony and by a removal; until then this is the one
  // group state that owes the reader something.
  if (record?.pendingBindAt && !record?.detachedAt) return 'unbound';
  // **A managed, non-detached group with no live binding is the shape a retirement leaves**, and it
  // must not read as `foreign`: that answer means "not this channel's business" and buys the reader
  // silence, while the group's own name says 「已归档」. Two ways to know it is archived without a
  // binding — the marker the sweep wrote, and the session the record remembers being in the retirement
  // set — and both are checked here. `detachedAt` still wins: a group this channel deliberately let go
  // is not ours, whatever marker it carries.
  if (!record?.detachedAt) {
    if (record?.archivedAt) return 'archived';
    if (record?.sessionId && state?.archived?.includes(record.sessionId)) return 'archived';
  }
  return 'foreign';
}

/**
 * The state file a previous version wrote, when this one is starting empty.
 *
 * Older releases fell back to `tmpdir()` when the Host exported no profile variables, and the fix
 * moved the file into the profile — which would silently strand a live binding in the temp directory.
 * The legacy path is derived, not searched for, so this reads exactly one known location.
 *
 * @returns {Promise<import('./store.js').ChannelState | undefined>}
 */
async function adoptLegacyState(target, log, legacyFile) {
  if (legacyFile === target) return undefined;
  try {
    const parsed: any = normalizeState(JSON.parse(await readFile(legacyFile, 'utf8')), () => {});
    const chats = Object.keys(parsed.chats).length;
    if (
      chats === 0 &&
      parsed.archived.length === 0 &&
      Object.keys(parsed.presets).length === 0 &&
      Object.keys(parsed.owners ?? {}).length === 0 &&
      Object.keys(parsed.replyModes ?? {}).length === 0 &&
      (parsed.hiddenSkills ?? []).length === 0
    ) {
      return undefined;
    }
    log.info('adopted the chat bindings an earlier version left in the temp directory', {
      from: legacyFile,
      to: target,
      chats,
    });
    return parsed;
  } catch {
    // No legacy file, or one that cannot be read — the normal case on a fresh install.
    return undefined;
  }
}

/**
 * Open the channel state.
 *
 * Reads once at startup and keeps the authoritative copy in memory; every mutation is
 * written through, serialized on a single chain so concurrent Feishu events cannot interleave
 * writes. Writes are atomic (temp file + rename) because a half-written state file would
 * otherwise lose every binding.
 *
 * @param {object} options
 * @param {{ warn: (message: string, meta?: object) => void, info: Function, debug: Function, error: Function }} options.log
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.legacyFile] Where an older build kept its state, for the one-time move.
 */
export async function openState({ log, env = process.env, legacyFile: legacyOverride }: any) {
  const { dir, ephemeral } = resolveStateDir(env);
  const hasIsolatedEnv = Boolean(
    env.DSH_PROFILE_DIR?.trim() ||
      env.DSH_PROFILE?.trim() ||
      env.DSH_HOME?.trim() ||
      env.FEISHU_CHANNEL_DIR?.trim() ||
      env.FEISHU_STATE_DIR?.trim(),
  );
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const legacyDesktopState = join(home, '.dsh', 'profiles', 'desktop', 'feishu-channel', FILE_NAME);
  const legacyTmpState = join(tmpdir(), `dsh-feishu-channel-${process.getuid?.() ?? 'user'}`, FILE_NAME);
  const legacyFile =
    legacyOverride ??
    (!hasIsolatedEnv && existsSync(legacyDesktopState) ? legacyDesktopState : legacyTmpState);
  const file = join(dir, FILE_NAME);
  let state: any = emptyState();
  let chain = Promise.resolve();
  let pendingAdoption = false;
  /**
   * Set by {@link dispose}: this instance is gone and must never write again.
   *
   * A reload re-applies this plugin **inside the same process**, so a successor holds its own snapshot
   * and its own file handle while this instance's teardown runs. The two survive each other only if
   * the *last* writer is the one still alive: a write that this instance starts after its successor
   * has read the file installs this instance's older snapshot — every chat binding, and every
   * `/skills hide` rule decided since, replaced by what this one remembered. Draining the chain (which
   * `dispose` does) is not enough, because a message handler already in flight can enqueue a *new*
   * write afterwards. The trail closes the same door (`diagnostics.js`); this is the store's half.
   */
  let closed = false;
  /**
   * The top-level fields this instance has changed, so a write speaks only for those.
   *
   * A reload re-applies this plugin **in the same process**, and two live writers of one whole-file
   * snapshot can only lose: whichever rename lands last installs its own memory, so a decision made
   * through the other instance — a `/skills hide` rule, a `/member add`, a resolved tag id — disappears
   * the next time this one touches *any* field. Tracking what this instance owns turns the file into a
   * merge of the writers instead of a race between them; `flush` is where that is applied.
   */
  const dirty = new Set<any>();
  /** Note that these fields now belong to this instance. */
  const mark = (...keys) => {
    for (const key of keys) dirty.add(key);
  };
  /** A per-open token, so two instances in one process never share a temp path. */
  const instanceToken = randomToken();

  if (ephemeral) {
    log.warn('neither DSH_PROFILE_DIR nor DSH_HOME is set; chat bindings will not survive a restart', { dir });
  }

  try {
    const text = await readFile(file, 'utf8');
    state = normalizeState(JSON.parse(text), log.warn);
    log.info('state loaded', { file, chats: Object.keys(state.chats).length });
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    // Nothing here. A channel that used to write to the temp fallback has its bindings there, and
    // the fix that moved the file to the profile would otherwise look like data loss to the one
    // person who has a conversation bound. Adopting it costs one read and happens exactly once.
    const adopted = await adoptLegacyState(file, log, legacyFile);
    if (adopted) {
      state = adopted;
      // Written immediately: until it is, the legacy file is still the only copy, and a crash before
      // the first message would leave the adoption to happen again rather than be done.
      pendingAdoption = true;
    }
    else if (code === 'ENOENT') log.info('no existing state; starting fresh', { file });
    else log.warn('state file is not valid JSON; starting fresh', { file });
  }

  /** Persist the fields this instance just changed, atomically, one writer at a time. */
  const persist = (...keys) => {
    mark(...keys);
    void flush();
  };

  /** Write the state through the serial chain, never concurrently. */
  const flush = () => {
    // **A disposed instance does not write.** Everything already queued still lands (the chain is
    // awaited by `dispose`), but anything a late handler enqueues after teardown is dropped rather
    // than renamed over the file its successor is now the owner of. Silently: the mutation already
    // happened in a memory nobody reads any more, and an error here would surface in message handling
    // for a decision that no longer has an owner.
    if (closed) return Promise.resolve();
    // The chain carries the **write**, never the failure: a rejected promise left in `chain` makes
    // every later `.then` skip its body, so one transient disk error (a full volume, a permission
    // that was fixed a second later) silently turned into "this channel never persists again" —
    // while the comment below promised the opposite. Swallowing the rejection back into the chain
    // is what makes the retry real.
    const write = chain.then(async () => {
      // **What this write speaks for**: the fields marked since the last one, captured now so a
      // mutation that arrives mid-write belongs to the next write instead of being cleared by this one.
      const mine = new Set<any>(dirty);
      // **Read the file back first.** Two live writers of one snapshot can only lose, and the loser is
      // whichever decision was made later: re-reading and re-applying only `mine` on top makes the file
      // the merge of what both instances decided. An unreadable or absent file is not a problem — then
      // this instance is the only copy there is, and its whole snapshot goes out.
      let onDisk;
      try {
        onDisk = normalizeState(JSON.parse(await readFile(file, 'utf8')), () => {});
      } catch {
        onDisk = undefined;
      }
      const merged = onDisk === undefined ? { ...state } : { ...onDisk };
      if (onDisk !== undefined) {
        for (const key of mine) {
          // `undefined` is how a mutation says "this fact no longer holds" (`/member del` on the last
          // admin); JSON drops the key, which is exactly what the disk should show.
          if (state[key] === undefined) delete merged[key];
          else merged[key] = state[key];
        }
      }
      // Per instance, not per process: a reload re-applies this plugin inside the same process, so
      // `${pid}.tmp` named one path for two live writers — one truncating the other's partial file
      // between `writeFile` and `rename` installs a truncated state that the next boot reads as a
      // first run.
      await writeAtomically(file, `${JSON.stringify(merged, null, 2)}\n`, instanceToken);
      for (const key of mine) dirty.delete(key);
    });
    chain = write.catch(() => {});
    return write.catch((error) => {
      // A failed sidecar write must not break message handling; the binding stays correct in
      // memory and is retried on the next change.
      log.error('failed to persist channel state', { file, error: String(error?.message ?? error) });
    });
  };

  // The adopted file is the only copy of everything in it, so this write speaks for all of it.
  if (pendingAdoption) {
    mark(...Object.keys(state));
    await flush();
    // Retire the legacy file once the profile holds its contents. Left in place, it is adopted again
    // whenever `state.json` goes missing or unreadable — a deliberate reset brings back bindings the
    // user has long since replaced.
    if (existsSync(file)) {
      await rename(legacyFile, `${legacyFile}.adopted`).catch((error) => {
        log.warn('could not retire the adopted legacy state file', {
          file: legacyFile,
          error: String(error?.message ?? error),
        });
      });
    }
  }

  /** In-memory client device profiles (`pc` vs `mobile`) keyed by user open_id and chat_id. */
  const clientProfilesByUser = new Map<any, any>();
  const clientProfilesByChat = new Map<any, any>();

  return {
    dir,
    file,
    ephemeral,
    /**
     * Remember the most recent client device profile (`pc` | `mobile`) for a sender and/or chat
     * in memory so `card.action.trigger` callbacks and streaming replies know which layout to render.
     *
     * @param {{ userId?: string, chatId?: string, profile?: { clientType: 'pc' | 'mobile', os?: string, userAgent?: string, source?: string, updatedAt?: number } }} [input]
     */
    setClientProfile({ userId, chatId, profile }: any = {}) {
      if (!profile || (profile.clientType !== 'pc' && profile.clientType !== 'mobile')) return;
      const entry = {
        clientType: profile.clientType,
        os: profile.os ?? 'unknown',
        ...(profile.userAgent ? { userAgent: profile.userAgent } : {}),
        source: profile.source ?? 'ua',
        updatedAt: profile.updatedAt ?? Date.now(),
      };
      if (typeof userId === 'string' && userId.trim()) {
        clientProfilesByUser.set(userId.trim(), entry);
      }
      if (typeof chatId === 'string' && chatId.trim()) {
        clientProfilesByChat.set(chatId.trim(), entry);
      }
    },
    /**
     * Look up the most recent client profile for a user or chat.
     *
     * @param {string} [userId]
     * @param {string} [chatId]
     */
    clientProfileFor(userId, chatId) {
      if (typeof userId === 'string' && userId.trim()) {
        const byUser = clientProfilesByUser.get(userId.trim());
        if (byUser) return byUser;
      }
      if (typeof chatId === 'string' && chatId.trim()) {
        const byChat = clientProfilesByChat.get(chatId.trim());
        if (byChat) return byChat;
      }
      return undefined;
    },
    /** @param {string} chatId */
    sessionFor: (chatId) => state.chats[chatId]?.sessionId,
    /** @param {string} chatId */
    entryFor: (chatId) => state.chats[chatId],
    /**
     * Who may run destructive commands in a group.
     *
     * Kept outside the binding on purpose: a group's first message must claim ownership, and at
     * that moment there is no binding yet. Storing it on the binding would leave the group
     * unowned until someone happened to send a second message.
     *
     * @param {string} chatId
     */
    ownerOf: (chatId) => state.chats[chatId]?.ownerId ?? state.owners[chatId],
    /**
     * Find the most recent P2P (`oc_...`, non-group) chat ID owned by `openId`, if known.
     * Used when handling `application.bot.menu_v6` custom menu click events (which carry `open_id`
     * without `chat_id`) so the response card is bound to the user's existing P2P conversation.
     */
    p2pChatForOwner(openId: string) {
      if (typeof openId !== 'string' || !openId.trim()) return undefined;
      const target = openId.trim();
      let bestChatId: string | undefined;
      let bestUpdatedAt = -1;
      for (const [chatId, entry] of Object.entries((state.chats ?? {}) as Record<string, any>)) {
        if (!chatId.startsWith('oc_') || state.groups?.[chatId]) continue;
        const owner = entry?.ownerId ?? state.owners?.[chatId];
        if (owner === target) {
          const ts = Number(entry?.updatedAt ?? entry?.createdAt ?? 0);
          if (ts >= bestUpdatedAt) {
            bestUpdatedAt = ts;
            bestChatId = chatId;
          }
        }
      }
      if (bestChatId) return bestChatId;
      for (const [chatId, owner] of Object.entries((state.owners ?? {}) as Record<string, any>)) {
        if (chatId.startsWith('oc_') && !state.groups?.[chatId] && owner === target) {
          return chatId;
        }
      }
      return undefined;
    },
    /**
     * The skill patterns this channel keeps out of the `/` panel, or `undefined` when it has never been
     * told — which is how the settings value stays in charge until a command speaks.
     */
    hiddenSkills: () => (Array.isArray(state.hiddenSkills) ? [...state.hiddenSkills] : undefined),
    /** Replace that list. `[]` is a decision ("hide nothing"), `undefined` is silence. */
    async setHiddenSkills(patterns) {
      // The same normalization the loader applies, so what is in memory and what is on disk agree.
      state.hiddenSkills = [
        ...new Set<any>(
          (Array.isArray(patterns) ? patterns : [])
            .filter((pattern) => typeof pattern === 'string' && pattern.trim())
            .map((pattern) => pattern.trim()),
        ),
      ].slice(0, MAX_HIDDEN_SKILLS);
      mark('hiddenSkills');
      await flush();
    },
    /**
     * The tenant tag this channel tags its session groups with, or `undefined` when it has never
     * resolved one — which is what sends `resolveGroupTag` looking for it.
     */
    groupTagId: () => (typeof state.groupTagId === 'string' ? state.groupTagId : undefined),
    /** Remember it. The id is the only handle Feishu gives back for a tag it already has. */
    async setGroupTagId(tagId) {
      const next = typeof tagId === 'string' && tagId.trim() ? tagId.trim().slice(0, 64) : undefined;
      if (state.groupTagId === next) return;
      if (next) state.groupTagId = next;
      else delete state.groupTagId;
      mark('groupTagId');
      await flush();
    },
    /** Look up a tenant tag id by its name (`DeepSeek Harness`, `Cursor`, `gemini-4-argon`, etc.). */
    tagIdFor: (name) => (typeof name === 'string' && name ? state.tagIdsByName?.[name] : undefined),
    /** Persist a tenant tag id by its name. */
    async setTagId(name, tagId) {
      const key = typeof name === 'string' ? name.trim().slice(0, 64) : '';
      if (!key) return;
      const next = typeof tagId === 'string' && tagId.trim() ? tagId.trim().slice(0, 64) : undefined;
      if (state.tagIdsByName?.[key] === next) return;
      const table = { ...(state.tagIdsByName ?? {}) };
      if (next) table[key] = next;
      else delete table[key];
      if (Object.keys(table).length > 0) state.tagIdsByName = table;
      else delete state.tagIdsByName;
      mark('tagIdsByName');
      await flush();
    },
    /** The tag ids bound to one chat (group or P2P), as an array. */
    chatTagIds: (chatId) => (chatId && Array.isArray(state.chatTags?.[chatId]) ? [...state.chatTags[chatId]] : []),
    /** Persist the tag ids bound to one chat (group or P2P). */
    async setChatTagIds(chatId, tagIds) {
      const key = typeof chatId === 'string' ? chatId.trim() : '';
      if (!key) return;
      const ids = Array.isArray(tagIds)
        ? [...new Set<any>(tagIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim().slice(0, 64)))].slice(0, 40)
        : [];
      const current = Array.isArray(state.chatTags?.[key]) ? state.chatTags[key] : [];
      if (current.length === ids.length && current.every((v, i) => v === ids[i])) return;
      const table = { ...(state.chatTags ?? {}) };
      if (ids.length > 0) table[key] = ids;
      else delete table[key];
      if (Object.keys(table).length > 0) state.chatTags = table;
      else delete state.chatTags;
      mark('chatTags');
      await flush();
    },
    /** Whether a tool has a standing 「本会话不再询问」 approval for `sessionId`. */
    sessionAllows: (sessionId, toolName) =>
      Boolean(
        sessionId &&
          toolName &&
          Array.isArray(state.standingApprovals?.[sessionId]) &&
          state.standingApprovals[sessionId].includes(toolName),
      ),
    /** Persist a standing 「本会话不再询问」 approval for `sessionId` and `toolName`. */
    async rememberSessionAllow(sessionId, toolName) {
      const sid = typeof sessionId === 'string' ? sessionId.trim().slice(0, 120) : '';
      const tool = typeof toolName === 'string' ? toolName.trim().slice(0, 64) : '';
      if (!sid || !tool) return;
      const current = Array.isArray(state.standingApprovals?.[sid]) ? state.standingApprovals[sid] : [];
      if (current.includes(tool)) return;
      const table = { ...(state.standingApprovals ?? {}) };
      table[sid] = [...current, tool].slice(-64);
      const keys = Object.keys(table);
      if (keys.length > 256) {
        for (const k of keys.slice(0, keys.length - 256)) delete table[k];
      }
      state.standingApprovals = table;
      mark('standingApprovals');
      await flush();
    },
    /** The `/member` override, or `undefined` when the configured default is still in charge. */
    admins: () => (Array.isArray(state.admins) ? [...state.admins] : undefined),
    /** Replace that list. `[]` is a decision ("nobody added by hand"), `undefined` is silence. */
    async setAdmins(ids) {
      if (ids === undefined) {
        delete state.admins;
        mark('admins');
        await flush();
        return;
      }
      state.admins = [
        ...new Set<any>(
          (Array.isArray(ids) ? ids : [])
            .filter((id) => typeof id === 'string' && id.trim())
            .map((id) => id.trim()),
        ),
      ].slice(0, MAX_ADMINS);
      mark('admins');
      await flush();
    },
    /**
     * The temporary administrators of one chat, always an array (empty when none).
     *
     * Copied on the way out for the same reason as {@link GroupRecord}: a caller that mutated the
     * list it was handed would change what the next write persists without a flush.
     *
     * @param {string} chatId
     */
    tempAdmins: (chatId) => (Array.isArray(state.tempAdmins?.[chatId]) ? [...state.tempAdmins[chatId]] : []),
    /**
     * Add one temporary administrator to one chat. Returns the list now in force.
     *
     * The list is created on first write and **deleted when it empties**, so the file never carries a
     * row whose value says "nobody" — absent and empty mean the same thing here.
     */
    async addTempAdmin(chatId, id) {
      const key = typeof chatId === 'string' ? chatId.trim() : '';
      const value = typeof id === 'string' ? id.trim() : '';
      if (!key || !value) return [];
      const current = Array.isArray(state.tempAdmins?.[key]) ? state.tempAdmins[key] : [];
      if (current.includes(value)) return [...current];
      state.tempAdmins = { ...(state.tempAdmins ?? {}), [key]: [...current, value].slice(0, MAX_TEMP_ADMINS) };
      mark('tempAdmins');
      await flush();
      return [...state.tempAdmins[key]];
    },
    /** Remove one temporary administrator. Returns the list now in force (possibly empty). */
    async removeTempAdmin(chatId, id) {
      const key = typeof chatId === 'string' ? chatId.trim() : '';
      const value = typeof id === 'string' ? id.trim() : '';
      if (!key || !value) return [];
      const current = Array.isArray(state.tempAdmins?.[key]) ? state.tempAdmins[key] : [];
      const next = current.filter((candidate) => candidate !== value);
      if (next.length === current.length) return [...current];
      const table = { ...(state.tempAdmins ?? {}) };
      if (next.length > 0) table[key] = next;
      else delete table[key];
      if (Object.keys(table).length > 0) state.tempAdmins = table;
      else delete state.tempAdmins;
      mark('tempAdmins');
      await flush();
      return next;
    },
    /**
     * Drop every temporary grant for one chat.
     *
     * Called when the chat stops being ours — a disbanded group, or the bot removed from it. A grant
     * only ever applies while the group is a session group of this channel, so keeping the row would
     * be keeping a roster that nothing can look up again.
     */
    async clearTempAdmins(chatId) {
      const key = typeof chatId === 'string' ? chatId.trim() : '';
      if (!key || !state.tempAdmins?.[key]) return;
      const table = { ...state.tempAdmins };
      delete table[key];
      if (Object.keys(table).length > 0) state.tempAdmins = table;
      else delete state.tempAdmins;
      mark('tempAdmins');
      await flush();
    },
    /**
     * The group metadata for one chat, or `undefined` when this channel never touched it.
     *
     * **Read-only and shallow-copied**: callers render from it, and a caller that mutated the record
     * it was handed would change what the next write persists without a flush.
     */
    groupFor: (chatId) => (state.groups[chatId] ? { ...state.groups[chatId] } : undefined),
    /**
     * Merge one patch into a group's metadata.
     *
     * A merge rather than a replace because the writers are independent facts: the bind ceremony sets
     * `boundBy`, Feishu update events set `groupName`, and archive paths set `archivedAt`.
     * A replace would make each of them responsible for remembering the others.
     *
     * **A `null` value deletes the key.** That is the only way to say "this fact no longer holds" —
     * `undefined` cannot travel through a spread, and an explicit `pendingBindAt: undefined` would be
     * written to disk as a missing key anyway, leaving memory and the file disagreeing about whether
     * the group still owes a bind ceremony.
     */
    async markGroup(chatId, patch: any = {}) {
      if (!chatId || !patch || typeof patch !== 'object') return;
      const current = state.groups[chatId];
      const merged = { ...current };
      let changed = false;
      for (const [key, value] of Object.entries((patch) as Record<string, any>)) {
        if (value === null || value === undefined) {
          if (key in merged) {
            delete merged[key];
            changed = true;
          }
        } else if (merged[key] !== value && JSON.stringify(merged[key]) !== JSON.stringify(value)) {
          merged[key] = value;
          changed = true;
        }
      }
      if (!changed) return;
      merged.updatedAt = Date.now();
      state.groups[chatId] = merged;
      mark('groups');
      await flush();
    },
    /**
     * The group a session was provisioned into, if any.
     *
     * The reverse of the binding, and the answer the 1:1 invariant is enforced against: a session that
     * already owns a group must be adopted rather than given a second one. Scanned rather than indexed
     * — a few hundred bindings, read on an explicit user action, never per frame.
     *
     * **Two tiers, and the second one is the point.** A live binding answers first, because it is what
     * routing uses. When there is none, the id remembered on the group record answers instead: a
     * retirement deletes the binding, and without this fallback the group that mirrors the retired
     * session becomes unfindable, so its archive state cannot converge. `detachedAt` still excludes a group that went away,
     * because that group no longer mirrors anything.
     */
    chatForSession: (sessionId) => {
      if (!sessionId) return undefined;
      for (const [chatId, record] of Object.entries((state.groups) as Record<string, any>)) {
        if (record?.detachedAt) continue;
        if (state.chats[chatId]?.sessionId === sessionId) return chatId;
      }
      for (const [chatId, record] of Object.entries((state.groups) as Record<string, any>)) {
        if (record?.detachedAt) continue;
        if (record?.sessionId === sessionId) return chatId;
        const map = state.engineSessions?.[chatId];
        if (map && Object.values((map) as Record<string, any>).includes(sessionId)) return chatId;
      }
      return undefined;
    },
    /** Forget a group entirely — used when the chat turns out not to be one this channel manages. */
    async forgetGroup(chatId) {
      if (!chatId || !state.groups[chatId]) return;
      delete state.groups[chatId];
      mark('groups');
      await flush();
    },
    /** The derived state of one chat. See {@link groupStateOf}. */
    groupState: (chatId, chatType) => groupStateOf({ chatType, chatId, state }),
    /** Whether a group is a topic-mode group (话题群), as last observed. */
    isTopicGroup: (chatId) => state.groups?.[chatId]?.groupMessageType === 'thread',
    /**
     * This chat's own answer to the reply switch, or `undefined` when it follows the configured default.
     *
     * `undefined` is a real answer here and not a missing value to paper over: it is what `/reply default`
     * writes, and it is the state a group created before this setting existed is already in.
     *
     * @param {string} chatId
     * @returns {'mention'|'all'|undefined}
     */
    replyModeFor: (chatId) => (chatId ? state.replyModes?.[chatId] : undefined),
    /**
     * Record — or clear — one chat's reply override.
     *
     * Clearing **deletes** the row rather than storing the configured value: a group that follows the
     * deployment has to move when the deployment does, and a snapshot of today's default would freeze it.
     *
     * @param {string} chatId
     * @param {'mention'|'all'|undefined} mode `undefined` returns the chat to the configured default.
     * @returns {Promise<'mention'|'all'|undefined>} The override now in force.
     */
    async setReplyMode(chatId, mode) {
      if (!chatId) return undefined;
      const table = { ...(state.replyModes ?? {}) };
      if (mode === undefined || mode === null) delete table[chatId];
      else if (GROUP_REPLY_MODES.includes(mode)) table[chatId] = mode;
      else return table[chatId];
      if (Object.keys(table).length > 0) state.replyModes = table;
      else state.replyModes = {};
      mark('replyModes');
      await flush();
      return table[chatId];
    },
    /** This group's own answer to 「群聊上下文」, or `undefined` when it follows the setting. */
    contextReadsFor: (chatId) => (chatId ? state.contextReads?.[chatId] : undefined),
    /** Record, or clear with `undefined`, one group's context switch. */
    async setContextReads(chatId, value) {
      if (!chatId) return undefined;
      const table = { ...(state.contextReads ?? {}) };
      if (typeof value === 'boolean') table[chatId] = value;
      else delete table[chatId];
      state.contextReads = table;
      mark('contextReads');
      await flush();
      return table[chatId];
    },
    /** The Agent preset this chat's **next** conversation starts in, if it chose one. */
    presetFor: (chatId) => state.presets[chatId],
    /** The backend engine (`'dsh'|'cursor'|'claude'`) this chat selected via `/engine`, if any. */
    engineFor: (chatId) => (chatId ? state.engines?.[chatId] : undefined),
    /**
     * Record or clear a chat's backend engine choice.
     *
     * @param {string} chatId
     * @param {'dsh'|'cursor'|'claude'|undefined} engineId
     */
    async setEngine(chatId, engineId) {
      if (!chatId) return;
      const next = engineId && ENGINES.includes(engineId) ? engineId : undefined;
      if (state.engines?.[chatId] === next) return;
      const table = { ...(state.engines ?? {}) };
      if (!next) delete table[chatId];
      else table[chatId] = next;
      if (Object.keys(table).length > 0) state.engines = table;
      else delete state.engines;
      mark('engines');
      await flush();
    },
    /** The active workspace ID for a chat, preserved even when its last session was archived/unbound. */
    workspaceFor: (chatId) =>
      chatId ? (state.chats[chatId]?.workspaceId ?? state.workspaces?.[chatId]) : undefined,
    /**
     * Record or clear a chat's active workspace ID.
     *
     * @param {string} chatId
     * @param {string|undefined} workspaceId
     */
    async setWorkspace(chatId, workspaceId) {
      if (!chatId) return;
      const next =
        typeof workspaceId === 'string' && workspaceId.trim()
          ? workspaceId.trim().slice(0, 240)
          : undefined;
      const table = { ...(state.workspaces ?? {}) };
      if (!next) delete table[chatId];
      else table[chatId] = next;
      if (Object.keys(table).length > 0) state.workspaces = table;
      else delete state.workspaces;
      const dirtyKeys: any[] = ['workspaces'];
      if (state.chats[chatId]) {
        if (next) state.chats[chatId].workspaceId = next;
        else delete state.chats[chatId].workspaceId;
        dirtyKeys.push('chats');
      }
      mark(...dirtyKeys);
      await flush();
    },
    /**
     * Look up a chat's remembered session id for a specific engine (`'dsh' | 'cursor' | 'claude'`),
     * optionally scoped to one or more workspace keys (`workspaceId` / `cwd`).
     *
     * @param {string} chatId
     * @param {'dsh'|'cursor'|'claude'} engineId
     * @param {...(string|undefined)} workspaceKeys
     */
    engineSessionFor(chatId, engineId, ...workspaceKeys) {
      if (!chatId || !engineId) return undefined;
      const map = state.engineSessions?.[chatId];
      if (!map) return undefined;
      const wsKeys = workspaceKeys.map(normalizeWsKey).filter(Boolean);
      for (const wk of wsKeys) {
        const scoped = map[`ws:${wk}:${engineId}`];
        if (scoped) return scoped;
      }
      return map[engineId];
    },
    /**
     * Remember a chat's session id for a specific engine (and optional workspace keys) so
     * switching engines or workspaces locks the session per workspace and engine.
     *
     * @param {string} chatId
     * @param {'dsh'|'cursor'|'claude'} engineId
     * @param {string|undefined} sessionId
     * @param {...(string|undefined)} workspaceKeys
     */
    async setEngineSession(chatId, engineId, sessionId, ...workspaceKeys) {
      if (!chatId || !ENGINES.includes(engineId)) return;
      let cleanSid;
      if (sessionId) {
        cleanSid = String(sessionId).trim();
        if (!sessionEngineMatches(engineId, cleanSid)) return;
      }
      const wsKeys: any[] = [...new Set<any>(workspaceKeys.map(normalizeWsKey).filter(Boolean))];
      const outer = { ...(state.engineSessions ?? {}) };
      const inner = { ...(outer[chatId] ?? {}) };
      let changed = false;
      if (!cleanSid) {
        if (wsKeys.length > 0) {
          for (const wk of wsKeys) {
            const k = `ws:${wk}:${engineId}`;
            if (k in inner) {
              delete inner[k];
              changed = true;
            }
          }
        } else if (engineId in inner) {
          delete inner[engineId];
          changed = true;
        }
      } else {
        if (inner[engineId] !== cleanSid) {
          inner[engineId] = cleanSid;
          changed = true;
        }
        for (const wk of wsKeys) {
          const k = `ws:${wk}:${engineId}`;
          if (inner[k] !== cleanSid) {
            inner[k] = cleanSid;
            changed = true;
          }
        }
      }
      if (!changed) return;
      if (Object.keys(inner).length > 0) outer[chatId] = inner;
      else delete outer[chatId];
      if (Object.keys(outer).length > 0) state.engineSessions = outer;
      else delete state.engineSessions;
      mark('engineSessions');
      await flush();
    },
    /**
     * Clear remembered workspace and engine-session pointers for removed workspaces or archived sessions.
     *
     * @param {string} chatId
     * @param {Array<string|undefined>} [workspaceKeys]
     * @param {Array<string|undefined>} [sessionIds]
     */
    async clearWorkspaceSessions(chatId, workspaceKeys: any = [], sessionIds: any = []) {
      if (!chatId) return;
      const wsSet = new Set<any>(workspaceKeys.map(normalizeWsKey).filter(Boolean));
      const sidSet = new Set<any>((sessionIds ?? []).filter(Boolean));
      const dirtyKeys: any[] = [];
      if (state.workspaces?.[chatId] && wsSet.has(normalizeWsKey(state.workspaces[chatId]))) {
        const table = { ...state.workspaces };
        delete table[chatId];
        if (Object.keys(table).length > 0) state.workspaces = table;
        else delete state.workspaces;
        dirtyKeys.push('workspaces');
      }
      const inner = state.engineSessions?.[chatId];
      if (inner) {
        const nextInner = { ...inner };
        let innerChanged = false;
        for (const [k, v] of Object.entries((nextInner) as Record<string, any>)) {
          const removedBySid = sidSet.has(v);
          const removedByWs = [...wsSet].some((wk) => ENGINES.some((eng) => k === `ws:${wk}:${eng}`));
          if (removedBySid || removedByWs) {
            if (removedByWs && v) sidSet.add(v);
            delete nextInner[k];
            innerChanged = true;
          }
        }
        for (const eng of ENGINES) {
          if (nextInner[eng] && sidSet.has(nextInner[eng])) {
            delete nextInner[eng];
            innerChanged = true;
          }
        }
        if (innerChanged) {
          const outer = { ...(state.engineSessions ?? {}) };
          if (Object.keys(nextInner).length > 0) outer[chatId] = nextInner;
          else delete outer[chatId];
          if (Object.keys(outer).length > 0) state.engineSessions = outer;
          else delete state.engineSessions;
          dirtyKeys.push('engineSessions');
        }
      }
      if (dirtyKeys.length > 0) {
        mark(...dirtyKeys);
        await flush();
      }
    },
    /**
     * Remember which Agent preset this chat's next conversation should start in.
     *
     * Per chat rather than per session because a preset is **fixed at creation**: the Host refuses to
     * rebind one that has already run a turn (`agent-preset/locked`), so the only honest place to keep
     * the choice is beside the binding, waiting for the next `/new`.
     *
     * @param {string} chatId
     * @param {string|undefined} presetId `undefined` clears the choice and returns the chat to the
     *   configured default.
     */
    async setPreset(chatId, presetId) {
      if (!chatId) return;
      if (!presetId) delete state.presets[chatId];
      else state.presets[chatId] = String(presetId).slice(0, 80);
      persist('presets');
    },
    /** Whether this channel archived the session. */
    isArchived: (sessionId) => state.archived.includes(sessionId),
    /** Every id this channel has retired, for a reconciler that has to compare two archive sets. */
    archivedIds: () => [...state.archived],
    /** Remember an archive, so `/resume` stops offering it. Idempotent. */
    async markArchived(sessionId) {
      if (!sessionId || state.archived.includes(sessionId)) return;
      state.archived.push(sessionId);
      // Bounded: the list only ever grows by explicit archives, but a long-lived group should not
      // carry an unbounded array forever.
      if (state.archived.length > 500) state.archived.splice(0, state.archived.length - 500);
      const dirtyKeys: any[] = ['archived'];
      if (state.engineSessions) {
        const outer = { ...state.engineSessions };
        let outerChanged = false;
        for (const [cId, map] of Object.entries((outer) as Record<string, any>)) {
          if (!map || typeof map !== 'object') continue;
          const nextMap = { ...map };
          let mapChanged = false;
          for (const [k, v] of Object.entries((nextMap) as Record<string, any>)) {
            if (v === sessionId) {
              delete nextMap[k];
              mapChanged = true;
            }
          }
          if (mapChanged) {
            outerChanged = true;
            if (Object.keys(nextMap).length > 0) outer[cId] = nextMap;
            else delete outer[cId];
          }
        }
        if (outerChanged) {
          if (Object.keys(outer).length > 0) state.engineSessions = outer;
          else delete state.engineSessions;
          dirtyKeys.push('engineSessions');
        }
      }
      if (state.standingApprovals?.[sessionId]) {
        const nextStanding = { ...state.standingApprovals };
        delete nextStanding[sessionId];
        if (Object.keys(nextStanding).length > 0) state.standingApprovals = nextStanding;
        else delete state.standingApprovals;
        dirtyKeys.push('standingApprovals');
      }
      persist(...dirtyKeys);
    },
    /**
     * Forget an archive.
     *
     * The archive set is this channel's own memory of "I retired this session", and it is what stops
     * a message from being routed into a session the Harness will refuse to run (`turn/end blocked`).
     * It has to be clearable, or switching *back* to a session through `/resume` would hand the chat
     * a conversation every later message is refused from — the one case where the archive is wrong.
     */
    async unarchive(sessionId) {
      if (!sessionId) return;
      const index = state.archived.indexOf(sessionId);
      if (index === -1) return;
      state.archived.splice(index, 1);
      mark('archived');
      await flush();
    },
    /** Every binding, for the status snapshot. */
    all: () => ({ ...state.chats }),
    /** Every group record, for the rare scans (a session's group, a spent create uuid). */
    allGroups: () => ({ ...state.groups }),
    count: () => Object.keys(state.chats).length,

    /**
     * Bind a conversation to a session, creating or replacing the entry.
     *
     * @param {string} chatId
     * @param {string} sessionId
     * @param {{ title?: string, workspaceId?: string, cwd?: string, ownerId?: string, resumeExisting?: boolean }} [meta]
     */
    async bind(chatId, sessionId, meta: any = {}) {
      const previous = state.chats[chatId];
      // A title labels one session: rebinding to another (an engine switch, /new) must not carry the old one over.
      const title = meta.title ?? (previous?.sessionId === sessionId ? previous?.title : undefined);
      const workspaceId = meta.workspaceId ?? previous?.workspaceId ?? state.workspaces?.[chatId];
      const ownerId = meta.ownerId ?? previous?.ownerId ?? state.owners[chatId];
      const resumeExisting = meta.resumeExisting ?? (previous?.sessionId === sessionId && previous?.resumeExisting);
      state.chats[chatId] = {
        sessionId,
        createdAt: previous?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        ...(title ? { title } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(ownerId ? { ownerId } : {}),
        ...(resumeExisting ? { resumeExisting: true } : {}),
      };
      if (workspaceId) {
        state.workspaces = {
          ...(state.workspaces ?? {}),
          [chatId]: workspaceId,
        };
      }
      const engineId = engineOfSession(sessionId);
      const wsKeys: any[] = [...new Set<any>([workspaceId, meta.cwd].map(normalizeWsKey).filter(Boolean))];
      const nextEngineMap = {
        ...(state.engineSessions?.[chatId] ?? {}),
        [engineId]: sessionId,
      };
      for (const wk of wsKeys) {
        nextEngineMap[`ws:${wk}:${engineId}`] = sessionId;
      }
      state.engineSessions = {
        ...(state.engineSessions ?? {}),
        [chatId]: nextEngineMap,
      };
      mark('chats', 'engineSessions', ...(workspaceId ? ['workspaces'] : []));
      await flush();
    },

    /**
     * Record who may run destructive commands in a conversation.
     *
     * The first speaker claims it and keeps it; a later speaker does not take it over, because
     * ownership that moves to whoever talked last is not ownership.
     */
    async setOwner(chatId, ownerId) {
      if (!chatId || !ownerId) return;
      const current = state.chats[chatId]?.ownerId ?? state.owners[chatId];
      if (current) return;
      state.owners[chatId] = ownerId;
      if (state.chats[chatId]) state.chats[chatId].ownerId = ownerId;
      mark('owners', 'chats');
      await flush();
    },

    /**
     * Record activity on an existing binding without changing its session.
     *
     * **In memory, and nothing else.** This runs on every admitted prompt, and the write it used to
     * schedule rewrote the *entire* binding table (stringify + temp file + rename) about once a second
     * — for a timestamp nothing in this plugin reads: `entryFor`'s consumers take `workspaceId`,
     * `sessionId` and `title`, and no code orders or prunes bindings by `updatedAt`. The timestamp
     * still reaches the disk with the next real change (bind, unbind, archive, mode, preset — all of
     * which flush immediately), and dropping the timer also removed the one write a *disposed*
     * instance could still land on top of its successor's file.
     */
    async touch(chatId) {
      const entry = state.chats[chatId];
      if (!entry) return;
      entry.updatedAt = Date.now();
    },

    /**
     * Close this instance and let writes that are already in flight finish.
     *
     * The serial chain means a flush can be mid-`writeFile`/`rename` when the plugin is torn down, and
     * a reload re-applies this plugin **in the same process** — so an unawaited write can rename over
     * the file the successor just wrote. Nothing is scheduled here any more (`touch` is memory-only);
     * this only drains what a real change started.
     *
     * **And it closes the door behind it.** Draining is not enough on its own: a message handler
     * already in flight when teardown begins can enqueue a *new* write after the chain has drained,
     * and that write carries this instance's snapshot — which is how a `/skills hide` decided after
     * this instance read the file gets erased again. So the flag is set first, and `flush` refuses
     * anything that arrives afterwards.
     */
    async dispose() {
      // **Closed first, then drained.** Setting the flag before awaiting the chain is what makes the
      // window between "this instance is being torn down" and "its last write landed" a window in
      // which nothing new can be enqueued; awaiting first would let an in-flight handler slip a
      // stale, whole-file snapshot in behind the successor's read.
      closed = true;
      await chain;
    },

    /**
     * Drop a binding, e.g. because its session no longer exists.
     *
     * @param {string} chatId
     */
    async unbind(chatId) {
      if (!state.chats[chatId]) return;
      delete state.chats[chatId];
      mark('chats');
      await flush();
    },

    /**
     * Drop every binding that points at one session, and report which conversations were released.
     *
     * **One session can be bound to several conversations** — a direct chat, a group, a topic — and
     * publishing a session happens per conversation. `/new` used to unbind only the chat it was
     * typed in, so every *other* conversation kept a binding to a session the channel had just
     * archived: the next message there was admitted into it, the Harness refused the turn
     * (`turn/end blocked`), and the reader got no reply at all. Retiring a session has to release
     * every binding that names it.
     *
     * @param {string} sessionId
     * @returns {Promise<string[]>} The conversation keys released.
     */
    async unbindSession(sessionId) {
      if (!sessionId) return [];
      const dropped: any[] = [];
      for (const [conversationKey, entry] of Object.entries((state.chats) as Record<string, any>)) {
        if (entry?.sessionId !== sessionId) continue;
        delete state.chats[conversationKey];
        dropped.push(conversationKey);
      }
      mark('chats');
      await flush();
      return dropped;
    },
  };
}
