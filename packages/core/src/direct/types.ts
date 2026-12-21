/**
 * Direct sync targets: a folder synced straight to the user's own SSH-reachable hardware (a NAS, a
 * home server), with no Scramble Cloud involved at all.
 *
 * This is a deliberately separate model from {@link import('../vaults/types.js').Vault} — a `Vault`
 * is, by its own definition, "the crypto/keying unit" (see `vaults/types.ts`), and a direct target
 * has no crypto/keying unit whatsoever: no Scramble account, normally no crypt layer (it's the
 * user's own hardware already). Folding it into `Vault` would mean a permanently-meaningless
 * `scrambleRemotePath` and Scramble-only status fields (`conflictCount`, `staged`, `needsResync`)
 * that never apply. See the vault doc `features/Universal-Sync-Client.md` for the wider design this
 * is the first slice of, and the plan `Direct sync targets` for the full rationale.
 *
 * Defaults to one-way, local→remote (`rclone sync --backup-dir`, the same non-destructive
 * trash-on-delete behaviour as a `backup`-mode `Vault` pair). A pair may also be `mode: 'sync'`
 * (two-way, `rclone bisync`) — the same ADR-0005 argv the cloud path uses, gated per target on live
 * verification of modtime reliability over that target's transport (see `DECISIONS.md`). Promoting a
 * pair to `'sync'`, or moving its `remoteSubpath`, invalidates any bisync baseline and demands an
 * explicit resync — see `baselineInvalidatedBy` in the daemon.
 *
 * Device-local only, like {@link import('../vaults/types.js').FolderPair}: a target's host, SSH user
 * and key path describe *this machine's* access to *this machine's* hardware, so — same rule as
 * `FolderPair.localPath` — none of it may ever reach `GlobalSettings`/the synced settings channel.
 */

import type { VaultMode } from '../vaults/types.js';
import type { DirectPairEvents } from './events/config.js';

export type {
  DirectPairAfterChange,
  DirectPairEvents,
  DirectPairEventsInfo,
  DirectPairHints,
} from './events/config.js';

/** One SSH-reachable machine this device can sync directly to. */
export interface DirectTarget {
  /** Stable UUID. */
  id: string;
  /** User-facing name, e.g. "Synology NAS". */
  displayName: string;
  /** Hostname or IP — a Tailscale IP/MagicDNS name for the common case. */
  host: string;
  sshUser: string;
  /** Default 22. */
  port?: number;
  /** Absolute path to an SSH private key file on this device. rclone's `sftp` backend needs this
   *  explicitly — it does not do OpenSSH's own default-key/agent discovery. */
  sshKeyPath: string;
  /**
   * Absolute path to a `known_hosts`-format file pinning this host's key(s).
   *
   * **Must contain every host-key algorithm the server offers, not just one.** Verified live
   * 2026-08-15: a file with only the `ed25519` entry `ssh homeserver` had already trusted still failed
   * rclone's sftp connection with `knownhosts: key mismatch`, because rclone's Go SSH client
   * negotiated a different algorithm than OpenSSH's client did. A dedicated multi-algorithm capture
   * (`ssh-keyscan -t rsa,ecdsa,ed25519 <host>`) at target-creation time is required — the user's
   * ambient `~/.ssh/known_hosts` is not a safe substitute.
   */
  knownHostsFile?: string;
  /** Remote path new folder pairs default their subpath under, relative to whatever root the sftp
   *  session presents (which is not necessarily the filesystem root — see the NAS's `/volume1`
   *  case in the plan). */
  defaultRemoteBasePath: string;
  /**
   * A Windows UNC prefix (`\\server\share`) this target's files are ALSO reachable at, when the
   * user has that share mapped separately (SMB) — so the GUI can offer "open in Explorer" for the
   * remote side of a pair, not just the local side. Device-local and purely a display/open-in-
   * Explorer convenience: nothing in the sync path (SFTP) uses this. Left unset, the remote path
   * stays plain (non-interactive) text, same as before this field existed.
   */
  localMirrorUnc?: string;
  /**
   * How many files to send at once. Omit for rclone's default (4).
   *
   * Belongs to the TARGET because it describes the far end's disk, not the sync. Measured on a
   * DS220j (2026-08-16): rclone's default of 4 drove its single spinning disk to 100 % utilisation
   * at 172 ms latency for ~330 KiB/s of actual throughput — parallel writers on one spindle buy
   * seeks, not bandwidth. A machine with an SSD has no such problem and can be left unset.
   */
  transfers?: number;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
}

/** Outcome of the most recent sync attempt for one {@link DirectFolderPair}. */
export interface DirectSyncResult {
  at: string; // ISO 8601
  ok: boolean;
  /** One line, safe to show a user — mirrors `SyncJobResult.message`. */
  message: string;
  /**
   * The run was stopped on purpose (by the user, a folder edit, or the daemon shutting down).
   *
   * `ok` is false for it — nothing finished — but it is **not a failure**, and a client must not
   * paint it as one. The daemon already makes exactly this distinction when choosing an activity
   * level; without carrying it here, the row said "Failed" in red about the Stop button working.
   */
  cancelled?: boolean;
}

/** A local folder mapped to one {@link DirectTarget}. */
export interface DirectFolderPair {
  id: string;
  targetId: string;
  /** Absolute local path on this device. */
  localPath: string;
  /** Path within the target's remote root (relative, `/`-separated, no leading slash). */
  remoteSubpath: string;
  /** `'backup'` (one-way, the default) or `'sync'` (two-way bisync). See the module doc. */
  mode: VaultMode;
  /** A disabled pair stays configured but is never run by "sync now". */
  enabled: boolean;
  /** rclone `--exclude` globs, same semantics as `FolderPair.excludes`. */
  excludes: string[];
  lastSyncedAt?: string; // ISO 8601 — set only on a successful (ok: true) run
  lastResult?: DirectSyncResult;
  /**
   * Event-triggered sync (local watcher, remote hints, after-change hook). Absent = behaviour
   * exactly as before it existed. See `events/config.ts` and the vault note
   * `features/Event-Triggered-Sync.md`.
   */
  events?: DirectPairEvents;
}
