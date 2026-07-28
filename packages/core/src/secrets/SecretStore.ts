/**
 * Pluggable secret storage.
 *
 * Secrets — per-vault crypt passwords, the Scramble WebDAV bridge password, obscured rclone
 * tokens — NEVER live in the repo, in `rclone.conf`, or in synced settings. Only here.
 *
 * The backend is chosen per environment:
 *  - `os-keychain`    : desktop — Windows Credential Manager / macOS Keychain / Linux Secret Service.
 *  - `encrypted-file` : HEADLESS servers with no Secret Service (e.g. a headless Linux server).
 *                       argon2id-derived key + XChaCha20-Poly1305 at rest; the unlock passphrase
 *                       is delivered at service start via systemd `LoadCredentialEncrypted` —
 *                       never on disk plain.
 *  - `kernel-keyring` : optional, non-persistent Linux keyutils session keyring.
 *
 * See the vault DECISIONS.md ADR-0003 and repo SECURITY.md.
 */
export type SecretBackendKind = 'os-keychain' | 'encrypted-file' | 'kernel-keyring';

/** Opaque, non-secret pointer to a stored value. Safe to log, persist, and pass around. */
export interface SecretRef {
  /** Logical namespace, e.g. `vault:<id>:crypt` or `scramble:webdav`. */
  key: string;
}

export interface SecretStore {
  readonly backend: SecretBackendKind;
  /** True once the store is unlocked/usable in this process. */
  isUnlocked(): boolean;
  /** Load the store (e.g. decrypt the keystore with the injected passphrase). */
  unlock(): Promise<void>;
  get(ref: SecretRef): Promise<string | null>;
  set(ref: SecretRef, value: string): Promise<void>;
  delete(ref: SecretRef): Promise<void>;
  /** List known refs WITHOUT exposing their values. */
  list(): Promise<SecretRef[]>;
}

/** Thrown when a secret operation is attempted on a locked store. */
export class SecretStoreLockedError extends Error {
  constructor() {
    super('SecretStore is locked');
    this.name = 'SecretStoreLockedError';
  }
}

/** Thrown when the keystore cannot be decrypted with the supplied passphrase (or is corrupt). */
export class WrongPassphraseError extends Error {
  constructor() {
    super('Wrong passphrase or corrupt keystore');
    this.name = 'WrongPassphraseError';
  }
}
