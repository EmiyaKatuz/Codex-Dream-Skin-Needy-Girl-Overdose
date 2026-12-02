#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
TMP="$(/usr/bin/mktemp -d /tmp/dreamskin-menubar-integrity.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

APP="$TMP/Fixture.app"
INFO="$APP/Contents/Info.plist"
SCRIPTS="$APP/Contents/Resources/engine/scripts"
BINARY="$APP/Contents/MacOS/Fixture"
mkdir -p "$SCRIPTS" "$(dirname "$BINARY")"
sed 's/__VERSION__/1.0.0/g' "$ROOT/menubar-app/Resources/Info.plist.template" > "$INFO"
/usr/libexec/PlistBuddy -c 'Set :CFBundleExecutable Fixture' "$INFO"
printf '%s\n' '#!/bin/bash' 'printf "%s:%s" "$(basename "$0")" "$1"' > "$SCRIPTS/probe.sh"
digest="$(/usr/bin/shasum -a 256 "$SCRIPTS/probe.sh" | awk '{print $1}')"
/usr/libexec/PlistBuddy -c 'Add :DreamSkinScriptSHA256 dict' "$INFO"
/usr/libexec/PlistBuddy -c "Add :DreamSkinScriptSHA256:probe.sh string $digest" "$INFO"

cat > "$TMP/main.swift" <<'SWIFT'
import Foundation
import Darwin
guard let script = BundledEngineScript(named: "probe.sh") else { exit(2) }
ScriptRunner.run(script: script, arguments: ["bundle argument"]) { result in
  print(result.output)
  exit(result.exitCode)
}
dispatchMain()
SWIFT

/usr/bin/swiftc -parse-as-library -emit-library -static -emit-module -module-name DreamSkinCore \
  "$ROOT/menubar-app/Sources/DreamSkinCore/Localization.swift" \
  -emit-module-path "$TMP/DreamSkinCore.swiftmodule" -o "$TMP/libDreamSkinCore.a"
/usr/bin/swiftc -I "$TMP" -L "$TMP" -lDreamSkinCore "$TMP/main.swift" \
  "$ROOT/menubar-app/Sources/CodexDreamSkinMenuBar/ScriptRunner.swift" -o "$BINARY"
/usr/bin/codesign --force --sign - "$APP"
[ "$("$BINARY")" = 'probe.sh:bundle argument' ]

printf '%s\n' '# shell entry fixture' >> "$SCRIPTS/probe.sh"
if "$BINARY"; then exit 1; fi
# Re-sign with the original manifest so only the entry digest rejects the change.
/usr/bin/codesign --force --sign - "$APP"
if "$BINARY"; then exit 1; fi
