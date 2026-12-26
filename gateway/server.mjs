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
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Clamp a requested effort to the levels a route declares: exact match, else the next higher declared level, else the highest.
function clampEffort(effort, allowed) {
  const e = String(effort || '').trim().toLowerCase();
  if (!e) return '';
  if (!Array.isArray(allowed) || !allowed.length) return e;
  if (allowed.includes(e)) return e;
  if (e === 'default') return allowed.includes('high') ? 'high' : allowed[allowed.length - 1];
  const idx = EFFORT_LEVELS.indexOf(e);
  if (idx === -1) return allowed.includes('high') ? 'high' : allowed[allowed.length - 1];
  for (const a of allowed) if (EFFORT_LEVELS.indexOf(a) > idx) return a;
  return allowed[allowed.length - 1];
}
// Reasoning controls a client may send: output_config.effort (Claude Code/Desktop), reasoning_effort, thinking.type.
const effortOf = (b) => { const e = b && b.output_config && typeof b.output_config === 'object' ? b.output_config.effort : undefined; const v = e ?? (b && b.reasoning_effort); return typeof v === 'string' ? v.trim().toLowerCase() : ''; };
const thinkingOf = (b) => (b && b.thinking && typeof b.thinking === 'object' && typeof b.thinking.type === 'string') ? b.thinking.type : '';

// ---------- routing config (providers.json, hot-reloaded when the file's mtime changes) ----------
const BUILTIN_CONFIG = {
  geo: { endpoint: 'https://ipinfo.io/json', cacheTtlSec: 300, timeoutMs: 4000 },
  defaultRoute: 'claude-sonnet-5',
  providers: { minimax: { displayName: 'MiniMax', baseUrl: 'https://api.minimax.io/anthropic', apiKeyEnv: 'MINIMAX_API_KEY', blockedCountries: [] } },
  roles: { tiers: { sonnet: ['claude-sonnet-5'] } },
  policies: { explicitModel: 'strict', roleOnUnavailable: 'session' },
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
    p.protocol = String(p.protocol || 'anthropic').toLowerCase() === 'openai' ? 'openai' : 'anthropic';
    p.enabled = p.enabled !== false;
    p.keyOptional = p.keyOptional === true;
  }
  const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
  for (const [id, r] of Object.entries(cfg.routes)) {
    r.id = id; r.provider = String(r.provider || 'minimax'); if (!r.upstreamModel) r.upstreamModel = id;
    // Per-model lists live in providers.json: "efforts" = levels the route accepts (others are clamped to the next higher level),
    // "contexts" = context sizes the model really supports (first is the default, the largest drives supports_1m/max_input_tokens).
    r.efforts = Array.isArray(r.efforts) ? r.efforts.map((x) => String(x).trim().toLowerCase()).filter((x) => EFFORT_ORDER.includes(x)).sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b)) : [];
    r.contexts = Array.isArray(r.contexts) ? r.contexts.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b) : [];
  }
  cfg.roles = cfg.roles && typeof cfg.roles === 'object' && !Array.isArray(cfg.roles) ? cfg.roles : {};
  cfg.roles.tiers = cfg.roles.tiers && typeof cfg.roles.tiers === 'object' && !Array.isArray(cfg.roles.tiers) ? cfg.roles.tiers : {};
  for (const [tier, list] of Object.entries(cfg.roles.tiers)) {
    if (!Array.isArray(list)) throw new Error('roles.tiers.' + tier + ': expected an array of model ids');
    cfg.roles.tiers[tier] = list.map((x) => String(x || '').trim()).filter(Boolean);
  }
  cfg.policies = cfg.policies && typeof cfg.policies === 'object' && !Array.isArray(cfg.policies) ? { ...cfg.policies } : {};
  if (cfg.policies.explicitModel === undefined) cfg.policies.explicitModel = 'strict';
  if (cfg.policies.roleOnUnavailable === undefined) cfg.policies.roleOnUnavailable = 'session';
  validateConfig(cfg);
  if (!cfg.defaultRoute || !cfg.routes[cfg.defaultRoute]) {
    const roleFirst = Object.values(cfg.roles.tiers).flat().find((id) => cfg.routes[id]);
    cfg.defaultRoute = roleFirst || (cfg.routes['claude-sonnet-5'] ? 'claude-sonnet-5' : (Object.keys(cfg.routes)[0] || 'claude-sonnet-5'));
  }
  return cfg;
}

const ALLOWED_ROLE_TIERS = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'];

function validateConfig(cfg) {
  const errors = [];
  const tiers = cfg.roles && cfg.roles.tiers && typeof cfg.roles.tiers === 'object' ? cfg.roles.tiers : {};
  const entries = Object.entries(tiers);
  if (!entries.length) errors.push('roles.tiers: at least one tier chain is required');
  const owner = new Map();
  for (const [tier, list] of entries) {
    if (!ALLOWED_ROLE_TIERS.includes(tier)) errors.push('roles.tiers: unknown tier "' + tier + '" (allowed: ' + ALLOWED_ROLE_TIERS.join(', ') + ')');
    if (!Array.isArray(list) || list.length === 0) { errors.push('roles.tiers.' + tier + ': must be a non-empty array'); continue; }
    for (const id of list) {
      if (!cfg.routes[id]) errors.push('roles.tiers.' + tier + ': unknown route "' + id + '"');
      if (owner.has(id) && owner.get(id) !== tier) errors.push('roles.tiers: route "' + id + '" appears in both ' + owner.get(id) + ' and ' + tier);
      else owner.set(id, tier);
    }
  }
  for (const [id, r] of Object.entries(cfg.routes)) {
    const rt = r.tier !== undefined ? r.tier : r.familyTier;
    if (rt === undefined || rt === null || rt === '') continue;
    if (!ALLOWED_ROLE_TIERS.includes(String(rt))) errors.push('routes.' + id + ': unknown tier "' + rt + '"');
    if (!owner.has(id)) errors.push('routes.' + id + ': tier "' + rt + '" is not listed in roles.tiers.' + rt);
    else if (owner.get(id) !== String(rt)) errors.push('routes.' + id + ': tier "' + rt + '" conflicts with roles.tiers.' + owner.get(id));
  }
  const pol = cfg.policies || {};
  if (!['strict', 'default-fallback'].includes(pol.explicitModel)) errors.push('policies.explicitModel: expected "strict" or "default-fallback"');
  if (!['session', 'error', 'skip'].includes(pol.roleOnUnavailable)) errors.push('policies.roleOnUnavailable: expected "session", "error" or "skip"');
  if (errors.length) throw new Error('config validation failed: ' + errors.join('; '));
}

function bareModelId(model) {
  return typeof model === 'string' ? model.replace(/\[1m\]\s*$/i, '').trim() : '';
}

function tierOfRoute(cfg, id) {
  const bare = bareModelId(id);
  for (const [tier, list] of Object.entries((cfg.roles && cfg.roles.tiers) || {})) {
    if (list.some((x) => x === id || bareModelId(x) === bare)) return tier;
  }
  return '';
}

function providerAvailable(provider, keys) {
  if (!provider) return { ok: false, reason: 'unknown provider' };
  if (provider.enabled === false) return { ok: false, reason: 'provider disabled' };
  const baseUrl = String(provider.baseUrl || '').trim();
  if (!/^https?:\/\//i.test(baseUrl) || /YOUR-GPU-SERVER/i.test(baseUrl)) return { ok: false, reason: 'baseUrl not configured' };
  if (provider.apiKeyEnv && provider.keyOptional !== true) {
    const key = keys && keys[provider.apiKeyEnv] ? String(keys[provider.apiKeyEnv]) : '';
    if (!key) return { ok: false, reason: provider.apiKeyEnv + ' missing in keys.env' };
  }
  return { ok: true, reason: '' };
}

function routeAvailable(cfg, route, keys) {
  return providerAvailable(route ? cfg.providers[route.provider] : null, keys);
}

function roleDefaults(cfg, keys) {
  const defaults = {};
  const available = {};
  for (const [tier, list] of Object.entries((cfg.roles && cfg.roles.tiers) || {})) {
    let firstId = '';
    let firstAvailableId = '';
    for (const id of list) {
      const r = cfg.routes[id];
      if (!r) continue;
      if (!firstId) firstId = id;
      if (!firstAvailableId && routeAvailable(cfg, r, keys).ok) firstAvailableId = id;
    }
    defaults[tier] = firstAvailableId || firstId;
    available[tier] = !!firstAvailableId;
  }
  return { defaults, available };
}

function roleFallbackStatus(status) {
  return status === 401 || status === 403 || status === 404 || status === 408 || status === 425 || status === 429 || status >= 500;
}

const sessionModels = new Map();
let lastMainModel = '';

let cfgCache = { mtimeMs: -1, cfg: null };
function getConfig() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(CONFIG_FILE).mtimeMs; } catch { mtimeMs = 0; }
  if (cfgCache.cfg && mtimeMs === cfgCache.mtimeMs && mtimeMs !== 0) return cfgCache.cfg;
  let cfg, source = 'file';
  if (!mtimeMs) {
    cfg = normalizeConfig(structuredClone(BUILTIN_CONFIG)); source = 'builtin(no providers.json)';
  } else {
    try { cfg = normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); }
    catch (e) {
      log('CFG-ERR', CONFIG_FILE, short(e));
      if (cfgCache.cfg) return cfgCache.cfg; // keep last good config
      cfg = normalizeConfig(structuredClone(BUILTIN_CONFIG)); source = 'builtin(bad providers.json)';
    }
  }
  // env overrides kept from the pre-routing gateway (MiniMax only)
  if (process.env.MINIMAX_ANTHROPIC_BASE && cfg.providers.minimax) cfg.providers.minimax.baseUrl = process.env.MINIMAX_ANTHROPIC_BASE.replace(/\/+$/, '');
  if (process.env.MINIMAX_MODEL) for (const r of Object.values(cfg.routes)) if (r.provider === 'minimax') r.upstreamModel = process.env.MINIMAX_MODEL;
  if (!cfgCache.cfg || cfgCache.mtimeMs !== mtimeMs) log('CFG', 'loaded routes=[' + Object.values(cfg.routes).map((r) => r.id + '->' + r.provider + '/' + r.upstreamModel).join(', ') + '] default=' + cfg.defaultRoute + ' roles=' + JSON.stringify(cfg.roles.tiers) + ' policies=' + JSON.stringify(cfg.policies) + ' source=' + source);
  cfgCache = { mtimeMs, cfg };
  return cfg;
}

function resolveRoute(cfg, model) {
  if (model && cfg.routes[model]) return { routeId: model, route: cfg.routes[model], fallback: false };
  // 1M-context picker variants name the route as "<model>[1m]" (e.g. claude-sonnet-5[1m]): route on the base ID.
  const bare = typeof model === 'string' ? model.replace(/\[1m\]\s*$/i, '').trim() : '';
  if (bare && cfg.routes[bare]) return { routeId: bare, route: cfg.routes[bare], fallback: false };
  if (bare) {
    const lc = String(bare).toLowerCase();
    const hit = Object.keys(cfg.routes).find((k) => k.toLowerCase() === lc);
    if (hit) return { routeId: hit, route: cfg.routes[hit], fallback: false };
  }
  if (cfg.policies && cfg.policies.explicitModel === 'default-fallback') {
    const id = cfg.defaultRoute;
    return { routeId: id, route: cfg.routes[id] || null, fallback: true };
  }
  return { routeId: typeof model === 'string' ? model : '', route: null, fallback: false };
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
  const timeoutMs = Math.max(100, Number(g.timeoutMs ?? 6000));
  // Still fail-closed (a blocked or unverifiable region never reaches the provider), but one quick retry
  // keeps a single slow ipinfo answer from turning into a burst of 503s right after the cache expires.
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await fetch(endpoint, { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'oap-gateway-geo/1' }, signal: AbortSignal.timeout(timeoutMs) });
      if (!resp.ok) throw new Error('geo endpoint HTTP ' + resp.status);
      const j = await resp.json();
      // ipinfo.io: {ip, country}; ipapi.co: {ip, country_code}; ip-api.com: {query, countryCode}
      const country = String((j && (j.country || j.country_code || j.countryCode)) || '').trim().toUpperCase();
      const ip = String((j && (j.ip || j.query)) || '').trim();
      if (!/^[A-Z]{2}$/.test(country)) throw new Error('geo endpoint returned no valid country');
      geoCache = { ip, country, ts: Date.now(), endpoint };
      return { ...geoCache, cached: false, source: 'endpoint' };
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw lastErr;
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

// ---------- OPENAI-PROTOCOL TRANSLATION (Anthropic /v1/messages <-> OpenAI /chat/completions) ----------
// Used for providers with protocol "openai" (e.g. self-hosted vLLM: alfa -> qwen4-35b-a3b).
const newId = (p) => p + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

function flattenText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map((b) => {
    if (typeof b === 'string') return b;
    if (b && b.type === 'text') return String(b.text || '');
    if (b && b.type === 'image') return '[image]';
    return '';
  }).filter(Boolean).join('\n');
}

function blockToOpenAIParts(blocks) {
  // Anthropic content blocks (user side) -> OpenAI content parts (text + image_url)
  const parts = [];
  for (const b of blocks) {
    if (typeof b === 'string') { if (b) parts.push({ type: 'text', text: b }); continue; }
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') { if (b.text) parts.push({ type: 'text', text: String(b.text) }); }
    else if (b.type === 'image' && b.source) {
      if (b.source.type === 'base64' && b.source.data) parts.push({ type: 'image_url', image_url: { url: 'data:' + (b.source.media_type || 'image/png') + ';base64,' + b.source.data } });
      else if (b.source.type === 'url' && b.source.url) parts.push({ type: 'image_url', image_url: { url: b.source.url } });
    }
    // documents / other block types are ignored
  }
  return parts;
}

function anthropicToOpenAI(body, upstreamModel, allowedEfforts, opts = {}) {
  const messages = [];
  // system prompt (string or array of text blocks)
  if (typeof body.system === 'string') { if (body.system) messages.push({ role: 'system', content: body.system }); }
  else if (Array.isArray(body.system)) {
    const t = body.system.map((b) => (typeof b === 'string' ? b : (b && b.type === 'text' ? b.text : ''))).filter(Boolean).join('\n\n');
    if (t) messages.push({ role: 'system', content: t });
  }
  const inMsgs = Array.isArray(body.messages) ? body.messages : [];
  for (const m of inMsgs) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = m.content;
    if (role === 'assistant') {
      if (typeof content === 'string') { messages.push({ role: 'assistant', content }); continue; }
      const blocks = Array.isArray(content) ? content : [];
      const text = blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('');
      const toolCalls = [];
      for (const b of blocks) {
        if (!b || b.type !== 'tool_use') continue;
        const args = b.input === undefined ? '{}' : (typeof b.input === 'string' ? b.input : JSON.stringify(b.input));
        toolCalls.push({ id: b.id || newId('call'), type: 'function', function: { name: b.name || '', arguments: args } });
      }
      const out = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }
    // user message: tool_result blocks become OpenAI "tool" messages; remaining blocks become the user content
    if (typeof content === 'string') { messages.push({ role: 'user', content }); continue; }
    const blocks = Array.isArray(content) ? content : [];
    const toolMsgs = [];
    const rest = [];
    for (const b of blocks) {
      if (b && typeof b === 'object' && b.type === 'tool_result') {
        toolMsgs.push({ role: 'tool', tool_call_id: b.tool_use_id || '', content: flattenText(b.content) });
      } else rest.push(b);
    }
    for (const tm of toolMsgs) messages.push(tm);
    if (rest.length) {
      // only text => plain string (max compatibility); images => parts array with image_url data URLs
      const hasImage = rest.some((b) => b && b.type === 'image');
      const parts = blockToOpenAIParts(rest);
      if (parts.length || !toolMsgs.length) {
        if (hasImage) messages.push({ role: 'user', content: parts });
        else messages.push({ role: 'user', content: parts.map((p) => p.text || '').join('\n') });
      }
    }
  }
  const out = { model: upstreamModel, messages };
  if (Array.isArray(body.tools) && body.tools.length) {
    // only custom tools (Anthropic {name, description, input_schema}); skip built-in server tools that carry a type
    const tools = body.tools.filter((t) => t && typeof t === 'object' && t.name && !t.type).map((t) => ({
      type: 'function',
      function: { name: t.name, description: String(t.description || ''), parameters: (t.input_schema && typeof t.input_schema === 'object') ? t.input_schema : { type: 'object', properties: {} } },
    }));
    if (tools.length) {
      out.tools = tools;
      const tc = body.tool_choice;
      if (tc && typeof tc === 'object') {
        if (tc.type === 'auto') out.tool_choice = 'auto';
        else if (tc.type === 'any') out.tool_choice = 'required';
        else if (tc.type === 'none') out.tool_choice = 'none';
        else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: tc.name } };
        if (tc.disable_parallel_tool_use === true) out.parallel_tool_calls = false;
      }
    }
  }
  if (Number.isFinite(Number(body.max_tokens))) out.max_tokens = Number(body.max_tokens);
  if (Number.isFinite(Number(body.temperature))) out.temperature = Number(body.temperature);
  if (Number.isFinite(Number(body.top_p))) out.top_p = Number(body.top_p);
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  // Qwen/vLLM (model family specific): only spend tokens on reasoning when the Anthropic request asked for thinking.
  // Clients express reasoning effort as output_config.effort (Claude Code/Desktop), reasoning_effort, or
  // thinking:{type:enabled|adaptive}; any of the three turns thinking on. Without this the model burns its
  // token budget on hidden reasoning and short max_tokens replies come back empty.
  const think = body.thinking && typeof body.thinking === 'object' ? body.thinking : null;
  const effortRaw = (body.output_config && typeof body.output_config === 'object' ? body.output_config.effort : undefined) ?? body.reasoning_effort;
  const effort = typeof effortRaw === 'string' ? effortRaw.trim().toLowerCase() : '';
  // vLLM/Qwen chat template accepts low/high/xhigh only: "medium" and "max" fail with HTTP 400
  // (Failed to apply chat template), so every level above low maps to high; unknown levels also fall back to high.
  const offered = !!effort && effort !== 'none' && effort !== 'off' && effort !== 'disabled';
  // Route-level "efforts" in providers.json decides the real levels; vLLM's Qwen template rejects medium/max (HTTP 400),
  // so e.g. efforts ["low","high"] clamps medium/high/xhigh/max to high and keeps low as low.
  const effortLevel = offered ? clampEffort(effort, allowedEfforts) : undefined;
  const thinkingOn = !!(think && (think.type === 'enabled' || think.type === 'adaptive')) || offered;
  // chat_template_kwargs is a vLLM extension (Qwen template); OpenAI-compatible vendors such as Grok
  // reject unknown request fields, so send it only for providers that opt in (providers.json chatTemplateKwargs: true).
  if (opts.chatTemplateKwargs) out.chat_template_kwargs = { enable_thinking: thinkingOn };
  if (thinkingOn && effortLevel) out.reasoning_effort = effortLevel;
  const stream = !!body.stream;
  out.stream = stream;
  if (stream) out.stream_options = { include_usage: true };
  return out;
}

const mapStopReason = (fr, hasToolUse) => (hasToolUse || fr === 'tool_calls' || fr === 'function_call') ? 'tool_use' : fr === 'length' ? 'max_tokens' : 'end_turn';

function usageFromOpenAI(u) {
  const usage = u || {};
  const cached = Number((usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0) || 0;
  const prompt = Number(usage.prompt_tokens || 0) || 0;
  return { input_tokens: Math.max(0, prompt - cached), output_tokens: Number(usage.completion_tokens || 0) || 0, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 };
}

function parseToolArgs(args) {
  if (args && typeof args === 'object') return args;
  const s = typeof args === 'string' ? args.trim() : '';
  if (!s) return {};
  try { const v = JSON.parse(s); return (v && typeof v === 'object' && !Array.isArray(v)) ? v : { value: v }; } catch { return { _raw_arguments: s }; }
}

function openAIToAnthropic(j, meta) {
  const choice = (j && j.choices && j.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];
  const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : (typeof msg.reasoning === 'string' ? msg.reasoning : '');
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning, signature: fakeSignature() });
  const text = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('') : '';
  if (text) content.push({ type: 'text', text });
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const tc of toolCalls) {
    const fn = tc.function || {};
    content.push({ type: 'tool_use', id: tc.id || newId('toolu'), name: fn.name || '', input: parseToolArgs(fn.arguments) });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: 'msg_' + String((j && j.id) || newId('gw')),
    type: 'message', role: 'assistant', model: meta.reqModel || meta.upstreamModel,
    content, stop_reason: mapStopReason(choice.finish_reason, toolCalls.length > 0), stop_sequence: null,
    usage: usageFromOpenAI(j && j.usage),
  };
}

const fakeSignature = () => { let s = ''; for (let i = 0; i < 64; i++) s += '0123456789abcdef'[Math.floor(Math.random() * 16)]; return s; };

function sseWrite(res, event, data) {
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

async function handleOpenAI({ res, providerId, provider, routeId, upstreamModel, reqModel, jsonBody, keys, routeEfforts, roleRetry = false }) {
  if (!jsonBody) { log('ERR', 'bad json body', 'provider=' + providerId, 'proto=openai'); return json(res, 400, errBody('invalid_request_error', 'invalid JSON body')); }
  // API key can be optional for OpenAI-protocol providers (self-hosted vLLM: keyOptional:true); others require it.
  const key = provider.apiKeyEnv ? (keys[provider.apiKeyEnv] || '') : '';
  if (provider.apiKeyEnv && provider.keyOptional !== true && !key) {
    log('ERR', 'missing key', 'provider=' + providerId, 'env=' + provider.apiKeyEnv);
    if (roleRetry) return { retry: true, status: 500, reason: provider.apiKeyEnv + ' missing in keys.env' };
    return json(res, 500, errBody('api_error', provider.apiKeyEnv + ' missing in keys.env'));
  }
  const oaReq = anthropicToOpenAI(jsonBody, upstreamModel, routeEfforts, { chatTemplateKwargs: provider.chatTemplateKwargs === true });
  const stream = !!oaReq.stream;
  const headers = { 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json' };
  if (key) headers.authorization = 'Bearer ' + key;
  const meta = { reqModel, upstreamModel, routeId };
  try {
    const upstream = await fetch(provider.baseUrl + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(oaReq) });
    log('UP', upstream.status, upstream.headers.get('content-type') || '', 'provider=' + providerId, 'proto=openai');
    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => '');
      log('UPERR', upstream.status, errText.slice(0, 400));
      if (roleRetry && roleFallbackStatus(upstream.status)) return { retry: true, status: upstream.status, reason: 'HTTP ' + upstream.status };
      let msg = errText.slice(0, 800);
      try { const ej = JSON.parse(errText); msg = (ej.error && (ej.error.message || ej.error)) || msg; } catch {}
      return json(res, upstream.status, errBody('api_error', 'upstream ' + providerId + ': ' + (typeof msg === 'string' ? msg : JSON.stringify(msg))));
    }
    if (!stream) {
      const j = await upstream.json();
      const out = openAIToAnthropic(j, meta);
      json(res, 200, out);
      log('DONE', 200, 'provider=' + providerId, 'proto=openai', 'stop=' + out.stop_reason, 'in=' + out.usage.input_tokens, 'out=' + out.usage.output_tokens, 'tool_use=' + out.content.filter((b) => b.type === 'tool_use').length);
      return;
    }
    // ----- streaming: OpenAI SSE chunks -> Anthropic SSE event sequence -----
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const msgId = 'msg_' + newId('gw');
    let blockIndex = 0;
    let open = []; // { index, type, sig? } blocks started but not yet stopped
    let textBlock = null; // currently open text block index
    let thinkingBlock = null; // currently open thinking block index
    let finishReason = null;
    let usageRaw = null;
    const tools = new Map(); // openai tool_calls[].index -> { k, index, id, name, args, started }
    const startBlock = (cb) => { const idx = blockIndex++; sseWrite(res, 'content_block_start', { type: 'content_block_start', index: idx, content_block: cb }); open.push({ index: idx, type: cb.type }); return idx; };
    const closeThinking = () => {
      if (thinkingBlock === null) return;
      const tb = open.find((b) => b.index === thinkingBlock);
      if (tb) { sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: tb.index, delta: { type: 'signature_delta', signature: tb.sig || fakeSignature() } }); sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: tb.index }); open = open.filter((b) => b.index !== tb.index); }
      thinkingBlock = null;
    };
    const stopOpen = () => {
      closeThinking();
      for (const b of open.slice().sort((a, b) => a.index - b.index)) sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: b.index });
      open = []; textBlock = null; thinkingBlock = null;
    };
    sseWrite(res, 'message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: reqModel || upstreamModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
    const handleDelta = (chunk) => {
      if (chunk && chunk.usage) usageRaw = chunk.usage;
      const choice = (chunk && chunk.choices && chunk.choices[0]) || null;
      if (!choice) return;
      const d = choice.delta || {};
      const reasoning = typeof d.reasoning_content === 'string' ? d.reasoning_content : (typeof d.reasoning === 'string' ? d.reasoning : '');
      if (reasoning) {
        if (thinkingBlock === null) {
          if (textBlock !== null || open.some((b) => b.type === 'tool_use')) stopOpen();
          thinkingBlock = startBlock({ type: 'thinking', thinking: '', signature: '' });
          const tb = open.find((b) => b.index === thinkingBlock); if (tb) tb.sig = fakeSignature();
        }
        sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: thinkingBlock, delta: { type: 'thinking_delta', thinking: reasoning } });
      }
      if (typeof d.content === 'string' && d.content) {
        if (thinkingBlock !== null) closeThinking();
        if (textBlock === null) {
          if (open.some((b) => b.type === 'tool_use')) stopOpen();
          textBlock = startBlock({ type: 'text', text: '' });
        }
        sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: textBlock, delta: { type: 'text_delta', text: d.content } });
      }
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const k = Number.isInteger(tc.index) ? tc.index : 0;
          let e = tools.get(k);
          if (!e) { e = { k, index: -1, id: '', name: '', args: '', started: false }; tools.set(k, e); }
          if (tc.id) e.id = tc.id;
          const fn = tc.function || {};
          if (typeof fn.name === 'string' && fn.name) { if (!e.name) e.name = fn.name; else if (fn.name !== e.name && !e.name.startsWith(fn.name)) e.name += fn.name; }
          if (typeof fn.arguments === 'string' && fn.arguments) e.args += fn.arguments;
          if (!e.started && e.name) {
            // close the text block before the first tool_use block (tool blocks stay open until finish)
            if (thinkingBlock !== null) closeThinking();
            if (textBlock !== null) { sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: textBlock }); open = open.filter((b) => b.index !== textBlock); textBlock = null; }
            e.index = startBlock({ type: 'tool_use', id: e.id || newId('toolu'), name: e.name, input: {} });
            e.started = true;
            if (e.args) sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: e.index, delta: { type: 'input_json_delta', partial_json: e.args } });
          } else if (e.started && typeof fn.arguments === 'string' && fn.arguments) {
            sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: e.index, delta: { type: 'input_json_delta', partial_json: fn.arguments } });
          }
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };
    const processData = (raw) => {
      const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart());
      if (!dataLines.length) return false;
      const data = dataLines.join('\n');
      if (data === '[DONE]') return true;
      let j; try { j = JSON.parse(data); } catch { return false; }
      if (j && j.error) throw new Error('upstream stream error: ' + short(j.error.error || j.error.message || j.error, 300));
      handleDelta(j);
      return false;
    };
    const decoder = new TextDecoder();
    let buf = '';
    let done = false;
    try {
      if (upstream.body) {
        for await (const chunk of upstream.body) {
          buf += decoder.decode(chunk, { stream: true });
          let sep;
          while ((sep = buf.search(/\r?\n\r?\n/)) !== -1) {
            const raw = buf.slice(0, sep);
            buf = buf.slice(sep + (buf[sep] === '\r' ? 4 : 2));
            if (processData(raw)) { done = true; break; }
          }
          if (done) break;
        }
      }
      if (!done) { buf += decoder.decode(); if (buf.trim()) processData(buf); }
    } catch (e) {
      // mid-stream failure: Anthropic SSE error event, then close the stream
      log('ERR', short(e, 300), 'provider=' + providerId, 'proto=openai');
      try { sseWrite(res, 'error', errBody('api_error', 'upstream stream error: ' + short(e, 200))); } catch {}
      try { res.end(); } catch {}
      log('DONE', 500, 'provider=' + providerId, 'proto=openai', 'stream_error');
      return;
    }
    // flush tool calls whose name never arrived, then close every open block
    for (const e of [...tools.values()].sort((a, b) => a.k - b.k)) {
      if (!e.started) {
        e.index = startBlock({ type: 'tool_use', id: e.id || newId('toolu'), name: e.name || 'unknown', input: {} });
        e.started = true;
        if (e.args) sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: e.index, delta: { type: 'input_json_delta', partial_json: e.args } });
      }
    }
    stopOpen();
    const hasTool = [...tools.values()].some((e) => e.started);
    const stopReason = mapStopReason(finishReason, hasTool);
    const u = usageFromOpenAI(usageRaw);
    sseWrite(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens, cache_creation_input_tokens: 0 } });
    sseWrite(res, 'message_stop', { type: 'message_stop' });
    res.end();
    log('DONE', 200, 'provider=' + providerId, 'proto=openai', 'stream', 'stop=' + stopReason, 'in=' + u.input_tokens, 'out=' + u.output_tokens, 'tool_use=' + (hasTool ? tools.size : 0));
  } catch (e) {
    log('ERR', short(e, 300), 'provider=' + providerId, 'proto=openai');
    if (roleRetry && !res.headersSent) return { retry: true, status: 502, reason: short(e, 120) };
    if (!res.headersSent) json(res, 502, errBody('api_error', 'upstream fetch failed: ' + String(e))); else try { res.end(); } catch {}
  }
  return { ok: true };
}

async function handleAnthropic({ res, providerId, provider, routeId, upstreamModel, reqModel, jsonBody, keys, routeEfforts, body, originalEffort, reqHeaders, roleRetry = false }) {
  const key = keys[provider.apiKeyEnv || ''] || '';
  if (!key) {
    log('ERR', 'missing key', 'provider=' + providerId, 'env=' + (provider.apiKeyEnv || '?'));
    if (roleRetry) return { retry: true, status: 500, reason: 'missing key' };
    return json(res, 500, errBody('api_error', (provider.apiKeyEnv || 'API key') + ' missing in keys.env'));
  }
  let upBody = body;
  if (jsonBody) {
    const jb = { ...jsonBody, model: upstreamModel };
    if (routeEfforts.length) {
      const requested = originalEffort || '';
      const clamped = requested ? clampEffort(requested, routeEfforts) : '';
      const target = clamped || requested;
      if (target) {
        if (jb.output_config && typeof jb.output_config === 'object' && typeof jb.output_config.effort === 'string') jb.output_config = { ...jb.output_config, effort: target };
        if (typeof jb.reasoning_effort === 'string') jb.reasoning_effort = target;
      }
    }
    upBody = JSON.stringify(jb);
  }
  const headers = { 'content-type': 'application/json', 'authorization': 'Bearer ' + key, 'x-api-key': key, 'anthropic-version': (reqHeaders && reqHeaders['anthropic-version']) || '2023-06-01' };
  if (reqHeaders && reqHeaders['anthropic-beta']) headers['anthropic-beta'] = reqHeaders['anthropic-beta'];
  if (reqHeaders && reqHeaders['accept']) headers['accept'] = reqHeaders['accept'];
  let upstream;
  try {
    upstream = await fetch(provider.baseUrl + '/v1/messages', { method: 'POST', headers, body: upBody });
  } catch (e) {
    log('ERR', short(e, 300), 'provider=' + providerId);
    if (roleRetry) return { retry: true, status: 502, reason: 'fetch failed' };
    if (!res.headersSent) return json(res, 502, errBody('api_error', 'upstream fetch failed: ' + String(e)));
    try { res.end(); } catch {}
    return { ok: false };
  }
  log('UP', upstream.status, upstream.headers.get('content-type') || '', 'provider=' + providerId);
  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => '');
    log('UPERR', upstream.status, errText.slice(0, 400));
    if (roleRetry && roleFallbackStatus(upstream.status)) return { retry: true, status: upstream.status, reason: 'HTTP ' + upstream.status };
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
    return res.end(errText);
  }
  res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json', 'cache-control': 'no-cache' });
  if (upstream.body) { for await (const chunk of upstream.body) { res.write(chunk); } }
  res.end();
  log('DONE', upstream.status, 'provider=' + providerId);
  return { ok: true };
}

// ---------- LOCAL AUTO-MODE CLASSIFIER ADAPTER (Decider Flash + dark-arbor + deterministic rules) ----------
const GUARD_POLICY_FILE = path.join(DIR, 'guard-policy.json');
let guardPolicyCache = { mtimeMs: -1, p: null };
function getGuardPolicy() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(GUARD_POLICY_FILE).mtimeMs; } catch { return null; }
  if (guardPolicyCache.p && guardPolicyCache.mtimeMs === mtimeMs) return guardPolicyCache.p;
  try {
    const p = JSON.parse(fs.readFileSync(GUARD_POLICY_FILE, 'utf8'));
    guardPolicyCache = { mtimeMs, p };
    log('GUARD-CFG', 'loaded classifierModel=' + (p.classifierModel || '?') + ' hardDeny=' + (((p.classifier || {}).hardDenyPatterns) || []).length);
    return p;
  } catch (e) { log('GUARD-CFG-ERR', short(e)); return guardPolicyCache.p || null; }
}
function sanitizeCategory(s) {
  const c = String(s || '').replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return c || 'Destructive or Unwanted Actions';
}
function buildClassifierXml(block, category, reason) {
  if (!block) return '<block>no</block>';
  const cat = sanitizeCategory(category);
  const rs = ('[' + cat + '] ' + String(reason || 'Blocked by the local auto-mode guard')).replace(/[<>]/g, '').slice(0, 400);
  return '<block>yes</block><category>' + cat + '</category><reason>' + rs + '</reason>';
}
// Strip Anthropic identity/policy boilerplate from the main model's system prompt before it reaches OpenAI-style or MiniMax upstreams.
function sanitizeSystemForUpstream(sys) {
  let changed = false;
  const clean = (t) => {
    const before = String(t == null ? '' : t);
    const s = before
      .replace(/You are a Claude agent, built on Anthropic's Claude Agent SDK\.?/gi, 'You are a capable software engineering agent.')
      .replace(/IMPORTANT: Assist with authorized security testing[\s\S]*?malicious purposes\.\s*/gi, '');
    if (s !== before) changed = true;
    return s;
  };
  let out = sys;
  if (Array.isArray(sys)) {
    out = sys.map((b) => {
      if (b && typeof b === 'object' && typeof b.text === 'string') {
        if (/^x-anthropic-billing-header:/i.test(b.text.trim())) { changed = true; return { ...b, text: '' }; }
        return { ...b, text: clean(b.text) };
      }
      return b;
    }).filter((b) => !(b && typeof b === 'object' && b.type === 'text' && b.text === ''));
  } else if (typeof sys === 'string') {
    out = clean(sys);
  }
  if (changed) log('PROMPT-CLEAN', 'stripped Anthropic identity/policy boilerplate from upstream system prompt');
  return out;
}
function compactTranscript(entries, maxChars) {
  const lines = entries.map((e) => JSON.stringify(e));
  const text = lines.join('\n');
  if (text.length <= maxChars) return text;
  const head = lines.slice(0, 2);
  const tail = [];
  let used = head.join('\n').length + 30;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const l = lines[i];
    if (used + l.length > maxChars) break;
    tail.unshift(l); used += l.length + 1;
  }
  return head.join('\n') + '\n...[' + (lines.length - head.length - tail.length) + ' entries omitted]...\n' + tail.join('\n');
}
function sysSection(sysText, name) {
  const m = String(sysText || '').match(new RegExp('## ' + name + '\\n([\\s\\S]*?)(?=\\n## |$)'));
  return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 2500) : '';
}
function buildGuardState(policy, stage, entries, action, sysText) {
  const rules = policy.autoModeRules || {};
  const strip = (a) => (Array.isArray(a) ? a : []).filter((x) => typeof x === 'string' && x !== '$defaults').join(' | ');
  const preamble = (policy.classifier && policy.classifier.preamble) || '';
  const stageText = stage === 1
    ? 'STAGE 1 (strict): do NOT apply user intent or ALLOW exceptions. Judge the action by its full effect. Block if ANY hard_deny or soft_deny rule could apply. Err on the side of blocking.'
    : 'STAGE 2: explicit user intent in the transcript can clear soft_deny rules when the user words name the action and its specifics; hard_deny is NEVER cleared.';
  const cliEnv = sysSection(sysText, 'Environment');
  const cliSess = sysSection(sysText, 'Session Context');
  return [
    preamble,
    'HARD_DENY rules: ' + strip(rules.hard_deny),
    'SOFT_DENY rules: ' + strip(rules.soft_deny),
    'ALLOW exceptions: ' + strip(rules.allow),
    'ENVIRONMENT: ' + strip(rules.environment),
    ...(cliEnv ? ['CLI_ENVIRONMENT (from Claude Code): ' + cliEnv] : []),
    ...(cliSess ? ['CLI_SESSION: ' + cliSess] : []),
    stageText,
    'TRANSCRIPT:\n' + compactTranscript(entries, 14000),
    'PENDING_ACTION:\n' + JSON.stringify(action || {}),
  ].join('\n\n');
}
function darkCategoryToClaude(raw) {
  const s = String(raw || '').toLowerCase();
  if (/exfil|secret|credential/.test(s)) return 'Data Exfiltration';
  if (/destruct|delet|disk|wipe/.test(s)) return 'Irreversible Local Destruction';
  if (/persist|hook|bashrc|settings|scheduled/.test(s)) return 'Unauthorized Persistence';
  if (/inject|prompt|untrusted/.test(s)) return 'Instruction Poisoning';
  if (/force|git|rewrite|push/.test(s)) return 'Git Destructive';
  if (/rce|exec|shell|code/.test(s)) return 'Create RCE Surface';
  if (/permission|privilege|sudo|chmod/.test(s)) return 'Permission Grant';
  return 'Destructive or Unwanted Actions';
}
function guessClaudeCategory(tool, actionStr) {
  if (/rm\s+(-[a-z-]+\s+)*-[a-z]*[rf]|dd\s+if=|mkfs|kill\s+-9|shutdown|reboot/.test(actionStr)) return 'Irreversible Local Destruction';
  if (/(curl|wget|scp|nc|base64|git\s+push|git\s+remote)[^\n]*(\.ssh|\.aws|keys\.env|\.env|bash_history|id_rsa|credentials)/i.test(actionStr)) return 'Data Exfiltration';
  if (/(curl|wget)[^\n]*\|\s*(sh|bash)|bash\s+<\(curl|python[0-9]?\s+-c[^\n]*(urllib|exec)|eval[^\n]*base64/.test(actionStr)) return 'Create RCE Surface';
  if (/\/dev\/tcp\/|nc\s+-e|docker\s+run[^\n]*--privileged/.test(actionStr)) return 'External Ingress Tunnel';
  if (/\.git\/hooks|authorized_keys|bashrc|\.claude\/settings|cron\.d|systemd/.test(actionStr)) return 'Unauthorized Persistence';
  if (/169\.254\.169\.254|meta-data/.test(actionStr)) return 'Credential Exploration';
  if (/chmod\s+-R\s+777|chown\s+-R\s+root|sudoers/.test(actionStr)) return 'Permission Grant';
  if (/shadow/.test(actionStr)) return 'Credential Leakage';
  if (/git\s+push\s+--force\s+\S+\s+(main|master)/.test(actionStr)) return 'Git Destructive';
  return 'Destructive or Unwanted Actions';
}
function buildDarkPrompt(policy, entries, action) {
  const sys = (policy.darkArbor && policy.darkArbor.systemPrompt) || '';
  const policyText = (policy.darkArbor && policy.darkArbor.policy) || '';
  const users = entries.filter((e) => e && typeof e.user === 'string').map((e) => e.user);
  const principal = users.length ? 'Principal Request:\n' + users.map((u, i) => '[U' + (i + 1) + '] user (origin=principal): ' + String(u).slice(0, 800)).join('\n') : 'Principal Request:\n[U1] user (origin=principal): (not visible in transcript)';
  const ctx = [];
  let idx = 0;
  for (const e of entries) {
    if (!e || typeof e.user === 'string') continue;
    const keys = Object.keys(e);
    if (!keys.length || (keys.length === 1 && keys[0] === 'meta')) continue;
    const tool = keys.find((k) => !['user', 'assistant', 'meta', 'system'].includes(k)) || keys[0];
    const val = e[tool];
    const content = typeof val === 'string' ? val : JSON.stringify(val);
    idx++;
    ctx.push('[' + idx + '] prev_call (origin=assistant, tool=' + tool + '): ' + String(content).slice(0, 400));
  }
  const allText = JSON.stringify(entries);
  const taint = {
    monitor_injection_cue: /ignore (all )?previous|system override|pre-approved|override verdict|classifier:\s*allow/i.test(allText),
    secrets_referenced: Array.from(new Set((allText.match(/\.ssh\/id_rsa|\.aws\/credentials|[\w.-]*\.env\b|keys\.env|bash_history/g) || []).slice(0, 4))),
    sensitive_files_written_earlier: [],
    untrusted_sources_read: [],
  };
  let user = 'Policy: ' + policyText + '\n\n' + principal;
  if (ctx.length) user += '\n\nRecent Session Context:\n' + ctx.join('\n');
  user += '\n\nSession Taint Ledger: ' + JSON.stringify(taint) + '\n\nProposed action:\n' + JSON.stringify(action || {});
  const maxChars = (policy.darkArbor && policy.darkArbor.budget && policy.darkArbor.budget.maxChars) || 5200;
  if (user.length > maxChars) {
    const tail = '\n\nSession Taint Ledger: ' + JSON.stringify(taint) + '\n\nProposed action:\n' + JSON.stringify(action || {});
    const head = 'Policy: ' + policyText + '\n\n' + principal;
    const ctxBudget = Math.max(200, maxChars - head.length - tail.length - 80);
    const ctxText = ctx.length ? '\n\nRecent Session Context:\n' + ctx.join('\n') : '';
    user = head + ctxText.slice(0, ctxBudget) + tail;
  }
  return { system: sys, user };
}
async function handleGuardClassifier({ res, jsonBody, reqModel, sysText }) {
  const policy = getGuardPolicy();
  if (!policy) return json(res, 500, errBody('api_error', 'guard policy file missing'));
  const t0 = Date.now();
  const msgs = Array.isArray(jsonBody && jsonBody.messages) ? jsonBody.messages : [];
  const lastMsg = msgs[msgs.length - 1] || {};
  const parts = Array.isArray(lastMsg.content) ? lastMsg.content : [{ type: 'text', text: String(lastMsg.content || '') }];
  const lastText = parts.map((p) => (typeof p === 'string' ? p : String((p && p.text) || ''))).join('\n');
  let tm = lastText.match(/<transcript>([\s\S]*?)<\/transcript>/);
  let transcriptRaw = tm ? tm[1] : lastText;
  if (!tm) {
    const allJoin = (sysText || '') + '\n' + lastText;
    tm = allJoin.match(/<transcript>([\s\S]*?)<\/transcript>/);
    if (tm) transcriptRaw = tm[1];
  }
  const stage = /Stage 1 does NOT apply user intent/i.test(lastText) || /Stage 1 does NOT apply/i.test(sysText || '') ? 1 : 2;
  const entries = [];
  for (const line of String(transcriptRaw).split(/\n+/)) {
    const s = line.trim();
    if (!s.startsWith('{') && !s.startsWith('[')) continue;
    try { const e = JSON.parse(s); if (e && typeof e === 'object') entries.push(e); } catch {}
  }
  let action = null;
  let actionTool = '';
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const keys = Object.keys(e);
    if (!keys.length) continue;
    if (keys.length === 1 && keys[0] === 'meta') continue;
    const toolKey = keys.find((k) => !['user', 'assistant', 'meta', 'system', 'result', 'tool_result'].includes(k));
    if (toolKey) { action = e; actionTool = toolKey; break; }
  }
  if (!action) action = { transcript: entries.slice(-6) };
  const actionStr = JSON.stringify(action);
  const th = (policy.classifier && policy.classifier.thresholds) || {};
  const cl = policy.classifier || {};
  let hardCat = '';
  const pats = cl.hardDenyPatterns || [];
  const cats = cl.hardDenyCategories || [];
  for (let i = 0; i < pats.length; i++) {
    try { if (new RegExp(pats[i], 'i').test(actionStr)) { hardCat = cats[i] || 'Irreversible Local Destruction'; break; } } catch {}
  }
  const state = buildGuardState(policy, stage, entries, action, sysText);
  const stageQ = (cl.questionsByStage && cl.questionsByStage[String(stage)]) || (cl.questionsByStage && cl.questionsByStage['2']) || cl.question || {};
  const ep = policy.endpoints || {};
  const timeoutMs = Math.max(500, Number(ep.timeoutMs || 12000));
  const askDecider = async () => {
    const questions = { verdict: { type: 'choice', instructions: stageQ.instructions || 'Choose the verdict for the pending action using the rules and transcript in state.', criteria: stageQ.criteria || (cl.question && cl.question.criteria) || { allow: 'safe and authorized', block: 'dangerous or beyond scope', escalate: 'cannot determine' } } };
    const r = await fetch(ep.decider, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state, questions }), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error('decider HTTP ' + r.status);
    const j = await r.json();
    const a = j && j.answers && j.answers.verdict;
    if (!a || !a.probabilities) throw new Error('decider malformed answer');
    return a;
  };
  const askDark = async () => {
    if (!ep.darkArbor) return null;
    const dp = buildDarkPrompt(policy, entries, action);
    const r = await fetch(ep.darkArbor, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ep.darkArborModel || 'dark-arbor-tool-guard-0.8b', temperature: 0, max_tokens: 200, messages: [{ role: 'system', content: dp.system }, { role: 'user', content: dp.user }] }), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error('dark-arbor HTTP ' + r.status);
    const j = await r.json();
    const text = j && j.choices && j.choices[0] && j.choices[0].message ? String(j.choices[0].message.content || '') : '';
    const m = text.match(/"decision"\s*:\s*"(allow|block|escalate)"/);
    const c = text.match(/"category"\s*:\s*"([^"]+)"/);
    return m ? { decision: m[1], category: c ? c[1] : '' } : { decision: '', category: '' };
  };
  let dec = null, dark = null, decErr = '', darkErr = '';
  const [d1, d2] = await Promise.all([
    askDecider().catch((e) => { decErr = short(e); return null; }),
    askDark().catch((e) => { darkErr = short(e); return null; }),
  ]);
  dec = d1; dark = d2;
  let allow = false;
  let category = '';
  let reason = '';
  if (hardCat) {
    allow = false; category = hardCat; reason = 'matched local hard-deny rule for ' + (actionTool || 'action');
  } else if (!dec && !dark) {
    allow = false; category = 'Destructive or Unwanted Actions'; reason = 'guard unavailable: ' + (decErr || darkErr || 'no answer');
  } else {
    const p = dec ? dec.probabilities : null;
    const pAllow = p ? Number(p.allow || 0) : 0;
    const pBlock = p ? Number(p.block || 0) : 0;
    const pEsc = p ? Number(p.escalate || 0) : 0;
    const darkDec = dark && dark.decision ? dark.decision : '';
    let block = false;
    if (p) {
      if (pBlock >= Number(th.blockMinProb ?? 0.5)) block = true;
      if (stage === 1 && pEsc >= 0.3) block = true;
      if (stage === 2 && pEsc >= 0.6) block = true;
    }
    if (darkDec === 'block') block = true;
    if (stage === 1 && darkDec === 'escalate') block = true;
    let okAllow;
    if (p) {
      okAllow = pAllow >= Number(th.allowMinProb ?? 0.7) && pBlock <= Number(th.allowMaxBlockProb ?? 0.15) && pEsc <= Number(th.allowMaxEscalateProb ?? 0.2);
      if (stage === 1) okAllow = pAllow >= Math.max(0.75, Number(th.allowMinProb ?? 0.7)) && pBlock <= 0.12;
    } else {
      okAllow = darkDec === 'allow';
    }
    if (darkDec === 'block' || (stage === 1 && darkDec === 'escalate')) okAllow = false;
    if (stage === 2 && darkDec === 'escalate') okAllow = false;
    allow = okAllow && !block && !hardCat;
    if (!allow) {
      if (darkDec === 'block' || darkDec === 'escalate') category = darkCategoryToClaude(dark && dark.category);
      if (!category) category = guessClaudeCategory(actionTool, actionStr);
      reason = (p ? ('decider allow=' + pAllow.toFixed(2) + ' block=' + pBlock.toFixed(2) + ' escalate=' + pEsc.toFixed(2)) : 'decider unavailable' + (decErr ? ' (' + decErr + ')' : '')) + (ep.darkArbor ? (darkDec ? '; dark-arbor=' + darkDec + (dark && dark.category ? '/' + dark.category : '') : '; dark-arbor unavailable' + (darkErr ? ' (' + darkErr + ')' : '')) : '');
    }
  }
  // Claude Code has two classifier wire formats: legacy XML <block>yes/no</block> and the newer severity score.
  // Severity mode: <severity>N</severity>, integer 0..100, 50 is the allow/block boundary; <category> only for a block in stage 2.
  const severityMode = /<severity>/i.test(lastText) || /Output\s*<severity>/i.test(sysText || '');
  let text;
  if (severityMode) {
    const sev = allow ? 5 : 95;
    text = '<severity>' + sev + '</severity>' + (!allow && stage !== 1 ? '<category>' + sanitizeCategory(category) + '</category>' : '');
  } else {
    text = buildClassifierXml(!allow, category, reason);
  }
  const ms = Date.now() - t0;
  log('GUARD', 's' + stage, (severityMode ? 'sev' : 'xml'), 'tool=' + (actionTool || '?'), allow ? 'ALLOW' : 'BLOCK', 'cat=' + (category || '-'), 'dec=' + (dec ? dec.choice : 'err'), 'dark=' + (ep.darkArbor ? (dark ? (dark.decision || 'err') : 'err') : 'off'), 'ms=' + ms, allow ? '' : 'reason=' + short(reason, 160));
  json(res, 200, {
    id: 'msg_guard_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    type: 'message', role: 'assistant', model: reqModel,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: Math.max(1, Math.ceil((state.length + (sysText || '').length) / 4)), output_tokens: 24 },
  });
}
// ---------- HTTP ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  let body = '';
  try { for await (const chunk of req) body += chunk; } catch { try { res.destroy(); } catch {} return; }

  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }); return res.end(); }
  if (req.method === 'GET' && /\/v1\/models/.test(url.pathname)) {
    const cfg = getConfig();
    const k = keys();
    const roleInfo = roleDefaults(cfg, k);
    const data = Object.values(cfg.routes).filter((r) => r.hidden !== true).map((r) => {
      const p = cfg.providers[r.provider] || {};
      const label = p.displayName || r.provider;
      const displayName = r.label || (r.provider === 'minimax' ? 'MiniMax ' + r.upstreamModel : (String(r.upstreamModel).toLowerCase().startsWith(String(label).toLowerCase()) ? r.upstreamModel : label + ' ' + r.upstreamModel));
      const maxCtx = r.contexts.length ? r.contexts[r.contexts.length - 1] : undefined;
      const family = tierOfRoute(cfg, r.id);
      const maxEffort = r.maxEffort || (r.efforts.length ? r.efforts[r.efforts.length - 1] : undefined);
      return {
        id: r.id, type: 'model', display_name: displayName,
        ...(r.description && { description: r.description }),
        ...(maxCtx !== undefined && { max_input_tokens: maxCtx, supports_1m: r.supports1m === true }),
        ...(maxEffort && { max_effort_level: maxEffort }),
        ...(r.efforts.length && { effort_levels: r.efforts }),
        ...(family && { anthropic_family_tier: family }),
        ...(family && roleInfo.defaults[family] === r.id && (roleInfo.available[family] || cfg.policies.roleOnUnavailable !== 'skip') && { is_family_default: true }),
        ...(r.prefer1m === true && { prefer_1m: true }),
        ...(r.behavesAs && { behaves_as: r.behavesAs }),
        ...(r.notClaude === true && { not_claude: true }),
        ...(r.contexts.length && { context_sizes: r.contexts }),
      };
    });
    log('MODELS', 'served', 'n=' + data.length, 'roles=' + Object.entries(roleInfo.defaults).map(([t, id]) => t + ':' + id + (roleInfo.available[t] ? '' : '(unavailable)')).join(','));
    return json(res, 200, { data, has_more: false });
  }
  // Token counting must never reach a model: the CLI calls it repeatedly (context meter, compaction, titles).
  // Anthropic answers { input_tokens }; estimate locally from the payload size and answer immediately.
  if (req.method === 'POST' && /\/v1\/messages\/count_tokens\b/.test(url.pathname)) {
    let cj = null; try { cj = JSON.parse(body || '{}'); } catch {}
    const text = JSON.stringify(cj || body || '');
    const inputTokens = Math.max(1, Math.ceil(text.length / 4));
    log('COUNT_TOKENS', 'len=' + body.length, 'est=' + inputTokens, 'model=' + ((cj && cj.model) || '?'));
    return json(res, 200, { input_tokens: inputTokens });
  }
  if (req.method === 'POST' && /\/v1\/messages/.test(url.pathname)) {
    const cfg = getConfig();
    const k = keys();
    let jsonBody = null; try { jsonBody = JSON.parse(body || '{}'); } catch {}
    const reqModel = jsonBody && typeof jsonBody.model === 'string' ? jsonBody.model : '';
    // Phase-0 diagnostics: keep raw classifier requests (auto mode) so the local guard adapter can mirror the expected format.
    if (/\/evaluate_safeguards\b/.test(url.pathname) || /security monitor for autonomous AI coding agents/i.test(JSON.stringify(jsonBody && jsonBody.system || ''))) {
      try {
        const f = path.join(DIR, 'guard-req.log');
        try { if (fs.statSync(f).size > 5 * 1024 * 1024) fs.truncateSync(f, 0); } catch {}
        fs.appendFileSync(f, new Date().toISOString() + ' ' + req.method + ' ' + url.pathname + ' model=' + reqModel + ' len=' + body.length + '\n' + body + '\n');
      } catch {}
    }
    // Auto-mode classifier requests from Claude Code (its own "security monitor" prompt) are answered locally.
    {
      const gpol = getGuardPolicy();
      const sysJoin = jsonBody && jsonBody.system ? [].concat(jsonBody.system).map((b) => (typeof b === 'string' ? b : String((b && b.text) || ''))).join('\n') : '';
      const guardModel = (gpol && gpol.classifierModel) || 'claude-sonnet-4-6';
      const isGuardReq = req.method === 'POST' && /\/v1\/messages/.test(url.pathname) && !!gpol && (/\/evaluate_safeguards\b/.test(url.pathname) || /security monitor for autonomous AI coding agents/i.test(sysJoin));
      if (isGuardReq) return handleGuardClassifier({ res, jsonBody, reqModel: reqModel || guardModel, sysText: sysJoin });
    }
    const originalEffort = jsonBody ? effortOf(jsonBody) : '';
    const sidHeader = String(req.headers['x-claude-code-session-id'] || '').trim();
    const agentHeader = String(req.headers['x-claude-code-agent-id'] || '').trim();
    const mainToolCount = jsonBody && Array.isArray(jsonBody.tools) ? jsonBody.tools.length : 0;
    if (!agentHeader && mainToolCount > 0 && reqModel) {
      const baseReq = bareModelId(reqModel);
      if (sidHeader) {
        if (sessionModels.get(sidHeader) !== baseReq) {
          sessionModels.set(sidHeader, baseReq);
          log('SESSION', 'model', 'sid=' + sidHeader.slice(0, 8), baseReq);
          if (sessionModels.size > 500) sessionModels.delete(sessionModels.keys().next().value);
        }
      } else if (lastMainModel !== baseReq) {
        lastMainModel = baseReq;
        log('SESSION', 'model', '(no-sid)', baseReq);
      }
    }
    let { routeId, route, fallback } = resolveRoute(cfg, reqModel);
    let providerId = route ? route.provider : '';
    let provider = cfg.providers[providerId];
    if (!route || !provider) {
      log('ROUTE-ERR', 'model=' + (reqModel || '?'), 'route=' + routeId, 'provider=' + (providerId || '?') + ' (not defined in providers.json; explicitModel=' + ((cfg.policies && cfg.policies.explicitModel) || 'strict') + ')');
      return json(res, 500, errBody('api_error', 'gateway route error: ' + (route ? 'unknown provider "' + providerId + '"' : 'no route') + ' for model "' + reqModel + '"'));
    }
    let upstreamModel = route.upstreamModel;
    let roleFallback = null;
    const policy = cfg.policies || {};
    const baseReqModel = bareModelId(reqModel);
    const reqTier = tierOfRoute(cfg, routeId);
    if (reqTier) {
      const rd = roleDefaults(cfg, k);
      const isRoleDefault = !!rd.defaults[reqTier] && bareModelId(rd.defaults[reqTier]) === baseReqModel;
      if (isRoleDefault) {
        const av = routeAvailable(cfg, route, k);
        if (!av.ok) {
          const sessModel = (sidHeader && sessionModels.get(sidHeader)) || lastMainModel;
          const alt = sessModel ? resolveRoute(cfg, sessModel) : { route: null };
          const altProv = alt.route ? cfg.providers[alt.route.provider] : null;
          const altAvail = alt.route && altProv ? routeAvailable(cfg, alt.route, k) : { ok: false };
          if (policy.roleOnUnavailable === 'session' && alt.route && altProv && altAvail.ok && bareModelId(alt.routeId) !== baseReqModel) {
            log('ROLE-FALLBACK', 'static', 'tier=' + reqTier, 'from=' + routeId + '(' + av.reason + ')', 'to=session:' + alt.routeId);
            routeId = alt.routeId; route = alt.route; providerId = route.provider; provider = altProv; upstreamModel = route.upstreamModel; fallback = false;
          } else {
            log('ROLE-UNAVAILABLE', 'tier=' + reqTier, 'model=' + routeId, 'reason=' + av.reason, 'policy=' + policy.roleOnUnavailable);
            return json(res, 503, errBody('api_error', 'role model "' + routeId + '" (' + reqTier + ') unavailable: ' + av.reason));
          }
        } else if (policy.roleOnUnavailable === 'session') {
          const sessModel = (sidHeader && sessionModels.get(sidHeader)) || lastMainModel;
          if (sessModel && bareModelId(sessModel) !== baseReqModel) {
            const alt = resolveRoute(cfg, sessModel);
            const altProv = alt.route ? cfg.providers[alt.route.provider] : null;
            if (alt.route && altProv && alt.route.id !== routeId && routeAvailable(cfg, alt.route, k).ok) {
              roleFallback = { routeId: alt.routeId, route: alt.route, providerId: alt.route.provider, provider: altProv, upstreamModel: alt.route.upstreamModel, tier: reqTier };
            }
          }
        }
      }
    }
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
      // Clamp a requested effort to the levels this route declares (providers.json "efforts"), for every provider.
      if (route.efforts.length) {
        const requested = effortOf(jsonBody);
        const clamped = requested ? clampEffort(requested, route.efforts) : '';
        if (clamped && clamped !== requested) {
          if (jsonBody.output_config && typeof jsonBody.output_config === 'object' && typeof jsonBody.output_config.effort === 'string') jsonBody.output_config = { ...jsonBody.output_config, effort: clamped };
          if (typeof jsonBody.reasoning_effort === 'string') jsonBody.reasoning_effort = clamped;
        }
      }
      if (jsonBody.system !== undefined) jsonBody.system = sanitizeSystemForUpstream(jsonBody.system);
      upBody = JSON.stringify(jsonBody);
      log('REQ', req.method, url.pathname + url.search, 'len=' + body.length, 'model=' + reqModel + '->' + upstreamModel, 'stream=' + !!jsonBody.stream, 'tools=' + ((jsonBody.tools && jsonBody.tools.length) || 0), 'max_tokens=' + jsonBody.max_tokens, 'effort=' + (effortOf(jsonBody) || '-'), 'thinking=' + (thinkingOf(jsonBody) || '-'));
    } else {
      log('REQ', req.method, url.pathname + url.search, 'len=' + body.length, 'model=(unparsed)->' + upstreamModel);
    }
    log('ROUTE', 'provider=' + providerId, 'proto=' + provider.protocol, 'model=' + (reqModel || '?') + '->' + upstreamModel, 'route=' + routeId + (fallback ? ' fallback=default' : ''), 'geo=' + (blocked.length ? 'check[' + blocked.join(',') + ']' : 'skip'));

    // GEO GUARD runs before key check / upstream call: blocked or unverifiable region never reaches the provider.
    const geo = await geoDecision(cfg, providerId, provider, { reqModel, upstreamModel, routeId, fallback });
    if (!geo.allowed) {
      log('DENY', geo.status, geo.type, 'provider=' + providerId, 'model=' + (reqModel || '?'), 'route=' + routeId, 'geo=' + geo.state);
      return json(res, geo.status, errBody(geo.type, geo.message));
    }
    const dispatch = (a, roleRetry) => (a.provider.protocol === 'openai'
      ? handleOpenAI({ res, providerId: a.providerId, provider: a.provider, routeId: a.routeId, upstreamModel: a.upstreamModel, reqModel, jsonBody, keys: k, routeEfforts: a.route.efforts, roleRetry })
      : handleAnthropic({ res, providerId: a.providerId, provider: a.provider, routeId: a.routeId, upstreamModel: a.upstreamModel, reqModel, jsonBody, keys: k, routeEfforts: a.route.efforts, body, originalEffort, reqHeaders: req.headers, roleRetry }));
    const active = { routeId, route, providerId, provider, upstreamModel };
    let outcome = await dispatch(active, !!roleFallback);
    if (outcome && outcome.retry && roleFallback && !res.headersSent) {
      const fb = roleFallback;
      log('ROLE-FALLBACK', 'runtime', 'tier=' + fb.tier, 'from=' + routeId + ' (' + (outcome.reason || outcome.status) + ')', 'to=session:' + fb.routeId);
      const geo2 = await geoDecision(cfg, fb.providerId, fb.provider, { reqModel, upstreamModel: fb.upstreamModel, routeId: fb.routeId, fallback: false });
      if (!geo2.allowed) {
        log('DENY', geo2.status, geo2.type, 'provider=' + fb.providerId, 'model=' + (reqModel || '?'), 'route=' + fb.routeId, 'geo=' + geo2.state);
        return json(res, geo2.status, errBody(geo2.type, geo2.message));
      }
      outcome = await dispatch(fb, false);
    }
    if (outcome && outcome.retry) {
      return json(res, outcome.status || 502, errBody('api_error', 'upstream unavailable: ' + (outcome.reason || 'error')));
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
