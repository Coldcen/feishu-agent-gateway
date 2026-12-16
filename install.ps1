# ==============================================================================
# Feishu Multi-Agent Gateway — Windows PowerShell Installer & Uninstaller
#
# Install (risk: this pipes a remote script to Invoke-Expression; review/download it first when possible):
#   irm https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.ps1 | iex
#
# Clean Uninstall:
#   feishu-gateway uninstall
#   $env:FEISHU_GATEWAY_UNINSTALL=1; irm https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.ps1 | iex
# ==============================================================================
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
}

$ReleaseBaseUrl = if ($env:FEISHU_GATEWAY_RELEASE_URL) { $env:FEISHU_GATEWAY_RELEASE_URL } else { "https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release" }
$GitMirrorBaseUrl = if ($env:GIT_MIRROR_BASE_URL) { $env:GIT_MIRROR_BASE_URL } else { "https://registry.npmmirror.com/-/binary/git-for-windows" }
$StateDir = if ($env:FEISHU_GATEWAY_STATE_DIR) { $env:FEISHU_GATEWAY_STATE_DIR } else { Join-Path $HOME ".feishu-channel" }
$AppDir = Join-Path $StateDir "app"
$BakDir = Join-Path $StateDir "app.bak"
$BinDir = Join-Path $StateDir "bin"
$LocalBinDir = Join-Path $HOME ".local\bin"
$TaskName = "FeishuMultiAgentGateway"
$StateMarkerName = ".feishu-gateway-state"
$StateMarkerContent = "feishu-gateway-state-v1"

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Info([string]$Message) { Write-Host "  - $Message" }
function Write-Ok([string]$Message)   { Write-Host "  [ok] $Message" -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host "  [warn] $Message" -ForegroundColor Yellow }
# `irm | iex` runs in the user's own console, where `exit` would close that window; throw instead.
function Write-Die([string]$Message)  { Write-Host "  [error] $Message" -ForegroundColor Red; throw $Message }

# Windows PowerShell 5.1 turns a native command's stderr into a terminating error under
# $ErrorActionPreference = "Stop", even when redirected to $null (e.g. schtasks /Delete on a
# missing task). Run such best-effort commands with Continue.
function Invoke-Native([scriptblock]$Block) {
  $Prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try { & $Block } catch {} finally { $ErrorActionPreference = $Prev }
}

$RunKeyPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
function Remove-GatewayAutostart {
  Invoke-Native { & schtasks.exe /Delete /F /TN $TaskName 2>$null | Out-Null }
  Remove-ItemProperty -Path $RunKeyPath -Name $TaskName -ErrorAction SilentlyContinue
}

function Add-UserPathDir([string]$Dir) {
  if (-not $Dir -or -not (Test-Path $Dir)) { return }
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $UserPath) { $UserPath = "" }
  $Parts = $UserPath -split ";" | Where-Object { $_ }
  $AlreadyInUser = $false
  foreach ($P in $Parts) {
    if ($P.TrimEnd("\") -ieq $Dir.TrimEnd("\")) { $AlreadyInUser = $true; break }
  }
  if (-not $AlreadyInUser) {
    $NewUserPath = if ($UserPath) { "$Dir;$UserPath" } else { $Dir }
    [Environment]::SetEnvironmentVariable("Path", $NewUserPath, "User")
  }
  $EnvParts = ($env:Path -split ";") | Where-Object { $_ }
  $AlreadyInEnv = $false
  foreach ($P in $EnvParts) {
    if ($P.TrimEnd("\") -ieq $Dir.TrimEnd("\")) { $AlreadyInEnv = $true; break }
  }
  if (-not $AlreadyInEnv) {
    $env:Path = "$Dir;$env:Path"
  }
}

function Get-SystemArch {
  $arch = $env:PROCESSOR_ARCHITEW6432
  if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
  if ($arch -eq "ARM64") { return "arm64" }
  return "x64"
}

function Get-TarExe {
  if ($env:PROCESSOR_ARCHITEW6432) {
    $SysnativeTar = Join-Path $env:SystemRoot "Sysnative\tar.exe"
    if (Test-Path $SysnativeTar) { return $SysnativeTar }
  }
  $SysTar = Join-Path $env:SystemRoot "System32\tar.exe"
  if (Test-Path $SysTar) { return $SysTar }
  return "tar"
}

function Test-PathTreeHasNoReparsePoint([string]$ResolvedHome, [string]$ResolvedState) {
  try {
    $Current = $ResolvedState
    while (-not $Current.Equals($ResolvedHome, [System.StringComparison]::OrdinalIgnoreCase)) {
      $Item = Get-Item -LiteralPath $Current -Force -ErrorAction Stop
      if (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
      $Parent = [System.IO.Path]::GetDirectoryName($Current)
      if (-not $Parent -or $Parent -eq $Current) { return $false }
      $Current = $Parent.TrimEnd("\", "/")
    }
    return $true
  } catch {
    return $false
  }
}

function Test-StateDirAllowsRecursiveDelete {
  if (-not (Test-Path -LiteralPath $StateDir -PathType Container)) { return $false }
  try {
    $ResolvedState = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $StateDir -ErrorAction Stop).ProviderPath).TrimEnd("\", "/")
    $ResolvedHome = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $HOME -ErrorAction Stop).ProviderPath).TrimEnd("\", "/")
    $HomePrefix = $ResolvedHome + [System.IO.Path]::DirectorySeparatorChar
    if (-not $ResolvedState.StartsWith($HomePrefix, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
    if (-not (Test-PathTreeHasNoReparsePoint $ResolvedHome $ResolvedState)) { return $false }
    $DefaultState = (Join-Path $ResolvedHome ".feishu-channel").TrimEnd("\", "/")
    if ($ResolvedState.Equals($DefaultState, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    $MarkerPath = Join-Path $ResolvedState $StateMarkerName
    if (-not (Test-Path -LiteralPath $MarkerPath -PathType Leaf)) { return $false }
    $MarkerItem = Get-Item -LiteralPath $MarkerPath -Force
    if (($MarkerItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
    return ((Get-Content -LiteralPath $MarkerPath -Raw -Encoding UTF8).Trim() -ceq $StateMarkerContent)
  } catch {
    return $false
  }
}

function Test-StateDirAllowsInstall {
  if (-not (Test-Path -LiteralPath $StateDir -PathType Container)) { return $false }
  try {
    $ResolvedState = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $StateDir -ErrorAction Stop).ProviderPath).TrimEnd("\", "/")
    $ResolvedHome = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $HOME -ErrorAction Stop).ProviderPath).TrimEnd("\", "/")
    $HomePrefix = $ResolvedHome + [System.IO.Path]::DirectorySeparatorChar
    if (-not $ResolvedState.StartsWith($HomePrefix, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
    if (-not (Test-PathTreeHasNoReparsePoint $ResolvedHome $ResolvedState)) { return $false }
    $DefaultState = (Join-Path $ResolvedHome ".feishu-channel").TrimEnd("\", "/")
    if ($ResolvedState.Equals($DefaultState, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    if (Test-StateDirAllowsRecursiveDelete) { return $true }
    $LegacyGateway = Join-Path $ResolvedState "app\bin\gateway.js"
    $LegacyState = (Test-Path -LiteralPath (Join-Path $ResolvedState "gateway-config.json") -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $ResolvedState "state.json") -PathType Leaf)
    if ((Test-Path -LiteralPath $LegacyGateway -PathType Leaf) -and $LegacyState) { return $true }
    return (-not [bool](Get-ChildItem -LiteralPath $ResolvedState -Force -ErrorAction Stop | Select-Object -First 1))
  } catch {
    return $false
  }
}

function Write-StateMarker {
  $MarkerPath = Join-Path $StateDir $StateMarkerName
  $MarkerTmp = Join-Path $StateDir ("$StateMarkerName.tmp." + [System.Diagnostics.Process]::GetCurrentProcess().Id)
  [System.IO.File]::WriteAllText($MarkerTmp, "$StateMarkerContent`n", (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -Force -LiteralPath $MarkerTmp -Destination $MarkerPath
}

function Test-TarArchive([string]$NodePath, [string]$TarExe, [string]$ArchivePath, [string]$WorkDir) {
  $ValidatorPath = Join-Path $WorkDir "validate-tar.cjs"
  $Validator = @'
const fs = require('node:fs');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const packedSize = fs.statSync(process.argv[2]).size;
if (packedSize > 256 * 1024 * 1024) throw new Error('compressed archive is too large');
const data = zlib.gunzipSync(fs.readFileSync(process.argv[2]), { maxOutputLength: 768 * 1024 * 1024 });
let offset = 0, pendingLongName = null, pendingPax = null, globalPax = {};
const text = (buf) => { const zero = buf.indexOf(0); return buf.subarray(0, zero < 0 ? buf.length : zero).toString('utf8').trim(); };
function tarSize(buf) {
  if (buf[0] & 0x80) {
    let value = BigInt(buf[0] & 0x7f);
    for (let i = 1; i < buf.length; i += 1) value = (value << 8n) | BigInt(buf[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('tar member is too large');
    return Number(value);
  }
  const raw = text(buf).trim();
  if (!/^[0-7]*$/.test(raw)) throw new Error('invalid tar member size');
  return raw ? Number.parseInt(raw, 8) : 0;
}
function parsePax(buf) {
  const values = {}; let at = 0;
  while (at < buf.length) {
    const space = buf.indexOf(0x20, at);
    if (space < 0) throw new Error('invalid pax header');
    const length = Number.parseInt(buf.subarray(at, space).toString('ascii'), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || at + length > buf.length) throw new Error('invalid pax record');
    const record = buf.subarray(space + 1, at + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) values[record.slice(0, eq)] = record.slice(eq + 1);
    at += length;
  }
  return values;
}
function validatePax(values) {
  for (const key of Object.keys(values)) {
    const normalized = key.toLowerCase();
    if (normalized === 'size' || normalized.includes('sparse') || normalized.endsWith('.realsize')) throw new Error(`unsupported pax field: ${key}`);
  }
}
function validateHeaderChecksum(header) {
  const raw = text(header.subarray(148, 156));
  if (!/^[0-7]+$/.test(raw)) throw new Error('invalid tar header checksum');
  let sum = 0;
  for (let i = 0; i < header.length; i += 1) sum += i >= 148 && i < 156 ? 0x20 : header[i];
  if (sum !== Number.parseInt(raw, 8)) throw new Error('tar header checksum mismatch');
}
function safeName(name) {
  if (!name || /[\\\x00-\x1f\x7f]/.test(name)) throw new Error(`unsafe tar member name: ${JSON.stringify(name)}`);
  if (name.startsWith('/') || name.startsWith('//') || /^[A-Za-z]:/.test(name)) throw new Error(`absolute tar member path: ${JSON.stringify(name)}`);
  if (name.split('/').some((part) => part === '..')) throw new Error(`escaping tar member path: ${JSON.stringify(name)}`);
}
while (offset + 512 <= data.length) {
  const header = data.subarray(offset, offset + 512);
  if (header.every((byte) => byte === 0)) break;
  validateHeaderChecksum(header);
  const name = text(header.subarray(0, 100));
  const prefix = text(header.subarray(345, 500));
  const headerName = prefix ? `${prefix}/${name}` : name;
  const size = tarSize(header.subarray(124, 136));
  const type = String.fromCharCode(header[156] || 0);
  const bodyStart = offset + 512, bodyEnd = bodyStart + size;
  if (bodyEnd > data.length) throw new Error('truncated tar member');
  safeName(headerName);
  if (type === 'x') {
    pendingPax = parsePax(data.subarray(bodyStart, bodyEnd));
    validatePax(pendingPax);
    if (pendingPax.path) safeName(pendingPax.path);
    if (pendingPax.linkpath) throw new Error('tar links are not allowed');
  } else if (type === 'g') {
    const nextGlobalPax = parsePax(data.subarray(bodyStart, bodyEnd));
    validatePax(nextGlobalPax);
    globalPax = { ...globalPax, ...nextGlobalPax };
    if (globalPax.path) safeName(globalPax.path);
    if (globalPax.linkpath) throw new Error('tar links are not allowed');
  } else if (type === 'L') {
    pendingLongName = text(data.subarray(bodyStart, bodyEnd)); safeName(pendingLongName);
  } else {
    const effectiveName = pendingPax?.path || pendingLongName || headerName;
    safeName(effectiveName);
    if (type === '1' || type === '2' || type === 'K') throw new Error(`tar links are not allowed: ${JSON.stringify(effectiveName)}`);
    if (!['', '\0', '0', '5', '7'].includes(type)) throw new Error(`unsupported tar member type ${JSON.stringify(type)}`);
    pendingLongName = null; pendingPax = null;
  }
  offset = bodyStart + Math.ceil(size / 512) * 512;
}
if (offset === 0) throw new Error('empty tar archive');
const listed = execFileSync(process.argv[3], ['-tzf', process.argv[2]], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
for (const listedName of listed.split(/\r?\n/)) { if (listedName) safeName(listedName); }
'@
  [System.IO.File]::WriteAllText($ValidatorPath, $Validator, (New-Object System.Text.UTF8Encoding($false)))
  & $NodePath $ValidatorPath $ArchivePath $TarExe
  if ($LASTEXITCODE -ne 0) { throw "安装包包含不安全路径、链接或不支持的成员。" }
}

function Stop-GatewayProcesses {
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.Name -match "^(node|wscript)\.exe$") -and $_.CommandLine -and (
      ($_.CommandLine -match "feishu-channel|run-hidden\.vbs|dsh-plugin-feishu.*gateway\.js") -or
      $_.CommandLine.ToLowerInvariant().Contains($StateDir.ToLowerInvariant())
    )
  } | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
}

function Register-GitRoot([string]$GitExe) {
  if (-not $GitExe -or -not (Test-Path $GitExe)) { return }
  $ParentDir = Split-Path -Parent $GitExe
  $GitRoot = if ((Split-Path -Leaf $ParentDir) -ieq "cmd" -or (Split-Path -Leaf $ParentDir) -ieq "bin") {
    Split-Path -Parent $ParentDir
  } else {
    $ParentDir
  }
  $CmdDir = Join-Path $GitRoot "cmd"
  $BinDirPath = Join-Path $GitRoot "bin"
  $UsrBinDir = Join-Path $GitRoot "usr\bin"
  if (Test-Path $CmdDir) { Add-UserPathDir $CmdDir }
  if (Test-Path $BinDirPath) { Add-UserPathDir $BinDirPath }
  if (Test-Path $UsrBinDir) { Add-UserPathDir $UsrBinDir }
  $BashExe = if (Test-Path (Join-Path $BinDirPath "bash.exe")) {
    Join-Path $BinDirPath "bash.exe"
  } elseif (Test-Path (Join-Path $UsrBinDir "bash.exe")) {
    Join-Path $UsrBinDir "bash.exe"
  } else {
    $null
  }
  if ($BashExe) {
    $env:CLAUDE_CODE_GIT_BASH_PATH = $BashExe
    try { [Environment]::SetEnvironmentVariable("CLAUDE_CODE_GIT_BASH_PATH", $BashExe, "User") } catch {}
  }
}

function Find-GitCli {
  $ProgFilesX86 = ${env:ProgramFiles(x86)}
  $Candidates = @(
    (Join-Path $env:ProgramFiles "Git\cmd\git.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\Git\cmd\git.exe"),
    $(if ($ProgFilesX86) { Join-Path $ProgFilesX86 "Git\cmd\git.exe" }),
    (Join-Path $HOME "scoop\apps\git\current\cmd\git.exe"),
    (Get-Command git.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)
  )
  foreach ($Candidate in $Candidates) {
    if ($Candidate -and (Test-Path $Candidate)) {
      Register-GitRoot $Candidate
      return $Candidate
    }
  }
  return $null
}

function Ensure-GitCli([string]$WorkTmpDir) {
  $GitBin = Find-GitCli
  if ($GitBin) {
    $Ver = try { (& $GitBin --version 2>$null | Select-Object -First 1) } catch { "ready" }
    Write-Ok "Git for Windows 已就绪: $GitBin ($Ver)"
    return
  }

  Write-Info "未检测到 Git for Windows (含 Git Bash)，正在自动安装..."

  # 1. 优先尝试 winget 静默安装
  $WingetCmd = Get-Command winget -ErrorAction SilentlyContinue
  if ($WingetCmd) {
    try {
      Write-Info "正在通过 winget 安装 Git.Git..."
      & winget install --id Git.Git -e --source winget --accept-package-agreements --accept-source-agreements --silent 2>$null
      $GitBin = Find-GitCli
      if ($GitBin) {
        $Ver = try { (& $GitBin --version 2>$null | Select-Object -First 1) } catch { "ready" }
        Write-Ok "Git for Windows (winget) 安装成功: $GitBin ($Ver)"
        return
      }
    } catch {}
  }

  # 2. 通过国内高速镜像下载 Git for Windows 官方安装包 / PortableGit 自动部署
  try {
    $Arch = Get-SystemArch
    $FileArchPattern = if ($Arch -eq "arm64") { "arm64" } else { "64-bit" }
    $DirsResp = Invoke-WebRequest -UseBasicParsing -Uri "${GitMirrorBaseUrl}/" -TimeoutSec 15
    $Dirs = $DirsResp.Content | ConvertFrom-Json
    $StableDirs = $Dirs | Where-Object { $_.type -eq "dir" -and $_.name -match "^v\d+\.\d+\.\d+\.windows\.\d+/$" } | Sort-Object date
    $LatestDir = $StableDirs | Select-Object -Last 1
    if ($LatestDir) {
      $VerUrl = "${GitMirrorBaseUrl}/$($LatestDir.name)"
      $FilesResp = Invoke-WebRequest -UseBasicParsing -Uri $VerUrl -TimeoutSec 15
      $Files = $FilesResp.Content | ConvertFrom-Json

      # 优先尝试当前用户静默安装包 (/CURRENTUSER 无需管理员权限弹窗)
      $SetupAsset = $Files | Where-Object { $_.name -match "^Git-.*-${FileArchPattern}\.exe$" } | Select-Object -First 1
      if ($SetupAsset -and $SetupAsset.url) {
        $GitSetupPath = Join-Path $WorkTmpDir $SetupAsset.name
        Write-Info "正在下载 $($SetupAsset.name)..."
        Invoke-WebRequest -UseBasicParsing -Uri $SetupAsset.url -OutFile $GitSetupPath
        Start-Process -FilePath $GitSetupPath -ArgumentList @("/CURRENTUSER", "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/NOCANCEL", "/SP-") -Wait -NoNewWindow
        $GitBin = Find-GitCli
        if ($GitBin) {
          $Ver = try { (& $GitBin --version 2>$null | Select-Object -First 1) } catch { "ready" }
          Write-Ok "Git for Windows 自动安装成功: $GitBin ($Ver)"
          return
        }
      }

      # 兜底方案：自解压 PortableGit 到 %LOCALAPPDATA%\Programs\Git（零权限依赖，含完整 Git Bash）
      $PortableAsset = $Files | Where-Object { $_.name -match "^PortableGit-.*-${FileArchPattern}\.7z\.exe$" } | Select-Object -First 1
      if ($PortableAsset -and $PortableAsset.url) {
        $PortablePath = Join-Path $WorkTmpDir $PortableAsset.name
        $TargetGitDir = Join-Path $env:LOCALAPPDATA "Programs\Git"
        Write-Info "正在下载并解压 $($PortableAsset.name) 至 $TargetGitDir..."
        Invoke-WebRequest -UseBasicParsing -Uri $PortableAsset.url -OutFile $PortablePath
        New-Item -ItemType Directory -Force -Path $TargetGitDir | Out-Null
        Start-Process -FilePath $PortablePath -ArgumentList @("-o`"$TargetGitDir`"", "-y") -Wait -NoNewWindow
        $GitBin = Find-GitCli
        if ($GitBin) {
          $Ver = try { (& $GitBin --version 2>$null | Select-Object -First 1) } catch { "ready" }
          Write-Ok "Git for Windows (PortableGit) 部署成功: $GitBin ($Ver)"
          return
        }
      }
    }
  } catch {
    Write-Warn "Git for Windows 自动安装异常: $($_.Exception.Message)"
  }
  Write-Warn "请稍后手动安装 Git for Windows (含 Git Bash): https://git-scm.com/download/win"
}

# Node 22 for machines without one: the official zip into $StateDir\node, no admin rights.
# nodejs.org first, npmmirror as fallback; both verified against that source's SHASUMS256.txt.
function Install-PrivateNode([string]$WorkTmpDir) {
  $Arch = Get-SystemArch
  $Dest = Join-Path $StateDir "node"
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  foreach ($Dist in @("https://nodejs.org/dist/latest-v22.x", "https://cdn.npmmirror.com/binaries/node/latest-v22.x")) {
    try {
      $SumsPath = Join-Path $WorkTmpDir "SHASUMS256.txt"
      Invoke-WebRequest -UseBasicParsing -Uri "$Dist/SHASUMS256.txt" -OutFile $SumsPath -TimeoutSec 30
      $Line = Get-Content $SumsPath | Where-Object { $_ -match "  (node-v22\.\d+\.\d+-win-$Arch\.zip)$" } | Select-Object -First 1
      if (-not $Line) { continue }
      $Expected, $Name = ($Line -split '\s+', 2)
      $ZipPath = Join-Path $WorkTmpDir $Name
      Write-Info "正在下载 $Name ($Dist)..."
      Invoke-WebRequest -UseBasicParsing -Uri "$Dist/$Name" -OutFile $ZipPath -TimeoutSec 600
      $Actual = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($Actual -cne $Expected.ToLowerInvariant()) {
        Write-Warn "Node.js 安装包 SHA-256 校验不匹配，换下一个下载源"
        continue
      }
      $Extract = Join-Path $WorkTmpDir "node-extract"
      Remove-Item -Recurse -Force $Extract -ErrorAction SilentlyContinue
      Expand-Archive -LiteralPath $ZipPath -DestinationPath $Extract -Force
      $Inner = Join-Path $Extract ([System.IO.Path]::GetFileNameWithoutExtension($Name))
      Remove-Item -Recurse -Force $Dest -ErrorAction SilentlyContinue
      Move-Item -LiteralPath $Inner -Destination $Dest
      Write-Ok "Node.js 已安装到 $Dest"
      return $true
    } catch {
      Write-Warn "从 $Dist 安装 Node.js 失败: $($_.Exception.Message)"
    }
  }
  return $false
}

function Find-NodeExe {
  $CursorNode = $null
  $CursorVersionsDir = Join-Path $env:LOCALAPPDATA "cursor-agent\versions"
  if (Test-Path $CursorVersionsDir) {
    $LatestVer = Get-ChildItem -Path $CursorVersionsDir -Directory -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($LatestVer) {
      $CandidateNode = Join-Path $LatestVer.FullName "node.exe"
      if (Test-Path $CandidateNode) { $CursorNode = $CandidateNode }
    }
  }

  $Candidates = @(
    (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
    (Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
    (Join-Path $StateDir "node\node.exe"),
    (Join-Path $env:ProgramFiles "nodejs\node.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\deepseek-harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"),
    (Join-Path $env:ProgramFiles "DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\DeepSeek Harness\resources\runtime\node\node.exe"),
    (Join-Path $env:ProgramFiles "DeepSeek Harness\resources\runtime\node\node.exe"),
    $CursorNode
  )
  foreach ($Candidate in $Candidates) {
    if ($Candidate -and (Test-Path $Candidate)) {
      try {
        $Major = [int](& $Candidate -p "process.versions.node.split('.')[0]" 2>$null)
        if ($Major -ge 22) { return $Candidate }
      } catch {}
    }
  }
  return $null
}

$IsUninstall = ($env:FEISHU_GATEWAY_UNINSTALL -eq "1") -or ($args -match "^(-{0,2}uninstall|-{0,2}remove|-{0,2}purge)$")
$KeepData = [bool]($args -match "^-{0,2}keep-data$")

if ($IsUninstall) {
  Write-Host ""
  Write-Host "Feishu Multi-Agent Gateway Uninstaller" -ForegroundColor White
  Write-Host ""

  if ((Test-Path -LiteralPath $StateDir) -and -not (Test-StateDirAllowsRecursiveDelete)) {
    Write-Die "拒绝递归删除状态目录：目录必须位于 HOME 内，且自定义目录必须包含有效的 $StateMarkerName marker。"
  }

  Write-Step "停止并移除后台自启任务与进程"
  Remove-GatewayAutostart
  Stop-GatewayProcesses
  Write-Ok "后台守护任务与进程已全部停止"

  Write-Step "清理用户 PATH 环境变量与临时缓存"
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($UserPath) {
    $CleanedParts = $UserPath -split ";" | Where-Object { $_ -and ($_.TrimEnd("\") -ieq $BinDir.TrimEnd("\")) -eq $false }
    [Environment]::SetEnvironmentVariable("Path", ($CleanedParts -join ";"), "User")
  }
  $LkgDir = Join-Path ([System.IO.Path]::GetTempPath()) "feishu-gateway-lkg"
  if (Test-Path $LkgDir) { Remove-Item -Recurse -Force $LkgDir -ErrorAction SilentlyContinue }
  Write-Ok "已清理 PATH 与临时快照"

  if ($KeepData) {
    if (Test-Path -LiteralPath $StateDir) {
      if (-not (Test-StateDirAllowsRecursiveDelete)) { Write-Die "状态目录未通过安全边界检查，拒绝递归删除应用目录。" }
      if (Test-Path -LiteralPath $AppDir) { Remove-Item -LiteralPath $AppDir -Recurse -Force -ErrorAction Stop }
      if (Test-Path -LiteralPath $BakDir) { Remove-Item -LiteralPath $BakDir -Recurse -Force -ErrorAction Stop }
      if (Test-Path -LiteralPath $BinDir) { Remove-Item -LiteralPath $BinDir -Recurse -Force -ErrorAction Stop }
    }
    Write-Info "已保留配置与会话数据目录: $StateDir"
  } else {
    Write-Step "彻底删除安装与本地状态目录"
    if (Test-Path -LiteralPath $StateDir) {
      if (-not (Test-StateDirAllowsRecursiveDelete)) { Write-Die "状态目录未通过安全边界检查，拒绝递归删除。" }
      Remove-Item -LiteralPath $StateDir -Recurse -Force -ErrorAction Stop
      Write-Ok "已彻底删除目录: $StateDir"
    }
  }

  Write-Host ""
  Write-Host "卸载完成！所有服务、CLI 命令与本地残留均已清理干净。" -ForegroundColor Green
  Write-Host ""
  return
}

Write-Host ""
Write-Host "Feishu Multi-Agent Gateway Installer" -ForegroundColor White
Write-Host ""

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("feishu-gateway-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

try {
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  if (-not (Test-StateDirAllowsInstall)) {
    throw "拒绝使用现有自定义状态目录：目录必须位于 HOME 内，且必须为空或包含有效的 $StateMarkerName marker。"
  }
  Write-StateMarker

  # Engines (Claude / Codex / Cursor / Kiro / DSH) are not installed here: the gateway uses the ones
  # on this machine, and its engine card offers to install the rest. lark-cli is installed by setup.
  Write-Step "检测并补装基础环境 (Git)"
  Ensure-GitCli $TmpDir

  Write-Step "检查 Node.js 运行环境"
  $NodePath = Find-NodeExe
  if (-not $NodePath) {
    Write-Info "未检测到 Node.js (>= 22)，正在安装到 $StateDir\node ..."
    [void](Install-PrivateNode $TmpDir)
    $NodePath = Find-NodeExe
  }
  if (-not $NodePath) {
    Write-Die "未能安装 Node.js 22，请手动安装 Node.js 22 或更高版本后重试。"
  }
  Write-Ok "Node.js: $NodePath ($(& $NodePath -v))"

  Write-Step "获取版本信息与安装包"
  $Stamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $LatestPath = Join-Path $TmpDir "latest.json"
  Invoke-WebRequest -UseBasicParsing -Uri "${ReleaseBaseUrl}/latest.json?t=${Stamp}" -OutFile $LatestPath
  $Latest = Get-Content $LatestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $MinNode = if ($Latest.minNode) { [string]$Latest.minNode } else { "22.0.0" }
  $NeedMajor = [int]($MinNode.Split(".")[0])
  $HaveMajor = [int](& $NodePath -p "process.versions.node.split('.')[0]")
  if ($HaveMajor -lt $NeedMajor) {
    Write-Die "当前 Node.js $(& $NodePath -v) 低于发布要求 $MinNode，已停止安装，不会覆盖现有网关。"
  }

  $SystemArch = Get-SystemArch
  $MatchingTarget = $null
  if ($Latest.targets) {
    foreach ($Target in @($Latest.targets)) {
      if ($Target.os -eq "win32" -and $Target.cpu -eq $SystemArch) {
        $MatchingTarget = $Target
        break
      }
    }
  }
  if ($MatchingTarget) {
    $TarballName = [string]$MatchingTarget.tarball
    $ExpectedSha = [string]$MatchingTarget.sha256
  } else {
    # One package for every platform; `targets` only on manifests published before that
    $TarballName = [string]$Latest.tarball
    $ExpectedSha = [string]$Latest.sha256
  }
  $Version = if ($Latest.buildId) { [string]$Latest.buildId } else { [string]$Latest.version }
  if ($Version -notmatch '^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$') {
    throw "latest.json version 格式不安全"
  }
  if ($TarballName -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$' -or [System.IO.Path]::GetFileName($TarballName) -cne $TarballName) {
    throw "latest.json tarball 必须是保守的 .tar.gz basename"
  }
  if ($ExpectedSha -notmatch '^[A-Fa-f0-9]{64}$') {
    if ($MatchingTarget) { throw "匹配 win32/$SystemArch target 缺少有效 SHA-256" }
    throw "latest.json 缺少有效 SHA-256"
  }
  $ExpectedHash = $ExpectedSha.ToLowerInvariant()
  $TarballPath = Join-Path $TmpDir $TarballName

  Write-Info "目标版本: v$Version"
  Invoke-WebRequest -UseBasicParsing -Uri "${ReleaseBaseUrl}/${TarballName}?t=${Stamp}" -OutFile $TarballPath

  $ActualHash = (Get-FileHash -LiteralPath $TarballPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualHash -cne $ExpectedHash) {
    throw "SHA-256 校验不匹配 (期望: $($ExpectedHash.Substring(0, 12))..., 实际: $($ActualHash.Substring(0, 12))...)"
  }
  Write-Ok "SHA-256 校验通过 ($($ActualHash.Substring(0, 12)))"

  Write-Step "部署运行时文件 ($AppDir)"
  $ExtractDir = Join-Path $TmpDir "extracted"
  New-Item -ItemType Directory -Force -Path $ExtractDir | Out-Null
  $TarExe = Get-TarExe
  Test-TarArchive $NodePath $TarExe $TarballPath $TmpDir
  & $TarExe -xzf $TarballPath -C $ExtractDir
  if ($LASTEXITCODE -ne 0) {
    throw "解压安装包失败 (tar exit code: $LASTEXITCODE)"
  }
  foreach ($RequiredRelativePath in @("bin\gateway.js", "package.json")) {
    $RequiredPath = Join-Path $ExtractDir $RequiredRelativePath
    if (-not (Test-Path -LiteralPath $RequiredPath -PathType Leaf)) {
      throw "安装包缺少必需的普通文件: $RequiredRelativePath"
    }
    $RequiredItem = Get-Item -LiteralPath $RequiredPath -Force
    if (($RequiredItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "安装包必需文件不能是链接: $RequiredRelativePath"
    }
  }
  Copy-Item -Force -LiteralPath $LatestPath -Destination (Join-Path $ExtractDir ".release-meta.json")

  New-Item -ItemType Directory -Force -Path $StateDir, $BinDir | Out-Null
  $WrapperPath = Join-Path $BinDir "feishu-gateway.cmd"
  $WrapperBackup = Join-Path $TmpDir "feishu-gateway.cmd.bak"
  $HadWrapper = Test-Path -LiteralPath $WrapperPath
  if ($HadWrapper) { Copy-Item -Force -LiteralPath $WrapperPath -Destination $WrapperBackup }
  $ConfigPath = Join-Path $StateDir "gateway-config.json"
  $ConfigBackup = Join-Path $TmpDir "gateway-config.json.bak"
  $HadConfig = Test-Path -LiteralPath $ConfigPath -PathType Leaf
  if ($HadConfig) { Copy-Item -Force -LiteralPath $ConfigPath -Destination $ConfigBackup }
  $HadOldApp = Test-Path -LiteralPath $AppDir -PathType Container
  $VbsPath = Join-Path $BinDir "run-hidden.vbs"
  $VbsBackup = Join-Path $TmpDir "run-hidden.vbs.bak"
  $HadVbs = Test-Path -LiteralPath $VbsPath -PathType Leaf
  if ($HadVbs) { Copy-Item -Force -LiteralPath $VbsPath -Destination $VbsBackup }
  $TaskBackup = Join-Path $TmpDir "gateway-task.xml"
  $HadScheduledTask = $false
  try {
    $global:LASTEXITCODE = 1
    $TaskXml = Invoke-Native { & schtasks.exe /Query /TN $TaskName /XML 2>$null | Out-String }
    $HadScheduledTask = $LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($TaskXml)
    if ($HadScheduledTask) {
      [System.IO.File]::WriteAllText($TaskBackup, $TaskXml, [System.Text.Encoding]::Unicode)
    }
  } catch {}

  function Restore-PreviousInstall {
    $RestoreError = $null
    Stop-GatewayProcesses
    if (Test-Path -LiteralPath $AppDir) { Remove-Item -LiteralPath $AppDir -Recurse -Force -ErrorAction SilentlyContinue }
    if ($HadOldApp -and (Test-Path -LiteralPath $BakDir -PathType Container)) {
      try { Move-Item -LiteralPath $BakDir -Destination $AppDir -ErrorAction Stop } catch { $RestoreError = $_.Exception.Message }
    }
    if ($HadConfig) {
      try {
        Copy-Item -Force -LiteralPath $ConfigBackup -Destination $ConfigPath -ErrorAction Stop
      } catch {
        Copy-Item -Force -LiteralPath $ConfigBackup -Destination (Join-Path $StateDir "gateway-config.json.restore") -ErrorAction SilentlyContinue
        Write-Warn "旧网关配置恢复失败，可检查状态目录中的 gateway-config.json.restore。"
      }
    } elseif (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
      Remove-Item -LiteralPath $ConfigPath -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $WrapperPath) { Remove-Item -LiteralPath $WrapperPath -Force -ErrorAction SilentlyContinue }
    if ($HadWrapper -and (Test-Path -LiteralPath $WrapperBackup -PathType Leaf)) {
      Copy-Item -Force -LiteralPath $WrapperBackup -Destination $WrapperPath -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $VbsPath) { Remove-Item -LiteralPath $VbsPath -Force -ErrorAction SilentlyContinue }
    if ($HadVbs -and (Test-Path -LiteralPath $VbsBackup -PathType Leaf)) {
      try {
        Copy-Item -Force -LiteralPath $VbsBackup -Destination $VbsPath -ErrorAction Stop
      } catch {
        Copy-Item -Force -LiteralPath $VbsBackup -Destination (Join-Path $StateDir "run-hidden.vbs.restore") -ErrorAction SilentlyContinue
        $RestoreError = "旧 VBS 恢复失败: $($_.Exception.Message)"
      }
    }
    Invoke-Native { & schtasks.exe /Delete /F /TN $TaskName 2>$null | Out-Null }
    if ($HadScheduledTask -and (Test-Path -LiteralPath $TaskBackup -PathType Leaf)) {
      $global:LASTEXITCODE = 1
      Invoke-Native { & schtasks.exe /Create /F /TN $TaskName /XML $TaskBackup 2>$null | Out-Null }
      if ($LASTEXITCODE -eq 0) {
        Invoke-Native { & schtasks.exe /Run /TN $TaskName 2>$null | Out-Null }
      } else {
        Copy-Item -Force -LiteralPath $TaskBackup -Destination (Join-Path $StateDir "gateway-task.restore.xml") -ErrorAction SilentlyContinue
        $RestoreError = "旧计划任务恢复失败；恢复 XML 已保留在状态目录。"
      }
    }
    if ($RestoreError) { Write-Warn $RestoreError }
    if ($HadOldApp -and -not (Test-Path -LiteralPath $AppDir -PathType Container)) {
      throw "旧应用自动恢复失败；备份仍保留在 $BakDir。$RestoreError"
    }
  }

  Stop-GatewayProcesses
  if (Test-Path -LiteralPath $BakDir) { Remove-Item -LiteralPath $BakDir -Recurse -Force -ErrorAction Stop }
  if ($HadOldApp) {
    try {
      Move-Item -LiteralPath $AppDir -Destination $BakDir -ErrorAction Stop
    } catch {
      throw "备份现有应用目录失败，未删除或覆盖旧应用: $($_.Exception.Message)"
    }
  }
  try {
    Move-Item -LiteralPath $ExtractDir -Destination $AppDir -ErrorAction Stop
  } catch {
    $SwitchError = $_.Exception.Message
    Restore-PreviousInstall
    throw "切换新应用目录失败，已尝试恢复备份: $SwitchError"
  }

  try {
    Write-Step "配置飞书机器人与后台自启服务"
    & $NodePath (Join-Path $AppDir "bin\gateway.js") setup @args
    $SetupExitCode = $LASTEXITCODE
    if ($SetupExitCode -ne 0) { throw "setup native exit code: $SetupExitCode" }
  } catch {
    $SetupError = $_.Exception.Message
    Restore-PreviousInstall
    throw "setup 执行失败，已尝试恢复上一版本应用、服务与 CLI wrapper: $SetupError"
  }
  try {
    Add-UserPathDir $BinDir
    Write-Ok "CLI 目录已就绪: $BinDir"
  } catch {
    Write-Warn "无法更新 PATH，可直接运行 $WrapperPath"
  }
} finally {
  if (Test-Path $TmpDir) {
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
  }
}
