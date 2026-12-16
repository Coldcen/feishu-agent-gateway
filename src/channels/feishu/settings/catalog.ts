/**
 * The settings a system owner can change from Feishu (`src/channels/feishu/settings/catalog.ts`).
 *
 * **Every setting is changed here, not in a file.** A deployment's owner talks to the bot; the settings
 * page of the Host is not where they are, and hand-editing `gateway-config.json` is not something to ask
 * of anybody. So each field of `shared/schema.ts` that a person may reasonably want to change is described
 * once below — its section, its label, its kind — and both the `/settings` card and the click handler are
 * driven from this list. A field that is not here is managed by its own flow: the app credentials by the
 * bind ceremony, the admin list by `/admin`.
 *
 * Kinds:
 *  - `toggle`: a boolean, flipped by one chip.
 *  - `choice`: one value of a fixed list, picked from a dropdown.
 *  - `number`: one of a few sensible values, picked from a dropdown (a free number field invites typos).
 *  - `text`: a short string, typed into an input and saved by the section's form.
 *  - `secret`: like text, but the card never shows the stored value, only whether one is set.
 *  - `link`: not a value here; a chip that opens the card that already owns it.
 *
 * @module src/channels/feishu/settings/catalog
 */

import { ENGINE_IDS } from '../../../engines/catalog.js';

export type SettingKind = 'toggle' | 'choice' | 'number' | 'text' | 'secret' | 'link';

export interface SettingOption {
  value: string | number | boolean;
  label: string;
}

export interface SettingSpec {
  /** The config key, as `shared/config.ts` names it. Absent on a `link`. */
  key?: string;
  /** Stable id for the row; the key when there is one. */
  id: string;
  section: SettingSectionId;
  label: string;
  /** One line under the label: what changes, in the reader's words. */
  hint?: string;
  kind: SettingKind;
  options?: SettingOption[];
  /** For a `link`: the action and op the chip sends. */
  target?: { action: string; op: string; label: string };
  /** For `text`: the longest value accepted. */
  maxLength?: number;
  placeholder?: string;
  /** Shown under 「高级」 inside the section, collapsed. */
  advanced?: boolean;
  /** Recycle live adapters of this engine after a change: the value rides on their launch. */
  recycles?: string;
}

export type SettingSectionId = 'conversation' | 'group' | 'engine' | 'avatar' | 'maintenance';

export const SETTING_SECTIONS: Array<{ id: SettingSectionId; title: string; summary: string }> = [
  { id: 'conversation', title: '对话', summary: '插话、回复卡片、审批' },
  { id: 'group', title: '群聊', summary: '回复方式、权限、建群' },
  { id: 'engine', title: '引擎', summary: '默认引擎、工作区、进程' },
  { id: 'avatar', title: '项目头像', summary: '自动生成与图片接口' },
  { id: 'maintenance', title: '维护', summary: '更新、日志、统计' },
];

const MINUTES = (values: number[]) => values.map((m) => ({ value: m * 60_000, label: `${m} 分钟` }));
const COUNTS = (values: number[]) => values.map((n) => ({ value: n, label: String(n) }));
const ENGINE_LABELS: Record<string, string> = {
  dsh: 'DeepSeek Harness',
  cursor: 'Cursor',
  claude: 'Claude Code',
  kiro: 'Kiro',
  codex: 'Codex',
  qoder: 'Qoder',
  antigravity: 'Antigravity',
  paseo: 'Paseo',
};

export const SETTINGS: SettingSpec[] = [
  // ── 对话 ──────────────────────────────────────────────────────────────────────────
  {
    key: 'autoSteer',
    id: 'autoSteer',
    section: 'conversation',
    label: '任务中插话',
    hint: '任务进行中发的消息直接插进当前任务，一次回答覆盖全部；关闭后排到下一轮。Cursor、Qoder、Antigravity 不会自动插话，点队列里的「插话」会打断当前轮并立刻执行',
    kind: 'toggle',
  },
  {
    key: 'streaming',
    id: 'streaming',
    section: 'conversation',
    label: '流式回复卡片',
    hint: '边生成边显示；关闭后等回答完整再发一条消息',
    kind: 'toggle',
  },
  {
    key: 'translateThinking',
    id: 'translateThinking',
    section: 'conversation',
    label: '思维链中文',
    hint: '只把英文思考译成中文。正文和工具不翻译；限频、失败或未开通「文本翻译」权限时仍显示原文',
    kind: 'toggle',
  },
  {
    key: 'processPanel',
    id: 'processPanel',
    section: 'conversation',
    label: '过程面板',
    hint: '回复卡片里折叠显示调用的工具、计划和耗时',
    kind: 'toggle',
  },
  {
    key: 'hitlApproval',
    id: 'hitlApproval',
    section: 'conversation',
    label: '审批卡片',
    hint: '需要审批的工具调用发卡片确认',
    kind: 'toggle',
  },
  {
    key: 'hitlQuestions',
    id: 'hitlQuestions',
    section: 'conversation',
    label: '提问卡片',
    hint: 'Agent 向你提问时发选项卡片',
    kind: 'toggle',
  },
  {
    id: 'approvalMode',
    section: 'conversation',
    label: '工具审批策略',
    hint: '全部自动同意、按风险审批或每次审批',
    kind: 'link',
    target: { action: 'preset', op: 'view', label: '去运行模式设置' },
  },
  {
    key: 'hitlTimeoutMs',
    id: 'hitlTimeoutMs',
    section: 'conversation',
    label: '卡片等待时长',
    hint: '审批卡片超时按未同意处理，提问卡片超时交给其他回答方式',
    kind: 'number',
    options: MINUTES([2, 5, 10, 30, 60]),
  },
  {
    key: 'replyFooter',
    id: 'replyFooter',
    section: 'conversation',
    label: '回复页脚',
    hint: '每条完成的回复末尾附加一行，例如签名或联系人；留空不加',
    kind: 'text',
    maxLength: 120,
    placeholder: '例如：有问题请找 @运维值班',
    advanced: true,
  },
  {
    key: 'redactKeywords',
    id: 'redactKeywords',
    section: 'conversation',
    label: '打码关键词',
    hint: '发到飞书的内容里遮住这些词（逗号分隔），模型看到的不受影响',
    kind: 'text',
    maxLength: 500,
    placeholder: '例如：内部域名, 客户名',
    advanced: true,
  },

  // ── 群聊 ──────────────────────────────────────────────────────────────────────────
  {
    key: 'groupReplyMode',
    id: 'groupReplyMode',
    section: 'group',
    label: '默认回复方式',
    hint: '单个群可以用 /reply 单独设置，不跟随这里',
    kind: 'choice',
    options: [
      { value: 'all', label: '任何消息都回复' },
      { value: 'mention', label: '被 @ 才回复' },
    ],
  },
  {
    key: 'groupMentions',
    id: 'groupMentions',
    section: 'group',
    label: '回复里 @ 群成员',
    hint: '回答里写到「@姓名」时真正 @ 到这个人；重名或不认识的名字保持原样，不会 @所有人',
    kind: 'toggle',
  },
  {
    key: 'groupContext',
    id: 'groupContext',
    section: 'group',
    label: '群聊上下文',
    hint: '被@才回复的群里，用户提到群里的讨论时，模型运行 feishu-gateway context 读当前群或话题；只有一个人的群不读。每个群可在 /reply 单独关闭',
    kind: 'toggle',
  },
  {
    key: 'adminsOnlyInGroups',
    id: 'adminsOnlyInGroups',
    section: 'group',
    label: '只有管理员能驱动',
    hint: '会话群里只接受管理员的消息和命令，其他人收到一句提示',
    kind: 'toggle',
  },
  {
    key: 'ownerOnlyCommands',
    id: 'ownerOnlyCommands',
    section: 'group',
    label: '改变会话的命令仅发起人',
    hint: '/new、/compact、/mode 等只有发起对话的人和管理员能用',
    kind: 'toggle',
  },
  {
    id: 'admins',
    section: 'group',
    label: '管理员',
    hint: '在群里用 /admin -add @某人 添加本群临时管理员',
    kind: 'link',
    target: { action: 'menu', op: 'help', label: '查看 /admin 用法' },
  },
  {
    key: 'autoBindOnBotAdded',
    id: 'autoBindOnBotAdded',
    section: 'group',
    label: '首次对话自动绑定',
    hint: '在未绑定的普通群里首次向机器人发消息时，用默认引擎和工作区建会话',
    kind: 'toggle',
  },
  {
    key: 'tagSessionGroups',
    id: 'tagSessionGroups',
    section: 'group',
    label: '给会话群打标签',
    hint: '为 /new 群名 创建的会话群添加引擎和模型标签',
    kind: 'toggle',
  },
  {
    key: 'groupNamePrefix',
    id: 'groupNamePrefix',
    section: 'group',
    label: '群名前缀',
    hint: '只在机器人新建群时加在群名前面',
    kind: 'text',
    maxLength: 20,
    placeholder: '例如：[项目A]',
  },

  // ── 引擎 ──────────────────────────────────────────────────────────────────────────
  {
    id: 'defaultEngine',
    section: 'engine',
    label: '默认引擎',
    hint: '新会话使用的引擎',
    kind: 'link',
    target: { action: 'engine', op: 'view', label: '去引擎设置' },
  },
  {
    key: 'defaultWorkspace',
    id: 'defaultWorkspace',
    section: 'engine',
    label: '默认工作区',
    hint: '没有指定目录时新会话进入的文件夹（绝对路径）',
    kind: 'text',
    maxLength: 400,
    placeholder: '/Users/me/projects/app',
  },
  {
    key: 'codexYolo',
    id: 'codexYolo',
    section: 'engine',
    label: 'Codex 无审查放行',
    hint: '自动放行的操作跳过 Guardian 审查（YOLO）。危险操作不再有第二道安全网',
    kind: 'toggle',
    recycles: 'codex',
  },
  {
    key: 'codexSharedDaemon',
    id: 'codexSharedDaemon',
    section: 'engine',
    label: 'Codex 共享本机服务',
    hint: '和 Codex 桌面版共用本机 app-server，避免会话文件锁互相抢。关闭后每个飞书会话单独起进程。Windows 上始终关闭',
    kind: 'toggle',
    recycles: 'codex',
  },
  {
    key: 'claudeHideSubscription',
    id: 'claudeHideSubscription',
    section: 'engine',
    label: 'Claude 只用 API Key',
    hint: '不使用 Claude 订阅登录，只允许 API Key 或第三方网关',
    kind: 'toggle',
    recycles: 'claude',
  },
  ...(['claude', 'codex', 'kiro', 'qoder', 'antigravity'] as const).map((engine) => ({
    key: `${engine}MaxLiveSessions`,
    id: `${engine}MaxLiveSessions`,
    section: 'engine' as const,
    label: `${ENGINE_LABELS[engine]} 同时运行的会话`,
    hint: '超过后最久没用的会话进程会被关闭，下次发消息再拉起',
    kind: 'number' as const,
    options: COUNTS([2, 4, 6, 8, 12, 16]),
    advanced: true,
  })),
  ...ENGINE_IDS.filter((engine) => engine !== 'dsh' && engine !== 'paseo').map((engine) => ({
    key: `${engine}Bin`,
    id: `${engine}Bin`,
    section: 'engine' as const,
    label: `${ENGINE_LABELS[engine] ?? engine} 可执行文件`,
    hint: '留空自动探测；只有装在非标准位置时才需要填',
    kind: 'text' as const,
    maxLength: 400,
    placeholder: '留空自动探测',
    advanced: true,
    recycles: engine,
  })),
  {
    key: 'paseoUrl',
    id: 'paseoUrl',
    section: 'engine',
    label: 'Paseo Daemon 地址',
    hint: '留空自动读取 ~/.paseo/paseo.pid，默认 ws://127.0.0.1:6767/ws；远程 daemon 才需要填',
    kind: 'text',
    maxLength: 300,
    placeholder: 'ws://127.0.0.1:6767/ws',
    advanced: true,
    recycles: 'paseo',
  },
  {
    key: 'paseoHome',
    id: 'paseoHome',
    section: 'engine',
    label: 'Paseo 配置目录',
    hint: '包含 paseo.pid 与 local-credential；留空使用 ~/.paseo',
    kind: 'text',
    maxLength: 400,
    placeholder: '~/.paseo',
    advanced: true,
    recycles: 'paseo',
  },
  {
    key: 'paseoDefaultProvider',
    id: 'paseoDefaultProvider',
    section: 'engine',
    label: 'Paseo 默认 Provider',
    hint: '新会话默认 provider（claude / codex / qoder 等）；留空优先 codex，再 claude',
    kind: 'text',
    maxLength: 80,
    placeholder: 'codex',
    advanced: true,
    recycles: 'paseo',
  },
  {
    key: 'paseoDefaultModel',
    id: 'paseoDefaultModel',
    section: 'engine',
    label: 'Paseo 默认模型',
    hint: '对应 provider 的模型 id，例如 oneai/gpt-6.1-sol；留空使用 provider 默认模型',
    kind: 'text',
    maxLength: 200,
    placeholder: 'oneai/gpt-6.1-sol',
    advanced: true,
    recycles: 'paseo',
  },
  {
    key: 'paseoPassword',
    id: 'paseoPassword',
    section: 'engine',
    label: 'Paseo Daemon 密码',
    hint: '仅远程 daemon 需要；本机默认读取 ~/.paseo/local-credential',
    kind: 'secret',
    maxLength: 300,
    advanced: true,
    recycles: 'paseo',
  },

  // ── 项目头像 ──────────────────────────────────────────────────────────────────────
  {
    key: 'autoProjectAvatar',
    id: 'autoProjectAvatar',
    section: 'avatar',
    label: '新建群自动生成头像',
    hint: '会把项目名、技术栈和顶层目录结构发给图片接口，不发 README',
    kind: 'toggle',
  },
  {
    key: 'avatarImageBaseUrl',
    id: 'avatarImageBaseUrl',
    section: 'avatar',
    label: '图片接口地址',
    kind: 'text',
    maxLength: 300,
    placeholder: 'https://api.example.com/v1',
    advanced: true,
  },
  {
    key: 'avatarImageModel',
    id: 'avatarImageModel',
    section: 'avatar',
    label: '图片模型',
    kind: 'text',
    maxLength: 80,
    advanced: true,
  },
  {
    key: 'avatarImageApiKey',
    id: 'avatarImageApiKey',
    section: 'avatar',
    label: '图片接口 Key',
    hint: '只保存在本机；卡片上只显示是否已设置',
    kind: 'secret',
    maxLength: 300,
    advanced: true,
  },

  // ── 维护 ──────────────────────────────────────────────────────────────────────────
  {
    id: 'autoUpdate',
    section: 'maintenance',
    label: '自动更新',
    hint: '空闲时自动安装网关更新',
    kind: 'link',
    target: { action: 'update', op: 'view', label: '去版本更新' },
  },
  {
    key: 'telemetry',
    id: 'telemetry',
    section: 'maintenance',
    label: '安装统计',
    hint: '每天发一次安装心跳（版本、平台、启用的引擎），不含对话内容、路径和凭据',
    kind: 'toggle',
  },
  {
    key: 'logLevel',
    id: 'logLevel',
    section: 'maintenance',
    label: '日志级别',
    kind: 'choice',
    options: [
      { value: 'error', label: '只记错误' },
      { value: 'warn', label: '警告' },
      { value: 'info', label: '常规（默认）' },
      { value: 'debug', label: '调试' },
    ],
  },
  {
    key: 'sessionListLimit',
    id: 'sessionListLimit',
    section: 'maintenance',
    label: '会话列表每页条数',
    kind: 'number',
    options: COUNTS([5, 10, 15, 20]),
    advanced: true,
  },
  {
    id: 'skillsHidden',
    section: 'maintenance',
    label: '面板里隐藏的技能',
    kind: 'link',
    target: { action: 'skill', op: 'view', label: '去技能管理' },
  },
];

const BY_ID = new Map<string, SettingSpec>(SETTINGS.map((spec) => [spec.id, spec]));

/** The spec for one row id, or undefined. */
export const settingById = (id: unknown): SettingSpec | undefined => BY_ID.get(String(id ?? ''));

/** A stored value, read back the way the card shows it. */
export function settingValue(spec: SettingSpec, config: Record<string, any>): any {
  if (!spec.key) return undefined;
  const value = config?.[spec.key];
  if (spec.key === 'redactKeywords') return Array.isArray(value) ? value.join(', ') : '';
  return value;
}

/**
 * Turn a value from the card into what the config stores, or explain why not.
 *
 * Validation lives here because the card is a trust boundary like any other input: a dropdown's value
 * comes back as a string the client may have edited, and a typed path may not be absolute.
 */
export function coerceSetting(spec: SettingSpec, raw: unknown): { value?: any; error?: string } {
  switch (spec.kind) {
    case 'toggle':
      if (typeof raw === 'boolean') return { value: raw };
      if (raw === 'on' || raw === 'true') return { value: true };
      if (raw === 'off' || raw === 'false') return { value: false };
      return { error: '开关的值不对' };
    case 'choice':
    case 'number': {
      const match = (spec.options ?? []).find((option) => String(option.value) === String(raw));
      return match ? { value: match.value } : { error: '不在可选范围内' };
    }
    case 'text':
    case 'secret': {
      const text = String(raw ?? '').trim();
      if (spec.maxLength && text.length > spec.maxLength) return { error: `最多 ${spec.maxLength} 个字` };
      if (spec.key === 'redactKeywords') {
        // Commas or line breaks separate the words; any other control character is refused.
        const words = text.split(/[,，\r\n]/).map((word) => word.trim()).filter(Boolean);
        if (words.some((word) => /[\u0000-\u001f]/.test(word))) return { error: '不能包含控制字符' };
        return { value: [...new Set(words)] };
      }
      if (/[\u0000-\u001f]/.test(text)) return { error: '不能包含换行或控制字符' };
      if ((spec.key === 'defaultWorkspace' || spec.key?.endsWith('Bin')) && text && !/^(?:\/|[A-Za-z]:[\\/]|~[\\/])/.test(text)) {
        return { error: '请填绝对路径' };
      }
      if (spec.key === 'avatarImageBaseUrl' && text && !/^https?:\/\//i.test(text)) return { error: '请填 http(s) 地址' };
      return { value: text };
    }
    default:
      return { error: '这一项不能在这里修改' };
  }
}
