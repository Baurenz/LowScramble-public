import assert from 'node:assert/strict';
import { test } from 'node:test';
import { overallStored } from './guards.js';

/**
 * The derivation behind the "% cloned" bar.
 *
 * Worth real coverage because the arithmetic looks obviously right and is not: the
 * comparing-phase case below shipped as a defect and was caught by watching a live run, not by
 * reading the code.
 */

const TOTAL = 100_000;

void test('mid-run: stored is what the run skipped, plus what it has sent', () => {
  // 100k folder; the run has 30k to send (so 70k was already there) and has sent 10k.
  const o = overallStored({
    phase: 'transferring',
    sourceTotalBytes: TOTAL,
    totalBytes: 30_000,
    transferredBytes: 10_000,
  });
  assert.equal(o?.storedBytes, 80_000);
  assert.equal(o?.percent, 80);
  assert.equal(o?.approximate, false);
});

void test('a run that has sent everything reads 100 %', () => {
  const o = overallStored({
    phase: 'transferring',
    sourceTotalBytes: TOTAL,
    totalBytes: 30_000,
    transferredBytes: 30_000,
  });
  assert.equal(o?.percent, 100);
});

void test('a fresh folder with nothing on the far end reads 0 %', () => {
  const o = overallStored({
    phase: 'transferring',
    sourceTotalBytes: TOTAL,
    totalBytes: TOTAL,
    transferredBytes: 0,
  });
  assert.equal(o?.percent, 0);
});

void test('REGRESSION: the comparing phase must NOT read 100 %', () => {
  // rclone reports no `totalBytes` while still comparing the two sides. Treating that as "nothing
  // left to send" made a run that had not yet discovered 130 GB of work announce the folder fully
  // cloned, then drop to 11 % moments later. Found on a live run.
  const o = overallStored({ phase: 'checking', sourceTotalBytes: TOTAL, transferredBytes: 0 });
  assert.equal(o, undefined, 'withhold the reading until rclone knows how much work there is');
});

void test('a SETTLED run with no work left does read 100 %', () => {
  // Same absent `totalBytes`, opposite meaning: the run is over, so zero-remaining is the truth and
  // withholding would hide a finished clone.
  for (const phase of ['done', 'idle']) {
    const o = overallStored({ phase, sourceTotalBytes: TOTAL, transferredBytes: 0 });
    assert.equal(o?.percent, 100, phase);
  }
});

void test('no source measurement means NO reading — never zero', () => {
  // Zero would render "0 % cloned" for a folder that might be entirely backed up.
  assert.equal(
    overallStored({ phase: 'transferring', totalBytes: 10, transferredBytes: 1 }),
    undefined,
  );
  assert.equal(overallStored({ phase: 'transferring', sourceTotalBytes: 0 }), undefined);
  assert.equal(overallStored({ phase: 'transferring', sourceTotalBytes: -5 }), undefined);
});

void test('an incomplete source walk is flagged approximate rather than hidden', () => {
  const o = overallStored({
    phase: 'transferring',
    sourceTotalBytes: TOTAL,
    sourceTotalComplete: false,
    totalBytes: 50_000,
    transferredBytes: 0,
  });
  assert.equal(o?.approximate, true);
  assert.equal(o?.percent, 50);
});

void test('a folder that grew mid-run clamps to 100 %, never above', () => {
  const o = overallStored({
    phase: 'transferring',
    sourceTotalBytes: TOTAL,
    totalBytes: 10_000,
    transferredBytes: 50_000, // more sent than the sampled total accounted for
  });
  assert.equal(o?.percent, 100);
  assert.equal(o?.storedBytes, TOTAL);
});

void test('never reports a negative share', () => {
  const o = overallStored({
    phase: 'transferring',
    sourceTotalBytes: TOTAL,
    totalBytes: TOTAL * 3, // remaining exceeds the measured source (a stale measurement)
    transferredBytes: 0,
  });
  assert.equal(o?.percent, 0);
  assert.equal(o?.storedBytes, 0);
});
