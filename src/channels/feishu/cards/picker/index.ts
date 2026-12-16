/**
 * The picker cards: `/status`, `/resume`, `/model`, `/mode`, `/skills`, and the small shared ones.
 *
 * **Why this is a barrel rather than the implementation.** The callers — `lib/cards.js`, which re-exports
 * the whole family, plus four scripts — import `./cards/picker.js`. Moving the implementation into
 * `./picker/` behind this file keeps every one of them unchanged: a split that rewrites its callers is a
 * split that can silently change behaviour.
 *
 * The sections are one file each, because they share only three things — the callback scope, the small
 * tag, and the page sizes — all in `./picker/shared.js`.
 *
 * @module src/channels/feishu/cards/picker/index
 */

export * from './shared.js';
export * from './status.js';
export * from './sessions.js';
export { modelPickerCard, renderModelPicker } from './model.js';
export * from './small.js';
export * from './preset.js';
export * from './skills.js';
export * from './engine.js';
export * from './env.js';
export * from './settings.js';
