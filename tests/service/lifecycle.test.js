import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDataDir, until, wait } from '../helpers/tmpdata.js';

const serverJs = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../service/server.js');

function startService(dir, extraEnv = {}) {
  const child = spawn(process.execPath, [serverJs], { env: { ...process.env, CLIENTCAST_DATA_DIR: dir, CLIENTCAST_TOKEN: 'lifecycle-token', ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = { lines: [], code: null };
  child.stdout.on('data', (d) => out.lines.push(...String(d).split('\n').filter(Boolean)));
  child.stderr.on('data', () => {});
  child.on('exit', (code) => { out.code = code; });
  const ready = until(() => out.lines.find((l) => l.startsWith('CC_READY')) || out.lines.find((l) => l.startsWith('CC_DUPLICATE')), { timeout: 8000, message: 'service ready' });
  return { child, out, ready, url: async () => (await ready).match(/url=(\S+)/)?.[1] };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('service exits when the parent closes stdin, and removes its runtime file', async () => {
  const { dir, cleanup } = tmpDataDir();
  const svc = startService(dir, { CLIENTCAST_WATCH_STDIN: '1' });
  try {
    const url = await svc.url();
    assert.equal((await (await fetch(`${url}healthz`)).json()).ok, true);
    assert.ok(fs.existsSync(path.join(dir, 'runtime.json')));
    assert.equal((fs.statSync(path.join(dir, 'runtime.json')).mode & 0o777), 0o600);
    svc.child.stdin.end();
    await until(() => svc.out.code !== null, { timeout: 5000, message: 'exit after stdin close' });
    assert.equal(fs.existsSync(path.join(dir, 'runtime.json')), false);
  } finally { if (svc.out.code === null) svc.child.kill('SIGKILL'); cleanup(); }
});

test('service exits when its parent process disappears', async () => {
  const { dir, cleanup } = tmpDataDir();
  const fakeParent = spawn('sleep', ['30']);
  const svc = startService(dir, { CLIENTCAST_PARENT_PID: String(fakeParent.pid) });
  try {
    await svc.url();
    fakeParent.kill('SIGKILL');
    await until(() => svc.out.code !== null, { timeout: 6000, message: 'exit after parent death' });
  } finally { if (svc.out.code === null) svc.child.kill('SIGKILL'); fakeParent.kill('SIGKILL'); cleanup(); }
});

test('a second service on the same data dir refuses to start', async () => {
  const { dir, cleanup } = tmpDataDir();
  const a = startService(dir);
  try {
    await a.url();
    const b = startService(dir);
    const line = await b.ready;
    assert.match(line, /^CC_DUPLICATE/);
    await until(() => b.out.code !== null, { timeout: 3000 });
    assert.equal(b.out.code, 3);
    assert.equal(alive(a.child.pid), true, 'first service unaffected');
  } finally { a.child.kill('SIGTERM'); await until(() => a.out.code !== null, { timeout: 4000 }); cleanup(); }
});

test('restart preserves settings, clients and queued jobs', async () => {
  const { dir, cleanup } = tmpDataDir();
  fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify({ jobs: [{ id: 'job_seed', recordingId: 'r', sessionId: 's', sourcePath: '/nonexistent/seed.mkv', fileName: 'seed.mkv', createdAt: 1, updatedAt: 1, status: 'failed', error: 'seeded', clientSnapshot: { clientId: 'c', clientName: 'Seed Co', folderId: 'f' }, cleanup: false, fingerprint: null, attempts: 1, nextAttemptAt: 0, history: [] }] }));
  let svc = startService(dir);
  try {
    let url = await svc.url();
    const headers = { Cookie: 'cc_session=lifecycle-token', Origin: url.replace(/\/$/, ''), 'Content-Type': 'application/json' };
    await fetch(`${url}api/settings`, { method: 'POST', headers, body: JSON.stringify({ cleanupDefault: true }) });
    await fetch(`${url}api/settings/obs`, { method: 'POST', headers, body: JSON.stringify({ host: '127.0.0.1', port: 4466, password: 'pw' }) });
    svc.child.kill('SIGTERM');
    await until(() => svc.out.code !== null, { timeout: 4000 });
    svc = startService(dir);
    url = await svc.url();
    const state = await (await fetch(`${url}api/state`, { headers: { Cookie: 'cc_session=lifecycle-token' } })).json();
    assert.equal(state.settings.cleanupDefault, true);
    assert.equal(state.settings.obs.port, 4466);
    assert.equal(state.settings.obs.hasPassword, true);
    assert.equal(state.jobs[0].id, 'job_seed');
    assert.equal(state.jobs[0].status, 'failed');
    const log = fs.readFileSync(path.join(dir, 'logs', 'service.log'), 'utf8');
    assert.doesNotMatch(log, /"pw"|lifecycle-token/, 'no secrets in the log');
    await wait(10);
  } finally { svc.child.kill('SIGTERM'); await until(() => svc.out.code !== null, { timeout: 4000 }); cleanup(); }
});
