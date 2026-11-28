import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fingerprintFile, checkFingerprint, FingerprintError } from '../../service/lib/recording/fingerprint.js';
import { tmpDataDir } from '../helpers/tmpdata.js';

test('fingerprint captures size, mtime, device, inode and md5', async () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    const file = path.join(dir, 'a.mkv'); const data = crypto.randomBytes(5000); fs.writeFileSync(file, data);
    const fp = await fingerprintFile(file); const st = fs.statSync(file);
    assert.equal(fp.size, 5000); assert.equal(fp.mtimeMs, st.mtimeMs); assert.equal(fp.ino, st.ino); assert.equal(fp.dev, st.dev);
    assert.equal(fp.md5, crypto.createHash('md5').update(data).digest('hex'));
    assert.deepEqual(await checkFingerprint(file, fp, { recomputeMd5: true }), { ok: true, reason: null });
  } finally { cleanup(); }
});

test('rejects symlinks, non-regular files and empty files', async () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    const real = path.join(dir, 'real.mkv'); fs.writeFileSync(real, 'xx');
    const link = path.join(dir, 'link.mkv'); fs.symlinkSync(real, link);
    await assert.rejects(fingerprintFile(link), (e) => e instanceof FingerprintError && e.code === 'symlink');
    await assert.rejects(fingerprintFile(dir), (e) => e.code === 'not_regular');
    const empty = path.join(dir, 'empty.mkv'); fs.writeFileSync(empty, '');
    await assert.rejects(fingerprintFile(empty), (e) => e.code === 'empty');
    assert.equal((await checkFingerprint(link, { size: 2 })).ok, false);
  } finally { cleanup(); }
});

test('checkFingerprint detects every kind of change without mutating the baseline', async () => {
  const { dir, cleanup } = tmpDataDir();
  try {
    const T = new Date('2026-01-01T00:00:00Z');
    const file = path.join(dir, 'a.mkv'); fs.writeFileSync(file, Buffer.alloc(100, 1)); fs.utimesSync(file, T, T);
    const fp = await fingerprintFile(file); const frozen = JSON.stringify(fp);
    fs.appendFileSync(file, 'z');
    assert.match((await checkFingerprint(file, fp)).reason, /size changed/);
    fs.truncateSync(file, 100);
    const t = new Date(fp.mtimeMs + 5000); fs.utimesSync(file, t, t);
    assert.match((await checkFingerprint(file, fp)).reason, /modified after/);
    // Same size, same content, mtime restored: identity matches again.
    fs.utimesSync(file, T, T);
    assert.equal((await checkFingerprint(file, fp, { recomputeMd5: true })).ok, true);
    // Same size and mtime but different bytes: only the checksum catches it.
    fs.writeFileSync(file, Buffer.alloc(100, 2)); fs.utimesSync(file, T, T);
    assert.equal((await checkFingerprint(file, fp)).ok, true, 'cheap check cannot see it');
    assert.match((await checkFingerprint(file, fp, { recomputeMd5: true })).reason, /checksum/);
    // Replaced file (new inode).
    const other = path.join(dir, 'b.mkv'); fs.writeFileSync(other, Buffer.alloc(100, 1)); fs.utimesSync(other, T, T); fs.renameSync(other, file);
    assert.match((await checkFingerprint(file, fp)).reason, /inode/);
    // Swapped for a symlink.
    fs.rmSync(file); fs.writeFileSync(other, Buffer.alloc(100, 1)); fs.symlinkSync(other, file);
    assert.match((await checkFingerprint(file, fp)).reason, /symbolic link/);
    fs.rmSync(file);
    assert.match((await checkFingerprint(file, fp)).reason, /missing/);
    assert.equal(JSON.stringify(fp), frozen, 'baseline never mutated');
  } finally { cleanup(); }
});
