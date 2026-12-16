/**
 * What Feishu's answer to a write means, and what state it leaves behind.
 *
 * **This is the module that was learned the hard way.** Every failure a card write can produce is
 * classified here, and every one of those classifications moves a slot's tri-state — so a wrong reading
 * is not a wrong log line, it is a card that stops updating, a prompt that vanishes, or an element that
 * appears twice. Three of them were fixed by reading live sessions rather than by reasoning:
 *
 *  - a patch refused with 「not find elementID : process」 left the state at `present`, so the same patch
 *    was re-sent every heartbeat for as long as the card lived — 300 rows in one diagnostics file;
 *  - a rejection (`300315`) was read as *missing element* because both messages contain the word
 *    "element", which flipped a prompt between "on the card" and "not inserted" 19 times in one round;
 *  - a duplicate id (`300301`) meant "the insert failed" instead of "the slot is already there", which
 *    sent every question after a stale form to a second card.
 *
 * Kept apart from the manager so the whole vocabulary can be read — and tested — in one place.
 *
 * @module src/channels/feishu/bridge/reply/outcome
 */

import {
  ANSWER_ELEMENT_ID,
  PROCESS_ELEMENT_ID,
  PROGRESS_ELEMENT_ID,
  PROGRESS_STATUS_ELEMENT_ID,
} from '../../cards/stream/index.js';
import { CONTEXT_ELEMENT_ID } from '../../cards/stream/context.js';
import {
  PROCESS_DETAIL_ELEMENT_ID,
  PROCESS_THINKING_ELEMENT_ID,
  PROCESS_TIMING_ELEMENT_ID,
} from '../../cards/process/index.js';
import { CODE_CHANGES_ELEMENT_ID } from '../../cards/process/codeblock.js';
import { QUEUE_ELEMENT_ID } from '../../cards/stream/queue.js';
import { GOAL_ELEMENT_ID } from '../../cards/stream/goal.js';
import { PLAN_PROGRESS_ELEMENT_ID } from '../../cards/stream/plan-progress.js';
import { BG_TASKS_ELEMENT_ID } from '../../cards/stream/bg-tasks.js';

const PROCESS_CHILD_IDS = new Set<any>([
  PROCESS_TIMING_ELEMENT_ID,
  PROCESS_THINKING_ELEMENT_ID,
  PROCESS_DETAIL_ELEMENT_ID,
]);

/** How many times a prompt's patch is retried before the slot stops costing a frame per tick. */
const HITL_UPDATE_ATTEMPTS = 3;

/**
 * Whether a card write failed because the card's streaming mode is closed.
 *
 * Feishu answers `300309` to every element write, pace update and content write once streaming is
 * off — which is what a card looks like when the instance that closed it went away, or when an
 * adopted card had already been settled once. A full card update needs no streaming mode and re-opens
 * it, so this is a recoverable state rather than a failed card.
 */
export function isStreamingClosed(error) {
  // `200850` is the same state reached by time: streaming mode closes itself after ten minutes.
  return /300309|200850|streaming mode is closed|streaming timeout/i.test(feishuErrorText(error));
}

/**
 * Everything a failure says about itself, in one string for the classifiers below.
 *
 * Feishu reports a business failure in two shapes: HTTP 200 with a non-zero `code` (turned into an
 * `Error` carrying it by `checked`), and an HTTP 4xx the SDK rethrows as an axios error, whose message
 * is only "Request failed with status code 400" and whose code is in `response.data`. A classifier
 * that read only the first shape silently missed every failure of the second.
 */
export function feishuErrorText(error) {
  const data = error?.response?.data;
  return `${error?.code ?? ''} ${error?.message ?? ''} ${data?.code ?? ''} ${data?.msg ?? ''}`;
}

const MISSING_ELEMENT_TEXT = /not\s+find|not\s+found|does\s+not\s+exist|doesn't\s+exist|不存在/i;

/**
 * The element id Feishu named as missing, when its message names one.
 *
 * CardKit has emitted several spellings in production: `not find elementID: answer`,
 * `element_id answer does not exist`, and their Chinese equivalent. Keep extraction strict enough
 * that an unsupported element type cannot accidentally reset a live slot.
 *
 * @returns {string|undefined}
 */
export function missingElementName(error) {
  const text = feishuErrorText(error);
  if (!MISSING_ELEMENT_TEXT.test(text)) return undefined;
  const patterns = [
    /not\s+find\s+(?:the\s+)?(?:element(?:[_\s]?id)?|元素(?:\s*id)?)\s*[:：=]?\s*["'`]?([A-Za-z0-9_-]+)["'`]?/i,
    /(?:element(?:[_\s]?id)?|元素(?:\s*id)?)\s*[:：=]?\s*["'`]?([A-Za-z0-9_-]+)["'`]?\s*(?:was\s+)?(?:not\s+found|does\s+not\s+exist|doesn't\s+exist|不存在)/i,
    /element\s+with\s+(?:the\s+)?id\s*[:：=]?\s*["'`]?([A-Za-z0-9_-]+)["'`]?\s*(?:was\s+)?(?:not\s+found|does\s+not\s+exist|doesn't\s+exist)/i,
    /(?:not\s+found|does\s+not\s+exist|doesn't\s+exist|不存在)\s*[:：]?\s*(?:element(?:[_\s]?id)?|元素(?:\s*id)?)?\s*[:：=]?\s*["'`]?([A-Za-z0-9_-]+)["'`]?/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/** Whether a write failed because an element it addressed is not on the card. */
export function isMissingElement(error) {
  const text = feishuErrorText(error);
  // 300315 is overloaded. It is a schema rejection unless the message explicitly says a named
  // element is absent; treating every 300315 as one or the other caused permanent retry loops.
  if (/300315/i.test(text)) return Boolean(missingElementName(error));
  return /300313/i.test(text) || MISSING_ELEMENT_TEXT.test(text);
}

/** Whether Feishu named one of the status-bar elements every streaming card is opened with as missing. */
export function isMissingSkeleton(error) {
  const named = missingElementName(error);
  return named === PROGRESS_ELEMENT_ID || named === PROGRESS_STATUS_ELEMENT_ID;
}

/**
 * Whether a failure is the network rather than the request.
 *
 * A timeout or a reset says nothing about the card, so it is retried on the next tick instead of
 * being reported as a failed update — which, at one warning per tick, is how a slow network buries
 * every other line in the log.
 */
export function isTransient(error) {
  const text = feishuErrorText(error);
  // A 502/503/504 from Feishu's gateway (`code 2200 · Gateway timeout`) never reached CardKit, so it
  // says nothing about the card either.
  return /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|timeout of \d+ms exceeded|Gateway timeout|status code 50[234]\b/i.test(
    text,
  );
}

/**
 * Whether Feishu CardKit returned an transient internal server error (`300308`).
 */
export function isServerInternalError(error) {
  return /300308|Server Internal Error/i.test(feishuErrorText(error));
}

/**
 * Whether Feishu *rejected* the request rather than failed to deliver it.
 *
 * The difference decides whether a retry can ever work. A rejection is a verdict on the batch's own
 * content — an element that cannot live where it was put (`300315`), a duplicate `element_id`
 * (`300301`), a card past the 30 KB ceiling (`200860`) — so the same batch will be refused every
 * time it is sent, and sending it again once a frame is how a live card ends up writing nothing at
 * all, one warning per two seconds, for as long as the round lasts.
 *
 * It also has to be checked **before** the missing-element signature below, which matches on the
 * word "element": `type of element is not supported tag: form` is not an absent element, and reading
 * it as one flips the prompt between "already on the card" and "not inserted yet" forever. That is
 * precisely the loop this card was stuck in — 19 inserts and 18 patches over the 65 s one question
 * waited.
 */
export function isRejected(error) {
  const text = feishuErrorText(error);
  const schemaRejected = /300315/i.test(text) && !isMissingElement(error);
  return schemaRejected || /300301|200860|not supported|不支持|exceeds limit|体积超限|too large|invalid request/i.test(text);
}

/**
 * Whether the write was refused because that `element_id` is **already on the card** (`300301`).
 *
 * It is the one rejection that is good news: this channel's prompt ids are fixed
 * (`hitl_prompt`, `question_form_body`), so a round that ended without taking its own form away — a
 * cancelled settle, a `300317` storm, a process that died mid-round — leaves the next round's insert
 * colliding with a leftover rather than with anything the reader did. Treating it as "the insert
 * failed" is what turns a stale element into a round that can only be answered on a second card.
 */
export function isDuplicateId(error) {
  return /300301|duplicate id|Duplicate element_id/i.test(feishuErrorText(error));
}

/**
 * Element ids named in a `300301` refusal.
 *
 * CardKit lists every colliding id (`ElementID chain_box: Code 1001: Duplicate ID`). A generic
 * "duplicate id" with no id is not evidence about a particular slot.
 *
 * @returns {string[]}
 */
function duplicateElementIds(error) {
  if (!isDuplicateId(error)) return [];
  const ids = [];
  for (const match of feishuErrorText(error).matchAll(/ElementID\s+([A-Za-z0-9_-]+)/gi)) {
    if (!ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

/**
 * Keep slots Feishu just said are already on the card, so the next frame patches them.
 *
 * A batch is atomic: the new bytes did not land, but the named ids are there. Marking them absent
 * makes the next frame insert the whole chain again, and that insert is refused with the same ids.
 *
 * @returns {boolean} whether a chain or code slot was adopted
 */
export function adoptDuplicateSlots(state, error) {
  const ids = new Set(duplicateElementIds(error));
  if (ids.size === 0) return false;
  if (!state.pushed) state.pushed = {};
  let adopted = false;
  if (ids.has(CODE_CHANGES_ELEMENT_ID)) {
    // `uncertain` inserts again. The id is already on the card, so the next frame patches.
    state.codeState = 'present';
    adopted = true;
  }
  if (ids.has(ANSWER_ELEMENT_ID)) {
    state.answerState = 'present';
    adopted = true;
  }
  return adopted;
}

/**
 * Whether CardKit refused the write over its `sequence` high-water mark.
 *
 * Every write to a card carries a `sequence`, and CardKit compares it against the card's own mark
 * (`300317: sequence number compare failed`) — so the mark is *shared*, and any other writer moves
 * it past ours: a second instance replaying a `lastSeq` it read before the first one wrote, an
 * operator poking the card with the API, a reinstalled plugin whose local counter restarted. The
 * batch's content has nothing to do with the refusal, and repeating it at the same number is a write
 * every tick that can never land. The counter cannot read the mark, so the only recovery is to jump
 * ahead of it by a margin nothing plausible crosses.
 */
export function isSequenceDesync(error) {
  const text = feishuErrorText(error);
  return /300317|sequence number compare failed/i.test(text);
}

/**
 * Reset exactly the local slot Feishu named as missing.
 *
 * The slot state and its sent fingerprint are one unit: resetting only the tri-state can still make
 * the next frame decide that the desired bytes were already sent. Returns whether the id belongs to
 * a slot this reply manager knows how to rebuild.
 */
export function resetMissingElement(state, elementId) {
  const named = String(elementId ?? '');
  if (!named) return false;
  if (!state.pushed) state.pushed = {};
  const resetSlot = (id, field, ...fingerprints) => {
    if (named !== id) return false;
    state[field] = 'absent';
    for (const fingerprint of fingerprints) delete state.pushed[fingerprint];
    return true;
  };

  if (resetSlot(CONTEXT_ELEMENT_ID, 'contextState', 'context')) return true;
  if (resetSlot(ANSWER_ELEMENT_ID, 'answerState', ANSWER_ELEMENT_ID)) return true;
  if (resetSlot(PROCESS_ELEMENT_ID, 'panelState', 'panel', 'panelExpanded')) return true;
  if (resetSlot(CODE_CHANGES_ELEMENT_ID, 'codeState', 'code', 'codePlace')) return true;
  if (resetSlot(QUEUE_ELEMENT_ID, 'queueState', 'queue')) return true;
  if (resetSlot(GOAL_ELEMENT_ID, 'goalState', 'goal')) return true;
  if (resetSlot(PLAN_PROGRESS_ELEMENT_ID, 'ringState', 'ring')) return true;
  if (resetSlot(BG_TASKS_ELEMENT_ID, 'bgTasksState', 'bgTasks')) return true;

  if (PROCESS_CHILD_IDS.has(named)) {
    state.panelState = 'absent';
    delete state.pushed.panel;
    delete state.pushed.panelExpanded;
    return true;
  }
  if (named === state.hitl?.element?.element_id) {
    state.hitl.onCard = false;
    state.hitl.queued = 'insert';
    return true;
  }
  return false;
}

/**
 * Move every slot's state to match what came back from a write.
 *
 * A rejection is checked before the missing-element signature, because both match on the word
 * "element" while meaning opposite things — see the module note.
 */
export function markInsertOutcome(state, actions, delivered, error) {
  // A rejection is checked first, because it also matches the missing-element signature below on the
  // word "element" while meaning the opposite thing. It is not a state the card can be retried out
  // of, so it resolves to "not on the card" and the prompt is handed back to the caller, which shows
  // it as a card of its own.
  const rejected = isRejected(error);
  // ...and the one rejection that is not a failure: it says the slot is already there.
  const duplicate = isDuplicateId(error);
  // A patch that failed *because the element is not there* is the one case where "uncertain"
  // resolves itself: the insert really did not land, so the next frame may insert again. The
  // signature is matched loosely on purpose — the code is not one this channel has verified against
  // the live API, and a false negative costs one wasted frame while a false positive costs a
  // duplicate element.
  const missingElement = isMissingElement(error);
  // A card that has grown past Feishu's 30 KB ceiling rejects the write outright. That is the one
  // failure where "uncertain, assume it landed" would be actively harmful: the prompt is not there,
  // and a request the caller believed was on the card can only time out. It goes back to the caller
  // as "show it some other way" instead.
  const overLimit = rejected || /200860|exceeds limit|体积超限|too large/i.test(feishuErrorText(error));
  const next = !delivered ? 'absent' : missingElement ? 'absent' : 'uncertain';
  const hitlId = state.hitl?.element?.element_id;
  for (const entry of actions) {
    if (entry.action === 'add_elements') {
      const id = entry.params.elements?.[0]?.element_id;
      if (id === CONTEXT_ELEMENT_ID) state.contextState = next;
      if (id === ANSWER_ELEMENT_ID) state.answerState = next;
      if (id === PROCESS_ELEMENT_ID) state.panelState = next;
      if (id === CODE_CHANGES_ELEMENT_ID) state.codeState = next;
      // The queue follows the answer's rule rather than the prompt's: a duplicate insert is *not*
      // adopted here, because the block is rebuilt from scratch on the next frame anyway — the ids
      // are compared against `state.queue`, which is the same list, so a second insert would be the
      // only way to get two blocks.
      if (id === QUEUE_ELEMENT_ID) state.queueState = next;
      if (id === GOAL_ELEMENT_ID) state.goalState = next;
      if (id === PLAN_PROGRESS_ELEMENT_ID) state.ringState = next;
      if (id === BG_TASKS_ELEMENT_ID) state.bgTasksState = next;
      if (hitlId && id === hitlId) {
        // **A prompt is never blindly re-inserted.** Two elements with one id are rejected
        // outright (`300301 Duplicate element_id`), which would fail every frame of the rest of the
        // turn; so a delivered-but-unconfirmed insert is treated as landed and the next write
        // patches it instead. A prompt that really is absent is recovered by the patch failing with
        // the missing-element signature below.
        if (duplicate) {
          // ...and a duplicate is not a failure at all: the card already carries this slot, so the
          // next frame patches our content into it. Releasing the slot here instead — which is what
          // "rejected" used to mean for every rejection — is what sent a question to a second card
          // whenever a previous round had left its frame behind.
          state.hitl.onCard = true;
          state.hitl.queued = 'update';
        } else if (overLimit) {
          state.hitl.onCard = false;
          state.hitl.queued = undefined;
        } else {
          state.hitl.onCard = delivered;
          state.hitl.queued = delivered ? 'update' : 'insert';
        }
      }
      continue;
    }
    // A partial update on an element the card does not have means the earlier insert never landed.
    if (entry.action === 'partial_update_element') {
      if (entry.params.element_id === CONTEXT_ELEMENT_ID) delete state.pushed.context;
      if (missingElement) {
        // **Feishu naming the element beats this side's bookkeeping.** The gate used to be
        // `=== 'uncertain'` — "we are not sure it landed" — which quietly excluded `present`, and
        // `present` is exactly the state that turns this into a permanent loop: the same patch is
        // resent every heartbeat, refused every time, and the card never updates again. That is not
        // hypothetical: one card in a live session produced **300 consecutive `push.failed` rows in
        // two minutes**, all 「not find elementID : process」, and the panel stayed missing for the
        // rest of the turn. A name in the error is the API telling us the element is gone, so the
        // next frame re-inserts it instead of patching it forever.
        const named = missingElementName(error);
        if (named) resetMissingElement(state, named);
        // The loose signature still covers the ids it always did, for the case where the message
        // names no element at all.
        if (!named) {
          if (entry.params.element_id === ANSWER_ELEMENT_ID && state.answerState === 'uncertain') {
            resetMissingElement(state, ANSWER_ELEMENT_ID);
          }
          if (
            (entry.params.element_id === PROCESS_ELEMENT_ID || PROCESS_CHILD_IDS.has(entry.params.element_id)) &&
            state.panelState === 'uncertain'
          ) {
            state.panelState = 'absent';
          }
        }
        if (hitlId && entry.params.element_id === hitlId) {
          state.hitl.onCard = false;
          state.hitl.queued = 'insert';
          continue;
        }
      }
      if (hitlId && entry.params.element_id === hitlId) {
        // A rejected batch is not a race to ride out: the same write is refused every frame, so
        // retrying it is what leaves the reader looking at a prompt that is nowhere. The slot is
        // released instead, and the caller falls back to a card of the request's own.
        if (rejected) {
          state.hitl.onCard = false;
          state.hitl.queued = undefined;
          continue;
        }
        // The patch is idempotent, so a failure is worth retrying — but only a few times. Feishu
        // refuses a stream write while a card interaction is being processed (`200810`), which is
        // exactly the moment a settle is sent; a bounded retry rides that out, and a prompt that
        // cannot be replaced stops costing a frame per tick.
        state.hitl.attempts = (state.hitl.attempts ?? 0) + 1;
        if (state.hitl.attempts >= HITL_UPDATE_ATTEMPTS) state.hitl.queued = undefined;
      }
    }
  }
}

/** Record that a prompt's frame and its extras reached the card. */
export function markHitlWritten(state, hitl, queued, drop: any = []) {
  // The extras that were just removed are no longer on the card, so nothing may delete them twice.
  if (drop.length > 0) state.hitlExtras = [];
  if (!state.hitl) return;
  // A newer prompt may have replaced this one while the frame was in flight; the element is on the
  // card either way, so only the *queued* marker is this frame's to clear.
  state.hitl.onCard = true;
  if (state.hitl === hitl && state.hitl.queued === queued) state.hitl.queued = undefined;
}
