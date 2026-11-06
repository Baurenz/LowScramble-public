/**
 * `lowscramble restore` — the executor. Parsing lives in `args.ts`; every decision about WHAT runs
 * on the target lives in `@lowscramble/core`'s `remoteRestore` (pure, tested). This file only does
 * the plumbing: read the secrets, open the tunnel, run the steps over ssh, wait for the machine to
 * come back.
 *
 * Secrets: the repository passphrase and the bridge password are read here, held in memory, and
 * written only to the target's RAM disk over an ssh stdin pipe — never into argv (world-readable),
 * never into a log line, never to a local file. The plan printer redacts them.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configPaths,
  createSecretStore,
  defaultBackend,
  remoteRestore,
  resolveKeystorePassphrase,
  transport,
} from '@lowscramble/core';
import type { DaemonStatus } from '@lowscramble/ipc';
import type { RestorePlan } from './args.js';
import { CliError, EXIT_FAILED, EXIT_OK, scrambleDownError } from './errors.js';

export interface RestoreIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface RestoreDeps {
  io: RestoreIo;
  /** The local daemon's status — where the bridge to forward is, and whether it is signed in. */
  status: () => Promise<DaemonStatus>;
}

const SSH_BASE = ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8'];

interface Runner {
  /** Run a shell command line on the target; resolves with its exit code. stdin is `input` or closed. */
  exec(command: string, options?: { input?: string; onLine?: (line: string) => void }): Promise<number>;
  describe: string;
}

function lines(onLine: ((l: string) => void) | undefined): { push: (chunk: Buffer) => void; flush: () => void } {
  let carry = '';
  return {
    push: (chunk) => {
      if (onLine === undefined) return;
      const parts = (carry + chunk.toString('utf8')).split(/\r?\n|\r/);
      carry = parts.pop() ?? '';
      for (const p of parts) if (p.length > 0) onLine(p);
    },
    flush: () => {
      if (carry.length > 0) onLine?.(carry);
      carry = '';
    },
  };
}

export function runProcess(
  file: string,
  args: readonly string[],
  options: { input?: string; onLine?: (line: string) => void },
): Promise<number> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, { stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch {
      resolve(127);
      return;
    }
    const out = lines(options.onLine);
    const err = lines(options.onLine);
    child.stdout?.on('data', out.push);
    child.stderr?.on('data', err.push);
    child.on('error', () => resolve(127));
    child.on('close', (code) => {
      out.flush();
      err.flush();
      resolve(code ?? 1);
    });
    if (options.input !== undefined) {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(options.input);
    }
  });
}

function makeRunner(to: string, knownHosts: string, sudo: boolean): Runner {
  const wrap = (command: string): string => (sudo ? `sudo -n sh -c '${command.replace(/'/g, `'\\''`)}'` : command);
  if (to === 'local') {
    return { describe: 'this machine', exec: (command, o = {}) => runProcess('sh', ['-c', wrap(command)], o) };
  }
  return {
    describe: to,
    // `accept-new` + a throwaway known_hosts: the rescue system's host key is new by definition and
    // must not pollute (or be refused by) the real known_hosts. The reboot check later uses the REAL
    // one, strictly — that is what proves the restored system answered.
    exec: (command, o = {}) =>
      runProcess(
        'ssh',
        [...SSH_BASE, '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${knownHosts}`, to, wrap(command)],
        o,
      ),
  };
}

export async function readPassphrase(plan: Pick<RestorePlan, 'passphraseFile' | 'passphraseFrom'>): Promise<string> {
  let raw: string;
  if (plan.passphraseFile !== undefined) {
    try {
      raw = await readFile(plan.passphraseFile, 'utf8');
    } catch (err) {
      throw new CliError(`cannot read the passphrase file ${plan.passphraseFile}: ${err instanceof Error ? err.message : String(err)}`, { exitCode: EXIT_FAILED });
    }
  } else if (plan.passphraseFrom !== undefined) {
    const [host, path] = plan.passphraseFrom.split(/:(.*)/s, 2) as [string, string];
    let collected = '';
    const code = await runProcess('ssh', [...SSH_BASE, host, `cat ${path}`], {
      onLine: (l) => {
        collected += `${l}\n`;
      },
    });
    if (code !== 0) throw new CliError(`could not fetch the passphrase from ${host}:${path} (ssh exit ${String(code)})`, { exitCode: EXIT_FAILED });
    raw = collected;
  } else {
    throw new CliError('no passphrase source given', { exitCode: EXIT_FAILED });
  }
  const pass = raw.replace(/\r?\n+$/, '');
  if (pass.length < 8 || /[\r\n]/.test(pass)) {
    throw new CliError('the passphrase source did not contain a single-line passphrase', { exitCode: EXIT_FAILED });
  }
  return pass;
}

export async function bridgeCredentials(): Promise<string> {
  const backend = defaultBackend();
  let secrets;
  if (backend === 'encrypted-file') {
    const passphrase = resolveKeystorePassphrase();
    if (passphrase === undefined) {
      throw new CliError('this machine keeps its secrets in an encrypted file, and its passphrase is not available to the CLI', {
        exitCode: EXIT_FAILED,
        hint: 'export SCRAMBLESYNC_KEYSTORE_PASSPHRASE (the same value the daemon was given), then retry',
      });
    }
    secrets = await createSecretStore({ backend, encryptedFile: { path: configPaths().keystore, passphrase } });
  } else {
    secrets = await createSecretStore({ backend });
  }
  const password = await secrets.get(transport.BRIDGE_SECRET_REF);
  if (password === null || password.length === 0) {
    throw new CliError('this machine has no Scramble bridge password yet — start and sign in its daemon once', { exitCode: EXIT_FAILED });
  }
  return transport.obscure(password);
}

function printPlan(plan: RestorePlan, steps: readonly remoteRestore.RestoreStep[], io: RestoreIo): void {
  io.out(`Restore plan: ${plan.machine} (${plan.repo}) → ${plan.to} ${plan.disk}  [restore point: ${plan.snapshot}]`);
  for (const s of steps) {
    const mark = s.kind === 'script' && s.destructive ? '!' : ' ';
    io.out(`  ${mark} ${s.id}  ${s.title}`);
  }
  io.out('  ("!" = writes to the target disk)');
}

/** Wait for the restored machine to answer ssh with the host key already in the REAL known_hosts. */
async function waitForRestoredSystem(to: string, io: RestoreIo, maxMs: number): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  // The rescue system is going down; give it a moment so we do not ping it and call that a success.
  await new Promise((r) => setTimeout(r, 25_000));
  while (Date.now() < deadline) {
    let host = '';
    const code = await runProcess('ssh', [...SSH_BASE, '-o', 'ConnectTimeout=6', '-o', 'StrictHostKeyChecking=yes', to, 'hostname; uname -r; uptime -s'], {
      onLine: (l) => {
        host += `${l}  `;
      },
    });
    if (code === 0) {
      io.out(`the restored system answered with its original host key: ${host.trim()}`);
      return true;
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  return false;
}

export async function runRestore(plan: RestorePlan, deps: RestoreDeps): Promise<number> {
  const { io } = deps;
  const execute = plan.yesErase === plan.disk;

  // Build the plan first with placeholders, so a dry run needs no secrets and no daemon at all.
  const placeholder = {
    repoPath: plan.repo,
    snapshot: plan.snapshot,
    targetDisk: plan.disk,
    ...(plan.sourceDisk !== undefined ? { sourceDisk: plan.sourceDisk } : {}),
    tunnelPort: 19000,
    bridgeUser: transport.DEFAULT_BRIDGE_USER,
    obscuredBridgePassword: 'placeholder_placeholder',
    passphrase: 'placeholder passphrase',
    includes: plan.includes,
    reboot: plan.reboot,
  };
  let dryRun: remoteRestore.RestoreStep[];
  try {
    dryRun = remoteRestore.restoreSteps(placeholder);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), { exitCode: EXIT_FAILED });
  }
  if (!execute) {
    printPlan(plan, dryRun.map(remoteRestore.redactStep), io);
    io.out('');
    io.out(`Nothing was changed. To run it for real, repeat the command with:  --yes-erase ${plan.disk}`);
    return EXIT_OK;
  }

  // 1. Is there a signed-in bridge here to lend to the target?
  const status = await deps.status();
  if (status.loggedIn && status.bridge.running) {
    const down = scrambleDownError(status.bridge);
    if (down !== undefined) throw down; // Scramble itself is down: signing in again would not help
  }
  if (!status.loggedIn || !status.bridge.running || !status.bridge.healthy) {
    throw new CliError('this machine\'s Scramble bridge is not signed in and healthy, so it cannot lend access to the target', {
      exitCode: EXIT_FAILED,
      hint: 'sign in first (`lowscramble login <email>`), then retry',
    });
  }
  const bridgePort = Number(new URL(status.bridge.url).port);
  if (!Number.isInteger(bridgePort) || bridgePort < 1) throw new CliError(`could not read the bridge port from ${status.bridge.url}`, { exitCode: EXIT_FAILED });

  // 2. Secrets — read last, used immediately, never printed.
  const [passphrase, obscured] = [await readPassphrase(plan), await bridgeCredentials()];
  const tunnelPort = plan.to === 'local' ? bridgePort : 19000 + randomInt(0, 2000);
  const steps = remoteRestore.restoreSteps({ ...placeholder, tunnelPort, obscuredBridgePassword: obscured, passphrase });

  const knownHosts = join(tmpdir(), `lowscramble-restore-${String(process.pid)}.known_hosts`);
  const runner = makeRunner(plan.to, knownHosts, plan.sudo);
  let tunnel: ChildProcess | undefined;
  const stopTunnel = (): void => {
    try {
      tunnel?.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  };
  process.once('exit', stopTunnel);

  try {
    printPlan(plan, steps.map(remoteRestore.redactStep), io);
    io.out('');

    // 3. Forward this machine's bridge to the target's loopback.
    if (plan.to !== 'local') {
      io.out(`opening a tunnel: ${plan.to}:127.0.0.1:${String(tunnelPort)} → this machine's bridge :${String(bridgePort)}`);
      tunnel = spawn(
        'ssh',
        [...SSH_BASE, '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'ExitOnForwardFailure=yes', '-N', '-R', `127.0.0.1:${String(tunnelPort)}:127.0.0.1:${String(bridgePort)}`, plan.to],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let tunnelDied = false;
      tunnel.on('close', () => {
        tunnelDied = true;
      });
      tunnel.stderr?.on('data', (c: Buffer) => io.err(`  tunnel: ${c.toString('utf8').trim()}`));
      await new Promise((r) => setTimeout(r, 4_000));
      if (tunnelDied) throw new CliError('the ssh tunnel to the target did not stay up — is it reachable and running sshd as root?', { exitCode: EXIT_FAILED });
    }

    // 4. The steps.
    for (const step of steps) {
      io.out(`── ${step.id}  ${step.title}`);
      const tag = `  [${step.id.slice(0, 2)}] `;
      const onLine = (l: string): void => io.out(`${tag}${l}`);
      let code: number;
      if (step.kind === 'upload') {
        const dir = step.path.slice(0, step.path.lastIndexOf('/'));
        code = await runner.exec(`umask 077; mkdir -p -m 700 ${dir} && cat > ${step.path}`, { input: step.content, onLine });
      } else {
        const file = `${remoteRestore.RESTORE_WORK_DIR}/${step.id}.sh`;
        const up = await runner.exec(`umask 077; mkdir -p -m 700 ${remoteRestore.RESTORE_WORK_DIR} && cat > ${file}`, { input: `${step.script}\n`, onLine });
        if (up !== 0) throw new CliError(`could not stage step ${step.id} on the target (exit ${String(up)})`, { exitCode: EXIT_FAILED });
        // The reboot step ends the connection by design.
        code = await runner.exec(`bash ${file}`, { onLine });
      }
      if (code !== 0) {
        throw new CliError(`step ${step.id} failed on the target (exit ${String(code)})`, {
          exitCode: EXIT_FAILED,
          hint: step.kind === 'script' && step.destructive
            ? `the target disk may be partly written — fix the cause above and re-run the same command; it starts again from the top and rebuilds the disk`
            : 'nothing on the target disk was changed by this step; fix the cause above and re-run',
        });
      }
    }

    if (plan.reboot && plan.to !== 'local') {
      stopTunnel();
      io.out('waiting for the restored system to come up (up to 15 minutes)…');
      const up = await waitForRestoredSystem(plan.to, io, 15 * 60_000);
      if (!up) {
        io.err(`the restore finished, but ${plan.to} did not answer ssh as the restored system within 15 minutes`);
        io.err('check the provider console (VNC). If it shows the OS booting, ssh may just need a minute longer.');
        return EXIT_FAILED;
      }
    } else {
      io.out(plan.reboot ? 'restore finished; reboot the local machine yourself.' : 'restore finished; the target was NOT rebooted (--no-reboot).');
    }
    return EXIT_OK;
  } finally {
    stopTunnel();
    process.removeListener('exit', stopTunnel);
  }
}
