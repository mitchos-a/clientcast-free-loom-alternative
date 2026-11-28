import http from 'node:http';
import crypto from 'node:crypto';

/**
 * In-memory stand-in for the Google Drive v3 upload/metadata endpoints plus
 * the OAuth token endpoint. Supports fault injection for resumable uploads.
 */
export class MockDrive {
  constructor() {
    this.files = new Map(); // id -> { id, name, parents, mimeType, data: Buffer, trashed, md5Hidden }
    this.folders = new Map(); // id -> { id, name, canAddChildren, trashed, driveId }
    this.sessions = new Map(); // sid -> { id, metadata, total, received: Buffer[], receivedBytes, expired, complete }
    this.validTokens = new Set(['test-access-token']);
    this.refreshCount = 0; this.idCounter = 0; this.requests = [];
    this.faults = { failChunkOnce: null, dropAfterStoreOnce: false, dropFinalResponseOnce: false, md5HideReads: 0, generateIdFail: 0 };
    this.email = 'mitch@example.com';
  }

  addFolder(id, { name = 'Client Folder', canAddChildren = true, trashed = false, driveId = null } = {}) { this.folders.set(id, { id, name, canAddChildren, trashed, driveId }); return id; }

  async start() {
    this.server = http.createServer((req, res) => this._handle(req, res));
    await new Promise((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = this.server.address().port;
    this.base = `http://127.0.0.1:${this.port}`;
    return this.base;
  }

  stop() { this.server.closeAllConnections?.(); return new Promise((r) => this.server.close(() => r())); }

  fileJson(f) {
    const out = { id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, trashed: !!f.trashed, size: String(f.data.length), webViewLink: `https://drive.google.com/file/d/${f.id}/view?usp=drivesdk`, driveId: f.driveId || undefined };
    if (this.faults.md5HideReads > 0) this.faults.md5HideReads -= 1; else out.md5Checksum = crypto.createHash('md5').update(f.data).digest('hex');
    return out;
  }

  _json(res, status, obj) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
  _error(res, status, message, reason = 'error') { this._json(res, status, { error: { code: status, message, errors: [{ reason, message }] } }); }

  _body(req) { return new Promise((resolve) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); }); }

  async _handle(req, res) {
    const url = new URL(req.url, this.base);
    this.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers });
    if (url.pathname === '/token') {
      const body = new URLSearchParams((await this._body(req)).toString());
      if (body.get('grant_type') === 'refresh_token') {
        if (body.get('refresh_token') !== 'test-refresh-token') return this._json(res, 400, { error: 'invalid_grant' });
        this.refreshCount += 1; const tok = `refreshed-${this.refreshCount}`; this.validTokens.add(tok);
        return this._json(res, 200, { access_token: tok, expires_in: 3600, token_type: 'Bearer' });
      }
      if (body.get('grant_type') === 'authorization_code') {
        if (!body.get('code_verifier') || !body.get('code')) return this._json(res, 400, { error: 'invalid_request' });
        this.lastExchange = Object.fromEntries(body);
        return this._json(res, 200, { access_token: 'test-access-token', refresh_token: 'test-refresh-token', expires_in: 3600, token_type: 'Bearer', scope: 'https://www.googleapis.com/auth/drive' });
      }
      return this._json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/revoke') return this._json(res, 200, {});

    const auth = req.headers.authorization || '';
    const token = auth.replace(/^Bearer\s+/i, '');
    if (!this.validTokens.has(token)) return this._error(res, 401, 'Invalid Credentials', 'authError');

    if (url.pathname === '/drive/v3/about') return this._json(res, 200, { user: { emailAddress: this.email, displayName: 'Mitch' } });

    if (url.pathname === '/drive/v3/files/generateIds') {
      if (this.faults.generateIdFail > 0) { this.faults.generateIdFail -= 1; return this._error(res, 503, 'Backend Error', 'backendError'); }
      this.idCounter += 1; return this._json(res, 200, { kind: 'drive#generatedIds', space: 'drive', ids: [`gen${this.idCounter}`] });
    }

    const fileMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && req.method === 'GET') {
      const id = decodeURIComponent(fileMatch[1]);
      if (this.folders.has(id)) { const f = this.folders.get(id); return this._json(res, 200, { id, name: f.name, mimeType: 'application/vnd.google-apps.folder', trashed: f.trashed, driveId: f.driveId || undefined, capabilities: { canAddChildren: f.canAddChildren }, webViewLink: `https://drive.google.com/drive/folders/${id}` }); }
      const f = this.files.get(id);
      if (!f) return this._error(res, 404, 'File not found', 'notFound');
      return this._json(res, 200, this.fileJson(f));
    }

    if (url.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
      const meta = JSON.parse((await this._body(req)).toString() || '{}');
      if (!meta.id) return this._error(res, 400, 'id required');
      if (this.files.has(meta.id)) return this._error(res, 409, 'A file with this ID already exists', 'duplicate');
      const parent = meta.parents?.[0];
      if (!parent || !this.folders.has(parent)) return this._error(res, 404, 'Parent not found', 'notFound');
      const total = Number(req.headers['x-upload-content-length']);
      const sid = `s${this.sessions.size + 1}`;
      this.sessions.set(sid, { id: meta.id, metadata: meta, total, chunks: [], receivedBytes: 0, expired: false, complete: false, mimeType: req.headers['x-upload-content-type'] || meta.mimeType });
      res.writeHead(200, { Location: `${this.base}/upload/session/${sid}` }); return res.end();
    }

    const sess = url.pathname.match(/^\/upload\/session\/(\w+)$/);
    if (sess && req.method === 'PUT') {
      const s = this.sessions.get(sess[1]);
      if (!s || s.expired) return this._error(res, 404, 'Upload session not found', 'notFound');
      const range = String(req.headers['content-range'] || '');
      const body = await this._body(req);
      const complete = () => {
        s.complete = true;
        const data = Buffer.concat(s.chunks);
        const f = { id: s.id, name: s.metadata.name, parents: s.metadata.parents, mimeType: s.mimeType, data, trashed: false, driveId: this.folders.get(s.metadata.parents[0])?.driveId || null };
        this.files.set(s.id, f);
        if (this.faults.dropFinalResponseOnce) { this.faults.dropFinalResponseOnce = false; req.socket.destroy(); return; }
        this._json(res, 200, this.fileJson(f));
      };
      if (s.complete) { return this._json(res, 200, this.fileJson(this.files.get(s.id))); }
      if (/^bytes \*\//.test(range)) {
        res.writeHead(308, s.receivedBytes ? { Range: `bytes=0-${s.receivedBytes - 1}` } : {}); return res.end();
      }
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (!m) return this._error(res, 400, 'Bad Content-Range');
      const start = Number(m[1]); const end = Number(m[2]);
      if (this.faults.failChunkOnce) { const f = this.faults.failChunkOnce; this.faults.failChunkOnce = null; if (f.status === 'drop') { req.socket.destroy(); return; } return this._error(res, f.status, 'Injected failure', f.reason || 'backendError'); }
      if (start !== s.receivedBytes) { res.writeHead(308, s.receivedBytes ? { Range: `bytes=0-${s.receivedBytes - 1}` } : {}); return res.end(); }
      if (body.length !== end - start + 1) return this._error(res, 400, 'Body length mismatch');
      s.chunks.push(body); s.receivedBytes += body.length;
      if (s.receivedBytes >= s.total) return complete();
      if (this.faults.dropAfterStoreOnce) { this.faults.dropAfterStoreOnce = false; req.socket.destroy(); return; }
      res.writeHead(308, { Range: `bytes=0-${s.receivedBytes - 1}` }); return res.end();
    }
    return this._error(res, 404, `No mock for ${req.method} ${url.pathname}`, 'notFound');
  }

  expireAllSessions() { for (const s of this.sessions.values()) if (!s.complete) s.expired = true; }
}

/** Auth stub for unit tests of the uploader/verifier. */
export function fakeAuth(token = 'test-access-token') {
  return { token, async getAccessToken() { return this.token; }, async refresh() { this.token = 'refreshed-1'; return this.token; }, isConnected: () => true, on() {}, status: () => ({ connected: true }) };
}
