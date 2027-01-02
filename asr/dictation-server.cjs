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
//   - Recognition is done by the local Swift helper (asr/speech-helper), normally Apple
//     SpeechAnalyzer + DictationTranscriber (macOS 26+, same models as system Dictation).
//     Helpers that emit streaming:true in their ready event own the final/partial boundaries;
//     legacy SFSpeechRecognizer helpers keep the text-diff heuristics below. No network involved.

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

function startDictationServer(opts) {
  const { WebSocketServer, port, host = '127.0.0.1', helperPath, log } = opts;
  const LOG_FILE = String(process.env.CLAUDE_LOCAL_ASR_LOG_FILE || '').trim();
  const LOG = (...a) => { try { if (log) log('[asr]', ...a); } catch (_) {} if (LOG_FILE) { try { fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' [asr] ' + a.join(' ') + '\n'); } catch (_) {} } };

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
    let streamingHelper = false; // helper emits final/partial itself (DictationTranscriber / TinyASR): trust its boundaries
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
    // restart and settle the previous phrase instead of overwriting (and losing) it — but
    // only after a real pause with unrelated wording: a mid-utterance hypothesis revision
    // (same words, slightly changed prefix) must replace the interim, never commit it.
    const normText = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const tokensOf = (s) => normText(s).split(' ').filter(Boolean);
    const commonPrefixLen = (a, b) => {
      const n = Math.min(a.length, b.length);
      let i = 0;
      while (i < n && a[i] === b[i]) i++;
      return i;
    };
    const tokensOfLower = (s) => tokensOf(s);
    const lcsLen = (ta, tb) => {
      const n = ta.length, m = tb.length;
      if (!n || !m) return 0;
      const prev = new Array(m + 1).fill(0);
      for (let i = 1; i <= n; i++) {
        let diag = 0;
        for (let j = 1; j <= m; j++) {
          const tmp = prev[j];
          prev[j] = ta[i - 1] === tb[j - 1] ? diag + 1 : Math.max(prev[j], prev[j - 1]);
          diag = tmp;
        }
      }
      return prev[m];
    };
    const commonLeadingTokens = (ta, tb) => {
      const n = Math.min(ta.length, tb.length);
      let i = 0;
      while (i < n && ta[i] === tb[i]) i++;
      return i;
    };
    // A fragment worth preserving as its own committed segment even if the next hypothesis is unrelated.
    const substantial = (s) => { const t = tokensOf(s); return t.length >= 2 || normText(s).length >= 8; };
    // Same-utterance revision/growth: prefix relation, growth that still covers all previously heard words,
    // or a short-gap revision that keeps the wording order and a shared start. Anything else is a new utterance
    // and the previous hypothesis is committed first — never silently overwritten.
    const sameUtterance = (prev, next, gapMs) => {
      const a = normText(prev), b = normText(next);
      if (!a || !b) return false;
      if (b.indexOf(a) === 0 || a.indexOf(b) === 0) return true;
      const ta = tokensOfLower(prev), tb = tokensOfLower(next);
      if (!ta.length || !tb.length) return false;
      const lcs = lcsLen(ta, tb);
      if (ta.length < tb.length && lcs === ta.length) return true;       // expanded revision covering old words
      const minLen = Math.min(ta.length, tb.length);
      const leading = commonLeadingTokens(ta, tb);
      if (lcs / minLen >= 0.6 && leading >= Math.max(1, Math.ceil(minLen * 0.4))) return true;
      if (gapMs < 700 && lcs / minLen >= 0.75) return true;
      return false;
    };
    // Safety net: if the recognizer replays the wording already committed moments ago
    // (segment revision), strip the duplicated leading words instead of inserting them again.
    let lastCommitted = '';
    let lastCommittedAt = 0;
    const stripCommittedPrefix = (text) => {
      if (!lastCommitted || Date.now() - lastCommittedAt > 5000) return { text, trimmed: false };
      const want = tokensOf(lastCommitted).length;
      if (want < 4) return { text, trimmed: false };
      const prev = normText(lastCommitted), cur = normText(text);
      if (cur === prev) return { text: '', trimmed: true };
      if (!cur.startsWith(prev + ' ')) return { text, trimmed: false };
      const re = /\S+/g;
      let m, seen = 0, cut = -1;
      while ((m = re.exec(text))) {
        if (seen === want) { cut = m.index; break; }
        seen++;
      }
      if (cut < 0) return { text: '', trimmed: true };
      return { text: text.slice(cut).replace(/^[\s,.;:!?—-]+/, ''), trimmed: true };
    };
    const commitSegment = (text, label) => {
      let out = String(text || '').trim();
      if (!out) return;
      if (!streamingHelper) {
        const stripped = stripCommittedPrefix(out);
        if (stripped.trimmed) {
          LOG('dedupe stripped repeated prefix', JSON.stringify(out.slice(0, 60)));
          out = stripped.text.trim();
          if (!out) return;
        }
      }
      lastCommitted = out;
      lastCommittedAt = Date.now();
      sendJson({ type: 'TranscriptText', data: out });
      sendJson({ type: 'TranscriptEndpoint' });
      LOG(label || 'final segment', el(), JSON.stringify(out.slice(0, 80)));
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
        streamingHelper = msg.streaming === true;
        LOG('helper ready', JSON.stringify({ locale: msg.locale, sampleRate: msg.sampleRate, onDevice: msg.onDevice, auth: msg.auth, source: msg.source, streaming: streamingHelper }));
      } else if (msg.type === 'partial') {
        if (typeof msg.text === 'string' && msg.text.trim()) {
          if (streamingHelper) {
            lastInterim = msg.text;
            lastPartialAt = Date.now();
            LOG('partial', el(), JSON.stringify(msg.text.slice(0, 120)));
            sendJson({ type: 'TranscriptInterim', data: msg.text });
            return;
          }
          const prev = lastInterim;
          const now = Date.now();
          const gapMs = lastPartialAt ? now - lastPartialAt : 0;
          let restart = false;
          if (prev.trim()) {
            const prevNorm = normText(prev), nextNorm = normText(msg.text);
            const prevTok = tokensOf(prev), nextTok = tokensOf(msg.text);
            const temporaryShrink = nextNorm && prevNorm.indexOf(nextNorm) === 0 && nextNorm.length < prevNorm.length * 0.85
              && prevTok.length > Math.max(1, nextTok.length) && substantial(prev);
            if (temporaryShrink && gapMs < 1500) {
              // Recognizer briefly retracted its hypothesis: keep the fuller preview instead of losing words.
              LOG('partial shrink ignored', el(), gapMs + 'ms', JSON.stringify(msg.text.slice(0, 80)));
              return;
            }
            if (!sameUtterance(prev, msg.text, gapMs)) {
              const shouldCommit = gapMs >= 600 || substantial(prev);
              if (shouldCommit) {
                restart = true;
                commitSegment(prev, 'final segment (new utterance after ' + gapMs + 'ms)');
                lastInterim = '';
              } else {
                LOG('partial short unstable replaced', el(), gapMs + 'ms', JSON.stringify(prev.slice(0, 40)), '->', JSON.stringify(msg.text.slice(0, 40)));
              }
            }
          }
          lastInterim = msg.text;
          lastPartialAt = now;
          LOG('partial', el(), JSON.stringify(msg.text.slice(0, 120))
            + (restart ? ' (RESTART after ' + gapMs + 'ms, prev committed)' : '')
            + (!restart && prev && msg.text.length < prev.length ? ' (SHRANK from ' + prev.length + ')' : ''));
          sendJson({ type: 'TranscriptInterim', data: msg.text });
        }
      } else if (msg.type === 'final') {
        const text = typeof msg.text === 'string' ? msg.text : '';
        const prev = lastInterim;
        lastInterim = '';
        if (streamingHelper) {
          if (text.trim()) commitSegment(text, 'final segment');
          return;
        }
        const gapMs = lastPartialAt ? Date.now() - lastPartialAt : 0;
        if (!text.trim() && prev.trim()) {
          // A pause can make the on-device recognizer finish the segment with empty text;
          // commit the last interim so words spoken before the pause are not lost.
          commitSegment(prev, 'final segment (recovered from interim)');
        } else if (prev.trim() && text.trim() && !sameUtterance(prev, text, gapMs)) {
          // The final belongs to a different phrase than the last interim: keep both.
          if (substantial(prev)) commitSegment(prev, 'final segment (previous utterance)');
          commitSegment(text, 'final segment');
        } else if (text.trim()) {
          const pn = normText(prev), tn = normText(text);
          const prevTok = tokensOf(prev), textTok = tokensOf(text);
          if (prev.trim() && pn.indexOf(tn) === 0 && textTok.length < prevTok.length * 0.6 && substantial(prev)) {
            // A short prefix of the already-heard wording: keep the fuller interim.
            commitSegment(prev, 'final segment (kept fuller interim over short final)');
          } else {
            commitSegment(text, 'final segment');
          }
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
