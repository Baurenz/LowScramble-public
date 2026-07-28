import type { SecretBackendKind, SecretRef, SecretStore } from './SecretStore.js';

const SERVICE = 'scramblesync';
const INDEX_KEY = '__index__';

// Minimal shape of @napi-rs/keyring's Entry that we use, typed locally so the module stays an
// OPTIONAL dependency (never required on the headless server, which has no Secret Service).
interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
}
interface KeyringModule {
  Entry: new (service: string, account: string) => KeyringEntry;
}

/**
 * Desktop SecretStore backed by the OS keychain via @napi-rs/keyring (ADR-0003).
 * `keytar` is dead/archived — do not use it. The keychain has no native enumeration, so key names
 * (non-secret) are tracked in a reserved `__index__` entry. Not exercised on the headless server.
 */
export class OsKeychainStore implements SecretStore {
  readonly backend: SecretBackendKind = 'os-keychain';
  private mod: KeyringModule | undefined;

  isUnlocked(): boolean {
    return this.mod !== undefined;
  }

  async unlock(): Promise<void> {
    // Indirect specifier keeps tsc from resolving the optional native module during typecheck.
    const specifier: string = '@napi-rs/keyring';
    this.mod = (await import(specifier)) as unknown as KeyringModule;
  }

  private entry(key: string): KeyringEntry {
    if (!this.mod) throw new Error('OsKeychainStore not unlocked');
    return new this.mod.Entry(SERVICE, key);
  }

  private readIndex(): string[] {
    const raw = this.entry(INDEX_KEY).getPassword();
    return raw ? (JSON.parse(raw) as string[]) : [];
  }

  private writeIndex(keys: string[]): void {
    this.entry(INDEX_KEY).setPassword(JSON.stringify([...new Set(keys)]));
  }

  async get(ref: SecretRef): Promise<string | null> {
    return this.entry(ref.key).getPassword();
  }

  async set(ref: SecretRef, value: string): Promise<void> {
    this.entry(ref.key).setPassword(value);
    this.writeIndex([...this.readIndex(), ref.key]);
  }

  async delete(ref: SecretRef): Promise<void> {
    try {
      this.entry(ref.key).deletePassword();
    } catch {
      /* already absent */
    }
    this.writeIndex(this.readIndex().filter((k) => k !== ref.key));
  }

  async list(): Promise<SecretRef[]> {
    return this.readIndex().map((key) => ({ key }));
  }
}
