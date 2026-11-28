import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Settings } from './settings.js';
import { Clients } from './clients.js';
import { GoogleAuth } from './drive/oauth.js';
import { DriveApi } from './drive/api.js';
import { parseFolderUrl, folderWebUrl } from './drive/folder-url.js';
import { ObsManager } from './obs/manager.js';
import { detectObsConfig } from './obs/config.js';
import { SessionManager } from './recording/sessions.js';
import { JobQueue } from './queue/jobs.js';
import { transcriptCapability } from './transcripts.js';
import { openExternal } from './open.js';
import { HttpError } from './http.js';
import { migrateLegacyData } from './migrate.js';
import { titleSuggestions } from './recording/naming.js';

export const APP_VERSION = '1.2.1';

function publicJob(j) {
  const { uploadSessionUri, ...rest } = j;
  return { ...rest, hasUploadSession: !!uploadSessionUri, size: j.fingerprint?.size ?? null };
}

/** Wire every subsystem together and expose routes + a UI state snapshot. */
export function createApp({ dataDir, log, fetchImpl, WebSocketImpl, apiBase, tokenUri, authUri, openUrl = openExternal,
  stabilizeOpts, uploadOpts, verifyOpts, obsOpts = {}, now = Date.now } = {}) {
  const file = (n) => path.join(dataDir, n);
  const events = new EventEmitter();
  const migration = migrateLegacyData(dataDir, { log, now });
  const settings = new Settings(file('settings.json'));
  const clients = new Clients(file('clients.json'));
  const auth = new GoogleAuth({ credentialsFile: file('google-credentials.json'), tokensFile: file('google-tokens.json'), log, fetchImpl, openUrl, tokenUri, authUri, apiBase: apiBase || undefined, now });
  const api = new DriveApi({ auth, fetchImpl, log, apiBase: apiBase || undefined });
  const obs = new ObsManager({ settings, log, WebSocketImpl, ...obsOpts });
  const jobs = new JobQueue({ file: file('jobs.json'), log, api, clients, settings, now, stabilizeOpts, uploadOpts, verifyOpts });
  const sessions = new SessionManager({ file: file('sessions.json'), settings, clients, jobs, obs, log, now });
  sessions.attach();

  const bootstrapCodes = new Map();
  let broadcastTimer = null;
  const changed = () => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => { broadcastTimer = null; events.emit('state', state()); }, 40);
  };
  for (const src of [obs, auth, sessions, jobs]) src.on('changed', changed);
  obs.on('status', changed);
  jobs.on('progress', (job) => events.emit('progress', { id: job.id, ackedBytes: job.ackedBytes, size: job.fingerprint?.size ?? null }));
  auth.on('connected', () => { events.emit('activate'); jobs.kick(); });

  function readMigration() {
    try { return JSON.parse(fs.readFileSync(file('migration.json'), 'utf8')); } catch { return null; }
  }

  function obsDetectedSummary() {
    const d = detectObsConfig();
    return d.found ? { found: true, enabled: d.enabled, port: d.port, authRequired: d.authRequired } : { found: false, error: d.error };
  }

  function state() {
    const s = settings.publicView();
    const list = jobs.list().map(publicJob);
    const live = list.filter((j) => !j.archivedAt);
    const drive = auth.status();
    const obsStatus = { ...obs.status };
    const detected = obsDetectedSummary();
    const rec = sessions.state();
    const nameClientId = rec.active?.clientSnapshot?.clientId || s.selectedClientId;
    const sessData = sessions.data();
    return {
      version: APP_VERSION, pid: process.pid, now: now(), migration: readMigration(),
      settings: s, clients: clients.list({ includeArchived: true }), obs: { ...obsStatus, detected }, drive,
      recording: rec, titleSuggestions: titleSuggestions(sessData.recent, nameClientId), jobs: list.slice(0, 300), recent: live.slice(0, 20), transcripts: transcriptCapability,
      setup: {
        obsEnabledInObs: detected.enabled === true, obsConnected: obsStatus.state === 'connected',
        credentialsImported: drive.hasCredentials, driveConnected: drive.connected, hasClients: clients.list().length > 0,
        clientSelected: !!clients.get(s.selectedClientId) && !clients.get(s.selectedClientId).archivedAt,
      },
    };
  }

  function createBootstrapCode() {
    const code = crypto.randomBytes(24).toString('base64url');
    bootstrapCodes.set(code, now() + 60000);
    return code;
  }
  function consumeBootstrapCode(code) {
    const exp = bootstrapCodes.get(code);
    bootstrapCodes.delete(code);
    return !!exp && exp > now();
  }

  const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com', 'accounts.google.com']);
  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = []; const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, re, keys, handler });
  };
  function matchRoute(method, pathname) {
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(pathname);
      if (m) return { handler: r.handler, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
    }
    return null;
  }

  route('GET', '/api/state', () => state());

  route('POST', '/api/select-client', ({ body }) => {
    if (sessions.state().locked) throw new HttpError(409, 'Client selection is locked while a recording is in progress');
    const id = body.clientId || null;
    if (id && !clients.get(id)) throw new HttpError(404, 'Client not found');
    if (id && clients.get(id).archivedAt) throw new HttpError(409, 'That client is archived');
    settings.setSelectedClient(id); changed();
    return { selectedClientId: id };
  });

  route('POST', '/api/record/start', () => sessions.startRecording());
  route('POST', '/api/record/stop', () => sessions.stopRecording());
  route('POST', '/api/record/title', ({ body }) => {
    if (body.title !== undefined && typeof body.title !== 'string') throw new HttpError(400, 'Video name must be text');
    return sessions.setTitle(body.title || '');
  });

  async function verifyFolderInput(url) {
    const { folderId, resourceKey } = parseFolderUrl(url);
    if (!auth.isConnected()) throw new HttpError(409, 'Connect Google Drive in Settings before adding clients');
    const v = await api.verifyFolder(folderId, resourceKey);
    return { ...v, folderId, resourceKey, folderUrl: folderWebUrl(folderId, resourceKey) };
  }
  route('POST', '/api/clients/verify-folder', ({ body }) => verifyFolderInput(body.url));
  async function saveClient(id, body) {
    const v = await verifyFolderInput(body.folderUrl);
    if (!v.ok) throw new HttpError(400, v.reason);
    const c = clients.upsert({ id, name: body.name, folderUrl: v.folderUrl, folderId: v.folderId, resourceKey: v.resourceKey, driveId: v.driveId, folderName: v.name });
    changed();
    return c;
  }
  route('GET', '/api/clients', () => clients.list({ includeArchived: true }));
  route('POST', '/api/clients/:id/archive', ({ params }) => {
    if (sessions.state().active?.clientSnapshot?.clientId === params.id) throw new HttpError(409, 'This client is recording right now');
    const c = clients.setArchived(params.id, true);
    if (settings.get().selectedClientId === params.id) settings.setSelectedClient(null);
    changed(); return c;
  });
  route('POST', '/api/clients/:id/unarchive', ({ params }) => { const c = clients.setArchived(params.id, false); changed(); return c; });
  route('POST', '/api/jobs/:id/archive', ({ params }) => publicJob(jobs.setArchived(params.id, true)));
  route('POST', '/api/jobs/:id/unarchive', ({ params }) => publicJob(jobs.setArchived(params.id, false)));
  route('POST', '/api/sessions/:id/dismiss', ({ params }) => sessions.dismiss(params.id));
  route('POST', '/api/clients', ({ body }) => saveClient(null, body));
  route('PUT', '/api/clients/:id', ({ params, body }) => saveClient(params.id, body));

  route('POST', '/api/jobs/:id/retry', ({ params }) => publicJob(jobs.retry(params.id)));
  route('POST', '/api/jobs/:id/assign', ({ params, body }) => publicJob(jobs.assign(params.id, body.clientId)));
  route('POST', '/api/jobs/:id/remove-local', async ({ params }) => { const r = await jobs.removeLocal(params.id); changed(); return { ...r, job: publicJob(jobs.get(params.id)) }; });
  route('POST', '/api/jobs/:id/reveal', ({ params }) => {
    const job = jobs.get(params.id); if (!job) throw new HttpError(404, 'Upload not found');
    if (job.localRemoved) throw new HttpError(409, 'The local copy was removed');
    spawn('open', ['-R', job.sourcePath], { stdio: 'ignore' }).on('error', () => {});
    return { ok: true };
  });
  route('POST', '/api/sessions/:id/recover', ({ params, body }) => sessions.recover(params.id, body.path).then(publicJob));

  route('POST', '/api/settings/obs', ({ body }) => {
    settings.setObs({ host: body.host, port: body.port, password: body.password, source: 'manual' });
    obs.reconfigure(); changed();
    return settings.publicView().obs;
  });
  route('POST', '/api/obs/detect', () => {
    const d = detectObsConfig();
    if (!d.found) throw new HttpError(404, d.error);
    if (!d.enabled) throw new HttpError(409, 'OBS has the WebSocket server turned off. In OBS open Tools → WebSocket Server Settings and enable it.');
    settings.setObs({ host: '127.0.0.1', port: d.port, password: d.password, source: 'detected' });
    obs.reconfigure(); changed();
    return { port: d.port, authRequired: d.authRequired, hasPassword: !!d.password };
  });
  route('POST', '/api/obs/connect', () => { obs.reconfigure(); return obs.status; });
  route('POST', '/api/obs/disconnect', () => { obs.stop(); changed(); return obs.status; });

  route('POST', '/api/google/credentials', ({ body }) => {
    if (typeof body.json !== 'string') throw new HttpError(400, 'Expected the client JSON file contents');
    if (body.json.length > 64 * 1024) throw new HttpError(413, 'That file is too large to be an OAuth client JSON');
    const st = auth.importCredentials(body.json); changed(); return st;
  });
  route('POST', '/api/google/connect', () => auth.startFlow());
  route('POST', '/api/google/cancel', () => { auth.cancelFlow(); return auth.status(); });
  route('POST', '/api/google/disconnect', async () => { const st = await auth.disconnect(); changed(); return st; });

  route('POST', '/api/settings', ({ body }) => {
    if (body.cleanupDefault !== undefined) settings.setCleanupDefault(body.cleanupDefault);
    if (body.setupSeen) settings.markSetupSeen();
    changed(); return settings.publicView();
  });

  route('POST', '/api/bootstrap-link', () => ({ url: `${app.origin}/bootstrap/${createBootstrapCode()}` }));
  route('POST', '/api/open', async ({ body }) => {
    let u; try { u = new URL(String(body.url)); } catch { throw new HttpError(400, 'Invalid URL'); }
    if (u.protocol !== 'https:' || !DRIVE_HOSTS.has(u.hostname)) throw new HttpError(400, 'Only Google Drive links can be opened');
    await openUrl(u.href); return { ok: true };
  });

  const app = {
    settings, clients, auth, api, obs, sessions, jobs, events, state, routes, matchRoute, changed,
    createBootstrapCode, consumeBootstrapCode, origin: null,
    start() {
      if (settings.get().obs.autoConnect) obs.start();
      jobs.start();
      if (auth.isConnected() && !auth.status().email) auth.backfillEmail().catch(() => {});
    },
    migration,
    async stop() { jobs.stop(); obs.stop(); auth.cancelFlow(); clearTimeout(broadcastTimer); await sessions.idle().catch(() => {}); },
  };
  return app;
}
