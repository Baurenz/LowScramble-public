/**
 * Pure predicates over the wire types — **no Node imports, ever.**
 *
 * Their own leaf module rather than living in `index.ts`, because `index.ts` re-exports
 * `socketPath.js`, which needs `node:path`/`node:fs`/`node:os`/`node:net`/`node:child_process`. As
 * long as the Electron renderer imported only *types* from `@lowscramble/ipc` that cost nothing —
 * types vanish at compile time. The moment it imports a real FUNCTION from the package root, Vite
 * pulls the whole Node-only module into the browser bundle and the build dies on
 * `"join" is not exported by "__vite-browser-external"`.
 *
 * So: anything the renderer must call at runtime belongs here, and the renderer imports it from
 * this file directly. Keep this module free of imports other than `type`-only ones.
 */

import type { BridgeInfo, BuildStamp, MachineBackupStatus } from './index.js';

/**
 * Whether restarting the bridge could plausibly fix this condition — the single place that decides
 * whether a client offers the action.
 *
 * Restarting is destructive: it aborts in-flight transfers and burns upload allowance already
 * spent. So it is offered only where it is the actual remedy. `starting` and `saturated` are
 * working states; `auth-failed` and `logged-out` need the user, and restarting reproduces them a
 * few hundred milliseconds later, forever.
 */
export function bridgeRestartWorthwhile(bridge: BridgeInfo | undefined): boolean {
  if (bridge === undefined || !bridge.running) return false;
  switch (bridge.condition) {
    case 'unreachable':
    case 'degraded':
    case 'crash-loop':
      return true;
    case undefined:
      // An older daemon that does not report a condition: fall back to the coarse signal.
      return !bridge.healthy;
    default:
      return false;
  }
}

/**
 * Whether this machine could actually be restored right now.
 *
 * `protection` is the only honest source: no snapshot exists until a run COMPLETES, so a seed that
 * has uploaded 400 GB over ten nights still restores nothing. Never derive this from byte counts.
 */
export function machineIsRecoverable(machine: MachineBackupStatus | undefined): boolean {
  return machine?.protection === 'protected';
}

/**
 * When this machine's NEWEST restore point was taken, as far as the status itself can say — or
 * `undefined` when it cannot say.
 *
 * `latestRestorePoint` alone is not enough, and the gap bit for real on 2026-10-01: the daemon only
 * lists a repository on an explicit `backup.restorePoints` (a status poll must never queue a
 * `restic snapshots` behind real transfers on the one bridge — ADR-0011), so a machine nobody has
 * opened since the daemon started has NO `latestRestorePoint` at all. The device switcher then fell
 * back to `firstSnapshotAt` — the day the machine first became recoverable — and showed the NAS as
 * "Restore point 16 Sept", red, "Backup has stopped", fifteen days after its seed, with a run that
 * had finished that morning.
 *
 * The status already carries the answer: a run that ended with a `snapshotId` created that snapshot
 * at its own start (restic stamps the snapshot when the backup begins — `startedAt`), `ok` or merely
 * `incomplete`. The later of the two sources wins, because a cached list can be older than the run
 * that finished after it was taken.
 *
 * Deliberately NOT a fallback to `firstSnapshotAt`: that is a lower bound on how long the machine
 * has been recoverable, never the age of its newest point, and a caller that needs it must say so in
 * different words ("Recoverable since …").
 */
export function newestRestorePointAt(machine: MachineBackupStatus | undefined): string | undefined {
  if (machine === undefined) return undefined;
  const fromList = machine.latestRestorePoint?.at;
  const run = machine.lastRun;
  // A failed run can carry a snapshot id too (it lost its shadow copy): not a point to rely on.
  const fromRun = run?.ok === true && run.snapshotId !== undefined ? run.startedAt : undefined;
  const a = fromList !== undefined ? Date.parse(fromList) : NaN;
  const b = fromRun !== undefined ? Date.parse(fromRun) : NaN;
  if (Number.isNaN(a) && Number.isNaN(b)) return undefined;
  if (Number.isNaN(b)) return fromList;
  if (Number.isNaN(a)) return fromRun;
  return b > a ? fromRun : fromList;
}

/**
 * Validate an untrusted value into a {@link BuildStamp}, or `undefined`.
 *
 * The daemon and the desktop shell both read their stamp back out of a JSON file on disk that a
 * build step wrote, so the value arriving here is genuinely untrusted: the file can be absent, a
 * half-written zero-byte leftover, or from an older shape. Nothing about a build stamp is worth
 * crashing a daemon at import time or blanking a settings screen over, so anything that is not a
 * complete, well-formed stamp is simply "unstamped".
 *
 * `builtAt` is checked for parseability, not just for being a string: an unparseable date renders
 * as "Invalid Date" in every client, which is worse than admitting the build is unstamped.
 */
export function parseBuildStamp(raw: unknown): BuildStamp | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { commit, builtAt, dirty } = raw as Record<string, unknown>;
  if (typeof commit !== 'string' || commit === '') return undefined;
  if (typeof builtAt !== 'string' || Number.isNaN(Date.parse(builtAt))) return undefined;
  // `dirty` is absent rather than `false` on a clean build, so only `true` is ever carried over.
  return { commit, builtAt, ...(dirty === true ? { dirty: true } : {}) };
}

/**
 * The abbreviated sha, for display — `4454c3f`.
 *
 * Only the abbreviation: `dirty` is deliberately NOT folded in as a `-dirty` suffix here, because
 * every surface says it differently (a tooltip has room for "uncommitted changes", a one-line CLI
 * header does not) and a suffix baked in at this level would be pasted into `git show` by someone
 * eventually. `commit` is `'unknown'` when git could not be consulted at build time; abbreviating
 * that to `unknow` would look like a sha, so it is passed through whole.
 */
export function shortCommit(build: BuildStamp | undefined): string | undefined {
  if (build === undefined) return undefined;
  return build.commit === 'unknown' ? 'unknown' : build.commit.slice(0, 7);
}

/** What is on the far end overall — see {@link overallStored}. */
export interface OverallStored {
  /** Bytes of this folder believed to be on the destination right now. */
  storedBytes: number;
  /** The whole folder's size on the source machine. */
  totalBytes: number;
  /** 0–100, clamped. */
  percent: number;
  /** The source measurement was cut short, so `totalBytes` is a lower bound — label it "about". */
  approximate: boolean;
}

/**
 * How much of a folder is on the far end, as opposed to how much THIS RUN has sent.
 *
 * The distinction is the whole point. rclone skips files that already match on the destination and
 * never counts them, so `transferredBytes`/`totalBytes` describe only the outstanding work: a folder
 * 94 % copied and one 0 % copied both open a run at zero, which reads as "it started over". That
 * cost real confusion more than once before this existed.
 *
 * Derived, not tracked — a one-way `rclone sync` keeps no state between runs, so there is nothing to
 * read back. The run itself reveals how much it did *not* need to send, and `sourceTotalBytes` (the
 * daemon's measurement of the source folder) supplies the denominator:
 *
 * ```
 * alreadyStored = sourceTotalBytes - totalBytes    // what this run found it could skip
 * storedNow     = alreadyStored + transferredBytes // reaches sourceTotalBytes as the run finishes
 * ```
 *
 * Returns `undefined` — meaning *render nothing* — in the two cases where any number would be a
 * lie: when the source could not be measured, and while rclone is still comparing the two sides.
 * Lives here rather than in the renderer's own formatters because it is a reading of the wire
 * contract, and because here it is covered by the test suite that actually runs.
 */
export function overallStored(live: {
  phase?: string;
  transferredBytes?: number;
  totalBytes?: number;
  sourceTotalBytes?: number;
  sourceTotalComplete?: boolean;
}): OverallStored | undefined {
  const finite = (v: number | undefined): v is number =>
    typeof v === 'number' && Number.isFinite(v);

  const total = live.sourceTotalBytes;
  if (!finite(total) || total <= 0) return undefined;

  // **An absent `totalBytes` means "not known yet", NOT "nothing left to send".** rclone reports no
  // total while it is still comparing, so treating it as zero makes `total - 0 + 0` come out as the
  // whole folder — a confident "100 % cloned" on a run that has not yet discovered it has 130 GB to
  // move. Caught on live data, not in review. Withheld until rclone knows — EXCEPT on a settled
  // run, where zero-remaining is genuinely the answer and withholding would hide a finished clone.
  const settled = live.phase === 'done' || live.phase === 'idle';
  if (!finite(live.totalBytes) && !settled) return undefined;

  const remaining = finite(live.totalBytes) ? live.totalBytes : 0;
  const sent = finite(live.transferredBytes) ? live.transferredBytes : 0;
  // Clamped at both ends: the two figures are sampled independently, so a folder that grows mid-run
  // would otherwise print above 100 %.
  const stored = Math.max(0, Math.min(total, total - remaining + sent));
  return {
    storedBytes: stored,
    totalBytes: total,
    percent: Math.max(0, Math.min(100, Math.round((stored / total) * 100))),
    approximate: live.sourceTotalComplete === false,
  };
}
