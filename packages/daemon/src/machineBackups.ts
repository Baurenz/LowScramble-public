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
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { process as coreProcess } from '@lowscramble/core';
import type { DeviceSettings, MachineBackup, MachineWindowSpend } from '@lowscramble/core';
import type { MachineBackupHold, MachineSeedProgress, UploadQuotaStatus } from '@lowscramble/ipc';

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
 * **Three, not twenty.** The bridge's ceiling can afford ~10 minutes because a restart there is
 * disruptive; here the opposite holds — see the module docs: stopping is *free*. An interrupted
 * restic keeps every pack it uploaded and the next run resumes from them, so a wrong stop costs one
 * tree walk. Being wrong the other way costs the account its day. And the arithmetic agrees: at the
 * bridge's measured peak of ~8.6 MiB/s the 2 GB reserve is about four minutes of uploading, so three
 * blind minutes is the most that can pass without the run outrunning the very reserve it was
 * given.
 */
export const MAX_UNREADABLE_QUOTA_TICKS = 3;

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
 */
export function decideQuotaBrake(input: {
  quota: UploadQuotaStatus;
  machine: Pick<MachineBackup, 'dailyBudgetBytes' | 'reserveBytes'>;
  /** Charged to this machine already inside the current window. Absent = nothing yet. */
  spentThisWindowBytes?: number;
}): BrakeDecision {
  const { quota, machine } = input;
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
  const budgetLeft = machine.dailyBudgetBytes - Math.max(0, input.spentThisWindowBytes ?? 0);
  const spendable = Math.min(budgetLeft, remaining - machine.reserveBytes);
  if (spendable <= 0) {
    return {
      kind: 'refuse',
      // Which of the two ran out decides the wording, and they are genuinely different situations:
      // the reserve is the account's, the budget is this machine's. Both reopen at the same reset.
      hold: {
        kind: 'waiting-for-quota',
        until: quota.nextResetAt,
        cause: budgetLeft <= 0 ? 'budget-spent' : 'reserve-reached',
      },
    };
  }
  // `remaining - spendable` cannot fall below the reserve: `spendable` is capped at
  // `remaining - reserveBytes` above.
  return {
    kind: 'go',
    brake: {
      startedWithBytes: remaining,
      stopAtBytes: remaining - spendable,
      spendableBytes: spendable,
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
  /** Keep going. Both fields are this tick's memory — write them straight back onto the run. */
  | { kind: 'continue'; unreadableTicks: number; observedAt?: number }
  /** The expected end of a night: the run has spent what it was allowed. */
  | { kind: 'stop'; cause: 'budget-line' }
  /** Nothing can brake this run any more, so it may not keep uploading. */
  | { kind: 'stop'; cause: 'quota-unreadable'; unreadableTicks: number };

/**
 * One poll of the brake: stop at the budget, and stop being blind.
 *
 * A tick counts as readable only when the account figure was **read again since the last tick** —
 * `observedAt` moving — not merely when `source` still says `account`. The two differ exactly in the
 * case that matters: `scramble-cli info` failing while the daemon keeps serving the last numbers it
 * got. Comparing against the previous tick's stamp needs no staleness constant here and cannot be
 * fooled by a cache that answers instantly with an hour-old figure.
 *
 * After {@link MAX_UNREADABLE_QUOTA_TICKS} such ticks the run is stopped. Stopping is free (see the
 * module docs) and it is not a failure; uploading blind against a non-retryable 403 is neither.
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
}): BrakeTickVerdict {
  const { quota, observedAt, lastObservedAt } = input;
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

  if (shouldStopForQuota(quota, input.brake)) return { kind: 'stop', cause: 'budget-line' };
  return { kind: 'continue', unreadableTicks: 0, observedAt };
}

/** Which of the two ways a run can hit its brake this was. */
export function stopCauseFor(
  quota: UploadQuotaStatus,
  machine: Pick<MachineBackup, 'reserveBytes'>,
): 'reserve-reached' | 'budget-spent' {
  return accountRemainingBytes(quota) <= machine.reserveBytes ? 'reserve-reached' : 'budget-spent';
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

  const pausedUntil = state?.pausedUntil;
  if (pausedUntil !== undefined && pausedUntil > now) return pausedUntil;

  const last = machine.lastRun;
  // Never attempted: due now. Until the first run completes there is no restore point at all, so
  // there is nothing to wait for.
  if (last === undefined) return now;

  const finishedAt = Date.parse(last.finishedAt ?? last.startedAt);
  const since = Number.isNaN(finishedAt) ? now : finishedAt;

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
