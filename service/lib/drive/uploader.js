import fsp from 'node:fs/promises';
import path from 'node:path';
import { DriveError, isTransientStatus, FILE_FIELDS } from './api.js';
import { mimeFor } from '../mime.js';

export const CHUNK_SIZE = 8 * 1024 * 1024; // multiple of 256 KiB

export class UploadError extends Error {
  constructor(message, { retryable = false, status = null } = {}) { super(message); this.name = 'UploadError'; this.retryable = retryable; this.status = status; }
}

export function parseRangeEnd(rangeHeader) {
  if (!rangeHeader) return 0;
  const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader);
  return m ? Number(m[2]) + 1 : 0;
}

async function queryStatus(api, sessionUri, total) {
  const res = await api.fetchWithAuth(sessionUri, { method: 'PUT', headers: { 'Content-Range': `bytes */${total}`, 'Content-Length': '0' } });
  if (res.status === 308) return { received: parseRangeEnd(res.headers.get('range')) };
  if (res.status === 200 || res.status === 201) { let file = null; try { file = await res.json(); } catch { /* empty */ } return { complete: true, file }; }
  if (res.status === 404 || res.status === 410) return { expired: true };
  if (isTransientStatus(res.status)) throw new UploadError(`Drive returned ${res.status} while checking the upload`, { retryable: true, status: res.status });
  throw await api.errorFrom(res, 'Checking upload status');
}

async function initiateSession(api, job, total) {
  const { clientSnapshot: c } = job;
  const url = new URL(`${api.apiBase}/upload/drive/v3/files`);
  url.searchParams.set('uploadType', 'resumable');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('fields', FILE_FIELDS);
  const headers = {
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': job.mimeType,
    'X-Upload-Content-Length': String(total),
  };
  if (c.resourceKey) headers['X-Goog-Drive-Resource-Keys'] = `${c.folderId}/${c.resourceKey}`;
  const metadata = { id: job.remoteFileId, name: job.fileName, parents: [c.folderId], mimeType: job.mimeType };
  const res = await api.fetchWithAuth(url.href, { method: 'POST', headers, body: JSON.stringify(metadata) });
  if (res.status === 409) return { conflict: true };
  if (!res.ok) {
    const err = await api.errorFrom(res, 'Starting the upload');
    if (res.status === 404) err.message = `The destination folder was not found or is no longer accessible (${c.folderName || c.folderId})`;
    throw err;
  }
  const location = res.headers.get('location');
  if (!location) throw new UploadError('Drive did not return an upload session URI', { retryable: true });
  return { sessionUri: location };
}

/**
 * Resumable upload of job.sourcePath into the job's snapshot folder.
 * Mutates job (remoteFileId, uploadSessionUri, ackedBytes, remote) and calls
 * persist() after every durable change. Never re-fingerprints the file.
 */
export async function uploadJob(job, { api, chunkSize = CHUNK_SIZE, persist = () => {}, onProgress = () => {}, fspImpl = fsp, log }) {
  if (!job.fingerprint) throw new UploadError('Cannot upload without a fingerprint', { retryable: false });
  if (!job.clientSnapshot?.folderId) throw new UploadError('This recording has no destination folder yet', { retryable: false });
  const total = job.fingerprint.size;
  job.mimeType ||= mimeFor(job.sourcePath);
  job.fileName ||= path.basename(job.sourcePath);

  if (!job.remoteFileId) { job.remoteFileId = await api.generateId(); persist(); }

  const matchesLocal = (f) => f && !f.trashed && Number(f.size) === total && (!f.md5Checksum || f.md5Checksum === job.fingerprint.md5);

  if (job.uploadSessionUri) {
    const q = await queryStatus(api, job.uploadSessionUri, total);
    if (q.complete) {
      const remote = q.file?.id ? q.file : await api.getFile(job.remoteFileId);
      job.remote = remote; job.ackedBytes = total; persist();
      return remote;
    }
    if (q.expired) { log?.info('Upload session expired; restarting with same file ID', { jobId: job.id }); job.uploadSessionUri = null; job.ackedBytes = 0; persist(); }
    else { job.ackedBytes = q.received; persist(); }
  }

  if (!job.uploadSessionUri) {
    // A previous attempt may have completed without us seeing the final response.
    const existing = await api.findFile(job.remoteFileId);
    if (existing) {
      if (matchesLocal(existing)) { job.remote = existing; job.ackedBytes = total; persist(); return existing; }
      throw new UploadError('A Drive file with this recording\'s reserved ID already exists but does not match the local file. Not uploading again automatically.', { retryable: false });
    }
    const init = await initiateSession(api, job, total);
    if (init.conflict) {
      const f = await api.findFile(job.remoteFileId);
      if (matchesLocal(f)) { job.remote = f; job.ackedBytes = total; persist(); return f; }
      throw new UploadError('Drive reports a conflicting file for this recording\'s reserved ID.', { retryable: false });
    }
    job.uploadSessionUri = init.sessionUri; job.ackedBytes = 0; persist();
  }

  const fh = await fspImpl.open(job.sourcePath, 'r');
  try {
    while (job.ackedBytes < total) {
      const start = job.ackedBytes;
      const len = Math.min(chunkSize, total - start);
      const buf = Buffer.allocUnsafe(len);
      let filled = 0;
      while (filled < len) {
        const { bytesRead } = await fh.read(buf, filled, len - filled, start + filled);
        if (bytesRead === 0) throw new UploadError('The local file is shorter than when it was fingerprinted', { retryable: false });
        filled += bytesRead;
      }
      const res = await api.fetchWithAuth(job.uploadSessionUri, {
        method: 'PUT', body: buf,
        headers: { 'Content-Length': String(len), 'Content-Range': `bytes ${start}-${start + len - 1}/${total}` },
      });
      if (res.status === 308) {
        job.ackedBytes = parseRangeEnd(res.headers.get('range'));
        persist(); onProgress(job);
        continue;
      }
      if (res.status === 200 || res.status === 201) {
        let remote = null; try { remote = await res.json(); } catch { /* fall through */ }
        if (!remote?.id) remote = await api.getFile(job.remoteFileId);
        job.remote = remote; job.ackedBytes = total; persist(); onProgress(job);
        return remote;
      }
      if (res.status === 404 || res.status === 410) {
        job.uploadSessionUri = null; persist();
        throw new UploadError('The upload session expired. It will restart from the beginning with the same Drive file ID.', { retryable: true, status: res.status });
      }
      if (isTransientStatus(res.status)) throw new UploadError(`Drive returned ${res.status} during upload; will resume`, { retryable: true, status: res.status });
      throw await api.errorFrom(res, 'Uploading');
    }
    // Everything acknowledged but no final response seen: ask Drive.
    const q = await queryStatus(api, job.uploadSessionUri, total);
    if (q.complete) { const remote = q.file?.id ? q.file : await api.getFile(job.remoteFileId); job.remote = remote; persist(); return remote; }
    if (q.expired) { job.uploadSessionUri = null; persist(); }
    throw new UploadError('Drive has not confirmed the upload yet; will check again', { retryable: true });
  } finally {
    await fh.close();
  }
}

export { DriveError };
