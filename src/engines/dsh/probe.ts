/**
 * DeepSeek Harness (`dsh`) Binary, Patch & Credential Probe (`src/engines/dsh/probe.ts`).
 *
 * @module src/engines/dsh/probe
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { EngineStatus } from '../../types/engine.js';
import {
  FAILURE_CACHE_MS,
  IS_WIN,
  resolveExecutable,
  versionCache,
  versionFailureCache,
  warmVersionAsync,
  WIN_LOCAL_APPDATA,
  WIN_PROGRAM_FILES,
} from '../contract.js';

export const DEFAULT_DSH_BINS: string[] = [
  ...(IS_WIN
    ? [
        join(WIN_LOCAL_APPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.exe'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.exe'),
        join(WIN_PROGRAM_FILES, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
        join(WIN_PROGRAM_FILES, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.exe'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'bin', 'dsh.cmd'),
        join(WIN_LOCAL_APPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'bin', 'dsh.exe'),
        join(WIN_PROGRAM_FILES, 'DeepSeek Harness', 'resources', 'runtime', 'bin', 'dsh.cmd'),
        join(WIN_PROGRAM_FILES, 'DeepSeek Harness', 'resources', 'runtime', 'bin', 'dsh.exe'),
        join(homedir(), '.dsh', 'bin', 'dsh.cmd'),
        join(homedir(), '.dsh', 'bin', 'dsh.exe'),
      ]
    : [
        '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
        join(homedir(), 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'),
        '/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh',
        '/usr/local/bin/dsh',
        '/usr/bin/dsh',
        join(homedir(), '.local', 'bin', 'dsh'),
      ]),
  join(homedir(), '.dsh', 'bin', 'dsh'),
  'dsh',
];

/**
 * Resolve the user's DeepSeek Harness desktop patch file (`~/.dsh/profiles/desktop/cordis.patch.yml`).
 */
export function resolveDshPatchPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env?.DSH_PATCH_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const desktopPatch = join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  if (existsSync(desktopPatch)) return desktopPatch;
  return undefined;
}

/** One patch layer under `$DSH_HOME` that can contribute models to the gateway's ACP process. */
export interface DshProfilePatchSource {
  /** Profile directory name (`desktop`, `web`, ...), or `home` for the home-level layer. */
  id: string;
  label: string;
  path: string;
  /** `$DSH_HOME/cordis.patch.yml`: applied to every profile, so it outranks the profile layer. */
  homeLevel?: boolean;
  /** The profile `dsh --profile acp` boots; its patch is already applied. */
  booted?: boolean;
}

const DSH_PROFILE_LABELS: Record<string, string> = {
  home: '全局',
  desktop: '桌面端',
  web: 'Web',
  headless: 'Headless',
  acp: 'ACP',
};

/** Display name for a profile id, keeping custom profile names verbatim. */
function dshProfileLabel(id: string): string {
  return DSH_PROFILE_LABELS[id] ?? (id ? id.charAt(0).toUpperCase() + id.slice(1) : id);
}

/**
 * Every patch layer that can hold a model configuration, in application order: the home-level
 * layer, then `desktop` (so the desktop catalog stays first), then the remaining profiles.
 *
 * **Not just the desktop profile.** A Linux install usually has `web`/`headless` and no `desktop`,
 * and a user configures models in whichever app they browse — so the catalog and the ACP overlay
 * both have to read all of them.
 */
export function resolveDshProfilePatches(env: NodeJS.ProcessEnv = process.env): DshProfilePatchSource[] {
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const dshHome = env?.DSH_HOME?.trim() || join(home, '.dsh');
  const sources: DshProfilePatchSource[] = [];
  const seen = new Set<string>();
  const push = (id: string, path: string, extra: Partial<DshProfilePatchSource> = {}) => {
    let key: string;
    try {
      key = resolve(path);
    } catch {
      return;
    }
    if (seen.has(key) || !existsSync(path)) return;
    seen.add(key);
    sources.push({ id, label: dshProfileLabel(id), path, ...extra });
  };

  const explicit = env?.DSH_PATCH_PATH?.trim();
  if (explicit) push('custom', explicit);
  push('home', join(dshHome, 'cordis.patch.yml'), { homeLevel: true });

  let names: string[] = [];
  try {
    const profilesDir = join(dshHome, 'profiles');
    names = readdirSync(profilesDir)
      .filter((name) => existsSync(join(profilesDir, name, 'cordis.patch.yml')))
      .sort((a, b) => (a === 'desktop' ? -1 : b === 'desktop' ? 1 : a.localeCompare(b)));
  } catch {
    // No profiles directory: only the home-level layer (if any) can contribute.
  }
  const booted = env?.DSH_ACP_PROFILE?.trim() || 'acp';
  for (const name of names) push(name, join(dshHome, 'profiles', name, 'cordis.patch.yml'), { booted: name === booted });
  return sources;
}

/**
 * Resolve bundled DeepSeek Harness Office skills & LibreOffice runtime paths when installed.
 */
export function resolveDshOfficeRuntime({
  bin,
  env = process.env,
}: {
  bin?: string;
  env?: NodeJS.ProcessEnv;
} = {}): { assetRoot: string; node: string; cli: string | false } | undefined {
  const executable = resolveExecutable(bin ? [bin, ...DEFAULT_DSH_BINS] : DEFAULT_DSH_BINS, env);
  const candidateResources: string[] = [];
  if (executable) {
    candidateResources.push(resolve(executable, '..', '..', '..', '..'));
    candidateResources.push(resolve(executable, '..', '..', '..'));
  }
  if (process.platform === 'darwin') {
    candidateResources.push('/Applications/DeepSeek Harness.app/Contents/Resources');
    candidateResources.push(join(homedir(), 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources'));
  }
  for (const resDir of candidateResources) {
    const assetRoot = join(resDir, 'runtime', 'office-skills');
    if (!existsSync(join(assetRoot, 'office', 'SKILL.md'))) continue;
    const nodeBin = join(
      resDir,
      'runtime',
      'primary-runtime',
      'dependencies',
      'node',
      'bin',
      IS_WIN ? 'node.exe' : 'node',
    );
    const cliJs = join(
      resDir,
      'app.asar.unpacked',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'libreoffice-kit',
      'lib',
      'cli.js',
    );
    const hasNode = existsSync(nodeBin) && statSync(nodeBin).isFile();
    const hasCli = existsSync(cliJs) && statSync(cliJs).isFile();
    return {
      assetRoot,
      node: hasNode ? nodeBin : process.execPath,
      cli: hasNode && hasCli ? cliJs : false,
    };
  }
  return undefined;
}

/**
 * Probe DeepSeek Harness installation, version, and configured models.
 */
export function probeDshAgent({
  bin,
  env = process.env,
}: {
  bin?: string;
  env?: NodeJS.ProcessEnv;
} = {}): EngineStatus {
  const executable = resolveExecutable(bin ? [bin, ...DEFAULT_DSH_BINS] : DEFAULT_DSH_BINS, env);
  const patchPath = resolveDshPatchPath(env);
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const credentialsPath = join(home, '.dsh', '.credentials.yaml');

  if (!executable) {
    return {
      id: 'dsh',
      name: 'DeepSeek Harness',
      label: 'DeepSeek Harness',
      protocol: 'acp',
      online: false,
      installed: false,
      authenticated: false,
      version: undefined,
      binary: undefined,
      patchPath,
      reason: '未检测到 DeepSeek Harness CLI 二进制文件',
      detail: '未检测到 DeepSeek Harness CLI 二进制文件',
      checkedAt: Date.now(),
    };
  }

  let version = versionCache.get(executable);
  if (!version) {
    try {
      const pkgCandidates = [
        join(executable, '..', '..', '..', 'package.json'),
        join(executable, '..', '..', 'package.json'),
      ];
      for (const pkgPath of pkgCandidates) {
        if (existsSync(pkgPath)) {
          version = JSON.parse(readFileSync(pkgPath, 'utf8'))?.version;
          if (version) break;
        }
      }
      if (!version) {
        const plistPath = join(executable, '..', '..', '..', '..', 'Info.plist');
        if (existsSync(plistPath)) {
          const plistRaw = readFileSync(plistPath, 'utf8');
          const verMatch = plistRaw.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
          if (verMatch?.[1]) version = verMatch[1].trim();
        }
      }
    } catch {
      // Fall back to CLI --version if package.json / Info.plist is not adjacent
    }
  }
  if (!version) {
    const failed = versionFailureCache.get(executable);
    if (!failed || Date.now() - failed.at >= FAILURE_CACHE_MS) {
      void warmVersionAsync(executable, env);
    }
  }
  if (version) {
    versionCache.set(executable, version);
    versionFailureCache.delete(executable);
  }

  const hasCredentials = existsSync(credentialsPath) || Boolean(patchPath);
  const detail = `ACP 标准协议就绪 · ${hasCredentials ? '已配置凭据' : '默认环境'}`;
  return {
    id: 'dsh',
    name: 'DeepSeek Harness',
    label: 'DeepSeek Harness',
    protocol: 'acp',
    online: true,
    installed: true,
    authenticated: hasCredentials,
    version: version || 'acp',
    binary: executable,
    patchPath,
    reason: undefined,
    detail,
    checkedAt: Date.now(),
  };
}
