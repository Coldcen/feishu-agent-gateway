/**
 * One element slot on a reply card: insert it once, patch it while it changes, take it off when it goes.
 *
 * **Why this exists.** Four blocks in `pushFrame` used to spell the same three states out by hand — the
 * answer, the process panel, the goal strip and the queue block — and they had drifted: the panel's
 * fingerprint was recorded on both paths while the answer's was not, the goal anchors on the queue while
 * the rest anchor on the status bar, and one of them forgot to record its insert for a whole release.
 * Every one of those was invisible in review and showed up as an extra write, a stacked element or a
 * block that never came off the card.
 *
 * The shape they all share:
 *
 *  - **`absent`** — not on the card. Insert it before `target`, and record the fingerprint so the frame
 *    that follows does not re-send the same bytes.
 *  - **`uncertain`** — a write of this slot failed and may or may not have landed. **Patch, never
 *    re-insert**: two elements with one id are rejected outright, and a slide that slips through renders
 *    stacked.
 *  - **`present`** — on the card. Patch it only when the bytes changed.
 *
 * And when there is no element to draw but the state still says `present`, the slot has to **come off** —
 * a rule the caller owns, because the delete is its own best-effort call rather than a batch action.
 *
 * @module src/channels/feishu/bridge/reply/slots
 */

import { partialElementOf } from '../../cards/stream/index.js';

/** The tri-state every slot tracks for itself. */
const SLOT_ABSENT = 'absent';
const SLOT_UNCERTAIN = 'uncertain';
const SLOT_PRESENT = 'present';

/**
 * Bring one slot into line with its element, pushing whatever writes that needs onto `actions`.
 *
 * @param {object[]} actions The frame's batch actions, appended to in place.
 * @param {object} state The reply state; owns the tri-state and the fingerprint cache.
 * @param {object} slot
 * @param {string} slot.id The element's `element_id`.
 * @param {string} slot.stateField The state field holding this slot's tri-state.
 * @param {string} slot.pushed The key under `state.pushed` holding the last-sent fingerprint.
 * @param {object|undefined} slot.element The element to draw, or nothing when the slot should not be
 *   on the card at all.
 * @param {string} slot.target The element to insert before. Computed by the caller because the order
 *   between slots is a fact about the card (`archived` goal above queue above status bar) and depends
 *   on which of them are already present.
 * @returns {'drop'|undefined} `'drop'` when the slot is on the card but must be taken off it. The caller
 *   performs that delete after the batch, one call of its own — see `ReplyManager#dropElement` for why
 *   it cannot ride inside one.
 */
export function syncSlot(actions, state, { id, stateField, pushed, element, target, patchCollapsed }: any) {
  if (element) {
    const json = JSON.stringify(element);
    const patch = () => {
      actions.push({
        action: 'partial_update_element',
        params: { element_id: id, partial_element: partialElementOf(element) },
      });
      state.pushed[pushed] = json;
      if (element.tag === 'collapsible_panel') {
        state.pushed[`${pushed}Expanded`] = element.expanded;
      }
    };
    if (state[stateField] === SLOT_UNCERTAIN) {
      patch();
    } else if (state[stateField] === SLOT_ABSENT) {
      state[stateField] = SLOT_PRESENT;
      state.pushed[pushed] = json;
      if (element.tag === 'collapsible_panel') {
        state.pushed[`${pushed}Expanded`] = element.expanded;
      }
      actions.push({
        action: 'add_elements',
        params: { type: 'insert_before', target_element_id: target, elements: [element] },
      });
    } else if (state.pushed[pushed] !== json) {
      // Once a `collapsible_panel` is collapsed (`expanded: false`) on the card, never send
      // `partial_update_element` to it while streaming: Feishu Desktop's `streaming_mode` height
      // lock inflates a collapsed panel's empty gray container when it is patched mid-stream.
      // A slot may opt out (`patchCollapsed: true`) when its body is a fixed handful of rows and
      // its header is the live readout — the background-task panel is one: suppressing the patch
      // would freeze the very count the reader glances at. The height risk is bounded there
      // because the body never grows past the registry cap.
      if (
        element.tag === 'collapsible_panel' &&
        element.expanded === false &&
        state.pushed[`${pushed}Expanded`] === false &&
        !patchCollapsed
      ) {
        return undefined;
      }
      patch();
    }
    return undefined;
  }
  // Nothing to draw, but the card still carries it: the state stays `present` until the delete is
  // *accepted*, so a failed one is retried by the next frame rather than leaving a block behind that
  // describes something that no longer exists.
  if (state[stateField] === SLOT_PRESENT) {
    delete state.pushed[pushed];
    delete state.pushed[`${pushed}Expanded`];
    return 'drop';
  }
  return undefined;
}

