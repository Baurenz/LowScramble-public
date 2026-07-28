import { OsKeychainStore } from '@lowscramble/core';
import { assertTailscaleRange, DEFAULT_TAILSCALE_PORT } from '@lowscramble/ipc';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ConnectionInfo, ConnectionInput, ConnectionMode, StorageBinding } from './bridge-api.js';
import { userDataPath } from './paths.js';

/**
 * Persistence for "which daemon does this GUI drive".
 *
 * **Split by design (SECURITY.md rule 1):**
 *  - the non-secret part (mode/host/port) → `connection.json` in userData, 0600, atomic write;
 *  - the ADR-0007 bearer token → the **OS keychain** via core's `OsKeychainStore`. It is never
 *    written to `connection.json`, never logged, and never returned to the renderer.
 */

interface PersistedConnection {
  mode: ConnectionMode;
  host?: string;
  port?: number;
  /**
   * Storage devices (a NAS) keyed by device id, mapped to the daemon that mounts them.
   *
   * Non-secret by construction — a tailnet IP, a port and a mount path — so it belongs in this
   * file rather than the keychain. The *token* for the hosting daemon is stored separately, exactly
   * as it is for any other tailnet target; a storage device never has a token of its own.
   */
  storage?: Record<string, StorageBinding>;
}

const FILE = 'connection.json';
const KEY_PREFIX = 'desktop:control-token';

function tokenKey(host: string, port: number): string {
  return `${KEY_PREFIX}:${host}:${port}`;
}

export class ConnectionStore {
  private cached: PersistedConnection | undefined;
  private keychain: OsKeychainStore | undefined;
  private keychainError: string | undefined;

  /** Opens the OS keychain lazily. A headless box has no Secret Service — that is not fatal. */
  private async getKeychain(): Promise<OsKeychainStore | undefined> {
    if (this.keychain) return this.keychain;
    if (this.keychainError !== undefined) return undefined;
    try {
      const store = new OsKeychainStore();
      await store.unlock();
      this.keychain = store;
      return store;
    } catch (err) {
      // Message only — never the underlying value.
      this.keychainError = err instanceof Error ? err.message : 'keychain unavailable';
      console.warn('[connection] OS keychain unavailable:', this.keychainError);
      return undefined;
    }
  }

  load(): PersistedConnection {
    if (this.cached) return this.cached;
    try {
      const raw = readFileSync(userDataPath(FILE), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      this.cached = sanitise(parsed);
    } catch {
      this.cached = { mode: 'local' };
    }
    return this.cached;
  }

  /**
   * Persist. **Storage bindings are carried over unless explicitly replaced** — they describe
   * *devices*, not the current connection, so switching which daemon you drive must not silently
   * forget that a given NAS lives behind a given host daemon.
   */
  private persist(next: PersistedConnection): void {
    const carried = next.storage ?? this.load().storage;
    if (carried !== undefined && Object.keys(carried).length > 0) next = { ...next, storage: carried };
    const target = userDataPath(FILE);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, target);
    this.cached = next;
  }

  async info(): Promise<ConnectionInfo> {
    const cfg = this.load();
    const keychain = await this.getKeychain();
    let hasToken = false;
    if (cfg.mode === 'tailscale' && cfg.host !== undefined && cfg.port !== undefined && keychain) {
      try {
        hasToken = (await keychain.get({ key: tokenKey(cfg.host, cfg.port) })) !== null;
      } catch {
        hasToken = false;
      }
    }
    return {
      mode: cfg.mode,
      ...(cfg.host !== undefined ? { host: cfg.host } : {}),
      ...(cfg.port !== undefined ? { port: cfg.port } : {}),
      hasToken,
      keychainAvailable: keychain !== undefined,
    };
  }

  /** Reads the bearer token for the configured (persisted) target. Main-process only. */
  async token(): Promise<string | undefined> {
    const cfg = this.load();
    if (cfg.mode !== 'tailscale' || cfg.host === undefined || cfg.port === undefined) return undefined;
    return this.tokenFor(cfg.host, cfg.port);
  }

  /**
   * Reads the stored token for an ARBITRARY host:port, not necessarily the currently persisted
   * one. Lets a caller test a candidate target (e.g. the desktop's "Test connection" button)
   * without first committing it via `set()` — reusing a token saved for that exact target on an
   * earlier visit. Main-process only — never crosses IPC.
   */
  async tokenFor(host: string, port: number): Promise<string | undefined> {
    const keychain = await this.getKeychain();
    if (!keychain) return undefined;
    try {
      return (await keychain.get({ key: tokenKey(host, port) })) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Apply a new connection. Validates before persisting anything:
   *  - a `tailscale` target must be a literal IPv4 inside `100.64.0.0/10` (ADR-0007);
   *  - a `tailscale` target must end up with a token — either freshly supplied or already stored.
   */
  async set(input: ConnectionInput): Promise<void> {
    if (input.mode === 'local') {
      this.persist({ mode: 'local' });
      return;
    }

    const host = input.host?.trim() ?? '';
    const port = input.port ?? DEFAULT_TAILSCALE_PORT;
    // Throws with an explanatory message if the address is not a literal tailnet IPv4.
    assertTailscaleRange(host);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port: ${String(input.port)}`);
    }

    const keychain = await this.getKeychain();
    if (input.token !== undefined && input.token !== '') {
      if (!keychain) {
        throw new Error(
          'Cannot store the control-API token: no OS keychain is available on this machine. ' +
            'The token is never written to a plain settings file.',
        );
      }
      await keychain.set({ key: tokenKey(host, port) }, input.token);
    } else {
      const existing = keychain ? await keychain.get({ key: tokenKey(host, port) }) : null;
      if (existing === null) {
        throw new Error('A bearer token is required for a Tailscale connection (ADR-0007).');
      }
    }

    this.persist({ mode: 'tailscale', host, port });
  }

  /** Every storage-device binding, keyed by device id. */
  storageBindings(): Record<string, StorageBinding> {
    return this.load().storage ?? {};
  }

  /**
   * Bind a storage device to the daemon that mounts it, or pass `null` to forget it.
   *
   * The host is validated the same way a connection target is: a literal tailnet IPv4, or `local`
   * for this machine. Nothing here may become a way to point the GUI off-tailnet (ADR-0007).
   */
  bindStorage(deviceId: string, binding: StorageBinding | null): void {
    const cfg = this.load();
    const storage = { ...(cfg.storage ?? {}) };
    if (binding === null) {
      delete storage[deviceId];
    } else {
      if (binding.host !== 'local') assertTailscaleRange(binding.host);
      if (!Number.isInteger(binding.port) || binding.port < 1 || binding.port > 65535) {
        throw new Error(`Invalid port: ${String(binding.port)}`);
      }
      const rootPath = binding.rootPath.trim();
      if (rootPath === '') throw new Error('A mount path is required.');
      storage[deviceId] = { host: binding.host, port: binding.port, rootPath };
    }
    this.persist({ ...cfg, storage });
  }

  /** Forget the token for the currently-configured target. */
  async clearToken(): Promise<void> {
    const cfg = this.load();
    if (cfg.mode !== 'tailscale' || cfg.host === undefined || cfg.port === undefined) return;
    const keychain = await this.getKeychain();
    if (!keychain) return;
    await keychain.delete({ key: tokenKey(cfg.host, cfg.port) });
  }
}

function sanitise(parsed: unknown): PersistedConnection {
  if (typeof parsed !== 'object' || parsed === null) return { mode: 'local' };
  const obj = parsed as Record<string, unknown>;
  const storage = sanitiseStorage(obj['storage']);
  const withStorage = (base: PersistedConnection): PersistedConnection =>
    Object.keys(storage).length > 0 ? { ...base, storage } : base;

  if (obj['mode'] !== 'tailscale') return withStorage({ mode: 'local' });
  const host = typeof obj['host'] === 'string' ? obj['host'] : undefined;
  const port = typeof obj['port'] === 'number' ? obj['port'] : DEFAULT_TAILSCALE_PORT;
  if (host === undefined) return withStorage({ mode: 'local' });
  try {
    // A file that has been tampered with must not be able to point us off-tailnet.
    assertTailscaleRange(host);
  } catch {
    console.warn('[connection] stored host is not a tailnet address — falling back to local');
    return withStorage({ mode: 'local' });
  }
  return withStorage({ mode: 'tailscale', host, port });
}

/** Same distrust as the connection target: a tampered file may not point a binding off-tailnet. */
function sanitiseStorage(raw: unknown): Record<string, StorageBinding> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, StorageBinding> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) continue;
    const v = value as Record<string, unknown>;
    const host = typeof v['host'] === 'string' ? v['host'] : undefined;
    const port = typeof v['port'] === 'number' ? v['port'] : DEFAULT_TAILSCALE_PORT;
    const rootPath = typeof v['rootPath'] === 'string' ? v['rootPath'] : undefined;
    if (host === undefined || rootPath === undefined || rootPath === '') continue;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (host !== 'local') {
      try {
        assertTailscaleRange(host);
      } catch {
        console.warn(`[connection] storage binding for ${id} is not a tailnet address — dropped`);
        continue;
      }
    }
    out[id] = { host, port, rootPath };
  }
  return out;
}
