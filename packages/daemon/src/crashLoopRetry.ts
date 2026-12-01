/**
 * One slow second chance for a crash-looped supervised process — the Scramble WebDAV bridge or
 * `rclone rcd`.
 *
 * `SupervisedProcess`'s crash-loop breaker is a manual-reset trip: once it fires, nothing starts
 * the child again until a human presses "Restart bridge" or restarts the daemon. Most crash loops
 * are a transient cause though (a rebooted dependency, a briefly unreadable state file, an OS
 * update half-applied at boot), so the daemon arms this timer when a breaker trips and gives the
 * process ONE retry per slot.
 *
 * ## Why this can never become a tight loop
 *
 * The timer is one-shot and the next slot is armed only by a *fresh* `crash-loop` event: a retry
 * that fails starts a child that dies again, and only when that new death re-trips the breaker does
 * the daemon re-arm. Two attempts are therefore always separated by one full `intervalMs` slot plus
 * however long the retried child takes to die — and a retry whose start throws without spawning
 * (e.g. the bridge password vanished) is deliberately NOT re-armed here, because that needs a
 * human, and 15-minute retries must not mask it.
 *
 * The owner (the daemon) disarms on any healthy condition and on shutdown; this class only owns
 * the slot bookkeeping. Everything is injectable so tests drive slots by hand.
 */

import type { transport as coreTransport } from '@lowscramble/core';

/** Default slot between retry attempts: 15 minutes. See the module doc for why it is a constant. */
export const CRASH_LOOP_RETRY_INTERVAL_MS = 15 * 60 * 1_000;

export interface CrashLoopRetryOptions {
  /** Slot between attempts. Default {@link CRASH_LOOP_RETRY_INTERVAL_MS}. */
  intervalMs?: number;
  /** Called when a slot fires. Receives the 1-based attempt number. Must not throw synchronously. */
  onFire: (attempt: number) => void;
  /** Injectable timer so tests can drive slots by hand. Default `setTimeout`. */
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (handle: NodeJS.Timeout) => void;
}

export class CrashLoopRetry {
  readonly #intervalMs: number;
  readonly #onFire: (attempt: number) => void;
  readonly #setTimer: (fn: () => void, ms: number) => NodeJS.Timeout;
  readonly #clearTimer: (handle: NodeJS.Timeout) => void;

  #timer: NodeJS.Timeout | null = null;
  #attempts = 0;

  constructor(options: CrashLoopRetryOptions) {
    this.#intervalMs = options.intervalMs ?? CRASH_LOOP_RETRY_INTERVAL_MS;
    this.#onFire = options.onFire;
    this.#setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  /** True while a slot is pending. */
  get armed(): boolean {
    return this.#timer !== null;
  }

  /** How many slots have fired (i.e. how many retry attempts have been made). */
  get attempts(): number {
    return this.#attempts;
  }

  /**
   * Arm the next slot. Idempotent — arming while already armed is a no-op, so a duplicate
   * `crash-loop` event can never stack two timers. Never fires sooner than one full interval after
   * the most recent arm.
   */
  arm(): void {
    if (this.#timer !== null) return;
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      this.#attempts += 1;
      this.#onFire(this.#attempts);
    }, this.#intervalMs);
    this.#timer.unref?.();
  }

  /** Cancel a pending slot, if any. */
  disarm(): void {
    if (this.#timer !== null) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
  }
}

/**
 * Bridge conditions under which a crash-loop retry must NOT run: none of them is a crash loop, and
 * replacing the process cannot fix any of them. `logged-out` and `auth-failed` are user-actionable
 * by design (restarting a sessionless bridge just reprints "Not logged in"; a 401 is a credential
 * mismatch the child will reproduce identically), and `upstream-down` means the bridge is fine —
 * Scramble's own API is not answering, so a fresh child gets the same 5xx.
 */
export function bridgeRetryBlocked(condition: coreTransport.BridgeCondition): boolean {
  return condition === 'logged-out' || condition === 'auth-failed' || condition === 'upstream-down';
}
