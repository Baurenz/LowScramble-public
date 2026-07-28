import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { argon2id } from '@noble/hashes/argon2';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { bytesToUtf8, utf8ToBytes } from '@noble/ciphers/utils';
import {
  SecretStoreLockedError,
  WrongPassphraseError,
  type SecretBackendKind,
  type SecretRef,
  type SecretStore,
} from './SecretStore.js';

/** argon2id cost parameters. `m` is memory in KiB. */
export interface KdfParams {
  t: number;
  m: number;
  p: number;
}

interface KeystoreFile {
  v: 1;
  kdf: 'argon2id';
  argon: KdfParams;
  salt: string; // base64
  nonce: string; // base64
  ct: string; // base64 (ciphertext + Poly1305 tag)
}

const DEFAULT_ARGON: KdfParams = { t: 3, m: 65536, p: 4 }; // 64 MiB, 3 passes, 4 lanes
const KEY_LEN = 32;
const NONCE_LEN = 24;
const SALT_LEN = 16;

// Bounds for argon2id params READ FROM DISK (untrusted/tamperable). Without a ceiling, a
// corrupted or malicious header can force an unbounded allocation/CPU burn before the AEAD
// authentication check ever runs — a permanent unlock()-time DoS. 1 GiB / t<=10 / p<=16 comfortably
// covers DEFAULT_ARGON and any sane custom config while capping worst-case resource use.
const MIN_ARGON: KdfParams = { t: 1, m: 8 * 1024, p: 1 };
const MAX_ARGON: KdfParams = { t: 10, m: 1024 * 1024, p: 16 };

function assertSaneArgonParams(p: KdfParams): void {
  const inRange = (v: unknown, min: number, max: number): boolean =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  if (!inRange(p?.t, MIN_ARGON.t, MAX_ARGON.t)) throw new WrongPassphraseError();
  if (!inRange(p?.m, MIN_ARGON.m, MAX_ARGON.m)) throw new WrongPassphraseError();
  if (!inRange(p?.p, MIN_ARGON.p, MAX_ARGON.p)) throw new WrongPassphraseError();
}

function isBase64OfLength(v: unknown, byteLen: number): v is string {
  if (typeof v !== 'string' || v.length === 0) return false;
  try {
    return Buffer.from(v, 'base64').length === byteLen;
  } catch {
    return false;
  }
}

/**
 * Parse + structurally validate the on-disk keystore file BEFORE any of it is trusted. Rejects
 * malformed JSON, unsupported format/version, out-of-range KDF cost, and malformed salt/nonce/ct
 * as a single WrongPassphraseError ("wrong passphrase or corrupt keystore") — matching the
 * documented contract instead of letting a raw SyntaxError/TypeError escape.
 */
function parseKeystoreFile(raw: string): KeystoreFile {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new WrongPassphraseError();
  }
  if (typeof obj !== 'object' || obj === null) throw new WrongPassphraseError();
  const f = obj as Record<string, unknown>;
  if (f['v'] !== 1) throw new WrongPassphraseError();
  if (f['kdf'] !== 'argon2id') throw new WrongPassphraseError();
  const argon = f['argon'] as KdfParams;
  assertSaneArgonParams(argon);
  if (!isBase64OfLength(f['salt'], SALT_LEN)) throw new WrongPassphraseError();
  if (!isBase64OfLength(f['nonce'], NONCE_LEN)) throw new WrongPassphraseError();
  if (typeof f['ct'] !== 'string' || f['ct'].length === 0) throw new WrongPassphraseError();
  return { v: 1, kdf: 'argon2id', argon, salt: f['salt'] as string, nonce: f['nonce'] as string, ct: f['ct'] };
}

export interface EncryptedFileStoreOptions {
  /** Absolute path to the keystore file (e.g. ~/.config/scramblesync/keystore.enc). */
  path: string;
  /** Master passphrase — from systemd LoadCredentialEncrypted / env. Never persisted. */
  passphrase: string;
  /** Override KDF cost (defaults to 64 MiB / t=3 / p=4). Must fall within [MIN_ARGON, MAX_ARGON]. */
  argon?: KdfParams;
  /**
   * Allow `unlock()` to create a brand-new, empty keystore when none exists yet. Default `false`:
   * an unexpectedly missing file (deleted, misconfigured path, failed mount) fails loudly instead
   * of silently starting the daemon with zero secrets. Set `true` only for the explicit first-run
   * bootstrap flow.
   */
  createIfMissing?: boolean;
}

/**
 * Headless-friendly SecretStore (ADR-0003): one `0600` file, argon2id-derived key,
 * XChaCha20-Poly1305 AEAD. The whole secret map is decrypted into memory on `unlock()` and
 * re-encrypted with a FRESH random nonce on every write. The KDF params + salt are bound as AAD
 * so a tampered header fails authentication. Pure-JS crypto (@noble/*) — no native build chain.
 *
 * This store is owned by exactly ONE process (the daemon) per the architecture — the CLI and
 * desktop talk to it only via the daemon's control API, never by opening the file directly — so
 * writes are serialized in-process only; no cross-process file lock is implemented.
 */
export class EncryptedFileStore implements SecretStore {
  readonly backend: SecretBackendKind = 'encrypted-file';
  private readonly opts: EncryptedFileStoreOptions;
  private readonly argon: KdfParams;
  private map: Record<string, string> | undefined;
  /** Serializes persist() calls so concurrent set()/delete() never race on the same tmp file. */
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(opts: EncryptedFileStoreOptions) {
    this.opts = opts;
    this.argon = opts.argon ?? DEFAULT_ARGON;
    assertSaneArgonParams(this.argon);
  }

  isUnlocked(): boolean {
    return this.map !== undefined;
  }

  async unlock(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.opts.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!this.opts.createIfMissing) {
          throw new Error(
            `Keystore not found at ${this.opts.path}. If this is a fresh install, pass ` +
              `{ createIfMissing: true } to bootstrap a new one; otherwise the file may have been ` +
              `deleted or the path is misconfigured.`,
          );
        }
        this.map = {};
        await this.persist();
        return;
      }
      throw err;
    }
    const file = parseKeystoreFile(raw);
    const salt = Buffer.from(file.salt, 'base64');
    const key = this.deriveKey(salt, file.argon);
    const aead = xchacha20poly1305(key, Buffer.from(file.nonce, 'base64'), this.aad(file.salt, file.argon));
    let plain: Uint8Array;
    try {
      plain = aead.decrypt(Buffer.from(file.ct, 'base64'));
    } catch {
      throw new WrongPassphraseError();
    }
    this.map = JSON.parse(bytesToUtf8(plain)) as Record<string, string>;
  }

  async get(ref: SecretRef): Promise<string | null> {
    return this.requireMap()[ref.key] ?? null;
  }

  async set(ref: SecretRef, value: string): Promise<void> {
    this.requireMap()[ref.key] = value;
    await this.persist();
  }

  async delete(ref: SecretRef): Promise<void> {
    const map = this.requireMap();
    if (ref.key in map) {
      delete map[ref.key];
      await this.persist();
    }
  }

  async list(): Promise<SecretRef[]> {
    return Object.keys(this.requireMap()).map((key) => ({ key }));
  }

  private requireMap(): Record<string, string> {
    if (this.map === undefined) throw new SecretStoreLockedError();
    return this.map;
  }

  private deriveKey(salt: Uint8Array, argon: KdfParams): Uint8Array {
    return argon2id(utf8ToBytes(this.opts.passphrase), salt, {
      t: argon.t,
      m: argon.m,
      p: argon.p,
      dkLen: KEY_LEN,
    });
  }

  private aad(saltB64: string, argon: KdfParams): Uint8Array {
    return utf8ToBytes(`scramblesync-keystore:v1:${saltB64}:${argon.t}:${argon.m}:${argon.p}`);
  }

  /** Queues onto `writeQueue` so overlapping set()/delete() calls never interleave file writes. */
  private async persist(): Promise<void> {
    const run = this.writeQueue.then(() => this.persistNow());
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  private async persistNow(): Promise<void> {
    const map = this.requireMap();
    const salt = randomBytes(SALT_LEN);
    const nonce = randomBytes(NONCE_LEN);
    const saltB64 = salt.toString('base64');
    const key = this.deriveKey(salt, this.argon);
    const aead = xchacha20poly1305(key, nonce, this.aad(saltB64, this.argon));
    const ct = aead.encrypt(utf8ToBytes(JSON.stringify(map)));
    const file: KeystoreFile = {
      v: 1,
      kdf: 'argon2id',
      argon: this.argon,
      salt: saltB64,
      nonce: Buffer.from(nonce).toString('base64'),
      ct: Buffer.from(ct).toString('base64'),
    };
    await mkdir(dirname(this.opts.path), { recursive: true, mode: 0o700 });
    // Unique per-write tmp name — a fixed name would let overlapping persistNow() calls tear
    // each other's write or race the rename (last-writer-wins silent loss / spurious ENOENT).
    const tmp = `${this.opts.path}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(file), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.opts.path); // atomic replace on POSIX
  }
}
