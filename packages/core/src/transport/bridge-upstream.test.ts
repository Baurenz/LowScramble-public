/**
 * Scramble Cloud outage handling, end to end against a REAL child process.
 *
 * The defect (measured live 2026-10-21, a 4 h 40 min outage): the bridge answers an empty 500
 * because Scramble's API does, but nothing downstream could tell "the vendor is down" from "the
 * bridge is wedged" — so the supervisor restarted a healthy bridge every ~45 s, and the scheduler
 * counted every doomed run until the folder pair PARKED itself after 8 failures.
 *
 * The fix has two halves this file covers together:
 *
 * - `probeUpstream` / `BridgeSupervisorOptions.upstreamProbe` — one bare unauthenticated GET to
 *   Scramble's API. When the bridge answers 5xx and the API answers 5xx too, the condition becomes
 *   `upstream-down`: no restart, however long the outage lasts, and the condition clears itself on
 *   the first healthy probe. `up`/`unknown`/throwing probes must reproduce the OLD behaviour
 *   (degraded, restart after `serverErrorRestartThreshold`) — an outage claim from a probe that
 *   cannot reach the API would hide problems the user can actually fix.
 * - The probe is consulted ONLY for 5xx/unexpected bridge answers. A healthy bridge, a 401, or a
 *   logged-out body must never reach it.
 *
 * Sibling of `bridge-saturation.test.ts` / `bridge-flapping.test.ts`, deliberately the same shape:
 * real `node` child fixtures, a `FakeSecretStore`, and polling helpers instead of sleeps that
 * assert nothing.
 */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BridgeSupervisor,
  BRIDGE_SECRET_REF,
  createUpstreamProbe,
  DEFAULT_UPSTREAM_PROBE_URL,
  probeUpstream,
  type BridgeCondition,
  type UpstreamProbe,
} from './BridgeSupervisor.js';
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

// ── probeUpstream, against a fake fetch ──────────────────────────────────────

function stubFetch(
  handler: (url: string, init: RequestInit) => Promise<unknown>,
): { fetchImpl: typeof fetch; requests: { url: string; init: RequestInit }[] } {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const recorded = { url: String(input), init: init ?? {} };
    requests.push(recorded);
    return await handler(recorded.url, recorded.init);
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

/** A hand-made Response-like: only `status` and a cancellable `body` are ever touched. */
function stubResponse(status: number, onCancel?: () => void): Response {
  return {
    status,
    body: {
      cancel: async () => {
        onCancel?.();
      },
    },
  } as unknown as Response;
}

test('probeUpstream: a 5xx from the API means down, anything else means up', async () => {
  for (const status of [500, 502, 503]) {
    const { fetchImpl } = stubFetch(async () => stubResponse(status));
    assert.deepEqual(await probeUpstream({ url: 'https://api.test/', fetchImpl }), {
      kind: 'down',
      status,
    });
  }
  for (const status of [200, 404, 301]) {
    const { fetchImpl } = stubFetch(async () => stubResponse(status));
    assert.deepEqual(await probeUpstream({ url: 'https://api.test/', fetchImpl }), {
      kind: 'up',
      status,
    });
  }
});

test('probeUpstream: a fetch failure is unknown with the reason, never throws', async () => {
  const { fetchImpl } = stubFetch(async () => {
    throw new Error('no route to host');
  });
  assert.deepEqual(await probeUpstream({ url: 'https://api.test/', fetchImpl }), {
    kind: 'unknown',
    detail: 'no route to host',
  });
});

test('probeUpstream: a timeout is unknown, NOT down — our own network dying must not read as a Scramble outage', async () => {
  const { fetchImpl } = stubFetch(async () => {
    throw new DOMException('x', 'TimeoutError');
  });
  assert.deepEqual(await probeUpstream({ url: 'https://api.test/', fetchImpl }), {
    kind: 'unknown',
    detail: 'x',
  });
});

test('probeUpstream: one bare GET — manual redirects, no credentials, body cancelled', async () => {
  let cancelled = false;
  const { fetchImpl, requests } = stubFetch(async () =>
    stubResponse(503, () => {
      cancelled = true;
    }),
  );
  const probe = await probeUpstream({ url: 'https://api.test/api/scramble.php', fetchImpl });
  assert.deepEqual(probe, { kind: 'down', status: 503 });

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.url, 'https://api.test/api/scramble.php');
  assert.equal(request.init.method, 'GET');
  assert.equal(request.init.redirect, 'manual');
  const headers = (request.init.headers ?? {}) as Record<string, unknown>;
  assert.equal(headers['authorization'], undefined, 'the probe sends no credentials');
  assert.equal(headers['cookie'], undefined, 'and no cookies');
  assert.equal(cancelled, true, 'the response body must be cancelled so the connection is released');
});

test('probeUpstream: no url means EXACTLY the production API endpoint', async () => {
  assert.equal(DEFAULT_UPSTREAM_PROBE_URL, 'https://api.scramble.cloud/api/scramble.php');
  const { fetchImpl, requests } = stubFetch(async () => stubResponse(503));
  assert.deepEqual(await probeUpstream({ fetchImpl }), { kind: 'down', status: 503 });
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0]?.url,
    'https://api.scramble.cloud/api/scramble.php',
    'a probe without an explicit url must hit the real API endpoint, nowhere else',
  );
});

test('createUpstreamProbe: returns a function that forwards its configured url and options', async () => {
  const { fetchImpl, requests } = stubFetch(async () => stubResponse(200));
  const probe = createUpstreamProbe({ url: 'https://probe.invalid/health', fetchImpl });
  assert.equal(typeof probe, 'function');
  assert.deepEqual(await probe(), { kind: 'up', status: 200 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, 'https://probe.invalid/health', 'the override url reaches fetch');
});

test('probeUpstream: timeoutMs aborts the in-flight request and answers unknown fast', async () => {
  let seenSignal: AbortSignal | null | undefined;
  const { fetchImpl } = stubFetch((_url, init) => {
    seenSignal = init.signal;
    return new Promise<never>((_resolve, reject) => {
      // REF'd fallback: AbortSignal.timeout's own timer is unref'd, so without this the event
      // loop would empty while we wait and the runner would cancel the test. If the probe never
      // aborts, this turns it into a normal assertion failure instead.
      const hold = setTimeout(() => {
        reject(new Error('the probe never aborted the request'));
      }, 5_000);
      init.signal?.addEventListener('abort', () => {
        clearTimeout(hold);
        reject(init.signal?.reason ?? new Error('aborted'));
      });
    });
  });
  const started = Date.now();
  const probe = await probeUpstream({ timeoutMs: 50, fetchImpl });
  const elapsed = Date.now() - started;
  assert.ok(seenSignal instanceof AbortSignal, 'the probe passes an AbortSignal in the request init');
  assert.equal(probe.kind, 'unknown', 'an aborted probe is inconclusive, never down');
  assert.notEqual(probe.detail, 'the probe never aborted the request', 'the abort, not the fallback, fired');
  assert.ok(elapsed < 2_000, `a 50 ms timeout must resolve well under 2 s (took ${elapsed} ms)`);
});

// ── the supervisor, against a real child fixture ─────────────────────────────

/**
 * A bridge whose PROPFIND status and body are read from a state file on EVERY request, so the test
 * flips the fixture's behaviour mid-flight (`writeFileSync`) without restarting anything.
 */
function controllableBridge(
  dir: string,
  initial: { status: number; body?: string },
): { script: string; stateFile: string } {
  const stateFile = join(dir, 'bridge-state.json');
  writeFileSync(stateFile, JSON.stringify(initial));
  const script = join(dir, 'fake-bridge.mjs');
  writeFileSync(
    script,
    [
      "import http from 'node:http';",
      "import { readFileSync } from 'node:fs';",
      'const port = Number(process.argv.find((a, i) => process.argv[i - 1] === "-p"));',
      'const stateFile = process.argv.find((a, i) => process.argv[i - 1] === "--state-file");',
      'const server = http.createServer((req, res) => {',
      '  let state = { status: 500, body: "" };',
      "  try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* keep the default */ }",
      '  if (req.method === "PROPFIND") {',
      '    res.writeHead(state.status);',
      '    res.end(state.body ?? "");',
      '    return;',
      '  }',
      '  res.writeHead(200);',
      '  res.end();',
      '});',
      'server.listen(port, "127.0.0.1", () => {',
      '  console.log(`Starting WebDAV server on http://127.0.0.1:${port}`);',
      "  console.log('WebDAV server is running. Press Ctrl+C to stop.');",
      '});',
    ].join('\n'),
  );
  return { script, stateFile };
}

function setBridgeState(stateFile: string, status: number, body = ''): void {
  writeFileSync(stateFile, JSON.stringify({ status, body }));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * A REF'd sleep, for the windows where the fixture child has already been stopped (auth-failed /
 * logged-out suppress restarts and terminate it) — nothing else holds the event loop up, and an
 * unref'd timer would let the runner conclude the test is still pending on an empty loop.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${what}`);
    // The REF'd sleep: when a fixture child has just been stopped (auth-failed / logged-out
    // suppress restarts and terminate it) nothing else may hold the event loop up — an unref'd
    // timer here let the runner cancel the whole test ("Promise resolution is still pending but
    // the event loop has already resolved"), skipping the cleanup below.
    await sleep(10);
  }
}

/**
 * Cleanup a test registers up front, so it cannot be skipped the way a `finally` can when the
 * runner cancels a test: stop the bridge, then drop the temp dir.
 */
function cleanup(t: TestContext, bridge: BridgeSupervisor, dir: string): void {
  t.after(async () => {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  });
}

function makeSupervisor(
  script: string,
  port: number,
  stateFile: string,
  upstreamProbe?: () => Promise<UpstreamProbe>,
  fetchImpl?: typeof fetch,
): BridgeSupervisor {
  return new BridgeSupervisor({
    secrets: new FakeSecretStore(),
    binary: process.execPath,
    prefixArgs: [script],
    extraArgs: ['--state-file', stateFile],
    // Never the default 1900 — that is SSDP's port and is genuinely occupied on a real Windows
    // desktop, which would make the fixture die of EADDRINUSE instead of testing anything.
    port,
    healthCheckIntervalMs: 100,
    // Generous, because the fixture is a real `node` process: under a loaded machine (the full
    // suite runs 400+ tests) a short grace lets the first probe fire before the server is
    // listening, and a connection *refusal* is correctly never excused as an outage.
    healthCheckGraceMs: 2_000,
    probeTimeoutMs: 500,
    busyProbeTimeoutMs: 500,
    serverErrorRestartThreshold: 3,
    ...(upstreamProbe !== undefined ? { upstreamProbe } : {}),
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
}

test('upstream says down: condition upstream-down, NO restart however long, and it clears itself', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
  const { script, stateFile } = controllableBridge(dir, { status: 500 });
  const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => ({
    kind: 'down',
    status: 503,
  }));
  cleanup(t, bridge, dir);

  await bridge.start();
  await waitFor(
    () => bridge.status().condition === 'upstream-down',
    'a bridge answering 5xx while the API is down to be reported as upstream-down',
  );
  const status = bridge.status();
  assert.equal(status.healthy, false, 'an upstream outage is not a healthy bridge');
  assert.match(
    status.lastError ?? '',
    /Scramble Cloud is not answering \(HTTP 503\)/,
    'lastError names the outage and its status',
  );

  const pid = bridge.process?.pid;
  assert.ok(pid, 'the fixture bridge must be running with a pid');
  // Ten health probes' worth of 5xx at 100 ms intervals — far past serverErrorRestartThreshold
  // (3). This is the assertion that fails if the fix regresses to "restart every 45 s". The
  // bridge child is alive the whole time, so the UNREF'd delay is safe here (the REF'd one is
  // for the windows where nothing but a timer holds the event loop).
  await delay(1_000);
  assert.equal(bridge.process?.pid, pid, 'an upstream-down bridge must never be restarted');
  assert.equal(bridge.status().restarts, 0, 'the outage is not the bridge\'s fault');

  // Scramble recovers — the fixture starts answering 207 again and the condition must clear
  // BY ITSELF, with no restart and no user action.
  setBridgeState(stateFile, 207, '<multistatus/>');
  await waitFor(
    () => bridge.status().condition === 'healthy',
    'the bridge to recover by itself once the API is back',
  );
  assert.equal(bridge.status().lastError, undefined, 'recovery clears the error');
});

/**
 * The shared shape of the "the upstream probe could not confirm an outage" cases: a bridge that is
 * healthy, then answers 500 forever, must follow the OLD path — `degraded`, then a restart past
 * the threshold. Applies when the probe says `up`, says `unknown`, or throws.
 */
async function expectDegradedThenRestarted(
  t: TestContext,
  upstreamProbe: () => Promise<UpstreamProbe>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
  const { script, stateFile } = controllableBridge(dir, { status: 207, body: '<multistatus/>' });
  const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, upstreamProbe);
  cleanup(t, bridge, dir);
  const seen: BridgeCondition[] = [];
  bridge.on('state', (c) => seen.push(c));

  await bridge.start();
  await waitFor(() => seen.includes('healthy'), 'the bridge to come up healthy');
  const pid = bridge.process?.pid;
  assert.ok(pid);

  setBridgeState(stateFile, 500);
  await waitFor(
    () => seen.includes('degraded'),
    'a bridge answering 5xx while the API is UP to be reported as degraded',
  );
  await waitFor(
    () => bridge.status().restarts >= 1,
    'a persistently 5xx bridge with the API up to be restarted',
  );
  await waitFor(
    () => bridge.process?.pid !== null && bridge.process?.pid !== undefined && bridge.process.pid !== pid,
    'a restart to mean a fresh child process',
  );
}

test('upstream says up: a persistent 5xx degrades and the bridge IS restarted (old behaviour)', async (t) => {
  await expectDegradedThenRestarted(t, async () => ({ kind: 'up', status: 200 }));
});

test('upstream says unknown: old behaviour — degraded, then restarted', async (t) => {
  await expectDegradedThenRestarted(t, async () => ({ kind: 'unknown', detail: 'no route to host' }));
});

test('a THROWING upstream probe must not crash the health check — old behaviour', async (t) => {
  await expectDegradedThenRestarted(t, async () => {
    throw new Error('probe exploded');
  });
});

test('no upstreamProbe option: a persistent 5xx still restarts — and a healthy bridge never consults a probe', async (t) => {
  // Part 1 — nothing wired at all: exactly the pre-fix behaviour, restart included.
  {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
    const { script, stateFile } = controllableBridge(dir, { status: 500 });
    const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile);
    cleanup(t, bridge, dir);
    await bridge.start();
    await waitFor(
      () => bridge.status().restarts >= 1,
      'a wedged bridge with no upstream probe to be restarted (old behaviour)',
    );
  }

  // Part 2 — a probe IS wired, but the bridge always answers 207: it must never be asked. This is
  // what proves the option is only consulted for 5xx/unexpected bridge answers.
  {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
    const { script, stateFile } = controllableBridge(dir, { status: 207, body: '<multistatus/>' });
    let probes = 0;
    const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => {
      probes += 1;
      return { kind: 'down', status: 503 };
    });
    cleanup(t, bridge, dir);
    await bridge.start();
    await waitFor(() => bridge.status().condition === 'healthy', 'the bridge to come up healthy');
    await delay(1_000); // ten probes' worth of healthy answers
    assert.equal(probes, 0, 'a healthy bridge never consults the upstream probe');
    assert.equal(bridge.status().restarts, 0);
  }
});

test('401 and logged-out answers never consult the upstream probe', async (t) => {
  // Wrong basic-auth credentials: `auth-failed` is user-actionable, not restartable — and the
  // supervisor asks nobody else about it.
  {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
    const { script, stateFile } = controllableBridge(dir, { status: 401, body: 'Unauthorized' });
    let probes = 0;
    const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => {
      probes += 1;
      return { kind: 'down', status: 503 };
    });
    cleanup(t, bridge, dir);
    await bridge.start();
    await waitFor(
      () => bridge.status().condition === 'auth-failed',
      'the 401 to be classified as auth-failed',
    );
    await sleep(500); // several probes' worth
    assert.equal(probes, 0, 'a 401 must never reach the upstream probe');
  }

  // A logged-out body classifies BEFORE the 5xx branch even though the status IS a 5xx — the
  // bridge swallows the vendor's error, so the body is the only evidence of the real condition.
  {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
    const { script, stateFile } = controllableBridge(dir, { status: 500, body: 'not logged in' });
    let probes = 0;
    const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => {
      probes += 1;
      return { kind: 'down', status: 503 };
    });
    cleanup(t, bridge, dir);
    await bridge.start();
    await waitFor(
      () => bridge.status().condition === 'logged-out',
      'a logged-out body on a 5xx to be classified as logged-out',
    );
    await sleep(500);
    assert.equal(probes, 0, 'a logged-out answer must never reach the upstream probe');
  }
});

// ── pins: the outage excuse has sharp edges ──────────────────────────────────

/** A `fetch` that always fails transport-level, ECONNREFUSED-style (like transport.test.ts). */
function throwingFetch(err: unknown): typeof fetch {
  return (async () => {
    throw err;
  }) as unknown as typeof fetch;
}

function connRefused(): Error {
  const err = new TypeError('fetch failed');
  (err as { cause?: unknown }).cause = { code: 'ECONNREFUSED' };
  return err;
}

test('no upstreamProbe option: the production API is NEVER contacted — the probe is strictly opt-in', async (t) => {
  const realFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requested.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return await realFetch(input, init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
  const { script, stateFile } = controllableBridge(dir, { status: 500 });
  const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile);
  cleanup(t, bridge, dir);
  await bridge.start();
  await waitFor(
    () => bridge.status().restarts >= 1,
    'the wedged bridge to pass the restart threshold',
  );

  const nonLoopback = requested.filter(
    (u) => !/^(https?:\/\/)(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/.test(u),
  );
  assert.deepEqual(
    nonLoopback,
    [],
    'no request may leave this machine — in particular none to api.scramble.cloud. ' +
      'Fails if `upstreamProbe: options.upstreamProbe` ever becomes `?? createUpstreamProbe()`.',
  );
});

test('a DEAD bridge is never excused: unreachable wins, the upstream probe is not consulted', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
  const { script, stateFile } = controllableBridge(dir, { status: 500 });
  let probes = 0;
  // Every bridge probe fails at transport level; the API supposedly answers 503. A dead socket
  // is ours to restart regardless — the upstream question is only asked when the bridge ANSWERS.
  const bridge = makeSupervisor(
    script,
    await freeLoopbackPort(),
    stateFile,
    async () => {
      probes += 1;
      return { kind: 'down', status: 503 };
    },
    throwingFetch(connRefused()),
  );
  cleanup(t, bridge, dir);

  await bridge.start();
  await waitFor(
    () => bridge.status().condition === 'unreachable',
    'the dead bridge to be reported unreachable, not upstream-down',
  );
  assert.equal(probes, 0, 'silence from the bridge must never reach the upstream probe');
  await waitFor(
    () => bridge.status().restarts >= 1,
    'a dead bridge to be restarted even while the API is down',
  );
  assert.equal(probes, 0, 'still no upstream consultation after the restart');
});

test('an UNEXPECTED bridge status routes to the upstream probe too — and is excused', async (t) => {
  for (const status of [404, 418]) {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
    const { script, stateFile } = controllableBridge(dir, { status });
    let probes = 0;
    const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => {
      probes += 1;
      return { kind: 'down', status: 503 };
    });
    cleanup(t, bridge, dir);

    await bridge.start();
    await waitFor(
      () => bridge.status().condition === 'upstream-down',
      `HTTP ${String(status)} from the bridge + API down to be reported as upstream-down`,
    );
    assert.ok(probes > 0, `the upstream probe was consulted for HTTP ${String(status)}`);
    const restartsSoFar = bridge.status().restarts;
    await sleep(700); // several probes' worth of the same unexpected answer
    assert.equal(
      bridge.status().restarts,
      restartsSoFar,
      `HTTP ${String(status)} + API down must never restart the bridge`,
    );
    assert.equal(bridge.status().condition, 'upstream-down');
  }
});

test('upstream-down persists through an INCONCLUSIVE probe — but the excuse is bounded', async (t) => {
  // Part 1 — mostly `down`, every 4th answer `unknown`: isolated inconclusive answers must not
  // lift the excuse (no `degraded` interlude, no restart) across ~15 health ticks.
  {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
    const { script, stateFile } = controllableBridge(dir, { status: 500 });
    let calls = 0;
    const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => {
      calls += 1;
      return calls % 4 === 0
        ? { kind: 'unknown', detail: 'timeout' }
        : { kind: 'down', status: 503 };
    });
    cleanup(t, bridge, dir);
    const seen: BridgeCondition[] = [];
    bridge.on('state', (c) => seen.push(c));

    await bridge.start();
    await waitFor(
      () => bridge.status().condition === 'upstream-down',
      'the outage to be confirmed and reported',
    );
    const pid = bridge.process?.pid;
    assert.ok(pid);
    const from = seen.indexOf('upstream-down');
    assert.ok(from >= 0);

    await sleep(1_700); // ~15 health probes at 100 ms intervals
    const after = seen.slice(from);
    assert.ok(
      !after.includes('degraded'),
      `an inconclusive probe must not flip upstream-down back to degraded; saw ${after.join(' → ')}`,
    );
    assert.equal(bridge.status().condition, 'upstream-down', 'still excused after ~15 ticks');
    assert.equal(bridge.status().restarts, 0, 'no restart while the excuse stands');
    assert.equal(bridge.process?.pid, pid, 'same child throughout');
  }

  // Part 2 — the bound on the NEW excuse. The outage is confirmed first (two `down` answers), then
  // the upstream probe goes inconclusive for good: past serverErrorRestartThreshold (3)
  // consecutive inconclusive ticks the excuse expires — `degraded`, then the bridge IS restarted.
  // (Starting from `unknown` alone would only re-test the OLD degraded-then-restart path and
  // pass even if upstream-down were excused for ever.)
  {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
    const { script, stateFile } = controllableBridge(dir, { status: 500 });
    let calls = 0;
    const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => {
      calls += 1;
      return calls <= 2 ? { kind: 'down', status: 503 } : { kind: 'unknown', detail: 'timeout' };
    });
    cleanup(t, bridge, dir);
    const seen: BridgeCondition[] = [];
    bridge.on('state', (c) => seen.push(c));

    await bridge.start();
    await waitFor(
      () => bridge.status().condition === 'upstream-down',
      'the outage to be confirmed before the probe goes inconclusive',
    );
    const pid = bridge.process?.pid;
    assert.ok(pid);
    await waitFor(
      () => bridge.status().restarts >= 1,
      'the bounded excuse to expire and the bridge to be restarted',
    );
    await waitFor(
      () =>
        bridge.process?.pid !== null &&
        bridge.process?.pid !== undefined &&
        bridge.process.pid !== pid,
      'the restart to mean a fresh child process',
    );
    const after = seen.slice(seen.indexOf('upstream-down'));
    assert.ok(
      after.includes('degraded'),
      `once the excuse expired the condition must say degraded; saw ${after.join(' → ')}`,
    );
  }
});

/**
 * Review finding BS-1. The upstream GET can take seconds; if the bridge child dies ON ITS OWN in
 * that window, `SupervisedProcess` respawns into the same object, so the stop()/restart() guard
 * still passes — and the late `down` answer used to repaint "nothing is wrong on this device" over
 * a bridge that is dead (or freshly respawned) and was already reported `unreachable`.
 */
for (const respawned of [false, true]) {
  test(`a child that dies mid-probe is not repainted as an outage by the late answer (${
    respawned ? 'after the respawn' : 'while down'
  })`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
    const { script, stateFile } = controllableBridge(dir, { status: 500 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = 0;
    const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => {
      asked += 1;
      if (asked > 1) return { kind: 'unknown', detail: 'later ticks stay inconclusive' };
      await gate; // the slow first answer — it will be `down`, and it will be late
      return { kind: 'down', status: 503 };
    });
    cleanup(t, bridge, dir);
    t.after(() => release()); // never leave the probe hanging if an assertion fails first

    await bridge.start();
    await waitFor(() => asked >= 1, 'the first health tick to consult the (blocked) upstream probe');
    const pid = bridge.process?.pid;
    assert.ok(pid);

    process.kill(pid, 'SIGKILL');
    await waitFor(() => bridge.condition === 'unreachable', 'the crash to be reported');
    if (respawned) {
      await waitFor(
        () => bridge.process?.pid !== null && bridge.process?.pid !== undefined && bridge.process.pid !== pid,
        'the supervisor to respawn a fresh child',
      );
    }

    release(); // the late `down` lands now
    await sleep(300);

    assert.notEqual(
      bridge.condition,
      'upstream-down',
      'a verdict about a process that is gone must not repaint the condition',
    );
    assert.ok(
      !/nothing is wrong on this device/.test(bridge.status().lastError ?? ''),
      `stale outage text on a dead bridge: ${bridge.status().lastError ?? ''}`,
    );
  });
}

test('stop() during a slow upstream probe is not clobbered by the late answer', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
  const { script, stateFile } = controllableBridge(dir, { status: 500 });
  let asked = 0;
  const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, () => {
    asked += 1;
    // REF'd timer: the answer must actually land after stop(), or the race is never exercised.
    return new Promise<{ kind: 'down'; status: number }>((resolve) => {
      setTimeout(() => resolve({ kind: 'down', status: 503 }), 1_500);
    });
  });
  cleanup(t, bridge, dir);

  await bridge.start();
  await waitFor(() => asked >= 1, 'the first health tick to consult the upstream probe');
  await bridge.stop();
  await sleep(2_500); // the late probe answer lands ~1.5 s after the ask

  assert.equal(bridge.condition, 'stopped', 'a stopped supervisor stays stopped');
  assert.equal(bridge.isRunning, false);
  assert.ok(
    !/Scramble Cloud is not answering/.test(bridge.status().lastError ?? ''),
    `a stopped bridge must not be blamed for an outage: ${bridge.status().lastError ?? ''}`,
  );
});

test('the stale "nothing is wrong on this device" text dies with the process it described', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-upstream-'));
  const { script, stateFile } = controllableBridge(dir, { status: 500 });
  const bridge = makeSupervisor(script, await freeLoopbackPort(), stateFile, async () => ({
    kind: 'down',
    status: 503,
  }));
  cleanup(t, bridge, dir);

  await bridge.start();
  await waitFor(
    () => bridge.status().condition === 'upstream-down',
    'the outage to be confirmed and reported',
  );
  assert.match(
    bridge.status().lastError ?? '',
    /nothing is wrong on this device/,
    'setup: the outage text is there while the bridge it described is alive',
  );

  const pid = bridge.process?.pid;
  assert.ok(pid);
  process.kill(pid, 'SIGKILL');
  // The restart machinery may bring a fresh bridge back up; what matters is the window where the
  // condition has moved on from upstream-down — the stale outage claim must not survive it.
  await waitFor(
    () => bridge.condition !== 'upstream-down',
    'the crash to surface as some other condition',
  );
  assert.ok(
    !/nothing is wrong on this device/.test(bridge.status().lastError ?? ''),
    `stale outage text outlived the process it described: ${bridge.status().lastError ?? ''}`,
  );
});
