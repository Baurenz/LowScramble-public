/**
 * Typed shapes for the rclone rc API.
 *
 * Every field here was read off the **live** rclone v1.74.4 on 2026-07-22 (`rclone rc --loopback
 * rc/list`, plus real calls against a running `rclone rcd`), not from documentation.
 *
 * ## The finding that matters most
 *
 * `sync/bisync` **is** reachable over rc, and it **does** expose the ADR-0005 safety options —
 * `conflictResolve`, `conflictSuffix`, `conflictLoser`, `workdir`, `resync`, `resyncMode`,
 * `backupDir1`/`backupDir2`, `filtersFile`, `maxLock`, `resilient`, `recover`. There is therefore
 * **no need to fall back to CLI invocation for bisync**, and no risk of silently dropping the
 * safety flags by using rc.
 *
 * ## The trap that goes with it
 *
 * rc **silently ignores unknown bisync parameters** (verified: a call with `notAParam: true` and
 * otherwise-valid arguments succeeded and reported success). A typo in `conflictResolve` would
 * not error — it would just run bisync with rclone's defaults. That is precisely how ADR-0005's
 * "never guess a winner" guarantee could be lost without a single failing test, which is why
 * these parameters are modelled as types and built through {@link RcBisyncParams} rather than
 * assembled ad hoc.
 */

/** `core/version` */
export interface RcVersion {
  version: string;
  decomposed: number[];
  isGit: boolean;
  isBeta: boolean;
  os: string;
  osKernel: string;
  osVersion: string;
  osArch: string;
  arch: string;
  goVersion: string;
  linking: string;
  goTags: string;
}

/** One entry of `core/stats`'s `transferring` array. */
export interface RcTransferring {
  name: string;
  size: number;
  bytes: number;
  percentage?: number;
  speed?: number;
  speedAvg?: number;
  eta?: number | null;
  group?: string;
}

/** `core/stats` — the source for `SyncProgress` in the ipc contract. */
export interface RcCoreStats {
  bytes: number;
  totalBytes: number;
  checks: number;
  totalChecks: number;
  transfers: number;
  totalTransfers: number;
  deletes: number;
  deletedDirs: number;
  renames: number;
  listed: number;
  errors: number;
  fatalError: boolean;
  retryError: boolean;
  lastError?: string;
  /** `null` when rclone cannot estimate one — always handle that case. */
  eta: number | null;
  speed: number;
  elapsedTime: number;
  transferTime: number;
  /** Absent when nothing is in flight; rclone omits it rather than sending `[]`. */
  transferring?: RcTransferring[];
  checking?: string[];
}

/** `job/status`. `group` is returned but undocumented in `rc/list`'s help text. */
export interface RcJobStatus {
  id: number;
  /** rclone instance id — changes on every rcd restart; with `id` it uniquely names a job. */
  executeId: string;
  group?: string;
  finished: boolean;
  success: boolean;
  /** Empty string when there was no error. */
  error: string;
  startTime: string;
  endTime?: string;
  duration: number;
  /** The synchronous result the command would have returned. */
  output?: unknown;
  progress?: unknown;
}

/** `_async: true` response. */
export interface RcAsyncJob {
  jobid: number;
  executeId: string;
}

/** `job/list` */
export interface RcJobList {
  executeId: string;
  jobids: number[];
  runningIds: number[];
  finishedIds: number[];
}

/**
 * Per-call overrides of rclone's global options (the `main` option block), passed as `_config`.
 * Verified applied per-call via `options/local`.
 *
 * `BackupDir` is the one that matters for `mode: 'backup'`: `sync/sync` has **no** `backupDir`
 * parameter of its own — the only way to reach `--backup-dir` over rc is this block. Verified: a
 * `sync/sync` with `_config.BackupDir` moved the would-be-deleted file into the backup dir
 * instead of hard-deleting it.
 */
export interface RcConfigOverrides {
  /** `--backup-dir`. Required for `mode: 'backup'` so a local delete never hard-deletes remotely. */
  BackupDir?: string;
  Suffix?: string;
  SuffixKeepExtension?: boolean;
  DryRun?: boolean;
  Transfers?: number;
  Checkers?: number;
  /** e.g. `"1M"` / `"off"`. */
  BwLimit?: string;
  /** `-1` = unlimited. Bisync's own safety abort is separate and must NOT be bypassed. */
  MaxDelete?: number;
  UseJSONLog?: boolean;
  LogLevel?: 'DEBUG' | 'INFO' | 'NOTICE' | 'ERROR';
  IgnoreErrors?: boolean;
  CheckSum?: boolean;
  Metadata?: boolean;
  [option: string]: unknown;
}

/** Per-call filter overrides, passed as `_filter`. Verified applied per-call via `options/local`. */
export interface RcFilterOverrides {
  ExcludeRule?: string[];
  IncludeRule?: string[];
  FilterRule?: string[];
  ExcludeFrom?: string[];
  FilesFrom?: string[];
  MinSize?: number;
  MaxSize?: number;
  [option: string]: unknown;
}

/** The `_`-prefixed control parameters every rc command accepts. */
export interface RcCallOptions {
  /** Run as a job and return `{ jobid, executeId }` immediately. */
  _async?: boolean;
  /** Stats group name; `core/stats` can then be scoped to it. Defaults to `job/<id>`. */
  _group?: string;
  _config?: RcConfigOverrides;
  _filter?: RcFilterOverrides;
}

/** `sync/sync`, `sync/copy`, `sync/move`. */
export interface RcSyncParams extends RcCallOptions {
  srcFs: string;
  dstFs: string;
  createEmptySrcDirs?: boolean;
}

/** Action taken on the *loser* of a conflict — or on both files when there is no winner. */
export type RcConflictLoser = 'num' | 'pathname' | 'delete';

/**
 * How bisync resolves a file changed on both sides.
 *
 * **ADR-0005 mandates `'none'`.** With `'none'` + `conflictLoser: 'num'`, bisync renames BOTH
 * copies (`file.txt.conflict1`, `file.txt.conflict2`) and cross-copies them to the other side, so
 * both versions exist on both paths and the original name is gone — nothing is destroyed and the
 * user decides. Verified live: a file edited on both sides produced exactly that layout.
 */
export type RcConflictResolve =
  | 'none'
  | 'path1'
  | 'path2'
  | 'newer'
  | 'older'
  | 'larger'
  | 'smaller';

/** `sync/bisync`. Parameter names verified against `rclone rc --loopback rc/list`. */
export interface RcBisyncParams extends RcCallOptions {
  path1: string;
  path2: string;
  /** Baseline run. Required before the first real bisync, else rclone aborts. */
  resync?: boolean;
  resyncMode?: 'path1' | 'path2' | 'newer' | 'older' | 'larger' | 'smaller';
  /** ADR-0005: always `'none'`. */
  conflictResolve?: RcConflictResolve;
  conflictLoser?: RcConflictLoser;
  /** One suffix, or two comma-separated for path1/path2. */
  conflictSuffix?: string;
  /** Per-pair bisync working directory (listing state). */
  workdir?: string;
  backupDir1?: string;
  backupDir2?: string;
  dryRun?: boolean;
  checkAccess?: boolean;
  checkFilename?: string;
  checkSync?: 'true' | 'false' | 'only';
  compare?: string;
  createEmptySrcDirs?: boolean;
  removeEmptyDirs?: boolean;
  filtersFile?: string;
  ignoreListingChecksum?: boolean;
  downloadHash?: boolean;
  maxLock?: string;
  noCleanup?: boolean;
  noSlowHash?: boolean;
  slowHashSyncOnly?: boolean;
  /**
   * Bypasses bisync's `--max-delete` safety abort.
   *
   * **Never set this automatically.** ADR-0005 forbids passing `--force` through a bisync safety
   * abort without the user explicitly asking for it — the abort exists because bisync detected a
   * change large enough to look like data loss.
   */
  force?: boolean;
  /** Allows a later run to retry after minor errors instead of demanding a full `--resync`. */
  resilient?: boolean;
  recover?: boolean;
}

/** `sync/bisync` result (synchronous form, or `job/status.output` when `_async`). */
export interface RcBisyncResult {
  session: string;
  basePath: string;
  workDir: string;
  listing1: string;
  listing2: string;
  logFile: string;
  /** Full bisync log text, ANSI-coloured. The rc `error` string alone is uselessly terse. */
  output: string;
}
