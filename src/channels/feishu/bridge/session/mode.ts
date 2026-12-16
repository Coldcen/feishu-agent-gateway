/**
 * Which run mode a session is in right now, as the reply card's header shows it.
 *
 * The mode used to be visible only on the one card that switched it. Every reply after that looked
 * the same in Plan and in Agent, so a reader could not tell whether the next message would change
 * code or only produce a plan. The header tag reads this on every card.
 *
 * Read from the engine on each call, never cached: a mode changes between turns (`/plan off`, an
 * approved plan handing over to Agent) and a stale tag is worse than none.
 *
 * Only modes that differ from the default are reported. The default is what a reader expects, and a
 * tag on every card would stop being noticed.
 *
 * @module src/channels/feishu/bridge/session/mode
 */

import { engineOfSession } from '../../../../engines/catalog.js';

/** Canonical non-default modes across engines. `agent` / `workspace-write` defaults return undefined. */
const NON_DEFAULT_MODES = new Set(['plan', 'ask', 'spec', 'read-only', 'agent-full-access']);

/**
 * The session's non-default run mode id, or undefined for the default mode or an unknown session.
 *
 * Never throws: the mode is a header decoration and must not affect a reply.
 *
 * @param {any} hub The EngineHub (`ctx.engineHub`).
 * @param {string|undefined} sessionId
 * @returns {string|undefined} `plan` | `ask` | `spec` | `read-only` | `agent-full-access` | `permission-profile:<id>`
 */
export function sessionModeOf(hub: any, sessionId?: string): string | undefined {
  if (!hub || !sessionId) return undefined;
  try {
    const engine = engineOfSession(sessionId);
    if (engine === 'dsh') {
      // DSH presets are fixed at creation; Plan is a separate switch on top of them.
      return hub.dsh?.getPlanMode?.(sessionId) === true ? 'plan' : undefined;
    }
    const driver = hub.engines?.get?.(engine) ?? hub[engine];
    const record = driver?.sessions?.get?.(sessionId);
    if (!record) return undefined;
    const raw = typeof driver.normalizeMode === 'function' ? driver.normalizeMode(record.mode) : record.mode;
    // A Codex permission profile from the user's config.toml: its id is the user's, kept as written
    const exact = String(raw ?? '').trim();
    if (exact.startsWith('permission-profile:')) return exact;
    const mode = exact.toLowerCase();
    return NON_DEFAULT_MODES.has(mode) ? mode : undefined;
  } catch {
    return undefined;
  }
}
