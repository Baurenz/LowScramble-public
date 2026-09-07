/**
 * Validation for the values that become filesystem and rclone arguments.
 *
 * Everything here exists because of a specific way to lose data, not for tidiness:
 *
 *  - **Overlapping local paths.** `rclone bisync` keeps a persisted prior-listing baseline per
 *    pair. If pair B's local root sits inside pair A's tree, every file under B is in *both*
 *    baselines; a delete propagated by one run looks like a remote-side deletion to the other and
 *    gets propagated again, in the other direction. Nesting is a data-loss bug, so it is refused
 *    at configuration time rather than surfaced as a mysterious sync result later.
 *  - **Overlapping remote subpaths** inside one vault: the same thing, one layer up. Two pairs
 *    writing into nested subtrees of the same crypt remote fight over the same objects.
 *  - **`..` in a remote subpath.** The subpath is concatenated into an rclone fs spec. `..` would
 *    address ciphertext belonging to another vault (or to the account root) *through this vault's
 *    key*, which is both a containment break and a guaranteed decrypt failure.
 *  - **A local path that contains the config root.** Syncing `~/.config` — or `~`, or `/` —
 *    uploads `keystore.enc` and every bisync baseline into the cloud. That the keystore is
 *    encrypted at rest is not a reason to ship it; and the baselines being remote-writable is its
 *    own footgun.
 *  - **Symlinked duplicates.** Two pairs can name the same directory by different strings. The
 *    overlap check therefore compares `realpath`s, not the strings the user typed.
 */

import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { normaliseRemotePath } from '../transport/RcloneRemotes.js';
import { configRoot } from '../settings/paths.js';
import { BACKUP_TRASH_PREFIX } from './types.js';

/** Thrown for every rejected vault/folder-pair value. `field` is machine-readable for the GUI. */
export class VaultValidationError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'VaultValidationError';
    this.field = field;
  }
}

const MAX_NAME_LENGTH = 128;
const MAX_REMOTE_PATH_LENGTH = 1024;
const MAX_LOCAL_PATH_LENGTH = 4096;

/** Case-insensitive path comparison on the platforms whose filesystems are. */
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

// ── names ────────────────────────────────────────────────────────────────────────────────────

/**
 * A vault name is user-facing text, but it also seeds the default remote path, so it may not carry
 * control characters, NULs, or path separators.
 */
export function normaliseVaultName(input: unknown): string {
  if (typeof input !== 'string') throw new VaultValidationError('name', 'Vault name is required.');
  const name = input.trim();
  if (name.length === 0) throw new VaultValidationError('name', 'Vault name cannot be empty.');
  if (name.length > MAX_NAME_LENGTH) {
    throw new VaultValidationError('name', `Vault name cannot exceed ${MAX_NAME_LENGTH} chars.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new VaultValidationError('name', 'Vault name cannot contain control characters.');
  }
  if (/^\.+$/.test(name)) {
    throw new VaultValidationError('name', 'Vault name cannot consist only of dots.');
  }
  if (/[/\\:]/.test(name)) {
    throw new VaultValidationError(
      'name',
      'Vault name cannot contain "/", "\\" or ":" — it is used to derive the remote path.',
    );
  }
  return name;
}

/**
 * Lower-case, `-`-joined slug of a vault name; the fallback when no remote path is given.
 *
 * The degenerate case matters more than it looks. A name with no ASCII alphanumerics at all — any
 * fully non-Latin script, e.g. `写真`, `Фото`, `Ελλάδα` — slugifies to the empty string. Returning a
 * *constant* fallback there would map every such name to the same slug, so a user working in one of
 * those scripts could create exactly one vault (and add exactly one folder per vault): the second
 * would be refused as "remote path overlaps", an error with no relation to what they did. A stable
 * digest of the original keeps the fallback distinct per name while staying deterministic.
 */
export function slugifyVaultName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (slug.length > 0) return slug;
  return `vault-${createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 8)}`;
}

// ── remote paths ─────────────────────────────────────────────────────────────────────────────

/**
 * Paths inside the Scramble account that LowScramble writes to on its own account, so a *vault*
 * may never be rooted at (or inside) one.
 *
 * Without this, a user picking the plausible-looking `sandbox-speedtest` as a vault path would have
 * the Geek-mode speed test (`core/diag/speedtest.ts`) `MKCOL`/`PUT`/`DELETE` straight into their
 * own synced tree on every run — writing into a real vault, which that feature's own rules forbid.
 * `_scramblesync` is the settings-sync area and has the same problem.
 */
export const RESERVED_REMOTE_PREFIXES: readonly string[] = ['sandbox-speedtest', '_scramblesync'];

/**
 * Normalise a vault's root inside the base Scramble remote.
 *
 * Accepts the documented `/vaults/photos` spelling and returns the canonical, leading-slash-free
 * `vaults/photos`. That form is what gets persisted, which is what lets the `global.json`
 * sync-safety guard treat *any* leading `/` in the synced document as a violation.
 *
 * The empty path (the account root) is refused: a vault rooted there would enclose every other
 * vault, and `_scramblesync` (the settings-sync area) along with them.
 */
export function normaliseVaultRemotePath(input: unknown, field = 'scrambleRemotePath'): string {
  if (typeof input !== 'string') {
    throw new VaultValidationError(field, 'Vault remote path must be a string.');
  }
  if (input.length > MAX_REMOTE_PATH_LENGTH) {
    throw new VaultValidationError(field, `Vault remote path is too long.`);
  }
  let normalised: string;
  try {
    normalised = normaliseRemotePath(input);
  } catch (err) {
    throw new VaultValidationError(field, (err as Error).message);
  }
  if (normalised.length === 0) {
    throw new VaultValidationError(
      field,
      'Vault remote path cannot be the account root — a vault there would enclose every other ' +
        'vault and the settings-sync area.',
    );
  }
  for (const reserved of RESERVED_REMOTE_PREFIXES) {
    if (normalised === reserved || normalised.startsWith(`${reserved}/`)) {
      throw new VaultValidationError(
        field,
        `Vault remote path cannot be "${reserved}" or live inside it — that path is used by ` +
          'LowScramble itself, and a vault there would have its files overwritten or deleted.',
      );
    }
  }
  return normalised;
}

/**
 * Normalise a folder pair's subpath inside its vault's crypt remote.
 *
 * Unlike a vault root, `''` is legal here (the pair maps the vault root itself) — the
 * overlap check is what stops a root pair from coexisting with any other pair.
 *
 * A leading `/` is **rejected** rather than stripped: it is nearly always someone pasting a local
 * absolute path into the remote field, and silently reinterpreting `/home/you/x` as
 * `home/you/x` inside the vault would create a confusing remote tree instead of an error.
 */
export function normaliseRemoteSubpath(input: unknown, field = 'remoteSubpath'): string {
  if (typeof input !== 'string') {
    throw new VaultValidationError(field, 'Remote subpath must be a string.');
  }
  if (input.length > MAX_REMOTE_PATH_LENGTH) {
    throw new VaultValidationError(field, 'Remote subpath is too long.');
  }
  if (input.startsWith('/')) {
    throw new VaultValidationError(
      field,
      'Remote subpath must be relative to the vault root — remove the leading "/".',
    );
  }
  let normalised: string;
  try {
    // Catches NUL, backslashes, ".." and rclone's ":"/"," remote syntax.
    normalised = normaliseRemotePath(input);
  } catch (err) {
    throw new VaultValidationError(field, (err as Error).message);
  }
  const first = normalised.split('/')[0];
  if (first === BACKUP_TRASH_PREFIX) {
    throw new VaultValidationError(
      field,
      `Remote subpath cannot start with ${JSON.stringify(BACKUP_TRASH_PREFIX)} — that prefix is ` +
        `where backup-mode deletions are moved, and syncing it back would resurrect them.`,
    );
  }
  return normalised;
}

/** Overlap test for `/`-separated remote paths. `''` (root) overlaps everything. */
export function remotePathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length === 0 || b.length === 0) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

// ── local paths ──────────────────────────────────────────────────────────────────────────────

/** Injectable filesystem probes, so tests do not need real directories everywhere. */
export interface LocalPathProbe {
  /** Resolve symlinks. Reject with ENOENT if the path does not exist. */
  realpath(path: string): Promise<string>;
  /** True when `path` is (or resolves to) a directory. */
  isDirectory(path: string): Promise<boolean>;
}

export const nodeLocalPathProbe: LocalPathProbe = {
  realpath: (path) => realpath(path),
  async isDirectory(path) {
    const st = await stat(path); // follows symlinks
    return st.isDirectory();
  },
};

/** A local path after validation: what to persist, plus the realpath used for overlap checks. */
export interface ResolvedLocalPath {
  /** Absolute, normalised, symlinks preserved — what the user configured, and what we store. */
  path: string;
  /** Fully symlink-resolved — the identity used for overlap comparison. */
  realPath: string;
}

/**
 * Syntactic checks only: absolute, no NUL, sane length. Split out so callers that must not touch
 * the filesystem (settings migration on load) can still normalise.
 */
export function normaliseLocalPath(input: unknown, field = 'localPath'): string {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new VaultValidationError(field, 'Local path is required.');
  }
  const raw = input.trim();
  if (raw.includes('\0')) {
    throw new VaultValidationError(field, 'Local path cannot contain a NUL byte.');
  }
  if (raw.length > MAX_LOCAL_PATH_LENGTH) {
    throw new VaultValidationError(field, 'Local path is too long.');
  }
  if (!isAbsolute(raw)) {
    throw new VaultValidationError(
      field,
      `Local path must be absolute, got ${JSON.stringify(raw)} — a relative path would be ` +
        `resolved against whatever directory the daemon happens to have been started in.`,
    );
  }
  return resolve(raw);
}

/**
 * Full validation: syntactic, then "does it exist and is it a directory", then "is it somewhere we
 * refuse to sync".
 *
 * @param configDir config root to protect; defaults to the real one.
 */
export async function resolveLocalDirectory(
  input: unknown,
  options: { probe?: LocalPathProbe; configDir?: string; field?: string } = {},
): Promise<ResolvedLocalPath> {
  const field = options.field ?? 'localPath';
  const probe = options.probe ?? nodeLocalPathProbe;
  const path = normaliseLocalPath(input, field);

  let realPath: string;
  try {
    realPath = resolve(await probe.realpath(path));
  } catch {
    throw new VaultValidationError(
      field,
      `Local path ${JSON.stringify(path)} does not exist. Create the folder first — the sync ` +
        `engine must never create a sync root, because a missing root is indistinguishable from ` +
        `"every file was deleted".`,
    );
  }
  if (!(await probe.isDirectory(realPath))) {
    throw new VaultValidationError(field, `Local path ${JSON.stringify(path)} is not a directory.`);
  }

  const configDir = resolve(options.configDir ?? configRoot());
  if (localPathsOverlap(realPath, configDir) || localPathsOverlap(path, configDir)) {
    throw new VaultValidationError(
      field,
      `Local path ${JSON.stringify(path)} contains or sits inside LowScramble's own config ` +
        `directory (${configDir}) — that would sync the keystore and the bisync baselines.`,
    );
  }
  if (isFilesystemRoot(realPath)) {
    throw new VaultValidationError(
      field,
      `Refusing to use the filesystem root ${JSON.stringify(realPath)} as a sync folder.`,
    );
  }
  return { path, realPath };
}

/** True when `path` is a filesystem root (`/`, `C:\`, `\\server\share\`). */
export function isFilesystemRoot(path: string): boolean {
  const resolved = resolve(path);
  return resolved === sep || /^[A-Za-z]:[\\/]?$/.test(resolved) || resolved === '/';
}

function pathKey(path: string): string {
  const trimmed = path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
  return CASE_INSENSITIVE_FS ? trimmed.toLowerCase() : trimmed;
}

/** True when the two local paths are equal, or one contains the other. */
export function localPathsOverlap(a: string, b: string): boolean {
  const x = pathKey(resolve(a));
  const y = pathKey(resolve(b));
  if (x === y) return true;
  return x.startsWith(y.endsWith(sep) ? y : y + sep) || y.startsWith(x.endsWith(sep) ? x : x + sep);
}

/**
 * True only for the SAME path — never for one containing the other.
 *
 * Distinguishes "this is another destination for the folder that already exists here" from "this
 * is nested inside a different folder and must be refused" — `localPathsOverlap` alone answers only
 * "these interact somehow", which is one bit short of that decision.
 */
export function localPathsEqual(a: string, b: string): boolean {
  return pathKey(resolve(a)) === pathKey(resolve(b));
}

// ── misc field validation ────────────────────────────────────────────────────────────────────

const FILENAME_ENCRYPTION = new Set(['standard', 'obfuscate', 'off']);

export function isFilenameEncryption(v: unknown): v is 'standard' | 'obfuscate' | 'off' {
  return typeof v === 'string' && FILENAME_ENCRYPTION.has(v);
}

export function isVaultMode(v: unknown): v is 'sync' | 'backup' {
  return v === 'sync' || v === 'backup';
}

export function isVaultEncryption(v: unknown): v is 'scramble' | 'passphrase' {
  return v === 'scramble' || v === 'passphrase';
}

/** rclone `--exclude` globs. Rejects NULs and enforces a sane count/length. */
export function normaliseExcludes(input: unknown, field = 'excludes'): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new VaultValidationError(field, 'excludes must be an array.');
  if (input.length > 256) throw new VaultValidationError(field, 'Too many exclude patterns.');
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') {
      throw new VaultValidationError(field, 'Every exclude pattern must be a string.');
    }
    const pattern = raw.trim();
    if (pattern.length === 0) continue;
    if (pattern.includes('\0')) {
      throw new VaultValidationError(field, 'Exclude patterns cannot contain a NUL byte.');
    }
    if (pattern.length > 1024) {
      throw new VaultValidationError(field, 'Exclude pattern is too long.');
    }
    if (!out.includes(pattern)) out.push(pattern);
  }
  return out;
}

/** Non-negative integer seconds, or `undefined` for "manual only". */
export function normaliseIntervalSeconds(input: unknown, field = 'intervalSeconds'): number | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'number' || !Number.isFinite(input) || !Number.isInteger(input) || input < 0) {
    throw new VaultValidationError(field, 'Interval must be a non-negative integer number of seconds.');
  }
  if (input > 0 && input < 30) {
    throw new VaultValidationError(field, 'Sync interval below 30s would keep the bridge saturated.');
  }
  if (input > 365 * 24 * 3600) {
    throw new VaultValidationError(field, 'Sync interval is implausibly large.');
  }
  return input;
}
