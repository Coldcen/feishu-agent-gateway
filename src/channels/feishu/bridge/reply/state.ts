/**
 * The shape of a reply state, and how one is made.
 *
 * **A reply state is the whole of what this channel knows about one live card** — the answer being
 * typed into it, the panel's content, the queue and the goal, the human-in-the-loop round, the write
 * coalescer's timers, and the bookkeeping a reload needs in order to adopt the card instead of opening
 * a second one. Eighty-odd methods read it, so its shape living in one file is what makes them readable.
 *
 * The factory is deliberately **pure**: it takes everything a fresh card needs and returns the object.
 * Registering it, arming its safety valve and starting its heartbeat are the manager's business — and
 * that split is what lets a test build a state without a manager, a card or a network.
 *
 * @module src/channels/feishu/bridge/reply/state
 */

/**
 * One card's live state, as {@link createReplyState} builds it. Derived rather than listed, so a field the
 * factory initialises is a field the type has.
 *
 * @typedef {ReturnType<typeof createReplyState>} ReplyState
 */

/**
 * The client's default typing step, part of a fresh card's pacing state.
 *
 * Here because a new state carries it, and the pacing code reads it back from this one place rather than
 * keeping a second copy that can drift.
 */
const TYPEWRITER_STEP = { default: 2, android: 2, ios: 2, pc: 3 };

/**
 * Build a fresh reply state for one conversation.
 *
 * @param {object} input
 * @param {string} input.id This card's own id, uniquified by the caller.
 * @param {string} input.conversationKey
 * @param {string} input.sessionId
 * @param {string} input.chatId
 * @param {string} [input.spinnerKey] An uploaded spinner image, if one is ready.
 * @param {string} [input.prompt] The message this card answers, for the header.
 * @param {object} [input.attachments] Images taken off that message, consumed by this card.
 * @param {object} [input.model] The model answering, carried over from the conversation's last card.
 * @param {object} [input.config] The resolved plugin config, for the defaults it carries.
 * @param {string} [input.clientType] Detected Feishu client profile (`'pc' | 'mobile'`).
 */
export function createReplyState({
  id,
  conversationKey,
  sessionId,
  chatId,
  spinnerKey,
  prompt,
  attachments,
  model,
  config,
  clientType,
}: any) {
  return {
      spinnerKey,
      id,
      conversationKey,
      chatId,
      sessionId,
      clientType,
      cwd: undefined,
      workspace: undefined,
      sessionTitle: undefined,
      /** The session's non-default run mode (`plan`, `ask`, …), shown as a header tag; undefined for the default. */
      mode: undefined,
      /** Whether this chat's feed badge is up, mirrored onto the header's pin button. */
      feedPinned: false,
      /** The workspace's git branch (`@<sha>` detached), resolved once per turn for the header's env line. */
      branch: undefined,
      /** The checkout the agent works in when it is not the session's own (a sibling worktree, another repo). */
      workRoot: undefined,
      /** Whether the place the header names is a linked git worktree. */
      worktree: undefined,
      /** Every checkout working tools named this turn, deduped by root, first-touch order (`session/env-line`). */
      envPlaces: [],
      /** The session checkout's git root (cwd may be a subdirectory of the repository). */
      envSessionRoot: undefined,
      /** The checkout root the agent most recently worked in; the quiet-path refresh re-reads it. */
      envRecentRoot: undefined,
      /** The last working directory a tool named this turn; kept for the cross-turn carry-over. */
      envProbeDir: undefined,
      /** Working directories named since the last flush, in event order with repeats; the refresh drains it. */
      envProbeDirs: [],
      /** The debounced placement refresh, pending while tools run. */
      envRefreshTimer: undefined,
      /** The placement flush in flight; late callers join it instead of spawning a second pass. */
      envFlushInFlight: undefined,
      /** Inline header glyph keys (`folder` / `git-branch`), resolved once per turn with the branch. */
      iconKeys: undefined,
      /** Guards a live title event from being overwritten by an older in-flight describe call. */
      sessionTitleVersion: 0,
      /** Whether the context header is on the card: `absent`, `uncertain` or `present`. */
      contextState: 'absent',
      trigger: undefined,
      prompt,
      // Consumed, not copied: the identity belongs to the turn this card is for.
      ...(attachments ? { attachments } : {}),
      answer: '',
      carriedAnswerLength: 0,
      streamingText: false,
      answerReplaced: false,
      renderedAnswer: /** @type {{ key: string, text: string } | undefined} */ (undefined),
      thinkingText: '',
      lastThoughtSnapshot: '',
      thoughts: /** @type {Array<{ text: string, todoIndex: number, toolIndex: number }>} */ ([]),
      window: '',
      timing: '',
      detail: '',
      tools: [],
      interactions: [],
      degradations: [],
      /** Follow-ups the reader sent mid-turn, retries after a failure, and context folds. */
      steering: [],
      retries: [],
      compactions: [],
      /** Why the requested model could not be applied, when this turn is running on the previous one. */
      modelApply: '',
      todos: [],
      /** Index of the plan step the next tool call belongs to; `-1` before a plan exists. */
      activeTodo: -1,
      /**
       * The session's background tasks (AIR `asyncTasks`), mirrored from the engine's registry:
       * `{ id, name, state, spawnedAt, … }[]`. Empty until the model backgrounds something.
       */
      bgTasks: /** @type {any[]} */ ([]),
      /** Whether the background-task row is on the card: `absent`, `uncertain` or `present`. */
      bgTasksState: 'absent',
      skills: undefined,
      running: true,
      stopping: false,
      stopDropPending: false,
      finished: false,
      /**
       * Whether the panel is open. Starts open and closes on the first answer content; a click on
       * the header is Feishu's own business while the card is live.
       */
      panelExpanded: true,
      showPanel: config?.processPanel !== false,
      /**
       * Whether the answer element is on the card: `absent`, `uncertain` or `present`.
       *
       * **`uncertain` is the important one.** A failed write does not mean the element is missing —
       * it may have been applied and the response lost. Treating it as missing re-inserts, and two
       * elements with the same id render as the same text twice, stacked on top of each other.
       */
      answerState: 'absent',
      panelState: 'absent',
      /** The code block, the notes line, and the “earlier steps omitted” line. */
      codeState: 'absent',
      notesState: 'absent',
      omitState: 'absent',
      /** The fold that holds every chain step. `absent` until the first call lands. */
      chainBoxState: 'absent',
      /** Drop the pre-chain `process` panel once after adopting an in-flight card. */
      dropLegacyProcess: false,
      /**
       * The messages waiting behind this turn, oldest first, and whether the turn can still take one.
       *
       * Held on the reply rather than read at render time: the card is written from several places
       * (a streaming frame, a whole-card rebuild, the terminal write) and only one of them may do the
       * reading, or a rebuild triggered by anything else would render an empty queue and delete the
       * block the reader was about to click.
       */
      queue: [],
      /** Whether the queue block is on the card: `absent`, `uncertain` or `present`. */
      queueState: 'absent',
      /**
       * The session's goal, as the Host's own view of it: `{objective, phase, activation, ...}`.
       *
       * The whole view rather than the pieces the strip happens to print today, because the *chip* is
       * decided from `phase` and `activation` together — see `goalChipOf` — and a state that carried
       * only what is rendered would have to be re-read the moment the button changed.
       */
      goal: undefined,
      /** Whether the strip is on the card: `absent`, `uncertain` or `present`. */
      goalState: 'absent',
      /** Whether the plan's progress bar is on the card: `absent`, `uncertain` or `present`. */
      ringState: 'absent',
      /**
       * Whether a goal arrived before this card had a message id, so the pin is still owed.
       *
       * A goal can be created as the first thing a turn does; the card is sent a beat later. The open
       * path reads this flag and calls `pinGoalCard` once the id exists.
       */
      goalPinPending: false,
      /**
       * What the turn is doing right now: `{kind, preparing, name, args}`.
       *
       * **Three tenses, from two different feeds.** The assistant stream announces a tool-call block
       * before it runs (that is `preparing`); the durable `tool/call` says it has started (`doing`).
       * The Web UI makes the same distinction from its own node phases — this channel gets both sides
       * of it because it subscribes to both feeds — and rendering them as one phrase is what made the
       * status line look frozen while work was happening.
       */
      activity: undefined,
      /** When the reasoning excerpt on the status line was last refreshed, for its own throttle. */
      reasoningAt: 0,
      /**
       * The human-in-the-loop prompt this card is carrying, if any.
       *
       * `{element, patch, onCard, queued, attempts}` — the frame to insert, the partial update that
       * swaps its content, and the bookkeeping that says which of the two a frame still owes. `view()`
       * renders `element`, so a whole-card rewrite keeps the prompt rather than silently dropping the
       * one thing on the card that still needs an answer.
       */
      hitl: undefined,
      /**
       * The prompt extras that are **on the card**, by id — a question's `form`.
       *
       * Armed by the insert that landed and cleared by the delete that removed them, so it is exactly
       * "what a settle still has to take away", and a delete is never sent for an element the card
       * does not have.
       */
      hitlExtras: [],
      /** Monotonic application-state revision. Retry bookkeeping must never advance it. */
      revision: 0,
      writeInFlight: false,
      printStep: TYPEWRITER_STEP,
      /** When the arrival rate was last measured, and the samples it is measured from. */
      paceCheckedAt: 0,
      rateSamples: [],
      /** @type {{pc: number, mobile: number} | undefined} The client's step interval, once a measurement has moved it. */
      printFrequency: undefined,
      lastWrittenAt: 0,
      lastWrittenChars: 0,
      lastFrameDeltaChars: 0,
      // Seeded from what this conversation already resolved, so the second card of a session never
      // renders a tail with no model on it while the lookup runs again.
      model,
      /** The in-flight model lookup, awaited (bounded) by `finish` — see `trackModel`. */
      modelPending: undefined,
      thinkingSince: Date.now(),
      thinkingElapsedSec: undefined,
      startedAt: Date.now(),
      outcome: 'success',
      /** Whether the first card message is still being created; see {@link open}. */
      opening: false,
      /** Monotonic epoch bumped whenever card slots reset mid-state so stale in-flight `open()` calls never overwrite new slots. */
      cardEpoch: 0,
      /** Promise tracking the in-flight card creation RPC so HITL/finalize can await it cleanly. */
      openPromise: undefined as Promise<any> | undefined,
      /** Set when the turn ended while the card was still opening; {@link open} finishes it. */
      finalizeQueued: false,
      closingKey: undefined,
      /**
       * How many turn ends this card must outlive before one of them is its own.
       *
       * A card opened under a message that arrives mid-turn belongs to a turn that has not started
       * yet, so the end of the turn already running is not its end. Zero for an ordinary card, and
       * one more than the card it superseded for a rolled-over one; see {@link rollover}.
       */
      turnsAhead: 0,
      /** How many rolled-over prompts are still waiting for their own `turn/start`. */
      queuedTurns: 0,
      /** Whether the card is between turns: its own message's turn has not begun. */
      awaitingTurn: false,
      /** Whether this card's own `turn/start` has already arrived. */
      turnStarted: false,
      /** @type {string | undefined} Request ID (`feishu:<eventId>`) of the message that woke this card's own turn. */
      wakingRequestId: undefined as string | undefined,
      /** @type {Promise<any> | undefined} Background workspace/title describe lookup for deferred cards. */
      contextDescribePromise: undefined as Promise<any> | undefined,
      /** Safety valve for a card whose turn never begins; see {@link armQueuedGrace}. */
      queuedGrace: undefined,
      /** Safety valve for a card where `/stop` was requested but no `turn/end` arrived. */
      stopGrace: undefined,
      /** When the safety valve was last armed, and the timer it armed; see {@link armValve}. */
      valveAt: 0,
      /** Set when this card was adopted from a previous plugin instance; see {@link adopt}. */
      adoptedAt: 0,
      adoptedFrames: 0,
      /** @type {ReturnType<typeof setTimeout> | undefined} Closes an adopted card that never hears a frame. */
      adoptedGrace: undefined,
      /** Set by `finalize`: the terminal write is under way, so nothing may re-record this card as live. */
      finalizing: false,
      errorText: undefined,
      elapsedMs: undefined,
      /** @type {object | undefined} The session's totals, read once for the finished card's tail. */
      stats: undefined,
      /** @type {object | undefined} The turn's change summary. */
      changes: undefined,
      hasHostChanges: false,
      planArtifact: undefined,
      /** @type {string | undefined} Why the card could not be opened, so the answer goes out as plain messages. */
      cardFailed: undefined,
      plainReply: false,
      /** How many answer characters outgrew one card, and the overflow kept for the final message. */
      answerOverflow: 0,
      overflowParts: undefined,
      /** A paragraph break owed before the next delta, after a tool call split the answer. */
      answerBreakPending: false,
      thinkingBreakPending: false,
      /** Consecutive sequence refusals, and how far the counter has been moved past them. */
      sequenceJumps: 0,
      sequenceJump: 0,
      pushBackoffMs: 0,
      /** @type {string | undefined} The failure already filed, so a repeat is not filed every tick. */
      pushFailureKey: undefined,
      /** Revision rejected permanently; heartbeats do not retry until application state changes. */
      permanentFailureRevision: undefined,
      /** Consecutive 300308 count and recent timestamps for the per-minute circuit breaker. */
      internalErrors: 0,
      internalErrorTimes: [],
      /** Whole-card rebuilds spent on a card that lost its status bar; see `pushFrame`. */
      skeletonRebuilds: 0,
      /** Set once this card refuses every write; nothing is pushed to it again. */
      unreachable: false,
      cardId: undefined,
      messageId: undefined,
      /** @type {import('./cot.js').FeishuLiveCot | undefined} Native Feishu `message_cot` driver for this turn. */
      cot: undefined,
      cotId: undefined,
      cotMessageId: undefined,
      /** True while native CoT owns live thinking/tool display and the answer card has not opened yet. */
      cotDeferredCard: false,
      cotCardOpenTimer: undefined,
      /** True once native CoT settled with visible events so the answer card omits duplicate status chrome. */
      cotDelivered: false,
      /** @type {Set<string>} All bot message IDs produced during this turn (main card, CoT, HITL cards, images, files). */
      botMessageIds: new Set<any>(),
      recalled: false,
      sequence: 0,
      pushTimer: undefined,
      lastPushAt: 0,
      dirty: false,
      pushed: /** @type {Record<string, any>} */ ({}),
      timer: undefined,
      heartbeat: undefined,
  };
}
