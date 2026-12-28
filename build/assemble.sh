set -e
# Repo root: parent of build/ (override with BASE=/path/to/repo).
P="${BASE:-$(cd "$(dirname "$0")/.." && pwd)}"
B="$P/build"
APP=$B/app/Claude.app
rm -rf "$B/app"
mkdir -p "$B/app"
cp -R "$B/electron-extracted/Electron.app" "$APP"
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/Claude"

P="$P" python3 - <<'EOF'
import os, plistlib
base=os.environ['P']
app=base+'/build/app/Claude.app'
fw=app+'/Contents/Frameworks'
mapping={
 'Electron Helper.app': ('Claude Helper.app','Claude Helper','com.anthropic.claudefordesktop.helper'),
 'Electron Helper (GPU).app': ('Claude Helper (GPU).app','Claude Helper (GPU)','com.anthropic.claudefordesktop.helper.gpu'),
 'Electron Helper (Plugin).app': ('Claude Helper (Plugin).app','Claude Helper (Plugin)','com.anthropic.claudefordesktop.helper.plugin'),
 'Electron Helper (Renderer).app': ('Claude Helper (Renderer).app','Claude Helper (Renderer)','com.anthropic.claudefordesktop.helper.renderer'),
}
for old,(new,exe,bid) in mapping.items():
    op=os.path.join(fw,old); np_=os.path.join(fw,new)
    if not os.path.isdir(op): print('missing helper', old); continue
    os.rename(op,np_)
    m=os.path.join(np_,'Contents/MacOS')
    for f in os.listdir(m):
        if f.startswith('Electron Helper'):
            os.rename(os.path.join(m,f), os.path.join(m,exe))
    ip=os.path.join(np_,'Contents/Info.plist')
    d=plistlib.load(open(ip,'rb'))
    d['CFBundleExecutable']=exe; d['CFBundleName']=exe; d['CFBundleDisplayName']=exe; d['CFBundleIdentifier']=bid
    plistlib.dump(d, open(ip,'wb')); print('helper ok', new)

# main Info.plist from original, minus integrity/team keys
d=plistlib.load(open(base+'/sources/dmg/Info.plist','rb'))
for k in ['ElectronAsarIntegrity','ElectronTeamID']: d.pop(k, None)
d['CFBundleExecutable']='Claude'
plistlib.dump(d, open(app+'/Contents/Info.plist','wb'))
print('Info.plist ok; keys:', [k for k in ('CFBundleExecutable','CFBundleIdentifier','CFBundleIconFile','ElectronAsarIntegrity') if k in d])

# entitlements: drop team-bound keys
e=plistlib.load(open(base+'/sources/dmg/entitlements/Claude.entitlements.plist','rb'))
for k in ['com.apple.application-identifier','com.apple.developer.team-identifier','com.apple.developer.associated-domains','keychain-access-groups']:
    e.pop(k, None)
# rebuilt Electron Framework is ad-hoc signed: without this entitlement dyld refuses to load it
e['com.apple.security.cs.disable-library-validation']=True
plistlib.dump(e, open(base+'/build/entitlements.plist','wb'))
print('entitlements:', sorted(e.keys()))
EOF

RES="$APP/Contents/Resources"
cp "$B/app.asar" "$RES/app.asar"
cp -R "$B/app.asar.unpacked" "$RES/app.asar.unpacked"
# node-pty's spawn-helper must stay executable and ad-hoc signed (asar extraction/copy can drop +x)
chmod +x "$RES/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper"
codesign --force --sign - "$RES/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper" 2>&1 | tail -2
# ion-dist: prefer the patched archive (patch-ion-dist.mjs) when built, else the original from the DMG
if [ -f "$B/ion-dist.asar" ]; then cp "$B/ion-dist.asar" "$RES/ion-dist.asar"; else cp "$P/sources/dmg/ion-dist.asar.orig" "$RES/ion-dist.asar"; fi
# managed 3p config: prefer the locally rendered build/config/managed.local.plist (scripts/apply-config.sh)
MP="$B/config/managed.local.plist"; [ -f "$MP" ] || MP="$B/config/managed.plist"
cp "$MP" "$RES/managed.plist"
# local dictation (asr/): bootstrap.js loads it from Resources/asr (override with CLAUDE_LOCAL_ASR_DIR)
if [ -d "$P/asr" ]; then
  rm -rf "$RES/asr"; mkdir -p "$RES/asr"
  cp "$P/asr/dictation-server.cjs" "$RES/asr/"
  if [ -x "$P/asr/disclaim-spawn" ]; then cp -p "$P/asr/disclaim-spawn" "$RES/asr/"; else echo "assemble: WARNING asr/disclaim-spawn not built (see README: Local dictation)" >&2; fi
  if [ -x "$P/asr/speech-helper" ]; then cp -p "$P/asr/speech-helper" "$RES/asr/"; else echo "assemble: WARNING asr/speech-helper not built (see README: Local dictation)" >&2; fi
  if [ -d "$P/asr/SpeechHelper.app" ]; then cp -R "$P/asr/SpeechHelper.app" "$RES/asr/"; else echo "assemble: WARNING asr/SpeechHelper.app not built (dictation unavailable)" >&2; fi
fi
# preseeded Claude Code CLI (linux-arm64.zst) for the Cowork VM, if present
if [ -d "$B/preseed" ]; then rm -rf "$RES/preseed"; cp -R "$B/preseed" "$RES/preseed"; fi
# smol-bin.arm64.img (31 MB) is required by the macOS Cowork VM: the swift addon attaches it as a
# read-only virtio-blk device and guest coworkd exits 1 if it can't mount it -> "guest_ready"
# never completes (VM connection timeout after 60s). Not in sources/ snapshot; take from official app.
SMOL_SRC="${SMOL_SRC:-$P/sources/dmg/smol-bin.arm64.img}"
if [ ! -f "$SMOL_SRC" ]; then SMOL_SRC="/Applications/Claude.app/Contents/Resources/smol-bin.arm64.img"; fi
if [ -f "$SMOL_SRC" ]; then cp -p "$SMOL_SRC" "$RES/smol-bin.arm64.img"; else echo "assemble: WARNING smol-bin.arm64.img not found at $SMOL_SRC (Cowork VM will time out)" >&2; fi
# original Claude icon assets (from the DMG) instead of stock Electron icons
for f in electron.icns Assets.car TrayIconTemplate.png TrayIconTemplate@2x.png TrayIconTemplate@3x.png; do
  [ -f "$P/sources/dmg/$f" ] && cp -p "$P/sources/dmg/$f" "$RES/$f"
done
mkdir -p "$APP/Contents/Helpers"
cp -R "$P/sources/dmg/Helpers/." "$APP/Contents/Helpers/"
ls "$RES" | head -20

echo '--- codesign'
codesign --force --deep --options runtime --entitlements "$B/entitlements.plist" --sign - "$APP" 2>&1 | tail -5
codesign --verify --deep --strict "$APP" 2>&1 | tail -3 && echo 'codesign verify ok'
