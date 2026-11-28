import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Isolated data directory for one test. Never touches the real Application Support folder. */
export function tmpDataDir(prefix = 'clientcast-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

export function writeFileBytes(file, size, fill = 7) {
  const buf = Buffer.alloc(size, fill);
  fs.writeFileSync(file, buf);
  return buf;
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, { timeout = 5000, interval = 20, message = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${message}`);
    await wait(interval);
  }
}
