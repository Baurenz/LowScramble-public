import assert from 'node:assert/strict';
import test from 'node:test';
import type { SyncPhase, SyncProgress } from '@lowscramble/ipc';
import { Coalescer, ProgressThrottle, type Timer } from './events.js';

/** A hand-driven clock + timer queue, so a "second" of progress runs in microseconds. */
function fakeClock(): {
  now: () => number;
  advance: (ms: number) => void;
  setTimer: (fn: () => void, ms: number) => Timer;
  clearTimer: (timer: Timer) => void;
  pending: () => number;
} {
  let current = 1_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => current,
    pending: () => timers.size,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: current + ms, fn });
      return id as unknown as Timer;
    },
    clearTimer: (timer) => {
      timers.delete(timer as unknown as number);
    },
    advance: (ms) => {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        current = Math.max(current, due[1].at);
        due[1].fn();
      }
      current = target;
    },
  };
}

function progress(phase: SyncPhase, bytes: number, pairId = 'p1'): SyncProgress {
  return {
    vaultId: 'v1',
    pairId,
    jobId: 'j1',
    phase,
    transferredBytes: bytes,
    files: 0,
    errors: 0,
  };
}

void test('progress is coalesced to roughly 4 frames per second per pair', () => {
  const clock = fakeClock();
  const seen: SyncProgress[] = [];
  const throttle = new ProgressThrottle({
    emit: (p) => seen.push(p),
    intervalMs: 250,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // rclone's default 500 ms stats interval is not the worst case — assume 20 frames/second.
  for (let i = 0; i < 20; i += 1) {
    throttle.push(progress('transferring', i * 1_000));
    clock.advance(50);
  }
  // 1000 ms of updates at 250 ms spacing: the leading frame plus one per interval.
  assert.equal(seen.length, 5, `emitted ${String(seen.length)} frames in one second`);
  // Nothing is lost: the last frame carried is the most recent state, not the oldest.
  assert.equal(seen.at(-1)?.transferredBytes, 19_000);
});

void test('the first frame for a pair is emitted immediately', () => {
  const clock = fakeClock();
  const seen: SyncProgress[] = [];
  const throttle = new ProgressThrottle({
    emit: (p) => seen.push(p),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  throttle.push(progress('queued', 0));
  assert.equal(seen.length, 1);
});

void test('a terminal frame is never delayed and never followed by a stale one', () => {
  const clock = fakeClock();
  const seen: SyncProgress[] = [];
  const throttle = new ProgressThrottle({
    emit: (p) => seen.push(p),
    intervalMs: 250,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  throttle.push(progress('transferring', 1));
  throttle.push(progress('transferring', 2)); // throttled, pending
  throttle.push(progress('done', 3)); // terminal → immediate, drops the pending frame
  assert.deepEqual(
    seen.map((p) => p.phase),
    ['transferring', 'done'],
  );
  clock.advance(10_000);
  assert.equal(seen.length, 2, 'a stale frame arrived after the terminal one');
  assert.equal(clock.pending(), 0, 'a timer was left armed after the terminal frame');
});

void test('one busy pair cannot starve another pair’s updates', () => {
  const clock = fakeClock();
  const seen: SyncProgress[] = [];
  const throttle = new ProgressThrottle({
    emit: (p) => seen.push(p),
    intervalMs: 250,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  throttle.push(progress('transferring', 1, 'busy'));
  throttle.push(progress('transferring', 2, 'busy'));
  throttle.push(progress('transferring', 1, 'quiet'));
  assert.deepEqual(
    seen.map((p) => p.pairId),
    ['busy', 'quiet'],
  );
});

void test('forget() drops a removed pair’s pending frame and timer', () => {
  const clock = fakeClock();
  const seen: SyncProgress[] = [];
  const throttle = new ProgressThrottle({
    emit: (p) => seen.push(p),
    intervalMs: 250,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  throttle.push(progress('transferring', 1));
  throttle.push(progress('transferring', 2));
  throttle.forget('p1');
  clock.advance(1_000);
  assert.equal(seen.length, 1);
  assert.equal(clock.pending(), 0);
});

void test('stop() cancels everything outstanding', () => {
  const clock = fakeClock();
  const seen: SyncProgress[] = [];
  const throttle = new ProgressThrottle({
    emit: (p) => seen.push(p),
    intervalMs: 250,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  throttle.push(progress('transferring', 1));
  throttle.push(progress('transferring', 2));
  throttle.stop();
  clock.advance(1_000);
  assert.equal(seen.length, 1);
  assert.equal(clock.pending(), 0);
});

void test('the coalescer runs once per interval no matter how many requests arrive', () => {
  const clock = fakeClock();
  let runs = 0;
  const coalescer = new Coalescer({
    run: () => {
      runs += 1;
    },
    intervalMs: 1_000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  for (let i = 0; i < 50; i += 1) coalescer.request();
  assert.equal(runs, 0, 'the coalescer must not run synchronously');
  clock.advance(1_000);
  assert.equal(runs, 1);
  coalescer.request();
  clock.advance(1_000);
  assert.equal(runs, 2);
  coalescer.stop();
  coalescer.request();
  clock.advance(5_000);
  assert.equal(runs, 2, 'a stopped coalescer must not run again');
});

void test('a throwing coalescer target is reported, not propagated', () => {
  const clock = fakeClock();
  const errors: unknown[] = [];
  const coalescer = new Coalescer({
    run: () => {
      throw new Error('nope');
    },
    intervalMs: 10,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onError: (err) => errors.push(err),
  });
  coalescer.request();
  assert.doesNotThrow(() => clock.advance(10));
  assert.equal(errors.length, 1);
});
