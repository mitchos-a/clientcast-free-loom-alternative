const TRANSIENT_REASONS = new Set(['userRateLimitExceeded', 'rateLimitExceeded', 'backendError', 'internalError', 'transientError']);
export const FILE_FIELDS = 'id,name,size,md5Checksum,parents,trashed,webViewLink,mimeType,driveId,resourceKey';

export class DriveError extends Error {
  constructor(message, { status = null, reason = null, retryable = false } = {}) {
    super(message); this.name = 'DriveError'; this.status = status; this.reason = reason; this.retryable = retryable;
  }
}

export function isTransientStatus(status, reason) {
  if (status === 429 || (status >= 500 && status <= 504)) return true;
  if (status === 403 && TRANSIENT_REASONS.has(reason)) return true;
  return false;
}

/** Thin Google Drive v3 client with auth, refresh-on-401 and error classification. */
export class DriveApi {
  constructor({ auth, fetchImpl = globalThis.fetch, log, apiBase = 'https://www.googleapis.com' }) {
    this.auth = auth; this.fetch = fetchImpl; this.log = log; this.apiBase = apiBase.replace(/\/$/, '');
  }

  /** fetch with Authorization; refreshes once on 401; wraps network failures as retryable DriveError. */
  async fetchWithAuth(url, init = {}, { retryOn401 = true } = {}) {
    const token = await this.auth.getAccessToken();
    const headers = { ...(init.headers || {}), Authorization: `Bearer ${token}` };
    let res;
    try { res = await this.fetch(url, { ...init, headers }); }
    catch (err) { throw new DriveError(`Network error talking to Google Drive: ${err.cause?.message || err.message}`, { retryable: true }); }
    if (res.status === 401 && retryOn401) {
      await this.auth.refresh();
      return this.fetchWithAuth(url, init, { retryOn401: false });
    }
    return res;
  }

  async errorFrom(res, context) {
    let body = null; let text = '';
    try { text = await res.text(); body = JSON.parse(text); } catch { /* not json */ }
    const reason = body?.error?.errors?.[0]?.reason || body?.error?.status || null;
    const message = body?.error?.message || text.slice(0, 200) || res.statusText;
    return new DriveError(`${context}: Google Drive returned ${res.status}${message ? ` (${message})` : ''}`, {
      status: res.status, reason, retryable: isTransientStatus(res.status, reason),
    });
  }

  async request(method, pathname, { query, headers = {}, body, resourceKeys, context } = {}) {
    const url = new URL(this.apiBase + pathname);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const h = { ...headers };
    if (resourceKeys?.length) h['X-Goog-Drive-Resource-Keys'] = resourceKeys.join(',');
    let payload = body;
    if (body && typeof body === 'object' && !Buffer.isBuffer(body)) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json; charset=UTF-8'; }
    const res = await this.fetchWithAuth(url.href, { method, headers: h, body: payload });
    if (!res.ok) throw await this.errorFrom(res, context || `${method} ${pathname}`);
    return res;
  }

  async json(method, pathname, opts) { return (await this.request(method, pathname, opts)).json(); }

  getFile(id, fields = FILE_FIELDS, { resourceKey } = {}) {
    return this.json('GET', `/drive/v3/files/${encodeURIComponent(id)}`, {
      query: { fields, supportsAllDrives: 'true' }, resourceKeys: resourceKey ? [`${id}/${resourceKey}`] : undefined, context: 'Reading file metadata',
    });
  }

  /** Returns the file or null when Drive reports 404. */
  async findFile(id, fields = FILE_FIELDS) {
    try { return await this.getFile(id, fields); }
    catch (err) { if (err.status === 404) return null; throw err; }
  }

  async generateId() {
    const j = await this.json('GET', '/drive/v3/files/generateIds', { query: { count: 1, space: 'drive', type: 'files' }, context: 'Reserving a Drive file ID' });
    const id = j.ids?.[0];
    if (!id) throw new DriveError('Drive did not return a file ID', { retryable: true });
    return id;
  }

  about() { return this.json('GET', '/drive/v3/about', { query: { fields: 'user(emailAddress,displayName)' }, context: 'Reading account' }); }

  /** Confirm the connected account can upload into a pasted folder. */
  async verifyFolder(folderId, resourceKey = null) {
    let f;
    try {
      f = await this.getFile(folderId, 'id,name,mimeType,trashed,driveId,capabilities(canAddChildren),webViewLink', { resourceKey });
    } catch (err) {
      if (err.status === 404) return { ok: false, reason: 'Folder not found, or the connected account has no access to it' };
      if (err.status === 403) return { ok: false, reason: 'The connected account is not allowed to open this folder' };
      throw err;
    }
    if (f.mimeType !== 'application/vnd.google-apps.folder') return { ok: false, reason: 'That link points to a file, not a folder' };
    if (f.trashed) return { ok: false, reason: 'That folder is in the trash' };
    if (!f.capabilities?.canAddChildren) return { ok: false, reason: 'The connected account can view this folder but cannot add files to it' };
    return { ok: true, name: f.name, driveId: f.driveId || null, webViewLink: f.webViewLink || null };
  }
}
