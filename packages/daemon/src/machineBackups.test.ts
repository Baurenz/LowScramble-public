/**
 * The machine-backup executor's decisions.
 *
 * Every test here is about one of the three things that decide whether a whole-machine backup is
 * safe to run unattended: the quota brake (does it stop before the account's daily allowance is
 * gone), the schedule (does an enabled machine start again on its own, and does it ever give up),
 * and the hold (does a card say why nothing is happening).
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_DAILY_BUDGET_BYTES,
  DEFAULT_RESERVE_BYTES,
  DEFAULT_RETENTION,
  type MachineBackup,
  type MachineBackupRun,
} from '@lowscramble/core';
import type { UploadQuotaStatus } from '@lowscramble/ipc';
import {
  DAILY_INTERVAL_MS,
  MACHINE_BACKOFF_MS,
  MAX_UNREADABLE_QUOTA_TICKS,
  RESUME_AFTER_STOP_MS,
  accountRemainingBytes,
  captureRestic,
  chargeWindowSpend,
  currentWindowSpend,
  decideBrakeTick,
  decideQuotaBrake,
  machineBackoffMs,
  machineHold,
  nextMachineRunAt,
  resolveResticBinary,
  resticPasswordFile,
  seedProgressFor,
  shouldStopForQuota,
  stopCauseFor,
  windowSpentBytes,
  type MachineRunState,
} from './machineBackups.js';

const GB = 1024 ** 3;
const RESET_AT = Date.parse('2026-08-17T04:00:00.000Z');

const MACHINE: MachineBackup = {
  id: 'm1',
  displayName: 'Workstation (Windows)',
  os: 'windows',
  repoPath: 'machine-backups/workstation-windows',
  sourcePaths: ['C:/'],
  excludes: [],
  enabled: true,
  dailyBudgetBytes: DEFAULT_DAILY_BUDGET_BYTES,
  reserveBytes: DEFAULT_RESERVE_BYTES,
  retention: DEFAULT_RETENTION,
  executor: { kind: 'self' },
  createdAt: '2026-08-16T10:00:00.000Z',
  updatedAt: '2026-08-16T10:00:00.000Z',
};

function quota(overrides: Partial<UploadQuotaStatus> = {}): UploadQuotaStatus {
  return {
    capBytes: 70 * GB,
    ceilingFraction: 0.8,
    budgetBytes: 56 * GB,
    usedBytes: 0,
    source: 'account',
    thisDeviceBytes: 0,
    reservedBytes: 0,
    remainingBytes: 56 * GB,
    nextResetAt: RESET_AT,
    ...overrides,
  };
}

function run(overrides: Partial<MachineBackupRun> = {}): MachineBackupRun {
  return {
    id: 'r1',
    machineId: 'm1',
    startedAt: '2026-08-16T20:00:00.000Z',
    finishedAt: '2026-08-16T23:00:00.000Z',
    phase: 'done',
    ok: true,
    errors: 0,
    message: 'Restore point created.',
    ...overrides,
  };
}

// ── the quota brake ──────────────────────────────────────────────────────────

void test('an empty account is spent to 68 GB, leaving the 2 GB reserve', () => {
  const decision = decideQuotaBrake({ quota: quota(), machine: MACHINE });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  // Laurenz's numbers, in bytes: run at full speed until 68 GB is spent or 2 GB is left.
  assert.equal(decision.brake.spendableBytes, 68 * GB);
  assert.equal(decision.brake.stopAtBytes, 2 * GB);
  assert.equal(decision.brake.startedWithBytes, 70 * GB);
});

void test('against the REAL cap the reserve binds, and lands on the 68 GB he asked for', () => {
  // Scramble reports decimal GB (`Remaining: 70 GB` = 70e9) while the machine's budget is 68 GiB
  // (73e9), so at today's cap it is the 2 GiB reserve that stops the run — at 67.85e9 bytes.
  const decision = decideQuotaBrake({ quota: quota({ capBytes: 70e9 }), machine: MACHINE });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  assert.equal(decision.brake.stopAtBytes, DEFAULT_RESERVE_BYTES);
  assert.ok(decision.brake.spendableBytes > 67e9 && decision.brake.spendableBytes < 68e9);
});

void test('a machine given a smaller budget is held to it', () => {
  const decision = decideQuotaBrake({
    quota: quota({ capBytes: 70e9 }),
    machine: { ...MACHINE, dailyBudgetBytes: 20 * GB },
  });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  assert.equal(decision.brake.spendableBytes, 20 * GB);
});

void test('the brake works off the CAP, not the 80 % planning ceiling', () => {
  // The ceiling is what a *scheduled sync* sizes itself against. This feature was set at ~97 % of
  // the cap deliberately, so reading `remainingBytes` here would silently cap the seed at 56 GB.
  const decision = decideQuotaBrake({ quota: quota({ remainingBytes: 1 }), machine: MACHINE });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  assert.equal(decision.brake.spendableBytes, 68 * GB);
});

void test('what other devices already spent comes off the top', () => {
  const decision = decideQuotaBrake({ quota: quota({ usedBytes: 40 * GB }), machine: MACHINE });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  // 30 GB left account-wide, minus the 2 GB reserve.
  assert.equal(decision.brake.spendableBytes, 28 * GB);
  assert.equal(decision.brake.stopAtBytes, 2 * GB);
});

void test('bytes a sync job already reserved are not free either', () => {
  const decision = decideQuotaBrake({
    quota: quota({ usedBytes: 40 * GB, reservedBytes: 10 * GB }),
    machine: MACHINE,
  });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  assert.equal(decision.brake.spendableBytes, 18 * GB);
});

void test('a run is REFUSED when the account figure is unavailable — never run unbraked', () => {
  // Without the server's own number there is no brake at all, and an unbraked run walks into
  // DailyUploadQuotaExceeded, a non-retryable 403 that also takes the vault syncs down.
  const decision = decideQuotaBrake({
    quota: quota({ source: 'device-estimate' }),
    machine: MACHINE,
  });
  assert.equal(decision.kind, 'refuse');
  if (decision.kind !== 'refuse') return;
  assert.equal(decision.hold.kind, 'quota-unreadable');
});

void test('at the reserve the run does not start, and says when it will', () => {
  const decision = decideQuotaBrake({ quota: quota({ usedBytes: 69 * GB }), machine: MACHINE });
  assert.equal(decision.kind, 'refuse');
  if (decision.kind !== 'refuse') return;
  assert.equal(decision.hold.kind, 'waiting-for-quota');
  if (decision.hold.kind !== 'waiting-for-quota') return;
  assert.equal(decision.hold.until, RESET_AT);
  assert.equal(decision.hold.cause, 'reserve-reached');
});

void test('the brake fires when the account reaches the stop line, and not before', () => {
  const brake = { startedWithBytes: 70 * GB, stopAtBytes: 2 * GB, spendableBytes: 68 * GB };
  assert.equal(shouldStopForQuota(quota({ usedBytes: 60 * GB }), brake), false);
  assert.equal(shouldStopForQuota(quota({ usedBytes: 68 * GB }), brake), true);
  assert.equal(shouldStopForQuota(quota({ usedBytes: 69 * GB }), brake), true);
});

void test('one unreadable tick does not throw away a run in progress', () => {
  // The start gate already proved the figure readable; one failed `scramble-cli info` is a hiccup,
  // and stopping on it would cost the rest of the day's allowance for nothing.
  const brake = { startedWithBytes: 70 * GB, stopAtBytes: 2 * GB, spendableBytes: 68 * GB };
  assert.equal(shouldStopForQuota(quota({ source: 'device-estimate', usedBytes: 69 * GB }), brake), false);
});

void test('the two brakes are told apart: the reserve, and this machine\'s own budget', () => {
  // 68 GB spent of a 70 GB cap: the reserve is what stopped it.
  assert.equal(stopCauseFor(quota({ usedBytes: 68 * GB }), MACHINE), 'reserve-reached');
  // A machine with a small budget stops with plenty of account allowance left.
  assert.equal(stopCauseFor(quota({ usedBytes: 10 * GB }), MACHINE), 'budget-spent');
});

void test('accountRemainingBytes never goes negative', () => {
  assert.equal(accountRemainingBytes(quota({ usedBytes: 200 * GB })), 0);
});

// ── the brake tick: the excuse for an unreadable figure is BOUNDED ───────────

const BRAKE = { startedWithBytes: 70 * GB, stopAtBytes: 2 * GB, spendableBytes: 68 * GB };

void test('an unreadable figure buys a few ticks and then stops the run', () => {
  // Regression: an unreadable tick was excused unconditionally, and it is the one condition under
  // which NOTHING else can stop the run — restic reports its bytes only in the final summary. So a
  // `scramble-cli info` that stayed broken (it returned `fetch failed` twice in one night) left the
  // backup uploading blind until Scramble answered with the non-retryable DailyUploadQuotaExceeded.
  // Bounded exactly like `BridgeSupervisor.maxConsecutiveSaturatedProbes`.
  let ticks = 0;
  for (let i = 1; i < MAX_UNREADABLE_QUOTA_TICKS; i += 1) {
    const verdict = decideBrakeTick({
      quota: quota({ source: 'device-estimate', usedBytes: 10 * GB }),
      brake: BRAKE,
      unreadableTicks: ticks,
    });
    assert.equal(verdict.kind, 'continue', `tick ${String(i)} should still be excused`);
    if (verdict.kind !== 'continue') return;
    assert.equal(verdict.unreadableTicks, i);
    ticks = verdict.unreadableTicks;
  }
  const last = decideBrakeTick({
    quota: quota({ source: 'device-estimate', usedBytes: 10 * GB }),
    brake: BRAKE,
    unreadableTicks: ticks,
  });
  assert.equal(last.kind, 'stop');
  if (last.kind !== 'stop') return;
  assert.equal(last.cause, 'quota-unreadable');
});

void test('a figure that never moves is not a readable tick, however fresh it claims to be', () => {
  // The exact shape of a failing refresh: the daemon keeps serving the last numbers it got, so
  // `source` still says `account`. Only a NEW reading — `observedAt` advancing — clears the excuse.
  const stuck = decideBrakeTick({
    quota: quota(),
    brake: BRAKE,
    unreadableTicks: 0,
    observedAt: 1_000,
    lastObservedAt: 1_000,
  });
  assert.deepEqual(stuck, { kind: 'continue', unreadableTicks: 1 });

  const moved = decideBrakeTick({
    quota: quota(),
    brake: BRAKE,
    unreadableTicks: MAX_UNREADABLE_QUOTA_TICKS - 1,
    observedAt: 2_000,
    lastObservedAt: 1_000,
  });
  // One real answer resets the run of excuses — this is a hiccup counter, not a lifetime total.
  assert.deepEqual(moved, { kind: 'continue', unreadableTicks: 0, observedAt: 2_000 });
});

void test('a readable tick past the stop line still stops for the budget, not for the excuse', () => {
  const verdict = decideBrakeTick({
    quota: quota({ usedBytes: 69 * GB }),
    brake: BRAKE,
    unreadableTicks: 0,
    observedAt: 2_000,
    lastObservedAt: 1_000,
  });
  assert.deepEqual(verdict, { kind: 'stop', cause: 'budget-line' });
});

// ── the budget is per WINDOW, not per run ────────────────────────────────────

void test("a second run the same day gets what is LEFT of the machine's budget", () => {
  // Regression: `dailyBudgetBytes` is documented per quota window but was enforced per run, so a
  // night braked at 20 GB and resumed minutes later (a daemon restart drops the in-memory pause,
  // and a manual "Back up now" never had one) started again with the whole 20 GB free.
  const machine = { ...MACHINE, dailyBudgetBytes: 20 * GB };
  const decision = decideQuotaBrake({ quota: quota(), machine, spentThisWindowBytes: 12 * GB });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  assert.equal(decision.brake.spendableBytes, 8 * GB);
});

void test('a machine that has spent its window budget is held until the window reopens', () => {
  const machine = { ...MACHINE, dailyBudgetBytes: 20 * GB };
  const decision = decideQuotaBrake({ quota: quota(), machine, spentThisWindowBytes: 20 * GB });
  assert.equal(decision.kind, 'refuse');
  if (decision.kind !== 'refuse') return;
  assert.equal(decision.hold.kind, 'waiting-for-quota');
  if (decision.hold.kind !== 'waiting-for-quota') return;
  // Its own budget ran out, not the account's reserve — 50 GB of allowance is still free.
  assert.equal(decision.hold.cause, 'budget-spent');
  assert.equal(decision.hold.until, RESET_AT);
});

void test('the window counter carries across runs and is dropped when the window rolls', () => {
  const now = RESET_AT - 3 * 60 * 60 * 1_000;
  const first = chargeWindowSpend(undefined, { bytes: 12 * GB, resetAt: RESET_AT, now });
  assert.deepEqual(first, { resetAt: RESET_AT, bytes: 12 * GB });

  // A minute later, a second run in the same window: the reset time drifts by seconds because it is
  // derived from the server's "Reset in HH:MM" against our clock, and that must not look like a new
  // window.
  const second = chargeWindowSpend(first, { bytes: 3 * GB, resetAt: RESET_AT + 40_000, now: now + 60_000 });
  assert.equal(second.bytes, 15 * GB);
  assert.equal(windowSpentBytes(second, { resetAt: RESET_AT + 40_000, now: now + 60_000 }), 15 * GB);

  // The next window is a clean slate — the budget is per window, so it must be.
  const nextWindow = RESET_AT + DAILY_INTERVAL_MS;
  assert.equal(windowSpentBytes(second, { resetAt: nextWindow, now: RESET_AT + 60_000 }), 0);
  const afterReset = chargeWindowSpend(second, { bytes: GB, resetAt: nextWindow, now: RESET_AT + 60_000 });
  assert.deepEqual(afterReset, { resetAt: nextWindow, bytes: GB });
});

void test('the window counter survives a daemon restart — the persisted one is read when state is empty', () => {
  // Regression: the counter lived only in `MachineRunState`, so a restart handed the machine a
  // second full budget in the same window. A restart is exactly what a braked seed lives through:
  // the run stopped at the budget is resumed by whichever daemon comes up next.
  const stored = { resetAt: RESET_AT, bytes: 18 * GB };
  const machine = { ...MACHINE, dailyBudgetBytes: 20 * GB, windowSpend: stored };

  // A daemon that has just started: `#machineState` holds nothing for this machine at all.
  assert.deepEqual(currentWindowSpend(undefined, machine), stored);
  const decision = decideQuotaBrake({
    quota: quota(),
    machine,
    spentThisWindowBytes: windowSpentBytes(currentWindowSpend(undefined, machine), {
      resetAt: RESET_AT,
      now: RESET_AT - 60_000,
    }),
  });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  assert.equal(decision.brake.spendableBytes, 2 * GB);
});

void test('a live window counter outranks the persisted one — a charge that never reached disk still counts', () => {
  const machine = { ...MACHINE, windowSpend: { resetAt: RESET_AT, bytes: 5 * GB } };
  const live = { resetAt: RESET_AT, bytes: 9 * GB };
  assert.deepEqual(currentWindowSpend({ windowSpend: live }, machine), live);
  // And with neither, there is simply nothing to carry.
  assert.equal(currentWindowSpend(undefined, { ...MACHINE }), undefined);
});

// ── the schedule ─────────────────────────────────────────────────────────────

const NOW = Date.parse('2026-08-17T09:00:00.000Z');

void test('a machine that has never run is due immediately — nothing can be restored yet', () => {
  assert.equal(nextMachineRunAt({ machine: MACHINE, state: undefined, running: false, now: NOW }), NOW);
});

void test('the pause switch stops the schedule entirely', () => {
  const paused = { ...MACHINE, enabled: false };
  assert.equal(nextMachineRunAt({ machine: paused, state: undefined, running: false, now: NOW }), undefined);
});

void test('a run in flight is not also scheduled', () => {
  assert.equal(nextMachineRunAt({ machine: MACHINE, state: undefined, running: true, now: NOW }), undefined);
});

void test('after a restore point, once a day', () => {
  const machine = { ...MACHINE, firstSnapshotAt: '2026-08-16T23:00:00.000Z', lastRun: run() };
  const due = nextMachineRunAt({ machine, state: undefined, running: false, now: NOW });
  assert.equal(due, Date.parse('2026-08-16T23:00:00.000Z') + DAILY_INTERVAL_MS);
});

void test('a run that committed nothing is retried soon — the seed is the impatient case', () => {
  const machine = {
    ...MACHINE,
    lastRun: run({ ok: false, phase: 'stopped', stopped: 'shutdown', message: 'daemon restarted' }),
  };
  const due = nextMachineRunAt({ machine, state: undefined, running: false, now: NOW });
  assert.equal(due, Date.parse('2026-08-16T23:00:00.000Z') + RESUME_AFTER_STOP_MS);
});

void test('a quota brake or a user Stop sets its own pause, and that wins', () => {
  const until = NOW + 5 * 60 * 60 * 1_000;
  const state: MachineRunState = { failures: 0, pausedUntil: until };
  const machine = { ...MACHINE, lastRun: run({ ok: false, stopped: 'quota-brake', phase: 'stopped' }) };
  assert.equal(nextMachineRunAt({ machine, state, running: false, now: NOW }), until);
});

void test('failures back off, and NEVER give up', () => {
  const machine = { ...MACHINE, lastRun: run({ ok: false, phase: 'error', message: 'bridge down' }) };
  const at = (failures: number): number | undefined =>
    nextMachineRunAt({ machine, state: { failures }, running: false, now: NOW });
  const since = Date.parse('2026-08-16T23:00:00.000Z');
  assert.equal(at(1), since + machineBackoffMs(1));
  assert.equal(at(3), since + machineBackoffMs(3));
  assert.equal(machineBackoffMs(1), MACHINE_BACKOFF_MS.at(0));
  // A folder pair parks itself after eight strikes. A machine must not: a folder that stops
  // syncing is visible in the folder, a machine that stops backing up is visible nowhere.
  assert.equal(at(99), since + machineBackoffMs(MACHINE_BACKOFF_MS.length));
  assert.notEqual(at(99), undefined);
});

// ── the hold ─────────────────────────────────────────────────────────────────

void test('the pause switch outranks everything the daemon inferred', () => {
  const machine = { ...MACHINE, enabled: false, lastRun: run({ ok: false, message: 'boom' }) };
  const hold = machineHold({ machine, state: { failures: 3 }, running: false, quotaResetAt: RESET_AT });
  assert.deepEqual(hold, { kind: 'paused' });
});

void test('a run in flight has no hold, however it got there', () => {
  const machine = { ...MACHINE, lastRun: run({ ok: false, message: 'boom' }) };
  const hold = machineHold({ machine, state: { failures: 1 }, running: true, quotaResetAt: RESET_AT });
  assert.equal(hold, undefined);
});

void test('a quota brake survives the daemon that recorded it', () => {
  // Rebuilt from the persisted run: the in-memory state is gone after a restart, and the card must
  // still say "it continues when the allowance resets" rather than nothing at all.
  const machine = { ...MACHINE, lastRun: run({ ok: false, phase: 'stopped', stopped: 'quota-brake' }) };
  const hold = machineHold({ machine, state: undefined, running: false, quotaResetAt: RESET_AT });
  assert.deepEqual(hold, { kind: 'waiting-for-quota', until: RESET_AT, cause: 'budget-spent' });
});

void test('a failed run is a hold; a deliberate stop is not', () => {
  const failed = { ...MACHINE, lastRun: run({ ok: false, phase: 'error', message: 'restic exploded' }) };
  assert.deepEqual(machineHold({ machine: failed, state: undefined, running: false, quotaResetAt: RESET_AT }), {
    kind: 'error',
    since: '2026-08-16T23:00:00.000Z',
    message: 'restic exploded',
  });

  const stopped = { ...MACHINE, lastRun: run({ ok: false, phase: 'stopped', stopped: 'user' }) };
  assert.equal(
    machineHold({ machine: stopped, state: undefined, running: false, quotaResetAt: RESET_AT }),
    undefined,
  );
});

void test('a healthy machine has no hold at all', () => {
  const machine = { ...MACHINE, firstSnapshotAt: '2026-08-16T23:00:00.000Z', lastRun: run() };
  assert.equal(
    machineHold({ machine, state: { failures: 0 }, running: false, quotaResetAt: RESET_AT }),
    undefined,
  );
});

// ── the seed reading ─────────────────────────────────────────────────────────

void test('seed progress exists only while nothing can be restored', () => {
  const protectedMachine = { ...MACHINE, firstSnapshotAt: '2026-08-17T00:00:00.000Z', seedUploadedBytes: 9 * GB };
  assert.equal(seedProgressFor({ machine: protectedMachine }), undefined);
});

void test('the seed counts uploaded bytes and estimates the days left', () => {
  const machine = { ...MACHINE, seedUploadedBytes: 136 * GB };
  const seed = seedProgressFor({ machine, estimatedTotalBytes: 450 * GB });
  assert.equal(seed?.uploadedBytes, 136 * GB);
  assert.equal(seed?.estimatedTotalBytes, 450 * GB);
  // (450 - 136) / 68, rounded up: five more days at this machine's budget.
  assert.equal(seed?.daysNeeded, 5);
});

void test('with no scan yet the seed still reports what is uploaded, and claims no total', () => {
  const seed = seedProgressFor({ machine: { ...MACHINE, seedUploadedBytes: 3 * GB } });
  assert.deepEqual(seed, { uploadedBytes: 3 * GB });
});

void test('the seed reading MOVES on a run that reports no summary at all', () => {
  // The defect this exists for: `seedUploadedBytes` only grows from restic's final summary, and a
  // quota-braked run never prints one — so the panel read "0 B of ~450 GB" for the whole fortnight
  // while a third of the machine was already in the repository.
  const machine = {
    ...MACHINE,
    lastRun: run({ ok: false, stopped: 'quota-brake' as const, processedBytes: 150 * GB }),
  };
  const seed = seedProgressFor({ machine, estimatedTotalBytes: 450 * GB });
  assert.equal(seed?.uploadedBytes, 0, 'still nothing exactly measured — that is honest');
  assert.equal(seed?.capturedBytes, 150 * GB);
  // (450 - 150) / 68, rounded up. It moves, which the uploaded-bytes version never did.
  assert.equal(seed?.daysNeeded, 5);
});

void test('the live walk feeds the seed, and never drags it backwards', () => {
  // Each run re-walks the tree from the start, so `bytes_done` returns to 0 every night. Taking the
  // live frame alone would collapse the bar of a seed that has lost nothing.
  const machine = { ...MACHINE, lastRun: run({ ok: false, stopped: 'quota-brake' as const, processedBytes: 150 * GB }) };
  assert.equal(
    seedProgressFor({ machine, estimatedTotalBytes: 450 * GB, walkedBytes: 4 * GB })?.capturedBytes,
    150 * GB,
  );
  assert.equal(
    seedProgressFor({ machine, estimatedTotalBytes: 450 * GB, walkedBytes: 190 * GB })?.capturedBytes,
    190 * GB,
  );
});

void test('a stopped run’s processed bytes are never mistaken for the size of the machine', () => {
  // They are the prefix it reached. Using them as the total would divide a figure by itself and
  // report a fortnight-long seed as finished.
  const machine = { ...MACHINE, lastRun: run({ ok: false, stopped: 'user' as const, processedBytes: 150 * GB }) };
  const seed = seedProgressFor({ machine });
  assert.equal(seed?.capturedBytes, 150 * GB);
  assert.equal(seed?.estimatedTotalBytes, undefined);
  assert.equal(seed?.daysNeeded, undefined);
});

void test('a run that walked the whole tree DID see the total', () => {
  const machine = { ...MACHINE, lastRun: run({ ok: true, processedBytes: 450 * GB }) };
  assert.equal(seedProgressFor({ machine })?.estimatedTotalBytes, 450 * GB);
});

void test('the estimated total never falls below what has already been captured', () => {
  // restic discovers the tree while it walks it, so an early scan reports a fraction of the real
  // size. Erring high understates progress; erring low would claim 1792 % of a machine.
  const machine = { ...MACHINE, lastRun: run({ ok: false, stopped: 'quota-brake' as const, processedBytes: 215 * GB }) };
  const seed = seedProgressFor({ machine, estimatedTotalBytes: 12 * GB });
  assert.equal(seed?.estimatedTotalBytes, 215 * GB);
  assert.equal(seed?.daysNeeded, undefined, 'nothing left to promise while the scan is mid-flight');
});

// ── the pieces a run needs to find ───────────────────────────────────────────

void test('the passphrase file lives in the config root, under its settled name', () => {
  const path = resticPasswordFile('/etc/scramblesync');
  assert.match(path, /restic-password\.env$/);
});

void test('captureRestic keeps stdout and stderr apart — a warning must not corrupt the JSON', async () => {
  // The reason this exists at all instead of reusing the backup runner's spawner, which merges the
  // two: restic writes plain warnings to stderr even in `--json` mode, and one of them mixed into
  // the stream turns a snapshot listing into an empty array with no error anywhere.
  const result = await captureRestic({
    binary: process.execPath,
    args: ['-e', 'process.stderr.write("Warning: x\\n");process.stdout.write("[]");process.exit(3)'],
    env: { PATH: process.env['PATH'] ?? '' },
  });
  assert.equal(result.code, 3);
  assert.equal(result.stdout, '[]');
  assert.match(result.stderr, /Warning/);
});

void test('captureRestic reports a missing binary rather than throwing', async () => {
  const result = await captureRestic({
    binary: 'lowscramble-no-such-restic',
    args: ['snapshots'],
    env: { PATH: process.env['PATH'] ?? '' },
  });
  assert.equal(result.code, null);
  assert.ok(result.spawnError !== undefined);
});

void test('the restic binary: env override, then the setting, then PATH', () => {
  assert.equal(resolveResticBinary({}, {}), 'restic');
  assert.equal(resolveResticBinary({ resticPath: '/opt/restic' }, {}), '/opt/restic');
  assert.equal(
    resolveResticBinary({ resticPath: '/opt/restic' }, { SCRAMBLESYNC_RESTIC_PATH: '/tmp/restic' }),
    '/tmp/restic',
  );
});
