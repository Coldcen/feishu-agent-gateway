/**
 * How agents reach the Feishu CLI: the user's own `lark-cli`, on the gateway's profile.
 *
 * A machine has one Feishu CLI and one config file (`~/.lark-cli/config.json`) holding several app
 * profiles — the user's own app as the default, and this gateway's bot as `feishu-gateway`. Nothing is
 * installed and nothing wraps the CLI. The gateway does two things:
 *
 * 1. Puts the user's terminal PATH order first for engine children, so an agent runs the same
 *    `lark-cli` the user runs (a service PATH often lists an older npm copy first).
 * 2. Sets `LARKSUITE_CLI_PROFILE` for engine children only. lark-cli reads it as the profile to use,
 *    so every agent call is the gateway's bot without any flag, while the user's own terminal keeps
 *    their default app.
 *
 * `LARKSUITE_CLI_PROFILE` needs lark-cli 1.0.84 or newer (added there, #2198); `/doctor` and `/cli` report an older one.
 *
 * @module src/channels/feishu/cli/env
 */

import { existsSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { loginShellPathDirs } from '../../../shared/binary-scan.js';
import { LARK_PROFILE } from './profile.js';

/** The environment variable lark-cli reads to choose a profile. */
export const LARK_PROFILE_ENV = 'LARKSUITE_CLI_PROFILE';
/** The oldest lark-cli whose commands the gateway's instructions use, and which reads the variable. */
export const LARK_CLI_MIN_VERSION = '1.0.84';

let profile: string = LARK_PROFILE;
let appId = '';

/** The profile bound to the gateway's current app; set by `/cli` and the startup binding. */
export function setGatewayLarkProfile(name: string | undefined, app?: string) {
  profile = typeof name === 'string' && name.trim() ? name.trim() : LARK_PROFILE;
  if (typeof app === 'string') appId = app;
}

/**
 * The variables an engine child needs so its `lark-cli` is the user's CLI on the gateway's profile.
 * Spread into the child env after everything else.
 */
export function larkChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const current = String(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const terminal = loginShellPathDirs(env);
  const path = [...new Set([...terminal, ...current])].join(delimiter);
  // `FEISHU_GATEWAY_APP_ID` lets `feishu-gateway context` drop this bot's own reply cards.
  return { PATH: path, [LARK_PROFILE_ENV]: profile, ...(appId ? { FEISHU_GATEWAY_APP_ID: appId } : {}) };
}

/** `1.0.100` → `[1, 0, 100]`, for comparison. */
function parts(version: string): number[] {
  return String(version).replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
}

/** Whether `version` is at least {@link LARK_CLI_MIN_VERSION}. */
export function larkCliSupported(version: string | undefined): boolean {
  if (!version) return false;
  const have = parts(version);
  const need = parts(LARK_CLI_MIN_VERSION);
  for (let i = 0; i < need.length; i += 1) {
    if ((have[i] ?? 0) !== need[i]) return (have[i] ?? 0) > need[i];
  }
  return true;
}

/** `lark-cli version 1.0.100` → `1.0.100`. */
export function parseLarkVersion(output: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(String(output ?? ''))?.[1];
}

/**
 * Remove the `lark-cli` wrapper older releases put in `<state>/bin`. It shadowed the user's CLI and,
 * left behind, would keep shadowing it for any process that still has the directory on PATH.
 */
export function removeLegacyLarkShim(stateDir: string): boolean {
  const dir = join(stateDir, 'bin');
  let removed = false;
  for (const name of ['lark-cli', 'lark-cli.cmd']) {
    const file = join(dir, name);
    if (existsSync(file)) {
      rmSync(file, { force: true });
      removed = true;
    }
  }
  for (const name of ['lark-profile.json', 'lark-auth-request.json']) rmSync(join(stateDir, name), { force: true });
  rmSync(join(stateDir, 'lark-auth-requests'), { recursive: true, force: true });
  return removed;
}
