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
import type { RestorePointInfo, UploadQuotaStatus } from '@lowscramble/ipc';
import {
  BLIND_TICK_BYTES,
  DAILY_INTERVAL_MS,
  MACHINE_BACKOFF_MS,
  MAX_SUSPEND_MS,
  MAX_UNREADABLE_QUOTA_TICKS,
  MIN_RESUME_SPENDABLE_BYTES,
  MIN_UNREADABLE_QUOTA_TICKS,
  QUOTA_UNREADABLE_STOPPED_TEXT,
  QUOTA_UNREADABLE_SUSPENDED_TEXT,
  RESUME_AFTER_STOP_MS,
  accountRemainingBytes,
  advanceBrakeWindow,
  brakeLineFor,
  burstFloorBytes,
  burstOpensAt,
  captureRestic,
  chargeWindowSpend,
  checkShadowCopy,
  currentWindowSpend,
  decideBrakeTick,
  decideQuotaBrake,
  decideResume,
  inBurstWindow,
  machineBackoffMs,
  machineHold,
  nextMachineRunAt,
  observedWindowSpend,
  quotaResumeAt,
  resolveResticBinary,
  restorePointReading,
  resticPasswordFile,
  runMessageFor,
  failedRunLogTail,
  FAILED_RUN_LOG_LINES,
  seedProgressFor,
  shouldStopForQuota,
  stopAndSettle,
  stopCauseFor,
  suspendPlan,
  unreadableTickLimit,
  windowAfterCharge,
  windowSpentBytes,
  type BrakeWindow,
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

void test('a run stopped because the figure went dark does not claim the allowance is spent', () => {
  // Observed 2026-11-12: the NAS seed was stopped by the unreadable-figure rule at 6 GB used of
  // 70, and its run record said "today's upload allowance is spent". Same wire `stopped` value —
  // the cause is what tells the two apart.
  const runner = "Paused: today's upload allowance is spent. Everything already uploaded is kept.";
  const unreadable = runMessageFor({ message: runner, stopped: 'quota-brake', brakeCause: 'quota-unreadable' });
  assert.doesNotMatch(unreadable, /allowance is spent/);
  assert.match(unreadable, /stopped answering/);
  assert.match(unreadable, /Everything already uploaded is kept/);
  // The hold says the same sentence (one constant), so the card and the run record cannot disagree.
  assert.equal(unreadable, QUOTA_UNREADABLE_STOPPED_TEXT);

  // Everything else is the runner's own sentence, untouched.
  for (const brakeCause of ['budget-spent', 'reserve-reached', undefined] as const) {
    assert.equal(
      runMessageFor({ message: runner, stopped: 'quota-brake', ...(brakeCause !== undefined ? { brakeCause } : {}) }),
      runner,
    );
  }
  // A leftover cause on a run that ended some other way must not rewrite that run's message.
  assert.equal(runMessageFor({ message: 'boom', brakeCause: 'quota-unreadable' }), 'boom');
  assert.equal(runMessageFor({ message: 'Stopped.', stopped: 'user', brakeCause: 'quota-unreadable' }), 'Stopped.');
});

void test('a failed run keeps restic\'s own last words; a stopped or successful one does not', () => {
  const status = '{"message_type":"status","percent_done":0.4}';
  const fatal = 'Fatal: unable to save snapshot: context canceled';
  const logTail = [status, 'error: first thing', status, '', fatal];

  const failed = failedRunLogTail({ ok: false, signal: null, logTail });
  assert.deepEqual(failed, { lines: ['error: first thing', fatal] });

  // The signal restic died of is part of the story (SIGINT/SIGTERM is what "context canceled" means).
  assert.equal(failedRunLogTail({ ok: false, signal: 'SIGTERM', logTail })?.signal, 'SIGTERM');

  // Routine outcomes record nothing: the brake, the pause switch and shutdown are not failures.
  assert.equal(failedRunLogTail({ ok: false, stopped: 'quota-brake', logTail }), undefined);
  assert.equal(failedRunLogTail({ ok: true, logTail }), undefined);

  // Bounded: the newest lines win, and a runaway line is cut.
  const many = Array.from({ length: FAILED_RUN_LOG_LINES + 20 }, (_, i) => `line ${i}`);
  const bounded = failedRunLogTail({ ok: false, logTail: [...many, 'x'.repeat(5_000)] });
  assert.equal(bounded?.lines.length, FAILED_RUN_LOG_LINES);
  assert.equal(bounded?.lines[0], 'line 21');
  assert.ok((bounded?.lines.at(-1)?.length ?? 0) < 1_000);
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
  assert.deepEqual(verdict, { kind: 'stop', cause: 'budget-line', mode: 'normal' });
});

// ── how long a run may go blind depends on how much room it has ─────────────

void test('the blind allowance is ten ticks with room to spare and three near the floor', () => {
  // Regression, 2026-11-06…13: the limit was a flat three. `scramble-cli info` stalls now and then
  // (its own request times out after 120 s and the next call answers in a second), three stalls in a
  // row happen somewhere in every multi-hour walk, and each stop sent the NAS seed back to re-read
  // 116 GB over sshfs — eleven runs, no restore point, with 60+ GB of allowance untouched.
  const floor = 2 * GB;
  assert.equal(unreadableTickLimit(67e9, floor), MAX_UNREADABLE_QUOTA_TICKS);
  assert.equal(unreadableTickLimit(10e9, floor), MAX_UNREADABLE_QUOTA_TICKS);
  // Close to the floor a blind minute is expensive: 5 GB left is ~2.85 GB above it, four ticks' worth.
  assert.equal(unreadableTickLimit(5e9, floor), Math.floor((5e9 - floor) / BLIND_TICK_BYTES));
  assert.equal(unreadableTickLimit(5e9, floor), 4);
  // …and it never drops below the old three: one failed `info` must not stop a run.
  assert.equal(unreadableTickLimit(3e9, floor), MIN_UNREADABLE_QUOTA_TICKS);
  assert.equal(unreadableTickLimit(1e9, floor), MIN_UNREADABLE_QUOTA_TICKS);
  // Nothing known about the account is the tight case, not the generous one.
  assert.equal(unreadableTickLimit(undefined, floor), MIN_UNREADABLE_QUOTA_TICKS);
  assert.equal(unreadableTickLimit(Number.NaN, floor), MIN_UNREADABLE_QUOTA_TICKS);
});

void test('blind uploading at the allowed limit cannot carry the account below the hard floor', () => {
  // The property the limit is built on, checked across the range rather than at chosen points.
  const floor = 2 * GB;
  for (let remaining = 4e9; remaining <= 70e9; remaining += 0.5e9) {
    const limit = unreadableTickLimit(remaining, floor);
    if (limit === MIN_UNREADABLE_QUOTA_TICKS) continue; // the floor of the allowance itself
    assert.ok(
      remaining - limit * BLIND_TICK_BYTES >= floor,
      `${String(remaining)} B left allows ${String(limit)} blind ticks, which can reach below the floor`,
    );
  }
});

void test('a run with room survives nine blind ticks in a row and is stopped by the tenth', () => {
  const maxUnreadableTicks = unreadableTickLimit(60e9, 2 * GB);
  let ticks = 0;
  for (let i = 1; i <= 9; i += 1) {
    const verdict = decideBrakeTick({
      quota: quota({ usedBytes: 10 * GB }),
      brake: BRAKE,
      unreadableTicks: ticks,
      observedAt: 1_000,
      lastObservedAt: 1_000,
      maxUnreadableTicks,
    });
    assert.deepEqual(verdict, { kind: 'continue', unreadableTicks: i });
    ticks = i;
  }
  const tenth = decideBrakeTick({
    quota: quota({ usedBytes: 10 * GB }),
    brake: BRAKE,
    unreadableTicks: ticks,
    observedAt: 1_000,
    lastObservedAt: 1_000,
    maxUnreadableTicks,
  });
  assert.deepEqual(tenth, { kind: 'stop', cause: 'quota-unreadable', unreadableTicks: 10 });
});

// ── the burst window: daytime reserve by day, a small floor shortly before the reset ─────────

const MIN = 60_000;
/** Laurenz's rule in numbers: 10 GB kept for manual uploads, a share of the rest, 45 min of burst. */
const BURST: MachineBackup = {
  ...MACHINE,
  reserveBytes: 10e9,
  dailyBudgetBytes: 35e9,
  burstWindowMinutes: 45,
  burstReserveBytes: 2 * GB,
};
const DAYTIME = RESET_AT - 6 * 60 * MIN;
const IN_BURST = RESET_AT - 30 * MIN;
const REAL_CAP = { capBytes: 70e9 };

void test('by day a machine spends its share and never touches the 10 GB kept for manual uploads', () => {
  const fresh = decideQuotaBrake({ quota: quota(REAL_CAP), machine: BURST, now: DAYTIME });
  assert.equal(fresh.kind, 'go');
  if (fresh.kind !== 'go') return;
  // Its own 35 GB budget binds first on an untouched account.
  assert.equal(fresh.brake.stopAtBytes, 35e9);
  assert.equal(fresh.brake.spendableBytes, 35e9);
  assert.equal(fresh.brake.mode, 'normal');

  // Late in the day, with 22 GB left account-wide, the reserve binds: 12 GB and no more.
  const late = decideQuotaBrake({ quota: quota({ ...REAL_CAP, usedBytes: 48e9 }), machine: BURST, now: DAYTIME });
  assert.equal(late.kind, 'go');
  if (late.kind !== 'go') return;
  assert.equal(late.brake.stopAtBytes, 10e9);
  assert.equal(late.brake.spendableBytes, 12e9);
});

void test('a machine held by day is due again when its burst window opens, not only at the reset', () => {
  // This is what starts a waiting machine shortly before the reset: the hold's `until` is the
  // scheduler's pause (`#refuseMachine`), and the card shows the same time.
  const opensAt = RESET_AT - 45 * MIN;
  const atReserve = decideQuotaBrake({ quota: quota({ ...REAL_CAP, usedBytes: 61e9 }), machine: BURST, now: DAYTIME });
  assert.deepEqual(atReserve, {
    kind: 'refuse',
    hold: { kind: 'waiting-for-quota', until: opensAt, cause: 'reserve-reached' },
  });
  const budgetSpent = decideQuotaBrake({
    quota: quota({ ...REAL_CAP, usedBytes: 35e9 }),
    machine: BURST,
    spentThisWindowBytes: 35e9,
    now: DAYTIME,
  });
  assert.deepEqual(budgetSpent, {
    kind: 'refuse',
    hold: { kind: 'waiting-for-quota', until: opensAt, cause: 'budget-spent' },
  });
  // A machine without a burst window waits for the reset, as it always did.
  const plain = decideQuotaBrake({
    quota: quota({ ...REAL_CAP, usedBytes: 61e9 }),
    machine: { ...BURST, burstWindowMinutes: 0 },
    now: DAYTIME,
  });
  assert.equal(plain.kind === 'refuse' && plain.hold.kind === 'waiting-for-quota' ? plain.hold.until : -1, RESET_AT);
});

void test('inside the burst window what is left may go, down to the floor — budget or no budget', () => {
  // 9 GB left: below the daytime reserve, and this machine's budget is long spent. Shortly before
  // the reset neither matters — unspent allowance simply expires.
  const decision = decideQuotaBrake({
    quota: quota({ ...REAL_CAP, usedBytes: 61e9 }),
    machine: BURST,
    spentThisWindowBytes: 35e9,
    now: IN_BURST,
  });
  assert.equal(decision.kind, 'go');
  if (decision.kind !== 'go') return;
  assert.equal(decision.brake.mode, 'burst');
  assert.equal(decision.brake.stopAtBytes, 2 * GB);
  assert.equal(decision.brake.spendableBytes, 9e9 - 2 * GB);
});

void test('the burst floor still refuses, and then the wait is for the reset', () => {
  // 2 GB left (Scramble reports whole decimal GB, so this is what "2 GB" reads as): at the floor.
  const decision = decideQuotaBrake({ quota: quota({ ...REAL_CAP, usedBytes: 68e9 }), machine: BURST, now: IN_BURST });
  assert.deepEqual(decision, {
    kind: 'refuse',
    hold: { kind: 'waiting-for-quota', until: RESET_AT, cause: 'reserve-reached' },
  });
});

void test('the burst floor defaults to the hard minimum and can never sit above the daytime reserve', () => {
  assert.equal(burstFloorBytes({ reserveBytes: 10e9 }), 2 * GB);
  assert.equal(burstFloorBytes({ reserveBytes: 10e9, burstReserveBytes: 3e9 }), 3e9);
  // A "burst" that kept MORE back than the day does would be a stricter rule, not a burst.
  assert.equal(burstFloorBytes({ reserveBytes: 2 * GB, burstReserveBytes: 5 * GB }), 2 * GB);
});

void test('the burst window is off unless the machine has one, and stays open through the last minute', () => {
  assert.equal(burstOpensAt({}, RESET_AT), undefined);
  assert.equal(burstOpensAt({ burstWindowMinutes: 0 }, RESET_AT), undefined);
  assert.equal(burstOpensAt({ burstWindowMinutes: 45 }, RESET_AT), RESET_AT - 45 * MIN);
  assert.equal(inBurstWindow({}, { resetAt: RESET_AT, now: RESET_AT - 1 }), false);
  assert.equal(inBurstWindow(BURST, { resetAt: RESET_AT, now: RESET_AT - 45 * MIN - 1 }), false);
  assert.equal(inBurstWindow(BURST, { resetAt: RESET_AT, now: RESET_AT - 45 * MIN }), true);
  // `Reset in: 00:00` resolves to "now or just before". Reading that as "window over" would put the
  // daytime reserve back for one tick and stop a run seconds before the allowance refills.
  assert.equal(inBurstWindow(BURST, { resetAt: RESET_AT, now: RESET_AT + 20_000 }), true);
});

void test('a waiting machine resumes at the burst window when it is ahead, else at the reset', () => {
  assert.equal(quotaResumeAt(BURST, { resetAt: RESET_AT, now: DAYTIME }), RESET_AT - 45 * MIN);
  assert.equal(quotaResumeAt(BURST, { resetAt: RESET_AT, now: IN_BURST }), RESET_AT);
  assert.equal(quotaResumeAt(MACHINE, { resetAt: RESET_AT, now: DAYTIME }), RESET_AT);
});

// ── the stop line is recomputed on every fresh tick ──────────────────────────

/** A run that started by day on an untouched account. */
const STARTED: BrakeWindow = { resetAt: RESET_AT, startRemainingBytes: 70e9, spentBeforeBytes: 0 };
const STARTED_BRAKE = { startedWithBytes: 70e9, stopAtBytes: 35e9, spendableBytes: 35e9, mode: 'normal' as const };

function tick(input: {
  usedBytes: number;
  now: number;
  window?: BrakeWindow;
  nextResetAt?: number;
  machine?: MachineBackup;
  resetKnown?: boolean;
}): ReturnType<typeof decideBrakeTick> {
  return decideBrakeTick({
    quota: quota({ ...REAL_CAP, usedBytes: input.usedBytes, nextResetAt: input.nextResetAt ?? RESET_AT }),
    brake: STARTED_BRAKE,
    unreadableTicks: 0,
    observedAt: 2_000,
    lastObservedAt: 1_000,
    policy: {
      machine: input.machine ?? BURST,
      window: input.window ?? STARTED,
      now: input.now,
      ...(input.resetKnown !== undefined ? { resetKnown: input.resetKnown } : {}),
    },
  });
}

void test('by day a run in flight stops at its budget line, exactly as the start gate promised', () => {
  const before = tick({ usedBytes: 34e9, now: DAYTIME });
  assert.equal(before.kind, 'continue');
  if (before.kind !== 'continue') return;
  assert.equal(before.brake?.stopAtBytes, 35e9);
  assert.equal(before.brake?.mode, 'normal');
  assert.equal(before.rolled, false);
  const stopped = tick({ usedBytes: 35e9, now: DAYTIME });
  assert.equal(stopped.kind === 'stop' && stopped.cause === 'budget-line' ? stopped.mode : undefined, 'normal');
});

void test('what a machine spent earlier in the window still comes off a run in flight', () => {
  // Second run of the day: 30 GB of the 35 GB budget already charged, 50 GB left at its start.
  const window: BrakeWindow = { resetAt: RESET_AT, startRemainingBytes: 50e9, spentBeforeBytes: 30e9 };
  const going = tick({ usedBytes: 24e9, now: DAYTIME, window });
  assert.equal(going.kind === 'continue' ? going.brake?.stopAtBytes : -1, 45e9);
  const stopped = tick({ usedBytes: 25e9, now: DAYTIME, window });
  assert.deepEqual(stopped, { kind: 'stop', cause: 'budget-line', mode: 'normal', window, rolled: false });
});

void test('the burst window opening lowers the line under a run that is already past its budget', () => {
  // Regression: the brake had no clock, so the line fixed at the start gate stood for the whole run.
  // 20 GB left is past this machine's 35 GB line — by day that is a stop; inside the window it is
  // 18 GB that would otherwise expire at the reset.
  assert.equal(tick({ usedBytes: 50e9, now: DAYTIME }).kind, 'stop');
  const inWindow = tick({ usedBytes: 50e9, now: IN_BURST });
  assert.equal(inWindow.kind, 'continue');
  if (inWindow.kind !== 'continue') return;
  assert.equal(inWindow.brake?.mode, 'burst');
  assert.equal(inWindow.brake?.stopAtBytes, 2 * GB);
  // …and it runs below the daytime reserve, down to the floor and no further.
  assert.equal(tick({ usedBytes: 67e9, now: IN_BURST }).kind, 'continue');
  const atFloor = tick({ usedBytes: 68e9, now: IN_BURST });
  assert.equal(atFloor.kind === 'stop' && atFloor.cause === 'budget-line' ? atFloor.mode : undefined, 'burst');
});

void test('a machine without a burst window keeps its daytime line to the end of the day', () => {
  const plain = { ...BURST, burstWindowMinutes: 0 };
  const verdict = tick({ usedBytes: 50e9, now: IN_BURST, machine: plain });
  assert.equal(verdict.kind === 'stop' && verdict.cause === 'budget-line' ? verdict.mode : undefined, 'normal');
});

void test('a reset time that is only a local guess opens no burst window and re-bases nothing', () => {
  // `nextResetAt` falls back to the upload ledger's rolling estimate when `info` prints no parseable
  // `Reset in:` line, and that estimate can be hours off. Believed, it would open a burst window at
  // noon, or look like a new day and hand the run a second budget.
  // 20 GB left is past this machine's 35 GB line. With the server's word that the reset is 30 min
  // away that is a burst; when the reset time is a guess it is a stop.
  assert.equal(tick({ usedBytes: 50e9, now: IN_BURST }).kind, 'continue');
  const guessed = tick({ usedBytes: 50e9, now: IN_BURST, resetKnown: false });
  assert.deepEqual(guessed, { kind: 'stop', cause: 'budget-line', mode: 'normal', window: STARTED, rolled: false });
  assert.equal(brakeLineFor({ machine: BURST, window: STARTED, now: IN_BURST }).mode, 'burst');
  assert.equal(brakeLineFor({ machine: BURST, window: STARTED, now: IN_BURST, resetKnown: false }).mode, 'normal');

  // …and a guess a day ahead is not a new window: the run keeps the budget it started with.
  const farGuess = tick({
    usedBytes: 20e9,
    now: DAYTIME,
    nextResetAt: RESET_AT + DAILY_INTERVAL_MS,
    resetKnown: false,
  });
  assert.equal(farGuess.kind, 'continue');
  if (farGuess.kind !== 'continue') return;
  assert.equal(farGuess.rolled, false);
  assert.equal(farGuess.window, STARTED);
  assert.equal(farGuess.brake?.stopAtBytes, 35e9);

  // The start gate reads the same flag: no burst start, and the wait is for the reset it was given.
  const gate = decideQuotaBrake({
    quota: quota({ ...REAL_CAP, usedBytes: 61e9 }),
    machine: BURST,
    now: IN_BURST,
    resetKnown: false,
  });
  assert.deepEqual(gate, {
    kind: 'refuse',
    hold: { kind: 'waiting-for-quota', until: RESET_AT, cause: 'reserve-reached' },
  });
});

void test('a tick that finds the allowance reset AND the new line reached says which window it stopped in', () => {
  // A machine with a 1 GB budget, on a day another device has already used most of: the first
  // reading after the reset is past the new window's line. The settle path charges and pauses by
  // the window on the verdict — yesterday's would park the machine against a reset that has passed.
  const tiny = { ...BURST, dailyBudgetBytes: 1e9 };
  const yesterday: BrakeWindow = { resetAt: RESET_AT, startRemainingBytes: 9e9, spentBeforeBytes: 1e9 };
  const tomorrow = RESET_AT + DAILY_INTERVAL_MS;
  const verdict = tick({ usedBytes: 62e9, now: RESET_AT + 90_000, nextResetAt: tomorrow, window: yesterday, machine: tiny });
  assert.deepEqual(verdict, {
    kind: 'stop',
    cause: 'budget-line',
    mode: 'normal',
    rolled: true,
    window: { resetAt: tomorrow, startRemainingBytes: 8e9, spentBeforeBytes: 0 },
  });
});

void test('a reset time that jumps BACK is not a new window', () => {
  const back = advanceBrakeWindow(STARTED, { resetAt: RESET_AT - 5 * 60 * MIN, remainingBytes: 60e9 });
  assert.equal(back.rolled, false);
  assert.equal(back.window, STARTED);
});

void test('the last minute before the reset does not stop a bursting run', () => {
  // `Reset in: 00:00`: the reset time the server reports is now, the allowance has not refilled yet.
  const now = RESET_AT + 10_000;
  const verdict = tick({ usedBytes: 67e9, now, nextResetAt: now });
  assert.equal(verdict.kind, 'continue');
  if (verdict.kind !== 'continue') return;
  assert.equal(verdict.brake?.mode, 'burst');
  // …and it is still the SAME window: the allowance has not refilled, so nothing is re-based onto
  // the 3 GB that are left as if they were a fresh day.
  assert.equal(verdict.rolled, false);
  assert.equal(verdict.window, STARTED);
});

void test("a run that lives through the reset carries on as the new day's run, on the new budget", () => {
  // Started inside yesterday's burst window with 9 GB left; the allowance has now refilled.
  const yesterday: BrakeWindow = { resetAt: RESET_AT, startRemainingBytes: 9e9, spentBeforeBytes: 35e9 };
  const tomorrow = RESET_AT + DAILY_INTERVAL_MS;
  const verdict = tick({ usedBytes: 0, now: RESET_AT + 90_000, nextResetAt: tomorrow - 30_000, window: yesterday });
  assert.equal(verdict.kind, 'continue');
  if (verdict.kind !== 'continue') return;
  assert.equal(verdict.rolled, true);
  // Re-based: measured from what the account has now, with nothing charged in the new window.
  assert.deepEqual(verdict.window, { resetAt: tomorrow - 30_000, startRemainingBytes: 70e9, spentBeforeBytes: 0 });
  assert.equal(verdict.brake?.mode, 'normal');
  assert.equal(verdict.brake?.stopAtBytes, 35e9);
  assert.equal(verdict.brake?.startedWithBytes, 70e9);
  if (verdict.window === undefined) return;

  // The next tick is inside the same (new) window: nothing re-bases again.
  const next = tick({ usedBytes: 5e9, now: RESET_AT + 150_000, nextResetAt: tomorrow + 20_000, window: verdict.window });
  assert.equal(next.kind === 'continue' ? next.rolled : undefined, false);
  assert.equal(next.kind === 'continue' ? next.window : undefined, verdict.window);
});

void test('a blind tick moves nothing: no new line, no new window, just the count', () => {
  const verdict = decideBrakeTick({
    quota: quota({ ...REAL_CAP, usedBytes: 68e9 }),
    brake: STARTED_BRAKE,
    unreadableTicks: 1,
    observedAt: 1_000,
    lastObservedAt: 1_000,
    policy: { machine: BURST, window: STARTED, now: IN_BURST },
  });
  // Even though the (stale) figure is past every line there is — a figure nobody re-read decides nothing.
  assert.deepEqual(verdict, { kind: 'continue', unreadableTicks: 2 });
});

void test('advanceBrakeWindow tolerates the reset time drifting inside one window', () => {
  // `nextResetAt` is "Reset in HH:MM" against our clock: it moves by up to a minute between reads.
  const same = advanceBrakeWindow(STARTED, { resetAt: RESET_AT + 40_000, remainingBytes: 60e9 });
  assert.equal(same.rolled, false);
  assert.equal(same.window, STARTED);
  // A day later it is a different window, measured from what the account has then.
  const next = advanceBrakeWindow(STARTED, { resetAt: RESET_AT + DAILY_INTERVAL_MS, remainingBytes: 70e9 });
  assert.deepEqual(next, {
    rolled: true,
    window: { resetAt: RESET_AT + DAILY_INTERVAL_MS, startRemainingBytes: 70e9, spentBeforeBytes: 0 },
  });
});

void test('brakeLineFor never puts the daytime line below the reserve', () => {
  // A budget larger than what is left would otherwise ask for a negative stop line.
  const line = brakeLineFor({
    machine: { ...BURST, dailyBudgetBytes: 68 * GB },
    window: { resetAt: RESET_AT, startRemainingBytes: 30e9, spentBeforeBytes: 0 },
    now: DAYTIME,
  });
  assert.deepEqual(line, { stopAtBytes: 10e9, mode: 'normal' });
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

// ── suspending a braked run instead of stopping it (ADR-0019, 2026-11-15) ────────────────────
//
// Laurenz: "Ja, pausieren". The NAS is 1.69 TB; a run stopped at the day's budget commits no
// snapshot, so the next one re-reads everything already stored before it reaches new data, and past
// a few hundred GB that re-read alone outlasts the day. A suspended run keeps its place.

void test('a run braked at its budget is shown as waiting until its burst window opens', () => {
  const plan = suspendPlan({ cause: 'budget-spent', machine: BURST, resetAt: RESET_AT, now: DAYTIME });
  assert.equal(plan.until, RESET_AT - 45 * MIN);
  // The same hold a stopped run gets: to a client it is one situation, and no wire type changes.
  assert.deepEqual(plan.hold, { kind: 'waiting-for-quota', until: RESET_AT - 45 * MIN, cause: 'budget-spent' });
});

void test('without a burst window a suspended run waits for the reset itself', () => {
  const plan = suspendPlan({ cause: 'reserve-reached', machine: MACHINE, resetAt: RESET_AT, now: DAYTIME });
  assert.deepEqual(plan, {
    until: RESET_AT,
    hold: { kind: 'waiting-for-quota', until: RESET_AT, cause: 'reserve-reached' },
  });
});

void test('a guessed reset time never opens a burst window for a suspended run', () => {
  // The ledger's rolling estimate can be hours off the server's reset; a burst timed against it
  // would wake the run in the middle of the day with only the 2 GiB floor to stop it.
  const plan = suspendPlan({
    cause: 'budget-spent',
    machine: BURST,
    resetAt: RESET_AT,
    now: DAYTIME,
    resetKnown: false,
  });
  assert.equal(plan.until, RESET_AT);
});

void test('a run braked in the last minute of a window is looked at again shortly, not in a day', () => {
  const now = RESET_AT + 20_000;
  const plan = suspendPlan({ cause: 'reserve-reached', machine: BURST, resetAt: RESET_AT, now });
  assert.equal(plan.until, now + RESUME_AFTER_STOP_MS);
});

void test('a run suspended because the figure went dark says it is paused, not stopped', () => {
  const plan = suspendPlan({ cause: 'quota-unreadable', machine: BURST, resetAt: RESET_AT, now: DAYTIME });
  assert.equal(plan.until, DAYTIME + RESUME_AFTER_STOP_MS);
  assert.deepEqual(plan.hold, { kind: 'quota-unreadable', message: QUOTA_UNREADABLE_SUSPENDED_TEXT });
  // The stopped wording promises a restart from what is uploaded; this run kept its place.
  assert.notEqual(QUOTA_UNREADABLE_SUSPENDED_TEXT, QUOTA_UNREADABLE_STOPPED_TEXT);
  assert.match(QUOTA_UNREADABLE_SUSPENDED_TEXT, /paused/);
});

void test('a suspended run stays asleep while its budget for this window is spent', () => {
  // Braked at the line: 35 GB charged, 35 GB still on the account. The account has room; the
  // machine does not — waking it here is the double spend the window counter exists to prevent.
  const verdict = decideResume({
    quota: quota({ ...REAL_CAP, usedBytes: 35e9 }),
    machine: BURST,
    spentThisWindowBytes: 35e9,
    now: DAYTIME,
    suspendedAt: DAYTIME - 10 * MIN,
  });
  assert.deepEqual(verdict, {
    kind: 'wait',
    until: RESET_AT - 45 * MIN,
    hold: { kind: 'waiting-for-quota', until: RESET_AT - 45 * MIN, cause: 'budget-spent' },
  });
});

void test('a suspended run is woken when its burst window opens, down to the burst floor', () => {
  // "Shortly before the reset the rest may be pushed out to the limit" — for a sleeping run too.
  const verdict = decideResume({
    quota: quota({ ...REAL_CAP, usedBytes: 40e9 }),
    machine: BURST,
    spentThisWindowBytes: 35e9,
    now: IN_BURST,
    suspendedAt: DAYTIME,
  });
  assert.equal(verdict.kind, 'resume');
  if (verdict.kind !== 'resume') return;
  assert.equal(verdict.brake.mode, 'burst');
  assert.equal(verdict.brake.stopAtBytes, 2 * GB);
  assert.equal(verdict.brake.spendableBytes, 30e9 - 2 * GB);
  // The window starts at the account's figure NOW: the 5 GB another machine uploaded while this one
  // slept (35 → 40 used) is not this run's spending.
  assert.deepEqual(verdict.window, { resetAt: RESET_AT, startRemainingBytes: 30e9, spentBeforeBytes: 35e9 });
});

void test('after the reset a suspended run is woken with the new window\'s full budget', () => {
  const nextReset = RESET_AT + 24 * 60 * MIN;
  const now = RESET_AT + 30_000;
  // What it spent yesterday is over with yesterday — `windowSpentBytes` is what the daemon passes.
  const spent = windowSpentBytes({ resetAt: RESET_AT, bytes: 35e9 }, { resetAt: nextReset, now });
  assert.equal(spent, 0);
  const verdict = decideResume({
    quota: quota({ ...REAL_CAP, usedBytes: 0, nextResetAt: nextReset }),
    machine: BURST,
    spentThisWindowBytes: spent,
    now,
    suspendedAt: DAYTIME,
  });
  assert.equal(verdict.kind, 'resume');
  if (verdict.kind !== 'resume') return;
  assert.equal(verdict.brake.mode, 'normal');
  assert.equal(verdict.brake.spendableBytes, 35e9);
  assert.equal(verdict.brake.stopAtBytes, 35e9);
  assert.deepEqual(verdict.window, { resetAt: nextReset, startRemainingBytes: 70e9, spentBeforeBytes: 0 });
});

void test('a suspended run is not woken blind', () => {
  const verdict = decideResume({
    quota: quota({ ...REAL_CAP, source: 'device-estimate' }),
    machine: BURST,
    spentThisWindowBytes: 0,
    now: DAYTIME,
    suspendedAt: DAYTIME - 10 * MIN,
  });
  assert.deepEqual(verdict, {
    kind: 'wait',
    until: DAYTIME + RESUME_AFTER_STOP_MS,
    hold: { kind: 'quota-unreadable', message: QUOTA_UNREADABLE_SUSPENDED_TEXT },
  });
});

void test('a sliver of allowance does not wake a suspended run — the brake must not chase itself', () => {
  // 0.4 GB of budget left: woken, it would be back at its line within the minute, having uploaded
  // whatever restic sends between two polls. Round after round, with nothing counting the rounds.
  const sliver = decideResume({
    quota: quota({ ...REAL_CAP, usedBytes: 34.6e9 }),
    machine: BURST,
    spentThisWindowBytes: 34.6e9,
    now: DAYTIME,
    suspendedAt: DAYTIME - MIN,
  });
  assert.equal(sliver.kind, 'wait');
  if (sliver.kind !== 'wait') return;
  assert.equal(sliver.until, RESET_AT - 45 * MIN);
  assert.deepEqual(sliver.hold, { kind: 'waiting-for-quota', until: RESET_AT - 45 * MIN, cause: 'budget-spent' });

  // Inside the burst window with half a GB above the floor: the next thing that helps is the reset.
  const lateSliver = decideResume({
    quota: quota({ ...REAL_CAP, usedBytes: 70e9 - 2 * GB - 0.5e9 }),
    machine: BURST,
    spentThisWindowBytes: 35e9,
    now: IN_BURST,
    suspendedAt: DAYTIME,
  });
  assert.equal(lateSliver.kind, 'wait');
  if (lateSliver.kind !== 'wait') return;
  assert.equal(lateSliver.until, RESET_AT);
  assert.equal(lateSliver.hold.kind, 'waiting-for-quota');
  if (lateSliver.hold.kind !== 'waiting-for-quota') return;
  assert.equal(lateSliver.hold.cause, 'reserve-reached');

  // Exactly the floor is enough.
  const enough = decideResume({
    quota: quota({ ...REAL_CAP, usedBytes: 35e9 - MIN_RESUME_SPENDABLE_BYTES }),
    machine: BURST,
    spentThisWindowBytes: 35e9 - MIN_RESUME_SPENDABLE_BYTES,
    now: DAYTIME,
    suspendedAt: DAYTIME - MIN,
  });
  assert.equal(enough.kind, 'resume');
});

void test('a run suspended for longer than a day and a half is stopped for real', () => {
  const base = {
    quota: quota({ ...REAL_CAP, source: 'device-estimate' as const }),
    machine: BURST,
    spentThisWindowBytes: 0,
    now: DAYTIME,
  };
  assert.equal(decideResume({ ...base, suspendedAt: DAYTIME - MAX_SUSPEND_MS + 1 }).kind, 'wait');
  assert.deepEqual(decideResume({ ...base, suspendedAt: DAYTIME - MAX_SUSPEND_MS }), { kind: 'give-up' });
  // …even when it could be woken: a process frozen that long has outlived what was tested.
  assert.deepEqual(
    decideResume({ ...base, quota: quota(REAL_CAP), suspendedAt: DAYTIME - MAX_SUSPEND_MS - MIN }),
    { kind: 'give-up' },
  );
});

void test('what a run spent is charged once: at suspension, and never again when it ends', () => {
  // The whole life of a braked NAS night, in the counter's own arithmetic. `chargeWindowSpend`
  // ADDS, so charging at suspension and again at the end would hand the machine's spending to the
  // window twice — and a machine that looks twice as spent is held a day for nothing.
  const now = DAYTIME;
  // Started with 70 GB on the account, nothing spent; braked when the account was down to 35.
  let window: BrakeWindow = { resetAt: RESET_AT, startRemainingBytes: 70e9, spentBeforeBytes: 0 };
  assert.equal(observedWindowSpend(window, 35e9), 35e9);
  let counter = chargeWindowSpend(undefined, { bytes: observedWindowSpend(window, 35e9), resetAt: RESET_AT, now });
  assert.equal(counter.bytes, 35e9);
  window = windowAfterCharge(window, 35e9);
  assert.deepEqual(window, { resetAt: RESET_AT, startRemainingBytes: 35e9, spentBeforeBytes: 35e9 });

  // Stopped while it sleeps (a restart, the user): nothing further to charge, however far another
  // machine pulled the account down meanwhile — no reading was taken for THIS run after the charge.
  assert.equal(observedWindowSpend(window, undefined), 0);

  // Woken in the burst window instead: the gate hands it a window that starts at the figure now.
  const woken = decideResume({
    quota: quota({ ...REAL_CAP, usedBytes: 41e9 }),
    machine: BURST,
    spentThisWindowBytes: windowSpentBytes(counter, { resetAt: RESET_AT, now: IN_BURST }),
    now: IN_BURST,
    suspendedAt: now,
  });
  assert.equal(woken.kind, 'resume');
  if (woken.kind !== 'resume') return;
  // It then uploads 20 GB and finishes: exactly those 20 GB are added. Not the 6 GB the other
  // machine sent while this one slept (35 → 41 used), and not the first 35 GB again.
  const spentAfterWake = observedWindowSpend(woken.window, 29e9 - 20e9);
  assert.equal(spentAfterWake, 20e9);
  counter = chargeWindowSpend(counter, { bytes: spentAfterWake, resetAt: RESET_AT, now: IN_BURST });
  assert.equal(counter.bytes, 55e9);
});

void test('a run with no reading yet has spent nothing that could be charged', () => {
  const window: BrakeWindow = { resetAt: RESET_AT, startRemainingBytes: 40e9, spentBeforeBytes: 5e9 };
  assert.equal(observedWindowSpend(window, undefined), 0);
  assert.deepEqual(windowAfterCharge(window, undefined), window);
  // The server's figure never rises inside a window; if a reading says it did, nothing is credited.
  assert.equal(observedWindowSpend(window, 45e9), 0);
});

void test('a stop for the connection is not worded as the pause switch', () => {
  const runner = 'Paused. Everything already uploaded is kept — turning it back on continues from here.';
  const metered = runMessageFor({ message: runner, stopped: 'paused', meteredStop: 'metered' });
  assert.match(metered, /metered/);
  assert.doesNotMatch(metered, /turning it back on/);
  assert.match(runMessageFor({ message: runner, stopped: 'paused', meteredStop: 'cap' }), /limit/);
  // The user's own pause keeps the runner's wording.
  assert.equal(runMessageFor({ message: runner, stopped: 'paused' }), runner);
});

// ── the shadow copy a Windows run read from ──────────────────────────────────

const SHADOW_RUN = {
  outcome: { ok: true, exitCode: 3 },
  useFsSnapshot: true,
  sourcePaths: ['C:/'],
  startedAt: Date.parse('2026-12-27T19:25:00.000Z'),
  finishedAt: Date.parse('2026-12-28T03:16:00.000Z'),
};
const ABORTED =
  '{"oldest":"2026-12-01T08:00:00Z","events":[{"id":24,"strings":["x","C:","C:"]},{"id":35,"strings":["x","C:"]}]}';

void test('exit 3 with a VSS snapshot asks the event log, hidden behind one fixed command', async () => {
  const calls: Array<{ file: string; args: readonly string[]; timeoutMs: number }> = [];
  const state = await checkShadowCopy({
    ...SHADOW_RUN,
    run: async (file, args, timeoutMs) => {
      calls.push({ file, args, timeoutMs });
      return ABORTED;
    },
  });
  assert.deepEqual(state, { state: 'lost', eventIds: [24, 35] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.ok(calls[0]?.args.includes('-NonInteractive'));
  assert.ok((calls[0]?.timeoutMs ?? 0) > 0);
});

void test('an event query that fails or times out is unknown, never a verdict', async () => {
  const run = async (): Promise<string> => {
    throw new Error('timed out');
  };
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, run })).state, 'unknown');
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, run: async () => '' })).state, 'unknown');
});

void test('Linux, the NAS, a run without VSS and any exit but 3 never ask, and keep their retention', async () => {
  const run = async (): Promise<string> => assert.fail('must not spawn');
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, useFsSnapshot: false, run })).state, 'intact');
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, outcome: { ok: true, exitCode: 0 }, run })).state, 'intact');
  // A run that was stopped or failed is already not a success.
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, outcome: { ok: false, exitCode: 3 }, run })).state, 'intact');
});

void test('restic failing to create the shadow copy is unknown, also with exit 0, unless the log shows a loss', async () => {
  const quiet = async (): Promise<string> => '{"oldest":"2026-12-01T08:00:00Z","events":[]}';
  const failed = { ok: true, exitCode: 3, shadowCopyFailed: true as const };
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, run: quiet })).state, 'intact');
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, outcome: failed, run: quiet })).state, 'unknown');
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, outcome: { ...failed, exitCode: 0 }, run: quiet })).state, 'unknown');
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, outcome: failed, run: async () => ABORTED })).state, 'lost');
});

void test('a window that ends before it starts (the clock was set back) is unknown and asks nothing', async () => {
  let asked = 0;
  const run = async (): Promise<string> => ((asked += 1), '{"oldest":"2026-12-01T08:00:00Z","events":[]}');
  for (const finishedAt of [SHADOW_RUN.startedAt, SHADOW_RUN.startedAt - 1, Number.NaN]) {
    assert.equal((await checkShadowCopy({ ...SHADOW_RUN, finishedAt, run })).state, 'unknown');
  }
  assert.equal(asked, 0);
});

void test('shutdown ends the event query at once, as unknown', { timeout: 5_000 }, async () => {
  const abort = new AbortController();
  const pending = checkShadowCopy({ ...SHADOW_RUN, signal: abort.signal, run: async () => new Promise<string>(() => undefined) });
  setTimeout(() => abort.abort(), 5);
  const verdict = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 500))]);
  assert.deepEqual(verdict, { state: 'unknown', eventIds: [] });
  let asked = 0;
  const run = async (): Promise<string> => ((asked += 1), ABORTED);
  assert.equal((await checkShadowCopy({ ...SHADOW_RUN, signal: abort.signal, run })).state, 'unknown');
  assert.equal(asked, 0);
});

void test('a shutdown waits until the run is recorded, not only until restic is gone, and never past its limit', { timeout: 5_000 }, async () => {
  const outcome = {} as Awaited<Parameters<typeof stopAndSettle>[0][number]['run']['done']>;
  const reasons: string[] = [];
  const fake = { stop: (reason: string) => void reasons.push(reason), done: Promise.resolve(outcome) };
  let recorded = false;
  const settled = new Promise<void>((resolve) => setTimeout(() => ((recorded = true), resolve()), 30));
  await stopAndSettle([{ run: fake, settled }], 'shutdown', 2_000);
  assert.equal(recorded, true);
  assert.deepEqual(reasons, ['shutdown']);

  await stopAndSettle([{ run: fake, settled: new Promise<void>(() => undefined) }], 'shutdown', 20);
  await stopAndSettle([{ run: fake, settled: Promise.reject(new Error('disk full')) }], 'shutdown', 20);
});

void test('a damaged snapshot is neither the latest restore point nor what makes a machine recoverable', () => {
  const point = (id: string): RestorePointInfo => ({ id, shortId: id.slice(0, 8), at: '', host: '', tags: [], vssMissing: false });
  const bad = point('a1b2c3d4e5f6a7b8');
  const good = point('ffffffff00000000');
  const damagedSnapshots = ['a1b2c3d4'];
  assert.deepEqual(restorePointReading({ damagedSnapshots }, [bad]), { recoverable: false });
  assert.deepEqual(restorePointReading({ damagedSnapshots }, [bad, good]), { recoverable: true, latest: good });
  assert.deepEqual(restorePointReading({ damagedSnapshots, firstSnapshotAt: 'x' }, undefined), { recoverable: true });
  assert.deepEqual(restorePointReading({}, [bad]), { recoverable: true, latest: bad });
  assert.deepEqual(restorePointReading({}, []), { recoverable: false });
});

void test('after a lost shadow copy the next automatic run waits 6 h, also after a daemon restart', () => {
  const lastRun = run({ ok: false, phase: 'error', incomplete: true, snapshotId: 'snap1', message: 'lost' });
  const machine = { ...MACHINE, lastRun };
  const due = Date.parse('2026-08-16T23:00:00.000Z') + 6 * 60 * 60_000;
  const now = due - 60 * 60_000;
  const at = (state: MachineRunState | undefined): number | undefined =>
    nextMachineRunAt({ machine, state, running: false, now });
  for (const state of [undefined, { failures: 0 }, { failures: 1 }, { failures: 9 }]) assert.equal(at(state), due);
  // A refused manual start sets a short pause: it must not bring the next run forward.
  assert.equal(at({ failures: 0, pausedUntil: now + 60_000 }), due);
  assert.equal(at({ failures: 0, pausedUntil: due + 60_000 }), due + 60_000);
  assert.equal(machineHold({ machine, state: undefined, running: false, quotaResetAt: RESET_AT })?.kind, 'error');
});
