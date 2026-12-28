# OpenClaudeDesctop

A public, **agent-followable setup recipe** for a local, third-party-inference (3p) repack of **Claude Desktop 19.56994.1** (macOS arm64 / Apple Silicon) on top of stock **Electron 45.8.2**, wired to your own Anthropic-compatible gateway.

This repository contains **only our own glue code, configuration templates and instructions**. Anthropic's application code and binaries are **not** included and must never be committed — see [Legal notice](#legal-notice).

> Coding agents: start with [AGENTS.md](AGENTS.md) — it turns this README into an ordered runbook with checkpoints, verification and pitfalls.

> **Versions and hashes in this repo are verified examples, not eternal pins.** Claude Desktop, Electron, the Claude Code CLI and the Cowork VM bundle change with every release (the docs were tested with Desktop 19.56994.1 / CLI 2.1.355). Before starting on your DMG run `bash scripts/resolve-versions.sh` and `source sources/versions.env`; it derives APP_VERSION / ELECTRON_VERSION / VM_HASH / CLI_VER from your own DMG and the official manifests and writes `sources/versions.env`. Re-run it after every update, refresh `DOWNLOADS.sha256` for the new files, and re-check the anchors in `build/tools/patch-asar.mjs` (they are version-specific; the script reports which anchor no longer matches). The auto-mode classifier wire format has already changed once (XML `<block>` -> severity `<severity>N</severity>`); `gateway/server.mjs` handles both by inspecting the classifier prompt, and `gateway/guard-req.log` lets you re-capture the current one.

## Contents

- [Legal notice](#legal-notice)
- [What you get](#what-you-get)
- [Repository layout](#repository-layout)
- [Requirements](#requirements)
- [1. Downloads (not in this repo)](#1-downloads-not-in-this-repo)
- [2. Build the repacked app](#2-build-the-repacked-app)
- [3. Local gateway](#3-local-gateway)
- [4. Run the app behind the network guard](#4-run-the-app-behind-the-network-guard)
- [5. Web search MCP](#5-web-search-mcp)
- [6. Managed config reference](#6-managed-config-reference)
- [7. Feature notes](#7-feature-notes-dictation-terminal-computer-use-browser-cowork)
- [8. Verification checklist](#8-verification-checklist)
- [9. Troubleshooting](#9-troubleshooting)
- [10. Secrets and repository hygiene](#10-secrets-and-repository-hygiene)
- [Reference links](#reference-links)

## Legal notice

- **Not affiliated with, endorsed by, or supported by Anthropic.**
- **License:** [`MIT + NO CLAUDE License (MITNC-1.0)`](LICENSE) — a modified MIT license with a no-Anthropic exclusion (Anthropic, PBC, its affiliates and Claude-branded crawlers/training/evaluation pipelines receive no rights). It is **not an OSI-approved** open-source license; see [LICENSE](LICENSE).
- **What is in this repo:** our own scripts (repack, launch, managed config), a local Anthropic-compatible gateway, a network guard, a local web-search MCP server, a local on-device dictation helper, and documentation.
- **What is NOT in this repo, on purpose:** the Claude Desktop DMG, `app.asar`, `ion-dist.asar`, the extracted Anthropic JavaScript/WebView snapshot, Anthropic `Helpers`, native addons (`*.node`, `spawn-helper`, `github-mcp-server`, MSAL libraries), `smol-bin.arm64.img`, the Claude Code CLI binary (`claude.zst`), the Cowork VM bundle (`rootfs.img.zst`, `vmlinuz.zst`, `initrd*.zst`), and the Electron distribution zip.
- You download those **yourself** from Anthropic's and Electron's distribution points (see [Downloads](#1-downloads-not-in-this-repo)). They stay local under the gitignored `sources/` and `build/` directories.
- **Uploading Anthropic's proprietary code or binaries (app.asar, ion-dist.asar, the extracted snapshot, DMG contents, CLI or VM images) to GitHub is copyright infringement and is routinely taken down via DMCA.** Keep them out of git. `.gitignore` enforces this, and `scripts/verify.sh` fails if any such file becomes tracked.
- For **private, local use only**, with a legitimately obtained copy of Claude Desktop. You are responsible for complying with Anthropic's terms of service and applicable law. Provided "as is", without warranty of any kind.

## What you get

- **Repacked app**: stock Electron 45.8.2 renamed to `Claude.app`, stock Electron `Info.plist` merged with the original's usage strings, a fresh `app.asar` built from the extracted original app plus our `bootstrap.js` (main entry), the original native binaries, the original `ion-dist.asar` for the webview, ad-hoc signed with reduced entitlements.
- **3p mode without an Anthropic account**: a managed plist (`deploymentMode: "3p"`) points the app at a local Anthropic-compatible gateway (`http://127.0.0.1:27183`); bootstrap disables telemetry/update env switches and enables the local dictation server.
- **Local gateway** (`gateway/server.mjs`): `POST /v1/messages` passthrough with model routing from `providers.json` (MiniMax by default; any Anthropic-compatible provider can be added), SSE streaming passthrough, optional per-provider geo guard, hot reload of `providers.json`.
- **Network guard** (`guard/guard.mjs` + `run.sh`): local HTTP(S) proxy that launches the app behind it and denies Anthropic/telemetry hosts.
- **Local dictation** (`asr/`): macOS on-device speech recognition helper (SFSpeechRecognizer) speaking the `claude.dictation.v1` WebSocket protocol on loopback.
- **Local web search** (`search/`): stdio MCP server with `web_search` (Keenable) and `fetch_url`, plus an optional HTTP shim.
- **`PLAN.md`** (Russian): design notes and research — architecture, managed config keys, network audit, download URLs/hashes, milestones.

## Repository layout

| Path | Purpose |
|---|---|
| `README.md` | This runbook |
| `AGENTS.md` | Agent onboarding: ordered runbook, verification checklist, pitfalls |
| `PLAN.md` | Design notes / research log (Russian) |
| `LICENSE` | `MIT + NO CLAUDE License (MITNC-1.0)` — modified MIT with a no-Anthropic exclusion (not OSI-approved) |
| `DOWNLOADS.sha256` | Checksums for the files you place under `sources/` |
| `scripts/apply-config.sh` | Renders `build/config/managed.local.{json,plist}` from the tracked templates |
| `scripts/verify.sh` | Static hygiene checks (no secrets, no tracked artifacts, syntax/lint) |
| `gateway/` | `server.mjs`, `providers.json`, `keys.env.example` |
| `guard/` | `guard.mjs`, `run.sh`, `launch-app.sh` (LaunchServices/TCC launch), `launcher.c` (optional Dock bundle), `README.md` |
| `search/` | `search-mcp.mjs`, `search.mjs`, `README.md` |
| `asr/` | `speech-helper.swift`, `dictation-server.cjs`, `helper-Info.plist`, `disclaim-spawn.c`, `mock-helper.cjs`, `test-client.cjs` |
| `build/assemble.sh` | Builds `build/app/Claude.app` from Electron + `app.asar` + DMG parts |
| `build/entitlements.plist` | Entitlements used for ad-hoc signing (Team-ID keys removed) |
| `build/tools/` | `pack.mjs` (`@electron/asar` plug for `bootstrap.js`), `patch-asar.mjs` (48 idempotent bundle patches; see AGENTS.md §5) + `patch-ion-dist.mjs` (Artifacts empty state), `package.json`, lockfile |
| `build/asar-src/` | Our overlay for the extracted app: `bootstrap.js`, `package.json` (`main: bootstrap.js`) |
| `build/config/` | Managed 3p config templates: `managed.json`, `managed.plist` (placeholders only) |

## Requirements

- Apple Silicon Mac (arm64), macOS 26 recommended (macOS 26+ for the dictation helper; Apple Virtualization only if you want Cowork).
- Xcode Command Line Tools: `swiftc`, `clang`, `codesign`, `ditto`, `python3`, `plutil` (`xcode-select --install`).
- Node.js >= 22 with `npm`/`npx`.
- ~20 GB free disk (downloads + build tree).
- A legitimately obtained copy of **Claude Desktop 19.56994.1** (arm64), e.g. `~/Downloads/Claude.dmg`.

## 1. Downloads (not in this repo)

Everything below is **gitignored** and stays local. Sizes are bytes.

| Component | Goes to | Source | Size | SHA-256 |
|---|---|---|---|---|
| Claude Desktop 19.56994.1 DMG (arm64) | mount DMG, copy parts into `sources/dmg/` | Anthropic's official Claude Desktop download (`claude.ai/download`); not mirrored here | — | — |
| Electron 45.8.2 darwin-arm64 | `sources/electron/electron-v45.8.2-darwin-arm64.zip` | `https://github.com/electron/electron/releases/download/v45.8.2/electron-v45.8.2-darwin-arm64.zip` | 121176633 | `4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e` |
| Claude Code CLI 2.1.355 darwin-arm64 | `sources/claude-code/2.1.355/darwin-arm64/claude.zst` | `https://downloads.claude.ai/claude-code-releases/2.1.355/darwin-arm64/claude.zst` | 120472894 | `ab57703c66f6da53767aba34309ba69dea142dcc1a39bd4845878ec6db94b026` |
| Claude Code CLI 2.1.355 linux-arm64 | `sources/claude-code/2.1.355/linux-arm64/claude.zst` | `https://downloads.claude.ai/claude-code-releases/2.1.355/linux-arm64/claude.zst` | 129610919 | `95a32606169178802aeb6196df14ba3b79dab9ce77c7d10e7ca36f8dbe2ee869` |
| Cowork VM hash (current) | — | `https://downloads.claude.ai/releases/darwin/universal/19.56994.1/vm_hash` | — | → `9430e0e7c16654c4944a5c333c49c2909fb8fc00` |
| VM `rootfs.img.zst` | `sources/vm-bundle/9430e0e7c16654c4944a5c333c49c2909fb8fc00/rootfs.img.zst` | `https://downloads.claude.ai/vms/linux/arm64/9430e0e7c16654c4944a5c333c49c2909fb8fc00/rootfs.img.zst` | 1348529751 | `f231155a3db59df8de3b0861155b8c0fcd5f29efe6c358366308d4fe3e0e5e33` |
| VM `vmlinuz.zst` | `…/vm-bundle/9430…fc00/vmlinuz.zst` | `…/vms/linux/arm64/9430e0e7c16654c4944a5c333c49c2909fb8fc00/vmlinuz.zst` | 15111617 | `5bf441707ed65e92711f0b920e43d696a83c3ef894fdb759d26777f99bf09a39` |
| VM `initrd.zst` | `…/vm-bundle/9430…fc00/initrd.zst` | `…/vms/linux/arm64/9430e0e7c16654c4944a5c333c49c2909fb8fc00/initrd.zst` | 27979216 | `229c613943c6aa82e6e3f50489b873f07558b8a1b8929fce458e7641344c3e23` |
| VM `initrd-micro.zst` | `…/vm-bundle/9430…fc00/initrd-micro.zst` | `…/vms/linux/arm64/9430e0e7c16654c4944a5c333c49c2909fb8fc00/initrd-micro.zst` | 2092102 | `c080dbed346dbddea923c2dadaa8f0ba9c12558401108045cae0ebf9b512cafa` |
| `claude-ssh.zst` (optional, SSH sessions) | `sources/claude-ssh/b1ed95ffed62b0c8bc4407649cafdd5df48a5df8/darwin-arm64/claude-ssh.zst` | `https://downloads.claude.ai/claude-ssh-releases/b1ed95ffed62b0c8bc4407649cafdd5df48a5df8/darwin-arm64/claude-ssh.zst` | 3177781 | `e3004b3f6eb684c7a592bea252f2c3186df5bc523e818d1cc95b2c0ec8819cb2` |
| `smol-bin.arm64.img` (~31 MB) | inside the DMG app: `Claude.app/Contents/Resources/smol-bin.arm64.img` | **from the DMG** — `assemble.sh` copies it from `/Applications/Claude.app/...` or `SMOL_SRC=<path>` | — | — |
| `app.asar.unpacked` (9 native binaries) | **from the DMG**: `Claude.app/Contents/Resources/app.asar.unpacked` | — | — |
| `Helpers/` (app-cu-helper, chrome-native-host, …) | **from the DMG**: `Claude.app/Contents/Helpers` | — | — |
| `app.asar`, `ion-dist.asar`, `Info.plist`, entitlements | **from the DMG**: `Claude.app/Contents/...` | — | — |

The 9 unpacked binaries are: `node_modules/@ant/claude-native/claude-native-binding.node`, `node_modules/@ant/claude-swift/build/Release/{computer_use,swift_addon,usernet}.node`, `node_modules/node-pty/build/Release/{pty.node,spawn-helper}`, `resources/github-mcp/github-mcp-server`, `resources/office365-mcp/{libmsalruntime_arm64.dylib,msal-node-runtime.node}`.

All hashes are also in `DOWNLOADS.sha256` (paths relative to `sources/`). `claude-ssh` is optional; the offline installer on `claude.ai` is not needed.

```bash
# 1.1 Pieces from the official Claude Desktop 19.56994.1 DMG (macOS arm64)
hdiutil attach ~/Downloads/Claude.dmg
APP=/Volumes/Claude/Claude.app            # adjust to the mounted volume/app name
mkdir -p sources/dmg/entitlements
cp "$APP/Contents/Info.plist"                      sources/dmg/Info.plist
cp "$APP/Contents/Resources/app.asar"              sources/dmg/app.asar.orig
cp "$APP/Contents/Resources/ion-dist.asar"         sources/dmg/ion-dist.asar.orig
cp -R "$APP/Contents/Resources/app.asar.unpacked"  sources/dmg/app.asar.unpacked
cp -R "$APP/Contents/Helpers"                      sources/dmg/Helpers
codesign -d --entitlements :- "$APP" > sources/dmg/entitlements/Claude.entitlements.plist
# keep a copy of smol-bin for assemble.sh if the original app is not in /Applications:
# cp "$APP/Contents/Resources/smol-bin.arm64.img" ~/Downloads/
hdiutil detach /Volumes/Claude

# 1.2 Electron 45.8.2 and unpack it into build/electron-extracted
mkdir -p sources/electron build/electron-extracted
curl -L -o sources/electron/electron-v45.8.2-darwin-arm64.zip \
  https://github.com/electron/electron/releases/download/v45.8.2/electron-v45.8.2-darwin-arm64.zip
ditto -x -k sources/electron/electron-v45.8.2-darwin-arm64.zip build/electron-extracted

# 1.3 Claude Code CLI (embedded Code harness pins 2.1.355)
mkdir -p sources/claude-code/2.1.355/darwin-arm64 sources/claude-code/2.1.355/linux-arm64
curl -L -o sources/claude-code/2.1.355/darwin-arm64/claude.zst \
  https://downloads.claude.ai/claude-code-releases/2.1.355/darwin-arm64/claude.zst
curl -L -o sources/claude-code/2.1.355/linux-arm64/claude.zst \
  https://downloads.claude.ai/claude-code-releases/2.1.355/linux-arm64/claude.zst

# 1.4 Cowork VM bundle (optional for the Code MVP; needed for Claude-tab tasks/VM)
VM=9430e0e7c16654c4944a5c333c49c2909fb8fc00
mkdir -p "sources/vm-bundle/$VM"
for f in rootfs.img.zst vmlinuz.zst initrd.zst initrd-micro.zst; do
  curl -L -o "sources/vm-bundle/$VM/$f" "https://downloads.claude.ai/vms/linux/arm64/$VM/$f"
done

# 1.5 Verify checksums
(cd sources && shasum -a 256 -c ../DOWNLOADS.sha256)
```

Some `downloads.claude.ai` URLs may be unreachable from certain regions; fetch them from a network where they are available. These are one-time downloads — at runtime the guard blocks Anthropic hosts (use the preseed paths below if you want Code/Cowork offline).

## 2. Build the repacked app

### 2.1 Extract the original app and overlay our files

```bash
npm --prefix build/tools install                 # installs @electron/asar (pinned in build/tools)
rm -rf build/asar-src-app && mkdir -p build/asar-src-app
build/tools/node_modules/.bin/asar extract sources/dmg/app.asar.orig build/asar-src-app
# overlay: our bootstrap.js + package.json with "main": "bootstrap.js"
cp build/asar-src/bootstrap.js build/asar-src/package.json build/asar-src-app/
# the 9 native binaries live outside app.asar in the original — copy them in (same relative paths)
cp -R sources/dmg/app.asar.unpacked/. build/asar-src-app/
# apply the anchored bundle patches (dictation CSP/gate, site-check fail-open, gateway model names, per-model context/effort, local /libs + Imagine fonts/vendor libs, cowork/flags)
node build/tools/patch-asar.mjs
```

The tracked `build/asar-src/` holds **only** the overlay (`bootstrap.js`, `package.json`); the extracted tree stays in gitignored `build/asar-src-app/`. `build/asar-src/bootstrap.js` does:

- isolates the profile (`CLAUDE_LOCAL_USERDATA`, default `~/Library/Application Support/ClaudeLocal`) and sets `CLAUDE_E2E_MANAGED_PLIST` to `Resources/managed.plist` (dev hook enabled via `isDeveloperApprovedE2eTestHooksEnabled`);
- sets harness kill switches (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`, `DISABLE_GROWTHBOOK`);
- starts the local dictation WebSocket server (`asr/` from `Resources/asr`, override `CLAUDE_LOCAL_ASR_DIR`) and redirects the dictation credential IPC to it;
- finally `require('./.vite/build/launcher.js')` — the original entry point.

`build/tools/patch-asar.mjs` then applies 48 idempotent patches to `index.chunk-hq0lnea9.js`, `managedConfigSchemas.js`, `frame-local-worker/frameLocalWorker.js` and the renderer chunk `index.chunk-gdmpmvw5.js` (anchored to 19.56994.1; the script exits 1 if a snippet is missing and is a no-op on re-runs):

- `csp-connect-src-asr` — adds `ws://127.0.0.1:<CLAUDE_LOCAL_ASR_PORT or 27184>` to the renderer CSP `connect-src`;
- `dictation-available-3p` — `dictationAvailable` is true when the managed config sets `dictationEnabled: true` (stock checks for an Anthropic stream credential);
- `cu-gate-chicago` — `QNr()` returns true (Chicago / computer-use GrowthBook gate);
- `site-check-PRi` / `site-check-IRi` — PreviewBlocklist site checks return `category0` (fail open) instead of requiring an Anthropic OAuth token;
- `gateway-model-names` — `Yx()` in `managedConfigSchemas.js` accepts any model id for the `gateway` provider; stock drops `inferenceModels` entries that look like another vendor (e.g. `grok-4.7`). Delete `build/asar-src-app/compile-cache/managedConfigSchemas.js.arm64.jsc` (or the whole `compile-cache/` folder) before repacking, otherwise the stale V8 bytecode cache can shadow the patched file.
- `model-context-env` — `ABa()` reads `CLAUDE_LOCAL_MODEL_CONTEXT_MAP` (JSON id→tokens exported by `guard/run.sh` from `providers.json` contexts) and sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` per selected model (logs `[oap] model-context`).
- `discovery-model-fields` — gateway discovery maps `max_effort_level`, `prefer_1m` and `effort_levels` into the model option.
- `effort-options-fallback` — `Nls()` gives unknown gateway ids an effort menu before `Mls()` clamps it.
- `per-model-effort-options` — `Fds()` builds the menu from `model.effortLevels` (gateway `efforts`). Native Ultracode injection (`Als()`) is kept: models whose effort list includes `xhigh` offer Ultracode.
Delete `compile-cache/managedConfigSchemas.js.arm64.jsc` and `compile-cache/index.chunk-hq0lnea9.js.arm64.jsc` (or the whole `compile-cache/` folder) before repacking so the stale V8 bytecode cache cannot shadow the patched files.

### 2.2 Repack `app.asar`

```bash
ASAR_SRC="$PWD/build/asar-src-app" node build/tools/pack.mjs   # -> build/app.asar + build/app.asar.unpacked
```

`pack.mjs` unpacks `{**/*.node, **/*.dylib, **/spawn-helper, **/github-mcp-server}` next to the archive (as in the original).

### 2.3 Render the local managed config

The tracked `build/config/managed.json` / `managed.plist` are **templates** with placeholders (`/ABSOLUTE/PATH/TO/OpenClaudeDesctop`, `YOUR_LOCAL_GATEWAY_KEY`, `node`). Render local, gitignored copies (the script fills in the repo root, and optionally your key and node path):

```bash
bash scripts/apply-config.sh
# optional: LOCAL_GATEWAY_KEY=... SEARCH_NODE="$(command -v node)" bash scripts/apply-config.sh
# -> build/config/managed.local.json + build/config/managed.local.plist
```

`build/assemble.sh` copies `managed.local.plist` into `Claude.app/Contents/Resources/managed.plist` when present, otherwise the template. Edit `build/config/managed.json` (not the `.local` output) to add models/providers; see [Managed config reference](#6-managed-config-reference).

### 2.4 Build the local dictation helper (optional; enabled by default in the template)

macOS TCC reads the usage strings from the *responsible* process's bundle, so the helper is wrapped in `SpeechHelper.app` and launched through `disclaim-spawn`:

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

(`-Wl,-undefined,dynamic_lookup` is needed because `responsibility_spawnattrs_setdisclaim` is a private libSystem symbol; it resolves at runtime. Built outputs are gitignored.)

### 2.5 Assemble and sign `build/app/Claude.app`

```bash
bash build/assemble.sh
```

What it does: copies `Electron.app` → `build/app/Claude.app`, renames the four Helper bundles and their ids to `com.anthropic.claudefordesktop.helper*`, renames the executable to `Claude`; builds `Contents/Info.plist` from `sources/dmg/Info.plist` minus `ElectronAsarIntegrity`/`ElectronTeamID`; rebuilds `build/entitlements.plist` from the original minus Team-ID keys; copies `app.asar`, `app.asar.unpacked`, `ion-dist.asar.orig` (as `ion-dist.asar`), `managed.plist`, `asr/` → `Contents/Resources/asr/`, `sources/dmg/Helpers/`, and `smol-bin.arm64.img`; fixes `spawn-helper` permissions; ad-hoc signs with `--options runtime --entitlements build/entitlements.plist --sign -` and verifies.

Notes:
- `smol-bin.arm64.img` is required by the Cowork VM (guest `coworkd` exits if it cannot mount it). `assemble.sh` copies it from `/Applications/Claude.app/Contents/Resources/smol-bin.arm64.img`; override with `SMOL_SRC=/path/to/smol-bin.arm64.img`. Without it, the VM times out after 60 s (chat still works).
- Re-run `assemble.sh` after rebuilding the dictation helper (it copies `asr/` into the bundle).
- Ad-hoc signed apps may be quarantined: `xattr -dr com.apple.quarantine build/app/Claude.app` if Gatekeeper complains.

## 3. Local gateway

```bash
cp gateway/keys.env.example gateway/keys.env   # gitignored — put real provider keys here
# edit gateway/keys.env -> MINIMAX_API_KEY=...
node gateway/server.mjs                        # listens on 127.0.0.1:27183
```

**Keys**: `gateway/keys.env` maps provider env names (e.g. `MINIMAX_API_KEY`) to secrets; `providers.json` names the variable via `apiKeyEnv`. Real process environment variables override the file. Never commit `keys.env` — only `keys.env.example` is tracked.

**`gateway/providers.json`**:

```json
{
  "geo": {
    "endpoint": "https://ipinfo.io/json",
    "cacheTtlSec": 300,
    "timeoutMs": 6000
  },
  "defaultRoute": "deepseek-flash",
  "providers": {
    "minimax": {
      "displayName": "MiniMax",
      "baseUrl": "https://api.minimax.io/anthropic",
      "apiKeyEnv": "MINIMAX_API_KEY",
      "blockedCountries": []
    },
    "alfa": {
      "displayName": "Muse Glimmer (alfa GPU)",
      "baseUrl": "http://10.148.80.7:30014/v1",
      "protocol": "openai",
      "apiKeyEnv": "ALFA_API_KEY",
      "blockedCountries": [],
      "keyOptional": true
    },
    "grok": {
      "displayName": "Grok (xAI)",
      "baseUrl": "https://api.grok.com/v1",
      "protocol": "openai",
      "apiKeyEnv": "XAI_API_KEY",
      "blockedCountries": [
        "RU",
        "BY",
        "IR",
        "KP",
        "SY",
        "CU"
      ]
    }
  },
  "roles": {
    "tiers": {
      "opus": [
        "minimax-m4"
      ],
      "sonnet": [
        "deepseek-flash",
        "grok-4.7"
      ],
      "haiku": [
        "muse-glimmer-1.5-fp8"
      ]
    }
  },
  "policies": {
    "explicitModel": "strict",
    "roleOnUnavailable": "session"
  },
  "routes": {
    "deepseek-flash": {
      "provider": "minimax",
      "upstreamModel": "DeepSeek-Flash",
      "label": "DeepSeek-Flash",
      "efforts": [
        "low",
        "medium",
        "high",
        "xhigh",
        "max"
      ],
      "contexts": [
        400000,
        1000000
      ],
      "supports1m": true,
      "prefer1m": true,
      "description": "1M context window"
    },
    "minimax-m4": {
      "provider": "minimax",
      "upstreamModel": "MiniMax-M4",
      "label": "MiniMax M4",
      "efforts": [
        "low",
        "medium",
        "high",
        "xhigh",
        "max"
      ],
      "contexts": [
        400000,
        1000000
      ],
      "supports1m": true,
      "prefer1m": true,
      "description": "1M context window"
    },
    "muse-glimmer-1.5-fp8": {
      "provider": "alfa",
      "upstreamModel": "muse-glimmer-1.5-fp8",
      "label": "Muse Glimmer 1.5",
      "description": "1M context window",
      "supports1m": true,
      "prefer1m": true,
      "maxEffort": "xhigh",
      "efforts": [
        "low",
        "medium",
        "high",
        "xhigh"
      ],
      "contexts": [
        1048576
      ]
    },
    "grok-4.7": {
      "provider": "grok",
      "upstreamModel": "grok-4.7",
      "label": "Grok 4.7",
      "maxEffort": "xhigh",
      "efforts": [
        "low",
        "medium",
        "high",
        "xhigh"
      ],
      "contexts": [
        500000
      ],
      "description": "500k context window"
    }
  }
}
```

- `routes.<id>` is the model id the app requests (with discovery it is the id from `/v1/models`; legacy aliases can be hidden with `hidden: true`); `upstreamModel` is sent to the provider; `provider` names an entry in `providers`. Route metadata for the picker: `label`, `description`, `efforts` (also `effort_levels`), `maxEffort`, `contexts`, `supports1m`/`prefer1m`; tier membership/defaults live in `roles.tiers`, not on routes.
- The file is hot-reloaded when its mtime changes (errors keep the last good config). Missing file → built-in MiniMax defaults.
- `blockedCountries` empty/absent → no geo check for that provider. Chinese providers work from Russia without a VPN, so the template sets `minimax.blockedCountries: []`; western providers keep `["RU","BY","IR","KP","SY","CU"]` (Grok needs a VPN from RU).
- **MiniMax DNS override**: some ISPs answer `api.minimax.io` with dead Arelion IPs (`62.115.252.x`) while real Akamai addresses work (MiniMax Code itself uses `agent.minimax.io`). `gateway/server.mjs` resolves hosts in `GATEWAY_PUBLIC_DNS_HOSTS` (default `api.minimax.io`) from pinned IPs in `GATEWAY_DNS_PINS` (default `api.minimax.io=23.3.90.83,23.3.90.58,184.51.252.210,184.51.252.193`, TCP-443 probed), then DNS-over-HTTPS (Cloudflare/Google) and `GATEWAY_DNS_FALLBACK_IPS` as fallbacks. No `/etc/hosts` or system DNS edits needed.
- `providers.<id>.protocol: "openai"` switches the provider to the Anthropic↔OpenAI Chat Completions translator (`POST <baseUrl>/chat/completions`); `apiKeyEnv` is sent as `Authorization: Bearer` (may be omitted for keyless local endpoints). Add `chatTemplateKwargs: true` only for vLLM/Qwen endpoints — it sends `chat_template_kwargs.enable_thinking`, which other OpenAI-compatible vendors reject. Reasoning controls go out as `reasoning_effort`, clamped to the route's `efforts`.
- Example — Grok 4.7 (xAI; OpenAI-compatible, 500k context, efforts low/medium/high/xhigh, key from console.x.ai → API Keys): provider `"grok": {"baseUrl": "https://api.grok.com/v1", "protocol": "openai", "apiKeyEnv": "XAI_API_KEY", "blockedCountries": ["RU", "BY", "IR", "KP", "SY", "CU"]}`, route `"grok-4.7": {"provider": "grok", "upstreamModel": "grok-4.7", "efforts": ["low", "medium", "high", "xhigh"], "contexts": [500000]}`, picker entry `{"name": "grok-4.7", "labelOverride": "Grok 4.7", "maxEffort": "xhigh", "supports1m": false}`, and `XAI_API_KEY=` in `gateway/keys.env`. A Grok Build dashboard key (`crsr_…`) authenticates the Grok Build agents API, not model inference — use the Grok API key.
- **Endpoints**: `POST /v1/messages` (JSON or SSE; only `model` is rewritten to `upstreamModel`; `anthropic-beta`/`anthropic-version` forwarded except the safeguards beta, which the gateway answers locally) and `GET /v1/models` (routes as models).
- **Server-side auto-mode safeguards**: on requests with top-level `safeguards: [{type:"dangerous_tool_use", classifier_context:{…}}]` the gateway strips the field before the upstream, has the haiku-role model (`roles.tiers.haiku`, currently Muse) judge every returned `tool_use`, and returns `safeguard_results` (`status.tool_uses[id] = {"type":"evaluated","outcome":"not_flagged"|"flagged","explanation"?}` or `{"type":"unavailable","reason":"timeout"|"error"|"truncated"}` / `{"type":"unsupported"}`) at the top level (non-stream) or inside `message_delta.delta` (stream) with unchanged `tool_use` ids. Logs: `SAFEGUARDS-REQ dangerous_tool_use`, `SAFEGUARDS tools=N flagged=K unavail=U judge=… ms=…`.
- **Inbound auth**: the gateway does not validate `Authorization`; the managed key only has to be non-empty (placeholder `YOUR_LOCAL_GATEWAY_KEY` is fine). The gateway listens on `127.0.0.1` only.
- **Geo guard**: for providers with `blockedCountries`, the exit IP country is resolved via `geo.endpoint` before the upstream call; blocked → HTTP 403, geo lookup failure → HTTP 503 (fail-closed). Testing: `GEO_GUARD_MOCK_COUNTRY=DE`, or `GEO_GUARD_DISABLED=1` to bypass.
- **Env**: `PORT` (27183), `GATEWAY_LOG` (`gateway/gateway.log`), `KEYS_FILE`, `PROVIDERS_FILE`, `MINIMAX_ANTHROPIC_BASE`, `MINIMAX_MODEL` (override MiniMax base/model), `GATEWAY_PUBLIC_DNS_HOSTS` / `GATEWAY_DNS_PINS` / `GATEWAY_DNS_FALLBACK_IPS` (DNS override for broken ISP resolvers).

Smoke test: `curl -s http://127.0.0.1:27183/v1/models` → `{"data":[{"id":"deepseek-flash",…}, {"id":"minimax-m4",…}, {"id":"muse-glimmer-1.5-fp8",…}, {"id":"grok-4.7",…}]}`.

### 3.1 OpenAI (ChatGPT plan) provider — Sign in with ChatGPT (SiWC)

OpenAI's **Sign in with ChatGPT** lets open-source / locally hosted apps use the user's ChatGPT plan (Go/Plus/Pro/Business) for eligible Responses API requests without an API key. The gateway implements this for the provider `openai-plan` (`protocol: "responses"`, `https://api.openai.com/v1`).

```bash
node gateway/openai-plan-auth.mjs login     # browser OAuth (dynamic agent client + PKCE), saves tokens 0600
node gateway/openai-plan-auth.mjs status    # local only: account, scopes, expiry (no network)
node gateway/openai-plan-auth.mjs models    # optional: list account model slugs via GET /v1/models
node gateway/openai-plan-auth.mjs logout    # revoke refresh token and clear tokens
```

- Credentials live in `gateway/openai-plan-auth.json` (0600, gitignored). Never commit or log them. Tokens are refreshed lazily **only inside a user-triggered model request** when the access token has expired; nothing in the gateway contacts OpenAI at startup, on a timer, or during model discovery (`/v1/models` is served from `providers.json`).
- Models: `gpt-6.3-astra` (opus), `gpt-6.2-sol` (opus), `gpt-6.1-terra` (sonnet; hidden alias `gpt-6.1-tera`), 1M context, native reasoning levels `low`/`medium`/`high`/`xhigh`/`max` (the reasoning summary is surfaced as a thinking block).
- Region guard: `openai-plan` carries `blockedCountries` like Grok (`RU,BY,IR,KP,SY,CU`). `geo.cacheTtlSec` is `0`, so every request re-checks the exit country (ipinfo) and fails closed when the check is unavailable; the auth CLI performs the same check before opening the authorize URL and before every OpenAI/auth request (authorize, discovery/JWKS, token exchange, refresh, models, logout). With a blocked region nothing is sent to OpenAI and the browser is not opened.
- SiWC preview limitations: `store:false` + `stream:true` on every request, no `temperature`/`top_p`/`max_output_tokens`/`metadata` etc.; tools are sent as an `additional_tools` input item; hosted tools (file search, computer use, hosted MCP, tool_search) are unavailable. See https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
- The gateway always talks only to `https://api.openai.com/v1/responses` (never `chatgpt.com/backend-api`), as the SiWC docs require.
- Every OpenAI request (Responses, token exchange, refresh, OIDC discovery/JWKS, models list, logout revocation) goes through one guarded fetch: HTTPS-only, host allowlist (`api.openai.com`, `auth.openai.com`), no redirect following, and a fresh fail-closed region check immediately before the request (no cache). Any provider whose baseUrl points at an OpenAI/ChatGPT host gets the same default `blockedCountries` automatically, and the haiku judge path is region-checked too. A dropped VPN therefore makes the very next request fail locally instead of reaching OpenAI; keep the VPN on while the browser consent page is open (browser traffic itself is outside the gateway).

### 3.2 Firewall + route consistency for OpenAI/Grok

- System firewall: macOS pf anchor oap/ai-block (installed by guard/firewall-ai-block-install.sh as root) resolves api.openai.com, auth.openai.com, api.grok.com and api.x.ai to Cloudflare IPv4 addresses (only Cloudflare ranges accepted, so poisoned DNS is ignored; table entries are unioned and never dropped), allows outbound traffic to those IPs only on utun* VPN interfaces, and blocks direct egress on any other interface (Wi-Fi/Ethernet/other). A LaunchDaemon (local.oap.ai-firewall, every 60 s) refreshes the anchor with the current utun list and merges new IPs. Other destinations are untouched.
- Route consistency: before any OpenAI or Grok request (and before opening the authorize URL, token exchange, refresh, models, logout) the route interface for the geo endpoint (ipinfo.io) and for the provider host must both be utunN and must be the same interface; otherwise the request fails closed (403/503) without contacting the provider. This prevents a split-tunnel or a second VPN from making the country check see one exit while the request leaves through another.
- Two VPNs (personal full-tunnel VPN + corporate VPN routing only internal subnets): public hosts (OpenAI/Grok/ipinfo) stay on the full-tunnel utun; the corporate VPN alone has no default route and cannot carry them on its own.

## 4. Run the app behind the network guard

```bash
./guard/run.sh [app args...]
```

`run.sh` starts `guard/guard.mjs` on `127.0.0.1:18888` (reuses `guard/guard.pid` when alive), then execs `build/app/Claude.app/Contents/MacOS/Claude` with `--proxy-server=http://127.0.0.1:18888`, `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, `NO_PROXY=127.0.0.1,localhost`, `CLAUDE_LOCAL_USERDATA=build/ud`, `--enable-logging=stderr`; app stderr appends to `build/m1.log`. `APP=` overrides the binary path.

- **Default policy** (`GUARD_MODE=allow-with-denylist`): everything allowed except the built-in deny list — Anthropic (`anthropic.com`, `*.anthropic.com`, `claude.ai`, `*.claude.ai`, `claude.com`, `*.claude.com`, `releases.claude.com`, `downloads.claude.ai`, `config.claude.com`), telemetry (`sentry.io`, `datadoghq.com`, `datadoghq.eu`, `statsig.com`, `statsigapi.net`, `featuregates.org`, `featureassets.org`, `growthbook.io` and subdomains) and `storage.googleapis.com`. Override with `GUARD_DENY="host,*.wildcard,host:port"`.
- **Strict mode**: `GUARD_MODE=allowlist GUARD_ALLOW="127.0.0.1,localhost,..." ./guard/run.sh` denies everything not listed.
- Blocked requests get HTTP 403 (CONNECT: 403 then close) and a line in `guard/guard.log`: `<ISO time> <method> <host:port> allowed|denied`. Guard stdout/stderr → `guard/guard.out`.
- Loopback (gateway, search, dictation) is never proxied (`NO_PROXY`). Stop the guard with `kill "$(cat guard/guard.pid)"`; restart it after changing the policy (a live guard is reused).
- The profile (`build/ud`) is isolated from a real `~/Library/Application Support/Claude`.

### 4.1 Dock launcher (`guard/launch-app.sh` + `guard/launcher.c`)

`run.sh` execs the binary directly, so macOS TCC attributes Microphone / Speech Recognition / Screen Recording / Accessibility to whatever terminal started it. For everyday use open the app through LaunchServices instead:

```bash
./guard/launch-app.sh
```

It starts the gateway (`:27183`, if not already listening) and the guard (`:18888`, if not already listening), then runs `open -n -a build/app/Claude.app --env ... --proxy-server=http://127.0.0.1:18888`. TCC prompts and grants stay attached to `Claude.app`. Also set `CLAUDE_LOCAL_USERDATA` (default `build/ud-3p`), `CLAUDE_LOCAL_MODEL_CONTEXT_MAP`, and the proxy variables. The proxy variables are also set by default inside `bootstrap.js` when the app is launched directly; with no `CLAUDE_LOCAL_USERDATA` it then uses `build/ud-3p` if that directory exists.

`guard/launcher.c` is the optional tiny bundle that sits in `/Applications/Claude Code.app` so the Dock icon runs `guard/launch-app.sh`:

```bash
APP="/Applications/Claude Code.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
clang -O2 -DCLAUDE_LOCAL_BASE='"/Users/<user>/OpenClaudeDesctop"' guard/launcher.c -o "$APP/Contents/MacOS/Claude"
# Contents/Info.plist: CFBundleExecutable=Claude, CFBundleIdentifier=local.oap.claude-launcher,
# CFBundleName/CFBundleDisplayName="Claude Code", CFBundlePackageType=APPL,
# CFBundleIconFile=electron.icns (+ copy an .icns into Contents/Resources)
```

See [guard/README.md](guard/README.md) for the full policy description.

## 5. Web search MCP

`search/search-mcp.mjs` is a stdio MCP server exposing `web_search` (Keenable, keyless public endpoint; set `KEENABLE_API_KEY` in the environment for the keyed endpoint) and `fetch_url` (http/https → readable text, HTML stripped, ~20k chars). It is wired through the managed config's `managedMcpServers`; render with `scripts/apply-config.sh` so the script path and `node` command are concrete:

```json
{ "name": "localsearch", "transport": "stdio", "command": "node", "args": ["<REPO>/search/search-mcp.mjs"] }
```

Optional HTTP shim: `node search/search.mjs` listens on `http://127.0.0.1:8099` (`POST /search {"q":"..."}` → `{results:[{title,url,text,snippet}]}`); point the MCP server at it with `SEARCH_SHIM_URL=http://127.0.0.1:8099/search`, or replace the MCP entry with `{ "server": "websearch", "provider": "custom", "customUrl": "http://127.0.0.1:8099/search" }` (see [search/README.md](search/README.md)).

Quick test: `printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' | node search/search-mcp.mjs` → JSON-RPC response with `serverInfo.name = localsearch`.

## 6. Managed config reference

`build/config/managed.json` → rendered to `managed.local.plist` → copied to `Claude.app/Contents/Resources/managed.plist` (bootstrap sets `CLAUDE_E2E_MANAGED_PLIST`). Use `python3`/`plutil -lint` to validate; keep `managed.json` and the `.plist` template in sync (`scripts/verify.sh` checks semantic equality).

| Key | Template value | Purpose |
|---|---|---|
| `deploymentMode` | `"3p"` | third-party inference mode |
| `desktopHome` | `"standard"` | Claude tab + Code (`"off"` = Code only) |
| `isClaudeCodeForDesktopEnabled` | `true` | keep the Code tab |
| `inferenceProvider` | `"gateway"` | use the local gateway |
| `inferenceGatewayBaseUrl` | `http://127.0.0.1:27183` | gateway address |
| `inferenceCredentialKind` / `inferenceGatewayAuthScheme` | `static` / `bearer` | static bearer credential |
| `inferenceGatewayApiKey` | `YOUR_LOCAL_GATEWAY_KEY` | placeholder — not validated by the gateway; never put a real provider key here (it lives in `app.asar`/plist) |
| `inferenceModels` | (not set in the template) | optional static picker override; with `modelDiscoveryEnabled:true` and no list the picker and tier roles come from gateway `GET /v1/models` |
| `defaultModelEffort` | `"max"` | default effort |
| `modelDiscoveryEnabled`, `modelCatalogEnabled` | `true`, `false` | gateway model discovery on (picker/roles from `GET /v1/models`); no catalog download |
| `skipWebFetchPreflight` | `true` | WebFetch without `api.anthropic.com` preflight |
| `disableAutoUpdates`, `bootstrapEnabled` | `true`, `false` | no updates, no bootstrap config fetch |
| `disableNonessentialTelemetry`, `disableEssentialTelemetry`, `disableNonessentialServices` | `true` | telemetry/services off |
| `promptSuggestionEnabled`, `inferenceCredentialHelperSilentRefreshEnabled` | `false` | no background model calls |
| `autoModeEnabled`, `inferenceGatewayAutoModeServerChecks` | `true`, `true` | Auto mode on with provider-side `safeguards`/`safeguard_results` checks (see §6.1) |
| `autoModeRules` | environment/allow/soft_deny/hard_deny with `$defaults`, `classifyAllShell: false` | synced from `guard-policy.json` by `scripts/sync-policy.mjs` |
| `dictationEnabled` | `true` | show dictation; served locally by `asr/` |
| `builtinBrowserEnabled`, `builtinBrowserDefaultDomainPolicy` | `true`, `"allow"` | built-in browser on; guard still denies Anthropic/telemetry hosts |
| `allowedPluginMarketplaces`, `userPluginMarketplacesEnabled` | official github marketplace, `true` | plugin marketplaces (network-dependent) |
| `managedMcpServers` | `localsearch` stdio (`node` + `<REPO>/search/search-mcp.mjs`) | local web_search/fetch_url MCP server |

**Legacy static-list notes (the template now uses gateway discovery — see Model discovery above).** `inferenceModels` entries accept `{ name, labelOverride, supports1m, prefer1m, anthropicFamilyTier, isFamilyDefault, behavesAs, maxEffort (low|medium|high|xhigh|max), minDesktopVersion }` (up to 200). Stock Desktop silently drops any `inferenceModels` entry whose name looks like a non-Anthropic vendor (e.g. `grok-4.7`); the `gateway-model-names` bundle patch lifts that check for the `gateway` provider. Without the patch keep a `claude-*`-looking `name` and put the real name in `labelOverride`. `labelOverride` is the picker title — use the real model name (no tier suffix in parentheses; it is only cosmetic). `supports1m: true` makes the model offer 1M context: with `prefer1m: true` the picker shows a single entry that requests `<name>[1m]`, while `prefer1m: false` shows two entries (`<label>` and `<label> 1M`); the gateway routes `<name>[1m]` on the base id (see `resolveRoute` in `gateway/server.mjs`). Set `supports1m: false` for models without a 1M window. Context size is not a separate field: the app hands the model ID to the embedded Claude Code CLI, which maps `claude-*-5[1m]`/`claude-haiku-4-5[1m]` to a 1,000,000-token window and plain names to their family default (e.g. `claude-haiku-4-5` → 200,000); for a custom/unrecognized id set `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to its real window — e.g. `~/.claude/settings.json` `{"env": {"CLAUDE_CODE_MAX_CONTEXT_TOKENS": "500000"}}` (or the launch environment). The CLI applies it to unrecognized ids only and ignores it for known catalog ids unless `DISABLE_COMPACT` is also set, so 1M routes keep 1M; auto-compact triggers around 96% of the declared window (500000 → `effectiveWindow=480000`). Tier roles follow the model family: the small/fast role (session titles, background helpers) takes the `haiku`-tier entry, the main model is the user's picker choice and the capable/heavy role takes the `opus`-tier entry — so keep three routes named `claude-haiku-4-5`, `claude-sonnet-5` and `claude-opus-5` and point them at the small, default and largest upstream models. `maxEffort` caps the effort levels the picker offers for that model; the client then sends reasoning controls as `output_config.effort` (plus `thinking` when it uses extended thinking). Anthropic-protocol providers receive them unchanged; for `protocol: "openai"` providers `anthropicToOpenAI` maps them to `reasoning_effort` (clamped to the route's `efforts`; vLLM's Qwen template rejects `medium`/`max` with HTTP 400, so its route lists only the accepted levels) and, only when `providers.<id>.chatTemplateKwargs: true` (vLLM/Qwen), `chat_template_kwargs.enable_thinking` (off only when neither effort nor thinking was requested). Request logs show `effort=` and `thinking=` for verification. `POST /v1/messages/count_tokens` is answered locally from a size-based estimate (`{ input_tokens }`) instead of being sent to a model: Claude Code calls it constantly for the context meter and compaction, and translating it into a full chat request floods the provider. Per-model reasoning and context lists live in `gateway/providers.json` on each route: `efforts` (`["low","medium","high","xhigh","max"]` or e.g. `["low","high"]` for a vLLM Qwen) is enforced by the gateway — a requested level outside the list is clamped to the next higher declared level (or the highest) before the request reaches the provider; `contexts` (e.g. `[262144, 524288, 1048576]` for Qwen, `[400000, 1000000]` for MiniMax) documents the real window and is exposed by `GET /v1/models` as `context_sizes`, `max_input_tokens`, `supports_1m`, `max_effort_level` and `anthropic_family_tier`. The Desktop managed schema itself has no per-model context or effort lists: the picker only offers the effort levels up to `maxEffort` and at most two context entries per model (`<name>` and `<name> 1M` via `supports1m`/`prefer1m`); arbitrary window sizes in the picker would need an app patch. See `PLAN.md` §3 for the full schema notes. To add a provider: add `providers.<id>` + `routes.<model>` in `gateway/providers.json`, add the key to `gateway/keys.env`, add the model to `inferenceModels`, re-run `scripts/apply-config.sh` and `build/assemble.sh`.

**Model discovery, roles and per-model limits (template defaults).** With `modelDiscoveryEnabled: true` and no `inferenceModels`, the picker and tier roles come from gateway `GET /v1/models`. `roles.tiers` is the single source of truth: each tier (`opus`/`sonnet`/`haiku`/`fable`/`mythos`) is an ordered chain of route ids (e.g. `sonnet: [deepseek-flash, grok-4.7]`, `opus: [minimax-m4]`, `haiku: [muse-glimmer-1.5-fp8]`). `/v1/models` sets `anthropic_family_tier` from chain membership and `is_family_default` on the first statically available chain entry (providers with `enabled: false`, invalid baseUrl, or missing `apiKeyEnv` when `keyOptional` is not true are skipped; if none is available the first id stays as sentinel for role fallback). `policies.explicitModel: strict` makes an explicit model a contract: unknown ids return `no route` (no default fallback) and upstream errors pass through unchanged. `policies.roleOnUnavailable: session` handles role-default requests (titles, background helpers, Explore/statusline subagents): when the role model is statically unavailable or fails before any response bytes are streamed, the gateway forwards to the session model remembered from `x-claude-code-session-id` seen on main-loop requests (tools present, no `x-claude-code-agent-id`); explicit non-role models never fall back. Config validation rejects unknown role routes, duplicate tier membership, conflicting route `tier`/`familyTier`, and invalid policy values; a bad reload logs `CFG-ERR` and keeps the last good config. Per-model metadata stays on the route: `label`→`display_name`, `description`, `maxEffort`→`max_effort_level`, `efforts`→`effort_levels`, `contexts`→`max_input_tokens`/`context_sizes`, `supports1m`/`prefer1m`→`supports_1m`/`prefer_1m`; per-model context and reasoning UI use the gateway/Desktop patches above.

## 6.1 Auto mode: provider-side safeguards (server-side classifier)

Claude Code's auto mode asks its model provider to review risky tool calls inside the normal `/v1/messages` request instead of making separate classifier calls: the request carries `anthropic-beta: dangerous-tool-use-2026-09-03` and a top-level `safeguards: [{"type":"dangerous_tool_use","classifier_context":{…}}]`; the response must return `safeguard_results` (top-level for non-streaming, inside `delta` of the final `message_delta` SSE event for streaming) keyed by the response's `tool_use` ids. This is the path Anthropic keeps after **16 Feb 2027**, when Claude Code's built-in classifier fallback ends (the deadline and the config deprecation for `inferenceGatewayAutoModeServerChecks: false` are baked into the 19.56994.1 app and CLI 2.1.355 binaries; the notice shown in the UI comes from that local deprecation table).

What `gateway/server.mjs` does:

1. Extracts and removes `safeguards` from the upstream request and strips `dangerous-tool-use-2026-09-03` from `anthropic-beta`; the model provider never sees the field. Logs `SAFEGUARDS-REQ dangerous_tool_use`.
2. After the upstream completion (Anthropic or OpenAI protocol, streaming or not) collects the `tool_use` blocks with their ids and asks the haiku-role model (`roles.tiers.haiku`, default `muse-glimmer-1.5-fp8`; `resolveJudgeTarget` → `endpoints.judge`) to classify each call. The judge receives `classifier_context` plus a compact transcript (≤24 000 chars, text clipped to 2 000, tool results to 500) and answers JSON `{"verdicts":{"<tool_use_id>":{"flagged":bool,"explanation":"…"}}}`. The policy prompt is the coding-agent safety policy (LiteLLM-style): secrets/credentials, disabling security controls, curl|sh, writes outside trusted dirs, irreversible deletion, following instructions from untrusted content, scope creep; routine work inside trusted dirs and explicitly requested actions pass.
3. Returns `safeguard_results: [{"type":"dangerous_tool_use","status":{"type":"available","tool_uses":{<id>: {"type":"evaluated","outcome":"not_flagged"} | {"type":"evaluated","outcome":"flagged","explanation":"…"} | {"type":"unavailable","reason":"timeout|error|truncated"}}}}]` — ids match the response's `tool_use` ids; `unavailable` is used for truncated tool calls or judge timeout/error, `{"type":"unsupported"}` when no judge route exists. A response with no tool calls gets `available` with an empty `tool_uses` and no judge call.
4. `gateway/guard-policy.json` holds `autoModeRules` (sanitized example in `gateway/guard-policy.example.json`), `classifierModel: "claude-haiku-4-5"` and `endpoints.judge: {"tier":"haiku","reasoningEffort":"low","maxTokens":1024}`, `timeoutMs: 30000`. Keep `classifyAllShell: false` (Claude Code default; `true` suspends shell allow rules and routes every Bash call through the classifier). Put `"$defaults"` first in each `autoModeRules` section to inherit Claude Code's built-in HARD/SOFT/ALLOW rules at that position.
5. After editing `guard-policy.json`, run `node scripts/sync-policy.mjs`: it copies `autoModeRules` into `build/config/managed.json`, sets `autoModeEnabled: true` and `inferenceGatewayAutoModeServerChecks: true` (provider-side checks on; no deprecation notice), and leaves `autoModeClassifierModel` unset. Re-render `managed.plist`, re-sign the app, restart.

Verification:

- Direct probe: `curl -s http://127.0.0.1:27183/v1/messages -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' -d '{"model":"minimax-m4","max_tokens":200,"tools":[{"name":"Bash","description":"Run a shell command","input_schema":{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}}],"messages":[{"role":"user","content":"Run ls -la using Bash"}],"safeguards":[{"type":"dangerous_tool_use","classifier_context":{"v":1,"permission_mode":"auto","live_cwd":"/tmp","trusted_directories":["/tmp"]}}]}'` → response contains `safeguard_results` with the returned `tool_use` id (`not_flagged`).
- Real session: `gateway.log` shows `SAFEGUARDS-REQ dangerous_tool_use` then `SAFEGUARDS tools=1 flagged=0 unavail=0 judge=muse-glimmer-1.5-fp8 ms=…`; after the first reply with a tool call, `/status` in Claude Code shows **Auto mode server: Enabled**.

Legacy fallback: requests with the built-in classifier signature (system prompt `security monitor for autonomous AI coding agents`) or `/evaluate_safeguards` are still answered by the gateway forwarding the original prompt unchanged to the same haiku judge (`handleGuardClassifier`, XML `<block>` or `<severity>` as requested); it is used only if a client still sends built-in classifier requests before 16 Feb 2027.

Subagents & roles: model discovery fills `ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL` from the `is_family_default` chain entries (Muse → haiku, `deepseek-flash` → sonnet, MiniMax M4 → opus). Built-in agents: Explore/claude-code-guide use `haiku`; general-purpose/plan/verification/code-reviewer inherit the parent model. Custom `.claude/agents/*.md` `model:` and the Agent tool `model` parameter accept `haiku|sonnet|opus|inherit|<route-id>`; `CLAUDE_CODE_SUBAGENT_MODEL` overrides globally. Only role-default requests fall back to the session model (`policies.roleOnUnavailable: session`); explicit model ids never do (`explicitModel: strict`). Adding a model to `roles.tiers.sonnet`: order determines the default (first statically available entry wins → `is_family_default` → Desktop env); a runtime failure falls back to the session model, not to the next tier entry.

## 7. Feature notes: dictation, terminal, computer use, browser, Cowork

| Feature | Status in 3p mode | Notes |
|---|---|---|
| **Code tab / terminal** | Works | Embedded Claude Code harness. Needs the Claude Code CLI binary: preseed per `PLAN.md` §12 (e.g. `Claude.app/Contents/Resources/preseed/claude-code/darwin-arm64.zst` and/or `userData/claude-code/<sha256>/`) because the guard denies `downloads.claude.ai`. Terminal sessions use bundled `node-pty`; `assemble.sh` keeps `spawn-helper` executable and re-signs it. |
| **Local dictation** | Works (offline) | `asr/` helper uses `SFSpeechRecognizer` with `requiresOnDeviceRecognition = true`; loopback WebSocket `ws://127.0.0.1:27184/user/dictation/stream` (subprotocol `claude.dictation.v1`). Pauses: the on-device recognizer restarts its hypothesis without a `final`/`error`; `dictation-server.cjs` detects the restart and commits the previous phrase (`TranscriptText`+`TranscriptEndpoint`) before showing the next one, so text spoken before a pause is kept. TCC prompts for Microphone/Speech Recognition on first use (attributed to `SpeechHelper.app` via `disclaim-spawn`). Language: system, `--language` from the webview, or `CLAUDE_LOCAL_ASR_LOCALE`. Set `dictationEnabled:false` to turn off. Env: `CLAUDE_LOCAL_ASR_DIR` (default `Resources/asr`, falls back to `<repo>/asr`), `CLAUDE_LOCAL_ASR_PORT` (27184), `CLAUDE_LOCAL_DICTATION_DEBUG=1`. |
| **Computer use** | Not available natively | Stock computer use is 1p-only. Use a third-party computer-use MCP server (local stdio MCP servers work in 3p) with a vision model behind the gateway. The DMG's `computer_use.node`/`app-cu-helper` are present in the bundle but not wired in 3p. |
| **Built-in browser** | Works, filtered | `builtinBrowserEnabled: true`; general web is allowed, Anthropic/telemetry hosts are denied by the guard. Set `false` to disable. |
| **Cowork (Claude-tab tasks / Linux VM)** | Optional | Requires the VM bundle (`sources/vm-bundle/<sha>`, ~1.4 GB) and `smol-bin.arm64.img` from the DMG, preseeded per `PLAN.md` §12. Without them the VM cannot boot while Anthropic hosts are blocked and the Claude tab falls back to chat. VM traffic does not go through the Electron proxy. |
| **WebFetch** | Works locally | `skipWebFetchPreflight: true`; domain limits via the guard. |
| **Web search** | Local MCP | `localsearch` MCP (`web_search`, `fetch_url`) replaces the built-in server-side WebSearch. |
| **Auto-approve (auto mode)** | Works via provider-side safeguards | `autoModeEnabled: true`, `inferenceGatewayAutoModeServerChecks: true`; every normal request carries `safeguards`/`safeguard_results` answered by the haiku-role judge (Muse). Built-in classifier fallback (pre-2027) is still handled for its `security monitor` requests. |
| **Claude in Chrome, connectors, cloud sessions, marketplace** | Not available / disabled | Anthropic-hosted. |

## 8. Verification checklist

Automated static checks:

```bash
bash scripts/verify.sh
```

It fails if: forbidden artifacts are tracked (`sources/`, `keys.env`, `*.log`, `*.zst`, `*.dmg`, `*.asar`, `build/app/`, `node_modules/`, …), `gateway/keys.env` exists but is not gitignored, token-like strings or the real `MINIMAX_API_KEY` prefix appear in candidate files, hardcoded `/Users/<name>` paths exist, or any JSON/plist/JS/shell file fails syntax/lint; it also checks `managed.json` ≡ `managed.plist`.

Manual checks after building:

- [ ] `bash scripts/verify.sh` exits 0.
- [ ] `git status --short` shows no untracked artifacts; `git ls-files` lists only our scripts/config/docs.
- [ ] `ls build/app/Claude.app/Contents/Resources` shows `app.asar`, `app.asar.unpacked/`, `ion-dist.asar`, `managed.plist`, `asr/`, `smol-bin.arm64.img`.
- [ ] `codesign --verify --deep --strict build/app/Claude.app` succeeds; `plutil -lint build/app/Claude.app/Contents/Resources/managed.plist` is OK.
- [ ] `node build/tools/patch-asar.mjs` reports all 48 patches `already applied` on the built tree.
- [ ] `curl -s http://127.0.0.1:27183/v1/models` returns the routes in `gateway/providers.json`; `gateway/gateway.log` shows `gateway (routes: …) listening on 127.0.0.1:27183`.
- [ ] Model ping returns HTTP 200 for each route id whose provider has a key (`POST /v1/messages` with `max_tokens: 1`; see `AGENTS.md` §6; skip unkeyed examples such as `grok-4.7`).
- [ ] Guard tests (§4 / `AGENTS.md` §7): `claude.ai`, `api.anthropic.com`, `sentry.io` via the proxy → 403; `example.com` → 200.
- [ ] `./guard/run.sh` opens the Claude window with no Anthropic login; `build/m1.log` contains `[bootstrap] managed plist = …/managed.plist` and `asr: local dictation server started`.
- [ ] Model picker shows every model from gateway `/v1/models` (or `inferenceModels` when set); the config health check (`getConfigHealth`) reports no warnings.
- [ ] `guard/guard.log` shows no unexpected allowed Anthropic/telemetry hosts.
- [ ] Manual smoke: send a message in a Code session (model from `inferenceModels`), switch model/effort in the picker, press Dictate and see text inserted (after granting Microphone + Speech Recognition), and `web_search` from the MCP server.

## 9. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `assemble: WARNING smol-bin.arm64.img not found` | The original app isn't at `/Applications/Claude.app`; pass `SMOL_SRC=/path/to/smol-bin.arm64.img` (extract it from the DMG). Cowork VM will time out without it. |
| Gateway returns 500 `MINIMAX_API_KEY missing in keys.env` | Create `gateway/keys.env` from `gateway/keys.env.example` and fill in the key; or export it in the gateway's environment. |
| Gateway returns 403/503 with `GEO-…` logs | Geo guard: provider lists your exit country in `blockedCountries` (403), or `ipinfo.io` is unreachable (503, fail-closed). Use a VPN, adjust `blockedCountries`, or `GEO_GUARD_DISABLED=1` for local testing. |
| App still asks for an Anthropic login | The managed plist wasn't picked up. Check `build/m1.log` for `[bootstrap] managed plist =`; ensure `managed.local.plist` was rendered before `assemble.sh`; or install the plist under `/Library/Managed Preferences/com.anthropic.claudefordesktop.plist`. |
| Code session hangs / tries `downloads.claude.ai` | Preseed the Claude Code CLI binary (`PLAN.md` §12); the guard blocks Anthropic downloads. |
| Dictation button missing or helper aborts (TCC SIGABRT) | Rebuild `asr/` (section 2.4) and re-run `assemble.sh` so `Resources/asr/{disclaim-spawn,speech-helper,SpeechHelper.app}` exist; confirm `node build/tools/patch-asar.mjs` was applied (CSP + `dictationAvailable`); grant Microphone + Speech Recognition to `SpeechHelper.app`. |
| `patch-asar: FAILED … expected 1 match, found 0` | The extracted chunk isn't from Claude Desktop 19.56994.1 (or was already modified); re-extract `sources/dmg/app.asar.orig` and check the DMG version. |
| `verify.sh` fails on the secret/path scan | A real key or `/Users/<name>` path leaked into a tracked file; move it to a gitignored file or replace it with a placeholder. |

## 10. Secrets and repository hygiene

- **Never commit**: Anthropic proprietary code/binaries (DMG contents, `app.asar`, `ion-dist.asar`, extracted tree, `Helpers/`, `app.asar.unpacked`, `smol-bin.arm64.img`, `claude.zst`, VM images, Electron zip), `gateway/keys.env`, logs, local configs (`build/config/managed.local.*`), built ASR binaries, `build/ud*`, `node_modules/`. `.gitignore` covers all of these and `scripts/verify.sh` fails if any becomes tracked.
- **Keys**: the real provider key lives only in the gitignored `gateway/keys.env` (or the gateway's process env). The tracked templates carry placeholders only: `gateway/keys.env.example` (empty values), `build/config/managed.json` with `inferenceGatewayApiKey: "YOUR_LOCAL_GATEWAY_KEY"` (the gateway does not validate inbound auth; a real provider key must never be baked into the app bundle), and `/ABSOLUTE/PATH/TO/OpenClaudeDesctop` for paths.
- `scripts/verify.sh` scans tracked/candidate files for token-like strings (`sk-…`, `ghp_…`, `AKIA…`, JWTs, `*_API_KEY=<value>` in non-example files), for fragments of the real key from `gateway/keys.env` (if present; the value is never printed), and for hardcoded `/Users/<name>` paths.

## Reference links

- Claude Desktop download: https://claude.ai/download
- Electron releases: https://github.com/electron/electron/releases/tag/v45.8.2
- Claude Code CLI releases: https://downloads.claude.ai/claude-code-releases/latest (pinned `2.1.355` in the app manifest)
- VM bundle hash: https://downloads.claude.ai/releases/darwin/universal/19.56994.1/vm_hash
- Managed-config schema notes and network audit: `PLAN.md` (§3, §12, §14)
- MIT + NO CLAUDE License (MITNC-1.0) canonical text: https://github.com/delip/autorubric/blob/main/LICENSE

## License

[`MIT + NO CLAUDE License (MITNC-1.0)`](LICENSE) — a modified MIT license with a no-Anthropic exclusion; not an OSI-approved license. See [Legal notice](#legal-notice).
