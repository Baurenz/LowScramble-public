/**
 * The Scramble Cloud session — `login` / `login.verify` / `logout` / "are we logged in".
 *
 * ## What `scramble-cli` actually does (verified against 0.0.13 on a reference Linux install, 2026-07-22)
 *
 * `scramble-cli login` has **no password flag and no password environment variable**. It prints
 * `Password: ` and reads the answer, then — when the account has it enabled — prints `2FA Code: `
 * and reads a second one. On a TTY it reads with `setRawMode`; **without** a TTY it falls back to
 * `readline.createInterface({ input: process.stdin })` and takes one line per prompt. That
 * fallback is what makes a headless daemon able to log in at all: the password travels down the
 * child's **stdin pipe** — never argv (`/proc/<pid>/cmdline` is world-readable), never a file.
 *
 * The 2FA prompt is why this class holds a child process across two control requests: the CLI
 * cannot be told a code it has not asked for yet, so `login` leaves the child alive at the `2FA
 * Code:` prompt, answers `{ needsVerification: true }`, and `login.verify` writes the code into
 * the same stdin. A pending login is killed after {@link ScrambleSessionOptions.loginTimeoutMs}
 * so a client that walks away cannot leave a process parked on a prompt forever.
 *
 * Nothing here ever logs the password, and the child's captured output is scrubbed of it before
 * any of it reaches an error message — a CLI that echoed its own input would otherwise leak the
 * password into the daemon log.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { ControlError } from './errors.js';
import { nullLogger, type LoggerLike } from './logging.js';

export interface SessionInfo {
  loggedIn: boolean;
  /**
   * True when `loggedIn:false` is only a guess: the CLI timed out or could not be spawned, so
   * nothing actually said "not logged in". Anything that ACTS on logged-out (alerts) must not
   * treat this as an answer.
   */
  unreadable?: true;
  email?: string;
  user?: string;
}

export interface AccountInfo {
  email: string;
  plan?: string;
  usedBytes?: number;
  quotaBytes?: number;
  /**
   * Epoch ms at which THIS figure came back from Scramble — not when it was last asked for.
   *
   * The distinction is the whole point. `scramble-cli info` fails for ordinary reasons (`Error:
   * fetch failed`, observed twice in one night), and a failed refresh deliberately **keeps** the
   * previous numbers — a five-minute-old storage bar still beats an empty one. What it must never do
   * is re-stamp them: the machine-backup brake decides whether to spend 68 GB against this figure,
   * and an hours-old number carrying a fresh timestamp is not a stale reading, it is a wrong one.
   * Callers judge usability with {@link accountFigureIsFresh} and nothing else.
   */
  observedAt: number;
  /**
   * The account's daily upload quota **as the server reports it** — every device, plus Scramble's
   * own apps. This is the figure `UploadLedger` was only ever approximating from what this daemon
   * happened to move.
   */
  upload?: { capBytes?: number; usedBytes?: number; remainingBytes?: number; resetAt?: number };
}

/**
 * How old the account snapshot may get before it stops counting as the ACCOUNT's own figure.
 *
 * Twice the refresh interval ({@link ScrambleSessionOptions.accountTtlMs}, 5 min): a figure this old
 * has outlived a whole refresh cycle *and* the shortened retry after it, so `info` is not merely
 * slow, it is failing. Past that line a caller must treat the number as `device-estimate` — a lower
 * bound — which is what makes a machine backup refuse to start rather than run with no brake.
 *
 * Deliberately **not** tight enough to be the in-run brake: at the bridge's measured peak this is
 * still ~5 GB of uploading. Bounding a run that has gone blind is a separate, much tighter
 * mechanism (`machineBackups.ts`'s `MAX_UNREADABLE_QUOTA_TICKS`), because the two answer different
 * questions — "may this figure be quoted as fact" vs. "may this run keep going without one".
 */
export const ACCOUNT_FIGURE_MAX_AGE_MS = 600_000;

/**
 * Whether an account snapshot is recent enough to be stated as the account's own truth.
 *
 * A figure stamped in the *future* is a clock that moved, not a fresh reading, and is refused for
 * the same reason a stale one is: nothing that follows may be worth a non-retryable 403.
 */
export function accountFigureIsFresh(
  info: Pick<AccountInfo, 'observedAt'> | undefined,
  now: number,
  maxAgeMs: number = ACCOUNT_FIGURE_MAX_AGE_MS,
): boolean {
  if (info === undefined) return false;
  const age = now - info.observedAt;
  return age >= 0 && age <= maxAgeMs;
}

/** Injectable so tests never spawn anything. */
export type SessionSpawn = (binary: string, args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;

export interface ScrambleSessionOptions {
  binary?: string;
  /**
   * Fixed leading args prepended before every operation (`login`/`status`/…). Empty on POSIX; on
   * Windows the caller sets `binary` to the Node/Electron executable and this to the
   * `scramble-cli.js` entry, bypassing the unspawnable `.cmd` shim. See `resolveScrambleCliLauncher`.
   */
  prefixArgs?: readonly string[];
  /**
   * Isolate the `scramble-cli` client state to this home dir (overrides `HOME` **and**
   * `USERPROFILE` in every child). Must match the bridge's `stateHome`, so a `login` here writes the
   * session the bridge then reads. See `BridgeSupervisorOptions.stateHome` / ADR-0011.
   */
  stateHome?: string;
  logger?: LoggerLike;
  /** Timeout for a one-shot command (`status`, `info`, `logout`). Default 30 s. */
  commandTimeoutMs?: number;
  /**
   * How long `verify` waits for the CLI to FINISH after it was handed the code. Default 2 min.
   *
   * Separate from {@link commandTimeoutMs} (30 s) on purpose: a wrong code is answered by a re-print
   * of the prompt within a second, so this bound is only ever reached by a CLI that accepted the
   * code and is still working - the key derivation is CPU-bound obfuscated JS, and on a loaded box
   * it outran 30 s. Observed live 2026-10-02: two verifies "timed out" and killed a login that had
   * in fact written a valid session, leaving the daemon logged out with an error on screen.
   */
  verifyTimeoutMs?: number;
  /** How long a login may sit at the 2FA prompt before the child is killed. Default 3 min. */
  loginTimeoutMs?: number;
  /** Session-status cache lifetime. Default 15 s. */
  statusTtlMs?: number;
  /** Account/quota cache lifetime — `info` is a network round trip. Default 5 min. */
  accountTtlMs?: number;
  /**
   * How long to wait before retrying after a FAILED `info`. Default 1 min, capped at the TTL.
   *
   * Shorter than the TTL on purpose: a failed refresh no longer merely leaves the numbers as they
   * were, it starts them ageing towards {@link ACCOUNT_FIGURE_MAX_AGE_MS}, past which machine
   * backups refuse to run. Waiting the full five minutes to discover a one-off `fetch failed` has
   * healed would extend a hiccup into a refusal.
   */
  accountRetryMs?: number;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: SessionSpawn;
  now?: () => number;
}

interface PendingLogin {
  child: ChildProcess;
  password: string;
  output: string;
  awaitingCode: boolean;
  finished: boolean;
  timer: NodeJS.Timeout | undefined;
}

const MAX_CAPTURED_CHARS = 8_192;

const defaultSpawn: SessionSpawn = (binary, args, env) =>
  // An explicit cwd: the CLI calls `process.cwd()` at start, and a child that inherits an unreadable
  // directory from its parent dies before it can say anything useful.
  spawn(binary, [...args], {
    env,
    cwd: env['USERPROFILE'] ?? env['HOME'] ?? homedir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

/**
 * True when captured output is a Node crash (uncaught exception: `node:internal/…` header or
 * stack frames) rather than the CLI's own words. A crash says nothing about the credentials.
 */
export function looksLikeNodeCrash(text: string): boolean {
  return /^node:internal\//m.test(text) || /^\s+at\s.+(\(.+\)|:\d+:\d+)\s*$/m.test(text);
}

/** The `Error: …` line of a crash, which is the part a person can act on. */
export function crashSummary(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const errorLine = [...lines].reverse().find((l) => /^\w*Error\b.*:/.test(l));
  const line = errorLine ?? lines.find((l) => l.length > 0) ?? 'unknown failure';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

export class ScrambleSession {
  readonly #binary: string;
  readonly #prefixArgs: readonly string[];
  readonly #stateHome: string | undefined;
  readonly #log: LoggerLike;
  readonly #commandTimeoutMs: number;
  readonly #verifyTimeoutMs: number;
  readonly #loginTimeoutMs: number;
  readonly #statusTtlMs: number;
  readonly #accountTtlMs: number;
  readonly #accountRetryMs: number;
  readonly #env: NodeJS.ProcessEnv;
  readonly #spawn: SessionSpawn;
  readonly #now: () => number;

  #pending: PendingLogin | undefined;
  #status: { value: SessionInfo; at: number } | undefined;
  /**
   * The account snapshot and when the NEXT refresh is due.
   *
   * `dueAt` is a schedule, never an age: the age of the figure lives in `AccountInfo.observedAt`,
   * which a failed refresh does not touch. Keeping the two in one field is exactly the defect this
   * shape exists to prevent — a failing `info` re-stamped the cache entry and an arbitrarily old
   * number went on being served as the account's own.
   */
  #account: { value: AccountInfo | undefined; dueAt: number } | undefined;
  #accountInFlight = false;
  /** Why the most recent `info` produced no figure; cleared by the next one that does. */
  #accountError: string | undefined;

  constructor(options: ScrambleSessionOptions = {}) {
    this.#binary = options.binary ?? 'scramble-cli';
    this.#prefixArgs = [...(options.prefixArgs ?? [])];
    this.#stateHome = options.stateHome;
    this.#log = options.logger ?? nullLogger;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
    this.#verifyTimeoutMs = options.verifyTimeoutMs ?? 120_000;
    this.#loginTimeoutMs = options.loginTimeoutMs ?? 180_000;
    this.#statusTtlMs = options.statusTtlMs ?? 15_000;
    this.#accountTtlMs = options.accountTtlMs ?? 300_000;
    this.#accountRetryMs = Math.min(options.accountRetryMs ?? 60_000, this.#accountTtlMs);
    this.#env = options.env ?? process.env;
    this.#spawn = options.spawnImpl ?? defaultSpawn;
    this.#now = options.now ?? ((): number => Date.now());
  }

  /** Cached session status; pass `force` to bypass the cache. */
  async status(force = false): Promise<SessionInfo> {
    const cached = this.#status;
    if (!force && cached !== undefined && this.#now() - cached.at < this.#statusTtlMs) {
      return cached.value;
    }
    let value: SessionInfo;
    try {
      const result = await this.#run(['status']);
      value = parseSessionStatus(`${result.stdout}\n${result.stderr}`);
    } catch (err) {
      this.#log.warn('could not read the Scramble session status', {
        error: err instanceof Error ? err.message : String(err),
      });
      value = { loggedIn: false, unreadable: true };
    }
    this.#status = { value, at: this.#now() };
    return value;
  }

  /**
   * Last known account/quota snapshot, refreshed in the background when due.
   *
   * Deliberately non-blocking: `info` is a network call to Scramble, and `status` (the control op)
   * must stay fast enough to poll.
   *
   * **What comes back may be old.** It carries its own `observedAt`; every caller that turns it into
   * a decision must ask {@link accountFigureIsFresh} first.
   */
  account(): AccountInfo | undefined {
    const cached = this.#account;
    if (cached === undefined || this.#now() >= cached.dueAt) {
      void this.refreshAccount();
    }
    return cached?.value;
  }

  /**
   * Why the last account refresh failed, in the CLI's own words — `undefined` while the figure is
   * being read normally.
   *
   * For a log line, never for a decision: whether the figure is usable is `observedAt`'s job. It
   * exists because "the allowance was unreadable" is the reason a machine backup gets stopped, and
   * the journal should be able to say what `scramble-cli info` actually answered.
   */
  lastAccountError(): string | undefined {
    return this.#accountError;
  }

  /** Force an account/quota refresh. Never throws. */
  async refreshAccount(): Promise<AccountInfo | undefined> {
    if (this.#accountInFlight) return this.#account?.value;
    this.#accountInFlight = true;
    try {
      const session = await this.status();
      // A status that could not be READ says nothing about the login. Falling through to the
      // logged-out branch below would throw the snapshot away and wait a whole TTL to look again —
      // turning one failed subprocess into five minutes without a figure, which is longer than a
      // machine backup is allowed to run blind. It is a failed refresh like any other.
      if (session.unreadable === true) {
        throw new Error('the Scramble session status could not be read');
      }
      if (!session.loggedIn || session.email === undefined) {
        this.#accountError = undefined;
        this.#account = { value: undefined, dueAt: this.#now() + this.#accountTtlMs };
        return undefined;
      }
      const result = await this.#run(['info']);
      // `info` exits non-zero with nothing parseable when its own request to Scramble stalls
      // (`Error: TIMEOUT_ERROR` after the CLI's own 120 s — seen 2026-11-13 while a backup was
      // walking, with a one-second answer a minute later). Stamping that as a reading would re-date
      // an empty figure; it is a failed refresh.
      if (result.code !== 0) {
        const said = crashSummary([result.stdout, result.stderr].join('\n'));
        throw new Error(`${this.#binary} info exited ${String(result.code)}: ${said}`);
      }
      const observedAt = this.#now();
      const usage = parseDriveUsage(result.stdout);
      // Same one `info` call already being made — the daily quota block sits right below the drive
      // usage block, so the authoritative number costs nothing extra.
      const upload = parseUploadQuota(result.stdout, observedAt);
      const value: AccountInfo = {
        email: session.email,
        observedAt,
        ...(usage.usedBytes !== undefined ? { usedBytes: usage.usedBytes } : {}),
        ...(usage.quotaBytes !== undefined ? { quotaBytes: usage.quotaBytes } : {}),
        ...(Object.keys(upload).length > 0 ? { upload } : {}),
      };
      this.#account = { value, dueAt: observedAt + this.#accountTtlMs };
      this.#accountError = undefined;
      return value;
    } catch (err) {
      this.#accountError = err instanceof Error ? err.message : String(err);
      const now = this.#now();
      const previous = this.#account?.value;
      // The numbers are KEPT — an old storage figure still beats none — but `observedAt` travels
      // with them untouched, so the next caller sees a stale reading for what it is instead of a
      // freshly-stamped lie. Only the retry clock moves.
      this.#account = { value: previous, dueAt: now + this.#accountRetryMs };
      const ageMs = previous === undefined ? undefined : now - previous.observedAt;
      const context = {
        error: err instanceof Error ? err.message : String(err),
        ...(ageMs !== undefined ? { figureAgeMs: ageMs } : {}),
      };
      // Loud once the figure has aged past usable: from here on machine backups refuse to start and
      // the upload allowance is only a lower bound, and an operator reading the journal should be
      // able to see why without correlating two files.
      if (ageMs === undefined || ageMs <= ACCOUNT_FIGURE_MAX_AGE_MS) {
        this.#log.debug('account refresh failed', context);
      } else {
        this.#log.warn('the account upload figure is stale — treating it as unreadable', context);
      }
      return previous;
    } finally {
      this.#accountInFlight = false;
    }
  }

  /**
   * Start a login. The password goes down the child's stdin and nowhere else.
   *
   * @returns `{ needsVerification: true }` when the CLI is now sitting at the `2FA Code:` prompt —
   * the child stays alive until {@link verify} answers it (or the timeout kills it).
   */
  async login(email: string, password: string): Promise<{ needsVerification: boolean }> {
    this.#killPending('replaced by a new login attempt');
    this.#status = undefined;
    this.#account = undefined;

    let child: ChildProcess;
    try {
      child = this.#spawn(this.#binary, [...this.#prefixArgs, 'login', '-u', email], this.#childEnv());
    } catch (err) {
      throw new ControlError(
        'internal',
        `could not start ${this.#binary}: ${err instanceof Error ? err.message : 'spawn failed'}`,
      );
    }

    const pending: PendingLogin = {
      child,
      password,
      output: '',
      awaitingCode: false,
      finished: false,
      timer: undefined,
    };
    this.#pending = pending;

    return new Promise<{ needsVerification: boolean }>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };

      const onChunk = (chunk: string): void => {
        pending.output = `${pending.output}${chunk}`.slice(-MAX_CAPTURED_CHARS);
        if (/2fa\s*code/i.test(chunk)) {
          pending.awaitingCode = true;
          pending.timer = setTimeout(() => {
            this.#killPending('no verification code arrived in time');
          }, this.#loginTimeoutMs);
          pending.timer.unref?.();
          settle(() => resolve({ needsVerification: true }));
        } else if (/login successful/i.test(chunk)) {
          settle(() => resolve({ needsVerification: false }));
        }
      };

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (c: string) => onChunk(c));
      child.stderr?.on('data', (c: string) => onChunk(c));

      child.on('error', (err) => {
        pending.finished = true;
        this.#pending = undefined;
        settle(() => reject(new ControlError('internal', `could not run ${this.#binary}: ${err.message}`)));
      });

      child.on('close', (code) => {
        pending.finished = true;
        if (pending.timer !== undefined) clearTimeout(pending.timer);
        this.#pending = undefined;
        this.#status = undefined;
        if (code === 0) {
          settle(() => resolve({ needsVerification: false }));
          return;
        }
        settle(() => reject(this.#loginFailure(pending)));
      });

      // Written immediately: the child's readline has not created its interface yet, but the pipe
      // buffers the line until it does (verified — the non-TTY path reads one line per prompt).
      try {
        child.stdin?.write(`${password}\n`);
      } catch (err) {
        settle(() =>
          reject(
            new ControlError(
              'internal',
              `could not send the password to ${this.#binary}: ${err instanceof Error ? err.message : 'write failed'}`,
            ),
          ),
        );
      }
    });
  }

  /** Answer the pending `2FA Code:` prompt. */
  async verify(code: string): Promise<void> {
    const pending = this.#pending;
    if (pending === undefined || pending.finished) {
      throw new ControlError('bad_request', 'no login is waiting for a verification code');
    }
    if (!pending.awaitingCode) {
      throw new ControlError('bad_request', 'the pending login is not asking for a verification code');
    }
    if (pending.timer !== undefined) clearTimeout(pending.timer);

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };

      const timer = setTimeout(() => {
        // What the CLI last said, password scrubbed - the only evidence of whether it was still
        // working or had hung after succeeding. Logged, never put in the user-facing message.
        const tail = pending.output.split(pending.password).join('[redacted]').trim().split('\n').slice(-3).join(' | ');
        this.#log.warn('the Scramble login did not finish after the verification code', {
          afterMs: this.#verifyTimeoutMs,
          lastOutput: tail.slice(-300),
        });
        this.#killPending('verification timed out');
        settle(() => reject(new ControlError('internal', 'the login did not finish in time')));
      }, this.#verifyTimeoutMs);
      timer.unref?.();

      // A rejected code makes `scramble-cli` re-print the same `2FA Code:` prompt and keep
      // reading, rather than exiting non-zero — it never emits `close` for a wrong code. Without
      // this listener that reprompt would sit silently until the timeout above fires and mislabels
      // "wrong code" as an opaque internal error instead of telling the user to try again.
      const onReprompt = (chunk: string): void => {
        if (/2fa\s*code/i.test(chunk)) {
          clearTimeout(timer);
          this.#killPending('verification code rejected');
          settle(() => reject(new ControlError('unauthorized', 'Scramble rejected that verification code — try again')));
        } else if (/login successful/i.test(chunk)) {
          // The CLI SAYS it is done; whether the process then exits promptly is its own business
          // (it did not, in time, on 2026-10-02). Waiting for `close` would turn a good login into
          // an error and leave the bridge un-restarted. Give the child a moment to exit by itself,
          // then stop it - the session is already on disk by the time this line is printed.
          clearTimeout(timer);
          pending.finished = true;
          this.#pending = undefined;
          this.#status = undefined;
          const reaper = setTimeout(() => {
            try {
              pending.child.kill('SIGTERM');
            } catch {
              /* already gone */
            }
          }, 10_000);
          reaper.unref?.();
          pending.child.once('close', () => clearTimeout(reaper));
          settle(() => resolve());
        }
      };
      pending.child.stdout?.on('data', onReprompt);
      pending.child.stderr?.on('data', onReprompt);

      pending.child.on('close', (exitCode) => {
        clearTimeout(timer);
        pending.finished = true;
        this.#pending = undefined;
        this.#status = undefined;
        if (exitCode === 0) settle(() => resolve());
        else settle(() => reject(this.#loginFailure(pending)));
      });

      try {
        pending.child.stdin?.write(`${code}\n`);
      } catch (err) {
        clearTimeout(timer);
        settle(() =>
          reject(
            new ControlError(
              'internal',
              `could not send the verification code: ${err instanceof Error ? err.message : 'write failed'}`,
            ),
          ),
        );
      }
    });
  }

  async logout(): Promise<void> {
    this.#killPending('logged out');
    const result = await this.#run(['logout']);
    this.#status = undefined;
    this.#account = undefined;
    if (result.code !== 0) {
      throw new ControlError('internal', firstMeaningfulLine(`${result.stderr}\n${result.stdout}`) ?? 'logout failed');
    }
  }

  /** Kill any pending login — daemon shutdown. */
  dispose(): void {
    this.#killPending('daemon shutting down');
  }

  // ── internals ──────────────────────────────────────────────────────────────

  #loginFailure(pending: PendingLogin): ControlError {
    // The captured output is scrubbed of the password before it can reach a message or a log.
    const safe = pending.output.split(pending.password).join('[redacted]');
    // A crashed CLI is not a rejected password: telling the user "not authorised" sent them to
    // retype credentials (and the UI to a bearer-token hint) for a fault that was ours.
    if (looksLikeNodeCrash(safe)) {
      return new ControlError('internal', `the Scramble CLI crashed while signing in — ${crashSummary(safe)}`);
    }
    const line = firstMeaningfulLine(safe);
    return new ControlError('unauthorized', line ?? 'Scramble rejected the login');
  }

  #killPending(reason: string): void {
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending === undefined || pending.finished) return;
    pending.finished = true;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    this.#log.info('cancelling a pending Scramble login', { reason });
    try {
      pending.child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }

  /**
   * The child's environment. `SCRAMBLE_WEBDAV_PASSWORD` is stripped: the bridge's password has no
   * business in a `login`/`status` process, and an inherited one from the operator's shell would
   * silently outrank the SecretStore for anything that reads it.
   */
  #childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(this.#env)) {
      if (value === undefined || key === 'SCRAMBLE_WEBDAV_PASSWORD') continue;
      // When isolating, drop any inherited HOME/USERPROFILE so only the override below remains.
      if (this.#stateHome !== undefined && (key === 'HOME' || key === 'USERPROFILE')) continue;
      env[key] = value;
    }
    if (this.#stateHome !== undefined) {
      // Both, deliberately: os.homedir() follows USERPROFILE on Windows and HOME on POSIX, so a
      // `login`/`status` here targets the same `<stateHome>/.scramble-cli` the bridge uses.
      env['HOME'] = this.#stateHome;
      env['USERPROFILE'] = this.#stateHome;
    }
    return env;
  }

  async #run(args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.#spawn(this.#binary, [...this.#prefixArgs, ...args], this.#childEnv());
      } catch (err) {
        reject(new ControlError('internal', `could not start ${this.#binary}: ${describe(err)}`));
        return;
      }
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        reject(new ControlError('internal', `${this.#binary} ${args[0] ?? ''} timed out`));
      }, this.#commandTimeoutMs);
      timer.unref?.();

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (c: string) => {
        stdout = `${stdout}${c}`.slice(-MAX_CAPTURED_CHARS);
      });
      child.stderr?.on('data', (c: string) => {
        stderr = `${stderr}${c}`.slice(-MAX_CAPTURED_CHARS);
      });
      child.stdin?.end();
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new ControlError('internal', `could not run ${this.#binary}: ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** First line that is not blank and not a spinner/decoration — used for error messages. */
export function firstMeaningfulLine(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-─=*•]+$/, '');
    if (line.length === 0) continue;
    return line.length > 200 ? `${line.slice(0, 200)}…` : line;
  }
  return undefined;
}

/**
 * Parse `scramble-cli status`.
 *
 * ```
 * Logged in:
 *   User: user
 *   Email: someone@example.org
 *   User ID: 4861
 *   Session Key: present
 * ```
 */
export function parseSessionStatus(text: string): SessionInfo {
  if (/not logged in/i.test(text)) return { loggedIn: false };
  if (!/logged in/i.test(text)) return { loggedIn: false };
  const user = /^\s*User:\s*(.+)$/mi.exec(text)?.[1]?.trim();
  const email = /^\s*Email:\s*(.+)$/mi.exec(text)?.[1]?.trim();
  return {
    loggedIn: true,
    ...(user !== undefined && user.length > 0 ? { user } : {}),
    ...(email !== undefined && email.length > 0 ? { email } : {}),
  };
}

const UNIT_BYTES: Record<string, number> = {
  B: 1,
  KB: 1_000,
  MB: 1_000_000,
  GB: 1_000_000_000,
  TB: 1_000_000_000_000,
  PB: 1_000_000_000_000_000,
};

/**
 * Parse the `Drive Usage` block of `scramble-cli info`.
 *
 * Units are **decimal** (verified: 25.80 GB used + 19.97 TB available on a 20 TB plan — only
 * 10^12 makes those two numbers add up), and the quota is `used + available` because the CLI
 * reports no total of its own.
 */
export function parseDriveUsage(text: string): { usedBytes?: number; quotaBytes?: number } {
  const used = parseSize(/^\s*Used:\s*([\d.,]+)\s*([KMGTP]?B)\s*$/mi.exec(text));
  const available = parseSize(/^\s*Available:\s*([\d.,]+)\s*([KMGTP]?B)\s*$/mi.exec(text));
  return {
    ...(used !== undefined ? { usedBytes: used } : {}),
    ...(used !== undefined && available !== undefined ? { quotaBytes: used + available } : {}),
  };
}

/**
 * Parse the `Daily Upload Quota` block of `scramble-cli info` — **the account-wide truth**.
 *
 * Verified live 2026-07-27:
 *
 * ```
 * Daily Upload Quota:
 * ────────────────────────────────────────
 *   Remaining: 70 GB of 70 GB
 *   Uploaded:  0 B
 *   Reset in:  12:28
 * ```
 *
 * This is what `UploadLedger` was only ever *approximating*. The ledger counts what this daemon
 * moved; the server counts what the **account** moved, across every device and Scramble's own
 * apps. Wherever both exist the server wins, and the ledger's job shrinks to two things it is
 * still uniquely good at: attributing usage to *this* device, and covering the window where the
 * server figure is stale or unreachable.
 *
 * `Reset in` is an interval (`HH:MM`), not a timestamp — it is resolved against the caller's clock.
 */
export function parseUploadQuota(
  text: string,
  now: number = Date.now(),
): { capBytes?: number; usedBytes?: number; remainingBytes?: number; resetAt?: number } {
  // "Remaining: 70 GB of 70 GB" — the second figure is the cap.
  const remaining = /^\s*Remaining:\s*([\d.,]+)\s*([KMGTP]?B)\s+of\s+([\d.,]+)\s*([KMGTP]?B)\s*$/mi.exec(text);
  const remainingBytes = parseSize(remaining);
  const capBytes =
    remaining?.[3] !== undefined && remaining[4] !== undefined
      ? parseSize([remaining[0], remaining[3], remaining[4]] as unknown as RegExpExecArray)
      : undefined;
  const usedBytes = parseSize(/^\s*Uploaded:\s*([\d.,]+)\s*([KMGTP]?B)\s*$/mi.exec(text));

  const reset = /^\s*Reset in:\s*(\d+):(\d{2})\s*$/mi.exec(text);
  let resetAt: number | undefined;
  if (reset?.[1] !== undefined && reset[2] !== undefined) {
    const hours = Number(reset[1]);
    const minutes = Number(reset[2]);
    if (Number.isFinite(hours) && Number.isFinite(minutes)) {
      resetAt = now + (hours * 60 + minutes) * 60_000;
    }
  }

  return {
    ...(capBytes !== undefined ? { capBytes } : {}),
    ...(usedBytes !== undefined ? { usedBytes } : {}),
    ...(remainingBytes !== undefined ? { remainingBytes } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function parseSize(match: RegExpExecArray | null): number | undefined {
  const rawValue = match?.[1];
  const rawUnit = match?.[2];
  if (rawValue === undefined || rawUnit === undefined) return undefined;
  const value = Number(rawValue.replace(/,/g, ''));
  const unit = UNIT_BYTES[rawUnit.toUpperCase()];
  if (!Number.isFinite(value) || unit === undefined) return undefined;
  return Math.round(value * unit);
}
