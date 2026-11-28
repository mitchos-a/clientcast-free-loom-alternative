#!/usr/bin/env node
// Mint a one-time browser link for the running ClientCast service and open it in Chrome.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const dataDir = process.env.CLIENTCAST_DATA_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'ClientCast');
let rt;
try { rt = JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime.json'), 'utf8')); }
catch { console.error('ClientCast service is not running (no runtime.json).'); process.exit(1); }
const origin = rt.url.replace(/\/$/, '');
const res = await fetch(`${origin}/api/bootstrap-link`, { method: 'POST', headers: { Cookie: `cc_session=${rt.token}`, Origin: origin, 'Content-Type': 'application/json' }, body: '{}' });
if (!res.ok) { console.error(`Service refused (${res.status}). Is it still running?`); process.exit(1); }
const { url } = await res.json();
console.log(url);
if (!process.argv.includes('--print')) spawn('open', ['-a', 'Google Chrome', url], { stdio: 'ignore' }).on('exit', (c) => { if (c !== 0) spawn('open', [url], { stdio: 'ignore' }); });
