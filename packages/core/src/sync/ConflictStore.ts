/**
 * The record of files that changed on both sides, and the one place a winner is ever picked.
 *
 * ## What a "conflict" physically is (verified against rclone v1.74.4, 2026-07-22)
 *
 * With ADR-0005's `--conflict-resolve none --conflict-loser num`, bisync does **not** leave one
 * file and hide the other. It renames *both* copies and cross-copies them, so after the run each
 * side holds:
 *
 * ```
 * a.txt.conflict1   the Path1 (this device) version
 * a.txt.conflict2   the Path2 (vault) version
 * ```
 *
 * and `a.txt` no longer exists on either side. Nothing has been lost, nothing has been chosen, and
 * — this is the part that matters operationally — **the pair keeps syncing normally**: in the same
 * run that produced the conflict above, an unrelated file changed on one side only was still copied
 * across. A conflict blocks one path, never the pair.
 *
 * ## Resolution
 *
 * {@link ConflictStore.resolve} acts on the **local** side only: it renames the chosen copy back to
 * the canonical name and deletes the loser. The next bisync then propagates that as one addition
 * plus two deletions, which is how the remote side converges. Touching the remote directly would
 * mean writing behind bisync's back between two of its own listings — the reliable way to
 * manufacture the "out of sync, run --resync" state this engine works hard to avoid.
 *
 * That local rename+delete is the ONLY point in the whole engine where one version of a file is
 * preferred over another, and it happens exclusively because the user said so.
 */

import { rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { AsyncQueue, writeFileAtomic } from '../settings/atomicWrite.js';
import { LOCAL_CONFLICT_SUFFIX, REMOTE_CONFLICT_SUFFIX } from './args.js';
import type { ConflictKeep, DetectedConflict } from './types.js';

export const CONFLICTS_SCHEMA_VERSION = 1;

interface ConflictsDoc {
  schemaVersion: number;
  conflicts: DetectedConflict[];
  updatedAt: string;
}

export class ConflictNotFoundError extends Error {
  constructor(vaultId: string, pairId: string, path: string) {
    super(`No unresolved conflict recorded for ${vaultId}/${pairId}: ${JSON.stringify(path)}`);
    this.name = 'ConflictNotFoundError';
  }
}

export class ConflictResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictResolveError';
  }
}

export type ConflictListener = (event: { type: 'conflict.new'; conflict: DetectedConflict }) => void;

export interface ConflictStoreOptions {
  /** Absolute path of `conflicts.json` — `configPaths().conflicts`. */
  file: string;
  /**
   * Absolute local root of a folder pair, or `undefined` when the pair is unknown. Injected rather
   * than looked up so the store never has to depend on the settings layer.
   */
  localPathFor: (vaultId: string, pairId: string) => string | undefined;
  now?: () => Date;
}

/**
 * `vaultId` + `pairId` + `path`, joined with NUL — the one byte no id and no filename on any
 * supported filesystem can contain, so two different triples can never collide into one key.
 */
function keyOf(vaultId: string, pairId: string, path: string): string {
  return `${vaultId}\u0000${pairId}\u0000${path}`;
}

/**
 * Join a repo-relative path onto a root, refusing anything that escapes it.
 *
 * The `path` of a conflict travels in over the control API (`conflict.resolve`). Without this check
 * a caller could hand the daemon `../../.ssh/authorized_keys` and have it renamed or deleted.
 */
export function resolveInsideRoot(root: string, relPath: string): string {
  if (!isAbsolute(root)) {
    throw new ConflictResolveError(`Pair local path ${JSON.stringify(root)} must be absolute`);
  }
  // Spaces are ordinary in filenames; NUL is not, and would truncate the path inside libuv.
  if (relPath.length === 0 || relPath.includes('\u0000')) {
    throw new ConflictResolveError(`Invalid conflict path ${JSON.stringify(relPath)}`);
  }
  if (isAbsolute(relPath)) {
    throw new ConflictResolveError(
      `Conflict path ${JSON.stringify(relPath)} must be relative to the folder pair's root`,
    );
  }
  const absolute = resolvePath(root, relPath);
  const rel = relative(resolvePath(root), absolute);
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep()}`) || isAbsolute(rel)) {
    throw new ConflictResolveError(
      `Conflict path ${JSON.stringify(relPath)} escapes the folder pair's root`,
    );
  }
  return absolute;
}

function sep(): string {
  return process.platform === 'win32' ? '\\' : '/';
}

export class ConflictStore {
  readonly #file: string;
  readonly #localPathFor: (vaultId: string, pairId: string) => string | undefined;
  readonly #now: () => Date;
  readonly #queue = new AsyncQueue();
  readonly #listeners = new Set<ConflictListener>();
  #byKey = new Map<string, DetectedConflict>();
  #loaded = false;

  constructor(options: ConflictStoreOptions) {
    this.#file = options.file;
    this.#localPathFor = options.localPathFor;
    this.#now = options.now ?? (() => new Date());
  }

  static async open(options: ConflictStoreOptions): Promise<ConflictStore> {
    const store = new ConflictStore(options);
    await store.load();
    return store;
  }

  on(listener: ConflictListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(conflict: DetectedConflict): void {
    for (const listener of this.#listeners) {
      try {
        listener({ type: 'conflict.new', conflict });
      } catch {
        /* a listener must never be able to abort conflict bookkeeping */
      }
    }
  }

  /**
   * Read `conflicts.json`. A missing file is an empty store; a **corrupt** one is too, but loudly —
   * conflicts are a derived record (bisync re-reports an unresolved conflict on every run), so
   * refusing to start over a bad JSON file would strand the daemon for no gain.
   */
  async load(): Promise<void> {
    const { readFile } = await import('node:fs/promises');
    let text: string;
    try {
      text = await readFile(this.#file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.#byKey = new Map();
        this.#loaded = true;
        return;
      }
      throw err;
    }
    this.#byKey = new Map(
      parseDoc(text).map((c) => [keyOf(c.vaultId, c.pairId, c.path), c] as const),
    );
    this.#loaded = true;
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  list(vaultId?: string, pairId?: string): DetectedConflict[] {
    const all = [...this.#byKey.values()];
    return all.filter(
      (c) =>
        (vaultId === undefined || c.vaultId === vaultId) &&
        (pairId === undefined || c.pairId === pairId),
    );
  }

  count(vaultId?: string, pairId?: string): number {
    return this.list(vaultId, pairId).length;
  }

  has(vaultId: string, pairId: string, path: string): boolean {
    return this.#byKey.has(keyOf(vaultId, pairId, path));
  }

  /**
   * Record conflicts a run detected. De-duplicated by `(vaultId, pairId, path)` — bisync reports an
   * unresolved conflict again on every subsequent run, and re-notifying the user each time would
   * make the GUI unusable.
   *
   * @returns only the conflicts that were not already known.
   */
  async record(conflicts: readonly DetectedConflict[]): Promise<DetectedConflict[]> {
    return this.#queue.run(async () => {
      const added: DetectedConflict[] = [];
      for (const conflict of conflicts) {
        const key = keyOf(conflict.vaultId, conflict.pairId, conflict.path);
        if (this.#byKey.has(key)) continue;
        this.#byKey.set(key, conflict);
        added.push(conflict);
      }
      if (added.length > 0) await this.#persist();
      for (const conflict of added) this.#emit(conflict);
      return added;
    });
  }

  /** Forget a conflict without touching the filesystem (pair removed, vault deleted, …). */
  async clear(vaultId: string, pairId: string, path: string): Promise<boolean> {
    return this.#queue.run(async () => {
      const removed = this.#byKey.delete(keyOf(vaultId, pairId, path));
      if (removed) await this.#persist();
      return removed;
    });
  }

  /** Forget every conflict of one pair (or one vault when `pairId` is omitted). */
  async clearPair(vaultId: string, pairId?: string): Promise<number> {
    return this.#queue.run(async () => {
      let removed = 0;
      for (const [key, conflict] of [...this.#byKey]) {
        if (conflict.vaultId !== vaultId) continue;
        if (pairId !== undefined && conflict.pairId !== pairId) continue;
        this.#byKey.delete(key);
        removed += 1;
      }
      if (removed > 0) await this.#persist();
      return removed;
    });
  }

  /**
   * Apply the user's choice: keep one copy under the canonical name, delete the other. Local side
   * only — the next sync propagates it (see the module docs).
   *
   * @throws {ConflictNotFoundError} when no such conflict is on record.
   * @throws {ConflictResolveError} when the path escapes the pair root, the chosen copy is missing,
   *   or a file already occupies the canonical name (which would mean silently destroying it).
   */
  async resolve(
    vaultId: string,
    pairId: string,
    path: string,
    keep: ConflictKeep,
  ): Promise<DetectedConflict> {
    return this.#queue.run(async () => {
      const key = keyOf(vaultId, pairId, path);
      const conflict = this.#byKey.get(key);
      if (conflict === undefined) throw new ConflictNotFoundError(vaultId, pairId, path);

      const root = this.#localPathFor(vaultId, pairId);
      if (root === undefined) {
        throw new ConflictResolveError(
          `Folder pair ${vaultId}/${pairId} is not configured on this device`,
        );
      }

      const winnerRel = keep === 'local' ? conflict.localCopy : conflict.remoteCopy;
      const loserRel = keep === 'local' ? conflict.remoteCopy : conflict.localCopy;
      const winner = resolveInsideRoot(root, winnerRel);
      const loser = resolveInsideRoot(root, loserRel);
      const canonical = resolveInsideRoot(root, conflict.path);

      if (!(await isFile(winner))) {
        throw new ConflictResolveError(
          `The ${keep} copy ${JSON.stringify(winnerRel)} is not present on disk — it may have been ` +
            'resolved manually already. Re-run the sync to refresh the conflict list.',
        );
      }
      if (await exists(canonical)) {
        throw new ConflictResolveError(
          `${JSON.stringify(conflict.path)} already exists — resolving would overwrite it. Move or ` +
            'delete it first, then resolve again.',
        );
      }

      // Winner first: if the process dies between the two steps, both copies still exist under
      // *some* name and the next run re-reports the conflict. Deleting first could lose the loser
      // with no winner promoted.
      await rename(winner, canonical);
      await rm(loser, { force: true });

      this.#byKey.delete(key);
      await this.#persist();
      return conflict;
    });
  }

  async #persist(): Promise<void> {
    const doc: ConflictsDoc = {
      schemaVersion: CONFLICTS_SCHEMA_VERSION,
      conflicts: [...this.#byKey.values()],
      updatedAt: this.#now().toISOString(),
    };
    await writeFileAtomic(this.#file, `${JSON.stringify(doc, null, 2)}\n`);
  }
}

/**
 * Build a {@link DetectedConflict} from a path bisync reported as changed on both sides.
 *
 * The `.conflict1`/`.conflict2` names are derived rather than scraped from the rename lines,
 * because those lines carry the *absolute* path on whichever side rclone happened to log, while the
 * store needs a path relative to the pair root on this device.
 */
export function conflictFromPath(
  vaultId: string,
  pairId: string,
  path: string,
  detectedAt: string,
): DetectedConflict {
  return {
    vaultId,
    pairId,
    path,
    detectedAt,
    localCopy: `${path}${LOCAL_CONFLICT_SUFFIX}`,
    remoteCopy: `${path}${REMOTE_CONFLICT_SUFFIX}`,
  };
}

function parseDoc(text: string): DetectedConflict[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null) return [];
  const conflicts = (parsed as { conflicts?: unknown }).conflicts;
  if (!Array.isArray(conflicts)) return [];
  return conflicts.filter(isConflict);
}

function isConflict(value: unknown): value is DetectedConflict {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c['vaultId'] === 'string' &&
    typeof c['pairId'] === 'string' &&
    typeof c['path'] === 'string' &&
    typeof c['detectedAt'] === 'string' &&
    typeof c['localCopy'] === 'string' &&
    typeof c['remoteCopy'] === 'string'
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
