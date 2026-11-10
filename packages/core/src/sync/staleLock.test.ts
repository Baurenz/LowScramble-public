import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { clearStaleBisyncLocks } from './staleLock.js';

const NOW = Date.parse('2026-11-10T16:00:00Z');

async function workdirWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'stale-lock-'));
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  return dir;
}

// Verbatim shape of the lock that blocked PRIMARY_SHARE ⇄ NAS (values are strings, expiry 2226).
const lock = (pid: string | undefined, expires: string, renewed = '2026-11-06T12:55:30+01:00'): string =>
  JSON.stringify({
    Session: 's',
    ...(pid !== undefined ? { PID: pid } : {}),
    TimeRenewed: renewed,
    TimeExpires: expires,
  });

describe('clearStaleBisyncLocks', () => {
  it('removes a lock whose process is gone, however far its expiry', async () => {
    const dir = await workdirWith({ 'a.lck': lock('81048', '2226-09-19T12:55:30+01:00'), 'a.path1.lst': 'x' });
    const removed = await clearStaleBisyncLocks(dir, { now: () => NOW, isAlive: () => false });
    assert.equal(removed.length, 1);
    // Only the lock goes — the listings are the pair's baseline and must never be touched.
    assert.deepEqual(await readdir(dir), ['a.path1.lst']);
  });

  it('removes a lock past its expiry even if the PID looks alive (a reused PID)', async () => {
    const dir = await workdirWith({ 'a.lck': lock('4242', '2026-11-10T15:00:00Z') });
    const removed = await clearStaleBisyncLocks(dir, { now: () => NOW, isAlive: () => true });
    assert.equal(removed.length, 1);
  });

  it('keeps a lock held by a live process that has not expired — that is a running bisync', async () => {
    const dir = await workdirWith({ 'a.lck': lock('4242', '2026-11-10T16:02:00Z', '2026-11-10T16:00:00Z') });
    const removed = await clearStaleBisyncLocks(dir, { now: () => NOW, isAlive: () => true });
    assert.deepEqual(removed, []);
    assert.deepEqual(await readdir(dir), ['a.lck']);
  });

  it('removes a legacy never-renewed lock whose PID was reused by an unrelated process', async () => {
    // The real incident: PID 81048, expiry 2226, written 4 days ago. Windows recycles PIDs, so
    // "alive" proves nothing — nobody has renewed the lock for more than a day.
    const dir = await workdirWith({ 'a.lck': lock('81048', '2226-09-19T12:55:30+01:00') });
    const removed = await clearStaleBisyncLocks(dir, { now: () => NOW, isAlive: () => true });
    assert.equal(removed.length, 1);
  });

  it('keeps a recently renewed legacy-expiry lock held by a live process', async () => {
    const dir = await workdirWith({ 'a.lck': lock('4242', '2226-09-19T12:55:30+01:00', '2026-11-10T09:00:00Z') });
    assert.deepEqual(await clearStaleBisyncLocks(dir, { now: () => NOW, isAlive: () => true }), []);
  });

  it('removes an expired lock with a dead PID', async () => {
    const dir = await workdirWith({ 'a.lck': lock('4242', '2026-11-10T15:00:00Z', '2026-11-10T14:58:00Z') });
    assert.equal((await clearStaleBisyncLocks(dir, { now: () => NOW, isAlive: () => false })).length, 1);
  });

  it('keeps a fresh lock with no PID and a future expiry — nothing proves it is dead', async () => {
    const dir = await workdirWith({ 'a.lck': lock(undefined, '2026-11-10T16:02:00Z', '2026-11-10T16:00:00Z') });
    assert.deepEqual(await clearStaleBisyncLocks(dir, { now: () => NOW, isAlive: () => false }), []);
  });

  it('leaves unreadable or non-lock files alone and never throws', async () => {
    const dir = await workdirWith({ 'broken.lck': '{not json', 'notes.txt': 'hi' });
    assert.deepEqual(await clearStaleBisyncLocks(dir, { now: () => NOW, isAlive: () => false }), []);
    assert.deepEqual(await clearStaleBisyncLocks(join(dir, 'does-not-exist')), []);
  });
});
