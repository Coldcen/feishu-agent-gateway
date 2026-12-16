/**
 * Client device detection (`pc` vs `mobile`) from Feishu's `im.message.receive_v1` `user_agent`
 * field (enabled by the `im:user_agent:read` scope), with per-user/per-chat caching for
 * `card.action.trigger` callbacks and host GUI capability checks for native folder dialogs.
 *
 * @module src/channels/feishu/client/profile
 */

import { execFileSync } from 'node:child_process';

/**
 * @typedef {'pc' | 'mobile'} ClientType
 * @typedef {'mac' | 'windows' | 'linux' | 'ios' | 'ipad' | 'android' | 'harmony' | 'unknown'} ClientOS
 * @typedef {{ clientType: ClientType, os: ClientOS, userAgent?: string, source: 'ua' | 'cache' | 'hid' | 'default', updatedAt: number }} ClientProfile
 */

/**
 * Parse a Feishu `user_agent` string into `{ clientType, os }`.
 *
 * Official Feishu desktop UA example:
 * `Mozilla/5.0 (Macintosh; Intel Mac OS X 13_2_1) ... Lark/6.7.5 LarkLocale/en_US ...`
 *
 * @param {unknown} rawUa
 * @returns {{ clientType: ClientType, os: ClientOS, userAgent: string } | undefined}
 */
export function parseUserAgent(rawUa) {
  if (typeof rawUa !== 'string') return undefined;
  const ua = rawUa.trim();
  if (!ua) return undefined;

  if (/iPad/i.test(ua)) {
    return { clientType: 'pc', os: 'ipad', userAgent: ua };
  }
  if (/iPhone|iPod|iOS/i.test(ua)) {
    return { clientType: 'mobile', os: 'ios', userAgent: ua };
  }
  if (/HarmonyOS|ArkWeb/i.test(ua) && !/PC|X11|Macintosh|Windows/i.test(ua)) {
    return { clientType: 'mobile', os: 'harmony', userAgent: ua };
  }
  if (/Android/i.test(ua)) {
    return { clientType: 'mobile', os: 'android', userAgent: ua };
  }
  if (/Mobile/i.test(ua) && !/Macintosh|Windows NT|X11; Linux/i.test(ua)) {
    return { clientType: 'mobile', os: 'unknown', userAgent: ua };
  }
  if (/Macintosh|Mac OS X/i.test(ua)) {
    return { clientType: 'pc', os: 'mac', userAgent: ua };
  }
  if (/Windows NT|Win64|Win32/i.test(ua)) {
    return { clientType: 'pc', os: 'windows', userAgent: ua };
  }
  if (/X11;\s*Linux|Linux x86_64|Linux aarch64/i.test(ua)) {
    return { clientType: 'pc', os: 'linux', userAgent: ua };
  }
  return { clientType: 'pc', os: 'unknown', userAgent: ua };
}

/**
 * Extract the `user_agent` string from a normalized `@larksuite/channel` message or raw Feishu event.
 *
 * @param {any} messageOrEvent
 * @returns {string | undefined}
 */
function extractEventUserAgent(messageOrEvent) {
  if (!messageOrEvent || typeof messageOrEvent !== 'object') return undefined;
  const candidates: any[] = [
    messageOrEvent.userAgent,
    messageOrEvent.user_agent,
    messageOrEvent.raw?.message?.user_agent,
    messageOrEvent.raw?.event?.message?.user_agent,
    messageOrEvent.message?.user_agent,
    messageOrEvent.event?.message?.user_agent,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

/**
 * Whether the gateway host machine itself has an interactive desktop GUI capable of displaying
 * a native OS folder selection dialog (`osascript` Finder / Windows `FolderBrowserDialog` / Linux `zenity`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function canHostOpenNativeDialog(env = process.env, platform = process.platform) {
  if (platform === 'darwin') {
    if (env.SSH_CONNECTION && !env.TERM_PROGRAM) return false;
    return true;
  }
  if (platform === 'win32') {
    return true;
  }
  if (platform === 'linux') {
    return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  }
  return false;
}

let lastHidCheckAt = 0;
let lastHidIdleSec = Infinity;
const fallbackProfilesByUser = new Map<any, any>();
const fallbackProfilesByChat = new Map<any, any>();

function rememberFallbackProfile(key, map, profile) {
  if (!key || !profile) return;
  if (map.has(key)) map.delete(key);
  map.set(key, profile);
  if (map.size > 200) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/**
 * Best-effort local host HID keyboard/mouse idle seconds on macOS (<10ms).
 * Used only as a fallback when the bot has not yet been granted `im:user_agent:read`.
 *
 * @returns {number} Seconds since last local HID input, or `Infinity` if unavailable.
 */
function getLocalHidIdleSeconds() {
  if (process.platform !== 'darwin') return Infinity;
  const now = Date.now();
  if (now - lastHidCheckAt < 800) return lastHidIdleSec;
  lastHidCheckAt = now;
  try {
    const out = execFileSync('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], {
      encoding: 'utf8',
      timeout: 150,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out);
    lastHidIdleSec = match ? Number(match[1]) / 1e9 : Infinity;
  } catch {
    lastHidIdleSec = Infinity;
  }
  return lastHidIdleSec;
}

/**
 * Record or resolve the client profile for a user / conversation automatically from client signals.
 *
 * @param {object} input
 * @param {any} [input.message] Inbound message or `CardActionEvent`.
 * @param {any} [input.action] Parsed card action value.
 * @param {any} [input.state] Channel state store.
 * @param {string} [input.conversationKey]
 * @returns {ClientProfile & { canOpenNativeDialog: boolean }}
 */
export function resolveClientProfile({ message, state, conversationKey }: any = {}) {
  const senderId = message?.senderId ?? message?.operator?.openId;
  const chatId = message?.chatId ?? (typeof conversationKey === 'string' ? conversationKey.split(':')[0] : undefined);
  const canOpenNativeDialog = canHostOpenNativeDialog();

  // 1. Fresh `user_agent` from `im.message.receive_v1`
  const rawUa = extractEventUserAgent(message);
  const parsed = rawUa ? parseUserAgent(rawUa) : undefined;
  if (parsed) {
    const profile = {
      clientType: parsed.clientType,
      os: parsed.os,
      userAgent: parsed.userAgent,
      source: 'ua',
      updatedAt: Date.now(),
    };
    state?.setClientProfile?.({ userId: senderId, chatId, profile });
    rememberFallbackProfile(senderId, fallbackProfilesByUser, profile);
    rememberFallbackProfile(chatId, fallbackProfilesByChat, profile);
    rememberFallbackProfile(conversationKey, fallbackProfilesByChat, profile);
    return { ...profile, canOpenNativeDialog };
  }

  // 2. Cached profile from an earlier message by the same user or in the same chat.
  //    Because Feishu's `card.action.trigger` button callback payload does not carry `user_agent`,
  //    clicking a button on a card on Mobile after sending a command on PC (or vice versa) would
  //    otherwise stay stuck on the earlier cached `clientType`. On a local macOS host, cross-check
  //    the instantaneous HID keyboard/mouse idle timer at the moment of the button click:
  //      - If cached is `pc`, was recorded >10s ago, and the host mouse/keyboard has been untouched
  //        for >8s right as the button is clicked, the click came from the user's phone (`mobile`).
  //      - If cached is `mobile`, was recorded >10s ago, and the host mouse/keyboard was just clicked
  //        (<1.5s idle), the click came from the desktop (`pc`).
  const cached =
    state?.clientProfileFor?.(senderId, chatId) ??
    (senderId ? fallbackProfilesByUser.get(senderId) : undefined) ??
    (chatId ? fallbackProfilesByChat.get(chatId) : undefined) ??
    (conversationKey ? fallbackProfilesByChat.get(conversationKey) : undefined);
  if (cached && (cached.clientType === 'pc' || cached.clientType === 'mobile')) {
    const isCardAction = Boolean(message?.operator || message?.action);
    const cacheAgeMs = Date.now() - (cached.updatedAt || 0);
    if (isCardAction && cacheAgeMs > 10_000 && process.platform === 'darwin') {
      const idleSec = getLocalHidIdleSeconds();
      if (Number.isFinite(idleSec)) {
        if (cached.clientType === 'pc' && idleSec > 8) {
          return {
            clientType: 'mobile',
            os: 'ios',
            source: 'hid',
            updatedAt: Date.now(),
            canOpenNativeDialog,
          };
        }
        if (cached.clientType === 'mobile' && idleSec < 1.5) {
          return {
            clientType: 'pc',
            os: 'mac',
            source: 'hid',
            updatedAt: Date.now(),
            canOpenNativeDialog,
          };
        }
      }
    }
    return { ...cached, source: 'cache', canOpenNativeDialog };
  }

  // 3. Fallback when `im:user_agent:read` is not yet active on the bot
  const idleSec = getLocalHidIdleSeconds();
  if (idleSec < 3.5) {
    return {
      clientType: 'pc',
      os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux',
      source: 'hid',
      updatedAt: Date.now(),
      canOpenNativeDialog,
    };
  }

  return {
    clientType: 'pc',
    os: 'unknown',
    source: 'default',
    updatedAt: Date.now(),
    canOpenNativeDialog,
  };
}
