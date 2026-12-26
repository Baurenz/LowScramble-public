/**
 * The supervised `rclone rcd` process — one per daemon, all sync work goes through its rc API.
 *
 * ## Verified against the real rclone v1.74.4 (2026-07-22)
 *
 * - **No config file at all.** `rclone rcd --config=` runs with none; `config/paths` then reports
 *   `"config": ""`. Remotes are defined purely through `RCLONE_CONFIG_*` (see `env.ts`), so no
 *   secret ever reaches disk.
 * - **Ephemeral port.** `--rc-addr 127.0.0.1:0` is accepted and the OS picks the port; rclone then
 *   prints the bound address on **stderr** at NOTICE level (the default), as
 *   `NOTICE: Serving remote control on http://127.0.0.1:45593/`. That log line is the only way to
 *   learn the port, which is why this class parses it rather than guessing or probing.
 * - **rc credentials come from the environment, not argv.** `RCLONE_RC_USER` / `RCLONE_RC_PASS`
 *   work exactly like `--rc-user` / `--rc-pass` (verified: correct creds → 200, wrong → 401). The
 *   brief in this track said to pass `--rc-user`/`--rc-pass` flags; we deliberately do not,
 *   because argv is world-readable via `/proc/<pid>/cmdline` and `ps aux` — every local user on
 *   homeserver could otherwise read the live rc password and drive the daemon's rclone.
 *
 * ## Restarting on unlock/lock
 *
 * rclone reads its environment once, at exec. Changing the set of unlocked vaults therefore means
 * **restarting rcd** — {@link RcloneDaemon.restartWithEnv} does that explicitly: stop the running
 * jobs first (so the sync engine can mark them cancelled rather than discovering a vanished job),
 * then replace the process with a fresh one carrying new credentials and a new env.
 */

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { RcClient } from './RcClient.js';
import { buildRcloneEnv, buildRemoteEnv, type RcloneRemoteDef } from './env.js';
import { SupervisedProcess, type ProcessLogLine } from '../process/index.js';

export type RcLogLevel = 'DEBUG' | 'INFO' | 'NOTICE' | 'ERROR';

/**
 * The rc listener is a same-host control plane, exactly like the daemon's own Unix socket
 * (ADR-0004). Binding it anywhere but loopback would expose an unauthenticated-by-default
 * remote-control API for every configured vault to the LAN.
 */
export function assertLoopbackHost(host: string): void {
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error(
      `Refusing to bind rclone's rc API to ${JSON.stringify(host)}: loopback only ` +
        `(127.0.0.1 / ::1). Cross-device access goes through the daemon's control API, never rc.`,
    );
  }
}

/**
 * Flags a caller must not smuggle in through `extraArgs`. Each one would either disable the rc
 * API's authentication, re-introduce a config file, or turn rclone into a file server.
 */
const FORBIDDEN_ARG_PREFIXES = [
  '--rc-no-auth',
  '--rc-addr',
  '--rc-user',
  '--rc-pass',
  '--rc-serve',
  '--rc-web-gui',
  '--config',
];

export interface RcdArgsInput {
  host: string;
  /** `0` lets the OS choose; the real port is then read from rclone's startup log line. */
  port: number;
  logLevel?: RcLogLevel;
  cacheDir?: string;
  extraArgs?: string[];
}

/**
 * Build `rclone`'s argv. Pure — unit-tested without spawning anything.
 *
 * Note what is deliberately absent: no `--rc-user`/`--rc-pass` (they go in the environment, see
 * the module docs) and no `--rc-serve`.
 */
export function buildRcdArgs(input: RcdArgsInput): string[] {
  assertLoopbackHost(input.host);
  if (!Number.isInteger(input.port) || input.port < 0 || input.port > 65535) {
    throw new Error(`Invalid rc port ${String(input.port)}`);
  }
  for (const arg of input.extraArgs ?? []) {
    const flag = arg.split('=', 1)[0] ?? arg;
    if (FORBIDDEN_ARG_PREFIXES.includes(flag)) {
      throw new Error(`Refusing extraArgs entry ${JSON.stringify(arg)}: managed by RcloneDaemon`);
    }
  }
  const args = [
    'rcd',
    // Empty value = "use no config file at all" (verified: config/paths reports "").
    '--config=',
    '--rc-addr',
    `${input.host}:${String(input.port)}`,
    '--log-level',
    input.logLevel ?? 'NOTICE',
  ];
  if (input.cacheDir !== undefined) args.push('--cache-dir', input.cacheDir);
  args.push(...(input.extraArgs ?? []));
  return args;
}

/**
 * Extract the rc base URL from an rclone startup log line.
 *
 * Matches both the plain-text form and `--use-json-log`'s `{"msg":"Serving remote control on …"}`.
 * Returns `null` for any line that is not the serving notice, and — defence in depth — also for a
 * URL whose host is not loopback, so a spoofed line in the child's output can never redirect our
 * rc client somewhere else.
 */
export function parseRcServingUrl(line: string): string | null {
  const match = /Serving remote control on\s+(https?:\/\/[^\s"\\]+)/i.exec(line);
  const raw = match?.[1];
  if (raw === undefined) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host !== '127.0.0.1' && host !== '::1') return null;
  return url.origin;
}

export interface RcloneDaemonOptions {
  /** Path to the rclone binary. Default `'rclone'` (resolved via PATH). */
  binary?: string;
  /** Loopback bind address. Default `'127.0.0.1'`. */
  host?: string;
  /** `0` (default) = OS-chosen ephemeral port. */
  port?: number;
  /** Remote definitions to inject as `RCLONE_CONFIG_*`. */
  remotes?: Record<string, RcloneRemoteDef>;
  logLevel?: RcLogLevel;
  cacheDir?: string;
  extraArgs?: string[];
  /** How long to wait for rclone to print its serving URL. Default 15_000. */
  startTimeoutMs?: number;
  /** Default per-rc-call timeout. Default 60_000. */
  requestTimeoutMs?: number;
  /** Health-check interval (a `core/version` call). Default 10_000. */
  healthCheckIntervalMs?: number;
  /** SIGTERM → SIGKILL grace on stop. Default 5_000. */
  stopGraceMs?: number;
  /** Environment to inherit from (minus every `RCLONE_*`). Default `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
}

export interface RcloneDaemonEvents {
  ready: [{ url: string }];
  log: [ProcessLogLine];
  exit: [{ code: number | null; signal: NodeJS.Signals | null; expected: boolean }];
  'crash-loop': [{ failures: number; windowMs: number }];
  /** Emitted before a restart, listing the jobs that were stopped so they can be resumed. */
  draining: [{ jobids: number[] }];
}

export class RcloneDaemon extends EventEmitter<RcloneDaemonEvents> {
  readonly #opts: Required<
    Pick<
      RcloneDaemonOptions,
      | 'binary'
      | 'host'
      | 'port'
      | 'logLevel'
      | 'startTimeoutMs'
      | 'requestTimeoutMs'
      | 'healthCheckIntervalMs'
      | 'stopGraceMs'
    >
  > & {
    cacheDir: string | undefined;
    extraArgs: string[];
    baseEnv: NodeJS.ProcessEnv;
  };

  /** `RCLONE_CONFIG_*` map for the *next* spawn. Never logged. */
  #remoteEnv: Record<string, string>;

  #proc: SupervisedProcess | null = null;
  #client: RcClient | null = null;
  #url: string | null = null;
  #stopping: Promise<void> | null = null;
  #readyWaiters: { resolve: (url: string) => void; reject: (err: Error) => void }[] = [];

  constructor(options: RcloneDaemonOptions = {}) {
    super();
    this.#opts = {
      binary: options.binary ?? 'rclone',
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 0,
      logLevel: options.logLevel ?? 'NOTICE',
      startTimeoutMs: options.startTimeoutMs ?? 15_000,
      requestTimeoutMs: options.requestTimeoutMs ?? 60_000,
      healthCheckIntervalMs: options.healthCheckIntervalMs ?? 10_000,
      stopGraceMs: options.stopGraceMs ?? 5_000,
      cacheDir: options.cacheDir,
      extraArgs: [...(options.extraArgs ?? [])],
      baseEnv: options.baseEnv ?? process.env,
    };
    assertLoopbackHost(this.#opts.host);
    this.#remoteEnv = buildRemoteEnv(options.remotes ?? {});
  }

  /** The rc base URL, once rclone has reported it. */
  get url(): string | null {
    return this.#url;
  }

  /** Typed rc client, or `null` before the daemon is ready. */
  get client(): RcClient | null {
    return this.#client;
  }

  get isRunning(): boolean {
    return this.#proc?.isRunning === true && this.#client !== null;
  }

  /** The underlying supervisor — exposed for status reporting, not for lifecycle control. */
  get process(): SupervisedProcess | null {
    return this.#proc;
  }

  /** Never renders the env or credentials. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `RcloneDaemon { url: ${JSON.stringify(this.#url)}, running: ${String(this.isRunning)} }`;
  }

  /** Replace the remote definitions used by the *next* spawn. Does not affect a running rclone. */
  setRemotes(remotes: Record<string, RcloneRemoteDef>): void {
    this.#remoteEnv = buildRemoteEnv(remotes);
  }

  /** Spawn rclone and resolve once its rc API answers `core/version`. */
  async start(): Promise<void> {
    if (this.#proc) {
      if (this.#url !== null) return;
      await this.#awaitReady();
      return;
    }
    this.#proc = this.#buildProcess();
    const ready = this.#awaitReady();
    try {
      await this.#proc.start();
    } catch (err) {
      this.#rejectReady(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    await ready;
  }

  /** Stop rclone. Idempotent; safe to call concurrently with itself. */
  async stop(): Promise<void> {
    if (this.#stopping !== null) return this.#stopping;
    const proc = this.#proc;
    if (proc === null) {
      this.#client = null;
      this.#url = null;
      return;
    }
    this.#stopping = (async () => {
      this.#rejectReady(new Error('rclone rcd stopped before it became ready'));
      try {
        await proc.stop({ timeoutMs: this.#opts.stopGraceMs });
      } finally {
        // Drop the handles only once the child is actually gone. Nulling `#proc` *before* awaiting
        // termination let a concurrent `stop()` see `#proc === null` and resolve immediately — while
        // the process was still alive — and let a concurrent `restartWithEnv()` respawn rclone after
        // a shutdown believed it stopped, orphaning an rcd that holds env-injected vault passwords.
        if (this.#proc === proc) {
          this.#proc = null;
          this.#client = null;
          this.#url = null;
        }
      }
    })();
    try {
      await this.#stopping;
    } finally {
      this.#stopping = null;
    }
  }

  /**
   * Replace rclone's environment — the unlock/lock path.
   *
   * rclone reads `RCLONE_CONFIG_*` once at exec, so a newly-unlocked vault only becomes visible
   * after a restart. In-flight jobs are stopped first and reported through the `draining` event,
   * so the sync engine can mark those pairs cancelled and re-queue them, instead of polling a
   * `jobid` that no longer exists (job ids restart at 1 on every rcd launch — `executeId` is what
   * distinguishes one instance's jobs from the next's).
   *
   * @param newEnv the `RCLONE_CONFIG_*` map from {@link buildRemoteEnv}
   */
  async restartWithEnv(newEnv: Record<string, string>): Promise<void> {
    await this.#drainJobs();
    this.#remoteEnv = { ...newEnv };
    await this.stop();
    await this.start();
  }

  /** Convenience wrapper over {@link restartWithEnv} taking remote definitions. */
  async restartWithRemotes(remotes: Record<string, RcloneRemoteDef>): Promise<void> {
    await this.restartWithEnv(buildRemoteEnv(remotes));
  }

  /** Best-effort `job/stop` for everything still running. Never throws. */
  async #drainJobs(): Promise<void> {
    const client = this.#client;
    if (!client) return;
    let jobids: number[] = [];
    try {
      jobids = (await client.jobList()).runningIds;
    } catch {
      return; // rclone is already unreachable; nothing to drain
    }
    if (jobids.length > 0) this.emit('draining', { jobids });
    await Promise.all(
      jobids.map(async (id) => {
        try {
          await client.jobStop(id);
        } catch {
          /* the job may have finished between listing and stopping */
        }
      }),
    );
  }

  #buildProcess(): SupervisedProcess {
    // Fresh rc credentials on every launch: they only ever live in this process's memory and in
    // the child's environment, and they die with the child.
    const rcUser = `ss_${randomBytes(9).toString('base64url')}`;
    const rcPass = randomBytes(24).toString('base64url');

    const env = buildRcloneEnv(
      this.#remoteEnv,
      { RCLONE_RC_USER: rcUser, RCLONE_RC_PASS: rcPass },
      this.#opts.baseEnv,
    );

    const proc = new SupervisedProcess({
      name: 'rclone rcd',
      command: this.#opts.binary,
      args: buildRcdArgs({
        host: this.#opts.host,
        port: this.#opts.port,
        logLevel: this.#opts.logLevel,
        ...(this.#opts.cacheDir !== undefined ? { cacheDir: this.#opts.cacheDir } : {}),
        extraArgs: this.#opts.extraArgs,
      }),
      env,
      healthCheckIntervalMs: this.#opts.healthCheckIntervalMs,
      // Same reason as the desktop's daemon supervisor: slow to report its address is not wedged.
      startupBudgetMs: 60_000,
      stopGraceMs: this.#opts.stopGraceMs,
      healthCheck: async () => {
        const client = this.#client;
        if (!client) return false;
        try {
          await client.version();
          return true;
        } catch {
          return false;
        }
      },
    });

    proc.on('log', (entry) => {
      // The rc URL is only discoverable from this line. With port 0 it changes on every restart,
      // including supervisor-driven ones, so this must run for every spawn — not just the first.
      const url = parseRcServingUrl(entry.line);
      if (url !== null) this.#onServingUrl(url, rcUser, rcPass);
      this.emit('log', entry);
    });
    proc.on('exit', (info) => {
      this.#client = null;
      this.#url = null;
      this.emit('exit', {
        code: info.code,
        signal: info.signal,
        expected: info.expected,
      });
    });
    proc.on('crash-loop', (info) => {
      this.#rejectReady(new Error('rclone rcd entered a crash loop'));
      this.emit('crash-loop', info);
    });

    return proc;
  }

  #onServingUrl(url: string, user: string, pass: string): void {
    this.#url = url;
    this.#client = new RcClient({
      url,
      user,
      pass,
      timeoutMs: this.#opts.requestTimeoutMs,
    });
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const waiter of waiters) waiter.resolve(url);
    this.emit('ready', { url });
  }

  #awaitReady(): Promise<string> {
    if (this.#url !== null) return Promise.resolve(this.#url);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#readyWaiters = this.#readyWaiters.filter((w) => w.resolve !== wrappedResolve);
        reject(
          new Error(
            `rclone rcd did not report its rc address within ${String(this.#opts.startTimeoutMs)}ms`,
          ),
        );
      }, this.#opts.startTimeoutMs);
      timer.unref?.();
      const wrappedResolve = (url: string): void => {
        clearTimeout(timer);
        resolve(url);
      };
      const wrappedReject = (err: Error): void => {
        clearTimeout(timer);
        reject(err);
      };
      this.#readyWaiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  #rejectReady(err: Error): void {
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const waiter of waiters) waiter.reject(err);
  }
}
