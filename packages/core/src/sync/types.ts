/**
 * Internal sync-engine types.
 *
 * These are **core's own** shapes. The wire DTOs (`SyncProgress`, `SyncConflict`, `SyncPhase`) live
 * in `@lowscramble/ipc`, and the daemon maps between them — `core` must never import `ipc`, or the
 * package graph gains a cycle. The field names here deliberately mirror the wire shapes so the
 * daemon's mapping stays a near-identity, but the two are free to diverge.
 */

import type { VaultMode } from '../vaults/types.js';

/**
 * What a job is doing. A superset of `ipc`'s `SyncPhase`: `starting`/`finalising` are engine-side
 * detail the daemon folds into `checking`/`transferring` when it maps outward.
 */
export type SyncJobPhase =
  | 'queued'
  | 'starting'
  | 'checking'
  | 'transferring'
  | 'finalising'
  | 'done'
  | 'conflict'
  /**
   * Nothing ran and nothing is broken — a decision is waiting for the user. Today that means
   * `quota-plan-required`. Kept apart from `error` for the same reason `conflict` is: a red "sync
   * failed" for a run that was *correctly declined before it started* teaches the user to ignore
   * the colour that is supposed to mean something went wrong.
   */
  | 'blocked'
  | 'error'
  | 'cancelled';

/** Terminal phases — a job in one of these will never emit progress again. */
export const TERMINAL_PHASES: ReadonlySet<SyncJobPhase> = new Set<SyncJobPhase>([
  'done',
  'conflict',
  // A declined run is settled: nothing more will ever arrive for it. Omitting it strands a
  // spinner in a connected GUI, because the frame that would clear it is the one being held back.
  'blocked',
  'error',
  'cancelled',
]);

/** Why the engine started this job. Surfaced in activity entries. */
export type SyncTrigger = 'manual' | 'schedule' | 'startup' | 'retry';

/**
 * What kind of rclone run this is.
 *
 * `resync` is deliberately its own kind rather than a flag on `sync`: it is the one operation that
 * can overwrite the cloud copy wholesale, so it must never be reachable by accident from the
 * scheduler or from a plain "sync now".
 */
export type SyncJobKind = 'sync' | 'backup' | 'resync';

export interface SyncProgressSnapshot {
  vaultId: string;
  pairId: string;
  jobId: string;
  phase: SyncJobPhase;
  transferredBytes: number;
  totalBytes?: number;
  /** Files transferred so far. */
  files: number;
  totalFiles?: number;
  errors: number;
  etaSeconds?: number;
  speedBps?: number;
  currentFile?: string;
  /**
   * Total size of the local folder, when it could be measured. Everything else here is per-RUN;
   * this is the only figure that lets a client say how much of the folder is stored overall. See
   * the wire type's `sourceTotalBytes` for the derivation, and `folderSize.ts` for why it can be
   * absent or incomplete.
   */
  sourceTotalBytes?: number;
  /** `false` when the measuring walk was cut short — the total is a lower bound. */
  sourceTotalComplete?: boolean;
}

/**
 * How a job failed, in terms the GUI can branch on.
 *
 *  - `needs-resync`  bisync has no usable baseline. **Requires an explicit user action** — the
 *                    engine never resyncs on its own (a wrong-direction resync destroys data).
 *  - `safety-abort`  bisync's own guard fired (too many deletes / all files changed). ADR-0005
 *                    forbids passing `--force` through this automatically.
 *  - `access-check`  the `--check-access` marker was missing on one side — usually an unmounted
 *                    disk or a half-initialised remote. Also implies `needs-resync`.
 *  - `quota-exceeded` the account's rolling-day upload allowance is spent. **A clock, not a fault**
 *                    — the scheduler pauses until the window reopens and does not count it towards
 *                    giving up on the pair.
 *  - `file-too-large` a file exceeds Scramble's per-file limit. Deliberately NOT `quota-exceeded`:
 *                    waiting does not fix it, so it takes the ordinary back-off-then-park path.
 *  - `quota-plan-required` the run was **refused before a single byte moved** because what it would
 *                    upload does not fit under today's ceiling. **Not an error** — nothing is
 *                    broken and nothing was damaged; the user has a decision to make. The `plan`
 *                    field carries the numbers that decision needs.
 *  - `cancelled`     the user (or a vault lock / daemon shutdown) stopped the job.
 *  - `rclone-error`  rclone exited non-zero for any other reason.
 *  - `spawn-error`   rclone could not be started at all (missing binary, EACCES).
 *  - `precondition`  the engine refused to run: vault locked, pair disabled, bad arguments.
 */
export type SyncFailureKind =
  | 'needs-resync'
  | 'safety-abort'
  | 'access-check'
  | 'quota-exceeded'
  | 'file-too-large'
  | 'quota-plan-required'
  | 'cancelled'
  | 'rclone-error'
  | 'spawn-error'
  | 'precondition';

/**
 * A file that changed on both sides. Per ADR-0005 the engine never picks a winner — bisync has
 * already renamed **both** copies and cross-copied them, so both versions exist on both sides.
 */
export interface DetectedConflict {
  vaultId: string;
  pairId: string;
  /** Path relative to the pair's local root, as rclone reported it. */
  path: string;
  detectedAt: string;
  /** Relative path of the copy that came from Path1 (this device). */
  localCopy: string;
  /** Relative path of the copy that came from Path2 (the vault). */
  remoteCopy: string;
  localSize?: number;
  remoteSize?: number;
  localModified?: string;
  /**
   * The bridge exposes no remote modtime (ADR-0005), so when this is populated at all it is an
   * *upload* time, not an authoring time. Callers must label it as such.
   */
  remoteUploadedAt?: string;
}

/** Which side of a conflict the user chose to keep. */
export type ConflictKeep = 'local' | 'remote';

export interface SyncJobResult {
  jobId: string;
  vaultId: string;
  pairId: string;
  kind: SyncJobKind;
  mode: VaultMode;
  trigger: SyncTrigger;
  ok: boolean;
  phase: SyncJobPhase;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  failure?: SyncFailureKind;
  /** One line, safe to show a user and safe to log — rclone never prints its own environment. */
  message: string;
  /** True when the pair needs an explicit `--resync` before it can two-way sync again. */
  needsResync: boolean;
  conflicts: DetectedConflict[];
  progress: SyncProgressSnapshot;
  /** Last few rclone log lines, for the diagnostics pane. Bounded. */
  logTail: string[];
  /**
   * What the pre-flight estimate found.
   *
   * Present when the run was refused as `quota-plan-required` — everything the GUI needs to ask the
   * user how to proceed — **and** on a capped (staged) run, where it is the fresh measurement of
   * what is still left to send. Those are the two moments the numbers are worth persisting.
   */
  plan?: SyncPlan;
  /**
   * The run stopped because it reached its byte budget, not because it finished.
   *
   * Only ever true on a capped backup run. **`ok` is also true** — the run did exactly what it was
   * told — so this is the only thing distinguishing "the folder is fully uploaded" from "today's
   * slice is done and there is more tomorrow". Without it a staged pair looks complete after its
   * first slice and the staging is torn down with 100 GB still on disk.
   */
  budgetReached?: boolean;
  /**
   * What the run changed, from rclone's final stats — present only when rclone reported stats.
   * `deletes` counts deleted files, `deletedDirs` removed directories, `renames` server-side moves
   * (a `--backup-dir` "deletion" is a move). Read by the after-change hook, which must fire only
   * when something actually changed; the one-line `message` is for people, not for this.
   */
  changes?: { transfers: number; deletes: number; deletedDirs: number; renames: number };
}

/** True when a run transferred, deleted or moved at least one file or directory. */
export function resultChangedFiles(result: Pick<SyncJobResult, 'changes'>): boolean {
  const c = result.changes;
  return c !== undefined && c.transfers + c.deletes + c.deletedDirs + c.renames > 0;
}

/**
 * A pre-flight answer to "what would this run actually upload, and does it fit?".
 *
 * Produced by an rclone `--dry-run` of the *real* argv, so it reflects the same filters, the same
 * excludes and the same direction as the run it is predicting — not a separate guess that could
 * drift from it.
 */
export interface SyncPlan {
  /** Files that would transfer. */
  files: number;
  /**
   * Bytes that would transfer.
   *
   * On a two-way pair this counts **both directions**, while the quota only charges uploads — so
   * it is an over-estimate exactly when a run is mostly downloads. That is the safe direction, and
   * it is near-exact in the case that actually matters (a big first sync, which is all upload).
   */
  bytes: number;
  /**
   * `exact` — rclone listed both sides and this is what it would move.
   * `estimate` — a bound, not a measurement. **Never present an estimate as exact.**
   */
  confidence: 'exact' | 'estimate';
  /** Bytes still allowed under the ceiling at the moment the plan was made. */
  remainingBytes: number;
  /** The ceiling itself, so the GUI can say "56 of 70 GB" without recomputing it. */
  budgetBytes: number;
  /** Epoch ms when enough budget frees up — only when waiting can actually help. */
  retryAt?: number;
  /** Whole days of budget the plan needs, when no amount of waiting is enough in one day. */
  daysNeeded?: number;
}

/** A job the engine knows about: queued, running, or most-recently finished. */
export interface SyncJobRecord {
  jobId: string;
  vaultId: string;
  pairId: string;
  kind: SyncJobKind;
  mode: VaultMode;
  trigger: SyncTrigger;
  phase: SyncJobPhase;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  progress: SyncProgressSnapshot;
  result?: SyncJobResult;
}

/**
 * Everything the engine needs to address one vault's rclone remote.
 *
 * `env` carries `RCLONE_CONFIG_*` variables including **obscured vault passwords**. It is handed
 * straight to `spawn()` and must never be logged, serialised, or put in an error message.
 */
export interface SyncTarget {
  /** rclone remote name for the vault, e.g. `v_9f1c…` (from `remoteNameForVault`). */
  remoteName: string;
  /** Complete child environment. Never log. */
  env: Record<string, string>;
  /**
   * Folder on this remote under which backup-mode deletions are parked. Omit for the remote root.
   *
   * Only a target whose remote is NOT already scoped to what LowScramble manages needs to set this
   * — see `BackupArgsInput.trashRoot` for why a direct SSH target does and a vault does not.
   */
  trashRoot?: string;
  /**
   * How many files this destination can usefully take at once. Omit for rclone's default.
   *
   * A property of the far end's disk, not of the engine — see `CommonArgsInput.transfers`.
   */
  transfers?: number;
  /**
   * Patterns this DESTINATION cannot store, appended after the pair's own excludes on every run.
   *
   * Same "the destination decides" rule as `trashRoot`/`transfers`: a pair's excludes say what the
   * user wants left out, these say what the far end would refuse anyway. Kept on the target rather
   * than folded into `DEFAULT_EXCLUDES` because they are NOT universal — the Scramble bridge cannot
   * store a non-BMP filename (`WEBDAV_UNSYNCABLE_NAME_EXCLUDES`), while an SFTP target stores it
   * fine and is exactly where such a file must keep going.
   */
  excludes?: readonly string[];
}
