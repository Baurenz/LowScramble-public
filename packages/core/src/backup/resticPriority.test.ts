/**
 * A backup's restic runs at below-normal priority.
 *
 * Tested against a real child process on purpose: the whole point is what the operating system
 * does, and a mocked `setPriority` would only prove the function calls it.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants as osConstants, getPriority } from 'node:os';
import test from 'node:test';
import { runBelowNormalPriority, spawnResticProcess } from './ResticRunner.js';

void test('runBelowNormalPriority really lowers a live child, and says so', async () => {
  // Regression, 2026-11-13: restic on all 16 threads of a laptop held it at 100 % CPU; the desktop
  // app's supervisor got no answer from the daemon and killed it, and the backup with it — 22
  // restarts, no finished run. The backup is the job that must yield.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    assert.ok(child.pid !== undefined);
    const before = getPriority(child.pid);
    assert.equal(runBelowNormalPriority(child.pid), true);
    const after = getPriority(child.pid);
    // A higher number is a LOWER priority, on POSIX (nice) and in Node's Windows mapping alike.
    // At or below "below normal" afterwards — and never raised: when the test itself runs at idle
    // priority the child starts there, and stepping it UP to below-normal would be the wrong way.
    assert.ok(after >= osConstants.priority.PRIORITY_BELOW_NORMAL, `still at ${String(after)}`);
    assert.ok(after >= before, `priority went from ${String(before)} to ${String(after)}`);
  } finally {
    child.kill();
  }
});

void test('runBelowNormalPriority is best effort: no pid, or a process that is gone, is simply false', async () => {
  assert.equal(runBelowNormalPriority(undefined), false);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid;
  await new Promise<void>((resolve) => child.once('close', () => resolve()));
  // The pid is free again (or reused by something that is not ours): either way it must not throw.
  assert.equal(typeof runBelowNormalPriority(pid), 'boolean');
});

void test('the real backup spawner starts its child below normal priority', async () => {
  // `spawnResticProcess` is handed "restic"; any long-lived binary shows the same thing.
  const proc = spawnResticProcess(
    {
      binary: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)),
    },
    () => undefined,
  );
  try {
    assert.ok(proc.pid !== null);
    assert.ok(getPriority(proc.pid) >= osConstants.priority.PRIORITY_BELOW_NORMAL);
  } finally {
    proc.stop(0);
    await proc.done;
  }
});
