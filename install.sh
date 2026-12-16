#!/usr/bin/env bash
# ==============================================================================
# Feishu Multi-Agent Gateway — macOS / Linux / WSL Installer & Uninstaller
#
# Install (risk: this pipes a remote script directly to bash; review/download it first when possible):
#   curl -fsSL https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.sh | bash
#
# Clean Uninstall:
#   feishu-gateway uninstall
#   curl -fsSL https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release/install.sh | bash -s -- --uninstall
# ==============================================================================
set -euo pipefail

RELEASE_BASE_URL="${FEISHU_GATEWAY_RELEASE_URL:-https://raw.githubusercontent.com/Coldcen/feishu-agent-gateway/release}"
STATE_DIR="${FEISHU_GATEWAY_STATE_DIR:-$HOME/.feishu-channel}"
APP_DIR="$STATE_DIR/app"
BAK_DIR="$STATE_DIR/app.bak"
BIN_DIR="$HOME/.local/bin"

if [ -t 1 ]; then
  C_BOLD="\033[1m"
  C_DIM="\033[2m"
  C_GREEN="\033[32m"
  C_YELLOW="\033[33m"
  C_RED="\033[31m"
  C_RESET="\033[0m"
else
  C_BOLD=""
  C_DIM=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
  C_RESET=""
fi

step() { printf "${C_BOLD}==> %s${C_RESET}\n" "$*"; }
info() { printf "  ${C_DIM}-${C_RESET} %s\n" "$*"; }
ok()   { printf "  ${C_GREEN}[ok]${C_RESET} %s\n" "$*"; }
warn() { printf "  ${C_YELLOW}[warn]${C_RESET} %s\n" "$*" >&2; }
die()  { printf "  ${C_RED}[error]${C_RESET} %s\n" "$*" >&2; exit 1; }

fetch() {
  curl -fsSL --retry 3 --retry-delay 1 --connect-timeout 10 "$@"
}

STATE_MARKER_NAME=".feishu-gateway-state"
STATE_MARKER_CONTENT="feishu-gateway-state-v1"

state_dir_allows_install() {
  [ -d "$STATE_DIR" ] || return 1
  local resolved_state resolved_home default_state marker entries
  resolved_state="$(cd -- "$STATE_DIR" 2>/dev/null && pwd -P)" || return 1
  resolved_home="$(cd -- "$HOME" 2>/dev/null && pwd -P)" || return 1
  default_state="$resolved_home/.feishu-channel"
  case "$resolved_state" in
    "$resolved_home"/*) ;;
    *) return 1 ;;
  esac
  [ "$resolved_state" != "$resolved_home" ] || return 1
  [ "$resolved_state" = "$default_state" ] && return 0
  marker="$resolved_state/$STATE_MARKER_NAME"
  if [ -f "$marker" ] && [ ! -L "$marker" ] && [ "$(cat "$marker" 2>/dev/null || true)" = "$STATE_MARKER_CONTENT" ]; then
    return 0
  fi
  if [ -f "$resolved_state/app/bin/gateway.js" ] && { [ -f "$resolved_state/gateway-config.json" ] || [ -f "$resolved_state/state.json" ]; }; then
    return 0
  fi
  entries="$(ls -A "$resolved_state" 2>/dev/null || true)"
  [ -z "$entries" ]
}

state_dir_allows_recursive_delete() {
  [ -d "$STATE_DIR" ] || return 1
  local resolved_state resolved_home default_state marker
  resolved_state="$(cd -- "$STATE_DIR" 2>/dev/null && pwd -P)" || return 1
  resolved_home="$(cd -- "$HOME" 2>/dev/null && pwd -P)" || return 1
  default_state="$resolved_home/.feishu-channel"
  case "$resolved_state" in
    "$resolved_home"/*) ;;
    *) return 1 ;;
  esac
  [ "$resolved_state" != "$resolved_home" ] || return 1
  if [ "$resolved_state" = "$default_state" ]; then
    return 0
  fi
  marker="$resolved_state/$STATE_MARKER_NAME"
  [ -f "$marker" ] && [ ! -L "$marker" ] && [ "$(cat "$marker" 2>/dev/null || true)" = "$STATE_MARKER_CONTENT" ]
}

write_state_marker() {
  local marker_tmp="$STATE_DIR/$STATE_MARKER_NAME.tmp.$$"
  (umask 077 && printf '%s\n' "$STATE_MARKER_CONTENT" > "$marker_tmp") || return 1
  mv -f "$marker_tmp" "$STATE_DIR/$STATE_MARKER_NAME"
}

validate_tar_archive() {
  local archive="$1" validator="$TMP_DIR/validate-tar.cjs"
  cat > "$validator" <<'NODE'
const fs = require('node:fs');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');

const archive = process.argv[2];
const packedSize = fs.statSync(archive).size;
if (packedSize > 256 * 1024 * 1024) throw new Error('compressed archive is too large');
const data = zlib.gunzipSync(fs.readFileSync(archive), { maxOutputLength: 768 * 1024 * 1024 });
let offset = 0;
let pendingLongName = null;
let pendingPax = null;
let globalPax = {};

function text(buf) {
  const zero = buf.indexOf(0);
  return buf.subarray(0, zero < 0 ? buf.length : zero).toString('utf8').trim();
}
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
  const values = {};
  let at = 0;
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
    if (normalized === 'size' || normalized.includes('sparse') || normalized.endsWith('.realsize')) {
      throw new Error(`unsupported pax field: ${key}`);
    }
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
  if (name.startsWith('/') || name.startsWith('//') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`absolute tar member path: ${JSON.stringify(name)}`);
  }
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
  const bodyStart = offset + 512;
  const bodyEnd = bodyStart + size;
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
    pendingLongName = text(data.subarray(bodyStart, bodyEnd));
    safeName(pendingLongName);
  } else {
    const effectiveName = pendingPax?.path || pendingLongName || headerName;
    safeName(effectiveName);
    if (type === '1' || type === '2' || type === 'K') throw new Error(`tar links are not allowed: ${JSON.stringify(effectiveName)}`);
    if (!['', '\0', '0', '5', '7'].includes(type)) throw new Error(`unsupported tar member type ${JSON.stringify(type)}`);
    pendingLongName = null;
    pendingPax = null;
  }
  offset = bodyStart + Math.ceil(size / 512) * 512;
}
if (offset === 0) throw new Error('empty tar archive');
const listed = execFileSync(process.argv[3] || 'tar', ['-tzf', archive], {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
for (const listedName of listed.split(/\r?\n/)) {
  if (listedName) safeName(listedName);
}
NODE
  "$NODE_BIN" "$validator" "$archive" tar
}

ensure_path_profile() {
  mkdir -p "$BIN_DIR"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) export PATH="$BIN_DIR:$PATH" ;;
  esac

  local rc_files=()
  case "${SHELL:-}" in
    */zsh)  rc_files+=("$HOME/.zshrc") ;;
    */bash) rc_files+=("$HOME/.bashrc") ;;
    *)      rc_files+=("$HOME/.profile") ;;
  esac
  [ -f "$HOME/.zshrc" ] && rc_files+=("$HOME/.zshrc")
  [ -f "$HOME/.bashrc" ] && rc_files+=("$HOME/.bashrc")

  local rc_file
  for rc_file in "${rc_files[@]}"; do
    if [ -n "$rc_file" ]; then
      if ! grep -Fxq 'export PATH="$HOME/.local/bin:$PATH"' "$rc_file" 2>/dev/null &&
         ! grep -Fq "$BIN_DIR" "$rc_file" 2>/dev/null; then
        if printf '\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$rc_file"; then
          info "已将 ~/.local/bin 写入 $rc_file"
        else
          warn "无法更新 $rc_file，可直接运行 $BIN_DIR/feishu-gateway"
        fi
      fi
    fi
  done
}

find_git_cli() {
  local candidate
  for candidate in \
    "$(command -v git 2>/dev/null || true)" \
    "/opt/homebrew/bin/git" \
    "/usr/local/bin/git" \
    "/usr/bin/git" \
    "/bin/git"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      # On macOS, /usr/bin/git is a stub that fails if Xcode CLT is not installed
      if "$candidate" --version >/dev/null 2>&1; then
        printf "%s" "$candidate"
        return 0
      fi
    fi
  done
  return 1
}

ensure_git_cli() {
  local git_bin
  git_bin="$(find_git_cli || true)"
  if [ -n "$git_bin" ]; then
    local ver
    ver="$("$git_bin" --version 2>/dev/null | head -n 1 || echo "ready")"
    ok "Git 已就绪: $git_bin ($ver)"
    return 0
  fi

  info "未检测到 Git，正在自动安装..."
  local os_name sudo_cmd=""
  os_name="$(uname -s)"
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    sudo_cmd="sudo"
  fi

  if [ "$os_name" = "Darwin" ]; then
    if command -v brew >/dev/null 2>&1; then
      brew install git || true
    elif [ -x "/opt/homebrew/bin/brew" ]; then
      /opt/homebrew/bin/brew install git || true
    elif [ -x "/usr/local/bin/brew" ]; then
      /usr/local/bin/brew install git || true
    else
      info "正在触发 macOS Xcode Command Line Tools 安装 (git)..."
      xcode-select --install 2>/dev/null || true
    fi
  elif [ "$os_name" = "Linux" ]; then
    if command -v apt-get >/dev/null 2>&1; then
      $sudo_cmd apt-get update -qq && $sudo_cmd env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git || true
    elif command -v dnf >/dev/null 2>&1; then
      $sudo_cmd dnf install -y -q git || true
    elif command -v yum >/dev/null 2>&1; then
      $sudo_cmd yum install -y -q git || true
    elif command -v apk >/dev/null 2>&1; then
      $sudo_cmd apk add --no-cache git || true
    elif command -v pacman >/dev/null 2>&1; then
      $sudo_cmd pacman -Sy --noconfirm git || true
    elif command -v zypper >/dev/null 2>&1; then
      $sudo_cmd zypper --non-interactive install git || true
    elif command -v brew >/dev/null 2>&1; then
      brew install git || true
    fi
  fi

  git_bin="$(find_git_cli || true)"
  if [ -n "$git_bin" ]; then
    local ver
    ver="$("$git_bin" --version 2>/dev/null | head -n 1 || echo "ready")"
    ok "Git 自动安装并验证成功: $git_bin ($ver)"
    return 0
  fi

  warn "Git 自动安装未完成，请手动安装 git (macOS: xcode-select --install 或 brew install git；Linux: apt/yum install git)。"
  return 0
}

find_node() {
  local candidate ver cursor_node=""
  if [ -d "$HOME/.local/share/cursor-agent/versions" ]; then
    cursor_node="$(ls -1dt "$HOME/.local/share/cursor-agent/versions"/*/node 2>/dev/null | head -n 1 || true)"
  fi
  for candidate in \
    "$(command -v node 2>/dev/null || true)" \
    "$STATE_DIR/node/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node" \
    "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node" \
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/node/bin/node" \
    "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/node/bin/node" \
    "$cursor_node" \
    "$HOME/.nvm/current/bin/node" \
    "$HOME/.volta/bin/node"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      ver="$("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
      if [ "$ver" -ge 22 ] 2>/dev/null; then
        printf "%s" "$candidate"
        return 0
      fi
    fi
  done
  return 1
}

# Node 22 for machines without one: the official tarball into $STATE_DIR/node, no admin rights.
# nodejs.org first, npmmirror as fallback; both verified against that source's SHASUMS256.txt.
install_private_node() {
  local os arch ext dist name sums_url tarball_url expected actual dest
  case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux)  os="linux" ;;
    *) return 1 ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64)  arch="x64" ;;
    *) return 1 ;;
  esac
  if [ "$os" = "linux" ] && [ -f /etc/alpine-release ]; then
    warn "Alpine (musl) 没有官方 Node 预编译包，请用 apk add nodejs 安装 Node.js 22+。"
    return 1
  fi
  ext="tar.gz"
  dest="$STATE_DIR/node"
  mkdir -p "$STATE_DIR" || return 1
  local work
  work="$(mktemp -d "${TMPDIR:-/tmp}/feishu-node.XXXXXX")"
  for dist in "https://nodejs.org/dist/latest-v22.x" "https://cdn.npmmirror.com/binaries/node/latest-v22.x"; do
    sums_url="$dist/SHASUMS256.txt"
    if ! fetch "$sums_url" -o "$work/SHASUMS256.txt"; then
      continue
    fi
    name="$(grep -Eo "node-v22\.[0-9]+\.[0-9]+-$os-$arch\.$ext" "$work/SHASUMS256.txt" | head -n 1)"
    [ -n "$name" ] || continue
    expected="$(grep -E "  $name\$" "$work/SHASUMS256.txt" | awk '{print $1}')"
    tarball_url="$dist/$name"
    info "正在下载 $name ($dist)..."
    if ! fetch "$tarball_url" -o "$work/$name"; then
      continue
    fi
    if command -v shasum >/dev/null 2>&1; then
      actual="$(shasum -a 256 "$work/$name" | awk '{print $1}')"
    else
      actual="$(sha256sum "$work/$name" | awk '{print $1}')"
    fi
    if [ "$actual" != "$expected" ]; then
      warn "Node.js 安装包 SHA-256 校验不匹配，换下一个下载源"
      continue
    fi
    rm -rf "$work/extract" && mkdir -p "$work/extract"
    tar -xzf "$work/$name" -C "$work/extract" || continue
    rm -rf "$dest.tmp"
    mv "$work/extract/${name%.$ext}" "$dest.tmp" || continue
    rm -rf "$dest"
    mv "$dest.tmp" "$dest"
    rm -rf "$work"
    ok "Node.js 已安装到 $dest"
    return 0
  done
  rm -rf "$work"
  return 1
}

uninstall_gateway() {
  local keep_data=0
  for arg in "$@"; do
    if [ "$arg" = "--keep-data" ]; then
      keep_data=1
    fi
  done

  printf "\n${C_BOLD}Feishu Multi-Agent Gateway Uninstaller${C_RESET}\n\n"
  if [ -e "$STATE_DIR" ] && ! state_dir_allows_recursive_delete; then
    die "拒绝递归删除状态目录：目录必须位于 HOME 内，且自定义目录必须包含有效的 $STATE_MARKER_NAME marker。"
  fi
  step "停止并移除后台守护服务"

  # 1. macOS LaunchAgents
  if [ "$(uname -s)" = "Darwin" ]; then
    local uid
    uid="$(id -u)"
    for label in "com.coldcen.feishu-gateway" "com.dsh.feishu-gateway"; do
      local plist="$HOME/Library/LaunchAgents/$label.plist"
      if [ -f "$plist" ]; then
        launchctl bootout "gui/$uid" "$plist" 2>/dev/null || launchctl unload "$plist" 2>/dev/null || true
        rm -f "$plist"
        ok "已移除 LaunchAgent: $plist"
      fi
    done
  fi

  # 2. Linux systemd user service
  if [ "$(uname -s)" = "Linux" ] && command -v systemctl >/dev/null 2>&1; then
    local unit="$HOME/.config/systemd/user/feishu-gateway.service"
    systemctl --user stop feishu-gateway.service 2>/dev/null || true
    systemctl --user disable feishu-gateway.service 2>/dev/null || true
    if [ -f "$unit" ]; then
      rm -f "$unit"
      systemctl --user daemon-reload 2>/dev/null || true
      ok "已移除 systemd 服务: $unit"
    fi
  fi

  # 3. PID file & stray processes
  if [ -f "$STATE_DIR/gateway.pid" ]; then
    local pid
    pid="$(cat "$STATE_DIR/gateway.pid" 2>/dev/null || true)"
    if [ -n "$pid" ]; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
    rm -f "$STATE_DIR/gateway.pid"
  fi
  pkill -f "$STATE_DIR/app/bin/gateway.js" 2>/dev/null || true
  pkill -f "dsh-plugin-feishu/bin/gateway.js" 2>/dev/null || true
  ok "后台网关进程已全部停止"

  step "清理 CLI 命令与临时缓存"
  rm -f "$BIN_DIR/feishu-gateway"
  rm -f "/usr/local/bin/feishu-gateway" 2>/dev/null || true
  # Terminal commands for the engines the gateway installed; never a file the user put there
  for cmd in claude codex qodercli; do
    if [ -f "$BIN_DIR/$cmd" ] && grep -q "feishu-gateway terminal command" "$BIN_DIR/$cmd" 2>/dev/null; then
      rm -f "$BIN_DIR/$cmd"
    fi
  done
  rm -rf "${TMPDIR:-/tmp}/feishu-gateway-lkg" "/tmp/feishu-gateway-lkg" "/tmp/feishu-gateway.log" 2>/dev/null || true
  ok "已移除 CLI 命令: $BIN_DIR/feishu-gateway"

  if [ "$keep_data" -eq 1 ]; then
    if [ -d "$STATE_DIR" ]; then
      state_dir_allows_recursive_delete || die "状态目录未通过安全边界检查，拒绝递归删除应用目录。"
      rm -rf "$APP_DIR" "$BAK_DIR"
    fi
    info "已保留配置与会话数据目录: $STATE_DIR"
  else
    step "彻底清理应用与本地状态目录"
    if [ -d "$STATE_DIR" ]; then
      state_dir_allows_recursive_delete || die "状态目录未通过安全边界检查，拒绝递归删除。"
      rm -rf "$STATE_DIR"
      ok "已彻底删除目录: $STATE_DIR"
    fi
  fi

  printf "\n${C_GREEN}卸载完成！所有服务、CLI 命令与本地残留均已清理干净。${C_RESET}\n\n"
}

main() {
  for arg in "$@"; do
    case "$arg" in
      uninstall|--uninstall|remove|--remove|purge|--purge)
        uninstall_gateway "$@"
        return 0
        ;;
    esac
  done

  printf "\n${C_BOLD}Feishu Multi-Agent Gateway Installer${C_RESET}\n\n"

  command -v curl >/dev/null 2>&1 || die "未找到 curl，请先安装 curl。"
  command -v tar  >/dev/null 2>&1 || die "未找到 tar，请先安装 tar。"

  mkdir -p "$STATE_DIR" || die "无法创建状态目录: $STATE_DIR"
  state_dir_allows_install || die "拒绝使用现有自定义状态目录：目录必须位于 HOME 内，且必须为空或包含有效的 $STATE_MARKER_NAME marker。"
  write_state_marker || die "无法写入状态目录所有权 marker。"

  # Engines (Claude / Codex / Cursor / Kiro / DSH) are not installed here: the gateway uses the ones
  # on this machine, and its engine card offers to install the rest. lark-cli is installed by setup.
  step "检测并补装基础环境 (Git)"
  ensure_git_cli

  step "检查 Node.js 运行环境"
  NODE_BIN="$(find_node || true)"
  if [ -z "$NODE_BIN" ]; then
    info "未检测到 Node.js (>= 22)，正在安装到 $STATE_DIR/node ..."
    install_private_node || true
    NODE_BIN="$(find_node || true)"
  fi
  if [ -z "$NODE_BIN" ]; then
    die "未能安装 Node.js 22，请手动安装 Node.js 22 或更高版本后重试。"
  fi
  ok "Node.js: $NODE_BIN ($("$NODE_BIN" -v))"

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/feishu-gateway-install.XXXXXX")"
  trap 'rm -rf "$TMP_DIR"' EXIT

  step "获取版本信息与安装包"
  fetch "$RELEASE_BASE_URL/latest.json?t=$(date +%s)" -o "$TMP_DIR/latest.json" \
    || die "无法连接发布源: $RELEASE_BASE_URL/latest.json"

  RELEASE_META_FILE="$TMP_DIR/release-meta.txt"
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = require("path");
    const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const minNode = String(j.minNode || "22.0.0");
    const need = Number(minNode.split(".")[0]) || 22;
    const have = Number(String(process.versions.node).split(".")[0]) || 0;
    if (have < need) {
      throw new Error("当前 Node.js " + process.versions.node + " 低于发布要求 " + minNode);
    }
    const targets = Array.isArray(j.targets) ? j.targets : [];
    const match = targets.find((t) => t && t.os === process.platform && t.cpu === process.arch);
    const version = String(j.buildId || j.version || "");
    // One package for every platform; `targets` only on manifests published before that
    const fallback = j;
    const tarball = String(match ? (match.tarball || "") : (fallback.tarball || ""));
    const sha = String(match ? (match.sha256 || "") : (fallback.sha256 || "")).toLowerCase();
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(version)) throw new Error("latest.json version 格式不安全");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/.test(tarball) || path.posix.basename(tarball) !== tarball || path.win32.basename(tarball) !== tarball) {
      throw new Error("latest.json tarball 必须是保守的 .tar.gz basename");
    }
    if (!/^[a-f0-9]{64}$/.test(sha)) {
      throw new Error(match ? "匹配 target 缺少有效 SHA-256" : "latest.json 缺少有效 SHA-256");
    }
    const fd = fs.openSync(process.argv[2], "wx", 0o600);
    try { fs.writeFileSync(fd, `${version}\n${tarball}\n${sha}\n`, "utf8"); } finally { fs.closeSync(fd); }
  ' "$TMP_DIR/latest.json" "$RELEASE_META_FILE" \
    || die "latest.json 无法解析、字段校验失败或 Node.js 版本不满足要求，安装已取消。"
  {
    IFS= read -r VERSION
    IFS= read -r TARBALL_NAME
    IFS= read -r EXPECTED_SHA
  } < "$RELEASE_META_FILE"

  info "目标版本: v$VERSION"
  TARBALL_PATH="$TMP_DIR/$TARBALL_NAME"
  fetch "$RELEASE_BASE_URL/$TARBALL_NAME?t=$(date +%s)" -o "$TARBALL_PATH" \
    || die "下载安装包失败: $RELEASE_BASE_URL/$TARBALL_NAME"

  ACTUAL_SHA="$("$NODE_BIN" -e '
    const crypto = require("crypto"), fs = require("fs");
    process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
  ' "$TARBALL_PATH")"
  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    die "SHA-256 校验不匹配 (期望: ${EXPECTED_SHA:0:12}..., 实际: ${ACTUAL_SHA:0:12}...)"
  fi
  ok "SHA-256 校验通过 (${ACTUAL_SHA:0:12})"

  step "部署运行时文件 ($APP_DIR)"
  mkdir -p "$TMP_DIR/extracted"
  validate_tar_archive "$TARBALL_PATH" || die "安装包包含不安全路径、链接或不支持的成员，已拒绝解压。"
  tar -xzf "$TARBALL_PATH" -C "$TMP_DIR/extracted" || die "解压安装包失败。"
  for required_file in bin/gateway.js package.json; do
    if [ ! -f "$TMP_DIR/extracted/$required_file" ] || [ -L "$TMP_DIR/extracted/$required_file" ]; then
      die "安装包缺少必需的普通文件: $required_file"
    fi
  done
  cp "$TMP_DIR/latest.json" "$TMP_DIR/extracted/.release-meta.json"

  mkdir -p "$STATE_DIR" "$BIN_DIR"
  WRAPPER_PATH="$BIN_DIR/feishu-gateway"
  WRAPPER_BACKUP="$TMP_DIR/feishu-gateway.wrapper.bak"
  HAD_WRAPPER=0
  if [ -e "$WRAPPER_PATH" ] || [ -L "$WRAPPER_PATH" ]; then
    cp -pP "$WRAPPER_PATH" "$WRAPPER_BACKUP"
    HAD_WRAPPER=1
  fi
  CONFIG_PATH="$STATE_DIR/gateway-config.json"
  CONFIG_BACKUP="$TMP_DIR/gateway-config.json.bak"
  HAD_CONFIG=0
  if [ -f "$CONFIG_PATH" ]; then
    cp -p "$CONFIG_PATH" "$CONFIG_BACKUP" || die "备份现有网关配置失败，未改动旧安装。"
    HAD_CONFIG=1
  fi
  HAD_OLD_APP=0
  [ -d "$APP_DIR" ] && HAD_OLD_APP=1
  HAD_MAC_SERVICE=0
  MAC_SERVICE_PATH="$HOME/Library/LaunchAgents/com.coldcen.feishu-gateway.plist"
  MAC_SERVICE_BACKUP="$TMP_DIR/com.coldcen.feishu-gateway.plist.bak"
  if [ -f "$MAC_SERVICE_PATH" ]; then
    cp -p "$MAC_SERVICE_PATH" "$MAC_SERVICE_BACKUP" || die "备份现有 LaunchAgent 失败，未改动旧安装。"
    HAD_MAC_SERVICE=1
  fi
  HAD_LINUX_SERVICE=0
  LINUX_SERVICE_PATH="$HOME/.config/systemd/user/feishu-gateway.service"
  LINUX_SERVICE_BACKUP="$TMP_DIR/feishu-gateway.service.bak"
  if [ -f "$LINUX_SERVICE_PATH" ]; then
    cp -p "$LINUX_SERVICE_PATH" "$LINUX_SERVICE_BACKUP" || die "备份现有 systemd unit 失败，未改动旧安装。"
    HAD_LINUX_SERVICE=1
  fi
  SETUP_STARTED=0
  PREVIOUS_PID="$(cat "$STATE_DIR/gateway.pid" 2>/dev/null || true)"

  rollback_install() {
    if [ "$SETUP_STARTED" -eq 1 ] && [ -f "$STATE_DIR/gateway.pid" ]; then
      local rollback_pid
      rollback_pid="$(cat "$STATE_DIR/gateway.pid" 2>/dev/null || true)"
      if [[ "$rollback_pid" =~ ^[1-9][0-9]*$ ]] && [ "$rollback_pid" != "$PREVIOUS_PID" ]; then
        kill -TERM "$rollback_pid" 2>/dev/null || true
      fi
    fi
    rm -rf "$APP_DIR"
    if [ -d "$BAK_DIR" ]; then
      mv "$BAK_DIR" "$APP_DIR" || warn "旧应用目录恢复失败，请从 $BAK_DIR 手动恢复。"
    fi
    [ "$SETUP_STARTED" -eq 1 ] || return 0
    if [ "$HAD_CONFIG" -eq 1 ]; then
      if ! cp -p "$CONFIG_BACKUP" "$CONFIG_PATH"; then
        cp -p "$CONFIG_BACKUP" "$STATE_DIR/gateway-config.json.restore" 2>/dev/null || true
        warn "旧网关配置恢复失败，可检查状态目录中的 gateway-config.json.restore。"
      fi
    else
      rm -f "$CONFIG_PATH"
    fi
    rm -f "$WRAPPER_PATH"
    if [ "$HAD_WRAPPER" -eq 1 ]; then
      cp -pP "$WRAPPER_BACKUP" "$WRAPPER_PATH" || warn "旧 CLI wrapper 恢复失败。"
    fi
    if [ "$(uname -s)" = "Darwin" ]; then
      local plist="$MAC_SERVICE_PATH" uid
      uid="$(id -u)"
      launchctl bootout "gui/$uid" "$plist" 2>/dev/null || launchctl unload "$plist" 2>/dev/null || true
      if [ "$HAD_MAC_SERVICE" -eq 1 ]; then
        if ! cp -p "$MAC_SERVICE_BACKUP" "$plist"; then
          cp -p "$MAC_SERVICE_BACKUP" "$STATE_DIR/com.coldcen.feishu-gateway.plist.restore" 2>/dev/null || true
          warn "旧 LaunchAgent 定义恢复失败；恢复副本已保留在状态目录。"
        fi
        launchctl bootstrap "gui/$uid" "$plist" 2>/dev/null || launchctl load -w "$plist" 2>/dev/null || true
        launchctl kickstart -k "gui/$uid/com.coldcen.feishu-gateway" 2>/dev/null || true
      else
        rm -f "$plist"
      fi
    elif [ "$(uname -s)" = "Linux" ] && command -v systemctl >/dev/null 2>&1; then
      local unit="$LINUX_SERVICE_PATH"
      systemctl --user stop feishu-gateway.service 2>/dev/null || true
      if [ "$HAD_LINUX_SERVICE" -eq 1 ]; then
        if ! cp -p "$LINUX_SERVICE_BACKUP" "$unit"; then
          cp -p "$LINUX_SERVICE_BACKUP" "$STATE_DIR/feishu-gateway.service.restore" 2>/dev/null || true
          warn "旧 systemd unit 恢复失败；恢复副本已保留在状态目录。"
        fi
        systemctl --user daemon-reload 2>/dev/null || true
        systemctl --user enable --now feishu-gateway.service 2>/dev/null || true
        systemctl --user restart feishu-gateway.service 2>/dev/null || true
      else
        systemctl --user disable feishu-gateway.service 2>/dev/null || true
        rm -f "$unit"
        systemctl --user daemon-reload 2>/dev/null || true
      fi
    fi
  }

  rm -rf "$BAK_DIR"
  if [ -d "$APP_DIR" ]; then
    mv "$APP_DIR" "$BAK_DIR" || die "备份现有应用目录失败，未改动旧应用。"
  fi
  if ! mv "$TMP_DIR/extracted" "$APP_DIR"; then
    rollback_install
    die "切换应用目录失败，已尝试回滚至上一版本。"
  fi
  if ! chmod +x "$APP_DIR/bin/gateway.js"; then
    rollback_install
    die "设置网关入口权限失败，已尝试回滚至上一版本。"
  fi

  step "配置飞书机器人与后台自启服务"
  SETUP_STARTED=1
  SETUP_OK=0
  # /dev/tty can exist even when CI or a background process has no controlling terminal.
  if { exec 3<> /dev/tty; } 2>/dev/null; then
    if "$NODE_BIN" "$APP_DIR/bin/gateway.js" setup "$@" <&3 >&3 2>&3 3>&-; then
      SETUP_OK=1
    fi
    exec 3>&-
  elif "$NODE_BIN" "$APP_DIR/bin/gateway.js" setup "$@"; then
    SETUP_OK=1
  fi
  if [ "$SETUP_OK" -ne 1 ]; then
    rollback_install
    die "setup 执行失败，已尝试恢复上一版本应用与 CLI wrapper。"
  fi
  if [ -w "/usr/local/bin" ] && [ ! -e "/usr/local/bin/feishu-gateway" ] && [ ! -L "/usr/local/bin/feishu-gateway" ]; then
    ln -s "$WRAPPER_PATH" "/usr/local/bin/feishu-gateway" 2>/dev/null || true
  fi
  ensure_path_profile
  ok "CLI 命令已就绪: $WRAPPER_PATH"
}

main "$@"
