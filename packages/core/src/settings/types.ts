import type {
  CryptOptions,
  VaultEncryption,
  VaultMode,
  VaultSchedule,
} from '../vaults/types.js';
import type { DirectTarget } from '../direct/types.js';
import type { MachineBackup } from '../backup/types.js';
import type { SyncFolder } from '../folders/types.js';

/**
 * Settings split into two disjoint shapes so that **secrets and device-local paths cannot leak
 * into the synced channel by type** — not merely by convention (SECURITY.md rule 4).
 */

/**
 * A vault as represented in GLOBAL (synced) settings: definition **minus keys and local paths**.
 * This is the ONLY vault shape that ever travels through the settings-sync channel.
 *
 * Note the absence of `folders` — folder pairs carry absolute local paths and therefore live
 * exclusively in {@link DeviceSettings}. Adding a `folders` field here would be a security bug.
 */
export interface GlobalVaultDef {
  id: string;
  name: string;
  scrambleRemotePath: string;
  defaultMode: VaultMode;
  /**
   * ADR-0014. Synced deliberately: it describes the *ciphertext in the cloud*, so every device has
   * to agree on it or one of them would read a crypt vault as plaintext. Non-secret — it says which
   * scheme is in use, never any key material.
   */
  encryption: VaultEncryption;
  crypt: CryptOptions;
  schedule: VaultSchedule;
  /**
   * ISO 8601. Optional so that documents written before these fields existed (and code
   * constructing a def literal without them) stay valid; `VaultManager` always writes them and
   * falls back to the document's own `updatedAt` when reading an older file.
   */
  createdAt?: string;
  /** ISO 8601; when this vault's *definition* last changed. */
  updatedAt?: string;
}

/** Config identical on every device and safe to sync. Contains NO secrets and NO local paths. */
export interface GlobalSettings {
  schemaVersion: number;
  vaults: GlobalVaultDef[];
  defaults: {
    syncIntervalSeconds: number;
    bandwidthKiBps?: number;
  };
  /** ISO 8601; last-write-wins across devices. */
  updatedAt: string;
}

/** Config unique to one device. NEVER synced verbatim. */
export interface DeviceSettings {
  schemaVersion: number;
  deviceId: string;
  deviceName: string;
  /**
   * Every folder synced from this device, to however many destinations it has — see
   * `folders/types.ts`. Device-local, same reasoning as the `FolderPair`/`DirectFolderPair` this
   * replaced: `localPath` is an absolute path on THIS machine, and `global.json` may never carry
   * one (`assertGlobalIsSyncSafe`).
   */
  folders: SyncFolder[];
  /**
   * SSH-reachable machines this device syncs straight to — no Scramble Cloud involved. Device-local
   * only, same reasoning as `folders`: a target's host/SSH-key path describes this machine's own
   * access to its own hardware, never something to hand to another device via the synced channel.
   */
  directTargets: DirectTarget[];
  /**
   * Whole machines this daemon captures into a restic repository on Scramble Cloud.
   *
   * Device-local for the same reason as everything above it, and one more: a machine backup says
   * *which daemon runs it*. "Every daemon backs up itself" is only true if the configuration cannot
   * travel — a synced list would have three daemons each trying to back up `C:/`.
   */
  machineBackups: MachineBackup[];
  bandwidthKiBps?: number;
  /**
   * Fraction of the daily upload cap a *planned* run may consume. Default 0.8.
   *
   * Device-local, not synced: it describes this machine's appetite, and the cap is per-account
   * while the ledger that measures it is per-device. The headroom it leaves is not superstition —
   * the ledger is a lower bound on account-wide usage (another device or Scramble's own apps can
   * spend quota this daemon never sees) and rclone's byte accounting excludes protocol overhead.
   */
  quotaCeilingFraction?: number;
  /** Start the daemon's sync scheduler on launch. Off = manual "sync now" only. */
  autoSyncEnabled: boolean;
  /** Launch the desktop GUI at login (desktop only; the daemon has its own systemd unit). */
  launchAtLogin: boolean;
  /** Absolute path to the rclone binary. Empty = resolve via PATH. */
  rclonePath?: string;
  /** Absolute path to the scramble-cli binary. Empty = resolve via PATH. */
  scrambleCliPath?: string;
  /**
   * Absolute path to the restic binary, for machine backups. Empty = resolve via PATH.
   *
   * Worth its own setting rather than assuming PATH: restic is usually installed by a package
   * manager whose shim directory a *service* manager's PATH does not include — the same trap
   * `systemd/launch.sh` exists for with node and scramble-cli.
   */
  resticPath?: string;
  updatedAt: string;
}

export const GLOBAL_SETTINGS_SCHEMA_VERSION = 3;
/** v5 replaced `folderPairs`/`directFolderPairs` with `folders` (see `folders/types.ts` and the
 * v4→v5 module docs in `migrations.ts`). `global.json` is unaffected and stays at v3. */
export const DEVICE_SETTINGS_SCHEMA_VERSION = 5;

/**
 * Location of the synced control area on Scramble.
 * `global.json` + `devices/<deviceId>.json` (non-secret device summary only).
 */
export const SETTINGS_SYNC_ROOT = '/_scramblesync';
