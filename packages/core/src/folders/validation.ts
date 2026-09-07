/**
 * Validation for the folder-centric model.
 *
 * The nesting rule is the load-bearing one and its meaning changes here, deliberately:
 *
 * - **Old:** no two *pairs* may equal-or-nest, checked per manager (`VaultManager` across all
 *   vaults, `DirectTargetManager` across all targets). Because it compared pairs, one directory
 *   sent to both Scramble and a NAS was two pairs with the same `localPath` — and therefore
 *   *forbidden*, which is precisely the thing this redesign exists to allow.
 * - **New:** no two *folders* may equal-or-nest, checked globally across both kinds. One folder
 *   with N destinations is legal by construction: it is a single record with a single `localPath`,
 *   so there is nothing to compare against itself.
 *
 * What must NOT be lost in that change: two DIFFERENT folders that nest are still refused, and now
 * refused across kinds too — a Scramble-destined folder nested inside a NAS-destined one was
 * unchecked in both directions before, because neither manager could see the other's pairs. That
 * gap is closed here rather than merely preserved.
 *
 * Why nesting is refused at all (ADR-0005): nested bisync baselines re-propagate each other's
 * deletions — the inner root sees the outer root's tidy-up as a remote deletion and replays it.
 */

import { localPathsOverlap, remotePathsOverlap, VaultValidationError } from '../vaults/validation.js';
import type { LocalPathProbe } from '../vaults/validation.js';
import { isScramble, scopeIdOf, type SyncDestination, type SyncFolder } from './types.js';

/**
 * Reject a candidate local path that equals, contains, or is contained by another folder's.
 *
 * Comparison is on `realpath`s: two folders can name one directory through different symlinks, and
 * a string comparison would happily accept both.
 *
 * The ENOENT fallback to the configured string is deliberate and is carried over verbatim from
 * `VaultManager.#assertLocalPathIsFree`: a folder whose path is currently unavailable (an unmounted
 * NAS, a disconnected drive) must keep blocking. Skipping it would let a nested root be added in
 * exactly the window where nobody could notice.
 *
 * @param ignoreFolderId the folder being edited, so it does not collide with itself.
 */
export async function assertFoldersDoNotNest(
  folders: readonly SyncFolder[],
  candidateRealPath: string,
  probe: LocalPathProbe,
  ignoreFolderId?: string,
): Promise<void> {
  for (const folder of folders) {
    if (folder.id === ignoreFolderId) continue;
    let otherReal: string;
    try {
      otherReal = await probe.realpath(folder.localPath);
    } catch {
      otherReal = folder.localPath;
    }
    if (localPathsOverlap(candidateRealPath, otherReal)) {
      throw new VaultValidationError(
        'localPath',
        `Local path overlaps the folder ${JSON.stringify(folder.displayName)} ` +
          `(${folder.localPath}). Nested sync roots make each run see the other's deletions as ` +
          `remote deletions and propagate them again — refusing.`,
      );
    }
  }
}

/** The scope+path identity of one destination, for uniqueness checks. */
function endpointKey(d: SyncDestination): string {
  return `${d.kind}\u0000${scopeIdOf(d)}\u0000${d.remoteSubpath}`;
}

/**
 * Within ONE folder, no two destinations may name the same endpoint, or overlapping paths on the
 * same scope.
 *
 * Two destinations of one folder pointing at the same remote directory would have two independent
 * baselines over one tree — the same failure mode as nested local roots, in the other direction.
 * Sending one folder to two DIFFERENT scopes at the same `remoteSubpath` is fine and common (the
 * NAS and homeserver can both hold `PRIMARY_SHARE`), which is why the scope id is part of the key.
 */
export function assertDestinationEndpointsDistinct(folder: SyncFolder): void {
  const seen = new Set<string>();
  for (const d of folder.destinations) {
    const key = endpointKey(d);
    if (seen.has(key)) {
      throw new VaultValidationError(
        'destinations',
        `Folder ${JSON.stringify(folder.displayName)} has two destinations pointing at the same ` +
          `place (${d.kind} ${scopeIdOf(d)}, ${JSON.stringify(d.remoteSubpath)}).`,
      );
    }
    seen.add(key);
  }

  for (let i = 0; i < folder.destinations.length; i++) {
    for (let j = i + 1; j < folder.destinations.length; j++) {
      const a = folder.destinations[i];
      const b = folder.destinations[j];
      if (a === undefined || b === undefined) continue;
      if (a.kind !== b.kind || scopeIdOf(a) !== scopeIdOf(b)) continue;
      if (remotePathsOverlap(a.remoteSubpath, b.remoteSubpath)) {
        throw new VaultValidationError(
          'destinations',
          `Folder ${JSON.stringify(folder.displayName)} sends to overlapping remote paths on one ` +
            `destination (${JSON.stringify(a.remoteSubpath)} and ${JSON.stringify(b.remoteSubpath)}).`,
        );
      }
    }
  }
}

/**
 * At most one two-way destination per folder.
 *
 * Two-way means "either side may be the newer one", and rclone bisync resolves that against exactly
 * ONE peer. Two two-way destinations on one folder is a three-way merge nobody implements: a change
 * made on a reference Linux install would reach this device on its next run, then be pushed to the NAS as if it were
 * a local edit, while the NAS's own edits race back — with two independent baselines that never see
 * each other. ADR-0005 forbids guessing a winner, and this is a shape where a winner must be
 * guessed, so it is refused at configuration time instead of discovered at 3am.
 *
 * One two-way plus any number of one-way backups is fine, and is the expected setup: the folder has
 * a single authoritative peer, and the backups are downstream of whatever that agreement produces.
 */
export function assertAtMostOneTwoWay(folder: SyncFolder): void {
  const twoWay = folder.destinations.filter((d) => d.mode === 'sync');
  if (twoWay.length <= 1) return;
  const names = twoWay.map((d) => `${d.kind}:${scopeIdOf(d)}`).join(', ');
  throw new VaultValidationError(
    'destinations',
    `Folder ${JSON.stringify(folder.displayName)} has ${String(twoWay.length)} two-way ` +
      `destinations (${names}). A folder can mirror with at most one place — every other ` +
      `destination must be a one-way backup, or there is no single answer to "which copy is newer".`,
  );
}

/** Every folder-level rule that needs no filesystem access. */
export function assertFolderIsCoherent(folder: SyncFolder): void {
  assertDestinationEndpointsDistinct(folder);
  assertAtMostOneTwoWay(folder);
}

/** True when this folder has a Scramble destination — i.e. it spends the upload allowance. */
export function usesScramble(folder: SyncFolder): boolean {
  return folder.destinations.some((d) => isScramble(d) && d.enabled);
}
