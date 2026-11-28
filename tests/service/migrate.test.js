import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { migrateLegacyData } from '../../service/lib/migrate.js';
import { createApp } from '../../service/lib/app.js';
import { nullLogger, redact } from '../../service/lib/log.js';
import { tmpDataDir } from '../helpers/tmpdata.js';

function legacyFixture(dir, recordingFile) {
  const client = { id: '00000000-0000-4000-8000-000000000001', name: 'Example Client', folderId: '1FakeFolderId_0123456789abcdefgh', folderName: 'Example Client' };
  const job = (over) => ({ id: 'j-' + Math.random().toString(36).slice(2), recordingId: 'r1', createdAt: '2026-10-17T03:00:59.106Z', localPath: recordingFile, filename: path.basename(recordingFile), client, removeAfterUpload: false, status: 'verified', bytesUploaded: 5, attempts: 1, error: null, retryAt: null,
    fileIdentity: { size: 5, mtimeMs: 1792206059089.2397, dev: 1, ino: 2, md5: 'f1f21234a8892add1aeef67da0eca64c' }, remoteId: '17U7cPMEAzRSzcHXwkknqXIW5de53otTM', uploadSession: null, verifiedAt: '2026-10-17T03:01:30.902Z', driveUrl: 'https://drive.google.com/file/d/17U7cPMEAzRSzcHXwkknqXIW5de53otTM/view?usp=drivesdk', ...over });
  const state = { settings: { obsUrl: 'ws://127.0.0.1:4455/', useDetectedOBS: true, removeAfterUpload: false }, selectedClientId: client.id, recording: null, recoveries: [], clients: [client],
    jobs: [job({}), job({ id: 'j-failed', status: 'failed', error: 'boom', remoteId: null, driveUrl: null, verifiedAt: null }), job({ id: 'j-mid', status: 'uploading', remoteId: 'mid', driveUrl: null, verifiedAt: null, localPath: '/nonexistent/gone.mov', filename: 'gone.mov' })] };
  const creds = { oauthClient: { client_id: '123456789012-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-legacysecretvalue123' }, tokens: { access_token: 'ya29.legacyaccess', expires_in: 3599, refresh_token: '1//0legacyrefresh', scope: 'https://www.googleapis.com/auth/drive', token_type: 'Bearer', expiresAt: Date.now() + 3600 * 1000 } };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state)); fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify(creds)); fs.writeFileSync(path.join(dir, 'service.json'), JSON.stringify({ pid: 1, url: 'http://127.0.0.1:1' }));
  return { state, creds, client };
}

test('first start imports the previous version: settings, client, history, Google connection; legacy files untouched; nothing auto-resumes', async () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    const rec = path.join(dir, 'take.mov'); fs.writeFileSync(rec, 'hello');
    const { state, creds, client } = legacyFixture(dir, rec);
    const before = { state: fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), creds: fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8') };
    const detect = () => ({ found: true, enabled: true, port: 4466, password: 'obs-pass', authRequired: true });
    const report = migrateLegacyData(dir, { log: nullLogger, detect });
    assert.equal(report.clients, 1); assert.equal(report.jobs, 3); assert.equal(report.credentials, true); assert.equal(report.tokens, true);
    const app = createApp({ dataDir: dir, log: nullLogger, WebSocketImpl: class { constructor() { throw new Error('no obs'); } } });
    app.settings.store.update((s) => { s.obs.autoConnect = false; });
    const st = app.state();
    assert.equal(st.settings.selectedClientId, client.id);
    assert.equal(st.settings.obs.port, 4466); assert.equal(st.settings.obs.hasPassword, true); assert.equal(st.settings.obs.source, 'detected');
    assert.equal(st.settings.cleanupDefault, false);
    assert.equal(st.clients[0].name, 'Example Client'); assert.equal(st.clients[0].folderId, client.folderId); assert.equal(st.clients[0].verifiedAt, null);
    assert.equal(st.drive.hasCredentials, true); assert.equal(st.drive.connected, true);
    assert.equal(await app.auth.getAccessToken(), 'ya29.legacyaccess', 'imported access token still valid');
    const byId = Object.fromEntries(st.jobs.map((j) => [j.id, j]));
    const verified = st.jobs.find((j) => j.status === 'verified');
    assert.equal(verified.driveUrl, state.jobs[0].driveUrl); assert.equal(verified.remoteFileId, '17U7cPMEAzRSzcHXwkknqXIW5de53otTM'); assert.equal(verified.fingerprint.md5, 'f1f21234a8892add1aeef67da0eca64c'); assert.equal(verified.localRemoved, false);
    assert.equal(byId['j-failed'].status, 'failed'); assert.equal(byId['j-failed'].error, 'boom');
    assert.equal(byId['j-mid'].status, 'attention'); assert.match(byId['j-mid'].error, /Press Retry/); assert.equal(byId['j-mid'].localRemoved, true, 'missing local file recorded honestly');
    assert.ok(st.jobs.every((j) => j.nextAttemptAt > Date.now() + 1e12), 'imported records are not scheduled for automatic work');
    assert.equal(st.migration.from.includes('1.0.3'), true);
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before.state, 'legacy state.json untouched');
    assert.equal(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8'), before.creds, 'legacy credentials.json untouched');
    assert.equal(fs.existsSync(path.join(dir, 'service.json')), true);
    for (const f of ['settings.json', 'clients.json', 'jobs.json', 'google-credentials.json', 'google-tokens.json', 'migration.json']) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, `${f} owner-only`);
    assert.equal(migrateLegacyData(dir, { log: nullLogger, detect }), null, 'runs only once');
    const redacted = redact(JSON.stringify(creds));
    assert.doesNotMatch(redacted, /legacysecretvalue|legacyaccess|legacyrefresh/, 'log redaction covers legacy secret shapes');
    await app.stop();
  } finally { cleanup(); }
});

test('an interrupted import is redone on the next start, and a fresh install is never overwritten by a later legacy file', () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    legacyFixture(dir, path.join(dir, 'x.mov'));
    fs.writeFileSync(path.join(dir, 'migration.json'), JSON.stringify({ status: 'started', at: '2026-10-17T00:00:00Z' }));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ obs: {} }));
    const report = migrateLegacyData(dir, { log: nullLogger, detect: () => ({ found: false }) });
    assert.equal(report.status, 'complete'); assert.equal(report.clients, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'clients.json'), 'utf8')).clients.length, 1);
    assert.match(report.notes.join(' '), /OBS WebSocket settings could not be read/);
  } finally { cleanup(); }
  const fresh = tmpDataDir();
  try {
    fs.writeFileSync(path.join(fresh.dir, 'settings.json'), JSON.stringify({ obs: { port: 1 } }));
    legacyFixture(fresh.dir, path.join(fresh.dir, 'y.mov'));
    assert.equal(migrateLegacyData(fresh.dir, { log: nullLogger }), null, 'existing 1.1.0 data without a marker is a fresh install');
    assert.equal(JSON.parse(fs.readFileSync(path.join(fresh.dir, 'settings.json'), 'utf8')).obs.port, 1);
  } finally { fresh.cleanup(); }
});

test('log redaction keeps numeric status codes but hides tokens', () => {
  assert.equal(redact('OBS failed {"code":207,"closeCode":4009}'), 'OBS failed {"code":207,"closeCode":4009}');
  assert.match(redact('?code=4/0AbCdEf&state=x'), /code=\[redacted\]&state=x/);
  assert.match(redact('Bearer ya29.abc.def'), /Bearer \[redacted\]/);
  assert.match(redact('{"refresh_token":"1//0abc","password":"pw"}'), /"refresh_token":"\[redacted\]","password":"\[redacted\]"/);
});

test('no legacy data means no migration and a clean first start', () => {
  const { dir, cleanup } = tmpDataDir();
  try { assert.equal(migrateLegacyData(dir, { log: nullLogger }), null); assert.equal(fs.existsSync(path.join(dir, 'migration.json')), false); } finally { cleanup(); }
});
