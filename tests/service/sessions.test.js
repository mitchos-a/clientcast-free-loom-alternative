import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Settings } from '../../service/lib/settings.js';
import { Clients } from '../../service/lib/clients.js';
import { ObsManager } from '../../service/lib/obs/manager.js';
import { SessionManager } from '../../service/lib/recording/sessions.js';
import { JobQueue } from '../../service/lib/queue/jobs.js';
import { nullLogger } from '../../service/lib/log.js';
import { MockObs } from '../helpers/mock-obs.js';
import { tmpDataDir, until, wait } from '../helpers/tmpdata.js';

const authErrorApi = { async generateId() { const e = new Error('Google Drive is not connected'); e.isAuth = true; throw e; }, async findFile() { const e = new Error('Google Drive is not connected'); e.isAuth = true; throw e; } };

async function rig({ stopDelayMs = 0, startWorker = false } = {}) {
  const tmp = tmpDataDir();
  const recDir = path.join(tmp.dir, 'recordings'); fs.mkdirSync(recDir);
  const obsMock = new MockObs({ password: 'pw', recordDirectory: recDir, stopDelayMs });
  const port = await obsMock.start();
  const settings = new Settings(path.join(tmp.dir, 'settings.json'));
  settings.setObs({ host: '127.0.0.1', port, password: 'pw' });
  const clients = new Clients(path.join(tmp.dir, 'clients.json'));
  const A = clients.upsert({ name: 'Acme', folderUrl: 'https://drive.google.com/drive/folders/folderAAAAAAAA', folderId: 'folderAAAAAAAA', folderName: 'Acme Videos' });
  const B = clients.upsert({ name: 'Bravo', folderUrl: 'https://drive.google.com/drive/folders/folderBBBBBBBB', folderId: 'folderBBBBBBBB', folderName: 'Bravo Videos' });
  const obs = new ObsManager({ settings, log: nullLogger, reconnectMinMs: 50, reconnectMaxMs: 200, pollMs: 100000 });
  const jobs = new JobQueue({ file: path.join(tmp.dir, 'jobs.json'), log: nullLogger, api: authErrorApi, clients, settings, stabilizeOpts: { pollMs: 10, stableMs: 80, timeoutMs: 600 }, backoffBaseMs: 10 });
  const sessions = new SessionManager({ file: path.join(tmp.dir, 'sessions.json'), settings, clients, jobs, obs, log: nullLogger });
  sessions.attach();
  if (startWorker) jobs.start();
  obs.start();
  await until(() => obs.connected, { message: 'obs connected' });
  const stop = async () => { jobs.stop(); obs.stop(); await obsMock.stop(); tmp.cleanup(); };
  return { tmp, recDir, obsMock, settings, clients, A, B, obs, jobs, sessions, stop };
}

test('StopRecord acknowledgement does not enqueue; the job appears only after STOPPED and fingerprints only once the file is stable', async () => {
  const r = await rig({ stopDelayMs: 250, startWorker: true });
  try {
    const file = path.join(r.recDir, 'take1.mkv'); fs.writeFileSync(file, Buffer.alloc(1000, 1));
    r.obsMock.nextOutputPath = file;
    r.settings.setSelectedClient(r.A.id);
    await r.sessions.startRecording();
    await until(() => r.sessions.state().active?.state === 'recording');
    assert.equal(r.sessions.state().locked, true);
    // OBS keeps writing the file for a while after it acknowledges StopRecord.
    const writer = setInterval(() => fs.appendFileSync(file, Buffer.alloc(500, 2)), 30);
    await r.sessions.stopRecording();
    assert.equal(r.jobs.list().length, 0, 'RPC response alone must not create a job');
    assert.equal(r.sessions.state().active?.stopRpcOutputPath, file, 'RPC path recorded as a hint only');
    await until(() => r.jobs.list().length === 1, { message: 'job after STOPPED' });
    const job = r.jobs.list()[0];
    assert.equal(job.status, 'waiting_for_file');
    assert.equal(job.fingerprint, null, 'no fingerprint while the file still changes');
    assert.equal(r.sessions.state().locked, false, 'selection unlocked after stop');
    await wait(300);
    assert.equal(r.jobs.get(job.id).fingerprint, null, 'still no fingerprint while writes continue');
    clearInterval(writer);
    await until(() => r.jobs.get(job.id).fingerprint, { message: 'fingerprint after stability', timeout: 4000 });
    const fp = r.jobs.get(job.id).fingerprint;
    assert.equal(fp.size, fs.statSync(file).size);
    await until(() => /not connected/.test(r.jobs.get(job.id).error || ''), { message: 'upload waits for Drive' });
    // A later edit must never reset the established fingerprint.
    fs.appendFileSync(file, 'tail');
    r.jobs.store.update((s) => { const j = s.jobs.find((x) => x.id === job.id); j.status = 'queued'; j.nextAttemptAt = 0; });
    r.jobs.kick();
    await until(() => r.jobs.get(job.id).status === 'attention', { message: 'attention after local change' });
    assert.deepEqual(r.jobs.get(job.id).fingerprint, fp, 'baseline fingerprint kept');
    assert.match(r.jobs.get(job.id).error, /changed after it was fingerprinted/);
  } finally { await r.stop(); }
});

test('a file that never stabilizes is retried and retained, never uploaded', async () => {
  const r = await rig({ startWorker: true });
  try {
    const file = path.join(r.recDir, 'busy.mkv'); fs.writeFileSync(file, 'a');
    const writer = setInterval(() => fs.appendFileSync(file, 'b'), 20);
    r.settings.setSelectedClient(r.A.id);
    r.obsMock.nextOutputPath = file;
    await r.sessions.startRecording(); await until(() => r.sessions.state().active);
    await r.sessions.stopRecording();
    await until(() => r.jobs.list().length === 1);
    const id = r.jobs.list()[0].id;
    await until(() => /still writing/i.test(r.jobs.get(id).error || ''), { message: 'retryable explanation', timeout: 4000 });
    assert.equal(r.jobs.get(id).status, 'waiting_for_file');
    assert.equal(r.jobs.get(id).fingerprint, null);
    assert.ok(fs.existsSync(file));
    clearInterval(writer);
  } finally { await r.stop(); }
});

test('routing snapshot survives client edits, selection changes and split files; the RPC path is not treated as a segment', async () => {
  const r = await rig();
  try {
    r.settings.setSelectedClient(r.A.id);
    r.obsMock.autoStopEvents = false;
    const first = path.join(r.recDir, 'part1.mkv'); const second = path.join(r.recDir, 'part2.mkv');
    await r.sessions.startRecording();
    r.obsMock.emitRecordState('OBS_WEBSOCKET_OUTPUT_STARTED');
    await until(() => r.sessions.state().active?.state === 'recording');
    fs.writeFileSync(first, Buffer.alloc(10, 1));
    // Edits during the recording must not reroute it.
    r.clients.upsert({ id: r.A.id, name: 'Acme Renamed', folderUrl: 'https://drive.google.com/drive/folders/folderZZZZZZZZ', folderId: 'folderZZZZZZZZ' });
    r.settings.setSelectedClient(r.B.id);
    // Split: OBS only reports the new file; the first one is inferred from the record directory.
    r.obsMock.emitFileChanged(second);
    await until(() => r.jobs.list().length === 1, { message: 'completed first segment queued at split' });
    fs.writeFileSync(second, Buffer.alloc(10, 2));
    r.obsMock.nextOutputPath = second;
    await r.sessions.stopRecording(); // RPC returns second
    r.obsMock.emitRecordState('OBS_WEBSOCKET_OUTPUT_STOPPED', second);
    await until(() => r.jobs.list().length === 2);
    const jobs = r.jobs.list().sort((a, b) => a.segmentIndex - b.segmentIndex);
    assert.deepEqual(jobs.map((j) => j.sourcePath), [first, second]);
    for (const j of jobs) {
      assert.equal(j.clientSnapshot.clientId, r.A.id);
      assert.equal(j.clientSnapshot.clientName, 'Acme');
      assert.equal(j.clientSnapshot.folderId, 'folderAAAAAAAA', 'original folder, not the edited one');
    }
    assert.equal(jobs[0].pathInferred, true);
    assert.equal(r.sessions.state().recent[0].segments.length, 2, 'the StopRecord RPC path did not add a third segment');
  } finally { await r.stop(); }
});

test('disconnect and reconnect: the old session is archived as uncertain, the live recording is not assigned a client, and recovery restores the original snapshot', async () => {
  const r = await rig();
  try {
    r.settings.setSelectedClient(r.A.id);
    await r.sessions.startRecording();
    await until(() => r.sessions.state().active?.state === 'recording');
    const oldId = r.sessions.state().active.id;
    r.obsMock.disconnectAll();
    await until(() => !r.obs.connected);
    await until(() => r.obs.connected, { message: 'reconnected', timeout: 5000 });
    await r.sessions.idle();
    const st = r.sessions.state();
    assert.equal(st.active.origin, 'reconnect');
    assert.equal(st.active.clientSnapshot, null, 'new session must not inherit the last client');
    assert.equal(st.active.assignmentRequired, true);
    const archived = st.recent.find((s) => s.id === oldId);
    assert.equal(archived.state, 'uncertain');
    assert.equal(archived.clientSnapshot.clientId, r.A.id, 'snapshot preserved');
    assert.equal(st.needsRecovery[0].id, oldId);
    // Recording stops: the unknown job needs assignment.
    const out = path.join(r.recDir, 'unknown.mkv'); fs.writeFileSync(out, 'x');
    r.obsMock.nextOutputPath = out;
    await r.sessions.stopRecording();
    await until(() => r.jobs.list().length === 1);
    const unknown = r.jobs.list()[0];
    assert.equal(unknown.status, 'unassigned'); assert.equal(unknown.clientSnapshot, null);
    assert.throws(() => r.jobs.retry(unknown.id), /Assign a client first/);
    r.jobs.assign(unknown.id, r.B.id);
    assert.equal(r.jobs.get(unknown.id).clientSnapshot.clientId, r.B.id);
    assert.throws(() => r.jobs.assign(unknown.id, r.A.id), /cannot be changed/);
    // Recover the interrupted recording into its original snapshot.
    const recovered = path.join(r.recDir, 'recovered.mkv'); fs.writeFileSync(recovered, 'y');
    const job = await r.sessions.recover(oldId, recovered);
    assert.equal(job.clientSnapshot.clientId, r.A.id);
    assert.equal(job.sourcePath, recovered);
    assert.equal(r.sessions.state().needsRecovery.length, 0);
    await assert.rejects(r.sessions.recover(oldId, recovered), /already in the upload queue/);
  } finally { await r.stop(); }
});

test('a STOPPED event arriving while the connection initializes creates an unassigned recording instead of guessing', async () => {
  const tmp = tmpDataDir();
  const recDir = path.join(tmp.dir, 'rec'); fs.mkdirSync(recDir);
  const obsMock = new MockObs({ password: 'pw', recordDirectory: recDir });
  obsMock.recording = true;
  const port = await obsMock.start();
  const settings = new Settings(path.join(tmp.dir, 'settings.json')); settings.setObs({ port, password: 'pw' });
  const clients = new Clients(path.join(tmp.dir, 'clients.json'));
  const A = clients.upsert({ name: 'Acme', folderUrl: 'u', folderId: 'folderAAAAAAAA' });
  settings.setSelectedClient(A.id);
  const obs = new ObsManager({ settings, log: nullLogger, reconnectMinMs: 50, pollMs: 100000 });
  const jobs = new JobQueue({ file: path.join(tmp.dir, 'jobs.json'), log: nullLogger, api: authErrorApi, clients, settings });
  const sessions = new SessionManager({ file: path.join(tmp.dir, 'sessions.json'), settings, clients, jobs, obs, log: nullLogger });
  sessions.attach();
  const early = path.join(recDir, 'early.mkv'); fs.writeFileSync(early, 'e');
  obsMock.on('identified', () => { obsMock.emitRecordState('OBS_WEBSOCKET_OUTPUT_STOPPING'); obsMock.emitRecordState('OBS_WEBSOCKET_OUTPUT_STOPPED', early); });
  obs.start();
  try {
    await until(() => jobs.list().length === 1, { message: 'early stop handled' });
    await sessions.idle();
    const job = jobs.list()[0];
    assert.equal(job.status, 'unassigned');
    assert.equal(job.clientSnapshot, null, 'did not inherit the selected client');
    assert.equal(sessions.state().active, null);
  } finally { obs.stop(); await obsMock.stop(); tmp.cleanup(); }
});

test('recovery selection cannot touch a newer live recording', async () => {
  const r = await rig();
  try {
    r.settings.setSelectedClient(r.A.id);
    await r.sessions.startRecording();
    await until(() => r.sessions.state().active?.state === 'recording');
    const oldId = r.sessions.state().active.id;
    r.obsMock.disconnectAll(); await until(() => !r.obs.connected); await until(() => r.obs.connected, { timeout: 5000 }); await r.sessions.idle();
    const live = r.sessions.state().active; assert.ok(live && live.id !== oldId);
    const livePath = path.join(r.recDir, 'live.mkv'); fs.writeFileSync(livePath, 'l');
    r.obsMock.emitFileChanged(livePath);
    await until(() => r.sessions.state().active?.segments.length === 1, { message: 'split segment recorded' });
    await assert.rejects(r.sessions.recover(oldId, livePath), /recording currently in progress/);
    await assert.rejects(r.sessions.recover(live.id, livePath), /still in progress/);
    const other = path.join(r.recDir, 'other.mkv'); fs.writeFileSync(other, 'o');
    const link = path.join(r.recDir, 'link.mkv'); fs.symlinkSync(other, link);
    await assert.rejects(r.sessions.recover(oldId, link), /Symbolic links/);
    assert.equal(r.sessions.state().active.id, live.id, 'live session untouched');
    assert.equal(r.sessions.state().active.segments.length, 1);
  } finally { await r.stop(); }
});

test('selection is locked while recording and the start button path refuses without a client', async () => {
  const r = await rig();
  try {
    await assert.rejects(r.sessions.startRecording(), /Select a client/);
    r.settings.setSelectedClient(r.A.id);
    await r.sessions.startRecording();
    await until(() => r.sessions.state().active);
    await assert.rejects(r.sessions.startRecording(), /already in progress/);
    assert.equal(r.sessions.state().locked, true);
  } finally { await r.stop(); }
});
