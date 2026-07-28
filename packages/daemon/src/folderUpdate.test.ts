import assert from 'node:assert/strict';
import test from 'node:test';
import type { FolderPair } from '@lowscramble/core';
import { baselineInvalidatedBy } from './daemon.js';

const base: FolderPair = {
  id: 'p1',
  localPath: '/data/photos',
  remoteSubpath: 'photos',
  mode: 'sync',
  enabled: true,
  excludes: [],
};

void test('baselineInvalidatedBy flags a remoteSubpath or mode change, and nothing else', () => {
  // Regression: updateFolder used to mutate remoteSubpath/mode without dropping the bisync baseline.
  // The baseline describes a specific Path2, so reusing it after a move makes every run abort as
  // "retryable without --resync" forever — the folder silently stops syncing. These are exactly the
  // transitions on which the daemon must drop the baseline.
  assert.equal(baselineInvalidatedBy(base, { ...base, remoteSubpath: 'photos-2026' }), true);
  assert.equal(baselineInvalidatedBy(base, { ...base, mode: 'backup' }), true);

  // Toggling enabled or editing excludes does not re-point Path2, so the baseline stays valid.
  assert.equal(baselineInvalidatedBy(base, { ...base, enabled: false }), false);
  assert.equal(baselineInvalidatedBy(base, { ...base, excludes: ['*.tmp'] }), false);
  assert.equal(baselineInvalidatedBy(base, { ...base }), false);

  // A pair that did not exist before has no baseline to invalidate.
  assert.equal(baselineInvalidatedBy(undefined, base), false);
});
