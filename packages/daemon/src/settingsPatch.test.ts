/**
 * The persisting half of `settings.set` — see `handler.test.ts` for the validating half.
 *
 * Regression suite for a bug found live: `{op:'settings.set', patch:{…resticPath…}}` answered `ok`
 * and wrote nothing at all, so the daemon kept reporting "restic could not be started" and the only
 * working fix was a user-level `SCRAMBLESYNC_RESTIC_PATH`. Two things had to be true for that write
 * to land, and both are covered here: the field has to reach `Daemon.patchSettings`, and
 * `patchSettings` has to put it in the document in the shape the loader reads back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DEVICE_SETTINGS_SCHEMA_VERSION, type DeviceSettings } from '@lowscramble/core';
import { applyBinaryPath } from './daemon.js';

function draft(): DeviceSettings {
  return {
    // The constant, never a literal: a hard-coded version here silently became a *lie* at v5 (the
    // fixture claimed v4 while carrying whatever shape the type had), which is exactly the drift
    // that let the v4→v5 folder migration land with these tests uncompiled.
    schemaVersion: DEVICE_SETTINGS_SCHEMA_VERSION,
    deviceId: 'd1',
    deviceName: 'test',
    folders: [],
    directTargets: [],
    machineBackups: [],
    autoSyncEnabled: true,
    launchAtLogin: false,
    updatedAt: '2026-08-21T00:00:00.000Z',
  };
}

void test('a path in the patch lands in the document', () => {
  const device = draft();
  applyBinaryPath(device, 'resticPath', '/opt/restic/restic');
  assert.equal(device.resticPath, '/opt/restic/restic');
});

void test('a field absent from the patch is left alone, not cleared', () => {
  // `undefined` is "not in this patch". A partial write must not erase everything it did not
  // mention — the whole document is rebuilt field by field on the next load, so a stray delete here
  // is permanent.
  const device = { ...draft(), resticPath: '/opt/restic/restic' };
  applyBinaryPath(device, 'resticPath', undefined);
  assert.equal(device.resticPath, '/opt/restic/restic');
});

void test('null and empty string both clear the field rather than storing a blank path', () => {
  // "Resolve it via PATH" is the ABSENCE of the field — the same shape the settings loader's
  // `absolutePathOrDrop` produces for a blank one. Storing `''` would round-trip through
  // `device.json` as a path that every resolver then has to special-case.
  for (const cleared of [null, '', '   '] as const) {
    const device = { ...draft(), rclonePath: '/usr/bin/rclone' };
    applyBinaryPath(device, 'rclonePath', cleared);
    assert.equal('rclonePath' in device, false, `${JSON.stringify(cleared)} must delete the key`);
  }
});

void test('the three binary fields are independent', () => {
  const device = draft();
  applyBinaryPath(device, 'rclonePath', '/usr/bin/rclone');
  applyBinaryPath(device, 'scrambleCliPath', '/usr/bin/scramble-cli');
  applyBinaryPath(device, 'resticPath', '/usr/bin/restic');
  assert.deepEqual(
    { r: device.rclonePath, s: device.scrambleCliPath, t: device.resticPath },
    { r: '/usr/bin/rclone', s: '/usr/bin/scramble-cli', t: '/usr/bin/restic' },
  );
});
