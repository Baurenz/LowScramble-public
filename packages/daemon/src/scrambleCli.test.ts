import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { resolveScrambleCliLauncher } from './scrambleCli.js';

// The resolver builds paths with node:path `join`, which uses the HOST separator. These tests run
// on Linux (CI/most dev machines), so construct the simulated Windows paths with the same `join` —
// otherwise hard-coded backslash literals wouldn't match `join`'s forward-slash output here. On a
// real Windows host `join` is win32.join and produces the genuine `\`-separated paths.
const NPM = 'C:\\Users\\user\\AppData\\Roaming\\npm';
const SHIM = join(NPM, 'scramble-cli.cmd');
const JS = join(NPM, 'node_modules', '@scramble-cloud', 'cli', 'dist', 'npm', 'scramble-cli.js');

void test('POSIX default: spawns the bare name, no prefix', () => {
  const l = resolveScrambleCliLauncher(undefined, { platform: 'linux', env: {}, exists: () => false });
  assert.deepEqual(l, { binary: 'scramble-cli', prefixArgs: [] });
});

void test('a configured non-.js path is spawned directly', () => {
  const l = resolveScrambleCliLauncher('/opt/scramble/scramble-cli', {
    platform: 'linux',
    execPath: '/usr/bin/node',
  });
  assert.deepEqual(l, { binary: '/opt/scramble/scramble-cli', prefixArgs: [] });
});

void test('a configured .js path is run via the Node/Electron binary', () => {
  const l = resolveScrambleCliLauncher('/somewhere/cli.js', {
    platform: 'linux',
    execPath: '/usr/bin/node',
  });
  assert.deepEqual(l, { binary: '/usr/bin/node', prefixArgs: ['/somewhere/cli.js'] });
});

void test('Windows: finds the .cmd shim on PATH and runs its bundled JS entry via execPath', () => {
  const present = new Set([SHIM, JS]);
  const l = resolveScrambleCliLauncher(undefined, {
    platform: 'win32',
    env: { PATH: `C:\\Windows\\system32;${NPM};C:\\other` },
    execPath: 'C:\\app\\electron.exe',
    exists: (p) => present.has(p),
  });
  assert.deepEqual(l, { binary: 'C:\\app\\electron.exe', prefixArgs: [JS] });
});

void test('Windows: shim on PATH but JS entry missing → falls back to the bare name (honest ENOENT)', () => {
  const present = new Set([SHIM]); // shim present, entry absent
  const l = resolveScrambleCliLauncher(undefined, {
    platform: 'win32',
    env: { PATH: NPM },
    execPath: 'C:\\app\\electron.exe',
    exists: (p) => present.has(p),
  });
  assert.deepEqual(l, { binary: 'scramble-cli', prefixArgs: [] });
});

void test('Windows: no shim anywhere on PATH → bare name', () => {
  const l = resolveScrambleCliLauncher(undefined, {
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\system32' },
    execPath: 'C:\\app\\electron.exe',
    exists: () => false,
  });
  assert.deepEqual(l, { binary: 'scramble-cli', prefixArgs: [] });
});

void test('Windows: honors the lower-cased "Path" env var too', () => {
  const present = new Set([SHIM, JS]);
  const l = resolveScrambleCliLauncher(undefined, {
    platform: 'win32',
    env: { Path: NPM },
    execPath: 'C:\\app\\electron.exe',
    exists: (p) => present.has(p),
  });
  assert.deepEqual(l, { binary: 'C:\\app\\electron.exe', prefixArgs: [JS] });
});
