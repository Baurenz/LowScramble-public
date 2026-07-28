import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type Server } from 'node:http';
import { BridgeFarmProxy, pickBackend, READ_SAFE_METHODS } from './BridgeFarmProxy.js';
import type { FarmBackend } from './FarmSupervisor.js';

function backend(id: number, url: string, healthy = true): FarmBackend {
  return { id, url, healthy, condition: healthy ? 'healthy' : 'unreachable' };
}

// ── pickBackend: pure routing logic ─────────────────────────────────────────────────────────────

test('pickBackend returns undefined when nothing is healthy', () => {
  const backends = [backend(0, 'http://127.0.0.1:1/', false), backend(1, 'http://127.0.0.1:2/', false)];
  assert.equal(pickBackend(backends, '/vaults/photos/img.jpg'), undefined);
});

test('pickBackend only ever picks a healthy backend', () => {
  const backends = [
    backend(0, 'http://127.0.0.1:1/', false),
    backend(1, 'http://127.0.0.1:2/', true),
    backend(2, 'http://127.0.0.1:3/', false),
  ];
  for (const path of ['/a', '/b', '/vaults/x/y.mkv', '/']) {
    assert.equal(pickBackend(backends, path)?.id, 1);
  }
});

test('pickBackend is deterministic — repeated calls for the same path pick the same backend (affinity)', () => {
  const backends = [backend(0, 'http://127.0.0.1:1/', true), backend(1, 'http://127.0.0.1:2/', true), backend(2, 'http://127.0.0.1:3/', true)];
  const path = '/vaults/photos/holiday/img_0042.jpg';
  const first = pickBackend(backends, path)?.id;
  for (let i = 0; i < 20; i++) {
    assert.equal(pickBackend(backends, path)?.id, first);
  }
});

test('pickBackend spreads different paths across the healthy set (not everything on one backend)', () => {
  const backends = [backend(0, 'http://127.0.0.1:1/', true), backend(1, 'http://127.0.0.1:2/', true), backend(2, 'http://127.0.0.1:3/', true)];
  const chosen = new Set<number>();
  for (let i = 0; i < 50; i++) {
    const id = pickBackend(backends, `/file-${String(i)}.bin`)?.id;
    if (id !== undefined) chosen.add(id);
  }
  assert.ok(chosen.size > 1, `expected paths to spread across backends, only used: ${[...chosen].join(',')}`);
});

test('READ_SAFE_METHODS is exactly the WebDAV-read set — every mutating verb bisync/backup can send is excluded', () => {
  assert.deepEqual([...READ_SAFE_METHODS].sort(), ['GET', 'HEAD', 'OPTIONS', 'PROPFIND']);
  for (const mutating of ['PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY', 'PROPPATCH', 'LOCK', 'UNLOCK', 'POST']) {
    assert.equal(READ_SAFE_METHODS.has(mutating), false, `${mutating} must not be read-safe`);
  }
});

// ── BridgeFarmProxy: real HTTP end to end ───────────────────────────────────────────────────────

function startFakeBackend(handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void): Promise<{ server: Server; url: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${String(address.port)}/` });
    });
  });
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('constructor refuses a non-loopback host', () => {
  assert.throws(
    () => new BridgeFarmProxy({ backends: () => [], primaryUrl: () => 'http://127.0.0.1:1/', host: '0.0.0.0' }),
    /loopback/,
  );
});

test('SECURITY: a write is NEVER routed to a farm backend, even when one is healthy — it always reaches primaryUrl', async () => {
  const farmHits: string[] = [];
  const primaryHits: { method: string | undefined; body: string }[] = [];
  const { server: farmServer, url: farmUrl } = await startFakeBackend((req, res) => {
    farmHits.push(req.method ?? '');
    res.writeHead(500).end('a write must never reach here');
  });
  const { server: primaryServer, url: primaryUrl } = await startFakeBackend((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      primaryHits.push({ method: req.method, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(201).end('created');
    });
  });

  const proxy = new BridgeFarmProxy({
    backends: () => [backend(0, farmUrl, true)],
    primaryUrl: () => primaryUrl,
  });
  await proxy.start();
  try {
    for (const method of ['PUT', 'DELETE', 'MKCOL', 'MOVE', 'PROPPATCH']) {
      const res = await fetch(new URL('/vaults/x/file.bin', proxy.url), {
        method,
        ...(method === 'PUT' ? { body: 'payload' } : {}),
      });
      assert.equal(res.status, 201, `${method} should have reached the primary, not the farm's 500`);
      await res.text();
    }
    assert.deepEqual(farmHits, [], 'the farm backend must never see a mutating request');
    assert.equal(primaryHits.length, 5);
    assert.equal(primaryHits.find((h) => h.method === 'PUT')?.body, 'payload');
  } finally {
    await proxy.stop();
    await stopServer(farmServer);
    await stopServer(primaryServer);
  }
});

test('a read IS routed to a healthy farm backend, not the primary', async () => {
  const farmHits: string[] = [];
  const primaryHits: string[] = [];
  const { server: farmServer, url: farmUrl } = await startFakeBackend((req, res) => {
    farmHits.push(req.method ?? '');
    res.writeHead(200).end('from farm');
  });
  const { server: primaryServer, url: primaryUrl } = await startFakeBackend((req, res) => {
    primaryHits.push(req.method ?? '');
    res.writeHead(200).end('from primary');
  });

  const proxy = new BridgeFarmProxy({ backends: () => [backend(0, farmUrl, true)], primaryUrl: () => primaryUrl });
  await proxy.start();
  try {
    for (const method of ['GET', 'HEAD', 'PROPFIND', 'OPTIONS']) {
      const res = await fetch(new URL('/vaults/x/file.bin', proxy.url), { method });
      await res.text();
    }
    assert.deepEqual(farmHits.sort(), ['GET', 'HEAD', 'OPTIONS', 'PROPFIND']);
    assert.deepEqual(primaryHits, []);
  } finally {
    await proxy.stop();
    await stopServer(farmServer);
    await stopServer(primaryServer);
  }
});

test('a read falls back to primaryUrl when no farm backend is healthy, instead of failing outright', async () => {
  const primaryHits: string[] = [];
  const { server: primaryServer, url: primaryUrl } = await startFakeBackend((req, res) => {
    primaryHits.push(req.method ?? '');
    res.writeHead(200).end('from primary');
  });

  const proxy = new BridgeFarmProxy({
    backends: () => [backend(0, 'http://127.0.0.1:9/', false)],
    primaryUrl: () => primaryUrl,
  });
  await proxy.start();
  try {
    const res = await fetch(proxy.url);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'from primary');
    assert.deepEqual(primaryHits, ['GET']);
  } finally {
    await proxy.stop();
    await stopServer(primaryServer);
  }
});

test('responds 502 when the chosen backend is unreachable at the network level', async () => {
  // Nothing listens on this port — bind-and-immediately-close guarantees that on loopback.
  const { server, url } = await startFakeBackend((_req, res) => res.end());
  await stopServer(server);

  const proxy = new BridgeFarmProxy({ backends: () => [backend(0, url, true)], primaryUrl: () => url });
  await proxy.start();
  try {
    const res = await fetch(proxy.url);
    assert.equal(res.status, 502);
    await res.text();
  } finally {
    await proxy.stop();
  }
});

test('a client that disconnects before the backend responds does not leak the outbound request', async () => {
  let backendSawClose = false;
  const { server, url } = await startFakeBackend((req) => {
    // Deliberately never responds — the only way the connection ever ends is if the proxy tears it
    // down after the client goes away.
    req.on('close', () => {
      backendSawClose = true;
    });
  });

  const proxy = new BridgeFarmProxy({ backends: () => [backend(0, url, true)], primaryUrl: () => url });
  await proxy.start();
  try {
    const controller = new AbortController();
    const pending = fetch(proxy.url, { signal: controller.signal }).catch(() => undefined);
    // Give the request time to actually reach the backend before aborting.
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await pending;

    const deadline = Date.now() + 2000;
    while (!backendSawClose && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(backendSawClose, true, 'the outbound request to the backend must be torn down, not left running');
  } finally {
    await proxy.stop();
    await stopServer(server);
  }
});

test('routes different reads across multiple real backends and each sees only its own share', async () => {
  const hits = [new Set<string>(), new Set<string>()];
  const backends = await Promise.all(
    [0, 1].map(async (i) => {
      const { server, url } = await startFakeBackend((req, res) => {
        hits[i]?.add(req.url ?? '');
        res.end('ok');
      });
      return { server, url };
    }),
  );

  const proxy = new BridgeFarmProxy({
    backends: () => backends.map((b, i) => backend(i, b.url, true)),
    primaryUrl: () => backends[0]!.url,
  });
  await proxy.start();
  try {
    for (let i = 0; i < 20; i++) {
      const res = await fetch(new URL(`/file-${String(i)}.bin`, proxy.url));
      await res.text();
    }
    const totalHits = hits[0]!.size + hits[1]!.size;
    assert.equal(totalHits, 20, 'every request must be served by exactly one backend, once');
    assert.ok(hits[0]!.size > 0 && hits[1]!.size > 0, 'both backends should have received some share');
  } finally {
    await proxy.stop();
    await Promise.all(backends.map((b) => stopServer(b.server)));
  }
});

test('start()/stop() are idempotent', async () => {
  const proxy = new BridgeFarmProxy({ backends: () => [], primaryUrl: () => 'http://127.0.0.1:1/' });
  await proxy.start();
  await proxy.start();
  assert.equal(proxy.isRunning, true);
  await proxy.stop();
  await proxy.stop();
  assert.equal(proxy.isRunning, false);
});

test('url getter throws before start()', () => {
  const proxy = new BridgeFarmProxy({ backends: () => [], primaryUrl: () => 'http://127.0.0.1:1/' });
  assert.throws(() => proxy.url, /not running/);
});

