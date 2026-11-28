import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export function dataDir() {
  return process.env.CLIENTCAST_DATA_DIR
    || path.join(os.homedir(), 'Library', 'Application Support', 'ClientCast');
}

/** Create the data directory (owner-only) and return it. */
export function ensureDataDir(dir = dataDir()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true, mode: 0o700 });
  return dir;
}

export function dataFile(name, dir = dataDir()) {
  return path.join(dir, name);
}
