/**
 * `UploadLedger` tests.
 *
 * The clock is injected, so a week of traffic runs in a millisecond and every boundary case is
 * exercised at an exact instant rather than "near enough". The cases that matter most are the ones
 * where the honest answer is a range: the inclusive window edge, and the difference between "wait"
 * and "this can never fit in one day" — getting the latter wrong would have the GUI promise a
 * 113 GB folder a retry at 04:00 that could not possibly succeed.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_DAILY_UPLOAD_CAP_BYTES,
  DEFAULT_QUOTA_CEILING_FRACTION,
  UploadLedger,
} from './UploadLedger.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GB = 1_000_000_000;

/** A fixed, hour-aligned instant so bucket arithmetic in the assertions is readable. */
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % HOUR);

function ledgerAt(clock: { now: number }, path?: string): UploadLedger {
  return new UploadLedger({
    now: () => clock.now,
    ...(path !== undefined ? { path } : { path: join(tmpdir(), 'never-written.json') }),
  });
}

async function tempPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lowscramble-ledger-'));
  return join(dir, 'upload-ledger.json');
}

describe('UploadLedger accounting', () => {
  it('sums only what is inside the rolling window', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);

    l.record(10 * GB);
    clock.now = T0 + 12 * HOUR;
    l.record(5 * GB);

    assert.equal(l.usedLast24h(), 15 * GB);

    // 25 h after the first record, it is unambiguously out of the window; the second is not.
    clock.now = T0 + 25 * HOUR;
    assert.equal(l.usedLast24h(), 5 * GB);
  });

  it('counts the bucket containing the window edge in full, never pro-rated', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    l.record(10 * GB);

    // Exactly 24 h later the first bucket still straddles the edge, so it is still counted —
    // the deliberate conservative direction. It drops out an hour later.
    clock.now = T0 + DAY;
    assert.equal(l.usedLast24h(), 10 * GB, 'edge bucket must still count at exactly 24 h');
    clock.now = T0 + DAY + HOUR;
    assert.equal(l.usedLast24h(), 0);
  });

  it('ignores non-finite, negative and zero byte counts', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    l.record(5 * GB);
    l.record(Number.NaN);
    l.record(Number.POSITIVE_INFINITY);
    l.record(-100 * GB);
    l.record(0);
    // A malformed stats sample must never *reduce* the ledger — that would invent headroom.
    assert.equal(l.usedLast24h(), 5 * GB);
  });
});

describe('UploadLedger budget and headroom', () => {
  it('applies the ceiling fraction to the cap, not to the remainder', () => {
    const clock = { now: T0 };
    const b = ledgerAt(clock).budget(DEFAULT_QUOTA_CEILING_FRACTION);
    assert.equal(b.capBytes, DEFAULT_DAILY_UPLOAD_CAP_BYTES);
    assert.equal(b.budgetBytes, 56_000_000_000); // 80 % of 70 GB
    assert.equal(b.usedBytes, 0);
    assert.equal(b.remainingBytes, 56_000_000_000);
  });

  it('says "available" while the plan fits under the ceiling', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    l.record(20 * GB);
    const h = l.headroom(30 * GB, 0.8);
    assert.equal(h.kind, 'available');
  });

  it('refuses at the ceiling, not at the real cap', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    l.record(50 * GB);
    // 50 + 10 = 60 GB: under the 70 GB cap, over the 56 GB ceiling. The ceiling is the rule.
    const h = l.headroom(10 * GB, 0.8);
    assert.notEqual(h.kind, 'available');
  });

  it('returns a wait time that matches when the blocking bytes actually age out', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    l.record(50 * GB);

    const h = l.headroom(10 * GB, 0.8);
    assert.equal(h.kind, 'wait');
    assert(h.kind === 'wait');

    // The 50 GB bucket covers [T0, T0+1h), so it leaves a 24 h window at T0 + 1h + 24h.
    assert.equal(h.until, T0 + HOUR + DAY);

    // And the promise holds: at that instant the plan really does fit.
    assert.equal(l.headroom(10 * GB, 0.8, h.until).kind, 'available');
  });

  it('distinguishes "wait" from "cannot fit in one day" — the 113 GB case', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);

    // The user's real job on 2026-07-27: 113.1 GB against a 56 GB planning budget.
    const h = l.headroom(113_093_096_907, 0.8);
    assert.equal(h.kind, 'exceeds-daily-budget');
    assert(h.kind === 'exceeds-daily-budget');
    assert.equal(h.daysNeeded, 3); // ceil(113.1 / 56)

    // Crucially: no amount of waiting changes this, so it must never come back as `wait`.
    clock.now = T0 + 10 * DAY;
    assert.equal(l.headroom(113_093_096_907, 0.8).kind, 'exceeds-daily-budget');
  });

  it('nextResetAt uses the real cap window, and never answers "now"', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    // An empty ledger means "this daemon has no idea what was spent" — a fresh install, or another
    // device did the uploading. Answering `now` would make the scheduler's quota pause zero-length,
    // and because the quota path deliberately spends neither the back-off nor the give-up budget,
    // the pair would retry into the same 403 every tick for up to a day. An hour is the floor.
    assert.equal(l.nextResetAt(), T0 + HOUR, 'an unknown window still has to wait');

    l.record(70 * GB);
    assert.equal(l.nextResetAt(), T0 + HOUR + DAY);
  });
});

describe('UploadLedger persistence', () => {
  it('round-trips through the file and survives a restart', async () => {
    const path = await tempPath();
    const clock = { now: T0 };

    const first = ledgerAt(clock, path);
    first.record(12 * GB);
    await first.flush();

    const second = ledgerAt(clock, path);
    await second.load();
    assert.equal(second.usedLast24h(), 12 * GB);
  });

  it('treats a corrupt ledger as empty and reports the repair', async () => {
    const path = await tempPath();
    await writeFile(path, '{ this is not json', 'utf8');

    const repairs: string[] = [];
    const l = new UploadLedger({ path, now: () => T0, onRepair: (m) => repairs.push(m) });
    await l.load();

    assert.equal(l.usedLast24h(), 0);
    assert.equal(repairs.length, 1);
    assert.match(repairs[0] ?? '', /not valid JSON/);
  });

  it('skips individually malformed buckets rather than discarding the file', async () => {
    const path = await tempPath();
    const hour = Math.floor(T0 / HOUR);
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        buckets: [
          { hour, bytes: 3 * GB },
          { hour: hour - 1, bytes: 'lots' },
          { hour: -5, bytes: 1 * GB },
          { hour: hour - 2, bytes: 2 * GB },
        ],
      }),
      'utf8',
    );

    const l = new UploadLedger({ path, now: () => T0 });
    await l.load();
    assert.equal(l.usedLast24h(), 5 * GB, 'one bad bucket must not cost the good ones');
  });

  it('prunes buckets that can never be in range again', async () => {
    const path = await tempPath();
    const clock = { now: T0 };
    const l = ledgerAt(clock, path);

    l.record(9 * GB);
    clock.now = T0 + 5 * DAY;
    l.record(1 * GB);
    await l.flush();

    const doc = JSON.parse(await readFile(path, 'utf8')) as { buckets: unknown[] };
    assert.equal(doc.buckets.length, 1, 'the ledger must not grow without bound');
  });

  it('does not write when nothing changed', async () => {
    const path = await tempPath();
    const l = new UploadLedger({ path, now: () => T0 });
    await l.flush();
    await assert.rejects(readFile(path, 'utf8'), 'a no-op flush must not create a file');
  });
});

describe('staging two folders in one pass', () => {
  /**
   * Regression, found by adversarial review before it shipped.
   *
   * A staged run's `--max-transfer` is baked into argv the moment the launch is decided, while the
   * engine's own `reserve()` only fires later during the pre-flight dry run. So if the *decision*
   * does not claim the bytes, two staged folders decided in the same scheduler tick are each handed
   * the whole remaining allowance as their own cap, and together spend twice it — sailing past both
   * the 80 % planning ceiling and the real 70 GB account cap. This is the identical defect
   * `reservedBytes` was built to prevent on the uncapped path.
   *
   * The daemon's `#todaysSlice(pairId)` therefore reserves as it answers. This test pins the
   * mechanism that makes that work: a claim must be visible to the very next question.
   */
  it('the second folder is sized against what the first one already claimed', () => {
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    const CEILING = 0.8; // 56 GB of the 70 GB cap

    const first = l.budget(CEILING);
    assert.equal(first.remainingBytes, 56 * GB);
    l.reserve('pair-a', first.remainingBytes);

    const second = l.budget(CEILING);
    assert.equal(
      second.remainingBytes,
      0,
      'the whole allowance is spoken for — the second folder must be told to wait, not handed it again',
    );
    assert.equal(second.reservedBytes, 56 * GB);
  });

  it('re-deciding the same folder replaces its claim instead of doubling it', () => {
    // Keyed by pair id precisely so a re-tick, a retry, or `#checkQuota` narrowing the figure to
    // the measured one cannot stack claims and starve every other folder.
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    l.reserve('pair-a', 30 * GB);
    l.reserve('pair-a', 30 * GB);
    assert.equal(l.reservedBytes(), 30 * GB);
    // The pre-flight later replaces the cap-sized claim with what it actually measured.
    l.reserve('pair-a', 4 * GB);
    assert.equal(l.reservedBytes(), 4 * GB);
    l.release('pair-a');
    assert.equal(l.reservedBytes(), 0);
  });

  it('a folder bigger than a whole day still reports days, not a reservation-shrunk figure', () => {
    // `daysNeeded` deliberately ignores reservations: a 123 GB folder needs 3 days regardless of
    // what else happens to be running, and folding in-flight bytes in here would tell the user
    // "4 days" about the same folder just because another one started first.
    const clock = { now: T0 };
    const l = ledgerAt(clock);
    l.reserve('pair-a', 40 * GB);
    const h = l.headroom(123 * GB, 0.8);
    assert.equal(h.kind, 'exceeds-daily-budget');
    assert(h.kind === 'exceeds-daily-budget');
    assert.equal(h.daysNeeded, 3);
  });
});

describe('the account figure feeds the planner, not just the display', () => {
  /**
   * Regression from a real incident, 2026-07-27.
   *
   * The Electron window was closed, which killed the daemon mid-transfer. The staged run had
   * already sent ~14 GB, but the ledger only advances when a job *finishes* — so the buckets still
   * read 1.99 GB. `scramble-cli info` said "Uploaded: 14 GB".
   *
   * Had the daemon restarted then, the next slice would have been sized against 56 - 1.99 = 54 GB
   * of "remaining" allowance when only 42 GB was really left: straight through the 80 % ceiling and
   * on towards the real 70 GB cap. This is the one error direction the ledger's own module docs
   * name as dangerous — under-counting *invents* headroom.
   *
   * An earlier read of this mismatch called it "conservative, never over". That was wrong: it is
   * conservative only while the ledger runs AHEAD of the account. A killed job makes it run behind.
   */
  const CEILING = 0.8; // 56 GB of the 70 GB cap

  it('charges the account total when the ledger lost the bytes of a killed run', () => {
    const clock = { now: T0 };
    let accountUsed: number | undefined = 14 * GB;
    const l = new UploadLedger({
      path: join(tmpdir(), 'never-written.json'),
      now: () => clock.now,
      accountUsedBytes: () => accountUsed,
    });
    l.record(1_986_924_532); // what the buckets actually held after the crash

    const b = l.budget(CEILING);
    assert.equal(b.usedBytes, 14 * GB, 'the larger of the two lower bounds must win');
    assert.equal(b.remainingBytes, 56 * GB - 14 * GB);

    // And the gate must refuse a run that only fits under the stale local figure.
    assert.equal(l.headroom(50 * GB, CEILING).kind, 'wait');

    // With no account figure at all we fall back to the buckets — the pre-existing behaviour.
    accountUsed = undefined;
    assert.equal(l.budget(CEILING).usedBytes, 1_986_924_532);
  });

  it('keeps the LOCAL figure when the ledger runs ahead of a stale account reading', () => {
    // The opposite direction, and it must not be lost: `info` is refreshed periodically, so between
    // refreshes the ledger knows about bytes the server has not reported yet. Taking the account
    // figure by replacement would hand that headroom straight back out.
    const clock = { now: T0 };
    const l = new UploadLedger({
      path: join(tmpdir(), 'never-written-2.json'),
      now: () => clock.now,
      accountUsedBytes: () => 2 * GB, // stale
    });
    l.record(20 * GB);
    assert.equal(l.budget(CEILING).usedBytes, 20 * GB);
  });

  it('ignores a nonsensical account figure rather than trusting it', () => {
    const clock = { now: T0 };
    const mk = (account: number | undefined): UploadLedger =>
      new UploadLedger({
        path: join(tmpdir(), 'never-written-3.json'),
        now: () => clock.now,
        accountUsedBytes: () => account,
      });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      const l = mk(bad);
      l.record(3 * GB);
      assert.equal(l.budget(CEILING).usedBytes, 3 * GB, `expected ${String(bad)} to be ignored`);
    }
  });
});
