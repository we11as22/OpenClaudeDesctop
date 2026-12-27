'use strict';
// Local dictation server for Claude Desktop Local (3p).
//
// Emulates the "custom-3p" dictation speech stream the webview expects:
//   - WebSocket endpoint:  ws://127.0.0.1:<port>/user/dictation/stream
//     * subprotocol: "claude.dictation.v1"
//     * client -> server: binary linear16 mono PCM frames (16 kHz), {"type":"KeepAlive"}, {"type":"CloseStream"}
//     * server -> client: {"type":"KeepAliveAck"}, {"type":"TranscriptInterim","data":...},
//                         {"type":"TranscriptText","data":...}, {"type":"TranscriptEndpoint"},
//                         {"type":"TranscriptStreamEnd"}, {"type":"TranscriptError","error_code":...}
//   - Recognition is done by the local Swift helper (asr/speech-helper) using
//     SFSpeechRecognizer with requiresOnDeviceRecognition = true. No network involved.

const path = require('path');
const { spawn } = require('child_process');

function startDictationServer(opts) {
  const { WebSocketServer, port, host = '127.0.0.1', helperPath, log } = opts;
  const LOG = (...a) => { try { if (log) log('[asr]', ...a); } catch (_) {} };

  const wss = new WebSocketServer({
    host,
    port,
    perMessageDeflate: false,
    handleProtocols: (protocols) => {
      const has = (p) => (typeof protocols.has === 'function' ? protocols.has(p) : Array.prototype.indexOf.call(protocols, p) >= 0);
      return has('claude.dictation.v1') ? 'claude.dictation.v1' : false;
    },
  });

  wss.on('listening', () => LOG('listening on ws://' + host + ':' + port + '/user/dictation/stream'));
  wss.on('error', (e) => LOG('server error:', e && e.message ? e.message : e));

  wss.on('connection', (ws, req) => {
    let info = {};
    try { info = Object.fromEntries(new URL(req.url, 'http://127.0.0.1').searchParams); } catch (_) {}
    LOG('session open', JSON.stringify({ path: req.url, protocol: ws.protocol, encoding: info.encoding, sample_rate: info.sample_rate, language: info.language }));

    const args = [];
    if (info.language) args.push('--language', String(info.language));
    if (info.sample_rate) args.push('--sample-rate', String(info.sample_rate));
    args.push('--encoding', String(info.encoding || 'linear16'));

    let child = null;
    let closing = false;
    let ended = false;
    let lastInterim = '';
    let lastPartialAt = 0;
    let closeTimer = null;
    let stdoutBuf = '';
    const t0 = Date.now();
    const el = () => ((Date.now() - t0) / 1000).toFixed(2) + 's';

    const sendJson = (obj) => {
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify(obj)); } catch (_) {}
      }
    };

    // On-device SFSpeechRecognizer does not emit a final/error at a pause: it silently
    // restarts its hypothesis and starts sending partials for the new phrase. Detect that
    // restart and settle the previous phrase instead of overwriting (and losing) it.
    const normText = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const commonPrefixLen = (a, b) => {
      const n = Math.min(a.length, b.length);
      let i = 0;
      while (i < n && a[i] === b[i]) i++;
      return i;
    };
    const isContinuation = (prev, next) => {
      const a = normText(prev), b = normText(next);
      if (!a) return true;
      if (!b) return false;
      if (b.indexOf(a) === 0) return true;                 // grew
      if (a.indexOf(b) === 0) return b.length >= a.length * 0.6; // trailing retraction
      return commonPrefixLen(a, b) >= Math.min(a.length, b.length) * 0.6; // revision, same start
    };
    const isSegmentRestart = (prev, next, gapMs) => {
      if (!prev.trim() || !next.trim()) return false;
      if (isContinuation(prev, next)) return false;
      const a = normText(prev), b = normText(next);
      const cp = commonPrefixLen(a, b);
      // clearly a different, shorter phrase (new utterance after a pause)
      if (b.length / Math.max(1, a.length) < 0.65 && cp < b.length * 0.6) return true;
      // a pause happened and the new text does not continue the old one
      if (gapMs >= 800 && cp < Math.min(a.length, b.length) * 0.5) return true;
      return false;
    };
    const commitSegment = (text, label) => {
      if (!text || !text.trim()) return;
      sendJson({ type: 'TranscriptText', data: text });
      sendJson({ type: 'TranscriptEndpoint' });
      LOG(label || 'final segment', el(), JSON.stringify(text.slice(0, 80)));
    };

    const endSession = () => {
      if (ended) return;
      ended = true;
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      if (ws.readyState === 1) {
        if (lastInterim.trim()) {
          commitSegment(lastInterim, 'final segment (committed at end)');
          lastInterim = '';
        }
        sendJson({ type: 'TranscriptEndpoint' });
        sendJson({ type: 'TranscriptStreamEnd' });
        setTimeout(() => { try { if (ws.readyState === 1) ws.close(1000, 'done'); } catch (_) {} }, 30);
      }
      try { if (child && !child.killed) child.kill('SIGTERM'); } catch (_) {}
      LOG('session end', el());
    };

    const onCloseStream = () => {
      if (closing) return;
      closing = true;
      LOG('CloseStream -> finalizing helper', el());
      try { if (child && child.stdin.writable) child.stdin.end(); } catch (_) {}
      closeTimer = setTimeout(() => { LOG('finalize timeout, ending session'); endSession(); }, 2500);
    };

    const handleHelperEvent = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        lastInterim = '';
        LOG('helper ready', JSON.stringify({ locale: msg.locale, sampleRate: msg.sampleRate, onDevice: msg.onDevice, auth: msg.auth, source: msg.source }));
      } else if (msg.type === 'partial') {
        if (typeof msg.text === 'string' && msg.text.trim()) {
          const prev = lastInterim;
          const now = Date.now();
          const gapMs = lastPartialAt ? now - lastPartialAt : 0;
          let restart = false;
          if (prev.trim() && isSegmentRestart(prev, msg.text, gapMs)) {
            // New utterance after a pause: settle the previous phrase before showing the new one.
            restart = true;
            commitSegment(prev, 'final segment (segment restart)');
            lastInterim = '';
          }
          lastInterim = msg.text;
          lastPartialAt = now;
          LOG('partial', el(), JSON.stringify(msg.text.slice(0, 120))
            + (restart ? ' (RESTART after ' + gapMs + 'ms, prev committed)' : '')
            + (!restart && prev && msg.text.length < prev.length ? ' (SHRANK from ' + prev.length + ')' : ''));
          sendJson({ type: 'TranscriptInterim', data: msg.text });
        }
      } else if (msg.type === 'final') {
        let text = typeof msg.text === 'string' ? msg.text : '';
        let recovered = false;
        const prev = lastInterim;
        if (!text.trim() && prev.trim()) {
          // A pause can make the on-device recognizer finish the segment with empty text;
          // commit the last interim so words spoken before the pause are not lost.
          text = prev;
          recovered = true;
        } else if (prev.trim() && text.trim() && isSegmentRestart(prev, text, lastPartialAt ? Date.now() - lastPartialAt : 0)) {
          // The final belongs to a new utterance than the last interim: settle the old one first.
          commitSegment(prev, 'final segment (segment restart at final)');
        }
        lastInterim = '';
        if (text.trim()) {
          commitSegment(text, recovered ? 'final segment (recovered from interim)' : 'final segment');
        }
      } else if (msg.type === 'error') {
        if (msg.recoverable === true) {
          // Transient recognizer glitch mid-session (e.g. "no speech detected"); commit any
          // interim text first, keep the session open and let the helper start a fresh segment.
          if (lastInterim.trim()) {
            commitSegment(lastInterim, 'final segment (committed interim)');
            lastInterim = '';
          }
          LOG('helper recoverable error', el(), msg.code, msg.message || '');
          return;
        }
        LOG('helper error', msg.code, msg.message || '');
        if (!closing && !ended) {
          sendJson({ type: 'TranscriptError', error_code: String(msg.code || 'stt_error') });
          ended = true;
          try { ws.close(1011, 'asr error'); } catch (_) {}
        }
      } else if (msg.type === 'done') {
        LOG('helper done', el());
      }
    };

    try {
      child = spawn(helperPath, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: path.dirname(helperPath), env: process.env });
    } catch (e) {
      LOG('spawn failed:', e && e.message ? e.message : e);
      sendJson({ type: 'TranscriptError', error_code: 'stt_spawn_failed' });
      try { ws.close(1011, 'spawn failed'); } catch (_) {}
      return;
    }

    child.on('error', (e) => {
      LOG('helper process error:', e && e.message ? e.message : e);
      if (!ended) {
        sendJson({ type: 'TranscriptError', error_code: 'stt_spawn_failed' });
        try { ws.close(1011, 'spawn failed'); } catch (_) {}
        ended = true;
      }
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try { handleHelperEvent(JSON.parse(line)); } catch (_) { LOG('helper non-JSON:', line.slice(0, 200)); }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const s = String(chunk).trim();
      if (s) LOG('helper stderr:', s.slice(0, 300));
    });

    child.on('exit', (code, signal) => {
      LOG('helper exit', JSON.stringify({ code, signal, closing, ended, elapsed: el() }));
      if (!ended) {
        if (closing) {
          endSession();
        } else {
          // Helper died before the client asked to stop: surface an error.
          ended = true;
          if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
          sendJson({ type: 'TranscriptError', error_code: 'stt_helper_exited' });
          try { ws.close(1011, 'helper exited'); } catch (_) {}
        }
      }
    });

    child.stdin.on('error', () => {});

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (child && !closing && !ended && child.stdin.writable) {
          try { child.stdin.write(Buffer.isBuffer(data) ? data : Buffer.from(data)); } catch (_) {}
        }
        return;
      }
      let msg = null;
      try { msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); } catch (_) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'KeepAlive') {
        sendJson({ type: 'KeepAliveAck' });
      } else if (msg.type === 'CloseStream') {
        onCloseStream();
      }
    });

    const teardown = (why) => {
      LOG('socket closed', why, el());
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      try { if (child && !child.killed) child.kill('SIGTERM'); } catch (_) {}
    };
    ws.on('close', (code) => teardown('code=' + code));
    ws.on('error', (e) => teardown('error=' + (e && e.message ? e.message : e)));
  });

  return {
    port,
    host,
    close: () => new Promise((resolve) => wss.close(() => resolve())),
  };
}

module.exports = { startDictationServer };
