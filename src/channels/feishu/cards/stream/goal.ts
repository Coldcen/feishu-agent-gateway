/**
 * The session's goal, pinned as one row above the queue block.
 *
 * **Why it is on the card at all.** A goal is the one piece of session state that outlives the turn: it
 * keeps working across turns, resume and restart, and the Web GUI pins it above the composer for exactly
 * that reason. In Feishu there was nowhere to see it — a reader could not tell a session that is chasing
 * a completion objective from one that simply answered a question — and the objective is the difference
 * between reading a reply as a step and reading it as the whole story.
 *
 * **Why the bottom, above the queue.** The card's top is where a reader looks to find out *where they
 * are* (workspace, session); its bottom is where the live, changing state already lives — the queue
 * block, and the status bar under it. The goal belongs to that group: it is state about the work in
 * flight, not an address. It also puts the two rows a reader acts on next to each other, which is why
 * the queue's chips and the goal's chip read as one stack rather than two unrelated controls.
 *
 * The four phase phrases are the Web GUI's, copied so the same goal reads the same way on both surfaces;
 * see {@link GOAL_PHASES}.
 *
 * @module src/channels/feishu/cards/stream/goal
 */

import { ACTION_GOAL, GOAL_PAUSE, GOAL_RESUME, withNonce } from '../design/actions.js';
import { COLOR_FILL } from '../design/tokens.js';
import { callbackChip, escapeMarkdown, faint, md, muted, panelRow } from '../design/primitives.js';

/** The element id, so the strip can be patched and removed rather than re-sent. */
export const GOAL_ELEMENT_ID = 'goal_strip';

/**
 * The phase vocabulary, verbatim from `dsh-client-ui-goal`'s zh dictionary.
 *
 * **`active` splits in two, and the split is the point.** An active goal whose continuation has been
 * disarmed — which is what a session reopen does, deliberately — is not the same thing as one that is
 * running: the first will sit still until somebody resumes it, and a strip that calls both 「进行中的
 * 目标」 promises work that is not happening. `activation` is process-local and never persisted, so it
 * can only come from the Host's live view; see `goalView` in `lib/bridge/sessions.js`.
 */
const GOAL_PHASES = {
  active: '进行中的目标',
  'active.disarmed': '未运行的目标',
  paused: '已暂停的目标',
  blocked: '受阻的目标',
};

/**
 * The phase key for a goal view.
 *
 * @param {{phase?: string, activation?: string}} [view]
 * @returns {keyof typeof GOAL_PHASES | undefined} `undefined` for a goal that needs no strip.
 */
export function goalPhaseOf(view) {
  const phase = String(view?.phase ?? '');
  if (phase === 'complete') return undefined;
  if (phase === 'active') return view?.activation === 'disarmed' ? 'active.disarmed' : 'active';
  if (phase === 'paused' || phase === 'blocked') return phase;
  return undefined;
}

/**
 * The strip's one gesture, or `undefined` when there is nothing useful to offer.
 *
 * **The button has to follow the phase, not the fact that a goal exists.** `pause` on an already-paused
 * goal and `resume` on a running one are both Host errors (`GOAL_INVALID_TRANSITION`), so a chip drawn
 * from "is there a goal" alone is a button whose only outcome is a refusal — the same mistake the queue
 * block avoids by not drawing 插话 when the turn has stopped.
 */
export function goalChipOf(view) {
  const phase = goalPhaseOf(view);
  // Paused and blocked carry their own answer: continuation is stopped either way, so `resume` is the
  // only useful gesture and `activation` is not needed to know it.
  if (phase === 'paused' || phase === 'active.disarmed' || phase === 'blocked') return GOAL_RESUME;
  // **An active goal whose activation is unknown offers nothing.** `pause` is refused on an already
  // disarmed goal and `resume` is refused on an armed one (`GOAL_INVALID_TRANSITION`), so guessing here
  // is guessing which of two errors the reader gets. `activation` is process-local and only the Host's
  // live view carries it; the chip appears as soon as that read lands, which is the same frame in every
  // ordinary case.
  if (phase === 'active') return view?.activation === 'armed' ? GOAL_PAUSE : undefined;
  return undefined;
}

/** 「第 3/16 轮」, or nothing before the first automatic round. */
export function goalRoundsText(view) {
  const started = Number(view?.roundsStarted);
  const max = Number(view?.maxGoalRounds);
  if (!Number.isFinite(started) || started <= 0) return '';
  return Number.isFinite(max) && max > 0 ? `第 ${started}/${max} 轮` : `第 ${started} 轮`;
}

/**
 * The strip, or `undefined` when this session has no goal to pin.
 *
 * `objective` is **not** clamped. A goal is a sentence, and the row is the full width of the card: it
 * wraps to a second line when it needs to, which keeps the whole objective readable. Truncating here
 * would cut the one string that says what the session is for — and unlike the status line's detail,
 * there is no other place on the card to find it.
 *
 * @param {{view?: object, scope?: {conversationKey?: string, sessionId?: string}}} [input]
 */
export function goalStripElement({ view, scope }: any = {}) {
  const phase = goalPhaseOf(view);
  if (!phase) return undefined;
  const objective = String(view?.objective ?? '').trim();
  const beats = [
    goalRoundsText(view) && faint(goalRoundsText(view)),
    // A blocked goal with no reason is a dead end: the reader is told the work stopped and given
    // nothing to do about it. The reason is the Host's own sentence, kept as it came.
    phase === 'blocked' && view?.blockedReason ? faint(escapeMarkdown(String(view.blockedReason))) : '',
  ].filter(Boolean);

  const chip = goalChipOf(view);
  const body = md(
    [
      `${muted('◆')} **${escapeMarkdown(GOAL_PHASES[phase])}**`,
      beats.length > 0 ? ` <font color='sc_faint'>· ${beats.join(' · ')}</font>` : '',
      objective ? `  ${faint(escapeMarkdown(objective))}` : '',
    ].join(''),
    { size: 'notation' },
  );

  // **The element id is set here, and it is not cosmetic.** Everything downstream addresses this row by
  // id: the patch that changes 「进行中的目标」 into 「已暂停的目标」, the delete that takes it off when the
  // goal is cleared, and the insert's own outcome bookkeeping. `panelRow` returns a plain panel with no
  // id, so the tests that caught this were catching a row that could only ever be inserted once and
  // then never touched again.
  return {
    ...panelRow(
      [body],
      chip
        ? [
            callbackChip(
              chip === GOAL_PAUSE ? '暂停' : '恢复',
              // **The ref travels in the value, and the Host's compare-and-set rejects a stale one.**
              // The revision is bumped by every mutation, so a chip clicked after somebody else already
              // moved the goal is refused rather than applied — which is the whole reason the ref is a
              // pair and not just the id.
              withNonce({ action: ACTION_GOAL, op: chip, id: view?.id, rev: view?.revision, ...scopeOf(scope) }),
              { variant: 'ghost' },
            ),
          ]
        : [],
      {
        fill: COLOR_FILL,
        padding: '6px 8px 6px 8px',
        margin: '0px 0px 4px 0px',
      },
    ),
    element_id: GOAL_ELEMENT_ID,
  };
}

/** The conversation and session a gesture applies to, so a click is never ambiguous. */
function scopeOf(scope) {
  if (!scope) return {};
  return {
    ...(scope.conversationKey ? { cid: scope.conversationKey } : {}),
    ...(scope.sessionId ? { sid: scope.sessionId } : {}),
  };
}
