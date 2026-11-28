import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from './store.js';
import { mimeFor } from './mime.js';
import { folderWebUrl } from './drive/folder-url.js';
import { detectObsConfig } from './obs/config.js';
import { AUTH_URI, TOKEN_URI } from './drive/oauth.js';

const SOURCE = 'ClientCast 1.0.3 (state.json / credentials.json)';

/**
 * One-time import of the previous ClientCast generation's data, which lived in
 * the same Application Support folder as state.json + credentials.json.
 * Runs only when this generation has no settings/jobs yet. Legacy files are
 * read, never modified or removed. Writes migration.json with provenance.
 */
export function migrateLegacyData(dataDir, { log, now = Date.now, detect = detectObsConfig, fsImpl = fs } = {}) {
  const f = (n) => path.join(dataDir, n);
  if (!fsImpl.existsSync(f('state.json'))) return null;
  const marker = new JsonStore(f('migration.json'), {});
  let existing = null;
  try { existing = JSON.parse(fsImpl.readFileSync(f('migration.json'), 'utf8')); } catch { existing = null; }
  if (existing?.status === 'complete') return null;
  // No marker but this generation already has data: a fresh 1.1.0 install, never overwrite it.
  if (!existing && (fsImpl.existsSync(f('settings.json')) || fsImpl.existsSync(f('jobs.json')))) return null;
  if (existing) log?.warn('Previous import did not finish; redoing it', { startedAt: existing.at });
  let legacy; let creds = null;
  try { legacy = JSON.parse(fsImpl.readFileSync(f('state.json'), 'utf8')); } catch (err) { log?.warn('Legacy state.json unreadable; skipping migration', { message: err.message }); return null; }
  try { creds = JSON.parse(fsImpl.readFileSync(f('credentials.json'), 'utf8')); } catch { creds = null; }
  const report = { from: SOURCE, at: new Date(now()).toISOString(), status: 'started', clients: 0, jobs: 0, credentials: false, tokens: false, legacyFilesLeftInPlace: true, notes: [] };
  marker.save(report);

  // Settings
  const settings = new JsonStore(f('settings.json'), {});
  const s = { obs: { host: '127.0.0.1', port: 4455, password: '', source: 'manual', autoConnect: true }, selectedClientId: legacy.selectedClientId || null, cleanupDefault: !!legacy.settings?.removeAfterUpload, setupSeenAt: null, migratedFrom: SOURCE };
  try { const u = new URL(legacy.settings?.obsUrl || 'ws://127.0.0.1:4455/'); s.obs.host = u.hostname || '127.0.0.1'; s.obs.port = Number(u.port) || 4455; } catch { /* keep defaults */ }
  if (legacy.settings?.useDetectedOBS !== false) {
    const d = detect();
    if (d.found && d.enabled) { s.obs.port = d.port; s.obs.password = d.password; s.obs.source = 'detected'; }
    else report.notes.push('OBS WebSocket settings could not be read from OBS; enter them in Settings.');
  }

  // Clients (keep legacy ids so the selected client and job snapshots still line up)
  const clients = new JsonStore(f('clients.json'), { clients: [] });
  const clientList = [];
  for (const c of legacy.clients || []) {
    if (!c?.id || !c?.folderId) continue;
    clientList.push({ id: c.id, name: c.name || 'Client', folderUrl: folderWebUrl(c.folderId, null), folderId: c.folderId, resourceKey: null, driveId: null,
      folderName: c.folderName || null, verifiedAt: null, createdAt: report.at, updatedAt: report.at, importedFrom: SOURCE });
  }
  if (s.selectedClientId && !clientList.some((c) => c.id === s.selectedClientId)) s.selectedClientId = null;
  report.clients = clientList.length;

  // Jobs: history is kept; nothing is resumed automatically on first start.
  const jobs = new JsonStore(f('jobs.json'), { jobs: [] });
  const jobList = [];
  for (const j of legacy.jobs || []) {
    if (!j?.id || !j?.localPath) continue;
    const c = j.client || null;
    const created = Date.parse(j.createdAt) || now();
    const verified = j.status === 'verified' && (j.remoteId || j.driveUrl);
    const status = verified ? 'verified' : j.status === 'failed' ? 'failed' : c ? 'attention' : 'unassigned';
    const exists = (() => { try { return fsImpl.lstatSync(j.localPath).isFile(); } catch { return false; } })();
    const fp = j.fileIdentity && typeof j.fileIdentity.size === 'number' ? { ...j.fileIdentity, capturedAt: j.createdAt || report.at } : null;
    jobList.push({
      id: j.id, recordingId: j.recordingId || j.id, sessionId: null, segmentIndex: 0, sourcePath: j.localPath, fileName: j.filename || path.basename(j.localPath), mimeType: mimeFor(j.localPath),
      createdAt: created, recordedAt: created, updatedAt: now(), origin: 'legacy', pathInferred: false,
      clientSnapshot: c ? { clientId: c.id, clientName: c.name, folderId: c.folderId, folderUrl: folderWebUrl(c.folderId, null), folderName: c.folderName || null, resourceKey: null, driveId: null } : null,
      cleanup: !!j.removeAfterUpload, fingerprint: fp, remoteFileId: j.remoteId || null, uploadSessionUri: null, ackedBytes: Number(j.bytesUploaded) || 0, attempts: 0,
      status, error: status === 'attention' ? `Imported from the previous ClientCast version while ${j.status || 'in progress'}. Press Retry to continue it.` : j.error || null,
      cleanupError: null, localRemoved: !exists, localRemovedAt: null, remote: j.remoteId ? { id: j.remoteId, webViewLink: j.driveUrl || null } : null, driveUrl: j.driveUrl || null,
      verifiedAt: verified ? (Date.parse(j.verifiedAt) || created) : null, nextAttemptAt: Number.MAX_SAFE_INTEGER, legacy: true,
      history: [{ at: now(), event: `Imported from ${SOURCE}${exists ? '' : ' (local file not found at import)'}` }],
    });
  }
  report.jobs = jobList.length;

  // Google OAuth client + tokens
  if (creds?.oauthClient?.client_id && creds?.oauthClient?.client_secret) {
    new JsonStore(f('google-credentials.json'), {}).save({ clientId: creds.oauthClient.client_id, clientSecret: creds.oauthClient.client_secret, projectId: null, authUri: AUTH_URI, tokenUri: TOKEN_URI, importedAt: report.at, importedFrom: SOURCE });
    report.credentials = true;
    const t = creds.tokens;
    if (t?.refresh_token) {
      new JsonStore(f('google-tokens.json'), {}).save({ accessToken: t.access_token || null, refreshToken: t.refresh_token, scope: t.scope || null, expiresAt: Number(t.expiresAt) || 0, connectedAt: report.at, email: null, importedFrom: SOURCE });
      report.tokens = true;
    } else report.notes.push('No Google refresh token found in the previous version; connect Google Drive again.');
  } else report.notes.push('No Google OAuth client found in the previous version; import the client JSON again.');

  settings.save(s);
  clients.save({ clients: clientList });
  jobs.save({ jobs: jobList });
  report.status = 'complete'; report.completedAt = new Date(now()).toISOString();
  marker.save(report);
  log?.info('Migrated data from previous ClientCast version', { clients: report.clients, jobs: report.jobs, credentials: report.credentials, tokens: report.tokens });
  return report;
}
