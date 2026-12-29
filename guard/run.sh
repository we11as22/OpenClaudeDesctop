#!/bin/bash
# run.sh — start the local network guard (if needed) and launch Claude Desktop Local through it.
set -u

GUARD_DIR="$(cd "$(dirname "$0")" && pwd)"
BASE="$(cd "$GUARD_DIR/.." && pwd)"
GUARD_PORT="${GUARD_PORT:-18888}"
GUARD_URL="http://127.0.0.1:${GUARD_PORT}"
APP="${APP:-$BASE/build/app/Claude.app/Contents/MacOS/Claude}"
APP_LOG="${APP_LOG:-$BASE/build/m1.log}"
GUARD_PID_FILE="${GUARD_PID_FILE:-$GUARD_DIR/guard.pid}"
GUARD_OUT="${GUARD_OUT:-$GUARD_DIR/guard.out}"

# Guard policy. Default: allow general internet, deny only the app's own Anthropic endpoints and
# telemetry (built-in browser/search work for normal sites and for public Anthropic pages such as
# docs.anthropic.com, www.anthropic.com, code.claude.com, support/docs/platform.claude.com; GitHub
# stays reachable). Blocked: api.anthropic.com, api-staging.anthropic.com, console.anthropic.com,
# claude.ai / *.claude.ai (downloads, assets, pivot), auth/releases/config.claude.com, remote MCP
# proxy hosts, Sentry, Datadog, Statsig (incl. featuregates.org), GrowthBook and
# storage.googleapis.com — full list is DEFAULT_DENY in guard.mjs, override with
# GUARD_DENY="host1,*.host2,...". Set GUARD_MODE=allowlist to return to the strict allowlist below
# (everything else denied). Lists: comma-separated host[:port], exact hosts or wildcards like
# *.wikipedia.org. The guard reuses a running instance (guard.pid), so kill it first when changing
# the policy.
export GUARD_MODE="${GUARD_MODE:-allow-with-denylist}"
export GUARD_ALLOW="${GUARD_ALLOW:-127.0.0.1,localhost,github.com,api.github.com,*.githubusercontent.com,codeload.github.com,example.com,www.example.com}"

export CLAUDE_LOCAL_USERDATA="${CLAUDE_LOCAL_USERDATA:-$BASE/build/ud}"

if [ ! -x "$APP" ]; then
  echo "run.sh: app binary not found or not executable: $APP (override with APP=...)" >&2
  exit 1
fi

# --- guard: reuse a running instance (pid file) or start one in the background ---
guard_up() {
  local pid
  if [ -f "$GUARD_PID_FILE" ]; then
    pid="$(cat "$GUARD_PID_FILE" 2>/dev/null)"
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then return 0; fi
  fi
  # no live pid: is something already serving on the guard port (e.g. started by hand)?
  curl -s -m 1 --noproxy '*' -o /dev/null "$GUARD_URL/" 2>/dev/null
}

if ! guard_up; then
  rm -f "$GUARD_PID_FILE"
  if ! command -v node >/dev/null 2>&1; then
    echo "run.sh: node not found on PATH (needed to run the network guard)" >&2
    exit 1
  fi
  GUARD_PORT="$GUARD_PORT" nohup node "$GUARD_DIR/guard.mjs" </dev/null >>"$GUARD_OUT" 2>&1 &
  echo $! >"$GUARD_PID_FILE"
  for ((i = 0; i < 50; i++)); do
    if curl -s -m 1 --noproxy '*' -o /dev/null "$GUARD_URL/" 2>/dev/null; then break; fi
    sleep 0.1
  done
  if ! curl -s -m 1 --noproxy '*' -o /dev/null "$GUARD_URL/" 2>/dev/null; then
    echo "run.sh: network guard failed to start on ${GUARD_URL} (see $GUARD_OUT)" >&2
    exit 1
  fi
fi

# --- point every proxy variable we know of at the guard ---
export HTTP_PROXY="$GUARD_URL" HTTPS_PROXY="$GUARD_URL" ALL_PROXY="$GUARD_URL"
export http_proxy="$GUARD_URL" https_proxy="$GUARD_URL" all_proxy="$GUARD_URL"
export NO_PROXY="127.0.0.1,localhost,.alfaintra.net,.alfabank.ru" no_proxy="127.0.0.1,localhost,.alfaintra.net,.alfabank.ru"

mkdir -p "$(dirname "$APP_LOG")" 2>/dev/null

# --- per-model context windows for the Desktop patch (ABa / CLAUDE_CODE_MAX_CONTEXT_TOKENS) ---
# The Electron main process reads this map and sets CLAUDE_CODE_MAX_CONTEXT_TOKENS for the selected model,
# so arbitrary gateway model ids (grok-4.7 500k, qwen4 1M, ...) get their real window without claude-* names.
if [ -f "$BASE/gateway/providers.json" ] && command -v node >/dev/null 2>&1; then
  CLAUDE_LOCAL_MODEL_CONTEXT_MAP="$(node -e '
const fs = require("fs");
const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const m = {};
for (const [id, r] of Object.entries(c.routes || {})) {
  const cs = (r.contexts || []).map(Number).filter(x => Number.isFinite(x) && x > 0);
  if (cs.length) m[id] = Math.max(...cs);
}
process.stdout.write(JSON.stringify(m));
' "$BASE/gateway/providers.json")"
  export CLAUDE_LOCAL_MODEL_CONTEXT_MAP
fi

# --- launch the app behind the guard; args are forwarded, stderr is appended to the log ---
exec "$APP" \
  "--proxy-server=${GUARD_URL}" \
  "--proxy-bypass-list=*.alfaintra.net;alfaintra.net;*.alfabank.ru;alfabank.ru;127.0.0.1;localhost;[::1]" \
  --enable-logging=stderr \
  "$@" 2>>"$APP_LOG"
