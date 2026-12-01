/**
 * Being signed out is a clock, not a fault — the scheduler side.
 *
 * The live defect: while the Scramble session was gone, the bridge sat in `logged-out` (down by
 * design, never restarted) but the folder-sync scheduler kept launching runs; each failed as an
 * ordinary retryable error, and after 8 consecutive failures the pair was PARKED — "a human must
 * act". Signing in again restarted the bridge and rclone but left the pairs parked, so the folders
 * silently stayed un-synced until someone pressed "Sync now" on each.
 *
 * The fix mirrors the upstream-outage one: while `signedOut()` is true, due pairs are not launched
 * (their `dueAt` moves one `upstreamRetrySeconds` look-ahead out instead of a whole interval), and
 * a run that still fails is NOT counted against `maxConsecutiveFailures` — but it IS marked, so
 * `resumeAfterSignedOut()` (the daemon calls it on a successful login) can forgive exactly the
 * pairs whose last failure happened while signed out. What must NOT change: everything else.
 * Eight consecutive real failures still park a pair, a `needs-resync` still parks immediately and
 * stays parked across a login, and a scheduler constructed without the option behaves byte-for-byte
 * like before. `auth-failed` is deliberately not part of this: the daemon wires `signedOut` to the
 * bridge's `logged-out` condition ONLY, so a credential failure keeps the ordinary path.
 *
 * The harness mirrors `scheduler-outage.test.ts` (injected `now`/`random`, `jitterRatio: 0` so due
 * times are exact, a scripted fake engine), so a signed-out stretch of any length runs in
 * milliseconds.
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Scheduler, type SchedulerPlan } from './Scheduler.js';
import type { SyncEngine } from './SyncEngine.js';
import type { FolderPair } from '../vaults/types.js';
import type { SyncFailureKind, SyncJobResult } from './types.js';

const VAULT = 'vault-1';
const VAULT2 = 'vault-2';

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
    startedAt: '2026-11-13T12:00:00.000Z',
    finishedAt: '2026-11-13T12:00:01.000Z',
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

test('20 scheduler rounds while signedOut() is true: zero launches, nothing parked', async () => {
  let signedOut = true;
  const scheduler = makeScheduler({ signedOut: () => signedOut });

  await scheduler.tick(); // first sighting: one full interval (600 s) out, nothing launches
  assert.equal(fake.calls, 0);
  assert.equal(scheduler.dueAt('pair-1'), now + 600_000);

  for (let i = 0; i < 20; i += 1) {
    now += 600_000; // past the re-armed look-ahead, so the pair is due again every round
    await scheduler.tick();
  }
  assert.equal(fake.calls, 0, 'nothing launches into a missing session');
  assert.equal(
    scheduler.isParked('pair-1'),
    false,
    '20 due rounds while signed out must not park the pair',
  );

  signedOut = false; // the user logs in
  now += 60_000; // the look-ahead the signed-out branch re-armed to
  await scheduler.tick();
  await flush();
  assert.equal(fake.calls, 1, 'the next due run launches by itself after sign-in');
});

test('20 failures while signed out are neither counted nor reset — and a login forgives them', async () => {
  fake.outcomes = ['rclone-error'];
  let signedOut = false;
  const scheduler = makeScheduler({ signedOut: () => signedOut, maxConsecutiveFailures: 8 });
  await scheduler.tick(); // create the pair's state, as the scheduled path would have

  signedOut = true;
  for (let i = 0; i < 20; i += 1) {
    const [result] = await scheduler.syncNow(VAULT);
    assert.equal(result?.ok, false);
  }
  assert.equal(
    scheduler.isParked('pair-1'),
    false,
    '20 failures while signed out must not park a pair whose budget is 8',
  );

  // The login:
  signedOut = false;
  scheduler.resumeAfterSignedOut();
  for (let i = 0; i < 7; i += 1) {
    await scheduler.syncNow(VAULT);
  }
  assert.equal(
    scheduler.isParked('pair-1'),
    false,
    '7 real failures after the login must not park — the signed-out failures were forgiven, and ' +
      'had neither consumed the give-up budget nor reset it',
  );
  await scheduler.syncNow(VAULT);
  assert.equal(
    scheduler.isParked('pair-1'),
    true,
    'the 8th real failure parks — exactly the pre-existing behaviour',
  );
});

test('resumeAfterSignedOut forgives a pair whose last failure was during sign-out — and only that pair', async () => {
  const p2 = pair({ id: 'pair-2', localPath: '/l/2' });
  plan.vaults = [
    { vaultId: VAULT, intervalSeconds: 600, pairs: [p1], unlocked: true },
    { vaultId: VAULT2, intervalSeconds: 600, pairs: [p2], unlocked: true },
  ];
  fake.outcomes = ['rclone-error'];
  let signedOut = false;
  const scheduler = makeScheduler({ signedOut: () => signedOut, maxConsecutiveFailures: 8 });
  await scheduler.tick();

  // Five real failures on both pairs.
  for (let i = 0; i < 5; i += 1) {
    await scheduler.syncNow(VAULT);
    await scheduler.syncNow(VAULT2);
  }

  // The session is lost. pair-1 keeps failing (e.g. manual "Sync now" attempts); pair-2 has no
  // signed-out failures at all.
  signedOut = true;
  for (let i = 0; i < 10; i += 1) {
    await scheduler.syncNow(VAULT);
  }

  // The login forgives pair-1 — without it, 5 real + 10 signed-out-adjacent failures would have
  // parked it long ago — but must leave pair-2's count alone: its failures were all real.
  signedOut = false;
  scheduler.resumeAfterSignedOut();

  for (let i = 0; i < 7; i += 1) {
    await scheduler.syncNow(VAULT);
  }
  assert.equal(
    scheduler.isParked('pair-1'),
    false,
    'after the login the forgiven pair tolerates 7 more real failures',
  );
  await scheduler.syncNow(VAULT);
  assert.equal(scheduler.isParked('pair-1'), true, 'and parks on the 8th, as always');

  for (let i = 0; i < 3; i += 1) {
    await scheduler.syncNow(VAULT2);
  }
  assert.equal(
    scheduler.isParked('pair-2'),
    true,
    '5 real failures + 3 more = 8 parks pair-2 — a login is not a pardon for genuine failures',
  );
});

test('a pair parked for needs-resync BEFORE the sign-out stays parked across the login', async () => {
  fake.outcomes = ['needs-resync'];
  let signedOut = false;
  const scheduler = makeScheduler({ signedOut: () => signedOut, maxConsecutiveFailures: 8 });
  await scheduler.tick();

  const [resync] = await scheduler.syncNow(VAULT);
  assert.equal(resync?.needsResync, true);
  assert.equal(scheduler.isParked('pair-1'), true, 'parked for its own reason');

  // The session is lost; manual runs keep failing while signed out.
  signedOut = true;
  fake.outcomes = ['rclone-error'];
  for (let i = 0; i < 5; i += 1) {
    await scheduler.syncNow(VAULT);
  }

  // The login must NOT lift the park — nothing about the signed-out stretch changed why it parked.
  scheduler.resumeAfterSignedOut();
  signedOut = false;
  assert.equal(
    scheduler.isParked('pair-1'),
    true,
    'a needs-resync park predating the sign-out survives the login (2026-11 regression test)',
  );
});

test('a pair awaiting a quota decision is not silently resumed by a login either', async () => {
  fake.outcomes = ['rclone-error'];
  let signedOut = false;
  const scheduler = makeScheduler({ signedOut: () => signedOut, maxConsecutiveFailures: 8 });
  await scheduler.tick();

  signedOut = true;
  await scheduler.syncNow(VAULT); // fails while signed out — marked for forgiveness
  fake.outcomes = ['quota-plan-required'];
  await scheduler.syncNow(VAULT); // then declines: a human decision is now standing

  scheduler.resumeAfterSignedOut();
  assert.equal(
    scheduler.awaitingDecision('pair-1'),
    true,
    'the standing quota decision must survive the login — the signed-out marker was superseded',
  );
});

test('after a login, a pair that failed while signed out launches within one look-ahead — not a whole interval', async () => {
  fake.outcomes = ['rclone-error'];
  let signedOut = true;
  const scheduler = makeScheduler({ signedOut: () => signedOut });
  await scheduler.tick();

  const [failed] = await scheduler.syncNow(VAULT);
  assert.equal(failed?.ok, false);
  assert.equal(scheduler.dueAt('pair-1'), now + 60_000);

  // The login: forgive the pair. The due time is deliberately left at the signed-out look-ahead,
  // so the pair runs again within ~a minute instead of a full 600 s interval out.
  scheduler.resumeAfterSignedOut();
  fake.outcomes = ['ok'];
  signedOut = false;
  now += 60_000;
  await scheduler.tick();
  await flush();
  assert.equal(fake.calls, 2, 'the failed run plus the resumed run — no waiting a whole interval');
});

test('auth-failed keeps the ordinary failure path — the daemon wires signedOut to logged-out only', async () => {
  fake.outcomes = ['rclone-error'];
  const scheduler = makeScheduler({
    // The bridge-condition mapping lives in the daemon: `logged-out` → signedOut true,
    // `auth-failed` → never. This is the auth-failed shape.
    signedOut: () => false,
    maxConsecutiveFailures: 8,
  });
  await scheduler.tick();

  for (let i = 0; i < 8; i += 1) {
    await scheduler.syncNow(VAULT);
  }
  assert.equal(
    scheduler.isParked('pair-1'),
    true,
    '8 failures under a credential fault park the pair, exactly as before the option existed',
  );
  scheduler.resumeAfterSignedOut(); // even a stray login must not un-park it
  assert.equal(scheduler.isParked('pair-1'), true);
});

test('upstream-down behaviour is unchanged when signedOut is wired alongside it', async () => {
  let down = true;
  let signedOut = false;
  const scheduler = makeScheduler({
    upstreamDown: () => down,
    signedOut: () => signedOut,
    upstreamRetrySeconds: 30,
  });

  await scheduler.tick(); // first sighting: one full interval out
  now += 600_000;
  await scheduler.tick(); // due — but the API is down
  assert.equal(fake.calls, 0, 'nothing launches into a known outage');
  assert.equal(
    scheduler.dueAt('pair-1'),
    now + 30_000,
    'the outage look-ahead is still exactly upstreamRetrySeconds',
  );

  down = false;
  now += 30_000;
  await scheduler.tick();
  await flush();
  assert.equal(fake.calls, 1, 'the pair launches on the first tick after the API is back');
});
