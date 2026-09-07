import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DAEMON_BUILD, DAEMON_VERSION } from './version.js';

/** This file compiles to `dist/version.test.js`, so `../` is the daemon package root either way. */
const fromPackageRoot = (relative: string): string =>
  fileURLToPath(new URL(`../${relative}`, import.meta.url));

test('DAEMON_VERSION is the daemon package.json version, read at runtime', () => {
  const pkg = JSON.parse(readFileSync(fromPackageRoot('package.json'), 'utf8')) as { version: string };
  assert.equal(DAEMON_VERSION, pkg.version);
});

test('every workspace ships the same version — one release is one number', () => {
  // The bug this exists to prevent: the desktop app shipped 0.3.0 while the daemon reported 0.0.0,
  // so the GUI sidebar showed a v0.0.0 daemon under a 0.3.0 app and nobody could say what either
  // number meant. They are bumped together or not at all.
  const versionOf = (relative: string): string =>
    (JSON.parse(readFileSync(fromPackageRoot(relative), 'utf8')) as { version: string }).version;
  for (const pkg of [
    '../../package.json',
    '../core/package.json',
    '../ipc/package.json',
    '../cli/package.json',
    '../../apps/desktop/package.json',
  ]) {
    assert.equal(versionOf(pkg), DAEMON_VERSION, `${pkg} is not on ${DAEMON_VERSION}`);
  }
});

test('version.ts hard-codes no version — the mechanism, not just the value it has today', () => {
  // Matching package.json today proves nothing on its own: a hand-copied literal also matches,
  // right up until the next release, and then silently does not. So assert the mechanism — there
  // is no semver in the executable source at all.
  //
  // Comments are stripped first, because this module's docs QUOTE the very numbers it must not
  // contain (the 0.0.0-vs-0.3.0 mismatch that caused all this), and prose cannot rot into a wrong
  // `status` response. `0.0.0-unknown` is the deliberate "package.json unreadable" marker.
  const code = readFileSync(fromPackageRoot('src/version.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*/g, '')
    .replaceAll('0.0.0-unknown', '');
  const literal = /\d+\.\d+\.\d+/.exec(code);
  assert.equal(literal, null, `version.ts must not hard-code a version, found ${literal?.[0] ?? ''}`);
});

test('DAEMON_BUILD is either a well-formed stamp or absent — never half of one', () => {
  // Absent is normal: `tsc -b` alone produces no build-stamp.json. What must never happen is a
  // partially-populated stamp reaching the wire, because clients branch on the field's presence.
  if (DAEMON_BUILD === undefined) return;
  assert.equal(typeof DAEMON_BUILD.commit, 'string');
  assert.notEqual(DAEMON_BUILD.commit, '');
  assert.ok(!Number.isNaN(Date.parse(DAEMON_BUILD.builtAt)), 'builtAt must parse as a date');
});
