/**
 * The surface the control handler is written against.
 *
 * `Daemon` implements it over the real engine; tests implement it with fakes. Keeping the handler
 * behind this interface is what makes "every op is handled, every error maps to the right code,
 * no secret is ever in a response" testable without a live rclone, a live bridge, or a keystore.
 *
 * Every method here takes **already-validated** arguments — validation is the handler's job, and
 * doing it in one place is why the ports can stay this plain.
 */

import type { DirectFolderPair, DirectTarget, FolderPair, Vault } from '@lowscramble/core';
import type {
  ActivityEntry,
  BridgeInfo,
  ControlResultMap,
  DaemonStatus,
  DeviceSettingsPatch,
  DirectFolderAddInput,
  DirectFolderPairInfo,
  DirectFolderPatch,
  DirectTargetCreateInput,
  DirectTargetPatch,
  DirectTargetStatus,
  FolderAddInput,
  FolderPatch,
  FsEntry,
  MachineBackupCreateInput,
  MachineBackupInfo,
  NetworkGateInfo,
  MachineBackupPatch,
  MachineBackupStatus,
  QuotaChoice,
  RestorePointInfo,
  RestoreProofReport,
  RestoreProofSummary,
  SyncConflict,
  VaultCreateInput,
  VaultPatch,
  VaultUiState,
} from '@lowscramble/ipc';
import type { FsListResult } from './fsBrowse.js';

export type { FsListResult };

export interface DaemonPorts {
  // ── status & session ─────────────────────────────────────────────────────────
  status(): Promise<DaemonStatus>;
  /** @returns whether a second factor is now being awaited (`login.verify`). */
  login(email: string, password: string): Promise<{ needsVerification: boolean }>;
  loginVerify(code: string): Promise<void>;
  logout(): Promise<void>;

  // ── vaults ───────────────────────────────────────────────────────────────────
  listVaults(): Vault[];
  createVault(input: VaultCreateInput): Promise<Vault>;
  updateVault(vaultId: string, patch: VaultPatch): Promise<Vault>;
  deleteVault(vaultId: string, deleteRemote: boolean): Promise<void>;
  unlockVault(vaultId: string, passphrase: string): Promise<VaultUiState>;
  lockVault(vaultId: string): Promise<VaultUiState>;

  // ── folder pairs ─────────────────────────────────────────────────────────────
  addFolder(input: FolderAddInput): Promise<FolderPair>;
  updateFolder(vaultId: string, pairId: string, patch: FolderPatch): Promise<FolderPair>;
  removeFolder(vaultId: string, pairId: string): Promise<void>;

  // ── sync ─────────────────────────────────────────────────────────────────────
  /** Queues the work and returns immediately — the job ids, not the results. */
  syncNow(vaultId: string, pairId?: string): Promise<string[]>;
  cancelSync(vaultId: string, pairId?: string): Promise<string[]>;
  resync(vaultId: string, pairId: string): Promise<string>;
  /**
   * Answer a pair's `needs-decision` hold.
   *
   * Refuses any `choice` the daemon did not itself advertise for that hold, so the list a client
   * renders and the list the daemon honours are the same computation — a client cannot invent a
   * fifth option or apply one that only makes sense for another pair's mode.
   */
  decideQuotaPlan(
    vaultId: string,
    pairId: string,
    choice: QuotaChoice,
  ): Promise<{ accepted: true; jobId?: string; resumesAt?: number }>;
  /** End a standing `daily` arrangement. Idempotent — a pair that is not staged is a no-op. */
  stopStaging(vaultId: string, pairId: string): Promise<void>;

  // ── direct sync targets (no Scramble Cloud involved) ──────────────────────────
  /** Targets WITH their folder pairs — the wire contract is `DirectTargetStatus[]`, not bare targets. */
  listDirectTargets(): Promise<DirectTargetStatus[]>;
  createDirectTarget(input: DirectTargetCreateInput): Promise<DirectTarget>;
  updateDirectTarget(targetId: string, patch: DirectTargetPatch): Promise<DirectTarget>;
  removeDirectTarget(targetId: string): Promise<void>;
  /**
   * True when some direct pair's `events` block (hints or afterChange) points at this target —
   * i.e. its connection details decide where the daemon runs a remote command. ADR-0007: such a
   * target's connection may only be changed over the local socket/pipe.
   */
  directTargetUsedByEvents(targetId: string): boolean;
  addDirectFolder(input: DirectFolderAddInput): Promise<DirectFolderPairInfo>;
  updateDirectFolder(
    targetId: string,
    pairId: string,
    patch: DirectFolderPatch,
  ): Promise<DirectFolderPairInfo>;
  removeDirectFolder(targetId: string, pairId: string): Promise<void>;
  directSyncNow(targetId: string, pairId?: string): Promise<string[]>;
  directCancelSync(targetId: string, pairId?: string): Promise<string[]>;
  /** Re-establish a two-way direct pair's bisync baseline. Mirrors `resync` for vault pairs. */
  directResync(targetId: string, pairId: string): Promise<string>;

  // ── machine backups (restic restore points) ──────────────────────────────────
  /** Machines WITH their live status — the wire contract is `MachineBackupStatus[]`. */
  listMachineBackups(): Promise<MachineBackupStatus[]>;
  createMachineBackup(input: MachineBackupCreateInput): Promise<MachineBackupInfo>;
  /** Also the pause switch (`patch.enabled`). */
  updateMachineBackup(machineId: string, patch: MachineBackupPatch): Promise<MachineBackupInfo>;
  /** Records a restore-test result against the machine; the daemon stamps the time. Returns the new reading. */
  recordMachineProof(machineId: string, report: RestoreProofReport): Promise<RestoreProofSummary>;
  /** Forgets the configuration only — the restic repository and its snapshots are left intact. */
  removeMachineBackup(machineId: string): Promise<void>;
  /** Queues the work and returns the run id, not the result. */
  runMachineBackup(machineId: string): Promise<string>;
  /** @returns whether there was a run to stop. Stopping is lossless — restic keeps its packs. */
  cancelMachineBackup(machineId: string): Promise<boolean>;
  /** The connection's cost and the person's standing answer about it. */
  networkStatus(): Promise<NetworkGateInfo>;
  /** The person's answer to "this connection is metered". Rejects a nonsense `capBytes` with `bad_request`. */
  networkDecide(
    choice: 'allow' | 'wait' | 'trust-network',
    capBytes?: number,
    expectedNetwork?: string,
  ): Promise<NetworkGateInfo>;
  /** Lists the repository's snapshots. Costs a listing over the bridge — never call it on a poll. */
  listRestorePoints(machineId: string, limit?: number): Promise<RestorePointInfo[]>;
  /** Lists ONE directory inside a restore point. Never recursive — see the op's contract. */
  browseRestorePoint(input: {
    machineId: string;
    snapshotId: string;
    path?: string;
    limit?: number;
  }): Promise<ControlResultMap['backup.browse']>;
  /** Queues the restore and returns its id, not its result. */
  restoreFromBackup(input: {
    machineId: string;
    snapshotId: string;
    target: string;
    include?: string[];
    dryRun?: boolean;
    verify?: boolean;
    allowNonEmpty?: boolean;
  }): Promise<ControlResultMap['backup.restore']>;
  /** @returns whether there was a restore to stop. What was already written stays on disk. */
  cancelRestore(machineId: string): Promise<boolean>;

  // ── conflicts ────────────────────────────────────────────────────────────────
  listConflicts(vaultId?: string): SyncConflict[];
  resolveConflict(vaultId: string, pairId: string, path: string, keep: 'local' | 'remote'): Promise<void>;

  // ── settings ─────────────────────────────────────────────────────────────────
  /** Must already be stripped of anything secret-shaped — see `Daemon.getSettings`. */
  getSettings(): { device: unknown; global: unknown };
  /**
   * Persist a validated patch. Returns which of the patched fields are saved but **not live yet**
   * (see `ControlResultMap['settings.set']`) — never `void`: "we wrote it" and "it is in effect"
   * are different facts, and collapsing them is the same silent lie this op used to tell by
   * dropping fields it did not recognise.
   */
  patchSettings(patch: DeviceSettingsPatch): Promise<{ ok: true; restartRequired?: string[] }>;

  // ── browsing & diagnostics ───────────────────────────────────────────────────
  listDirectory(path: string): Promise<FsListResult>;
  listRoots(): Promise<FsEntry[]>;
  listActivity(vaultId?: string, limit?: number): ActivityEntry[];
  restartBridge(): Promise<BridgeInfo>;

  /**
   * Voluntary shutdown: refuse new work, let any running job drain naturally up to `timeoutMs`,
   * then exit the process. Returns synchronously-ish — `accepted: false` only when a shutdown is
   * already in progress; the actual drain-and-exit happens in the background, well after the
   * response for this very request has gone out over the control socket (see `Daemon`'s
   * implementation for why that ordering is safe).
   */
  requestGracefulShutdown(timeoutMs: number): { accepted: boolean };

  /**
   * True from the moment a graceful shutdown is accepted until the process exits. The handler
   * refuses every other mutating op while it holds, so nothing can change vault/folder/settings
   * state — or cancel the very job the drain is waiting on — during a window that can legitimately
   * last minutes.
   */
  isShuttingDown(): boolean;

  /**
   * Measure this daemon's own bridge throughput. Refuses while a sync job is running — the probe
   * would both skew the measurement and compete with real work for the one bridge (ADR-0011).
   */
  runSpeedTest(probeBytes?: number): Promise<import('@lowscramble/core').diag.SpeedTestReport>;
}
