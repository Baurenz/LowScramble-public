/**
 * The sync engine — one rclone job per folder pair, queued, observed, cancellable.
 *
 * ## Guarantees this class exists to hold
 *
 * 1. **Never two jobs for the same pair at once.** bisync keeps a listing baseline in the pair's
 *    workdir; two concurrent runs would interleave writes to it and leave the pair needing a
 *    `--resync` — the one recovery action that can overwrite the cloud copy.
 * 2. **Never an automatic resync.** A first run without a baseline fails with
 *    {@link SyncFailureKind} `needs-resync` and `needsResync: true`. Resyncing is a separate,
 *    explicitly-called method. A wrong-direction resync destroys data, so it is never a fallback.
 * 3. **Never `--force` through a safety abort.** `args.ts` cannot even emit the flag; a safety abort
 *    is reported and the pair is left exactly as rclone left it (verified: on an abort rclone makes
 *    no changes at all on either side).
 * 4. **A conflict is not a failure.** bisync exits 0 after preserving both copies, and the other
 *    files in the pair still sync. The job settles in phase `conflict`, `ok: true`.
 * 5. **Cancellation always settles the record.** `cancel()` kills the child *and* resolves the job,
 *    so a pair can never be left permanently "running" because a signal was ignored.
 */

import { randomUUID } from 'node:crypto';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RcCoreStats } from '../rclone/types.js';
import { ensurePairStateDir, pairStateDir } from '../settings/paths.js';
import { clearStaleBisyncLocks } from './staleLock.js';
import { uploadPriorityRank } from '../vaults/types.js';
import type { FolderPair } from '../vaults/types.js';
import { vaultFsSpec } from '../transport/RcloneRemotes.js';
import {
  buildBackupArgs,
  buildBisyncArgs,
  buildMkdirArgs,
  CHECK_ACCESS_FILENAME,
  DEFAULT_MAX_DELETE_PERCENT,
  DEFAULT_STATS_INTERVAL_MS,
  SyncArgsError,
  type ResyncMode,
} from './args.js';
import { conflictFromPath, ConflictStore } from './ConflictStore.js';
import { RunLogAccumulator, type RunObservations } from './logParse.js';
import { spawnRcloneRunner, type RcloneRun, type RcloneRunner } from './runner.js';
import type {
  DetectedConflict,
  SyncFailureKind,
  SyncJobKind,
  SyncJobPhase,
  SyncJobRecord,
  SyncJobResult,
  SyncPlan,
  SyncProgressSnapshot,
  SyncTarget,
  SyncTrigger,
} from './types.js';
import type { QuotaHeadroom } from './UploadLedger.js';

/** Filename the engine drops in the pair's state dir once a resync baseline exists. */
export const BASELINE_MARKER = 'baseline.json';

export class SyncEngineError extends Error {
  readonly failure: SyncFailureKind;
  constructor(message: string, failure: SyncFailureKind = 'precondition') {
    super(message);
    this.name = 'SyncEngineError';
    this.failure = failure;
  }
}

export interface SyncRunRequest {
  vaultId: string;
  pair: FolderPair;
  trigger?: SyncTrigger;
  /** Rehearsal only — rclone reports what it would do and changes nothing. */
  dryRun?: boolean;
  /**
   * Cap this run at roughly N bytes (`--max-transfer N --cutoff-mode soft`). **Backup jobs only.**
   *
   * Per-request, and deliberately never a field on `FolderPair` — storing it there would make it
   * settable through `folder.update`, i.e. from any client.
   *
   * **The scheduler CAN produce a capped run**, via its `stagedBudgetFor` port. That is not a hole:
   * the daemon answers `capped` only for a pair in `QuotaHoldStore`'s staged set, which only
   * `sync.decide` writes and only `#choicesFor` authorises. So every capped run traces to a
   * recorded human decision — but it is a *standing* one, not a fresh click. (An earlier draft of
   * this comment claimed capped runs were "structurally unreachable from automation". It stopped
   * being true the moment staging shipped, and this project has already been bitten once by a
   * hardening comment that was itself wrong.)
   *
   * The cutoff is **soft**, so the real total overshoots by up to one file's size. That overshoot
   * is what the gap between the planning ceiling and the real cap exists to absorb.
   */
  budgetBytes?: number;
}

export interface SyncResyncRequest extends SyncRunRequest {
  /** Which side wins a tie. `path1` (this device) is rclone's default and this engine's. */
  resyncMode?: ResyncMode;
}

export type SyncEngineEvent =
  | { type: 'job.queued'; job: SyncJobRecord }
  | { type: 'job.started'; job: SyncJobRecord }
  | { type: 'progress'; progress: SyncProgressSnapshot }
  | { type: 'job.finished'; result: SyncJobResult }
  | { type: 'conflict.new'; conflict: DetectedConflict };

export type SyncEngineListener = (event: SyncEngineEvent) => void;

export interface SyncEngineOptions {
  /** Config root — `configRoot()`. Per-pair bisync workdirs live under `<root>/state`. */
  configRoot: string;
  /**
   * Resolves a vault to its rclone remote name plus the child environment carrying its (obscured)
   * key. Must throw for a locked or unknown vault — that is the engine's only gate on key state.
   */
  resolveTarget: (vaultId: string) => Promise<SyncTarget> | SyncTarget;
  conflicts: ConflictStore;
  /** rclone binary; `DeviceSettings.rclonePath` or `'rclone'`. */
  rclonePath?: string;
  /** Injected for tests. Default {@link spawnRcloneRunner}. */
  runner?: RcloneRunner;
  /** Max jobs running at once across all vaults. Default 2. */
  maxConcurrentJobs?: number;
  /** ADR-0005 delete guard for two-way pairs, as a percent. Default 50. */
  maxDeletePercent?: number;
  /** Re-read on every job so a settings change takes effect without restarting the engine. */
  bandwidthKiBps?: () => number | undefined;
  statsIntervalMs?: number;
  /** SIGTERM → SIGKILL grace on cancel. Default 5000. */
  cancelGraceMs?: number;
  now?: () => Date;
  newJobId?: () => string;
  /**
   * The daily-upload ceiling, enforced here rather than in any UI.
   *
   * It has to live at the spawn point: the scheduler, `syncNow`, the CLI and any other device
   * driving this daemon all funnel through `#start`, and a ceiling checked anywhere else is a
   * ceiling three of those four walk straight past. Omit it and the engine behaves exactly as
   * before — no estimate, no gate.
   */
  quota?: QuotaGate;
}

/** The engine's view of the upload budget — `UploadLedger` implements it in the daemon. */
export interface QuotaGate {
  /** Whether `bytes` may be uploaded right now, under the ceiling (not the real cap). */
  headroom: (bytes: number) => QuotaHeadroom;
  /**
   * Don't pay for a pre-flight estimate when the pair's previous run moved less than this.
   * Default 1 GB.
   *
   * The estimate costs one extra listing pass of both sides — trivial against a 113 GB first sync,
   * wasteful every 15 minutes on a folder that has been quiet for a week. A pair only earns the
   * skip by *finishing* a small run; any failure puts it back on the estimated path.
   */
  estimateThresholdBytes?: number;
  /**
   * Promise `bytes` to a job that is about to start, so a concurrent job's `headroom` sees them.
   *
   * Without this, `maxConcurrentJobs: 2` means two pairs are each told the whole budget is free and
   * together spend twice it — and the dialog's headline number is then a lie.
   */
  reserve?: (pairId: string, bytes: number) => void;
  /** Release the promise. Called on **every** settlement, including failures. */
  release?: (pairId: string) => void;
  /**
   * The pre-flight let a real (non-dry) run through. `staged` is true for a byte-budgeted slice.
   *
   * A stored refusal is a statement about an earlier moment ("0.0 GB of today's plan is left"). Once
   * a run has actually cleared the gate that statement is false, whatever happens to the run next —
   * and waiting for the run to FINISH before dropping it left a refusal on screen for four days
   * (2026-11-12 → 16) while every later run died on Scramble 500s and so never "finished".
   */
  passed?: (pairId: string, staged: boolean) => void;
}

/**
 * One job, from queueing to settlement. **The same object instance** travels through the queue and
 * the running map, so `cancel()` mutating `cancelled`/reading `run` is always seen by the code that
 * is actually driving the child — a copy would silently drop cancellations issued during the window
 * between reserving the pair's slot and the process existing.
 */
interface JobEntry {
  record: SyncJobRecord;
  kind: SyncJobKind;
  pair: FolderPair;
  dryRun: boolean;
  budgetBytes: number | undefined;
  /** What the pre-flight measured on a capped run — the source of a staged row's remaining days. */
  measuredPlan?: SyncPlan;
  resyncMode: ResyncMode | undefined;
  resolve: (result: SyncJobResult) => void;
  cancelled: boolean;
  settled: boolean;
  run?: RcloneRun;
}

export class SyncEngine {
  readonly #opts: Required<
    Pick<
      SyncEngineOptions,
      | 'configRoot'
      | 'rclonePath'
      | 'maxConcurrentJobs'
      | 'maxDeletePercent'
      | 'statsIntervalMs'
      | 'cancelGraceMs'
    >
  >;
  readonly #resolveTarget: (vaultId: string) => Promise<SyncTarget> | SyncTarget;
  readonly #conflicts: ConflictStore;
  readonly #runner: RcloneRunner;
  readonly #bandwidth: () => number | undefined;
  readonly #now: () => Date;
  readonly #newJobId: () => string;
  readonly #quota: QuotaGate | undefined;
  readonly #estimateThreshold: number;
  readonly #listeners = new Set<SyncEngineListener>();
  /**
   * Pairs whose last run finished cleanly having moved less than the threshold, so the next run
   * may skip the pre-flight estimate. Deliberately in-memory: after a restart every pair is
   * estimated once, which is the conservative direction — the ledger may also be behind.
   */
  #cheapPairs = new Set<string>();

  #queue: JobEntry[] = [];
  #running = new Map<string, JobEntry>();
  /** Most recent finished job per pair — what `FolderPairStatus.lastSync` is built from. */
  #lastResult = new Map<string, SyncJobResult>();
  #stopped = false;

  constructor(options: SyncEngineOptions) {
    this.#opts = {
      configRoot: options.configRoot,
      rclonePath: options.rclonePath ?? 'rclone',
      maxConcurrentJobs: options.maxConcurrentJobs ?? 2,
      maxDeletePercent: options.maxDeletePercent ?? DEFAULT_MAX_DELETE_PERCENT,
      statsIntervalMs: options.statsIntervalMs ?? DEFAULT_STATS_INTERVAL_MS,
      cancelGraceMs: options.cancelGraceMs ?? 5_000,
    };
    this.#resolveTarget = options.resolveTarget;
    this.#conflicts = options.conflicts;
    this.#runner = options.runner ?? spawnRcloneRunner;
    this.#bandwidth = options.bandwidthKiBps ?? (() => undefined);
    this.#now = options.now ?? (() => new Date());
    this.#newJobId = options.newJobId ?? (() => randomUUID());
    this.#quota = options.quota;
    this.#estimateThreshold = Math.max(0, options.quota?.estimateThresholdBytes ?? 1_000_000_000);
  }

  on(listener: SyncEngineListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: SyncEngineEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        /* a listener must never be able to break job bookkeeping */
      }
    }
  }

  /** Queued + running jobs, plus each pair's most recent result. */
  jobs(): SyncJobRecord[] {
    return [...this.#queue.map((j) => j.record), ...[...this.#running.values()].map((j) => j.record)];
  }

  /** The queued/running job for a pair, if any. */
  jobFor(pairId: string): SyncJobRecord | undefined {
    const running = this.#running.get(pairId);
    if (running !== undefined) return running.record;
    return this.#queue.find((j) => j.record.pairId === pairId)?.record;
  }

  isBusy(pairId: string): boolean {
    return this.jobFor(pairId) !== undefined;
  }

  /**
   * True while any job is actually *running* — queued ones do not count, because a queued job is
   * moving no bytes.
   *
   * Read by the bridge supervisor to decide whether an unanswered health probe means "wedged" or
   * "busy". Getting that wrong restarts a working bridge mid-transfer, so this must stay strictly
   * "a child process is running right now".
   */
  hasRunningJob(): boolean {
    return this.#running.size > 0;
  }

  lastResult(pairId: string): SyncJobResult | undefined {
    return this.#lastResult.get(pairId);
  }

  /**
   * True until the pair has a `--resync` baseline. The GUI shows this as
   * `FolderPairStatus.needsResync`; the control API rejects a plain sync with `needs_resync`.
   *
   * `backup` pairs never need one — one-way `rclone sync` keeps no baseline.
   */
  async needsResync(vaultId: string, pair: FolderPair): Promise<boolean> {
    if (pair.mode !== 'sync') return false;
    const marker = join(await this.#pairDir(vaultId, pair.id), BASELINE_MARKER);
    const { access } = await import('node:fs/promises');
    try {
      await access(marker);
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Queue a normal run for a pair and resolve when it finishes.
   *
   * If the pair already has a queued or running job, **the existing job is returned** rather than a
   * second one being created — "sync now" pressed twice must not mean two bisyncs on one workdir.
   */
  async run(request: SyncRunRequest): Promise<SyncJobResult> {
    const kind = request.pair.mode === 'sync' ? 'sync' : 'backup';
    if (request.budgetBytes !== undefined && kind !== 'backup') {
      // Refused here rather than at argv-build time so the caller gets a clear reason instead of an
      // rclone flag error. `--max-transfer` on a bisync was verified to abort with "Must run
      // --resync to recover" — a capped two-way run trades a quota problem for the one operation
      // that can overwrite the cloud copy.
      throw new SyncEngineError(
        `Folder pair ${request.pair.id} is two-way; only a backup folder can be uploaded in capped parts.`,
        'precondition',
      );
    }
    return this.#enqueue(request, kind, undefined);
  }

  /**
   * Establish (or re-establish) the bisync baseline. **Explicit user action only** — this is the
   * one operation that can overwrite the cloud copy of a folder wholesale, so nothing in the
   * scheduler or in `run()` may reach it.
   */
  async resync(request: SyncResyncRequest): Promise<SyncJobResult> {
    if (request.pair.mode !== 'sync') {
      throw new SyncEngineError(
        `Folder pair ${request.pair.id} is in backup mode; only two-way pairs have a bisync baseline.`,
      );
    }
    return this.#enqueue(request, 'resync', request.resyncMode ?? 'path1');
  }

  /**
   * Stop a pair's job. Returns the job ids that were actually stopped.
   *
   * A queued job is dropped and settled as `cancelled` immediately; a running one is SIGTERMed and
   * settles when rclone exits (or when the SIGKILL escalation lands).
   */
  cancel(pairId: string): string[] {
    const stopped: string[] = [];
    for (const job of this.#queue.filter((j) => j.record.pairId === pairId)) {
      this.#queue = this.#queue.filter((j) => j !== job);
      job.cancelled = true;
      stopped.push(job.record.jobId);
      this.#settle(job, {
        code: null,
        signal: null,
        cancelled: true,
        observations: emptyObservations(),
      });
    }
    const running = this.#running.get(pairId);
    if (running !== undefined && !running.settled) {
      running.cancelled = true;
      // `run` is undefined only in the brief window before the child exists; `#start` re-checks
      // `cancelled` immediately before spawning, so the request is never lost.
      running.run?.cancel(this.#opts.cancelGraceMs);
      stopped.push(running.record.jobId);
    }
    return stopped;
  }

  /** Cancel every job of a vault — used when locking a vault or restarting rclone. */
  cancelVault(vaultId: string): string[] {
    const pairIds = new Set(
      [...this.#queue, ...this.#running.values()]
        .filter((j) => j.record.vaultId === vaultId)
        .map((j) => j.record.pairId),
    );
    return [...pairIds].flatMap((pairId) => this.cancel(pairId));
  }

  /** Cancel everything and refuse new work. Resolves once all jobs have settled. */
  async stop(): Promise<void> {
    this.#stopped = true;
    const pending = [...this.#queue, ...this.#running.values()].map(
      (j) =>
        new Promise<void>((resolve) => {
          const off = this.on((event) => {
            if (event.type === 'job.finished' && event.result.jobId === j.record.jobId) {
              off();
              resolve();
            }
          });
        }),
    );
    for (const pairId of new Set(
      [...this.#queue, ...this.#running.values()].map((j) => j.record.pairId),
    )) {
      this.cancel(pairId);
    }
    await Promise.all(pending);
  }

  /**
   * Refuse new work, and let any already-RUNNING job (rclone already spawned) finish **naturally**
   * instead of cancelling it — this is what a voluntary, planned shutdown (a control-API request,
   * not a signal) can afford that {@link stop} cannot. A queued job that has not spawned a child yet
   * is cancelled immediately regardless: it holds no rclone process and no partial state, so there is
   * nothing for it to finish, and letting it start now would just add another job to wait for.
   *
   * Falls back to the ordinary cancel-based {@link stop} if a running job has not settled by
   * `timeoutMs` — a wedged rclone process must never be able to hang a shutdown indefinitely.
   *
   * @returns `drained: true` only if every running job finished **on its own** before the deadline.
   *   `false` when the fallback had to cancel something still running past it, or when a job was
   *   cancelled out from under the drain by some other caller.
   */
  async quiesce(timeoutMs: number): Promise<{ drained: boolean }> {
    this.#stopped = true;

    // Queued jobs have spawned nothing yet — cancelling them is always safe, unlike a running job
    // mid-transfer. Mirrors `cancel()`'s queued-job branch without touching `#running`.
    for (const job of [...this.#queue]) {
      this.#queue = this.#queue.filter((j) => j !== job);
      job.cancelled = true;
      this.#settle(job, { code: null, signal: null, cancelled: true, observations: emptyObservations() });
    }

    const runningIds = new Set([...this.#running.values()].map((j) => j.record.jobId));
    if (runningIds.size === 0) return { drained: true };

    let settled = false;
    // A job can settle as `cancelled` while we wait — nothing here holds off `cancel()`/`cancelVault()`,
    // which `lockVault`/`deleteVault`/`removeFolder`/`sync.cancel` all reach. Counting that as "drained"
    // would report a forced mid-transfer kill as a clean natural finish, which is the one thing this
    // method's return value exists to distinguish.
    let anyCancelled = false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve();
      }, Math.max(0, timeoutMs));
      const off = this.on((event) => {
        if (event.type !== 'job.finished' || !runningIds.has(event.result.jobId)) return;
        if (event.result.phase === 'cancelled') anyCancelled = true;
        runningIds.delete(event.result.jobId);
        if (runningIds.size > 0) return;
        settled = true;
        clearTimeout(timer);
        off();
        resolve();
      });
    });

    if (settled) return { drained: !anyCancelled };
    // The deadline passed with a job still running: fall back to the cancel-based path so shutdown
    // can never hang on a wedged job. `stop()` is safe to call again later too — it is idempotent
    // over an already-empty queue/running set.
    await this.stop();
    return { drained: false };
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────

  async #enqueue(
    request: SyncRunRequest,
    kind: SyncJobKind,
    resyncMode: ResyncMode | undefined,
  ): Promise<SyncJobResult> {
    if (this.#stopped) throw new SyncEngineError('The sync engine is shutting down');
    const { vaultId, pair } = request;
    if (!pair.enabled && kind !== 'resync') {
      throw new SyncEngineError(`Folder pair ${pair.id} is disabled`);
    }

    const existing = this.#running.get(pair.id) ?? this.#queue.find((j) => j.record.pairId === pair.id);
    if (existing !== undefined) {
      return new Promise<SyncJobResult>((resolve) => {
        const off = this.on((event) => {
          if (event.type === 'job.finished' && event.result.jobId === existing.record.jobId) {
            off();
            resolve(event.result);
          }
        });
      });
    }

    const at = this.#now().toISOString();
    const jobId = this.#newJobId();
    const record: SyncJobRecord = {
      jobId,
      vaultId,
      pairId: pair.id,
      kind,
      mode: pair.mode,
      trigger: request.trigger ?? 'manual',
      phase: 'queued',
      queuedAt: at,
      progress: emptyProgress(vaultId, pair.id, jobId, 'queued'),
    };

    let resolveResult!: (result: SyncJobResult) => void;
    const promise = new Promise<SyncJobResult>((resolve) => {
      resolveResult = resolve;
    });
    const job: JobEntry = {
      record,
      kind,
      pair,
      dryRun: request.dryRun === true,
      budgetBytes: request.budgetBytes,
      resyncMode,
      resolve: resolveResult,
      cancelled: false,
      settled: false,
    };
    this.#queue.push(job);
    this.#emit({ type: 'job.queued', job: record });
    this.#pump();
    return promise;
  }

  /**
   * The next job to start: highest {@link FolderPair.uploadPriority} first, FIFO within a band.
   *
   * Priority matters here and not only in the scheduler because the queue is where several pairs
   * actually compete: with `maxConcurrentJobs` slots and a day's allowance to spend, whoever starts
   * first *reserves* the budget, and everyone behind them is measured against what is left. FIFO
   * within a band is what keeps the ordering stable — a `first` pair queued later must not overtake
   * another `first` pair that has been waiting.
   *
   * Deliberately does not touch running jobs: raising a folder's priority mid-transfer must not
   * kill a run that has already spent quota on bytes it would then have to send again.
   */
  #nextQueued(): JobEntry | undefined {
    let best: JobEntry | undefined;
    let bestRank = Number.POSITIVE_INFINITY;
    for (const job of this.#queue) {
      if (this.#running.has(job.record.pairId)) continue;
      const rank = uploadPriorityRank(job.pair.uploadPriority);
      if (rank < bestRank) {
        best = job;
        bestRank = rank;
        if (rank === 0) break; // nothing can outrank `first`, and the queue is already in FIFO order
      }
    }
    return best;
  }

  #pump(): void {
    while (this.#running.size < this.#opts.maxConcurrentJobs) {
      const next = this.#nextQueued();
      if (next === undefined) return;
      this.#queue = this.#queue.filter((j) => j !== next);
      // Reserve the pair's slot before the first `await`, or two pumps could both pick this pair
      // and two bisyncs would share one workdir.
      this.#running.set(next.record.pairId, next);
      void this.#start(next);
    }
  }

  async #start(job: JobEntry): Promise<void> {
    const { record, pair } = job;
    let target: SyncTarget;
    let args: string[];
    try {
      target = await this.#resolveTarget(record.vaultId);
      // The resync gate, enforced *before* rclone runs. Letting bisync discover the missing
      // baseline itself is not equivalent: with `--resilient` it reports the abort as "retryable
      // without --resync", which would have the scheduler retry an operation that can never
      // succeed until a human resyncs.
      if (job.kind === 'sync' && (await this.needsResync(record.vaultId, pair))) {
        throw new SyncEngineError(
          'This folder has no two-way baseline yet. Run a resync once to establish one — it is ' +
            'deliberately a manual step, because it decides which side wins.',
          'needs-resync',
        );
      }
      args = await this.#buildArgs(job, target);
    } catch (err) {
      this.#running.delete(record.pairId);
      // A locked vault, a missing baseline, a pair mapped to the vault root in backup mode, an
      // exclude that would kill the check-access marker: all are refusals to run, never partial
      // runs, so they settle with rclone never having been started.
      const failure = err instanceof SyncEngineError ? err.failure : 'precondition';
      this.#settleFailure(job, failure, describeError(err), failure === 'needs-resync');
      this.#pump();
      return;
    }

    if (job.cancelled) {
      this.#running.delete(record.pairId);
      this.#settle(job, { code: null, signal: null, cancelled: true, observations: emptyObservations() });
      this.#pump();
      return;
    }

    record.phase = 'starting';
    record.startedAt = this.#now().toISOString();
    record.progress = { ...record.progress, phase: 'starting' };
    this.#emit({ type: 'job.started', job: record });

    if (job.kind === 'resync') {
      // bisync will not create Path2, and aborts with `directory not found` (exit 7) when the
      // pair's subpath does not exist in the vault yet — which is the normal state on a first
      // resync. `mkdir` is idempotent, and its failure doubles as a reachability check.
      //
      // The child is tracked via `job` so `cancel()`/`stop()` can actually kill it: an untracked
      // pre-flight against an unreachable bridge would keep running while `cancel()` reports the
      // job "stopped" and `stop()` blocks on it, blowing the daemon's shutdown budget.
      const pre = await this.#runOnce(
        buildMkdirArgs(this.#remoteFsFor(target, pair), { localPath: pair.localPath }),
        target.env,
        job,
      );
      if (pre.cancelled || job.cancelled) {
        this.#running.delete(record.pairId);
        this.#settle(job, { code: null, signal: null, cancelled: true, observations: emptyObservations() });
        this.#pump();
        return;
      }
      if (pre.code !== 0 || pre.spawnError !== undefined) {
        this.#running.delete(record.pairId);
        this.#settleFailure(
          job,
          pre.spawnError !== undefined ? 'spawn-error' : 'rclone-error',
          `Could not reach the vault folder ${pair.remoteSubpath || '(root)'}: ` +
            `${pre.reason ?? pre.spawnError?.message ?? `rclone exited ${String(pre.code)}`}`,
          false,
        );
        this.#pump();
        return;
      }
    }

    // The ceiling, enforced before a single byte moves.
    //
    // Placed AFTER the resync mkdir, not before it, and that ordering is the whole feature. A first
    // resync into a vault subpath that does not exist yet is *exactly* the 113 GB case this gate
    // was built for — and `bisync --resync --dry-run` against a missing Path2 aborts `directory not
    // found` (exit 7), which `#checkQuota` (correctly) treats as "the estimate failed, let the run
    // proceed". Gating first would therefore have skipped the gate precisely when it matters.
    //
    // It is also after `job.started`, so the GUI shows "checking what this would upload…" rather
    // than a job that appears to hang.
    let gate: SyncPlan | 'cancelled' | undefined;
    try {
      gate = await this.#checkQuota(job, target);
    } catch (err) {
      // `#checkQuota` re-builds the argv, and that can throw for real reasons (a NAS that unmounted
      // between the first build and now). `#start` is called as `void this.#start(...)`, so an
      // escaping rejection would leave the pair in `#running` forever: never settled, its promise
      // never resolved, and `cancel()` powerless because no child was ever spawned.
      this.#running.delete(record.pairId);
      const failure = err instanceof SyncEngineError ? err.failure : 'precondition';
      this.#settleFailure(job, failure, describeError(err), failure === 'needs-resync');
      this.#pump();
      return;
    }
    if (gate === 'cancelled') {
      this.#running.delete(record.pairId);
      this.#settle(job, { code: null, signal: null, cancelled: true, observations: emptyObservations() });
      this.#pump();
      return;
    }
    if (gate !== undefined) {
      this.#running.delete(record.pairId);
      this.#settleFailure(job, 'quota-plan-required', messageForPlan(gate, job.kind), false, gate);
      this.#pump();
      return;
    }

    if (!job.dryRun) this.#quota?.passed?.(record.pairId, job.budgetBytes !== undefined);

    const accumulator = new RunLogAccumulator();
    const run = this.#runner({ binary: this.#opts.rclonePath, args, env: target.env }, (line) => {
      const signal = accumulator.push(line);
      if (signal === null) return;
      if (signal.kind === 'stats') {
        record.progress = this.#progressFrom(record, signal.stats);
        record.phase = record.progress.phase;
        this.#emit({ type: 'progress', progress: record.progress });
      } else if (signal.kind === 'conflict' && record.phase !== 'conflict') {
        // Phase flips as soon as the first conflict line appears, so the GUI can react live.
        record.phase = 'checking';
      }
    });
    job.run = run;
    // A cancel that landed while the arguments were being built has not been delivered to any
    // child yet — deliver it now that one exists.
    if (job.cancelled) run.cancel(this.#opts.cancelGraceMs);

    const outcome = await run.done;
    this.#running.delete(record.pairId);
    this.#settle(job, {
      code: outcome.code,
      signal: outcome.signal,
      cancelled: outcome.cancelled || job.cancelled,
      ...(outcome.spawnError !== undefined ? { spawnError: outcome.spawnError } : {}),
      observations: accumulator.observations(),
    });
    this.#pump();
  }

  /** `<vaultRemote>:<pairSubpath>` — the bisync Path2 / the backup destination. */
  #remoteFsFor(target: SyncTarget, pair: FolderPair): string {
    return vaultFsSpec(target.remoteName, pair.remoteSubpath);
  }

  /**
   * Run a short auxiliary rclone command to completion, capturing why it failed.
   *
   * When a `job` is passed, the child is stored in `job.run` for its lifetime so `cancel()`/`stop()`
   * reach it, and a cancel already latched before the spawn is delivered immediately.
   */
  /**
   * The pre-flight ceiling check.
   *
   * @returns `undefined` to proceed, `'cancelled'` if the user stopped the job during the estimate,
   * or the {@link SyncPlan} that must be shown to the user before anything runs.
   */
  async #checkQuota(job: JobEntry, target: SyncTarget): Promise<SyncPlan | 'cancelled' | undefined> {
    const quota = this.#quota;
    // No gate configured, or this IS the estimate — estimating a dry run would recurse.
    if (quota === undefined || job.dryRun) return undefined;
    // A quiet pair that finished small last time has earned the skip; see `estimateThresholdBytes`.
    // Checked BEFORE the capped path below, because a capped run must measure every time and a
    // pair that once finished a sub-threshold run would otherwise silently lose its cap.
    if (job.budgetBytes === undefined && this.#cheapPairs.has(job.record.pairId)) return undefined;

    const args = await this.#buildArgs({ ...job, dryRun: true }, target);
    const pre = await this.#runOnce(args, target.env, job);
    if (pre.cancelled || job.cancelled) return 'cancelled';
    if (pre.code !== 0 || pre.spawnError !== undefined) {
      // The estimate failed. Deliberately NOT a refusal: a broken pre-flight must not become a new
      // way for syncing to stop working. The run proceeds and the real 403 terminal (which exists
      // precisely for this) catches the quota if it turns out to matter.
      return undefined;
    }

    const stats = pre.observations?.stats;
    if (stats === undefined) return undefined; // nothing to transfer, or rclone said nothing
    const bytes = Math.max(0, stats.totalBytes);
    const verdict = quota.headroom(bytes);

    // A capped run MEASURES but is never refused.
    //
    // Refusing would re-ask a question the user already answered. Skipping the measurement instead
    // (the obvious shortcut) costs two things that matter: the pair would never call `reserve()`,
    // so two staged folders would each be told the whole budget is free — the exact bug
    // `reservedBytes` exists to prevent — and its row would go on saying "about 3 days" forever,
    // because nothing would ever re-count what is left.
    if (job.budgetBytes !== undefined) {
      // The CAPPED figure, never the full plan: this run will move at most its budget, and
      // reserving 123 GB of a 56 GB allowance would starve every other folder for the day.
      quota.reserve?.(job.record.pairId, Math.min(job.budgetBytes, bytes));
      job.measuredPlan = {
        files: Math.max(0, stats.totalTransfers),
        bytes,
        confidence: 'exact',
        remainingBytes: verdict.budget.remainingBytes,
        budgetBytes: verdict.budget.budgetBytes,
        ...(verdict.kind === 'wait' ? { retryAt: verdict.until } : {}),
        ...(verdict.kind === 'exceeds-daily-budget' ? { daysNeeded: verdict.daysNeeded } : {}),
      };
      // Deliberately NOT added to `#cheapPairs`: a staged pair must keep measuring while staged.
      return undefined;
    }

    // Nothing to upload costs nothing, whatever the ledger says. `headroom(0)` still answers `wait`
    // once the day's spend sits above the planning ceiling (a machine backup runs at ~97 %), so a
    // folder with NOTHING to send was held as "does not fit" until the window reopened — found
    // 2026-10-21: a zero-file plan on a quota hold. A hold is for a plan that would spend the
    // allowance; an empty one is in sync.
    //
    // One exception, verified against rclone v1.74.4: a file changed on BOTH sides makes a bisync
    // `--dry-run` report 0 bytes ("There was nothing to transfer") although the real run keeps both
    // versions (`.conflict1`/`.conflict2`, on both sides) and moves real bytes. A predicted conflict
    // therefore means the 0 is not a measurement, and the ledger's verdict stands.
    const predictsConflicts = (pre.observations?.conflictPaths.length ?? 0) > 0;
    if (verdict.kind === 'available' || (bytes === 0 && !predictsConflicts)) {
      // Claim the bytes before returning, so a job starting a moment later is measured against
      // what is really left rather than against what was left before this one began.
      quota.reserve?.(job.record.pairId, bytes);
      // Only a day that really had room earns the skip. An empty plan waved through on an
      // over-ceiling day proceeds, but must keep being measured: the skipped pre-flight is the only
      // gate a later big change would meet, and that day has no room for it.
      if (verdict.kind === 'available' && bytes < this.#estimateThreshold) {
        this.#cheapPairs.add(job.record.pairId);
      }
      return undefined;
    }

    return {
      files: Math.max(0, stats.totalTransfers),
      bytes,
      // rclone listed both sides to produce this, so it is what would move — not a guess.
      confidence: 'exact',
      remainingBytes: verdict.budget.remainingBytes,
      budgetBytes: verdict.budget.budgetBytes,
      ...(verdict.kind === 'wait' ? { retryAt: verdict.until } : {}),
      ...(verdict.kind === 'exceeds-daily-budget' ? { daysNeeded: verdict.daysNeeded } : {}),
    };
  }

  async #runOnce(
    args: string[],
    env: Record<string, string>,
    job?: JobEntry,
  ): Promise<{
    code: number | null;
    cancelled: boolean;
    reason?: string;
    spawnError?: Error;
    observations?: RunObservations;
  }> {
    const accumulator = new RunLogAccumulator({ logTailLines: 10 });
    const run = this.#runner({ binary: this.#opts.rclonePath, args, env }, (line) => {
      accumulator.push(line);
    });
    if (job !== undefined) {
      job.run = run;
      if (job.cancelled) run.cancel(this.#opts.cancelGraceMs);
    }
    const outcome = await run.done;
    if (job !== undefined && job.run === run) delete job.run;
    const obs = accumulator.observations();
    return {
      code: outcome.code,
      cancelled: outcome.cancelled || (job?.cancelled ?? false),
      observations: obs,
      ...(obs.failureReason !== undefined ? { reason: obs.failureReason } : {}),
      ...(outcome.spawnError !== undefined ? { spawnError: outcome.spawnError } : {}),
    };
  }

  async #buildArgs(job: JobEntry, target: SyncTarget): Promise<string[]> {
    const { pair, record } = job;
    const bandwidth = this.#bandwidth();
    const common = {
      localPath: pair.localPath,
      // The pair's own excludes, then what this destination cannot store (`SyncTarget.excludes`).
      excludes: [...pair.excludes, ...(target.excludes ?? [])],
      statsIntervalMs: this.#opts.statsIntervalMs,
      ...(bandwidth !== undefined && bandwidth > 0 ? { bandwidthKiBps: bandwidth } : {}),
      ...(target.transfers !== undefined ? { transfers: target.transfers } : {}),
      ...(job.dryRun ? { dryRun: true as const } : {}),
    };

    if (job.kind === 'backup') {
      return buildBackupArgs({
        ...common,
        remoteName: target.remoteName,
        remoteSubpath: pair.remoteSubpath,
        trashDate: this.#now().toISOString().slice(0, 10),
        ...(target.trashRoot !== undefined ? { trashRoot: target.trashRoot } : {}),
        // Only reachable on a backup job (`run()` refuses it otherwise) and only from an explicit
        // human decision — `Scheduler` never sets it.
        ...(job.budgetBytes !== undefined ? { maxTransferBytes: job.budgetBytes } : {}),
      });
    }

    const workdir = await this.#pairDir(record.vaultId, pair.id);
    // A run that died without releasing its lock makes every later run fail `prior lock file
    // found`. This engine runs one bisync per pair at a time, so anything left here is a dead run's.
    await clearStaleBisyncLocks(workdir);
    const resync = job.kind === 'resync';
    if (resync) {
      // Seed the --check-access marker locally so the resync propagates it; every subsequent run
      // then verifies it on both sides. Writing it here (not on a normal run) keeps the marker's
      // creation tied to the one operation that is allowed to change the remote wholesale.
      await this.#seedCheckMarker(pair.localPath);
    }
    return buildBisyncArgs({
      ...common,
      remoteFs: this.#remoteFsFor(target, pair),
      workdir,
      maxDeletePercent: this.#opts.maxDeletePercent,
      ...(resync ? { resync: true as const, resyncMode: job.resyncMode ?? 'path1' } : {}),
    });
  }

  async #pairDir(vaultId: string, pairId: string): Promise<string> {
    return ensurePairStateDir(vaultId, pairId, this.#opts.configRoot);
  }

  /**
   * Discard a pair's bisync baseline (its `--workdir`, listings and marker) so the next run is
   * gated on an explicit resync.
   *
   * The daemon calls this whenever a pair's `remoteSubpath` or `mode` changes: the workdir is keyed
   * only by pair id, so a persisted baseline for the *old* Path2 would otherwise be reused for the
   * *new* one. rclone then aborts every run with "cannot find prior Path1 or Path2 listings", which
   * `--resilient` reports as *retryable without --resync* — so `needsResync()` stays false, no GUI
   * badge or CLI hint appears, and the pair silently stops syncing. Dropping the baseline makes the
   * engine's own resync gate fire and tells the user the one action that fixes it.
   */
  async dropBaseline(vaultId: string, pairId: string): Promise<void> {
    const dir = pairStateDir(vaultId, pairId, this.#opts.configRoot);
    const { rm } = await import('node:fs/promises');
    await rm(dir, { recursive: true, force: true });
  }

  /**
   * Create `RCLONE_TEST` in the sync root if absent. Never truncates an existing one — bisync
   * compares modtimes.
   *
   * Refuses when the root is missing or is not a directory, rather than creating it:
   * `validation.ts` states the invariant explicitly — the sync engine must never create a sync
   * root, because a missing root (an unmounted NAS) is indistinguishable from "every file was
   * deleted". Silently `mkdir -p`-ing it here would materialise the root on the wrong filesystem
   * and then pull the whole vault down onto it, shadowing the real mount point.
   */
  async #seedCheckMarker(localPath: string): Promise<void> {
    let info;
    try {
      info = await stat(localPath);
    } catch {
      throw new SyncEngineError(
        `Local folder ${JSON.stringify(localPath)} does not exist — refusing to resync. A missing ` +
          `root (e.g. an unmounted drive) is indistinguishable from "every file was deleted"; the ` +
          `sync engine never creates a sync root. Mount or recreate the folder, then resync.`,
        'precondition',
      );
    }
    if (!info.isDirectory()) {
      throw new SyncEngineError(
        `Local path ${JSON.stringify(localPath)} is not a directory — refusing to resync.`,
        'precondition',
      );
    }
    try {
      await writeFile(join(localPath, CHECK_ACCESS_FILENAME), '', { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }

  #progressFrom(record: SyncJobRecord, stats: RcCoreStats): SyncProgressSnapshot {
    const transferring = stats.transferring?.[0];
    const phase: SyncJobPhase =
      stats.totalTransfers > 0 && stats.bytes > 0 ? 'transferring' : 'checking';
    return {
      vaultId: record.vaultId,
      pairId: record.pairId,
      jobId: record.jobId,
      phase,
      transferredBytes: stats.bytes,
      ...(stats.totalBytes > 0 ? { totalBytes: stats.totalBytes } : {}),
      files: stats.transfers,
      ...(stats.totalTransfers > 0 ? { totalFiles: stats.totalTransfers } : {}),
      errors: stats.errors,
      // rclone sends `eta: null` when it cannot estimate one — never surface that as 0.
      ...(typeof stats.eta === 'number' ? { etaSeconds: stats.eta } : {}),
      ...(stats.speed > 0 ? { speedBps: stats.speed } : {}),
      ...(transferring?.name !== undefined ? { currentFile: transferring.name } : {}),
    };
  }

  #settleFailure(
    job: JobEntry,
    failure: SyncFailureKind,
    message: string,
    needsResync = false,
    plan?: SyncPlan,
  ): void {
    this.#settle(job, {
      code: null,
      signal: null,
      cancelled: false,
      observations: { ...emptyObservations(), failureReason: message, needsResync },
      forcedFailure: failure,
      ...(plan !== undefined ? { plan } : {}),
    });
  }

  #settle(
    job: JobEntry,
    outcome: {
      code: number | null;
      signal: NodeJS.Signals | null;
      cancelled: boolean;
      spawnError?: Error;
      observations: RunObservations;
      forcedFailure?: SyncFailureKind;
      plan?: SyncPlan;
    },
  ): void {
    if (job.settled) return;
    job.settled = true;
    const { record } = job;
    // Unconditional, before anything that could throw: a leaked reservation shrinks the budget for
    // every later job until the daemon restarts, and a *failed* job leaks just as easily as one
    // that was refused.
    this.#quota?.release?.(record.pairId);
    const finishedAt = this.#now().toISOString();
    const startedAt = record.startedAt ?? record.queuedAt;
    const obs = outcome.observations;

    const outcomeInfo = classifyOutcome(outcome);
    const phase = outcomeInfo.phase;

    const progress: SyncProgressSnapshot = {
      ...(obs.stats !== undefined ? this.#progressFrom(record, obs.stats) : record.progress),
      phase,
    };

    const conflicts = obs.conflictPaths.map((path) =>
      conflictFromPath(record.vaultId, record.pairId, path, finishedAt),
    );

    // A refusal's plan and a capped run's measurement never coexist — `#checkQuota` returns one or
    // the other — so the `??` is a merge of two disjoint cases, not a precedence decision.
    const plan = outcome.plan ?? job.measuredPlan;

    const result: SyncJobResult = {
      jobId: record.jobId,
      vaultId: record.vaultId,
      pairId: record.pairId,
      kind: job.kind,
      mode: record.mode,
      trigger: record.trigger,
      ok: outcomeInfo.ok,
      phase,
      startedAt,
      finishedAt,
      durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
      exitCode: outcome.code,
      signal: outcome.signal,
      ...(outcomeInfo.failure !== undefined ? { failure: outcomeInfo.failure } : {}),
      message: outcomeInfo.message,
      needsResync: outcomeInfo.needsResync,
      conflicts,
      progress,
      logTail: obs.logTail,
      ...(plan !== undefined ? { plan } : {}),
      // Deliberately from the observations, not from `job.budgetBytes`: the question is whether
      // rclone actually *hit* the cutoff, and a capped run that finished the folder with room to
      // spare must read as complete so the staging is torn down.
      ...(obs.transferBudgetReached ? { budgetReached: true } : {}),
      ...(obs.stats !== undefined
        ? {
            // The stats object is rclone's JSON cast, not parsed — a missing counter reads as 0.
            changes: {
              transfers: countOf(obs.stats.transfers),
              deletes: countOf(obs.stats.deletes),
              deletedDirs: countOf(obs.stats.deletedDirs),
              renames: countOf(obs.stats.renames),
            },
          }
        : {}),
    };

    record.phase = phase;
    record.finishedAt = finishedAt;
    record.progress = progress;
    record.result = result;
    this.#lastResult.set(record.pairId, result);
    // Any outcome that is not a clean, small finish revokes the estimate skip — a pair only keeps
    // it by continuing to be cheap. Re-estimating one extra time costs a listing; skipping one time
    // too many costs the user their daily quota.
    if (!result.ok || result.progress.transferredBytes >= this.#estimateThreshold) {
      this.#cheapPairs.delete(record.pairId);
    }

    void (async (): Promise<void> => {
      // Baseline bookkeeping: written after a successful resync, dropped the moment rclone says the
      // baseline is unusable, so `needsResync()` reflects reality rather than an optimistic cache.
      //
      // **Awaited here, ahead of the event and the promise, on purpose.** Fired-and-forgotten it
      // raced the job's own settlement: `resync()` resolving is the caller's signal that a baseline
      // now exists, but the marker takes an mkdir plus a write to appear, so `await resync(); await
      // needsResync()` could still answer "yes, resync needed" — sending the user back to the one
      // operation that can overwrite the cloud copy of a folder. Caught by a test that only failed
      // under full-suite load, which is exactly how a race announces itself.
      await this.#updateBaseline(record.vaultId, record.pairId, job.kind, result);
      try {
        if (conflicts.length > 0) {
          const added = await this.#conflicts.record(conflicts);
          for (const conflict of added) this.#emit({ type: 'conflict.new', conflict });
        }
      } catch {
        // Persisting the conflict list is best-effort: bisync re-reports an unresolved conflict on
        // every subsequent run, so a failed write costs a notification, not the record. What it
        // must NEVER cost is the caller's promise — a job that never settles would leave the pair
        // permanently "running" and block every later run of it.
      }
      this.#emit({ type: 'progress', progress });
      this.#emit({ type: 'job.finished', result });
      job.resolve(result);
    })();
  }

  async #updateBaseline(
    vaultId: string,
    pairId: string,
    kind: SyncJobKind,
    result: SyncJobResult,
  ): Promise<void> {
    // Decided before any I/O, because this is now awaited on the settle path: `#pairDir` is a real
    // mkdir, and paying for it on every ordinary run — the overwhelming majority, where neither
    // branch below fires — would put a filesystem round-trip between rclone exiting and the job's
    // promise resolving, for nothing.
    const establish = kind === 'resync' && result.ok;
    if (!establish && !result.needsResync) return;

    try {
      const dir = await this.#pairDir(vaultId, pairId);
      const marker = join(dir, BASELINE_MARKER);
      if (establish) {
        await writeFile(
          marker,
          `${JSON.stringify({ establishedAt: result.finishedAt, jobId: result.jobId })}\n`,
          { mode: 0o600 },
        );
      } else {
        const { rm } = await import('node:fs/promises');
        await rm(marker, { force: true });
      }
    } catch {
      /* baseline bookkeeping is advisory; rclone's own workdir remains the source of truth */
    }
  }
}

interface OutcomeClassification {
  ok: boolean;
  phase: SyncJobPhase;
  failure?: SyncFailureKind;
  message: string;
  needsResync: boolean;
}

/**
 * Turn "rclone exited with X and said Y" into the engine's verdict.
 *
 * Exported for tests: this mapping is where a misreading would either hide a data-safety abort or
 * turn a preserved-both-copies conflict into a scary error.
 */
export function classifyOutcome(outcome: {
  code: number | null;
  signal: NodeJS.Signals | null;
  cancelled: boolean;
  spawnError?: Error;
  observations: RunObservations;
  forcedFailure?: SyncFailureKind;
}): OutcomeClassification {
  const obs = outcome.observations;

  if (outcome.forcedFailure !== undefined) {
    return {
      ok: false,
      // `blocked`, not `error`: the run was declined on purpose before it touched anything.
      phase: outcome.forcedFailure === 'quota-plan-required' ? 'blocked' : 'error',
      failure: outcome.forcedFailure,
      message: obs.failureReason ?? 'Sync could not be started',
      needsResync: obs.needsResync,
    };
  }
  if (outcome.cancelled) {
    return { ok: false, phase: 'cancelled', failure: 'cancelled', message: 'Cancelled', needsResync: obs.needsResync };
  }
  if (outcome.spawnError !== undefined) {
    return {
      ok: false,
      phase: 'error',
      failure: 'spawn-error',
      message: `Could not start rclone: ${outcome.spawnError.message}`,
      needsResync: obs.needsResync,
    };
  }
  if (outcome.code === 0) {
    if (obs.conflictPaths.length > 0) {
      return {
        ok: true,
        phase: 'conflict',
        message:
          `${String(obs.conflictPaths.length)} file(s) changed on both sides; both versions were ` +
          'kept and are waiting for you to choose',
        needsResync: false,
      };
    }
    return { ok: true, phase: 'done', message: summarise(obs), needsResync: false };
  }

  // Non-zero. Order matters: needs-resync is the most actionable, then the safety guards.

  // Ahead of every failure branch, because this is not one. `--max-transfer` makes rclone exit 8
  // and print `Failed to copy with N errors`, so a run that paced itself exactly as instructed is
  // indistinguishable from a broken one until this check. `ok: true` is the honest verdict — the
  // files that moved are complete (soft cutoff finishes the file in flight; see `args.ts`'s
  // QUOTA_CUTOFF_MODE) and the remainder is simply not done yet.
  if (obs.transferBudgetReached) {
    return {
      ok: true,
      phase: 'done',
      message: `${summarise(obs)} — paused at today's upload budget; the rest continues tomorrow`,
      needsResync: false,
    };
  }

  if (obs.accessCheckFailed) {
    return {
      ok: false,
      phase: 'error',
      failure: 'access-check',
      message:
        obs.failureReason ??
        'The access-check marker was missing on one side — the folder or the vault may be unavailable',
      needsResync: true,
    };
  }
  // Ahead of the quota branch on purpose. A run can hit the quota wall *and* lose its baseline
  // (bisync raises a mid-run abort as a critical error), and the quota branch's "clock, not a
  // fault" treatment neither parks nor sets `needsResync` — the pair would wake up tomorrow, fail
  // the same way, and never tell anyone a resync is owed. The lost baseline is the one a human has
  // to act on; the quota fixes itself either way.
  if (obs.needsResync) {
    return {
      ok: false,
      phase: 'error',
      failure: 'needs-resync',
      message:
        obs.failureReason ??
        'This folder has no usable two-way baseline yet. Run a resync to establish one.',
      needsResync: true,
    };
  }
  // Also ahead of the quota branch, and for the same reason: waiting for the window to roll does
  // not shrink a file. Given `quota-exceeded`'s pause-don't-park handling, folding this in would
  // retry an impossible upload once a day forever without ever surfacing that a human must act.
  if (obs.fileTooLarge) {
    return {
      ok: false,
      phase: 'error',
      failure: 'file-too-large',
      message: obs.failureReason ?? "A file exceeds Scramble's per-file size limit",
      needsResync: false,
    };
  }
  // Checked ahead of the generic fallback: a quota 403 is not retryable right now and never means
  // the pair needs a resync, so it must not fall into `rclone-error`'s "just try again" framing —
  // that would have the scheduler retry straight into the same 403 (CODEBASE.md gotcha).
  if (obs.quotaExceeded) {
    return {
      ok: false,
      phase: 'error',
      failure: 'quota-exceeded',
      message: obs.failureReason ?? "Today's 70 GB upload quota is used up",
      needsResync: false,
    };
  }
  if (obs.safetyAbort) {
    return {
      ok: false,
      phase: 'error',
      failure: 'safety-abort',
      message: `Sync stopped by a safety check: ${stripForceAdvice(obs.failureReason) ?? 'unexpectedly large change'}`,
      needsResync: false,
    };
  }
  if (obs.retryableAbort) {
    // rclone explicitly said no resync is needed. Saying otherwise would nudge the user towards
    // the one operation that can overwrite the cloud copy of a folder.
    return {
      ok: false,
      phase: 'error',
      failure: 'rclone-error',
      message: `Sync stopped early and can simply be retried: ${obs.failureReason ?? 'bisync aborted'}`,
      needsResync: false,
    };
  }
  return {
    ok: false,
    phase: 'error',
    failure: 'rclone-error',
    message: obs.failureReason ?? `rclone exited with code ${String(outcome.code)}`,
    needsResync: obs.needsResync,
  };
}

function emptyProgress(
  vaultId: string,
  pairId: string,
  jobId: string,
  phase: SyncJobPhase,
): SyncProgressSnapshot {
  return { vaultId, pairId, jobId, phase, transferredBytes: 0, files: 0, errors: 0 };
}

/** Human-readable bytes for a user-facing message. Decimal GB, because the quota is quoted that way. */
function gb(bytes: number): string {
  const value = bytes / 1_000_000_000;
  return `${value < 10 ? value.toFixed(1) : String(Math.round(value))} GB`;
}

/**
 * The sentence the user reads instead of watching a 113 GB folder fail overnight.
 *
 * States the size, what is left, and — crucially — what happens next, because "this doesn't fit"
 * without "here's the plan" is just an error message with extra steps.
 */
function messageForPlan(plan: SyncPlan, kind: SyncJobKind): string {
  if (plan.bytes === 0) {
    // Only reachable for a predicted conflict: a bisync dry-run reports 0 bytes for a file changed
    // on both sides, yet the real run keeps BOTH copies. "Would upload 0 GB … fits once the window
    // rolls" is nonsense to read; say what is actually being waited for.
    return (
      `A file changed on both sides, so both copies will be kept — their size cannot be measured in advance, ` +
      `and only ${gb(plan.remainingBytes)} of today's ${gb(plan.budgetBytes)} plan is left. ` +
      `It runs once the daily window rolls.`
    );
  }
  const head =
    `This would upload ${gb(plan.bytes)} (${plan.files.toLocaleString('en')} files); ` +
    `${gb(plan.remainingBytes)} of today's ${gb(plan.budgetBytes)} plan is left`;
  if (plan.daysNeeded !== undefined) {
    // The backup branch promises daily parts again — and only because staging now exists to keep
    // the promise. This sentence lost that clause once already: it advertised a button
    // `#choicesFor` did not offer, caught by running it against the real 123 GB folder. The rule it
    // left behind is that the wording may only describe what the *same hold's* `choices` can
    // actually do. A two-way pair never earns it: `--max-transfer` on a bisync is verified to abort
    // with "Must run --resync to recover", so there is no capped run to offer.
    return kind === 'backup'
      ? `${head}. It needs about ${String(plan.daysNeeded)} days of allowance — LowScramble can send it a day at a time.`
      : `${head}. It needs about ${String(plan.daysNeeded)} days of allowance, and a two-way folder has to arrive in one run, so nothing was started.`;
  }
  return `${head}. It fits once the daily window rolls.`;
}

function emptyObservations(): RunObservations {
  return {
    conflictPaths: [],
    safetyAbort: false,
    needsResync: false,
    retryableAbort: false,
    accessCheckFailed: false,
    quotaExceeded: false,
    fileTooLarge: false,
    transferBudgetReached: false,
    bisyncSuccessful: false,
    logTail: [],
  };
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** One line for `FolderPairStatus.lastSync.summary`, built from rclone's final stats sample. */
function summarise(obs: RunObservations): string {
  const stats = obs.stats;
  if (stats === undefined) return 'Up to date';
  const parts: string[] = [];
  if (stats.transfers > 0) parts.push(`${String(stats.transfers)} file(s) transferred`);
  if (stats.deletes > 0) parts.push(`${String(stats.deletes)} deletion(s) applied`);
  if (stats.errors > 0) parts.push(`${String(stats.errors)} error(s)`);
  return parts.length === 0 ? 'Up to date' : parts.join(', ');
}

/**
 * Remove rclone's own "Run with --force if desired." advice from a safety-abort reason.
 *
 * rclone appends it to every abort message, and passing it through verbatim would have the GUI
 * telling the user to do the one thing ADR-0005 forbids — `--force` does not raise the threshold,
 * it disables the check entirely, so a 6-file abort and a 60 000-file abort look identical after
 * it. The numbers stay; the advice goes. The verbatim line is still in `logTail` for diagnostics.
 */
export function stripForceAdvice(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  return reason.replace(/\s*Run with --force if desired\.?\s*$/, '').trim();
}

function describeError(err: unknown): string {
  if (err instanceof SyncArgsError || err instanceof SyncEngineError) return err.message;
  return err instanceof Error ? err.message : String(err);
}
