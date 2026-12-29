import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { RestorePointInfo } from '@lowscramble/ipc';
import { newestGoodPoint } from './restorePoints';

const point = (id: string, damaged?: true): RestorePointInfo => ({
  id,
  shortId: id,
  at: '',
  host: '',
  tags: [],
  vssMissing: false,
  ...(damaged ? { damaged } : {}),
});

it('the restore dialog never preselects a damaged restore point', () => {
  assert.equal(newestGoodPoint([point('bad', true), point('good'), point('old')])?.id, 'good');
  assert.equal(newestGoodPoint([point('bad', true)]), undefined);
  assert.equal(newestGoodPoint([]), undefined);
});
