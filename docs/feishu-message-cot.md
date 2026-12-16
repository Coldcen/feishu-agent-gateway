# 飞书原生思维链消息（`message_cot`）完整协议与客户端渲染规范

> 基于飞书开放平台未公开接口定义、线上 `AppendCOTEvents` 实测压测，以及飞书客户端（`Lark.app` Messenger WebContent / Protobuf / SQLite）源码逆向整理。每一项枚举值、字节阈值、字段回退优先级与 CSS 交互行为均经过实测或源码核对。
>
> 飞书官网没有 `message_cot` 教程。协议事实以本文第 2–10 节为准；**本仓库实际发出的文案、节流和终态**以第 7.4 节与第 13 节为准，代码入口是 `src/channels/feishu/bridge/reply/cot.ts` 的 `FeishuLiveCot`。改 CoT 行为时必须同步改这两节，不能只改代码。

---

## 目录

1. [概述与定位](#1-概述与定位)
2. [权限、客户端版本与兼容降级](#2-权限客户端版本与兼容降级)
3. [服务端 OpenAPI 三段式接口](#3-服务端-openapi-三段式接口)
   - [3.1 创建思考过程消息 `POST /open-apis/im/v1/message_cot`](#31-创建思考过程消息-post-open-apisimv1message_cot)
   - [3.2 流式写入事件 `PUT /open-apis/im/v1/message_cot`](#32-流式写入事件-put-open-apisimv1message_cot)
   - [3.3 标记思考过程完成 `POST /open-apis/im/v1/message_cot/complete/:cot_id`](#33-标记思考过程完成-post-open-apisimv1message_cotcompletecot_id)
4. [服务端真实容量边界与压测数据](#4-服务端真实容量边界与压测数据)
5. [客户端底层存储、同步与 Feature Gate](#5-客户端底层存储同步与-feature-gate)
6. [AG-UI 事件全集（28 种枚举与 Reducer 行为）](#6-ag-ui-事件全集28-种枚举与-reducer-行为)
7. [首条消息与顶部折叠栏定制](#7-首条消息与顶部折叠栏定制)
   - [7.1 六态多语言顶栏文案 `input.statusText`](#71-六态多语言顶栏文案-inputstatustext)
   - [7.4 本仓库顶栏文案契约](#74-本仓库顶栏文案契约无-emoji)
   - [7.2 折叠态顶栏动态跟随规则](#72-折叠态顶栏动态跟随规则)
   - [7.3 原生内置「停止（`■`）」按钮机制](#73-原生内置停止按钮机制)
8. [工具调用（`TOOL_CALL_*`）深度定制](#8-工具调用tool_call_深度定制)
   - [8.1 四层图标解析体系 `icon`](#81-四层图标解析体系-icon)
   - [8.2 工具标题渲染与原地刷新 `title`](#82-工具标题渲染与原地刷新-title)
   - [8.3 展开结果三类富组件与复合数组 `TOOL_CALL_RESULT`](#83-展开结果三类富组件与复合数组-tool_call_result)
9. [三层嵌套折叠架构与超 4KB 输出分卷方案](#9-三层嵌套折叠架构与超-4kb-输出分卷方案)
10. [Markdown 与代码块渲染规范](#10-markdown-与代码块渲染规范)
11. [与飞书交互卡片（CardKit）的关系及推荐架构](#11-与飞书交互卡片cardkit的关系及推荐架构)
12. [生产级接入参考实现要点](#12-生产级接入参考实现要点)
13. [本仓库实现记录](#13-本仓库实现记录)

---

## 1. 概述与定位

`/open-apis/im/v1/message_cot` 是飞书即时通讯（IM v1）为 AI Agent 场景（如飞书官方 CodeM、豆包工作伙伴）提供的**原生智能思考过程（Chain-of-Thought, CoT）消息协议**。

与使用 CardKit `collapsible_panel` 在卡片内部拼装“伪思维链”相比，原生 `message_cot` 具备本质优势：

1. **独立消息表面，零卡片体积挤占**：思考过程存储在独立的 `cot_event` 表中按需分页拉取，彻底脱离飞书卡片 `~30 KB` JSON 体积上限与 `200` 个组件节点上限。
2. **原生流光动画与打字机**：客户端自带 CSS 遮罩流光（`shiny-loading`）、`requestAnimationFrame` 逐字打字机、自动贴底滚动（用户手动上滑阅读时自动暂停抢滚动）以及吸顶标题栏。
3. **原生三层折叠与富结果视图**：自动将连续工具调用收拢为「已调用 N 次工具 ▸」，每条工具可独立点开查看 Prism 语法高亮代码、`diff` 补丁或可点击胶囊芯片列表。
4. **基于开放标准 AG-UI 协议**：事件模型对齐 [AG-UI Protocol](https://docs.ag-ui.com)（内部文档亦称 `AG2UI`），天然适配多步推理、工具流、步骤清单与运行态快照。

---

## 2. 权限、客户端版本与兼容降级

- **所需应用权限（Scopes）**：
  - `im:message`
  - `im:message:send_as_bot`
  - **无需申请特殊白名单**：普通企业自建应用机器人持 `tenant_access_token`（或已授权用户的 `user_access_token`）即可直接调用。
- **接口频控等级**：开放平台 `basicRateLimit` Tier 4。
- **客户端版本支持**：
  - **飞书桌面端（PC / Mac）`≥ 7.70`**、**移动端（iOS / Android）`≥ 7.74`**：渲染完整的原生 CoT 交互折叠区。
  - **旧版本客户端兼容兜底**：服务端在创建 `message_cot` 时，底层消息实体为一条 `msg_type: "post"` 富文本消息。运行期间其兜底文本为 `"Working"`，完成后自动变为 `"Completed"`。旧版本客户端或调用 `GET /open-apis/im/v1/messages/:message_id` 标准接口时，仅可见该兜底文本，不会报错或显示乱码。
- **内容安全拦截（`violated`）**：
  - 若思考内容命中平台安全合规策略，客户端 `cotContent.violated` 置为 `true`，界面自动替换为单行灰字：`思考过程可能包含不符合规则的信息，已隐藏`。

---

## 3. 服务端 OpenAPI 三段式接口

### 3.1 创建思考过程消息 `POST /open-apis/im/v1/message_cot`

创建一条处于 `COT_STATUS_RUNNING` 状态的思考消息，并返回消息 ID 与思考过程句柄 `cot_id`。

- **请求方法与路径**：`POST https://open.feishu.cn/open-apis/im/v1/message_cot`
- **Query 参数**：

| 参数名 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `receive_id_type` | `string` | 是 | 接收者 ID 类型：`chat_id`（推荐，单聊/群聊通用）、`open_id`、`user_id`、`union_id`、`email`。注：实测机器人向会话发消息应优先使用 `chat_id` + `oc_xxx`。 |

- **Body 参数（`application/json`）**：

| 字段名 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `receive_id` | `string` | 是 | - | 与 `receive_id_type` 对应的接收会话 ID（如 `oc_xxx`）。 |
| `origin_message_id` | `string` | 否 | `""` | 需要挂载/引用回复的源消息 ID（`om_xxx`）。 |
| `reply_in_thread` | `boolean` | 否 | `false` | 是否以话题（Thread）形式回复，需配合 `origin_message_id` 使用；支持由 CoT 直接创建新话题。 |
| `cot_hidden` | `boolean` | 否 | `false` | 是否隐藏思考过程。 |
| `enable_badge` | `boolean` | 否 | `false` | 是否计入会话未读红点（Badge）。思考流建议设为 `false`。 |
| `update_feed_rank` | `boolean` | 否 | `false` | 是否将当前会话顶到消息列表最上方。思考流建议设为 `false`，留给最终正文触发。 |

- **响应体**：

```json
{
  "code": 0,
  "msg": "success",
  "data": {
    "cot_id": "7706939525758471180",
    "message_id": "om_x100b607c846b7ca0b0ec88414948cd0"
  }
}
```

- **常见错误码**：
  - `230001`（HTTP 400）：参数非法（例如 `receive_id` 与 `receive_id_type` 不匹配）。
  - `232009`（HTTP 400）：目标群聊已解散。
  - `230053`（HTTP 400）：用户已停用该机器人。
  - `232068`（HTTP 400）：新建群聊尚未就绪（短暂退避重试即可）。

---

### 3.2 流式写入事件 `PUT /open-apis/im/v1/message_cot`

向处于可编辑状态的 `cot_id` **增量追加**一批 AG-UI 事件。

> **重要实测结论（纠正内部草稿描述）**：
> 尽管内部接口草稿描述写有“事件列表将完全覆盖原有内容”，但**线上真实后端逻辑名为 `AppendCOTEvents`（纯增量追加）**！每次 `PUT` 只需传入本批次新增的事件列表，服务端会为每条事件分配唯一递增 `event_id` 并追加写入，切勿在每次 `PUT` 时重发全量历史事件（否则会导致思考文本翻倍重复且迅速触碰单批 50 条上限）。

- **请求方法与路径**：`PUT https://open.feishu.cn/open-apis/im/v1/message_cot`
- **Body 参数（`application/json`）**：

| 字段名 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `cot_id` | `string` | 是 | 创建接口返回的思考过程 ID。 |
| `message_id` | `string` | 是 | 创建接口返回的消息 ID（`om_xxx`）。 |
| `events` | `array<object>` | 是 | 事件数组，单次请求长度 **`1 ~ 50`**。 |
| `events[].event_type` | `string` | 是 | AG-UI 大写事件枚举名（如 `REASONING_MESSAGE_CONTENT`、`TOOL_CALL_START`）。注意：传小写如 `"toolcall"` 或整数均会报 `invalid event_type`。 |
| `events[].content` | `string` | 是 | **序列化后的 JSON 字符串**（单条严格 `≤ 4,096` UTF-8 字节）。注意：不能直接传 JSON Object，否则报 `9499 Invalid parameter type`。 |
| `events[].timestamp` | `string` | 是 | 用于客户端事件排序的时间戳字符串（强烈建议传**严格单调递增的毫秒级时间戳字符串**，如 `"1762869000001"`）。 |

- **请求示例**：

```json
{
  "cot_id": "7706939525758471180",
  "message_id": "om_x100b607c846b7ca0b0ec88414948cd0",
  "events": [
    {
      "event_type": "RUN_STARTED",
      "content": "{\"threadId\":\"oc_xxx\",\"runId\":\"turn-1\"}",
      "timestamp": "1762869000001"
    },
    {
      "event_type": "REASONING_MESSAGE_START",
      "content": "{\"messageId\":\"r1\",\"role\":\"reasoning\"}",
      "timestamp": "1762869000002"
    },
    {
      "event_type": "REASONING_MESSAGE_CONTENT",
      "content": "{\"messageId\":\"r1\",\"delta\":\"先检查路由配置与权限模型…\"}",
      "timestamp": "1762869000003"
    }
  ]
}
```

---

### 3.3 标记思考过程完成 `POST /open-apis/im/v1/message_cot/complete/:cot_id`

终止并锁定指定思考过程。标记完成后不可再向该 `cot_id` 追加任何事件。

- **请求方法与路径**：`POST https://open.feishu.cn/open-apis/im/v1/message_cot/complete/:cot_id`
- **Path 参数**：
  - `cot_id`（必填）：思考过程 ID。
- **Query 参数**（注意：**必须放在 URL Query 中**，放在 JSON Body 中会被判定缺失）：

| 参数名 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `message_id` | `string` | 是 | - | 关联的消息 ID（`om_xxx`）。 |
| `reason` | `string` | 否 | `done` | 完成原因：`done`（正常完成）、`error`（异常失败）、`timeout`（超时）。传 `error` 或 `timeout` 服务端会记录异常排查日志。 |

> **与 `RUN_FINISHED` / `RUN_ERROR` 事件的关系**：
> 实测向 `PUT /message_cot` 推入 `RUN_FINISHED` 或 `RUN_ERROR` 事件时，消息兜底正文已立即由 `Working` 切换为 `Completed`，随后再调用一次 `POST .../complete/:cot_id` 仍返回 `code: 0`。最佳实践是：**先在最后一帧事件流中推入带自定义 `statusText` 的 `RUN_FINISHED` / `RUN_ERROR`，再调用 `complete` 接口彻底封口**。

---

## 4. 服务端真实容量边界与压测数据

以下阈值均通过线上真实接口二分探测验证：

| 限制项 | 精确阈值 | 超限报错表现 | 工程处理铁律 |
| --- | --- | --- | --- |
| **单条事件 `content` 体积** | **`4,096` UTF-8 字节** | `code: 10001` (`AppendCOTEvents: event[0] content too long`) | **按 UTF-8 字节而非字符数计算**！1 个中文字符占 `3` 字节，JSON 转义后的 `\"`、`\\`、`\n` 占 `2` 字节，控制字符 `\u00xx` 占 `6` 字节。约 `1,350` 个汉字即可撑满单条事件，必须按 `Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 4096` 切分。 |
| **单次 `PUT` 最大事件数** | **`50` 条** | `code: 99992402` (`field validation failed`) | 内存队列按 `splice(0, 50)` 分批串行发送。 |
| **单次 `PUT` 最大总字节** | **`≥ 204,800` 字节（`200 KB`）** | `50 × 4,096B` 满载实测 `code: 0` | 无需额外压缩单批总包大小，满足单条 `≤ 4,096B` 且条数 `≤ 50` 即可。 |
| **单条 CoT 累计容量** | 实测 **`5,000` 条事件 / `19.07 MB`** 仍成功 | 未见硬上限报错 | 客户端对超出 `1,500px` 高度的展开面板自动启用 `1,080px` 高度裁剪并展示悬浮「展开」胶囊按钮。为防极端死循环拖垮客户端内存或阻塞收尾，建议业务侧设 **`3,000` 事件 / `10 MB`** 安全水位并预留终态空间。 |
| **消息撤回** | 标准 `DELETE /open-apis/im/v1/messages/:message_id` | 24 小时内机器人可撤回 | 简单直答回合（0 思考、0 工具）可直接调用 `DELETE` 撤回空 CoT 占位气泡，保持聊天界面干净。 |

---

## 5. 客户端底层存储、同步与 Feature Gate

逆向飞书客户端 `pb.desc`、`liblark.dylib` 与 `messenger.asar` 可见完整客户端链路：

1. **Protobuf 数据结构**：
   - `Message.cot_content`（`basic.v1.COTContent`）：包含 `cot_id`、`cot_events`（`repeated COTEvent`）、`cot_status`（`COTStatus` 枚举）、`violated`（安全违规标记）、`cot_events_incomplete`（事件未拉全标记）。
   - `COTStatus` 枚举：`COT_STATUS_NONE (0)`、`COT_STATUS_RUNNING (1)`、`COT_STATUS_DONE (2)`、`COT_STATUS_ERROR (3)`、`COT_STATUS_TIMEOUT (4)`。
2. **本地 SQLite 持久化表**：
   - `cot_session(message_id, cot_id, cot_status, violated, last_ts, updated_at, hydrated, converged)`
   - `cot_event(message_id, cot_id, storage_key, event_id, event_type, content, timestamp, created_at)`，建立索引 `(message_id, cot_id, timestamp, created_at, event_id)`。
3. **实时推送与增量拉取**：
   - 服务端下推轻量通知 `PushCOTNotify(type, cot_id, message_id)`，客户端通过 `PullCOTRequest(message_id, cot_id, since_ts, page_size)` 增量拉取并合并到本地 SQLite，前端使用 `requestIdleCallback` 分块（每块 100 条）构建 ViewModel 缓存，避免长思维链卡顿主线程。
4. **客户端排序与去重规则**：
   - 若事件带有服务端 `eventId`，按 `eventId` 幂等去重；
   - 客户端按 `Number(event.timestamp ?? event.createdAt ?? 0)` 升序排序（相等时按 `createdAt` 兜底）。若新到达事件的 `timestamp` 小于已缓存末尾事件的 `timestamp`，客户端会触发全量重算；若严格单调递增，则走 **O(Δ) 增量缓存追加**！因此**发送端保持毫秒级单调递增 `timestamp` 对前端渲染性能至关重要**。
5. **客户端 Feature Gate 开关（默认均已开启 `true`）**：
   - `lark.im.agent.cot_message`：启用 CoT 消息渲染；
   - `lark.im.agent.cot_display_upgrade`：启用新版无边框流式布局、连续工具折叠组（`tool_call_group`）、单项工具折叠抽屉与 Markdown 图片预览；
   - `lark.im.agent.cot_message.markdown_render`：启用推理、正文、工具标题与工具结果的 Markdown / Prism 高亮渲染；
   - `lark.im.agent.cot_message.raw_image_icon`：允许 `https://` 与 `data:image/` 作为工具图标；
   - `lark.im.agent.cot_message.group_stop_button`：允许在群聊中显示 CoT 右侧停止按钮。

---

## 6. AG-UI 事件全集（28 种枚举与 Reducer 行为）

客户端 `COTEventType` 共定义 **28 种有效事件枚举**（注意：**`SUBAGENT_STARTED` / `SUBAGENT_FINISHED` 尚未进入飞书客户端枚举**，传服务端可能不认识或落入 `UNKNOWN`，子代理应映射为 `TOOL_CALL_*`）：

| 类别 | `event_type` 字符串 | Protobuf 枚举值 | 核心 `content` JSON 字段 | 客户端 UI 渲染行为 |
| --- | --- | --- | --- | --- |
| **运行生命周期** | `RUN_STARTED` | `1` | `{ threadId, runId, input?: { statusText } }` | 初始化运行状态为 `running`，注册自定义多语言状态文案（在升级版 UI 中不单独占行，驱动顶栏与底栏状态）。 |
| | `RUN_FINISHED` | `2` | `{ threadId, runId, status?: "done"\|"paused"\|"interrupted"\|"error", input?: { statusText } }` | 收拢所有未闭合推理块，更新终态文案（`status` 默认为 `"done"`）。 |
| | `RUN_ERROR` | `3` | `{ runId, message, code?, input?: { statusText } }` | 将运行标记为 `error`，记录错误原因 `message`（兼容 `error` 字段）。 |
| **计划与步骤** | `STEP_STARTED` | `4` | `{ stepId?, stepName }`（兼容 `step_id`, `step_name`, `name`） | 插入或更新 `STEP` 面板行，状态为 `● <stepName>`（运行中）。 |
| | `STEP_FINISHED` | `5` | `{ stepId?, stepName }` | 将对应 `stepId`（未传则回退 `stepName`）状态置为 `✓ <stepName>`（已完成）。 |
| **中间说明文本** | `TEXT_MESSAGE_START` | `10` | `{ messageId, role?: "assistant" }` | 开启一段独立 Markdown 文本块 `text:<messageId>`。 |
| | `TEXT_MESSAGE_CONTENT` | `11` | `{ messageId, delta }`（兼容 `text`, `content_delta`） | 向 `messageId` **追加拼接（`+=`）** `delta` 文本，触发流式打字机与末尾流光。 |
| | `TEXT_MESSAGE_END` | `12` | `{ messageId }` | 标记该文本块 `done`。 |
| | `TEXT_MESSAGE_CHUNK` | `13` | `{ messageId, delta }` | 简写事件，等价于自动创建（若不存在）并追加 `delta`。 |
| **工具调用与结果** | `TOOL_CALL_START` | `20` | `{ toolCallId, toolCallName, title?, icon?, parentMessageId? }` | 创建或**原地更新**工具行 `tool_call:<toolCallId>`（兼容 `tool_call_id`, `tool_call_name`, `name`）。 |
| | `TOOL_CALL_ARGS` | `21` | `{ toolCallId, delta }`（兼容 `args_delta`） | 向 `argsText` 追加参数 JSON 分片。 |
| | `TOOL_CALL_END` | `22` | `{ toolCallId }` | 解析 `argsText` 为 `argsJson`，状态置为 `running`。 |
| | `TOOL_CALL_RESULT` | `23` | `{ messageId, toolCallId, role?: "tool", content, error? }` | **覆盖设置**该 `toolCallId` 的展开结果面板（兼容 `result`, `output` 字段），状态置为 `done`。 |
| | `TOOL_CALL_CHUNK` | `24` | `{ toolCallId, toolCallName?, title?, icon?, delta? }` | 工具调用与参数流简写合并事件。 |
| **推理思维链** | `REASONING_START` | `40` | `{ messageId }` | 确保推理块 `reasoning:<messageId>` 存在。 |
| | `REASONING_MESSAGE_START` | `41` | `{ messageId, role?: "reasoning" }` | 开启一段独立推理段落 `reasoning:<messageId>`。 |
| | `REASONING_MESSAGE_CONTENT` | `42` | `{ messageId, delta }` | 向对应 `messageId` **追加拼接（`+=`）** `delta` Markdown 文本，带平滑打字机动画。 |
| | `REASONING_MESSAGE_END` | `43` | `{ messageId }` | 结束当前 `messageId` 推理段落。 |
| | `REASONING_MESSAGE_CHUNK` | `44` | `{ messageId, delta }` | 推理分片简写事件（自动建块并追加 `delta`）。 |
| | `REASONING_END` | `45` | `{ messageId? }` | 将当前所有推理段落标记为 `done`。 |
| | `REASONING_ENCRYPTED_VALUE` | `46` | `{ entityId?, messageId?, encryptedValue }` | 存入内存 `encryptedValues` 数组，界面不展示。 |
| **活动与状态快照** | `ACTIVITY_SNAPSHOT` | `33` | `{ messageId, activityType, content }` | 渲染一个状态通知块：标题为 `activityType`，正文 `<pre>` 展示 `content`（适合插话、重试、上下文压缩提示）。 |
| | `ACTIVITY_DELTA` | `34` | `{ messageId, activityType, patch }` | 枚举已注册，当前桌面端 Reducer 未挂载增量 Patch 处理器（建议重发同 `messageId` 的 `ACTIVITY_SNAPSHOT` 覆盖）。 |
| | `STATE_SNAPSHOT` | `30` | `{ snapshot }` | 存入 `vm.state`，界面不直接渲染独立块。 |
| | `STATE_DELTA` | `31` | `{ delta }` | 枚举已注册，界面不渲染。 |
| | `MESSAGES_SNAPSHOT` | `32` | `{ messages: [{ id, content, createdAt }] }` | 清空并批量替换所有 `text` 文本块。 |
| **透传扩展（慎用）** | `RAW` / `CUSTOM` | `50` / `51` | 任意 JSON | 原样打印事件类型名与 `<pre>` 原始 JSON 字符串，仅调试用，生产环境勿发。 |

---

## 7. 首条消息与顶部折叠栏定制

### 7.1 六态多语言顶栏文案 `input.statusText`

飞书客户端默认内置了简体中文文案：
- `running`：`"任务进行中"`
- `thinking`：`"思考中"`
- `done`：`"任务已完成"`
- `error`：`"任务失败"`
- `paused`：`"任务已停止"`
- `interrupted`：`"任务中断"`
- 超时（`COT_STATUS_TIMEOUT`）：`"任务超时"`

在 `RUN_STARTED`、`RUN_FINISHED` 或 `RUN_ERROR` 的 `content` 中传入 `input.statusText`，即可覆盖上述任意状态的顶栏/底栏文案。**注意每个状态的值必须是多语言字典对象（全为 `string` 值），客户端按当前用户语言（如 `zh_cn`）自动匹配，未命中回退 `en_us`**：

下面只说明字段形状。本仓库真正写入的句子以 [7.4](#74-本仓库顶栏文案契约无-emoji) 为准，不要再使用「已完成思考与 N 次工具调用」「执行出错」或任何 Emoji。

```json
{
  "threadId": "oc_xxx",
  "runId": "turn-1",
  "status": "done",
  "input": {
    "statusText": {
      "done": { "zh_cn": "已思考 2 段 · 2 次工具调用 · 12 秒", "en_us": "Completed · 2 tools · 12s" }
    }
  }
}
```

### 7.4 本仓库顶栏文案契约（无 Emoji）

`FeishuLiveCot` 不使用 ✅❌⏹⚠️ 等符号。顶栏只靠 `statusText` 的中英文纯文本。客户端按用户语言取 `zh_cn`，缺失时回退 `en_us`。**后发的 `RUN_STARTED` 只带要改的键，客户端按键合并，未出现的键保持上一次的值。**

| 时机 | 事件 | 写入的键 | `zh_cn` | `en_us` |
| --- | --- | --- | --- | --- |
| 创建后第一帧 | `RUN_STARTED` | `running` / `thinking` / `paused` / `interrupted` / `error`（此时不写 `done`） | `正在分析请求…` / `正在深度思考…` / `等待确认…` / `已停止生成` / `执行未完成` | `Analyzing...` / `Thinking...` / `Awaiting confirmation...` / `Stopped` / `Execution failed` |
| 思考流式中，主题变了 | 再发一条同 `runId` 的 `RUN_STARTED` | 只写 `thinking` | `正在思考 · ${主题}` | `Thinking · ${主题}` |
| 等待人工审批或提问（`noteHitlRound(waiting)`） | `RUN_STARTED`（同时发 `hitl-*` 交互行） | `running` / `thinking` / `paused` | `等待你的确认 · ${标题}` | `Awaiting confirmation · ${标题}` |
| 人工确认结束（`noteHitlRound(answered/…)`） | `TOOL_CALL_RESULT` 闭合 `hitl-*` + `RUN_STARTED` | `running` / `thinking` | `正在继续执行…` / `正在深度思考…` | `Continuing...` / `Thinking...` |
| 用户点击停止（`noteStopping`） | `RUN_STARTED`（不塞假工具行，跳过 260ms 节流立即发出） | `running` 与 `thinking` 都改 | `正在停止…` | `Stopping...` |
| 正文开始写（`noteAnswering`，有可见思考/工具时只发一次） | `RUN_STARTED` | `running` 与 `thinking` 都改 | `正在整理回复…` | `Composing reply...` |
| 正常结束 | `RUN_FINISHED`，`status: "done"` | `done` | 见下方拼接规则 | `Completed · N tools · K files · Ns` |
| 用户停止 | `RUN_FINISHED`，`status: "interrupted"`；`complete` 的 `reason` 仍是 `done` | `interrupted` | `已停止生成`，满 1 秒再加 ` · ${耗时}` | `Stopped · Ns` |
| 等待超时（`outcome: "detached"`） | `RUN_FINISHED`，`status: "interrupted"`；`complete` 的 `reason` 是 `timeout` | `interrupted` | `等待超时`，满 1 秒再加 ` · ${耗时}` | `Timed out · Ns` |
| 卡片接续（`outcome: "continued"`） | `RUN_FINISHED`，`status: "done"` | `done` | `已接续到下方`，满 1 秒再加 ` · ${耗时}` | `Continued below · Ns` |
| 执行失败 | `RUN_ERROR`，`code: "TURN_FAILED"`；`complete` 的 `reason` 是 `error` | `error` | `执行未完成`，满 1 秒再加 ` · ${耗时}` | `Failed · Ns` |

正常结束的 `done.zh_cn` 按下面顺序用 ` · ` 拼，缺哪段就跳过：

1. `thoughtCount > 1` 时写 `已思考 N 段`。
2. `thoughtCount === 1`（或 `toolCount === 0` 且有可见事件）时写 `已深度思考`；若全轮既无思考也无工具（`isEmptyPlaceholder()`），写 `已完成`。因此「只思考了一段、但调用了工具」也会先出现 `已深度思考`。
3. `toolCount > 0` 时：前面已经有片段就追加 `N 次工具调用`；前面什么都没有（0 段思考、只有工具）才写完整句 `已完成 N 次工具调用`。**短语 `次工具调用` 不能改掉**，`scripts/cot.mjs`、`scripts/stream/content.mjs`、`scripts/stream/events.mjs` 都按它断言。
4. `changedFiles > 0` 时追加 `变更 K 个文件`。数字来自 `finalize.ts`：`state.changes.total ?? state.changes.totalFiles ?? state.changes.files.length`。
5. `elapsedMs >= 1000` 才加耗时，格式与卡片共用 `formatElapsed`：`1 分 20 秒`、`2 小时 3 分`。不足 1 秒不加后缀。英文耗时是独立的 ` · Ns`，不走中文单位。

例子：

- 2 段思考、2 次工具、12 秒：`已思考 2 段 · 2 次工具调用 · 12 秒`
- 1 段思考、无工具、8 秒：`已深度思考 · 8 秒`
- 0 段思考、5 次工具、3 个文件：`已完成 5 次工具调用 · 变更 3 个文件`
- 1 段思考、5 次工具、3 个文件：`已深度思考 · 5 次工具调用 · 变更 3 个文件`

实时主题（`正在思考 · …`）的门禁，四条同时满足才发：

- 不是收尾帧，且 CoT 还没 `finish`。
- `turnTier() < 2`。长回合（开跑满 15 分钟，或已发事件 ≥ 900，或接近容量水位）停止改顶栏，避免 `RUN_STARTED` 把额度吃光。
- 距上一次主题刷新 ≥ `1_200` ms（`lastTickerAt`）。
- `extractThinkingTitle(raw)` 抽到的主题去掉反引号、星号、下划线、波浪号和方括号圆括号后，按 44 列截断，非空，且和 `lastTickerTitle` 不同。抽题规则：丢掉代码围栏；优先 `#` 标题和整行 `**粗体**`；跳过 `Thinking Process` / `思考过程` / `分析请求` 这类空标题；丢掉句首 `wait` / `okay` / `hmm`；取到第一个句号。抽题函数内部先按 54 字截，顶栏再收到 44 列。

同一段思考超过 `420` 字且后文出现新的 `#` 标题或 `**粗体**` 段首时，当前 `REASONING_MESSAGE` 先 `END`，下一段用新的 `messageId` 再 `START`。`thoughtCount` 按段计，所以终态才会出现「已思考 N 段」。

### 7.2 折叠态顶栏动态跟随规则

当 CoT 处于**运行中（`COT_STATUS_RUNNING`）且未展开**时，顶部折叠按钮自带流光文字，其文案由客户端根据 `blocks.at(-1)`（最后一个活跃事件块）实时自动推导：

1. 最新块是 `reasoning` $\rightarrow$ 显示 `statusText.thinking`，**不显示推理正文的第一行**。所以思考进行中必须再发 `RUN_STARTED` 改 `thinking`，不能指望客户端自己摘标题。本仓库的值是 `正在思考 · ${主题}`，开场默认 `正在深度思考…`。
2. 最新块是 `step` $\rightarrow$ 显示最新运行中步骤的 `stepName`。
3. 最新块是 `tool_call` $\rightarrow$ **实时显示该工具的 `title`（剥离 Markdown 符号后的纯文本）**，例如 `修改文件 src/index.ts (+12 -3)`。此阶段不要再刷 `thinking`，否则只是白写事件。
4. 最新块是 `text` $\rightarrow$ 显示该段中间说明文本（单行截断省略）。
5. 回合结束（`COT_STATUS_DONE` / `ERROR` / `TIMEOUT`）$\rightarrow$ 固定显示终态 `statusText`，不再跟随最后一个块。本仓库终态见 [7.4](#74-本仓库顶栏文案契约无-emoji)。

**重复 `RUN_STARTED` 的客户端行为（顶栏能改字的前提）**：运行块 `{type:"run", id:"run"}` 已经存在时，再推一条相同 `runId` 的 `RUN_STARTED` **不会**把该块挪到 `blocks` 末尾，也**不会**把折叠栏从「当前工具标题」切回「思考中」。它只把新的 `input.statusText` 合并进 `vm.run.statusText`。因此思考阶段用它改 `thinking` 是安全的；工具阶段折叠栏仍看最后一个 `tool_call`。漏发这一条时，思考全程只能看见开场的 `正在深度思考…`。

### 7.3 原生内置「停止（`■`）」按钮机制

在运行状态下，鼠标悬停（或聚焦）在 CoT 顶部折叠栏上时，右侧会自动浮现一个 `20×20px` 的停止图标按钮（`aria-label="stop"`）：

- **触发行为**：用户点击该按钮后，按钮立即置灰防抖，飞书客户端**自动代用户向当前聊天窗口发送一条文本消息**：
  - **单聊（P2P）**：发送纯文本 `/stop`；
  - **群聊（Group）**：自动构造富文本 `@机器人名称 /stop`（若原 CoT 位于群话题 Thread 内，自动携带相同的 `rootId`、`parentId`、`threadId` 与 `isReplyInThread: true` 发在同一话题内）。
- **网关对接要求**：后端机器人无需订阅任何特殊卡片回调，只需在普通消息入口支持解析 `/stop`（含群内 `@bot /stop`）即可天然打通原生停止按钮！

---

## 8. 工具调用（`TOOL_CALL_*`）深度定制

### 8.1 四层图标解析体系 `icon`

`TOOL_CALL_START` 的 `content.icon` 支持 **4 种图标来源**（客户端按以下优先级校验渲染）：

1. **10 个内置语义矢量图标**（首选，极简清晰）：
   - `"search"`（搜索/检索）
   - `"bash"`（命令行/终端）
   - `"read"`（读取文件）
   - `"write"`（创建/写入文件）
   - `"edit"`（编辑/修改代码）
   - `"doc"`（云文档/知识库）
   - `"calendar"`（日历/日程）
   - `"task"`（任务/计划）
   - `"vc_meeting"` / `"meeting"`（视频会议/妙记）
2. **全量飞书 Universe Design 标准图标库**：
   - 匹配正则 `/^[a-z0-9][a-z0-9_-]*_(?:outlined|filled|colorful)$/i` 的所有图标名均可直接使用！
   - 常用推荐：`"folder_outlined"`（目录浏览）、`"global_outlined"`（联网搜索/网页抓取）、`"robot_outlined"`（子代理/Subagent）、`"skill_outlined"`（技能调用）、`"delete-trash_outlined"`（删除文件）、`"image_outlined"`（读写/生成图片）、`"chat_outlined"`（向用户提问）、`"code_outlined"`（通用工具）。
3. **飞书上传图片 Key（支持 GIF 动图）**：
   - 匹配 `/^(?:[a-z]+:)?img_(?:v\d+_)?[a-z0-9][a-z0-9_-]*$/i`（如 `"img_v3_xxx"`），渲染为 `12×12px` 圆形裁切图标（`gifToStatic: false`）。
4. **HTTPS / Data URI 自定义图标**：
   - 支持 `"https://..."` 或 `"data:image/svg+xml;..."`。
5. **未传 `icon` 时的自动推断兜底**：
   - 客户端会拼接 `title + name + id` 转小写匹配关键词：含 `search`/`web` $\rightarrow$ `search`；`read` $\rightarrow$ `read`；`write` $\rightarrow$ `write`；`edit` $\rightarrow$ `edit`；`run`/`exec`/`bash`/`shell` $\rightarrow$ `bash`。

### 8.2 工具标题渲染与原地刷新 `title`

- **标题优先级**：
  1. 若传了非空 `title`，直接渲染 `title`；
  2. 若未传 `title`，客户端回退拼接 `${toolCallName} (${argsText})`（会把整段 JSON 参数拼在括号里，非常冗长），因此**务必始终显式传入精炼的 `title`**。
- **单行内联 Markdown 渲染**：
  - 工具标题开启了 `renderMarkdown: true`，强制单行不换行（超出宽度自动省略号截断，且鼠标悬停自动弹出最大高度 `260px` 的完整标题 Tooltip）。
  - 推荐格式：`` `${中文动作标签} \`${核心目标路径或命令}\` ${统计后缀}` ``，例如：
    - ``修改文件 `src/channels/feishu/cot.ts` (+42 -8)``
    - ``命令行 · 运行单元测试 `npm test` ``
- **原地更新标题技巧**：
  - 工具开始时发一次 `TOOL_CALL_START`（如 ``读取文件 `src/index.ts` ``）；
  - 工具结束拿到行数或状态后，**用同一个 `toolCallId` 再发一次 `TOOL_CALL_START`**（如 ``读取文件 `src/index.ts` · 读取 180 行`` 或追加 `· 失败`），客户端会平滑原地更新该行标题而不会新增第二行！

### 8.3 展开结果三类富组件与复合数组 `TOOL_CALL_RESULT`

当某条工具收到非空的 `TOOL_CALL_RESULT` 后，该工具行自动变为**可点击折叠抽屉**（悬停显示右侧小箭头，点击旋转 90° 展开结果面板）。

`TOOL_CALL_RESULT` 的 `content.content` 字段支持 **3 种结构化组件对象**，且支持传入**由多种组件组成的数组 `[block1, block2, ...]`**：

#### （1）语法高亮代码块（`type: "code"` 与全端高亮推荐写法）
适用于**终端命令输出、文件源码读取、代码修改 Diff、结构化 JSON 返回**。桌面端 `type: "code"` 内置 Prism 语法高亮、顶部语言栏与复制按钮：

```json
{
  "messageId": "result-tc1",
  "toolCallId": "tc1",
  "role": "tool",
  "content": {
    "type": "code",
    "language": "diff",
    "code": "--- a/src/config.ts\n+++ b/src/config.ts\n-export const legacy = true;\n+export const nativeCot = true;"
  }
}
```

> **移动端（iOS / Android）语法高亮关键避坑**：
> 飞书移动端 CoT 原生组件的 `type: "code"` 分支目前仅渲染纯单色等宽文本（无语法着色）；而 `type: "text"` 走飞书全端通用的 RichText Markdown（`mdbox`）引擎，在**移动端与桌面端均具备完整的语法高亮、语言头栏与一键复制**！因此生产环境强烈建议统一采用碰撞安全围栏包裹的 `{ "type": "text", "text": "```typescript\n...\n```" }`（若源码内部已含 ```` ``` ````，外层自动升级为 4 个或更多反引号 ````` ```` `````）。

- 常用 `language`：`diff`（红删绿增高亮）、`bash`（终端输出）、`typescript`、`tsx`、`javascript`、`python`、`go`、`rust`、`java`、`sql`、`json`、`yaml`、`markdown`、`markup`、`css`、`plaintext`。

#### （2）可点击胶囊芯片列表（`type: "list"`）
适用于 **`glob` / `list_dir` 文件列表、联网搜索网页引用、飞书云文档引用**。客户端使用 `ResizeObserver` 精确测量行高，**默认最多展示 4 行胶囊**，超出自动渲染 `+N` 展开胶囊，展开后末尾附带收起图标按钮；传入合法 `link` 时胶囊变为可点击跳转按钮：

```json
{
  "messageId": "result-tc2",
  "toolCallId": "tc2",
  "role": "tool",
  "content": {
    "type": "list",
    "items": [
      { "text": "…/bridge/reply/cot.ts", "icon": "doc" },
      { "text": "…/cards/process/", "icon": "folder_outlined" },
      { "text": "AG-UI Event Spec", "icon": "global_outlined", "link": "https://docs.ag-ui.com/concepts/events" }
    ]
  }
}
```

- 每个 `item` 支持字段：`text`（或 `label`/`content`，必填）、`icon`（可选，同 8.1 四层图标）、`imageKey`（可选，`img_v3_xxx`）、`iconUrl`（可选）、`link`（可选，点击调用 `window.open` 打开链接或飞书 AppLink）。

#### （3）Markdown 富文本块（`type: "text"`）
适用于**子代理（Subagent）推理报告、知识库检索段落、网页正文摘要**：

```json
{
  "messageId": "result-tc3",
  "toolCallId": "tc3",
  "role": "tool",
  "content": {
    "type": "text",
    "text": "#### 子任务排查结论\n- 已定位 `tool-normalizer.ts` 中的流合并逻辑\n- 建议同时保留 `stdout` 与 `stderr`"
  }
}
```

#### （4）多组件数组组合（例如「链接胶囊墙 + 摘要 Markdown」）

```json
{
  "messageId": "result-tc4",
  "toolCallId": "tc4",
  "role": "tool",
  "content": [
    {
      "type": "list",
      "items": [
        { "text": "飞书开放平台文档", "icon": "doc", "link": "https://open.feishu.cn" }
      ]
    },
    {
      "type": "text",
      "text": "共检索到 **3 篇**相关技术规范，核心字段如下……"
    }
  ]
}
```

> **运行中实时展开预览技巧**：
> 因为 `TOOL_CALL_RESULT` 对同一 `toolCallId` 是覆盖更新，可以在工具**刚开始运行（`toolStarted`）**时先推一条预览 `TOOL_CALL_RESULT`（例如 `$ npm test\n# 正在执行…` 或子代理的 `> 子任务指令`），让用户在长命令执行期间点开工具就能看到完整命令或子任务提示词；等命令跑完后再推正式 `TOOL_CALL_RESULT` 原地覆盖。

---

## 9. 三层嵌套折叠架构与超 4KB 输出分卷方案

### 9.1 本仓库的折叠层级：原生推理块在外，工具组在内

`REASONING_MESSAGE_*` 在客户端没有自己的折叠抽屉，长思考会平铺。早期曾把每段思考伪装成 `explanation-ai_outlined` 的 `TOOL_CALL`，用来换一个可折叠标题。**当前实现已经放弃这套伪装**，原因有两条：

1. 折叠顶栏在推理阶段读的是 `statusText.thinking`，不是推理块正文。伪装成工具并不能驱动顶栏，反而要靠第 7.4 节的 `RUN_STARTED` 主题刷新。
2. 思考行如果也是 `tool_call`，会插进「已调用 N 次工具」连续组里，把真实工具调用的自动收拢打散。

现在的结构：

```
[第 1 层] 外层折叠栏
          思考中：statusText.thinking = 正在思考 · 主题
          调工具：最后一个 tool_call 的 title
          写正文：正在整理回复…
          结束后：第 7.4 节的终态句（无 Emoji）
 ├── [推理块] REASONING_MESSAGE_START/CONTENT/END
 │            同一 messageId 的 delta 用 += 拼成全文，按 3,620 字节日切帧，不截断
 │            超过 420 字且出现新标题时拆成下一段，thoughtCount + 1
 └── [第 2 层] 紧跟在推理块后面的连续 tool_call 自动收成「已调用 N 次工具」
      ├── 任务清单（固定 toolCallId = todo-plan，不计入 toolCount）
      ├── 查找文件 `docs/**/*`
      ├── 读取文件 `images.ts`
      ├── 子任务 · … `explore`（icon: robot_outlined，报告在 TOOL_CALL_RESULT 里）
      ├── 命令行 `npm test` · 1/N
      └── ↳ 命令行输出 (2/N)
```

工具一开始就发齐 `TOOL_CALL_START` →（有参数时）`TOOL_CALL_ARGS` → `TOOL_CALL_END`，并立刻带一条预览用的 `TOOL_CALL_RESULT`，长命令不用等结束才能点开。`todo_write` 不走普通工具行，收成同一条 `todo-plan`：标题 `任务进度 (已完成/总数) · 当前项`，结果是 `type: "list"` 胶囊。图标用 `succeed_colorful` / `ellipse_outlined` / `ongoing_colorful`，运行中若已上传 spinner 且事件数还低于水位 55%，图标换成 spinner 的 `img_key`。

子代理仍然是 `icon: "robot_outlined"` 的工具行，报告放在 `TOOL_CALL_RESULT` 的 Markdown 里。这样外层思维链、工具组、子代理抽屉三层还在，只是思考本身不再伪装成工具。

### 9.2 突破单工具 `4,096` 字节上限的「多分卷抽屉」方案

- **对于推理（`REASONING_MESSAGE_CONTENT`）与中间文本**：客户端采用 `+=` 拼接。本仓库按 **`3,620` UTF-8 字节**（`SAFE_TOOL_VOLUME_BODY_BYTES`）切 `delta`，同一个 `messageId` 拼回全文，不截断。整条事件还有一道 `4,096` 字节的 `boundedEventContent` 门禁，信封安全线是 `4,020`。
- **对于工具输出（`TOOL_CALL_RESULT`）**：客户端覆盖赋值，不能靠同一个 `toolCallId` 拼接。正文预算：
  - 普通工具结果 `3,620` 字节；
  - 带语言围栏的代码卷 `3,560` 字节（`SAFE_CODE_VOLUME_BODY_BYTES`，围栏和语言名要占信封）；
  - 参数 JSON（`TOOL_CALL_ARGS`）`3,500` 字节。长回合（`turnTier === 2`）不再流式带参数，也不再推运行中预览。
- **分卷上限按工具种类，不是一律 12 卷**：
  - 终端 / 子代理：`12` 卷；
  - diff：`10` 卷；
  - 读文件、搜索、其他：`8` 卷。
- **续卷**：第 1 卷仍用原 `toolCallId`，标题加 `· 1/N`；第 2..N 卷用 `${id}-part-${k}`，标题 `↳ … (k/N)`。续卷紧挨原工具，所以落在同一个「已调用 N 次工具」组里。`toolCount` 只计真实工具，不计续卷，也不计 `todo-plan`。
- **超过卷数上限**：保留前 `ceil(N/2)` 卷和后一半卷，中间插入 `… [中间省略约 K KB 输出，已保留首尾上下文] …`。只允许 1 卷时，在同一卷里按大约 56% / 44% 切首尾。本地读文件兜底最多再读 `96 KB`。

---

## 10. Markdown 与代码块渲染规范

飞书客户端 CoT 内部使用 `flow-markdown-body`（Samantha AI 主题样式）渲染所有 `reasoning`、`text`、工具 `title` 与 `TOOL_CALL_RESULT(type="text")`：

### 10.1 原生支持的语法清单
- **标题**：`# H1` ~ `###### H6`
- **行内强调**：`**粗体**`、`*斜体*`、`~~删除线~~`、`` `行内代码` ``
- **飞书特色下划线**：客户端内置 `single_tilde_underline` AST 插件，支持 `~单波浪下划线~` 以及 HTML `<u>下划线</u>`
- **代码块**：` ```lang ... ``` `（调用与 `TOOL_CALL_RESULT(code)` 相同的懒加载 Prism 高亮器 + 语言顶栏 + 复制按钮）
- **列表与引用**：有序列表 `1.`、无序列表 `- / *`（自动生成 1~3 级嵌套样式类）、`> 引用块`
- **GFM 表格**：支持对齐语法 `:---:`，外层自动包裹横向滚动容器与左右溢出渐变阴影（`mdbox-table-scroll-container`）
- **链接与提及**：`[文本](https://...)`、`<at user_id="ou_xxx">姓名</at>`、`<at user_id="all"></at>`
- **图片**：`![alt](https://...)` 或 `![alt](data:image/...)`（在升级版 UI 中直接渲染内联图片，点击拉起飞书原生大图查看器）

### 10.2 严禁混入的卡片私有标签（避坑）
CoT 的 Markdown 组件 `enabledHtmlTags` **仅放行 `["at", "u"]`**！以下在飞书 Card 2.0 中常用的私有标签在 CoT 内**全部无效且会被原样当成纯文本字符印出**：
- ❌ `<font color='grey'>...</font>`
- ❌ `<lark-tag>` / `<text_tag>`
- ❌ `<number_tag>`
- ❌ `<person id='...'>`
- ❌ `<details><summary>...</summary></details>`
- ❌ 终端 ANSI 颜色转义序列（如 `\x1b[32m`）

接入时必须在写入 CoT 前统一清洗剥离上述卡片标签与 ANSI 转义码。

### 10.3 客户端内置防闪烁机制
客户端函数 `tc(content)` 在流式渲染时会自动检测末尾是否处于**未闭合的三反引号/波浪号代码围栏（`` ``` `` / `~~~`）**或**正在生成的 Markdown 表格分隔行**中，自动抑制未闭合态下的末尾流光抖动。

---

## 11. 与飞书交互卡片（CardKit）的关系及推荐架构

### 11.1 CoT 能否嵌入到飞书卡片内部？
**不能**。`message_cot` 是与 `interactive`（卡片消息）平级的顶层消息形态（由 `Message.cotContent` 承载并走独立 `COT` 消息分类器渲染），CardKit 2.0 JSON Schema 中没有任何组件可以引用 `cot_id`。

### 11.2 最佳实践：「原生 CoT 思维链 + 纯粹正文卡」双消息协同架构

将“思考与工具执行轨迹”和“最终交付正文及交互控件”彻底解耦，各司其职：

1. **回合启动（`turn/start`）**：
   - 立即调用 `POST /open-apis/im/v1/message_cot`（`enable_badge: false, update_feed_rank: false`）并发射 `RUN_STARTED`。
   - **此时暂不创建正文卡片**，避免屏幕下方挂着一张空白占位卡；用户看到的只有一条干净灵动的原生思考流（自带右侧 `■` 停止按钮）。
2. **思考与工具执行期**：
   - 所有引擎的 `reasoning-delta` 走 `REASONING_MESSAGE_*`（过渡说明也走推理块，不再走 `TEXT_MESSAGE_*`）。`TodoWrite` 收成固定的 `todo-plan` 工具行，不发 `STEP_*`。其余工具调用、终端、Diff、子代理结果走 `TOOL_CALL_*`。插话、重试、上下文压缩和容量保护走 `ACTIVITY_SNAPSHOT`。
3. **HITL 人工介入或长正文流式输出期**：
   - 一旦触发高危命令审批、结构化提问表单（`AskQuestion`），或模型已完成所有工具调用并开始流式输出较长的最终正文，立即在下方打开**纯净版流式正文卡片**（卡片内彻底去掉一切新旧折叠过程面板，只展示纯正文、代码改动文件摘要框、产物文件发送按钮与 HITL 交互表单）。
4. **回合收尾（`turn/end`）**：
   - **有思考或工具调用**：按第 7.4 节推入 `RUN_FINISHED` 或 `RUN_ERROR`，再 `complete`。下方正文卡仍然保留自己的顶栏（引擎标签、工作区、会话标题）和结果行（`任务已完成` / `已停止生成` / 错误原文）。CoT 顶栏讲的是思考与工具统计，卡片顶栏讲的是这轮回复属于哪个引擎和哪个仓库，两行不互相替代。
   - **零思考且零工具的简单直答**（如用户问“你好”），以及空占位被标记为 `continued`：**必须先推入 `RUN_FINISHED` 并调用 `completeMessageCot(reason=done)` 将 `cot_status` 封口为 `DONE`，然后再调用 `DELETE /open-apis/im/v1/messages/:cot_message_id` 撤回空 CoT**（若不先 `complete` 就直接 `DELETE`，飞书桌面端实时 CoT 组件会继续驻留在 `COT_STATUS_RUNNING` 状态并卡死在最后一条 `RUN_STARTED` 文案上）；同时 `noteAnswering()` 对空占位 CoT 不刷 `正在整理回复…`，且收尾仍统一触发 `onCompleted` 记录 `cot.completed` 日志。
   - **异常容错降级**：若 `createMessageCot` 失败，`broken` 置位并清空待发队列，回复改走单张流式卡片。

---

## 12. 生产级接入参考实现要点

在本仓库中，完整的生产级实现位于：
- OpenAPI 封装：`src/channels/feishu/client/open-api/messages.ts`（`createMessageCot` / `writeMessageCot` / `completeMessageCot`）
- 原生 CoT 驱动器：`src/channels/feishu/bridge/reply/cot.ts`（`FeishuLiveCot`）
- 流式生命周期协同：`src/channels/feishu/bridge/reply/index.ts`、`frames.ts`、`finalize.ts`
- 自动化回归测试：`scripts/cot.mjs`

接入其他项目时请务必遵守以下 **6 条工程检查清单**：

1. **精确 UTF-8 + JSON 转义字节切分**：切分 `delta` 与工具 `code`/`text` 时，逐码点累加 JSON 转义后的 UTF-8 字节数（汉字 `3B`、`\"`/`\n` `2B`、Emoji `4B`），单事件序列化后用 `Buffer.byteLength(json, 'utf8') <= 4096` 做最终门禁兜底。
2. **严格单调递增毫秒 `timestamp`**：维护进程内单调时钟 `lastTs = Math.max(Date.now(), lastTs + 1)`，保证同一批次事件顺序稳定并命中客户端增量 ViewModel 缓存。
3. **150ms 微批，相邻两次 `PUT` 至少隔 260ms，单批最多 50 条**。默认 `flushMs = 150`。上一次写入完成后，下一次至少再等 `max(260, effectiveFlushMs)`，否则会撞上 `AppendCOTEvents: request is processing`。回合变长后自动放慢：满 3 分钟或已发 ≥ 360 条时 flush ≥ `320ms`；满 15 分钟、已发 ≥ 900 条或接近容量水位时 flush ≥ `550ms`，并关掉顶栏主题刷新、参数流和运行中预览。
4. **单轮水位**：`4,800` 条事件或 `16 MB`，先到先停。`75%` 处开始丢中间事件，并只发一次 `ACTIVITY_SNAPSHOT`（`activityType: "思维链体积保护"`）。终态预留 `32` 条事件和 `64 KB`，保证 `REASONING_MESSAGE_END` 与 `RUN_FINISHED` 还能写进去。
5. **级联撤回与热重载持久化**：将 `cotId` 与 `cotMessageId` 一并纳入运行态快照（如 `live-cards.json`）及消息撤回账本，保证进程热重启不断流、用户撤回提问时同步撤回对应 CoT 消息。
6. **改文案先改第 7.4 节和第 13 节，再改测试。** 终态必须还能匹配 `次工具调用` 与 `已停止生成`。顶栏不要加回 Emoji，也不要写 `<text_tag>` / `<font>`，那些只在正文卡片里有效，写进 CoT 会原样印出来。

---

## 13. 本仓库实现记录

飞书没有公开教程，这份记录就是以后对照的底稿。只记已经落在 `FeishuLiveCot` 里的行为；客户端协议本身仍以第 2–10 节为准。

### 2026-11-23

- **收紧正文与思维链的分流规则。** 11-15 的规则让两三句的过程话术也留在正文里，判据是「两句以上」或「冒号后还有内容」。一轮 9 分钟的 Claude 回合因此在正文顶部堆了 6 段过程话术，比如「!50 is merged. Starting the change…」「I kept the file minimal: … Updating the tests next.」，真正的回复排在后面。现在只有以下几种留在正文：多行、带 Markdown 结构或代码围栏的文本；单段达到 320 显示列（约 160 个汉字或 320 个英文字符）的文本；含明确结论词的文本，包括「结论」「已修复」「问题在于」「root cause」等。「所以」「说明」「注意」「下一步」「done」「fixed」这类词在过程话术里同样常见，所以不再算作结论词。代价是：一两句的简短中途结论不带结论词时，会进入思维链，不显示在正文。
- 依据：ACP 协议里，过程话术和回复都走 `agent_message_chunk`，协议本身分不出两者，只能靠文本形状判断。回合最后一步的回答不经过这个判据，始终显示在正文。

### 2026-11-15

- **正文与思维链的分流规则重写。** 中途回复（结论、多句解释、多行/带结构/代码围栏的文本，`shared/prose.ts` 的 `isIntermediateReplyProse` 是唯一判据）保留在正文卡片上，不再在工具调用前被 `demoteAnswerToThought` 折叠进 CoT；只有单句过渡叙述（「我先查看一下配置文件…」）仍降级为思维链里的 note。判据同时用于各引擎的 `preservedSegments`，保证落盘的 `assistant/message` 与卡片一致。
- 依据：`claude-agent-acp` 与 `codex-acp` 都把中途助手文本映射为 `agent_message_chunk`（正文），只有 thinking 走 `agent_thought_chunk`。此前全量降级让正文丢失，而 CoT 到 75% 水位后中间 note 又会被丢，形成「正文和 CoT 都看不到」的双失。
- `toolFinished` 在最后一个工具结束且正文已有未展示段落时立即 `ensureAnswerCardOpen`，中途回复不再等下一个 text delta 才可见。

### 2026-11-13

- 顶栏去掉 Emoji。开场、思考中、整理回复、完成、停止、超时、失败、接续的完整句子见第 7.4 节。
- 思考不再伪装成工具行。推理走 `REASONING_MESSAGE_*`，工具才进「已调用 N 次工具」。折叠栏上的主题靠重复 `RUN_STARTED` 合并 `statusText.thinking`，节流 `1_200ms`，长回合停止刷新。
- 终态把「思考段数」「N 次工具调用」「变更 K 个文件」「耗时」用 ` · ` 拼在一起。0 段思考且有工具时必须保留整句 `已完成 N 次工具调用`。
- 容量改成：单轮 `4,800` 事件 / `16 MB`，水位 `75%`，终态预留 `32` 事件 / `64 KB`；推理与工具正文按 `3,620` 字节切，代码卷 `3,560`，参数 `3,500`。分卷上限：终端与子代理 12、diff 10、读文件和搜索 8。
- 发送节奏：默认 `150ms` 合并，两次 `PUT` 至少隔 `260ms`；3 分钟或 360 条后 ≥ `320ms`；15 分钟或 900 条后 ≥ `550ms`。
- 停止与人工确认联动：`noteStopping()` 不再往列表塞未闭合的假工具 `cot-stopping`，改为立即发 `RUN_STARTED` 把 `running`/`thinking` 改成 `正在停止…`，不污染工具组计数。`noteHitlRound()` 在等待期间把顶栏切为 `等待你的确认 · …`，确认后补发 `TOOL_CALL_RESULT` 闭合节点并恢复运行态文案。
- 防丢包与脏 ID 保护：`startDrainLoop` 遇 `AppendCOTEvents: request is processing` 等瞬态错误退出重试时，把刚 `splice` 出的批次放回 `pendingEvents` 队首，防止整批 50 条事件丢失；模型产出的 `toolCallId` 统一把换行与控制字符归一化为 `_`。
- 空占位 CoT 先封口再撤回：0 思考且 0 工具的直答回合（如 Adaptive Thinking 跳过思考），`noteAnswering()` 不向空占位推 `正在整理回复…`，`finish()` 先写入 `RUN_FINISHED` 并 `completeMessageCot(done)` 把客户端 `cot_status` 置为 `DONE`，随后再调 `deleteMessage` 撤回并补齐 `cot.completed` 审计日志，彻底消除桌面端残留空白「正在整理回复…」气泡的问题。
