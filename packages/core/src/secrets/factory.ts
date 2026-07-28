import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SecretBackendKind, SecretStore } from './SecretStore.js';
import { EncryptedFileStore, type EncryptedFileStoreOptions } from './EncryptedFileStore.js';
import { OsKeychainStore } from './OsKeychainStore.js';

export interface SecretStoreConfig {
  /** Force a backend. Default: env `SCRAMBLESYNC_SECRET_BACKEND`, else platform default. */
  backend?: SecretBackendKind;
  /** Required when the resolved backend is `encrypted-file`. */
  encryptedFile?: EncryptedFileStoreOptions;
}

/**
 * Resolve the keystore master passphrase for the encrypted-file backend, in priority order:
 *   1. systemd credential  ($CREDENTIALS_DIRECTORY/keystore-pass — ramfs, non-swappable)
 *   2. env SCRAMBLESYNC_KEYSTORE_PASSPHRASE
 * Both sources are `.trim()`d identically — a file written with `echo` (trailing newline) and an
 * env var set without one must derive the SAME key, or the same secret silently becomes two
 * different passphrases depending on delivery channel. Returns undefined if neither is present.
 */
export function resolveKeystorePassphrase(): string | undefined {
  const credDir = process.env['CREDENTIALS_DIRECTORY'];
  if (credDir) {
    try {
      return readFileSync(join(credDir, 'keystore-pass'), 'utf8').trim();
    } catch {
      /* credential not present; fall through */
    }
  }
  const env = process.env['SCRAMBLESYNC_KEYSTORE_PASSPHRASE']?.trim();
  return env && env.length > 0 ? env : undefined;
}

/** Backend chosen by env override, else by platform (headless Linux → file; desktop → keychain). */
export function defaultBackend(): SecretBackendKind {
  const env = process.env['SCRAMBLESYNC_SECRET_BACKEND'];
  if (env === 'os-keychain' || env === 'encrypted-file' || env === 'kernel-keyring') return env;
  return process.platform === 'linux' ? 'encrypted-file' : 'os-keychain';
}

/** Construct and unlock the appropriate SecretStore. */
export async function createSecretStore(config: SecretStoreConfig = {}): Promise<SecretStore> {
  const backend = config.backend ?? defaultBackend();
  switch (backend) {
    case 'os-keychain': {
      const store = new OsKeychainStore();
      await store.unlock();
      return store;
    }
    case 'encrypted-file': {
      if (!config.encryptedFile) {
        throw new Error('encrypted-file backend requires an { encryptedFile } config');
      }
      const store = new EncryptedFileStore(config.encryptedFile);
      await store.unlock();
      return store;
    }
    default:
      throw new Error(`SecretStore backend "${backend}" is not yet implemented`);
  }
}
