/**
 * Antigravity CLI ACP engine module (`src/engines/antigravity/index.ts`).
 *
 * @module src/engines/antigravity
 */

export { AntigravityEngine, scanAntigravitySessions } from './driver.js';
export {
  ANTIGRAVITY_MODES,
  enrichAntigravityModel,
  normalizeAntigravityMode,
} from './models.js';
export {
  antigravityConversationsDb,
  antigravityHomeDir,
  antigravitySetupSteps,
  DEFAULT_ANTIGRAVITY_BINS,
  formatAntigravitySetup,
  inspectAntigravityCredentials,
  probeAntigravityAgent,
} from './probe.js';
