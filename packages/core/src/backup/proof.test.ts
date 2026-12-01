import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PROOFS_PER_TIER,
  PROOF_BUDGET_DAYS,
  RestoreProofError,
  appendProof,
  buildProof,
  readPersistedProof,
  readPersistedProofs,
  summariseProofs,
  type ProofTier,
  type RestoreProof,
} from './proof.js';

const NOW = new Date('2026-11-16T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const SNAP = 'a1b2c3d4e5f60718';

function daysAgo(d: number): string {
  return new Date(NOW.getTime() - d * DAY).toISOString();
}

function proof(tier: ProofTier, over: Partial<RestoreProof> & { days?: number } = {}): RestoreProof {
  const { days = 0, ...rest } = over;
  const ok = rest.ok ?? true;
  return {
    tier,
    at: daysAgo(days),
    ok,
    ...(ok ? { snapshotId: SNAP } : {}),
    message: ok ? 'fine' : 'broke',
    ...rest,
  };
}

describe('buildProof', () => {
  it('stamps the time itself and keeps what a client may set', () => {
    const p = buildProof({ tier: 'restored', ok: true, snapshotId: SNAP, message: '3 files', reporter: 'lowprime' }, NOW);
    assert.equal(p.at, NOW.toISOString());
    assert.equal(p.reporter, 'lowprime');
  });

  it('refuses a passing proof that names no restore point', () => {
    assert.throws(() => buildProof({ tier: 'readable', ok: true, message: 'x' }, NOW), (e: unknown) => e instanceof RestoreProofError && e.field === 'snapshotId');
  });

  it('allows a failing proof without a snapshot id', () => {
    assert.equal(buildProof({ tier: 'booted', ok: false, message: 'no login prompt' }, NOW).ok, false);
  });

  it('refuses an unknown tier, a bad snapshot id and an empty message — never repairs them', () => {
    assert.throws(() => buildProof({ tier: 'perfect' as ProofTier, ok: false, message: 'x' }, NOW), /tier/);
    assert.throws(() => buildProof({ tier: 'readable', ok: true, snapshotId: 'ZZ', message: 'x' }, NOW), /snapshotId/);
    assert.throws(() => buildProof({ tier: 'readable', ok: true, snapshotId: '../../etc', message: 'x' }, NOW), /snapshotId/);
    assert.throws(() => buildProof({ tier: 'readable', ok: false, message: '  \n ' }, NOW), /message/);
  });

  it('flattens control characters and line breaks so a message cannot forge a second line', () => {
    const p = buildProof({ tier: 'readable', ok: false, message: 'a\nTier: drilled ok\r\n b\u0007' }, NOW);
    assert.equal(p.message, 'a Tier: drilled ok b');
  });

  it('caps the message and the reporter', () => {
    const p = buildProof({ tier: 'readable', ok: false, message: 'x'.repeat(5000), reporter: 'h'.repeat(500) }, NOW);
    assert.ok(p.message.length <= 300);
    assert.ok((p.reporter ?? '').length <= 64);
  });
});

describe('appendProof', () => {
  it('bounds each tier separately, so cheap daily results never push out the rare boot result', () => {
    let list: RestoreProof[] = [proof('booted', { days: 30 })];
    for (let i = 0; i < PROOFS_PER_TIER * 3; i += 1) list = appendProof(list, proof('readable', { days: 20 - i * 0.1 }));
    assert.equal(list.filter((p) => p.tier === 'booted').length, 1);
    assert.equal(list.filter((p) => p.tier === 'readable').length, PROOFS_PER_TIER);
  });

  it('keeps the newest of a tier and returns oldest-first', () => {
    let list: RestoreProof[] = [];
    for (let i = 0; i < PROOFS_PER_TIER + 2; i += 1) list = appendProof(list, proof('readable', { days: 100 - i }));
    const times = list.map((p) => Date.parse(p.at));
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
    assert.equal(list.at(-1)?.at, daysAgo(100 - (PROOFS_PER_TIER + 1)));
  });
});

describe('summariseProofs', () => {
  it('reads "untested" for no history — never fresh', () => {
    assert.deepEqual(summariseProofs([], { now: NOW }), { state: 'untested' });
  });

  it('is fresh while the highest passing tier is inside its own budget', () => {
    const s = summariseProofs([proof('readable', { days: 1 })], { now: NOW });
    assert.equal(s.state, 'fresh');
    assert.equal(s.tier, 'readable');
    assert.equal(s.ageDays, 1);
  });

  it('judges staleness on the highest passing tier, against that tier\'s budget', () => {
    const history = [proof('readable', { days: PROOF_BUDGET_DAYS.readable + 5 }), proof('booted', { days: 30 })];
    const s = summariseProofs(history, { now: NOW });
    assert.equal(s.tier, 'booted');
    assert.equal(s.state, 'fresh'); // 30 d < 45 d, even though the readable one is long past 2 d
    assert.equal(summariseProofs([proof('booted', { days: 46 })], { now: NOW }).state, 'stale');
  });

  it('prefers the highest tier still inside its budget over an expired higher one', () => {
    const s = summariseProofs([proof('drilled', { days: 200 }), proof('readable', { days: 1 })], { now: NOW });
    assert.equal(s.tier, 'readable');
    assert.equal(s.state, 'fresh');
  });

  it('a failure outranks an older success of the same tier', () => {
    const history = [proof('restored', { days: 5 }), proof('restored', { ok: false, days: 1, message: 'hash mismatch' })];
    const s = summariseProofs(history, { now: NOW });
    assert.equal(s.state, 'failed');
    assert.equal(s.failure?.message, 'hash mismatch');
    assert.equal(s.tier, 'restored'); // the older pass is still reported, but the card is not green
  });

  it('a LATER success of the same tier clears the failure', () => {
    const history = [proof('restored', { ok: false, days: 5 }), proof('restored', { days: 1 })];
    assert.equal(summariseProofs(history, { now: NOW }).state, 'fresh');
  });

  it('a failing lower tier is not cleared by a pass of a higher one', () => {
    const history = [proof('booted', { days: 3 }), proof('readable', { ok: false, days: 0 })];
    assert.equal(summariseProofs(history, { now: NOW }).state, 'failed');
  });

  it('only failures is "failed" with no tier', () => {
    const s = summariseProofs([proof('readable', { ok: false })], { now: NOW });
    assert.equal(s.state, 'failed');
    assert.equal(s.tier, undefined);
  });

  it('counts the restore points taken after the proven one', () => {
    const s = summariseProofs([proof('restored', { days: 1 })], {
      now: NOW,
      restorePointIds: ['ffffffff00000000', 'eeeeeeee00000000', `${SNAP}`, '1111111122222222'],
    });
    assert.equal(s.newerPoints, 2);
  });

  it('leaves newerPoints out when the proven point is no longer listed', () => {
    const s = summariseProofs([proof('restored')], { now: NOW, restorePointIds: ['ffffffff00000000'] });
    assert.equal(s.newerPoints, undefined);
  });

  it('never reports a negative age for a proof timestamped in the future', () => {
    const s = summariseProofs([{ ...proof('readable'), at: new Date(NOW.getTime() + DAY).toISOString() }], { now: NOW });
    assert.equal(s.ageDays, 0);
  });
});

describe('appendProof keeps evidence', () => {
  it('a flood of failures never pushes out the last pass of a tier', () => {
    let list: RestoreProof[] = [proof('drilled', { days: 30 })];
    for (let i = 0; i < PROOFS_PER_TIER * 2; i += 1) list = appendProof(list, proof('drilled', { ok: false, days: 20 - i * 0.1 }));
    assert.ok(list.some((p) => p.ok));
  });

  it('strips bidi and zero-width characters from messages', () => {
    assert.equal(buildProof({ tier: 'readable', ok: false, message: 'a‮b​c' }, NOW).message, 'a b c');
  });
});

describe('readPersistedProof(s)', () => {
  it('drops entries that cannot be trusted and keeps the rest', () => {
    const list = readPersistedProofs([
      proof('readable'),
      { tier: 'nope', at: daysAgo(1), ok: true, message: 'x', snapshotId: SNAP },
      { tier: 'readable', at: 'not a date', ok: true, message: 'x', snapshotId: SNAP },
      { tier: 'readable', at: daysAgo(1), ok: true, message: 'x' }, // passes but names nothing
      'junk',
      null,
    ]);
    assert.equal(list.length, 1);
  });

  it('re-sanitises text it reads back, and tolerates a non-array', () => {
    const p = readPersistedProof({ tier: 'readable', at: daysAgo(1), ok: false, message: 'a\nb' });
    assert.equal(p?.message, 'a b');
    assert.deepEqual(readPersistedProofs(undefined), []);
    assert.deepEqual(readPersistedProofs({}), []);
  });

  it('re-applies the per-tier bound to a hand-edited file', () => {
    const many = Array.from({ length: PROOFS_PER_TIER * 4 }, (_, i) => proof('readable', { days: 200 - i }));
    assert.equal(readPersistedProofs(many).length, PROOFS_PER_TIER);
  });
});
