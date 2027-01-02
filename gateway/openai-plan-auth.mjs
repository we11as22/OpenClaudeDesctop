#!/usr/bin/env node
// Sign in with ChatGPT (SiWC) OAuth for the local gateway — ChatGPT plan usage in an open-source /
// locally hosted client (https://developers.openai.com/siwc/token-sharing-open-source).
//
// Commands (all user-initiated; nothing here runs in the background):
//   node gateway/openai-plan-auth.mjs login [--new]   sign in (or re-authorize / register a new account)
//   node gateway/openai-plan-auth.mjs status          local token status (no network)
//   node gateway/openai-plan-auth.mjs models          list account models via GET /v1/models (one API call)
//   node gateway/openai-plan-auth.mjs logout          revoke refresh token + clear local credentials
//
// The gateway imports getAccessToken(); it only refreshes the access token lazily while handling a
// model request the user made. Token file: gateway/openai-plan-auth.json (0600, gitignored).

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { detectGeo } from './geo-guard.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUTH_FILE = process.env.OPENAI_PLAN_AUTH_FILE || path.join(DIR, 'openai-plan-auth.json');
export const AUTH_HOST = 'https://auth.openai.com';
const AUTHORIZE_URL = AUTH_HOST + '/api/accounts/authorize';
const TOKEN_URL = AUTH_HOST + '/api/accounts/oauth/token';
const DISCOVERY_URL = AUTH_HOST + '/.well-known/openid-configuration';
const RESOURCE = 'https://api.openai.com/v1';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const AGENT_NAME = process.env.OPENAI_PLAN_AGENT_NAME || 'OpenClaudeDesctop';
const REDIRECT_PORT = Number(process.env.OPENAI_PLAN_REDIRECT_PORT || 27185);
const CALLBACK_PATH = '/auth/callback';
const REFRESH_MARGIN_MS = 60 * 1000;

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function loadAuth() {
  try {
    const raw = fs.readFileSync(AUTH_FILE, 'utf8');
    const rec = JSON.parse(raw);
    return rec && typeof rec === 'object' ? rec : null;
  } catch { return null; }
}

export function saveAuth(rec) {
  const tmp = AUTH_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, AUTH_FILE);
  try { fs.chmodSync(AUTH_FILE, 0o600); } catch {}
}

function decodeJwt(tok) {
  if (typeof tok !== 'string') return null;
  const parts = tok.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return { header, payload, signingInput: parts[0] + '.' + parts[1], signature: Buffer.from(parts[2], 'base64url') };
  } catch { return null; }
}

function recordExpiryMs(rec) {
  const jwt = decodeJwt(rec && rec.access_token);
  if (jwt && jwt.payload && typeof jwt.payload.exp === 'number') return jwt.payload.exp * 1000;
  const savedAt = rec && rec.saved_at ? Date.parse(rec.saved_at) : 0;
  const ttl = Number((rec && rec.expires_in) || 3600) * 1000;
  return savedAt && Number.isFinite(savedAt) ? savedAt + ttl : 0;
}


const DEFAULT_BLOCKED = ['RU', 'BY', 'IR', 'KP', 'SY', 'CU'];

function gatewayGeoConfig() {
  let geo = {};
  let blocked = DEFAULT_BLOCKED;
  try {
    const cfg = JSON.parse(fs.readFileSync(process.env.PROVIDERS_FILE || path.join(DIR, 'providers.json'), 'utf8'));
    if (cfg && cfg.geo && typeof cfg.geo === 'object') geo = cfg.geo;
    const p = cfg.providers && cfg.providers['openai-plan'];
    if (p && Array.isArray(p.blockedCountries)) {
      blocked = p.blockedCountries.map((c) => String(c).trim().toUpperCase()).filter(Boolean);
    }
  } catch {}
  return { geo, blocked };
}

// Fail-closed region check, run BEFORE any request to auth.openai.com / api.openai.com (and before
// opening the browser at the authorize URL). Uses the shared geo-guard TTL cache, so repeated checks
// within geo.cacheTtlSec cost nothing.
export async function assertRegionAllowed(logger) {
  const log = typeof logger === 'function' ? logger : (...a) => console.error(...a);
  if (process.env.GEO_GUARD_DISABLED === '1') {
    log('GEO-DISABLED', 'openai-plan region check bypassed by GEO_GUARD_DISABLED=1');
    return;
  }
  const { geo, blocked } = gatewayGeoConfig();
  let g;
  try {
    g = await detectGeo(geo);
  } catch (e) {
    const msg = 'Region check unavailable (no VPN?) — request to OpenAI blocked';
    log('GEO-FAIL', msg, 'err=' + (e && e.message ? e.message : e));
    const err = new Error(msg);
    err.nonRetryable = true;
    throw err;
  }
  let geoEp = '?';
  try { geoEp = new URL(g.endpoint || geo.endpoint || 'https://ipinfo.io/json').hostname; } catch {}
  if (blocked.includes(g.country)) {
    log('GEO-BLOCK', 'provider=openai-plan country=' + g.country + ' ip=' + (g.ip || '?') + ' ep=' + geoEp + ' blocked=[' + blocked.join(',') + ']');
    const err = new Error('OpenAI (ChatGPT plan) is not available from your region (' + g.country + ') — enable VPN and retry');
    err.nonRetryable = true;
    throw err;
  }
  log('GEO-OK', 'provider=openai-plan country=' + g.country + ' ip=' + (g.ip || '?') + ' src=' + g.source + ' ep=' + geoEp + ' cached=' + g.cached);
}


const OPENAI_HOSTS = new Set(['api.openai.com', 'auth.openai.com']);

// The ONLY way this module (and the gateway) may talk to OpenAI: HTTPS to an allowlisted OpenAI host,
// preceded by a fresh fail-closed region check (no cache) right before the request, never following
// redirects. Every authorize / token / refresh / discovery / JWKS / models / responses call goes through it.
// Human-readable cause chain for fetch/network errors: "fetch failed <- ECONNRESET: ..." (undici puts the
// real error in e.cause, sometimes an AggregateError with .errors).
export function errorDetail(e) {
  if (!e) return '';
  const out = [];
  let c = e;
  for (let depth = 0; c && depth < 5; depth++) {
    let s = '';
    if (Array.isArray(c.errors) && c.errors.length) {
      s = c.errors.slice(0, 3).map((x) => (x && (x.code || x.message)) || String(x)).join(', ');
    } else if (c.code) {
      s = String(c.code) + (c.message && String(c.message) !== String(c.code) ? ': ' + String(c.message).slice(0, 120) : '');
    } else if (depth === 0 && c.message) {
      s = String(c.message).slice(0, 200);
    }
    if (s) out.push(s);
    c = c.cause;
  }
  return out.join(' <- ');
}

function fetchErrorMessage(e) {
  const detail = errorDetail(e).replace(/^fetch failed(?:\s*<-\s*)?/i, '').trim();
  return 'fetch failed' + (detail ? ' [' + detail + ']' : '');
}

export async function guardedOpenAIFetch(url, options = {}, logger) {
  let u;
  try { u = new URL(String(url)); } catch { throw new Error('Invalid OpenAI URL'); }
  if (u.protocol !== 'https:') throw new Error('Refusing non-HTTPS request to ' + u.host);
  if (!OPENAI_HOSTS.has(u.hostname.toLowerCase())) throw new Error('Refusing request to non-OpenAI endpoint: ' + u.host);
  await assertRegionAllowed(logger);
  let res;
  try { res = await fetch(u.toString(), { ...options, redirect: 'manual' }); }
  catch (e) {
    const err = new Error(fetchErrorMessage(e));
    err.network = true;
    err.cause = e;
    throw err;
  }
  if (res.status >= 300 && res.status < 400) {
    try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch {}
    throw new Error('OpenAI endpoint ' + u.host + u.pathname + ' returned redirect HTTP ' + res.status + '; refusing to follow');
  }
  return res;
}

let discoveryCache = null;
async function getDiscovery() {
  if (discoveryCache) return discoveryCache;
  await assertRegionAllowed();
  const r = await guardedOpenAIFetch(DISCOVERY_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('OIDC discovery HTTP ' + r.status);
  const j = await r.json();
  discoveryCache = {
    issuer: j.issuer || AUTH_HOST,
    jwks_uri: j.jwks_uri,
    revocation_endpoint: j.revocation_endpoint,
  };
  return discoveryCache;
}

async function verifyIdToken(idToken, { clientId, nonce }) {
  const disc = await getDiscovery();
  const jwt = decodeJwt(idToken);
  if (!jwt) throw new Error('invalid id_token (not a JWT)');
  if (!jwt.header || !jwt.header.kid || String(jwt.header.alg || '') !== 'RS256') throw new Error('invalid id_token header');
  const jwksUrl = disc.jwks_uri || (AUTH_HOST + '/.well-known/jwks.json');
  const r = await guardedOpenAIFetch(jwksUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('JWKS HTTP ' + r.status);
  const jwks = await r.json();
  const keys = Array.isArray(jwks && jwks.keys) ? jwks.keys : [];
  const jwk = keys.find((k) => k && k.kid === jwt.header.kid && k.kty === 'RSA');
  if (!jwk) throw new Error('id_token signing key not found in JWKS');
  const pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(jwt.signingInput), pub, jwt.signature);
  if (!ok) throw new Error('id_token signature verification failed');
  const p = jwt.payload || {};
  const now = Math.floor(Date.now() / 1000);
  if (p.iss !== disc.issuer) throw new Error('id_token issuer mismatch: ' + String(p.iss || ''));
  const aud = p.aud;
  const audOk = typeof aud === 'string' ? aud === clientId : (Array.isArray(aud) && aud.includes(clientId));
  if (!audOk) throw new Error('id_token audience mismatch');
  if (typeof p.exp !== 'number' || p.exp + 60 < now) throw new Error('id_token expired');
  if (nonce !== undefined && p.nonce !== nonce) throw new Error('id_token nonce mismatch');
  return p;
}

function parseTokenError(status, text) {
  let code = '', description = '';
  try {
    const j = JSON.parse(text || '{}');
    const e = j.error;
    if (typeof e === 'string') { code = e; description = j.error_description || ''; }
    else if (e && typeof e === 'object') { code = e.code || e.type || ''; description = e.message || ''; }
    if (!code && j.code) code = j.code;
  } catch {}
  return 'HTTP ' + status + (code ? ' [' + code + ']' : '') + (description ? ': ' + String(description).slice(0, 300) : '');
}

let refreshInFlight = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REFRESH_MAX_ATTEMPTS = Math.max(1, Math.min(8, Number(process.env.OPENAI_PLAN_REFRESH_ATTEMPTS || 8)));
const REFRESH_BACKOFF_MS = Math.max(0, Math.min(30000, Number(process.env.OPENAI_PLAN_REFRESH_BACKOFF_MS || 500)));
const REFRESH_BACKOFF_CAP_MS = Math.max(0, Math.min(120000, Number(process.env.OPENAI_PLAN_REFRESH_BACKOFF_CAP_MS || 30000)));
// Per-attempt timeout: bounds a stalled fetch (undici connect timeout 10 s, but headers can hang longer),
// so 8 attempts stay within ~3 minutes (8 * 15 s + backoff 0.5+1+2+4+8+16+30 s) instead of hours.
const REFRESH_ATTEMPT_TIMEOUT_MS = Math.max(1000, Math.min(120000, Number(process.env.OPENAI_PLAN_REFRESH_TIMEOUT_MS || 15000)));

async function doRefresh(rec, logger) {
  if (!rec.refresh_token || !rec.client_id) {
    throw new Error('OpenAI plan: no refresh token saved; run: node gateway/openai-plan-auth.mjs login');
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: rec.client_id,
    refresh_token: rec.refresh_token,
    resource: RESOURCE,
  });
  let r = null;
  for (let attempt = 1; ; attempt++) {
    try {
      // Every attempt goes through guardedOpenAIFetch -> assertRegionAllowed (fail-closed geo guard) and
      // never follows redirects; a geo failure is nonRetryable and aborts immediately.
      r = await guardedOpenAIFetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
        signal: AbortSignal.timeout(REFRESH_ATTEMPT_TIMEOUT_MS),
      }, logger);
      if (!r.ok) {
        const text = await r.text().catch(() => '');
        const err = new Error('OpenAI plan token refresh failed: ' + parseTokenError(r.status, text));
        err.httpStatus = r.status;
        err.transient = r.status === 429 || r.status >= 500;
        throw err;
      }
      break;
    } catch (e) {
      const retryable = !!(e && (e.network || e.transient)) && !(e && e.nonRetryable);
      if (!retryable || attempt >= REFRESH_MAX_ATTEMPTS) throw e;
      const delay = Math.min(REFRESH_BACKOFF_CAP_MS, REFRESH_BACKOFF_MS * Math.pow(2, attempt - 1));
      if (logger) logger('OPENAI-PLAN', 'refresh attempt ' + attempt + '/' + REFRESH_MAX_ATTEMPTS + ' failed (' + errorDetail(e) + '); retry in ' + delay + 'ms');
      await sleep(delay);
    }
  }
  const tok = await r.json();
  if (!tok || typeof tok.access_token !== 'string' || !tok.access_token) {
    throw new Error('OpenAI plan token refresh returned no access_token');
  }
  const updated = {
    ...rec,
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || rec.refresh_token,
    id_token: tok.id_token || rec.id_token,
    token_type: tok.token_type || rec.token_type || 'Bearer',
    expires_in: Number(tok.expires_in || 3600),
    earliest_refresh_at: tok.earliest_refresh_at !== undefined ? tok.earliest_refresh_at : rec.earliest_refresh_at,
    saved_at: new Date().toISOString(),
    scopes: typeof tok.scope === 'string' && tok.scope.trim() ? tok.scope.split(/\s+/).filter(Boolean) : rec.scopes,
  };
  saveAuth(updated);
  if (logger) logger('OPENAI-PLAN', 'access token refreshed');
  return updated;
}

// Lazily returns a valid access token. Called only from a user-triggered request (gateway handleResponses)
// or from an explicit CLI command; never from a timer or startup hook.
export async function getAccessToken(logger) {
  const rec = loadAuth();
  if (!rec || !rec.access_token) {
    throw new Error('OpenAI plan is not signed in — run: node gateway/openai-plan-auth.mjs login');
  }
  const exp = recordExpiryMs(rec);
  if (exp && exp - Date.now() > REFRESH_MARGIN_MS) return rec.access_token;
  if (!refreshInFlight) {
    refreshInFlight = doRefresh(rec, logger).finally(() => { refreshInFlight = null; });
  }
  const updated = await refreshInFlight;
  return updated.access_token;
}

export async function login(opts = {}) {
  await assertRegionAllowed();
  const existing = opts.newRegistration ? null : loadAuth();
  const hasRegistration = !!(existing && existing.client_id);
  const hostId = (existing && existing.ext_agent_host_id) || ('urn:uuid:' + crypto.randomUUID());
  const state = b64url(crypto.randomBytes(32));
  const nonce = b64url(crypto.randomBytes(16));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const redirectUri = 'http://127.0.0.1:' + REDIRECT_PORT + CALLBACK_PATH;

  const authUrl = new URL(AUTHORIZE_URL);
  if (hasRegistration) {
    authUrl.searchParams.set('client_id', existing.client_id);
    if (existing.id_token) authUrl.searchParams.set('id_token_hint', existing.id_token);
    if (existing.email) authUrl.searchParams.set('login_hint', existing.email);
  } else {
    authUrl.searchParams.set('client_id', 'dynamic_agent_client');
    authUrl.searchParams.set('agent_name_hint', AGENT_NAME);
  }
  authUrl.searchParams.set('ext_agent_host_id', hostId);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', SCOPE);
  authUrl.searchParams.set('resource', RESOURCE);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('code_challenge', challenge);

  let resolveCb, rejectCb;
  const callback = new Promise((res, rej) => { resolveCb = res; rejectCb = rej; });

  const server = http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url, 'http://127.0.0.1'); } catch { res.writeHead(400); res.end('bad request'); return; }
    if (u.pathname !== CALLBACK_PATH) { res.writeHead(404); res.end('not found'); return; }
    const q = u.searchParams;
    const done = (html, status) => {
      res.writeHead(status || 200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>Sign in with ChatGPT</title><body style="font:16px -apple-system,sans-serif;padding:32px;background:#111;color:#eee">' + html + '</body>');
    };
    if (q.get('error')) {
      done('<h3>Sign-in was not completed</h3><p>' + String(q.get('error')) + ': ' + String(q.get('error_description') || '') + '</p>', 400);
      resolveCb({ error: q.get('error'), description: q.get('error_description') || '' });
      return;
    }
    if (q.get('state') !== state) {
      done('<h3>State mismatch</h3><p>Callback did not match the pending sign-in attempt.</p>', 400);
      resolveCb({ error: 'state_mismatch' });
      return;
    }
    done('<h3>Готово — ChatGPT-план подключён</h3><p>Можно закрыть вкладку и вернуться к Claude Code.</p>');
    resolveCb({ code: q.get('code') || '', client_id: q.get('client_id') || '', scope: q.get('scope') || '' });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(REDIRECT_PORT, '127.0.0.1', resolve);
  });

  await assertRegionAllowed();
  console.log('Open this URL in your browser (also trying to open it automatically):');
  console.log(authUrl.toString());
  try {
    if (process.platform === 'darwin') spawn('/usr/bin/open', [authUrl.toString()], { stdio: 'ignore', detached: true }).unref();
  } catch {}

  let result;
  try {
    result = await Promise.race([
      callback,
      sleep(300000).then(() => ({ error: 'timeout' })),
    ]);
  } finally {
    try { server.close(); } catch {}
  }
  if (result.error) {
    if (result.error === 'access_denied') throw new Error('ChatGPT plan use was declined (access_denied). You can approve the app later in ChatGPT settings.');
    throw new Error('Sign-in failed: ' + result.error + (result.description ? ' (' + result.description + ')' : ''));
  }
  if (!result.code) throw new Error('Sign-in callback returned no code');

  let issuedClientId = hasRegistration ? existing.client_id : '';
  if (result.client_id) {
    if (issuedClientId && result.client_id !== issuedClientId) throw new Error('Sign-in callback client_id does not match the saved registration');
    issuedClientId = result.client_id;
  }
  if (!issuedClientId) throw new Error('Registration incomplete: callback returned no issued client_id');
  if (issuedClientId === 'dynamic_agent_client') throw new Error('Registration incomplete: dynamic_agent_client is not an issued client_id');

  const tokenBody = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: issuedClientId,
    code: result.code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: RESOURCE,
  });
  const tr = await guardedOpenAIFetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: tokenBody.toString(),
  });
  if (!tr.ok) {
    const text = await tr.text().catch(() => '');
    throw new Error('Token exchange failed: ' + parseTokenError(tr.status, text));
  }
  const tok = await tr.json();
  const scopes = String(tok.scope || result.scope || '').split(/\s+/).filter(Boolean);
  if (!tok.id_token) throw new Error('Token response has no id_token');
  const claims = await verifyIdToken(tok.id_token, { clientId: issuedClientId, nonce });
  if (!scopes.includes('chatgpt.tokens.use.direct')) {
    throw new Error('ChatGPT plan usage scope was not granted (chatgpt.tokens.use.direct missing). Approve "Use your ChatGPT plan" for this app and try again.');
  }
  const rec = {
    email: claims.email || '',
    issuer: claims.iss || AUTH_HOST,
    subject: claims.sub || '',
    client_id: issuedClientId,
    ext_agent_host_id: hostId,
    id_token: tok.id_token,
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || '',
    token_type: tok.token_type || 'Bearer',
    expires_in: Number(tok.expires_in || 3600),
    scopes,
    saved_at: new Date().toISOString(),
    ...(tok.earliest_refresh_at !== undefined ? { earliest_refresh_at: tok.earliest_refresh_at } : {}),
  };
  if (!rec.access_token || !rec.refresh_token) throw new Error('Token response is missing access_token or refresh_token');
  saveAuth(rec);
  return rec;
}

export async function logout() {
  await assertRegionAllowed();
  const rec = loadAuth();
  if (!rec) return { revoked: false, message: 'not signed in' };
  let revoked = false;
  let note = '';
  if (rec.refresh_token && rec.client_id) {
    try {
      const disc = await getDiscovery();
      const rev = disc.revocation_endpoint || (AUTH_HOST + '/api/accounts/oauth/revoke');
      const body = new URLSearchParams({ token: rec.refresh_token, token_type_hint: 'refresh_token', client_id: rec.client_id });
      const r = await guardedOpenAIFetch(rev, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
      revoked = r.ok;
      if (!r.ok) note = 'revocation HTTP ' + r.status;
    } catch (e) { note = String(e && e.message || e); }
  }
  // Keep client_id + host id for a later re-authorization, clear tokens.
  const kept = {
    ...(rec.email ? { email: rec.email } : {}),
    ...(rec.issuer ? { issuer: rec.issuer } : {}),
    ...(rec.subject ? { subject: rec.subject } : {}),
    client_id: rec.client_id,
    ext_agent_host_id: rec.ext_agent_host_id,
    signed_out: true,
  };
  saveAuth(kept);
  return { revoked, message: revoked ? 'signed out (refresh token revoked)' : ('signed out locally' + (note ? '; remote revocation not confirmed: ' + note : '')) };
}

export async function listModels() {
  await assertRegionAllowed();
  const token = await getAccessToken((...a) => console.error(...a));
  const r = await guardedOpenAIFetch('https://api.openai.com/v1/models', { headers: { authorization: 'Bearer ' + token, accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    throw new Error('GET /v1/models failed: ' + parseTokenError(r.status, text));
  }
  const j = await r.json();
  const arr = Array.isArray(j && j.models) ? j.models : (Array.isArray(j && j.data) ? j.data : []);
  return arr.map((m) => ({
    slug: m.slug || m.id || '',
    display_name: m.display_name || m.displayName || m.slug || m.id || '',
    visibility: m.visibility,
    ...(m.context_window !== undefined ? { context_window: m.context_window } : {}),
  })).filter((m) => m.slug);
}

function statusText() {
  const rec = loadAuth();
  if (!rec || (!rec.access_token && !rec.refresh_token)) return 'not signed in' + (rec && rec.client_id ? ' (registration kept: ' + rec.client_id + ')' : '');
  const jwt = decodeJwt(rec.access_token);
  const exp = recordExpiryMs(rec);
  return JSON.stringify({
    email: rec.email || '',
    subject: rec.subject || '',
    client_id: rec.client_id,
    ext_agent_host_id: rec.ext_agent_host_id,
    scopes: rec.scopes,
    plan_usage: Array.isArray(rec.scopes) ? rec.scopes.includes('chatgpt.tokens.use.direct') : false,
    access_expires_at: exp ? new Date(exp).toISOString() : null,
    access_valid: exp ? exp > Date.now() : null,
    has_refresh_token: !!rec.refresh_token,
    saved_at: rec.saved_at || null,
    auth_file: AUTH_FILE,
  }, null, 2);
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const cmd = (process.argv[2] || 'status').toLowerCase();
  const args = process.argv.slice(3);
  try {
    if (cmd === 'login') {
      const rec = await login({ newRegistration: args.includes('--new') });
      console.log('Signed in with ChatGPT plan as ' + (rec.email || rec.subject || '(account)'));
      console.log('Scopes: ' + rec.scopes.join(' '));
      console.log('Credentials saved to ' + AUTH_FILE + ' (0600, gitignored)');
    } else if (cmd === 'status') {
      console.log(statusText());
    } else if (cmd === 'models') {
      const models = await listModels();
      console.log(JSON.stringify(models, null, 2));
    } else if (cmd === 'logout') {
      const r = await logout();
      console.log(r.message);
    } else {
      console.log('usage: node gateway/openai-plan-auth.mjs [login [--new] | status | models | logout]');
      process.exitCode = 2;
    }
  } catch (e) {
    console.error('openai-plan-auth: ' + (e && e.message ? e.message : e));
    process.exitCode = 1;
  }
}
