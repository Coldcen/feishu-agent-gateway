/**
 * The environment half of the reply card's header: which git branch the workspace is on.
 *
 * The workspace name is already on the card; the branch says where the work lands, which is what a
 * reader scanning a group of session cards wants to know before reading an answer.
 *
 * Two rules shape this module:
 *
 * - **Never on the render path.** The header re-renders on every streaming frame; a `git` spawn per
 *   frame would be absurd. The branch is read once per turn (through {@link enrichEnvLine}) into
 *   `state.branch`, with a short shared cache so back-to-back turns in one repo do not re-spawn.
 * - **Decoration must never break a reply.** Every failure path resolves `undefined`, and the header
 *   simply renders without the branch — the same rule the mode tag follows.
 *
 * @module src/channels/feishu/bridge/session/env-line
 */

import { execFile } from 'node:child_process';
import { dirname, isAbsolute, resolve } from 'node:path';

/** How long a branch reading stays fresh. A turn takes minutes; 30 s covers re-reads cheaply. */
const BRANCH_TTL_MS = 30_000;

function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile('git', ['-C', cwd, ...args], { timeout: 2_500, windowsHide: true }, (error, stdout) => {
        resolve(error ? undefined : String(stdout ?? '').trim() || undefined);
      });
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * The header's inline icon keys — the folder and the git-branch glyphs — uploading on first use.
 *
 * The uploader caches keys per app and on disk, so this is one round trip per icon per deployment;
 * a card never waits: with no keys the header renders the words alone.
 */
async function contextIconKeys(icons: any): Promise<Record<string, string> | undefined> {
  if (typeof icons?.keyFor !== 'function') return undefined;
  const [folder, gitBranch] = await Promise.all([
    Promise.resolve(icons.keyFor('folder')).catch(() => undefined),
    Promise.resolve(icons.keyFor('git-branch')).catch(() => undefined),
  ]);
  if (!folder && !gitBranch) return undefined;
  return { folder, 'git-branch': gitBranch };
}

/**
 * Resolve the environment line for one turn's reply state, once per state: branch and icon keys.
 *
 * Fire-and-forget by design — it is called from the turn's cwd resolution, and the answer must never
 * wait on a `git` spawn. `onReady` runs when something new landed, so the caller can redraw a card
 * that is already on the chat.
 */
export function enrichEnvLine(state: any, icons: any, onReady?: () => void): void {
  if (!state || !state.cwd || state.envLineResolved === state.cwd) return;
  const cwd = state.cwd;
  state.envLineResolved = cwd;
  void (async () => {
    let changed = false;
    try {
      const [place, keys] = await Promise.all([
        gitPlaceOf(cwd).catch(() => undefined),
        contextIconKeys(icons),
      ]);
      if (state.cwd !== cwd) return;
      // A placement a tool already moved this turn (`envPlaces`) is newer than the session's own.
      if (!(Array.isArray(state.envPlaces) && state.envPlaces.length > 0)) {
        const branch = place?.branch;
        if (branch !== state.branch) {
          state.branch = branch;
          changed = true;
        }
        // The session itself may live in a linked worktree; the header says so from the first frame.
        if (Boolean(state.worktree) !== Boolean(place?.worktree)) {
          state.worktree = Boolean(place?.worktree);
          changed = true;
        }
        if (place?.root && state.envSessionRoot !== place.root) {
          state.envSessionRoot = place.root;
          changed = true;
        }
      }
      if (keys && keys !== state.iconKeys) {
        state.iconKeys = keys;
        changed = true;
      }
    } catch {
      // A header decoration cannot be allowed to disturb the reply it decorates.
    }
    if (changed && typeof onReady === 'function') {
      try {
        onReady();
      } catch {
        // A redraw hiccup is the renderer's to report, not the reply's to fail on.
      }
    }
  })();
}

// ── where the agent actually works: worktrees and in-turn branch switches ─────────────────────

/**
 * A directory's git placement: the checkout root, its branch, and whether it is a linked worktree.
 *
 * `worktree` is true when the checkout's own git dir differs from the repository's common dir —
 * exactly what `git worktree add` produces. That is the case this exists for: the session's cwd
 * stays on the main checkout while the agent edits and commits in a sibling worktree, and a header
 * still saying 「main」 is how a reader forgets where the work really is.
 */
export type GitPlace = { root: string; branch?: string; worktree: boolean; commonDir: string; superproject?: string };

const placeCache = new Map<string, { at: number; value?: GitPlace }>();
const placeInFlight = new Map<string, Promise<GitPlace | undefined>>();

/**
 * The git placement of `dir`, or undefined outside a repository.
 *
 * Results — including the negative "not a repository" — are cached for {@link BRANCH_TTL_MS} and
 * shared between concurrent callers; `fresh` skips the cache for the in-turn refresh, which runs right
 * after a tool finished and so must see a `git checkout` the agent just made.
 */
export async function gitPlaceOf(dir: string, { fresh = false }: { fresh?: boolean } = {}): Promise<GitPlace | undefined> {
  const key = String(dir ?? '');
  if (!key || !isAbsolute(key)) return undefined;
  if (!fresh) {
    const hit = placeCache.get(key);
    if (hit && Date.now() - hit.at < BRANCH_TTL_MS) return hit.value;
  }
  const inFlight = placeInFlight.get(key);
  if (inFlight) return inFlight;
  const task = (async () => {
    let value: GitPlace | undefined;
    try {
      // One spawn for the layout; `--absolute-git-dir` and a resolved common dir make the worktree
      // test a plain path comparison. `--show-superproject-working-tree` names the checkout a
      // submodule belongs to (empty outside one, and it is the last flag so the trim eats the blank).
      const layout = await git(key, [
        'rev-parse',
        '--show-toplevel',
        '--absolute-git-dir',
        '--git-common-dir',
        '--show-superproject-working-tree',
      ]);
      const [root, gitDir, rawCommon, rawSuper] = String(layout ?? '').split('\n').map((line) => line.trim());
      if (root && gitDir && rawCommon) {
        const commonDir = resolve(key, rawCommon);
        let branch = await git(key, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        if (!branch) {
          // Detached: name the commit, so the line still says where the work is.
          const sha = await git(key, ['rev-parse', '--short', 'HEAD']);
          branch = sha ? `@${sha}` : undefined;
        }
        value = {
          root,
          branch,
          worktree: resolve(gitDir) !== commonDir,
          commonDir,
          ...(rawSuper ? { superproject: resolve(key, rawSuper) } : {}),
        };
      }
    } catch {
      value = undefined;
    }
    if (placeCache.size >= 256) placeCache.delete(placeCache.keys().next().value as string);
    placeCache.set(key, { at: Date.now(), value });
    return value;
  })().finally(() => placeInFlight.delete(key));
  placeInFlight.set(key, task);
  return task;
}

/** Tools whose path says where the agent *works*. Reads and searches are left out on purpose. */
const WORKING_TOOLS = new Set(['write', 'edit', 'multi_edit', 'delete', 'apply_patch', 'notebook_edit']);

function absoluteDir(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && isAbsolute(text) ? text : undefined;
}

/** Trailing separators off, so `/a/b/` and `/a/b` compare equal. */
function samePath(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  return left.replace(/[\\/]+$/, '') === right.replace(/[\\/]+$/, '');
}

/**
 * The absolute directory the command's script ends up in through `cd`, or undefined.
 *
 * Agents wrap scripts in a login shell (`/bin/zsh -lc '…'`, codex-acp passes the raw command) and
 * often open with `set -e` before the `cd`, so the `cd` is looked for at every statement boundary —
 * line start, `;`, `&&`, `||`, `|`, `(` — and the **last** absolute one wins: it is where the rest of
 * the script runs. A relative `cd` says nothing reliable and is skipped.
 */
function cdTargetOf(command: string): string | undefined {
  let script = command;
  const wrapped = /^\s*(?:\/(?:usr\/)?bin\/)?(?:bash|zsh|sh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1\s*$/.exec(script);
  if (wrapped) script = wrapped[2];
  const pattern = /(?:^|[\n;&|(])\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g;
  let last: string | undefined;
  for (const match of script.matchAll(pattern)) {
    const dir = absoluteDir(match[1] ?? match[2] ?? match[3]);
    if (dir) last = dir;
  }
  return last;
}

/**
 * The directory one tool call says the agent is working in, or undefined when it says nothing.
 *
 * Only signals of *work* count: a command that `cd`s into an absolute dir, a command's explicit cwd
 * when it is **not** the session's own, and the file a write/edit touches. A read of another
 * repository — a reference lookup, a dependency's source — must not move the header.
 *
 * **The `cd` beats the reported cwd.** codex-acp stamps every command with a `cwd`, and it is the
 * session directory unless the model chose a workdir — the shell's starting point, not where the
 * script works. Taking it first made every `cd /other/worktree && …` read as 「still in the
 * session's repo」, and a cwd equal to the session's own would undo a move the previous command made.
 */
export function workDirOfTool(name: unknown, args: any, sessionCwd?: string): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const tool = String(name ?? '').toLowerCase();
  const command =
    typeof args.command === 'string' ? args.command : Array.isArray(args.command) ? args.command.join(' ') : '';
  if (command) {
    const cdDir = cdTargetOf(command);
    if (cdDir) return cdDir;
  }
  const explicit = absoluteDir(args.cwd) ?? absoluteDir(args.workdir) ?? absoluteDir(args.working_directory);
  if (explicit && !samePath(explicit, sessionCwd)) return explicit;
  if (WORKING_TOOLS.has(tool)) {
    const file =
      absoluteDir(args.file_path) ??
      absoluteDir(args.path) ??
      (Array.isArray(args.file_paths) ? absoluteDir(args.file_paths[0]) : undefined) ??
      (Array.isArray(args.edits) ? absoluteDir(args.edits[0]?.path) : undefined);
    if (file) return dirname(file);
  }
  return undefined;
}

/** How long tool bursts are coalesced before the placement is re-read. */
const ENV_REFRESH_DEBOUNCE_MS = 1_500;

/**
 * One worked-in checkout as the header shows it: the checkout root, its branch, whether it is a
 * linked worktree, and — for a submodule — the superproject checkout it belongs to (with that
 * superproject's own branch, so a submodule-only visit still shows where the parent stands).
 */
export type EnvPlace = {
  root: string;
  branch?: string;
  worktree: boolean;
  superproject?: string;
  superBranch?: string;
};

/** How many worked-in checkouts one turn's state keeps. Beyond this the oldest are dropped. */
const ENV_PLACES_LIMIT = 8;

/**
 * Record one probed placement on the turn's worked-in set, deduped by checkout root, in first-touch
 * order. A turn that touches two repositories keeps **both** — the single last-writer slot this
 * replaced is how a card flipped between two places and the terminal one forgot the first. Revisits
 * refresh the entry in place; the order rows appear in is the order the work happened.
 */
function recordPlace(state: any, place: GitPlace, superBranch?: string): void {
  const list: EnvPlace[] = Array.isArray(state.envPlaces) ? state.envPlaces : (state.envPlaces = []);
  const entry: EnvPlace = {
    root: place.root,
    branch: place.branch,
    worktree: place.worktree,
    ...(place.superproject ? { superproject: place.superproject } : {}),
    ...(place.superproject && superBranch ? { superBranch } : {}),
  };
  const at = list.findIndex((item) => item.root === entry.root);
  if (at >= 0) list[at] = entry;
  else list.push(entry);
  while (list.length > ENV_PLACES_LIMIT) list.shift();
  state.envRecentRoot = place.root;
}

/**
 * Per-session memory of the last git-resolved working root, for the next turn's carry-over. Lives
 * here rather than on the manager so every successful probe updates it, whichever path flushed.
 * Bounded like the manager's own maps.
 */
const sessionRecentRoots = new Map<string, string>();

function rememberEnvProbeRoot(sessionId: string, root: string): void {
  sessionRecentRoots.delete(sessionId);
  if (sessionRecentRoots.size >= 256) sessionRecentRoots.delete(sessionRecentRoots.keys().next().value as string);
  sessionRecentRoots.set(sessionId, root);
}

/** The last git-resolved working root for a session, or undefined. */
export function recentEnvRootOf(sessionId: unknown): string | undefined {
  return typeof sessionId === 'string' ? sessionRecentRoots.get(sessionId) : undefined;
}

/**
 * The header fields (`workRoot` / `worktree` / `branch`) from the turn's worked-in set.
 *
 * The most recently touched place drives them — the single-place rendering and the fields an older
 * consumer reads. The session's own checkout clears `workRoot`, so a turn that ends back home says
 * so even though it visited elsewhere earlier.
 */
function projectPlaces(state: any, sessionRoot?: string, recentRoot?: string): boolean {
  const list: EnvPlace[] = Array.isArray(state.envPlaces) ? state.envPlaces : [];
  const last = list.find((item) => item.root === recentRoot) ?? list[list.length - 1];
  const workRoot = last && last.root !== sessionRoot ? last.root : undefined;
  const worktree = Boolean(last?.worktree);
  const branch = last?.branch;
  let changed = false;
  if (state.workRoot !== workRoot) {
    state.workRoot = workRoot;
    changed = true;
  }
  if (Boolean(state.worktree) !== worktree) {
    state.worktree = worktree;
    changed = true;
  }
  if (state.branch !== branch) {
    state.branch = branch;
    changed = true;
  }
  return changed;
}

/**
 * Re-read where this turn's work is, and land it on the state.
 *
 * - `state.envPlaces`: every checkout a working tool named this turn, deduped by root, first-touch
 *   order. Submodule entries carry their superproject's branch as display context.
 * - `state.workRoot` / `state.worktree` / `state.branch`: the most recently touched place (see
 *   {@link projectPlaces}); `workRoot` is undefined when that place is the session's own checkout.
 *
 * Every directory a tool named since the last flush is probed (`state.envProbeDirs`), not just the
 * last one — a debounce window that touched two repositories must record both. Directories added
 * while the probes run are picked up by the same flush. Each recorded place is re-read too, so an
 * in-turn `git checkout` in a repository visited earlier is seen even while the agent works
 * elsewhere. A probe outside any repository (a scratch file in /tmp) changes nothing.
 *
 * Resolves whether anything visible changed — a new place, a branch move anywhere in the set, or a
 * projection change all count. Never throws.
 */
export async function refreshEnvPlace(state: any): Promise<boolean> {
  if (!state?.cwd) return false;
  const cwd = state.cwd;
  try {
    const queue: string[] = Array.isArray(state.envProbeDirs) ? state.envProbeDirs : (state.envProbeDirs = []);
    // The session's own placement: a cached read while tools are probing (the probes are the fresh
    // ones), a fresh read on the quiet path where an in-turn `git checkout` must be seen.
    const sessionPlace = await gitPlaceOf(cwd, { fresh: queue.length === 0 });
    if (state.cwd !== cwd) return false;
    if (sessionPlace) state.envSessionRoot = sessionPlace.root;
    const sessionRoot = state.envSessionRoot ?? sessionPlace?.root;
    const before = JSON.stringify(state.envPlaces ?? []);
    const hadQueued = queue.length > 0;
    let recentRoot: string | undefined;
    let toolTouched = false;
    // One probe per event, in event order — repeats kept, so A→B→A ends in A. Git answers are
    // cached per directory inside this pass, so a repeat costs no second spawn; the recorded set
    // dedupes by root in first-touch order. Events that land mid-flush are consumed by the same loop.
    const passCache = new Map<string, GitPlace | undefined>();
    const probeCached = async (dir: string): Promise<GitPlace | undefined> => {
      if (!passCache.has(dir)) passCache.set(dir, await gitPlaceOf(dir, { fresh: true }));
      return passCache.get(dir);
    };
    const consumeOne = async (dir: string): Promise<void> => {
      const place = await probeCached(dir);
      if (state.cwd !== cwd || !place) return;
      let superBranch: string | undefined;
      if (place.superproject) {
        superBranch = (await gitPlaceOf(place.superproject))?.branch;
        if (state.cwd !== cwd) return;
      }
      recordPlace(state, place, superBranch);
      recentRoot = place.root;
      toolTouched = true;
    };
    while (queue.length > 0) {
      await consumeOne(queue.shift() as string);
    }
    if (!recentRoot) {
      if (hadQueued) {
        // Every queued probe failed (scratch files outside any repository): the agent has not
        // moved. Do not seed or shift the current place on a failed probe.
        if (!(Array.isArray(state.envPlaces) && state.envPlaces.length > 0)) return false;
        recentRoot = state.envRecentRoot;
      } else if (state.envRecentRoot) {
        // No path signal this flush: re-read where the agent last was — a bare `git checkout`
        // there must be seen, and the header must not drift back to the session's checkout.
        const place = await probeCached(state.envRecentRoot);
        if (state.cwd !== cwd) return false;
        if (place) {
          recordPlace(state, place);
          recentRoot = place.root;
        }
      } else if (!(Array.isArray(state.envPlaces) && state.envPlaces.length > 0) && sessionPlace) {
        // Only the very first resolve seeds the set with the session's own place. Later turns
        // start empty on purpose: the session checkout is the display baseline, not a place
        // this turn touched.
        recordPlace(state, sessionPlace);
        recentRoot = sessionPlace.root;
      }
      if (!recentRoot) return false;
    }
    // Re-read the rest of the turn's set (cached reads are fine — the probes were the fresh ones).
    const list: EnvPlace[] = state.envPlaces;
    for (const entry of list) {
      if (entry.root === recentRoot) continue;
      const again = await gitPlaceOf(entry.root);
      if (!again) continue;
      entry.branch = again.branch;
      entry.worktree = again.worktree;
      if (again.superproject) {
        entry.superproject = again.superproject;
        entry.superBranch = (await gitPlaceOf(again.superproject))?.branch ?? entry.superBranch;
      } else {
        delete entry.superproject;
        delete entry.superBranch;
      }
    }
    // Tools that landed during the re-reads: consume them too, in order, before this flush ends.
    while (queue.length > 0) {
      await consumeOne(queue.shift() as string);
    }
    // The turn moved on (a new cwd) while the probes ran: this answer describes an old turn.
    if (state.cwd !== cwd) return false;
    if (toolTouched && recentRoot) {
      state.envRecentRoot = recentRoot;
      if (state.sessionId) rememberEnvProbeRoot(state.sessionId, recentRoot);
    }
    const setChanged = JSON.stringify(state.envPlaces ?? []) !== before;
    return projectPlaces(state, sessionRoot, recentRoot) || setChanged;
  } catch {
    return false;
  }
}

/**
 * Note one tool call for the environment line, re-reading the placement shortly after.
 *
 * Every working directory the tools name is queued (`envProbeDirs`), so a burst that touches two
 * repositories records both rather than only the last. Debounced per state so the burst costs one
 * probe pass, and a finished command (which may have been `git checkout`) is seen within
 * {@link ENV_REFRESH_DEBOUNCE_MS}. `onChange` redraws.
 */
export function noteToolPlace(state: any, name: unknown, args: any, onChange?: () => void): void {
  if (!state || !state.cwd) return;
  const dir = workDirOfTool(name, args, state.cwd);
  if (dir) {
    state.envProbeDir = dir;
    // The queue keeps every event in order, repeats included (A→B→A): the flush probes each in
    // turn (git answers cached per pass) so the final place is the true last touch, while the
    // recorded set dedupes by root in first-touch order.
    const queue: string[] = Array.isArray(state.envProbeDirs) ? state.envProbeDirs : (state.envProbeDirs = []);
    queue.push(dir);
    while (queue.length > ENV_PLACES_LIMIT * 4) queue.shift();
  }
  if (state.envRefreshTimer) clearTimeout(state.envRefreshTimer);
  const timer: any = setTimeout(() => {
    state.envRefreshTimer = undefined;
    void flushEnvPlace(state, onChange);
  }, ENV_REFRESH_DEBOUNCE_MS);
  timer.unref?.();
  state.envRefreshTimer = timer;
}

/**
 * Run the refresh now — the turn is ending, and the terminal card must show where the work landed,
 * not where it was a debounce ago. A flush already in flight is joined, not duplicated: it drains
 * the probe queue, so directories noted after it started are still covered by the same promise.
 */
export function flushEnvPlace(state: any, onChange?: () => void): Promise<boolean> {
  if (state?.envRefreshTimer) {
    clearTimeout(state.envRefreshTimer);
    state.envRefreshTimer = undefined;
  }
  if (state?.envFlushInFlight) {
    return state.envFlushInFlight.then((changed: boolean) => {
      if (changed && typeof onChange === 'function') {
        try {
          onChange();
        } catch {
          // A redraw hiccup is the renderer's to report.
        }
      }
      return changed;
    });
  }
  const task = refreshEnvPlace(state)
    .then((changed) => {
      if (changed && typeof onChange === 'function') {
        try {
          onChange();
        } catch {
          // A redraw hiccup is the renderer's to report, not the reply's to fail on.
        }
      }
      return changed;
    })
    .finally(() => {
      if (state) state.envFlushInFlight = undefined;
    });
  if (state) state.envFlushInFlight = task;
  return task;
}
