/**
 * Where LowScramble keeps its on-disk state, and nothing else.
 *
 * ## Layout
 *
 * ```
 * <configRoot>/
 *   global.json                       synced settings (no secrets, no local paths)
 *   device.json                       this device only (holds the local paths)
 *   keystore.enc                      EncryptedFileStore backing file (0600)
 *   conflicts.json                    unresolved ADR-0005 conflicts
 *   state/<vaultId>/<pairId>/         rclone bisync workdir for one folder pair
 *   logs/                             rolling daemon logs
 * ```
 *
 * `configRoot()` resolves to `$XDG_CONFIG_HOME/scramblesync` (fallback `~/.config/scramblesync`)
 * on POSIX and `%APPDATA%\scramblesync` on Windows, with `SCRAMBLESYNC_CONFIG_DIR` overriding
 * both. Directories are created `0700` on POSIX: `keystore.enc` lives here, and a group- or
 * world-readable parent would make the file mode on the keystore itself the only thing standing
 * between another local account and the encrypted key material.
 *
 * ## Why the id validation exists
 *
 * `pairStateDir()` interpolates a vault id and a pair id into a filesystem path. Those ids are
 * UUIDs *today*, but they arrive over the control API, and a value like `../../..` would put a
 * bisync workdir — which rclone will happily create and write into — anywhere the daemon user can
 * write. {@link assertPathSegment} is therefore not a formality; it is the boundary check.
 */

import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/** Overrides the platform default. Tests rely on this; so does a multi-instance dev setup. */
export const CONFIG_DIR_ENV = 'SCRAMBLESYNC_CONFIG_DIR';

/** Directory name appended to the platform config base. */
export const APP_DIR_NAME = 'scramblesync';

/** Mode for every directory we create on POSIX. */
export const CONFIG_DIR_MODE = 0o700;

/** Mode for every file we write on POSIX. */
export const CONFIG_FILE_MODE = 0o600;

const IS_WINDOWS = process.platform === 'win32';

/**
 * Absolute path of the config root. Pure — creates nothing; call {@link ensureConfigRoot} for that.
 *
 * A relative `XDG_CONFIG_HOME` is ignored rather than resolved against the cwd, exactly as the XDG
 * base-directory spec requires ("If [it] is not set or is set to a relative path, a default equal
 * to $HOME/.config should be used"). Resolving it against the daemon's cwd would put the keystore
 * in an unpredictable place.
 */
export function configRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CONFIG_DIR_ENV]?.trim();
  if (override !== undefined && override.length > 0) {
    if (!isAbsolute(override)) {
      throw new Error(
        `${CONFIG_DIR_ENV} must be an absolute path, got ${JSON.stringify(override)}.`,
      );
    }
    return resolve(override);
  }

  if (IS_WINDOWS) {
    const appData = env['APPDATA']?.trim();
    if (appData !== undefined && appData.length > 0 && isAbsolute(appData)) {
      return join(resolve(appData), APP_DIR_NAME);
    }
    return join(homedir(), 'AppData', 'Roaming', APP_DIR_NAME);
  }

  const xdg = env['XDG_CONFIG_HOME']?.trim();
  if (xdg !== undefined && xdg.length > 0 && isAbsolute(xdg)) {
    return join(resolve(xdg), APP_DIR_NAME);
  }
  return join(homedir(), '.config', APP_DIR_NAME);
}

/** Every well-known path under one config root. */
export interface ConfigPaths {
  root: string;
  /** Synced settings — {@link import('./types.js').GlobalSettings}. */
  globalSettings: string;
  /** Device-local settings — {@link import('./types.js').DeviceSettings}. */
  deviceSettings: string;
  /** `EncryptedFileStore` backing file. */
  keystore: string;
  /** Unresolved conflicts (ADR-0005). */
  conflicts: string;
  /** Parent of every per-pair bisync workdir. */
  state: string;
  /** Rolling daemon logs. */
  logs: string;
}

export function configPaths(root: string = configRoot()): ConfigPaths {
  const base = resolve(root);
  return {
    root: base,
    globalSettings: join(base, 'global.json'),
    deviceSettings: join(base, 'device.json'),
    keystore: join(base, 'keystore.enc'),
    conflicts: join(base, 'conflicts.json'),
    state: join(base, 'state'),
    logs: join(base, 'logs'),
  };
}

/**
 * A single path component we are willing to interpolate into a filesystem path.
 *
 * Deliberately narrower than "what a filesystem accepts": no separators, no `..`, no leading dot
 * (hidden/`.`/`..`), no drive letters, no NUL, no reserved Windows device names. UUIDs pass.
 */
const PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Windows refuses to create these as file/directory names regardless of extension. */
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Non-throwing form of {@link assertPathSegment}.
 *
 * Used by the settings loader: an id that fails this test must be repaired **at load time**, not
 * left to blow up later. See `migrations.ts` — a `..`-shaped vault id in the *synced* `global.json`
 * would otherwise pass the loader untouched and then fail the sync-safety guard on every
 * subsequent save, i.e. one bad id from another device would freeze all settings writes.
 */
export function isPathSegment(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!PATH_SEGMENT_RE.test(value) || value.includes('..')) return false;
  return !WINDOWS_RESERVED_RE.test(value.split('.')[0] ?? '');
}

export function assertPathSegment(value: string, what: string): string {
  if (!PATH_SEGMENT_RE.test(value) || value.includes('..')) {
    throw new Error(
      `Invalid ${what} ${JSON.stringify(value)}: must match ${String(PATH_SEGMENT_RE)} and ` +
        `contain no '..' — it is interpolated into a filesystem path.`,
    );
  }
  if (WINDOWS_RESERVED_RE.test(value.split('.')[0] ?? '')) {
    throw new Error(`Invalid ${what} ${JSON.stringify(value)}: reserved device name on Windows.`);
  }
  return value;
}

/** `state/<vaultId>/` — parent of every pair workdir belonging to one vault. */
export function vaultStateDir(vaultId: string, root: string = configRoot()): string {
  return join(configPaths(root).state, assertPathSegment(vaultId, 'vault id'));
}

/**
 * `state/<vaultId>/<pairId>/` — the `--workdir` handed to `rclone bisync` for one folder pair.
 *
 * One directory per pair, never shared: bisync keeps its prior-listing baseline there, and two
 * pairs sharing a workdir would make each run compare against the other's listing.
 */
export function pairStateDir(
  vaultId: string,
  pairId: string,
  root: string = configRoot(),
): string {
  return join(vaultStateDir(vaultId, root), assertPathSegment(pairId, 'folder-pair id'));
}

/** `mkdir -p` with `0700` on POSIX (the mode argument is a no-op on Windows). */
export async function ensureDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: CONFIG_DIR_MODE });
  return dir;
}

/** Create the config root plus `state/` and `logs/`, all `0700`. Idempotent. */
export async function ensureConfigRoot(root: string = configRoot()): Promise<ConfigPaths> {
  const paths = configPaths(root);
  await ensureDir(paths.root);
  await ensureDir(paths.state);
  await ensureDir(paths.logs);
  return paths;
}

/** Create (and return) the bisync workdir for one pair. */
export async function ensurePairStateDir(
  vaultId: string,
  pairId: string,
  root: string = configRoot(),
): Promise<string> {
  return ensureDir(pairStateDir(vaultId, pairId, root));
}
