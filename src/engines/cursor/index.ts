/**
 * Cursor ACP Engine Module (`src/engines/cursor/index.ts`).
 *
 * @module src/engines/cursor
 */

export { readCursorContext } from './context.js';
export { CursorEngine } from './driver.js';
export {
  applyCursorEffortToModelId,
  extractCursorFastFromConfigOptions,
  extractCursorReasoningFromConfigOptions,
  normalizeCursorFastMode,
  inferCursorModelReasoning,
  normalizeCursorMode,
  parseContextWindowTokens,
  resolveKnownModelContextWindow,
} from './models.js';
export {
  cursorSetupSteps,
  DEFAULT_CURSOR_BINS,
  formatCursorLoginMessage,
  inspectCursorCredentials,
  openCursorBrowserLogin,
  parseCursorLoginUrl,
  probeCursorAgent,
} from './probe.js';
