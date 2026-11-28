#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureDataDir } from './lib/paths.js';
import { Logger } from './lib/log.js';
import { createApp } from './lib/app.js';
import { createHttpServer } from './lib/http.js';
import { openExternal } from './lib/open.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = ensureDataDir();
const runtimeFile = path.join(dataDir, 'runtime.json');
const dev = !!process.env.CLIENTCAST_DEV;
const log = new Logger({ file: path.join(dataDir, 'logs', 'service.log'), mirror: dev || !!process.env.CLIENTCAST_DEBUG });
const say = (line) => process.stdout.write(`${line}\n`);

// Refuse to run two services against one data directory.
try {
  const rt = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  if (rt.pid && rt.pid !== process.pid) {
    let alive = false;
    try { process.kill(rt.pid, 0); alive = true; } catch { alive = false; }
    if (alive) {
      let cmd = '';
      try { cmd = execFileSync('ps', ['-o', 'command=', '-p', String(rt.pid)], { encoding: 'utf8' }); } catch { /* ignore */ }
      if (/server\.js|clientcast/i.test(cmd)) {
        say(`CC_DUPLICATE url=${rt.url} pid=${rt.pid}`);
        log.warn('Another ClientCast service is already running', { pid: rt.pid });
        process.exit(3);
      }
    }
  }
} catch { /* no runtime file */ }

const token = process.env.CLIENTCAST_TOKEN || crypto.randomBytes(32).toString('hex');
const app = createApp({ dataDir, log, openUrl: openExternal });
const httpServer = createHttpServer({ app, token, webDir: path.join(here, 'web'), log });

const { url, origin } = await httpServer.listen(Number(process.env.CLIENTCAST_PORT || 0));
app.origin = origin;
app.events.on('state', (s) => httpServer.broadcast('state', s));
app.events.on('progress', (p) => httpServer.broadcast('progress', p));
app.events.on('activate', () => say('CC_EVENT activate'));

const writeRuntime = () => {
  const tmp = `${runtimeFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ url, pid: process.pid, token, startedAt: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(tmp, runtimeFile);
};
writeRuntime();
app.start();
log.info('Service started', { url, pid: process.pid, dataDir });
say(`CC_READY url=${url} pid=${process.pid}`);
if (dev) say(`CC_BROWSER ${origin}/bootstrap/${app.createBootstrapCode()}`);

let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) return; shuttingDown = true;
  log.info('Service stopping', { reason });
  const force = setTimeout(() => process.exit(0), 3000); force.unref();
  try { await app.stop(); } catch { /* ignore */ }
  try { await httpServer.close(); } catch { /* ignore */ }
  try { const rt = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); if (rt.pid === process.pid) fs.rmSync(runtimeFile, { force: true }); } catch { /* ignore */ }
  process.exit(0);
}

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => shutdown(sig));
process.on('uncaughtException', (err) => { log.error('Uncaught exception', { message: err.message, stack: err.stack }); });
process.on('unhandledRejection', (err) => { log.error('Unhandled rejection', { message: err?.message || String(err) }); });

// The parent app keeps our stdin open; when it dies, stdin closes and we exit.
// Only armed when launched by the shell (parent pid given) or explicitly requested,
// so running the service by hand or from a test runner does not exit at once.
const parentPid = Number(process.env.CLIENTCAST_PARENT_PID);
if ((parentPid || process.env.CLIENTCAST_WATCH_STDIN === '1') && !process.stdin.isTTY) {
  process.stdin.on('end', () => shutdown('parent closed stdin'));
  process.stdin.on('close', () => shutdown('parent closed stdin'));
  process.stdin.on('error', () => shutdown('stdin error'));
  process.stdin.resume();
}
if (parentPid) {
  const watchdog = setInterval(() => { try { process.kill(parentPid, 0); } catch { shutdown('parent process gone'); } }, 2000);
  watchdog.unref();
}
