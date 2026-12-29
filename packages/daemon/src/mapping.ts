/**
 * `core` → `ipc` DTO mapping. This is the seam the dependency rule exists for: `core` must never
 * import `ipc` (that would make the package graph a cycle), so the daemon — which depends on both
 * — is the only place the two vocabularies meet.
 *
 * The shapes are deliberately near-identical, so most of this is a field-for-field copy. The two
 * places they genuinely differ are worth reading:
 *
 *  - `SyncJobPhase` has engine-internal phases (`starting`, `finalising`) that the wire contract
 *    does not; they fold into `checking`/`transferring`.
 *  - `DetectedConflict` carries the `.conflict1`/`.conflict2` copy names, which are an
 *    implementation detail of ADR-0005's `--conflict-loser num`. The wire `SyncConflict` does not,
 *    because a client must resolve by *path* (through `conflict.resolve`), never by renaming files
 *    behind bisync's back.
 */

import { shadowCopy } from '@lowscramble/core';
import type { sync as coreSync, transport as coreTransport } from '@lowscramble/core';
import type { MachineBackupProgress, RestorePoint, VaultState } from '@lowscramble/core';
import type {
  BridgeInfo,
  MachineBackupProgressInfo,
  RestorePointInfo,
  SyncConflict,
  SyncPhase,
  SyncPlanInfo,
  SyncProgress,
  VaultUiState,
} from '@lowscramble/ipc';

export function mapPhase(phase: coreSync.SyncJobPhase): SyncPhase {
  switch (phase) {
    case 'queued':
      return 'queued';
    case 'starting':
    case 'checking':
      return 'checking';
    case 'transferring':
    case 'finalising':
      return 'transferring';
    case 'done':
      return 'done';
    case 'conflict':
      return 'conflict';
    case 'blocked':
      return 'blocked';
    case 'error':
      return 'error';
    case 'cancelled':
      return 'cancelled';
    default: {
      const exhaustive: never = phase;
      void exhaustive;
      return 'idle';
    }
  }
}

export function mapProgress(snapshot: coreSync.SyncProgressSnapshot): SyncProgress {
  return {
    vaultId: snapshot.vaultId,
    pairId: snapshot.pairId,
    jobId: snapshot.jobId,
    phase: mapPhase(snapshot.phase),
    transferredBytes: snapshot.transferredBytes,
    ...(snapshot.totalBytes !== undefined ? { totalBytes: snapshot.totalBytes } : {}),
    files: snapshot.files,
    ...(snapshot.totalFiles !== undefined ? { totalFiles: snapshot.totalFiles } : {}),
    errors: snapshot.errors,
    ...(snapshot.etaSeconds !== undefined ? { etaSeconds: snapshot.etaSeconds } : {}),
    ...(snapshot.speedBps !== undefined ? { speedBps: snapshot.speedBps } : {}),
    ...(snapshot.currentFile !== undefined ? { currentFile: snapshot.currentFile } : {}),
  };
}

/**
 * A machine backup's live frame → the wire shape.
 *
 * Field-for-field, and deliberately its own event rather than a `SyncProgress`: restic's `scanning`
 * phase has no `SyncPhase` to fold into, and putting a machine id in `SyncProgress.vaultId` would
 * file a whole-machine capture into the renderer's per-folder progress map.
 */
export function mapMachineProgress(progress: MachineBackupProgress): MachineBackupProgressInfo {
  return {
    machineId: progress.machineId,
    runId: progress.runId,
    phase: progress.phase,
    filesDone: progress.filesDone,
    bytesDone: progress.bytesDone,
    errors: progress.errors,
    ...(progress.totalFiles !== undefined ? { totalFiles: progress.totalFiles } : {}),
    ...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {}),
    ...(progress.percentDone !== undefined ? { percentDone: progress.percentDone } : {}),
    ...(progress.currentFile !== undefined ? { currentFile: progress.currentFile } : {}),
    ...(progress.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
    ...(progress.unreadable !== undefined ? { unreadable: progress.unreadable } : {}),
  };
}

/** One snapshot as restic listed it → the wire shape. `paths` is dropped: a client renders dates. */
export function mapRestorePoint(point: RestorePoint, damaged?: readonly string[]): RestorePointInfo {
  return {
    id: point.id,
    shortId: point.shortId,
    at: point.at,
    host: point.host,
    tags: [...point.tags],
    vssMissing: point.vssMissing,
    ...(shadowCopy.isDamagedSnapshot(point.id, damaged) ? { damaged: true } : {}),
    ...(point.sizeBytes !== undefined ? { sizeBytes: point.sizeBytes } : {}),
    ...(point.filesProcessed !== undefined ? { filesProcessed: point.filesProcessed } : {}),
  };
}

export function mapConflict(conflict: coreSync.DetectedConflict): SyncConflict {
  return {
    vaultId: conflict.vaultId,
    pairId: conflict.pairId,
    path: conflict.path,
    detectedAt: conflict.detectedAt,
    ...(conflict.localSize !== undefined ? { localSize: conflict.localSize } : {}),
    ...(conflict.remoteSize !== undefined ? { remoteSize: conflict.remoteSize } : {}),
    ...(conflict.localModified !== undefined ? { localModified: conflict.localModified } : {}),
    ...(conflict.remoteUploadedAt !== undefined ? { remoteUploadedAt: conflict.remoteUploadedAt } : {}),
  };
}

/**
 * `BridgeStatus` → `BridgeInfo`.
 *
 * `condition` used to be dropped here on purpose, on the grounds that anything the user must act on
 * already reaches them through `DaemonStatus.issues` and `loggedIn`. That was wrong for the states
 * nobody must act on: `healthy: false` alone cannot distinguish "spawned half a second ago" from
 * "wedged", so the GUI rendered `starting` as **Unhealthy** and offered a *Restart the bridge*
 * button — an action that aborts live transfers to fix a bridge that is merely booting. The
 * condition is now on the wire, and `bridgeRestartWorthwhile()` in `@lowscramble/ipc` is the single
 * place that decides whether the remedy is offered.
 */
export function mapBridge(status: coreTransport.BridgeStatus): BridgeInfo {
  return {
    running: status.running,
    url: status.url,
    healthy: status.healthy,
    ...(status.lastError !== undefined ? { lastError: status.lastError } : {}),
    restarts: status.restarts,
    condition: status.condition,
  };
}

/** `VaultState` and `VaultUiState` are the same three values; this makes the equality explicit. */
export function mapVaultState(state: VaultState): VaultUiState {
  return state;
}

/**
 * Core's `SyncPlan` → the wire shape.
 *
 * Conditional spreads throughout because `exactOptionalPropertyTypes` is on: assigning `undefined`
 * to an optional field does not compile, and would also put explicit `null`-ish keys on the wire.
 */
export function mapPlan(plan: coreSync.SyncPlan): SyncPlanInfo {
  return {
    files: plan.files,
    bytes: plan.bytes,
    confidence: plan.confidence,
    remainingBytes: plan.remainingBytes,
    budgetBytes: plan.budgetBytes,
    ...(plan.retryAt !== undefined ? { retryAt: plan.retryAt } : {}),
    ...(plan.daysNeeded !== undefined ? { daysNeeded: plan.daysNeeded } : {}),
  };
}
