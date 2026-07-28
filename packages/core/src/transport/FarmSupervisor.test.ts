import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FarmSupervisor, MAX_FARM_SIZE, SCRAMBLE_CLI_STATE_SUBDIR, freeLoopbackPort } from './FarmSupervisor.js';
import { BRIDGE_SECRET_REF } from './BridgeSupervisor.js';
import type { SecretRef, SecretStore } from '../secrets/SecretStore.js';

class FakeSecretStore implements SecretStore {
  readonly backend = 'encrypted-file' as const;
  readonly #values = new Map<string, string>();
  constructor(values: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(values)) this.#values.set(k, v);
  }
  isUnlocked(): boolean {
    return true;
  }
  async unlock(): Promise<void> {}
  async get(ref: SecretRef): Promise<string | null> {
    return this.#values.get(ref.key) ?? null;
  }
  async set(ref: SecretRef, value: string): Promise<void> {
    this.#values.set(ref.key, value);
  }
  async delete(ref: SecretRef): Promise<void> {
    this.#values.delete(ref.key);
  }
  async list(): Promise<SecretRef[]> {
    return [...this.#values.keys()].map((key) => ({ key }));
  }
}

function fakeFetch(handler: (url: string) => Response): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => handler(String(input))) as unknown as typeof fetch;
}

/** A trivial, cross-platform "bridge" — prints the two lines BridgeSupervisor keys on, then idles.
 * Spawned via `node <script> webdav ...` (never relies on a POSIX shebang), so it runs on Windows too. */
function fakeBridgeScript(): string {
  const dir = mkdtempSync(join(tmpdir(), 'farm-fake-bridge-'));
  const file = join(dir, 'fake-bridge.mjs');
  writeFileSync(
    file,
    "console.log('Starting WebDAV server on http://127.0.0.1:1900');\n" +
      "console.log('WebDAV server is running. Press Ctrl+C to stop.');\n" +
      'setInterval(() => {}, 1000);\n',
  );
  return file;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(10);
  }
}

test('constructor refuses a non-positive-integer size', () => {
  assert.throws(
    () => new FarmSupervisor({ secrets: new FakeSecretStore(), size: 0, primarySessionHome: '/a', farmRoot: '/b' }),
    /positive integer/,
  );
  assert.throws(
    () => new FarmSupervisor({ secrets: new FakeSecretStore(), size: 1.5, primarySessionHome: '/a', farmRoot: '/b' }),
    /positive integer/,
  );
});

test('constructor refuses a size above MAX_FARM_SIZE — the measured-reliable ceiling for a copied-session farm', () => {
  assert.throws(
    () =>
      new FarmSupervisor({
        secrets: new FakeSecretStore(),
        size: MAX_FARM_SIZE + 1,
        primarySessionHome: '/a',
        farmRoot: '/b',
      }),
    /MAX_FARM_SIZE/,
  );
  // At the ceiling is fine.
  assert.doesNotThrow(
    () =>
      new FarmSupervisor({
        secrets: new FakeSecretStore(),
        size: MAX_FARM_SIZE,
        primarySessionHome: '/a',
        farmRoot: '/b',
      }),
  );
});

test('start() provisions every slot: copies the session, allocates a port, starts a healthy bridge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'farm-'));
  try {
    const primaryHome = join(dir, 'primary');
    const farmRoot = join(dir, 'farm');
    mkdirSync(join(primaryHome, SCRAMBLE_CLI_STATE_SUBDIR), { recursive: true });
    await writeFile(join(primaryHome, SCRAMBLE_CLI_STATE_SUBDIR, 'session.json'), '{"key":"abc"}');
    // A decoy file OUTSIDE .scramble-cli must never be copied — see the class doc on why only the
    // named subfolder is ever touched (the non-isolated case's "primary" is the real OS home dir).
    await writeFile(join(primaryHome, 'do-not-copy.txt'), 'secret ssh key or whatever');

    const script = fakeBridgeScript();
    const copyCalls: { from: string; to: string }[] = [];

    const farm = new FarmSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      size: 2,
      primarySessionHome: primaryHome,
      farmRoot,
      binary: process.execPath,
      prefixArgs: [script],
      healthCheckIntervalMs: 50,
      probeTimeoutMs: 200,
      portProvider: (() => {
        let next = 20000;
        return async () => next++;
      })(),
      copySession: async (from, to) => {
        copyCalls.push({ from, to });
        mkdirSync(join(to, SCRAMBLE_CLI_STATE_SUBDIR), { recursive: true });
      },
      fetchImpl: fakeFetch(() => new Response(null, { status: 207 })),
    });

    await farm.start();
    try {
      assert.equal(farm.size, 2);
      assert.equal(copyCalls.length, 2);
      assert.deepEqual(
        copyCalls.map((c) => c.from),
        [primaryHome, primaryHome],
      );
      assert.deepEqual(
        copyCalls.map((c) => c.to).sort(),
        [join(farmRoot, 'slot-0'), join(farmRoot, 'slot-1')].sort(),
      );

      await waitFor(() => farm.backends().every((b) => b.healthy), 'all farm slots to become healthy');
      const backends = farm.backends();
      assert.deepEqual(
        backends.map((b) => b.id),
        [0, 1],
      );
      // Distinct ports (allocated from the injected provider), distinct URLs.
      assert.notEqual(backends[0]?.url, backends[1]?.url);

      // Each slot got its OWN isolated state dir — never the primary's, never shared.
      assert.ok(existsSync(join(farmRoot, 'slot-0', SCRAMBLE_CLI_STATE_SUBDIR)));
      assert.ok(existsSync(join(farmRoot, 'slot-1', SCRAMBLE_CLI_STATE_SUBDIR)));
    } finally {
      await farm.stop();
    }
    assert.equal(farm.size, 0);
    assert.deepEqual(farm.backends(), []);
    // stop() cleans up every slot's copied session material — nothing lingers on disk once the
    // farm is stopped (security review, 2026-07-23: previously left behind indefinitely).
    assert.equal(existsSync(join(farmRoot, 'slot-0')), false);
    assert.equal(existsSync(join(farmRoot, 'slot-1')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a slot whose session copy fails does not abort the rest of the farm', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'farm-'));
  try {
    const primaryHome = join(dir, 'primary');
    const farmRoot = join(dir, 'farm');
    mkdirSync(join(primaryHome, SCRAMBLE_CLI_STATE_SUBDIR), { recursive: true });

    const script = fakeBridgeScript();
    const farm = new FarmSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      size: 2,
      primarySessionHome: primaryHome,
      farmRoot,
      binary: process.execPath,
      prefixArgs: [script],
      healthCheckIntervalMs: 50,
      probeTimeoutMs: 200,
      portProvider: (() => {
        let next = 20100;
        return async () => next++;
      })(),
      copySession: async (_from, to) => {
        if (to.endsWith('slot-1')) throw new Error('disk full');
      },
      fetchImpl: fakeFetch(() => new Response(null, { status: 207 })),
    });

    await farm.start();
    try {
      // Both slots are still present and reported — the farm degrades, it does not lose the slot.
      assert.equal(farm.size, 2);
      // Slot 0 (the one whose copy succeeded) becomes healthy; nothing about the failing slot 1
      // crashes start() or blocks slot 0 from being usable.
      await waitFor(() => farm.backends().find((b) => b.id === 0)?.healthy === true, 'slot 0 to become healthy');
    } finally {
      await farm.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the default session copy only touches .scramble-cli, never the rest of the source directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'farm-copy-'));
  try {
    const primaryHome = join(dir, 'primary');
    const farmRoot = join(dir, 'farm');
    mkdirSync(join(primaryHome, SCRAMBLE_CLI_STATE_SUBDIR), { recursive: true });
    await writeFile(join(primaryHome, SCRAMBLE_CLI_STATE_SUBDIR, 'session.json'), '{"key":"abc"}');
    await writeFile(join(primaryHome, 'unrelated-file.txt'), 'must not be copied');
    mkdirSync(join(primaryHome, 'Documents'), { recursive: true });

    const script = fakeBridgeScript();
    const farm = new FarmSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      size: 1,
      primarySessionHome: primaryHome,
      farmRoot,
      binary: process.execPath,
      prefixArgs: [script],
      healthCheckIntervalMs: 50,
      probeTimeoutMs: 200,
      fetchImpl: fakeFetch(() => new Response(null, { status: 207 })),
      // No `copySession` override here — exercises the REAL default implementation.
    });

    await farm.start();
    try {
      const slotDir = join(farmRoot, 'slot-0');
      const copied = await readFile(join(slotDir, SCRAMBLE_CLI_STATE_SUBDIR, 'session.json'), 'utf8');
      assert.equal(copied, '{"key":"abc"}');
      assert.equal(existsSync(join(slotDir, 'unrelated-file.txt')), false);
      assert.equal(existsSync(join(slotDir, 'Documents')), false);
      assert.deepEqual(readdirSync(slotDir), [SCRAMBLE_CLI_STATE_SUBDIR]);
    } finally {
      await farm.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('freeLoopbackPort resolves a usable TCP port number', async () => {
  const port = await freeLoopbackPort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
});
