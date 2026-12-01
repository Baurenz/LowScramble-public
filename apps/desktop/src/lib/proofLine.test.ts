import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RestoreProofSummary } from '@lowscramble/ipc';
import { proofLine } from './proofLine';

const line = (proof?: RestoreProofSummary) => proofLine(proof === undefined ? {} : { proof });

describe('proofLine', () => {
  it('an older daemon (no proof field) is unknown, never green and never "untested"', () => {
    const l = line();
    assert.equal(l.tone, 'idle');
    assert.match(l.text, /unknown/i);
  });

  it('untested is neutral, never green', () => {
    const l = line({ state: 'untested' });
    assert.equal(l.tone, 'idle');
    assert.match(l.text, /Not tested yet/);
  });

  it('a failure is red and carries its message', () => {
    const l = line({ state: 'failed', tier: 'restored', failure: { tier: 'readable', at: 'x', message: 'pack 3 corrupt' } });
    assert.equal(l.tone, 'error');
    assert.equal(l.detail, 'pack 3 corrupt');
  });

  it('fresh is green and says how old; stale is amber', () => {
    assert.deepEqual(line({ state: 'fresh', tier: 'booted', ageDays: 3 }), { tone: 'ok', text: 'Boot tested 3 days ago', detail: 'Could not confirm the tested restore point is still the newest one.' });
    assert.equal(line({ state: 'stale', tier: 'restored', ageDays: 20 }).tone, 'warn');
  });

  it('flags a proof that predates newer restore points', () => {
    const l = line({ state: 'fresh', tier: 'restored', ageDays: 0, newerPoints: 2 });
    assert.equal(l.tone, 'warn');
    assert.match(l.text, /older restore point; 2 newer/);
  });
});
