/**
 * Timing primitives for event-triggered sync: an injectable clock, a quiet-window/max-wait
 * debouncer, and capped exponential backoff with jitter. All pure, all driven by an injected clock
 * so tests advance time by hand instead of sleeping.
 */

export type TimerHandle = { readonly __timer?: never } | object | number;

export interface EventClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
}

/** The real clock. Timers are `unref`'d: an armed debounce must never keep the daemon alive. */
export const systemClock: EventClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
  setInterval: (fn, ms) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return t;
  },
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

export interface DebouncerOptions<R> {
  /** Fire once nothing new arrived for this long. */
  quietMs: number;
  /** ...but never later than this after the FIRST push of a burst. */
  maxWaitMs: number;
  clock: EventClock;
  fire: (reasons: R[]) => void;
}

/**
 * Quiet-window debounce with a hard ceiling: a burst of pushes fires once, `quietMs` after the last
 * push, but never more than `maxWaitMs` after the first — so a folder that is written to
 * continuously (a long copy) still syncs every `maxWaitMs` instead of never.
 *
 * Reasons are accumulated, de-duplicated and handed to `fire` in first-seen order.
 */
export class Debouncer<R> {
  readonly #opts: DebouncerOptions<R>;
  #firstAt: number | undefined;
  #timer: TimerHandle | undefined;
  #reasons: R[] = [];

  constructor(options: DebouncerOptions<R>) {
    this.#opts = options;
  }

  get pending(): boolean {
    return this.#firstAt !== undefined;
  }

  push(reason: R): void {
    const now = this.#opts.clock.now();
    if (this.#firstAt === undefined) this.#firstAt = now;
    if (!this.#reasons.includes(reason)) this.#reasons.push(reason);
    const due = Math.min(now + this.#opts.quietMs, this.#firstAt + this.#opts.maxWaitMs);
    if (this.#timer !== undefined) this.#opts.clock.clearTimeout(this.#timer);
    this.#timer = this.#opts.clock.setTimeout(() => this.flush(), Math.max(0, due - now));
  }

  /** Take whatever is pending WITHOUT firing (the caller folds it into a run it starts itself). */
  take(): R[] {
    const reasons = this.#reasons;
    this.cancel();
    return reasons;
  }

  flush(): void {
    if (this.#firstAt === undefined) return;
    const reasons = this.take();
    this.#opts.fire(reasons);
  }

  cancel(): void {
    if (this.#timer !== undefined) this.#opts.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#firstAt = undefined;
    this.#reasons = [];
  }
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  factor?: number;
  /** 0..1 — each delay is reduced by up to this fraction, at random. Default 0.2. */
  jitter?: number;
  random?: () => number;
}

/**
 * Capped exponential backoff: base, base·f, base·f², … up to `maxMs`, each shaved by a random
 * fraction (≤ `jitter`) so several pairs that lost the same host do not reconnect in lock-step.
 * Jitter only ever SHORTENS a delay, so the cap holds exactly.
 */
export class Backoff {
  readonly #base: number;
  readonly #max: number;
  readonly #factor: number;
  readonly #jitter: number;
  readonly #random: () => number;
  #attempt = 0;

  constructor(options: BackoffOptions = {}) {
    this.#base = options.baseMs ?? 1_000;
    this.#max = options.maxMs ?? 5 * 60_000;
    this.#factor = options.factor ?? 2;
    this.#jitter = Math.min(1, Math.max(0, options.jitter ?? 0.2));
    this.#random = options.random ?? Math.random;
  }

  get attempts(): number {
    return this.#attempt;
  }

  next(): number {
    const raw = Math.min(this.#max, this.#base * Math.pow(this.#factor, this.#attempt));
    this.#attempt++;
    return Math.round(raw * (1 - this.#jitter * this.#random()));
  }

  reset(): void {
    this.#attempt = 0;
  }
}
