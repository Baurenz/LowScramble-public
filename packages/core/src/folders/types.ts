/**
 * The folder-centric domain model: ONE folder on this device, N destinations.
 *
 * ## Why this exists
 *
 * Until now a "thing being synced" was modelled twice, in two unrelated shapes: a `FolderPair`
 * inside a `Vault` (Scramble Cloud, crypto-keyed, quota-metered) and a `DirectFolderPair` under a
 * `DirectTarget` (the user's own hardware over SFTP, no crypto layer of ours, no quota). That split
 * is an *implementation* fact — two transports — and it leaked all the way into the UI as two
 * unrelated add-folder wizards, so "sync this folder to the cloud AND to my NAS" meant configuring
 * the same directory twice, in two places, with no connection between them.
 *
 * Here, the folder is the thing the user names, and where it goes is a list. `C:\PRIMARY_SHARE`
 * is one {@link SyncFolder} with a Scramble destination and a NAS destination, not two records that
 * happen to share a string.
 *
 * ## What did NOT change, and must not
 *
 * `Vault` is still the crypto/keying unit exactly as ADR-0014 defines it — a `ScrambleDestination`
 * *references* one by id. Hiding vaults from the UI (they are auto-created and auto-reused) is a
 * presentation decision; it is emphatically not a decision to stop having them. Anything that needs
 * a key still goes through `VaultManager`.
 *
 * ## Device-local, always
 *
 * A `SyncFolder` carries `localPath`, so like `FolderPair` and `DirectFolderPair` before it, it
 * lives in `DeviceSettings` and **never** in `global.json`. `assertGlobalIsSyncSafe` enforces that
 * at runtime on every save; this module simply must never tempt a caller to put it elsewhere.
 */

import type { DirectPairEvents } from '../direct/events/config.js';
import type { UploadPriority, VaultMode } from '../vaults/types.js';

/** How one destination's last run ended. Mirrors the shape both old pair types carried. */
export interface DestinationRunResult {
  at: string;
  ok: boolean;
  summary: string;
  /** A deliberate stop (user pressed Stop, shutdown). Never rendered as a fault. */
  cancelled?: boolean;
}

interface DestinationBase {
  /**
   * Globally unique across ALL folders, not merely within this one.
   *
   * It is the sync engine's job key and a path segment in the per-destination bisync workdir, so
   * two destinations sharing an id would share a baseline — which is the one way to make bisync
   * propagate one destination's deletions to another. Validated with `isPathSegment` at load time
   * for the same reason vault and pair ids already are.
   */
  id: string;
  /** Slash-separated, never leading-slash — the same shape `remoteSubpath` has always had. */
  remoteSubpath: string;
  /**
   * Per DESTINATION, and always explicit.
   *
   * The old `DirectFolderPair` had no `mode` field at all because there was only one mode; a folder
   * that goes two-way to homeserver and one-way to the NAS is exactly why that no longer holds.
   */
  mode: VaultMode;
  enabled: boolean;
  /** Unioned with the folder's own `excludes`; never replaces them. */
  excludes: string[];
  lastSyncedAt?: string;
  lastResult?: DestinationRunResult;
}

/** Scramble Cloud, through a vault (the crypto/keying unit — ADR-0014). */
export interface ScrambleDestination extends DestinationBase {
  kind: 'scramble';
  vaultId: string;
}

/** The user's own hardware over SSH/SFTP. No crypto layer of ours, no upload allowance. */
export interface DirectDestination extends DestinationBase {
  kind: 'direct';
  targetId: string;
  /** Optional event-triggered sync config — see `direct/events/config.ts`. Absent = unchanged. */
  events?: DirectPairEvents;
}

export type SyncDestination = ScrambleDestination | DirectDestination;

export interface SyncFolder {
  /** `isPathSegment`; names nothing on disk by itself — destinations own the workdirs. */
  id: string;
  displayName: string;
  /** Absolute, on THIS device. Never leaves the machine. */
  localPath: string;
  /** Folder-level; unioned into every destination's own list. */
  excludes: string[];
  /** Master switch: off stops every destination, whatever each one says. */
  enabled: boolean;
  /** Orders this folder against others for the ONE shared Scramble allowance. */
  uploadPriority?: UploadPriority;
  scheduleIntervalSeconds?: number;
  destinations: SyncDestination[];
  createdAt: string;
  updatedAt: string;
}

export function isScramble(d: SyncDestination): d is ScrambleDestination {
  return d.kind === 'scramble';
}

export function isDirect(d: SyncDestination): d is DirectDestination {
  return d.kind === 'direct';
}

/**
 * The id of the thing this destination sends to — a vault id, or a direct target id.
 *
 * Every piece of existing per-scope keying (`pairStateDir`, `resolveSyncTarget`,
 * `SyncProgress.vaultId`, `QuotaHoldStore`) is written against exactly one such id, so feeding it
 * this keeps all of them working unchanged rather than needing a parallel set for direct pairs.
 */
export function scopeIdOf(d: SyncDestination): string {
  return isScramble(d) ? d.vaultId : d.targetId;
}

/** Every exclude that applies to one destination: the folder's, then the destination's own. */
export function effectiveExcludes(folder: SyncFolder, d: SyncDestination): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const pattern of [...folder.excludes, ...d.excludes]) {
    const trimmed = pattern.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
