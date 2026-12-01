/**
 * The crash-loop second chance — one slow retry per 15-minute slot for a crash-looped bridge or
 * `rclone rcd`, so a transient cause heals without a human pressing "Restart bridge".
 *
 * The safety-critical half is the slot bookkeeping (`CrashLoopRetry`) and the retry gate
 * (`bridgeRetryBlocked`); both are pure and injected-clock-testable here. The daemon wiring around
 * them (arm on the `crash-loop` condition, disarm on any other condition and on shutdown, fire the
 * retry) lives in `daemon.ts`, whose private constructor and full `Daemon.start` boot path are
 * outside what these unit tests can instantiate — the wiring is one line per event next to the
 * existing `scheduler.stop()` calls, which are covered the same way (not at all).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bridgeRetryBlocked,
  CrashLoopRetry,
  CRASH_LOOP_RETRY_INTERVAL_MS,
  type CrashLoopRetryOptions,
} from './crashLoopRetry.js';

interface FakeTimer {
  fn: () => void;
  ms: number;
  handle: NodeJS.Timeout;
  unrefed: boolean;
  cleared: boolean;
}

interface Harness {
  retry: CrashLoopRetry;
  timers: FakeTimer[];
  /** Runs a pending slot by index. A fired or cleared slot is a no-op, like a real one-shot timer. */
  fire(index: number): void;
}

function makeHarness(overrides: Partial<CrashLoopRetryOptions> = {}): Harness {
  const timers: FakeTimer[] = [];
  const attempts: number[] = [];
  const retry = new CrashLoopRetry({
    onFire: (attempt) => attempts.push(attempt),
    setTimer: (fn, ms) => {
      const timer: FakeTimer = {
        fn,
        ms,
        handle: undefined as unknown as NodeJS.Timeout,
        unrefed: false,
        cleared: false,
      };
      timer.handle = {
        unref: () => {
          timer.unrefed = true;
          return timer.handle;
        },
      } as unknown as NodeJS.Timeout;
      timers.push(timer);
      return timer.handle;
    },
    clearTimer: (handle) => {
      const timer = timers.find((candidate) => candidate.handle === handle);
      if (timer !== undefined) timer.cleared = true;
    },
    ...overrides,
  });
  const fire = (index: number): void => {
    const timer = timers[index];
    assert.ok(timer, `no timer at index ${String(index)}`);
    if (timer.cleared) return;
    timer.cleared = true; // a fired slot cannot fire again — this is what makes it one-shot
    timer.fn();
  };
  return { retry, timers, fire };
}

test('arming schedules exactly one unref’d slot at the 15-minute constant', () => {
  const { retry, timers } = makeHarness();
  retry.arm();
  retry.arm(); // a duplicate crash-loop event must never stack a second timer
  assert.equal(timers.length, 1);
  assert.equal(timers[0]?.ms, CRASH_LOOP_RETRY_INTERVAL_MS);
  assert.equal(timers[0]?.ms, 15 * 60 * 1_000);
  assert.equal(timers[0]?.unrefed, true, 'the timer must be unref’d so it never holds the process open');
  assert.equal(retry.armed, true);
});

test('no retry before the slot: a pending timer fires nothing on its own, and disarm cancels it', () => {
  const { retry, timers, fire } = makeHarness();
  retry.arm();
  retry.disarm();
  assert.equal(timers[0]?.cleared, true);
  assert.equal(retry.armed, false);
  fire(0);
  assert.equal(retry.attempts, 0, 'a disarmed slot never runs');
});

test('one retry per slot, with an incrementing attempt number', () => {
  const attempts: number[] = [];
  const { retry, timers, fire } = makeHarness({
    onFire: (attempt) => attempts.push(attempt),
  });
  retry.arm();
  fire(0);
  assert.deepEqual(attempts, [1], 'the slot fires exactly one retry');
  assert.equal(retry.armed, false, 'after a fire the timer is gone — success needs nothing more');

  // A retry whose process dies again re-trips the breaker; the fresh crash-loop event re-arms.
  // Exactly one more attempt lands exactly one full slot later.
  retry.arm();
  assert.equal(timers.length, 2, 're-arming schedules a new one-shot slot, not a second stacked timer');
  fire(1);
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(retry.armed, false);
});

test('a custom intervalMs is honoured', () => {
  const { retry, timers, fire } = makeHarness({ intervalMs: 60_000 });
  retry.arm();
  assert.equal(timers[0]?.ms, 60_000);
  fire(0);
  assert.equal(retry.attempts, 1);
});

test('logged-out, auth-failed and upstream-down never get a crash-loop retry', () => {
  // These are user-actionable or external states, not crash loops: restarting the bridge cannot
  // fix any of them, so the retry gate must refuse them all.
  for (const condition of ['logged-out', 'auth-failed', 'upstream-down'] as const) {
    assert.equal(bridgeRetryBlocked(condition), true, `${condition} must block the retry`);
  }
  for (const condition of [
    'crash-loop',
    'stopped',
    'starting',
    'healthy',
    'saturated',
    'unreachable',
    'degraded',
  ] as const) {
    assert.equal(bridgeRetryBlocked(condition), false, `${condition} may be retried`);
  }
});
