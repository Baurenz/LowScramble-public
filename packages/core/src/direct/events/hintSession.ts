/**
 * The remote edge: ONE long-lived outbound ssh session per pair running `<command> wait <topic>`.
 *
 * Protocol on stdout, one line each:
 *   `hint <seq>` — sent once on connect with the current sequence number, then on every publish;
 *   `ping`       — keep-alive, about every 20 s.
 *
 * Rules (see the vault note `features/Event-Triggered-Sync.md`):
 *  - The FIRST valid line after every (re)connect always triggers a reconcile — hints may have been
 *    published while we were away, and the sequence number alone cannot prove otherwise.
 *  - Every later `hint` line triggers a (debounced) reconcile.
 *  - No valid line for `silenceMs` (60 s) → kill and reconnect: the session is half-dead.
 *  - Child exit/error → reconnect after capped exponential backoff with jitter (1 s … 5 min).
 *    The backoff resets ONLY after a session that produced a valid line AND stayed up `stableMs` —
 *    never on spawn: a missing remote program exits 127 right after a successful connect, and
 *    resetting on spawn would turn that into a once-a-second loop.
 *  - Never more than one child: a new one is spawned only after the previous one is gone.
 */

import { Backoff, type EventClock, type TimerHandle } from './timing.js';
import { SPAWN_OPTIONS, TailBuffer, type ChildLike, type SpawnFn } from './ssh.js';

const HINT_LINE_RE = /^hint (\d{1,20})$/;
/** A line longer than this is not our protocol. */
const MAX_LINE_CHARS = 256;

export type HintSessionState = 'stopped' | 'connecting' | 'connected' | 'waiting';

export interface HintSessionOptions {
  binary: string;
  args: readonly string[];
  spawn: SpawnFn;
  clock: EventClock;
  backoff?: Backoff;
  /** Default 60 s. */
  silenceMs?: number;
  /** Default 60 s. */
  stableMs?: number;
  /** How long to wait for a killed child's exit before giving up on it. Default 5 s. */
  killGraceMs?: number;
  /** `first` = the first valid line of a session (always counts); `hint` = a later publish. */
  onHint: (kind: 'first' | 'hint', seq: string | undefined) => void;
  onStateChange?: (state: HintSessionState, detail?: string) => void;
  /** A session ended; `retryInMs` is when the next one starts. */
  onSessionEnd?: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    reason: string;
    stderr: string[];
    retryInMs: number;
  }) => void;
}

export class HintSession {
  readonly #opts: HintSessionOptions;
  readonly #backoff: Backoff;
  readonly #silenceMs: number;
  readonly #stableMs: number;
  readonly #killGraceMs: number;
  #state: HintSessionState = 'stopped';
  #child: ChildLike | undefined;
  #childEnded = true;
  #sawLine = false;
  #spawnedAt = 0;
  #buffer = '';
  #stderr = new TailBuffer(6);
  #endReason: string | undefined;
  #silenceTimer: TimerHandle | undefined;
  #killTimer: TimerHandle | undefined;
  #reconnectTimer: TimerHandle | undefined;
  #spawnCount = 0;
  #lastAliveAt: number | undefined;

  constructor(options: HintSessionOptions) {
    this.#opts = options;
    this.#backoff = options.backoff ?? new Backoff();
    this.#silenceMs = options.silenceMs ?? 60_000;
    this.#stableMs = options.stableMs ?? 60_000;
    this.#killGraceMs = options.killGraceMs ?? 5_000;
  }

  get state(): HintSessionState {
    return this.#state;
  }

  /** Total children spawned — for tests and diagnostics. */
  get spawnCount(): number {
    return this.#spawnCount;
  }

  start(): void {
    if (this.#state !== 'stopped') return;
    this.#connect();
  }

  /**
   * Stop for good. Resolves once the child has actually exited (or was SIGKILLed after the grace
   * period) — a caller re-arming the same pair waits for this, so there is never a moment with two
   * ssh children for one pair.
   */
  stop(): Promise<void> {
    this.#setState('stopped');
    this.#clear('silence');
    this.#clear('kill');
    this.#clear('reconnect');
    const child = this.#child;
    const alive = child !== undefined && !this.#childEnded;
    this.#child = undefined;
    this.#childEnded = true;
    if (!alive) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      let grace: TimerHandle | undefined;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (grace !== undefined) this.#opts.clock.clearTimeout(grace);
        resolve();
      };
      child.on('exit', done);
      child.on('error', done);
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone — the grace timer settles it
      }
      grace = this.#opts.clock.setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, this.#killGraceMs);
    });
  }

  /** Clock time of the last valid protocol line (`hint`/`ping`), if any — "is the edge alive?". */
  get lastAliveAt(): number | undefined {
    return this.#lastAliveAt;
  }

  #setState(state: HintSessionState, detail?: string): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#opts.onStateChange?.(state, detail);
  }

  #clear(which: 'silence' | 'kill' | 'reconnect'): void {
    const key = which === 'silence' ? this.#silenceTimer : which === 'kill' ? this.#killTimer : this.#reconnectTimer;
    if (key !== undefined) this.#opts.clock.clearTimeout(key);
    if (which === 'silence') this.#silenceTimer = undefined;
    else if (which === 'kill') this.#killTimer = undefined;
    else this.#reconnectTimer = undefined;
  }

  #armSilence(): void {
    this.#clear('silence');
    this.#silenceTimer = this.#opts.clock.setTimeout(() => {
      this.#silenceTimer = undefined;
      this.#kill(`no line for ${String(Math.round(this.#silenceMs / 1000))} s`);
    }, this.#silenceMs);
  }

  #connect(): void {
    if (this.#child !== undefined && !this.#childEnded) return; // never two children
    this.#setState('connecting');
    this.#sawLine = false;
    this.#buffer = '';
    this.#stderr = new TailBuffer(6);
    this.#endReason = undefined;
    this.#spawnedAt = this.#opts.clock.now();
    let child: ChildLike;
    try {
      child = this.#opts.spawn(this.#opts.binary, this.#opts.args, SPAWN_OPTIONS);
    } catch (err) {
      this.#child = undefined;
      this.#childEnded = true;
      this.#scheduleReconnect(null, null, `could not start ssh: ${(err as Error).message}`);
      return;
    }
    this.#spawnCount++;
    this.#child = child;
    this.#childEnded = false;
    child.stdout?.on('data', (chunk) => this.#onData(child, chunk));
    child.stderr?.on('data', (chunk) => {
      if (this.#child === child) this.#stderr.push(chunk);
    });
    child.on('error', (err) => this.#onEnd(child, null, null, `ssh error: ${err.message}`));
    child.on('exit', (code, signal) => this.#onEnd(child, code, signal, undefined));
    this.#armSilence();
  }

  #onData(child: ChildLike, chunk: Buffer | string): void {
    if (this.#child !== child || this.#childEnded || this.#state === 'stopped') return;
    // A kill is pending: whatever it still writes must not re-arm timers or count as a hint.
    if (this.#killTimer !== undefined) return;
    this.#buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl = this.#buffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.#buffer.slice(0, nl).replace(/\r$/, '').trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      this.#onLine(line);
      if (this.#child !== child || this.#childEnded) return;
      nl = this.#buffer.indexOf('\n');
    }
    if (this.#buffer.length > MAX_LINE_CHARS) {
      this.#buffer = '';
      this.#kill('protocol error: overlong line');
    }
  }

  #onLine(line: string): void {
    const hint = HINT_LINE_RE.exec(line);
    const isPing = line === 'ping';
    if (hint === null && !isPing) return; // unknown line: not proof of life, not a hint
    this.#armSilence();
    this.#lastAliveAt = this.#opts.clock.now();
    if (!this.#sawLine) {
      this.#sawLine = true;
      this.#setState('connected');
      this.#opts.onHint('first', hint?.[1]);
      return;
    }
    if (hint !== null) this.#opts.onHint('hint', hint[1]);
  }

  #kill(reason: string): void {
    const child = this.#child;
    if (child === undefined || this.#childEnded) return;
    if (this.#killTimer !== undefined) return; // already dying — never postpone the SIGKILL
    this.#endReason = reason;
    this.#clear('silence');
    try {
      child.kill('SIGTERM');
    } catch {
      // fall through to the grace timer
    }
    this.#clear('kill');
    this.#killTimer = this.#opts.clock.setTimeout(() => {
      this.#killTimer = undefined;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      // Give up waiting for its exit; the child is abandoned, not duplicated (it was SIGKILLed).
      this.#onEnd(child, null, 'SIGKILL', `${reason} (did not exit after kill)`);
    }, this.#killGraceMs);
  }

  #onEnd(child: ChildLike, code: number | null, signal: NodeJS.Signals | null, reason: string | undefined): void {
    if (this.#child !== child || this.#childEnded) return;
    this.#childEnded = true;
    this.#child = undefined;
    this.#clear('silence');
    this.#clear('kill');
    if (this.#state === 'stopped') return;
    const lived = this.#opts.clock.now() - this.#spawnedAt;
    if (this.#sawLine && lived >= this.#stableMs) this.#backoff.reset();
    const why =
      this.#endReason ??
      reason ??
      (code !== null ? `ssh exited with code ${String(code)}` : `ssh ended by ${String(signal)}`);
    this.#scheduleReconnect(code, signal, why);
  }

  #scheduleReconnect(code: number | null, signal: NodeJS.Signals | null, reason: string): void {
    if (this.#state === 'stopped') return;
    const delay = this.#backoff.next();
    this.#setState('waiting', reason);
    this.#opts.onSessionEnd?.({ code, signal, reason, stderr: this.#stderr.lines(), retryInMs: delay });
    this.#clear('reconnect');
    this.#reconnectTimer = this.#opts.clock.setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#state !== 'stopped') this.#connect();
    }, delay);
  }
}
