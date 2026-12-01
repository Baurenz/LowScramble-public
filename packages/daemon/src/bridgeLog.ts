/**
 * Forward the Scramble bridge's own output into the daemon log.
 *
 * Every bridge line used to go to `debug`, and the daemon runs at `info`, so nothing the bridge
 * printed was ever kept. That hid the one piece of evidence that mattered when a machine backup
 * failed with `Fatal: unable to save snapshot: unexpected HTTP response (500)`: restic only sees the
 * bridge's empty 500 body, while the bridge prints the real error to stderr on every failed request
 * (see `classifyBridgeLogLine` in core). The daemon log had nothing.
 *
 * So stderr lines are logged at `warn`. stdout (startup banner, request chatter) stays at `debug`.
 * A bridge failing every request in a tight loop must not fill the 5 MiB rotation in minutes and push
 * out the lines around the failure, so stderr is capped per window; the dropped count is written once
 * at the end of that window. Secrets the daemon registered with the logger (the bridge password and
 * its Basic-auth encoding) are scrubbed by the logger; any other `Basic …` credential is masked here.
 */

import type { LoggerLike } from './logging.js';

export interface BridgeLogLine {
  stream: 'stdout' | 'stderr';
  line: string;
}

export interface BridgeLogForwarderOptions {
  /** stderr lines kept per window. Default 20. */
  maxLinesPerWindow?: number;
  /** Window length. Default 5 minutes. */
  windowMs?: number;
  now?: () => number;
  /** Run `fn` after `ms`. Default: an unref'd `setTimeout`, so it never keeps the daemon alive. */
  schedule?: (fn: () => void, ms: number) => void;
}

const BASIC_AUTH = /\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi;

export class BridgeLogForwarder {
  readonly #log: LoggerLike;
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #schedule: (fn: () => void, ms: number) => void;
  #windowStart = Number.NEGATIVE_INFINITY;
  #kept = 0;
  #dropped = 0;
  #flushArmed = false;

  constructor(log: LoggerLike, options: BridgeLogForwarderOptions = {}) {
    this.#log = log;
    this.#max = Math.max(1, options.maxLinesPerWindow ?? 20);
    this.#windowMs = Math.max(1, options.windowMs ?? 5 * 60_000);
    this.#now = options.now ?? Date.now;
    this.#schedule =
      options.schedule ??
      ((fn, ms) => {
        setTimeout(fn, ms).unref();
      });
  }

  forward(entry: BridgeLogLine): void {
    if (entry.stream !== 'stderr') {
      this.#log.debug('bridge', { line: entry.line });
      return;
    }
    const line = entry.line.trim().replace(BASIC_AUTH, '$1 [redacted]');
    if (line === '') return;
    const now = this.#now();
    if (now - this.#windowStart >= this.#windowMs) {
      this.#flushDropped();
      this.#windowStart = now;
      this.#kept = 0;
    }
    if (this.#kept >= this.#max) {
      this.#dropped += 1;
      if (!this.#flushArmed) {
        this.#flushArmed = true;
        this.#schedule(() => this.#flushDropped(), Math.max(0, this.#windowStart + this.#windowMs - now));
      }
      return;
    }
    this.#kept += 1;
    this.#log.warn('bridge stderr', { line });
  }

  #flushDropped(): void {
    this.#flushArmed = false;
    if (this.#dropped === 0) return;
    this.#log.warn('bridge stderr lines dropped (rate cap)', {
      dropped: this.#dropped,
      windowMs: this.#windowMs,
    });
    this.#dropped = 0;
  }
}
