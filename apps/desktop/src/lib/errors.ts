import type { ControlErrorCode, ControlResponse } from '@lowscramble/ipc';

/**
 * `ControlErrorCode` → something a person can act on.
 *
 * The contract is explicit that clients branch on `code`, never on `message`. So the code decides
 * the headline and the remedy; the daemon's own `message` is kept as supporting detail, because it
 * is the only thing that says *which* vault or *which* path. Nothing here invents a cause.
 */

/** Where the UI should send the user to actually fix the problem. */
export type Remedy =
  | { kind: 'none' }
  | { kind: 'retry' }
  | { kind: 'connection' }
  | { kind: 'signin' }
  | { kind: 'unlock' }
  | { kind: 'resync' }
  | { kind: 'bridge' }
  | { kind: 'activity' };

export interface DescribedError {
  code: string;
  /** One short sentence naming what happened. Never apologises, never vague. */
  title: string;
  /** The daemon's own message, when it adds information the title cannot. */
  detail?: string;
  /** What to do next, phrased as an instruction. */
  hint?: string;
  remedy: Remedy;
  /** True for states the user resolves, false for states that are the daemon's problem. */
  actionable: boolean;
}

const TABLE: Record<ControlErrorCode, Omit<DescribedError, 'code' | 'detail'>> = {
  bad_request: {
    title: 'The daemon rejected that request',
    hint: 'Check the values you entered and try again.',
    remedy: { kind: 'none' },
    actionable: true,
  },
  unauthorized: {
    title: 'This device is not authorised',
    hint: 'The bearer token does not match the daemon. Re-enter it under Settings → Connection.',
    remedy: { kind: 'connection' },
    actionable: true,
  },
  not_found: {
    title: 'That vault or folder no longer exists',
    hint: 'The daemon’s configuration changed. Refresh to pick up the current state.',
    remedy: { kind: 'retry' },
    actionable: true,
  },
  conflict: {
    title: 'That change collides with the current state',
    hint: 'Refresh and try again once the running job finishes.',
    remedy: { kind: 'retry' },
    actionable: true,
  },
  locked: {
    title: 'The vault is locked',
    hint: 'Unlock it with its passphrase before syncing.',
    remedy: { kind: 'unlock' },
    actionable: true,
  },
  logged_out: {
    title: 'Not signed in to Scramble',
    hint: 'Sign in to reach your account’s storage.',
    remedy: { kind: 'signin' },
    actionable: true,
  },
  bridge_down: {
    title: 'The Scramble bridge is not running',
    hint: 'Nothing can transfer until the bridge is back. Restart it, or check the daemon host.',
    remedy: { kind: 'bridge' },
    actionable: true,
  },
  rclone_failed: {
    title: 'rclone could not finish the transfer',
    hint: 'Nothing was deleted. Open Activity for the run that failed.',
    remedy: { kind: 'activity' },
    actionable: false,
  },
  needs_resync: {
    title: 'This folder has no baseline yet',
    hint: 'Two-way sync needs one baseline run before it can tell an edit from a deletion.',
    remedy: { kind: 'resync' },
    actionable: true,
  },
  busy: {
    title: 'Something is already running for that folder',
    hint: 'Wait for the current run to finish, or cancel it first.',
    remedy: { kind: 'none' },
    actionable: true,
  },
  unsupported: {
    title: 'This daemon does not support that yet',
    hint: 'The daemon is older than this app. Update it on the host machine.',
    remedy: { kind: 'none' },
    actionable: false,
  },
  internal: {
    title: 'The daemon hit an internal error',
    hint: 'Open Activity for the log line that goes with it.',
    remedy: { kind: 'activity' },
    actionable: false,
  },
};

function isKnown(code: string): code is ControlErrorCode {
  return Object.hasOwn(TABLE, code);
}

export function describeError(
  error: { code: ControlErrorCode | string; message: string } | undefined,
): DescribedError {
  if (error === undefined) {
    return {
      code: 'internal',
      title: 'The daemon returned no result',
      hint: 'Refresh to ask again.',
      remedy: { kind: 'retry' },
      actionable: true,
    };
  }
  const base = isKnown(error.code)
    ? TABLE[error.code]
    : {
        title: 'The daemon reported an error',
        remedy: { kind: 'activity' } as Remedy,
        actionable: false,
      };
  const detail = error.message.trim();
  return {
    code: String(error.code),
    ...base,
    ...(detail !== '' && detail !== base.title ? { detail } : {}),
  };
}

/** One-line form for a toast: headline first, the daemon's specifics after an em dash. */
export function errorLine(error: { code: string; message: string } | undefined): string {
  const described = describeError(error);
  return described.detail === undefined ? described.title : `${described.title} — ${described.detail}`;
}

/** Narrow a `ControlResponse` to its payload, or `undefined` with the error described. */
export function readResponse<T>(res: ControlResponse<T>): { data?: T; error?: DescribedError } {
  if (res.ok && res.data !== undefined) return { data: res.data };
  return { error: describeError(res.error) };
}
