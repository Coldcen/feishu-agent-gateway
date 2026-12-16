/**
 * What happens when the settings change.
 *
 * **Only the connection needs reconciling.** Every other consumer reads the shared `config` object at use
 * time, so a toggle takes effect on the next message — which means this file is about the one thing that
 * cannot work that way, plus the caches that are **tenant-scoped** and therefore have to be dropped.
 *
 * The caches are the subtle half. A token, an uploaded icon key and an uploaded file key are all minted
 * by one app on one domain, so after a switch they refer to another tenant: `/send` of an unchanged file
 * would reuse a key the new app never minted, and the `/` panel would never be published on the new host
 * because the guard had already fired for this process. **The domain matters on its own** — switching
 * `feishu.cn` → `larksuite.com` keeps the app id, and only these resets make the new host work.
 *
 * The debounce is the other half. The Harness writes one document key per field on every settings save,
 * so a single visit to the credentials page fires the event dozens of times; without it, each one ran
 * `applyConfig → build → connect`, which produced 100+ `boot` entries in a session and left racing
 * reconnect attempts behind.
 *
 * @module src/channels/feishu/wiring/lifecycle
 */

import { missingCredentials, resolveConfig } from '../../../shared/config.js';
import { engineVendorKeys } from '../../../engines/catalog.js';

/**
 * @param {object} deps
 * @param {object} deps.ctx The plugin context, for the settings subscription.
 * @param {object} deps.config The shared config object, mutated in place.
 * @param {object} deps.rawConfig The last raw settings document.
 * @param {object} deps.log
 * @param {object} deps.connection
 * @param {object} deps.openApi
 * @param {object} deps.spinner
 * @param {object} deps.icons
 * @param {object} deps.artifacts
 * @param {Set<string>} deps.ownNamespaces Settings namespaces this channel owns.
 * @param {string} deps.entryId
 * @param {Function} deps.resetPublished Drops the "already published" claim; see `wiring/panel.js`.
 * @param {Function} deps.syncSlashPanel
 * @returns {{reconcile: Function, offSettings: Function}} `offSettings` also cancels any pending debounce
 */
export function createReconciler({
  ctx,
  config,
  rawConfig,
  log,
  connection,
  openApi,
  spinner,
  icons,
  contextIcons,
  artifacts,
  ownNamespaces,
  entryId,
  resetPublished,
  syncSlashPanel,
  onLarkAppChanged,
}: any) {
  /** Whether the idle state has been reported; it is logged once per transition, not once per event. */
  let announcedIdle = false;

/** Report the idle state once per transition, not once per event. */
const reportIdle = () => {
  if (announcedIdle) return;
  announcedIdle = true;
  log.warn('feishu channel is idle: no credentials configured', {
    missing: missingCredentials(config),
    hint: `fill appId and appSecret for the "${entryId}" row in Settings → Plugins`,
  });
};

/**
 * Push the current configuration into everything that depends on it.
 *
 * Only the connection needs reconciling; every other consumer reads the shared `config` object at
 * use time, so a toggle takes effect on the next message.
 */
const reconcile = async (reason) => {
  const previousApp = config.appId;
  const previousSecret = config.appSecret;
  const previousDomain = config.domain;
  Object.assign(config, resolveConfig(rawConfig));
  log.setLevel(config.logLevel);
  for (const problem of config.problems) log.warn(problem);
  if (reason === 'startup' || config.appId !== previousApp || config.appSecret !== previousSecret || config.domain !== previousDomain) {
    onLarkAppChanged?.();
  }

  if (missingCredentials(config).length > 0) {
    reportIdle();
    await connection.applyConfig();
    return;
  }
  announcedIdle = false;

  // A different app **or a different domain** means a different token and a different panel; both
  // caches are dropped. The domain matters on its own: switching from feishu.cn to larksuite.com
  // keeps the app id, and the old token would then be sent to the other host until it expired —
  // and the slash panel would never be published on the new one, because the guard below had
  // already fired for this process.
  if (config.appId !== previousApp || config.domain !== previousDomain) {
    openApi.forgetToken();
    spinner.reset();
    icons.reset();
    contextIcons?.reset();
    // **The artifact cache is tenant-scoped too.** An `image_key`/`file_key` is minted by one app on
    // one domain, so after this switch a cached key refers to another tenant: `/send` of an unchanged
    // file would reuse it and fail, or point at the other app's file.
    artifacts.reset();
    // A different tenant has a different `/` panel; see `resetPublished`.
    resetPublished();
  } else if (config.appSecret !== previousSecret) {
    // Same app, new secret: the cached token was minted with the old one. The upload keys are not
    // affected — they belong to the app, not to the secret — so the artifact cache stays.
    openApi.forgetToken();
  }

  const action = await connection.applyConfig();
  log.info('configuration reconciled', {
    reason,
    action,
    domain: config.domain,
    streaming: config.streaming,
  });

  // The panel needs a token, so it is synced once the credentials are known to work. Caught here:
  // a bare `void` call is an unhandled rejection waiting for its first bad day, and an unhandled
  // rejection ends the Host process.
  if (connection.channel) {
    void syncSlashPanel().catch((error) => {
      log.warn('could not sync the slash command panel', { error: String(error?.message ?? error) });
    });
    void icons?.keysFor?.(engineVendorKeys()).catch(() => {});
    void spinner?.imageKey?.().catch(() => {});
  }
};

// A volatile write lands in place and remounts nothing, so this is the only signal that the
// configuration changed. Writes that the Harness refused emit nothing, which is correct.
//
// The returned unsubscribe is kept even though the listener is also fiber-owned: the plugin's own
// effect must be able to remove it, so teardown does not depend on which owner runs first.
//
// **Debounced.** The Harness writes one document key per field on every settings save, so a single
// user change to the credentials page fires this event dozens of times in quick succession. Without
// the debounce each one called `applyConfig` → `build` → `connect`, resulting in 100+ `boot`
// entries per session and racing reconnect attempts that each left a stale channel behind. 300 ms
// collapses a burst of saves into one reconcile, which is well within the "feels instant" range for
// a settings page, and is far shorter than any reconnect handshake.
let settingsDebounceTimer;
const SETTINGS_DEBOUNCE_MS = 300;
const offSettings = ctx.on('settings/document-updated', (ns) => {
  if (typeof ns === 'string' && ownNamespaces.has(ns)) {
    if (settingsDebounceTimer) clearTimeout(settingsDebounceTimer);
    settingsDebounceTimer = setTimeout(() => {
      settingsDebounceTimer = undefined;
      void reconcile('settings').catch((error) => {
        log.error('failed to apply a configuration change', {
          error: String(error?.message ?? error),
        });
      });
    }, SETTINGS_DEBOUNCE_MS);
  }
});

  /**
   * Unsubscribe, and cancel a debounce that has not fired yet.
   *
   * The timer is this module's own state, so releasing it is too: a dispose that reaches for the timer
   * from outside is a dispose that can outlive the declaration it depends on — which is exactly what
   * happened when this moved out of the composition root, and the listener count stayed at 4.
   */
  const disposeSettings = () => {
    if (settingsDebounceTimer) {
      clearTimeout(settingsDebounceTimer);
      settingsDebounceTimer = undefined;
    }
    offSettings();
  };

  return { reconcile, offSettings: disposeSettings };
}
