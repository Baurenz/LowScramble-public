/**
 * Real restic e2e: proves the actual restic binary's `--tag` filter scopes a machine's own restore
 * points, and that a stray, differently-tagged snapshot in the SAME repository is excluded.
 *
 * Every other backup test in this package spawns a stand-in for restic (a Node one-liner playing
 * the part, in `ResticRunner.test`'s coverage of `ResticRunner.backup`) — right for proving OUR
 * argv-building and JSON parsing, wrong for proving restic's OWN `--tag` semantics, which is
 * exactly what this bug was about: `--host` alone cannot separate a machine's own snapshots from
 * an unrelated one that merely shares its host (see `MACHINE_TAG_PREFIX`'s doc for the live
 * incident this reproduces — a stray `roundtrip-test` snapshot counted as a real machine's restore
 * point). So this one test runs the real, installed restic against a real, disposable, on-disk
 * repository — no cloud, no bridge, no secrets, nothing that outlives this process.
 *
 * Skipped (never failed) when no restic binary can be found. `SCRAMBLESYNC_RESTIC_PATH`, then
 * `PATH` — the same precedence `resolveResticBinary` in `packages/daemon/src/machineBackups.ts`
 * uses — decide whether this machine can run it; a CI box without restic installed must not be
 * broken by this test. Set that env var to point at a restic binary to run it for real.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SEED_TAG, machineTagFor } from './types.js';
import { buildBackupArgs, buildInitArgs, buildSnapshotsArgs, parseRestorePoints } from './ResticRunner.js';

/**
 * Same precedence the daemon uses, reimplemented rather than imported so this core-package test
 * carries no dependency on `@lowscramble/daemon`.
 */
function resolveTestResticBinary(): string {
  const override = process.env['SCRAMBLESYNC_RESTIC_PATH']?.trim();
  return override !== undefined && override.length > 0 ? override : 'restic';
}

const RESTIC_BINARY = resolveTestResticBinary();

function resticAvailable(binary: string): boolean {
  try {
    const probe = spawnSync(binary, ['version'], { stdio: 'ignore', windowsHide: true });
    return probe.error === undefined && probe.status === 0;
  } catch {
    return false;
  }
}

const AVAILABLE = resticAvailable(RESTIC_BINARY);

/**
 * A minimal real-process capture — this test's own copy of the daemon's `captureRestic`, kept
 * deliberately tiny (no timeout, no interrupt handling) since every call here is a short command
 * against a local, on-disk repository with nothing to hang on.
 */
function runRestic(
  args: string[],
  env: NodeJS.ProcessEnv,
): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(RESTIC_BINARY, args, { env, encoding: 'utf8', windowsHide: true });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

void test(
  "restic's own --tag filter scopes a machine's restore points to its own tag (live restic)",
  {
    skip: AVAILABLE
      ? false
      : `no restic binary found (checked ${JSON.stringify(RESTIC_BINARY)}) — set ` +
        'SCRAMBLESYNC_RESTIC_PATH to a restic binary to run this test',
  },
  async () => {
    const base = await mkdtemp(join(tmpdir(), 'lowscramble-restic-e2e-'));
    try {
      const repo = join(base, 'repo');
      const srcA = join(base, 'src-a');
      const srcStray = join(base, 'src-stray');
      await mkdir(srcA, { recursive: true });
      await mkdir(srcStray, { recursive: true });
      await writeFile(join(srcA, 'a.txt'), 'the real machine backup');
      await writeFile(join(srcStray, 'b.txt'), 'an unrelated one-off restic backup run');

      // A local on-disk repository, deliberately not the rclone-over-bridge form
      // `resticRepositorySpec`/`buildResticEnv` build for production — that machinery is covered
      // (and asserted against a fake remote) elsewhere; the only thing under test here is whether
      // real restic's `--tag` filter behaves the way `buildSnapshotsArgs`'s callers now assume,
      // and a local repository proves exactly that with nothing extra in the way.
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        RESTIC_REPOSITORY: repo,
        RESTIC_PASSWORD: 'lowscramble-e2e-test-passphrase',
      };

      const init = runRestic(buildInitArgs(), env);
      assert.equal(init.code, 0, `restic init failed: ${init.stderr}`);

      const machineTag = machineTagFor('e2e-machine-a');

      // The real machine backup: carries its own machine tag, exactly as `Daemon#spawnMachineRun`
      // now stamps it UNCONDITIONALLY, plus SEED_TAG the way a first (seeding) run does.
      const backupReal = runRestic(
        buildBackupArgs({
          sourcePaths: [srcA],
          os: 'other',
          host: 'e2e-host',
          tags: [machineTag, SEED_TAG],
        }),
        env,
      );
      assert.equal(backupReal.code, 0, `restic backup (real) failed: ${backupReal.stderr}`);

      // The stray snapshot: same repository, same host, NO machine tag — the exact shape of the
      // live incident (a one-off manual `restic backup C:\ffmpeg` run, tagged only
      // `roundtrip-test`, that landed beside the real machine backup and was wrongly counted as
      // its restore point).
      const backupStray = runRestic(
        buildBackupArgs({
          sourcePaths: [srcStray],
          os: 'other',
          host: 'e2e-host',
          tags: ['roundtrip-test'],
        }),
        env,
      );
      assert.equal(backupStray.code, 0, `restic backup (stray) failed: ${backupStray.stderr}`);

      // Unscoped listing: the bug, reproduced against real restic. Both snapshots are really in
      // the repository, and `--host` alone (what `listRestorePoints` used before this fix) cannot
      // tell them apart — they share a host.
      const unscoped = runRestic(buildSnapshotsArgs({ host: 'e2e-host' }), env);
      assert.equal(unscoped.code, 0, `restic snapshots failed: ${unscoped.stderr}`);
      const unscopedPoints = parseRestorePoints(unscoped.stdout);
      assert.equal(unscopedPoints.length, 2, 'both the real and the stray snapshot exist in the repo');

      // Scoped listing: the fix. Only the machine's own tag comes back.
      const scoped = runRestic(buildSnapshotsArgs({ host: 'e2e-host', tag: machineTag }), env);
      assert.equal(scoped.code, 0, `restic snapshots --tag failed: ${scoped.stderr}`);
      const scopedPoints = parseRestorePoints(scoped.stdout);
      assert.equal(scopedPoints.length, 1, "the stray snapshot must not be counted as this machine's own");
      const [only] = scopedPoints;
      assert.ok(only !== undefined);
      assert.ok(only.tags.includes(machineTag), 'the one snapshot returned must be the tagged one');
      assert.ok(!only.tags.includes('roundtrip-test'), 'never the stray one');
      // restic's `--tag` is an "includes" filter, not an exact-set match (confirmed live against
      // 0.19.1, see `buildSnapshotsArgs`'s doc) — the machine tag alone is enough to match even
      // though this snapshot also carries SEED_TAG.
      assert.ok(only.tags.includes(SEED_TAG));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
