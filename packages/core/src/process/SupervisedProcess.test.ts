import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import {
  SupervisedProcess,
  backoffDelayMs,
  windowsTaskkillArgs,
  type ProcessLogLine,
  type SupervisedProcessOptions,
} from './index.js';

const IS_WINDOWS = process.platform === 'win32';

/** Short-lived `node -e` children keep these tests fast and platform-portable. */
function nodeChild(script: string, extra: Partial<SupervisedProcessOptions> = {}) {
  return new SupervisedProcess({
    command: process.execPath,
    args: ['-e', script],
    healthCheckIntervalMs: 0,
    stopGraceMs: 2_000,
    ...extra,
  });
}

/** A child that stays alive until signalled and prints a marker line first. */
const LIVE = 'console.log("READY");setInterval(()=>{},1e9);';
/** A child that exits immediately with a failure code. */
const DIE = 'process.exit(3);';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ── backoff (pure) ───────────────────────────────────────────────────────────

test('backoffDelayMs doubles, clamps at maxMs, and stays inside the jitter band', () => {
  const opts = { initialMs: 100, maxMs: 800, jitter: 0 };
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map((n) => backoffDelayMs(n, opts, () => 0.5)),
    [100, 200, 400, 800, 800, 800],
  );

  // A huge attempt number must not overflow into Infinity/NaN.
  assert.equal(backoffDelayMs(500, opts, () => 0.5), 800);

  // Jitter is symmetric and the result never exceeds the declared ceiling.
  const jittered = { initialMs: 1_000, maxMs: 1_000, jitter: 0.3 };
  assert.equal(backoffDelayMs(1, jittered, () => 0), 700);
  assert.equal(backoffDelayMs(1, jittered, () => 1), 1_000); // clamped, not 1300
  for (let i = 0; i < 200; i++) {
    const d = backoffDelayMs(3, { initialMs: 50, maxMs: 400, jitter: 0.3 });
    assert.ok(d >= 0 && d <= 400, `delay ${String(d)} outside [0, 400]`);
  }
});

test('windowsTaskkillArgs always forces the kill (/F) — both SIGTERM and SIGKILL', () => {
  // Regression: the SIGTERM path used `taskkill /T` WITHOUT `/F`, which only posts WM_CLOSE to a
  // process's top-level windows. rclone rcd and scramble-cli webdav are windowless console
  // children (windowsHide, not detached), so it could never terminate them — every graceful stop
  // wasted the whole stopGraceMs before escalating. There is no graceful stop for such a child, so
  // both signals must carry /F.
  assert.deepEqual(windowsTaskkillArgs(1234), ['/pid', '1234', '/T', '/F']);
});

// ── lifecycle ────────────────────────────────────────────────────────────────

test('start() spawns and stop() actually reaps the child', async () => {
  const sup = nodeChild(LIVE);
  await sup.start();
  const pid = sup.pid;
  assert.ok(pid !== null, 'expected a pid after start()');
  assert.equal(sup.isRunning, true);
  assert.equal(sup.state, 'running');
  assert.equal(isAlive(pid), true);

  await sup.stop();
  assert.equal(sup.state, 'stopped');
  assert.equal(sup.pid, null);
  await waitFor(() => !isAlive(pid));
  assert.equal(isAlive(pid), false, 'child pid survived stop()');
});

test('stop() is idempotent and safe to call concurrently', async () => {
  const sup = nodeChild(LIVE);
  await sup.start();
  const pid = sup.pid;
  assert.ok(pid !== null);

  let exits = 0;
  sup.on('exit', () => {
    exits += 1;
  });

  // Three overlapping stops must produce exactly one termination, not three kills.
  await Promise.all([sup.stop(), sup.stop(), sup.stop()]);
  await sup.stop(); // and a fourth, after the fact
  assert.equal(exits, 1);
  assert.equal(sup.state, 'stopped');
  await waitFor(() => !isAlive(pid));
});

test('start() is idempotent while running', async () => {
  const sup = nodeChild(LIVE);
  await sup.start();
  const pid = sup.pid;
  await sup.start();
  assert.equal(sup.pid, pid, 'a second start() must not spawn a second child');
  await sup.stop();
});

test('a child that exits on its own is restarted with a growing backoff', async () => {
  const delays: number[] = [];
  const sup = nodeChild(DIE, {
    initialBackoffMs: 10,
    maxBackoffMs: 80,
    backoffJitter: 0,
    random: () => 0.5,
    crashLoopThreshold: 10,
    stableAfterMs: 60_000, // never let the "it's been up a while" reset interfere
  });
  sup.on('restart', (info) => delays.push(info.delayMs));

  await sup.start();
  await waitFor(() => delays.length >= 5, 10_000);
  await sup.stop();

  assert.deepEqual(delays.slice(0, 5), [10, 20, 40, 80, 80]);
});

test('crash-loop breaker trips, blocks start(), and can be manually reset', async () => {
  const sup = nodeChild(DIE, {
    initialBackoffMs: 5,
    maxBackoffMs: 5,
    backoffJitter: 0,
    crashLoopThreshold: 3,
    crashLoopWindowMs: 60_000,
    stableAfterMs: 60_000,
  });
  const tripped = once(sup, 'crash-loop');
  await sup.start();
  const [info] = await tripped;
  assert.equal(info.failures, 3);
  assert.equal(sup.state, 'crash-loop');

  // No further spawns while tripped.
  let starts = 0;
  sup.on('start', () => {
    starts += 1;
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(starts, 0);
  await assert.rejects(() => sup.start(), /crash-loop breaker is tripped/);

  sup.resetCrashLoop();
  assert.equal(sup.state, 'stopped');
  assert.equal(sup.failureCount, 0);

  // …and it works again afterwards.
  const ok = nodeChild(LIVE);
  await ok.start();
  assert.equal(ok.isRunning, true);
  await ok.stop();
  await sup.stop();
});

// ── health checking ──────────────────────────────────────────────────────────

test('an unhealthy child is restarted', async () => {
  let healthy = true;
  const sup = nodeChild(LIVE, {
    healthCheck: async () => healthy,
    healthCheckIntervalMs: 30,
    healthCheckGraceMs: 10,
    unhealthyThreshold: 1,
    initialBackoffMs: 5,
    backoffJitter: 0,
    crashLoopThreshold: 10,
    stableAfterMs: 60_000,
  });

  await sup.start();
  const firstPid = sup.pid;
  assert.ok(firstPid !== null);
  await once(sup, 'healthy');

  const restarted = once(sup, 'restart');
  healthy = false;
  const [info] = await restarted;
  assert.equal(info.reason, 'unhealthy');

  healthy = true;
  await waitFor(() => sup.isRunning && sup.pid !== null && sup.pid !== firstPid, 10_000);
  const secondPid = sup.pid;
  assert.notEqual(secondPid, firstPid, 'expected a brand new child after the unhealthy restart');
  await waitFor(() => !isAlive(firstPid));

  await sup.stop();
});

test('startupBudgetMs: a slow starter is not killed, but a child that was healthy once is', async () => {
  let healthy = false;
  let probes = 0;
  const sup = nodeChild(LIVE, {
    healthCheck: async () => {
      probes += 1;
      return healthy;
    },
    healthCheckIntervalMs: 20,
    healthCheckGraceMs: 5,
    unhealthyThreshold: 1,
    startupBudgetMs: 60_000,
    initialBackoffMs: 5,
    backoffJitter: 0,
    crashLoopThreshold: 10,
  });
  await sup.start();
  const pid = sup.pid;
  await waitFor(() => probes >= 5);
  assert.equal(sup.pid, pid, 'failed probes while starting must not restart the child');

  const becameHealthy = once(sup, 'healthy');
  healthy = true;
  await becameHealthy;
  const restarted = once(sup, 'restart');
  healthy = false;
  const [info] = await restarted;
  assert.equal(info.reason, 'unhealthy');
  await sup.stop();
});

test('startupBudgetMs: a child that never becomes healthy is restarted once the budget is spent', async () => {
  const sup = nodeChild(LIVE, {
    healthCheck: async () => false,
    healthCheckIntervalMs: 20,
    healthCheckGraceMs: 5,
    unhealthyThreshold: 1,
    startupBudgetMs: 300,
    initialBackoffMs: 5,
    backoffJitter: 0,
    crashLoopThreshold: 10,
  });
  const t0 = Date.now();
  await sup.start();
  const [info] = await once(sup, 'restart');
  assert.equal(info.reason, 'unhealthy');
  assert.ok(Date.now() - t0 >= 280);
  await sup.stop();
});

test('an explicit stop() beats an in-flight health check (no restart race)', async () => {
  let probes = 0;
  const sup = nodeChild(LIVE, {
    // A slow probe that always fails: stop() lands while it is still awaiting.
    healthCheck: async () => {
      probes += 1;
      await new Promise((r) => setTimeout(r, 200));
      return false;
    },
    healthCheckIntervalMs: 50,
    healthCheckGraceMs: 10,
    unhealthyThreshold: 1,
    initialBackoffMs: 5,
  });

  let restarts = 0;
  let starts = 0;
  sup.on('restart', () => {
    restarts += 1;
  });
  sup.on('start', () => {
    starts += 1;
  });

  await sup.start();
  const pid = sup.pid;
  assert.ok(pid !== null);
  await waitFor(() => probes > 0, 5_000); // a probe is now in flight
  await sup.stop();

  await new Promise((r) => setTimeout(r, 500)); // well past the probe's completion
  assert.equal(restarts, 0, 'a health check must not resurrect an explicitly stopped process');
  assert.equal(starts, 1);
  assert.equal(sup.state, 'stopped');
  await waitFor(() => !isAlive(pid));
});

// ── kill-tree ────────────────────────────────────────────────────────────────

test(
  'stop() reaps grandchildren, not just the direct child',
  { skip: IS_WINDOWS ? 'POSIX process-group semantics' : false },
  async () => {
    const script = [
      'const {spawn}=require("node:child_process");',
      'const c=spawn(process.execPath,["-e","setInterval(()=>{},1e9)"],{stdio:"ignore"});',
      'console.log("GRANDCHILD "+c.pid);',
      'setInterval(()=>{},1e9);',
    ].join('');
    const sup = nodeChild(script);
    const lines: string[] = [];
    sup.on('log', (entry: ProcessLogLine) => lines.push(entry.line));

    await sup.start();
    const childPid = sup.pid;
    assert.ok(childPid !== null);
    await waitFor(() => lines.some((l) => l.startsWith('GRANDCHILD ')), 5_000);
    const grandchildLine = lines.find((l) => l.startsWith('GRANDCHILD '));
    const grandchildPid = Number(grandchildLine?.split(' ')[1]);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1);
    assert.equal(isAlive(grandchildPid), true);

    await sup.stop();
    await waitFor(() => !isAlive(childPid) && !isAlive(grandchildPid), 10_000);
    assert.equal(isAlive(grandchildPid), false, 'grandchild was orphaned by stop()');
  },
);

test(
  'a child ignoring SIGTERM is escalated to SIGKILL',
  { skip: IS_WINDOWS ? 'POSIX signal semantics' : false },
  async () => {
    const sup = nodeChild(
      'process.on("SIGTERM",()=>{});console.log("READY");setInterval(()=>{},1e9);',
      { stopGraceMs: 200 },
    );
    await sup.start();
    const pid = sup.pid;
    assert.ok(pid !== null);
    await sup.stop();
    await waitFor(() => !isAlive(pid), 10_000);
    assert.equal(isAlive(pid), false);
  },
);

// ── log capture ──────────────────────────────────────────────────────────────

test('log capture is line-buffered, bounded, and separates stdout from stderr', async () => {
  const sup = nodeChild(
    [
      'for(let i=0;i<50;i++)console.log("out"+i);',
      'console.error("to stderr");',
      'process.stdout.write("no trailing newline");',
    ].join(''),
    { logBufferLines: 10 },
  );
  const exited = once(sup, 'exit');
  await sup.start();
  await exited;

  const logs = sup.logs();
  assert.ok(logs.length <= 10, `ring buffer grew to ${String(logs.length)} lines`);
  assert.equal(logs.at(-1)?.line, 'no trailing newline', 'partial final line must be flushed');
  assert.ok(logs.some((l) => l.stream === 'stderr' && l.line === 'to stderr'));
  // Lines are split, not concatenated blobs.
  assert.ok(logs.every((l) => !l.line.includes('\n')));

  sup.clearLogs();
  assert.equal(sup.logs().length, 0);
  await sup.stop();
});

test('an endless line without a newline is truncated instead of growing without bound', async () => {
  const sup = nodeChild('process.stdout.write("x".repeat(5000));setInterval(()=>{},1e9);', {
    logLineMaxChars: 100,
  });
  await sup.start();
  await waitFor(() => sup.logs().length > 0, 5_000);
  const first = sup.logs()[0];
  assert.ok(first);
  assert.equal(first.truncated, true);
  assert.equal(first.line.length, 100);
  await sup.stop();
});

test('the child environment is never exposed in logs or inspect output', async () => {
  const secret = 'OBSCURED-VAULT-PASSWORD-9f3a';
  const sup = nodeChild('console.log("started");setInterval(()=>{},1e9);', {
    env: { RCLONE_CONFIG_V1_PASSWORD: secret, PATH: process.env['PATH'] ?? '' },
  });
  await sup.start();
  await waitFor(() => sup.logs().length > 0, 5_000);

  const rendered = [
    JSON.stringify(sup.logs()),
    // node:util's inspect hook is what a stray console.log(sup) would go through.
    (await import('node:util')).inspect(sup),
  ].join('\n');
  assert.ok(!rendered.includes(secret), 'the child env leaked into a rendered representation');
  await sup.stop();
});

test('spawning a nonexistent binary rejects and records a failure', async () => {
  const sup = new SupervisedProcess({
    command: '/nonexistent/definitely-not-a-real-binary',
    args: [],
    healthCheckIntervalMs: 0,
    initialBackoffMs: 10_000, // keep the retry from firing during the test
    crashLoopThreshold: 10,
  });
  await assert.rejects(() => sup.start(), /failed to spawn/);
  assert.equal(sup.failureCount, 1);
  await sup.stop();
});
