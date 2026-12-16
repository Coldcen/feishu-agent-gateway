/**
 * Multi-Agent Gateway Startup Bootstrap & Auto-Jump Feishu Binding
 *
 * Responsibilities:
 * 1. Load & persist gateway configuration (`~/.dsh/feishu-channel/gateway-config.json`),
 *    with automatic fallback/migration from `~/.dsh/profiles/desktop/cordis.patch.yml`
 *    or environment variables (`FEISHU_APP_ID`, `FEISHU_APP_SECRET`).
 * 2. When credentials (`appId` / `appSecret`) are missing or `--bind` is passed,
 *    initiate the official Feishu RFC 8628 device-authorization flow (`BindSession`)
 *    and automatically open the system browser to jump straight to the Feishu binding page.
 *
 * @module gateway/bootstrap
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import tls from 'node:tls';

import { BindSession } from '../channels/feishu/bind/session.js';
import { resolveDshPatchPath } from '../engines/detector.js';
import { openSystemBrowser } from '../shared/browser.js';
import { resolveDefaultWorkspacePath } from '../shared/store.js';

const TLS_CERT_ERROR_CODES = new Set<any>([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_UNTRUSTED',
  'UNABLE_TO_VERIFY_CASCADING_CERT',
]);

/**
 * Load OS system root CA certificates into Node's default TLS trust store when supported
 * (Node.js >= 22.15 / 23 / 24 `tls.getCACertificates` + `tls.setDefaultCACertificates`),
 * preventing `UNABLE_TO_VERIFY_LEAF_SIGNATURE` on Windows / corporate intranet environments.
 */
export function enableSystemCaCertificates() {
  try {
    if (
      typeof tls.getCACertificates === 'function' &&
      typeof tls.setDefaultCACertificates === 'function'
    ) {
      const defaultCerts = tls.getCACertificates('default') || [];
      const systemCerts = tls.getCACertificates('system') || [];
      const extraCerts = tls.getCACertificates('extra') || [];
      if (systemCerts.length > 0 || extraCerts.length > 0) {
        tls.setDefaultCACertificates([...new Set<any>([...defaultCerts, ...systemCerts, ...extraCerts])]);
      }
    }
  } catch {
    // Ignore on older Node versions or restricted runtimes
  }
}

/**
 * Detect whether an error (or its nested `.cause`) is a TLS certificate chain verification failure
 * typically caused by enterprise SSL-inspection gateways or missing intermediate CAs on Windows.
 *
 * @param {any} error
 * @returns {boolean}
 */
export function isTlsCertificateError(error) {
  if (!error) return false;
  const codes = [error?.code, error?.cause?.code, error?.cause?.cause?.code].filter(
    (c) => typeof c === 'string',
  );
  if (codes.some((c) => TLS_CERT_ERROR_CODES.has(c))) return true;
  const msg = [error?.message, error?.description, error?.cause?.message, error?.cause?.cause?.message]
    .filter((m) => typeof m === 'string')
    .join(' ');
  return /unable to verify the first certificate|unable to get local issuer certificate|self[- ]signed certificate|--use-system-ca/i.test(
    msg,
  );
}

enableSystemCaCertificates();

export const DEFAULT_STATE_DIR =
  process.env.FEISHU_GATEWAY_STATE_DIR?.trim() || join(homedir(), '.feishu-channel');
export const DEFAULT_CONFIG_PATH = join(DEFAULT_STATE_DIR, 'gateway-config.json');

/**
 * Extract existing Feishu plugin configuration from DSH desktop `cordis.patch.yml` if present.
 *
 * @param {string} [patchPath]
 * @returns {Promise<Record<string, any>>}
 */
async function readCordisPatchFeishuConfig(patchPath = resolveDshPatchPath()) {
  if (!patchPath || !existsSync(patchPath)) return {};
  try {
    const raw = await readFile(patchPath, 'utf8');
    // Match the dsh-plugin-feishu block in cordis.patch.yml
    const lines = raw.split(/\r?\n/);
    let inFeishuBlock = false;
    let blockIndent = -1;
    let listKey = '';
    let listIndent = -1;
    const extracted: Record<string, any> = {};

    for (const line of lines) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const indent = line.match(/^\s*/)?.[0]?.length ?? 0;
      if (!inFeishuBlock) {
        if (
          /^\s*(?:-\s*)?(?:id|name)\s*:\s*['"]?(?:@[^/'"]+\/)?(?:dsh-plugin-feishu|channel-feishu)['"]?\s*$/.test(
            line,
          ) ||
          /^\s*(?:dsh-plugin-feishu|channel-feishu)\s*:/.test(line)
        ) {
          inFeishuBlock = true;
          blockIndent = indent;
        }
        continue;
      }
      if (indent <= blockIndent && !line.trim().startsWith('-')) {
        break;
      }
      if (listKey && indent > listIndent && /^\s*-\s*(.+?)\s*$/.test(line)) {
        const item = line
          .replace(/^\s*-\s*/, '')
          .trim()
          .replace(/^['"]|['"]$/g, '');
        if (item) {
          extracted[listKey].push(
            ...item
              .split(/[,，]/)
              .map((s) => s.trim())
              .filter(Boolean),
          );
        }
        continue;
      }
      listKey = '';
      const emptyKey = line.match(/^\s*([a-zA-Z0-9_]+)\s*:\s*$/);
      if (emptyKey) {
        const [, key] = emptyKey;
        if (key === 'skillsHidden' || key === 'allowChats' || key === 'defaultMembers') {
          listKey = key;
          listIndent = indent;
          if (!Array.isArray(extracted[key])) extracted[key] = [];
        }
        continue;
      }
      const kv = line.match(/^\s*([a-zA-Z0-9_]+)\s*:\s*(.+?)\s*$/);
      if (kv) {
        const [, key, rawVal] = kv;
        const val = rawVal.replace(/^['"]|['"]$/g, '');
        if ((key === 'skillsHidden' || key === 'allowChats' || key === 'defaultMembers') && val && val !== '[]') {
          const inner = val.replace(/^\[|\]$/g, '');
          const items = inner
            .split(/[,，]/)
            .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
            .filter(Boolean);
          if (items.length > 0) extracted[key] = items;
          continue;
        }
        if (
          ['appId', 'appSecret', 'domain', 'defaultWorkspace', 'defaultEngine', 'agentPreset', 'groupReplyMode'].includes(
            key,
          ) &&
          val &&
          val !== 'null' &&
          val !== '~'
        ) {
          extracted[key] = val;
        }
      }
    }
    return extracted;
  } catch {
    return {};
  }
}

/**
 * Load gateway configuration from disk, merging environment variables and cordis.patch.yml fallback.
 *
 * @param {string} [configPath]
 * @returns {Promise<Record<string, any>>}
 */
export async function loadGatewayConfig(configPath = DEFAULT_CONFIG_PATH) {
  let stored: Record<string, any> = {};
  try {
    const raw = await readFile(configPath, 'utf8');
    stored = JSON.parse(raw);
  } catch {
    for (const legacyPath of [
      join(homedir(), '.dsh', 'feishu-channel', 'gateway-config.json'),
      join(homedir(), '.dsh', 'profiles', 'desktop', 'feishu-channel', 'gateway-config.json'),
    ]) {
      try {
        const raw = await readFile(legacyPath, 'utf8');
        stored = JSON.parse(raw);
        if (stored?.appId || stored?.appSecret) break;
      } catch {}
    }
  }

  const patchFallback = await readCordisPatchFeishuConfig();
  const storedClean = { ...stored };
  for (const listField of ['skillsHidden', 'allowChats', 'defaultMembers']) {
    if (
      Array.isArray(storedClean[listField]) &&
      storedClean[listField].length === 0 &&
      Array.isArray(patchFallback[listField]) &&
      patchFallback[listField].length > 0
    ) {
      delete storedClean[listField];
    }
  }
  const rawConfiguredWorkspace =
    process.env.FEISHU_DEFAULT_WORKSPACE ||
    storedClean.defaultWorkspace ||
    patchFallback.defaultWorkspace ||
    '';
  const effectiveDefaultWorkspace = resolveDefaultWorkspacePath({
    configured: rawConfiguredWorkspace,
  });

  const merged: any = {
    domain: 'feishu',
    defaultEngine: 'dsh',
    tagSessionGroups: true,
    autoUpdate: false,
    ...patchFallback,
    ...storedClean,
    defaultWorkspace: effectiveDefaultWorkspace,
  };

  if (process.env.FEISHU_APP_ID) merged.appId = process.env.FEISHU_APP_ID;
  if (process.env.FEISHU_APP_SECRET) merged.appSecret = process.env.FEISHU_APP_SECRET;
  if (process.env.FEISHU_DEFAULT_ENGINE) merged.defaultEngine = process.env.FEISHU_DEFAULT_ENGINE;
  if (process.env.FEISHU_DEFAULT_WORKSPACE) {
    merged.defaultWorkspace = resolveDefaultWorkspacePath({
      configured: process.env.FEISHU_DEFAULT_WORKSPACE,
    });
  }

  if (merged.tlsRelaxed === true && process.env.NODE_TLS_REJECT_UNAUTHORIZED === undefined) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  }

  // Persist migrated config if gateway-config.json didn't have credentials yet or had a stale defaultWorkspace
  if (
    ((!stored.appId || !stored.appSecret) && merged.appId && merged.appSecret) ||
    (stored.defaultWorkspace && stored.defaultWorkspace !== merged.defaultWorkspace)
  ) {
    await saveGatewayConfig(configPath, merged).catch(() => {});
  }

  return merged;
}

/**
 * Save gateway configuration to disk.
 *
 * @param {string} configPath
 * @param {Record<string, any>} nextConfig
 */
export async function saveGatewayConfig(configPath = DEFAULT_CONFIG_PATH, nextConfig: any = {}) {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');
  return nextConfig;
}

/**
 * Run the interactive RFC 8628 Feishu scan-to-bind flow and auto-open the system browser.
 *
 * @param {object} options
 * @param {Record<string, any>} options.config
 * @param {(patch: Record<string, any>) => Promise<Record<string, any>>} options.onPersist
 * @param {{ info: Function, warn: Function, error: Function, debug: Function }} options.log
 * @param {Function} [options.register] Injectable `registerApp` for tests
 * @param {boolean} [options.autoOpenBrowser] Defaults to true unless in CI/test
 * @param {string} [options.existingAppId] Target a specific existing Feishu bot (`cli_xxx`)
 * @param {boolean} [options.syncPermissionsOnly] Update an existing bot's permissions in place
 * @param {boolean} [options.createOnly] Restrict landing page to creating a new bot only
 * @param {number} [options.pollIntervalMs]
 * @returns {Promise<{ appId: string, appSecret: string, brand?: string, ownerOpenId?: string }>}
 */
async function runInteractiveFeishuBind({
  config,
  onPersist,
  log,
  register,
  autoOpenBrowser = process.env.NODE_ENV !== 'test',
  existingAppId,
  syncPermissionsOnly = false,
  createOnly = false,
  pollIntervalMs = 500,
}: any) {
  let persistedCredentials = null;

  const settingsShim = {
    describe: () => config,
    mutate: async (_ns, ops) => {
      const patch: Record<string, any> = {};
      for (const op of ops) {
        if (op.op === 'set' && Array.isArray(op.path) && op.path.length === 1) {
          patch[op.path[0]] = op.value;
        }
      }
      persistedCredentials = patch;
      await onPersist(patch);
    },
  };

  const bindSession = new BindSession({
    getConfig: () => config,
    settings: settingsShim,
    namespace: 'feishu-gateway',
    log,
    register,
  });

  const maxAutoRestarts = process.env.NODE_ENV === 'test' ? 0 : 2;
  let attemptCount = 1;
  let browserOpened = false;

  bindSession.start('', { existingAppId, syncPermissionsOnly, createOnly });

  return new Promise<any>((resolve, reject) => {
    const timer = setInterval(() => {
      const snap = bindSession.snapshot();

      if (snap.url && !browserOpened) {
        browserOpened = true;
        log.info(
          existingAppId
            ? `请在浏览器或飞书客户端确认绑定现有机器人 (${existingAppId}) 并同步权限`
            : '请在浏览器或飞书客户端完成扫码绑定（页面支持【选择已有应用】绑定现有机器人，或【创建新应用】）',
          { url: snap.url },
        );
        if (autoOpenBrowser) {
          const opened = openSystemBrowser(snap.url);
          if (opened) {
            log.info('已自动拉起系统浏览器跳转至飞书绑定页面（若未弹出请直接复制上方 url 在浏览器打开）');
          }
        }
      }

      if (snap.state === 'done' && persistedCredentials?.appId && persistedCredentials?.appSecret) {
        clearInterval(timer);
        bindSession.dispose();
        resolve({
          appId: persistedCredentials.appId,
          appSecret: persistedCredentials.appSecret,
          brand: snap.brand,
          ownerOpenId: snap.ownerOpenId || persistedCredentials.boundOwnerOpenId,
        });
        return;
      }

      if (snap.state === 'error' || snap.state === 'cancelled') {
        if (
          snap.state === 'error' &&
          snap.error?.code === 'expired_token' &&
          attemptCount <= maxAutoRestarts
        ) {
          attemptCount += 1;
          browserOpened = false;
          log.warn(`飞书扫码授权码已满 10 分钟过期，正在自动为您刷新授权码并重新打开绑定页面 (第 ${attemptCount} 次)...`);
          bindSession.start('', { existingAppId, syncPermissionsOnly, createOnly });
          return;
        }
        clearInterval(timer);
        bindSession.dispose();
        reject(
          new Error(
            snap.error?.message || `飞书扫码绑定未完成 (${snap.state})`,
          ),
        );
      }
    }, pollIntervalMs);
  });
}

/**
 * Ensure valid Feishu credentials exist; if missing or `forceBind` is set, jump to browser binding.
 *
 * @param {object} options
 * @param {string} [options.configPath]
 * @param {boolean} [options.forceBind]
 * @param {string} [options.existingAppId]
 * @param {string} [options.existingAppSecret]
 * @param {boolean} [options.syncPermissionsOnly]
 * @param {boolean} [options.createOnly]
 * @param {{ info: Function, warn: Function, error: Function, debug: Function }} options.log
 * @param {Function} [options.register]
 * @param {boolean} [options.autoOpenBrowser]
 * @returns {Promise<Record<string, any>>}
 */
export async function ensureGatewayCredentials({
  configPath = DEFAULT_CONFIG_PATH,
  forceBind = false,
  existingAppId,
  existingAppSecret,
  syncPermissionsOnly = false,
  createOnly = false,
  log,
  register,
  autoOpenBrowser,
}: any) {
  let config: any = await loadGatewayConfig(configPath);
  const directAppId = typeof existingAppId === 'string' ? existingAppId.trim() : '';
  const directSecret = typeof existingAppSecret === 'string' ? existingAppSecret.trim() : '';

  if (directAppId && directSecret && !syncPermissionsOnly) {
    config = {
      ...config,
      appId: directAppId,
      appSecret: directSecret,
    };
    await saveGatewayConfig(configPath, config);
    log.info('已直接绑定指定的现有飞书机器人凭据', {
      appId: config.appId,
      configPath,
    });
    return config;
  }

  const hasCredentials = Boolean(config.appId && config.appSecret);

  if (hasCredentials && !forceBind && !syncPermissionsOnly && !directAppId) {
    return config;
  }

  const targetExistingAppId = directAppId || (syncPermissionsOnly ? config.appId : '');

  log.info(
    syncPermissionsOnly
      ? `正在为当前飞书机器人 (${targetExistingAppId || '新应用'}) 增量同步全量权限与事件订阅...`
      : targetExistingAppId
        ? `正在启动现有飞书机器人 (${targetExistingAppId}) 扫码授权与权限同步流程...`
        : forceBind
          ? '收到 --bind 参数，正在启动飞书应用扫码换绑流程（支持选择已有机器人或新建）...'
          : '未检测到飞书应用凭据 (appId / appSecret)，正在启动自动跳转飞书扫码绑定（支持选择已有机器人或新建）...',
  );

  const result: any = await runInteractiveFeishuBind({
    config,
    log,
    register,
    autoOpenBrowser,
    existingAppId: targetExistingAppId || undefined,
    syncPermissionsOnly: Boolean(syncPermissionsOnly && targetExistingAppId),
    createOnly,
    onPersist: async (patch) => {
      config = {
        ...config,
        ...patch,
        ...(process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ? { tlsRelaxed: true } : {}),
      };
      await saveGatewayConfig(configPath, config);
      return config;
    },
  });

  if (result.ownerOpenId) {
    log.info('已自动将扫码用户设为网关管理员 (defaultMembers)', {
      appId: result.appId,
      ownerOpenId: result.ownerOpenId,
    });
  }

  return config;
}
