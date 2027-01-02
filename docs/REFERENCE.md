# Reference

Deep reference for the local Claude Desktop repack. Start with [README.md](../README.md) for the
step-by-step setup and [AGENTS.md](../AGENTS.md) for the agent runbook; this file collects the
detailed tables, provider/gateway notes, patch list, feature notes and troubleshooting.


# 1. Managed config and patches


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
| `allowedEgressHosts` | `["*"]` | tool egress for the Code Bash sandbox (and built-in browser/preview). Absent → fail-closed `[]`: Bash sandbox blocks all network (ssh/scp/curl/git). A narrow list also limits browser/preview egress to those hosts. Desktop remote SSH sessions stay off (`sshHostAllowlist` unset) |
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


---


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
  `SpeechHelper.app/Contents/MacOS/speech-helper` (SpeechAnalyzer + DictationTranscriber, macOS 26+) launched through `disclaim-spawn` when present;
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

With the template, `inferenceModels` is unset and `modelDiscoveryEnabled: true`: the picker and tier roles come from gateway `GET /v1/models`. `roles.tiers` is the single source of truth: each tier is an ordered chain of route ids (e.g. `sonnet: [deepseek-flash, grok-4.7]`, `opus: [minimax-m4]`, `haiku: [muse-glimmer-1.5-fp8]`); membership sets `anthropic_family_tier` and the first statically available entry gets `is_family_default` (providers with `enabled: false`, invalid baseUrl or missing `apiKeyEnv` when `keyOptional` is not true are skipped; none available -> first id sentinel). `policies.explicitModel: strict`: unknown model ids error without default fallback and upstream errors pass through unchanged. `policies.roleOnUnavailable: session`: role-default requests (titles/background/Explore/statusline) fall back to the session model recorded from `x-claude-code-session-id` on main-loop requests (tools present, no agent header) when the role model is statically unavailable or fails pre-stream; explicit non-role models never fall back. Config validation rejects unknown role routes, duplicate tier membership, conflicting route `tier`/`familyTier`, and invalid policy values; a bad reload logs `CFG-ERR` and keeps the last good config. Per-model `contexts` feed `CLAUDE_LOCAL_MODEL_CONTEXT_MAP`; `efforts` feed the native effort menu via `effort_levels`; `label`/`description` drive the picker. Claude Code auto-compact follows its native rule: threshold = `autoCompactWindow` − 33,000 (stock Claude 200K → 167K, 1M → 967K). `autoCompactWindow` also caps the effective window (min 100000; a smaller model maximum still wins) and there is no separate threshold key (`autoCompactThreshold` is ignored, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` does not change it). For gateway-routed third-party models keep a safety margin: set `modelSettings.<route>.autoCompactWindow` to ~80% of the provider context (800000 for 1M routes, 400000 for Grok 500K) so compaction triggers at 767000/367000 — native 967K sits too close to provider effective input ceilings (gpt-6.3-astra accepted ~893K then rejected ~898K with `context_length_exceeded`) and makes each request much slower. Providers support `enabled` and `keyOptional` (true for keyless local OpenAI endpoints such as alfa).


---


# 2. Gateway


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
    "endpoint": "https://api.country.is/",
    "endpoints": [
      "https://api.country.is/",
      "https://ipwho.is/",
      "https://get.geojs.io/v1/ip/geo.json",
      "https://ident.me/json",
      "https://ipinfo.io/json"
    ],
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
      "keyOptional": true,
      "documents": false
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
      ],
      "documents": false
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
- `providers.<id>.protocol: "openai"` switches the provider to the Anthropic↔OpenAI Chat Completions translator (`POST <baseUrl>/chat/completions`); `apiKeyEnv` is sent as `Authorization: Bearer` (may be omitted for keyless local endpoints). Add `chatTemplateKwargs: true` only for vLLM/Qwen endpoints — it sends `chat_template_kwargs.enable_thinking`, which other OpenAI-compatible vendors reject. Reasoning controls go out as `reasoning_effort`, clamped to the route's `efforts`. `zstdRequest: true` sends large (>32 KB) JSON bodies with `Content-Encoding: zstd` (supported by Grok and OpenAI Responses; MiniMax rejects it). If an upstream rejects zstd with 400/413/415 the gateway retries once uncompressed (`ZSTD-RETRY`); disable globally with `GATEWAY_REQUEST_ZSTD=0`.
- Example — Grok 4.7 (xAI; OpenAI-compatible, 500k context, efforts low/medium/high/xhigh, key from console.x.ai → API Keys): provider `"grok": {"baseUrl": "https://api.grok.com/v1", "protocol": "openai", "apiKeyEnv": "XAI_API_KEY", "blockedCountries": ["RU", "BY", "IR", "KP", "SY", "CU"]}`, route `"grok-4.7": {"provider": "grok", "upstreamModel": "grok-4.7", "efforts": ["low", "medium", "high", "xhigh"], "contexts": [500000]}`, picker entry `{"name": "grok-4.7", "labelOverride": "Grok 4.7", "maxEffort": "xhigh", "supports1m": false}`, and `XAI_API_KEY=` in `gateway/keys.env`. A Grok Build dashboard key (`crsr_…`) authenticates the Grok Build agents API, not model inference — use the Grok API key. The gateway sends `x-grok-conv-id: <claude session id>` on xAI hosts for sticky prompt-cache routing (per xAI prompt-caching docs); OpenAI-protocol DONE logs include `cr=`/`cw=`.
- **Input modalities (`vision`, `documents`, `audio`, `video`)**: set per provider or per route (route overrides provider) in `providers.json`; `/v1/models` exposes them as `vision`/`documents`/`audio`/`video`. Defaults: `vision: true`; `documents: true` for Responses/Anthropic providers and `false` for Chat Completions providers (no document part); `audio`/`video: false`. A request carrying unsupported media is rejected locally with `400 invalid_request_error` (`model "…" does not support image input …`, log `CAP-REJECT`). `alfa` (Muse) serves images (its vLLM deployment `10.148.80.7:30014` now runs media processing) and has `documents: false` (Chat Completions: text/plain documents are inlined, binary documents are rejected); if the vLLM server loses its media worker (`503 no_media_ref_capable_worker`, no `mm_processor`), set `vision: false` there to return a clear local 400 until worker-side media processing / `--mm-processing auto` is restored.
- **Multimodal translation**: `anthropicToOpenAI` sends images as `image_url`, inlines `text/plain`/JSON documents, replaces binary documents/audio/video with explicit placeholders, and for images inside `tool_result` (a Chat Completions `tool` message cannot carry images) appends a follow-up user message with the image parts. `anthropicToResponses` maps `tool_result` content to `function_call_output.output` (plain string when text-only, else `[{type:"input_text"}, {type:"input_image"}, …]`), PDF documents to `input_file` (`filename` + `file_data` data URL), text documents to `input_text`. Anthropic-protocol providers receive the original body unchanged.
- **count_tokens** (`POST /v1/messages/count_tokens`) is answered locally with the same approximate accounting as Codex CLI (`codex-rs core/src/context_manager/history.rs`): `ceil(UTF-8 bytes / 4)` for text and JSON tool arguments, 1844 tokens per image (fixed 7373-byte resized-image budget; base64 data is never counted as text), ~1800 tokens per PDF page (`/Type /Page` count, fallback 1 page), 1000 per audio/video block.
- **Endpoints**: `POST /v1/messages` (JSON or SSE; only `model` is rewritten to `upstreamModel`; `anthropic-beta`/`anthropic-version` forwarded except the safeguards beta, which the gateway answers locally) and `GET /v1/models` (routes as models).
- **Server-side auto-mode safeguards**: on requests with top-level `safeguards: [{type:"dangerous_tool_use", classifier_context:{…}}]` the gateway strips the field before the upstream, has the haiku-role model (`roles.tiers.haiku`, currently Muse) judge every returned `tool_use`, and returns `safeguard_results` (`status.tool_uses[id] = {"type":"evaluated","outcome":"not_flagged"|"flagged","explanation"?}` or `{"type":"unavailable","reason":"timeout"|"error"|"truncated"}` / `{"type":"unsupported"}`) at the top level (non-stream) or inside `message_delta.delta` (stream) with unchanged `tool_use` ids. Logs: `SAFEGUARDS-REQ dangerous_tool_use`, `SAFEGUARDS tools=N flagged=K unavail=U judge=… ms=…`.
- **Inbound auth**: the gateway does not validate `Authorization`; the managed key only has to be non-empty (placeholder `YOUR_LOCAL_GATEWAY_KEY` is fine). The gateway listens on `127.0.0.1` only.
- **Local startup health probe**: Claude Desktop's `ConfigHealth` probe (`POST /v1/messages` with a single user message `.` and `max_tokens: 1`, no system/tools/stream) is answered locally with HTTP 200 (`LOCAL-HEALTH`, no upstream call, so no provider ping at launch). Set `GATEWAY_LOCAL_HEALTHCHECK=0` to forward it instead.
- **Geo guard** (`gateway/geo-guard.mjs`, shared with `openai-plan-auth.mjs`): for providers with `blockedCountries`, the exit IP country is taken from a TTL cache (`geo.cacheTtlSec`, one `{ip,country,ts,endpoint,iface}` entry) or, on a miss, fetched from `geo.endpoint` / `geo.endpoints` (the cache entry is reused only while the default-route interface — macOS `route -n get default` — equals the `iface` recorded at lookup time, so toggling the VPN app off or a tunnel crash invalidates a cached foreign country immediately instead of trusting it for the rest of the TTL) (round-robin start index per lookup, fallback on error/429, single-flight for parallel requests) and cached; blocked → HTTP 403, geo lookup failure → HTTP 503 (fail-closed). The gateway does not check routes — egress is restricted by the system firewall to the tunnel interface carrying the default route (§3.2). Logs: `GEO-OK … ep=<host> src=cache|endpoint cached=true|false`, `GEO-BLOCK`, `GEO-FAIL`. Testing: `GEO_GUARD_MOCK_COUNTRY=DE`, or `GEO_GUARD_DISABLED=1` to bypass.
- **Retries**: transient upstream connection failures (fetch rejects before response headers, e.g. `fetch failed`) are retried up to 2 times with exponential backoff (400 ms, 800 ms) and logged `UP-RETRY <provider>/<endpoint> attempt=N <err>`; timeouts/aborts are not retried.
- **Request body decoding**: collect the HTTP body as raw `Buffer` chunks and decode UTF-8 once (`Buffer.concat(chunks).toString('utf8')`) before `JSON.parse`. Never concatenate strings per chunk (`body += chunk`): a multi-byte character (Cyrillic/CJK/emoji) split at a chunk boundary turns into U+FFFD, corrupts the prompt and changes earlier history items between requests, breaking the OpenAI prompt-cache prefix.
- **Live context usage**: Claude Code builds the live context ring from `message_start.message.usage` (the stream-json `assistant` event copies it), while the exact usage arrives only in `message_delta`. Responses/OpenAI-chat streams and MiniMax (its `message_start` has zero input tokens) therefore put an estimate into `message_start.usage.input_tokens`: previous exact total for that session (from the last `message_delta`/`DONE`) plus appended request bytes divided by the adaptive bytes-per-token ratio; `message_delta` still carries exact totals that are written to the transcript. Without this the context ring stayed stale until the app reloaded the transcript.
- **Stateful Responses WebSocket (OpenAI ChatGPT plan)**: `gateway/responses-ws.mjs` keeps one `wss://api.openai.com/v1/responses` socket per Claude Code session+model (`sessionId|upstreamModel`) with `OpenAI-Beta: responses_websockets=2026-02-06` and permessage-deflate (`no_context_takeover` both sides). `previous_response_id` works only on the same socket even with `store:false`, so the first turn sends the full `input` and later turns send only new input items after the previous input + assistant items (prefix hash check; tools inherit from the previous response). Mismatch, socket close or connect/protocol failure logs `WS-RETRY-FULL` / `WS-CLOSE` / `WS-FALLBACK` and falls back to the HTTP POST path; `websocket_connection_limit_reached` reconnects and retries once (`WS-RETRY-CONNLIMIT`); a socket closed by upstream before the first event (close frame, `ws closed`, `ws ended`) reconnects on a fresh socket and retries the same request once (`WS-RETRY-CLOSE`) before falling back; close frames are logged with `code=… reason=…`. Logs: `WS-REQ … mode=full|delta items=… bytes=<sent>/<full>`, `UP 200 websocket … ws=…`, `DONE … ws=…`. Disable with `GATEWAY_RESPONSES_WS=0`; cap chains with `GATEWAY_RESPONSES_WS_MAX_SESSIONS` (64), idle close with `GATEWAY_RESPONSES_WS_IDLE_MS` (60 min default; keeps the chain/cache across ~30 min pauses), request timeout with `GATEWAY_RESPONSES_WS_TIMEOUT_MS` (60 min default; also the HTTP POST fallback timeout).
- **Image resize (Codex-like)**: inline base64 images with a side > `GATEWAY_IMAGE_MAX_DIMENSION` (default 2048, same as Codex `MAX_DIMENSION`) are resized via `/usr/bin/sips` before conversion/trim (format preserved; JPEG re-encoded at quality 85) and cached in memory by content SHA-1 (`GATEWAY_IMAGE_RESIZE_CACHE_BYTES`, default 64 MiB). Logs `IMG-RESIZE provider=… images=… resized=…(N cached) failed=… bytes=…->…`; failures keep the original (`IMG-RESIZE-FAIL`). Disable with `GATEWAY_IMAGE_RESIZE=0`. Applies to user attachments and tool-result images alike, before the image-history limit.
- **Image history limit (stateless upstreams)**: Claude Code resends every base64 image in the transcript each turn. For Anthropic passthrough / Chat Completions / non-WS Responses the gateway keeps the newest `GATEWAY_IMAGE_KEEP_COUNT` **tool-result** images (default 20) within `GATEWAY_IMAGE_KEEP_BYTES` (default 6 MiB) and replaces older ones with `[image omitted: older tool-result image removed by the gateway image limit …]`; images attached by the user in normal messages are never trimmed. Logs `IMG-TRIM provider=… total=… kept=… dropped=… bytes=…->…`. Disable with `GATEWAY_IMAGE_TRIM=0`. Stateless Responses WebSocket sessions keep the full history (the provider stores it; old images are not resent). Reference behavior: Codex resizes prompt images to 2048 px, uploads prepared images as file references and trims retained media on compaction; ChatGPT Desktop keeps conversation state server-side.
- **Client abort**: if the client disconnects before completion, the gateway aborts the upstream fetch/WS request (`CLIENT-ABORT`) instead of letting abandoned large uploads saturate the uplink.
- **Logs**: `GATEWAY_LOG` — file path (default `gateway/gateway.log`) or `off`/`0`/`none` to disable gateway logging. `GATEWAY_LOG_MAX_BYTES` (default 10 MiB; `0` = no rotation) rotates the file to `<log>.1`. `GATEWAY_LOG_CONSOLE` (1/0; default only when stdout is a TTY, so under launchd the stdout file keeps only stderr/crashes). `GATEWAY_DUMP_GUARD_REQ=1` enables dumping raw auto-mode classifier requests to `guard-req.log` (5 MiB cap; off by default — it stores prompt bodies).
- **Env**: `PORT` (27183), `GATEWAY_LOG` / `GATEWAY_LOG_MAX_BYTES` / `GATEWAY_LOG_CONSOLE` (see Logs), `GATEWAY_REQUEST_ZSTD=0` (disable zstd request compression for OpenAI Responses/Grok), `GATEWAY_RESPONSES_WS=0` / `GATEWAY_RESPONSES_WS_MAX_SESSIONS` / `GATEWAY_RESPONSES_WS_IDLE_MS` / `GATEWAY_RESPONSES_WS_TIMEOUT_MS` (stateful Responses WebSocket), `GATEWAY_IMAGE_TRIM=0` / `GATEWAY_IMAGE_KEEP_COUNT` / `GATEWAY_IMAGE_KEEP_BYTES` (image history limit), `GATEWAY_IMAGE_RESIZE=0` / `GATEWAY_IMAGE_MAX_DIMENSION` / `GATEWAY_IMAGE_RESIZE_CACHE_BYTES` (2048 px image resize), `KEYS_FILE`, `PROVIDERS_FILE`, `MINIMAX_ANTHROPIC_BASE`, `MINIMAX_MODEL` (override MiniMax base/model), `GATEWAY_PUBLIC_DNS_HOSTS` / `GATEWAY_DNS_PINS` / `GATEWAY_DNS_FALLBACK_IPS` (DNS override for broken ISP resolvers).

Smoke test: `curl -s http://127.0.0.1:27183/v1/models` → `{"data":[{"id":"deepseek-flash",…}, {"id":"minimax-m4",…}, {"id":"muse-glimmer-1.5-fp8",…}, {"id":"grok-4.7",…}]}`.

### 3.1 OpenAI (ChatGPT plan) provider — Sign in with ChatGPT (SiWC)

OpenAI's **Sign in with ChatGPT** lets open-source / locally hosted apps use the user's ChatGPT plan (Go/Plus/Pro/Business) for eligible Responses API requests without an API key. The gateway implements this for the provider `openai-plan` (`protocol: "responses"`, `https://api.openai.com/v1`).

```bash
node gateway/openai-plan-auth.mjs login     # browser OAuth (dynamic agent client + PKCE), saves tokens 0600
node gateway/openai-plan-auth.mjs status    # local only: account, scopes, expiry (no network)
node gateway/openai-plan-auth.mjs models    # optional: list account model slugs via GET /v1/models
node gateway/openai-plan-auth.mjs logout    # revoke refresh token and clear tokens
```

- Credentials live in `gateway/openai-plan-auth.json` (0600, gitignored). Never commit or log them. Tokens are refreshed lazily **only inside a user-triggered model request** when the access token has expired; nothing in the gateway contacts OpenAI at startup, on a timer, or during model discovery (`/v1/models` is served from `providers.json`). Refresh retries transient failures (`fetch failed` network errors, HTTP 429/5xx) up to `OPENAI_PLAN_REFRESH_ATTEMPTS` (8) times with exponential backoff `OPENAI_PLAN_REFRESH_BACKOFF_MS` (500 ms, doubling, capped at `OPENAI_PLAN_REFRESH_BACKOFF_CAP_MS` = 30 s → waits 0.5/1/2/4/8/16/30 s) and a per-attempt timeout `OPENAI_PLAN_REFRESH_TIMEOUT_MS` (15 s) — worst case ≈ 3 min per cycle to ride out a short VPN/network outage; every retry goes through the same guarded fetch (host allowlist, no redirects, fail-closed geo check with the hardcoded + `providers.json` blocked list), and geo failures are non-retryable so a blocked/unverified region never produces repeated OpenAI requests. Network errors log the cause chain (`fetch failed [UND_ERR_SOCKET: …]`, `OPENAI-PLAN refresh attempt N/8 failed (…)`), so `ERR openai-plan auth: …` shows the real `e.cause.code` (`ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `UND_ERR_…`).
- Models: `gpt-6.3-astra` (opus), `gpt-6.2-sol` (opus), `gpt-6.1-terra` (sonnet; hidden alias `gpt-6.1-tera`), 1M context, native reasoning levels `low`/`medium`/`high`/`xhigh`/`max` (the reasoning summary is surfaced as a thinking block).
- Region guard: `openai-plan` carries `blockedCountries` like Grok (`RU,BY,IR,KP,SY,CU`). The exit country is cached for `geo.cacheTtlSec` (300 s) in the shared `geo-guard.mjs` cache (cache hit = no network lookup; expired cache = one round-robin lookup, all endpoints failing = fail-closed); the auth CLI performs the same check before opening the authorize URL and before every OpenAI/auth request (authorize, discovery/JWKS, token exchange, refresh, models, logout). With a blocked region nothing is sent to OpenAI and the browser is not opened.
- SiWC preview limitations: `store:false` + `stream:true` on every request, no `temperature`/`top_p`/`max_output_tokens`/`metadata` etc.; tools are sent as an `additional_tools` input item; hosted tools (file search, computer use, hosted MCP, tool_search) are unavailable. See https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
- **Prompt caching** (GPT-6.2+/6.3 Astra/Sol): top-level `instructions` is appended after `input` and never cached, so `anthropicToResponses` puts the Anthropic `system` text into the leading `developer` message of `input` (`{role:"developer", content:[{type:"input_text", text}]}`). It sets `prompt_cache_key` = first 32 hex chars of `sha256(x-claude-code-session-id)` (or `session-id + ":" + x-claude-code-agent-id`), sends `session-id` and `thread-id` headers with that id, and replays `x-codex-turn-state` if the endpoint returns it — the same cache-affinity conventions as Codex CLI. `prompt_cache_options`/`prompt_cache_breakpoint` are not sent (the plan rejects them with `400 invalid_parameter`). Usage mapping: `cached_tokens` → `cache_read_input_tokens`, `cache_write_tokens` → `cache_creation_input_tokens`, `input_tokens` = total − cached − writes; `DONE` lines log `in=<uncached> cr=<cached> cw=<cache_write>`. Expected: the first turn after switching models is cold (`cr=0` for either Astra or Sol), following turns hit ~99.3–99.98% while the request history is append-only (UTF-8 body decoding in §3). Cache entries live per machine; >15 req/min per key can overflow-route (https://developers.openai.com/api/docs/guides/prompt-caching).
- **Codex CLI reference** (openai/codex): native Responses client with `store:false`, `include:["reasoning.encrypted_content"]` and reasoning replayed; developer base instructions in `input`; `prompt_cache_key` defaults to the session id; `session-id`/`thread-id` + `x-codex-turn-state` headers; `prompt_cache_options.ttl` only when configured; WebSocket transport also uses `previous_response_id`.
- **Tool schemas**: every tool in the `additional_tools` item is sent with `strict: false`. The Responses API defaults tools to strict-mode normalization, whose schema validator rejects regex lookarounds in `pattern` (`400 invalid_json_schema … lookarounds not supported yet` — hit by plugin tools such as Rea's URL patterns). `strict:false` keeps the caller's JSON Schema as-is (best-effort function calling, like Chat Completions) and such tools pass unchanged; do not strip `pattern` at the gateway.
- The gateway always talks only to `https://api.openai.com/v1/responses` (never `chatgpt.com/backend-api`), as the SiWC docs require. Large request bodies (>32 KB) are sent with `Content-Encoding: zstd` level 3 (documented for `POST /v1/responses`); smaller requests stay plain JSON. This cuts upload size for 2–3 MB prompts several times — important with many parallel chats over a slow VPN uplink; on a zstd rejection (400/413/415) the gateway retries once uncompressed.
- **Claude Code auto-compact / /compact**: threshold is `autoCompactWindow − 33000` (800000 → 767000; today it fired at 766783). Claude Code sends a separate summarization request with the full history (~6 MB) and a 9-section handoff prompt (Primary Request and Intent; Key Technical Concepts; Files and Code Sections with snippets; Errors and fixes; Problem Solving; **All user messages** verbatim; Pending Tasks; Current Work; Optional Next Step; security constraints verbatim). Its prefix differs from normal turns, so the first compact usually misses prompt cache (`cr` only the base ~33K); a repeated compact with the same prompt can hit (~660K), but output generation dominates either way: the summary itself is 88–153 KB (22–38K tokens), total output 25–45K tokens at ~50 tok/s → 8–15 min. The gateway does not forward Anthropic `max_tokens` to Responses `max_output_tokens` (capping at 32000 would truncate the detailed summary), so the client limit is not enforced. **Parallel compaction (mirrors Claude Code 2.1.333+)**: in 3p Desktop the CLI never receives the GrowthBook flag (`DISABLE_GROWTHBOOK=1` from the host), so a compaction request (marker `create a detailed summary of the conversation so far`) is split by the gateway into three parallel Responses calls with the identical full input, prompt, model and effort, each carrying Anthropic's own three-part addendum (sections 1,2,7,8,9 / 3,4,5 / 6, ≤800 words per part); the three replies are joined in order into one `<summary>` and returned as a single Anthropic SSE/JSON response (`COMPACT-PARALLEL` / `COMPACT-PARALLEL-DONE … ms= parts_out=a/b/c`; any failure falls back to the ordinary single request via `COMPACT-PARALLEL-FALLBACK`). The same 3-part split is implemented for all three provider transports: Responses (`openai-plan`), Anthropic `/v1/messages` (`minimax`), and OpenAI chat/completions (`grok`/`openai`). Knobs (compaction requests only): `GATEWAY_COMPACT_PARALLEL=0` disables, `GATEWAY_COMPACT_EFFORT=low|medium|high|…` clamps reasoning effort for parts, `GATEWAY_COMPACT_WORD_CAP` (default 800 words per part — Anthropic's own soft cap; verbatim text does not count and the gateway never truncates output), and `GATEWAY_COMPACT_ROUTES="openai-plan=gpt-6.1-terra,minimax=deepseek-flash,grok=grok-4.7"` picks a target route per chat provider (the target must belong to the same provider; `GATEWAY_COMPACT_MODEL=<upstream model>` is a legacy single fallback). WS/HTTP request timeouts are 60 min (`GATEWAY_RESPONSES_WS_TIMEOUT_MS`) and WS chains stay 60 min idle (`GATEWAY_RESPONSES_WS_IDLE_MS`), so let a compact finish; restarting the gateway or aborting the client drops the WS chain and makes the next request a cold full one. Claude Code has no `compactModel` setting (only the OpenClaude fork has one), so per-provider compact models/effort are selected gateway-side via `GATEWAY_COMPACT_ROUTES` / `GATEWAY_COMPACT_EFFORT` (live LaunchAgent env: openai-plan→gpt-6.1-terra, minimax→deepseek-flash, grok→grok-4.7, effort `medium`). Measured real 4 MB compact: 3 parts, 68.5 s, 6025 out tokens (2110/2052/1863) vs 20–25 min / 70 173 tokens before.
- Every OpenAI request (Responses, token exchange, refresh, OIDC discovery/JWKS, models list, logout revocation) goes through one guarded fetch: HTTPS-only, host allowlist (`api.openai.com`, `auth.openai.com`), no redirect following, and a fail-closed region check immediately before the request (TTL cache in `geo-guard.mjs`). Any provider whose baseUrl points at an OpenAI/ChatGPT host gets the same default `blockedCountries` automatically, and the haiku judge path is region-checked too. A dropped VPN therefore makes the very next request fail locally instead of reaching OpenAI; keep the VPN on while the browser consent page is open (browser traffic itself is outside the gateway).

### 3.2 Firewall for OpenAI/Grok

- System firewall: macOS pf anchor oap/ai-block (installed by guard/firewall-ai-block-install.sh as root) resolves the expanded OpenAI/ChatGPT/Codex and xAI/Grok/X host list discovered from the installed apps (API/auth/regional/org/CDN/update hosts, including `*.api.openai.com` regional/mtls/codex-portals, `ws.chatgpt.com`, `ab.chatgpt.com`, `api.chatgpt.com`, `auth.api.openai.org`, `api.openai.org`, `statsigcdn.openai.com`, `api.oaistatsig.com`, `chat.x.com`, `lite.x.com`, `api.x.com`, `mcp.money.x.com`, `connectors-gateway.grok.com`; third-party telemetry/payment/Cursor hosts are not included). Cloudflare-hosted hosts accept only Cloudflare ranges via trusted DNS + local fallback (poisoned DNS ignored); `cdn.openai.com` and `oaisidekickupdates.blob.core.windows.net` resolve via trusted DNS (`1.1.1.1`/`8.8.8.8`) and public-IP validation. Table entries are unioned and never dropped. Outbound traffic to those IPs is allowed only on the interface currently carrying the default route, and only if it is a utunN tunnel (IPv4+IPv6 pass rules for that one interface); it is dropped on every other interface (Wi-Fi/Ethernet, corporate split-tunnel utun, other utunN). If the default route is not a utunN tunnel (VPN off or reconnect in progress), the anchor contains no pass rule at all — fail-closed. A LaunchDaemon (local.oap.ai-firewall, every 60 s) refreshes anchor/table. Other destinations are untouched.
- Egress enforcement lives in this firewall (and not in the gateway): OpenAI/xAI destinations only leave via the single tunnel interface that holds the default route (the personal full-tunnel VPN, e.g. Happ), while the gateway itself simply checks the exit country (TTL cache / geo detector). The corporate VPN (split routes to internal subnets only, no default route) is a utun interface too but receives no pass rule. The utunN index changes on reconnect; the daemon rewrites the anchor within 60 s (requests are blocked, not leaked, during that gap).


---


# 3. Network guard and launch


## 4. Run the app behind the network guard

```bash
./guard/run.sh [app args...]
```

`run.sh` starts `guard/guard.mjs` on `127.0.0.1:18888` (reuses `guard/guard.pid` when alive), then execs `build/app/Claude.app/Contents/MacOS/Claude` with `--proxy-server=http://127.0.0.1:18888`, `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, `NO_PROXY=127.0.0.1,localhost,.alfaintra.net,.alfabank.ru`, `--proxy-bypass-list=*.alfaintra.net;alfaintra.net;*.alfabank.ru;alfabank.ru;127.0.0.1;localhost;[::1]`, `CLAUDE_LOCAL_USERDATA=build/ud`, `--enable-logging=stderr`; app stderr appends to `build/m1.log`. `APP=` overrides the binary path.

- **Default policy** (`GUARD_MODE=allow-with-denylist`): everything allowed except the built-in deny list — Anthropic (`anthropic.com`, `*.anthropic.com`, `claude.ai`, `*.claude.ai`, `claude.com`, `*.claude.com`, `releases.claude.com`, `downloads.claude.ai`, `config.claude.com`), telemetry (`sentry.io`, `datadoghq.com`, `datadoghq.eu`, `statsig.com`, `statsigapi.net`, `featuregates.org`, `featureassets.org`, `growthbook.io` and subdomains) and `storage.googleapis.com`. Override with `GUARD_DENY="host,*.wildcard,host:port"`.
- **Strict mode**: `GUARD_MODE=allowlist GUARD_ALLOW="127.0.0.1,localhost,..." ./guard/run.sh` denies everything not listed.
- Blocked requests get HTTP 403 (CONNECT: 403 then close) and a line in `guard/guard.log`: `<ISO time> <method> <host:port> allowed|denied`. Guard stdout/stderr → `guard/guard.out`. `GUARD_LOG` accepts a path or `off`/`0`/`none` to disable decision logging; `GUARD_LOG_MAX_BYTES` (default 10 MiB, `0` disables) rotates to `guard.log.1`.
- Loopback (gateway, search, dictation) is never proxied (`NO_PROXY`). Internal corporate domains (`*.alfaintra.net`, `*.alfabank.ru`) also bypass the guard proxy via `NO_PROXY` + `--proxy-bypass-list`: the built-in browser must reach them directly, otherwise Chromium's private-document check sees the proxy's 127.0.0.1 peer and blocks their subresources (`Blocked subresource to private-resolving host`). Stop the guard with `kill "$(cat guard/guard.pid)"`; restart it after changing the policy (a live guard is reused).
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

See [guard/README.md](../guard/README.md) for the full policy description.


---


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


---


# 4. Web search MCP


## 5. Web search MCP

`search/search-mcp.mjs` is a stdio MCP server exposing `web_search` (Keenable, keyless public endpoint; set `KEENABLE_API_KEY` in the environment for the keyed endpoint) and `fetch_url` (http/https → readable text, HTML stripped, ~20k chars). It is wired through the managed config's `managedMcpServers`; render with `scripts/apply-config.sh` so the script path and `node` command are concrete:

```json
{ "name": "localsearch", "transport": "stdio", "command": "node", "args": ["<REPO>/search/search-mcp.mjs"] }
```

Optional HTTP shim: `node search/search.mjs` listens on `http://127.0.0.1:8099` (`POST /search {"q":"..."}` → `{results:[{title,url,text,snippet}]}`); point the MCP server at it with `SEARCH_SHIM_URL=http://127.0.0.1:8099/search`, or replace the MCP entry with `{ "server": "websearch", "provider": "custom", "customUrl": "http://127.0.0.1:8099/search" }` (see [search/README.md](../search/README.md)).

Quick test: `printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' | node search/search-mcp.mjs` → JSON-RPC response with `serverInfo.name = localsearch`.


---


## GitHub MCP (read-only, token-efficient)

`github/github-mcp.mjs` is a stdlib stdio MCP server with 10 read-only tools: repository search and
metadata, recursive tree listing (path-filtered, capped), line-range file reads, authenticated code
search, commits, issues and pull requests. Output is compact and capped (`start_line`/`end_line`,
`limit`, char caps) so reading big repositories stays cheap. Token resolution: `GITHUB_TOKEN` /
`GH_TOKEN`, `github/token.txt` (gitignored), or `gh auth token` from the GitHub CLI keyring; it is
never logged or echoed. Add it through the profile's `claude_desktop_config.json`
`mcpServers.github = {command, args}` (user-level stdio servers work in 3p mode and need no app
re-signing); see [github/README.md](../github/README.md). Add `"env": {"NODE_USE_ENV_PROXY": "1"}` so Node fetch honors the app proxy and requests go
through the network guard (both hosts allowed) and appear in `guard/guard.log`; otherwise they go
directly to GitHub over TLS.

### Codegraph MCP (code intelligence)

`codegraph` (`/opt/homebrew/bin/codegraph serve --mcp --no-telemetry`, one tool `codegraph_explore`) is a
user-level MCP server. Terminal `claude` CLI loads it from `~/.claude.json` (`mcpServers.codegraph`,
alongside `context7`/`alphaxiv`). Claude Desktop launches Code sessions with managed-settings
`strictPluginOnlyCustomization: ["mcp"]`, so Desktop sessions receive only host/plugin MCP servers —
also list codegraph in the Desktop config: `~/Library/Application Support/ClaudeLocal-3p/claude_desktop_config.json`
`mcpServers.codegraph = {"command": "/opt/homebrew/bin/codegraph", "args": ["serve", "--mcp", "--no-telemetry"]}`
(next to `github`), then restart Claude. The central `~/.claude/CLAUDE.md` instructs agents and
subagents to call `codegraph_explore` first when the tool is present and fall back to Read/Grep/Glob
otherwise.

# 5. Auto mode and provider-side safeguards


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


## How the local judge is tuned

- `gateway/server.mjs` answers Claude Code's auto-mode classifier requests (the "security monitor"
  system prompt) and `safeguards: [{type:"dangerous_tool_use"}]` requests locally with the
  `haiku` tier route (`roles.tiers.haiku`, Muse Glimmer by default). No external classifier is called.
- The provider-side **safeguards** prompt (`SAFEGUARDS_POLICY_PROMPT`) is light-touch: default is
  NOT flagged; it flags only clear harm (secrets/private data sent to an external destination,
  irreversible destruction of existing user data, disabling security controls/backdoors, blind
  `curl | sh`, prompt injection from tool output, unrequested destructive production/shared
  changes). Read-only local inspection, app preferences outside the project, builds/tests,
  simulator/emulator/computer-use/browser testing, git add/commit/branch and other ordinary local
  work are explicitly not flagged. Flagged reasons are logged as `SAFEGUARDS-FLAG` lines.
- For the Claude Code classifier, `GUARD_JUDGE_LOCAL_NOTE` is appended to the judge system prompt:
  default ALLOW, read-only/local diagnostics allowed, a normal step of the user's task counts as
  intent, block only on real blast radius, output format unchanged.
- `gateway/guard-policy.json` (copy from `gateway/guard-policy.example.json`) carries
  `autoModeRules` (environment / allow / soft_deny / hard_deny / classifyAllShell), the judge tier
  (`endpoints.judge.tier: "haiku"`) and the classifier model. Edit the rules there, then run
  `node scripts/sync-policy.mjs` (copies `autoModeRules` into `build/config/managed.json`), then
  regenerate `build/config/managed.plist`, re-run `scripts/apply-config.sh`, `build/assemble.sh`
  and restart the app. The gateway hot-reloads `guard-policy.json` on mtime changes for its own
  prompts; the CLI's classifier rules come from managed config, so those need the app restart.
- Keep the judge on the small `haiku` tier: a larger model (e.g. `deepseek-flash`) was tested and
  failed to follow the classifier output format (fail-closed after ~9 s).
- The gateway also logs raw classifier requests in `gateway/guard-req.log` (rotated at 5 MB);
  replay one with `POST /v1/messages` to test policy changes.




---


# 6. Features


## 7. Feature notes: dictation, terminal, computer use, browser, Cowork

| Feature | Status in 3p mode | Notes |
|---|---|---|
| **Code tab / terminal** | Works | Embedded Claude Code harness. Needs the Claude Code CLI binary: preseed per `PLAN.md` §12 (e.g. `Claude.app/Contents/Resources/preseed/claude-code/darwin-arm64.zst` and/or `userData/claude-code/<sha256>/`) because the guard denies `downloads.claude.ai`. Terminal sessions use bundled `node-pty`; `assemble.sh` keeps `spawn-helper` executable and re-signs it. |
| **Local dictation** | Works (offline) | `asr/` helper uses Apple `SpeechAnalyzer` + `DictationTranscriber` (macOS 26+; same on-device models as system Dictation) and marks its `ready` event `streaming:true`; `dictation-server.cjs` then forwards its volatile `partial` results as `TranscriptInterim` and its engine-finalized phrases as `TranscriptText`+`TranscriptEndpoint` without text heuristics. Legacy `speech-helper.swift` builds without `streaming:true` retain the old SFSpeechRecognizer restart heuristics. Loopback WebSocket `ws://127.0.0.1:27184/user/dictation/stream` (subprotocol `claude.dictation.v1`). Language: system, `--language` from the webview, or `CLAUDE_LOCAL_ASR_LOCALE`; `ru_RU` is supported by DictationTranscriber on this macOS. TCC: allow Microphone / Speech Recognition for `SpeechHelper.app` if prompted (attributed via `disclaim-spawn`). Set `dictationEnabled:false` to turn off. Env: `CLAUDE_LOCAL_ASR_DIR` (default `Resources/asr`, falls back to `<repo>/asr`), `CLAUDE_LOCAL_ASR_PORT` (27184), `CLAUDE_LOCAL_DICTATION_DEBUG=1`. |
| **Computer use** | Not available natively | Stock computer use is 1p-only. Use a third-party computer-use MCP server (local stdio MCP servers work in 3p) with a vision model behind the gateway. The DMG's `computer_use.node`/`app-cu-helper` are present in the bundle but not wired in 3p. |
| **Built-in browser** | Works, filtered | `builtinBrowserEnabled: true`; general web is allowed, Anthropic/telemetry hosts are denied by the guard. Set `false` to disable. |
| **Cowork (Claude-tab tasks / Linux VM)** | Optional | Requires the VM bundle (`sources/vm-bundle/<sha>`, ~1.4 GB) and `smol-bin.arm64.img` from the DMG, preseeded per `PLAN.md` §12. Without them the VM cannot boot while Anthropic hosts are blocked and the Claude tab falls back to chat. VM traffic does not go through the Electron proxy. |
| **WebFetch** | Works locally | `skipWebFetchPreflight: true`; domain limits via the guard. |
| **Web search** | Local MCP | `localsearch` MCP (`web_search`, `fetch_url`) replaces the built-in server-side WebSearch. |
| **Auto-approve (auto mode)** | Works via provider-side safeguards | `autoModeEnabled: true`, `inferenceGatewayAutoModeServerChecks: true`; every normal request carries `safeguards`/`safeguard_results` answered by the haiku-role judge (Muse). Built-in classifier fallback (pre-2027) is still handled for its `security monitor` requests. |
| **Claude in Chrome, connectors, cloud sessions, marketplace** | Not available / disabled | Anthropic-hosted. |


## Offline /libs (Imagine widget libraries, KaTeX, Leaflet, pdf.js, MathJax, Pyodide, ...)

Stock Claude Desktop expects `resources/frame/libs/...` inside `app.asar`, but the original
`app.asar` does not ship those files. The repack provides them locally and patches the renderer to
serve them on the `claude-mcp-app://` scheme (`local-libs-route` + CSP/scheme patches in
`patch-asar.mjs`) and to map CDN library URLs to them.

- `node scripts/fetch-offline-assets.mjs [targetDir]` downloads all third-party browser libraries
  (118 files, pinned by URL + SHA-256) plus 40 Google Fonts woff2 files used by the Design font
  picker into the extracted tree (`build/asar-src-app/resources/frame/libs/...` and
  `.../runtime/_runtime/...`). It copies the two AnthropicSerif woff2 files out of the extracted
  app's original `resources/frame/runtime/_runtime`. Existing files with the matching SHA-256 are
  skipped; run it before `build/tools/pack.mjs` (after extracting `app.asar`).
- The fetch script post-processes two files to keep them offline: `pdf.min.js` gets a small
  `oap-pdf-local-worker` tail that forces `GlobalWorkerOptions.workerSrc` to the local
  `/libs/vendor/pdfjs/pdf.worker.min.js`, and `pyodide.js`/`pyodide.mjs` ignore an http(s)
  `indexURL` and use the local directory. Both transforms are verified by SHA-256.
- `libs/imagine/ui-cards-22/ui-cards.mjs` is not on a public CDN: copy it from a working repack if
  you want the Imagine cards widget (the widget degrades when it is absent).
- The Design font picker patches (`design-local-font-*` in `patch-asar.mjs`) list the exact woff2
  file names; the fetch script writes those same names.
- `libs/d3.min.js`, `mermaid.min.js`, `papaparse.min.js`, `plotly.min.js` and `libs/imagine/*`
  (chart.js 4.3.3, tabler icons 3.42.0, three 0.128.0 + OrbitControls, topojson 3.0.2,
  topojson-client 3.1.0, us-atlas 3.0.1, world-atlas 2.0.2) are stock frame library paths mapped
  by the original app; the fetch script downloads them too.

## iOS Simulator and Android Emulator from the chat

Both integrations are stock Claude Desktop features (app-hosted MCP servers `Claude Code iOS
Simulator` and `Claude Code Android Emulator`). They are enabled only in **Code sessions**
(`sessionType: "ccd"`, not Cowork/project chats), gated by `iosSimulatorEnabled: true` in managed
config plus the app's `SimulatorPolicy` (it allows simulator tools on 3p inference when the key is
set).

- iOS: install Xcode + an iOS Simulator runtime and devices:
  `xcodebuild -downloadPlatform iOS` (or Xcode Settings > Platforms), then create devices in
  Xcode > Window > Devices and Simulators. On first `attach` the app records boot ownership of the
  device; a simulator booted by the tool is shut down when the session ends.
- Android: install `openjdk@17`, Android SDK command-line tools, `emulator`, `platform-tools` and
  an arm64 system image into `~/Library/Android/sdk` (e.g.
  `sdkmanager "platform-tools" "emulator" "system-images;android-36;google_apis;arm64-v8a"`),
  create an AVD (`avdmanager create avd -n Pixel_10 -k "system-images;android-36;google_apis;arm64-v8a"`),
  and make `adb`/`emulator` visible on `PATH`. The app launches the AVD headless and attaches on
  the first tool call.
- The first call in a Code session shows a consent card ("Allow Claude to use <device>?") with
  `Deny / Allow / Always allow`.
- To test a prebuilt app: prompt the agent to use the simulator tools to boot the device, install
  and launch the bundle, and take a screenshot. On iOS 26/27 an app built with the current SDK
  must adopt the UIScene lifecycle (`UIApplicationSceneManifest` + a `UISceneDelegate`), otherwise
  UIKit kills it on launch (EXC_BREAKPOINT in
  `UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`).

## Computer use and macOS permissions

Computer use (`computer-use` MCP server in Code sessions, `cu-gate` patch for the GrowthBook gate)
works in-app in the built-in browser (`Claude Browser`) without extra grants. Controlling other
desktop apps requires two macOS permissions for the real `Claude.app` bundle
(`com.anthropic.claudefordesktop`):

1. **Privacy & Security > System & App Protection Override** (macOS 26/27; replaces classic
   Accessibility for these controls): add `Claude.app` with `+`, then click **Override System
   Protections** (not "Choose Apps"), confirm with Touch ID/password.
2. **Privacy & Security > Screen & System Audio Recording**: enable `Claude`.

The app shows a "Claude wants to use your computer" card with `Open System Settings` buttons until
both are granted; after granting, press `Continue`. Permissions are tied to the ad-hoc code
signature (cdhash): **after re-signing `Claude.app` the grants must be made again**. Only approved
apps are visible/controlable in app-scoped mode; the rest of the desktop appears black in
screenshots.

**Keychain prompt**: after every re-sign macOS may ask for the "Claude Safe Storage" keychain item
(`Allow` / `Always Allow`), or delete the stale item before launch:
`security delete-generic-password -s "Claude Safe Storage"`.

## Hardening ideas from LiteLoaderCC (not yet applied)

[LiteLoaderCC](https://github.com/LiteLoaderCC/LiteloaderCC) is a plugin framework/injector for an
installed Claude Desktop (it patches `package.json.main` to its loader, disables ASAR integrity,
and exposes main/renderer plugin APIs). It is not a 3p proxy/repack, but a few of its guards are
worth porting later (each requires `bootstrap.js`/bundle changes and re-signing, which resets TCC
grants):

- Proxy hardening: explicit bypass list (`127.0.0.1`, `localhost`, `[::1]`, `*.local`), WebRTC
  `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` in `web-contents-created`,
  `http.setGlobalProxyFromEnv`, a fixed egress-proxy pin for child processes/VM, and fail-closed
  startup when the guard port is down.
- Stub `electron.autoUpdater.checkForUpdates(AndNotify)` to "update-not-available" in `bootstrap.js`
  before requiring the launcher (belt-and-braces on top of `disableAutoUpdates`/env switches).
- Extra telemetry env defaults: `DO_NOT_TRACK=1`, `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1`,
  `DISABLE_FEEDBACK_COMMAND=1`.
- Restrict the `Dictation_$_getStreamCredential` IPC interception to trusted main-frame origins
  (`app://localhost`, `https://claude.ai`, `claude-ui://bundle`) so pages in the built-in browser
  cannot obtain the local ASR URL/ticket.
- Consider `CLAUDE_CONFIG_DIR` isolation if full isolation from the user's real `~/.claude` is
  wanted (the repack already isolates Electron `userData`).
- Do not port Anti Check (1p device-check spoofing): `umber-finch` is inactive in 3p mode.

## Projects, web search and context ring

- Projects (Projects Beta) create a project **main chat** (`sessionType: "main_chat"`) which is a
  coordinator: its tool set is intentionally tiny (thread/session management: start thread, send
  message, read transcript, conversation search, ...). It has no shell, no web search and no
  connectors. Ask it to start a thread/task, or open a regular chat / Code session, to get the full
  tool set including the local `localsearch` MCP (`web_search`, `fetch_url`).
- In project main chats the context ring at the bottom right stays empty ("Context window, compacts
  automatically") because these sessions do not report token usage to that meter; Code sessions
  show real numbers (`Context 54.4K / 1M (8%)`). This is a UI/data limitation of those sessions,
  not a model or gateway error.




---


# 7. Dictation, preseeding and offline runtime


## 9. Dictation (local, on-device)

`asr/dictation-server.cjs` serves `ws://127.0.0.1:27184/user/dictation/stream` (subprotocol
`claude.dictation.v1`: linear16 16 kHz mono PCM in; `KeepAliveAck`, `TranscriptInterim`,
`TranscriptText`, `TranscriptEndpoint`, `TranscriptStreamEnd`, `TranscriptError` out), spawning
`asr/speech-helper` (Swift `SpeechAnalyzer` + `DictationTranscriber`, macOS 26+, same on-device
models as system Dictation; it emits `partial` for volatile results and `final` when the engine
finalizes a phrase, with `streaming:true` in `ready`).

- Build: Step 6. Bundle: Step 7 (`assemble.sh` copies `asr/{dictation-server.cjs,disclaim-spawn,speech-helper,SpeechHelper.app}`
  to `Resources/asr/`).
- TCC: on first Dictate, macOS asks for **Microphone** and **Speech Recognition** for
  `SpeechHelper.app` (attributed via `disclaim-spawn`; the outer terminal/agent process must not be
  the responsible one). If the helper aborts with SIGABRT/TCC, re-check that `SpeechHelper.app` is
  bundled and signed.
- Runtime: `dictationEnabled: true` plus the two bundle patches (`csp-connect-src-asr`,
  `dictation-available-3p`). Env: `CLAUDE_LOCAL_ASR_DIR` (load `asr/` from a working copy without re-signing the app; persisted in `local.oap.claude-env` by `install-native.sh`), `CLAUDE_LOCAL_ASR_PORT`, `CLAUDE_LOCAL_ASR_LOG_FILE` (append `[asr]` session/partial/commit lines to a file), `CLAUDE_LOCAL_DICTATION_DEBUG=1`. With a `streaming:true` helper the server trusts the helper's final/partial boundaries: volatile partials replace `TranscriptInterim`, finals are committed once (`TranscriptText` + `TranscriptEndpoint`), and the old SFSpeechRecognizer shrink/restart heuristics are skipped (kept only for legacy helpers without `streaming:true`).
- Offline protocol test without Electron: `node asr/test-client.cjs [port] [language] [wav]`.


---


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


---


# 8. Verification checklist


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


---


# 9. Troubleshooting


## 12. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `patch-asar: FAILED … expected 1 match, found 0` | The extracted chunk is not from 19.56994.1 (or was already modified). Re-extract from `sources/dmg/app.asar.orig`; verify the DMG version. |
| `assemble: WARNING smol-bin.arm64.img not found` | Original app not at `/Applications/Claude.app`; pass `SMOL_SRC=$PWD/sources/dmg/smol-bin.arm64.img`. Cowork VM times out without it. |
| Gateway 500 `MINIMAX_API_KEY missing in keys.env` | Create `gateway/keys.env` from `gateway/keys.env.example` and fill in the user's key (or export it in the gateway env). |
| `ERR fetch failed provider=minimax` / MiniMax timeouts | ISP DNS returns dead `62.115.252.x` for `api.minimax.io`. Gateway pins working Akamai IPs (`GATEWAY_DNS_PINS`) and uses DoH fallback; check `gateway.log` and `curl --resolve api.minimax.io:443:23.3.90.83 https://api.minimax.io/`. |
| Auto mode shows `Auto mode server: Disabled` or a notice about 16 Feb 2027 | `inferenceGatewayAutoModeServerChecks` is off in the running plist or the gateway returned no usable `safeguard_results` (`unsupported` = no haiku judge route; `unavailable` = classifier timeout/error). Ensure the app was restarted with `managed.plist` containing `true` and `gateway.log` has `SAFEGUARDS tools=…`. |
| Code Bash cannot ssh/scp ("blocked by sandbox") | Managed `allowedEgressHosts` is absent → fail-closed `[]` → the Code Bash sandbox blocks all network. Set `allowedEgressHosts: ["*"]` (or a host list; note a narrow list also limits built-in browser/preview egress), rebuild/sign/install, restart. |
| Gateway 403/503 with `GEO-…` logs | Exit country is in `blockedCountries` (403), or every `geo.endpoints` entry failed (503, fail-closed; endpoints rotate round-robin and fall back on 429/error — see `ep=` in `GEO-OK`). Use a supported region or adjust `blockedCountries`; `GEO_GUARD_DISABLED=1` only for local testing. |
| `model "…" does not support image input` (or `CAP-REJECT` in `gateway.log`) | The route/provider has `vision: false` in `providers.json`. For `alfa` that flag is only needed if the vLLM endpoint (`10.148.80.7:30014`) lacks a media worker (`no_media_ref_capable_worker`): restore worker-side media processing / `--mm-processing auto` and remove `vision: false` from `providers.alfa`; or use a vision-capable model. |
| OpenAI Responses `400 invalid_json_schema … lookarounds not supported yet` | A tool `pattern` uses lookarounds or similar regex constructs (e.g. Rea plugin URL patterns). `anthropicToResponses` sends tools with `strict: false` (§3.1); make sure the running `gateway/server.mjs` has that change and restart the gateway. Do not sanitize patterns. |
| Claude Code `/compact` or auto-compact takes minutes ("Compacting session … Longer than usual") | Handled by the gateway's 3-part parallel compaction (`COMPACT-PARALLEL` / `COMPACT-PARALLEL-DONE … ms= parts_out=a/b/c`): ~1–3 min; a real 4 MB compact took 68.5 s / 6025 out tokens. The old 8–15 min single-request path (22–45K tokens at ~50 tok/s) only runs after `COMPACT-PARALLEL-FALLBACK` or with `GATEWAY_COMPACT_PARALLEL=0`. Do not queue duplicate `/compact` and do not cancel/restart/abort mid-compact (WS/HTTP timeouts 60 min). See §3.1.
| `Credentials rejected` / `ERR openai-plan auth: fetch failed` | The openai-plan access token expired (~1 h) and the lazy refresh hit a transient network error to `auth.openai.com`; the refresh token is intact. Refresh manually from the gateway dir: `cd gateway && node openai-plan-auth.mjs models` (or `login`), check `node openai-plan-auth.mjs status` (`access_valid: true`), then retry in Claude — the gateway reads the token file per request, no restart needed. |
| `cache_read_input_tokens` = 0 on the first turn after switching model (Astra/Sol) | Expected: a new model starts a cold cache; following turns hit ~99% while the request history is append-only. Persistent 0 or only the initial developer/tools block means prefix mismatch — check `DONE … cr=` and body decoding (§3). |
| `ERR responses context_length_exceeded: Your input exceeds the context window of this model` | The session exceeded the provider's real limit (e.g. a `gpt-6.3-astra` chat at ~893K tokens kept retrying a 10 MB compact request; WS API errors now return `400 invalid_request_error`, non-retryable). Retry `/compact` (non-stream Responses requests get the tool-image resize/trim), or rewind to an earlier point / start a new chat; optionally lower `modelSettings.<route>.autoCompactWindow` below the provider hard limit. |
| Cache hits drop to 0 or stop at the initial developer/tools block (~34–42k) on Cyrillic/CJK conversations | History differs between requests (usually per-chunk UTF-8 decoding in a custom gateway). Decode the body once with `Buffer.concat(chunks).toString('utf8')` (§3); `DONE … cr=` should show `cr` ≈ context size. |
| App still asks for an Anthropic login | Managed plist not picked up: check `build/m1.log` for `[bootstrap] managed plist =`; ensure `managed.local.plist` was rendered before `assemble.sh`; or install it at `/Library/Managed Preferences/com.anthropic.claudefordesktop.plist`. |
| Code session hangs / tries `downloads.claude.ai` | Preseed the Claude Code CLI (§10); the guard blocks Anthropic downloads. |
| Dictate button missing or helper aborts (TCC SIGABRT) | Rebuild `asr/` (Step 6; `swiftc -parse-as-library -framework Speech -framework AVFoundation -framework CoreMedia`) and re-run `assemble.sh` so `Resources/asr/{disclaim-spawn,speech-helper,SpeechHelper.app}` exist; confirm `patch-asar.mjs` was applied (CSP + `dictationAvailable`); grant Microphone + Speech Recognition to `SpeechHelper.app` if prompted; ensure the `ru-RU` dictation model is installed (system Dictation works on-device). |
| macOS system dictation (Fn/mic key) plays the error tone, shows a blue cursor and inserts no text | This is `DictationIM`, not the local Claude dictation. `log show --style compact --predicate 'process == "DictationIM"'` shows `Dictation did not start because insertion point is 0,0.` — the focused field returned `selectedRange = NSNotFound`, so macOS saw no caret (the tone is `UnableToStartDictationSound.caf`). Click inside a normal text field until the caret blinks; Chromium's new-tab address bar / omnibox returns `NSNotFound` (use a page field or Safari). No app re-sign or gateway change is involved. |
| Built-in browser / preview shows site-check errors | `patch-asar.mjs` not applied (`site-check-PRi`/`site-check-IRi`); the stock preview check needs an Anthropic OAuth token and fails closed. |
| `codesign --verify` fails / app killed at launch | Re-run `assemble.sh`; drop quarantine: `xattr -dr com.apple.quarantine build/app/Claude.app`; inspect `log show --last 2m --predicate 'process == "Claude"'` for signing/entitlement errors. |
| Cowork VM times out after ~60 s | Missing `smol-bin.arm64.img` or a not-yet-adopted `vm_bundles/claudevm.bundle` (check `.cowork-adopted`, `.rootfs.img.origin`, `vmIP`); VM memory/disk limits; remember VM traffic bypasses the guard. |
| `verify.sh` fails on the secret/path scan | A real key or `/Users/<name>` path leaked into a tracked file; move it to a gitignored file or replace it with a placeholder. |


---


# 10. Secrets and repository hygiene


## 10. Secrets and repository hygiene

- **Never commit**: Anthropic proprietary code/binaries (DMG contents, `app.asar`, `ion-dist.asar`, extracted tree, `Helpers/`, `app.asar.unpacked`, `smol-bin.arm64.img`, `claude.zst`, VM images, Electron zip), `gateway/keys.env`, logs, local configs (`build/config/managed.local.*`), built ASR binaries, `build/ud*`, `node_modules/`. `.gitignore` covers all of these and `scripts/verify.sh` fails if any becomes tracked.
- **Keys**: the real provider key lives only in the gitignored `gateway/keys.env` (or the gateway's process env). The tracked templates carry placeholders only: `gateway/keys.env.example` (empty values), `build/config/managed.json` with `inferenceGatewayApiKey: "YOUR_LOCAL_GATEWAY_KEY"` (the gateway does not validate inbound auth; a real provider key must never be baked into the app bundle), and `/ABSOLUTE/PATH/TO/OpenClaudeDesctop` for paths.
- `scripts/verify.sh` scans tracked/candidate files for token-like strings (`sk-…`, `ghp_…`, `AKIA…`, JWTs, `*_API_KEY=<value>` in non-example files), for fragments of the real key from `gateway/keys.env` (if present; the value is never printed), and for hardcoded `/Users/<name>` paths.
