# Feishu (Lark) CardKit Streaming Card + HITL Card — Implementation Spec

Reverse-engineered read-only from `agent-runtime-be` @ `packages/channels/src/feishu/`.
Every identifier, REST path, constant and JSON fragment below was read from the source; nothing is invented.
Where the source is ambiguous or self-contradictory it is called out explicitly.

Primary source files (all under `packages/channels/src/feishu/`):

| Area | Files |
|---|---|
| Stream runtime | `stream/card-stream.ts`, `card-stream-base.ts`, `card-stream-interaction.ts`, `card-authorization.ts`, `answer-body-controller.ts`, `progress-bar-controller.ts`, `process-panel-controller.ts`, `final-segments-appender.ts`, `card-throttler.ts`, `wait-escalation.ts`, `card-errors.ts`, `retry.ts` |
| Card builders | `cards/streaming/{streaming-card,progress,process-panel,sources,hmi-buttons,feedback,related-questions,media,direct-card-extras}.ts`, `cards/hitl/{approval,question,authorize,personal-auth}.ts`, `cards/common.ts`, `cards/model-text.ts`, `cards/theme/{tokens,primitives,shell,format}.ts`, `cards/index.ts` |
| Codec | `codec/render.ts`, `codec/markdown.ts`, `codec/post-md.ts`, `codec/inline-card-elements.ts` |
| Transport | `adapter/card-rest-client.ts`, `adapter/feishu-adapter-outbound.ts` (selected) |
| Inbound | `events/events.ts`, `adapter/feishu-actions.ts` (decode side only) |
| Docs | `docs/FEISHU-DIALECT.md`, `docs/PROCESS-PANEL-CONTRACT.md` |

---

## 1. Streaming card lifecycle

### 1.1 Who drives it

`FeishuAdapterOutboundBase.send(message: OutboundMessage)` (in `adapter/feishu-adapter-outbound.ts`) is the frame dispatcher. Frames for one reply are keyed by `message.replyKey` and stored in `this.cardStreams: Map<string, FeishuCardStream>` (`ensureStream`, outbound.ts:2440).

Gate at the top of `send`:

```ts
const streamingCardEnabled =
  (this.options.streamingCard ?? true)
  && (message.delivery?.effectiveStreaming ?? true)
  && !ephemeralRecipientId;         // outbound.ts:464
```

Non-card exits that still touch the stream: `message.command` (slash cards, separate path), `message.appendChips`, `message.discardCard`, `message.closeCard`, `message.reattach`, `message.interactionFailed`, `message.questionAnswered`, `message.approvalAnswered`.

### 1.2 Exact call sequence

**① Placeholder frame** (`message.placeholder`, outbound.ts:1101)

```
ensureStream(key, receiveId, replyTo, replyInThread, senderMentionId, allowAtAll)
  → new FeishuCardStream({ transport: this.rest, receiveId, replyKey, replyInThread,
                           progressSpinnerImageKey, throttleMs: options.cardThrottleMs,
                           allowAtAll, fallbackSend, onAuthorizeRendered, logger,
                           resolveOutboundMentions })
setQuotedPrompt(message.quotedPrompt)   // must precede begin()
setActionOwner(owner)
setRunId(message.runId, owner)          // → ProgressBarController.setRunId
setTraceId(message.traceId)
stream.setStatus(message.text)  ||  stream.begin()
```

**② `begin()` → `startCard()`** (`card-stream-base.ts:348`, `:660`)

```ts
begin(status?)  // guards: !finalized && !degraded && !startAttempted
  progressBar.primeForCardStart(status)
  startAttempted = true
  enqueue(() => startCard(status ?? DEFAULT_STATUS))   // DEFAULT_STATUS = '正在思考…'

startCard(placeholder):
  cardId = await withRetry(() => transport.createCard(
              buildStreamingCardJson(placeholder, options.progressSpinnerImageKey, quotedPrompt)))
  messageId = await withRetry(() => transport.sendCardMessage(receiveId, cardId, replyKey, replyInThread))
  this.cardId = cardId; this.cardMessageId = messageId
  // catch → degraded = true + recordObservedEventInTrace(traceId,'channel.delivery.degraded',
  //         { appId, deliveryKind:'interactive', phase:'card_create', errorType })
```

`withRetry` default delays = `RETRY_DELAYS_MS = [300, 800]` → max 3 attempts (`retry.ts`).

**③ Streaming content frames**

| Frame | Handler | Card write |
|---|---|---|
| `message.streaming && !final` | `stream.update(message.text)` | `PUT …/elements/answer/content` via `updateElementContent` |
| `message.thinking` | `stream.thinking(text, thinkingTurns)` | `PUT …/elements/process_thinking/content` (typewriter) or `PATCH …/elements/process_thinking` |
| `message.process` | `todos / toolStart / toolDone / skills / degradedNote / interaction` | patch `process_detail`, `process` header, or typewriter `process_thinking` |
| `message.personIds` | `addPersonMentionIds` / `addBotMentionIds` | none (in-memory allowlist) |
| `message.modelFallback && !final` | `degradedNote(live)` + `setStatus(live)` | patch `process_detail` + `progress_status` |
| `message.stopping` | `stream.markStopping()` | patch `progress_status` + delete `stop` |

**④ Final frame** (`outbound.ts:1127-1228`)

```ts
const stream = key ? this.cardStreams.get(key) : undefined;
const isError  = message.isError ?? false;
const finalText = await this.embedWhitelistedKnowledgeImages(message);
const feedback: FeedbackContext = message.runId && !message.isStopped ? {...} : undefined;
await stream.finalize(cardText, isError, message.relatedQuestions, routing, feedback,
                      message.isStopped, imagesForCard, chartsForCard, sourcesForCard,
                      message.isIncomplete ?? false, hmiButtonElements, hostNotice);
this.rememberFinalizedKey(key);           // subsequent card-creating frames are ignored
if (handoff) await this.sendBotHandoffPost({...});
if (isError || message.relatedQuestions?.length) this.cardStreams.delete(key);
```

**⑤ `FeishuCardStream.finalize(...)`** (`card-stream.ts:118`) — exact order inside the single enqueued task:

1. `finalized = true`; `contentStarted = true`; `progressBar.clearTimers()`; `answerBody.clearPending()`; `panel.clearTimers()`.
2. `await flushCardOps()` — drain the mailbox **before** the final write (so the pending `progress` delete cannot precede its own status patch).
3. `finalText = finalDisplayText(answerBody.getResumePrefix() + text, isError, isStopped)`.
   `finalDisplayText`: if `text.trim()` empty → `isStopped ? '已停止生成' : isError ? '运行出错，请重试。' : '本次没有生成内容。'`.
4. **If `!this.cardId`** (degraded / never created): append `finalStatusNotice`, append `'\n\n⚠️ 连接中断，以上内容可能不完整'` when `isIncomplete`, prepend trace via `appendPlainTraceId` when error/stopped, then `options.fallbackSend(...)`; return.
5. `panel.settleOpenTodosForFinal()` (only when `!isError && !isStopped && !isIncomplete`).
6. `await panel.flushReasoningFinal()`; `await panel.flushDetailFinal()`; `await panel.collapse(cardId)`.
7. `await flushCardOps()` again (the three flushes register mailbox ops **after** the outer task was enqueued).
8. `await answerBody.insertAnswerElement(cardId)` — `POST …/elements` `{type:'insert_before', target_element_id:'progress', elements:[{tag:'markdown',content:'',element_id:'answer'}]}`.
9. `await answerBody.writeFinalAnswer(cardId, finalText)` — same rendering options as the stream (`streamingAnswerOptions()`), so the final text is a prefix extension of the last streamed frame. Uses `updateElementContent`; falls back to `patchElement` if `isStreamingWriteBroken()` or on `300309/200850`.
10. `finalWrittenAt = Date.now()`; `unrenderedChars = max(0, maskInlineCardFences(finalText).length - maskInlineCardFences(stableText).length)`.
11. `await finalSegments.appendFinalSegments(cardId, skipExtras, isError, isStopped, images, charts, sources, relatedQuestions, routing, feedback, pendingAuthorize, isIncomplete, hmiButtonElements)` in this fixed order:
    `incompleteNotice → hmi_buttons → charts → images → sources → authorize → relatedQuestions → (isStopped ? stoppedBar : feedbackBar/errorBar)`.
12. `await clearProgress(cardId)` — `deleteElement(cardId,'progress',seq)`; on failure `patchElement(cardId,'progress',clearProgressPatch(),seq)`; on double failure leaves `progressCleared=false`.
13. `await settleTypewriterBeforeClose(finalWrittenAt, unrenderedChars)`.
14. `await closeStreaming(cardId, finalText, isError)`.
15. Inline-component rewrite: `parseInlineCardSegments(finalText)`; if `hasInlineCardElements(...)` → `answerBody.applyInlineSegments(cardId, segments, sources)`, else `answerBody.rewriteInlineComponents(cardId, finalText, sources)`.
16. If still `!progressCleared` → retry `clearProgress(cardId)` once more.
17. `catch` → warn `'cardkit finalize failed after card was created; kept existing card content'`, then best-effort `clearProgress` + `closeStreaming` only (never `fallbackSend`, that would duplicate the answer).
18. Outer: `await this.chain`, then compute `findUnmatchedAtMentions(finalizedText, allowlist, allowAtAll)` and log `'feishu card finalize summary'` `{cardId,isError,isStopped,isIncomplete,unmatchedAtTokens,msCardLifetime,msToFirstContent,enqueuedTaskCount,maxQueueDepth,mergedCardOpCount}`.

**`closeStreaming`** (`card-stream.ts:283`) — must keep `update_multi:true`:

```ts
transport.updateCardSettings(cardId, JSON.stringify({
  config: {
    update_multi: true,
    streaming_mode: false,
    summary: { content: isError ? '⚠️ 出错了' : (cardSummary(maskInlineCardFences(text)) || '[样式内容]') },
  },
}), nextSeq())
```

`cardSummary` (`card-stream.ts:42`): `![…](…)` → `[图片]`; `[text](url)` → `text`; strip `[#*`_~>|-]+`; collapse `\s+`→`' '`; truncate to 100 chars + `…`.

**`settleTypewriterBeforeClose`**: `TYPEWRITER_MS_PER_CHAR = 18`, `SETTLE_CAP_MS = 1500`;
`needed = min(unrenderedChars*18, 1500)`; `wait = needed - (Date.now()-finalWrittenAt)`; `await setTimeout(wait)` only if `throttleMs !== 0 && unrenderedChars > 0 && wait > 0`.

### 1.3 REST paths / SDK methods (all from `adapter/card-rest-client.ts`)

`CardRestClient` implements `FeishuCardTransport` and calls `LarkChannel['rawClient'].request({method,url,data})`
or the SDK sugar `rawClient.im.message.reply(...)` / `rawClient.im.message.create(...)`.

| Transport method | HTTP | Path | Body |
|---|---|---|---|
| `createCard(cardJson)` | POST | `/open-apis/cardkit/v1/cards` | `{ type:'card_json', data:cardJson }` → `data.card_id` |
| `sendCardMessage(receiveId,cardId,replyKey,replyInThread=true)` | POST (SDK) | `im.message.reply` → `/open-apis/im/v1/messages/:message_id/reply` | `{ msg_type:'interactive', content: JSON.stringify({type:'card',data:{card_id}}), reply_in_thread }` |
| same, no `replyKey` | POST (SDK) | `im.message.create` → `/open-apis/im/v1/messages` | `params:{receive_id_type:'chat_id'}`, `data:{receive_id, msg_type:'interactive', content}` |
| `updateElementContent(cardId,elementId,content,sequence)` | PUT | `/open-apis/cardkit/v1/cards/{cardId}/elements/{elementId}/content` | `{ content, sequence }` |
| `deleteElement(cardId,elementId,sequence)` | DELETE | `/open-apis/cardkit/v1/cards/{cardId}/elements/{elementId}` | `{ sequence }` |
| `updateCardSettings(cardId,settingsJson,sequence)` | PATCH | `/open-apis/cardkit/v1/cards/{cardId}/settings` | `{ settings: settingsJson, sequence }` |
| `insertElements(cardId,type,targetElementId,elementsJson,sequence)` | POST | `/open-apis/cardkit/v1/cards/{cardId}/elements` | `{ type, elements: elementsJson, sequence, target_element_id? }` |
| `patchElement(cardId,elementId,partialElementJson,sequence)` | PATCH | `/open-apis/cardkit/v1/cards/{cardId}/elements/{elementId}` | `{ partial_element: partialElementJson, sequence }` |
| `batchUpdate(cardId,actions,sequence)` | POST | `/open-apis/cardkit/v1/cards/{cardId}/batch_update` | `{ actions: JSON.stringify(actions), sequence }` |
| `updateInteractiveCard(token,cardJson)` | POST | `/open-apis/interactive/v1/card/update` | `{ token, card: JSON.parse(cardJson) }` |
| `fetchInteractiveCardContent(messageId)` | GET | `/open-apis/im/v1/messages/{messageId}` | — (requires `msg_type==='interactive'`, `body.content` parseable with `body.elements` array) |
| `deleteMessage(messageId)` | DELETE | `/open-apis/im/v1/messages/{messageId}` | — |
| `sendEphemeralCard(chatId,recipientId,cardJson)` | POST | `/open-apis/ephemeral/v1/send` | `{ chat_id, open_id \| user_id, msg_type:'interactive', card }` |
| `deleteEphemeralCard(messageId)` | POST | `/open-apis/ephemeral/v1/delete` | `{ message_id }` |
| `patchMessageCard(messageId,cardJson)` | PATCH | `/open-apis/im/v1/messages/{messageId}` | `{ content: cardJson }` (needs `config.update_multi:true`) |
| `sendDirectCard(recipientId,cardJson)` | POST (SDK) | `im.message.create` | `receive_id_type = ou_* ? 'open_id' : 'user_id'` |

`batchUpdate` action shapes (produced by `FeishuCardStreamBase.toBatchAction`, card-stream-base.ts:786):

```json
{ "action":"partial_update_element", "params":{ "element_id":"…", "partial_element": {…} } }
{ "action":"delete_elements",        "params":{ "element_ids":["…"] } }
{ "action":"add_elements",           "params":{ "type":"insert_before|insert_after|append",
                                                "elements":[…], "target_element_id":"…" } }
{ "action":"partial_update_setting", "params":{ "settings": {…} } }
```

Success test `assertOk`: `resp.code` **must** be a number and `=== 0`; `code===200570` additionally logs `'feishu.card.reject'`. Missing/non-numeric `code` is a hard failure.

Retries: `createCard` / `sendCardMessage` are wrapped in `withRetry` (3 attempts, 300/800 ms).
`sendCardMessage` additionally runs `withCardIdVisibilityRetry` (`CARD_ID_VISIBILITY_RETRY_DELAYS_MS = [300,800,1500]`) but **only** for HTTP 400 + `code===230099` whose message contains `11310` / `cardid is invalid` / `card id invalid`.
`timed(op,cardId,fn)` logs `'cardkit rtt'` `{op,cardId,durationMs,failed?}` for every call.

### 1.4 Sequence-number discipline

* One counter per stream: `protected sequence = 0`; `nextSeq() { return ++this.sequence }` — first write gets **1**.
* **Every** write (create/send excluded) consumes a fresh sequence and passes it in the request. `batchUpdate` consumes exactly **one** sequence for N actions.
* All writes for a card go through a single serial chain: `enqueue(task)` appends to `this.chain` (`Promise.resolve()` initially), swallows errors so the chain never rejects, and tracks `pendingTaskCount` / `maxPendingTaskCount` / `enqueuedTaskCount`.
* Cross-instance reattach seeds `stream.sequence = seed.lastSeq` (`reattach`, card-stream.ts:96) and `RunCardStore` mappings carry `lastSeq`. `hasValidLastSeq(mapping)` rejects a missing/non-positive `lastSeq` because seeding 0 would be below the card's real sequence and CardKit would reject every subsequent write.
* Pause paths deliberately `await flushCardOps()` **inside** the task before snapshotting `this.sequence` (comments call out CardKit `300317` otherwise).
* `batchUpdate` failure falls back to individual calls, each taking its own `nextSeq()`.

### 1.5 Throttling / batching / flush triggers

`CardThrottler` (`stream/card-throttler.ts`) — leading edge + single trailing timer; `run()` returning `false` does **not** advance `lastRunAt`; interval may be a function (re-read each `schedule()`); `timer.unref?.()`.

| Surface | Controller | Interval | Trigger |
|---|---|---|---|
| answer body | `AnswerBodyController.textThrottler` | `throttleMs` (default **100 ms**, `card-stream-base.ts:212`) | every `update(text)` |
| progress status text | `ProgressBarController.statusThrottler` | `throttleMs===0 ? 0 : max(throttleMs*3, 360)` | `setStatus` |
| progress full-column rewrite | — | immediate | `setRunId` (first attach), pause/resume, `markStopping`, `revertStopping`, expiry |
| process thinking timeline | `ProcessPanelController.reasoningThrottler` | idle: `max(throttleMs*4, 800)`; content-active: `max(throttleMs*20, 2000)` | thinking delta, `tool_done` |
| process detail | `detailThrottleMs` / `contentPhaseDetailThrottleMs` | idle `max(throttleMs*3,600)`; active `max(throttleMs*12,1500)` | `markDetailDirty` |
| process header | `activeHeaderThrottleMs` | idle `max(detailThrottleMs,400)`; active `max(contentPhaseDetailThrottleMs,800)` | `markHeaderDirty` |

Derived constants in `card-stream-base.ts:218-222`:
`reasoningThrottleMs = max(throttleMs*4, 800)`, `detailThrottleMs = max(throttleMs*3, 600)`,
`contentPhaseDetailThrottleMs = max(throttleMs*12, 1500)`, `contentPhaseReasoningThrottleMs = max(throttleMs*20, 2000)`; all become `0` when `throttleMs === 0`.

Queue-depth discipline: each surface keeps `…FlushInChain`/`…Pending` boolean so at most **1 running + 1 queued** task per surface (comments cite real `maxQueueDepth` 59–160 before this).

`flushNow()` on `CardThrottler` = clear timer + fire immediately. Used at `tool_start` when not content-active, and at `pauseTiming`.

**Mailbox (`CardMailboxOp`) batching** (`card-stream-base.ts:730-825`):
`registerCardOps(ops)` pushes into `cardOpMailbox` and enqueues exactly one shared drain at the *current* chain tail (`cardOpDrainQueued` latch). `flushCardOps()`:
* `ops.length === 1` → the original single endpoint;
* `ops.length > 1` → one `batchUpdate` with one sequence, `mergedCardOpCount += ops.length`, then all `onSuccess()`;
* batch failure → warn `'cardkit batch update failed; falling back to individual ops'` and run each op individually with per-op success/error.

Only **non-typewriter** writes are registered in the mailbox: `progress`/`progress_status` patches, `stop` deletes, `process`/`process_timing`/`process_detail` patches, `answer` shell insert. Answer-body and thinking-chain **content** frames always go through `updateElementContent` (comment: "batch 的 update_element 是否继承增量打字机未经官方文档证实…探针验证前不迁移").

First-frame merge: `AnswerBodyController.runTextFlush()` calls `host.prepareAnswerSurface()` (registers collapse + timing patch) + `registerAnswerInsertOp()` (registers the `answer` shell insert) then `await host.flushPendingCardOps()` → one `batch_update` replaces 3 RTTs.

### 1.6 Abort / stop / retry / failure handling

* `streamingWriteBroken` breaker (`card-stream-base.ts:488`): `isStreamingClosedError(err)` = CardKit code **300309** (`streaming mode is closed`) or **200850** (stream timeout) → set flag once, warn `'cardkit streaming writes broken; stream retries stopped'`, return `true`; once set, *any* write error returns `true` (idempotent). Effect: answer/thinking streaming frames stop scheduling; `writeFinalAnswer` and `writeProcessSurface` switch to `patchElement`.
* `isElementMissingError(err)` = code **300315** → `insert_before progress` anchor permanently gone → fall back to `append` for the `answer` shell; registered-insert path re-registers an `append` op instead of retrying the dead anchor.
* `markStopping()`: no-op while paused; else `stopping = true`, disarm wait escalation, clear throttler, **keep `runId`**, patch `progress_status` = `'正在停止…'`, delete `stop` if attached. `setStatus`/`setRunId`/`runStatusFlush` are all no-ops while `stopping`.
* `revertStopping()`: restores `statusBeforeStopping ?? DEFAULT_STATUS`, re-arms escalation when restored status is `DEFAULT_STATUS`, patches the whole `progress` column set back (which re-attaches the stop button via `stopValue()`).
* `settleWhilePaused(statusText='已停止')` (`card-stream-interaction.ts:85`): `await this.chain` first, then for question: patch `question_form` with `questionExpiredElement('<status> · 本轮提问未回答')` + delete `question_form_body`; for approval: patch `approval_prompt` with `approvalExpiredPatch('<status> · 审批未处理')` + delete `approval_bar`; then patch `progress` with `stoppedProgressPatch(statusText, traceId)`; sets `finalized`.
* `expireAwaitingResume()`: if `awaitingResumedContent` and no text arrived → `finalize(stableText.trim() || '续跑未完成，请重新发送消息或再次提交。', true)`.
* `finalizeIfOpen()`: safety net invoked by `closeCard`; no-op when `finalized || degraded || isPaused() || awaitingResumedContent`.
* `discard()`: `await enqueue(...)`; if `cardMessageId && transport.deleteMessage` → `deleteMessage`; else `updateCardSettings({config:{update_multi:true, streaming_mode:false, summary:{content:''}}})`.
* `appendRelatedQuestionsLate(questions, routing)`: late chips frame; inserts before `feedback_bar` if that bar exists, else appends; deletes the stream entry from `cardStreams` on success (outbound.ts:496-507).
* `finalizedKeys` map: after finalize, any frame that would create a card is ignored (`isFinalizedKey(key)`).
* Degradation classification helpers exported from `card-rest-client.ts`: `isInvalidMentionResourceError` (code 100290), `isCardContentRejectedError` (230099 — deterministic, do NOT retry verbatim), `isTransientCardIdInvalidError` (400 + 230099 + `11310`/`cardid is invalid`), `feishuErrDetail`.

### 1.7 Cross-instance reattach

`FeishuCardStream.reattach(options, seed)` restores: `cardId`, `cardMessageId`, `sequence = seed.lastSeq`, `startAttempted`, `contentStarted`, `answerBody.seedFromReattach(pausedText)`, mention allowlists, `questionElementInserted` / `approvalElementInserted`, `auth.seedElementsInserted(hasAuthButton)`, `panel.seedFromReattach(activeElapsedMs, processInserted, processSnapshot)`, `progressBar.seedRunId(runId)`, `setActionOwner(owner)`, and optional `seedPausedKind` (`'authorization' | 'question' | 'approval'`). It never calls `createCard`/`sendCardMessage`.

---

## 2. Card JSON contract

### 2.1 The complete element-id inventory

Defined in `cards/common.ts` (with three more in the builders):

| Constant | `element_id` | Element tag | Written/created by | Updated by | Deleted by |
|---|---|---|---|---|---|
| `USER_QUESTION_ELEMENT_ID` | `user_question` | `markdown` | `buildStreamingCardJson` (only if `quotedPrompt`) | never | — |
| `PROCESS_ELEMENT_ID` | `process` | `collapsible_panel` | `ProcessPanelController.insertPanel` (`insert_before answer`) | `patchElement` (header/expanded/colors) | — |
| `PROCESS_TIMING_ELEMENT_ID` | `process_timing` | `markdown` | inside `processPanelElement` | `patchElement {content}` (mailbox) | — |
| `PROCESS_THINKING_ELEMENT_ID` | `process_thinking` | `markdown` | inside `processPanelElement` | `updateElementContent` (typewriter) or `patchElement` | — |
| `PROCESS_TAIL_ELEMENT_ID` | `process_tail` | `markdown` | inside `processPanelElement`, permanent `' '` | never (legacy placeholder) | — |
| `PROCESS_DETAIL_ELEMENT_ID` | `process_detail` | `markdown` | inside `processPanelElement` | `patchElement {content}` (mailbox) | — |
| `ANSWER_ELEMENT_ID` | `answer` | `markdown` | `insertAnswerElement` (`insert_before progress`, fallback `append`) | `updateElementContent` (stream) / `patchElement` (final + rewrites) | — |
| `PROGRESS_ELEMENT_ID` | `progress` | `column_set` | `buildStreamingCardJson` | `patchElement` (full columns) | `deleteElement` at finalize |
| `PROGRESS_STATUS_ELEMENT_ID` | `progress_status` | `div` (inside a column) | `progressElement` | `patchElement {text:{...}}` only — never the column set | with `progress` |
| `STOP_BUTTON_ELEMENT_ID` | `stop` | `button` | `progressElement` when `stopValue` present | never rebuilt while clickable | `deleteElement` on `markStopping` |
| `QUESTION_ELEMENT_ID` | `question_form` | `column_set` | `questionInlineElements` | `patchElement` (prompt/answered/expired) | — |
| `QUESTION_FORM_BODY_ID` | `question_form_body` | `form` | `questionFormElement` | — | `deleteElement` (submit/resume/expire/settle) |
| `QUESTION_SUBMIT_ELEMENT_ID` | `question_submit` | `button` (`form_action_type:'submit'`) | `questionFormElement` | — | with form body |
| `APPROVAL_PROMPT_ELEMENT_ID` | `approval_prompt` | `column_set` | `approvalInlineElements` | `patchElement` | — |
| `APPROVAL_BAR_ELEMENT_ID` | `approval_bar` | `column_set` | `approvalInlineElements` | re-inserted per round | `deleteElement` on decision/expire/settle |
| `AUTH_DESC_ELEMENT_ID` | `feishu_auth_desc` | `markdown` | `authorizeInlineElements` / `authorizeCardJson` | `patchElement {content}` | — |
| `AUTH_BUTTON_ELEMENT_ID` | `feishu_auth_button` | `interactive_container` | `authorizeButtonElement` | re-inserted per round | `deleteElement` on completion/expire/settle |
| `FEEDBACK_BAR_ELEMENT_ID` | `feedback_bar` | `column_set` (or `form` while the dislike form is open) | `feedbackBarElements` / `errorBarElements` / `stoppedBarElements` / `feedbackDoneElements` / `feedbackProcessingElements` / `dislikeFormElements` | `batchUpdate` `delete_elements` + `add_elements` in the same slot | replaced in place |
| (literal) | `feedback_submit` | `button` (`form_action_type:'submit'`) | `dislikeFormElements` | — | with the form |
| `HMI_BUTTONS_ELEMENT_ID` | `hmi_buttons` | `column_set` | `hmiButtonRowElements` | — | — |
| (literal, `media.ts`) | `generated_images` | `img_combination` | `generatedImageElements` (≥2 images) | — | — |
| (literal, `media.ts`) | `chart_1` / `chart_2` / `chart_3` | `chart` | `generatedChartElements` | — | — |
| (generated, `answer-body-controller.ts`) | `inl_md_<n>` | `markdown` | `applyInlineSegments` (markdown segments after the first) | — | — |
| (generated, `inline-card-elements.ts`) | `inl_seg_<n>` | model element | `parseInlineCardSegments` (top-level ids are re-assigned) | — | — |
| `PERSONAL_AUTH_DESC_ELEMENT_ID` | `personal_auth_desc` | `markdown` | `personalAuthCardJson` | whole card re-sent per state | — |
| (slash, not streaming) | `compact_status` | `markdown` | `/compact` progress card | `patchElement` | — |

Note: `answerSourceElements`, `sourceFoldPanel`, `relatedQuestionsElements`, `incompleteNoticeElements` and `generatedChartFallbackElements` carry **no** `element_id` — they are append-only, never addressed again.

### 2.2 Streaming card skeleton (`buildStreamingCardJson`, `cards/streaming/streaming-card.ts:53`)

```json
{
  "schema": "2.0",
  "config": {
    "update_multi": true,
    "streaming_mode": true,
    "summary": { "content": "正在思考…" },
    "style": { "color": { "cus-0": { "light_mode": "rgba(31,35,41,0.08)", "dark_mode": "rgba(255,255,255,0.10)" },
                          "sc_canvas": {…}, "sc_panel": {…}, "sc_border": {…}, "sc_ink": {…},
                          "sc_muted": {…}, "sc_faint": {…}, "sc_green": {…}, "sc_blue": {…},
                          "sc_red": {…}, "sc_yellow": {…}, "sc_purple": {…},
                          "sc_green_ink": {…}, "sc_blue_ink": {…}, "sc_red_ink": {…},
                          "sc_yellow_ink": {…}, "sc_purple_ink": {…},
                          "sc_button": {…}, "sc_button_text": {…} } },
    "streaming_config": {
      "print_frequency_ms": { "default": 50, "android": 50, "ios": 50, "pc": 30 },
      "print_step":        { "default": 2,  "android": 2,  "ios": 2,  "pc": 3 },
      "print_strategy": "delay"
    }
  },
  "body": { "elements": [ /* [user_question?], progress */ ] }
}
```

There is **no root `header`** on the streaming card. The card "title" is the `collapsible_panel.header.title` of `process` (`**过程详情** …`), the identity is carried by the disabled-by-omission `summary`, and the top line is the optional `user_question` quote block. `style.color` = `CARD_STYLE_COLORS` (`cards/theme/tokens.ts:49`) = `{ cus-0, ...SC_COLORS }`; it must be injected into **every** runtime card because embedded HITL bars reference `sc_*` tokens.

`user_question` (`userQuestionElement`): `{tag:'markdown', element_id:'user_question', margin:'0px 0px 8px 0px', text_size:'notation', content:'> ' + escaped}` — `escapeQuotedPromptInline` escapes `[\\`*_~[\]<>|]` with a backslash; whitespace collapsed; `MAX_QUOTED_PROMPT_CHARS = 120` with `…`.

### 2.3 Representative complete example (mid-stream, one tool done, thinking + partial answer)

The `style.color` block is written out in full because it is part of the contract:

```json
{
  "schema": "2.0",
  "config": {
    "update_multi": true,
    "streaming_mode": true,
    "summary": { "content": "正在思考…" },
    "style": {
      "color": {
        "cus-0":           { "light_mode": "rgba(31,35,41,0.08)",  "dark_mode": "rgba(255,255,255,0.10)" },
        "sc_canvas":       { "light_mode": "rgba(255,255,255,1)", "dark_mode": "rgba(30,31,34,1)" },
        "sc_panel":        { "light_mode": "rgba(246,247,250,1)", "dark_mode": "rgba(41,42,46,1)" },
        "sc_border":       { "light_mode": "rgba(31,35,41,0.10)", "dark_mode": "rgba(255,255,255,0.12)" },
        "sc_ink":          { "light_mode": "rgba(31,35,41,1)",    "dark_mode": "rgba(235,236,240,1)" },
        "sc_muted":        { "light_mode": "rgba(100,106,115,1)", "dark_mode": "rgba(170,175,184,1)" },
        "sc_faint":        { "light_mode": "rgba(143,149,158,1)", "dark_mode": "rgba(125,130,140,1)" },
        "sc_green":        { "light_mode": "rgba(224,244,186,1)", "dark_mode": "rgba(72,104,28,1)" },
        "sc_blue":         { "light_mode": "rgba(217,229,255,1)", "dark_mode": "rgba(46,72,128,1)" },
        "sc_red":          { "light_mode": "rgba(255,224,224,1)", "dark_mode": "rgba(128,48,48,1)" },
        "sc_yellow":       { "light_mode": "rgba(255,241,190,1)", "dark_mode": "rgba(120,96,24,1)" },
        "sc_purple":       { "light_mode": "rgba(230,224,255,1)", "dark_mode": "rgba(78,64,128,1)" },
        "sc_green_ink":    { "light_mode": "rgba(44,120,32,1)",   "dark_mode": "rgba(190,240,120,1)" },
        "sc_blue_ink":     { "light_mode": "rgba(36,86,196,1)",   "dark_mode": "rgba(150,180,255,1)" },
        "sc_red_ink":      { "light_mode": "rgba(200,50,50,1)",   "dark_mode": "rgba(255,140,140,1)" },
        "sc_yellow_ink":   { "light_mode": "rgba(160,110,0,1)",   "dark_mode": "rgba(255,214,102,1)" },
        "sc_purple_ink":   { "light_mode": "rgba(96,72,200,1)",   "dark_mode": "rgba(190,176,255,1)" },
        "sc_button":       { "light_mode": "rgba(31,35,41,1)",    "dark_mode": "rgba(235,236,240,1)" },
        "sc_button_text":  { "light_mode": "rgba(255,255,255,1)", "dark_mode": "rgba(31,35,41,1)" }
      }
    },
    "streaming_config": {
      "print_frequency_ms": { "default": 50, "android": 50, "ios": 50, "pc": 30 },
      "print_step": { "default": 2, "android": 2, "ios": 2, "pc": 3 },
      "print_strategy": "delay"
    }
  },
  "body": {
    "elements": [
      {
        "tag": "markdown",
        "element_id": "user_question",
        "margin": "0px 0px 8px 0px",
        "text_size": "notation",
        "content": "> 帮我看一下这周的日报模板"
      },
      {
        "tag": "collapsible_panel",
        "element_id": "process",
        "expanded": true,
        "background_color": "cus-0",
        "header": {
          "title": { "tag": "markdown", "content": "**过程详情** <font color='grey'> · 思考中 · 工具 1</font>" },
          "width": "auto_when_fold",
          "vertical_align": "center",
          "icon": { "tag": "standard_icon", "token": "down-small-ccm_outlined", "color": "grey", "size": "14px 14px" },
          "icon_position": "follow_text",
          "icon_expanded_angle": -180,
          "padding": "4px 4px 4px 8px"
        },
        "vertical_spacing": "4px",
        "padding": "8px 8px 8px 8px",
        "margin": "0px 0px 4px 0px",
        "elements": [
          { "tag": "markdown", "element_id": "process_timing", "content": " ", "text_size": "notation" },
          { "tag": "markdown", "element_id": "process_thinking",
            "content": "> 先看现有的日报模板，再确认负责人名单。\n✓ <text_tag color='neutral'>读取云文档</text_tag> <font color='grey'>2.1s</font>",
            "text_size": "notation" },
          { "tag": "markdown", "element_id": "process_tail",   "content": " ", "text_size": "notation" },
          { "tag": "markdown", "element_id": "process_detail", "content": " ", "text_size": "notation" }
        ]
      },
      {
        "tag": "markdown",
        "element_id": "answer",
        "content": "<at id=ou_1a2b3c4d5e6f7788></at> 本周日报模板已找到，共有 **3** 位负责人："
      },
      {
        "tag": "column_set",
        "element_id": "progress",
        "flex_mode": "none",
        "horizontal_spacing": "4px",
        "margin": "4px 0px 0px 0px",
        "columns": [
          {
            "tag": "column", "width": "weighted", "weight": 1, "vertical_align": "center",
            "elements": [
              { "tag": "div", "element_id": "progress_status",
                "icon": { "tag": "standard_icon", "token": "loading_outlined", "color": "grey" },
                "text": { "tag": "plain_text", "content": "正在思考…", "text_color": "grey" } }
            ]
          },
          {
            "tag": "column", "width": "auto", "vertical_align": "center",
            "elements": [
              { "tag": "button", "element_id": "stop", "type": "text", "size": "small", "width": "default",
                "icon": { "tag": "standard_icon", "token": "stop_outlined", "color": "grey" },
                "text": { "tag": "plain_text", "content": "停止" },
                "behaviors": [ { "type": "callback",
                                 "value": { "action": "stop", "rid": "run_abc", "uid": "u_123", "oid": "ou_1a2b3c4d5e6f7788" } } ] }
            ]
          }
        ]
      }
    ]
  }
}
```

Final-card tail appended by `FinalSegmentsAppender` (in this order), after the non-first segments were inserted:

```json
{ "tag": "hr" }
{ "tag": "column_set", "element_id": "hmi_buttons", "flex_mode": "flow", "horizontal_spacing": "8px",
  "margin": "8px 0px 0px 0px",
  "columns": [ { "tag": "column", "width": "auto", "vertical_align": "center",
                 "elements": [ { "tag": "button", "text": { "tag": "plain_text", "content": "查看详情" },
                                 "type": "default", "hover_tips": { "tag": "plain_text", "content": "打开详情页" },
                                 "behaviors": [ { "type": "callback", "value": { "_": "…", "__hmi": "el_1", "__hmi_args": {}, "__hmi_ctx": { "chatId": "oc_x", "messageId": "om_y" } } } ] } ] } ] }
{ "tag": "chart", "element_id": "chart_1", "aspect_ratio": "16:9", "color_theme": "brand", "preview": true, "margin": "8px 0px 0px 0px", "chart_spec": { … } }
{ "tag": "img_combination", "element_id": "generated_images", "margin": "8px 0px 0px 0px",
  "combination_mode": "double", "combination_transparent": false, "corner_radius": "8px", "img_list": [ { "img_key": "img_v2_x" } ] }
{ "tag": "column_set", "flex_mode": "none", "margin": "8px 0px 0px 0px",
  "columns": [ { "tag": "column", "width": "weighted", "weight": 1, "vertical_spacing": "4px",
                 "elements": [ { "tag": "div", "margin": "0px 0px 4px 0px",
                                 "text": { "tag": "plain_text", "content": "参考来源 · 2", "text_color": "grey", "text_size": "notation" } },
                               { "tag": "column_set", "flex_mode": "none", "horizontal_spacing": "small",
                                 "columns": [ { "tag": "column", "width": "auto", "vertical_align": "center",
                                                "elements": [ { "tag": "markdown", "margin": "0px", "text_size": "notation",
                                                                "content": "<number_tag background_color='grey-100' font_color='grey-700'>1</number_tag>" } ] },
                                              { "tag": "column", "width": "weighted", "weight": 1, "vertical_align": "center",
                                                "elements": [ { "tag": "div", "margin": "0px",
                                                                "icon": { "tag": "standard_icon", "token": "file-link-docx_outlined", "color": "blue" },
                                                                "text": { "tag": "plain_text", "content": "周报模板", "text_size": "notation", "text_color": "blue", "lines": 1 } } ] } ],
                                 "action": { "multi_url": { "url": "https://x.feishu.cn/docx/…", "pc_url": "…", "ios_url": "…", "android_url": "…" } } } ] } ] }
{ "tag": "column_set", "flex_mode": "none", "margin": "8px 0px 0px 0px",
  "columns": [ { "tag": "column", "width": "weighted", "weight": 1,
                 "elements": [ { "tag": "interactive_container", "width": "fill", "horizontal_align": "left",
                                 "background_style": "cus-0", "has_border": false, "corner_radius": "6px",
                                 "padding": "4px 8px 4px 8px", "margin": "4px 0px 0px 0px",
                                 "behaviors": [ { "type": "callback",
                                                  "value": { "action": "related_q", "q": "那下周呢？", "t": "om_thread" } } ],
                                 "elements": [ { "tag": "div",
                                                 "icon": { "tag": "standard_icon", "token": "add-bold_outlined", "color": "grey" },
                                                 "text": { "tag": "plain_text", "content": "那下周呢？", "text_size": "notation" } } ] } ] } ] }
{ "tag": "column_set", "element_id": "feedback_bar", "flex_mode": "none", "horizontal_align": "right",
  "horizontal_spacing": "4px", "margin": "4px 0px 0px 0px",
  "columns": [
    { "tag": "column", "width": "auto", "vertical_align": "center",
      "elements": [ { "tag": "button", "type": "text", "size": "small", "width": "default",
                      "icon": { "tag": "standard_icon", "token": "thumbsup_outlined", "color": "grey" },
                      "hover_tips": { "tag": "plain_text", "content": "点赞" },
                      "behaviors": [ { "type": "callback",
                                       "value": { "_": "mfa1b2c3", "action": "fb_up#mfa1b2c3", "rid": "run_abc", "sid": "sess_1", "cid": "7591…" } } ] } ] },
    { "tag": "column", "width": "auto", "vertical_align": "center",
      "elements": [ { "tag": "button", "type": "text", "size": "small", "width": "default",
                      "icon": { "tag": "standard_icon", "token": "thumbdown_outlined", "color": "grey" },
                      "hover_tips": { "tag": "plain_text", "content": "点踩" }, "behaviors": [ … ] } ] },
    { "tag": "column", "width": "auto", "vertical_align": "center",
      "elements": [ { "tag": "button", "type": "text", "size": "small", "width": "default",
                      "icon": { "tag": "standard_icon", "token": "bitableunknow_outlined", "color": "grey" },
                      "hover_tips": { "tag": "plain_text", "content": "复制 TraceID" },
                      "behaviors": [ { "type": "open_url",
                                       "default_url": "lark://client/core/copy?value=…",
                                       "pc_url": "lark://client/core/copy?value=…",
                                       "ios_url": "lark://client/core/copy?value=…",
                                       "android_url": "lark://client/core/copy?value=…" } ] } ] },
    { "tag": "column", "width": "auto", "vertical_align": "center",
      "elements": [ { "tag": "button", "type": "text", "size": "small", "width": "default",
                      "icon": { "tag": "standard_icon", "token": "refresh_outlined", "color": "grey" },
                      "hover_tips": { "tag": "plain_text", "content": "重试" }, "behaviors": [ { "type": "callback", "value": { "action": "retry", … } } ] } ] }
  ] }
```

When `feedbackHostNoticeText(ctx)` is non-empty the notice column is unshifted and `horizontal_align:'right'` is **omitted**:

```json
{ "tag": "column", "width": "weighted", "weight": 1, "vertical_align": "center",
  "elements": [ { "tag": "div", "icon": { "tag": "standard_icon", "token": "info_outlined", "color": "grey" },
                  "text": { "tag": "plain_text", "content": "本次调用使用您个人的 AI 网关用量", "text_color": "grey", "text_size": "notation" } } ] }
```

Error bar (`errorBarElements`) uses `background_style: 'red-50'`, `warning_outlined` + `'回复未完成'` (or `'<hostNotice> · 回复未完成'`), then optional `danger_text` "复制 Trace" and `danger_text` "重试".
Stopped bar (`stoppedBarElements`) uses `horizontal_align:'right'`, text `'已停止生成'`, optional copy icon, and a `stop_outlined` icon div.

### 2.4 The progress bar's four patch dialects

| Function | Shape | Use |
|---|---|---|
| `progressElement(text, spinnerImageKey?, stopValue?)` | full `column_set` | card creation, resume re-append |
| `progressPatch(text, spinnerImageKey?, stopValue?)` | `{background_style:'default', columns:[…]}` | attach stop button, pause/resume reskin, revert-stopping |
| `progressStatusPatch(text)` | `{text:{tag:'plain_text',content,text_color:'grey'}}` | streaming status text only (must never rebuild columns → `108002`) |
| `waitingProgressPatch(text)` | `{background_style:'default', columns:[div icon time_outlined grey + notation text]}` | question/approval waiting |
| `pausedProgressPatch(text)` | `{background_style:'orange-50', columns:[div icon time_outlined orange + orange text]}` | expired wait |
| `stoppedProgressPatch(text, traceId?)` | `{background_style:'default', columns:[div icon stop_outlined grey + notation] [+ copy icon column]}` | stopped / terminal while paused |
| `clearProgressPatch()` | `{background_style:'default', columns:[div plain_text ' ']}` | fallback when `deleteElement` fails |

`background_style:'default'` is explicitly present because `patchElement` is a shallow merge — otherwise the orange pause background would leak into the resumed state.

### 2.5 Process panel contract (matches `docs/PROCESS-PANEL-CONTRACT.md`)

Four sub-elements are inserted once and never added/removed:

* `process_timing` — `**思考过程 Ns**`, discrete patch, permanent anchor, never collapses.
* `process_thinking` — single scrolled window, ~`PROCESS_TIMELINE_WINDOW_LINES = 50` visual lines; earlier content simply disappears (no frozen head, no ellipsis marker).
* `process_tail` — legacy slot, permanently `' '`, never written.
* `process_detail` — execution overview / plan / HITL rounds / skills / degradations; never scrolled out.

Extra exported constants: `TIMELINE_CHARS_PER_LINE = 22`, `PROCESS_TIMELINE_ROLL_STEP_LINES = 15`, `PROCESS_TIMELINE_IDLE_ROLL_STEP_LINES = 6`, `PROCESS_TIMELINE_OVERSHOOT_CAP = PROCESS_TIMELINE_WINDOW_LINES`.
`advanceProcessTimelineWindow(full, prevWindow, windowLines=50, rollStepLines=0)` returns `{content, typewrite, capped}`: if `timelineVisualLines(full) <= windowLines` → `typewrite = !prevWindow || full.startsWith(prevWindow)`; otherwise either step-dropping `rollStepLines` lines (`capped:true`) or `takeVisualSuffix(full, windowLines)` (`typewrite:false`).
Section order in `processDetailMarkdown`: final-only `执行概览` → `计划` (chip `done/total`) → `人机协作` (chip `N`) → `使用技能` (chip `N`) → `降级说明` (chip `N`).
Tool line format (`timelineToolLine`): `<font color='green'>✓</font>|<font color='red'>✕</font> + <text_tag color='neutral'|'red'>name[ · MCP|沙箱|系统|知识库]</text_tag> [+ <font color='grey'>detail</font>] [+ <font color='grey'>summary</font>] [+ <font color='grey'>Ns</font>]`, joined by `' '`. **`text_tag` must never use `grey`** (illegal → silently falls back to blue; neutral is `neutral`).
Caps: `MAX_TASK_DETAIL_CHARS=80`, `MAX_TODO_CONTENT_CHARS=60`, `MAX_PROCESS_SKILLS=6`, `MAX_PROCESS_DEGRADATIONS=4`, `MAX_PROCESS_TODOS=12`, `MAX_PROCESS_INTERACTIONS=8`, `MAX_TIMELINE_SUMMARY_CHARS=44`, `MAX_TOOL_CHIP_CHARS=24`.

---

## 3. Element-level update rules

### 3.1 In-place vs re-created

| Element | Created | In-place update mechanism | Re-created? |
|---|---|---|---|
| `progress` | at card creation (1 initial write) | `patchElement` with merged top-level fields (only when attaching stop / pause-resume reskin / revert) | never while streaming; **deleted** at finalize |
| `progress_status` | with `progress` | `patchElement` `{text}` | only as part of an intentional whole-column rewrite |
| `stop` | with `progress` when `runId` known | identity stable; written once | deleted on stop; re-written only by the resume-whole-column patch |
| `answer` | lazily on the first content frame | `updateElementContent` (typewriter); `patchElement` for post-close rewrites | never |
| `process` | lazily on first thinking/tool/detail event | `patchElement` `{header, expanded, background_color, …}` | never |
| `process_timing` | with `process` | `patchElement {content}` | never |
| `process_thinking` | with `process` | `updateElementContent` when the new window is a prefix extension, else `patchElement` | never |
| `process_tail` | with `process` | never | never |
| `process_detail` | with `process` | `patchElement {content}` | never |
| `question_form` | on question pause (`insert_before progress`) | `patchElement` (prompt patch / answered / expired) | element reused across rounds; `question_form_body` is deleted + re-inserted for each new round |
| `approval_prompt` | on approval pause | `patchElement` | element reused across rounds |
| `approval_bar` | with `approval_prompt` | — | deleted + re-inserted every round (comment: fixed `element_id` would otherwise trip "Duplicate ID" and reject the whole batch) |
| `feishu_auth_desc` | on auth pause / authorize card | `patchElement {content}` | reused across rounds |
| `feishu_auth_button` | with desc (unless `privateEntry`) | — | deleted on completion / deleted + re-inserted on a new round |
| `feedback_bar` | at finalize | `batchUpdate` = `delete_elements([feedback_bar])` + `add_elements(...)` **in the same slot** (per FD-CARD-013 only one stable id may exist) | the slot identity is stable; internal elements may be an `hr` with **no** `element_id` |
| `hmi_buttons`, `generated_images`, `chart_N`, sources, related questions | at finalize | — | append-only, never addressed |
| `user_question` | at card creation | — | never |

### 3.2 Naming convention

snake_case ASCII, stable across the whole card lifetime, chosen so that the same semantic state always maps to the same `element_id` (`FD-CARD-005`/`013`). Namespaces by prefix:

* `process*` — the process panel and its four fixed children;
* `question*` — question prompt / form body / submit;
* `approval*` — approval prompt / button bar;
* `feishu_auth*` — authorization description / button;
* `feedback*` — feedback slot and its submit button;
* `inl_md_<n>` / `inl_seg_<n>` — model-authored inline segments; **model-supplied `element_id`s are recursively deleted** (`stripElementIdsDeep`) and top-level ids are re-assigned (`parseInlineCardSegments`), because illegal or duplicated ids reject the entire card;
* `chart_1..3` — chart ids are likewise generated by the renderer, not trusted from the tool layer; the comment states the constraint: "必须字母开头、仅字母数字下划线、<= 20 字符";
* `generated_images`, `hmi_buttons` — literals.

### 3.3 Size limits / truncation / byte budgets

There is **no `SAFE_BYTES`-style whole-card byte budget on the streaming card path.** `SCHEDULE_CARD_SAFE_BYTES = 28*1024` (`cards/schedule-app/shell.ts:27`) and `MODEL_CARD_SAFE_BYTES = 28*1024` (`cards/slash/model-picker-card.ts:50`) exist only for those two control-plane cards, and `FEISHU_POST_CONTENT_BYTE_BUDGET = 28_000` only for `post`. The streaming card relies on per-field character caps plus the CardKit hard errors (230099/11310) instead.

Character caps actually enforced on / around the streaming card:

| Constant | Value | Where |
|---|---|---|
| `cardSummary` truncation | 100 chars + `…` | `card-stream.ts:42` |
| `MAX_QUOTED_PROMPT_CHARS` | 120 | `cards/streaming/streaming-card.ts:15` |
| `summary.content` in `themedRoot`/`lightCard` | `.slice(0, 60)` | `cards/theme/shell.ts:92,119` |
| `MAX_TABLES_PER_MARKDOWN_COMPONENT` | 4 | `codec/markdown.ts:29` |
| `MAX_TABLES_PER_CARD` | 5 | `codec/markdown.ts:30` |
| `MAX_SOURCE_TITLE_SAFETY_CHARS` | 160 | `cards/streaming/sources.ts:38` |
| `DEFAULT_VISIBLE_SOURCES` / `INLINE_ALL_MAX_SOURCES` | 6 / 8 | `cards/streaming/sources.ts:40,42` |
| `MAX_ANSWER_SOURCES` | `MAX_ANSWER_SOURCES_PER_RUN` = 20 (`contracts-ts`) | `cards/streaming/sources.ts:36` |
| `MAX_RELATED_QUESTIONS` / `MAX_RELATED_QUESTION_CHARS` | 3 / 48 | `cards/streaming/related-questions.ts:19,20` |
| `MAX_HOLD_PASSES` | 20 (fixed-point loop bound) | `cards/streaming/streaming-card.ts:85` |
| `MAX_ARG_PREVIEW_CHARS` | 300 | `cards/hitl/approval.ts:40` |
| secrets scrub regex | `/token|secret|password|authorization|api[_-]?key|credential/i` → `'***'` | `cards/hitl/approval.ts:48` |
| `MAX_LABEL_CHARS` (HMI button) | 20 | `cards/streaming/hmi-buttons.ts:16` |
| `MAX_PROMPT_DETAIL_LINES` / `DEFAULT_MAX_DETAIL_LINES` | 8 | `cards/hitl/question.ts:25`, `cards/model-text.ts:18` |
| `NOTE_MAX_LENGTH` | 600 | `cards/hitl/question.ts:24` |
| question input `max_length` | `question.maxLength ?? (multiline ? 600 : 200)` | `cards/hitl/question.ts:206` |
| "other" input `max_length` | 300 | `cards/hitl/question.ts:250` |
| dislike form `comment.max_length` | 200 | `cards/streaming/feedback.ts:703` |
| `MAX_INLINE_FENCE_CHARS` | 8000 | `codec/inline-card-elements.ts:31` |
| `MAX_INLINE_CARD_FENCES` | 5 | `codec/inline-card-elements.ts:28` |
| `MAX_ELEMENTS_PER_FENCE` | 10 | `codec/inline-card-elements.ts:34` |
| `MAX_RENDERED_CHARTS` | 3 | `cards/streaming/media.ts:81` |
| generated images shown | 9 (`images.slice(0,9)`) | `cards/streaming/media.ts:26` |
| `truncatePlainText` | `normalized.slice(0, maxChars-1) + '…'` after `\s+`→`' '` | `cards/common.ts:151` |
| `escapeMarkdownText` | escape `[\\`*_{}\[\]()#+\-.!|>]` | `cards/common.ts:156` |
| `safeMarkdownUrl` | only `http:`/`https:`; `)`→`%29`, space→`%20` | `cards/common.ts:161` |
| `safeAttrUrl` | only `http:`/`https:`; `'`→`%27`, `"`→`%22`, space→`%20` | `codec/markdown.ts:473` |
| `MAX_REATTACH_SNAPSHOT_TEXT` | 12 000 (per field, tail-sliced) | `process-panel-controller.ts:59` |
| `FEISHU_POST_CONTENT_BYTE_BUDGET` | 28 000 bytes (post only) | `codec/post-md.ts:16` |

`truncatePlainText` is **code-point safe near the tail only by accident**: it uses `String.prototype.length` and `slice`, but the comment on `clampText` in the feed codec is the one that explicitly claims "不切开 emoji". `truncatePlainText` itself has no surrogate-pair guard — flag this if exact emoji preservation matters.

---

## 4. Markdown / codec dialect

### 4.1 Entry point

`sanitizeFeishuCardMarkdown(text, options)` (`codec/markdown.ts:348`) is the single gate. Options actually used by the streaming path:

* streaming frames + `writeFinalAnswer`: `{ personMentionIds, atMentionIds: personMentionIds, allowAtAll, renderAllCitations: true }`;
* `process_thinking`: `{ disableMentionShapeTrust: true }` (internal monologue must never emit a real @);
* `rewriteInlineComponents` / `applyInlineSegments`: streaming options **plus** `citationLinks` (from `sources`) and `mentionRenderMap` / `verifiedAdIds` (from `resolveOutboundMentions`).

### 4.2 Transformation rules, in the order the code applies them

1. **Leaked tool-call markup** — `stripLeakedToolCallMarkup(text)` (`@agent-runtime/contracts-ts`). Per FD-MD-008: code fences and inline code spans are exempt; streaming frames do not truncate the unclosed tail (a later frame may close it) while `final:true` truncates from the opening tag; `LEAKED_TOOL_CALL_CONFIDENCE_CHARS = 400`.
2. **`normalizeMarkdownTables`** — a line is a table row only if `line.trim().startsWith('|') && length > 1`. When a row starts a table (previous line was not a table row) and the next line is missing or is not a GFM separator row, insert `buildTableSeparatorRow(headerLine)` = `| --- | --- | … |` with the header's cell count. Separator row test: every cell matches `/^\s*:?-{1,}:?\s*$/`. Fenced blocks (`/^\s*(```|~~~)/`) are skipped.
3. **`degradeOverflowTables`** — walk consecutive table rows; a block counts as a table only if `block.length >= 2 && isTableSeparatorRow(block[1])`. `allowance = min(MAX_TABLES_PER_MARKDOWN_COMPONENT, tableBudget ? max(0,budget.remaining) : 4)`; each kept table decrements `budget.remaining`. Overflow tables become key-value lists via `tableToListLines`: `- ${key}：${cell}　${key}：${cell}` (U+3000 between pairs), headers as keys, zero content loss.
4. **`normalizeDividerLines`** — a line matching `/^\s*[\u2014\u2015\u2500\u2501]{3,}\s*$/` becomes `---`, and a blank line is inserted before it if the previous emitted line is non-blank (prevents setext H2). Inside fences: untouched.
5. **Mention-shape trust** — unless `disableMentionShapeTrust`, `extractFeishuIdCandidates(text)` (`@agent-runtime/feishu-cli-ts`) adds every `ou_`/`on_` candidate to **both** `personMentionIds` and `atMentionIds` (union with caller-supplied sets, reference preserved when no additions). A pre-existing hand-written `<at id=ou_xxx>` is also captured (the `=` is not in the negative lookbehind class).
6. **Per-line loop** (with `inFence` state):
   * fence start/end lines (`/^\s*(```|~~~)/`): emitted with leading whitespace stripped — nothing else is rewritten inside the fence.
   * `isRowLine = isTableRow(line)` computed **before** `<br>` rewriting.
   * **`rewriteImages`**: `![alt](src)` where `src` fails `/^img_[a-z0-9_-]+$/i` becomes `[alt||'图片'](src)` (FD-MD-001: an external image URL triggers CardKit `200570` and rejects the entire card).
   * **`normalizeModelMentionTags`**: `<at id|user_id|open_id|union_id|email=X …>…</at>` → `@X` (`all` → `@所有人`); `<person id|user_id|open_id=X …>…</person>` → bare `X` (display semantics must not be upgraded to a notification); leftover `<at…>`/`<person…>`/`</at>`/`</person>` are deleted. Rationale: one hand-written tag makes the renderer early-return for the whole line ("整行提及全废") and bypasses the allowlist.
   * **Task lists**: `^(\s*[-*+]\s+)\[( |x|X)\]\s+` → `- ` with `☐` / `☑` (Feishu does not render GFM task lists).
   * Everything except inline code spans goes through `applyOutsideInlineCode(line, seg => …)` where `codeSpan = /(`+)[\s\S]*?\1/g`. Order inside the segment:
     1. `rewriteUnsupportedHtmlEmphasis`: `</?(b|strong)>`→`**`, `</?(i|em)>`→`*`, `</?(s|strike|del)>`→`~~`; then, unless the result is a pure-star line, collapse `\*{4,}`→`**` and `~{3,}`→`~~`.
     2. `fixBoldFlanking`: regex `/(?<!\*)\*\*(?!\*)([^*\n]+?)(?<!\*)\*\*(?!\*)/g` — trims inner whitespace out of the delimiters, and inserts a leading space when the previous char is a word char and the first inner char is punctuation/symbol (`/[\p{P}\p{S}]/u`), or a trailing space when the last inner char is punctuation and the next char is a word char.
     3. `<br>` → real `\n` **only when `!isRowLine`** (inside a table row `<br>` is the legal cell line break).
     4. `renderFeishuPersonMentions(seg, personMentionIds, mentionRenderMap)` — early-returns if the line already contains `<person` or `<at`. For each allowed id: `renderId = safeAtId(renderMap?.get(id)) ?? id`; regex `` new RegExp(`(?<![@/\\w.-])${escapeRegExp(id)}(?![@/\\w.-])`, 'gi') ``; replacement `` `<person id='${renderId}' show_name=true show_avatar=true style='normal'></person>` ``. Case-insensitive match, canonical spelling inserted.
     5. `renderFeishuAtMentions(seg, {ids, all, renderMap})` — early-returns if `<at` present. `@所有人` → `<at id=all></at>` when `allowAtAll`. Ids are sanitized by `safeAtId` (`/^[A-Za-z0-9_.-]+$/`), de-duplicated, **sorted by descending length** (so a short id cannot half-match a longer one), then `atMentionExactRe(id)` → `` `<at id=${renderId}></at>` ``.
     6. `renderCitationTags(seg, {links, all})` — regex `/(?<!\w)\[(\d{1,2})\](?!\()/g`; a `]` on the left is deliberately allowed so `[16][19]` yields two chips; left word chars and a following `(` are excluded. Output `` `<number_tag background_color='grey-100' font_color='grey-700'{ url='…' pc_url='…'}>N</number_tag>` `` when a http(s) URL is known, else without url attributes. Only 0–99 are representable.
7. Fence lines: leading whitespace removed (`line.replace(/^\s+/, '')`) — the only change allowed inside a fence.

### 4.3 Streaming-only pre-pass: `holdUnstableTail`

`holdUnstableTail(text)` (`cards/streaming/streaming-card.ts:96`) loops `holdUnstableTailPass` to a fixed point, cap `MAX_HOLD_PASSES = 20`. It rewrites **nothing** — it only truncates the text at an unstable tail so every frame is a prefix extension of the previous one. Rules, in order, each looking at `tail` (text after the last `\n`):

1. `unclosedLeakedToolCallIndex(text) >= 0` → cut from the opening tag (whole text, not just the tail — the block spans lines).
2. tail matches `/^\s*[-*+]\s+\[( |x|X)?\]?\s*$/` → cut at line start.
3. tail ends with `!` → cut that char (a following `[` would turn it into image syntax).
4. tail ends with `@` → cut that char.
5. `img = /!\[[^\]]*\]?(\([^)]*)?$/.exec(tail)` → cut at `img.index`.
6. `link = /(?<!!)\[[^\]]*\]?(\([^)]*)?$/.exec(tail)` → cut at `link.index`.
7. odd count of `**` in tail → cut from the last `**`.
8. `/^`{1,}[\w+-]*$/` (fence opener being typed) → cut the whole line.
9. odd count of `` ` `` in tail → cut from the last backtick.
10. `/^\s*\|/` (table row still open) → cut the whole line.
11. tail is only CJK long dashes + whitespace, with ≥1 dash → cut the whole line.
12. unclosed `<font|text_tag|strong|strike|b|em|del|i|s>` — word-boundary regex `/<(font|text_tag|strong|strike|b|em|del|i|s)\b/gi`; if `tail.slice(idx).toLowerCase()` lacks `</name>`, cut from the earliest unclosed index.
13. half-written tag name `/<\/?[a-z_]*$/i` → cut at its index.
14. AD-like tail `/(^|[^@/\w.-])([a-z][a-z0-9-]{0,30}(?:\.[a-z][a-z0-9-]{0,30})?)$/i` **containing a `.`** → cut before the token.
15. `FEISHU_ID_GROWING_TAIL_RE.exec(tail)` (`/(^|[^A-Za-z0-9_.-])(@?o(?:u(?:_[0-9a-f]{0,39})?|n(?:_[0-9a-f]{0,39})?)?)$/i`) → cut before the growing `ou_`/`on_` token.

Terminal frames deliberately do **not** call `holdUnstableTail` — `writeFinalAnswer` and `applyInlineSegments` render the complete text.

### 4.4 Inline `feishu-card` fences

`maskInlineCardFences` is the streaming mask; `parseInlineCardSegments` is the terminal parse. They must agree (FD-CARD-010). Rules: fence open is exactly `/^\s*```feishu-card\s*$/`; close `/^\s*```\s*$/`; ordinary fences (` ``` ` / `~~~ ` with any language) hide pseudo `feishu-card` lines inside them. Valid = JSON parse OK, size ≤ 8000 chars, ≤ 10 elements, every element a top-level object with an allowed tag, deep tag whitelist `{column_set, column, collapsible_panel, div, hr, markdown, img, img_combination, chart}` plus value tags `{plain_text, lark_md, standard_icon, custom_icon}` (skipping `chart_spec`), and within the first `MAX_INLINE_CARD_FENCES = 5` valid fences. Invalid fences stay visible as code blocks in both phases. `maskInlineCardFences` additionally holds a partially-typed opening line via `holdPotentialFenceOpening` (`('```' + 'feishu-card').startsWith(trimmed)`).

Insertion (`applyInlineSegments`): segments before the first markdown segment go `insert_before answer` (naturally ordered); segments after go `insert_after previousAnchor` chained from `inl_md_<n>` / last element id. Tolerance order is deliberate: insert first, shrink `answer` last; a failed element insertion degrades to a ```` ```json ```` code block of the raw elements; a failing shrink leaves duplication (preferred over loss).

### 4.5 Divergences between `docs/FEISHU-DIALECT.md` and the code

These are real and should be treated as "doc is stale / narrower than code" rather than as bugs:

* **FD-MD-006** says the streaming path uses "无状态单组件上限" (stateless, component-level cap only). The code passes `options.tableBudget` through `degradeOverflowTables` whenever supplied; the streaming controllers simply never supply one. The document's accepted residual risk ("answer 4 张 + 围栏段再多张") is correct but the mechanism is a shared `{remaining}` object, not a different algorithm.
* **FD-MD-007** ("`text_tag` colors restricted to the official 13-color enum") is enforced by a source-scanning test (`channels/src/__tests__/text-tag-colors.test.ts`), not by any runtime function in the codec. `sanitizeFeishuCardMarkdown` does not validate or rewrite `text_tag` colors. The code comments (`process-panel.ts:562`, `:84-86` of PROCESS-PANEL-CONTRACT.md) restate the `grey`→`neutral` rule.
* **FD-MD-008/FD-MD-009** describe the final-truncation `{final:true}` variant and knowledge-image `img_key` rewriting, which live in the adapter/finalizer, not in any of the focus files. The focus files only call `stripLeakedToolCallMarkup(text)` **without** `{final:true}`; `rewriteWhitelistedMarkdownImages` / `selectKnowledgeImagePreviews` / `appendKnowledgeImagePreviews` exist in `codec/markdown.ts` but are invoked by the adapter (`embedWhitelistedKnowledgeImages`) before `finalize`.
* **FD-MENTION-006/007/008** (outbound @ normalization single entry point, `contact.user.batch` verification) are implemented in `codec/mention-normalize.ts` + adapter, not in the focus files. In the streaming path `resolveOutboundMentions` is called exactly twice per finalize: inside `rewriteInlineComponents` **or** `applyInlineSegments` (never both on the same branch), always fail-open.
* **FD-CARD-004 (`pg:1`)** — the code writes `pg: 1` (number) into the callback value and `PERSONAL_GATEWAY_USAGE_NOTICE = '本次调用使用您个人的 AI 网关用量'`.
* **FD-MD-002** says "围栏代码块内的伪表格行不得被误规整，单元格内 `<br>` 必须保留" — code matches, but the `<br>` preservation is conditioned on `isTableRow(line)` (a line starting with `|`), so a `<br>` in a table row that does **not** start with `|` would be converted to a newline.
* The `post` dialect is a **separate** codec (`codec/post-md.ts`) with `<at user_id="…">` (not `<at id=…>`); it must never be mixed with `sanitizeFeishuCardMarkdown` (FD-POST-001).
* `docs/PROCESS-PANEL-CONTRACT.md` documents ~50 lines / ≈1000px and the step sizes; the code constants match exactly (`22`, `50`, `15`, `6`), and the contract's claim that "空档约 6 行/帧、正文活跃偷帧约 15 行/帧" maps to `PROCESS_TIMELINE_IDLE_ROLL_STEP_LINES` / `PROCESS_TIMELINE_ROLL_STEP_LINES`.

---

## 5. HITL cards

Common encoding helpers (`cards/common.ts`):

```ts
withOwner(value, owner)   // value.uid = owner.uid; value.oid = owner.oid
withRouting(value, r)     // if (r.kind && r.kind!=='p2p') value.k = r.kind; if (r.threadId) value.t; if (r.chatMode) value.cm
withNonce(value)          // { _: nonce, ...value, action: `${value.action}#${nonce}` }
```
`withNonce` nonce = `` `${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2,6)}` ``, `actionNonceSeq` cycling mod 1 000 000. Purpose: the Feishu Channel SDK puts the first 128 chars of the serialized `value` into a 12-hour dedup key; the nonce must be first **and** recoverable from the `action` field if the server reorders keys.

Decode entry: `readCardActionValue(value)` (`events/events.ts:101`) accepts object **or** JSON string, then `normalizeCardActionValue` strips the `#nonce` suffix when `value._` matches (`value.action.lastIndex('#')`, suffix equality required). Then `isActionOwner(event, value)` (`adapter/feishu-actions.ts:166`): intersect `{[uid,oid]}` with `{[operator.userId, operator.openId]}`; **any** overlap passes; a card without owner passes (legacy); zero comparable ids on either side → reject (fail-closed).

### 5.1 Approval card (tool-permission style, yes / no)

`cards/hitl/approval.ts`. Actions: `APPROVE_ACTION = 'hitl_approve'`, `REJECT_ACTION = 'hitl_reject'`.

Encode (`approvalButton`):

```ts
const value = withNonce(withRouting(withOwner({
  action,                     // 'hitl_approve' | 'hitl_reject'
  rid: ctx.runId,
  sid: ctx.sessionId ?? '',
  n: Math.max(actionCount, 1), // how many pending tool calls this decision covers
}, ctx.owner), ctx.routing));
themedChip(content, [{ type: 'callback', value }], { variant, hoverTip });
```

Buttons are `interactive_container` chips (not native buttons): `{tag:'interactive_container', width:'auto', height:'auto', corner_radius:'999px', has_border:(variant==='secondary'||'danger'), border_color:'sc_border'|'sc_red_ink', background_style: variant==='primary'?'sc_button':'sc_canvas', padding:'3px 10px 3px 10px', horizontal_align:'center', hover_tips:{tag:'plain_text',content}, behaviors, elements:[md(label,{size:'notation',align:'center'})]}` with `label` = `**<font color='sc_button_text'>通过并继续</font>**` for primary and `ink('拒绝')` for secondary.

Structure:

```json
[ { "tag": "column_set", "element_id": "approval_prompt", "flex_mode": "none",
    "background_style": "sc_yellow", "margin": "8px 0px 0px 0px",
    "columns": [ { "tag": "column", "width": "weighted", "weight": 1, "padding": "8px 12px 8px 12px", "vertical_spacing": "4px",
                   "elements": [
                     { "tag": "markdown", "content": "**<font color='sc_ink'>需要你的审批</font>**  <font color='sc_yellow_ink'>● 待确认 · 1 项</font>", "text_align": "left" },
                     { "tag": "markdown", "content": "<font color='sc_ink'>即将执行 `delete_file`</font>\n<font color='sc_muted'>{\"path\":\"/tmp/x\"}</font>", "text_align": "left", "text_size": "notation" },
                     { "tag": "markdown", "content": "<font color='sc_muted'>确认后会从当前进度继续，不会重新执行已完成步骤。</font>", "text_align": "left", "text_size": "notation" } ] } ] },
  { "tag": "column_set", "element_id": "approval_bar", "flex_mode": "flow", "horizontal_spacing": "6px",
    "horizontal_align": "left", "margin": "6px 0px 0px 0px",
    "columns": [
      { "tag": "column", "width": "auto", "vertical_align": "center",
        "elements": [ { "tag": "interactive_container", "width": "auto", "height": "auto", "corner_radius": "999px",
                        "has_border": false, "background_style": "sc_button", "padding": "3px 10px 3px 10px",
                        "horizontal_align": "center",
                        "hover_tips": { "tag": "plain_text", "content": "按原参数执行，随后从当前进度继续" },
                        "behaviors": [ { "type": "callback",
                                         "value": { "_": "mfa1b2c3", "action": "hitl_approve#mfa1b2c3", "rid": "run_abc", "sid": "sess_1", "n": 1, "uid": "u_1", "oid": "ou_1a2b3c4d5e6f7788", "k": "group", "t": "om_thread", "cm": "topic" } } ],
                        "elements": [ { "tag": "markdown", "content": "**<font color='sc_button_text'>通过并继续</font>**", "text_align": "center", "text_size": "notation" } ] } ] },
      { "tag": "column", "width": "auto", "vertical_align": "center",
        "elements": [ { "tag": "interactive_container", "…": "…",
                        "behaviors": [ { "type": "callback",
                                         "value": { "_": "mfd4e5f6", "action": "hitl_reject#mfd4e5f6", "rid": "run_abc", "sid": "sess_1", "n": 1, "uid": "u_1", "oid": "ou_1a2b3c4d5e6f7788" } } ],
                        "elements": [ { "tag": "markdown", "content": "<font color='sc_ink'>拒绝</font>", "text_align": "center", "text_size": "notation" } ] } ] } ] } ]
```

Description text: `stripMarkdownDecorations(a.description)` or `` `即将执行 \`${a.name}\`` ``; args preview = `JSON.stringify(args, (k,v) => /token|secret|password|authorization|api[_-]?key|credential/i.test(k) ? '***' : v)` truncated to 300 chars; multiple actions are joined with `'\n\n'`; empty list → `'需要你的确认后继续。'`.

Standalone `approvalCardJson(ctx, actions)` = `lightCard([pillLine('审批','sc_yellow', md(muted('有操作需要你确认后才会执行'),{size:'notation'})), ...approvalInlineElements(ctx, actions)], {padding:'10px 14px 10px 14px', spacing:'0px', summary:`需要你的审批 · ${max(actions.length,1)} 项`})` — i.e. `schema 2.0` + `config.update_multi:true` + `config.style.color = CARD_STYLE_COLORS` + `body.padding` and `body.vertical_spacing` + elements at the **body top level** (no root container) so the adapter can `batchUpdate` by `element_id`.

Patches: `approvalPromptPatch(actions)` = `approvalPromptElement(actions)` minus `tag`/`element_id` (a `patchElement` partial is a shallow merge, so those keys must not appear); `approvalDecisionPatch('approve'|'reject')` = `{background_style:'sc_panel', columns: settled columns}` with `● 已通过审批  正在继续执行` / `● 已拒绝审批  正在根据你的决定继续`; `approvalExpiredPatch(text='审批已过期，请重新发起请求。')`.

Multi-round path (`card-stream-interaction.ts:491`): `deleteElement(APPROVAL_BAR_ELEMENT_ID)` (best-effort, no in-process flag dependency) → `patchElement(APPROVAL_PROMPT_ELEMENT_ID, approvalPromptPatch(actions))` → `insertElements('insert_after', APPROVAL_PROMPT_ELEMENT_ID, [approvalBarElement(...)])`. First-round batch insert failure on Duplicate ID falls back to this same path.

Decode (`adapter/feishu-actions.ts:286, :658`):

```ts
} else if ((action === APPROVE_ACTION || action === REJECT_ACTION) && value) {
  const decision = action === APPROVE_ACTION ? 'approve' : 'reject';
  this.runDetached('hitl approval', () => this.handleApproval(event, value, decision, onAction));
  return toast('loading', decision === 'approve' ? '正在提交审批…' : '正在提交拒绝决定…');
}
// handleApproval:
const runId = typeof value.rid === 'string' ? value.rid : undefined;
if (!runId || !chatId) return;
const actionCount = typeof value.n === 'number' && value.n > 0 ? value.n : 1;
await onAction?.({ type:'approval', runId, decision, actionCount,
                   conversation: conversationFromValue(value, chatId),
                   actor: { id: value.oid ?? event.operator.openId, userId: value.uid ?? event.operator.userId },
                   replyKey: event.messageId, delivery: deliveryFromCardValue(value),
                   dedupId: cardActionDedupId(event) });
```

`conversationFromValue(value, chatId)`: `threadId = value.t`; `kind = (threadId || value.k==='thread') ? 'thread' : value.k==='group' ? 'group' : 'p2p'`; `chatMode = value.cm==='group'|'topic'`. `deliveryFromCardValue` reconstructs `{replyMethod:'ephemeral', atSender: value.dat===true, effectiveStreaming:false, ephemeralRecipientId: value.der, ephemeralRecipientIds: normalizeFeishuEphemeralRecipientIds(value.ders)}` when `value.drm === 'ephemeral'`.

After approval the card is settled in place: `resumeAfterApproval(decision, owner)` patches `approval_prompt` with `approvalDecisionPatch(decision)`, deletes `approval_bar`, and patches `progress` with `progressPatch('正在根据你的决定继续…', spinnerKey, stopValue())` then `noteStopAttached()`. `expireApprovalWait()` uses `approvalExpiredPatch()` + `pausedProgressPatch('已暂停 · 审批已过期')`.

### 5.2 Question card (single choice / multi choice / free text / date / time / datetime)

`cards/hitl/question.ts`. Action: `QUESTION_SUBMIT_ACTION = 'question_submit'`. Field-name helpers:

```ts
fieldName('q', questionId[, optionId])  // `q_${safe(qid)}` / `q_${safe(qid)}_${safe(optId)}`
fieldName('other', questionId)          // `other_${safe(qid)}`
safe = v => v.replace(/[^A-Za-z0-9_]/g,'_').slice(0, 18)
NOTE_FIELD = 'note';  OTHER_OPTION_ID = '__other__';  QUESTION_FORM_BODY_ID = 'question_form_body';
```

`questionKind(q) = q.kind ?? (q.options?.length ? 'choice' : 'text')`; wire codes `choice:'c', text:'t', date:'d', time:'m', datetime:'z'` via `kindCode` / `kindFromCode`.

**Encode** (`submitValue`) — the whole question spec is packed into the button `value` so any replica can rebuild the answer from the form values without shared state:

```json
{
  "_": "mfa1b2c3",
  "action": "question_submit#mfa1b2c3",
  "rid": "run_abc",
  "sid": "sess_1",
  "req": "req_42",
  "qs": [
    { "i": "q1", "k": "c", "o": ["yes","no"], "r": true, "m": false, "a": true, "x": 300 },
    { "i": "q2", "k": "t", "o": [], "r": false, "m": false, "a": true }
  ],
  "uid": "u_1",
  "oid": "ou_1a2b3c4d5e6f7788",
  "k": "group",
  "t": "om_thread",
  "cm": "topic"
}
```

Field semantics: `i`=question id, `k`=kind code, `o`=option ids, `r`=`required !== false`, `m`=`allowMultiple === true`, `a`=`allowOther === true || !options?.length`, `x`=`maxLength` (only when set). Owner/routing/nonce are added by `withOwner`/`withRouting`/`withNonce`.

Element generation (`questionElements`), per question:

| case | element |
|---|---|
| prompt | `modelTextSummaryElements(prompt, {titlePrefix: '**'+tone('sc_blue',`${i+1}/${total}`)+'**  ', titleSuffix: required===false ? ' '+muted('（选填）') : '', titleMargin: i===0?'0px':'4px 0px 0px 0px', maxDetailLines:8})` |
| `choice` + `allowMultiple` + ≤4 options | one `checker` per option: `{tag:'checker', name: fieldName('q',qid,optId), checked:false, overall_checkable:true, text:{tag: option.description?'lark_md':'plain_text', content}, checked_style:{show_strikethrough:false,opacity:1}, padding:'4px 0px'}`; when `option.description`, content = `` `**${escapeMarkdownText(stripMarkdownDecorations(label))}**\n<font color='grey'>${escapeMarkdownText(stripMarkdownDecorations(description))}</font>` ``; plus a `checker` named `fieldName('q',qid,'__other__')` labelled `其他` when `allowOther` |
| `choice` + `allowMultiple` + ≥5 options | `{tag:'multi_select_static', name: fieldName('q',qid), type:'default', width:'fill', placeholder:{plain_text, modelPlainText(q.placeholder??'')||'请选择一项或多项'}, required, selected_values:[], options:[…{text:{plain_text,label}, value:optId}, ('其他', '__other__')]}` |
| `choice` (single) | `{tag:'select_static', name: fieldName('q',qid), type:'default', width:'fill', placeholder: modelPlainText(q.placeholder??'')||'请选择一项', required, options:[…]}` |
| `text` | `{tag:'input', name: fieldName('q',qid), placeholder: modelPlainText(q.placeholder??'')||'请输入', required, width:'fill', max_length: q.maxLength ?? (q.multiline?600:200), (q.multiline? {input_type:'multiline_text', rows:3, auto_resize:true, max_rows:6} : {})}` |
| `date`/`time`/`datetime` | tag `date_picker`/`picker_time`/`picker_datetime`; `initial_date`/`initial_time`/`initial_datetime` from `q.initialValue`; placeholder `modelPlainText(q.placeholder??'')||'请选择'`; plus a notation line `时间口径：…` when `q.timezoneHint` |
| `allowOther` (choice only) | a notation hint line + `{tag:'input', name: fieldName('other',qid), placeholder:'请补充你的自定义答案', required:false, width:'fill', max_length:300}` |

Form container (`questionFormElement`):

```json
{ "tag": "form", "element_id": "question_form_body", "name": "question_form_body",
  "direction": "vertical", "vertical_spacing": "12px", "padding": "4px 0px", "margin": "8px 0px 0px 0px",
  "elements": [ /* per-question elements, then: */
    { "tag": "markdown", "content": "<font color='sc_muted'>补充说明（选填，可在上面选项之外补充任何信息）</font>", "text_align": "left", "text_size": "notation", "margin": "8px 0px 0px 0px" },
    { "tag": "input", "name": "note", "placeholder": { "tag": "plain_text", "content": "如有其他想说明的，填在这里…" },
      "required": false, "width": "fill", "max_length": 600, "input_type": "multiline_text", "rows": 3, "auto_resize": true, "max_rows": 6 },
    { "tag": "button", "element_id": "question_submit", "name": "question_submit",
      "text": { "tag": "plain_text", "content": "提交并继续" }, "type": "primary_filled",
      "width": "default", "size": "small", "margin": "8px 0px 0px 0px", "form_action_type": "submit",
      "behaviors": [ { "type": "callback", "value": <submitValue> } ] } ] }
```

`questionInlineElements(request, ctx)` returns `[questionPromptElement(request), questionFormElement(request, ctx)]`; `questionPromptElement` is `{tag:'column_set', element_id:'question_form', flex_mode:'none', background_style:'sc_blue', margin:'8px 0px 0px 0px', columns:[{tag:'column',width:'weighted',weight:1,vertical_align:'center',padding:'8px 12px 8px 12px',elements:[md(`**${ink(escapeMarkdownText(title))}**  ${tone('sc_blue','● 待回答')}`)]}]}` where the title defaults to `'请补充以下信息'` when empty or matching `/^(需要你?|请)(补充|提供)(以下)?(一些|几个)?(基本)?信息[：:]?$/`. The form body's comments note that `form_action_type:'submit'` is mandatory on a native `button` (interactive containers cannot submit), and the standalone `questionCardJson` uses `lightCard([pillLine('提问','sc_blue', md(muted('回答后会从当前进度继续'),{size:'notation'})), ...questionInlineElements(...)], {padding:'10px 14px 10px 14px', spacing:'0px', summary:'需要你补充信息'})`.

Patches / settled states: `questionPromptPatch(request)` = `{background_style:'sc_blue', columns: questionPromptColumns(request)}`; `questionAnsweredElement(responseText)` = `{background_style:'sc_panel', columns: […`● 已收到你的回答` + muted(escapeMarkdownText(truncatePlainText(responseText||'已提交',120)))]}`; `questionExpiredElement(text='问题已过期，请重新发送消息。')` = same skin with `faint('● '+escapeMarkdownText(text))`.
`resumeAfterQuestion(summary, owner)` patches `question_form` with `questionAnsweredElement`, deletes `question_form_body`, then patches `progress` with `progressPatch('正在根据你的回答继续…', spinnerKey, stopValue())`; it deliberately does **not** await the whole chain (resume SSE latency), relying on the shared chain for ordering.

**Decode** (`responseFromQuestionFormValue`, `validateQuestionFormValue`, `questionSpecsFromValue`):

```ts
// questions.ts:480 — spec rebuild, with a legacy array form [id, ...optionIds] still supported
value.qs.flatMap(raw => Array.isArray(raw) && typeof raw[0]==='string'
  ? [{ id: raw[0], kind:'choice', optionIds: raw.slice(1), required:true, multiple:true, allowOther:true }]
  : [{ id: spec.i, kind: spec.k===undefined && optionIds.length ? 'choice' : kindFromCode(spec.k),
       optionIds, required: spec.r===false?false:true, multiple: spec.m===true, allowOther: spec.a===true,
       ...(typeof spec.x==='number' ? {maxLength: Math.trunc(spec.x)} : {}) }]);
```

Per spec:

```ts
const field = formValue[fieldName('q', qid)];
const selectedOptionIds = selectedValues(field).filter(id => id !== '__other__');
for (const optId of spec.optionIds) if (formValue[fieldName('q',qid,optId)] === true) selectedOptionIds.push(optId);
const otherText = typeof formValue[fieldName('other',qid)] === 'string'
  ? String(formValue[fieldName('other',qid)]).trim() : undefined;
answers.push({ questionId,
  ...(selectedOptionIds.length ? { selectedOptionIds: Array.from(new Set(selectedOptionIds)) } : {}),
  ...(spec.kind === 'choice' && otherText ? { otherText } : {}),
  ...(spec.kind !== 'choice' && scalar ? { value: scalar } : {}),
  ...(timezone && ['date','time','datetime'].includes(spec.kind) ? { timezone } : {}) });
const note = typeof formValue['note'] === 'string' ? String(formValue['note']).trim().slice(0,600) : undefined;
return { requestId: value.req, answers, ...(note ? { note } : {}) };
```

`selectedValue` unwraps either a bare string or `{value: string}` (the SDK's shapes for `select_static` / date pickers); `selectedValues` handles `string[]` and `{value: string[]}` (`multi_select_static`). `validateQuestionFormValue` returns `'第 N 个问题选择“其他”时请补充说明'`, `'请完成第 N 个必填问题'`, `'第 N 个问题只能选择一项'`, `'第 N 个问题不能超过 X 个字符'` (default 1000), `'第 N 个问题的日期或时间格式无效'` (regexes `^\d{4}-\d{2}-\d{2}(?:\s+[+-]\d{4})?$`, `^(?:[01]\d|2[0-3]):[0-5]\d(?:\s+[+-]\d{4})?$`, `^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d(?:\s+[+-]\d{4})?$`). `isQuestionSubmit(value) = value?.action === 'question_submit'` (relies on the nonce already being stripped).

Adapter dispatch (`feishu-actions.ts:294`):

```ts
} else if (value && isQuestionSubmit(value)) {
  const validationMessage = validateQuestionFormValue(value, event.action?.formValue ?? {});
  if (validationMessage) return toast('warning', validationMessage);
  this.runDetached('question submit', () => this.handleQuestionSubmit(event, value, onAction));
  return toast('loading', '正在提交回答…');
}
// handleQuestionSubmit: runId = value.rid; timezone = event.action.timezone;
// response = responseFromQuestionFormValue(value, event.action.formValue ?? {}, timezone);
// onAction({ type:'question_response', runId, response, conversation: conversationFromValue(value, chatId),
//            actor: actionActorFromEvent(event), replyKey: event.messageId,
//            delivery: deliveryFromCardValue(value), dedupId: cardActionDedupId(event) })
```

**Ambiguity to flag:** `fieldName` is lossy — it replaces every non-`[A-Za-z0-9_]` char with `_` and truncates `questionId`/`optionId` to 18 chars. Two distinct question ids that differ only after sanitization (or after char 18) collide on the card and the decoded answer is attributed to whichever `spec.i` iterates first. No collision check exists in the code.

### 5.3 Authorize card (bonus HITL)

`cards/hitl/authorize.ts`. `AUTHORIZE_ACTION = 'feishu_authorize'`; `AUTH_DESC_ELEMENT_ID='feishu_auth_desc'`, `AUTH_BUTTON_ELEMENT_ID='feishu_auth_button'`.

Encode: `withNonce(withOwner({ action:'feishu_authorize', ap: provider /* 'feishu'|'meegle'|'iam' */, ...(entry ? { en: entry } : {}) }, owner))` where `entry` = `authorizeEntryOf(authorize)` (IAM: URL `?entry=`; Meegle: `/meegle/authorize/entry/:token`; default: `/feishu/bindings/authorize/entry/:token`).
Button = `themedChip('前往授权', [{type:'callback',value},{type:'open_url', default_url: authorize.url, ...(pcUrl?{pc_url:pcUrl}:{})}], {variant:'primary', hoverTip:'以你的身份授权一次，之后自动继续'})` later stamped with `element_id = AUTH_BUTTON_ELEMENT_ID`. `pcUrl = provider==='feishu' && entry ? feishuInClientUrl(url) : undefined` and `feishuInClientUrl` = `` `https://applink.feishu.cn/client/web_url/open?mode=window&width=640&height=480&url=${encodeURIComponent(url)}` ``.
Complete actions: `authorizeCompletedBatchActions()` = `[{action:'partial_update_element', params:{element_id:'feishu_auth_desc', partial_element: authorizeCompletedDescPatch()}}, {action:'delete_elements', params:{element_ids:['feishu_auth_button']}}]`.
Decode: `} else if (action === AUTHORIZE_ACTION && value) { … if ((value.ap==='iam'||'meegle'||'feishu') && entry) onAction({type:'authorize_entry', provider, entry, actor, dedupId}) … return toast('info', opening) }`.

### 5.4 Personal billing confirmation (bonus HITL)

`cards/hitl/personal-auth.ts`. Actions `personal_auth_approve` / `personal_auth_cancel`; `PERSONAL_AUTH_DESC_ELEMENT_ID = 'personal_auth_desc'`.
Encode: `withNonce(withOwner({ action, req: requestId }, owner))` inside `chipRow([...], '4px 0px 0px 0px', 'flow')`.
Card: `lightCard([pillLine(state.pill, state.color, md('**'+ink('AI网关资源消耗确认')+'**')), {...md(content,{size:'notation'}), element_id:'personal_auth_desc'}, ...(pending|failed ? [personalAuthButtonBar(...)] : [])], {padding:'10px 14px 10px 14px', spacing:'4px', summary:`AI网关资源消耗确认 · ${state.pill}`})`. `STATE_STYLE` maps `pending→已确认/已取消/已失效/处理失败` with `sc_yellow/sc_green/sc_purple/sc_yellow/sc_red`. The whole card is re-sent per state change (no `card_id` update).

---

## 6. Porting notes — every external dependency

"Outside the `feishu/` subtree" = anything imported by the read modules that is not `../…/feishu/…` and not Node built-ins. Grouped by package, with the capability it provides and the replacement cost.

### 6.1 `@agent-runtime/contracts-ts` (workspace package)

| Imported symbol | Imported by | Capability | Replacement difficulty |
|---|---|---|---|
| `stripLeakedToolCallMarkup(text, opts?)` | `codec/markdown.ts` | Removes model-leaked `<tool_call>`/`<function_call>` XML from visible text; exempts code spans/fences; `{final:true}` truncates at the unclosed opening tag; `LEAKED_TOOL_CALL_CONFIDENCE_CHARS = 400` decides "the model is *talking about* the protocol" (releases the hold). | **Hard.** ~200 lines of stateful line/fence scanning with three documented boundary trade-offs (FD-MD-008). Must be ported verbatim; a naive regex strips legitimate documentation. |
| `unclosedLeakedToolCallIndex(text)` | `cards/streaming/streaming-card.ts` | Returns the index of an unclosed leaked tool-call block, or `-1`. Used by `holdUnstableTail` rule 1. | **Hard**, and must stay bit-compatible with the strip function or the typewriter will either freeze or expose protocol literals. |
| `FEEDBACK_REASONS`, `FeedbackRating` | `cards/streaming/feedback.ts` | `FeedbackRating = 'up' \| 'down'`; `FEEDBACK_REASONS` = `{label, value}[]` used to populate the dislike `select_static` and to map a submitted `reason` back to a label. | **Trivial**, but the exact `value` strings must match whatever the downstream feedback sink stores. |
| `HMI_VALUE_KEY = '__hmi'`, `HMI_CONTEXT_KEY = '__hmi_ctx'`, `ResolvedHmiElement` | `cards/streaming/hmi-buttons.ts` | Reserved callback keys for HMI button routing; `ResolvedHmiElement` = `{id, type:'navigate'\|'execute', label, style, icon?, hint?, resolvedUrl?, args}`. | **Easy** (constants + a type). The *semantics* (three-level dispatch: system action → `__hmi` → trigger fallback) live in the adapter, not here. |
| `MAX_ANSWER_SOURCES_PER_RUN = 20` | `cards/streaming/sources.ts` | Caps rendered sources. | **Trivial.** |
| `UserQuestionRequest` / `UserQuestionResponse` / `UserQuestionAnswer` | `cards/hitl/question.ts` | The engine's question contract (`questions[].{id, prompt, kind, options[{id,label,description}], required, allowMultiple, allowOther, multiline, maxLength, placeholder, initialValue, timezoneHint}`, `requestId`, `title`; response `{requestId, answers[{questionId, selectedOptionIds?, otherText?, value?, timezone?}], note?}`). | **Medium** — must be re-declared exactly, because `fieldName`/`responseFromQuestionFormValue` are driven by these fields. |
| `normalizeFeishuEphemeralRecipientIds(value)` | `events/events.ts` | Normalizes the `ders` array into a deduped list of recipient ids for the ephemeral delivery directive. | **Easy.** |
| `personal-auth-store.ts` types (`FeishuRunParticipation`, `GroupAmbientTurn`, `GroupParticipant`) | `cards/hitl/personal-auth.ts` (only `PERSONAL_AUTH_CANCELLED_TEXT`, a local const) | The store is an injected **port** (`savePending`/`takePending`/`deletePending`, PG for durable consent + Redis for pending context); the card file only needs the constant `'已取消本次调用，未启动 Agent 运行。'`. | **Easy for the card; Hard for the flow** (the port's implementations are in `gateway`). |

### 6.2 `@agent-runtime/feishu-cli-ts` (workspace package)

| Symbol | Used by | Capability | Replacement difficulty |
|---|---|---|---|
| `atMentionExactRe(id, flags='gi')` | `codec/markdown.ts`, `codec/post-md.ts` | `` new RegExp(`${AT_MENTION_PREFIX_LOOKBEHIND}@${escape(id)}(?![/A-Za-z0-9_.-])`, flags) ``. | **Easy** but must be copied exactly — the prefix lookbehind is deliberately only `(?<![A-Za-z0-9_])` (so `模块-@ad` matches) and the suffix lookahead deliberately rejects `@/A-Za-z0-9_.-`. |
| `atMentionScanRe()` | `codec/markdown.ts` (`findUnmatchedAtMentions`) | Diagnostic scan for `@token`. | **Easy.** |
| `atAllRe(flags='g')` | `codec/markdown.ts`, `codec/post-md.ts` | `` `${AT_MENTION_PREFIX_LOOKBEHIND}@所有人${MENTION_TOKEN_SUFFIX_LOOKAHEAD}` ``. | **Easy.** |
| `extractFeishuIdCandidates(text, limit=100, exclude?)` | `codec/markdown.ts` | Scans `ou_`/`on_` + 8–40 hex, both `@id` and bare forms; the single source of "shape trust". | **Easy** (~30 lines) but *semantically load-bearing*: FD-MENTION-001 makes this the only allowed implementation. |
| `FEISHU_ID_GROWING_TAIL_RE` | `cards/streaming/streaming-card.ts` | "tail may still grow into a valid `ou_`/`on_` id" test for the typewriter. | **Easy** (one regex) but must stay consistent with `extractFeishuIdCandidates`'s min length of 8 hex chars. |
| `inputContainsLarkCli`, `ASK_AGENT_DISPATCHED_REPLY_PREFIX` | `core/tool-names.ts` → `isImageGenerationTool` (used by `process-panel.ts`) | `isImageGenerationTool(name)` itself is a 1-line pure check (`=== 'generate_image' \|\| endsWith('__generate_image')`); the module's other imports are irrelevant to the streaming path. | **Trivial** — inline the two-line function. |

### 6.3 `@larksuite/channel` (= `LarkChannel` SDK, npm `0.7.1`)

| Symbol | Used by | Capability | Replacement difficulty |
|---|---|---|---|
| `LarkChannel['rawClient']` | `adapter/card-rest-client.ts` | The only network primitive: `rawClient.request({method,url,data})`, `rawClient.im.message.reply({path,data})`, `rawClient.im.message.create({params,data})`. Provides auth (tenant token), base URL, axios error shape (`err.response.status`, `err.response.data.code/msg`). Also `CardActionEvent`, `NormalizedMessage`, `CommentReply`, `FetchedComment` types + `normalize()` in the inbound path. | **Medium.** `CardRestClient` is a thin wrapper — replacing `rawClient.request` with your own HTTP client is mechanical. But the error contract matters a lot: `feishuErrDetail`, `isTransientCardIdInvalidError`, `isInvalidMentionResourceError`, `isCardContentRejectedError` and `cardkitErrorCode` all read `err.response.data.code` / `err.message` patterns (`code=300309` **and** `code: 300315` both appear in production), and `assertOk` needs the raw `{code,msg}` body (the SDK does not throw on business-code errors; it returns them). |
| `NormalizedMessage` / `CardActionEvent` / comment types | `events/events.ts`, `adapter/feishu-actions.ts` | Inbound normalization (mentions, resources, merge_forward expansion, `raw` passthrough with `includeRawEvent:true`). | **Hard.** `mapInboundMessage` reads `sdkMsg.raw` for fields the SDK does not surface (`event_id`, `sender.sender_id.user_id/union_id`, `tenant_key`, native `message.mentions[].mentioned_type`). A port must supply an equivalent raw event. |

### 6.4 Node built-ins / runtime globals used

`setTimeout` / `clearTimeout` (with `.unref?.()` — optional-chained, so a runtime without it still works), `Date.now()`, `Math`, `JSON`, `URL`, `encodeURIComponent`, `Buffer.byteLength` (only in `post-md.ts` and the two control-plane cards), `Intl.DateTimeFormat` (only in `theme/format.ts`, not the streaming path). **No `fs`, no `crypto`, no `process`** inside the focus modules.

### 6.5 `ioredis`

**Not imported anywhere in `feishu/`.** `packages/channels/package.json` does not list it; `core/delivery-transport.ts` explicitly documents "本包不依赖 ioredis / infra". Redis enters only through injected ports:

* `RunCardStore` (`core/run-card-store.ts`): `save(runId, mapping)`, `get(runId)`, `claimExpired(scope, nowMs, limit?)`, `clearExpiry(runId, scope)`. `RunCardMapping` carries `{cardId, messageId, lastSeq, pausedText, interactionKind, receiveId, replyMessageId, authButtonPresent, activeElapsedMs, processInserted, processSnapshot, personMentionIds, botMentionIds, expiresAt?}`. **This is the whole cross-replica reattach capability** — without it you get same-process reattach only and fall back to a new card.
* `personalAuthStore` (PG + Redis) for the billing-consent flow.
* `ScheduleAuthCardStore`, `FeedCardStore` (sibling features).

Porting verdict: Redis is **optional-but-load-bearing**. Stub `RunCardStore` with a `Map` for a single-process runtime; implement `claimExpired` as a no-op sweep if there is no cross-replica expiry patrol.

### 6.6 Other `core/` (same package, outside `feishu/`) dependencies

| Import | Used by | Capability | Replacement difficulty |
|---|---|---|---|
| `core/message.ts` — `OutboundMessage`, `ProcessUpdate`, `ThinkingTurn`, `TodoItem`, `ApprovalPrompt`, `QuestionPrompt`, `ChannelConversation`, `DeliveryDirective`, `MentionedUser`, `QuotedMessageRef`, `prependQuotedContext`, `FEISHU_DOC_COMMENT_CHANNEL` | almost every stream file, `codec/render.ts`, `events/events.ts` | The channel-neutral envelope. Pure data + one string helper. | **Easy** (types) — but they define the frame vocabulary (`streaming`, `final`, `placeholder`, `process`, `thinking`, `personIds`, `stopping`, `reattach`, `closeCard`, `appendChips`, `discardCard`, `questionAnswered`, `approvalAnswered`, `interactionFailed`, `images`, `charts`, `sources`, `relatedQuestions`, `buttons`, `usesPersonalGateway`, `modelFallback`, `isIncomplete`, `isStopped`, `quotedPrompt`, `delivery.effectiveStreaming`) that the whole lifecycle is built on. |
| `core/observability.ts` — `recordObservedEventInTrace(traceId, name, meta)` | `card-stream-base.ts` (card-create degradation) | Fail-open observability emit; imports `agent-observability-sdk` + `@agent-runtime/internal-shared-ts`; gated by `process.env.OBSERVABILITY_PLATFORM_ENDPOINT`. | **Easy to stub** — replace with a `logger?.info(...)`; it is called exactly once in the focus modules. |
| `core/model-fallback-copy.ts` — `formatModelFallbackNotice`, `formatModelFallbackLiveNotice`, `mergeHostNotices`, `encodeModelFallbackCallback`, `ModelFallbackNoticeInput` | `cards/streaming/feedback.ts` (re-exported) | 53 lines of pure text/JSON encoding: live notice `'模型已降级：A → B'` style, terminal notice, `mergeHostNotices(...)` joined by `' · '`, callback codec `` `${from}>${to}` ``. | **Trivial — port verbatim.** |
| `core/tool-names.ts` — only `isImageGenerationTool` | `cards/streaming/process-panel.ts` | Two-line pure predicate. | **Trivial** (inline it; do not port the file's `feishu-cli-ts` import). |
| `core/personal-auth-store.ts` — only `PERSONAL_AUTH_CANCELLED_TEXT` | `cards/hitl/personal-auth.ts` | One string constant + port interfaces. | **Trivial** for the card. |

### 6.7 What is genuinely *not* replaceable cheaply

Ranked by porting risk:

1. **CardKit's own server behavior.** Every rule in `holdUnstableTail`, the prefix-monotonicity contract of `updateElementContent`, the `300309`/`200850`/`300315`/`300302`/`108002`/`230099`/`200570` error taxonomy and the `update_multi:true` requirement are all *observed properties of the Feishu server*. They cannot be derived; they must be carried over as-is. The code comments date two production incidents (2026-08-19 streaming-closed retry storm; 2026-08-20 table-overflow dead letter) that justify the guards.
2. **`stripLeakedToolCallMarkup` + `unclosedLeakedToolCallIndex`** — a matched pair with documented boundary semantics; port both or neither.
3. **The `feishu-cli-ts` mention regexes** — five small pure functions, but the invariants (prefix lookbehind, suffix lookahead strictness, shape trust min length) are enforced by source-scanning guard tests in the original repo.
4. **`RunCardStore`** — needed for cross-replica resume; a `Map` stub is acceptable for a single-process port.
5. **The upstream `NormalizedMessage` raw-event fields** (`event_id`, `sender_id.user_id/union_id`, `tenant_key`, native bot mentions) — if your target runtime's inbound event lacks them, `senderType` normalization and bot detection degrade silently.

### 6.8 Nothing else

No other external package appears in the read modules: no `axios` (the SDK owns it, except `feishuErrDetail` reading its error shape), no `pg`, no ORM, no engine SDK (`@agent-runtime/core-ts` / `sdk-local-ts` / `engine-core`) — those live on the *producer* side of the frames, never inside the renderer.

---

## 7. Pure vs impure — per-file verdict

Legend: **PURE** = no I/O, no timers, deterministic given inputs → port verbatim. **STATEFUL** = in-memory state machine only (no I/O), portable but needs a lifecycle owner. **IMPURE** = does network I/O, timers, env, or host services → must be rewritten against the new runtime.

### `feishu/codec/`

| File | Verdict | One-line reason |
|---|---|---|
| `codec/markdown.ts` | **PURE** | All 799 lines are string→string transforms (`sanitizeFeishuCardMarkdown`, table/degrade/divider normalizers, mention & citation renderers); only external calls are the pure `contracts-ts`/`feishu-cli-ts` helpers. |
| `codec/post-md.ts` | **PURE** | Pure codec for `post` `md`: transform, @ rendering, `postMdContent`, `boundedPostMdContent` (uses `Buffer.byteLength`, no I/O). |
| `codec/render.ts` | **PURE** | `renderCard`/`renderToFeishu` only call pure builders (`inlineBodyElements`, `lightCard`, `cardHeader…`). |
| `codec/inline-card-elements.ts` | **PURE** | Fence scanner / validator / mask / segment parser / deep sanitizer — all string and JSON manipulation. |
| `codec/mention-normalize.ts` (read only for its type) | **IMPURE** | `resolveOutboundMentions` calls `contact.user.batch` through the injected client and keeps a module-level cache; the type `OutboundMentionResolution` is pure. |

### `feishu/cards/`

| File | Verdict | One-line reason |
|---|---|---|
| `cards/common.ts` | **PURE** | Only `withNonce` mutates module-level `actionNonceSeq` (a counter); everything else is deterministic element/text helpers. |
| `cards/model-text.ts` | **PURE** | `stripMarkdownDecorations` / `modelPlainText` / `modelInlineMarkdown` / `modelTextSummaryElements` are pure string→element transforms. |
| `cards/theme/tokens.ts` | **PURE** | Constant color tables. |
| `cards/theme/primitives.ts` | **PURE** | Pure element builders (`ink`/`muted`/`tone`/`md`/`pill`/`themedChip`/`panel`/…). |
| `cards/theme/shell.ts` | **PURE** | `themedCard`/`themedRoot`/`lightCard`/`lightCardConfig` stringify plain objects. |
| `cards/theme/format.ts` | **PURE** | `Intl.DateTimeFormat` only — no ambient time reads except when the caller passes `nowMs`. |
| `cards/index.ts` | **PURE** | Re-export barrel. |
| `cards/streaming/streaming-card.ts` | **PURE** | `buildStreamingCardJson` + `holdUnstableTail` are pure string/JSON functions (imports two pure helpers from the external packages). |
| `cards/streaming/progress.ts` | **PURE** | Element/patch builders. |
| `cards/streaming/process-panel.ts` | **PURE** | Markdown/element builders + `advanceProcessTimelineWindow` windowing math. |
| `cards/streaming/sources.ts` | **PURE** | Element builders + URL/title normalization. |
| `cards/streaming/hmi-buttons.ts` | **PURE** | Element builders. |
| `cards/streaming/feedback.ts` | **PURE** | Element/JSON builders; also `appendCardBodyElements` / `replaceCardBodyElement` (pure JSON edits, no API call). |
| `cards/streaming/related-questions.ts` | **PURE** | Element builders. |
| `cards/streaming/media.ts` | **PURE** | Element builders + `sanitizeFeishuCardMarkdown` for the chart fallback. |
| `cards/streaming/direct-card-extras.ts` | **PURE** | Composes existing pure builders. |
| `cards/hitl/approval.ts` | **PURE** | Card + patch builders; `Date`-free. |
| `cards/hitl/question.ts` | **PURE** | Card builders **and** the encode/decode (`submitValue` / `responseFromQuestionFormValue` / `validateQuestionFormValue`). |
| `cards/hitl/authorize.ts` | **PURE** | Card builders + URL parsing; `new URL()` is deterministic. |
| `cards/hitl/personal-auth.ts` | **PURE** | Card builder + one constant. |

### `feishu/stream/`

| File | Verdict | One-line reason |
|---|---|---|
| `stream/card-throttler.ts` | **STATEFUL** | Pure timer-based scheduler; needs a working `setTimeout`/`clearTimeout` and `unref` (optional-chained). |
| `stream/wait-escalation.ts` | **STATEFUL** | Two `setTimeout`s + arm/disarm; no I/O. |
| `stream/card-errors.ts` | **PURE** | Regex classification of error messages. |
| `stream/retry.ts` | **STATEFUL** | `withRetry`/`sleep` wrap `setTimeout`; no I/O beyond awaiting the injected promise. |
| `stream/answer-body-controller.ts` | **IMPURE** | Calls `transport.updateElementContent` / `patchElement` / `insertElements`; holds the typewriter high-water state and the mention allowlist; the only import of `mention-normalize` is a type. |
| `stream/progress-bar-controller.ts` | **IMPURE** | Writes `progress`/`progress_status`/`stop` through `transport`; owns timers and the `stopping` state machine. |
| `stream/process-panel-controller.ts` | **IMPURE** | 1206 lines of scheduler + `transport` writes for `process*`; keeps the append-only timeline, todo timing and all throttle timers. |
| `stream/final-segments-appender.ts` | **IMPURE** | Issues `insertElements` for charts/images/sources/chips/feedback/authorize and tracks `dividerInserted`/`feedbackBarInserted`. |
| `stream/card-authorization.ts` | **IMPURE** | Authorization state machine + `transport` writes + `drain()`. |
| `stream/card-stream-base.ts` | **IMPURE** | Owns the transport, the serial chain, the mailbox, `createCard`/`sendCardMessage`, sequence and the breaker; only `recordObservedEventInTrace` touches a host service. |
| `stream/card-stream-interaction.ts` | **IMPURE** | Pause/resume/expire orchestration for question/approval, all through `transport`; imports the base class. |
| `stream/card-stream.ts` | **IMPURE** | `finalize`/`reattach`/`discard` orchestration; `finalize` performs 10+ `transport` calls and the typewriter settle wait. |

### `feishu/adapter/` and `feishu/events/`

| File | Verdict | One-line reason |
|---|---|---|
| `adapter/card-rest-client.ts` | **IMPURE** | The network boundary: every method issues an HTTP request through the SDK `rawClient`, plus `sleep`-based retries and RTT logging. |
| `adapter/feishu-adapter-outbound.ts` (read selectively) | **IMPURE** | Frame dispatcher: owns `cardStreams`, `finalizedKeys`, image upload, feed cards, `RunCardStore` (Redis) and the bot-handoff post; `send()` is the lifecycle entry point. |
| `events/events.ts` | **PURE (map functions) / type-dependent** | `readCardActionValue`, `normalizeCardActionValue`, `conversationFromValue`, `deliveryFromCardValue`, `relatedQuestionMessage`, `mapInboundMessage`, `cardActionDedupId`, `cardActionToken` are deterministic functions over SDK objects — no I/O. They only *type*-depend on `@larksuite/channel`, so they port as long as the inbound event shape is preserved. |
| `adapter/feishu-actions.ts` (read for decode only) | **IMPURE** | `handleCardAction` performs side effects: `runDetached` background work, `replaceActionCard` (whole-card update via callback token), `sendFallbackActionCard`, and dispatches `onAction`/`onMessage`. |

### Porting order suggestion

1. Port `cards/theme/*`, `cards/common.ts`, `cards/model-text.ts` (pure, zero deps).
2. Port `codec/markdown.ts` + `codec/inline-card-elements.ts` + `codec/post-md.ts` with the two `@agent-runtime` helper modules inlined (`stripLeakedToolCallMarkup`, `unclosedLeakedToolCallIndex`, the five mention regexes, `extractFeishuIdCandidates`, `FEISHU_ID_GROWING_TAIL_RE`, `FEEDBACK_REASONS`, `HMI_*` keys, `MAX_ANSWER_SOURCES_PER_RUN`, the `UserQuestion*` types, `normalizeFeishuEphemeralRecipientIds`).
3. Port all `cards/streaming/*` and `cards/hitl/*` (pure once step 2 is done).
4. Rewrite `FeishuCardTransport` against the target HTTP client, keeping `assertOk` semantics (`code` must be a number and `=== 0`), the retry delays and the four error classifiers.
5. Port `stream/*` controllers unchanged, injecting the new transport plus a `CardStreamLogger`.
6. Rebuild `adapter/feishu-adapter-outbound.ts`'s frame dispatch and `ensureStream`/`reattachForResume`/`reattachForQuestion`/`reattachForApproval`, stubbing `RunCardStore` with an in-process `Map`.
7. Rebuild the inbound decode (`events.ts` + `feishu-actions.ts`) against the target runtime's card-callback event shape, preserving `value` semantics exactly (nonce, `rid/sid/cid/n/req/qs/k/t/cm/uid/oid/drm/der/ders/dat/nr/hn/pg/mf/tr`).
