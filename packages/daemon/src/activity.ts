/**
 * The daemon's rolling activity feed — what the GUI shows as "Recent activity" and what
 * `activity.list` returns.
 *
 * A bounded ring buffer in memory, deliberately not a second log file: the durable record is the
 * NDJSON log (`logging.ts`), this is a short, user-facing summary that must never grow without
 * bound in a daemon that runs for months.
 */

import { randomUUID } from 'node:crypto';
import type { ActivityEntry } from '@lowscramble/ipc';

/** Entries kept in memory. */
export const DEFAULT_ACTIVITY_LIMIT = 500;
/** Default page size for `activity.list`. */
export const DEFAULT_ACTIVITY_PAGE = 100;

export interface ActivityInput {
  level: ActivityEntry['level'];
  message: string;
  vaultId?: string;
  pairId?: string;
}

export type ActivityListener = (entry: ActivityEntry) => void;

export interface ActivityLogOptions {
  limit?: number;
  now?: () => Date;
  newId?: () => string;
}

export class ActivityLog {
  readonly #limit: number;
  readonly #now: () => Date;
  readonly #newId: () => string;
  readonly #listeners = new Set<ActivityListener>();
  #entries: ActivityEntry[] = [];

  constructor(options: ActivityLogOptions = {}) {
    this.#limit = Math.max(1, options.limit ?? DEFAULT_ACTIVITY_LIMIT);
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? randomUUID;
  }

  on(listener: ActivityListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  add(input: ActivityInput): ActivityEntry {
    const entry: ActivityEntry = {
      id: this.#newId(),
      at: this.#now().toISOString(),
      level: input.level,
      message: input.message,
      ...(input.vaultId !== undefined ? { vaultId: input.vaultId } : {}),
      ...(input.pairId !== undefined ? { pairId: input.pairId } : {}),
    };
    this.#entries.push(entry);
    if (this.#entries.length > this.#limit) {
      this.#entries = this.#entries.slice(this.#entries.length - this.#limit);
    }
    for (const listener of this.#listeners) {
      try {
        listener(entry);
      } catch {
        /* a broken subscriber must never break the thing it was watching */
      }
    }
    return entry;
  }

  /** Newest first, optionally filtered by vault. `limit` is clamped to the buffer size. */
  list(vaultId?: string, limit = DEFAULT_ACTIVITY_PAGE): ActivityEntry[] {
    const wanted = Math.max(1, Math.min(this.#limit, Math.floor(limit) || DEFAULT_ACTIVITY_PAGE));
    const filtered =
      vaultId === undefined ? this.#entries : this.#entries.filter((e) => e.vaultId === vaultId);
    return filtered.slice(-wanted).reverse();
  }

  get size(): number {
    return this.#entries.length;
  }
}
