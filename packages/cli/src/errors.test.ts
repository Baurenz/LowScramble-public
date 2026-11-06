import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlErrorHint, fromControlError, SCRAMBLE_DOWN_HINT, scrambleDownError } from './errors.js';

test('scrambleDownError: only the upstream-down condition is "Scramble is down"', () => {
  for (const condition of ['healthy', 'degraded', 'unreachable', 'saturated', 'logged-out', undefined]) {
    assert.equal(scrambleDownError({ condition }), undefined, `${String(condition)} is not an outage`);
  }
  const err = scrambleDownError({ condition: 'upstream-down' });
  assert.ok(err);
  assert.equal(err.code, 'bridge_down');
  assert.equal(err.hint, SCRAMBLE_DOWN_HINT);
  assert.doesNotMatch(err.hint ?? '', /sign in/i, 'signing in again does not cure Scramble being down');
});

test('fromControlError: bridge_down about an outage says nothing is wrong here; a real bridge fault keeps the table hint', () => {
  const outage = fromControlError(
    'bridge_down',
    'Scramble Cloud is not answering right now — nothing is wrong on this device, try again once it is back',
  );
  assert.equal(outage.hint, SCRAMBLE_DOWN_HINT);

  const fault = fromControlError('bridge_down', 'the Scramble bridge is unreachable');
  assert.equal(fault.hint, controlErrorHint('bridge_down'));
  assert.notEqual(fault.hint, SCRAMBLE_DOWN_HINT);
});
