/**
 * The point of these tests is not that the arithmetic is right — it is that a rate can NEVER be
 * produced from a transfer that was not verified. Every "refuses to…" case below corresponds to a
 * real way a throughput number gets fabricated in practice.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clampProbeBytes,
  DEFAULT_PROBE_BYTES,
  MAX_PROBE_BYTES,
  measureBridge,
  MIN_SAMPLE_MS,
  probeBody,
  PROBE_REMOTE_DIR,
  sampleFrom,
} from './speedtest.js';

const TARGET = { url: 'http://127.0.0.1:1900/', user: 'admin', password: 'hunter2' };

describe('sampleFrom — the only place a rate can be born', () => {
  it('computes a rate for a fully verified transfer', () => {
    const s = sampleFrom('bridge-down', {
      ok: true,
      expectedBytes: 1_000_000,
      observedBytes: 1_000_000,
      durationMs: 1_000,
    });
    assert.equal(s.ok, true);
    assert.equal(s.bytesPerSecond, 1_000_000);
    assert.equal(s.tooShort, undefined);
  });

  it('refuses a rate when the transfer failed — absent, never zero', () => {
    const s = sampleFrom('bridge-up', {
      ok: false,
      expectedBytes: 1_000,
      observedBytes: 0,
      durationMs: 50,
      detail: 'bridge returned 401 Unauthorized',
    });
    assert.equal(s.ok, false);
    assert.equal(s.bytesPerSecond, undefined, 'a failed leg must carry NO rate at all');
    assert.match(s.error ?? '', /401/);
  });

  it('refuses a rate when the two byte counters disagree (the truncated-transfer trap)', () => {
    // This is the case that otherwise yields a plausible, wrong, and fast-looking number.
    const s = sampleFrom('bridge-down', {
      ok: true,
      expectedBytes: 8_000_000,
      observedBytes: 4_096,
      durationMs: 20,
    });
    assert.equal(s.ok, false);
    assert.equal(s.bytesPerSecond, undefined);
    assert.match(s.error ?? '', /expected 8000000/);
    assert.equal(s.bytes, 4_096, 'the partial count is still reported, for diagnosis');
  });

  it('refuses a rate for a zero-byte "success"', () => {
    const s = sampleFrom('link-down', { ok: true, expectedBytes: 0, observedBytes: 0, durationMs: 10 });
    assert.equal(s.ok, false);
    assert.equal(s.bytesPerSecond, undefined);
  });

  it('refuses a rate when the duration is unmeasurable', () => {
    const s = sampleFrom('link-up', {
      ok: true,
      expectedBytes: 1_000,
      observedBytes: 1_000,
      durationMs: 0,
    });
    assert.equal(s.ok, false);
    assert.equal(s.bytesPerSecond, undefined);
    assert.match(s.error ?? '', /too fast to time/);
  });

  it('flags a real but too-short sample instead of silently trusting it', () => {
    const s = sampleFrom('bridge-up', {
      ok: true,
      expectedBytes: 1_000,
      observedBytes: 1_000,
      durationMs: MIN_SAMPLE_MS - 1,
    });
    assert.equal(s.ok, true);
    assert.equal(s.tooShort, true, 'the UI must be able to caveat this number');
    assert.ok((s.bytesPerSecond ?? 0) > 0, 'the rate is real, just not representative');
  });
});

describe('probe sizing and body', () => {
  it('clamps to the quota-protecting ceiling and defaults sanely', () => {
    assert.equal(clampProbeBytes(undefined), DEFAULT_PROBE_BYTES);
    assert.equal(clampProbeBytes(0), DEFAULT_PROBE_BYTES);
    assert.equal(clampProbeBytes(-5), DEFAULT_PROBE_BYTES);
    assert.equal(clampProbeBytes(Number.NaN), DEFAULT_PROBE_BYTES);
    assert.equal(clampProbeBytes(1024), 1024);
    assert.equal(clampProbeBytes(MAX_PROBE_BYTES * 10), MAX_PROBE_BYTES);
  });

  it('produces a body that is not trivially compressible', () => {
    const body = probeBody(4096);
    assert.equal(body.byteLength, 4096);
    // A zero-filled buffer would sail through any transparent compression and inflate the result.
    assert.ok(body.some((b) => b !== 0), 'must not be zero-filled');
    assert.ok(new Set(body).size > 64, 'should span a wide range of byte values');
  });

  it('is deterministic, so a suspicious leg can be re-run identically', () => {
    assert.deepEqual(probeBody(256), probeBody(256));
  });
});

describe('measureBridge', () => {
  /** A fake bridge that actually stores what it is given, so truncation is detectable. */
  function fakeBridge(
    overrides: { putStatus?: number; truncateTo?: number; getStatus?: number; mkcolStatus?: number } = {},
  ) {
    const calls: { method: string; url: string }[] = [];
    let stored: Uint8Array | undefined;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url: String(url) });
      if (method === 'MKCOL') return new Response(null, { status: overrides.mkcolStatus ?? 201 });
      if (method === 'PUT') {
        const status = overrides.putStatus ?? 201;
        if (status < 400) {
          const body = init?.body as Uint8Array;
          stored = overrides.truncateTo !== undefined ? body.slice(0, overrides.truncateTo) : body;
        }
        return new Response(null, { status });
      }
      if (method === 'GET') {
        const status = overrides.getStatus ?? 200;
        if (status >= 400) return new Response(null, { status });
        return new Response(stored ?? new Uint8Array(), { status });
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    return { fetchImpl, calls, stored: () => stored };
  }

  const deps = (fetchImpl: typeof fetch) => {
    let t = 0;
    return { fetchImpl, now: () => (t += 500), probeName: () => 'probe-test.bin' };
  };

  it('measures both directions and cleans up the probe it created', async () => {
    const bridge = fakeBridge();
    const samples = await measureBridge(TARGET, { probeBytes: 4096 }, deps(bridge.fetchImpl));

    assert.deepEqual(samples.map((s) => s.leg), ['bridge-up', 'bridge-down']);
    assert.equal(samples.every((s) => s.ok), true, JSON.stringify(samples));
    assert.ok(samples.every((s) => (s.bytesPerSecond ?? 0) > 0));

    assert.deepEqual(bridge.calls.map((c) => c.method), ['MKCOL', 'PUT', 'GET', 'DELETE']);
    assert.ok(
      bridge.calls.filter((c) => c.method !== 'MKCOL').every((c) => c.url.includes(`${PROBE_REMOTE_DIR}/probe-test.bin`)),
      'every request must target the disposable sandbox path',
    );
  });

  it('creates the sandbox collection first — a PUT into a missing dir 404s (verified live)', async () => {
    // Regression: the first real run against the bridge failed with 404 Not Found, because
    // `sandbox-speedtest/` did not exist and WebDAV PUT does not create parent collections.
    const created: string[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'MKCOL') {
        created.push(String(url));
        return new Response(null, { status: 201 });
      }
      if (method === 'PUT') {
        // Fail the PUT unless the collection was made first — exactly what the real bridge does.
        if (created.length === 0) return new Response(null, { status: 404 });
        return new Response(null, { status: 201 });
      }
      if (method === 'GET') return new Response(new Uint8Array(1024), { status: 200 });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const samples = await measureBridge(TARGET, { probeBytes: 1024 }, deps(fetchImpl));
    assert.equal(created.length, 1, 'the collection must be created exactly once');
    assert.ok(created[0]?.endsWith(PROBE_REMOTE_DIR), `MKCOL targeted ${String(created[0])}`);
    assert.equal(samples.find((s) => s.leg === 'bridge-up')?.ok, true, 'the PUT must now succeed');
  });

  it('treats MKCOL 405 (collection already exists) as success, not an error', async () => {
    const bridge = fakeBridge({ mkcolStatus: 405 });
    const samples = await measureBridge(TARGET, { probeBytes: 4096 }, deps(bridge.fetchImpl));
    assert.equal(samples.every((s) => s.ok), true, JSON.stringify(samples));
  });

  it('fails BOTH legs on a silently truncated upload — never a fast upload next to a failed download', async () => {
    // The single most misleading number this module could emit. The PUT returns 201 and looks
    // fast; only counting the bytes back proves it lied. ADR-0011 documents this exact bridge
    // mishandling writes while returning zero 4xx/5xx, so this is not hypothetical.
    const bridge = fakeBridge({ truncateTo: 100 });
    const samples = await measureBridge(TARGET, { probeBytes: 4096 }, deps(bridge.fetchImpl));

    const down = samples.find((s) => s.leg === 'bridge-down');
    assert.equal(down?.ok, false);
    assert.equal(down?.bytesPerSecond, undefined, 'a truncated read-back must yield no rate');
    assert.match(down?.error ?? '', /expected 4096/);

    const up = samples.find((s) => s.leg === 'bridge-up');
    assert.equal(up?.ok, false, 'an upload proven truncated must not be reported as successful');
    assert.equal(up?.bytesPerSecond, undefined, 'and it must carry NO rate at all');
  });

  it('refuses an upload rate when the read-back could not verify it', async () => {
    // The upload may well have succeeded — but we cannot show a number we could not check.
    const bridge = fakeBridge({ getStatus: 500 });
    const samples = await measureBridge(TARGET, { probeBytes: 4096 }, deps(bridge.fetchImpl));

    const up = samples.find((s) => s.leg === 'bridge-up');
    assert.equal(up?.ok, false);
    assert.equal(up?.bytesPerSecond, undefined);
    assert.match(up?.error ?? '', /could not be verified/);
  });

  it('reports a rejected upload as failed, and does not attempt a read-back or delete', async () => {
    const bridge = fakeBridge({ putStatus: 401 });
    const samples = await measureBridge(TARGET, { probeBytes: 4096 }, deps(bridge.fetchImpl));

    assert.equal(samples.length, 1);
    assert.equal(samples[0]?.ok, false);
    assert.match(samples[0]?.error ?? '', /401/);
    assert.deepEqual(
      bridge.calls.map((c) => c.method),
      ['MKCOL', 'PUT'],
      'nothing to read back or clean up after a failed upload',
    );
  });

  it('survives a transport-level throw without losing the other leg', async () => {
    const failing = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const samples = await measureBridge(TARGET, { probeBytes: 1024 }, deps(failing));
    assert.equal(samples.length, 1);
    assert.equal(samples[0]?.ok, false);
    assert.match(samples[0]?.error ?? '', /ECONNREFUSED/);
  });

  it('never puts the bridge password in a sample', async () => {
    const bridge = fakeBridge({ getStatus: 500 });
    const samples = await measureBridge(TARGET, { probeBytes: 1024 }, deps(bridge.fetchImpl));
    assert.ok(!JSON.stringify(samples).includes(TARGET.password));
  });
});
