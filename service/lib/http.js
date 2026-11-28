import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { mimeFor } from './mime.js';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const COOKIE = 'cc_session';
const MAX_BODY = 512 * 1024;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function readBody(req, limit = MAX_BODY) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) return Promise.reject(new HttpError(413, 'Request body too large'));
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; req.pause(); reject(new HttpError(413, 'Request body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (err) => { if (!done) { done = true; reject(err); } });
  });
}

function deniedPage() {
  return '<!doctype html><meta charset="utf-8"><title>ClientCast</title><body style="font:16px -apple-system,system-ui;max-width:32rem;margin:4rem auto;color:#1b1f23"><h1 style="font-size:1.3rem">Open ClientCast from the app</h1><p>This local page only accepts connections started from the ClientCast app. Use Settings → “Open in Chrome” inside the app to get a browser link.</p></body>';
}

/**
 * Local-only HTTP server. Binds 127.0.0.1, validates Host and Origin, requires
 * the per-process token (as an HttpOnly cookie) for every /api call, serves a
 * fixed whitelist of static files, and streams state over SSE.
 */
export function createHttpServer({ app, token, webDir, log, host = '127.0.0.1' }) {
  const staticFiles = new Map();
  for (const name of fs.readdirSync(webDir)) {
    const full = path.join(webDir, name);
    if (fs.statSync(full).isFile() && name !== 'index.html') staticFiles.set(`/${name}`, full);
  }
  const indexHtml = fs.readFileSync(path.join(webDir, 'index.html'));
  const sseClients = new Set();
  let origin = null; let expectedHost = null;

  const setCookie = (res) => res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`);
  const hasSession = (req) => safeEqual(parseCookies(req.headers.cookie)[COOKIE], token);

  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (status === 413) headers.Connection = 'close';
    res.writeHead(status, headers);
    res.end(body);
  };
  const sendHtml = (res, status, body, extra = {}) => {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', ...extra,
    });
    res.end(body);
  };

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) { try { res.write(payload); } catch { sseClients.delete(res); } }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${expectedHost}`);
      if ((req.headers.host || '') !== expectedHost) throw new HttpError(400, 'Invalid Host header');

      if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });

      if (url.pathname === '/' || url.pathname === '/index.html') {
        if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
        if (safeEqual(req.headers['x-clientcast-token'], token)) { setCookie(res); return sendHtml(res, 200, indexHtml); }
        if (hasSession(req)) return sendHtml(res, 200, indexHtml);
        return sendHtml(res, 403, deniedPage());
      }

      if (url.pathname.startsWith('/bootstrap/')) {
        if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
        const code = url.pathname.slice('/bootstrap/'.length);
        if (!app.consumeBootstrapCode(code)) return sendHtml(res, 403, deniedPage());
        setCookie(res);
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
        return res.end();
      }

      if (staticFiles.has(url.pathname)) {
        if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
        const file = staticFiles.get(url.pathname);
        res.writeHead(200, { 'Content-Type': mimeFor(file), 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
        return fs.createReadStream(file).pipe(res);
      }

      if (url.pathname.startsWith('/api/')) {
        if (!hasSession(req)) throw new HttpError(401, 'Missing or invalid session');
        if (req.method !== 'GET') {
          if ((req.headers.origin || '') !== origin) throw new HttpError(403, 'Origin not allowed');
          const sfs = req.headers['sec-fetch-site'];
          if (sfs && sfs !== 'same-origin' && sfs !== 'none') throw new HttpError(403, 'Cross-site request blocked');
        }
        if (url.pathname === '/api/events') {
          if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          res.write(`event: state\ndata: ${JSON.stringify(app.state())}\n\n`);
          sseClients.add(res);
          req.on('close', () => sseClients.delete(res));
          return undefined;
        }
        let body = null;
        if (req.method !== 'GET') {
          const ct = String(req.headers['content-type'] || '');
          const raw = await readBody(req);
          if (raw.length) {
            if (!ct.startsWith('application/json')) throw new HttpError(415, 'Expected application/json');
            try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'Invalid JSON body'); }
          } else body = {};
        }
        const match = app.matchRoute(req.method, url.pathname);
        if (!match) throw new HttpError(404, 'Not found');
        const result = await match.handler({ params: match.params, body, query: Object.fromEntries(url.searchParams) });
        return sendJson(res, 200, result ?? { ok: true });
      }

      throw new HttpError(404, 'Not found');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      if (!(err instanceof HttpError)) log?.debug('Request error', { url: req.url, message: err.message });
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return undefined; }
      return sendJson(res, status, { error: err.message || 'Request failed' });
    }
  });

  server.keepAliveTimeout = 65000;
  const heartbeat = setInterval(() => { for (const res of sseClients) { try { res.write(': ping\n\n'); } catch { sseClients.delete(res); } } }, 20000);
  heartbeat.unref();

  return {
    server,
    broadcast,
    get clients() { return sseClients.size; },
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const p = server.address().port;
          expectedHost = `${host}:${p}`; origin = `http://${expectedHost}`;
          resolve({ port: p, url: `${origin}/`, origin });
        });
      });
    },
    close() {
      clearInterval(heartbeat);
      for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
      sseClients.clear();
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
