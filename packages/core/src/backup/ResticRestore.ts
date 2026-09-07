/**
 * Reading a machine backup back out: browsing one restore point, and restoring files from it.
 *
 * The mirror image of `ResticRunner.ts`, and deliberately its own module — that one is already the
 * largest file in `core`, and everything here answers a different question ("what is in there, and
 * how do I get it back") from a different set of restic subcommands (`ls`, `restore`).
 *
 * ## The four things a live spike taught us that the documentation does not
 *
 * All four were measured against restic 0.19.1 and a real repository on 2026-09-07, because this
 * project does not build on assumptions about external tools (see `CLAUDE.md`).
 *
 * 1. **Paths inside a snapshot are NOT the paths that were backed up.** restic normalises a Windows
 *    source to a POSIX-shaped path with the drive letter as the first segment:
 *    `C:\Users\me\x.txt` is stored, listed and matched as `/C/Users/me/x.txt`. Every
 *    `--include`/`--exclude` and every `restic ls` path filter must be in that form — restic
 *    rejects anything else outright (`All path filters must be absolute, starting with a forward
 *    slash '/'`). {@link snapshotPathFor} is the only translation, and nothing may hand-roll it.
 * 2. **A completely successful Windows restore exits 1.** restic cannot set the timestamp on the
 *    synthetic `\C\Users` directory it creates under the target and reports it as an error, so
 *    every restore of a Windows snapshot ends `Fatal: There were 1 errors` while having restored
 *    every byte. Treating that as a failure would make the feature look broken every single time it
 *    worked. See {@link classifyRestoreExit}.
 * 3. **`restore --json` uses different field names from `backup --json`.** Progress is
 *    `files_restored`/`bytes_restored`, not `files_done`/`bytes_done`, and it carries
 *    `files_skipped`/`bytes_skipped` that the backup stream has no equivalent for.
 * 4. **`--dry-run` really writes nothing** (verified: target directory still empty afterwards) and
 *    still reports the full `total_files`/`total_bytes` it would have restored — so it is a genuine
 *    "what would this cost me" preflight, not an estimate.
 *
 * ## `--delete` is refused at argv-build time
 *
 * `restic restore --delete` removes files from the target that are absent from the snapshot. On a
 * restore into a folder the user picked — which, on an in-place recovery, is their live data — that
 * turns "give me my files back" into a destructive sync. It is the same class of flag as
 * `--max-transfer` on a bisync and rclone's `--force`, and it is refused the same way: on the
 * finished argv, not merely by not offering it. See {@link FORBIDDEN_RESTORE_FLAGS}.
 */

import { isAbsolute, resolve } from 'node:path';

import { MachineBackupError } from './types.js';
import {
  LOG_TAIL_LINES,
  parseResticMessage,
  spawnResticProcess,
  type ResticSpawn,
} from './ResticRunner.js';

/** How many entries one `restic ls` answer may carry back. A browser pages; it does not stream a partition. */
export const SNAPSHOT_LISTING_LIMIT = 5000;

/**
 * Flags a caller may never smuggle into a restore through any input.
 *
 * `--delete` is the destructive one (see the module docs). The rest are refused because they would
 * silently redirect the run away from the repository and target the daemon resolved: the whole
 * point of building argv here is that exactly one place decides what restic is pointed at.
 */
export const FORBIDDEN_RESTORE_FLAGS: readonly string[] = [
  '--delete',
  '--target',
  '--repo',
  '--repository-file',
  '--password-file',
  '--password-command',
];

// ── snapshot paths ────────────────────────────────────────────────────────────────────────────

/**
 * An OS path as restic addresses it *inside* a snapshot.
 *
 * `C:\Users\me\x` → `/C/Users/me/x`; `/home/me/x` stays `/home/me/x`. UNC paths
 * (`\\server\share\x`) are refused rather than guessed at: restic stores them under a shape this
 * project has never verified, and a wrong guess here silently matches nothing, which reads to a
 * user as "my file is not in the backup".
 *
 * Verified live against restic 0.19.1 — see the module docs.
 */
export function snapshotPathFor(input: unknown, field = 'path'): string {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new MachineBackupError(field, 'A path is required.');
  }
  const raw = input.trim();
  if (raw.includes('\0')) throw new MachineBackupError(field, 'A path cannot contain a NUL byte.');
  if (raw.length > 4096) throw new MachineBackupError(field, 'Path is too long.');

  // Already a snapshot path — idempotent, so a caller may pass one straight back in from `ls`.
  if (raw.startsWith('/') && !raw.startsWith('//')) return collapseSlashes(raw);

  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new MachineBackupError(
      field,
      `A network path (${JSON.stringify(raw)}) cannot be addressed inside a snapshot — how restic ` +
        `stores one has never been verified here, and a wrong guess matches nothing at all, which ` +
        `looks to a user like the file was never backed up.`,
    );
  }

  const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(raw);
  if (drive !== null) {
    const letter = (drive[1] ?? '').toUpperCase();
    const rest = (drive[2] ?? '').replace(/\\/g, '/');
    return collapseSlashes(`/${letter}/${rest}`);
  }

  throw new MachineBackupError(
    field,
    `Path ${JSON.stringify(raw)} is neither absolute POSIX nor a Windows drive path, so it has no ` +
      `place inside a snapshot.`,
  );
}

/** `/C//Users///x/` → `/C/Users/x`. A trailing slash is dropped except on the root itself. */
function collapseSlashes(path: string): string {
  const squashed = path.replace(/\/{2,}/g, '/');
  return squashed.length > 1 ? squashed.replace(/\/+$/, '') : squashed;
}

/**
 * The reverse of {@link snapshotPathFor}, for display only.
 *
 * `/C/Users/me/x` → `C:\Users\me\x` on Windows-shaped input, everything else unchanged. Never
 * feed the result back to restic — it is for showing a user a path they recognise.
 */
export function displayPathFor(snapshotPath: string): string {
  const drive = /^\/([A-Za-z])\/(.*)$/.exec(snapshotPath);
  if (drive === null) return snapshotPath;
  return `${(drive[1] ?? '').toUpperCase()}:\\${(drive[2] ?? '').replace(/\//g, '\\')}`;
}

// ── browsing a restore point ──────────────────────────────────────────────────────────────────

/** One entry inside a restore point, as `restic ls --json` reports it. */
export interface SnapshotEntry {
  /** restic's own path, e.g. `/C/Users/me/x.txt`. Feed this back to restore, never the display form. */
  path: string;
  /** Last segment of {@link path}. */
  name: string;
  kind: 'file' | 'dir' | 'link' | 'other';
  sizeBytes?: number;
  modifiedAt?: string;
}

export interface ResticLsArgsInput {
  /** Full or short snapshot id, or `latest`. */
  snapshotId: string;
  /**
   * Restrict the listing to this subtree. **An OS path or a snapshot path** — it goes through
   * {@link snapshotPathFor} either way, which is what stops the "All path filters must be absolute"
   * fatal a raw `C:\…` produces.
   */
  path?: string;
  /** List the whole subtree rather than just its immediate children. Off by default: a partition has millions of entries. */
  recursive?: boolean;
}

/** Full argv for `restic ls`. */
export function buildLsArgs(input: ResticLsArgsInput): string[] {
  const args = ['ls', '--json', assertSnapshotId(input.snapshotId)];
  if (input.recursive === true) args.push('--recursive');
  if (input.path !== undefined) args.push(snapshotPathFor(input.path, 'path'));
  return args;
}

/**
 * Decode `restic ls --json`.
 *
 * The stream opens with one `struct_type: 'snapshot'` header line describing the snapshot itself
 * and then emits one `node` line per entry — the header is skipped rather than mistaken for an
 * entry with no path. Unknown struct types are ignored for the same reason `parseResticMessage`
 * has an `other` arm: restic adds them between releases.
 */
export function parseSnapshotEntries(stdout: string, limit = SNAPSHOT_LISTING_LIMIT): SnapshotEntry[] {
  const out: SnapshotEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (out.length >= limit) break;
    const trimmed = line.trim();
    if (trimmed.length === 0 || !trimmed.startsWith('{')) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (record['struct_type'] !== 'node' && record['message_type'] !== 'node') continue;
    const path = record['path'];
    if (typeof path !== 'string' || path.length === 0) continue;
    const name = typeof record['name'] === 'string' ? record['name'] : lastSegment(path);
    const size = record['size'];
    const mtime = record['mtime'];
    out.push({
      path,
      name,
      kind: kindOf(record['type']),
      ...(typeof size === 'number' && Number.isFinite(size) ? { sizeBytes: size } : {}),
      ...(typeof mtime === 'string' ? { modifiedAt: mtime } : {}),
    });
  }
  return out;
}

function kindOf(value: unknown): SnapshotEntry['kind'] {
  switch (value) {
    case 'file':
      return 'file';
    case 'dir':
      return 'dir';
    case 'symlink':
    case 'link':
      return 'link';
    default:
      return 'other';
  }
}

function lastSegment(path: string): string {
  const parts = path.split('/').filter((p) => p.length > 0);
  return parts[parts.length - 1] ?? path;
}

// ── restoring ─────────────────────────────────────────────────────────────────────────────────

/**
 * What restic does when the target already holds a file of the same name.
 *
 * restic's own default is `always`. This module does not impose a different one — it passes through
 * exactly what the caller asked for and emits nothing when the caller says nothing — because the
 * safety that matters is *which directory the restore is pointed at*, and that is the daemon's call
 * to make and to explain, not a flag's.
 */
export type RestoreOverwrite = 'always' | 'if-changed' | 'if-newer' | 'never';

const OVERWRITE_VALUES: ReadonlySet<string> = new Set<RestoreOverwrite>([
  'always',
  'if-changed',
  'if-newer',
  'never',
]);

export interface ResticRestoreArgsInput {
  /** Full or short snapshot id, or `latest`. */
  snapshotId: string;
  /** Absolute directory restic extracts into. It reconstructs the full source path underneath it. */
  target: string;
  /**
   * Restore only these paths. OS or snapshot form; each goes through {@link snapshotPathFor}.
   * Empty/absent restores the whole snapshot.
   */
  include?: readonly string[];
  exclude?: readonly string[];
  /** Write nothing; report what would have happened. Verified to leave the target untouched. */
  dryRun?: boolean;
  /** Re-read every restored file and check it against the repository. Slower, and worth it on a real recovery. */
  verify?: boolean;
  overwrite?: RestoreOverwrite;
  /** Restore sparsely, so a large mostly-zero file does not occupy its full size. */
  sparse?: boolean;
}

/**
 * Full argv for `restic restore`.
 *
 * The target is checked for absoluteness here rather than left to restic: a relative one resolves
 * against whatever directory the daemon happened to start in, which is the same trap
 * `RESTIC_PASSWORD_FILE` has and the same reason that one is checked too.
 */
export function buildRestoreArgs(input: ResticRestoreArgsInput): string[] {
  const target = input.target?.trim();
  if (typeof target !== 'string' || target.length === 0) {
    throw new MachineBackupError('target', 'A restore target directory is required.');
  }
  if (target.includes('\0')) {
    throw new MachineBackupError('target', 'The restore target cannot contain a NUL byte.');
  }
  if (!isAbsolute(target)) {
    throw new MachineBackupError(
      'target',
      `The restore target must be absolute, got ${JSON.stringify(target)} — a relative one ` +
        `resolves against whatever directory the daemon started in.`,
    );
  }

  const args = ['restore', assertSnapshotId(input.snapshotId), '--json', '--target', resolve(target)];

  for (const pattern of input.include ?? []) {
    args.push('--include', snapshotPathFor(pattern, 'include'));
  }
  for (const pattern of input.exclude ?? []) {
    args.push('--exclude', snapshotPathFor(pattern, 'exclude'));
  }
  if (input.dryRun === true) args.push('--dry-run');
  if (input.verify === true) args.push('--verify');
  if (input.sparse === true) args.push('--sparse');
  if (input.overwrite !== undefined) {
    if (!OVERWRITE_VALUES.has(input.overwrite)) {
      throw new MachineBackupError('overwrite', `Unknown overwrite behaviour ${JSON.stringify(input.overwrite)}.`);
    }
    args.push('--overwrite', input.overwrite);
  }

  assertNoForbiddenFlag(args);
  return args;
}

/**
 * Refuse a forbidden flag on the FINISHED argv, not on the inputs that built it.
 *
 * Same rule as `buildBisyncArgs` and `--max-transfer`: checking inputs proves nothing about what
 * was actually assembled, and this is the list whose whole purpose is that it cannot be bypassed.
 */
function assertNoForbiddenFlag(args: readonly string[]): void {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    const flag = arg.split('=')[0];
    // `--target` is ours and is emitted exactly once, at a known position.
    if (flag === '--target' && i === 3) continue;
    if (flag !== undefined && FORBIDDEN_RESTORE_FLAGS.includes(flag)) {
      throw new MachineBackupError(
        'args',
        `${flag} may never appear in a restore. ` +
          (flag === '--delete'
            ? 'It removes files from the target that the snapshot does not contain, which turns a ' +
              'recovery into a destructive sync over whatever is already there.'
            : 'It would redirect the run away from the repository the daemon resolved.'),
      );
    }
  }
}

function assertSnapshotId(input: unknown): string {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new MachineBackupError('snapshotId', 'A snapshot id is required.');
  }
  const raw = input.trim();
  if (raw === 'latest') return raw;
  if (!/^[0-9a-f]{8,64}$/i.test(raw)) {
    throw new MachineBackupError(
      'snapshotId',
      `Snapshot id ${JSON.stringify(raw)} is not hexadecimal — restic ids are, and anything else ` +
        `would be passed through to a command line.`,
    );
  }
  return raw.toLowerCase();
}

// ── running one ───────────────────────────────────────────────────────────────────────────────

/** Where a restore is in its lifecycle. */
export type RestorePhase = 'queued' | 'restoring' | 'done' | 'stopped' | 'error';

/** Terminal phases — a restore in one of these will never emit progress again. */
export const TERMINAL_RESTORE_PHASES: ReadonlySet<RestorePhase> = new Set<RestorePhase>([
  'done',
  'stopped',
  'error',
]);

/** A live progress frame. Transient — never persisted. */
export interface RestoreProgress {
  machineId: string;
  restoreId: string;
  phase: RestorePhase;
  filesDone: number;
  totalFiles?: number;
  bytesDone: number;
  totalBytes?: number;
  /** 0–1, restic's own figure. */
  percentDone?: number;
  /** Files left alone because the target already had them identical (`--overwrite` short-circuit). */
  filesSkipped?: number;
  errors: number;
  /** Sample of paths that could not be written, most recent last. `errors` is the true count. */
  failed?: string[];
}

export interface RestoreOutcome {
  ok: boolean;
  /** Bytes were restored, but some entries reported an error. See {@link classifyRestoreExit}. */
  incomplete: boolean;
  restoredFiles?: number;
  restoredBytes?: number;
  skippedFiles?: number;
  totalFiles?: number;
  totalBytes?: number;
  errors: number;
  failed?: string[];
  /** Set when the restore was stopped from outside. Not a failure. */
  stopped?: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** One line, already written for display. */
  message: string;
  logTail: string[];
}

/** A restore in flight. */
export interface ResticRestoreRun {
  readonly restoreId: string;
  readonly done: Promise<RestoreOutcome>;
  /** Stop now. Whatever was already written stays on disk — see {@link RestoreOutcome.stopped}. */
  stop(graceMs?: number): void;
  readonly pid: number | null;
}

/**
 * Errors that mean "the data came back, restic just could not stamp the container".
 *
 * On Windows this fires on **every** restore: restic creates the synthetic `\C\Users` directory
 * under the target, cannot set its timestamp, counts that as an error and exits 1. Verified live —
 * see the module docs. These never make a restore a failure on their own; a *content* error still
 * does, because that is a file the user did not get back.
 */
const METADATA_ONLY_ERROR_RE =
  /^failed to (restore|set) (timestamp|timestamps|permissions|metadata|ownership|xattr)/i;

export function isMetadataOnlyError(message: string): boolean {
  return METADATA_ONLY_ERROR_RE.test(message.trim());
}

/**
 * Turn a restore's exit code and observed errors into a verdict.
 *
 * The load-bearing arm is exit 1 with content restored and only metadata errors: that is what a
 * completely successful Windows restore looks like, and calling it a failure would mean the feature
 * reports itself broken every time it works.
 */
export function classifyRestoreExit(input: {
  code: number | null;
  spawnFailed?: boolean;
  stopped?: boolean;
  exitMessage?: string;
  /** Every `error` message seen on the stream, in order. */
  errorMessages: readonly string[];
  restoredBytes: number;
}): { ok: boolean; incomplete: boolean; message: string } {
  if (input.spawnFailed === true) {
    return { ok: false, incomplete: false, message: 'restic could not be started.' };
  }
  if (input.stopped === true) {
    return {
      ok: false,
      incomplete: true,
      message: 'Restore stopped. Everything already written to the target is still there.',
    };
  }
  if (input.code === 0) {
    return { ok: true, incomplete: false, message: 'Restore finished.' };
  }

  const contentErrors = input.errorMessages.filter((m) => !isMetadataOnlyError(m));

  // The question is "was every error a harmless one", NOT "did this run write anything".
  //
  // Gating the excuse on `restoredBytes > 0` conflated the two and got a real case wrong: re-running
  // a restore whose files are all already present writes ZERO new bytes, yet restic still touches
  // the synthetic `\C\Users` directory under the target, still fails to stamp it, and still exits 1.
  // That is a completely successful restore reported as "The restore failed". `errorMessages` being
  // non-empty is what distinguishes it from a genuine failure that produced no errors of its own —
  // which falls through to the exit-message branch below, exactly as it should.
  if (contentErrors.length === 0 && input.errorMessages.length > 0) {
    return {
      ok: true,
      incomplete: false,
      message:
        'Restore finished. restic could not stamp the timestamp on a directory it created under ' +
        'the target — every file came back.',
    };
  }
  if (contentErrors.length > 0) {
    return {
      ok: false,
      incomplete: input.restoredBytes > 0,
      message: `Restore finished with ${contentErrors.length} file${contentErrors.length === 1 ? '' : 's'} missing — see the details.`,
    };
  }
  const detail = input.exitMessage?.trim();
  return {
    ok: false,
    incomplete: false,
    message: detail !== undefined && detail.length > 0 ? detail : 'The restore failed.',
  };
}

export interface ResticRestoreOptions {
  machineId: string;
  restoreId: string;
  args: ResticRestoreArgsInput;
  env: Record<string, string>;
  cwd?: string;
  onProgress?: (progress: RestoreProgress) => void;
  abortSignal?: AbortSignal;
}

/** Sample of failed paths one restore keeps — a tooltip, not an audit trail. */
export const RESTORE_FAILURE_SAMPLE_LIMIT = 50;

/**
 * Runs `restic restore` and turns its `--json` stream into progress frames and one outcome.
 *
 * Same shape and same reasoning as `ResticRunner.backup` — a one-shot that reports its exit
 * faithfully and is never restarted automatically.
 */
export class ResticRestorer {
  readonly #binary: string;
  readonly #spawn: ResticSpawn;

  constructor(options: { binary: string; spawn?: ResticSpawn }) {
    this.#binary = options.binary;
    this.#spawn = options.spawn ?? spawnResticProcess;
  }

  restore(options: ResticRestoreOptions): ResticRestoreRun {
    const args = buildRestoreArgs(options.args);
    const logTail: string[] = [];
    const errorMessages: string[] = [];
    const failed: string[] = [];
    let phase: RestorePhase = 'restoring';
    let exitMessage: string | undefined;
    let stopped = false;
    let filesDone = 0;
    let bytesDone = 0;
    let totalFiles: number | undefined;
    let totalBytes: number | undefined;
    let percentDone: number | undefined;
    let skippedFiles: number | undefined;

    const emit = (): void => {
      try {
        options.onProgress?.({
          machineId: options.machineId,
          restoreId: options.restoreId,
          phase,
          filesDone,
          bytesDone,
          errors: errorMessages.length,
          ...(totalFiles !== undefined ? { totalFiles } : {}),
          ...(totalBytes !== undefined ? { totalBytes } : {}),
          ...(percentDone !== undefined ? { percentDone } : {}),
          ...(skippedFiles !== undefined ? { filesSkipped: skippedFiles } : {}),
          ...(failed.length > 0 ? { failed: [...failed] } : {}),
        });
      } catch {
        // A broken subscriber must never take down a restore that is writing fine.
      }
    };

    const onLine = (line: string): void => {
      if (logTail.length >= LOG_TAIL_LINES) logTail.shift();
      logTail.push(line);

      const message = parseResticMessage(line);
      if (message === undefined) return;
      switch (message.type) {
        case 'status':
          filesDone = message.filesRestored ?? message.filesDone ?? filesDone;
          bytesDone = message.bytesRestored ?? message.bytesDone ?? bytesDone;
          if (message.totalFiles !== undefined) totalFiles = message.totalFiles;
          if (message.totalBytes !== undefined) totalBytes = message.totalBytes;
          if (message.percentDone !== undefined) percentDone = message.percentDone;
          emit();
          return;
        case 'error':
          errorMessages.push(message.message);
          if (failed.length < RESTORE_FAILURE_SAMPLE_LIMIT && !isMetadataOnlyError(message.message)) {
            failed.push(message.item ?? message.message);
          }
          emit();
          return;
        case 'summary':
          if (message.filesRestored !== undefined) filesDone = message.filesRestored;
          if (message.bytesRestored !== undefined) bytesDone = message.bytesRestored;
          if (message.totalFiles !== undefined) totalFiles = message.totalFiles;
          if (message.totalBytes !== undefined) totalBytes = message.totalBytes;
          if (message.filesSkipped !== undefined) skippedFiles = message.filesSkipped;
          return;
        case 'exit-error':
          exitMessage = message.message;
          return;
        default:
          return;
      }
    };

    // `spawn` already splits the stream into whole lines (`lineEmitter` inside
    // `spawnResticProcess`), so `onLine` is handed one complete line at a time. Wrapping a second
    // splitter around it would re-buffer already-split text and lose every frame.
    const child = this.#spawn(
      {
        binary: this.#binary,
        args,
        env: options.env,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      },
      onLine,
    );

    const stop = (graceMs?: number): void => {
      stopped = true;
      phase = 'stopped';
      child.stop(graceMs);
    };

    const onAbort = (): void => stop();
    options.abortSignal?.addEventListener('abort', onAbort, { once: true });

    const done = child.done.then((outcome): RestoreOutcome => {
      options.abortSignal?.removeEventListener('abort', onAbort);
      const verdict = classifyRestoreExit({
        code: outcome.code,
        ...(outcome.spawnError !== undefined ? { spawnFailed: true } : {}),
        ...(stopped ? { stopped: true } : {}),
        ...(exitMessage !== undefined ? { exitMessage } : {}),
        errorMessages,
        restoredBytes: bytesDone,
      });
      phase = stopped ? 'stopped' : verdict.ok ? 'done' : 'error';
      emit();
      return {
        ok: verdict.ok,
        incomplete: verdict.incomplete,
        errors: errorMessages.length,
        restoredFiles: filesDone,
        restoredBytes: bytesDone,
        ...(skippedFiles !== undefined ? { skippedFiles } : {}),
        ...(totalFiles !== undefined ? { totalFiles } : {}),
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        ...(failed.length > 0 ? { failed: [...failed] } : {}),
        ...(stopped ? { stopped: true } : {}),
        exitCode: outcome.code,
        signal: outcome.signal,
        message: verdict.message,
        logTail: [...logTail],
      };
    });

    return {
      restoreId: options.restoreId,
      done,
      stop,
      get pid() {
        return child.pid;
      },
    };
  }
}
