/**
 * Drop a bisync lock that a dead run left behind.
 *
 * `rclone bisync` writes `<workdir>/<paths>.lck` at the start of a run and removes it at the end. A
 * run killed in between — the installer replacing the app, a reboot, a crash — leaves it, and every
 * later run of that pair then exits 1 with `prior lock file found`. Before `--max-lock` was passed
 * (see `args.ts`) the lock carried an expiry 200 years out, so this blocked the PRIMARY_SHARE ⇄ NAS
 * pair from 2026-11-06 until someone looked, with nothing in the UI but "rclone exited with code 1".
 *
 * `--max-lock` fixes every lock written from now on. This fixes the ones already on disk, and is the
 * belt to that pair of braces: the file records the PID of the rclone that wrote it, so a lock whose
 * process is gone is provably stale whatever its expiry says.
 *
 * ## What it will NOT do
 *
 * It never removes a lock whose process is still alive, whose expiry has not passed and which was
 * renewed recently — that is a real, running bisync (the engine serialises runs per pair, but a
 * manual `rclone` from a terminal is exactly what the lock exists to stop).
 *
 * ## The reused-PID case
 *
 * Windows recycles PIDs within days, so "the PID is alive" does not prove the lock is. The legacy
 * lock (expiry 200 years out, never renewed) would then survive for ever behind an unrelated
 * process. A run that holds a lock renews it (`TimeRenewed`) — and a legacy lock is only ever
 * written once — so a lock nobody has renewed for {@link UNRENEWED_STALE_MS} is stale whatever its
 * PID says. A bisync that genuinely runs for more than a day with an unlimited lock is the one case
 * this gets wrong, and the run it would collide with is the engine's own, which is not running.
 */
import { readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export interface StaleLockDeps {
  /** Injected for tests. */
  now?: () => number;
  /** Injected for tests. Default: `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean;
}

/** What rclone writes into a `.lck` file (all values are strings). */
interface LockFile {
  PID?: string;
  TimeRenewed?: string;
  TimeExpires?: string;
}

/** A lock nobody has renewed for this long is dead, even when its PID has since been reused. */
export const UNRENEWED_STALE_MS = 24 * 60 * 60 * 1000;

function processIsAlive(pid: number): boolean {
  try {
    // Signal 0 checks existence/permission without delivering anything.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = it exists but belongs to someone else — alive. ESRCH = gone.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove every stale `.lck` directly inside `workdir`. Returns the paths it removed.
 *
 * Never throws: an unreadable directory or a half-written lock is not a reason to fail the run
 * that is about to start — rclone will report the lock itself if it really is one.
 */
export async function clearStaleBisyncLocks(workdir: string, deps: StaleLockDeps = {}): Promise<string[]> {
  const now = deps.now ?? Date.now;
  const isAlive = deps.isAlive ?? processIsAlive;
  const removed: string[] = [];

  let names: string[];
  try {
    names = await readdir(workdir);
  } catch {
    return removed;
  }

  for (const name of names) {
    if (!name.endsWith('.lck')) continue;
    const path = join(workdir, name);
    try {
      const lock = JSON.parse(await readFile(path, 'utf8')) as LockFile;
      const pid = Number.parseInt(lock.PID ?? '', 10);
      const expires = Date.parse(lock.TimeExpires ?? '');
      const renewed = Date.parse(lock.TimeRenewed ?? '');
      const expired = Number.isFinite(expires) && expires < now();
      const orphaned = Number.isInteger(pid) && pid > 0 && !isAlive(pid);
      const abandoned = Number.isFinite(renewed) && now() - renewed > UNRENEWED_STALE_MS;
      if (expired || orphaned || abandoned) {
        await unlink(path);
        removed.push(path);
      }
    } catch {
      // Unreadable / not JSON / already gone — leave it for rclone to judge.
    }
  }
  return removed;
}
