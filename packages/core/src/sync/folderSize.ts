/**
 * How big is a local folder — the denominator for "how much of this is on the far end yet".
 *
 * ## Why this exists at all
 *
 * A one-way `rclone sync` keeps no state between runs: it re-lists both sides every time and only
 * ever reports what THIS run has to move. So the engine can say "2.18 GB sent, 130 GB left" but has
 * nothing to answer the question a user actually asks — *how much of my folder is over there?* Both
 * of rclone's figures exclude everything already stored, which is precisely the part that question
 * is about. Measuring the source is the missing half.
 *
 * ## Bounded, and honest when it gives up
 *
 * Walking a tree is cheap on a local disk and ruinous on a stale network mount, so the walk carries
 * an entry cap AND a wall-clock budget and returns {@link FolderSize.complete} `false` when it hits
 * either. A partial sum is deliberately still returned — it is a useful lower bound and the caller
 * can label it as approximate — but it is never silently presented as the total. The one thing this
 * must not do is block a sync from starting or make a progress bar lie.
 *
 * Symlinks are **not** followed (`lstat`, and directory recursion only for real directories). A
 * followed link can leave the tree, be counted twice, or form a cycle; none of those produce a
 * number worth having, and the sync itself is what decides what actually gets copied.
 */

import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface FolderSize {
  bytes: number;
  files: number;
  /** False when the walk hit {@link FolderSizeLimits} and stopped early — the sum is a lower bound. */
  complete: boolean;
}

export interface FolderSizeLimits {
  /** Hard cap on entries visited. Default 2,000,000 — far above any real sync folder. */
  maxEntries?: number;
  /** Wall-clock budget in ms. Default 20 s. A slow mount hits this long before the entry cap. */
  budgetMs?: number;
  /** Injected in tests; defaults to `Date.now`. */
  now?: () => number;
}

const DEFAULT_MAX_ENTRIES = 2_000_000;
const DEFAULT_BUDGET_MS = 20_000;

/**
 * Names skipped wherever they appear, mirroring the always-on `DEFAULT_EXCLUDES` the sync itself
 * applies (`vaults/types.ts`). Deliberately only the exact, unambiguous junk names — this is not a
 * glob engine, and a figure that disagrees slightly with rclone's is far better than one that
 * silently omits a real directory because a pattern over-matched.
 */
const SKIP_NAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '$RECYCLE.BIN',
  'System Volume Information',
]);

/**
 * Sum the sizes of every file under `root`.
 *
 * Never throws for an unreadable subdirectory or a file that vanishes mid-walk — those are skipped
 * and the walk continues, because a folder being actively synced is a folder being actively written
 * to. Only a `root` that cannot be read at all yields `undefined`.
 */
export async function folderSize(
  root: string,
  limits: FolderSizeLimits = {},
): Promise<FolderSize | undefined> {
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const budgetMs = limits.budgetMs ?? DEFAULT_BUDGET_MS;
  const now = limits.now ?? Date.now;
  const deadline = now() + budgetMs;

  try {
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory()) return undefined;
  } catch {
    return undefined; // not there / not readable — the caller shows "unknown", never a zero
  }

  let bytes = 0;
  let files = 0;
  let visited = 0;
  let complete = true;

  const stack: string[] = [root];
  while (stack.length > 0) {
    if (visited >= maxEntries || now() >= deadline) {
      complete = false;
      break;
    }
    const dir = stack.pop() as string;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // permission denied, or it vanished — skip this subtree, keep the rest
    }

    for (const entry of entries) {
      if (visited >= maxEntries || now() >= deadline) {
        complete = false;
        break;
      }
      visited += 1;
      if (SKIP_NAMES.has(entry.name)) continue;

      const full = join(dir, entry.name);
      // `isDirectory()`/`isFile()` on a Dirent already reflect lstat semantics (a symlink reports as
      // neither), so a link is skipped without an extra syscall and without being followed.
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = await lstat(full);
          bytes += st.size;
          files += 1;
        } catch {
          // vanished between readdir and lstat — normal in a live folder
        }
      }
    }
  }

  return { bytes, files, complete };
}
