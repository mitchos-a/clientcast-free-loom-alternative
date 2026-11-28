import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { JsonStore } from '../store.js';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
export const AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URI = 'https://oauth2.googleapis.com/token';
export const REVOKE_URI = 'https://oauth2.googleapis.com/revoke';
const FLOW_TTL_MS = 10 * 60 * 1000;

export class AuthError extends Error {
  constructor(message, { retryable = false } = {}) { super(message); this.name = 'AuthError'; this.retryable = retryable; this.isAuth = true; }
}

/** Validate a Google Cloud "Desktop app" OAuth client JSON download. */
export function validateCredentialsJson(text) {
  let parsed;
  try { parsed = JSON.parse(String(text)); } catch { throw new Error('That file is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object') throw new Error('That file is not an OAuth client JSON');
  if (parsed.web) throw new Error('This is a "Web application" OAuth client. Create a "Desktop app" client and import that JSON instead.');
  if (parsed.type === 'service_account') throw new Error('This is a service account key, not an OAuth client. Create a "Desktop app" OAuth client.');
  const inst = parsed.installed;
  if (!inst || typeof inst !== 'object') throw new Error('Expected an "installed" section. Download the JSON for an OAuth client of type "Desktop app".');
  const { client_id: clientId, client_secret: clientSecret } = inst;
  if (typeof clientId !== 'string' || !/\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('client_id is missing or is not a Google OAuth client ID');
  if (typeof clientSecret !== 'string' || !clientSecret) throw new Error('client_secret is missing from the client JSON');
  return {
    clientId, clientSecret, projectId: typeof inst.project_id === 'string' ? inst.project_id : null,
    authUri: typeof inst.auth_uri === 'string' ? inst.auth_uri : AUTH_URI,
    tokenUri: typeof inst.token_uri === 'string' ? inst.token_uri : TOKEN_URI,
  };
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function page(title, body) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px -apple-system,system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1b1f23"><h1 style="font-size:1.4rem">${title}</h1><p>${body}</p></body>`;
}

/**
 * Google OAuth 2.0 for installed apps: authorization code + PKCE (S256),
 * random state, loopback redirect on 127.0.0.1, offline access, refresh.
 * Emits 'connected', 'disconnected', 'changed'.
 */
export class GoogleAuth extends EventEmitter {
  constructor({ credentialsFile, tokensFile, log, fetchImpl = globalThis.fetch, openUrl, now = Date.now,
    tokenUri = null, authUri = null, revokeUri = REVOKE_URI, apiBase = 'https://www.googleapis.com', scope = DRIVE_SCOPE }) {
    super();
    this.creds = new JsonStore(credentialsFile, {});
    this.tokens = new JsonStore(tokensFile, {});
    this.log = log; this.fetch = fetchImpl; this.openUrl = openUrl; this.now = now;
    this.tokenUriOverride = tokenUri; this.authUriOverride = authUri; this.revokeUri = revokeUri; this.apiBase = apiBase; this.scope = scope;
    this.pending = null;
    this.refreshing = null;
  }

  hasCredentials() { return !!this.creds.load().clientId; }
  credentials() { const c = this.creds.load(); return c.clientId ? c : null; }
  tokenData() { const t = this.tokens.load(); return t.refreshToken || t.accessToken ? t : null; }
  isConnected() { return !!this.tokenData()?.refreshToken; }

  status() {
    const c = this.credentials(); const t = this.tokenData();
    return {
      hasCredentials: !!c,
      clientIdHint: c ? `${c.clientId.slice(0, 14)}…` : null,
      projectId: c?.projectId || null,
      credentialsImportedAt: c?.importedAt || null,
      connected: !!t?.refreshToken,
      email: t?.email || null,
      connectedAt: t?.connectedAt || null,
      signInPending: !!this.pending,
      scope: this.scope,
    };
  }

  importCredentials(text) {
    const v = validateCredentialsJson(text);
    this.creds.save({ ...v, importedAt: new Date().toISOString() });
    this.emit('changed');
    return this.status();
  }

  /** Begin the sign-in flow. Returns the authorization URL (also opened in Chrome). */
  async startFlow() {
    const c = this.credentials();
    if (!c) throw new AuthError('Import your Google OAuth client JSON first');
    this._cancelPending('Replaced by a new sign-in attempt');
    const server = http.createServer((req, res) => this._handleCallback(req, res));
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    const redirectUri = `http://127.0.0.1:${port}`;
    const state = b64url(crypto.randomBytes(32));
    const verifier = b64url(crypto.randomBytes(64));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const url = new URL(this.authUriOverride || c.authUri || AUTH_URI);
    url.search = new URLSearchParams({
      client_id: c.clientId, redirect_uri: redirectUri, response_type: 'code', scope: this.scope,
      access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
    }).toString();
    const timer = setTimeout(() => this._cancelPending('Sign-in timed out after 10 minutes'), FLOW_TTL_MS);
    this.pending = { state, verifier, redirectUri, server, timer, startedAt: this.now() };
    this.emit('changed');
    if (this.openUrl) { Promise.resolve().then(() => this.openUrl(url.href)).catch((err) => this.log?.warn('Could not open browser', { message: err.message })); }
    return { authUrl: url.href, redirectUri };
  }

  cancelFlow() { this._cancelPending('Sign-in cancelled'); }

  _cancelPending(reason) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    try { p.server.closeAllConnections?.(); p.server.close(); } catch { /* ignore */ }
    this.log?.info('OAuth flow closed', { reason });
    this.emit('changed');
  }

  async _handleCallback(req, res) {
    const p = this.pending;
    const url = new URL(req.url || '/', p?.redirectUri || 'http://127.0.0.1');
    const respond = (code, title, body) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(page(title, body)); };
    if (url.pathname !== '/') return respond(404, 'Not found', 'Nothing here.');
    if (req.method !== 'GET') return respond(405, 'Method not allowed', 'Nothing here.');
    if (!p) return respond(400, 'No sign-in in progress', 'Start the Google connection again from ClientCast Settings.');
    const state = url.searchParams.get('state');
    if (!state || state.length !== p.state.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(p.state))) {
      this.log?.warn('OAuth callback rejected: state mismatch');
      return respond(400, 'Sign-in rejected', 'The response did not match the sign-in ClientCast started. Nothing was saved. Try again from Settings.');
    }
    const oauthError = url.searchParams.get('error');
    if (oauthError) {
      this._cancelPending(`Google returned ${oauthError}`);
      return respond(400, 'Sign-in not completed', `Google reported: ${oauthError.replace(/[<>&]/g, '')}. You can close this tab and try again.`);
    }
    const code = url.searchParams.get('code');
    if (!code) return respond(400, 'Sign-in incomplete', 'No authorization code was returned.');
    // Consume the pending flow now so a replayed request cannot exchange twice.
    this.pending = null; clearTimeout(p.timer);
    try {
      const tok = await this._exchange(code, p.verifier, p.redirectUri);
      if (!tok.refresh_token) throw new AuthError('Google did not return a refresh token. Remove ClientCast from your Google account permissions and connect again.');
      const data = {
        accessToken: tok.access_token, refreshToken: tok.refresh_token, scope: tok.scope || this.scope,
        expiresAt: this.now() + Math.max(60, Number(tok.expires_in) || 3600) * 1000, connectedAt: new Date().toISOString(), email: null,
      };
      this.tokens.save(data);
      try { data.email = await this._fetchEmail(data.accessToken); this.tokens.save(data); } catch (err) { this.log?.warn('Could not fetch account email', { message: err.message }); }
      respond(200, 'ClientCast is connected to Google Drive', `Signed in${data.email ? ` as ${data.email}` : ''}. You can close this tab and return to ClientCast.`);
      this.log?.info('Google Drive connected', { email: data.email });
      this.emit('connected', data);
      this.emit('changed');
    } catch (err) {
      this.log?.error('OAuth exchange failed', { message: err.message });
      respond(500, 'Sign-in failed', `${String(err.message).replace(/[<>&]/g, '')} Return to ClientCast and try again.`);
      this.emit('changed');
    } finally {
      setTimeout(() => { try { p.server.closeAllConnections?.(); p.server.close(); } catch { /* ignore */ } }, 500).unref?.();
    }
  }

  _tokenUri() { return this.tokenUriOverride || this.credentials()?.tokenUri || TOKEN_URI; }

  async _postForm(uri, params) {
    let res;
    try {
      res = await this.fetch(uri, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
    } catch (err) {
      throw new AuthError(`Could not reach Google: ${err.message}`, { retryable: true });
    }
    let body = {};
    try { body = await res.json(); } catch { /* empty */ }
    if (!res.ok) {
      const e = body.error || `HTTP ${res.status}`; const d = body.error_description ? ` (${body.error_description})` : '';
      const err = new AuthError(`Google token request failed: ${e}${d}`, { retryable: res.status >= 500 });
      err.oauthError = body.error; err.status = res.status;
      throw err;
    }
    return body;
  }

  _exchange(code, verifier, redirectUri) {
    const c = this.credentials();
    return this._postForm(this._tokenUri(), {
      client_id: c.clientId, client_secret: c.clientSecret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri,
    });
  }

  async _fetchEmail(accessToken) {
    const res = await this.fetch(`${this.apiBase}/drive/v3/about?fields=user(emailAddress,displayName)`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new Error(`about.get returned ${res.status}`);
    const j = await res.json();
    return j.user?.emailAddress || null;
  }

  /** Fill in the account email for a connection imported without one. */
  async backfillEmail() {
    const token = await this.getAccessToken();
    const email = await this._fetchEmail(token);
    if (email) { this.tokens.update((t) => { t.email = email; }); this.emit('changed'); }
    return email;
  }

  async getAccessToken() {
    const t = this.tokenData();
    if (!t?.refreshToken) throw new AuthError('Google Drive is not connected. Connect it in Settings.');
    if (t.accessToken && t.expiresAt - this.now() > 60 * 1000) return t.accessToken;
    return this.refresh();
  }

  refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const t = this.tokenData(); const c = this.credentials();
      if (!t?.refreshToken || !c) throw new AuthError('Google Drive is not connected. Connect it in Settings.');
      try {
        const tok = await this._postForm(this._tokenUri(), { client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'refresh_token', refresh_token: t.refreshToken });
        const data = { ...t, accessToken: tok.access_token, expiresAt: this.now() + Math.max(60, Number(tok.expires_in) || 3600) * 1000 };
        if (tok.refresh_token) data.refreshToken = tok.refresh_token;
        this.tokens.save(data);
        return data.accessToken;
      } catch (err) {
        if (err.oauthError === 'invalid_grant' || err.status === 400 || err.status === 401) {
          this.log?.warn('Refresh token rejected; disconnecting', { error: err.oauthError });
          this._clearTokens();
          throw new AuthError('Google sign-in expired or was revoked. Connect Google Drive again in Settings.');
        }
        throw err;
      } finally { this.refreshing = null; }
    })();
    return this.refreshing;
  }

  _clearTokens() {
    try { fs.rmSync(this.tokens.file, { force: true }); } catch { /* ignore */ }
    this.tokens.data = {};
    this.emit('disconnected');
    this.emit('changed');
  }

  async disconnect() {
    const t = this.tokenData();
    this._cancelPending('Disconnected');
    if (t?.refreshToken) {
      try { await this.fetch(this.revokeUri, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.refreshToken }).toString() }); }
      catch (err) { this.log?.warn('Token revoke failed (continuing)', { message: err.message }); }
    }
    this._clearTokens();
    return this.status();
  }
}
