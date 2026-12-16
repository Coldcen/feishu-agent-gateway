/**
 * The process panel: the collapsible box that carries everything the agent did.
 *
 * Ported from `agent-runtime-be`'s `feishu/cards/streaming/process-panel.ts`. This is the single biggest
 * visual difference from a plain streaming card, so it is worth being precise about what it actually is:
 *
 *  - The live card no longer uses one process panel. `buildChainSteps` emits one collapsible step
 *    per plan item (or per phase when there is no plan). File changes render in `code_changes`
 *    under the answer. The note under the steps keeps the verdict, pauses, skills and degradations.
 *  - **The window is the point.** Feishu gives a collapsible panel unlimited height, so an unbounded work
 *    log would grow the card until the API refused it. `renderWorkLog` keeps the last `WINDOW_LINES`
 *    *rendered* lines — measured, not counted, because one `bash` command wraps to three lines on a
 *    phone — and drops the front with a marker saying so.
 *  - **The workspace is the title, not a label.** 「**dsh-plugin-feishu** 工具 8 · 整轮 58s」 — the one
 *    line a reader sees while the panel is collapsed names the repository this reply is about, in bold,
 *    followed by what the run cost in grey. A fixed 「过程详情」 prefix in front of it spent four
 *    characters of a narrow phone line saying what the chevron already says.
 *  - **The panel is patched, never re-created.** Inserting elements later would shift the client's
 *    typewriter, so every element exists from the first frame and only its content changes.
 *
 * **Why this is a barrel.** The implementation is five files under `./process/`, one per concern, because
 * the section the panel exists for — the work log — was 300 lines with four unrelated jobs beside it.
 * Keeping the module path stable means `lib/cards.js`'s `export *`, `lib/bridge/reply/index.js` and the
 * four test suites import exactly what they imported before.
 *
 * @module src/channels/feishu/cards/process/index
 */

export { PROCESS_LEAD, PROCESS_ELEMENT_ID, PROCESS_TIMING_ELEMENT_ID, PROCESS_THINKING_ELEMENT_ID, PROCESS_DETAIL_ELEMENT_ID, WINDOW_LINES, LAYOUT_PROFILE, layoutProfileFor, visualLines, duration } from './shared.js';
export { panelLead, processSummary, processHeader, timingHeader, processPanelElement } from './summary.js';
export { toolTimelineLine } from './timeline.js';
export { chainStepCount, renderWorkLog } from './worklog.js';
export { noticeLines, observedChanges, verdictLine, changesSection, processDetailMarkdown } from './detail.js';
