import path from 'node:path';
import { EventEmitter } from 'node:events';
import { JsonStore } from '../store.js';
import { newId } from '../serial.js';
import { mimeFor } from '../mime.js';
import { waitForStableFile, StabilizeError } from '../recording/stabilize.js';
import { fingerprintFile, checkFingerprint } from '../recording/fingerprint.js';
import { uploadJob } from '../drive/uploader.js';
import { verifyRemote } from '../drive/verify.js';
import { removeLocalCopy } from './cleanup.js';

export const STATUS = {
  WAITING_FILE: 'waiting_for_file', UNASSIGNED: 'unassigned', QUEUED: 'queued', UPLOADING: 'uploading',
  VERIFYING: 'verifying', VERIFIED: 'verified', FAILED: 'failed', ATTENTION: 'attention',
};
const ACTIVE = new Set([STATUS.WAITING_FILE, STATUS.QUEUED, STATUS.UPLOADING, STATUS.VERIFYING]);
const MAX_AUTO_ATTEMPTS = 8;

/**
 * Persisted upload queue. One upload at a time. Every durable change is saved
 * atomically so a restart resumes exactly where it left off.
 */
export class JobQueue extends EventEmitter {
  constructor({ file, log, api, clients, settings, now = Date.now, stabilizeOpts = {}, uploadOpts = {}, verifyOpts = {}, backoffBaseMs = 1000, backoffMaxMs = 60000 }) {
    super();
    this.store = new JsonStore(file, { jobs: [] });
    this.log = log; this.api = api; this.clients = clients; this.settings = settings; this.now = now;
    this.stabilizeOpts = stabilizeOpts; this.uploadOpts = uploadOpts; this.verifyOpts = verifyOpts;
    this.backoffBaseMs = backoffBaseMs; this.backoffMaxMs = backoffMaxMs;
    this.running = false; this.processing = null; this.timer = null;
  }

  list({ includeArchived = true } = {}) { return [...this.store.load().jobs].filter((j) => includeArchived || !j.archivedAt).sort((a, b) => b.createdAt - a.createdAt); }

  setArchived(id, archived) {
    const job = this.get(id);
    if (!job) throw new Error('Upload not found');
    if (archived && ACTIVE.has(job.status)) throw new Error('Wait for this upload to finish or fail before archiving it');
    job.archivedAt = archived ? this.now() : null;
    this._touch(job, archived ? 'Archived (record kept)' : 'Unarchived');
    this.save();
    return job;
  }
  get(id) { return this.store.load().jobs.find((j) => j.id === id) || null; }
  findBySource(sourcePath) { return this.store.load().jobs.find((j) => j.sourcePath === sourcePath) || null; }
  /** A job for this path whose local file is still the one it refers to (not removed). */
  findLiveBySource(sourcePath) { return this.store.load().jobs.find((j) => j.sourcePath === sourcePath && !j.localRemoved) || null; }
  save() { this.store.save(); this.emit('changed'); }

  _touch(job, event) {
    job.updatedAt = this.now();
    if (event) { job.history = job.history || []; job.history.push({ at: job.updatedAt, event }); if (job.history.length > 50) job.history.shift(); }
  }

  create({ recordingId, sessionId, segmentIndex = 0, sourcePath, clientSnapshot = null, cleanup = false, origin = 'app', pathInferred = false, recordedAt = null, fileName = null }) {
    const existing = this.findLiveBySource(sourcePath);
    if (existing) return existing;
    const job = {
      id: newId('job'), recordingId, sessionId, segmentIndex, sourcePath, fileName: fileName || path.basename(sourcePath), mimeType: mimeFor(sourcePath),
      createdAt: this.now(), recordedAt: recordedAt || this.now(), updatedAt: this.now(), origin, pathInferred,
      clientSnapshot: clientSnapshot ? { ...clientSnapshot } : null, cleanup: !!cleanup,
      fingerprint: null, remoteFileId: null, uploadSessionUri: null, ackedBytes: 0, attempts: 0,
      status: clientSnapshot ? STATUS.WAITING_FILE : STATUS.UNASSIGNED, error: null, cleanupError: null,
      localRemoved: false, localRemovedAt: null, remote: null, driveUrl: null, verifiedAt: null, nextAttemptAt: this.now(), history: [],
    };
    this._touch(job, clientSnapshot ? 'Queued after OBS reported the recording stopped' : 'Recording finished without a known client');
    this.store.load().jobs.push(job);
    this.save();
    this.log?.info('Job created', { id: job.id, file: job.fileName, client: clientSnapshot?.clientName || null });
    this.kick();
    return job;
  }

  /** True while the Drive name can still change: nothing has been sent to Drive yet. */
  canRename(job) {
    return !!job && !job.uploadSessionUri && !job.remote && !job.verifiedAt
      && !(this.processing === job.id && job.status === STATUS.UPLOADING);
  }

  /** Rename a recording's not-yet-uploaded files. Returns how many changed. */
  renameForSession(sessionId, nameFor) {
    let changed = 0;
    for (const job of this.store.load().jobs) {
      if (job.sessionId !== sessionId || !this.canRename(job)) continue;
      const name = nameFor(job);
      if (!name || name === job.fileName) continue;
      this._touch(job, `Renamed to ${name}`);
      job.fileName = name; changed += 1;
    }
    if (changed) this.save();
    return changed;
  }

  retry(id) {
    const job = this.get(id);
    if (!job) throw new Error('Upload not found');
    if (job.status === STATUS.VERIFIED) throw new Error('This upload is already verified');
    if (job.status === STATUS.UNASSIGNED) throw new Error('Assign a client first');
    if (this.processing === job.id) throw new Error('This upload is being processed right now');
    job.attempts = 0; job.error = null; job.nextAttemptAt = this.now();
    job.status = !job.fingerprint ? STATUS.WAITING_FILE : !job.remote ? STATUS.QUEUED : STATUS.VERIFYING;
    this._touch(job, 'Retry requested');
    this.save(); this.kick();
    return job;
  }

  assign(id, clientId) {
    const job = this.get(id);
    if (!job) throw new Error('Upload not found');
    if (job.clientSnapshot) throw new Error('This recording already has a client; routing cannot be changed');
    const snap = this.clients.snapshot(clientId);
    if (!snap) throw new Error('Client not found');
    job.clientSnapshot = snap;
    job.cleanup = !!this.settings?.get().cleanupDefault;
    job.status = job.fingerprint ? STATUS.QUEUED : STATUS.WAITING_FILE;
    job.error = null; job.attempts = 0; job.nextAttemptAt = this.now();
    this._touch(job, `Assigned to ${snap.clientName}`);
    this.save(); this.kick();
    return job;
  }

  async removeLocal(id) {
    const job = this.get(id);
    if (!job) throw new Error('Upload not found');
    if (this.processing === job.id) throw new Error('This upload is being processed right now');
    const r = await removeLocalCopy(job, { api: this.api, now: this.now, log: this.log });
    this._touch(job, r.ok ? 'Local copy removed' : `Local copy kept: ${r.error}`);
    this.save();
    return r;
  }

  start() { this.running = true; this.kick(); }
  stop() { this.running = false; clearTimeout(this.timer); this.timer = null; }

  kick() {
    if (!this.running || this.processing) return;
    clearTimeout(this.timer); this.timer = null;
    setImmediate(() => this._tick());
  }

  _next() {
    const now = this.now();
    return this.store.load().jobs
      .filter((j) => ACTIVE.has(j.status) && j.nextAttemptAt <= now)
      .sort((a, b) => a.createdAt - b.createdAt)[0] || null;
  }

  async _tick() {
    if (!this.running || this.processing) return;
    const job = this._next();
    if (!job) {
      const waiting = this.store.load().jobs.filter((j) => ACTIVE.has(j.status)).map((j) => j.nextAttemptAt);
      if (waiting.length) {
        const delay = Math.max(50, Math.min(...waiting) - this.now());
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.timer = null; this._tick(); }, delay);
      }
      return;
    }
    this.processing = job.id;
    try { await this._process(job); }
    catch (err) { this.log?.error('Unexpected worker error', { jobId: job.id, message: err.message }); this._fail(job, err); }
    finally { this.processing = null; if (this.running) setImmediate(() => this._tick()); }
  }

  _attention(job, message) {
    job.status = STATUS.ATTENTION; job.error = message;
    this._touch(job, message); this.save();
    this.log?.warn('Job needs attention', { jobId: job.id, message });
  }

  _fail(job, err) {
    const retryable = err?.retryable !== false && !err?.isAuth;
    job.attempts += 1;
    const msg = err?.message || String(err);
    if (err?.isAuth) {
      job.attempts -= 1; job.error = msg; job.nextAttemptAt = this.now() + 15000;
      if (job.status === STATUS.UPLOADING) job.status = STATUS.QUEUED;
      this._touch(job, null); this.save();
      return;
    }
    if (!retryable) {
      job.status = STATUS.FAILED; job.error = msg; this._touch(job, `Failed: ${msg}`); this.save(); return;
    }
    if (job.attempts >= MAX_AUTO_ATTEMPTS) {
      job.status = STATUS.FAILED; job.error = `${msg} (gave up after ${job.attempts} attempts; use Retry)`; this._touch(job, job.error); this.save(); return;
    }
    const stillWriting = err instanceof StabilizeError;
    const base = stillWriting ? 5000 : this.backoffBaseMs * 2 ** (job.attempts - 1);
    const jitter = Math.floor(Math.random() * 500);
    job.nextAttemptAt = this.now() + Math.min(this.backoffMaxMs, base) + jitter;
    job.error = `${msg} (retrying)`;
    if (job.status === STATUS.UPLOADING) job.status = STATUS.QUEUED;
    this._touch(job, `Attempt ${job.attempts} failed: ${msg}`); this.save();
  }

  async _process(job) {
    try {
      if (!job.fingerprint) {
        job.status = STATUS.WAITING_FILE; this._touch(job, null); this.save();
        await waitForStableFile(job.sourcePath, this.stabilizeOpts);
        const fp = await fingerprintFile(job.sourcePath);
        if (!job.fingerprint) job.fingerprint = fp; // immutable once set
        job.status = STATUS.QUEUED; job.error = null; job.attempts = 0;
        this._touch(job, `Fingerprinted ${fp.size} bytes, md5 ${fp.md5}`); this.save();
      } else {
        const chk = await checkFingerprint(job.sourcePath, job.fingerprint);
        if (!chk.ok && !job.remote) {
          this._attention(job, `The local file changed after it was fingerprinted (${chk.reason}). The original fingerprint was kept and nothing was uploaded.`);
          return;
        }
      }
      if (!job.remote) {
        job.status = STATUS.UPLOADING; this._touch(job, 'Uploading'); this.save();
        await uploadJob(job, {
          api: this.api, ...this.uploadOpts, log: this.log,
          persist: () => { this._touch(job, null); this.store.save(); },
          onProgress: () => this.emit('progress', job),
        });
        job.status = STATUS.VERIFYING; job.error = null; job.attempts = 0; this._touch(job, 'Upload complete; verifying'); this.save();
      }
      if (!job.verifiedAt) {
        job.status = STATUS.VERIFYING; this.save();
        const v = await verifyRemote(job, { api: this.api, ...this.verifyOpts });
        if (!v.ok) {
          if (v.retryable) { const e = new Error(v.reason); e.retryable = true; throw e; }
          this._attention(job, `Upload finished but verification failed: ${v.reason}. The local file was kept.`);
          job.remote = v.remote || job.remote; this.save();
          return;
        }
        job.remote = v.remote; job.driveUrl = v.remote.webViewLink || null; job.verifiedAt = this.now();
        job.status = STATUS.VERIFIED; job.error = null; job.attempts = 0;
        this._touch(job, 'Verified: size, checksum, folder and trash state match'); this.save();
        this.log?.info('Job verified', { jobId: job.id, remoteId: job.remoteFileId });
        this.emit('verified', job);
      }
      if (job.cleanup && !job.localRemoved) {
        const r = await removeLocalCopy(job, { api: this.api, now: this.now, log: this.log });
        this._touch(job, r.ok ? 'Local copy removed automatically' : `Automatic cleanup skipped: ${r.error}`); this.save();
      }
    } catch (err) {
      this._fail(job, err);
    }
  }
}
