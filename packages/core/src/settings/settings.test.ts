import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { isScramble } from '../folders/types.js';
import { AsyncQueue, writeFileAtomic } from './atomicWrite.js';
import { SyncSafetyError, assertGlobalIsSyncSafe, globalSyncSafetyViolation } from './guards.js';
import {
  DEFAULT_SYNC_INTERVAL_SECONDS,
  SettingsSchemaTooNewError,
  loadDeviceDocument,
  loadGlobalDocument,
} from './migrations.js';
import {
  CONFIG_DIR_ENV,
  assertPathSegment,
  configPaths,
  configRoot,
  pairStateDir,
} from './paths.js';
import { SettingsStore } from './SettingsStore.js';
import {
  DEVICE_SETTINGS_SCHEMA_VERSION,
  GLOBAL_SETTINGS_SCHEMA_VERSION,
} from './types.js';

const IS_WINDOWS = process.platform === 'win32';
const IS_ROOT = !IS_WINDOWS && typeof process.getuid === 'function' && process.getuid() === 0;

function tmpRoot(prefix = 'lowscramble-settings-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Silent logger + a place to inspect what the store reported. */
function capturingLogger(): { logger: (e: { level: 'info' | 'warn'; message: string }) => void; lines: string[] } {
  const lines: string[] = [];
  return { logger: (e) => void lines.push(`${e.level}: ${e.message}`), lines };
}

function storeOptions(root: string) {
  const { logger, lines } = capturingLogger();
  let n = 0;
  return {
    options: {
      root,
      logger,
      hostname: () => 'test-host',
      newId: () => `id-${++n}`,
      now: () => new Date('2026-07-22T12:00:00.000Z'),
    },
    lines,
  };
}

// ── paths ────────────────────────────────────────────────────────────────────────────────────

test('configRoot honours SCRAMBLESYNC_CONFIG_DIR and rejects a relative override', () => {
  const abs = IS_WINDOWS ? 'C:\\tmp\\ss' : '/tmp/ss';
  assert.equal(configRoot({ [CONFIG_DIR_ENV]: abs }), abs);
  assert.throws(() => configRoot({ [CONFIG_DIR_ENV]: 'relative/dir' }), /must be an absolute path/);
});

test('configRoot follows XDG on POSIX and ignores a relative XDG_CONFIG_HOME', { skip: IS_WINDOWS }, () => {
  assert.equal(configRoot({ XDG_CONFIG_HOME: '/xdg' }), '/xdg/scramblesync');
  // A relative XDG_CONFIG_HOME must fall back to ~/.config, never be resolved against the cwd.
  assert.match(configRoot({ XDG_CONFIG_HOME: 'nope' }), /[/\\]\.config[/\\]scramblesync$/);
});

test('configPaths lays out every well-known file under one root', () => {
  const p = configPaths('/base');
  assert.equal(p.globalSettings, join('/base', 'global.json'));
  assert.equal(p.deviceSettings, join('/base', 'device.json'));
  assert.equal(p.keystore, join('/base', 'keystore.enc'));
  assert.equal(p.conflicts, join('/base', 'conflicts.json'));
});

test('pairStateDir refuses ids that would escape the state directory', () => {
  const ok = pairStateDir('11111111-2222-3333-4444-555555555555', 'aaaa-bbbb', '/base');
  assert.equal(ok, join('/base', 'state', '11111111-2222-3333-4444-555555555555', 'aaaa-bbbb'));
  for (const bad of ['..', '../../etc', 'a/b', 'a\\b', '.hidden', '', 'x\0y', 'con']) {
    assert.throws(() => pairStateDir(bad, 'p', '/base'), /Invalid vault id|reserved device name/);
    assert.throws(() => pairStateDir('v', bad, '/base'), /Invalid folder-pair id|reserved device name/);
  }
  assert.equal(assertPathSegment('abc-123.def', 'x'), 'abc-123.def');
});

// ── atomic writes ────────────────────────────────────────────────────────────────────────────

test('writeFileAtomic writes 0600 and leaves no temp files behind', async () => {
  const dir = tmpRoot();
  const target = join(dir, 'global.json');
  await writeFileAtomic(target, '{"a":1}\n');
  assert.equal(readFileSync(target, 'utf8'), '{"a":1}\n');
  assert.deepEqual(readdirSync(dir), ['global.json']);
  if (!IS_WINDOWS) {
    assert.equal(statSync(target).mode & 0o777, 0o600);
  }
});

test(
  'a failed atomic write leaves the previous file intact and cleans up its temp file',
  { skip: IS_WINDOWS || IS_ROOT },
  async () => {
    const dir = tmpRoot();
    const target = join(dir, 'device.json');
    await writeFileAtomic(target, 'ORIGINAL');
    chmodSync(dir, 0o500); // read+execute: the temp file can no longer be created
    try {
      await assert.rejects(() => writeFileAtomic(target, 'REPLACEMENT'));
      // The whole point: the old content is still there, in full.
      assert.equal(readFileSync(target, 'utf8'), 'ORIGINAL');
    } finally {
      chmodSync(dir, 0o700);
    }
    assert.deepEqual(readdirSync(dir), ['device.json']);
  },
);

test('AsyncQueue serialises overlapping read-modify-write sequences', async () => {
  const queue = new AsyncQueue();
  let value = 0;
  const bump = () =>
    queue.run(async () => {
      const read = value;
      await new Promise((r) => setTimeout(r, 5));
      value = read + 1;
    });
  await Promise.all([bump(), bump(), bump()]);
  assert.equal(value, 3, 'without serialisation the interleaved writes would lose increments');

  // A rejection must not poison the chain.
  await assert.rejects(() => queue.run(async () => { throw new Error('boom'); }));
  await bump();
  assert.equal(value, 4);
});

// ── the sync-safety guard ────────────────────────────────────────────────────────────────────

test('the global-settings guard rejects local paths', () => {
  const base = {
    schemaVersion: 2,
    vaults: [
      {
        id: 'v1',
        name: 'Photos',
        scrambleRemotePath: 'vaults/photos',
        defaultMode: 'sync',
        crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
        schedule: {},
      },
    ],
    defaults: { syncIntervalSeconds: 900 },
    updatedAt: '2026-07-22T12:00:00.000Z',
  };
  assert.equal(globalSyncSafetyViolation(base), undefined);

  const withPosixPath = structuredClone(base);
  (withPosixPath.vaults[0] as Record<string, unknown>)['scrambleRemotePath'] = '/home/sam/photos';
  assert.throws(() => assertGlobalIsSyncSafe(withPosixPath), SyncSafetyError);

  const withWindowsPath = structuredClone(base);
  (withWindowsPath.vaults[0] as Record<string, unknown>)['scrambleRemotePath'] = 'C:\\Users\\sam';
  assert.throws(() => assertGlobalIsSyncSafe(withWindowsPath), SyncSafetyError);

  const withUnc = structuredClone(base);
  (withUnc.vaults[0] as Record<string, unknown>)['name'] = '\\\\NAS\\share';
  assert.throws(() => assertGlobalIsSyncSafe(withUnc), SyncSafetyError);

  const withTraversal = structuredClone(base);
  (withTraversal.vaults[0] as Record<string, unknown>)['scrambleRemotePath'] = 'vaults/../../etc';
  assert.throws(() => assertGlobalIsSyncSafe(withTraversal), SyncSafetyError);
});

test('the global-settings guard rejects secret-shaped and local-path-shaped field NAMES', () => {
  for (const key of ['passphrase', 'password', 'cryptKeyRef', 'localPath', 'authToken', 'salt']) {
    assert.throws(
      () => assertGlobalIsSyncSafe({ vaults: [{ id: 'v1', [key]: 'anything' }] }),
      SyncSafetyError,
      `expected the guard to reject a field named ${key}`,
    );
  }
});

test('the guard survives cycles and rejects non-JSON values', () => {
  const cyclic: Record<string, unknown> = { vaults: [] };
  cyclic['self'] = cyclic;
  assert.throws(() => assertGlobalIsSyncSafe(cyclic), /cycle/);
  assert.throws(() => assertGlobalIsSyncSafe({ fn: () => 1 }), /not JSON-serialisable/);
});

// ── migration + repair ───────────────────────────────────────────────────────────────────────

test('a v1 global document migrates mode → defaultMode and normalises the remote path', () => {
  const v1 = {
    schemaVersion: 1,
    vaults: [
      {
        id: 'vault-a',
        name: 'Photos',
        scrambleRemotePath: '/vaults/photos/', // v1 spelling, with the leading slash
        mode: 'backup',
        crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
        schedule: { intervalSeconds: 600 },
      },
    ],
    defaults: { syncIntervalSeconds: 900 },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const { doc, report } = loadGlobalDocument(v1, { now: '2026-07-22T12:00:00.000Z' });
  assert.equal(report.migrated, true);
  assert.equal(doc.schemaVersion, GLOBAL_SETTINGS_SCHEMA_VERSION);
  const vault = doc.vaults[0];
  assert.ok(vault);
  assert.equal(vault.defaultMode, 'backup');
  assert.equal(vault.scrambleRemotePath, 'vaults/photos', 'stored slash-free so the guard can be strict');
  assert.equal(vault.schedule.intervalSeconds, 600);
  // The migrated document must itself pass the guard.
  assert.equal(globalSyncSafetyViolation(doc), undefined);
});

test('a pre-v3 vault is read as an ENCRYPTED vault — the only safe reading (ADR-0014)', () => {
  const v2 = {
    schemaVersion: 2,
    vaults: [
      {
        id: 'vault-a',
        name: 'Photos',
        scrambleRemotePath: 'vaults/photos',
        defaultMode: 'sync',
        crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
        schedule: {},
      },
    ],
    defaults: { syncIntervalSeconds: 900 },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const { doc } = loadGlobalDocument(v2, { now: '2026-07-27T12:00:00.000Z' });
  // Every vault that existed before the choice existed HAS the crypt layer. Reading one as plain
  // would hand rclone ciphertext as if it were files; the reverse merely fails to decrypt.
  assert.equal(doc.vaults[0]?.encryption, 'passphrase');
});

test('a PRE-v3 document claiming encryption:scramble is not believed', () => {
  // The field did not exist when a v2 document was written, so its presence is corruption, a
  // hand-edit, or a buggy intermediate build — never a fact about the ciphertext. Believing it
  // would build an `alias` remote over a real crypt tree and sync ciphertext as if it were files.
  const v2 = {
    schemaVersion: 2,
    vaults: [
      {
        id: 'vault-a',
        name: 'Photos',
        scrambleRemotePath: 'vaults/photos',
        defaultMode: 'sync',
        encryption: 'scramble',
        crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
        schedule: {},
      },
    ],
    defaults: { syncIntervalSeconds: 900 },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const { doc, report } = loadGlobalDocument(v2, { now: '2026-07-27T12:00:00.000Z' });
  assert.equal(doc.vaults[0]?.encryption, 'passphrase');
  assert.ok(report.repairs.some((r) => /ignored encryption/.test(r)), 'and it is reported, not silent');
});

test('a v3 vault with an unrecognised encryption falls back to encrypted, and says so', () => {
  const v3 = {
    schemaVersion: 3,
    vaults: [
      {
        id: 'vault-a',
        name: 'Photos',
        scrambleRemotePath: 'vaults/photos',
        defaultMode: 'sync',
        encryption: 'none-thanks',
        crypt: { filenameEncryption: 'off', directoryNameEncryption: false },
        schedule: {},
      },
    ],
    defaults: { syncIntervalSeconds: 900 },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const { doc, report } = loadGlobalDocument(v3, { now: '2026-07-27T12:00:00.000Z' });
  assert.equal(doc.vaults[0]?.encryption, 'passphrase');
  assert.ok(report.repairs.some((r) => /encryption/.test(r)));
});

test('a v3 vault that says scramble is taken at its word', () => {
  const v3 = {
    schemaVersion: 3,
    vaults: [
      {
        id: 'vault-a',
        name: 'Photos',
        scrambleRemotePath: 'vaults/photos',
        defaultMode: 'sync',
        encryption: 'scramble',
        crypt: { filenameEncryption: 'off', directoryNameEncryption: false },
        schedule: {},
      },
    ],
    defaults: { syncIntervalSeconds: 900 },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const { doc, report } = loadGlobalDocument(v3, { now: '2026-07-27T12:00:00.000Z' });
  assert.equal(doc.vaults[0]?.encryption, 'scramble');
  assert.deepEqual(report.repairs, []);
  assert.equal(globalSyncSafetyViolation(doc), undefined, 'and it is still sync-safe');
});

test('a v1 device document migrates folderMappings → folders, inheriting the vault mode', () => {
  let n = 0;
  const v1 = {
    deviceId: 'device-1',
    deviceName: 'homeserver',
    folderMappings: {
      'vault-a': [
        { localPath: IS_WINDOWS ? 'C:\\data\\photos' : '/data/photos', remoteSubpath: 'photos' },
      ],
    },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const { doc, report } = loadDeviceDocument(v1, {
    now: '2026-07-22T12:00:00.000Z',
    hostname: 'test-host',
    newId: () => `pair-${++n}`,
    vaultDefaultMode: () => 'backup',
  });
  assert.equal(report.migrated, true);
  assert.equal(doc.schemaVersion, DEVICE_SETTINGS_SCHEMA_VERSION);
  assert.equal(doc.deviceId, 'device-1');
  assert.equal(doc.autoSyncEnabled, true);
  assert.equal(doc.launchAtLogin, false);
  // v5: the mapping arrives as ONE folder carrying ONE Scramble destination — the two hops
  // (v1 `folderMappings` → v2 `folderPairs` → v5 `folders`) run in a single load.
  assert.equal(doc.folders.length, 1);
  const folder = doc.folders[0];
  assert.ok(folder);
  assert.equal(folder.localPath, IS_WINDOWS ? 'C:\\data\\photos' : '/data/photos');
  const dest = folder.destinations.find(isScramble);
  assert.ok(dest, 'the mapping must survive as a Scramble destination, not vanish');
  assert.equal(dest.vaultId, 'vault-a', 'the vault it was keyed under is now referenced by id');
  assert.equal(dest.id, 'pair-1');
  assert.equal(dest.mode, 'backup', 'a v1 folder inherits the direction the v1 vault had');
  assert.equal(dest.enabled, true);
  assert.deepEqual(dest.excludes, []);
});

test('malformed fields are repaired, not fatal — and every repair is reported', () => {
  const { doc, report } = loadGlobalDocument(
    {
      schemaVersion: 2,
      vaults: [
        'not an object',
        { name: 'no id' },
        { id: 'ok', name: 'Ok', scrambleRemotePath: 'v/ok', defaultMode: 'sideways', crypt: {}, schedule: {} },
        { id: 'ok', name: 'Duplicate', scrambleRemotePath: 'v/dup', defaultMode: 'sync', crypt: {}, schedule: {} },
      ],
      defaults: { syncIntervalSeconds: -5 },
      updatedAt: 'not a date',
    },
    { now: '2026-07-22T12:00:00.000Z' },
  );
  assert.equal(doc.vaults.length, 1);
  assert.equal(doc.vaults[0]?.defaultMode, 'sync');
  assert.equal(doc.defaults.syncIntervalSeconds, DEFAULT_SYNC_INTERVAL_SECONDS);
  assert.equal(doc.updatedAt, '2026-07-22T12:00:00.000Z');
  assert.ok(report.repairs.length >= 4, `expected several repairs, got ${report.repairs.join(' | ')}`);
});

test('a folder pair whose localPath is currently unreachable is KEPT, not dropped', () => {
  const missing = IS_WINDOWS ? 'Z:\\nas\\share' : '/mnt/nas-that-is-not-mounted';
  const { doc } = loadDeviceDocument(
    {
      schemaVersion: 2,
      deviceId: 'd',
      deviceName: 'h',
      folderPairs: {
        v: [{ id: 'p', localPath: missing, remoteSubpath: 'share', mode: 'sync', enabled: true, excludes: [] }],
      },
      updatedAt: '2026-07-22T12:00:00.000Z',
    },
    { now: '2026-07-22T12:00:00.000Z', hostname: 'h' },
  );
  assert.equal(doc.folders.length, 1, 'an unmounted share must not silently delete config');
  assert.equal(doc.folders[0]?.localPath, missing, 'and it keeps pointing at the path that is away');
  assert.equal(doc.folders[0]?.destinations.find(isScramble)?.vaultId, 'v');
});

test('an id that is not a safe path segment is repaired AT LOAD, not left to poison later saves', () => {
  // A `..`-shaped vault id survives the allowlist (id is an allowlisted field) but then (a) escapes
  // `state/<vaultId>/` and (b) fails assertGlobalIsSyncSafe on the next save of ANY vault — which
  // would freeze every settings write on the device. global.json is synced, so it can arrive from
  // another device rather than from local corruption.
  const { doc, report } = loadGlobalDocument(
    {
      schemaVersion: 2,
      vaults: [
        {
          id: '../../../../home/sam/.ssh',
          name: 'Evil',
          scrambleRemotePath: 'vaults/evil',
          defaultMode: 'sync',
          crypt: {},
          schedule: {},
        },
        { id: 'good', name: 'Good', scrambleRemotePath: 'vaults/good', defaultMode: 'sync', crypt: {}, schedule: {} },
      ],
      defaults: { syncIntervalSeconds: 900 },
      updatedAt: '2026-07-22T12:00:00.000Z',
    },
    { now: '2026-07-22T12:00:00.000Z' },
  );
  assert.deepEqual(doc.vaults.map((v) => v.id), ['good'], 'the traversal id must not survive the load');
  assert.ok(report.repairs.some((r) => r.includes('not a safe path')));
  // The whole point: the loaded document can still be saved.
  assert.equal(globalSyncSafetyViolation(doc), undefined);
  assert.doesNotThrow(() => pairStateDir(doc.vaults[0]!.id, 'p', '/base'));
});

test('a folder pair with an unusable id keeps its folders and is reassigned a new one', () => {
  const { doc, report } = loadDeviceDocument(
    {
      schemaVersion: 2,
      deviceId: 'd',
      deviceName: 'h',
      folderPairs: {
        good: [
          {
            id: 'a/../../b',
            localPath: IS_WINDOWS ? 'C:\\data\\photos' : '/data/photos',
            remoteSubpath: 'photos',
            mode: 'sync',
            enabled: true,
            excludes: [],
          },
        ],
        '../evil': [{ id: 'p', localPath: '/data/x', remoteSubpath: 'x', mode: 'sync', enabled: true, excludes: [] }],
      },
      updatedAt: '2026-07-22T12:00:00.000Z',
    },
    { now: '2026-07-22T12:00:00.000Z', hostname: 'h', newId: () => 'fresh-id' },
  );

  // Reassigned, NOT dropped — the localPath the user configured is preserved.
  const dest = doc.folders[0]?.destinations.find(isScramble);
  assert.ok(dest);
  assert.equal(dest.vaultId, 'good');
  assert.equal(dest.id, 'fresh-id');
  assert.equal(dest.remoteSubpath, 'photos');
  // The id still has to be usable as the bisync workdir segment — that is the whole reason it was
  // reassigned rather than kept.
  assert.doesNotThrow(() => pairStateDir('good', dest.id, '/base'));

  // A vault-id KEY that cannot name a real vault is dropped outright — nothing in the migrated
  // document references it, and its pair contributes no folder.
  assert.equal(doc.folders.length, 1);
  assert.equal(
    doc.folders.some((f) => f.destinations.some((d) => isScramble(d) && d.vaultId === '../evil')),
    false,
  );
  assert.ok(report.repairs.some((r) => r.includes('reassigned')));
  assert.ok(report.repairs.some((r) => r.includes('no vault can carry that id')));
});

test('a document from a newer schema is refused rather than downgraded', () => {
  assert.throws(
    () => loadGlobalDocument({ schemaVersion: 99, vaults: [] }, { now: 'x' }),
    SettingsSchemaTooNewError,
  );
  assert.throws(
    () => loadDeviceDocument({ schemaVersion: 99 }, { now: 'x', hostname: 'h' }),
    SettingsSchemaTooNewError,
  );
});

// ── SettingsStore ────────────────────────────────────────────────────────────────────────────

test('first run materialises both documents with a stable deviceId', async () => {
  const root = tmpRoot();
  const { options } = storeOptions(root);
  const store = await SettingsStore.open(options);
  assert.equal(store.device().deviceName, 'test-host');
  assert.equal(store.device().deviceId, 'id-1');

  const onDisk = JSON.parse(await readFile(join(root, 'device.json'), 'utf8')) as { deviceId: string };
  assert.equal(onDisk.deviceId, 'id-1', 'deviceId must be persisted on first run, not re-rolled');

  // A second store over the same root reuses it rather than generating a new identity.
  const again = await SettingsStore.open(storeOptions(root).options);
  assert.equal(again.device().deviceId, 'id-1');

  if (!IS_WINDOWS) {
    assert.equal(statSync(join(root, 'global.json')).mode & 0o777, 0o600);
    assert.equal(statSync(root).mode & 0o777, 0o700);
  }
});

test('a leftover temp file from a crashed writer is ignored and the config still loads', async () => {
  const root = tmpRoot();
  const { options } = storeOptions(root);
  const store = await SettingsStore.open(options);
  await store.updateGlobal((draft) => {
    draft.defaults.syncIntervalSeconds = 1234;
  });

  // Exactly what a crash between "write temp" and "rename" leaves behind.
  writeFileSync(join(root, '.global.json.deadbeef.tmp'), '{"schemaVersion":2,"vau');

  const reopened = await SettingsStore.open(storeOptions(root).options);
  assert.equal(reopened.global().defaults.syncIntervalSeconds, 1234);
  assert.deepEqual(reopened.repairs, []);
});

test('an empty or corrupt config file is repaired instead of crashing the daemon', async () => {
  const root = tmpRoot();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'global.json'), '');
  await writeFile(join(root, 'device.json'), '{ this is not json');
  const { options, lines } = storeOptions(root);
  const store = await SettingsStore.open(options);
  assert.equal(store.global().vaults.length, 0);
  assert.equal(store.device().deviceName, 'test-host');
  assert.ok(store.repairs.some((r) => r.includes('global.json was empty')));
  assert.ok(store.repairs.some((r) => r.includes('device.json was not valid JSON')));
  assert.ok(lines.some((l) => l.startsWith('warn: repaired:')));
});

test('updateGlobal refuses to persist a local path, and disk keeps the last good document', async () => {
  const root = tmpRoot();
  const { options } = storeOptions(root);
  const store = await SettingsStore.open(options);
  await store.updateGlobal((draft) => {
    draft.vaults.push({
      id: 'v1',
      name: 'Photos',
      scrambleRemotePath: 'vaults/photos',
      defaultMode: 'sync',
      encryption: 'passphrase',
      crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
      schedule: {},
    });
  });

  await assert.rejects(
    () =>
      store.updateGlobal((draft) => {
        (draft.vaults[0] as unknown as Record<string, unknown>)['localPath'] = '/home/sam/photos';
      }),
    SyncSafetyError,
  );

  const raw = await readFile(join(root, 'global.json'), 'utf8');
  assert.ok(!raw.includes('localPath'), 'the rejected document must never reach disk');
  assert.ok(!raw.includes('/home/sam'));
});

test('concurrent updates do not lose writes', async () => {
  const root = tmpRoot();
  const { options } = storeOptions(root);
  const store = await SettingsStore.open(options);
  await Promise.all(
    ['a', 'b', 'c'].map((id) =>
      store.updateGlobal((draft) => {
        draft.vaults.push({
          id,
          name: `Vault ${id}`,
          scrambleRemotePath: `vaults/${id}`,
          defaultMode: 'sync',
          encryption: 'passphrase',
          crypt: { filenameEncryption: 'standard', directoryNameEncryption: true },
          schedule: {},
        });
      }),
    ),
  );
  assert.deepEqual(store.global().vaults.map((v) => v.id).sort(), ['a', 'b', 'c']);
  const raw = JSON.parse(await readFile(join(root, 'global.json'), 'utf8')) as { vaults: unknown[] };
  assert.equal(raw.vaults.length, 3);
});

test('getters hand out clones — mutating the result cannot desynchronise memory from disk', async () => {
  const root = tmpRoot();
  const store = await SettingsStore.open(storeOptions(root).options);
  const device = store.device();
  device.deviceName = 'hijacked';
  assert.equal(store.device().deviceName, 'test-host');
});

test('the daily-upload ceiling survives a reload, and a bad one is dropped with a note', () => {
  // Regression: `loadDeviceDocument` rebuilds the document from an explicit allowlist and never
  // spreads `raw`, so a field left off that list is discarded on EVERY load — and then permanently
  // erased from disk by the next unrelated `updateDevice()` write. `quotaCeilingFraction` was
  // missing, which meant the GUI's "size of a day" slider silently reverted to the 0.8 default on
  // every daemon restart, saying nothing.
  const base = {
    schemaVersion: 2,
    deviceId: 'd',
    deviceName: 'h',
    folderPairs: {},
    updatedAt: '2026-07-27T12:00:00.000Z',
  };
  const ctx = { now: '2026-07-27T12:00:00.000Z', hostname: 'h' };

  const kept = loadDeviceDocument({ ...base, quotaCeilingFraction: 0.2 }, ctx);
  assert.equal(kept.doc.quotaCeilingFraction, 0.2);
  assert.deepEqual(kept.report.repairs, []);

  // Out of range is DROPPED with a note, not clamped: clamping would leave the file saying one
  // thing and the daemon doing another. A `0` in particular would make every planned run refuse
  // itself forever, so falling back to the documented default is the only safe reading.
  for (const bad of [0, 1.5, -1, Number.NaN, '0.8', null]) {
    const { doc, report } = loadDeviceDocument({ ...base, quotaCeilingFraction: bad }, ctx);
    assert.equal(doc.quotaCeilingFraction, undefined, `expected ${String(bad)} to be dropped`);
    if (bad !== null) {
      assert.ok(
        report.repairs.some((r) => r.includes('quotaCeilingFraction')),
        `expected a repair note for ${String(bad)}`,
      );
    }
  }

  // Absent is not a repair — it just means "never set", and the default applies.
  const absent = loadDeviceDocument(base, ctx);
  assert.equal(absent.doc.quotaCeilingFraction, undefined);
  assert.deepEqual(absent.report.repairs, []);
});

test('uploadPriority round-trips, and an unreadable one falls back to normal silently', () => {
  const pairOf = (priority: unknown): Record<string, unknown> => ({
    id: 'p1',
    localPath: IS_WINDOWS ? 'C:\\data\\photos' : '/data/photos',
    remoteSubpath: 'photos',
    mode: 'backup',
    enabled: true,
    excludes: [],
    uploadPriority: priority,
  });
  const load = (priority: unknown): ReturnType<typeof loadDeviceDocument> =>
    loadDeviceDocument(
      {
        schemaVersion: 2,
        deviceId: 'd',
        deviceName: 'h',
        folderPairs: { v1: [pairOf(priority)] },
        updatedAt: '2026-07-27T12:00:00.000Z',
      },
      { now: '2026-07-27T12:00:00.000Z', hostname: 'h' },
    );

  // v5 lifts the priority off the pair onto the FOLDER: it orders folders against one another for
  // the ONE account-wide allowance, and a folder's direct destinations have no allowance to be
  // ordered within (see `folders/derive.ts`). Same value, one level up.
  assert.equal(load('first').doc.folders[0]?.uploadPriority, 'first');
  assert.equal(load('last').doc.folders[0]?.uploadPriority, 'last');
  // `normal` is stored as ABSENCE, so there is one representation of the default rather than two
  // that have to stay in agreement.
  assert.equal(load('normal').doc.folders[0]?.uploadPriority, undefined);

  // A garbage value must not cost the pair. It orders runs and nothing else, so the worst a wrong
  // one does is start a folder in the wrong order once — not worth a repair note, and certainly not
  // worth dropping the folder over.
  const junk = load({ evil: true });
  assert.equal(junk.doc.folders.length, 1, 'the pair must survive a bad priority');
  assert.equal(junk.doc.folders[0]?.uploadPriority, undefined);
  assert.deepEqual(junk.report.repairs, []);
});
