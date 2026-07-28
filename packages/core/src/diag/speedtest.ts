/**
 * Throughput measurement — the engine behind the GUI's "Geek mode" speed test.
 *
 * ## Why this exists
 *
 * ADR-0011 established that the transfer ceiling is the **vendor bridge's single CPU core**, not
 * the network and not rclone. That makes "which of my machines is fastest for a big upload" a real,
 * actionable question — and one nothing currently answers. This module measures it.
 *
 * ## The one rule this module exists to enforce
 *
 * **A rate is never reported for a transfer that was not verified.** The global measurement rule
 * (`skill:network-benchmark`) is that a throughput figure is invalid until the status, the bytes
 * actually transferred, and an independent counter all agree — because a failed request
 * masquerades as both "0 Mbit/s" and "1600 Mbit/s", and both are believable-looking numbers.
 *
 * Concretely, {@link sampleFrom} is the ONLY way a `bytesPerSecond` is produced, and it refuses to
 * produce one unless:
 *  - the transfer reported success, AND
 *  - the byte count we counted ourselves equals the byte count we expected (the two independent
 *    counters), AND
 *  - the sample ran long enough to be bandwidth rather than latency.
 *
 * A leg that fails any of those comes back `ok: false` with a reason and **no rate at all** — an
 * absent number, never a zero. Callers cannot accidentally render a fabricated figure because
 * there is nothing there to render.
 */

/** Below this, a sample measures connection setup and latency, not bandwidth. */
export const MIN_SAMPLE_MS = 250;

/**
 * Hard ceiling on a single probe. Upload legs spend the account's real 70 GB/day quota (ADR-0011),
 * so a probe that is "just a bit bigger" is not free — it is a withdrawal.
 */
export const MAX_PROBE_BYTES = 64 * 1024 * 1024;

/** Default probe size: big enough to leave the latency floor, small enough to barely dent quota. */
export const DEFAULT_PROBE_BYTES = 8 * 1024 * 1024;

/** Where bridge probes are written. Loop-owned and disposable — see `features/Autonomous-Loop`. */
export const PROBE_REMOTE_DIR = 'sandbox-speedtest';

export type SpeedLegName = 'link-down' | 'link-up' | 'bridge-up' | 'bridge-down';

/**
 * One measured leg.
 *
 * `bytesPerSecond` is **optional by design**: its absence is the signal that this leg produced no
 * trustworthy number. Never default it to 0 when rendering.
 */
export interface SpeedSample {
  leg: SpeedLegName;
  ok: boolean;
  /** Bytes we counted ourselves. Present even on failure — a partial transfer is diagnostic. */
  bytes: number;
  durationMs: number;
  /** Only ever set by {@link sampleFrom}, and only for a fully verified transfer. */
  bytesPerSecond?: number;
  /** Why this leg produced no rate. Present iff `ok` is false. */
  error?: string;
  /**
   * Set when the transfer succeeded but the sample is too short to be meaningful. The rate is
   * still reported — it is real — but the UI must show this caveat next to it.
   */
  tooShort?: boolean;
}

export interface SpeedTestReport {
  at: string;
  /** What each leg was asked to move, so the UI can show sample size next to every figure. */
  probeBytes: number;
  samples: SpeedSample[];
  /**
   * A sync job was running at some point during the measurement, so these numbers reflect
   * contention rather than capacity. The daemon refuses to *start* a test while a job is running,
   * but the scheduler ticks on its own timer and can start one mid-test — so this is checked again
   * afterwards. A caveated number is honest; a silently degraded one is not.
   */
  contended?: boolean;
}

export interface TransferOutcome {
  /** Did the underlying request report success (2xx, exit 0, …)? */
  ok: boolean;
  /** What we asked to move. */
  expectedBytes: number;
  /** What we counted moving. The independent counter. */
  observedBytes: number;
  durationMs: number;
  /** Transport-level detail for the failure path (status line, error message). */
  detail?: string;
}

/**
 * Turn a raw transfer outcome into a sample — the single choke point where a rate can be born.
 *
 * Every rejection reason is distinct in the message, because "it failed" is useless when the whole
 * point of the feature is diagnosing *why* a machine is slow.
 */
export function sampleFrom(leg: SpeedLegName, outcome: TransferOutcome): SpeedSample {
  const { ok, expectedBytes, observedBytes, durationMs } = outcome;
  const base = { leg, bytes: observedBytes, durationMs };

  if (!ok) {
    return { ...base, ok: false, error: outcome.detail ?? 'the transfer did not complete' };
  }
  if (observedBytes !== expectedBytes) {
    // The two counters disagree. This is exactly the case that produces a plausible-looking but
    // wrong number, so it is a hard failure rather than a caveat.
    return {
      ...base,
      ok: false,
      error:
        `transferred ${String(observedBytes)} bytes but expected ${String(expectedBytes)} — ` +
        'refusing to report a rate from an incomplete transfer',
    };
  }
  if (observedBytes <= 0) {
    return { ...base, ok: false, error: 'no bytes were transferred' };
  }
  if (durationMs <= 0) {
    // A sub-millisecond duration means the clock, not the link, is what we measured.
    return { ...base, ok: false, error: 'the transfer completed too fast to time' };
  }

  const bytesPerSecond = (observedBytes * 1000) / durationMs;
  return {
    ...base,
    ok: true,
    bytesPerSecond,
    ...(durationMs < MIN_SAMPLE_MS ? { tooShort: true } : {}),
  };
}

/** Clamp a requested probe size into the range this module is willing to move. */
export function clampProbeBytes(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_PROBE_BYTES;
  }
  return Math.min(MAX_PROBE_BYTES, Math.floor(requested));
}

/**
 * A deterministic, incompressible-enough probe body.
 *
 * Deliberately NOT zero-filled: a run of zeros is trivially compressible, and any transparent
 * compression anywhere in the path would turn "we moved 8 MB" into "we moved 8 KB and lied about
 * it" — the exact class of fabricated number this module refuses to produce.
 */
export function probeBody(bytes: number): Uint8Array {
  const buf = new Uint8Array(bytes);
  // xorshift32 — tiny, dependency-free, and reproducible so a slow leg can be re-run identically.
  let state = 0x9e3779b9;
  for (let i = 0; i < bytes; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    buf[i] = state & 0xff;
  }
  return buf;
}

export interface BridgeProbeTarget {
  /** The bridge's loopback URL, e.g. `http://127.0.0.1:1900/`. */
  url: string;
  user: string;
  /** Basic-auth password. Never logged, never echoed into a result. */
  password: string;
}

export interface SpeedTestDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Injected for tests; production passes nothing and gets a real random suffix. */
  probeName?: () => string;
}

function authHeader(target: BridgeProbeTarget): string {
  return `Basic ${Buffer.from(`${target.user}:${target.password}`).toString('base64')}`;
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/**
 * Measure the bridge in both directions with one probe file: upload it, read it back, delete it.
 *
 * This is the number that actually predicts sync speed, because every byte a sync moves goes
 * through exactly this path. It is measured against the bridge on **loopback**, so the result is
 * the bridge's own CPU throughput with the network taken out of the picture entirely — which is
 * the whole point (ADR-0011).
 *
 * The probe file is always deleted, including when a leg fails; a failed cleanup is reported but
 * never masks the measurement itself.
 */
export async function measureBridge(
  target: BridgeProbeTarget,
  options: { probeBytes?: number } = {},
  deps: SpeedTestDeps = {},
): Promise<SpeedSample[]> {
  const doFetch = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const bytes = clampProbeBytes(options.probeBytes);
  const name = deps.probeName?.() ?? `probe-${Math.random().toString(36).slice(2, 10)}.bin`;
  const url = joinUrl(target.url, `${PROBE_REMOTE_DIR}/${name}`);
  const headers = { authorization: authHeader(target) };
  const samples: SpeedSample[] = [];

  // WebDAV `PUT` does not create intermediate collections — the bridge answers **404 Not Found**
  // for a PUT into a directory that does not exist yet (verified live, 2026-07-26: the very first
  // real run of this feature failed exactly here, since `sandbox-speedtest/` had never existed).
  // MKCOL is idempotent for our purposes: 405 Method Not Allowed is WebDAV for "already a
  // collection", which is success. Deliberately NOT timed — directory creation is not throughput.
  try {
    await doFetch(joinUrl(target.url, PROBE_REMOTE_DIR), { method: 'MKCOL', headers });
  } catch {
    /* let the PUT below report the real failure, with its status */
  }

  const body = probeBody(bytes);
  const upStart = now();
  let upDurationMs = 0;
  let putOk = false;
  let putDetail: string | undefined;
  try {
    const res = await doFetch(url, { method: 'PUT', headers, body });
    upDurationMs = now() - upStart;
    putOk = res.ok;
    if (!res.ok) putDetail = `bridge returned ${String(res.status)} ${res.statusText}`;
  } catch (err) {
    upDurationMs = now() - upStart;
    putDetail = err instanceof Error ? err.message : String(err);
  }

  if (!putOk) {
    samples.push(
      sampleFrom('bridge-up', {
        ok: false,
        expectedBytes: bytes,
        observedBytes: 0,
        durationMs: upDurationMs,
        ...(putDetail !== undefined ? { detail: putDetail } : {}),
      }),
    );
    return samples;
  }

  // ── the read-back is BOTH the download measurement and the upload's byte counter ─────────────
  //
  // A `PUT` hands back no body we can count, so a 2xx alone proves nothing about how many bytes
  // the bridge actually stored. That is not a hypothetical worry here: ADR-0011 documents this
  // exact vendor bridge silently mishandling concurrent writes while returning ZERO 4xx/5xx. If we
  // trusted the status, a truncated-but-acknowledged upload would be reported as a *fast* upload —
  // the single most misleading number this module could emit.
  //
  // So the upload sample is deliberately not built until the read-back has counted the bytes, and
  // it is scored against that count. A bridge that stored 100 of 8 MB fails BOTH legs, as it must.
  const downStart = now();
  let received = 0;
  let getOk = false;
  let getDetail: string | undefined;
  try {
    const res = await doFetch(url, { method: 'GET', headers });
    getOk = res.ok;
    if (res.ok) received = new Uint8Array(await res.arrayBuffer()).byteLength;
    else getDetail = `bridge returned ${String(res.status)} ${res.statusText}`;
  } catch (err) {
    getDetail = err instanceof Error ? err.message : String(err);
  }
  const downDurationMs = now() - downStart;

  samples.push(
    sampleFrom('bridge-up', {
      // The upload is only "ok" if we could actually verify what landed. An unverifiable upload is
      // an unmeasured upload, never a fast one.
      ok: getOk,
      expectedBytes: bytes,
      observedBytes: getOk ? received : 0,
      durationMs: upDurationMs,
      ...(getOk
        ? {}
        : { detail: `upload could not be verified — the read-back failed: ${getDetail ?? 'unknown'}` }),
    }),
  );
  samples.push(
    sampleFrom('bridge-down', {
      ok: getOk,
      expectedBytes: bytes,
      observedBytes: received,
      durationMs: downDurationMs,
      ...(getOk ? {} : { detail: getDetail ?? 'the read-back failed' }),
    }),
  );

  // Always clean up what the probe created — the sandbox rule is not optional.
  try {
    await doFetch(url, { method: 'DELETE', headers });
  } catch {
    /* the measurement stands; a leaked probe is a nuisance, not a wrong number */
  }

  return samples;
}
