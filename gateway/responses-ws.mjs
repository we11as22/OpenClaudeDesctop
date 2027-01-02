// Persistent OpenAI Responses WebSocket connection (stateful previous_response_id chain).
//
// The ChatGPT-plan token accepts wss://api.openai.com/v1/responses with the responses_websockets beta
// header, and previous_response_id works there with store:false — but only on the same socket. The gateway
// keeps one socket per conversation chain and sends only new input items after the first turn (same
// transport as Codex CLI's ResponsesWebsocketExecutor). Any connect/protocol failure lets the caller fall
// back to the plain HTTP POST path.
import https from 'node:https';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const RESPONSES_WS_BETA = 'responses_websockets=2026-02-06';

function deflateMessage(buf) {
  const out = zlib.deflateRawSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  if (out.length >= 4 && out.readUInt32BE(out.length - 4) === 0x0000ffff) return out.subarray(0, out.length - 4);
  return out;
}
function inflateMessage(buf) {
  return zlib.inflateRawSync(Buffer.concat([buf, Buffer.from([0x00, 0x00, 0xff, 0xff])]), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
}

function encodeClientFrame(text, opcode = 0x1, compress = false) {
  let payload = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
  if (compress && opcode === 0x1) payload = deflateMessage(payload);
  const rsv1 = compress && opcode === 0x1 ? 0x40 : 0;
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2); header[0] = 0x80 | rsv1 | opcode; header[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4); header[0] = 0x80 | rsv1 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10); header[0] = 0x80 | rsv1 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const mask = crypto.randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

export class ResponsesWsConnection {
  constructor({ getToken, log = () => {}, headers = {}, onClose = null, connectTimeoutMs = 15000, requestTimeoutMs = 900000 } = {}) {
    this.getToken = getToken;
    this.log = log;
    this.headers = headers || {};
    this.onClose = onClose || (() => {});
    this.connectTimeoutMs = connectTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.socket = null;
    this.open = false;
    this.deflateOn = false;
    this._connecting = null;
    this._active = null;
    this._acc = Buffer.alloc(0);
    this._msgParts = null;
    this._msgOpcode = 0;
  }

  get isOpen() {
    return !!(this.open && this.socket && !this.socket.destroyed);
  }

  async connect() {
    if (this.isOpen) return;
    if (this._connecting) return this._connecting;
    this._connecting = this._doConnect().finally(() => { this._connecting = null; });
    return this._connecting;
  }

  async _doConnect() {
    const token = await this.getToken();
    const wsKey = crypto.randomBytes(16).toString('base64');
    const headers = {
      Host: 'api.openai.com',
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': wsKey,
      'Sec-WebSocket-Version': '13',
      Authorization: 'Bearer ' + token,
      'OpenAI-Beta': RESPONSES_WS_BETA,
      'Sec-WebSocket-Extensions': 'permessage-deflate; client_max_window_bits; client_no_context_takeover; server_no_context_takeover',
      originator: 'codex_cli_rs',
      ...this.headers,
    };
    return new Promise((resolve, reject) => {
      let settled = false;
      const req = https.request({ host: 'api.openai.com', path: '/v1/responses', method: 'GET', headers });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { req.destroy(); } catch {}
        reject(new Error('ws connect timeout'));
      }, this.connectTimeoutMs);
      if (timer.unref) timer.unref();
      req.on('error', (e) => {
        clearTimeout(timer);
        if (!settled) { settled = true; reject(e); }
      });
      req.on('response', (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          const err = new Error('ws upgrade HTTP ' + res.statusCode + (body ? ': ' + body.replace(/\s+/g, ' ').slice(0, 200) : ''));
          err.status = res.statusCode;
          reject(err);
        });
      });
      req.on('upgrade', (res, socket, head) => {
        clearTimeout(timer);
        if (settled) { try { socket.destroy(); } catch {} return; }
        const ext = String(res.headers['sec-websocket-extensions'] || '');
        if (ext.includes('permessage-deflate')) {
          if (!ext.includes('client_no_context_takeover') || !ext.includes('server_no_context_takeover')) {
            try { socket.destroy(); } catch {}
            reject(new Error('unsupported permessage-deflate params: ' + ext));
            return;
          }
          this.deflateOn = true;
        } else {
          this.deflateOn = false;
        }
        settled = true;
        this.socket = socket;
        this.open = true;
        this._acc = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
        this._msgParts = null;
        this._msgOpcode = 0;
        this._msgCompressed = false;
        socket.setNoDelay(true);
        socket.on('data', (d) => { this._acc = Buffer.concat([this._acc, d]); this._pump(); });
        socket.on('close', () => this._connectionLost(new Error('ws closed')));
        socket.on('end', () => this._connectionLost(new Error('ws ended')));
        socket.on('error', (e) => this._connectionLost(e));
        if (this._acc.length) this._pump();
        resolve();
      });
      req.end();
    });
  }

  _connectionLost(err) {
    if (!this.open && !this.socket) {
      if (this._active) this._finishActive({ reject: err });
      return;
    }
    this.open = false;
    const s = this.socket;
    this.socket = null;
    try { s && s.destroy(); } catch {}
    if (this._active) this._finishActive({ reject: err });
    try { this.onClose(err); } catch {}
  }

  _pump() {
    while (this._acc.length >= 2) {
      const b0 = this._acc[0], b1 = this._acc[1];
      const fin = !!(b0 & 0x80), rsv1 = !!(b0 & 0x40), opcode = b0 & 0x0f;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this._acc.length < 4) return; len = this._acc.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this._acc.length < 10) return; len = Number(this._acc.readBigUInt64BE(2)); off = 10; }
      const masked = !!(b1 & 0x80);
      let maskKey = null;
      if (masked) { if (this._acc.length < off + 4) return; maskKey = this._acc.subarray(off, off + 4); off += 4; }
      if (this._acc.length < off + len) return;
      let payload = this._acc.subarray(off, off + len);
      if (masked) { payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4]; }
      this._acc = this._acc.subarray(off + len);
      this._handleFrame(fin, opcode, payload, rsv1);
    }
  }

  _handleFrame(fin, opcode, payload, rsv1 = false) {
    if (opcode === 0x8) {
      let code = 0, reason = '';
      try {
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2, Math.min(payload.length, 202)).toString('utf8').replace(/\s+/g, ' ').trim();
        }
      } catch {}
      const err = new Error('ws close frame code=' + code + (reason ? ' reason=' + reason : ''));
      err.wsClose = true;
      err.wsCloseCode = code;
      err.wsCloseReason = reason;
      this._connectionLost(err);
      return;
    }
    if (opcode === 0x9) { try { this.socket && this.socket.write(encodeClientFrame(payload, 0xA)); } catch {} return; }
    if (opcode === 0xA) return;
    if (opcode === 0x1 || opcode === 0x2) { this._msgOpcode = opcode; this._msgParts = []; this._msgCompressed = !!rsv1; }
    if (this._msgParts && (opcode === 0x0 || opcode === this._msgOpcode)) this._msgParts.push(Buffer.from(payload));
    if (fin && this._msgParts) {
      let full = Buffer.concat(this._msgParts);
      const op = this._msgOpcode;
      this._msgParts = null;
      if (this._msgCompressed) {
        try { full = inflateMessage(full); }
        catch (e) { this._connectionLost(new Error('ws inflate failed: ' + (e && e.message || e))); return; }
      }
      if (op === 0x1) {
        let ev = null;
        try { ev = JSON.parse(full.toString('utf8')); } catch {}
        if (ev) this._dispatchEvent(ev);
      }
    }
  }

  _dispatchEvent(ev) {
    const active = this._active;
    if (!active) return;
    const t = ev && ev.type;
    let wsErr = null;
    if (t === 'response.failed' || t === 'error') {
      const er = (ev.response && ev.response.error) || ev.error || ev;
      wsErr = new Error('responses ' + ((er && (er.code || er.type)) || 'error') + ': ' + String((er && er.message) || 'upstream error').slice(0, 400));
      wsErr.code = (er && (er.code || er.type)) || '';
      wsErr.wsError = true;
    }
    if (active.onEvent) {
      try { active.onEvent(ev); }
      catch (e) { this._finishActive({ reject: wsErr || e }); return; }
    }
    if (wsErr) { this._finishActive({ reject: wsErr }); return; }
    if (t === 'response.completed' || t === 'response.incomplete') {
      this._finishActive({ resolve: ev });
    }
  }

  _finishActive(done) {
    const active = this._active;
    if (!active) return;
    this._active = null;
    if (active.timer) clearTimeout(active.timer);
    if (active.onAbort && active.signal) { try { active.signal.removeEventListener('abort', active.onAbort); } catch {} }
    if (done.resolve) active.resolve(done.resolve);
    else active.reject(done.reject);
  }

  async request(payload, onEvent = null, { timeoutMs = this.requestTimeoutMs, signal = null } = {}) {
    if (this._active) throw new Error('ws request already in flight');
    if (signal && signal.aborted) throw new Error('ws aborted by client');
    await this.connect();
    if (signal && signal.aborted) throw new Error('ws aborted by client');
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this._finishActive({ reject: new Error('ws request timeout after ' + Math.round(timeoutMs / 1000) + 's') });
          this.close('timeout');
        }, timeoutMs);
        if (timer.unref) timer.unref();
      }
      let onAbort = null;
      if (signal) {
        onAbort = () => {
          this._finishActive({ reject: new Error('ws aborted by client') });
          this.close('aborted');
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this._active = { resolve, reject, onEvent, timer, signal, onAbort };
      try { this.socket.write(encodeClientFrame(JSON.stringify(payload), 0x1, this.deflateOn)); }
      catch (e) { this._finishActive({ reject: e }); }
    });
  }

  close(reason) {
    const s = this.socket;
    const wasOpen = this.open || !!s;
    this.open = false;
    this.socket = null;
    if (this._active) this._finishActive({ reject: new Error('ws closed' + (reason ? ': ' + reason : '')) });
    try { if (s) { s.end && s.end(); s.destroy(); } } catch {}
    if (wasOpen) { try { this.onClose(new Error('ws closed' + (reason ? ': ' + reason : ''))); } catch {} }
  }
}
