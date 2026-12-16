# Performance: what was measured, what was changed, what was left alone

Everything in this file is a number measured on this machine with `npm run perf`, not an estimate. Two
rules were followed because the alternative is a file full of plausible-looking lies:

- **Nothing is called a bottleneck without a profile.** Several candidate hot paths in this repository
  (the panel rebuild, the store flush, the per-frame card write, the sanitizer at the answer sizes this
  plugin actually allows) turned out to be negligible or bounded when measured; they are listed at the
  bottom with their numbers so the next person does not re-investigate them.
- **A change is only kept if an A/B run says it helped.** The rig is a copy of the tree under `/tmp`
  with one change reverted, measured alternately so a slow machine moment cannot be mistaken for a
  regression. Where a change was too small to show through the noise, it is not in this document.

## 1. How to reproduce

```bash
npm run perf                      # the whole bench, ~1.5 s
npm run perf -- --only "turn ·"   # one group: sanitize, turn, frame, store, live record, import
npm run perf -- --json /tmp/b.json
npm run perf:latency              # one turn end to end, milliseconds from arrival (§7)
```

The bench reports **CPU milliseconds** (`process.cpuUsage`) for the hot paths and wall milliseconds
only where a timer *is* the work (the store's flush). CPU time is the number that decides whether a
turn makes the app stutter; wall time on a synthetic delta stream is mostly the sleeps that keep the
stream realistic.

**A single run is not evidence.** Sub-millisecond numbers on a busy laptop move by 2–3× between runs —
the 40-tool frame below has been measured at both 0.022 and 0.060 cpu ms, and the streamed turn between
9 and 24 — so a change is only believed when the A/B rig agrees across repeated samples. The turn row is
the load-sensitive one, because it drives real timers: at a load average of 6 the coalescer fits more
frames into the same wall time and the CPU follows. The rows that drive no timers — sanitize, store,
import — stay put, which is how a loaded machine is told apart from a regression. The numbers in this
file that are worth trusting on their own are the ones with a 5× or 30% margin; the ones in the declined
table are order-of-magnitude statements, which is all they need to be.

The startup row is measured in a **child process**, because either module is already in the parent's
cache and an in-process import would time a hash lookup.

## 2. Startup: the vendored SDK is now loaded on demand

| | entry module (`index.js`) import |
|---|---|
| before (static SDK import) | 164.6 / 171.9 / 171.6 ms |
| after (lazy) | 32.8 / 34.0 / 33.9 ms |

`lib/lark.js` and `lib/bind.js` each had one static import of `vendor/larksuite-channel.js` — the
whole vendored tree, axios and ws and protobufjs and `qs` under it. `lib/lark.js` alone measured
**135.9 ms** to import against 5 ms for everything else this plugin loads, i.e. 82% of the app's cost
of mounting the channel, paid on the main thread before any window is drawn.

Neither module needed it yet. The plugin is deliberately resident with **no credentials** (that is the
only ordering in which the settings form that fills them in can be reached), `start()` returns at its
`hasCredentials` guard, and `registerApp()` only runs after someone clicks 「扫码绑定」 and scans a
code. Both imports are now `await import(...)` at the point of use: the first connect, and the first
bind attempt. Neither path is latency-sensitive — a connect is a handshake that is already async and
already has a 20 s ceiling.

Two details are load-bearing and are the reason this is not a two-line change:

- **`build()` stays synchronous.** `start()` sets `this.channel` inside it, and a competing `start()`
  relies on finding that field set. Two settings reconciles can overlap — the 300 ms debounce in
  `lib/wiring/lifecycle.js` collapses a burst, it does not serialise a slow `connect()` against a
  later write — so an `await` between the `this.channel ?? ...` check and the assignment would build a
  **second websocket** for one app, which Feishu answers by splitting delivery between them. The one
  await this needed (loading the SDK) is therefore taken in `start()`, *before* the check, and the
  check is repeated after it. Pinned by *two overlapping starts never build a second websocket* in
  `scripts/stream/tail.mjs`.
- **The loader caches its promise, not its result.** Two connects in one tick would otherwise both
  start a load.

## 3. The sanitizer: three guards

`sanitizeFeishuCardMarkdown` runs once per streamed card frame over the **whole** answer, so a
per-line `replace` is one regex over every line of every frame. Three of them ran unconditionally:

| line | guard added |
|---|---|
| `rewriteImages(line)` | `if (!line.includes('![')) return line;` |
| the task-list checkbox rewrite | `if (line.includes('['))` |
| the `<br>` → newline rewrite | `if (!isRowLine && seg.includes('<'))` |

Measured with the A/B rig, 2000 calls per sample, median of 15 samples:

| fixture | before | after | |
|---|---|---|---|
| 4.5 KB, tables + fence + divider (every pass active) | 0.1637 ms | 0.1376 ms | −16% |
| 3.3 KB, plain prose | 0.0587 ms | 0.0416 ms | −29% |

**`replace` with a regex that cannot match is not free.** V8 still walks the subject looking for a
candidate start, and these three run on every line of a 20 KB answer at ~10 frames a second.

## 4. Two per-call costs that were not algorithms at all

Both were found by an independent read-only audit of the hot paths and confirmed here with the A/B rig.

**`Intl.DateTimeFormat` was constructed on every call.** `lib/cards/format.js` built a fresh formatter
for each timestamp — ~0.033 ms to construct against ~0.001 ms to `format()` with one that already
exists — and a card showing ten rows asks for eleven of them. One formatter per (shape, locale, zone) is
now cached in a `Map`; the shapes are the three in the file and the zone comes from configuration.

| one 10-row session card's timestamps | before | after |
|---|---|---|
| CPU per card | 1.0516 ms | 0.0237 ms |

Output was checked byte-for-byte against the uncached versions across six time zones, seven days and
five option shapes (858 cases), because a cached formatter must not change a single character of what a
reader sees.

**The reasoning excerpt split the entire buffer to keep one line.** `reasoningExcerpt` needs the *last*
paragraph of the model's reasoning — a status line, clamped to 64 columns — but it did
`text.split(/\r?\n[\t ]*\r?\n/)`, scanning and allocating the whole buffer on every frame of every turn.
The buffer only grows, so a long chain-of-thought turn paid for all of it, repeatedly: **21 µs a frame
with no reasoning, 537 µs at 400 K characters**. It now walks backwards to the last paragraph break and
looks at nothing else. The rule is subtler than `\n\n` (a blank line may carry spaces or tabs, may be
CRLF, and a paragraph of nothing but `**` is empty), so the two implementations were diffed over
**202 018 strings** — hand-picked shapes plus random ones over an alphabet of newlines, carriage
returns, tabs, spaces and markers — with zero mismatches, and the cases are pinned in
`scripts/stream/events.mjs`. The first version of the backwards walk got the `\r`/whitespace order
wrong, which is exactly the bug that differential run and that test catch.

## 5. The unstable tail: a fast path, and two tests that keep it honest

`holdUnstableTail` runs on the last line of the answer on every frame, as a fixpoint — so at least once
per frame, usually two or three times. Its rules key on a knowable set of characters (a backtick, `*`,
`!`, `@`, `[`, `|`, `-`, `+`, `<`, the em-dash family), so a line carrying none of them cannot trip any
of them and is returned in one scan instead of a dozen regexes plus two `match()` calls that each build
an array of every `**` and every backtick on the line.

| 25 KB answer, last line | before | after |
|---|---|---|
| plain prose | 0.000412 ms | 0.000112 ms |
| unfinished `**bold` | 0.000504 ms | 0.000235 ms |

The absolute numbers are small; the reason it is worth keeping is that it is the only *linear* work in a
frame that scaled with the answer, and it was verified rather than argued:

- the guard was checked against the unguarded rule set on **200 000 random strings** drawn from an
  alphabet of exactly the risky characters and their neighbours — zero mismatches;
- *every rule of the unstable-tail guard still fires, and plain prose still passes* in
  `scripts/stream/delivery.mjs` pins one line per rule, including the subtle one: digits are
  deliberately **not** in the guard, because a digit is in most Chinese sentences, and the single rule
  that can fire on a digit-only line is checked by pattern instead. Dropping `[` from the guard fails
  that test; keeping it passes.
- *two overlapping starts…* above is the other half of the same story: the startup change is only safe
  because the state check it moved past is done twice.

## 6. Storage: the three files opened at load, and the one rewritten on a clock

This is a small win with a clean justification rather than a big number, and it is written down so the
next person does not re-derive it.

- **The trail was read synchronously.** `lib/diagnostics.js` used `readFileSync` for the up-to-300-entry
  ring — the one synchronous call on the plugin's load path, with nothing to hide behind while `apply()`
  mounts. It is `readFile` now, and `openTrail` is awaited by `apply` anyway, so the promise costs
  nothing.
- **Two of the three opens only need `state.dir`, and they were serialised.** `apply()` read the state
  file, then the trail, then the live-card record, one after another. The trail and the live-card record
  are now started together right after `openState`, and awaited where their values are used — so their
  reads overlap the construction in between instead of adding to the load time.
- **The live-card record was pretty-printed.** It is the one file this channel rewrites on a clock
  (once a second, per streaming card) and it is only ever parsed back, so `JSON.stringify` now runs
  without an indent. With 40 tool rows, 20 todos and a short answer that was 12.6 KB → 9.5 KB; at the
  answer cap the answer dominates the record and the saving is 6%. Never a cost, occasionally a quarter.
- **It is not benchmarked as a time saving, on purpose.** `npm run perf` measures one flush
  (0.65–0.80 wall ms, 40.6 KB at the cap) so a change here is visible, but the sub-millisecond
  difference between pretty and compact would drown in this machine's noise — the reason to do it is
  that indentation is pure waste on a machine-read file, not that it shows up in a profile.

## 7. The user journey: what a reader waits for between a message and its answer

Sections 2–6 are CPU, and they agree that the channel's own work is under a millisecond a frame. A
reader does not wait on CPU. They wait on **fixed timers and serial round trips**, and none of those
showed up in a CPU profile. `npm run perf:latency` replays one turn through the real inbound bridge,
router, reply manager and outbound bridge, with every Feishu call costing one simulated round trip and
an engine that thinks for 800 ms and then streams. Medians of 3 runs, milliseconds from arrival:

| RTT 120 ms (measured from this office) | before | after |
|---|---|---|
| prompt reaches the engine | 542 | **80** |
| first thing on screen (CoT bubble) | 601 | **140** |
| first answer text on the card | 2365 | **1901** |
| terminal card written | 2609 | **2144** |

At `RTT=260 THINK=1500` the CoT bubble went 738 → 288 ms and the terminal card 4498 → 4047 ms.

The replay does not include the costs that sit outside it, each of which is removed separately:

| wait | before | after | where |
|---|---|---|---|
| every live message held for a possible forward burst | 450 ms | 0, unless a merge-forward is being expanded | `bridge/inbound.ts` `coalesceInboundBurst`, `client/connection.ts` `trackForwardExpansion` |
| roster fetch before the SDK normalises a message (each 5-min cache miss) | 1+ round trips | 0, refreshed in the background | `client/connection.ts` `keepRosterOffInboundPath` |
| a message sent mid-turn (Claude, Codex, Qoder) | until the running turn ended (6 min in one 2026-11-16 log) | admitted at once and queued | `engines/acp/session-engine.ts` `resolvesOnAdmission` |
| cold adapter (spawn + initialize + load), Claude `sdk-initialize` avg 1028 ms, max 5653 ms | after attachments | overlaps attachments | `prewarmSession` |
| bound session check after attachment downloads | serial | overlapped | `session/router.ts` `precheckSession` |
| title wait before the first answer of a session | ≤ 2.5 s | ≤ 0.8 s | `shared/session-title.ts` |
| model lookup before the terminal card | ≤ 1.2 s | ≤ 0.6 s | `bridge/reply/frames.ts` `MODEL_WAIT_MS` |
| answer card header context | ≤ 400 ms | ≤ 150 ms | `bridge/reply/delivery.ts` `HEADER_WAIT_MS` |
| short answer under a CoT bubble before its card opens | 550 ms | 300 ms | `COT_LIVE_ANSWER_DELAY_MS` |

**What was kept, and why.** The 72-character threshold before the answer card opens under a CoT bubble
stays: a one- or two-sentence narration before a tool call is 40–70 characters, and lowering it to 48
opened an empty card for one (`scripts/stream/events.mjs` pins it). The 100 ms card cadence, the CoT
260 ms minimum spacing and the typewriter settle are Feishu's own limits, not the channel's.

**Live measurement.** Every turn that started from a message now writes one `turn.latency` line to
`diagnostics.jsonl` (always on, like `message.received`) and to the gateway log: `feishuLagMs` (Feishu's
own delivery delay), `feedbackMs`, `admittedMs`, `firstOutputMs`, `firstTextMs`, `totalMs`. Before this
there was no way to answer "how long did the reader wait" from production data.

## 8. Measured and deliberately not changed

These are the numbers behind "this is already fine". Each was a candidate, each has a real cost, and
none is worth a cache with its own invalidation rules.

**First, the ceilings, because two of the candidate fixes were argued from sizes this plugin cannot
reach.** `ANSWER_MAX_CHARS` caps the in-memory answer at **24 000 characters** and `boundAnswer` caps
what a card carries at **20 KB**; the live-card record's `LIVE_ANSWER_LIMIT` is 200 000, which is dead
code for the same reason. A "162 KB answer" or a "200 KB live record" is therefore not a case that needs
optimising.

| path | measured | why it stays |
|---|---|---|
| one unchanged card frame, 40-tool collapsed panel | 0.02–0.06 cpu ms | well under 1 ms/s at the 100 ms cadence |
| one unchanged card frame, panel **expanded** (5.3 KB element) | 0.13–0.17 cpu ms | the element is rebuilt and serialised every frame, so a per-slot memo would remove most of it — but at ~1.5 ms/s it would buy 0.15% of a core in exchange for a revision counter every mutator has to remember to bump |
| the **whole** per-frame render (hold-unstable-tail + sanitize + bound) on the largest answer the buffer allows, 24 000 chars / 49 KB of UTF-8 | **1.18 cpu ms** | ~12 ms/s while an answer is *growing*, and zero once it stops: the render cache is keyed on the answer's length, so a frozen answer costs nothing. Making it incremental (carrying fence, table-allowance, divider and soft-break state across frames, and splitting `stripLeakedToolCallMarkup` so a `<tool_calls>` block cannot straddle the split) would remove it; that is a rewrite of a 530-line module with goldens, against ~1 ms a frame on the longest answers |
| `renderPlaceCard` — the session picker's page-fit loop | 6.05 ms per panel/workspace-card open, ~9–21 full card renders (`fits()` rebuilds and re-serialises the whole 26 KB card) | a real 6 ms main-thread block, but on a click, not on a frame. Both audits found it; the fix that keeps the page size *byte-identical* is a bisect over a monotone predicate, and the naive version (memoising a failed row) depends on row bytes being monotone across workspaces, which the builders do not promise |
| one streamed turn, 12 paragraphs at 16-char deltas | 9–14 cpu ms, **41 round trips to Feishu** (`batch · 22`, `element · 19`); a 2-paragraph turn is 15 (`batch · 9`, `element · 6`) | the writes are the 100 ms coalescer working as designed — the count moves with the interleaving, which is why the bench prints the breakdown rather than a single number. A round trip is ~260 ms, so the cadence, not the CPU, is what the reader sees |
| one group write, flush awaited | 0.50 wall ms at ~14 KB of state | once per user action, atomically, with no `fsync`. It does re-read and re-normalise the file each time (0.59 ms at 14 KB, 3.15 ms at 225 KB), but the read-back is what stops a same-process reload from installing an older snapshot, so it is not coming out without a replacement argument |
| the live-card record | 0.65–0.80 wall ms and **40.6 KB per flush** at the answer cap (24 000 chars + 40 tool rows + 20 todos), ≤ 1 write/s (`WRITE_COALESCE_MS`) | the payload is bounded by `ANSWER_MAX_CHARS`, and the record is already coalesced — a turn would otherwise write it ~10×/s. Compact JSON took a quarter off it with a short answer and 6% with the answer at the cap |
| the tenant token | cached, single-flight, refreshed 5 min early | an N-message burst mints one token |
| per-conversation maps (`deltas`, `attempts`, `steps`, `toolNames`) in `lib/bridge/events.js` | bounded | deleted on `turn/end`; `toolArgs` is capped per session *and* in the number of sessions |
| `ReplyManager.cards` / `.triggers` | bounded (`CARD_STORE_LIMIT`, `TRIGGER_LIMIT`) | evict oldest |
| `resolveAgent` / binding lookups per outbound frame | O(1) via a reverse index, with a negative cache for foreign sessions | the binding table is scanned only on a miss |
| `state.tools` is never trimmed | 0.006 ms at 40 tools, 0.069 ms at 800 | only `filter`/scan on tool events and per frame; the render already slices `-40`, and the growth is a session's own tool count |

**A soak, for the other half of the claim.** "Every cache here is bounded" is only worth saying if it
is checked, so 90 turns were driven back to back through ten conversations at the harness's fast
cadence, with two full GCs before each measurement: **6.79 MB after 30 turns, 6.91 after 60, 6.97 after
90**. It plateaus — 0.18 MB over the last sixty turns, which is V8 warming up rather than per-turn
retention. A leak of even a few KB a turn would compound visibly at that length.

The one thing worth watching if this is ever profiled again: **the sanitizer's structural passes**
(`normalizeMarkdownTables`, `degradeOverflowTables`, `normalizeDividerLines`, `hardenSoftBreaks`) are
four full line-splits of the answer per frame. They are guarded — the first two return immediately when
the text has no `|`, the third when it has no em-dash — so a plain-prose answer skips three of them
entirely. An answer that carries a table pays for all four on every frame, which is where the 1.18 ms
above is spent. Merging them into one pass is the next real win available here, and it is a rewrite of
the pipeline rather than an optimisation of it.
