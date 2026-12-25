#!/usr/bin/env node
// Local stdio MCP server for Claude Desktop: web_search (Keenable) + fetch_url (HTML -> text).
// JSON-RPC 2.0, newline-delimited on stdin/stdout. Never writes logs to stdout.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG = process.env.SEARCH_MCP_LOG || path.join(DIR, 'search-mcp.log');
const VERSION = '1.0.0';
const SERVER_NAME = 'localsearch';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2024-11-05';

const KEENABLE_KEY = (process.env.KEENABLE_API_KEY || '').trim();
const KEENABLE_URL = process.env.KEENABLE_URL || (KEENABLE_KEY ? 'https://api.keenable.ai/v1/search' : 'https://api.keenable.ai/v1/search/public');
const KEENABLE_TITLE = process.env.KEENABLE_TITLE || 'ClaudeDesktopLocal';
const SHIM_URL = (process.env.SEARCH_SHIM_URL || '').trim(); // optional: http://127.0.0.1:8099/search
const SEARCH_TIMEOUT_MS = Number(process.env.SEARCH_TIMEOUT_MS || 15000);
const MAX_RESULTS = Math.min(10, Math.max(1, Number(process.env.SEARCH_MAX_RESULTS || 10)));
const MAX_TITLE = 200;
const MAX_SNIPPET = 600;

const FETCH_TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_MS || 15000);
const MAX_FETCH_BYTES = Number(process.env.FETCH_MAX_BYTES || 2 * 1024 * 1024);
const MAX_TEXT_CHARS = Number(process.env.FETCH_MAX_CHARS || 20000);

function log(...args) {
  const line = new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
  try { process.stderr.write(line + '\n'); } catch {}
}
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '\u2026' : s);
const flatten = (v, n) => {
  if (typeof v !== 'string') return '';
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, '') + ' \u2026';
};
const errMsg = (e) => String((e && e.message) || e).slice(0, 400);

// ---------- web_search ----------
async function keenableSearch(query, maxResults, signal) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Keenable-Title': KEENABLE_TITLE };
  if (KEENABLE_KEY) headers['X-API-Key'] = KEENABLE_KEY;
  const r = await fetch(KEENABLE_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, max_results: maxResults }),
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
    out.push({ title, url, text, snippet: text });
    if (out.length >= maxResults) break;
  }
  return out;
}

async function shimSearch(query, maxResults, signal) {
  const r = await fetch(SHIM_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ q: query, max_results: maxResults }),
    signal,
  });
  const raw = await r.text();
  let body;
  try { body = JSON.parse(raw); } catch { throw new Error('search shim returned invalid JSON (HTTP ' + r.status + ')'); }
  if (!r.ok || body.error) throw new Error('search shim: ' + (body.error || 'HTTP ' + r.status));
  return Array.isArray(body.results) ? body.results.slice(0, maxResults) : [];
}

async function runWebSearch(args) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) return toolError('web_search: "query" must be a non-empty string');
  let count = Number.isFinite(Number(args.count)) ? Math.trunc(Number(args.count)) : MAX_RESULTS;
  count = Math.min(10, Math.max(1, count || MAX_RESULTS));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), SEARCH_TIMEOUT_MS);
  try {
    let results;
    if (SHIM_URL) {
      try {
        results = await shimSearch(query, count, ac.signal);
      } catch (e) {
        if (ac.signal.aborted) throw e;
        log('SHIM_ERR fallback=keenable', errMsg(e));
        results = await keenableSearch(query, count, ac.signal);
      }
    } else {
      results = await keenableSearch(query, count, ac.signal);
    }
    log('web_search OK', JSON.stringify(clip(query, 80)), 'results=' + results.length, 'count=' + count);
    return { content: [{ type: 'text', text: JSON.stringify(results) }] };
  } catch (e) {
    const msg = ac.signal.aborted ? 'search timed out after ' + SEARCH_TIMEOUT_MS + 'ms' : errMsg(e);
    log('web_search ERR', JSON.stringify(clip(query, 80)), msg);
    return toolError('web_search failed: ' + msg);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- fetch_url ----------
function decodeEntities(s) {
  const named = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', rsquo: '\u2019', lsquo: '\u2018', ldquo: '\u201c', rdquo: '\u201d', copy: '\u00a9' };
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return ' '; }
      }
      return ' ';
    }
    const v = named[name];
    return typeof v === 'string' ? v : m;
  });
}

function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|template|svg|canvas|iframe|object)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ');
  s = s.replace(/<\/?(br|hr)\b[^>]*>/gi, '\n');
  s = s.replace(/<\/?(p|div|section|article|main|header|footer|aside|nav|li|ul|ol|tr|table|thead|tbody|h[1-6]|blockquote|pre|figure|figcaption|form|fieldset|dt|dd)\b[^>]*>/gi, '\n');
  s = s.replace(/<\/?t[dh]\b[^>]*>/gi, '\t');
  s = s.replace(/<[^>]*>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t\f\r]+/g, ' ').trim())
    .join('\n');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

function looksLikeHtml(contentType, text) {
  if (/html|xml/i.test(contentType || '')) return true;
  return /^\s*<(!doctype|html|head|body|div|p|article|main|table)\b/i.test(text.slice(0, 512));
}

async function runFetchUrl(args) {
  const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
  if (!rawUrl) return toolError('fetch_url: "url" must be a non-empty string');
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return toolError('fetch_url: invalid URL: ' + clip(rawUrl, 120)); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return toolError('fetch_url: only http:// and https:// URLs are supported');
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(parsed.href, {
      redirect: 'follow',
      signal: ac.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) localsearch-mcp/' + VERSION + ' Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5',
        'Accept-Language': 'en-US,en;q=0.8',
      },
    });
    const contentType = r.headers.get('content-type') || '';
    if (r.body && typeof r.body.getReader === 'function') {
      const reader = r.body.getReader();
      const chunks = [];
      let size = 0;
      let capped = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const room = MAX_FETCH_BYTES - size;
          if (room <= 0) { capped = true; break; }
          if (value.length > room) {
            chunks.push(value.subarray(0, room));
            size += room;
            capped = true;
            break;
          }
          chunks.push(value);
          size += value.length;
        }
      } finally {
        if (capped) { try { await reader.cancel(); } catch {} }
      }
      if (!r.ok) {
        log('fetch_url HTTP', r.status, parsed.href);
        return toolError('fetch_url: HTTP ' + r.status + (r.statusText ? ' ' + r.statusText : '') + ' for ' + parsed.href);
      }
      let text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
      let out = looksLikeHtml(contentType, text) ? htmlToText(text) : text.trim();
      out = out.replace(/\u0000/g, '');
      const cut = out.length > MAX_TEXT_CHARS;
      if (cut) out = out.slice(0, MAX_TEXT_CHARS).replace(/\s+\S*$/, '') + '\n\u2026[truncated at ' + MAX_TEXT_CHARS + ' chars]';
      if (!out) out = '(empty response body)';
      log('fetch_url OK', r.status, parsed.href, 'chars=' + out.length, 'bytes=' + size, capped ? 'capped' : '');
      return { content: [{ type: 'text', text: out }] };
    }
    const text = (await r.text()).slice(0, MAX_FETCH_BYTES);
    if (!r.ok) {
      log('fetch_url HTTP', r.status, parsed.href);
      return toolError('fetch_url: HTTP ' + r.status + (r.statusText ? ' ' + r.statusText : '') + ' for ' + parsed.href);
    }
    let out = looksLikeHtml(contentType, text) ? htmlToText(text) : text.trim();
    if (out.length > MAX_TEXT_CHARS) out = out.slice(0, MAX_TEXT_CHARS) + '\n\u2026[truncated at ' + MAX_TEXT_CHARS + ' chars]';
    if (!out) out = '(empty response body)';
    log('fetch_url OK', r.status, parsed.href, 'chars=' + out.length);
    return { content: [{ type: 'text', text: out }] };
  } catch (e) {
    const msg = ac.signal.aborted ? 'timed out after ' + FETCH_TIMEOUT_MS + 'ms' : errMsg(e);
    log('fetch_url ERR', parsed.href, msg);
    return toolError('fetch_url failed: ' + msg);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- MCP plumbing ----------
function toolError(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

const TOOLS = [
  {
    name: 'web_search',
    description: 'Search the web with a query and return a JSON list of results ({title, url, text, snippet}).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The search query.' },
        count: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum number of results (1-10, default 10).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'fetch_url',
    description: 'Fetch an http(s) URL and return its readable text (HTML is stripped to plain text, up to about 20,000 characters).',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Absolute http:// or https:// URL to fetch.' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
];

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, data) => {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error };
};

async function handleRequest(msg) {
  const method = typeof msg.method === 'string' ? msg.method : '';
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL;
      log('initialize', 'client=' + JSON.stringify(clip(String((params.clientInfo && params.clientInfo.name) || ''), 60)), 'protocol=' + protocolVersion);
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: VERSION },
        instructions: 'Local web tools: web_search returns web results as JSON; fetch_url returns readable page text.',
      });
    }
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      log('tools/list', 'tools=' + TOOLS.length);
      return rpcResult(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      log('tools/call', JSON.stringify(name));
      if (name === 'web_search') return rpcResult(msg.id, await runWebSearch(args));
      if (name === 'fetch_url') return rpcResult(msg.id, await runFetchUrl(args));
      return rpcError(msg.id, -32602, 'Unknown tool: ' + (name || '(missing)'));
    }
    case 'resources/list':
      return rpcResult(msg.id, { resources: [] });
    case 'prompts/list':
      return rpcResult(msg.id, { prompts: [] });
    default:
      return rpcError(msg.id, -32601, 'Method not found: ' + (method || '(missing)'));
  }
}

async function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    log('parse error');
    return rpcError(null, -32700, 'Parse error');
  }
  if (Array.isArray(msg)) {
    if (msg.length === 0) return rpcError(null, -32600, 'Invalid Request');
    const responses = [];
    for (const item of msg) {
      const r = await handleMessage(item);
      if (r) responses.push(r);
    }
    return responses.length ? responses : null;
  }
  return handleMessage(msg);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return rpcError(null, -32600, 'Invalid Request');
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const isNotification = !hasId;
  if (typeof msg.method !== 'string') {
    if (isNotification) return null;
    return rpcError(msg.id, -32600, 'Invalid Request');
  }
  if (isNotification) {
    // notifications/initialized, notifications/cancelled, etc. — no response.
    return null;
  }
  try {
    return await handleRequest(msg);
  } catch (e) {
    log('handler ERR', msg.method, errMsg(e));
    return rpcError(msg.id, -32603, 'Internal error: ' + errMsg(e));
  }
}

function send(obj) {
  if (!obj) return;
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch (e) { log('stdout ERR', errMsg(e)); }
}

process.on('uncaughtException', (e) => log('UNCAUGHT', errMsg(e)));
process.on('unhandledRejection', (e) => log('UNHANDLED_REJECTION', errMsg(e)));
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  // Serialize request handling so responses never interleave on stdout.
  queue = queue.then(async () => {
    const resp = await handleLine(line);
    if (resp) send(resp);
  }).catch((e) => log('queue ERR', errMsg(e)));
});
rl.on('close', () => {
  queue.finally(() => process.exit(0));
});
log('search-mcp started pid=' + process.pid, 'search=' + (SHIM_URL ? 'shim:' + SHIM_URL + '->keenable' : 'keenable'), 'node=' + process.version);
