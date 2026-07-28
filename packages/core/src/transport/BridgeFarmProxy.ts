/**
 * A tiny local reverse proxy presenting **one** WebDAV endpoint to rclone while fanning
 * READ-ONLY requests out to a {@link FarmSupervisor}'s N backend bridges — the piece that makes
 * multi-bridge parallelism invisible to the rest of the product.
 *
 * ## Why this exists (and why it makes the farm safe)
 *
 * Everything downstream of the bridge — `args.ts`, `SyncEngine`, `ConflictStore`, every ADR-0005
 * bisync-safety guarantee — talks to "the bridge" purely as a URL. This proxy sits at exactly that
 * seam: rclone's base remote points at the proxy's port instead of a single bridge's port, and from
 * rclone's point of view **nothing else changed**. No sync-safety code needs to know a farm exists.
 *
 * ## The one rule that makes "download-only" actually true (security review, 2026-07-23)
 *
 * `rclone bisync` is two-way and shares this SAME base WebDAV remote for both directions — there is
 * no separate "download-only" remote to route differently upstream of this proxy, and the farm's
 * backend bridges run on a COPIED session (never a fresh login — see `FarmSupervisor`'s doc). Letting
 * a write (`PUT`/`DELETE`/`MKCOL`/`MOVE`/`COPY`/`PROPPATCH`/`LOCK`/`UNLOCK`) reach a farm backend would
 * recreate the exact "concurrent writers sharing one session lineage" failure ADR-0011 already
 * documents in production (22 of 24 files lost). So {@link READ_SAFE_METHODS} is the enforcement
 * point, not a comment: every write, unconditionally, goes straight to `primaryUrl` — the SAME single
 * bridge every rclone remote pointed at before the farm existed — and never touches `backends()` at
 * all. Only `GET`/`HEAD`/`PROPFIND`/`OPTIONS` are eligible for farm routing.
 *
 * ## Routing (read-only requests only)
 *
 * Each eligible request is routed to one HEALTHY farm backend, chosen by hashing the request path
 * into the current healthy set — so repeated requests for the same file (a range-fetched large
 * download, a PROPFIND-then-GET pair) land on the same backend session, which is the "per-file
 * affinity" the farm design calls for. This is deliberately simple: it does not try to keep a path
 * pinned to a specific backend *across* a health-set change (a backend flapping mid-transfer just
 * means the next request for that path might land elsewhere) — these are idempotent reads of
 * immutable-per-request-window cloud data, so a mid-transfer reroute is, at worst, a retry, never a
 * correctness problem.
 *
 * ## What this does NOT do
 *
 * No WebDAV semantics are understood or altered beyond the read/write split above — method, headers
 * (including `Authorization` — every backend bridge shares the same basic-auth password, see
 * `FarmSupervisor`) and body are forwarded byte-for-byte in both directions. It does not retry a
 * failed backend itself; rclone's own retry logic already exists for exactly that, and duplicating it
 * here would just make two retry policies fight each other.
 */

import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { assertLoopbackBindHost, bridgeUrl, DEFAULT_BRIDGE_HOST } from './BridgeSupervisor.js';
import { freeLoopbackPort } from './FarmSupervisor.js';
import type { FarmBackend } from './FarmSupervisor.js';

/** The only methods ever eligible for farm routing — see the module doc's enforcement-point note.
 * Everything else goes straight to `primaryUrl`, unconditionally. */
export const READ_SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'PROPFIND', 'OPTIONS']);

export interface BridgeFarmProxyOptions {
  /** Live, current routing table — called on every request, never cached. Typically
   * `farmSupervisor.backends.bind(farmSupervisor)`. */
  backends: () => readonly FarmBackend[];
  /** Every write, and every request when no farm backend is healthy for a read, goes here — the
   * SAME single bridge every rclone remote pointed at before the farm existed. Live accessor so a
   * bridge restart's new URL is picked up without reconstructing the proxy. */
  primaryUrl: () => string;
  host?: string;
  /** Default: an OS-picked free loopback port. */
  port?: number;
  /** Per-proxied-request timeout, covering both legs. Default 120_000 (rclone's own default). */
  requestTimeoutMs?: number;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
}

const nullLogger = { info: (): void => {}, warn: (): void => {} };

/** A small, fast, deterministic string hash (FNV-1a, 32-bit) — no cryptographic property needed,
 * just a stable spread across the healthy backend set. */
function hashPath(path: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Pure — exported for testing. `undefined` when nothing healthy is available (caller falls back to
 * `primaryUrl`). */
export function pickBackend(backends: readonly FarmBackend[], path: string): FarmBackend | undefined {
  const healthy = backends.filter((b) => b.healthy);
  if (healthy.length === 0) return undefined;
  return healthy[hashPath(path) % healthy.length];
}

export class BridgeFarmProxy {
  readonly #backends: () => readonly FarmBackend[];
  readonly #primaryUrl: () => string;
  readonly #host: string;
  readonly #requestedPort: number | undefined;
  readonly #requestTimeoutMs: number;
  readonly #logger: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };

  #server: Server | undefined;
  #port: number | undefined;
  /** Set by an error on the listener AFTER a successful start() — see the `url` getter. Distinct from
   * the startup-time `once('error', reject)` path below. */
  #listenerError: Error | undefined;

  constructor(options: BridgeFarmProxyOptions) {
    const host = options.host ?? DEFAULT_BRIDGE_HOST;
    assertLoopbackBindHost(host);
    this.#backends = options.backends;
    this.#primaryUrl = options.primaryUrl;
    this.#host = host;
    this.#requestedPort = options.port;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.#logger = options.logger ?? nullLogger;
  }

  /**
   * Throws if not running OR if the listener died after a successful start — the second case is
   * deliberate: `Daemon#baseUrl()` already catches a throw here and falls back to the primary bridge,
   * so making a dead listener observable this way (rather than silently returning a URL nothing is
   * listening on) is what keeps a post-boot proxy crash from taking down every sync on the device
   * (security review, 2026-07-23 — there was previously no way to detect this at all).
   */
  get url(): string {
    if (this.#listenerError !== undefined) {
      throw new Error(`BridgeFarmProxy listener failed: ${this.#listenerError.message}`);
    }
    if (this.#port === undefined) throw new Error('BridgeFarmProxy is not running');
    return bridgeUrl(this.#host, this.#port);
  }

  get isRunning(): boolean {
    return this.#server !== undefined && this.#listenerError === undefined;
  }

  async start(): Promise<void> {
    if (this.#server !== undefined) return;
    this.#listenerError = undefined;
    const port = this.#requestedPort ?? (await freeLoopbackPort());
    const server = createServer((req, res) => this.#handle(req, res));
    server.on('clientError', (err, socket) => {
      // A malformed request from rclone itself — respond politely instead of a hung connection.
      if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      this.#logger.warn('farm proxy client error', { error: err.message });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, this.#host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    // Ongoing — catches the listener dying after a successful start (e.g. an EMFILE storm), which
    // the startup-time listener above cannot see since it was removed once listen() succeeded.
    server.on('error', (err) => {
      this.#listenerError = err;
      this.#logger.warn('farm proxy listener failed after starting', { error: err.message });
    });
    this.#server = server;
    this.#port = port;
    this.#logger.info('download farm proxy started', { url: this.url });
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (server === undefined) return;
    this.#server = undefined;
    this.#port = undefined;
    this.#listenerError = undefined;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Idle keep-alive sockets can hold `close()` open indefinitely; a farm proxy has no
      // long-lived client relationships worth preserving through a stop.
      server.closeAllConnections?.();
    });
  }

  #handle(req: IncomingMessage, res: ServerResponse): void {
    const path = req.url ?? '/';
    const method = req.method ?? 'GET';
    const readOnly = READ_SAFE_METHODS.has(method.toUpperCase());
    // Enforcement point for "download-only" — see the module doc. A write NEVER calls pickBackend,
    // regardless of what backends() currently reports; a read that finds nothing healthy falls back
    // to the primary rather than 503ing outright, since the primary is always a valid answer.
    const backendUrl = (readOnly ? pickBackend(this.#backends(), path)?.url : undefined) ?? this.#primaryUrl();

    let target: URL;
    try {
      target = new URL(path, backendUrl);
    } catch {
      res.writeHead(502, { 'content-type': 'text/plain' }).end('bad backend URL');
      return;
    }

    const proxyReq = httpRequest(target, { method, headers: req.headers, timeout: this.#requestTimeoutMs });

    // A client (rclone, or the daemon killing rclone on cancel) that disconnects BEFORE the backend
    // has responded leaves nothing to destroy `proxyReq`: `pipeline(req, proxyReq)` below settles
    // almost immediately for a bodyless GET/PROPFIND, and the 'response' handler hasn't fired yet, so
    // without this the outbound request runs to completion (or the 120s timeout) against an
    // already-gone client — live-reproduced during the second review round, 2026-07-23. Guarded on
    // `writableEnded`: a close AFTER a normal completed response is expected and must not re-destroy
    // an already-finished proxyReq.
    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy(new Error('client disconnected before the response completed'));
    });

    proxyReq.on('timeout', () => proxyReq.destroy(new Error('upstream request timed out')));
    proxyReq.on('error', (err) => {
      this.#logger.warn('farm proxy upstream request failed', { target: target.origin, error: err.message });
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' }).end('upstream bridge request failed');
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    proxyReq.on('response', (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      // pipeline() forwards errors on EITHER stream to the callback and destroys both ends — the
      // manual `.pipe()` + scattered `.on('error', ...)` this replaced left `proxyRes`/`res` errors
      // (a backend reset mid-response, `stop()`'s closeAllConnections() during shutdown) with no
      // handler at all, which is an unhandled 'error' event (security review, 2026-07-23).
      pipeline(proxyRes, res).catch((err: unknown) => {
        this.#logger.warn('farm proxy response stream failed', {
          target: target.origin,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    pipeline(req, proxyReq).catch((err: unknown) => {
      // A request-body failure already surfaces via proxyReq's own 'error' handler above in the
      // common case; this catches the pipeline wrapper's own rejection so it's never unhandled.
      this.#logger.warn('farm proxy request stream failed', {
        target: target.origin,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}
