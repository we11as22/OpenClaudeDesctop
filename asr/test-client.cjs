'use strict';
// End-to-end test for the local dictation server + Swift helper (no Electron needed).
// Usage: node asr/test-client.cjs [port] [language] [wavPath]
const fs = require('fs');
const path = require('path');
function loadWs() {
  const candidates = [
    'ws',
    path.join(__dirname, '..', 'build', 'asar-src', 'node_modules', 'ws'),
    path.join(__dirname, '..', 'build', 'asar-src-app', 'node_modules', 'ws'),
  ];
  for (const c of candidates) { try { return require(c); } catch (_) {} }
  throw new Error('ws module not found (npm i ws in asr/, or prepare build/asar-src with node_modules)');
}
const WebSocket = loadWs();
const { startDictationServer } = require('./dictation-server.cjs');

const port = Number(process.argv[2] || 18199);
const language = process.argv[3] || 'en';
const wavPath = process.argv[4] || path.join(__dirname, 'test-speech.wav');

function readWavPcm(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let off = 12;
  let fmt = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = b.subarray(off + 8, off + 8 + size);
    if (id === 'fmt ') fmt = { format: body.readUInt16LE(0), channels: body.readUInt16LE(2), sampleRate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    if (id === 'data') return { fmt, pcm: body };
    off += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}

(async () => {
  const { fmt, pcm } = readWavPcm(wavPath);
  console.log('[test] wav format', JSON.stringify(fmt), 'pcm bytes', pcm.length);
  const server = startDictationServer({
    WebSocketServer: WebSocket.WebSocketServer,
    port,
    host: '127.0.0.1',
    helperPath: process.argv[5] || path.join(__dirname, 'speech-helper'),
    log: (...a) => console.log(...a),
  });
  await new Promise((r) => setTimeout(r, 200));

  const url = 'ws://127.0.0.1:' + port + '/user/dictation/stream?encoding=linear16&sample_rate=16000&channels=1&language=' + encodeURIComponent(language) + '&keepalive_ack=true';
  const ws = new WebSocket(url, ['claude.dictation.v1', 'ticket.local-ondevice']);
  const frames = [];
  ws.on('open', () => {
    console.log('[test] open, protocol=' + ws.protocol);
    // Greet with a KeepAlive like the real client does under stall detection.
    ws.send('{"type":"KeepAlive"}');
    // Stream audio in 20ms (640 byte) chunks, real time.
    let off = 0;
    const chunk = 640;
    const iv = setInterval(() => {
      if (off >= pcm.length) {
        clearInterval(iv);
        console.log('[test] audio done, sending KeepAlive + CloseStream');
        ws.send('{"type":"KeepAlive"}');
        setTimeout(() => ws.send('{"type":"CloseStream"}'), 200);
        return;
      }
      ws.send(pcm.subarray(off, Math.min(pcm.length, off + chunk)));
      off += chunk;
    }, 20);
    setTimeout(() => { clearInterval(iv); try { ws.send('{"type":"CloseStream"}'); } catch (_) {} }, 20000);
  });
  ws.on('message', (data, isBinary) => {
    const txt = data.toString('utf8');
    frames.push(txt);
    console.log('[frame]', txt.slice(0, 260));
  });
  ws.on('close', (code, reason) => {
    console.log('[test] closed code=' + code + ' reason=' + reason);
    const types = frames.map((f) => { try { return JSON.parse(f).type; } catch (_) { return '?'; } });
    console.log('[test] summary', JSON.stringify({ count: frames.length, types }));
    const finals = frames.map((f) => { try { return JSON.parse(f); } catch (_) { return null; } }).filter((m) => m && m.type === 'TranscriptText').map((m) => m.data);
    console.log('[test] final text:', JSON.stringify(finals));
    server.close().then(() => process.exit(0));
  });
  ws.on('error', (e) => { console.log('[test] ws error', e.message); });
  setTimeout(() => { console.log('[test] TIMEOUT'); process.exit(1); }, 45000);
})();
