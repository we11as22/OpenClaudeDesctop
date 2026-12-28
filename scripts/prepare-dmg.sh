#!/bin/bash
# prepare-dmg.sh — copy every piece the repack needs out of the official Claude Desktop DMG
# into the gitignored sources/dmg/ directory.
#
# Usage: bash scripts/prepare-dmg.sh [path/to/Claude.dmg]
#        (default: $DMG or ~/Downloads/Claude.dmg)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DMG="${1:-${DMG:-$HOME/Downloads/Claude.dmg}}"
OUT="$ROOT/sources/dmg"

[ -f "$DMG" ] || { echo "prepare-dmg: DMG not found: $DMG (pass the path as the first argument)" >&2; exit 1; }

MP="$(mktemp -d /tmp/claude-dmg.XXXXXX)"
cleanup() { hdiutil detach "$MP" >/dev/null 2>&1 || true; rmdir "$MP" >/dev/null 2>&1 || true; }
trap cleanup EXIT

hdiutil attach -nobrowse -readonly -mountpoint "$MP" "$DMG" >/dev/null
APP="$(find "$MP" -maxdepth 2 -name 'Claude*.app' -type d | head -1)"
[ -n "$APP" ] || { echo "prepare-dmg: Claude.app not found inside $DMG" >&2; exit 1; }

mkdir -p "$OUT/entitlements"
cp -p "$APP/Contents/Info.plist" "$OUT/Info.plist"
cp -p "$APP/Contents/Resources/app.asar" "$OUT/app.asar.orig"
if [ -f "$APP/Contents/Resources/ion-dist.asar" ]; then cp -p "$APP/Contents/Resources/ion-dist.asar" "$OUT/ion-dist.asar.orig"; fi
rm -rf "$OUT/app.asar.unpacked" "$OUT/Helpers"
cp -R "$APP/Contents/Resources/app.asar.unpacked" "$OUT/app.asar.unpacked"
cp -R "$APP/Contents/Helpers" "$OUT/Helpers"
codesign -d --entitlements :- "$APP" > "$OUT/entitlements/Claude.entitlements.plist" 2>/dev/null || true
[ -s "$OUT/entitlements/Claude.entitlements.plist" ] || echo "prepare-dmg: WARNING could not read entitlements (codesign -d failed)" >&2

for f in smol-bin.arm64.img electron.icns Assets.car TrayIconTemplate.png TrayIconTemplate@2x.png TrayIconTemplate@3x.png; do
  if [ -f "$APP/Contents/Resources/$f" ]; then cp -p "$APP/Contents/Resources/$f" "$OUT/$f"; fi
done
FWP="$APP/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/Info.plist"
if [ -f "$FWP" ]; then cp -p "$FWP" "$OUT/ElectronFramework-Info.plist"; fi

V="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$OUT/Info.plist" 2>/dev/null || echo '?')"
EV="?"
if [ -f "$OUT/ElectronFramework-Info.plist" ]; then
  EV="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$OUT/ElectronFramework-Info.plist" 2>/dev/null || /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$OUT/ElectronFramework-Info.plist" 2>/dev/null || echo '?')"
fi
echo "prepare-dmg: copied pieces from $DMG"
echo "prepare-dmg: Claude Desktop $V, bundled Electron Framework $EV"
echo "prepare-dmg: files in $OUT:"
ls "$OUT" | sed 's/^/  /'
echo "prepare-dmg: next -> bash scripts/resolve-versions.sh"
