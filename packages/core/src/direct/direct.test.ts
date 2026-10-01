import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { isDirect } from '../folders/types.js';
import { SettingsStore } from '../settings/SettingsStore.js';
import { loadDeviceDocument } from '../settings/migrations.js';
import { DEVICE_SETTINGS_SCHEMA_VERSION } from '../settings/types.js';
import { buildDirectTargetRemoteEnv, remoteNameForDirectTarget } from '../transport/DirectRemotes.js';
import { sftpRemote } from '../rclone/env.js';
import { VaultValidationError } from '../vaults/validation.js';
import { DirectTargetManager, DirectTargetNotFoundError } from './DirectTargetManager.js';
import type { DirectTarget } from './types.js';

function tmpRoot(prefix = 'lowscramble-direct-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const TARGET: DirectTarget = {
  id: '3f1c9a20-0000-4000-8000-000000000001',
  displayName: 'homeserver',
  host: '100.80.0.42',
  sshUser: 'sam',
  sshKeyPath: '/home/test/.ssh/id_rsa',
  defaultRemoteBasePath: 'dj-library',
  createdAt: '2026-08-15T10:00:00.000Z',
  updatedAt: '2026-08-15T10:00:00.000Z',
};

/**
 * `data` is deliberately a SEPARATE temp dir from the config root: `resolveLocalDirectory` refuses
 * any folder inside LowScramble's own config directory (it would sync the keystore), so a test that
 * reuses the config root as a sync source is testing the guard, not the manager.
 */
async function openManager(): Promise<{ manager: DirectTargetManager; data: string }> {
  const root = tmpRoot('lowscramble-direct-cfg-');
  const data = tmpRoot('lowscramble-direct-data-');
  const settings = await SettingsStore.open({ root, logger: () => undefined });
  return { manager: new DirectTargetManager({ settings, configDir: root }), data };
}

// ── the sftp remote ──────────────────────────────────────────────────────────

void test('sftpRemote produces an env-only sftp definition with no secret in it', () => {
  const def = sftpRemote({
    host: '100.80.0.42',
    user: 'sam',
    keyFile: '/home/test/.ssh/id_rsa',
    knownHostsFile: '/home/test/.ssh/known_hosts',
  });
  assert.equal(def.type, 'sftp');
  // Exhaustive by construction: key-file auth only, so an exact match is also the proof that no
  // password-shaped parameter (`pass`, `key_pem`) is emitted for anything to leak or to obscure.
  assert.deepEqual(def.parameters, {
    host: '100.80.0.42',
    user: 'sam',
    key_file: '/home/test/.ssh/id_rsa',
    known_hosts_file: '/home/test/.ssh/known_hosts',
    disable_hashcheck: 'true',
  });
});

void test('sftpRemote ALWAYS disables the sftp hash check — rclone deletes uploads without it', () => {
  // Not a tuning knob. rclone verifies an sftp upload by running `md5sum` as a shell command, which
  // on a server whose shell and SFTP roots differ (Synology: `/volume1/Laurenz/x` vs `Laurenz/x`)
  // returns "No such file or directory"; rclone reads the empty result as the destination hash,
  // declares the file "corrupted on transfer", and REMOVES the copy it just uploaded. Observed live
  // 2026-08-26: 352 errors, 0 files completed, destination empty. See `sftpRemote`'s own doc block.
  for (const def of [
    sftpRemote({ host: 'nas', user: 'Laurenz', keyFile: '/k' }),
    sftpRemote({ host: 'nas', user: 'Laurenz', keyFile: '/k', port: 2222 }),
    sftpRemote({ host: 'nas', user: 'Laurenz', keyFile: '/k', knownHostsFile: '/kh' }),
  ]) {
    assert.equal(def.parameters['disable_hashcheck'], 'true');
  }
});

void test('sftpRemote omits port and known_hosts_file rather than emitting empty values', () => {
  const def = sftpRemote({ host: 'nas', user: 'Laurenz', keyFile: '/k' });
  assert.equal('port' in def.parameters, false);
  assert.equal('known_hosts_file' in def.parameters, false);
});

void test('sftpRemote carries an explicit port through as a string', () => {
  const def = sftpRemote({ host: 'nas', user: 'Laurenz', keyFile: '/k', port: 2222 });
  assert.equal(def.parameters['port'], '2222');
});

void test('a direct target gets a `d_`-prefixed remote name distinct from a vault of the same id', async () => {
  const name = remoteNameForDirectTarget(TARGET.id);
  assert.equal(name, 'd_3f1c9a20_0000_4000_8000_000000000001');
  // Same id through the vault namer must not collide — the two id spaces are independent.
  const { remoteNameForVault } = await import('../rclone/env.js');
  assert.notEqual(name, remoteNameForVault(TARGET.id));
});

void test('buildDirectTargetRemoteEnv emits RCLONE_CONFIG_* for exactly one remote', () => {
  const built = buildDirectTargetRemoteEnv(TARGET);
  const prefix = `RCLONE_CONFIG_${built.remoteName.toUpperCase()}_`;
  assert.equal(built.env[`${prefix}TYPE`], 'sftp');
  assert.equal(built.env[`${prefix}HOST`], '100.80.0.42');
  assert.equal(built.env[`${prefix}USER`], 'sam');
  assert.equal(built.env[`${prefix}KEY_FILE`], '/home/test/.ssh/id_rsa');
  // No base remote, no crypt layer: a direct target is a single self-contained remote, unlike a
  // vault's crypt-over-webdav stack.
  const remotes = new Set(
    Object.keys(built.env).map((key) => key.replace(/^RCLONE_CONFIG_/, '').split('_TYPE')[0]),
  );
  assert.equal(Object.keys(built.env).filter((k) => k.endsWith('_TYPE')).length, 1, inspect(remotes));
});

// ── the manager ──────────────────────────────────────────────────────────────

void test('a target round-trips through device settings and is retrievable', async () => {
  const { manager } = await openManager();
  const created = await manager.createTarget({
    displayName: 'homeserver',
    host: '100.80.0.42',
    sshUser: 'sam',
    sshKeyPath: '/home/test/.ssh/id_rsa',
    defaultRemoteBasePath: 'dj-library',
  });
  assert.equal(manager.list().length, 1);
  assert.equal(manager.require(created.id).displayName, 'homeserver');
  assert.equal(manager.require(created.id).defaultRemoteBasePath, 'dj-library');
});

void test('an unknown target id throws rather than returning an empty shape', async () => {
  const { manager } = await openManager();
  assert.throws(() => manager.require('nope'), DirectTargetNotFoundError);
  assert.equal(manager.get('nope'), undefined);
});

void test('two targets cannot share a display name', async () => {
  const { manager } = await openManager();
  const base = {
    host: 'h',
    sshUser: 'u',
    sshKeyPath: '/k',
  };
  await manager.createTarget({ displayName: 'homeserver', ...base });
  await assert.rejects(
    () => manager.createTarget({ displayName: 'HOMESERVER', ...base }),
    VaultValidationError,
  );
});

void test('removing a target drops its folder pairs with it', async () => {
  const { manager, data } = await openManager();
  const target = await manager.createTarget({
    displayName: 'homeserver',
    host: 'h',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  const local = join(data, 'music');
  await mkdir(local, { recursive: true });
  await manager.addFolder({ targetId: target.id, localPath: local });
  assert.equal(manager.listFolders(target.id).length, 1);

  await manager.removeTarget(target.id);
  assert.equal(manager.list().length, 0);
  assert.equal(manager.listAllFolders().length, 0);
});

void test('two pairs on one target may not overlap locally', async () => {
  const { manager, data } = await openManager();
  const target = await manager.createTarget({
    displayName: 'homeserver',
    host: 'h',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  const parent = join(data, 'music');
  const child = join(parent, 'engine');
  await mkdir(child, { recursive: true });

  await manager.addFolder({ targetId: target.id, localPath: parent });
  await assert.rejects(
    () => manager.addFolder({ targetId: target.id, localPath: child, remoteSubpath: 'other' }),
    VaultValidationError,
  );
});

void test('two pairs on one target may not overlap remotely', async () => {
  const { manager, data } = await openManager();
  const target = await manager.createTarget({
    displayName: 'homeserver',
    host: 'h',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  const a = join(data, 'a');
  const b = join(data, 'b');
  await mkdir(a, { recursive: true });
  await mkdir(b, { recursive: true });

  await manager.addFolder({ targetId: target.id, localPath: a, remoteSubpath: 'dj' });
  await assert.rejects(
    () => manager.addFolder({ targetId: target.id, localPath: b, remoteSubpath: 'dj/engine' }),
    VaultValidationError,
  );
});

void test('addFolder defaults to backup mode, and honours an explicit two-way request', async () => {
  const { manager, data } = await openManager();
  const target = await manager.createTarget({
    displayName: 'homeserver',
    host: 'h',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  const a = join(data, 'a');
  const b = join(data, 'b');
  await mkdir(a, { recursive: true });
  await mkdir(b, { recursive: true });

  const defaulted = await manager.addFolder({ targetId: target.id, localPath: a });
  assert.equal(defaulted.mode, 'backup');

  const twoWay = await manager.addFolder({ targetId: target.id, localPath: b, mode: 'sync' });
  assert.equal(twoWay.mode, 'sync');
});

void test('updateFolder can promote a pair to two-way and back', async () => {
  const { manager, data } = await openManager();
  const target = await manager.createTarget({
    displayName: 'homeserver',
    host: 'h',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  const local = join(data, 'music');
  await mkdir(local, { recursive: true });
  const pair = await manager.addFolder({ targetId: target.id, localPath: local });
  assert.equal(pair.mode, 'backup');

  const promoted = await manager.updateFolder(target.id, pair.id, { mode: 'sync' });
  assert.equal(promoted.mode, 'sync');

  const demoted = await manager.updateFolder(target.id, pair.id, { mode: 'backup' });
  assert.equal(demoted.mode, 'backup');
});

void test('a folder may not gain a second two-way destination (ADR-0005)', async () => {
  // Two different targets, same local folder: legal to have both as destinations of one folder
  // (`assertFoldersDoNotNest` groups by local path, not by target), but at most one may be two-way —
  // two-way means "either side may be newer", and bisync resolves that against exactly one peer.
  const { manager, data } = await openManager();
  const home = await manager.createTarget({
    displayName: 'homeserver',
    host: 'h1',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  const nas = await manager.createTarget({
    displayName: 'nas',
    host: 'h2',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  const local = join(data, 'music');
  await mkdir(local, { recursive: true });

  await manager.addFolder({ targetId: home.id, localPath: local, remoteSubpath: 'a', mode: 'sync' });
  await assert.rejects(
    () => manager.addFolder({ targetId: nas.id, localPath: local, remoteSubpath: 'b', mode: 'sync' }),
    VaultValidationError,
  );
  // A one-way second destination on the same folder is exactly the supported shape — must still work.
  const backup = await manager.addFolder({ targetId: nas.id, localPath: local, remoteSubpath: 'b' });
  assert.equal(backup.mode, 'backup');
});

void test('recordSyncResult advances lastSyncedAt only on success', async () => {
  const { manager, data } = await openManager();
  const target = await manager.createTarget({
    displayName: 'homeserver',
    host: 'h',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  const local = join(data, 'music');
  await mkdir(local, { recursive: true });
  const pair = await manager.addFolder({ targetId: target.id, localPath: local });

  await manager.recordSyncResult(target.id, pair.id, {
    at: '2026-08-15T12:00:00.000Z',
    ok: true,
    message: 'Sent 3 files',
  });
  assert.equal(manager.getFolder(target.id, pair.id)?.lastSyncedAt, '2026-08-15T12:00:00.000Z');

  // A failure records WHAT happened but must not make the folder look freshly synced.
  await manager.recordSyncResult(target.id, pair.id, {
    at: '2026-08-15T13:00:00.000Z',
    ok: false,
    message: 'Connection refused',
  });
  const after = manager.getFolder(target.id, pair.id);
  assert.equal(after?.lastSyncedAt, '2026-08-15T12:00:00.000Z');
  assert.equal(after?.lastResult?.ok, false);
  assert.equal(after?.lastResult?.at, '2026-08-15T13:00:00.000Z');
});

void test('recordSyncResult for a pair removed mid-run is a no-op, not a throw', async () => {
  const { manager } = await openManager();
  const target = await manager.createTarget({
    displayName: 'homeserver',
    host: 'h',
    sshUser: 'u',
    sshKeyPath: '/k',
  });
  await manager.recordSyncResult(target.id, 'gone', {
    at: '2026-08-15T12:00:00.000Z',
    ok: true,
    message: 'x',
  });
});

// ── settings migration ───────────────────────────────────────────────────────

void test('a pre-v3 device document loads with empty direct-target collections', () => {
  const { doc, report } = loadDeviceDocument(
    { schemaVersion: 2, deviceId: 'd1', deviceName: 'host', folderPairs: {} },
    { now: '2026-08-15T00:00:00.000Z', hostname: 'host' },
  );
  assert.equal(report.migrated, true);
  assert.equal(doc.schemaVersion, DEVICE_SETTINGS_SCHEMA_VERSION);
  assert.deepEqual(doc.directTargets, []);
  // v5 collapsed `directFolderPairs` into `folders` — a document that had no direct pairs to
  // migrate must produce no folders either, rather than a phantom one.
  assert.deepEqual(doc.folders, []);
});

void test('direct targets survive a load round trip', () => {
  const { doc } = loadDeviceDocument(
    {
      // Pinned at 4 ON PURPOSE: this is the LEGACY input shape, and `directFolderPairs` only means
      // anything below v5. Written as `DEVICE_SETTINGS_SCHEMA_VERSION`, the same literal would
      // claim to be a v5 document carrying a key v5 does not read — the loader would ignore the
      // pair entirely and the test would prove nothing.
      schemaVersion: 4,
      deviceId: 'd1',
      deviceName: 'host',
      folderPairs: {},
      directTargets: [TARGET],
      directFolderPairs: {
        [TARGET.id]: [
          {
            id: 'p1',
            targetId: TARGET.id,
            localPath: process.platform === 'win32' ? 'C:\\music' : '/music',
            remoteSubpath: 'dj-library/engine-library',
            enabled: true,
            excludes: [],
          },
        ],
      },
    },
    { now: '2026-08-15T00:00:00.000Z', hostname: 'host' },
  );
  assert.equal(doc.directTargets.length, 1);
  assert.equal(doc.directTargets[0]?.host, '100.80.0.42');

  // The pair itself now lives as a DESTINATION on the folder that owns the local path. Same fact,
  // new shape: the direct pair for this target survived the load with its remote root intact.
  const dests = doc.folders.flatMap((f) => f.destinations).filter(isDirect);
  assert.equal(dests.length, 1);
  const dest = dests[0];
  assert.ok(dest);
  assert.equal(dest.targetId, TARGET.id);
  assert.equal(dest.remoteSubpath, 'dj-library/engine-library');
  // `p1` is carried through verbatim rather than regenerated — it keys the destination's own
  // baseline/workdir, so a fresh id would strand it (folders/derive.ts).
  assert.equal(dest.id, 'p1');
  // A direct pair had no `mode` field at all, and every one that exists today is one-way.
  assert.equal(dest.mode, 'backup');
});

void test('a target with no host is dropped with a repair note rather than loaded half-formed', () => {
  const { doc, report } = loadDeviceDocument(
    {
      schemaVersion: DEVICE_SETTINGS_SCHEMA_VERSION,
      deviceId: 'd1',
      deviceName: 'host',
      folderPairs: {},
      directTargets: [{ ...TARGET, host: undefined }],
    },
    { now: '2026-08-15T00:00:00.000Z', hostname: 'host' },
  );
  assert.equal(doc.directTargets.length, 0);
  assert.ok(report.repairs.some((line) => line.includes('missing host')));
});

void test('folder pairs keyed by an unknown target id are dropped', () => {
  const { doc, report } = loadDeviceDocument(
    {
      // Legacy shape ⇒ legacy version, same reasoning as the round-trip test above.
      schemaVersion: 4,
      deviceId: 'd1',
      deviceName: 'host',
      folderPairs: {},
      directTargets: [],
      directFolderPairs: {
        'ghost-target': [
          {
            id: 'p1',
            localPath: process.platform === 'win32' ? 'C:\\music' : '/music',
            remoteSubpath: 'x',
            enabled: true,
            excludes: [],
          },
        ],
      },
    },
    { now: '2026-08-15T00:00:00.000Z', hostname: 'host' },
  );
  // Dropped means dropped: nothing in the migrated document points at the ghost target, and the
  // orphaned pair leaves no folder behind either (a folder IS its destinations).
  assert.deepEqual(
    doc.folders.flatMap((f) => f.destinations).filter((d) => isDirect(d) && d.targetId === 'ghost-target'),
    [],
  );
  assert.deepEqual(doc.folders, []);
  assert.ok(report.repairs.some((line) => line.includes('no such direct target')));
});

// `inspect` is only used in one assertion message above; import kept local to avoid a top-level
// dependency the rest of the file does not need.
function inspect(value: unknown): string {
  return JSON.stringify([...(value as Set<string>)]);
}
