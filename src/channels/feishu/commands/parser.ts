/**
 * Slash-command text parsing and the command table.
 *
 * Ported from `agent-runtime-be`'s `commands/{parser,registry}.ts`. The grammar is deliberately
 * tiny — whitespace only, no quoting, no flags — because it sits behind a chat input box where
 * anything richer is unusable.
 *
 * One parser rule is load-bearing and easy to lose: **a command that takes no arguments falls
 * through to the model when arguments are present.** `/status 这个命令有什么用` is a question about
 * the command, not an instruction to run it. `/new` is the exception: text after it is a session
 * name, and that name creates a group.
 *
 * @module src/channels/feishu/commands/parser
 */

/**
 * What a command may start with: `/`, its full-width form, and `、` — which is what the `/` key types
 * under a Chinese input method. An unknown name still falls through to the model, so this costs nothing.
 */
export const COMMAND_PREFIX = /^[/／、]/;

/**
 * Split a chat message into a command name and its arguments.
 *
 * The bot's own mention is already stripped by the Feishu normalizer, so `@bot /status` arrives
 * here as `/status`.
 *
 * @param {string} text
 * @returns {{name: string, args: string[], raw: string} | null} `null` when this is not a command.
 */
export function parseCommand(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const trimmed = text.trim();
  if (!COMMAND_PREFIX.test(trimmed)) return null;
  const tokens = trimmed.slice(1).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  return { name: tokens[0].toLowerCase(), args: tokens.slice(1), raw: trimmed };
}

/**
 * What a slash command typed for the **engine** looks like once the Feishu channel lets it through.
 *
 * The full-width `／` is normalised to `/`. `、` is not accepted here: under a Chinese input method it is
 * also punctuation, and a message that merely starts with it is not a command for anyone.
 *
 * @param {string} text
 * @returns {{text: string, name: string} | null} `null` when this is not one.
 */
export function enginePassthrough(text) {
  const match = /^[/／]([A-Za-z0-9][\w:.-]{0,63})(?=\s|$)([\s\S]*)$/.exec(String(text ?? '').trim());
  if (!match) return null;
  return { text: `/${match[1]}${match[2]}`, name: match[1].toLowerCase() };
}

/**
 * Whether a typed channel command should go to the session's engine instead.
 *
 * The channel answers its own command names. Two kinds of name are yielded to an engine that has a
 * command by that name, so nobody has to learn an escape:
 *
 *  - **an alias**: `/status` is Codex's own status, `/doctor` is Claude Code's; the channel's
 *    `/menu` and `/env` stay where they are.
 *  - **`/debug` without `on`/`off`**: the channel's switch takes exactly those arguments, and Claude
 *    Code and Qoder both ship a `debug` skill.
 *
 * @param {{name: string, args: string[]}} parsed
 * @param {Set<string>|string[]} engineNames What the session's engine advertised.
 */
export function yieldsToEngine(parsed, engineNames) {
  const names = engineNames instanceof Set ? engineNames : new Set(engineNames ?? []);
  const typed = String(parsed?.name ?? '').toLowerCase();
  if (!typed || !names.has(typed)) return false;
  const spec = findCommand(typed);
  if (!spec) return true;
  if (spec.name !== typed) return true;
  if (spec.name === 'debug') return !/^(?:on|off|开|关|开启|关闭)$/i.test(String(parsed.args?.[0] ?? ''));
  return false;
}

/**
 * The surfaces a command can be typed on.
 *
 *  - `p2p` — a direct chat with the bot: the **control plane**. Workspaces, directories and the Agent
 *    mode are decided here, because a session's working directory is fixed at creation and only the
 *    control plane can pick a new one.
 *  - `group` — a session group: the chat *is* the session, so commands that would switch it have no
 *    landing place and are either redirected (a jump card) or refused.
 *  - `unbound` — a group the bot was added to and this channel does not manage. It is not a session
 *    group; messages there get one explanation and nothing is bound.
 */
const SURFACES: any[] = ['p2p', 'group', 'unbound'];

/**
 * @typedef {object} CommandSpec
 * @property {string} name Without the slash.
 * @property {string[]} [aliases]
 * @property {string} description Shown in `/help`.
 * @property {string} [usage] How to type it, when it takes an argument.
 * @property {'conversation'|'session'|'workspace'|'other'} group Help-section grouping.
 * @property {boolean} [acceptsArgs] When false, trailing text falls through to the model.
 * @property {boolean} [destructive] Decides what the next conversation runs, moves data in or out of the
 * chat, or rewrites what the reader can see. Owner-gated in groups: it is the flag for "this one is not
 * for whoever happens to be typing".
 * @property {string[]} [surfaces] Where the command exists. **Absent means every surface**, so a command
 *   added without thinking about it behaves as it always did; only the ones with a real reason to be
 *   narrower carry the field. A session group is one session with its directory fixed at creation, so
 *   the control plane's commands carry `['p2p']` and are refused in a group with the reason.
 * @property {boolean} [passthrough] An engine command the channel publishes but never answers: it is sent to
 *   the engine as typed when the engine advertises it, and refused with a sentence when it does not.
 * @property {boolean} [panel] Whether Feishu's `/` panel publishes it. **Absent means yes**, and only a
 *   command whose gesture already exists somewhere better carries `false`: the panel is a menu of
 *   things to *pick*, and publishing a duplicate of a button the reader is looking at is one more row
 *   to scan in a list that has a hard ceiling. Such a command stays in the table (and in `/help`), so
 *   typing it still works — which matters when the button does not exist.
 */

/**
 * Every command this channel answers itself.
 *
 * Order is the `/help` order. Descriptions are Chinese because that is the language of the people
 * using this channel; the code around them is English.
 *
 * @type {CommandSpec[]}
 */
export const COMMANDS: any[] = [
  {
    name: 'new',
    aliases: ['reset'],
    description: '不带名称：归档当前会话，在本聊天开新对话。带名称：在当前工作区新建同名会话群（可加 -claude / -codex / -paseo 等引擎参数）',
    usage: '/new [-cursor|-dsh|-claude|-kiro|-codex|-qoder|-antigravity|-paseo] [会话名称]',
    group: 'conversation',
    acceptsArgs: true,
    destructive: true,
  },
  {
    name: 'menu',
    aliases: ['status', 'statis'],
    description: '打开交互式控制菜单：一站式查看状态、切换模型/引擎/模式/会话与管理技能',
    usage: '/menu（或 /status）',
    group: 'conversation',
  },
  {
    name: 'workspace',
    // `resume` is the old name; kept as an alias so pinned cards and habits that still say it work.
    aliases: ['ws', 'resume'],
    description: '工作区与会话：私聊里切换或归档；群里把本群切到别的工作区或会话',
    usage: '/workspace（简写 /ws）',
    group: 'conversation',
  },
  {
    name: 'compact',
    description: '压缩当前会话上下文',
    usage: '/compact',
    group: 'conversation',
    destructive: true,
  },
  {
    name: 'history',
    aliases: ['hist', '历史'],
    description: '按需查看当前会话最近几轮对话历史摘要',
    usage: '/history [轮数]',
    group: 'conversation',
    acceptsArgs: true,
  },
  {
    name: 'model',
    description: '切换本次会话使用的模型',
    usage: '/model [模型名]',
    group: 'conversation',
    acceptsArgs: true,
  },
  {
    name: 'engine',
    aliases: ['backend'],
    description: '切换后端引擎（DSH / Cursor / Claude Code / Kiro / Codex / Qoder / Antigravity / Paseo），支持群内热切换',
    usage: '/engine [dsh|cursor|claude|kiro|codex|qoder|antigravity|paseo]',
    group: 'conversation',
    acceptsArgs: true,
    destructive: true,
  },
  {
    name: 'cd',
    description: '进入一个目录（注册为工作区）',
    usage: '/cd <绝对路径>',
    group: 'workspace',
    acceptsArgs: true,
    destructive: true,
    // **Control plane only.** A session's working directory is fixed at creation, so there is nothing
    // a session group could enter: the group's session is already where it is, and moving it is not a
    // thing the Harness can do.
    surfaces: ['p2p'],
  },
  {
    name: 'stop',
    description: '停止正在生成的回复',
    usage: '/stop',
    group: 'other',
    // 「/stop 别写了」 still means stop: nothing typed after it can be a question about the command, and
    // sending it to the model instead would keep the very turn the reader is trying to end running.
    acceptsArgs: true,
    // **Not a panel row.** While a streaming card is up, its own 「停止」 button is the control and this
    // is a duplicate of it — and the panel is a menu of things to pick, on a list with a hard ceiling.
    // The command stays typeable (and stays in `/help`) because the button is *not* always there: with
    // 「流式回复卡片」 switched off, or when the card's two API round trips fail, there is no button in
    // the chat at all, and typing `/stop` is the only way to end a running turn.
    panel: false,
  },
  {
    name: 'goal',
    description: '让引擎围绕一个目标持续工作（Claude Code、Codex、Qoder、Cursor、Antigravity 自带的 /goal，原样交给引擎）',
    usage: '/goal <目标>',
    group: 'conversation',
    acceptsArgs: true,
    // **The engine's command, published here.** Engines that ship `/goal` handle it natively, so it earns a row
    // in the one panel every chat shares; the channel never answers it — `passthrough` sends it to the
    // engine as typed, and an engine without it is told so instead of being sent text it cannot run.
    passthrough: true,
  },
  {
    name: 'btw',
    aliases: ['顺便问'],
    description: '旁路提问：任务进行中也能问，单独回答，不打断也不写进当前对话',
    usage: '/btw <问题>',
    group: 'conversation',
    acceptsArgs: true,
    // Not destructive: it reads the conversation and changes nothing in it. Group-gated like any prompt
    // by the sender gate in `InboundBridge`, not by the owner gate.
  },
  {
    name: 'help',
    description: '查看可用指令',
    usage: '/help',
    group: 'other',
  },
  {
    name: 'mode',
    description: '切换模式（标准 / PTC / 极简 / 创造）',
    usage: '/mode [模式名]',
    group: 'session',
    aliases: ['模式', 'preset'],
    acceptsArgs: true,
    // Gated in groups (it decides what the *next* conversation runs), and now labelled as such.
    destructive: true,
  },
  {
    name: 'plan',
    description: '开启或退出 Plan 规划模式，或直接发起规划任务',
    usage: '/plan [off | 任务描述]',
    group: 'session',
    aliases: ['规划'],
    acceptsArgs: true,
    destructive: true,
  },
  {
    name: 'q',
    // The name asked for is the letter; the word is the alias, so someone who types what they mean
    // still lands on it. Nothing else in the table claims `q`, `d` or `bye`.
    aliases: ['disband'],
    description: '结束本群会话：默认归档会话、保留群；机器人建的群可再确认后解散',
    usage: '/q',
    group: 'conversation',
    // The one command that destroys a chat, and the only irreversible act in the table. Owner-gated in
    // groups by this flag — being able to talk in a group is not the same as being allowed to end it.
    destructive: true,
    // **Group-only, and deliberately absent from the direct chat.** There is nothing to disband there:
    // the direct chat is the control plane and outlives every group, so a `/q` that quietly archived
    // the current session would be an irreversible act attached to the wrong noun. Someone who types it
    // in the direct chat gets the refusal card, which says where it does apply.
    surfaces: ['group'],
  },
  {
    name: 'bind',
    description: '把工作区会话绑定到本群（-r 重新换绑，-u 解除绑定）',
    usage: '/bind [-r | -u]',
    group: 'conversation',
    acceptsArgs: true,
    // **Not destructive**: the ceremony only navigates. The two real decisions at the end are the
    // confirmation chips, which are owner-gated in `DESTRUCTIVE_ACTIONS` — being shown a workspace list
    // is not a change to the conversation.
    // Group and unbound: a group the bot was added to is exactly where the ceremony is owed an entry,
    // and a group that is already bound gets `doBind`'s own refusal pointing at `/bind -r` and `/bind -u`.
    surfaces: ['group', 'unbound'],
  },
  {
    name: 'tag',
    description: '查看或补齐 /new 建群时使用的引擎和模型标签',
    usage: '/tag [sync]',
    group: 'workspace',
    acceptsArgs: true,
    destructive: true,
    surfaces: ['p2p'],
    // **Not a panel row: tagging is not a step anyone has to take.** A session group gets its workspace
    // tag while it is being created (`groups.applyWorkspaceTag`), and the group-name prefix is the
    // fallback that always shows. This command is the *repair* path for what that automatic pass could
    // not do — a tag scope missing at the time, or groups that predate the setting — plus the diagnosis
    // for it (`/tag status` reports the last failure). Rare, and typed on purpose; not a menu row.
    panel: false,
  },
  {
    name: 'skills',
    description: '查看当前会话可用技能，或用 -hide / -show / -all 屏蔽、恢复并同步到飞书 / 面板',
    usage: '/skills [-hide|-show|-all] [技能名或通配]',
    group: 'other',
    // **It takes arguments, because hiding a skill has to be doable from the chat.** The settings field
    // (`skillsHidden`) stays the deployment-wide default, but a person who wants `lark-*` gone should not
    // have to find a settings page — the panel they are looking at is in Feishu.
    acceptsArgs: true,
    // Unknown arguments answer with the usage instead of the card: silently answering with the card was
    // the bug the old zero-argument rule was written for.
  },
  {
    name: 'admin',
    description: '本群临时管理员：-list 查看，-add @某人 @更多人 批量添加，-remove @某人 撤销',
    usage: '/admin [-list | -add @某人 [@更多人 ...] | -remove @某人]',
    group: 'other',
    acceptsArgs: true,
  },
  {
    name: 'reply',
    // The switch by its other name too: 「被@才回复」 is what the setting is called, so `/mention` is what
    // half the people who want it will type.
    aliases: ['mention'],
    description: '本群回复方式：任何消息都回复（默认），或被@才回复（命令也要 @本机器人）',
    usage: '/reply [mention|all|default]',
    group: 'conversation',
    acceptsArgs: true,
    // **Owner-gated in groups, and it is not a personal preference.** The switch decides whether every
    // member's next line becomes a prompt, so it belongs to the room — the same class of act as `/new`.
    // `surfaces` is deliberately absent: the group-only refusal is the handler's, because the sentence a
    // direct chat is owed here is about *this* command, and `surfaceRefusal` speaks for the control plane.
    destructive: true,
  },
  {
    name: 'pin',
    description: '把最新结论、引用消息或指定摘要同步到群置顶横幅与群简介',
    usage: '/pin [关键结论]',
    group: 'conversation',
    acceptsArgs: true,
    destructive: true,
  },
  {
    name: 'avatar',
    description: '按当前项目生成卡通动漫头像。默认是女角色加一件大道具；/avatar 风格 可保存自己的提示词，之后的项目都走这套，并仍然带上项目信息',
    usage: '/avatar [本次要求]  |  /avatar 风格 [提示词|清除]',
    group: 'conversation',
    acceptsArgs: true,
    // Every member sees the new avatar, so it is the room's call like `/pin`, not whoever typed it.
    destructive: true,
    // A direct chat has no avatar to set, and an unbound group has no project to draw.
    surfaces: ['group'],
  },
  {
    name: 'debug',
    description: '开关渠道诊断日志（排查问题时用）',
    usage: '/debug [on|off]',
    group: 'other',
    acceptsArgs: true,
    destructive: true,
    // **Not a panel row.** The switch is in /settings → 维护, and Claude Code and Qoder both ship a
    // `debug` of their own: anything but `on`/`off` goes to theirs (see `yieldsToEngine`).
    panel: false,
  },
  {
    name: 'update',
    aliases: ['upgrade'],
    description: '检查或一键更新网关版本、开关自动更新（`perms` 已移到 /cli）',
    usage: '/update [now | auto [on|off] | perms]',
    group: 'other',
    acceptsArgs: true,
    destructive: true,
  },
  {
    name: 'env',
    // `doctor` was its own card until the self-check moved in here; kept so habits and old
    // bot-menu keys still land on the right card.
    aliases: ['环境', 'doctor', '自检'],
    description: '环境与自检：飞书渠道、本机环境、引擎、网关版本，缺失的可一键安装',
    usage: '/env',
    group: 'other',
    // Names paths and whether credentials are configured: owner-gated in groups, and `/help` says so.
    destructive: true,
  },
  {
    name: 'settings',
    aliases: ['设置', 'config'],
    description: '设置：插话、回复卡片、群聊权限、引擎、头像、日志等全部配置，改完立即生效',
    usage: '/settings',
    group: 'other',
    destructive: true,
    // The control plane's: these are deployment-wide, and a group is one session.
    surfaces: ['p2p'],
  },
  {
    name: 'yolo',
    description: '开关 Codex YOLO 模式：自动放行的操作完全跳过 Guardian 自动审查',
    usage: '/yolo [on|off]',
    group: 'other',
    acceptsArgs: true,
    destructive: true,
  },
  {
    name: 'cli',
    aliases: ['lark'],
    description: '把本机飞书 CLI 绑到这个应用，在卡片里登录用户身份，并检测机器人权限',
    usage: '/cli',
    group: 'other',
    destructive: true,
  },
];

/**
 * Feishu's `/` panel presentation for each command: an English description and an icon key.
 *
 * The panel is **application-level** — one list for the whole app, not per chat — so every command is
 * registered even where it is only conditionally useful; a user who picks one in the wrong place gets
 * the command's own explanation rather than nothing.
 *
 * Descriptions stay Chinese because that is the language of the people using this channel, matching
 * the runtime's choice: `zh_cn` carries the real description, `en_us` the panel's English gloss.
 */
/**
 * Icon keys the live slash-command API has accepted (probed 2026-10-15).
 *
 * Feishu validates against an allowlist it does not publish and refuses the whole write for a key outside
 * it (`40000031 icon_key is invalid`). `group_outlined`, `sparkles-ai_outlined`, `folder-share_outlined`,
 * `add_outlined` and `tool_outlined` are all refused. Add a key here only after it has been accepted.
 */
export const VERIFIED_PANEL_ICONS = new Set<any>([
  'add-chat-ai_outlined',
  'ai-agent_outlined',
  'ai-simplify-expression_outlined',
  'chat-ai_outlined',
  'chat_outlined',
  'code_outlined',
  'diagnosis-ai_outlined',
  'edit_outlined',
  'explanation-ai_outlined',
  'folder_outlined',
  'member_outlined',
  'robot_outlined',
  'skill_outlined',
  'tag_outlined',
]);

const PANEL_PRESENTATION = {
  new: { en: 'Start a new conversation', icon: 'add-chat-ai_outlined' },
  menu: { en: 'Open the interactive control menu', icon: 'diagnosis-ai_outlined' },
  compact: { en: 'Compact this conversation’s context', icon: 'ai-simplify-expression_outlined' },
  history: { en: 'View recent conversation history summary on demand', icon: 'chat_outlined' },
  model: { en: 'Switch the model for this conversation', icon: 'robot_outlined' },
  engine: { en: 'Switch the backend agent engine (DSH, Cursor, Claude, Kiro, Codex, Qoder, Antigravity, Paseo)', icon: 'code_outlined' },
  workspace: { en: 'Workspaces and their conversations', icon: 'folder_outlined' },
  mode: { en: 'Switch mode: standard, PTC, minimal or creation', icon: 'ai-agent_outlined' },
  plan: { en: 'Enter or leave Plan mode, or start planning a task', icon: 'edit_outlined' },
  admin: { en: 'Manage or list this group’s temporary administrators', icon: 'member_outlined' },
  reply: { en: 'How this group calls the bot: @-mention only or every message', icon: 'chat_outlined' },
  q: { en: 'Disband this group and archive the session', icon: 'chat_outlined' },
  bind: { en: 'Bind, re-bind (-r) or unbind (-u) this group’s session', icon: 'chat_outlined' },
  tag: { en: 'Workspace tags on session groups: status or backfill', icon: 'tag_outlined' },
  skills: { en: 'List this conversation’s skills and sync them to the / panel', icon: 'skill_outlined' },
  cd: { en: 'Enter a directory', icon: 'folder_outlined' },
  help: { en: 'View available commands', icon: 'explanation-ai_outlined' },
  btw: { en: 'Ask a side question without interrupting the running task', icon: 'chat-ai_outlined' },
  goal: { en: 'Have the engine work toward a goal (the engine’s own /goal)', icon: 'ai-agent_outlined' },
  debug: { en: 'Toggle channel diagnostics', icon: 'code_outlined' },
  pin: { en: 'Pin the latest conclusion or quoted message to the top of this group', icon: 'tag_outlined' },
  avatar: { en: 'Draw a cartoon project avatar, or save an avatar prompt', icon: 'member_outlined' },
  update: { en: 'Check or install gateway updates and sync bot permissions', icon: 'diagnosis-ai_outlined' },
  yolo: { en: 'Toggle Codex YOLO mode: skip Guardian review for auto-approved actions', icon: 'chat-ai_outlined' },
  cli: { en: 'Bind the local Feishu CLI to this app and sign in the user', icon: 'robot_outlined' },
  env: { en: 'Environment & self-check: channel, machine, engines, version', icon: 'diagnosis-ai_outlined' },
  settings: { en: 'All gateway settings: steering, reply cards, groups, engines, logs', icon: 'diagnosis-ai_outlined' },
};

/**
 * The order of the built-ins in Feishu's `/` panel, top first: the control menu, then what is used
 * most, then the rare and administrative rows. Skills always follow every built-in.
 *
 * A command missing here keeps its table position after the listed ones, so adding a command never
 * needs an edit here to stay published.
 */
export const PANEL_ORDER = Object.freeze([
  'menu',
  'new',
  'model',
  'engine',
  'mode',
  'plan',
  'goal',
  'btw',
  'workspace',
  'compact',
  'skills',
  'cd',
  'help',
  'settings',
  'env',
  'update',
  'cli',
  'reply',
  'bind',
  'admin',
  'pin',
  'q',
  'avatar',
  'yolo',
  'debug',
]);

const panelRank = (name) => {
  const index = PANEL_ORDER.indexOf(name);
  return index < 0 ? PANEL_ORDER.length : index;
};

/**
 * The specs Feishu's `/` panel is synced from, **in display order** (top first).
 *
 * Derived from {@link COMMANDS} so the panel cannot drift from what the channel answers: adding a
 * command here is adding it there — minus the ones that opted out with `panel: false`.
 *
 * @param {CommandSpec[]} [commands]
 * @returns {Array<{command: string, description: string, i18n: Record<string,string>, iconKey?: string}>}
 */
export function slashPanelSpecs(commands = COMMANDS) {
  // A stable sort: unlisted commands keep the table's own order among themselves.
  const ordered = panelCommands(commands)
    .map((command, index) => ({ command, index }))
    .sort((a, b) => panelRank(a.command.name) - panelRank(b.command.name) || a.index - b.index)
    .map((entry) => entry.command);
  return ordered.map((command) => {
    const presentation = PANEL_PRESENTATION[command.name];
    const spec: any = {
      command: command.name,
      description: command.description,
      i18n: {
        zh_cn: command.description,
        ...(presentation ? { en_us: presentation.en } : {}),
      },
    };
    if (presentation) spec.iconKey = presentation.icon;
    return spec;
  });
}

/**
 * The commands the `/` panel publishes.
 *
 * One definition, because two callers count the same thing: {@link slashPanelSpecs} builds the list and
 * {@link skillPanelSpecs} spends the platform's ceiling on it. Counting `COMMANDS.length` there made a
 * `/stop` that is deliberately not published occupy a slot a skill could have used.
 *
 * `panel: false` means the gesture already exists somewhere better, so the command is not a *menu row* —
 * it stays answered and stays in `/help`, because the better control (`/stop`'s card button) is not
 * always there. A command that cannot be answered anywhere is a different thing and gets a different
 * answer: it is removed from the table, not merely unpublished, so the gate, `/help` and the panel keep
 * agreeing about the same rule.
 *
 * @param {CommandSpec[]} [commands]
 * @returns {CommandSpec[]}
 */
export function panelCommands(commands = COMMANDS) {
  return commands.filter((command) => command.panel !== false);
}

/**
 * The `/` panel entries for a session's skills.
 *
 * Feishu's panel is **application-level**, so this is how a per-repository skill becomes discoverable
 * without the channel knowing anything about skills: the names come from the Host's own catalog, and
 * picking one sends `/name` as an ordinary message — the exact gesture `dsh-tool-skill` recognises, so
 * the skill body is injected by the Host and the channel never has to interpret it.
 *
 * Three rules, all of them the platform's rather than ours:
 *
 *  - **A skill name must be a legal command name and must not shadow a channel command.** A skill
 *    called `model` would otherwise replace the model picker in the panel.
 *  - **100 commands per app, hard.** The built-ins come first and the rest of the budget goes to
 *    skills, so a repository with a hundred of them cannot push `/status` out of the panel.
 *  - **One icon**: `skill_outlined`, which is the platform's own default for this.
 *
 * @param {Array<{name: string, description?: string}>} skills
 * @param {{commands?: Array<{name: string}>}} [options]
 * @returns {Array<{command: string, description: string, i18n: Record<string,string>, iconKey: string}>}
 */
/**
 * Whether one skill command matches one pattern.
 *
 * `*` matches any run of characters, so `lark-*` hides a whole pack and `office-ppt*` one family; a
 * pattern with no `*` is an exact name. Case-insensitive, because a skill id typed by hand should not have
 * to match the catalog's casing.
 *
 * @param {string} name
 * @param {string} pattern
 * @returns {boolean}
 */
export function skillMatches(name, pattern) {
  const command = String(name ?? '');
  const text = String(pattern ?? '').trim();
  if (!command || !text) return false;
  const quoted = text
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${quoted}$`, 'i').test(command);
}

/**
 * The skills this channel may publish.
 *
 * **The Host's catalog is not a menu.** A deployment with the lark-* and office-* packs has dozens of
 * entries, and every one of them becomes a row in Feishu's `/` panel — a list a person scans by hand.
 * `skillsHidden` names what should not appear there; the skill itself still loads when the model asks for
 * it, because this is a discovery surface and not a capability gate.
 *
 * @param {object[]} skills
 * @param {string[]} [patterns]
 */
export function visibleSkills(skills, patterns: any = []) {
  const list = Array.isArray(skills) ? skills : [];
  if (!patterns.length) return list;
  // `name` is what the catalog carries and `command` is what a panel spec turns it into; either shape
  // is accepted, because the two surfaces this serves see different ones.
  return list.filter(
    (skill) => !patterns.some((pattern) => skillMatches(skill?.command ?? skill?.name, pattern)),
  );
}

export function skillPanelSpecs(skills: any = [], options: any = {}) {
  const commands = options.commands ?? COMMANDS;
  // **Names *and* aliases.** A skill called `reset` was published under its own description and then
  // sent `/reset`, which resolves to `/new`: the conversation was archived and the skill never ran.
  // Every command counts here, including one that is not published: it is still *answered*, so a skill
  // named `stop` would be published under its own description and then run the channel's stop instead.
  const taken = new Set<any>(
    commands.flatMap((command) => [command.name, ...(command.aliases ?? [])]).map((item) => String(item).toLowerCase()),
  );
  // What the panel will actually hold: the built-ins publish their names, not their aliases, so the
  // ceiling is counted against names — counting `taken` (aliases included) left a dozen slots unused.
  // And only the *published* built-ins are counted, or a command that opted out of the panel would
  // hold a slot a skill could have used.
  let published = panelCommands(commands).length;
  const specs: any[] = [];
  for (const skill of skills) {
    if (published >= PANEL_COMMAND_LIMIT) break;
    const name = String(skill?.name ?? '').trim().toLowerCase();
    if (!name || taken.has(name) || !PANEL_COMMAND_NAME.test(name)) continue;
    taken.add(name);
    published += 1;
    const description = String(skill?.description ?? '').replace(/\s+/g, ' ').trim();
    const truncated = description ? description.slice(0, 60).trim() : '';
    const finalDesc = truncated || `技能 ${name}`;
    specs.push({
      command: name,
      description: finalDesc,
      i18n: { zh_cn: finalDesc },
      iconKey: 'skill_outlined',
    });
  }
  return specs;
}

/** Feishu's own command-name grammar, as its naming guidance describes it (`create-task`, `order_query`). */
const PANEL_COMMAND_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** The platform's per-app ceiling. The built-ins are counted into it by {@link skillPanelSpecs}. */
const PANEL_COMMAND_LIMIT = 90;

/** Name (and alias) to spec, lowercased. */
const COMMAND_INDEX = new Map<any, any>();
for (const command of COMMANDS) {
  COMMAND_INDEX.set(command.name, command);
  for (const alias of command.aliases ?? []) COMMAND_INDEX.set(alias, command);
}

/** Resolve a typed name to its command, following aliases. */
export const findCommand = (name) => COMMAND_INDEX.get(String(name ?? '').toLowerCase());

/**
 * The surfaces one command exists on. Absent means every surface.
 *
 * @param {{surfaces?: string[]}} spec
 * @returns {string[]}
 */
const commandSurfaces = (spec) => (Array.isArray(spec?.surfaces) ? spec.surfaces : SURFACES);

/**
 * Whether a command may be answered on this surface.
 *
 * One rule: a command exists on the surfaces it declares. **A group is a session**, so switching the
 * session, its directory or its scope has no landing place there — those commands are refused with a
 * card that says where they do apply, rather than silently doing nothing.
 *
 * @param {{name?: string, surfaces?: string[]}|string} command A spec, or a name to resolve.
 * @param {{surface?: string}} input
 * @returns {boolean}
 */
export function commandAvailableOn(command, { surface }: any = {}) {
  const spec = typeof command === 'string' ? findCommand(command) : command;
  if (!spec) return true;
  return commandSurfaces(spec).includes(surface ?? 'p2p');
}

/**
 * The `/help` rows for one scope.
 *
 * Destructive commands carry a `仅管理员` note outside a direct message, which is where the
 * owner check actually applies.
 *
 * @param {{isGroup?: boolean, surface?: string}} input `surface` defaults to the direct-chat reading
 *   of `isGroup`, so every existing caller keeps its behaviour.
 */
export function helpRows({ isGroup, surface }: any = {}) {
  const effective = surface ?? (isGroup ? 'group' : 'p2p');
  return COMMANDS.filter((command) => commandAvailableOn(command, { surface: effective })).map((command) => ({
    name: command.name,
    description: command.description,
    usage: command.usage ?? `/${command.name}`,
    group: command.group,
    adminOnly: Boolean(command.destructive && effective !== 'p2p'),
  }));
}
