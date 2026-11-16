import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * The monitor's own alert log, for an OPTIONAL notification hub to pull.
 *
 * Why this exists: the central monitor mails directly (own Resend key, one mail per event). An owner
 * who runs a notification hub - Telegram at once, one digest mail every few hours - wants the monitor's
 * non-urgent alerts in that digest instead of as separate mails. The monitor is a sandboxed system
 * service with no home directory, so it cannot push into the hub's files; instead it keeps this
 * append-only NDJSON log and serves it, behind its own bearer token, on the port it already has
 * (`GET /v1/alerts?offset=N`, see `hub.ts`). The hub pulls, remembers the byte offset it got to, and
 * de-duplicates by event id.
 *
 * Line shape (flat, one JSON object per line, ASCII-safe): `id`, `ts` (epoch SECONDS), `host` (the
 * machine the alert is about), `source`, `subject`, `body`, `severity` (urgent|warn|info), `state`
 * (fail|ok), `key` (stable per machine + condition, so a "resolved" pairs with its failure),
 * `telegram_sent`, `urgent_mailed`. The answer to a pull is the lines after the offset, then one
 * `{"_next_offset": N}` line.
 *
 * Offsets are BYTE offsets and the file is never rewritten, so an offset stays valid forever. An event
 * is about half a kilobyte and the monitor holds back more than a dozen mails per machine per hour, so
 * the file grows by well under a megabyte a year; there is deliberately no rotation to get wrong.
 */

export const NOTIFY_EXPORT_PATH = '/v1/alerts';
/** One answer carries at most this many bytes of events; the hub simply asks again from `_next_offset`. */
export const NOTIFY_MAX_ANSWER_BYTES = 256 * 1024;
export const NOTIFY_SOURCE = 'lowscramble';

export type NotifySeverity = 'urgent' | 'warn' | 'info';

export interface NotifyEvent {
  id: string;
  ts: number;
  host: string;
  source: string;
  subject: string;
  body: string;
  severity: NotifySeverity;
  state: 'fail' | 'ok';
  key: string;
  telegram_sent: false;
  urgent_mailed: boolean;
}

export interface NotifyEventInput {
  now: number;
  host: string;
  subject: string;
  body: string;
  severity: NotifySeverity;
  state: 'fail' | 'ok';
  key: string;
  mailed?: boolean;
}

/** `JSON.stringify` with every non-ASCII character escaped: one event is always one plain line. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function buildNotifyEvent(input: NotifyEventInput): NotifyEvent {
  return {
    id: randomUUID().replace(/-/g, ''),
    ts: Math.round(input.now) / 1000,
    host: input.host,
    source: NOTIFY_SOURCE,
    subject: input.subject.replace(/\s+/g, ' ').trim(),
    body: input.body.slice(0, 4000),
    severity: input.severity,
    state: input.state,
    key: input.key,
    telegram_sent: false,
    urgent_mailed: input.mailed === true,
  };
}

export class NotifyLog {
  readonly #path: string;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  /** Appends one event. Calls are serialised; a failure rejects only that call. */
  append(event: NotifyEvent): Promise<void> {
    const run = this.#chain.then(() => this.#append(event));
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #append(event: NotifyEvent): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    // A torn last line (power cut mid-write) must not swallow the next event.
    let prefix = '';
    try {
      const size = (await stat(this.#path)).size;
      if (size > 0) {
        const fh = await open(this.#path, 'r');
        try {
          const last = Buffer.alloc(1);
          await fh.read(last, 0, 1, size - 1);
          if (last[0] !== 0x0a) prefix = '\n';
        } finally {
          await fh.close();
        }
      }
    } catch {
      /* no file yet */
    }
    await appendFile(this.#path, `${prefix}${asciiJson(event)}\n`, { mode: 0o600 });
  }

  /**
   * The complete lines from byte `offset` (at most {@link NOTIFY_MAX_ANSWER_BYTES}) and the offset
   * after the last one returned. An offset past the end of the file means the hub holds a stale one:
   * start over (it de-duplicates by id).
   */
  async read(offset: number): Promise<{ lines: string[]; next: number }> {
    let size: number;
    try {
      size = (await stat(this.#path)).size;
    } catch {
      return { lines: [], next: 0 };
    }
    const from = Number.isSafeInteger(offset) && offset >= 0 && offset <= size ? offset : 0;
    const want = Math.min(size - from, NOTIFY_MAX_ANSWER_BYTES);
    if (want <= 0) return { lines: [], next: from };
    const buf = Buffer.alloc(want);
    const fh = await open(this.#path, 'r');
    let got = 0;
    try {
      got = (await fh.read(buf, 0, want, from)).bytesRead;
    } finally {
      await fh.close();
    }
    const end = buf.subarray(0, got).lastIndexOf(0x0a) + 1;
    if (end === 0) return { lines: [], next: from };
    const lines = buf
      .subarray(0, end)
      .toString('utf8')
      .split('\n')
      .filter((l) => l.trim() !== '');
    return { lines, next: from + end };
  }
}
