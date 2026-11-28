import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { newId } from '../serial.js';

export const OP = { HELLO: 0, IDENTIFY: 1, IDENTIFIED: 2, REIDENTIFY: 3, EVENT: 5, REQUEST: 6, RESPONSE: 7 };
export const EVENT_SUB_OUTPUTS = 1 << 6;
export const RPC_VERSION = 1;
export const OUTPUT = {
  STARTING: 'OBS_WEBSOCKET_OUTPUT_STARTING',
  STARTED: 'OBS_WEBSOCKET_OUTPUT_STARTED',
  STOPPING: 'OBS_WEBSOCKET_OUTPUT_STOPPING',
  STOPPED: 'OBS_WEBSOCKET_OUTPUT_STOPPED',
  PAUSED: 'OBS_WEBSOCKET_OUTPUT_PAUSED',
  RESUMED: 'OBS_WEBSOCKET_OUTPUT_RESUMED',
};
export const REQUEST_STATUS = { NOT_READY: 207, OUTPUT_RUNNING: 500, OUTPUT_NOT_RUNNING: 501 };
const CLOSE_REASONS = {
  4009: 'OBS rejected the WebSocket password',
  4010: 'OBS WebSocket RPC version is not supported',
  4007: 'OBS closed the connection before identification',
  4011: 'OBS invalidated the session',
};

export class ObsError extends Error {
  constructor(message, { code = null, closeCode = null, retryable = false } = {}) {
    super(message); this.name = 'ObsError'; this.code = code; this.closeCode = closeCode; this.retryable = retryable;
  }
}

/** obs-websocket v5 authentication string. */
export function buildAuthString(password, salt, challenge) {
  const secret = crypto.createHash('sha256').update(password + salt).digest('base64');
  return crypto.createHash('sha256').update(secret + challenge).digest('base64');
}

/**
 * Minimal obs-websocket v5 client over the platform WebSocket (Node >= 22).
 * Emits: 'identified', 'event' ({eventType, eventData}), 'closed' ({code, reason}), 'error'.
 */
export class ObsClient extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 4455, password = '', eventSubscriptions = EVENT_SUB_OUTPUTS,
    WebSocketImpl = globalThis.WebSocket, connectTimeoutMs = 10000, requestTimeoutMs = 15000 } = {}) {
    super();
    this.url = `ws://${host}:${port}`;
    this.password = password;
    this.eventSubscriptions = eventSubscriptions;
    this.WebSocketImpl = WebSocketImpl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.ws = null;
    this.connected = false;
    this.pending = new Map();
    this.hello = null;
  }

  connect() {
    if (this.ws) return Promise.reject(new ObsError('Already connecting'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (err) reject(err); else resolve(this.hello);
      };
      const timer = setTimeout(() => {
        finish(new ObsError('Timed out connecting to OBS', { retryable: true }));
        try { this.ws?.close(); } catch { /* ignore */ }
      }, this.connectTimeoutMs);
      let ws;
      try {
        ws = new this.WebSocketImpl(this.url, 'obswebsocket.json');
      } catch (err) {
        finish(new ObsError(`Could not open OBS WebSocket: ${err.message}`, { retryable: true }));
        return;
      }
      this.ws = ws;
      ws.addEventListener('message', (ev) => this._onMessage(ev.data, finish));
      ws.addEventListener('error', () => {
        const err = new ObsError('Could not reach OBS. Is OBS running with the WebSocket server enabled?', { retryable: true });
        if (!settled) finish(err); else this.emit('error', err);
      });
      ws.addEventListener('close', (ev) => {
        const code = ev.code; const reason = CLOSE_REASONS[code] || ev.reason || `OBS connection closed (${code})`;
        this.connected = false; this.ws = null;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new ObsError('OBS disconnected before responding', { closeCode: code, retryable: true })); }
        this.pending.clear();
        if (!settled) finish(new ObsError(reason, { closeCode: code, retryable: code !== 4009 }));
        this.emit('closed', { code, reason });
      });
    });
  }

  _onMessage(raw, finish) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return; }
    const d = msg.d || {};
    switch (msg.op) {
      case OP.HELLO: {
        this.hello = d;
        const identify = { rpcVersion: RPC_VERSION, eventSubscriptions: this.eventSubscriptions };
        if (d.authentication) {
          if (!this.password) { finish(new ObsError('OBS requires a WebSocket password', { closeCode: 4009 })); this.close(); return; }
          identify.authentication = buildAuthString(this.password, d.authentication.salt, d.authentication.challenge);
        }
        this._send(OP.IDENTIFY, identify);
        return;
      }
      case OP.IDENTIFIED:
        this.connected = true;
        this.emit('identified', d);
        finish(null);
        return;
      case OP.EVENT:
        this.emit('event', { eventType: d.eventType, eventIntent: d.eventIntent, eventData: d.eventData || {} });
        return;
      case OP.RESPONSE: {
        const p = this.pending.get(d.requestId);
        if (!p) return;
        this.pending.delete(d.requestId); clearTimeout(p.timer);
        const st = d.requestStatus || {};
        if (st.result) p.resolve(d.responseData || {});
        else p.reject(new ObsError(st.comment || `OBS request ${d.requestType} failed (${st.code})`, { code: st.code, retryable: st.code === REQUEST_STATUS.NOT_READY }));
        return;
      }
      default:
    }
  }

  _send(op, d) {
    if (!this.ws) throw new ObsError('OBS is not connected', { retryable: true });
    this.ws.send(JSON.stringify({ op, d }));
  }

  call(requestType, requestData = {}) {
    if (!this.connected) return Promise.reject(new ObsError('OBS is not connected', { retryable: true }));
    const requestId = newId('req');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ObsError(`OBS did not answer ${requestType} in time`, { retryable: true }));
      }, this.requestTimeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      try { this._send(OP.REQUEST, { requestType, requestId, requestData }); }
      catch (err) { clearTimeout(timer); this.pending.delete(requestId); reject(err); }
    });
  }

  close(code = 1000) {
    const ws = this.ws;
    this.connected = false;
    if (ws) { try { ws.close(code); } catch { /* ignore */ } }
  }
}
