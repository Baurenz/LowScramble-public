import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveFolders } from './derive.js';
import { scopeIdOf } from './types.js';
import type { FolderPair } from '../vaults/types.js';
import type { DirectFolderPair, DirectTarget } from '../direct/types.js';

const NOW = '2026-08-24T06:00:00.000Z';
const now = (): string => NOW;

/**
 * A VERBATIM copy of the live `device.json` v4 on Workstation, read 2026-08-24.
 *
 * The plan calls for exactly this rather than a tidy synthetic fixture: the migration runs once,
 * against real config, on a machine that is mid-sync, and every id below names something that
 * exists — a bisync workdir, a live quota hold, ~40 GB of already-uploaded data. A test on made-up
 * ids would prove the code runs, not that it preserves what must be preserved.
 */
const VAULT_ID = 'efcebe9f-0c31-436b-ba28-e6856c899fcb';
const HOMESERVER_ID = '6c18c4d7-5d38-4ade-bce5-b622cdab1fdd';
const NAS_ID = 'a6cddbcf-b0e0-42c2-a60e-85536e939f1f';
const CLOUD_PAIR_ID = 'ea26f733-a1a1-4b69-8360-c9da09574e47';
const ENGINE_PAIR_ID = 'd266448a-97b8-4a31-a689-ae588fabe9be';
const REKORDBOX_PAIR_ID = '1ec864f6-f8d6-40ad-9fe5-11878d9a87a6';
const NAS_PAIR_ID = '94eb1750-e150-4aa0-b7e3-87afe1da811f';

const LIVE_FOLDER_PAIRS: Record<string, FolderPair[]> = {
  [VAULT_ID]: [
    {
      id: CLOUD_PAIR_ID,
      localPath: 'C:\\PRIMARY_SHARE',
      remoteSubpath: 'PRIMARY_SHARE',
      mode: 'backup',
      enabled: true,
      excludes: [],
    },
  ],
};

const LIVE_DIRECT_TARGETS = [
  { id: HOMESERVER_ID, displayName: 'homeserver' },
  { id: NAS_ID, displayName: 'NasBox (NAS)' },
] as unknown as DirectTarget[];

const LIVE_DIRECT_PAIRS: Record<string, DirectFolderPair[]> = {
  [HOMESERVER_ID]: [
    {
      id: ENGINE_PAIR_ID,
      targetId: HOMESERVER_ID,
      localPath: 'C:\\Users\\sam\\Music\\Engine Library',
      remoteSubpath: 'dj-library/engine-library',
      mode: 'backup',
      enabled: true,
      excludes: [],
      lastSyncedAt: '2026-08-24T02:39:33.498Z',
      lastResult: { at: '2026-08-24T02:39:33.498Z', ok: true, message: '125 file(s) transferred' },
    },
    {
      id: REKORDBOX_PAIR_ID,
      targetId: HOMESERVER_ID,
      localPath: 'C:\\Users\\sam\\Music\\rekordbox',
      remoteSubpath: 'dj-library/rekordbox',
      mode: 'backup',
      enabled: true,
      excludes: [],
      lastSyncedAt: '2026-08-24T02:34:31.172Z',
      lastResult: { at: '2026-08-24T02:34:31.172Z', ok: true, message: 'Up to date' },
    },
  ],
  [NAS_ID]: [
    {
      id: NAS_PAIR_ID,
      targetId: NAS_ID,
      localPath: 'C:\\PRIMARY_SHARE',
      remoteSubpath: 'share/PRIMARY_SHARE',
      mode: 'backup',
      enabled: true,
      excludes: [],
      lastResult: {
        at: '2026-08-24T04:57:00.255Z',
        ok: false,
        message: 'Cancelled',
        cancelled: true,
      },
    },
  ],
};

function deriveLive(): ReturnType<typeof deriveFolders> {
  return deriveFolders({
    folderPairs: LIVE_FOLDER_PAIRS,
    directTargets: LIVE_DIRECT_TARGETS,
    directFolderPairs: LIVE_DIRECT_PAIRS,
    now,
  });
}

void test('the live config: four pairs become exactly three folders', () => {
  const { folders } = deriveLive();
  assert.equal(folders.length, 3);
  assert.deepEqual(
    folders.map((f) => f.localPath),
    ['C:\\PRIMARY_SHARE', 'C:\\Users\\sam\\Music\\Engine Library', 'C:\\Users\\sam\\Music\\rekordbox'],
  );
});

void test('PRIMARY_SHARE merges its cloud and NAS pairs into ONE folder with two destinations', () => {
  // This merge is the whole feature: today it is two unrelated records that happen to share a
  // path, and the old per-pair nesting rule made that shape impossible to express deliberately.
  const { folders } = deriveLive();
  const master = folders.find((f) => f.localPath === 'C:\\PRIMARY_SHARE');
  assert.ok(master !== undefined);
  assert.equal(master.destinations.length, 2);
  assert.deepEqual(
    master.destinations.map((d) => `${d.kind}:${scopeIdOf(d)}`),
    [`scramble:${VAULT_ID}`, `direct:${NAS_ID}`],
  );
});

void test('the folder id is the FIRST constituent pair id — never a fresh uuid', () => {
  // A fresh id orphans `state/<vaultId>/<pairId>/`, which flips needsResync and points the user at
  // --resync; and it drops the live quota hold keyed on this exact id.
  const { folders } = deriveLive();
  assert.equal(folders[0]?.id, CLOUD_PAIR_ID);
  assert.equal(folders[1]?.id, ENGINE_PAIR_ID);
  assert.equal(folders[2]?.id, REKORDBOX_PAIR_ID);
});

void test('every destination id is carried through verbatim', () => {
  const { folders } = deriveLive();
  const ids = folders.flatMap((f) => f.destinations.map((d) => d.id));
  assert.deepEqual(ids, [CLOUD_PAIR_ID, NAS_PAIR_ID, ENGINE_PAIR_ID, REKORDBOX_PAIR_ID]);
});

void test('remoteSubpath is copied verbatim — any change re-uploads ~40 GB and strands the old tree', () => {
  const { folders } = deriveLive();
  const paths = folders.flatMap((f) => f.destinations.map((d) => d.remoteSubpath));
  assert.deepEqual(paths, [
    'PRIMARY_SHARE',
    'share/PRIMARY_SHARE',
    'dj-library/engine-library',
    'dj-library/rekordbox',
  ]);
});

void test('every migrated destination stays one-way — nothing is silently promoted to two-way', () => {
  // DirectFolderPair had no `mode` field at all; inventing `sync` for one would demand a first
  // --resync and start propagating deletions on a folder the user never asked to mirror.
  const { folders } = deriveLive();
  for (const f of folders) {
    for (const d of f.destinations) assert.equal(d.mode, 'backup');
  }
});

void test('lastSyncedAt and lastResult survive the move, including the cancelled flag', () => {
  const { folders } = deriveLive();
  const master = folders.find((f) => f.localPath === 'C:\\PRIMARY_SHARE');
  const nas = master?.destinations.find((d) => d.kind === 'direct');
  assert.equal(nas?.lastSyncedAt, undefined, 'this destination has never completed a run');
  assert.deepEqual(nas?.lastResult, {
    at: '2026-08-24T04:57:00.255Z',
    ok: false,
    summary: 'Cancelled',
    cancelled: true,
  });

  const engine = folders.find((f) => f.localPath.endsWith('Engine Library'));
  assert.equal(engine?.destinations[0]?.lastSyncedAt, '2026-08-24T02:39:33.498Z');
  assert.equal(engine?.destinations[0]?.lastResult?.summary, '125 file(s) transferred');
});

void test('display names come from the folder itself, not the vault or target', () => {
  const { folders } = deriveLive();
  assert.deepEqual(
    folders.map((f) => f.displayName),
    ['PRIMARY_SHARE', 'Engine Library', 'rekordbox'],
  );
});

void test('the merge is recorded as a note, so the migration can log what it did', () => {
  const { notes } = deriveLive();
  assert.equal(notes.length, 1);
  assert.match(notes[0] ?? '', /PRIMARY_SHARE/);
  assert.match(notes[0] ?? '', /NasBox/);
});

void test('deriving twice is a no-op — ids are donated, never generated', () => {
  const a = deriveLive();
  const b = deriveLive();
  assert.deepEqual(a.folders, b.folders);
});

void test('the derived folders are pairwise non-overlapping — the merge is what makes that true', () => {
  // Before the merge, two records both claimed C:\PRIMARY_SHARE, which the new global nesting
  // rule would reject outright. Merging them is what makes the live config legal under it.
  const { folders } = deriveLive();
  const keys = folders.map((f) => f.localPath.toLowerCase());
  assert.equal(new Set(keys).size, keys.length);
});

void test('uploadPriority is lifted onto the FOLDER, not left on one destination', () => {
  // There is exactly one account-wide allowance, so priority orders folders against each other; a
  // direct destination has no allowance to be ordered within.
  const { folders } = deriveFolders({
    folderPairs: {
      [VAULT_ID]: [{ ...LIVE_FOLDER_PAIRS[VAULT_ID]![0]!, uploadPriority: 'first' }],
    },
    directTargets: LIVE_DIRECT_TARGETS,
    directFolderPairs: LIVE_DIRECT_PAIRS,
    now,
  });
  const master = folders.find((f) => f.localPath === 'C:\\PRIMARY_SHARE');
  assert.equal(master?.uploadPriority, 'first');
});

void test('an empty config derives to no folders rather than throwing', () => {
  const { folders, notes } = deriveFolders({
    folderPairs: {},
    directTargets: [],
    directFolderPairs: {},
    now,
  });
  assert.deepEqual(folders, []);
  assert.deepEqual(notes, []);
});
