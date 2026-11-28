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
import { sanitizeTitle, splitPart, driveFileName, titleSuggestions, stamp } from '../../service/lib/recording/naming.js';
import { MockObs } from '../helpers/mock-obs.js';
import { tmpDataDir, until } from '../helpers/tmpdata.js';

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


test('sanitizeTitle removes path and control characters and caps length', () => {
  assert.equal(sanitizeTitle('  Kickoff / call: v2?  '), 'Kickoff call v2');
  assert.equal(sanitizeTitle('..hidden'), 'hidden');
  assert.equal(sanitizeTitle('a\nb\tc'), 'a b c');
  assert.equal(sanitizeTitle('x'.repeat(300)).length, 120);
  assert.equal(sanitizeTitle(null), '');
});

test('splitPart recognises "Part N" in common spellings', () => {
  assert.deepEqual(splitPart('Website build Part 3'), { base: 'Website build', part: 3 });
  assert.deepEqual(splitPart('Website build - part 12'), { base: 'Website build', part: 12 });
  assert.deepEqual(splitPart('Website build'), { base: 'Website build', part: null });
  assert.deepEqual(splitPart('Part 2'), { base: 'Part 2', part: null }, 'a bare "Part N" is the whole name');
});

test('driveFileName uses the title, falls back to the client, then to the OBS name', () => {
  const at = new Date(2026, 9, 21, 14, 3).getTime();
  assert.equal(driveFileName({ title: 'Kickoff', clientName: 'Acme', startedAt: at, sourcePath: '/r/2026-10-21 14-03-11.mkv' }), 'Kickoff – 2026-10-21 14-03.mkv');
  assert.equal(driveFileName({ title: '', clientName: 'Acme', startedAt: at, sourcePath: '/r/x.mp4' }), 'Acme – 2026-10-21 14-03.mp4');
  assert.equal(driveFileName({ title: '', clientName: null, startedAt: at, sourcePath: '/r/x.mkv' }), 'x.mkv');
  assert.equal(driveFileName({ title: 'Kickoff', startedAt: at, sourcePath: '/r/y.mkv', segmentIndex: 1, multiFile: true }), 'Kickoff – 2026-10-21 14-03 – file 2.mkv');
});

test('titleSuggestions returns the last 5 distinct names for the client with the next part number', () => {
  const s = (title, clientId, startedAt) => ({ title, startedAt, clientSnapshot: { clientId } });
  const sessions = [
    s('Website build Part 1', 'A', 1), s('Website build Part 2', 'A', 2), s('Onboarding', 'A', 3),
    s('Other client thing', 'B', 4), s('Audit', 'A', 5), s('Q1', 'A', 6), s('Q2', 'A', 7), s('Q3', 'A', 8),
    { title: '', startedAt: 9, clientSnapshot: { clientId: 'A' } },
  ];
  const out = titleSuggestions(sessions, 'A');
  assert.deepEqual(out.map((x) => x.next), ['Q3 Part 2', 'Q2 Part 2', 'Q1 Part 2', 'Audit Part 2', 'Onboarding Part 2']);
  const older = titleSuggestions(sessions.slice(0, 3), 'A');
  assert.deepEqual(older.map((x) => [x.base, x.last, x.next]), [['Onboarding', 'Onboarding', 'Onboarding Part 2'], ['Website build', 'Website build Part 2', 'Website build Part 3']]);
  assert.deepEqual(titleSuggestions(sessions, null), []);
});

test('the draft name moves onto the recording at start and names the Drive file; edits while recording rename it', async () => {
  const r = await rig();
  try {
    r.settings.setSelectedClient(r.A.id);
    await r.sessions.setTitle('Website build Part 1');
    assert.equal(r.settings.get().draftTitle, 'Website build Part 1');
    const file = path.join(r.recDir, '2026-10-21 14-03-11.mkv'); fs.writeFileSync(file, 'x');
    r.obsMock.nextOutputPath = file;
    await r.sessions.startRecording();
    await until(() => r.sessions.state().active?.state === 'recording');
    const sess = r.sessions.state().active;
    assert.equal(sess.title, 'Website build Part 1');
    assert.equal(r.settings.get().draftTitle, '', 'draft cleared once the recording owns the name');
    await r.sessions.setTitle('Website build Part 2: homepage');
    assert.equal(r.sessions.state().active.title, 'Website build Part 2 homepage');
    await r.sessions.stopRecording();
    await until(() => r.jobs.list().length === 1);
    assert.equal(r.jobs.list()[0].fileName, `Website build Part 2 homepage – ${stamp(sess.startedAt)}.mkv`);
  } finally { await r.stop(); }
});

test('split recordings name each file; a rename reaches files that have not started uploading', async () => {
  const r = await rig();
  try {
    r.settings.setSelectedClient(r.A.id);
    await r.sessions.setTitle('Demo');
    const first = path.join(r.recDir, 'a.mkv'); const second = path.join(r.recDir, 'b.mkv');
    fs.writeFileSync(first, 'a');
    r.obsMock.nextOutputPath = first;
    await r.sessions.startRecording();
    await until(() => r.sessions.state().active?.state === 'recording');
    const startedAt = r.sessions.state().active.startedAt;
    fs.writeFileSync(second, 'b');
    r.obsMock.emitFileChanged(second);
    await until(() => r.jobs.list().length === 1);
    assert.equal(r.jobs.list()[0].fileName, `Demo – ${stamp(startedAt)} – file 1.mkv`);
    // Pretend the first file already started uploading: its Drive name is fixed.
    r.jobs.store.update((s) => { s.jobs[0].uploadSessionUri = 'https://upload.example/session'; });
    await r.sessions.setTitle('Demo renamed');
    assert.equal(r.jobs.list()[0].fileName, `Demo – ${stamp(startedAt)} – file 1.mkv`);
    r.jobs.store.update((s) => { s.jobs[0].uploadSessionUri = null; });
    await r.sessions.setTitle('Demo final');
    assert.equal(r.jobs.list()[0].fileName, `Demo final – ${stamp(startedAt)} – file 1.mkv`);
    r.obsMock.nextOutputPath = second;
    await r.sessions.stopRecording();
    r.obsMock.emitRecordState('OBS_WEBSOCKET_OUTPUT_STOPPED', second);
    await until(() => r.jobs.list().length === 2);
    const names = r.jobs.list().sort((a, b) => a.segmentIndex - b.segmentIndex).map((j) => j.fileName);
    assert.deepEqual(names, [`Demo final – ${stamp(startedAt)} – file 1.mkv`, `Demo final – ${stamp(startedAt)} – file 2.mkv`]);
    const sugg = titleSuggestions(r.sessions.data().recent, r.A.id);
    assert.equal(sugg[0].next, 'Demo final Part 2');
  } finally { await r.stop(); }
});

test('no name falls back to the client name', async () => {
  const r = await rig();
  try {
    r.settings.setSelectedClient(r.B.id);
    const file = path.join(r.recDir, 'c.mp4'); fs.writeFileSync(file, 'c');
    r.obsMock.nextOutputPath = file;
    await r.sessions.startRecording();
    await until(() => r.sessions.state().active?.state === 'recording');
    const startedAt = r.sessions.state().active.startedAt;
    await r.sessions.stopRecording();
    await until(() => r.jobs.list().length === 1);
    assert.equal(r.jobs.list()[0].fileName, `Bravo – ${stamp(startedAt)}.mp4`);
  } finally { await r.stop(); }
});
