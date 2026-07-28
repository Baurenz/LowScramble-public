/**
 * Rolling-24 h accounting of bytes uploaded from **this device**.
 *
 * Scramble Cloud allows 70 GB of uploads per rolling day (ADR-0011 — 0.81 MB/s sustained, which is
 * roughly an eleventh of what a single patched bridge can actually push). Exceeding it returns a
 * `403 DailyUploadQuotaExceeded`, already classified as a non-retryable terminal in `logParse.ts`.
 * This class exists so we can *plan* against the cap instead of discovering it partway through a
 * 113 GB folder.
 *
 * ## Rolling, not calendar-day
 *
 * The API limit is a rolling window. A midnight-reset counter would confidently promise a fresh
 * 70 GB at 00:01 to a device that uploaded 70 GB at 23:00, so the window here is genuinely rolling:
 * hourly buckets, summed over the last day.
 *
 * ## Every rounding decision leans the same way
 *
 * Three separate places where the honest answer is a range rather than a number, and all three are
 * resolved towards *under-promising headroom*, because the failure modes are wildly asymmetric —
 * over-estimating headroom means starting a job that cannot finish and burning a day's quota on it,
 * while under-estimating it only means asking the user a question we could have skipped:
 *
 *  1. **The window is summed inclusively.** The bucket *containing* `now - 24 h` is counted in full
 *     rather than pro-rated, so the window covers 24–25 h of history. Usage reads slightly high.
 *  2. **A corrupt or missing ledger reads as empty** (repair-don't-crash, same as `migrations.ts` —
 *     refusing to start a daemon over a damaged counter file would be worse). That direction *is*
 *     optimistic, which is exactly why point 3 exists.
 *  3. **The ledger is a lower bound on account-wide usage, never proof of headroom.** It only sees
 *     what this daemon uploaded. A second device, or Scramble's own desktop/mobile apps, can spend
 *     quota this file never hears about. The default 20 % ceiling gap ({@link
 *     DEFAULT_QUOTA_CEILING_FRACTION}) is what absorbs that, and the UI must *say* it is a lower
 *     bound rather than presenting it as the account's true usage. If the API ever exposes real
 *     usage, that becomes the source of truth and this degrades to a fallback.
 *
 * ## Device-local, never synced
 *
 * It describes this machine's traffic, so it lives beside `device.json` and never goes near
 * `global.json` (which is the only file that leaves the machine — see `assertGlobalIsSyncSafe`).
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AsyncQueue, writeFileAtomic } from '../settings/atomicWrite.js';
import { configPaths } from '../settings/paths.js';

/** The documented Scramble Cloud upload allowance per rolling day (ADR-0011). */
export const DEFAULT_DAILY_UPLOAD_CAP_BYTES = 70_000_000_000;

/**
 * Fraction of the cap a *planned* action may consume. User-stated rule (2026-07-27): "we should
 * never reach more than (configurable 80 %) of the cap with our planned actions."
 *
 * The 20 % gap is not superstition — see reasons 2 and 3 in the module docs, plus the fact that
 * rclone's byte accounting counts file contents and not protocol overhead.
 */
export const DEFAULT_QUOTA_CEILING_FRACTION = 0.8;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** How many buckets to keep. One more than the window needs, so nothing in range is ever pruned. */
const RETAINED_BUCKETS = 26;

/**
 * How long to wait after a quota 403 when the ledger cannot say when the window reopens.
 *
 * One hour, matching `Scheduler`'s own no-ledger fallback. See {@link UploadLedger.nextResetAt} for
 * why "immediately" is the one answer that must never be given.
 */
const UNKNOWN_RESET_MS = HOUR_MS;

const LEDGER_FILE = 'upload-ledger.json';
const LEDGER_VERSION = 1;

/** One hour's worth of uploads. `hour` is an epoch-hour index (`floor(ms / 3_600_000)`). */
interface Bucket {
  hour: number;
  bytes: number;
}

interface LedgerDoc {
  version: number;
  buckets: Bucket[];
}

export interface QuotaBudget {
  /** The account's documented daily allowance. */
  capBytes: number;
  /** `ceilingFraction` in force. */
  ceilingFraction: number;
  /** `capBytes * ceilingFraction` — what a *planned* action is allowed to reach. */
  budgetBytes: number;
  /** Rolling-24 h uploads by this device. **A lower bound on account usage** — see module docs. */
  usedBytes: number;
  /**
   * Bytes promised to jobs that are running right now but have not been recorded yet.
   *
   * The ledger only moves when a job *finishes*, so without this two concurrent jobs are each told
   * the whole budget is free and together spend twice it. In-memory only: a crashed daemon must
   * not inherit phantom reservations for jobs that died with it.
   */
  reservedBytes: number;
  /** `max(0, budgetBytes - usedBytes - reservedBytes)`. */
  remainingBytes: number;
}

/**
 * Whether a planned upload of N bytes fits, and if not, what to say about it.
 *
 * `exceeds-daily-budget` is deliberately a *separate* answer from `wait`: a job larger than one
 * day's whole budget can never be unblocked by waiting, and telling the user "retrying at 04:00"
 * about a 113 GB folder would be a lie. That case needs "this needs N days", which is a different
 * conversation (see `features/Quota-Planning.md`).
 */
export type QuotaHeadroom =
  | { kind: 'available'; budget: QuotaBudget }
  | { kind: 'wait'; until: number; budget: QuotaBudget }
  | { kind: 'exceeds-daily-budget'; daysNeeded: number; budget: QuotaBudget };

export interface UploadLedgerOptions {
  /** Full path to the ledger file. Defaults to `<configRoot>/upload-ledger.json`. */
  path?: string;
  /** Injected clock, so tests can drive a week of traffic without sleeping. */
  now?: () => number;
  dailyCapBytes?: number;
  /** Called when a damaged ledger is discarded, so the daemon can log it. */
  onRepair?: (message: string) => void;
  /**
   * The account's own rolling-24 h upload total, when the daemon has one (`scramble-cli info`).
   *
   * **This is not a display nicety — it is a safety input.** The bucket file only advances when a
   * job *finishes*, so a daemon that dies mid-transfer loses every byte that run had already sent.
   * Observed for real on 2026-07-27: the account had spent 14 GB, the ledger had recorded 1.99 GB,
   * and the next planned run would therefore have been sized against 12 GB of allowance that no
   * longer existed — sailing through the ceiling and towards the real cap.
   *
   * Folded in via `max()`, never by replacement: the two are lower bounds that fail in opposite
   * directions (this one goes stale between refreshes; the ledger loses in-flight bytes and
   * over-counts bisync downloads), and the larger of two lower bounds is the better lower bound.
   */
  accountUsedBytes?: () => number | undefined;
}

export function uploadLedgerPath(root?: string): string {
  return join(root === undefined ? configPaths().root : configPaths(root).root, LEDGER_FILE);
}

export class UploadLedger {
  readonly #path: string;
  readonly #now: () => number;
  readonly #capBytes: number;
  readonly #onRepair: (message: string) => void;
  readonly #accountUsed: () => number | undefined;
  #buckets = new Map<number, number>();
  #dirty = false;
  /**
   * Serialises writes, the same way `SettingsStore` does and for the same reason.
   *
   * The daemon fires `flush()` without awaiting it on every finished job, and up to
   * `maxConcurrentJobs` finish at once. Two overlapping flushes would each snapshot the buckets,
   * race `writeFileAtomic`, and — worse — the loser would clear `#dirty` for a snapshot that never
   * reached disk, silently dropping a record. Losing uploaded bytes from the ledger is the one
   * error direction that *invents* headroom.
   */
  readonly #writes = new AsyncQueue();
  /**
   * Bytes promised to in-flight jobs, keyed by pair id. **Never persisted** — see
   * {@link QuotaBudget.reservedBytes}.
   */
  readonly #reserved = new Map<string, number>();

  constructor(options: UploadLedgerOptions = {}) {
    this.#path = options.path ?? uploadLedgerPath();
    this.#now = options.now ?? ((): number => Date.now());
    this.#capBytes = Math.max(1, options.dailyCapBytes ?? DEFAULT_DAILY_UPLOAD_CAP_BYTES);
    this.#onRepair = options.onRepair ?? ((): void => undefined);
    this.#accountUsed = options.accountUsedBytes ?? ((): undefined => undefined);
  }

  /**
   * Bytes to charge against the allowance: the larger of this device's buckets and the account's
   * own figure. See {@link UploadLedgerOptions.accountUsedBytes} for why `max` and not either one.
   */
  #chargedUsed(at: number): number {
    const local = this.usedLast24h(at);
    const account = this.#accountUsed();
    if (typeof account !== 'number' || !Number.isFinite(account) || account < 0) return local;
    return Math.max(local, Math.floor(account));
  }

  get capBytes(): number {
    return this.#capBytes;
  }

  get path(): string {
    return this.#path;
  }

  /**
   * Read the persisted ledger. Never throws: a missing file is a fresh install, and a damaged one
   * is discarded with a repair note rather than taking the daemon down over a counter.
   */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch {
      return; // no ledger yet — a fresh install, not an error
    }

    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch {
      this.#onRepair(`upload ledger at ${this.#path} is not valid JSON — starting a new one`);
      return;
    }

    const buckets = readBuckets(doc, Math.floor(this.#now() / HOUR_MS));
    if (buckets === undefined) {
      this.#onRepair(`upload ledger at ${this.#path} has an unreadable shape — starting a new one`);
      return;
    }
    this.#buckets = buckets;
    this.#prune();
  }

  /**
   * Persist if anything changed. Cheap enough to call after every job.
   *
   * `#dirty` is cleared *before* the await, not after: a `record()` that lands while the write is
   * in flight is not covered by the snapshot on its way to disk, so it must leave the ledger dirty
   * for the next flush. Clearing afterwards would swallow it. A failed write re-dirties instead of
   * pretending the bytes were persisted.
   */
  async flush(): Promise<void> {
    await this.#writes.run(async () => {
      if (!this.#dirty) return;
      this.#prune();
      const doc: LedgerDoc = {
        version: LEDGER_VERSION,
        buckets: [...this.#buckets.entries()]
          .map(([hour, bytes]) => ({ hour, bytes }))
          .sort((a, b) => a.hour - b.hour),
      };
      this.#dirty = false;
      try {
        await writeFileAtomic(this.#path, `${JSON.stringify(doc, null, 2)}\n`);
      } catch (err) {
        this.#dirty = true;
        throw err;
      }
    });
  }

  /**
   * Add uploaded bytes to the current hour.
   *
   * Non-finite, negative and zero values are ignored — the ledger must never be *reduced* by a
   * malformed stats sample, since that would manufacture headroom out of a parsing bug.
   */
  record(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const hour = Math.floor(this.#now() / HOUR_MS);
    this.#buckets.set(hour, (this.#buckets.get(hour) ?? 0) + Math.floor(bytes));
    this.#dirty = true;
  }

  /** Rolling-24 h total. See module docs — this is a lower bound on account-wide usage. */
  usedLast24h(at: number = this.#now()): number {
    const cutoff = cutoffHour(at);
    let total = 0;
    for (const [hour, bytes] of this.#buckets) {
      if (hour >= cutoff) total += bytes;
    }
    return total;
  }

  budget(ceilingFraction: number, at: number = this.#now()): QuotaBudget {
    const fraction = clampFraction(ceilingFraction);
    const budgetBytes = Math.floor(this.#capBytes * fraction);
    const usedBytes = this.#chargedUsed(at);
    const reservedBytes = this.reservedBytes();
    return {
      capBytes: this.#capBytes,
      ceilingFraction: fraction,
      budgetBytes,
      usedBytes,
      reservedBytes,
      remainingBytes: Math.max(0, budgetBytes - usedBytes - reservedBytes),
    };
  }

  /**
   * Promise `bytes` to a job that is about to start.
   *
   * Re-reserving the same key replaces the old figure rather than adding to it, so a retried job
   * cannot double-count itself.
   */
  reserve(key: string, bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      this.#reserved.delete(key);
      return;
    }
    this.#reserved.set(key, Math.floor(bytes));
  }

  /** Release a promise. Must be called on **every** settlement, not just successful ones. */
  release(key: string): void {
    this.#reserved.delete(key);
  }

  /** Total bytes currently promised to in-flight jobs. */
  reservedBytes(): number {
    let total = 0;
    for (const bytes of this.#reserved.values()) total += bytes;
    return total;
  }

  /**
   * Can `bytes` be uploaded now, and if not, when?
   *
   * `wait.until` is derived by ageing buckets out of the window one at a time, so it is the real
   * moment enough room exists — not a flat "try again in an hour".
   */
  headroom(bytes: number, ceilingFraction: number, at: number = this.#now()): QuotaHeadroom {
    const budget = this.budget(ceilingFraction, at);
    const need = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;

    // Deliberately measured against the whole budget, ignoring reservations: a folder bigger than
    // one day's allowance needs N days no matter what else happens to be running, and folding
    // in-flight bytes in here would tell the user "2 days" about a one-day folder.
    if (need > budget.budgetBytes) {
      return {
        kind: 'exceeds-daily-budget',
        daysNeeded: Math.max(1, Math.ceil(need / Math.max(1, budget.budgetBytes))),
        budget,
      };
    }
    // Everything below DOES count reservations — "can this start now" must not double-promise the
    // same bytes to two concurrent jobs.
    const committed = budget.usedBytes + budget.reservedBytes;
    if (committed + need <= budget.budgetBytes) return { kind: 'available', budget };

    // Age buckets out oldest-first. A bucket covering [h, h+1) has fully left a 24 h window ending
    // at `t` once `t >= (h + 1) * HOUR + DAY`, which is exactly the inclusive rule `usedLast24h`
    // applies — the two must agree or a `wait.until` would fire a tick too early.
    const cutoff = cutoffHour(at);
    const live = [...this.#buckets.entries()]
      .filter(([hour]) => hour >= cutoff)
      .sort((a, b) => a[0] - b[0]);

    // Starts from `committed`, not `usedBytes`: reserved bytes never age out of the window (they
    // have not been spent yet), so a `wait.until` computed without them would promise a moment at
    // which the in-flight job still holds the room.
    let used = committed;
    for (const [hour, bytes_] of live) {
      used -= bytes_;
      if (used + need <= budget.budgetBytes) {
        return { kind: 'wait', until: (hour + 1) * HOUR_MS + DAY_MS, budget };
      }
    }
    // Unreachable while `need <= budgetBytes` (draining every bucket leaves `used === 0`), but a
    // guessed-at fallback beats a thrown exception in the daemon's planning path.
    return { kind: 'wait', until: at + DAY_MS, budget };
  }

  /**
   * When the quota next admits *any* upload at all — what the scheduler needs after a 403.
   *
   * Uses the raw cap, not the planning ceiling: the ceiling governs what we *plan*, while a pair
   * that already hit the real wall should resume as soon as the real wall moves.
   *
   * **Never answers "now", even for an empty ledger.** An empty window does not mean there is
   * headroom — it means *this device* did not spend the quota, which is precisely the case where
   * another device or Scramble's own apps did and we know nothing about when their bytes age out.
   * Answering `at` there would hand the scheduler a zero-length pause, and since a quota result
   * deliberately neither backs off nor counts towards the give-up cap, the pair would retry a full
   * listing plus the same 403 every interval for up to a day. {@link UNKNOWN_RESET_MS} is the floor,
   * matching `Scheduler`'s own fallback for having no ledger at all.
   */
  nextResetAt(at: number = this.#now()): number {
    const cutoff = cutoffHour(at);
    let oldest: number | undefined;
    for (const hour of this.#buckets.keys()) {
      if (hour >= cutoff && (oldest === undefined || hour < oldest)) oldest = hour;
    }
    const floor = at + UNKNOWN_RESET_MS;
    if (oldest === undefined) return floor;
    return Math.max(floor, (oldest + 1) * HOUR_MS + DAY_MS);
  }

  /**
   * Drop buckets that can never be in range again — **at both ends**.
   *
   * The future end is not paranoia. `record()` derives its bucket from the wall clock, so a single
   * NTP correction, a laptop resuming with a stale clock, or a hand-set date writes a bucket dated
   * ahead of now. Without an upper bound that bucket outlives every prune, is counted in full by
   * `usedLast24h` forever, and — because `nextResetAt` picks the oldest live bucket — pins the
   * quota pause as far out as the bad clock reached. Discarding it loses at most one hour of
   * accounting; keeping it makes the ledger permanently wrong in the direction that *blocks* syncs.
   */
  #prune(): void {
    const nowHour = Math.floor(this.#now() / HOUR_MS);
    const keepFrom = nowHour - (RETAINED_BUCKETS - 1);
    for (const hour of [...this.#buckets.keys()]) {
      if (hour < keepFrom || hour > nowHour) this.#buckets.delete(hour);
    }
  }
}

/** First epoch-hour still inside the rolling window, counted inclusively (see module docs). */
function cutoffHour(at: number): number {
  return Math.floor((at - DAY_MS) / HOUR_MS);
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_QUOTA_CEILING_FRACTION;
  return Math.min(1, value);
}

/**
 * Parse a persisted document defensively. `undefined` means "unreadable, discard it"; entries that
 * are individually malformed are skipped, since one bad bucket should not cost the other 25.
 */
function readBuckets(doc: unknown, nowHour: number): Map<number, number> | undefined {
  if (typeof doc !== 'object' || doc === null) return undefined;
  const record = doc as Record<string, unknown>;
  if (record['version'] !== LEDGER_VERSION) return undefined;
  const raw = record['buckets'];
  if (!Array.isArray(raw)) return undefined;

  const buckets = new Map<number, number>();
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { hour, bytes } = entry as Record<string, unknown>;
    // Upper bound as well as lower: a bucket dated in the future came from a wrong clock, and
    // trusting it would inflate usage forever and defer `nextResetAt` to that bogus date.
    if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > nowHour) continue;
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) continue;
    buckets.set(hour, (buckets.get(hour) ?? 0) + Math.floor(bytes));
  }
  return buckets;
}
