import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MachineBackupStatus } from '@lowscramble/ipc';
import { capBytesFor, describeGap, meteredHoldOf, pendingMeteredDecision, CAP_CHOICES } from './meteredGate';

const machine = (hold: MachineBackupStatus['hold']): MachineBackupStatus =>
  ({ id: 'm', hold }) as unknown as MachineBackupStatus;

const metered = (needsDecision: boolean): NonNullable<MachineBackupStatus['hold']> => ({
  kind: 'metered',
  since: '2026-12-10T00:00:00.000Z',
  needsDecision,
});

describe('pendingMeteredDecision', () => {
  it('asks only when the daemon says so', () => {
    assert.equal(pendingMeteredDecision([machine(metered(false))]), undefined);
    assert.equal(pendingMeteredDecision([machine(metered(true))])?.needsDecision, true);
    assert.equal(pendingMeteredDecision([machine({ kind: 'paused' })]), undefined);
    assert.equal(pendingMeteredDecision(undefined), undefined);
  });
  it('a metered wait that is not asking is still a wait', () => {
    assert.equal(meteredHoldOf([machine(metered(false))])?.kind, 'metered');
    assert.equal(meteredHoldOf([machine(undefined)]), undefined);
  });
});

describe('caps', () => {
  it('"no limit" is undefined, never zero', () => {
    assert.equal(capBytesFor('none'), undefined);
    assert.equal(capBytesFor('nonsense'), undefined);
    assert.equal(capBytesFor('5g'), 5 * 1024 ** 3);
    for (const c of CAP_CHOICES) assert.ok(c.capBytes === undefined || c.capBytes >= 50 * 1024 * 1024);
  });
});

describe('describeGap', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  it('speaks in hours under two days, days after', () => {
    assert.equal(describeGap('2026-12-14T11:30:00Z', now), 'less than an hour');
    assert.equal(describeGap('2026-12-14T07:00:00Z', now), '5 h');
    assert.equal(describeGap('2026-12-11T12:00:00Z', now), '3 days');
    assert.equal(describeGap('2026-12-11T08:00:00Z', now), '3 days 4 h');
  });
  it('says nothing rather than something wrong', () => {
    assert.equal(describeGap(undefined, now), undefined);
    assert.equal(describeGap('garbage', now), undefined);
    assert.equal(describeGap('2027-01-01T00:00:00Z', now), undefined);
  });
});
