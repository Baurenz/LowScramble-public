import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLatestSnapshotId } from './verify.js';

test('parseLatestSnapshotId takes the newest snapshot across grouped and flat output', () => {
  const grouped = JSON.stringify([{ group_key: {}, snapshots: [{ id: 'aaaaaaaa11', time: '2026-11-01T00:00:00Z' }, { id: 'bbbbbbbb22', time: '2026-11-05T00:00:00Z' }] }]);
  assert.equal(parseLatestSnapshotId([grouped]), 'bbbbbbbb22');
  assert.equal(parseLatestSnapshotId([JSON.stringify([{ id: 'cccccccc33', time: '2026-11-02T00:00:00Z' }])]), 'cccccccc33');
});

test('parseLatestSnapshotId says nothing rather than guess', () => {
  assert.equal(parseLatestSnapshotId(['not json']), undefined);
  assert.equal(parseLatestSnapshotId(['[]']), undefined);
  assert.equal(parseLatestSnapshotId([JSON.stringify([{ id: '../../x', time: '2026-11-02T00:00:00Z' }])]), undefined);
});
