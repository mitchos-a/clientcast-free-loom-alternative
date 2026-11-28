import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';

const b64 = (s) => crypto.createHash('sha256').update(s).digest('base64');

/**
 * Minimal obs-websocket v5 server for tests. Supports auth, GetVersion,
 * GetRecordDirectory, GetRecordStatus, StartRecord, StopRecord, and lets the
 * test emit RecordStateChanged / RecordFileChanged events on demand.
 */
export class MockObs extends EventEmitter {
  constructor({ password = 'secret', authRequired = true, recordDirectory = '/tmp', stopDelayMs = 0 } = {}) {
    super();
    this.password = password; this.authRequired = authRequired; this.recordDirectory = recordDirectory; this.stopDelayMs = stopDelayMs;
    this.recording = false; this.paused = false; this.outputPath = null; this.nextOutputPath = null;
    this.sockets = new Set(); this.requests = []; this.autoStopEvents = true; this.identifiedCount = 0;
  }

  async start() {
    this.wss = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: (protocols) => (protocols.has('obswebsocket.json') ? 'obswebsocket.json' : false) });
    await new Promise((r) => this.wss.once('listening', r));
    this.port = this.wss.address().port;
    this.wss.on('connection', (ws) => this._onConnection(ws));
    return this.port;
  }

  stop() { for (const ws of this.sockets) ws.terminate(); this.sockets.clear(); return new Promise((r) => this.wss.close(() => r())); }

  disconnectAll(code = 1001) { for (const ws of this.sockets) ws.close(code, 'test disconnect'); }

  _onConnection(ws) {
    this.sockets.add(ws);
    ws.identified = false;
    const salt = crypto.randomBytes(8).toString('base64'); const challenge = crypto.randomBytes(8).toString('base64');
    const hello = { obsWebSocketVersion: '5.5.2', rpcVersion: 1 };
    if (this.authRequired) hello.authentication = { challenge, salt };
    ws.send(JSON.stringify({ op: 0, d: hello }));
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.op === 1) {
        if (this.authRequired) {
          const expected = b64(b64(this.password + salt) + challenge);
          if (msg.d.authentication !== expected) { ws.close(4009, 'Authentication failed'); return; }
        }
        ws.identified = true; this.identifiedCount += 1;
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        this.emit('identified', ws);
        return;
      }
      if (msg.op === 6 && ws.identified) this._handleRequest(ws, msg.d);
    });
    ws.on('close', () => this.sockets.delete(ws));
  }

  _respond(ws, d, responseData, status = { result: true, code: 100 }) {
    ws.send(JSON.stringify({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: status, responseData } }));
  }

  _handleRequest(ws, d) {
    this.requests.push(d.requestType);
    this.emit('request', d);
    switch (d.requestType) {
      case 'GetVersion': return this._respond(ws, d, { obsVersion: '31.0.0', obsWebSocketVersion: '5.5.2', rpcVersion: 1 });
      case 'GetRecordDirectory': return this._respond(ws, d, { recordDirectory: this.recordDirectory });
      case 'GetRecordStatus': return this._respond(ws, d, { outputActive: this.recording, outputPaused: this.paused, outputTimecode: '00:00:05.000', outputDuration: 5000, outputBytes: 1234 });
      case 'StartRecord':
        if (this.recording) return this._respond(ws, d, undefined, { result: false, code: 500, comment: 'Output already running' });
        this.recording = true;
        this._respond(ws, d, {});
        if (this.autoStopEvents) { this.emitRecordState('OBS_WEBSOCKET_OUTPUT_STARTING'); this.emitRecordState('OBS_WEBSOCKET_OUTPUT_STARTED'); }
        return undefined;
      case 'StopRecord': {
        if (!this.recording) return this._respond(ws, d, undefined, { result: false, code: 501, comment: 'Output not running' });
        const outputPath = this.nextOutputPath || this.outputPath;
        // Like OBS: acknowledge the request immediately; the file is finished later.
        this._respond(ws, d, { outputPath });
        this.emit('stop-requested', outputPath);
        if (this.autoStopEvents) {
          this.emitRecordState('OBS_WEBSOCKET_OUTPUT_STOPPING');
          setTimeout(() => { this.recording = false; this.emitRecordState('OBS_WEBSOCKET_OUTPUT_STOPPED', outputPath); }, this.stopDelayMs);
        }
        return undefined;
      }
      default: return this._respond(ws, d, undefined, { result: false, code: 204, comment: 'Unknown request' });
    }
  }

  broadcast(eventType, eventData, intent = 64) {
    const payload = JSON.stringify({ op: 5, d: { eventType, eventIntent: intent, eventData } });
    for (const ws of this.sockets) if (ws.identified && ws.readyState === ws.OPEN) ws.send(payload);
  }

  emitRecordState(outputState, outputPath = null) {
    const active = ['OBS_WEBSOCKET_OUTPUT_STARTING', 'OBS_WEBSOCKET_OUTPUT_STARTED', 'OBS_WEBSOCKET_OUTPUT_RESUMED', 'OBS_WEBSOCKET_OUTPUT_PAUSED'].includes(outputState);
    if (outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') this.recording = false;
    if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED') this.recording = true;
    this.broadcast('RecordStateChanged', { outputActive: active, outputState, outputPath });
  }

  emitFileChanged(newOutputPath) { this.broadcast('RecordFileChanged', { newOutputPath }); }
}
