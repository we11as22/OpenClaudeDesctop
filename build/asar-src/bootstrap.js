// bootstrap.js — Claude Desktop Local (M1)
const path = require('path');
const fs = require('fs');
const electron = require('electron');
const app = electron.app;

const LOG = (...a) => { try { console.error('[bootstrap]', ...a); } catch {} };

// E2E env hooks (CLAUDE_E2E_MANAGED_PLIST etc.) only read process.env when this global is true
try { globalThis.isDeveloperApprovedE2eTestHooksEnabled = true; } catch {}

// ---- defaults when launched directly (Dock/Spotlight) without guard/run.sh or the launcher ----
try {
  const localBase = path.resolve(process.resourcesPath, '../../../../..');
  if (!process.env.CLAUDE_LOCAL_USERDATA && fs.existsSync(path.join(localBase, 'build', 'ud-3p'))) {
    process.env.CLAUDE_LOCAL_USERDATA = path.join(localBase, 'build', 'ud-3p');
  }
  if (!process.env.CLAUDE_LOCAL_MODEL_CONTEXT_MAP) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(localBase, 'gateway', 'providers.json'), 'utf8'));
      const map = {};
      for (const [id, r] of Object.entries(c.routes || {})) {
        const cs = (r.contexts || []).map(Number).filter((x) => Number.isFinite(x) && x > 0);
        if (cs.length) map[id] = Math.max(...cs);
      }
      if (Object.keys(map).length) process.env.CLAUDE_LOCAL_MODEL_CONTEXT_MAP = JSON.stringify(map);
    } catch {}
  }
  const guardUrl = process.env.HTTPS_PROXY || 'http://127.0.0.1:18888';
  if (!process.env.HTTP_PROXY) process.env.HTTP_PROXY = guardUrl;
  if (!process.env.HTTPS_PROXY) process.env.HTTPS_PROXY = guardUrl;
  if (!process.env.ALL_PROXY) process.env.ALL_PROXY = guardUrl;
  if (!process.env.http_proxy) process.env.http_proxy = guardUrl;
  if (!process.env.https_proxy) process.env.https_proxy = guardUrl;
  if (!process.env.all_proxy) process.env.all_proxy = guardUrl;
  // Internal corporate hosts (via /etc/resolver) resolve to private IPs. Chromium's built-in
  // browser only lets a private-resolving page load its CSS/JS when the main document came
  // straight from that private address; through the local guard proxy the peer is 127.0.0.1
  // and every subresource is refused ("Blocked subresource to private-resolving host").
  // Bypass the proxy for those domains (everything else still goes through the guard).
  const INTERNAL_BYPASS = ['*.alfaintra.net', 'alfaintra.net', '*.alfabank.ru', 'alfabank.ru'];
  const NO_PROXY_BASE = process.env.NO_PROXY || process.env.no_proxy || '127.0.0.1,localhost';
  const noProxyMerged = [NO_PROXY_BASE, ...INTERNAL_BYPASS.map((d) => d.replace(/^\*\./, '.'))].join(',');
  process.env.NO_PROXY = noProxyMerged;
  process.env.no_proxy = noProxyMerged;
  if (app && app.commandLine) {
    if (!process.argv.some((a) => String(a).startsWith('--proxy-server'))) {
      try { app.commandLine.appendSwitch('proxy-server', guardUrl); } catch {}
    }
    if (!process.argv.some((a) => String(a).startsWith('--proxy-bypass-list'))) {
      try { app.commandLine.appendSwitch('proxy-bypass-list', [...INTERNAL_BYPASS, '127.0.0.1', 'localhost', '[::1]'].join(';')); } catch {}
    }
  }
} catch (e) { LOG('defaults init error:', e && e.message); }

// ---- isolated profile (не трогаем ~/Library/Application Support/Claude) ----
try {
  if (app && typeof app.setPath === 'function') {
    const home = process.env.HOME || '';
    const ud = process.env.CLAUDE_LOCAL_USERDATA || path.join(home, 'Library', 'Application Support', 'ClaudeLocal');
    fs.mkdirSync(ud, { recursive: true });
    app.setPath('userData', ud);
    const logs = path.join(ud, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    app.setPath('logs', logs);
    LOG('userData ->', ud);
  }
} catch (e) { LOG('userData init error:', e && e.message); }

// ---- managed 3p config ----
try {
  if (!process.env.CLAUDE_E2E_MANAGED_PLIST) {
    const p = path.join(process.resourcesPath, 'managed.plist');
    if (fs.existsSync(p)) process.env.CLAUDE_E2E_MANAGED_PLIST = p;
  }
  LOG('managed plist =', process.env.CLAUDE_E2E_MANAGED_PLIST || '(none)');
} catch (e) { LOG('managed plist error:', e && e.message); }

// ---- kill switches for embedded Claude Code harness ----
const ENV_DEFAULTS = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_GROWTHBOOK: '1',
};
for (const [k, v] of Object.entries(ENV_DEFAULTS)) {
  if (process.env[k] === undefined) process.env[k] = v;
}

// ---- local macOS dictation (3p): local on-device speech recognition instead of the gateway/host ----
// The webview asks the desktop main process for a dictation stream credential
// (claude.web.Dictation.getStreamCredential -> IPC "...Dictation_$_getStreamCredential") and then
// opens a WebSocket to that URL speaking the "claude.dictation.v1" protocol. We hand it a
// loopback URL served by asr/dictation-server.cjs, which pipes PCM to asr/speech-helper
// (SFSpeechRecognizer, requiresOnDeviceRecognition = true).
try {
  // assemble.sh copies asr/ to Claude.app/Contents/Resources/asr; override with CLAUDE_LOCAL_ASR_DIR
  // for dev runs. When the app is run from a build tree that has no copied asr/, fall back to <repo>/asr.
  const bundledAsrDir = path.join(process.resourcesPath, 'asr');
  const asrDir = process.env.CLAUDE_LOCAL_ASR_DIR
    || (fs.existsSync(path.join(bundledAsrDir, 'dictation-server.cjs'))
      ? bundledAsrDir
      : path.join(path.resolve(process.resourcesPath, '../../../../..'), 'asr'));
  const asrPort = parseInt(process.env.CLAUDE_LOCAL_ASR_PORT || '27184', 10);
  const { WebSocketServer } = require('ws');
  const asr = require(path.join(asrDir, 'dictation-server.cjs'));
  const asrInfo = asr.startDictationServer({
    WebSocketServer,
    port: asrPort,
    host: '127.0.0.1',
    helperPath: (() => {
      // macOS TCC reads NSSpeechRecognitionUsageDescription from the *responsible* process's
      // bundle Info.plist. The helper lives in SpeechHelper.app and is launched through
      // disclaim-spawn (responsibility_spawnattrs_setdisclaim) so TCC attributes it to the helper
      // bundle instead of inheriting the outer terminal/agent host (which has no usage string and
      // would make TCC SIGABRT the helper).
      const bundled = path.join(asrDir, 'SpeechHelper.app', 'Contents', 'MacOS', 'speech-helper');
      const real = fs.existsSync(bundled) ? bundled : path.join(asrDir, 'speech-helper');
      const launcher = path.join(asrDir, 'disclaim-spawn');
      if (fs.existsSync(launcher)) {
        process.env.SPEECH_HELPER_BIN = real;
        return launcher;
      }
      return real;
    })(),
    log: LOG,
  });
  const asrStreamUrl = 'ws://127.0.0.1:' + asrInfo.port + '/user/dictation/stream';
  // The IPC bridge (co(...).for(webContents)) registers handlers on webContents.ipc (an own,
  // writable object per webContents), so intercept at creation time.
  app.on('web-contents-created', (_event, contents) => {
    try {
      LOG('asr: web-contents-created id=', contents && contents.id, 'type=', contents && contents.getType && contents.getType());
      const ipc = contents && contents.ipc;
      LOG('asr: contents.ipc =', !!ipc, 'patched=', !!(ipc && ipc.__asrPatched));
      if (!ipc || ipc.__asrPatched) return;
      const origHandle = ipc.handle.bind(ipc);
      ipc.handle = function (channel, listener) {
        if (typeof channel === 'string' && channel.indexOf('Dictation_$_getStreamCredential') !== -1) {
          LOG('asr: intercepting dictation credential IPC', channel, '->', asrStreamUrl);
          return origHandle(channel, async () => ({ url: asrStreamUrl, ticket: 'local-ondevice', maxSeconds: 600 }));
        }
        return origHandle(channel, listener);
      };
      ipc.__asrPatched = true;
      LOG('asr: patched contents.ipc id=', contents.id);
    } catch (e) { LOG('asr: web-contents patch error:', e && e.message); }
  });
  LOG('asr: local dictation server started at', asrStreamUrl);
} catch (e) { LOG('asr init error:', e && e.stack || e); }

// ---- opt-in dictation diagnostics (CLAUDE_LOCAL_DICTATION_DEBUG=1) ----
if (process.env.CLAUDE_LOCAL_DICTATION_DEBUG === '1') {
  app.on('web-contents-created', (_event, contents) => {
    try {
      if (!contents || (contents.getType && contents.getType() !== 'window')) return;
      contents.on('console-message', (...args) => {
        try {
          const first = args[0];
          const msg = first && typeof first === 'object' && typeof first.message === 'string' ? first.message : String(args[2] !== undefined ? args[2] : first);
          if (/Content Security Policy|dictation|Dictate|Microphone|speech/i.test(msg)) LOG('web console:', msg.slice(0, 400));
        } catch {}
      });
      contents.on('did-finish-load', () => {
        const probe = "(function(){try{var cw=globalThis['claude.web'];var st=null;try{st=cw&&cw.ManagedConfig&&cw.ManagedConfig.managedRendererConfigStore&&cw.ManagedConfig.managedRendererConfigStore.getStateSync?cw.ManagedConfig.managedRendererConfigStore.getStateSync():null;}catch(e){st={err:String(e&&e.message||e)};}var btns=Array.prototype.slice.call(document.querySelectorAll('button')).map(function(b){return b.getAttribute('aria-label')||'';}).filter(function(l){return /dictat/i.test(l);});return {href:location.href, dictationAvailable: st?st.dictationAvailable:'no-store', dictButtons: btns};}catch(e){return {error:String(e&&e.message||e)};}})()";
        const wsTest = "(function(){return new Promise(function(res){try{var ws=new WebSocket('ws://127.0.0.1:27184/user/dictation/stream');var done=false;function fin(v){if(done)return;done=true;try{ws.close();}catch(_){}res(v);}ws.onopen=function(){fin('open:'+ws.protocol);};ws.onerror=function(){fin('error');};ws.onclose=function(e){fin('close:'+e.code);};setTimeout(function(){fin('timeout');},4000);}catch(e){res('throw:'+(e&&e.message||e));}})})()";
        let n = 0, clicked = false;
        const iv = setInterval(() => {
          n++;
          contents.executeJavaScript(probe, true).then((r) => {
            LOG('asr: renderer probe #' + n, JSON.stringify(r));
            const ready = r && typeof r === 'object' && r.dictationAvailable === true;
            if (n === 4 && process.env.CLAUDE_LOCAL_DICTATION_WS_TEST === '1') {
              contents.executeJavaScript(wsTest, true).then((w) => LOG('asr: ws csp probe ->', w)).catch((e) => LOG('asr: ws csp probe error', e && e.message));
            }
            if (n >= 4 && process.env.CLAUDE_LOCAL_DICTATION_AUTOCLICK === '1' && !clicked && ready) {
              clicked = true;
              const click = "(function(){var all=document.querySelectorAll('button');for(var i=0;i<all.length;i++){var l=all[i].getAttribute('aria-label')||'';if(/^Dictate$/i.test(l)){all[i].click();return 'clicked:'+l;}}return 'no-button';})()";
              contents.executeJavaScript(click, true).then((c) => LOG('asr: autockick ->', c)).catch((e) => LOG('asr: autockick error', e && e.message));
            }
          }).catch((e) => LOG('asr: renderer probe error #' + n, e && e.message));
          if (n >= 6) clearInterval(iv);
        }, 3000);
      });
    } catch (e) { LOG('asr: debug hook error:', e && e.message); }
  });
}

LOG('requiring launcher...');
try {
  require('./.vite/build/launcher.js');
} catch (e) {
  LOG('launcher require failed:', e && e.stack || e);
  throw e;
}
