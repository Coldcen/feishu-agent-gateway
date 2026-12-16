/**
 * What a tool call is about to do, in the terms a person decides in.
 *
 * An approval card exists to answer one question — *should I let this run?* — and the Host's
 * `approval/request` event deliberately carries only `toolName` and a `displayReason`, never the
 * arguments. A card built from that alone says 「即将执行 bash」, which is not something anyone can
 * decide about.
 *
 * The arguments are available elsewhere: every `tool/call` session event carries them, and this
 * channel already reads that feed to draw its process panel. Correlating on `callId` turns
 * 「即将执行 bash」 into the actual command line.
 *
 * Two rules:
 *
 *  - **Show the argument that matters, not the JSON.** `bash` is decided on its `command`; a write is
 *    decided on its `file_path`. A wall of serialized arguments is worse than a name.
 *  - **Flag the shapes people actually worry about, and only flag them.** The risk note is a prompt to
 *    read carefully, not a verdict — this channel cannot know whether `rm -rf build/` is routine
 *    cleanup or a disaster, and pretending otherwise would train the reader to ignore it.
 *
 * @module src/channels/feishu/cards/stream/toolcall
 */

/** Argument keys worth showing, in the order they are tried. */
const PRIMARY_ARGUMENTS: any[] = ['command', 'file_path', 'path', 'url', 'query', 'pattern', 'notebook_path'];

/** Keys whose value is a blob rather than a decision input. */
const BULKY_ARGUMENTS = new Set<any>(['content', 'new_string', 'old_string', 'file_text', 'body', 'text']);

/**
 * Shapes that deserve a second look before approving.
 *
 * Each is a real way a coding agent damages something: irreversible deletion, history rewriting,
 * piping a download into a shell, privilege escalation, and writing outside the workspace. The note
 * says why it matched, so the reader can judge rather than obey.
 */
const RISK_PATTERNS: any[] = [
  // A flag is required: without the `-` the old pattern matched `rm file.txt` on the `f` of `file`,
  // and a red badge on every plain delete is the badge the reader learns to ignore.
  { test: /\brm\s+(?:-\S*\s+)*-[a-zA-Z]*[rf]|\brm\s+(?:\S+\s+)*--(?:recursive|force)\b/, note: '包含递归或强制删除' },
  { test: /\bgit\s+push\b.*(--force|-f)\b/, note: '会改写远端历史' },
  { test: /\bgit\s+reset\s+--hard\b/, note: '会丢弃未提交的改动' },
  { test: /\bgit\s+clean\s+-[a-zA-Z]*[fd]/, note: '会删除未跟踪的文件' },
  { test: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|k)?sh\b/, note: '把网络内容直接交给 shell 执行' },
  { test: /\bsudo\b/, note: '以管理员权限运行' },
  { test: /\bchmod\s+(-R\s+)?777\b/, note: '放开所有权限' },
  { test: />\s*\/dev\/(sd|disk|nvme)/, note: '直接写入块设备' },
  { test: /\b(shutdown|reboot|killall|pkill)\b/, note: '会影响本机运行中的进程' },
  { test: /\b(npm|pnpm|yarn)\s+publish\b/, note: '会发布到公共仓库' },
  { test: /\bdrop\s+(table|database)\b/i, note: '会删除数据库对象' },
];

/** How much of one argument to show before truncating. */
const VALUE_LIMIT = 400;

/**
 * Describe one tool call.
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} [args]
 * @returns {{tool: string, value?: string, valueKey?: string, risks: string[], extra: string[]}}
 */
export function describeToolCall(toolName, args: any = {}) {
  const tool = String(toolName ?? '').trim() || '工具调用';
  const source = args && typeof args === 'object' ? args : {};

  let value;
  let valueKey;
  for (const key of PRIMARY_ARGUMENTS) {
    const candidate = source[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      value = candidate;
      valueKey = key;
      break;
    }
  }
  // Nothing recognizable: fall back to the arguments themselves, minus the bulky blobs, so the
  // reader still sees *something* specific rather than just the tool's name.
  if (value === undefined) {
    const rest = Object.fromEntries(
      Object.entries((source) as Record<string, any>).filter(([key, entry]: any) => {
        if (BULKY_ARGUMENTS.has(key)) return false;
        return entry !== undefined && entry !== null && typeof entry !== 'object';
      }),
    );
    if (Object.keys(rest).length > 0) value = JSON.stringify(rest);
  }

  const trimmed = value === undefined ? undefined : truncate(value, VALUE_LIMIT);
  return {
    tool,
    ...(trimmed === undefined ? {} : { value: trimmed, valueKey }),
    risks: risksOf(valueKey === 'command' ? value : ''),
    extra: extraArguments(source, valueKey),
  };
}

/** The risk notes a command matches, deduplicated and capped so the card stays readable. */
export function risksOf(command) {
  const text = String(command ?? '');
  if (!text) return [];
  const notes: any[] = [];
  for (const pattern of RISK_PATTERNS) {
    if (pattern.test.test(text) && !notes.includes(pattern.note)) notes.push(pattern.note);
  }
  return notes.slice(0, 3);
}

/** The other scalar arguments, for a compact "also passed" line. */
function extraArguments(args, skipKey) {
  const extra: any[] = [];
  for (const [key, value] of Object.entries(args ?? ({} as any))) {
    if (key === skipKey || BULKY_ARGUMENTS.has(key)) continue;
    if (value === undefined || value === null || typeof value === 'object') continue;
    const text = truncate(String(value), 80);
    if (text) extra.push(`${key}=${text}`);
    if (extra.length >= 4) break;
  }
  return extra;
}

function truncate(text, limit) {
  const value = String(text ?? '').trim();
  if (value.length <= limit) return value;
  return `${value.slice(0, limit - 1)}…`;
}
