/**
 * The saturation allowance, end to end against a REAL child process.
 *
 * `verdictForProbe` is unit-tested in `transport.test.ts`; what it cannot show is the part that
 * actually bites: `#applyProbe` keeps state across probes, and the excuse it grants has to expire.
 * `isTransferring` answers "is a job running", not "are bytes moving" — a bridge that is wedged but
 * still holding its listening socket leaves rclone's requests hanging forever, so the job never
 * finishes and every probe times out. Without a ceiling that bridge is excused indefinitely and the
 * one condition a restart actually fixes becomes the one condition never restarted.
 *
 * The fixture is a bridge that binds, prints the banner BridgeSupervisor parses, and then never
 * answers a PROPFIND — exactly that shape.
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

/** Listens and announces itself, but leaves every PROPFIND hanging — "wedged but listening". */
function muteBridgeScript(dir: string): string {
  const file = join(dir, 'mute-bridge.mjs');
  writeFileSync(
    file,
    [
      "import http from 'node:http';",
      'const port = Number(process.argv.find((a, i) => process.argv[i - 1] === "-p"));',
      // No response, ever. Not even a socket close — that would be `unreachable`, a different case.
      'const server = http.createServer(() => {});',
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

function supervisor(script: string, port: number, max: number): BridgeSupervisor {
  return new BridgeSupervisor({
    secrets: new FakeSecretStore(),
    binary: process.execPath,
    prefixArgs: [script],
    // Never the default 1900 — that is SSDP's port and is genuinely occupied on a real Windows
    // desktop, which would make the fixture die of EADDRINUSE instead of testing anything.
    port,
    healthCheckIntervalMs: 50,
    // Generous, because the fixture is a real `node` process: under a loaded machine (the full
    // suite runs 400+ tests) a short grace lets the first probe fire before the server is
    // listening, and a connection *refusal* is correctly never excused as saturation.
    healthCheckGraceMs: 3_000,
    probeTimeoutMs: 50,
    busyProbeTimeoutMs: 50,
    // The whole point: a job is "running", so every timeout is eligible for the excuse.
    isTransferring: (): boolean => true,
    maxConsecutiveSaturatedProbes: max,
  });
}

test('a busy bridge is excused, but not forever — the saturation allowance has a ceiling', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-sat-'));
  const script = muteBridgeScript(dir);
  const bridge = supervisor(script, await freeLoopbackPort(),3);
  const seen: BridgeCondition[] = [];
  bridge.on('state', (c) => seen.push(c));

  try {
    await bridge.start();
    await waitFor(() => seen.includes('saturated'), 'the timing-out bridge to be excused as busy');
    // …and then, past the ceiling, judged for what it is. This is the assertion that fails if the
    // allowance is unbounded: `saturated` would be the terminal state and nothing would restart it.
    await waitFor(
      () => seen.includes('unreachable'),
      'the excuse to expire and the wedged bridge to be treated as unreachable',
    );
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a generous ceiling keeps a busy bridge excused — the fix for the live false alarm still holds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-sat-'));
  const script = muteBridgeScript(dir);
  const bridge = supervisor(script, await freeLoopbackPort(),10_000);
  const seen: BridgeCondition[] = [];
  bridge.on('state', (c) => seen.push(c));

  try {
    await bridge.start();
    await waitFor(() => seen.includes('saturated'), 'the timing-out bridge to be excused as busy');
    // Only what happened AFTER it was first recognised as busy is the claim under test. Anything
    // before that is startup, where a not-yet-listening socket legitimately reads as unreachable.
    const fromBusy = seen.length;
    // Many probes' worth of silence at 50 ms apart, all of them timeouts.
    await delay(1_000);
    assert.equal(
      seen.slice(fromBusy).includes('unreachable'),
      false,
      'a bridge that is merely busy must never be restarted mid-transfer (2026-07-27 regression)',
    );
    assert.equal(bridge.status().healthy, true, 'saturated is a usable bridge, not a broken one');
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
