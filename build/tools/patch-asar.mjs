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
  worker: path.join(srcRoot, '.vite', 'build', 'frame-local-worker', 'frameLocalWorker.js'),
  renderer: path.join(srcRoot, '.vite', 'build', 'index.chunk-gdmpmvw5.js'),
  designApp: path.join(srcRoot, 'resources', 'frame', 'types', 'design', 'artifact-type', 'app.js'),
};

// Each patch lists the original snippet (from stock 19.56994.1) and the replacement.
// A patched snippet is recognized by `replaced`, which makes re-runs a no-op.
const PATCHES = [
  {
    file: 'main',
    id: 'csp-connect-src-asr',
    what: 'renderer CSP connect-src: allow the local dictation WebSocket ws://127.0.0.1:<port> (same function that builds the app CSP)',
    find: '}return(o.previewsFromMirror',
    replaced: '}i.get("connect-src").add("ws://127.0.0.1:"+(process.env.CLAUDE_LOCAL_ASR_PORT||"27184"));return(o.previewsFromMirror',
    already: ['connect-src").add("ws://127.0.0.1:"+(process.env.CLAUDE_LOCAL_ASR_PORT||'],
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
    already: ['function Yx(e){/* oap:'],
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
    id: 'local-libs-route',
    what: 'serve /libs/* from app.asar resources/frame/libs (or CLAUDE_LOCAL_LIBS_DIR) on claude-mcp-app scheme',
    find: 'async function kcs(e){if(e.method!=="GET"||!Tno()||Shr(e)!==bo||!bcs(e.url))',
    replaced: 'async function kcs(e){if(e.method==="GET"){let __u;try{__u=new URL(e.url)}catch(_e){}if(__u&&__u.pathname.startsWith("/libs/")){try{let __fs=require("fs"),__path=require("path"),__base=process.env.CLAUDE_LOCAL_LIBS_DIR||__path.join(process.resourcesPath,"app.asar","resources","frame","libs"),__rel=decodeURIComponent(__u.pathname.slice(6)),__full=__path.resolve(__base,__rel);if(!(__full===__path.resolve(__base)||__full.startsWith(__path.resolve(__base)+__path.sep)))return new Response(null,{status:403});let __b=__fs.readFileSync(__full),__x=__path.extname(__full).toLowerCase(),__t={".js":"text/javascript; charset=utf-8",".mjs":"text/javascript; charset=utf-8",".css":"text/css; charset=utf-8",".json":"application/json; charset=utf-8",".woff2":"font/woff2",".woff":"font/woff",".ttf":"font/ttf",".otf":"font/otf",".svg":"image/svg+xml",".png":"image/png",".map":"application/json"};return new Response(new Uint8Array(__b),{headers:{"content-type":__t[__x]||"application/octet-stream","cache-control":"public, max-age=31536000","access-control-allow-origin":"*"}})}catch(_e){return new Response(null,{status:404})}}}if(e.method!=="GET"||!Tno()||Shr(e)!==bo||!bcs(e.url))',
    already: ['if(__u&&__u.pathname.startsWith("/libs/"))'],
  },
  {
    file: 'main',
    id: 'local-libs-head',
    what: '/libs route: accept HEAD and return 404 for a missing file before reading it',
    find: 'if(e.method==="GET"){let __u;try{__u=new URL(e.url)}catch(_e){}if(__u&&__u.pathname.startsWith("/libs/")){try{let __fs=require("fs"),__path=require("path"),__base=process.env.CLAUDE_LOCAL_LIBS_DIR||__path.join(process.resourcesPath,"app.asar","resources","frame","libs"),__rel=decodeURIComponent(__u.pathname.slice(6)),__full=__path.resolve(__base,__rel);if(!(__full===__path.resolve(__base)||__full.startsWith(__path.resolve(__base)+__path.sep)))return new Response(null,{status:403});let __b=__fs.readFileSync(__full),',
    replaced: 'if(e.method==="GET"||e.method==="HEAD"){let __u;try{__u=new URL(e.url)}catch(_e){}if(__u&&__u.pathname.startsWith("/libs/")){try{let __fs=require("fs"),__path=require("path"),__base=process.env.CLAUDE_LOCAL_LIBS_DIR||__path.join(process.resourcesPath,"app.asar","resources","frame","libs"),__rel=decodeURIComponent(__u.pathname.slice(6)),__full=__path.resolve(__base,__rel);if(!(__full===__path.resolve(__base)||__full.startsWith(__path.resolve(__base)+__path.sep)))return new Response(null,{status:403});if(!__fs.existsSync(__full))return new Response(null,{status:404});let __b=e.method==="HEAD"?null:__fs.readFileSync(__full),',
  },
  {
    file: 'main',
    id: 'local-libs-nosniff',
    what: '/libs route: add X-Content-Type-Options: nosniff',
    find: '"cache-control":"public, max-age=31536000","access-control-allow-origin":"*"',
    replaced: '"cache-control":"public, max-age=31536000","access-control-allow-origin":"*","x-content-type-options":"nosniff"',
  },
  {
    file: 'main',
    id: 'mcp-app-libs-csp',
    what: 'MCP app sandbox CSP: allow the claude-mcp-app: scheme (local /libs) in script/style/img/font/media/connect/worker',
    find: "script-src 'unsafe-inline' 'unsafe-eval' blob: data:${i}; style-src 'unsafe-inline'${i}; img-src data: blob:${i}; font-src data:${i}; media-src blob: data:${i}; connect-src ${[\"blob: data:\",...t].join(\" \")}; worker-src blob:${i};",
    replaced: "script-src 'unsafe-inline' 'unsafe-eval' blob: data:${i} claude-mcp-app:; style-src 'unsafe-inline'${i} claude-mcp-app:; img-src data: blob:${i} claude-mcp-app:; font-src data:${i} claude-mcp-app:; media-src blob: data:${i} claude-mcp-app:; connect-src ${[\"blob: data:\",...t].join(\" \")} claude-mcp-app:; worker-src blob:${i} claude-mcp-app:;",
  },
  {
    file: 'main',
    id: 'mcp-app-scheme-fetch',
    what: 'claude-mcp-app scheme privileges: supportFetchAPI + corsEnabled + stream so fetch()/import() work from the sandboxed widget frame',
    find: 'bJt={scheme:yJt,privileges:{standard:!0,secure:!0}}',
    replaced: 'bJt={scheme:yJt,privileges:{standard:!0,secure:!0,supportFetchAPI:!0,corsEnabled:!0,stream:!0}}',
  },
  {
    file: 'worker',
    id: 'appifact-draw-flags',
    what: 'enable local Design/Slides appifact feature flags (except google/phone-remote)',
    find: 'Yv=["appifact_bottom_toolbar","appifact_shell_foot_bar"],Xv=(e=[])=>Object.fromEntries(Yv.filter((t=>e.includes(t))).map((e=>[e,!0])))',
    replaced: 'Yv=["appifact_bottom_toolbar","appifact_shell_foot_bar"],Xv=(e=[])=>Object.fromEntries(e.filter((t=>typeof t==="string"&&!/google|slides_phone/i.test(t))).map((e=>[e,!0])))',
    already: ['e.filter((t=>typeof t==="string"&&!/google|slides_phone/i.test(t)))'],
  },
  {
    file: 'main',
    id: 'cowork-browser-flag',
    what: 'local GrowthBook rule table: enable cowork browser flag 3990395613',
    find: '["3990395613",!1]',
    replaced: '["3990395613",!0]',
  },
  {
    file: 'main',
    id: 'cowork-artifacts-supported',
    what: 'Fpo(): report cowork artifacts as supported (status object zW) instead of hard unavailable',
    find: 'function Fpo(){return{status:"unavailable"}}',
    replaced: 'function Fpo(){return zW}',
  },
  {
    file: 'main',
    id: 'artifacts-pane-supported',
    what: 'wpo(): allow artifacts pane status supported even under app:// (local 3p)',
    find: 'function wpo(){return n_()?{status:"unavailable"}:X("2115990222")?{status:"supported"}:{status:"unavailable"}}',
    replaced: 'function wpo(){return{status:"supported"}}',
  },
  {
    file: 'main',
    id: 'computer-use-allowlist',
    what: 'aPr(): bypass the computer-use allowed-apps readability gate (local single-user 3p)',
    find: 'function aPr(){return!ZMr()||XMr()&&!1}',
    replaced: 'function aPr(){return!1}',
  },
];

// --- renderer chunk: Imagine widget template (fonts + extra local vendor libs) ---
const FONT_FACES = {
  Regular: 'AnthropicSerif-Roman-Web.woff2',
  RegularItalic: 'AnthropicSerif-Roman-Web.woff2',
  Medium: 'AnthropicSerif-Roman-Variable.woff2',
  MediumItalic: 'AnthropicSerif-Roman-Variable.woff2',
  Semibold: 'AnthropicSerif-Roman-Variable.woff2',
  SemiboldItalic: 'AnthropicSerif-Roman-Variable.woff2',
  Bold: 'AnthropicSerif-Roman-Variable.woff2',
  BoldItalic: 'AnthropicSerif-Roman-Variable.woff2',
};
for (const [name, dest] of Object.entries(FONT_FACES)) {
  PATCHES.push({
    file: 'renderer',
    id: 'imagine-font-' + name,
    what: 'Imagine widget anthropic-serif @font-face: serve ' + name + ' from local /libs/fonts instead of assets.claude.ai',
    find: 'url(https://assets.claude.ai/Fonts/AnthropicSerif-Text-' + name + '-Static.otf) format("opentype")',
    replaced: 'url(/libs/fonts/' + dest + '?f=' + name + ') format("woff2")',
  });
}

// Extra Imagine libraries bundled into app.asar/resources/frame/libs/vendor.
// Each entry mirrors the stock u1 table: {local, major|version, cdnjs?, npm?, file}.
const EXTRA_IMAGINE_LIBS = [
  '{local:"/libs/vendor/jquery-3.7.1.min.js",major:3,cdnjs:"jquery",npm:["jquery"],file:/^jquery/}',
  '{local:"/libs/vendor/lodash-4.17.21.min.js",major:4,cdnjs:"lodash.js",npm:["lodash","lodash.js"],file:/^lodash/}',
  '{local:"/libs/vendor/dayjs-1.11.13.min.js",major:1,cdnjs:"dayjs",npm:["dayjs"],file:/^dayjs/}',
  '{local:"/libs/vendor/marked-12.0.2.min.js",version:/^(?:4|5|9|1[0-6])/,cdnjs:"marked",npm:["marked"],file:/^marked/}',
  '{local:"/libs/vendor/animejs-3.2.1.min.js",major:3,cdnjs:"animejs",npm:["animejs"],file:/^anime/}',
  '{local:"/libs/vendor/gsap-3.12.5.min.js",major:3,cdnjs:"gsap",npm:["gsap"],file:/^gsap/}',
  '{local:"/libs/vendor/echarts-5.5.1.min.js",version:/^[45]/,cdnjs:"echarts",npm:["echarts"],file:/^echarts/}',
  '{local:"/libs/vendor/apexcharts-3.54.1.min.js",major:3,cdnjs:"apexcharts",npm:["apexcharts"],file:/^apexcharts/}',
  '{local:"/libs/vendor/html2canvas-1.4.1.min.js",major:1,cdnjs:"html2canvas",npm:["html2canvas"],file:/^html2canvas/}',
  '{local:"/libs/vendor/jspdf-2.5.2.umd.min.js",major:2,cdnjs:"jspdf",npm:["jspdf"],file:/^jspdf/}',
  '{local:"/libs/vendor/cytoscape-3.30.2.min.js",major:3,cdnjs:"cytoscape",npm:["cytoscape"],file:/^cytoscape/}',
  '{local:"/libs/vendor/matter-0.20.0.min.js",major:0,cdnjs:"matter-js",npm:["matter-js"],file:/^matter/}',
  '{local:"/libs/vendor/p5-1.11.3.min.js",major:1,cdnjs:"p5.js",npm:["p5"],file:/^p5/}',
  '{local:"/libs/vendor/vis-network-9.1.9.min.js",version:/^(?:9|10)/,cdnjs:"vis-network",npm:["vis-network"],file:/^vis-network/}',
  '{local:"/libs/vendor/highlight-11.9.0.min.js",major:11,cdnjs:"highlight.js",npm:["highlight.js"],file:/^(highlight|common)/}',
  '{local:"/libs/vendor/mathjs-12.4.0.min.js",version:/^1[0-4]/,cdnjs:"mathjs",npm:["mathjs"],file:/^math/}',
  '{local:"/libs/vendor/luxon-3.4.4.min.js",major:3,cdnjs:"luxon",npm:["luxon"],file:/^luxon/}',
  '{local:"/libs/vendor/moment-2.30.1.min.js",major:2,cdnjs:"moment.js",npm:["moment"],file:/^moment/}',
  '{local:"/libs/vendor/xlsx-0.18.5.full.min.js",major:0,cdnjs:"xlsx",npm:["xlsx"],file:/^xlsx/}',
  '{local:"/libs/vendor/react-18.3.1.production.min.js",major:18,cdnjs:"react",npm:["react"],file:/react/}',
  '{local:"/libs/vendor/react-dom-18.3.1.production.min.js",major:18,cdnjs:"react-dom",npm:["react-dom"],file:/react-dom/}',
  '{local:"/libs/vendor/canvas-confetti-1.9.3.min.js",major:1,cdnjs:"canvas-confetti",npm:["canvas-confetti"],file:/confetti/}',
  '{local:"/libs/vendor/mammoth-1.8.0.min.js",major:1,cdnjs:"mammoth",npm:["mammoth"],file:/mammoth/}',
  '{local:"/libs/vendor/lucide-0.460.0.min.js",major:0,npm:["lucide"],file:/lucide/}',
  '{local:"/libs/vendor/pixi-7.4.2.min.js",version:/^[78]/,cdnjs:"pixi.js",npm:["pixi.js"],file:/^pixi/}',
  '{local:"/libs/vendor/tone-14.7.77.js",major:14,cdnjs:"tone",npm:["tone"],file:/^Tone/}',
  '{local:"/libs/vendor/qrcodejs-1.0.0.min.js",major:1,cdnjs:"qrcodejs",npm:["qrcodejs"],file:/^qrcode/}',
];
PATCHES.push({
  file: 'renderer',
  id: 'imagine-extra-libs',
  what: 'Imagine widget: map ' + EXTRA_IMAGINE_LIBS.length + ' more CDN libraries (jquery, lodash, echarts, gsap, p5, pixi, react, jspdf, ...) to local /libs/vendor files',
  find: '}];function f1(t){',
  replaced: '},' + EXTRA_IMAGINE_LIBS.join(',') + '];function f1(t){',
  already: ['/libs/vendor/jquery-3.7.1.min.js'],
});

PATCHES.push({
  file: 'main',
  id: 'cowork-browser-supported',
  what: 'Tpo(): report the Cowork built-in browser as supported instead of cowork_browser_disabled',
  find: 'function Tpo(){return $P()?{status:"supported"}:{status:"unsupported",reason:"cowork_browser_disabled",unsupportedCode:"unknown"}}',
  replaced: 'function Tpo(){return{status:"supported"}}',
});

PATCHES.push({
  file: 'main',
  id: 'growthbook-local-flags',
  what: 'local GrowthBook table: force-enable Artifact Apps (2701212339), Android Emulator (1403324732), Custom Shortcuts (513457005)',
  find: 'var Xus={11538382:{rule:"remote"}',
  replaced: 'var Xus={2701212339:{rule:"forced",value:!0},1403324732:{rule:"forced",value:!0},513457005:{rule:"forced",value:!0},11538382:{rule:"remote"}',
});

PATCHES.push({
  file: 'renderer',
  id: 'imagine-extra-libs-katex-leaflet',
  what: 'Imagine widget: map KaTeX (katex.min.js + contrib/auto-render.min.js) and Leaflet to local /libs/vendor files',
  find: '}];function f1(t){',
  replaced: '},{local:"/libs/vendor/katex/katex.min.js",major:0,cdnjs:"katex",npm:["katex"],file:/katex/},{local:"/libs/vendor/katex/contrib/auto-render.min.js",major:0,cdnjs:"katex",npm:["katex"],file:/auto-render/},{local:"/libs/vendor/leaflet/leaflet.js",major:1,cdnjs:"leaflet",npm:["leaflet"],file:/leaflet/}];function f1(t){',
  already: ['/libs/vendor/katex/katex.min.js'],
});

PATCHES.push({
  file: 'renderer',
  id: 'imagine-css-rewrite',
  what: 'Imagine widget: rewrite katex/leaflet external stylesheet links to local /libs/vendor CSS before scripts run',
  find: 'async function A1(){const t=[K.querySelectorAll("script[src]:not([data-executed])")',
  replaced: 'async function A1(){for(const __l of K.querySelectorAll("link[rel=stylesheet][href]")){const __h=(__l.getAttribute("href")||"").toLowerCase();let __n=null;if(__h.includes("katex")&&__h.includes(".css"))__n="/libs/vendor/katex/katex.min.css";else if(__h.includes("leaflet")&&__h.includes(".css"))__n="/libs/vendor/leaflet/leaflet.css";if(__n)__l.setAttribute("href",__n);}const t=[K.querySelectorAll("script[src]:not([data-executed])")',
  already: ['link[rel=stylesheet][href]'],
});

PATCHES.push({
  file: 'designApp',
  id: 'design-local-font-Lato',
  what: 'Design font picker: local woff2 for Lato (Google fonts are disabled in 3p frames; T8.local drives @font-face)',
  find: "{family:\"Lato\",generic:\"sans\",weights:[400,700],statics:[100,300,400,700,900],italic:!0}",
  replaced: "{family:\"Lato\",generic:\"sans\",weights:[400,700],statics:[100,300,400,700,900],italic:!0,local:[{file:\"Lato-100-italic.d04f44613eb8cce1.woff2\",weight:\"100\",style:\"italic\"},{file:\"Lato-300-italic.557b2ebbaa821105.woff2\",weight:\"300\",style:\"italic\"},{file:\"Lato-400-italic.5c3360f8439a1a3f.woff2\",weight:\"400\",style:\"italic\"},{file:\"Lato-700-italic.4b833d8ce706a334.woff2\",weight:\"700\",style:\"italic\"},{file:\"Lato-900-italic.a30702089e10a3f6.woff2\",weight:\"900\",style:\"italic\"},{file:\"Lato-100-normal.5010c0df836d8c80.woff2\",weight:\"100\",style:\"normal\"},{file:\"Lato-300-normal.7bb29c58eadc0f0c.woff2\",weight:\"300\",style:\"normal\"},{file:\"Lato-400-normal.d4ae5188a65370ec.woff2\",weight:\"400\",style:\"normal\"},{file:\"Lato-700-normal.7a7ce1a34f3e9944.woff2\",weight:\"700\",style:\"normal\"},{file:\"Lato-900-normal.bd9a6192274f8f2f.woff2\",weight:\"900\",style:\"normal\"}]}",
});

PATCHES.push({
  file: 'designApp',
  id: 'design-local-font-Montserrat',
  what: 'Design font picker: local woff2 for Montserrat (Google fonts are disabled in 3p frames; T8.local drives @font-face)',
  find: "{family:\"Montserrat\",generic:\"sans\",wght:[100,900],italic:!0}",
  replaced: "{family:\"Montserrat\",generic:\"sans\",wght:[100,900],italic:!0,local:[{file:\"Montserrat-var-italic.86589d0b59b31171.woff2\",weight:\"100 900\",style:\"italic\"},{file:\"Montserrat-var-normal.6438d7b8ea9c7c39.woff2\",weight:\"100 900\",style:\"normal\"}]}",
});

PATCHES.push({
  file: 'designApp',
  id: 'design-local-font-Poppins',
  what: 'Design font picker: local woff2 for Poppins (Google fonts are disabled in 3p frames; T8.local drives @font-face)',
  find: "{family:\"Poppins\",generic:\"sans\",statics:[100,200,300,400,500,600,700,800,900],italic:!0}",
  replaced: "{family:\"Poppins\",generic:\"sans\",statics:[100,200,300,400,500,600,700,800,900],italic:!0,local:[{file:\"Poppins-100-italic.53c533d7ace19e97.woff2\",weight:\"100\",style:\"italic\"},{file:\"Poppins-200-italic.c4af361974fcb1d4.woff2\",weight:\"200\",style:\"italic\"},{file:\"Poppins-300-italic.ea61f71f55f2f2e5.woff2\",weight:\"300\",style:\"italic\"},{file:\"Poppins-400-italic.4eaac5c96bd47f9f.woff2\",weight:\"400\",style:\"italic\"},{file:\"Poppins-500-italic.dace3f9d671eae07.woff2\",weight:\"500\",style:\"italic\"},{file:\"Poppins-600-italic.b9e0b57083ed1749.woff2\",weight:\"600\",style:\"italic\"},{file:\"Poppins-700-italic.54c799453c6f2cc8.woff2\",weight:\"700\",style:\"italic\"},{file:\"Poppins-800-italic.b85a2eace2056e6a.woff2\",weight:\"800\",style:\"italic\"},{file:\"Poppins-900-italic.65caf14278434e4f.woff2\",weight:\"900\",style:\"italic\"},{file:\"Poppins-100-normal.ba433c0e3e2ccac3.woff2\",weight:\"100\",style:\"normal\"},{file:\"Poppins-200-normal.244dd57da310b3fe.woff2\",weight:\"200\",style:\"normal\"},{file:\"Poppins-300-normal.643e38d8c288a1da.woff2\",weight:\"300\",style:\"normal\"},{file:\"Poppins-400-normal.3dc5d0c52428fe16.woff2\",weight:\"400\",style:\"normal\"},{file:\"Poppins-500-normal.289e0afc8be731a8.woff2\",weight:\"500\",style:\"normal\"},{file:\"Poppins-600-normal.872e862918591a9e.woff2\",weight:\"600\",style:\"normal\"},{file:\"Poppins-700-normal.197a3cbd7290c242.woff2\",weight:\"700\",style:\"normal\"},{file:\"Poppins-800-normal.4ef5511d8e7b39ae.woff2\",weight:\"800\",style:\"normal\"},{file:\"Poppins-900-normal.d1ebe21db0d30b4c.woff2\",weight:\"900\",style:\"normal\"}]}",
});

PATCHES.push({
  file: 'designApp',
  id: 'design-local-font-Raleway',
  what: 'Design font picker: local woff2 for Raleway (Google fonts are disabled in 3p frames; T8.local drives @font-face)',
  find: "{family:\"Raleway\",generic:\"sans\",wght:[100,900],italic:!0}",
  replaced: "{family:\"Raleway\",generic:\"sans\",wght:[100,900],italic:!0,local:[{file:\"Raleway-var-italic.aadf99b189915dd8.woff2\",weight:\"100 900\",style:\"italic\"},{file:\"Raleway-var-normal.10f1a0ef3f349790.woff2\",weight:\"100 900\",style:\"normal\"}]}",
});

PATCHES.push({
  file: 'designApp',
  id: 'design-local-font-Nunito',
  what: 'Design font picker: local woff2 for Nunito (Google fonts are disabled in 3p frames; T8.local drives @font-face)',
  find: "{family:\"Nunito\",generic:\"sans\",wght:[200,1e3],italic:!0}",
  replaced: "{family:\"Nunito\",generic:\"sans\",wght:[200,1e3],italic:!0,local:[{file:\"Nunito-var-italic.60ad29f2b640800b.woff2\",weight:\"200 1000\",style:\"italic\"},{file:\"Nunito-var-normal.20fc9b6fc618e7c3.woff2\",weight:\"200 1000\",style:\"normal\"}]}",
});

PATCHES.push({
  file: 'designApp',
  id: 'design-local-font-PlayfairDisplay',
  what: 'Design font picker: local woff2 for Playfair Display (Google fonts are disabled in 3p frames; T8.local drives @font-face)',
  find: "{family:\"Playfair Display\",generic:\"serif\",wght:[400,900],italic:!0}",
  replaced: "{family:\"Playfair Display\",generic:\"serif\",wght:[400,900],italic:!0,local:[{file:\"PlayfairDisplay-var-italic.c68530044e7c4ce6.woff2\",weight:\"400 900\",style:\"italic\"},{file:\"PlayfairDisplay-var-normal.5d91eb5d522a0308.woff2\",weight:\"400 900\",style:\"normal\"}]}",
});

PATCHES.push({
  file: 'designApp',
  id: 'design-local-font-Merriweather',
  what: 'Design font picker: local woff2 for Merriweather (Google fonts are disabled in 3p frames; T8.local drives @font-face)',
  find: "{family:\"Merriweather\",generic:\"serif\",weights:[400,700],wght:[300,900],italic:!0}",
  replaced: "{family:\"Merriweather\",generic:\"serif\",weights:[400,700],wght:[300,900],italic:!0,local:[{file:\"Merriweather-var-italic.a81373d3b74e7a7b.woff2\",weight:\"300 900\",style:\"italic\"},{file:\"Merriweather-var-normal.af1be39e2ff60ede.woff2\",weight:\"300 900\",style:\"normal\"}]}",
});

PATCHES.push({
  file: 'designApp',
  id: 'design-local-font-Lora',
  what: 'Design font picker: local woff2 for Lora (Google fonts are disabled in 3p frames; T8.local drives @font-face)',
  find: "{family:\"Lora\",generic:\"serif\",wght:[400,700],italic:!0}",
  replaced: "{family:\"Lora\",generic:\"serif\",wght:[400,700],italic:!0,local:[{file:\"Lora-var-italic.3d536d49566e82a7.woff2\",weight:\"400 700\",style:\"italic\"},{file:\"Lora-var-normal.6b102ab35aa1f2b3.woff2\",weight:\"400 700\",style:\"normal\"}]}",
});

PATCHES.push({
  file: 'renderer',
  id: 'imagine-extra-libs-more',
  what: 'Imagine widget: map pdf.js (+worker), Recharts, Tailwind browser, TensorFlow.js to local /libs/vendor files',
  find: '}];function f1(t){',
  replaced: '},{local:"/libs/vendor/pdfjs/pdf.worker.min.js",major:3,cdnjs:"pdf.js",npm:["pdfjs-dist"],file:/^pdf.worker/},{local:"/libs/vendor/pdfjs/pdf.min.js",major:3,cdnjs:"pdf.js",npm:["pdfjs-dist"],file:/^pdf.min/},{local:"/libs/vendor/recharts-2.12.7.min.js",major:2,cdnjs:"recharts",npm:["recharts"],file:/recharts/i},{local:"/libs/vendor/tailwindcss-browser-4.3.5.js",major:4,npm:["@tailwindcss/browser"],file:/index/},{local:"/libs/vendor/tensorflow-4.22.0.min.js",major:4,cdnjs:"tensorflow",npm:["@tensorflow/tfjs"],file:/^tf/}];function f1(t){',
  already: ['/libs/vendor/pdfjs/pdf.min.js'],
});

PATCHES.push({
  file: 'renderer',
  id: 'imagine-css-rewrite-extra',
  what: 'Imagine widget: rewrite highlight.js stylesheet links to bundled local themes',
  find: 'else if(__h.includes("leaflet")&&__h.includes(".css"))__n="/libs/vendor/leaflet/leaflet.css";if(__n)',
  replaced: 'else if(__h.includes("leaflet")&&__h.includes(".css"))__n="/libs/vendor/leaflet/leaflet.css";else if(__h.includes("highlight")&&__h.includes(".css")){const __t=[["github-dark","github-dark"],["atom-one-dark","atom-one-dark"],["atom-one-light","atom-one-light"],["monokai","monokai"],["vs2015","vs2015"],["nord","nord"],["dracula","nord"],["github","github"],["default","default"],["vs","vs"]];const __m=__t.find(x=>__h.includes(x[0]));__n="/libs/vendor/hljs-themes/"+(__m?__m[1]:"github")+".min.css";}if(__n)',
});

PATCHES.push({
  file: 'renderer',
  id: 'imagine-tailwind-rewrite',
  what: 'Imagine widget: rewrite cdn.tailwindcss.com script tags to the bundled Tailwind Play script',
  find: 'if(__n)__l.setAttribute("href",__n);}const t=[K.querySelectorAll("script[src]:not([data-executed])")',
  replaced: 'if(__n)__l.setAttribute("href",__n);}for(const __s of K.querySelectorAll("script[src]")){const __h=(__s.getAttribute("src")||"").toLowerCase();if(__h.includes("cdn.tailwindcss.com")){__s.removeAttribute("integrity");__s.removeAttribute("crossorigin");__s.setAttribute("src","/libs/vendor/tailwindcss-play.js");}}const t=[K.querySelectorAll("script[src]:not([data-executed])")',
  already: ['cdn.tailwindcss.com'],
});

PATCHES.push({
  file: 'main',
  id: 'local-libs-mime-more',
  what: '/libs route MIME: add application/wasm, application/zip and .whl (Pyodide assets)',
  find: '".png":"image/png",".map":"application/json"}',
  replaced: '".png":"image/png",".map":"application/json",".wasm":"application/wasm",".zip":"application/zip",".whl":"application/octet-stream"}',
});

PATCHES.push({
  file: 'renderer',
  id: 'imagine-extra-libs-mathjax',
  what: 'Imagine widget: map MathJax v3 CDN bundles (es5/tex-*.js) to the local tex-mml-chtml.js (+ woff fonts)',
  find: '}];function f1(t){',
  replaced: '},{local:"/libs/vendor/mathjax/es5/tex-mml-chtml.js",major:3,cdnjs:"mathjax",npm:["mathjax"],file:/^tex/}];function f1(t){',
  already: ['/libs/vendor/mathjax/es5/tex-mml-chtml.js'],
});

PATCHES.push({
  file: 'renderer',
  id: 'imagine-pyodide-rewrite',
  what: 'Imagine widget: rewrite Pyodide CDN script URLs and fetch()/asset URLs (pyodide.js/mjs, wasm, stdlib, lock) to local /libs/vendor/pyodide',
  find: 'const[i,r]=n,o=typeof i=="string"||i instanceof URL?ty.get(String(i)):void 0;return o===void 0?e(...n):e(o,r).then(',
  replaced: 'const[i,r]=n;const __s=typeof i=="string"||i instanceof URL?String(i):"";if(__s.includes("/pyodide/")){const __b=__s.slice(__s.lastIndexOf("/")+1);return e("/libs/vendor/pyodide/"+__b,r).catch(()=>e(...n));}const o=typeof i=="string"||i instanceof URL?ty.get(String(i)):void 0;return o===void 0?e(...n):e(o,r).then(',
});

PATCHES.push({
  file: 'renderer',
  id: 'imagine-pyodide-script-rewrite',
  what: 'Imagine widget: rewrite Pyodide <script src> CDN URLs to local /libs/vendor/pyodide/pyodide.(js|mjs)',
  find: 'if(__h.includes("cdn.tailwindcss.com")){__s.removeAttribute("integrity");__s.removeAttribute("crossorigin");__s.setAttribute("src","/libs/vendor/tailwindcss-play.js");}}const t=[',
  replaced: 'if(__h.includes("cdn.tailwindcss.com")){__s.removeAttribute("integrity");__s.removeAttribute("crossorigin");__s.setAttribute("src","/libs/vendor/tailwindcss-play.js");}else if(__h.includes("pyodide")){__s.removeAttribute("integrity");__s.removeAttribute("crossorigin");__s.setAttribute("src",__h.endsWith(".mjs")?"/libs/vendor/pyodide/pyodide.mjs":"/libs/vendor/pyodide/pyodide.js");}}const t=[',
});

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
  if (text.includes(p.replaced) || (p.already || []).some((s) => text.includes(s))) {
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
