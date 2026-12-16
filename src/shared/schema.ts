/**
 * The plugin's declared `Config` schema.
 *
 * Declaring it is what makes the row configurable from the Web UI: `dsh-settings` projects a
 * plugin's Config into a settings namespace keyed by the Loader entry id (`channel-feishu`), and
 * the Plugin Manager hands that namespace's form to whichever Client component registers into
 * `plugins.row.config`. Without a Config there is no namespace, no form, and no way to write.
 *
 * Two schema choices are load-bearing:
 *
 *  - **Every field is `.volatile()`.** Only fields under a volatile node are projected into the
 *    form and accepted by an edit, and a volatile write lands *in place* — the plugin is not
 *    remounted. `lib/config.js` therefore unwraps the references, and `index.js` listens for
 *    `settings/document-updated` and reconnects itself, because nothing else will.
 *  - **`appId` / `appSecret` are NOT `required`.** A required field with no value fails Loader
 *    validation, so the plugin would never activate and the user could never reach the very form
 *    that fills them in. They default to the empty string, and the plugin stays idle and says so.
 *
 * `appSecret` carries `.role('secret')`: the settings service strips it from every outbound value,
 * so the Client only ever learns whether it is set (never the value).
 *
 * @module src/shared/schema
 */

import Schema from '@deepseek-ai/schemastery';
import { ENGINE_IDS } from '../engines/catalog.js';

/** The Loader entry id this Config belongs to; also the settings namespace key. */
export const ENTRY_ID = 'channel-feishu';

/**
 * The closed vocabularies of this channel.
 *
 * **One definition each, and they are imported rather than retyped.** Each was written out twice more —
 * a `Set` in `config.js` for coercion and another in `store.js` for validation — so a value that one
 * accepted could be refused by another, and adding a value meant finding all three. The arrays are the
 * schema's (schemastery takes `['a','b']`); `asSet` turns one into the membership test the other two
 * want.
 */
export const DOMAINS: any[] = ['feishu', 'lark'];
export const LOG_LEVELS: any[] = ['silent', 'error', 'warn', 'info', 'debug'];
export const ENGINES: any[] = [...ENGINE_IDS];
export const APPROVAL_MODES: any[] = ['auto', 'risk', 'manual'];
/**
 * How a group decides the bot is being addressed.
 *
 * `all` — every admitted message reaches the conversation, which is the shipped default: most session
 * groups are one person and their agent, and having to @ the bot in your own group is friction with
 * nothing on the other side of it. `mention` — only a message that mentions the bot does, which is what
 * a group *with other members* wants, so people can talk to each other without every line becoming a
 * prompt. Slash commands follow the same rule: a bare `/stop` is delivered to every bot in the group.
 */
export const GROUP_REPLY_MODES: any[] = ['mention', 'all'];

/** A vocabulary as the membership test the coercers use. */
export const asSet = (values) => new Set<any>(values);

/**
 * The declared schema. See the module note above for why every field is volatile and why the
 * credentials are not required.
 */
export const Config = Schema.object({
  appId: Schema.string()
    .description('Feishu app id (cli_…). Needs long-connection event subscription and card callbacks.')
    .default('')
    .volatile(),

  appSecret: Schema.string()
    .description(
      'Feishu app secret. Stored by the Harness settings service, never returned to the browser, and never logged.',
    )
    .role('secret')
    .default('')
    .volatile(),

  domain: Schema.union(DOMAINS)
    .description('feishu = open.feishu.cn (China); lark = open.larksuite.com (international).')
    .default('feishu')
    .volatile(),

  publicBaseUrl: Schema.string()
    .description(
      'Externally reachable base URL of this Harness, e.g. https://ai.example.com. Shortens the scan-to-bind QR code so a phone can scan it. Empty derives it from the request Host.',
    )
    .default('')
    .volatile(),

  defaultWorkspace: Schema.string()
    .description(
      'Workspace new conversations start in: a directory path, or an existing workspace title/id. Empty uses the Harness default. Per-chat switching is available from Feishu with /workspace and /cd, and /set <name> creates a subdirectory of this workspace and enters it.',
    )
    .default('')
    .volatile(),

  defaultEngine: Schema.union(ENGINES)
    .description(
      'Default backend agent engine for new sessions: dsh = DeepSeek Harness (built-in), cursor = local Cursor Agent CLI, claude = local Claude Code CLI / ACP adapter, kiro = local Kiro CLI, codex = local Codex CLI via the official ACP adapter, qoder = local Qoder CLI (native ACP), antigravity = local Google Antigravity CLI (native ACP), paseo = local Paseo daemon. Per-chat switching and hot-swapping inside a session group are available with /engine and /new -cursor, /new -claude, /new -kiro, /new -codex, /new -qoder, /new -antigravity, or /new -paseo.',
    )
    .default('dsh')
    .volatile(),

  autoBindOnBotAdded: Schema.boolean()
    .description(
      'In an unbound regular group, create a session with defaultEngine and defaultWorkspace when an authorized member first addresses the bot. The bot joins silently. Members can use /bind to choose manually. Disabled by default.',
    )
    .default(false)
    .volatile(),

  cursorBin: Schema.string()
    .description(
      'Path to the cursor-agent CLI executable when using the Cursor engine. Empty auto-detects ~/.local/bin/cursor-agent or PATH.',
    )
    .default('')
    .volatile(),

  claudeBin: Schema.string()
    .description(
      'Path to a custom claude CLI executable when using the Claude Code engine. Empty uses the bundled @anthropic-ai/claude-agent-sdk binary.',
    )
    .default('')
    .volatile(),

  claudeEnv: Schema.array(Schema.string())
    .description(
      'Optional environment variables (KEY=VALUE) injected into the Claude Code ACP subprocess, e.g. ANTHROPIC_BASE_URL=..., ANTHROPIC_AUTH_TOKEN=..., HTTPS_PROXY=....',
    )
    .role('secret')
    .default([])
    .volatile(),

  claudeMaxLiveSessions: Schema.number()
    .description(
      'Maximum number of concurrent live Claude Code CLI subprocesses kept warm in memory before LRU eviction via session/close.',
    )
    .default(6)
    .min(1)
    .max(32)
    .volatile(),

  claudeHideSubscription: Schema.boolean()
    .description(
      'Pass --hide-claude-auth to claude-agent-acp so only API key or third-party gateway credentials are allowed.',
    )
    .default(false)
    .volatile(),

  kiroBin: Schema.string()
    .description(
      'Path to the kiro-cli executable when using the Kiro engine. Empty auto-detects ~/.local/bin/kiro-cli or PATH.',
    )
    .default('')
    .volatile(),

  kiroMaxLiveSessions: Schema.number()
    .description(
      'Maximum number of concurrent live Kiro CLI subprocesses kept warm in memory before LRU eviction.',
    )
    .default(6)
    .min(1)
    .max(32)
    .volatile(),

  codexBin: Schema.string()
    .description(
      'Path to a custom codex CLI executable. Empty uses the @openai/codex binary bundled with @agentclientprotocol/codex-acp, or a codex found on PATH.',
    )
    .default('')
    .volatile(),

  codexMaxLiveSessions: Schema.number()
    .description(
      'Maximum number of concurrent live Codex ACP subprocesses kept warm in memory before LRU eviction via session/close.',
    )
    .default(6)
    .min(1)
    .max(32)
    .volatile(),

  codexSharedDaemon: Schema.boolean()
    .description(
      'Share the machine-managed Codex local daemon with Codex Desktop so Feishu and Desktop do not fight over thread writer locks. Falls back to a private app-server when the daemon cannot be reached. Always off on Windows.',
    )
    .default(true)
    .volatile(),

  qoderBin: Schema.string()
    .description('Path to the qodercli executable when using the Qoder engine. Empty auto-detects npm global installs or PATH.')
    .default('')
    .volatile(),

  qoderMaxLiveSessions: Schema.number()
    .description('Maximum number of concurrent live qodercli ACP subprocesses kept warm in memory before LRU eviction.')
    .default(6)
    .min(1)
    .max(32)
    .volatile(),

  antigravityBin: Schema.string()
    .description('Path to the agy executable when using the Antigravity engine. Empty auto-detects ~/.local/bin/agy or PATH.')
    .default('')
    .volatile(),

  antigravityMaxLiveSessions: Schema.number()
    .description('Maximum number of concurrent live agy ACP subprocesses kept warm in memory before LRU eviction.')
    .default(6)
    .min(1)
    .max(32)
    .volatile(),

  paseoUrl: Schema.string()
    .description(
      'Paseo daemon WebSocket URL. Empty reads ~/.paseo/paseo.pid listen address, then falls back to ws://127.0.0.1:6767/ws.',
    )
    .default('')
    .volatile(),

  paseoHome: Schema.string()
    .description(
      'Paseo home directory holding paseo.pid and local-credential. Empty uses ~/.paseo.',
    )
    .default('')
    .volatile(),

  paseoPassword: Schema.string()
    .description(
      'Optional password for a remote Paseo daemon. Empty uses the local credential file from paseoHome.',
    )
    .role('secret')
    .default('')
    .volatile(),

  paseoClientId: Schema.string()
    .description('Client id the gateway registers with the Paseo daemon. Defaults to feishu-gateway.')
    .default('feishu-gateway')
    .volatile(),

  paseoDefaultProvider: Schema.string()
    .description(
      'Default Paseo provider id for new sessions (claude, codex, qoder, …). Empty prefers codex, then claude, then the first ready provider.',
    )
    .default('')
    .volatile(),

  paseoDefaultModel: Schema.string()
    .description(
      'Default Paseo model id inside paseoDefaultProvider, e.g. oneai/gpt-6.1-sol. Empty uses the provider default.',
    )
    .default('')
    .volatile(),

  defaultMembers: Schema.array(Schema.string())
    .description(
      'System administrators invited when a session group is created. With adminsOnlyInGroups, they may drive any session group. /new <name> also invites the person who typed it. Use open ids (ou_…). Per-group temporary administrators come from /add-admin inside a group, and never write this list.',
    )
    .default([])
    .volatile(),

  adminsOnlyInGroups: Schema.boolean()
    .description(
      'In session groups, only administrators are admitted as prompts or commands: defaultMembers (system, deployment-wide) plus the group’s own temporary ones added with /add-admin. Others get one rate-limited hint. Turn off to let any member drive the agent.',
    )
    .default(true)
    .volatile(),

  groupReplyMode: Schema.union(GROUP_REPLY_MODES)
    .description(
      '群回复开关。all = 群里每条有权限的消息都会送进会话（默认；自己的会话群里不用每次都 @机器人）；mention = 只有 @机器人 的消息和命令才会送进会话，适合有多个成员或多个机器人的群。私聊永远回复。单个群可以用 /reply 单独覆盖，不跟随这里。',
    )
    .default('all')
    .volatile(),

  groupNamePrefix: Schema.string()
    .description(
      'Optional prefix applied only when this plugin creates a group, e.g. "[项目A]". It is combined with the creator-supplied initial group name or the stable 新会话 placeholder. Later group renames are controlled entirely by Feishu users and are never rewritten by session titles, archive state, or binding changes.',
    )
    .default('')
    .volatile(),

  tagSessionGroups: Schema.boolean()
    .description(
      'Label session groups created with /new <name> with their engine and model. Use /tag sync to backfill labels on these groups. Requires im:tag:write and im:biz_entity_tag_relation:write.',
    )
    .default(false)
    .volatile(),

  agentPreset: Schema.string()
    .description(
      'Agent preset (模式) for sessions this channel creates. Each chat can override it with /mode, and that choice wins over this. Empty uses the deployment default.',
    )
    .default('')
    .volatile(),

  streaming: Schema.boolean()
    .description('Reply with a live streaming card instead of a single message.')
    .default(true)
    .volatile(),

  translateThinking: Schema.boolean()
    .description(
      '把飞书思维链里的英文思考译成中文后再显示。只翻译思考过程，正文和工具调用保持原样。使用本渠道的飞书应用凭证调用文本翻译（translation:text）。限频、超时、未开通权限或译文不可用时自动改回原文。',
    )
    .default(true)
    .volatile(),

  allowChats: Schema.array(Schema.string())
    .description('Group chat ids allowed to use the channel. Empty allows every chat the app can see.')
    .default([])
    .volatile(),

  skillsHidden: Schema.array(Schema.string())
    .description(
      '不在飞书斜杠命令里出现的技能。留空表示全部发布；支持 `*` 通配（例如 lark-* 屏蔽整包 lark 技能，office-ppt* 屏蔽一类），逗号分隔。只是不发布到面板，技能本身仍然可以让我调用。',
    )
    .default([])
    .volatile(),

  hitlApproval: Schema.boolean()
    .description('Render Harness approval requests as Feishu cards.')
    .default(true)
    .volatile(),

  approvalMode: Schema.union(APPROVAL_MODES)
    .description(
      '工具审批策略。auto = 全部自动同意（默认，免审批直接执行，避免频繁点确认或 5 分钟超时中断）；risk = 按情况审批，普通读写和常规命令自动同意，仅命中高危特征（如 rm -rf、git push -f、git reset --hard、sudo 等）时才弹飞书审批卡；manual = 每次工具调用都弹卡审批（点击一次「本会话都通过」后本会话内所有常规工具均不再询问）。',
    )
    .default('auto')
    .volatile(),

  hitlQuestions: Schema.boolean()
    .description('Render ask_user_question prompts as Feishu cards.')
    .default(true)
    .volatile(),

  hitlTimeoutMs: Schema.number()
    .description('How long a card waits for a click. On timeout an approval is treated as not approved (fail-closed, the turn continues); a question goes to the other answerers.')
    .default(300_000)
    .min(1_000)
    .volatile(),

  processPanel: Schema.boolean()
    .description('Show the collapsed process panel on a streaming reply: the tools the agent ran, its plan, and their timings.')
    .default(true)
    .volatile(),

  replyFooter: Schema.string()
    .description('A line appended to every finished reply, e.g. a signature or an escalation contact. Empty adds nothing.')
    .default('')
    .volatile(),

  sessionListLimit: Schema.number()
    .description('Conversations per page in the workspace /workspace focuses on. Values above 6 are capped so the card stays under the size limit.')
    .default(10)
    .min(1)
    .max(20)
    .volatile(),

  ownerOnlyCommands: Schema.boolean()
    .description(
      'In group chats, restrict the commands that decide what the conversation does next or move data in or out of it (/new, /compact, /cd, /set, /debug, /env, /mode, /send, /q, /add-admin, /remove-admin) to the person who started the conversation. A group’s administrators always pass. Direct messages are never restricted.',
    )
    .default(true)
    .volatile(),

  autoSteer: Schema.boolean()
    .description(
      '任务进行中发的消息直接插进当前任务（Claude Code、Codex、Kiro、DeepSeek Harness 支持），最后一次回答覆盖所有消息，不打断也不用排队。关闭后改为排到下一轮。Cursor、Qoder、Antigravity 不会自动插话；在队列里点「插话」会打断当前轮并立刻执行该条消息。',
    )
    .default(true)
    .volatile(),

  groupMentions: Schema.boolean()
    .description('群聊回复里的 @姓名 自动变成真正的飞书 @（只认本群成员，重名或不认识的名字保持原样，不会 @所有人）。')
    .default(true)
    .volatile(),
  groupContext: Schema.boolean()
    .description('群聊上下文：被@才回复的群里，用户提到群里的讨论时，模型运行 feishu-gateway context 读本群（话题群里只读本话题）。只有一个人的群不读。每个群可以在 /reply 里单独关掉。')
    .default(true)
    .volatile(),

  autoUpdate: Schema.boolean()
    .description('Automatically apply gateway updates in the background when idle. Default is false (notify user via Feishu card and let the user click to update).')
    .default(false)
    .volatile(),

  telemetry: Schema.boolean()
    .description(
      'Send a daily install heartbeat (install id, owner union_id and name, version, platform, enabled engines) so the maintainers can count installs. No chat content, paths or credentials are sent. Disable to opt out.',
    )
    .default(true)
    .volatile(),

  autoProjectAvatar: Schema.boolean()
    .description(
      'Automatically generate one stable project avatar after this plugin creates a session group. The automatic profile sends the project name, manifest metadata, technology names, and top-level file layout to the configured image API, but not README text. Disable to keep Feishu’s default avatar until /avatar is run manually.',
    )
    .default(true)
    .volatile(),

  avatarImageBaseUrl: Schema.string()
    .description('OpenAI-compatible image API base URL used for automatic project avatars and /avatar redesigns. Empty disables project avatars until configured.')
    .default('')
    .volatile(),

  avatarImageApiKey: Schema.string()
    .description('API key for automatic project avatars and /avatar. Empty uses a key already paired with the configured image gateway on this machine.')
    .role('secret')
    .default('')
    .volatile(),

  avatarImageModel: Schema.string()
    .description('Image model used for project avatar generation.')
    .default('gpt-image-2.5-sunburst')
    .volatile(),

  avatarPrompt: Schema.string()
    .description(
      'Saved art direction for project avatars. Empty uses the built-in cartoon anime girl, with a theme color and one large prop chosen from the project. When set, later projects use this direction and the project facts are still attached.',
    )
    .default('')
    .volatile(),

  logLevel: Schema.union(LOG_LEVELS)
    .description('Channel log verbosity.')
    .default('info')
    .volatile(),
}).description(
  'Feishu channel: credentials, session and workspace routing, streaming replies, slash commands, scan-to-bind, and human-in-the-loop behaviour.',
);

export default Config;
