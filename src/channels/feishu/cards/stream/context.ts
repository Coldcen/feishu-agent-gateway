/**
 * The compact context row shared by opening, live updates, adoption, and recovery.
 *
 * Kept in a leaf module because the element id and single-element renderer are reply-delivery
 * internals. The public card surface exposes only {@link contextElements}.
 *
 * The header is one element with two rows, in a deliberate hierarchy:
 *
 * 1. **Identity** — engine badge, run-mode tag, session title (`muted`). What a reader needs before
 *    reading the answer: who answered and whether the turn could change code.
 * 2. **Environment** — workspace and git branch (`faint`, the theme's lightest weight), each led by a
 *    14px glyph. Where the work landed. The workspace used to be the boldest thing on the line,
 *    which was exactly backwards.
 *
 * **Why a column layout rather than images inside the markdown.** Feishu's card markdown has no
 * image sizing: `![](image_key)` renders as a block image across the card's whole width, so an
 * inline glyph becomes a giant picture. The supported form — used by the model row at the card's
 * foot — is an `img` element with an explicit `size`, inside a column. One element either way, so
 * the reply's single context slot and its streaming patches are untouched.
 *
 * @module src/channels/feishu/cards/stream/context
 */

import { engineDisplayName, engineOfSession, engineShortName, engineTagColor } from '../../../../engines/catalog.js';
import { ACTION_FEED_PIN } from '../design/actions.js';
import { escapeMarkdown, faint, md, muted, textTag, vendorImg } from '../design/primitives.js';
import { clampToColumns, layoutProfileFor } from '../process/shared.js';
import { processHeader } from '../process/summary.js';
import { COLOR_FILL } from '../design/tokens.js';

/** The header element: identity row, then the environment row. */
export const CONTEXT_ELEMENT_ID = 'context';

/**
 * Non-default run modes and how the header tags them. Plan / Spec / read-only are amber: the turn
 * will not change code, which is the one surprise a reader has to see before reading the answer.
 * Full access is red because it is the opposite surprise.
 */
const MODE_TAGS: Record<string, { label: string; color: string }> = {
  plan: { label: 'Plan', color: 'orange' },
  spec: { label: 'Spec', color: 'orange' },
  ask: { label: 'Ask', color: 'neutral' },
  'read-only': { label: '只读', color: 'orange' },
  'agent-full-access': { label: '全权限', color: 'red' },
};

/** The `text_tag` for a session's non-default mode, or `''` for the default / unknown mode. */
function modeTag(mode?: string): string {
  const profile = String(mode ?? '').startsWith('permission-profile:') ? String(mode).slice('permission-profile:'.length) : '';
  if (profile) return `${textTag(`权限 · ${profile.slice(0, 16)}`, 'blue')} `;
  const entry = mode ? MODE_TAGS[String(mode).toLowerCase()] : undefined;
  return entry ? `${textTag(entry.label, entry.color)} ` : '';
}

/**
 * One header glyph — the folder or the git-branch mark — at the notation row's own height.
 *
 * An unresolved key renders as nothing: the words carry the meaning, the icon only carries weight,
 * and a card must never wait on an upload.
 */
function glyph(key: unknown): any {
  const imageKey = typeof key === 'string' && /^img_[a-z0-9_-]+$/i.test(key) ? key : '';
  return vendorImg(imageKey, '14px 14px');
}

/** The last path segment of a directory, on either separator (card modules stay free of `node:`). */
function lastSegment(dir: string): string {
  return dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
}

/** Trailing separators off, so `/a/b/` and `/a/b` compare equal. */
function trimRoot(dir: unknown): string {
  return typeof dir === 'string' ? dir.trim().replace(/[\\/]+$/, '') : '';
}

/**
 * The path of `root` inside its superproject checkout (`src/main/python`), or its last segment when
 * it is not actually inside. Git's own `--show-superproject-working-tree` decides membership, never
 * a path-prefix guess: a submodule can be relocated, and a sibling directory proves nothing.
 */
function insidePath(root: string, superproject: string): string {
  if (superproject && root.startsWith(`${superproject}/`)) return root.slice(superproject.length + 1);
  return lastSegment(root);
}

/**
 * The worked-in checkouts as the header groups them.
 *
 * A submodule belongs to its superproject's group — editing `dataflow` and its `python` submodule in
 * one turn is one workspace (the pointer commit ties them together), not two places. Everything else
 * is its own group. Groups and the places within them keep first-touch order: rows appear in the
 * order the work happened, and a submodule-only visit still names its superproject.
 */
type EnvGroup = { root: string; places: any[] };

function envGroupsOf(state: any, workRoot: string): EnvGroup[] {
  const raw = Array.isArray(state.envPlaces) ? state.envPlaces : [];
  const places = raw
    .filter((place: any) => place && trimRoot(place.root))
    .map((place: any) => ({ ...place, root: trimRoot(place.root), superproject: trimRoot(place.superproject) }));
  // Older states (and the single-place tests) carry only the projection: rebuild one place from it.
  if (places.length === 0 && workRoot) {
    places.push({ root: workRoot, branch: state.branch, worktree: state.worktree === true, superproject: '' });
  }
  const groups: EnvGroup[] = [];
  const byRoot = new Map<string, EnvGroup>();
  for (const place of places) {
    const key = place.superproject || place.root;
    let group = byRoot.get(key);
    if (!group) {
      group = { root: key, places: [] };
      byRoot.set(key, group);
      groups.push(group);
    }
    group.places.push(place);
  }
  return groups;
}

/**
 * Whether a group is the session's own checkout.
 *
 * With the session cwd known, git roots decide. Without it (previews, older callers) the legacy
 * signal decides: `workRoot` names a place the agent moved to, so a group rooted there — or holding
 * a submodule of the session — is not home; a projection with no `workRoot` is the session itself.
 */
function groupInSession(group: EnvGroup, sessionRoot: string, workRoot: string): boolean {
  if (sessionRoot) return group.root === sessionRoot;
  if (workRoot) return group.root !== workRoot && !group.places.some((p: any) => p.superproject);
  return !group.places.some((p: any) => p.superproject);
}

/**
 * One group's inline environment cells (single-place groups only): folder, branch, relation tag.
 *
 * The tag says how this group relates to the session's checkout:
 * - the session's own checkout → none (a session opened in a worktree keeps its neutral 「worktree」);
 * - a different checkout → amber: 「worktree」 for a linked worktree, 「其他仓库」 otherwise.
 *
 * Multi-place groups never come here — they render inside {@link envPanel}, whose captions carry
 * the relation in words instead of a tag.
 */
function groupCellRows(group: EnvGroup, sessionRoot: string, workRoot: string, state: any, icons: any, profile: any, compact: boolean): { head: any[]; tag: any[] } {
  const lead = group.places[0];
  const inSession = groupInSession(group, sessionRoot, workRoot);
  const wsBudget = profile.maxEnvWorkspaceChars ?? 18;
  const brBudget = profile.maxEnvBranchChars ?? 14;
  const folderName = inSession && !sessionRoot ? String(state.workspace ?? '') || lastSegment(group.root) : lastSegment(group.root);
  const folderText = clampToColumns(folderName, compact ? Math.min(wsBudget, 14) : wsBudget);
  const branchText = clampToColumns(String(lead.branch ?? '').replace(/\s+/g, '-'), brBudget);
  let tag = '';
  if (!inSession) {
    tag = textTag(lead.worktree ? 'worktree' : '其他仓库', 'orange');
  } else if (lead.worktree === true) {
    tag = textTag('worktree', 'neutral');
  }
  const head = envCells([
    [glyph(icons.folder), folderText ? faint(escapeMarkdown(folderText)) : ''],
    [glyph(icons['git-branch']), branchText ? faint(escapeMarkdown(branchText)) : ''],
  ]);
  return { head, tag: envCells([[undefined, tag]]) };
}

/**
 * The multi-place environment: ONE collapsible panel, every branch under an ownership caption.
 *
 * Why a panel and not stacked rows: four unlabelled lines (`branch / › path / branch`) are a
 * private notation — a reader who did not design them cannot tell which branch belongs to which
 * checkout, and it reads as a bug. The panel collapsed says the structure in one line
 * (「主仓库 + 1 个子模块」); expanded, each branch is introduced by words (「主仓库 dataflow · 分支」,
 * 「子模块 src/main/python · 分支」). Expand/collapse is client-local — no callback, and streaming
 * patches replace the whole context element without touching the panel's own state machinery.
 *
 * Values are never clamped here: each rides a weighted column that wraps instead of clipping
 * (clamping `feature/chuan.gan/unify-stage3-filter-manifest` to `…nify-stage3-filter-manifest`
 * names nothing — the tail is the identifying part).
 *
 * The panel starts collapsed. `syncSlot` refuses to patch a collapsed panel mid-stream (Feishu
 * Desktop's height-lock bug), which is fine: the collapsed header's summary is derived from the
 * same state, and the terminal write rebuilds the whole card anyway.
 */
function envPanel(groups: EnvGroup[], sessionRoot: string, workRoot: string, state: any, icons: any): any {
  const lines: any[] = [];
  let subCount = 0;
  let repoCount = 0;
  let foreignCount = 0;
  let hasParent = false;
  const caption = (text: string, first: boolean) =>
    md(faint(escapeMarkdown(text)), { size: 'notation', margin: first ? '0px' : '4px 0px 0px 0px' });
  const branchLine = (branch: string) => ({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '6px',
    vertical_align: 'center',
    columns: envWrapCells([[glyph(icons['git-branch']), faint(escapeMarkdown(branch))]]),
  });
  for (const group of groups) {
    const inSession = groupInSession(group, sessionRoot, workRoot);
    const parentPlace = group.places.find((p: any) => p.root === group.root);
    const lead = parentPlace ?? group.places[0];
    const subs = parentPlace ? group.places.filter((p: any) => p !== parentPlace) : group.places;
    const folder = inSession && !sessionRoot ? String(state.workspace ?? '') || lastSegment(group.root) : lastSegment(group.root);
    // The group's relation, in words. A group holding submodules of the session's checkout is
    // still the session's project (「主仓库」); a genuinely different checkout says
    // 「其他仓库」/「worktree」 — the amber warning's information, carried by text since a panel
    // caption has no tag colour.
    const touchesSessionSub = subs.length > 0 && (sessionRoot
      ? subs.some((p: any) => p.superproject === sessionRoot)
      : subs.some((p: any) => p.superproject));
    const foreign = !inSession && !touchesSessionSub;
    const relation = foreign ? (lead.worktree ? 'worktree' : '其他仓库') : '主仓库';
    // A group holding submodules is already counted by `hasParent`, whether or not the parent
    // itself was touched; only a plain single-checkout group counts as a repo row.
    if (group.places.some((p: any) => p.superproject) || group.places.some((p: any) => p.root === group.root && group.places.length > 1)) hasParent = true;
    else repoCount += 1;
    if (foreign) foreignCount += 1;
    subCount += subs.length;
    const parentBranch = String(
      (parentPlace ? parentPlace.branch : lead.superBranch) ?? (parentPlace || !lead.superproject ? lead.branch : '') ?? '',
    ).replace(/\s+/g, '-');
    lines.push(caption(`${relation} ${folder}${parentBranch ? ' · 分支' : ''}`, lines.length === 0));
    if (parentBranch) lines.push(branchLine(parentBranch));
    for (const sub of subs) {
      const label = insidePath(sub.root, group.root);
      const subBranch = String(sub.branch ?? '').replace(/\s+/g, '-');
      lines.push(caption(`子模块 ${label}${subBranch ? ' · 分支' : ''}`, false));
      if (subBranch) lines.push(branchLine(subBranch));
    }
  }
  const parts: string[] = [];
  if (hasParent || repoCount > foreignCount) parts.push('主仓库');
  if (subCount > 0) parts.push(`${subCount} 个子模块`);
  if (foreignCount > 0) parts.push(`${foreignCount} 个其他位置`);
  const summary = parts.join(' + ') || `${groups.length} 个位置`;
  return {
    tag: 'collapsible_panel',
    expanded: false,
    background_color: COLOR_FILL,
    header: processHeader({ lead: '工作位置', summary }),
    vertical_spacing: '2px',
    padding: '6px 8px 6px 8px',
    margin: '0px 0px 0px 0px',
    elements: lines,
  };
}

/** Like {@link envCells}, but the text column is weighted: over-long content wraps instead of clipping. */
function envWrapCells(entries: Array<[any, string]>): any[] {
  const cells: any[] = [];
  for (const [icon, text] of entries) {
    if (!text) continue;
    if (icon) cells.push({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [icon] });
    cells.push({ tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [md(text, { size: 'notation', margin: '0px' })] });
  }
  return cells;
}

/** A value with its glyph, as the columns the card's layout expects. */
function envCells(entries: Array<[any, string]>): any[] {
  const cells: any[] = [];
  for (const [icon, text] of entries) {
    if (!text) continue;
    if (icon) cells.push(icon);
    cells.push(md(text, { size: 'notation', margin: '0px' }));
  }
  return cells.map((element) => ({
    tag: 'column',
    width: 'auto',
    vertical_align: 'center',
    elements: [element],
  }));
}

/**
 * The card's header: which engine, which run mode, which conversation — then which workspace and
 * branch, one row below and one weight lighter.
 *
 * The session title is generated by the conversation engine's model from the first substantive request.
 * It is independent of the Feishu group name, which belongs exclusively to the group's users.
 *
 * @param {{workspace?: string, workRoot?: string, worktree?: boolean, branch?: string, iconKeys?: Record<string, string>, sessionTitle?: string, sessionId?: string, engine?: string, mode?: string, clientType?: string}} [state]
 */
export function contextElement(state: any = {}) {
  // **The place the agent works, not only the place the session was opened.** A tool that named a
  // sibling worktree (or another repository) moves the folder to that checkout's name; the session's
  // workspace stays the default. See `bridge/session/env-line.js`.
  const workRoot = typeof state.workRoot === 'string' ? state.workRoot.trim() : '';
  // The session's git root, not its cwd: a session opened in a repository subdirectory still has
  // the whole checkout as home. Fall back to cwd for callers that never resolved the root.
  const sessionRoot = trimRoot(state.envSessionRoot) || trimRoot(state.cwd);
  const groups = envGroupsOf(state, workRoot);
  const workspace = String(state.workspace ?? '').replace(/\s+/g, ' ').trim();
  const branch = String(state.branch ?? '').replace(/\s+/g, '-').trim();
  const profile = layoutProfileFor(state.clientType);
  const sessionTitle = clampToColumns(
    String(state.sessionTitle ?? ''),
    profile.maxContextTitleChars ?? 42,
  );
  if (!workspace && !sessionTitle && !branch && groups.length === 0) return undefined;

  // The session id prefix is the engine that is actually answering. A workspace listing that omits
  // `engine` used to be stamped `dsh`, and preferring that field painted Cursor sessions as DSH.
  const sessionId = typeof state.sessionId === 'string' ? state.sessionId.trim() : '';
  const explicit = typeof state.engine === 'string' ? state.engine.trim().toLowerCase() : '';
  const rawEngine = sessionId.includes(':') ? engineOfSession(sessionId) : explicit;
  const isMobile = state.clientType === 'mobile';
  const engineLabel = rawEngine
    ? isMobile
      ? engineShortName(rawEngine)
      : engineDisplayName(rawEngine)
    : '';
  const engineBadge = engineLabel
    ? `${textTag(escapeMarkdown(engineLabel), engineTagColor(rawEngine) ?? 'neutral')} `
    : '';

  // Row 1 — identity. A title that merely repeats the workspace says nothing the row below hasn't.
  const envFolderName = groups.length > 0
    ? (groupInSession(groups[0], sessionRoot, workRoot)
        ? workspace || lastSegment(groups[0].root)
        : lastSegment(groups[0].root))
    : workspace;
  const title =
    sessionTitle && sessionTitle.toLowerCase() !== String(envFolderName).toLowerCase()
      ? muted(escapeMarkdown(sessionTitle))
      : '';
  const identity = `${engineBadge}${modeTag(state.mode)}${title}`.trim();

  // Row 2+ — environment: the faintest weight, glyphs at the text's own size, values budgeted per
  // client so a phone never squeezes a branch name into a single character per line. One row per
  // worked-in group (two at most; the rest fold into a `+N` cell) — a turn that touched two
  // repositories shows both, and a submodule rides on its superproject's row.
  const icons = state.iconKeys ?? {};
  const compact = state.clientType === 'mobile';
  const envRowOf = (cells: any[]) => ({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '6px',
    vertical_align: 'center',
    columns: cells,
  });
  let envRows: any[] = [];
  if (groups.length > 0) {
    // One worked-in group renders inline; a group with submodules, or two or more groups, fold
    // into ONE collapsible panel. (`places.length` counts the submodule-only visit too: its lead
    // IS the submodule, so comparing against it would call it a single place.) Stacked unlabelled
    // lines ("branch / › path / branch") read as a rendering bug to anyone who did not design
    // them — inside the panel every branch gets an ownership caption instead, and the collapsed
    // header states the structure ("主仓库 + 1 个子模块") without spending four rows.
    const hasSubs = groups.some((g) => g.places.some((p: any) => p.superproject));
    const multi = groups.length > 1 || hasSubs;
    if (multi) {
      envRows = [envPanel(groups, sessionRoot, workRoot, state, icons)];
    } else {
      const group = groups[0];
      const { head, tag } = groupCellRows(group, sessionRoot, workRoot, state, icons, profile, compact);
      envRows.push(envRowOf([...head, ...tag]));
    }
  } else {
    const cells = envCells([
      [glyph(icons.folder), workspace ? faint(escapeMarkdown(clampToColumns(workspace, profile.maxEnvWorkspaceChars ?? 18))) : ''],
      [glyph(icons['git-branch']), branch ? faint(escapeMarkdown(clampToColumns(branch, profile.maxEnvBranchChars ?? 14))) : ''],
      [undefined, state.worktree === true ? textTag('worktree', 'neutral') : ''],
    ]);
    if (cells.length) envRows = [envRowOf(cells)];
  }

  const identityRow = md(identity || ' ', { size: 'notation', margin: '0px' });

  // The reader's own feed-pin toggle, at the identity row's right end. A real button (not an
  // icon in markdown) so the click reaches the action router; icon-only, the one control on this
  // otherwise decorative header. Pinned = filled blue pin, unpinned = grey outline. It rides the
  // identity row so a pin-only patch can replace that one markdown element's row without touching
  // the environment rows below (which may have moved on since the card was rendered).
  const pinned = state.feedPinned === true;
  const identityWithPin = {
    tag: 'column_set',
    element_id: IDENTITY_ROW_ELEMENT_ID,
    flex_mode: 'none',
    horizontal_spacing: '4px',
    vertical_align: 'center',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        elements: [identityRow],
      },
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [feedPinButton(pinned, state.conversationKey)],
      },
    ],
  };

  return {
    tag: 'column_set',
    element_id: CONTEXT_ELEMENT_ID,
    flex_mode: 'none',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        // The rows are one block: 2px, not the container default of 8px, which would read as
        // unrelated lines.
        vertical_spacing: '2px',
        elements: [identityWithPin, ...envRows],
      },
    ],
    margin: '0px 0px 6px 0px',
  };
}

/** The identity row's own id. */
const IDENTITY_ROW_ELEMENT_ID = 'ctx_identity';

/**
 * The pin toggle button: filled blue when pinned, grey outline when not.
 *
 * **No per-render nonce here.** The header is re-rendered on every streaming frame and its JSON is
 * the fingerprint that decides whether a patch is sent; a fresh nonce each render would make every
 * frame "changed" and patch the context forever. The click dedupe this button does need is covered
 * by the alternating `on` value (pin→unpin→pin differs each click) and by the handler reading the
 * chat's live state rather than the value.
 */
function feedPinButton(pinned: boolean, conversationKey?: string) {
  return {
    tag: 'button',
    type: 'text',
    size: 'small',
    width: 'default',
    icon: { tag: 'standard_icon', token: pinned ? 'pin_filled' : 'pin_outlined', color: pinned ? 'blue' : 'grey' },
    hover_tips: { tag: 'plain_text', content: pinned ? '取消消息列表置顶' : '置顶到消息列表（即时提醒）' },
    behaviors: [
      { type: 'callback', value: { action: ACTION_FEED_PIN, ck: conversationKey, on: pinned ? 0 : 1 } },
    ],
  };
}

/** Public list-shaped form used by card builders and preview tooling. */
export function contextElements(state: any = {}) {
  const element = contextElement(state);
  return element ? [element] : [];
}
