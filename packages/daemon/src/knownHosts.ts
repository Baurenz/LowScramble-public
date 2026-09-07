/**
 * Host-key pinning for direct sync targets.
 *
 * rclone's `sftp` backend verifies the server's host key **only** when `known_hosts_file` is set;
 * with it unset it accepts whatever key the server presents. That default is not acceptable for a
 * feature whose whole point is pushing the user's files to a machine over a network — on the LAN
 * path especially, where WireGuard is not in the way — so the daemon pins every target it creates
 * rather than leaving it to whoever fills in the form.
 *
 * **Trust on first use, and honest about it.** A scan at creation time proves the host key is
 * *stable from now on*; it cannot prove the key was right at that first moment. That is exactly
 * what `StrictHostKeyChecking accept-new` gives an ordinary `ssh` user, it is what the machines
 * this feature targets are already reached with, and it is strictly better than no verification.
 * The scanned fingerprints are returned so a caller can show them for out-of-band comparison.
 *
 * **All algorithms, not one** — verified live 2026-08-15: a `known_hosts` holding only the
 * `ed25519` entry that OpenSSH had already negotiated still failed rclone's connection with
 * `knownhosts: key mismatch`, because rclone's Go SSH client picked a different host-key algorithm.
 * A single-algorithm scan produces a file that looks correct and breaks on first use.
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ControlError } from './errors.js';

const run = promisify(execFile);

/** Host-key algorithms to pin. See the module docs — one is not enough. */
const ALGORITHMS = 'rsa,ecdsa,ed25519';

const KEYSCAN_TIMEOUT_MS = 20_000;

/**
 * A host must be argv-safe for `ssh-keyscan`, which has no `--` end-of-options marker: a value
 * starting with `-` would be read as a flag. Restricted to what a hostname or IP (v4 or v6) can
 * actually contain, so nothing else can reach the argument list either.
 */
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9._:-]*[A-Za-z0-9])?$/;

export function assertScannableHost(host: string): void {
  if (!HOST_RE.test(host)) {
    throw new ControlError(
      'bad_request',
      'host must be a hostname or IP address (letters, digits, ".", "-", ":"), starting and ' +
        'ending with a letter or digit',
    );
  }
}

/** Where a target's pinned host keys live. One file per target, named by its id. */
export function knownHostsPathFor(configRoot: string, targetId: string): string {
  return join(configRoot, 'known_hosts.d', targetId);
}

export interface PinnedHostKeys {
  path: string;
  /** One `<algorithm> <base64>` line per pinned key — non-secret, safe to show and to log. */
  fingerprints: string[];
}

/**
 * Scan `host` and write a `known_hosts` file pinning every algorithm it offers.
 *
 * Throws rather than returning an unpinned result: a target that silently ends up unverified is
 * the failure this function exists to prevent, so "could not scan" must stop target creation and
 * say so, not degrade to trusting anything.
 */
export async function pinHostKeys(options: {
  configRoot: string;
  targetId: string;
  host: string;
  port?: number;
}): Promise<PinnedHostKeys> {
  assertScannableHost(options.host);
  const path = knownHostsPathFor(options.configRoot, options.targetId);
  await mkdir(join(options.configRoot, 'known_hosts.d'), { recursive: true });

  const args = ['-t', ALGORITHMS];
  if (options.port !== undefined) args.push('-p', String(options.port));
  args.push(options.host);

  let stdout: string;
  try {
    const result = await run('ssh-keyscan', args, { timeout: KEYSCAN_TIMEOUT_MS });
    stdout = result.stdout;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new ControlError(
        'unsupported',
        'ssh-keyscan is not installed on the machine running the daemon, so this host’s key ' +
          'cannot be pinned. Install OpenSSH, or supply a known_hosts file explicitly.',
      );
    }
    throw new ControlError(
      'bad_request',
      `could not reach ${options.host} to record its SSH host key — check the host, the port, ` +
        'and that the machine is online',
    );
  }

  // `ssh-keyscan` prints `# host:port ...` comment lines alongside the keys; only the key lines pin.
  const keyLines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (keyLines.length === 0) {
    throw new ControlError(
      'bad_request',
      `${options.host} answered but offered no SSH host keys — is an SSH server running on ` +
        'that port?',
    );
  }

  await writeFile(path, `${keyLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  return {
    path,
    // `<algorithm> <base64>` — the host column is dropped; it is the caller's own input.
    fingerprints: keyLines.map((line) => line.split(' ').slice(1).join(' ')),
  };
}

/** Drop a target's pinned keys. Best-effort: a leftover file is inert, not a hazard. */
export async function forgetHostKeys(configRoot: string, targetId: string): Promise<void> {
  await rm(knownHostsPathFor(configRoot, targetId), { force: true }).catch(() => undefined);
}

/** True when the file exists and holds at least one key line — used to detect a stale pin. */
export async function hasPinnedKeys(path: string): Promise<boolean> {
  try {
    const text = await readFile(path, 'utf8');
    return text.split('\n').some((line) => line.trim().length > 0 && !line.trim().startsWith('#'));
  } catch {
    return false;
  }
}
