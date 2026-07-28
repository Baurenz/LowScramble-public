/**
 * Event fan-out helpers: what stands between a chatty engine and a GUI's render loop.
 *
 * `rclone --stats 500ms` on a busy transfer, multiplied by the pairs running concurrently, emits
 * far more `sync.progress` frames than any UI can paint — and every one of them is a JSON encode
 * plus a write to every SSE subscriber on every transport. {@link ProgressThrottle} coalesces them
 * to ~4/second **per pair** (so one busy pair can never starve another's updates) while
 * guaranteeing the two frames that actually matter always go out immediately:
 *
 *  - the **first** frame for a pair (the GUI must react to "it started" without a quarter-second
 *    lag), and
 *  - every **terminal** frame (`done`/`conflict`/`error`/`cancelled`) — a dropped terminal frame
 *    would leave a progress bar spinning forever.
 *
 * {@link Coalescer} is the same idea for the expensive, whole-daemon `status` snapshot: many
 * triggers, at most one rebuild per interval.
 */

import type { SyncPhase, SyncProgress } from '@lowscramble/ipc';

/** Phases after which no further progress will ever arrive for that job. */
export const TERMINAL_SYNC_PHASES: ReadonlySet<SyncPhase> = new Set<SyncPhase>([
  'done',
  'conflict',
  'error',
  'cancelled',
]);

export type Timer = ReturnType<typeof setTimeout>;

export interface ProgressThrottleOptions {
  emit: (progress: SyncProgress) => void;
  /** Minimum gap between two non-terminal frames for one pair. Default 250 ms (≈4/s). */
  intervalMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
}

interface PairState {
  lastEmittedAt: number;
  pending: SyncProgress | undefined;
  timer: Timer | undefined;
}

export class ProgressThrottle {
  readonly #emit: (progress: SyncProgress) => void;
  readonly #intervalMs: number;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => Timer;
  readonly #clearTimer: (timer: Timer) => void;
  readonly #pairs = new Map<string, PairState>();

  constructor(options: ProgressThrottleOptions) {
    this.#emit = options.emit;
    this.#intervalMs = Math.max(0, options.intervalMs ?? 250);
    this.#now = options.now ?? (() => Date.now());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  push(progress: SyncProgress): void {
    const key = progress.pairId;
    const state = this.#pairs.get(key);
    const now = this.#now();

    if (TERMINAL_SYNC_PHASES.has(progress.phase)) {
      // Terminal frames bypass the throttle entirely and drop anything still pending: a stale
      // "62 %" arriving after "done" is worse than no frame at all.
      this.#cancelTimer(state);
      this.#pairs.set(key, { lastEmittedAt: now, pending: undefined, timer: undefined });
      this.#emit(progress);
      return;
    }

    if (state === undefined || now - state.lastEmittedAt >= this.#intervalMs) {
      this.#cancelTimer(state);
      this.#pairs.set(key, { lastEmittedAt: now, pending: undefined, timer: undefined });
      this.#emit(progress);
      return;
    }

    state.pending = progress;
    if (state.timer === undefined) {
      const wait = Math.max(0, this.#intervalMs - (now - state.lastEmittedAt));
      state.timer = this.#setTimer(() => {
        this.#flushPair(key);
      }, wait);
    }
  }

  /** Emit any pending frame now (one pair, or all of them). */
  flush(pairId?: string): void {
    if (pairId !== undefined) {
      this.#flushPair(pairId);
      return;
    }
    for (const key of [...this.#pairs.keys()]) this.#flushPair(key);
  }

  /** Drop every timer and every pending frame — shutdown. */
  stop(): void {
    for (const state of this.#pairs.values()) this.#cancelTimer(state);
    this.#pairs.clear();
  }

  /** Forget a pair entirely (removed folder, deleted vault). */
  forget(pairId: string): void {
    const state = this.#pairs.get(pairId);
    this.#cancelTimer(state);
    this.#pairs.delete(pairId);
  }

  #flushPair(pairId: string): void {
    const state = this.#pairs.get(pairId);
    if (state === undefined) return;
    this.#cancelTimer(state);
    state.timer = undefined;
    const pending = state.pending;
    if (pending === undefined) return;
    state.pending = undefined;
    state.lastEmittedAt = this.#now();
    this.#emit(pending);
  }

  #cancelTimer(state: PairState | undefined): void {
    if (state?.timer !== undefined) {
      this.#clearTimer(state.timer);
      state.timer = undefined;
    }
  }
}

export interface CoalescerOptions {
  run: () => void | Promise<void>;
  /** At most one run per this many ms. Default 1000. */
  intervalMs?: number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  onError?: (err: unknown) => void;
}

/** Many requests in, at most one (trailing-edge) run per interval out. */
export class Coalescer {
  readonly #run: () => void | Promise<void>;
  readonly #intervalMs: number;
  readonly #setTimer: (fn: () => void, ms: number) => Timer;
  readonly #clearTimer: (timer: Timer) => void;
  readonly #onError: (err: unknown) => void;
  #timer: Timer | undefined;
  #stopped = false;

  constructor(options: CoalescerOptions) {
    this.#run = options.run;
    this.#intervalMs = Math.max(0, options.intervalMs ?? 1_000);
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
    this.#onError = options.onError ?? ((): void => undefined);
  }

  request(): void {
    if (this.#stopped || this.#timer !== undefined) return;
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined;
      try {
        const result = this.#run();
        if (result instanceof Promise) result.catch((err: unknown) => this.#onError(err));
      } catch (err) {
        this.#onError(err);
      }
    }, this.#intervalMs);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) {
      this.#clearTimer(this.#timer);
      this.#timer = undefined;
    }
  }
}
