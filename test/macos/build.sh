#!/bin/sh
# Build only. Open the printed .app to test against a disposable native target.
set -eu
cd "$(dirname "$0")"
case "${1:-pad}" in
  pad) name=SkyDrivePad; source=TransferPad ;;
  cases) name=CaseDesk; source=CaseDesk ;;
  tasks) name=CaseTasks; source=CaseTasks ;;
  *) echo "Usage: sh build.sh [pad|cases|tasks]" >&2; exit 1 ;;
esac
bundle="$(mktemp -d "${TMPDIR:-/tmp}/skydrive-pad.XXXXXX")/$name.app"
mkdir -p "$bundle/Contents/MacOS"
cat > "$bundle/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.skydrive.$source</string>
<key>CFBundleExecutable</key><string>$name</string>
<key>CFBundleName</key><string>$name</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
swiftc "$source.swift" -o "$bundle/Contents/MacOS/$name"
printf '%s\n' "$bundle"
