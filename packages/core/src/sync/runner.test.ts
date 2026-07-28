/**
 * Real-process tests for the one-shot rclone runner.
 *
 * `node` stands in for `rclone` here — the point is the *supervision* (line framing across chunk
 * boundaries, exit-code fidelity, SIGTERM cancellation, a missing binary) rather than anything
 * rclone-specific, and using a binary that is guaranteed present keeps the suite runnable
 * everywhere.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { spawnRcloneRunner } from './runner.js';

const NODE = process.execPath;

function collect(script: string, args: string[] = []): { lines: string[]; run: ReturnType<typeof spawnRcloneRunner> } {
  const lines: string[] = [];
  const run = spawnRcloneRunner(
    { binary: NODE, args: ['-e', script, ...args], env: { PATH: process.env['PATH'] ?? '' } },
    (line) => lines.push(line),
  );
  return { lines, run };
}

describe('spawnRcloneRunner', () => {
  it('captures stderr lines and the exit code', async () => {
    const { lines, run } = collect(
      'process.stderr.write("one\\ntwo\\n"); process.exit(0);',
    );
    const outcome = await run.done;
    assert.deepEqual(lines, ['one', 'two']);
    assert.equal(outcome.code, 0);
    assert.equal(outcome.cancelled, false);
  });

  it('reassembles a JSON record split across chunk boundaries', async () => {
    // A single logical line written in three separate writes, as a long rclone message would be.
    const { lines, run } = collect(
      'process.stderr.write(\'{"level":"info",\'); ' +
        'setTimeout(() => process.stderr.write(\'"msg":"Copied\'), 5); ' +
        'setTimeout(() => { process.stderr.write(\' (new)"}\\n\'); process.exit(0); }, 10);',
    );
    await run.done;
    assert.deepEqual(lines, ['{"level":"info","msg":"Copied (new)"}']);
  });

  it('flushes a trailing line that never got its newline', async () => {
    const { lines, run } = collect('process.stderr.write("no trailing newline"); process.exit(3);');
    const outcome = await run.done;
    assert.deepEqual(lines, ['no trailing newline']);
    assert.equal(outcome.code, 3);
  });

  it('preserves a non-zero exit code faithfully — rclone 7 means "needs resync"', async () => {
    const { run } = collect('process.exit(7);');
    assert.equal((await run.done).code, 7);
  });

  it('cancel() terminates the child and reports it as cancelled', async () => {
    const { run } = collect('setInterval(() => {}, 1000);');
    // Give the child a moment to install its handler-free interval before signalling it.
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    run.cancel(1_000);
    const outcome = await run.done;
    assert.equal(outcome.cancelled, true);
    assert.equal(outcome.signal, 'SIGTERM');
  });

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    const { run } = collect(
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    run.cancel(150);
    const outcome = await run.done;
    assert.equal(outcome.cancelled, true);
    assert.equal(outcome.signal, 'SIGKILL');
  });

  it('cancel() is idempotent', async () => {
    const { run } = collect('setInterval(() => {}, 1000);');
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    run.cancel(500);
    run.cancel(500);
    assert.equal((await run.done).cancelled, true);
  });

  it('reports a missing binary as a spawn error instead of throwing', async () => {
    const run = spawnRcloneRunner(
      { binary: '/nonexistent/rclone', args: [], env: {} },
      () => undefined,
    );
    const outcome = await run.done;
    assert.ok(outcome.spawnError, 'a spawn failure must be reported, not thrown');
    assert.equal(outcome.code, null);
  });

  it('replaces the parent environment rather than merging it', async () => {
    const { lines, run } = collect(
      'process.stderr.write(String(process.env.SECRET_FROM_PARENT) + "\\n"); process.exit(0);',
    );
    await run.done;
    // The engine hands rclone a complete, purpose-built env (RCLONE_CONFIG_* with obscured
    // passwords); inheriting the daemon's own environment on top would let an ambient RCLONE_*
    // redefine a remote underneath us.
    assert.deepEqual(lines, ['undefined']);
  });
});
