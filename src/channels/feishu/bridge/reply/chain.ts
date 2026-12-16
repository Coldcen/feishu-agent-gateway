/**
 * Keep the answer anchor and the code-change block synchronized on the reply card.
 *
 * Chain-of-thought and tool traces now stream through Feishu's native `message_cot` surface,
 * so the reply card carries only the pure answer body, optional code-change summary, and controls.
 *
 * @module src/channels/feishu/bridge/reply/chain
 */

import { codeChangesElement, CODE_CHANGES_ELEMENT_ID } from '../../cards/process/codeblock.js';
import { ANSWER_ELEMENT_ID, PROGRESS_ELEMENT_ID } from '../../cards/stream/index.js';

/** Where a brand-new answer element is inserted so it stays above the code block and progress bar. */
export function answerInsertTarget(state) {
  if (state.codeState === 'present' && state.pushed?.codePlace !== 'after-answer') {
    return { type: 'insert_before', target_element_id: CODE_CHANGES_ELEMENT_ID };
  }
  return { type: 'insert_before', target_element_id: PROGRESS_ELEMENT_ID };
}

/**
 * Plan the code block write. Before the answer exists it sits above the progress bar; once the answer
 * is on the card it is deleted and inserted directly under the answer.
 *
 * Fingerprints are committed only after the enclosing batch succeeds. A failed patch must leave the
 * last confirmed fingerprint intact so the next revision can plan the same repair precisely.
 *
 * @returns {Promise<{commit: () => void}|undefined>}
 */
export async function syncCodeBlock(manager, state, actions) {
  const element = codeChangesElement(state.changes, { clientType: state.clientType, expanded: true, cwd: state.cwd });
  if (!element) {
    if (state.codeState === 'present') {
      const ok = await manager.dropElement(state, CODE_CHANGES_ELEMENT_ID);
      if (ok) {
        state.codeState = 'absent';
        delete state.pushed.code;
        delete state.pushed.codePlace;
      }
    }
    return undefined;
  }
  const json = JSON.stringify(element);
  const wantAfter = state.answerState === 'present';
  if (state.codeState === 'present' && state.pushed.codePlace === 'before-progress' && wantAfter) {
    const ok = await manager.dropElement(state, CODE_CHANGES_ELEMENT_ID);
    if (ok) {
      state.codeState = 'absent';
      delete state.pushed.code;
      delete state.pushed.codePlace;
    }
  }
  if (state.codeState !== 'present') {
    const place = wantAfter ? 'after-answer' : 'before-progress';
    actions.push({
      action: 'add_elements',
      params: wantAfter
        ? { type: 'insert_after', target_element_id: ANSWER_ELEMENT_ID, elements: [element] }
        : { type: 'insert_before', target_element_id: PROGRESS_ELEMENT_ID, elements: [element] },
    });
    return {
      commit() {
        state.codeState = 'present';
        state.pushed.code = json;
        state.pushed.codePlace = place;
      },
    };
  }
  if (state.pushed.code !== json) {
    const { tag, element_id, ...rest } = element;
    void tag;
    void element_id;
    actions.push({
      action: 'partial_update_element',
      params: { element_id: CODE_CHANGES_ELEMENT_ID, partial_element: rest },
    });
    return {
      commit() {
        state.pushed.code = json;
      },
    };
  }
  return undefined;
}

/** Record the code block rendered by a successful whole-card replacement. */
export function rememberCodeBlock(state, changes = state.changes, answerPresent = Boolean(state.answer)) {
  const element = codeChangesElement(changes, { clientType: state.clientType, expanded: true, cwd: state.cwd });
  if (!element) {
    state.codeState = 'absent';
    delete state.pushed.code;
    delete state.pushed.codePlace;
    return;
  }
  state.codeState = 'present';
  state.pushed.code = JSON.stringify(element);
  state.pushed.codePlace = answerPresent ? 'after-answer' : 'before-progress';
}

/**
 * Append a late code-change summary before streaming mode turns off.
 */
export function finishCodeBlockPatches(state) {
  const patches: any[] = [];
  if (state.codeState !== 'present') {
    const element = codeChangesElement(state.changes, { clientType: state.clientType, expanded: true, cwd: state.cwd });
    if (element) {
      patches.push({
        action: 'add_elements',
        params:
          state.answerState === 'present'
            ? { type: 'insert_after', target_element_id: ANSWER_ELEMENT_ID, elements: [element] }
            : { type: 'insert_before', target_element_id: PROGRESS_ELEMENT_ID, elements: [element] },
      });
    }
  }
  return patches;
}
