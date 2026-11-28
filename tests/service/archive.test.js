import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../../service/lib/app.js';
import { nullLogger } from '../../service/lib/log.js';
import { tmpDataDir } from '../helpers/tmpdata.js';

test('clients and uploads can be archived and restored; nothing is deleted and in-flight uploads stay put', async () => {
  const { dir, cleanup } = tmpDataDir();
  const app = createApp({ dataDir: dir, log: nullLogger, WebSocketImpl: class { constructor() { throw new Error('no obs'); } } });
  app.settings.store.update((s) => { s.obs.autoConnect = false; });
  const call = async (m, p, body = {}) => { const r = app.matchRoute(m, p); return r.handler({ params: r.params, body, query: {} }); };
  try {
    const c = app.clients.upsert({ name: 'Acme', folderUrl: 'u', folderId: 'folderAAAAAAAA' });
    app.settings.setSelectedClient(c.id);
    const file = path.join(dir, 'a.mkv'); fs.writeFileSync(file, 'x');
    const done = app.jobs.create({ recordingId: 'r', sessionId: 's', sourcePath: file, clientSnapshot: app.clients.snapshot(c.id) });
    app.jobs.store.update((s) => { const j = s.jobs.find((x) => x.id === done.id); j.status = 'verified'; j.verifiedAt = 1; });
    const busy = app.jobs.create({ recordingId: 'r2', sessionId: 's2', sourcePath: path.join(dir, 'b.mkv'), clientSnapshot: app.clients.snapshot(c.id) });
    await assert.rejects(call('POST', `/api/jobs/${busy.id}/archive`), /Wait for this upload/);
    await call('POST', `/api/jobs/${done.id}/archive`);
    let st = app.state();
    assert.ok(st.jobs.find((j) => j.id === done.id).archivedAt, 'record kept, flagged archived');
    assert.equal(st.recent.some((j) => j.id === done.id), false, 'hidden from recent');
    assert.equal(fs.existsSync(file), true, 'local file untouched');
    await call('POST', `/api/jobs/${done.id}/unarchive`);
    assert.equal(app.state().jobs.find((j) => j.id === done.id).archivedAt, null);
    await call('POST', `/api/clients/${c.id}/archive`);
    st = app.state();
    assert.ok(st.clients[0].archivedAt); assert.equal(st.settings.selectedClientId, null, 'archived client deselected');
    assert.equal(app.clients.list().length, 0); assert.equal(app.clients.list({ includeArchived: true }).length, 1);
    await assert.rejects(call('POST', '/api/select-client', { clientId: c.id }), /archived/);
    assert.ok(app.clients.snapshot(c.id), 'snapshots for existing jobs still resolve');
    await call('POST', `/api/clients/${c.id}/unarchive`);
    assert.equal(app.clients.list().length, 1);
    app.sessions.store.update((d) => { d.recent.push({ id: 'old', state: 'uncertain', clientSnapshot: { clientId: c.id }, segments: [], startedAt: 1 }); });
    assert.equal(app.state().recording.needsRecovery.length, 1);
    await call('POST', '/api/sessions/old/dismiss');
    assert.equal(app.state().recording.needsRecovery.length, 0);
    assert.equal(app.sessions.data().recent.length, 1, 'session record kept');
  } finally { await app.stop(); cleanup(); }
});
