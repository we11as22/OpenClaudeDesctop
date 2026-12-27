# Claude Desktop Local — план сборки

## 0. Цель

Собрать свой macOS-клиент на базе Claude Desktop **19.56994.1** (arm64) из извлечённого кода и оригинального `Claude.dmg`:

- без аккаунта Anthropic, без обращений к `*.anthropic.com` / `claude.ai` и без передачи данных Anthropic;
- модели разных провайдеров (Grok Build, OpenAI, MiniMax и др.) через **свой Anthropic-совместимый шлюз**; в одном чате можно переключать модели;
- у каждой модели — свои варианты усилий (low/medium/high/xhigh/max) и контекста (1M-вариант);
- подписки/OAuth провайдеров поддерживаются через шлюз (static / helper-script / OIDC);
- никаких «тихих» запросов к провайдеру: запрос уходит только когда пользователь отправил сообщение (по возможности);
- без обновлений и их проверок;
- диктовка — локальная (macOS ASR: SpeechAnalyzer/SFSpeechRecognizer, или GigaAM);
- максимум штатного функционала, работающего без серверов Anthropic (Code-агент, локальная история, артефакты, skills, MCP, WebFetch, поиск через MCP).

Не трогаем: встроенный Code-агент (CCD harness), UI.

## 1. Имущество (проверено)

| Что | Где | Статус |
|---|---|---|
| Снимок Claude Desktop 19.56994.1 | локальный снимок `app.asar` (см. `sources/README.md`) | JS совпадает с DMG 1:1: app.asar 2143/2143, ion-dist.asar 6497/6497, 987 ленивых чанков на месте, 526 `.jsc` — кэш (в `reference/originals.zip`) |
| Оригинальный DMG | `~/Downloads/Claude.dmg` | Electron Framework 45.8.2, Helpers, `app.asar.unpacked` (9 бинарей), entitlements |
| Манифест | `.../claude-desktop/reference/{files.tsv,originals.zip,source.json}` | Полный; вырезаны только 9 бинарей и медиа |
| Код для референса | `openclaude` (Claude Code форк), `minimax-code` | Механики auto-mode, permissions |

### Чего в снимке нет (брать из DMG)

- Electron Framework 45.8.2, 4 Helper-приложения, `Contents/MacOS/Claude`, Mantle/ReactiveObjC/Squirrel, `libPointerGuard.dylib`, `libScriptText.dylib`;
- `Resources/app.asar.unpacked` (9 шт.): `claude-native-binding.node` 7.4M, `swift_addon.node` 3.1M, `usernet.node` 8.7M, `computer_use.node` 1.5M, `pty.node`+`spawn-helper` 0.2M, `github-mcp-server` 23.4M, `libmsalruntime_arm64.dylib` 7.0M, `msal-node-runtime.node` 0.3M;
- `Contents/Helpers`: `app-cu-helper`, `chrome-native-host`, `claude-ssh-askpass`, `permission-fixer`, `post-update-check`, `alt-tool-runner`, `artifact-app-installer`, `artifact-app-notifier`, `disclaimer` и др.;
- подпись/entitlements: `automation.apple-events`, `allow-jit`, `audio-input`, `camera`, `bluetooth`, `usb`, `print`, `location`, `photos-library`, `virtualization`, `keychain-access-groups` (с Team ID Anthropic).

### Фьюзы оригинала (проверено)

`EnableEmbeddedAsarIntegrityValidation=ON`, `OnlyLoadAppFromAsar=ON`, `RunAsNode=OFF`, `NODE_OPTIONS=OFF`, `--inspect=OFF`. Хэши в `Info.plist`: `app.asar` → `3df2d0ac…c423`, `ion-dist.asar` → `d86edf6f…bd34`.

## 2. Каркас приложения (repack)

Каталог сборки: `~/claude-desktop-local/` (в этом репозитории — его корень).

```
claude-desktop-local/
  PLAN.md
  app/                      # ClaudeLocal.app
  bootstrap.js              # наш main-entry (патчи + запуск оригинального launcher.js)
  stubs/                    # JS-шимы @ant/claude-native, @ant/claude-swift (на случай если .node не заведётся)
  config/ours.plist         # managed-конфиг 3p
  gateway/                  # Anthropic-совместимый шлюз
  asr/                      # локальная диктовка
```

Шаги:

1. `npm i electron@45.8.2` (или взять Framework из DMG — вариант B).
2. Собрать бандл `ClaudeLocal.app`:
   - `Contents/Info.plist` — из `platform/Info.plist`; сохранить `CFBundleIdentifier=com.anthropic.claudefordesktop` (нужен для домена managed-конфига), usage descriptions (`NSSpeechRecognitionUsageDescription`, `NSMicrophoneUsageDescription`, `NSAppleEventsUsageDescription`, …), `NSAppTransportSecurity` (есть `NSAllowsLocalNetworking`); `ElectronAsarIntegrity` убрать (вариант A) или пересчитать (вариант B).
   - `Contents/Resources/app.asar` — из `desktop/` (`.vite/build` → `desktop/build`, `renderer` → `renderer`, `resources`, `node_modules`/`dependencies`, `package.json`); `ion-dist.asar` — из `webview/`.
   - `Contents/Resources/app.asar.unpacked` — 9 бинарей из DMG (ABI совпадает с Electron 45.8.2).
   - `Contents/Helpers` — нужные хелперы из DMG.
3. Фьюзы: вариант A — стоковый Electron 45.8.2 (integrity/OnlyLoadAppFromAsar по умолчанию выключены, хэши не проверяются); вариант B — оригинальный Framework + пересчёт `ElectronAsarIntegrity` в plist.
4. Подпись: `codesign --force --deep --options runtime --entitlements entitlements.plist --sign -` (ad-hoc); entitlements из DMG, `keychain-access-groups` заменить на свои/убрать. TCC-разрешения (микрофон, распознавание речи) выдаются при первом запуске.
5. `package.json` main → `bootstrap.js`; в нём:
   - перехват `Module._load` для `@ant/claude-native` / `@ant/claude-swift` → JS-шим (если оригинальные `.node` не завелись);
   - `session.defaultSession.setPreloads([...])` — инъекции в renderer (диктовка, при необходимости);
   - `session.defaultSession.webRequest.onBeforeRequest` — deny-list (см. §5);
   - затем `require('./.vite/build/launcher.js')`.
6. Шим `@ant/claude-native` должен уметь минимум: `readPlistValue(path, name)` (managed-конфиг), `verifyLeafBeneath` (без него отказ на старте — `desktop/build/index.chunk-hq0lnea9.js:14`), `getCurrentPackageFamilyName`, остальное — ленивый Proxy с логом обращений; добивать по логу.

**Приёмка M1:** окно приложения открывается, лог `~/Library/Logs/Claude*/main.log` чист, виден онбординг/выбор режима, вкладка Code доступна.

## 3. Режим 3p (Third-party inference)

Как включается:

- managed plist: `/Library/Managed Preferences/com.anthropic.claudefordesktop.plist` (machine) и `/Library/Managed Preferences/<user>/com.anthropic.claudefordesktop.plist`; читается нативным `readPlistValue` (`index.chunk-hq0lnea9.js`: `c$t`, `T$t`, `a$t`);
- для разработки: env `CLAUDE_E2E_MANAGED_PLIST=/path/ours.plist` (и `CLAUDE_E2E_MANAGED_USER_PLIST`); проверить, что не отключено в release-сборке;
- плюс `deploymentMode` читается из `claude_desktop_config.json` в userData;
- альтернатива: встроенное окно `app://localhost/setup-desktop-3p` («Configure Third-Party Inference…», `createSetupWindow`, probeInference/discoverModels).

### Ключи managed-конфига (flat-имена схемы `managedConfigSchemas.js`)

| Ключ | Значение | Зачем |
|---|---|---|
| `deploymentMode` | `"3p"` | режим третьей стороны |
| `desktopHome` | `"off"` — только Code; `"standard"` — вкладка Claude (Unified Claude: чаты+задачи) | старые `chatTabEnabled`/`coworkTabEnabled` заменены на `desktopHome` |
| `isClaudeCodeForDesktopEnabled` | `true` | оставить Code |
| `inferenceProvider` | `"gateway"` | свой шлюз |
| `inferenceGatewayBaseUrl` | `http://127.0.0.1:27183` | адрес шлюза |
| `inferenceCredentialKind` | `"static"` | ключ шлюза |
| `inferenceGatewayApiKey` | `<токен>` | ключ |
| `inferenceGatewayAuthScheme` | `"bearer"` | схема |
| `inferenceModels` | массив (см. ниже) | модели в пикере |
| `defaultModelEffort` | `"high"` | дефолтные усилия |
| `modelPrefer1mContext` | `false` | 1M только где указано |
| `alwaysStartWithDefaultModel` | по желанию | новая сессия на дефолтной модели |
| `modelDiscoveryEnabled` | `false` | не ходить в `/v1/models` |
| `modelCatalogEnabled` | `false` | не тянуть `downloads.claude.ai/model-catalog/...` |
| `inferenceCredentialHelperSilentRefreshEnabled` | `false` | не перезапускать helper в фоне |
| `promptSuggestionEnabled` | `false` | без фоновых подсказок |
| `autoModeEnabled` | `false` (или `true` при своём judge, §7) | см. §7 |
| `skipWebFetchPreflight` | `true` | WebFetch без preflight на api.anthropic.com |
| `disableAutoUpdates` | `true` | без обновлений |
| `bootstrapEnabled` | `false` | не тянуть bootstrap-конфиг |
| `disableNonessentialTelemetry`, `disableEssentialTelemetry`, `disableNonessentialServices` | `true` | телеметрия/сервисы |
| `dictationEnabled` | `false` до §6 | их диктовка на claude.ai |
| `managedMcpServers` | `{server:"websearch", provider:"custom", customUrl:...}` | поиск (§8) |

### Запись `inferenceModels` (до 200)

`{ name, labelOverride, supports1m, prefer1m, anthropicFamilyTier, isFamilyDefault, behavesAs, maxEffort, minDesktopVersion }`

- `name` — ID модели, уходит шлюзу; `maxEffort` ∈ `low|medium|high|xhigh|max`; `supports1m`/`prefer1m` — 1M-вариант; `behavesAs` — кодовое имя Claude-модели.
- При `modelDiscoveryEnabled:false` поле `inferenceModels` обязательно.
- Пример: `[{name:"xai/grok-build", labelOverride:"Grok Build", maxEffort:"high"}, {name:"openai/gpt-5", labelOverride:"OpenAI", maxEffort:"high"}, {name:"minimax/m2", labelOverride:"MiniMax", maxEffort:"medium"}]`.

### Переключение моделей в одном чате

Поддержано harness: control-запросы `set_model`, `set_max_thinking_tokens`, `set_permission_mode`, `apply_flag_settings` к живой сессии (`index.chunk-pdpp73nc.js`). Один gateway + все модели в `inferenceModels` → смена модели/усилий без рестарта. Per-model карты harness: `effortByModel`, `contextWindowByModel`, `autoCompactWindow`, `allowedModels`, `thinkingAlwaysOnModels`, `defaultSubagentModel` (валидатор `index.chunk-hq0lnea9.js`) — проверить, где задаются (cowork_settings / Claude Code settings).

## 4. Шлюз (Anthropic-совместимый)

- `POST /v1/messages`: `system`, `tools`, `tool_use`/`tool_result`, изображения (base64), SSE-стриминг, `cache_control`, `thinking`, проброс `anthropic-beta`; ответ в формате Anthropic.
- `model` = `name` из `inferenceModels`; роутинг: Grok Build / OpenAI / MiniMax / прочие. Шлюз — готовый Anthropic-совместимый роутер (LiteLLM Proxy, claude-code-router и аналоги) или свой сервис; провайдеры и ключи — в его конфиге. Встроенных не-Anthropic провайдеров у Desktop нет (enum: gateway, anthropic, anthropicAws, bedrock, mantle, vertex, anthropicGoogleCloud, foundry) — gateway и есть штатный путь.
- Аутентификация: `Authorization: Bearer <inferenceGatewayApiKey>`; креды провайдеров — у шлюза: static key, либо helper-скрипт (токен подписки из CLI провайдера), либо interactive OIDC (`inferenceGatewayOidc`).
- Опционально для §7: маршрут «модель-классификатор» и/или обработка `safeguards`.

**Приёмка M2:** сообщение в Code-сессии уходит в шлюз и возвращается ответ; пикер показывает все модели; переключение модели в существующем чате работает; видны уровни усилий по `maxEffort`.

## 5. Сетевая изоляция (гарантия «ноль Anthropic»)

- Deny-list: `anthropic.com`, `*.anthropic.com`, `claude.ai`, `*.claude.ai`, `claude.com`, `*.claude.com`, `downloads.claude.ai`, `releases.claude.com`, `config.claude.com`, `storage.googleapis.com`, `*.sentry.io`, `*.ingest.sentry.io`, `*.datadoghq.com`, `*.statsig.*`, `featuregates.org`.
- Allow: шлюз (127.0.0.1:27183), API провайдеров (через шлюз), поиск (127.0.0.1).
- Механики: (а) прокси-«привратник»: запуск с `--proxy-server=http://127.0.0.1:<port>` + `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`; всё, кроме allow, рвётся и пишется в лог; (б) `session.defaultSession.webRequest.onBeforeRequest` из `bootstrap.js`; (в) опционально `/etc/hosts` (sudo).

**Приёмка M3:** запуск + 10 мин простоя + Code-сессия → в логе привратника ноль запросов к Anthropic; попытки — заблокированы.

## 6. Локальная диктовка

Факт: их диктовка = WebSocket `claude.ai/api/ws/speech_to_text/voice_stream` (Opus/linear16, `endpointing_ms=300`) + `streamCredential`; UI `frame-shell-dictate-*.js`, клиент `webview/assets/v1/ccc68ce7f-*.js`, хоткеи `dictationShortcut` / `quickEntryDictationShortcut`.

1. `dictationEnabled:false` — их STT отключён.
2. Локальный движок:
   - A: Swift-хелпер: `SpeechAnalyzer`/`SpeechTranscriber` (macOS 26+) или `SFSpeechRecognizer` (`requiresOnDeviceRecognition=true`), AVAudioEngine, ru-RU;
   - B: GigaAM (ONNX) sidecar — точнее для русского.
3. Врезка: preload (`session.setPreloads`) — кнопка микрофона/глобальный хоткей → запуск ASR → вставка текста в composer (native setter + `input` event); либо перехват `WebSocket` на `speech_to_text` → `ws://127.0.0.1:<port>` с эмуляцией фреймов (протокол снять из `ccc68ce7f`).
4. Info.plist: `NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription`; entitlement `com.apple.security.device.audio-input` (в оригинале есть).

**Приёмка M4:** речь → текст в поле ввода, без обращений в сеть.

## 7. Auto-approve

Факт: классификатор — LLM-судья отдельным запросом (`openclaude/src/utils/permissions/yoloClassifier.ts`); локально — только fast-path (allow-правила, acceptEdits, safe-tool allowlist). Ошибка/таймаут → блок. В 3p: либо провайдерский `safeguards`/`safeguard_results`, либо встроенный классификатор через шлюз (`autoModeClassifierModel`, дефолт `claude-sonnet-5`).

- A. Опасный режим (`bypassPermissions`), `autoModeEnabled:false` — 0 запросов (по умолчанию).
- B. Свой judge: decision-модель (локальная/дешёвый API); в шлюзе завести имя-классификатор (Anthropic-style, не Opus 5 / Sonnet 5.5 / Opus 5.5) → маршрут на judge; `autoModeEnabled:true`, `autoModeClassifierModel:<имя>`; плюс локальные правила-префильтр (референс: `minimax-code/dependencies/@mavis/permission/dist/classifier/dangerous-patterns.js`).
- C. Шлюз сам отвечает `safeguards` в основном запросе — без отдельного раунда, дороже в реализации.

## 8. Web / Computer use

- **WebSearch**: в 3p встроенный — server-side tool провайдера; сторонние не умеют. Подключить `managedMcpServers`: `{ "server": "websearch", "provider": "custom", "customUrl": "http://127.0.0.1:8099/search" }` — POST `{q}` → `{results:[{title,url,text}]}` (шим к Keenable; либо `provider: brave|tavily|exa`). Заменяет встроенный WebSearch.
- **WebFetch**: работает локально при `skipWebFetchPreflight:true`; ограничение доменов — egress allowlist (`coworkEgressAllowedHosts`).
- **Claude tab / задачи (Cowork)**: в 3p поддерживаются (Unified Claude, `desktopHome: "standard"`); задачи идут в локальной VM, её bundle (>1 ГБ) качается с `downloads.claude.ai` при первом сообщении. При блокировке Anthropic VM не поднимется → сообщения становятся Chat-разговорами (без shell/доступа к папкам). `downloadsMirrorUrl` работает только для mirror из allowlist сборки — свой нельзя. Варианты: засеять VM bundle локально или один раз скачать с downloads.claude.ai.
- **Computer use**: штатно только 1p (`computerUseEnabled` scopes `["1p"]`, «exists only on installs signed in to claude.ai») → в 3p нет. Альтернатива: локальный/сторонний computer-use MCP-сервер (локальные MCP в 3p работают) + vision-модель через шлюз. Реанимация их CU (computer_use.node/swift_addon.node/app-cu-helper есть в DMG) — отдельная задача с патчем 1p-гейта.
- Claude in Chrome / коннекторы / облачные сессии / маркетплейс — не работают, отключены.

## 9. Вехи

| Веха | Содержание | Готово, когда |
|---|---|---|
| M0 | рабочая папка, electron@45.8.2, распаковка DMG-частей | файлы на месте |
| M1 | бандл + bootstrap + шим; `ours.plist`; запуск | окно открылось, 3p без логина, Code доступна |
| M2 | шлюз + модели | ответ в чате, пикер, смена модели/усилий |
| M3 | привратник + логи | ноль внешних запросов |
| M4 | локальная диктовка | текст по кнопке/хоткею, офлайн |
| M5 | websearch MCP + WebFetch | поиск и fetch работают |
| M6 | свой judge (опция) | auto-approve без блоков |

## 10. Риски / проверить на M1–M2

1. Пускает ли 3p в Code без claude.ai-логина (единственное недоказанное; иначе — патч sign-in гейта).
2. Работает ли `CLAUDE_E2E_MANAGED_PLIST` в release (иначе plist в `/Library/Managed Preferences`, sudo, или патч чтения).
3. Проходит ли loopback `http://` в `inferenceGatewayBaseUrl` (иначе https/свой hostname).
4. Требует ли `inferenceModels` при `modelDiscoveryEnabled:false` (по схеме — да) и виден ли пикер.
5. Загрузка оригинальных 9 `.node` на стоковом Electron 45.8.2 (ABI тот же; если нет — шимы).
6. Протокол dictation WS при варианте «их UI».
7. Фоновые модельные вызовы сверх списка: генерация заголовка, auto-compact — заглушить, если «только по кнопке».
8. ATS/HTTP к localhost (в plist есть `NSAllowsLocalNetworking`).

## 11. Пути

- Снимок: локальный снимок `app.asar` (см. `sources/README.md`)
- DMG: `~/Downloads/Claude.dmg`
- Проект: корень этого репозитория (в оригинале — `~/claude-desktop-local/`)


## 12. Компоненты, которые Desktop качает с downloads.claude.ai (добыть один раз)

| Компонент | Куда кладёт | URL/источник | Зачем |
|---|---|---|---|
| Claude CLI binary (Claude Code) | `userData/claude-code/<sha256>/` (`yM()`, `index.chunk-hq0lnea9.js`); `.predownloaded` | `https://downloads.claude.ai/claude-code-releases` + вшитый манифест (версия, платформы, checksum) | Code-сессии; без него — не стартуют |
| VM workspace bundle (Cowork) | `userData/vm_bundles/claudevm.bundle` (+ `warm/`) | `https://downloads.claude.ai/vms/linux/<...>/<...>/<...>` (>1 ГБ) | задачи Cowork (вкладка Claude) |
| claude-ssh | — | `https://downloads.claude.ai/claude-ssh-releases` | SSH-сессии (не нужно) |

- **Offline installer** (Win/Linux/**darwin arm64**) содержит VM workspace bundle и Claude CLI binary внутри: `https://claude.ai/api/desktop/darwin/arm64/offline/latest/redirect`. Из РФ сейчас отдаёт HTTP 403 → качать с VPN/другой машины. Это разовая загрузка, не рантайм-запрос.
- Обычная сборка при старте Code-сессии сама тянет CLI binary с downloads.claude.ai (проверка checksum — вшита в приложение), поэтому в нашем билде либо этот URL в allowlist (противоречит «ноль Anthropic»), либо предзасеять из offline-образа.

- Проверено 25.12.2026 (анонимно, без авторизации, HTTP 206 на range-запрос):
  - CLI: `https://downloads.claude.ai/claude-code-releases/2.1.355/darwin-arm64/claude.zst` (120 472 894 Б, sha256 `ab57703c…4026` из манифеста приложения); `/claude-code-releases/latest` → `2.1.358`.
  - VM hash: `https://downloads.claude.ai/releases/darwin/universal/19.56994.1/vm_hash` → `9430e0e7c16654c4944a5c333c49c2909fb8fc00` (совпадает с versions[0] манифеста).
  - VM файлы: `https://downloads.claude.ai/vms/linux/arm64/9430…fc00/{rootfs.img.zst, vmlinuz.zst, initrd.zst, initrd-micro.zst}` — rootfs 1 348 529 751 Б, vmlinuz 15 111 617, initrd 27 979 216, initrd-micro 2 092 102.
  - claude-ssh: `https://downloads.claude.ai/claude-ssh-releases/b1ed95ff…/darwin-arm64/claude-ssh.zst` — 206 (нужен только для SSH-сессий).
  - offline redirect на claude.ai → Cloudflare challenge (403 `cf-mitigated: challenge`) из curl; не нужен.
  - Preseed-путь в приложении: `process.resourcesPath/preseed/{claude-code/<platform>.zst, vm_bundle/…}` — класть скачанное туда.
- VM: локальная, Apple Virtualization (entitlement `virtualization` в оригинале есть), Linux-гость, до 4 ГБ RAM, ≥16 ГБ свободно; диск — `workspaceVmDiskSizeGB` (10–100). Если bundle лежит в `vm_bundles/claudevm.bundle` — VM поднимается офлайн.


## 13. Минимальный MVP — «полноценный Claude Code»

Обязательное (без этого Code не работает):
1. M1: бандл + bootstrap + шим; 3p-plist; запуск.
2. M2: шлюз `/v1/messages` + `inferenceModels`; ответ в Code-сессии; пикер; смена модели/усилий.
3. M2b: засеять **Claude CLI binary** из offline-образа в `userData/claude-code/<sha256>/` (sha — из манифеста приложения) — проверить, что сессия стартует офлайн.
4. M3: deny-list (Anthropic/telemetry) + привратник.

Опционально после MVP: локальная диктовка; WebSearch через `websearch` MCP (Keenable); WebFetch (`skipWebFetchPreflight`); auto-approve judge; Cowork (VM bundle из offline-образа → `vm_bundles/claudevm.bundle`); computer use (локальный MCP).

## 14. Аудит сетевых обращений (REA-граф app.asar + грепы)

REA: `analyze_javascript_application` на `/tmp/rea-claude/app.asar` (sha `d3d38239…`), evidence `ev_37981ac…`:
1430 relevant files, 1206 parsed JS, 16 223 findings, 20 parse failures; semantic partial (budget); IPC ops 2352, contextBridge APIs 91.

| Что стучится | Куда | Выключатель / обход |
|---|---|---|
| Crash/error intake | `https://claude.ai/api/landfill/desktop/v1`, Sentry (sentry-ipc, dummy DSN), Electron crashReporter | `disableEssentialTelemetry:true` (+ deny) |
| Продуктовая телеметрия / аналитика | GrowthBook (harness), метаболика webview | `disableNonessentialTelemetry:true`, `DISABLE_GROWTHBOOK` в env code-surface, deny |
| Webview claude.ai shell | Datadog RUM (browser-intake-us5-datadoghq.com), Sentry, claude.ai API | `desktopHome:"off"` + deny-list (в 3p shell локальный) |
| Автообновления | Squirrel feed, releases.claude.com → downloads.claude.ai | `disableAutoUpdates:true` + deny |
| Каталог моделей | `downloads.claude.ai/model-catalog/v1/catalog.json` | `modelCatalogEnabled:false` + deny |
| Discovery моделей | GET `{gateway}/v1/models` | `modelDiscoveryEnabled:false` |
| WebFetch preflight | api.anthropic.com | `skipWebFetchPreflight:true` |
| Bootstrap-конфиг | bootstrapUrl | `bootstrapEnabled:false` |
| Подсказки / auto-mode classifier | модель (gateway/Anthropic) | `promptSuggestionEnabled:false`, `autoModeEnabled:false` |
| OAuth/login | console.anthropic.com, `claude.ai/desktop/callback`, `/mcp-auth-callback/sdk` | в 3p не используются (static creds); deny |
| Скачивание CLI/VM/ssh | downloads.claude.ai (+ `/releases/darwin/universal/<ver>/vm_hash`) | preseed из sources + deny |
| Коннекторы / MCP-proxy / marketplace / Chrome | mcp-proxy.anthropic.com, коннекторы, chrome web store | `disableNonessentialServices:true`, вкладка чата off, deny |
| LLM API | api.anthropic.com, api-staging.anthropic.com | `inferenceGatewayBaseUrl` (gateway) + deny |
| Прочее: `preview.claude.ai` / `assets.claude.ai`, `pivot.claude.ai`, SSL-предзагрузки | — | только allowlist-строки/фоновые; deny-лог покажет при M3 |

- Скачанные бинари: `claude.zst` → 340 МБ Mach-O; внутри свои хосты (api.anthropic.com, claude.ai, downloads.claude.ai, growthbook, sentry, datadoghq) и флаги `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_GROWTHBOOK`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER` — desktop их пробрасывает code-surface; плюс deny. `.node`/Helpers чистые (ложные хиты: `isEntry`, шрифты, keychain-id). `rootfs.img.zst` (VM) не инспектирован: гость Linux, трафик мимо Electron — в MVP VM не поднимать.

Остаётся патчить то, у чего нет ключа: генерация заголовка сессии, auto-compact-суммаризация, любые скрытые запросы во фронте claude.ai-shell — ловятся deny-логом на M3; при необходимости патч или блок.
