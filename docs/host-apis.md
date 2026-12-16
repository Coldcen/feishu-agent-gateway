# The host APIs this channel depends on

Everything in this file was read out of the DSH application bundle, not guessed. The point of writing it
down is that **a host API is not versioned from this side**: an upgrade can rename a method, tighten a
transition or change an event's payload, and this plugin will keep running while quietly doing the wrong
thing. A card that stops updating, a goal chip that shows a phase nobody set, a queue row that cannot be
steered — all of those have happened here, and each one took a session of reading to explain.

Re-verify after an upgrade:

```bash
node scripts/asar.mjs grep "goalChangeRef"                 # the goal change payload
node scripts/asar.mjs cat  dsh/node_modules/@deepseek-ai/dsh-goal/lib/index.js
node scripts/asar.mjs list "session-controller"
```

`--asar <path>` (or `DSH_ASAR`) points the tool at another installation. See `scripts/asar.mjs` for how an
asar is laid out.

---

## `sessionController`

Injected as `sessionController`. The methods this channel calls:

| Method | Called for | Notes |
|---|---|---|
| `prompt(request)` | sending a message, a retry, a queued follow-up | Rejects empty content **before** validating the agent and attachments, so an empty prompt is a cheap failure |
| `cancel(request)` | the stop button, `/stop` | Synchronous |
| `updateQueue(request)` | 插话 / 删除 on the queue block | `request.action.kind` is `edit` or `steer`; see below |
| `resolveAgent(sessionId)` | finding the live agent for a session | Returns a discriminated result, not a throw |
| `inspect(sessionId, signal)` | `/status` | |
| `list(...)` | the session picker | |
| `projections` | reading a session's derived state | The goal projection is read through this; see below |

### `updateQueue` is the one with rules

```
action.kind = 'edit'   content must be text-only   →  QUEUE_EDIT_NON_TEXT
                       content must be non-blank   →  gateway/bad-request
action.kind = 'steer'  only when target === 'next-turn' and the agent is running
                                                   →  session/steer-unavailable
```

**That second rule is why the queue block's chips are conditional.** 插话 is offered only while the turn
can still take a steered message — a chip that always renders would offer a gesture the host refuses, and
the reader's only evidence would be a toast. `lib/bridge/reply/blocks/queue.js` reads `state.running` for exactly this, and the card builder only offers the chip when it is true.

---

## `goals`

Injected as `goals`. **Every mutation takes a compare-and-swap `ref`**, and that is the single most
important fact about this service.

### The `ref`

```js
ref = { id: 'goal-<uuid>', revision: 1 }
```

`expectCurrent` compares **both** fields against the current goal:

```js
if (ref.id !== current.id || ref.revision !== current.revision)
  throw new GoalError(`stale goal ref ...`, 'GOAL_STALE_REVISION');
```

So a click that carries a `ref` read before a change **fails loudly** rather than mutating the wrong
revision. `lib/cards/goal.js` carries the ref in the chip's callback value, and the click handler passes
it straight through — which is why the chip has to be redrawn after every change, or the second click
reports a stale ref.

### Methods

| Method | From | Effect |
|---|---|---|
| `get(agent)` | any phase | A **fresh view**, or `undefined` when there is no goal |
| `create(agent, request)` | none, or `complete` | Creates and arms; otherwise `GOAL_ALREADY_EXISTS` |
| `edit(agent, ref, request)` | any | Objective and/or `maxGoalRounds`; **does not change phase** |
| `pause(agent, ref)` | `active` | → `paused`, and **disarms** automatic continuation |
| `resume(agent, ref)` | `active`/`paused`/`blocked` | → `active`, arms. Throws if already active+armed, or if `roundsStarted >= maxGoalRounds` |
| `complete(agent, ref)` | — | → `complete` |
| `block(agent, ref, reason)` | — | → `blocked` |
| `clear(agent, ref)` | — | Writes a tombstone |
| `disarm(agent)` | any | **Process-local only**: changes no phase and no revision |

`get()` throws `GOAL_AGENT_NOT_LIVE` when the agent is not the registry's live instance for that id —
identity, not a matching id. So a goal read for a session whose agent has gone is an error, not an empty
goal.

### The view

```js
{
  id, revision, objective, phase, maxGoalRounds,
  roundsStarted, createdAt, updatedAt,
  activation: 'armed' | 'disarmed',      // process-local, present only in get()
}
```

`phase` is one of `active | paused | blocked | complete`.

**`activation` is not durable.** It lives in the service's runtime state and is not part of a
`goal/change` payload, so after a restart a goal is `disarmed` until someone resumes it — which is what
`disarm`'s docstring says it is for ("remove process-local continuation authority"). The chip renders it,
and `lib/cards/goal.js` treats a missing activation as unknown rather than guessing.

---

## `goal/change`

The durable event. A **full post-mutation snapshot**, appended to the session:

```js
{
  kind: 'goal/change',
  version: 1,
  operation,          // 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'block' | 'clear'
  goal: { id, revision, objective, phase, maxGoalRounds },
  roundsStarted, createdAt, updatedAt,
}
```

`operation: 'clear'` is the exception: it carries no `goal`, and instead a tombstone

```js
{ cleared: { id, revision }, clearedAt }
```

`goalChangeRef(change)` in the service is the authority for this shape:

```js
change.operation === 'clear' ? change.cleared : { id: change.goal.id, revision: change.goal.revision }
```

**Both branches have to be handled.** A reader that assumed `change.goal` would throw on every clear —
and a clear is what a completed-then-dismissed goal looks like, so it is not a rare path.

There is also a **live** agent event, `goal/changed`, carrying `{ change: { operation, ref, goal? } }`.
The durable `goal/change` is the one this channel replays from; the live one is what makes the chip move
without waiting for a projection read.

---

## The durable events this channel consumes

| Event | Used for |
|---|---|
| `turn/start`, `turn/end` | opening and settling the reply card; `turn/end` carries the outcome |
| `assistant/attempt`, `assistant/message` | the streamed answer, and the whole-text safety net |
| `agent/assistant-stream` | deltas — the typewriter's input |
| `tool/call`, `tool/result` | the panel's timeline; `result` finds its call **by id** |
| `goal/change` | the goal strip |
| `agent/inbox/spliced` | the queue block |
| `workspace/changes` | the 改动 section |
| `compaction/prune` | a pause that is explained rather than looking like a hang |
| `session/event`, `session/title` | session lifecycle and the card header |

**Event payloads are not versioned**, and this channel reads them structurally (optional chaining
throughout). That is deliberate: a missing field costs one line of a card, where a throw costs the card.
The one place that is *not* true is `goal/change`'s `clear` branch, which must be handled explicitly —
an absent `goal` there is the payload's meaning, not a missing field.

---

## Card constraints

These are Feishu's, not the host's, and they are what most of `lib/bridge/reply/` exists to stay inside.
The full spec is in [`upstream-cardkit-spec.md`](./upstream-cardkit-spec.md); the four that shape the code:

1. **Five levels of container nesting**, no more. `lib/cards/process.js` composes the panel within it, and
   a test asserts the assembled card is legal rather than trusting the composition.
2. **`streaming_mode` closes itself after ten minutes**, and every element write, pace update and content
   write is then refused with `300309`. `lib/bridge/reply/outcome.js` reads that as *rebuild the card
   whole*, because a full card update needs no streaming mode.
3. **A card has a 30 KB ceiling** (`200860`), which is why the answer is bounded by bytes rather than by
   characters — a Chinese reply is three bytes per glyph, and a character budget that is fine in English
   blows the ceiling in Chinese.
4. **`sequence` is a shared high-water mark.** CardKit compares every write against the card's own mark
   (`300317`), and any other writer moves it — a second instance, an operator with the API, a restarted
   plugin whose counter began at zero. The counter cannot be read, so the only recovery is to jump ahead
   by a margin nothing plausible crosses (`SEQUENCE_DESYNC_STEP` in `lib/bridge/reply/index.js`).

### Pacing

`print_step` characters every `print_frequency_ms`, with `print_strategy: 'delay'`. **Both halves of the
fraction move** — see `lib/bridge/reply/pacing.js`. A step alone cannot go below one character per tick,
so a model slower than ~33 characters a second cannot be matched by any step, and the display drains the
buffer after every frame: burst, pause, burst.
