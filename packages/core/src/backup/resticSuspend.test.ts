/**
 * A backup's restic can be frozen and woken again (ADR-0019: pause at the day's budget instead of
 * stopping, so the walk is not thrown away).
 *
 * Against a real child process, like `resticPriority.test.ts` and for the same reason: what is
 * being promised is what the operating system does with `SIGSTOP`/`SIGCONT`.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { RESTIC_CAN_SUSPEND, spawnResticProcess } from './ResticRunner.js';

const ENV = Object.fromEntries(
  Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
);

/** Prints a line every 25 ms, and says so when it is interrupted — a stand-in for restic's progress. */
const TICKER = `
  let n = 0;
  setInterval(() => console.log('tick ' + String(n++)), 25);
  process.on('SIGINT', () => { console.log('interrupted'); process.exit(130); });
`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function startTicker(): { proc: ReturnType<typeof spawnResticProcess>; lines: string[] } {
  const lines: string[] = [];
  const proc = spawnResticProcess({ binary: process.execPath, args: ['-e', TICKER], env: ENV }, (line) => {
    lines.push(line);
  });
  return { proc, lines };
}

async function waitForLines(lines: string[], atLeast: number, withinMs = 5_000): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (lines.length < atLeast) {
    if (Date.now() > deadline) throw new Error(`only ${String(lines.length)} lines after ${String(withinMs)} ms`);
    await sleep(10);
  }
}

void test('a suspended child stops producing output and carries on from where it stood', async (t) => {
  if (!RESTIC_CAN_SUSPEND) {
    t.skip('no SIGSTOP on this platform');
    return;
  }
  const { proc, lines } = startTicker();
  try {
    await waitForLines(lines, 3);
    assert.equal(proc.suspend?.(), true);
    // Whatever was already in the pipe may still arrive; after that, silence.
    await sleep(150);
    const frozenAt = lines.length;
    await sleep(400);
    assert.equal(lines.length, frozenAt, 'a suspended child must not make progress');
    // Suspending twice is the same suspension, not an error.
    assert.equal(proc.suspend?.(), true);

    assert.equal(proc.resume?.(), true);
    await waitForLines(lines, frozenAt + 3);
    // The SAME process, continuing its own count — not a restart from zero.
    const numbers = lines.filter((l) => l.startsWith('tick ')).map((l) => Number(l.slice(5)));
    assert.deepEqual(numbers, numbers.map((_, i) => i), 'the count has neither gaps nor a restart');
    // Nothing left to wake.
    assert.equal(proc.resume?.(), false);
  } finally {
    proc.stop(2_000);
    await proc.done;
  }
});

void test('stopping a suspended child wakes it first, so it can clean up instead of being killed', async (t) => {
  if (!RESTIC_CAN_SUSPEND) {
    t.skip('no SIGSTOP on this platform');
    return;
  }
  // The regression this guards: a stopped process acts on no signal but SIGKILL. Without the wake,
  // restic would sit through the whole grace period and then be killed hard — which leaves the
  // repository lock behind and fails the next run with exit 11.
  const { proc, lines } = startTicker();
  await waitForLines(lines, 3);
  assert.equal(proc.suspend?.(), true);
  await sleep(100);
  const started = Date.now();
  proc.stop(10_000);
  const outcome = await proc.done;
  assert.ok(Date.now() - started < 5_000, 'it must not wait for the kill timer');
  assert.equal(outcome.signal, null, 'ended by its own handler, not by SIGKILL');
  assert.equal(outcome.code, 130);
  assert.ok(lines.includes('interrupted'));
  // …and a child that is on its way out, or gone, can no longer be frozen.
  assert.equal(proc.suspend?.(), false);
  assert.equal(proc.resume?.(), false);
});

void test('where a process cannot be suspended, suspend() says so and changes nothing', async (t) => {
  if (RESTIC_CAN_SUSPEND) {
    t.skip('this platform can suspend');
    return;
  }
  const { proc, lines } = startTicker();
  try {
    await waitForLines(lines, 3);
    assert.equal(proc.suspend?.(), false);
    const before = lines.length;
    await waitForLines(lines, before + 3);
    assert.equal(proc.resume?.(), false);
  } finally {
    proc.stop(0);
    await proc.done;
  }
});
