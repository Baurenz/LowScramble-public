/**
 * Decides *when* pairs sync. It never decides *how* — that is entirely {@link SyncEngine}'s job,
 * and in particular the scheduler can never reach `resync()`.
 *
 * ## Behaviour
 *
 * - Per-vault `VaultSchedule.intervalSeconds`; `0`/`undefined` means manual-only.
 * - Honours `DeviceSettings.autoSyncEnabled` and each pair's `enabled` flag, re-read on every tick
 *   so a settings change takes effect without a restart.
 * - **Jitter.** Each pair's next due time is spread by ±`jitterRatio`, so twenty pairs configured
 *   with the same interval do not all fire in the same second, saturate the bridge, and time out
 *   together.
 * - **Never stampedes a busy pair.** A tick that finds the pair's previous job still queued or
 *   running skips it and re-arms; it does not queue a second one (the engine would coalesce it
 *   anyway, but the scheduler must not depend on that).
 * - **Backoff.** Consecutive failures push the next attempt out exponentially, capped. A pair that
 *   fails because it `needsResync` is parked entirely: retrying is pointless (only an explicit user
 *   resync clears it) and each attempt costs a full listing of both sides.
 * - **Give-up.** After `maxConsecutiveFailures` the pair is parked too, even when rclone called the
 *   error retryable. Verified against rclone v1.74.4: when Path2 lists empty (unmounted NAS,
 *   bridge down, vault emptied) bisync raises a critical error that `--resilient` downgrades to
 *   `Bisync aborted. Error is retryable without --resync` — and it then fails *identically on every
 *   later run*, including after Path2 comes back. Without a cap that pair retries a full two-sided
 *   listing every hour forever while the GUI keeps reporting "can simply be retried". Parking stops
 *   the churn and gives the user one honest signal; `reset()` resumes it.
 * - **A quota wall is a clock, not a fault.** `quota-exceeded` gets its own path that neither backs
 *   off nor consumes the give-up budget. Treating it as an ordinary failure was actively harmful:
 *   backoff reaches its hourly ceiling and parks the pair after ~4 h, while the quota it is waiting
 *   on does not move for 24 h — so the pair was guaranteed to still be parked when the quota
 *   reopened, and would sit there until someone noticed. Instead the pair is paused until
 *   `quotaResumeAt()` and resumes by itself. (Found live 2026-07-27 on a 113 GB first sync, which
 *   is 1.6 days of quota and therefore *certain* to hit the wall.)
 * - **A Scramble outage is a clock too.** While `upstreamDown()` is true nothing is launched, and a
 *   run that fails anyway does not consume the give-up budget. Without this a 4 h 40 min outage
 *   (2026-10-21) parked a folder after 8 failures, and it stayed parked after Scramble recovered.
 * - **Being signed out is a clock too.** While `signedOut()` is true (the bridge reports
 *   `logged-out`) nothing is launched and nothing is counted, exactly like an outage — without a
 *   Scramble session the bridge is down *by design*, so every run is a certain failure, and parking
 *   a pair over it only produced "a human must act" for a problem the user had already acted on by
 *   logging in. The clock has a hands-free end, though: unlike an outage, {@link resumeAfterSignedOut}
 *   (called on a successful login) puts pairs whose last failure happened while signed out back on
 *   their ordinary schedule. `auth-failed` deliberately does NOT map here — a wrong bridge password
 *   is a fault, not a clock, and keeps the ordinary backoff/parking behaviour.
 *
 * ## Time
 *
 * Everything runs off an injected clock and an injected timer, so the tests exercise real schedules
 * — a week of ticks in a millisecond — instead of sleeping.
 */

import { uploadPriorityRank } from '../vaults/types.js';
import type { FolderPair } from '../vaults/types.js';
import type { SyncEngine } from './SyncEngine.js';
import type { SyncJobResult, SyncTrigger } from './types.js';

/**
 * What a scheduled launch of one pair should do, as decided by the daemon.
 *
 * Three states rather than an optional number, because "no cap" and "cap of nothing" must never be
 * expressible as the same value. `buildBackupArgs` throws on a non-positive `--max-transfer`, which
 * settles as a `precondition` failure, which takes the ordinary backoff path — so a staged pair
 * whose allowance happened to be spent would park itself after eight days of behaving *correctly*.
 * `skip` says "not now, and that is fine", which is a different thing from every failure kind.
 */
export type StagedLaunch =
  /** Run it whole, the ordinary case. */
  | { kind: 'uncapped' }
  /** Run it under `--max-transfer`. `budgetBytes` is always positive. */
  | { kind: 'capped'; budgetBytes: number }
  /** Do not run it at all right now; if `until` is set, the pair is paused until then. */
  | { kind: 'skip'; until?: number };

/** One vault's schedulable state, as the scheduler needs it. */
export interface ScheduledVault {
  vaultId: string;
  /** `VaultSchedule.intervalSeconds`. `0`/`undefined` = manual only. */
  intervalSeconds?: number;
  /** Pairs configured on THIS device. Disabled ones are skipped, not filtered out by the caller. */
  pairs: FolderPair[];
  /** False for a locked or ciphertext-only vault — its pairs are skipped without counting as a failure. */
  unlocked: boolean;
}

/** Snapshot of everything the scheduler needs, re-read on every tick. */
export interface SchedulerPlan {
  /** `DeviceSettings.autoSyncEnabled`. When false, only `syncNow()` runs anything. */
  autoSyncEnabled: boolean;
  vaults: ScheduledVault[];
}

export interface SchedulerOptions {
  engine: SyncEngine;
  /** Re-read on every tick — never cached, so settings changes land immediately. */
  plan: () => SchedulerPlan | Promise<SchedulerPlan>;
  /** How often due times are evaluated. Default 5_000. */
  tickMs?: number;
  /** Spread applied to every scheduled due time, 0..1. Default 0.15. */
  jitterRatio?: number;
  /** Injectable RNG for the jitter. Default `Math.random`. */
  random?: () => number;
  /** Multiplier applied per consecutive failure. Default 2. */
  backoffFactor?: number;
  /** Ceiling for a backed-off interval, in seconds. Default 3600. */
  maxBackoffSeconds?: number;
  /**
   * Consecutive failures after which the pair is parked instead of retried forever. Default 8
   * (≈ the point where backoff has already reached the hourly ceiling). `0` disables parking.
   */
  maxConsecutiveFailures?: number;
  /**
   * When a pair that hit the daily upload quota may try again.
   *
   * The daemon wires this to `UploadLedger.nextResetAt()`, which knows the real moment the rolling
   * window reopens. The default — one hour — is the honest fallback for a scheduler with no ledger:
   * a retry costs a listing, not a day, and the pair un-pauses on its own either way. Deliberately
   * injected rather than computed here, because the scheduler must not learn about byte
   * accounting.
   */
  quotaResumeAt?: (now: number) => number;
  /**
   * Whether this pair currently runs whole, capped, or not at all. Default: always `uncapped`.
   *
   * The daemon answers `capped` only for a pair in `QuotaHoldStore`'s staged set, which nothing but
   * an explicit `sync.decide` writes — so every capped run traces back to a recorded human choice,
   * and the scheduler stays ignorant of bytes, ledgers and ceilings. It asks a question and obeys
   * the answer.
   */
  stagedBudgetFor?: (pair: FolderPair, vaultId: string) => StagedLaunch;
  /**
   * Whether Scramble's own API is known to be down right now. Default: never.
   *
   * While true, due pairs are not launched (each would pay for a doomed rclone start and a "sync
   * failed" notification) and a run that still fails is **not counted** against
   * {@link maxConsecutiveFailures}. The daemon answers it from the bridge's `upstream-down`
   * condition, so the scheduler stays ignorant of probes and bridges.
   */
  upstreamDown?: () => boolean;
  /**
   * Whether the Scramble session is known to be gone right now. Default: never.
   *
   * Same contract as {@link upstreamDown} — while true, due pairs are not launched (each would pay
   * for a doomed rclone start and a "sync failed" notification) and a run that still fails is
   * **not counted** against {@link maxConsecutiveFailures}. The daemon answers it from the bridge's
   * `logged-out` condition and nothing else: `auth-failed` (a wrong bridge password) is a real
   * fault and must keep the ordinary failure path. Pairs that fail on this path are marked so
   * {@link resumeAfterSignedOut} can forgive them once the user logs in.
   */
  signedOut?: () => boolean;
  /** How long a pair waits before the next look while the upstream is down or the session is gone. Default 60 (seconds). */
  upstreamRetrySeconds?: number;
  now?: () => number;
  /** Injectable timer so tests can drive ticks by hand. */
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (handle: NodeJS.Timeout) => void;
  /** Called when a scheduled run throws outright (never for a failed sync). */
  onError?: (err: unknown) => void;
}

interface PairState {
  /** Epoch ms; the pair is eligible once `now >= dueAt`. */
  dueAt: number;
  consecutiveFailures: number;
  /** Set when the pair needs an explicit user resync — no amount of retrying will fix that. */
  parked: boolean;
  /**
   * Epoch ms the daily upload quota is expected to admit work again.
   *
   * Distinct from `parked` on purpose: parked means "a human has to do something", this means
   * "nothing is wrong, come back later". Conflating them would put a false problem in the GUI and,
   * worse, would need a manual reset to clear something that clears itself.
   */
  quotaPausedUntil?: number;
  /**
   * The last run was declined as `quota-plan-required` and the user has not chosen what to do.
   *
   * A third state, deliberately neither of the other two: `parked` would claim something is broken
   * and `quotaPausedUntil` would promise it resumes on its own. Neither is true — nothing is wrong,
   * and nothing will happen until a human decides. Cleared by {@link Scheduler.reset}.
   */
  awaitingDecision?: boolean;
  /**
   * Epoch ms after which the `awaitingDecision` skip is lifted for exactly **one** estimate.
   *
   * The bound exists because the decision may have been overtaken by events — the user deletes
   * 60 GB and the folder now fits. One dry-run listing per rolling window costs time, not quota.
   */
  awaitingDecisionRecheckAt?: number;
  /**
   * The pair's most recent ordinary failure happened while `signedOut()` was true.
   *
   * Set only on that path, and only when the pair is not already parked — a real park (needs-resync,
   * give-up from genuine failures) is never overwritten by a clock. Every other outcome clears it,
   * because only an outstanding signed-out failure may be forgiven by {@link resumeAfterSignedOut}:
   * e.g. a pair that later refused as `quota-plan-required` is waiting on a human decision that a
   * login must not silently discard.
   */
  failedWhileSignedOut?: boolean;
}

export class Scheduler {
  readonly #engine: SyncEngine;
  readonly #plan: () => SchedulerPlan | Promise<SchedulerPlan>;
  readonly #tickMs: number;
  readonly #jitterRatio: number;
  readonly #random: () => number;
  readonly #backoffFactor: number;
  readonly #maxBackoffSeconds: number;
  readonly #maxConsecutiveFailures: number;
  readonly #quotaResumeAt: (now: number) => number;
  readonly #stagedBudgetFor: (pair: FolderPair, vaultId: string) => StagedLaunch;
  readonly #upstreamDown: () => boolean;
  readonly #signedOut: () => boolean;
  readonly #upstreamRetryMs: number;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => NodeJS.Timeout;
  readonly #clearTimer: (handle: NodeJS.Timeout) => void;
  readonly #onError: (err: unknown) => void;

  #state = new Map<string, PairState>();
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #tickInFlight = false;

  constructor(options: SchedulerOptions) {
    this.#engine = options.engine;
    this.#plan = options.plan;
    this.#tickMs = options.tickMs ?? 5_000;
    this.#jitterRatio = clamp01(options.jitterRatio ?? 0.15);
    this.#random = options.random ?? Math.random;
    this.#backoffFactor = options.backoffFactor ?? 2;
    this.#maxBackoffSeconds = options.maxBackoffSeconds ?? 3_600;
    this.#maxConsecutiveFailures = options.maxConsecutiveFailures ?? 8;
    this.#quotaResumeAt = options.quotaResumeAt ?? ((now) => now + 3_600_000);
    this.#stagedBudgetFor = options.stagedBudgetFor ?? ((): StagedLaunch => ({ kind: 'uncapped' }));
    this.#upstreamDown = options.upstreamDown ?? ((): boolean => false);
    this.#signedOut = options.signedOut ?? ((): boolean => false);
    this.#upstreamRetryMs = Math.max(1, options.upstreamRetrySeconds ?? 60) * 1_000;
    this.#now = options.now ?? (() => Date.now());
    this.#setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
    this.#onError = options.onError ?? ((): void => undefined);
  }

  get isRunning(): boolean {
    return this.#running;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#arm();
  }

  stop(): void {
    this.#running = false;
    if (this.#timer !== null) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
  }

  /** When the pair is next eligible, or `undefined` if it has never been scheduled. */
  dueAt(pairId: string): number | undefined {
    return this.#state.get(pairId)?.dueAt;
  }

  /** True when repeated failure or a `needs-resync` has parked the pair. */
  isParked(pairId: string): boolean {
    return this.#state.get(pairId)?.parked === true;
  }

  /**
   * Epoch ms this pair is waiting for the upload quota to reopen, or `undefined` if it is not.
   *
   * Exists so the GUI can say "paused until 04:00, resumes on its own" instead of the "failed"
   * that a quota wall used to produce. A paused pair is **not** {@link isParked} — nothing is
   * wrong with it and nobody has to do anything.
   */
  quotaPausedUntil(pairId: string): number | undefined {
    return this.#state.get(pairId)?.quotaPausedUntil;
  }

  /**
   * True when the pair's last run was refused as `quota-plan-required` and is waiting on the user.
   *
   * Distinct from both {@link isParked} ("we gave up") and {@link quotaPausedUntil} ("comes back by
   * itself"): this one needs a person, but nothing is broken. The last result's `plan` carries the
   * numbers the decision needs.
   */
  awaitingDecision(pairId: string): boolean {
    return this.#state.get(pairId)?.awaitingDecision === true;
  }

  /**
   * Clear a pair's backoff/parked state — call after the user resyncs or fixes the underlying
   * problem, so the next tick tries it again immediately.
   */
  reset(pairId: string): void {
    this.#state.delete(pairId);
  }

  /**
   * Resume pairs whose last failure happened while `signedOut()` was true — the daemon calls this
   * once after a successful login, so folders that took failures during a signed-out stretch pick
   * up their ordinary schedule by themselves instead of sitting on a backoff (or a park) earned by
   * a missing session.
   *
   * Deliberately narrow: only the transient failure count is cleared, and only for pairs marked by
   * the signed-out path. A pair parked for a reason of its own — a `needs-resync`, a give-up from
   * genuine failures — never carries the marker (those outcomes clear it, and the marker is not set
   * on parked pairs), so it stays parked: a login is not a resync. The due time is left where the
   * signed-out re-arm put it (one `upstreamRetrySeconds` look-ahead), so the pair launches within
   * about a minute of the login rather than a whole schedule interval out.
   */
  resumeAfterSignedOut(): void {
    for (const state of this.#state.values()) {
      if (state.failedWhileSignedOut !== true || state.parked) continue;
      delete state.failedWhileSignedOut;
      state.consecutiveFailures = 0;
    }
  }

  /**
   * Mark a pair as waiting on a human decision, creating its state if the scheduler has never seen
   * it.
   *
   * **Creating the state matters more than it looks.** `#applyResult` — the only other writer of
   * this flag — runs solely from `#launch`, i.e. only for runs the *scheduler* started. A manual
   * "Sync now" goes straight to the engine, so a refusal there set nothing at all: the flag was
   * false at exactly the moment someone was standing at the screen waiting to be asked.
   *
   * @param recheckAt epoch ms after which the pair earns exactly one fresh estimate. Without a
   * bound the skip below would suppress every future run forever — so a user who deletes 60 GB to
   * make the folder fit would never be found out about, because the estimate that would notice is
   * the very thing being skipped.
   */
  markAwaitingDecision(pairId: string, recheckAt?: number): void {
    const state = this.#ensureState(pairId);
    state.awaitingDecision = true;
    delete state.quotaPausedUntil;
    if (recheckAt !== undefined) state.awaitingDecisionRecheckAt = recheckAt;
    else delete state.awaitingDecisionRecheckAt;
  }

  /** Lift an `awaitingDecision` skip without touching anything else about the pair. */
  clearAwaitingDecision(pairId: string): void {
    const state = this.#state.get(pairId);
    if (state === undefined) return;
    delete state.awaitingDecision;
    delete state.awaitingDecisionRecheckAt;
  }

  /**
   * Pause a pair until `until`, creating its state if absent.
   *
   * Clears `awaitingDecision` deliberately: `tick` tests that flag *before* the pause, so a pair
   * left carrying both would skip forever and the wait would never fire.
   */
  pauseUntil(pairId: string, until: number): void {
    const state = this.#ensureState(pairId);
    delete state.awaitingDecision;
    delete state.awaitingDecisionRecheckAt;
    state.quotaPausedUntil = until;
    state.dueAt = Math.max(state.dueAt, until);
  }

  #ensureState(pairId: string): PairState {
    const existing = this.#state.get(pairId);
    if (existing !== undefined) return existing;
    const created: PairState = { dueAt: this.#now(), consecutiveFailures: 0, parked: false };
    this.#state.set(pairId, created);
    return created;
  }

  /**
   * Run now, ignoring due times. `pairId` omitted = every enabled pair of the vault.
   *
   * Still goes through the engine's queue, so a pair that is already syncing is not started twice.
   * Deliberately cannot start a resync.
   */
  async syncNow(vaultId: string, pairId?: string): Promise<SyncJobResult[]> {
    const plan = await this.#plan();
    const vault = plan.vaults.find((v) => v.vaultId === vaultId);
    if (vault === undefined) return [];
    const pairs = vault.pairs
      .filter((p) => p.enabled && (pairId === undefined || p.id === pairId))
      .sort(byUploadPriority);
    const results = await Promise.all(pairs.map((pair) => this.#launch(vaultId, pair, 'manual')));
    // Skipped launches never ran, so there is no result — and reporting one would make a deliberate
    // "not now" indistinguishable from a job that finished.
    return results.filter((result): result is SyncJobResult => result !== undefined);
  }

  /**
   * Evaluate every pair once. Exposed so tests (and a future "wake on network up" hook) can drive
   * the scheduler deterministically rather than waiting on timers.
   */
  async tick(): Promise<void> {
    if (this.#tickInFlight) return;
    this.#tickInFlight = true;
    try {
      const plan = await this.#plan();
      const now = this.#now();
      const live = new Set<string>();
      /**
       * Due pairs, collected across every vault before any of them starts.
       *
       * Launching inline (as this loop used to) made the order an accident of vault order — so a
       * `last` folder in the first vault reserved the day's allowance ahead of a `first` folder in
       * the second, and the priority the user set did nothing. Priority is only meaningful across
       * the whole account, because the allowance is.
       */
      const due: { vaultId: string; pair: FolderPair }[] = [];

      for (const vault of plan.vaults) {
        const interval = vault.intervalSeconds ?? 0;
        for (const pair of vault.pairs) {
          live.add(pair.id);
          if (!pair.enabled || interval <= 0) {
            // Manual-only or disabled: drop any stale due time so re-enabling starts fresh.
            this.#state.delete(pair.id);
            continue;
          }
          const state = this.#state.get(pair.id);
          if (state === undefined) {
            // First sight of a pair: schedule it a jittered interval out rather than firing
            // immediately, so a daemon restart does not sync every pair at once.
            this.#state.set(pair.id, {
              dueAt: now + this.#jittered(interval * 1_000),
              consecutiveFailures: 0,
              parked: false,
            });
            continue;
          }
          if (state.parked) continue;
          // `awaitingDecision` skips too — re-running would pay for a full dry-run listing to reach
          // the identical refusal, every tick — but the skip is BOUNDED. Past `recheckAt` the pair
          // earns exactly one fresh estimate, because the world may have moved (the user excluded
          // half the folder, or deleted enough that it now fits) and the estimate is the only thing
          // that would ever notice. `dismiss` clears `recheckAt`, so "not now" really does mean stop.
          if (state.awaitingDecision === true) {
            const recheckAt = state.awaitingDecisionRecheckAt;
            if (recheckAt === undefined || now < recheckAt) continue;
            delete state.awaitingDecision;
            delete state.awaitingDecisionRecheckAt;
          }
          if (!plan.autoSyncEnabled || !vault.unlocked) continue;
          if (state.quotaPausedUntil !== undefined) {
            if (now < state.quotaPausedUntil) continue;
            // The window has reopened — clear the pause so the pair is an ordinary due pair again.
            delete state.quotaPausedUntil;
          }
          if (now < state.dueAt) continue;
          if (this.#upstreamDown() || this.#signedOut()) {
            // Scramble's API is down, or there is no Scramble session at all: a launch now is a
            // certain failure. Look again soon rather than a whole interval out (a backup vault may
            // be hourly), jittered so every pair does not wake in the same tick the moment it
            // recovers. Nothing is counted.
            state.dueAt = now + this.#jittered(this.#upstreamRetryMs);
            continue;
          }
          if (this.#engine.isBusy(pair.id)) {
            // Previous run still going: re-arm one interval out, do not queue a second job.
            state.dueAt = now + this.#jittered(interval * 1_000);
            continue;
          }
          state.dueAt = now + this.#jittered(interval * 1_000);
          due.push({ vaultId: vault.vaultId, pair });
        }
      }

      for (const { vaultId, pair } of due.sort((a, b) => byUploadPriority(a.pair, b.pair))) {
        void this.#launch(vaultId, pair, 'schedule').catch((err: unknown) => this.#onError(err));
      }

      // Forget pairs that no longer exist, so the map cannot grow without bound.
      for (const pairId of [...this.#state.keys()]) {
        if (!live.has(pairId)) this.#state.delete(pairId);
      }
    } catch (err) {
      this.#onError(err);
    } finally {
      this.#tickInFlight = false;
    }
  }

  /**
   * Start one pair's run, honouring a standing staging decision.
   *
   * Resolves `undefined` when the launch was skipped — nothing ran, so there is no result to apply
   * and in particular nothing that could be mistaken for a failure.
   */
  async #launch(
    vaultId: string,
    pair: FolderPair,
    trigger: SyncTrigger,
  ): Promise<SyncJobResult | undefined> {
    const launch = this.#stagedBudgetFor(pair, vaultId);
    if (launch.kind === 'skip') {
      // Routed to `pauseUntil`, never towards rclone: a zero/negative `--max-transfer` is an argv
      // error, and an argv error is a failure, and a failure backs the pair off — see `StagedLaunch`.
      if (launch.until !== undefined) this.pauseUntil(pair.id, launch.until);
      return undefined;
    }
    const result = await this.#engine.run({
      vaultId,
      pair,
      trigger,
      ...(launch.kind === 'capped' ? { budgetBytes: launch.budgetBytes } : {}),
    });
    this.#applyResult(pair, result);
    return result;
  }

  #applyResult(pair: FolderPair, result: SyncJobResult): void {
    const state = this.#state.get(pair.id);
    if (state === undefined) return;
    if (result.ok) {
      state.consecutiveFailures = 0;
      state.parked = false;
      delete state.failedWhileSignedOut;
      return;
    }
    if (result.failure === 'cancelled') return; // a user cancel is not a failure
    if (result.failure === 'quota-plan-required') {
      // The run was declined on purpose and a decision is waiting. Retrying is pointless — nothing
      // changes between ticks, and each attempt pays for a full dry-run listing — but *parking* is
      // also wrong: `isParked()` means "we gave up, something is broken". Neither is true here.
      //
      // Without this it took the generic path and was parked after `maxConsecutiveFailures`, which
      // is the same defect already fixed for `quota-exceeded` — and worse, the stored message would
      // still be offering the user a choice long after the scheduler had stopped listening.
      // Cleared only by `reset()`, i.e. by the user actually deciding something.
      state.awaitingDecision = true;
      delete state.failedWhileSignedOut;
      return;
    }
    if (result.failure === 'quota-exceeded') {
      // Deliberately does NOT touch `consecutiveFailures`: the run did not fail *at* anything we
      // could fix by retrying sooner or give up on by retrying less. Spending the give-up budget
      // here would park the pair hours before the quota reopens — see the "clock, not a fault"
      // note at the top of this file.
      const until = this.#quotaResumeAt(this.#now());
      state.quotaPausedUntil = until;
      state.dueAt = Math.max(state.dueAt, until);
      delete state.failedWhileSignedOut;
      return;
    }
    if (result.needsResync || result.failure === 'needs-resync' || result.failure === 'access-check') {
      // Only an explicit user action clears this; retrying costs two full listings and achieves
      // nothing, so stop trying and let the GUI surface `needsResync`.
      state.parked = true;
      delete state.failedWhileSignedOut;
      return;
    }
    if (this.#upstreamDown() || this.#signedOut()) {
      // The run died while Scramble's own API was answering 5xx, or while there was no Scramble
      // session at all. Nothing here is the pair's fault and nothing about retrying less often
      // would help: spending the give-up budget would park it (measured 2026-10-21: 8 failures in
      // 23 minutes of a 4 h 40 min outage) and a signed-out stretch parked every folder after 8
      // doomed runs, where the pair then sat until someone pressed "Sync now" — even though logging
      // in had already fixed the cause. Neither outcome is allowed to stick: re-arm, and when the
      // failure was a missing session, mark the pair so `resumeAfterSignedOut()` can forgive it on
      // login. Not marked when already parked — a real park is never overwritten by a clock.
      if (this.#signedOut() && !state.parked) state.failedWhileSignedOut = true;
      state.dueAt = this.#now() + this.#jittered(this.#upstreamRetryMs);
      return;
    }
    // A genuine failure: the "last failure was a signed-out clock" marker no longer describes this
    // pair, so a later login must not forgive it.
    delete state.failedWhileSignedOut;
    state.consecutiveFailures += 1;
    if (
      this.#maxConsecutiveFailures > 0 &&
      state.consecutiveFailures >= this.#maxConsecutiveFailures
    ) {
      // Retrying has stopped being diagnostics and become churn — see the "Give-up" note above.
      // Deliberately does NOT set any resync hint: rclone said no resync is needed, and claiming
      // otherwise would push the user towards the one operation that can overwrite the cloud copy.
      state.parked = true;
      return;
    }
    state.dueAt = this.#now() + this.#backoffMs(state.consecutiveFailures, pair);
  }

  #backoffMs(failures: number, pair: FolderPair): number {
    void pair;
    const base = Math.min(
      this.#maxBackoffSeconds,
      Math.pow(this.#backoffFactor, failures) * this.#tickMs / 1_000,
    );
    return this.#jittered(Math.max(this.#tickMs, base * 1_000));
  }

  #jittered(ms: number): number {
    const factor = 1 + this.#jitterRatio * (this.#random() * 2 - 1);
    return Math.max(0, Math.round(ms * factor));
  }

  #arm(): void {
    if (!this.#running) return;
    this.#timer = this.#setTimer(() => {
      void this.tick().finally(() => this.#arm());
    }, this.#tickMs);
    this.#timer.unref?.();
  }
}

/** Stable comparator: `first` before `normal` before `last`, original order within a band. */
function byUploadPriority(a: FolderPair, b: FolderPair): number {
  return uploadPriorityRank(a.uploadPriority) - uploadPriorityRank(b.uploadPriority);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}
