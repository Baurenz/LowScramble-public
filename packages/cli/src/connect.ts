/**
 * Turning `--host/--port` + the environment into a `ControlClient`.
 *
 * Two rules encoded here:
 *  - the default is the same-host Unix socket / named pipe (ADR-0004) — no TCP, no port, no token;
 *  - a TCP target must be a literal Tailscale IP and must carry a bearer token (ADR-0007). The
 *    token is read from `$SCRAMBLESYNC_TOKEN` or prompted for; it is never taken from argv.
 */
import {
  ControlClient,
  controlSocketPath,
  assertTailscaleRange,
  DEFAULT_TAILSCALE_PORT,
  type ControlSocketTarget,
} from '@lowscramble/ipc';
import type { GlobalOptions } from './args.js';
import { UnreachableError, UsageError } from './errors.js';

export const TOKEN_ENV = 'SCRAMBLESYNC_TOKEN';

/** Resolve the transport target. Pure apart from `controlSocketPath()`'s env/platform lookup. */
export function resolveTarget(global: GlobalOptions): ControlSocketTarget {
  if (global.host === undefined) return controlSocketPath();
  try {
    assertTailscaleRange(global.host);
  } catch (err) {
    throw new UsageError(
      err instanceof Error ? err.message : String(err),
      'find the daemon host\'s tailnet IP with `tailscale ip -4` on that machine.',
    );
  }
  return { kind: 'tcp', host: global.host, port: global.port ?? DEFAULT_TAILSCALE_PORT };
}

export function describeTarget(target: ControlSocketTarget): string {
  return target.kind === 'unix' ? target.path : `${target.host}:${target.port}`;
}

export interface ConnectOptions {
  global: GlobalOptions;
  env: NodeJS.ProcessEnv;
  /** Called only when a TCP target has no token in the environment. */
  promptToken: () => Promise<string>;
}

export async function connect(opts: ConnectOptions): Promise<{ client: ControlClient; target: ControlSocketTarget }> {
  const target = resolveTarget(opts.global);
  if (target.kind !== 'tcp') {
    // A token configured for the local socket is harmless (the server ignores it there), but
    // there is no reason to send it — keep it scoped to the transport that requires it.
    return { client: new ControlClient({ target }), target };
  }
  const fromEnv = opts.env[TOKEN_ENV];
  const token = fromEnv !== undefined && fromEnv !== '' ? fromEnv : await opts.promptToken();
  if (token === '') {
    throw new UsageError(
      'a bearer token is required to reach a daemon over the tailnet (ADR-0007)',
      `export it as $${TOKEN_ENV} — never pass a token as a command-line argument.`,
    );
  }
  return { client: new ControlClient({ target, token }), target };
}

const UNREACHABLE_CODES = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EPIPE',
]);

/**
 * Translate a transport-level failure into an exit-3 error with a concrete next step. The
 * distinction matters: "the daemon said no" (exit 1) and "there is no daemon" (exit 3) need very
 * different reactions from a script and from a human.
 */
export function toTransportError(err: unknown, target: ControlSocketTarget): UnreachableError | undefined {
  const e = err as NodeJS.ErrnoException | undefined;
  const code = e?.code;
  if (code === undefined) return undefined;

  const where = describeTarget(target);
  if (code === 'EACCES' || code === 'EPERM') {
    return new UnreachableError(
      `permission denied connecting to the daemon at ${where}`,
      target.kind === 'unix'
        ? 'the control socket is owned by the user running the daemon — run the CLI as that user.'
        : 'the daemon rejected the connection at the OS level.',
    );
  }
  if (!UNREACHABLE_CODES.has(code)) return undefined;

  if (target.kind === 'unix') {
    return new UnreachableError(
      `no daemon is listening at ${where} (${code})`,
      'start it with `systemctl --user start scramblesync`, or run it in the foreground with `npm run daemon`. Logs: journalctl --user -u scramblesync -n 50',
    );
  }
  return new UnreachableError(
    `cannot reach the daemon at ${where} (${code})`,
    'check that the host is up on the tailnet (`tailscale ping <host>`) and that its daemon has the Tailscale listener enabled (ADR-0007).',
  );
}
