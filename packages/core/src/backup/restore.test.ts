/**
 * Restore-side unit tests.
 *
 * Same discipline as `backup.test.ts`: argv is asserted exact-array, because a wrong restic flag
 * here does not fail loudly — it silently restores nothing, or restores over something.
 *
 * Every fact asserted about restic's own behaviour was verified live against restic 0.19.1 on
 * 2026-09-07 with a real repository (see `ResticRestore.ts`'s module docs for the four findings).
 * The two that would have been got wrong from documentation alone are pinned here by name: the
 * `/C/...` snapshot-path form, and a fully successful Windows restore exiting 1.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MachineBackupError } from './types.js';
import { parseResticMessage } from './ResticRunner.js';
import {
  FORBIDDEN_RESTORE_FLAGS,
  buildLsArgs,
  buildRestoreArgs,
  classifyRestoreExit,
  displayPathFor,
  isMetadataOnlyError,
  parseSnapshotEntries,
  snapshotPathFor,
} from './ResticRestore.js';

// ── snapshot paths ────────────────────────────────────────────────────────────────────────────

test('a Windows path becomes restic\'s own /C/... snapshot form', () => {
  assert.equal(snapshotPathFor('C:\\Users\\sam\\x.txt'), '/C/Users/sam/x.txt');
  assert.equal(snapshotPathFor('c:/users/sam'), '/c/users/sam'.replace('/c/', '/C/'));
  assert.equal(snapshotPathFor('D:\\'), '/D');
  assert.equal(snapshotPathFor('D:'), '/D');
});

test('a POSIX path is already in snapshot form and passes through unchanged', () => {
  assert.equal(snapshotPathFor('/home/sam/x'), '/home/sam/x');
  assert.equal(snapshotPathFor('/'), '/');
});

test('snapshotPathFor is idempotent — an ls path can be fed straight back to restore', () => {
  const once = snapshotPathFor('C:\\Users\\sam\\Music');
  assert.equal(snapshotPathFor(once), once);
});

test('duplicate and trailing slashes are collapsed, so two spellings cannot miss each other', () => {
  assert.equal(snapshotPathFor('C:\\Users\\\\sam\\'), '/C/Users/sam');
  assert.equal(snapshotPathFor('/home//sam//'), '/home/sam');
});

test('a UNC path is refused rather than guessed at — a wrong guess matches nothing silently', () => {
  assert.throws(() => snapshotPathFor('\\\\server\\share\\x'), MachineBackupError);
  assert.throws(() => snapshotPathFor('//server/share/x'), MachineBackupError);
});

test('a relative path has no place inside a snapshot', () => {
  assert.throws(() => snapshotPathFor('Users/sam'), MachineBackupError);
  assert.throws(() => snapshotPathFor(''), MachineBackupError);
  assert.throws(() => snapshotPathFor('C:\\a\0b'), MachineBackupError);
});

test('displayPathFor is the inverse, for showing a user a path they recognise', () => {
  assert.equal(displayPathFor('/C/Users/sam/x.txt'), 'C:\\Users\\sam\\x.txt');
  assert.equal(displayPathFor('/home/sam/x'), '/home/sam/x');
});

// ── ls ────────────────────────────────────────────────────────────────────────────────────────

test('ls argv is exact, and a Windows path filter is translated rather than passed through', () => {
  assert.deepEqual(buildLsArgs({ snapshotId: 'latest' }), ['ls', '--json', 'latest']);
  assert.deepEqual(
    buildLsArgs({ snapshotId: '035ea551', path: 'C:\\Users\\sam', recursive: true }),
    ['ls', '--json', '035ea551', '--recursive', '/C/Users/sam'],
  );
});

test('a non-hex snapshot id is refused before it reaches a command line', () => {
  assert.throws(() => buildLsArgs({ snapshotId: '--repo=/tmp/evil' }), MachineBackupError);
  assert.throws(() => buildLsArgs({ snapshotId: 'not-hex' }), MachineBackupError);
});

test('ls output skips its snapshot header line and decodes only node entries', () => {
  const stdout = [
    '{"time":"2026-09-07T14:26:02Z","hostname":"spikehost","struct_type":"snapshot","id":"035ea551","short_id":"035ea551","message_type":"snapshot"}',
    '{"name":"C","type":"dir","path":"/C","message_type":"node","struct_type":"node"}',
    '{"name":"x.txt","type":"file","path":"/C/Users/sam/x.txt","size":10,"mtime":"2026-09-05T15:48:45Z","message_type":"node","struct_type":"node"}',
    '{"struct_type":"something_new_in_a_later_restic"}',
    'not json at all',
    '',
  ].join('\n');
  const entries = parseSnapshotEntries(stdout);
  assert.deepEqual(entries, [
    { path: '/C', name: 'C', kind: 'dir' },
    { path: '/C/Users/sam/x.txt', name: 'x.txt', kind: 'file', sizeBytes: 10, modifiedAt: '2026-09-05T15:48:45Z' },
  ]);
});

test('a listing is bounded — a partition has millions of entries', () => {
  const line = '{"name":"f","type":"file","path":"/C/f","message_type":"node","struct_type":"node"}';
  const entries = parseSnapshotEntries(Array.from({ length: 50 }, () => line).join('\n'), 10);
  assert.equal(entries.length, 10);
});

// ── restore argv ──────────────────────────────────────────────────────────────────────────────

test('a whole-snapshot restore produces exactly this argv', () => {
  assert.deepEqual(
    buildRestoreArgs({ snapshotId: '035ea551', target: 'C:\\restore-here' }),
    ['restore', '035ea551', '--json', '--target', 'C:\\restore-here'],
  );
});

test('include and exclude patterns are translated to snapshot form', () => {
  const args = buildRestoreArgs({
    snapshotId: 'latest',
    target: 'C:\\out',
    include: ['C:\\Users\\sam\\Music'],
    exclude: ['C:\\Users\\sam\\Music\\cache'],
  });
  assert.deepEqual(args, [
    'restore',
    'latest',
    '--json',
    '--target',
    'C:\\out',
    '--include',
    '/C/Users/sam/Music',
    '--exclude',
    '/C/Users/sam/Music/cache',
  ]);
});

test('dry-run, verify, sparse and overwrite are emitted only when asked for', () => {
  const args = buildRestoreArgs({
    snapshotId: 'latest',
    target: 'C:\\out',
    dryRun: true,
    verify: true,
    sparse: true,
    overwrite: 'if-newer',
  });
  assert.ok(args.includes('--dry-run'));
  assert.ok(args.includes('--verify'));
  assert.ok(args.includes('--sparse'));
  assert.deepEqual(args.slice(-2), ['--overwrite', 'if-newer']);
});

test('an unknown overwrite behaviour is refused', () => {
  assert.throws(
    () => buildRestoreArgs({ snapshotId: 'latest', target: 'C:\\out', overwrite: 'sometimes' as never }),
    MachineBackupError,
  );
});

test('a relative target is refused — it would resolve against the daemon\'s own cwd', () => {
  assert.throws(() => buildRestoreArgs({ snapshotId: 'latest', target: 'out' }), MachineBackupError);
  assert.throws(() => buildRestoreArgs({ snapshotId: 'latest', target: '' }), MachineBackupError);
});

test('--delete can never reach the argv, however it is smuggled in', () => {
  // Through an include pattern...
  assert.throws(
    () => buildRestoreArgs({ snapshotId: 'latest', target: 'C:\\out', include: ['--delete'] }),
    MachineBackupError,
  );
  // ...and it is on the refusal list by name, checked on the FINISHED argv.
  assert.ok(FORBIDDEN_RESTORE_FLAGS.includes('--delete'));
});

test('a second --target cannot be injected through a pattern', () => {
  assert.throws(
    () => buildRestoreArgs({ snapshotId: 'latest', target: 'C:\\out', exclude: ['--target'] }),
    MachineBackupError,
  );
});

// ── the JSON dialect ──────────────────────────────────────────────────────────────────────────

test('restore status frames are decoded — they use different field names from a backup\'s', () => {
  const message = parseResticMessage(
    '{"message_type":"status","seconds_elapsed":1,"percent_done":0.80,"total_files":17,"files_restored":3,"total_bytes":403000020,"bytes_restored":322960157}',
  );
  assert.equal(message?.type, 'status');
  assert.equal(message?.type === 'status' ? message.filesRestored : undefined, 3);
  assert.equal(message?.type === 'status' ? message.bytesRestored : undefined, 322960157);
  // A backup's own names stay absent rather than defaulting to zero.
  assert.equal(message?.type === 'status' ? message.bytesDone : 'set', undefined);
});

test('a restore summary carries skipped counts a backup summary has no equivalent for', () => {
  const message = parseResticMessage(
    '{"message_type":"summary","total_files":13,"files_restored":12,"files_skipped":4,"bytes_skipped":403000020}',
  );
  assert.equal(message?.type === 'summary' ? message.filesSkipped : undefined, 4);
  assert.equal(message?.type === 'summary' ? message.bytesSkipped : undefined, 403000020);
});

// ── exit classification ───────────────────────────────────────────────────────────────────────

test('a clean exit is simply ok', () => {
  const verdict = classifyRestoreExit({ code: 0, errorMessages: [], restoredBytes: 10 });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.incomplete, false);
});

test('THE Windows case: exit 1 with only a directory-timestamp error is a COMPLETE restore', () => {
  // Verbatim from the live spike — restic cannot stamp the synthetic \C\Users it creates under the
  // target, counts it as an error, and exits 1 having restored every byte.
  const verdict = classifyRestoreExit({
    code: 1,
    exitMessage: 'Fatal: There were 1 errors',
    errorMessages: ['failed to restore timestamp of "C:\\\\out\\\\C\\\\Users": Access is denied.'],
    restoredBytes: 3000020,
  });
  assert.equal(verdict.ok, true, 'a successful restore must not report itself as failed');
  assert.equal(verdict.incomplete, false);
});

test('a restore that had nothing left to write is STILL a success, not a failure', () => {
  // Re-running a restore whose files are all already present writes zero new bytes — restic still
  // touches the synthetic \C\Users directory, still cannot stamp it, still exits 1. Gating the
  // excuse on "did it write anything" reported this as "The restore failed".
  const verdict = classifyRestoreExit({
    code: 1,
    exitMessage: 'Fatal: There were 1 errors',
    errorMessages: ['failed to restore timestamp of "C:\\\\out\\\\C\\\\Users": Access is denied.'],
    restoredBytes: 0,
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.incomplete, false);
});

test('a real content error is NOT excused, even alongside the timestamp one', () => {
  const verdict = classifyRestoreExit({
    code: 1,
    errorMessages: [
      'failed to restore timestamp of "C:\\\\out\\\\C\\\\Users": Access is denied.',
      'failed to restore file /C/Users/sam/x.txt: no space left on device',
    ],
    restoredBytes: 3000020,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.incomplete, true);
  assert.match(verdict.message, /1 file missing/);
});

test('exit 1 with nothing restored is a plain failure, not a metadata excuse', () => {
  const verdict = classifyRestoreExit({
    code: 1,
    exitMessage: 'Fatal: unable to open repository',
    errorMessages: [],
    restoredBytes: 0,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.message, 'Fatal: unable to open repository');
});

test('a stopped restore is not a failure, and says what is already on disk', () => {
  const verdict = classifyRestoreExit({ code: null, stopped: true, errorMessages: [], restoredBytes: 5 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.incomplete, true);
  assert.match(verdict.message, /still there/);
});

test('a spawn failure is reported as one rather than as a restic verdict', () => {
  const verdict = classifyRestoreExit({ code: null, spawnFailed: true, errorMessages: [], restoredBytes: 0 });
  assert.equal(verdict.ok, false);
  assert.match(verdict.message, /could not be started/);
});

test('isMetadataOnlyError separates "could not stamp it" from "did not get it back"', () => {
  assert.equal(isMetadataOnlyError('failed to restore timestamp of "x": Access is denied.'), true);
  assert.equal(isMetadataOnlyError('failed to set permissions on "x"'), true);
  assert.equal(isMetadataOnlyError('failed to restore file /C/x: no space left on device'), false);
  assert.equal(isMetadataOnlyError('unable to open repository'), false);
});
