/**
 * Qoder CLI ACP engine module (`src/engines/qoder/index.ts`).
 *
 * @module src/engines/qoder
 */

export { QoderEngine, qoderProjectSlug, scanQoderSessions } from './driver.js';
export { normalizeQoderMode, qoderCreditMultiplier, QODER_MODES } from './models.js';
export {
  DEFAULT_QODER_BINS,
  formatQoderSetup,
  inspectQoderCredentials,
  probeQoderAgent,
  qoderHomeDir,
  qoderSetupSteps,
} from './probe.js';
