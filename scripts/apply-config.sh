#!/bin/bash
# apply-config.sh — render local, gitignored managed config copies from the tracked templates.
#
#   bash scripts/apply-config.sh
#   LOCAL_GATEWAY_KEY=some-local-token SEARCH_NODE="$(command -v node)" bash scripts/apply-config.sh
#
# Inputs : build/config/managed.json  (template with placeholders)
# Outputs: build/config/managed.local.json + build/config/managed.local.plist (both gitignored)
#
# Env:
#   LOCAL_GATEWAY_KEY  replaces YOUR_LOCAL_GATEWAY_KEY in inferenceGatewayApiKey. Optional: the
#                      placeholder itself is accepted by gateway/server.mjs (it does not validate
#                      inbound auth). Never put a real provider key here — it ends up in the app bundle.
#   SEARCH_NODE        replaces managedMcpServers[].command (default: node as written in the template).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TPL="$ROOT/build/config/managed.json"
OUT_JSON="$ROOT/build/config/managed.local.json"
OUT_PLIST="$ROOT/build/config/managed.local.plist"

command -v python3 >/dev/null 2>&1 || { echo "apply-config: python3 not found" >&2; exit 1; }
[ -f "$TPL" ] || { echo "apply-config: template not found: $TPL" >&2; exit 1; }

ROOT="$ROOT" TPL="$TPL" OUT_JSON="$OUT_JSON" OUT_PLIST="$OUT_PLIST" python3 - <<'PY'
import json, os, plistlib, sys
root = os.environ['ROOT']
cfg = json.load(open(os.environ['TPL'], encoding='utf-8'))

def walk(x):
    if isinstance(x, str):
        return x.replace('/ABSOLUTE/PATH/TO/OpenClaudeDesctop', root)
    if isinstance(x, list):
        return [walk(v) for v in x]
    if isinstance(x, dict):
        return {k: walk(v) for k, v in x.items()}
    return x

cfg = walk(cfg)

key = os.environ.get('LOCAL_GATEWAY_KEY', '').strip()
if key:
    cfg['inferenceGatewayApiKey'] = key
node = os.environ.get('SEARCH_NODE', '').strip()
if node:
    for s in cfg.get('managedMcpServers', []):
        if isinstance(s, dict) and 'command' in s:
            s['command'] = node

with open(os.environ['OUT_JSON'], 'w', encoding='utf-8') as f:
    json.dump(cfg, f, indent=2)
    f.write('\n')
with open(os.environ['OUT_PLIST'], 'wb') as f:
    plistlib.dump(cfg, f, sort_keys=True)

ph = cfg.get('inferenceGatewayApiKey') == 'YOUR_LOCAL_GATEWAY_KEY'
models = [m.get('name') for m in cfg.get('inferenceModels', []) if isinstance(m, dict)]
print('apply-config: repo root   =', root)
print('apply-config: gateway key =', '(placeholder YOUR_LOCAL_GATEWAY_KEY)' if ph else '(LOCAL_GATEWAY_KEY)')
print('apply-config: models      =', ', '.join(models) or '(none)')
for s in cfg.get('managedMcpServers', []):
    print('apply-config: mcp server  =', s.get('name'), s.get('command'), ' '.join(s.get('args', [])))
print('apply-config: wrote', os.path.relpath(os.environ['OUT_JSON'], root))
print('apply-config: wrote', os.path.relpath(os.environ['OUT_PLIST'], root))
PY

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "$OUT_PLIST" >/dev/null || { echo "apply-config: plutil -lint failed for $OUT_PLIST" >&2; exit 1; }
  echo "apply-config: plutil -lint OK"
fi
echo "apply-config: next -> bash build/assemble.sh (copies managed.local.plist into Claude.app/Contents/Resources/managed.plist)"
