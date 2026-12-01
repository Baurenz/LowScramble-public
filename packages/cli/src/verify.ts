/**
 * `lowscramble verify` — "is this machine's backup actually readable?", answered by reading it.
 *
 * Two checks, both of which really download and decrypt data through THIS machine's signed-in
 * bridge: a slice of `restic check --read-data` (the slice rotates, so a full pass takes N runs),
 * and a `--verify` restore of a few sample paths into a scratch directory. A repository that merely
 * lists is not proof it restores; this is.
 */
import { spawn } from 'node:child_process';
import { mkdir, readdir, rm, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restic as coreRestic, transport } from '@lowscramble/core';
import type { DaemonStatus, RestoreProofReport } from '@lowscramble/ipc';
import type { VerifyPlan } from './args.js';
import { CliError, EXIT_FAILED, EXIT_OK, scrambleDownError } from './errors.js';
import { bridgeCredentials, readPassphrase } from './restore.js';

export interface VerifyDeps {
  io: { out: (l: string) => void; err: (l: string) => void };
  json: boolean;
  status: () => Promise<DaemonStatus>;
  /** Report a result to the daemon that owns the machine. Only called when the plan has `record`. */
  record?: (report: RestoreProofReport) => Promise<void>;
  /** Names who ran the test in the record ("lowprime"). */
  reporter?: string;
}

/** The newest restore point's id, from `restic snapshots latest --json`; undefined when unreadable. */
export function parseLatestSnapshotId(lines: readonly string[]): string | undefined {
  try {
    const parsed: unknown = JSON.parse(lines.join('\n'));
    // `latest` groups by host/path: an array of groups, each holding its snapshots (restic >= 0.16),
    // or a flat array of snapshots (older). Take the newest `time` across whatever came back.
    const flat: Array<{ id?: unknown; time?: unknown }> = [];
    const visit = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(visit);
      else if (typeof v === 'object' && v !== null) {
        const o = v as Record<string, unknown>;
        if (typeof o['id'] === 'string' && typeof o['time'] === 'string') flat.push({ id: o['id'], time: o['time'] });
        else if (Array.isArray(o['snapshots'])) visit(o['snapshots']);
      }
    };
    visit(parsed);
    flat.sort((a, b) => Date.parse(String(b.time)) - Date.parse(String(a.time)));
    const id = flat[0]?.id;
    return typeof id === 'string' && /^[0-9a-f]{8,64}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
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
    // Which restore point is the newest — read BEFORE the tests and then restored BY ID, so a
    // snapshot taken meanwhile can never make the record name a point other than the one tested.
    let snapshotId: string | undefined;
    if (plan.record !== undefined) {
      const lines: string[] = [];
      const code = await runRestic(env, ['snapshots', 'latest', '--json', '--no-lock'], (l) => lines.push(l));
      snapshotId = code === 0 ? parseLatestSnapshotId(lines) : undefined;
      if (snapshotId === undefined) io.err('warning: could not tell which restore point is the newest — passing results cannot be recorded');
    }
    let ok = await step(`repository check, reading slice ${plan.subset} of all data`, ['check', `--read-data-subset=${plan.subset}`]);
    for (const sp of plan.samples) {
      if (!ok) break;
      const target = join(scratch, 'restore');
      await mkdir(target, { recursive: true });
      ok = await step(`verified restore of ${sp} from the newest restore point`, ['restore', snapshotId ?? 'latest', '--target', target, '--include', sp, '--verify']);
      // restic exits 0 when --include matches nothing; a restore that restored nothing proves nothing.
      if (ok) {
        const got = await readdir(target, { recursive: true }).catch(() => []);
        if (got.length === 0) {
          ok = false;
          results.push({ check: `restore of ${sp} produced no files`, ok: false, seconds: 0 });
          io.out(`   FAILED: nothing at ${sp} was restored (is the path in the restore point?)`);
        }
      }
      await rm(target, { recursive: true, force: true });
    }
    const say = (line: string): void => (deps.json ? io.err(line) : io.out(line));
    if (deps.json) io.out(JSON.stringify({ machine: plan.machine, repo: plan.repo, subset: plan.subset, ok, results, ...(snapshotId !== undefined ? { snapshotId } : {}) }));
    else io.out(ok ? `\nverified: ${plan.machine} restore points are readable and intact (slice ${plan.subset}).` : `\nVERIFICATION FAILED for ${plan.machine}`);

    let recorded = true;
    // A scheduled `verify --record` must not look green while nothing was recorded.
    if (plan.record !== undefined && ok && snapshotId === undefined) {
      recorded = false;
      io.err('the tests passed, but nothing was recorded: the newest restore point could not be identified');
    }
    if (plan.record !== undefined && deps.record !== undefined) {
      const checkResult = results[0];
      const sampleResults = results.slice(1);
      const reports: RestoreProofReport[] = [];
      const base = deps.reporter !== undefined ? { reporter: deps.reporter } : {};
      if (checkResult !== undefined) {
        if (checkResult.ok && snapshotId !== undefined) {
          reports.push({ tier: 'readable', ok: true, snapshotId, message: `restic check read slice ${plan.subset} of all data: intact`, ...base });
        } else if (!checkResult.ok) {
          reports.push({ tier: 'readable', ok: false, ...(snapshotId !== undefined ? { snapshotId } : {}), message: `restic check of slice ${plan.subset} FAILED`, ...base });
        }
      }
      if (checkResult?.ok === true && plan.samples.length > 0) {
        const allOk = sampleResults.length === plan.samples.length && sampleResults.every((r) => r.ok);
        if (allOk && snapshotId !== undefined) {
          reports.push({ tier: 'restored', ok: true, snapshotId, message: `${String(plan.samples.length)} sample path(s) restored and verified byte-exact: ${plan.samples.join(', ')}`, ...base });
        } else if (!allOk) {
          reports.push({ tier: 'restored', ok: false, ...(snapshotId !== undefined ? { snapshotId } : {}), message: `verified restore of ${plan.samples.join(', ')} FAILED`, ...base });
        }
      }
      try {
        for (const report of reports) await deps.record(report);
        say(reports.length > 0 ? `recorded ${String(reports.length)} result(s) on the daemon that owns ${plan.record.machineId}` : 'nothing to record');
      } catch (err) {
        recorded = false;
        io.err(`the tests ran, but recording them FAILED: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return ok && recorded ? EXIT_OK : EXIT_FAILED;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
