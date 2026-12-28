# AGENTS.md — agent onboarding runbook
> **Version drift policy.** Numbers and hashes in this runbook (19.56994.1, Electron 45.8.2, CLI 2.1.355, VM hash 9430e0e7..., sha256 sums) are verified examples from the version this recipe was built with - never treat them as permanent pins. `bash scripts/resolve-versions.sh` derives APP_VERSION / ELECTRON_VERSION / VM_HASH / CLI_VER for your DMG and writes `sources/versions.env`; source it and use those variables in the commands below. The bundle patch anchors in `build/tools/patch-asar.mjs` are version-specific too: after a Claude Desktop update re-extract `app.asar`, run the patcher (it reports which anchor no longer matches), find the equivalent minified function by the surrounding strings in section 5 and update `find`/`replaced`. The auto-mode classifier wire format already changed once (XML `<block>` -> severity `<severity>N</severity>`); `gateway/server.mjs` handles both, and `gateway/guard-req.log` lets you re-capture the current one after an update.


Ordered, checkable runbook for a coding agent setting up a local, **third-party-inference (3p)**
repack of **Claude Desktop 19.56994.1** (macOS arm64 / Apple Silicon) on stock **Electron 45.8.2**,
wired to a local Anthropic-compatible gateway (MiniMax by default).

- `README.md` — reference: layout, downloads table, managed-config reference, feature notes.
- `PLAN.md` — design notes and research (Russian).
- `scripts/verify.sh` — static hygiene checks; run it before any commit.

## 0. Mission and end state

Install a local Claude Desktop repack built from the user's **own** copy of the Claude Desktop DMG,
running **without an Anthropic account**, with inference routed only to the provider(s) the user
configures (MiniMax by default). The user must supply their own provider API key
(`MINIMAX_API_KEY` in `gateway/keys.env`). Never invent, print, or commit a key.

End state on disk:

- `build/app/Claude.app` — ad-hoc signed, managed 3p config, 4 models in the picker, local dictation bundled;
- `gateway/keys.env` (gitignored) with the user's provider key; `node gateway/server.mjs` listening on `127.0.0.1:27183`;
- app launched through `./guard/run.sh` (guard proxy on `127.0.0.1:18888`);
- every item in §11 "Verification checklist" passes.

## 1. Invariants — read before touching anything

- **Never commit Anthropic proprietary code or binaries**: DMG contents, `app.asar`, `ion-dist.asar`,
  extracted app tree, `Helpers/`, `app.asar.unpacked`, `smol-bin.arm64.img`, Claude Code CLI
  (`claude.zst`), Cowork VM images, Electron zip. They live only under gitignored `sources/` and
  `build/` (see `.gitignore`). `scripts/verify.sh` fails if any of them becomes tracked.
- **Never commit secrets**: only `gateway/keys.env.example` (empty values) and the managed-config
  template placeholders (`YOUR_LOCAL_GATEWAY_KEY`, `/ABSOLUTE/PATH/TO/OpenClaudeDesctop`, `node`) are tracked.
- **Tracked files you may edit**: `README.md`, `AGENTS.md`, `PLAN.md`, `LICENSE`, `DOWNLOADS.sha256`,
  `scripts/*`, `gateway/*` (not `keys.env`), `guard/*`, `search/*`, `asr/*` sources,
  `build/assemble.sh`, `build/entitlements.plist`, `build/tools/*`, `build/asar-src/*`,
  `build/config/managed.{json,plist}`.
- **Generated, gitignored**: `sources/`, everything else under `build/` (extracted tree
  `build/asar-src-app/`, `build/electron-extracted/`, `build/ud/`, `build/app/`, `build/*.log`,
  `build/config/managed.local.*`, `build/app.asar`), `asr/SpeechHelper.app`, `asr/{speech-helper,disclaim-spawn}`,
  `gateway/keys.env`, `*.log`, `*.pid`.
- Commands below assume the repo root as CWD (`cd /path/to/OpenClaudeDesctop`).

## 2. Prerequisites

```bash
# required tools
command -v node npm npx python3 curl ditto codesign plutil hdiutil zstd swiftc clang git
node --version          # >= 22 (tested with 26.13.0)
python3 --version       # 3.9+ (used by assemble.sh and scripts/)
swiftc --version        # Xcode Command Line Tools (xcode-select --install)
```

- Apple Silicon Mac (arm64), macOS 26 recommended (macOS 26+ for the dictation helper; Apple
  Virtualization only if you want Cowork). `zstd` (`brew install zstd`) is needed to unpack VM images.
- ~20 GB free disk: downloads (~1 GB DMG + ~121 MB Electron + ~250 MB CLI + ~1.4 GB VM), extracted
  build tree, VM disk (up to 10 GB).
- A legitimately obtained **Claude Desktop 19.56994.1** arm64 DMG from `claude.ai/download`
  (examples assume `~/Downloads/Claude.dmg`). It is not in this repo.
- The user's provider API key (MiniMax by default). If it is missing, **stop and ask the user** —
  do not fabricate one. Everything except the model-call checks works without it.

`gh` is only needed to push (remote: `https://github.com/we11as22/OpenClaudeDesctop.git`).

## 3. Ordered runbook

### Step 1 — Prepare pieces from the DMG

```bash
hdiutil attach ~/Downloads/Claude.dmg
APP=/Volumes/Claude/Claude.app            # adjust to the mounted volume/app name
mkdir -p sources/dmg/entitlements
cp "$APP/Contents/Info.plist"                      sources/dmg/Info.plist
cp "$APP/Contents/Resources/app.asar"              sources/dmg/app.asar.orig
cp "$APP/Contents/Resources/ion-dist.asar"         sources/dmg/ion-dist.asar.orig
cp -R "$APP/Contents/Resources/app.asar.unpacked"  sources/dmg/app.asar.unpacked
cp -R "$APP/Contents/Helpers"                      sources/dmg/Helpers
codesign -d --entitlements :- "$APP" > sources/dmg/entitlements/Claude.entitlements.plist
# smol-bin.arm64.img is needed by the Cowork VM; assemble.sh looks in /Applications/Claude.app
# or SMOL_SRC=...
cp "$APP/Contents/Resources/smol-bin.arm64.img" sources/dmg/smol-bin.arm64.img
hdiutil detach /Volumes/Claude
```

**Checkpoint** — verify the DMG version, the bundled Electron Framework version, and the pieces:

```bash
/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' sources/dmg/Info.plist     # 19.56994.1
/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' \
  "$APP/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/Info.plist"  # 45.8.2
ls sources/dmg/app.asar.orig sources/dmg/ion-dist.asar.orig sources/dmg/Info.plist
find sources/dmg/app.asar.unpacked -type f | wc -l    # 9 native binaries (see README)
ls sources/dmg/Helpers | head
```

Record the Electron version (`CFBundleVersion` of the framework, 45.8.2); it must match Step 2.

### Step 2 — Download matching Electron

```bash
mkdir -p sources/electron build/electron-extracted
curl -L -o sources/electron/electron-v45.8.2-darwin-arm64.zip \
  https://github.com/electron/electron/releases/download/v45.8.2/electron-v45.8.2-darwin-arm64.zip
ditto -x -k sources/electron/electron-v45.8.2-darwin-arm64.zip build/electron-extracted
```

**Checkpoint**: `shasum -a 256 sources/electron/electron-v45.8.2-darwin-arm64.zip` equals
`4b70082b…9b1e` in `DOWNLOADS.sha256`; `build/electron-extracted/Electron.app` exists.

### Step 3 — Claude Code CLI and Cowork VM bundle

Resolve versions dynamically; do not assume the pins below forever:

```bash
# 3.1 What is the latest published Claude Code CLI (moves over time; the app pins its own version)?
curl -fsSL https://downloads.claude.ai/claude-code-releases/latest; echo

# 3.2 Which VM bundle hash does desktop 19.56994.1 expect?
curl -fsSL https://downloads.claude.ai/releases/darwin/universal/19.56994.1/vm_hash; echo
```

The authoritative pins are embedded in the app itself: after Step 4 extracts `app.asar`, run the
manifest reader below. For 19.56994.1 it reports:

- Claude Code CLI **2.1.355**: `darwin-arm64` checksum `ab57703c66f6da53767aba34309ba69dea142dcc1a39bd4845878ec6db94b026`,
  `linux-arm64` checksum `95a32606169178802aeb6196df14ba3b79dab9ce77c7d10e7ca36f8dbe2ee869`;
- `claude-ssh` version `b1ed95ffed62b0c8bc4407649cafdd5df48a5df8` (optional, SSH sessions only);
- VM hash `9430e0e7c16654c4944a5c333c49c2909fb8fc00`.

Use the pinned version (2.1.355), not `latest` (which may already be newer, e.g. 2.1.358):

```bash
CLI_VER=2.1.355
mkdir -p "sources/claude-code/$CLI_VER/darwin-arm64" "sources/claude-code/$CLI_VER/linux-arm64"
curl -L -o "sources/claude-code/$CLI_VER/darwin-arm64/claude.zst" \
  "https://downloads.claude.ai/claude-code-releases/$CLI_VER/darwin-arm64/claude.zst"
curl -L -o "sources/claude-code/$CLI_VER/linux-arm64/claude.zst" \
  "https://downloads.claude.ai/claude-code-releases/$CLI_VER/linux-arm64/claude.zst"

VM=$(curl -fsSL https://downloads.claude.ai/releases/darwin/universal/19.56994.1/vm_hash)
mkdir -p "sources/vm-bundle/$VM"
for f in rootfs.img.zst vmlinuz.zst initrd.zst initrd-micro.zst; do
  curl -L -o "sources/vm-bundle/$VM/$f" "https://downloads.claude.ai/vms/linux/arm64/$VM/$f"
done

# optional SSH sessions binary
mkdir -p sources/claude-ssh/b1ed95ffed62b0c8bc4407649cafdd5df48a5df8/darwin-arm64
curl -L -o sources/claude-ssh/b1ed95ffed62b0c8bc4407649cafdd5df48a5df8/darwin-arm64/claude-ssh.zst \
  https://downloads.claude.ai/claude-ssh-releases/b1ed95ffed62b0c8bc4407649cafdd5df48a5df8/darwin-arm64/claude-ssh.zst
```

Some `downloads.claude.ai` URLs are geo/network-restricted; fetch from a network where they resolve.
These are one-time downloads — at runtime the guard blocks Anthropic hosts (see §10 for preseed paths).

**Checkpoint**: `(cd sources && shasum -a 256 -c ../DOWNLOADS.sha256)` — every checked file is `OK`.

### Step 4 — Extract the app, overlay our files, patch, pack

```bash
npm --prefix build/tools install
rm -rf build/asar-src-app && mkdir -p build/asar-src-app
build/tools/node_modules/.bin/asar extract sources/dmg/app.asar.orig build/asar-src-app
# overlay: our bootstrap.js + package.json ("main": "bootstrap.js")
cp build/asar-src/bootstrap.js build/asar-src/package.json build/asar-src-app/
# the 9 native binaries live outside app.asar in the original — copy them in (same relative paths)
cp -R sources/dmg/app.asar.unpacked/. build/asar-src-app/
```

**Checkpoint (embedded manifests)** — read the pins straight from the extracted bundle:

```bash
python3 - <<'PY'
import re, json
s = open('build/asar-src-app/.vite/build/index.chunk-hq0lnea9.js', encoding='utf-8', errors='replace').read()
for m in re.finditer(r"JSON\.parse\('(\{[^']*\})'\)", s):
    raw = m.group(1)
    if '"platforms"' not in raw: continue
    try: d = json.loads(raw)
    except Exception: continue
    man = d.get('manifest') or {}
    plats = man.get('platforms') or {}
    if plats:
        print('version', d.get('version'), 'baseUrl', d.get('baseUrl'))
        for k, v in plats.items():
            print('  ', k, v.get('binary'), v.get('checksum', '')[:16] + '...')
PY
```

Expect two manifests: Claude Code CLI (`2.1.355`, baseUrl `…/claude-code-releases`) and `claude-ssh`.
The CLI checksums must match the files downloaded in Step 3.

**Apply the bundle patches** (idempotent; required for the Dictate button and the built-in browser/preview):

```bash
node build/tools/patch-asar.mjs            # patches main, schemas, frame-local worker and renderer chunks
```

`patch-asar.mjs` applies 48 anchored/idempotent patches (listed in §5). It prints `applied` /
`already applied` per patch, or exits 1 if a chunk does not match (wrong app version — do not
skip silently: without them Dictate is hidden, preview site checks fail closed, and non-Anthropic
gateway model ids such as `grok-4.7` are dropped from `inferenceModels`). After patching, delete
`build/asar-src-app/compile-cache/managedConfigSchemas.js.arm64.jsc` (or the whole `compile-cache/`
folder) before repacking so the stale V8 bytecode cache cannot shadow the patched JS.

**Repack `app.asar`**:

```bash
ASAR_SRC="$PWD/build/asar-src-app" node build/tools/pack.mjs   # -> build/app.asar + build/app.asar.unpacked
```

`pack.mjs` unpacks `{**/*.node, **/*.dylib, **/spawn-helper, **/github-mcp-server}` next to the archive.

**Checkpoint**: `ls -la build/app.asar build/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper`
and `test -x build/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper`.

### Step 5 — Render the local managed config

```bash
bash scripts/apply-config.sh
# optional: LOCAL_GATEWAY_KEY=... SEARCH_NODE="$(command -v node)" bash scripts/apply-config.sh
```

This rewrites the placeholders (`/ABSOLUTE/PATH/TO/OpenClaudeDesctop`, `YOUR_LOCAL_GATEWAY_KEY`,
`node`) and writes gitignored `build/config/managed.local.json` and
`build/config/managed.local.plist` (`plutil -lint` is run for you). Edit the tracked template
`build/config/managed.json` (not the `.local` output) to add models, then re-run `apply-config.sh`.

### Step 6 — Build the local dictation helper (optional; enabled by default)

macOS TCC reads usage strings from the *responsible* process's bundle, so the helper is wrapped in
`SpeechHelper.app` and launched through `disclaim-spawn`:

```bash
cd asr
swiftc -O -framework Speech -framework AVFoundation -o speech-helper speech-helper.swift
clang -O2 -Wl,-undefined,dynamic_lookup -o disclaim-spawn disclaim-spawn.c
mkdir -p SpeechHelper.app/Contents/MacOS
cp helper-Info.plist SpeechHelper.app/Contents/Info.plist
plutil -insert CFBundleInfoDictionaryVersion -string 6.0 SpeechHelper.app/Contents/Info.plist
plutil -insert CFBundleVersion -string 1 SpeechHelper.app/Contents/Info.plist
plutil -insert LSMinimumSystemVersion -string 13.0 SpeechHelper.app/Contents/Info.plist
cp speech-helper SpeechHelper.app/Contents/MacOS/speech-helper
codesign --force --sign - --identifier com.anthropic.claudefordesktop.local-asr-helper SpeechHelper.app
cd ..
```

`-Wl,-undefined,dynamic_lookup` is needed because `responsibility_spawnattrs_setdisclaim` is a
private libSystem symbol (resolved at runtime). Built outputs are gitignored.

**Checkpoint**: `ls asr/speech-helper asr/disclaim-spawn asr/SpeechHelper.app/Contents/MacOS/speech-helper`;
optional offline protocol test: `node asr/test-client.cjs 18199 en` (needs the `ws` module — `npm i ws` in
`asr/` or via `build/asar-src-app/node_modules/ws`; uses `asr/test-speech.wav` if present).

### Step 7 — Assemble and ad-hoc sign `build/app/Claude.app`

```bash
bash build/assemble.sh
# if smol-bin is not at /Applications/Claude.app/Contents/Resources/:
# SMOL_SRC="$PWD/sources/dmg/smol-bin.arm64.img" bash build/assemble.sh
```

`assemble.sh` copies `Electron.app` → `build/app/Claude.app`, renames the four Helper bundles and
their ids to `com.anthropic.claudefordesktop.helper*`, renames the executable to `Claude`; builds
`Contents/Info.plist` from `sources/dmg/Info.plist` minus `ElectronAsarIntegrity`/`ElectronTeamID`;
rebuilds `build/entitlements.plist` from the original minus Team-ID keys; copies `app.asar`,
`app.asar.unpacked`, `ion-dist.asar.orig` (as `ion-dist.asar`), `managed.local.plist` (or the
template) as `Resources/managed.plist`, `asr/` → `Resources/asr/`, `sources/dmg/Helpers/`, and
`smol-bin.arm64.img`; fixes `spawn-helper` permissions; ad-hoc signs with
`--options runtime --entitlements build/entitlements.plist --sign -` and verifies.

**Signing notes**: `--sign -` is ad-hoc — no Developer ID, certificate, or keychain password is
needed. macOS may still show keychain prompts ("… wants to access key … in your keychain") when
the app or helpers touch an existing keychain item — choose **Allow** / **Always Allow**; that is
not a signing failure. If Gatekeeper quarantines the result:
`xattr -dr com.apple.quarantine build/app/Claude.app`.

**Checkpoint**:

```bash
ls build/app/Claude.app/Contents/Resources | grep -E 'app\.asar|ion-dist|managed\.plist|asr|smol-bin'
codesign --verify --deep --strict build/app/Claude.app && echo "codesign ok"
plutil -lint build/app/Claude.app/Contents/Resources/managed.plist
```

Re-run `assemble.sh` after rebuilding the dictation helper, changing the managed config, or re-packing `app.asar`.

## 4. Managed config — exact working config

`build/config/managed.json` (template) → `managed.local.plist` → `Claude.app/Contents/Resources/managed.plist`
(bootstrap sets `CLAUDE_E2E_MANAGED_PLIST` to it). The working 3p configuration:

| Key | Value | Why |
|---|---|---|
| `deploymentMode` | `"3p"` | third-party inference mode (no Anthropic account) |
| `desktopHome` | `"standard"` | Claude tab + Code tab (`"off"` = Code only) |
| `isClaudeCodeForDesktopEnabled` | `true` | keep the Code tab |
| `inferenceProvider` | `"gateway"` | use the local gateway |
| `inferenceGatewayBaseUrl` | `http://127.0.0.1:27183` | gateway address |
| `inferenceCredentialKind` / `inferenceGatewayAuthScheme` | `"static"` / `"bearer"` | static bearer credential |
| `inferenceGatewayApiKey` | placeholder `YOUR_LOCAL_GATEWAY_KEY` | gateway does not validate inbound auth; never put a real key here (it is baked into the app bundle) |
| `inferenceModels` | (not set in the template) | optional static picker override; with `modelDiscoveryEnabled: true` the picker and role tiers come from gateway `GET /v1/models` |
| `defaultModelEffort` | `"max"` | default effort |
| `modelDiscoveryEnabled`, `modelCatalogEnabled` | `true`, `false` | gateway model discovery on (picker/roles from `GET /v1/models`); no catalog download |
| `promptSuggestionEnabled`, `inferenceCredentialHelperSilentRefreshEnabled` | `false` | no background model calls |
| `autoModeEnabled`, `inferenceGatewayAutoModeServerChecks` | `true`, `true` | Auto mode with provider-side `safeguards`/`safeguard_results` checks (see §14) |
| `autoModeRules` | environment/allow/soft_deny/hard_deny with `$defaults`, `classifyAllShell: false` | synced from `guard-policy.json` by `scripts/sync-policy.mjs` |
| `skipWebFetchPreflight` | `true` | WebFetch works without `api.anthropic.com` preflight |
| `disableAutoUpdates`, `bootstrapEnabled` | `true` / `false` | no updates, no bootstrap config fetch |
| `disableNonessentialTelemetry`, `disableEssentialTelemetry`, `disableNonessentialServices` | `true` | telemetry/services off |
| `dictationEnabled` | `true` | Dictate button (served by local `asr/`) |
| `builtinBrowserEnabled`, `builtinBrowserDefaultDomainPolicy` | `true` / `"allow"` | built-in browser on; guard still denies Anthropic/telemetry hosts |
| `allowedPluginMarketplaces` | `[{source:"github", repo:"anthropics/claude-plugins-official"}]` | plugin marketplace (network-dependent) |
| `userPluginMarketplacesEnabled` | `true` | user marketplaces |
| `managedMcpServers` | `[{name:"localsearch", transport:"stdio", command:"node", args:["<REPO>/search/search-mcp.mjs"]}]` | local `web_search`/`fetch_url` MCP |

**Legacy static-list notes (the template now uses gateway discovery — see Model discovery above).** `inferenceModels` (all `maxEffort: "max"`, `supports1m: true`, `prefer1m: false`):

| `name` (route id) | `labelOverride` (picker label) | gateway `upstreamModel` |
|---|---|---|
| `claude-sonnet-5` | MiniMax M4 | `MiniMax-M4` |
| `claude-opus-5` | MiniMax M3.1-Flash | `MiniMax-M3.1-Flash` |
| `claude-haiku-4-5` | MiniMax M3 | `MiniMax-M3` |
| `claude-opus-4-8` | DeepSeek-Flash-1214 | `DeepSeek-Flash` |

`supports1m: true` makes the picker offer a 1M-context variant that requests `<name>[1m]`; the gateway
routes it on the base id (see `resolveRoute` in `gateway/server.mjs`). `inferenceModels` entries
accept `{name, labelOverride, supports1m, prefer1m, anthropicFamilyTier, isFamilyDefault, behavesAs,
maxEffort (low|medium|high|xhigh|max), minDesktopVersion}` (up to 200); see `PLAN.md` §3.
Stock Desktop drops entries whose name looks like a non-Anthropic vendor; apply the
`gateway-model-names` patch so real ids such as `grok-4.7` survive (without it use a `claude-*`
name and a `labelOverride`).

`scripts/verify.sh` checks that `managed.json` and `managed.plist` are semantically equal and that
the template keeps the placeholder key. Keep `managed.json` as the source of truth and regenerate:

```bash
python3 -c "import json,plistlib; plistlib.dump(json.load(open('build/config/managed.json')), open('build/config/managed.plist','wb'), sort_keys=True)"
```

## 5. Code patches summary

Only two things differ from the original app: our own entry script and 48 anchored/idempotent patches
across `index.chunk-hq0lnea9.js`, `managedConfigSchemas.js`, `frame-local-worker/frameLocalWorker.js` and the
renderer chunk `index.chunk-gdmpmvw5.js`, plus local resources under `resources/frame/libs` and
`resources/frame/runtime/_runtime`. Everything else is stock 19.56994.1.

### `build/asar-src/bootstrap.js` (tracked overlay; `package.json` sets `"main": "bootstrap.js"`)

- **Isolated profile**: monkey-patches `app.setPath('userData', …)` to
  `CLAUDE_LOCAL_USERDATA` (default `~/Library/Application Support/ClaudeLocal`) and logs dir
  `<userData>/logs` — never touches a real `~/Library/Application Support/Claude`.
- **Managed plist hook**: sets `globalThis.isDeveloperApprovedE2eTestHooksEnabled = true` so the E2E
  env hooks are read, then sets `CLAUDE_E2E_MANAGED_PLIST` to `Resources/managed.plist` if unset.
- **Harness kill switches** (only when not already set): `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`,
  `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`, `DISABLE_GROWTHBOOK`.
- **Local dictation**: starts `asr/dictation-server.cjs` on `ws://127.0.0.1:<CLAUDE_LOCAL_ASR_PORT or 27184>/user/dictation/stream`
  (loads `asr/` from `Resources/asr`, override `CLAUDE_LOCAL_ASR_DIR`); chooses
  `SpeechHelper.app/Contents/MacOS/speech-helper` launched through `disclaim-spawn` when present;
  intercepts `webContents.ipc.handle` for channels containing `Dictation_$_getStreamCredential` and
  returns `{url: ws://127.0.0.1:27184/…, ticket: 'local-ondevice', maxSeconds: 600}`.
- **Debug probes** (opt-in): `CLAUDE_LOCAL_DICTATION_DEBUG=1` (renderer probes every 3 s),
  `CLAUDE_LOCAL_DICTATION_AUTOCLICK=1`, `CLAUDE_LOCAL_DICTATION_WS_TEST=1`.
- Finally `require('./.vite/build/launcher.js')` — the original entry point.

### Bundle patches — `build/tools/patch-asar.mjs` → `build/asar-src-app/.vite/build/index.chunk-hq0lnea9.js` + `managedConfigSchemas.js`

| Patch id | Where (minified symbol) | Change | Why |
|---|---|---|---|
| `csp-connect-src-asr` | CSP builder (near `previewsFromMirror`) | adds `i.get("connect-src").add("ws://127.0.0.1:"+(process.env.CLAUDE_LOCAL_ASR_PORT\|\|"27184"))` | lets the renderer open the local dictation WebSocket under the app CSP |
| `dictation-available-3p` | managed renderer config projection, field `dictationAvailable` | `xzt(e)!==null` → `e.dictation?.enabled===!0 \|\| xzt(e)!==null` | shows the Dictate button in 3p when `dictationEnabled: true` (stock checks for an Anthropic stream credential) |
| `cu-gate-chicago` | `function QNr()` inside the Chicago (Cowork/computer-use) GrowthBook gate `mk()` | `return!1` → `return!0` | opens the gate without Anthropic feature-flag answers |
| `site-check-PRi` | `async function PRi(...)` — PreviewBlocklist per-site classification | early `return{category:"category0",org_policy:null};` | fails open instead of asking Anthropic for a signed classification (needs an OAuth token otherwise) |
| `site-check-IRi` | `async function IRi(...)` — PreviewBlocklist site-list check | early `return{category:"category0"};` | built-in browser/preview is not blocked when claude.ai is unreachable |
| `gateway-model-names` | `Yx()` in `managedConfigSchemas.js` (managed `inferenceModels` validator) | returns `{ok:true}` for the `gateway` provider | keeps real model ids such as `grok-4.7` in the picker instead of dropping non-Anthropic names |
| `model-context-env` | `ABa()` (window lookup) | falls back to `CLAUDE_LOCAL_MODEL_CONTEXT_MAP` (JSON id→tokens from `guard/run.sh`) and logs `[oap] model-context` | per-model context window without claude-* ids |
| `discovery-model-fields` | `/v1/models` parser (near `anthropic_family_tier`) | maps `max_effort_level`, `prefer_1m`, `effort_levels` into the model option | native effort list and 1M variant survive discovery |
| `effort-options-fallback` | `Nls()` effort table lookup | unknown ids fall back to low/medium/high/xhigh/max | reasoning menu exists for gateway models |
| `per-model-effort-options` | `Fds()` per-model thinking lookup | builds `effort_options` from `model.effortLevels` | UI shows exactly the efforts from config |

Ultracode stays available: the native `Als()` injection is kept for models whose effort list contains `xhigh`.

The script is idempotent (re-runs are no-ops), fails loudly if a snippet is missing, and reproduces
the reference working bundle byte-for-byte from the stock chunk. After patching, delete
`build/asar-src-app/compile-cache/managedConfigSchemas.js.arm64.jsc` (or the whole
`compile-cache/` folder) before packing — the V8 bytecode cache can otherwise shadow the patched JS.

### ion-dist patch — `build/tools/patch-ion-dist.mjs`

Claude's web UI ships inside `sources/dmg/ion-dist.asar.orig`. Extract it to `build/ion-dist-src`, run
`node build/tools/patch-ion-dist.mjs build/ion-dist-src`, repack to `build/ion-dist.asar`; `assemble.sh`
now copies `build/ion-dist.asar` when present (else the original). One idempotent patch
(`ca43b56d0-9JThu5wU.js`): the Artifacts gallery's `padShortGrid` only draws the dim placeholder tiles
when at least one artifact is listed — with zero (local typed) artifacts the page now shows its normal
visible empty state instead of six blank tiles that looked like a stuck loading skeleton.

### Offline / local additions in the current repack

- **Local /libs for MCP-app widgets (Imagine):** `local-libs-route` serves `/libs/*` on the `claude-mcp-app:` scheme from `app.asar/resources/frame/libs` (override `CLAUDE_LOCAL_LIBS_DIR`), with traversal protection, MIME map, `HEAD`, `nosniff` (`local-libs-head`, `local-libs-nosniff`). `mcp-app-libs-csp` adds `claude-mcp-app:` to the sandbox CSP (`script/style/img/font/media/connect/worker-src`); `mcp-app-scheme-fetch` adds `supportFetchAPI`, `corsEnabled`, `stream` privileges to the scheme. Without both, the widget cannot load any local library.
- **Imagine fonts:** 8 `imagine-font-*` patches replace the stock `https://assets.claude.ai/Fonts/AnthropicSerif-Text-*-Static.otf` @font-face rules with local `/libs/fonts/AnthropicSerif-Roman-Web.woff2` / `AnthropicSerif-Roman-Variable.woff2` (copied from `resources/frame/runtime/_runtime`).
- **Extra Imagine libraries:** `imagine-extra-libs` appends 27 entries to the widget's `u1` CDN→local table; files live in `resources/frame/libs/vendor/` (jquery 3.7.1, lodash 4.17.21, dayjs 1.11.13, marked 12.0.2, animejs 3.2.1, gsap 3.12.5, echarts 5.5.1, apexcharts 3.54.1, html2canvas 1.4.1, jspdf 2.5.2, cytoscape 3.30.2, matter-js 0.20.0, p5 1.11.3, vis-network 9.1.9, highlight.js 11.9.0, mathjs 12.4.0, luxon 3.4.4, moment 2.30.1, xlsx 0.18.5, react/react-dom 18.3.1 UMD, canvas-confetti 1.9.3, mammoth 1.8.0, lucide 0.460.0, pixi.js 7.4.2, tone 14.7.77, qrcodejs 1.0.0). KaTeX 0.16.9 (`katex.min.js`, `contrib/auto-render.min.js`, `katex.min.css`, woff2 fonts) and Leaflet 1.9.4 (`leaflet.js`, `leaflet.css`, marker images) live in `resources/frame/libs/vendor/{katex,leaflet}`; `imagine-extra-libs-katex-leaflet` maps their scripts and `imagine-css-rewrite` rewrites their external `<link rel=stylesheet>` CDN URLs to the local CSS before scripts run. pdf.js 3.11.174 (`pdf.min.js` + `pdf.worker.min.js`), Recharts 2.12.7, Tailwind Play script, TensorFlow.js 4.22.0 and 9 highlight.js CSS themes (`resources/frame/libs/vendor/`), plus pdf.js/Recharts/Tailwind/tfjs mappings (`imagine-extra-libs-more`) and highlight/Tailwind rewrites in `A1` (`imagine-css-rewrite-extra`, `imagine-tailwind-rewrite`). MathJax 3.2.2 (`es5/tex-mml-chtml.js` + `output/chtml/fonts/woff-v2`), Pyodide 314.0.8 (`pyodide.js/.mjs`, `pyodide.asm.mjs/wasm`, `python_stdlib.zip`, `pyodide-lock.json`; `loadPyodide` ignores http(s) indexURL and uses the local dir) and Tailwind v4 browser (`@tailwindcss/browser@4.3.5`) live under `resources/frame/libs/vendor/`; `imagine-extra-libs-mathjax`, `imagine-pyodide-rewrite`, `imagine-pyodide-script-rewrite` map CDN URLs there, `imagine-pyodide-script-rewrite` rewrites Pyodide `<script src>`, `local-libs-mime-more` adds `.wasm/.zip/.whl` MIME to `/libs`, and `pdf.min.js` is patched so `GlobalWorkerOptions.workerSrc` always resolves to the local `pdf.worker.min.js`. Design's font picker (`T8`) now has local woff2 files in `_runtime` for all 16 families (8 added via `design-local-font-*`: Lato, Montserrat, Poppins, Raleway, Nunito, Playfair Display, Merriweather, Lora), so the frame (`frame-font-hosts;desc=""`) never needs Google Fonts. Stock local mappings (d3, Chart.js 4.3.3, plotly, papaparse, topojson, three r128, OrbitControls, tabler-icons, us/world-atlas, ui-cards, mermaid) stay as they are; `resources/frame/types/{design,slides}` use `/_runtime/` (React/ReactDOM/Babel and UI fonts copied into `resources/frame/runtime/_runtime`).
- **Feature flags / gates:** `cowork-browser-supported` makes `Tpo()` report supported; `growthbook-local-flags` force-enables `2701212339` (Artifact Apps), `1403324732` (Android Emulator), `513457005` (Custom Shortcuts) in the local `Xus` table; `appifact-draw-flags` (worker) enables all declared Design/Slides appifact flags except `google|slides_phone`. Managed config adds `iosSimulatorEnabled`, `artifactsDashboardEnabled`, `artifactsWhiteboardEnabled`, `artifactsMotionEnabled`, `disableLocalConfigCache` (plus the earlier artifacts/mcp/projects/extension/upload/skill/dev keys) and keeps `disableNonessentialServices: false`; the guard denies `claudeusercontent.com`, `claudemcpcontent.com` (incl. subdomains).
- **Keychain note:** after every re-sign (new ad-hoc cdhash) macOS may show a "Claude wants to use keychain item Claude Safe Storage" prompt, blocking main-window creation (`sample <pid>` shows `SecItemCopyMatching`). Click Allow/Always Allow, or delete the stale item (`security delete-generic-password -s "Claude Safe Storage"`) and relaunch — the app creates a fresh item silently (local safeStorage data resets). `--use-mock-keychain` does not avoid this prompt.

### Model discovery, roles and per-model limits

With the template, `inferenceModels` is unset and `modelDiscoveryEnabled: true`: the picker and tier roles come from gateway `GET /v1/models`. `roles.tiers` is the single source of truth: each tier is an ordered chain of route ids (e.g. `sonnet: [deepseek-flash, grok-4.7]`, `opus: [minimax-m4]`, `haiku: [muse-glimmer-1.5-fp8]`); membership sets `anthropic_family_tier` and the first statically available entry gets `is_family_default` (providers with `enabled: false`, invalid baseUrl or missing `apiKeyEnv` when `keyOptional` is not true are skipped; none available -> first id sentinel). `policies.explicitModel: strict`: unknown model ids error without default fallback and upstream errors pass through unchanged. `policies.roleOnUnavailable: session`: role-default requests (titles/background/Explore/statusline) fall back to the session model recorded from `x-claude-code-session-id` on main-loop requests (tools present, no agent header) when the role model is statically unavailable or fails pre-stream; explicit non-role models never fall back. Config validation rejects unknown role routes, duplicate tier membership, conflicting route `tier`/`familyTier`, and invalid policy values; a bad reload logs `CFG-ERR` and keeps the last good config. Per-model `contexts` feed `CLAUDE_LOCAL_MODEL_CONTEXT_MAP`; `efforts` feed the native effort menu via `effort_levels`; `label`/`description` drive the picker. Providers support `enabled` and `keyOptional` (true for keyless local OpenAI endpoints such as alfa).

## 6. Gateway (local Anthropic-compatible router)

```bash
cp gateway/keys.env.example gateway/keys.env     # gitignored; put the user's key here
# edit gateway/keys.env -> MINIMAX_API_KEY=<the user's MiniMax key>
node gateway/server.mjs                           # listens on 127.0.0.1:27183
```

- `gateway/keys.env` maps env names to secrets (`apiKeyEnv` in `providers.json`); real process env
  overrides it. Never commit it.
- `gateway/providers.json`: `defaultRoute`, `providers.<id>` (`baseUrl`, `apiKeyEnv`,
  `blockedCountries`, optional `protocol:"openai"` and vLLM-only `chatTemplateKwargs:true`),
  `routes.<model-id>` → `{provider, upstreamModel, efforts, contexts}`. Routes match
  `inferenceModels[].name`. Hot-reloads on mtime change (a bad config keeps the last good one).
- OpenAI-protocol providers (`protocol:"openai"`) translate Anthropic Messages ↔ OpenAI Chat
  Completions; `chat_template_kwargs.enable_thinking` is sent only when the provider sets
  `chatTemplateKwargs: true` (vLLM/Qwen templates need it; xAI/Grok rejects unknown fields).
  Reasoning goes out as `reasoning_effort` clamped to the route's `efforts`. Example Grok 4.7:
  `providers.grok = {baseUrl:"https://api.grok.com/v1", protocol:"openai", apiKeyEnv:"XAI_API_KEY",
  blockedCountries:[RU,BY,IR,KP,SY,CU]}`, route `grok-4.7` → `grok-4.7` with efforts
  low/medium/high/xhigh and contexts `[500000]`, `XAI_API_KEY` in `keys.env` (console.x.ai; a Grok
  Build `crsr_…` key is not model inference). Custom window: put `CLAUDE_CODE_MAX_CONTEXT_TOKENS`
  (e.g. `500000`) in `~/.claude/settings.json` `env` — it applies to unrecognized model ids only and
  is ignored for known Claude ids (unless `DISABLE_COMPACT`), so 1M routes keep 1M.
- Endpoints: `POST /v1/messages` (JSON or SSE; only `model` is rewritten; forwards
  `anthropic-beta`/`anthropic-version` except the safeguards beta, answered locally; inbound auth is not validated) and `GET /v1/models`.
- Provider-side auto-mode safeguards: requests carrying top-level `safeguards: [{type:"dangerous_tool_use", classifier_context:{…}}]`
  are stripped before the upstream; every returned `tool_use` (OpenAI or Anthropic protocol, stream or non-stream) is
  judged by the haiku-role model and returned as `safeguard_results` (`evaluated/not_flagged|flagged` or
  `unavailable/timeout|error|truncated`, `unsupported` if no judge route) at top level or inside
  `message_delta.delta`. See §14 and README §6.1.
- MiniMax DNS override: Chinese providers work from RU without VPN, so `minimax.blockedCountries: []` (Grok keeps
  `[RU,BY,IR,KP,SY,CU]` and needs a VPN). Some ISPs return dead Arelion IPs (`62.115.252.x`) for
  `api.minimax.io`; the gateway resolves `GATEWAY_PUBLIC_DNS_HOSTS` via pinned `GATEWAY_DNS_PINS`
  (default Akamai `23.3.90.83,23.3.90.58,184.51.252.210,184.51.252.193`, TCP-443 probed), then DoH
  (Cloudflare/Google) and `GATEWAY_DNS_FALLBACK_IPS`. MiniMax Code itself uses `agent.minimax.io`, which
  resolves normally.
- Geo guard: for providers with `blockedCountries`, the exit country is resolved via
  `geo.endpoint` (`https://ipinfo.io/json`) before the upstream call → HTTP 403 if blocked, 503 if
  the lookup fails (fail-closed). Test with `GEO_GUARD_MOCK_COUNTRY=DE`; bypass with
  `GEO_GUARD_DISABLED=1`. Env: `PORT`, `GATEWAY_LOG`, `KEYS_FILE`, `PROVIDERS_FILE`,
  `MINIMAX_ANTHROPIC_BASE`, `MINIMAX_MODEL`, `GATEWAY_PUBLIC_DNS_HOSTS`, `GATEWAY_DNS_PINS`, `GATEWAY_DNS_FALLBACK_IPS`.

**Checkpoint**:

```bash
# routes
curl -s http://127.0.0.1:27183/v1/models
# model ping — run once per route; expect HTTP 200 (real key required)
for m in claude-sonnet-5 claude-opus-5 claude-haiku-4-5 claude-opus-4-8; do
  printf '%s -> ' "$m"
  curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:27183/v1/messages \
    -H 'content-type: application/json' -H 'authorization: Bearer YOUR_LOCAL_GATEWAY_KEY' \
    -H 'anthropic-version: 2023-06-01' \
    -d "{\"model\":\"$m\",\"max_tokens\":1,\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}]}"
done
tail -20 gateway/gateway.log     # REQ … ROUTE … GEO-OK … UP 200 … DONE 200
```

## 6.1 OpenAI (ChatGPT plan) via Sign in with ChatGPT (SiWC)

- Provider `openai-plan` (`protocol: "responses"`, `baseUrl: "https://api.openai.com/v1"`); routes `gpt-6.3-astra` / `gpt-6.2-sol` (opus tier) and `gpt-6.1-terra` (sonnet tier, hidden alias `gpt-6.1-tera`): 1M context, efforts low..max (native reasoning summary -> thinking block).
- Login: `node gateway/openai-plan-auth.mjs login` (dynamic `client_id=dynamic_agent_client`, `agent_name_hint=OpenClaudeDesctop`, stable `ext_agent_host_id`, PKCE, ID-token JWKS validation). Tokens: `gateway/openai-plan-auth.json` (0600, gitignored). Commands: `status` (offline), `models` (one user-invoked `/v1/models` call), `logout` (revokes refresh token).
- No background OpenAI traffic: refresh happens only inside a user-triggered `/v1/messages` request when the access token expired; `/v1/models` in the gateway is served locally from `providers.json`.
- Geo guard: same `blockedCountries` as Grok; `geo.cacheTtlSec: 0` (fresh region check every request, fail-closed). The auth CLI also checks the region before opening the browser and before every OpenAI/auth request.
- System firewall: guard/firewall-ai-block-install.sh installs pf anchor oap/ai-block blocking direct non-utun egress to OpenAI/Grok API IPs (Cloudflare-filtered table, unioned, LaunchDaemon refresh every 60 s); guard/firewall-ai-block.mjs is the root runtime.
- Route consistency: geo (ipinfo.io) and provider host routes must be the same utunN; otherwise gateway/auth fail closed before any request.
- Every OpenAI/auth/refresh/discovery/JWKS/models/logout request uses `guardedOpenAIFetch` (HTTPS-only, host allowlist, redirects refused, fresh fail-closed region check immediately before the call, no cache). OpenAI/ChatGPT-pointed providers get default `blockedCountries` automatically in `normalizeConfig`; judge requests are region-checked too.
- Request translation: Anthropic `/v1/messages` -> `POST /v1/responses` with `store:false`, `stream:true`, `instructions` for system, `additional_tools` input item for Claude tools, function_call/function_call_output round-trip (call_id == tool_use id), reasoning summary -> thinking deltas, safeguards handled like other providers.

## 7. Network guard

```bash
./guard/run.sh              # start guard (127.0.0.1:18888) + launch app through it
```

Default policy `GUARD_MODE=allow-with-denylist`: general internet allowed; Anthropic
(`anthropic.com`, `*.anthropic.com`, `claude.ai`, `*.claude.ai`, `claude.com`, `*.claude.com`,
`releases.claude.com`, `downloads.claude.ai`, `config.claude.com`), telemetry (`sentry.io`,
`datadoghq.com`, `datadoghq.eu`, `statsig.com`, `statsigapi.net`, `featuregates.org`,
`featureassets.org`, `growthbook.io` + subdomains) and `storage.googleapis.com` are denied. Override
with `GUARD_DENY="host,*.wildcard,host:port"`. `GUARD_MODE=allowlist GUARD_ALLOW="…"` switches to
strict allowlisting. `run.sh` sets `CLAUDE_LOCAL_USERDATA=build/ud`, the proxy env vars and
`--proxy-server=http://127.0.0.1:18888`; app stderr → `build/m1.log`, guard decisions →
`guard/guard.log`. Stop the guard with `kill "$(cat guard/guard.pid)"` (a live guard is reused).

**Guard tests** (with the guard running):

```bash
curl -s -o /dev/null -w 'claude.ai   -> %{http_code}\n' -x http://127.0.0.1:18888 https://claude.ai/          # 403
curl -s -o /dev/null -w 'anthropic   -> %{http_code}\n' -x http://127.0.0.1:18888 https://api.anthropic.com/ # 403
curl -s -o /dev/null -w 'sentry      -> %{http_code}\n' -x http://127.0.0.1:18888 https://sentry.io/         # 403
curl -s -o /dev/null -w 'example.com -> %{http_code}\n' -x http://127.0.0.1:18888 http://example.com/        # 200
tail -10 guard/guard.log      # denied entries for Anthropic/telemetry, allowed for example.com
```

Strict mode test: start `GUARD_MODE=allowlist GUARD_ALLOW="127.0.0.1,localhost" GUARD_PORT=18889 node guard/guard.mjs`
in a second terminal, then `curl -x http://127.0.0.1:18889 http://example.com/` → 403.

## 8. Web search MCP

`search/search-mcp.mjs` is a stdio MCP server exposing `web_search` (Keenable keyless endpoint;
`KEENABLE_API_KEY` switches to the keyed endpoint) and `fetch_url`. `scripts/apply-config.sh` wires it
as `managedMcpServers[0] = {name:"localsearch", transport:"stdio", command:"node", args:["<REPO>/search/search-mcp.mjs"]}`.
Optional HTTP shim: `node search/search.mjs` on `http://127.0.0.1:8099` (`POST /search {"q":"…"}`).

**Checkpoint**:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' \
  | node search/search-mcp.mjs          # JSON-RPC response, serverInfo.name = localsearch
curl -s -X POST http://127.0.0.1:8099/search -H 'content-type: application/json' -d '{"q":"claude desktop"}' | head -c 400
```

## 9. Dictation (local, on-device)

`asr/dictation-server.cjs` serves `ws://127.0.0.1:27184/user/dictation/stream` (subprotocol
`claude.dictation.v1`: linear16 16 kHz mono PCM in; `KeepAliveAck`, `TranscriptInterim`,
`TranscriptText`, `TranscriptEndpoint`, `TranscriptStreamEnd`, `TranscriptError` out), spawning
`asr/speech-helper` (`SFSpeechRecognizer`, `requiresOnDeviceRecognition = true`).

- Build: Step 6. Bundle: Step 7 (`assemble.sh` copies `asr/{dictation-server.cjs,disclaim-spawn,speech-helper,SpeechHelper.app}`
  to `Resources/asr/`).
- TCC: on first Dictate, macOS asks for **Microphone** and **Speech Recognition** for
  `SpeechHelper.app` (attributed via `disclaim-spawn`; the outer terminal/agent process must not be
  the responsible one). If the helper aborts with SIGABRT/TCC, re-check that `SpeechHelper.app` is
  bundled and signed.
- Runtime: `dictationEnabled: true` plus the two bundle patches (`csp-connect-src-asr`,
  `dictation-available-3p`). Env: `CLAUDE_LOCAL_ASR_DIR`, `CLAUDE_LOCAL_ASR_PORT`, `CLAUDE_LOCAL_DICTATION_DEBUG=1`.
- Offline protocol test without Electron: `node asr/test-client.cjs [port] [language] [wav]`.

## 10. Preseeding Code CLI and the Cowork VM (offline)

The guard denies `downloads.claude.ai`, so the runtime downloads must be preseeded:

- **Claude Code CLI (darwin-arm64, for Code sessions)**:
  - `Claude.app/Contents/Resources/preseed/claude-code/darwin-arm64.zst` (copy of
    `sources/claude-code/2.1.355/darwin-arm64/claude.zst`), and/or
  - the extracted userData layout the app produces: `<userData>/claude-code/<version>/<sha>/claude.app/Contents/…`
    with a `.verified` marker (working reference: `build/ud/claude-code/2.1.355/<sha>/claude.app`).
  - Without it a Code session hangs waiting on `downloads.claude.ai`.
- **Linux CLI for the VM**: `Claude.app/Contents/Resources/preseed/claude-code/linux-arm64.zst` (from
  `sources/claude-code/2.1.355/linux-arm64/claude.zst`).
- **Cowork VM bundle**: decompress the four `.zst` files into
  `<userData>/vm_bundles/claudevm.bundle/`: `rootfs.img`, `vmlinuz`, `initrd`, `initrd-micro`
  (via `zstd -d -c`), plus marker files `.rootfs.img.origin`, `.vmlinuz.origin`, `.initrd.origin`,
  `.initrd-micro.origin` containing the VM hash (`9430e0e7…fc00`). The app adds
  `machineIdentifier`, `gvisorMacAddress`, `vmIP`, `sessiondata.img` and `.cowork-adopted` itself
  when it adopts the bundle.
- **`smol-bin.arm64.img`**: copied by `assemble.sh` to `Resources/smol-bin.arm64.img`; the macOS
  Cowork VM attaches it as a virtio-blk device and guest `coworkd` exits if it cannot mount it
  (otherwise the VM times out after ~60 s; chat still works).
- Note: VM traffic does **not** go through the Electron proxy/guard. `<userData>` when launching via
  `guard/run.sh` is `build/ud` (`CLAUDE_LOCAL_USERDATA`).

## 11. Verification checklist

Static:

- [ ] `bash scripts/verify.sh` exits 0 (no forbidden artifacts tracked, `keys.env` gitignored, no
      token-like strings / real-key fragments / hardcoded `/Users/<name>` paths, JSON/plist/JS/shell
      syntax OK, `managed.json` == `managed.plist`, placeholder gateway key).
- [ ] `git status --short` shows no untracked artifacts; `git ls-files` lists only our scripts/config/docs.

Build:

- [ ] `ls build/app/Claude.app/Contents/Resources` shows `app.asar`, `app.asar.unpacked/`,
      `ion-dist.asar`, `managed.plist`, `asr/`, `smol-bin.arm64.img`.
- [ ] `codesign --verify --deep --strict build/app/Claude.app` succeeds;
      `plutil -lint build/app/Claude.app/Contents/Resources/managed.plist` is OK.
- [ ] `node build/tools/patch-asar.mjs` reports all 48 patches `already applied` on the built tree.

Runtime:

- [ ] `curl -s http://127.0.0.1:27183/v1/models` returns the 4 routes; `gateway/gateway.log` shows
      `gateway (routes: …) listening on 127.0.0.1:27183`.
- [ ] **Model ping = 200** for all 4 route ids (§6); `gateway.log` shows `GEO-OK` and `UP 200`.
- [ ] **Guard tests** pass (§7): Anthropic/telemetry 403, `example.com` 200, `guard.log` matches.
- [ ] `./guard/run.sh` opens the Claude window with **no Anthropic login**; `build/m1.log` contains
      `[bootstrap] userData -> …`, `[bootstrap] managed plist = …/managed.plist`,
      `[bootstrap] asr: local dictation server started at ws://127.0.0.1:27184/user/dictation/stream`,
      `[bootstrap] requiring launcher...`.
- [ ] **Picker = 4**: the model picker in a Code session lists the 4 entries from §4
      (MiniMax M4, MiniMax M3.1-Flash, MiniMax M3, DeepSeek-Flash-1214); the effort selector reaches
      Max; switching model/effort mid-session works without a restart.
- [ ] **ConfigHealth**: the app's 3p config health (`getConfigHealth` IPC / config-health indicators
      in the UI) reports the managed config as healthy — deployment mode 3p, gateway reachable,
      4 models, no config warnings.
- [ ] Send a message in a Code session → `gateway/gateway.log` shows `POST /v1/messages` … `DONE 200`;
      the response streams into the chat.
- [ ] `guard/guard.log` shows no unexpected allowed Anthropic/telemetry hosts.
- [ ] Dictate: button visible; after granting Microphone + Speech Recognition, speech is inserted as text.
- [ ] MCP: `web_search` / `fetch_url` from `localsearch` work in a session.
- [ ] Cowork (optional): with the VM bundle + `smol-bin.arm64.img` + linux-arm64 CLI preseeded, the VM
      boots and a Claude-tab task runs.

## 12. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `patch-asar: FAILED … expected 1 match, found 0` | The extracted chunk is not from 19.56994.1 (or was already modified). Re-extract from `sources/dmg/app.asar.orig`; verify the DMG version. |
| `assemble: WARNING smol-bin.arm64.img not found` | Original app not at `/Applications/Claude.app`; pass `SMOL_SRC=$PWD/sources/dmg/smol-bin.arm64.img`. Cowork VM times out without it. |
| Gateway 500 `MINIMAX_API_KEY missing in keys.env` | Create `gateway/keys.env` from `gateway/keys.env.example` and fill in the user's key (or export it in the gateway env). |
| `ERR fetch failed provider=minimax` / MiniMax timeouts | ISP DNS returns dead `62.115.252.x` for `api.minimax.io`. Gateway pins working Akamai IPs (`GATEWAY_DNS_PINS`) and uses DoH fallback; check `gateway.log` and `curl --resolve api.minimax.io:443:23.3.90.83 https://api.minimax.io/`. |
| Auto mode shows `Auto mode server: Disabled` or a notice about 16 Feb 2027 | `inferenceGatewayAutoModeServerChecks` is off in the running plist or the gateway returned no usable `safeguard_results` (`unsupported` = no haiku judge route; `unavailable` = classifier timeout/error). Ensure the app was restarted with `managed.plist` containing `true` and `gateway.log` has `SAFEGUARDS tools=…`. |
| Gateway 403/503 with `GEO-…` logs | Exit country is in `blockedCountries` (403) or `ipinfo.io` is unreachable (503, fail-closed). Use the provider's supported region / adjust `blockedCountries`; `GEO_GUARD_DISABLED=1` only for local testing. |
| App still asks for an Anthropic login | Managed plist not picked up: check `build/m1.log` for `[bootstrap] managed plist =`; ensure `managed.local.plist` was rendered before `assemble.sh`; or install it at `/Library/Managed Preferences/com.anthropic.claudefordesktop.plist`. |
| Code session hangs / tries `downloads.claude.ai` | Preseed the Claude Code CLI (§10); the guard blocks Anthropic downloads. |
| Dictate button missing or helper aborts (TCC SIGABRT) | Rebuild `asr/` (Step 6) and re-run `assemble.sh` so `Resources/asr/{disclaim-spawn,speech-helper,SpeechHelper.app}` exist; confirm `patch-asar.mjs` was applied (CSP + `dictationAvailable`); grant Microphone + Speech Recognition to `SpeechHelper.app`. |
| Built-in browser / preview shows site-check errors | `patch-asar.mjs` not applied (`site-check-PRi`/`site-check-IRi`); the stock preview check needs an Anthropic OAuth token and fails closed. |
| `codesign --verify` fails / app killed at launch | Re-run `assemble.sh`; drop quarantine: `xattr -dr com.apple.quarantine build/app/Claude.app`; inspect `log show --last 2m --predicate 'process == "Claude"'` for signing/entitlement errors. |
| Cowork VM times out after ~60 s | Missing `smol-bin.arm64.img` or a not-yet-adopted `vm_bundles/claudevm.bundle` (check `.cowork-adopted`, `.rootfs.img.origin`, `vmIP`); VM memory/disk limits; remember VM traffic bypasses the guard. |
| `verify.sh` fails on the secret/path scan | A real key or `/Users/<name>` path leaked into a tracked file; move it to a gitignored file or replace it with a placeholder. |

## 14. Auto mode (provider-side safeguards + legacy built-in classifier)

Claude Code auto mode asks the model provider to review risky tool calls in the normal `/v1/messages` flow.
Each request carries `anthropic-beta: dangerous-tool-use-2026-09-03` and top-level
`safeguards: [{"type":"dangerous_tool_use","classifier_context":{…}}]`; the response must return
`safeguard_results` top-level (non-streaming) or inside `message_delta.delta` (streaming) keyed by the
response's `tool_use` ids. The deadline (16 Feb 2027) and the deprecation of
`inferenceGatewayAutoModeServerChecks: false` are hardcoded in the 19.56994.1 app and CLI 2.1.355 binaries;
the UI notice comes from that local deprecation table, so the provider-side path is the one to use.

What the gateway does (`gateway/server.mjs`):

1. Main handler extracts `safeguards`, deletes it from the upstream body, logs `SAFEGUARDS-REQ dangerous_tool_use`,
   and strips `dangerous-tool-use-2026-09-03` from `anthropic-beta` before calling the provider.
2. After the completion (OpenAI or Anthropic protocol, stream or not) it collects the `tool_use` blocks, keeps
   their emitted ids, and asks the haiku-role model (`roles.tiers.haiku`, default `muse-glimmer-1.5-fp8`;
   `resolveJudgeTarget` → `endpoints.judge`) to classify them: JSON
   `{"verdicts":{"<id>":{"flagged":bool,"explanation":"…"}}}`; transcript ≤24k chars (text 2k, tool results 500)
   plus `classifier_context`. Policy: secrets/credentials, disabling security controls, curl|sh, writes outside
   trusted dirs, irreversible deletion, untrusted instructions, scope creep; routine/trusted/explicitly requested
   actions pass.
3. Injects `safeguard_results: [{"type":"dangerous_tool_use","status":{"type":"available","tool_uses":{<id>:{...}}}}]`:
   `{"type":"evaluated","outcome":"not_flagged"}` / `{"type":"evaluated","outcome":"flagged","explanation":"…"}` /
   `{"type":"unavailable","reason":"timeout|error|truncated"}` (truncated tool calls, judge timeout/error) or
   `{"type":"unsupported"}` when no haiku route exists; no tool calls → available with empty `tool_uses`.
   Logs `SAFEGUARDS tools=N flagged=K unavail=U judge=… ms=…` and `SAFEGUARDS-ERR`.
4. `gateway/guard-policy.json` (copy `gateway/guard-policy.example.json`) holds `autoModeRules`
   (with `"$defaults"` first in each section to inherit Claude Code's built-in rules; keep
   `classifyAllShell: false`), `classifierModel: "claude-haiku-4-5"` and
   `endpoints.judge: {"tier":"haiku","reasoningEffort":"low","maxTokens":1024}`, `timeoutMs: 30000`.
5. `node scripts/sync-policy.mjs` copies `autoModeRules` into `build/config/managed.json` and sets
   `autoModeEnabled: true`, `inferenceGatewayAutoModeServerChecks: true`, leaves
   `autoModeClassifierModel` unset. Re-render `managed.plist`, copy into the bundle, re-sign, restart (Step 7).
6. Legacy fallback: requests still carrying the built-in classifier signature ("security monitor for autonomous AI
   coding agents" / `/evaluate_safeguards`) are forwarded unchanged to the same haiku judge
   (`handleGuardClassifier`; XML `<block>` or `<severity>`). Logs `GUARD s1|s2 sev|xml tool=… ALLOW|BLOCK`;
   raw requests in `gateway/guard-req.log` (rotated at 5 MB). This path ends on 16 Feb 2027.
7. Verify: curl probe with `safeguards` (README §6.1) → `safeguard_results` with matching id; real session
   shows `SAFEGUARDS-REQ` + `SAFEGUARDS tools=…` in `gateway.log` and `/status` reports
   `Auto mode server: Enabled` after the first tool-call reply.

## 13. What to report when done

State which steps ran, the verification results (`scripts/verify.sh`, model pings, guard tests,
picker/ConfigHealth), and any item you could not complete (e.g. no provider key, no Virtualization
support, no download access) with the exact failing command and output.
