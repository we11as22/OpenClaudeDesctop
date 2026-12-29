#!/bin/bash
# install-native.sh — put the repack where a normal Claude Desktop installation lives:
#   • /Applications/Claude.app                      (copy of build/app/Claude.app, same ad-hoc signature)
#   • ~/Library/Application Support/ClaudeLocal-3p  (profile; optional --migrate-profile from build/ud-3p)
#   • ~/Library/LaunchAgents/{local.oap.claude-gateway,local.oap.claude-guard,local.oap.claude-env}.plist
#     so the gateway (:27183), network guard (:18888) and model-context env start at login and the app
#     can be opened from Finder/Spotlight like any other app (bootstrap.js already defaults the proxy
#     to 127.0.0.1:18888 and reads Resources/managed.plist and Resources/asr from its own bundle).
#
# Usage: bash scripts/install-native.sh [--migrate-profile] [--replace-app]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -d "$ROOT/claude-desktop-local/gateway" ]; then BASE="$ROOT/claude-desktop-local"; else BASE="$ROOT"; fi
APP_SRC="${APP_SRC:-$BASE/build/app/Claude.app}"
TARGET_APP="/Applications/Claude.app"
PROFILE="${PROFILE:-$HOME/Library/Application Support/ClaudeLocal-3p}"
AGENTS="$HOME/Library/LaunchAgents"
NODE="${NODE:-$(command -v node || echo /opt/homebrew/bin/node)}"
MIGRATE=0; REPLACE=0
for a in "$@"; do case "$a" in --migrate-profile) MIGRATE=1;; --replace-app) REPLACE=1;; *) echo "install-native: unknown option $a" >&2; exit 1;; esac; done

[ -d "$APP_SRC" ] || { echo "install-native: built app not found: $APP_SRC (run bash build/assemble.sh first)" >&2; exit 1; }
[ -x "$NODE" ] || { echo "install-native: node not found ($NODE)" >&2; exit 1; }
[ -f "$BASE/gateway/server.mjs" ] && [ -f "$BASE/guard/guard.mjs" ] || { echo "install-native: gateway/guard not found under $BASE" >&2; exit 1; }

# 1. app -> /Applications/Claude.app
if [ -d "$TARGET_APP" ] && [ "$REPLACE" != 1 ]; then
  echo "install-native: $TARGET_APP already exists (use --replace-app to overwrite it)" >&2; exit 1
fi
rm -rf "$TARGET_APP"
ditto "$APP_SRC" "$TARGET_APP"
codesign --verify --deep --strict "$TARGET_APP"
echo "install-native: app      -> $TARGET_APP"

# 2. profile
if [ "$MIGRATE" = 1 ] && [ -d "$BASE/build/ud-3p" ]; then
  if [ -d "$PROFILE" ]; then mv "$PROFILE" "$PROFILE.bak-$(date +%Y%m%d-%H%M%S)"; fi
  mkdir -p "$PROFILE"
  rsync -a "$BASE/build/ud-3p/" "$PROFILE/"
  echo "install-native: profile  -> $PROFILE (migrated from $BASE/build/ud-3p)"
elif [ ! -d "$PROFILE" ]; then
  mkdir -p "$PROFILE"
  echo "install-native: profile  -> $PROFILE (new empty profile)"
else
  echo "install-native: profile  -> $PROFILE (kept existing; use --migrate-profile to replace it with build/ud-3p)"
fi

# 3. launch agents (stop old manual gateway/guard first so the agents own the ports)
for port in 27183 18888; do
  pid="$(/usr/sbin/lsof -nP -tiTCP:$port -sTCP:LISTEN 2>/dev/null | head -1 || true)"
  if [ -n "${pid:-}" ]; then kill "$pid" 2>/dev/null || true; fi
done
sleep 1
rm -f "$BASE/gateway/gateway.pid" "$BASE/guard/guard.pid"
mkdir -p "$AGENTS"
BASE="$BASE" PROFILE="$PROFILE" NODE="$NODE" AGENTS="$AGENTS" ROOT="$ROOT" OAP_LOG_DIR="${OAP_LOG_DIR:-}" OAP_LOG_DISABLED="${OAP_LOG_DISABLED:-}" OAP_LOG_MAX_BYTES="${OAP_LOG_MAX_BYTES:-}" python3 - <<'PY'
import json, os, plistlib
base=os.environ['BASE']; node=os.environ['NODE']; agents=os.environ['AGENTS']; root=os.environ['ROOT']
prov=json.load(open(os.path.join(base,'gateway','providers.json'), encoding='utf-8'))
ctx={}
for rid,r in (prov.get('routes') or {}).items():
    cs=[int(x) for x in (r.get('contexts') or []) if isinstance(x,(int,float)) or str(x).isdigit()]
    cs=[x for x in cs if x>0]
    if cs: ctx[rid]=max(cs)
ctx_json=json.dumps(ctx, separators=(',',':'))
env_cmd="launchctl setenv CLAUDE_LOCAL_MODEL_CONTEXT_MAP '" + ctx_json + "'; launchctl setenv CLAUDE_LOCAL_ASR_DIR '" + os.path.join(base, 'asr') + "'; launchctl setenv CLAUDE_LOCAL_ASR_LOG_FILE '/tmp/claude-asr.log'"
ca=os.path.expanduser('~/st-ca-root.pem')
log_dir=(os.environ.get('OAP_LOG_DIR') or '').strip()
log_off=(os.environ.get('OAP_LOG_DISABLED') or '').strip().lower() in ('1','true','yes','on')
log_max=(os.environ.get('OAP_LOG_MAX_BYTES') or '').strip()
if log_dir: os.makedirs(log_dir, exist_ok=True)
gw_log_dir=log_dir or os.path.join(base,'gateway')
gd_log_dir=log_dir or os.path.join(base,'guard')
gw_env={'PORT':'27183'}
if os.path.isfile(ca): gw_env['NODE_EXTRA_CA_CERTS']=ca
if log_off: gw_env['GATEWAY_LOG']='off'
elif log_dir: gw_env['GATEWAY_LOG']=os.path.join(log_dir,'gateway.log')
if log_max: gw_env['GATEWAY_LOG_MAX_BYTES']=log_max
guard_env={'GUARD_MODE':'allow-with-denylist','GUARD_PORT':'18888'}
if log_off: guard_env['GUARD_LOG']='off'
elif log_dir: guard_env['GUARD_LOG']=os.path.join(log_dir,'guard.log')
if log_max: guard_env['GUARD_LOG_MAX_BYTES']=log_max
plists={
 'local.oap.claude-env': {'Label':'local.oap.claude-env','ProgramArguments':['/bin/sh','-c',env_cmd],'RunAtLoad':True},
 'local.oap.claude-gateway': {'Label':'local.oap.claude-gateway','ProgramArguments':[node, os.path.join(base,'gateway','server.mjs')],'WorkingDirectory':os.path.join(base,'gateway'),'EnvironmentVariables':gw_env,'RunAtLoad':True,'KeepAlive':True,'StandardOutPath':os.path.join(gw_log_dir,'gateway.launchd.log'),'StandardErrorPath':os.path.join(gw_log_dir,'gateway.launchd.log')},
 'local.oap.claude-guard': {'Label':'local.oap.claude-guard','ProgramArguments':[node, os.path.join(base,'guard','guard.mjs')],'WorkingDirectory':os.path.join(base,'guard'),'EnvironmentVariables':guard_env,'RunAtLoad':True,'KeepAlive':True,'StandardOutPath':os.path.join(gd_log_dir,'guard.launchd.log'),'StandardErrorPath':os.path.join(gd_log_dir,'guard.launchd.log')},
}
for label,data in plists.items():
    p=os.path.join(agents,label+'.plist')
    with open(p,'wb') as f: plistlib.dump(data,f)
    print('install-native: agent    ->', p)
PY
uid="$(id -u)"
for label in local.oap.claude-env local.oap.claude-gateway local.oap.claude-guard; do
  launchctl bootout "gui/$uid/$label" >/dev/null 2>&1 || true
  sleep 0.5
  launchctl enable "gui/$uid/$label" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$uid" "$AGENTS/$label.plist" 2>/dev/null || { sleep 1; launchctl bootstrap "gui/$uid" "$AGENTS/$label.plist" || true; }
done
launchctl kickstart -k "gui/$uid/local.oap.claude-gateway" >/dev/null 2>&1 || true
launchctl kickstart -k "gui/$uid/local.oap.claude-guard" >/dev/null 2>&1 || true
# also apply the env in the current GUI session now (the agent does it at next login)
python3 - <<'PY' >/tmp/.oap-ctx-env.sh
try:
    import json,os,plistlib
    p=os.path.expanduser('~/Library/LaunchAgents/local.oap.claude-env.plist')
    d=plistlib.load(open(p,'rb'))
    print(d['ProgramArguments'][2])
except Exception as e:
    print(': # env agent not built')
PY
/bin/sh /tmp/.oap-ctx-env.sh 2>/dev/null || true; rm -f /tmp/.oap-ctx-env.sh
sleep 2
echo "install-native: listening ports:"
lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ':(27183|18888)\b' | awk '{print "  " $1, $2, $9}' || true
curl -s --max-time 3 http://127.0.0.1:27183/ || true; echo
echo "install-native: done. Launch with: open -a Claude   (or Spotlight/Dock)."
echo "  gateway: $BASE/gateway/server.mjs  guard: $BASE/guard/guard.mjs"
echo "  logs:    $PROFILE/logs/main.log  |  ${OAP_LOG_DIR:-$BASE/gateway/gateway.launchd.log}  |  ${OAP_LOG_DIR:-$BASE/guard/guard.launchd.log}"
echo "  note:    TCC grants (computer use / screen recording) are bound to the ad-hoc signature; this copy keeps the same signature. Re-grant if macOS asks."
