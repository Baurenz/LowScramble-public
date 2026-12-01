import { request as httpRequest, type OutgoingHttpHeaders, type RequestOptions } from 'node:http';
import type { ControlEvent, ControlRequest, ControlResponse } from './index.js';
import { assertTailscaleRange, controlSocketPath, type ControlSocketTarget } from './socketPath.js';

export interface ControlClientOptions {
  target?: ControlSocketTarget;
  token?: string;
}

const API = '/v1';

/**
 * Thin client for the daemon control API. Default transport is a Unix domain socket / named pipe
 * (ADR-0004); pass a `{kind:'tcp', ...}` target (from `tailscaleControlTarget()`) to reach a
 * daemon on another tailnet device (ADR-0007) — the transport is otherwise identical.
 */
export class ControlClient {
  private readonly target: ControlSocketTarget;
  private readonly token: string | undefined;

  constructor(opts: ControlClientOptions = {}) {
    this.target = opts.target ?? controlSocketPath();
    this.token = opts.token;
    if (this.target.kind === 'tcp') {
      // Defense-in-depth: this transport is scoped to the tailnet by design (ADR-0007) — refuse
      // to dial anything outside it, and never allow an unauthenticated TCP connection.
      assertTailscaleRange(this.target.host);
      if (!this.token) {
        throw new Error('ControlClient: a bearer token is required when connecting over TCP (ADR-0007)');
      }
    }
  }

  private connectionOptions(): Pick<RequestOptions, 'socketPath' | 'host' | 'port'> {
    return this.target.kind === 'unix'
      ? { socketPath: this.target.path }
      : { host: this.target.host, port: this.target.port };
  }

  private baseHeaders(): OutgoingHttpHeaders {
    // Explicitly pin Host on every transport (including TCP) so the server's Host check
    // (ADR-0004/0007) sees the identical value regardless of how the connection was dialed —
    // Node's auto-derived Host for a TCP request would otherwise be "<ip>:<port>", not
    // "localhost", and get rejected.
    return { host: 'localhost', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) };
  }

  /**
   * `options.signal` aborts the in-flight request (the socket is destroyed and the promise rejects
   * with an `AbortError`). There is deliberately still no timeout of our own — callers that bound a
   * request race it and abort it, so a daemon that accepts and never answers cannot strand one open
   * socket per attempt.
   */
  async request<T = unknown>(
    req: ControlRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<ControlResponse<T>> {
    const payload = JSON.stringify(req);
    return new Promise<ControlResponse<T>>((resolve, reject) => {
      const r = httpRequest(
        {
          ...this.connectionOptions(),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          path: `${API}/control`,
          method: 'POST',
          headers: {
            ...this.baseHeaders(),
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            body += c;
          });
          res.on('end', () => {
            // The server always returns a JSON ControlResponse on paths that reached the handler
            // (200 success, 400 bad_request) — even those "errors" are typed data the caller
            // should inspect via `.ok`/`.error`. Transport-level rejections (401/403/404/413/503)
            // are plain text and must NOT be blindly JSON.parsed as if they were a ControlResponse.
            const contentType = res.headers['content-type'];
            if (typeof contentType === 'string' && contentType.includes('application/json')) {
              try {
                resolve(JSON.parse(body) as ControlResponse<T>);
              } catch (e) {
                reject(e instanceof Error ? e : new Error('control response parse error'));
              }
              return;
            }
            reject(new Error(`control request failed: HTTP ${res.statusCode ?? '?'} ${body}`));
          });
        },
      );
      r.on('error', reject);
      r.end(payload);
    });
  }

  async health(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const r = httpRequest(
        { ...this.connectionOptions(), path: `${API}/health`, method: 'GET', headers: this.baseHeaders() },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        },
      );
      r.on('error', () => resolve(false));
      r.end();
    });
  }

  /** Subscribe to the daemon event stream (SSE). Returns an unsubscribe function. */
  subscribe(onEvent: (event: ControlEvent) => void, onError?: (err: Error) => void): () => void {
    const r = httpRequest(
      { ...this.connectionOptions(), path: `${API}/events`, method: 'GET', headers: this.baseHeaders() },
      (res) => {
        if (res.statusCode !== 200) {
          onError?.(new Error(`control event subscription failed: HTTP ${res.statusCode ?? '?'}`));
          res.resume(); // drain so the socket can be released
          return;
        }
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (chunk: string) => {
          buf += chunk;
          let sep = buf.indexOf('\n\n');
          while (sep !== -1) {
            const frame = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            for (const line of frame.split('\n')) {
              if (line.startsWith('data: ')) {
                try {
                  onEvent(JSON.parse(line.slice(6)) as ControlEvent);
                } catch (e) {
                  onError?.(e instanceof Error ? e : new Error('bad event frame'));
                }
              }
            }
            sep = buf.indexOf('\n\n');
          }
        });
      },
    );
    r.on('error', (e) => onError?.(e));
    r.end();
    return () => {
      r.destroy();
    };
  }
}
