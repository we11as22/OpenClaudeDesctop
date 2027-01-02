// Shared geo guard resolver for the local gateway (server.mjs) and the OpenAI-plan auth CLI (openai-plan-auth.mjs).
// Exit country comes from a small TTL cache, or from the geo detector (round-robin over geo.endpoints with fallback)
// and is then stored in the cache. Fail-closed: no country -> caller refuses the request.

import { execFileSync } from 'node:child_process';

const DEFAULT_ENDPOINT = 'https://ipinfo.io/json';

// Default-route interface at the moment of a geo lookup (macOS: "route -n get default"). The TTL cache
// is only valid while the egress interface is unchanged: toggling the VPN app off or a tunnel crash
// flips utun* -> en* immediately, and a cached foreign exit country must not be trusted for the
// remaining TTL — the cache entry is then ignored and a fresh lookup runs (fail-closed if it fails).
function egressIface() {
  if (process.platform !== 'darwin') return process.platform;
  try {
    const out = execFileSync('/sbin/route', ['-n', 'get', 'default'], { encoding: 'utf8', timeout: 1500 });
    const m = /interface:\s*(\S+)/.exec(out);
    return m ? m[1] : '';
  } catch { return ''; }
}

// TTL cache: one entry { ip, country, ts, endpoint }; replaced on expiry. No growth (single object).
let geoCache = null;
// Single-flight: concurrent callers share one in-flight detector lookup.
let geoInflight = null;
// Round-robin starting index across geo.endpoints, advanced per lookup.
let geoRR = 0;

function geoEndpoints(g) {
  const list = [];
  const add = (u) => { if (typeof u === 'string' && u.trim() && !list.includes(u.trim())) list.push(u.trim()); };
  if (g && Array.isArray(g.endpoints)) for (const u of g.endpoints) add(u);
  add((g && g.endpoint) || DEFAULT_ENDPOINT);
  return list;
}

export function parseGeoCountry(j) {
  return [j && j.country_code, j && j.countryCode, j && j.country_iso, j && j.cc, j && j.country]
    .map((v) => String(v || '').trim().toUpperCase())
    .find((v) => /^[A-Z]{2}$/.test(v)) || '';
}

export async function detectGeo(g, log) {
  const mock = (process.env.GEO_GUARD_MOCK_COUNTRY || '').trim().toUpperCase();
  if (mock) return { ip: 'mock', country: mock, ts: Date.now(), cached: false, source: 'mock' };
  g = (g && typeof g === 'object') ? g : {};
  const ttlMs = Math.max(0, Number(g.cacheTtlSec ?? 300)) * 1000;
  const endpoints = geoEndpoints(g);
  const iface = egressIface();
  if (ttlMs > 0 && geoCache && iface && iface === geoCache.iface && endpoints.includes(geoCache.endpoint) && Date.now() - geoCache.ts < ttlMs) {
    return { ...geoCache, cached: true, source: 'cache' };
  }
  const timeoutMs = Math.max(100, Number(g.timeoutMs ?? 6000));
  const flightKey = endpoints.join('|') + '|' + timeoutMs;
  if (geoInflight && geoInflight.key === flightKey) return geoInflight.promise;
  const promise = (async () => {
    let lastErr;
    const n = endpoints.length;
    const start = n > 0 ? (geoRR++) % n : 0;
    for (let i = 0; i < n; i++) {
      const endpoint = endpoints[(start + i) % n];
      try {
        const resp = await fetch(endpoint, { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'oap-gateway-geo/1' }, signal: AbortSignal.timeout(timeoutMs) });
        if (!resp.ok) throw new Error('geo endpoint HTTP ' + resp.status + ' (' + new URL(endpoint).hostname + ')');
        const j = await resp.json();
        const country = parseGeoCountry(j);
        const ip = String((j && (j.ip || j.query)) || '').trim();
        if (!/^[A-Z]{2}$/.test(country)) throw new Error('geo endpoint returned no valid country (' + new URL(endpoint).hostname + ')');
        geoCache = { ip, country, ts: Date.now(), endpoint, iface };
        return { ...geoCache, cached: false, source: 'endpoint' };
      } catch (e) {
        lastErr = e;
        if (typeof log === 'function') log(e);
      }
    }
    throw lastErr || new Error('no geo endpoints configured');
  })();
  geoInflight = { key: flightKey, promise };
  try { return await promise; } finally { if (geoInflight && geoInflight.promise === promise) geoInflight = null; }
}