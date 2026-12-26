import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlServer } from './server.js';
import { ControlClient } from './client.js';
import { assertTailscaleRange } from './socketPath.js';
import type { ControlRequest, ControlResponse, UnixControlTarget } from './index.js';

const OK_HANDLER = async (req: ControlRequest): Promise<ControlResponse> =>
  req.op === 'status' ? { ok: true } : { ok: false, error: { code: 'unknown_op', message: req.op } };

function unixTarget(name: string): UnixControlTarget {
  // Windows binds named pipes, not socket files (a .sock path there is EACCES).
  if (process.platform === 'win32') return { kind: 'unix', path: `\\\\.\\pipe\\ss-${name}-${process.pid}` };
  return { kind: 'unix', path: join(tmpdir(), `ss-${name}-${process.pid}.sock`) };
}

function rawRequest(
  target: UnixControlTarget,
  opts: { path: string; method?: string; headers?: Record<string, string> },
): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      { socketPath: target.path, path: opts.path, method: opts.method ?? 'GET', headers: opts.headers },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    r.on('error', reject);
    r.end();
  });
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('control round-trip + event broadcast over a unix socket', { skip: process.platform === 'win32' }, async () => {
  const target = unixTarget('ctl');
  const server = new ControlServer({
    target,
    handler: async (req: ControlRequest): Promise<ControlResponse> => {
      if (req.op === 'status') return { ok: true, data: { version: 'test' } };
      return { ok: false, error: { code: 'unknown_op', message: req.op } };
    },
  });
  await server.listen();
  try {
    const client = new ControlClient({ target });

    assert.equal(await client.health(), true, 'health should be 200');

    const res = await client.request({ op: 'status' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { version: 'test' });

    const events: unknown[] = [];
    const received = new Promise<void>((resolve) => {
      const unsub = client.subscribe((ev) => {
        events.push(ev);
        unsub();
        resolve();
      });
      void unsub;
    });
    await delay(50); // let the SSE subscription register on the server
    server.broadcast({
      type: 'bridge.status',
      bridge: { running: true, url: 'x', healthy: true, restarts: 0 },
    });
    await received;
    assert.equal(events.length, 1);
  } finally {
    await server.close();
  }
});

test('unknown op returns a typed error', { skip: process.platform === 'win32' }, async () => {
  const target = unixTarget('ctl2');
  const server = new ControlServer({ target, handler: OK_HANDLER });
  await server.listen();
  try {
    const client = new ControlClient({ target });
    const res = await client.request({ op: 'logout' });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'unknown_op');
  } finally {
    await server.close();
  }
});

test('rejects requests with a forbidden Host header (DNS-rebinding guard)', { skip: process.platform === 'win32' }, async () => {
  const target = unixTarget('ctl3');
  const server = new ControlServer({ target, handler: OK_HANDLER });
  await server.listen();
  try {
    const res = await rawRequest(target, { path: '/v1/health', headers: { host: 'evil.example.com' } });
    assert.equal(res.status, 403);
  } finally {
    await server.close();
  }
});

test('rejects requests carrying an Origin header (no legitimate browser caller)', { skip: process.platform === 'win32' }, async () => {
  const target = unixTarget('ctl4');
  const server = new ControlServer({ target, handler: OK_HANDLER });
  await server.listen();
  try {
    const res = await rawRequest(target, {
      path: '/v1/health',
      headers: { host: 'localhost', origin: 'http://evil.example.com' },
    });
    assert.equal(res.status, 403);
  } finally {
    await server.close();
  }
});

test('a second server refuses to steal a socket a live instance still holds', { skip: process.platform === 'win32' }, async () => {
  const target = unixTarget('ctl5');
  const first = new ControlServer({ target, handler: OK_HANDLER });
  await first.listen();
  try {
    const second = new ControlServer({ target, handler: OK_HANDLER });
    await assert.rejects(() => second.listen(), /already listening/);

    // The first instance must still be perfectly reachable — nothing was stolen.
    const client = new ControlClient({ target });
    assert.equal(await client.health(), true);
  } finally {
    await first.close();
  }
});

test('a fresh server reclaims a stale lock left by a dead process', { skip: process.platform === 'win32' }, async () => {
  const target = unixTarget('ctl6');
  const { writeFileSync } = await import('node:fs');
  // Simulate a crashed daemon: a lockfile pointing at a PID that cannot possibly be alive.
  writeFileSync(`${target.path}.lock`, '999999999');

  const server = new ControlServer({ target, handler: OK_HANDLER });
  await server.listen(); // must reclaim the stale lock rather than refusing to start
  try {
    const client = new ControlClient({ target });
    assert.equal(await client.health(), true);
  } finally {
    await server.close();
  }
});

// --- ADR-0007: Tailscale-bound TCP transport -------------------------------------------------

test('assertTailscaleRange: accepts the 100.64.0.0/10 boundaries, rejects everything else', () => {
  const accepted = ['100.64.0.0', '100.80.0.42', '100.100.100.100', '100.127.255.255'];
  const rejected = [
    '100.63.255.255', // just below the range
    '100.128.0.0', // just above the range
    '192.0.2.25', // LAN
    '127.0.0.1', // loopback
    '0.0.0.0', // wildcard
    'localhost', // not an IPv4 literal
    '', // empty
  ];
  for (const ip of accepted) assert.doesNotThrow(() => assertTailscaleRange(ip), `expected ${ip} to be accepted`);
  for (const ip of rejected) assert.throws(() => assertTailscaleRange(ip), `expected ${ip} to be rejected`);
});

test('assertTailscaleRange: rejects non-canonical IPv4 strings that regex alone would accept (ADR-0007 round-2 finding)', () => {
  // These pass a naive `\d{1,3}`-per-octet regex but are NOT literal IPv4 addresses per
  // net.isIPv4 — Node would treat them as a HOSTNAME and perform a real DNS lookup on them.
  // This is the exact bug the adversarial review caught: octets >255 and leading zeros.
  const mustReject = [
    '100.64.0.999', // octet out of 0-255 range
    '100.64.00.01', // leading zeros — not canonical
    '100.076.238.13', // leading zero on an otherwise in-range octet
    '100.64.0.1.1', // too many octets
    '100.64.0', // too few octets
  ];
  for (const ip of mustReject) {
    assert.throws(() => assertTailscaleRange(ip), /literal IPv4 address/, `expected ${ip} to be rejected as non-literal`);
  }
});

test('ControlServer requires a token for any TCP target', () => {
  assert.throws(
    () =>
      new ControlServer({
        handler: OK_HANDLER,
        target: unixTarget('ctl7'),
        additionalTargets: [{ kind: 'tcp', host: '100.80.0.42', port: 47433 }],
        // no token
      }),
    /bearer token is required/,
  );
});

test('ControlServer rejects an out-of-tailnet-range TCP target BEFORE attempting to bind', async () => {
  const server = new ControlServer({
    handler: OK_HANDLER,
    target: unixTarget('ctl8'),
    additionalTargets: [{ kind: 'tcp', host: '192.0.2.25', port: 47433 }], // real LAN IP, not tailnet
    token: 'test-token',
  });
  // Must reject via the range guard, not e.g. EADDRNOTAVAIL from the OS — proving the check runs
  // before any bind attempt (no live tailscale0 interface is needed for this test to be valid).
  await assert.rejects(() => server.listen(), /100\.64\.0\.0\/10/);
});

test('ControlClient requires a token when constructed with a TCP target', () => {
  assert.throws(
    () => new ControlClient({ target: { kind: 'tcp', host: '100.80.0.42', port: 47433 } }),
    /bearer token is required/,
  );
});

test('ControlClient refuses to construct a TCP target outside the tailnet range', () => {
  assert.throws(
    () => new ControlClient({ target: { kind: 'tcp', host: '192.0.2.25', port: 47433 }, token: 'x' }),
    /100\.64\.0\.0\/10/,
  );
});

test('ControlServer requires at least one unix/named-pipe target (ADR-0007 round-2 finding)', () => {
  assert.throws(
    () =>
      new ControlServer({
        handler: OK_HANDLER,
        target: { kind: 'tcp', host: '100.80.0.42', port: 47433 }, // TCP as the ONLY/primary target
        token: 'test-token',
      }),
    /at least one unix\/named-pipe target is required/,
  );
});

test(
  'unix-socket requests never require the bearer token, even when one is configured (ADR-0007 round-3 finding)',
  { skip: process.platform === 'win32' },
  async () => {
    const target = unixTarget('ctl10');
    // In production a token is only ever set because a TCP target exists (the constructor forces
    // this), but binding a real TCP target here would require an actual tailscale0 interface —
    // exactly what the automated suite avoids (see ADR-0007). Setting the token directly, with a
    // unix-only target, isolates the behavior under test: does the OS-gated Unix transport ever
    // demand a token it doesn't need? The docstring on ControlServerOptions.token says no.
    const server = new ControlServer({ target, token: 'a-token-that-should-not-be-required', handler: OK_HANDLER });
    await server.listen();
    try {
      const client = new ControlClient({ target }); // no token
      assert.equal(await client.health(), true, 'unix client with no token must be authorized');
      const res = await client.request({ op: 'status' });
      assert.equal(res.ok, true);
    } finally {
      await server.close();
    }
  },
);

test(
  'ControlServer.listen() is re-entrancy-safe: a second call cannot steal or drop the first listener\'s lock (ADR-0007 round-2 finding)',
  { skip: process.platform === 'win32' },
  async () => {
    const target = unixTarget('ctl9');
    const server = new ControlServer({ target, handler: OK_HANDLER });
    await server.listen();
    try {
      await assert.rejects(() => server.listen(), /already listening — call close\(\)/);

      // The bug this guards against: the failed second attempt used to sweep EVERY lock this
      // instance ever held, including the first (still-running) listener's — deleting its
      // lockfile out from under it. Prove that didn't happen: the lock must still exist, and the
      // listener must still be fully reachable.
      const { existsSync } = await import('node:fs');
      assert.equal(existsSync(`${target.path}.lock`), true, 'the first listener\'s lock must survive');

      const client = new ControlClient({ target });
      assert.equal(await client.health(), true, 'the first listener must still be reachable');
    } finally {
      await server.close();
    }
  },
);

test(
  'listen() creates a not-yet-existing runtime dir before opening the lock (fresh-machine boot)',
  { skip: process.platform === 'win32' },
  async () => {
    // Regression: on a fresh machine the default runtime dir (e.g. /tmp/scramblesync-<uid>) does
    // not exist yet. `bindUnix` used to acquire the lock (`<socket>.lock`) BEFORE calling
    // `ensureSecureDir(dir)`, so the very first daemon start failed with
    // `ENOENT: open '<dir>/control.sock.lock'`. The dir must be created first.
    const { mkdtempSync, rmSync, statSync } = await import('node:fs');
    const base = mkdtempSync(join(tmpdir(), 'ss-freshboot-'));
    const dir = join(base, 'scramblesync'); // deliberately absent until listen() creates it
    const target: UnixControlTarget = { kind: 'unix', path: join(dir, 'control.sock'), dir };
    const server = new ControlServer({ target, handler: OK_HANDLER });
    try {
      await server.listen(); // must not throw ENOENT on the lock
      assert.equal((statSync(dir).mode & 0o777).toString(8), '700', 'dir created 0700');
      const client = new ControlClient({ target });
      assert.equal(await client.health(), true);
    } finally {
      await server.close();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test('the handler is told which transport a request came in on', { skip: process.platform === 'win32' }, async () => {
  const target = unixTarget('meta');
  const seen: unknown[] = [];
  const server = new ControlServer({
    target,
    handler: async (_req, meta): Promise<ControlResponse> => {
      seen.push(meta);
      return { ok: true };
    },
  });
  await server.listen();
  try {
    const client = new ControlClient({ target });
    await client.request({ op: 'status' });
    assert.deepEqual(seen, [{ transport: 'unix' }]);
  } finally {
    await server.close();
  }
});
