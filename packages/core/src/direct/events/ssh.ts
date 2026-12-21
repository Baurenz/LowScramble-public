/**
 * Hardened OpenSSH invocation for the two remote paths of event-triggered sync: the hint session
 * (`<command> wait <topic>`) and the after-change hook.
 *
 * SECURITY — what this file guarantees, and what it cannot:
 *
 *  - **No local shell, ever.** Callers spawn the binary with this argv array (`shell: false`).
 *  - **No option injection.** `host`/`sshUser` are checked against tight patterns (no leading `-`,
 *    no whitespace, no `@`), and the destination follows `--`, so even a value that slipped past
 *    validation could not become `-oProxyCommand=…` (local code execution).
 *  - **Pinned host key only.** `StrictHostKeyChecking=yes` against the target's own known_hosts
 *    file, used for BOTH the user and the global known-hosts setting, `UpdateHostKeys=no` so ssh
 *    never rewrites the pin, and `-F none` so a `~/.ssh/config` cannot redirect the host, add a
 *    ProxyCommand or forward an agent. Without a pinned file this refuses rather than trusting.
 *  - **Key-only, non-interactive.** `BatchMode=yes`, `IdentitiesOnly=yes`, stdin ignored, `-T`.
 *  - Paths handed to `-i`/`-o` are refused if they contain `%`, `$` or `"`: OpenSSH applies `%`
 *    token and `${ENV}` expansion to both, and splits `-o` values on whitespace/quotes.
 *
 *  - **What it cannot do:** the remote command runs in the remote user's login shell — that is
 *    the feature. Whoever can write a pair's `events` block (the control-API token holder, or
 *    anyone who can edit device.json) can run commands as `sshUser` on that host. The command is
 *    held to one line without control characters (see `assertEventCommand`); the hint topic is
 *    `[a-z0-9-]` only.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DirectTarget } from '../types.js';
import type { EventClock, TimerHandle } from './timing.js';

/** Env override for the ssh binary, same convention as the rclone/restic overrides. */
export const SSH_PATH_ENV = 'SCRAMBLESYNC_SSH_PATH';

const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9._:-]*[A-Za-z0-9])?$/;
const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

export class SshConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SshConfigError';
  }
}

/** Where a POSIX system keeps its OpenSSH client. */
const POSIX_SSH_PATHS = ['/usr/bin/ssh', '/usr/local/bin/ssh', '/opt/homebrew/bin/ssh'];

/**
 * Which ssh to run: the env override, else a FIXED system location — on Windows the in-box
 * OpenSSH in System32, elsewhere `/usr/bin/ssh` and friends. **Never a `PATH` lookup**: the
 * daemon may run elevated or as a service, and a `ssh` (or `ssh.exe`) planted earlier on PATH
 * would then receive the pinned key and run remote commands. `undefined` = no client found:
 * the caller turns hints and the after-change hook off and says so once.
 */
export function resolveSshBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const override = env[SSH_PATH_ENV]?.trim();
  if (override !== undefined && override.length > 0) return override;
  if (platform === 'win32') {
    const root = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? 'C:\\Windows';
    const inbox = join(root, 'System32', 'OpenSSH', 'ssh.exe');
    return exists(inbox) ? inbox : undefined;
  }
  return POSIX_SSH_PATHS.find((p) => exists(p));
}

function checkedPath(value: string, field: string, platform: NodeJS.Platform): string {
  if (value.length === 0 || /[%$"\u0000-\u001f]/.test(value)) {
    throw new SshConfigError(`${field} contains characters ssh would expand or split (%, $, ", control).`);
  }
  // Inside an `-o` value OpenSSH treats `\\` as an escaped backslash; forward slashes are accepted
  // by the Windows port and side-step that entirely.
  return platform === 'win32' ? value.replace(/\\/g, '/') : value;
}

/**
 * An `-o Key=value` value goes through OpenSSH's `argv_split`, where whitespace, `'` and `#` are
 * special outside double quotes. Always double-quoted (`"` itself is refused by `checkedPath`).
 */
function optionValue(path: string): string {
  return `"${path}"`;
}

export interface SshArgsOptions {
  /** Default `process.platform` — only changes path spelling. */
  platform?: NodeJS.Platform;
  /** `ConnectTimeout`, seconds. Default 15. */
  connectTimeoutSec?: number;
  /** Add `ServerAliveInterval=15`/`ServerAliveCountMax=3` (long-lived sessions). Default true. */
  keepAlive?: boolean;
}

/**
 * Full argv (excluding the binary) for `ssh … -- user@host <remoteCommand…>`.
 *
 * @throws {SshConfigError} when the target cannot be reached safely (no pinned host key, or a
 * host/user/path that would be read as something else).
 */
export function buildSshArgs(
  target: Pick<DirectTarget, 'host' | 'sshUser' | 'port' | 'sshKeyPath' | 'knownHostsFile'>,
  remoteCommand: readonly string[],
  options: SshArgsOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  if (!HOST_RE.test(target.host)) throw new SshConfigError('target host is not a plain hostname or IP address.');
  if (!USER_RE.test(target.sshUser)) throw new SshConfigError('target sshUser is not a plain user name.');
  if (target.knownHostsFile === undefined || target.knownHostsFile.length === 0) {
    throw new SshConfigError('target has no pinned known_hosts file; refusing an unverified ssh connection.');
  }
  if (target.port !== undefined && (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535)) {
    throw new SshConfigError('target port is out of range.');
  }
  if (remoteCommand.length === 0 || remoteCommand.some((a) => /[\u0000-\u001f\u007f]/.test(a))) {
    throw new SshConfigError('remote command must be non-empty and free of control characters.');
  }
  const knownHosts = optionValue(checkedPath(target.knownHostsFile, 'knownHostsFile', platform));
  const keyPath = checkedPath(target.sshKeyPath, 'sshKeyPath', platform);
  const connectTimeout = options.connectTimeoutSec ?? 15;

  const args = [
    '-F',
    'none',
    '-T',
    '-i',
    // Its own argv element (never whitespace-split), but still `%`/`$`-expanded — hence the check.
    keyPath,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    `UserKnownHostsFile=${knownHosts}`,
    '-o',
    `GlobalKnownHostsFile=${knownHosts}`,
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'BatchMode=yes',
    '-o',
    'PreferredAuthentications=publickey',
    '-o',
    'ControlPath=none',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    `ConnectTimeout=${String(connectTimeout)}`,
  ];
  if (options.keepAlive !== false) {
    args.push('-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3');
  }
  if (target.port !== undefined) args.push('-p', String(target.port));
  args.push('--', `${target.sshUser}@${target.host}`, ...remoteCommand);
  return args;
}

// ── process plumbing (injectable) ──────────────────────────────────────────────────────────────

export interface ReadableLike {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

export interface ChildLike {
  readonly stdout: ReadableLike | null;
  readonly stderr: ReadableLike | null;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ['ignore', 'pipe', 'pipe']; windowsHide: true; shell: false },
) => ChildLike;

export const SPAWN_OPTIONS = { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false } as const satisfies {
  stdio: ['ignore', 'pipe', 'pipe'];
  windowsHide: true;
  shell: false;
};

/** Keep the last `max` lines of a stream, each clipped — for logs, never unbounded. */
export class TailBuffer {
  readonly #max: number;
  readonly #lineChars: number;
  #lines: string[] = [];
  #partial = '';

  constructor(max = 8, lineChars = 300) {
    this.#max = max;
    this.#lineChars = lineChars;
  }

  push(chunk: Buffer | string): void {
    const text = this.#partial + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    const parts = text.split('\n');
    this.#partial = (parts.pop() ?? '').slice(-this.#lineChars);
    for (const line of parts) this.#add(line);
  }

  #add(line: string): void {
    const clean = line.replace(/\r$/, '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (clean.length === 0) return;
    this.#lines.push(clean.slice(0, this.#lineChars));
    if (this.#lines.length > this.#max) this.#lines.shift();
  }

  lines(): string[] {
    if (this.#partial.length > 0) {
      this.#add(this.#partial);
      this.#partial = '';
    }
    return [...this.#lines];
  }
}

export interface SshExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError?: string;
  stdout: string[];
  stderr: string[];
}

/** Run one short ssh command with a hard timeout. Never rejects. */
export function runSshCommand(
  spawn: SpawnFn,
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  clock: Pick<EventClock, 'setTimeout' | 'clearTimeout'>,
  /** Aborting kills the child at once and settles the result (as timed out). */
  abort?: AbortSignal,
): Promise<SshExecResult> {
  return new Promise((resolve) => {
    const stdout = new TailBuffer();
    const stderr = new TailBuffer();
    let timedOut = false;
    let done = false;
    let child: ChildLike | undefined;
    let timer: TimerHandle | undefined;
    const onAbort = (): void => killNow();
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: string): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clock.clearTimeout(timer);
      abort?.removeEventListener('abort', onAbort);
      resolve({
        code,
        signal,
        timedOut,
        ...(spawnError !== undefined ? { spawnError } : {}),
        stdout: stdout.lines(),
        stderr: stderr.lines(),
      });
    };
    const killNow = (): void => {
      timedOut = true;
      try {
        child?.kill('SIGKILL');
      } catch {
        // ignore
      }
      // Do not wait for an exit that may never come: the hook must never hold anything up.
      finish(null, null);
    };
    if (abort?.aborted === true) {
      finish(null, null, 'aborted before start');
      return;
    }
    abort?.addEventListener('abort', onAbort, { once: true });
    timer = clock.setTimeout(killNow, timeoutMs);
    try {
      child = spawn(binary, args, SPAWN_OPTIONS);
    } catch (err) {
      finish(null, null, (err as Error).message);
      return;
    }
    if (done) return;
    child.stdout?.on('data', (c) => stdout.push(c));
    child.stderr?.on('data', (c) => stderr.push(c));
    child.on('error', (err) => finish(null, null, err.message));
    child.on('exit', (code, signal) => finish(code, signal));
  });
}
