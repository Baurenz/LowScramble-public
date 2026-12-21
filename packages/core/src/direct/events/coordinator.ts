/**
 * Per-pair trigger coordination: debounce, in-flight collapse, and the after-change throttle.
 *
 * In-flight collapse: while a job for the pair runs (started by us, the scheduler or a user), any
 * trigger only sets ONE dirty flag. When that job ends, exactly one more run starts if the flag was
 * set. That also absorbs the pair's own local writes: the rerun is a no-op that writes nothing, so
 * the loop converges after one extra run instead of feeding itself.
 */

import { Debouncer, type EventClock, type TimerHandle } from './timing.js';

/** Why a run was started — surfaced verbatim in the activity log. */
export type EventSyncReason =
  | 'startup'
  | 'config'
  | 'local-change'
  | 'watcher-restart'
  | 'hint'
  | 'reconnect'
  | 'resume'
  | 'follow-up';

export const EVENT_REASON_LABEL: Readonly<Record<EventSyncReason, string>> = {
  startup: 'daemon start',
  config: 'event settings changed',
  'local-change': 'local change',
  'watcher-restart': 'watcher restarted',
  hint: 'hint',
  reconnect: 'reconnect',
  resume: 'resume from sleep',
  'follow-up': 'changes during the last run',
};

export function describeReasons(reasons: readonly EventSyncReason[]): string {
  return reasons.map((r) => EVENT_REASON_LABEL[r]).join(', ');
}

/**
 * What a launch did. `'busy'` = a job appeared between the trigger's check and the launch (the
 * launcher awaits I/O first), so this trigger must ride on that job's end like any other in-flight
 * trigger — dropping it would leave the change waiting for the safety interval.
 */
export type PairLaunchResult = void | 'started' | 'skipped' | 'busy';

export interface PairTriggerOptions {
  clock: EventClock;
  /** Default 5 s. */
  quietMs?: number;
  /** Default 60 s. */
  maxWaitMs?: number;
  /** After the Nth failed run in a row, triggers wait base·2^(N-1) (capped) before the next one. */
  failureBackoffBaseMs?: number;
  /** Default 30 min. */
  failureBackoffMaxMs?: number;
  /**
   * Minimum time between two event-launched run STARTS, on every path including the follow-up.
   * A producer publishing hints back to back must not turn into back-to-back bisyncs. Default 30 s.
   */
  minLaunchGapMs?: number;
  /** True while ANY job (ours, scheduled, manual) for the pair is queued or running. */
  isBusy: () => boolean;
  /** Start one run. May reject; a rejection is reported, never retried here. */
  launch: (reasons: EventSyncReason[]) => Promise<PairLaunchResult> | PairLaunchResult;
  onError?: (err: unknown) => void;
}

export class PairTrigger {
  readonly #opts: PairTriggerOptions;
  readonly #debouncer: Debouncer<EventSyncReason>;
  readonly #later = new Set<TimerHandle>();
  #dirty = false;
  #dirtyReasons: EventSyncReason[] = [];
  #stopped = false;
  #failures = 0;
  #lastFailureAt = 0;
  #lastStartAt: number | undefined;
  #deferTimer: TimerHandle | undefined;
  #deferredReasons: EventSyncReason[] = [];

  constructor(options: PairTriggerOptions) {
    this.#opts = options;
    this.#debouncer = new Debouncer<EventSyncReason>({
      quietMs: options.quietMs ?? 5_000,
      maxWaitMs: options.maxWaitMs ?? 60_000,
      clock: options.clock,
      fire: (reasons) => this.#fire(reasons),
    });
  }

  get dirty(): boolean {
    return this.#dirty;
  }

  trigger(reason: EventSyncReason): void {
    if (this.#stopped) return;
    this.#debouncer.push(reason);
  }

  /** `trigger()` after `delayMs` — used to stagger the start-up reconcile across pairs. */
  triggerLater(reason: EventSyncReason, delayMs: number): void {
    if (this.#stopped) return;
    if (delayMs <= 0) {
      this.trigger(reason);
      return;
    }
    const handle = this.#opts.clock.setTimeout(() => {
      this.#later.delete(handle);
      this.trigger(reason);
    }, delayMs);
    this.#later.add(handle);
  }

  /**
   * A job for this pair ended (any source). Feeds the failure backoff, then runs the one queued
   * follow-up, if any. A cancelled job is neither a success nor a failure — and it starts no
   * follow-up: a Stop press must stop, not immediately start the next run.
   */
  jobFinished(outcome: { ok: boolean; cancelled?: boolean } = { ok: true }): void {
    if (this.#stopped) return;
    if (outcome.cancelled === true) {
      this.#dirty = false;
      this.#dirtyReasons = [];
      return;
    }
    if (outcome.ok) {
      this.#failures = 0;
    } else {
      this.#failures++;
      this.#lastFailureAt = this.#opts.clock.now();
    }
    this.#followUp();
  }

  #followUp(): void {
    if (this.#stopped || !this.#dirty) return;
    if (this.#opts.isBusy()) return; // another job already took over; we will hear when it ends
    // Fold anything still debouncing into this one run rather than starting a second shortly after.
    const reasons = mergeReasons(['follow-up'], this.#dirtyReasons, this.#debouncer.take());
    this.#dirty = false;
    this.#dirtyReasons = [];
    this.#gate(reasons);
  }

  stop(): void {
    this.#stopped = true;
    this.#debouncer.cancel();
    for (const h of this.#later) this.#opts.clock.clearTimeout(h);
    this.#later.clear();
    if (this.#deferTimer !== undefined) this.#opts.clock.clearTimeout(this.#deferTimer);
    this.#deferTimer = undefined;
    this.#deferredReasons = [];
    this.#dirty = false;
    this.#dirtyReasons = [];
  }

  #fire(reasons: EventSyncReason[]): void {
    if (this.#stopped) return;
    if (this.#opts.isBusy()) {
      this.#markDirty(reasons);
      return;
    }
    this.#gate(reasons);
  }

  #markDirty(reasons: readonly EventSyncReason[]): void {
    this.#dirty = true;
    this.#dirtyReasons = mergeReasons(this.#dirtyReasons, reasons);
  }

  /**
   * The two launch gates — deferred, never dropped (one timer replays the merged reasons):
   *  - a minimum gap between run starts (`minLaunchGapMs`), on every path incl. the follow-up;
   *  - the failure backoff. Event-started runs never pass through `Scheduler`, so its backoff and
   *    parking do not see them; without this, an unreachable far end plus a busy folder would mean
   *    one failing run per debounce window, forever.
   */
  #gate(reasons: EventSyncReason[]): void {
    let readyAt = 0;
    if (this.#lastStartAt !== undefined) readyAt = this.#lastStartAt + (this.#opts.minLaunchGapMs ?? 30_000);
    if (this.#failures > 0) {
      const base = this.#opts.failureBackoffBaseMs ?? 30_000;
      const max = this.#opts.failureBackoffMaxMs ?? 30 * 60_000;
      const wait = Math.min(max, base * Math.pow(2, this.#failures - 1));
      readyAt = Math.max(readyAt, this.#lastFailureAt + wait);
    }
    const now = this.#opts.clock.now();
    if (now < readyAt) {
      this.#deferredReasons = mergeReasons(this.#deferredReasons, reasons);
      if (this.#deferTimer === undefined) {
        this.#deferTimer = this.#opts.clock.setTimeout(() => {
          this.#deferTimer = undefined;
          const pending = this.#deferredReasons;
          this.#deferredReasons = [];
          this.#fire(pending);
        }, readyAt - now);
      }
      return;
    }
    this.#launch(reasons);
  }

  #launch(reasons: EventSyncReason[]): void {
    const onResult = (result: PairLaunchResult): void => {
      if (result !== 'busy' || this.#stopped) return;
      this.#markDirty(reasons);
      // The job that beat us may already be over — then nobody would call jobFinished for it.
      if (!this.#opts.isBusy()) this.#followUp();
    };
    // Recorded at the ATTEMPT, before the launcher's own awaits, so two attempts can never both
    // pass the gap while the first is still deciding.
    this.#lastStartAt = this.#opts.clock.now();
    try {
      const out = this.#opts.launch(reasons);
      if (out instanceof Promise) {
        out.then(onResult, (err: unknown) => this.#opts.onError?.(err));
      } else {
        onResult(out);
      }
    } catch (err) {
      this.#opts.onError?.(err);
    }
  }
}

function mergeReasons(...lists: readonly (readonly EventSyncReason[])[]): EventSyncReason[] {
  const out: EventSyncReason[] = [];
  for (const list of lists) for (const r of list) if (!out.includes(r)) out.push(r);
  return out;
}

export interface AfterChangeThrottleOptions {
  clock: EventClock;
  /** At most one start per this window. Default 10 s. */
  minIntervalMs?: number;
  /**
   * Run the hook once. Must settle; its failure is the caller's to log. Never retried here. The
   * signal aborts when the throttle is stopped — the hook must then kill its child.
   */
  run: (signal: AbortSignal) => Promise<void>;
  onError?: (err: unknown) => void;
}

/**
 * At most one hook start per `minIntervalMs`, never two at once. A request that arrives while one
 * runs, or inside the window, is remembered ONCE and served when allowed — a burst of ten changed
 * runs becomes one or two hook calls. A failed hook is not retried: the next real change asks again.
 */
export class AfterChangeThrottle {
  readonly #opts: AfterChangeThrottleOptions;
  readonly #minIntervalMs: number;
  #running = false;
  #pending = false;
  #lastStartAt: number | undefined;
  #timer: TimerHandle | undefined;
  #stopped = false;
  #inFlight: AbortController | undefined;

  constructor(options: AfterChangeThrottleOptions) {
    this.#opts = options;
    this.#minIntervalMs = options.minIntervalMs ?? 10_000;
  }

  request(): void {
    if (this.#stopped) return;
    this.#pending = true;
    this.#pump();
  }

  stop(): void {
    this.#stopped = true;
    this.#pending = false;
    if (this.#timer !== undefined) this.#opts.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
    // Kill an in-flight hook rather than leave an ssh child nobody owns any more.
    this.#inFlight?.abort();
  }

  #pump(): void {
    if (this.#stopped || !this.#pending || this.#running || this.#timer !== undefined) return;
    const now = this.#opts.clock.now();
    if (this.#lastStartAt !== undefined && now - this.#lastStartAt < this.#minIntervalMs) {
      this.#timer = this.#opts.clock.setTimeout(() => {
        this.#timer = undefined;
        this.#pump();
      }, this.#lastStartAt + this.#minIntervalMs - now);
      return;
    }
    this.#pending = false;
    this.#running = true;
    this.#lastStartAt = now;
    const controller = new AbortController();
    this.#inFlight = controller;
    let p: Promise<void>;
    try {
      p = this.#opts.run(controller.signal);
    } catch (err) {
      p = Promise.reject(err);
    }
    p.catch((err: unknown) => this.#opts.onError?.(err)).finally(() => {
      if (this.#inFlight === controller) this.#inFlight = undefined;
      this.#running = false;
      this.#pump();
    });
  }
}

export interface WakeDetectorOptions {
  clock: EventClock;
  /** Default 10 s. */
  intervalMs?: number;
  /** A tick later than `intervalMs + thresholdMs` means the machine slept. Default 30 s. */
  thresholdMs?: number;
  onWake: (gapMs: number) => void;
  /** Called on every tick (after `onWake`, if any) — a cheap periodic hook for re-evaluation. */
  onTick?: () => void;
}

/**
 * Resume-from-sleep detection without OS hooks: a timer that ticks every `intervalMs` sees the
 * wall clock jump when the machine was suspended in between.
 */
export class WakeDetector {
  readonly #opts: WakeDetectorOptions;
  readonly #intervalMs: number;
  readonly #thresholdMs: number;
  #timer: TimerHandle | undefined;
  #last = 0;

  constructor(options: WakeDetectorOptions) {
    this.#opts = options;
    this.#intervalMs = options.intervalMs ?? 10_000;
    this.#thresholdMs = options.thresholdMs ?? 30_000;
  }

  start(): void {
    if (this.#timer !== undefined) return;
    this.#last = this.#opts.clock.now();
    this.#timer = this.#opts.clock.setInterval(() => this.tick(), this.#intervalMs);
  }

  /** Exposed for tests. */
  tick(): void {
    const now = this.#opts.clock.now();
    const gap = now - this.#last;
    this.#last = now;
    if (gap > this.#intervalMs + this.#thresholdMs) this.#opts.onWake(gap);
    this.#opts.onTick?.();
  }

  stop(): void {
    if (this.#timer !== undefined) this.#opts.clock.clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
