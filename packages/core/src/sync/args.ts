/**
 * rclone argument construction — the single most safety-critical code in this project.
 *
 * A wrong flag here loses user data silently. Everything in this file is therefore a **pure
 * function**, exhaustively unit-tested against exact expected argv arrays, and every flag is
 * grounded in observed behaviour of the real rclone v1.74.4 rather than documentation.
 *
 * ## Why the CLI and not the rc API (finding, 2026-07-22 — verified live)
 *
 * The plan of record (ADR-0010, `../rclone/`) was to drive every sync through the persistent
 * `rclone rcd` rc API. That holds for reading state, but **`sync/bisync` over rc cannot express
 * ADR-0005's `--max-delete` guard at all**:
 *
 *  - `rc/list` shows `sync/bisync` has **no `maxDelete` parameter**, and bisync does **not** read
 *    the global `MaxDelete` config either: a call with `_config: {MaxDelete: 50}` that deleted 6 of
 *    11 files aborted with `Safety abort: too many deletes (>0%, 6 of 11)`. The same deletion via
 *    the CLI with no flag at all aborted at `>50%` — rclone's documented bisync default — and with
 *    `--max-delete 90` it **succeeded**. Over rc the threshold is pinned at **0 %**: *every* delete
 *    aborts, so a two-way pair can never propagate a deletion, which is precisely the behaviour the
 *    product's default `sync` mode is specified to have (ADR-0009).
 *  - The only rc-reachable escape is `force: true`, which bypasses the guard *entirely* — strictly
 *    worse than a tunable threshold and explicitly forbidden by ADR-0005.
 *  - Secondary, but decisive on its own: on failure the rc response is `{"error":"bisync
 *    aborted",…}` with **no `output` field**, so the run's log — the only place the actual reason
 *    appears — is lost. The CLI always writes it.
 *  - Third: rc **silently ignores unknown parameters** (already recorded in `../rclone/types.ts`),
 *    while the CLI rejects an unknown flag outright (`Error: unknown flag: --conflict-resolve`,
 *    observed). For flags whose absence means data loss, failing loudly is the correct trade.
 *
 * `mode: 'backup'` *is* fully expressible over rc (`_config.BackupDir` works — verified), but it
 * runs through the CLI too so that both modes share one argument builder, one log parser, one
 * cancellation mechanism and one set of tests. `rcd` remains the health/version/browse surface.
 *
 * ## Flag-by-flag rationale for `mode: 'sync'` (bisync)
 *
 * | flag | why |
 * |---|---|
 * | `--conflict-resolve none` | ADR-0005. Never guess a winner. |
 * | `--conflict-loser num` | with `none`, renames **both** copies to `.conflict1`/`.conflict2` and cross-copies them, so both versions exist on both sides. Verified. |
 * | `--conflict-suffix conflict` | rclone's current default, pinned explicitly so a future default change cannot silently alter the on-disk names `ConflictStore` looks for. |
 * | `--workdir <state/vault/pair>` | one bisync baseline per pair; sharing one would make each run diff against the other pair's listing. |
 * | `--max-delete <percent>` | ADR-0005's guard. **bisync reinterprets `--max-delete` as a percentage** (verified: `>50%`, `>25%`), unlike `rclone sync` where it is a count. |
 * | `--check-access --check-filename RCLONE_TEST` | aborts instead of syncing when a side is unreachable/unmounted. **Omitted on `--resync`**: on a virgin remote the marker does not exist there yet and check-access fails before resync can seed it (verified, exit 7). |
 * | `--resync --resync-mode path1` | explicit user action only. Resync copies Path2→Path1 first (no deletes) and only then syncs Path1→Path2, so cloud-only files are pulled down before the push. |
 * | `--resilient --recover` | lets a later run retry after minor errors instead of demanding a full resync. Verified **not** to bypass safety aborts: with both set, an all-files-changed run still aborted. Omitted on resync. |
 * | `--create-empty-src-dirs` | folder structure is part of what the user is syncing. |
 * | `--exclude …` | `DEFAULT_EXCLUDES` + the pair's own. |
 * | `--bwlimit <n>Ki` | `DeviceSettings.bandwidthKiBps`. A bare number is KiB/s, but the unit is written out so the intent survives a reader. |
 * | `--use-json-log --stats … --stats-log-level NOTICE` | the machine-readable event stream `logParse.ts` consumes. |
 * | ~~`--force`~~ | **never emitted, and rejected if smuggled in via `extraArgs`.** |
 */

import { isAbsolute } from 'node:path';
import { BACKUP_TRASH_PREFIX, DEFAULT_EXCLUDES } from '../vaults/types.js';

/** rclone's default `--check-filename`. Also what bisync writes during a resync. */
export const CHECK_ACCESS_FILENAME = 'RCLONE_TEST';

/** rclone's default `--conflict-suffix`, pinned explicitly. */
export const CONFLICT_SUFFIX = 'conflict';

/** Suffix rclone appends to the Path1 (local) copy of a conflict, given {@link CONFLICT_SUFFIX}. */
export const LOCAL_CONFLICT_SUFFIX = `.${CONFLICT_SUFFIX}1`;

/** Suffix rclone appends to the Path2 (vault) copy of a conflict. */
export const REMOTE_CONFLICT_SUFFIX = `.${CONFLICT_SUFFIX}2`;

/**
 * ADR-0005's delete guard for two-way pairs, as a **percentage** of the side's file count.
 * 50 is rclone's own bisync default; a run exceeding it aborts and is surfaced to the user.
 */
export const DEFAULT_MAX_DELETE_PERCENT = 50;

/** How often rclone emits a stats record. Fast enough for a live GUI, cheap enough to parse. */
export const DEFAULT_STATS_INTERVAL_MS = 500;

/**
 * Ceiling for `--transfers` against the Scramble bridge (PERFORMANCE.md, measured 2026-07-22/23):
 * `--transfers 32` was both slower than `--transfers 8` (median 1.55 vs 2.42 MB/s) AND silently lost
 * a file. The bridge is a single-threaded Node process — more connections than this queue on its one
 * core and buy nothing but risk.
 */
export const MAX_TRANSFERS = 8;

/**
 * Ceiling for `--checkers`. Plain WebDAV has no hashes/modtimes to check in parallel, so raising this
 * past rclone's own default does nothing for this backend (PERFORMANCE.md) — capped at the default
 * rather than left unbounded.
 */
export const MAX_CHECKERS = 8;

/**
 * `--cutoff-mode` for a byte-budgeted (quota-staged) run. **`soft`, never `hard`.**
 *
 * Measured locally against rclone v1.74.4 on 2026-07-27 (local→local, so it cost no quota; the
 * flag's cutoff/exit semantics are backend-independent):
 *
 * ```
 * soft: … b2.bin: Copied (new)                                  exit 8, 3 whole files landed
 *       NOTICE: max transfer limit reached as set by --max-transfer - stopping transfers
 *       ERROR : Can't retry any of the errors - not attempting retries
 * hard: NOTICE: f2.bin.e90f06f3.partial: Removing partially written file on error: max transfer …
 *       ERROR : Cancelling sync due to fatal error                exit 1, the in-flight file DELETED
 * ```
 *
 * `soft` finishes the file in flight and then declines to start another; `hard` truncates it. Two
 * consequences worth stating plainly:
 *
 *  - **The budget is a floor, not a ceiling** — a soft cutoff overshoots by up to one file. The
 *    planning ceiling (default 80 % of the cap) is what absorbs that.
 *  - **Exit 8 is not a failure here.** rclone reports the stop as `Failed to copy with N errors`,
 *    so a run that did exactly what we asked looks like a broken one unless it is recognised.
 */
export const QUOTA_CUTOFF_MODE = 'soft';

/**
 * Flags that must never reach `rclone bisync`, on top of {@link FORBIDDEN_EXTRA_FLAGS}.
 *
 * **`--max-transfer` does not merely stop a bisync — it destroys the baseline.** Verified live
 * 2026-07-27 (rclone v1.74.4, local↔local):
 *
 * ```
 * NOTICE: max transfer limit reached as set by --max-transfer - stopping transfers
 * ERROR : Bisync critical error: max transfer limit reached as set by --max-transfer
 * ERROR : Bisync aborted. Must run --resync to recover.            (exit 7)
 * ```
 *
 * bisync classifies the cutoff as a *critical* error, which leaves the pair demanding the one
 * operation ADR-0005 exists to keep away from automation. Staging a two-way pair over several days
 * would therefore trade a quota problem for a resync — strictly worse. **Only backup-mode pairs can
 * be byte-budgeted**; a two-way pair that needs more than a day's quota is told so instead.
 */
const BISYNC_FORBIDDEN_FLAGS = new Set(['--max-transfer', '--cutoff-mode']);

/**
 * Flags no caller may inject through `extraArgs`. Each would either defeat an ADR-0005 guarantee,
 * re-introduce a config file, or change the direction of the sync.
 */
const FORBIDDEN_EXTRA_FLAGS = new Set([
  '--force',
  // See BISYNC_FORBIDDEN_FLAGS: allowed on a backup pair through `maxTransferBytes`, never as a
  // raw injected flag, and never on bisync at all.
  '--max-transfer',
  '--cutoff-mode',
  '--conflict-resolve',
  '--conflict-loser',
  '--conflict-suffix',
  '--resync',
  '--resync-mode',
  '--max-delete',
  '--max-delete-size',
  '--workdir',
  '--config',
  '--backup-dir',
  '--check-access',
  '--check-filename',
  '--use-json-log',
  '--delete-during',
  '--delete-before',
  '--delete-after',
  '--ignore-errors',
]);

export type RcloneLogLevel = 'DEBUG' | 'INFO' | 'NOTICE' | 'ERROR';

/** Direction preference applied by a `--resync`. `path1` = this device wins ties (rclone default). */
export type ResyncMode = 'path1' | 'path2' | 'newer' | 'older' | 'larger' | 'smaller';

export interface CommonArgsInput {
  /** Absolute local directory — bisync's Path1 / the backup source. */
  localPath: string;
  /** The pair's own excludes; `DEFAULT_EXCLUDES` are always added on top. */
  excludes?: readonly string[];
  /** `DeviceSettings.bandwidthKiBps`. Omit or `0` for unlimited. */
  bandwidthKiBps?: number;
  /** How often rclone emits stats. Default {@link DEFAULT_STATS_INTERVAL_MS}. */
  statsIntervalMs?: number;
  logLevel?: RcloneLogLevel;
  /** Rehearsal run — rclone reports what it would do and changes nothing. */
  dryRun?: boolean;
  /**
   * How many files move at once (`--transfers`/`--checkers`). Omit for rclone's own default (4).
   *
   * Clamped to {@link MAX_TRANSFERS} for the reason that constant exists — but the value that
   * matters most is often the LOW end, and that is not an rclone question, it is a question about
   * the destination's disk. Against a NAS with one spinning disk, parallel writers do not add
   * throughput; they turn a sequential write into a seek storm, and each stream also multiplies the
   * memory a low-RAM box needs for in-flight buffers. Measured on a DS220j (2026-08-16): an upload
   * with rclone's default of 4 drove the disk to 100 % utilisation at 172 ms latency while
   * delivering ~330 KiB/s.
   *
   * Deliberately per-call rather than a constant: the right number is a property of the destination
   * (a single-spindle NAS wants 1–2; a Linux box with an SSD is happy at the cap), so the caller
   * that knows which machine it is talking to is the one that decides.
   */
  transfers?: number;
  /** Escape hatch for operator tuning (`--transfers`, `--checkers`, …). Screened. */
  extraArgs?: readonly string[];
}

export interface BisyncArgsInput extends CommonArgsInput {
  /** `<remoteName>:<remoteSubpath>` — build it with `vaultFsSpec()`. */
  remoteFs: string;
  /** Per-pair bisync working directory — `pairStateDir(vaultId, pairId)`. */
  workdir: string;
  /** Baseline run. Requires an explicit user action; never set by the scheduler. */
  resync?: boolean;
  resyncMode?: ResyncMode;
  /** Percentage guard, 0–100. Default {@link DEFAULT_MAX_DELETE_PERCENT}. */
  maxDeletePercent?: number;
  /** Default {@link CHECK_ACCESS_FILENAME}. */
  checkFilename?: string;
  /**
   * Default `true` on a normal run, and forced `false` on a resync — see the table above.
   * Setting it `true` together with `resync` is rejected rather than silently ignored.
   */
  checkAccess?: boolean;
  /** Default `true`. Never bypasses a safety abort (verified). */
  resilient?: boolean;
  /** Default `true`. */
  recover?: boolean;
}

export interface BackupArgsInput extends CommonArgsInput {
  /** Vault remote name, e.g. `v_9f1c…` — the `--backup-dir` must live on this same remote. */
  remoteName: string;
  /**
   * Pair subpath inside the vault. **Must be non-empty**: the trash prefix lives at the vault root,
   * so a pair mapped to the root would make `--backup-dir` overlap the destination, which rclone
   * rejects outright (`destination and parameter to --backup-dir mustn't overlap`, verified).
   */
  remoteSubpath: string;
  /** Date component of the trash prefix, `YYYY-MM-DD`. Defaults to today (UTC). */
  trashDate?: string;
  /**
   * Folder the `_trash` prefix is created under. Default `''` = the remote's own root.
   *
   * The default is right for a **vault**, whose rclone remote is already scoped to that vault's own
   * subtree — `_trash` there lands inside the vault. It is wrong for a **direct target**, whose
   * remote is the whole SSH filesystem root: on a Synology that root is the volume root where the
   * shares live, so a deletion would try to create `/volume1/_trash` beside them (permission-denied
   * at best, a stray share-shaped folder at worst). Such a caller passes the folder it actually
   * manages, and the trash lands beside the data it came from — where the user would look for it,
   * and where write permission is already proven by the destination itself.
   */
  trashRoot?: string;
  /**
   * `--max-delete` as a **count** here (plain `rclone sync` semantics, unlike bisync). Usually
   * unnecessary: with `--backup-dir` a "delete" is a move into the vault's trash, so nothing is
   * destroyed. Omit for unlimited.
   */
  maxDeleteFiles?: number;
  /**
   * Stop after roughly this many bytes have been transferred — the quota-staging budget.
   *
   * **Backup mode only, and deliberately absent from `BisyncArgsInput`**: on a bisync the same flag
   * raises a critical error that leaves the pair demanding a `--resync` (verified — see
   * {@link BISYNC_FORBIDDEN_FLAGS}). Emitted with `--cutoff-mode {@link QUOTA_CUTOFF_MODE}`, which
   * finishes the file in flight rather than truncating it, so the real total **overshoots this
   * value by up to one file**. Budget below the ceiling accordingly. Omit for no limit.
   */
  maxTransferBytes?: number;
}

export class SyncArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncArgsError';
  }
}

/** `512` → `512Ki`. Bare numbers already mean KiB/s to rclone; the unit makes that legible. */
export function formatBwLimit(kiBps: number): string {
  if (!Number.isFinite(kiBps) || kiBps <= 0) {
    throw new SyncArgsError(`Invalid bandwidth limit ${String(kiBps)}: expected a positive number`);
  }
  return `${String(Math.floor(kiBps))}Ki`;
}

/** `YYYY-MM-DD` in UTC — the trash prefix must not shift with the daemon's timezone. */
export function trashDateFor(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * `<remote>:_trash/<date>/<subpath>` — a sibling of the destination, never inside it.
 *
 * @throws {SyncArgsError} when `remoteSubpath` is empty; see {@link BackupArgsInput.remoteSubpath}.
 */
export function backupDirFor(
  remoteName: string,
  remoteSubpath: string,
  date: string,
  trashRoot = '',
): string {
  const subpath = normaliseSubpath(remoteSubpath);
  const root = normaliseSubpath(trashRoot);
  if (subpath.length === 0) {
    throw new SyncArgsError(
      'A backup-mode folder pair cannot map the remote root: its --backup-dir ' +
        `(${remoteName}:${BACKUP_TRASH_PREFIX}/…) would overlap the destination and rclone ` +
        'refuses to run. Give the pair a subpath inside the remote instead.',
    );
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new SyncArgsError(`Invalid trash date ${JSON.stringify(date)}: expected YYYY-MM-DD`);
  }
  if (root.length === 0) return `${remoteName}:${BACKUP_TRASH_PREFIX}/${date}/${subpath}`;

  // The trash must not land inside the destination — rclone refuses that outright
  // (`destination and parameter to --backup-dir mustn't overlap`, exit 7).
  //
  // Checking `subpath === root` alone is NOT enough, and the case it misses is the non-obvious one:
  // when the root is a *descendant* of the pair (pair `dj-library`, root `dj-library/backups`) the
  // computed trash `dj-library/backups/_trash/…` sits inside the pair's own destination. Both
  // directions are the same defect, so test containment both ways rather than enumerating shapes.
  if (subpath === root || root.startsWith(`${subpath}/`)) {
    throw new SyncArgsError(
      `A backup-mode folder pair mapped to ${JSON.stringify(subpath)} cannot use ` +
        `${JSON.stringify(root)} as its trash root: --backup-dir would sit inside the destination ` +
        'and rclone refuses to run. Map a folder that does not contain the trash root.',
    );
  }
  // Keep the trash path readable by dropping the root prefix the trash already carries:
  // `share/PRIMARY_SHARE` under root `Laurenz` becomes `Laurenz/_trash/<date>/PRIMARY_SHARE`,
  // not `.../share/PRIMARY_SHARE`. Guarded on a full segment (`root + '/'`), so a root of
  // `Laur` never mistakes `Laurenz/x` for one of its own children.
  const relative = subpath.startsWith(`${root}/`) ? subpath.slice(root.length + 1) : subpath;
  return `${remoteName}:${root}/${BACKUP_TRASH_PREFIX}/${date}/${relative}`;
}

/**
 * The pair's excludes merged with {@link DEFAULT_EXCLUDES}, de-duplicated, order-stable.
 *
 * @throws {SyncArgsError} if a pattern would filter out the `--check-access` marker. That is not
 * hypothetical caution: excluding `RCLONE_TEST` makes every subsequent run abort with
 * `Access test failed: Path1 count 0, Path2 count 0` (verified), and — also verified — a
 * `--filter '+ /RCLONE_TEST'` rule does **not** rescue it, in either flag order.
 */
export function mergeExcludes(
  pairExcludes: readonly string[] = [],
  checkFilename: string = CHECK_ACCESS_FILENAME,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...DEFAULT_EXCLUDES, ...pairExcludes]) {
    const pattern = raw.trim();
    if (pattern.length === 0 || seen.has(pattern)) continue;
    if (globMatchesName(pattern, checkFilename)) {
      throw new SyncArgsError(
        `Exclude pattern ${JSON.stringify(pattern)} would filter out the --check-access marker ` +
          `${JSON.stringify(checkFilename)}, which makes every run of this pair abort. Remove it.`,
      );
    }
    seen.add(pattern);
    out.push(pattern);
  }
  return out;
}

/**
 * Minimal rclone-flavoured glob test, used only for the check-access guard above.
 *
 * Deliberately conservative: it understands `*`, `?` and `**`, and treats anything it cannot model
 * as "no match" only when the pattern contains a `/` (a path rule cannot match a bare filename in
 * the pair root without one). Over-matching here costs a clear error message; under-matching would
 * cost a broken pair, so the bias is towards flagging.
 */
function globMatchesName(pattern: string, name: string): boolean {
  const p = pattern.startsWith('/') ? pattern.slice(1) : pattern;
  if (p.includes('/')) return false;
  const rx = new RegExp(
    `^${p
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\u0000')
      .replace(/\*/g, '[^/]*')
      .replace(/\u0000/g, '.*')
      .replace(/\?/g, '[^/]')}$`,
  );
  return rx.test(name);
}

function normaliseSubpath(subpath: string): string {
  return subpath.split('/').filter((s) => s.length > 0 && s !== '.').join('/');
}

function assertLocalPath(localPath: string): void {
  if (typeof localPath !== 'string' || localPath.length === 0 || !isAbsolute(localPath)) {
    throw new SyncArgsError(
      `Local path ${JSON.stringify(localPath)} must be a non-empty absolute path`,
    );
  }
}

function assertRemoteFs(remoteFs: string): void {
  if (typeof remoteFs !== 'string' || !/^[a-z0-9][a-z0-9_]*:/.test(remoteFs)) {
    throw new SyncArgsError(
      `Remote ${JSON.stringify(remoteFs)} must be '<remote>:<path>' with a lower-case remote name ` +
        '(build it with vaultFsSpec()).',
    );
  }
}

/** Flags whose *value* is capped rather than forbidden outright, and their ceiling. */
const CEILINGED_FLAGS: ReadonlyMap<string, number> = new Map([
  ['--transfers', MAX_TRANSFERS],
  ['--checkers', MAX_CHECKERS],
]);

function screenExtraArgs(extraArgs: readonly string[] = []): string[] {
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    if (arg === undefined) continue;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (FORBIDDEN_EXTRA_FLAGS.has(flag)) {
      throw new SyncArgsError(
        `Refusing extraArgs entry ${JSON.stringify(arg)}: ${flag} is owned by the sync engine ` +
          '(it encodes an ADR-0005 data-safety guarantee).',
      );
    }
    const ceiling = CEILINGED_FLAGS.get(flag);
    if (ceiling === undefined) continue;
    // `--flag=value` carries its own value; `--flag value` takes the next array entry.
    const rawValue = eq === -1 ? extraArgs[i + 1] : arg.slice(eq + 1);
    const value = rawValue === undefined ? NaN : Number.parseInt(rawValue, 10);
    if (!Number.isInteger(value) || value > ceiling) {
      throw new SyncArgsError(
        `Refusing extraArgs entry ${JSON.stringify(arg)}${rawValue !== undefined ? ` ${JSON.stringify(rawValue)}` : ''}: ` +
          `${flag} is capped at ${String(ceiling)} against the Scramble bridge — a single-threaded ` +
          `process, so more connections than this queue on one core and buy nothing (measured: a ` +
          `higher value was both slower and lost a file; see PERFORMANCE.md).`,
      );
    }
  }
  return [...extraArgs];
}

/** The observability flags every run gets, so `logParse.ts` always has a stream to read. */
function observabilityArgs(input: CommonArgsInput): string[] {
  const interval = input.statsIntervalMs ?? DEFAULT_STATS_INTERVAL_MS;
  if (!Number.isInteger(interval) || interval < 50) {
    throw new SyncArgsError(`Invalid statsIntervalMs ${String(interval)}: expected an int >= 50`);
  }
  return [
    '--use-json-log',
    '--log-level',
    input.logLevel ?? 'INFO',
    '--stats',
    `${String(interval)}ms`,
    '--stats-log-level',
    'NOTICE',
    '--stats-one-line',
  ];
}

/**
 * `--transfers`/`--checkers`, when the caller knows what the destination can take.
 *
 * `--checkers` moves with it deliberately: on a single-spindle destination the comparison pass is
 * itself a seek storm, and leaving checkers at rclone's default of 8 while dropping transfers to 1
 * would fix half the problem and leave the disk thrashing on the other half.
 */
function transferArgs(transfers: number | undefined): string[] {
  if (transfers === undefined) return [];
  if (!Number.isInteger(transfers) || transfers < 1) {
    throw new SyncArgsError(`transfers ${String(transfers)} must be a positive integer`);
  }
  const clamped = Math.min(transfers, MAX_TRANSFERS);
  return ['--transfers', String(clamped), '--checkers', String(Math.min(clamped, MAX_CHECKERS))];
}

function excludeArgs(patterns: readonly string[]): string[] {
  return patterns.flatMap((p) => ['--exclude', p]);
}

function bwArgs(kiBps: number | undefined): string[] {
  if (kiBps === undefined || kiBps <= 0) return [];
  return ['--bwlimit', formatBwLimit(kiBps)];
}

/**
 * Full argv (excluding the binary) for a `mode: 'sync'` run.
 *
 * @throws {SyncArgsError} on any input that would weaken an ADR-0005 guarantee.
 */
export function buildBisyncArgs(input: BisyncArgsInput): string[] {
  assertLocalPath(input.localPath);
  assertRemoteFs(input.remoteFs);
  if (!isAbsolute(input.workdir)) {
    throw new SyncArgsError(`Bisync workdir ${JSON.stringify(input.workdir)} must be absolute`);
  }

  const resync = input.resync === true;
  const checkFilename = input.checkFilename ?? CHECK_ACCESS_FILENAME;
  if (checkFilename.length === 0 || checkFilename.includes('/')) {
    throw new SyncArgsError(`Invalid check filename ${JSON.stringify(checkFilename)}`);
  }
  if (resync && input.checkAccess === true) {
    throw new SyncArgsError(
      '--check-access cannot be combined with --resync: on a vault that has never been synced, ' +
        'the marker does not exist remotely yet and bisync aborts before the resync can seed it. ' +
        'Run the resync without it; every subsequent run then uses it.',
    );
  }
  const checkAccess = resync ? false : input.checkAccess !== false;

  const maxDeletePercent = input.maxDeletePercent ?? DEFAULT_MAX_DELETE_PERCENT;
  if (!Number.isInteger(maxDeletePercent) || maxDeletePercent < 0 || maxDeletePercent > 100) {
    throw new SyncArgsError(
      `maxDeletePercent ${String(maxDeletePercent)} must be an integer percentage 0–100 — bisync ` +
        'reads --max-delete as a PERCENT, not a file count.',
    );
  }

  const args = [
    'bisync',
    input.localPath,
    input.remoteFs,
    // Empty value = no config file at all; every remote comes from RCLONE_CONFIG_* (ADR-0010).
    '--config=',
    '--workdir',
    input.workdir,
    // ── ADR-0005: never guess a winner, keep both copies ──
    '--conflict-resolve',
    'none',
    '--conflict-loser',
    'num',
    '--conflict-suffix',
    CONFLICT_SUFFIX,
    '--max-delete',
    String(maxDeletePercent),
    '--create-empty-src-dirs',
    // A bisync lock is written with an expiry of `--max-lock` from now (renewed while the run is
    // alive). The default is "never": a run killed mid-flight — an installer replacing the app, a
    // reboot — left a lock that expired in the year 2226 and blocked every later run of that pair
    // with `prior lock file found` (PRIMARY_SHARE ⇄ NAS, 2026-11-06 → 2026-11-10). 2m is rclone's
    // minimum. A live run renews it, so this never lets two runs overlap.
    '--max-lock',
    '2m',
  ];

  if (resync) {
    args.push('--resync', '--resync-mode', input.resyncMode ?? 'path1');
  } else {
    if (checkAccess) args.push('--check-access', '--check-filename', checkFilename);
    if (input.resilient !== false) args.push('--resilient');
    if (input.recover !== false) args.push('--recover');
  }
  if (input.dryRun === true) args.push('--dry-run');

  args.push(...excludeArgs(mergeExcludes(input.excludes, checkFilename)));
  args.push(...bwArgs(input.bandwidthKiBps));
  args.push(...transferArgs(input.transfers));
  args.push(...observabilityArgs(input));
  args.push(...screenExtraArgs(input.extraArgs));

  // Belt and braces. `--max-transfer` is already in FORBIDDEN_EXTRA_FLAGS, but this argv is the
  // last point before a two-way pair's baseline is at stake, and the failure is silent-ish: the run
  // ends with "Bisync aborted. Must run --resync to recover." So assert on the finished array, not
  // just on the inputs — a future option or code path that reintroduces the flag fails here.
  for (const arg of args) {
    const flag = arg.startsWith('--') ? (arg.split('=')[0] ?? arg) : arg;
    if (BISYNC_FORBIDDEN_FLAGS.has(flag)) {
      throw new SyncArgsError(
        `Refusing to run bisync with ${flag}: it raises a bisync *critical* error, which leaves ` +
          'the pair demanding a --resync (verified, rclone v1.74.4). Byte-budgeted staging is ' +
          'available on backup-mode pairs only.',
      );
    }
  }
  return args;
}

/**
 * `rclone mkdir <remote>:<path>` — the pre-flight before a `--resync`.
 *
 * bisync refuses to run when the Path2 directory does not exist yet: on a vault that has never held
 * this pair it aborts with `error reading source root directory: directory not found` →
 * `Bisync critical error` → exit 7 (verified). `mkdir` is idempotent, so this runs unconditionally
 * before a resync rather than being conditional on a listing.
 */
export function buildMkdirArgs(remoteFs: string, input: CommonArgsInput): string[] {
  assertRemoteFs(remoteFs);
  return [
    'mkdir',
    remoteFs,
    '--config=',
    // Bound the worst case. Without these rclone's defaults apply (`--contimeout 1m`,
    // `--timeout 5m`, `--retries 3`), so a pre-flight against a wedged/unreachable bridge could
    // live for many minutes and stall the daemon's shutdown budget.
    '--contimeout',
    '20s',
    '--timeout',
    '60s',
    '--retries',
    '1',
    ...observabilityArgs({ ...input, statsIntervalMs: 5_000 }),
  ];
}

/**
 * Full argv (excluding the binary) for a `mode: 'backup'` run: one-way local→vault with every
 * would-be deletion moved into the vault's dated trash prefix instead of being destroyed.
 */
export function buildBackupArgs(input: BackupArgsInput): string[] {
  assertLocalPath(input.localPath);
  const subpath = normaliseSubpath(input.remoteSubpath);
  const dest = `${input.remoteName}:${subpath}`;
  assertRemoteFs(dest);
  const backupDir = backupDirFor(
    input.remoteName,
    subpath,
    input.trashDate ?? trashDateFor(),
    input.trashRoot ?? '',
  );

  const args = [
    'sync',
    input.localPath,
    dest,
    '--config=',
    // Nothing is ever hard-deleted in backup mode: a delete becomes a move into the trash prefix.
    '--backup-dir',
    backupDir,
    '--create-empty-src-dirs',
  ];

  if (input.maxDeleteFiles !== undefined) {
    if (!Number.isInteger(input.maxDeleteFiles) || input.maxDeleteFiles < 0) {
      throw new SyncArgsError(
        `maxDeleteFiles ${String(input.maxDeleteFiles)} must be a non-negative integer (a COUNT — ` +
          'plain `rclone sync` semantics, unlike bisync where --max-delete is a percentage).',
      );
    }
    args.push('--max-delete', String(input.maxDeleteFiles));
  }
  if (input.maxTransferBytes !== undefined) {
    if (!Number.isInteger(input.maxTransferBytes) || input.maxTransferBytes <= 0) {
      throw new SyncArgsError(
        `maxTransferBytes ${String(input.maxTransferBytes)} must be a positive integer (bytes).`,
      );
    }
    args.push('--max-transfer', String(input.maxTransferBytes), '--cutoff-mode', QUOTA_CUTOFF_MODE);
  }
  if (input.dryRun === true) args.push('--dry-run');

  args.push(...excludeArgs(mergeExcludes(input.excludes)));
  args.push(...bwArgs(input.bandwidthKiBps));
  args.push(...transferArgs(input.transfers));
  args.push(...observabilityArgs(input));
  args.push(...screenExtraArgs(input.extraArgs));
  return args;
}
