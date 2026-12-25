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
  console.log('patch-asar: NOTE — delete build/asar-src-app/compile-cache/managedConfigSchemas.js.arm64.jsc (or the whole compile-cache/ folder) before repacking, so the stale V8 bytecode cache cannot shadow the patched JS.');
} else {
  console.log('patch-asar: bundle already patched (no changes)');
}
