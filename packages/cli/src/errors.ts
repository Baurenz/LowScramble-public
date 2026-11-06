/**
 * Error taxonomy + the stable exit-code contract.
 *
 *   0  success
 *   1  the operation failed (the daemon was reached and said no)
 *   2  usage error (bad arguments — ours or, via `bad_request`, the daemon's view of them)
 *   3  the daemon could not be reached at all
 *
 * Every failure path in the CLI funnels through {@link CliError} so `main` has exactly one place
 * to render and one place to decide the exit code.
 */
import type { ControlErrorCode } from '@lowscramble/ipc';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_UNREACHABLE = 3;

export interface CliErrorOptions {
  exitCode: number;
  /** Machine-readable code — a `ControlErrorCode` when it came from the daemon. */
  code?: string;
  /** One actionable next step, rendered under the error. */
  hint?: string;
}

export class CliError extends Error {
  readonly exitCode: number;
  readonly code: string;
  readonly hint: string | undefined;

  constructor(message: string, opts: CliErrorOptions) {
    super(message);
    this.name = 'CliError';
    this.exitCode = opts.exitCode;
    this.code = opts.code ?? 'cli_error';
    this.hint = opts.hint;
  }
}

/** Bad arguments — always exit 2. */
export class UsageError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, { exitCode: EXIT_USAGE, code: 'usage', ...(hint !== undefined ? { hint } : {}) });
    this.name = 'UsageError';
  }
}

/** The daemon is not listening / not reachable — always exit 3. */
export class UnreachableError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, {
      exitCode: EXIT_UNREACHABLE,
      code: 'unreachable',
      ...(hint !== undefined ? { hint } : {}),
    });
    this.name = 'UnreachableError';
  }
}

/**
 * `bad_request` means the daemon judged our arguments invalid — that is a usage error from the
 * user's point of view, so it gets exit 2. Everything else the daemon rejects is a failed
 * operation (exit 1). Transport failures never reach here; they map to exit 3.
 */
export function controlErrorExitCode(code: string): number {
  return code === 'bad_request' ? EXIT_USAGE : EXIT_FAILED;
}

const HINTS: Record<ControlErrorCode, string | undefined> = {
  bad_request: undefined,
  unauthorized:
    'The daemon rejected the bearer token. Export a valid one as $SCRAMBLESYNC_TOKEN (never pass it on the command line).',
  not_found: 'Check the id with: lowscramble vault list',
  conflict: 'Something changed underneath this operation — re-run `lowscramble status` and try again.',
  locked: 'The vault key is not loaded. Run: lowscramble vault unlock <vaultId>',
  logged_out: 'No usable Scramble session. Run: lowscramble login <email>',
  bridge_down:
    'The Scramble WebDAV bridge is not running. Check `lowscramble status`; the daemon restarts it automatically, so a persistent failure usually means the session expired.',
  rclone_failed: 'See the daemon log for rclone output: journalctl --user -u scramblesync -n 100',
  needs_resync:
    'This folder pair has no bisync baseline yet. Run: lowscramble sync resync <vaultId> <pairId>',
  busy: 'A job is already running for this target. Wait for it, or: lowscramble sync cancel <vaultId>',
  // Covers two different things, so it names both. `sync decide` made the second one common: the
  // daemon computes which choices a *particular* hold may take, and refuses the rest — so the old
  // wording sent the user off to check their daemon version over a perfectly current build.
  unsupported:
    'Either this daemon build does not implement that operation, or it does not apply to this ' +
    'target. Run `lowscramble status --json` to see what this folder is actually offered.',
  internal: 'See the daemon log: journalctl --user -u scramblesync -n 100',
};

/** Actionable next step for a daemon error code, if we have one. */
export function controlErrorHint(code: string): string | undefined {
  return (HINTS as Record<string, string | undefined>)[code];
}

/** What to tell the user when Scramble's own API is the problem — nothing here to restart or sign in to. */
export const SCRAMBLE_DOWN_HINT =
  'Nothing to fix on this device — Scramble Cloud itself is down. Syncs and backups resume by themselves; status: https://scramble.hyperping.app';

/**
 * The error for a command that needs Scramble while the daemon reports its API as down
 * (`bridge.condition === 'upstream-down'`), or `undefined` when that is not the situation. The
 * generic "bridge is not signed in and healthy" gate would otherwise send the user to sign in again.
 */
export function scrambleDownError(bridge: { condition?: string | undefined }): CliError | undefined {
  return bridge.condition === 'upstream-down'
    ? new CliError('Scramble Cloud is not answering right now', {
        exitCode: EXIT_FAILED,
        code: 'bridge_down',
        hint: SCRAMBLE_DOWN_HINT,
      })
    : undefined;
}

/** Turn a `ControlResponse.error` into the CliError we render and exit on. */
export function fromControlError(code: string | undefined, message: string | undefined): CliError {
  const c = code ?? 'internal';
  // `bridge_down` also means "Scramble's own API is down" (the message says so): the table hint
  // would send the user to restart a bridge that is fine.
  const hint =
    c === 'bridge_down' && message?.includes('Scramble Cloud is not answering') === true
      ? SCRAMBLE_DOWN_HINT
      : controlErrorHint(c);
  return new CliError(message ?? 'the daemon returned an unsuccessful response', {
    exitCode: controlErrorExitCode(c),
    code: c,
    ...(hint !== undefined ? { hint } : {}),
  });
}
