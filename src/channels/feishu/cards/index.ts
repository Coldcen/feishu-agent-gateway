/**
 * Card builders — the public surface of `lib/cards/`.
 *
 * This module is a barrel, not an implementation: the theme layer lives in `lib/cards/theme.js`
 * and each card family in its own module. It exists because a card is a small, self-contained
 * thing and callers should not have to know which file a given one lives in.
 *
 * ```
 * lib/cards/tokens.js      the custom colour table every card injects
 * lib/cards/format.js      token counts, timestamps, path shortening
 * lib/cards/primitives.js  text colouring, capsules, chips, panels, escaping
 * lib/cards/shell.js       the three whole-card envelopes (full / minimal / light)
 * lib/cards/actions.js     the callback-value protocol and its nonce discipline
 * lib/cards/process.js     the process panel: its header, tool rows, detail sections
 * lib/cards/notice.js      one-line feedback, the command cheat sheet, compaction progress
 * lib/cards/hitl.js        approval and question cards
 * lib/cards/picker.js      /status, /resume, /model, /workspace, /mode control cards
 * lib/cards/group.js       session-group cards: provisioning, jumping, archived
 * lib/cards/stats.js       the finished reply's statistics line
 * lib/cards/stream.js      the streaming reply card, assembled from the elements above
 * ```
 *
 * @module src/channels/feishu/cards/index
 */

export * from './design/theme.js';
export * from './process/index.js';
export * from './notice.js';
export * from './history.js';
export * from './hitl.js';
export * from './picker/index.js';
export * from './group.js';
export * from './stream/queue.js';
export * from './stream/goal.js';
export * from './stream/index.js';

// Names the rest of the plugin (and the smoke suite) already imported from this module. They are
// re-exported rather than renamed so the migration to the split layout stays invisible.
export { stripMarkdownDecorations as stripDecorations } from './design/primitives.js';
