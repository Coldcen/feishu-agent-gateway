/**
 * Cross-platform System Browser Launcher (`src/shared/browser.ts`).
 *
 * Opens authentication or device-authorization URLs in the user's default OS browser:
 * - macOS: `open <url>`
 * - Windows: PowerShell `[System.Diagnostics.Process]::Start($env:FEISHU_BIND_URL)` (avoids
 *   `rundll32`'s ~512-char URL truncation and `cmd.exe` `&` escaping issues), with `cmd /c start` fallback
 * - WSL: PowerShell via interop
 * - Linux: `xdg-open` when a desktop display (`DISPLAY` / `WAYLAND_DISPLAY`) is present
 *
 * Automatically suppresses real OS browser popups inside automated test suites (`NODE_ENV === 'test'`
 * or custom mocked `spawnImpl`) unless `allowInTest` is explicitly passed.
 *
 * @module src/shared/browser
 */

import { spawn } from 'node:child_process';

export interface OpenBrowserOptions {
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  allowInTest?: boolean;
  onOpen?: (url: string) => void;
}

export function openSystemBrowser(url: unknown, options: OpenBrowserOptions = {}): boolean {
  if (!url || typeof url !== 'string') return false;
  const cleanUrl = url.trim();
  if (!/^https:\/\/\S+|^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/\S*)?$/i.test(cleanUrl)) {
    return false;
  }

  options.onOpen?.(cleanUrl);

  const env = options.env ?? process.env;
  const spawnFn = options.spawnImpl ?? spawn;
  if (!options.allowInTest) {
    if (env?.NODE_ENV === 'test' || process.env.NODE_ENV === 'test') return false;
    if (String(env?.NO_OPEN_BROWSER ?? '') === '1' || String(env?.BROWSER ?? '').toLowerCase() === 'none') {
      return false;
    }
    if (spawnFn !== spawn) return false;
  }

  try {
    const platform = process.platform;
    let cmd = 'xdg-open';
    let args: string[] = [cleanUrl];
    let childEnv: NodeJS.ProcessEnv = env;

    if (platform === 'darwin') {
      cmd = 'open';
      args = [cleanUrl];
    } else if (platform === 'win32') {
      cmd = 'powershell.exe';
      args = [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        '[System.Diagnostics.Process]::Start($env:FEISHU_BIND_URL) | Out-Null',
      ];
      childEnv = { ...env, FEISHU_BIND_URL: cleanUrl };
    } else if (env?.WSL_DISTRO_NAME || env?.WSL_INTEROP) {
      cmd = 'powershell.exe';
      args = [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        `[System.Diagnostics.Process]::Start('${cleanUrl.replace(/'/g, "''")}') | Out-Null`,
      ];
    } else if (!env?.DISPLAY && !env?.WAYLAND_DISPLAY) {
      return false;
    }

    const child = spawnFn(cmd, args, {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
      env: childEnv,
    });
    child?.on?.('error', () => {
      if (platform === 'win32') {
        try {
          const escaped = cleanUrl.replace(/([&|<>^])/g, '^$1');
          const fb = spawnFn('cmd.exe', ['/c', 'start', '""', escaped], {
            stdio: 'ignore',
            detached: true,
            windowsHide: true,
          });
          fb?.on?.('error', () => {});
          fb?.unref?.();
        } catch {
          // Ignore fallback errors
        }
      }
    });
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}
