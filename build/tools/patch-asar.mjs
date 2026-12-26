#!/usr/bin/env node
// patch-asar.mjs — apply the small, idempotent patches to the extracted main bundle
// (build/asar-src-app/.vite/build/*.js) BEFORE packing app.asar.
//
// Usage:
//   node build/tools/patch-asar.mjs [path/to/asar-src-app]
// Default source tree: build/asar-src-app (override with ASAR_SRC or the first argument).
// The patches are anchored on Claude Desktop 19.56994.1 minified code; if a chunk does not
// match (different app version) the script reports it and exits 1 without writing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const srcRoot = process.argv[2] || process.env.ASAR_SRC || path.join(ROOT, 'build', 'asar-src-app');
const files = {
  main: path.join(srcRoot, '.vite', 'build', 'index.chunk-hq0lnea9.js'),
  schemas: path.join(srcRoot, '.vite', 'build', 'managedConfigSchemas.js'),
};

// Each patch lists the original snippet (from stock 19.56994.1) and the replacement.
// A patched snippet is recognized by `replaced`, which makes re-runs a no-op.
const PATCHES = [
  {
    file: 'main',
    id: 'csp-connect-src-asr',
    what: 'renderer CSP connect-src: allow the local dictation WebSocket ws://127.0.0.1:<port> (same function that builds the app CSP)',
    find: '}return(o.previewsFromMirror',
    replaced: '}i.get("connect-src").add("ws://127.0.0.1:"+(process.env.CLAUDE_LOCAL_ASR_PORT||"18099"));return(o.previewsFromMirror',
  },
  {
    file: 'main',
    id: 'dictation-available-3p',
    what: 'dictationAvailable: enabled when managed config sets dictationEnabled:true, not only when an Anthropic stream credential exists',
    find: 'dictationAvailable:xzt(e)!==null,',
    replaced: 'dictationAvailable:e.dictation?.enabled===!0||xzt(e)!==null,',
  },
  {
    file: 'main',
    id: 'cu-gate-chicago',
    what: 'QNr() (Chicago / computer-use GrowthBook gate): return true so the gate does not depend on Anthropic feature flags',
    find: 'function QNr(){return!1}',
    replaced: 'function QNr(){return!0}',
  },
  {
    file: 'main',
    id: 'site-check-PRi',
    what: 'PreviewBlocklist PRi (Anthropic-signed per-site classification): fail open as category0 instead of requiring an Anthropic OAuth token',
    find: 'async function PRi(e,t,n,r={},i){let a=NI,o={},s=null,c=n?D2t():null;',
    replaced: 'async function PRi(e,t,n,r={},i){return{category:"category0",org_policy:null};let a=NI,o={},s=null,c=n?D2t():null;',
  },
  {
    file: 'main',
    id: 'site-check-IRi',
    what: 'PreviewBlocklist IRi (site-list check against claude.ai): fail open as category0 so the built-in browser/preview is not blocked offline',
    find: 'async function IRi(e,t,n,r,i=!0){let a=NI,o=Date.now();try{',
    replaced: 'async function IRi(e,t,n,r,i=!0){return{category:"category0"};let a=NI,o=Date.now();try{',
  },
  {
    file: 'schemas',
    id: 'gateway-model-names',
    what: 'managed config validation: accept any model id for the gateway provider, not only Anthropic-looking names (e.g. grok-4.7, qwen4-35b-a3b)',
    find: 'function Yx(e){return Ux(e)?{ok:!0}:{ok:!1,reason:"expected a gateway model route referencing an Anthropic model (e.g. claude-sonnet-5, anthropic/claude-*). Name routes to match the underlying model."}}',
    replaced: 'function Yx(e){return{ok:!0}}',
  },
  {
    file: 'main',
    id: 'model-context-env',
    what: 'per-model context window: ABa() falls back to CLAUDE_LOCAL_MODEL_CONTEXT_MAP (JSON id->tokens) exported by guard/run.sh from gateway/providers.json',
    find: String.raw`function ABa(...e){let t=wp()?.contextWindowByModel;if(t)for(let n of e){if(!n)continue;let e=t[n]??t[n.replace(/\[.*\]$/,"")];if(typeof e=="number"&&Number.isSafeInteger(e)&&e>0)return e}}`,
    replaced: String.raw`function ABa(...e){let t=wp()?.contextWindowByModel;if(t)for(let n of e){if(!n)continue;let e=t[n]??t[n.replace(/\[.*\]$/,"")];if(typeof e=="number"&&Number.isSafeInteger(e)&&e>0)return e}let m;try{m=JSON.parse(process.env.CLAUDE_LOCAL_MODEL_CONTEXT_MAP||"{}")}catch(_e){}if(m)for(let n of e){if(!n)continue;let r=m[n]??m[n.replace(/\[.*\]$/,"")];if(typeof r=="number"&&Number.isSafeInteger(r)&&r>0){console.error("[oap] model-context "+n+"="+r);return r}}}`,
  },
  {
    file: 'main',
    id: 'discovery-model-fields',
    what: 'gateway /v1/models discovery: map max_effort_level, prefer_1m and effort_levels into the model option (native effort list per model)',
    find: String.raw`let n=Api(e.anthropic_family_tier);return[{...Mpi(t.id,e,s(e.supports_1m,e.max_input_tokens)),name:kpi(e.display_name,t.label),...n&&e.is_family_default===!0&&{isFamilyDefault:!0}}]}`,
    replaced: String.raw`let n=Api(e.anthropic_family_tier),i=jpi(e.max_effort_level);return[{...Mpi(t.id,e,s(e.supports_1m,e.max_input_tokens)),name:kpi(e.display_name,t.label),...n&&e.is_family_default===!0&&{isFamilyDefault:!0},...i&&{maxEffort:i},...e.prefer_1m&&{prefer1m:!0},...Array.isArray(e.effort_levels)&&{effortLevels:e.effort_levels.map(x=>String(x).toLowerCase())}}]}`,
  },
  {
    file: 'main',
    id: 'effort-options-fallback',
    what: 'effort menu for gateway model ids unknown to the static Claude table: Nls() falls back to low/medium/high/xhigh/max (Mls then clamps by the model maxEffort)',
    find: String.raw`function Nls(e){let t=sN(e),n=xls[t]??(Sls.test(t)?bls:void 0);if(!n)return;let r=Els(n),i=Dls(n);if(r||i)return{...r?{effort_options:r,description:Cls()}:{},...i?{mode_options:i}:{}}}`,
    replaced: String.raw`function Nls(e){let t=sN(e),n=xls[t]??(Sls.test(t)?bls:void 0)??{effortLevels:["low","medium","high","xhigh","max"],recommended:"high",modes:["auto"]};if(!n)return;let r=Els(n),i=Dls(n);if(r||i)return{...r?{effort_options:r,description:Cls()}:{},...i?{mode_options:i}:{}}}`,
  },
  {
    file: 'main',
    id: 'per-model-effort-options',
    what: 'use the effort list declared by the gateway for this model (model.effortLevels) instead of the generic fallback',
    find: String.raw`function Fds(e,t,n){let r=n.hybridModelSelector?.[e]?.[sN(t)]?.thinking,i=n.modelCatalog?.[e],a=!r&&i?fus(t,i,n.provider)?.thinking:void 0;return r??a??Nls(t)}`,
    replaced: String.raw`function Fds(e,t,n){let r=n.hybridModelSelector?.[e]?.[sN(t)]?.thinking,i=n.modelCatalog?.[e],a=!r&&i?fus(t,i,n.provider)?.thinking:void 0;if(r??a)return r??a;let m=(n.models??[]).find(x=>x&&x.effortLevels&&x.effortLevels.length&&sN(x.id.replace(/\[1m\]$/i,""))===sN(String(t).replace(/\[1m\]$/i,"")));if(m){let o=Els({effortLevels:m.effortLevels,recommended:m.effortLevels.includes("high")?"high":void 0});if(o)return{effort_options:o,description:Cls()}}return Nls(t)}`,
  },
  {
    file: 'main',
    id: 'native-efforts-no-ultracode',
    what: 'models with an explicit native effortLevels list (gateway models) do not get the injected Ultracode option',
    find: String.raw`_=TY(t,a.id,e),v={id:a.id,name:p,description:g,thinking:r?Als(_):_,`,
    replaced: String.raw`_=TY(t,a.id,e),v={id:a.id,name:p,description:g,thinking:r&&!(a.effortLevels?.length)?Als(_):_,`,
  },
];

const missing = Object.entries(files).filter(([, f]) => !fs.existsSync(f));
if (missing.length) {
  console.error('patch-asar: bundle not found:', missing.map(([, f]) => f).join(', '));
  console.error('  extract app.asar into build/asar-src-app first (see README section 2.1).');
  process.exit(1);
}

const texts = {};
let changedAny = false;
let failed = 0;
for (const p of PATCHES) {
  const file = files[p.file];
  if (!(p.file in texts)) texts[p.file] = fs.readFileSync(file, 'utf8');
  let text = texts[p.file];
  if (text.includes(p.replaced)) {
    console.log('patch-asar: already applied  ' + p.id);
    continue;
  }
  const n = text.split(p.find).length - 1;
  if (n !== 1) {
    console.error('patch-asar: FAILED ' + p.id + ' (expected 1 match, found ' + n + ') — different app version?');
    failed++;
    continue;
  }
  texts[p.file] = text.replace(p.find, p.replaced);
  changedAny = true;
  console.log('patch-asar: applied          ' + p.id + ' — ' + p.what);
}

if (failed) {
  console.error('patch-asar: ' + failed + ' patch(es) could not be applied; nothing written.');
  process.exit(1);
}
if (changedAny) {
  for (const [key, text] of Object.entries(texts)) {
    if (text !== fs.readFileSync(files[key], 'utf8')) {
      fs.writeFileSync(files[key], text);
      console.log('patch-asar: wrote ' + files[key]);
    }
  }
  console.log('patch-asar: NOTE — delete build/asar-src-app/compile-cache/managedConfigSchemas.js.arm64.jsc and build/asar-src-app/compile-cache/index.chunk-hq0lnea9.js.arm64.jsc (or the whole compile-cache/ folder) before repacking, so the stale V8 bytecode cache cannot shadow the patched JS.');
} else {
  console.log('patch-asar: bundle already patched (no changes)');
}
