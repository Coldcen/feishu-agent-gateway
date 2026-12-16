/**
 * The discrete sections under the work log: what changed, who was asked, what was learned.
 *
 * One part of the process panel; the entry point is `../process.js`, which re-exports the public names
 * and nothing else — the split is an implementation detail, not a wider API.
 *
 * @module src/channels/feishu/cards/process/detail
 */

import { escapeMarkdown, faint, plain, tone } from '../design/primitives.js';
import { formatWorkspacePath } from '../stream/toolview.js';

import { duration, layoutProfileFor } from './shared.js';

const MAX_INTERACTIONS = 8;

const MAX_SKILLS = 6;

const MAX_DEGRADATIONS = 4;

/** A section heading: bold title, an optional grey count on the same line, then the rows. */
function section(title, lines, chip) {
  const header = chip ? `**${title}** <font color='sc_faint'>${chip}</font>` : `**${title}**`;
  return lines.length ? [header, lines.join('\n')].join('\n') : '';
}

/**
 * Things that happened to the turn rather than inside it — a follow-up, a retry, a context fold.
 *
 * Each of these is **an explanation for a pause**, and a pause with no explanation is what a reader
 * away from their desk reads as a hang. They get one muted line each, and nothing more: the point is to
 * account for the time, not to report the event.
 *
 * Ordered oldest first, because they are the narrative the work log then continues.
 *
 * @param {{steering?: object[], retries?: string[], compactions?: number[], modelApply?: string, clientType?: string}} state
 */
export function noticeLines(state: any = {}) {
  const isMobile = state.clientType === 'mobile';
  const isPc = state.clientType === 'pc';
  const maxSteer = isPc ? 80 : isMobile ? 24 : 46;
  const maxRetry = isPc ? 84 : isMobile ? 26 : 40;
  const lines: any[] = [];
  if (state.modelApply) {
    lines.push(faint(`⚠ 模型未切换 · ${plain(state.modelApply, maxRetry)}`));
  }
  for (const entry of state.steering ?? []) {
    if (entry?.queued) continue;
    const said = plain(entry?.text, maxSteer);
    lines.push(faint(`⚡ 你插话「${said}」，已并入本轮`));
  }
  const retries = state.retries ?? [];
  if (retries.length) {
    // The reason matters more than the count: "retried 3 times" explains nothing, "retried: 429" does.
    lines.push(faint(`↻ 模型重试 ${retries.length} 次 · ${plain(retries.at(-1), maxRetry)}`));
  }
  const compactions = state.compactions ?? [];
  if (compactions.length) {
    const total = compactions.reduce((sum, value) => sum + (Number(value) || 0), 0);
    lines.push(faint(`⊘ 压缩上下文 ${Math.round(total / 1000)}K tokens · 折叠了较早的内容`));
  }
  return lines;
}

/**
 * Compute changed `-`/`+` lines between `oldRaw` and `newRaw`, stripping unchanged context
 * lines both at the boundaries and inside the middle of an edit block via LCS.
 *
 * @param {string | undefined} oldRaw
 * @param {string | undefined} newRaw
 */
function diffTextPair(oldRaw, newRaw) {
  const oldLines = typeof oldRaw === 'string' && oldRaw.length > 0 ? oldRaw.split(/\r?\n/) : [];
  const newLines = typeof newRaw === 'string' && newRaw.length > 0 ? newRaw.split(/\r?\n/) : [];

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  const clip = (line) => {
    const clean = String(line ?? '').replace(/```/g, "'''");
    return clean.length > 86 ? `${clean.slice(0, 85)}…` : clean;
  };

  const m = oldMid.length;
  const n = newMid.length;
  if (m > 0 && n > 0 && m * n <= 16_384) {
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldMid[i] === newMid[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }
    let i = 0;
    let j = 0;
    let addedCount = 0;
    let deletedCount = 0;
    const diffLines: any[] = [];
    while (i < m || j < n) {
      if (i < m && j < n && oldMid[i] === newMid[j]) {
        i += 1;
        j += 1;
      } else if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) {
        deletedCount += 1;
        diffLines.push(`-${clip(oldMid[i])}`);
        i += 1;
      } else {
        addedCount += 1;
        diffLines.push(`+${clip(newMid[j])}`);
        j += 1;
      }
    }
    return { added: addedCount, deleted: deletedCount, diffLines };
  }

  const diffLines: any[] = [
    ...oldMid.map((l) => `-${clip(l)}`),
    ...newMid.map((l) => `+${clip(l)}`),
  ];
  return {
    added: newMid.length,
    deleted: oldMid.length,
    diffLines,
  };
}

/**
 * Pick up to `maxLines` from a list of `-`/`+` diff lines, preferring the latest changes
 * while keeping `-` and `+` balanced when both exist.
 *
 * @param {string[]} lines
 * @param {number} [maxLines]
 */
function pickDiffLines(lines, maxLines = 6) {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  if (lines.length <= maxLines) return lines.join('\n');
  const windowLines = lines.slice(-Math.max(maxLines * 3, 18));
  const minusIdx: any[] = [];
  const plusIdx: any[] = [];
  for (let i = 0; i < windowLines.length; i += 1) {
    if (windowLines[i].startsWith('-')) minusIdx.push(i);
    else if (windowLines[i].startsWith('+')) plusIdx.push(i);
  }
  if (minusIdx.length === 0 || plusIdx.length === 0) {
    return windowLines.slice(-maxLines).join('\n');
  }
  const half = Math.floor(maxLines / 2);
  const chosen = new Set<any>([
    ...minusIdx.slice(-Math.min(minusIdx.length, Math.max(half, maxLines - plusIdx.length))),
    ...plusIdx.slice(-Math.min(plusIdx.length, Math.max(maxLines - half, maxLines - minusIdx.length))),
  ]);
  return windowLines
    .filter((_, idx) => chosen.has(idx))
    .slice(-maxLines)
    .join('\n');
}

/** Cache of measured diffs keyed by the `tool.args` object reference. */
const toolDiffCache = new WeakMap();

/**
 * Extract line counts and a compact unified diff snippet from an `edit`, `multi_edit`, `write`,
 * or `apply_patch` tool's arguments. Returns `undefined` when only the path is known.
 */
function extractToolDiff(tool) {
  const args = tool?.args;
  if (!args || typeof args !== 'object') return undefined;
  if (toolDiffCache.has(args)) return toolDiffCache.get(args);
  const computed = computeToolDiff(args);
  toolDiffCache.set(args, computed);
  return computed;
}

function computeToolDiff(args) {

  if (Array.isArray(args.edits) && args.edits.length > 0) {
    let totalAdd = 0;
    let totalDel = 0;
    const allLines: any[] = [];
    for (const item of args.edits) {
      if (!item || typeof item !== 'object') continue;
      const o = item.old_string ?? item.oldText ?? item.old_str;
      const n = item.new_string ?? item.newText ?? item.new_str;
      if (typeof o !== 'string' && typeof n !== 'string') continue;
      const res = diffTextPair(o, n);
      totalAdd += res.added;
      totalDel += res.deleted;
      allLines.push(...res.diffLines);
    }
    if (totalAdd === 0 && totalDel === 0 && allLines.length === 0) return undefined;
    return {
      added: totalAdd,
      deleted: totalDel,
      diff: pickDiffLines(allLines, 6),
    };
  }

  const rawPatch = typeof args.patch === 'string' ? args.patch : typeof args.diff === 'string' ? args.diff : undefined;
  const oldRaw = args.old_string ?? args.oldText ?? args.old_str;
  const newRaw =
    args.new_string ?? args.newText ?? args.new_str ?? args.content ?? args.contents ?? args.file_text;
  if (typeof oldRaw !== 'string' && typeof newRaw !== 'string') {
    if (typeof rawPatch === 'string' && rawPatch.trim()) {
      let added = 0;
      let deleted = 0;
      const patchLines: any[] = [];
      for (const rawLine of rawPatch.split(/\r?\n/)) {
        if ((rawLine.startsWith('+') && !rawLine.startsWith('+++')) || (rawLine.startsWith('-') && !rawLine.startsWith('---'))) {
          if (rawLine.startsWith('+')) added += 1;
          else deleted += 1;
          const clean = rawLine.replace(/```/g, "'''");
          patchLines.push(clean.length > 88 ? `${clean.slice(0, 87)}…` : clean);
        }
      }
      if (added > 0 || deleted > 0) {
        return { added, deleted, diff: pickDiffLines(patchLines, 6) };
      }
    }
    return undefined;
  }

  const { added, deleted, diffLines } = diffTextPair(oldRaw, newRaw);
  return {
    added,
    deleted,
    diff: pickDiffLines(diffLines, 6),
  };
}

function normalizeWorkspacePath(raw, cwd?: string) {
  if (!raw) return '';
  return formatWorkspacePath(String(raw), { cwd }) ?? '';
}

export function compactChangePath(raw, maxChars = 48, cwd?: string) {
  const clean = formatWorkspacePath(raw ? String(raw) : '', { cwd, maxColumns: maxChars });
  if (!clean) return '（未知文件）';
  return clean;
}

/**
 * The files a turn touched, from the calls that touched them.
 *
 * Used when the Host's own change summary is unavailable: this channel still watched every `edit` and
 * `write`, and their own detail line names the file. When the tool arguments carry `old_string`/`new_string`
 * or `content`, exact line counts and a compact diff preview are computed; otherwise names only are printed.
 *
 * @param {object[]} [tools]
 * @param {string} [cwd]
 * @returns {{files: object[], total: number, added?: number, deleted?: number} | undefined}
 */
export function observedChanges(tools: any = [], cwd?: string) {
  const files: any[] = [];
  const byPath = new Map<any, any>();
  let hasCounts = false;
  let totalAdded = 0;
  let totalDeleted = 0;
  let editOrder = 0;

  for (const tool of tools) {
    const toolName = String(tool?.name ?? '');
    if (toolName === 'present' && Array.isArray(tool?.args?.files)) {
      for (const item of tool.args.files) {
        const chosenPath = typeof item === 'string' ? item.trim() : String(item?.path ?? '').trim();
        const rawPath = normalizeWorkspacePath(chosenPath, cwd);
        if (!rawPath) continue;
        let entry = byPath.get(rawPath);
        if (!entry) {
          entry = { path: rawPath, binary: true };
          byPath.set(rawPath, entry);
          files.push(entry);
        } else if (entry.removed) {
          delete entry.removed;
        }
        editOrder += 1;
        Object.defineProperty(entry, '_lastEditOrder', {
          value: editOrder,
          writable: true,
          configurable: true,
          enumerable: false,
        });
        Object.defineProperty(entry, '_presented', {
          value: true,
          writable: true,
          configurable: true,
          enumerable: false,
        });
      }
      continue;
    }
    if (!TOUCHING_TOOLS.has(toolName)) continue;
    // The detail line is `<path>` for an edit and `<path> → <summary>` for a write; the path is what
    // the section is for. Prefer `tool.args` when `tool.detail` was truncated with `…`.
    const detailPath = String(tool.detail ?? '').split(' · ')[0].split(' → ')[0].trim();
    const argPath = String(tool?.args?.file_path ?? tool?.args?.path ?? '').trim();
    const chosenPath =
      (detailPath && !detailPath.startsWith('…') && !detailPath.endsWith('…') && !detailPath.includes('/…/') ? detailPath : argPath) ||
      detailPath;
    const rawPath = normalizeWorkspacePath(chosenPath, cwd);
    if (!rawPath) continue;

    const measured = extractToolDiff(tool);
    let entry = byPath.get(rawPath);
    if (!entry) {
      entry = { path: rawPath };
      byPath.set(rawPath, entry);
      files.push(entry);
    }
    if (toolName === 'delete') {
      entry.removed = true;
    } else if (entry.removed) {
      delete entry.removed;
    }
    editOrder += 1;
    Object.defineProperty(entry, '_lastEditOrder', {
      value: editOrder,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    if (measured) {
      hasCounts = true;
      entry.added = (entry.added ?? 0) + measured.added;
      entry.deleted = (entry.deleted ?? 0) + measured.deleted;
      totalAdded += measured.added;
      totalDeleted += measured.deleted;
      if (measured.diff) {
        // Place the latest edit (`measured.diff`) at the tail and pick from the tail so
        // repeated edits on the same file always display the most recent code modification.
        const mergedLines = [entry.diff, measured.diff].filter(Boolean).join('\n').split('\n');
        entry.diff = pickDiffLines(mergedLines, 6);
      }
    }
  }
  if (files.length === 0) return undefined;
  return hasCounts
    ? { files, total: files.length, added: totalAdded, deleted: totalDeleted }
    : { files, total: files.length };
}

/** Tools whose detail line names a file they wrote. */
const TOUCHING_TOOLS = new Set<any>(['edit', 'write', 'delete', 'multi_edit', 'notebook_edit', 'apply_patch']);

/**
 * The turn's one-line verdict.
 *
 * What a reader wants first is not the answer's detail but whether the work went well, and the panel is
 * the only place that knows — so it says it rather than leaving them to infer it from twelve rows.
 *
 * @param {object} state
 * @param {object[]} [state.tools]
 * @param {{files?: object[], total?: number, added?: number, deleted?: number}} [state.changes]
 * @param {boolean} [state.running]
 */
export function verdictLine(_state: any = {}) {
  // The fold already lists each call, and the code block lists the files. A second line such as
  // 「已读取文件，搜索代码，调用工具等」 only repeated that.
  return '';
}


export const faintLine = (text) => faint(text);

/** The summary shown once a turn finished: what ran, how much of it failed, what it cost. */
function overviewSection(state) {
  if (state.tools.length <= 1) return undefined;
  // **Only work that did not finish.** The panel header already prints the tool count and the turn's
  // duration, and a failure is the verdict's line, one line above — so what is left for this line is the
  // one thing neither says: a call that never came back.
  const running = state.tools.filter((tool) => tool.status === 'running').length;
  if (!running) return undefined;
  const parts: any[] = [`${running} 个未完成`];
  const toolMs = state.tools.reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0);
  const suffix = toolMs > 0 ? ` · 工具耗时 ${duration(toolMs)}` : '';
  return faint(`${state.tools.length} 个工具 · ${parts.join(' · ')}${suffix}`);
}

/** One human-in-the-loop round: an approval or a question, and how it settled. */
function interactionTag(status) {
  if (status === 'waiting') return "<text_tag color='orange'>等待确认</text_tag>";
  if (status === 'answered') return "<text_tag color='green'>已回答</text_tag>";
  if (status === 'rejected') return "<text_tag color='red'>已拒绝</text_tag>";
  if (status === 'cancelled') return "<text_tag color='neutral'>已取消</text_tag>";
  return "<text_tag color='neutral'>已过期</text_tag>";
}

function interactionSection(rounds, clientType) {
  if (!rounds?.length) return '';
  const maxTitleChars = clientType === 'pc' ? 96 : clientType === 'mobile' ? 28 : 60;
  const maxRows = clientType === 'mobile' ? 4 : MAX_INTERACTIONS;
  const grouped: any[] = [];
  const byKey = new Map<any, any>();
  let totalRounds = 0;
  for (const round of rounds) {
    const stepCount = Number(round?.repeat) > 0 ? Number(round.repeat) : 1;
    totalRounds += stepCount;
    const title = plain(round?.title, maxTitleChars);
    const key = `${round?.status ?? ''}\0${title}\0${round?.count || 0}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.repeat += stepCount;
    } else {
      const entry = {
        status: round?.status,
        title,
        count: round?.count,
        repeat: stepCount,
      };
      byKey.set(key, entry);
      grouped.push(entry);
    }
  }
  const shown = grouped.slice(0, maxRows);
  const lines = shown.map((round) => {
    const count = round.count > 0 ? ` <font color='sc_muted'>· ${round.count} 项</font>` : '';
    const repeat = round.repeat > 1 ? ` <font color='sc_muted'>×${round.repeat}</font>` : '';
    return `${interactionTag(round.status)} ${round.title}${count}${repeat}`;
  });
  if (grouped.length > shown.length) {
    lines.push(`<font color='sc_muted'>还有 ${grouped.length - shown.length} 类未展示</font>`);
  }
  return section('人机协作', lines, String(totalRounds));
}

function skillsSection(skills, clientType) {
  if (!skills?.used?.length) return '';
  const maxSkills = clientType === 'pc' ? 10 : clientType === 'mobile' ? 3 : MAX_SKILLS;
  const shown = skills.used.slice(0, maxSkills);
  const more = skills.used.length > shown.length ? ` 等 ${skills.used.length} 项` : '';
  return section('使用技能', [`- ${shown.map(escapeMarkdown).join('、')}${more}`], String(skills.used.length));
}

function degradationSection(degradations) {
  if (!degradations?.length) return '';
  const shown = degradations.slice(0, MAX_DEGRADATIONS);
  const lines = shown.map((item) => `- ${escapeMarkdown(item)}`);
  if (degradations.length > shown.length) {
    lines.push(`- 还有 ${degradations.length - shown.length} 条说明未展示`);
  }
  return section('降级说明', lines, String(degradations.length));
}

/**
 * What the turn changed on disk.
 *
 * This is the one thing on the card that no chat-shaped design has a place for, and the thing a
 * person reading a *coding* agent's reply most wants: which files moved and by how much. The Host
 * records it per turn (`workspaceChanges.summary`, announced by a `workspace/changes` session event),
 * so it is reported rather than guessed.
 *
 * Deliberately a summary, not a diff. A unified diff in a Feishu card is unreadable on a phone, and a
 * reader who wants to see the change is going to open the file anyway — what they need here is enough
 * to decide *whether* to.
 *
 * @param {{files?: object[], total?: number, added?: number, deleted?: number}} [summary]
 * @param {{maxFiles?: number, maxDiffBlocks?: number, clientType?: string}} [options]
 */
export function changesSection(summary, options: any = {}) {
  const files = Array.isArray(summary?.files) ? summary.files : [];
  if (files.length === 0) return '';
  const profile = layoutProfileFor(options.clientType);
  const maxFiles = options.maxFiles ?? profile.maxChangedFiles ?? 6;
  const maxPathChars = profile.maxChangePathChars ?? 48;
  const total = summary.total ?? files.length;
  const visibleFiles = files.slice(0, maxFiles);
  const lineCols = profile.lineColumns ?? 100;

  const lines = visibleFiles.map((file) => {
    const rawFilePath = file.display || file.path || '（未知文件）';
    if (file.binary || (!Number.isFinite(file.added) && !Number.isFinite(file.deleted))) {
      const pathLimit = options.clientType === 'pc' ? Math.max(maxPathChars, lineCols - 4) : maxPathChars;
      const name = plain(compactChangePath(rawFilePath, pathLimit), pathLimit);
      return `· ${name}`;
    }
    const added = Number(file.added) || 0;
    const deleted = Number(file.deleted) || 0;
    const statSuffixLen = `+${added} −${deleted}`.length + 4;
    const pathLimit =
      options.clientType === 'pc'
        ? Math.max(40, Math.min(maxPathChars, lineCols - statSuffixLen))
        : maxPathChars;
    const name = plain(compactChangePath(rawFilePath, pathLimit), pathLimit);
    return `· ${name}  ${tone('sc_green', `+${added}`)} ${tone('sc_red', `−${deleted}`)}`;
  });
  if (total > maxFiles) lines.push(faint(`· 另有 ${total - maxFiles} 个文件`));
  // `+41 −12`, the shape every diff in the world uses. **When the source never measured the lines, the
  // header says so instead of going quiet.** The fallback drawn from the turn's own edit calls (see
  // `observedChanges`) produces a list that is otherwise identical to the Host's summary, so a reader
  // had no way to tell 「这轮只改了几行」 from 「行数没取到」 — which is the one question this section exists
  // to answer. Silence read as zero is a confident wrong answer.
  const counted = Number.isFinite(summary.added) || Number.isFinite(summary.deleted);
  const headline = counted
    ? ` · +${summary.added ?? 0} −${summary.deleted ?? 0}`
    : ' · 行数未取到';
  return section('改动', lines, `${total} 个文件${headline}`);
}

/**
 * The discrete detail sections, in the order a reader wants them: what was planned, what needed a
 * human, what actually ran, then the caveats.
 *
 * **The verdict leads**, and `final` *appends* the overview of work that never finished — the one thing
 * neither the header nor the verdict says.
 */
export function processDetailMarkdown(state, options: any = {}) {
  const clientType = state?.clientType ?? options?.clientType;
  const sections: any[] = [];
  // **The verdict leads**, as its own comment always said: whether the run worked, before the breakdown
  // that explains it. The overview used to be pushed first, so a failure was reported twice in a row —
  // once as a count and once as the verdict — with the count arriving before the conclusion.
  const notices = noticeLines(state);
  if (notices.length) sections.push(notices.join('\n'));
  if (state.verdict) sections.push(state.verdict);
  if (options.final) {
    const overview = overviewSection(state);
    if (overview) sections.push(overview);
  }
  // Files are the code block under the answer (`code_changes`), not a second list in this note.
  // The plan is deliberately **not** a section here: it is the spine of the work log above, and
  // listing it twice would show the same three lines in two places on one card.
  const interaction = interactionSection(state.interactions, clientType);
  if (interaction) sections.push(interaction);
  const skills = skillsSection(state.skills, clientType);
  if (skills) sections.push(skills);
  const degradations = degradationSection(state.degradations);
  if (degradations) sections.push(degradations);
  return sections.filter(Boolean).join('\n\n');
}
