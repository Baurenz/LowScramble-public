import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { ControlError } from './errors.js';
import { isInside, isUncOrDevicePath, listDirectory, listRoots } from './fsBrowse.js';

/**
 * Layout built once for the whole file:
 *
 * ```
 * <root>/
 *   outside/secret/           the target a traversal attempt wants to reach
 *   browse/
 *     alpha/                  an ordinary directory
 *     beta/                   an ordinary directory
 *     file.txt                a plain file       — never listed
 *     inside-link -> alpha    a symlink that stays inside — listed
 *     escape-link -> ../outside/secret   a symlink that leaves — NOT listed
 *     locked/                 mode 0o000         — listed, readable: false
 * ```
 */
let root = '';
let browse = '';

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'lowscramble-fs-'));
  browse = join(root, 'browse');
  await mkdir(join(root, 'outside', 'secret'), { recursive: true });
  await mkdir(join(browse, 'alpha'), { recursive: true });
  await mkdir(join(browse, 'beta'), { recursive: true });
  await mkdir(join(browse, 'locked'), { recursive: true });
  await writeFile(join(browse, 'file.txt'), 'not listed\n');
  await symlink(join(browse, 'alpha'), join(browse, 'inside-link'));
  await symlink(join(root, 'outside', 'secret'), join(browse, 'escape-link'));
  await chmod(join(browse, 'locked'), 0o000);
});

after(async () => {
  await chmod(join(browse, 'locked'), 0o700).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

function names(entries: { name: string }[]): string[] {
  return entries.map((entry) => entry.name).sort();
}

void test('lists directories only — never files', async () => {
  const result = await listDirectory(browse);
  assert.ok(!names(result.entries).includes('file.txt'));
  assert.ok(result.entries.every((entry) => entry.isDirectory));
});

void test('a symlink that stays inside the listed directory is followed', async () => {
  const result = await listDirectory(browse);
  assert.ok(names(result.entries).includes('inside-link'));
});

void test('a symlink that escapes the listed directory is omitted entirely', async () => {
  const result = await listDirectory(browse);
  assert.ok(!names(result.entries).includes('escape-link'), 'the escaping symlink was listed');
});

void test('an unreadable directory is reported, not thrown', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root — mode 0o000 is still readable');
    return;
  }
  const result = await listDirectory(browse);
  const locked = result.entries.find((entry) => entry.name === 'locked');
  assert.ok(locked !== undefined, 'the unreadable directory should still be listed');
  assert.equal(locked.readable, false);
  assert.equal(result.entries.find((entry) => entry.name === 'alpha')?.readable, true);
});

void test('a traversing path is resolved before it is used, not rejected on spelling', async () => {
  const result = await listDirectory(join(browse, 'alpha', '..', 'beta'));
  assert.equal(result.path, join(browse, 'beta'));
  assert.equal(result.parent, browse);
});

void test('a symlinked request path is resolved to its real location', async () => {
  const result = await listDirectory(join(browse, 'inside-link'));
  assert.equal(result.path, join(browse, 'alpha'));
});

void test('unusable paths are rejected with bad_request', async () => {
  const cases = ['', 'relative/path', `${browse}\u0000/x`, 'a'.repeat(5_000)];
  for (const value of cases) {
    await assert.rejects(
      () => listDirectory(value),
      (err: unknown) => err instanceof ControlError && err.code === 'bad_request',
      `expected ${JSON.stringify(value.slice(0, 20))} to be rejected`,
    );
  }
  await assert.rejects(
    () => listDirectory(42 as unknown as string),
    (err: unknown) => err instanceof ControlError && err.code === 'bad_request',
  );
});

void test('a missing directory is not_found and a file is bad_request', async () => {
  await assert.rejects(
    () => listDirectory(join(browse, 'nope')),
    (err: unknown) => err instanceof ControlError && err.code === 'not_found',
  );
  await assert.rejects(
    () => listDirectory(join(browse, 'file.txt')),
    (err: unknown) => err instanceof ControlError && err.code === 'bad_request',
  );
});

void test('the entry count is capped', async () => {
  const many = join(root, 'many');
  await mkdir(many, { recursive: true });
  for (let i = 0; i < 12; i += 1) await mkdir(join(many, `d${String(i)}`), { recursive: true });
  const result = await listDirectory(many, { maxEntries: 5 });
  assert.equal(result.entries.length, 5);
});

void test('the filesystem root has no parent', async () => {
  const result = await listDirectory(process.platform === 'win32' ? 'C:\\' : '/');
  assert.equal(result.parent, undefined);
});

void test('roots are real, readable-checked directories', async () => {
  const roots = await listRoots();
  assert.ok(roots.length > 0);
  assert.ok(roots.every((entry) => entry.isDirectory));
  assert.ok(roots.some((entry) => entry.path === (process.platform === 'win32' ? 'C:\\' : '/')));
});

void test('UNC and device-namespace paths are refused before realpath is reached', async () => {
  // Regression: `path.win32.isAbsolute` returns true for these, so an isAbsolute-only gate let them
  // reach realpath() — which on Windows dials the named host over SMB and auto-authenticates with
  // NTLM, leaking the daemon user's credentials. They must be rejected as bad_request, not reach
  // the filesystem (a forward-slash UNC like `//host/share` used to slip through as not_found).
  const cases = [
    '\\\\evil.example.com\\share',
    '//evil.example.com/share',
    '\\\\?\\C:\\Windows',
    '\\\\.\\PhysicalDrive0',
  ];
  for (const value of cases) {
    await assert.rejects(
      () => listDirectory(value),
      (err: unknown) => err instanceof ControlError && err.code === 'bad_request',
      `expected ${JSON.stringify(value)} to be rejected as bad_request`,
    );
  }
});

void test('isUncOrDevicePath detects UNC/device syntax and passes ordinary drive/POSIX paths', () => {
  assert.equal(isUncOrDevicePath('\\\\host\\share'), true);
  assert.equal(isUncOrDevicePath('//host/share'), true);
  assert.equal(isUncOrDevicePath('\\\\?\\C:\\x'), true);
  assert.equal(isUncOrDevicePath('\\\\.\\pipe\\x'), true);
  assert.equal(isUncOrDevicePath('C:\\Users\\lowry'), false);
  assert.equal(isUncOrDevicePath('/home/lowry/Photos'), false);
});

void test('isInside is a prefix test on path components, not on strings', () => {
  assert.equal(isInside('/a/b', '/a/b'), true);
  assert.equal(isInside('/a/b', '/a/b/c'), true);
  assert.equal(isInside('/a/b', '/a/bc'), false);
  assert.equal(isInside('/a/b', '/a'), false);
});
