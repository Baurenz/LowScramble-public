/**
 * Turn the two OLD pair shapes into the ONE new folder shape, by local path.
 *
 * ## Why this is a pure function with no filesystem access
 *
 * It runs inside the settings loader (`migrations.ts`), which is synchronous and deliberately
 * filesystem-free: `normaliseLocalPath` was split out of `resolveLocalDirectory` for exactly this
 * reason, and the loader keeps a pair whose `localPath` is missing rather than dropping it (an
 * unmounted NAS is not a removed folder). So: **no `realpath`, no `stat`, no `await`.** Grouping is
 * on the same case-folded, separator-normalised key `localPathsOverlap` uses, which is a string
 * operation on `resolve()`d paths and nothing more.
 *
 * The consequence is worth stating: two pairs that name one directory through *different symlinks*
 * will NOT merge here. That is the safe direction — they stay two folders, and the first write
 * through `FolderManager` (which does have a probe) refuses the overlap and says so. Merging them
 * blind, in a loader that cannot check, would silently unify two configurations the user made
 * separately.
 *
 * ## Id preservation is the whole point
 *
 * Every id that names something on disk or keys live runtime state is carried through verbatim:
 *
 * - the vault pair's id becomes the `ScrambleDestination.id` **and** the `SyncFolder.id`, because
 *   it is the bisync workdir segment (`state/<vaultId>/<pairId>/`), the `QuotaHoldStore` key, the
 *   `staged` entry, the `SyncEngine.jobFor` key, the `UploadLedger` reservation key and the
 *   `Scheduler` state key. A fresh id would orphan the baseline — which flips `needsResync` and
 *   pushes the user toward `--resync`, the one operation ADR-0005 flags as able to overwrite the
 *   cloud copy — and drop the live quota hold, costing a full two-sided `--dry-run` over the
 *   single-core bridge to rediscover.
 * - each direct pair's id becomes its `DirectDestination.id`, preserving `lastSyncedAt`/`lastResult`
 *   continuity.
 * - `vaultId` and `targetId` are only ever referenced, never regenerated.
 *
 * `remoteSubpath` is likewise copied **verbatim, never renormalised**: it is the remote root of
 * data already uploaded, and any change — even of case — re-uploads everything and strands the old
 * tree.
 */

import { resolve, sep } from 'node:path';
import type { FolderPair } from '../vaults/types.js';
import type { DirectFolderPair, DirectTarget } from '../direct/types.js';
import type { DirectDestination, ScrambleDestination, SyncDestination, SyncFolder } from './types.js';

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

/** Same identity `localPathsOverlap` compares on — case-folded where the OS is, no trailing sep. */
function pathKey(path: string): string {
  const abs = resolve(path);
  const trimmed = abs.length > 1 && abs.endsWith(sep) ? abs.slice(0, -1) : abs;
  return CASE_INSENSITIVE_FS ? trimmed.toLowerCase() : trimmed;
}

/** `C:\Users\you\Music\Engine Library` → `Engine Library`; falls back to the whole path. */
function displayNameFor(localPath: string): string {
  const abs = resolve(localPath);
  const trimmed = abs.length > 1 && abs.endsWith(sep) ? abs.slice(0, -1) : abs;
  const parts = trimmed.split(/[\\/]/).filter((p) => p.length > 0);
  const last = parts.at(-1);
  return last !== undefined && last.length > 0 ? last : trimmed;
}

export interface DeriveFoldersInput {
  /** Keyed by vault id, exactly as `DeviceSettings.folderPairs` holds them. */
  folderPairs: Record<string, FolderPair[]>;
  directTargets: readonly DirectTarget[];
  /** Keyed by target id, exactly as `DeviceSettings.directFolderPairs` holds them. */
  directFolderPairs: Record<string, DirectFolderPair[]>;
  /** Injected so the loader stays deterministic and testable. */
  now: () => string;
}

export interface DeriveFoldersResult {
  folders: SyncFolder[];
  /** Human-readable record of every merge, for the migration's repair log. */
  notes: string[];
}

/**
 * Group both kinds of pair into folders by local path.
 *
 * Order is deterministic and matters: all vault pairs first (in `folderPairs` insertion order),
 * then direct pairs in `directTargets` order. The FIRST constituent pair of a folder donates its id
 * — never `randomUUID`, so re-running the derivation on the same input is a no-op.
 */
export function deriveFolders(input: DeriveFoldersInput): DeriveFoldersResult {
  const byPath = new Map<string, SyncFolder>();
  const notes: string[] = [];
  const at = input.now();

  const attach = (localPath: string, destination: SyncDestination, sourceLabel: string): void => {
    const key = pathKey(localPath);
    const existing = byPath.get(key);
    if (existing !== undefined) {
      existing.destinations.push(destination);
      notes.push(
        `folder ${JSON.stringify(existing.displayName)} (${existing.localPath}): merged ${sourceLabel} ` +
          `as a second destination`,
      );
      return;
    }
    byPath.set(key, {
      // The first constituent pair donates its id — see the module docs.
      id: destination.id,
      displayName: displayNameFor(localPath),
      localPath,
      excludes: [],
      enabled: true,
      destinations: [destination],
      createdAt: at,
      updatedAt: at,
    });
  };

  for (const [vaultId, pairs] of Object.entries(input.folderPairs)) {
    for (const pair of pairs) {
      const destination: ScrambleDestination = {
        kind: 'scramble',
        id: pair.id,
        vaultId,
        remoteSubpath: pair.remoteSubpath,
        mode: pair.mode,
        enabled: pair.enabled,
        excludes: [...pair.excludes],
      };
      attach(pair.localPath, destination, `Scramble vault ${vaultId}`);
      // `uploadPriority` is a property of the FOLDER (it orders folders against one another for the
      // single account-wide allowance), so it is lifted off the pair rather than copied per
      // destination — a direct destination has no allowance to be ordered within.
      if (pair.uploadPriority !== undefined) {
        const folder = byPath.get(pathKey(pair.localPath));
        if (folder !== undefined) folder.uploadPriority = pair.uploadPriority;
      }
    }
  }

  for (const target of input.directTargets) {
    for (const pair of input.directFolderPairs[target.id] ?? []) {
      const destination: DirectDestination = {
        kind: 'direct',
        id: pair.id,
        targetId: pair.targetId,
        remoteSubpath: pair.remoteSubpath,
        // Every direct pair that exists today is one-way: `DirectFolderPair` had no `mode` field at
        // all, because there was only one mode. Migrating them as anything but `backup` would
        // silently promote a folder to two-way, which demands a first `--resync` and starts
        // propagating deletions.
        mode: 'backup',
        enabled: pair.enabled,
        excludes: [...pair.excludes],
        ...(pair.lastSyncedAt !== undefined ? { lastSyncedAt: pair.lastSyncedAt } : {}),
        ...(pair.lastResult !== undefined
          ? {
              lastResult: {
                at: pair.lastResult.at,
                ok: pair.lastResult.ok,
                summary: pair.lastResult.message,
                ...(pair.lastResult.cancelled === true ? { cancelled: true } : {}),
              },
            }
          : {}),
      };
      attach(pair.localPath, destination, `direct target ${JSON.stringify(target.displayName)}`);
    }
  }

  return { folders: [...byPath.values()], notes };
}
