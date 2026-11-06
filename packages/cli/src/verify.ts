/**
 * `lowscramble verify` — "is this machine's backup actually readable?", answered by reading it.
 *
 * Two checks, both of which really download and decrypt data through THIS machine's signed-in
 * bridge: a slice of `restic check --read-data` (the slice rotates, so a full pass takes N runs),
 * and a `--verify` restore of a few sample paths into a scratch directory. A repository that merely
 * lists is not proof it restores; this is.
 */
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restic as coreRestic, transport } from '@lowscramble/core';
import type { DaemonStatus } from '@lowscramble/ipc';
import type { VerifyPlan } from './args.js';
import { CliError, EXIT_FAILED, EXIT_OK, scrambleDownError } from './errors.js';
import { bridgeCredentials, readPassphrase } from './restore.js';

export interface VerifyDeps {
  io: { out: (l: string) => void; err: (l: string) => void };
  json: boolean;
  status: () => Promise<DaemonStatus>;
}

function runRestic(env: Record<string, string>, args: string[], onLine: (l: string) => void): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('restic', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let carry = '';
    const feed = (b: Buffer): void => {
      const parts = (carry + b.toString('utf8')).split(/\r?\n|\r/);
      carry = parts.pop() ?? '';
      for (const p of parts) if (p.length > 0) onLine(p);
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', () => resolve(127));
    child.on('close', (code) => {
      if (carry.length > 0) onLine(carry);
      resolve(code ?? 1);
    });
  });
}

export async function runVerify(plan: VerifyPlan, deps: VerifyDeps): Promise<number> {
  const { io } = deps;
  const status = await deps.status();
  if (status.loggedIn && status.bridge.running) {
    const down = scrambleDownError(status.bridge);
    if (down !== undefined) throw down; // Scramble itself is down: signing in again would not help
  }
  if (!status.loggedIn || !status.bridge.running || !status.bridge.healthy) {
    throw new CliError("this machine's Scramble bridge is not signed in and healthy", { exitCode: EXIT_FAILED, hint: 'sign in first, then retry' });
  }
  const scratch = await mkdtemp(join(plan.tmpDir ?? tmpdir(), 'lowscramble-verify-'));
  try {
    // restic wants a password FILE (argv/env would be world-readable); a fetched one lives 0600 in scratch.
    let passwordFile = plan.passphraseFile;
    if (passwordFile === undefined) {
      passwordFile = join(scratch, 'pass');
      await writeFile(passwordFile, `${await readPassphrase(plan)}\n`, { mode: 0o600 });
    }
    const env = coreRestic.buildResticEnv({
      repoPath: plan.repo,
      passwordFile,
      bridge: { url: status.bridge.url, user: transport.DEFAULT_BRIDGE_USER, obscuredPass: await bridgeCredentials(), vendor: 'other' },
      progressFps: 0.2,
    });
    const results: Array<{ check: string; ok: boolean; seconds: number }> = [];
    const step = async (name: string, args: string[]): Promise<boolean> => {
      io.out(`── ${name}`);
      const t0 = Date.now();
      const code = await runRestic(env, args, (l) => {
        if (!/^\[\d+:\d+\].*%/.test(l)) io.out(`   ${l}`);
      });
      const ok = code === 0;
      results.push({ check: name, ok, seconds: Math.round((Date.now() - t0) / 1000) });
      io.out(ok ? `   ok (${String(Math.round((Date.now() - t0) / 1000))} s)` : `   FAILED (restic exit ${String(code)})`);
      return ok;
    };

    // Stale locks only (restic's own 30-minute rule) — never --remove-all, which would also remove a
    // LIVE writer's lock. A fresh lock means a backup is genuinely running: the check then fails
    // with restic's own explanation instead of fighting it.
    await runRestic(env, ['unlock'], () => undefined);
    let ok = await step(`repository check, reading slice ${plan.subset} of all data`, ['check', `--read-data-subset=${plan.subset}`]);
    for (const sp of plan.samples) {
      if (!ok) break;
      const target = join(scratch, 'restore');
      await mkdir(target, { recursive: true });
      ok = await step(`verified restore of ${sp} from the newest restore point`, ['restore', 'latest', '--target', target, '--include', sp, '--verify']);
      await rm(target, { recursive: true, force: true });
    }
    if (deps.json) io.out(JSON.stringify({ machine: plan.machine, repo: plan.repo, subset: plan.subset, ok, results }));
    else io.out(ok ? `\nverified: ${plan.machine} restore points are readable and intact (slice ${plan.subset}).` : `\nVERIFICATION FAILED for ${plan.machine}`);
    return ok ? EXIT_OK : EXIT_FAILED;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
