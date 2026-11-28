import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';

export class FingerprintError extends Error {
  constructor(message, code) { super(message); this.name = 'FingerprintError'; this.code = code; }
}

export function md5File(filePath, fsImpl = fs) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fsImpl.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function statRegular(filePath, fsp_ = fsp) {
  const st = await fsp_.lstat(filePath);
  if (st.isSymbolicLink()) throw new FingerprintError('Refusing to fingerprint a symbolic link', 'symlink');
  if (!st.isFile()) throw new FingerprintError('Not a regular file', 'not_regular');
  if (st.size === 0) throw new FingerprintError('File is empty', 'empty');
  return st;
}

/** Capture the immutable identity of a finished recording. */
export async function fingerprintFile(filePath, { fsImpl = fs, fspImpl = fsp } = {}) {
  const before = await statRegular(filePath, fspImpl);
  const md5 = await md5File(filePath, fsImpl);
  const after = await statRegular(filePath, fspImpl);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
    throw new FingerprintError('File changed while it was being fingerprinted', 'changed');
  }
  return { size: after.size, mtimeMs: after.mtimeMs, dev: after.dev, ino: after.ino, md5, capturedAt: new Date().toISOString() };
}

/**
 * Compare the file on disk with a stored fingerprint. Never mutates the
 * fingerprint. Returns { ok, reason }.
 */
export async function checkFingerprint(filePath, fp, { recomputeMd5 = false, fsImpl = fs, fspImpl = fsp } = {}) {
  if (!fp) return { ok: false, reason: 'No fingerprint recorded' };
  let st;
  try { st = await fspImpl.lstat(filePath); } catch (err) {
    return { ok: false, reason: err.code === 'ENOENT' ? 'Local file is missing' : `Cannot read local file: ${err.message}` };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'Local path is now a symbolic link' };
  if (!st.isFile()) return { ok: false, reason: 'Local path is not a regular file' };
  if (st.size !== fp.size) return { ok: false, reason: `Local size changed (${st.size} vs ${fp.size} bytes at fingerprint)` };
  if (st.mtimeMs !== fp.mtimeMs) return { ok: false, reason: 'Local file was modified after it was fingerprinted' };
  if (st.dev !== fp.dev || st.ino !== fp.ino) return { ok: false, reason: 'Local file was replaced (different inode)' };
  if (recomputeMd5) {
    const md5 = await md5File(filePath, fsImpl);
    if (md5 !== fp.md5) return { ok: false, reason: 'Local checksum no longer matches the fingerprint' };
  }
  return { ok: true, reason: null };
}
