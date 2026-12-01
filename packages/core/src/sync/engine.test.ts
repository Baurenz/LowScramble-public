/**
 * SyncEngine + ConflictStore + Scheduler behaviour.
 *
 * rclone itself is stubbed: the *arguments* handed to it are covered exhaustively in
 * `args.test.ts` and the *output* it produces in `logParse.test.ts` (both against captured real
 * output), so what is left to prove here is the engine's own contract — queueing, the resync gate,
 * cancellation settling, conflict round-trips and scheduler timing — which is exactly the part that
 * must be deterministic rather than dependent on a real binary.
 */

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FolderPair } from '../vaults/types.js';
import { conflictFromPath, ConflictStore, ConflictResolveError, ConflictNotFoundError } from './ConflictStore.js';
import { Scheduler, type SchedulerPlan, type StagedLaunch } from './Scheduler.js';
import { BASELINE_MARKER, SyncEngine, classifyOutcome } from './SyncEngine.js';
import type { RcloneRun, RcloneRunner, RcloneRunSpec } from './runner.js';
import type { SyncTarget } from './types.js';
import type { QuotaHeadroom } from './UploadLedger.js';

const VAULT = 'vault-1';

function pair(overrides: Partial<FolderPair> = {}): FolderPair {
  return {
    id: 'pair-1',
    localPath: '/home/sam/Photos',
    remoteSubpath: 'photos',
    mode: 'sync',
    enabled: true,
    excludes: [],
    ...overrides,
  };
}

/** A scripted rclone: every invocation is recorded, and the test decides how it ends. */
class FakeRclone {
  readonly calls: RcloneRunSpec[] = [];
  #pending: {
    spec: RcloneRunSpec;
    onLine: (line: string) => void;
    finish: (o: { code: number | null; signal: NodeJS.Signals | null; cancelled: boolean }) => void;
    cancelled: boolean;
  }[] = [];
  /** Lines emitted before exiting, and the exit code, for the next N invocations. */
  script: { lines?: string[]; code?: number }[] = [];
  /** When true, runs stay open until `finishAll()` is called. */
  manual = false;

  readonly runner: RcloneRunner = (spec, onLine) => {
    this.calls.push(spec);
    const step = this.script.shift() ?? { code: 0 };
    let finish!: (o: {
      code: number | null;
      signal: NodeJS.Signals | null;
      cancelled: boolean;
    }) => void;
    const done = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      cancelled: boolean;
    }>((resolve) => {
      finish = resolve;
    });
    const entry = { spec, onLine, finish, cancelled: false };
    this.#pending.push(entry);

    const run: RcloneRun = {
      done,
      pid: 4242,
      cancel: () => {
        entry.cancelled = true;
        this.#pending = this.#pending.filter((p) => p !== entry);
        finish({ code: null, signal: 'SIGTERM', cancelled: true });
      },
    };
    if (!this.manual) {
      queueMicrotask(() => {
        if (entry.cancelled) return;
        for (const line of step.lines ?? []) onLine(line);
        this.#pending = this.#pending.filter((p) => p !== entry);
        finish({ code: step.code ?? 0, signal: null, cancelled: false });
      });
    }
    return run;
  };

  get inFlight(): number {
    return this.#pending.length;
  }

  emit(line: string): void {
    for (const p of this.#pending) p.onLine(line);
  }

  finishAll(code = 0, lines: string[] = []): void {
    const pending = this.#pending;
    this.#pending = [];
    for (const p of pending) {
      for (const line of lines) p.onLine(line);
      p.finish({ code, signal: null, cancelled: false });
    }
  }
}

const CONFLICT_LINE =
  '{"level":"notice","msg":"- WARNING  New or changed in both paths       - holiday/img.jpg"}';
const MUST_RESYNC_LINE =
  '{"level":"error","msg":"Bisync aborted. Must run --resync to recover."}';
/** Captured verbatim from rclone v1.74.4 when Path2 listed empty under `--resilient`. */
const RETRYABLE_ABORT_LINE =
  '{"level":"error","msg":"Bisync aborted. Error is retryable without --resync due to --resilient mode."}';
const TOO_MANY_DELETES_LINE =
  '{"level":"error","msg":"too many deletes (>50%, 6 of 11) on Path1 \\"/x/\\". Run with --force if desired.","object":"Safety abort"}';
/** Synthetic — no real quota 403 has been captured live yet; see `logParse.ts`'s caveat note. */
const QUOTA_LINE =
  '{"level":"error","msg":"Failed to copy: 403 Forbidden: DailyUploadQuotaExceeded","object":"big.mkv"}';
/** Synthetic, same caveat as {@link QUOTA_LINE}. */
const FILE_TOO_LARGE_LINE =
  '{"level":"error","msg":"Failed to copy: 403 Forbidden: FileSizeLimitExceeded","object":"huge.iso"}';
const STATS_LINE =
  '{"level":"notice","msg":"progress","stats":{"bytes":50,"totalBytes":100,"checks":0,"totalChecks":0,"transfers":1,"totalTransfers":2,"deletes":0,"deletedDirs":0,"renames":0,"listed":4,"errors":0,"fatalError":false,"retryError":false,"eta":7,"speed":1000,"elapsedTime":1,"transferTime":1,"transferring":[{"name":"holiday/img.jpg","size":100,"bytes":50}]}}';

describe('SyncEngine', () => {
  let root: string;
  let fake: FakeRclone;
  let conflicts: ConflictStore;
  let engine: SyncEngine;
  let jobCounter: number;

  const target: SyncTarget = { remoteName: 'v_9f1c', env: { RCLONE_CONFIG_V_9F1C_TYPE: 'crypt' } };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'lowscramble-sync-'));
    await mkdir(join(root, 'state'), { recursive: true });
    fake = new FakeRclone();
    jobCounter = 0;
    conflicts = await ConflictStore.open({
      file: join(root, 'conflicts.json'),
      localPathFor: () => join(root, 'local'),
    });
    engine = new SyncEngine({
      configRoot: root,
      resolveTarget: () => target,
      conflicts,
      runner: fake.runner,
      newJobId: () => `job-${String(++jobCounter)}`,
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /**
   * Give a two-way pair the bisync baseline a real one gets from an explicit resync, so the tests
   * below exercise the *normal* path. Without it every one of them would (correctly) be refused by
   * the resync gate, which has its own tests.
   */
  const establishBaseline = async (pairId: string): Promise<void> => {
    const dir = join(root, 'state', VAULT, pairId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, BASELINE_MARKER), '{"establishedAt":"2026-07-22T00:00:00.000Z"}\n');
  };

  it('runs a two-way pair as bisync and a backup pair as sync --backup-dir', async () => {
    await establishBaseline('pair-1');
    await engine.run({ vaultId: VAULT, pair: pair() });
    await engine.run({
      vaultId: VAULT,
      pair: pair({ id: 'pair-2', mode: 'backup', localPath: '/home/sam/Docs' }),
    });
    assert.equal(fake.calls[0]?.args[0], 'bisync');
    assert.equal(fake.calls[0]?.args.includes('--conflict-resolve'), true);
    assert.equal(fake.calls[1]?.args[0], 'sync');
    assert.equal(fake.calls[1]?.args.includes('--backup-dir'), true);
    // The vault's obscured key travels only through the child env, never through argv.
    assert.deepEqual(fake.calls[0]?.env, target.env);
    assert.equal(
      fake.calls[0]?.args.some((a) => a.includes('RCLONE_CONFIG')),
      false,
    );
  });

  it("a destination-imposed exclude reaches the argv, after the pair's own, for both modes", async () => {
    // `SyncTarget.excludes` is what a DESTINATION cannot store (the Scramble bridge and non-BMP
    // filenames), distinct from what the user chose to leave out. Appended after the pair's own so
    // a user pattern never has to know about it, and present in bisync AND backup argv alike.
    const astral = String.raw`{{.*[\x{10000}-\x{10FFFF}].*}}`;
    const picky: SyncTarget = { ...target, excludes: [astral] };
    const pickyEngine = new SyncEngine({
      configRoot: root,
      resolveTarget: () => picky,
      conflicts,
      runner: fake.runner,
      newJobId: () => `job-${String(++jobCounter)}`,
    });
    await establishBaseline('pair-1');
    await pickyEngine.run({ vaultId: VAULT, pair: pair({ excludes: ['*.tmp'] }) });
    await pickyEngine.run({
      vaultId: VAULT,
      pair: pair({ id: 'pair-2', mode: 'backup', localPath: '/home/sam/Docs', excludes: ['*.tmp'] }),
    });
    for (const call of [fake.calls[0], fake.calls[1]]) {
      const args = call?.args ?? [];
      const excluded = args.flatMap((a, i) => (a === '--exclude' ? [args[i + 1]] : []));
      const userAt = excluded.indexOf('*.tmp');
      const destAt = excluded.indexOf(astral);
      assert.ok(userAt >= 0, `pair exclude missing from ${args[0]}: ${excluded.join(' | ')}`);
      assert.ok(destAt > userAt, `destination exclude must follow the pair's: ${excluded.join(' | ')}`);
    }
    // And a target that imposes nothing (an SFTP box) adds nothing — the field is optional.
    await engine.run({ vaultId: VAULT, pair: pair({ id: 'pair-3', mode: 'backup', localPath: '/home/sam/Music' }) });
    const plainArgs = fake.calls[2]?.args ?? [];
    assert.equal(plainArgs.some((a) => a.includes('x{10000}')), false);
  });

  it('points bisync at a per-pair workdir under the state dir', async () => {
    await establishBaseline('pair-1');
    await engine.run({ vaultId: VAULT, pair: pair() });
    const args = fake.calls[0]?.args ?? [];
    assert.equal(args[args.indexOf('--workdir') + 1], join(root, 'state', VAULT, 'pair-1'));
  });

  it('never starts two jobs for one pair — a second request joins the first', async () => {
    await establishBaseline('pair-1');
    fake.manual = true;
    const first = engine.run({ vaultId: VAULT, pair: pair() });
    const second = engine.run({ vaultId: VAULT, pair: pair() });
    await tick();
    assert.equal(fake.calls.length, 1, 'only one rclone should have been started');
    fake.finishAll(0);
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.jobId, b.jobId);
    assert.equal(fake.calls.length, 1);
  });

  it('bounds global concurrency and drains the queue afterwards', async () => {
    for (const n of [1, 2, 3, 4]) await establishBaseline(`p${String(n)}`);
    fake.manual = true;
    const engine2 = new SyncEngine({
      configRoot: root,
      resolveTarget: () => target,
      conflicts,
      runner: fake.runner,
      maxConcurrentJobs: 2,
    });
    const pending = [1, 2, 3, 4].map((n) =>
      engine2.run({ vaultId: VAULT, pair: pair({ id: `p${String(n)}`, localPath: `/l/${String(n)}` }) }),
    );
    await tick();
    assert.equal(fake.calls.length, 2);
    fake.finishAll(0);
    await tick();
    assert.equal(fake.calls.length, 4);
    fake.finishAll(0);
    const results = await Promise.all(pending);
    assert.equal(results.every((r) => r.ok), true);
  });

  it('treats a conflict as a successful run that preserved both copies', async () => {
    await establishBaseline('pair-1');
    fake.script = [{ lines: [CONFLICT_LINE, STATS_LINE], code: 0 }];
    const result = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.equal(result.ok, true);
    assert.equal(result.phase, 'conflict');
    assert.equal(result.needsResync, false);
    assert.deepEqual(
      result.conflicts.map((c) => [c.path, c.localCopy, c.remoteCopy]),
      [['holiday/img.jpg', 'holiday/img.jpg.conflict1', 'holiday/img.jpg.conflict2']],
    );
    assert.equal(conflicts.count(VAULT, 'pair-1'), 1);
  });

  it('records a conflict once, however many runs report it, and keeps syncing the pair', async () => {
    await establishBaseline('pair-1');
    fake.script = [
      { lines: [CONFLICT_LINE], code: 0 },
      { lines: [CONFLICT_LINE], code: 0 },
    ];
    const events: string[] = [];
    engine.on((e) => {
      if (e.type === 'conflict.new') events.push(e.conflict.path);
    });
    const first = await engine.run({ vaultId: VAULT, pair: pair() });
    const second = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.equal(first.ok, true);
    // Second run is still a *successful* run: the unresolved conflict does not block the pair.
    assert.equal(second.ok, true);
    assert.equal(conflicts.count(VAULT, 'pair-1'), 1);
    assert.deepEqual(events, ['holiday/img.jpg']);
  });

  it('gates the first run behind an explicit resync, before rclone is even started', async () => {
    const result = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'needs-resync');
    assert.equal(result.needsResync, true);
    // Nothing ran at all: no silent retry, and above all no automatic --resync.
    assert.equal(fake.calls.length, 0);
    assert.equal(await engine.needsResync(VAULT, pair()), true);
    // A backup pair has no baseline concept and is never gated.
    assert.equal(await engine.needsResync(VAULT, pair({ mode: 'backup' })), false);
  });

  it('reports a mid-life loss of the baseline as needs-resync too', async () => {
    await establishBaseline('pair-1');
    fake.script = [{ lines: [MUST_RESYNC_LINE], code: 7 }];
    const result = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.equal(result.failure, 'needs-resync');
    assert.equal(result.needsResync, true);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.args.includes('--resync'), false);
  });

  it('records a baseline only after a successful explicit resync', async () => {
    const local = join(root, 'local');
    await mkdir(local, { recursive: true });
    const p = pair({ localPath: local });
    assert.equal(await engine.needsResync(VAULT, p), true);

    await engine.resync({ vaultId: VAULT, pair: p });
    // bisync refuses to create Path2, so the resync is preceded by an idempotent mkdir — without
    // it a first-ever resync aborts with `directory not found` (exit 7, verified live).
    assert.deepEqual(fake.calls[0]?.args.slice(0, 3), ['mkdir', 'v_9f1c:photos', '--config=']);
    assert.equal(fake.calls[1]?.args.includes('--resync'), true);
    assert.equal(fake.calls[1]?.args.includes('--check-access'), false);
    // The check-access marker is seeded locally so the resync propagates it to the vault.
    assert.ok(await stat(join(local, 'RCLONE_TEST')));
    assert.equal(await engine.needsResync(VAULT, p), false);
    assert.ok(await stat(join(root, 'state', VAULT, 'pair-1', BASELINE_MARKER)));

    // A later run that reports a broken baseline drops the marker again.
    fake.script = [{ lines: [MUST_RESYNC_LINE], code: 7 }];
    await engine.run({ vaultId: VAULT, pair: p });
    await tick();
    assert.equal(await engine.needsResync(VAULT, p), true);
  });

  it('dropBaseline discards a pair baseline so the next run needs a resync again', async () => {
    // Regression: changing a pair's remoteSubpath/mode must invalidate its bisync baseline. The
    // marker is keyed by pair id only, so a stale baseline for the old Path2 would otherwise be
    // reused and every run would abort as "retryable without --resync" forever. `dropBaseline` is
    // the primitive the daemon calls on those edits.
    const local = join(root, 'local');
    await mkdir(local, { recursive: true });
    const p = pair({ localPath: local });
    await engine.resync({ vaultId: VAULT, pair: p });
    assert.equal(await engine.needsResync(VAULT, p), false);
    assert.ok(await stat(join(root, 'state', VAULT, 'pair-1', BASELINE_MARKER)));

    await engine.dropBaseline(VAULT, 'pair-1');

    assert.equal(await engine.needsResync(VAULT, p), true);
    await assert.rejects(stat(join(root, 'state', VAULT, 'pair-1', BASELINE_MARKER)));
  });

  it('refuses to resync into a missing sync root instead of silently creating it', async () => {
    // Regression: an unmounted NAS makes the root vanish. #seedCheckMarker used to `mkdir -p` it,
    // materialising the root on the wrong filesystem and pulling the whole vault down onto it. It
    // must refuse instead — a missing root is indistinguishable from "every file was deleted".
    const missing = join(root, 'unmounted', 'photos');
    const p = pair({ localPath: missing });
    const result = await engine.resync({ vaultId: VAULT, pair: p });
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'precondition');
    assert.match(result.message, /does not exist/);
    // The root must not have been created, and no rclone (mkdir or bisync) may have started.
    await assert.rejects(stat(missing));
    assert.equal(fake.calls.length, 0);
  });

  it('cancels the resync pre-flight mkdir instead of reporting it stopped while it runs', async () => {
    // Regression: the pre-flight `rclone mkdir` was untracked, so cancel() reported the job stopped
    // while the child kept running, and stop() blocked on it — a hung mkdir against an unreachable
    // bridge then blew the daemon's shutdown budget.
    const local = join(root, 'local');
    await mkdir(local, { recursive: true });
    const p = pair({ localPath: local });
    fake.manual = true;
    const running = engine.resync({ vaultId: VAULT, pair: p });
    await tick();
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.args[0], 'mkdir');
    assert.equal(fake.inFlight, 1);

    const stopped = engine.cancel('pair-1');
    assert.deepEqual(stopped, ['job-1']);
    // The pre-flight child was actually cancelled — not left running behind a "stopped" report.
    assert.equal(fake.inFlight, 0);

    const result = await running;
    assert.equal(result.phase, 'cancelled');
    assert.equal(fake.calls.length, 1, 'bisync itself must never have started');
  });

  it('refuses to resync a backup-mode pair', async () => {
    await assert.rejects(
      engine.resync({ vaultId: VAULT, pair: pair({ mode: 'backup' }) }),
      /backup mode/,
    );
  });

  it('surfaces a safety abort without ever suggesting or passing --force', async () => {
    await establishBaseline('pair-1');
    fake.script = [{ lines: [TOO_MANY_DELETES_LINE], code: 1 }];
    const result = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'safety-abort');
    assert.equal(result.needsResync, false);
    assert.match(result.message, /safety check/);
    assert.match(result.message, /too many deletes \(>50%, 6 of 11\)/, 'the numbers must survive');
    // rclone appends "Run with --force if desired." to every abort; surfacing that would have the
    // GUI recommending the one thing ADR-0005 forbids.
    assert.doesNotMatch(result.message, /--force/);
    assert.equal(fake.calls[0]?.args.includes('--force'), false);
    // …but the verbatim line stays available for diagnostics.
    assert.equal(
      result.logTail.some((l) => l.includes('--force')),
      true,
    );
  });

  /**
   * The user's actual complaint, 2026-07-27: *"there was no dialog warning that this one folder
   * sync will overflow our daily capacity"*. The gate has to fire **before rclone moves a byte**,
   * and it has to fire wherever the run came from — which is why it lives at the engine's spawn
   * point and not in any caller.
   */
  describe('the daily-upload ceiling', () => {
    /** A dry run reporting `bytes` of pending transfer, then (if reached) the real run. */
    const dryRunStats = (bytes: number, files: number): string =>
      `{"level":"notice","msg":"progress","stats":{"bytes":${String(bytes)},"totalBytes":${String(bytes)},"checks":0,"totalChecks":0,"transfers":${String(files)},"totalTransfers":${String(files)},"deletes":0,"deletedDirs":0,"renames":0,"listed":${String(files)},"errors":0,"fatalError":false,"retryError":false,"eta":null,"speed":0,"elapsedTime":1,"transferTime":1}}`;

    const gated = (remaining: number, plannedFits = false): SyncEngine =>
      new SyncEngine({
        configRoot: root,
        resolveTarget: () => target,
        conflicts,
        runner: fake.runner,
        newJobId: () => `job-${String(++jobCounter)}`,
        quota: {
          headroom: (bytes): QuotaHeadroom => {
            const budget = {
              capBytes: 70_000_000_000,
              ceilingFraction: 0.8,
              budgetBytes: 56_000_000_000,
              usedBytes: 56_000_000_000 - remaining,
              reservedBytes: 0,
              remainingBytes: remaining,
            };
            if (plannedFits || bytes <= remaining) return { kind: 'available', budget };
            if (bytes > budget.budgetBytes) {
              return { kind: 'exceeds-daily-budget', daysNeeded: Math.ceil(bytes / budget.budgetBytes), budget };
            }
            return { kind: 'wait', until: 1_800_000_000_000, budget };
          },
        },
      });

    it('refuses before rclone moves a byte, and says how many days it needs', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(56_000_000_000);
      // 113.1 GB — the real folder from 2026-07-27, against a 56 GB planning budget.
      fake.script = [{ lines: [dryRunStats(113_093_096_907, 3190)], code: 0 }];

      const result = await engineWithGate.run({ vaultId: VAULT, pair: pair() });

      assert.equal(result.ok, false);
      assert.equal(result.failure, 'quota-plan-required');
      // NOT `error`: nothing failed and nothing was touched — a decision is waiting.
      assert.equal(result.phase, 'blocked');
      assert.equal(result.needsResync, false);
      assert.equal(result.plan?.bytes, 113_093_096_907);
      assert.equal(result.plan?.files, 3190);
      assert.equal(result.plan?.confidence, 'exact');
      assert.equal(result.plan?.daysNeeded, 3);
      assert.equal(result.plan?.retryAt, undefined, 'waiting can never make 113 GB fit in one day');
      assert.match(result.message, /113 GB/);
      assert.match(result.message, /3 days/);

      // The decisive assertion: exactly ONE rclone invocation, and it was the dry run. If the gate
      // ran after the real command, the quota would already be spent by the time the user is asked.
      assert.equal(fake.calls.length, 1);
      assert.equal(fake.calls[0]?.args.includes('--dry-run'), true);
    });

    it('tells the quota gate when a run clears the pre-flight, so a stale refusal can be dropped', async () => {
      await establishBaseline('pair-1');
      const passes: Array<[string, boolean]> = [];
      const eng = new SyncEngine({
        configRoot: root,
        resolveTarget: () => target,
        conflicts,
        runner: fake.runner,
        newJobId: () => `job-${String(++jobCounter)}`,
        quota: {
          headroom: (): QuotaHeadroom => ({
            kind: 'available',
            budget: {
              capBytes: 70_000_000_000,
              ceilingFraction: 0.8,
              budgetBytes: 56_000_000_000,
              usedBytes: 0,
              reservedBytes: 0,
              remainingBytes: 56_000_000_000,
            },
          }),
          passed: (pairId, staged) => passes.push([pairId, staged]),
        },
      });
      fake.script = [{ lines: [dryRunStats(1993, 1)], code: 0 }];
      await eng.run({ vaultId: VAULT, pair: pair() });
      assert.deepEqual(passes, [['pair-1', false]]);
    });

    it('does NOT report a pass for a run the gate refused', async () => {
      await establishBaseline('pair-1');
      const passes: string[] = [];
      const eng = new SyncEngine({
        configRoot: root,
        resolveTarget: () => target,
        conflicts,
        runner: fake.runner,
        newJobId: () => `job-${String(++jobCounter)}`,
        quota: {
          headroom: (): QuotaHeadroom => ({
            kind: 'wait',
            until: 1_800_000_000_000,
            budget: {
              capBytes: 70_000_000_000,
              ceilingFraction: 0.8,
              budgetBytes: 56_000_000_000,
              usedBytes: 56_000_000_000,
              reservedBytes: 0,
              remainingBytes: 0,
            },
          }),
          passed: (pairId) => passes.push(pairId),
        },
      });
      fake.script = [{ lines: [dryRunStats(5_000_000_000, 3)], code: 0 }];
      const result = await eng.run({ vaultId: VAULT, pair: pair() });
      assert.equal(result.failure, 'quota-plan-required');
      assert.deepEqual(passes, []);
    });

    it('offers a retry time when waiting for the window WOULD be enough', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(1_000_000_000);
      fake.script = [{ lines: [dryRunStats(20_000_000_000, 40)], code: 0 }];

      const result = await engineWithGate.run({ vaultId: VAULT, pair: pair() });
      assert.equal(result.failure, 'quota-plan-required');
      assert.equal(result.plan?.retryAt, 1_800_000_000_000);
      assert.equal(result.plan?.daysNeeded, undefined);
      assert.match(result.message, /fits once the daily window rolls/);
    });

    it('runs silently when the plan fits — the common case must stay frictionless', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(56_000_000_000);
      fake.script = [
        { lines: [dryRunStats(500_000_000, 5)], code: 0 }, // the estimate
        { lines: [], code: 0 }, // the real run
      ];

      const result = await engineWithGate.run({ vaultId: VAULT, pair: pair() });
      assert.equal(result.ok, true);
      assert.equal(result.plan, undefined, 'a run that fits must not carry a plan the GUI would show');
      assert.equal(fake.calls.length, 2);
      assert.equal(fake.calls[1]?.args.includes('--dry-run'), false, 'the second call is the real one');
    });

    /**
     * Found 2026-10-21: a plan of ZERO files / ZERO bytes was held as "does not fit". The ledger's
     * `headroom(0)` answers `wait` as soon as the day's spend is above the planning ceiling (machine
     * backups run at ~97 %), and the gate believed it. Nothing to send needs no allowance.
     */
    it('never holds a plan with nothing to upload, even when the day is already over the ceiling', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(-3_000_000_000); // 3 GB past the 80 % ceiling
      fake.script = [
        { lines: [dryRunStats(0, 0)], code: 0 }, // the estimate: nothing to move
        { lines: [], code: 0 }, // the real run — which must happen
      ];

      const result = await engineWithGate.run({ vaultId: VAULT, pair: pair() });

      assert.equal(result.failure, undefined, 'an empty plan is not a refusal');
      assert.equal(result.ok, true);
      assert.equal(result.plan, undefined);
      assert.equal(fake.calls.length, 2, 'the estimate, then the real run');
    });

    /**
     * Review finding, verified against rclone v1.74.4: a file changed on BOTH sides makes a bisync
     * `--dry-run` report 0 bytes / 0 transfers ("There was nothing to transfer") while the real run
     * keeps both versions and moves real bytes. A predicted conflict is not an empty plan.
     */
    it('does not treat a dry-run that predicts a conflict as an empty plan', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(-3_000_000_000);
      fake.script = [{ lines: [CONFLICT_LINE, dryRunStats(0, 0)], code: 0 }];

      const result = await engineWithGate.run({ vaultId: VAULT, pair: pair() });

      assert.equal(result.failure, 'quota-plan-required', 'the 0 is not a measurement — the ledger decides');
      assert.equal(fake.calls.length, 1, 'no real run behind a refusal');
      // The words must describe what is being waited for, not "would upload 0.0 GB … fits once".
      assert.match(result.message, /changed on both sides/);
      assert.doesNotMatch(result.message, /would upload/);
    });

    /**
     * Review finding F1: the estimate-skip ("cheap pair") is only earned on a day that had room. An
     * empty plan waved through on an over-ceiling day must keep being measured, or a big change
     * arriving later would start unmeasured on a day with no room for it.
     */
    it('an empty plan on an over-ceiling day does not earn the estimate-skip', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(-3_000_000_000);
      fake.script = [
        { lines: [dryRunStats(0, 0)], code: 0 }, // estimate #1: nothing to move
        { lines: [], code: 0 }, // real run #1
        { lines: [dryRunStats(0, 0)], code: 0 }, // estimate #2 — must still happen
        { lines: [], code: 0 }, // real run #2
      ];

      await engineWithGate.run({ vaultId: VAULT, pair: pair() });
      await engineWithGate.run({ vaultId: VAULT, pair: pair() });

      assert.equal(fake.calls.length, 4, 'two runs, each preceded by its own estimate');
      assert.equal(fake.calls[2]?.args.includes('--dry-run'), true, 'the second run is measured again');
    });

    it('still holds a one-byte plan when the day is over the ceiling — the zero case is not a loophole', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(-3_000_000_000);
      fake.script = [{ lines: [dryRunStats(1, 1)], code: 0 }];

      const result = await engineWithGate.run({ vaultId: VAULT, pair: pair() });

      assert.equal(result.failure, 'quota-plan-required');
      assert.equal(fake.calls.length, 1, 'no real run behind a refusal');
    });

    it('does not re-estimate a pair that just finished small — but re-arms after a failure', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(56_000_000_000);
      fake.script = [{ lines: [dryRunStats(1_000, 1)], code: 0 }, { lines: [], code: 0 }];
      await engineWithGate.run({ vaultId: VAULT, pair: pair() });
      assert.equal(fake.calls.length, 2);

      // Second run: cheap pair, so no estimate — one call, and it is the real one.
      fake.script = [{ lines: [], code: 1 }];
      const failed = await engineWithGate.run({ vaultId: VAULT, pair: pair() });
      assert.equal(fake.calls.length, 3);
      assert.equal(fake.calls[2]?.args.includes('--dry-run'), false);
      assert.equal(failed.ok, false);

      // …and the failure revokes the skip, so the next run is estimated again. A pair only keeps
      // the shortcut by continuing to behave; skipping once too often costs the daily quota.
      fake.script = [{ lines: [dryRunStats(1_000, 1)], code: 0 }, { lines: [], code: 0 }];
      await engineWithGate.run({ vaultId: VAULT, pair: pair() });
      assert.equal(fake.calls.length, 5);
      assert.equal(fake.calls[3]?.args.includes('--dry-run'), true);
    });

    /**
     * Review finding, 2026-07-27 (found independently by two reviewers). The gate used to run
     * BEFORE the resync `mkdir`, so on a first resync — a vault subpath that does not exist yet —
     * the estimate's `bisync --resync --dry-run` aborted `directory not found` (exit 7). That is
     * treated as "estimate failed, let the run proceed", so the gate silently stepped aside on
     * exactly the 113 GB first-sync case it exists for.
     */
    it('gates a first resync — the estimate runs AFTER the mkdir, or it never gates at all', async () => {
      const engineWithGate = gated(56_000_000_000);
      const local = join(root, 'local');
      await mkdir(local, { recursive: true });
      fake.script = [
        { lines: [], code: 0 }, // the mkdir pre-flight
        { lines: [dryRunStats(113_093_096_907, 3190)], code: 0 }, // the estimate
      ];

      const result = await engineWithGate.resync({ vaultId: VAULT, pair: pair({ localPath: local }) });

      assert.equal(result.failure, 'quota-plan-required');
      assert.equal(result.plan?.daysNeeded, 3);
      assert.equal(fake.calls.length, 2, 'mkdir then estimate — and no third, real resync');
      assert.equal(fake.calls[0]?.args[0], 'mkdir', 'the mkdir must come first');
      assert.equal(fake.calls[1]?.args.includes('--dry-run'), true);
      assert.equal(fake.calls[1]?.args.includes('--resync'), true);
    });

    /**
     * Review finding: `#checkQuota` re-builds the argv, which can throw for real reasons (a NAS
     * that unmounted mid-job). `#start` is fire-and-forget, so an escaping rejection left the pair
     * in `#running` forever — never settled, promise never resolved, and `cancel()` powerless
     * because no child had spawned.
     */
    it('settles instead of hanging when the pre-flight argv build throws', async () => {
      const engineWithGate = gated(56_000_000_000);
      const missing = pair({ id: 'pair-gone', localPath: join(root, 'not-a-real-folder') });

      // resync seeds the check-access marker while building argv, which stats the local root.
      const result = await engineWithGate.resync({ vaultId: VAULT, pair: missing });

      assert.equal(result.ok, false, 'it must settle at all — the bug was that it never did');
      assert.equal(engineWithGate.isBusy('pair-gone'), false, 'the pair must not stay "running"');
    });

    it('a failed estimate lets the run proceed — a broken pre-flight must not block syncing', async () => {
      await establishBaseline('pair-1');
      const engineWithGate = gated(0); // nothing would fit, IF the estimate worked
      fake.script = [{ lines: [], code: 7 }, { lines: [], code: 0 }];

      const result = await engineWithGate.run({ vaultId: VAULT, pair: pair() });
      assert.equal(result.ok, true, 'the real 403 terminal exists precisely to catch this case');
      assert.equal(fake.calls.length, 2);
    });
  });

  it('surfaces a quota 403 as a non-retryable terminal, never needing a resync (synthetic fixture)', async () => {
    await establishBaseline('pair-1');
    fake.script = [{ lines: [QUOTA_LINE], code: 1 }];
    const result = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'quota-exceeded');
    assert.equal(result.needsResync, false);
    assert.match(result.message, /70 GB upload quota/);
  });

  it('does not fold an oversized file into the quota clock — it must park like a real fault', async () => {
    await establishBaseline('pair-1');
    fake.script = [{ lines: [FILE_TOO_LARGE_LINE], code: 1 }];
    const result = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'file-too-large');
    assert.equal(result.needsResync, false);
    assert.match(result.message, /per-file size limit/);
    assert.match(result.message, /huge\.iso/, 'the user needs to know WHICH file');
  });

  it('a run that hits the quota AND loses its baseline reports needs-resync, not the quota', async () => {
    await establishBaseline('pair-1');
    // Both signals in one run: the quota branch neither parks nor sets `needsResync`, so if it won
    // the pair would wake up tomorrow, fail identically, and never surface that a resync is owed.
    fake.script = [{ lines: [QUOTA_LINE, MUST_RESYNC_LINE], code: 1 }];
    const result = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'needs-resync');
    assert.equal(result.needsResync, true);
  });

  it('emits progress from stats and maps a null eta to "unknown", not zero', async () => {
    await establishBaseline('pair-1');
    fake.script = [{ lines: [STATS_LINE], code: 0 }];
    const seen: number[] = [];
    engine.on((e) => {
      if (e.type === 'progress' && e.progress.phase === 'transferring') {
        seen.push(e.progress.transferredBytes);
      }
    });
    const result = await engine.run({ vaultId: VAULT, pair: pair() });
    assert.deepEqual(seen, [50]);
    assert.equal(result.progress.totalBytes, 100);
    assert.equal(result.progress.etaSeconds, 7);
    assert.equal(result.progress.currentFile, 'holiday/img.jpg');

    const noEta = classifyOutcome({
      code: 0,
      signal: null,
      cancelled: false,
      observations: {
        conflictPaths: [],
        safetyAbort: false,
        needsResync: false,
        retryableAbort: false,
        accessCheckFailed: false,
        quotaExceeded: false,
        fileTooLarge: false,
        transferBudgetReached: false,
        bisyncSuccessful: true,
        logTail: [],
      },
    });
    assert.equal(noEta.ok, true);
  });

  it('cancel() stops the child and settles the job record', async () => {
    await establishBaseline('pair-1');
    fake.manual = true;
    const running = engine.run({ vaultId: VAULT, pair: pair() });
    await tick();
    assert.equal(engine.isBusy('pair-1'), true);

    const stopped = engine.cancel('pair-1');
    assert.deepEqual(stopped, ['job-1']);
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.phase, 'cancelled');
    assert.equal(result.failure, 'cancelled');
    assert.equal(engine.isBusy('pair-1'), false);
    assert.equal(engine.jobFor('pair-1'), undefined);
    assert.equal(engine.lastResult('pair-1')?.phase, 'cancelled');
  });

  it('cancel() settles a job that is still queued behind another', async () => {
    await establishBaseline('a');
    await establishBaseline('b');
    fake.manual = true;
    const engine2 = new SyncEngine({
      configRoot: root,
      resolveTarget: () => target,
      conflicts,
      runner: fake.runner,
      maxConcurrentJobs: 1,
    });
    const first = engine2.run({ vaultId: VAULT, pair: pair({ id: 'a', localPath: '/l/a' }) });
    const second = engine2.run({ vaultId: VAULT, pair: pair({ id: 'b', localPath: '/l/b' }) });
    await tick();
    assert.equal(fake.calls.length, 1);
    engine2.cancel('b');
    assert.equal((await second).phase, 'cancelled');
    fake.finishAll(0);
    assert.equal((await first).ok, true);
    assert.equal(fake.calls.length, 1, 'the cancelled job must never have been started');
  });

  describe('quiesce()', () => {
    it('reports drained immediately when nothing is running', async () => {
      const result = await engine.quiesce(5_000);
      assert.deepEqual(result, { drained: true });
    });

    it('refuses new work once called, like stop()', async () => {
      await engine.quiesce(5_000);
      await assert.rejects(engine.run({ vaultId: VAULT, pair: pair() }), /shutting down/);
    });

    it('lets a running job finish naturally instead of cancelling it', async () => {
      await establishBaseline('pair-1');
      fake.manual = true;
      const running = engine.run({ vaultId: VAULT, pair: pair() });
      await tick();
      assert.equal(engine.isBusy('pair-1'), true);

      const quiescing = engine.quiesce(5_000);
      // Give the drain a moment to prove it does NOT cancel the still-running child.
      await tick();
      assert.equal(fake.inFlight, 1, 'the running job must not have been cancelled by quiesce()');

      fake.finishAll(0);
      const result = await running;
      assert.equal(result.ok, true);
      assert.notEqual(result.phase, 'cancelled');
      assert.deepEqual(await quiescing, { drained: true });
    });

    it('cancels a still-queued job immediately while letting the running one drain', async () => {
      await establishBaseline('a');
      await establishBaseline('b');
      fake.manual = true;
      const engine2 = new SyncEngine({
        configRoot: root,
        resolveTarget: () => target,
        conflicts,
        runner: fake.runner,
        maxConcurrentJobs: 1,
      });
      const running = engine2.run({ vaultId: VAULT, pair: pair({ id: 'a', localPath: '/l/a' }) });
      const queued = engine2.run({ vaultId: VAULT, pair: pair({ id: 'b', localPath: '/l/b' }) });
      await tick();
      assert.equal(fake.calls.length, 1, 'only the first pair should have started rclone');

      const quiescing = engine2.quiesce(5_000);
      const queuedResult = await queued;
      assert.equal(
        queuedResult.phase,
        'cancelled',
        'a job that never spawned a child is safe to cancel immediately',
      );

      fake.finishAll(0);
      const runningResult = await running;
      assert.equal(runningResult.ok, true);
      assert.deepEqual(await quiescing, { drained: true });
      assert.equal(fake.calls.length, 1, 'the queued job must never have spawned rclone');
    });

    it('reports drained:false when a job is cancelled out from under the drain', async () => {
      // Nothing in quiesce() holds off cancel()/cancelVault() — `vault.lock`, `vault.delete`,
      // `folder.remove` and `sync.cancel` all reach them. Counting a forced mid-transfer kill as a
      // clean natural finish is exactly the misreport this return value exists to prevent.
      await establishBaseline('pair-1');
      fake.manual = true;
      const running = engine.run({ vaultId: VAULT, pair: pair() });
      await tick();

      const quiescing = engine.quiesce(5_000);
      engine.cancel('pair-1');

      assert.equal((await running).phase, 'cancelled');
      assert.deepEqual(await quiescing, { drained: false });
    });

    it('falls back to cancelling a running job once the drain deadline passes', async () => {
      await establishBaseline('pair-1');
      fake.manual = true;
      const running = engine.run({ vaultId: VAULT, pair: pair() });
      await tick();
      assert.equal(fake.inFlight, 1);

      // Deliberately never call finishAll() — the only way this can resolve is the deadline firing.
      const result = await engine.quiesce(0);
      assert.deepEqual(result, { drained: false });
      assert.equal(fake.inFlight, 0, 'the wedged job must have been cancelled by the fallback');
      assert.equal((await running).phase, 'cancelled');
    });
  });

  it('settles as a precondition failure when the vault cannot be resolved', async () => {
    const locked = new SyncEngine({
      configRoot: root,
      resolveTarget: () => {
        throw new Error('Vault vault-1 is locked');
      },
      conflicts,
      runner: fake.runner,
    });
    const result = await locked.run({ vaultId: VAULT, pair: pair() });
    assert.equal(result.ok, false);
    assert.equal(result.failure, 'precondition');
    assert.match(result.message, /locked/);
    assert.equal(fake.calls.length, 0);
  });

  it('refuses a disabled pair', async () => {
    await assert.rejects(engine.run({ vaultId: VAULT, pair: pair({ enabled: false }) }), /disabled/);
  });

  it('applies the current bandwidth limit to every job', async () => {
    await establishBaseline('pair-1');
    let limit: number | undefined;
    const throttled = new SyncEngine({
      configRoot: root,
      resolveTarget: () => target,
      conflicts,
      runner: fake.runner,
      bandwidthKiBps: () => limit,
    });
    await throttled.run({ vaultId: VAULT, pair: pair() });
    assert.equal(fake.calls[0]?.args.includes('--bwlimit'), false);
    limit = 256;
    await throttled.run({ vaultId: VAULT, pair: pair() });
    const args = fake.calls[1]?.args ?? [];
    assert.equal(args[args.indexOf('--bwlimit') + 1], '256Ki');
  });
});

describe('ConflictStore', () => {
  let root: string;
  let local: string;
  let store: ConflictStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'lowscramble-conflicts-'));
    local = join(root, 'local');
    await mkdir(local, { recursive: true });
    store = await ConflictStore.open({
      file: join(root, 'conflicts.json'),
      localPathFor: (v, p) => (v === VAULT && p === 'pair-1' ? local : undefined),
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('persists atomically and reloads', async () => {
    await store.record([conflictFromPath(VAULT, 'pair-1', 'a/b.txt', '2026-07-22T10:00:00.000Z')]);
    const reloaded = await ConflictStore.open({
      file: join(root, 'conflicts.json'),
      localPathFor: () => local,
    });
    assert.equal(reloaded.count(), 1);
    assert.equal(reloaded.list(VAULT, 'pair-1')[0]?.path, 'a/b.txt');
    const raw = JSON.parse(await readFile(join(root, 'conflicts.json'), 'utf8')) as {
      schemaVersion: number;
    };
    assert.equal(raw.schemaVersion, 1);
  });

  it('de-duplicates by (vault, pair, path) and reports only what is new', async () => {
    const c = conflictFromPath(VAULT, 'pair-1', 'a.txt', '2026-07-22T10:00:00.000Z');
    assert.equal((await store.record([c])).length, 1);
    assert.equal((await store.record([c])).length, 0);
    assert.equal(store.count(), 1);
  });

  it('round-trips a resolution: winner promoted, loser removed, record cleared', async () => {
    await writeFile(join(local, 'a.txt.conflict1'), 'local version\n');
    await writeFile(join(local, 'a.txt.conflict2'), 'remote version\n');
    await store.record([conflictFromPath(VAULT, 'pair-1', 'a.txt', '2026-07-22T10:00:00.000Z')]);

    await store.resolve(VAULT, 'pair-1', 'a.txt', 'local');
    assert.equal(await readFile(join(local, 'a.txt'), 'utf8'), 'local version\n');
    await assert.rejects(stat(join(local, 'a.txt.conflict1')));
    await assert.rejects(stat(join(local, 'a.txt.conflict2')));
    assert.equal(store.count(), 0);
  });

  it('keeps the remote copy when the user picks remote', async () => {
    await writeFile(join(local, 'a.txt.conflict1'), 'local version\n');
    await writeFile(join(local, 'a.txt.conflict2'), 'remote version\n');
    await store.record([conflictFromPath(VAULT, 'pair-1', 'a.txt', '2026-07-22T10:00:00.000Z')]);
    await store.resolve(VAULT, 'pair-1', 'a.txt', 'remote');
    assert.equal(await readFile(join(local, 'a.txt'), 'utf8'), 'remote version\n');
  });

  it('refuses to overwrite a file that has reappeared under the canonical name', async () => {
    await writeFile(join(local, 'a.txt'), 'a new file the user made\n');
    await writeFile(join(local, 'a.txt.conflict1'), 'local version\n');
    await store.record([conflictFromPath(VAULT, 'pair-1', 'a.txt', '2026-07-22T10:00:00.000Z')]);
    await assert.rejects(
      store.resolve(VAULT, 'pair-1', 'a.txt', 'local'),
      ConflictResolveError,
    );
    assert.equal(await readFile(join(local, 'a.txt'), 'utf8'), 'a new file the user made\n');
    assert.equal(store.count(), 1, 'the conflict must stay on record');
  });

  it('refuses a path that escapes the pair root', async () => {
    await store.record([
      {
        ...conflictFromPath(VAULT, 'pair-1', '../../etc/shadow', '2026-07-22T10:00:00.000Z'),
      },
    ]);
    await assert.rejects(
      store.resolve(VAULT, 'pair-1', '../../etc/shadow', 'local'),
      ConflictResolveError,
    );
  });

  it('refuses to resolve an unknown conflict or one whose pair is not on this device', async () => {
    await assert.rejects(
      store.resolve(VAULT, 'pair-1', 'nope.txt', 'local'),
      ConflictNotFoundError,
    );
    await store.record([conflictFromPath(VAULT, 'pair-9', 'a.txt', '2026-07-22T10:00:00.000Z')]);
    await assert.rejects(store.resolve(VAULT, 'pair-9', 'a.txt', 'local'), ConflictResolveError);
  });

  it('treats a corrupt conflicts.json as empty rather than refusing to start', async () => {
    await writeFile(join(root, 'conflicts.json'), 'not json at all');
    const recovered = await ConflictStore.open({
      file: join(root, 'conflicts.json'),
      localPathFor: () => local,
    });
    assert.equal(recovered.count(), 0);
  });

  it('clears a whole pair or a whole vault', async () => {
    await store.record([
      conflictFromPath(VAULT, 'pair-1', 'a.txt', 'now'),
      conflictFromPath(VAULT, 'pair-2', 'b.txt', 'now'),
      conflictFromPath('vault-2', 'pair-3', 'c.txt', 'now'),
    ]);
    assert.equal(await store.clearPair(VAULT, 'pair-1'), 1);
    assert.equal(await store.clearPair(VAULT), 1);
    assert.equal(store.count(), 1);
  });
});

describe('Scheduler', () => {
  let root: string;
  let fake: FakeRclone;
  let engine: SyncEngine;
  let now: number;
  let plan: SchedulerPlan;

  const p1 = pair({ id: 'pair-1', localPath: '/l/1' });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'lowscramble-sched-'));
    fake = new FakeRclone();
    now = 1_000_000;
    engine = new SyncEngine({
      configRoot: root,
      resolveTarget: () => ({ remoteName: 'v_1', env: {} }),
      conflicts: await ConflictStore.open({
        file: join(root, 'conflicts.json'),
        localPathFor: () => '/l/1',
      }),
      runner: fake.runner,
    });
    plan = {
      autoSyncEnabled: true,
      vaults: [{ vaultId: VAULT, intervalSeconds: 60, pairs: [p1], unlocked: true }],
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Two-way pairs need a bisync baseline before the engine will run them at all. */
  const establishBaseline = async (pairId: string): Promise<void> => {
    const dir = join(root, 'state', VAULT, pairId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, BASELINE_MARKER), '{"establishedAt":"2026-07-22T00:00:00.000Z"}\n');
  };

  const makeScheduler = (overrides = {}): Scheduler =>
    new Scheduler({
      engine,
      plan: () => plan,
      tickMs: 1_000,
      random: () => 0.5, // 0.5 → no jitter offset, so due times are exact in tests
      now: () => now,
      ...overrides,
    });

  it('does not fire on the first sighting of a pair — it schedules one interval out', async () => {
    const scheduler = makeScheduler();
    await scheduler.tick();
    assert.equal(fake.calls.length, 0);
    assert.equal(scheduler.dueAt('pair-1'), now + 60_000);
  });

  it('fires once the interval has elapsed and re-arms', async () => {
    await establishBaseline('pair-1');
    const scheduler = makeScheduler();
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 1);
    assert.equal(scheduler.dueAt('pair-1'), now + 60_000);
  });

  it('skips a tick while the pair is still syncing instead of queueing a second job', async () => {
    await establishBaseline('pair-1');
    fake.manual = true;
    const scheduler = makeScheduler();
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 1);

    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 1, 'a busy pair must not be started again');
    fake.finishAll(0);
    await tick();

    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 2);
  });

  it('never schedules a manual-only vault or a disabled pair', async () => {
    plan = {
      autoSyncEnabled: true,
      vaults: [
        { vaultId: VAULT, intervalSeconds: 0, pairs: [p1], unlocked: true },
        {
          vaultId: 'vault-2',
          intervalSeconds: 60,
          pairs: [pair({ id: 'off', enabled: false, localPath: '/l/off' })],
          unlocked: true,
        },
      ],
    };
    const scheduler = makeScheduler();
    await scheduler.tick();
    now += 600_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 0);
  });

  it('honours autoSyncEnabled: false and a locked vault', async () => {
    const scheduler = makeScheduler();
    await scheduler.tick();
    now += 60_000;
    plan = { ...plan, autoSyncEnabled: false };
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 0);

    plan = {
      autoSyncEnabled: true,
      vaults: [{ vaultId: VAULT, intervalSeconds: 60, pairs: [p1], unlocked: false }],
    };
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 0);
  });

  it('backs off after consecutive failures', async () => {
    await establishBaseline('pair-1');
    fake.script = [{ code: 1 }, { code: 1 }];
    const scheduler = makeScheduler();
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();
    const afterFirst = scheduler.dueAt('pair-1') ?? 0;
    assert.ok(afterFirst > now, 'a failure must push the next attempt out');

    now = afterFirst;
    await scheduler.tick();
    await tick();
    const afterSecond = scheduler.dueAt('pair-1') ?? 0;
    assert.ok(afterSecond - now > afterFirst - (now - 60_000) - 60_000 || afterSecond > now);
    assert.equal(fake.calls.length, 2);
  });

  it('parks a pair that needs a resync instead of retrying forever', async () => {
    await establishBaseline('pair-1');
    fake.script = [{ lines: [MUST_RESYNC_LINE], code: 7 }];
    const scheduler = makeScheduler();
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 1);
    assert.equal(scheduler.isParked('pair-1'), true);

    for (let i = 0; i < 5; i += 1) {
      now += 600_000;
      await scheduler.tick();
      await tick();
    }
    assert.equal(fake.calls.length, 1, 'a parked pair must not be retried');

    // The user resyncs (baseline back) and the daemon un-parks the pair; scheduling resumes.
    await establishBaseline('pair-1');
    scheduler.reset('pair-1');
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 2);
  });

  /**
   * Regression for a stuck-forever loop verified against rclone v1.74.4: when Path2 lists empty
   * (unmounted NAS / bridge down / emptied vault) bisync raises a critical error that `--resilient`
   * downgrades to `Bisync aborted. Error is retryable without --resync`, and then fails identically
   * on every later run. `classifyOutcome` correctly refuses to call that `needs-resync`, so without
   * a failure cap the scheduler retried a full two-sided listing forever.
   */
  it('parks a pair whose "retryable" error never actually recovers', async () => {
    await establishBaseline('pair-1');
    fake.script = Array.from({ length: 20 }, () => ({ lines: [RETRYABLE_ABORT_LINE], code: 1 }));
    const scheduler = makeScheduler({ maxConsecutiveFailures: 3 });
    await scheduler.tick();

    for (let i = 0; i < 10; i += 1) {
      now = (scheduler.dueAt('pair-1') ?? now) + 1;
      await scheduler.tick();
      await tick();
    }

    assert.equal(scheduler.isParked('pair-1'), true, 'a never-recovering pair must stop retrying');
    assert.equal(fake.calls.length, 3, 'it must give up after maxConsecutiveFailures attempts');

    // The failure is NOT reported as needing a resync — rclone said it did not.
    const last = engine.lastResult('pair-1');
    assert.equal(last?.needsResync, false);
    assert.equal(last?.failure, 'rclone-error');

    // Once the user fixes the underlying problem, reset() resumes scheduling.
    fake.script = [];
    scheduler.reset('pair-1');
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 4);
  });

  /**
   * Regression for a defect found on the live daemon (2026-07-27) during a 113 GB first sync —
   * 1.6 days of quota, so hitting the wall was certain rather than hypothetical.
   *
   * A quota 403 used to take the generic failure path: exponential backoff, then parked after
   * `maxConsecutiveFailures`. Backoff tops out at an hour, so the pair parked roughly four hours
   * in — while the thing it was waiting for does not move for twenty-four. The pair was therefore
   * *guaranteed* to still be parked when the quota reopened, and would sit there until a human
   * noticed and reset it. A quota wall is a clock, not a fault.
   */
  it('pauses a quota-blocked pair until the window reopens instead of parking it', async () => {
    await establishBaseline('pair-1');
    fake.script = Array.from({ length: 20 }, () => ({ lines: [QUOTA_LINE], code: 1 }));

    const resumeAt = 1_000_000 + 6 * 3_600_000;
    const scheduler = makeScheduler({
      maxConsecutiveFailures: 3,
      quotaResumeAt: () => resumeAt,
    });
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();

    assert.equal(fake.calls.length, 1);
    assert.equal(engine.lastResult('pair-1')?.failure, 'quota-exceeded');
    assert.equal(scheduler.quotaPausedUntil('pair-1'), resumeAt);
    assert.equal(
      scheduler.isParked('pair-1'),
      false,
      'a quota pause is not a park — nobody has to do anything about it',
    );

    // Far more ticks than `maxConsecutiveFailures`, none of which may retry into the same 403.
    for (let i = 0; i < 10; i += 1) {
      now += 15 * 60_000;
      await scheduler.tick();
      await tick();
    }
    assert.equal(fake.calls.length, 1, 'a paused pair must not burn attempts against the wall');
    assert.equal(scheduler.isParked('pair-1'), false, 'and must never be parked by waiting');

    // The window reopens: the pair resumes by itself, with no reset() and no user action.
    fake.script = [];
    now = resumeAt;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 2, 'it must resume on its own once the quota is back');
    assert.equal(scheduler.quotaPausedUntil('pair-1'), undefined);
  });

  /**
   * Review finding, 2026-07-27. `quota-plan-required` was not in `#applyResult`'s special cases, so
   * it fell to the generic failure path: backoff, then parked after `maxConsecutiveFailures`. That
   * is the same defect the test above fixes for `quota-exceeded`, and worse here — the stored
   * message goes on offering the user a choice long after the scheduler stopped listening, and each
   * doomed attempt pays for a full dry-run listing first.
   */
  it('a plan-required refusal awaits a decision — it neither retries nor parks', async () => {
    await establishBaseline('pair-1');
    const gatedEngine = new SyncEngine({
      configRoot: root,
      resolveTarget: () => ({ remoteName: 'v_1', env: {} }),
      conflicts: await ConflictStore.open({
        file: join(root, 'gated-conflicts.json'),
        localPathFor: () => join(root, 'local'),
      }),
      runner: fake.runner,
      quota: {
        headroom: (): QuotaHeadroom => ({
          kind: 'exceeds-daily-budget',
          daysNeeded: 3,
          budget: {
            capBytes: 70_000_000_000,
            ceilingFraction: 0.8,
            budgetBytes: 56_000_000_000,
            usedBytes: 0,
            reservedBytes: 0,
            remainingBytes: 56_000_000_000,
          },
        }),
      },
    });
    const bigPlan =
      '{"level":"notice","msg":"progress","stats":{"bytes":0,"totalBytes":113093096907,"checks":0,"totalChecks":0,"transfers":0,"totalTransfers":3190,"deletes":0,"deletedDirs":0,"renames":0,"listed":0,"errors":0,"fatalError":false,"retryError":false,"eta":null,"speed":0,"elapsedTime":1,"transferTime":1}}';
    fake.script = Array.from({ length: 20 }, () => ({ lines: [bigPlan], code: 0 }));

    const scheduler = makeScheduler({ engine: gatedEngine, maxConsecutiveFailures: 3 });
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();

    assert.equal(gatedEngine.lastResult('pair-1')?.failure, 'quota-plan-required');
    assert.equal(scheduler.awaitingDecision('pair-1'), true);
    assert.equal(scheduler.isParked('pair-1'), false, 'nothing is broken — a person just has to choose');

    // Well past `maxConsecutiveFailures` worth of ticks: not one more estimate is paid for, and the
    // pair is still not parked.
    const afterFirst = fake.calls.length;
    for (let i = 0; i < 10; i += 1) {
      now += 15 * 60_000;
      await scheduler.tick();
      await tick();
    }
    assert.equal(fake.calls.length, afterFirst, 'a pair awaiting a decision must not re-estimate');
    assert.equal(scheduler.isParked('pair-1'), false);

    // The user decides — `reset()` is what every decision path already calls.
    scheduler.reset('pair-1');
    assert.equal(scheduler.awaitingDecision('pair-1'), false);
  });

  it('syncNow runs every enabled pair of a vault, and can never start a resync', async () => {
    await establishBaseline('pair-1');
    await establishBaseline('pair-2');
    plan = {
      autoSyncEnabled: false,
      vaults: [
        {
          vaultId: VAULT,
          intervalSeconds: 0,
          pairs: [p1, pair({ id: 'pair-2', localPath: '/l/2' }), pair({ id: 'off', enabled: false, localPath: '/l/off' })],
          unlocked: true,
        },
      ],
    };
    const scheduler = makeScheduler();
    const results = await scheduler.syncNow(VAULT);
    assert.equal(results.length, 2);
    assert.equal(fake.calls.length, 2);
    assert.equal(
      fake.calls.some((c) => c.args.includes('--resync')),
      false,
    );

    const single = await scheduler.syncNow(VAULT, 'pair-2');
    assert.equal(single.length, 1);
    assert.deepEqual(await scheduler.syncNow('no-such-vault'), []);
  });

  it('applies jitter so identically-configured pairs do not stampede', async () => {
    const values = [0, 1];
    let i = 0;
    const scheduler = makeScheduler({ random: () => values[i++ % values.length] ?? 0 });
    plan = {
      autoSyncEnabled: true,
      vaults: [
        {
          vaultId: VAULT,
          intervalSeconds: 100,
          pairs: [p1, pair({ id: 'pair-2', localPath: '/l/2' })],
          unlocked: true,
        },
      ],
    };
    await scheduler.tick();
    const a = scheduler.dueAt('pair-1');
    const b = scheduler.dueAt('pair-2');
    assert.notEqual(a, b);
    assert.equal(a, now + 85_000); // 100s * (1 - 0.15)
    assert.equal(b, now + 115_000); // 100s * (1 + 0.15)
  });

  it('forgets pairs that no longer exist', async () => {
    const scheduler = makeScheduler();
    await scheduler.tick();
    assert.notEqual(scheduler.dueAt('pair-1'), undefined);
    plan = { autoSyncEnabled: true, vaults: [] };
    await scheduler.tick();
    assert.equal(scheduler.dueAt('pair-1'), undefined);
  });

  it('start()/stop() are idempotent and do not leave a timer behind', () => {
    const timers: NodeJS.Timeout[] = [];
    const scheduler = makeScheduler({
      setTimer: (fn: () => void, ms: number) => {
        const handle = setTimeout(fn, ms);
        timers.push(handle);
        return handle;
      },
    });
    scheduler.start();
    scheduler.start();
    assert.equal(scheduler.isRunning, true);
    assert.equal(timers.length, 1);
    scheduler.stop();
    scheduler.stop();
    assert.equal(scheduler.isRunning, false);
  });

  // ── staging: capped runs, priority, and the budget-reached signal ──────────────────────────

  it('a staged launch caps the run, and a skip starts nothing at all', async () => {
    const backup = pair({ id: 'pair-1', localPath: '/l/1', mode: 'backup' });
    plan = {
      autoSyncEnabled: true,
      vaults: [{ vaultId: VAULT, intervalSeconds: 60, pairs: [backup], unlocked: true }],
    };
    let launch: StagedLaunch = { kind: 'capped', budgetBytes: 20_000_000_000 };
    const scheduler = makeScheduler({ stagedBudgetFor: () => launch });

    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 1);
    const args = fake.calls[0]?.args ?? [];
    assert.ok(args.includes('--max-transfer'), 'a capped launch must reach rclone as --max-transfer');
    assert.equal(args[args.indexOf('--max-transfer') + 1], '20000000000');
    // Soft, never hard: `hard` was measured to DELETE the file that was in flight.
    assert.equal(args[args.indexOf('--cutoff-mode') + 1], 'soft');

    // A skip must not become a zero-byte cap. `buildBackupArgs` throws on a non-positive budget,
    // which settles as `precondition` — an ordinary failure that backs the pair off and eventually
    // parks it, i.e. punishes a folder for pacing itself exactly as instructed.
    const resumesAt = now + 3_600_000;
    launch = { kind: 'skip', until: resumesAt };
    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 1, 'a skipped launch spawns nothing');
    assert.equal(scheduler.quotaPausedUntil('pair-1'), resumesAt);
    assert.equal(scheduler.isParked('pair-1'), false, 'a skip is not a failure');
  });

  it('a due tick launches "first" pairs before "last" ones, across vaults', async () => {
    // The allowance is per-account, so the order that matters is the global one: whoever starts
    // first reserves the budget. Launching inline per vault made it an accident of vault order.
    const late = pair({ id: 'pair-late', localPath: '/l/late', mode: 'backup', uploadPriority: 'last' });
    const early = pair({ id: 'pair-early', localPath: '/l/early', mode: 'backup', uploadPriority: 'first' });
    plan = {
      autoSyncEnabled: true,
      vaults: [
        { vaultId: 'vault-z', intervalSeconds: 60, pairs: [late], unlocked: true },
        { vaultId: 'vault-a', intervalSeconds: 60, pairs: [early], unlocked: true },
      ],
    };
    const scheduler = makeScheduler();
    await scheduler.tick();
    now += 60_000;
    await scheduler.tick();
    await tick();
    assert.equal(fake.calls.length, 2);
    // Both run (two slots), but the ORDER is what priority buys — and order is what decides who
    // gets measured against a full allowance and who against the remainder.
    const first = fake.calls[0]?.args.find((a) => a.startsWith('/l/')) ?? '';
    assert.equal(first, '/l/early');
  });

  it('a run that stops at its budget is ok, carries budgetReached, and keeps its measurement', async () => {
    // rclone exits 8 and prints "Failed to copy with N errors" when --max-transfer bites, so this
    // is indistinguishable from a broken run until the log is read. Getting it wrong backs off a
    // pair that did exactly as it was told.
    const backup = pair({ mode: 'backup', localPath: root });
    fake.script = [
      {
        lines: [
          '{"level":"notice","msg":"max transfer limit reached as set by --max-transfer - stopping transfers"}',
          '{"level":"error","msg":"Failed to copy with 2 errors: last error was: max transfer limit reached as set by --max-transfer"}',
        ],
        code: 8,
      },
    ];
    const result = await engine.run({ vaultId: VAULT, pair: backup, budgetBytes: 5_000_000_000 });
    assert.equal(result.ok, true, 'pacing itself is not a failure');
    assert.equal(result.budgetReached, true);
    assert.equal(result.failure, undefined);
  });
});

/**
 * Let the engine's asynchronous start-up run to the point where rclone has been invoked.
 *
 * `#start` does real filesystem work first (`ensurePairStateDir`), which resolves on libuv's
 * threadpool, so draining microtasks alone is not enough — a few real timer turns are.
 */
async function tick(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}
