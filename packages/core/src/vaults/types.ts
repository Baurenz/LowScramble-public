/**
 * A Vault is a logically-isolated, independently-keyed encrypted store.
 *
 * It maps one `rclone crypt` remote (the client-side E2E layer, keyed by a secret WE control)
 * over a path inside the base Scramble WebDAV remote (Scramble's own E2E layer). Two layers,
 * per-vault keys — see the vault DECISIONS.md ADR-0002 (docs/README.md has the pointer).
 *
 * A vault whose crypt key is NOT present on this device is `ciphertext-only`: it can be listed and
 * transported as opaque blobs, but never decrypted here.
 *
 * **Vault = the crypto/keying unit. FolderPair = the unit of sync work.** One vault can carry
 * several folder pairs, each with its own direction (`mode`) — see ADR-0009. This mirrors
 * Synology Drive, where the user picks folders and per-folder decides "two-way" vs "upload only".
 */

/**
 * `sync`   → two-way, Synology-Drive style (`rclone bisync`). **Deletes propagate in both
 *            directions** — deleting locally deletes in Scramble Cloud.
 * `backup` → one-way local→cloud (`rclone sync --backup-dir`). Non-destructive: a file deleted
 *            locally is moved into a dated trash prefix in the cloud, never hard-deleted.
 */
export type VaultMode = 'sync' | 'backup';

/**
 * How a vault is encrypted — ADR-0014.
 *
 * `scramble` (**the default**) → no client-side layer of our own. Files go to the bridge as-is and
 *   Scramble Cloud encrypts them end-to-end with the account's own keys, exactly as its official
 *   apps do. Nothing extra to remember, nothing extra to lose, and the vault stays browsable in
 *   Scramble's own web dashboard and mobile apps.
 * `passphrase` → additionally wraps everything in an `rclone crypt` layer keyed by a passphrase
 *   only this device holds, so the contents are opaque even to Scramble. The cost is real and is
 *   why it is opt-in: **lose the passphrase and the data is gone**, no recovery path exists, and
 *   the vault becomes unreadable outside LowScramble.
 *
 * A vault's encryption is fixed at creation. Changing it would mean re-uploading every byte under
 * different keys, which is a migration, not a setting.
 */
export type VaultEncryption = 'scramble' | 'passphrase';

/**
 * Key state. A `scramble`-encryption vault has no key of ours to hold, so it is **always**
 * `unlocked` — there is nothing to lock, and presenting a lock button for it would imply a
 * protection that does not exist.
 */
export type VaultState =
  | 'locked' //           key present on device but not loaded into the running engine
  | 'unlocked' //         key loaded (or none needed); can encrypt/decrypt and sync
  | 'ciphertext-only'; // key absent on this device; opaque blobs only

/**
 * Filename/dirname encryption options exposed by `rclone crypt` (non-secret).
 *
 * Only meaningful for a `passphrase` vault — with no crypt layer there is no filename encryption
 * to configure, and these values are ignored.
 */
export interface CryptOptions {
  filenameEncryption: 'standard' | 'obfuscate' | 'off';
  directoryNameEncryption: boolean;
}

/**
 * A local folder mapped into the vault — the unit the GUI shows as a row and the unit the sync
 * engine schedules. Device-specific: local paths NEVER travel through the synced settings channel
 * (SECURITY.md rule 4), which is why this type is absent from `GlobalVaultDef`.
 */
export interface FolderPair {
  /** Stable UUID. Identifies this pair in the control API and in job/progress events. */
  id: string;
  /** Absolute local path on THIS device. */
  localPath: string;
  /** Path within the vault's crypt remote (relative, `/`-separated, no leading slash). */
  remoteSubpath: string;
  /**
   * Direction for THIS pair. Defaults to the vault's `defaultMode` when the GUI adds a folder
   * without specifying one. `sync` is destructive by design — see `VaultMode`.
   */
  mode: VaultMode;
  /** A disabled pair stays configured but is never scheduled and never run by "sync now". */
  enabled: boolean;
  /**
   * rclone filter globs excluded from this pair (e.g. `.DS_Store`, `node_modules/**`).
   * Passed as `--exclude` on every run. Empty = the engine's built-in default excludes only.
   */
  excludes: string[];
  /**
   * Who gets the day's upload allowance first when several folders want it. Default `normal`.
   *
   * **This is deliberately an ordering, not a per-folder byte budget.** There is exactly one
   * allowance — 70 GB per rolling day, for the whole *account* — so a per-folder GB number would
   * be the user doing a division on our behalf, and any two folders whose numbers summed above one
   * day's worth would both be wrong. Ordering composes: whatever the day's size is, `first` goes
   * before `normal` goes before `last`, and adding a folder cannot silently invalidate the others.
   *
   * Sorts the scheduler's launch order and the engine's queue. It does **not** pre-empt a running
   * job — a `first` pair added mid-transfer waits for the current one to finish rather than
   * throwing away the quota that run has already spent.
   */
  uploadPriority?: UploadPriority;
}

/** {@link FolderPair.uploadPriority}. Ordered `first` → `normal` → `last`. */
export type UploadPriority = 'first' | 'normal' | 'last';

/** Sort key for {@link UploadPriority}; lower runs earlier. Unset reads as `normal`. */
export function uploadPriorityRank(priority: UploadPriority | undefined): number {
  if (priority === 'first') return 0;
  if (priority === 'last') return 2;
  return 1;
}

/** Type guard for values arriving from disk or the control API. */
export function isUploadPriority(value: unknown): value is UploadPriority {
  return value === 'first' || value === 'normal' || value === 'last';
}

/** @deprecated Renamed to {@link FolderPair} in ADR-0009. Kept as an alias for one release. */
export type VaultFolderMap = FolderPair;

export interface VaultSchedule {
  /** Run automatically every N seconds. `0`/undefined = manual only. */
  intervalSeconds?: number;
  /** Reserved for Phase 3 real-time file-watching. */
  watch?: boolean;
}

export interface Vault {
  /** Stable UUID; also the key namespace in the SecretStore. */
  id: string;
  name: string;
  /** Path of this vault's root inside the base Scramble remote (e.g. `/vaults/photos`). */
  scrambleRemotePath: string;
  /** Whether this vault adds our own encryption layer on top of Scramble's — ADR-0014. */
  encryption: VaultEncryption;
  /**
   * Reference — NOT the secret — to this vault's crypt key material in the SecretStore
   * (e.g. `vault:<id>:crypt`). The secret itself never lives on a Vault object.
   *
   * `undefined` for a `scramble`-encryption vault: there is no key of ours, so there is nothing to
   * reference. Absence is the *type-level* signal that no SecretStore lookup should be attempted.
   */
  cryptKeyRef?: string;
  /** Mode applied to newly-added folder pairs. Per-pair `mode` always wins. */
  defaultMode: VaultMode;
  crypt: CryptOptions;
  /** Device-specific folder pairs. Never synced verbatim. */
  folders: FolderPair[];
  schedule: VaultSchedule;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
}

/**
 * Where `backup`-mode deletions go instead of being hard-deleted: a dated prefix inside the
 * vault's crypt remote. Still client-side encrypted like everything else.
 */
export const BACKUP_TRASH_PREFIX = '_trash';

/**
 * Excludes applied to every pair on every run, on top of the pair's own `excludes`. These are
 * OS/editor droppings and rclone's own bookkeeping — syncing them causes spurious conflicts.
 */
export const DEFAULT_EXCLUDES: readonly string[] = [
  '.DS_Store',
  '._*',
  'Thumbs.db',
  'desktop.ini',
  '.Trash-*/**',
  '$RECYCLE.BIN/**',
  'System Volume Information/**',
  '.rclone-conflict-*',
  `${BACKUP_TRASH_PREFIX}/**`,
];
