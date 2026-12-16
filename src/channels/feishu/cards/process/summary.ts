/**
 * The panel header, the one-line summary, and the panel element itself.
 *
 * One part of the process panel; the entry point is `../process.js`, which re-exports the public names
 * and nothing else — the split is an implementation detail, not a wider API.
 *
 * @module src/channels/feishu/cards/process/summary
 */

import { COLOR_FILL } from '../design/tokens.js';
import { escapeMarkdown } from '../design/primitives.js';

import { PROCESS_DETAIL_ELEMENT_ID, PROCESS_ELEMENT_ID, PROCESS_LEAD, PROCESS_THINKING_ELEMENT_ID, PROCESS_TIMING_ELEMENT_ID } from './shared.js';

/**
 * The bold lead of the collapsed header: **a fixed label, not a value.**
 *
 * It was the workspace, and then the session title — and both were wrong for the same reason: the
 * card's own header line already says which repository and which conversation, on every frame, without
 * opening anything. A collapse header that repeats them prints the same thing twice on one card and
 * spends the only line the collapsed state has.
 *
 * What the collapsed state actually needs is to say **what this box is**, so a reader who has forgotten
 * knows what they would be opening.
 *
 * @returns {string}
 */
export function panelLead() {
  return PROCESS_LEAD;
}

/**
 * The grey run after the lead: **what the panel holds.**
 *
 * How many tools, skills and human-in-the-loop rounds, and — leading — whether anything failed or is
 * waiting on a person. A zero count is omitted rather than printed as `工具 0`.
 *
 * Two things are deliberately **not** here. The live status, because the status bar directly above
 * already says it. And how long the turn took: that number belongs to the line that ends the reply
 * (`● 已完成 · 用时 1m20s`), and having it here as well meant one card printed the same quantity twice,
 * under two names, rounded two different ways.
 */
export function processSummary(state: any = {}) {
  const isMobile = state.clientType === 'mobile';
  const parts: any[] = [];
  if (state.waiting) parts.push('等待确认');
  if (state.stepCount) parts.push(`${state.stepCount} 步`);
  if (state.toolCount) parts.push(isMobile ? `${state.toolCount} 工具` : `${state.toolCount} 个工具`);
  if (state.changedFiles) {
    if (isMobile) {
      parts.push(`改 ${state.changedFiles} 文件`);
    } else {
      const counts =
        Number.isFinite(state.added) || Number.isFinite(state.deleted)
          ? ` (+${state.added ?? 0} −${state.deleted ?? 0})`
          : '';
      parts.push(`${state.changedFiles} 个文件${counts}`);
    }
  }
  if (state.skillCount && (!isMobile || parts.length < 3)) {
    parts.push(isMobile ? `${state.skillCount} 技能` : `${state.skillCount} 个技能`);
  }
  if (state.interactionCount && (!isMobile || parts.length < 3)) {
    parts.push(`${state.interactionCount} 次确认`);
  }
  return parts.join(' · ');
}

/**
 * The panel header.
 *
 * Two runs in one markdown element: the lead (the workspace) in bold, then the summary in grey. A
 * `collapsible_panel` header title has no per-element text colour, so the grey is a `<font>` run
 * rather than a second element. The chevron is positioned after the text so it reads as part of the
 * sentence, which is how the runtime's cards look.
 *
 * The lead is escaped — it comes from a directory name, which is the user's string, not ours.
 *
 * @param {{lead?: string, summary?: string}} [title]
 */
export function processHeader(title: any = {}) {
  const lead = String(title.lead ?? '').trim() || PROCESS_LEAD;
  const summary = String(title.summary ?? '').trim();
  const content = summary
    ? `**${escapeMarkdown(lead)}** <font color='sc_faint'>${summary}</font>`
    : `**${escapeMarkdown(lead)}**`;
  return {
    title: { tag: 'markdown', content },
    width: 'auto_when_fold',
    vertical_align: 'center',
    icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '14px 14px' },
    icon_position: 'follow_text',
    icon_expanded_angle: -180,
    padding: '4px 4px 4px 8px',
  };
}

/**
 * The 「思考过程 Ns」 line is intentionally suppressed: the finished card already reports total
 * elapsed time (`● 已完成 · 用时 Ns`), so printing a redundant header above the chain wastes vertical space.
 */
export const timingHeader = (_thinkingSec) => undefined;

/**
 * The panel body's text size — **and `notation` is the floor.**
 *
 * Measured against the live API rather than read from a doc, because "can this be smaller?" has three
 * different answers depending on which one you ask:
 *
 *  - `tiny` — **accepted** by CardKit (`code: 0`) and **rendered identically to `notation`**, confirmed
 *    by sending an A/B pair into a real chat and looking at it. A silently-ignored enum, so it is not
 *    used here: keeping it would make this comment a lie.
 *  - a `note` element — the card-spec element that is small grey print by definition — is **rejected**
 *    by schema V2 (`cards of schema V2 no longer support …`).
 *  - `heading` / `normal` / `notation` are the three that work, and the panel is already on the
 *    smallest of them.
 *
 * So the panel cannot be made to *look* smaller with type. What recedes it is how much it says and how
 * it is coloured — see `PROCESS_TEXT_SIZE`'s callers for the row diet, and the collapsed default.
 */
const PROCESS_TEXT_SIZE = 'notation';

/**
 * The whole panel.
 *
 * @param {object} input
 * @param {boolean} input.expanded
 * @param {{lead?: string, summary?: string}} input.title
 * @param {string} [input.thinking] The scrolling window's content.
 * @param {string} [input.detail] The discrete sections.
 * @param {string} [input.timing]
 */
export function processPanelElement({ expanded, title, thinking = '', detail = '', timing = '' }: any) {
  return {
    tag: 'collapsible_panel',
    element_id: PROCESS_ELEMENT_ID,
    expanded,
    background_color: COLOR_FILL,
    header: processHeader(title),
    vertical_spacing: '4px',
    padding: '8px 8px 8px 8px',
    margin: '0px 0px 4px 0px',
    elements: [
      // CardKit renders an empty markdown element inconsistently, so a placeholder space stands in
      // until there is something to say.
      { tag: 'markdown', element_id: PROCESS_TIMING_ELEMENT_ID, content: timing || ' ', text_size: PROCESS_TEXT_SIZE },
      { tag: 'markdown', element_id: PROCESS_THINKING_ELEMENT_ID, content: thinking || ' ', text_size: PROCESS_TEXT_SIZE },
      { tag: 'markdown', element_id: PROCESS_DETAIL_ELEMENT_ID, content: detail || ' ', text_size: PROCESS_TEXT_SIZE },
    ],
  };
}
