/**
 * Why a folder pair is not making progress, persisted across restarts.
 *
 * A refusal — "this run would spend more of the daily allowance than we are allowed to plan for" —
 * lives in two in-memory places today: `Scheduler`'s state map and `SyncEngine`'s last-result map.
 * Both die with the process. That matters for two reasons, and the second is the expensive one:
 *
 *  1. The user is asked the same question again with no memory that they answered it.
 *  2. Rediscovering the answer costs a **full two-sided `--dry-run` listing** over the vendor
 *     bridge's single CPU core (ADR-0011). On a 3,000-file folder that is minutes of the one
 *     resource the whole quota feature exists to be careful with.
 *
 * Device-local, next to the upload ledger: it describes what *this* machine decided, and it must
 * never approach `global.json` (the only file that leaves the machine).
 *
 * Deliberately **not** a field on `FolderPair`. A hold is our bookkeeping, not the user's
 * configuration — and putting a staging flag on `FolderPair` would make it reachable from
 * `folder.update`, i.e. from any client, which is exactly the automation path ADR-0005 keeps the
 * dangerous operations away from.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AsyncQueue, writeFileAtomic } from '../settings/atomicWrite.js';
import { configPaths } from '../settings/paths.js';
import type { SyncJobKind, SyncPlan } from './types.js';

const HOLDS_FILE = 'quota-holds.json';
const HOLDS_VERSION = 1;

/** Path to the device-local hold file. Mirrors `uploadLedgerPath`. */
export function quotaHoldsPath(root?: string): string {
  return join(root === undefined ? configPaths().root : configPaths(root).root, HOLDS_FILE);
}

/** Why a `waiting-for-quota` record exists. */
export type HoldCause = 'cap-reached' | 'you-chose-to-wait' | 'budget-spent';

/** One pair's hold, as persisted. */
export interface StoredHold {
  vaultId: string;
  pairId: string;
  /**
   * The job kind that was **refused** — not the pair's current `mode`.
   *
   * Gated on so that flipping a pair to two-way while a hold is open cannot smuggle a bisync into
   * the staged path, where `--max-transfer` is verified to destroy the baseline.
   */
  kind: SyncJobKind;
  /** ISO 8601 — when the run was first declined. */
  since: string;
  message: string;
  plan?: SyncPlan;
  /** Set by `dismiss`: still held, but no longer counted as pending and no longer re-checked. */
  acknowledgedAt?: string;
  /** Epoch ms; the scheduler may pay for one fresh estimate at or after this. */
  recheckAt?: number;
  /** Present only on `waiting-for-quota` records. */
  until?: number;
  cause?: HoldCause;
}

interface HoldsDoc {
  version: number;
  holds: StoredHold[];
  /** Pair ids under a standing `daily` decision. */
  staged: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readHold(raw: unknown): StoredHold | undefined {
  if (!isRecord(raw)) return undefined;
  const { vaultId, pairId, kind, since, message } = raw;
  if (typeof vaultId !== 'string' || vaultId === '') return undefined;
  if (typeof pairId !== 'string' || pairId === '') return undefined;
  if (kind !== 'sync' && kind !== 'backup' && kind !== 'resync') return undefined;
  if (typeof since !== 'string' || typeof message !== 'string') return undefined;

  const hold: StoredHold = { vaultId, pairId, kind, since, message };
  if (isRecord(raw['plan'])) hold.plan = raw['plan'] as unknown as SyncPlan;
  if (typeof raw['acknowledgedAt'] === 'string') hold.acknowledgedAt = raw['acknowledgedAt'];
  if (typeof raw['recheckAt'] === 'number' && Number.isFinite(raw['recheckAt'])) {
    hold.recheckAt = raw['recheckAt'];
  }
  if (typeof raw['until'] === 'number' && Number.isFinite(raw['until'])) hold.until = raw['until'];
  const cause = raw['cause'];
  if (cause === 'cap-reached' || cause === 'you-chose-to-wait' || cause === 'budget-spent') {
    hold.cause = cause;
  }
  return hold;
}

export interface QuotaHoldStoreOptions {
  path?: string;
  /** Called with a human-readable note when a damaged record is discarded. */
  onRepair?: (message: string) => void;
  now?: () => Date;
}

export class QuotaHoldStore {
  readonly #path: string;
  readonly #onRepair: (message: string) => void;
  readonly #now: () => Date;
  readonly #writes = new AsyncQueue();
  #holds = new Map<string, StoredHold>();
  #staged = new Set<string>();

  constructor(options: QuotaHoldStoreOptions = {}) {
    this.#path = options.path ?? quotaHoldsPath();
    this.#onRepair = options.onRepair ?? ((): void => undefined);
    this.#now = options.now ?? ((): Date => new Date());
  }

  get path(): string {
    return this.#path;
  }

  /**
   * Read the file. **Never throws** — a missing file is a fresh install, and a damaged one is
   * discarded with a note rather than taking the daemon down over bookkeeping. Individually
   * malformed records are skipped so one bad entry cannot cost the good ones.
   */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch {
      return;
    }

    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch {
      this.#onRepair(`quota holds at ${this.#path} is not valid JSON — starting a new one`);
      return;
    }
    if (!isRecord(doc) || !Array.isArray(doc['holds'])) {
      this.#onRepair(`quota holds at ${this.#path} has an unreadable shape — starting a new one`);
      return;
    }

    const holds = new Map<string, StoredHold>();
    let skipped = 0;
    for (const entry of doc['holds']) {
      const hold = readHold(entry);
      if (hold === undefined) {
        skipped += 1;
        continue;
      }
      holds.set(hold.pairId, hold);
    }
    if (skipped > 0) {
      this.#onRepair(`quota holds at ${this.#path}: skipped ${String(skipped)} unreadable record(s)`);
    }
    this.#holds = holds;

    const staged = doc['staged'];
    this.#staged = new Set(
      Array.isArray(staged) ? staged.filter((id): id is string => typeof id === 'string') : [],
    );
  }

  get(pairId: string): StoredHold | undefined {
    return this.#holds.get(pairId);
  }

  all(): StoredHold[] {
    return [...this.#holds.values()];
  }

  /** True while a `daily` decision is in force for this pair. */
  isStaged(pairId: string): boolean {
    return this.#staged.has(pairId);
  }

  async set(hold: StoredHold): Promise<void> {
    this.#holds.set(hold.pairId, hold);
    await this.#flush();
  }

  /**
   * Record "this pair is waiting for the allowance to reopen"; nobody has to act.
   *
   * @param plan the *fresh* measurement from the run that just paced itself, when there is one.
   * It is what lets a staged row say "about 2 days left" instead of repeating the days figure from
   * the day the user first agreed to staging, which only ever gets more wrong.
   */
  async setWaiting(
    pairId: string,
    vaultId: string,
    kind: SyncJobKind,
    until: number,
    cause: HoldCause,
    plan?: SyncPlan,
  ): Promise<void> {
    const existing = this.#holds.get(pairId);
    // A fresh plan replaces the stored one; no fresh plan keeps whatever was there, because a
    // stale estimate is still more use to the user than a blank row.
    const carried = plan ?? existing?.plan;
    this.#holds.set(pairId, {
      vaultId,
      pairId,
      kind,
      since: existing?.since ?? this.#now().toISOString(),
      message: existing?.message ?? '',
      until,
      cause,
      ...(carried !== undefined ? { plan: carried } : {}),
    });
    await this.#flush();
  }

  /**
   * "Not now." The hold stays — the pair still will not run — but it stops counting as pending and
   * is never re-checked, because re-checking re-pays a full listing for a question the user
   * declined to answer.
   */
  async acknowledge(pairId: string): Promise<void> {
    const hold = this.#holds.get(pairId);
    if (hold === undefined) return;
    const next: StoredHold = { ...hold, acknowledgedAt: this.#now().toISOString() };
    delete next.recheckAt;
    this.#holds.set(pairId, next);
    await this.#flush();
  }

  async setStaged(pairId: string): Promise<void> {
    this.#staged.add(pairId);
    await this.#flush();
  }

  /**
   * Drop a standing `daily` decision, best-effort.
   *
   * Synchronous because the daemon calls it from a launch decision that cannot await; the write is
   * flushed in the background. Safe **only** for the self-healing caller (a staged pair whose mode
   * flipped away from `backup`), which re-derives the same conclusion on the next launch if the
   * flush is lost.
   *
   * **Not safe for a user saying "stop".** There the client is told `ok` and, if the daemon dies
   * before the background flush lands, the arrangement the user just cancelled resumes silently
   * after the restart. Use {@link unstage} for that.
   */
  clearStaged(pairId: string): void {
    if (!this.#staged.delete(pairId)) return;
    void this.#flush();
  }

  /**
   * Drop a standing `daily` decision and wait for it to reach disk.
   *
   * The awaited counterpart of {@link clearStaged}, for the user-facing `sync.unstage`. Setting the
   * arrangement already awaits its write ({@link setStaged}); cancelling it must too, or the two
   * directions have different durability and only the one that resurrects work is weaker.
   */
  async unstage(pairId: string): Promise<void> {
    if (!this.#staged.delete(pairId)) return;
    await this.#flush();
  }

  /**
   * Drop the hold record but **keep** any standing `daily` decision.
   *
   * The distinction is the whole of staging. A hold is a question ("this does not fit — what should
   * I do?"); staging is the answer the user already gave ("send it over several days"). Every path
   * that means "this question is settled or stale" — the run starting, the user pressing Sync now,
   * a fresh slice being scheduled — must clear the question without silently revoking the answer,
   * or the pair sends one slice and then asks again tomorrow as if nothing had been decided.
   *
   * Use {@link clear} for the paths that really do end the arrangement: the folder finished, was
   * edited into something else, or was removed.
   */
  async clearHold(pairId: string): Promise<void> {
    if (!this.#holds.delete(pairId)) return;
    await this.#flush();
  }

  /** Drop both the hold and any staging — the arrangement is over. */
  async clear(pairId: string): Promise<void> {
    const had = this.#holds.delete(pairId);
    const wasStaged = this.#staged.delete(pairId);
    if (!had && !wasStaged) return;
    await this.#flush();
  }

  /**
   * Drop records for pairs that no longer exist.
   *
   * Without this the file grows for the lifetime of the install, and a pair id reused after a
   * remove/add would inherit a stranger's hold.
   */
  async prune(livePairIds: ReadonlySet<string>): Promise<void> {
    let changed = false;
    for (const pairId of [...this.#holds.keys()]) {
      if (!livePairIds.has(pairId)) {
        this.#holds.delete(pairId);
        changed = true;
      }
    }
    for (const pairId of [...this.#staged]) {
      if (!livePairIds.has(pairId)) {
        this.#staged.delete(pairId);
        changed = true;
      }
    }
    if (changed) await this.#flush();
  }

  /** Serialised the same way and for the same reason as `UploadLedger.flush`. */
  async #flush(): Promise<void> {
    await this.#writes.run(async () => {
      const doc: HoldsDoc = {
        version: HOLDS_VERSION,
        holds: [...this.#holds.values()].sort((a, b) => a.pairId.localeCompare(b.pairId)),
        staged: [...this.#staged].sort(),
      };
      await writeFileAtomic(this.#path, `${JSON.stringify(doc, null, 2)}\n`);
    });
  }
}
