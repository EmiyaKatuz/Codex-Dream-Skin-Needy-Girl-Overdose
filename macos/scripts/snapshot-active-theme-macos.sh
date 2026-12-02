#!/bin/bash

# Capture the exact active runtime theme into one private community-apply root.

set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd -P)/common-macos.sh"
. "$SCRIPT_DIR/theme-switch-lock-macos.sh"
START_ERROR_LOG=""

DESTINATION=""
LOCK_TOKEN=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --destination) DESTINATION="${2:-}"; shift 2 ;;
    --lock-token) LOCK_TOKEN="${2:-}"; shift 2 ;;
    *) fail "Unknown snapshot argument: $1" ;;
  esac
done

[ -n "$DESTINATION" ] || fail "Usage: snapshot-active-theme-macos.sh --destination <private-active-before-dir>"
MANAGED_STATE_PATH="$STATE_ROOT"
pin_existing_theme_state_root || { printf '%s\n' 'Could not pin the theme state directory.' >&2; exit 1; }
if [ -n "$LOCK_TOKEN" ]; then
  assert_inherited_theme_switch_lock "$LOCK_TOKEN" "$PPID"
fi
case "$DESTINATION" in
  "$MANAGED_STATE_PATH"/.community-apply-*/active-before) ;;
  *) fail "Active-theme snapshots must stay in the reserved community-apply namespace." ;;
esac
[ ! -e "$DESTINATION" ] && [ ! -L "$DESTINATION" ] \
  || fail "Active-theme snapshot destination already exists."
parent="$(/usr/bin/dirname "$DESTINATION")"
[ -d "$parent" ] && [ ! -L "$parent" ] || fail "Active-theme snapshot parent is invalid."
[ -d "$THEME_DIR" ] && [ ! -L "$THEME_DIR" ] || fail "There is no regular active theme to snapshot."

ensure_node_runtime
result="$("$NODE" "$SCRIPT_DIR/stage-theme.mjs" --snapshot "$MANAGED_STATE_PATH" "$DESTINATION" "" "$STATE_ROOT")" \
  || fail "The active theme could not be captured and validated for rollback."
/usr/bin/printf '%s\n' "$result"
