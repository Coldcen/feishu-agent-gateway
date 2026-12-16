/**
 * What one tool call should say on the panel.
 *
 * DSH's own conversation view dispatches a **per-tool renderer** by tool name
 * (`conversation.chat.node` → `tool.call.toolview`, keyed by the wire tool name), so a `bash` call
 * shows its command, an `edit` shows the file, a `glob` shows the pattern. This is the Feishu
 * equivalent: one line per tool, chosen by the tool.
 *
 * A generic "first string argument" fallback is what this replaces, and it failed exactly where it
 * mattered: `web_search` carries `queries` as an **array**, `todo_write` carries `todos`,
 * `present` carries `files` — all of which the fallback either skipped or rendered as noise. The
 * tools a coding turn actually leans on now each say the thing a reader is looking for.
 *
 * Detail is one line by design. The panel is a trace, not a transcript: anything longer belongs in
 * the reply, and a row that wraps four times costs the reader the shape of the whole run.
 *
 * @module src/channels/feishu/cards/stream/toolview
 */

import { homedir } from 'node:os';

/**
 * Longest detail line kept, **in display columns** rather than characters.
 *
 * A character count is the wrong unit here and the difference is not cosmetic: a CJK glyph occupies two
 * columns, so a 68-character limit is one line of English and **three lines of Chinese**. That is
 * exactly how a tool row ends up dominating the panel — `ask_user_question` with three questions was
 * wrapping across the whole card.
 *
 * 48 columns is roughly one line in a Feishu bubble on a phone.
 */
const DETAIL_COLUMNS = 48;

/** Columns one character occupies: two for the East Asian wide and fullwidth ranges, one otherwise. */
function columnsOf(text) {
  let columns = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    columns +=
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f64f) ||
      (code >= 0x1f900 && code <= 0x1f9ff)
        ? 2
        : 1;
  }
  return columns;
}

/**
 * Per-tool detail extractors, keyed by wire tool name.
 *
 * Each returns the one argument worth reading, or undefined to fall through.
 */
const EXTRACTORS: Record<string, (args: any, maxCols?: number, cwd?: string) => string | undefined> = {
  bash: (args) => text(args.command) ?? text(args.description),
  background_task: (args) => text(args.description) ?? text(args.command),
  pwsh: (args) => text(args.command) ?? text(args.description),
  exec_command: (args) => text(args.command) ?? text(args.cmd) ?? text(args.description),
  read: (args, maxCols, cwd) =>
    path(args, maxCols, cwd) ??
    list(args.file_paths ?? args.paths, (entry) => compactPath(text(entry), maxCols, cwd)) ??
    list(args.operations, (op) => compactPath(text(op?.path), maxCols, cwd)),
  list_dir: (args, maxCols, cwd) =>
    path(args, maxCols, cwd) ?? compactPath(text(args.target_directory), maxCols, cwd),
  edit: (args, maxCols, cwd) => path(args, maxCols, cwd),
  write: (args, maxCols, cwd) => path(args, maxCols, cwd),
  delete: (args, maxCols, cwd) => path(args, maxCols, cwd),
  multi_edit: (args, maxCols, cwd) => path(args, maxCols, cwd),
  notebook_edit: (args, maxCols, cwd) => path(args, maxCols, cwd),
  glob: (args) => text(args.pattern) ?? text(args.glob_pattern),
  grep: (args) => text(args.pattern),
  lsp: (args, maxCols, cwd) =>
    [text(args.operation ?? args.command), text(args.symbol ?? args.query), path(args, maxCols, cwd)]
      .filter(Boolean)
      .join(' '),
  knowledge: (args, maxCols, cwd) =>
    text(args.query) ?? text(args.search) ?? text(args.operation) ?? path(args, maxCols, cwd),
  introspect: (args) => text(args.query) ?? text(args.topic) ?? text(args.command),
  web_search: (args) => list(args.queries) ?? text(args.searchTerm) ?? text(args.query),
  web_fetch: (args) => text(args.url),
  read_image: (args, maxCols, cwd) => path(args, maxCols, cwd),
  skill: (args) => text(args.name) ?? text(args.skill),
  skills: (args) => text(args.name) ?? text(args.skill),
  present: (args, maxCols, cwd) => list(args.files, (file) => path(file, maxCols, cwd) ?? text(file)),
  // A plan update changes the panel's spine, so the row only needs to say how big the plan is.
  todo_write: (args) => (Array.isArray(args.todos) ? `${args.todos.length} 项` : undefined),
  exit_plan_mode: (args) =>
    text(args.name) ??
    text(args.overview) ??
    (typeof args.plan === 'string' ? text(args.plan.split('\n')[0]) : undefined),
  switch_mode: (args) => text(args.target_mode_id) ?? text(args.mode),
  generate_image: (args, maxCols, cwd) => text(args.description) ?? path(args, maxCols, cwd),
  spawn_teammate: (args) => [text(args.name), text(args.description)].filter(Boolean).join(' · '),
  send_message: (args) => text(args.target),
  team_task_create: (args) => text(args.subject),
  subagent: (args) => text(args.description) ?? text(args.prompt),
  wait_subagents: (args) => agentCountOf(args),
  close_subagents: (args) => agentCountOf(args),
  context_compaction: () => undefined,
  guardian_review: () => undefined,
  workflow: (args) => text(args.description),
  ask_user_question: (args) =>
    list(args.questions, (question) => text(question?.question) ?? text(question?.prompt)),
  schedule_create: (args) => [text(args.title), text(args.when)].filter(Boolean).join(' · '),
  create_goal: (args) => text(args.objective),
  cordis_inspect_query: (args) => [text(args.platform), text(args.provider), text(args.method)].filter(Boolean).join(' · '),
  cordis_inspect_list: () => undefined,
  job_output: (args) => text(args.job_id),
  job_kill: (args) => text(args.job_id),
  interrupt_agent: (args) => text(args.target),
  wait_agent: () => undefined,
};

/**
 * The status line's vocabulary: one phrase per activity, in each of the three tenses.
 *
 * **Mirrored from the Web UI, string for string.** `dsh-client-ui-chat`'s
 * `message.stepProcess.{doing,prepare,done}.*` dictionaries are what a reader sees in the Web app's
 * process line, and the whole point of this table is that the same work reads the same way on both
 * surfaces. It cannot be imported — that package is a bundled browser client and this plugin runs in
 * the Host — so it is copied, with the source named here so the two can be diffed when the vocabulary
 * changes.
 *
 * `thinking` is the odd row: its "preparing" tense belongs to `tools`, because a model that has begun
 * but has not yet emitted a call is preparing to call *something*. That asymmetry is the Web UI's, kept
 * deliberately.
 *
 * @type {Record<string, [doing: string, preparing: string, done: string]>}
 */
const ACTIVITY_PHRASES = {
  thinking: ['正在分析请求', '准备调用工具', '已完成分析'],
  read: ['正在读取文件', '准备读取文件', '已读取文件'],
  readImage: ['正在读取图片', '准备读取图片', '已读取图片'],
  search: ['正在搜索代码', '准备搜索代码', '已搜索代码'],
  write: ['正在写入文件', '准备写入文件', '已写入文件'],
  edit: ['正在编辑文件', '准备编辑文件', '修改了文件'],
  commands: ['正在运行命令', '准备运行命令', '执行了命令'],
  code: ['正在运行代码', '准备运行代码', '运行了代码'],
  webSearch: ['正在搜索网页', '准备搜索网页', '已搜索网页'],
  webFetch: ['正在访问网页', '准备访问网页', '已访问网页'],
  subagents: ['正在协调子智能体', '准备协调子智能体', '已协调子智能体'],
  maintenance: ['正在压缩上下文', '准备压缩上下文', '已压缩上下文'],
  review: ['正在自动审查', '准备自动审查', '已完成审查'],
  plan: ['正在更新计划', '准备更新计划', '更新了计划'],
  questions: ['等待你的操作', '准备提问', '向用户提出了问题'],
  tools: ['正在调用工具', '准备调用工具', '已调用工具'],
};

/**
 * Which activity a tool call belongs to.
 *
 * The same classification the Web UI's `activity()` performs, so 「正在运行命令」 covers the same set of
 * tools on both surfaces. Anything unrecognised is `tools`, which is a true statement rather than a
 * guess.
 *
 * @param {string} name The wire tool name.
 * @returns {keyof typeof ACTIVITY_PHRASES}
 */
export function activityOf(name) {
  const tool = String(name ?? '');
  if (tool === 'read' || tool === 'list_dir' || tool === 'lsp') return 'read';
  if (tool === 'read_image' || tool === 'generate_image') return 'readImage';
  if (tool === 'grep' || tool === 'glob' || tool === 'knowledge' || tool === 'introspect' || tool.endsWith('_inspect') || tool.startsWith('cordis_inspect_')) return 'search';
  if (tool === 'write') return 'write';
  if (tool === 'edit' || tool === 'multi_edit' || tool === 'notebook_edit' || tool === 'delete' || tool === 'apply_patch') return 'edit';
  if (['bash', 'pwsh', 'exec_command', 'write_stdin'].includes(tool) || tool.startsWith('terminal_')) return 'commands';
  if (tool === 'background_task') return 'commands';
  if (tool === 'run_code') return 'code';
  if (tool === 'web_search') return 'webSearch';
  if (tool === 'web_fetch') return 'webFetch';
  if (tool === 'subagent' || tool.startsWith('subagent_')) return 'subagents';
  if (tool === 'wait_subagents' || tool === 'close_subagents') return 'subagents';
  if (tool === 'context_compaction') return 'maintenance';
  if (tool === 'guardian_review') return 'review';
  if (tool === 'think') return 'thinking';
  if (['todo_write', 'create_goal', 'update_goal', 'get_goal', 'exit_plan_mode', 'switch_mode'].includes(tool)) return 'plan';
  if (tool === 'ask_user_question' || tool === 'request_user_input') return 'questions';
  return 'tools';
}

/**
 * The phrase for one activity in one tense.
 *
 * @param {string} kind
 * @param {'doing'|'preparing'|'done'} tense
 */
export function activityPhrase(kind, tense) {
  const row = ACTIVITY_PHRASES[kind] ?? ACTIVITY_PHRASES.tools;
  return row[tense === 'preparing' ? 1 : tense === 'done' ? 2 : 0];
}

/**
 * The one-line summary of a finished turn's work, in the Web UI's shape.
 *
 * Ranked by how many calls of each kind there were, top three, joined with 「，」 — and because nearly
 * every Chinese "done" phrase starts with 「已」, the second one drops its own prefix when the first has
 * it: 「已读取文件，已写入文件」 reads 「已读取文件，写入文件」. The Web UI calls that the shared prefix,
 * and the same rule is applied here so the two surfaces produce the same sentence.
 *
 * @param {Array<{kind: string, count: number}>} counts
 * @returns {string} Empty when nothing ran.
 */
export function activitySummary(counts: any = []) {
  const labels = counts.slice(0, 3).map(({ kind }: any) => activityPhrase(kind, 'done'));
  if (labels.length === 0) return '';
  if (labels.length === 1) return labels[0];
  // Only the leader keeps 「已」; the rest drop it. Applied to two as well as three — the Web UI's
  // `sharedPrefix` rule is the same code for both, and 「已读取文件，写入文件」 is the two-item case.
  const rest = labels.slice(1).map((label) => (label.startsWith('已') ? label.slice(1) : label));
  // **Two are joined with 「并」, three or more with 「，」.** That is the Web UI's `joinTwo` / `comma`
  // split, and it is why one tool reads as a phrase and two read as a sentence.
  if (labels.length === 2) return `${labels[0]}并${rest[0]}`;
  const title = [labels[0], ...rest].join('，');
  return counts.length > 3 ? `${title}等` : title;
}

/**
 * Rank a turn's calls by activity, most frequent first.
 *
 * Ties keep first-appearance order, which is the Web UI's rule and the reason the summary reads like a
 * sentence about the turn rather than about a hash map.
 *
 * @param {Array<{name?: string}>} tools
 * @returns {Array<{kind: string, count: number}>}
 */
export function activityCounts(tools: any = []) {
  const counts = new Map<any, any>();
  for (const tool of tools) {
    const kind = activityOf(tool?.name);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].map(([kind, count]: any) => ({ kind, count })).sort((a, b) => b.count - a.count);
}

/**
 * A tool's display label.
 *
 * The one table, read by both the tool rows and the collapsed runs — a second copy is how the same tool
 * ends up named two ways on one card.
 */
const TOOL_LABELS = {
  bash: '命令行',
  background_task: '后台任务',
  pwsh: '命令行',
  exec_command: '命令行',
  read: '读取文件',
  list_dir: '浏览目录',
  write: '写入文件',
  edit: '修改文件',
  delete: '删除文件',
  multi_edit: '修改文件',
  notebook_edit: '修改笔记',
  apply_patch: '修改文件',
  glob: '查找文件',
  grep: '搜索内容',
  lsp: '代码分析',
  knowledge: '知识库检索',
  introspect: '文档自省',
  read_image: '读取图片',
  generate_image: '生成图片',
  web_search: '联网搜索',
  web_fetch: '抓取网页',
  ask_user_question: '询问用户',
  exit_plan_mode: '提交计划',
  switch_mode: '切换模式',
  subagent: '子任务',
  subagent_fork: '子任务',
  wait_subagents: '等待子任务',
  close_subagents: '收尾子任务',
  workflow: '工作流',
  context_compaction: '压缩上下文',
  guardian_review: '自动审查',
  think: '深度思考',
  todo_write: '更新计划',
  create_goal: '设定目标',
  update_goal: '更新目标',
  skill: '技能',
  skills: '技能',
  present: '整理交付物',
  job_list: '任务列表',
  job_output: '任务输出',
  job_kill: '终止任务',
  cordis_inspect_query: '宿主自省',
  cordis_inspect_list: '宿主自省',
};

export function toolLabelOf(name) {
  const key = String(name ?? '');
  return TOOL_LABELS[key] ?? key;
}

const HOME_DIR = (() => {
  try {
    return homedir().replace(/\\/g, '/').replace(/\/+$/, '');
  } catch {
    return '';
  }
})();

/**
 * Format a file path relative to the session's workspace `cwd`:
 * - Paths inside `cwd` become clean workspace-relative paths (`src/channels/feishu/cot.ts`).
 * - Paths outside `cwd` retain an explicit external prefix (`~/...` or `/var/...`).
 * - When `maxColumns` is exceeded, middle segments are elided while preserving both any external
 *   prefix and the right-hand filename (`…/reply/cot.ts` or `/var/…/feishu-img.jpg`).
 */
export function formatWorkspacePath(
  raw: unknown,
  options: { cwd?: string; maxColumns?: number } = {},
): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let clean = raw.replace(/\\/g, '/').trim();

  let lineSuffix = '';
  const parenRange = /^(.*?)(\s+\((?:\d+\s*-\s*\d+|from\s+line\s+\d+)\))$/i.exec(clean);
  if (parenRange) {
    clean = parenRange[1].trim();
    const nums = /(\d+)\s*-\s*(\d+)/.exec(parenRange[2]);
    const fromNum = /from\s+line\s+(\d+)/i.exec(parenRange[2]);
    lineSuffix = nums ? `:${nums[1]}-${nums[2]}` : fromNum ? `:${fromNum[1]}+` : parenRange[2];
  } else {
    const colonRange = /^(.+?)(:\d+(?:-\d+)?\+?)$/.exec(clean);
    if (colonRange && !/^[A-Za-z]:\d/.test(clean)) {
      clean = colonRange[1];
      lineSuffix = colonRange[2];
    }
  }

  const rawCwd = String(options.cwd || process.cwd() || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  let isExternal = false;

  if (rawCwd && (clean === rawCwd || clean.toLowerCase() === rawCwd.toLowerCase())) {
    clean = '.';
  } else if (rawCwd && clean.startsWith(`${rawCwd}/`)) {
    clean = clean.slice(rawCwd.length + 1);
  } else if (rawCwd && clean.toLowerCase().startsWith(`${rawCwd.toLowerCase()}/`)) {
    clean = clean.slice(rawCwd.length + 1);
  } else if (clean.startsWith('/') || /^[A-Za-z]:\//.test(clean) || clean.startsWith('~/') || clean.startsWith('../')) {
    isExternal = true;
    if (HOME_DIR && (clean === HOME_DIR || clean.startsWith(`${HOME_DIR}/`))) {
      clean = clean === HOME_DIR ? '~' : `~/${clean.slice(HOME_DIR.length + 1)}`;
    }
  } else {
    clean = clean.replace(/^(?:\.\/)+/, '');
  }

  const fullDisplay = `${clean}${lineSuffix}`;
  const maxCols = options.maxColumns;
  if (!maxCols || columnsOf(fullDisplay) <= maxCols) return fullDisplay;

  if (isExternal) {
    let extPrefix = '';
    let rest = clean;
    if (clean.startsWith('~/')) {
      extPrefix = '~/';
      rest = clean.slice(2);
    } else if (/^[A-Za-z]:\//.test(clean)) {
      extPrefix = clean.slice(0, 3);
      rest = clean.slice(3);
    } else if (clean.startsWith('/')) {
      const segs = clean.split('/').filter(Boolean);
      if (segs.length >= 3) {
        extPrefix = `/${segs[0]}/`;
        rest = segs.slice(1).join('/');
      } else {
        extPrefix = '/';
        rest = clean.slice(1);
      }
    } else if (clean.startsWith('../')) {
      extPrefix = '../';
      rest = clean.replace(/^(?:\.\.\/)+/, '');
    }

    const segs = rest.split('/').filter(Boolean);
    if (segs.length >= 2) {
      const cand2 = `${extPrefix}…/${segs.slice(-2).join('/')}${lineSuffix}`;
      if (columnsOf(cand2) <= maxCols) return cand2;
    }
    if (segs.length >= 1) {
      const cand1 = `${extPrefix}…/${segs.at(-1)}${lineSuffix}`;
      if (columnsOf(cand1) <= maxCols) return cand1;
    }
  } else {
    const segs = clean.split('/').filter(Boolean);
    if (segs.length >= 3) {
      const candFirstAndLast2 = `${segs[0]}/…/${segs.slice(-2).join('/')}${lineSuffix}`;
      if (segs[0].length <= 8 && columnsOf(candFirstAndLast2) <= maxCols) return candFirstAndLast2;
    }
    if (segs.length >= 2) {
      const cand2 = `…/${segs.slice(-2).join('/')}${lineSuffix}`;
      if (columnsOf(cand2) <= maxCols) return cand2;
    }
    if (segs.length >= 1) {
      const cand1 = `…/${segs.at(-1)}${lineSuffix}`;
      if (columnsOf(cand1) <= maxCols) return cand1;
    }
  }

  const budget = Math.max(4, maxCols - 1);
  const chars: any[] = [...fullDisplay];
  let kept = '';
  let used = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const w = columnsOf(chars[i]);
    if (used + w > budget) break;
    kept = chars[i] + kept;
    used += w;
  }
  const slashIdx = kept.indexOf('/');
  if (slashIdx > 0 && columnsOf(kept.slice(slashIdx)) >= Math.floor(budget * 0.5)) {
    kept = kept.slice(slashIdx);
  }
  return `…${kept}`;
}

/**
 * The detail line for one tool call.
 *
 * @param {string} name The wire tool name.
 * @param {Record<string, unknown>} [args]
 * @param {{maxColumns?: number, cwd?: string}} [options]
 * @returns {string} A single line, possibly empty.
 */
export function toolCallDetail(name, args, options: any = {}) {
  if (!args || typeof args !== 'object') return '';
  const maxColumns = options?.maxColumns ?? DETAIL_COLUMNS;
  const cwd = options?.cwd;
  const extractor = EXTRACTORS[String(name ?? '')];
  if (extractor) {
    try {
      const detail = extractor(args, maxColumns, cwd);
      if (detail) return clampLine(detail, maxColumns);
    } catch {
      // An unexpected argument shape falls through to the generic reader rather than throwing inside
      // a card update.
    }
  }
  return clampLine(generic(args, maxColumns, cwd), maxColumns);
}

/** The most likely single value, for a tool this table does not know. */
function generic(args, maxColumns = DETAIL_COLUMNS, cwd?: string) {
  for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'name', 'title', 'subject']) {
    const value = text(args[key]);
    if (value && !looksLikeInternalId(value)) {
      return key === 'file_path' || key === 'path' ? compactPath(value, maxColumns, cwd) : value;
    }
  }
  // A short array of strings is more useful than nothing — a list of queries, a list of files.
  // Internal thread ids are dropped rather than joined: `wait 01a1d541-…` told the reader nothing.
  for (const value of Object.values((args) as Record<string, any>)) {
    const joined = list(value);
    if (joined && !looksLikeInternalId(joined)) return joined;
  }
  for (const value of Object.values((args) as Record<string, any>)) {
    const simple = text(value);
    if (simple && !looksLikeBlob(simple) && !looksLikeInternalId(simple)) return simple;
  }
  return '';
}

/** A path-valued argument under any of the spellings DSH tools use. */
function path(args, maxColumns = DETAIL_COLUMNS, cwd?: string) {
  const raw = text(args.file_path) ?? text(args.path) ?? text(args.target_file) ?? text(args.notebook_path);
  return compactPath(raw, maxColumns, cwd);
}

function compactPath(raw, maxColumns = DETAIL_COLUMNS, cwd?: string) {
  return formatWorkspacePath(raw, { cwd, maxColumns });
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Join a list argument, extracting each entry's most useful field. */
function list(value, pick?) {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parts = value
    .slice(0, 3)
    .map((entry) => (pick ? pick(entry) : text(entry)))
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  return value.length > parts.length ? `${parts.join(' · ')} 等 ${value.length} 项` : parts.join(' · ');
}

/** A file body or a diff is not a detail line; showing its first words is worse than showing none. */
function looksLikeBlob(value) {
  return value.length > 120 || value.includes('\n');
}

/**
 * True for protocol-internal identifiers (UUIDs, `guardian_assessment:…`). A detail line built from
 * one tells the reader nothing — the receiver count or nickname next to it is the human fact.
 */
function looksLikeInternalId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{8,16}$/i.test(value) || /^[a-z_]+:[0-9a-f-]{16,}$/i.test(value);
}

/** How many agents a multi-agent collaboration call addresses (`receiverThreadIds` et al.). */
function agentCountOf(args) {
  const receivers = Array.isArray(args?.receiverThreadIds) ? args.receiverThreadIds.filter(Boolean) : [];
  const states = args?.agentsStates && typeof args.agentsStates === 'object' ? Object.keys(args.agentsStates) : [];
  const count = Math.max(receivers.length, states.length);
  return count > 0 ? `${count} 个子任务` : undefined;
}

/**
 * Trim one line to a column budget, cutting on a character boundary.
 *
 * Columns rather than code points: the budgets here are read by humans comparing widths, and a CJK
 * glyph is twice an ASCII one. Exported because the **status line** needs its own, larger budget than
 * a tool row's detail cell — a command that fits a table cell is one the reader can already see in
 * context, while the status line is the only place the current call is described.
 *
 * @param {unknown} value
 * @param {number} columns
 */
export function clampLine(value, columns) {
  const line = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (columnsOf(line) <= columns) return line;
  let kept = '';
  let used = 0;
  for (const char of line) {
    const width = columnsOf(char);
    // One column is reserved for the ellipsis itself.
    if (used + width > columns - 1) break;
    kept += char;
    used += width;
  }
  return `${kept}…`;
}
