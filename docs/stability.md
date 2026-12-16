# Stability: what the channel does while Feishu is refusing it

`docs/performance.md` is about speed when everything works. This file is about the other half: what the
plugin does when the API stops answering, when the socket drops, when a pass takes longer than its own
period. The failure mode worth measuring there is not an error — it is a **rate**. A retry loop that
keeps hammering the endpoint refusing it turns a rate limit into a longer rate limit, and a network
outage into a stream of doomed requests; and two passes of one sweep running at once read the same data
twice and can each write the same field.

Everything below is measured with `npm run faults`, which holds a fault against the **real**
`ReplyManager` at the production cadence (100 ms pushes) while content keeps arriving. Nothing is mocked
except Feishu's answers.

```bash
npm run faults                    # ~8 s: five fault scenarios and one burst
npm run faults -- --json /tmp/f.json
```

## 1. A refused card was retried ten times a second

The frame cadence is driven by **content**: every delta arms a write 100 ms out. Content does not know
the API is refusing, so while a card was being refused the channel kept making ten HTTP attempts a
second at the very endpoint that was refusing it.

Measured by `npm run faults`, with the pre-round behaviour reproduced by putting the old schedule back
(`nextPushBackoff` returning the cadence, and the disconnected branch keeping its own):

| scenario | before | after | holding at the end |
|---|---|---|---|
| rate limited (`99991400`) | 10.0 attempts/s | **2.7 attempts/s** | 100 ms → 800 ms |
| server error (500) | 10.0 attempts/s | **2.7 attempts/s** | 100 ms → 800 ms |
| network timeout (`ETIMEDOUT`) | 10.0 attempts/s | **2.7 attempts/s** | 100 ms → 800 ms |
| disconnected (`连接尚未就绪`) | 2.7 attempts/s | 2.7 attempts/s — **unchanged** | 800 ms |
| flapping (every other write refused) | 19.3 attempts/s, holding 0 ms | 19.3/s, holding 0 ms — **unchanged** | — |

The last two rows are the point of the exercise as much as the first three. The disconnected branch
already had this schedule — it is why a 3 s window there never showed ten attempts a second — and the
flapping row is the guarantee that the rule cannot make a *working* connection slower: one accepted
write resets the delay to the cadence, so a connection that is half-refusing keeps streaming at full
rate.

The fix is a **consecutive-failure backoff** shared by every refusal path: the delay doubles from the
cadence in force (100 ms) to a 2 s ceiling, and **one accepted write resets it to nothing**. It is the
schedule the disconnected-channel path already used; it is applied to every refusal now instead of to
that one signature.

Levers and reasons, all in `lib/bridge/reply/index.js`:

- **The delay must stick.** `arm` is idempotent while a timer is pending, which is exactly what makes a
  content-driven cadence respect a backoff instead of overwriting it with a fresh 100 ms.
- **It cannot delay the terminal card.** `finish` writes the finished card directly through CardKit and
  `drain` clears the pending timer first, so no reader waits for a backed-off frame to learn the turn
  ended.
- **The recovery delay is a remainder, not a penalty.** A frame that arrives while a backed-off timer is
  pending waits out what is left of it; the fault suite prints the delay being held so the observed
  recovery (tens of milliseconds here) is readable as a sample of a bounded schedule rather than as a
  claim that recovery is instant.

Pinned by *a refused card slows its retries down, and the first accepted write puts them back* in
`scripts/stream/tail.mjs` — which also asserts the schedule **grows** rather than settling at a fixed
polite interval. Removing the backoff makes it fail with 12 attempts in 1.2 s against a bound of 7.

## 2. A sweep whose pass outlived its interval ran twice at once

Three `setInterval`s in `index.js` keep a group in line with its session: the archive sweep (25 s, in
memory), the name sweep (60 s, **one live read per group**) and the orphan sweep (10 min, one roster
read per group, the only one that destroys a chat). Each was a bare interval calling its pass and
dropping the promise — which assumes a pass always finishes inside its own period, and that assumption
holds for exactly one of the three by arithmetic rather than by margin:

- the name sweep paces its reads by 150 ms, so a pass costs about `150 ms × groups`;
- at the 36 groups this deployment's own notes cite, that is 5.4 s inside a 60 s period;
- at roughly **400 groups a pass *becomes* the period**, and every tick after that starts another pass
  on top of the one still running — the same reads twice, and two passes each free to write a rename
  for the same group.

Two changes, both small:

1. **The sweeps moved to `lib/bridge/groups/sweeps.js`**, which starts a pass only when the previous one
   has finished and *skips* the tick otherwise — not queues it. Skipping is right because a pass is
   idempotent and re-reads live state: the tick after a slow pass works from newer facts than a queued
   duplicate would. `unref` is kept, so a sweep never holds the Host's process open.
2. **The `minAgeMs` skip moved above the pacing delay** in `reconcileNames`. A group whose name was
   written moments ago is not read at all, and paying 150 ms of pacing for it was the pass's cost
   multiplied by every group that was never going to be touched — which is the other half of why a pass
   could get long enough to overlap itself.

Pinned by *a sweep whose pass is still running is not started again* and *a skipped tick costs nothing,
and a failed pass does not stop the sweep* in `scripts/groups/rename.mjs`, driven at a 20 ms period so
the overlap is exercised in milliseconds rather than minutes.

## 3. What was checked and left alone

| path | measured | why it stays |
|---|---|---|
| a disconnected channel (`连接尚未就绪`) | already backed off to the same 2 s ceiling before this round | the one signature that had the rule; it is now simply the general one |
| a sequence desync (`300317`) | 3 jumps, then it stops re-arming and files one `card.unreachable` | bounded by construction — a jump is a *recovery*, not a retry |
| a duplicate `element_id` (`300301`) | one re-arm, then a patch | adopting a leftover slot is the fix, not a retry |
| a write in flight | depth two, one pending frame, no queue growth | a deeper queue is how a card falls further behind each round trip |
| the streaming-mode-closed rebuild (`300309`) | one whole-card `updateCardFull`, then normal cadence | the rebuild either works or is logged; it does not repeat |
| HITL waits and card clicks | timeouts on the wait, clicks answered off the chat queue | a click that waits behind a message handler spends the 3 s callback budget |
| the `/` panel publisher (`lib/publish-queue.js`) | serialised, join-or-queue, rejection never left in the chain | unbounded queueing would need callers faster than a human, and the only ones are commands |
| per-conversation maps, card store, tool arguments | bounded or deleted at `turn/end`; 90-turn soak plateaus | see `docs/performance.md` §7 |
| a burst of messages across many chats | **20 conversations opened at once → 20/20 cards, peak 20 calls in flight**, all open in 14 ms against the fake | there is no concurrency cap, in this plugin or in the vendored SDK, and the measurement says the number is simply the number of conversations starting together — a deployment bounds that long before the API does. Adding a global pool would delay the first reply of every conversation to protect against a burst nothing has shown to be a problem |

**Not investigated, and worth saying so:** the Host's own behaviour when this plugin's `apply()`
throws, and Feishu's real rate-limit headers (the plugin classifies `99991400` by message text like
every other error — there is no `Retry-After` handling because the vendored SDK does not surface the
header to this layer).
