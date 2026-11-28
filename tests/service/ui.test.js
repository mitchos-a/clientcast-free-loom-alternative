import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../service/web');
const appJs = fs.readFileSync(path.join(webDir, 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8').replace('<script src="/app.js"></script>', `<script>${appJs}</script>`);
const DRIVE_URL = 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrSt/view?usp=drivesdk&resourcekey=0-Key_Value';

function sampleState(over = {}) {
  const job = { id: 'job1', fileName: 'take.mkv', sourcePath: '/rec/take.mkv', recordedAt: 1700000000000, createdAt: 1700000000000, status: 'verified', driveUrl: DRIVE_URL, clientSnapshot: { clientId: 'c1', clientName: 'Acme', folderId: 'f', folderName: 'Acme Videos' }, size: 1234, ackedBytes: 1234, localRemoved: false, cleanup: false, error: null, cleanupError: null, history: [] };
  const unassigned = { ...job, id: 'job2', fileName: 'mystery.mkv', status: 'unassigned', driveUrl: null, clientSnapshot: null };
  const base = {
    version: '0.1.0', pid: 1, now: Date.now(),
    settings: { obs: { host: '127.0.0.1', port: 4455, hasPassword: true, source: 'detected', autoConnect: true }, selectedClientId: 'c1', cleanupDefault: false },
    clients: [{ id: 'c1', name: 'Acme', folderUrl: 'https://drive.google.com/drive/folders/f', folderId: 'f', folderName: 'Acme Videos', verifiedAt: '2026-01-01T00:00:00Z' }, { id: 'c2', name: 'Bravo', folderUrl: 'https://drive.google.com/drive/folders/g', folderId: 'g', folderName: 'Bravo Videos' }],
    obs: { state: 'connected', error: null, obsVersion: '31.0', wsVersion: '5.5.2', recordDirectory: '/rec', record: { active: false, paused: false, timecode: null }, detected: { found: true, enabled: true, port: 4455, authRequired: true } },
    drive: { hasCredentials: false, clientIdHint: null, projectId: null, connected: false, email: null, signInPending: false },
    recording: { active: null, locked: false, pendingStart: false, recent: [], needsRecovery: [] },
    jobs: [job, unassigned], recent: [job, unassigned], transcripts: { supported: false, reason: 'No API', checkedAt: '2026-10-17' },
    setup: { obsEnabledInObs: true, obsConnected: true, credentialsImported: false, driveConnected: false, hasClients: true, clientSelected: true },
  };
  return { ...base, ...over };
}

async function boot(hash = '#/settings') {
  const calls = [];
  const dom = new JSDOM(indexHtml, {
    runScripts: 'dangerously', url: `http://127.0.0.1:4321/${hash}`,
    beforeParse(window) {
      window.fetch = async (url, init = {}) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => (url === '/api/state' ? sampleState() : { ok: true }) }; };
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  const { window } = dom; const { document } = window;
  const cc = window.ClientCast;
  const toasts = () => Array.from(document.querySelectorAll('#toasts .toast')).map((t) => t.textContent);
  const go = async (h) => { window.location.hash = h; await new Promise((r) => setTimeout(r, 10)); };
  return { dom, window, document, cc, calls, toasts, go };
}

test('the credentials file input survives live state updates before, during and after the native picker, and the import uses the chosen file', async () => {
  const { window, document, cc, calls } = await boot('#/settings');
  const fileEl = document.getElementById('google-credentials-file');
  assert.ok(fileEl, 'file input mounted');
  const importBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Import client JSON');
  assert.equal(importBtn.disabled, true);
  // Click opens the native picker; while it is open, OBS status keeps streaming in.
  fileEl.click();
  for (let i = 0; i < 5; i += 1) cc.applyState(sampleState({ obs: { ...sampleState().obs, state: i % 2 ? 'reconnecting' : 'connected', record: { active: !!(i % 2), paused: false, timecode: `00:00:0${i}` } } }));
  assert.equal(document.getElementById('google-credentials-file'), fileEl, 'same element after background updates while picker open');
  // Cancel (no change event), reopen, then select a file.
  fileEl.click(); fileEl.click();
  const file = new window.File([JSON.stringify({ installed: { client_id: 'x.apps.googleusercontent.com', client_secret: 'y' } })], 'client_secret.json', { type: 'application/json' });
  Object.defineProperty(fileEl, 'files', { configurable: true, value: [file] });
  fileEl.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(importBtn.disabled, false, 'import enabled after selection');
  assert.ok(document.body.textContent.includes('client_secret.json'));
  // More live updates after selection, including a Drive status flip and a job progress tick.
  for (let i = 0; i < 5; i += 1) { cc.applyState(sampleState({ drive: { ...sampleState().drive, connected: i % 2 === 0, email: 'm@x.com' } })); cc.applyProgress({ id: 'job1', ackedBytes: i * 100, size: 1234 }); }
  assert.equal(document.getElementById('google-credentials-file'), fileEl, 'same element after updates following selection');
  assert.equal(fileEl.files[0].name, 'client_secret.json', 'selection kept');
  assert.equal(importBtn.disabled, false);
  // Dirty text inputs keep the user's edits; untouched inputs follow the state.
  const host = document.getElementById('obs-host'); host.value = '10.0.0.5'; host.dispatchEvent(new window.Event('input', { bubbles: true }));
  cc.applyState(sampleState({ settings: { ...sampleState().settings, obs: { ...sampleState().settings.obs, host: '192.168.1.9', port: 4477 } } }));
  assert.equal(host.value, '10.0.0.5', 'edited field preserved'); assert.equal(document.getElementById('obs-port').value, '4477', 'untouched field updated');
  // Import posts the file contents.
  importBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  const post = calls.find((c) => c.url === '/api/google/credentials');
  assert.ok(post, 'import request sent');
  assert.match(JSON.parse(post.init.body).json, /x\.apps\.googleusercontent\.com/);
  cc.applyState(sampleState({ drive: { ...sampleState().drive, hasCredentials: true, clientIdHint: 'x.apps.google…', projectId: 'proj' } }));
  assert.ok(document.body.textContent.includes('Client JSON imported for project proj'));
});

test('Copy link appears beside Open in Drive in both recording views, copies the exact URL via the native bridge, and reports success or failure truthfully', async () => {
  const { window, document, cc, toasts, go } = await boot('#/record');
  cc.applyState(sampleState());
  const findCopy = () => document.querySelector('button.copy-link');
  let copy = findCopy();
  assert.ok(copy, 'copy button on Record page'); assert.equal(copy.getAttribute('aria-label'), 'Copy link');
  assert.equal(copy.dataset.url, DRIVE_URL, 'exact stored URL including query and resource key');
  assert.ok(copy.parentElement.querySelector('a[href="' + DRIVE_URL + '"][target="_blank"]'), 'Open in Drive beside it');
  assert.equal(document.querySelectorAll('button.copy-link').length, 1, 'only verified recordings get a copy button');
  let captured = null;
  window.webkit = { messageHandlers: { clipboard: { postMessage: async (m) => { captured = m.url; return { ok: true }; } } } };
  copy.click(); await new Promise((r) => setTimeout(r, 10));
  assert.equal(captured, DRIVE_URL); assert.deepEqual(toasts(), ['Link copied']);
  window.webkit.messageHandlers.clipboard.postMessage = async () => ({ ok: false, error: 'Copy requests are only accepted from the ClientCast page' });
  copy.click(); await new Promise((r) => setTimeout(r, 10));
  assert.ok(toasts().some((t) => /Could not copy link: Copy requests are only accepted/.test(t)), 'bridge rejection surfaced, no false success');
  assert.equal(toasts().filter((t) => t === 'Link copied').length, 1, 'no second success toast');
  // Uploads page has the same control; browser mode uses navigator.clipboard.
  await go('#/uploads');
  copy = findCopy(); assert.ok(copy, 'copy button on Uploads page'); assert.equal(copy.dataset.url, DRIVE_URL);
  delete window.webkit;
  let written = null;
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { written = t; } } });
  copy.click(); await new Promise((r) => setTimeout(r, 10));
  assert.equal(written, DRIVE_URL);
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
  copy.click(); await new Promise((r) => setTimeout(r, 10));
  assert.ok(toasts().some((t) => /Could not copy link: denied/.test(t)));
});

test('client selection is locked during a recording, unassigned uploads offer assignment, and the chosen client survives live updates', async () => {
  const { window, document, cc, go } = await boot('#/record');
  const s = sampleState();
  cc.applyState(s);
  const select = document.getElementById('client-select');
  assert.equal(select.disabled, false); assert.equal(select.value, 'c1');
  cc.applyState(sampleState({ recording: { ...s.recording, locked: true, active: { id: 'r', state: 'recording', clientSnapshot: s.clients[0], segments: [] } } }));
  assert.equal(select.disabled, true, 'locked while recording');
  assert.ok(document.body.textContent.includes('locked while a recording is in progress'));
  assert.ok(document.body.textContent.includes('OBS records to your local disk first'), 'disk-space note shown');
  await go('#/uploads');
  cc.applyState(s);
  const assign = document.querySelector('select[aria-label="Assign client"]');
  assert.ok(assign, 'assignment control for unknown recording');
  assign.value = 'c2'; assign.dispatchEvent(new window.Event('change', { bubbles: true }));
  cc.applyState(sampleState({ obs: { ...s.obs, record: { active: true, paused: false, timecode: '00:00:09' } } }));
  assert.equal(document.querySelector('select[aria-label="Assign client"]').value, 'c2', 'choice preserved across live update');
  assert.ok(document.body.textContent.includes('Needs client'));
});

test('no "null" or "undefined" leaks into rendered text on any page', async () => {
  const { document, cc, go } = await boot('#/record');
  const s = sampleState({ drive: { ...sampleState().drive, connected: true, email: 'm@x.com', hasCredentials: true, clientIdHint: 'abc…' }, obs: { ...sampleState().obs, error: null } });
  for (const h of ['#/record', '#/uploads', '#/clients', '#/settings']) { await go(h); cc.applyState(s); assert.doesNotMatch(document.querySelector('.shell').textContent, /\b(null|undefined)\b/, h); }
});

test('settings explain the transcript limitation and omit any transcript control', async () => {
  const { document, cc } = await boot('#/settings');
  cc.applyState(sampleState());
  assert.ok(document.body.textContent.includes('No API'));
  assert.equal(Array.from(document.querySelectorAll('button')).some((b) => /transcript/i.test(b.textContent)), false);
});

test('upload progress renders without style attributes (the CSP blocks them) and the bar width tracks progress', async () => {
  const { window, document, cc, go } = await boot('#/uploads');
  const styleAttrs = [];
  const orig = window.Element.prototype.setAttribute;
  window.Element.prototype.setAttribute = function (name, value) { if (String(name).toLowerCase() === 'style') styleAttrs.push(value); return orig.call(this, name, value); };
  const base = sampleState();
  const uploading = { ...base.jobs[0], id: 'job3', status: 'uploading', driveUrl: null, ackedBytes: 0, size: 1000 };
  cc.applyState(sampleState({ jobs: [uploading], recent: [uploading] }));
  cc.applyProgress({ id: 'job3', ackedBytes: 400, size: 1000 });
  for (const h of ['#/uploads', '#/record']) {
    await go(h);
    cc.applyProgress({ id: 'job3', ackedBytes: 400, size: 1000 });
    const bar = document.querySelector('.progress > div');
    assert.ok(bar, `progress bar rendered on ${h}`);
    assert.equal(bar.style.width, '40%');
  }
  assert.deepEqual(styleAttrs, [], 'no style attributes set');
});

test('the stylesheet lets the hidden attribute win over component display rules', () => {
  const css = fs.readFileSync(path.join(webDir, 'styles.css'), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
});
