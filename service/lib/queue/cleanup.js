import fsp from 'node:fs/promises';
import { verifyRemote } from '../drive/verify.js';
import { checkFingerprint } from '../recording/fingerprint.js';

/**
 * Delete the local copy of a verified upload, but only after re-verifying the
 * remote file and re-checking the local file's identity and checksum.
 * Only ever touches job.sourcePath (never a remuxed sibling).
 */
export async function removeLocalCopy(job, { api, fspImpl = fsp, now = Date.now, log, verify = verifyRemote } = {}) {
  const fail = (reason) => { job.cleanupError = reason; job.cleanupCheckedAt = now(); log?.warn('Local cleanup blocked', { jobId: job.id, reason }); return { ok: false, error: reason }; };
  if (job.localRemoved) return { ok: true, already: true };
  if (job.status !== 'verified' || !job.remoteFileId) return fail('The upload is not verified yet, so the local file was kept');
  let v;
  try { v = await verify(job, { api, attempts: 2, delayMs: 1000 }); }
  catch (err) { return fail(`Could not re-check the Drive file: ${err.message}`); }
  if (!v.ok) return fail(`Drive re-check failed: ${v.reason}`);
  let chk;
  try { chk = await checkFingerprint(job.sourcePath, job.fingerprint, { recomputeMd5: true }); }
  catch (err) { return fail(`Could not re-check the local file: ${err.message}`); }
  if (!chk.ok) return fail(`Local re-check failed: ${chk.reason}`);
  try { await fspImpl.unlink(job.sourcePath); }
  catch (err) { return fail(`Could not delete the local file: ${err.message}`); }
  job.localRemoved = true; job.localRemovedAt = now(); job.cleanupError = null; job.cleanupCheckedAt = now();
  log?.info('Local copy removed after re-verification', { jobId: job.id });
  return { ok: true };
}
