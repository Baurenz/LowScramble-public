/**
 * Child-process supervision for long-lived external tools (the `scramble-cli webdav` bridge, the
 * `rclone rcd` daemon).
 *
 *  - spawn with piped stdout/stderr; line-buffered log capture in a **bounded** ring buffer.
 *  - optional health check on an interval; unhealthy => restart through the normal backoff path.
 *  - exponential backoff with jitter and a crash-loop breaker (manual reset).
 *  - reliable kill-tree on both POSIX (negated pid => process group) and Windows (`taskkill /T /F`).
 *
 * **The single most important property of this class is that it never leaves an orphaned child.**
 * Everything else is negotiable; that is not. An orphaned `rclone rcd` keeps a loopback rc port
 * open with a live basic-auth credential and, worse, keeps env-injected vault crypt passwords
 * resident in a process we no longer control.
 *
 * ## Deliberate design notes
 *
 * - **No `'error'` event.** Node's `EventEmitter` *throws* on an unhandled `'error'` event, which
 *   would turn a transient spawn failure inside a background restart into a process-wide crash of
 *   the daemon. Failures surface as a rejected `start()` promise and/or an `'exit'` + `'restart'`
 *   event pair instead.
 * - **`options.env` REPLACES the child environment; it is never merged with `process.env`, never
 *   logged, never emitted, and never included in `util.inspect` output.** It carries
 *   `RCLONE_CONFIG_<REMOTE>_PASSWORD` values (obscured vault passwords). Callers that want
 *   inheritance must pass an explicit merge.
 * - **`args` are not logged either** — some tools only accept credentials on argv.
 */

import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';

/** Which pipe a captured log line came from. */
export type ProcessStream = 'stdout' | 'stderr';

/** One captured line. Never contains the child's env or argv — only what the child printed. */
export interface ProcessLogLine {
  /** `Date.now()` when the line was completed. */
  at: number;
  stream: ProcessStream;
  line: string;
  /** True when the line exceeded `logLineMaxChars` and was cut. */
  truncated: boolean;
}

export type SupervisedProcessState =
  | 'stopped' //     no child, no restart pending
  | 'starting' //    spawn issued, not yet confirmed
  | 'running' //     child alive
  | 'stopping' //    an explicit stop() is in progress
  | 'backoff' //     child dead, restart timer pending
  | 'crash-loop'; // breaker tripped; restarts disabled until resetCrashLoop()

export type RestartReason = 'exit' | 'unhealthy' | 'manual';

export interface SupervisedProcessEvents {
  start: [{ pid: number; attempt: number }];
  exit: [
    {
      pid: number;
      code: number | null;
      signal: NodeJS.Signals | null;
      /** True when the exit was caused by an explicit `stop()`/`restart()`. */
      expected: boolean;
    },
  ];
  log: [ProcessLogLine];
  healthy: [];
  unhealthy: [{ reason: string }];
  restart: [{ attempt: number; delayMs: number; reason: RestartReason }];
  'crash-loop': [{ failures: number; windowMs: number }];
  state: [SupervisedProcessState];
}

export interface SupervisedProcessOptions {
  command: string;
  /** Never logged — may carry credentials. */
  args: string[];
  /**
   * Complete environment for the child. **Replaces** `process.env` rather than merging, and is
   * never logged. Omit to inherit the parent environment verbatim.
   */
  env?: Record<string, string>;
  cwd?: string;
  /** Human-readable label used in error messages only. */
  name?: string;

  /** Called periodically once the process is running; resolve `true` when healthy. */
  healthCheck?: () => Promise<boolean>;
  /** Interval between health checks. `0` disables health checking. Default 10_000. */
  healthCheckIntervalMs?: number;
  /** Delay after a successful spawn before the first health check. Default 2_000. */
  healthCheckGraceMs?: number;
  /** Consecutive failed health checks before a restart is triggered. Default 2. */
  unhealthyThreshold?: number;
  /**
   * How long a fresh child may take to answer its FIRST health check. Until it has been healthy
   * once, failed probes inside this window are not counted: "still starting" is not "wedged", and
   * killing a slow starter only makes the next start slower. Default 0 (count from the start).
   */
  startupBudgetMs?: number;

  /** First restart delay. Default 500. */
  initialBackoffMs?: number;
  /** Restart backoff ceiling (ms). Default 30_000. */
  maxBackoffMs?: number;
  /** Jitter fraction applied to each delay, 0..1. Default 0.3. */
  backoffJitter?: number;
  /** Injectable RNG for the jitter — tests pass a constant. Default `Math.random`. */
  random?: () => number;

  /** Failures within `crashLoopWindowMs` before the breaker trips. Default 5. */
  crashLoopThreshold?: number;
  /** Sliding window for the crash-loop breaker. Default 60_000. */
  crashLoopWindowMs?: number;
  /** Uptime after which the backoff attempt counter resets to zero. Default 10_000. */
  stableAfterMs?: number;

  /** SIGTERM → SIGKILL grace period used by `stop()` when no `timeoutMs` is given. Default 5_000. */
  stopGraceMs?: number;
  /** Ring-buffer capacity in lines. Default 500. */
  logBufferLines?: number;
  /** Longest captured line before truncation. Default 4_000. */
  logLineMaxChars?: number;
}

interface ResolvedOptions {
  command: string;
  args: string[];
  env: Record<string, string> | undefined;
  cwd: string | undefined;
  name: string;
  healthCheck: (() => Promise<boolean>) | undefined;
  healthCheckIntervalMs: number;
  healthCheckGraceMs: number;
  unhealthyThreshold: number;
  startupBudgetMs: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  backoffJitter: number;
  random: () => number;
  crashLoopThreshold: number;
  crashLoopWindowMs: number;
  stableAfterMs: number;
  stopGraceMs: number;
  logBufferLines: number;
  logLineMaxChars: number;
}

/**
 * Exponential backoff with symmetric jitter — pure and injectable, so the growth curve is testable
 * without waiting on real timers.
 *
 * `attempt` is 1-based: attempt 1 => `initialMs`, attempt 2 => `2 * initialMs`, … clamped to
 * `maxMs`. The jitter multiplier lands in `[1 - jitter, 1 + jitter]`; the result is clamped into
 * `[0, maxMs]` so a jittered delay can never exceed the declared ceiling.
 */
export function backoffDelayMs(
  attempt: number,
  opts: { initialMs: number; maxMs: number; jitter: number },
  random: () => number = Math.random,
): number {
  const n = Math.max(1, Math.floor(attempt));
  // 2 ** (n - 1) overflows to Infinity for large n; Math.min collapses that to maxMs safely.
  const base = Math.min(opts.maxMs, opts.initialMs * 2 ** (n - 1));
  const factor = 1 + opts.jitter * (random() * 2 - 1);
  return Math.max(0, Math.min(opts.maxMs, Math.round(base * factor)));
}

const IS_WINDOWS = process.platform === 'win32';

/**
 * `taskkill` argv for the whole tree — **always with `/F`**, for both SIGTERM and SIGKILL.
 *
 * The supervised children (`rclone rcd`, `scramble-cli webdav`) are windowless console processes
 * (`windowsHide: true`, no `detached`). `taskkill` without `/F` asks for a *graceful* stop by
 * posting `WM_CLOSE` to the target's top-level windows — which these processes do not have — so it
 * cannot terminate them and returns "can only be terminated forcefully". Omitting `/F` on the
 * SIGTERM path therefore never worked; it only wasted the entire `stopGraceMs` on every stop/restart
 * before the SIGKILL escalation. There is no graceful stop for a windowless console child on
 * Windows, so terminate the tree forcefully for both signals.
 */
export function windowsTaskkillArgs(pid: number): string[] {
  return ['/pid', String(pid), '/T', '/F'];
}

export class SupervisedProcess extends EventEmitter<SupervisedProcessEvents> {
  readonly #opts: ResolvedOptions;

  #child: ChildProcess | null = null;
  #childPid: number | null = null;
  #detached = false;
  #state: SupervisedProcessState = 'stopped';

  /**
   * True whenever no child *should* be running. Set by `stop()`, cleared by `start()`. Every
   * asynchronous continuation (health check, restart timer, exit handler) re-reads this before
   * acting — that is what makes "an explicit stop always beats a health-check restart" true.
   */
  #explicitStop = true;
  #stopPromise: Promise<void> | null = null;

  /**
   * Incremented on every spawn attempt. Async continuations capture a generation; if it no longer
   * matches, they belong to a child we have already replaced and must do nothing.
   */
  #generation = 0;

  #restartTimer: NodeJS.Timeout | null = null;
  #healthGraceTimer: NodeJS.Timeout | null = null;
  #healthTimer: NodeJS.Timeout | null = null;
  #stableTimer: NodeJS.Timeout | null = null;
  #healthInFlight = false;
  #consecutiveUnhealthy = 0;
  /** Has the CURRENT child ever passed a health check? Decides whether `startupBudgetMs` applies. */
  #everHealthy = false;
  #spawnedAt = 0;

  /**
   * Set when *we* killed a wedged child, so the resulting `'exit'` is attributed to the health
   * check rather than reported as a spontaneous crash. The daemon's `DaemonStatus.issues` needs
   * that distinction — "rclone crashed" and "rclone stopped answering and we replaced it" call
   * for different messages, and the exit handler cannot tell them apart on its own.
   */
  #pendingRestartReason: RestartReason | null = null;

  #attempt = 0;
  #failures: number[] = [];

  #logs: ProcessLogLine[] = [];
  #partial: Record<ProcessStream, string> = { stdout: '', stderr: '' };

  constructor(options: SupervisedProcessOptions) {
    super();
    this.#opts = {
      command: options.command,
      args: [...options.args],
      env: options.env ? { ...options.env } : undefined,
      cwd: options.cwd,
      name: options.name ?? options.command,
      healthCheck: options.healthCheck,
      healthCheckIntervalMs: options.healthCheckIntervalMs ?? 10_000,
      healthCheckGraceMs: options.healthCheckGraceMs ?? 2_000,
      unhealthyThreshold: Math.max(1, options.unhealthyThreshold ?? 2),
      startupBudgetMs: options.startupBudgetMs ?? 0,
      initialBackoffMs: options.initialBackoffMs ?? 500,
      maxBackoffMs: options.maxBackoffMs ?? 30_000,
      backoffJitter: options.backoffJitter ?? 0.3,
      random: options.random ?? Math.random,
      crashLoopThreshold: Math.max(1, options.crashLoopThreshold ?? 5),
      crashLoopWindowMs: options.crashLoopWindowMs ?? 60_000,
      stableAfterMs: options.stableAfterMs ?? 10_000,
      stopGraceMs: options.stopGraceMs ?? 5_000,
      logBufferLines: Math.max(1, options.logBufferLines ?? 500),
      logLineMaxChars: Math.max(80, options.logLineMaxChars ?? 4_000),
    };
  }

  // ── introspection ──────────────────────────────────────────────────────────

  get state(): SupervisedProcessState {
    return this.#state;
  }

  get pid(): number | null {
    return this.#child ? this.#childPid : null;
  }

  get isRunning(): boolean {
    return this.#state === 'running';
  }

  /** Failures still inside the crash-loop window. */
  get failureCount(): number {
    this.#pruneFailures();
    return this.#failures.length;
  }

  /** Snapshot of the bounded log ring buffer, oldest first. */
  logs(): ProcessLogLine[] {
    return [...this.#logs];
  }

  clearLogs(): void {
    this.#logs = [];
  }

  /**
   * Keeps `console.log(sup)` / `util.inspect` from ever printing `env` or `args`. Without this, a
   * debug line anywhere in the daemon could dump obscured vault passwords into a log file.
   */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `SupervisedProcess { name: ${JSON.stringify(this.#opts.name)}, state: ${JSON.stringify(
      this.#state,
    )}, pid: ${String(this.pid)} }`;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  /**
   * Spawn the child. Resolves once the OS has confirmed the spawn (Node's `'spawn'` event), NOT
   * once it is healthy — callers needing readiness should await their own signal.
   *
   * Idempotent: a second call while running is a no-op. Rejects if the breaker is tripped.
   */
  async start(): Promise<void> {
    if (this.#state === 'crash-loop') {
      throw new Error(
        `${this.#opts.name}: crash-loop breaker is tripped; call resetCrashLoop() before start()`,
      );
    }
    if (this.#stopPromise) await this.#stopPromise;
    this.#explicitStop = false;
    this.#clearRestartTimer();
    if (this.#child) return;
    await this.#spawnOnce();
  }

  /**
   * Terminate the child and disable restarts. Idempotent and safe to call concurrently — the
   * second caller awaits the first call's termination rather than issuing a second kill.
   *
   * A health-check-triggered restart can never win against this: `#explicitStop` is set
   * synchronously, before any `await`, and every async continuation re-checks it.
   */
  stop(opts: { timeoutMs?: number } = {}): Promise<void> {
    this.#explicitStop = true;
    this.#clearRestartTimer();
    this.#clearHealthTimers();
    this.#clearStableTimer();

    if (this.#stopPromise) return this.#stopPromise;
    if (!this.#child) {
      if (this.#state !== 'crash-loop') this.#setState('stopped');
      return Promise.resolve();
    }
    this.#setState('stopping');
    const promise = this.#terminate(opts.timeoutMs ?? this.#opts.stopGraceMs).finally(() => {
      this.#stopPromise = null;
    });
    this.#stopPromise = promise;
    return promise;
  }

  /** Explicit stop followed by a fresh start; resets the backoff attempt counter. */
  async restart(): Promise<void> {
    await this.stop();
    this.#attempt = 0;
    await this.start();
  }

  /** Clear the breaker so `start()` is allowed again. */
  resetCrashLoop(): void {
    this.#failures = [];
    this.#attempt = 0;
    this.#consecutiveUnhealthy = 0;
    if (this.#state === 'crash-loop') this.#setState('stopped');
  }

  // ── internals ──────────────────────────────────────────────────────────────

  #setState(next: SupervisedProcessState): void {
    if (this.#state === next) return;
    this.#state = next;
    this.emit('state', next);
  }

  async #spawnOnce(): Promise<void> {
    const gen = ++this.#generation;
    this.#pendingRestartReason = null;
    this.#setState('starting');

    // `detached` gives the child its own process group on POSIX (setsid), so one negated-pid
    // signal reaches every descendant. Windows has no equivalent — `taskkill /T` walks the tree
    // instead, and `detached` there would spawn a visible console window, so it stays off.
    this.#detached = !IS_WINDOWS;
    const child = spawn(this.#opts.command, this.#opts.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: this.#detached,
      windowsHide: true,
      ...(this.#opts.cwd !== undefined ? { cwd: this.#opts.cwd } : {}),
      ...(this.#opts.env !== undefined ? { env: this.#opts.env } : {}),
    });
    this.#child = child;
    this.#childPid = child.pid ?? null;

    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = (): void => {
          child.removeListener('error', onError);
          resolve();
        };
        const onError = (err: Error): void => {
          child.removeListener('spawn', onSpawn);
          reject(err);
        };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      });
    } catch (err) {
      this.#child = null;
      this.#childPid = null;
      if (gen === this.#generation) {
        const reason = err instanceof Error ? err.message : String(err);
        this.#pushLog('stderr', `spawn failed: ${reason}`);
        this.#afterUnexpectedExit('exit');
      }
      throw err instanceof Error
        ? new Error(`${this.#opts.name}: failed to spawn: ${err.message}`, { cause: err })
        : err;
    }

    // A late `'error'` (e.g. EPERM from a kill) must not become an unhandled 'error' event.
    child.on('error', (err: Error) => {
      this.#pushLog('stderr', `child error: ${err.message}`);
    });

    const pid = child.pid;
    if (pid === undefined) {
      // Should be unreachable after a successful 'spawn'. But a pid-less child cannot be
      // kill-treed, and silently supervising something we cannot reap is exactly the failure mode
      // this class exists to prevent — so refuse rather than pretend.
      this.#child = null;
      throw new Error(`${this.#opts.name}: spawned without a pid; refusing to supervise`);
    }
    this.#childPid = pid;

    if (child.stdout) this.#attachStream(child.stdout, 'stdout');
    if (child.stderr) this.#attachStream(child.stderr, 'stderr');

    child.once('exit', (code, signal) => this.#onExit(gen, pid, code, signal));

    this.#setState('running');
    this.#consecutiveUnhealthy = 0;
    this.#everHealthy = false;
    this.#spawnedAt = Date.now();
    this.emit('start', { pid, attempt: this.#attempt });

    this.#armStableTimer(gen);
    this.#armHealthChecks(gen);
  }

  #onExit(gen: number, pid: number, code: number | null, signal: NodeJS.Signals | null): void {
    if (gen !== this.#generation) return; // belongs to a child we already replaced
    this.#flushPartial();
    this.#clearHealthTimers();
    this.#clearStableTimer();
    this.#child = null;
    const expected = this.#explicitStop;
    const reason = this.#pendingRestartReason ?? 'exit';
    this.#pendingRestartReason = null;
    this.emit('exit', { pid, code, signal, expected });
    if (expected) {
      this.#setState('stopped');
      return;
    }
    this.#afterUnexpectedExit(reason);
  }

  /** Common tail for "the child died and we did not ask it to": breaker, then backoff restart. */
  #afterUnexpectedExit(reason: RestartReason): void {
    if (this.#explicitStop) {
      this.#setState('stopped');
      return;
    }
    if (!this.#recordFailure()) return; // breaker tripped; state already 'crash-loop'
    this.#attempt += 1;
    const delayMs = backoffDelayMs(
      this.#attempt,
      {
        initialMs: this.#opts.initialBackoffMs,
        maxMs: this.#opts.maxBackoffMs,
        jitter: this.#opts.backoffJitter,
      },
      this.#opts.random,
    );
    this.#setState('backoff');
    this.emit('restart', { attempt: this.#attempt, delayMs, reason });
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (this.#explicitStop || this.#state === 'crash-loop') return;
      void this.#spawnOnce().catch(() => {
        /* #spawnOnce already recorded the failure and re-armed the backoff */
      });
    }, delayMs);
  }

  /** @returns false when the crash-loop breaker tripped (caller must not restart). */
  #recordFailure(): boolean {
    this.#failures.push(Date.now());
    this.#pruneFailures();
    if (this.#failures.length >= this.#opts.crashLoopThreshold) {
      this.#setState('crash-loop');
      this.emit('crash-loop', {
        failures: this.#failures.length,
        windowMs: this.#opts.crashLoopWindowMs,
      });
      return false;
    }
    return true;
  }

  #pruneFailures(): void {
    const cutoff = Date.now() - this.#opts.crashLoopWindowMs;
    this.#failures = this.#failures.filter((t) => t >= cutoff);
  }

  // ── health checking ────────────────────────────────────────────────────────

  #armHealthChecks(gen: number): void {
    const { healthCheck, healthCheckIntervalMs, healthCheckGraceMs } = this.#opts;
    if (!healthCheck || healthCheckIntervalMs <= 0) return;
    this.#healthGraceTimer = setTimeout(() => {
      this.#healthGraceTimer = null;
      if (gen !== this.#generation || this.#explicitStop) return;
      void this.#runHealthCheck(gen);
      this.#healthTimer = setInterval(() => {
        void this.#runHealthCheck(gen);
      }, healthCheckIntervalMs);
    }, healthCheckGraceMs);
  }

  async #runHealthCheck(gen: number): Promise<void> {
    const healthCheck = this.#opts.healthCheck;
    if (!healthCheck) return;
    if (this.#healthInFlight) return; // never overlap probes
    if (gen !== this.#generation || this.#explicitStop || this.#state !== 'running') return;

    this.#healthInFlight = true;
    let ok = false;
    let reason = 'health check returned false';
    try {
      ok = await healthCheck();
    } catch (err) {
      ok = false;
      reason = err instanceof Error ? err.message : String(err);
    } finally {
      this.#healthInFlight = false;
    }

    // THE race guard. The `await` above yields; stop()/restart() may have run in the meantime.
    // An explicit stop always wins, and a probe belonging to a previous child is discarded.
    if (gen !== this.#generation || this.#explicitStop || this.#state !== 'running') return;

    if (ok) {
      this.#everHealthy = true;
      this.#consecutiveUnhealthy = 0;
      this.#attempt = 0;
      this.emit('healthy');
      return;
    }
    if (!this.#everHealthy && Date.now() - this.#spawnedAt < this.#opts.startupBudgetMs) return;
    this.#consecutiveUnhealthy += 1;
    this.emit('unhealthy', { reason });
    if (this.#consecutiveUnhealthy < this.#opts.unhealthyThreshold) return;
    this.#consecutiveUnhealthy = 0;
    void this.#restartUnhealthy(gen);
  }

  /**
   * Kill the tree WITHOUT setting `#explicitStop`, so the exit handler routes the restart through
   * the same backoff + crash-loop machinery as a spontaneous crash. A wedged process that never
   * becomes healthy therefore trips the breaker instead of restarting forever.
   */
  async #restartUnhealthy(gen: number): Promise<void> {
    if (gen !== this.#generation || this.#explicitStop) return;
    this.#clearHealthTimers();
    this.#pendingRestartReason = 'unhealthy';
    try {
      await this.#terminate(this.#opts.stopGraceMs, 'unhealthy');
    } catch {
      /* #terminate already logged; the exit handler drives the restart */
    }
  }

  /**
   * Best-effort **synchronous** SIGKILL of the child tree.
   *
   * For a `process.on('exit')` last resort only: an exit handler runs synchronously, so the async
   * `stop()` path cannot help there. A no-op when there is no live child, so it is safe to call on
   * every exit (after an orderly `stop()` the child is already gone). This is what stops a
   * `process.exit()` backstop — a shutdown timeout, or a second Ctrl-C — from leaving `rclone rcd`
   * running with env-injected vault passwords in a process nobody owns.
   */
  killTreeSync(): void {
    const pid = this.#childPid;
    if (this.#child === null || pid === null || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      return;
    }
    try {
      if (IS_WINDOWS) {
        spawnSync('taskkill', windowsTaskkillArgs(pid), { windowsHide: true });
      } else {
        process.kill(this.#detached ? -pid : pid, 'SIGKILL');
      }
    } catch {
      /* already gone / not permitted — best effort */
    }
  }

  // ── termination / kill-tree ────────────────────────────────────────────────

  async #terminate(timeoutMs: number, reason: RestartReason = 'manual'): Promise<void> {
    const child = this.#child;
    if (!child) return;
    const pid = this.#childPid;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
    });

    if (pid !== null) this.#signalTree(pid, 'SIGTERM');
    if (await raceWithTimeout(exited, Math.max(0, timeoutMs))) {
      if (reason === 'unhealthy') this.#pushLog('stderr', 'restarting after failed health check');
      return;
    }

    // Grace period expired — escalate. On POSIX this is SIGKILL to the whole process group, which
    // the kernel cannot refuse; on Windows `taskkill /T /F` terminates the tree.
    this.#pushLog('stderr', `did not exit within ${timeoutMs}ms; escalating to SIGKILL`);
    if (pid !== null) this.#signalTree(pid, 'SIGKILL');
    if (await raceWithTimeout(exited, 10_000)) return;
    throw new Error(
      `${this.#opts.name}: pid ${String(pid)} survived SIGKILL — possible orphaned process`,
    );
  }

  /**
   * Signal the child *and every descendant*.
   *
   * POSIX: the child was spawned `detached`, i.e. `setsid()`, so its pid is its process-group id
   * and `kill(-pid)` reaches the whole group. **`-pid` is only ever used when we actually spawned
   * detached** — in the non-detached case a negated pid would hit the *supervisor's own* group and
   * kill the daemon (and, in tests, the test runner) instead of the child.
   */
  #signalTree(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;

    if (IS_WINDOWS) {
      execFile('taskkill', windowsTaskkillArgs(pid), () => {
        /* best effort: an already-exited pid yields a non-zero exit we do not care about */
      });
      return;
    }

    const target = this.#detached ? -pid : pid;
    try {
      process.kill(target, signal);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return; // already gone
      // EPERM: the group is not ours (setsid did not take effect). Fall back to the bare pid —
      // weaker than a group kill, but far better than signalling an unrelated group.
      try {
        process.kill(pid, signal);
      } catch {
        /* gone */
      }
    }
  }

  // ── log capture ────────────────────────────────────────────────────────────

  #attachStream(stream: Readable, name: ProcessStream): void {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => this.#ingest(name, chunk));
    stream.on('error', () => {
      /* the pipe broke; the exit handler covers the rest */
    });
  }

  #ingest(name: ProcessStream, chunk: string): void {
    let buf = this.#partial[name] + chunk;
    let idx = buf.indexOf('\n');
    while (idx >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      this.#pushLog(name, raw.endsWith('\r') ? raw.slice(0, -1) : raw);
      idx = buf.indexOf('\n');
    }
    // A child that never emits a newline must not grow the residual buffer without bound.
    if (buf.length > this.#opts.logLineMaxChars) {
      this.#pushLog(name, buf.slice(0, this.#opts.logLineMaxChars), true);
      buf = '';
    }
    this.#partial[name] = buf;
  }

  #flushPartial(): void {
    for (const name of ['stdout', 'stderr'] as const) {
      const rest = this.#partial[name];
      this.#partial[name] = '';
      if (rest.length > 0) this.#pushLog(name, rest);
    }
  }

  #pushLog(stream: ProcessStream, line: string, forcedTruncation = false): void {
    const truncated = forcedTruncation || line.length > this.#opts.logLineMaxChars;
    const entry: ProcessLogLine = {
      at: Date.now(),
      stream,
      line: truncated ? line.slice(0, this.#opts.logLineMaxChars) : line,
      truncated,
    };
    this.#logs.push(entry);
    while (this.#logs.length > this.#opts.logBufferLines) this.#logs.shift();
    this.emit('log', entry);
  }

  // ── timers ─────────────────────────────────────────────────────────────────

  #armStableTimer(gen: number): void {
    this.#stableTimer = setTimeout(() => {
      this.#stableTimer = null;
      if (gen !== this.#generation) return;
      this.#attempt = 0;
    }, this.#opts.stableAfterMs);
    this.#stableTimer.unref?.();
  }

  #clearStableTimer(): void {
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#stableTimer = null;
  }

  #clearRestartTimer(): void {
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
  }

  #clearHealthTimers(): void {
    if (this.#healthGraceTimer) clearTimeout(this.#healthGraceTimer);
    this.#healthGraceTimer = null;
    if (this.#healthTimer) clearInterval(this.#healthTimer);
    this.#healthTimer = null;
  }
}

/** @returns true if `promise` settled before `ms` elapsed. */
async function raceWithTimeout(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
