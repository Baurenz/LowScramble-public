/**
 * The vault + folder-pair model: the single place that decides what a vault *is* on this device.
 *
 * ## Where a vault lives
 *
 * A `Vault` handed to a caller is **assembled from two files**:
 *
 * ```
 *   global.json  →  GlobalVaultDef   id, name, scrambleRemotePath, defaultMode, crypt, schedule
 *   device.json  →  FolderPair[]     id, localPath, remoteSubpath, mode, enabled, excludes
 *   SecretStore  →  crypt material   (never on the Vault object, never returned to a caller)
 * ```
 *
 * That split is the whole point of `GlobalSettings`/`DeviceSettings` being disjoint types
 * (SECURITY.md rule 4): `global.json` is the file that syncs to Scramble Cloud, and a `localPath`
 * in it would tell the cloud the layout of the owner's disks. Every write therefore goes through
 * `SettingsStore`, which routes each field to the right file and runs the sync-safety guard on the
 * synced one.
 *
 * ## Crypt material
 *
 * `create()` derives the rclone crypt key material from the passphrase and stores it under
 * `vault:<id>:crypt` — a JSON envelope holding the **obscured** password and password2. Obscured,
 * because rclone treats an env-injected password as already obscured (CODEBASE.md gotcha), and the
 * conversion is done in-process by `rclone/obscure.ts` so the passphrase never reaches an argv.
 *
 * `password2` is rclone's crypt **salt**, and it is derived *deterministically from the vault id*
 * rather than randomly. That is a deliberate trade:
 *
 *  - a random salt would be strictly stronger, but it is key material that must then be
 *    transported to every other device — and the whole `ciphertext-only → unlocked` story
 *    (ADR-0002, and `vault.unlock { passphrase }` in the control API) assumes the passphrase alone
 *    is enough to gain access on a new device;
 *  - a *fixed* salt would let two vaults with the same passphrase produce the same key;
 *  - deriving it from the vault id gives per-vault domain separation with nothing to transport.
 *    The salt is not secret, and it is not a substitute for passphrase entropy — rclone's own
 *    scrypt work factor over the passphrase is what protects the vault.
 *
 * **Passphrase verification has a hole worth knowing about.** On a device that already holds the
 * vault's key, `unlock()` verifies the passphrase against the stored material and rejects a wrong
 * one. On a `ciphertext-only` device there is nothing local to check against, so `unlock()`
 * *provisions* the key from whatever passphrase it is given and a typo surfaces later, as an
 * rclone decrypt failure on the first listing. The sync layer must treat "crypt remote lists
 * nothing / fails to decrypt filenames" on a freshly provisioned vault as "wrong passphrase" and
 * offer to drop the key again. See the summary notes.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { basename } from 'node:path';
import type { SecretRef, SecretStore } from '../secrets/SecretStore.js';
import { SecretStoreLockedError, WrongPassphraseError } from '../secrets/SecretStore.js';
import { obscure, reveal } from '../rclone/obscure.js';
import { SettingsStore } from '../settings/SettingsStore.js';
import type { GlobalVaultDef } from '../settings/types.js';
import { assertAtMostOneTwoWay, assertDestinationEndpointsDistinct, assertFoldersDoNotNest } from '../folders/validation.js';
import { effectiveExcludes, isScramble, type ScrambleDestination, type SyncFolder } from '../folders/types.js';
import {
  type CryptOptions,
  type FolderPair,
  type UploadPriority,
  type Vault,
  type VaultEncryption,
  type VaultMode,
  type VaultState,
} from './types.js';
import {
  VaultValidationError,
  localPathsEqual,
  normaliseExcludes,
  normaliseIntervalSeconds,
  normaliseRemoteSubpath,
  normaliseVaultName,
  normaliseVaultRemotePath,
  remotePathsOverlap,
  nodeLocalPathProbe,
  resolveLocalDirectory,
  slugifyVaultName,
  type LocalPathProbe,
} from './validation.js';

/** Thrown when a vault or folder-pair id does not exist on this device. */
export class VaultNotFoundError extends Error {
  readonly vaultId: string;
  constructor(vaultId: string) {
    super(`No vault with id ${JSON.stringify(vaultId)} on this device.`);
    this.name = 'VaultNotFoundError';
    this.vaultId = vaultId;
  }
}

export class FolderPairNotFoundError extends Error {
  readonly vaultId: string;
  readonly pairId: string;
  constructor(vaultId: string, pairId: string) {
    super(`Vault ${vaultId} has no folder pair ${JSON.stringify(pairId)}.`);
    this.name = 'FolderPairNotFoundError';
    this.vaultId = vaultId;
    this.pairId = pairId;
  }
}

/** Thrown when an operation needs the vault's key and this device does not have it. */
export class VaultKeyMissingError extends Error {
  readonly vaultId: string;
  constructor(vaultId: string) {
    super(
      `Vault ${vaultId} is ciphertext-only on this device — its crypt key is not in the ` +
        `SecretStore. Unlock it with its passphrase first.`,
    );
    this.name = 'VaultKeyMissingError';
    this.vaultId = vaultId;
  }
}

/** Thrown when an operation needs the vault unlocked in this process and it is not. */
export class VaultLockedError extends Error {
  readonly vaultId: string;
  constructor(vaultId: string) {
    super(`Vault ${vaultId} is locked.`);
    this.name = 'VaultLockedError';
    this.vaultId = vaultId;
  }
}

// ── inputs ───────────────────────────────────────────────────────────────────────────────────
//
// Structurally compatible with `@lowscramble/ipc`'s DTOs so the daemon can pass a decoded request
// straight through, but declared here: `core` must never import `ipc` (that would be a cycle).

export interface VaultCreateOptions {
  name: string;
  /** Omit to derive `vaults/<slug-of-name>`. */
  scrambleRemotePath?: string;
  /** Mode inherited by newly-added folder pairs. Default `sync`. */
  defaultMode?: VaultMode;
  /**
   * **Default `scramble`** (user, 2026-07-23 and again 2026-07-27; ADR-0014). Scramble's own upload
   * is already end-to-end encrypted content-wise (AES-256-GCM, client-side, hard-coded — see
   * PERFORMANCE.md), so a second vault-level layer buys only filename/directory-name privacy *from
   * Scramble itself*, and costs a passphrase that can be lost, a vault unbrowsable in Scramble's own
   * apps, and a second encrypt+encode pass per file against an already CPU-bound bridge.
   */
  encryption?: VaultEncryption;
  /** Only meaningful when `encryption` is `passphrase`. */
  crypt?: Partial<CryptOptions>;
  /**
   * Required when `encryption` is `passphrase`, and **refused otherwise** — accepting a passphrase
   * that would never be used is how a user ends up believing a vault is protected by it.
   * Travels inward only. Stored via `SecretStore`; never retained, never returned.
   */
  passphrase?: string;
  scheduleIntervalSeconds?: number;
  /** Leave the vault locked after creation instead of unlocked (default: unlocked). */
  keepLocked?: boolean;
}

export interface VaultUpdatePatch {
  name?: string;
  defaultMode?: VaultMode;
  /** `0` or `null` = manual only. */
  scheduleIntervalSeconds?: number | null;
}

export interface FolderAddOptions {
  vaultId: string;
  localPath: string;
  /** Omit to derive from the local folder's basename. */
  remoteSubpath?: string;
  /** Omit to inherit the vault's `defaultMode`. */
  mode?: VaultMode;
  excludes?: string[];
  enabled?: boolean;
  uploadPriority?: UploadPriority;
}

export interface FolderUpdatePatch {
  mode?: VaultMode;
  enabled?: boolean;
  excludes?: string[];
  remoteSubpath?: string;
  uploadPriority?: UploadPriority;
}

export interface VaultRemoveOptions {
  /**
   * Destroy the vault's ciphertext in Scramble Cloud as well.
   *
   * `VaultManager` cannot do that itself — it owns no transport — so it invokes
   * {@link VaultManagerOptions.destroyRemote}. The remote destruction runs **before** any local
   * state is dropped and an error aborts the whole removal: forgetting the key first and failing
   * to delete afterwards would leave undecryptable ciphertext in the account forever.
   */
  deleteRemote?: boolean;
}

// ── events ───────────────────────────────────────────────────────────────────────────────────

/**
 * Engine-internal change notifications. The daemon maps these onto `@lowscramble/ipc`'s
 * `ControlEvent` wire DTOs — `core` deliberately does not know those exist.
 */
export type VaultManagerEvent =
  | { type: 'vault-state'; vaultId: string; state: VaultState }
  | { type: 'vault-created'; vault: Vault }
  | { type: 'vault-updated'; vault: Vault }
  | { type: 'vault-removed'; vaultId: string }
  | { type: 'folder-added'; vaultId: string; pair: FolderPair }
  | { type: 'folder-updated'; vaultId: string; pair: FolderPair }
  | { type: 'folder-removed'; vaultId: string; pairId: string };

export type VaultManagerListener = (event: VaultManagerEvent) => void;

// ── crypt material ───────────────────────────────────────────────────────────────────────────

/** Envelope stored in the `SecretStore` under `vault:<id>:crypt`. Every field is a secret. */
interface CryptEnvelope {
  v: 1;
  /** rclone-obscured crypt password. */
  password: string;
  /** rclone-obscured crypt password2 (salt). */
  password2: string;
}

/**
 * What the transport layer needs to define this vault's `crypt` remote.
 *
 * Fetched from the `SecretStore` on demand — `VaultManager` never caches it, so a heap dump of a
 * long-running daemon holds no vault password just because a vault happens to be unlocked.
 */
export interface VaultCryptMaterial {
  /** **Obscured** crypt password. Feed straight to `RcloneRemotes.vaultCryptRemoteDef`. */
  obscuredPassword: string;
  /** **Obscured** crypt password2 / salt. */
  obscuredPassword2: string;
}

/** `SecretStore` key namespace for a vault's crypt material. */
export function cryptKeyRef(vaultId: string): string {
  return `vault:${vaultId}:crypt`;
}

/**
 * Deterministic, non-secret per-vault salt (rclone `password2`).
 *
 * Domain separation only — see the module docs for why it is derived rather than random.
 */
export function deriveVaultSalt(vaultId: string): string {
  return createHash('sha256')
    .update(`lowscramble/vault-crypt-salt/v1\n${vaultId}`, 'utf8')
    .digest('base64url');
}

function constantTimeEquals(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  // Compare a fixed-size digest so the comparison itself cannot leak the passphrase length.
  const dx = createHash('sha256').update(x).digest();
  const dy = createHash('sha256').update(y).digest();
  return timingSafeEqual(dx, dy);
}

// ── manager ──────────────────────────────────────────────────────────────────────────────────

export interface VaultManagerOptions {
  settings: SettingsStore;
  secrets: SecretStore;
  /** Injectable for tests. Defaults to real `fs` calls. */
  probe?: LocalPathProbe;
  /** Config root protected from being used as a sync folder. Defaults to the store's own root. */
  configDir?: string;
  now?: () => Date;
  newId?: () => string;
  /**
   * Destroys a vault's ciphertext in Scramble Cloud. Supplied by the daemon (it owns rclone);
   * omitted here, `remove({ deleteRemote: true })` refuses rather than silently skipping.
   */
  destroyRemote?: (vault: Vault) => Promise<void>;
}

export class VaultManager {
  readonly #settings: SettingsStore;
  readonly #secrets: SecretStore;
  readonly #probe: LocalPathProbe;
  readonly #configDir: string;
  readonly #now: () => Date;
  readonly #newId: () => string;
  readonly #destroyRemote: ((vault: Vault) => Promise<void>) | undefined;

  /** vaultId → "the crypt key exists in this device's SecretStore". Refreshed on every mutation. */
  readonly #keyPresent = new Map<string, boolean>();
  /** vaultId set — unlocked *in this process*. Holds no key material, only membership. */
  readonly #unlocked = new Set<string>();
  readonly #listeners = new Set<VaultManagerListener>();

  constructor(options: VaultManagerOptions) {
    this.#settings = options.settings;
    this.#secrets = options.secrets;
    this.#probe = options.probe ?? nodeLocalPathProbe;
    this.#configDir = options.configDir ?? options.settings.paths.root;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? randomUUID;
    this.#destroyRemote = options.destroyRemote;
  }

  /** Construct and prime the key-presence cache. */
  static async open(options: VaultManagerOptions): Promise<VaultManager> {
    const manager = new VaultManager(options);
    await manager.refreshStates();
    return manager;
  }

  // ── events ─────────────────────────────────────────────────────────────────────────────────

  /** Subscribe. Returns an unsubscribe function. */
  on(listener: VaultManagerListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: VaultManagerEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must never take down a settings write that already succeeded.
      }
    }
  }

  // ── reads ──────────────────────────────────────────────────────────────────────────────────

  list(): Vault[] {
    const device = this.#settings.device();
    const global = this.#settings.global();
    return global.vaults.map((def) => assembleVault(def, device.folders, global.updatedAt));
  }

  get(id: string): Vault | undefined {
    const global = this.#settings.global();
    const def = global.vaults.find((v) => v.id === id);
    if (def === undefined) return undefined;
    return assembleVault(def, this.#settings.device().folders, global.updatedAt);
  }

  /** Like {@link get}, but throws {@link VaultNotFoundError} instead of returning `undefined`. */
  require(id: string): Vault {
    const vault = this.get(id);
    if (vault === undefined) throw new VaultNotFoundError(id);
    return vault;
  }

  /**
   * Current state of a vault.
   *
   *  - `ciphertext-only` — no crypt key in this device's `SecretStore`
   *  - `locked`          — key present, not loaded into this process
   *  - `unlocked`        — key loaded (or none needed); sync may run
   *
   * A `scramble`-encryption vault (ADR-0014) holds no key of ours, so it is **always** `unlocked`:
   * there is nothing to unlock and nothing that could go missing. Reporting it as `locked` or
   * `ciphertext-only` would be a lie in the dangerous direction — it would suggest the contents
   * are protected by something this device controls.
   */
  state(id: string): VaultState {
    const vault = this.get(id);
    if (vault === undefined) throw new VaultNotFoundError(id);
    if (vault.encryption === 'scramble') return 'unlocked';
    if (this.#keyPresent.get(id) !== true) return 'ciphertext-only';
    return this.#unlocked.has(id) ? 'unlocked' : 'locked';
  }

  /** All vault states, as one map — what the daemon needs to build a `DaemonStatus`. */
  states(): Record<string, VaultState> {
    const out: Record<string, VaultState> = {};
    for (const vault of this.list()) out[vault.id] = this.state(vault.id);
    return out;
  }

  /**
   * Re-read key presence from the `SecretStore` for every known vault and emit a `vault-state`
   * event for anything that changed. Call after the secret store is unlocked, or after an
   * out-of-band keystore change.
   */
  async refreshStates(): Promise<void> {
    const vaults = this.#settings.global().vaults;
    const known = new Set(vaults.map((v) => v.id));
    for (const id of [...this.#keyPresent.keys()]) {
      if (!known.has(id)) {
        this.#keyPresent.delete(id);
        this.#unlocked.delete(id);
      }
    }
    for (const def of vaults) {
      const before = this.#keyPresent.has(def.id) ? this.state(def.id) : undefined;
      // A vault with no client-side layer has no key to look for; probing the SecretStore for one
      // would just be a guaranteed miss recorded as "absent".
      const present = def.encryption === 'scramble' ? false : await this.#hasKey(def.id);
      this.#keyPresent.set(def.id, present);
      if (!present) this.#unlocked.delete(def.id);
      const after = this.state(def.id);
      if (before !== after) this.#emit({ type: 'vault-state', vaultId: def.id, state: after });
    }
  }

  async #hasKey(vaultId: string): Promise<boolean> {
    if (!this.#secrets.isUnlocked()) return false;
    const value = await this.#secrets.get({ key: cryptKeyRef(vaultId) } satisfies SecretRef);
    return value !== null && value.length > 0;
  }

  // ── vault lifecycle ────────────────────────────────────────────────────────────────────────

  /**
   * Create a vault: validate, derive + store the crypt material, then persist the definition.
   *
   * Order matters. The secret is written **first**: a crash between the two steps leaves an orphan
   * key in the keystore (harmless, and reclaimed by {@link pruneOrphanKeys}), whereas the reverse
   * order would leave a vault definition whose key never existed — indistinguishable, to every
   * later run, from a vault whose key was deliberately removed.
   */
  async create(input: VaultCreateOptions): Promise<Vault> {
    const name = normaliseVaultName(input.name);
    // ADR-0014: Scramble Cloud already encrypts everything end-to-end, so our own layer is opt-in
    // and OFF unless asked for. A passphrase is required exactly when it would actually be used —
    // and refused otherwise, so a caller cannot hand over a secret that would be silently ignored
    // and leave the user believing the vault is protected by it.
    const encryption = input.encryption ?? 'scramble';
    const passphrase = input.passphrase;
    if (encryption === 'passphrase') {
      if (typeof passphrase !== 'string' || passphrase.length === 0) {
        throw new VaultValidationError(
          'passphrase',
          'A passphrase is required to add your own encryption layer to a vault.',
        );
      }
    } else if (typeof passphrase === 'string' && passphrase.length > 0) {
      throw new VaultValidationError(
        'passphrase',
        'This vault relies on Scramble Cloud\'s own end-to-end encryption, so it takes no ' +
          'passphrase. Choose the extra encryption layer if you want one.',
      );
    }

    const existing = this.#settings.global().vaults;
    if (existing.some((v) => v.name.toLowerCase() === name.toLowerCase())) {
      throw new VaultValidationError('name', `A vault named ${JSON.stringify(name)} already exists.`);
    }

    const id = this.#newId();
    const scrambleRemotePath = normaliseVaultRemotePath(
      input.scrambleRemotePath ?? `vaults/${slugifyVaultName(name)}`,
    );
    for (const other of existing) {
      if (remotePathsOverlap(scrambleRemotePath, other.scrambleRemotePath)) {
        throw new VaultValidationError(
          'scrambleRemotePath',
          `Remote path ${JSON.stringify(scrambleRemotePath)} overlaps vault ` +
            `${JSON.stringify(other.name)} at ${JSON.stringify(other.scrambleRemotePath)}. Two ` +
            `vaults sharing a remote tree would each try to decrypt the other's objects with the ` +
            `wrong key.`,
        );
      }
    }

    const intervalSeconds = normaliseIntervalSeconds(
      input.scheduleIntervalSeconds,
      'scheduleIntervalSeconds',
    );
    const now = this.#now().toISOString();

    const def: GlobalVaultDef = {
      id,
      name,
      scrambleRemotePath,
      defaultMode: input.defaultMode ?? 'sync',
      encryption,
      crypt: {
        filenameEncryption: input.crypt?.filenameEncryption ?? 'off',
        directoryNameEncryption: input.crypt?.directoryNameEncryption ?? false,
      },
      schedule: {
        ...(intervalSeconds !== undefined && intervalSeconds > 0 ? { intervalSeconds } : {}),
      },
      createdAt: now,
      updatedAt: now,
    };

    if (encryption === 'passphrase') {
      await this.#storeCryptMaterial(id, passphrase as string);
      this.#keyPresent.set(id, true);
    } else {
      this.#keyPresent.set(id, false);
    }

    try {
      await this.#settings.updateGlobal((draft) => {
        draft.vaults.push(def);
      });
    } catch (err) {
      // Roll the orphan key back; the vault never became visible.
      await this.#secrets.delete({ key: cryptKeyRef(id) }).catch(() => undefined);
      this.#keyPresent.delete(id);
      throw err;
    }

    if (input.keepLocked !== true) this.#unlocked.add(id);

    const vault = this.require(id);
    this.#emit({ type: 'vault-created', vault });
    this.#emit({ type: 'vault-state', vaultId: id, state: this.state(id) });
    return vault;
  }

  /** Patch the synced definition. Nothing here touches `device.json` or the keystore. */
  async update(id: string, patch: VaultUpdatePatch): Promise<Vault> {
    this.require(id);

    const name = patch.name !== undefined ? normaliseVaultName(patch.name) : undefined;
    if (name !== undefined) {
      const clash = this.#settings
        .global()
        .vaults.find((v) => v.id !== id && v.name.toLowerCase() === name.toLowerCase());
      if (clash !== undefined) {
        throw new VaultValidationError('name', `A vault named ${JSON.stringify(name)} already exists.`);
      }
    }
    const interval =
      patch.scheduleIntervalSeconds === undefined
        ? undefined
        : (normaliseIntervalSeconds(
            patch.scheduleIntervalSeconds ?? 0,
            'scheduleIntervalSeconds',
          ) ?? 0);

    await this.#settings.updateGlobal((draft) => {
      const target = draft.vaults.find((v) => v.id === id);
      if (target === undefined) throw new VaultNotFoundError(id);
      if (name !== undefined) target.name = name;
      if (patch.defaultMode !== undefined) target.defaultMode = patch.defaultMode;
      if (interval !== undefined) {
        if (interval > 0) target.schedule.intervalSeconds = interval;
        else delete target.schedule.intervalSeconds;
      }
      target.updatedAt = this.#now().toISOString();
    });

    const vault = this.require(id);
    this.#emit({ type: 'vault-updated', vault });
    return vault;
  }

  /**
   * Remove a vault from this device: its folder pairs, its definition, and its key.
   *
   * `scrambleRemotePath` is **not** touched unless `deleteRemote` is set — removing a vault here
   * is "stop managing it on this machine", and the ciphertext in the cloud is the user's data.
   */
  async remove(id: string, options: VaultRemoveOptions = {}): Promise<void> {
    const vault = this.require(id);

    if (options.deleteRemote === true) {
      if (this.#destroyRemote === undefined) {
        throw new Error(
          'deleteRemote was requested but this VaultManager has no destroyRemote hook — refusing ' +
            'to drop the local key while leaving the ciphertext in place.',
        );
      }
      // Before any local state is dropped: a failure here must leave everything recoverable.
      await this.#destroyRemote(vault);
    }

    await this.#settings.update(
      ({ global, device }) => {
        // Drop this vault's destinations from every folder; a folder left with none is removed
        // entirely — a folder here IS its destinations, there is nothing else to keep it for.
        device.folders = device.folders
          .map((f) => ({
            ...f,
            destinations: f.destinations.filter((d) => !(isScramble(d) && d.vaultId === id)),
          }))
          .filter((f) => f.destinations.length > 0);
        global.vaults = global.vaults.filter((v) => v.id !== id);
      },
      { order: 'device-first' },
    );

    await this.#secrets.delete({ key: cryptKeyRef(id) }).catch(() => undefined);
    this.#keyPresent.delete(id);
    this.#unlocked.delete(id);
    this.#emit({ type: 'vault-removed', vaultId: id });
  }

  // ── folder pairs ───────────────────────────────────────────────────────────────────────────

  /**
   * Add a folder pair.
   *
   * Behind the same `FolderPair`-shaped API as always, this now operates on the folder-centric
   * model: a candidate whose local path EXACTLY matches an existing `SyncFolder` becomes a second
   * destination on that folder (this is how a folder ends up synced to both Scramble and a NAS);
   * anything that merely overlaps — nests inside, or contains — a DIFFERENT folder is refused by
   * `assertFoldersDoNotNest`, spanning every folder on this device regardless of which vault or
   * direct target it targets. Two folders syncing nested local trees corrupt each other's bisync
   * baselines exactly as readily as two destinations of one folder did before this model existed.
   */
  async addFolder(input: FolderAddOptions): Promise<FolderPair> {
    const vault = this.require(input.vaultId);

    const resolved = await resolveLocalDirectory(input.localPath, {
      probe: this.#probe,
      configDir: this.#configDir,
    });

    const remoteSubpath = normaliseRemoteSubpath(
      input.remoteSubpath ?? defaultRemoteSubpath(resolved.path),
    );

    const device = this.#settings.device();
    const existingFolder = device.folders.find((f) => localPathsEqual(f.localPath, resolved.path));
    if (existingFolder === undefined) {
      await assertFoldersDoNotNest(device.folders, resolved.realPath, this.#probe);
    }
    // Vault-wide, cross-FOLDER remote-path check — `assertDestinationEndpointsDistinct` below only
    // covers destinations of the same folder, and two unrelated folders both writing into
    // `vaults/x/photos` would corrupt each other's bisync state exactly as two pairs of one folder
    // would.
    this.#assertRemoteSubpathIsFree(vault.id, remoteSubpath, undefined);

    const dest: ScrambleDestination = {
      kind: 'scramble',
      id: this.#newId(),
      vaultId: vault.id,
      remoteSubpath,
      mode: input.mode ?? vault.defaultMode,
      enabled: input.enabled ?? true,
      excludes: normaliseExcludes(input.excludes),
    };

    const folderId = existingFolder?.id ?? this.#newId();
    const nowIso = this.#now().toISOString();
    const candidate: SyncFolder = {
      id: folderId,
      displayName: existingFolder?.displayName ?? (basename(resolved.path) || resolved.path),
      localPath: resolved.path,
      excludes: existingFolder?.excludes ?? [],
      enabled: existingFolder?.enabled ?? true,
      destinations: [...(existingFolder?.destinations ?? []), dest],
      createdAt: existingFolder?.createdAt ?? nowIso,
      updatedAt: nowIso,
      // `uploadPriority` lives on the FOLDER, not the destination (it orders folders against each
      // other for the single account-wide allowance — see folders/types.ts). An existing folder's
      // priority is never overwritten by adding a second destination to it.
      ...(existingFolder?.uploadPriority !== undefined
        ? { uploadPriority: existingFolder.uploadPriority }
        : input.uploadPriority !== undefined && input.uploadPriority !== 'normal'
          ? { uploadPriority: input.uploadPriority }
          : {}),
    };
    assertDestinationEndpointsDistinct(candidate);
    assertAtMostOneTwoWay(candidate);

    await this.#settings.updateDevice((draft) => {
      const idx = draft.folders.findIndex((f) => f.id === folderId);
      if (idx >= 0) draft.folders[idx] = structuredClone(candidate);
      else draft.folders.push(structuredClone(candidate));
    });

    const pair = projectFolderPair(candidate, dest);
    this.#emit({ type: 'folder-added', vaultId: vault.id, pair });
    this.#touchVault(vault.id);
    return pair;
  }

  async updateFolder(
    vaultId: string,
    pairId: string,
    patch: FolderUpdatePatch,
  ): Promise<FolderPair> {
    const vault = this.require(vaultId);
    const current = vault.folders.find((p) => p.id === pairId);
    if (current === undefined) throw new FolderPairNotFoundError(vaultId, pairId);

    const remoteSubpath =
      patch.remoteSubpath !== undefined ? normaliseRemoteSubpath(patch.remoteSubpath) : undefined;
    if (remoteSubpath !== undefined && remoteSubpath !== current.remoteSubpath) {
      this.#assertRemoteSubpathIsFree(vaultId, remoteSubpath, pairId);
    }
    const excludes = patch.excludes !== undefined ? normaliseExcludes(patch.excludes) : undefined;
    const mode = patch.mode;

    let updated: FolderPair | undefined;
    await this.#settings.updateDevice((draft) => {
      const folder = draft.folders.find((f) =>
        f.destinations.some((d) => isScramble(d) && d.vaultId === vaultId && d.id === pairId),
      );
      const dest = folder?.destinations.find(
        (d): d is ScrambleDestination => isScramble(d) && d.vaultId === vaultId && d.id === pairId,
      );
      if (folder === undefined || dest === undefined) {
        throw new FolderPairNotFoundError(vaultId, pairId);
      }

      if (remoteSubpath !== undefined && remoteSubpath !== dest.remoteSubpath) {
        assertDestinationEndpointsDistinct({
          ...folder,
          destinations: folder.destinations.map((d) => (d === dest ? { ...d, remoteSubpath } : d)),
        });
      }
      if (mode !== undefined && mode !== dest.mode) {
        assertAtMostOneTwoWay({
          ...folder,
          destinations: folder.destinations.map((d) => (d === dest ? { ...d, mode } : d)),
        });
      }

      if (mode !== undefined) dest.mode = mode;
      if (patch.enabled !== undefined) dest.enabled = patch.enabled;
      if (excludes !== undefined) dest.excludes = excludes;
      if (remoteSubpath !== undefined) dest.remoteSubpath = remoteSubpath;
      if (patch.uploadPriority !== undefined) {
        // `normal` is stored as absence — see `addFolder`. Deleting rather than writing it keeps
        // one representation of the default instead of two that have to stay in agreement. This is
        // folder-level: it reorders the FOLDER against others, so it applies to every destination.
        if (patch.uploadPriority === 'normal') delete folder.uploadPriority;
        else folder.uploadPriority = patch.uploadPriority;
      }
      folder.updatedAt = this.#now().toISOString();
      updated = projectFolderPair(folder, dest);
    });

    if (updated === undefined) throw new FolderPairNotFoundError(vaultId, pairId);
    this.#emit({ type: 'folder-updated', vaultId, pair: updated });
    this.#touchVault(vaultId);
    return updated;
  }

  /**
   * Remove a folder pair from this device's configuration.
   *
   * Neither the local folder nor the remote subtree is touched — this only stops syncing them.
   * The pair's bisync workdir under `state/<vaultId>/<pairId>/` is left for the caller to clean up
   * (the daemon does it), because deleting a baseline is the one thing that forces a `--resync`.
   * Removing this vault's LAST destination for a folder that also syncs elsewhere (a NAS, say)
   * leaves the folder in place with its other destination untouched; removing its only destination
   * removes the folder record entirely — a folder here IS its destinations.
   */
  async removeFolder(vaultId: string, pairId: string): Promise<void> {
    this.require(vaultId);
    let found = false;
    await this.#settings.updateDevice((draft) => {
      const idx = draft.folders.findIndex((f) =>
        f.destinations.some((d) => isScramble(d) && d.vaultId === vaultId && d.id === pairId),
      );
      if (idx < 0) return;
      const folder = draft.folders[idx];
      if (folder === undefined) return;
      const next = folder.destinations.filter((d) => !(isScramble(d) && d.vaultId === vaultId && d.id === pairId));
      found = next.length !== folder.destinations.length;
      if (!found) return;
      if (next.length > 0) {
        folder.destinations = next;
        folder.updatedAt = this.#now().toISOString();
      } else {
        draft.folders.splice(idx, 1);
      }
    });
    if (!found) throw new FolderPairNotFoundError(vaultId, pairId);
    this.#emit({ type: 'folder-removed', vaultId, pairId });
    this.#touchVault(vaultId);
  }

  // ── lock / unlock ──────────────────────────────────────────────────────────────────────────

  /**
   * Load a vault's key into this process.
   *
   * On a device that already holds the key the passphrase is **verified** and a wrong one throws
   * `WrongPassphraseError`. On a `ciphertext-only` device the key is provisioned from the given
   * passphrase — there is nothing local to verify against (see the module docs).
   */
  async unlock(id: string, passphrase: string): Promise<VaultState> {
    const vault = this.require(id);
    if (vault.encryption === 'scramble') {
      throw new VaultValidationError(
        'encryption',
        `Vault ${JSON.stringify(vault.name)} has no passphrase of its own — it relies on ` +
          `Scramble Cloud's end-to-end encryption, so it is always available on this device.`,
      );
    }
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new VaultValidationError('passphrase', 'A vault passphrase is required.');
    }
    this.#assertSecretsUsable();

    const stored = await this.#secrets.get({ key: cryptKeyRef(id) });
    if (stored === null || stored.length === 0) {
      await this.#storeCryptMaterial(id, passphrase);
    } else {
      const envelope = parseCryptEnvelope(stored);
      if (!constantTimeEquals(reveal(envelope.password), passphrase)) {
        throw new WrongPassphraseError();
      }
    }

    this.#keyPresent.set(id, true);
    this.#unlocked.add(id);
    const state = this.state(id);
    this.#emit({ type: 'vault-state', vaultId: id, state });
    return state;
  }

  /** Drop the vault from the unlocked set. The key stays in the `SecretStore`. */
  async lock(id: string): Promise<VaultState> {
    const vault = this.require(id);
    if (vault.encryption === 'scramble') {
      throw new VaultValidationError(
        'encryption',
        `Vault ${JSON.stringify(vault.name)} has no key of its own to lock. Its contents are ` +
          `protected by Scramble Cloud's own end-to-end encryption.`,
      );
    }
    this.#unlocked.delete(id);
    // The key may have been removed from the keystore out-of-band since the last check.
    this.#keyPresent.set(id, await this.#hasKey(id));
    const state = this.state(id);
    this.#emit({ type: 'vault-state', vaultId: id, state });
    return state;
  }

  /**
   * Forget a vault's key on this device without removing the vault: `unlocked`/`locked` →
   * `ciphertext-only`. The remote data is untouched and re-unlocking with the passphrase restores
   * access.
   */
  async forgetKey(id: string): Promise<VaultState> {
    const vault = this.require(id);
    if (vault.encryption === 'scramble') {
      throw new VaultValidationError(
        'encryption',
        `Vault ${JSON.stringify(vault.name)} has no key on this device to forget.`,
      );
    }
    await this.#secrets.delete({ key: cryptKeyRef(id) }).catch(() => undefined);
    this.#unlocked.delete(id);
    this.#keyPresent.set(id, false);
    const state = this.state(id);
    this.#emit({ type: 'vault-state', vaultId: id, state });
    return state;
  }

  /**
   * The obscured crypt material for an **unlocked** vault, read fresh from the `SecretStore`.
   *
   * The only sanctioned way for the transport layer to get at it. Never log the result, never put
   * it in an error message, never persist it anywhere but the `SecretStore`.
   */
  async cryptMaterial(id: string): Promise<VaultCryptMaterial> {
    const vault = this.require(id);
    // Callers must branch on `Vault.encryption` before reaching here. Throwing (rather than
    // returning something empty) keeps the mistake loud: there is no such thing as "crypt material
    // for a vault with no crypt layer", and a silent empty password would build a crypt remote
    // keyed on nothing.
    if (vault.encryption === 'scramble') {
      throw new VaultValidationError(
        'encryption',
        `Vault ${JSON.stringify(vault.name)} has no client-side crypt layer (ADR-0014).`,
      );
    }
    const state = this.state(id);
    if (state === 'ciphertext-only') throw new VaultKeyMissingError(id);
    if (state === 'locked') throw new VaultLockedError(id);
    this.#assertSecretsUsable();
    const stored = await this.#secrets.get({ key: cryptKeyRef(id) });
    if (stored === null || stored.length === 0) {
      this.#keyPresent.set(id, false);
      this.#unlocked.delete(id);
      throw new VaultKeyMissingError(id);
    }
    const envelope = parseCryptEnvelope(stored);
    return { obscuredPassword: envelope.password, obscuredPassword2: envelope.password2 };
  }

  /** Ids of the vaults unlocked in this process, in `list()` order. */
  unlockedVaultIds(): string[] {
    // Derived from `state()`, not from `#unlocked` directly. A `scramble` vault is never in that
    // Set — `refreshStates` drops it, correctly, since it has no key to be present — yet its state
    // is unconditionally `'unlocked'`. Reading the Set here would disagree with every other caller
    // about which vaults are usable.
    return this.list()
      .map((v) => v.id)
      .filter((id) => this.state(id) === 'unlocked');
  }

  /**
   * Delete keystore entries for vaults that no longer exist locally.
   *
   * Only meaningful on a `SecretStore` whose `list()` enumerates refs; a backend that cannot
   * enumerate simply reports nothing pruned.
   */
  async pruneOrphanKeys(): Promise<string[]> {
    if (!this.#secrets.isUnlocked()) return [];
    let refs: SecretRef[];
    try {
      refs = await this.#secrets.list();
    } catch {
      return [];
    }
    const known = new Set(this.#settings.global().vaults.map((v) => cryptKeyRef(v.id)));
    const pruned: string[] = [];
    for (const ref of refs) {
      if (!ref.key.startsWith('vault:') || !ref.key.endsWith(':crypt')) continue;
      if (known.has(ref.key)) continue;
      await this.#secrets.delete(ref);
      pruned.push(ref.key);
    }
    return pruned;
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────

  #assertSecretsUsable(): void {
    // Distinct from VaultLockedError on purpose: "the keystore has not been unlocked on this
    // device" is an operator problem (missing systemd credential), not a per-vault state.
    if (!this.#secrets.isUnlocked()) throw new SecretStoreLockedError();
  }

  async #storeCryptMaterial(vaultId: string, passphrase: string): Promise<void> {
    const envelope: CryptEnvelope = {
      v: 1,
      password: obscure(passphrase),
      password2: obscure(deriveVaultSalt(vaultId)),
    };
    await this.#secrets.set({ key: cryptKeyRef(vaultId) }, JSON.stringify(envelope));
  }

  /**
   * Re-emit the vault after a device-side change (folder pairs live in `device.json`, so the
   * synced definition is untouched — but every consumer renders vault + folders as one thing).
   */
  #touchVault(vaultId: string): void {
    const vault = this.get(vaultId);
    if (vault !== undefined) this.#emit({ type: 'vault-updated', vault });
  }

  /**
   * Reject a remote subpath already used by another of THIS VAULT's destinations, on any folder.
   *
   * Local-path nesting is checked globally now (`assertFoldersDoNotNest`, spanning every folder on
   * the device regardless of vault or direct target) — this one stays vault-scoped and pair-shaped
   * because it is about the vault's own remote tree, which only this vault's destinations write
   * into. `assertDestinationEndpointsDistinct` (folders/validation.ts) covers the narrower case of
   * two destinations on the SAME folder; this covers two DIFFERENT folders both targeting this
   * vault at overlapping remote paths, which that function cannot see.
   */
  #assertRemoteSubpathIsFree(
    vaultId: string,
    candidate: string,
    ignoreDestId: string | undefined,
  ): void {
    for (const folder of this.#settings.device().folders) {
      for (const dest of folder.destinations) {
        if (!isScramble(dest) || dest.vaultId !== vaultId || dest.id === ignoreDestId) continue;
        if (remotePathsOverlap(candidate, dest.remoteSubpath)) {
          throw new VaultValidationError(
            'remoteSubpath',
            `Remote subpath ${JSON.stringify(candidate || '<vault root>')} overlaps the folder ` +
              `already mapped to ${JSON.stringify(dest.remoteSubpath || '<vault root>')} in this ` +
              `vault. Two folders writing into the same remote subtree corrupt each other's state.`,
          );
        }
      }
    }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

/** Every (folder, destination) pair where the destination is a Scramble destination of `vaultId`. */
function scrambleDestinationsFor(
  folders: readonly SyncFolder[],
  vaultId: string,
): { folder: SyncFolder; dest: ScrambleDestination }[] {
  const out: { folder: SyncFolder; dest: ScrambleDestination }[] = [];
  for (const folder of folders) {
    for (const dest of folder.destinations) {
      if (isScramble(dest) && dest.vaultId === vaultId) out.push({ folder, dest });
    }
  }
  return out;
}

/**
 * Project one (folder, destination) onto the public `FolderPair` shape every existing caller
 * already expects — `id` is the DESTINATION's id (what names the bisync workdir and every other
 * piece of runtime state keyed on a "pair"), never the folder's.
 */
function projectFolderPair(folder: SyncFolder, dest: ScrambleDestination): FolderPair {
  const priority = folder.uploadPriority;
  return {
    id: dest.id,
    localPath: folder.localPath,
    remoteSubpath: dest.remoteSubpath,
    mode: dest.mode,
    // Either the folder or this one destination being off is enough to stop it.
    enabled: folder.enabled && dest.enabled,
    excludes: effectiveExcludes(folder, dest),
    ...(priority !== undefined && priority !== 'normal' ? { uploadPriority: priority } : {}),
  };
}

/** Merge the synced definition with this device's folders into the public `Vault` shape. */
function assembleVault(
  def: GlobalVaultDef,
  allFolders: readonly SyncFolder[],
  fallbackTimestamp: string,
): Vault {
  const pairs = scrambleDestinationsFor(allFolders, def.id).map(({ folder, dest }) =>
    projectFolderPair(folder, dest),
  );
  return {
    id: def.id,
    name: def.name,
    scrambleRemotePath: def.scrambleRemotePath,
    encryption: def.encryption,
    // Only a vault with a layer of ours has key material to reference. Omitting the handle for a
    // `scramble` vault is what makes "there is no key here" visible in the type rather than only
    // in a comment.
    ...(def.encryption === 'passphrase' ? { cryptKeyRef: cryptKeyRef(def.id) } : {}),
    defaultMode: def.defaultMode,
    crypt: { ...def.crypt },
    folders: pairs,
    schedule: { ...def.schedule },
    // `GlobalVaultDef.createdAt`/`updatedAt` are optional so that pre-existing documents stay
    // loadable; fall back to the document-level timestamp the caller passes in.
    createdAt: def.createdAt ?? fallbackTimestamp,
    updatedAt: def.updatedAt ?? fallbackTimestamp,
  };
}

/** Default remote subpath for a newly added folder: the local basename, slugified. */
function defaultRemoteSubpath(localPath: string): string {
  const base = basename(localPath);
  const slug = slugifyVaultName(base);
  return slug;
}

function parseCryptEnvelope(raw: string): CryptEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WrongPassphraseError();
  }
  if (typeof parsed !== 'object' || parsed === null) throw new WrongPassphraseError();
  const obj = parsed as Record<string, unknown>;
  if (obj['v'] !== 1) throw new WrongPassphraseError();
  const password = obj['password'];
  const password2 = obj['password2'];
  if (typeof password !== 'string' || password.length === 0) throw new WrongPassphraseError();
  if (typeof password2 !== 'string' || password2.length === 0) throw new WrongPassphraseError();
  return { v: 1, password, password2 };
}
