import fs from 'node:fs/promises';
import { sleep as defaultSleep } from '../serial.js';

export class StabilizeError extends Error {
  constructor(message, { code, retryable }) { super(message); this.name = 'StabilizeError'; this.code = code; this.retryable = retryable; }
}

/**
 * Wait until a file's size and modification time have stayed unchanged for
 * `stableMs`. Polls every `pollMs`, gives up after `timeoutMs`.
 * Rejects symlinks and non-regular files. Resolves with the final lstat.
 */
export async function waitForStableFile(filePath, {
  pollMs = 250, stableMs = 2000, timeoutMs = 30000, now = Date.now, sleep = defaultSleep, fsImpl = fs,
} = {}) {
  const started = now();
  let last = null; let stableSince = null; let missingSince = null;
  for (;;) {
    let st;
    try {
      st = await fsImpl.lstat(filePath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw new StabilizeError(`Cannot read ${filePath}: ${err.message}`, { code: 'stat_failed', retryable: true });
      missingSince ??= now();
      if (now() - missingSince > Math.min(timeoutMs, 5000)) {
        throw new StabilizeError('The recording file does not exist at the path OBS reported', { code: 'missing', retryable: true });
      }
      await sleep(pollMs);
      continue;
    }
    if (st.isSymbolicLink()) throw new StabilizeError('Refusing to use a symbolic link as a recording', { code: 'symlink', retryable: false });
    if (!st.isFile()) throw new StabilizeError('The recording path is not a regular file', { code: 'not_regular', retryable: false });
    const sig = `${st.size}:${st.mtimeMs}`;
    if (last === sig) {
      if (now() - stableSince >= stableMs) {
        if (st.size === 0) throw new StabilizeError('The recording file is empty', { code: 'empty', retryable: true });
        return st;
      }
    } else {
      last = sig; stableSince = now();
    }
    if (now() - started > timeoutMs) {
      throw new StabilizeError('OBS is still writing this file. It will be retried; nothing was uploaded or deleted.', { code: 'still_writing', retryable: true });
    }
    await sleep(pollMs);
  }
}
