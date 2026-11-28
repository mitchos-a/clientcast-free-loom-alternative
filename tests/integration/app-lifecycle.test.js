// Launches the real Mac shell (built .app if present, else the debug binary) with an
// isolated data dir and drives it with test-control signals. Skips when no binary exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDataDir, until, wait } from '../helpers/tmpdata.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const candidates = [path.join(root, 'dist/ClientCast.app/Contents/MacOS/ClientCast'), path.join(root, 'mac/.build/debug/ClientCast')];
const binary = candidates.find((p) => fs.existsSync(p));
const bundled = binary && binary.includes('.app/');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function launch(dir) {
  const env = { ...process.env, CLIENTCAST_DATA_DIR: dir, CLIENTCAST_TEST_CONTROL: '1' };
  if (!bundled) env.CLIENTCAST_SERVICE_DIR = path.join(root, 'service');
  const child = spawn(binary, [], { env, stdio: 'ignore' });
  const state = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'shell-state.json'), 'utf8')); } catch { return null; } };
  const runtime = () => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8')); }
    catch (err) {
      const tail = (f) => { try { return fs.readFileSync(path.join(dir, 'logs', f), 'utf8').split('\n').slice(-6).join('\n'); } catch { return '(none)'; } };
      throw new Error(`${err.message}\n dir: ${fs.readdirSync(dir).join(', ')}\n shell.log:\n${tail('shell.log')}\n service.log:\n${tail('service.log')}`);
    }
  };
  return { child, state, runtime, exited: new Promise((r) => child.on('exit', (code, sig) => r({ code, sig }))) };
}

test('closing the window keeps the service; killing or quitting the shell ends it; data survives', { skip: binary ? false : 'no ClientCast binary built' }, async () => {
  const { dir, cleanup } = tmpDataDir();
  const app = launch(dir);
  let servicePid;
  try {
    const ready = await until(() => { const s = app.state(); return s?.appPid === app.child.pid && s?.servicePid && s?.url ? s : null; }, { timeout: 20000, message: 'shell reports service' });
    servicePid = ready.servicePid;
    assert.equal(alive(servicePid), true);
    assert.equal((await (await fetch(`${ready.url}healthz`)).json()).ok, true, 'service answers');
    assert.equal((await fetch(ready.url)).status, 403, 'bare browser request without the token is refused');
    await until(() => app.state()?.windowVisible === true, { timeout: 5000, message: 'window shown' });
    // "Close" the window (SIGUSR1 in test-control mode): service keeps running.
    process.kill(app.child.pid, 'SIGUSR1');
    await until(() => app.state()?.windowVisible === false, { timeout: 5000, message: 'window hidden' });
    await wait(500);
    assert.equal(alive(servicePid), true, 'service survives window close');
    assert.equal(alive(app.child.pid), true, 'app still running');
    // Reopen.
    process.kill(app.child.pid, 'SIGUSR2');
    await until(() => app.state()?.windowVisible === true, { timeout: 5000, message: 'window reopened' });
    assert.equal(app.state().servicePid, servicePid, 'same service instance after reopen');
    // Persist something through the service so we can prove it survives.
    const rt = app.runtime();
    const origin = rt.url.replace(/\/$/, '');
    const res = await fetch(`${origin}/api/settings`, { method: 'POST', headers: { Cookie: `cc_session=${rt.token}`, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ cleanupDefault: true }) });
    assert.equal(res.status, 200);
    // Hard-kill the shell: the service must notice and exit.
    process.kill(app.child.pid, 'SIGKILL');
    await app.exited;
    await until(() => !alive(servicePid), { timeout: 8000, message: 'service exits after parent SIGKILL' });
  } finally {
    if (alive(app.child.pid)) process.kill(app.child.pid, 'SIGKILL');
    if (servicePid && alive(servicePid)) process.kill(servicePid, 'SIGKILL');
  }
  // Relaunch (as after an app update): history and preferences are still there; graceful quit stops both.
  const app2 = launch(dir);
  let servicePid2;
  try {
    // A hard-killed shell leaves its last state file behind; wait for one written by the new process.
    const ready = await until(() => { const s = app2.state(); return s?.appPid === app2.child.pid && s?.servicePid && s?.url ? s : null; }, { timeout: 20000, message: 'second launch ready' });
    servicePid2 = ready.servicePid;
    const rt = app2.runtime();
    const state = await (await fetch(`${rt.url}api/state`, { headers: { Cookie: `cc_session=${rt.token}` } })).json();
    assert.equal(state.settings.cleanupDefault, true, 'preference preserved across kill and relaunch');
    process.kill(app2.child.pid, 'SIGTERM');
    const exit = await Promise.race([app2.exited, wait(10000).then(() => 'timeout')]);
    assert.notEqual(exit, 'timeout', 'app quits on SIGTERM');
    await until(() => !alive(servicePid2), { timeout: 5000, message: 'service stopped by graceful quit' });
    assert.equal(fs.existsSync(path.join(dir, 'runtime.json')), false, 'service cleaned up its runtime file');
    assert.equal(fs.existsSync(path.join(dir, 'settings.json')), true);
    assert.equal((fs.statSync(path.join(dir, 'settings.json')).mode & 0o777), 0o600);
  } finally {
    if (alive(app2.child.pid)) process.kill(app2.child.pid, 'SIGKILL');
    if (servicePid2 && alive(servicePid2)) process.kill(servicePid2, 'SIGKILL');
    cleanup();
  }
});

test('a second shell instance on the same data dir exits and leaves the first alone', { skip: binary ? false : 'no ClientCast binary built' }, async () => {
  const { dir, cleanup } = tmpDataDir();
  const a = launch(dir);
  let servicePid;
  try {
    const ready = await until(() => { const s = a.state(); return s?.appPid === a.child.pid && s?.servicePid ? s : null; }, { timeout: 20000 });
    servicePid = ready.servicePid;
    const b = launch(dir);
    const exit = await Promise.race([b.exited, wait(10000).then(() => 'timeout')]);
    assert.notEqual(exit, 'timeout', 'duplicate instance exits');
    assert.equal(alive(a.child.pid), true);
    assert.equal(alive(servicePid), true);
    assert.equal(a.state().servicePid, servicePid);
  } finally {
    if (alive(a.child.pid)) process.kill(a.child.pid, 'SIGKILL');
    if (servicePid) { await until(() => !alive(servicePid), { timeout: 8000 }).catch(() => process.kill(servicePid, 'SIGKILL')); }
    cleanup();
  }
});
