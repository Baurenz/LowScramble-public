/**
 * Event-triggered sync for direct folder pairs — the orchestrator the daemon wires in.
 *
 * Owns, per pair that carries an `events` block: a {@link PairTrigger} (debounce + in-flight
 * collapse), an optional {@link LocalWatcher}, an optional {@link HintSession} and an optional
 * {@link AfterChangeThrottle}. Plus one {@link WakeDetector} for the whole device.
 *
 * Everything that touches the daemon goes through {@link DirectEventSyncPorts}, everything that
 * touches the OS (clock, `fs.watch`, `spawn`) is injected — so this whole state machine is tested
 * with fakes. A pair WITHOUT an `events` block is never seen here: behaviour exactly as before.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { watch as nodeWatch } from 'node:fs';
import type { DirectTarget } from '../types.js';
import {
  DEFAULT_HINT_COMMAND,
  isUncPath,
  watchesLocal,
  type DirectPairEvents,
} from './config.js';
import {
  AfterChangeThrottle,
  PairTrigger,
  WakeDetector,
  describeReasons,
  type EventSyncReason,
  type PairLaunchResult,
} from './coordinator.js';
import { HintSession } from './hintSession.js';
import { LocalWatcher, makeWatchIgnore, type WatchFn } from './localWatcher.js';
import { SshConfigError, buildSshArgs, resolveSshBinary, runSshCommand, type SpawnFn } from './ssh.js';
import { Backoff, systemClock, type EventClock } from './timing.js';

/** One direct pair as this module needs it. */
export interface EventPairSpec {
  targetId: string;
  pairId: string;
  localPath: string;
  /** Effective excludes (folder + destination). */
  excludes: readonly string[];
  /** Folder AND destination enabled. */
  enabled: boolean;
  events: DirectPairEvents;
}

export type EventActivityLevel = 'info' | 'warn' | 'error';

export interface DirectEventSyncPorts {
  /** Every direct pair that carries an `events` block. Re-read on every `refresh()`. */
  pairs(): EventPairSpec[];
  target(id: string): DirectTarget | undefined;
  /** Any job (ours, scheduled, manual) queued or running for the pair. */
  isBusy(pairId: string): boolean;
  /**
   * Start a run for the pair. The daemon decides whether it may (enabled, needs-resync…). Resolve
   * `'busy'` when a job for the pair turned out to be running already — never drop it silently.
   */
  launch(
    targetId: string,
    pairId: string,
    reasons: EventSyncReason[],
  ): Promise<PairLaunchResult> | PairLaunchResult;
  activity(level: EventActivityLevel, targetId: string, pairId: string, message: string): void;
  /**
   * The pair's edges went live (`true`: every configured edge works, so the scheduler may fall
   * back to the slow safety interval) or stopped being so (`false`: normal interval). The daemon
   * re-arms the pair's scheduler state on every flip so the new interval applies at once.
   */
  edgesChanged?(targetId: string, pairId: string, live: boolean): void;
}

export interface DirectEventSyncOptions {
  ports: DirectEventSyncPorts;
  clock?: EventClock;
  watch?: WatchFn;
  spawn?: SpawnFn;
  /** The ssh client; `null` = none available (hints/hook off). Omit to resolve a fixed location. */
  sshBinary?: string | null;
  platform?: NodeJS.Platform;
  random?: () => number;
  quietMs?: number;
  maxWaitMs?: number;
  silenceMs?: number;
  afterChangeTimeoutMs?: number;
  afterChangeMinIntervalMs?: number;
  wakeIntervalMs?: number;
  wakeThresholdMs?: number;
  /** Start-up reconciles are spread over 0..this, like the scheduler's jitter. Default 10 s. */
  startupSpreadMs?: number;
  /** Minimum gap between two event-launched run starts per pair. Default 30 s. */
  minLaunchGapMs?: number;
  /** A hint session counts as live this long after its last line. Default 5 min. */
  hintGraceMs?: number;
}

interface PairRuntime {
  fingerprint: string;
  spec: EventPairSpec;
  trigger: PairTrigger;
  watcher?: LocalWatcher;
  hints?: HintSession;
  afterChange?: AfterChangeThrottle;
  hintFailuresInARow: number;
  /** Last value reported through `edgesChanged`. */
  edgesLive: boolean;
}

/** Public, read-only view of one pair's event machinery — for status/diagnostics. */
export interface EventPairState {
  watching: boolean;
  hints?: 'connecting' | 'connected' | 'waiting' | 'stopped';
  pendingRerun: boolean;
}

const LOG_EVERY_NTH_FAILURE = 10;

export class DirectEventSync {
  readonly #ports: DirectEventSyncPorts;
  readonly #clock: EventClock;
  readonly #watch: WatchFn;
  readonly #spawn: SpawnFn;
  readonly #sshBinary: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #random: () => number;
  readonly #opts: DirectEventSyncOptions;
  readonly #pairs = new Map<string, PairRuntime>();
  readonly #wake: WakeDetector;
  /** A torn-down pair's hint child still exiting — its successor waits for it (one child per pair). */
  readonly #hintStops = new Map<string, Promise<void>>();
  #started = false;

  constructor(options: DirectEventSyncOptions) {
    this.#opts = options;
    this.#ports = options.ports;
    this.#clock = options.clock ?? systemClock;
    this.#watch = options.watch ?? (nodeWatch as unknown as WatchFn);
    this.#spawn = options.spawn ?? (nodeSpawn as unknown as SpawnFn);
    this.#platform = options.platform ?? process.platform;
    this.#sshBinary =
      options.sshBinary === null
        ? undefined
        : (options.sshBinary ?? resolveSshBinary(process.env, this.#platform));
    this.#random = options.random ?? Math.random;
    this.#wake = new WakeDetector({
      clock: this.#clock,
      ...(options.wakeIntervalMs !== undefined ? { intervalMs: options.wakeIntervalMs } : {}),
      ...(options.wakeThresholdMs !== undefined ? { thresholdMs: options.wakeThresholdMs } : {}),
      onWake: (gapMs) => this.#onWake(gapMs),
      // The hint grace window expires with time alone, so liveness is re-checked on every tick.
      onTick: () => {
        for (const rt of this.#pairs.values()) this.#evaluateEdges(rt);
      },
    });
  }

  get running(): boolean {
    return this.#started;
  }

  /** Arm every configured pair and reconcile each edge-carrying one once ("daemon start"). */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#wake.start();
    this.#reconcile('startup');
  }

  stop(): void {
    this.#started = false;
    this.#wake.stop();
    for (const pairId of [...this.#pairs.keys()]) this.#teardown(pairId);
  }

  /** Settings changed: restart exactly the pairs whose effective event config changed. */
  refresh(): void {
    if (!this.#started) return;
    this.#reconcile('config');
  }

  /** The daemon saw a direct job end. `changed` = at least one file transferred or deleted. */
  jobFinished(pairId: string, outcome: { ok: boolean; changed: boolean; cancelled?: boolean }): void {
    const rt = this.#pairs.get(pairId);
    if (rt === undefined) return;
    if (outcome.ok && outcome.changed) rt.afterChange?.request();
    rt.trigger.jobFinished({ ok: outcome.ok, ...(outcome.cancelled === true ? { cancelled: true } : {}) });
  }

  /**
   * True while EVERY configured edge of the pair is live: the watcher (if `watchLocal`) is armed,
   * and the hint session (if `hints`) produced a protocol line within the grace window. Only then
   * may the scheduler drop the pair to the slow safety interval — a pair whose hints are dead
   * (no pinned key, host down, program missing) keeps its normal interval, because NAS-side
   * changes would otherwise wait hours.
   */
  hasEdges(pairId: string): boolean {
    return this.#pairs.get(pairId)?.edgesLive === true;
  }

  state(pairId: string): EventPairState | undefined {
    const rt = this.#pairs.get(pairId);
    if (rt === undefined) return undefined;
    return {
      watching: rt.watcher?.armed ?? false,
      ...(rt.hints !== undefined ? { hints: rt.hints.state } : {}),
      pendingRerun: rt.trigger.dirty,
    };
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────

  #reconcile(reasonForNew: EventSyncReason): void {
    const wanted = new Map<string, EventPairSpec>();
    for (const spec of this.#ports.pairs()) {
      if (spec.enabled) wanted.set(spec.pairId, spec);
    }
    for (const pairId of [...this.#pairs.keys()]) {
      const spec = wanted.get(pairId);
      if (spec === undefined || this.#fingerprint(spec) !== this.#pairs.get(pairId)?.fingerprint) {
        this.#teardown(pairId);
      }
    }
    for (const spec of wanted.values()) {
      if (this.#pairs.has(spec.pairId)) continue;
      this.#arm(spec);
      const rt = this.#pairs.get(spec.pairId);
      // Reconcile once if anything can deliver edges at all (liveness comes later, with the first
      // hint line); an after-change-only pair has nothing to reconcile for.
      if (rt === undefined || (rt.watcher === undefined && rt.hints === undefined)) continue;
      const trigger = rt.trigger;
      // Spread the start-up reconcile like the scheduler jitters its first runs, so a daemon start
      // does not launch every event-driven pair in the same second.
      if (reasonForNew === 'startup') {
        trigger?.triggerLater(reasonForNew, Math.floor(this.#random() * (this.#opts.startupSpreadMs ?? 10_000)));
      } else {
        trigger?.trigger(reasonForNew);
      }
    }
  }

  /**
   * Everything whose change must restart a pair's machinery: its own config, and the connection
   * details of the target(s) its hint session / hook use.
   */
  #fingerprint(spec: EventPairSpec): string {
    const t = (id: string | undefined): unknown => {
      if (id === undefined) return null;
      const target = this.#ports.target(id);
      return target === undefined
        ? 'missing'
        : [target.host, target.sshUser, target.port ?? null, target.sshKeyPath, target.knownHostsFile ?? null];
    };
    return JSON.stringify([
      spec.targetId,
      spec.localPath,
      spec.excludes,
      spec.events,
      t(spec.events.hints?.targetId),
      t(spec.events.afterChange?.targetId),
    ]);
  }

  #arm(spec: EventPairSpec): void {
    const { targetId, pairId } = spec;
    const activity = (level: EventActivityLevel, message: string): void =>
      this.#ports.activity(level, targetId, pairId, message);

    const trigger = new PairTrigger({
      clock: this.#clock,
      ...(this.#opts.quietMs !== undefined ? { quietMs: this.#opts.quietMs } : {}),
      ...(this.#opts.maxWaitMs !== undefined ? { maxWaitMs: this.#opts.maxWaitMs } : {}),
      ...(this.#opts.minLaunchGapMs !== undefined ? { minLaunchGapMs: this.#opts.minLaunchGapMs } : {}),
      isBusy: () => this.#ports.isBusy(pairId),
      launch: (reasons) => this.#ports.launch(targetId, pairId, reasons),
      onError: (err) => activity('warn', `Event-triggered sync did not start: ${describeError(err)}`),
    });
    const rt: PairRuntime = {
      fingerprint: this.#fingerprint(spec),
      spec,
      trigger,
      hintFailuresInARow: 0,
      edgesLive: false,
    };
    this.#pairs.set(pairId, rt);

    // ── local edge ──
    if (spec.events.watchLocal === true) {
      if (isUncPath(spec.localPath)) {
        activity('warn', 'Local change watching is not available for a network (UNC) folder; using hints and the safety interval only.');
      } else if (watchesLocal(spec.events, spec.localPath)) {
        rt.watcher = new LocalWatcher({
          path: spec.localPath,
          watch: this.#watch,
          clock: this.#clock,
          backoff: new Backoff({ random: this.#random }),
          ignore: makeWatchIgnore(spec.excludes, (n) =>
            activity(
              'info',
              `${String(n)} exclude pattern(s) are too complex to filter watcher events with; ` +
                'changes under them may start a (no-op) sync',
            ),
          ),
          onChange: () => trigger.trigger('local-change'),
          onRearmed: () => {
            activity('info', 'Local change watcher restarted');
            this.#evaluateEdges(rt);
            trigger.trigger('watcher-restart');
          },
          onError: (err, retryInMs) => {
            activity(
              'warn',
              `Local change watcher failed (${err.message}); retrying in ${formatDelay(retryInMs)}`,
            );
            this.#evaluateEdges(rt);
          },
        });
        rt.watcher.start();
      }
    }

    // ── remote edge ──
    const hints = spec.events.hints;
    if (hints !== undefined) {
      const target = this.#ports.target(hints.targetId);
      let args: string[] | undefined;
      try {
        if (target === undefined) throw new SshConfigError('the hint target no longer exists.');
        if (this.#sshBinary === undefined) throw new SshConfigError(NO_SSH_MESSAGE);
        args = buildSshArgs(target, [hints.command ?? DEFAULT_HINT_COMMAND, 'wait', hints.topic], {
          platform: this.#platform,
        });
      } catch (err) {
        activity('warn', `Hint subscription not started: ${describeError(err)}`);
      }
      if (args !== undefined && this.#sshBinary !== undefined) {
        rt.hints = new HintSession({
          binary: this.#sshBinary,
          args,
          spawn: this.#spawn,
          clock: this.#clock,
          backoff: new Backoff({ random: this.#random }),
          ...(this.#opts.silenceMs !== undefined ? { silenceMs: this.#opts.silenceMs } : {}),
          onHint: (kind) => trigger.trigger(kind === 'first' ? 'reconnect' : 'hint'),
          onStateChange: (state) => {
            if (state === 'connected') {
              rt.hintFailuresInARow = 0;
              activity('info', `Hint subscription connected (topic ${hints.topic})`);
            }
            this.#evaluateEdges(rt);
          },
          onSessionEnd: ({ reason, stderr, retryInMs }) => {
            rt.hintFailuresInARow++;
            const n = rt.hintFailuresInARow;
            if (n === 1 || n % LOG_EVERY_NTH_FAILURE === 0) {
              const detail = stderr.length > 0 ? ` — ${stderr[stderr.length - 1] as string}` : '';
              activity(
                'warn',
                `Hint subscription ended (${reason}${detail}); reconnecting in ${formatDelay(retryInMs)}` +
                  (n > 1 ? ` (${String(n)} failures in a row)` : ''),
              );
            }
          },
        });
        // Never two children for one pair: a predecessor torn down by a config change may still
        // be exiting — start only once it is gone.
        const session = rt.hints;
        const prior = this.#hintStops.get(pairId);
        if (prior === undefined) {
          session.start();
        } else {
          void prior.then(() => {
            if (this.#pairs.get(pairId) === rt) session.start();
          });
        }
      }
    }

    // ── after-change hook ──
    const after = spec.events.afterChange;
    if (after !== undefined) {
      const target = this.#ports.target(after.targetId);
      let args: string[] | undefined;
      try {
        if (target === undefined) throw new SshConfigError('the after-change target no longer exists.');
        if (this.#sshBinary === undefined) throw new SshConfigError(NO_SSH_MESSAGE);
        args = buildSshArgs(target, [after.command], { platform: this.#platform, keepAlive: false });
      } catch (err) {
        activity('warn', `After-change hook disabled: ${describeError(err)}`);
      }
      if (args !== undefined && this.#sshBinary !== undefined) {
        const hookArgs = args;
        const binary = this.#sshBinary;
        rt.afterChange = new AfterChangeThrottle({
          clock: this.#clock,
          ...(this.#opts.afterChangeMinIntervalMs !== undefined
            ? { minIntervalMs: this.#opts.afterChangeMinIntervalMs }
            : {}),
          run: async (signal) => {
            const res = await runSshCommand(
              this.#spawn,
              binary,
              hookArgs,
              this.#opts.afterChangeTimeoutMs ?? 30_000,
              this.#clock,
              signal,
            );
            if (signal.aborted) return; // torn down mid-run: the child was killed, nothing to report
            const out = [...res.stdout, ...res.stderr].slice(-3).join(' | ');
            if (res.code === 0) {
              activity('info', `After-change hook ran${out.length > 0 ? `: ${out}` : ''}`);
            } else {
              const why = res.timedOut
                ? 'timed out'
                : res.spawnError !== undefined
                  ? `could not start ssh: ${res.spawnError}`
                  : res.code !== null
                    ? `exit code ${String(res.code)}`
                    : `ended by ${String(res.signal)}`;
              activity('warn', `After-change hook failed (${why})${out.length > 0 ? `: ${out}` : ''}`);
            }
          },
          onError: (err) => activity('warn', `After-change hook failed: ${describeError(err)}`),
        });
      }
    }
    this.#evaluateEdges(rt);
  }

  #evaluateEdges(rt: PairRuntime): void {
    if (this.#pairs.get(rt.spec.pairId) !== rt) return;
    const watchConfigured = watchesLocal(rt.spec.events, rt.spec.localPath);
    const hintsConfigured = rt.spec.events.hints !== undefined;
    const watchLive = rt.watcher?.armed === true;
    const lastAlive = rt.hints?.lastAliveAt;
    const hintsLive =
      lastAlive !== undefined && this.#clock.now() - lastAlive <= (this.#opts.hintGraceMs ?? 5 * 60_000);
    const live =
      (watchConfigured || hintsConfigured) && (!watchConfigured || watchLive) && (!hintsConfigured || hintsLive);
    if (live === rt.edgesLive) return;
    rt.edgesLive = live;
    this.#ports.edgesChanged?.(rt.spec.targetId, rt.spec.pairId, live);
  }

  #teardown(pairId: string): void {
    const rt = this.#pairs.get(pairId);
    if (rt === undefined) return;
    this.#pairs.delete(pairId);
    rt.trigger.stop();
    rt.watcher?.stop();
    if (rt.hints !== undefined) {
      const stopped: Promise<void> = rt.hints.stop().finally(() => {
        if (this.#hintStops.get(pairId) === stopped) this.#hintStops.delete(pairId);
      });
      this.#hintStops.set(pairId, stopped);
    }
    rt.afterChange?.stop();
    if (rt.edgesLive) {
      rt.edgesLive = false;
      this.#ports.edgesChanged?.(rt.spec.targetId, pairId, false);
    }
  }

  #onWake(gapMs: number): void {
    for (const rt of this.#pairs.values()) {
      if (!this.hasEdges(rt.spec.pairId)) continue;
      this.#ports.activity(
        'info',
        rt.spec.targetId,
        rt.spec.pairId,
        `Resumed after ${formatDelay(gapMs)} asleep; reconciling`,
      );
      rt.trigger.trigger('resume');
    }
  }
}

const NO_SSH_MESSAGE =
  'no OpenSSH client at a fixed system location (set SCRAMBLESYNC_SSH_PATH to override); ' +
  'hints and the after-change hook are off.';

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatDelay(ms: number): string {
  if (ms < 1_000) return `${String(ms)} ms`;
  if (ms < 120_000) return `${String(Math.round(ms / 1_000))} s`;
  return `${String(Math.round(ms / 60_000))} min`;
}
