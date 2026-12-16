/**
 * Paseo daemon engine module (`src/engines/paseo/index.ts`).
 *
 * @module src/engines/paseo
 */

export { PaseoEngine } from './driver.js';
export {
  answersFromQuestionResult,
  incrementalDelta,
  modelCatalogFromSnapshot,
  modeCatalogFromSnapshot,
  normalizeQuestions,
  normalizeSelection,
  permissionResponseFromDecision,
  qualifyModel,
  selectionFromAgent,
  splitProviderModel,
  toolArguments,
  toolResultText,
} from './models.js';
export {
  PASEO_DEFAULT_URL,
  formatPaseoSetup,
  inspectPaseoCredential,
  paseoCredentialPath,
  paseoHomeDir,
  paseoPidPath,
  paseoProcessAlive,
  paseoSetupSteps,
  probePaseoAgent,
  readPaseoDaemonInfo,
  resolvePaseoUrl,
} from './probe.js';
