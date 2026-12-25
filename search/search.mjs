// Local Claude Desktop websearch shim: POST /search {q} -> Keenable -> {results:[{title,url,text,snippet}]}
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SEARCH_PORT || 8099);
const HOST = '127.0.0.1';
const LOG = process.env.SEARCH_LOG || path.join(DIR, 'search.log');
const KEENABLE_KEY = (process.env.KEENABLE_API_KEY || '').trim();
const KEENABLE_URL = KEENABLE_KEY ? 'https://api.keenable.ai/v1/search' : 'https://api.keenable.ai/v1/search/public';
const KEENABLE_TITLE = process.env.KEENABLE_TITLE || 'ClaudeDesktopLocal';
const TIMEOUT_MS = Number(process.env.SEARCH_TIMEOUT_MS || 10000);
const MAX_RESULTS = Math.min(10, Math.max(1, Number(process.env.SEARCH_MAX_RESULTS || 10)));
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TITLE = 200;   // desktop caps title at 200 chars
const MAX_SNIPPET = 600; // desktop caps snippet at 600 chars

const log = (...a) => {
  const line = new Date().toISOString() + ' ' + a.join(' ');
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
  console.log(line);
};
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '\u2026' : s);
const flatten = (v, n) => {
  if (typeof v !== 'string') return '';
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, '') + ' \u2026';
};
function json(res, code, obj) {
  if (res.headersSent) return;
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function keenableSearch(q, signal) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Keenable-Title': KEENABLE_TITLE };
  if (KEENABLE_KEY) headers['X-API-Key'] = KEENABLE_KEY;
  const r = await fetch(KEENABLE_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query: q, max_results: MAX_RESULTS }),
    signal,
  });
  const raw = await r.text();
  if (!r.ok) {
    let detail = flatten(raw, 200);
    if (KEENABLE_KEY) detail = detail.split(KEENABLE_KEY).join('[redacted]');
    throw new Error('Keenable HTTP ' + r.status + (detail ? ': ' + detail : ''));
  }
  let body;
  try { body = JSON.parse(raw); } catch { throw new Error('Keenable returned invalid JSON'); }
  const list = Array.isArray(body && body.results) ? body.results : [];
  const out = [];
  for (const item of list) {
    const rec = item || {};
    const url = typeof rec.url === 'string' ? rec.url.trim() : '';
    if (!url) continue;
    const title = flatten(rec.title, MAX_TITLE) || clip(url, MAX_TITLE);
    const text = flatten(rec.snippet, MAX_SNIPPET) || flatten(rec.description, MAX_SNIPPET);
    // Desktop's custom provider reads title/url/snippet; keep text as the documented alias.
    out.push({ title, url, text, snippet: text });
    if (out.length >= MAX_RESULTS) break;
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS' });
      return res.end();
    }
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return json(res, 200, { ok: true, provider: 'keenable', keyed: !!KEENABLE_KEY, port: PORT });
    }
    if (req.method !== 'POST' || (url.pathname !== '/search' && url.pathname !== '/')) {
      log('404', req.method, url.pathname);
      return json(res, 404, { error: 'not found: ' + url.pathname, results: [] });
    }
    let rawBody;
    try { rawBody = await readBody(req); } catch (e) {
      log('BADBODY', String((e && e.message) || e));
      return json(res, 413, { error: 'request body too large or unreadable', results: [] });
    }
    let parsed;
    try { parsed = JSON.parse(rawBody || '{}'); } catch {
      log('400', 'invalid JSON body');
      return json(res, 400, { error: 'invalid JSON body', results: [] });
    }
    const q = typeof parsed.q === 'string' ? parsed.q.trim()
      : typeof parsed.query === 'string' ? parsed.query.trim() : '';
    if (!q) {
      log('400', 'missing q');
      return json(res, 400, { error: 'missing "q" (non-empty string)', results: [] });
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    let results = [];
    let error;
    try {
      results = await keenableSearch(q, ac.signal);
    } catch (e) {
      error = ac.signal.aborted ? 'upstream timeout after ' + TIMEOUT_MS + 'ms' : String((e && e.message) || e).slice(0, 300);
    } finally {
      clearTimeout(timer);
    }
    const ms = Date.now() - t0;
    if (error) {
      log('ERR', JSON.stringify(clip(q, 80)), error, ms + 'ms');
      return json(res, 200, { results: [], error });
    }
    log('OK', JSON.stringify(clip(q, 80)), 'results=' + results.length, ms + 'ms');
    return json(res, 200, { results });
  } catch (e) {
    log('HANDLER_ERR', String((e && e.message) || e).slice(0, 300));
    return json(res, 500, { error: 'internal error', results: [] });
  }
});

server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
});
server.on('error', (e) => {
  log('SERVER_ERR', String((e && e.message) || e));
  process.exit(1);
});

process.on('uncaughtException', (e) => log('UNCAUGHT', String((e && e.stack) || e).slice(0, 500)));
process.on('unhandledRejection', (e) => log('UNHANDLED_REJECTION', String((e && e.stack) || e).slice(0, 500)));
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('STOP', sig);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}

server.listen(PORT, HOST, () => {
  log('websearch shim (keenable, ' + (KEENABLE_KEY ? 'keyed' : 'keyless') + ') listening on http://' + HOST + ':' + PORT + '/search');
});
