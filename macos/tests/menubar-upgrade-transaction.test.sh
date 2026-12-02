#!/bin/bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
TMP="$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/dream-skin-menubar-upgrade.XXXXXX")"
trap '/bin/rm -rf "$TMP"' EXIT

copy_menu_source() {
  local destination="$1"
  /bin/mkdir -p "$destination"
  /bin/cp -R "$ROOT/scripts" "$ROOT/menubar" "$ROOT/assets" "$ROOT/presets" "$ROOT/VERSION" "$destination/"
}

prepare_old_install() {
  local test_home="$1" live state name
  live="$test_home/.codex/codex-dream-skin-studio"
  state="$test_home/Library/Application Support/CodexDreamSkinStudio"
  /bin/mkdir -p "$live/scripts" "$live/menubar" "$live/assets" \
    "$state/menubar" "$state/themes/personal-theme" "$test_home/Applications/SwiftBar.app"
  /usr/bin/printf '%s\n' 'keep-existing-engine-content' > "$live/engine-sentinel.txt"
  /usr/bin/printf '%s\n' 'keep-existing-saved-theme' > "$state/themes/personal-theme/theme.json"
  /usr/bin/printf '%s\n' '1.9.1' > "$live/VERSION"
  /usr/bin/printf '%s\n' '#!/bin/bash' 'exit 0' > "$live/menubar/codex_dream_skin.10s.sh"
  for name in common-macos.sh switch-theme-macos.sh pause-dream-skin-macos.sh; do
    /usr/bin/printf '%s\n' '#!/bin/bash' 'exit 0' > "$live/scripts/$name"
  done
  for name in injector.mjs stage-theme.mjs image-metadata.mjs write-theme.mjs; do
    /usr/bin/printf '%s\n' '// previous runtime' > "$live/scripts/$name"
  done
  /usr/bin/printf '%s\n' '// previous renderer' > "$live/assets/renderer-inject.js"
  /usr/bin/printf '%s\n' '#!/bin/bash' 'echo old plugin' > "$state/menubar/codex_dream_skin.10s.sh"
  /bin/chmod 755 "$state/menubar/codex_dream_skin.10s.sh"
}

assert_no_transaction_debris() {
  local test_home="$1"
  [ -z "$(/usr/bin/find "$test_home/.codex" -maxdepth 1 \
    \( -name 'codex-dream-skin-studio.menubar-installing.*' \
    -o -name 'codex-dream-skin-studio.menubar-installing.*.previous' \
    -o -name 'codex-dream-skin-studio.menubar-installing.*.broken' \) \
    -print -quit)" ]
}

SOURCE="$TMP/source"
HOME_OK="$TMP/home-success"
copy_menu_source "$SOURCE"
prepare_old_install "$HOME_OK"

CODEX_DREAM_SKIN_TEST_SKIP_SWIFTBAR_ACTIVATION=true HOME="$HOME_OK" \
  "$SOURCE/scripts/install-menubar-macos.sh" --no-brew >/dev/null

LIVE_OK="$HOME_OK/.codex/codex-dream-skin-studio"
STATE_OK="$HOME_OK/Library/Application Support/CodexDreamSkinStudio"
[ "$(/bin/cat "$LIVE_OK/engine-sentinel.txt")" = 'keep-existing-engine-content' ]
/usr/bin/cmp -s "$SOURCE/menubar/codex_dream_skin.10s.sh" \
  "$LIVE_OK/menubar/codex_dream_skin.10s.sh"
[ "$(/bin/cat "$STATE_OK/themes/personal-theme/theme.json")" = 'keep-existing-saved-theme' ]
while IFS= read -r relative; do
  /usr/bin/cmp -s "$SOURCE/$relative" "$LIVE_OK/$relative"
  case "$relative" in *.sh) mode=755 ;; *) mode=644 ;; esac
  [ "$(/usr/bin/stat -f '%Lp' "$LIVE_OK/$relative")" = "$mode" ]
done < <(sed -n '/^MENU_RUNTIME_FILES=(/,/^)/{ /^  /s/^  //p; }' "$SOURCE/scripts/install-menubar-macos.sh")
/usr/bin/grep -F -q "export CODEX_DREAM_SKIN_ENGINE=$LIVE_OK" \
  "$STATE_OK/menubar/codex_dream_skin.10s.sh"
[ "$(/usr/bin/stat -f '%Lp' "$STATE_OK/menubar/codex_dream_skin.10s.sh")" = '755' ]
assert_no_transaction_debris "$HOME_OK"

BROKEN_SOURCE="$TMP/source-missing-helper"
HOME_FAIL="$TMP/home-failure"
/usr/bin/rsync -a "$SOURCE/" "$BROKEN_SOURCE/"
/bin/rm -f "$BROKEN_SOURCE/assets/image-decoder.wasm"
prepare_old_install "$HOME_FAIL"
LIVE_FAIL="$HOME_FAIL/.codex/codex-dream-skin-studio"
STATE_FAIL="$HOME_FAIL/Library/Application Support/CodexDreamSkinStudio"
BEFORE_HASHES="$(/usr/bin/find "$LIVE_FAIL" -type f -print0 | /usr/bin/xargs -0 /usr/bin/shasum -a 256)"
if CODEX_DREAM_SKIN_TEST_SKIP_SWIFTBAR_ACTIVATION=true HOME="$HOME_FAIL" \
   "$BROKEN_SOURCE/scripts/install-menubar-macos.sh" --no-brew \
   >"$TMP/missing-helper.out" 2>&1; then
  printf 'Menu upgrade unexpectedly accepted a missing helper.\n' >&2
  exit 1
fi
/usr/bin/grep -F -q 'assets/image-decoder.wasm' "$TMP/missing-helper.out"
AFTER_HASHES="$(/usr/bin/find "$LIVE_FAIL" -type f -print0 | /usr/bin/xargs -0 /usr/bin/shasum -a 256)"
[ "$BEFORE_HASHES" = "$AFTER_HASHES" ]
[ "$(/bin/cat "$STATE_FAIL/menubar/codex_dream_skin.10s.sh")" = $'#!/bin/bash\necho old plugin' ]
[ ! -e "$LIVE_FAIL/scripts/check-image-dimensions.mjs" ]
assert_no_transaction_debris "$HOME_FAIL"

printf 'PASS: standalone menu upgrade stages, verifies, swaps, and fails before live mutation.\n'
