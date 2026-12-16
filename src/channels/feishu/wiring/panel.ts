/**
 * Publishing this channel's commands — and a conversation's skills — into Feishu's `/` panel.
 *
 * **Why it is a factory of its own.** Feishu's `/` panel is *application-level*, while skills are
 * resolved per session: the working directory and the preset decide which ones exist. So a sync always
 * speaks for one conversation, and the rules it reads (`/skills hide`, or the deployment setting) can
 * change between two syncs a second apart. Three things have to agree about that — what to publish, when
 * a run is already in flight, and what the `/skills` card may claim afterwards — and they were three
 * closures inside a 950-line `apply`.
 *
 * The serialization is the load-bearing part: a **forced** caller queues behind the run in flight, a boot
 * caller joins it. Joining is right for a republish of the same list and wrong after a rule change,
 * because the run in flight computed its list from the old rules — returning it would let the card say
 * 「已重新发布」 while the panel kept the hidden rows.
 *
 * @module src/channels/feishu/wiring/panel
 */

import { skillPanelSpecs, slashPanelSpecs, visibleSkills } from '../commands/parser.js';
import { createPublisher } from '../../../shared/publish-queue.js';

/**
 * @param {object} deps
 * @param {object} deps.harness The Host adapter, for `listSessions` and `skillCatalog`.
 * @param {object} deps.openApi For `syncSlashCommands`.
 * @param {object} deps.log
 * @param {object} deps.trail
 * @param {() => string[]} deps.hiddenRules Read live: a command may have changed them a moment ago.
 * @returns {{panelSkills: Function, syncSlashPanel: Function, resetPublished: Function}}
 */
export function createPanelPublisher({ harness, openApi, log, trail, hiddenRules }: any) {
  /** Whether this instance has published already; see `syncSlashPanel`. */
  let panelSynced = false;

/**
 * The skills to publish alongside the built-in commands.
 *
 * Feishu's `/` panel is **application-level**, while skills are resolved per session (its working
 * directory and preset decide which ones exist) — so a sync speaks for one conversation: the one the
 * user asked from, or the most recent one at startup. A different repository's skills replace them on
 * the next sync, which is the honest reading of a panel that cannot be per-chat.
 *
 * @param {string} [sessionId]
 */
const panelSkills = async (sessionId) => {
  try {
    const target = sessionId ?? (await harness.listSessions())[0]?.sessionId;
    if (!target) return { visible: [], hidden: 0 };
    // **What this channel does not publish.** The Host's catalog is not a menu: a deployment with the
    // lark-* and office-* packs has dozens of entries, and each one becomes a row in Feishu's `/`
    // panel. The skill still loads when the model asks for it — this is discovery, not a capability
    // gate — and the count of what was kept out travels with the sync so the number is explainable.
    // One catalog read answers both: what to publish, and how many were kept out.
    const catalog = await harness.skillCatalog(target);
    const visible = visibleSkills(catalog, hiddenRules());
    return { visible, hidden: catalog.length - visible.length };
  } catch (error) {
    log.debug('could not read the skill catalog for the panel', {
      error: String(error?.message ?? error),
    });
    return { visible: [], hidden: 0 };
  }
};


/**
 * One convergence of the panel: read the rules, read the catalog, publish the list.
 *
 * @param {{sessionId?: string}} [options]
 * @returns {Promise<{synced: number, total: number, failed: number, error?: string}>}
 */
const publishSlashPanel = async (options: any = {}) => {
  panelSynced = true;
  try {
    // **Read inside the run, never before it.** The rules are what `/skills hide` has just written,
    // and the list this publishes is a function of them; reading them at the call site would
    // reintroduce exactly the staleness the serialization below exists to remove.
    const { visible: skills, hidden } = await panelSkills(options.sessionId);
    const specs: any[] = [...slashPanelSpecs(), ...skillPanelSpecs(skills)];
    const result = await openApi.syncSlashCommands(specs);
    if (typeof openApi.syncBotCustomMenu === 'function') {
      void openApi.syncBotCustomMenu({ force: Boolean(options.force) }).catch(() => {});
    }
    // Every session switch republishes the panel; a pass that changed nothing is debug-level noise.
    const changed = ['created', 'updated', 'deleted', 'reordered', 'failed'].some((key) => Number(result?.[key] ?? 0) > 0);
    log[changed ? 'info' : 'debug']('feishu slash panel synced', { ...result, skills: skills.length, hidden });
    // **`recordAlways`, not `record`.** Publishing the panel is rare and its outcome is the only
    // record of what the `/` menu holds, but the optional channel is off by default — which is why a
    // sync that removed nothing (or failed) left no trace anywhere, and the question "did they go
    // away?" could not be answered from the trail.
    (trail.recordAlways ?? trail.record)?.('panel.synced', {
      ...result,
      skills: skills.length,
      hidden,
    });
    // **The two kinds are counted apart.** `failed` covers every entry in the list, so subtracting it
    // from the skill count made a built-in command's failure look like a skill that did not publish —
    // and the number disagreed with the card's own text. An unchanged entry counts as published.
    const failed = result?.failed ?? 0;
    const failedNames = result?.failedNames ?? [];
    const skillNames = new Set<any>(skills.map((skill) => skill.command));
    const skillFailed = failedNames.filter((name) => skillNames.has(name)).length;
    return {
      ...result,
      synced: Math.max(0, skills.length - skillFailed),
      total: specs.length,
      failed,
    };
  } catch (error) {
    panelSynced = false;
    const message = String(error?.message ?? error);
    if (error?.isScopeMissing) {
      log.warn(
        'the slash command panel needs the application:app_slash_command:read/write scopes on the Feishu app',
        { error: message },
      );
    } else {
      log.warn('could not sync the slash command panel', { error: message });
    }
    (trail.recordAlways ?? trail.record)?.('panel.failed', { error: message });
    return { synced: 0, total: 0, failed: 0, error: message };
  }
};

/**
 * The publishes, one at a time. See {@link createPublisher} for why a forced caller queues instead
 * of joining: it has just changed the rules the published list is computed from.
 */
const publishPanel = createPublisher((options) => publishSlashPanel(options));

/**
 * Publish the channel's commands — and a conversation's skills — into Feishu's `/` panel.
 *
 * @param {{force?: boolean, sessionId?: string}} [options] `force` re-runs a sync that has already
 *   happened, which is what the `/skills` card's button asks for.
 * @returns {Promise<{synced: number, total: number, failed: number, error?: string}>}
 */
const syncSlashPanel = (options: any = {}) => {
  // The boot publish and a settings-driven one ask the same question, so the first one answers for
  // this instance — until someone changes the rules, which is exactly what `force` announces.
  if (panelSynced && options.force !== true) return Promise.resolve({ synced: 0, total: 0, failed: 0 });
  // **A forced caller queues; a boot caller joins.** Joining is right for a republish of the same
  // list and wrong after a rule change: the run in flight computed its list from the *old* rules, so
  // returning it would let the `/skills` card claim 「已重新发布」 while the panel kept the hidden rows.
  return publishPanel(options, { join: options.force !== true });
};

  /**
   * Forget that this instance published.
   *
   * **This is not bookkeeping, it is the whole reason the flag lives here.** A settings write can change
   * the app id or the domain, which means a different tenant, a different token and a **different `/`
   * panel** — and the guard in `syncSlashPanel` would otherwise answer 「already published」 for a panel
   * that belongs to the app this channel has just stopped using. The domain matters on its own: switching
   * `feishu.cn` → `larksuite.com` keeps the app id, so only this reset makes the new host's panel appear.
   */
  const resetPublished = () => {
    panelSynced = false;
  };

  return { panelSkills, syncSlashPanel, resetPublished };
}
