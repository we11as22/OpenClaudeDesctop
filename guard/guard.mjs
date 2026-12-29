#!/usr/bin/env node
// guard.mjs — HTTP(S) proxy ("network guard") for Claude Desktop Local.
// Listens on 127.0.0.1:18888 (GUARD_PORT); blocked requests get 403 and a log line.
// Env: GUARD_PORT, GUARD_MODE ("allowlist" (default) or "allow-with-denylist"),
//      GUARD_ALLOW (comma-separated host[:port], *.wildcards; replaces the default
//      "127.0.0.1,localhost"; used in allowlist mode),
//      GUARD_DENY (same syntax; replaces the built-in Anthropic/telemetry deny list; used in
//      allow-with-denylist mode, where everything not on the deny list is allowed),
//      GUARD_LOG (default guard.log next to this file; off/0/none disables logging),
//      GUARD_LOG_MAX_BYTES (default 10 MiB, 0 disables rotation; rotates to <log>.1).
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.GUARD_PORT || 18888);
const LOG_RAW = String(process.env.GUARD_LOG ?? '').trim() || path.join(HERE, 'guard.log');
const LOG = /^(off|0|false|no|none|disabled)$/i.test(LOG_RAW) ? '' : LOG_RAW;
const LOG_MAX_BYTES = Math.max(0, Number(process.env.GUARD_LOG_MAX_BYTES ?? (10 * 1024 * 1024)) || 0);
const ALLOW_SPEC = (process.env.GUARD_ALLOW ?? '').trim() || '127.0.0.1,localhost';
const MODE = (process.env.GUARD_MODE ?? '').trim().toLowerCase() || 'allowlist';

// Anthropic + telemetry hosts blocked in allow-with-denylist mode (PLAN §5 deny-list).
// Only the app's own endpoints are denied: API/auth, claude.ai app backend (downloads/assets/pivot),
// updates/config, remote MCP proxy and telemetry. Public Anthropic web pages
// (www.anthropic.com, docs.anthropic.com, code.claude.com, docs/support/platform.claude.com, claude.com)
// stay reachable so web search, fetch_url and the built-in browser can open them.
// *.wildcards match the base domain and any subdomain.
const DEFAULT_DENY = [
  'api.anthropic.com', 'api-staging.anthropic.com',
  'console.anthropic.com', 'assets-proxy.anthropic.com',
  'mcp-proxy.anthropic.com', 'mcp-proxy-staging.anthropic.com',
  'claude.ai', '*.claude.ai',
  'auth.claude.com', 'releases.claude.com', 'config.claude.com',
  'microsoft365.mcp.claude.com',
  'sentry.io', '*.sentry.io', '*.ingest.sentry.io',
  'datadoghq.com', '*.datadoghq.com', 'datadoghq.eu', '*.datadoghq.eu',
  'statsig.com', '*.statsig.com', 'statsigapi.net', '*.statsigapi.net',
  'featuregates.org', '*.featuregates.org', 'featureassets.org', '*.featureassets.org',
  'growthbook.io', '*.growthbook.io',
  'storage.googleapis.com',
  'claudeusercontent.com', '*.claudeusercontent.com',
  'claudemcpcontent.com', '*.claudemcpcontent.com',
].join(',');
const DENY_SPEC = (process.env.GUARD_DENY ?? '').trim() || DEFAULT_DENY;

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('[guard] invalid GUARD_PORT:', process.env.GUARD_PORT);
  process.exit(1);
}
if (MODE !== 'allowlist' && MODE !== 'allow-with-denylist') {
  console.error('[guard] invalid GUARD_MODE:', process.env.GUARD_MODE, '(expected "allowlist" or "allow-with-denylist")');
  process.exit(1);
}

/* ---------------- policy (allowlist / denylist) ---------------- */

const isIPv6 = (h) => h.includes(':');

function normalizeHost(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  s = s.replace(/\.+$/, ''); // trailing-dot FQDN ("localhost.") must not bypass matching
  if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7); // IPv4-mapped IPv6
  return s;
}

function parseEntry(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/\/.*$/, ''); // tolerate "http://host:port/"
  let host = s;
  let port = null;
  if (s.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
    if (!m) return null;
    host = m[1];
    if (m[2] !== undefined) port = Number(m[2]);
  } else if (s.indexOf(':') > 0 && s.indexOf(':') === s.lastIndexOf(':')) {
    const i = s.indexOf(':');
    host = s.slice(0, i);
    port = Number(s.slice(i + 1));
  }
  host = normalizeHost(host);
  if (!host) return null;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
  return { host, port };
}

const RULES = ALLOW_SPEC.split(',').map(parseEntry).filter(Boolean);
const DENY_RULES = MODE === 'allow-with-denylist' ? DENY_SPEC.split(',').map(parseEntry).filter(Boolean) : [];

function hostMatches(ruleHost, host) {
  if (ruleHost.startsWith('*.')) {
    const base = ruleHost.slice(2);
    return base.length > 0 && (host === base || host.endsWith('.' + base));
  }
  return ruleHost === host;
}

function isDenied(host, port) {
  const h = normalizeHost(host);
  if (!h) return false;
  return DENY_RULES.some((r) => hostMatches(r.host, h) && (r.port === null || r.port === port));
}

function isAllowed(host, port) {
  const h = normalizeHost(host);
  if (!h) return false;
  if (MODE === 'allow-with-denylist') return !isDenied(h, port);
  return RULES.some((r) => hostMatches(r.host, h) && (r.port === null || r.port === port));
}

/* ---------------- logging ---------------- */

function fmtTarget(host, port) {
  return isIPv6(host) ? '[' + host + ']:' + port : host + ':' + port;
}

// One line per decision: "<ISO time> <method> <host:port> <allowed|denied>"
function logLine(method, host, port, verdict) {
  if (!LOG) return;
  const m = String(method || '-').replace(/[\s\r\n]+/g, ' ');
  const line = new Date().toISOString() + ' ' + m + ' ' + fmtTarget(host, port) + ' ' + verdict + '\n';
  try {
    if (LOG_MAX_BYTES > 0) {
      try {
        if (fs.statSync(LOG).size >= LOG_MAX_BYTES) {
          try { fs.unlinkSync(LOG + '.1'); } catch {}
          fs.renameSync(LOG, LOG + '.1');
        }
      } catch {}
    }
    fs.appendFileSync(LOG, line);
  } catch (e) {
    console.error('[guard] log write failed:', e.message);
  }
}

/* ---------------- helpers ---------------- */

function parseAuthority(raw, defaultPort) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let host;
  let port;
  if (s.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
    if (!m) return null;
    host = m[1];
    port = m[2] !== undefined ? Number(m[2]) : defaultPort;
  } else if (s.indexOf(':') > 0 && s.indexOf(':') === s.lastIndexOf(':')) {
    const i = s.indexOf(':');
    host = s.slice(0, i);
    port = Number(s.slice(i + 1));
  } else {
    host = s; // bare hostname or bare IPv6 literal (no port)
    port = defaultPort;
  }
  host = normalizeHost(host);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

// Absolute-form http(s):// URL from a proxy request; null if not a valid proxy target.
function parseProxyUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl || '');
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  const host = normalizeHost(u.hostname);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { url: u, protocol: u.protocol, host, port };
}

function forwardableHeaders(headers, authority, keepUpgrade) {
  const out = {};
  const tokens = String(headers.connection || '').toLowerCase().split(',').map((s) => s.trim());
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk.startsWith('proxy-') || lk === 'host') continue;
    if (!keepUpgrade) {
      if (lk === 'connection' || lk === 'transfer-encoding' || lk === 'keep-alive' || lk === 'upgrade' || lk === 'te' || lk === 'trailer') continue;
      if (tokens.includes(lk)) continue;
    }
    out[k] = v;
  }
  out.host = authority;
  return out;
}

function sendStatus(res, code, text) {
  try {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
    res.end(text);
  } catch {
    try { res.destroy(); } catch {}
  }
}

const blockedText = (host, port) =>
  'Blocked by network guard: ' + fmtTarget(host, port) +
  (MODE === 'allow-with-denylist' ? ' is on the deny list\n' : ' is not allowlisted\n');

const socketReply = (code, reason, body) =>
  'HTTP/1.1 ' + code + ' ' + reason + '\r\n' +
  'content-type: text/plain; charset=utf-8\r\n' +
  'content-length: ' + Buffer.byteLength(body) + '\r\n' +
  'connection: close\r\n\r\n' + body;

const denySocket = (socket) =>
  'HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n';

const rawHead = (statusLine, rawHeaders) => {
  let out = statusLine + '\r\n';
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) out += rawHeaders[i] + ': ' + rawHeaders[i + 1] + '\r\n';
  return out + '\r\n';
};

/* ---------------- plain HTTP ---------------- */

function forwardHttp(req, res, u, host, port) {
  const upstream = http.request({
    host,
    port,
    method: req.method,
    path: u.pathname + u.search,
    headers: forwardableHeaders(req.headers, u.host, false),
  });

  upstream.on('error', (err) => {
    sendStatus(res, 502, 'guard: upstream ' + fmtTarget(host, port) + ' error: ' + (err.code || err.message) + '\n');
  });

  upstream.on('response', (up) => {
    up.on('error', () => { try { res.destroy(); } catch {} });
    try {
      res.writeHead(up.statusCode || 502, up.headers);
    } catch {
      up.destroy();
      return;
    }
    up.pipe(res);
    res.on('close', () => { if (!up.destroyed && !res.writableEnded) up.destroy(); });
  });

  req.on('error', () => { if (!upstream.destroyed) upstream.destroy(); });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  req.on('error', () => {});
  res.on('error', () => {});
  const method = req.method || 'GET';
  const t = parseProxyUrl(req.url);
  if (!t) {
    sendStatus(res, 400, 'guard: expected an absolute http:// proxy request\n');
    return;
  }
  if (t.protocol !== 'http:') {
    logLine(method, t.host, t.port, 'denied');
    sendStatus(res, 403, 'Blocked by network guard: ' + fmtTarget(t.host, t.port) + ' (https goes through CONNECT)\n');
    return;
  }
  if (!isAllowed(t.host, t.port)) {
    logLine(method, t.host, t.port, 'denied');
    sendStatus(res, 403, blockedText(t.host, t.port));
    return;
  }
  logLine(method, t.host, t.port, 'allowed');
  forwardHttp(req, res, t.url, t.host, t.port);
});

/* ---------------- HTTPS / raw TCP via CONNECT ---------------- */

server.on('connect', (req, clientSocket, head) => {
  clientSocket.on('error', () => {});
  clientSocket.setNoDelay(true);

  const target = parseAuthority(req.url, 443);
  if (!target) {
    try { clientSocket.end(socketReply(400, 'Bad Request', 'guard: bad CONNECT target\n')); } catch {}
    return;
  }
  const { host, port } = target;

  if (!isAllowed(host, port)) {
    logLine('CONNECT', host, port, 'denied');
    try {
      clientSocket.end(denySocket());
      clientSocket.resume(); // drain whatever the client still sends so the socket closes cleanly
    } catch {}
    return;
  }
  logLine('CONNECT', host, port, 'allowed');

  let replied = false;
  const upstream = net.connect({ host, port });
  upstream.setNoDelay(true);

  const failTunnel = (code, reason) => {
    if (!upstream.destroyed) upstream.destroy();
    if (replied) {
      try { clientSocket.destroy(); } catch {}
      return;
    }
    replied = true;
    try {
      clientSocket.end(socketReply(code, reason, 'guard: upstream ' + fmtTarget(host, port) + ' unavailable\n'));
      clientSocket.resume();
    } catch {
      try { clientSocket.destroy(); } catch {}
    }
  };

  upstream.on('connect', () => {
    if (clientSocket.destroyed) {
      upstream.destroy();
      return;
    }
    replied = true;
    try {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
    } catch {
      upstream.destroy();
      clientSocket.destroy();
      return;
    }
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => failTunnel('502', 'Bad Gateway'));
  clientSocket.on('error', () => { if (!upstream.destroyed) upstream.destroy(); });
  clientSocket.on('close', () => { if (!upstream.destroyed) upstream.destroy(); });
});

/* ---------------- plain-HTTP Upgrade (e.g. ws://) ---------------- */

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const method = req.method || 'GET';
  const t = parseProxyUrl(req.url);
  if (!t) {
    try { socket.end(socketReply(400, 'Bad Request', 'guard: expected an absolute http:// proxy request\n')); } catch {}
    return;
  }
  if (t.protocol !== 'http:' || !isAllowed(t.host, t.port)) {
    logLine(method, t.host, t.port, 'denied');
    try {
      socket.end(denySocket());
      socket.resume();
    } catch {}
    return;
  }
  logLine(method, t.host, t.port, 'allowed');

  const upstream = http.request({
    host: t.host,
    port: t.port,
    method: req.method,
    path: t.url.pathname + t.url.search,
    headers: forwardableHeaders(req.headers, t.url.host, true),
  });

  socket.on('close', () => { if (!upstream.destroyed) upstream.destroy(); });

  upstream.on('error', () => {
    try {
      if (!socket.destroyed) socket.end(socketReply(502, 'Bad Gateway', 'guard: upstream ' + fmtTarget(t.host, t.port) + ' unavailable\n'));
    } catch {}
  });

  // upstream declined the upgrade: relay its ordinary HTTP response
  upstream.on('response', (up) => {
    up.on('error', () => { try { socket.destroy(); } catch {} });
    socket.on('close', () => { if (!up.destroyed) up.destroy(); });
    try {
      socket.write(rawHead('HTTP/1.1 ' + up.statusCode + ' ' + (up.statusMessage || ''), up.rawHeaders));
      up.pipe(socket);
    } catch {
      up.destroy();
      try { socket.destroy(); } catch {}
    }
  });

  upstream.on('upgrade', (up, upSocket, upHead) => {
    upSocket.on('error', () => { try { socket.destroy(); } catch {} });
    socket.on('close', () => { if (!upSocket.destroyed) upSocket.destroy(); });
    try {
      socket.write(rawHead('HTTP/1.1 101 ' + (up.statusMessage || 'Switching Protocols'), up.rawHeaders));
      if (upHead && upHead.length) socket.write(upHead);
      if (head && head.length) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
    } catch {
      try { upSocket.destroy(); } catch {}
      try { socket.destroy(); } catch {}
    }
  });

  upstream.end();
});

/* ---------------- resilience ---------------- */

// long-lived tunnels / streaming responses must not be cut by the 5-minute request timeout
server.requestTimeout = 0;

server.on('clientError', (err, socket) => {
  try {
    if (err.code === 'ECONNRESET' || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.end('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
  } catch {
    try { socket.destroy(); } catch {}
  }
});

server.on('error', (err) => {
  console.error('[guard] server error:', err.code || '', err.message);
  if (!server.listening) process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('[guard] uncaught exception (continuing):', (err && err.stack) || err);
});
process.on('unhandledRejection', (err) => {
  console.error('[guard] unhandled rejection (continuing):', (err && err.stack) || err);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.error('[guard] ' + sig + ' — shutting down');
    try { server.close(); } catch {}
    process.exit(0);
  });
}

server.listen(PORT, '127.0.0.1', () => {
  const fmt = (list) => list.map((r) => (r.port === null ? r.host : r.host + ':' + r.port)).join(', ') || '(none)';
  const policy = MODE === 'allow-with-denylist'
    ? 'mode=allow-with-denylist deny=[' + fmt(DENY_RULES) + ']'
    : 'allow=[' + fmt(RULES) + ']';
  console.error('[guard] listening on http://127.0.0.1:' + PORT + ' ' + policy + ' log=' + (LOG || 'off'));
});
