import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import {
  assertAtMostOneTwoWay,
  assertDestinationEndpointsDistinct,
  assertFolderIsCoherent,
  assertFoldersDoNotNest,
  usesScramble,
} from './validation.js';
import { effectiveExcludes, isDirect, isScramble, scopeIdOf } from './types.js';
import type { SyncDestination, SyncFolder } from './types.js';
import type { LocalPathProbe } from '../vaults/validation.js';

const IS_WINDOWS = process.platform === 'win32';
/** Absolute paths that are real on both platforms, so the matrix is not one-OS-only. */
const A = IS_WINDOWS ? 'C:\\data\\alpha' : '/data/alpha';
const A_NESTED = IS_WINDOWS ? 'C:\\data\\alpha\\inner' : '/data/alpha/inner';
const A_PARENT = IS_WINDOWS ? 'C:\\data' : '/data';
const B = IS_WINDOWS ? 'C:\\data\\beta' : '/data/beta';

/** A probe that never resolves anything — exercises the ENOENT fallback path. */
const missingProbe: LocalPathProbe = {
  realpath: () => Promise.reject(new Error('ENOENT')),
  isDirectory: () => Promise.resolve(true),
};

/** A probe that resolves paths to themselves — the ordinary case. */
const identityProbe: LocalPathProbe = {
  realpath: (p) => Promise.resolve(p),
  isDirectory: () => Promise.resolve(true),
};

function dest(over: Partial<SyncDestination> = {}): SyncDestination {
  return {
    kind: 'scramble',
    vaultId: 'vault-1',
    id: 'dest-1',
    remoteSubpath: 'alpha',
    mode: 'backup',
    enabled: true,
    excludes: [],
    ...over,
  } as SyncDestination;
}

function folder(over: Partial<SyncFolder> = {}): SyncFolder {
  return {
    id: 'folder-1',
    displayName: 'Alpha',
    localPath: A,
    excludes: [],
    enabled: true,
    destinations: [dest()],
    createdAt: '2026-08-24T00:00:00.000Z',
    updatedAt: '2026-08-24T00:00:00.000Z',
    ...over,
  };
}

// ── the nesting matrix ───────────────────────────────────────────────────────

void test('a folder does not collide with itself — the whole point of the model', async () => {
  const existing = [folder()];
  // Same path, same id: this is an EDIT of that folder, not a second one.
  await assertFoldersDoNotNest(existing, resolve(A), identityProbe, 'folder-1');
});

void test('one folder with N destinations is legal by construction', () => {
  // The old per-pair rule made this configuration impossible: two pairs, same localPath.
  const f = folder({
    destinations: [
      dest({ id: 'd1', kind: 'scramble', vaultId: 'v1', remoteSubpath: 'alpha' }),
      dest({ id: 'd2', kind: 'direct', targetId: 't1', remoteSubpath: 'alpha' } as Partial<SyncDestination>),
    ],
  });
  assertFolderIsCoherent(f);
});

void test('two different folders at the SAME path are refused', async () => {
  const existing = [folder()];
  await assert.rejects(
    () => assertFoldersDoNotNest(existing, resolve(A), identityProbe, 'folder-2'),
    /overlaps the folder/,
  );
});

void test('a folder nested INSIDE another is refused', async () => {
  const existing = [folder()];
  await assert.rejects(
    () => assertFoldersDoNotNest(existing, resolve(A_NESTED), identityProbe, 'folder-2'),
    /overlaps the folder/,
  );
});

void test('a folder CONTAINING another is refused', async () => {
  const existing = [folder()];
  await assert.rejects(
    () => assertFoldersDoNotNest(existing, resolve(A_PARENT), identityProbe, 'folder-2'),
    /overlaps the folder/,
  );
});

void test('a genuinely separate sibling folder is allowed', async () => {
  const existing = [folder()];
  await assertFoldersDoNotNest(existing, resolve(B), identityProbe, 'folder-2');
});

void test('nesting is refused ACROSS kinds — the gap neither old manager could see', async () => {
  // Before: VaultManager only compared vault pairs, DirectTargetManager only direct pairs, so a
  // Scramble folder nested inside a NAS folder was unchecked in BOTH directions.
  const nasFolder = folder({
    id: 'folder-nas',
    displayName: 'Master (NAS)',
    destinations: [dest({ kind: 'direct', targetId: 'nas', id: 'dn' } as Partial<SyncDestination>)],
  });
  await assert.rejects(
    () => assertFoldersDoNotNest([nasFolder], resolve(A_NESTED), identityProbe, 'folder-cloud'),
    /overlaps the folder/,
  );
});

void test('an unavailable path still blocks — the ENOENT fallback is load-bearing', async () => {
  // An unmounted NAS must not become a window in which a nested root can be added.
  const existing = [folder()];
  await assert.rejects(
    () => assertFoldersDoNotNest(existing, resolve(A_NESTED), missingProbe, 'folder-2'),
    /overlaps the folder/,
  );
});

// ── destination endpoints ────────────────────────────────────────────────────

void test('two destinations naming the same endpoint are refused', () => {
  const f = folder({
    destinations: [
      dest({ id: 'd1', vaultId: 'v1', remoteSubpath: 'alpha' }),
      dest({ id: 'd2', vaultId: 'v1', remoteSubpath: 'alpha' }),
    ],
  });
  assert.throws(() => assertDestinationEndpointsDistinct(f), /same place/);
});

void test('overlapping remote paths on ONE scope are refused', () => {
  const f = folder({
    destinations: [
      dest({ id: 'd1', vaultId: 'v1', remoteSubpath: 'alpha' }),
      dest({ id: 'd2', vaultId: 'v1', remoteSubpath: 'alpha/inner' }),
    ],
  });
  assert.throws(() => assertDestinationEndpointsDistinct(f), /overlapping remote paths/);
});

void test('the same remote path on DIFFERENT scopes is fine — the NAS and homeserver may both hold it', () => {
  const f = folder({
    destinations: [
      dest({
        id: 'd1',
        kind: 'direct',
        targetId: 'nas',
        remoteSubpath: 'PRIMARY_SHARE',
      } as Partial<SyncDestination>),
      dest({
        id: 'd2',
        kind: 'direct',
        targetId: 'homeserver',
        remoteSubpath: 'PRIMARY_SHARE',
      } as Partial<SyncDestination>),
    ],
  });
  assertDestinationEndpointsDistinct(f);
});

// ── two-way ──────────────────────────────────────────────────────────────────

void test('one two-way destination plus many backups is the expected shape', () => {
  const f = folder({
    destinations: [
      dest({ id: 'd1', kind: 'direct', targetId: 'homeserver', mode: 'sync' } as Partial<SyncDestination>),
      dest({ id: 'd2', vaultId: 'v1', mode: 'backup' }),
      dest({ id: 'd3', kind: 'direct', targetId: 'nas', mode: 'backup' } as Partial<SyncDestination>),
    ],
  });
  assertAtMostOneTwoWay(f);
});

void test('two two-way destinations are refused — there is no single "which copy is newer"', () => {
  const f = folder({
    destinations: [
      dest({ id: 'd1', kind: 'direct', targetId: 'homeserver', mode: 'sync' } as Partial<SyncDestination>),
      dest({ id: 'd2', kind: 'direct', targetId: 'nas', mode: 'sync' } as Partial<SyncDestination>),
    ],
  });
  assert.throws(() => assertAtMostOneTwoWay(f), /at most one place/);
});

// ── helpers ──────────────────────────────────────────────────────────────────

void test('scopeIdOf reads the vault id or the target id, per kind', () => {
  assert.equal(scopeIdOf(dest({ kind: 'scramble', vaultId: 'v9' })), 'v9');
  assert.equal(scopeIdOf(dest({ kind: 'direct', targetId: 't9' } as Partial<SyncDestination>)), 't9');
});

void test('the type guards discriminate the union', () => {
  assert.equal(isScramble(dest({ kind: 'scramble', vaultId: 'v1' })), true);
  assert.equal(isDirect(dest({ kind: 'direct', targetId: 't1' } as Partial<SyncDestination>)), true);
});

void test('effectiveExcludes unions folder and destination patterns, de-duplicated and ordered', () => {
  const f = folder({ excludes: ['**/node_modules/**', '  '] });
  const d = dest({ excludes: ['*.tmp', '**/node_modules/**'] });
  assert.deepEqual(effectiveExcludes(f, d), ['**/node_modules/**', '*.tmp']);
});

void test('usesScramble ignores a disabled cloud destination', () => {
  assert.equal(usesScramble(folder()), true);
  assert.equal(usesScramble(folder({ destinations: [dest({ enabled: false })] })), false);
  assert.equal(
    usesScramble(folder({ destinations: [dest({ kind: 'direct', targetId: 't1' } as Partial<SyncDestination>)] })),
    false,
  );
});
