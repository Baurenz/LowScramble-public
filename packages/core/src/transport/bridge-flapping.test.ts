/**
 * A transient 5xx must not be REPORTED as a problem, end to end against a real child process.
 *
 * The restart decision has always tolerated a burst of 5xx (`serverErrorRestartThreshold`, "a single
 * 5xx is usually Scramble's API having a bad minute"). The reported condition did not: the first
 * 5xx called `#fail`, so `status().healthy` went false, `lastError` was set, and the daemon filed an
 * issue — which is what the user saw on 2026-08-16, uploading at 1.94 MiB/s with `restarts: 0` and
 * transferred bytes climbing the whole time, while the dashboard flapped between "Healthy" and
 * "Unhealthy · HTTP 500" and offered a *Restart the bridge* button.
 *
 * That button is the reason this matters rather than being cosmetic: restarting aborts live
 * transfers and burns upload allowance already spent, so an alarm raised about a working bridge
 * invites the user to damage a working transfer.
 *
 * Sibling of `bridge-saturation.test.ts`, deliberately the same shape: `verdictForProbe` is a pure
 * function unit-tested in `transport.test.ts`, and what it cannot show is `#applyProbe`'s state
 * across a SEQUENCE of probes.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeSupervisor, BRIDGE_SECRET_REF, type BridgeCondition } from './BridgeSupervisor.js';
import { freeLoopbackPort } from './FarmSupervisor.js';
import type { SecretRef, SecretStore } from '../secrets/SecretStore.js';

class FakeSecretStore implements SecretStore {
  readonly backend = 'encrypted-file' as const;
  isUnlocked(): boolean {
    return true;
  }
  async unlock(): Promise<void> {}
  async get(): Promise<string | null> {
    return 'pw';
  }
  async set(): Promise<void> {}
  async delete(): Promise<void> {}
  async list(): Promise<SecretRef[]> {
    return [BRIDGE_SECRET_REF];
  }
}

/**
 * A bridge that answers 207, then fails every `failEvery`-th request with an empty-bodied 500 —
 * the exact shape observed live (`lastError: "HTTP 500: "`, no body).
 *
 * `failEvery: 0` means "never recover after the first success", for the persistent case.
 */
function flakyBridgeScript(dir: string, name: string, failEvery: number): string {
  const file = join(dir, name);
  writeFileSync(
    file,
    [
      "import http from 'node:http';",
      'const port = Number(process.argv.find((a, i) => process.argv[i - 1] === "-p"));',
      `const failEvery = ${String(failEvery)};`,
      'let n = 0;',
      'const server = http.createServer((req, res) => {',
      '  n += 1;',
      // The first probe always succeeds: the tolerance only protects a bridge that was demonstrably
      // working, so the test must establish `healthy` before it starts breaking things.
      '  const ok = n === 1 || (failEvery > 0 && n % failEvery !== 0);',
      '  if (ok) { res.writeHead(207); res.end("<multistatus/>"); return; }',
      '  res.writeHead(500); res.end();',
      '});',
      'server.listen(port, "127.0.0.1", () => {',
      '  console.log(`Starting WebDAV server on http://127.0.0.1:${port}`);',
      "  console.log('WebDAV server is running. Press Ctrl+C to stop.');",
      '});',
    ].join('\n'),
  );
  return file;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(10);
  }
}

function supervisor(script: string, port: number): BridgeSupervisor {
  return new BridgeSupervisor({
    secrets: new FakeSecretStore(),
    binary: process.execPath,
    prefixArgs: [script],
    port,
    healthCheckIntervalMs: 50,
    healthCheckGraceMs: 3_000,
    probeTimeoutMs: 500,
    busyProbeTimeoutMs: 500,
    isTransferring: (): boolean => true,
    serverErrorRestartThreshold: 3,
  });
}

test('an intermittent 5xx never surfaces as a problem while the bridge keeps answering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-flap-'));
  // Every other probe fails: two consecutive errors are never reached, so the burst is always
  // tolerated — the live case, where transfers ran straight through the flapping.
  const script = flakyBridgeScript(dir, 'flaky.mjs', 2);
  const bridge = supervisor(script, await freeLoopbackPort());
  const seen: BridgeCondition[] = [];
  bridge.on('state', (c) => seen.push(c));

  try {
    await bridge.start();
    await waitFor(() => seen.includes('healthy'), 'the bridge to come up healthy');
    const fromHealthy = seen.length;

    // Many probes' worth of alternating 207/500 at 50 ms apart.
    await delay(1_000);

    assert.equal(
      seen.slice(fromHealthy).includes('degraded'),
      false,
      'a tolerated 5xx burst must never be reported as degraded (2026-08-16 regression)',
    );
    const status = bridge.status();
    assert.equal(status.healthy, true, 'the bridge answered most probes — it is not unhealthy');
    assert.equal(status.lastError, undefined, 'no lastError, so no problem banner and no restart button');
    assert.equal(status.restarts, 0, 'nothing should have been restarted');
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a PERSISTENT 5xx is still reported — the tolerance is a delay, not a mute', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-flap-'));
  // One success to establish `healthy`, then 500 forever.
  const script = flakyBridgeScript(dir, 'broken.mjs', 0);
  const bridge = supervisor(script, await freeLoopbackPort());
  const seen: BridgeCondition[] = [];
  bridge.on('state', (c) => seen.push(c));

  try {
    await bridge.start();
    await waitFor(() => seen.includes('healthy'), 'the bridge to come up healthy');
    await waitFor(
      () => bridge.status().condition === 'degraded',
      'a bridge that never recovers to be reported as degraded',
    );
    assert.equal(bridge.status().healthy, false, 'a persistently 5xx bridge is genuinely unhealthy');
    assert.notEqual(bridge.status().lastError, undefined, 'and the user is told what went wrong');
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
