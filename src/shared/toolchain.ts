/**
 * The gateway's private toolchain: where it installs the base programs it depends on (lark-cli), and
 * how a background service finds them. Agent engines are never installed here: the gateway runs the
 * user's own installs, so this prefix only ever trails PATH and cannot shadow them.
 *
 * **Why a private prefix.** `npm install -g` writes to a prefix that may need `sudo` (Linux system
 * Node), may belong to whichever nvm version was active, and is not on a LaunchAgent's PATH. So the
 * gateway installs npm-distributed tools with `--prefix ~/.feishu-channel/tools`, which needs no
 * privilege on any platform, and puts that prefix's bin directory on every child's PATH.
 *
 * npm lays a prefix out differently per platform:
 * - POSIX: launchers in `<prefix>/bin`, packages in `<prefix>/lib/node_modules`
 * - Windows: launchers (`.cmd`) directly in `<prefix>`, packages in `<prefix>\node_modules`
 *
 * Node itself, when the installer had to fetch it, lives in `~/.feishu-channel/node`.
 *
 * @module shared/toolchain
 */

import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { loginShellPathDirs } from './binary-scan.js';

const IS_WIN = process.platform === 'win32';

/** The state directory, matching `DEFAULT_STATE_DIR` in `gateway/bootstrap.ts`. */
function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.FEISHU_GATEWAY_STATE_DIR?.trim() || join(env.HOME || env.USERPROFILE || homedir(), '.feishu-channel');
}

/** The npm prefix the gateway installs tools into. */
export function toolsPrefix(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateHome(env), 'tools');
}

/** Where npm puts launchers for {@link toolsPrefix}. */
export function toolsBinDir(env: NodeJS.ProcessEnv = process.env): string {
  return IS_WIN ? toolsPrefix(env) : join(toolsPrefix(env), 'bin');
}

/** Where npm puts packages for {@link toolsPrefix}. */
export function toolsModulesDir(env: NodeJS.ProcessEnv = process.env): string {
  return IS_WIN ? join(toolsPrefix(env), 'node_modules') : join(toolsPrefix(env), 'lib', 'node_modules');
}

/** The Node the installer fetched, when the machine had none new enough. */
function privateNodeBinDir(env: NodeJS.ProcessEnv = process.env): string {
  const root = join(stateHome(env), 'node');
  return IS_WIN ? root : join(root, 'bin');
}

/**
 * Launcher candidates for an npm-installed base tool in the private prefix, in the form
 * `resolveExecutable` takes (absolute paths, Windows extensions included).
 */
export function toolCandidates(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const bin = toolsBinDir(env);
  return IS_WIN ? [join(bin, `${name}.cmd`), join(bin, `${name}.exe`)] : [join(bin, name)];
}

/**
 * The directories that must lead a child's PATH: the Node running this gateway — npm launchers find
 * Node through `#!/usr/bin/env node` (POSIX) or a bare `node` (Windows `.cmd`), and the gateway's Node
 * may be one no service PATH lists (DeepSeek Harness's bundled runtime, an nvm version, the private
 * one). The Feishu CLI is the user's own and is chosen by environment, not by PATH; see
 * `channels/feishu/cli/env.ts`.
 */
export function toolchainPathDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [privateNodeBinDir(env), dirname(process.execPath)];
}

/**
 * `env.PATH` with {@link toolchainPathDirs} in front and the private tool prefix at the very end,
 * without duplicates. Last, so a program the user installed always wins over a gateway copy.
 */
export function withToolchainPath(pathValue: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const current = String(pathValue ?? '').split(delimiter).filter(Boolean);
  const tools = toolsBinDir(env);
  return [...new Set([...toolchainPathDirs(env), ...current.filter((dir) => dir !== tools), tools])].join(delimiter);
}

/**
 * Make this process's PATH include the toolchain, so probes and every child it spawns see the
 * tools, followed by the user's terminal PATH (see `shared/binary-scan.ts`) so an npm launcher
 * found there can find its `node`. On Windows the variable
 * may be spelled `Path`; both spellings are kept in step.
 */
export function applyToolchainPath(env: NodeJS.ProcessEnv = process.env): void {
  const key = IS_WIN && env.PATH === undefined && env.Path !== undefined ? 'Path' : 'PATH';
  const tools = toolsBinDir(env);
  const merged = withToolchainPath(env[key], env).split(delimiter).filter((dir) => dir !== tools);
  env[key] = [...new Set([...merged, ...loginShellPathDirs(env), tools])].join(delimiter);
}
