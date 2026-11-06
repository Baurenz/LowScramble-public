/**
 * A Scramble Cloud outage is a clock, not a fault — the scheduler side.
 *
 * The live defect (2026-10-21, 4 h 40 min outage): the scheduler kept launching due pairs into an
 * API that answered 503 to everything, counted every doomed run against `maxConsecutiveFailures`,
 * and PARKED a folder pair after 8 failures — where it stayed after Scramble recovered, until a
 * human noticed.
 *
 * The fix: while `upstreamDown()` is true, due pairs are not launched at all (their `dueAt` moves
 * one `upstreamRetrySeconds` look-ahead out, jittered, instead of a whole schedule interval), and
 * a run that fails anyway does NOT spend the give-up budget. What must NOT change: everything else.
 * Eight consecutive real failures still park a pair, a `needs-resync` still parks immediately, and
 * a scheduler constructed without the option behaves byte-for-byte like before.
 *
 * The harness mirrors `engine.test.ts`'s Scheduler section (injected `now`/`random`/`setTimer`,
 * `jitterRatio: 0` + `random: () => 0.5` so every due time is exact), except the engine: the
 * scheduler only ever calls `engine.run()` and `engine.isBusy()`, so a hand-rolled double that
 * returns scripted `SyncJobResult`s keeps every run synchronous — no rclone, no filesystem, no
 * bisync-baseline bookkeeping.
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Scheduler, type SchedulerPlan } from './Scheduler.js';
import type { SyncEngine } from './SyncEngine.js';
import type { FolderPair } from '../vaults/types.js';
import type { SyncFailureKind, SyncJobResult } from './types.js';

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

function makeResult(pairId: string, outcome: 'ok' | SyncFailureKind): SyncJobResult {
  const ok = outcome === 'ok';
  return {
    jobId: `job-${pairId}`,
    vaultId: VAULT,
    pairId,
    kind: 'sync',
    mode: 'sync',
    trigger: 'manual',
    ok,
    phase: ok ? 'done' : 'error',
    startedAt: '2026-10-21T12:00:00.000Z',
    finishedAt: '2026-10-21T12:00:01.000Z',
    durationMs: 1_000,
    exitCode: ok ? 0 : 1,
    signal: null,
    ...(ok ? {} : { failure: outcome }),
    message: ok ? 'up to date' : `failed: ${outcome}`,
    needsResync: outcome === 'needs-resync',
    conflicts: [],
    logTail: [],
    progress: {
      vaultId: VAULT,
      pairId,
      jobId: `job-${pairId}`,
      phase: ok ? 'done' : 'error',
      transferredBytes: 0,
      files: 0,
      errors: ok ? 0 : 1,
    },
  };
}

/** Only what the scheduler touches. The last scripted outcome repeats once the list is exhausted. */
class FakeSyncEngine {
  calls = 0;
  outcomes: ('ok' | SyncFailureKind)[] = ['ok'];

  isBusy(): boolean {
    return false;
  }

  async run(request: { pair: FolderPair }): Promise<SyncJobResult> {
    this.calls += 1;
    const outcome =
      this.outcomes[Math.min(this.calls - 1, this.outcomes.length - 1)] ?? 'ok';
    return makeResult(request.pair.id, outcome);
  }
}

let fake: FakeSyncEngine;
let now: number;
let plan: SchedulerPlan;

const p1 = pair({ id: 'pair-1', localPath: '/l/1' });

beforeEach(() => {
  fake = new FakeSyncEngine();
  now = 1_000_000;
  plan = {
    autoSyncEnabled: true,
    vaults: [{ vaultId: VAULT, intervalSeconds: 600, pairs: [p1], unlocked: true }],
  };
});

const makeScheduler = (overrides = {}): Scheduler =>
  new Scheduler({
    engine: fake as unknown as SyncEngine,
    plan: () => plan,
    tickMs: 1_000,
    jitterRatio: 0,
    random: () => 0.5, // no jitter offset, so due times are exact in tests
    now: () => now,
    ...overrides,
  });

/** Scheduled launches are fire-and-forget inside `tick()`; give them a few event-loop turns. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

test('while upstreamDown() is true, a due pair is not launched — only pushed one retry look-ahead out', async () => {
  let down = true;
  const scheduler = makeScheduler({ upstreamDown: () => down });

  await scheduler.tick(); // first sighting: one full interval (600 s) out, nothing launches
  assert.equal(fake.calls, 0);
  assert.equal(scheduler.dueAt('pair-1'), now + 600_000);

  now += 600_000;
  await scheduler.tick(); // due — but the API is down
  assert.equal(fake.calls, 0, 'nothing is launched into a known outage');
  assert.equal(
    scheduler.dueAt('pair-1'),
    now + 60_000,
    'the wait is upstreamRetrySeconds (60 s), not the whole 600 s schedule interval',
  );

  down = false;
  now += 60_000;
  await scheduler.tick();
  await flush();
  assert.equal(fake.calls, 1, 'the pair launches on the first tick after the API is back');
});

test('a run that fails anyway during an outage does not spend the give-up budget', async () => {
  let down = true;
  fake.outcomes = ['rclone-error'];
  const scheduler = makeScheduler({ upstreamDown: () => down, maxConsecutiveFailures: 8 });
  await scheduler.tick(); // create the pair's state, as the scheduled path would have

  for (let i = 0; i < 20; i += 1) {
    const [result] = await scheduler.syncNow(VAULT);
    assert.equal(result?.ok, false);
  }
  assert.equal(fake.calls, 20);
  assert.equal(
    scheduler.isParked('pair-1'),
    false,
    '20 failures while upstreamDown is true must not park a pair whose budget is 8 (2026-10-21 regression)',
  );

  down = false;
  fake.outcomes = ['rclone-error'];
  const [failedAfter] = await scheduler.syncNow(VAULT);
  assert.equal(failedAfter?.ok, false);
  assert.equal(
    scheduler.isParked('pair-1'),
    false,
    'the first counted failure after the outage must not park the pair — a variant that kept ' +
      'counting during the outage would park right here (21 ≥ 8)',
  );

  fake.outcomes = ['ok'];
  const [result] = await scheduler.syncNow(VAULT);
  assert.equal(result?.ok, true, 'a success after the outage applies normally');
  assert.equal(scheduler.isParked('pair-1'), false);
});

test('an outage failure neither counts nor resets the give-up budget', async () => {
  fake.outcomes = ['rclone-error'];
  let down = false;
  const scheduler = makeScheduler({ upstreamDown: () => down, maxConsecutiveFailures: 8 });
  await scheduler.tick();

  for (let i = 0; i < 7; i += 1) {
    await scheduler.syncNow(VAULT);
  }
  assert.equal(scheduler.isParked('pair-1'), false, 'seven counted failures is still inside the budget');

  down = true;
  const [outageResult] = await scheduler.syncNow(VAULT);
  assert.equal(outageResult?.ok, false);
  assert.equal(
    scheduler.isParked('pair-1'),
    false,
    'the outage failure must not BE counted — it is not the 8th',
  );

  down = false;
  const [realResult] = await scheduler.syncNow(VAULT);
  assert.equal(realResult?.ok, false);
  assert.equal(
    scheduler.isParked('pair-1'),
    true,
    '7 + 1 = 8 parks the pair — so the outage failure must not have RESET the count either',
  );
});

test('control: the same failures with upstreamDown() false DO park the pair', async () => {
  fake.outcomes = ['rclone-error'];
  const scheduler = makeScheduler({ maxConsecutiveFailures: 8 });
  await scheduler.tick();

  for (let i = 0; i < 8; i += 1) {
    await scheduler.syncNow(VAULT);
  }
  assert.equal(fake.calls, 8);
  assert.equal(scheduler.isParked('pair-1'), true, '8 counted failures park the pair, as before');
});

test('a needs-resync failure still parks the pair even during an outage', async () => {
  const scheduler = makeScheduler({ upstreamDown: () => true, maxConsecutiveFailures: 8 });
  await scheduler.tick();
  fake.outcomes = ['needs-resync'];

  const [result] = await scheduler.syncNow(VAULT);
  assert.equal(result?.needsResync, true);
  assert.equal(
    scheduler.isParked('pair-1'),
    true,
    'needing a resync is the pair\'s own problem — the outage excuse must not cover it',
  );
});

test('default (no upstreamDown option): due pairs launch and 8 failures park, exactly as before', async () => {
  fake.outcomes = ['ok'];
  const scheduler = makeScheduler({ maxConsecutiveFailures: 8 });
  await scheduler.tick();
  now += 600_000;
  await scheduler.tick();
  await flush();
  assert.equal(fake.calls, 1, 'a due pair launches — the default must not block scheduling');

  fake.outcomes = ['rclone-error'];
  for (let i = 0; i < 7; i += 1) {
    await scheduler.syncNow(VAULT);
  }
  assert.equal(scheduler.isParked('pair-1'), false, 'seven failures is still inside the budget');
  await scheduler.syncNow(VAULT);
  assert.equal(
    scheduler.isParked('pair-1'),
    true,
    'eight failures park the pair — the pre-outage behaviour, unchanged by the new option',
  );
});

test('upstreamRetrySeconds is honoured — a due pair during an outage looks ahead exactly that far', async () => {
  const scheduler = makeScheduler({ upstreamDown: () => true, upstreamRetrySeconds: 30 });
  await scheduler.tick(); // first sighting: one full interval out
  now += 600_000;
  await scheduler.tick(); // due — but the API is down
  assert.equal(fake.calls, 0, 'nothing launches into a known outage');
  assert.equal(
    scheduler.dueAt('pair-1'),
    now + 30_000,
    'the look-ahead is exactly upstreamRetrySeconds, not the default 60 s',
  );
});

test('a run that fails anyway during an outage re-arms dueAt exactly one retry look-ahead out', async () => {
  fake.outcomes = ['rclone-error'];
  const scheduler = makeScheduler({ upstreamDown: () => true, upstreamRetrySeconds: 60 });
  await scheduler.tick(); // state created, dueAt = now + 600_000
  assert.equal(scheduler.dueAt('pair-1'), now + 600_000);

  const [result] = await scheduler.syncNow(VAULT);
  assert.equal(result?.ok, false);
  assert.equal(
    scheduler.dueAt('pair-1'),
    now + 60_000,
    '#applyResult re-arms one upstreamRetrySeconds out, not the whole schedule interval',
  );
});

test('a pair that is not due yet keeps its dueAt during an outage — the upstream check comes after the not-due skip', async () => {
  const scheduler = makeScheduler({ upstreamDown: () => true });
  await scheduler.tick(); // first sighting: dueAt = now + 600_000
  const original = scheduler.dueAt('pair-1');
  assert.equal(original, now + 600_000);

  now += 120_000; // long before the pair is due
  await scheduler.tick();
  assert.equal(
    scheduler.dueAt('pair-1'),
    original,
    'an hourly pair must not be pulled forward to now + 60 s by the outage branch',
  );
  assert.equal(fake.calls, 0);
});

test('the outage look-ahead is jittered per pair, within ±jitterRatio of upstreamRetrySeconds', async () => {
  const p2 = pair({ id: 'pair-2', localPath: '/l/2' });
  plan.vaults = [{ vaultId: VAULT, intervalSeconds: 600, pairs: [p1, p2], unlocked: true }];
  let roll = 0;
  const scheduler = makeScheduler({
    upstreamDown: () => true,
    jitterRatio: 0.5,
    random: () => {
      const v = roll % 2;
      roll += 1;
      return v; // 0, 1, 0, 1, … — deterministic per call
    },
  });

  await scheduler.tick(); // first sighting consumes 0 (pair-1) and 1 (pair-2): ±50 % of 600 s
  assert.deepEqual(
    [scheduler.dueAt('pair-1'), scheduler.dueAt('pair-2')],
    [now + 300_000, now + 900_000],
  );

  now += 900_000; // both pairs due now
  const tickAt = now;
  await scheduler.tick();
  const [d1, d2] = [scheduler.dueAt('pair-1'), scheduler.dueAt('pair-2')];
  // #jittered: round(60_000 * (1 + 0.5 * (random * 2 - 1))) → 30_000 for 0, 90_000 for 1.
  assert.deepEqual([d1, d2], [tickAt + 30_000, tickAt + 90_000]);
  assert.notEqual(d1, d2, 'the two pairs must not wake in the same tick');
  for (const d of [d1, d2]) {
    assert.ok(
      d !== undefined && d >= tickAt + 60_000 * (1 - 0.5) && d <= tickAt + 60_000 * (1 + 0.5),
      `dueAt ${String(d)} outside [now + 30_000, now + 90_000]`,
    );
  }
  assert.equal(fake.calls, 0, 'nothing launches during the outage');
});
