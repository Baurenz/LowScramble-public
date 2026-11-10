/**
 * Exact-argv tests for the sync engine's rclone invocations.
 *
 * These assert the **whole array**, not "contains --conflict-resolve". A missing or reordered flag
 * here is a data-loss bug, and a containment assertion would happily pass a command that also
 * carried `--force`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  backupDirFor,
  buildBackupArgs,
  buildBisyncArgs,
  buildMkdirArgs,
  CHECK_ACCESS_FILENAME,
  DEFAULT_MAX_DELETE_PERCENT,
  formatBwLimit,
  mergeExcludes,
  SyncArgsError,
  trashDateFor,
} from './args.js';
import { DEFAULT_EXCLUDES } from '../vaults/types.js';

const LOCAL = '/home/sam/Photos';
const REMOTE = 'v_9f1c:photos';
const WORKDIR = '/home/sam/.config/scramblesync/state/vault-1/pair-1';

/** `--exclude a --exclude b …` for the merged default set, so the tests stay readable. */
function defaultExcludeArgs(extra: readonly string[] = []): string[] {
  return mergeExcludes(extra).flatMap((p) => ['--exclude', p]);
}

const OBSERVABILITY = [
  '--use-json-log',
  '--log-level',
  'INFO',
  '--stats',
  '500ms',
  '--stats-log-level',
  'NOTICE',
  '--stats-one-line',
];

describe('buildBisyncArgs — mode: sync (two-way)', () => {
  it('produces the exact ADR-0005 invocation for a normal run', () => {
    assert.deepEqual(buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: WORKDIR }), [
      'bisync',
      LOCAL,
      REMOTE,
      '--config=',
      '--workdir',
      WORKDIR,
      '--conflict-resolve',
      'none',
      '--conflict-loser',
      'num',
      '--conflict-suffix',
      'conflict',
      '--max-delete',
      '50',
      '--create-empty-src-dirs',
      '--max-lock',
      '2m',
      '--check-access',
      '--check-filename',
      'RCLONE_TEST',
      '--resilient',
      '--recover',
      ...defaultExcludeArgs(),
      ...OBSERVABILITY,
    ]);
  });

  it('threads --transfers/--checkers through, same as backup mode', () => {
    // A two-way pair against a single-spindle NAS needs this exactly as much as a one-way one does
    // (the DS220j measurement in the module docs is about the destination's disk, not the direction
    // of the transfer) — `buildBackupArgs` already applied it; this asserted the omission fixed here.
    const args = buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: WORKDIR, transfers: 2 });
    assert.equal(args[args.indexOf('--transfers') + 1], '2');
    assert.equal(args[args.indexOf('--checkers') + 1], '2');
  });

  it('never emits --force, and never a conflict-resolve other than none', () => {
    const args = buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: WORKDIR });
    assert.equal(args.includes('--force'), false);
    assert.equal(args[args.indexOf('--conflict-resolve') + 1], 'none');
    assert.equal(args.filter((a) => a === '--conflict-resolve').length, 1);
  });

  it('swaps check-access for --resync on a baseline run and never mixes the two', () => {
    const args = buildBisyncArgs({
      localPath: LOCAL,
      remoteFs: REMOTE,
      workdir: WORKDIR,
      resync: true,
    });
    assert.deepEqual(args, [
      'bisync',
      LOCAL,
      REMOTE,
      '--config=',
      '--workdir',
      WORKDIR,
      '--conflict-resolve',
      'none',
      '--conflict-loser',
      'num',
      '--conflict-suffix',
      'conflict',
      '--max-delete',
      '50',
      '--create-empty-src-dirs',
      '--max-lock',
      '2m',
      '--resync',
      '--resync-mode',
      'path1',
      ...defaultExcludeArgs(),
      ...OBSERVABILITY,
    ]);
    // Verified live: --check-access on a virgin remote aborts before the resync can seed the
    // marker, so the combination is refused rather than silently dropped.
    assert.throws(
      () =>
        buildBisyncArgs({
          localPath: LOCAL,
          remoteFs: REMOTE,
          workdir: WORKDIR,
          resync: true,
          checkAccess: true,
        }),
      SyncArgsError,
    );
  });

  it('treats --max-delete as a PERCENT and rejects anything that is not one', () => {
    const args = buildBisyncArgs({
      localPath: LOCAL,
      remoteFs: REMOTE,
      workdir: WORKDIR,
      maxDeletePercent: 25,
    });
    assert.equal(args[args.indexOf('--max-delete') + 1], '25');
    for (const bad of [-1, 101, 1.5, Number.NaN]) {
      assert.throws(
        () =>
          buildBisyncArgs({
            localPath: LOCAL,
            remoteFs: REMOTE,
            workdir: WORKDIR,
            maxDeletePercent: bad,
          }),
        SyncArgsError,
        `maxDeletePercent ${String(bad)} should be rejected`,
      );
    }
    assert.equal(DEFAULT_MAX_DELETE_PERCENT, 50);
  });

  it('can turn off --check-access but keeps everything else', () => {
    const args = buildBisyncArgs({
      localPath: LOCAL,
      remoteFs: REMOTE,
      workdir: WORKDIR,
      checkAccess: false,
    });
    assert.equal(args.includes('--check-access'), false);
    assert.equal(args.includes('--conflict-resolve'), true);
    assert.equal(args.includes('--max-delete'), true);
  });

  it('appends the pair excludes after the defaults, de-duplicated', () => {
    const args = buildBisyncArgs({
      localPath: LOCAL,
      remoteFs: REMOTE,
      workdir: WORKDIR,
      excludes: ['node_modules/**', '.DS_Store', 'node_modules/**'],
    });
    const excludes = args.filter((_value, i) => args[i - 1] === '--exclude');
    assert.deepEqual(excludes, [...DEFAULT_EXCLUDES, 'node_modules/**']);
  });

  it('refuses an exclude that would filter out the check-access marker', () => {
    for (const pattern of ['RCLONE_TEST', 'RCLONE_*', 'RCLONE_TES?']) {
      assert.throws(
        () =>
          buildBisyncArgs({
            localPath: LOCAL,
            remoteFs: REMOTE,
            workdir: WORKDIR,
            excludes: [pattern],
          }),
        SyncArgsError,
        `${pattern} should be refused`,
      );
    }
  });

  it('formats the bandwidth limit in explicit KiB/s', () => {
    const args = buildBisyncArgs({
      localPath: LOCAL,
      remoteFs: REMOTE,
      workdir: WORKDIR,
      bandwidthKiBps: 512,
    });
    assert.equal(args[args.indexOf('--bwlimit') + 1], '512Ki');
    assert.equal(
      buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: WORKDIR, bandwidthKiBps: 0 })
        .includes('--bwlimit'),
      false,
    );
    assert.equal(formatBwLimit(1024), '1024Ki');
    assert.throws(() => formatBwLimit(0), SyncArgsError);
  });

  it('rejects extraArgs that would defeat an engine-owned guarantee', () => {
    for (const arg of ['--force', '--max-delete=90', '--conflict-resolve', '--resync', '--config=x']) {
      assert.throws(
        () =>
          buildBisyncArgs({
            localPath: LOCAL,
            remoteFs: REMOTE,
            workdir: WORKDIR,
            extraArgs: [arg],
          }),
        SyncArgsError,
        `${arg} should be refused`,
      );
    }
    const ok = buildBisyncArgs({
      localPath: LOCAL,
      remoteFs: REMOTE,
      workdir: WORKDIR,
      extraArgs: ['--transfers', '8'],
    });
    assert.deepEqual(ok.slice(-2), ['--transfers', '8']);
  });

  it('caps --transfers/--checkers at the measured-safe ceiling, in both flag forms', () => {
    // Above the ceiling: refused, whether given as two args or one `--flag=value` arg.
    for (const arg of ['--transfers', '--checkers']) {
      for (const extraArgs of [[arg, '32'], [`${arg}=32`]]) {
        assert.throws(
          () => buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: WORKDIR, extraArgs }),
          SyncArgsError,
          `${JSON.stringify(extraArgs)} should be refused`,
        );
      }
    }
    // At or below the ceiling: allowed, same two forms.
    for (const extraArgs of [['--checkers', '8'], ['--transfers=4']]) {
      assert.doesNotThrow(() =>
        buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: WORKDIR, extraArgs }),
      );
    }
    // A non-numeric or missing value is refused rather than silently passed through.
    assert.throws(
      () =>
        buildBisyncArgs({
          localPath: LOCAL,
          remoteFs: REMOTE,
          workdir: WORKDIR,
          extraArgs: ['--transfers', 'lots'],
        }),
      SyncArgsError,
    );
  });

  /**
   * Verified live on 2026-07-27 (rclone v1.74.4, local↔local, no quota spent). `--max-transfer` on
   * a bisync does not pace it — it aborts it destructively:
   *
   * ```
   * ERROR : Bisync critical error: max transfer limit reached as set by --max-transfer
   * ERROR : Bisync aborted. Must run --resync to recover.               (exit 7)
   * ```
   *
   * So byte-budgeted staging would trade "this needs three days of quota" for "this pair now needs
   * a resync" — the one operation ADR-0005 keeps away from automation. Two-way pairs are told the
   * honest thing instead; only backup-mode pairs stage.
   */
  it('refuses --max-transfer on a bisync — it forces a resync, not a pause', () => {
    for (const extraArgs of [['--max-transfer', '50G'], ['--cutoff-mode=soft'], ['--max-transfer=1k']]) {
      assert.throws(
        () => buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: WORKDIR, extraArgs }),
        SyncArgsError,
        `${JSON.stringify(extraArgs)} must never reach bisync`,
      );
    }
    // And the finished argv carries neither flag by any other route.
    const args = buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: WORKDIR });
    assert.equal(args.includes('--max-transfer'), false);
    assert.equal(args.includes('--cutoff-mode'), false);
  });

  it('rejects a relative local path, a bare remote and a relative workdir', () => {
    assert.throws(
      () => buildBisyncArgs({ localPath: 'Photos', remoteFs: REMOTE, workdir: WORKDIR }),
      SyncArgsError,
    );
    assert.throws(
      () => buildBisyncArgs({ localPath: LOCAL, remoteFs: '/not/a/remote', workdir: WORKDIR }),
      SyncArgsError,
    );
    assert.throws(
      () => buildBisyncArgs({ localPath: LOCAL, remoteFs: REMOTE, workdir: 'state' }),
      SyncArgsError,
    );
  });
});

describe('buildBackupArgs — mode: backup (one-way, non-destructive)', () => {
  it('produces the exact invocation with a dated trash dir outside the destination', () => {
    assert.deepEqual(
      buildBackupArgs({
        localPath: LOCAL,
        remoteName: 'v_9f1c',
        remoteSubpath: 'photos',
        trashDate: '2026-07-22',
      }),
      [
        'sync',
        LOCAL,
        'v_9f1c:photos',
        '--config=',
        '--backup-dir',
        'v_9f1c:_trash/2026-07-22/photos',
        '--create-empty-src-dirs',
        ...defaultExcludeArgs(),
        ...OBSERVABILITY,
      ],
    );
  });

  /**
   * Backup mode is the *only* mode that can be byte-budgeted — see the bisync test above for what
   * the same flag does to a two-way pair. `soft` is load-bearing: `hard` deletes the file that was
   * in flight (`Removing partially written file on error`, measured), which would leave the vault
   * missing a file the run had already started.
   */
  it('stages a backup pair with --max-transfer and a SOFT cutoff', () => {
    const args = buildBackupArgs({
      localPath: LOCAL,
      remoteName: 'v_9f1c',
      remoteSubpath: 'photos',
      trashDate: '2026-07-22',
      maxTransferBytes: 56_000_000_000,
    });
    const i = args.indexOf('--max-transfer');
    assert.notEqual(i, -1);
    assert.deepEqual(args.slice(i, i + 4), [
      '--max-transfer',
      '56000000000',
      '--cutoff-mode',
      'soft',
    ]);

    // Absent unless asked for — an unbudgeted run must be byte-for-byte what it was before.
    const plain = buildBackupArgs({ localPath: LOCAL, remoteName: 'v_9f1c', remoteSubpath: 'photos' });
    assert.equal(plain.includes('--max-transfer'), false);

    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(
        () =>
          buildBackupArgs({
            localPath: LOCAL,
            remoteName: 'v_9f1c',
            remoteSubpath: 'photos',
            maxTransferBytes: bad,
          }),
        SyncArgsError,
        `maxTransferBytes ${String(bad)} should be refused`,
      );
    }
  });

  it('never emits --delete-* or --force, and only deletes into the trash', () => {
    const args = buildBackupArgs({
      localPath: LOCAL,
      remoteName: 'v_9f1c',
      remoteSubpath: 'photos',
    });
    assert.equal(args.includes('--force'), false);
    assert.equal(
      args.some((a) => a.startsWith('--delete-')),
      false,
    );
    assert.equal(args.includes('--backup-dir'), true);
  });

  it('refuses a pair mapped to the vault root, because --backup-dir would overlap it', () => {
    // rclone: "destination and parameter to --backup-dir mustn't overlap" (verified, exit 7).
    assert.throws(
      () => buildBackupArgs({ localPath: LOCAL, remoteName: 'v_9f1c', remoteSubpath: '' }),
      SyncArgsError,
    );
    assert.throws(() => backupDirFor('v_9f1c', '/', '2026-07-22'), SyncArgsError);
    assert.equal(backupDirFor('v_9f1c', 'a/b', '2026-07-22'), 'v_9f1c:_trash/2026-07-22/a/b');
  });

  it('parks the trash under trashRoot when the remote is not scoped to what we manage', () => {
    // A direct SSH target's remote IS the whole filesystem root — on a Synology, the volume root
    // beside the shares. The trash has to land inside the folder we actually manage instead.
    assert.equal(
      backupDirFor('d_abc', 'share/PRIMARY_SHARE', '2026-08-15', 'share'),
      'd_abc:share/_trash/2026-08-15/PRIMARY_SHARE',
    );
    assert.equal(
      backupDirFor('d_abc', 'dj-library/engine-library', '2026-08-15', 'dj-library'),
      'd_abc:dj-library/_trash/2026-08-15/engine-library',
    );
    // A subpath outside the root keeps its full shape rather than being silently re-rooted.
    assert.equal(
      backupDirFor('d_abc', 'elsewhere/thing', '2026-08-15', 'base'),
      'd_abc:base/_trash/2026-08-15/elsewhere/thing',
    );
    // Empty root is the vault default and must be byte-identical to the pre-existing behaviour.
    assert.equal(backupDirFor('v_9f1c', 'a/b', '2026-07-22', ''), 'v_9f1c:_trash/2026-07-22/a/b');
  });

  it('refuses a pair mapped to its own trash root — the trash would sit inside the destination', () => {
    assert.throws(
      () => backupDirFor('d_abc', 'share', '2026-08-15', 'share'),
      SyncArgsError,
    );
    // The non-obvious direction: the root is a DESCENDANT of the pair, so the computed trash
    // (`dj-library/backups/_trash/…`) lands inside the pair's own destination (`dj-library`).
    // Checking only `subpath === root` let this through to rclone's own exit-7 abort.
    assert.throws(
      () => backupDirFor('d_abc', 'dj-library', '2026-08-16', 'dj-library/backups'),
      SyncArgsError,
    );
    // A shared PREFIX that is not a path segment is not an overlap and must still be allowed.
    assert.equal(
      backupDirFor('d_abc', 'Photography/x', '2026-08-16', 'Photo'),
      'd_abc:Photo/_trash/2026-08-16/Photography/x',
    );
    assert.throws(
      () =>
        buildBackupArgs({
          localPath: LOCAL,
          remoteName: 'd_abc',
          remoteSubpath: 'share',
          trashRoot: 'share',
        }),
      SyncArgsError,
    );
  });

  it('emits the trashRoot-scoped --backup-dir on the finished argv', () => {
    const args = buildBackupArgs({
      localPath: LOCAL,
      remoteName: 'd_abc',
      remoteSubpath: 'share/PRIMARY_SHARE',
      trashDate: '2026-08-15',
      trashRoot: 'share',
    });
    const at = args.indexOf('--backup-dir');
    assert.notEqual(at, -1);
    assert.equal(args[at + 1], 'd_abc:share/_trash/2026-08-15/PRIMARY_SHARE');
  });

  it('treats --max-delete as a COUNT here (plain rclone sync semantics)', () => {
    const args = buildBackupArgs({
      localPath: LOCAL,
      remoteName: 'v_9f1c',
      remoteSubpath: 'photos',
      maxDeleteFiles: 1000,
    });
    assert.equal(args[args.indexOf('--max-delete') + 1], '1000');
    assert.equal(
      buildBackupArgs({ localPath: LOCAL, remoteName: 'v_9f1c', remoteSubpath: 'photos' })
        .includes('--max-delete'),
      false,
    );
    assert.throws(
      () =>
        buildBackupArgs({
          localPath: LOCAL,
          remoteName: 'v_9f1c',
          remoteSubpath: 'photos',
          maxDeleteFiles: -1,
        }),
      SyncArgsError,
    );
  });

  it('defaults the trash date to today in UTC', () => {
    const args = buildBackupArgs({
      localPath: LOCAL,
      remoteName: 'v_9f1c',
      remoteSubpath: 'photos',
    });
    assert.equal(
      args[args.indexOf('--backup-dir') + 1],
      `v_9f1c:_trash/${trashDateFor()}/photos`,
    );
    assert.equal(trashDateFor(new Date('2026-01-02T23:30:00Z')), '2026-01-02');
  });
});

describe('buildMkdirArgs', () => {
  it('bounds the resync pre-flight with explicit connect/IO timeouts and a single retry', () => {
    // Regression: without these the pre-flight inherits rclone's defaults (--contimeout 1m,
    // --timeout 5m, --retries 3), so a mkdir against a wedged bridge could hang for minutes and
    // blow the daemon's shutdown budget. The child is also cancellable now, but a bounded worst
    // case is the belt-and-braces.
    const args = buildMkdirArgs(REMOTE, { localPath: LOCAL });
    assert.deepEqual(args.slice(0, 3), ['mkdir', REMOTE, '--config=']);
    assert.equal(args[args.indexOf('--contimeout') + 1], '20s');
    assert.equal(args[args.indexOf('--timeout') + 1], '60s');
    assert.equal(args[args.indexOf('--retries') + 1], '1');
  });
});

describe('mergeExcludes', () => {
  it('always includes the trash prefix, so backups never sync themselves back', () => {
    assert.equal(mergeExcludes().includes('_trash/**'), true);
  });

  it('leaves the check-access marker reachable', () => {
    assert.equal(mergeExcludes([]).includes(CHECK_ACCESS_FILENAME), false);
  });
});
