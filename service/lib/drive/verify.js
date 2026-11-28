import { FILE_FIELDS } from './api.js';
import { sleep as defaultSleep } from '../serial.js';

/**
 * Compare remote metadata with the local fingerprint and expected folder.
 * Returns { ok, remote, reason, retryable }. Never mutates the job.
 */
export async function verifyRemote(job, { api, attempts = 5, delayMs = 2000, sleep = defaultSleep }) {
  const fp = job.fingerprint;
  const expectedParent = job.clientSnapshot?.folderId;
  if (!fp) return { ok: false, retryable: false, reason: 'No local fingerprint to compare against' };
  if (!job.remoteFileId) return { ok: false, retryable: false, reason: 'No remote file ID' };
  for (let i = 0; ; i += 1) {
    const f = await api.findFile(job.remoteFileId, FILE_FIELDS);
    if (!f) return { ok: false, retryable: false, reason: 'The remote file no longer exists in Drive', remote: null };
    const problems = [];
    if (f.trashed) problems.push('the remote file is in the trash');
    if (!Array.isArray(f.parents) || !f.parents.includes(expectedParent)) problems.push('the remote file is not in the expected client folder');
    if (Number(f.size) !== fp.size) problems.push(`remote size ${f.size} differs from local ${fp.size}`);
    if (problems.length) return { ok: false, retryable: false, reason: problems.join('; '), remote: f };
    if (!f.md5Checksum) {
      if (i < attempts - 1) { await sleep(delayMs); continue; }
      return { ok: false, retryable: true, reason: 'Drive has not reported a checksum for the file yet', remote: f };
    }
    if (f.md5Checksum !== fp.md5) return { ok: false, retryable: false, reason: 'remote checksum differs from the local file', remote: f };
    return { ok: true, remote: f, reason: null, retryable: false };
  }
}
