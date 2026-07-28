/**
 * Typed client for the `rclone rcd` remote-control HTTP API.
 *
 * Transport facts verified live against rclone v1.74.4 (2026-07-22):
 *  - every command is `POST <url>/<command>` with a JSON body; an empty body must still be `{}`.
 *  - auth is HTTP basic (`--rc-user`/`--rc-pass`, or the `RCLONE_RC_USER`/`RCLONE_RC_PASS` env
 *    equivalents we prefer); wrong credentials give `401`.
 *  - errors come back as `{"error": "...", "input": {...}, "path": "...", "status": <int>}` with a
 *    matching HTTP status (`404` unknown command, `500` command failure).
 *  - **`input` echoes the request parameters verbatim** — which is exactly why this client never
 *    surfaces an rc error body unredacted.
 *
 * ## Redaction
 *
 * Request bodies can carry remote names, local paths and (for connection-string style usage)
 * passwords. `RcClient` never stringifies a body into a message or a log line directly; it goes
 * through {@link redact} first, and so does rclone's echoed `input`.
 */

import { redact } from './redact.js';
import type {
  RcAsyncJob,
  RcCallOptions,
  RcCoreStats,
  RcJobList,
  RcJobStatus,
  RcVersion,
} from './types.js';

export interface RcClientOptions {
  /** Base URL of the rc server, e.g. `http://127.0.0.1:45593/`. */
  url: string;
  user: string;
  pass: string;
  /** Default per-call timeout. Default 60_000. */
  timeoutMs?: number;
  /** Injectable for tests. Defaults to the global `fetch` (Node 24). */
  fetchImpl?: typeof fetch;
}

/** A failed rc call. Carries rclone's own error string, never an unredacted request body. */
export class RcError extends Error {
  /** rc command path, e.g. `sync/bisync`. */
  readonly command: string;
  /** HTTP status, or `0` for a transport-level failure (timeout, connection refused). */
  readonly status: number;
  /** rclone's `error` field, or `''` when the failure was transport-level. */
  readonly rcError: string;
  /** Redacted echo of what rclone said it received. Safe to log. */
  readonly input: unknown;

  constructor(opts: {
    command: string;
    status: number;
    rcError: string;
    input?: unknown;
    message?: string;
    cause?: unknown;
  }) {
    const message =
      opts.message ??
      `rclone rc ${opts.command} failed (HTTP ${String(opts.status)}): ${opts.rcError}`;
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'RcError';
    this.command = opts.command;
    this.status = opts.status;
    this.rcError = opts.rcError;
    this.input = opts.input !== undefined ? redact(opts.input) : undefined;
  }
}

interface RcErrorBody {
  error?: unknown;
  input?: unknown;
  path?: unknown;
  status?: unknown;
}

/**
 * Distinguish rclone's **rc-level error envelope** from a successful response that merely
 * *contains* an `error` field.
 *
 * This distinction is not cosmetic. `job/status` reports a failed job as **HTTP 200** with
 * `{"error":"directory not found","success":false,"finished":true,…}` (verified live, 2026-07-22)
 * — the rc call itself succeeded, the *job* failed. Treating any `error` string as a call failure
 * makes it impossible to ever read the outcome of a failed job, which is precisely the path the
 * sync engine needs in order to surface a bisync abort to the user instead of retrying blindly.
 *
 * The real envelope always carries `path` and a numeric `status` alongside `error`, and always
 * arrives with a matching non-2xx HTTP status (404 unknown command, 500 command failure). We key
 * on the envelope shape as well as the HTTP status so a hypothetical 200-with-envelope still
 * fails loudly.
 */
function isRcErrorEnvelope(body: RcErrorBody): boolean {
  return (
    typeof body.error === 'string' &&
    body.error.length > 0 &&
    typeof body.path === 'string' &&
    typeof body.status === 'number' &&
    body.status >= 400
  );
}

export class RcClient {
  readonly #base: string;
  readonly #auth: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: RcClientOptions) {
    this.#base = options.url.replace(/\/+$/, '');
    // Basic auth header; held in memory only, and deliberately not exposed on the instance.
    this.#auth = `Basic ${Buffer.from(`${options.user}:${options.pass}`, 'utf8').toString('base64')}`;
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
  }

  /** Base URL only — never the credentials. */
  get url(): string {
    return this.#base;
  }

  /** Keeps `util.inspect`/`console.log` from ever printing the basic-auth header. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `RcClient { url: ${JSON.stringify(this.#base)} }`;
  }

  /**
   * Invoke an rc command synchronously (rclone runs it to completion before responding).
   *
   * @throws {RcError} on a non-2xx status, an `{error}` payload, a timeout, or unparseable JSON.
   */
  async call<T>(
    command: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const path = command.replace(/^\/+/, '');
    const timeoutMs = opts.timeoutMs ?? this.#timeoutMs;
    const signal = opts.signal ?? AbortSignal.timeout(timeoutMs);

    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}/${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: this.#auth,
        },
        body: JSON.stringify(params),
        signal,
      });
    } catch (err) {
      const timedOut =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new RcError({
        command: path,
        status: 0,
        rcError: '',
        input: params,
        message: timedOut
          ? `rclone rc ${path} timed out after ${String(timeoutMs)}ms`
          : `rclone rc ${path} transport error: ${err instanceof Error ? err.message : String(err)}`,
        cause: err,
      });
    }

    const text = await response.text();
    let body: unknown = undefined;
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as unknown;
      } catch (err) {
        throw new RcError({
          command: path,
          status: response.status,
          rcError: '',
          input: params,
          message: `rclone rc ${path} returned unparseable JSON (HTTP ${String(response.status)})`,
          cause: err,
        });
      }
    }

    const errBody = (body ?? {}) as RcErrorBody;
    const rcError = typeof errBody.error === 'string' ? errBody.error : '';
    if (!response.ok || isRcErrorEnvelope(errBody)) {
      throw new RcError({
        command: path,
        status: response.status,
        rcError: rcError.length > 0 ? rcError : `HTTP ${String(response.status)}`,
        input: errBody.input ?? params,
      });
    }
    return (body ?? {}) as T;
  }

  /**
   * Run a command as a background job. rclone returns immediately with `{ jobid, executeId }`;
   * poll {@link jobStatus} or watch {@link stats} for the `_group`.
   */
  async callAsync(
    command: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<RcAsyncJob> {
    return this.call<RcAsyncJob>(command, { ...params, _async: true }, opts);
  }

  async jobStatus(jobid: number): Promise<RcJobStatus> {
    return this.call<RcJobStatus>('job/status', { jobid });
  }

  async jobList(): Promise<RcJobList> {
    return this.call<RcJobList>('job/list', {});
  }

  /**
   * Ask rclone to stop a job. Verified: stopping an already-finished job is a no-op that returns
   * `{}` rather than an error, so this is safe to call speculatively during shutdown.
   */
  async jobStop(jobid: number): Promise<void> {
    await this.call<Record<string, never>>('job/stop', { jobid });
  }

  /** Stats for one `_group`, or summed over all groups when `group` is omitted. */
  async stats(group?: string): Promise<RcCoreStats> {
    return this.call<RcCoreStats>('core/stats', group !== undefined ? { group } : {});
  }

  async version(): Promise<RcVersion> {
    return this.call<RcVersion>('core/version', {});
  }

  /** Remote names rclone can see — including those defined purely via `RCLONE_CONFIG_*`. */
  async listRemotes(): Promise<string[]> {
    const res = await this.call<{ remotes?: string[] }>('config/listremotes', {});
    return res.remotes ?? [];
  }

  /**
   * Poll a job to completion.
   *
   * Resolves with the terminal {@link RcJobStatus} whether the job succeeded or failed — callers
   * must check `.success`/`.error` themselves, because "bisync reported a conflict" and "bisync
   * blew up" are both `success: false` and the sync engine has to tell them apart.
   */
  async waitForJob(
    jobid: number,
    opts: { pollMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<RcJobStatus> {
    const pollMs = opts.pollMs ?? 500;
    const deadline = opts.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : Infinity;
    for (;;) {
      opts.signal?.throwIfAborted();
      const status = await this.jobStatus(jobid);
      if (status.finished) return status;
      if (Date.now() >= deadline) {
        throw new RcError({
          command: 'job/status',
          status: 0,
          rcError: '',
          message: `rclone job ${String(jobid)} did not finish within ${String(opts.timeoutMs)}ms`,
        });
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, pollMs);
        t.unref?.();
      });
    }
  }
}

export type { RcCallOptions };
