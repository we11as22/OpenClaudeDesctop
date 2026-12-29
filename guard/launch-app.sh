#!/bin/bash
# launch-app.sh — start the gateway + network guard (if needed), then open the built Claude.app
# through LaunchServices (`open -a`) instead of exec'ing the binary directly.
#
# Why: macOS TCC attributes Microphone / Speech Recognition / Screen Recording / Accessibility
# prompts to the app bundle that LaunchServices launches (Claude.app), not to the terminal or
# helper process that spawned it. Direct exec (guard/run.sh) is fine for logs, but the app launched
# that way inherits the caller's TCC responsibility and the dictation helper can be denied.
#
# Usage: ./guard/launch-app.sh   (or wrap it in a small .app; see README section 8)
set -u
BASE="${CLAUDE_LOCAL_BASE:-$(cd "$(dirname "$0")/.." && pwd)}"
export PATH="${CLAUDE_LOCAL_PATH:-/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
GUARD_DIR="$BASE/guard"
GUARD_PORT="${GUARD_PORT:-18888}"
GUARD_URL="http://127.0.0.1:${GUARD_PORT}"
UD="${CLAUDE_LOCAL_USERDATA:-$HOME/Library/Application Support/ClaudeLocal-3p}"
GW_PORT="${GATEWAY_PORT:-27183}"
ASR_PORT="${CLAUDE_LOCAL_ASR_PORT:-27184}"
NODE="${NODE:-$(command -v node || echo /opt/homebrew/bin/node)}"

if [ ! -x "$BASE/build/app/Claude.app/Contents/MacOS/Claude" ]; then
  echo "launch-app.sh: app not found: $BASE/build/app/Claude.app (build it first, see README §2)" >&2
  exit 1
fi

if ! /usr/sbin/lsof -nP -iTCP:$GW_PORT -sTCP:LISTEN >/dev/null 2>&1; then
  if [ -f "$BASE/gateway/server.mjs" ]; then
    ( cd "$BASE/gateway" && PORT="$GW_PORT" nohup "$NODE" server.mjs >>"$BASE/gateway/gateway.out" 2>&1 </dev/null & echo $! > "$BASE/gateway/gateway.pid" )
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      /usr/sbin/lsof -nP -iTCP:$GW_PORT -sTCP:LISTEN >/dev/null 2>&1 && break
      sleep 0.3
    done
  fi
fi

if ! /usr/sbin/lsof -nP -iTCP:$GUARD_PORT -sTCP:LISTEN >/dev/null 2>&1; then
  export GUARD_MODE="${GUARD_MODE:-allow-with-denylist}"
  export GUARD_ALLOW="${GUARD_ALLOW:-127.0.0.1,localhost,github.com,api.github.com,*.githubusercontent.com,codeload.github.com,example.com,www.example.com}"
  ( cd "$GUARD_DIR" && GUARD_PORT="$GUARD_PORT" nohup "$NODE" guard.mjs </dev/null >>"$BASE/guard/guard.out" 2>&1 & echo $! > "$BASE/guard/guard.pid" )
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    curl -s -m 1 --noproxy '*' -o /dev/null "$GUARD_URL/" 2>/dev/null && break
    sleep 0.2
  done
fi

# Per-model context windows for the Desktop patch (CLAUDE_LOCAL_MODEL_CONTEXT_MAP).
CTXMAP='{}'
if [ -f "$BASE/gateway/providers.json" ] && [ -x "$NODE" ]; then
  CTXMAP="$("$NODE" -e '
const fs = require("fs");
const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const m = {};
for (const [id, r] of Object.entries(c.routes || {})) {
  const cs = (r.contexts || []).map(Number).filter(x => Number.isFinite(x) && x > 0);
  if (cs.length) m[id] = Math.max(...cs);
}
process.stdout.write(JSON.stringify(m));
' "$BASE/gateway/providers.json" 2>/dev/null || echo '{}')"
fi

mkdir -p "$BASE/build" "$UD" 2>/dev/null

# Single instance: if the real Claude.app is already running, activate it instead of opening another copy.
if pgrep -f "$BASE/build/app/Claude.app/Contents/MacOS/Claude" >/dev/null 2>&1; then
  /usr/bin/open -a "$BASE/build/app/Claude.app"
  exit 0
fi

exec /usr/bin/open -a "$BASE/build/app/Claude.app" \
  --env "CLAUDE_LOCAL_USERDATA=$UD" \
  --env "CLAUDE_LOCAL_MODEL_CONTEXT_MAP=$CTXMAP" \
  --env "CLAUDE_LOCAL_ASR_PORT=$ASR_PORT" \
  --env "PATH=$PATH" \
  --env "HTTP_PROXY=$GUARD_URL" --env "HTTPS_PROXY=$GUARD_URL" --env "ALL_PROXY=$GUARD_URL" \
  --env "http_proxy=$GUARD_URL" --env "https_proxy=$GUARD_URL" --env "all_proxy=$GUARD_URL" \
  --env "NO_PROXY=127.0.0.1,localhost,.alfaintra.net,.alfabank.ru" --env "no_proxy=127.0.0.1,localhost,.alfaintra.net,.alfabank.ru" \
  --stdout "$BASE/build/m1.out" --stderr "$BASE/build/m1.log" \
  --args --proxy-server="$GUARD_URL" --proxy-bypass-list="*.alfaintra.net;alfaintra.net;*.alfabank.ru;alfabank.ru;127.0.0.1;localhost;[::1]" --enable-logging=stderr
