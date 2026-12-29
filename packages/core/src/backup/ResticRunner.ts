/**
 * Driving `restic` — argv construction, the `--json` protocol, and a one-shot supervised run.
 *
 * Lifted from `ops/seed-machine-backup.mjs`, the interim runner that already proves this
 * invocation against the real Scramble account. Everything externally-observable below was
 * **verified live against restic 0.19.1 on Windows, 2026-08-16**; the surprises are called out at
 * the point they bite.
 *
 * ## Why the repository is `rclone:scramble:…` and carries no crypt layer
 *
 * restic already encrypts content, metadata, trees and file names, and addresses every object by
 * SHA-256. Wrapping it in `rclone crypt` would double the path length and turn a password rotation
 * into a full re-upload for no gain — so a machine repo sits on the plain bridge remote and
 * Scramble Cloud's own E2E encryption is the outer layer (the `encryption: 'scramble'` reasoning of
 * ADR-0014, applied to a repository instead of a vault).
 *
 * restic's `rclone:` backend spawns **rclone as its own child**, inheriting this process's
 * environment — which is exactly why the bridge remote can be handed over as `RCLONE_CONFIG_*`
 * variables with no `rclone.conf` anywhere, the same rule as every other rclone invocation in this
 * codebase (ADR-0002/0003).
 *
 * ## Four things that are not guessable from the documentation
 *
 * 1. **Without `RESTIC_PROGRESS_FPS` there are NO `status` messages at all.** restic only emits
 *    periodic progress when stdout is a terminal; a daemon-spawned child never is, so `--json`
 *    yields exactly one line — the final summary — and a GUI would sit at 0 % for hours. Verified:
 *    the same `backup` printed only `{"message_type":"summary",…}` until `RESTIC_PROGRESS_FPS` was
 *    set. {@link buildResticEnv} therefore always sets it.
 * 2. **Exit 3 means a snapshot WAS created**, with some source files unread. It is the ordinary
 *    outcome of a non-elevated Windows run, not a failure — treating it as one would park a machine
 *    that is backing itself up correctly.
 * 3. **`--use-fs-snapshot` without elevation is FATAL, not a warning.** Verified:
 *    `{"message_type":"exit_error","code":1,"message":"VSS error: The caller does not have
 *    sufficient backup privileges or is not an administrator: E_ACCESSDENIED"}` — no snapshot, no
 *    fallback. So the flag is a decision the caller must make *before* spawning, and a VSS-less run
 *    is tagged {@link NO_VSS_TAG} instead (see {@link buildBackupArgs}).
 * 4. **A hard kill leaves the repository lock behind.** restic removes its lock on SIGINT/SIGTERM
 *    but not on SIGKILL/TerminateProcess, and the next run then fails with exit 11 until the stale
 *    lock ages out. That is why {@link DEFAULT_STOP_GRACE_MS} is far longer than the sync engine's
 *    5 s, and why {@link buildUnlockArgs} exists.
 *
 * ## What an interrupted run costs: nothing
 *
 * restic commits no snapshot when killed, but every pack it uploaded stays in the repo and is
 * indexed — the next run re-walks the tree, finds them, and sends only what is new. That is what
 * makes "stop at the budget, resume tomorrow" safe, and it is also why pausing while travelling on
 * mobile data is free. It is equally why **nothing can be restored until a run completes**: bytes
 * uploaded are not a restore point.
 */

import { spawn } from 'node:child_process';
import { constants as osConstants, getPriority, setPriority } from 'node:os';
import type { ChildProcess } from 'node:child_process';
import { basename, dirname } from 'node:path';
import {
  DEFAULT_BASE_REMOTE_NAME,
  baseRemoteEnv,
  type BaseRemoteInput,
} from '../transport/RcloneRemotes.js';
import {
  MachineBackupError,
  NO_VSS_TAG,
  UNREADABLE_SAMPLE_LIMIT,
  detectSystemDrive,
  isDriveRoot,
  mergeMachineExcludes,
  normaliseRepoPath,
  normaliseSourcePath,
  sourcePathsOverlap,
  type BackupRetention,
  type MachineBackupPhase,
  type MachineBackupProgress,
  type MachineBackupStopReason,
  type MachineOs,
  type RestorePoint,
} from './types.js';

/** Longest single line buffered before it is force-flushed. Mirrors `sync/runner.ts`. */
const MAX_LINE_CHARS = 16_384;

/** How many recent output lines a run keeps for its failure message. */
export const LOG_TAIL_LINES = 120;

const IS_WINDOWS = process.platform === 'win32';

/**
 * Grace between the polite stop and the kill — six times the sync engine's, deliberately.
 *
 * restic answers an interrupt by finishing the pack in flight and **removing its repository lock**.
 * Killed before that, it leaves the lock behind and the next run exits 11 until the lock ages out —
 * turning a free pause into a backup that silently does not happen tomorrow. Over a saturated
 * single-core bridge that cleanup is not instant, so the grace is generous.
 */
export const DEFAULT_STOP_GRACE_MS = 30_000;

/** Status frames per second. One is plenty for a GUI and costs nothing to parse. */
export const DEFAULT_PROGRESS_FPS = 1;

// ── the --json protocol ───────────────────────────────────────────────────────────────────────

/**
 * One decoded line of restic's `--json` stream.
 *
 * `other` exists rather than a throw because restic adds message types between releases
 * (`verbose_status`, `scan_finished`, …) and an unknown one must never end a running backup.
 */
export type ResticMessage =
  | {
      type: 'status';
      /** 0–1. */
      percentDone?: number;
      totalFiles?: number;
      filesDone?: number;
      totalBytes?: number;
      bytesDone?: number;
      currentFiles?: string[];
      secondsRemaining?: number;
      errorCount?: number;
      /**
       * `restore --json`'s own counters. Verified live (0.19.1): a restore reports
       * `files_restored`/`bytes_restored` where a backup reports `files_done`/`bytes_done`, so a
       * reader that only knows the backup names sits at zero for the whole run. Both are decoded
       * here rather than in a second parser — it is one stream format with two dialects.
       */
      filesRestored?: number;
      bytesRestored?: number;
    }
  | { type: 'error'; message: string; during?: string; item?: string }
  | {
      type: 'summary';
      /** Absent when nothing was committed (e.g. `--skip-if-unchanged` found no change). */
      snapshotId?: string;
      /** Bytes actually written to the repository — the closest restic gets to "uploaded". */
      dataAddedPacked?: number;
      dataAdded?: number;
      totalFilesProcessed?: number;
      totalBytesProcessed?: number;
      /** `restore --json`'s summary dialect — see the note on the status arm above. */
      totalFiles?: number;
      totalBytes?: number;
      filesRestored?: number;
      bytesRestored?: number;
      /** Entries the target already held identically, so restic left them alone. */
      filesSkipped?: number;
      bytesSkipped?: number;
    }
  /** restic's own final verdict, carrying the same code it exits with. */
  | { type: 'exit-error'; code: number; message: string }
  | { type: 'other'; messageType: string };

/**
 * Decode one line of restic output, or `undefined` when it is not a JSON message.
 *
 * Non-JSON lines are ordinary: restic writes plain warnings to stderr even in `--json` mode
 * (`… does not exist, skipping`, verified). They belong in the log tail, not in the parser.
 */
export function parseResticMessage(line: string): ResticMessage | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0 || !trimmed.startsWith('{')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  const messageType = raw['message_type'];
  if (typeof messageType !== 'string') return undefined;

  switch (messageType) {
    case 'status':
      return {
        type: 'status',
        ...num(raw['percent_done'], 'percentDone'),
        ...num(raw['total_files'], 'totalFiles'),
        ...num(raw['files_done'], 'filesDone'),
        ...num(raw['total_bytes'], 'totalBytes'),
        ...num(raw['bytes_done'], 'bytesDone'),
        ...num(raw['seconds_remaining'], 'secondsRemaining'),
        ...num(raw['error_count'], 'errorCount'),
        ...num(raw['files_restored'], 'filesRestored'),
        ...num(raw['bytes_restored'], 'bytesRestored'),
        ...(Array.isArray(raw['current_files'])
          ? { currentFiles: raw['current_files'].filter((f): f is string => typeof f === 'string') }
          : {}),
      };
    case 'error': {
      const err = raw['error'];
      const message = isRecord(err) && typeof err['message'] === 'string' ? err['message'] : 'restic error';
      return {
        type: 'error',
        message,
        ...(typeof raw['during'] === 'string' ? { during: raw['during'] } : {}),
        ...(typeof raw['item'] === 'string' ? { item: raw['item'] } : {}),
      };
    }
    case 'summary':
      return {
        type: 'summary',
        ...(typeof raw['snapshot_id'] === 'string' ? { snapshotId: raw['snapshot_id'] } : {}),
        ...num(raw['data_added_packed'], 'dataAddedPacked'),
        ...num(raw['data_added'], 'dataAdded'),
        ...num(raw['total_files_processed'], 'totalFilesProcessed'),
        ...num(raw['total_bytes_processed'], 'totalBytesProcessed'),
        ...num(raw['total_files'], 'totalFiles'),
        ...num(raw['total_bytes'], 'totalBytes'),
        ...num(raw['files_restored'], 'filesRestored'),
        ...num(raw['bytes_restored'], 'bytesRestored'),
        ...num(raw['files_skipped'], 'filesSkipped'),
        ...num(raw['bytes_skipped'], 'bytesSkipped'),
      };
    case 'exit_error':
      return {
        type: 'exit-error',
        code: typeof raw['code'] === 'number' ? raw['code'] : 1,
        message: typeof raw['message'] === 'string' ? raw['message'] : 'restic failed',
      };
    default:
      return { type: 'other', messageType };
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * `{ key: value }` when `value` is a finite number, otherwise `{}`.
 *
 * Spread rather than assigned because `exactOptionalPropertyTypes` distinguishes "absent" from
 * "present and undefined", and restic omits every zero/empty field from its JSON.
 */
function num<K extends string>(value: unknown, key: K): { [P in K]?: number } {
  if (typeof value !== 'number' || !Number.isFinite(value)) return {};
  return { [key]: value } as { [P in K]?: number };
}

// ── the environment ───────────────────────────────────────────────────────────────────────────

/** `rclone:scramble:machine-backups/workstation-windows` — restic's repository string via the bridge. */
export function resticRepositorySpec(baseRemote: string, repoPath: string): string {
  return `rclone:${baseRemote}:${normaliseRepoPath(repoPath)}`;
}

export interface ResticEnvInput {
  /** Repository path inside the Scramble remote, e.g. `machine-backups/workstation-windows`. */
  repoPath: string;
  /**
   * Absolute path to the file holding the repository passphrase.
   *
   * A **path**, never the passphrase: `RESTIC_PASSWORD` would put the secret in this process's
   * environment where every child (including the rclone one restic spawns) inherits it, and on
   * Linux `/proc/<pid>/environ` is readable by the user. The file is the least-bad option §3 of the
   * feature spec asks for, and it is never read by this code.
   */
  passwordFile: string;
  /** The bridge remote this repository lives on. */
  bridge: BaseRemoteInput;
  /** Base remote name. Default {@link DEFAULT_BASE_REMOTE_NAME}. */
  baseRemoteName?: string;
  /** restic's local cache. Omit for restic's own default. */
  cacheDir?: string;
  /** Status frames per second. Default {@link DEFAULT_PROGRESS_FPS}; see the module docs. */
  progressFps?: number;
  /**
   * Absolute path to the rclone binary. Its **directory** is prepended to `PATH` rather than passed
   * as `-o rclone.program`, because restic word-splits that option shell-style and a Windows path
   * with a space in it would be parsed as two arguments.
   */
  rclonePath?: string;
  /** Environment to inherit from; defaults to `process.env`. */
  base?: NodeJS.ProcessEnv;
}

/**
 * The complete child environment for a restic invocation.
 *
 * **Every inherited `RESTIC_*` and `RCLONE_*` variable is dropped**, for one reason each and both
 * of them serious: an ambient `RESTIC_REPOSITORY`/`RESTIC_PASSWORD` from the user's shell would
 * silently point the run at a different repository or defeat the password-file rule, and an ambient
 * `RCLONE_CONFIG*` would redefine the remote underneath us. The daemon must be the sole author of
 * both tools' view of the world.
 *
 * The result contains the **obscured bridge password** — never log it, never spread it into an
 * error message, never persist it.
 */
export function buildResticEnv(input: ResticEnvInput): Record<string, string> {
  const baseRemote = input.baseRemoteName ?? DEFAULT_BASE_REMOTE_NAME;
  if (!isAbsolutePath(input.passwordFile)) {
    throw new MachineBackupError(
      'passwordFile',
      `RESTIC_PASSWORD_FILE must be an absolute path, got ${JSON.stringify(input.passwordFile)}. ` +
        `A relative one resolves against whatever directory the daemon started in — and a run that ` +
        `cannot find its password file fails with exit 12, which reads as "wrong passphrase".`,
    );
  }
  const fps = input.progressFps ?? DEFAULT_PROGRESS_FPS;
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new MachineBackupError('progressFps', 'progressFps must be a positive number.');
  }

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.base ?? process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith('RCLONE_') || upper.startsWith('RESTIC_')) continue;
    env[key] = value;
  }

  if (input.rclonePath !== undefined && input.rclonePath.trim().length > 0) {
    prependToPath(env, dirname(input.rclonePath));
  }

  return {
    ...env,
    ...baseRemoteEnv(baseRemote, input.bridge),
    RESTIC_REPOSITORY: resticRepositorySpec(baseRemote, input.repoPath),
    RESTIC_PASSWORD_FILE: input.passwordFile,
    // Without this restic emits no progress at all off a terminal — see the module docs.
    RESTIC_PROGRESS_FPS: String(fps),
    ...(input.cacheDir !== undefined && input.cacheDir.length > 0
      ? { RESTIC_CACHE_DIR: input.cacheDir }
      : {}),
  };
}

/** Windows environment keys are case-insensitive; find the real `PATH` key before rewriting it. */
function prependToPath(env: Record<string, string>, dir: string): void {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const separator = IS_WINDOWS ? ';' : ':';
  const current = env[key];
  env[key] = current === undefined || current.length === 0 ? dir : `${dir}${separator}${current}`;
}

function isAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\'))
  );
}

// ── argv ──────────────────────────────────────────────────────────────────────────────────────

export interface ResticBackupArgsInput {
  sourcePaths: readonly string[];
  os: MachineOs;
  /** The machine's own extra patterns; the mandatory ones are folded in here, not by the caller. */
  excludes?: readonly string[];
  /** Excluded when known — backing up the cache of this very repository is circular. */
  resticCacheDir?: string;
  /**
   * `%SystemDrive%` (`C:`). Gates the Windows profile-junction excludes to the volume they are
   * actually junctions on — see {@link MachineExcludeInput.systemDrive}. Defaults to this process's
   * own system drive, which is correct because a machine backs ITSELF up; pass it explicitly only
   * when building an argv for a different machine (or in a test).
   */
  systemDrive?: string;
  /**
   * Extra tags, e.g. `seed`. **{@link NO_VSS_TAG} is rejected**: it is derived from
   * {@link useFsSnapshot} so nothing can label a VSS-less run as a complete one.
   */
  tags?: readonly string[];
  /**
   * Take a Windows VSS snapshot. **Requires elevation, and fails the whole run without it** — see
   * the module docs. When false (or on any non-Windows machine) nothing is lost except the locked
   * files, and the snapshot is tagged {@link NO_VSS_TAG} to say so.
   */
  useFsSnapshot?: boolean;
  /** Hostname stamped into the snapshot — the OWNER machine (see `MachineBackupExecutor`). */
  host?: string;
  /** Default true: an unchanged tree adds no snapshot, so retention is not spent on duplicates. */
  skipIfUnchanged?: boolean;
  /** Do not cross filesystem boundaries. Off by default; a whole-machine backup usually wants all. */
  oneFileSystem?: boolean;
  dryRun?: boolean;
  /**
   * KiB/s ceiling. Omit — Laurenz's decision is **no rate limit**: run at full speed and stop when
   * the account's allowance figure hits the reserve. Rate-limiting to fit a 24 h window only works
   * if the machine stays on for 24 h, and a laptop does not.
   */
  limitUploadKiBps?: number;
}

/**
 * How many uploads restic has in flight at once. **Must stay below what the bridge reads at once (4).**
 *
 * restic hands all of them to `rclone serve restic` through ONE HTTP/2 pipe whose receive window is
 * shared by every stream on it. scramble-cli 0.0.24 was seen reading four large uploads and leaving the
 * fifth alone (a Linux server, 2026-12-29: four half-sent bodies waiting for data, one with 4 MB unsent, the
 * bridge idle). With restic's own default of 5 that fifth stream uses up the shared window, the four
 * running ones get no more data, none finishes, no slot is freed: a deadlock until the uploads time out
 * after 5 minutes, then the same again. Reproduced against a stand-in server that reads 4 at a time:
 * 5 connections hang, 4 and 3 finish.
 *
 * 3 rather than 4 leaves room for one other upload through the same bridge (folder sync, the mount).
 * With 4, that one upload blocks restic until it is done (44 s against 25 s in the same test).
 */
export const RESTIC_UPLOAD_CONNECTIONS = 3;

const UPLOAD_CONNECTION_ARGS = ['-o', `rclone.connections=${String(RESTIC_UPLOAD_CONNECTIONS)}`] as const;

/** Full argv (excluding the binary) for one `restic backup`. */
export function buildBackupArgs(input: ResticBackupArgsInput): string[] {
  const sources = normaliseSources(input.sourcePaths);
  const useFsSnapshot = input.useFsSnapshot === true;
  if (useFsSnapshot && input.os !== 'windows') {
    throw new MachineBackupError(
      'useFsSnapshot',
      `--use-fs-snapshot is Windows-only (VSS); this machine is ${JSON.stringify(input.os)}. ` +
        `restic exits 1 on it rather than ignoring it, so the run would never start.`,
    );
  }

  const tags = normaliseTags(input.tags);
  // Derived, never accepted from a caller: a snapshot missing every locked system file must not be
  // mistakable for a restorable Windows a year from now.
  //
  // **Windows only.** VSS is a Windows facility and the tag means "the files Windows held open are
  // absent". On Linux or macOS there is no VSS, nothing is being skipped for the want of it, and
  // the tag is not merely noise — clients render it as a warning that the snapshot cannot rebuild a
  // working system. Found live 2026-09-07 the moment the new Backups screen put every machine side
  // by side: homeserver, a Linux box backing itself up perfectly well, carried a `no VSS` badge on all
  // nine of its restore points.
  if (!useFsSnapshot && input.os === 'windows') {
    tags.push(NO_VSS_TAG);
  }

  // Defaulted here rather than in `mergeMachineExcludes`, so that function stays pure and a caller
  // building an argv for ANOTHER machine cannot silently inherit this process's system drive.
  const systemDrive = input.systemDrive ?? detectSystemDrive();
  const excludes = mergeMachineExcludes({
    sourcePaths: sources,
    os: input.os,
    ...(input.excludes !== undefined ? { excludes: input.excludes } : {}),
    ...(input.resticCacheDir !== undefined ? { resticCacheDir: input.resticCacheDir } : {}),
    ...(systemDrive !== undefined ? { systemDrive } : {}),
  });

  const args = ['backup', ...sources, '--json', ...UPLOAD_CONNECTION_ARGS];
  if (input.host !== undefined) args.push('--host', assertHost(input.host));
  if (useFsSnapshot) args.push('--use-fs-snapshot');
  // A dehydrated cloud placeholder (OneDrive Files On-Demand, iCloud Photos, Google Drive
  // streaming) reports its FULL size while occupying almost no disk, and READING one makes the OS
  // download it. Without this flag a whole-machine backup therefore: (1) sizes the machine wrongly
  // — measured on Workstation 2026-08-27, 945 GiB claimed against 726 GiB genuinely used, the ~225 GiB
  // difference being `Pictures\iCloud Photos` alone, which also inflated "days of allowance" by
  // ~30 %; and far worse (2) silently HYDRATES those files, pulling hundreds of GB down from
  // Apple/Microsoft and pushing them straight back up through the daily upload allowance —
  // spending a scarce, shared 70 GB/day budget re-uploading data the machine never actually held.
  //
  // **WINDOWS ONLY, and this gate is load-bearing.** The flag was originally pushed unconditionally
  // under a comment claiming "every platform that has such files". That was wrong twice over: the
  // placeholder mechanism it detects is a Windows file attribute (`RECALL_ON_DATA_ACCESS`), and the
  // flag does not exist at all on the restic homeserver runs (0.18.1 — verified 2026-09-07:
  // `restic backup --help` does not list it). An unknown flag is rejected during argv parsing, so
  // restic exits 1 before emitting a single `--json` line; `classifyResticExit` then falls through
  // to its default arm and every Linux and NAS run reports the generic "The backup failed." for
  // ever. It stayed latent only because the reference install's deployed `dist` predated the change — which means
  // the very act of shipping the next build there would have broken both of those machines.
  if (input.os === 'windows') args.push('--exclude-cloud-files');
  if (input.oneFileSystem === true) args.push('--one-file-system');
  if (input.skipIfUnchanged !== false) args.push('--skip-if-unchanged');
  if (input.dryRun === true) args.push('--dry-run');
  if (input.limitUploadKiBps !== undefined) {
    if (!Number.isInteger(input.limitUploadKiBps) || input.limitUploadKiBps <= 0) {
      throw new MachineBackupError(
        'limitUploadKiBps',
        `limitUploadKiBps ${String(input.limitUploadKiBps)} must be a positive integer (KiB/s).`,
      );
    }
    args.push('--limit-upload', String(input.limitUploadKiBps));
  }
  for (const tag of tags) args.push('--tag', tag);
  for (const pattern of excludes) args.push('--exclude', pattern);
  return args;
}

export interface ResticImageArgsInput {
  /** A partition device node, e.g. `/dev/sda1`. */
  device: string;
  /** The disk the partition belongs to, e.g. `sda`. */
  disk: string;
  partition: number;
  host?: string;
  runId?: string;
  /** Argv prefix for the reader command, e.g. an elevation wrapper. Empty by default. */
  prefix?: readonly string[];
}

/**
 * Full argv for `restic backup` reading ONE partition's raw bytes through restic's own
 * `--stdin-from-command`.
 *
 * The reader is `nice -n 19 cat <device>` behind a caller-chosen prefix (the daemon passes its
 * elevation wrapper), and `--` fences that command off from restic's flags. Names are shape-checked
 * here because this is where text from `lsblk` becomes an argv entry AND a path inside the
 * snapshot: `.` and `..` are refused so an image can never be filed outside `disk-images/`.
 */
export function buildImageArgs(input: ResticImageArgsInput): string[] {
  const { device, disk, partition } = input;
  const plainName = (n: string): boolean => /^[A-Za-z0-9_.-]{1,64}$/.test(n) && n !== '.' && n !== '..';
  if (!/^\/dev\/[A-Za-z0-9_.-]{1,64}$/.test(device) || !plainName(basename(device))) {
    throw new MachineBackupError('device', `device ${JSON.stringify(device)} must be a /dev/ path such as /dev/sda1.`);
  }
  if (!plainName(disk)) {
    throw new MachineBackupError('disk', `disk ${JSON.stringify(disk)} must be a bare disk name such as sda.`);
  }
  if (!Number.isSafeInteger(partition) || partition < 1) {
    throw new MachineBackupError('partition', `partition ${String(partition)} must be a positive safe integer.`);
  }
  if (input.runId !== undefined && !/^[0-9a-f-]{8,64}$/.test(input.runId)) {
    throw new MachineBackupError('runId', `runId ${JSON.stringify(input.runId)} must be 8 to 64 hex digits or dashes.`);
  }
  const prefix = input.prefix ?? [];
  for (const entry of prefix) {
    if (!/^[A-Za-z0-9_.=\/-]{1,64}$/.test(entry)) {
      throw new MachineBackupError('prefix', `prefix entry ${JSON.stringify(entry)} is not a plain word of 1 to 64 characters.`);
    }
  }
  const args = [
    'backup',
    '--json',
    ...UPLOAD_CONNECTION_ARGS,
    '--stdin-from-command',
    '--stdin-filename',
    `disk-images/${disk}/${basename(device)}.img`,
    '--tag',
    'image',
    '--tag',
    `disk:${disk}`,
    '--tag',
    `part:${String(partition)}`,
  ];
  if (input.runId !== undefined) args.push('--tag', `run:${input.runId}`);
  if (input.host !== undefined) args.push('--host', assertHost(input.host));
  args.push('--', ...prefix, 'nice', '-n', '19', 'cat', device);
  return args;
}

export interface ResticForgetArgsInput {
  retention: BackupRetention;
  /** Restrict to one host — the OWNER machine, when a repo could ever hold more than one. */
  host?: string;
  /**
   * Reclaim space by rewriting packs. **Off by default and never in the same job as a backup.**
   *
   * `forget` only unlinks snapshots; `prune` rewrites pack files, which costs upload against the
   * same daily allowance the backup is pacing itself against — and a prune interleaved with a run
   * of failed nights is how the last good snapshot gets deleted.
   */
  prune?: boolean;
  dryRun?: boolean;
}

/**
 * Full argv for `restic forget` — the retention job, which is deliberately separate from the backup
 * run (spec §2: *"retention runs as a separate job, never inline"*).
 */
export function buildForgetArgs(input: ResticForgetArgsInput): string[] {
  const { keepDaily, keepWeekly } = input.retention;
  for (const [field, value] of [
    ['keepDaily', keepDaily],
    ['keepWeekly', keepWeekly],
  ] as const) {
    if (!Number.isInteger(value) || value < 0 || value > 3650) {
      throw new MachineBackupError(field, `${field} must be an integer between 0 and 3650.`);
    }
  }
  if (keepDaily + keepWeekly < 1) {
    throw new MachineBackupError(
      'retention',
      'A retention policy that keeps nothing would delete every restore point this machine has. ' +
        'Keep at least one daily or weekly snapshot.',
    );
  }

  const args = [
    'forget',
    '--json',
    '--keep-daily',
    String(keepDaily),
    '--keep-weekly',
    String(keepWeekly),
  ];
  if (input.host !== undefined) args.push('--host', assertHost(input.host));
  if (input.dryRun === true) args.push('--dry-run');
  if (input.prune === true) args.push('--prune');
  return args;
}

/**
 * Full argv for `restic init` — creating a machine's repository for the first time.
 *
 * Separate from the backup path on purpose: a repository is created **once**, from the passphrase
 * file, and initialising the wrong path produces an empty repository that reports "no restore
 * point" for a machine that may have a fortnight of them. So the caller proves the repository is
 * absent ({@link buildCatConfigArgs} exiting {@link RESTIC_EXIT.repoMissing}) before running this,
 * rather than letting a failed backup trigger it.
 */
export function buildInitArgs(): string[] {
  return ['init', '--json'];
}

/**
 * Full argv for `restic cat config` — the cheapest possible "does this repository exist and does my
 * passphrase open it".
 *
 * One small object fetch, and its exit code separates the three answers a first run needs to tell
 * apart: 0 (ready), {@link RESTIC_EXIT.repoMissing} (initialise it) and
 * {@link RESTIC_EXIT.wrongPassword} (do NOT initialise — that would create a second, empty
 * repository beside the real one).
 */
export function buildCatConfigArgs(): string[] {
  return ['cat', 'config'];
}

/**
 * Full argv for `restic snapshots` — the restore-point list behind the GUI's date picker.
 *
 * `tag` should always be {@link machineTagFor}`(machineId)` in production: without it, `--host`
 * alone cannot separate this machine's own snapshots from an unrelated one that merely happens to
 * share the same `--host` (the OWNER machine name — see {@link MACHINE_TAG_PREFIX}'s doc for the
 * live incident this caused).
 *
 * Semantics confirmed against the installed restic binary (0.19.1) rather than assumed: `--tag X`
 * is an "includes" filter, not an exact-set match — a snapshot carrying `[X, 'seed']` still matches
 * `--tag X` — and a snapshot without the tag at all (untagged, or tagged only with something else)
 * does not. See `backup.e2e.test.ts` for the live proof (a real repository, a real restic binary).
 */
export function buildSnapshotsArgs(input: { host?: string; latest?: number; tag?: string } = {}): string[] {
  const args = ['snapshots', '--json'];
  if (input.host !== undefined) args.push('--host', assertHost(input.host));
  if (input.tag !== undefined) args.push('--tag', assertSnapshotTag(input.tag));
  if (input.latest !== undefined) {
    if (!Number.isInteger(input.latest) || input.latest < 1) {
      throw new MachineBackupError('latest', 'latest must be a positive integer.');
    }
    args.push('--latest', String(input.latest));
  }
  return args;
}

/**
 * Full argv for `restic unlock` — recovery after a hard kill left the repository lock behind.
 *
 * `--remove-all` is opt-in because it removes locks belonging to **other, still-running** restic
 * processes too. On a repo written by exactly one daemon that is safe; on the NAS repo, where the
 * executor could in principle change, it is not something to do by default.
 */
export function buildUnlockArgs(input: { removeAll?: boolean } = {}): string[] {
  return input.removeAll === true ? ['unlock', '--remove-all'] : ['unlock'];
}

/** Decode the JSON array `restic snapshots --json` writes to stdout. */
export function parseRestorePoints(stdout: string): RestorePoint[] {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];

  const out: RestorePoint[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry['id'] === 'string' ? entry['id'] : undefined;
    const at = typeof entry['time'] === 'string' ? entry['time'] : undefined;
    if (id === undefined || at === undefined) continue;
    const tags = Array.isArray(entry['tags'])
      ? entry['tags'].filter((t): t is string => typeof t === 'string')
      : [];
    const summary = isRecord(entry['summary']) ? entry['summary'] : undefined;
    const shortId = typeof entry['short_id'] === 'string' ? entry['short_id'] : id.slice(0, 8);
    out.push({
      id,
      shortId,
      // Normalised so a client never has to parse restic's `+02:00` offsets to sort by date.
      at: new Date(at).toISOString(),
      host: typeof entry['hostname'] === 'string' ? entry['hostname'] : '',
      paths: Array.isArray(entry['paths'])
        ? entry['paths'].filter((p): p is string => typeof p === 'string')
        : [],
      tags,
      vssMissing: tags.includes(NO_VSS_TAG),
      ...(summary !== undefined ? num(summary['total_bytes_processed'], 'sizeBytes') : {}),
      ...(summary !== undefined ? num(summary['total_files_processed'], 'filesProcessed') : {}),
    });
  }
  // Newest first: the one reading that matters is "when could I go back to", and the newest restore
  // point is the answer to the red/green question.
  out.sort((a, b) => b.at.localeCompare(a.at));
  return out;
}

function normaliseSources(sourcePaths: readonly string[]): string[] {
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
    throw new MachineBackupError('sourcePaths', 'A machine backup needs at least one source path.');
  }
  const out: string[] = [];
  for (const raw of sourcePaths) {
    const path = normaliseSourcePath(raw);
    for (const other of out) {
      if (sourcePathsOverlap(path, other)) {
        throw new MachineBackupError(
          'sourcePaths',
          `Source paths ${JSON.stringify(path)} and ${JSON.stringify(other)} overlap — restic ` +
            `would walk the same tree twice for one snapshot.`,
        );
      }
    }
    // `resolve()` gives `C:\` for a drive root; restic takes either separator, and the `/` form is
    // what the live seed run used.
    out.push(isDriveRoot(path) ? path.replace(/\\/g, '/') : path);
  }
  return out;
}

function normaliseTags(tags: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of tags ?? []) {
    if (typeof raw !== 'string') throw new MachineBackupError('tags', 'Every tag must be a string.');
    const tag = raw.trim();
    if (tag.length === 0) continue;
    if (tag === NO_VSS_TAG) {
      throw new MachineBackupError(
        'tags',
        `The ${JSON.stringify(NO_VSS_TAG)} tag is derived from whether the run actually took a VSS ` +
          `snapshot; it cannot be set by a caller. Otherwise a snapshot missing every locked ` +
          `Windows system file could be labelled as a complete one.`,
      );
    }
    if (tag.includes(',')) {
      // restic splits `--tag a,b` into two tags, so a comma would silently create a tag nobody asked
      // for — and `forget --tag` matching would then never find the one that was intended.
      throw new MachineBackupError('tags', `Tag ${JSON.stringify(tag)} cannot contain a comma.`);
    }
    if (tag.includes('\0') || tag.length > 64) {
      throw new MachineBackupError('tags', `Tag ${JSON.stringify(tag)} is not a valid restic tag.`);
    }
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

function assertHost(host: string): string {
  const trimmed = typeof host === 'string' ? host.trim() : '';
  if (trimmed.length === 0 || trimmed.length > 253 || /[\u0000-\u001f\u007f,]/.test(trimmed)) {
    throw new MachineBackupError('host', `Invalid snapshot host ${JSON.stringify(host)}.`);
  }
  return trimmed;
}

/**
 * A comma inside a `snapshots --tag` value would silently turn one filter into an AND-list of two
 * (restic splits `--tag a,b` itself), which is precisely wrong for a value built by
 * `machineTagFor`: a machine id can never legitimately contain one, so a comma here means the
 * caller passed something other than a single machine tag.
 */
function assertSnapshotTag(tag: string): string {
  const trimmed = typeof tag === 'string' ? tag.trim() : '';
  if (trimmed.length === 0 || trimmed.length > 64 || /[\u0000-\u001f\u007f ,]/.test(trimmed)) {
    throw new MachineBackupError('tag', `Invalid snapshot tag filter ${JSON.stringify(tag)}.`);
  }
  return trimmed;
}

// ── exit codes ────────────────────────────────────────────────────────────────────────────────

/**
 * Why a run ended badly, in terms a client can branch on.
 *
 * `vss-denied` is separate from `fatal` because it has an obvious remedy nobody could guess from
 * the message: run without `--use-fs-snapshot` and accept a {@link NO_VSS_TAG} snapshot, or launch
 * the daemon elevated.
 */
export type ResticFailureKind =
  | 'vss-denied'
  | 'repo-missing'
  | 'repo-locked'
  | 'wrong-password'
  | 'fatal'
  | 'spawn-failed';

/** restic's documented exit codes (`restic backup --help`, verified 0.19.1). */
export const RESTIC_EXIT = {
  ok: 0,
  fatal: 1,
  /** A snapshot WAS created; some source data could not be read. Not a failure. */
  sourceUnreadable: 3,
  repoMissing: 10,
  repoLocked: 11,
  wrongPassword: 12,
} as const;

/** restic's VSS refusal, which arrives as a plain exit-1 fatal with this text. */
const VSS_DENIED_RE = /VSS error:.*(backup privileges|E_ACCESSDENIED)/i;

export interface ResticExitVerdict {
  ok: boolean;
  /** A snapshot was committed but some files could not be read (exit 3). */
  incomplete: boolean;
  failure?: ResticFailureKind;
  /** One line, already written for display. */
  message: string;
}

/**
 * Name why files could not be read, from what restic actually said — or say nothing specific.
 *
 * Only a cause that EVERY sampled message agrees on is stated. A mixed or unrecognised set gets the
 * neutral sentence, because the sample is capped and a confident cause drawn from some of the
 * messages would be a guess about the rest.
 */
export function describeUnreadableCause(samples: readonly string[] | undefined): string {
  const texts = samples ?? [];
  const permission = (t: string): boolean => /permission denied|operation not permitted|EACCES|EPERM/i.test(t);
  const readlink = (t: string): boolean => /readlink/i.test(t);
  if (texts.length > 0 && texts.every(permission)) return 'files the backup user has no permission to open';
  if (texts.length > 0 && texts.every(readlink)) {
    return 'symbolic links whose target the file system would not report (a mount that cannot answer readlink)';
  }
  return 'the paths are listed beside the count';
}

/**
 * Turn an exit code plus restic's own last words into a verdict.
 *
 * The important arm is exit 3: restic created the snapshot and merely warns that something was
 * unreadable — the ordinary outcome of a non-elevated Windows run. Failing it would park a machine
 * that is protecting itself correctly, every single night.
 */
export function classifyResticExit(input: {
  code: number | null;
  /** restic's `exit_error` message, when one was seen. */
  exitMessage?: string;
  spawnFailed?: boolean;
  /**
   * Which platform produced this exit, when the caller knows.
   *
   * Only exit 3 reads differently per OS, and it reads *wrongly* without this: on Windows the
   * unreadable files are the ones the system holds open and the remedy is an elevated VSS run,
   * while on Linux they are files the backup user may not open and VSS does not exist. Observed
   * live 2026-09-08 on a Linux machine, which was being told to "run elevated for a VSS snapshot".
   */
  os?: MachineOs;
  /**
   * Whether THIS run already took a VSS snapshot — i.e. it was already elevated.
   *
   * Without it, exit 3 tells an elevated run to "run elevated for a VSS snapshot", which is advice
   * it has already taken and cannot take again. Observed live 2026-09-21 on Workstation: the first
   * successful elevated run still ended with that line, so a snapshot that had just gone from 2,253
   * unreadable files to 170 read as though elevation had never happened. What remains at that point
   * is not lockable content at all — see {@link WINDOWS_PROFILE_UNREADABLE_PATHS}.
   */
  useFsSnapshot?: boolean;
  /**
   * restic's own words for the first few paths it could not read (the `error.message` of each
   * `error` line), so the verdict names the cause it actually saw instead of the one the platform
   * usually has. Observed live 2026-10-01: the NAS machine reported 3,095 unreadable files as "files
   * the backup user has no permission to open" for two weeks, when every one was a symlink the
   * Synology SFTP server could not answer `readlink` for (`incomplete metadata for <p>: readlink
   * <p>: no such file or directory`). A wrong cause is worse than none — nobody investigates a
   * permission problem that is a transport bug.
   */
  errorSamples?: readonly string[];
}): ResticExitVerdict {
  if (input.spawnFailed === true) {
    return { ok: false, incomplete: false, failure: 'spawn-failed', message: 'restic could not be started.' };
  }
  const detail = input.exitMessage?.trim();
  switch (input.code) {
    case RESTIC_EXIT.ok:
      return { ok: true, incomplete: false, message: 'Restore point created.' };
    case RESTIC_EXIT.sourceUnreadable: {
      const onWindows = input.os === 'windows' || input.os === undefined;
      return {
        ok: true,
        incomplete: true,
        message: !onWindows
          ? `Restore point created, but some files could not be read — ${describeUnreadableCause(input.errorSamples)}. ` +
            'Everything readable is in the restore point.'
          : input.useFsSnapshot === true
            ? 'Restore point created. A few paths could not be read even with a VSS snapshot — ' +
              'those are placeholders with no content behind them, not files being withheld. ' +
              'Everything real on this machine is in the restore point.'
            : 'Restore point created, but some files could not be read — on Windows that means the ' +
              'files the system holds open. Run elevated for a VSS snapshot to include them.',
      };
    }
    case RESTIC_EXIT.repoMissing:
      return {
        ok: false,
        incomplete: false,
        failure: 'repo-missing',
        message: 'The backup repository does not exist yet — initialise it before the first run.',
      };
    case RESTIC_EXIT.repoLocked:
      return {
        ok: false,
        incomplete: false,
        failure: 'repo-locked',
        message:
          'The backup repository is locked, usually by a previous run that was killed rather than ' +
          'stopped. It clears by itself; `restic unlock` clears it now.',
      };
    case RESTIC_EXIT.wrongPassword:
      return {
        ok: false,
        incomplete: false,
        failure: 'wrong-password',
        message: 'Wrong repository passphrase, or the password file could not be read.',
      };
    default:
      if (detail !== undefined && VSS_DENIED_RE.test(detail)) {
        return {
          ok: false,
          incomplete: false,
          failure: 'vss-denied',
          message:
            'A VSS snapshot needs administrator rights, and restic refuses to run without them ' +
            'rather than falling back. Either run elevated, or back up without VSS — that snapshot ' +
            'is tagged no-vss because it cannot restore a working Windows.',
        };
      }
      return {
        ok: false,
        incomplete: false,
        failure: 'fatal',
        message: detail !== undefined && detail.length > 0 ? detail : 'The backup failed.',
      };
  }
}

// ── the run ───────────────────────────────────────────────────────────────────────────────────

export interface ResticSpawnSpec {
  /** Path to the restic binary, or `'restic'` to resolve via PATH. */
  binary: string;
  args: string[];
  /** Complete child environment — contains the obscured bridge password. Never logged. */
  env: Record<string, string>;
  cwd?: string;
}

export interface ResticProcessOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
}

/** A restic process in flight. */
export interface ResticProcess {
  /** Resolves when the child has exited. Never rejects — a spawn failure comes back as an outcome. */
  readonly done: Promise<ResticProcessOutcome>;
  /** Interrupt, then kill after `graceMs`. Idempotent. A suspended child is woken first. */
  stop(graceMs?: number): void;
  /**
   * Freeze the child where it stands (`SIGSTOP`) — see {@link RESTIC_CAN_SUSPEND}. `false` when it
   * cannot be done: Windows, a child that has exited, or one already being stopped. Optional so a
   * test's fake spawner need not grow two methods it never exercises; absent means "cannot".
   */
  suspend?(): boolean;
  /** Wake a suspended child (`SIGCONT`). `false` when there was nothing to wake. */
  resume?(): boolean;
  readonly pid: number | null;
}

/**
 * Whether a running restic can be frozen and woken again on this platform.
 *
 * `SIGSTOP`/`SIGCONT` are the whole mechanism, and Windows has neither. Suspending is what lets a
 * run that was braked at the day's budget carry on tomorrow **from where it stood**: stopping it
 * commits no snapshot, so the next run has no parent and re-reads every byte already stored before
 * it reaches new data (7.7 h for 125 GB over sshfs, measured 2026-11-13 — past a few hundred GB the
 * re-read alone is longer than a day, and a 1.69 TB machine never finishes).
 *
 * restic is built to survive exactly this, because to it a suspension is a laptop going to sleep:
 * since 0.16 it re-takes its own repository lock when the refresh was missed (as long as nobody
 * removed it), and since 0.17 a backend request that failed across the gap is retried at least once
 * however much time has passed. Verified live against 0.18.1 — vault `DECISIONS.md` ADR-0019.
 *
 * Only restic is frozen. The rclone child it started for itself stays awake, so an upload caught in
 * flight is ended cleanly by rclone's own idle timeout and re-sent after the wake.
 */
export const RESTIC_CAN_SUSPEND = !IS_WINDOWS;

/**
 * Drop a backup's restic to below-normal priority (Windows: `BELOW_NORMAL_PRIORITY_CLASS`, POSIX:
 * nice 10). Best effort; returns whether it took.
 *
 * restic chunks, hashes and compresses on every core it can find. On a 16-thread laptop that held
 * the whole machine at 100 % CPU for minutes at a time, and the first casualty was the backup
 * itself: the desktop app's supervisor could not get an answer from the daemon within its health
 * window and killed it — and, on Windows, the running restic with it (observed 2026-11-13: 22
 * daemon restarts and not one finished run in an afternoon). A backup is the job that should yield:
 * at below-normal priority it still uses every core nobody else wants, and gives them up the moment
 * the daemon, the bridge or the person at the keyboard needs one.
 *
 * The rclone child restic starts for itself inherits this on Windows (a child of a below-normal
 * process starts below-normal) and on POSIX whenever it is started after this call; either way it
 * is the cheap half of the pair.
 */
export function runBelowNormalPriority(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    // Only ever DOWN. A daemon that itself runs at idle priority hands that to its children, and
    // "below normal" would be a step up from there (a higher number is a lower priority).
    if (getPriority(pid) < osConstants.priority.PRIORITY_BELOW_NORMAL) {
      setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    }
    return true;
  } catch {
    // Already gone, or not ours to change: the run goes on at whatever priority it has.
    return false;
  }
}

/** Injectable so the whole run pipeline is testable without spawning anything. */
export type ResticSpawn = (spec: ResticSpawnSpec, onLine: (line: string) => void) => ResticProcess;

/**
 * The real spawner.
 *
 * SIGINT rather than SIGTERM on POSIX: it is restic's documented interactive interrupt, and it is
 * what makes the child clean up its repository lock instead of leaving it for the next run to trip
 * over. Windows has neither, so the kill is unconditional — documented rather than silently
 * different, exactly as `sync/runner.ts` does it.
 */
export const spawnResticProcess: ResticSpawn = (spec, onLine) => {
  let child: ChildProcess | null = null;
  let stopping = false;
  let suspended = false;
  let killTimer: NodeJS.Timeout | null = null;
  let settle: (outcome: ResticProcessOutcome) => void = () => undefined;

  const done = new Promise<ResticProcessOutcome>((resolve) => {
    let settled = false;
    settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      resolve(outcome);
    };
  });

  try {
    child = spawn(spec.binary, spec.args, {
      env: spec.env,
      ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    settle({
      code: null,
      signal: null,
      spawnError: err instanceof Error ? err : new Error(String(err)),
    });
    return { done, stop: () => undefined, pid: null };
  }

  // A backup must never be the thing that makes the machine unusable — see `runBelowNormalPriority`.
  runBelowNormalPriority(child.pid);

  const emitter = lineEmitter(onLine);
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  // The JSON stream is on stdout; stderr carries plain warnings even in --json mode. Both are read
  // so neither can fill its pipe and block the child.
  child.stdout?.on('data', (chunk: string) => emitter.push(chunk));
  child.stderr?.on('data', (chunk: string) => emitter.push(chunk));

  child.on('error', (err) => {
    emitter.flush();
    settle({ code: null, signal: null, spawnError: err });
  });
  child.on('close', (code, signal) => {
    emitter.flush();
    settle({ code, signal });
  });

  return {
    done,
    pid: child.pid ?? null,
    stop(graceMs = DEFAULT_STOP_GRACE_MS) {
      if (stopping) return;
      stopping = true;
      const proc = child;
      if (proc === null || proc.exitCode !== null || proc.signalCode !== null) return;
      if (suspended) {
        // A stopped process acts on nothing but SIGKILL until it is continued, so the interrupt
        // below would sit undelivered for the whole grace period and the run would end in the hard
        // kill that leaves the repository lock behind. Woken first, it removes its lock and exits.
        suspended = false;
        try {
          proc.kill('SIGCONT');
        } catch {
          /* already gone */
        }
      }
      try {
        proc.kill(IS_WINDOWS ? 'SIGKILL' : 'SIGINT');
      } catch {
        /* already gone */
      }
      if (IS_WINDOWS) return;
      killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, graceMs);
      killTimer.unref?.();
    },
    suspend() {
      const proc = child;
      if (!RESTIC_CAN_SUSPEND || stopping) return false;
      if (proc === null || proc.exitCode !== null || proc.signalCode !== null) return false;
      if (suspended) return true;
      try {
        suspended = proc.kill('SIGSTOP');
      } catch {
        suspended = false;
      }
      return suspended;
    },
    resume() {
      const proc = child;
      if (!suspended || stopping) return false;
      if (proc === null || proc.exitCode !== null || proc.signalCode !== null) return false;
      try {
        if (!proc.kill('SIGCONT')) return false;
      } catch {
        return false;
      }
      suspended = false;
      return true;
    },
  };
};

/**
 * Splits a chunked byte stream into lines. Same shape as `sync/runner.ts`'s: chunk boundaries do not
 * respect line boundaries, and half a JSON object is a lost progress frame.
 */
function lineEmitter(onLine: (line: string) => void): { push(chunk: string): void; flush(): void } {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.length > 0) onLine(line);
        index = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_LINE_CHARS) {
        onLine(buffer);
        buffer = '';
      }
    },
    flush() {
      const rest = buffer.trim();
      buffer = '';
      if (rest.length > 0) onLine(rest);
    },
  };
}

export interface ResticBackupOutcome extends ResticExitVerdict {
  /** Present **only** when restic committed a snapshot. Bytes uploaded are not a restore point. */
  snapshotId?: string;
  /** `summary.data_added_packed` — bytes actually written to the repository. */
  uploadedBytes?: number;
  processedBytes?: number;
  processedFiles?: number;
  errors: number;
  /** Sample of paths that could not be read this run — see `MachineBackupProgress.unreadable`. */
  unreadable?: string[];
  /** Set when the run was stopped from outside. **Not a failure.** */
  stopped?: MachineBackupStopReason;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** restic said it could not create the VSS copy, so it read the live drive instead. */
  shadowCopyFailed?: true;
  /** Last lines of output, for a diagnostics view. Contains no secret — the env is never printed. */
  logTail: string[];
}

/** A backup in flight, and the handle the quota brake and the pause switch stop it with. */
export interface ResticBackupRun {
  readonly runId: string;
  readonly done: Promise<ResticBackupOutcome>;
  /**
   * Stop now. restic commits no snapshot, but every uploaded pack is kept and reused by the next
   * run — this is the pause mechanism, not a cancellation with a cost.
   */
  stop(reason: MachineBackupStopReason, graceMs?: number): void;
  /**
   * Freeze the run in place instead of stopping it — it keeps its place in the walk, which a stop
   * throws away. `false` when this platform or this child cannot be frozen; the caller then stops
   * the run as before. See {@link RESTIC_CAN_SUSPEND}.
   */
  suspend(): boolean;
  /** Let a suspended run carry on. `false` when it was not suspended or is no longer there. */
  resume(): boolean;
  /**
   * Why this run was asked to stop, once it was — `undefined` until then. A run that is on its way
   * out must be left alone: it is neither suspended nor woken again.
   */
  stopRequested(): MachineBackupStopReason | undefined;
  readonly pid: number | null;
}

export interface ResticRunnerOptions {
  /** Path to the restic binary, or `'restic'` to resolve via PATH. */
  binary: string;
  spawn?: ResticSpawn;
}

export interface ResticBackupOptions {
  machineId: string;
  runId: string;
  args: ResticBackupArgsInput;
  env: Record<string, string>;
  cwd?: string;
  onProgress?: (progress: MachineBackupProgress) => void;
  /**
   * Stops the run when it fires — the daemon's shutdown path wires its own signal in here so a
   * backup never outlives the process supervising it.
   */
  abortSignal?: AbortSignal;
}

/**
 * Runs `restic backup` and turns its `--json` stream into progress frames and one outcome.
 *
 * Deliberately **not** `SupervisedProcess`: that class keeps a long-lived service alive with health
 * checks and backoff. A backup is a one-shot that must report its exit faithfully and must never be
 * restarted automatically — an auto-restart after the quota brake fired would spend the very
 * allowance the brake was protecting.
 */
export class ResticRunner {
  readonly #binary: string;
  readonly #spawn: ResticSpawn;

  constructor(options: ResticRunnerOptions) {
    this.#binary = options.binary;
    this.#spawn = options.spawn ?? spawnResticProcess;
  }

  backup(options: ResticBackupOptions): ResticBackupRun {
    const args = buildBackupArgs(options.args);
    const logTail: string[] = [];
    let phase: MachineBackupPhase = 'scanning';
    let errors = 0;
    let exitMessage: string | undefined;
    let snapshotId: string | undefined;
    let uploadedBytes: number | undefined;
    let processedBytes: number | undefined;
    let processedFiles: number | undefined;
    let stopReason: MachineBackupStopReason | undefined;
    let filesDone = 0;
    let bytesDone = 0;
    const unreadable: string[] = [];
    const errorTexts: string[] = [];
    let shadowCopyFailed = false;

    const emit = (progress: MachineBackupProgress): void => {
      try {
        options.onProgress?.(progress);
      } catch {
        // A broken subscriber must never take down a run that is uploading fine.
      }
    };

    const onLine = (line: string): void => {
      if (logTail.length >= LOG_TAIL_LINES) logTail.shift();
      logTail.push(line);

      const message = parseResticMessage(line);
      if (message === undefined) return;
      switch (message.type) {
        case 'status': {
          // restic reports bytes only once it has something to report; until then the run is still
          // walking the tree, and calling that "uploading" would show a stalled 0 % for a long time
          // on a whole-partition scan.
          filesDone = message.filesDone ?? filesDone;
          bytesDone = message.bytesDone ?? bytesDone;
          phase = bytesDone > 0 ? 'uploading' : 'scanning';
          emit({
            machineId: options.machineId,
            runId: options.runId,
            phase,
            filesDone,
            bytesDone,
            errors,
            ...(message.totalFiles !== undefined ? { totalFiles: message.totalFiles } : {}),
            ...(message.totalBytes !== undefined ? { totalBytes: message.totalBytes } : {}),
            ...(message.percentDone !== undefined ? { percentDone: message.percentDone } : {}),
            ...(message.currentFiles?.[0] !== undefined ? { currentFile: message.currentFiles[0] } : {}),
            ...(message.secondsRemaining !== undefined ? { etaSeconds: message.secondsRemaining } : {}),
            ...(unreadable.length > 0 ? { unreadable: [...unreadable] } : {}),
          });
          return;
        }
        case 'error':
          errors += 1;
          // restic's own wording (fs_local_vss.go, 0.18.0 and 0.19.1). It then reads the live drive.
          if (message.message.startsWith('failed to create snapshot for [')) shadowCopyFailed = true;
          if (unreadable.length < UNREADABLE_SAMPLE_LIMIT) unreadable.push(message.item ?? message.message);
          if (errorTexts.length < UNREADABLE_SAMPLE_LIMIT) errorTexts.push(message.message);
          return;
        case 'summary':
          snapshotId = message.snapshotId ?? snapshotId;
          uploadedBytes = message.dataAddedPacked ?? uploadedBytes;
          processedBytes = message.totalBytesProcessed ?? processedBytes;
          processedFiles = message.totalFilesProcessed ?? processedFiles;
          return;
        case 'exit-error':
          exitMessage = message.message;
          return;
        default:
          return;
      }
    };

    const proc = this.#spawn(
      {
        binary: this.#binary,
        args,
        env: options.env,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      },
      onLine,
    );

    const stop = (reason: MachineBackupStopReason, graceMs?: number): void => {
      stopReason ??= reason;
      proc.stop(graceMs);
    };
    options.abortSignal?.addEventListener('abort', () => stop('shutdown'), { once: true });

    const done = proc.done.then((outcome): ResticBackupOutcome => {
      const exited = classifyResticExit({
        code: outcome.code,
        os: options.args.os,
        // So an already-elevated run is never told to "run elevated" — see the field's own doc.
        ...(options.args.useFsSnapshot !== undefined ? { useFsSnapshot: options.args.useFsSnapshot } : {}),
        ...(exitMessage !== undefined ? { exitMessage } : {}),
        ...(outcome.spawnError !== undefined ? { spawnFailed: true } : {}),
        errorSamples: errorTexts,
      });
      // A stop that lands after restic has already committed its snapshot LOST the race, and the
      // snapshot is real. Reporting such a run as "stopped" would hide a restore point that
      // genuinely exists — so the exit verdict wins whenever it says the run succeeded, and the
      // stop only decides the outcome when there was something to stop.
      const stoppedEarly = stopReason !== undefined && !exited.ok;
      const verdict =
        stoppedEarly && stopReason !== undefined
          ? {
              ok: false,
              incomplete: false,
              // Not a failure and not a fault: nothing was committed, but nothing was lost either.
              message: STOP_MESSAGES[stopReason],
            }
          : exited;
      return {
        ...verdict,
        errors,
        exitCode: outcome.code,
        signal: outcome.signal,
        logTail: [...logTail],
        ...(shadowCopyFailed ? { shadowCopyFailed } : {}),
        ...(stoppedEarly && stopReason !== undefined ? { stopped: stopReason } : {}),
        // Only carried through when restic actually committed one — a stopped run has none, and a
        // failed one must never look like it produced a restore point.
        ...(verdict.ok && snapshotId !== undefined ? { snapshotId } : {}),
        ...(uploadedBytes !== undefined ? { uploadedBytes } : {}),
        ...(processedBytes !== undefined ? { processedBytes } : {}),
        ...(processedFiles !== undefined ? { processedFiles } : {}),
        ...(unreadable.length > 0 ? { unreadable: [...unreadable] } : {}),
      };
    });

    return {
      runId: options.runId,
      done,
      stop,
      // Never after a stop was asked for: a run on its way out must not be frozen half-way there.
      suspend: () => stopReason === undefined && (proc.suspend?.() ?? false),
      resume: () => stopReason === undefined && (proc.resume?.() ?? false),
      stopRequested: () => stopReason,
      pid: proc.pid,
    };
  }
}

const STOP_MESSAGES: Record<MachineBackupStopReason, string> = {
  user: 'Stopped. Everything already uploaded is kept — the next run continues from here.',
  'quota-brake':
    "Paused: today's upload allowance is spent. Everything already uploaded is kept and the run " +
    'continues when the allowance resets.',
  paused: 'Paused. Everything already uploaded is kept — turning it back on continues from here.',
  shutdown: 'Stopped because the daemon is shutting down. Nothing uploaded is lost.',
};
