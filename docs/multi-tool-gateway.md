# 从「DSH 专用渠道」到「多工具可切换的控制平面」

> 注：本文写于源码迁到 `src/` 之前，文中的 `lib/…` 路径是旧布局；对应位置见 README 的「源码地图」。

> 一份头脑风暴 + 架构提案。目标：让飞书渠道不再只服务 DeepSeek Harness 一个后端，而是能在同一个聊天里
> 切换 Claude Code / Codex / Cursor CLI / DSH，并且真的能改代码。
>
> 本文分三类内容，阅读时请区分：
> **[实证]** = 从本仓库或本机 DSH 安装包里读出来的事实；**[判断]** = 我的推论；**[待验证]** = 需要外部调研确认。

---

## 0. 先给结论

**[判断] 需要中间层，但不是"再写一个网关服务"，而是"把已经存在的那条缝切干净"。**

四个论断：

1. **现在真正绑死 DSH 的不是"渠道"，而是 4 个缝。** 飞书这一侧（连接、卡片、流式、HITL、命令、群管理、
   状态存储、扫码绑定、诊断）大约 80% 的代码与 DSH 无关。绑死的是一个很小的面：入站提示、出站事件流、
   审批瀑布、控制面命令。切干净这 4 个缝，插件就变成了"渠道层 + 可插拔后端"。

2. **DSH 自己已经把答案写好了一半，而且用的是标准协议。** **[实证]** 本机 DSH 包里带着
   `@agentclientprotocol/sdk` 与 `@deepseek-ai/dsh-acp`——DSH 已经是一个 **ACP server**
   （`pnpm dsh --profile acp`）。ACP 的事件模型（`session/update` 的 delta / tool_call / plan /
   available_commands_update / config_option_update + `session/request_permission`）
   **几乎一对一覆盖了飞书渠道现在需要的能力**。所以中间层的"南向协议"不必自研，ACP 就是候选。

3. **因此推荐路线是：把飞书渠道做成一个"控制平面 + 可插拔后端"，南向对第三方 Agent 统一用 ACP，
   对 DSH 保留原生集成，北向仍然是飞书卡片。** 新增一个工具 = 接一个 ACP 桥（或者对一个只会 CLI 的工具
   写一个很薄的 ACP wrapper），而不是在插件里再写一坨 if-else。

   **为什么 DSH 不换成 ACP：** **[实证]** DSH 的 ACP server 明确"刻意不提供 DSH 专用呈现数据与交互式 UI"，
   并会省略或拒绝 `mode`、`commands`、`plan`、`terminal`、客户端文件系统操作与 `elicitation`。
   也就是说走 ACP 会**丢掉现在飞书卡片已经有的 `/mode` 预设、原生 `/` 面板与 skills、目标条、
   提问卡**。现有 Cordis 集成比 ACP 面更丰富，**所以 DSH 保持原生，ACP 只用于第三方后端**。

还有一个必须说清楚的分叉：**"人在飞书切换主 Agent"和"DSH 把别人当子 Agent"是两件事。**
后者 DSH 已经做了（subagent provider registry），前者才是你需要的。

4. **中间层真正的价值不是"协议翻译"，是"握住写入与执行"。** **[已确认]** 在 ACP 里，
   `fs/write_text_file` 与 `terminal/create` 是 **Agent 调用 Client** 的方法，且要先看客户端声明的能力。
   所以只要我们的网关声明 `fs` + `terminal`，理论上每一次落盘和每一条命令都要过我们的手——
   审批、隔离、diff、安全边界四件事同时成立，而且不依赖后端自己有没有权限提示（见 §5.7）。
   ⚠️ **但 2026-10-14 实测（§12.3）：这是"协议提供的能力"，不是"所有 agent 都会用"——
   Cursor 声明了也不用，自己写文件、自己跑命令。所以它是逐后端的能力，必须实测并写进 `capabilities`。**

---

## 1. 现状解剖：能力到底绑在哪

### 1.1 插件的外部形态 **[实证]**

`package.json` / `index.js`：这是一个 **Cordis 插件**，由 DSH Loader 加载，入口是 `apply(ctx, rawConfig)`，
`export const name = 'channel-feishu'`，`inject = []`（不硬依赖任何服务，缺了在运行时用人类可读的消息报错）。
它只能活在 DSH 进程里。这一点决定了：

- 想在 Cursor/Codex 的宿主机上"直接用这个插件"，不可能——那些工具没有 Cordis 宿主。
- 想让它在 DSH 之外跑，必须把 `ctx` 换成别的东西。这就是"中间层"问题的真正起点。

### 1.2 耦合面清单 **[实证]**

把所有 `ctx.get(...)` / `ctx.on(...)` 加起来，DSH 对渠道的约束只有这些：

| 类别 | 具体面 | 用在哪 |
|---|---|---|
| 控制面服务 | `sessionController`（`prompt` / `cancel` / `updateQueue` / `resolveAgent` / `inspect` / `list` / `projections` / `selectModel`） | 发消息、停止、插话、状态、模型 |
| | `goals`（CAS `ref`，`get/create/edit/pause/resume/complete/block/clear`） | 目标条 |
| | `workspaceRegistry`（含 `archiveSession`）/ `workspaceChanges` / `sessionQuery` / `tokenMeter` | 工作区、改动、统计 |
| | `agents` / `agentPresets` / `agentDefaultModel` / `sessions` / `sessionProjections` / `sessionSkillCatalog` | `/mode`、`/model`、`/skills` |
| | `settings` / `webServer` | 配置热更新、扫码绑定与面板 |
| 持久事件 | `turn/start`、`turn/end`、`assistant/attempt`、`assistant/message`、`tool/call`、`tool/result`、`goal/change`、`agent/inbox/spliced`、`workspace/changes`、`compaction/prune`、`session/event`、`session/title` | 回复卡片、工具时间线、目标条、队列、改动 |
| 实时事件 | `agent/assistant-stream`（token delta、reasoning delta、tool-call delta） | 打字机 |
| Waterfall（可代答） | `approval/request` → `'allowed-once' \| 'rejected' \| 'cancelled' \| 'unavailable'`；`user-questions/request` → `{answers}` | 审批卡、提问卡 |

**[判断] 这就是全部。** 换句话说，"DSH 专属"编译下来是：**15 个左右的读接口 + 13 个事件名 + 2 个可拦截请求**。
这不是"深度绑定"，这是一个没有被命名的 port。

### 1.3 可复用的渠道资产 **[实证]**

与后端无关、可以直接复用的部分（也都已经被大量测试覆盖，`scripts/` 下 9 个测试套件 + `fake-feishu` 假服务器）：

- `lib/lark.js` + `lib/feishu-api/`：长连接、凭证、消息、群、面板、错误分类、token。
- `lib/cards/` + `lib/cardkit.js`：**最有价值的部分**。CardKit 流式卡片、5 层嵌套上限、30KB 上限、
  `streaming_mode` 十分钟自关、`sequence` 高水位、打印节奏、排队与恢复。这些是踩出来的知识，换任何一个后端都还在。
- `lib/bridge/hitl.js`：把"要人点一下"的请求变成卡片按钮，含 3 秒回调、claim/next 语义、超时与 abort、
  绝不悬挂 agent 的死锁教训。
- `lib/commands/`：24 个命令的解析、面板同步、权限分级、surface 规则。
- `lib/bridge/groups/`、`lib/store.js`、`lib/bind*.js`、`lib/doctor.js`、`lib/diagnostics.js`。

**[判断] 迁移成本的大头在渠道层，而渠道层基本不用动。** 这是个好消息。

### 1.4 `HarnessAdapter` 已经是一个"没写接口的适配器" **[实证]**

`lib/commands/harness.js` 的模块注释写着：*"每个命令处理器读一个小快照、调一个小动作；两者都不知道 DSH 存在，
这个模块是唯一知道 Harness `Session` 就是本渠道所谓 conversation 的地方。"* 这是正确的直觉，只是：

- 它的方法签名是**命令的形状**（`presetCatalog()`、`sessionStats()`、`listSessions()`），不是**运行时的形状**；
- 它只服务命令面，不服务入站提示、出站事件、HITL 这三个更重的缝；
- 它仍然在 25 个地方直接 `ctx.get`，其他模块（`events.js`、`sessions.js`、`hitl.js`、`workspace.js`）绕过它自己拿 `ctx`。

**[判断] 修法不是重写，是把这个直觉补完：抽一个 `AgentRuntime` port，把上面 1.2 的三类面全部收进去，
`HarnessAdapter` 成为一个实现，其余模块只依赖 port。**

---

## 2. 关键发现：DSH 本体已经给了标准答案

这一节是本次调研最重要的部分，全部 **[实证]** 自 `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/`。

### 2.1 DSH 已经是 ACP server

`@deepseek-ai/dsh-acp` 的 README：*"面向程序化客户端与维护者的仅自动化 ACP 服务器，用于通过 JSON-RPC stdio
驱动 DeepSeek Harness agent…运行 `pnpm dsh --profile acp` 可启动服务器"*。

它公布的 ACP 面包括：`session/new`、`session/list`、`session/resume`、`session/close`、
`session/set_config_option`（model / reasoning_effort）、`session/prompt`、`session/cancel`、
`session/update`、`session/request_permission`。服务器不需要认证（"authenticate 立即成功"）。

**[实证] 但它同时明确"不支持的界面会被省略或拒绝"：`session/load`、删除、fork、附加目录、
SSE / ACP 传输 MCP、**`mode`、`commands`、`plan`、`terminal`、客户端文件系统操作、`elicitation`**。**

**[判断] 这条限制是本次调研最重要的修正，含义有两层：**

- **好的一面**：ACP 覆盖了"渠道的骨架"——流式文本与思考、工具生命周期、模型切换、权限请求、会话列表/恢复。
  这三样（streaming / tools / permission）正是第三方后端最难自己造的，ACP 白送。
- **不好的一面**：DSH 的 ACP 面**比它自己的 Cordis 面窄**。如果为了"统一"把 DSH 也换成 ACP，
  会丢掉 `/mode` 预设、原生 `/` 面板与 skills、目标条、提问卡、队列/插话、改动摘要、标题、compaction 提示。
  **所以 DSH 必须保留原生集成。**

**结论：ACP 是"第三方后端的南向标准"，不是"DSH 的替代接口"。**

### 2.2 本机安装的 ACP schema 覆盖了渠道需要的几乎全部语义

从 `@agentclientprotocol/sdk/dist/schema/zod.gen.js` 实际读出的枚举（不是猜的）：

- `sessionUpdate` 变体：`agent_message_chunk`、`agent_thought_chunk`、`user_message_chunk`、
  `tool_call`、`tool_call_update`、`plan`、`available_commands_update`、`current_mode_update`、
  `config_option_update`、`usage_update`、`session_info_update`。
- 工具种类：`read | edit | delete | move | search | execute | think | fetch | other`；
  状态：`pending | in_progress | completed | failed`。
- 权限选项：`allow_once | allow_always | reject_once | reject_always`。
- 客户端方法：`fs/read_text_file`、`fs/write_text_file`、`terminal/create|output|wait_for_exit|kill|release`。
- 会话方法：`session/new|load|resume|list|fork|delete|close|set_mode|set_config_option|cancel|prompt|request_permission`。

**把它和 1.2 的表并排看，几乎是一一对应：**

| 飞书渠道现在要什么 | ACP 里是什么 |
|---|---|
| `agent/assistant-stream` 的文本 delta | `session/update{agent_message_chunk}` |
| reasoning delta | `session/update{agent_thought_chunk}` |
| `tool/call` / `tool/result` 时间线 | `session/update{tool_call}` + `tool_call_update` |
| `/model` 选择器 | `session/set_config_option{model}` + `config_option_update` |
| `/mode`（Agent preset） | `session/set_mode` + `current_mode_update` |
| 目标条 `goal/change` | `session/update{plan}` |
| 原生 `/` 面板、`/skills` | `session/update{available_commands_update}` |
| 审批卡（允许一次 / 本会话允许 / 拒绝） | `session/request_permission{allow_once \| allow_always \| reject_once}` |
| 提问卡（多选题） | Elicitation（`create_elicitation`，见 schema） |
| 工作区 = cwd | `session/new{cwd}` + `fs/*` + `terminal/*` |
| token 统计 | `session/update{usage_update}` |
| 恢复会话 | `session/load` / `session/resume` + `session/list` |
| 停止 / 插话 | `session/cancel`（ACP 无 steer，见缺口） |

**[判断] `lib/bridge/hitl.js` 里的三个动作常量 `ACTION_APPROVE / ACTION_APPROVE_SESSION / ACTION_REJECT`，
和 ACP 的 `allow_once / allow_always / reject_once` 是同一个设计。** 这不是巧合，是"被人类审批卡"这件事的
必然形状。也就是说：**渠道层其实早就是一个"长得像 ACP 客户端"的东西了。**

⚠️ **但这张表是"ACP 协议能力"对照，不等于"DSH 的 ACP server 会提供这些"。** 上表中
`set_mode`（`/mode`）、`available_commands_update`（原生 `/` 面板与 skills）、`plan`（目标条）、
`elicitation`（提问卡）**都被 DSH 的 ACP server 明确拒绝或省略**（见 §2.1）。
**[判断] 这正是"第三方后端走 ACP、DSH 走原生"的直接原因：ACP 能力 ≠ 某个具体 server 公布的能力，
必须按 server 逐个核对 `initialize` 的能力声明。**

### 2.3 DSH 已经有"多后端"的抽象：subagent provider registry

`@deepseek-ai/dsh-subagent` 的 README（本机可读）原文：

> *"一个组合可以并排提供进程内、**ACP**、**SDK**、**Codex** 或 **Claude Code** 子级。"*
> *"ACP、Codex 与 Claude Code 同样在父级委派调用通过审查后保留各自的权限系统。"*

**[实证] 但本机安装的包里只装了进程内的三个 provider**（`dsh-subagent-{fork,in-process-driver,spawn}-in-process`），
`dsh-subagent-acp` / `dsh-subagent-codex` / `dsh-subagent-claude-code` 在本 build 中 **不存在**（已逐个核对）。
它们在 upstream 仓库里（README 以相对路径 `../subagent-acp/README.zh.md` 引用）。

**[判断] 这是最重要的战略信息：**
DSH 团队已经把"接一个外部编码 Agent"抽象成 **provider**，并且已经想过 ACP / Codex / Claude Code 三种。
如果你要自己造中间层，你造的东西在概念上和 `ctx.subagents` 是同一个东西——**但服务的目标不一样**：

| | DSH subagent provider | 你要的东西 |
|---|---|---|
| 谁发起 | DSH 的主 Agent 通过工具调用委派 | 飞书里的人 `/tool claude` 然后说话 |
| 交互形态 | 一次性 / 可续接子任务 | 主对话本身 |
| 审批 | 继承父级权限系统 | 人必须在飞书里点 |
| 用户感知 | 一个工具调用 | "我现在在跟 Claude Code 说话" |

**[判断] 所以正确的关系是：不重复造 provider，而是把"主对话的后端"也变成一个 provider 式的可选项。**

### 2.4 另外两个相关的现成件

- `@deepseek-ai/dsh-hooks-claude-code` / `dsh-hooks-codex` **[实证]**：让**你已有的 Claude Code / Codex
  `hooks.json` 在 DSH 内部生效**（command hook 子集，可阻塞提示/工具、附加上下文）。方向是"Claude Code 的
  配置迁进 DSH"，不是"DSH 驱动 Claude Code CLI"。但它是**第二个已有先例**：DSH 已经在认真对待这两个工具。
- `@deepseek-ai/dsh-sdk-app` / `dsh-sdk-protocol` / `dsh-sdk-jsonrpc-server` / `dsh-sdk-minimal` **[实证]**：
  给外部程序驱动 DSH 用的 SDK，另一条自动化入口。

**[判断] 结论：DSH 对"被外部驱动"（ACP server、SDK）和"驱动外部"（subagent provider、hooks bridge）
两端都已有基础设施。你自己造中间层时，应该主动对齐它的形状，而不是另起一套词汇。**

### 2.5 ACP 的版本风险与传输限制（决定"IR 怎么建"）

这两条来自对 ACP 官方规范与 schema 的核查，是本次调研里**最容易踩坑**的部分：

**（1）ACP v2 是破坏性变更，v1 的某些面正在被拆掉。** **[已确认]**

| v1 的面 | v2 的处理 |
|---|---|
| `fs/read_text_file`、`fs/write_text_file`（客户端执行面） | **删除** |
| `terminal/create|output|…`（客户端执行面） | **删除**（只保留 agent 自有的显示型 terminal） |
| `session/load` | 删除（统一为 resume + replay） |
| `session/set_mode`、`modes` | 删除 |
| `session/prompt` 的响应代表轮次结束 | **改变**：改为 `state_update` 的 `running / requires_action / idle + stopReason` |
| `tool_call` 与 `tool_call_update` 双变体 | 只留 `tool_call_update` |
| capability 是 boolean | 改为 object |

**[判断] 对 IR 的直接影响：不要把内部事件模型绑在 `fs/*`、`terminal/*`、`session/load`、`set_mode`、
双 `tool_call` 变体、boolean capability 上——那是把地基放在正在拆除的楼上。**
要绑在 v1/v2 都在的语义上：**消息 / 思考 / 工具调用三种实体 + 三态 patch + 显式 state 与 stopReason +
权限请求 + 配置项**。再加一层薄适配层吸收 v1/v2 的信封差异，并用 `protocolVersion` 做版本协商。

**（2）ACP v1 的稳定传输只有 stdio。** **[已确认]** HTTP / WebSocket 还在 RFD 阶段。

**[判断] 这条直接约束架构形态**：如果控制平面要跟 Agent 分机器，**没有标准远程传输可用**，
必须自己套一层（SSH / 隧道 / 自研）。所以：

- **P1–P3 阶段：控制平面与 Agent 同机、stdio 子进程**，这是唯一"免费"的形态。
- **P4 抽独立服务时**，要么控制平面和 daemon 同机（AgentConnect 的 Daemon 模式），
  要么自己实现远程传输（这就是 Remote Agent Server 为什么要自带 SSE + Webhook 出口的原因）。

**（3）还有一条来自本仓库的教训，必须写进 IR 纪律：** **[实证]**

`lib/bridge/events.js` 的注释明确记录：**`agent/status` 故意不用作完成信号**，
因为它在多步轮次的步骤之间会翻 idle，会把卡片提前关掉。

**[判断] 这就是"为什么 MCP 不能当会话协议"的工程学证明**——MCP 没有轮次与 stop reason 语义。
IR 里"轮次何时结束"**必须是显式的持久信号**，绝不能用状态位推断。

---

## 3. 四条路线

### 路线 A：反向封装（把三家 CLI 塞进 DSH 当工具/provider）

在 DSH 里挂一个 provider/tool，把 `claude -p`、`codex exec`、`cursor-agent -p` 包成 DSH 的子 Agent；
飞书里照旧跟 DSH 说话，让 DSH 的主模型去委派。

- ✅ 改动最小，几乎不动飞书插件；能立刻复用 DSH 的会话、卡片、审批、统计。
- ❌ **人在飞书里无法"切换主 Agent"**——你切换的是 DSH 手里的一把工具，不是"现在跟你对话的脑子"。
- ❌ 交互质量塌陷：子 Agent 的一次性结果回来，打字机、工具时间线、审批都变成 DSH 的二手转述。
- ❌ 多一层模型（DSH 主模型）挡在中间，多一次 token 成本与一次语义损失。
- **适合**：批量/offload 场景（"让 Codex 去把这个跑一遍"）。**不适合**你要的主对话切换。

### 路线 B：旁路控制平面 + ACP 作为南向标准（推荐）

把飞书渠道从 Cordis 插件里"抬出来"成为一个独立进程（或仍是插件但内部只依赖 port），
南向对**第三方**统一说 ACP：Claude Code / Codex / Gemini 用社区 ACP 桥（**[待验证]** 各家的桥成熟度与
覆盖度）；某个没有 ACP 桥的（大概率 Cursor CLI），写一个很薄的 ACP wrapper（把 `-p --output-format stream-json`
翻译成 `session/update`）。**DSH 保留原生实现**（因为 ACP 面更窄，见 §2.1）。

- ✅ 一个协议接住所有第三方后端；协议是**公开标准**，不是自研 IR，锁定风险低。
- ✅ 渠道层（卡片、HITL、命令）几乎不用重写——它的语义早就是 ACP 形状。
- ✅ 你的 ACP 桥/wrapper **别人也能用**（Zed 等编辑器直接受益），代码有外部价值。
- ⚠️ 依赖各家的 ACP 桥质量；且 ACP 只提供"标准自动化面"，各家专有信息会丢（见 §5.4 缺口处理）。
- ⚠️ 权限/审批要在客户端实现"等人点按钮"，这不是 ACP 负责的（ACP 只负责问与答）——正好是飞书强项。
- ⚠️ 如果为了让"DSH 也走同一条路"而牺牲现有卡片财富，那是**亏的**——不要为了架构纯洁性付这个代价。

### 路线 C：自研 IR + 每家一个 CLI 适配器

不碰 ACP，自己定义内部事件模型（`Run` / `TextDelta` / `ToolCall` / `Approval`），每个工具写一个适配器：
Claude Code 用官方 Agent SDK（进程内、有 permission callback、有 resume，质量最高）；
Codex 用 **`codex app-server`**（双向 JSON-RPC，能逐条代答审批；`codex exec --json` 只能预设）；
Cursor CLI 用 `cursor-agent -p --output-format json`（或隐藏的 `agent acp`）。

- ✅ 适配器可以**直接对接官方 SDK**，拿到最完整的能力（Claude Code 的 `canUseTool` 回调尤其关键）。
- ✅ 内部 IR 可以为飞书卡片量身定做，保住 goal 条、队列、改动摘要这些"渠道专有财富"。
- ❌ N 份适配器 + 一个自研协议要长期维护；上游 CLI 的 stdout 格式变了你就碎。
- ❌ 每条能力差异（审批、resume、mode）都要你手工抹平。

### 路线 D：把飞书插件复制三份，各接一个工具

- ❌ 渠道层 3.5 万行 × 3，卡片踩坑知识分叉，HITL 的失败模式要各修一遍。
- **明确排除。** 唯一意义是说明"为什么会需要中间层"。

### 对比

| | A 反向封装 | B ACP 控制平面 | C 自研 IR | D 复制 |
|---|---|---|---|---|
| 飞书里能切换主 Agent | ❌ | ✅ | ✅ | ✅ |
| 交互保真（流式/工具/审批） | 低 | 中高 | 最高 | 高 |
| 保住现有卡片财富 | 高（不动） | 中（有缺口，需补） | 高 | 高 |
| 新增一个工具的成本 | 低 | **低**（有桥就用桥） | 中（写适配器） | 极高 |
| 长期维护成本 | 低 | **低** | 高（N 份 + 自研协议） | 极高 |
| 代码外部价值 | 低 | **高**（通用 ACP 客户端） | 低 | 无 |
| 对 DSH 的依赖 | 强 | **弱**（变成一个后端） | 弱 | 强 |

**[判断] 推荐 B，并保留 C 作为"某个后端 ACP 桥质量不够时"的兜底：port 的实现可以是 ACP 客户端，
也可以是原生 SDK/CLI 适配器。两者不冲突——这正是"接口化"的价值。**

---

## 4. 推荐架构

### 4.1 分层

```
┌──────────────────────────────────────────────────────────────┐
│ 北向：渠道层（复用现有 80%）                                    │
│  飞书长连接 · CardKit 流式卡 · HITL 卡 · 24 命令 · 群管理        │
│  · 存储 · 扫码绑定 · 诊断     ← 与后端无关，几乎不动              │
├──────────────────────────────────────────────────────────────┤
│ 中间：会话控制平面（新写，小）                                   │
│  Conversation ↔ Binding ↔ Run 路由 · 能力矩阵 · 降级 · 并发      │
│  审批中枢（claim/超时/幂等）· 事件归一 · 卡片节流 · 事件日志      │
├──────────────────────────────────────────────────────────────┤
│ 南向：后端适配（AgentRuntime port，每个后端一个实现）             │
│  DSH(原生 ctx，保全部财富) · ClaudeCode(ACP/SDK) · Codex(ACP/exec) │
│  · Cursor(CLI wrapper)                                          │
├──────────────────────────────────────────────────────────────┤
│ 执行层：工作区与沙箱                                             │
│  git worktree / 容器 · cwd 校验 · 凭据归属 · 进程守护             │
└──────────────────────────────────────────────────────────────┘
```

**关键工程判断：不要一上来就拆进程。** 先把 port 在插件内部切出来（P0/P1），
只有在需要"多渠道 / 多机 / 独立升级 / 强沙箱"时才把中间层抽成独立服务（P4）。
理由是：现有插件已经有极好的存活能力保障（重连、卡片恢复、原子写、诊断），拆进程会把这些全部重新面对一遍。

### 4.2 核心对象模型

```
Conversation   = 一个飞书 chat（现在的一 chat 一 conversation 语义保持不变）
Binding        = { chatId, backend: 'dsh'|'claude'|'codex'|'cursor', sessionRef, workspace, policy }
Run            = 一次用户提示 → 一个回合（含 turnId、abort controller、审批作用域）
Workspace      = { path, isolation: 'direct'|'worktree'|'container', branch?, baseRef? }
Approval       = { id, runId, kind, options[], deadline, claimedBy, decision }
Backend        = { id, label, icon, capabilities, probe(), start(), resume(), prompt(), cancel(), dispose() }
```

**[判断] 注意 `Binding` 里放 `backend`。** 现在 `state.chats[chatId] = {sessionId, ...}`（`lib/store.js`），
加一个字段即可，`schemaVersion` 升级路径现成（`UPGRADABLE_VERSION` 分支已经写好）。

`Backend.capabilities` 是整套设计的关键——因为四家的能力差异极大，**能力矩阵驱动 UI**：

```js
capabilities = {
  stream: 'delta' | 'chunked' | 'final-only',
  resume: 'native' | 'server' | 'none',
  approvals: 'interactive' | 'policy-only',
  modelSwitch: 'live' | 'new-run' | 'none',
  modeSwitch: boolean,
  plan: boolean,          // 能否喂目标条
  usage: boolean,
  steer: boolean,         // 能否插话
  images: boolean,
  diffs: 'native' | 'git',
}
```

**UI 必须由能力矩阵生成**——现在的代码已经吃过这个教训（`docs/host-apis.md`：队列块的"插话"按钮只在
`state.running` 时才画，因为"一个总是渲染的按钮会提供一个 Host 会拒绝的手势"）。多后端之后这条规则更重要：
**不要给 Codex 画一个它没有的"插话"按钮。**

### 4.3 `AgentRuntime` port（把 1.2 的表收成一个接口）

```js
// 每个后端实现这一个接口；渠道层只认它。
interface AgentRuntime {
  id: string; label: string; icon: unknown;
  capabilities(): Capabilities;

  // 控制面：现在 HarnessAdapter 已经在做的，加上入站/出站
  ensureWorkspace(chatId, spec): Promise<Workspace>
  createSession({ workspace, options }): Promise<SessionRef>
  listSessions(opts): Promise<SessionSummary[]>      // /session /resume
  resumeSession(sessionRef): Promise<SessionRef>
  archiveSession(sessionRef): Promise<void>
  prompt(sessionRef, { text, attachments, runId }): Promise<void>   // 幂等
  cancel(sessionRef): Promise<void>
  steer(sessionRef, text): Promise<'ok'|'unsupported'>              // 能力门控
  setModel(sessionRef, model): Promise<void>
  setMode(sessionRef, mode): Promise<void>
  models(sessionRef): Promise<Option[]>
  modes(sessionRef): Promise<Option[]>
  status(sessionRef): Promise<Snapshot>              // /status
  diff(sessionRef): Promise<DiffSummary>             // 改动
  usage(sessionRef): Promise<Usage|null>

  // 事件：一个归一化的事件流，替代 13 个 DSH 事件名
  subscribe(sessionRef, sink: (ev: RuntimeEvent) => void): Disposer

  // 审批：现在由 Cordis waterfall 主动推进来；改成后端调用你
  onApproval(handler: (req: ApprovalRequest) => Promise<Decision>): Disposer
  onQuestion(handler: (req: QuestionRequest) => Promise<Answers>): Disposer

  dispose(): Promise<void>
}
```

归一化事件（就是"自研 IR"这一小块，不管南向用不用 ACP，**北向都应该是这一套**）：

```
run/start · run/end{outcome}
text/delta · text/message{whole}          ← whole 是"安全网"，对应现在的 assistant/message
thought/delta
tool/start{id,name,args} · tool/end{id,status,output}
plan/change{items}                        ← 目标条
usage{input,output,cached}
commands/available{list}                  ← 原生 / 面板
mode/change · model/change
queue/spliced{items}                      ← 能力门控
workspace/changes{files}
session/title{title} · session/state{archived|compacting}
error{code,message,retryable}
```

**[判断] 这张事件表可以由 ACP 的 `session/update` 直接映射而来，缺的几项（queue、goal、title、compaction）
用 ACP 的 `_meta` / extension method 或者"后端原生旁路"补。** 这就是路线 B 和路线 C 的交汇点：
**北向 IR 固定，南向可以是 ACP，也可以是原生适配器。**

**IR 的四条纪律（每条都有代价换来的理由）：**

1. **语义对齐 ACP，但内部表示不要直接用 ACP 线格式。** 留一层薄适配层，用来
   ①隔离 v2 破坏性变更 ②屏蔽各家能力差异 ③携带 ACP 没有的渠道字段（卡片 element id、节流元数据）。
2. **绝不绑定 v1 独有面**（`fs/*`、`terminal/*`、`session/load`、`set_mode`、双 `tool_call` 变体、
   boolean capability）——v2 正在删它们。见 §2.5。
3. **轮次结束必须是显式信号**（stop reason / idle state），**不许用状态位推断**。
   本仓库已经用一张卡片被提前关掉换来了这条教训。
4. **借用 v2 的三态 patch 语义**（省略=不变 / `null`=清空 / 有值=替换 / chunk=追加）来定义更新规则——
   这比 v1 的"全量重发"更适合飞书卡片的高频就地更新，也正好和 `lib/bridge/reply/slots.js` 的
   "一个元素槽：插一次、变时 patch、不用时摘掉"是同一个模型。

### 4.4 飞书里的"切换工具"交互

命令面（沿用现有 `COMMANDS` 表 + 面板同步机制）：

- `/tool` — 打开选择卡：**DeepSeek Harness / Claude Code / Codex / Cursor CLI**，每行显示能力徽章
  （能否流式、能否审批、能否续接、模型列表），不可用的显灰并说明原因（未安装 / 未登录 / 该群不允许）。
- `/tool claude` — 直接切。切换语义要写清楚：
  - **不迁移会话**：切工具 = 给这个 chat 建立/复用那个后端的 session。跨后端续接做不到（各家 transcript 不通用），
    所以文案必须诚实：`已切换到 Claude Code（新会话，工作区：<path>）`。
  - 可选：切换时把最近 N 轮对话摘要作为"交接上下文"注入第一条 prompt（**[判断] 这是体验上的关键一步，
    否则用户会觉得"它失忆了"**）。做成 `/tool claude --handoff`。
- `/tool` 的状态显示进卡片尾部（像现在的 model 行、vendor 图标一样），让"我现在在跟谁说话"永远可见。
- 配置面：`defaultBackend`、`allowedBackends`（群/租户级）、每后端的工作区根、每后端的凭据来源、
  每后端的审批策略默认值（只读 / 可写 / 全自动）。这些是 `lib/schema.js` 里的新字段，走现成的 volatile 热更新路径。

**[判断] 最重要的一条交互原则：切换后不要让卡片"看起来一样但行为不同"。**
不同后端的能力差异必须**显式画在卡上**（缺哪个控件、为什么），否则用户会把"这个工具不支持"误读成"坏了"。

---

## 5. 难点与设计决策

### 5.1 审批（HITL）：四家差异最大的一件事

**[实证] 本次调研把这一项查清楚了，而且结论和"直觉预期"相反：能逐条代答审批的路径比想象的多，
但全部集中在"服务器模式 / SDK / 双向 RPC"这一代形态上，一次性 headless 模式基本都不行。**

**只有 4 条路径能让服务端主动返回"允许/拒绝"的决策对象：**

| 后端 | 代答通道 | 决策词汇 | 备注 |
|---|---|---|---|
| **Claude Code** | SDK `options.canUseTool(toolName, input, {signal, suggestions, blockedPath})` | `{behavior:'allow', updatedInput?, updatedPermissions?}` / `{behavior:'deny', message, interrupt?}` | **信息量最大**（回调式、带结构化上下文）；CLI 侧还有隐藏 flag `--permission-prompts host` + `--permission-prompt-tool <mcp-tool>`，hooks 有 `PermissionRequest` → `allow\|deny\|ask\|defer` |
| **Codex** | **`codex app-server`**（JSON-RPC 2.0 **双向**，stdio/ws/unix，可鉴权、可 `generate-ts` 生成精确匹配版本的绑定） | `accept` / `acceptForSession` / `decline` / `cancel` / `{acceptWithExecpolicyAmendment}`；权限请求返回**被授予的子集** + `scope: "session"\|"turn"` | 请求有 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`、`mcpServer/elicitation/request`、`tool/requestUserInput`（带 `autoResolutionMs` 超时自动消解）；应答后发 `serverRequest/resolved` |
| **OpenCode** | `POST /session/:id/permissions/:permissionID` | `once` / `always` / `reject` | HTTP + OpenAPI 3.1 + SSE |
| **ACP** | `session/request_permission` | `allow_once` / `allow_always` / `reject_once` / `reject_always` | 回 `{outcome:{outcome:'selected',optionId}}` 或 `'cancelled'` |

**明确做不到的：**

- **Cursor CLI 的一次性模式**：**没有**任何把审批弹窗回传给外层进程的回调。
  服务端只能三选一：事先 `--force` 全放行、事先 deny、或 `--auto-review` 交给 Cursor 自己的分类器。
  ⚠️ **但发现了一个隐藏通道：`cursor-agent acp`（ACP server mode，官方文档有、`--help` 不显示，
  `~/.cursor/acp-sessions/` 佐证被使用过）。这是 Cursor 侧唯一的审批代答潜在通道。
  **[已实测，见 §12]：这条通道是真的——shell 命令会发 `session/request_permission`；
  但文件写入在当前 `approvalMode: "allowlist"` 配置下被自动放行，且 Cursor 不使用客户端的
  `fs/*` / `terminal/*`（拿不到协议级拦截点）。**
- **Aider**：连 JSON 输出都没有（只有 `--yes-always` / `--dry-run`）。
- **Copilot CLI**：只有 `--allow-all` / `--yolo`。
- **OpenHands headless**：官方原文是**总是 always-approve 且不可更改**。

**[判断] 设计结论：审批不是一个功能，是一个能力等级。**（**这一版修正了此前的判断**）

```
interactive  → 卡片实时问，人点
               Claude Code（SDK/hook/CLI flag）、Codex（app-server）、OpenCode、
               DSH（waterfall）、Cursor（仅经隐藏的 `agent acp`，待实测）
policy-only  → 开跑之前选策略，中途不问（Cursor 的一次性模式、Aider、Copilot CLI）
none         → 只读/仅建议，或强制全放行（OpenHands headless）
```

**[判断] 这张表有两个直接的工程含义：**

1. **Codex 应该走 `app-server`，不是 `codex exec --json`。** 后者只能预设审批，前者能逐条代答。
   注意 `codex mcp-server` 命令与 `codex-mcp-server` 二进制**已被官方移除**，官方要求改用 `app-server`；
   `--full-auto`、`approval_policy="untrusted"`、`--experimental-json` 也都已弃用
   （现用 `--sandbox workspace-write`、`--approve-for-me`、`--json`）。
   **[判断] 这也说明"路线 C 自研适配器"并不便宜**——Codex 的 app-server 协议面很宽，用官方生成的
   类型绑定才划算，而这又把你推回"用官方 SDK/协议"而不是"解析 stdout"。
2. **Cursor 的结论要改写**：不是"能力最弱"，而是**"只有一条窄门"**——
   走 `agent acp` 则有可能拿到审批代答，走一次性模式则只能 policy-only。
   这反过来又是"统一走 ACP"的一个加分项。

并且：**能力等级必须落进 `capabilities`，由卡片渲染决定画不画那个按钮**——这正好是 `docs/host-apis.md` 里
"队列块的插话按钮"那条教训的推广。

另一个必须继承的教训（原文在 `lib/bridge/hitl.js` 顶部）：**claim 语义 + 绝不悬挂 agent**。
现在这条逻辑的写法和 DSH 的 waterfall 绑得很紧（`next()` 是"交还给别的 answerer"）。
换成多后端后，"别的 answerer"变成"该后端的默认策略"（比如超时即 reject，或超时即按预设策略放行）。
**这是整个改造中最容易出事故的一处：错误的方向是"超时后继续等"，那会让一个回合卡 83 分钟（真实事故）。**

**[判断] 一个可直接抄的细节：Codex 的 `tool/requestUserInput` 自带 `autoResolutionMs`（超时自动消解），
这比"无限等下去"正确得多。** 我们的审批卡应该照这个形状做：**每个审批都带一个显式截止时间，
到点按预设策略消解，并把结果告诉用户**——而不是留一个永远不会被点的卡片。

### 5.2 会话续接：抹平三套语义

| 后端 | 会话 id | 恢复 | 跨进程 |
|---|---|---|---|
| DSH | sessionId，日志可重放 | ✅ 原生 | ✅（JSONL 持久化） |
| Claude Code | `session_id` + `--resume` | ✅ | ✅（本地文件） |
| Codex | `codex resume` / `~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl` | ✅ | ✅（本地） |
| Cursor CLI | `agent persist`（抗终端断开）/ `--resume` | ⚠️ | **[待验证]** |

**[实证] 会话状态基本都在本地磁盘**：Codex `~/.codex/sessions/…rollout-*.jsonl`（首行 `type:"session_meta"`）、
Gemini `~/.gemini/tmp/<projectHash>/chats/session-*.json`、Goose **SQLite `sessions.db`**、
OpenCode `~/.local/share/opencode/opencode.db`。

**[判断] 跨机器恢复基本做不到**：目前只有 Claude 的 `SessionStore`（`@alpha`）是官方通道，
OpenCode 可用 `export`/`import` 变通。**所以"换台机器接着聊"这件事现在不要写进承诺。**

**[判断] 统一做法：`Binding.sessionRef` 存"后端 + 后端自己的 session id + 工作区哈希"。
后端不支持的续接，降级为"新会话 + 交接摘要"。不要去伪造一个跨后端的统一 transcript——那是无底洞。**

### 5.3 工作区隔离与并发

现在插件**完全没有 git/worktree 概念**（已确认：`lib/` 里没有 git/worktree/diff 实现），它把工作区交给 DSH。
多后端并行之后这件事会立刻爆炸：同一个仓库被两个 Agent 同时改。

**[判断] 分层策略：**

1. **P1 先用 `cwd` + 串行**：一个 chat 一个工作区，同一工作区同时只允许一个后端在跑（用 Binding 上的锁）。
   够用、便宜、不引入新概念。
2. **P2 上 git worktree**：每个 session 一个 worktree（`<repo>/.dsh-worktrees/<sessionId>`），
   天然并行、diff/回滚免费，启动亚秒~秒级、边际成本≈0。
   ⚠️ **但必须知道它的边界（本次调研的第一手依据）：**
   - git 官方 BUGS 段原文：*"Multiple checkout in general is still **experimental**, and the support for
     **submodules is incomplete**. It is NOT recommended to make multiple checkouts of a superproject."*
   - **[判断] worktree 是"分支隔离"，不是"环境隔离"**：它共享宿主的依赖、缓存、全局状态与端口。
     所以"每个 agent 都要重装依赖"（Sculptor 对 worktree 的产品级批评）是真的问题。
   - **[判断] 结论修正：worktree 是"廉价并行"的正确答案，但不是"安全隔离"的答案。**
     含 submodule 的仓库、需要独立依赖/端口的场景，直接上容器。
3. **P3 才考虑容器 / microVM / 云沙箱**：Conductor 云端用 microVM（*"sandboxes spin up in seconds"*）；
   Modal sandbox 默认 5 分钟、最长 24 小时（**本次唯一拿到的一手数字**；E2B 150ms、Daytona 90ms 之类的
   流传数字**未能证实，不要引用**）。
   触发条件：需要"完全不可信的代码"、"用户机器上没有仓库"、或需要环境级隔离时。
4. **另有两条行业做法值得抄**：每个 session 独立端口段（`uzi` 用 `portRange`）、
   每 session 独立 `TMPDIR` 与缓存目录；以及"写时复制"方案（Remote Agent Server 用
   APFS Clone / Btrfs Snapshot）——比容器轻，比 worktree 隔离得更彻底，但需要特定文件系统。

**回传方式**：Agent 改完 → 生成 patch/diff → 卡片里给"查看改动 / 开 PR / 应用"三个动作。
现在的 `/send` 与 `workspace/changes` 卡片已经有一半了。
**注意：由控制平面推送，沙箱/执行面不持有推送权限**（`git bundle` 或 `git diff --binary HEAD`，
记得 `git add -A -N` 才能抓到未跟踪文件）。

### 5.4 ACP 的缺口（决定了 B 和 C 的配比）

分两层说，别混：

- **ACP 协议本身**：能力相当全（§2.2），有 plan、有 `available_commands_update`、有 elicitation、
  有 mode 与 config option。
- **DSH 的 ACP server 公布的面**：**[实证]** 刻意收窄——明确省略/拒绝 `session/load`、删除、fork、
  附加目录、**mode、commands、plan、terminal、客户端文件系统操作、elicitation**。

**[判断] 对第三方后端（Claude Code / Codex / Gemini 的 ACP 桥）来说，缺口取决于那个桥实现了多少；
对 DSH 来说，缺口是确定的、而且不小。** 逐项看：

| 现有的飞书财富 | DSH 的 ACP server | 处理 |
|---|---|---|
| 会话标题 | ❌ 无 | 本地生成（首条消息摘要） |
| `/mode` 预设 | ❌ `set_mode` 被拒 | 走原生；第三方后端降级为"无此概念" |
| 原生 `/` 面板与 skills | ❌ 不发 `available_commands_update` | 走原生；第三方后端用飞书自己的命令表 |
| 目标条 `goal` | ❌ 不发 `plan` | 走原生 |
| 提问卡（多选） | ❌ 无 elicitation | 走原生；第三方后端降级为纯文本追问 |
| 队列 / 插话 | ❌ 只有 cancel | 走原生；第三方后端隐藏该块（能力门控） |
| 改动摘要 | ❌ | 自己做 git diff（对所有后端统一） |
| compaction 提示 | ❌ | 无（降级：不提示） |
| 流式文本 / 思考 | ✅ `agent_message_chunk` / `agent_thought_chunk` | 直接映射 |
| 工具生命周期 | ✅ `tool_call` / `tool_call_update` | 直接映射 |
| 模型选择 | ✅ `set_config_option` | 直接映射 |
| 审批 | ✅ `request_permission` | 直接映射（飞书强项） |
| 会话列出 / 恢复 / 关闭 | ✅ `session/list|resume|close` | 直接映射 |

**[判断] 所以最终架构不是"纯 ACP"，而是：**

```
端口 AgentRuntime
 ├─ AcpRuntime      （通用：接 Claude Code ACP 桥、Codex ACP 桥、Gemini CLI…）
 ├─ DshRuntime      （原生 Cordis：保住 /mode、目标条、队列、改动、提问卡）
 ├─ ClaudeSdkRuntime（当 ACP 桥覆盖不够时，直接用官方 Agent SDK，拿到 canUseTool / resume 全能力）
 └─ CliRuntime      （兜底：subprocess + stream-json 解析，Cursor CLI 用这个）
```

**南向"能用 ACP 就用 ACP，不够就直连 SDK"，北向永远是自研 IR。** 这是本文最核心的架构判断。

### 5.5 凭据归属：一个必须先想清楚的产品问题

Claude Code / Codex / Cursor 的登录态通常是**个人订阅、本机文件**（`~/.claude`、`~/.codex`、`~/.cursor`），
不是"一个 API key 给全公司用"。这决定了三种可能的产品形态：

1. **单机个人版**：DSH + 三个 CLI 都装在你自己机器上，飞书只是遥控器。最简单，立刻能做，但只有你一个人能用。
2. **服务账号版**：服务端各配一个企业 API key / 团队席位。能多人共用，但"谁在用谁的额度"要讲清楚，
   且 Cursor 的 CLI 可能根本不支持这种用法。
3. **Runner 版**：服务端只做编排，真正的 Agent 跑在用户自己机器上的一个轻量 runner 里
   （类似 self-hosted CI runner）。最灵活、最正确，也最工程化。

**[判断] 建议顺序：1 → 3，跳过 2。** 理由：形态 1 一周能做出来验证价值；
形态 3 是唯一能同时解决"凭据归属 + 代码不出本机 + 多用户"的方案；
形态 2 在三家 ToS 和计费上都最容易出问题。

### 5.6 执行面的六条工程结论

来自本次网关架构调研（完整论证见 [`research/04-gateway-architecture.md`](../research/04-gateway-architecture.md)），
每一条都会直接改变工程量估算：

1. **必须切开的只有一条线：控制平面 / 执行面。**
   硬证据是 `node-pty` 自己的警告：*"All processes launched from node-pty will launch at the same
   permission level of the parent process… We recommend launching the pty inside a container."*
   **[判断] 如果网关直接 fork 子进程跑 Agent，Agent 的权限 = 网关的权限 = 能读飞书 app secret、
   能读数据库、能读别的用户的工作区。** 所以控制平面与执行面至少要是不同进程（推荐不同 OS 用户）。
   注意：这条与"P1–P3 不要拆进程"不矛盾——**P1–P3 拆的是"进程内 port"，执行面一开始就是子进程**，
   而"控制平面独立成服务"可以延后。

2. **pty 是例外，不是默认。** 有结构化输出的 CLI 走管道 + `execa`（解析稳定、背压天然）；
   只有 TUI-only 的才上 pty。别为了"统一"全上 pty。

3. **重启后要有一趟 reconciliation，把"DB 说在跑但进程不在了"的会话标成 `interrupted` 并通知用户。**
   *"比假装能恢复重要得多。"* 这条最容易被跳过、性价比最高——而且它正好是现有插件的强项
   （`lib/bridge/reply/recovery.js`、live 卡片恢复已经在做类似的事）。

4. **每个后端要有独立的 Provider Home。** 只复制认证与模型信息，**不复制历史会话与日志**
   （Remote Agent Server 的做法）。否则 Claude Code / Codex 的配置与会话会互相污染。

5. **空闲执行器回收。** 空闲 N 分钟后关掉 ACP/MCP 子进程但**保留 Provider 会话**，下次提示自动恢复。
   这是"长时进程管理"的实际答案——不是常驻，是"可恢复的短命进程"。

6. **事件出门前要过一层公开投影白名单。** 工具事件只暴露必要字段，Agent 思考、工具原始输入输出、
   密钥一律不出到 IM。飞书卡片现在把工具参数画得很详细，多后端之后这层是必需的。

**选型结论（别过度设计）：** SQLite(WAL) 够用；事件日志用每会话 append-only JSONL，别塞进 DB 主表；
**不需要消息队列**；Postgres 的唯一硬触发条件是"控制平面要多副本"；
Temporal 只在"跨天/跨月且崩溃后必须无条件续跑"时才值得。

### 5.7 中间层真正的价值：ACP 客户端握着文件系统与终端

**[已确认] ACP 里，`fs/read_text_file`、`fs/write_text_file`、`terminal/create|output|wait_for_exit|kill|release`
是「Agent 调用 Client」的方法**，而且 Agent 必须先看 Client 在 `initialize` 里声明的
`clientCapabilities`（`fs.readTextFile` / `fs.writeTextFile` / `terminal`），
**声明了才允许调用**（官方原文：*"If `readTextFile` or `writeTextFile` is `false` or not present,
the Agent **MUST NOT** attempt to call the corresponding filesystem method."*）。

**[判断] 这是整个方案里最重要的一条设计判断，也是"中间层值不值得做"的真正答案：**

> **如果我们的网关作为 ACP 客户端主动声明 `fs` + `terminal` 能力，
> 那么每一次文件写入和每一条 shell 命令都要经过我们的代码。**
>
> ⚠️ **2026-10-14 实测修正（见 §12.3）：这条是"协议提供的能力"，不是"所有 agent 都会用"。**
> 我们声明了 `fs.writeTextFile=true` 与 `terminal=true` 后驱动 `cursor-agent acp`，
> 两次测试里 **`fs/*` 与 `terminal/*` 的调用次数都是 0**——Cursor 自己写文件、自己跑命令。
> **所以这个拦截点是"后端能力"，必须逐家实测并写进 `capabilities`，不能假设。**
> 对 Cursor：拿不到；对"愿意委托的 agent"（编辑器场景的 Claude agent 适配器一类）：大概率能拿到。

这一步同时解决四个问题：

| 问题 | 为什么这一步解决它 |
|---|---|
| **审批**（§5.1） | 写入与执行在协议层被拦住 → 可以在飞书里问、可以按策略放行。**对愿意委托的后端，即使它自己没有权限提示也照样成立**（但 Cursor 不委托，见 §12.3） |
| **工作区隔离**（§5.3） | 路径由我们解析、越界直接拒；命令由我们执行（可在容器/受限环境里执行），而不是 Agent 自己跑 |
| **改动摘要**（§5.4 的缺口） | 每次写入都被我们看到 → diff 不用靠猜，直接记账 |
| **安全边界**（§5.6） | 执行面的权限不再等于"Agent 进程的权限"，而是"我们愿意代它执行什么" |

**反过来，如果声明 `fs: false, terminal: false`**（DSH 的 ACP server 就是这个选择），
Agent 就用自己的工具直接落盘——**我们就丢掉了唯一的强制拦截点**，只能事后读 diff、只能依赖后端自己的权限系统。

**[判断] 所以路线选择要写清楚：**
- **第三方后端**：**声明 fs + terminal**，把中间层做成真正的执行中介。
- **DSH**：它本来就走原生通道（`dsh-bash-sandbox`、`dsh-fs-sandbox`、`dsh-sandbox-policy` 已经在做这件事），
  **不要为了统一去绕开它**——这也再次印证 §2.1 的结论。

**[判断] 这条也是"自研 IR + CLI 适配器"（路线 C）相对 ACP 的一个决定性劣势**：
自己解析 stdout 拿不到"写入与执行"的拦截点，只能靠 hook 或 sandbox 兜。
**ACP 把这件事变成了协议内建的。**

### 5.8 商用边界（License / ToS）——这条可能直接决定产品形态

**[实证] 本次调研把四家的许可查了一遍，结论对"能不能对外卖"有直接影响：**

| 后端 | 许可 | 商用边界 |
|---|---|---|
| OpenCode / OpenHands | **MIT** | 最安全 |
| Codex CLI / Gemini CLI / Aider / Goose | **Apache-2.0** | 安全（注意 NOTICE 与商标） |
| **Claude Code** | 专有 | npm README 明文允许驱动"你面向客户的产品/服务"，但受 **Anthropic Commercial ToS** 约束 |
| **Copilot CLI** | **自定义许可** | 允许**未修改副本**随宿主应用再分发；**禁止修改/衍生**、禁止单独分发或作为主要产品；须附许可与署名 |
| **Cursor** | 专有 | ⚠️ ToS §1.5 禁止逆向/衍生作品/**出租出售服务**/用输出训练竞争模型/scrape 服务数据 |

**[判断] 最需要注意的一条：**

> **"以 Cursor 为后端，对外提供/售卖 Agent 服务"属于高风险区。**
> Cursor 的 ToS 明确禁止"出租或出售服务"，而我们的形态恰恰是"用一个飞书 bot 服务一群人"。

**[判断] 三个直接的产品含义：**

1. **形态 1（单机个人版，§5.5）在合规上是最干净的**——每个用户用自己的登录态、自己的机器，
   不涉及"分发"或"转售"。
2. **形态 3（runner）次之**：Agent 跑在用户自己的机器上，凭证与算力都是用户自己的。
3. **形态 2（服务账号版）在三家的 ToS 上最容易出问题**，尤其 Cursor。这也再次印证 §5.5 的
   "1 → 3，跳过 2"。
4. **[判断] 如果要做对外产品，优先把 OpenCode / OpenHands（MIT）作为可分发后端**，
   把 Claude Code / Codex 作为"用户自带账号"的可选后端，把 Cursor 放在"仅本机个人使用"。

**[判断] 这张表还有一个反直觉的结论：开源许可最好的两个（OpenCode、OpenHands）恰好也都是
"服务器模式最强"或"ACP 支持最好"的那一类。** 也就是说合规性和工程质量在这里不冲突。

---

## 6. 落地路线图

每一步都可验证、可回退，且**每一步结束都还能用**。

**P0 — 切缝（不改行为，1~2 天）**
在插件内定义 `AgentRuntime` port + 能力矩阵 + 归一化事件；把 `HarnessAdapter` 改名/改造成
`DshRuntime`（补上入站 prompt、出站 subscribe、HITL onApproval 三组方法）；
让 `events.js` / `sessions.js` / `hitl.js` / `workspace.js` 只依赖 port。
验收：现有 9 个测试套件全绿，行为零变化（这是硬门槛，不要在这里顺手改功能）。

**P1 — 打开 `/tool` 的架子（2~3 天）**
`/tool` 命令 + 选择卡 + `Binding.backend` 落盘 + 能力徽章 + 不可用原因 + 卡片尾部显示当前后端。
此时只有 `dsh` 一个后端，但切换机制、降级机制、UI 门控全部就位并可测。

**P2 — 接 Claude Code（1~2 周，价值最高）**
两条腿同时试：官方 Agent SDK（拿 `canUseTool` / resume / 流式）与社区 ACP 桥（验证通用性）。
先做 `ClaudeSdkRuntime`，因为它是唯一能给你**完整交互保真**的后端，能验证"切换后体验不降级"这个假设。
验收：飞书里 `/tool claude` 后，流式、工具时间线、审批卡、`/model` 全部工作。
**[待验证]** 需要调研 `canUseTool` 的异步等待上限、hook 超时、以及它对长时人工审批的容忍度。

**P3 — 接 Codex / Cursor（各 1 周）**
- **Codex 走 `codex app-server`，不要走 `codex exec --json`**——只有 app-server 能逐条代答审批（§5.1），
  而且 `codex mcp-server` 已被官方移除。用 `generate-ts` / `generate-json-schema` 生成与版本精确匹配的绑定。
- **Cursor 先试隐藏的 `agent acp`**（唯一的审批代答通道），失败再退到 `-p --output-format stream-json`
  的 policy-only 模式。
- 两者都：能力矩阵驱动 UI 隐藏不支持的块（插话、目标条），并给审批卡加显式截止时间（照 Codex
  `autoResolutionMs` 的形状做）。

**P4 — 隔离与形态升级**
git worktree 隔离 → 事件日志（可回放/契约测试）→ 视需要抽独立 gateway 进程 + runner 形态。

**P5 — 抽成独立服务（只在需要时）**
当出现"多渠道（Slack/Web/IDE）/ 多机 / 独立升级 / 强沙箱"需求时，把控制平面抽成服务，
南向协议此时就是 ACP。届时渠道层应该可以**原样搬走**——这是 P0 是否做对的最终检验。

---

## 7. 风险清单

| 风险 | 说明 | 缓解 |
|---|---|---|
| **上游 CLI 格式漂移** | stdout/JSON 格式无版本承诺 | 适配器契约测试（record/replay 真实流量）；优先 ACP/SDK 而非 stdout 解析 |
| **审批悬挂** | 已发生过 83 分钟事故 | 继承现有 claim 语义；每个后端定义"超时默认动作"；硬超时 |
| **能力差异被 UI 掩盖** | 用户以为坏了 | 能力矩阵驱动渲染 + 显式"不支持"文案 |
| **凭据合规/ToS** | 个人订阅被服务端共用 | 优先本机 runner 形态；不把个人 token 上传 |
| **提示注入** | 群里任何人可驱动 Agent 改代码 | 复用现有 `defaultMembers` 白名单；worktree 隔离；危险命令策略预置 |
| **卡片约束** | 30KB / 10 分钟 streaming / sequence 高水位 | 已解决，别在新后端路径上绕开 `lib/bridge/reply/` |
| **DSH 上游 API 漂移** | `docs/host-apis.md` 记录的既有痛点 | port 化之后，漂移只影响一个文件；`scripts/check-api.mjs` 可扩展为跨后端 |

---

## 8. 给你二次深度调研的问题清单

1. `@zed-industries/claude-code-acp` / `codex-acp` 之类桥的**成熟度与覆盖度**：permission、resume、
   tool_call 细节、以及是否维护活跃。（**[待验证]**）
2. Claude Code Agent SDK 的 `canUseTool`：能否异步等待人为审批若干分钟？超时语义？
   `--permission-mode` 与 hook 的组合边界？
3. `codex app-server`：`generate-ts` / `generate-json-schema` 产物的稳定性；`item/*/requestApproval`
   的完整字段与 `availableDecisions` 语义；`codex resume` 的稳定性。
4. `cursor-agent -p`：是否有正式文档、是否允许被集成、是否支持 `--resume`、输出格式稳定性。
5. 飞书卡片做"审批"的**最长可等待时间**与幂等约束（现行 `hitlTimeoutMs` 是多少？超时后的默认动作会不会
   违反最小惊讶？）。
6. 行业里有没有人已经做了"一个聊天入口切换多个编码 Agent"——**已有答案，见 §9.8**；
   剩下的问题是"为什么没人把四件事做齐"。
7. 用户凭据形态（形态 1/2/3）在你们团队的真实约束：谁出钱、代码能不能离开本机。
8. **（新增，优先级最高）** `dsh-acp` 的 resume 到底能不能用——它的 README 自身矛盾，
   而"切后端后能接着上次说"是体验的底线。

---

## 9. 行业对标（已核实）

**结论先说：这个品类已经存在，而且 ACP 已经是事实标准。你要做的不是发明，是对齐 + 做出飞书侧的差异化。**

### 9.1 ACP 生态已经覆盖了你的三个目标

来自 [ACP 官方 Agents 列表](https://agentclientprotocol.com/get-started/agents)（本次直接抓取）：

| 目标 | ACP 支持 | 来源 |
|---|---|---|
| **Claude Code** | ✅ 由 Zed 维护 SDK 适配器 | [`zed-industries/claude-agent-acp`](https://github.com/zed-industries/claude-agent-acp) |
| **Codex CLI** | ✅ 官方 ACP 组织维护适配器 | [`agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp) |
| **Cursor** | ✅ **官方文档** + 本机实测到隐藏命令 `cursor-agent acp` | [cursor.com/docs/cli/acp](https://cursor.com/docs/cli/acp)；`~/.cursor/acp-sessions/` 佐证被使用过 |
| **DeepSeek Harness** | ✅ 本机已内置 ACP server（`dsh --profile acp`） | `@deepseek-ai/dsh-acp` |

同一列表里还有 Gemini CLI、Goose、OpenCode、OpenHands、Cline、GitHub Copilot（public preview）、
Factory Droid、Kimi CLI、Qwen Code、Augment、Amp、JetBrains Junie、Kiro、Mistral Vibe、Poolside…
**[判断] 也就是说："以后想接第 5 个工具"的成本已经趋近于零——只要它有 ACP 桥。**

**[判断] 这直接把路线 B 的可行性从"我推测"变成"生态已证实"，并且强烈建议不要自研协议。**

**而且"飞书 ↔ ACP"这条具体路径已经被至少 4 个项目验证过**（来自同一官方 Clients 页的 Messaging 分类）：

| 项目 | 覆盖渠道 |
|---|---|
| `Lark ACP`（[4t145/lark-acp](https://github.com/4t145/lark-acp)） | 飞书 / Lark |
| `cc-connect` | **飞书/Lark**、钉钉、Slack、Telegram、Discord、LINE、企业微信 |
| `VibeAround`（[jazzenchen/VibeAround](https://github.com/jazzenchen/VibeAround)） | Telegram、**飞书/Lark**、Discord、Slack、微信、WhatsApp、钉钉、QQ |
| `Gonggong Space` | 自建 web 群聊 + **飞书/Lark** |

**[判断] 官方把它归类为 first-class 的 "Messaging" 用法，不是 hack。所以你的方案不需要说服任何人"这条路能走"。**

### 9.2 已经有"聊天渠道 + 多 Agent + ACP"的现成产品：AgentConnect

[AgentConnect](https://github.com/agentconnect-md/agentconnect)（Apache-2.0）——**和你描述的产品几乎重合**：

- **渠道**：Slack、Telegram、Discord、**Lark / 飞书**、Google Chat、QQ、GitHub、GitLab、Gitea、Linear、Webhook。
- **后端**：Claude Code、Codex、Grok Build、DeepSeek、Pi、**任何 ACP 兼容 agent**。
- **它的架构（原文）**：

| 组件 | 职责 |
|---|---|
| **Daemon** | 用 daemon 自己持有的 ACP 跑 agent；**拥有工作区与会话状态**；直连各平台；负责定时任务 |
| **Relay**（可选） | 接回调式入口与 webchat；代理 MCP；把入站消息**直接转发给持有该会话的 daemon**，不做持久化 |
| **Control Plane + Web UI** | 认证、配置、放置、权限、元数据、可观测性；**只存协调元数据，不存消息正文** |

- **它的关键设计原则（原文）**：*"Live platform messages and ACP update streams stay on the daemon/relay
  data plane."*；控制平面挂了，已建立的会话与 daemon 本地定时任务照常跑。
- 每个 agent 独立配置 runtime / model / workspace / tools / machine；"换一个 runtime 不需要重建工作流"。
- 权限模型：谁能看到哪个 agent 和会话、能用哪些仓库与工具、能调用哪些其他 agent。

**[判断] 这份架构和我 §4 的推荐几乎逐条对应（渠道层 / 控制平面 / 持有 ACP 的执行面 / 元数据与正文分离）。
它是"我的推荐可行"的最强外部证据，也是你最值得抄的一份设计。**

### 9.3 另一个直接对标：Remote Agent Server（面向工单/业务系统的 ACP 网关）

[Remote Agent Server](https://github.com/ma-pony/remote-agent-server)（MIT，中文文档）：

- 定位：*"把 Claude Code、Codex 和 Hermes 接入你的工单、运维平台和内部业务系统"*。
- 技术栈：**单个 Fastify 进程 + SQLite WAL**，*"无需额外部署数据库或消息队列"*。
- 通过 **[acpx](https://github.com/openclaw/acpx) + ACP** 与 Agent 通信，通过 MCP 接外部工具。
- 对象模型：`Task → Conversation → Session → 隔离 Workspace → acpx/ACP → Provider`；
  另有 `项目环境 → Agent → Session → Run`。
- **隔离用 APFS Clone / Btrfs Snapshot（写时复制）**，并坦率声明 *"不是容器或安全沙箱"*。
- **Provider Home 隔离**：每个 Agent 用独立的 Provider Home，**只复制认证与模型信息，不复制历史会话与日志**。
- **空闲执行器回收**（`RUNTIME_IDLE_MINUTES`，默认 5）：到期关掉 ACP/MCP 进程但**保留 Provider 会话**，下次 Run 自动恢复。
- **外部事件是"公开投影"**：工具事件只暴露白名单字段（`toolCallId`/`kind`/`status`），
  **Agent thought、工具原始输入输出、MCP 密钥一律不返回**。
- 幂等：`requestId` + `conversationKey`，冲突返回 `409 idempotency_conflict`；SSE 20 秒心跳 + `afterSeq` 续读。

**[判断] 这三条最值得直接抄：Provider Home 隔离、空闲回收、事件公开投影。** 尤其是最后一条——
飞书卡片现在把工具参数和时间线都画出来了，多后端之后必须有一层"哪些字段可以出到 IM"的白名单。

### 9.4 其他值得看的对标

来自 [ACP Clients 列表](https://agentclientprotocol.com/get-started/clients)（同一品类，按你的关注点筛选）：

- **[Perch](https://github.com/chenweigao/perch)**：macOS 客户端，**驱动 DeepSeek Harness 等 ACP agent**，
  带审批卡、停止、模型与推理选择器、会话恢复。→ 证明 DSH 的 ACP server 已经能被第三方客户端完整驱动。
- **[Vibex](https://github.com/vibex-ai/vibex)** / **[Martty](https://github.com/openma-ai/Martty)**：
  同时支持 DeepSeek Harness 与 Codex/Claude Code/OpenCode/Pi 的多 agent 客户端。
- **[Jockey](https://github.com/recailai/jockey)**：通过 ACP 编排 Claude Code + Gemini CLI + Codex CLI。
- **[oxi](https://github.com/maziluiosif/oxi)**：通过 ACP 驱动 **Claude Code / Cursor / Codex**。
- **[littleguys](https://github.com/herval/littleguys)**：*"每个 ACP agent 是一个联系人，有自己的聊天、流式回复、
  工具调用和 approve/deny 卡片"*。→ **IM 隐喻的最直接先例**。
- **[OctoShell](https://github.com/savvasioakeim/OctoShell)** / **[Exo](https://marketplace.visualstudio.com/items?itemName=AntonSubbotin.exo)**：
  **每个任务一个 git worktree**、并行会话。→ 印证 §5.3 的隔离选择。
- **[Kronos](https://github.com/Reqeique/Kronos)**：自托管调度 + **Slack 渠道投递**。
- **[Bellows](https://github.com/bellowsai.app)**：会话共享 + 权限规则 + 哈希链审计轨迹。
- **[VibeAround](https://github.com/jazzenchen/VibeAround)**：*"同一会话跨桌面 / CLI / Web / 移动浏览器 / 消息应用继续"*。
- **[acpx](https://github.com/openclaw/acpx)**：**ACP 的 CLI 客户端**——如果你要写 ACP 客户端，
  先看它能不能直接用，别从零开始。

### 9.5 你的差异化在哪

**[判断] 结论有点扎心但很有用（"四件事做齐"的判断见 §9.8）：**

1. **"飞书里 @ 一个 agent 改代码"本身已经不是创新**，AgentConnect 已经把 Lark/飞书都做了，而且是 Apache-2.0；
   另有 4 个飞书↔ACP 桥项目（§9.1）。
2. ⚠️ **一个必须先修正的认知（来自 §14 的 cc-connect 逆向）：**
   **"深度飞书卡片"不构成护城河。** `cc-connect` 的飞书实现同样很深——CardKit v1 卡片实体 +
   **元素级流式**（单调 `sequence` + mutex）、`collapsible_panel` 双通道、`streaming_mode`、
   28000B 自动压缩、**三档降级链**（卡片实体 → inline card JSON → 纯文本）、以及完整的
   Allow/Deny/AllowAll 审批卡片闭环。**它是 Go 写的，飞书能力长在 `core.Engine` 里，我们抄不到、也嵌不进去。**
3. **修正后，真正稀缺的是这三样**：
   - **消息级 / 会话级热切换多 Agent**：cc-connect 的 agent 是**项目级单例**
     （`[projects.agent]` 单数），改类型要写配置 + `restart_required`，**不能热切换**。
     这是它自己承认的最大缺口，也正是 §4.4 的 `/tool` 要做的事。
   - **DSH 的原生深度**：`/mode` 预设、目标条、队列插话、改动摘要、compaction 提示、skills 面板——
     这些走 ACP 会全部丢掉（§5.4）。
   - **审批的时间维度**：cc-connect 的审批闭环完整但**没有任何超时**
     （`permissionTimeout` 全仓零命中）——用户不点就**无限阻塞**。
     本仓库的 `hitlTimeoutMs` + claim 语义 + fail-closed 正好补上这一块（§9.7 已证这是行业公认做法）。
3. **[判断] 因此战略上更聪明的做法是"接入 ACP 生态，而不是对抗它"**：
   把飞书渠道做成一个**高质量的 ACP 客户端**（South: ACP，North: 飞书卡片），
   同时**保留 DSH 原生通道**吃满 DSH 的深度。
   这样你既获得了生态（Claude Code / Codex / Cursor / 未来所有 ACP agent），
   又保住了别人抄不走的那部分体验。
4. **另一个可选动作**：既然 `dsh-acp` 已经是标准 ACP server，你的飞书渠道如果做成 ACP 客户端，
   **它本身就可以反过来驱动任何 ACP 客户端生态**——甚至可以考虑把"飞书渠道"做成一个独立的
   ACP-aware 服务对外发布，而不是永远做一个 DSH 插件。

### 9.6 中间层的六种形态（以及为什么只有两种是活的）

行业里"把 CLI agent 变成可编排的东西"一共出现过六种做法，**它们的死活已经说明了答案**：

| 形态 | 代表 | 判断 |
|---|---|---|
| ① CLI 包装 + 终端解析 | `coder/agentapi`（**已弃用**） | ❌ 因 TUI 脆弱而死 |
| ② SDK 直连 | 早期 `claude-code-slack-bot` / telegram bot | ⚠️ 最省事，但**没有审批面**，只能一对一 |
| ③ **统一协议（ACP）** | OpenHands（直接用 `claude-agent-acp` / `codex-acp` / `gemini --acp` / `pi-acp` / `opencode acp`） | ✅ **推荐** |
| ④ Agent 服务化（REST + 事件流） | OpenHands Agent Server、Omnara（API + event stream + workers + Postgres event log） | ✅ 需要对外提供 API 时 |
| ⑤ MCP 反向注入 | `container-use` | ⚠️ 只能当补充，不能当会话层 |
| ⑥ 模型网关伪装成 agent 网关 | LiteLLM / Portkey / IBM ContextForge 的 "Agent Gateway" | ❌ **它们不接管 agent loop**，名字像而已 |

**[判断] 活下来的是 ③ 和 ④，而且它们经常一起用：agent 侧统一走 ACP（③），
需要对外接口时再套一层服务化（④）。这与我 §4 的推荐一致。**

### 9.7 "IM 内审批"的事实标准

三条独立产品线（Anthropic 官方 Claude Tag、Devin、Omnara）已经把这个范式工程化了：

1. agent 侧把"待批动作"序列化成 `{action_id, tool, input, reason}` 并**阻塞等待**；
2. IM 侧渲染成带按钮的交互卡片（Slack Block Kit `interactive` / 飞书 `card.action.trigger`）；
3. 回传用**一次性、绑定 session 的 token**；
4. **超时默认拒绝（fail-closed）**，并且显式告诉用户"这条审批无法在 IM 完成，请去 webapp"。

**[实证] Anthropic 官方 Slack 集成（内部名 "Claude Tag"）自己承认**：
*"a permission prompt that can't be answered from Slack was denied automatically"*——
即使是官方实现，**IM 审批也不是无死角的**，它的答案是 fail-closed 而不是"等下去"。

**[判断] 这条正好和本仓库 `lib/bridge/hitl.js` 用血换来的规则同源**
（"Claimed 的请求绝不能 `next()` 交出去，那是 stall 不是 hand-back"）。
你要做的就是把这个范式**按后端能力分级**（interactive / policy-only / none，见 §5.1）。

### 9.8 机会点：这才是你该看的那一条

**[判断] 本次调研最有用的一条结论：**

- 厂商官方集成（Claude Tag / @Devin / @Cursor / Copilot）**只绑定自家 agent**。
  原因主要是**商业**（渠道 = 分发、计费绑定、企业治理叙事），其次是技术（permission 模型、
  会话语义、沙箱准备各不相同）。
- 第三方自托管产品里，**同一入口切多 agent 的已有**：OpenHands Agent Canvas（per-backend 存 agent 选择）、
  Conductor、Omnara，以及 Vibe Kanban（**已于 2026-04-10 停止运营**——这个品类淘汰率不低）。
- **修正后（§14）："四件事做齐"这个判断需要改。** `cc-connect`（MIT，本机已装）已经有
  **深度飞书卡片 + 完整审批闭环 + 15 个 agent 类型**，但它**没有热切换**（项目级单例，改类型要重启）、
  **没有工作区隔离**（全仓 grep 零 worktree/容器命中）、**审批没有超时**。
  所以准确的表述是：**"同一飞书入口 + 消息级热切换 + 隔离 workspace + 带超时的审批"这四件事，
  目前一个产品都没有做齐**——而"深度卡片"本身已经是及格线，不是优势。

**[判断] 所以你的定位不该是"再做一个 AgentConnect"，而是：**

> **在飞书这一个渠道上，把"多 agent 可切换 + IM 内审批 + 隔离工作区 + DSH 级卡片深度"四件事同时做到位。**
> 前三件别人有零散的，第四件只有你有（§5.4：`/mode`、目标栏、队列插话、改动摘要、compaction 提示）。

**最值得对标的三个：**
[OpenHands Agent Canvas](https://docs.openhands.dev/)（架构标杆：ACP 统一 + 会话服务化）、
[Devin](https://devin.ai/)（聊天 UX 标杆：blocked 状态 chip + Slack 内 Apply 按钮）、
[Omnara](https://github.com/omnara-ai/omnara)（Apache-2.0，事件日志 + 9 个沙箱 provider + 公共 API 接新渠道，
**飞书接入的最短路径参考**）。

---

## 10. 外部调研的一手材料

本次调研期间 `web_search` 端点返回 `HTTP 402 Insufficient Balance`，无法做检索式调研；
外部结论来自**直接抓取官方页面**（`web_fetch` / `curl`）与**本机 CLI 实测**。四路并行调研全部产出：

| 报告 | 内容 | 关键贡献 |
|---|---|---|
| [`research/01-cli-programmability.md`](../research/01-cli-programmability.md) | 6 个 CLI 的可编程接口、服务器模式、审批代答路径、会话落盘、License | **只有 4 条路径能代答审批**、Codex `app-server`、Cursor 隐藏 `agent acp`、**商用许可边界** |
| [`research/02-agent-protocols.md`](../research/02-agent-protocols.md) | MCP / ACP / A2A / AG-UI / Responses / LangGraph / Vercel AI SDK 横向对比，125 个官方 URL | **ACP v2 破坏性变更**、v1 传输只有 stdio、4 个飞书↔ACP 桥先例、IR 设计建议 |
| [`research/03-industry-products.md`](../research/03-industry-products.md) | 中间层六形态、审批范式、隔离取舍、同类产品盘点 | **机会点结论**、worktree 的官方边界、IM 审批的事实标准 |
| [`research/04-gateway-architecture.md`](../research/04-gateway-architecture.md) | 长时进程、会话状态、隔离、卡片流控、审批、凭据、可观测性、选型 | **控制面/执行面必须分进程**、可复用的实测数字、最小可行网关清单 |
| [`research/05-cc-connect-architecture.md`](../research/05-cc-connect-architecture.md) | 本机已装的 cc-connect 逆向（Go 20 万行、15 个 agent 类型、CardKit 飞书实现、审批闭环、扩展点） | **它的飞书卡片同样很深**（推翻"卡片是护城河"）、**它驱动 Cursor 走 CLI 不是 ACP**、三个真实缺口、**零代码 PoC** |
| [`research/06-oneaii-connector-architecture.md`](../research/06-oneaii-connector-architecture.md) | 本机在跑的 connector 逆向（3 进程 + 4 bundle、WS 协议、Agent 适配、自更新事务、本地控制通道） | **两层权限模型**、审批 fail-closed 超时、自更新三段式、**Cursor 确实走 ACP**、以及它的 5 个坑 |

**[判断] 建议你把这几件事列为二次调研的必查项**（它们会直接改变工程量估算）：

1. **Cursor `agent acp` 的协议细节**——它是 Cursor 侧唯一的审批通道，且本次未实测。
   同时确认 ToS 上"一个 bot 服务多人"是否落在 §1.5 的禁止范围内。
2. `acpx` 能否直接作为南向 ACP 客户端复用（省掉自研 JSON-RPC 层）。
3. `claude-agent-acp` / `codex-acp` 各自实现了多少 ACP 面（尤其 `request_permission`、
   resume/replay、`set_config_option`）——**逐个核对 `initialize` 的能力声明，不要假设**。
4. `dsh-acp` 的 resume 语义（该 README 自身在"支持 resume"与"`session/load` unsupported"之间有矛盾，
   落地前必须实测）。
5. Claude Code 的 hooks 配置字段格式与 Anthropic Commercial ToS 原文
   （本次因官方域名不可达而标为**未确认**）。
6. 飞书 CardKit 的实际限流数字（本仓库已有文档标注"14 天窗口/编辑 20 次"两条是**推断**，
   因为走的是 CardKit 而非 `PATCH /messages`，需要实测）。

---

## 11. 服务形态决策：本地服务，还是绑在 DSH 里？

这是本项目最关键的一个架构分叉，也是最容易被问成"二选一"的地方。**它不是二选一，是两层。**

### 11.1 先把一个前提修正掉

> "它本质还是一个 DSH 插件，其实是可以通过这个 Harness 插件把飞书插件启动起来。"

**[实证] 前半句对，后半句不成立**：飞书插件是被 **DSH Loader 加载**的（`apply(ctx, rawConfig)`），
它没有"启动自己"的能力，也没有"启动另一个插件"的能力。

**但**插件可以做到**效果等价**的事：**在 DSH 进程里托管控制平面，并 spawn / 管理执行面（子进程或远端连接器）**。
所以真正要决定的是下面这两个问题，而不是"插件还是服务"：

1. **控制平面放哪？** 放在 DSH 进程里，还是放成一个独立服务？
2. **执行面放哪？** 放在 DSH 进程的子进程里，还是放成一个本机常驻的 connector？

### 11.2 三种形态

| | 形态 A：全在 DSH 里 | 形态 B：DSH 托管控制平面 + 本机 connector | 形态 C：完全独立服务 |
|---|---|---|---|
| 控制平面 | DSH 插件进程 | DSH 插件进程 | 独立服务 |
| 执行面 | DSH 的子进程（`cursor-agent acp`…） | **本机常驻 connector** | 独立服务直连各机器 |
| 飞书渠道 | 复用现有插件 | 复用现有插件 | 需把渠道层搬出 Cordis（成本最高） |
| DSH 重启 | **中断所有 Agent** | Agent 不受影响（connector 还活着） | 不受影响 |
| 跨机 | ❌ | ✅ | ✅ |
| 凭据 | 在 DSH 所在机器 | ✅ **留在各自机器** | 需额外设计 |
| "各客户端在线状态" | 无（只能看本机） | ✅ **connector 上报** | ✅ |
| DSH 原生深度（`/mode`、目标条、队列） | ✅ 全保留 | ✅ 全保留 | ⚠️ 除非保留 DSH 原生适配器 |
| 新增部署 | 无 | 一个 connector（要自更新） | 一个服务 + connector |
| 今天能不能做 | ✅ | 需要设计注册/心跳/重连协议 | ❌ |

**[判断] 推荐路径：A → B → C，并且 P0 的 port 化就是让这条路"搬模块"而不是"重写"。**

- **A 现在就能做**（也是 P1–P3 的默认形态）：飞书插件 spawn `cursor-agent acp`，走 stdio ACP。
  零新增部署，全部渠道能力复用。
- **B 是"要不要跨机/要不要凭据留本机"的答案**：加一个 connector，控制平面仍在 DSH 里。
- **C 只在"要多渠道（Web 控制台 + 飞书）/ 要独立升级 / 要多副本"时才值得**，
  代价是渠道层要从 Cordis 里搬出来。

### 11.3 你机器上已经有一份跑着的参考实现

**[实证] 这台机器上装着 `com.oneaii.local-connector`（LaunchAgent，2026-10-13 安装）**，
它的日志把形态 B 的设计讲得很完整：

```
[Local Connector] connecting to https://oneai.example.com; permission=full-local;
                  cwd=/Users/example/Desktop/projects/IT_Portal/it-portal;
                  agents=mock,codex,claude-code,opencode,cursor,openclaw
[Local Connector] connected to https://oneai.example.com (503b9c71-…)
[Local Connector] reported agents: Codex=available, Claude Code=available,
                  OpenCode=available, Cursor=available, OpenClaw=unavailable
[Local Connector] connection lost: WebSocket closed (1006)
[Local Launcher] handing off to release 0.2.14-0.6.10-11c94a178fa9c013.
[Local Launcher] release … passed health checks.
```

**[判断] 这几行把六个设计点全部回答了：**

| 日志里的事实 | 对应的设计结论 |
|---|---|
| `connected to https://…` + `WebSocket closed (1006)` | **执行面出站拨号**（WebSocket），本机不开放端口；断线自动重连 |
| `reported agents: X=available \| unavailable` | **"各客户端在线状态"是上报出来的**，不是控制平面探测的 |
| `agents=mock,codex,claude-code,opencode,cursor,openclaw` | 后端是一张**可扩展的注册表**，连 `mock` 都算一个后端（便于测试） |
| `permission=full-local` | **权限模式是连接器上报的属性**，正好对应 §5.1 的能力分级 |
| `cwd=/Users/…/it-portal` | **连接器绑定到具体工作目录**（agent 的 cwd 由此而来） |
| `handing off to release …` + `passed health checks` | **带健康检查的自更新**（`releases/` + `versions/` + 握手切换） |

从它的 LaunchAgent plist 还能读到四个工程细节（这些正是 §5.6 讲的执行面该有的东西）：

1. **显式注入完整 `PATH`**（`.opencode/bin`、`.local/bin`、`/opt/homebrew/bin`…）——
   否则 connector 根本找不到 `cursor-agent` / `claude`。
2. **`WorkingDirectory` 指向具体项目**——工作区不是靠参数猜的。
3. **`KeepAlive` + `ThrottleInterval: 10`**——崩溃自愈且不会疯狂重启。
4. **`StandardOutPath` / `StandardErrorPath` 落盘**——没有日志的常驻进程没法排障。

它还有一个**本地控制通道**：`~/.oneaii/local-launcher/control.sock`（Unix socket）+ `control-token` +
`dispatcher.mjs`，对外暴露一个 `oneaii-local` 命令。**[判断] 这个设计值得抄**：
控制平面通过 WebSocket 远程指挥，而本地排查/操作走 Unix socket，两条通道分离，互不干扰。

### 11.4 另一条更省事的路：`cc-connect` 已经装在机器上了

**[实证]** `/opt/homebrew/lib/node_modules/cc-connect`，**v1.5.0，MIT**，描述原文：

> *"Bridge local AI coding agents (Claude Code, **Cursor**, Gemini CLI) to messaging platforms
> (**Feishu**, DingTalk, Slack, Telegram, Discord, LINE, WeChat Work)"*
> 实际 `--help` 列出的后端：Claude Code / Codex / Cursor / Gemini CLI / Qoder CLI / OpenCode；
> 平台：Feishu / TuiTui / Telegram / Slack / DingTalk / Discord / LINE / WeChat Work / Weixin / QQ / QQ Bot

它有 `cc-connect daemon install|start|stop`（launchd / systemd / schtasks），配置在
`~/.cc-connect/config.toml`。**[判断] 这就是形态 B 的一个现成实现，而且 MIT。**

**建议的动作（比"自己造"更便宜）：**

1. **先读它的实现**（`install.js` / `run.js` 只有 2.6 KB + 7 KB，很小），看它怎么解决
   agent 进程管理、会话映射、飞书卡片、审批转发。
2. **评估能不能直接用**：它已经把"本地 daemon + 飞书 + 多 agent"做完了。
   你的差异化在 §9.5（修正后）：**消息级热切换 + DSH 原生深度 + 带超时的审批**，
   而"深度飞书卡片"它也有（见 §14），不构成优势。
3. **最坏情况**：至少它的坑（多平台适配的复杂度）你不用再踩一遍。

### 11.5 决策判据：什么时候必须上 connector

**[判断] 下面 6 条里命中任意 2 条以上，形态 A 就不够了：**

1. **用户机器 ≠ DSH 机器**（别人的电脑也要能用）。
2. **要用个人订阅凭据**（Cursor / Claude 的登录态，见 §5.8 的许可边界）。
3. **要跨机 / 多机**。
4. **要看"各客户端在线状态"这种全局视图**（你截图里那个）。
5. **DSH 重启不应该中断正在跑的 Agent**。
6. **代码不能离开本机**。

如果这 6 条都不成立（就你一个人、一台机器、DSH 常开），**形态 A 就够了，而且一周能出东西**。

### 11.6 飞书里的"切换轮胎"：列表必须是动态的

**[判断] `/tool` 这个命令设计不变，但"有哪些轮胎"这件事必须由上报驱动，不能硬编码。**

- 硬编码列表在形态 A 下勉强能用，一到形态 B/C 就会立刻失真
  （某台机器的 Codex 没装、某台机器的 Cursor 未登录、某个 connector 掉线了）。
- 正确做法：`/tool` 渲染的是**后端注册表 × 在线状态 × 能力矩阵**三者的交集，
  每一项显示：`名称 · 在线/离线 · 能力徽章（流式/审批/续接/图片）`，
  不可用的显灰并给出**可操作的原因**（"未安装" / "未登录，请在本机跑 `cursor-agent login`" / "连接器离线"）。
- 这正是你截图里 `已连接 · 4 个智能体可用` 那一行在做的事——**它是产品语言，不是技术语言，要保留。**

**[判断] 还有一个容易忽略的收益**：一旦列表是动态的，**"DSH 也是其中一个轮胎"就自动成立了**——
DSH 后端的 `available` 就是"DSH 进程活着"，它和其他后端走同一套渲染与切换逻辑，
不需要任何特殊分支。这正好是 §2.3 说的"把主对话的后端也变成 provider 式的可选项"。

---

## 12. `cursor-agent acp` 实测记录（2026-10-14）

**[实证] 本机实测，不是推断。** 环境：`cursor-agent` `2026.10.01-e373342`（`~/.local/bin/cursor-agent`）。

`cursor-agent acp` **不在 `--help` 的 Commands 列表里**（隐藏命令），但确实可用：

```
$ printf '%s\n' '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{
    "protocolVersion":1,
    "clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}}}' \
  | cursor-agent acp

{"jsonrpc":"2.0","id":0,"result":{
  "protocolVersion":1,
  "agentCapabilities":{
    "loadSession":true,
    "mcpCapabilities":{"http":true,"sse":true},
    "promptCapabilities":{"audio":false,"embeddedContext":false,"image":true},
    "sessionCapabilities":{"list":{}}
  },
  "authMethods":[{"id":"cursor_login","name":"Cursor Login",
    "description":"Authenticate using existing Cursor login credentials. Run 'agent login' first if not logged in."}]
}}
```

**逐条解读（对设计的影响）：**

| 字段 | 值 | 含义 |
|---|---|---|
| `protocolVersion` | `1` | 是 **ACP v1**，不是 v2 → 注意 §2.5 的 v1/v2 隔离策略 |
| `loadSession` | **`true`** | ✅ **Cursor 支持 `session/load`（续接）**。注意：**DSH 的 ACP server 反而拒绝 `session/load`** —— 所以在"续接"这一项上 Cursor 比 DSH 的 ACP 面更全 |
| `sessionCapabilities.list` | `{}` | ✅ 支持 `session/list` → 会话选择器可用 |
| `mcpCapabilities` | `http: true, sse: true` | ✅ 支持 MCP（HTTP + SSE），可以给 Cursor 挂飞书侧工具 |
| `promptCapabilities.image` | **`true`** | ✅ **图片直通**——现有插件的飞书图片能力（`docs` 里已有"Images sent from Feishu"一节）可以复用 |
| `promptCapabilities.embeddedContext` | `false` | ⚠️ 不支持嵌入式上下文，只能走附件/路径 |
| `authMethods` | `cursor_login` | ✅ **用本机已有登录态，不需要 API key** → 与 §5.5 的"凭据留本机"完全契合，也与 §5.8 的许可边界一致 |

**会话落盘格式（实测）：** `~/.cursor/acp-sessions/<uuid>/`

```
meta.json  →  {"schemaVersion":1,"cwd":"/Users/example/Desktop/projects/agent-run/dsh-plugin-feishu","title":"DeepSeek Crash Fix"}
store.db   →  SQLite（+ -wal / -shm），单会话可达 5 MB
```

**[判断] 两个附带发现：**

1. **这台机器上已经有人在用 Cursor 的 ACP 模式了**——`~/.cursor/acp-sessions/` 里有 4 个会话，
   最近一个的 `cwd` **就是本仓库**、标题 "DeepSeek Crash Fix"、时间 2026-10-14 09:24。
   也就是说这条路不是理论可行，而是**已经在跑**。
2. **Cursor 会在 `~/.cursor/projects/<slug>/` 下建项目目录**。实测在沙箱（workspace-write）里
   `session/new` 会因为 `EPERM mkdir ~/.cursor/projects/…` 失败——**[判断] 这意味着
   "接入 Cursor ACP"这件事天然要求写 `~/.cursor`，任何沙箱/容器方案都要为此开一个白名单目录。**

### 12.1 端到端实测（两次真实调用，2026-10-14）

用一个自己写的极简 ACP 客户端（`initialize` → `authenticate` → `session/new` → `session/prompt`，
并**故意声明** `clientCapabilities.fs` + `terminal`）驱动 `cursor-agent acp`，跑两个任务。

**测试 A：写文件**（`Create a file named acp_probe.txt … reply DONE`）—— 21 秒完成，文件确实被创建。

**测试 B：跑 shell 命令**（`Run the shell command: echo acp-shell-probe`）—— 18.5 秒完成。

**结果（这是本节最重要的一张表）：**

| 能力 | 结果 | 证据 |
|---|---|---|
| ACP v1 over stdio | ✅ | `initialize` 握手 |
| **会话续接** | ✅ | `loadSession: true` |
| 会话列表 | ✅ | `sessionCapabilities.list` |
| **模型列表** | ✅ | `session/new` 直接返回 `models{currentModelId, availableModels[]}`（含 grok-4.7 / composer-2.5 / claude-opus-5-5 / gpt-5.6-sol / gemini-4-argon…） |
| **模式切换** | ✅ | `modes{currentModeId:"agent", availableModes:[agent, plan, ask]}` |
| token 级流式 | ✅ | 一次回答 23 个 `agent_message_chunk` |
| 思考流 | ✅ | `agent_thought_chunk` |
| 工具生命周期 | ✅ | `tool_call` → `tool_call_update`（pending→in_progress→completed），`kind: edit \| execute` |
| **改动 diff** | ✅ | `tool_call_update.content:[{type:"diff", path, oldText, newText}]` —— **"改动摘要"免费拿到** |
| **会话标题** | ✅ | `session_info_update{title:"File Creator"}` |
| **斜杠命令** | ✅ | `available_commands_update`（约 15 KB 的命令列表） |
| 轮次结束信号 | ✅ | `stopReason:"end_turn"` |
| **审批（shell 命令）** | ✅ | **`session/request_permission` 真的发了**，见下 |
| 图片 | ✅ | `promptCapabilities.image: true` |
| MCP | ✅ | `mcpCapabilities:{http:true, sse:true}` |
| 认证 | ✅ | `cursor_login`（用本机登录态，无需 API key） |

**测试 B 收到的真实审批请求（原文）：**

```json
{"method":"session/request_permission","params":{
  "toolCall":{"toolCallId":"call_67DpRL9xOzodsk1H59rYNfgj\nfc_0864d80f…","title":"`echo acp-shell-probe`",
              "kind":"execute","status":"pending",
              "content":[{"type":"content","content":{"type":"text","text":"Not in allowlist: echo"}}]},
  "options":[{"optionId":"allow-once",  "name":"Allow once",   "kind":"allow_once"},
             {"optionId":"allow-always","name":"Allow always", "kind":"allow_always"},
             {"optionId":"reject-once", "name":"Reject",       "kind":"reject_once"}]}}
```

我们回答 `allow-once` 后，命令才执行（`exitCode:0, stdout:"acp-shell-probe\n"`），然后 `end_turn`。

**所以：`session/request_permission` 在 Cursor 的 ACP 模式下是可用的——但要满足条件。**

### 12.2 触发条件：`approvalMode` 与 allowlist

**[实证] Cursor 自己的代码里就有审批适配器**（`3351.index.js`，类 `T`，来自
`cli-approval-decision-provider` / `unified-approval-policy`）：

```js
async requestPermission(e){
  if(!e.toolCallId) return {approved:true};
  const {title,kind,content} = this.formatOperation(e);
  const n = { sessionId, toolCall:{toolCallId,title,kind,status:"pending",content},
    options:[{optionId:"allow-once",   name:"Allow once",   kind:"allow_once"},
             {optionId:"allow-always", name:"Allow always", kind:"allow_always"},
             {optionId:"reject-once",  name:"Reject",       kind:"reject_once"}]};
  const t = await this.connection.requestPermission(n);
  ...
  return "allow-always"===s && await this.persistAllowlistEntry(e), a ? {approved:true} : …
}
formatOperation(e){
  case Write:  return {title: isNewFile ? `Write ${path}` : `Edit \`${path}\``, kind:"edit",
                       content:[{type:"diff", path, oldText: before ?? null, newText: after ?? ""}]};
  case Shell:  return {title:`\`${cmd}\``, kind:"execute", content: reason ? [...] : undefined};
  case Delete: …
}
```

**关键：`formatOperation` 同时处理 `Write` / `Shell` / `Delete`——写入也有审批代码路径。**
但测试 A（写文件）**没有**触发，测试 B（shell）触发了。区别在配置：

```jsonc
// ~/.cursor/cli-config.json
"approvalMode": "allowlist",
"permissions": { "allow": ["Shell(ls)","Shell(rm)","Shell(grep)","Shell(which)","WebFetch(github.com)"],
                 "deny": [] }
```

**[判断] 行为由 `approvalMode` + `permissions.allow/deny` 决定**：不在 allowlist 的 **shell 命令**会弹审批；
本次配置下**文件写入被自动放行**。所以"写入要不要人点"是**可配置的**，不是固定的——
这正好可以做成 `/tool cursor --policy` 的一个可选项。

### 12.3 两个必须写进设计的坑

**（1）`allow-always` 是持久配置写入，不是"本会话允许"。**

Cursor 的实现是 `persistAllowlistEntry(e)`——**点一次"永远允许"会写进 `~/.cursor/cli-config.json` 的 allowlist**。
而现有 HITL 卡片有 `ACTION_APPROVE_SESSION`（本会话允许）。

> **[判断] 这是一个语义陷阱：在 Cursor 后端上，把"本会话允许"直接映射到 `allow_always`，
> 等于让用户以为只影响这次对话，实际上永久改了本机配置。**
> 正确做法二选一：① 把该按钮文案改成"永久允许（写入 Cursor 配置）"并二次确认；
> ② 后端只暴露 `allow_once` / `reject_once`，把 `allow_always` 藏起来。

**（2）§5.7 的"协议级拦截点"对 Cursor 不成立。**

测试里我们**明确声明了** `clientCapabilities.fs.writeTextFile=true` 和 `terminal=true`，
但两次测试中 **`fs/*` 与 `terminal/*` 的调用次数都是 0**——Cursor 自己写文件、自己跑命令。

> **[判断] 这修正了 §5.7 的适用范围：ACP 的"客户端握有文件系统与终端"是**协议提供的能力**，
> 但**是否使用取决于各家 agent**。Cursor 不用它，所以对 Cursor 我们拿不到写入/执行的拦截点。
> §5.7 的结论对"愿意委托的 agent"（如编辑器场景下的 Claude agent 适配器）成立，对 Cursor 不成立。**
> 影响：Cursor 的审批只能依赖它自己的 `approvalMode`（好消息是它确实会问），
> 而"改动摘要"改用 `tool_call_update` 的 `diff` 内容拿（见 12.1 表）。

**其他实测细节：**

- `toolCallId` 里**含换行符**（`call_xxx\nfc_yyy`）——卡片渲染与去重键要处理。
- `authenticate` 约 3~6 秒，`session/new` 约 2~4 秒，简单任务端到端 18~21 秒。
- **`session/new` 需要写 `~/.cursor/`**：在沙箱（workspace-write）里会因
  `EPERM mkdir ~/.cursor/projects/<slug>` 失败。任何沙箱/容器方案都要为 `~/.cursor` 开白名单。
- 本次两个测试会话**没有**在 `~/.cursor/acp-sessions/` 下留目录（该目录可能是 `agent persist` 专用），
  进程被 SIGTERM 后无残留。

### 12.4 结论：Cursor 后端的能力定级

| 维度 | 定级 |
|---|---|
| 流式/工具/思考/标题/命令/模型/模式 | **✅ 全都有，保真度很高** |
| 审批 | **⚠️ 有条件可用**（shell 命令会问；写入取决于 `approvalMode`） |
| 拦截点（fs/terminal 委托） | **❌ 不成立**，只能靠它自己的策略 |
| 续接 | ✅ `loadSession` |
| 商用 | **⚠️ ToS §1.5 禁止"出租出售服务"**（§5.8） |

**[判断] 所以 Cursor 的定位是：交互保真度很高、审批"有条件可用"、但既没有协议级拦截点、
又有合规风险的后端。** 它值得接，但**不该是唯一或首选**——这也是为什么 §5.7 的拦截点设计
要留给"愿意委托的 agent"（Claude Code / Codex 的服务器模式），而不是指望 Cursor。

**仍未验证（下一步）：**

1. `approvalMode` 的**全部取值**与"让写入也触发审批"的正确配置。
2. Cursor 的 `session/set_config_option`（模型切换）与 `session/set_mode`（agent/plan/ask）实测。
3. `session/load` 的实际续接效果（`loadSession:true` 只说明能力声明）。

### 12.5 Cursor 侧可直接用的两个技巧（来自 oneaii 连接器逆向）

**[实证]** oneaii 的连接器驱动 Cursor 的方式是：
`invokeAcpProcess({args:["--trust","--sandbox", unrestricted ? "disabled" : "enabled",
...(unrestricted ? ["--force"] : ["--auto-review"]), "acp"]})`

也就是说 **`cursor-agent acp` 接受这些 flag**，尽管 `cursor-agent acp --help` 只显示 `-h`：

| flag | 作用 |
|---|---|
| `--trust` | 信任当前工作区（跳过工作区信任提示） |
| `--sandbox enabled\|disabled` | 沙箱开关 |
| `--force` | 全放行（对应"无限制"策略） |
| `--auto-review` | 交给 Cursor 自己的分类器判断 |

**[判断] 这意味着"审批策略"可以直接在启动参数上分层**：`--force`（全自动）/ `--auto-review`（托管判定）/
默认（走 `approvalMode` + allowlist 弹审批）。正好对应 §5.1 的三级能力。

**配置隔离技巧（多后端并存的关键）：** 它建一个临时 `CURSOR_CONFIG_DIR`，把 `cli-config.json`
**拷贝**进去，但把 `acp-sessions/` **软链回真实目录** ——
**配置隔离 + 会话持久**两件事同时成立。

**[判断] 我们做多后端时一定要抄这一手**：每个后端实例要有自己的配置根（否则多个会话互相改
`approvalMode`、模型选择、allowlist），但会话存储要指回真实目录（否则 resume 找不到）。

**Cursor 的 ACP 私有扩展**（它会在特定流程里调用 client 的方法，我们的客户端要实现，否则报 `methodNotFound`）：
`cursor/ask_question`、`_cursor/ask_question`、`cursor/create_plan`（read-only 模式下直接 reject）、
`cursor/list_available_models`。

---

## 13. 参考实现的设计模式（oneaii 连接器逆向，2026-10-14）

**[实证]** 本节来自对 `~/.oneaii/local-launcher/` 的只读逆向（完整报告见
[`research/06-oneaii-connector-architecture.md`](../research/06-oneaii-connector-architecture.md)）。
它的形态就是 §11.2 的形态 B，而且是**生产在跑的**，所以它的模式和坑都值得直接吸收。

### 13.1 值得抄的 8 条

| # | 模式 | 具体做法 | 为什么值得抄 |
|---|---|---|---|
| 1 | **两层权限模型** | 设备级上限（配对时授予，如 `permission=full-local`）× 逐轮 `approvalMode`（14 种取值，映射到各 CLI 原生档位）；上限**单向压制**逐轮请求 | 一次解决"多用户/多机器/多策略"的组合爆炸 |
| 2 | **审批闭环 + fail-closed 超时** | 本地 push `permission_request` → 云端决定 → `permission.resolve{requestId, optionId}` → 本地**校验 optionId 在白名单内**才接受；审批超时 **15 min** → cancelled，提问 **30 min**，并发 >20 直接 cancelled | 正好接上本仓库 `lib/bridge/hitl.js` 的 claim/fail-closed 语义，且给了可用的超时数字 |
| 3 | **Agent 注册表 + `probeError`** | 可用性 = `descriptor.enabled`；探测失败**不删除**该后端，而是包一层 `probeError{stage, reason}` 保留 | 让卡片能显示"为什么不可用"（未安装/未登录/探测失败），而不是"消失了" |
| 4 | **协议统一走 ACP，各后端只是参数** | cursor → ACP；codex → **App Server JSON-RPC**（`thread/start`/`thread/resume`）；claude-code → CLI `--output-format stream-json --input-format stream-json --include-partial-messages --resume`；opencode → ACP | 与本文 §4.3 的 `AgentRuntime` 多实现完全同构，且验证了 Codex 该走 app-server |
| 5 | **自更新事务三段式** | `prepare`(HTTP) → `drain`（发 `reconcile` 帧列全部 invocation 快照，等云端 5s 确认，否则放弃）→ `ready`(HTTP) → 写 `transaction{previous}` → **exit code 75** → supervisor 重启 → 健康 = IPC ready + 版本匹配 + **30s 窗口内 `connectedSince` 不变** → `complete` + `knownGood`；失败则回滚 | 常驻连接器必须能自更新，而"交接前先确认没有孤儿会话"是它的精髓 |
| 6 | **下载与替换的原子性** | 逐文件 `sha256` + 字节数校验 → 写 `<dir>.<pid>.tmp` → `rename` 原子替换 | 避免半更新状态 |
| 7 | **本地控制通道** | Unix socket + 32 字节 hex token（0600、`wx` 创建、`timingSafeEqual`）；一行 JSON 请求/响应；请求 ≤8K、响应 ≤16K；服务端 5s / 客户端 15s 超时；**socket 路径超长自动退到 `/tmp/`** | 远程指挥走 WebSocket、本地排查走 socket，两条通道分离。⚠️ 我们工作目录含中文，**路径长度要按字节算** |
| 8 | **凭据放系统钥匙串** | device credential 存 macOS Keychain，WS 握手头 `Authorization: Bearer` | 凭据不出现在配置文件与日志里 |

### 13.2 必须避开的 5 个坑

| # | 坑 | 它的表现 | 我们要怎么做 |
|---|---|---|---|
| 1 | **连接极不稳定** | 生产期 **24/24 次断线全是 `1006`**；中位连接寿命 **56 分钟**；心跳责任全在云端，**缺 WS ping/pong**，退避 1s→×2→30s **无抖动** | 加 WS ping/pong + 本地保活；退避加抖动；把 `1006` 当作可诊断事件记录（而不是静默重连） |
| 2 | **supervisor 版本漂移隐形** | LaunchAgent 实际跑的是 **0.2.11** 的 boot 产物，而 `managed-state.json.active` 已是 **0.2.14**；自更新事务从不重写根 boot.mjs，且无告警 | **显式记录 supervisor 的 sha256 并对"落后"告警** |
| 3 | **`full-local` 下 cwd 不是边界** | `--cwd` 在 full-local 下可被逐轮任意绝对路径覆盖；`approvalMode=allow` 静默放行；而 launchd 无 TTY，本地唯一审批路径必然 `return "decline"` | 我们的工作区隔离必须**自己做**（worktree/容器，§5.3），不能指望 cwd 参数；审批策略要显式配置而不是"无 TTY 就静默放行" |
| 4 | **本地 CLI 不能管理后端** | `oneaii-local` 的子命令是 `connect/pair / start / status / stop / restart / retry-update / sites / recover-history`——**不能列出/切换/禁用 agent**，agent 选择权 100% 在云端 | **这正是我们要补的能力**：`/tool` 要在飞书里就能列出、切换、禁用后端（§11.6） |
| 5 | **多套状态/产物并存** | `state.json` 与 `versions/` 是旧 npm 时代遗留，**当前代码完全不读**，但仍留在磁盘上 | 状态文件要有明确的 `schemaVersion` 与清理策略（本仓库 `lib/store.js` 的 `UPGRADABLE_VERSION` 分支已经是正确做法） |

### 13.3 一句话结论

**[判断] oneaii 把"形态 B"的骨架做对了（分层、事务化自更新、两层权限、fail-closed 审批），
但把"连接可靠性"和"本地可见性"做漏了——而这恰好是飞书渠道的强项（卡片状态可见、诊断齐全）。
所以最优路径不是照抄它，而是：抄它的骨架，用我们的渠道层补上它的可见性短板。**

---

## 14. cc-connect 逆向结论（以及一个零代码的 PoC）

**[实证]** 完整报告见 [`research/05-cc-connect-architecture.md`](../research/05-cc-connect-architecture.md)。
方法学可信度高：本机二进制 `--version` 报 `commit: 17c61062`，与 clone 的 `v1.5.0` tag `17c6106`
**完全一致**，所以报告引用的源码就是本机那个二进制的源码。

### 14.1 它到底是什么

- npm 包（`package.json` 771 B + `install.js` 下载器 + `run.js` 转发壳）只是 **launcher**；
  真身是 **52 MB Go 单体二进制**（`bin/cc-connect`，Mach-O arm64，go1.26.4），约 **20 万行 Go**。
- 多 Agent 抽象 = **编译期插件注册表**（`core.RegisterAgent(name, factory)` + `//go:build` 裁剪），
  **共 15 个 agent 类型**（宣传的 6 个之外还有 `acp`/`kimi`/`pi`/`copilot`/`devin`/`antigravity`/`tmux`…）。
  `core.Agent` 接口只需 4 个方法。
- 可用性判定 = `exec.LookPath(bin)` + `--version`，**没有运行时探活 API**。

### 14.2 关键修正：它驱动 Cursor 走的是 CLI，不是 ACP

**[实证] `type="cursor"` 走的是：**

```
agent --print --output-format stream-json [--resume <id>] [--model] [--workspace <dir>] -- <prompt>
```

（证据：`agent/cursor/session.go:90-113` + `cursor.go:26` 注释。每轮起一个新进程，靠 `--resume` 续聊，
权限走子进程 **stdin** 的 `interaction_query` JSON。）

**ACP 是另一条独立路径**：`type="acp"` + `command="agent" args=["acp"]`，
且有实测集成测试 `agent/acp/cursor_integration_test.go:32-37`。两条路径之间**没有 fallback 关系**。

**[判断] 所以"驱动 Cursor"至少有两条可用的路，而且我们两条都验证过：**

| 路径 | 我们的证据 | 优点 | 缺点 |
|---|---|---|---|
| `cursor-agent acp`（长驻 ACP） | **§12 亲自实测通过** | 流式/工具/diff/标题/命令/模型/审批，一次连接多轮 | 无 client fs/terminal 委托；`approvalMode` 决定审批 |
| `cursor-agent -p --output-format stream-json`（每轮一进程） | cc-connect 在生产用 | 简单、无长驻进程 | 审批走 stdin 私有协议；无 ACP 的结构化工具/权限语义 |

**结论：对我们的场景，ACP 那条更好**（§12 已实测），但知道 cc-connect 选了另一条也很有价值——
说明"每轮一进程 + resume"是一个被生产验证过的可行降级方案。

### 14.3 认知修正：它的飞书卡片**很深**

**[实证]** 飞书实现单文件 **6761 行**，用 **CardKit v1**：
`POST /open-apis/cardkit/v1/cards` 建卡片实体拿 `card_id` → **元素级流式**
（`PUT …/cards/{card_id}/elements/main_text/content`，单调 `sequence` + mutex 串行）→ 整卡更新。
还有：`streaming_mode`、`update_multi`、**`collapsible_panel` 双通道**（Reasoning / Tools）、
状态色头部、**28000 B 体积自动压缩**、以及**三档降级链**（卡片实体 → inline card JSON → 纯文本）。

> ⚠️ **所以"深度飞书卡片"不是我们的护城河——这条必须从差异化里划掉。**
> 而且它是 Go 写的、卡片能力深耦合 `core.Engine`，**我们既抄不到也嵌不进去**。

### 14.4 它真正的三个缺口（= 我们的机会）

| 缺口 | 证据 | 我们要补什么 |
|---|---|---|
| **不能热切换 Agent** | `[projects.agent]` 是**单数**；改类型只写配置 + `restart_required` | `/tool`：**消息级/会话级热切换**（§4.4、§11.6） |
| **没有工作区隔离** | 全仓 grep **零** worktree/容器命中；默认单项目模式下所有人共享同一 `work_dir`，**会互相踩文件** | §5.3 的 worktree/容器隔离 |
| **审批没有超时** | `permissionTimeout` 全仓**零命中**；用户不点则 `<-pending.Resolved` **无限阻塞**，仅靠会话重置兜底 | 本仓库的 `hitlTimeoutMs` + claim + fail-closed（§9.7 已证这是行业公认做法） |

**[判断] 这三条合起来就是一句定位：**
**"同一飞书入口 + 消息级热切换 + 隔离工作区 + 带超时的审批"——这四件事目前一个产品都没做齐。**
（"深度卡片"已经是及格线，"完整审批闭环"cc-connect 也有了。）

### 14.5 能不能直接用

- **MIT 三处声明一致，但仓库根目录没有 `LICENSE` 文件**（main 和 v1.5.0 都是 404）→
  嵌入商业产品前建议先提 issue 补齐。
- **无法作为库嵌入我们的 Node/TS 体系**：它是 Go 应用内核（`core/` 不是 SDK），
  且飞书卡片能力**深耦合 `core.Engine`，无法单独摘出**。
- **[判断] 结论：只借鉴，不直接依赖、也不嵌入。** 借鉴重点排序：
  ① CardKit 流式的 `sequence`/降级链设计（对照我们 `lib/cardkit.js` 找差集）
  ② 审批的 fail-closed 分支（并补上它缺的超时）
  ③ launchd 的 `KeepAlive{SuccessfulExit:false}`
  ④ `core/bridge.go` 的 BridgeServer 协议。

### 14.6 ★ 最高性价比的动作：一个零代码的 PoC

**[实证] cc-connect 有 `type="acp"` 这条路径，而 DSH 本来就会说 ACP。**
所以有一个**不改任何代码**就能验证的组合：

```
cc-connect (type="acp", command=<dsh>, args=["--profile","acp"])
        │  ACP over stdio
        ▼
   DeepSeek Harness
```

**收益：DSH 直接白得 cc-connect 的 21 个平台覆盖**（飞书 / 钉钉 / Slack / Telegram / Discord / LINE /
企业微信 / 微信 / QQ / …）。

**本机可行性已核实：**

- DSH CLI 在 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`（POSIX sh 包装）。
- `dsh --profile acp` **会从随包模板初始化该 profile**——本次执行被沙箱挡在
  `EPERM mkdir ~/.dsh/profiles/acp`（现有 profile 只有 `desktop` / `web`）。
  **也就是说这条路只差"允许创建 `~/.dsh/profiles/acp`"这一步。**
- DSH 侧需要提供的 ACP 面（`initialize` v1 → `session/new` → `session/prompt`，
  反向 `session/update` + `session/request_permission`，可选 `list`/`set_mode`/`cancel`）
  **`dsh-acp` 都已具备**（唯一缺 `session/load`，见 §2.1）。

**[判断] 这个 PoC 的价值不在于"我们要不要用 cc-connect"，而在于它用最小成本回答两个问题：**
① **DSH 作为 ACP agent 在真实生产客户端手里能不能跑通**（这直接验证 §2 的整个判断）；
② 飞书里"多后端切换"到底有多少是 cc-connect 已经解决的、多少真的需要我们做。

### 14.7 另一条反向扩展点

**[实证]** `core/bridge.go` 的 **BridgeServer** 提供了一套 **WS + JSON 的"进程外平台适配器"协议**，
带 capability 协商（`text` / `card` / `buttons` / `preview` / `update_message`）。

**[判断] 这意味着第三种组合**：**用 cc-connect 的 agent 层，写我们自己的平台层**——
如果哪天我们想要它的 15 个 agent 适配器而不想要它的飞书实现，这是官方留的口子。

### 14.8 两个方向是互补的，不是二选一

| | 方向 A（本文主线） | 方向 B（§14.6） |
|---|---|---|
| 形态 | 我们的飞书插件 → 驱动各后端 | cc-connect → 驱动 DSH |
| 解决什么 | **在飞书里切换多个编码 Agent** | **让 DSH 立刻出现在 21 个平台上** |
| 成本 | P0–P3（数周） | **零代码，一次配置** |
| 验证什么 | 我们的渠道层能不能接住 ACP | DSH 的 ACP 面在生产客户端手里是否够用 |

**[判断] 建议两个都做，而且 B 先做**——因为它便宜、快，而且它的结果会直接影响 A 的设计
（如果 B 暴露出 `dsh-acp` 的缺口，A 里"DSH 保留原生集成"这个决定就被再一次证实）。

