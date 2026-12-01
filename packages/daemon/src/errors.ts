/**
 * Internal error → `ControlErrorCode` mapping.
 *
 * Two things this file exists to guarantee:
 *
 * 1. **The GUI can branch.** Every failure a client can provoke maps to one of the stable codes in
 *    the contract, so the desktop app never has to pattern-match on English prose.
 * 2. **Nothing leaks.** Errors we recognise carry messages that were *written to be shown to a
 *    user* (core's validation/engine errors are). Everything else — an `ENOENT` from a path we
 *    touched, a `TypeError` from a bug, an rc failure quoting a local path — collapses to a generic
 *    message plus a short reference id that appears in the daemon log. A stack trace never crosses
 *    the control API in either transport.
 */

import type { ControlErrorCode } from '@lowscramble/ipc';
import { randomBytes } from 'node:crypto';

/** An error deliberately raised with a wire code — the handler passes these through verbatim. */
export class ControlError extends Error {
  readonly code: ControlErrorCode;
  constructor(code: ControlErrorCode, message: string) {
    super(message);
    this.name = 'ControlError';
    this.code = code;
  }
}

export interface MappedError {
  code: ControlErrorCode;
  message: string;
  /**
   * Set when the original error was NOT safe to show. The handler logs it under `ref` and the
   * client sees only the reference — that is the whole point of the split.
   */
  ref?: string;
}

/**
 * Errors from `core` whose class name determines the code. Matched on `name` rather than
 * `instanceof` so a fake in a test (or an error that crossed a serialisation boundary) maps the
 * same way the real class does.
 */
const BY_NAME: Record<string, ControlErrorCode> = {
  // ── not found ──────────────────────────────────────────────────────────────
  VaultNotFoundError: 'not_found',
  FolderPairNotFoundError: 'not_found',
  ConflictNotFoundError: 'not_found',
  MachineBackupNotFoundError: 'not_found',
  // ── caller's input ─────────────────────────────────────────────────────────
  VaultValidationError: 'bad_request',
  SyncArgsError: 'bad_request',
  DaemonUsageError: 'bad_request',
  // Carries a field name and a message written for a user ("Repository path … must sit under
  // machine-backups/"). Without an entry it would collapse to `internal` + a log reference, which
  // turns "you typed the wrong thing" into "look in the daemon log".
  MachineBackupError: 'bad_request',
  RestoreProofError: 'bad_request',
  // ── key state ──────────────────────────────────────────────────────────────
  VaultLockedError: 'locked',
  VaultKeyMissingError: 'locked',
  SecretStoreLockedError: 'locked',
  WrongPassphraseError: 'unauthorized',
  // ── resolution refused ─────────────────────────────────────────────────────
  // Covers both "something already occupies the canonical name" and "that path escapes the pair
  // root". Both mean *this* resolve cannot proceed as asked; the message says which.
  ConflictResolveError: 'conflict',
  // ── externals ──────────────────────────────────────────────────────────────
  BridgePasswordMissingError: 'bridge_down',
  RcError: 'rclone_failed',
};

/** `SyncEngineError.failure` → wire code. */
const BY_SYNC_FAILURE: Record<string, ControlErrorCode> = {
  'needs-resync': 'needs_resync',
  precondition: 'bad_request',
  'safety-abort': 'rclone_failed',
  'access-check': 'rclone_failed',
  'rclone-error': 'rclone_failed',
  'spawn-error': 'rclone_failed',
  // Both carry a message the user can act on ("today's quota is used up" / "that file is too
  // big"); without an entry they'd fall through to `internal` + a log reference, which turns a
  // self-explanatory condition into "look in the daemon log".
  'quota-exceeded': 'rclone_failed',
  'file-too-large': 'rclone_failed',
  cancelled: 'busy',
};

/**
 * `ResticFailureKind` → wire code, for the machine-backup ops that surface a restic failure to the
 * caller synchronously (listing restore points, a refused `backup.now`).
 *
 * A *backup run's* failure never comes through here — it is recorded on the machine and rendered as
 * a hold, because by then the request that started it is long answered.
 */
const BY_RESTIC_FAILURE: Record<string, ControlErrorCode> = {
  // No repository yet. `not_found` rather than `internal`: the remedy is to let the first run
  // create it, and the message says so.
  'repo-missing': 'not_found',
  // Someone (or a killed run) holds the lock. It clears by itself, so `busy` is the honest code.
  'repo-locked': 'busy',
  'wrong-password': 'unauthorized',
  'vss-denied': 'unsupported',
  'spawn-failed': 'internal',
  fatal: 'internal',
};

/** Wire code for a restic failure kind, defaulting to `internal` for anything unrecognised. */
export function controlCodeForResticFailure(kind: string | undefined): ControlErrorCode {
  return (kind !== undefined ? BY_RESTIC_FAILURE[kind] : undefined) ?? 'internal';
}

/** POSIX errno → wire code, for errors raised by our own filesystem calls. */
const BY_ERRNO: Record<string, ControlErrorCode> = {
  ENOENT: 'not_found',
  ENOTDIR: 'bad_request',
  EACCES: 'bad_request',
  EPERM: 'bad_request',
  EEXIST: 'conflict',
  EMFILE: 'busy',
  ENFILE: 'busy',
  EBUSY: 'busy',
};

function nameOf(err: unknown): string {
  return err instanceof Error ? err.name : '';
}

function messageOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // Single line, bounded: a multi-line rclone dump in an error field is how a stack trace or a
  // config excerpt sneaks into a GUI toast.
  const flat = message.replace(/\s+/g, ' ').trim();
  return flat.length > 400 ? `${flat.slice(0, 400)}…` : flat;
}

/**
 * Map any thrown value onto the wire.
 *
 * @param err the caught value
 */
export function toControlError(err: unknown): MappedError {
  if (err instanceof ControlError) {
    return { code: err.code, message: messageOf(err) };
  }

  const name = nameOf(err);
  const mapped = BY_NAME[name];
  if (mapped !== undefined) {
    return { code: mapped, message: messageOf(err) };
  }

  if (name === 'SyncEngineError') {
    const failure = (err as { failure?: unknown }).failure;
    const code = typeof failure === 'string' ? BY_SYNC_FAILURE[failure] : undefined;
    return { code: code ?? 'internal', message: messageOf(err) };
  }

  const errno = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof errno === 'string' && BY_ERRNO[errno] !== undefined) {
    // Deliberately NOT `messageOf(err)`: a Node errno message embeds the offending path
    // ("ENOENT: no such file or directory, open '/home/…/keystore.enc'"), which is exactly the
    // kind of daemon-host detail that must not travel to a remote GUI.
    return {
      code: BY_ERRNO[errno] ?? 'internal',
      message: `the daemon could not complete that operation (${errno})`,
      ref: newRef(),
    };
  }

  return { code: 'internal', message: 'internal daemon error', ref: newRef() };
}

function newRef(): string {
  return randomBytes(4).toString('hex');
}
