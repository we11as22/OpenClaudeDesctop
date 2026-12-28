#!/bin/bash
# download-sources.sh — download Electron, the Claude Code CLI (darwin + linux arm64) and the
# Cowork VM bundle (optional) into the gitignored sources/ directory, using versions derived by
# scripts/resolve-versions.sh (sources/versions.env).
#
# Usage: bash scripts/download-sources.sh [--skip-vm] [--skip-ssh] [--no-verify]
# Env:   APP_VERSION / ELECTRON_VERSION / VM_HASH / CLI_VER / CLAUDE_SSH_VERSION override versions.env.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
SKIP_VM=0; SKIP_SSH=0; VERIFY=1
for a in "$@"; do
  case "$a" in
    --skip-vm) SKIP_VM=1;;
    --skip-ssh) SKIP_SSH=1;;
    --no-verify) VERIFY=0;;
    -h|--help) sed -n '2,8p' "$0"; exit 0;;
    *) echo "download-sources: unknown option $a" >&2; exit 1;;
  esac
done

if [ ! -f sources/versions.env ]; then
  echo "download-sources: sources/versions.env missing — running scripts/resolve-versions.sh"
  bash scripts/resolve-versions.sh || true
fi
if [ -f sources/versions.env ]; then
  set -a; . sources/versions.env; set +a
fi
if [ -z "${ELECTRON_VERSION:-}" ]; then echo "download-sources: ELECTRON_VERSION is empty (run scripts/prepare-dmg.sh + scripts/resolve-versions.sh, or export it)" >&2; exit 1; fi
if [ -z "${CLI_VER:-}" ]; then echo "download-sources: CLI_VER is empty (export CLI_VER=<version pinned by the app, e.g. 2.1.355>)" >&2; exit 1; fi
if [ -z "${VM_HASH:-}" ] && [ "$SKIP_VM" = 0 ] && [ -n "${APP_VERSION:-}" ]; then
  VM_HASH="$(curl -fsSL "https://downloads.claude.ai/releases/darwin/universal/${APP_VERSION}/vm_hash" 2>/dev/null || true)"
fi

get() { # get <url> <dest>
  local url="$1" dest="$2"
  if [ -s "$dest" ]; then echo "  have $dest"; return 0; fi
  mkdir -p "$(dirname "$dest")"
  echo "  get  $dest"
  rm -f "$dest.part"
  if ! curl -fL --retry 3 --retry-delay 2 -o "$dest.part" "$url"; then
    rm -f "$dest.part"; echo "download-sources: failed $url" >&2; return 1
  fi
  mv "$dest.part" "$dest"
}

echo "download-sources: Electron ${ELECTRON_VERSION}"
ELE_ZIP="sources/electron/electron-v${ELECTRON_VERSION}-darwin-arm64.zip"
get "https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-darwin-arm64.zip" "$ELE_ZIP"
rm -rf build/electron-extracted; mkdir -p build/electron-extracted
ditto -x -k "$ELE_ZIP" build/electron-extracted
[ -d build/electron-extracted/Electron.app ] || { echo "download-sources: Electron.app missing after unzip" >&2; exit 1; }

echo "download-sources: Claude Code CLI ${CLI_VER}"
for arch in darwin-arm64 linux-arm64; do
  get "https://downloads.claude.ai/claude-code-releases/${CLI_VER}/${arch}/claude.zst" "sources/claude-code/${CLI_VER}/${arch}/claude.zst"
done

if [ "$SKIP_VM" = 0 ]; then
  if [ -n "${VM_HASH:-}" ]; then
    echo "download-sources: Cowork VM bundle ${VM_HASH}"
    for f in rootfs.img.zst vmlinuz.zst initrd.zst initrd-micro.zst; do
      get "https://downloads.claude.ai/vms/linux/arm64/${VM_HASH}/${f}" "sources/vm-bundle/${VM_HASH}/${f}"
    done
  else
    echo "download-sources: WARNING VM_HASH unknown — skipping VM bundle (pass VM_HASH=<hash> or run resolve-versions with APP_VERSION)" >&2
  fi
else
  echo "download-sources: skipping Cowork VM bundle (--skip-vm)"
fi

if [ "$SKIP_SSH" = 0 ]; then
  if [ -n "${CLAUDE_SSH_VERSION:-}" ]; then
    echo "download-sources: claude-ssh ${CLAUDE_SSH_VERSION}"
    get "https://downloads.claude.ai/claude-ssh-releases/${CLAUDE_SSH_VERSION}/darwin-arm64/claude-ssh.zst" "sources/claude-ssh/${CLAUDE_SSH_VERSION}/darwin-arm64/claude-ssh.zst"
  else
    echo "download-sources: note: CLAUDE_SSH_VERSION is unknown — skipping optional claude-ssh (export CLAUDE_SSH_VERSION=<hash> to fetch it)"
  fi
fi

if [ "$VERIFY" = 1 ] && [ -f DOWNLOADS.sha256 ]; then
  echo "download-sources: checking checksums for files listed in DOWNLOADS.sha256"
  (cd sources && shasum -a 256 -c ../DOWNLOADS.sha256 2>&1 | grep -v ': OK$' || true) | sed 's/^/  /'
  if (cd sources && shasum -a 256 -c ../DOWNLOADS.sha256 >/dev/null 2>&1); then
    echo "download-sources: checksums OK"
  else
    echo "download-sources: note: some files are not listed or differ from DOWNLOADS.sha256 (expected after a version bump; refresh DOWNLOADS.sha256 before committing)"
  fi
fi
echo "download-sources: done"
