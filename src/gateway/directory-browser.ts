/**
 * Cross-platform local directory browser, permission inspector, project scanner,
 * subdirectory creator, and native OS folder picker dialog (`macOS` / `Windows` / `Linux`).
 *
 * Designed for Feishu dual-mode (`pc` wide + `mobile` compact) workspace & group-bind cards.
 *
 * @module src/gateway/directory-browser
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Maximum entries scanned in a single directory to avoid blocking on huge folders. */
const MAX_DIR_SCAN_ENTRIES = 200;

/** Maximum subdirectories returned for card dropdowns. */
const MAX_SUBDIRS_RETURNED = 60;

/** Noisy or system directories skipped during browsing and project discovery. */
const IGNORED_DIR_NAMES = new Set<any>([
  '.git',
  'node_modules',
  '.Trash',
  '$RECYCLE.BIN',
  'System Volume Information',
  '.DS_Store',
  '.Spotlight-V100',
  '.fseventsd',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
]);

/** Key project indicator files highlighted in the directory preview panel. */
const PROJECT_MARKER_FILES = new Set<any>([
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'Makefile',
  'CMakeLists.txt',
  'README.md',
  'readme.md',
  'AGENTS.md',
  'CLAUDE.md',
  'tsconfig.json',
  'Dockerfile',
  'docker-compose.yml',
  '.cursor',
]);

/** Illegal characters in a new single-level folder name across macOS, Windows, and Linux. */
const ILLEGAL_FOLDER_NAME_RE = /[/\\:*?"<>|\x00-\x1f]/;

/** Windows reserved device names. */
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Expand `~` or `~/...` to the current user's home directory and resolve to an absolute path.
 *
 * @param {string} [inputPath]
 * @returns {string}
 */
export function expandHomePath(inputPath) {
  const home = os.homedir();
  const raw = typeof inputPath === 'string' ? inputPath.trim() : '';
  if (!raw || raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.resolve(home, raw.slice(2));
  }
  return path.resolve(raw);
}

/**
 * Normalize a filesystem path for cross-platform comparison (`macOS` / `Windows` / `Linux`).
 * Resolves `~`, converts Windows backslashes to forward slashes, strips trailing slashes
 * (except for `/` or `C:/`), and lowercases Windows drive paths so `C:\Foo` and `c:/foo/` match.
 *
 * @param {unknown} rawPath
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function normalizeFsPath(rawPath, platform = process.platform) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const expanded =
    trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')
      ? path.resolve(os.homedir(), trimmed.slice(2))
      : trimmed;
  let normalized = expanded.replace(/\\/g, '/');
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  if (platform === 'win32' || /^[A-Za-z]:(\/|$)/.test(normalized)) {
    return normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Compare two filesystem paths for equality across `macOS`, `Windows`, and `Linux`.
 *
 * @param {unknown} left
 * @param {unknown} right
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
export function sameFsPath(left, right, platform = process.platform) {
  const a = normalizeFsPath(left, platform);
  const b = normalizeFsPath(right, platform);
  return Boolean(a && b && a === b);
}

/**
 * Check whether a resolved path is a dangerous OS/system root directory that must not be
 * bound directly as an Agent workspace (browsing its children is still allowed).
 *
 * @param {string} resolvedPath
 * @param {NodeJS.Platform} [platform]
 * @returns {{ blocked: boolean, reason?: string }}
 */
export function checkSystemRootSafety(resolvedPath, platform = process.platform) {
  if (typeof resolvedPath !== 'string' || !resolvedPath.trim()) {
    return { blocked: true, reason: '路径不能为空' };
  }
  const normalized = path.resolve(resolvedPath);

  if (platform === 'win32') {
    const clean = normalized.replace(/[/\\]+$/, '');
    if (/^[A-Za-z]:$/.test(clean)) {
      return { blocked: true, reason: '不能直接将磁盘根目录绑定为工作区，请选择其下的具体项目文件夹' };
    }
    const lower = clean.toLowerCase();
    const blockedWin: any[] = [
      'c:\\windows',
      'c:\\program files',
      'c:\\program files (x86)',
      'c:\\programdata',
      'c:\\system volume information',
    ];
    if (blockedWin.includes(lower)) {
      return { blocked: true, reason: '不能将 Windows 系统目录直接绑定为工作区' };
    }
    return { blocked: false };
  }

  const cleanPosix = normalized === '/' ? '/' : normalized.replace(/\/+$/, '');
  const blockedPosix = new Set<any>([
    '/',
    '/System',
    '/usr',
    '/bin',
    '/sbin',
    '/etc',
    '/private/etc',
    '/var',
    '/private/var',
    '/dev',
    '/proc',
    '/sys',
    '/Library',
    '/Applications',
  ]);
  if (blockedPosix.has(cleanPosix)) {
    return { blocked: true, reason: `不能将系统目录（${cleanPosix}）直接绑定为工作区，请选择具体的项目文件夹` };
  }
  return { blocked: false };
}

/**
 * Read the current Git branch name (or short HEAD SHA) if `dirPath` is a Git repository.
 *
 * @param {string} dirPath
 * @returns {{ isGitRepo: boolean, gitBranch?: string }}
 */
function readGitInfo(dirPath) {
  try {
    const dotGit = path.join(dirPath, '.git');
    const stat = fs.statSync(dotGit);
    let headFile = path.join(dotGit, 'HEAD');
    if (stat.isFile()) {
      const gitdirLine = fs.readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(gitdirLine);
      if (match) {
        const gitDir = path.resolve(dirPath, match[1].trim());
        headFile = path.join(gitDir, 'HEAD');
      }
    }
    const head = fs.readFileSync(headFile, 'utf8').trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (refMatch) {
      return { isGitRepo: true, gitBranch: refMatch[1].trim() };
    }
    return { isGitRepo: true, gitBranch: head.slice(0, 7) || 'HEAD' };
  } catch {
    return { isGitRepo: false };
  }
}

/**
 * Compute quick-jump root directories (`~`, `Desktop`, `Documents`, and common workspace parents).
 *
 * @param {string[]} [registeredPaths]
 * @returns {Array<{ label: string, path: string, icon: string }>}
 */
function buildQuickRoots(registeredPaths: any = []) {
  const home = os.homedir();
  const roots: any[] = [{ label: '主目录', path: home, icon: 'home_outlined' }];
  const seen = new Set<any>([path.resolve(home)]);

  // Add the most common parent folder of already-registered workspaces first!
  const parentCounts = new Map<any, any>();
  for (const reg of registeredPaths) {
    if (typeof reg !== 'string' || !reg.trim()) continue;
    const parent = path.dirname(path.resolve(reg));
    if (parent && parent !== '/' && parent !== home) {
      parentCounts.set(parent, (parentCounts.get(parent) ?? 0) + 1);
    }
  }
  const sortedParents = [...parentCounts.entries()].sort((a, b) => b[1] - a[1]);
  for (const [parent] of sortedParents.slice(0, 2)) {
    const resolved = path.resolve(parent);
    if (!seen.has(resolved) && fs.existsSync(resolved)) {
      seen.add(resolved);
      roots.push({
        label: path.basename(resolved) || resolved,
        path: resolved,
        icon: 'folder_outlined',
      });
    }
  }

  const candidates: any[] = [
    { label: 'Desktop', path: path.join(home, 'Desktop'), icon: 'pc_outlined' },
    { label: 'Projects', path: path.join(home, 'Projects'), icon: 'code_outlined' },
    { label: 'Documents', path: path.join(home, 'Documents'), icon: 'folder_outlined' },
  ];
  if (process.platform === 'win32') {
    for (const drive of ['C', 'D', 'E', 'F', 'G']) {
      candidates.push({ label: `${drive}:\\`, path: `${drive}:\\`, icon: 'folder_outlined' });
    }
  }
  for (const item of candidates) {
    const resolved = path.resolve(item.path);
    if (seen.has(resolved)) continue;
    try {
      if (fs.existsSync(resolved)) {
        seen.add(resolved);
        roots.push({ label: item.label, path: resolved, icon: item.icon });
      }
    } catch {
      // Ignore inaccessible candidate
    }
  }
  return roots.slice(0, 5);
}

/**
 * Inspect a local directory for the Feishu directory browser & preview card.
 * Never throws on `EPERM` / `EACCES` / `ENOENT`; returns structured status and human-friendly hints.
 *
 * @param {string} [targetPath]
 * @param {{ registeredPaths?: string[] }} [options]
 */
export function inspectDirectory(targetPath, { registeredPaths = [] }: any = {}) {
  const resolved = expandHomePath(targetPath);
  const name = path.basename(resolved) || resolved;
  const parsedPath = path.parse(resolved);
  const parentPath = resolved !== parsedPath.root ? path.dirname(resolved) : undefined;
  const safety = checkSystemRootSafety(resolved);
  const quickRoots = buildQuickRoots(registeredPaths);

  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    const code = /** @type {any} */ (err)?.code ?? 'ENOENT';
    if (code === 'EPERM' || code === 'EACCES') {
      return {
        path: resolved,
        name,
        parentPath,
        exists: true,
        accessible: false,
        readable: false,
        writable: false,
        canSelectAsWorkspace: false,
        errorCode: code,
        hint: '网关暂无该目录读取权限。请点击「电脑弹窗选目录」触发系统授权，或在系统设置中授予终端/Node 磁盘访问权限。',
        isGitRepo: false,
        gitBranch: undefined,
        subdirectories: [],
        files: [],
        keyFiles: [],
        totalSubdirs: 0,
        totalFiles: 0,
        quickRoots,
      };
    }
    return {
      path: resolved,
      name,
      parentPath,
      exists: false,
      accessible: false,
      readable: false,
      writable: false,
      canSelectAsWorkspace: false,
      errorCode: code,
      hint: `目录不存在：${resolved}`,
      isGitRepo: false,
      gitBranch: undefined,
      subdirectories: [],
      files: [],
      keyFiles: [],
      totalSubdirs: 0,
      totalFiles: 0,
      quickRoots,
    };
  }

  if (!stat.isDirectory()) {
    return {
      path: resolved,
      name,
      parentPath,
      exists: true,
      accessible: false,
      readable: false,
      writable: false,
      canSelectAsWorkspace: false,
      errorCode: 'ENOTDIR',
      hint: '该路径是文件而非文件夹，请选择一个目录。',
      isGitRepo: false,
      gitBranch: undefined,
      subdirectories: [],
      files: [],
      keyFiles: [],
      totalSubdirs: 0,
      totalFiles: 0,
      quickRoots,
    };
  }

  let readable = false;
  let writable = false;
  try {
    fs.accessSync(resolved, fs.constants.R_OK);
    readable = true;
  } catch {
    readable = false;
  }
  try {
    fs.accessSync(resolved, fs.constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }

  let dirents: any[] = [];
  try {
    dirents = fs.readdirSync(resolved, { withFileTypes: true });
  } catch (err) {
    const code = /** @type {any} */ (err)?.code ?? 'EPERM';
    return {
      path: resolved,
      name,
      parentPath,
      exists: true,
      accessible: false,
      readable: false,
      writable,
      canSelectAsWorkspace: false,
      errorCode: code,
      hint:
        code === 'EPERM' || code === 'EACCES'
          ? '系统隐私权限拦截了该目录读取（macOS TCC / 权限限制）。请使用「电脑弹窗选目录」或在系统设置中开启完全磁盘访问权限。'
          : `无法读取目录内容（${code}）`,
      isGitRepo: false,
      gitBranch: undefined,
      subdirectories: [],
      files: [],
      keyFiles: [],
      totalSubdirs: 0,
      totalFiles: 0,
      quickRoots,
    };
  }

  const gitInfo = readGitInfo(resolved);
  const subdirectories: any[] = [];
  const files: any[] = [];
  const keyFiles: any[] = [];
  let totalSubdirs = 0;
  let totalFiles = 0;

  const scanned = dirents.slice(0, MAX_DIR_SCAN_ENTRIES);
  for (const entry of scanned) {
    const entryName = entry.name;
    if (!entryName || entryName === '.DS_Store') continue;
    if (PROJECT_MARKER_FILES.has(entryName)) {
      keyFiles.push(entryName);
    }
    if (IGNORED_DIR_NAMES.has(entryName)) continue;

    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const targetStat = fs.statSync(path.join(resolved, entryName));
        isDir = targetStat.isDirectory();
        isFile = targetStat.isFile();
      } catch {
        // Broken symlink (ENOENT / ELOOP) — skip safely
        continue;
      }
    }

    if (isDir) {
      totalSubdirs += 1;
      const fullSubPath = path.join(resolved, entryName);
      let subIsGit = false;
      try {
        subIsGit = fs.existsSync(path.join(fullSubPath, '.git'));
      } catch {
        subIsGit = false;
      }
      subdirectories.push({
        name: entryName,
        path: fullSubPath,
        isGitRepo: subIsGit,
        hidden: entryName.startsWith('.'),
      });
    } else if (isFile) {
      totalFiles += 1;
      if (!entryName.startsWith('.') && files.length < 12) {
        files.push(entryName);
      }
    }
  }

  // Sort subdirectories: non-hidden Git repos first, then non-hidden folders, then hidden folders
  subdirectories.sort((a, b) => {
    if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  const canSelectAsWorkspace = readable && !safety.blocked;
  const alreadyRegistered = registeredPaths.some(
    (p) => typeof p === 'string' && p.trim() && sameFsPath(p, resolved),
  );

  return {
    path: resolved,
    name,
    parentPath,
    exists: true,
    accessible: true,
    readable,
    writable,
    canSelectAsWorkspace,
    alreadyRegistered,
    ...(safety.blocked ? { systemRootReason: safety.reason } : {}),
    errorCode: undefined,
    hint: safety.blocked ? safety.reason : undefined,
    isGitRepo: gitInfo.isGitRepo,
    gitBranch: gitInfo.gitBranch,
    subdirectories: subdirectories.slice(0, MAX_SUBDIRS_RETURNED),
    files: files.slice(0, 8),
    keyFiles: keyFiles.slice(0, 6),
    totalSubdirs,
    totalFiles,
    truncated: dirents.length > MAX_DIR_SCAN_ENTRIES,
    quickRoots,
  };
}

/**
 * Validate and create a new subdirectory inside `parentPath`, then return its `inspectDirectory` preview.
 *
 * @param {string} parentPath
 * @param {string} rawFolderName
 * @param {{ registeredPaths?: string[] }} [options]
 */
export function createSubdirectory(parentPath, rawFolderName, options: any = {}) {
  const cleanName = typeof rawFolderName === 'string' ? rawFolderName.trim() : '';
  if (!cleanName) {
    return { ok: false, error: '请输入新文件夹名称' };
  }
  if (cleanName.length > 80) {
    return { ok: false, error: '文件夹名称过长（最多 80 个字符）' };
  }
  if (cleanName === '.' || cleanName === '..' || cleanName.includes('..')) {
    return { ok: false, error: '文件夹名称不能包含 ".."' };
  }
  if (ILLEGAL_FOLDER_NAME_RE.test(cleanName)) {
    return { ok: false, error: '文件夹名称不能包含 / \\ : * ? " < > | 等特殊字符' };
  }
  if (WINDOWS_RESERVED_NAMES.test(cleanName)) {
    return { ok: false, error: `「${cleanName}」是系统保留名称，请换一个名称` };
  }

  const resolvedParent = expandHomePath(parentPath);
  const targetPath = path.join(resolvedParent, cleanName);
  if (path.dirname(targetPath) !== resolvedParent) {
    return { ok: false, error: '非法文件夹名称：只允许在当前目录下直接创建子文件夹' };
  }

  let alreadyExisted = false;
  try {
    if (fs.existsSync(targetPath)) {
      const stat = fs.statSync(targetPath);
      if (!stat.isDirectory()) {
        return { ok: false, error: `当前目录下已存在同名文件「${cleanName}」` };
      }
      alreadyExisted = true;
    } else {
      fs.mkdirSync(targetPath, { recursive: false });
      discoveredProjectsCache = null;
    }
  } catch (err) {
    const code = /** @type {any} */ (err)?.code ?? 'ERR';
    if (code === 'EPERM' || code === 'EACCES') {
      return { ok: false, error: `没有权限在「${resolvedParent}」下创建文件夹（${code}）` };
    }
    return { ok: false, error: `创建文件夹失败：${String(err?.message ?? err)}` };
  }

  const inspection = inspectDirectory(targetPath, options);
  return {
    ok: true,
    createdPath: targetPath,
    folderName: cleanName,
    alreadyExisted,
    inspection,
  };
}

let discoveredProjectsCache: { key: string; at: number; items: any[] } | null = null;
const DISCOVER_PROJECTS_CACHE_MS = 30_000;

/**
 * Scan sibling folders of registered workspaces and common project directories to offer
 * one-click project discovery in Feishu dropdowns.
 *
 * @param {{ registeredPaths?: string[], maxResults?: number }} [options]
 * @returns {Array<{ path: string, name: string, parentName: string, isGitRepo: boolean, gitBranch?: string, registered: boolean, mtimeMs: number }>}
 */
export function discoverLocalProjects({ registeredPaths = [], maxResults = 25 }: any = {}) {
  const home = os.homedir();
  const registeredSet = new Set<any>(
    registeredPaths
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => path.resolve(p)),
  );
  const cacheKey = `${home}::${maxResults}::${[...registeredSet].sort().join('|')}`;
  const now = Date.now();
  if (
    discoveredProjectsCache &&
    discoveredProjectsCache.key === cacheKey &&
    now - discoveredProjectsCache.at < DISCOVER_PROJECTS_CACHE_MS
  ) {
    return discoveredProjectsCache.items;
  }

  const candidateRoots = new Set<any>();
  for (const regPath of registeredSet) {
    const parent = path.dirname(regPath);
    if (parent && parent !== '/' && parent !== home) {
      candidateRoots.add(parent);
    }
  }

  const defaultProjectDirs: any[] = [
    path.join(home, 'Projects'),
    path.join(home, 'Workspace'),
    path.join(home, 'workspace'),
    path.join(home, 'Code'),
    path.join(home, 'repos'),
    path.join(home, 'dev'),
    path.join(home, 'Desktop'),
  ];
  for (const dir of defaultProjectDirs) {
    candidateRoots.add(path.resolve(dir));
  }

  const discovered = new Map<any, any>();

  for (const rootDir of candidateRoots) {
    let entries;
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parentName = path.basename(rootDir) || rootDir;
    for (const entry of entries.slice(0, 80)) {
      if (!entry.name || entry.name.startsWith('.') || IGNORED_DIR_NAMES.has(entry.name)) continue;
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(rootDir, entry.name);
      if (discovered.has(fullPath)) continue;

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      const git = readGitInfo(fullPath);
      let hasMarker = git.isGitRepo;
      if (!hasMarker) {
        try {
          const children = fs.readdirSync(fullPath).slice(0, 30);
          hasMarker = children.some((c) => PROJECT_MARKER_FILES.has(c));
        } catch {
          continue;
        }
      }
      if (!hasMarker && !registeredSet.has(fullPath)) continue;

      discovered.set(fullPath, {
        path: fullPath,
        name: entry.name,
        parentName,
        isGitRepo: git.isGitRepo,
        gitBranch: git.gitBranch,
        registered: registeredSet.has(fullPath),
        mtimeMs: stat.mtimeMs ?? 0,
      });
    }
  }

  const items = [...discovered.values()]
    .sort((a, b) => {
      if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
      return b.mtimeMs - a.mtimeMs;
    })
    .slice(0, maxResults);
  discoveredProjectsCache = { key: cacheKey, at: now, items };
  return items;
}

/** Single-flight lock so clicking the card button twice doesn't spawn multiple OS dialogs. */
let activeDialogInFlight = false;

/**
 * Whether a native OS folder dialog is currently open on the host desktop.
 */
export function isNativeFolderDialogOpen() {
  return activeDialogInFlight;
}

/**
 * Open a native OS folder selection dialog on the gateway host machine (`macOS` / `Windows` / `Linux`).
 * Supports creating a new folder directly inside the native OS dialog.
 *
 * @param {{ defaultPath?: string, prompt?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ status: 'selected' | 'cancelled' | 'busy' | 'unsupported' | 'error', path?: string, error?: string }>}
 */
export async function openNativeFolderDialog({
  defaultPath,
  prompt = '请选择工作区文件夹（可直接新建文件夹）',
  timeoutMs = 120_000,
}: any = {}) {
  if (activeDialogInFlight) {
    return {
      status: 'busy',
      error: '电脑端已有一个文件夹选择窗口正在等待操作，请先在电脑屏幕完成或取消选择。',
    };
  }

  const startDir = expandHomePath(defaultPath);
  const validStartDir = fs.existsSync(startDir) ? startDir : os.homedir();
  const safePrompt = String(prompt).replace(/["\\]/g, '');

  activeDialogInFlight = true;
  try {
    if (process.platform === 'darwin') {
      const escapedDir = validStartDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = [
        'tell application "System Events"',
        '  activate',
        `  set chosenFolder to choose folder with prompt "${safePrompt}" default location (POSIX file "${escapedDir}")`,
        '  return POSIX path of chosenFolder',
        'end tell',
      ].join('\n');

      return await new Promise<any>((resolve) => {
        execFile('osascript', ['-e', script], { timeout: timeoutMs }, (err, stdout, stderr) => {
          if (err) {
            const msg = `${err.message ?? ''} ${stderr ?? ''}`;
            if (/User canceled|-128/i.test(msg)) {
              resolve({ status: 'cancelled' });
              return;
            }
            resolve({ status: 'error', error: `打开 macOS 文件夹选择窗失败：${msg.trim().slice(0, 120)}` });
            return;
          }
          const picked = String(stdout ?? '').trim();
          if (!picked) {
            resolve({ status: 'cancelled' });
            return;
          }
          resolve({ status: 'selected', path: path.resolve(picked) });
        });
      });
    }

    if (process.platform === 'win32') {
      const escapedDir = validStartDir.replace(/'/g, "''");
      const escapedPrompt = safePrompt.replace(/'/g, "''");
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog;',
        `$dlg.Description = '${escapedPrompt}';`,
        `$dlg.SelectedPath = '${escapedDir}';`,
        '$dlg.ShowNewFolderButton = $true;',
        '$res = $dlg.ShowDialog();',
        'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine($dlg.SelectedPath) }',
      ].join(' ');

      return await new Promise<any>((resolve) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Sta', '-Command', psScript],
          { timeout: timeoutMs, windowsHide: true },
          (err, stdout, stderr) => {
            if (err) {
              resolve({
                status: 'error',
                error: `打开 Windows 文件夹选择窗失败：${String(stderr || err.message).trim().slice(0, 120)}`,
              });
              return;
            }
            const picked = String(stdout ?? '').trim();
            if (!picked) {
              resolve({ status: 'cancelled' });
              return;
            }
            resolve({ status: 'selected', path: path.resolve(picked) });
          },
        );
      });
    }

    if (process.platform === 'linux') {
      return await new Promise<any>((resolve) => {
        execFile(
          'zenity',
          ['--file-selection', '--directory', `--title=${safePrompt}`, `--filename=${validStartDir}/`],
          { timeout: timeoutMs },
          (err, stdout) => {
            if (!err) {
              const picked = String(stdout ?? '').trim();
              resolve(picked ? { status: 'selected', path: path.resolve(picked) } : { status: 'cancelled' });
              return;
            }
            // zenity exits 1 when the user cancels; only a missing or broken zenity falls through to kdialog.
            if ((err as any).code === 1) {
              resolve({ status: 'cancelled' });
              return;
            }
            execFile(
              'kdialog',
              ['--getexistingdirectory', validStartDir, '--title', safePrompt],
              { timeout: timeoutMs },
              (kErr, kStdout) => {
                if (kErr) {
                  if (kErr.code === 1) {
                    resolve({ status: 'cancelled' });
                    return;
                  }
                  resolve({
                    status: 'unsupported',
                    error: '当前 Linux 环境未安装 zenity 或 kdialog，请使用卡片内目录浏览器选择目录。',
                  });
                  return;
                }
                const picked = String(kStdout ?? '').trim();
                resolve(picked ? { status: 'selected', path: path.resolve(picked) } : { status: 'cancelled' });
              },
            );
          },
        );
      });
    }

    return {
      status: 'unsupported',
      error: `当前系统平台（${process.platform}）暂不支持系统弹窗，请使用卡片内目录浏览器。`,
    };
  } finally {
    activeDialogInFlight = false;
  }
}
