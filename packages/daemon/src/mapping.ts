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

import type { sync as coreSync, transport as coreTransport } from '@lowscramble/core';
import type { VaultState } from '@lowscramble/core';
import type {
  BridgeInfo,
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
 * `BridgeStatus` → `BridgeInfo`. The internal `condition` (`auth-failed`, `logged-out`, …) is
 * dropped from the wire shape on purpose — it is reported through `DaemonStatus.issues` and
 * `loggedIn` instead, where the GUI already looks for anything the user has to act on.
 */
export function mapBridge(status: coreTransport.BridgeStatus): BridgeInfo {
  return {
    running: status.running,
    url: status.url,
    healthy: status.healthy,
    ...(status.lastError !== undefined ? { lastError: status.lastError } : {}),
    restarts: status.restarts,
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
