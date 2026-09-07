import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBuildStamp, shortCommit } from './guards.js';

const REAL = { commit: '4454c3f75a1f2beedfaaf9576f865610eaae045f', builtAt: '2026-08-21T00:57:44.125Z' };

test('parseBuildStamp accepts a stamp the generator wrote', () => {
  assert.deepEqual(parseBuildStamp(REAL), REAL);
  assert.deepEqual(parseBuildStamp({ ...REAL, dirty: true }), { ...REAL, dirty: true });
});

test('a clean build carries no `dirty` key at all — never `dirty: false`', () => {
  // `exactOptionalPropertyTypes` aside, this keeps one shape on the wire: absent means clean, and
  // a client only ever has to test for `true`.
  assert.deepEqual(parseBuildStamp({ ...REAL, dirty: false }), REAL);
  assert.equal(Object.hasOwn(parseBuildStamp(REAL) ?? {}, 'dirty'), false);
});

test('anything that is not a complete, well-formed stamp is "unstamped", never a throw', () => {
  // Every one of these is a real state: no file, a zero-byte file from an interrupted write, an
  // older shape, a hand-edited one. The daemon reads this at import time, so a throw here would
  // stop it booting over a cosmetic label.
  for (const bad of [
    undefined,
    null,
    'unknown',
    42,
    [],
    {},
    { commit: REAL.commit },
    { builtAt: REAL.builtAt },
    { commit: '', builtAt: REAL.builtAt },
    { commit: REAL.commit, builtAt: '' },
    { commit: REAL.commit, builtAt: 'yesterday afternoon' },
    { commit: 12345, builtAt: REAL.builtAt },
  ]) {
    assert.equal(parseBuildStamp(bad), undefined, `expected no stamp for ${JSON.stringify(bad)}`);
  }
});

test('an unparseable builtAt is dropped rather than rendered as "Invalid Date"', () => {
  assert.equal(parseBuildStamp({ commit: REAL.commit, builtAt: 'not-a-date' }), undefined);
});

test('shortCommit abbreviates a sha but passes `unknown` through whole', () => {
  assert.equal(shortCommit({ ...REAL }), '4454c3f');
  // Abbreviating this would produce `unknow`, which reads as a sha. It must not.
  assert.equal(shortCommit({ commit: 'unknown', builtAt: REAL.builtAt }), 'unknown');
  assert.equal(shortCommit(undefined), undefined);
});

test('shortCommit does not fold `dirty` into the sha — a suffix would end up in `git show`', () => {
  assert.equal(shortCommit({ ...REAL, dirty: true }), '4454c3f');
});
