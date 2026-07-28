/**
 * One-shot rclone invocation — spawn, stream stderr line-by-line, settle, cancel.
 *
 * Deliberately **not** `SupervisedProcess`: that class exists to keep a long-lived service alive
 * (health checks, exponential backoff, crash-loop breaker). A sync job is a one-shot that must
 * report its exit code faithfully and must never, ever be restarted automatically — an
 * auto-restarted bisync after a safety abort is exactly the data-loss scenario ADR-0005 exists to
 * prevent.
 *
 * ## Cancellation
 *
 * `cancel()` sends SIGTERM and escalates to SIGKILL after a grace period. rclone handles SIGTERM
 * cleanly and exits **143** (128 + 15, verified); bisync's own workdir stays consistent because it
 * only rewrites its listings at the end of a successful run. On Windows there is no SIGTERM, so the
 * kill is unconditional — documented rather than silently different.
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/** Longest single line we will buffer before force-flushing it. */
const MAX_LINE_CHARS = 16_384;

const IS_WINDOWS = process.platform === 'win32';

export interface RcloneRunSpec {
  /** Path to the rclone binary, or `'rclone'` to resolve via PATH. */
  binary: string;
  args: string[];
  /**
   * Complete child environment — `RCLONE_CONFIG_*` including **obscured vault passwords**.
   * Replaces the parent env rather than merging. Never logged, never echoed into an error.
   */
  env: Record<string, string>;
  cwd?: string;
}

export interface RcloneRunOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when the process ended because {@link RcloneRun.cancel} was called. */
  cancelled: boolean;
  /** Set when the process could not be spawned at all. */
  spawnError?: Error;
}

/** A run in flight. */
export interface RcloneRun {
  /** Resolves when the child has exited. Never rejects — a spawn failure comes back as an outcome. */
  readonly done: Promise<RcloneRunOutcome>;
  /** SIGTERM, then SIGKILL after `graceMs`. Idempotent. */
  cancel(graceMs?: number): void;
  /** OS pid, or `null` before/after the child exists. */
  readonly pid: number | null;
}

/**
 * Starts an rclone process. Injectable so the engine's queueing, cancellation and result mapping
 * can be tested exhaustively without spawning anything.
 */
export type RcloneRunner = (spec: RcloneRunSpec, onLine: (line: string) => void) => RcloneRun;

/** The real runner. */
export const spawnRcloneRunner: RcloneRunner = (spec, onLine) => {
  let child: ChildProcess | null = null;
  let cancelled = false;
  let killTimer: NodeJS.Timeout | null = null;
  let settle: (outcome: RcloneRunOutcome) => void = () => undefined;

  const done = new Promise<RcloneRunOutcome>((resolve) => {
    let settled = false;
    settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      resolve(outcome);
    };
  });

  try {
    child = spawn(spec.binary, spec.args, {
      env: spec.env,
      ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    settle({
      code: null,
      signal: null,
      cancelled: false,
      spawnError: err instanceof Error ? err : new Error(String(err)),
    });
    return { done, cancel: () => undefined, pid: null };
  }

  const emitter = lineEmitter(onLine);
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  // rclone's JSON log goes to stderr; stdout is read too so a future `--combined` report is not
  // silently dropped, and so a full stdout pipe can never block the child.
  child.stdout?.on('data', (chunk: string) => emitter.push(chunk));
  child.stderr?.on('data', (chunk: string) => emitter.push(chunk));

  child.on('error', (err) => {
    emitter.flush();
    settle({ code: null, signal: null, cancelled, spawnError: err });
  });
  child.on('close', (code, signal) => {
    emitter.flush();
    settle({ code, signal, cancelled });
  });

  return {
    done,
    pid: child.pid ?? null,
    cancel(graceMs = 5_000) {
      if (cancelled) return;
      cancelled = true;
      const proc = child;
      if (proc === null || proc.exitCode !== null || proc.signalCode !== null) return;
      try {
        // Windows has no SIGTERM; Node maps it to an unconditional terminate anyway.
        proc.kill(IS_WINDOWS ? 'SIGKILL' : 'SIGTERM');
      } catch {
        /* already gone */
      }
      if (IS_WINDOWS) return;
      killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, graceMs);
      killTimer.unref?.();
    },
  };
};

/**
 * Splits a chunked byte stream into lines.
 *
 * Chunk boundaries do not respect line boundaries, and rclone's JSON records can be long (the
 * bisync "Tip:" block is multi-KiB): a naive `chunk.split('\n')` would hand `logParse` half a JSON
 * object and lose the event. An over-long line without a newline is flushed anyway rather than
 * buffered forever, so a wedged child cannot grow this unboundedly.
 */
function lineEmitter(onLine: (line: string) => void): { push(chunk: string): void; flush(): void } {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.length > 0) onLine(line);
        index = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_LINE_CHARS) {
        onLine(buffer);
        buffer = '';
      }
    },
    flush() {
      const rest = buffer.trim();
      buffer = '';
      if (rest.length > 0) onLine(rest);
    },
  };
}
