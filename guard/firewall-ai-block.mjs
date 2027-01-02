import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

// OpenAI / ChatGPT / Codex CLI + xAI / Grok Bot / Grok Build endpoints discovered in installed apps
// (ChatGPT 26.1218.102019, Codex CLI binary, Grok Bot/Build app.asar and out/main.js, 2026-12-29).
// Provider-owned hosts only; third-party telemetry/payment/Cursor endpoints are intentionally omitted.
const HOSTS = [
  'openai.com', 'www.openai.com', 'api.openai.com', 'ae.api.openai.com', 'eu.api.openai.com', 'us.api.openai.com',
  'mtls.api.openai.com', 'codex-portals.api.openai.com', 'gov.api.openai.com', 'auth.openai.com', 'auth0.openai.com',
  'login.openai.com', 'api.openai.org', 'auth.api.openai.org', 'platform.api.openai.org', 'platform.openai.com',
  'help.openai.com', 'releases.openai.com', 'pay.openai.com', 'cdn.platform.openai.com',
  'chat.openai.com', 'chatgpt.com', 'www.chatgpt.com', 'api.chatgpt.com', 'ab.chatgpt.com', 'ws.chatgpt.com',
  'gov.chatgpt.com', 'codex-cloud-backend.chatgpt.com', 'codex-cloud-environments.chatgpt.com', 'chatgpt-staging.com',
  'ios.chat.openai.com', 'android.chat.openai.com', 'oaistatic.com', 'cdn.oaistatic.com', 'persistent.oaistatic.com',
  'updates.oaistatic.com', 'oaiusercontent.com', 'files.oaiusercontent.com', 'web-sandbox.oaiusercontent.com',
  'staging-web-sandbox.oaiusercontent.com', 'sora.com', 'www.sora.com', 'cdn.sora.com',
  'statsigcdn.openai.com', 'api.oaistatsig.com',
  'cdn.openai.com', 'oaisidekickupdates.blob.core.windows.net',
  'api.grok.com', 'connectors-gateway.grok.com', 'grok.com', 'www.grok.com', 'docs.grok.com', 'status.grok.com',
  'assets.grok.com', 'grok.x.ai', 'api.x.ai', 'x.ai', 'www.x.ai', 'auth.x.ai', 'accounts.x.ai', 'console.x.ai',
  'docs.x.ai', 'status.x.ai',
  'chat.x.com', 'lite.x.com', 'api.x.com', 'api.twitter.com', 'twitter.com', 'www.x.com', 'mobile.x.com',
  'mobile.twitter.com', 'ads-api.x.com', 'mcp.money.x.com', 'mcp.money-dev.x.com', 'grok.x.com',
];
// Non-Cloudflare provider-owned hosts (Microsoft Azure); resolved only via trusted DNS and public-IP checked.
const NON_CF_HOSTS = new Set(['cdn.openai.com', 'oaisidekickupdates.blob.core.windows.net']);
const TRUSTED_DNS = ['1.1.1.1', '8.8.8.8'];
const ANCHOR = '/etc/pf.anchors/oap-ai-block';
const LOG = '/var/log/oap-ai-firewall.log';
const T_ANCHOR = 'oap/ai-block';
const log = (...a) => { try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + a.join(' ') + '\n'); } catch {} };
const pf = (args) => execFileSync('/sbin/pfctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Only accept IPs inside Cloudflare ranges (OpenAI/auth.openai.com and xAI API are behind Cloudflare).
// This protects the table from poisoned DNS answers when the VPN is off; old valid IPs are kept (union).
const CF4 = ['104.16.0.0/13','104.24.0.0/14','172.64.0.0/13','162.158.0.0/15','162.159.0.0/16','173.245.48.0/20','103.21.244.0/22','103.22.200.0/22','103.31.4.0/22','141.101.64.0/18','108.162.192.0/18','190.93.240.0/20','188.114.96.0/20','197.234.240.0/22','198.41.128.0/17','131.0.72.0/22'];
const CF6 = ['2606:4700::/32','2400:cb00::/32','2803:f800::/32','2405:b500::/32','2405:8100::/32','2a06:98c0::/29','2c0f:f248::/32'];

function ip4num(s) { const p = s.split('.').map(Number); if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null; return (((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3]) >>> 0; }
function inCidr4(ip, cidr) { const [net, bits] = cidr.split('/'); const a = ip4num(ip), b = ip4num(net); if (a === null || b === null) return false; const mask = bits >= 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0; return (a & mask) === (b & mask); }
function inCidr6(ip, cidr) {
  try {
    const [net, bitsStr] = cidr.split('/');
    const bits = Number(bitsStr);
    const parse = (s) => {
      if (!s.includes(':')) return null;
      let [a, b] = s.split('::');
      const head = a ? a.split(':') : [];
      const tail = b !== undefined ? (b ? b.split(':') : []) : [];
      const fill = b !== undefined ? 8 - head.length - tail.length : 0;
      const parts = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail];
      if (parts.length !== 8 || parts.some((x) => !/^[0-9a-fA-F]{1,4}$/.test(x))) return null;
      let v = 0n; for (const p of parts) v = (v << 16n) | BigInt(parseInt(p, 16));
      return v;
    };
    const a = parse(ip), b = parse(net);
    if (a === null || b === null) return false;
    const shift = BigInt(128 - bits);
    return (a >> shift) === (b >> shift);
  } catch { return false; }
}
function isAllowed4(ip) { return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && CF4.some((c) => inCidr4(ip, c)); }
function isAllowed6(ip) { return ip.includes(':') && CF6.some((c) => inCidr6(ip, c)); }

function isPublic4(ip) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const p = ip.split('.').map(Number);
  if (p.some((x) => x < 0 || x > 255)) return false;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}
function isPublic6(ip) {
  if (!ip.includes(':')) return false;
  const low = ip.toLowerCase();
  if (low === '::' || low === '::1' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('ff')) return false;
  return true;
}

function dig(host, type, server) {
  const args = ['+short', '+time=3', '+tries=1'];
  if (server) args.push('@' + server);
  args.push(host, type);
  try {
    const out = execFileSync('/usr/bin/dig', args, { encoding: 'utf8', timeout: 8000 });
    return out.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}
function trustedResolve(host, type) {
  const out = new Set();
  for (const s of TRUSTED_DNS) {
    for (const ip of dig(host, type, s)) { if (type === 'A' ? isPublic4(ip) : isPublic6(ip)) out.add(ip); }
    if (out.size) break;
  }
  return [...out];
}
function cfResolve(host, type) {
  const out = new Set();
  for (const ip of trustedResolve(host, type)) out.add(ip);
  for (const ip of dig(host, type)) out.add(ip);
  return [...out];
}

// The only interface allowed out to OpenAI/xAI IPs: the one currently carrying the default route,
// and only when it is a utunN tunnel (the full-tunnel personal VPN, e.g. Happ). Corporate VPN
// interfaces (split routes, no default) and Wi-Fi/Ethernet are never allowed. No tunnel default
// route -> no pass rule at all (fail-closed).
function defaultRouteIface() {
  try {
    const out = execFileSync('/sbin/route', ['-n', 'get', 'default'], { encoding: 'utf8', timeout: 5000 });
    const m = out.match(/^\s*interface:\s*(\S+)/m);
    return m ? m[1] : null;
  } catch { return null; }
}
function tunnelIface(iface) { return typeof iface === 'string' && /^utun\d+$/.test(iface) ? iface : null; }
function buildAnchor(iface) {
  const lines = ['table <oap_ai_v4> persist', 'table <oap_ai_v6> persist'];
  const tun = tunnelIface(iface);
  if (tun) {
    lines.push('pass out quick on ' + tun + ' inet to <oap_ai_v4>');
    lines.push('pass out quick on ' + tun + ' inet6 to <oap_ai_v6>');
  }
  lines.push('block drop out quick inet to <oap_ai_v4>');
  lines.push('block drop out quick inet6 to <oap_ai_v6>');
  return lines.join('\n') + '\n';
}
function tableShow(name) {
  try { return pf(['-a', T_ANCHOR, '-t', name, '-T', 'show']).split(/\s+/).map((s) => s.trim()).filter(Boolean); }
  catch { return []; }
}
function tableReplace(name, ips) {
  const f = '/var/run/oap-ai-' + (name.endsWith('v6') ? 'v6' : 'v4') + '.txt';
  fs.writeFileSync(f, ips.join('\n') + '\n');
  pf(['-a', T_ANCHOR, '-t', name, '-T', 'replace', '-f', f]);
}

async function main() {
  const v4 = new Set(), v6 = new Set(), noncf4 = new Set(), noncf6 = new Set();
  for (const h of HOSTS) {
    if (NON_CF_HOSTS.has(h)) {
      for (const ip of trustedResolve(h, 'A')) { if (isPublic4(ip)) { v4.add(ip); noncf4.add(ip); } }
      for (const ip of trustedResolve(h, 'AAAA')) { if (isPublic6(ip)) { v6.add(ip); noncf6.add(ip); } }
    } else {
      for (const ip of cfResolve(h, 'A')) if (isAllowed4(ip)) v4.add(ip);
      for (const ip of cfResolve(h, 'AAAA')) if (isAllowed6(ip)) v6.add(ip);
    }
  }
  const iface = defaultRouteIface();
  const tun = tunnelIface(iface);
  const anchorText = buildAnchor(iface);
  if (process.env.OAP_AI_FIREWALL_DRY_RUN === '1') {
    console.log(JSON.stringify({ v4: [...v4].sort(), v6: [...v6].sort(), noncf_v4: [...noncf4].sort(), noncf_v6: [...noncf6].sort(), default_iface: iface, pass_iface: tun, anchor: anchorText }, null, 2));
    return;
  }
  let old = '';
  try { old = fs.readFileSync(ANCHOR, 'utf8'); } catch {}
  if (old !== anchorText) {
    fs.writeFileSync(ANCHOR, anchorText, { mode: 0o644 });
    try { fs.chmodSync(ANCHOR, 0o644); } catch {}
    log('anchor updated pass_iface=' + (tun || 'none') + ' default_iface=' + (iface || 'none') + (tun ? '' : ' (fail-closed)'));
  }
  let info = '';
  try { info = pf(['-s', 'info']); } catch (e) { log('pfctl -s info failed', String(e.stderr || e.message)); }
  if (!/Status:\s*Enabled/i.test(info)) { try { pf(['-E']); log('pf enabled'); } catch (e) { log('pfctl -E failed', String(e.stderr || e.message)); } }
  let rules = '';
  try { rules = pf(['-a', T_ANCHOR, '-s', 'rules']); } catch {}
  if (!/oap_ai_v4/.test(rules)) {
    try { pf(['-f', '/etc/pf.conf']); log('loaded /etc/pf.conf'); } catch (e) { log('pfctl -f pf.conf failed', String(e.stderr || e.message)); }
  }
  try { pf(['-a', T_ANCHOR, '-f', ANCHOR]); } catch (e) { log('anchor load failed', String(e.stderr || e.message)); }
  const cur4 = new Set(tableShow('oap_ai_v4')), cur6 = new Set(tableShow('oap_ai_v6'));
  const next4 = new Set([...cur4, ...v4]), next6 = new Set([...cur6, ...v6]);
  if (next4.size !== cur4.size) { try { tableReplace('oap_ai_v4', [...next4]); } catch (e) { log('table v4 replace failed', String(e.stderr || e.message)); } }
  if (next6.size !== cur6.size) { try { tableReplace('oap_ai_v6', [...next6]); } catch (e) { log('table v6 replace failed', String(e.stderr || e.message)); } }
  log('ok pass_iface=' + (tun || 'none') + ' resolved_v4=' + v4.size + ' resolved_v6=' + v6.size + ' noncf_v4=' + noncf4.size + ' noncf_v6=' + noncf6.size + ' new_v4=' + (next4.size - cur4.size) + ' new_v6=' + (next6.size - cur6.size) + ' table_v4=' + next4.size + ' table_v6=' + next6.size);
}
main().catch((e) => { log('FATAL', String(e && e.stack || e)); process.exit(1); });
