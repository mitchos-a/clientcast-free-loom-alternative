import { EventEmitter } from 'node:events';
import { ObsClient, ObsError, OUTPUT, REQUEST_STATUS } from './client.js';
import { sleep } from '../serial.js';

/**
 * Keeps one obs-websocket connection alive with reconnect/backoff, exposes a
 * status snapshot, and re-emits OBS events in arrival order.
 *
 * Emits: 'connected' (client) as soon as the socket is identified and BEFORE
 * any OBS event is forwarded; 'obs-event'; 'disconnected'; 'status'.
 */
export class ObsManager extends EventEmitter {
  constructor({ settings, log, WebSocketImpl, reconnectMinMs = 1000, reconnectMaxMs = 15000, pollMs = 2000 } = {}) {
    super();
    this.settings = settings; this.log = log; this.WebSocketImpl = WebSocketImpl;
    this.reconnectMinMs = reconnectMinMs; this.reconnectMaxMs = reconnectMaxMs; this.pollMs = pollMs;
    this.enabled = false; this.client = null; this.timer = null; this.pollTimer = null; this.attempts = 0;
    this.status = {
      state: 'disconnected', error: null, obsVersion: null, wsVersion: null, recordDirectory: null,
      record: { active: false, paused: false, timecode: null, bytes: 0 }, connectedAt: null, host: null, port: null,
    };
  }

  start() { this.enabled = true; this.attempts = 0; this._connect(); }

  stop() {
    this.enabled = false;
    clearTimeout(this.timer); this.timer = null;
    clearInterval(this.pollTimer); this.pollTimer = null;
    const client = this.client; this.client = null;
    if (client) client.close();
    this._setStatus({ state: 'disconnected', error: null, record: { active: false, paused: false, timecode: null, bytes: 0 } });
  }

  reconfigure() { this.stop(); this.start(); }

  get connected() { return !!this.client?.connected; }

  _setStatus(patch) { Object.assign(this.status, patch); this.emit('status', this.status); }

  _scheduleReconnect() {
    if (!this.enabled || this.timer) return;
    const delay = Math.min(this.reconnectMaxMs, this.reconnectMinMs * 2 ** Math.min(this.attempts, 6));
    this.attempts += 1;
    this.timer = setTimeout(() => { this.timer = null; this._connect(); }, delay);
    this.timer.unref?.();
  }

  async _connect() {
    if (!this.enabled || this.client) return;
    const obs = this.settings.get().obs;
    this._setStatus({ state: 'connecting', host: obs.host, port: obs.port, error: null });
    const client = new ObsClient({ host: obs.host, port: obs.port, password: obs.password, WebSocketImpl: this.WebSocketImpl });
    this.client = client;
    client.on('identified', () => {
      // Fired before any event can arrive; consumers queue their reconcile here.
      this.emit('connected', client);
    });
    client.on('event', (ev) => {
      if (ev.eventType === 'RecordStateChanged') {
        const d = ev.eventData;
        const rec = { ...this.status.record, active: !!d.outputActive };
        if (d.outputState === OUTPUT.PAUSED) rec.paused = true;
        if (d.outputState === OUTPUT.RESUMED || d.outputState === OUTPUT.STARTED) rec.paused = false;
        this.status.record = rec;
      }
      this.emit('obs-event', ev);
      if (ev.eventType === 'RecordStateChanged') this.emit('status', this.status);
    });
    client.on('error', (err) => this.log?.warn('OBS socket error', { message: err.message }));
    client.on('closed', ({ code, reason }) => {
      if (this.client !== client) return;
      this.client = null;
      clearInterval(this.pollTimer); this.pollTimer = null;
      const authFailed = code === 4009;
      this._setStatus({
        state: this.enabled ? (authFailed ? 'error' : 'reconnecting') : 'disconnected',
        error: this.enabled ? reason : null,
        record: { active: false, paused: false, timecode: null, bytes: 0 },
      });
      this.emit('disconnected', { code, reason });
      if (!authFailed) this._scheduleReconnect();
    });
    try {
      await client.connect();
    } catch (err) {
      if (this.client === client) this.client = null;
      if (!this.enabled) return;
      this._setStatus({ state: 'error', error: err.message });
      if (err.closeCode !== 4009) this._scheduleReconnect();
      return;
    }
    const stale = () => !this.enabled || this.client !== client;
    if (stale()) return;
    this.attempts = 0;
    let version = {};
    try { version = await client.call('GetVersion'); } catch (err) { this.log?.warn('GetVersion failed', { message: err.message }); }
    if (stale()) return;
    let recordDirectory = null;
    try { recordDirectory = (await client.call('GetRecordDirectory')).recordDirectory || null; } catch { /* older OBS */ }
    if (stale()) return;
    this._setStatus({
      state: 'connected', error: null, connectedAt: new Date().toISOString(),
      obsVersion: version.obsVersion || null, wsVersion: version.obsWebSocketVersion || null, recordDirectory,
    });
    this.log?.info('OBS connected', { obsVersion: version.obsVersion, wsVersion: version.obsWebSocketVersion });
    clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => this._poll(), this.pollMs);
    this.pollTimer.unref?.();
    this._poll();
  }

  async _poll() {
    if (!this.connected) return;
    try {
      const s = await this.client.call('GetRecordStatus');
      const rec = { active: !!s.outputActive, paused: !!s.outputPaused, timecode: s.outputTimecode || null, bytes: s.outputBytes || 0 };
      const changed = JSON.stringify(rec) !== JSON.stringify(this.status.record);
      this.status.record = rec;
      if (changed) this.emit('status', this.status);
    } catch { /* transient */ }
  }

  /** Send a request, retrying briefly when OBS reports NotReady. */
  async call(requestType, requestData = {}, { retries = 3 } = {}) {
    if (!this.connected) throw new ObsError('OBS is not connected', { retryable: true });
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.client.call(requestType, requestData);
      } catch (err) {
        if (err.code === REQUEST_STATUS.NOT_READY && attempt < retries) { await sleep(500); continue; }
        throw err;
      }
    }
  }
}
