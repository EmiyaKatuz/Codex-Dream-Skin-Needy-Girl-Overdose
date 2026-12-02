#!/bin/bash

# Switch to a theme pack under themes/<id>/ — hot path when CDP is live.

set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd -P)/common-macos.sh"
. "$SCRIPT_DIR/theme-switch-lock-macos.sh"

THEME_ID=""
SNAPSHOT_DIR=""
EXPECTED_CONTENT_FINGERPRINT=""
LOCK_TOKEN=""
APPLY_NOW="true"
OPERATION_TOKEN=""

finish_switch() {
  local code="$1"
  release_theme_switch_lock
  if [ "$code" -ne 0 ] && [ -n "${OPERATION_TOKEN:-}" ]; then
    write_operation_state failed "$(dreamskin_text theme_switch_unconfirmed)" "$OPERATION_TOKEN" 2>/dev/null || true
    finish_client_operation "${PORT:-9341}" error "$(dreamskin_text theme_switch_unconfirmed)" \
      "$OPERATION_TOKEN" 1500 >/dev/null 2>&1 || true
  fi
}
trap 'finish_switch "$?"' EXIT

while [ "$#" -gt 0 ]; do
  case "$1" in
    --id) THEME_ID="${2:-}"; shift 2 ;;
    --snapshot-dir) SNAPSHOT_DIR="${2:-}"; shift 2 ;;
    --expect-fingerprint) EXPECTED_CONTENT_FINGERPRINT="${2:-}"; shift 2 ;;
    --lock-token) LOCK_TOKEN="${2:-}"; shift 2 ;;
    --no-apply) APPLY_NOW="false"; shift ;;
    *) fail "Unknown argument: $1" ;;
  esac
done

[ -z "$THEME_ID" ] || [ -z "$SNAPSHOT_DIR" ] || fail "Choose either a saved theme id or a rollback snapshot, not both."
[ -n "$THEME_ID" ] || [ -n "$SNAPSHOT_DIR" ] \
  || fail "Usage: switch-theme-macos.sh --id <theme-id> [--expect-fingerprint <sha256>]"
if [ -n "$THEME_ID" ]; then
  case "$THEME_ID" in
    ''|.*|*[!A-Za-z0-9._-]*) fail "Theme id must start with a letter or number and contain only letters, numbers, dots, underscores, and hyphens." ;;
  esac
  [ "${#THEME_ID}" -le 80 ] || fail "Theme id is too long."
fi
if [ -n "$EXPECTED_CONTENT_FINGERPRINT" ]; then
  case "$EXPECTED_CONTENT_FINGERPRINT" in *[!0-9a-f]*|'') fail "Expected theme fingerprint must be lowercase SHA-256." ;; esac
  [ "${#EXPECTED_CONTENT_FINGERPRINT}" -eq 64 ] || fail "Expected theme fingerprint must be lowercase SHA-256."
fi
[ -z "$SNAPSHOT_DIR" ] || [ "$APPLY_NOW" = "true" ] \
  || fail "A rollback snapshot must be visibly reapplied and verified."

ensure_state_root
THEMES_ROOT="$STATE_ROOT/themes"
if [ -n "$THEME_ID" ]; then
  SRC="$THEMES_ROOT/$THEME_ID"
  [ -d "$SRC" ] || fail "Theme not found: $THEME_ID"
  [ -f "$SRC/theme.json" ] || fail "theme.json missing in $THEME_ID"
else
  case "$SNAPSHOT_DIR" in
    "$STATE_ROOT"/.community-apply-*/active-before|"$STATE_ROOT"/recovery/community-*/active-before) ;;
    *) fail "Rollback snapshot escapes the reserved community-apply namespace." ;;
  esac
  SRC="$SNAPSHOT_DIR"
  [ -d "$SRC" ] && [ ! -L "$SRC" ] || fail "Rollback snapshot is missing or invalid."
fi

if [ -n "$LOCK_TOKEN" ]; then
  assert_inherited_theme_switch_lock "$LOCK_TOKEN" "$PPID"
else
  acquire_theme_switch_lock "$(new_operation_token)"
fi
if [ "$APPLY_NOW" = "true" ]; then
  OPERATION_TOKEN="$(new_operation_token)"
  write_operation_state applying "$(dreamskin_text switching_theme)" "$OPERATION_TOKEN" \
    || fail "Could not publish the theme switch operation state."
fi
ensure_node_runtime
themes_root_real="$(cd "$THEMES_ROOT" && pwd -P)"
src_real="$(cd "$SRC" && pwd -P)"
if [ -n "$THEME_ID" ]; then
  case "$src_real/" in "$themes_root_real/"*) ;; *) fail "Theme directory escapes the saved theme library." ;; esac
else
  state_root_real="$(cd "$STATE_ROOT" && pwd -P)"
  case "$src_real" in
    "$state_root_real"/.community-apply-*/active-before|"$state_root_real"/recovery/community-*/active-before) ;;
    *) fail "Rollback snapshot escapes the reserved community-apply namespace." ;;
  esac
fi

PORT=9341
if [ -f "$STATE_PATH" ]; then
  saved="$(state_field port 2>/dev/null || true)"
  [ -n "${saved:-}" ] && PORT="$saved"
fi
if [ -n "$OPERATION_TOKEN" ] && verified_cdp_endpoint "$PORT" 2>/dev/null; then
  begin_client_operation "$PORT" switch 3000 "$OPERATION_TOKEN" >/dev/null 2>&1 || true
fi

progress() {
  printf '%s\n' "$*" >&2
  notify_user "$*"
}

progress "$(dreamskin_text validating_theme_content)"

progress "$(dreamskin_text publishing_validated_theme)"
STAGE_RESULT="$("$NODE" "$SCRIPT_DIR/stage-theme.mjs" --publish "$STATE_ROOT" "$SRC" "$EXPECTED_CONTENT_FINGERPRINT")" \
  || fail "Theme pack failed publication: $THEME_ID"
THEME_NAME="$("$NODE" -e 'process.stdout.write(String(JSON.parse(process.argv[1]).name || ""))' "$STAGE_RESULT")"
[ -n "$THEME_NAME" ] || THEME_NAME="$THEME_ID"

if [ "$APPLY_NOW" != "true" ]; then
  progress "$(dreamskin_text theme_ready_not_applied): ${THEME_NAME}"
  exit 0
fi

# Hot path: CDP already open → seconds, not tens of seconds
progress "$(dreamskin_text applying_theme_to_chatgpt)"
if hot_reapply_theme "$PORT" 8000 "$OPERATION_TOKEN"; then
  progress "$(dreamskin_text verifying_rendered_theme)"
  "$NODE" "$INJECTOR" --verify --port "$PORT" --theme-dir "$THEME_DIR" --browser-id "$(session_browser_id "$PORT")" --timeout-ms 10000 >/dev/null \
    || fail "Theme injection completed but the visible renderer did not verify the exact active theme."
  progress "$(dreamskin_text skin_applied): ${THEME_NAME}"
  exit 0
fi

# Cold path only when debug port is missing
progress "$(dreamskin_text restarting_chatgpt_for_apply)"
if "$SCRIPT_DIR/start-dream-skin-macos.sh" --port "$PORT" --restart-existing; then
  progress "$(dreamskin_text skin_applied): ${THEME_NAME}"
  exit 0
fi

alert_user "$(dreamskin_text theme_switch_apply_failed)"
exit 1
