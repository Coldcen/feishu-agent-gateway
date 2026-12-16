#!/usr/bin/env node
/**
 * Build & Publish the Release Artifact to the `release` Branch on GitHub
 *
 * Packages `index.js`, `bin/`, `dist/`, `skills/`, `package.json` and the production `node_modules/`
 * into **one** `feishu-gateway.tar.gz` for every platform, writes `latest.json` (version, git commit,
 * sha256), and force-pushes them with `install.sh` / `install.ps1` to the `release` branch without
 * touching the working tree.
 *
 * **Why one package.** Everything in it is platform-independent JavaScript. The Claude and Codex
 * programs are not bundled: they are npm *optional* dependencies (exactly those 14 packages), which
 * `npm ci --omit=optional` leaves out. The gateway uses the machine's own `claude` / `codex`, and the
 * `/env` card installs a missing one. So a Linux CI runner builds the package every platform runs.
 *
 * Releases are published by GitHub Actions when a commit lands on `main` (see `.github/workflows/ci.yml`).
 *
 * Supports:
 * - `node scripts/release.mjs` (full build + push to `origin/release`)
 * - `node scripts/release.mjs --dry-run` / `--no-push` (builds artifacts locally without pushing)
 * - `node scripts/release.mjs --out-dir <dir>` (keep the artifacts in `<dir>`)
 * - `RELEASE_REMOTE_URL` (push here instead of `origin`; CI uses it to push with the action token)
 * - `node scripts/release.mjs --bump patch|minor|major` (increments `package.json` version before packing)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const RUNTIME_ITEMS = [
  'index.js',
  'bin',
  'dist',
  'skills',
  'package.json',
  'install.sh',
  'install.ps1',
];

const DEV_ONLY_MODULES = new Set(['typescript', '@types']);

/**
 * Install the production dependencies the package ships, from the lockfile, without the optional
 * Claude / Codex platform binaries. Lifecycle scripts are skipped: they would run on the build machine.
 */
function installRuntimeModules(dir) {
  mkdirSync(dir, { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  cpSync(join(ROOT, 'package-lock.json'), join(dir, 'package-lock.json'));
  console.log('[release] 正在安装生产依赖（不含 Claude / Codex 平台程序）...');
  execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['ci', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' },
  );
  return join(dir, 'node_modules');
}

/** Fail the build if a platform binary slipped into the package anyway. */
function assertNoPlatformBinaries(modulesDir) {
  const found = [];
  for (const [scope, prefix] of [
    ['@anthropic-ai', 'claude-agent-sdk-'],
    ['@openai', 'codex-'],
  ]) {
    const dir = join(modulesDir, scope);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) if (name.startsWith(prefix)) found.push(`${scope}/${name}`);
  }
  if (found.length) throw new Error(`[release] platform binaries must not be bundled: ${found.join(', ')}`);
}

function copyRuntimeModules(srcModules, dstModules) {
  if (!existsSync(srcModules)) return;
  cpSync(srcModules, dstModules, {
    recursive: true,
    filter: (srcPath) => {
      const rel = srcPath.slice(srcModules.length).replace(/^[/\\]+/, '');
      if (!rel) return true;
      const top = rel.split(/[/\\]/)[0];
      if (DEV_ONLY_MODULES.has(top)) return false;
      if (top === '.bin') return false;
      return true;
    },
  });
}

/** Hide credentials embedded in a remote URL before printing it. */
function redactUrl(url) {
  return String(url).replace(/\/\/[^/@\s]*@/g, '//***@');
}

/**
 * Release notes: the commit subject, or for a merge commit the subject of the merged branch tip,
 * since "Merge branch 'x'" tells the user nothing.
 */
function releaseNotes() {
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length - 1;
  if (parents > 1) {
    try {
      return git(['log', '-1', '--pretty=%s', 'HEAD^2']);
    } catch {}
  }
  return git(['log', '-1', '--pretty=%s']);
}

function shaOf(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function assertReleaseArtifact(releaseDir, name, expectedSha) {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/.test(name) ||
    name !== name.split('/').at(-1) ||
    name !== name.split('\\').at(-1)
  ) {
    throw new Error(`[release] unsafe artifact name: ${JSON.stringify(name)}`);
  }
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new Error(`[release] invalid SHA-256 for ${name}`);
  }
  const artifactPath = join(releaseDir, name);
  if (!existsSync(artifactPath) || !statSync(artifactPath).isFile()) {
    throw new Error(`[release] artifact is missing or not a file: ${artifactPath}`);
  }
  const actualSha = shaOf(artifactPath);
  if (actualSha !== expectedSha) {
    throw new Error(`[release] artifact digest changed before manifest write: ${name}`);
  }
}

function git(args, cwd = ROOT) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function bumpSemver(version, kind) {
  const parts = String(version || '0.1.0')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  if (kind === 'major') return `${parts[0] + 1}.0.0`;
  if (kind === 'minor') return `${parts[0]}.${parts[1] + 1}.0`;
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const noPush = args.has('--no-push') || args.has('--dry-run');
  const outDirIdx = argv.indexOf('--out-dir');
  const customOutDir = outDirIdx >= 0 ? resolve(argv[outDirIdx + 1]) : null;
  const bumpIdx = argv.indexOf('--bump');
  const bumpKind = bumpIdx >= 0 ? argv[bumpIdx + 1] : null;

  const pkgPath = join(ROOT, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (bumpKind && ['patch', 'minor', 'major'].includes(bumpKind)) {
    pkg.version = bumpSemver(pkg.version, bumpKind);
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    console.log(`[release] 版本号已递增至 v${pkg.version}`);
  }

  const version = String(pkg.version || '0.0.0');
  let commit = 'unknown';
  let notes = `Release v${version}`;
  try {
    commit = git(['rev-parse', '--short=7', 'HEAD']);
    notes = releaseNotes();
  } catch {}
  const buildId = `${version}+${commit}`;
  const publishedAt = new Date().toISOString();

  console.log('[release] 正在编译 TypeScript 源码 (npm run build)...');
  const tscBin = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (existsSync(tscBin)) {
    execFileSync(process.execPath, [tscBin, '-p', join(ROOT, 'tsconfig.json')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }

  console.log('[release] 正在运行发布前静态审计 (scripts/audit.mjs)...');
  execFileSync(process.execPath, [join(ROOT, 'scripts/audit.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  let workDir;
  try {
    workDir = mkdtempSync(join(tmpdir(), 'feishu-gateway-release-'));
  } catch {
    workDir = mkdtempSync(join(ROOT, '.tmp-release-'));
  }
  const releaseDir = customOutDir || join(workDir, 'release-branch');
  mkdirSync(releaseDir, { recursive: true });

  try {
    const releaseMeta = `${JSON.stringify(
      {
        version,
        commit,
        buildId,
        builtAt: publishedAt,
        publishedAt,
        notes,
      },
      null,
      2,
    )}\n`;

    const bundleDir = join(workDir, 'bundle');
    mkdirSync(bundleDir, { recursive: true });
    for (const item of RUNTIME_ITEMS) {
      const src = join(ROOT, item);
      if (!existsSync(src)) continue;
      cpSync(src, join(bundleDir, item), { recursive: true });
    }
    // Bridge for in-memory legacy v0.13.0 supervisors whose SNAPSHOT_COPY_ITEMS expects `src/`
    if (existsSync(join(bundleDir, 'dist')) && !existsSync(join(bundleDir, 'src'))) {
      cpSync(join(bundleDir, 'dist'), join(bundleDir, 'src'), { recursive: true });
    }
    const modules = installRuntimeModules(join(workDir, 'deps'));
    copyRuntimeModules(modules, join(bundleDir, 'node_modules'));
    assertNoPlatformBinaries(join(bundleDir, 'node_modules'));
    writeFileSync(join(bundleDir, '.release-meta.json'), releaseMeta, 'utf8');

    console.log(`[release] 正在打包 v${buildId}...`);
    const tarballName = 'feishu-gateway.tar.gz';
    const tarballPath = join(releaseDir, tarballName);
    execFileSync('tar', ['-czf', tarballPath, '-C', bundleDir, '.'], { stdio: 'inherit' });
    const sha256 = shaOf(tarballPath);
    assertReleaseArtifact(releaseDir, tarballName, sha256);
    const sizeMb = (statSync(tarballPath).size / (1024 * 1024)).toFixed(2);

    // One package for every platform, named at the top level. Updaters up to v0.13.0 read only
    // `tarball` / `sha256` and `targets`; with no `targets` they take this. `lite` is kept for the
    // updaters from !7 to !12, which prefer it: same file, so every updater lands on the same package.
    const latestManifest = {
      version,
      commit,
      buildId,
      publishedAt,
      sha256,
      tarball: tarballName,
      minNode: '22.0.0',
      lite: { tarball: tarballName, sha256 },
      notes,
    };

    writeFileSync(join(releaseDir, 'latest.json'), `${JSON.stringify(latestManifest, null, 2)}\n`, 'utf8');
    cpSync(join(ROOT, 'install.sh'), join(releaseDir, 'install.sh'));
    cpSync(join(ROOT, 'install.ps1'), join(releaseDir, 'install.ps1'));

    console.log(`[release] 产物已生成: ${tarballName} (${sizeMb} MB, sha256=${sha256.slice(0, 12)}...)`);

    if (noPush) {
      console.log(`[release] --no-push 模式已完成，产物目录: ${releaseDir}`);
      return;
    }

    let remoteUrl = process.env.RELEASE_REMOTE_URL || '';
    if (!remoteUrl) {
      try {
        remoteUrl = git(['remote', 'get-url', 'origin']);
      } catch {
        throw new Error('[release] 未检测到 git remote origin，也没有设置 RELEASE_REMOTE_URL');
      }
    }

    console.log(`[release] 正在推送发布产物至远端 release 分支 (${redactUrl(remoteUrl)})...`);
    git(['init', '-q'], releaseDir);
    git(['checkout', '-q', '-b', 'release'], releaseDir);
    git(
      ['add', 'install.sh', 'install.ps1', 'latest.json', tarballName],
      releaseDir,
    );
    git(
      [
        '-c',
        'user.name=Feishu Gateway Release Bot',
        '-c',
        'user.email=feishu-gateway-release@users.noreply.github.com',
        'commit',
        '-q',
        '-m',
        `release: v${buildId} - ${notes}`,
      ],
      releaseDir,
    );
    try {
      execFileSync('git', ['push', '-f', remoteUrl, 'HEAD:refs/heads/release'], {
        cwd: releaseDir,
        stdio: 'inherit',
      });
    } catch (error) {
      // The error message repeats the command line, which carries the token in CI
      throw new Error(`[release] git push failed: ${redactUrl(error?.message ?? error)}`);
    }
    console.log(`[release] 已发布 v${buildId} 至 origin/release 分支`);
  } finally {
    if (!customOutDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

await main();
