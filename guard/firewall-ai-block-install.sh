#!/bin/bash
# Installs the OAP pf firewall: blocks direct (non-utun) outbound traffic to OpenAI/Grok API hosts' IPs.
set -euo pipefail
BASE="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$BASE/guard/firewall-ai-block.mjs"
LIB="/usr/local/libexec/oap-ai-firewall.mjs"
PLIST="/Library/LaunchDaemons/local.oap.ai-firewall.plist"
ANCHOR="/etc/pf.anchors/oap-ai-block"
PF="/etc/pf.conf"

mkdir -p /usr/local/libexec /etc/pf.anchors /var/run
cp "$SRC" "$LIB"
chown root:wheel "$LIB"; chmod 755 "$LIB"

if [ ! -f "$ANCHOR" ]; then
  # Fail-closed initial anchor: no pass rule until the daemon detects the default-route tunnel interface.
  printf 'table <oap_ai_v4> persist\ntable <oap_ai_v6> persist\nblock drop out quick inet to <oap_ai_v4>\nblock drop out quick inet6 to <oap_ai_v6>\n' > "$ANCHOR"
fi
chown root:wheel "$ANCHOR"; chmod 644 "$ANCHOR"

if ! grep -q 'oap/ai-block' "$PF"; then
  cp "$PF" "$PF.oap-backup"
  /usr/bin/awk 'BEGIN{done=0} { if(!done && index($0, "anchor \"com.apple/*\"")==1){ print "anchor \"oap/ai-block\""; print "load anchor \"oap/ai-block\" from \"/etc/pf.anchors/oap-ai-block\""; done=1 } print }' "$PF" > /tmp/pf.conf.oap.new
  cp /tmp/pf.conf.oap.new "$PF"
  chown root:wheel "$PF"; chmod 644 "$PF"
fi

cat > "$PLIST" <<'PLISTEOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.oap.ai-firewall</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/usr/local/libexec/oap-ai-firewall.mjs</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>/var/log/oap-ai-firewall.log</string>
  <key>StandardErrorPath</key><string>/var/log/oap-ai-firewall.log</string>
</dict>
</plist>
PLISTEOF
chown root:wheel "$PLIST"; chmod 644 "$PLIST"

launchctl bootout system/local.oap.ai-firewall 2>/dev/null || true
launchctl enable system/local.oap.ai-firewall 2>/dev/null || true
launchctl bootstrap system "$PLIST"
launchctl kickstart -k system/local.oap.ai-firewall 2>/dev/null || true

/opt/homebrew/bin/node "$LIB" || true
sleep 1
echo "=== pf status ==="
/sbin/pfctl -s info | head -4
echo "=== rules (oap/ai-block) ==="
/sbin/pfctl -a oap/ai-block -s rules | head -20
echo "=== table v4 ==="
/sbin/pfctl -a oap/ai-block -t oap_ai_v4 -T show | head -12
echo "=== table v6 ==="
/sbin/pfctl -a oap/ai-block -t oap_ai_v6 -T show | head -12
echo "=== pf.conf tail ==="
grep -n "oap/ai-block\\|com.apple" "$PF" | head -8
echo "=== log tail ==="
tail -5 /var/log/oap-ai-firewall.log 2>/dev/null || true
