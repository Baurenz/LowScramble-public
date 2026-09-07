/**
 * `fs.list` / `fs.roots` — the one place the control API exposes the daemon host's filesystem, so
 * that a GUI on another tailnet device can pick folders on the machine that will actually sync
 * them.
 *
 * Treated as attacker-reachable even though ADR-0007 keeps it inside the tailnet behind a bearer
 * token. The rules, and why each one is here:
 *
 * - **Directories only.** The picker needs directory names; file names are additional information
 *   about the host that nothing in the GUI needs, and file *contents* are never touched at all. A
 *   `readdir` is the deepest this code ever goes.
 * - **Everything is resolved before it is used.** The requested path goes through `realpath`, so
 *   `/tmp/link/../../etc` is judged as what it actually is, not as what it spells.
 * - **Symlinks may not leave the listed directory.** A child entry that resolves outside the
 *   listed (already-resolved) directory is omitted entirely rather than returned as a door out of
 *   it — following it would let a symlink planted in a world-writable directory turn the picker
 *   into a filesystem walker.
 * - **A permission error is data, not an exception.** An unreadable child comes back with
 *   `readable: false` so the GUI can grey it out; only the *requested* directory being unreadable
 *   is an error.
 * - **The entry count is capped.** A directory with 400 000 entries must not turn one control
 *   request into a multi-megabyte response and a stalled event loop.
 */

import { access, lstat, readdir, realpath, stat } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import type { FsEntry } from '@lowscramble/ipc';
import { ControlError } from './errors.js';

/** Hard cap on entries in one `fs.list` response. */
export const MAX_FS_ENTRIES = 500;

/** Longest path we will even attempt to resolve. */
const MAX_PATH_CHARS = 4_096;

export interface FsListResult {
  path: string;
  parent?: string;
  entries: FsEntry[];
}

export interface FsListOptions {
  maxEntries?: number;
}

function assertUsablePath(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new ControlError('bad_request', 'path must be a non-empty string');
  }
  if (input.length > MAX_PATH_CHARS) {
    throw new ControlError('bad_request', 'path is too long');
  }
  if (input.includes('\u0000')) {
    throw new ControlError('bad_request', 'path contains a NUL byte');
  }
  if (isUncOrDevicePath(input)) {
    throw new ControlError('bad_request', 'UNC and device-namespace paths are not allowed');
  }
  if (!isAbsolute(input)) {
    throw new ControlError('bad_request', 'path must be absolute');
  }
  return resolve(input);
}

/**
 * A Windows UNC (`\\server\share`, `//server/share`) or device-namespace (`\\?\…`, `\\.\…`) path —
 * anything whose first two characters are both a slash or backslash.
 *
 * `path.win32.isAbsolute` returns `true` for all of these, so an `isAbsolute`-only gate lets them
 * through, and `realpath()` on one makes Windows dial the named host over SMB and auto-authenticate
 * with NTLM — handing a caller the daemon user's challenge/response (offline-crackable, relayable),
 * plus a DNS-exfiltration channel and a per-request hang on a blackholed host. The directory picker
 * only ever needs local drive paths, so these are refused outright, before `realpath` is reached.
 * Detected on the raw string (not the platform-resolved form) so the guard is deterministic on any
 * OS the daemon runs on.
 */
export function isUncOrDevicePath(input: string): boolean {
  return (
    input.length >= 2 &&
    (input[0] === '\\' || input[0] === '/') &&
    (input[1] === '\\' || input[1] === '/')
  );
}

/** True when `child` is the same as, or lives underneath, `root` (both already resolved). */
export function isInside(root: string, child: string): boolean {
  if (child === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return child.startsWith(prefix);
}

/**
 * List the directories inside `input`.
 *
 * @throws {ControlError} `bad_request` for an unusable path or a non-directory, `not_found` when
 * the path does not exist. Never throws for a child entry — those degrade to `readable: false` or
 * are skipped.
 */
export async function listDirectory(input: unknown, options: FsListOptions = {}): Promise<FsListResult> {
  const requested = assertUsablePath(input);
  const maxEntries = Math.max(1, Math.min(MAX_FS_ENTRIES, options.maxEntries ?? MAX_FS_ENTRIES));

  let base: string;
  try {
    base = await realpath(requested);
  } catch (err) {
    throw fsError(err, requested);
  }

  try {
    const info = await stat(base);
    if (!info.isDirectory()) {
      throw new ControlError('bad_request', 'that path is not a directory');
    }
  } catch (err) {
    if (err instanceof ControlError) throw err;
    throw fsError(err, requested);
  }

  let names: string[];
  try {
    const dirents = await readdir(base, { withFileTypes: true });
    names = dirents.filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => d.name);
  } catch (err) {
    throw fsError(err, requested);
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const entries: FsEntry[] = [];
  for (const name of names) {
    if (entries.length >= maxEntries) break;
    const full = join(base, name);
    const entry = await describeChild(base, full, name);
    if (entry !== undefined) entries.push(entry);
  }

  const parent = dirname(base);
  return {
    path: base,
    ...(parent !== base ? { parent } : {}),
    entries,
  };
}

/**
 * Decide whether a child belongs in the listing.
 *
 * Returns `undefined` for anything that is not a directory we are willing to show: a plain file, a
 * dangling symlink, or — the security-relevant case — a symlink pointing outside the directory
 * being listed.
 */
async function describeChild(base: string, full: string, name: string): Promise<FsEntry | undefined> {
  let link: Awaited<ReturnType<typeof lstat>>;
  try {
    link = await lstat(full);
  } catch {
    return undefined; // vanished between readdir and lstat
  }

  let target = full;
  if (link.isSymbolicLink()) {
    try {
      target = await realpath(full);
    } catch {
      return undefined; // dangling link
    }
    if (!isInside(base, target)) return undefined; // refuses to follow out of the resolved root
    try {
      if (!(await stat(target)).isDirectory()) return undefined;
    } catch {
      return undefined;
    }
  } else if (!link.isDirectory()) {
    return undefined;
  }

  return { name, path: full, isDirectory: true, readable: await isReadable(target) };
}

async function isReadable(path: string): Promise<boolean> {
  try {
    // R_OK alone is not enough for a directory: listing it also needs the execute (search) bit.
    await access(path, FS.R_OK | FS.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Plausible starting points for the picker: the filesystem root and the daemon user's home on
 * POSIX (plus the usual removable-media parents when they exist), drive letters on Windows.
 */
export async function listRoots(): Promise<FsEntry[]> {
  const candidates: { name: string; path: string }[] = [];

  if (process.platform === 'win32') {
    // Home first: almost every folder a user picks lives under it (Documents, Music, Pictures), and
    // starting at `C:\` means drilling through `Users\<name>` every single time. Same courtesy the
    // POSIX branch below already extended.
    const home = homedir();
    if (home.length > 0) candidates.push({ name: parse(home).base || home, path: home });
    for (let code = 'A'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code += 1) {
      const letter = String.fromCharCode(code);
      candidates.push({ name: `${letter}:`, path: `${letter}:\\` });
    }
  } else {
    candidates.push({ name: '/', path: '/' });
    const home = homedir();
    if (home.length > 0 && home !== '/') candidates.push({ name: parse(home).base || home, path: home });
    for (const media of ['/mnt', '/media', '/srv', '/run/media']) candidates.push({ name: media, path: media });
  }

  const roots: FsEntry[] = [];
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate.path)).isDirectory()) continue;
    } catch {
      continue; // not present on this host
    }
    roots.push({
      name: candidate.name,
      path: candidate.path,
      isDirectory: true,
      readable: await isReadable(candidate.path),
    });
  }
  return roots;
}

/**
 * Map an fs failure onto a control error **without echoing Node's message**, which embeds the
 * path and, for a symlink loop or a mount error, host layout detail. The requested path is echoed
 * back instead: the caller supplied it, so it tells them nothing they did not already know.
 */
function fsError(err: unknown, requested: string): ControlError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case 'ENOENT':
      return new ControlError('not_found', `no such directory: ${requested}`);
    case 'ENOTDIR':
      return new ControlError('bad_request', `not a directory: ${requested}`);
    case 'EACCES':
    case 'EPERM':
      return new ControlError('bad_request', `permission denied: ${requested}`);
    case 'ELOOP':
      return new ControlError('bad_request', `too many symbolic links: ${requested}`);
    case 'ENAMETOOLONG':
      return new ControlError('bad_request', 'path is too long');
    default:
      return new ControlError('internal', 'the daemon could not read that directory');
  }
}
