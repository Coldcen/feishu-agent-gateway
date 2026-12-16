# Multi-Agent Gateway

> `feishu-agent-gateway` ｜ 飞书多 agent 引擎网关

飞书多智能体网关。在飞书单聊和群聊里驱动本机智能体，没有独立 Web 控制台：会话、引擎、模型、审批和文件都走飞书消息与互动卡片。

普通群内的指令和控制面板卡片仅对发起人可见。话题群或临时卡片发送、更新失败时，沿用原来的公开卡片发送方式，群内所有人可见。私密控制卡片在 30 分钟内有效，过期或网关重启后可重新发送指令打开。

南向统一走 **ACP**（Agent Client Protocol，JSON-RPC 2.0 over stdio）。网关按会话把请求交给其中一个后端引擎：

| 引擎 | 命令里的名字 | 本机程序 |
| :--- | :--- | :--- |
| DeepSeek Harness | `dsh` | 本机 `dsh` CLI，继承 `~/.dsh` 里的模型与凭证 |
| Cursor | `cursor` | 本机 `cursor-agent` |
| Claude Code | `claude` | 官方 ACP 适配器 `@agentclientprotocol/claude-agent-acp` |
| Kiro | `kiro` | 本机 `kiro-cli` |
| Codex | `codex` | 官方 ACP 适配器 `@agentclientprotocol/codex-acp`，再拉起 Codex CLI |
| Qoder | `qoder` | 本机 `qodercli --acp`（CLI 自带 ACP，不需要适配器） |
| Antigravity | `antigravity`（别名 `agy`） | 本机 `agy acp`（CLI 自带 ACP，不需要适配器） |

DeepSeek Harness 是其中一个引擎，不是这个项目本身。仓库目录和 npm 包名仍是 `dsh-plugin-feishu`，那是早期作为渠道插件时留下的名字。安装出来的命令是 `feishu-gateway`，发布仓库是 `feishu-agent-gateway`。

```
飞书消息（单聊 / 群聊）
        │
        ▼
  入站门禁与斜杠指令
        │
        ├─ /engine /model /mode /new …  →  互动卡片
        │
        └─ 会话路由 → EngineHub → ACP
                              ├─ DeepSeek Harness
                              ├─ Cursor
                              ├─ Claude Code
                              ├─ Kiro
                              ├─ Codex
                              ├─ Qoder
                              └─ Antigravity
                                    │
                                    ▼
                         流式卡片 · 工具轨迹 · 审批
```

会话群里可以用 `/engine` 热切换。各引擎保留自己的会话，切走再切回来不会丢掉那一侧的上下文。

## 安装与运行

安装命令只准备网关自己需要的基础环境：Node.js 22（本机没有时装到 `~/.feishu-channel/node`）、Git 和 lark-cli。引擎不会自动安装：网关直接用本机已有的 Claude Code、Codex、Cursor CLI、Kiro CLI、Qoder CLI 和 DeepSeek Harness。没装的，引擎卡片会给出对应的安装命令。

网关通过 npm 安装的工具（lark-cli、Codex）放在 `~/.feishu-channel/tools`，不需要管理员权限。依赖清单和三个平台的安装命令都在 `src/shared/dependencies.ts`。

安装发布包（macOS / Linux）：

```bash
curl -fsSL https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.sh | bash
```

Windows（PowerShell）：

```powershell
irm https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.ps1 | iex
```

装好后常用：

```bash
feishu-gateway setup          # 绑定飞书应用并注册开机自启
feishu-gateway status
feishu-gateway logs
feishu-gateway update
feishu-gateway restart
feishu-gateway stop
feishu-gateway uninstall      # 去掉服务；加 --keep-data 保留 ~/.feishu-channel
```

在本仓库开发时：

```bash
npm start                     # node bin/gateway.js，默认带热重载守护进程
npm run bind                  # 重新走飞书扫码绑定
npm run doctor                # 看各引擎与飞书通道是否就绪
node bin/gateway.js --no-watch
node bin/gateway.js --verify  # 热重载前的预检，不常驻
```

还没有 `appId` / `appSecret` 时，启动会打开浏览器走飞书设备授权，完成后写入 `~/.feishu-channel/gateway-config.json` 并连上长连接。状态、会话和各引擎记录都在 `~/.feishu-channel`。若环境里带了 `DSH_HOME` 或 `DSH_PROFILE_DIR`，状态会改放到对应 profile 的 `feishu-channel` 目录，以便和 Harness 装在一起时共用一份配置。

某个引擎没装好不影响网关启动。`/engine` 和 `feishu-gateway setup` 会标出未就绪的引擎，并给出安装或登录步骤。

### 安装统计

网关启动时和之后每天一次，会向 `telemetryUrl`（一个飞书多维表格的 Webhook）上报：安装 ID、绑定人的 union_id 和姓名、open_id、appId、版本、平台、在线引擎、默认引擎。不上报聊天内容、路径和任何密钥。上报失败只记一条 debug 日志，不影响网关运行。代码在 `src/gateway/telemetry.ts`。

关闭方法：在 `gateway-config.json` 里设 `"telemetry": false`，或设置环境变量 `FEISHU_GATEWAY_TELEMETRY=0`。

union_id 用的是绑定时已有的 `contact:user.base:readonly` 权限，不需要额外审批。企业内的 user_id 由维护者运行 `node scripts/telemetry-sync.mjs` 按 union_id 回填到表里。

## 在已有群里绑定会话

把机器人拉进已有群后，它会安静等待。首次 @ 机器人发消息时，默认会收到绑定入口。要手动选择引擎、工作区和会话，可以发送 `@机器人 /bind`。在尚未绑定的群里，如果能确认群内只有这一个机器人，也可以直接发 `/bind`。

绑定卡片提供两个快捷操作。

- **一键绑定**使用默认引擎和默认工作区。在普通群里会立即建会话。在话题群里会先保存这些默认设置，之后成员在某个话题里首次 @ 机器人发消息时，再为该话题创建会话。
- **首次对话自动绑定**默认关闭。系统管理员开启后，在尚未绑定的普通群里，有绑定权限的成员首次 @ 机器人发消息时，就会用默认设置建会话。成员也可以用 `@机器人 /bind` 手动选择。

默认引擎在 `/engine` 里设置，默认工作区由 `defaultWorkspace` 指定。自动绑定沿用配置键 `autoBindOnBotAdded`。手动编辑 `~/.feishu-channel/gateway-config.json` 后，执行 `feishu-gateway restart` 使设置生效。

```json
{
  "autoBindOnBotAdded": true,
  "defaultEngine": "codex",
  "defaultWorkspace": "/absolute/path/to/project"
}
```

默认工作区不可用、引擎未就绪或创建失败时，可用 `/bind` 手动绑定。绑定后可用 `/bind -r` 换绑。只有通过 `/new 群名` 创建的会话群才会收到置顶的会话介绍卡，并在启用群标签时添加引擎和模型标签。

## 话题与会话

- **普通群**：群里直接发的消息是同一段会话。有人从自己的消息发起话题，这个话题是一段新会话，沿用群的工作区；在机器人回复下面发起的话题，是对主会话的追问，仍在主会话里。
- **话题群**：每个话题是一段独立会话。机器人被拉进话题群时不发任何消息；在任意话题里 @ 机器人，会在这个话题里弹出绑定卡片，绑定的是整个群的工作区。之后每个话题第一次发消息时，自动在这个工作区建会话。想让某个话题换工作区，在那个话题里发 `/bind`。
- 机器人在话题里的回复、审批和通知都留在这个话题内，不会另起话题。
- 机器人自己建的群都是普通群。

用户把机器人拉进来的群：不改群名、群头像和群简介（`/pin`、`/avatar` 这类主动指令照常可用），默认被 @ 才回复，群里发 `/reply all` 可改成任意消息都回复。

### 群聊里的回复

- **谁说的**：群里每条消息带发言人姓名交给模型。斜杠命令原样交给引擎，不加姓名。
- **@ 人**：回复里写「@姓名」会变成真正的飞书 @，只认本群成员；重名、不认识的名字和「@所有人」保持原样。流式卡片更新不会触发提醒，所以回复结束后另发一条短消息 @ 被提到的人。设置里的「回复里 @ 群成员」可关闭。
- **群聊上下文**：被 @ 才回复的群里，没发给机器人的讨论不会进会话。每个群会话开头会告诉模型一次本群的 chat_id（话题群里是当前话题）、发言人格式、@ 规则，以及一条现成的读取命令 `feishu-gateway context --chat <群> [--thread <话题>]`。这条命令用网关机器人身份读最近的消息，去掉思考占位、机器人自己的卡片、@ 提醒和撤回的消息，按「时间 发言人：内容」输出。模型默认不读，只有用户提到群里的讨论时（「上面」「刚才大家说的」「按讨论结果改」）才读。只有一个人的群不读。设置里的「群聊上下文」是全局开关，`/reply` 卡片可以按群关闭。

### 协作者

机器人把群里的人和其他机器人当同事。每个群会话开头的提示里有一份名单：

- **owner**：扫码绑定这个机器人的人。
- **协作者**：用 `/admin -add` 加为本群管理员的人或机器人，标明是人还是机器人。协作者可以给机器人布置任务；机器人协作者 @ 本机器人的消息才会交给它。
- **其他机器人**：在群里但不是协作者的机器人。
- **备注**：每位协作者负责什么，一句话。模型聊天中弄清后运行 `feishu-gateway note --chat <群> --name <名字> "负责什么"` 记下（空字符串清除），保存在 `peer-notes.json`，按群区分。换引擎、开新会话都能看到。

名单或备注有变化，下一条消息会重新告诉模型。

**@ 别人**：模型在回复里另起一行写「@名字 具体要它做什么」。回复完成后，网关把这一行作为一条单独的飞书 @ 消息发出，引用回复卡片，所以对方看到的是一句具体请求。@ 写在句子中间、或一行只有名字时，用默认的「上面有内容需要你看一下」。

### 飞书 CLI

Agent 用的是本机已经装好的 `lark-cli`，网关不另装、也不包一层。一台电脑只有一份 CLI 配置（`~/.lark-cli/config.json`），里面可以存多个应用：用户自己的应用是默认配置档，网关机器人是 `feishu-gateway`。网关启动引擎时给它带上 `LARKSUITE_CLI_PROFILE=feishu-gateway`，所以 Agent 里的 `lark-cli` 就是这个机器人；用户自己在终端里用，仍是他自己的默认应用，互不影响，也不用注销别的应用。

- 需要 lark-cli 1.0.84 或更新的版本（从这个版本起支持用环境变量选配置档）。`/cli` 卡片会提示版本过旧。
- 网关按用户终端的 PATH 顺序找 CLI，Agent 和用户用的是同一个。
- 怎么发文件、CLI 用哪个身份、缺权限怎么办，写在每个会话开头给模型的说明里，只对网关启动的会话生效，不会装进用户自己的 Claude、Codex 等客户端。老版本装进 `~/.agents/skills` 等目录的 `feishu-gateway-*` 链接会在启动时自动清理。

## 任务进行中

- **插话**：任务进行中再发消息，Claude Code、Codex、Kiro 和 DeepSeek Harness 会把它并进正在跑的这一轮，最后统一回答；Cursor 和 Qoder 不支持，消息排队到下一轮。设置里的「任务中插话」可关闭。
- **`/btw <问题>`**：旁路提问，单独回答，不打断当前任务，也不写进当前对话。Claude Code 用它自带的旁路提问，Codex 和 Kiro 复制一份会话来答，其他引擎开一个临时会话并带上最近几轮对话。

## 引擎差异

六个引擎共用同一套飞书卡片、审批和斜杠指令。差异在本机进程和运行模式：

- **DeepSeek Harness**：`dsh --profile acp`，模式为标准 / PTC / 极简 / 创造。
- **Cursor**：`cursor-agent --trust acp`，模式为 Agent / Plan / Ask。
- **Claude Code**：每个活会话一个适配器进程，空闲后 `session/close` 回收。模式为 Agent / Plan。可用官方订阅，或在配置里注入第三方网关环境变量。
- **Kiro**：`kiro-cli acp`，模式为 Agent / Plan / Spec。
- **Codex**：每个活会话一个 `codex-acp` 进程。模式为只读 / 工作区可写 / Agent / 全权限。模型列表和推理强度以适配器上报为准；未登录时会提示 `codex login` 或配置 `CODEX_API_KEY`。
- **Qoder**：每个活会话一个 `qodercli --acp` 进程，复用本机 `qodercli login` 的登录态。模式是 Qoder 的五档权限：默认 / 自动改文件 / 智能放行 / 只读 / 全放行。模型、积分倍率和每个模型各自的推理强度以 CLI 上报为准。`/rewind` 用 Qoder 原生回退，会话和文件一起恢复。终端里的历史会话从 `~/.qoder/projects` 接力。

工具调用（读文件、改文件、跑命令等）在卡片里收成过程轨迹。高风险操作在卡片上批准或拒绝，不另开网页。回复里的 `![说明](本地路径)` 会由网关上传成飞书图片或文件。

## 飞书指令

在输入框 `/` 面板或直接发送。群里带破坏性的指令需要管理员。

| 指令 | 作用 |
| :--- | :--- |
| `/menu` | 控制菜单。`/status` 是它的别名 |
| `/engine [dsh\|cursor\|claude\|kiro\|codex]` | 查看引擎状态、热切换，或设置默认引擎 |
| `/new [-cursor\|-claude\|-kiro\|-codex\|-dsh] [名称]` | 私聊里开新会话；带名称时建同名会话群。群内只换绑会话，不改群名 |
| `/model [模型名]` | 切换当前会话模型 |
| `/mode [模式名]` | 切换当前引擎的运行模式，并设置工具审批策略 |
| `/workspace` | 工作区与历史会话。`/ws`、`/resume` 是别名 |
| `/cd <绝对路径>` | 私聊里进入一个目录并登记为工作区 |
| `/bind [-r\|-u]` | 把已有群绑定、换绑或解绑到工作区会话 |
| `/compact` | 压缩当前会话上下文 |
| `/btw <问题>` | 旁路提问，不打断正在跑的任务 |
| `/goal <目标>` | 交给引擎自带的 `/goal`（Claude Code、Codex、Qoder、Cursor） |
| `/stop` | 停掉正在生成的回复 |
| `/skills` | 查看技能，或用 `-hide` / `-show` 同步到 `/` 面板 |
| `/reply [all\|mention]` | 群内每条消息都回复，或仅被 @ 时回复 |
| `/admin -add\|-remove\|-list` | 本群临时管理员；`/admin -add @张三 @李四` 可批量添加，也支持用空格或逗号分隔多个 open_id |
| `/pin [结论]` | 把结论同步到群置顶和群简介 |
| `/avatar [风格]` | 按当前项目生成群头像 |
| `/q` | 归档会话并解散本群 |
| `/tag [sync]` | 查看或补齐会话群标签 |
| `/debug [on\|off]` | 开关诊断日志 |
| `/update [now\|auto]` | 检查或安装网关更新、开关自动更新 |
| `/cli` | 在与机器人的私聊中绑定本机飞书 CLI、登录用户身份并检测机器人权限。智能体请求补授权时，网关会私聊已绑定的管理员 |
| `/settings` | 设置卡片：所有配置都在这里改，改完立即生效。只在私聊里，仅系统管理员 |
| `/help` | 指令说明 |

面板里没有的斜杠命令，当前引擎有同名命令时原样交给引擎（例如 Claude Code 的 `/review`），`/help` 的「当前引擎命令」一栏列出可用的。网关的别名（`/status`、`/doctor`）在引擎有同名命令时让给引擎；`/debug` 只有带 `on`/`off` 时归网关。

## 源码地图

TypeScript 在 `src/`，`npm start` 跑的是编译后的 `dist/`。`index.js` 只是转到 `dist/index.js` 的薄入口。

```
bin/gateway.js              CLI：start、setup、status、update、uninstall
src/gateway/                守护进程、热重载、飞书绑定、版本更新
src/engines/                EngineHub 与五个引擎驱动、ACP 客户端、探测
src/channels/feishu/        长连接、入站出站、流式卡片、审批、斜杠指令、会话群
src/shared/                 配置、状态目录、诊断
scripts/                    测试、审计、类型检查、发布
```

引擎名单、会话 id 前缀和各引擎的卡片颜色、Logo、登录方式、错误提示都以 `src/engines/catalog.ts` 的 `ENGINE_CATALOG` 为准（`cursor:`、`claude:`、`kiro:`、`codex:`、`qoder:`；没有前缀的会话属于 DeepSeek Harness）。

## 开发

```bash
npm test          # 编译一次，并行跑全部测试脚本（约 15 秒）；npm run test:serial 逐个跑
npm run typecheck
npm run audit     # 死代码、重复成员、无用导出、循环依赖
npm run check-api
npm run preview   # 生成本地卡片预览 docs/card-preview.html
```

`main` 是主分支，改动从 `main` 拉分支，提 PR 合并。GitHub Actions（`.github/workflows/ci.yml`）在 PR 上跑 `npm test`；合并进 `main` 后再跑一遍测试，然后执行 `scripts/release.mjs`，把安装包和 `latest.json` 推到 `release` 分支，客户端据此提示更新。

发布产物只有 `feishu-gateway.tar.gz` 一个，约 16 MB，macOS、Linux、Windows 都用这一个包。包里不打 Claude 和 Codex 的程序，它们在 npm 里是可选依赖，打包时用 `--omit=optional` 去掉。网关会使用本机已安装的 `claude` / `codex`；没有装的，可以在 `/env` 卡片里安装。

本地只打包、不推送：`node scripts/release.mjs --no-push --out-dir /tmp/release`。
