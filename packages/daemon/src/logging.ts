/**
 * Structured logging for the daemon — NDJSON to `<configdir>/logs/`, rotated and size-capped, with
 * **redaction built into the writer itself**.
 *
 * The redaction is deliberately not a per-call-site discipline. Every line goes through two passes:
 *
 * 1. `core`'s {@link import('@lowscramble/core').rclone.redact} over the structured record — any
 *    field whose key looks secret-ish (`pass`, `token`, `key`, `auth`, …) is replaced, strings are
 *    capped, cycles broken.
 * 2. A literal scrub of every secret the process has registered with {@link Logger.addSecret} — the
 *    bridge password, the control-API bearer token, a vault passphrase in flight. Pass (1) cannot
 *    catch a secret that arrives as part of a free-text message (`spawn scramble-cli failed: …`);
 *    pass (2) can, because it matches the *value*.
 *
 * A log call must never be able to take the daemon down, so every failure in here is swallowed:
 * losing a log line is acceptable, losing the sync engine because a disk filled up is not.
 */

import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { rclone } from '@lowscramble/core';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

export type LogFields = Record<string, unknown>;

/** The surface every component takes as a dependency — trivially fakeable in tests. */
export interface LoggerLike {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** Register a live secret so it is scrubbed out of every subsequent line. */
  addSecret(secret: string): void;
}

export interface LoggerOptions {
  /** Directory for the rolling log file. Omit to log to the console only (tests, `--log-file=`). */
  dir?: string;
  level?: LogLevel;
  /** Rotate once the active file would exceed this. Default 5 MiB. */
  maxFileBytes?: number;
  /** Keep this many rotated files (`daemon.log.1` … `.N`). Default 5. */
  maxFiles?: number;
  fileName?: string;
  /** Mirror to stdout (the journal). Default `process.stdout.write`; pass `() => {}` to silence. */
  console?: (line: string) => void;
  now?: () => Date;
}

/**
 * Shortest value we are willing to treat as a secret. A 3-character "secret" would turn every log
 * line into `[redacted]`s, which is its own kind of outage.
 */
const MIN_SECRET_CHARS = 6;

/** After a write failure, wait this long before trying to (re)open the log file again. */
const REOPEN_BACKOFF_MS = 5_000;

export class Logger implements LoggerLike {
  readonly #dir: string | undefined;
  readonly #fileName: string;
  readonly #maxFileBytes: number;
  readonly #maxFiles: number;
  readonly #console: (line: string) => void;
  readonly #now: () => Date;
  /** Literal strings scrubbed from every rendered line. Never itself logged. */
  readonly #secrets: string[] = [];

  #level: LogLevel;
  #path: string | undefined;
  #fd: number | null = null;
  #size = 0;
  #closed = false;
  /**
   * Epoch ms before which `#ensureOpen` must not (re)open the file. Set after a write failure so a
   * persistently failing sink (a full disk, a dropped NFS mount) stops issuing a fresh `openSync`
   * on every single line — which, before the descriptor was also being closed, leaked one fd per
   * line until `EMFILE`.
   */
  #reopenNotBefore = 0;

  constructor(options: LoggerOptions = {}) {
    this.#dir = options.dir;
    this.#fileName = options.fileName ?? 'daemon.log';
    this.#level = options.level ?? 'info';
    this.#maxFileBytes = Math.max(4_096, options.maxFileBytes ?? 5 * 1024 * 1024);
    this.#maxFiles = Math.max(1, options.maxFiles ?? 5);
    this.#console = options.console ?? ((line) => void process.stdout.write(line));
    this.#now = options.now ?? (() => new Date());
  }

  get level(): LogLevel {
    return this.#level;
  }

  setLevel(level: LogLevel): void {
    this.#level = level;
  }

  /** Absolute path of the active log file, once one has been opened. */
  get file(): string | undefined {
    return this.#path;
  }

  addSecret(secret: string): void {
    if (typeof secret !== 'string' || secret.length < MIN_SECRET_CHARS) return;
    for (const variant of [secret, JSON.stringify(secret).slice(1, -1)]) {
      if (variant.length >= MIN_SECRET_CHARS && !this.#secrets.includes(variant)) {
        this.#secrets.push(variant);
      }
    }
  }

  debug(message: string, fields?: LogFields): void {
    this.#log('debug', message, fields);
  }

  info(message: string, fields?: LogFields): void {
    this.#log('info', message, fields);
  }

  warn(message: string, fields?: LogFields): void {
    this.#log('warn', message, fields);
  }

  error(message: string, fields?: LogFields): void {
    this.#log('error', message, fields);
  }

  /** Render one record exactly as it would be written. Exposed for tests. */
  format(level: LogLevel, message: string, fields?: LogFields): string {
    const record: LogFields = {
      at: this.#now().toISOString(),
      level,
      msg: message,
      ...(fields ?? {}),
    };
    let line: string;
    try {
      // Scrub registered secrets on every string BEFORE `redact` truncates it: `redactString`
      // caps a string at 512 chars, and a secret straddling that boundary would otherwise be cut
      // in half and slip past `scrub` (which matches the literal value). The post-pass below stays
      // as belt-and-braces, so both orders are covered.
      line = JSON.stringify(rclone.redact(record, 0, undefined, (s) => this.scrub(s))) ?? '{}';
    } catch {
      line = JSON.stringify({ at: this.#now().toISOString(), level, msg: '[unserialisable log record]' });
    }
    return this.scrub(line);
  }

  /** Replace every registered secret wherever it appears in a rendered line. */
  scrub(text: string): string {
    let out = text;
    for (const secret of this.#secrets) {
      if (out.includes(secret)) out = out.split(secret).join(rclone.REDACTED);
    }
    return out;
  }

  close(): void {
    this.#closed = true;
    if (this.#fd !== null) {
      try {
        closeSync(this.#fd);
      } catch {
        /* already gone */
      }
      this.#fd = null;
    }
  }

  #log(level: LogLevel, message: string, fields?: LogFields): void {
    if (this.#closed) return;
    if (LEVEL_RANK[level] < LEVEL_RANK[this.#level]) return;
    let line: string;
    try {
      line = this.format(level, message, fields);
    } catch {
      return; // a logging failure must never propagate into the caller
    }
    try {
      this.#console(`${line}\n`);
    } catch {
      /* stdout closed (detached service) */
    }
    this.#writeFile(`${line}\n`);
  }

  #writeFile(line: string): void {
    if (this.#dir === undefined) return;
    try {
      this.#ensureOpen();
      const bytes = Buffer.byteLength(line, 'utf8');
      if (this.#fd !== null && this.#size + bytes > this.#maxFileBytes && this.#size > 0) {
        this.#rotate();
      }
      if (this.#fd === null) return;
      writeSync(this.#fd, line);
      this.#size += bytes;
    } catch {
      // Disk full, permissions, a rotated-away fd: drop the line rather than crash the daemon.
      // Close the descriptor before dropping the reference — `openSync` on a full disk succeeds
      // (append needs no blocks) while `writeSync` throws, so failing to close here leaked one fd
      // per log line until the process hit RLIMIT_NOFILE and *everything* (rclone spawn, control
      // socket accepts, atomic writes) started failing with EMFILE. Then back off before reopening.
      if (this.#fd !== null) {
        try {
          closeSync(this.#fd);
        } catch {
          /* already gone */
        }
        this.#fd = null;
      }
      this.#reopenNotBefore = this.#now().getTime() + REOPEN_BACKOFF_MS;
    }
  }

  #ensureOpen(): void {
    if (this.#fd !== null || this.#dir === undefined) return;
    if (this.#now().getTime() < this.#reopenNotBefore) return; // still backing off from a write failure
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const path = join(this.#dir, this.#fileName);
    this.#fd = openSync(path, 'a', 0o600);
    this.#path = path;
    try {
      this.#size = statSync(path).size;
    } catch {
      this.#size = 0;
    }
  }

  #rotate(): void {
    const path = this.#path;
    if (path === undefined) return;
    if (this.#fd !== null) {
      try {
        closeSync(this.#fd);
      } catch {
        /* ignore */
      }
      this.#fd = null;
    }
    try {
      rmSync(`${path}.${String(this.#maxFiles)}`, { force: true });
    } catch {
      /* ignore */
    }
    for (let i = this.#maxFiles - 1; i >= 1; i -= 1) {
      try {
        renameSync(`${path}.${String(i)}`, `${path}.${String(i + 1)}`);
      } catch {
        /* that generation does not exist yet */
      }
    }
    try {
      renameSync(path, `${path}.1`);
    } catch {
      /* ignore */
    }
    this.#fd = openSync(path, 'a', 0o600);
    this.#size = 0;
  }
}

/** A logger that discards everything — the default for components with no logger injected. */
export const nullLogger: LoggerLike = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  addSecret: () => undefined,
};
