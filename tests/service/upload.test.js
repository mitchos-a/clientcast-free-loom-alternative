import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DriveApi } from '../../service/lib/drive/api.js';
import { verifyRemote } from '../../service/lib/drive/verify.js';
import { removeLocalCopy } from '../../service/lib/queue/cleanup.js';
import { JobQueue } from '../../service/lib/queue/jobs.js';
import { fingerprintFile } from '../../service/lib/recording/fingerprint.js';
import { nullLogger } from '../../service/lib/log.js';
import { MockDrive, fakeAuth } from '../helpers/mock-drive.js';
import { tmpDataDir, until } from '../helpers/tmpdata.js';

const CHUNK = 256 * 1024;
const snapshot = { clientId: 'c1', clientName: 'Acme', folderId: 'folderA', folderUrl: 'https://drive.google.com/drive/folders/folderA', folderName: 'Acme Videos', resourceKey: null, driveId: null };

async function rig({ size = CHUNK * 4 + 1234, cleanup = false } = {}) {
  const tmp = tmpDataDir();
  const drive = new MockDrive(); const base = await drive.start(); drive.addFolder('folderA', { name: 'Acme Videos' });
  const auth = fakeAuth();
  const api = new DriveApi({ auth, log: nullLogger, apiBase: base });
  const file = path.join(tmp.dir, 'take.mkv'); const data = crypto.randomBytes(size); fs.writeFileSync(file, data);
  const jobs = new JobQueue({ file: path.join(tmp.dir, 'jobs.json'), log: nullLogger, api, clients: { snapshot: () => snapshot }, settings: { get: () => ({ cleanupDefault: false }) },
    stabilizeOpts: { pollMs: 10, stableMs: 50, timeoutMs: 2000 }, uploadOpts: { chunkSize: CHUNK }, verifyOpts: { attempts: 4, delayMs: 10 }, backoffBaseMs: 10, backoffMaxMs: 50 });
  const create = () => jobs.create({ recordingId: 'r1', sessionId: 's1', sourcePath: file, clientSnapshot: snapshot, cleanup });
  const stop = async () => { jobs.stop(); await drive.stop(); tmp.cleanup(); };
  const chunkPuts = () => drive.requests.filter((q) => q.method === 'PUT' && q.path.startsWith('/upload/session/') && !/^bytes \*/.test(q.headers['content-range'] || ''));
  return { tmp, drive, base, auth, api, file, data, jobs, create, stop, chunkPuts };
}
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');

test('happy path: resumable upload in 256 KiB chunks, verified against size, md5, folder and trash state; local copy kept', async () => {
  const r = await rig();
  try {
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'verified', { timeout: 8000, message: 'verified' });
    const j = r.jobs.get(job.id);
    assert.equal(j.driveUrl, `https://drive.google.com/file/d/${j.remoteFileId}/view?usp=drivesdk`);
    assert.equal(j.remote.md5Checksum, md5(r.data));
    assert.equal(r.drive.files.get(j.remoteFileId).data.equals(r.data), true, 'bytes identical');
    assert.equal(r.drive.files.get(j.remoteFileId).parents[0], 'folderA');
    const init = r.drive.requests.find((q) => q.path === '/upload/drive/v3/files');
    assert.equal(init.query.uploadType, 'resumable'); assert.equal(init.query.supportsAllDrives, 'true');
    assert.equal(init.headers['x-upload-content-type'], 'video/x-matroska');
    assert.equal(init.headers['x-upload-content-length'], String(r.data.length));
    assert.equal(r.chunkPuts().length, 5, 'four full chunks plus the tail');
    assert.ok(r.chunkPuts().every((q) => /^bytes \d+-\d+\/\d+$/.test(q.headers['content-range'])));
    assert.equal(fs.existsSync(r.file), true, 'cleanup off: local kept');
    assert.equal(j.localRemoved, false);
    assert.equal(j.history.at(-1).event.includes('Verified'), true);
  } finally { await r.stop(); }
});

test('an interrupted upload resumes from the bytes Drive acknowledged, with one session and no duplicate bytes', async () => {
  const r = await rig();
  try {
    r.drive.faults.dropAfterStoreOnce = true; // server stores chunk 1 but the client never sees the 308
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'verified', { timeout: 8000 });
    const j = r.jobs.get(job.id);
    assert.equal(r.drive.sessions.size, 1, 'same session reused');
    const statusQueries = r.drive.requests.filter((q) => /^bytes \*/.test(q.headers['content-range'] || ''));
    assert.ok(statusQueries.length >= 1, 'queried Drive for acknowledged bytes before resuming');
    assert.equal(r.drive.files.get(j.remoteFileId).data.equals(r.data), true);
    assert.equal(j.attempts, 0, 'attempt counter reset after success');
    assert.ok(j.history.some((h) => /Attempt 1 failed/.test(h.event)), 'failure recorded');
  } finally { await r.stop(); }
});

test('an expired session restarts safely with the same reserved file ID and never creates a second video', async () => {
  const r = await rig();
  try {
    const job = r.create();
    let expired = false;
    r.jobs.on('progress', () => { if (!expired) { expired = true; r.drive.expireAllSessions(); } });
    r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'verified', { timeout: 8000 });
    const j = r.jobs.get(job.id);
    assert.equal(r.drive.sessions.size, 2, 'a fresh session was opened');
    assert.equal(r.drive.files.size, 1, 'exactly one Drive file');
    assert.equal([...r.drive.files.keys()][0], j.remoteFileId);
    assert.equal(r.drive.requests.filter((q) => q.path === '/drive/v3/files/generateIds').length, 1, 'ID reserved once');
    assert.equal(r.drive.files.get(j.remoteFileId).data.equals(r.data), true);
  } finally { await r.stop(); }
});

test('a lost final response does not upload twice: the retry asks Drive whether the file already completed', async () => {
  const r = await rig();
  try {
    r.drive.faults.dropFinalResponseOnce = true;
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'verified', { timeout: 8000 });
    assert.equal(r.drive.files.size, 1);
    assert.equal(r.drive.sessions.size, 1);
    assert.equal(r.chunkPuts().length, 5, 'no chunk was re-sent');
  } finally { await r.stop(); }
});

test('a reserved ID whose file already exists in Drive is adopted instead of re-uploaded', async () => {
  const r = await rig({ size: 5000 });
  try {
    r.drive.files.set('gen1', { id: 'gen1', name: 'take.mkv', parents: ['folderA'], mimeType: 'video/x-matroska', data: Buffer.from(r.data), trashed: false });
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'verified', { timeout: 8000 });
    assert.equal(r.drive.sessions.size, 0, 'no upload session opened');
    assert.equal(r.chunkPuts().length, 0);
  } finally { await r.stop(); }
});

test('a mismatching file under the reserved ID stops with a clear failure rather than overwriting or duplicating', async () => {
  const r = await rig({ size: 5000 });
  try {
    r.drive.files.set('gen1', { id: 'gen1', name: 'take.mkv', parents: ['folderA'], mimeType: 'video/x-matroska', data: Buffer.alloc(10), trashed: false });
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'failed', { timeout: 8000 });
    assert.match(r.jobs.get(job.id).error, /already exists but does not match/);
    assert.equal(r.drive.sessions.size, 0);
    assert.equal(fs.existsSync(r.file), true);
  } finally { await r.stop(); }
});

test('expired access tokens are refreshed and transient Drive errors back off with bounded retries', async () => {
  const r = await rig({ size: 3000 });
  try {
    r.drive.validTokens.delete('test-access-token'); r.drive.validTokens.add('refreshed-1');
    r.drive.faults.generateIdFail = 2;
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'verified', { timeout: 8000 });
    assert.equal(r.auth.token, 'refreshed-1', 'token refreshed after 401');
    const gen = r.drive.requests.filter((q) => q.path === '/drive/v3/files/generateIds');
    assert.ok(gen.length >= 3, 'retried after 503s');
    assert.equal(r.jobs.get(job.id).attempts, 0);
  } finally { await r.stop(); }
});

test('a non-retryable Drive error (destination folder gone) fails fast and keeps the local file', async () => {
  const r = await rig({ size: 3000 });
  try {
    r.drive.folders.delete('folderA');
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'failed', { timeout: 8000 });
    assert.match(r.jobs.get(job.id).error, /destination folder was not found/);
    assert.equal(fs.existsSync(r.file), true);
    r.drive.addFolder('folderA');
    r.jobs.retry(job.id);
    await until(() => r.jobs.get(job.id).status === 'verified', { timeout: 8000 });
  } finally { await r.stop(); }
});

test('verification refuses wrong folder, size, checksum and trashed files; waits briefly for a missing checksum', async () => {
  const fp = { size: 100, md5: 'abc', mtimeMs: 1, dev: 1, ino: 1 };
  const job = { id: 'j', fingerprint: fp, remoteFileId: 'f1', clientSnapshot: { folderId: 'folderA' } };
  const mk = (meta) => ({ findFile: async () => meta });
  const good = { id: 'f1', size: '100', md5Checksum: 'abc', parents: ['folderA'], trashed: false, webViewLink: 'https://drive.google.com/file/d/f1/view' };
  const opts = { attempts: 3, delayMs: 1 };
  assert.equal((await verifyRemote(job, { api: mk(good), ...opts })).ok, true);
  assert.match((await verifyRemote(job, { api: mk({ ...good, parents: ['other'] }), ...opts })).reason, /not in the expected client folder/);
  assert.match((await verifyRemote(job, { api: mk({ ...good, size: '99' }), ...opts })).reason, /size/);
  assert.match((await verifyRemote(job, { api: mk({ ...good, md5Checksum: 'zzz' }), ...opts })).reason, /checksum differs/);
  assert.match((await verifyRemote(job, { api: mk({ ...good, trashed: true }), ...opts })).reason, /trash/);
  const missing = await verifyRemote(job, { api: mk({ ...good, md5Checksum: undefined }), ...opts });
  assert.equal(missing.ok, false); assert.equal(missing.retryable, true);
  assert.equal((await verifyRemote(job, { api: mk(null), ...opts })).reason.includes('no longer exists'), true);
  let calls = 0;
  const eventually = { findFile: async () => { calls += 1; return calls < 3 ? { ...good, md5Checksum: undefined } : good; } };
  assert.equal((await verifyRemote(job, { api: eventually, attempts: 5, delayMs: 1 })).ok, true, 'checksum arrives on a later read');
});

test('cleanup refuses when the upload is unverified, the remote changed, the local file changed, or the path became a symlink', async () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    const T = new Date('2026-01-01T00:00:00Z');
    const file = path.join(dir, 'done.mkv'); fs.writeFileSync(file, Buffer.alloc(300, 5)); fs.utimesSync(file, T, T);
    const fp = await fingerprintFile(file);
    const remote = { id: 'f1', size: '300', md5Checksum: fp.md5, parents: ['folderA'], trashed: false };
    const api = (meta) => ({ findFile: async () => meta });
    const base = () => ({ id: 'j', status: 'verified', remoteFileId: 'f1', sourcePath: file, fingerprint: fp, clientSnapshot: { folderId: 'folderA' }, localRemoved: false });
    let j = { ...base(), status: 'uploading' };
    assert.equal((await removeLocalCopy(j, { api: api(remote) })).ok, false); assert.match(j.cleanupError, /not verified/);
    j = base(); assert.equal((await removeLocalCopy(j, { api: api({ ...remote, trashed: true }) })).ok, false); assert.match(j.cleanupError, /trash/);
    j = base(); assert.equal((await removeLocalCopy(j, { api: api({ ...remote, parents: ['elsewhere'] }) })).ok, false); assert.match(j.cleanupError, /folder/);
    j = base(); assert.equal((await removeLocalCopy(j, { api: api({ ...remote, size: '299' }) })).ok, false);
    j = base(); assert.equal((await removeLocalCopy(j, { api: api({ ...remote, md5Checksum: 'nope' }) })).ok, false);
    // Local modified with the same size and mtime: only the checksum recheck catches it.
    fs.writeFileSync(file, Buffer.alloc(300, 6)); fs.utimesSync(file, T, T);
    j = base(); assert.equal((await removeLocalCopy(j, { api: api(remote) })).ok, false); assert.match(j.cleanupError, /checksum/);
    assert.equal(fs.existsSync(file), true);
    // Symlink swap.
    fs.rmSync(file); fs.writeFileSync(path.join(dir, 'real.mkv'), Buffer.alloc(300, 5)); fs.symlinkSync(path.join(dir, 'real.mkv'), file);
    j = base(); assert.equal((await removeLocalCopy(j, { api: api(remote) })).ok, false); assert.match(j.cleanupError, /symbolic link/);
    assert.equal(fs.existsSync(file), true, 'symlink retained');
    // Finally a clean case.
    fs.rmSync(file); fs.writeFileSync(file, Buffer.alloc(300, 5));
    const fp2 = await fingerprintFile(file);
    j = { ...base(), fingerprint: fp2 };
    assert.equal((await removeLocalCopy(j, { api: api({ ...remote, md5Checksum: fp2.md5 }) })).ok, true);
    assert.equal(fs.existsSync(file), false); assert.equal(j.localRemoved, true);
    assert.equal(fs.existsSync(path.join(dir, 'real.mkv')), true, 'sibling file untouched');
  } finally { cleanup(); }
});

test('automatic cleanup (opted in per recording) removes the local file only after verification', async () => {
  const r = await rig({ size: 3000, cleanup: true });
  try {
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).localRemoved === true, { timeout: 8000 });
    assert.equal(r.jobs.get(job.id).status, 'verified');
    assert.equal(fs.existsSync(r.file), false);
  } finally { await r.stop(); }
});

test('manual Remove local copy re-verifies the remote file first', async () => {
  const r = await rig({ size: 3000 });
  try {
    const job = r.create(); r.jobs.start();
    await until(() => r.jobs.get(job.id).status === 'verified', { timeout: 8000 });
    r.drive.files.get(r.jobs.get(job.id).remoteFileId).trashed = true;
    const res = await r.jobs.removeLocal(job.id);
    assert.equal(res.ok, false); assert.match(res.error, /trash/);
    assert.equal(fs.existsSync(r.file), true);
    assert.equal(r.jobs.get(job.id).status, 'verified', 'upload status reported separately from cleanup');
    r.drive.files.get(r.jobs.get(job.id).remoteFileId).trashed = false;
    assert.equal((await r.jobs.removeLocal(job.id)).ok, true);
    assert.equal(fs.existsSync(r.file), false);
  } finally { await r.stop(); }
});
