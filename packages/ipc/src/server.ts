import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import type { ControlEvent, ControlRequest, ControlResponse } from './index.js';
import {
  assertTailscaleRange,
  controlSocketPath,
  ensureSecureDir,
  type ControlSocketTarget,
  type TcpControlTarget,
  type UnixControlTarget,
} from './socketPath.js';

/**
 * Where a request came in. The handler needs it for the few operations that are deliberately
 * refused over the tailnet TCP listener (ADR-0007): writing a remote command line, for one.
 */
export interface ControlRequestMeta {
  transport: 'unix' | 'tcp';
}

/** `meta` omitted = treat as remote (`tcp`): a caller that does not say is not trusted more. */
export type ControlHandler = (req: ControlRequest, meta?: ControlRequestMeta) => Promise<ControlResponse>;

export interface ControlServerOptions {
  handler: ControlHandler;
  /** Primary listen target (default: platform Unix socket / named pipe, ADR-0004). */
  target?: ControlSocketTarget;
  /**
   * Extra listeners to bind alongside the primary — e.g. a Tailscale-bound TCP target (ADR-0007).
   * Each gets the same routing, auth, and hardening as the primary.
   */
  additionalTargets?: ControlSocketTarget[];
  /**
   * Optional bearer token. Over a UDS/pipe the OS already gates access, so it is optional there;
   * it is REQUIRED for any TCP target (ADR-0007 — tailnet membership alone is never sufficient).
   * Compared in constant time.
   */
  token?: string;
}

type TransportKind = 'unix' | 'tcp';

const API = '/v1';
const MAX_BODY = 1_000_000;
/** Per-transport cap (ADR-0007 hardening) — a burst of remote TCP subscribers can never crowd out
 *  the trusted local Unix-socket pool, since each transport has its own independent budget. */
const MAX_EVENT_CLIENTS_PER_TRANSPORT = 32;
const MAX_SSE_BUFFERED_BYTES = 1_000_000;
const HEARTBEAT_MS = 30_000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but is owned by someone else — still "alive" for our purposes.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Serves the typed control API. Primary transport is a Unix domain socket / named pipe
 * (ADR-0004); an optional additional TCP listener bound to a Tailscale tailnet IP lets other
 * tailnet devices reach the same API (ADR-0007).
 */
export class ControlServer {
  /** Primary target's socket/pipe path, if it's a Unix-kind target (undefined otherwise). */
  readonly path: string | undefined;
  private readonly opts: ControlServerOptions;
  private readonly targets: ControlSocketTarget[];
  private readonly servers: Server[] = [];
  /** Separate pool per transport (ADR-0007 hardening — see MAX_EVENT_CLIENTS_PER_TRANSPORT). */
  private readonly eventClients: Record<TransportKind, Map<ServerResponse, NodeJS.Timeout>> = {
    unix: new Map(),
    tcp: new Map(),
  };
  private readonly heldLocks = new Set<string>();

  constructor(opts: ControlServerOptions) {
    this.opts = opts;
    const primary = opts.target ?? controlSocketPath();
    this.targets = [primary, ...(opts.additionalTargets ?? [])];
    this.path = primary.kind === 'unix' ? primary.path : undefined;
    // Structural guarantee (ADR-0007 hardening): additionalTargets can only ADD reachability, they
    // can never be used to accidentally construct a TCP-only server that drops the ADR-0004
    // same-host baseline entirely.
    if (!this.targets.some((t) => t.kind === 'unix')) {
      throw new Error('ControlServer: at least one unix/named-pipe target is required (ADR-0004 baseline)');
    }
    if (this.targets.some((t) => t.kind === 'tcp') && !opts.token) {
      throw new Error('ControlServer: a bearer token is required for any TCP target (ADR-0007)');
    }
  }

  async listen(): Promise<void> {
    // Re-entrancy guard (ADR-0007 hardening): without this, a second listen() call on an
    // already-listening instance would attempt to re-acquire locks already held by THIS process,
    // fail, and its error-path cleanup would sweep every lock the instance has EVER held —
    // including the one protecting the still-running listener from the first call — deleting the
    // lockfile out from under a live listener and defeating the anti-hijack guard.
    if (this.servers.length > 0) {
      throw new Error('ControlServer.listen(): already listening — call close() before listening again');
    }
    const bound: Server[] = [];
    const locksThisAttempt: string[] = [];
    try {
      for (const target of this.targets) {
        bound.push(
          target.kind === 'unix' ? await this.bindUnix(target, locksThisAttempt) : await this.bindTcp(target),
        );
      }
    } catch (err) {
      for (const s of bound) {
        try {
          s.close();
        } catch {
          /* best-effort rollback */
        }
      }
      // Release only the locks THIS attempt acquired, not every lock the instance has ever held —
      // scoped rollback, not a blanket sweep (see re-entrancy comment above).
      for (const lockPath of locksThisAttempt) {
        try {
          unlinkSync(lockPath);
        } catch {
          /* already gone */
        }
        this.heldLocks.delete(lockPath);
      }
      throw err;
    }
    this.servers.push(...bound);
  }

  private lockPathFor(socketPath: string): string {
    return `${socketPath}.lock`;
  }

  /**
   * Exclusive PID lockfile (POSIX `O_EXCL`) guarding a Unix socket path. Without this, binding
   * would unconditionally unlink whatever sits at the path and rebind — silently stealing a
   * socket a live daemon is still serving on (TOCTOU). A stale lock from a crashed process
   * (owning PID no longer alive) is reclaimed automatically.
   */
  private acquireLock(socketPath: string): void {
    if (process.platform === 'win32') return; // named pipes don't share this hijack risk
    const lockPath = this.lockPathFor(socketPath);
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      this.heldLocks.add(lockPath);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const pid = Number(readFileSync(lockPath, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
      throw new Error(`Another scramblesync daemon is already listening (pid ${pid}, lock ${lockPath})`);
    }
    unlinkSync(lockPath); // stale lock from a crashed process — reclaim it
    this.acquireLock(socketPath);
  }

  private async bindUnix(target: UnixControlTarget, locksThisAttempt: string[]): Promise<Server> {
    // The runtime dir must exist (and be verified secure) BEFORE the lock file is opened — the
    // lock lives inside it. On a fresh machine the default dir (e.g. /tmp/scramblesync-<uid>)
    // does not exist yet, so acquiring the lock first fails with ENOENT on `<socket>.lock`.
    if (target.dir) {
      ensureSecureDir(target.dir);
    }
    this.acquireLock(target.path);
    locksThisAttempt.push(this.lockPathFor(target.path));
    // Remove a stale socket left by an unclean shutdown — but only after the lock above proves no
    // live process owns it, and only if the path is actually a socket (never blindly delete an
    // arbitrary file/symlink another user could have planted there).
    if (process.platform !== 'win32' && existsSync(target.path)) {
      const st = lstatSync(target.path);
      if (!st.isSocket()) {
        throw new Error(`Refusing to bind ${target.path}: existing entry is not a socket`);
      }
      try {
        unlinkSync(target.path);
      } catch {
        /* ignore — listen will surface a real conflict */
      }
    }
    const server = createServer((req, res) => {
      void this.route(req, res, 'unix');
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(target.path, () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    return server;
  }

  private async bindTcp(target: TcpControlTarget): Promise<Server> {
    // Defense-in-depth: re-validate here even though tailscaleControlTarget() already checked —
    // a target can be hand-constructed without going through that factory (ADR-0007).
    assertTailscaleRange(target.host);
    const server = createServer((req, res) => {
      void this.route(req, res, 'tcp');
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen({ port: target.port, host: target.host }, () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    return server;
  }

  /** Push an event to every connected subscriber on every transport, dropping any that can't keep up. */
  broadcast(event: ControlEvent): void {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const clients of Object.values(this.eventClients)) {
      for (const res of clients.keys()) {
        if (res.writableLength > MAX_SSE_BUFFERED_BYTES) {
          res.destroy(); // slow/stalled subscriber — cleanup runs via the 'close' listener
          continue;
        }
        res.write(frame);
      }
    }
  }

  async close(): Promise<void> {
    for (const clients of Object.values(this.eventClients)) {
      for (const [res, heartbeat] of clients) {
        clearInterval(heartbeat);
        res.end();
      }
      clients.clear();
    }
    await Promise.all(this.servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    this.servers.length = 0;
    for (const lockPath of this.heldLocks) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
    }
    this.heldLocks.clear();
  }

  /**
   * Unix-socket requests are authorized by the OS (file permissions on the socket path) — the
   * token is genuinely optional there, per `ControlServerOptions.token`'s own contract. TCP
   * requests always require it (the constructor already guarantees one exists whenever any TCP
   * target is configured); if that invariant were ever violated, fail closed, not open.
   */
  private authorized(req: IncomingMessage, transport: TransportKind): boolean {
    if (transport === 'unix') return true;
    const token = this.opts.token;
    if (!token) return false;
    const provided = Buffer.from(req.headers['authorization'] ?? '');
    const expected = Buffer.from(`Bearer ${token}`);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  private async route(req: IncomingMessage, res: ServerResponse, transport: TransportKind): Promise<void> {
    // Host must be present and match — Node sets `Host: localhost` by default even over a unix
    // socket (verified), and ControlClient explicitly sends `Host: localhost` on every transport
    // including the ADR-0007 TCP listener, so this check is identical and unweakened across both.
    // No legitimate caller of this API is a browser, so any Origin header at all is rejected.
    const host = req.headers['host'];
    if (typeof host !== 'string' || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) {
      res.writeHead(403).end('forbidden host');
      return;
    }
    if (req.headers['origin'] !== undefined) {
      res.writeHead(403).end('forbidden origin');
      return;
    }
    if (!this.authorized(req, transport)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    const url = req.url ?? '';
    if (req.method === 'GET' && url === `${API}/health`) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (req.method === 'GET' && url === `${API}/events`) {
      this.handleEvents(req, res, transport);
      return;
    }
    if (req.method === 'POST' && url === `${API}/control`) {
      await this.handleControl(req, res, transport);
      return;
    }
    res.writeHead(404).end('not found');
  }

  private handleEvents(req: IncomingMessage, res: ServerResponse, transport: TransportKind): void {
    const clients = this.eventClients[transport];
    if (clients.size >= MAX_EVENT_CLIENTS_PER_TRANSPORT) {
      res.writeHead(503).end('too many subscribers');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    // Heartbeat reaps half-open connections (client vanished without a clean FIN) and doubles as
    // the backpressure check: a subscriber that can't absorb even a ping gets dropped.
    const heartbeat = setInterval(() => {
      if (!res.write(': ping\n\n')) {
        res.destroy();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();
    clients.set(res, heartbeat);
    const cleanup = (): void => {
      clearInterval(heartbeat);
      clients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  private async handleControl(req: IncomingMessage, res: ServerResponse, transport: TransportKind): Promise<void> {
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > MAX_BODY) {
          res.writeHead(413).end('payload too large');
          req.destroy();
          return;
        }
        chunks.push(chunk);
      }
      // Concatenate raw bytes and decode ONCE — decoding each chunk independently (e.g. `body +=
      // chunk`) can corrupt a multi-byte UTF-8 sequence that straddles a chunk boundary.
      const body = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(body) as ControlRequest;
      const response = await this.opts.handler(parsed, { transport });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'bad request';
      const response: ControlResponse = { ok: false, error: { code: 'bad_request', message } };
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify(response));
    }
  }
}
