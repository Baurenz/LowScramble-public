import {
  assertTailscaleRange,
  ControlClient,
  controlSocketPath,
  DEFAULT_TAILSCALE_PORT,
  type ControlEvent,
  type ControlRequest,
  type ControlResponse,
  type ControlSocketTarget,
  type DaemonStatus,
} from '@lowscramble/ipc';
import type { ConnectionInput, ConnectionStatus, DaemonConnectionState } from './bridge-api.js';
import type { ConnectionStore } from './connection.js';

/**
 * The main process's connection to the daemon.
 *
 * **All daemon traffic lives here.** The renderer never holds a `ControlClient`, never sees the
 * bearer token, and cannot open a socket of its own (its CSP is `connect-src 'none'` in
 * production) — it can only ask the preload bridge for one of the enumerated operations.
 */

const HEALTH_INTERVAL_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** Upper bound on the initial health probe of a new target — see doConnect(). */
const CONNECT_HEALTH_TIMEOUT_MS = 8_000;
/** Upper bound on one overview-screen status fetch — see fetchStatusFor(). */
const OVERVIEW_STATUS_TIMEOUT_MS = 8_000;

type EventListener = (event: ControlEvent) => void;
type StateListener = (status: ConnectionStatus) => void;

/** See {@link DaemonBridge.requestLocal} — the three ways a one-shot request to the local daemon can end. */
export type LocalReply<T> =
  | { kind: 'answered'; response: ControlResponse<T> }
  | { kind: 'absent' }
  | { kind: 'silent' };

/**
 * Transport errors that mean "no process is listening there" — as opposed to a listener that is
 * slow, or that answered something that is not a control response. Windows reports a missing named
 * pipe as ENOENT, a POSIX socket file with no listener as ECONNREFUSED.
 *
 * ECONNRESET and EPIPE are deliberately NOT here: they come from a connection that WAS established,
 * so a peer existed a moment ago — a daemon closing its control server mid-teardown resets exactly
 * like that. Reading it as "gone" would let the updater force-kill a daemon that is still stopping
 * its engines and flushing settings.
 */
const NOBODY_THERE = new Set(['ENOENT', 'ECONNREFUSED']);

function isNobodyThere(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && NOBODY_THERE.has(code);
}

export class DaemonBridge {
  private client: ControlClient | undefined;
  private unsubscribe: (() => void) | undefined;
  private healthTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectAttempt = 0;
  private state: DaemonConnectionState = 'disconnected';
  private lastError: string | undefined;
  private disposed = false;
  /** In-flight `connect()`, so overlapping calls join it instead of racing a second attempt. */
  private connecting: Promise<ConnectionStatus> | undefined;
  /** Bumped on every attempt; a stale attempt drops its side effects after the `health()` await. */
  private connectGeneration = 0;

  private readonly eventListeners = new Set<EventListener>();
  private readonly stateListeners = new Set<StateListener>();

  constructor(private readonly connections: ConnectionStore) {}

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onStateChange(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  async status(): Promise<ConnectionStatus> {
    return {
      state: this.state,
      info: await this.connections.info(),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * (Re)build the client from persisted settings and start health-polling + the event stream.
   *
   * Serialised behind an in-flight promise: `client.health()` has no socket timeout, so a connect to
   * an asleep host can block for the kernel TCP-connect timeout (~130s). Without this guard a second
   * `connect()` in that window (e.g. a "Test connection" click) would start a *parallel* attempt and
   * leave two health-poll intervals and two event-stream subscriptions running — every daemon event
   * delivered to the renderer twice, and an uncancellable poller calling `fail()` forever.
   */
  async connect(): Promise<ConnectionStatus> {
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private async doConnect(): Promise<ConnectionStatus> {
    const generation = ++this.connectGeneration;
    this.teardown();
    if (this.disposed) return this.status();

    this.setState('connecting');
    const cfg = this.connections.load();

    let target: ControlSocketTarget;
    let token: string | undefined;
    try {
      if (cfg.mode === 'tailscale') {
        if (cfg.host === undefined || cfg.port === undefined) {
          throw new Error('Tailscale connection is missing host/port');
        }
        target = { kind: 'tcp', host: cfg.host, port: cfg.port };
        token = await this.connections.token();
        if (token === undefined) {
          throw new Error('No bearer token found in the OS keychain for this daemon (ADR-0007).');
        }
      } else {
        target = controlSocketPath();
      }
      // `ControlClient`'s own constructor re-asserts the tailnet range and token requirement.
      this.client = new ControlClient({ target, ...(token !== undefined ? { token } : {}) });
    } catch (err) {
      this.client = undefined;
      this.fail(err);
      return this.status();
    }

    // `ControlClient.health()` has no socket timeout of its own, so a target whose port ACCEPTS a
    // connection but never answers (a hung daemon, an unrelated service, an accept-then-hold
    // firewall) would block this attempt effectively forever — and the device switcher now
    // auto-offers TCP-probed peers as one-click targets, exactly that case. Bound it.
    const healthy = await Promise.race([
      this.client.health(),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), CONNECT_HEALTH_TIMEOUT_MS)),
    ]);
    // A newer connect() (or a dispose()) started while we were awaiting: abandon this attempt so we
    // do not install a second poller / subscription over the top of the newer one.
    if (generation !== this.connectGeneration || this.disposed) return this.status();
    if (!healthy) {
      this.fail(new Error('Daemon did not answer a health check.'));
      this.scheduleReconnect();
      return this.status();
    }

    this.reconnectAttempt = 0;
    this.lastError = undefined;
    this.setState('connected');
    this.startEventStream();
    this.startHealthPolling();
    return this.status();
  }

  /** Issue a control request. Transport failures come back as a typed `ControlResponse`, not a throw. */
  async request<T>(req: ControlRequest): Promise<ControlResponse<T>> {
    const client = this.client;
    if (!client || this.state === 'error' || this.state === 'disconnected') {
      return {
        ok: false,
        error: { code: 'bridge_down', message: this.lastError ?? 'Not connected to a daemon.' },
      };
    }
    try {
      return await client.request<T>(req);
    } catch (err) {
      this.fail(err);
      this.scheduleReconnect();
      return {
        ok: false,
        error: { code: 'bridge_down', message: this.lastError ?? 'Control request failed.' },
      };
    }
  }

  /**
   * One bounded request to THIS machine's own daemon, whatever the window is connected to.
   *
   * {@link request} goes to the daemon the window drives — a remote one, when the user has pointed it
   * at another device — and refuses outright while disconnected. The updater needs the other thing:
   * this machine's daemon is what an app update restarts, and it is started unconditionally
   * (`main.ts`) so it exists in every connection mode. Same disposable-client shape as
   * {@link fetchStatusFor}, and for the same reason it never touches `this.client`/`this.state`.
   *
   * The three outcomes are kept apart on purpose, because the updater needs all three:
   *  - `answered` — a daemon replied (the reply may itself be an error response);
   *  - `absent` — nothing is listening: the pipe/socket is gone or refused, i.e. the daemon exited;
   *  - `silent` — something accepted the connection but did not answer within `timeoutMs`, or failed
   *    in a way that is not "nobody there". A busy or wedged daemon looks like this, and for "has it
   *    finished draining" and "is it idle" the only safe reading is *still alive*.
   */
  async requestLocal<T>(
    req: ControlRequest,
    timeoutMs: number,
    /** Test seam: a different socket than this machine's control socket. */
    target: ControlSocketTarget = controlSocketPath(),
  ): Promise<LocalReply<T>> {
    const client = new ControlClient({ target });
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        client
          .request<T>(req, { signal: abort.signal })
          .then((response): LocalReply<T> => ({ kind: 'answered', response })),
        new Promise<LocalReply<T>>((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'silent' }), timeoutMs);
        }),
      ]);
    } catch (err) {
      return { kind: isNobodyThere(err) ? 'absent' : 'silent' };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // A request we stopped waiting for must not stay open: a wedged daemon would otherwise cost one
      // socket per look, for as long as it stays wedged.
      abort.abort();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.teardown();
    this.eventListeners.clear();
    this.stateListeners.clear();
  }

  /**
   * One-shot probe of a CANDIDATE target — the values currently sitting in the connection form,
   * which may differ from whatever is persisted. Deliberately side-effect-free: it never touches
   * `this.client`/`this.state`, never starts an event stream or health-poll timer, and never
   * persists anything. That is what tells this apart from `connect()`/`status()`, which always
   * operate on the persisted connection (used by e.g. the "Try again" retry button).
   *
   * Regression: the desktop's own "Test connection" button used to call the no-args `connect()`
   * path, which re-tests the last SAVED connection — on a machine that has never saved one, that
   * silently probed `mode: 'local'` (a named pipe) while the visible form showed unsaved tailnet
   * host/port/token, always reporting a misleading "Daemon did not answer a health check."
   */
  async testValues(input: ConnectionInput): Promise<ConnectionStatus> {
    let target: ControlSocketTarget;
    let token: string | undefined;
    try {
      if (input.mode === 'tailscale') {
        const host = input.host?.trim() ?? '';
        const port = input.port ?? DEFAULT_TAILSCALE_PORT;
        assertTailscaleRange(host);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid port: ${String(input.port)}`);
        }
        target = { kind: 'tcp', host, port };
        token = input.token && input.token !== '' ? input.token : await this.connections.tokenFor(host, port);
        if (token === undefined) {
          throw new Error('A bearer token is required to test a Tailscale connection (ADR-0007).');
        }
      } else {
        target = controlSocketPath();
      }
    } catch (err) {
      return {
        state: 'error',
        info: await this.connections.info(),
        lastError: err instanceof Error ? err.message : String(err),
      };
    }

    const client = new ControlClient({ target, ...(token !== undefined ? { token } : {}) });
    const healthy = await client.health();
    return {
      state: healthy ? 'connected' : 'error',
      info: await this.connections.info(),
      ...(healthy ? {} : { lastError: 'Daemon did not answer a health check.' }),
    };
  }

  /**
   * One-shot `status` fetch against a device the connection switcher already knows about — the
   * overview screen's building block. Same shape as {@link testValues}: a fresh, disposable
   * `ControlClient` that never touches `this.client`/`this.state`, so probing every known device in
   * parallel can never step on the connection this window is actually driving, and never starts an
   * event stream or health-poll timer for a device the window isn't driving.
   *
   * Deliberately does not require a token from the caller — the renderer never holds one (ADR-0007),
   * so this resolves it itself from the OS keychain exactly like `testValues` does, keyed by host+
   * port. A device with no saved token comes back as an explicit "no token" result rather than an
   * opaque connection failure, so the overview screen can say "needs a token" instead of "offline".
   */
  async fetchStatusFor(input: ConnectionInput): Promise<ControlResponse<DaemonStatus>> {
    let target: ControlSocketTarget;
    let token: string | undefined;
    try {
      if (input.mode === 'tailscale') {
        const host = input.host?.trim() ?? '';
        const port = input.port ?? DEFAULT_TAILSCALE_PORT;
        assertTailscaleRange(host);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid port: ${String(input.port)}`);
        }
        target = { kind: 'tcp', host, port };
        token = input.token && input.token !== '' ? input.token : await this.connections.tokenFor(host, port);
        if (token === undefined) {
          return { ok: false, error: { code: 'unauthorized', message: 'No saved token for this device.' } };
        }
      } else {
        target = controlSocketPath();
      }
    } catch (err) {
      return {
        ok: false,
        error: { code: 'bad_request', message: err instanceof Error ? err.message : String(err) },
      };
    }

    const client = new ControlClient({ target, ...(token !== undefined ? { token } : {}) });
    try {
      // Bounded for the same reason `doConnect` bounds its health probe: `ControlClient.request`
      // sets no timeout on the underlying http.request, so a peer that ACCEPTS a connection and
      // then never answers would leave this pending for ever. The overview screen fires one of
      // these per device on every visit and every Refresh click, so an unbounded version would
      // strand a dangling request per attempt and leave that card reading "Checking…" permanently.
      return await Promise.race([
        client.request<DaemonStatus>({ op: 'status' }),
        new Promise<ControlResponse<DaemonStatus>>((resolve) =>
          setTimeout(
            () => resolve({ ok: false, error: { code: 'bridge_down', message: 'Timed out.' } }),
            OVERVIEW_STATUS_TIMEOUT_MS,
          ).unref?.(),
        ),
      ]);
    } catch (err) {
      return {
        ok: false,
        error: { code: 'bridge_down', message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private startEventStream(): void {
    const client = this.client;
    if (!client) return;
    // Idempotent: drop any prior subscription before opening a new one, so a stray double-start
    // cannot orphan a `/v1/events` request that lives until process exit.
    this.unsubscribe?.();
    this.unsubscribe = client.subscribe(
      (event) => {
        for (const listener of this.eventListeners) listener(event);
      },
      (err) => {
        this.fail(err);
        this.scheduleReconnect();
      },
    );
  }

  private startHealthPolling(): void {
    // Idempotent: clear any prior interval before arming a new one, so a stray double-start cannot
    // leak a timer that `teardown()` can no longer see.
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => {
      void (async () => {
        const client = this.client;
        if (!client) return;
        const ok = await client.health();
        if (ok) {
          if (this.state !== 'connected') {
            this.lastError = undefined;
            this.setState('connected');
          }
          return;
        }
        this.fail(new Error('Daemon stopped answering health checks.'));
        this.scheduleReconnect();
      })();
    }, HEALTH_INTERVAL_MS);
    this.healthTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 8);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private teardown(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.client = undefined;
  }

  private fail(err: unknown): void {
    // Only the message — a stack could name a socket path and an error object could, in principle,
    // carry request headers (i.e. the bearer token) along with it.
    this.lastError = err instanceof Error ? err.message : String(err);
    this.setState('error');
  }

  private setState(next: DaemonConnectionState): void {
    this.state = next;
    void this.status().then((status) => {
      for (const listener of this.stateListeners) listener(status);
    });
  }
}
