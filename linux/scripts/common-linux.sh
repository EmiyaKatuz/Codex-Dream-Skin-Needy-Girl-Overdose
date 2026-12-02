#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
INJECTOR="$SCRIPT_DIR/injector.mjs"
SKIN_VERSION="1.9.2"
INSTALL_ROOT="$HOME/.codex/codex-dream-skin-linux"
STATE_ROOT="${XDG_STATE_HOME:-$HOME/.local/state}/CodexDreamSkin"
THEME_DIR="$STATE_ROOT/theme"
STATE_PATH="$STATE_ROOT/state.json"
LOG_PATH="$STATE_ROOT/injector.log"
ERROR_LOG="$STATE_ROOT/injector-error.log"
INJECTOR_ENV=(env
  -u ALL_PROXY -u HTTPS_PROXY -u HTTP_PROXY
  -u all_proxy -u https_proxy -u http_proxy
  -u NODE_USE_ENV_PROXY)

fail() { printf 'Codex Dream Skin: %s\n' "$*" >&2; exit 1; }

ensure_state_root() {
  mkdir -p "$STATE_ROOT" "$THEME_DIR"
  chmod 700 "$STATE_ROOT" "$THEME_DIR"
}

require_node() {
  NODE="${NODE:-$(command -v node || true)}"
  [ -n "$NODE" ] && [ -x "$NODE" ] || fail 'Node.js 20 or newer is required.'
  local version major
  version="$($NODE --version)"
  major="${version#v}"; major="${major%%.*}"
  case "$major" in ''|*[!0-9]*) fail "Could not parse Node.js version: $version" ;; esac
  [ "$major" -ge 20 ] || fail "Node.js $version is too old; version 20 or newer is required."
  export NODE
}

discover_codex() {
  local desktop_exec candidate
  CODEX_EXE="${CODEX_APP_BIN:-}"
  if [ -z "$CODEX_EXE" ] && command -v codex-desktop >/dev/null 2>&1; then
    CODEX_EXE="$(command -v codex-desktop)"
  fi
  if [ -z "$CODEX_EXE" ] && [ -r /usr/share/applications/Codex.desktop ]; then
    desktop_exec="$(sed -n 's/^Exec=//p' /usr/share/applications/Codex.desktop | head -n 1)"
    candidate="${desktop_exec%% *}"
    [ -n "$candidate" ] && CODEX_EXE="$(command -v "$candidate" 2>/dev/null || true)"
  fi
  [ -n "$CODEX_EXE" ] && [ -x "$CODEX_EXE" ] || fail 'Official Codex Desktop was not found. Set CODEX_APP_BIN to its executable path.'
  CODEX_RUNTIME_EXE="${CODEX_APP_PROCESS_BIN:-}"
  if [ -z "$CODEX_RUNTIME_EXE" ] && [ -x /usr/lib/openai-codex-desktop/codex ]; then
    CODEX_RUNTIME_EXE=/usr/lib/openai-codex-desktop/codex
  fi
  export CODEX_EXE
  export CODEX_RUNTIME_EXE
}

codex_is_running() {
  pgrep -f "^${CODEX_EXE//./\\.}( |$)" >/dev/null 2>&1 && return 0
  [ -n "${CODEX_RUNTIME_EXE:-}" ] || return 1
  pgrep -f "^${CODEX_RUNTIME_EXE//./\\.}( |$)" >/dev/null 2>&1
}

port_is_available() {
  "$NODE" -e '
    const port = Number(process.argv[1]);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) process.exit(1);
    const server = require("node:net").createServer();
    server.once("error", () => process.exit(1));
    server.listen(port, "127.0.0.1", () => server.close());
  ' "$1"
}

capture_browser_id() {
  local port="$1" browser_id
  "$NODE" "$SCRIPT_DIR/cdp-owner.mjs" "$port" || return 1
  browser_id="$("$NODE" "$PROJECT_ROOT/assets/cdp-browser-session.mjs" "$port")" || return 1
  "$NODE" "$SCRIPT_DIR/cdp-owner.mjs" "$port" || return 1
  printf '%s\n' "$browser_id"
}

wait_for_browser_id() {
  local port="$1" deadline=$((SECONDS + 45))
  while [ "$SECONDS" -lt "$deadline" ]; do
    capture_browser_id "$port" 2>/dev/null && return 0
    sleep 0.35
  done
  return 1
}

session_browser_id() {
  local port="$1" saved_id live_id
  saved_id="$(state_field browserId)" || return 1
  live_id="$(capture_browser_id "$port")" || return 1
  [ -z "$saved_id" ] || [ "$saved_id" = "$live_id" ] || return 1
  printf '%s\n' "$live_id"
}

write_state() {
  local port="$1" pid="$2"
  "$NODE" -e '
    const fs = require("node:fs");
    const [file, port, pid, root, theme, exe, browserId] = process.argv.slice(1);
    const value = { schemaVersion: 1, platform: process.platform, port: Number(port), browserId, injectorPid: Number(pid), projectRoot: root, themeDir: theme, codexExe: exe, updatedAt: new Date().toISOString() };
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); fs.renameSync(temp, file);
  ' "$STATE_PATH" "$port" "$pid" "$PROJECT_ROOT" "$THEME_DIR" "$CODEX_EXE" "$3"
}

state_field() {
  "$NODE" "$SCRIPT_DIR/read-state-linux.mjs" "$STATE_PATH" "$1"
}

state_port() {
  state_field port
}

stop_injector() {
  [ -e "$STATE_PATH" ] || [ -L "$STATE_PATH" ] || return 0
  local pid
  pid="$(state_field injectorPid)" || return 1
  case "$pid" in ''|*[!0-9]*) return 0 ;; esac
  if kill -0 "$pid" 2>/dev/null && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -Fq "$INJECTOR --watch"; then
    kill -TERM "$pid" 2>/dev/null || return 1
    local deadline=$((SECONDS + 5))
    while kill -0 "$pid" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ]; do sleep 0.1; done
    kill -0 "$pid" 2>/dev/null && return 1
  fi
}
