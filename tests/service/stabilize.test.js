import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { waitForStableFile, StabilizeError } from '../../service/lib/recording/stabilize.js';
import { tmpDataDir, wait } from '../helpers/tmpdata.js';

const FAST = { pollMs: 10, stableMs: 120, timeoutMs: 1500 };

test('resolves only after size and mtime stay unchanged for stableMs', async () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    const file = path.join(dir, 'rec.mkv');
    fs.writeFileSync(file, Buffer.alloc(10, 1));
    const t0 = Date.now();
    let lastWrite = t0;
    const writer = setInterval(() => { fs.appendFileSync(file, Buffer.alloc(10, 2)); lastWrite = Date.now(); }, 40);
    setTimeout(() => clearInterval(writer), 200);
    const st = await waitForStableFile(file, FAST);
    clearInterval(writer);
    assert.ok(st.size >= 50, 'saw the appended bytes');
    assert.ok(Date.now() - lastWrite >= FAST.stableMs - 15, 'waited the stable window after the last write');
    assert.equal(fs.statSync(file).size, st.size);
  } finally { cleanup(); }
});

test('a file that keeps changing times out with a retryable error and is left in place', async () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    const file = path.join(dir, 'rec.mkv');
    fs.writeFileSync(file, Buffer.alloc(10, 1));
    const writer = setInterval(() => fs.appendFileSync(file, Buffer.alloc(1, 2)), 30);
    try {
      await assert.rejects(waitForStableFile(file, { ...FAST, timeoutMs: 400 }), (err) => {
        assert.ok(err instanceof StabilizeError); assert.equal(err.code, 'still_writing'); assert.equal(err.retryable, true);
        assert.match(err.message, /still writing/i); return true;
      });
    } finally { clearInterval(writer); }
    assert.ok(fs.existsSync(file), 'file retained');
  } finally { cleanup(); }
});

test('rejects symlinks and empty files; reports a missing file as retryable', async () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    const real = path.join(dir, 'real.mkv'); fs.writeFileSync(real, Buffer.alloc(5, 1));
    const link = path.join(dir, 'link.mkv'); fs.symlinkSync(real, link);
    await assert.rejects(waitForStableFile(link, FAST), (e) => e.code === 'symlink' && e.retryable === false);
    const empty = path.join(dir, 'empty.mkv'); fs.writeFileSync(empty, '');
    await assert.rejects(waitForStableFile(empty, FAST), (e) => e.code === 'empty');
    await assert.rejects(waitForStableFile(path.join(dir, 'nope.mkv'), { ...FAST, timeoutMs: 300 }), (e) => e.code === 'missing' && e.retryable === true);
    await wait(5);
  } finally { cleanup(); }
});
