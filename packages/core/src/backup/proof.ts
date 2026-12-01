/**
 * Restore proofs — "was this restore point ever TESTED, and how recently?" — as pure functions.
 *
 * A restore point that merely exists says nothing about whether it comes back. The ladder below is
 * what a card can honestly claim, highest rung first:
 *
 *  - `drilled`  — a person rebuilt the machine from nothing but the passphrase and a Scramble login
 *  - `booted`   — a full restore booted far enough to reach a login prompt
 *  - `restored` — sample files came back byte-exact (`restic restore --verify`)
 *  - `readable` — a slice of the repository was read and decrypted (`restic check --read-data-subset`)
 *
 * No proof at all is its own reading ("not tested"), never a green one.
 *
 * ## Rules that only make sense together
 *
 *  - **The daemon stamps `at`.** A reporter cannot backdate a proof to look fresh, nor post-date one.
 *  - **A positive proof names its snapshot.** "Restore works" is a claim about ONE restore point;
 *    without the id it could not be told apart from a test of an ancient one. Later snapshots then
 *    show as "proven on an older point" through {@link RestoreProofSummary.newerPoints}.
 *  - **A failure outranks an older success of the same tier.** Hiding a red result behind last
 *    month's green is the one thing a status line must never do. A failure only stops counting once
 *    a LATER success of the same tier exists.
 *  - **History is bounded per tier**, not overall: a flood of `readable` results (cheap, daily) must
 *    never push the one `booted` result of the quarter out of the list.
 *  - **Freshness is judged on the highest tier that passed**, against that tier's own budget: a boot
 *    test is not stale after two days just because the daily slice check would be.
 */

export type ProofTier = 'readable' | 'restored' | 'booted' | 'drilled';

/** Lowest → highest. The index is the rank. */
export const PROOF_TIERS: readonly ProofTier[] = ['readable', 'restored', 'booted', 'drilled'];

/** How long a passing proof of each tier stays "fresh" before the card goes amber. */
export const PROOF_BUDGET_DAYS: Readonly<Record<ProofTier, number>> = {
  readable: 2,
  restored: 10,
  booted: 45,
  drilled: 120,
};

/** Newest results kept per tier. Four tiers × this is the whole bound on the persisted list. */
export const PROOFS_PER_TIER = 8;
export const MAX_PROOF_MESSAGE_CHARS = 300;
export const MAX_PROOF_REPORTER_CHARS = 64;

const SNAPSHOT_ID_RE = /^[0-9a-f]{8,64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One test result, as persisted. */
export interface RestoreProof {
  tier: ProofTier;
  /** ISO 8601, stamped by the daemon that recorded it. */
  at: string;
  ok: boolean;
  /** Full (or at least 8-hex) restic snapshot id this result is about. Required when `ok`. */
  snapshotId?: string;
  /** One line, already written for display. Control characters stripped, length capped. */
  message: string;
  /** Who ran the test — informational and self-reported, never an identity. */
  reporter?: string;
}

/** What a client may send. Everything else (the time above all) is decided by the recorder. */
export interface RestoreProofInput {
  tier: ProofTier;
  ok: boolean;
  snapshotId?: string;
  message: string;
  reporter?: string;
}

export class RestoreProofError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'RestoreProofError';
  }
}

export function isProofTier(value: unknown): value is ProofTier {
  return typeof value === 'string' && (PROOF_TIERS as readonly string[]).includes(value);
}

const CONTROL_CHARS = new RegExp('[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]', 'g');

/** One display line: control characters (line breaks included) become spaces, then trimmed and capped. */
function oneLine(value: string, max: number): string {
  const cleaned = value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/**
 * Validate a client's input and turn it into a stored record stamped `at`.
 * Throws {@link RestoreProofError} naming the field; never "fixes" a bad tier or snapshot id.
 */
export function buildProof(input: RestoreProofInput, at: Date): RestoreProof {
  if (!isProofTier(input.tier)) {
    throw new RestoreProofError('tier', `tier must be one of ${PROOF_TIERS.join(', ')}.`);
  }
  if (typeof input.ok !== 'boolean') throw new RestoreProofError('ok', 'ok must be true or false.');
  if (typeof input.message !== 'string') throw new RestoreProofError('message', 'message is required.');
  const message = oneLine(input.message, MAX_PROOF_MESSAGE_CHARS);
  if (message.length === 0) throw new RestoreProofError('message', 'message cannot be empty.');

  let snapshotId: string | undefined;
  if (input.snapshotId !== undefined) {
    if (typeof input.snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(input.snapshotId)) {
      throw new RestoreProofError('snapshotId', 'snapshotId must be 8–64 lowercase hex characters.');
    }
    snapshotId = input.snapshotId;
  }
  if (input.ok && snapshotId === undefined) {
    throw new RestoreProofError('snapshotId', 'a passing proof must name the restore point it tested.');
  }

  let reporter: string | undefined;
  if (input.reporter !== undefined) {
    if (typeof input.reporter !== 'string') throw new RestoreProofError('reporter', 'reporter must be text.');
    const r = oneLine(input.reporter, MAX_PROOF_REPORTER_CHARS);
    if (r.length > 0) reporter = r;
  }
  if (Number.isNaN(at.getTime())) throw new RestoreProofError('at', 'invalid timestamp.');

  return {
    tier: input.tier,
    at: at.toISOString(),
    ok: input.ok,
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    message,
    ...(reporter !== undefined ? { reporter } : {}),
  };
}

/** Append `proof` and keep only the newest {@link PROOFS_PER_TIER} of its tier. Pure; returns a new list. */
export function appendProof(existing: readonly RestoreProof[], proof: RestoreProof): RestoreProof[] {
  const all = [...existing, proof];
  const kept: RestoreProof[] = [];
  for (const tier of PROOF_TIERS) {
    const ofTier = all.filter((p) => p.tier === tier).sort(byTime);
    const newest = ofTier.slice(-PROOFS_PER_TIER);
    // A flood of failures must never erase the evidence of the last pass of this tier.
    const lastPass = [...ofTier].reverse().find((p) => p.ok);
    if (lastPass !== undefined && !newest.includes(lastPass)) newest.unshift(lastPass);
    kept.push(...newest);
  }
  return kept.sort(byTime);
}

function byTime(a: RestoreProof, b: RestoreProof): number {
  return Date.parse(a.at) - Date.parse(b.at);
}

export type ProofState =
  /** Nothing has ever passed and nothing has failed. */
  | 'untested'
  /** The highest passing tier is within its budget. */
  | 'fresh'
  /** The highest passing tier is older than its budget. */
  | 'stale'
  /** A test failed and no later success of the same tier has cleared it. */
  | 'failed';

export interface RestoreProofSummary {
  state: ProofState;
  /** Highest tier that has a passing proof. Absent while `untested` (or when only failures exist). */
  tier?: ProofTier;
  /** When that proof ran. */
  provenAt?: string;
  /** The restore point it proved. */
  snapshotId?: string;
  /** Restore points taken AFTER the proven one — "proven on an older point" when above zero. */
  newerPoints?: number;
  /** Whole days since {@link provenAt}. */
  ageDays?: number;
  /** The failure that is currently open, when `state` is `failed`. */
  failure?: { tier: ProofTier; at: string; message: string };
}

export interface SummariseContext {
  now: Date;
  /** The machine's restore point ids, NEWEST FIRST, when known. Enables {@link RestoreProofSummary.newerPoints}. */
  restorePointIds?: readonly string[];
}

/** The card's reading of a machine's proof history. Pure. */
export function summariseProofs(
  proofs: readonly RestoreProof[],
  ctx: SummariseContext,
): RestoreProofSummary {
  const nowMs = ctx.now.getTime();

  let best: RestoreProof | undefined;
  let bestFresh: RestoreProof | undefined;
  let openFailure: RestoreProof | undefined;
  for (const tier of PROOF_TIERS) {
    const ofTier = proofs.filter((p) => p.tier === tier).sort(byTime);
    const lastOk = [...ofTier].reverse().find((p) => p.ok);
    if (lastOk !== undefined) {
      // Ascending tiers: the highest tier with a pass wins as "best"; separately remember the
      // highest tier whose pass is still inside ITS OWN budget, so a 200-day-old drill cannot mask
      // yesterday's check, and a 44-day-old boot test cannot hide that nothing ran since.
      best = lastOk;
      if (nowMs - Date.parse(lastOk.at) <= PROOF_BUDGET_DAYS[tier] * DAY_MS) bestFresh = lastOk;
    }
    const lastFail = [...ofTier].reverse().find((p) => !p.ok);
    if (lastFail !== undefined && (lastOk === undefined || Date.parse(lastFail.at) > Date.parse(lastOk.at))) {
      if (openFailure === undefined || Date.parse(lastFail.at) > Date.parse(openFailure.at)) {
        openFailure = lastFail;
      }
    }
  }
  if (bestFresh !== undefined) best = bestFresh;

  const failure =
    openFailure !== undefined
      ? { tier: openFailure.tier, at: openFailure.at, message: openFailure.message }
      : undefined;

  if (best === undefined) {
    return failure !== undefined ? { state: 'failed', failure } : { state: 'untested' };
  }

  const ageMs = Math.max(0, nowMs - Date.parse(best.at));
  const ageDays = Math.floor(ageMs / DAY_MS);
  const budgetMs = PROOF_BUDGET_DAYS[best.tier] * DAY_MS;
  const state: ProofState = failure !== undefined ? 'failed' : ageMs > budgetMs ? 'stale' : 'fresh';

  let newerPoints: number | undefined;
  if (ctx.restorePointIds !== undefined && best.snapshotId !== undefined) {
    const at = ctx.restorePointIds.findIndex((id) => id.startsWith(best.snapshotId as string) || (best.snapshotId as string).startsWith(id));
    if (at >= 0) newerPoints = at;
  }

  return {
    state,
    tier: best.tier,
    provenAt: best.at,
    ...(best.snapshotId !== undefined ? { snapshotId: best.snapshotId } : {}),
    ...(newerPoints !== undefined ? { newerPoints } : {}),
    ageDays,
    ...(failure !== undefined ? { failure } : {}),
  };
}

/**
 * Repair one persisted entry: anything unreadable is DROPPED (history, never a reason to lose a
 * machine), and a passing entry without a usable snapshot id is dropped because it claims more than
 * it can show.
 */
export function readPersistedProof(raw: unknown): RestoreProof | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isProofTier(r['tier']) || typeof r['ok'] !== 'boolean') return undefined;
  const at = r['at'];
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return undefined;
  const message = typeof r['message'] === 'string' ? oneLine(r['message'], MAX_PROOF_MESSAGE_CHARS) : '';
  if (message.length === 0) return undefined;
  const snap = r['snapshotId'];
  const snapshotId = typeof snap === 'string' && SNAPSHOT_ID_RE.test(snap) ? snap : undefined;
  if (r['ok'] === true && snapshotId === undefined) return undefined;
  const rep = typeof r['reporter'] === 'string' ? oneLine(r['reporter'], MAX_PROOF_REPORTER_CHARS) : '';
  return {
    tier: r['tier'],
    // A stamp from the future (clock set back, hand-edited file) is read as "now": it cannot outrank anything.
    at: new Date(Math.min(Date.parse(at), Date.now())).toISOString(),
    ok: r['ok'],
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    message,
    ...(rep.length > 0 ? { reporter: rep } : {}),
  };
}

/** Repair a persisted list: drop what is unreadable, then re-apply the per-tier bound. */
export function readPersistedProofs(raw: unknown): RestoreProof[] {
  if (!Array.isArray(raw)) return [];
  let out: RestoreProof[] = [];
  for (const item of raw) {
    const proof = readPersistedProof(item);
    if (proof !== undefined) out = appendProof(out, proof);
  }
  return out;
}
