/**
 * Claude Code ACP Engine Module (`src/engines/claude/index.ts`).
 *
 * @module src/engines/claude
 */

export {
  assistantAnchorBeforeTurn,
  ClaudeEngine,
  claudeModeForApproval,
  exitPlanOrderFor,
  scanClaudeProjectSessions,
} from './driver.js';
export {
  claudeSetupSteps,
  DEFAULT_CLAUDE_BINS,
  formatClaudeSetup,
  inspectClaudeCredentials,
  parseClaudeEnvList,
  probeClaudeAgent,
  readClaudeSettingsSync,
  resolveClaudeAdapterEntry,
} from './probe.js';
