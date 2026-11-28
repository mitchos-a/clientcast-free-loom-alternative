import fs from 'node:fs';
import path from 'node:path';

const SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /((?<![A-Za-z_])"?(?:access_token|refresh_token|client_secret|server_password|password|id_token|code_verifier|token)"?\s*[:=]\s*"?)[^"&\s,}]+/gi,
  /((?<![A-Za-z_])"?code"?=)[^"&\s,}]+/gi,
  /ya29\.[A-Za-z0-9._-]+/g,
  /1\/\/[A-Za-z0-9._-]+/g,
  /GOCSPX-[A-Za-z0-9_-]+/g,
];

export function redact(text) {
  let out = String(text);
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m, prefix) => (prefix ? `${prefix}[redacted]` : '[redacted]'));
  return out;
}

export class Logger {
  constructor({ file, maxBytes = 2 * 1024 * 1024, mirror = false } = {}) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.mirror = mirror;
  }

  line(level, msg, meta) {
    const parts = [new Date().toISOString(), level.toUpperCase(), redact(msg)];
    if (meta !== undefined) {
      let m;
      try { m = JSON.stringify(meta); } catch { m = String(meta); }
      parts.push(redact(m));
    }
    const text = parts.join(' ') + '\n';
    if (this.mirror) process.stderr.write(text);
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        const st = fs.statSync(this.file);
        if (st.size > this.maxBytes) fs.renameSync(this.file, `${this.file}.1`);
      } catch { /* no file yet */ }
      fs.appendFileSync(this.file, text, { mode: 0o600 });
    } catch { /* logging must never crash the service */ }
  }

  info(msg, meta) { this.line('info', msg, meta); }
  warn(msg, meta) { this.line('warn', msg, meta); }
  error(msg, meta) { this.line('error', msg, meta); }
  debug(msg, meta) { if (process.env.CLIENTCAST_DEBUG) this.line('debug', msg, meta); }
}

export const nullLogger = { info() {}, warn() {}, error() {}, debug() {} };
