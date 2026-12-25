#!/bin/bash
# verify.sh — static hygiene checks for this repository (no build needed).
#   bash scripts/verify.sh
# Fails (exit 1) if: forbidden artifacts are tracked, gateway/keys.env is not gitignored, token-like
# strings or the real provider key appear in repo files, hardcoded /Users/<name> paths exist,
# any JSON/plist/JS/shell file fails a syntax check, managed.json != managed.plist, or the tracked
# managed.json template does not use the placeholder gateway key.
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

fail=0
pass() { printf 'ok   %s\n' "$*"; }
bad()  { printf 'FAIL %s\n' "$*"; fail=$((fail + 1)); }

IS_GIT=0
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  IS_GIT=1
  FILES=$(git ls-files)
else
  FILES=$(find . -type f \( -path './.git/*' -o -path './sources/*' -o -path './build/*' -o -path '*/node_modules/*' \) -prune -o -type f -print | sed 's|^\./||' | sort)
fi

# ---------------------------------------------------------------- 1. forbidden artifacts
FORBIDDEN_RE='(^|/)sources/|(^|/)node_modules/|(^|/)keys\.env$|\.(log|out|pid|zst|dmg|asar|img|wav|node|dylib)$|^build/(app/|asar-src-app/|electron-extracted/|ud|app\.asar|electron/|gateway/)|^asr/(SpeechHelper\.app/|speech-helper$|disclaim-spawn$)|^build/config/managed\.local\.'
HITS=$(printf '%s\n' "$FILES" | grep -E "$FORBIDDEN_RE" || true)
if [ -n "$HITS" ]; then
  bad "forbidden artifacts are tracked/listed:"
  printf '%s\n' "$HITS" | sed 's/^/       /'
else
  pass "no forbidden artifacts tracked"
fi

# ---------------------------------------------------------------- 2. keys.env ignored
if [ "$IS_GIT" = 1 ]; then
  if git check-ignore -q gateway/keys.env; then
    pass "gateway/keys.env is gitignored"
  else
    bad "gateway/keys.env exists or would be committed — add it to .gitignore"
  fi
  if [ -n "$(git ls-files -- gateway/keys.env)" ]; then
    bad "gateway/keys.env is tracked in git"
  fi
else
  echo "skip gitignore checks (not a git work tree)"
fi

# ---------------------------------------------------------------- 3+4. secret / path scan (python)
SCAN_OUT=$(FILES="$FILES" python3 - <<'PY'
import os, re, sys

files = [f for f in os.environ.get('FILES', '').splitlines() if f and os.path.isfile(f)]
problems = []

TOKEN_RES = [
    ('api token', re.compile(r'sk-[A-Za-z0-9_-]{16,}')),
    ('github token', re.compile(r'(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})')),
    ('aws key', re.compile(r'AKIA[0-9A-Z]{16}')),
    ('slack token', re.compile(r'xox[baprs]-[A-Za-z0-9-]{10,}')),
    ('google key', re.compile(r'AIza[0-9A-Za-z_-]{30,}')),
    ('jwt', re.compile(r'eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}')),
    ('key assignment', re.compile(r'(MINIMAX|QWEN|OPENAI|ANTHROPIC|KEENABLE|DEEPSEEK)_API_KEY\s*=\s*[A-Za-z0-9_-]{8,}')),
]
USER_PATH_RE = re.compile(r'/Users/[A-Za-z0-9._-]+/')

# Keys from the local, gitignored gateway/keys.env (never printed)
local_keys = []
if os.path.isfile('gateway/keys.env'):
    for line in open('gateway/keys.env', encoding='utf-8', errors='replace'):
        line = line.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        k, v = line.split('=', 1)
        v = v.strip().strip('"').strip("'")
        if len(v) >= 12:
            local_keys.append((k.strip(), v))

for f in files:
    if f == 'scripts/verify.sh' or f == 'gateway/keys.env':
        continue
    try:
        text = open(f, encoding='utf-8', errors='replace').read()
    except OSError:
        continue
    is_example = f.endswith('.example')
    for name, rx in TOKEN_RES:
        for m in rx.finditer(text):
            if name == 'key assignment' and is_example:
                continue
            problems.append('%s: %s-like string in %s' % ('secret', name, f))
    for m in USER_PATH_RE.finditer(text):
        problems.append('path: hardcoded user path %s in %s' % (m.group(0), f))
    for k, v in local_keys:
        if v in text:
            problems.append('secret: real %s value from gateway/keys.env appears in %s' % (k, f))
        elif len(v) >= 20 and (v[:8] in text or v[-6:] in text):
            problems.append('secret: prefix/suffix of real %s from gateway/keys.env appears in %s' % (k, f))

for p in problems:
    print(p)
PY
)
if [ -n "$SCAN_OUT" ]; then
  bad "secret/path scan found issues:"
  printf '%s\n' "$SCAN_OUT" | sed 's/^/       /'
else
  pass "no token-like strings, real-key fragments or hardcoded /Users/<name> paths"
fi

# ---------------------------------------------------------------- 5. syntax checks
SYNTAX_FAIL=0
for f in $FILES; do
  [ -f "$f" ] || continue
  case "$f" in
    *.json)
      python3 -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$f" 2>/dev/null || { bad "invalid JSON: $f"; SYNTAX_FAIL=1; } ;;
    *.plist)
      if command -v plutil >/dev/null 2>&1; then
        plutil -lint "$f" >/dev/null 2>&1 || { bad "invalid plist: $f"; SYNTAX_FAIL=1; }
      fi ;;
    *.js|*.cjs|*.mjs)
      node --check "$f" >/dev/null 2>&1 || { bad "JS syntax error: $f"; SYNTAX_FAIL=1; } ;;
    *.sh)
      bash -n "$f" 2>/dev/null || { bad "shell syntax error: $f"; SYNTAX_FAIL=1; } ;;
  esac
done
[ "$SYNTAX_FAIL" = 0 ] && pass "JSON/plist/JS/shell syntax OK"

# ---------------------------------------------------------------- 6. managed.json == managed.plist
if python3 -c 'import json, plistlib, sys; assert plistlib.load(open("build/config/managed.plist","rb")) == json.load(open("build/config/managed.json", encoding="utf-8"))' 2>/dev/null; then
  pass "build/config/managed.json == managed.plist"
else
  bad "build/config/managed.json and managed.plist differ (regenerate the plist with python3 plistlib)"
fi

# ---------------------------------------------------------------- 7. template placeholders only
if python3 -c 'import json, sys; d=json.load(open("build/config/managed.json", encoding="utf-8")); sys.exit(0 if d.get("inferenceGatewayApiKey")=="YOUR_LOCAL_GATEWAY_KEY" else 1)' 2>/dev/null; then
  pass "managed.json template uses the placeholder gateway key"
else
  bad "build/config/managed.json inferenceGatewayApiKey is not the placeholder YOUR_LOCAL_GATEWAY_KEY"
fi

if [ "$fail" -gt 0 ]; then
  echo "verify: $fail check(s) failed"
  exit 1
fi
echo "verify: all checks passed"
