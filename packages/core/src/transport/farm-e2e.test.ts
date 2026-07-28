/**
 * End-to-end wiring of `FarmSupervisor` + `BridgeFarmProxy` together: N real bridge processes (fake
 * scramble-cli, real HTTP/PROPFIND semantics) behind one proxy, driven with a real `fetch` — the same
 * shape a real rclone webdav backend would see. Each unit is tested in isolation in its own
 * `*.test.ts`; this is what proves the seam between them actually works.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FarmSupervisor, SCRAMBLE_CLI_STATE_SUBDIR } from './FarmSupervisor.js';
import { BridgeFarmProxy } from './BridgeFarmProxy.js';
import { BRIDGE_SECRET_REF } from './BridgeSupervisor.js';
import type { SecretRef, SecretStore } from '../secrets/SecretStore.js';

/** Stands in for the primary bridge — every real deployment always has one alongside the farm. */
function startFakePrimary(): Promise<{ server: Server; url: string; hits: { count: number } }> {
  return new Promise((resolve, reject) => {
    const hits = { count: 0 };
    const server = createServer((_req, res) => {
      hits.count++;
      res.writeHead(500).end('the primary should not see farm-eligible reads while the farm is healthy');
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${String(address.port)}/`, hits });
    });
  });
}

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

/** A fake bridge that answers PROPFIND with 207 (BridgeSupervisor's health probe) and GET with a
 * body identifying which port served it — cross-platform (spawned via `node <script>`, no shebang). */
function fakeBridgeScript(dir: string): string {
  const file = join(dir, 'fake-bridge.mjs');
  writeFileSync(
    file,
    [
      "import http from 'node:http';",
      'const port = Number(process.argv.find((a, i) => process.argv[i - 1] === "-p"));',
      'const server = http.createServer((req, res) => {',
      "  if (req.method === 'PROPFIND') { res.writeHead(207); res.end('<multistatus/>'); return; }",
      `  res.writeHead(200, { 'x-served-by-port': String(port) });`,
      '  res.end(`served-by-${port}`);',
      '});',
      // The startup banner must report the REAL assigned port — BridgeSupervisor parses this line
      // (parseBridgeServingUrl) and probes exactly the URL it claims, not the port it was told to
      // bind via -p. A fixture that hardcodes a fake port here would have every slot's probe aimed
      // at the wrong (or a colliding) address.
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

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(10);
  }
}

test('a farm behind a proxy serves real requests, spread across real backend processes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'farm-e2e-'));
  try {
    const primaryHome = join(dir, 'primary');
    const farmRoot = join(dir, 'farm');
    mkdirSync(join(primaryHome, SCRAMBLE_CLI_STATE_SUBDIR), { recursive: true });
    const script = fakeBridgeScript(dir);

    const farm = new FarmSupervisor({
      secrets: new FakeSecretStore({ [BRIDGE_SECRET_REF.key]: 'pw' }),
      size: 3,
      primarySessionHome: primaryHome,
      farmRoot,
      binary: process.execPath,
      prefixArgs: [script],
      healthCheckIntervalMs: 100,
      probeTimeoutMs: 500,
    });
    await farm.start();
    const primary = await startFakePrimary();

    const proxy = new BridgeFarmProxy({ backends: () => farm.backends(), primaryUrl: () => primary.url });

    try {
      await waitFor(() => farm.backends().filter((b) => b.healthy).length === 3, 'all 3 real bridges to become healthy');
      await proxy.start();

      const servedBy = new Set<string>();
      for (let i = 0; i < 30; i++) {
        const res = await fetch(new URL(`/vaults/x/file-${String(i)}.bin`, proxy.url));
        assert.equal(res.status, 200);
        servedBy.add(await res.text());
      }
      // 30 different files across 3 real, independent backend processes should spread across more
      // than one — proves routing genuinely reaches distinct real bridges, not just one by accident.
      assert.ok(servedBy.size > 1, `expected multiple real backends to be used, got: ${[...servedBy].join(', ')}`);
      // And the always-healthy farm must mean the primary — the write-safety fallback — saw nothing.
      assert.equal(primary.hits.count, 0);
    } finally {
      await proxy.stop();
      await farm.stop();
      await new Promise<void>((resolve) => primary.server.close(() => resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
