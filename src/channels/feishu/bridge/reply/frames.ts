/**
 * Streaming Content Deltas, Tool Lifecycle, Inline HITL & Process Panel State (`src/channels/feishu/bridge/reply/frames.ts`).
 *
 * @module src/channels/feishu/bridge/reply/frames
 */

import { hitlElsewhereElements, hitlInline } from '../../cards/hitl.js';
import { isIntermediateReplyProse } from '../../../../shared/prose.js';
import { layoutProfileFor, observedChanges, processDetailMarkdown, timingHeader, verdictLine } from '../../cards/process/index.js';
import { ANSWER_ELEMENT_ID, ANSWER_MAX_CHARS, PROGRESS_ELEMENT_ID } from '../../cards/stream/index.js';
import { activityOf, toolCallDetail } from '../../cards/stream/toolview.js';
import { describeFeishuError } from '../../client/cardkit.js';
import { setGoal, syncGoalPin } from './blocks/goal.js';
import { setQueue } from './blocks/queue.js';
import { arm, dirty, seq } from './coalescer.js';
import { isDuplicateId } from './outcome.js';
import { statusText } from './render.js';
import { markLatency } from './latency.js';

const REASONING_REFRESH_MS = 1_000;
const OVERFLOW_KEEP_CHARS = 400_000;
const HITL_INSERT_TIMEOUT_MS = 2_000;
/** How long the terminal card waits for an in-flight model lookup; past it the tail is written without one. */
const MODEL_WAIT_MS = 600;
/**
 * When the answer card opens under a CoT bubble: after this many answer characters, or this long
 * after the first one with no tool running, whichever is first.
 *
 * The character threshold stays at 72: a one- or two-sentence narration before a tool call is
 * routinely 40–70 characters, and a card opened for it sits empty while the tool runs (pinned by
 * "one-line pre-tool narration streams into native CoT" in `scripts/stream/events.mjs`). The timer is
 * what a short answer waits on, and it was 550 ms; 300 ms is still longer than the gap between a
 * model's text and the tool call that follows it, so the timer does not open a card for narration
 * either, but a short reply no longer sits half a second behind its own CoT bubble.
 */
const COT_LIVE_ANSWER_CHARS = 72;
const COT_STRUCTURED_ANSWER_CHARS = 36;
const COT_LIVE_ANSWER_DELAY_MS = 300;

/**
 * Distil raw pre-tool narration or reasoning into a single concise sentence for the thinking chain.
 *
 * Strips code blocks, markdown headers, list markers, and formatting so the collapsible panel shows
 * *what* the agent is doing ("正在做什么") without dumping verbose paragraphs or raw code snippets.
 */
function summarizeThought(raw, options: any = {}) {
  const withoutCode = String(raw ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/```[\s\S]*$/g, ' ');
  const lines = withoutCode
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#+\s+/, '')
        .replace(/^>\s*/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+[.)、]\s*/, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_`~]/g, '')
        .trim(),
    )
    .filter(Boolean);
  if (lines.length === 0) return '';
  let chosen;
  if (options.fromReasoning) {
    // Reasoning blocks conclude with what the model decided to do right before invoking the tool.
    chosen = lines.at(-1);
    if (chosen.length < 14 && lines.length > 1) {
      chosen = `${lines.at(-2)} ${chosen}`;
    }
  } else {
    // Spoken pre-tool narration leads with the intended action; combine with line 2 if line 1 is a short greeting.
    chosen = lines[0];
    if (chosen.length < 14 && lines.length > 1) {
      chosen = `${chosen} ${lines[1]}`;
    }
  }
  const compact = chosen.replace(/\s+/g, ' ').trim();
  const maxChars =
    options.clientType === 'pc' ? 320 : options.clientType === 'mobile' ? 100 : 240;
  if ([...compact].length <= maxChars) return compact;
  return `${[...compact].slice(0, maxChars - 1).join('')}…`;
}

/** How long a chat whose "即时提醒" clear failed waits before it is asked again. */
const FEED_CLEAR_RETRY_MS = 60_000;

export const replyFrameMethods = {
  // ── content updates ──────────────────────────────────────────────────────────────

  /**
   * Replace the whole answer.
   *
   * The durable `assistant/message` feed is the safety net for a turn whose stream frames were
   * missed — a listener that attached mid-turn, or a resumed session. It carries the finished text
   * rather than deltas, so it replaces rather than appends, and only when there is nothing already.
   */
  setText(this: any, conversationKey, text) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    if (state.answer) return;
    this.appendText(conversationKey, text);
  },

  /** Replace the current turn's answer segment (e.g. replacing raw plan markdown with a concise plan card summary). */
  replaceText(this: any, conversationKey, text) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    const prevAnswer = state.answer;
    state.answer = '';
    state.carriedAnswerLength = 0;
    state.answerBreakPending = false;
    state.renderedAnswer = undefined;
    state.answerOverflow = 0;
    state.overflowParts = undefined;
    if (text) {
      this.appendText(conversationKey, text);
    } else {
      dirty(this, state);
    }
    const pushedAnswer = state.pushed?.[ANSWER_ELEMENT_ID];
    if (prevAnswer || (pushedAnswer && !state.answer.startsWith(pushedAnswer))) {
      state.answerReplaced = true;
    }
  },

  /** Append a token delta to the answer. */
  appendText(this: any, conversationKey, delta, options: any = {}) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished || !delta) return;
    if (options?.streaming) state.streamingText = true;
    markLatency(state, 'firstOutputAt');
    this.touch(state);
    this.noteAdoptedFrame(state);
    // A rolled-over card carries the previous turn's answer, which is a paragraph of its own: the new
    // turn's first line must not be welded onto it. Armed rather than written at rollover time because
    // the carried text is not always the text that is on the card by then.
    if (state.answerBreakPending) {
      state.answerBreakPending = false;
      // Topped up to one blank line, not stacked on top of one: the step separator the event bridge
      // appends is itself `\n\n`, and the two together drew a four-line gap after every rollover.
      if (state.answer) {
        const leading = /^\n*/.exec(delta)?.[0].length ?? 0;
        delta = `${'\n'.repeat(Math.max(0, 2 - leading))}${delta}`;
      }
    }
    // **Bounded.** Every frame carries the whole answer, so text past what a card can show is never
    // rendered — yet it was accumulated and re-sanitised on each 100 ms tick, which made a runaway
    // answer quadratic in the hot path and left the full text resident for as long as the card stayed
    // in `cards`. Past this cap only the fact that more arrived is kept.
    //
    // This is the **buffer** cap and it is deliberately looser than the card's own: it counts
    // characters because it runs once per delta, while `boundAnswer` measures the rendered result in
    // bytes (a Chinese answer reaches Feishu's ceiling at a third of the character count).
    if (state.answer.length >= ANSWER_MAX_CHARS) {
      state.answerOverflow = (state.answerOverflow ?? 0) + String(delta).length;
      // Kept apart from the rendered buffer — never sanitised, never drawn — so the end of the turn can
      // still hand the reader the *whole* answer as a file. Bounded, because this is memory per card.
      if (state.answerOverflow <= OVERFLOW_KEEP_CHARS) (state.overflowParts ??= []).push(String(delta));
      return;
    }
    state.answer += delta;
    const toolBusy =
      state.tools.some((tool) => tool.status === 'running') || Boolean(state.activity?.preparing);
    if (!toolBusy) {
      state.cot?.noteAnswering?.();
    }
    if (state.cotDeferredCard) {
      const curSegment = state.answer.slice(state.carriedAnswerLength ?? 0);
      const segmentLen = curSegment.length;
      const looksStructured = /^(?:\s*(?:#{1,6}\s+\S|[-*+]\s+\S|\d+\.\s+\S|>\s+\S|```))|\n\n\S/.test(curSegment);
      const charThreshold = looksStructured ? COT_STRUCTURED_ANSWER_CHARS : COT_LIVE_ANSWER_CHARS;
      if (!options?.streaming || (!toolBusy && segmentLen >= charThreshold)) {
        if (state.cotCardOpenTimer) {
          clearTimeout(state.cotCardOpenTimer);
          state.cotCardOpenTimer = undefined;
        }
        this.ensureAnswerCardOpen?.(state);
      } else if (!toolBusy && segmentLen > 0 && !state.cotCardOpenTimer && (this.pushIntervalMs ?? 100) > 20) {
        state.cotCardOpenTimer = setTimeout(() => {
          state.cotCardOpenTimer = undefined;
          if (!state.cotDeferredCard || state.finished || state.finalizing) return;
          const stillBusy =
            state.tools.some((tool) => tool.status === 'running') || Boolean(state.activity?.preparing);
          const curSeg = state.answer.length - (state.carriedAnswerLength ?? 0);
          if (!stillBusy && curSeg > 0) {
            this.ensureAnswerCardOpen?.(state);
          }
        }, COT_LIVE_ANSWER_DELAY_MS);
        state.cotCardOpenTimer.unref?.();
      }
    }
    dirty(this, state);
  },

  /**
   * Stream reasoning into native Feishu `message_cot` and update the fallback status line.
   */
  appendReasoning(this: any, conversationKey, delta) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished || !delta) return;
    markLatency(state, 'firstOutputAt');
    this.touch(state);
    const hadBreak = Boolean(state.thinkingBreakPending);
    const first = !state.thinkingText || hadBreak;
    if (hadBreak) {
      state.thinkingBreakPending = false;
      if (state.thinkingText && !state.thinkingText.endsWith('\n\n')) {
        state.thinkingText += '\n\n';
      }
    }
    state.thinkingText += delta;
    state.cot?.appendReasoning?.(delta, hadBreak);
    const now = Date.now();
    if (first || now - (state.reasoningAt ?? 0) >= REASONING_REFRESH_MS) {
      state.reasoningAt = now;
      dirty(this, state);
    }
  },

  /** Record that an adopted card received a frame, so its grace timer stands down. */
  noteAdoptedFrame(this: any, state) {
    if (state.adoptedAt) state.adoptedFrames += 1;
  },

  /**
   * Record what the turn is doing right now, for the status line.
   *
   * Called twice per call with different tenses: once when the assistant stream announces the tool-call
   * block (`preparing`) and once when the durable `tool/call` says it has started (`doing`). The
   * distinction is the whole reason the Web UI's line reads as movement rather than as a label —
   * 「准备编辑文件」 then 「正在编辑文件 · lib/cards/queue.js」.
   *
   * @param {string} conversationKey
   * @param {{kind?: string, preparing?: boolean, name?: string, args?: object}|undefined} input
   *   `undefined` clears it, which is what a result should do: nothing is being called any more.
   */
  noteActivity(this: any, conversationKey, input) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    const previous = state.activity;
    if (!input?.kind) {
      state.activity = undefined;
    } else {
      // **The clock follows the call, not the phrase.** A re-render of the same call must not restart
      // the elapsed counter, or a long command would read 「2s」 forever; only a different call (or the
      // same call moving from preparing to running) starts a new one.
      const sameCall = previous?.kind === input.kind && previous?.name === input.name
        && previous?.preparing === (input.preparing === true);
      state.activity = {
        kind: input.kind,
        preparing: input.preparing === true,
        name: input.name,
        args: input.args,
        since: sameCall ? (previous.since ?? Date.now()) : Date.now(),
      };
    }
    // No change test here: `write` compares the rendered status against the one it last sent, and a
    // comparison on the raw input would call a re-rendered same phrase a change.
    arm(this, state);
  },

  /** Note one human-in-the-loop round, so the panel can show where the turn waited on a person. */
  noteInteraction(this: any, conversationKey, round) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished || !round) return;
    this.touch(state);
    // A round is noted when it opens and again when it settles: the second note replaces the first,
    // or one question reads as two rows — one of them 等待确认 forever.
    const index = round.id ? state.interactions.findIndex((item) => item?.id === round.id) : -1;
    if (index >= 0) state.interactions[index] = round;
    else state.interactions.push(round);
    state.cot?.noteHitlRound?.(round);
    if (
      round.status !== 'waiting' &&
      !state.interactions.some((item) => item?.status === 'waiting') &&
      state.activity?.kind === 'questions'
    ) {
      state.activity = undefined;
    }
    this.rebuildDetail(state);
    dirty(this, state);
  },

  /** Record a skill invoked during this turn so the process panel can surface it. */
  noteSkill(this: any, conversationKey, skillName) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished || !skillName) return;
    const clean = String(skillName).trim();
    if (!clean) return;
    if (!state.skills) state.skills = { used: [] };
    if (!Array.isArray(state.skills.used)) state.skills.used = [];
    if (!state.skills.used.includes(clean)) {
      state.skills.used.push(clean);
      this.rebuildDetail(state);
      dirty(this, state);
    }
  },

  // ── human-in-the-loop prompts ────────────────────────────────────────────────────

  /**
   * Put an interactive prompt (an approval, a question) on this conversation's **live card**.
   *
   * The card the reader is already watching is the right place for it: the source does exactly this
   * (`questionInlineElements` / `approvalInlineElements`, inserted `insert_before progress`), and the
   * alternative — a card of its own per round — is what leaves a turn wearing three messages, each
   * quoting the same question, long after the answer arrived.
   *
   * Returns whether the card carries it. `false` means "show it some other way": the caller falls back
   * to a standalone card, and the slot is given back so no later frame inserts a prompt for a request
   * that has already been shown elsewhere. That matters more than it looks — a prompt nobody can click
   * is a request that can only time out.
   *
   * @param {string} conversationKey
   * @param {{element: object, patch: object, extras?: object[]}} prompt The frame to insert, and the partial update that
   *   replaces its content when the round settles. Built by `lib/cards/hitl.js`.
   * @returns {Promise<boolean>}
   */
  async showHitlPrompt(this: any, conversationKey, prompt) {
    const state = this.active.get(conversationKey);
    if (!state?.cardId || state.finished || this.disposed || this.cardkit.ready === false) return false;
    const updates = state.hitl?.onCard === true;
    this.queueHitl(state, prompt);
    // An element that is already there only needs a patch, and a failed patch is retried by the frames
    // that follow — so there is nothing to wait for. A form is different: it is inserted on every round,
    // and only its own call can say whether the reader has anything to answer with.
    if (updates && !(prompt.extras?.length > 0)) return true;
    await this.settlePump(state, HITL_INSERT_TIMEOUT_MS);
    const hitl = state.hitl;
    if (hitl?.onCard === true && !hitl.extrasFailed) return true;
    if (hitl?.onCard === true) {
      // The frame landed and its form did not: the slot stays (a second insert of it is a `300301`),
      // and it says where the question went instead of showing a stem with nothing to fill in.
      this.queueHitl(state, hitlInline(hitlElsewhereElements()));
      return false;
    }
    state.hitl = undefined;
    return false;
  },

  /**
   * Replace the prompt with its one-line trace, in place.
   *
   * Synchronous and queued, like every other content change: the click's callback has a three-second
   * budget, and the card catching up a moment later is the expected behaviour.
   *
   * @param {string} conversationKey
   * @param {{element: object, patch: object}} prompt The settled frame — the same host element, one
   *   line of content.
   * @returns {boolean} Whether the card will carry it.
   */
  settleHitlPrompt(this: any, conversationKey, prompt) {
    const state = this.active.get(conversationKey);
    if (!state?.cardId || state.finished || this.disposed) return false;
    this.queueHitl(state, prompt);
    return true;
  },

  /** Arm the prompt slot for the next frame: insert it, or patch what is already there. */
  queueHitl(this: any, state, prompt) {
    const onCard = state.hitl?.onCard === true;
    state.hitl = {
      element: prompt.element,
      patch: prompt.patch,
      extras: prompt.extras ?? [],
      onCard,
      queued: onCard ? 'update' : 'insert',
      attempts: 0,
    };
    dirty(this, state);
  },

  /** A frame carrying the prompt landed: the slot now holds what it was asked to hold. */

  /**
   * Put a prompt's extras — a question's `form` — on the card, beside its frame.
   *
   * **Through the dedicated element endpoint, not the frame's batch.** The frame is a `column_set`
   * that can ride along with the status patch, but the form cannot be treated as one more element of
   * the same write: CardKit answers `{code:0}` for an insert it did not draw, so a form that never
   * appears is indistinguishable from one that did, and the reader is left with 「请补充以下 3 项信息
   * ● 待回答」 and nothing to answer it. The dedicated call reports its own failure, which is the only
   * signal available — CardKit has no read endpoint at all (every `GET /cardkit/v1/cards/…` is a 404).
   * This is also the path the source inserts the form through (`insertElements`).
   *
   * On failure the slot is released rather than the frame retracted: the caller then shows the request
   * as a card of its own, which is a question the reader can actually answer.
   */
  async insertHitlExtras(this: any, state, hitl) {
    const extras = hitl.extras ?? [];
    if (extras.length === 0) return;
    const ids = extras.map((element) => element?.element_id).filter((id) => typeof id === 'string' && id);
    // Two attempts, and only for one reason: a form left behind by a round that did not take its own
    // away. The ids are fixed, so the second round's insert answers `300301` — and clearing that
    // leftover is the whole point, because a prompt whose form is missing is one the reader cannot
    // answer (the slot says so and the request goes out as a card of its own).
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.cardkit.insertElements(
          state.cardId,
          'insert_before',
          PROGRESS_ELEMENT_ID,
          extras,
          seq(this, state),
        );
      } catch (error) {
        if (attempt === 0 && isDuplicateId(error) && ids.length > 0) {
          for (const id of ids) await this.dropElement(state, id);
          continue;
        }
        this.log.warn('a prompt could not put its form on the live card', {
          conversationKey: state.conversationKey,
          error: describeFeishuError(error),
        });
        this.trail.recordFailure?.('hitl.extras-failed', {
          conversationKey: state.conversationKey,
          error: describeFeishuError(error),
        });
        if (state.hitl === hitl) {
          state.hitl.extrasFailed = true;
          state.hitl.queued = undefined;
        }
        return;
      }
      // Armed only now: `hitlExtras` is "what a settle still has to delete", and a delete for an element
      // the card does not have fails the whole batch, patch included.
      if (state.hitl === hitl) {
        state.hitlExtras = ids;
      }
      // **A form needs a card that is not mid-typewriter.**
      //
      // The live card runs in Feishu's `streaming_mode`, where the client is playing out text it was
      // handed (`print_frequency_ms` / `print_step` / `print_strategy: 'delay'`) — the card is in a
      // *re-rendering* state by design. Interactive fields inside a card in that state do not keep what
      // the reader puts in them: the reported symptom was a `select_static` that snapped back to
      // 「请选择一项」 on every pick and an `input` that took nothing at all, with **no write from this
      // side** during the whole wait (the trail recorded zero pushes for ten minutes). Streaming is
      // closed the moment the form lands, and the typewriter re-opens it by itself on the next frame
      // that adapts the pace (`updateStreamingPace` restates `streaming_mode: true`), so answering and
      // then watching the rest of the answer arrive both still work.
      //
      // The answer has normally drained anyway — the turn is blocked on the reader — so this costs
      // nothing the reader would otherwise have seen typed.
      await this.cardkit.finishStreaming(state.cardId, seq(this, state)).catch((error) => {
        this.log.debug('could not close streaming under a form', {
          conversationKey: state.conversationKey,
          error: describeFeishuError(error),
        });
      });
      state.streamingPausedForHitl = true;
      return;
    }
  },

  /**
   * Take one element away, best effort.
   *
   * Its own call, never a `delete_elements` action inside a batch: a batch is atomic on Feishu's side,
   * so a delete that names an element the card does not have fails **the patch beside it** — which is
   * how a settle turns into a prompt that never goes away. Nothing here is worth failing a frame over,
   * and the alternative to a leftover form is one the reader can still submit.
   */
  async dropElement(this: any, state, elementId) {
    try {
      await this.cardkit.deleteElement(state.cardId, elementId, seq(this, state));
      return true;
    } catch (error) {
      this.log.debug('could not remove a prompt element', {
        conversationKey: state.conversationKey,
        elementId,
        error: describeFeishuError(error),
      });
      return false;
    }
  },

  /**
   * Demote short transitional narration spoken before a tool call into the collapsible thinking chain.
   *
   * Models frequently stream prose before invoking a tool — e.g. "我先查看一下配置文件…" or "接下来我
   * 修改代码…". That one-liner belongs in the collapsible panel as a compact thought node. Everything
   * that reads like an intermediate reply (a conclusion, partial report, multi-sentence explanation —
   * see `isIntermediateReplyProse`) stays on the answer card, because that text is the model speaking
   * to the user (`agent_message_chunk`), not thinking, and demoting it made mid-turn replies vanish
   * from the body (and from CoT once its event budget was exhausted).
   */
  demoteAnswerToThought(this: any, conversationKey) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    if (state.cotCardOpenTimer) {
      clearTimeout(state.cotCardOpenTimer);
      state.cotCardOpenTimer = undefined;
    }
    const baseLen = state.carriedAnswerLength ?? 0;
    const rawSegment = state.answer.slice(baseLen);
    const preToolText = rawSegment.trim();
    // Never wipe an intermediate reply off the answer card just because the agent kept working:
    // conclusions and partial reports stream as `agent_message_chunk` (the model speaking to the
    // user), so they belong in the body. Only short transitional narration is demoted.
    if (preToolText && isIntermediateReplyProse(preToolText)) {
      state.carriedAnswerLength = state.answer.length;
      state.answerBreakPending = true;
      state.lastThoughtSnapshot = state.thinkingText;
      dirty(this, state);
      return;
    }
    const newThinking = state.thinkingText.slice(state.lastThoughtSnapshot?.length ?? 0).trim();
    const candidate = preToolText || newThinking;
    const fromReasoning = !preToolText && Boolean(newThinking);
    let addedThought = false;
    if (candidate) {
      const summary = summarizeThought(candidate, { fromReasoning, clientType: state.clientType });
      if (summary && state.thoughts.at(-1)?.text !== summary) {
        state.thoughts.push({
          text: summary,
          todoIndex: state.activeTodo ?? -1,
          toolIndex: state.tools.length,
        });
        addedThought = true;
      }
      state.lastThoughtSnapshot = state.thinkingText;
    }
    if (preToolText) {
      state.cot?.appendIntermediateText?.(preToolText);
      state.answer = state.answer.slice(0, baseLen);
      state.renderedAnswer = undefined;
      if (baseLen === 0) {
        state.answerOverflow = 0;
        state.overflowParts = undefined;
        if (state.panelState === 'absent') {
          state.panelExpanded = true;
        }
      } else {
        state.answerBreakPending = true;
      }
      this.advanceTimeline(state);
      this.rebuildDetail(state);
      dirty(this, state);
    } else {
      if (rawSegment) {
        state.answer = state.answer.slice(0, baseLen);
        if (baseLen > 0) state.answerBreakPending = true;
      }
      if (addedThought) {
        this.advanceTimeline(state);
        dirty(this, state);
      }
    }
  },

  /**
   * Lock the prose spoken before `ask_user_question` so it stays in the live card body.
   *
   * Unlike `read` or `bash`, where pre-tool prose is a brief narration ("我先查看一下配置…"), the text
   * spoken right before asking the user a question is the explanation, previous-round answer, or
   * proposed plan that the question refers to. Demoting it into the process panel erased the body
   * right as the question appeared. Locking `carriedAnswerLength` here keeps this segment on the
   * card across subsequent tool calls after the user answers.
   */
  preserveAnswerBeforeQuestion(this: any, conversationKey) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return undefined;
    const baseLen = state.carriedAnswerLength ?? 0;
    const segment = state.answer.slice(baseLen).trim();
    const newThinking = state.thinkingText.slice(state.lastThoughtSnapshot?.length ?? 0).trim();
    if (!segment && newThinking) {
      const summary = summarizeThought(newThinking, { fromReasoning: true, clientType: state.clientType });
      if (summary && state.thoughts.at(-1)?.text !== summary) {
        state.thoughts.push({
          text: summary,
          todoIndex: state.activeTodo ?? -1,
          toolIndex: state.tools.length,
        });
        this.advanceTimeline(state);
      }
    }
    state.lastThoughtSnapshot = state.thinkingText;
    if (segment) {
      state.carriedAnswerLength = state.answer.length;
      state.answerBreakPending = true;
      state.panelExpanded = false;
      if (state.cotDeferredCard && !state.cot) this.ensureAnswerCardOpen?.(state);
      this.rebuildDetail(state);
      dirty(this, state);
      return segment;
    }
    return undefined;
  },

  /** A tool call started: it becomes the status line, not a row, until it finishes. */
  toolStarted(this: any, conversationKey, { name, args, callId }: any) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    if (state.cotCardOpenTimer) {
      clearTimeout(state.cotCardOpenTimer);
      state.cotCardOpenTimer = undefined;
    }
    this.touch(state);
    this.noteAdoptedFrame(state);
    const maxColumns = layoutProfileFor(state.clientType).liveToolColumns ?? 48;
    const detail = toolCallDetail(name, args, { maxColumns, cwd: state.cwd });
    const existing = callId ? state.tools.find((tool) => tool.callId === callId) : undefined;
    if (existing) {
      if (name && name !== 'tool') existing.name = name;
      if (detail) existing.detail = detail;
      if (args && typeof args === 'object') {
        existing.args = { ...(existing.args ?? {}), ...args };
      }
    } else {
      state.tools.push({
        name,
        // Kept so the result can find **this** call. Matching by name alone is what leaves a phantom row
        // spinning forever when two calls to one tool overlap and the results arrive out of order.
        callId,
        detail,
        ...(args && typeof args === 'object' ? { args } : {}),
        status: 'running',
        startedAt: Date.now(),
        // Which plan step this call serves. `-1` means it ran before the model wrote a plan.
        todoIndex: state.activeTodo ?? -1,
      });
    }
    state.cot?.toolStarted?.({
      callId,
      name: existing?.name ?? name,
      args: existing?.args ?? args,
    });
    // **The status line is set here, not by the caller.** Every path that starts a tool goes through
    // this method — the durable feed, an adopted card replaying its frames — and one of them forgetting
    // to say what is running is how the line went back to a generic sentence while work was happening.
    this.noteActivity(conversationKey, { kind: activityOf(existing?.name ?? name), name: existing?.name ?? name, args });
    // Where the agent works: a command's cwd or a write's path may name another checkout.
    this.noteToolPlace?.(state, existing?.name ?? name, existing?.args ?? args);
    if (state.thinkingSince) {
      state.thinkingElapsedSec = Math.max(
        state.thinkingElapsedSec ?? 0,
        Math.max(1, Math.round((Date.now() - state.thinkingSince) / 1000)),
      );
    }
    state.thinkingSince = undefined;
    if (state.thinkingText && !state.thinkingText.endsWith('\n\n')) {
      state.thinkingBreakPending = true;
    }
    if ((existing && existing.status !== 'running') || state.thoughts.length > 0) {
      this.advanceTimeline(state);
    }
    this.rebuildDetail(state);
    dirty(this, state);
  },

  /** Stream live in-progress tool/terminal output into native CoT and refresh the turn's safety valve. */
  toolProgress(this: any, conversationKey, { callId, name, delta, snapshot, elapsedSeconds }: any = {}) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    this.touch(state);
    state.cot?.toolProgress?.({ callId, name, delta, snapshot, elapsedSeconds });
  },

  /** A tool call finished: it becomes a row in the work log and native CoT. */
  toolFinished(this: any, conversationKey, { name, callId, args, error, summary, rawResult }: any) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    this.touch(state);
    // By id first: it identifies one call exactly. The name is only a fallback for an event that came
    // without one.
    const running = state.tools.filter((tool) => tool.status === 'running');
    const entry =
      (callId ? running.find((tool) => tool.callId === callId) : undefined) ??
      [...running].reverse().find((tool) => tool.name === name);
    const finished = entry ?? { name, callId, detail: '', status: 'done', todoIndex: state.activeTodo ?? -1 };
    if (!entry) state.tools.push(finished);
    if (name && name !== '工具' && (!finished.name || finished.name === 'tool')) {
      finished.name = name;
    }
    if (args && typeof args === 'object') {
      finished.args = { ...(finished.args ?? {}), ...args };
    }
    finished.status = error ? 'error' : 'done';
    finished.durationMs = finished.startedAt ? Date.now() - finished.startedAt : undefined;
    if (summary) finished.summary = summary;
    state.cot?.toolFinished?.({
      callId: finished.callId ?? callId,
      name: finished.name,
      args: finished.args ?? args,
      error: Boolean(error),
      summary,
      rawResult,
      durationMs: finished.durationMs,
    });

    // A finished command may have been `git checkout` / `git worktree add`: re-read the placement.
    this.noteToolPlace?.(state, finished.name, finished.args ?? args);

    // Nothing is being called any more. The status falls back to the turn being in the model's hands,
    // and the next call picks a phrase up again — leaving the finished tool's phrase up would claim
    // work that is over.
    const stillRunning = state.tools.filter((tool) => tool.status === 'running');
    if (stillRunning.length === 0) {
      this.noteActivity(conversationKey, undefined);
    } else {
      const lastRunning = stillRunning[stillRunning.length - 1];
      this.noteActivity(conversationKey, {
        kind: activityOf(lastRunning.name),
        name: lastRunning.name,
        args:
          lastRunning.args ??
          (lastRunning.detail ? { path: lastRunning.detail, command: lastRunning.detail } : {}),
      });
    }
    // An intermediate reply kept on the body while the tool ran must not wait for the *next* text
    // delta to become visible: nothing may stream for a while after a tool result, and the reader
    // is staring at a card that already has the answer buffered.
    if (
      state.cotDeferredCard &&
      stillRunning.length === 0 &&
      !state.activity?.preparing &&
      state.answer.length > (state.carriedAnswerLength ?? 0)
    ) {
      this.ensureAnswerCardOpen?.(state);
    }
    this.advanceTimeline(state);
    this.rebuildDetail(state);
    dirty(this, state);
  },

  /**
   * A message the reader sent while the turn was already running.
   *
   * Confirmation, not content: the panel says the follow-up arrived and whether it was taken into the
   * running work or queued behind it. Reading it back to them would be noise — they wrote it.
   */
  noteSteering(this: any, conversationKey, { text, queued }: any) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    state.steering.push({ text: String(text).slice(0, 80), queued });
    if (!queued && text) state.cot?.noteEvent?.('补充指令', String(text).slice(0, 120));
    // The notices are the head of the work log, so they are rebuilt with it — not with the detail
    // sections, which is where they would silently never appear.
    this.advanceTimeline(state);
    this.rebuildDetail(state);
    dirty(this, state);
  },

  /**
   * The model the reader picked could not be applied, so this turn is still on the previous one.
   *
   * Shown before any tool runs: the status line carries it while the card is otherwise empty, and
   * the process panel keeps it once the work log starts.
   */
  noteModelApply(this: any, conversationKey, reason) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    state.modelApply = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (state.modelApply) state.cot?.noteEvent?.('模型未切换', state.modelApply);
    this.advanceTimeline(state);
    this.rebuildDetail(state);
    dirty(this, state);
  },

  /** A model attempt that failed and is being retried, so a pause has an explanation. */
  noteRetry(this: any, conversationKey, reason) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    const text = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 90);
    state.retries.push(text || '未知原因');
    state.cot?.noteEvent?.('模型重试', text || '未知原因');
    this.advanceTimeline(state);
    this.rebuildDetail(state);
    dirty(this, state);
  },

  /** Context folded away mid-turn, and how much of it. */
  noteCompaction(this: any, conversationKey, tokens) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    state.compactions.push(tokens);
    state.cot?.noteEvent?.('压缩上下文', `已折叠约 ${Math.max(1, Math.round((Number(tokens) || 0) / 1000))}K tokens`);
    this.advanceTimeline(state);
    this.rebuildDetail(state);
    dirty(this, state);
  },

  /**
   * Follow an in-flight model lookup, and remember where it landed.
   *
   * **The lookup is slower than a short turn.** It reads the session's model selection and then has the
   * vendor's icon *uploaded* to Feishu — a network call whose result is cached per name, which is why
   * the tail lost its model only sometimes and mostly on the first turn after a reload. Setting the
   * state from a `.then` could therefore arrive after the card had already been finished, where a
   * finished card drops it by design.
   *
   * So the promise is kept on the state and `finish` waits for it, bounded — and what it resolves to is
   * remembered per conversation, so every later card starts with it and never waits again.
   *
   * **This is the only way a model reaches a card.** A synchronous `setModel(key, model)` sat beside it
   * and had three callers, all of them in the test suite: production never used it, which is why the
   * audit's widened `1g` reported it. Setting the model without going through the promise is exactly the
   * race this method exists to close.
   *
   * @param {string} conversationKey
   * @param {Promise<{model: string, provider?: string, vendorIconKey?: string}|undefined>} task
   */
  trackModel(this: any, conversationKey, task) {
    const pending = Promise.resolve(task)
      .then((model) => {
        if (!model?.model) return undefined;
        this.models.set(conversationKey, model);
        // A live card takes it as soon as it lands — the terminal one is handled by `settleModel`.
        const live = this.active.get(conversationKey);
        if (live && !live.finished) {
          live.model = model;
          arm(this, live);
        }
        return model;
      })
      .catch((error) => {
        // Recorded, because "the tail has no model" and "the lookup never resolved" are otherwise the
        // same story from the outside — which is what made this intermittent report hard to place.
        this.trail?.recordFailure?.('model.lookup-failed', {
          conversationKey,
          error: String(error?.message ?? error),
        });
        return undefined;
      });
    const state = this.active.get(conversationKey);
    if (state) state.modelPending = pending;
    return pending;
  },

  /**
   * Let a model lookup that is already in flight finish before the terminal card is built.
   *
   * **Bounded, because the tail is not worth stalling a reply for.** Past the budget the card is written
   * without the model and the miss is recorded — a turn that took longer than the budget to resolve its
   * own model has something more interesting going on than its footer.
   */
  async settleModel(this: any, state) {
    if (state.model || !state.modelPending) return;
    const pending = state.modelPending;
    const settled = await Promise.race([
      pending,
      new Promise<any>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), MODEL_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (settled?.model) state.model = settled;
    else if (!state.model) {
      this.trail?.recordFailure?.('model.tail-missing', {
        conversationKey: state.conversationKey,
        sessionId: state.sessionId,
        waitedMs: MODEL_WAIT_MS,
      });
    }
  },

  /** Whether this conversation has a turn in flight, i.e. a reply card that is still being written. */
  isLive(this: any, conversationKey) {
    const state = this.active.get(conversationKey);
    return Boolean(state && !state.finished);
  },

  /**
   * Immediately update the progress bar to "正在停止…" and remove the stop button when the user clicks
   * stop or sends `/stop`, before `turn/end` arrives from the Host.
   */
  markStopping(this: any, conversationKey, { preserveQueue = false }: any = {}) {
    if (!preserveQueue) this.queuedTurnInputs.delete(conversationKey);
    const state = this.active.get(conversationKey);
    if (!state || state.finished || state.stopping) return;
    state.stopping = true;
    state.stopDropPending = true;
    if (!preserveQueue) {
      state.turnsAhead = 0;
      state.queuedTurns = 0;
    }
    state.cot?.noteStopping?.();
    if (state.stopGrace) clearTimeout(state.stopGrace);
    state.stopGrace = setTimeout(() => {
      state.stopGrace = undefined;
      if (state.finished || state.finalizing || this.active.get(conversationKey) !== state) return;
      this.finalize(conversationKey, { reason: 'aborted', preserveQueue });
    }, 5_000);
    state.stopGrace.unref?.();
    dirty(this, state);
  },

  // ── feed badge ("即时提醒") ──────────────────────────────────────────────────────
  //
  // Three layers, so the ownership rule is stated once instead of patched into each rule:
  //
  //   1. `feedBadgeCall` — the raw API call plus its shared bookkeeping (permission backoff, the
  //      process's pin memory, button sync). No policy.
  //   2. `setFeedTimeSensitive` / `clearFeedTimeSensitive` — the **automatic** rules' entry points
  //      (long turn / error / waiting prompt; the blind clear on a message; the HITL settle clear).
  //      Both ask one question first: does this (chat, user) belong to a manual owner? If yes they
  //      do nothing — a reader who pressed the pin button controls their badge from then on,
  //      permanently, in both directions.
  //   3. `toggleFeedPin` — the reader's own button. It alone writes ownership, and only after the
  //      API call succeeded; it skips the automatic paths' dedupe and backoff entirely.
  //
  // Ownership is per (chatId, openId) because the badge is per-user (`user_ids`), and it is durable
  // (`feed.ts`) because the blind clear exists to reach badges that outlived their process — an
  // in-memory ownership mark would let the first message after a restart take down a manual pin.

  /**
   * The raw badge call and its bookkeeping. Best-effort and negative-cached on permission denial
   * (`99991672`), matching `agent-runtime-be`'s `FeedCardManager`: missing the optional
   * `im:datasync.feed_card.time_sensitive:write` scope logs once and backs off for 30 minutes
   * rather than failing noisily on every turn.
   */
  async feedBadgeCall(this: any, chatId, openId, pinned, chatType) {
    if (!this.openApi?.setChatTimeSensitive) return false;
    if (Date.now() < this.feedDeniedUntil) return false;
    if (!chatId || typeof openId !== 'string' || !openId.startsWith('ou_')) return false;
    try {
      await this.openApi.setChatTimeSensitive(chatId, [openId], pinned, { chatType });
      if (pinned) {
        this.feedPinned.add(`${chatId}|${openId}`);
        // Something is pinned again, so the blind clear that keeps an unknown chat honest is owed
        // anew — for the user this pin names, not for members whose badge is already down.
        this.feedCleared.delete(`${chatId}|${openId}`);
      } else {
        this.feedPinned.delete(`${chatId}|${openId}`);
        this.feedCleared.add(`${chatId}|${openId}`);
        this.feedClearRetryAt?.delete(chatId);
      }
      this.syncFeedPinCards(chatId, pinned, openId);
      return true;
    } catch (error) {
      if (pinned && (error?.code === 99991672 || /99991672/.test(String(error?.message ?? '')))) {
        this.feedDeniedUntil = Date.now() + 30 * 60_000;
      }
      if (!pinned) this.feedClearRetryAt?.set(chatId, Date.now() + FEED_CLEAR_RETRY_MS);
      this.log.debug('could not update chat feed time-sensitive reminder', {
        chatId,
        openId,
        pinned,
        error: String(error?.message ?? error),
      });
      return false;
    }
  },

  /**
   * The automatic rules' pin (long turn / error / waiting prompt). A (chat, user) the reader has
   * taken over by hand is never auto-pinned — see the layer note above.
   *
   * @param {string} conversationKey
   * @param {boolean} timeSensitive
   */
  async setFeedTimeSensitive(this: any, conversationKey, timeSensitive, triggerOverride) {
    const trigger = triggerOverride ?? this.triggers.get(conversationKey);
    const chatId = trigger?.chatId ?? this.chatIdOf(conversationKey);
    const senderId = trigger?.senderId;
    if (!chatId || typeof senderId !== 'string' || !senderId.startsWith('ou_')) return false;
    const type = this.feedChatType(chatId, trigger?.chatType) ?? 'p2p';
    if (!timeSensitive) return this.clearFeedTimeSensitive(chatId, senderId, type);
    if (this.feedPins?.isManual(chatId, senderId)) return false;
    return this.feedBadgeCall(chatId, senderId, true, type);
  },

  /**
   * Which feed endpoint a chat takes: the bot's direct-chat card (`p2p`) or the group's own (`group`).
   *
   * Asked of what is actually known, never of the conversation key's shape: keys used to be
   * `chatId:user` for groups, and since they became the bare chat id a "contains a colon" guess
   * called every group a direct chat — so an unpin sent from a group cleared the bot's p2p card
   * instead, and the group stayed pinned.
   */
  feedChatType(this: any, chatId, hint?: string) {
    if (hint === 'group' || hint === 'p2p') return hint;
    const triggerType = [...(this.triggers?.values?.() ?? [])].find((t: any) => t?.chatId === chatId)?.chatType;
    if (triggerType === 'group' || triggerType === 'p2p') return triggerType;
    if (this.router?.state?.groupFor?.(chatId)) return 'group';
    return undefined;
  },

  /**
   * {@link feedChatType}, falling back to Feishu itself for a chat nothing local knows (no message
   * since a restart, no group record). Only the reader's click pays for that round trip.
   */
  async resolveFeedChatType(this: any, chatId, hint?: string) {
    const known = this.feedChatType(chatId, hint);
    if (known) return known;
    if (typeof this.openApi?.getChat === 'function') {
      try {
        const chat = await this.openApi.getChat(chatId);
        if (chat?.chat_mode === 'p2p') return 'p2p';
        if (chat?.chat_mode) return 'group';
      } catch {
        // Unknown: fall through to the direct-chat default.
      }
    }
    return 'p2p';
  },

  /**
   * The automatic rules' clear: the user re-entered or spoke in the chat, or a prompt settled.
   *
   * **`feedPinned` is process memory, so it cannot be the condition for clearing.** A badge set by the
   * previous process is invisible here, and the reader cannot dismiss an *automatic* badge from their
   * side at all: a group's feed card belongs to the app, and the only way to take it down is this call.
   * A restarted gateway therefore used to leave a group glued to the top of the message list forever —
   * the symptom a reader reports as 「即时提醒删不掉」.
   *
   * So an *unknown* chat is cleared once instead of being assumed clear. The call is idempotent on
   * Feishu's side, and `feedCleared` keeps it to one blind round trip per (chat, user) until something
   * pins it again. A **manual** badge is the exception the ownership rule names: the reader who pinned
   * it by hand dismisses it by hand, so this path never touches it — before or after a restart.
   */
  async clearFeedTimeSensitive(this: any, chatId, openId, chatType = 'p2p') {
    if (!chatId) return false;
    if (!this.openApi?.setChatTimeSensitive || Date.now() < this.feedDeniedUntil) return false;
    if (typeof openId !== 'string' || !openId.startsWith('ou_')) return false;
    if (this.feedPins?.isManual(chatId, openId)) return false;
    // The dedupe is per (chat, user): the badge is per-user (`user_ids`), and one member's clear
    // must not swallow another member's. Keyed by chat alone it did exactly that — the auto pin
    // (scoped to the sender) stayed up for everyone the blind clear had not named.
    const clearedKey = `${chatId}|${openId}`;
    if (!this.feedPinned.has(clearedKey) && this.feedCleared.has(clearedKey)) return false;
    // A failed clear waits before the chat is asked again, so a Feishu outage costs one call per
    // chat per minute rather than one per incoming message.
    const retryAt = this.feedClearRetryAt?.get(chatId) ?? 0;
    if (Date.now() < retryAt) return false;
    return this.feedBadgeCall(chatId, openId, false, chatType);
  },

  /**
   * Keep the reader's own cards' pin buttons in step with their feed-pin state. The badge is
   * per-user (`user_ids`), so the sync is scoped to the user the pin/clear named: one member's
   * toggle must not repaint another member's buttons. A card this process did not pin for that
   * user keeps its button as rendered (the badge state for other users is not ours to claim).
   * Finished cards are patched through the same serialized path a late placement uses.
   */
  syncFeedPinCards(this: any, chatId, pinned, openId?) {
    try {
      const seen = new Set<any>();
      const consider = (state: any) => {
        if (!state || seen.has(state)) return;
        seen.add(state);
        if (state.chatId !== chatId && this.chatIdOf(state.conversationKey) !== chatId) return;
        // Scope to the user the API call named: the pin went to the turn's sender, the clear to
        // the entering/speaking member or the clicker. Without a user (legacy callers) fall back
        // to the turn's sender, the user the auto pin names.
        const forUser = openId ?? state.trigger?.senderId;
        if (forUser && state.trigger?.senderId && state.trigger.senderId !== forUser) return;
        if (state.feedPinned === pinned) return;
        state.feedPinned = pinned;
        if (!state.cardId) return;
        if (state.finished || state.finalizing) {
          if (typeof this.patchFinishedContext === 'function') this.patchFinishedContext(state);
        } else {
          dirty(this, state);
        }
      };
      for (const state of this.active.values()) consider(state);
      for (const state of this.closing.values()) consider(state);
      // A card whose turn finished earlier is out of both maps but still on screen: the badge is
      // per-chat, so its button follows the same clear/pin. The card store is bounded.
      for (const entry of this.cards?.values?.() ?? []) {
        const state = entry?.state;
        if (state) consider(state);
      }
    } catch {
      // A button's colour must never disturb the reply it decorates.
    }
  },

  /**
   * The reader's own pin toggle, from the header button — and the one place ownership is written.
   *
   * `want` is the state the clicked button asked for and it decides the direction: the button the
   * reader sees is rendered from their own view, while the process's pin memory may describe another
   * member's badge — deciding from it made a filled button's click pin *again* instead of clearing.
   *
   * A successful toggle hands this (chat, user) to the reader permanently: from then on the automatic
   * rules never pin or clear their badge (`feed.ts` keeps the decision across restarts). The manual
   * call goes straight to the API layer — the blind-clear dedupe and the failed-clear backoff belong
   * to the automatic path and must not swallow an explicit click. Ownership is recorded only after
   * the call succeeded, so a failed click leaves the pair with the automatic rules rather than
   * locked out with no badge. Returns the resulting state, or undefined when the path is unavailable.
   */
  async toggleFeedPin(this: any, conversationKey, openId, chatType, want?) {
    if (!this.openApi?.setChatTimeSensitive) return undefined;
    const chatId = this.chatIdOf(conversationKey);
    if (!chatId || typeof openId !== 'string' || !openId.startsWith('ou_')) return undefined;
    const type = await this.resolveFeedChatType(chatId, chatType);
    // The button's request wins when it is explicit; only a caller that cannot know (no `on`)
    // falls back to what this process remembers for this very user.
    const unpin = want === 0 ? true : want === 1 ? false : !this.feedPinned.has(`${chatId}|${openId}`);
    const ok = await this.feedBadgeCall(chatId, openId, !unpin, type);
    if (!ok) return undefined;
    this.feedPins?.set(chatId, openId, !unpin);
    return !unpin;
  },


  /**
   * Record the session's goal.
   *
   * **A one-line delegation, and the method stays.** The logic lives in
   * `lib/bridge/reply/blocks/goal.js`; this remains the manager's own API because the event bridge and
   * the goal chip's click handler call it by name, and an API that moves with every refactor is how a
   * refactor turns into a rewrite.
   */
  setGoal(this: any, conversationKey, view) {
    const state = this.active.get(conversationKey);
    if (view && state?.cotDeferredCard) this.ensureAnswerCardOpen?.(state);
    return setGoal(this, conversationKey, view);
  },

  /**
   * Pin the card that carries the session's goal, if that goal has one and this card is not already
   * the pinned one.
   *
   * Called from two sides on purpose: the goal can arrive before the card exists (so `setGoal` leaves
   * the work owed) and the card can be replaced under a goal that never changed (the open path calls
   * back here so the pin follows the newest card). See `blocks/goal.js` for why the pin moves rather
   * than accumulates.
   */
  pinGoalCard(this: any, state) {
    return syncGoalPin(this, state);
  },

  /**
   * Mark the card as changed and arm a write.
   *
   * A one-line delegation: the scheduling rules live in `lib/bridge/reply/coalescer.js`, and this stays
   * because callers holding a manager — the event bridge, and the tests — ask for it by name.
   */
  dirty(this: any, state) {
    return dirty(this, state);
  },

  /**
   * What the status line says right now.
   *
   * A one-line delegation, like `setGoal` above: the rendering rules live in
   * `lib/bridge/reply/render.js`, but this stays on the manager because the tests — and any caller
   * holding a manager — ask for it by name, and it is the single most-read string this channel produces.
   */
  statusText(this: any, state) {
    return statusText(state);
  },

  /** Record the messages waiting behind this turn; the logic is in `lib/bridge/reply/blocks/queue.js`. */
  setQueue(this: any, conversationKey, rows, options) {
    const state = this.active.get(conversationKey);
    if (Array.isArray(rows) && rows.length > 0 && state?.cotDeferredCard) {
      this.ensureAnswerCardOpen?.(state);
    }
    return setQueue(this, conversationKey, rows, options);
  },

  /**
   * Record what the turn changed on disk.
   *
   * Kept per card rather than per session: the summary belongs to one turn, and a later turn's
   * changes must never appear on an earlier reply's card.
   */
  setChanges(this: any, conversationKey, summary) {
    const mergeDiffSnippets = (targetState, incoming) => {
      if (!incoming || !Array.isArray(incoming.files)) return incoming;
      const observed = observedChanges(targetState?.tools ?? [], targetState?.cwd);
      if (!observed || !Array.isArray(observed.files) || observed.files.length === 0) return incoming;
      const norm = (p) =>
        String(p ?? '')
          .trim()
          .replace(/\\/g, '/')
          .replace(/^\.\//, '');
      const findObserved = (filePath) => {
        const np = norm(filePath);
        if (!np) return undefined;
        const base = np.split('/').pop();
        return (
          observed.files.find((f) => {
            const nf = norm(f?.path);
            return nf && (nf === np || nf.endsWith(`/${np}`) || np.endsWith(`/${nf}`));
          }) ?? (base ? observed.files.find((f) => norm(f?.path).split('/').pop() === base) : undefined)
        );
      };

      const enriched = incoming.files.map((file, origIdx) => {
        const matched = findObserved(file?.path);
        // Always prioritize `matched.diff` (extracted from this turn's actual `edit`/`write`
        // tool calls) over `file.diff` (whole-file git diff fallback) so the card shows
        // the exact code lines changed in this turn.
        const bestDiff = matched?.diff || file?.diff;
        const removed = Boolean(matched?.removed || file?.removed);
        const updated = {
          ...file,
          ...(bestDiff ? { diff: bestDiff } : {}),
          ...(removed ? { removed: true } : {}),
        };
        Object.defineProperty(updated, '_origIdx', { value: origIdx, enumerable: false });
        Object.defineProperty(updated, '_lastEditOrder', {
          value: Number(matched?._lastEditOrder) || 0,
          enumerable: false,
          configurable: true,
        });
        return updated;
      });

      const extraPresented = observed.files.filter(
        (obs) =>
          obs?._presented &&
          !incoming.files.some((inc) => findObserved(inc?.path) === obs),
      );
      for (const [idx, obs] of extraPresented.entries()) {
        const addedEntry = { path: obs.path, binary: true };
        Object.defineProperty(addedEntry, '_origIdx', {
          value: incoming.files.length + idx,
          enumerable: false,
        });
        Object.defineProperty(addedEntry, '_lastEditOrder', {
          value: Number(obs._lastEditOrder) || 1_000_000 + idx,
          enumerable: false,
          configurable: true,
        });
        enriched.push(addedEntry);
      }

      // Place files actually touched by tools in this turn first (most recently edited first),
      // while preserving original order among untouched files.
      if (enriched.some((f) => f._lastEditOrder > 0)) {
        enriched.sort((a, b) => {
          const aTouched = a._lastEditOrder > 0 ? 1 : 0;
          const bTouched = b._lastEditOrder > 0 ? 1 : 0;
          if (bTouched !== aTouched) return bTouched - aTouched;
          if (aTouched && b._lastEditOrder !== a._lastEditOrder) {
            return b._lastEditOrder - a._lastEditOrder;
          }
          return a._origIdx - b._origIdx;
        });
      }

      return {
        ...incoming,
        total: Math.max(Number(incoming.total) || 0, enriched.length),
        files: enriched,
      };
    };

    let ending;
    for (const c of this.closing.values()) {
      if (c?.conversationKey === conversationKey && !c.terminalBuilt && c.outcome !== 'continued') {
        ending = c;
      }
    }
    const state = this.active.get(conversationKey);
    if (
      state &&
      !state.finished &&
      !(ending && state.awaitingTurn && state.tools.length === 0 && !state.answer)
    ) {
      state.hasHostChanges = Boolean(summary);
      state.changes = mergeDiffSnippets(state, summary);
      this.rebuildDetail(state);
      dirty(this, state);
      return;
    }
    // The turn already ended but its terminal card is not built yet: the summary still makes it onto
    // the card, through the detail the terminal view reads.
    if (!ending || ending.terminalBuilt || !summary) return;
    ending.hasHostChanges = true;
    ending.changes = mergeDiffSnippets(ending, summary);
    this.rebuildDetail(ending, { final: true });
  },

  /**
   * Remember what the question carried, so a retry can fetch it again.
   *
   * Only the identity — the message and its file keys — never the bytes: the retry path re-reads them
   * from Feishu, and a finished card holding a base64 image would cost megabytes for a button that is
   * rarely pressed.
   */
  noteAttachments(this: any, conversationKey, attachments) {
    // **Always pending, never onto a live card.** A card that is active when this runs belongs to an
    // *earlier* turn — the inbound order is trigger → attachments → prompt → card — and writing the
    // new message's image keys onto it made that turn's retry resend the old question with the new
    // pictures. The identity waits here for its own card, which claims it by message id.
    this.pendingAttachments.set(conversationKey, attachments);
  },

  /** Replace the model's plan snapshot. */
  setTodos(this: any, conversationKey, todos) {
    const state = this.active.get(conversationKey);
    if (!state || state.finished) return;
    state.todos = Array.isArray(todos) ? todos : [];
    // The step in progress is what the next tool call belongs to. When the model creates or updates
    // a plan without marking any item `in_progress` yet, fall back to the first `pending` step, or
    // to the last `completed` step so calls never orphan as top-level steps 1..28 outside the plan.
    let activeIdx = state.todos.findIndex((todo) => todo?.status === 'in_progress');
    if (activeIdx < 0 && state.todos.length > 0) {
      activeIdx = state.todos.findIndex((todo) => todo?.status === 'pending');
      if (activeIdx < 0) {
        for (let i = state.todos.length - 1; i >= 0; i -= 1) {
          if (state.todos[i]?.status === 'completed') {
            activeIdx = i;
            break;
          }
        }
      }
      if (activeIdx < 0) activeIdx = 0;
    }
    state.activeTodo = activeIdx;
    // Retroactively attach any pre-plan calls (`todoIndex < 0`) to the first plan step (`0`)
    // when the plan is first created during the turn, so initial exploration nests cleanly under step 1.
    if (activeIdx >= 0 && Array.isArray(state.tools)) {
      for (const tool of state.tools) {
        if (tool && (tool.todoIndex === undefined || tool.todoIndex < 0)) {
          tool.todoIndex = 0;
        }
      }
    }
    if (activeIdx >= 0 && Array.isArray(state.thoughts)) {
      for (const thought of state.thoughts) {
        if (thought && (thought.todoIndex === undefined || thought.todoIndex < 0)) {
          thought.todoIndex = 0;
        }
      }
    }
    state.cot?.syncTodos?.(state.todos);
    // Already-recorded rows regroup: the plan moved, so what they belonged to may have too.
    this.advanceTimeline(state);
    this.rebuildDetail(state);
    dirty(this, state);
  },

  /**
   * Replace the background-task snapshot (AIR `asyncTasks`).
   *
   * The engine sends the whole registry on every lifecycle edge, so this is a replace, not a
   * merge. The CoT gets one long-lived row per task: a spawn opens it under the task's own call
   * id (`bg:<id>`, never colliding with the Bash call that detached), a terminal state closes it.
   * The Bash tool row itself already completed when the command detached — the background row is
   * the honest continuation, not a second copy of the tool.
   */
  setBgTasks(this: any, conversationKey, tasks, sessionId?) {
    const state = this.bgOwners.get(conversationKey);
    if (!state || state.recalled || (sessionId && sessionId !== state.sessionId)) return;
    const registry = Array.isArray(tasks) ? tasks : [];
    const next = registry.filter((task) => task.state === 'running' || task.state === 'stopping' ||
      state.bgTasks.some((known) => known.id === task.id)).map((task) => ({ ...task }));
    const prevById = new Map<string, any>((state.bgTasks ?? []).map((t: any) => [t.id, t]));
    state.bgTasks = next;
    if (this.active.get(conversationKey) !== state) {
      this.refreshFinishedBg(state, true);
      return;
    }
    if (next.length && state.cotDeferredCard) this.ensureAnswerCardOpen(state);
    for (const task of next) {
      const callId = `bg:${task.id}`;
      const prev = prevById.get(task.id);
      const name = String(task.name ?? task.description ?? '').trim() || '后台任务';
      if (!prev) {
        this.toolStarted(conversationKey, { name: 'background_task', args: { description: name }, callId });
      }
      if (task.state !== 'running' && (!prev || prev.state === 'running' || prev.state === 'stopping')) {
        this.toolFinished(conversationKey, {
          name: 'background_task',
          callId,
          error: task.state === 'failed',
          summary: String(task.summary ?? '').trim() || (task.state === 'completed' ? '已完成' : task.state === 'stopped' ? '已停止' : undefined),
        });
      }
    }
    dirty(this, state);
  },

  /**
   * Mark one background task as stopping, the instant its stop button is clicked.
   *
   * Feedback before the round-trip: the row says 「停止中…」 while the adapter decides. The real
   * terminal state arrives as a registry edge (`setBgTasks`) and overwrites this — including the
   * case where the task had already finished on its own, which then reads as the truth, not an error.
   */
  markBgTaskStopping(this: any, conversationKey, taskId, sessionId?) {
    const state = this.bgOwners.get(conversationKey);
    if (!state || state.recalled || (sessionId && state.sessionId !== sessionId)) return false;
    const task = (state.bgTasks ?? []).find((t: any) => t.id === taskId);
    if (!task || task.state !== 'running') return;
    task.state = 'stopping';
    if (this.active.get(conversationKey) === state) dirty(this, state);
    else this.refreshFinishedBg(state, true);
    return true;
  },

  /** Record a Plan mode `.plan.md` artifact produced during this turn for the finished card's tail buttons. */
  setPlanArtifact(this: any, conversationKey, planArtifact) {
    const state = this.active.get(conversationKey);
    if (state && !state.finished) {
      state.planArtifact = planArtifact;
      return;
    }
    for (const c of this.closing.values()) {
      if (c?.conversationKey === conversationKey && !c.terminalBuilt && c.outcome !== 'continued') {
        c.planArtifact = planArtifact;
      }
    }
  },

  /** Kept so existing call sites stay put. The chain is built when the card renders. */
  advanceTimeline() {
    // The live card draws `buildChainSteps` directly. The old scrolling work log is no longer
    // assembled on each tool event.
  },

  /** Recompute the panel's timing line and detail sections from the accumulated state. */
  rebuildDetail(this: any, state, options: any = {}) {
    // **The Host's summary when it exists, the channel's own observation when it does not.** A missing
    // 改动 section is indistinguishable from "this turn changed nothing", and the files this turn's own
    // edit calls named are a true answer to the reader's question even without the line counts the Host
    // would have added. `hasHostChanges` keeps the authoritative Host summary once `setChanges` arrives,
    // while recomputing `observedChanges(state.tools)` as new edit/write calls arrive mid-turn.
    if (!state.hasHostChanges) {
      state.changes = observedChanges(state.tools, state.cwd) ?? state.changes;
    }
    // When native CoT owns the thinking/tool timeline (`showPanel === false` or live `state.cot`),
    // skip the O(N) legacy process-panel Markdown serialization on every tool event.
    if (!options?.final && (state.showPanel === false || state.cot || state.cotDelivered)) {
      return;
    }
    state.timing =
      timingHeader(
        state.thinkingSince
          ? Math.round((Date.now() - state.thinkingSince) / 1000)
          : state.thinkingElapsedSec,
      ) ?? '';
    state.detail = processDetailMarkdown(
      {
        // The turn's one-line verdict, at the head of the panel: what changed and whether it worked.
        // A reader who opens the panel came for this.
        //
        // `running` is passed or the verdict is announced **mid-turn**: with tools already finished and
        // one still going, it said 「全部成功」 while the work was not done.
        verdict: verdictLine({ tools: state.tools, changes: state.changes, running: state.running }),
        todos: state.todos,
        changes: state.changes,
        tools: state.tools,
        skills: state.skills,
        interactions: state.interactions,
        degradations: state.degradations,
        steering: state.steering,
        retries: state.retries,
        compactions: state.compactions,
        modelApply: state.modelApply,
        activeDurationMs: Date.now() - state.startedAt,
        clientType: state.clientType,
      },
      options,
    );
  },

  /**
   * The files this turn's own calls said they touched — see {@link rebuildDetail}.
   *
   * Deliberately only the file list: an `edit` call names its path and never its diff size, and inventing
   * a `+0 −0` for it would be a number the channel never measured. The section is honest about which
   * source it came from (it is titled the same way either way, but with no counts it prints only names).
   */

  /**
   * The session's running totals for the tail line.
   *
   * A failure here costs the tail its second half and nothing else: the provider reads a projection
   * the Host may not serve, and a card whose statistics are missing is still a correct card.
   */
  sessionStats(this: any, state) {
    try {
      return this.stats?.(state.sessionId);
    } catch (error) {
      this.log.debug('could not read the session totals', {
        conversationKey: state.conversationKey,
        error: String(error?.message ?? error),
      });
      return undefined;
    }
  },


};
