/**
 * Clean up the `feishu-gateway-*` skills older releases linked into the engines' global skill folders
 * (`src/shared/skill-install.ts`).
 *
 * Those folders (`~/.agents/skills`, `~/.kiro/skills`, `~/.dsh/skills`) belong to the user's own
 * clients: a link there made the user's terminal Claude or Codex load gateway-only instructions, and
 * Claude Code did not read `~/.agents/skills` at all. The links also broke when the package moved,
 * and a broken link was never repaired. What those skills said now travels with each gateway session
 * (`engines/acp/prompt.ts`), so the links are removed. Only gateway links are touched: a link into
 * this package, a marked copy, or a `feishu-gateway-*` link whose target no longer exists.
 *
 * @module src/shared/skill-install
 */

import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The prefix that marks a skill as the gateway's. */
const GATEWAY_SKILL_PREFIX = 'feishu-gateway-';
const MARKER = '.feishu-gateway-skill';

/** The package's own `skills/` directory. */
export function bundledSkillsDir(): string {
  return fileURLToPath(new URL('../../skills', import.meta.url));
}

/** The user-level skill directories the engines read, de-duplicated. */
function engineSkillDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return [...new Set([join(home, '.agents', 'skills'), join(home, '.kiro', 'skills'), join(home, '.dsh', 'skills')])];
}

/** Whether `path` is a skill this gateway put there: a link into `source`, or a marked copy. */
function ownedBy(path: string, source: string): boolean {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return resolve(join(path, '..'), readlinkSync(path)).startsWith(resolve(source));
    return st.isDirectory() && existsSync(join(path, MARKER));
  } catch {
    return false;
  }
}

/** A link whose target is gone: what a moved or deleted package leaves behind. */
function dangling(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink() && !existsSync(path);
  } catch {
    return false;
  }
}

/** Whether a link points into some copy of this package's skills, under any install location. */
function gatewayLink(path: string): boolean {
  try {
    if (!lstatSync(path).isSymbolicLink()) return false;
    return /[\\/]skills[\\/]feishu-gateway-[^\\/]+[\\/]?$/.test(readlinkSync(path));
  } catch {
    return false;
  }
}

/** Remove the gateway's skills from the engines' global folders. Run on every start; idempotent. */
export function removeGatewaySkills({
  source = bundledSkillsDir(),
  targets = engineSkillDirs(),
}: { source?: string; targets?: string[] } = {}): string[] {
  const removed: string[] = [];
  for (const dir of targets) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith(GATEWAY_SKILL_PREFIX)) continue;
      const path = join(dir, entry);
      if (!ownedBy(path, source) && !dangling(path) && !gatewayLink(path)) continue;
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    }
  }
  return removed;
}

/** `feishu-gateway uninstall`: the same cleanup. */
export const uninstallGatewaySkills = removeGatewaySkills;
