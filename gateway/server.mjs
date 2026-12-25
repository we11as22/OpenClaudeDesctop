// Local Anthropic-compatible gateway with per-provider routing + GEO GUARD (Claude Desktop Local)
// Routes (requested model -> provider -> upstream model) and per-provider blockedCountries come from providers.json.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const LOG = process.env.GATEWAY_LOG || path.join(DIR, 'gateway.log');
const KEYS_FILE = process.env.KEYS_FILE || path.join(DIR, 'keys.env');
const CONFIG_FILE = process.env.PROVIDERS_FILE || path.join(DIR, 'providers.json');
const log = (...a) => { const line = new Date().toISOString() + ' ' + a.join(' '); try { fs.appendFileSync(LOG, line + '\n'); } catch {} console.log(line); };

function loadKeys() {
  const out = {};
  try { for (const line of fs.readFileSync(KEYS_FILE, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '').trim(); } } catch {}
  return out;
}
const keys = () => ({ ...loadKeys(), ...process.env });

function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }
const errBody = (type, message) => ({ type: 'error', error: { type, message } });
const short = (v, n = 200) => String(v == null ? '' : (v.message || v)).replace(/\s+/g, ' ').slice(0, n);

// ---------- routing config (providers.json, hot-reloaded when the file's mtime changes) ----------
const BUILTIN_CONFIG = {
  geo: { endpoint: 'https://ipinfo.io/json', cacheTtlSec: 300, timeoutMs: 4000 },
  defaultRoute: 'claude-sonnet-5',
  providers: { minimax: { displayName: 'MiniMax', baseUrl: 'https://api.minimax.io/anthropic', apiKeyEnv: 'MINIMAX_API_KEY', blockedCountries: [] } },
  routes: { 'claude-sonnet-5': { provider: 'minimax', upstreamModel: 'MiniMax-M4' } },
};

function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  cfg.geo = { endpoint: 'https://ipinfo.io/json', cacheTtlSec: 300, timeoutMs: 4000, ...(cfg.geo || {}) };
  cfg.providers = cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : {};
  cfg.routes = cfg.routes && typeof cfg.routes === 'object' ? cfg.routes : {};
  for (const [id, p] of Object.entries(cfg.providers)) {
    p.id = id;
    p.baseUrl = String(p.baseUrl || '').replace(/\/+$/, '');
    p.blockedCountries = (Array.isArray(p.blockedCountries) ? p.blockedCountries : []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  }
  for (const [id, r] of Object.entries(cfg.routes)) { r.id = id; r.provider = String(r.provider || 'minimax'); if (!r.upstreamModel) r.upstreamModel = id; }
  if (!cfg.defaultRoute || !cfg.routes[cfg.defaultRoute]) {
    cfg.defaultRoute = cfg.routes['claude-sonnet-5'] ? 'claude-sonnet-5' : (Object.keys(cfg.routes)[0] || 'claude-sonnet-5');
  }
  return cfg;
}

let cfgCache = { mtimeMs: -1, cfg: null };
function getConfig() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(CONFIG_FILE).mtimeMs; } catch { mtimeMs = 0; }
  if (cfgCache.cfg && mtimeMs === cfgCache.mtimeMs && mtimeMs !== 0) return cfgCache.cfg;
  let cfg, source = 'file';
  if (!mtimeMs) {
    cfg = structuredClone(BUILTIN_CONFIG); source = 'builtin(no providers.json)';
  } else {
    try { cfg = normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); }
    catch (e) {
      log('CFG-ERR', CONFIG_FILE, short(e));
      if (cfgCache.cfg) return cfgCache.cfg; // keep last good config
      cfg = structuredClone(BUILTIN_CONFIG); source = 'builtin(bad providers.json)';
    }
  }
  // env overrides kept from the pre-routing gateway (MiniMax only)
  if (process.env.MINIMAX_ANTHROPIC_BASE && cfg.providers.minimax) cfg.providers.minimax.baseUrl = process.env.MINIMAX_ANTHROPIC_BASE.replace(/\/+$/, '');
  if (process.env.MINIMAX_MODEL) for (const r of Object.values(cfg.routes)) if (r.provider === 'minimax') r.upstreamModel = process.env.MINIMAX_MODEL;
  if (!cfgCache.cfg || cfgCache.mtimeMs !== mtimeMs) log('CFG', 'loaded routes=[' + Object.values(cfg.routes).map((r) => r.id + '->' + r.provider + '/' + r.upstreamModel).join(', ') + '] default=' + cfg.defaultRoute + ' source=' + source);
  cfgCache = { mtimeMs, cfg };
  return cfg;
}

function resolveRoute(cfg, model) {
  if (model && cfg.routes[model]) return { routeId: model, route: cfg.routes[model], fallback: false };
  // 1M-context picker variants name the route as "<model>[1m]" (e.g. claude-sonnet-5[1m]): route on the base ID.
  const bare = typeof model === 'string' ? model.replace(/\[1m\]\s*$/i, '').trim() : '';
  if (bare && cfg.routes[bare]) return { routeId: bare, route: cfg.routes[bare], fallback: false };
  const id = cfg.defaultRoute;
  return { routeId: id, route: cfg.routes[id] || null, fallback: true };
}

// ---------- GEO GUARD ----------
// Exit IP is resolved with the same plain fetch() (same process env / proxy / CA) that upstream calls use.
// Cache: one entry { ip, country, ts, endpoint } shared by all blocked-list providers; TTL = geo.cacheTtlSec.
let geoCache = null;

async function detectGeo(cfg) {
  const mock = (process.env.GEO_GUARD_MOCK_COUNTRY || '').trim().toUpperCase();
  if (mock) return { ip: 'mock', country: mock, ts: Date.now(), cached: false, source: 'mock' };
  const g = cfg.geo || {};
  const ttlMs = Math.max(0, Number(g.cacheTtlSec ?? 300)) * 1000;
  const endpoint = g.endpoint || 'https://ipinfo.io/json';
  if (geoCache && geoCache.endpoint === endpoint && Date.now() - geoCache.ts < ttlMs) return { ...geoCache, cached: true, source: 'cache' };
  const timeoutMs = Math.max(100, Number(g.timeoutMs ?? 4000));
  const resp = await fetch(endpoint, { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'oap-gateway-geo/1' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) throw new Error('geo endpoint HTTP ' + resp.status);
  const j = await resp.json();
  // ipinfo.io: {ip, country}; ipapi.co: {ip, country_code}; ip-api.com: {query, countryCode}
  const country = String((j && (j.country || j.country_code || j.countryCode)) || '').trim().toUpperCase();
  const ip = String((j && (j.ip || j.query)) || '').trim();
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('geo endpoint returned no valid country');
  geoCache = { ip, country, ts: Date.now(), endpoint };
  return { ...geoCache, cached: false, source: 'endpoint' };
}

async function geoDecision(cfg, providerId, provider, ctx) {
  const blocked = provider.blockedCountries || [];
  if (!blocked.length) return { allowed: true, state: 'skip' }; // unrestricted provider (minimax): no geo lookup, same as before
  const label = provider.displayName || providerId;
  const who = 'provider=' + providerId + ' model=' + (ctx.reqModel || '?') + '->' + ctx.upstreamModel + ' route=' + ctx.routeId;
  if (process.env.GEO_GUARD_DISABLED === '1') { log('GEO-DISABLED', who, 'blocked=[' + blocked.join(',') + ']'); return { allowed: true, state: 'disabled' }; }
  let g;
  try { g = await detectGeo(cfg); }
  catch (e) {
    const cause = e && e.cause && (e.cause.code || e.cause.message);
    const err = e && e.name === 'TimeoutError' ? 'timeout after ' + (cfg.geo && cfg.geo.timeoutMs) + 'ms' : short(e) + (cause ? ' (' + short(cause, 80) + ')' : '');
    log('GEO-FAIL', who, 'blocked=[' + blocked.join(',') + ']', 'err=' + err);
    return { allowed: false, status: 503, type: 'api_error', state: 'fail', message: 'Region check unavailable (no VPN?) \u2014 request to ' + label + ' blocked' };
  }
  const geoTag = 'provider=' + providerId + ' country=' + g.country + ' ip=' + (g.ip || '?') + ' src=' + g.source + ' cached=' + g.cached + ' model=' + (ctx.reqModel || '?') + '->' + ctx.upstreamModel + ' route=' + ctx.routeId;
  if (blocked.includes(g.country)) {
    log('GEO-BLOCK', geoTag, 'blocked=[' + blocked.join(',') + ']');
    return { allowed: false, status: 403, type: 'permission_error', state: 'blocked', message: label + ' is not available from your region (' + g.country + ') \u2014 enable VPN and retry' };
  }
  log('GEO-OK', geoTag);
  return { allowed: true, state: 'ok' };
}

// ---------- HTTP ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  let body = '';
  try { for await (const chunk of req) body += chunk; } catch { try { res.destroy(); } catch {} return; }

  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }); return res.end(); }
  if (req.method === 'GET' && /\/v1\/models/.test(url.pathname)) {
    const cfg = getConfig();
    const data = Object.values(cfg.routes).map((r) => {
      const p = cfg.providers[r.provider] || {};
      const label = p.displayName || r.provider;
      const displayName = r.provider === 'minimax' ? 'MiniMax ' + r.upstreamModel : (String(r.upstreamModel).toLowerCase().startsWith(String(label).toLowerCase()) ? r.upstreamModel : label + ' ' + r.upstreamModel);
      return { id: r.id, type: 'model', display_name: displayName };
    });
    return json(res, 200, { data, has_more: false });
  }
  if (req.method === 'POST' && /\/v1\/messages/.test(url.pathname)) {
    const cfg = getConfig();
    const k = keys();
    let jsonBody = null; try { jsonBody = JSON.parse(body || '{}'); } catch {}
    const reqModel = jsonBody && typeof jsonBody.model === 'string' ? jsonBody.model : '';
    const { routeId, route, fallback } = resolveRoute(cfg, reqModel);
    const providerId = route ? route.provider : '';
    const provider = cfg.providers[providerId];
    if (!route || !provider) {
      log('ROUTE-ERR', 'model=' + (reqModel || '?'), 'route=' + routeId, 'provider=' + (providerId || '?') + ' (not defined in providers.json)');
      return json(res, 500, errBody('api_error', 'gateway route error: ' + (route ? 'unknown provider "' + providerId + '"' : 'no route') + ' for model "' + reqModel + '"'));
    }
    const upstreamModel = route.upstreamModel;
    // Placeholder/unconfigured provider (e.g. "qwen" before its baseUrl is known): clear 503 instead of a crash or opaque 502.
    const baseUrl = String(provider.baseUrl || '').trim();
    if (!/^https?:\/\//i.test(baseUrl) || /YOUR-GPU-SERVER/i.test(baseUrl)) {
      log('NOT-CONFIG', 'provider=' + providerId, 'model=' + (reqModel || '?'), 'route=' + routeId, 'baseUrl=' + (baseUrl || '(empty)'));
      return json(res, 503, errBody('api_error', providerId + ' provider not configured: set providers.' + providerId + '.baseUrl in gateway/providers.json' + (provider.apiKeyEnv ? ' and ' + provider.apiKeyEnv + ' in gateway/keys.env' : '')));
    }
    const blocked = provider.blockedCountries || [];
    let upBody = body;
    if (jsonBody) {
      jsonBody.model = upstreamModel;
      upBody = JSON.stringify(jsonBody);
      log('REQ', req.method, url.pathname + url.search, 'len=' + body.length, 'model=' + reqModel + '->' + upstreamModel, 'stream=' + !!jsonBody.stream, 'tools=' + ((jsonBody.tools && jsonBody.tools.length) || 0), 'max_tokens=' + jsonBody.max_tokens);
    } else {
      log('REQ', req.method, url.pathname + url.search, 'len=' + body.length, 'model=(unparsed)->' + upstreamModel);
    }
    log('ROUTE', 'provider=' + providerId, 'model=' + (reqModel || '?') + '->' + upstreamModel, 'route=' + routeId + (fallback ? ' fallback=default' : ''), 'geo=' + (blocked.length ? 'check[' + blocked.join(',') + ']' : 'skip'));

    // GEO GUARD runs before key check / upstream call: blocked or unverifiable region never reaches the provider.
    const geo = await geoDecision(cfg, providerId, provider, { reqModel, upstreamModel, routeId, fallback });
    if (!geo.allowed) {
      log('DENY', geo.status, geo.type, 'provider=' + providerId, 'model=' + (reqModel || '?'), 'route=' + routeId, 'geo=' + geo.state);
      return json(res, geo.status, errBody(geo.type, geo.message));
    }

    const key = k[provider.apiKeyEnv || ''] || '';
    if (!key) {
      log('ERR', 'missing key', 'provider=' + providerId, 'env=' + (provider.apiKeyEnv || '?'));
      return json(res, 500, errBody('api_error', (provider.apiKeyEnv || 'API key') + ' missing in keys.env'));
    }
    const headers = { 'content-type': 'application/json', 'authorization': 'Bearer ' + key, 'x-api-key': key, 'anthropic-version': req.headers['anthropic-version'] || '2023-06-01' };
    if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
    if (req.headers['accept']) headers['accept'] = req.headers['accept'];
    try {
      const upstream = await fetch(provider.baseUrl + '/v1/messages', { method: 'POST', headers, body: upBody });
      log('UP', upstream.status, upstream.headers.get('content-type') || '', 'provider=' + providerId);
      if (!upstream.ok) {
        const errText = await upstream.text().catch(() => '');
        log('UPERR', upstream.status, errText.slice(0, 400));
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
        return res.end(errText);
      }
      // pass through stream or JSON
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json', 'cache-control': 'no-cache' });
      if (upstream.body) { for await (const chunk of upstream.body) { res.write(chunk); } }
      res.end();
      log('DONE', upstream.status);
    } catch (e) {
      log('ERR', short(e, 300));
      if (!res.headersSent) json(res, 502, errBody('api_error', 'upstream fetch failed: ' + String(e))); else try { res.end(); } catch {}
    }
    return;
  }
  log('UNHANDLED', req.method, url.pathname);
  json(res, 404, errBody('not_found_error', 'not found: ' + url.pathname));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    log('FATAL', short(e, 300));
    try { if (!res.headersSent) json(res, 500, errBody('api_error', 'gateway internal error: ' + short(e, 200))); else res.end(); } catch {}
  });
});
server.listen(PORT, '127.0.0.1', () => {
  const cfg = getConfig();
  const routes = Object.values(cfg.routes).map((r) => r.id + '->' + r.provider + '/' + r.upstreamModel).join(', ');
  log('gateway (routes: ' + routes + '; default=' + cfg.defaultRoute + '; geo: ' + cfg.geo.endpoint + ' ttl=' + cfg.geo.cacheTtlSec + 's timeout=' + cfg.geo.timeoutMs + 'ms) listening on 127.0.0.1:' + PORT);
});
