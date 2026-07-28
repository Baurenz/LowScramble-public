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

import type { FolderPair, Vault } from '@lowscramble/core';
import type {
  ActivityEntry,
  BridgeInfo,
  DaemonStatus,
  DeviceSettingsPatch,
  FolderAddInput,
  FolderPatch,
  FsEntry,
  QuotaChoice,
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

  // ── conflicts ────────────────────────────────────────────────────────────────
  listConflicts(vaultId?: string): SyncConflict[];
  resolveConflict(vaultId: string, pairId: string, path: string, keep: 'local' | 'remote'): Promise<void>;

  // ── settings ─────────────────────────────────────────────────────────────────
  /** Must already be stripped of anything secret-shaped — see `Daemon.getSettings`. */
  getSettings(): { device: unknown; global: unknown };
  patchSettings(patch: DeviceSettingsPatch): Promise<void>;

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
