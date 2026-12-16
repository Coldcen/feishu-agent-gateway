/**
 * Remove the engine copies older releases put on the machine.
 *
 * The gateway no longer supplies agent engines: it runs the `claude` / `codex` / `qodercli` the user
 * installed, the one they keep up to date. Older releases did supply them, and what they left behind
 * shadowed the user's own install (a 0.172 `codex` in the tool prefix kept running after the user's
 * Homebrew one reached 0.177, and its old model catalog refused newer models). On every start this
 * removes, and once done finds nothing to remove:
 *
 * - The engine packages and launchers in the gateway's tool prefix (`~/.feishu-channel/tools`),
 *   whether moved there from the package or installed from an engine card. Base tools (lark-cli)
 *   in the same prefix are left alone.
 * - The terminal launchers written for them (`~/.local/bin/<name>`, Windows `<state>\bin\<name>.cmd`),
 *   only when the file carries the gateway's marker. A file without it is the user's and stays.
 *
 * Config and login (`~/.claude`, `~/.codex`, `~/.qoder`) are never touched.
 *
 * @module shared/engine-leftovers
 */

import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { toolsBinDir, toolsModulesDir } from './toolchain.js';

const IS_WIN = process.platform === 'win32';

/** Written into every terminal launcher older releases made; a file without it is the user's. */
const LAUNCHER_MARKER = 'feishu-gateway terminal command';

/** Engine commands older releases put in the tool prefix, and the npm packages behind them. */
const ENGINES: { command: string; packages: string[][] }[] = [
  { command: 'claude', packages: [['@anthropic-ai', 'claude-code']] },
  { command: 'codex', packages: [['@openai', 'codex']] },
  { command: 'qodercli', packages: [['@qoder-ai', 'qodercli']] },
];

export interface LeftoverCleanup {
  /** Paths removed by this run. */
  removed: string[];
  /** Paths that could not be removed, with why. */
  failed: { path: string; error: string }[];
}

function stateHome(env: NodeJS.ProcessEnv): string {
  return env.FEISHU_GATEWAY_STATE_DIR?.trim() || join(env.HOME || env.USERPROFILE || homedir(), '.feishu-channel');
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function carriesMarker(file: string): boolean {
  try {
    return readFileSync(file, 'utf8').includes(LAUNCHER_MARKER);
  } catch {
    return false;
  }
}

/** Everything an older release may have left for one engine, in removal order. */
function leftoversOf(engine: (typeof ENGINES)[number], env: NodeJS.ProcessEnv): string[] {
  const bin = toolsBinDir(env);
  const modules = toolsModulesDir(env);
  const names = IS_WIN
    ? [`${engine.command}.cmd`, `${engine.command}.ps1`, `${engine.command}.exe`, engine.command]
    : [engine.command];
  const launcher = IS_WIN
    ? join(stateHome(env), 'bin', `${engine.command}.cmd`)
    : join(env.HOME || env.USERPROFILE || homedir(), '.local', 'bin', engine.command);
  return [
    ...(existsSync(launcher) && carriesMarker(launcher) ? [launcher] : []),
    ...names.map((name) => join(bin, name)),
    ...engine.packages.map((parts) => join(modules, ...parts)),
  ];
}

/** Remove the engine copies older releases left. Never throws. */
export function removeEngineLeftovers(env: NodeJS.ProcessEnv = process.env): LeftoverCleanup {
  const result: LeftoverCleanup = { removed: [], failed: [] };
  for (const engine of ENGINES) {
    for (const path of leftoversOf(engine, env)) {
      if (!present(path)) continue;
      try {
        rmSync(path, { recursive: true, force: true });
        result.removed.push(path);
      } catch (error: any) {
        result.failed.push({ path, error: String(error?.message ?? error) });
      }
    }
  }
  return result;
}
