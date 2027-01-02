# AGENTS.md — agent onboarding runbook

You are setting up a local, third-party-inference (3p) repack of **Claude Desktop 19.56994.1**
(macOS arm64) on stock **Electron 45.8.2**, wired to a local Anthropic-compatible gateway, without an
Anthropic account. Follow this file top to bottom; run every command from the repository root.
Deep reference (tables, provider options, patch details, troubleshooting): [docs/REFERENCE.md](docs/REFERENCE.md).
Human overview: [README.md](README.md).

## 0. Mission and end state

End state on disk:

- `build/app/Claude.app` — ad-hoc signed, managed 3p config inside, gateway models in the picker,
  local dictation bundled, original icons;
- `gateway/keys.env` (gitignored) with the user's provider key; gateway listening on
  `127.0.0.1:27183`; guard on `127.0.0.1:18888`; local dictation server on `127.0.0.1:27184`;
- the app launched through `./guard/launch-app.sh` (LaunchServices/TCC launch);
- `bash scripts/verify.sh` green; runtime checklist (§11 here / REFERENCE §8) passes.

## 1. Invariants — read before touching anything

- **Never commit Anthropic proprietary code or binaries**: DMG contents, `app.asar`, `ion-dist.asar`,
  extracted tree, `Helpers/`, `app.asar.unpacked/`, native addons, `smol-bin.arm64.img`, Claude Code
  CLI (`claude.zst`), VM images, Electron zip. They live only under gitignored `sources/` and
  `build/`. `scripts/verify.sh` fails if any of them becomes tracked.
- **Never commit secrets**: only `gateway/keys.env.example` (empty values) and managed-config
  placeholders (`YOUR_LOCAL_GATEWAY_KEY`, `/ABSOLUTE/PATH/TO/OpenClaudeDesctop`, `node`) are tracked.
  `gateway/keys.env` and `gateway/openai-plan-auth.json` are gitignored. Never print key values.
- **Do not write VPN/geo/quota/price/provider-policy notes into prompts, agent descriptions or
  managed config environment text.** Keep `autoModeRules.environment` about the local setup only.
- **Tracked files you may edit**: `README.md`, `AGENTS.md`, `docs/*`, `PLAN.md`, `LICENSE`,
  `DOWNLOADS.sha256`, `scripts/*`, `gateway/*` (not `keys.env`), `guard/*`, `search/*`, `asr/*`
  sources, `build/assemble.sh`, `build/entitlements.plist`, `build/tools/*`, `build/asar-src/*`,
  `build/config/managed.{json,plist}`.
- **Generated, gitignored**: `sources/`, everything else under `build/` (extracted tree
  `build/asar-src-app/`, `build/electron-extracted/`, `build/ion-dist-src/`, `build/ud/`,
  `build/ud-3p/`, `build/app/`, logs, `build/config/managed.local.*`), `asr/{SpeechHelper.app,
  speech-helper,disclaim-spawn}`, `gateway/keys.env`, `node_modules/`, `*.log`, `*.pid`.
- Commit or push only when the user explicitly asks.
- Do not modify MiniMax Code's own state (`~/.minimax`).
- **TCC caveat**: Computer Use / Screen Recording permissions are bound to the ad-hoc signature of
  `Claude.app`. Every re-sign (any change to `managed.plist`, `app.asar`, `asr/`, etc. followed by
  `assemble.sh`) invalidates them — tell the user and re-grant after the final build.

## 2. Prerequisites

```bash
command -v node npm npx python3 curl ditto codesign plutil hdiutil clang git
node --version            # >= 22
command -v swiftc zstd || true   # swiftc from Xcode Command Line Tools; zstd for VM images
```

- Apple Silicon Mac, ~20 GB free disk.
- A legitimately obtained Claude Desktop DMG (e.g. `~/Downloads/Claude.dmg`).
- The user's provider API key (MiniMax by default). If it is missing, ask the user — never invent,
  print or commit a key. Everything except real model calls works without it.
- Optional: Xcode + iOS Simulator runtime; Android SDK + an AVD; `gh` only for pushing.

## 3. Ordered runbook

### Step 1 — Prepare pieces from the DMG

```bash
bash scripts/prepare-dmg.sh ~/Downloads/Claude.dmg     # or pass the DMG path as an argument
```

Copies into `sources/dmg/`: `Info.plist`, `app.asar.orig`, `ion-dist.asar.orig`,
`app.asar.unpacked/`, `Helpers/`, `entitlements/Claude.entitlements.plist`,
`smol-bin.arm64.img`, icon assets, `ElectronFramework-Info.plist`.

**Checkpoint** — script prints `Claude Desktop 19.56994.1, bundled Electron Framework 45.8.2` and the
file list; `ls sources/dmg/app.asar.orig sources/dmg/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper` succeeds.

### Step 2 — Resolve versions and download companion pieces

```bash
bash scripts/resolve-versions.sh          # writes sources/versions.env (APP_VERSION, ELECTRON_VERSION, VM_HASH, CLI_VER)
cat sources/versions.env                  # verify non-empty; if CLI_VER is a newer 'latest', pin the app's version: export CLI_VER=2.1.355
bash scripts/download-sources.sh          # Electron zip + unzip, CLI darwin/linux, VM bundle, optional claude-ssh; checks DOWNLOADS.sha256
# bash scripts/download-sources.sh --skip-vm   # Code-only, skip the 1.3 GB Cowork VM bundle
```

**Checkpoint**: `build/electron-extracted/Electron.app` exists;
`sources/claude-code/2.1.355/{darwin-arm64,linux-arm64}/claude.zst` exist; for the full setup
`sources/vm-bundle/9430e0e7c16654c4944a5c333c49c2909fb8fc00/{rootfs.img.zst,vmlinuz.zst,initrd.zst,initrd-micro.zst}` exist.
The embedded CLI manifest in the app (printed in Step 3 if you want) lists the pinned CLI version and
checksums; they must match the downloaded `claude.zst` files.

### Step 3 — Extract, add offline assets, patch, repack

```bash
npm --prefix build/tools install
rm -rf build/asar-src-app && mkdir -p build/asar-src-app
build/tools/node_modules/.bin/asar extract sources/dmg/app.asar.orig build/asar-src-app
cp build/asar-src/bootstrap.js build/asar-src/package.json build/asar-src-app/
cp -R sources/dmg/app.asar.unpacked/. build/asar-src-app/
node scripts/fetch-offline-assets.mjs      # optional but recommended: offline /libs (118 files) + 40 Design fonts; SHA-256 verified
node build/tools/patch-asar.mjs            # 48 anchored patches; fails loudly if an anchor does not match
rm -rf build/asar-src-app/compile-cache    # stale V8 bytecode cache must not shadow patched JS
ASAR_SRC="$PWD/build/asar-src-app" node build/tools/pack.mjs
```

`fetch-offline-assets.mjs` accepts a target directory and `--runtime-dir=…`; it copies the two
`AnthropicSerif-*.woff2` files from the extracted app's own `resources/frame/runtime/_runtime` and
fetches everything else from public CDNs (pinned URLs + checksums). Missing
`libs/imagine/ui-cards-22/ui-cards.mjs` is only a warning (optional Anthropic card bundle).

**Checkpoint**: patcher reports all 48 patches `applied`/`already applied` and exits 0;
`ls -la build/app.asar build/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper`
and `test -x build/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper`.
Optional manifest check: parse `build/asar-src-app/.vite/build/index.chunk-hq0lnea9.js` for
`JSON.parse('{..."platforms"...}')` blocks to read the CLI/`claude-ssh` versions and checksums.

### Step 3b — ion-dist patch (optional, recommended)

```bash
rm -rf build/ion-dist-src
build/tools/node_modules/.bin/asar extract sources/dmg/ion-dist.asar.orig build/ion-dist-src
node build/tools/patch-ion-dist.mjs build/ion-dist-src
build/tools/node_modules/.bin/asar pack build/ion-dist-src build/ion-dist.asar
```

Fixes the Artifacts gallery empty state (no blank placeholder tiles with an empty list).
`assemble.sh` copies `build/ion-dist.asar` when present, else the original.

### Step 4 — Managed config and auto-mode policy

```bash
cp gateway/guard-policy.example.json gateway/guard-policy.json   # if not present yet; edit rules if the user wants
node scripts/sync-policy.mjs     # copies autoModeRules + enables auto mode/server checks; rewrites managed.plist
bash scripts/apply-config.sh     # renders build/config/managed.local.json + managed.local.plist (placeholders filled)
```

**Checkpoint**: `plutil -lint build/config/managed.local.plist` OK;
`build/config/managed.local.json` has `deploymentMode: "3p"`, `inferenceGatewayBaseUrl:
"http://127.0.0.1:27183"`, `managedMcpServers[0].name: "localsearch"` with the absolute path to
`search/search-mcp.mjs`. The template sets `allowedEgressHosts: ["*"]` so the Code-session Bash
sandbox has normal network access (absent → fail-closed, ssh/scp/curl/git blocked). Edit the tracked
template `build/config/managed.json` (not `.local`), re-run `sync-policy.mjs` (if policy changed) and
`apply-config.sh`.

### Step 5 — Local dictation helper (optional; enabled by default)

The helper uses Apple SpeechAnalyzer + DictationTranscriber (macOS 26+; same on-device models as
system Dictation) and is wrapped in `SpeechHelper.app` and launched through `disclaim-spawn`:

```bash
cd asr
swiftc -O -parse-as-library -framework Speech -framework AVFoundation -framework CoreMedia -o speech-helper speech-helper.swift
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

`-Wl,-undefined,dynamic_lookup` resolves the private `responsibility_spawnattrs_setdisclaim` symbol at
runtime. If you skip this step, set `dictationEnabled: false` in `managed.json` before Step 6.

**Checkpoint**: `ls asr/speech-helper asr/disclaim-spawn asr/SpeechHelper.app/Contents/MacOS/speech-helper`.

### Step 6 — Assemble and ad-hoc sign

```bash
bash build/assemble.sh
```

Builds `build/app/Claude.app` from Electron + `app.asar` + DMG pieces, copies `managed.local.plist`
(or the template), `asr/`, `Helpers/`, icons and `smol-bin.arm64.img` (from `sources/dmg/` or
`/Applications/Claude.app`), fixes `spawn-helper`, ad-hoc signs with `--options runtime` and the
reduced `build/entitlements.plist`, verifies.

**Checkpoint**: `codesign --verify --deep --strict build/app/Claude.app` succeeds;
`ls build/app/Claude.app/Contents/Resources | grep -E 'app\.asar|ion-dist|managed\.plist|asr|smol-bin'`
shows all; `plutil -lint …/Resources/managed.plist` OK. Re-run `assemble.sh` after changing
managed config, `asr/`, `app.asar` or `ion-dist.asar`.

### Step 7 — Provider keys and gateway

```bash
cp gateway/keys.env.example gateway/keys.env   # gitignored; ask the user for MINIMAX_API_KEY (and others they use)
# edit gateway/keys.env (never print values)
```

`gateway/providers.json` defines routes/providers/roles (MiniMax by default; add any
Anthropic-compatible or `protocol: "openai"`/`"responses"` provider; hot-reloaded on mtime).

Ban-safety guards (only relevant when routing to OpenAI/ChatGPT or xAI/Grok): the gateway enforces
`blockedCountries` geo checks (TTL cache / geo detector; 403 blocked, 503 fail-closed), and the
network guard logs every host. The optional pf firewall helper
(`sudo bash guard/firewall-ai-block-install.sh`) allows OpenAI/xAI Cloudflare IPs only on the
interface of the current default route when it is a `utunN` tunnel (full-tunnel VPN such as Happ;
fail-closed with no pass rule otherwise) and drops egress to them on every other interface; run it
only if the user asks (needs sudo; undo steps are in README section 9).
`./guard/launch-app.sh` starts the gateway if `127.0.0.1:27183` is not listening; to test manually:
`node gateway/server.mjs`.

**Checkpoint**: `curl -s http://127.0.0.1:27183/v1/models` returns your routes; `gateway/gateway.log`
shows `gateway (routes: …)` and requests; `curl -s http://127.0.0.1:27183/` → `{"ok":true,...}`.

### Step 8 — Launch behind the guard

```bash
./guard/launch-app.sh      # starts gateway + guard (18888), opens build/app/Claude.app via LaunchServices (TCC -> Claude.app)
# ./guard/run.sh [args]    # alternative: direct exec behind the proxy (logs; TCC falls on the caller)
```

**Checkpoint**: a Claude window opens with **no Anthropic login**; app log (`build/m1.log` for
`run.sh`, app logs under the userData dir) contains `[bootstrap] userData -> …`, `managed plist = …`,
and (if dictation is on) `asr: local dictation server started at ws://127.0.0.1:27184/user/dictation/stream`.
Guard log: `guard/guard.log` shows the app's allowed requests and no unexpected Anthropic/telemetry hosts.

### Step 8b — Native install (optional, when the user wants it like a stock app)

```bash
bash scripts/install-native.sh --migrate-profile   # copies app to /Applications/Claude.app, profile to ~/Library/Application Support/ClaudeLocal-3p, creates LaunchAgents
open -a Claude                                    # Spotlight/Dock launch; gateway+guard start at login via launchd
```

Use `--replace-app` on later rebuilds (target already exists). The copy keeps the same ad-hoc
signature, so TCC grants should survive (re-grant if macOS asks). Logs:
`~/Library/Application Support/ClaudeLocal/logs-3p/main.log`, `gateway/gateway.launchd.log`,
`guard/guard.launchd.log`; LaunchAgents: `local.oap.claude-{gateway,guard,env}` in
`~/Library/LaunchAgents/`.

### Step 9 — First-run permissions

1. **Keychain**: after signing/re-signing macOS may prompt for `Claude Safe Storage` — choose
   Allow/Always Allow (or `security delete-generic-password -s "Claude Safe Storage"` before launch).
2. **Computer use (desktop apps)**: when the user asks to test computer use, the app shows a
   "Claude wants to use your computer" card. The real bundle is
   `build/app/Claude.app` (`com.anthropic.claudefordesktop`), **not** the `Claude Code.app`
   launcher. Ask the user to grant, for `Claude.app`:
   - **Privacy & Security → System & App Protection Override** (`+`, add the app, then click
     **Override System Protections**, not "Choose Apps", confirm with Touch ID/password);
   - **Privacy & Security → Screen & System Audio Recording** (enable `Claude`).
   Then press **Continue** in the card. Re-signing `Claude.app` invalidates these grants.
   Built-in browser computer use needs no extra grants.
3. **Dictation**: allow Microphone + Speech Recognition for `SpeechHelper.app` on first use.
4. **iOS Simulator (optional)**: Xcode + iOS Simulator runtime (`xcodebuild -downloadPlatform iOS`),
   devices created in Xcode; tested in a **Code session** (`sessionType: "ccd"`, not Cowork/project
   chats) — the first tool call shows a consent card (`Allow Claude to use <device>?`).
5. **Android Emulator (optional)**: JDK 17, Android SDK `cmdline-tools`, `platform-tools`,
   `emulator`, arm64 system image under `~/Library/Android/sdk`, an AVD (e.g. `Pixel_10`),
   `adb`/`emulator` on PATH; same Code-session consent card.
6. **Web search / Projects**: `localsearch` MCP (`web_search`, `fetch_url`) is attached to regular
   chats/threads and Code sessions. Project **main chats** (`sessionType: "main_chat"`) are
   coordinators with a reduced tool set (thread management only, no shell/web/connectors) and their
   context ring stays empty — start a thread or use a Code session for full tools.

### Step 10 — Verify and report

```bash
bash scripts/verify.sh
```

Then go through [docs/REFERENCE.md §8](docs/REFERENCE.md#8-verification-checklist) (runtime checks:
gateway `/v1/models` + model ping 200, guard 403/200 tests, app opens without login, picker/effort
menus, dictation, MCP web_search, optional emulators/computer use). Report to the user: what was
built, where it is, what remains unverified, and any command that failed (with the exact error).

## 4. Where to look next

| Need | File |
|---|---|
| Managed config keys (55 keys), exact working config | `docs/REFERENCE.md` §1 |
| All 48 patches + ion-dist patch + bootstrap behavior | `docs/REFERENCE.md` §1, §6 |
| Gateway providers/protocols/roles/geo guard/OpenAI plan auth | `docs/REFERENCE.md` §2 |
| Network guard policy, tests, Dock launcher | `docs/REFERENCE.md` §3 |
| Local web search MCP | `docs/REFERENCE.md` §4 |
| Auto mode judge, safeguards prompt, guard policy | `docs/REFERENCE.md` §5 |
| Offline /libs, Design fonts, simulators, computer use, projects | `docs/REFERENCE.md` §6 |
| Dictation protocol, preseeding CLI/VM offline | `docs/REFERENCE.md` §7 |
| Troubleshooting table | `docs/REFERENCE.md` §9 |
| Secrets / repo hygiene | `docs/REFERENCE.md` §10 |

## 5. Common failures (quick table)

| Symptom | Fix |
|---|---|
| `patch-asar: FAILED … expected 1 match, found 0` | Wrong app version or already-modified tree: re-extract from `sources/dmg/app.asar.orig`; verify DMG version (`prepare-dmg.sh` prints it); re-anchor the listed patch for another version. |
| `download-sources: ELECTRON_VERSION / CLI_VER is empty` | `prepare-dmg.sh` needs the Electron Framework plist; or export `ELECTRON_VERSION=45.8.2 CLI_VER=2.1.355`. |
| `assemble: WARNING smol-bin.arm64.img not found` | Pass `SMOL_SRC=$PWD/sources/dmg/smol-bin.arm64.img` or re-run `prepare-dmg.sh`. Cowork VM times out without it. |
| Gateway 500 `… missing in keys.env` | Create `gateway/keys.env` from `gateway/keys.env.example` and fill the provider key. |
| App still asks for Anthropic login | Managed plist not picked up: check app log for `[bootstrap] managed plist =`; re-run `apply-config.sh` + `assemble.sh` (and re-grant TCC afterwards). |
| Code session hangs / tries `downloads.claude.ai` | Preseed CLI/VM (REFERENCE §7); guard blocks Anthropic downloads. |
| Computer use card stays disabled | Grant for the real `Claude.app`: System & App Protection Override (`+` → app → **Override System Protections**) + Screen & System Audio Recording; then Continue. Re-grant after every re-sign. |
| Simulator/emulator tools missing in chat | They exist only in **Code sessions** (`sessionType: ccd`), not Cowork/projects; ensure `iosSimulatorEnabled: true` in managed config and restart the app. |
| Claude Code compact takes minutes / "Longer than usual" | The gateway rewrites compaction as 3 parallel summary parts (`COMPACT-PARALLEL-DONE … parts_out=…`; real 4 MB compact: 68.5 s, 6025 out tokens; config `GATEWAY_COMPACT_ROUTES` / `GATEWAY_COMPACT_EFFORT=medium`). The old 8–15 min single-request path only runs after `COMPACT-PARALLEL-FALLBACK` or with `GATEWAY_COMPACT_PARALLEL=0`. Do not queue duplicate `/compact`; WS/HTTP timeouts are 60 min (REFERENCE §3.1). |
| `Credentials rejected` / `openai-plan auth: fetch failed` | Access token expired; transient refresh failure (check `gateway.log` for the cause code: `OPENAI-PLAN refresh attempt N/8 failed (…)` / `fetch failed [CODE]`; 8 attempts with backoff 0.5→30 s + 15 s per-attempt timeout already run, each via the geo-guarded fetch — GEO-BLOCK/GEO-FAIL are non-retryable). Run `cd gateway && node openai-plan-auth.mjs models` to refresh, check `status`, retry in Claude (no gateway restart needed). |
| `verify.sh` fails | Fix reported cause: forbidden tracked artifacts, missing ignore rule, token-like string/path in tracked files, JSON/plist syntax, `managed.json` ≠ `managed.plist` (run `sync-policy.mjs`), or placeholder key changed. |
