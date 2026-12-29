/**
 * The machine-backup executor's decisions, as pure functions — plus the two bits of environment
 * probing a run cannot make up (is this process elevated, is that mount actually mounted).
 *
 * `daemon.ts` owns the moving parts (the restic child, the poll timer, the settings writes); this
 * file owns the answers, so they can be tested without a daemon, a bridge or a repository. The one
 * that matters most is the quota brake.
 *
 * ## The brake reads the ACCOUNT's figure, and refuses to run without it
 *
 * restic uploads through its own rclone child and never touches `UploadLedger`, so a local byte
 * count cannot see it — and `--json` only reports `data_added_packed` in the FINAL summary, far too
 * late to stop anything. The server's own daily-quota figure has neither problem: it counts
 * whatever moved the bytes, on any device, so one number arbitrates between a machine backup and
 * the vault syncs running beside it. Verified live 2026-08-16 with `ops/seed-machine-backup.mjs`,
 * whose logic this is lifted from.
 *
 * When that figure is unavailable the run is **refused**, not run unbraked: without it there is no
 * brake at all, and an unbraked run walks into `DailyUploadQuotaExceeded` — a non-retryable 403
 * that takes the vault syncs down with it for the rest of the window.
 *
 * ## Why not `UploadQuotaStatus.remainingBytes`
 *
 * That field is the *planner's* number: the 80 % ceiling a scheduled sync sizes itself against.
 * Laurenz set this feature's budget at 68 GB of the 70 GB cap with a hard floor of 2 GB left —
 * ~97 %, deliberately above the planning ceiling (`features/Machine-Restore-Points.md` §0). So the
 * brake works from `capBytes`/`usedBytes` directly and applies the machine's own two numbers.
 * `reservedBytes` is subtracted as well: those bytes are already committed to a sync in flight.
 *
 * ## Stopping is free, so the brake is cheap to be wrong about
 *
 * An interrupted `restic backup` commits no snapshot but keeps every pack it uploaded and indexes
 * it; the next run re-walks the tree and sends only what is new. That is what makes "stop at the
 * budget, resume tomorrow" safe — and it is why nothing here treats a braked run as a failure.
 */

import { spawn, spawnSync } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MIN_RESERVE_BYTES,
  network as coreNetwork,
  process as coreProcess,
  restic as coreRestic,
  shadowCopy,
} from '@lowscramble/core';
import type {
  DeviceSettings,
  MachineBackup,
  MachineBackupStopReason,
  MachineWindowSpend,
} from '@lowscramble/core';
import type { MachineBackupHold, MachineSeedProgress, RestorePointInfo, UploadQuotaStatus } from '@lowscramble/ipc';

/**
 * File holding the restic repository passphrase, inside the config root.
 *
 * A path handed to restic as `RESTIC_PASSWORD_FILE`, never a value: `RESTIC_PASSWORD` would put the
 * passphrase in the daemon's environment, where every child inherits it and `/proc/<pid>/environ`
 * publishes it to anything running as the user. **Nothing in this codebase ever reads this file.**
 */
export const RESTIC_PASSWORD_FILE = 'restic-password.env';

/** Overrides the restic binary without touching settings — the same shape as the rclone override. */
export const RESTIC_PATH_ENV = 'SCRAMBLESYNC_RESTIC_PATH';

/** How often a running backup re-reads the account's allowance figure. Proven at this cadence. */
export const QUOTA_POLL_MS = 60_000;

/**
 * How many polls in a row may fail to produce a fresh account figure before the run is stopped.
 *
 * The same shape as `BridgeSupervisor`'s `maxConsecutiveSaturatedProbes`, and for the same reason:
 * an excuse that is right in the common case ("one failed `scramble-cli info` is a hiccup") becomes
 * the worst possible rule once it is unbounded, because the condition it excuses is exactly the
 * condition under which nothing else can stop the run. There, an unbounded saturation allowance made
 * a wedged bridge the one bridge never restarted; here, an unbounded unreadable allowance makes a
 * blind run the one run never braked — it uploads until Scramble answers `DailyUploadQuotaExceeded`,
 * a non-retryable 403 that takes every vault sync on the account down with it for the rest of the
 * window.
 *
 * **Ten at most, three when it is tight — it used to be a flat three, and that was wrong.** The flat
 * three rested on "stopping is free" (module docs). It is not, for the one machine that needs the
 * brake most: a seed has no parent snapshot, so every restart re-READS everything already stored
 * before it reaches a single new byte. Observed 2026-11-06…13 on the NAS root (116 GB over sshfs,
 * ~3 h to get back to where it was): `scramble-cli info` went quiet for three minutes somewhere in
 * every walk, the run was stopped with 60+ GB of allowance left, restarted five minutes later and
 * re-read the same tree — eleven times in a row, a week without one restore point.
 *
 * So the allowance for blindness is now sized by what blindness can actually cost
 * ({@link unreadableTickLimit}): a run may stay blind only for as long as uploading at the bridge's
 * peak could not carry the account below the hard floor, capped at this many ticks. With tens of GB
 * of headroom that is ten minutes; close to the floor it shrinks back to the old three, which is
 * where three was the right answer all along.
 */
export const MAX_UNREADABLE_QUOTA_TICKS = 10;

/** The blind allowance never shrinks below this — one failed `info` must never stop a run. */
export const MIN_UNREADABLE_QUOTA_TICKS = 3;

/**
 * What one blind poll interval can cost: the bridge's measured peak of ~8.6 MiB/s for
 * {@link QUOTA_POLL_MS} is ~0.54 GB, rounded up.
 */
export const BLIND_TICK_BYTES = 600_000_000;

/**
 * How many polls in a row a run may go without a fresh account figure, given what the account had
 * left the last time anyone could see it.
 *
 * `floor((lastRemaining - hardFloor) / BLIND_TICK_BYTES)`, clamped to
 * [{@link MIN_UNREADABLE_QUOTA_TICKS}, {@link MAX_UNREADABLE_QUOTA_TICKS}]. The hard floor is the
 * smallest reserve that exists (`MIN_RESERVE_BYTES`), not the machine's own stop line: overshooting
 * a daytime reserve by a few GB while blind eats into room kept for manual uploads, which is a pity;
 * running into `DailyUploadQuotaExceeded` takes every sync on the account down for the rest of the
 * window, which is the thing a brake is for.
 */
export function unreadableTickLimit(lastRemainingBytes: number | undefined, hardFloorBytes: number): number {
  if (lastRemainingBytes === undefined || !Number.isFinite(lastRemainingBytes)) {
    return MIN_UNREADABLE_QUOTA_TICKS;
  }
  const affordable = Math.floor((lastRemainingBytes - hardFloorBytes) / BLIND_TICK_BYTES);
  return Math.min(MAX_UNREADABLE_QUOTA_TICKS, Math.max(MIN_UNREADABLE_QUOTA_TICKS, affordable));
}

/** How often the daemon asks whether any machine is due. Purely local; costs nothing. */
export const MACHINE_TICK_MS = 60_000;

/** One restore point per day, once the machine has one at all. */
export const DAILY_INTERVAL_MS = 24 * 60 * 60 * 1_000;

/**
 * How soon a run that ended without committing anything is retried.
 *
 * Short on purpose: until the first run completes there is no restore point at all, so the seed is
 * the one thing worth being impatient about. A quota brake and a user's Stop both set their own,
 * longer pause, and those win — this only covers the cases where nothing says otherwise.
 */
export const RESUME_AFTER_STOP_MS = 5 * 60 * 1_000;

/**
 * How long a user's Stop is respected before the schedule may start another run.
 *
 * Stop is not the pause switch (`enabled` is), so the nightly schedule does continue — but starting
 * again two minutes after someone pressed Stop reads as ignoring them.
 */
export const USER_STOP_COOLDOWN_MS = 60 * 60 * 1_000;

/**
 * Back-off after a failed run, by consecutive failure count, capped at the last entry.
 *
 * Deliberately no "park" step, unlike `Scheduler`'s eight-strikes rule for folder pairs: a folder
 * that stops syncing is visible in the folder, while a machine that stops backing itself up is
 * visible nowhere until the day it is needed. It keeps trying, forever, six-hourly.
 */
export const MACHINE_BACKOFF_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000];

/** Shortest wait before the next automatic run after one that lost its shadow copy. */
export const LOST_SHADOW_COPY_WAIT_MS = 6 * 60 * 60_000;

/** Longest a `restic snapshots`/`forget`/`init` may take before it is stopped. */
export const RESTIC_COMMAND_TIMEOUT_MS = 10 * 60_000;

/**
 * Longest ONE `restic ls` directory listing may take — deliberately far under
 * {@link RESTIC_COMMAND_TIMEOUT_MS}.
 *
 * A browse is an interactive click, and it occupies one of the control handler's **global**
 * in-flight slots for its whole duration. At the 10-minute default, sixteen slow listings would
 * make every other op on the daemon — `status` included, for every connected client — answer
 * `busy` for ten minutes. A listing that cannot answer inside a minute is one to give up on and
 * retry, not one to hold the daemon open for.
 */
export const BROWSE_TIMEOUT_MS = 60_000;

/**
 * Longest a shutdown waits for restic to finish its interrupt.
 *
 * Deliberately **under** the process wrapper's 20 s shutdown timeout (`index.ts`): that timeout
 * ends in `process.exit()`, and exiting while restic is still alive orphans a child that is
 * uploading at full speed with nobody left to brake it.
 */
export const MACHINE_STOP_WAIT_MS = 12_000;

/** Output kept from a captured restic command. Enough for a diagnosis, bounded against a flood. */
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

const IS_WINDOWS = process.platform === 'win32';

// ── where the pieces are ──────────────────────────────────────────────────────────────────────

/** Absolute path of the repository passphrase file for this config root. */
export function resticPasswordFile(configRoot: string): string {
  return join(configRoot, RESTIC_PASSWORD_FILE);
}

/**
 * Which restic to run: the env override, then the device setting, then whatever `PATH` resolves.
 *
 * Same precedence as the rclone binary, and for the same reason a setting exists at all: restic is
 * installed by a package manager whose shim directory a service manager's PATH often does not
 * include.
 */
export function resolveResticBinary(
  device: Pick<DeviceSettings, 'resticPath'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[RESTIC_PATH_ENV]?.trim();
  if (override !== undefined && override.length > 0) return override;
  const configured = device.resticPath?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  return 'restic';
}

/**
 * Why this machine cannot start a run yet, in one sentence a user can act on — or `undefined`.
 *
 * The passphrase file is checked by `stat`, never read: a missing one otherwise surfaces as restic
 * exit 12, whose message is "wrong passphrase" and sends the user looking for the wrong thing.
 */
export async function passwordFileProblem(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return `The restic passphrase file ${path} is not a file.`;
    return undefined;
  } catch {
    return (
      `No restic repository passphrase at ${path}. Machine backups are encrypted by restic itself, ` +
      `and that file is the only key — put the passphrase there (and keep a copy somewhere else) ` +
      `before the first run.`
    );
  }
}

/**
 * Whether a mount path looks like a real mount rather than an empty mount point.
 *
 * An unmounted mount point is an ordinary empty directory, and backing one up would commit a
 * snapshot saying the machine holds no files — which retention would then keep, while ageing out
 * the last good one. Non-empty is a weak proof, but it is the only one that does not need to know
 * the filesystem layout of the machine underneath.
 */
export async function mountLooksMounted(path: string): Promise<boolean> {
  try {
    const entries = await readdir(path);
    return entries.length > 0;
  } catch {
    return false;
  }
}

/**
 * Undo the octal escapes `/etc/fstab` and `/proc/self/mountinfo` use for blanks and backslashes
 * (`\040` is a space). Anything else is left as written.
 */
function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

/** A path without a trailing slash, so `/mnt/ssd/` and `/mnt/ssd` compare equal. `/` stays `/`. */
function normalizeMountPath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

/** Whether `path` is `root` or lies inside it. */
function pathWithin(path: string, root: string): boolean {
  if (root === '/') return path.startsWith('/');
  return path === root || path.startsWith(`${root}/`);
}

/**
 * The mount points `/etc/fstab` declares, minus swap, `noauto` and bind entries.
 *
 * `noauto` mounts are meant to be absent most of the time, so their absence proves nothing (and an
 * `x-systemd.automount` path shows as `autofs` in mountinfo even when its disk is gone, so this
 * guard cannot see that case at all). A bind mount repeats data that is backed up at its real path,
 * so a missing one loses nothing. A line whose type is not a filesystem name is a typo, not a
 * declaration: found live, `[esp] 40aureum` where `[esp]\040aureum` was meant.
 */
export function parseFstabMountPoints(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length < 3) continue;
    const where = fields[1]!;
    const type = fields[2]!;
    const options = fields[3] ?? '';
    if (type === 'swap' || !where.startsWith('/')) continue;
    if (!/^[a-z][a-z0-9_.+-]*$/.test(type)) continue;
    const opts = options.split(',');
    if (opts.includes('noauto') || opts.includes('bind') || opts.includes('rbind')) continue;
    out.push(normalizeMountPath(unescapeMountPath(where)));
  }
  return out;
}

/**
 * The `Where=` of a systemd `.mount` unit file, or `undefined` when it declares no mount that is
 * expected to be there: no `Where=`, no `WantedBy=`/`RequiredBy=` (a unit nothing pulls in is only
 * ever started by hand or as a dependency), or a snap's squashfs, which snapd swaps in and out on
 * every refresh.
 */
export function parseMountUnitWhere(text: string): string | undefined {
  let where: string | undefined;
  let installed = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^(Where|WantedBy|RequiredBy)\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    const value = m[2]!.trim();
    if (m[1] === 'Where') where = value;
    else if (value !== '') installed = true;
  }
  if (where === undefined || !where.startsWith('/') || !installed) return undefined;
  if (where === '/snap' || where.startsWith('/snap/') || where.startsWith('/var/lib/snapd/')) return undefined;
  return normalizeMountPath(where);
}

/** Every mount point currently mounted, from `/proc/self/mountinfo` (field 5). */
export function parseMountInfo(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split('\n')) {
    const fields = line.split(' ');
    if (fields.length < 5) continue;
    out.add(normalizeMountPath(unescapeMountPath(fields[4]!)));
  }
  return out;
}

/**
 * The declared mount points a backup of `sourcePaths` would walk into but that are not mounted now.
 *
 * Found live 2026-11-22: lowprime backs up `/`, and its bulk data lives on USB disks mounted at
 * `/mnt/ssd`/`/mnt/ssd2`. An unplugged disk leaves an empty directory, restic walks it, records
 * every file under it as gone, and the run still ends in a "successful" restore point, which
 * retention then keeps while the last good one ages out. The machine already says which
 * filesystems belong where (fstab, systemd mount units); a declared one that is missing is exactly
 * that unplugged disk. Excluded paths are skipped, which is also the way out for a disk that is
 * gone for good. Patterns with `*` or `?` are not interpreted, so they never silence the guard;
 * every other exclude is compared as a literal path (`[` included: real paths here contain it).
 * A mount ABOVE a source path (source `/mnt/ssd/data`, mount `/mnt/ssd`) is not checked: restic
 * fails on a missing source by itself.
 */
export function missingDeclaredMounts(input: {
  declared: Iterable<string>;
  mounted: ReadonlySet<string>;
  sourcePaths: readonly string[];
  excludes: readonly string[];
}): string[] {
  const sources = input.sourcePaths.map(normalizeMountPath);
  const excludes = input.excludes
    .filter((e) => e.startsWith('/') && !/[*?]/.test(e))
    .map(normalizeMountPath);
  const missing = new Set<string>();
  for (const raw of input.declared) {
    const where = normalizeMountPath(raw);
    if (where === '/') continue;
    if (!sources.some((s) => pathWithin(where, s))) continue;
    if (excludes.some((e) => pathWithin(where, e))) continue;
    if (!input.mounted.has(where)) missing.add(where);
  }
  return [...missing].sort();
}

/** Where {@link declaredMountsMissing} reads. Injectable so tests need no real `/etc`. */
export interface MountTableSource {
  readFile(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
}

const NODE_MOUNT_TABLE: MountTableSource = {
  readFile: (path) => readFile(path, 'utf8'),
  readdir: (path) => readdir(path),
};

/**
 * {@link missingDeclaredMounts} against this machine's real tables. Linux only; elsewhere, and
 * whenever `/proc/self/mountinfo` cannot be read, it answers "nothing missing": the guard refuses
 * only on positive evidence, never because it could not look.
 */
export async function declaredMountsMissing(
  input: { sourcePaths: readonly string[]; excludes: readonly string[] },
  source: MountTableSource = NODE_MOUNT_TABLE,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  if (platform !== 'linux') return [];
  let mounted: Set<string>;
  try {
    mounted = parseMountInfo(await source.readFile('/proc/self/mountinfo'));
  } catch {
    return [];
  }
  const declared: string[] = [];
  try {
    declared.push(...parseFstabMountPoints(await source.readFile('/etc/fstab')));
  } catch {
    // No fstab is a valid machine.
  }
  const unitDir = '/etc/systemd/system';
  let units: string[] = [];
  try {
    units = (await source.readdir(unitDir)).filter((n) => n.endsWith('.mount'));
  } catch {
    // No systemd is a valid machine too.
  }
  for (const unit of units) {
    try {
      const where = parseMountUnitWhere(await source.readFile(join(unitDir, unit)));
      if (where !== undefined) declared.push(where);
    } catch {
      // A dangling symlink to a removed unit declares nothing.
    }
  }
  return missingDeclaredMounts({
    declared,
    mounted,
    sourcePaths: input.sourcePaths,
    excludes: input.excludes,
  });
}

/** The sentence a card shows when declared mounts are missing; `resuming` picks the second half. */
export function missingMountsMessage(
  displayName: string,
  missing: readonly string[],
  resuming: boolean,
): string {
  const one = missing.length === 1;
  const rest = resuming
    ? 'The backup stays paused where it is and continues once it is back.'
    : 'Backing up now would record everything on it as deleted.';
  return (
    `${missing.join(', ')} ${one ? 'is' : 'are'} not mounted, although this machine declares ` +
    `${one ? 'it' : 'them'} (fstab or a systemd mount unit), so ${displayName} is not backed up. ` +
    `${rest} If a disk is gone for good, add its path to this machine backup's excludes.`
  );
}

let elevationCache: Promise<boolean> | undefined;

/**
 * Whether this process holds administrator rights, i.e. whether `--use-fs-snapshot` can be used.
 *
 * It has to be answered **before** spawning: verified live, `--use-fs-snapshot` without elevation
 * is fatal rather than a warning (`exit_error code 1, "VSS error: … E_ACCESSDENIED"`, no snapshot,
 * no fallback). `fltmc` is the cheap idiom — it ships with every Windows since Vista and refuses
 * with access-denied for anyone but an administrator. Cached: elevation cannot change under a
 * running process.
 */
export function windowsRunsElevated(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!IS_WINDOWS) return Promise.resolve(false);
  elevationCache ??= new Promise<boolean>((resolve) => {
    const root = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? 'C:\\Windows';
    let child;
    try {
      child = spawn(join(root, 'system32', 'fltmc.exe'), [], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 5_000);
    timer.unref?.();
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
  return elevationCache;
}

/** Test seam: forget the cached elevation answer. */
export function resetElevationCache(): void {
  elevationCache = undefined;
}

/**
 * Best-effort **synchronous** kill of a restic child and everything under it.
 *
 * For the process wrapper's `process.on('exit')` backstop only, where an async stop cannot run. An
 * orphaned restic is worse than an orphaned rclone: it keeps uploading at full speed with nothing
 * left to brake it, against an account-wide daily allowance. On Windows the tree matters — restic
 * spawns rclone as its own child — while on POSIX that child exits by itself when its stdin closes.
 */
export function killResticTreeSync(pid: number | null): void {
  if (pid === null || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    if (IS_WINDOWS) {
      spawnSync('taskkill', coreProcess.windowsTaskkillArgs(pid), { windowsHide: true });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    /* already gone / not permitted — best effort */
  }
}

// ── the quota brake ───────────────────────────────────────────────────────────────────────────

/** What one run is allowed to spend, in the account's own terms. */
export interface QuotaBrake {
  /** Account-wide allowance left when the run started. */
  startedWithBytes: number;
  /** Stop the moment the account reports at most this much left. Never below the machine's reserve. */
  stopAtBytes: number;
  /** `startedWithBytes - stopAtBytes` — this run's budget. */
  spendableBytes: number;
  /**
   * Which rule produced {@link stopAtBytes}. Absent reads as `normal`.
   *
   * `burst` means the line is the burst floor rather than the daytime reserve or the machine's
   * budget — see {@link brakeLineFor}.
   */
  mode?: BrakeMode;
}

export type BrakeMode = 'normal' | 'burst';

/** The four numbers the brake reads off a machine. */
export type BrakePolicy = Pick<
  MachineBackup,
  'dailyBudgetBytes' | 'reserveBytes' | 'burstWindowMinutes' | 'burstReserveBytes'
>;

/**
 * Where a run stands inside the quota window it is currently spending from.
 *
 * Kept per run and re-based when the window rolls, because a run started shortly before the reset
 * simply carries on into the next day — and from that moment its budget is the new day's, measured
 * from what the account had when the new window opened for it.
 */
export interface BrakeWindow {
  /** When this window resets, by the server's own figure. */
  resetAt: number;
  /** Account-wide allowance left when this run began spending from this window. */
  startRemainingBytes: number;
  /** Charged to this machine in this window before that moment. */
  spentBeforeBytes: number;
}

// ── the burst window ──────────────────────────────────────────────────────────────────────────
//
// Laurenz's rule, 2026-11-13: "use the daily allowance fully, always keep 10 GB overhead for manual
// uploads, and shortly before the reset the rest may be pushed out to the limit."
//
// The daytime reserve (`reserveBytes`) is room kept for a person. In the last stretch before the
// reset nobody needs it any more — whatever is still unspent then simply expires — so inside the
// machine's burst window the stop line drops from "reserve, and no more than this machine's budget"
// to a small floor whose only job is to keep the account clear of the 403.

/** The floor that holds inside the burst window: the machine's own, never above its daytime reserve. */
export function burstFloorBytes(machine: Pick<MachineBackup, 'reserveBytes' | 'burstReserveBytes'>): number {
  return Math.min(machine.burstReserveBytes ?? MIN_RESERVE_BYTES, machine.reserveBytes);
}

/** When this machine's burst window opens ahead of `resetAt` — `undefined` when it has none. */
export function burstOpensAt(
  machine: Pick<MachineBackup, 'burstWindowMinutes'>,
  resetAt: number,
): number | undefined {
  const minutes = machine.burstWindowMinutes ?? 0;
  if (!Number.isFinite(minutes) || minutes <= 0) return undefined;
  return resetAt - minutes * 60_000;
}

/**
 * Whether `now` is inside the machine's burst window.
 *
 * No upper bound on purpose. `resetAt` always comes from a reading at most a poll old, and in the
 * last minute of a window the server says `Reset in: 00:00`, which resolves to *now or just before*.
 * Treating that as "window over" would re-apply the daytime reserve for exactly one tick and stop a
 * run seconds before the allowance refills — costing a seed its whole walk for nothing. Once the
 * window has really rolled the server reports a reset ~24 h away and this is false again by itself.
 */
export function inBurstWindow(
  machine: Pick<MachineBackup, 'burstWindowMinutes'>,
  at: { resetAt: number; now: number },
): boolean {
  const opensAt = burstOpensAt(machine, at.resetAt);
  return opensAt !== undefined && at.now >= opensAt;
}

/**
 * Where the stop line is right now.
 *
 * - **normal**: the daytime reserve, or — when the machine's own budget for this window runs out
 *   first — the point at which that budget is spent.
 * - **burst**: the burst floor, and the budget does not apply. The budgets split the day between
 *   machines; what is left over shortly before the reset is nobody's share any more.
 */
export function brakeLineFor(input: {
  machine: BrakePolicy;
  window: BrakeWindow;
  now: number;
  /**
   * False when `window.resetAt` is not the server's own figure but the local ledger's guess (the
   * `Reset in:` line was missing or unparseable). The burst rule is a statement about the clock —
   * "the reset is this close" — so on a guessed reset time there is no burst, only the daytime line.
   * Absent = true.
   */
  resetKnown?: boolean;
}): { stopAtBytes: number; mode: BrakeMode } {
  const { machine, window } = input;
  if (input.resetKnown !== false && inBurstWindow(machine, { resetAt: window.resetAt, now: input.now })) {
    return { stopAtBytes: burstFloorBytes(machine), mode: 'burst' };
  }
  const budgetLeft = Math.max(0, machine.dailyBudgetBytes - Math.max(0, window.spentBeforeBytes));
  return {
    stopAtBytes: Math.max(machine.reserveBytes, window.startRemainingBytes - budgetLeft),
    mode: 'normal',
  };
}

/**
 * When a machine that is waiting for allowance may try again: when its burst window opens, if that
 * is still ahead, else at the reset.
 *
 * The same answer for a refusal at the start gate and for a run braked in flight, so the card, the
 * scheduler and a restarted daemon all agree on the time.
 */
export function quotaResumeAt(
  machine: Pick<MachineBackup, 'burstWindowMinutes'>,
  at: { resetAt: number; now: number },
): number {
  const opensAt = burstOpensAt(machine, at.resetAt);
  return opensAt !== undefined && opensAt > at.now ? opensAt : at.resetAt;
}

export type BrakeDecision =
  | { kind: 'go'; brake: QuotaBrake }
  /** Not a failure: the hold says so, and it resolves without anyone acting. */
  | { kind: 'refuse'; hold: MachineBackupHold };

/**
 * The account's own remaining daily allowance, in bytes.
 *
 * NOT `quota.remainingBytes` — see the module docs. `reservedBytes` comes off as well because a
 * sync job in flight has already committed those bytes; counting them as free is the same
 * double-spend `UploadLedger`'s reservations exist to prevent, one layer up.
 */
export function accountRemainingBytes(quota: UploadQuotaStatus): number {
  return Math.max(0, quota.capBytes - quota.usedBytes - quota.reservedBytes);
}

/**
 * What a machine has already been charged inside one quota window.
 *
 * `dailyBudgetBytes` is documented — and was decided — as a budget per *window*, but nothing carried
 * a machine's spending from one run to the next, so it was enforced per *run*: a night braked at the
 * budget and resumed minutes later (a daemon restart drops the in-memory pause, and a manual "Back
 * up now" never had one) started again with the whole budget free and spent it twice over. This is
 * the missing memory.
 *
 * The same shape as it is on disk ({@link MachineWindowSpend}) rather than a runtime-only twin: the
 * counter has to outlive the process, because the restart is the very event that used to reset it.
 */
export type WindowSpend = MachineWindowSpend;

/**
 * How far two observed reset times may differ and still be the same window.
 *
 * `nextResetAt` is derived from the server's `Reset in HH:MM` against our own clock, so two reads
 * inside one window differ by up to a minute of rounding and drift, while a window that has actually
 * rolled jumps ~24 h. An hour separates those two cases with room to spare and cannot merge
 * neighbouring windows.
 */
const WINDOW_MATCH_TOLERANCE_MS = 60 * 60_000;

function sameQuotaWindow(stored: number, observed: number, now: number): boolean {
  // Past its own reset the stored window is over, whatever the server currently says.
  if (now >= stored) return false;
  return Math.abs(observed - stored) <= WINDOW_MATCH_TOLERANCE_MS;
}

/** What the machine has spent in the window that ends at `resetAt` — 0 once that window has rolled. */
export function windowSpentBytes(
  spend: WindowSpend | undefined,
  at: { resetAt: number; now: number },
): number {
  if (spend === undefined) return 0;
  return sameQuotaWindow(spend.resetAt, at.resetAt, at.now) ? spend.bytes : 0;
}

/**
 * Add a finished run's spending to the machine's window counter, starting a new one if the window
 * has rolled since.
 *
 * A negative charge is floored at zero rather than credited back: the only way one arises is the
 * allowance resetting mid-run, and the bytes that produced it belong to the window that just ended.
 */
export function chargeWindowSpend(
  spend: WindowSpend | undefined,
  charge: { bytes: number; resetAt: number; now: number },
): WindowSpend {
  const carried = windowSpentBytes(spend, charge);
  return { resetAt: charge.resetAt, bytes: carried + Math.max(0, charge.bytes) };
}

/**
 * What this run may spend, or why it may not start at all.
 *
 * Note the two constraints are in different units and that is fine: Scramble reports **decimal** GB
 * (`Remaining: 70 GB` = 70e9 bytes, verified), while `dailyBudgetBytes` defaults to 68 GiB (73e9).
 * At today's cap the machine budget is therefore never the binding constraint — the 2 GiB reserve
 * is, which leaves 67.85e9 bytes, i.e. exactly the "68 GB/day" Laurenz asked for. The budget starts
 * binding the moment a machine is given a smaller one, which is what it is there for. Do not
 * "align" one side without the other: they meet at the number he chose.
 *
 * `spentThisWindowBytes` is what makes the budget mean what its own documentation says — per quota
 * window, across every run in it, not per run.
 *
 * Inside the machine's burst window ({@link brakeLineFor}) neither the budget nor the daytime
 * reserve applies, only the burst floor. Outside it, a refusal's `until` is the moment that window
 * opens when the machine has one — that is what starts a waiting machine again shortly before the
 * reset instead of only after it.
 */
export function decideQuotaBrake(input: {
  quota: UploadQuotaStatus;
  machine: BrakePolicy;
  /** Charged to this machine already inside the current window. Absent = nothing yet. */
  spentThisWindowBytes?: number;
  /** Epoch ms. Only the burst window reads it. */
  now?: number;
  /** False when `quota.nextResetAt` is a local guess, not the server's figure — see {@link brakeLineFor}. */
  resetKnown?: boolean;
}): BrakeDecision {
  const { quota, machine } = input;
  const now = input.now ?? Date.now();
  const resetKnown = input.resetKnown !== false;
  if (quota.source !== 'account') {
    return {
      kind: 'refuse',
      hold: {
        kind: 'quota-unreadable',
        message:
          "Scramble's own daily upload figure could not be read, so there is nothing to stop this " +
          'backup before the account runs out. It will start by itself once the figure is back.',
      },
    };
  }
  const remaining = accountRemainingBytes(quota);
  const spentBefore = Math.max(0, input.spentThisWindowBytes ?? 0);
  const line = brakeLineFor({
    machine,
    window: { resetAt: quota.nextResetAt, startRemainingBytes: remaining, spentBeforeBytes: spentBefore },
    now,
    resetKnown,
  });
  const spendable = remaining - line.stopAtBytes;
  if (spendable <= 0) {
    return {
      kind: 'refuse',
      // Which of the two ran out decides the wording, and they are genuinely different situations:
      // the reserve is the account's, the budget is this machine's. Inside the burst window the
      // budget does not exist, so only the floor can refuse.
      hold: {
        kind: 'waiting-for-quota',
        // On a guessed reset time the burst window's opening is a guess too: wait for the reset.
        until: resetKnown ? quotaResumeAt(machine, { resetAt: quota.nextResetAt, now }) : quota.nextResetAt,
        cause:
          line.mode === 'normal' && machine.dailyBudgetBytes - spentBefore <= 0
            ? 'budget-spent'
            : 'reserve-reached',
      },
    };
  }
  // The line is never below the floor that applies: `brakeLineFor` takes the larger of the reserve
  // and the budget line, or the burst floor on its own.
  return {
    kind: 'go',
    brake: {
      startedWithBytes: remaining,
      stopAtBytes: line.stopAtBytes,
      spendableBytes: spendable,
      mode: line.mode,
    },
  };
}

/**
 * Whether the run in flight has spent what it was allowed.
 *
 * A tick where the figure is unavailable is deliberately **not** a stop: the start gate already
 * proved it readable, one failed `scramble-cli info` is a hiccup, and throwing away a run in
 * progress costs the user the rest of their day's allowance for nothing. That excuse is bounded by
 * {@link decideBrakeTick}, which is what a poll should actually call — this answers only the
 * narrower question "is the stop line reached", for a figure already known to be readable.
 */
export function shouldStopForQuota(quota: UploadQuotaStatus, brake: QuotaBrake): boolean {
  if (quota.source !== 'account') return false;
  return accountRemainingBytes(quota) <= brake.stopAtBytes;
}

/** What one poll of the brake decides. */
export type BrakeTickVerdict =
  /**
   * Keep going. Every field is this tick's memory — write them straight back onto the run.
   *
   * `brake`, `window` and `rolled` are present only on a fresh tick that was given a `policy`: the
   * stop line as it stands now, the window it was measured in, and whether that window is a new one.
   */
  | {
      kind: 'continue';
      unreadableTicks: number;
      observedAt?: number;
      brake?: QuotaBrake;
      window?: BrakeWindow;
      rolled?: boolean;
    }
  /**
   * The expected end of a night: the run has spent what it was allowed.
   *
   * `window`/`rolled` as on `continue` — a tick can both find the allowance reset and find the new
   * window's line already reached, and the settle path must charge and pause by the window the run
   * stopped in, not the one it started in.
   */
  | { kind: 'stop'; cause: 'budget-line'; mode: BrakeMode; window?: BrakeWindow; rolled?: boolean }
  /** Nothing can brake this run any more, so it may not keep uploading. */
  | { kind: 'stop'; cause: 'quota-unreadable'; unreadableTicks: number };

/**
 * Carry a run's window forward to this tick's reading: unchanged inside the same window, re-based
 * when the allowance has reset under the run.
 *
 * A re-based window starts from what the account has *now* with nothing charged yet — the run keeps
 * going as the new day's run, on the new day's budget.
 *
 * Decided by the reset time alone, not by the clock ({@link sameQuotaWindow} also asks whether `now`
 * is past the stored reset, which is right for a counter read back from disk). Here `at.resetAt` is
 * a reading taken this very tick, and in a window's last minute the server says `Reset in: 00:00`:
 * the reset time is then *now*, the allowance has not refilled, and calling that a new window would
 * re-base the run onto the few GB that are left as if they were a fresh day.
 */
export function advanceBrakeWindow(
  window: BrakeWindow,
  at: { resetAt: number; remainingBytes: number },
): { window: BrakeWindow; rolled: boolean } {
  // Forward only: a reset time that jumps BACK is a worse reading, not a new day.
  if (at.resetAt - window.resetAt <= WINDOW_MATCH_TOLERANCE_MS) return { window, rolled: false };
  return {
    window: { resetAt: at.resetAt, startRemainingBytes: at.remainingBytes, spentBeforeBytes: 0 },
    rolled: true,
  };
}

/**
 * One poll of the brake: stop at the budget, and stop being blind.
 *
 * A tick counts as readable only when the account figure was **read again since the last tick** —
 * `observedAt` moving — not merely when `source` still says `account`. The two differ exactly in the
 * case that matters: `scramble-cli info` failing while the daemon keeps serving the last numbers it
 * got. Comparing against the previous tick's stamp needs no staleness constant here and cannot be
 * fooled by a cache that answers instantly with an hour-old figure.
 *
 * After `maxUnreadableTicks` such ticks the run is stopped — the caller sizes that with
 * {@link unreadableTickLimit}; left out it is {@link MAX_UNREADABLE_QUOTA_TICKS}. A stop is not a
 * failure; uploading blind against a non-retryable 403 is neither.
 *
 * ## The stop line is recomputed on every fresh tick
 *
 * Given a `policy`, the line is not the one fixed at the start gate but {@link brakeLineFor} applied
 * to *this* reading. Two things move it under a run in flight, and both used to be invisible to a
 * brake that had no clock: the machine's burst window opening (the line drops to the burst floor),
 * and the allowance resetting (the run continues on the new window's budget). Without a `policy`
 * the brake behaves exactly as before and stops at `brake.stopAtBytes`.
 */
export function decideBrakeTick(input: {
  quota: UploadQuotaStatus;
  brake: QuotaBrake;
  /** Consecutive ticks before this one that produced no new reading. */
  unreadableTicks: number;
  /** When the figure behind `quota` was read from Scramble, if it is the account's own. */
  observedAt?: number;
  /** The `observedAt` the previous tick accepted. */
  lastObservedAt?: number;
  maxUnreadableTicks?: number;
  /**
   * What to recompute the stop line from. Absent = `brake.stopAtBytes` stands for the whole run.
   *
   * `resetKnown: false` says this tick's `quota.nextResetAt` is the local ledger's guess rather than
   * the server's figure. Nothing that depends on the clock is believed then: the window is not
   * re-based (a guess that differs by hours would hand out a second budget mid-day) and the burst
   * window does not open. The daytime line still holds, because that needs no clock at all.
   */
  policy?: { machine: BrakePolicy; window: BrakeWindow; now: number; resetKnown?: boolean };
}): BrakeTickVerdict {
  const { quota, observedAt, lastObservedAt, policy } = input;
  const fresh =
    quota.source === 'account' &&
    observedAt !== undefined &&
    (lastObservedAt === undefined || observedAt > lastObservedAt);

  if (!fresh) {
    const ticks = input.unreadableTicks + 1;
    const max = Math.max(1, input.maxUnreadableTicks ?? MAX_UNREADABLE_QUOTA_TICKS);
    if (ticks >= max) return { kind: 'stop', cause: 'quota-unreadable', unreadableTicks: ticks };
    return { kind: 'continue', unreadableTicks: ticks };
  }

  if (policy === undefined) {
    if (shouldStopForQuota(quota, input.brake)) {
      return { kind: 'stop', cause: 'budget-line', mode: input.brake.mode ?? 'normal' };
    }
    return { kind: 'continue', unreadableTicks: 0, observedAt };
  }

  const remaining = accountRemainingBytes(quota);
  const resetKnown = policy.resetKnown !== false;
  const { window, rolled } = resetKnown
    ? advanceBrakeWindow(policy.window, { resetAt: quota.nextResetAt, remainingBytes: remaining })
    : { window: policy.window, rolled: false };
  const line = brakeLineFor({ machine: policy.machine, window, now: policy.now, resetKnown });
  if (remaining <= line.stopAtBytes) {
    return { kind: 'stop', cause: 'budget-line', mode: line.mode, window, rolled };
  }
  const brake: QuotaBrake = {
    startedWithBytes: window.startRemainingBytes,
    stopAtBytes: line.stopAtBytes,
    spendableBytes: Math.max(0, window.startRemainingBytes - line.stopAtBytes),
    mode: line.mode,
  };
  return { kind: 'continue', unreadableTicks: 0, observedAt, brake, window, rolled };
}

/**
 * What a settled run's own record says about itself.
 *
 * `ResticRunner` words a `quota-brake` stop once, for the ordinary case ("today's upload allowance
 * is spent"). A run the daemon stopped because it could no longer READ the allowance is also
 * `quota-brake` on the wire (the stop reason is a closed set shared with the GUI), but nothing is
 * known to have run out — so that sentence put a claim on the record that was false, and it is what
 * the dashboard and the central monitor's mail show (observed 2026-11-12: the NAS seed's last run
 * said "allowance is spent" at 6 GB used of 70). The hold carries the truthful text already; this
 * makes the run agree with it. Every other outcome keeps the runner's own message.
 */
export function runMessageFor(input: {
  message: string;
  stopped?: MachineBackupStopReason;
  brakeCause?: 'reserve-reached' | 'budget-spent' | 'quota-unreadable';
  meteredStop?: 'metered' | 'cap';
}): string {
  // The runner's own text for `paused` says "turning it back on continues from here" — true of the
  // pause switch, false here: the machine is switched on and waits for the connection by itself.
  if (input.stopped === 'paused' && input.meteredStop === 'metered') {
    return 'Stopped: the connection became metered. Everything already uploaded is kept; it continues on an unlimited connection.';
  }
  if (input.stopped === 'paused' && input.meteredStop === 'cap') {
    return 'Stopped: the upload limit you set for this metered connection is reached. Everything already uploaded is kept.';
  }
  if (input.stopped === 'quota-brake' && input.brakeCause === 'quota-unreadable') {
    return QUOTA_UNREADABLE_STOPPED_TEXT;
  }
  return input.message;
}

/** Hard limit for the event-log query. Generous: it runs once, right after hours of backup. */
const SHADOW_COPY_QUERY_TIMEOUT_MS = 60_000;

/**
 * Ask Windows whether the run that just ended lost the shadow copy it was reading from.
 *
 * Only exit 3 of a run that used one is in question; everything else (Linux, the NAS, a run without
 * VSS) answers `intact` without spawning anything. Never rejects: no answer is `unknown`.
 */
export async function checkShadowCopy(input: {
  outcome: Pick<coreRestic.ResticBackupOutcome, 'ok' | 'exitCode' | 'shadowCopyFailed'>;
  useFsSnapshot: boolean;
  sourcePaths: readonly string[];
  startedAt: number;
  finishedAt: number;
  systemRoot?: string;
  run: coreNetwork.CommandRunner;
  /** Aborted on shutdown: the answer is then `unknown` at once. */
  signal?: AbortSignal;
}): Promise<shadowCopy.ShadowCopyVerdict> {
  const { outcome, signal } = input;
  const unknown: shadowCopy.ShadowCopyVerdict = { state: 'unknown', eventIds: [] };
  if (!input.useFsSnapshot || !outcome.ok) return { state: 'intact', eventIds: [] };
  if (outcome.exitCode !== coreRestic.RESTIC_EXIT.sourceUnreadable) {
    return outcome.shadowCopyFailed === true ? unknown : { state: 'intact', eventIds: [] };
  }
  // The clock was set back during the run: no window to ask about.
  if (!(input.finishedAt > input.startedAt) || signal?.aborted === true) return unknown;
  try {
    const script = shadowCopy.shadowCopyScript(input.startedAt, input.finishedAt);
    const query = input.run(
      `${input.systemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', coreNetwork.encodePowerShell(script)],
      SHADOW_COPY_QUERY_TIMEOUT_MS,
    );
    const aborted = new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('shutting down')), { once: true });
    });
    const verdict = shadowCopy.classifyShadowCopyEvents(await Promise.race([query, aborted]), input);
    return verdict.state === 'intact' && outcome.shadowCopyFailed === true ? unknown : verdict;
  } catch {
    return unknown;
  }
}

/** What the listed restore points say about a machine. A damaged one is listed, but counts for nothing. */
export function restorePointReading(
  machine: Pick<MachineBackup, 'firstSnapshotAt' | 'damagedSnapshots'>,
  points: readonly RestorePointInfo[] | undefined,
): { recoverable: boolean; latest?: RestorePointInfo } {
  const latest = points?.find((p) => !shadowCopy.isDamagedSnapshot(p.id, machine.damagedSnapshots));
  return {
    recoverable: machine.firstSnapshotAt !== undefined || latest !== undefined,
    ...(latest !== undefined ? { latest } : {}),
  };
}

/**
 * Stop runs and wait, at most `waitMs`, until each is not only gone but recorded: a shutdown that
 * waited for restic alone would lose a run whose event query was still open.
 */
export async function stopAndSettle(
  runs: ReadonlyArray<{ run: Pick<coreRestic.ResticBackupRun, 'stop' | 'done'>; settled?: Promise<void> }>,
  reason: MachineBackupStopReason,
  waitMs: number,
): Promise<void> {
  for (const active of runs) active.run.stop(reason);
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  await Promise.race([Promise.allSettled(runs.map((active) => active.settled ?? active.run.done)), limit]);
  clearTimeout(timer);
}

/** How many of restic's last output lines a failed run puts in the daemon log. */
export const FAILED_RUN_LOG_LINES = 30;
const FAILED_RUN_LOG_LINE_CHARS = 400;

/**
 * restic's own last words for a run that FAILED — `undefined` for anything that is not one.
 *
 * `runMessageFor`'s `message` is the runner's one-line verdict, and `lastRun` is overwritten by the
 * next run, so the first error of a failure used to be gone the moment it was over: on 2026-11-27 a
 * long-suspended seed died with `Fatal: unable to save snapshot: context canceled` and nothing
 * recorded WHY restic was cancelled. The `--json` stream is mostly `status` frames (one per second
 * at `RESTIC_PROGRESS_FPS`), which would push the interesting lines out of a 30-line window, so they
 * are dropped here; what is left is errors, warnings and the exit line. Each line is capped, and the
 * daemon's logger redacts on the way out as for every other field.
 *
 * Deliberately not a failure for a stopped run (the quota brake, the pause switch, shutdown — all
 * routine) and not for a successful one.
 */
export function failedRunLogTail(outcome: {
  ok: boolean;
  stopped?: unknown;
  signal?: NodeJS.Signals | null;
  logTail: readonly string[];
}): { lines: string[]; signal?: string } | undefined {
  if (outcome.ok || outcome.stopped !== undefined) return undefined;
  const lines = outcome.logTail
    .filter((line) => line.trim() !== '' && !line.includes('"message_type":"status"'))
    .slice(-FAILED_RUN_LOG_LINES)
    .map((line) => (line.length > FAILED_RUN_LOG_LINE_CHARS ? `${line.slice(0, FAILED_RUN_LOG_LINE_CHARS)}…` : line));
  return {
    lines,
    ...(outcome.signal !== null && outcome.signal !== undefined ? { signal: outcome.signal } : {}),
  };
}

/**
 * The one sentence for "stopped because the allowance went unreadable" — the run record and the
 * machine's hold both say it, so they cannot drift apart.
 */
export const QUOTA_UNREADABLE_STOPPED_TEXT =
  "Scramble's own daily upload figure stopped answering, so this backup was stopped rather than " +
  'left uploading with nothing to brake it. Everything already uploaded is kept, and it continues ' +
  'by itself once the figure is back.';

/** Which of the two ways a run can hit its brake this was. */
export function stopCauseFor(
  quota: UploadQuotaStatus,
  machine: Pick<MachineBackup, 'reserveBytes'>,
): 'reserve-reached' | 'budget-spent' {
  return accountRemainingBytes(quota) <= machine.reserveBytes ? 'reserve-reached' : 'budget-spent';
}

// ── suspending a braked run instead of stopping it (ADR-0019, decided 2026-11-15) ──────────────

/** Why a run in flight was braked. */
export type BrakeCause = 'reserve-reached' | 'budget-spent' | 'quota-unreadable';

/**
 * How long a run may stay suspended before it is stopped for real.
 *
 * The longest ordinary wait is one whole window: braked minutes after the reset, woken at the next
 * one. Past a day and a half something else is wrong — the figure stays unreadable, the bridge is
 * down, the machine is signed out — and a frozen process nobody will wake is worse than a stopped
 * one: it keeps its memory and its repository lock and says nothing. Stopping it then is exactly
 * what happened to every braked run before suspending existed, so the excuse is bounded by the old
 * behaviour rather than by something new.
 */
export const MAX_SUSPEND_MS = 36 * 60 * 60 * 1_000;

/**
 * The least a suspended run must be allowed to spend before it is woken.
 *
 * Without a floor the brake's two halves chase each other: the run is suspended at its line, the
 * next reading leaves it a sliver (a rounding step in the server's figure, a burst window opening
 * with a few hundred MB above its floor), it is woken, and one poll later it is at the line again —
 * each round costing whatever restic uploads in a minute, with nothing to bound the number of
 * rounds. 1 GB is a few minutes of uploading at the bridge's speed: small enough never to strand a
 * usable allowance, large enough that a wake-up is worth its own overshoot.
 */
export const MIN_RESUME_SPENDABLE_BYTES = 1_000_000_000;

/** The hold a machine shows while its run is suspended because nobody could read the allowance. */
export const QUOTA_UNREADABLE_SUSPENDED_TEXT =
  "Scramble's own daily upload figure stopped answering, so this backup is paused rather than left " +
  'uploading with nothing to brake it. It keeps its place and continues by itself once the figure ' +
  'is back.';

/**
 * What a machine shows while its run is suspended, and when the run is next looked at.
 *
 * Deliberately the same hold, with the same clock, that a *stopped* braked run gets from the settle
 * path: to a client the two are one situation ("waiting for allowance, continues by itself"), and
 * nothing on the wire has to learn a new state for a run that merely kept its place.
 */
export function suspendPlan(input: {
  cause: BrakeCause;
  machine: Pick<MachineBackup, 'burstWindowMinutes'>;
  /** The reset of the window the run was braked in. */
  resetAt: number;
  now: number;
  /** False when `resetAt` is a local guess — then the burst window's opening is a guess too. */
  resetKnown?: boolean;
}): { until: number; hold: MachineBackupHold } {
  const { cause, now, resetAt } = input;
  if (cause === 'quota-unreadable') {
    // No clock to wait for: the figure is back when it is back, and the resume gate refuses by
    // itself until then.
    return {
      until: now + RESUME_AFTER_STOP_MS,
      hold: { kind: 'quota-unreadable', message: QUOTA_UNREADABLE_SUSPENDED_TEXT },
    };
  }
  // Braked in a window's last minute (a burst pushes right up to it): the refill is seconds away.
  const until =
    resetAt <= now
      ? now + RESUME_AFTER_STOP_MS
      : input.resetKnown === false
        ? resetAt
        : quotaResumeAt(input.machine, { resetAt, now });
  return { until, hold: { kind: 'waiting-for-quota', until, cause } };
}

/**
 * What a run in flight has spent in its current window that the window counter has not been told
 * about yet: how far the account's remaining fell since the run began to spend from it.
 */
export function observedWindowSpend(window: BrakeWindow, lowestRemainingBytes: number | undefined): number {
  return Math.max(0, window.startRemainingBytes - (lowestRemainingBytes ?? window.startRemainingBytes));
}

/**
 * The run's window once everything it has spent so far has been charged to the counter — the state
 * a suspended run is left in.
 *
 * It starts where the run stands, with nothing outstanding. That is what makes charging at
 * suspension safe to follow with a second charge when the run finally ends: a run stopped while it
 * sleeps has spent nothing since ({@link observedWindowSpend} is 0), and one that is woken is given
 * a window of its own by {@link decideResume}. Without the re-base the same bytes would be added to
 * the counter twice — `chargeWindowSpend` adds, it does not set.
 */
export function windowAfterCharge(window: BrakeWindow, lowestRemainingBytes: number | undefined): BrakeWindow {
  const spent = observedWindowSpend(window, lowestRemainingBytes);
  return {
    ...window,
    spentBeforeBytes: window.spentBeforeBytes + spent,
    startRemainingBytes: window.startRemainingBytes - spent,
  };
}

export type ResumeVerdict =
  /** Wake it. `brake` and `window` are the run's from here on, exactly as a fresh start's would be. */
  | { kind: 'resume'; brake: QuotaBrake; window: BrakeWindow }
  /** Not yet. `until` is when to look again; `hold` is what the card says meanwhile. */
  | { kind: 'wait'; until: number; hold: MachineBackupHold }
  /** Suspended for longer than {@link MAX_SUSPEND_MS}: stop it for real. */
  | { kind: 'give-up' };

/**
 * Whether a suspended run may be woken.
 *
 * **The start gate decides, and nothing else does.** A run is woken under precisely the conditions a
 * new run would be allowed to start under — a readable account figure, room above the line that
 * applies right now (reserve and budget by day, the burst floor shortly before the reset), and what
 * the machine already spent in this window counted against its budget. One function
 * ({@link decideQuotaBrake}) answers both questions, so "may start" and "may continue" cannot drift
 * apart, and a suspended run can never be handed an allowance a stopped one would have been refused.
 *
 * Which is also why waking is a fresh start for the accounting: the returned window begins at the
 * account's figure *now*. Whatever another machine uploaded while this one slept is not this run's
 * spending and must not be charged to it.
 */
export function decideResume(input: {
  quota: UploadQuotaStatus;
  machine: BrakePolicy;
  /** Charged to this machine already inside the current window — including up to its suspension. */
  spentThisWindowBytes: number;
  now: number;
  resetKnown?: boolean;
  /** Epoch ms the run was suspended. */
  suspendedAt: number;
  maxSuspendMs?: number;
}): ResumeVerdict {
  const { quota, machine, now } = input;
  if (now - input.suspendedAt >= (input.maxSuspendMs ?? MAX_SUSPEND_MS)) return { kind: 'give-up' };

  const resetKnown = input.resetKnown !== false;
  const spent = Math.max(0, input.spentThisWindowBytes);
  const decision = decideQuotaBrake({ quota, machine, spentThisWindowBytes: spent, now, resetKnown });
  const soon = now + RESUME_AFTER_STOP_MS;

  if (decision.kind === 'refuse') {
    const hold = decision.hold;
    if (hold.kind === 'waiting-for-quota') {
      return { kind: 'wait', until: hold.until > now ? hold.until : soon, hold };
    }
    // The start gate's wording says "it will start"; this run has started and is keeping its place.
    return {
      kind: 'wait',
      until: soon,
      hold: { kind: 'quota-unreadable', message: QUOTA_UNREADABLE_SUSPENDED_TEXT },
    };
  }

  if (decision.brake.spendableBytes < MIN_RESUME_SPENDABLE_BYTES) {
    // Something, but not enough to be worth waking for — see `MIN_RESUME_SPENDABLE_BYTES`. The next
    // thing that can change it is the burst window opening, or the reset once that is open.
    const next = resetKnown ? quotaResumeAt(machine, { resetAt: quota.nextResetAt, now }) : quota.nextResetAt;
    const until = next > now ? next : soon;
    const budgetLeft = machine.dailyBudgetBytes - spent;
    const reserveLeft = accountRemainingBytes(quota) - machine.reserveBytes;
    return {
      kind: 'wait',
      until,
      hold: {
        kind: 'waiting-for-quota',
        until,
        cause: decision.brake.mode !== 'burst' && budgetLeft <= reserveLeft ? 'budget-spent' : 'reserve-reached',
      },
    };
  }

  return {
    kind: 'resume',
    brake: decision.brake,
    window: {
      resetAt: quota.nextResetAt,
      startRemainingBytes: decision.brake.startedWithBytes,
      spentBeforeBytes: spent,
    },
  };
}

// ── scheduling ────────────────────────────────────────────────────────────────────────────────

/** Everything the daemon remembers about a machine that is not worth persisting. */
export interface MachineRunState {
  /** Consecutive runs that FAILED. A deliberate stop is not one. */
  failures: number;
  /** Epoch ms before which no run may start (quota brake, a user's Stop). */
  pausedUntil?: number;
  /** Why the last attempt did not start. Outlives the attempt so a client can render it. */
  hold?: MachineBackupHold;
  /**
   * What this machine has already spent in the current quota window — the thing that makes
   * `dailyBudgetBytes` a per-window budget rather than a per-run one.
   *
   * The live copy of `MachineBackup.windowSpend`, which is the durable one. Kept here as well
   * because the rest of this struct is in-memory anyway and the pause switch resets it wholesale;
   * {@link currentWindowSpend} is what reconciles the two, and it must be used by every reader —
   * this field is empty for the whole of a fresh daemon's first run.
   */
  windowSpend?: WindowSpend;
}

/**
 * The window counter to judge a machine by: the live one, else what survived the last restart.
 *
 * Both exist and they are not redundant. The in-memory copy is the one a finished run has just
 * updated; the persisted copy is the only one a daemon that has just come up has. Reading only the
 * former handed a restarted daemon a second full budget — and a restart is precisely what a braked
 * seed lives through, because the run that was braked is resumed by whichever daemon comes up next.
 * Reading only the latter would ignore a charge that has not reached disk (`recordRun` may fail on a
 * read-only config dir and is deliberately not fatal).
 */
export function currentWindowSpend(
  state: Pick<MachineRunState, 'windowSpend'> | undefined,
  machine: Pick<MachineBackup, 'windowSpend'>,
): WindowSpend | undefined {
  return state?.windowSpend ?? machine.windowSpend;
}

export function machineBackoffMs(failures: number): number {
  const index = Math.min(Math.max(failures, 1), MACHINE_BACKOFF_MS.length) - 1;
  return MACHINE_BACKOFF_MS[index] ?? MACHINE_BACKOFF_MS[MACHINE_BACKOFF_MS.length - 1] ?? DAILY_INTERVAL_MS;
}

export interface NextRunInput {
  machine: MachineBackup;
  state: MachineRunState | undefined;
  /** True while this machine's restic child is alive. */
  running: boolean;
  now: number;
}

/**
 * When this machine's next run is due — epoch ms, or `undefined` when nothing will start it.
 *
 * The **same** function answers `MachineBackupStatus.nextRunAt` and decides whether the tick starts
 * a run, so what a client is told and what the daemon does cannot drift apart. Same rule as
 * `#choicesFor` for a held folder pair.
 */
export function nextMachineRunAt(input: NextRunInput): number | undefined {
  const { machine, state, now } = input;
  if (!machine.enabled) return undefined;
  if (input.running) return undefined;

  const last = machine.lastRun;
  // Judged from the saved run, so a restart keeps it: the next run reads the whole drive again and
  // most likely fills the same shadow copy storage, so it is not repeated at the ordinary pace.
  const lostAt = last !== undefined && shadowCopy.lostShadowCopy(last) ? Date.parse(last.finishedAt ?? last.startedAt) : NaN;
  const earliest = Number.isNaN(lostAt) ? 0 : lostAt + LOST_SHADOW_COPY_WAIT_MS;

  const pausedUntil = state?.pausedUntil;
  if (pausedUntil !== undefined && pausedUntil > now) return Math.max(pausedUntil, earliest);

  // Never attempted: due now. Until the first run completes there is no restore point at all, so
  // there is nothing to wait for.
  if (last === undefined) return now;

  const finishedAt = Date.parse(last.finishedAt ?? last.startedAt);
  const since = Number.isNaN(finishedAt) ? now : finishedAt;

  if (earliest > 0) return earliest;
  const failures = state?.failures ?? 0;
  if (failures > 0) return since + machineBackoffMs(failures);
  // `ok` covers both "a snapshot was committed" and "nothing had changed since the last one"
  // (`--skip-if-unchanged`); either way today's restore point is accounted for.
  if (last.ok) return since + DAILY_INTERVAL_MS;
  // Stopped on purpose, or failed under a daemon that has since restarted and lost its counter.
  return since + RESUME_AFTER_STOP_MS;
}

/**
 * Why this machine is not making progress — or `undefined`, the normal case.
 *
 * Precedence is load-bearing, exactly as it is for a folder pair's hold: the switch the user threw
 * outranks anything the daemon inferred, and a run actually in flight outranks a stale reason it is
 * not running.
 */
export function machineHold(input: {
  machine: MachineBackup;
  state: MachineRunState | undefined;
  running: boolean;
  /** Epoch ms the allowance next frees up, for a brake recorded by a daemon that has since exited. */
  quotaResetAt: number;
}): MachineBackupHold | undefined {
  const { machine, state } = input;
  if (!machine.enabled) return { kind: 'paused' };
  if (input.running) return undefined;
  if (state?.hold !== undefined) return state.hold;

  const last = machine.lastRun;
  if (last === undefined) return undefined;
  if (last.stopped === 'quota-brake') {
    // Reconstructed after a restart, which is why the cause is the general one: the two causes
    // differ only in wording, and the daemon that knew which it was is gone.
    return { kind: 'waiting-for-quota', until: state?.pausedUntil ?? input.quotaResetAt, cause: 'budget-spent' };
  }
  if (last.stopped !== undefined) return undefined;
  if (!last.ok) {
    return { kind: 'error', since: last.finishedAt ?? last.startedAt, message: last.message };
  }
  return undefined;
}

/**
 * How far the first capture has got — or `undefined` once the machine is recoverable, because then
 * the honest reading is the restore-point date and a seed bar would only compete with it.
 *
 * ## Why the progress figure is the WALK, not the upload
 *
 * `seedUploadedBytes` only grows from `summary.data_added_packed`, and an interrupted run prints no
 * summary — so on a seed that is braked every single night it reads 0 B for the entire fortnight,
 * and `daysNeeded` never moves off its first value. That is not a display bug to paper over: the
 * exact upload figure genuinely does not exist until a run finishes.
 *
 * What does exist, once a second, is restic's own `bytes_done` — and it means something precise
 * here. An interrupted `restic backup` keeps and indexes every pack it uploaded, so **everything
 * walked before the stop is in the repository**; the walk's high-water mark is therefore a real
 * measure of how much of the machine is already stored. It is source bytes, which is also the unit
 * of `estimatedTotalBytes`, so the two form an honest ratio — where `uploadedBytes` against a
 * source total never did (dedup and compression make the numerator systematically smaller, so that
 * bar could not reach 100 % even at the moment the seed completed).
 *
 * Every figure here is an estimate and is documented as one on the wire. `daysNeeded` divides
 * SOURCE bytes still to capture by an UPLOAD budget: deliberate, because those bytes compress and
 * dedup on the way out, so the answer errs long rather than short.
 */
export function seedProgressFor(input: {
  machine: MachineBackup;
  /** Largest `total_bytes` a scan has reported, when this daemon has seen one. */
  estimatedTotalBytes?: number;
  /** `bytes_done` of the run in flight, when one is running. */
  walkedBytes?: number;
}): MachineSeedProgress | undefined {
  const { machine } = input;
  if (machine.firstSnapshotAt !== undefined) return undefined;

  const uploadedBytes = machine.seedUploadedBytes ?? 0;
  // High-water mark, never the live frame alone: each run re-walks the tree from the start (there
  // is no parent snapshot to skip against yet), so `bytes_done` returns to 0 every night and would
  // otherwise collapse the bar of a seed that has lost nothing at all.
  const captured = Math.max(machine.lastRun?.processedBytes ?? 0, input.walkedBytes ?? 0);
  const capturedBytes = captured > 0 ? captured : undefined;

  // A stopped run's `processedBytes` is the prefix it reached, NOT the size of the machine — using
  // it as the total would divide a figure by itself and report a fortnight-long seed as complete.
  // Only a run that walked the whole tree has seen the total.
  const walkedEverything =
    machine.lastRun !== undefined && machine.lastRun.ok && machine.lastRun.stopped === undefined;
  const scanned = input.estimatedTotalBytes ?? (walkedEverything ? machine.lastRun?.processedBytes : undefined);
  // The machine is at least as big as what has already been taken off it. Clamping up rather than
  // down keeps the denominator erring HIGH, which understates progress — the safe direction for a
  // feature whose whole job is never to imply more protection than exists.
  const estimated =
    scanned !== undefined && capturedBytes !== undefined ? Math.max(scanned, capturedBytes) : scanned;

  const done = capturedBytes ?? uploadedBytes;
  const budget = machine.dailyBudgetBytes;
  const daysNeeded =
    estimated !== undefined && estimated > done && budget > 0
      ? Math.ceil((estimated - done) / budget)
      : undefined;
  return {
    uploadedBytes,
    ...(capturedBytes !== undefined ? { capturedBytes } : {}),
    ...(estimated !== undefined ? { estimatedTotalBytes: estimated } : {}),
    ...(daysNeeded !== undefined ? { daysNeeded } : {}),
  };
}

// ── one-shot restic commands ──────────────────────────────────────────────────────────────────

export interface ResticCaptureSpec {
  binary: string;
  args: string[];
  /** Complete child environment — carries the obscured bridge password. Never logged. */
  env: Record<string, string>;
}

export interface ResticCapture {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: Error;
  timedOut?: boolean;
}

/**
 * Run a short restic command and collect its output.
 *
 * Deliberately not `ResticRunner`'s spawner: that one merges stdout and stderr into one line
 * stream, which is right for a backup's log tail and wrong here — restic writes plain warnings to
 * stderr even in `--json` mode, and one of them mixed into the JSON turns a snapshot listing into
 * an empty array with no error anywhere.
 *
 * The interrupt is SIGINT-then-kill on POSIX for the same reason a backup's is: `forget` and `init`
 * take a repository lock, and a lock left behind by a killed process blocks the next run until it
 * ages out.
 */
export async function captureRestic(
  spec: ResticCaptureSpec,
  options: { timeoutMs?: number } = {},
): Promise<ResticCapture> {
  const timeoutMs = options.timeoutMs ?? RESTIC_COMMAND_TIMEOUT_MS;
  return new Promise<ResticCapture>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timedOut = false;

    let child;
    try {
      child = spawn(spec.binary, spec.args, {
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({
        code: null,
        stdout: '',
        stderr: '',
        spawnError: err instanceof Error ? err : new Error(String(err)),
      });
      return;
    }

    // Declared before `settle` so it can never be read in its temporal dead zone, however the
    // child's first event arrives.
    const deadline = setTimeout(() => {
      timedOut = true;
      try {
        child.kill(IS_WINDOWS ? 'SIGKILL' : 'SIGINT');
      } catch {
        /* already gone */
      }
      if (IS_WINDOWS) return;
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, 15_000);
      killTimer.unref?.();
    }, timeoutMs);
    deadline.unref?.();

    const settle = (result: ResticCapture): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolve(result);
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk;
    });
    child.on('error', (err) => {
      settle({ code: null, stdout, stderr, spawnError: err });
    });
    child.on('close', (code) => {
      settle({ code, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) });
    });
  });
}
