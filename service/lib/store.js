import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Small JSON document store. Every save is atomic: write to a temp file in the
 * same directory, fsync, then rename over the target. Files are owner-only.
 */
export class JsonStore {
  constructor(file, defaults) {
    this.file = file;
    this.defaults = defaults;
    this.data = null;
  }

  load() {
    if (this.data) return this.data;
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      this.data = { ...structuredClone(this.defaults), ...JSON.parse(text) };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Keep the unreadable file for forensics instead of overwriting it.
        try { fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
      }
      this.data = structuredClone(this.defaults);
    }
    return this.data;
  }

  save(data = this.data) {
    this.data = data;
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${path.basename(this.file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* ignore */ }
    return data;
  }

  update(fn) {
    const data = this.load();
    const result = fn(data);
    this.save(data);
    return result;
  }
}
