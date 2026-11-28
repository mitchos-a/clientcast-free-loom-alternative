import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { JsonStore } from '../store.js';
import { Serial, newId } from '../serial.js';
import { OUTPUT } from '../obs/client.js';
import { sanitizeTitle, driveFileName } from './naming.js';

const PENDING_START_TTL_MS = 2 * 60 * 1000;
const RECENT_LIMIT = 100;
export const VIDEO_EXTENSIONS = new Set(['.mkv', '.mp4', '.mov', '.flv', '.ts', '.m4v', '.mpg', '.mpeg', '.webm']);

const DEFAULTS = { active: null, pendingStart: null, recent: [] };

/**
 * Owns the recording lifecycle. Every OBS event, reconcile and user action runs
 * through one Serial so concurrent callbacks cannot corrupt routing.
 *
 * A session snapshot is captured when the recording starts and is immutable
 * afterwards. Jobs are created only after the definitive STOPPED event (or a
 * RecordFileChanged split that finishes an earlier segment).
 */
export class SessionManager extends EventEmitter {
  constructor({ file, settings, clients, jobs, obs, log, now = Date.now, fsImpl = fs }) {
    super();
    this.store = new JsonStore(file, DEFAULTS);
    this.settings = settings; this.clients = clients; this.jobs = jobs; this.obs = obs; this.log = log;
    this.now = now; this.fs = fsImpl;
    this.serial = new Serial();
  }

  attach() {
    this.obs.on('connected', (client) => this.serial.run(() => this.reconcile(client)));
    this.obs.on('obs-event', (ev) => this.serial.run(() => this.handleEvent(ev)));
    this.obs.on('disconnected', () => this.serial.run(() => this.onDisconnected()));
  }

  data() { return this.store.load(); }
  save() { this.store.save(); this.emit('changed'); }
  idle() { return this.serial.idle(); }

  state() {
    const d = this.data();
    return {
      active: d.active,
      locked: !!d.active,
      pendingStart: !!d.pendingStart,
      recent: d.recent.slice(0, 30),
      needsRecovery: d.recent.filter((s) => s.state === 'uncertain' && s.clientSnapshot && !s.recoveredAt && !s.dismissedAt),
    };
  }

  _newSession({ origin, clientSnapshot, cleanup, assignmentRequired, note, title = '' }) {
    const id = newId('rec');
    return {
      id, recordingId: id, origin, title: sanitizeTitle(title), clientSnapshot: clientSnapshot || null, cleanup: !!cleanup,
      assignmentRequired: !!assignmentRequired, startedAt: this.now(), stoppedAt: null, state: 'starting',
      segments: [], note: note || null, stopRequestedAt: null, stopRpcOutputPath: null, connectionLostAt: null,
    };
  }

  _addSegment(sess, filePath, source) {
    let seg = sess.segments.find((s) => s.path === filePath);
    if (seg) return seg;
    seg = { path: filePath, source, addedAt: this.now(), jobId: null };
    sess.segments.push(seg);
    return seg;
  }

  _pushRecent(d, sess) {
    d.recent = [sess, ...d.recent.filter((s) => s.id !== sess.id)].slice(0, RECENT_LIMIT);
  }

  _fileName(sess, segmentIndex) {
    return driveFileName({
      title: sess.title, clientName: sess.clientSnapshot?.clientName, startedAt: sess.startedAt,
      sourcePath: sess.segments[segmentIndex]?.path, segmentIndex, multiFile: sess.segments.length > 1,
    });
  }

  _enqueueSegment(sess, seg) {
    if (seg.jobId) return null;
    const existing = this.jobs.findLiveBySource(seg.path);
    if (existing) { seg.jobId = existing.id; return existing; }
    const job = this.jobs.create({
      recordingId: sess.recordingId, sessionId: sess.id, segmentIndex: sess.segments.indexOf(seg),
      sourcePath: seg.path, clientSnapshot: sess.clientSnapshot, cleanup: sess.cleanup, origin: sess.origin,
      pathInferred: seg.source === 'inferred', recordedAt: sess.startedAt,
      fileName: this._fileName(sess, sess.segments.indexOf(seg)),
    });
    seg.jobId = job.id;
    return job;
  }

  _resolvePath(p) {
    if (!p) return null;
    if (path.isAbsolute(p)) return p;
    const dir = this.obs.status?.recordDirectory;
    return dir ? path.join(dir, p) : p;
  }

  /** Best effort: find the first file of a split recording (OBS only reports the new one). */
  _inferFirstSegment(sess, excludePath) {
    const dir = this.obs.status?.recordDirectory || (excludePath ? path.dirname(excludePath) : null);
    if (!dir) return null;
    let best = null;
    try {
      for (const name of this.fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (full === excludePath || !VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
        let st; try { st = this.fs.lstatSync(full); } catch { continue; }
        if (!st.isFile() || st.mtimeMs < sess.startedAt - 5000) continue;
        if (this.jobs.findBySource(full)) continue;
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: full, mtimeMs: st.mtimeMs };
      }
    } catch { return null; }
    return best?.path || null;
  }

  // ----- user actions -------------------------------------------------------

  startRecording() {
    return this.serial.run(async () => {
      const d = this.data();
      if (d.active) throw new Error('A recording is already in progress');
      if (!this.obs.connected) throw new Error('OBS is not connected');
      const s = this.settings.get();
      const snap = this.clients.snapshot(s.selectedClientId);
      if (!snap) throw new Error('Select a client before recording');
      d.pendingStart = { clientSnapshot: snap, cleanup: !!s.cleanupDefault, title: sanitizeTitle(s.draftTitle), requestedAt: this.now() };
      this.save();
      try {
        await this.obs.call('StartRecord');
      } catch (err) {
        d.pendingStart = null; this.save();
        throw err;
      }
      return { ok: true };
    });
  }

  async stopRecording() {
    const sessionId = await this.serial.run(async () => {
      const d = this.data();
      if (!d.active) throw new Error('No recording is in progress');
      d.active.stopRequestedAt = this.now();
      this.save();
      return d.active.id;
    });
    // The RPC answer only acknowledges the request; the file is finished when
    // RecordStateChanged STOPPED arrives, which is handled by handleEvent.
    const res = await this.obs.call('StopRecord');
    await this.serial.run(() => {
      const d = this.data();
      const sess = d.active?.id === sessionId ? d.active : d.recent.find((s) => s.id === sessionId);
      if (sess && res?.outputPath) sess.stopRpcOutputPath = this._resolvePath(res.outputPath);
      this.save();
    });
    return { ok: true };
  }

  /**
   * Set the video name. Before recording it is a draft in settings; once a
   * recording exists it belongs to that session and also renames any of its
   * files that have not started uploading yet.
   */
  setTitle(raw) {
    return this.serial.run(() => {
      const title = sanitizeTitle(raw);
      const d = this.data();
      if (!d.active) { this.settings.setDraftTitle(title); this.emit('changed'); return { title, scope: 'draft' }; }
      const sess = d.active;
      sess.title = title;
      this.jobs.renameForSession(sess.id, (job) => this._fileName(sess, job.segmentIndex));
      this.save();
      return { title, scope: 'recording' };
    });
  }

  /** Hide an uncertain session from the recovery list; the record is kept. */
  dismiss(sessionId) {
    return this.serial.run(() => {
      const d = this.data();
      const sess = d.recent.find((s) => s.id === sessionId);
      if (!sess) throw new Error('Recording session not found');
      sess.dismissedAt = this.now();
      this.save();
      return sess;
    });
  }

  /** Attach a finished file to an archived session's original snapshot. */
  recover(sessionId, filePath) {
    return this.serial.run(() => {
      const d = this.data();
      if (d.active && d.active.id === sessionId) throw new Error('That recording is still in progress');
      const sess = d.recent.find((s) => s.id === sessionId);
      if (!sess) throw new Error('Recording session not found');
      if (!sess.clientSnapshot) throw new Error('This session has no client. Use Assign on the upload instead.');
      const resolved = path.resolve(String(filePath || ''));
      if (!filePath) throw new Error('Choose a recording file');
      if (d.active && d.active.segments.some((seg) => seg.path === resolved)) {
        throw new Error('That file belongs to the recording currently in progress');
      }
      if (this.jobs.findLiveBySource(resolved)) throw new Error('That file is already in the upload queue');
      let st;
      try { st = this.fs.lstatSync(resolved); } catch { throw new Error('That file does not exist'); }
      if (st.isSymbolicLink()) throw new Error('Symbolic links are not accepted');
      if (!st.isFile()) throw new Error('That is not a regular file');
      const seg = this._addSegment(sess, resolved, 'recovered');
      const job = this._enqueueSegment(sess, seg);
      sess.recoveredAt = this.now();
      this.save();
      return job;
    });
  }

  // ----- OBS lifecycle --------------------------------------------------------

  async reconcile(client) {
    const d = this.data();
    if (d.active) {
      d.active.state = 'uncertain';
      d.active.note = 'OBS connection was lost while this recording was active. Recover its file if OBS finished it.';
      this._pushRecent(d, d.active);
      d.active = null;
    }
    if (d.pendingStart && this.now() - d.pendingStart.requestedAt > PENDING_START_TTL_MS) d.pendingStart = null;
    let status = null;
    try { status = await client.call('GetRecordStatus'); } catch (err) { this.log?.warn('GetRecordStatus failed during reconcile', { message: err.message }); }
    if (status?.outputActive) {
      d.active = this._newSession({
        origin: 'reconnect', clientSnapshot: null, cleanup: false, assignmentRequired: true,
        note: 'This recording was already running when ClientCast connected to OBS. Assign it to a client after it stops.',
      });
      d.active.state = 'recording';
      d.pendingStart = null;
    }
    this.save();
  }

  onDisconnected() {
    const d = this.data();
    if (d.active) { d.active.connectionLostAt = this.now(); this.save(); }
  }

  async handleEvent({ eventType, eventData }) {
    if (eventType === 'RecordStateChanged') return this._onRecordState(eventData || {});
    if (eventType === 'RecordFileChanged') return this._onFileChanged(eventData || {});
    return undefined;
  }

  _sessionFromStart(d) {
    const ps = d.pendingStart; d.pendingStart = null;
    const s = this.settings.get();
    const draft = s.draftTitle || '';
    if (draft) this.settings.setDraftTitle('');
    if (ps && this.now() - ps.requestedAt < PENDING_START_TTL_MS) {
      return this._newSession({ origin: 'app', clientSnapshot: ps.clientSnapshot, cleanup: ps.cleanup, assignmentRequired: false, title: draft || ps.title });
    }
    const snap = this.clients.snapshot(s.selectedClientId);
    if (snap) {
      return this._newSession({ origin: 'obs', clientSnapshot: snap, cleanup: !!s.cleanupDefault, assignmentRequired: false, title: draft,
        note: 'Started from OBS. Routed to the client selected in ClientCast at that moment.' });
    }
    return this._newSession({ origin: 'obs', clientSnapshot: null, cleanup: false, assignmentRequired: true, title: draft,
      note: 'Started from OBS with no client selected. Assign it after it stops.' });
  }

  _onRecordState({ outputState, outputPath }) {
    const d = this.data();
    switch (outputState) {
      case OUTPUT.STARTING:
      case OUTPUT.STARTED: {
        if (d.active) {
          if (outputState === OUTPUT.STARTED) d.active.state = 'recording';
        } else {
          d.active = this._sessionFromStart(d);
          if (outputState === OUTPUT.STARTED) d.active.state = 'recording';
          this.log?.info('Recording session started', { id: d.active.id, origin: d.active.origin, client: d.active.clientSnapshot?.clientName || null });
        }
        this.save();
        return;
      }
      case OUTPUT.STOPPING:
        if (d.active) { d.active.state = 'stopping'; this.save(); }
        return;
      case OUTPUT.STOPPED: {
        const resolved = this._resolvePath(outputPath);
        let sess = d.active;
        if (!sess) {
          sess = this._newSession({ origin: 'unknown', clientSnapshot: null, cleanup: false, assignmentRequired: true,
            note: 'ClientCast saw this recording stop but did not see it start. Assign it to a client.' });
          d.pendingStart = null;
        }
        sess.state = 'stopped'; sess.stoppedAt = this.now();
        if (resolved) this._addSegment(sess, resolved, 'stop');
        else if (sess.segments.length === 0) sess.note = `${sess.note ? `${sess.note} ` : ''}OBS did not report an output file path. Recover the file manually.`;
        if (!resolved && sess.segments.length === 0 && sess.clientSnapshot) sess.state = 'uncertain';
        d.active = null;
        this._pushRecent(d, sess);
        for (const seg of sess.segments) this._enqueueSegment(sess, seg);
        this.log?.info('Recording session stopped', { id: sess.id, segments: sess.segments.length });
        this.save();
        return;
      }
      case OUTPUT.PAUSED:
      case OUTPUT.RESUMED:
        if (d.active) { d.active.paused = outputState === OUTPUT.PAUSED; this.save(); }
        return;
      default:
    }
  }

  _onFileChanged({ newOutputPath }) {
    const d = this.data();
    const resolved = this._resolvePath(newOutputPath);
    if (!resolved) return;
    let sess = d.active;
    if (!sess) {
      sess = d.active = this._newSession({ origin: 'unknown', clientSnapshot: null, cleanup: false, assignmentRequired: true,
        note: 'ClientCast saw a file split without seeing the recording start. Assign it to a client after it stops.' });
      sess.state = 'recording';
    }
    if (sess.segments.length === 0) {
      const inferred = this._inferFirstSegment(sess, resolved);
      if (inferred) this._addSegment(sess, inferred, 'inferred');
      else sess.note = `${sess.note ? `${sess.note} ` : ''}The first split segment's path was not reported by OBS; recover it manually if needed.`;
    }
    const prev = sess.segments[sess.segments.length - 1];
    this._addSegment(sess, resolved, 'split');
    if (prev && prev.path !== resolved) {
      prev.completedAt = this.now();
      this._enqueueSegment(sess, prev);
    }
    this.save();
  }
}
