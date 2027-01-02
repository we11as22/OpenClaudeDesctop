# OpenClaudeDesctop

A local, third-party-inference (**3p**) repack of **Claude Desktop 19.56994.1** for Apple Silicon Macs: built from your own copy of Anthropic's DMG on stock **Electron 45.8.2**, wired to a local Anthropic-compatible gateway, with no Anthropic account required. In practice it turns Claude Desktop into a full local "Claude Code desktop": Code sessions, your own models, local web search, local dictation, built-in browser and computer use, iOS Simulator / Android Emulator control, and offline artifact libraries.

This repository contains **only our own scripts, configuration templates, gateway/guard code and documentation**. Anthropic's application code and binaries are **not** included — see [Legal notice](#legal-notice).

> **Coding agents:** follow [AGENTS.md](AGENTS.md) — it is the ordered runbook with exact commands, checkpoints and failure handling.  
> **Deep details:** [docs/REFERENCE.md](docs/REFERENCE.md) (managed config, patches, gateway, guard, auto mode, features, troubleshooting).  
> **Design notes / research log:** [PLAN.md](PLAN.md) (Russian).

**Versions drift.** Pinned numbers below (Desktop 19.56994.1, Electron 45.8.2, CLI 2.1.355, VM hash `9430e0e7…fc00`) are the verified example this recipe was built with, not eternal pins. After preparing a DMG run `bash scripts/resolve-versions.sh`; it derives `APP_VERSION`, `ELECTRON_VERSION`, `VM_HASH`, `CLI_VER` into `sources/versions.env`, and `scripts/download-sources.sh` downloads those versions. The bundle patches in `build/tools/patch-asar.mjs` are anchored to 19.56994.1 minified code: on another version re-extract `app.asar`, run the patcher (it reports which anchor no longer matches) and update the `find`/`replaced` snippets.

## What you get

- **Repacked app** `build/app/Claude.app`: stock Electron renamed to `Claude.app`, stock Electron `Info.plist` merged with the original's usage strings and icons, a fresh `app.asar` built from the original app plus our `bootstrap.js`, 48 anchored bundle patches, the original `ion-dist.asar` webview (optionally with the Artifacts empty-state patch), ad-hoc signed with reduced entitlements.
- **3p mode without an Anthropic account**: managed plist (`deploymentMode: "3p"`) points the app at a local Anthropic-compatible gateway (`http://127.0.0.1:27183`); bootstrap disables telemetry/update switches, isolates the profile under `build/ud-3p`, and starts local services.
- **Local gateway** (`gateway/server.mjs`): Anthropic Messages, OpenAI Chat Completions and OpenAI Responses passthrough with model routing from `providers.json`, SSE streaming, `/v1/models` discovery, roles/tiers, per-provider geo guard, local auto-mode classifier and provider-side safeguards, hot reload. It also rewrites Claude Code compaction into **3 parallel summary parts** (mirrors Claude Code 2.1.333+; per-provider compact routes/effort via `GATEWAY_COMPACT_ROUTES` / `GATEWAY_COMPACT_EFFORT`) because the 3p host disables the CLI's GrowthBook flags.
- **Network guard** (`guard/guard.mjs` + `run.sh` / `launch-app.sh`): local HTTP(S) proxy that launches the app behind it and denies Anthropic/telemetry hosts.
- **Local dictation** (`asr/`): macOS on-device speech recognition helper (SpeechAnalyzer + DictationTranscriber, same models as system Dictation) speaking the `claude.dictation.v1` WebSocket protocol on loopback.
- **Local web search** (`search/`): stdio MCP server (`localsearch`) with `web_search` and `fetch_url`.
- **Local GitHub MCP** (`github/`): read-only, token-efficient GitHub tools (search repos/code, tree, line-range file reads, commits, issues, PRs) for your own token (env, `github/token.txt` or `gh auth token`); added via the profile `claude_desktop_config.json`, see [github/README.md](github/README.md).
- **Offline artifact libraries**: `scripts/fetch-offline-assets.mjs` downloads 118 third-party browser libraries (jQuery, lodash, ECharts, pdf.js, KaTeX, Leaflet, MathJax, Pyodide, Tailwind, TF.js, ...) plus 40 Google Fonts files for the Design font picker into `resources/frame/libs` and `resources/frame/runtime/_runtime`, served locally by the `/libs` route patches.
- **iOS Simulator / Android Emulator from the chat** (Code sessions): stock app-hosted MCP tools `Claude Code iOS Simulator` / `Claude Code Android Emulator`, enabled by `iosSimulatorEnabled: true` in managed config; tested end-to-end (boot device, install/launch app, screenshot).
- **Desktop computer use**: works after the two macOS grants described in [First run](#first-run-permissions) (System & App Protection Override + Screen Recording). Built-in browser computer use needs no extra grants.
- **Helper scripts**: `prepare-dmg.sh`, `resolve-versions.sh`, `download-sources.sh`, `fetch-offline-assets.mjs`, `apply-config.sh`, `sync-policy.mjs`, `verify.sh` — the whole setup is script-driven and checkable.

## Repository layout

| Path | Purpose |
|---|---|
| `README.md` | This step-by-step guide |
| `AGENTS.md` | Agent runbook: ordered commands, checkpoints, failure handling |
| `docs/REFERENCE.md` | Deep reference: managed config, patches, gateway, guard, auto mode, features, troubleshooting |
| `PLAN.md` | Design notes / research log (Russian) |
| `scripts/` | `prepare-dmg.sh`, `resolve-versions.sh`, `download-sources.sh`, `fetch-offline-assets.mjs`, `apply-config.sh`, `sync-policy.mjs`, `verify.sh`, `install-native.sh` |
| `build/assemble.sh`, `build/entitlements.plist` | Build `build/app/Claude.app` and ad-hoc sign it |
| `build/config/managed.{json,plist}` | Managed 3p config templates (tracked; placeholders) |
| `build/tools/` | `pack.mjs` (`@electron/asar`), `patch-asar.mjs` (48 idempotent patches), `patch-ion-dist.mjs` (Artifacts empty state) |
| `build/asar-src/` | Tracked overlay only: `bootstrap.js` and `package.json` |
| `gateway/` | `server.mjs`, `responses-ws.mjs`, `geo-guard.mjs`, `providers.json`, `keys.env.example`, `openai-plan-auth.mjs`, `guard-policy.example.json` |
| `guard/` | `guard.mjs`, `run.sh` (direct launch), `launch-app.sh` (LaunchServices/TCC launch), `launcher.c`, `README.md`, optional pf firewall: `firewall-ai-block.mjs` + `firewall-ai-block-install.sh` |
| `search/` | `search-mcp.mjs` (stdio MCP `localsearch`), `search.mjs` (optional HTTP shim), `README.md` |
| `github/` | `github-mcp.mjs` (read-only, token-efficient GitHub MCP; 10 tools), `README.md` |
| `asr/` | `speech-helper.swift`, `dictation-server.cjs`, `helper-Info.plist`, `disclaim-spawn.c`, `mock-helper.cjs`, `test-client.cjs` |
| `DOWNLOADS.sha256` | SHA-256 for the files that live under `sources/` |
| `LICENSE` | `MIT + NO CLAUDE License (MITNC-1.0)` — modified MIT with a no-Anthropic exclusion |

## Requirements

- Apple Silicon Mac (arm64), macOS 26 recommended (macOS 26+ for the dictation helper; Apple Virtualization only if you want Cowork VM tasks).
- Xcode Command Line Tools: `swiftc`, `clang`, `codesign`, `ditto`, `python3`, `plutil`, `hdiutil` (`xcode-select --install`).
- Node.js >= 22 with `npm`/`npx`. `zstd` (`brew install zstd`) is useful for inspecting VM images.
- ~20 GB free disk for the downloads, extracted tree, app bundle and VM disk.
- A legitimately obtained copy of **Claude Desktop 19.56994.1** (arm64), e.g. `~/Downloads/Claude.dmg` from `https://claude.ai/download`.
- Your provider API key (MiniMax by default). Everything except real model calls works without it.
- Optional: Xcode + an iOS Simulator runtime (for the iOS Simulator tools); Android SDK + an AVD (for the Android Emulator tools).

## Quick start

```bash
# 1. DMG pieces  -> sources/dmg/           (app.asar, ion-dist.asar, Helpers, entitlements, smol-bin, icons)
bash scripts/prepare-dmg.sh ~/Downloads/Claude.dmg

# 2. versions + companion downloads       (Electron, Claude Code CLI x2, VM bundle)
bash scripts/resolve-versions.sh
bash scripts/download-sources.sh                 # add --skip-vm for Code-only (no Cowork VM)

# 3. extract, add offline assets, patch, repack
npm --prefix build/tools install
rm -rf build/asar-src-app && mkdir -p build/asar-src-app
build/tools/node_modules/.bin/asar extract sources/dmg/app.asar.orig build/asar-src-app
cp build/asar-src/bootstrap.js build/asar-src/package.json build/asar-src-app/
cp -R sources/dmg/app.asar.unpacked/. build/asar-src-app/
node scripts/fetch-offline-assets.mjs            # optional but recommended (offline /libs + Design fonts)
node build/tools/patch-asar.mjs                  # 48 patches; exits 1 if an anchor does not match
rm -rf build/asar-src-app/compile-cache
ASAR_SRC="$PWD/build/asar-src-app" node build/tools/pack.mjs

# 3b. optional ion-dist patch (Artifacts empty state)
rm -rf build/ion-dist-src && build/tools/node_modules/.bin/asar extract sources/dmg/ion-dist.asar.orig build/ion-dist-src
node build/tools/patch-ion-dist.mjs build/ion-dist-src
build/tools/node_modules/.bin/asar pack build/ion-dist-src build/ion-dist.asar

# 4. managed config + auto-mode policy (edit templates first if needed)
cp gateway/guard-policy.example.json gateway/guard-policy.json
node scripts/sync-policy.mjs
bash scripts/apply-config.sh

# 5. optional: local dictation helper (skip if you set dictationEnabled:false)
( cd asr && swiftc -O -parse-as-library -framework Speech -framework AVFoundation -framework CoreMedia -o speech-helper speech-helper.swift \
  && clang -O2 -Wl,-undefined,dynamic_lookup -o disclaim-spawn disclaim-spawn.c \
  && mkdir -p SpeechHelper.app/Contents/MacOS \
  && cp helper-Info.plist SpeechHelper.app/Contents/Info.plist \
  && plutil -insert CFBundleInfoDictionaryVersion -string 6.0 SpeechHelper.app/Contents/Info.plist \
  && plutil -insert CFBundleVersion -string 1 SpeechHelper.app/Contents/Info.plist \
  && plutil -insert LSMinimumSystemVersion -string 13.0 SpeechHelper.app/Contents/Info.plist \
  && cp speech-helper SpeechHelper.app/Contents/MacOS/speech-helper \
  && codesign --force --sign - --identifier com.anthropic.claudefordesktop.local-asr-helper SpeechHelper.app )

# 6. assemble and ad-hoc sign
bash build/assemble.sh

# 7. provider key (gitignored), then launch (starts gateway + guard and opens Claude.app)
cp gateway/keys.env.example gateway/keys.env      # put MINIMAX_API_KEY=... (or your provider's key)
./guard/launch-app.sh
```

Then verify: `bash scripts/verify.sh` plus the manual checklist in [docs/REFERENCE.md](docs/REFERENCE.md#8-verification-checklist) (or the short one below).

## 1. Prepare the Claude Desktop DMG

Download the arm64 DMG from `https://claude.ai/download` and run:

```bash
bash scripts/prepare-dmg.sh ~/Downloads/Claude.dmg
```

It mounts the DMG read-only and copies into `sources/dmg/` (gitignored): `Info.plist`, `app.asar.orig`, `ion-dist.asar.orig`, `app.asar.unpacked/` (the native binaries), `Helpers/`, `entitlements/Claude.entitlements.plist`, `smol-bin.arm64.img`, `electron.icns`/`Assets.car`/`TrayIconTemplate*.png`, and `ElectronFramework-Info.plist` (so the Electron version can be read later).

## 2. Companion downloads (not in this repo)

`bash scripts/resolve-versions.sh` reads the DMG pieces and writes `sources/versions.env`; `bash scripts/download-sources.sh` fetches and checksums the files below (it also unzips Electron into `build/electron-extracted`):

| Component | Destination under `sources/` | Source |
|---|---|---|
| Electron 45.8.2 darwin-arm64 | `electron/electron-v45.8.2-darwin-arm64.zip` | `https://github.com/electron/electron/releases/download/v45.8.2/electron-v45.8.2-darwin-arm64.zip` |
| Claude Code CLI 2.1.355 (Code sessions, host) | `claude-code/2.1.355/darwin-arm64/claude.zst` | `https://downloads.claude.ai/claude-code-releases/2.1.355/darwin-arm64/claude.zst` |
| Claude Code CLI 2.1.355 (Cowork VM) | `claude-code/2.1.355/linux-arm64/claude.zst` | `https://downloads.claude.ai/claude-code-releases/2.1.355/linux-arm64/claude.zst` |
| VM hash lookup | — | `https://downloads.claude.ai/releases/darwin/universal/19.56994.1/vm_hash` → `9430e0e7c16654c4944a5c333c49c2909fb8fc00` |
| Cowork VM bundle (`rootfs.img.zst`, `vmlinuz.zst`, `initrd.zst`, `initrd-micro.zst`) | `vm-bundle/9430e0e7c16654c4944a5c333c49c2909fb8fc00/` | `https://downloads.claude.ai/vms/linux/arm64/9430e0e7c16654c4944a5c333c49c2909fb8fc00/<file>` |
| `claude-ssh.zst` (optional SSH sessions) | `claude-ssh/b1ed95ffed62b0c8bc4407649cafdd5df48a5df8/darwin-arm64/claude-ssh.zst` | `https://downloads.claude.ai/claude-ssh-releases/b1ed95ffed62b0c8bc4407649cafdd5df48a5df8/darwin-arm64/claude-ssh.zst` |

**Pin the CLI version the app expects.** `resolve-versions.sh` falls back to the latest published CLI when it cannot read a pin yet; for Claude Desktop 19.56994.1 the expected version is **2.1.355**. After extracting `app.asar` (Step 3) you can verify the pin in its embedded manifest; if `versions.env` got a newer version, re-run with `CLI_VER=2.1.355 bash scripts/download-sources.sh`.

SHA-256 of the pinned example files are in `DOWNLOADS.sha256` (`cd sources && shasum -a 256 -c ../DOWNLOADS.sha256`). If you use a newer Desktop version, `resolve-versions.sh` derives different versions/hashes; refresh `DOWNLOADS.sha256` for the new files. `download-sources.sh --skip-vm` skips the 1.3 GB VM bundle if you only need Code sessions; without the VM, Claude-tab (Cowork) tasks that need the VM will not run.

## 3. Extract, add offline assets, patch, repack

The commands are in [Quick start](#quick-start). Notes:

- The tracked `build/asar-src/` holds **only** the overlay (`bootstrap.js`, `package.json`). The extracted tree lives in gitignored `build/asar-src-app/`.
- `node scripts/fetch-offline-assets.mjs` (optional, ~41 MB) fills `resources/frame/libs/` (118 third-party libs, incl. `libs/vendor/*`, `libs/imagine/*`, `libs/fonts/*`) and `resources/frame/runtime/_runtime/` (40 Google Fonts woff2 for the Design font picker) directly in `build/asar-src-app/`, copying the two AnthropicSerif woff2 files from the app's own runtime. Every file is SHA-256 verified. `libs/imagine/ui-cards-22/ui-cards.mjs` is not on a public CDN — copy it from a working repack if you want the Imagine cards widget.
- `node build/tools/patch-asar.mjs [tree]` applies **48** anchored, idempotent patches to `.vite/build/index.chunk-hq0lnea9.js`, `managedConfigSchemas.js`, `frame-local-worker/frameLocalWorker.js`, `index.chunk-gdmpmvw5.js` and `resources/frame/types/design/artifact-type/app.js` (details: [docs/REFERENCE.md](docs/REFERENCE.md)). It exits 1 if any anchor does not match. Delete `build/asar-src-app/compile-cache/` before repacking so V8 bytecode caches cannot shadow patched JS.
- `ASAR_SRC="$PWD/build/asar-src-app" node build/tools/pack.mjs` writes `build/app.asar` + `build/app.asar.unpacked` (unpacks `*.node`, `*.dylib`, `spawn-helper`, `github-mcp-server`).
- The ion-dist patch (`build/tools/patch-ion-dist.mjs`) fixes the Artifacts gallery empty state; `assemble.sh` prefers `build/ion-dist.asar` when present, otherwise copies the original.

## 4. Managed config and auto-mode policy

- `build/config/managed.json` / `managed.plist` are tracked **templates** with placeholders (`/ABSOLUTE/PATH/TO/OpenClaudeDesctop`, `YOUR_LOCAL_GATEWAY_KEY`, `node`). `bash scripts/apply-config.sh` renders gitignored `build/config/managed.local.json` + `managed.local.plist` (repo root, optional `LOCAL_GATEWAY_KEY`, `SEARCH_NODE`). Edit the template, then re-run it.
- `allowedEgressHosts: ["*"]` in `managed.json` gives Code-session Bash normal network access (ssh/scp/curl/git). It is Claude Code's tool-egress allowlist: without it the Bash sandbox is fail-closed with an empty allowlist and blocks all network in Bash, and a narrow list also restricts the built-in browser/preview egress to those hosts. Prefer `["*"]` unless you intentionally want an org-style allowlist.
- `gateway/guard-policy.json` (copy from `gateway/guard-policy.example.json`) holds `autoModeRules` (environment / allow / soft_deny / hard_deny), the judge tier and classifier model. `node scripts/sync-policy.mjs` copies `autoModeRules`, enables `autoModeEnabled` + `inferenceGatewayAutoModeServerChecks`, and rewrites `build/config/managed.plist` from `managed.json`. Then re-run `apply-config.sh` and `assemble.sh` so the app bundle picks it up (this re-signs the app).
- The exact working 3p config keys and every patch are listed in [docs/REFERENCE.md](docs/REFERENCE.md).

## 5. Local dictation helper (optional)

See the build block in Quick start (or [docs/REFERENCE.md](docs/REFERENCE.md) for the protocol test and TCC notes). Built outputs (`asr/speech-helper`, `asr/disclaim-spawn`, `asr/SpeechHelper.app`) are gitignored. If you skip the build, remove `dictationEnabled` or set it `false` in `build/config/managed.json` before `apply-config.sh` / `assemble.sh`.

## 6. Assemble and sign

```bash
bash build/assemble.sh
```

`assemble.sh` copies `Electron.app` → `build/app/Claude.app`, renames the four Helper bundles/ids, renames the executable to `Claude`, rebuilds `Info.plist` and `entitlements.plist` from the DMG originals (drops team-bound keys, adds `disable-library-validation`), copies `app.asar`, `app.asar.unpacked`, `ion-dist.asar` (patched if built), `managed.local.plist` (or the template), `asr/`, `sources/dmg/Helpers/`, icons and `smol-bin.arm64.img` (from `sources/dmg/` or `/Applications/Claude.app`), fixes `spawn-helper` permissions, ad-hoc signs with `--options runtime --entitlements build/entitlements.plist --sign -` and verifies. No Developer ID or certificate is needed. If Gatekeeper quarantine appears: `xattr -dr com.apple.quarantine build/app/Claude.app`.

## 7. Gateway and provider keys

```bash
cp gateway/keys.env.example gateway/keys.env      # gitignored; fill MINIMAX_API_KEY (and others you use)
```

- `gateway/providers.json` defines `providers` (Anthropic-compatible or `protocol: "openai"` / `"responses"`), `routes` (model ids served by `/v1/models`), `roles.tiers` (opus/sonnet/haiku fallback chains) and `policies`. The gateway reloads `providers.json` on mtime change; a bad edit keeps the last good config.
- The gateway does not validate inbound `Authorization`; the placeholder key in managed config is fine (it never leaves the machine). It listens on `127.0.0.1:27183` only.
- Smoke test: `curl -s http://127.0.0.1:27183/v1/models` lists your routes; `gateway/gateway.log` logs requests and routes.
- Optional: OpenAI "Sign in with ChatGPT" provider (`openai-plan`) — see [docs/REFERENCE.md](docs/REFERENCE.md) (section 2).

## 8. Launch

Two ways:

- `./guard/launch-app.sh` — starts the gateway (if not listening) and the network guard, then opens `build/app/Claude.app` through LaunchServices (`open -a`). **Use this for everyday use**: macOS TCC attributes Microphone/Speech/Screen Recording/Accessibility to `Claude.app` itself rather than to the terminal.
- `./guard/run.sh [args]` — starts the guard and execs the app binary directly behind the proxy (useful for logs; TCC responsibility falls on the caller).

Both pass `--proxy-server=http://127.0.0.1:18888`, keep loopback (gateway, dictation, search) out of the proxy, and add `--proxy-bypass-list` for internal corporate domains (`*.alfaintra.net`, `*.alfabank.ru`) — the built-in browser needs those to connect directly, otherwise its private-document check sees the proxy's 127.0.0.1 and blocks CSS/JS subresources (`Blocked subresource to private-resolving host`). `guard/run.sh` uses `build/ud` as the profile; `guard/launch-app.sh` uses `build/ud-3p` (`CLAUDE_LOCAL_USERDATA` overrides both) so the profiles stay isolated from a real `~/Library/Application Support/Claude`. Optional Dock app: compile `guard/launcher.c` as `/Applications/Claude Code.app` (see the comment at the top of the file) so you can launch from Spotlight and keep TCC attribution to `Claude.app`.

## 9. Ban-safety for ChatGPT/OpenAI and Grok (optional guards)

Nothing here is required for local-only providers (MiniMax/DeepSeek with `blockedCountries: []`). These
layers protect against provider region/ban heuristics and telemetry leaks when you route to
OpenAI/ChatGPT-plan or xAI/Grok:

1. **Gateway geo guard** (`gateway/providers.json` → `blockedCountries`): the exit-IP country is kept in
a small TTL cache (`geo.cacheTtlSec`; openai-plan: 300 s) shared by the gateway and the OpenAI-plan auth
CLI via `gateway/geo-guard.mjs`. A cache hit reuses the country with no network lookup; on a miss the
country is fetched from `geo.endpoints` — a round-robin list of free geo services (`api.country.is`,
`ipwho.is`, `get.geojs.io`, `ident.me`, `ipinfo.io`) with fallback to the next one on error/429 and
single-flight for parallel requests — and stored in the cache. The gateway refuses with HTTP 403 when
the country is blocked; if every endpoint fails on an expired cache, it returns HTTP 503 (fail-closed).
Egress enforcement (OpenAI/xAI only via a VPN tunnel) is left to the system firewall below; the gateway
does not inspect routes. Test with `GEO_GUARD_MOCK_COUNTRY=DE` or `GEO_GUARD_DISABLED=1` (local
testing only).
2. **Network guard** (always on behind `guard/launch-app.sh` / `run.sh`): blocks Anthropic API/auth,
`*.claude.ai` downloads, Sentry/Datadog/Statsig/feature-gates/GrowthBook telemetry and
`storage.googleapis.com`; every allowed/denied host is logged to `guard/guard.log`. Override the
deny list with `GUARD_DENY=...`; strict allowlist mode: `GUARD_MODE=allowlist GUARD_ALLOW=...`.
3. **Optional macOS pf firewall** (`guard/firewall-ai-block.mjs` +
`guard/firewall-ai-block-install.sh`, needs `sudo` only when you want this): installs pf anchor
`oap/ai-block` and LaunchDaemon `local.oap.ai-firewall`, which resolves OpenAI/xAI hosts
(`api.openai.com`, `auth.openai.com`, `chatgpt.com`, `api.grok.com`, `api.x.ai`, ...; only
Cloudflare-range IPs accepted) and allows outbound traffic to those IPs **only on the interface
currently carrying the default route, if it is a `utunN` tunnel** (for example Happ; a corporate
VPN with split routes and no default gets no pass rule) while dropping direct egress to them on
Wi-Fi/Ethernet and every other interface. When the default route is not a tunnel (VPN off), the
anchor has no pass rule at all (fail-closed). The daemon refreshes the anchor and IP tables
every 60 s, keeping old valid IPs.

```bash
sudo bash guard/firewall-ai-block-install.sh     # install (optional)
sudo pfctl -a oap/ai-block -s rules | head      # verify rules
sudo pfctl -a oap/ai-block -t oap_ai_v4 -T show # verify resolved IPs
```

To undo the firewall: `sudo launchctl bootout system/local.oap.ai-firewall`; remove
`/Library/LaunchDaemons/local.oap.ai-firewall.plist`, `/usr/local/libexec/oap-ai-firewall.mjs` and
`/etc/pf.anchors/oap-ai-block`; restore `/etc/pf.conf.oap-backup` → `/etc/pf.conf`; then
`sudo pfctl -f /etc/pf.conf`.

## First run: permissions

1. **Keychain**: after signing (or re-signing) macOS may ask to access the `Claude Safe Storage` keychain item — click **Allow / Always Allow**. Alternatively delete the stale item first: `security delete-generic-password -s "Claude Safe Storage"`.
2. **No Anthropic login**: the app should open directly into 3p mode with your gateway models in the picker (`build/m1.log` or the app log shows `[bootstrap] userData -> …`, `managed plist = …/managed.plist`).
3. **Computer use (desktop apps)**: in a Code session the app shows a "Claude wants to use your computer" card; grant for the real `Claude.app` (`com.anthropic.claudefordesktop`):
   - **Privacy & Security → System & App Protection Override**: `+` → add `build/app/Claude.app` → click **Override System Protections** (not "Choose Apps") → Touch ID/password.
   - **Privacy & Security → Screen & System Audio Recording**: enable `Claude`.
   Then press **Continue** in the card. These grants are bound to the ad-hoc signature: **after re-signing `Claude.app` they must be made again**. The built-in browser's computer use works without these grants.
4. **Dictation**: on first Dictate, allow Microphone + Speech Recognition for `SpeechHelper.app`.
5. **iOS Simulator** (optional): install Xcode + an iOS runtime (`xcodebuild -downloadPlatform iOS`), create devices in Xcode → Devices and Simulators.
6. **Android Emulator** (optional): JDK 17, Android SDK cmdline-tools, `platform-tools`, `emulator` and an arm64 system image under `~/Library/Android/sdk`; create an AVD (e.g. `Pixel_10`); make `adb`/`emulator` available on `PATH`.
7. **Web search**: the local `localsearch` MCP (`web_search`, `fetch_url`) is wired by managed config. Project **main chats** in Projects Beta are coordinators with a reduced tool set (no shell/web) — ask them to start a thread, or use a regular chat/Code session, to get the full tool set.

## Native install (app in /Applications, services under launchd)

To make the repack behave like a normal installation (Spotlight/Dock launch, standard profile path,
services start at login):

```bash
# quit Claude.app first
bash scripts/install-native.sh --migrate-profile      # first time: migrate build/ud-3p -> profile
# later rebuilds: bash scripts/install-native.sh --replace-app
open -a Claude                                       # or Spotlight / Dock
```

`install-native.sh` copies `build/app/Claude.app` → `/Applications/Claude.app` (same ad-hoc
signature, no re-sign), puts the profile at `~/Library/Application Support/ClaudeLocal-3p`
(`--migrate-profile` backs up an existing profile and copies `build/ud-3p`), and writes three user
LaunchAgents to `~/Library/LaunchAgents/`:

- `local.oap.claude-gateway` — runs `gateway/server.mjs` (port 27183, `KeepAlive`);
- `local.oap.claude-guard` — runs `guard/guard.mjs` in `GUARD_MODE=allow-with-denylist` (port 18888, `KeepAlive`);
- `local.oap.claude-env` — `launchctl setenv CLAUDE_LOCAL_MODEL_CONTEXT_MAP …` from `providers.json`
  at login (so custom model context windows work without the launcher env).

`bootstrap.js` already defaults `--proxy-server=http://127.0.0.1:18888`, reads
`Resources/managed.plist` and `Resources/asr` from its own bundle, so the app launched from
`/Applications` needs no terminal. The support scripts/config stay in this repo
(`claude-desktop-local/gateway|guard` or the repo root if you built in place); the LaunchAgents
point there. Logs: `~/Library/Application Support/ClaudeLocal/logs-3p/main.log`, `gateway/gateway.log`,
`guard/guard.log` (rotate to `.1` at 10 MiB; under launchd stdout files keep only stderr/crashes).
Settings: `GATEWAY_LOG=off` / `GUARD_LOG=off`, `GATEWAY_LOG_MAX_BYTES` / `GUARD_LOG_MAX_BYTES`; for
LaunchAgents pass `OAP_LOG_DIR=/tmp/oap-logs`, `OAP_LOG_DISABLED=1` or `OAP_LOG_MAX_BYTES=…` to
`scripts/install-native.sh`. To undo: `launchctl bootout
gui/$(id -u)/local.oap.claude-{gateway,guard,env}`, remove the three plists, delete
`/Applications/Claude.app` (profile stays in `~/Library/Application Support/ClaudeLocal-3p`).

## Verification

```bash
bash scripts/verify.sh          # static hygiene: no tracked artifacts, keys gitignored, no secrets/paths, syntax, managed.json == managed.plist, placeholder key
```

Runtime checklist: [docs/REFERENCE.md §8](docs/REFERENCE.md#8-verification-checklist). The essentials:

- [ ] `curl -s http://127.0.0.1:27183/v1/models` lists your routes; a test prompt in a Code session streams an answer and logs `DONE 200`.
- [ ] Guard: `curl -x http://127.0.0.1:18888 https://api.anthropic.com/` → 403, `https://example.com/` → 200; `guard/guard.log` shows both.
- [ ] The window opens without an Anthropic login; model picker and effort menu reflect `providers.json`.
- [ ] `bash scripts/verify.sh` is green; `node build/tools/patch-asar.mjs <tree>` reports all 48 patches `already applied`.
- [ ] Optional: Dictate inserts text; `web_search` works in a Code session; iOS/Android device tools attach after the consent card; desktop computer use works after the two macOS grants.

## Updating Claude Desktop

1. Get the new DMG, `bash scripts/prepare-dmg.sh <path>`.
2. `bash scripts/resolve-versions.sh` and re-download companion pieces (`bash scripts/download-sources.sh --skip-vm` etc. as needed).
3. Re-extract `app.asar`, re-run `scripts/fetch-offline-assets.mjs`, then `node build/tools/patch-asar.mjs` — fix any anchor it reports as missing.
4. Re-run `apply-config.sh`, `assemble.sh`, `verify.sh`; pipe/ion-dist patches may need re-anchoring as well.
5. Re-signing changes the code signature → re-grant Computer Use permissions and keychain access.

## Security, secrets and repository hygiene

- **Never commit**: Anthropic binaries/DMG contents (`sources/`, `build/app/`, `build/asar-src-app/`, `app.asar`, `ion-dist.asar`, `Helpers/`, `app.asar.unpacked/`, `smol-bin.arm64.img`, `claude.zst`, VM images, Electron zip), `gateway/keys.env`, `gateway/openai-plan-auth.json`, logs/pids, `build/config/managed.local.*`, `build/ud*`, `node_modules/`. `.gitignore` covers them; `scripts/verify.sh` fails if any becomes tracked.
- Rotate/never share provider keys; keys live only in `gateway/keys.env` and real process env overrides it.
- `scripts/verify.sh` also rejects token-like strings and hardcoded `/Users/<name>` paths in tracked files.

## Legal notice

- **Not affiliated with, endorsed by, or supported by Anthropic.**
- **License:** [`MIT + NO CLAUDE License (MITNC-1.0)`](LICENSE) — a modified MIT license with a no-Anthropic exclusion; not OSI-approved.
- **What is in this repo:** our own scripts, configuration templates, gateway, network guard, local web-search MCP, dictation helper and docs.
- **What is NOT in this repo, on purpose:** the Claude Desktop DMG, `app.asar`, `ion-dist.asar`, extracted Anthropic JavaScript/WebView snapshot, `Helpers`, native addons (`*.node`, `spawn-helper`, `github-mcp-server`, MSAL libraries), `smol-bin.arm64.img`, Claude Code CLI (`claude.zst`), Cowork VM images and the Electron zip. You download them yourself from Anthropic's and Electron's distribution points; they stay local under gitignored `sources/` and `build/`.
- **Uploading Anthropic's proprietary code or binaries to GitHub is copyright infringement** and is routinely taken down via DMCA. `.gitignore` and `scripts/verify.sh` keep them out of git. For private local use only, with a legitimately obtained copy of Claude Desktop; you are responsible for complying with Anthropic's terms and applicable law. Provided "as is", without warranty.

## Links

- Claude Desktop download: `https://claude.ai/download`
- Electron releases: `https://github.com/electron/electron/releases`
- Anthropic release endpoints used by the app: `https://downloads.claude.ai/claude-code-releases/`, `https://downloads.claude.ai/releases/darwin/universal/<version>/vm_hash`, `https://downloads.claude.ai/vms/linux/arm64/<vm-hash>/`
- Deep details: [docs/REFERENCE.md](docs/REFERENCE.md) · Agent runbook: [AGENTS.md](AGENTS.md) · Research notes: [PLAN.md](PLAN.md)
