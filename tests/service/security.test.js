import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../service/lib/app.js';
import { createHttpServer } from '../../service/lib/http.js';
import { nullLogger } from '../../service/lib/log.js';
import { GoogleAuth } from '../../service/lib/drive/oauth.js';
import { tmpDataDir } from '../helpers/tmpdata.js';
import { MockDrive } from '../helpers/mock-drive.js';

const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../service/web');
const TOKEN = 'a'.repeat(64);

async function boot() {
  const tmp = tmpDataDir();
  const clock = { offset: 0 };
  const app = createApp({ dataDir: tmp.dir, log: nullLogger, openUrl: async () => true, now: () => Date.now() + clock.offset, WebSocketImpl: class { constructor() { throw new Error('no obs in this test'); } } });
  app.settings.store.update((s) => { s.obs.autoConnect = false; });
  const server = createHttpServer({ app, token: TOKEN, webDir, log: nullLogger });
  const { url, origin } = await server.listen(0);
  app.origin = origin;
  const cookie = `cc_session=${TOKEN}`;
  const stop = async () => { await app.stop(); await server.close(); tmp.cleanup(); };
  return { app, server, url, origin, cookie, stop, tmp, clock };
}

test('local request protections: token, origin, host, body type, traversal, CSP', async () => {
  const { url, origin, cookie, stop } = await boot();
  try {
    assert.equal((await fetch(url)).status, 403, 'index without token is refused');
    const withHeader = await fetch(url, { headers: { 'X-ClientCast-Token': TOKEN } });
    assert.equal(withHeader.status, 200);
    assert.match(withHeader.headers.get('set-cookie'), /cc_session=.*HttpOnly.*SameSite=Strict/);
    assert.match(withHeader.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/);
    assert.equal((await fetch(url, { headers: { 'X-ClientCast-Token': 'b'.repeat(64) } })).status, 403, 'wrong token refused');
    assert.equal((await fetch(`${url}api/state`)).status, 401, 'api without cookie');
    assert.equal((await fetch(`${url}api/state`, { headers: { Cookie: 'cc_session=nope' } })).status, 401, 'api with wrong cookie');
    assert.equal((await fetch(`${url}api/state`, { headers: { Cookie: cookie } })).status, 200, 'api with cookie');
    const post = (extra, body = '{}') => fetch(`${url}api/settings`, { method: 'POST', body, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...extra } });
    assert.equal((await post({})).status, 403, 'mutation without Origin');
    assert.equal((await post({ Origin: 'http://localhost:1' })).status, 403, 'mutation with foreign Origin');
    assert.equal((await post({ Origin: origin, 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'cross-site fetch metadata');
    assert.equal((await post({ Origin: origin, 'Content-Type': 'text/plain' }, 'x=1')).status, 415, 'non-JSON body');
    assert.equal((await post({ Origin: origin }, '{bad')).status, 400, 'invalid JSON');
    assert.equal((await post({ Origin: origin }, JSON.stringify({ cleanupDefault: true }))).status, 200, 'valid mutation');
    const hostStatus = await new Promise((resolve, reject) => { const u = new URL(url); const req = http.request({ host: u.hostname, port: u.port, path: '/healthz', setHost: false, headers: { Host: 'localhost:9' } }, (res) => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(); });
    assert.equal(hostStatus, 400, 'host header must match');
    assert.equal((await fetch(`${url}..%2F..%2Fpackage.json`)).status, 404, 'traversal');
    assert.equal((await fetch(`${url}lib/app.js`)).status, 404, 'non-whitelisted file');
    assert.equal((await fetch(`${url}app.js`)).status, 200, 'whitelisted static');
    const big = await fetch(`${url}api/google/credentials`, { method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ json: 'x'.repeat(600 * 1024) }) });
    assert.equal(big.status, 413, 'oversized body');
    const stateRes = await (await fetch(`${url}api/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(stateRes.settings.obs.password, undefined, 'OBS password never leaves the service');
    assert.equal(stateRes.jobs.find((j) => j.uploadSessionUri), undefined, 'upload session URIs are not exposed');
  } finally { await stop(); }
});

test('bootstrap links are one-time and expire', async () => {
  const { app, url, origin, cookie, stop, clock } = await boot();
  try {
    const r = await (await fetch(`${url}api/bootstrap-link`, { method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.match(r.url, new RegExp(`^${origin}/bootstrap/`));
    const first = await fetch(r.url, { redirect: 'manual' });
    assert.equal(first.status, 302); assert.match(first.headers.get('set-cookie'), /cc_session=/);
    assert.equal((await fetch(r.url, { redirect: 'manual' })).status, 403, 'second use refused');
    const code = app.createBootstrapCode();
    clock.offset = 61_000;
    try { assert.equal(app.consumeBootstrapCode(code), false, 'expired code refused'); } finally { clock.offset = 0; }
    assert.equal((await fetch(`${url}bootstrap/not-a-code`, { redirect: 'manual' })).status, 403);
  } finally { await stop(); }
});

test('OAuth loopback callback validates state, consumes the flow once, and exchanges with PKCE', async () => {
  const drive = new MockDrive(); const base = await drive.start();
  const tmp = tmpDataDir();
  try {
    const auth = new GoogleAuth({ credentialsFile: path.join(tmp.dir, 'c.json'), tokensFile: path.join(tmp.dir, 't.json'), log: nullLogger, tokenUri: `${base}/token`, apiBase: base, openUrl: async () => true });
    auth.importCredentials(JSON.stringify({ installed: { client_id: 'abc.apps.googleusercontent.com', client_secret: 'shh', auth_uri: 'https://accounts.google.com/o/oauth2/v2/auth', token_uri: `${base}/token` } }));
    const { authUrl, redirectUri } = await auth.startFlow();
    const u = new URL(authUrl);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('access_type'), 'offline');
    assert.ok(u.searchParams.get('state').length >= 40);
    assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+$/);
    const state = u.searchParams.get('state');
    const bad = await fetch(`${redirectUri}/?code=abc&state=${state.slice(0, -2)}xx`);
    assert.equal(bad.status, 400, 'wrong state rejected');
    assert.equal(auth.status().signInPending, true, 'flow not consumed by a bad callback');
    assert.equal((await fetch(`${redirectUri}/evil?code=abc&state=${state}`)).status, 404);
    const good = await fetch(`${redirectUri}/?code=the-code&state=${state}`);
    assert.equal(good.status, 200);
    assert.equal(auth.isConnected(), true);
    assert.equal(auth.status().email, 'mitch@example.com');
    assert.equal(drive.lastExchange.code_verifier.length >= 43, true, 'PKCE verifier sent');
    assert.equal(drive.lastExchange.client_id, 'abc.apps.googleusercontent.com');
    assert.equal((await fetch(`${redirectUri}/?code=again&state=${state}`).catch(() => ({ status: 'closed' }))).status !== 200, true, 'replay cannot exchange again');
    assert.equal(await auth.getAccessToken(), 'test-access-token');
    // Refresh path
    auth.tokens.update((t) => { t.expiresAt = Date.now() - 1; });
    assert.equal(await auth.getAccessToken(), 'refreshed-1');
    // Invalid grant disconnects
    auth.tokens.update((t) => { t.refreshToken = 'revoked'; t.expiresAt = 0; });
    await assert.rejects(auth.getAccessToken(), /expired or was revoked/);
    assert.equal(auth.isConnected(), false);
  } finally { await drive.stop(); tmp.cleanup(); }
});

test('credentials JSON validation rejects web, service account and malformed files', async () => {
  const { validateCredentialsJson } = await import('../../service/lib/drive/oauth.js');
  assert.throws(() => validateCredentialsJson('nope'), /not valid JSON/);
  assert.throws(() => validateCredentialsJson(JSON.stringify({ web: { client_id: 'x' } })), /Web application/);
  assert.throws(() => validateCredentialsJson(JSON.stringify({ type: 'service_account' })), /service account/);
  assert.throws(() => validateCredentialsJson(JSON.stringify({ installed: { client_id: 'x', client_secret: 'y' } })), /client_id/);
  assert.throws(() => validateCredentialsJson(JSON.stringify({ installed: { client_id: 'x.apps.googleusercontent.com' } })), /client_secret/);
  const ok = validateCredentialsJson(JSON.stringify({ installed: { client_id: 'x.apps.googleusercontent.com', client_secret: 'y', project_id: 'p' } }));
  assert.equal(ok.projectId, 'p'); assert.match(ok.tokenUri, /oauth2\.googleapis\.com/);
});
