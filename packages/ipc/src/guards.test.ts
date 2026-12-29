import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newestRestorePointAt, parseBuildStamp, shortCommit } from './guards.js';
import type { MachineBackupStatus } from './index.js';

const REAL = { commit: '4454c3f75a1f2beedfaaf9576f865610eaae045f', builtAt: '2026-08-21T00:57:44.125Z' };

test('parseBuildStamp accepts a stamp the generator wrote', () => {
  assert.deepEqual(parseBuildStamp(REAL), REAL);
  assert.deepEqual(parseBuildStamp({ ...REAL, dirty: true }), { ...REAL, dirty: true });
});

test('a clean build carries no `dirty` key at all — never `dirty: false`', () => {
  // `exactOptionalPropertyTypes` aside, this keeps one shape on the wire: absent means clean, and
  // a client only ever has to test for `true`.
  assert.deepEqual(parseBuildStamp({ ...REAL, dirty: false }), REAL);
  assert.equal(Object.hasOwn(parseBuildStamp(REAL) ?? {}, 'dirty'), false);
});

test('anything that is not a complete, well-formed stamp is "unstamped", never a throw', () => {
  // Every one of these is a real state: no file, a zero-byte file from an interrupted write, an
  // older shape, a hand-edited one. The daemon reads this at import time, so a throw here would
  // stop it booting over a cosmetic label.
  for (const bad of [
    undefined,
    null,
    'unknown',
    42,
    [],
    {},
    { commit: REAL.commit },
    { builtAt: REAL.builtAt },
    { commit: '', builtAt: REAL.builtAt },
    { commit: REAL.commit, builtAt: '' },
    { commit: REAL.commit, builtAt: 'yesterday afternoon' },
    { commit: 12345, builtAt: REAL.builtAt },
  ]) {
    assert.equal(parseBuildStamp(bad), undefined, `expected no stamp for ${JSON.stringify(bad)}`);
  }
});

test('an unparseable builtAt is dropped rather than rendered as "Invalid Date"', () => {
  assert.equal(parseBuildStamp({ commit: REAL.commit, builtAt: 'not-a-date' }), undefined);
});

test('shortCommit abbreviates a sha but passes `unknown` through whole', () => {
  assert.equal(shortCommit({ ...REAL }), '4454c3f');
  // Abbreviating this would produce `unknow`, which reads as a sha. It must not.
  assert.equal(shortCommit({ commit: 'unknown', builtAt: REAL.builtAt }), 'unknown');
  assert.equal(shortCommit(undefined), undefined);
});

test('shortCommit does not fold `dirty` into the sha — a suffix would end up in `git show`', () => {
  assert.equal(shortCommit({ ...REAL, dirty: true }), '4454c3f');
});

// ── newestRestorePointAt ─────────────────────────────────────────────────────

/** A machine as the daemon reports it, with only the fields this helper reads. */
function machine(over: Record<string, unknown>): MachineBackupStatus {
  return { protection: 'protected', ...over } as unknown as MachineBackupStatus;
}

test('newestRestorePointAt: the NAS shape seen live 2026-10-01 — no list, a finished run — dates from the run', () => {
  // `latestRestorePoint` ABSENT (nobody had opened the machine since the daemon started),
  // `firstSnapshotAt` fifteen days old, and a run that had finished that morning. The old fallback
  // answered the first-ever snapshot's date and the switcher went red with "Backup has stopped".
  const nas = machine({
    firstSnapshotAt: '2026-09-16T15:43:52.355Z',
    lastRun: {
      ok: true,
      phase: 'done',
      startedAt: '2026-09-30T15:19:14.561Z',
      finishedAt: '2026-09-30T19:26:25.864Z',
      snapshotId: '87dce01a',
    },
  });
  assert.equal(newestRestorePointAt(nas), '2026-09-30T15:19:14.561Z');
});

test('newestRestorePointAt: an INCOMPLETE run still made a snapshot, so it counts', () => {
  const m = machine({
    lastRun: { ok: true, incomplete: true, startedAt: '2026-09-30T10:57:27.220Z', snapshotId: 'c3c12d15' },
  });
  assert.equal(newestRestorePointAt(m), '2026-09-30T10:57:27.220Z');
});

test('newestRestorePointAt: a run that made no snapshot (stopped, failed, braked) is not a restore point', () => {
  const m = machine({
    firstSnapshotAt: '2026-09-16T15:43:52.355Z',
    lastRun: { ok: false, startedAt: '2026-09-30T15:19:14.561Z' },
  });
  // Unknown — NOT firstSnapshotAt. A caller must say "Recoverable since", not "newest".
  assert.equal(newestRestorePointAt(m), undefined);
});

test('newestRestorePointAt: a FAILED run that left a damaged snapshot behind is not the newest good one', () => {
  const m = machine({
    latestRestorePoint: { at: '2026-12-26T19:25:00.000Z' },
    lastRun: { ok: false, incomplete: true, startedAt: '2026-12-27T19:25:00.000Z', snapshotId: 'x' },
  });
  assert.equal(newestRestorePointAt(m), '2026-12-26T19:25:00.000Z');
});

test('newestRestorePointAt: the later of the cached list and the last run wins', () => {
  const listed = { at: '2026-09-29T10:00:00.000Z' };
  const staleList = machine({
    latestRestorePoint: listed,
    lastRun: { ok: true, startedAt: '2026-09-30T10:00:00.000Z', snapshotId: 'x' },
  });
  assert.equal(newestRestorePointAt(staleList), '2026-09-30T10:00:00.000Z');

  const freshList = machine({
    latestRestorePoint: { at: '2026-09-30T20:00:00.000Z' },
    lastRun: { ok: true, startedAt: '2026-09-30T10:00:00.000Z', snapshotId: 'x' },
  });
  assert.equal(newestRestorePointAt(freshList), '2026-09-30T20:00:00.000Z');
});

test('newestRestorePointAt: nothing known is undefined, and a garbage timestamp never wins', () => {
  assert.equal(newestRestorePointAt(undefined), undefined);
  assert.equal(newestRestorePointAt(machine({ firstSnapshotAt: '2026-09-16T15:43:52.355Z' })), undefined);
  const m = machine({
    latestRestorePoint: { at: '2026-09-30T20:00:00.000Z' },
    lastRun: { ok: true, startedAt: 'not-a-date', snapshotId: 'x' },
  });
  assert.equal(newestRestorePointAt(m), '2026-09-30T20:00:00.000Z');
});
