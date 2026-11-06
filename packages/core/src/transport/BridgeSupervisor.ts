/**
 * Supervisor for `scramble-cli webdav` — the local WebDAV bridge that every rclone operation in
 * this project ultimately talks to.
 *
 * ## Verified live against scramble-cli 0.0.13 on a reference Linux install (2026-07-22)
 *
 * Everything below was observed against the real binary and the real (logged-in) Scramble account,
 * not read out of documentation:
 *
 * - **`SCRAMBLE_WEBDAV_PASSWORD` exists and takes precedence over the stored password.** The
 *   command has no `--password` flag; without the env var it falls back to the password persisted
 *   by `scramble-cli webdav-password set`, and failing that either prompts on a TTY or exits with
 *   `Error: No WebDAV password provided.` This env var is what lets the bridge password live in
 *   the `SecretStore` and reach the child **without argv** (`/proc/<pid>/cmdline` is world-readable)
 *   and **without any on-disk copy** — exactly the ADR-0003 rule.
 * - **Flags:** `-p/--port` (default `1900`), `--host` (default `127.0.0.1`), `-u/--username`
 *   (default `admin`), `--https`, `--no-cache`, `--auth-mode basic|digest`, `-v/--verbose`.
 * - **Health probe:** authenticated `PROPFIND / Depth: 0` → **`207 Multi-Status`** (734-byte body,
 *   `Server: Scramble WebDAV`, `DAV: 1, 2`). `OPTIONS /` → `200`. Both require auth.
 * - **Missing/incorrect credentials → `401`** with `WWW-Authenticate: Basic realm="Default realm"`
 *   and the body `Unauthorized`, for *every* method including `OPTIONS`.
 * - **Not logged in → the process refuses to start.** With no Scramble session it prints
 *   `Not logged in. Use "scramble-cli login" first.` and exits immediately; it does **not** listen
 *   and answer 401. This contradicts the assumption that 401 means "logged out": at the bridge, a
 *   401 means the *basic-auth* credentials are wrong. Both conditions are handled here, and both
 *   are non-restartable — see {@link BridgeCondition}.
 * - **Startup log lines** (stdout): `Starting WebDAV server on http://127.0.0.1:1903`, then
 *   `WebDAV server is running. Press Ctrl+C to stop.`
 *
 * ## Restart policy — the whole point of this class
 *
 * `SupervisedProcess` restarts anything that dies or stops answering. That is right for a crash and
 * catastrophically wrong for an authentication problem: a bridge that answers `401` is alive and
 * well, and restarting it in a loop neither fixes the credential mismatch nor lets the user find
 * out what is wrong. So the health check reports **healthy** (as in "the process is fine") for
 * `auth-failed` and `logged-out` while this class records the real condition separately and emits
 * an event the daemon turns into a `DaemonStatus.issues` entry. Only `unreachable` — and a *run* of
 * server errors — is allowed to trigger a restart.
 */

import { EventEmitter } from 'node:events';
import { SupervisedProcess, type ProcessLogLine } from '../process/index.js';
import type { SecretRef, SecretStore } from '../secrets/SecretStore.js';

/** Default bridge endpoint. Loopback only, always. */
export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_BRIDGE_PORT = 1900;
export const DEFAULT_BRIDGE_USER = 'admin';
export const DEFAULT_BRIDGE_URL = `http://${DEFAULT_BRIDGE_HOST}:${String(DEFAULT_BRIDGE_PORT)}/`;

/** Where the bridge's basic-auth password lives in the `SecretStore`. */
export const BRIDGE_SECRET_REF: SecretRef = { key: 'scramble:webdav' };

/** Environment variable the bridge reads its password from (verified — see the module docs). */
export const BRIDGE_PASSWORD_ENV = 'SCRAMBLE_WEBDAV_PASSWORD';

/**
 * What the supervisor currently believes about the bridge.
 *
 * `auth-failed` and `logged-out` are **user-actionable, not restartable**: the process is left
 * alone (or stopped, if it exited on its own) until the user fixes the credential or logs in.
 */
export type BridgeCondition =
  | 'stopped' //      not running, and not meant to be
  | 'starting' //     spawned, no successful probe yet
  | 'healthy' //      answering an authenticated PROPFIND
  | 'saturated' //    too busy transferring to answer a probe — working, NOT broken
  | 'unreachable' //  listening socket gone — restartable
  | 'auth-failed' //  401/403: our basic-auth credentials are wrong — restarting cannot help
  | 'logged-out' //   no Scramble session — the user must run `scramble-cli login`
  | 'degraded' //     answering, but with 5xx or an unexpected status
  | 'upstream-down' // answering 5xx because Scramble's own API is — the bridge is fine, restarting cannot help
  | 'crash-loop'; //  the supervisor's breaker tripped

/**
 * Outcome of one health probe. `status` is `0` when the failure was transport-level.
 *
 * **`timeout` is deliberately not folded into `unreachable`.** They look the same from the caller's
 * side — no response either way — but they mean opposite things about the bridge. A refused
 * connection means the socket is gone. A timeout, while the bridge is mid-transfer, is the
 * *expected* consequence of ADR-0011: everything the bridge does runs on one saturated CPU core, so
 * a `PROPFIND` simply queues behind the transfers. Observed live 2026-07-27 — the dashboard showed
 * "bridge unreachable: no response within 5000ms" while it was moving 8.6 MiB/s, and two such
 * probes in a row would have restarted a healthy bridge mid-sync and thrown away the quota it had
 * already spent.
 */
export type BridgeProbe =
  | { kind: 'ok'; status: number }
  | { kind: 'auth-failed'; status: number; detail: string }
  | { kind: 'logged-out'; status: number; detail: string }
  | { kind: 'server-error'; status: number; detail: string }
  | { kind: 'unexpected'; status: number; detail: string }
  | { kind: 'timeout'; status: 0; detail: string }
  | { kind: 'unreachable'; status: 0; detail: string };

/**
 * Status snapshot. Structurally a superset of the control API's `BridgeInfo` so the daemon can map
 * it field-for-field — `core` must never import `ipc`, so the shape is duplicated deliberately.
 */
export interface BridgeStatus {
  running: boolean;
  url: string;
  healthy: boolean;
  /** Populated when `healthy` is false. Never contains the password. */
  lastError?: string;
  /** Failures still inside the supervisor's crash-loop window. */
  restarts: number;
  condition: BridgeCondition;
}

export interface BridgeSupervisorEvents {
  state: [BridgeCondition];
  /** The bridge answered an authenticated probe for the first time after a (re)start. */
  ready: [{ url: string }];
  log: [ProcessLogLine];
  exit: [{ code: number | null; signal: NodeJS.Signals | null; expected: boolean }];
  'crash-loop': [{ failures: number; windowMs: number }];
  /** No Scramble session — the user must run `scramble-cli login`. Restarts are suppressed. */
  'logged-out': [{ detail: string }];
  /** The bridge rejected our basic-auth credentials. Restarts are suppressed. */
  'auth-failed': [{ status: number; detail: string }];
}

/** The bridge must only ever bind loopback (ADR-0004 — the tailnet path is the control API). */
export function assertLoopbackBindHost(host: string): void {
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error(
      `Refusing to bind the Scramble WebDAV bridge to ${JSON.stringify(host)}: loopback only. ` +
        `The bridge serves the whole Scramble account behind one static password; cross-device ` +
        `access goes through the daemon's control API, never this.`,
    );
  }
}

/** Flags `BridgeSupervisor` owns; a caller must not smuggle them in through `extraArgs`. */
const FORBIDDEN_ARG_FLAGS = [
  '-p',
  '--port',
  '--host',
  '-u',
  '--username',
  '--auth-mode',
  // HTTPS would be a self-signed certificate on loopback, which rclone's webdav backend rejects
  // unless we also turn off certificate verification — a downgrade dressed as an upgrade.
  '--https',
];

export interface BridgeArgsInput {
  host?: string;
  port?: number;
  username?: string;
  /** `scramble-cli`'s smart cache. Left on by default (its own default). */
  cache?: boolean;
  verbose?: boolean;
  extraArgs?: readonly string[];
}

/**
 * Build `scramble-cli`'s argv.
 *
 * Note what can never appear here: the password. It goes in the environment
 * ({@link BRIDGE_PASSWORD_ENV}) precisely because argv is readable by every local user.
 */
export function buildBridgeArgs(input: BridgeArgsInput = {}): string[] {
  const host = input.host ?? DEFAULT_BRIDGE_HOST;
  const port = input.port ?? DEFAULT_BRIDGE_PORT;
  assertLoopbackBindHost(host);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid bridge port ${String(port)}`);
  }
  for (const arg of input.extraArgs ?? []) {
    const flag = arg.split('=', 1)[0] ?? arg;
    if (FORBIDDEN_ARG_FLAGS.includes(flag)) {
      throw new Error(`Refusing extraArgs entry ${JSON.stringify(arg)}: managed by BridgeSupervisor`);
    }
  }
  const args = [
    'webdav',
    '--host',
    host,
    '-p',
    String(port),
    '-u',
    input.username ?? DEFAULT_BRIDGE_USER,
    // rclone's webdav backend authenticates with HTTP Basic; digest would simply never succeed.
    '--auth-mode',
    'basic',
  ];
  if (input.cache === false) args.push('--no-cache');
  if (input.verbose === true) args.push('-v');
  args.push(...(input.extraArgs ?? []));
  return args;
}

/** Compose the bridge URL from a host/port pair, normalising `::1` into a bracketed authority. */
export function bridgeUrl(host: string, port: number): string {
  const authority = host.includes(':') ? `[${host}]` : host;
  return `http://${authority}:${String(port)}/`;
}

/**
 * Failures the bridge reports by *printing*, rather than by an HTTP status a probe can see.
 *
 * `logged-out` (via "not logged in") and `no-password` are startup failures — the bridge prints and
 * exits immediately, so these are found by scanning the last log lines after an unexpected exit.
 *
 * `SessionKeyNotValid` is different: the bridge keeps running and keeps *answering* — with an empty
 * 500 body, because the webdav layer swallows the underlying error before writing a response.
 * Verified live 2026-08-23: the account session (`scramble-cli info`, a *different* login) was fine
 * the whole time; only this bridge's own isolated session key had gone stale server-side. With no
 * body to classify on, {@link verdictForProbe} could only ever see "5xx, no detail" and treated it as
 * `degraded` — tolerating a burst, then restarting past `serverErrorRestartThreshold`. A fresh child
 * reads the exact same stale session file and fails the exact same way, so this looped for 40+
 * minutes (3 restarts, every scheduled backup skipped) with no actionable message, because a restart
 * can never fix a credential problem. The child logs the real error on **every** failed request
 * though (stderr, not just at startup), and `proc.on('log', ...)` already scans every line live — so
 * catching it here, mapped onto the *existing* `logged-out` handling (same remedy: log in again;
 * same non-restartable treatment; same GUI wording, "Signed out"), fixes this without a new bridge
 * condition or any GUI change.
 */
export function classifyBridgeLogLine(line: string): 'logged-out' | 'no-password' | null {
  if (/not logged in/i.test(line)) return 'logged-out';
  if (/no webdav password provided/i.test(line)) return 'no-password';
  if (/SessionKeyNotValid/i.test(line)) return 'logged-out';
  return null;
}

/** Markers that mean "the Scramble session is gone", wherever they appear in a response body. */
const LOGGED_OUT_BODY = /not logged in|session (?:has )?expired|invalid session|please log ?in/i;

/** `Starting WebDAV server on http://127.0.0.1:1900` → `http://127.0.0.1:1900`, loopback only. */
export function parseBridgeServingUrl(line: string): string | null {
  const match = /WebDAV server on\s+(https?:\/\/[^\s"\\]+)/i.exec(line);
  const raw = match?.[1];
  if (raw === undefined) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Defence in depth: a spoofed line in the child's output must never redirect our probes.
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') return null;
  return url.origin;
}

export interface BridgeProbeInput {
  /** Base URL, e.g. `http://127.0.0.1:1900/`. */
  url: string;
  user: string;
  /** The bridge's **raw** basic-auth password (this is HTTP auth, not an rclone config value). */
  password: string;
  /** Default 5_000. */
  timeoutMs?: number;
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

const MAX_PROBE_BODY_CHARS = 512;

/**
 * One authenticated health probe: `PROPFIND / Depth: 0`.
 *
 * Never throws and never puts the password (or the `Authorization` header) into its result — a
 * probe result is designed to be safe to log verbatim.
 */
export async function probeBridge(input: BridgeProbeInput): Promise<BridgeProbe> {
  const doFetch = input.fetchImpl ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? 5_000;
  const target = input.url.endsWith('/') ? input.url : `${input.url}/`;
  const authorization = `Basic ${Buffer.from(`${input.user}:${input.password}`, 'utf8').toString('base64')}`;

  let response: Response;
  try {
    response = await doFetch(target, {
      method: 'PROPFIND',
      headers: { authorization, depth: '0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const code = (err as { cause?: { code?: unknown } } | undefined)?.cause?.code;
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { kind: 'timeout', status: 0, detail: `no response within ${String(timeoutMs)}ms` };
    }
    const detail = `${err instanceof Error ? err.message : String(err)}${
      typeof code === 'string' ? ` (${code})` : ''
    }`;
    return { kind: 'unreachable', status: 0, detail };
  }

  const status = response.status;
  if (status === 200 || status === 207) {
    // Drain the body so undici can release the connection; the content is irrelevant.
    try {
      await response.body?.cancel();
    } catch {
      /* already consumed or closed */
    }
    return { kind: 'ok', status };
  }

  let body = '';
  try {
    body = (await response.text()).slice(0, MAX_PROBE_BODY_CHARS);
  } catch {
    /* body unreadable; classify on the status alone */
  }

  if (LOGGED_OUT_BODY.test(body)) {
    return { kind: 'logged-out', status, detail: `HTTP ${String(status)}: ${body.trim()}` };
  }
  if (status === 401 || status === 403) {
    return {
      kind: 'auth-failed',
      status,
      detail: `HTTP ${String(status)} from the bridge — the stored WebDAV password does not match the running bridge`,
    };
  }
  if (status >= 500) {
    return { kind: 'server-error', status, detail: `HTTP ${String(status)}: ${body.trim()}` };
  }
  return { kind: 'unexpected', status, detail: `HTTP ${String(status)}: ${body.trim()}` };
}

/** Where Scramble's API answers; a bare `GET` is enough to tell up from down. */
export const DEFAULT_UPSTREAM_PROBE_URL = 'https://api.scramble.cloud/api/scramble.php';

/**
 * Whether Scramble's own API is up, asked directly rather than inferred from the bridge.
 *
 * `down` means the server answered with a 5xx. `unknown` is everything else that stops us getting
 * an answer (no DNS, no route, TLS, timeout) and is **never** read as "Scramble is down": from here
 * it cannot be told apart from our own network being down, and claiming an outage on Scramble's
 * side would hide a problem the user can fix.
 */
export type UpstreamProbe =
  | { kind: 'up'; status: number }
  | { kind: 'down'; status: number }
  | { kind: 'unknown'; detail: string };

export interface UpstreamProbeInput {
  /** Default {@link DEFAULT_UPSTREAM_PROBE_URL}. */
  url?: string;
  /** Default 5_000. */
  timeoutMs?: number;
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/**
 * One unauthenticated `GET` to Scramble's API. Sends no credentials, no cookies and no body, never
 * follows a redirect, and never throws. It exists because the bridge cannot say why it answers 500:
 * its WebDAV layer swallows the vendor's error before writing the response (see
 * {@link classifyBridgeLogLine}), so an outage on Scramble's side and a wedged bridge look the same
 * from the probe — and only one of them is cured by a restart.
 */
export async function probeUpstream(input: UpstreamProbeInput = {}): Promise<UpstreamProbe> {
  const doFetch = input.fetchImpl ?? globalThis.fetch;
  try {
    const response = await doFetch(input.url ?? DEFAULT_UPSTREAM_PROBE_URL, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(input.timeoutMs ?? 5_000),
    });
    try {
      await response.body?.cancel();
    } catch {
      /* already consumed or closed */
    }
    return response.status >= 500
      ? { kind: 'down', status: response.status }
      : { kind: 'up', status: response.status };
  } catch (err) {
    return { kind: 'unknown', detail: err instanceof Error ? err.message : String(err) };
  }
}

/** A ready-made `BridgeSupervisorOptions.upstreamProbe` for the real API. */
export function createUpstreamProbe(input: UpstreamProbeInput = {}): () => Promise<UpstreamProbe> {
  return () => probeUpstream(input);
}

/** How one probe outcome maps onto a condition, and whether restarting could plausibly fix it. */
export interface ProbeVerdict {
  condition: BridgeCondition;
  /**
   * True only when replacing the process is a *plausible remedy*. This is the 401-vs-crash
   * distinction the whole class exists for: a `401` and a dead socket are both "not working", but
   * only one of them gets better if you restart the bridge.
   */
  restartWorthwhile: boolean;
}

/**
 * Pure mapping from a probe to a verdict — no state, no events, trivially testable.
 *
 * @param transferring whether a sync job is moving bytes through the bridge right now. It is the
 * only thing that disambiguates a timeout: the same silence means "wedged" from an idle bridge and
 * "busy" from one saturating its single core. The caller supplies it because the supervisor has no
 * business knowing about sync jobs; the daemon wires it to the engine.
 */
export function verdictForProbe(probe: BridgeProbe, transferring = false): ProbeVerdict {
  switch (probe.kind) {
    case 'ok':
      return { condition: 'healthy', restartWorthwhile: false };
    case 'timeout':
      // Busy: the bridge is demonstrably doing its job, it just cannot spare a slice for us.
      // Restarting would abort live transfers and burn the upload quota they already spent.
      // Idle: nothing should keep it from answering, so treat silence as a wedge.
      return transferring
        ? { condition: 'saturated', restartWorthwhile: false }
        : { condition: 'unreachable', restartWorthwhile: true };
    case 'auth-failed':
      // The bridge is alive and talking; our credentials are wrong. Restarting reproduces the
      // exact same 401 a second later, forever.
      return { condition: 'auth-failed', restartWorthwhile: false };
    case 'logged-out':
      // Only `scramble-cli login` can fix this; a restart would exit immediately (verified).
      return { condition: 'logged-out', restartWorthwhile: false };
    case 'server-error':
    case 'unexpected':
      // Might be Scramble's API having a bad minute, might be a wedged bridge. Restart only after
      // a run of them — see `serverErrorRestartThreshold`.
      return { condition: 'degraded', restartWorthwhile: true };
    case 'unreachable':
      return { condition: 'unreachable', restartWorthwhile: true };
  }
}

export interface BridgeSupervisorOptions {
  /** Where the password comes from. Never read from a file, never taken from argv. */
  secrets: SecretStore;
  /** Which secret to read. Default {@link BRIDGE_SECRET_REF}. */
  secretRef?: SecretRef;
  /** Path to `scramble-cli`. Default `'scramble-cli'` (resolved via PATH). */
  binary?: string;
  /**
   * Fixed leading args prepended before `webdav …`. Empty on POSIX; on Windows the caller sets
   * `binary` to the Node/Electron executable and this to `[<scramble-cli.js entry>]`, so the `.cmd`
   * shim (unspawnable without a shell) is bypassed. See daemon's `resolveScrambleCliLauncher`.
   */
  prefixArgs?: readonly string[];
  /**
   * Isolate this bridge's `scramble-cli` client state to a dedicated home directory, so it never
   * shares `~/.scramble-cli` with another bridge on the machine (a user's manual `webdav` mount).
   * ADR-0011: two bridges over one state dir silently corrupt the client index. When set, the child
   * gets `HOME` **and** `USERPROFILE` overridden to this path — Windows' `os.homedir()` follows
   * `USERPROFILE` and ignores `HOME`, so setting only one would still clobber the real profile.
   * The bridge then keeps its Scramble session under `<stateHome>/.scramble-cli` (its own login).
   */
  stateHome?: string;
  host?: string;
  port?: number;
  username?: string;
  cache?: boolean;
  verbose?: boolean;
  extraArgs?: readonly string[];
  /** Health-check interval. Default 15_000. */
  healthCheckIntervalMs?: number;
  /**
   * Delay after spawn before the first probe. Default 3_000.
   *
   * **Must exceed the bridge's startup time.** A grace shorter than that lets the health check
   * kill the child before it has printed *why* it is refusing to run, turning a clean
   * `logged-out` diagnosis into an endless `unreachable` restart cycle (reproduced deliberately,
   * 2026-07-22).
   */
  healthCheckGraceMs?: number;
  /** Per-probe timeout. Default 5_000. */
  probeTimeoutMs?: number;
  /**
   * Per-probe timeout while {@link isTransferring} is true. Default 30_000.
   *
   * A probe competes with the transfers for the bridge's single core (ADR-0011), so under load the
   * honest wait is much longer than the idle one. Raising it is the cheap half of the fix — the
   * expensive half is not *acting* on the timeout, which {@link verdictForProbe} handles.
   */
  busyProbeTimeoutMs?: number;
  /**
   * Whether a sync job is currently moving bytes through this bridge.
   *
   * Wired by the daemon to the sync engine. Defaults to "never busy", which reproduces the old
   * behaviour exactly — a supervisor with no such signal must not silently start ignoring real
   * timeouts.
   */
  isTransferring?: () => boolean;
  /**
   * How many probes in a row may be excused as `saturated` before the bridge is restarted anyway.
   * Default 20 — at the 30 s busy timeout that is ~10 minutes of total silence.
   *
   * The bound exists because {@link isTransferring} answers "is a job running", not "are bytes
   * moving". A bridge that is wedged but still holding its listening socket keeps rclone's requests
   * hanging, so the job stays "running" forever and every probe times out — without a ceiling the
   * saturation excuse would apply indefinitely and the one condition a restart actually fixes would
   * be the one condition never restarted. A genuinely busy bridge answers *some* 30 s probe.
   */
  maxConsecutiveSaturatedProbes?: number;
  /** SIGTERM → SIGKILL grace on stop. Default 5_000. */
  stopGraceMs?: number;
  /**
   * Consecutive 5xx/unexpected responses before the bridge is treated as wedged and restarted.
   * A single 5xx is usually Scramble's API having a bad minute; restarting then would only abort
   * in-flight transfers. Default 3.
   */
  serverErrorRestartThreshold?: number;
  /**
   * Ask Scramble's own API whether it is up. Consulted only when the bridge itself answers 5xx.
   *
   * Default: never asked, which reproduces the old behaviour exactly — a supervisor with no such
   * signal must not start excusing real wedges. The daemon wires {@link createUpstreamProbe}.
   *
   * When it answers `down` the condition becomes `upstream-down` and the bridge is **not**
   * restarted: the bridge is fine, a fresh one gets the same 5xx from the same API, and every
   * restart throws away the connections and in-flight uploads of a working process. Measured
   * 2026-10-21: a 4 h 40 min Scramble outage produced a restart roughly every 45 s (three 5xx
   * probes, then a boot-time `unreachable`), and the folder it was syncing ran out of its
   * give-up budget and was parked.
   */
  upstreamProbe?: () => Promise<UpstreamProbe>;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Environment to inherit from. Default `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
}

/** Thrown by `start()` when the `SecretStore` holds no bridge password. */
export class BridgePasswordMissingError extends Error {
  constructor(key: string) {
    super(
      `No Scramble WebDAV bridge password stored under ${JSON.stringify(key)}. ` +
        `Set one first — the bridge cannot be started without it.`,
    );
    this.name = 'BridgePasswordMissingError';
  }
}

export class BridgeSupervisor extends EventEmitter<BridgeSupervisorEvents> {
  readonly #opts: Required<
    Pick<
      BridgeSupervisorOptions,
      | 'binary'
      | 'host'
      | 'port'
      | 'username'
      | 'healthCheckIntervalMs'
      | 'healthCheckGraceMs'
      | 'probeTimeoutMs'
      | 'busyProbeTimeoutMs'
      | 'isTransferring'
      | 'maxConsecutiveSaturatedProbes'
      | 'stopGraceMs'
      | 'serverErrorRestartThreshold'
    >
  > & {
    secrets: SecretStore;
    secretRef: SecretRef;
    cache: boolean | undefined;
    verbose: boolean | undefined;
    extraArgs: string[];
    prefixArgs: string[];
    stateHome: string | undefined;
    upstreamProbe: (() => Promise<UpstreamProbe>) | undefined;
    fetchImpl: typeof fetch | undefined;
    baseEnv: NodeJS.ProcessEnv;
  };

  #proc: SupervisedProcess | null = null;
  #stopping: Promise<void> | null = null;
  #condition: BridgeCondition = 'stopped';
  #lastError: string | undefined = undefined;
  #url: string;
  #consecutiveServerErrors = 0;
  /** Probes excused as `saturated` since the last one that actually answered. */
  #consecutiveSaturated = 0;
  #announcedReady = false;

  /**
   * The bridge password for the *running* child. Held in memory only, never rendered by
   * `util.inspect`, never emitted, never written anywhere. Cleared on stop.
   */
  #password: string | null = null;

  constructor(options: BridgeSupervisorOptions) {
    super();
    const host = options.host ?? DEFAULT_BRIDGE_HOST;
    const port = options.port ?? DEFAULT_BRIDGE_PORT;
    assertLoopbackBindHost(host);
    this.#opts = {
      secrets: options.secrets,
      secretRef: options.secretRef ?? BRIDGE_SECRET_REF,
      binary: options.binary ?? 'scramble-cli',
      prefixArgs: [...(options.prefixArgs ?? [])],
      stateHome: options.stateHome,
      host,
      port,
      username: options.username ?? DEFAULT_BRIDGE_USER,
      cache: options.cache,
      verbose: options.verbose,
      extraArgs: [...(options.extraArgs ?? [])],
      healthCheckIntervalMs: options.healthCheckIntervalMs ?? 15_000,
      healthCheckGraceMs: options.healthCheckGraceMs ?? 3_000,
      probeTimeoutMs: options.probeTimeoutMs ?? 5_000,
      busyProbeTimeoutMs: options.busyProbeTimeoutMs ?? 30_000,
      isTransferring: options.isTransferring ?? ((): boolean => false),
      maxConsecutiveSaturatedProbes: Math.max(1, options.maxConsecutiveSaturatedProbes ?? 20),
      stopGraceMs: options.stopGraceMs ?? 5_000,
      serverErrorRestartThreshold: Math.max(1, options.serverErrorRestartThreshold ?? 3),
      upstreamProbe: options.upstreamProbe,
      fetchImpl: options.fetchImpl,
      baseEnv: options.baseEnv ?? process.env,
    };
    this.#url = bridgeUrl(host, port);
  }

  get url(): string {
    return this.#url;
  }

  get condition(): BridgeCondition {
    return this.#condition;
  }

  get isRunning(): boolean {
    return this.#proc?.isRunning === true;
  }

  /** The underlying supervisor — exposed for log/status plumbing, not for lifecycle control. */
  get process(): SupervisedProcess | null {
    return this.#proc;
  }

  status(): BridgeStatus {
    return {
      running: this.isRunning,
      url: this.#url,
      // `saturated` counts as healthy: the bridge is moving the user's data right now. Reporting
      // otherwise is what put "Scramble bridge is unreachable" on the dashboard mid-transfer.
      healthy: this.#condition === 'healthy' || this.#condition === 'saturated',
      ...(this.#lastError !== undefined ? { lastError: this.#lastError } : {}),
      restarts: this.#proc?.failureCount ?? 0,
      condition: this.#condition,
    };
  }

  /** Never renders the password or the child environment. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `BridgeSupervisor { url: ${JSON.stringify(this.#url)}, condition: ${JSON.stringify(
      this.#condition,
    )}, running: ${String(this.isRunning)} }`;
  }

  /**
   * Read the password from the `SecretStore`, spawn the bridge and resolve once the child process
   * has been confirmed spawned — **not** once it is healthy. Await {@link waitUntilHealthy} for
   * that; `rclone` must not be pointed at the bridge before it answers.
   */
  async start(): Promise<void> {
    if (this.#proc) {
      // A supervisor left in place by #suppressRestarts() (logged-out / bad password) is inert but
      // not null, so `status()` keeps reporting *why*. Once the user has fixed the cause, start()
      // must be able to replace it rather than silently no-op.
      if (this.#proc.state !== 'stopped' && this.#proc.state !== 'crash-loop') return;
      this.#proc = null;
    }

    const password = await this.#opts.secrets.get(this.#opts.secretRef);
    if (password === null || password.length === 0) {
      throw new BridgePasswordMissingError(this.#opts.secretRef.key);
    }
    this.#password = password;
    this.#announcedReady = false;
    this.#consecutiveServerErrors = 0;
    this.#consecutiveSaturated = 0;
    this.#setCondition('starting');

    const proc = this.#buildProcess(password);
    this.#proc = proc;
    try {
      await proc.start();
    } catch (err) {
      this.#proc = null;
      this.#password = null;
      this.#fail('unreachable', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  /** Stop the bridge. Idempotent; safe to call concurrently with itself. */
  async stop(): Promise<void> {
    if (this.#stopping !== null) return this.#stopping;
    const proc = this.#proc;
    this.#announcedReady = false;
    if (this.#condition !== 'logged-out' && this.#condition !== 'auth-failed') {
      this.#setCondition('stopped');
    }
    if (proc === null) {
      this.#password = null;
      return;
    }
    this.#stopping = (async () => {
      try {
        await proc.stop({ timeoutMs: this.#opts.stopGraceMs });
      } finally {
        // Drop the handles only once the child is actually gone, so a concurrent stop() cannot see
        // `#proc === null` and report success while the process is still alive (see RcloneDaemon).
        if (this.#proc === proc) {
          this.#proc = null;
          this.#password = null;
        }
      }
    })();
    try {
      await this.#stopping;
    } finally {
      this.#stopping = null;
    }
  }

  /** Stop and start again — the way to pick up a rotated bridge password. */
  async restart(): Promise<void> {
    await this.stop();
    this.#setCondition('stopped');
    this.#lastError = undefined;
    await this.start();
  }

  /**
   * Resolve once an authenticated probe succeeds, or reject once the condition becomes one that
   * probing cannot fix (`logged-out`, `auth-failed`, `crash-loop`, `stopped`).
   */
  async waitUntilHealthy(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.#condition === 'healthy') return;
      if (
        this.#condition === 'logged-out' ||
        this.#condition === 'auth-failed' ||
        this.#condition === 'crash-loop' ||
        this.#condition === 'stopped'
      ) {
        throw new Error(
          `Scramble bridge is ${this.#condition}${this.#lastError !== undefined ? `: ${this.#lastError}` : ''}`,
        );
      }
      const probe = await this.probeOnce();
      // Only *terminal* outcomes are folded into the condition here. A bridge that has not
      // finished binding yet answers ECONNREFUSED for the first second or so, and letting this
      // loop publish `unreachable` for that would make every normal startup emit a spurious error
      // state (observed live, 2026-07-22). Transient failures belong to the supervisor's own
      // health check, which has a grace period for exactly this reason.
      if (probe.kind === 'ok' || probe.kind === 'auth-failed' || probe.kind === 'logged-out') {
        this.#applyProbe(probe);
      }
      if (probe.kind === 'ok') return;
      if (Date.now() >= deadline) {
        throw new Error(`Scramble bridge did not become healthy within ${String(timeoutMs)}ms`);
      }
      await delay(Math.min(500, Math.max(0, deadline - Date.now())));
    }
  }

  /** Run one probe against the running bridge without touching the condition state. */
  async probeOnce(): Promise<BridgeProbe> {
    const password = this.#password;
    if (password === null) {
      return { kind: 'unreachable', status: 0, detail: 'bridge is not running' };
    }
    return probeBridge({
      url: this.#url,
      user: this.#opts.username,
      password,
      timeoutMs: this.#transferring()
        ? Math.max(this.#opts.probeTimeoutMs, this.#opts.busyProbeTimeoutMs)
        : this.#opts.probeTimeoutMs,
      ...(this.#opts.fetchImpl !== undefined ? { fetchImpl: this.#opts.fetchImpl } : {}),
    });
  }

  // ── internals ──────────────────────────────────────────────────────────────

  #buildProcess(password: string): SupervisedProcess {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.#opts.baseEnv)) {
      // An inherited SCRAMBLE_WEBDAV_PASSWORD from the operator's shell would silently win over
      // the SecretStore for the *stored*-password fallback path; the daemon must be the sole
      // author of the bridge's credentials. When isolating (below), also drop any inherited
      // HOME/USERPROFILE so only the override remains.
      if (value === undefined || key === BRIDGE_PASSWORD_ENV) continue;
      if (this.#opts.stateHome !== undefined && (key === 'HOME' || key === 'USERPROFILE')) continue;
      env[key] = value;
    }
    env[BRIDGE_PASSWORD_ENV] = password;
    if (this.#opts.stateHome !== undefined) {
      // Both, deliberately — see the `stateHome` option doc. `.scramble-cli` (session + stored
      // webdav password) then lives under this dir, isolated from any other bridge on the machine.
      env['HOME'] = this.#opts.stateHome;
      env['USERPROFILE'] = this.#opts.stateHome;
    }

    const proc = new SupervisedProcess({
      name: 'scramble-cli webdav',
      command: this.#opts.binary,
      args: [
        ...this.#opts.prefixArgs,
        ...buildBridgeArgs({
          host: this.#opts.host,
          port: this.#opts.port,
          username: this.#opts.username,
          ...(this.#opts.cache !== undefined ? { cache: this.#opts.cache } : {}),
          ...(this.#opts.verbose !== undefined ? { verbose: this.#opts.verbose } : {}),
          extraArgs: this.#opts.extraArgs,
        }),
      ],
      env,
      healthCheckIntervalMs: this.#opts.healthCheckIntervalMs,
      healthCheckGraceMs: this.#opts.healthCheckGraceMs,
      stopGraceMs: this.#opts.stopGraceMs,
      healthCheck: async () => {
        const pid = proc.pid;
        const probe = await this.probeOnce();
        const upstream = await this.#askUpstream(probe);
        // Asking Scramble can take seconds (its own timeout). A stop() or restart() in that window
        // leaves a verdict about a process that is gone; applying it would paint "Scramble Cloud is
        // not answering" over a stopped bridge until the next start().
        if (this.#proc !== proc || this.#stopping !== null) return true;
        // The child can also die ON ITS OWN in that window — and `SupervisedProcess` respawns into
        // the same object, so the check above still passes. The exit handler has already said
        // `unreachable` (or the crash-loop breaker has tripped); a late `down` must not repaint
        // "nothing is wrong on this device" over a bridge that is dead or freshly respawned.
        if (!proc.isRunning || proc.pid !== pid) return true;
        return this.#applyProbe(probe, upstream);
      },
    });

    proc.on('log', (entry) => {
      const url = parseBridgeServingUrl(entry.line);
      if (url !== null) this.#url = `${url}/`;
      const failure = classifyBridgeLogLine(entry.line);
      if (failure !== null) this.#onStartupFailure(failure, entry.line);
      this.emit('log', entry);
    });

    proc.on('exit', (info) => {
      this.#announcedReady = false;
      // stdout and 'exit' are separate event sources, so the "Not logged in" line is not guaranteed
      // to have been delivered before the exit. Re-scan the tail here; `stop()` inside this handler
      // still cancels the restart timer the exit handler just armed.
      if (!info.expected) {
        for (const entry of proc.logs().slice(-20)) {
          const failure = classifyBridgeLogLine(entry.line);
          if (failure !== null) {
            this.#onStartupFailure(failure, entry.line);
            break;
          }
        }
      }
      // The text of `upstream-down` claims the bridge is fine. Once the process is gone that claim
      // is false, and it would outlive the process in `status().lastError`.
      if (this.#condition === 'upstream-down') {
        this.#lastError = info.expected ? undefined : 'the bridge process exited';
      }
      if (this.#condition !== 'logged-out' && this.#condition !== 'auth-failed') {
        this.#setCondition(info.expected ? 'stopped' : 'unreachable');
      }
      this.emit('exit', info);
    });

    proc.on('crash-loop', (info) => {
      this.#fail('crash-loop', `bridge crashed ${String(info.failures)} times; restarts disabled`);
      this.emit('crash-loop', info);
    });

    return proc;
  }

  /**
   * Turn a probe into a condition.
   *
   * @returns what `SupervisedProcess` should treat as "healthy" — i.e. whether a restart is
   * *appropriate*, which is deliberately not the same question as whether the bridge is usable.
   */
  #applyProbe(probe: BridgeProbe, upstream?: UpstreamProbe): boolean {
    // A probe is async (`fetch`, up to `busyProbeTimeoutMs` — 30s by default, deliberately long
    // because a probe queues behind real transfers on the bridge's one core) and races the *other*
    // way `#condition` can change: a live stderr line (`classifyBridgeLogLine`, e.g.
    // `SessionKeyNotValid`) can land via `proc.on('log', ...)` while a probe from *before* that line
    // is still in flight. Without this guard, a probe that resolves afterward unconditionally calls
    // `#fail(...)` below and clobbers the just-set `logged-out`/`auth-failed` back to `degraded` or
    // `unreachable` — losing `lastError`, re-arming restarts, and undoing the one thing that made
    // this failure diagnosable. `stop()` and the `exit` handler already carry this same guard for
    // the same reason; verified live 2026-08-23 that an in-flight slow probe reproduces exactly this
    // clobber without it. Both conditions are terminal until the user acts (see the class doc), so
    // reporting "healthy" here (no restart) is correct regardless of what this particular probe saw.
    if (this.#condition === 'logged-out' || this.#condition === 'auth-failed') return true;

    const transferring = this.#transferring();
    const verdict = verdictForProbe(probe, transferring);

    if (probe.kind === 'timeout' && verdict.condition === 'saturated') {
      this.#consecutiveSaturated += 1;
      if (this.#consecutiveSaturated <= this.#opts.maxConsecutiveSaturatedProbes) {
        // Working, just flat out. Recorded as a condition (so the GUI can say "busy") but explicitly
        // NOT a failure: no lastError, no restart, and the server-error run is left alone because a
        // slow answer says nothing about whether the API is misbehaving.
        this.#setCondition('saturated');
        return true;
      }
      // Past the ceiling the "busy" reading stops being credible — see
      // `maxConsecutiveSaturatedProbes`. Fall through to the wedged path below.
    }

    if (probe.kind === 'ok') {
      this.#consecutiveServerErrors = 0;
      this.#consecutiveSaturated = 0;
      this.#setCondition('healthy');
      if (!this.#announcedReady) {
        this.#announcedReady = true;
        this.emit('ready', { url: this.#url });
      }
      return true;
    }

    if (probe.kind === 'auth-failed') {
      this.#consecutiveServerErrors = 0;
      this.#consecutiveSaturated = 0;
      // Fires once, not once per probe: the guard at the top of this method already returns early
      // once `#condition` IS 'auth-failed', so this line is only ever reached on the transition
      // into it, never on a repeat.
      this.emit('auth-failed', { status: probe.status, detail: probe.detail });
      this.#fail('auth-failed', probe.detail);
      return true;
    }

    if (probe.kind === 'logged-out') {
      this.#consecutiveServerErrors = 0;
      this.#consecutiveSaturated = 0;
      this.#onLoggedOut(probe.detail);
      return true;
    }

    // A dead socket, or a timeout from a bridge that is NOT transferring — with nothing to compete
    // for the core, silence means wedged, which is the one case where restarting is unambiguously
    // the right answer. A timeout that *was* excused as saturated until the ceiling ran out lands
    // here too, and is reported as `unreachable` because that is what it has turned out to be.
    if (probe.kind === 'unreachable' || probe.kind === 'timeout') {
      this.#consecutiveServerErrors = 0;
      this.#consecutiveSaturated = 0;
      this.#fail(verdict.condition === 'saturated' ? 'unreachable' : verdict.condition, probe.detail);
      return false;
    }

    // The bridge answers 5xx and Scramble's own API says it is down: the bridge is working and has
    // nothing to be repaired — see `BridgeSupervisorOptions.upstreamProbe`. Reported at once (the
    // API's own answer is the evidence, no burst to tolerate), never restarted, and left standing
    // until a probe is `ok` again, so the condition clears itself the moment Scramble does.
    if ((probe.kind === 'server-error' || probe.kind === 'unexpected') && upstream?.kind === 'down') {
      this.#consecutiveServerErrors = 0;
      this.#consecutiveSaturated = 0;
      this.#fail(
        'upstream-down',
        `Scramble Cloud is not answering (HTTP ${String(upstream.status)}) — nothing is wrong on this device, retrying`,
      );
      return true;
    }

    // server-error / unexpected: tolerate a burst, restart a persistent one.
    this.#consecutiveSaturated = 0;
    this.#consecutiveServerErrors += 1;
    const tolerated = this.#consecutiveServerErrors < this.#opts.serverErrorRestartThreshold;

    /*
     * A tolerated burst must not be REPORTED either.
     *
     * The restart decision has always had this hysteresis (`serverErrorRestartThreshold`, "a single
     * 5xx is usually Scramble's API having a bad minute"), but the reported condition had none: the
     * first 5xx called `#fail`, so `status().healthy` went false, `lastError` was set, and the daemon
     * filed an issue. Measured live 2026-08-16 while uploading at 1.94 MiB/s with `restarts: 0` and
     * transferred bytes climbing the whole time — the dashboard flapped between "Healthy" and
     * "Unhealthy · HTTP 500", showed a problem banner and offered a *Restart the bridge* button, all
     * about a bridge that was moving the user's data correctly.
     *
     * Same principle as `saturated` above: do not tell the user something is wrong until it is
     * established, because the remedy the UI then offers (restart) would abort live transfers and
     * burn the upload quota they already spent. Only a bridge that was demonstrably working keeps its
     * condition — from `starting`, or after a real failure, a 5xx is reported at once.
     */
    if (
      tolerated &&
      (this.#condition === 'healthy' ||
        this.#condition === 'saturated' ||
        // A standing outage is "demonstrably known" too: one upstream probe that timed out must not
        // flip it to `degraded` (a tray/activity flap per blip, and `Scheduler.upstreamDown()`
        // briefly false so a doomed run launches). Still bounded — `serverErrorRestartThreshold`
        // consecutive non-`down` answers fall through to `degraded` and a restart.
        this.#condition === 'upstream-down')
    ) {
      return true;
    }

    this.#fail(verdict.condition, probe.detail);
    return tolerated;
  }

  #onStartupFailure(kind: 'logged-out' | 'no-password', line: string): void {
    if (kind === 'logged-out') {
      this.#onLoggedOut(line.trim());
      return;
    }
    this.#fail('auth-failed', line.trim());
    this.emit('auth-failed', { status: 0, detail: line.trim() });
    this.#suppressRestarts();
  }

  #onLoggedOut(detail: string): void {
    const changed = this.#condition !== 'logged-out';
    this.#fail('logged-out', detail);
    if (changed) this.emit('logged-out', { detail });
    this.#suppressRestarts();
  }

  /**
   * Stop the child without clearing `#proc`, so `status()` keeps reporting the condition that got
   * us here. Restarting a bridge with no session (or no usable password) just reproduces the same
   * exit a few hundred milliseconds later, forever.
   */
  #suppressRestarts(): void {
    const proc = this.#proc;
    if (!proc) return;
    void proc.stop({ timeoutMs: this.#opts.stopGraceMs }).catch(() => {
      /* best effort — the child may already be gone */
    });
  }

  /**
   * Ask Scramble's API about itself, but only when the answer could change what we do: the bridge
   * responded, with a 5xx (or a status we do not know). Silence from the bridge is a different
   * problem (a dead socket is ours to restart), and a healthy probe needs no second opinion.
   * Never throws — a failing probe must not take the health check down with it.
   */
  async #askUpstream(probe: BridgeProbe): Promise<UpstreamProbe | undefined> {
    const ask = this.#opts.upstreamProbe;
    if (ask === undefined) return undefined;
    if (probe.kind !== 'server-error' && probe.kind !== 'unexpected') return undefined;
    try {
      return await ask();
    } catch (err) {
      return { kind: 'unknown', detail: err instanceof Error ? err.message : String(err) };
    }
  }

  #fail(condition: BridgeCondition, detail: string): void {
    this.#lastError = detail;
    this.#setCondition(condition);
  }

  /** Never let a caller's predicate throw into the health-check path. */
  #transferring(): boolean {
    try {
      return this.#opts.isTransferring();
    } catch {
      return false;
    }
  }

  #setCondition(next: BridgeCondition): void {
    if (this.#condition === next) return;
    this.#condition = next;
    // `saturated` joins these because it is not an error state: leaving a stale `lastError` on it
    // would keep the GUI's problem banner up while the bridge is visibly transferring.
    if (next === 'healthy' || next === 'stopped' || next === 'saturated') {
      this.#lastError = undefined;
    }
    this.emit('state', next);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}
